import { execFile } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { performance } from "node:perf_hooks";

import { describe, expect, it } from "@effect/vitest";
import { readEnvironmentFromLoginShell } from "@threadlines/shared/shell";
import { readSlowSyncOperationsBetween } from "@threadlines/shared/syncOperationTracker";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { timeDatabaseCall, readDatabaseCallMs } from "./databaseCallTime.ts";

import {
  classifyStall,
  logStall,
  type MachineLoad,
  parseTopProcesses,
  reportableStall,
  STALL_REPORT_WINDOW_MS,
  type StallSample,
} from "./StallMonitor.ts";
import { timeProcessLaunches } from "./processLaunchTime.ts";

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
const busyWindowsMachine = (cpuBusyPercent: number) => (): MachineLoad => ({
  ...windowsMachine(),
  cpuBusyPercent,
});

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

  it("tells an overloaded Windows computer by how busy its cores were", () => {
    const stuck = after(5_100, { loop: 1, cpu: 0 });
    expect(classifyStall(START, stuck, busyWindowsMachine(98))).toEqual({
      cause: "overloaded",
      durationMs: 5_100,
      cpuBusyPercent: 98,
    });
    expect(classifyStall(START, stuck, busyWindowsMachine(65))).toEqual({
      cause: "unknown",
      durationMs: 5_100,
      cpuBusyPercent: 65,
    });
    const inDatabase = after(8_000, { loop: 1, cpu: 0.1, database: 0.9 });
    expect(classifyStall(START, inDatabase, busyWindowsMachine(100))).toEqual({
      cause: "busy",
      durationMs: 8_000,
      databaseMs: 7_200,
      cpuBusyPercent: 100,
    });
    // An idle loop that woke late may have slept, however busy waking up was.
    const woke = after(10_000, { loop: 0.02, cpu: 0 });
    expect(classifyStall(START, woke, busyWindowsMachine(90))).toBeNull();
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
    // Windows reports no load, so an idle late timer on a quiet computer stays unreported.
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

  it("sends how busy a Windows computer's CPU was only when that was overloaded", () => {
    const at = { monoMs: 1_000, wallMs: 5_000_000 };
    expect(reportableStall({ ...recorded, cpuBusyPercent: 97 }, at)?.cpuBusyPercent).toBe(97);
    expect(reportableStall({ ...recorded, cpuBusyPercent: 40 }, at)).not.toHaveProperty(
      "cpuBusyPercent",
    );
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

describe("stall warnings", () => {
  const capture = (messages: unknown[]) =>
    Logger.layer(
      [
        Logger.make(({ message, logLevel }) => {
          if (logLevel === "Warn") messages.push(message);
        }),
      ],
      { mergeWithExisting: false },
    );

  const logGap = (
    next: StallSample,
    machine: () => MachineLoad,
    probe: Parameters<typeof logStall>[4],
    previous = START,
  ) =>
    Effect.gen(function* () {
      const stall = classifyStall(previous, next, machine);
      if (!stall) throw new Error("Expected a freeze");
      yield* logStall(
        { ...stall, id: "run-2", endedAtMonoMs: next.monoMs, endedAtWallMs: next.wallMs },
        previous,
        next,
        yield* Effect.scope,
        probe,
      );
    });

  it.effect("logs all counters before a hung probe and correlates its timeout", () => {
    const messages: unknown[] = [];
    return Effect.gen(function* () {
      const next = after(4118.2, { loop: 0.87654, cpu: 0.1, database: 0.2 }, 20.5);
      yield* logGap(next, windowsMachine, Effect.never);
      expect(messages).toEqual([
        [
          "server froze",
          {
            id: "run-2",
            cause: "unknown",
            startedAtWallMs: 1000000,
            endedAtWallMs: 1004139,
            durationMs: 4118,
            timerLatenessMs: 3618,
            loopActiveMs: 3610,
            loopBusyShare: 0.877,
            processCpuMs: 412,
            databaseCallMs: 824,
          },
        ],
      ]);
      yield* TestClock.adjust("3 seconds");
      expect(messages[1]).toEqual([
        "server froze processes",
        {
          stallId: "run-2",
          probeStartedAtWallMs: expect.any(Number),
          probeCompletedAtWallMs: expect.any(Number),
          probeDurationMs: expect.any(Number),
          probeStatus: "timeout",
        },
      ]);
    }).pipe(Effect.provide(capture(messages)));
  });

  for (const [result, expected] of [
    [
      { status: "ok", stdout: "42.2 /private/bin/tool" },
      { probeStatus: "ok", topProcesses: ["tool 42.2%"] },
    ],
    [{ status: "ok", stdout: "\r\n" }, { probeStatus: "empty" }],
    [{ status: "timeout" }, { probeStatus: "timeout" }],
    [{ status: "failed" }, { probeStatus: "failed" }],
  ] as const) {
    it.effect(`reports a separate ${expected.probeStatus} probe result for overload`, () => {
      const messages: unknown[] = [];
      return Effect.gen(function* () {
        yield* logGap(
          after(2017, { loop: 0.2, cpu: 0 }),
          overloadedMachine,
          Effect.succeed(result),
        );
        yield* TestClock.adjust("1 second");
        expect(messages).toEqual([
          [
            "server froze",
            expect.objectContaining({
              id: "run-2",
              cause: "overloaded",
              load: { average1m: 219.4, cpuCount: 18 },
            }),
          ],
          [
            "server froze processes",
            {
              stallId: "run-2",
              probeStartedAtWallMs: expect.any(Number),
              probeCompletedAtWallMs: expect.any(Number),
              probeDurationMs: expect.any(Number),
              ...expected,
            },
          ],
        ]);
      }).pipe(Effect.provide(capture(messages)));
    });
  }

  it.effect("stores only fixed labels and synchronous launch times for Git and Chrome", () =>
    Effect.gen(function* () {
      yield* timeProcessLaunches();
      const start = channel("tracing:child_process.spawn:start");
      const end = channel("tracing:child_process.spawn:end");
      const error = channel("tracing:child_process.spawn:error");
      const git = { spawnfile: "C:\\private\\Git\\GIT.EXE", spawnargs: ["private argument"] };
      const preview = { spawnfile: "C:/private/chrome-headless-shell.exe" };
      const chrome = { spawnfile: "chrome" };
      const other = { spawnfile: "not-git.exe" };

      const clock = vi.spyOn(performance, "now");
      try {
        // A nested launch must not replace the outer command's start time.
        clock.mockReturnValue(100_000);
        start.publish({ process: git });
        clock.mockReturnValue(100_010);
        start.publish({ process: other });
        clock.mockReturnValue(100_050);
        end.publish({ process: other });
        clock.mockReturnValue(100_080);
        end.publish({ process: git });
        start.publish({ process: preview });
        clock.mockReturnValue(100_120);
        error.publish({ process: preview, error: new Error("private path") });
        start.publish({ process: chrome });
        clock.mockReturnValue(100_145);
        end.publish({ process: chrome });
      } finally {
        clock.mockRestore();
      }

      expect(readSlowSyncOperationsBetween(100_000, 100_150)).toEqual([
        {
          category: "process",
          op: "process.git",
          startedAtMonoMs: 100_000,
          endedAtMonoMs: 100_080,
          durationMs: 80,
        },
        {
          category: "process",
          op: "process.chromeHeadlessShell",
          startedAtMonoMs: 100_080,
          endedAtMonoMs: 100_120,
          durationMs: 40,
        },
        {
          category: "process",
          op: "process.chrome",
          startedAtMonoMs: 100_120,
          endedAtMonoMs: 100_145,
          durationMs: 25,
        },
      ]);
    }),
  );

  // Node 22 doesn't report its launches.
  const reportsLaunches = !process.versions.node.startsWith("22.");
  it.effect.skipIf(!reportsLaunches)(
    "times taskkill launches, ignores Node and stops listening when the scope closes",
    () =>
      Effect.gen(function* () {
        const launches: Array<{ op: string; at: number }> = [];
        const launch = (file: string, args: ReadonlyArray<string>) =>
          Effect.callback<void>((resume) => {
            execFile(file, args, { windowsHide: true }, () => resume(Effect.void));
          });
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* timeProcessLaunches((op, at) => launches.push({ op, at }));
            yield* launch(process.execPath, ["--version"]);
            expect(launches).toEqual([]);
            // Where there is no taskkill, its failed launch counts the same.
            const before = performance.now();
            yield* launch("taskkill", ["/?"]);
            expect(launches).toEqual([{ op: "process.taskkill", at: expect.any(Number) }]);
            expect(launches[0]?.at).toBeGreaterThanOrEqual(before);
            expect(launches[0]?.at).toBeLessThanOrEqual(performance.now());
          }),
        );
        yield* launch("taskkill", ["/?"]);
        expect(launches).toHaveLength(1);
      }),
  );

  it.effect("keeps databaseMs and only logs safe metadata even for failed calls", () => {
    const messages: unknown[] = [];
    return Effect.gen(function* () {
      const before = readDatabaseCallMs();
      const clock = vi
        .spyOn(performance, "now")
        .mockReturnValueOnce(90100)
        .mockReturnValueOnce(92200)
        .mockReturnValueOnce(92300)
        .mockReturnValueOnce(92325);
      try {
        const run = timeDatabaseCall("sqlite.run", (sql: string) => {
          throw new Error(sql);
        });
        expect(() => run("INSERT INTO secret VALUES ('prompt')")).toThrow("secret");
        readEnvironmentFromLoginShell("/private/shell", ["SECRET_VAR"], () => "");
      } finally {
        clock.mockRestore();
      }
      expect(readDatabaseCallMs() - before).toBeCloseTo(2100);
      yield* logGap(
        { ...after(3000, { loop: 1.001, cpu: 0, database: 0.7 }), monoMs: 93000 },
        idleMachine,
        Effect.succeed({ status: "failed" }),
        { ...START, monoMs: 90000 },
      );
      yield* TestClock.adjust("1 second");
      expect(messages).toEqual([
        [
          "server froze",
          {
            id: "run-2",
            cause: "busy",
            startedAtWallMs: 1000000,
            endedAtWallMs: 1003000,
            durationMs: 3000,
            timerLatenessMs: 2500,
            loopActiveMs: 3003,
            loopBusyShare: 1,
            processCpuMs: 0,
            databaseCallMs: 2100,
            databaseMs: 2100,
            slowSyncOps: [
              {
                category: "sqlite",
                op: "sqlite.run",
                startedAtMonoMs: 90100,
                endedAtMonoMs: 92200,
                durationMs: 2100,
              },
              {
                category: "process",
                op: "process.environment",
                startedAtMonoMs: 92300,
                endedAtMonoMs: 92325,
                durationMs: 25,
              },
            ],
          },
        ],
      ]);
    }).pipe(Effect.provide(capture(messages)));
  });
});
