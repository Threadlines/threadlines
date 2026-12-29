import { spawn } from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, vi } from "vite-plus/test";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import * as ProcessDiagnostics from "./ProcessDiagnostics.ts";

/** A failure the code under test only passes along. */
class TestFailure extends Data.TaggedError("TestFailure")<{ readonly message: string }> {}

const encoder = new TextEncoder();

function itEffect<E>(name: string, effect: () => Effect.Effect<void, E, never>): void {
  it(name, async () => {
    await Effect.runPromise(effect());
  });
}

function mockHandle(result: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(encoder.encode(result.stdout ?? "")),
    stderr: Stream.make(encoder.encode(result.stderr ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

describe("ProcessDiagnostics", () => {
  itEffect("parses POSIX ps rows with full commands", () =>
    Effect.sync(() => {
      const rows = ProcessDiagnostics.parsePosixProcessRows(
        [
          // macOS prints CPU time as minutes and seconds, Linux as [days-]hours:minutes:seconds.
          "  10     1    10 Ss      0.0   1024   01:02.03 398:51.57 /usr/bin/node server.js",
          "  11    10    10 S+     12.5  20480      00:04 1-02:03:04 codex app-server --config /tmp/one two",
        ].join("\n"),
      );

      expect(rows).toEqual([
        {
          pid: 10,
          ppid: 1,
          pgid: 10,
          status: "Ss",
          cpuPercent: 0,
          rssBytes: 1024 * 1024,
          elapsed: "01:02.03",
          command: "/usr/bin/node server.js",
          cpuTimeMs: (398 * 60 + 51.57) * 1000,
        },
        {
          pid: 11,
          ppid: 10,
          pgid: 10,
          status: "S+",
          cpuPercent: 12.5,
          rssBytes: 20480 * 1024,
          elapsed: "00:04",
          command: "codex app-server --config /tmp/one two",
          cpuTimeMs: (((24 + 2) * 60 + 3) * 60 + 4) * 1000,
        },
      ]);
    }),
  );

  itEffect("aggregates only descendants of the server process", () =>
    Effect.sync(() => {
      const diagnostics = ProcessDiagnostics.aggregateProcessDiagnostics({
        serverPid: 100,
        readAt: DateTime.makeUnsafe("2026-05-05T10:00:00.000Z"),
        rows: [
          {
            pid: 100,
            ppid: 1,
            pgid: 100,
            status: "S",
            cpuPercent: 0,
            rssBytes: 1_000,
            elapsed: "01:00",
            command: "t3 server",
          },
          {
            pid: 101,
            ppid: 100,
            pgid: 100,
            status: "S",
            cpuPercent: 1.5,
            rssBytes: 2_000,
            elapsed: "00:20",
            command: "codex app-server",
          },
          {
            pid: 102,
            ppid: 101,
            pgid: 100,
            status: "R",
            cpuPercent: 3.25,
            rssBytes: 4_000,
            elapsed: "00:05",
            command: "git status",
          },
          {
            pid: 200,
            ppid: 1,
            pgid: 200,
            status: "S",
            cpuPercent: 99,
            rssBytes: 8_000,
            elapsed: "00:01",
            command: "unrelated",
          },
          {
            pid: 201,
            ppid: 100,
            pgid: 100,
            status: "R",
            cpuPercent: 9,
            rssBytes: 9_000,
            elapsed: "00:00",
            command: "ps -axo pid=,ppid=,pgid=,stat=,pcpu=,rss=,etime=,time=,command=",
          },
        ],
      });

      expect(diagnostics.serverPid).toBe(100);
      expect(DateTime.formatIso(diagnostics.readAt)).toBe("2026-05-05T10:00:00.000Z");
      expect(diagnostics.processCount).toBe(2);
      expect(diagnostics.totalRssBytes).toBe(6_000);
      expect(diagnostics.totalCpuPercent).toBe(4.75);
      expect(diagnostics.processes.map((process) => process.pid)).toEqual([101, 102]);
      expect(diagnostics.processes.map((process) => process.depth)).toEqual([0, 1]);
      expect(Option.getOrNull(diagnostics.processes[0]!.pgid)).toBe(100);
      expect(diagnostics.processes[0]?.childPids).toEqual([102]);
    }),
  );

  itEffect("preserves ascending sibling order for nested descendants", () =>
    Effect.sync(() => {
      const diagnostics = ProcessDiagnostics.aggregateProcessDiagnostics({
        serverPid: 100,
        readAt: DateTime.makeUnsafe("2026-05-05T10:00:00.000Z"),
        rows: [
          {
            pid: 101,
            ppid: 100,
            pgid: 100,
            status: "S",
            cpuPercent: 0,
            rssBytes: 100,
            elapsed: "00:10",
            command: "agent",
          },
          {
            pid: 103,
            ppid: 101,
            pgid: 100,
            status: "S",
            cpuPercent: 0,
            rssBytes: 100,
            elapsed: "00:10",
            command: "child-b",
          },
          {
            pid: 102,
            ppid: 101,
            pgid: 100,
            status: "S",
            cpuPercent: 0,
            rssBytes: 100,
            elapsed: "00:10",
            command: "child-a",
          },
        ],
      });

      expect(diagnostics.processes.map((process) => process.pid)).toEqual([101, 102, 103]);
    }),
  );

  itEffect("queries processes through the ChildProcessSpawner service", () =>
    Effect.gen(function* () {
      const commands: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> =
        [];
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          const childProcess = command as unknown as {
            readonly command: string;
            readonly args: ReadonlyArray<string>;
          };
          commands.push({ command: childProcess.command, args: childProcess.args });
          if (process.platform === "win32") {
            return Effect.succeed(
              mockHandle({
                stdout: JSON.stringify([
                  {
                    ProcessId: 4242,
                    ParentProcessId: process.pid,
                    Name: "agent.exe",
                    CommandLine: "agent",
                    Status: "Running",
                    WorkingSetSize: 2048 * 1024,
                    CpuTime100ns: 15_000_000,
                  },
                ]),
              }),
            );
          }
          return Effect.succeed(
            mockHandle({
              stdout: [
                ` ${process.pid}     1 ${process.pid} Ss 0.0 1024 01:02.03 0:01.50 t3 server`,
                ` 4242 ${process.pid} ${process.pid} S  1.5 2048 00:04 0:00.06 agent`,
              ].join("\n"),
            }),
          );
        }),
      );
      const processSnapshotLayer = ProcessDiagnostics.processSnapshotLayer.pipe(
        Layer.provide(spawnerLayer),
        Layer.provide(ProcessDiagnostics.useChildProcessSpawnerForWindowsLayer),
      );
      const layer = ProcessDiagnostics.layer.pipe(
        Layer.provide(processSnapshotLayer),
        Layer.provide(spawnerLayer),
        Layer.provide(ProcessDiagnostics.useChildProcessSpawnerForWindowsLayer),
      );

      const diagnostics = yield* Effect.service(ProcessDiagnostics.ProcessDiagnostics).pipe(
        Effect.flatMap((pd) => pd.read),
        Effect.provide(layer),
      );

      expect(diagnostics.processes.map((process) => process.pid)).toEqual([4242]);
      if (process.platform === "win32") {
        expect(commands[0]?.command).toBe("powershell.exe");
        expect(commands[0]?.args.slice(0, 3)).toEqual([
          "-NoProfile",
          "-NonInteractive",
          "-Command",
        ]);
      } else {
        expect(commands).toEqual([
          {
            command: "ps",
            args: ["-axwwo", "pid=,ppid=,pgid=,stat=,pcpu=,rss=,etime=,time=,command="],
          },
        ]);
      }
    }),
  );

  // Clearing a worktree's packages depends on finding its path in here.
  it("reads whole command lines in any language, whatever the environment", async () => {
    const folder = `/w/${"long-".repeat(40)}José/日本/app`;
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)", folder], {
      stdio: "ignore",
      windowsHide: true,
    });
    vi.stubEnv("COLUMNS", "80");
    vi.stubEnv("LC_ALL", "C");
    try {
      const rows = await Effect.runPromise(
        ProcessDiagnostics.readAllProcessRows().pipe(Effect.provide(NodeServices.layer)),
      );
      expect(rows.find((row) => row.pid === child.pid)?.command).toContain(folder);
    } finally {
      vi.unstubAllEnvs();
      child.kill();
    }
  }, 30_000);

  itEffect("coalesces concurrent process snapshot reads and reuses the cached result", () =>
    Effect.gen(function* () {
      let queryCount = 0;
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.succeed(mockHandle({}))),
      );
      const snapshot = yield* ProcessDiagnostics.makeProcessSnapshot({
        ttlMs: 10,
        queryTree: () =>
          Effect.gen(function* () {
            queryCount += 1;
            yield* Effect.sleep("20 millis");
            return [];
          }),
        queryAll: () => Effect.succeed([]),
      }).pipe(Effect.provide(spawnerLayer));

      yield* Effect.all([snapshot.readTree, snapshot.readTree, snapshot.readTree], {
        concurrency: "unbounded",
      });
      yield* snapshot.readTree;

      expect(queryCount).toBe(1);
    }),
  );

  itEffect("backs off concurrent process snapshot retries after a query failure", () =>
    Effect.gen(function* () {
      let queryCount = 0;
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.succeed(mockHandle({}))),
      );
      const snapshot = yield* ProcessDiagnostics.makeProcessSnapshot({
        initialFailureBackoffMs: 10_000,
        maxFailureBackoffMs: 10_000,
        queryTree: () => {
          queryCount += 1;
          return Effect.fail(new TestFailure({ message: "query failed" }));
        },
        queryAll: () => Effect.succeed([]),
      }).pipe(Effect.provide(spawnerLayer));

      yield* Effect.all(
        [snapshot.readTree, snapshot.readTree, snapshot.readTree].map((read) =>
          read.pipe(Effect.ignore),
        ),
        { concurrency: "unbounded" },
      );
      yield* snapshot.readTree.pipe(Effect.ignore);

      expect(queryCount).toBe(1);
    }),
  );

  it("builds a batched Windows process-tree query without WMI perf counters", () => {
    const command = ProcessDiagnostics.buildWindowsProcessQueryCommand(1234);

    expect(command).toContain("$serverPid = 1234");
    expect(command).toContain(
      "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,Status,WorkingSetSize,KernelModeTime,UserModeTime",
    );
    // Win32_PerfFormattedData_PerfProc_Process forces WMI to compute CPU
    // percentages for every process on the machine; CPU load must come from
    // raw CPU-time deltas instead.
    expect(command).not.toContain("Win32_PerfFormattedData_PerfProc_Process");
    expect(command).toContain("CpuTime100ns = [uint64]$_.KernelModeTime + [uint64]$_.UserModeTime");
    expect(command).toContain("$childrenByParent.ContainsKey($parentPid)");
    expect(command).not.toContain('ParentProcessId = $parentPid"');
  });

  it("derives Windows CPU percentages from CPU-time deltas between samples", () => {
    const tracker = ProcessDiagnostics.makeWindowsCpuTracker();
    const row = (pid: number, cpuTime100ns: number | null) => ({
      pid,
      ppid: 100,
      pgid: null,
      status: "Live",
      cpuPercent: 0,
      rssBytes: 1024,
      elapsed: "",
      command: "agent",
      cpuTime100ns,
    });

    // First observation has no baseline.
    expect(tracker.apply([row(4242, 10_000_000)], 1_000)).toEqual([
      expect.objectContaining({ pid: 4242, cpuPercent: 0 }),
    ]);
    // 2.5s of CPU time over 5s of wall time = 50%.
    expect(tracker.apply([row(4242, 35_000_000)], 6_000)).toEqual([
      expect.objectContaining({ pid: 4242, cpuPercent: 50 }),
    ]);
    // CPU time going backwards means the pid was reused; reset the baseline.
    expect(tracker.apply([row(4242, 5_000_000)], 11_000)).toEqual([
      expect.objectContaining({ pid: 4242, cpuPercent: 0 }),
    ]);
    // Rows without CPU time pass through untouched.
    expect(tracker.apply([row(4243, null)], 16_000)).toEqual([
      expect.objectContaining({ pid: 4243, cpuPercent: 0 }),
    ]);
  });

  it("parses Windows listening port rows", () => {
    const rows = ProcessDiagnostics.parseWindowsListeningPortRows(
      JSON.stringify([
        {
          LocalPort: 5953,
          OwningProcess: 4242,
          Name: "node.exe",
          CommandLine: "node scripts/dev-runner.ts dev",
        },
        {
          LocalPort: 13993,
          OwningProcess: 4343,
          Name: "bun.exe",
          CommandLine: "",
        },
      ]),
    );

    expect(rows).toEqual([
      {
        port: 5953,
        pid: 4242,
        command: "node scripts/dev-runner.ts dev",
      },
      {
        port: 13993,
        pid: 4343,
        command: "bun.exe",
      },
    ]);
  });

  it("parses Windows netstat listening port rows as a fallback", () => {
    const rows = ProcessDiagnostics.parseWindowsNetstatListeningPortRows(
      [
        "Active Connections",
        "",
        "  Proto  Local Address          Foreign Address        State           PID",
        "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1776",
        "  TCP    127.0.0.1:5953         0.0.0.0:0              LISTENING       4242",
        "  TCP    [::1]:13993            [::]:0                 LISTENING       4343",
        "  TCP    127.0.0.1:5953         127.0.0.1:53000        ESTABLISHED     4242",
      ].join("\n"),
      [5953, 13993],
    );

    expect(rows).toEqual([
      {
        port: 5953,
        pid: 4242,
        command: "PID 4242",
      },
      {
        port: 13993,
        pid: 4343,
        command: "PID 4343",
      },
    ]);
  });

  it("never assigns PowerShell's read-only $PID in the Windows port query", () => {
    // PowerShell names ignore case: `$pid = ...` would stop the whole script.
    expect(ProcessDiagnostics.buildWindowsListeningPortQueryCommand([3000])).not.toMatch(
      /\$pid\s*=/i,
    );
  });

  it("reads a Windows program's name from tasklist", () => {
    expect(
      ProcessDiagnostics.parseTasklistProcessName(
        '"node.exe","4242","Console","1","52,120 K"\r\n',
        4242,
      ),
    ).toBe("node.exe");
    expect(
      ProcessDiagnostics.parseTasklistProcessName(
        "INFO: No tasks are running which match the specified criteria.\r\n",
        4242,
      ),
    ).toBeNull();
  });

  it("parses Linux ss listening rows, one per process on the port", () => {
    const rows = ProcessDiagnostics.parseSsListeningPortRows(
      [
        "State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
        'LISTEN 0      511          0.0.0.0:3000      0.0.0.0:*    users:(("node",pid=4242,fd=21),("node",pid=4243,fd=21))',
        'LISTEN 0      4096           [::1]:5432         [::]:*    users:(("postgres",pid=900,fd=7))',
        "LISTEN 0      128          0.0.0.0:22        0.0.0.0:*",
      ].join("\n"),
    );

    expect(rows).toEqual([
      { port: 3000, pid: 4242, command: "node" },
      { port: 3000, pid: 4243, command: "node" },
      { port: 5432, pid: 900, command: "postgres" },
    ]);
  });

  it("resolves mentioned localhost URLs to detected background runs", () => {
    const result = ProcessDiagnostics.resolveBackgroundRunsFromListeningPorts({
      urls: ["http://localhost:5953", "http://127.0.0.1:5953/api", "http://localhost:9999"],
      portRows: [
        {
          port: 5953,
          pid: 4242,
          command: "node scripts/dev-runner.ts dev",
        },
      ],
    });

    expect(result.runs).toEqual([
      {
        id: "detected-localhost:5953:4242",
        url: "http://localhost:5953",
        urls: ["http://localhost:5953", "http://127.0.0.1:5953/api"],
        port: 5953,
        pid: 4242,
        command: "node scripts/dev-runner.ts dev",
        detail: "PID 4242 on localhost:5953 - node scripts/dev-runner.ts dev",
        statusLabel: "Detected",
        canStop: true,
      },
    ]);
  });

  it("normalizes detected background run commands before display", () => {
    const result = ProcessDiagnostics.resolveBackgroundRunsFromListeningPorts({
      urls: ["http://localhost:5953"],
      portRows: [
        {
          port: 5953,
          pid: 4242,
          command:
            '"C:\\Users\\Will\\AppData\\Local\\Programs\\node.exe" scripts/dev-runner.ts dev',
        },
      ],
    });

    expect(result.runs[0]).toMatchObject({
      command: "node scripts/dev-runner.ts dev",
      detail: "PID 4242 on localhost:5953 - node scripts/dev-runner.ts dev",
    });
  });

  it("never detects a live provider session's own child processes", () => {
    const SERVER_PID = 100;
    const processRow = (
      pid: number,
      ppid: number,
      command: string,
      elapsed = "05:00",
    ): ProcessDiagnostics.ProcessRow => ({
      pid,
      ppid,
      pgid: pid,
      status: "S",
      cpuPercent: 0,
      rssBytes: 1024,
      elapsed,
      command,
    });
    const processRows = [
      // The provider session and its transient tool children.
      processRow(200, SERVER_PID, "claude --output-format stream-json"),
      processRow(300, 200, "zsh -c source /Users/will/.claude/shell-snapshots/snapshot.sh"),
      processRow(400, 300, "ugrep -G --ignore-files --hidden -I -- pattern ."),
      // A genuinely orphaned dev process, reparented to launchd.
      processRow(500, 1, "node scripts/dev-runner.ts dev --port 5990"),
      // Pi runs as Node, from Threadlines' own copy.
      processRow(
        600,
        SERVER_PID,
        "/Users/will/.threadlines/userdata/tools/node/24.21.0-darwin-arm64/bin/node /Users/will/.threadlines/userdata/tools/pi/9a/versions/1f/payload/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js --mode rpc --extension /x/threadlines-pi.ts",
      ),
      processRow(700, 600, "/bin/bash -c npm test"),
      // Pi renames its own process on macOS and Linux.
      processRow(800, SERVER_PID, "pi"),
      processRow(900, 800, "/bin/bash -c make build"),
    ];

    // Chat prose mentioned the wrapper and helper pids; hints matched them too.
    const seeded = ProcessDiagnostics.resolveBackgroundRunsFromListeningPorts({
      urls: [],
      pids: [300, 400, 700, 900],
      portRows: [],
      processRows,
      commandHints: [
        "zsh -c source snapshot",
        "ugrep -G --ignore-files",
        "/bin/bash -c npm test",
        "/bin/bash -c make build",
      ],
      serverPid: SERVER_PID,
    });
    expect(seeded.runs).toEqual([]);

    // A project's own `pi.js` job is not taken for a Pi chat.
    const withProjectJob = [
      ...processRows,
      processRow(1000, SERVER_PID, "node /project/pi.js"),
      processRow(1100, 1000, "sleep 60"),
    ];
    expect(
      ProcessDiagnostics.providerSessionShieldedPids(withProjectJob, SERVER_PID),
    ).not.toContain(1100);
    expect(ProcessDiagnostics.providerSessionShieldedPids(withProjectJob, SERVER_PID)).toContain(
      900,
    );

    // The orphan is still found through its command hint.
    const orphan = ProcessDiagnostics.resolveBackgroundRunsFromListeningPorts({
      urls: [],
      pids: [],
      portRows: [],
      processRows,
      commandHints: ["node scripts/dev-runner.ts dev --port 5990"],
      serverPid: SERVER_PID,
    });
    expect(orphan.runs.map((run) => run.pid)).toEqual([500]);
  });

  it("uses command hints to resolve descendant-owned preview ports", () => {
    const result = ProcessDiagnostics.resolveBackgroundRunsFromListeningPorts({
      urls: ["http://localhost:6013", "http://localhost:14053"],
      commandHints: [
        "$env:THREADLINES_PORT_OFFSET='280'; node scripts/dev-runner.ts dev --home-dir C:\\Temp\\threadlines-activity-preview-280\\home",
      ],
      processRows: [
        {
          pid: 10,
          ppid: 1,
          pgid: null,
          status: "Live",
          cpuPercent: 0,
          rssBytes: 100,
          elapsed: "",
          command:
            "powershell.exe -Command $env:THREADLINES_PORT_OFFSET='280'; node scripts/dev-runner.ts dev --home-dir C:\\Temp\\threadlines-activity-preview-280\\home",
        },
        {
          pid: 11,
          ppid: 10,
          pgid: null,
          status: "Live",
          cpuPercent: 0,
          rssBytes: 100,
          elapsed: "",
          command:
            "node.exe scripts/dev-runner.ts dev --home-dir C:\\Temp\\threadlines-activity-preview-280\\home",
        },
        {
          pid: 12,
          ppid: 11,
          pgid: null,
          status: "Live",
          cpuPercent: 0,
          rssBytes: 100,
          elapsed: "02:13",
          command: "node vite cli.js dev",
        },
        {
          pid: 13,
          ppid: 11,
          pgid: null,
          status: "Live",
          cpuPercent: 0,
          rssBytes: 100,
          elapsed: "00:37",
          command: "node apps/server/scripts/cli.ts",
        },
      ],
      portRows: [
        {
          port: 6013,
          pid: 12,
          command: "node vite cli.js dev",
        },
        {
          port: 14053,
          pid: 13,
          command: "node server",
        },
      ],
    });

    expect(result.runs.map((run) => `${run.port}:${run.pid}`)).toEqual(["6013:12", "14053:13"]);
    expect(result.runs.map((run) => run.elapsed)).toEqual(["02:13", "00:37"]);
  });

  it("names the hinted command that started a server running under another name", () => {
    const processRow = (
      pid: number,
      ppid: number,
      command: string,
    ): ProcessDiagnostics.ProcessRow => ({
      pid,
      ppid,
      pgid: pid,
      status: "S",
      cpuPercent: 0,
      rssBytes: 1024,
      elapsed: "",
      command,
    });
    const commandHints = ["npm run dev", "npm run dev:api", "cd docs && pnpm run dev"];
    const result = ProcessDiagnostics.resolveBackgroundRunsFromListeningPorts({
      urls: [5173, 5174, 5175, 5176].map((port) => `http://localhost:${port}`),
      commandHints,
      serverPid: 100,
      processRows: [
        processRow(200, 100, "npm run dev   "),
        processRow(201, 200, "node server.mjs"),
        processRow(300, 100, "/bin/zsh -c npm run dev:api"),
        processRow(301, 300, "node api.mjs"),
        processRow(400, 100, "node /opt/bin/pnpm run dev"),
        processRow(401, 400, "node docs.mjs"),
        // Nothing the agent started.
        processRow(500, 1, "node other.mjs"),
      ],
      portRows: [
        { port: 5173, pid: 201, command: "node" },
        { port: 5174, pid: 301, command: "node" },
        { port: 5175, pid: 401, command: "node" },
        { port: 5176, pid: 500, command: "node" },
      ],
    });

    expect(result.runs.map((run) => [run.pid, run.startedByCommands])).toEqual([
      [201, ["npm run dev"]],
      [301, ["npm run dev:api"]],
      [401, ["cd docs && pnpm run dev"]],
      [500, undefined],
    ]);
  });

  it("uses structured command hints to resolve agent-owned background processes", () => {
    const result = ProcessDiagnostics.resolveBackgroundRunsFromListeningPorts({
      urls: [],
      commandHints: ['"C:\\Tools\\node.exe" -e "setInterval(() => console.log(1), 1000)"'],
      processRows: [
        {
          pid: 4242,
          ppid: 1,
          pgid: null,
          status: "Live",
          cpuPercent: 0,
          rssBytes: 100,
          elapsed: "00:11",
          command: '"C:\\Tools\\node.exe" -e "setInterval(() => console.log(1), 1000)"',
        },
      ],
      portRows: [
        {
          port: 5953,
          pid: 4242,
          command: "node",
        },
      ],
    });

    expect(result.runs).toEqual([
      {
        id: "detected-localhost:5953:4242",
        url: "http://localhost:5953",
        urls: [],
        port: 5953,
        pid: 4242,
        command: 'node -e "setInterval(() => console.log(1), 1000)"',
        detail: 'PID 4242 on localhost:5953 - node -e "setInterval(() => console.log(1), 1000)"',
        elapsed: "00:11",
        statusLabel: "Detected",
        canStop: true,
      },
    ]);
  });

  it("uses command hints to resolve non-listening agent-owned background processes", () => {
    const command =
      "node -e \"let n=0; setInterval(() => console.log('background test', ++n), 1000)\"";
    const processCommand =
      '"C:\\Program Files\\nodejs\\node.exe" -e "let n=0; setInterval(() => console.log(\'background test\', ++n), 1000)"';
    const result = ProcessDiagnostics.resolveBackgroundRunsFromListeningPorts({
      urls: [],
      commandHints: [command],
      processRows: [
        {
          pid: 4100,
          ppid: 1,
          pgid: null,
          status: "Live",
          cpuPercent: 0,
          rssBytes: 100,
          elapsed: "00:20",
          command:
            'bash -c "source /c/Users/wilfr/.claude/shell-snapshots/snapshot.sh; node -e \\"let n=0; setInterval(() => console.log(\'background test\', ++n), 1000)\\""',
        },
        {
          pid: 4242,
          ppid: 4100,
          pgid: null,
          status: "Live",
          cpuPercent: 0,
          rssBytes: 100,
          elapsed: "00:16",
          command: processCommand,
        },
        {
          pid: 4300,
          ppid: 4100,
          pgid: null,
          status: "Live",
          cpuPercent: 0,
          rssBytes: 100,
          elapsed: "00:16",
          command: "conhost 0x4",
        },
      ],
      portRows: [],
    });

    expect(result.runs).toEqual([
      {
        id: "detected-process:4242",
        url: "process:4242",
        urls: [],
        port: null,
        pid: 4242,
        command,
        detail: `PID 4242 - ${command}`,
        elapsed: "00:16",
        statusLabel: "Detected",
        canStop: true,
      },
    ]);
  });

  it("resolves explicitly mentioned live PIDs without requiring a listening port", () => {
    const result = ProcessDiagnostics.resolveBackgroundRunsFromListeningPorts({
      urls: [],
      pids: [4242, 9999],
      serverPid: 10,
      portRows: [],
      processRows: [
        {
          pid: 4242,
          ppid: 10,
          pgid: null,
          status: "Live",
          cpuPercent: 0,
          rssBytes: 100,
          elapsed: "",
          command:
            "powershell.exe -Command $marker = 'threadlines-background-runs-test'; while ($true) { Start-Sleep -Seconds 5 }",
        },
      ],
    });

    expect(result.runs).toEqual([
      {
        id: "detected-process:4242",
        url: "process:4242",
        urls: [],
        port: null,
        pid: 4242,
        command:
          "powershell -Command $marker = 'threadlines-background-runs-test'; while ($true) { Start-Sleep -Seconds 5 }",
        detail:
          "PID 4242 - powershell -Command $marker = 'threadlines-background-runs-test'; while ($true) { Start-Sleep -Seconds 5 }",
        statusLabel: "Detected",
        canStop: true,
      },
    ]);
  });

  it("ignores mentioned PIDs that are not descendants of the server", () => {
    const result = ProcessDiagnostics.resolveBackgroundRunsFromListeningPorts({
      urls: [],
      // pid 1 (init/launchd) and a bystander process mined from chat prose —
      // neither may surface as a stoppable background run.
      pids: [1, 42608],
      serverPid: 10,
      portRows: [],
      processRows: [
        {
          pid: 1,
          ppid: 0,
          pgid: null,
          status: "Live",
          cpuPercent: 0,
          rssBytes: 100,
          elapsed: "14:20:36",
          command: "/sbin/launchd",
        },
        {
          pid: 42608,
          ppid: 1,
          pgid: null,
          status: "Live",
          cpuPercent: 0,
          rssBytes: 100,
          elapsed: "10:00:00",
          command: "/Applications/Threadlines.app/Contents/MacOS/Threadlines",
        },
      ],
    });

    expect(result.runs).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "reads the processes again when a server started after the shared list was read",
    async () => {
      let processReads = 0;
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag === "StandardCommand" && command.command === "lsof") {
            return Effect.succeed(mockHandle({ stdout: "p201\ncnode\nn*:5173\n" }));
          }
          processReads += 1;
          const before = " 100 1 100 Ss 0.0 1024 01:00 0:01.50 threadlines";
          const started = [
            " 200 100 200 S 0.0 1024 00:01 0:00.10 npm run dev",
            " 201 200 200 S 0.0 1024 00:01 0:00.10 node server.mjs",
          ];
          const rows = processReads === 1 ? [before] : [before, ...started];
          return Effect.succeed(mockHandle({ stdout: rows.join("\n") }));
        }),
      );
      const layer = ProcessDiagnostics.layer.pipe(
        Layer.provide(ProcessDiagnostics.processSnapshotLayer),
        Layer.provide(spawnerLayer),
      );

      const { runs } = await Effect.service(ProcessDiagnostics.ProcessDiagnostics).pipe(
        Effect.flatMap((diagnostics) =>
          diagnostics.resolveBackgroundRuns({
            urls: ["http://localhost:5173"],
            commandHints: ["npm run dev"],
          }),
        ),
        Effect.provide(layer),
        Effect.runPromise,
      );

      expect(runs).toMatchObject([
        { pid: 201, command: "node server.mjs", startedByCommands: ["npm run dev"] },
      ]);
    },
  );

  itEffect("does not allow signaling the diagnostics query process", () =>
    Effect.gen(function* () {
      const spawnerLayer = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            mockHandle({
              stdout: [
                ` ${process.pid}     1 ${process.pid} Ss 0.0 1024 01:02.03 0:01.50 t3 server`,
                ` 4242 ${process.pid} ${process.pid} R  1.5 2048 00:00 0:00.01 ps -axo pid=,ppid=,pgid=,stat=,pcpu=,rss=,etime=,time=,command=`,
              ].join("\n"),
            }),
          ),
        ),
      );
      const processSnapshotLayer = ProcessDiagnostics.processSnapshotLayer.pipe(
        Layer.provide(spawnerLayer),
        Layer.provide(ProcessDiagnostics.useChildProcessSpawnerForWindowsLayer),
      );
      const layer = ProcessDiagnostics.layer.pipe(
        Layer.provide(processSnapshotLayer),
        Layer.provide(spawnerLayer),
        Layer.provide(ProcessDiagnostics.useChildProcessSpawnerForWindowsLayer),
      );

      const result = yield* Effect.service(ProcessDiagnostics.ProcessDiagnostics).pipe(
        Effect.flatMap((pd) => pd.signal({ pid: 4242, signal: "SIGINT" })),
        Effect.provide(layer),
      );

      expect(result).toEqual({
        pid: 4242,
        signal: "SIGINT",
        signaled: false,
        message: Option.some("Process 4242 is not a live descendant of the Threadlines server."),
      });
    }),
  );
});
