import { describe, expect, it } from "@effect/vitest";

import {
  classifyStall,
  type MachineLoad,
  parseTopProcesses,
  reportableStall,
  STALL_REPORT_WINDOW_MS,
  type StallSample,
} from "./StallMonitor.ts";

const START: StallSample = {
  wallMs: 1_000_000,
  monoMs: 50_000,
  loopActiveMs: 10_000,
  cpuMs: 9_000,
  databaseMs: 4_000,
};

/**
 * The next sample after `monoMs` of server time, with the loop, the CPU and
 * database calls busy for the given parts of it.
 */
function after(
  monoMs: number,
  busy: { readonly loop: number; readonly cpu: number; readonly database?: number },
  sleptMs = 0,
): StallSample {
  return {
    wallMs: START.wallMs + monoMs + sleptMs,
    monoMs: START.monoMs + monoMs,
    loopActiveMs: START.loopActiveMs + monoMs * busy.loop,
    cpuMs: START.cpuMs + monoMs * busy.cpu,
    databaseMs: START.databaseMs + monoMs * (busy.database ?? 0),
  };
}

const idleMachine = (): MachineLoad => ({ average1m: 2, cpuCount: 14, reported: true });
const overloadedMachine = (): MachineLoad => ({ average1m: 219.4, cpuCount: 18, reported: true });
const windowsMachine = (): MachineLoad => ({ average1m: 0, cpuCount: 8, reported: false });

describe("classifyStall", () => {
  it("names what stopped the server", () => {
    // Its own synchronous work: the loop and its CPU both busy.
    expect(classifyStall(START, after(7_000, { loop: 0.98, cpu: 0.95 }), idleMachine)).toEqual({
      cause: "busy",
      durationMs: 7_000,
    });
    // A slow database read waiting on the disk: the loop held, little CPU.
    // On an overloaded computer it says both, rather than blaming the CPU.
    expect(
      classifyStall(START, after(8_000, { loop: 0.99, cpu: 0.1, database: 0.93 }), idleMachine),
    ).toEqual({ cause: "busy", durationMs: 8_000, databaseMs: 7_440 });
    expect(
      classifyStall(
        START,
        after(8_000, { loop: 0.99, cpu: 0.1, database: 0.93 }),
        overloadedMachine,
      ),
    ).toEqual({
      cause: "busy",
      durationMs: 8_000,
      databaseMs: 7_440,
      load: { average1m: 219.4, cpuCount: 18 },
    });
    // A query working the CPU is still the database's.
    expect(
      classifyStall(START, after(7_000, { loop: 0.98, cpu: 0.95, database: 0.9 }), idleMachine),
    ).toEqual({ cause: "busy", durationMs: 7_000, databaseMs: 6_300 });
    // Stuck mid-callback on a computer whose CPU others took.
    expect(classifyStall(START, after(12_000, { loop: 0.9, cpu: 0.1 }), overloadedMachine)).toEqual(
      {
        cause: "overloaded",
        durationMs: 12_000,
        load: { average1m: 219.4, cpuCount: 18 },
      },
    );
    // Starved while idle: the loop never got the CPU to wake up.
    expect(classifyStall(START, after(9_000, { loop: 0.05, cpu: 0 }), overloadedMachine)).toEqual({
      cause: "overloaded",
      durationMs: 9_000,
      load: { average1m: 219.4, cpuCount: 18 },
    });
    // From two seconds on, a freeze is caught (for the log; clients hear of it from five).
    expect(classifyStall(START, after(2_500, { loop: 0.98, cpu: 0.95 }), idleMachine)).toEqual({
      cause: "busy",
      durationMs: 2_500,
    });
    // Occupied without the CPU to show for it, on a quiet computer: a slow disk, say.
    expect(classifyStall(START, after(6_000, { loop: 0.9, cpu: 0.1 }), idleMachine)).toEqual({
      cause: "unknown",
      durationMs: 6_000,
    });
  });

  it("says nothing when the server could answer, or when it slept", () => {
    expect(classifyStall(START, after(500, { loop: 0.2, cpu: 0.1 }), idleMachine)).toBeNull();
    expect(classifyStall(START, after(1_900, { loop: 1, cpu: 1 }), idleMachine)).toBeNull();
    // A short Linux sleep, or the clock set forward a few seconds, mid-freeze.
    expect(classifyStall(START, after(3_000, { loop: 1, cpu: 1 }, 2_500), idleMachine)).toBeNull();
    // The wall clock ran on while the monotonic one stood still: a Linux sleep,
    // or the clock being set. No freeze.
    expect(
      classifyStall(START, after(500, { loop: 0, cpu: 0 }, 3_600_000), idleMachine),
    ).toBeNull();
    // An hour unexplained by its own CPU time is a sleep (macOS from Node 24 and
    // Windows keep the monotonic clock running), even mid-callback or under load,
    // or mid database call: that call's time ran on the same clock.
    expect(classifyStall(START, after(3_600_000, { loop: 1, cpu: 0 }), idleMachine)).toBeNull();
    expect(
      classifyStall(START, after(3_600_000, { loop: 1, cpu: 0, database: 1 }), idleMachine),
    ).toBeNull();
    expect(
      classifyStall(START, after(3_600_000, { loop: 0, cpu: 0 }), overloadedMachine),
    ).toBeNull();
    // A late timer on a quiet computer is throttling (App Nap), not a freeze.
    expect(classifyStall(START, after(8_000, { loop: 0.01, cpu: 0 }), idleMachine)).toBeNull();
    // CPU from the process's other threads while the loop sat idle isn't its own work.
    expect(classifyStall(START, after(12_000, { loop: 0.1, cpu: 0.7 }), idleMachine)).toBeNull();
    // Windows reports no load, so an idle late timer there stays unexplained, and unreported.
    expect(classifyStall(START, after(60_000, { loop: 0, cpu: 0 }), windowsMachine)).toBeNull();
  });
});

describe("reportableStall", () => {
  const recorded = {
    id: "run-1",
    cause: "busy" as const,
    durationMs: 7_000,
    endedAtMonoMs: 1_000,
    endedAtWallMs: 5_000_000,
  };

  it("reports a freeze for ten minutes after it ended, with how long ago", () => {
    expect(reportableStall(recorded, { monoMs: 61_000, wallMs: 5_060_000 })).toEqual({
      id: "run-1",
      cause: "busy",
      durationMs: 7_000,
      agoMs: 60_000,
    });
    expect(
      reportableStall(recorded, {
        monoMs: 1_000 + STALL_REPORT_WINDOW_MS + 1,
        wallMs: 5_000_000 + STALL_REPORT_WINDOW_MS + 1,
      }),
    ).toBeNull();
  });

  it("ages a freeze by the wall clock too, so a sleep since doesn't make it fresh", () => {
    // Asked right after an hour of Linux sleep: the monotonic clock barely moved.
    expect(reportableStall(recorded, { monoMs: 2_000, wallMs: 5_000_000 + 3_600_000 })).toBeNull();
  });
});

describe("parseTopProcesses", () => {
  it("names the busiest programs without their paths", () => {
    const macOs = [
      " 12.0 /usr/libexec/logd",
      " 85.0 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper (Renderer)",
      "  0.0 /Users/someone/secret-project/bin/tool",
      " 72.4 /Users/someone/Library/App.app/App",
      "  3.1 kernel_task",
      " 40.5 /usr/bin/node",
      "  9.9 /sbin/launchd",
      "",
    ].join("\n");
    expect(parseTopProcesses(macOs)).toEqual([
      "Google Chrome Helper (Renderer) 85.0%",
      "App 72.4%",
      "node 40.5%",
      "logd 12.0%",
      "launchd 9.9%",
    ]);
    // Linux gives the kernel's short name, which can hold a slash of its own.
    expect(parseTopProcesses("  1.5 kworker/u8:2\n 30.0 node\ngarbage line\n")).toEqual([
      "node 30.0%",
      "kworker/u8:2 1.5%",
    ]);
    // A process can name itself with a relative path.
    expect(parseTopProcesses(" 91.0 ./private/tool\n")).toEqual(["tool 91.0%"]);
    // Windows PowerShell CPU delta probe emits CRLF lines with InvariantCulture decimals.
    expect(parseTopProcesses("51.4 rustc\r\n14.7 MsMpEng\r\n7.3 explorer\r\n")).toEqual([
      "rustc 51.4%",
      "MsMpEng 14.7%",
      "explorer 7.3%",
    ]);
  });
});
