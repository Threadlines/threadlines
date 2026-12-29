import type {
  ServerProcessDiagnosticsEntry,
  ServerProcessDiagnosticsResult,
  ServerResolveBackgroundRunsResult,
  ServerProcessSignal,
  ServerSignalProcessResult,
  ServerStopBackgroundRunInput,
} from "@threadlines/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { hideWindowsConsole } from "@threadlines/shared/childProcess";
import { resolveWindowsSystemExecutable } from "@threadlines/shared/shell";
import {
  readWindowsProcessNameFast,
  readWindowsServerTreeDiagnosticsJson,
  runWindowsPowerShellQuery,
} from "@threadlines/shared/windowsPowerShellWorker";
import { isWindowsNetstatListeningRow } from "../preview/parseListeningPorts.ts";
import { normalizeTerminalActivityCommand } from "@threadlines/shared/terminalCommandTracker";

import { collectUint8StreamText } from "../stream/collectUint8StreamText.ts";

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number | null;
  readonly status: string;
  readonly cpuPercent: number;
  readonly rssBytes: number;
  readonly elapsed: string;
  readonly command: string;
  /**
   * All the CPU time the process has used since it started (POSIX `ps time`).
   * Two reads of it give what the process used in between, which `cpuPercent`
   * can't: on Linux that is an average over the process's whole life.
   * Absent on Windows, where `cpuPercent` already comes from such a pair.
   */
  readonly cpuTimeMs?: number | undefined;
}

const PROCESS_QUERY_TIMEOUT_MS = 15_000;
const POSIX_PROCESS_QUERY_COMMAND = "pid=,ppid=,pgid=,stat=,pcpu=,rss=,etime=,time=,command=";
/** Our own `ps` as it shows up in the process list it prints. */
const POSIX_PROCESS_QUERY_PATTERN = new RegExp(
  `(?:^|[/\\\\])ps\\s+-ax(?:ww)?o\\s+${POSIX_PROCESS_QUERY_COMMAND}`,
);
const PROCESS_QUERY_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const PROCESS_SNAPSHOT_TTL_MS = 2_000;
const PROCESS_SNAPSHOT_INITIAL_FAILURE_BACKOFF_MS = 2_000;
const PROCESS_SNAPSHOT_MAX_FAILURE_BACKOFF_MS = 30_000;

export interface ListeningPortRow {
  readonly port: number;
  readonly pid: number;
  readonly command: string;
}

export interface ProcessDiagnosticsShape {
  readonly read: Effect.Effect<ServerProcessDiagnosticsResult>;
  readonly signal: (input: {
    readonly pid: number;
    readonly signal: ServerProcessSignal;
  }) => Effect.Effect<ServerSignalProcessResult>;
  readonly resolveBackgroundRuns: (input: {
    readonly urls: ReadonlyArray<string>;
    readonly pids?: ReadonlyArray<number> | undefined;
    readonly commandHints?: ReadonlyArray<string> | undefined;
  }) => Effect.Effect<ServerResolveBackgroundRunsResult>;
  readonly stopBackgroundRun: (
    input: ServerStopBackgroundRunInput,
  ) => Effect.Effect<ServerSignalProcessResult>;
}

export class ProcessDiagnostics extends Context.Service<
  ProcessDiagnostics,
  ProcessDiagnosticsShape
>()("threadlines/diagnostics/ProcessDiagnostics") {}

export interface ProcessSnapshotShape {
  readonly readTree: Effect.Effect<ReadonlyArray<ProcessRow>, ProcessDiagnosticsError>;
  readonly readAll: Effect.Effect<ReadonlyArray<ProcessRow>, ProcessDiagnosticsError>;
}

export class ProcessSnapshot extends Context.Service<ProcessSnapshot, ProcessSnapshotShape>()(
  "threadlines/diagnostics/ProcessSnapshot",
) {}

/**
 * Optional test-only override forcing Windows diagnostics queries through
 * `ChildProcessSpawner` instead of the shared warm PowerShell worker.
 */
export class UseChildProcessSpawnerForWindowsDiagnostics extends Context.Service<
  UseChildProcessSpawnerForWindowsDiagnostics,
  boolean
>()("threadlines/diagnostics/UseChildProcessSpawnerForWindowsDiagnostics") {}

export const useChildProcessSpawnerForWindowsLayer = Layer.succeed(
  UseChildProcessSpawnerForWindowsDiagnostics,
  true,
);

export class ProcessDiagnosticsError extends Schema.TaggedError<ProcessDiagnosticsError>()(
  "ProcessDiagnosticsError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
const isProcessDiagnosticsError = Schema.is(ProcessDiagnosticsError);

function toProcessDiagnosticsError(message: string, cause?: unknown): ProcessDiagnosticsError {
  return new ProcessDiagnosticsError({
    message,
    ...(cause === undefined ? {} : { cause }),
  });
}

function parsePositiveInt(value: string): number | null {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseNonNegativeInt(value: string): number | null {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseNumber(value: string): number | null {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * `ps time` in milliseconds: `398:51.57` (macOS, minutes and seconds) or
 * `[1-]02:03:04` (Linux, whole seconds). Null when it reads as neither.
 */
export function parsePosixCpuTime(value: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(value);
  if (!match) return null;
  const [, days = "0", hours = "0", minutes = "0", seconds = "0"] = match;
  const total = ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
  return Number.isFinite(total) ? Math.round(total * 1000) : null;
}

export function parsePosixProcessRows(output: string): ReadonlyArray<ProcessRow> {
  const rows: ProcessRow[] = [];
  const rowPattern =
    /^\s*(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+([+-]?(?:\d+\.?\d*|\.\d+))\s+(\d+)\s+(\S+)\s+(\S+)\s+(.+)$/;

  for (const line of output.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;

    const match = rowPattern.exec(line);
    if (!match) continue;

    const pidText = match[1];
    const ppidText = match[2];
    const pgidText = match[3];
    const status = match[4];
    const cpuText = match[5];
    const rssText = match[6];
    const elapsed = match[7];
    const cpuTimeText = match[8];
    const command = match[9];
    if (
      pidText === undefined ||
      ppidText === undefined ||
      pgidText === undefined ||
      status === undefined ||
      cpuText === undefined ||
      rssText === undefined ||
      elapsed === undefined ||
      cpuTimeText === undefined ||
      command === undefined
    ) {
      continue;
    }

    const pid = parsePositiveInt(pidText);
    const ppid = parseNonNegativeInt(ppidText);
    const pgid = Number.parseInt(pgidText, 10);
    const cpuPercent = parseNumber(cpuText);
    const rssKiB = parseNonNegativeInt(rssText);
    if (
      pid === null ||
      ppid === null ||
      !Number.isInteger(pgid) ||
      cpuPercent === null ||
      rssKiB === null ||
      !status ||
      !elapsed ||
      !command
    ) {
      continue;
    }

    rows.push({
      pid,
      ppid,
      pgid,
      status,
      cpuPercent,
      rssBytes: rssKiB * 1024,
      elapsed,
      command,
      cpuTimeMs: parsePosixCpuTime(cpuTimeText) ?? undefined,
    });
  }

  return rows;
}

export interface WindowsProcessRow extends ProcessRow {
  /** Cumulative kernel+user CPU time in 100ns units, or null when the query
   *  did not report it (e.g. protected processes, all-process queries). */
  readonly cpuTime100ns: number | null;
}

function normalizeWindowsProcessRow(value: unknown): WindowsProcessRow | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const pid = typeof record.ProcessId === "number" ? record.ProcessId : null;
  const ppid = typeof record.ParentProcessId === "number" ? record.ParentProcessId : null;
  const commandLine =
    typeof record.CommandLine === "string" && record.CommandLine.trim().length > 0
      ? record.CommandLine
      : typeof record.Name === "string"
        ? record.Name
        : null;
  const workingSet =
    typeof record.WorkingSetSize === "number" && Number.isFinite(record.WorkingSetSize)
      ? Math.max(0, Math.round(record.WorkingSetSize))
      : 0;
  const cpuTime100ns =
    typeof record.CpuTime100ns === "number" &&
    Number.isFinite(record.CpuTime100ns) &&
    record.CpuTime100ns >= 0
      ? record.CpuTime100ns
      : null;

  if (!pid || pid <= 0 || ppid === null || ppid < 0 || !commandLine) return null;
  return {
    pid,
    ppid,
    pgid: null,
    status: typeof record.Status === "string" && record.Status.length > 0 ? record.Status : "Live",
    cpuPercent: 0,
    rssBytes: workingSet,
    elapsed: "",
    command: commandLine,
    cpuTime100ns,
  };
}

export function parseWindowsProcessRows(output: string): ReadonlyArray<WindowsProcessRow> {
  if (output.trim().length === 0) return [];
  try {
    const parsed = JSON.parse(output) as unknown;
    const records = Array.isArray(parsed) ? parsed : [parsed];
    return records.flatMap((record) => {
      const row = normalizeWindowsProcessRow(record);
      return row ? [row] : [];
    });
  } catch {
    return [];
  }
}

const WINDOWS_CPU_MIN_SAMPLE_INTERVAL_MS = 250;

interface WindowsCpuSample {
  readonly cpuTime100ns: number;
  readonly sampledAtMs: number;
  readonly cpuPercent: number;
}

/** Derives per-process CPU percentages from cumulative CPU-time deltas
 *  between successive Windows process queries. The first observation of a
 *  pid (and a pid whose CPU time went backwards, i.e. pid reuse) reports 0%
 *  until the next sample establishes a baseline. State is pruned to the pids
 *  present in the latest query. */
export function makeWindowsCpuTracker(): {
  readonly apply: (
    rows: ReadonlyArray<WindowsProcessRow>,
    nowMs: number,
  ) => ReadonlyArray<ProcessRow>;
} {
  let previousByPid = new Map<number, WindowsCpuSample>();
  return {
    apply(rows, nowMs) {
      const nextByPid = new Map<number, WindowsCpuSample>();
      const result = rows.map(({ cpuTime100ns, ...row }) => {
        if (cpuTime100ns === null) {
          return row;
        }
        const previous = previousByPid.get(row.pid);
        let sample: WindowsCpuSample;
        if (previous === undefined || cpuTime100ns < previous.cpuTime100ns) {
          sample = { cpuTime100ns, sampledAtMs: nowMs, cpuPercent: 0 };
        } else if (nowMs - previous.sampledAtMs < WINDOWS_CPU_MIN_SAMPLE_INTERVAL_MS) {
          // Too close to the previous sample for a stable delta (e.g. a
          // one-off diagnostics read racing the periodic sampler); keep the
          // previous baseline and value.
          sample = previous;
        } else {
          const cpuMs = (cpuTime100ns - previous.cpuTime100ns) / 10_000;
          const wallMs = nowMs - previous.sampledAtMs;
          sample = {
            cpuTime100ns,
            sampledAtMs: nowMs,
            cpuPercent: Math.round((cpuMs / wallMs) * 1000) / 10,
          };
        }
        nextByPid.set(row.pid, sample);
        return { ...row, cpuPercent: sample.cpuPercent };
      });
      previousByPid = nextByPid;
      return result;
    },
  };
}

const windowsCpuTracker = makeWindowsCpuTracker();

function normalizeListeningPortRow(value: unknown): ListeningPortRow | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const port = typeof record.LocalPort === "number" ? record.LocalPort : null;
  const pid = typeof record.OwningProcess === "number" ? record.OwningProcess : null;
  const command =
    typeof record.CommandLine === "string" && record.CommandLine.trim().length > 0
      ? record.CommandLine.trim()
      : typeof record.Name === "string" && record.Name.trim().length > 0
        ? record.Name.trim()
        : null;

  if (!port || port <= 0 || !pid || pid <= 0 || !command) return null;
  return { port, pid, command };
}

export function parseWindowsListeningPortRows(output: string): ReadonlyArray<ListeningPortRow> {
  if (output.trim().length === 0) return [];
  try {
    const parsed = JSON.parse(output) as unknown;
    const records = Array.isArray(parsed) ? parsed : [parsed];
    return records.flatMap((record) => {
      const row = normalizeListeningPortRow(record);
      return row ? [row] : [];
    });
  } catch {
    return [];
  }
}

export function parseWindowsNetstatListeningPortRows(
  output: string,
  ports: ReadonlyArray<number>,
  options?: { readonly all?: boolean },
): ReadonlyArray<ListeningPortRow> {
  const safePorts = uniquePositivePorts(ports);
  const rows: ListeningPortRow[] = [];
  const seen = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 5 || parts[0]?.toUpperCase() !== "TCP") continue;
    const localAddress = parts[1];
    const foreignAddress = parts[2] ?? "";
    const state = parts[3] ?? "";
    const pidText = parts[4];
    if (!localAddress || !isWindowsNetstatListeningRow(foreignAddress, state) || !pidText) {
      continue;
    }
    const portMatch = /:(\d+)$/.exec(localAddress);
    const port = portMatch?.[1] ? parsePositiveInt(portMatch[1]) : null;
    const pid = parsePositiveInt(pidText);
    if (port === null || pid === null) continue;
    if (options?.all !== true && !safePorts.includes(port)) continue;
    const key = `${port}:${pid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ port, pid, command: `PID ${pid}` });
  }
  return rows;
}

export function parsePosixLsofListeningPortRows(output: string): ReadonlyArray<ListeningPortRow> {
  const rows: ListeningPortRow[] = [];
  let currentPid: number | null = null;
  let currentCommand: string | null = null;

  for (const line of output.split(/\r?\n/)) {
    if (line.length < 2) continue;
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") {
      currentPid = parsePositiveInt(value);
      currentCommand = null;
      continue;
    }
    if (tag === "c") {
      currentCommand = value.trim() || null;
      continue;
    }
    if (tag !== "n" || currentPid === null || currentCommand === null) {
      continue;
    }
    const portMatch = /:(\d+)(?:\s|$)/.exec(value);
    const port = portMatch?.[1] ? parsePositiveInt(portMatch[1]) : null;
    if (port !== null) {
      rows.push({ port, pid: currentPid, command: currentCommand });
    }
  }

  return rows;
}

export function buildDescendantEntries(
  rows: ReadonlyArray<ProcessRow>,
  serverPid: number,
): ReadonlyArray<ServerProcessDiagnosticsEntry> {
  const childrenByParent = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const children = childrenByParent.get(row.ppid) ?? [];
    children.push(row);
    childrenByParent.set(row.ppid, children);
  }
  for (const children of childrenByParent.values()) {
    children.sort((left, right) => left.pid - right.pid);
  }

  const entries: ServerProcessDiagnosticsEntry[] = [];
  const visited = new Set<number>();
  const rootChildren = childrenByParent.get(serverPid) ?? [];
  const stack = rootChildren.toReversed().map((row) => ({ row, depth: 0 }));

  while (stack.length > 0) {
    const item = stack.pop();
    if (!item || visited.has(item.row.pid)) continue;
    visited.add(item.row.pid);

    const children = childrenByParent.get(item.row.pid) ?? [];
    entries.push({
      pid: item.row.pid,
      ppid: item.row.ppid,
      pgid: Option.fromNullishOr(item.row.pgid),
      status: item.row.status,
      cpuPercent: item.row.cpuPercent,
      rssBytes: item.row.rssBytes,
      elapsed: item.row.elapsed || "n/a",
      command: item.row.command,
      depth: item.depth,
      childPids: children.map((child) => child.pid),
    });

    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child) {
        stack.push({ row: child, depth: item.depth + 1 });
      }
    }
  }

  return entries;
}

export function isDiagnosticsQueryProcess(row: ProcessRow, serverPid: number): boolean {
  if (row.ppid !== serverPid) return false;

  const command = row.command.trim();
  return (
    POSIX_PROCESS_QUERY_PATTERN.test(command) ||
    (/\bpowershell(?:\.exe)?\b/i.test(command) &&
      /\bGet-CimInstance\s+Win32_Process\b/i.test(command))
  );
}

function makeResult(input: {
  readonly serverPid: number;
  readonly rows: ReadonlyArray<ProcessRow>;
  readonly readAt: DateTime.Utc;
  readonly error?: string;
}): ServerProcessDiagnosticsResult {
  const readAt = input.readAt;
  const rows = input.rows.filter((row) => !isDiagnosticsQueryProcess(row, input.serverPid));
  const processes = buildDescendantEntries(rows, input.serverPid);
  const totalRssBytes = processes.reduce((total, process) => total + process.rssBytes, 0);
  const totalCpuPercent = processes.reduce((total, process) => total + process.cpuPercent, 0);

  return {
    serverPid: input.serverPid,
    readAt,
    processCount: processes.length,
    totalRssBytes,
    totalCpuPercent,
    processes,
    error: input.error ? Option.some({ message: input.error }) : Option.none(),
  };
}

interface ProcessOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** `stdout` is only the start of what the command printed. */
  readonly truncated: boolean;
}

const runProcess = Effect.fn("runProcess")(
  function* (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly errorMessage: string;
    readonly env?: Record<string, string>;
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        input.command,
        input.args,
        hideWindowsConsole({
          cwd: process.cwd(),
          shell: false,
          ...(input.env ? { env: input.env, extendEnv: true } : {}),
        }),
      ),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({
          stream: child.stdout,
          maxBytes: PROCESS_QUERY_MAX_OUTPUT_BYTES,
          truncatedMarker: "\n\n[truncated]",
        }),
        collectUint8StreamText({
          stream: child.stderr,
          maxBytes: PROCESS_QUERY_MAX_OUTPUT_BYTES,
          truncatedMarker: "\n\n[truncated]",
        }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );

    return {
      exitCode,
      stdout: stdout.text,
      stderr: stderr.text,
      truncated: stdout.truncated,
    } satisfies ProcessOutput;
  },
  (effect, input) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOption(Duration.millis(PROCESS_QUERY_TIMEOUT_MS)),
      Effect.flatMap((result) =>
        Option.match(result, {
          onNone: () => Effect.fail(toProcessDiagnosticsError(`${input.errorMessage} timed out.`)),
          onSome: Effect.succeed,
        }),
      ),
      Effect.mapError((cause) =>
        isProcessDiagnosticsError(cause)
          ? cause
          : toProcessDiagnosticsError(input.errorMessage, cause),
      ),
    ),
);

function readPosixProcessRows(): Effect.Effect<
  ReadonlyArray<ProcessRow>,
  ProcessDiagnosticsError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  return runProcess({
    command: "ps",
    // `ww`: with COLUMNS set, Linux cuts every line to that width.
    args: ["-axwwo", POSIX_PROCESS_QUERY_COMMAND],
    // Without a UTF-8 locale, ps replaces every letter that is not ASCII.
    env: { LC_ALL: process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8" },
    errorMessage: "Failed to query process diagnostics.",
  }).pipe(
    Effect.flatMap((result) =>
      result.exitCode !== 0 || result.truncated
        ? Effect.fail(
            toProcessDiagnosticsError(
              result.stderr.trim() || (result.truncated ? "ps printed too much." : "ps failed."),
            ),
          )
        : Effect.succeed(parsePosixProcessRows(result.stdout)),
    ),
  );
}

/** CPU load is reported as raw cumulative CPU time (`CpuTime100ns`) rather
 *  than a WMI percentage: `Win32_PerfFormattedData_PerfProc_Process` makes
 *  the WMI provider host compute percentages for every process on the
 *  machine and is expensive enough to show up as system-wide CPU spikes when
 *  sampled periodically. Percentages are derived in-process from deltas
 *  between samples (see `makeWindowsCpuTracker`). */
export function buildWindowsProcessQueryCommand(serverPid = process.pid): string {
  const safeServerPid =
    Number.isInteger(serverPid) && serverPid > 0 ? Math.trunc(serverPid) : process.pid;
  return [
    `$serverPid = ${safeServerPid};`,
    "$rowsByPid = @{};",
    "$allRows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,Status,WorkingSetSize,KernelModeTime,UserModeTime -ErrorAction Stop);",
    "$childrenByParent = @{};",
    "foreach ($row in $allRows) {",
    "$parentPid = [int]$row.ParentProcessId;",
    "if (-not $childrenByParent.ContainsKey($parentPid)) { $childrenByParent[$parentPid] = [System.Collections.Generic.List[object]]::new() }",
    "$childrenByParent[$parentPid].Add($row)",
    "}",
    "$root = $allRows | Where-Object { $_.ProcessId -eq $serverPid } | Select-Object -First 1;",
    "if ($root) { $rowsByPid[[int]$root.ProcessId] = $root }",
    "$visitedParents = [System.Collections.Generic.HashSet[int]]::new();",
    "$queue = [System.Collections.Generic.Queue[int]]::new();",
    "$queue.Enqueue($serverPid);",
    "while ($queue.Count -gt 0) {",
    "$parentPid = $queue.Dequeue();",
    "if (-not $visitedParents.Add($parentPid)) { continue }",
    "if (-not $childrenByParent.ContainsKey($parentPid)) { continue }",
    "foreach ($child in $childrenByParent[$parentPid]) {",
    "$childPid = [int]$child.ProcessId;",
    "if (-not $rowsByPid.ContainsKey($childPid)) {",
    "$rowsByPid[$childPid] = $child;",
    "$queue.Enqueue($childPid)",
    "}",
    "}",
    "};",
    "@($rowsByPid.Values | ForEach-Object {",
    "[pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; Name = $_.Name; CommandLine = $_.CommandLine; Status = $_.Status; WorkingSetSize = $_.WorkingSetSize; CpuTime100ns = [uint64]$_.KernelModeTime + [uint64]$_.UserModeTime }",
    "}) | ConvertTo-Json -Compress -Depth 3",
  ].join(" ");
}

function shouldUseWarmWindowsWorker(): Effect.Effect<boolean> {
  if (process.platform !== "win32") return Effect.succeed(false);
  return Effect.serviceOption(UseChildProcessSpawnerForWindowsDiagnostics).pipe(
    Effect.map((flag) => !Option.getOrElse(flag, () => false)),
  );
}

function readWindowsProcessRows(): Effect.Effect<
  ReadonlyArray<ProcessRow>,
  ProcessDiagnosticsError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  return Effect.gen(function* () {
    const queryCommand = buildWindowsProcessQueryCommand();
    const useWarmWorker = yield* shouldUseWarmWindowsWorker();
    if (useWarmWorker) {
      const warmStdout = yield* Effect.promise(() =>
        readWindowsServerTreeDiagnosticsJson(process.pid, queryCommand, PROCESS_QUERY_TIMEOUT_MS),
      );
      if (warmStdout !== null && warmStdout.trim().length > 0) {
        const now = yield* DateTime.now;
        return windowsCpuTracker.apply(
          parseWindowsProcessRows(warmStdout),
          DateTime.toEpochMillis(now),
        );
      }
    }
    const result = yield* runProcess({
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", queryCommand],
      errorMessage: "Failed to query process diagnostics.",
    });
    if (result.exitCode !== 0) {
      return yield* Effect.fail(
        toProcessDiagnosticsError(result.stderr.trim() || "PowerShell process query failed."),
      );
    }
    const now = yield* DateTime.now;
    return windowsCpuTracker.apply(
      parseWindowsProcessRows(result.stdout),
      DateTime.toEpochMillis(now),
    );
  });
}

function buildWindowsAllProcessQueryCommand(): string {
  return [
    "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine,Status,WorkingSetSize -ErrorAction Stop | ForEach-Object {",
    "[pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; Name = $_.Name; CommandLine = $_.CommandLine; Status = $_.Status; WorkingSetSize = $_.WorkingSetSize }",
    "} | ConvertTo-Json -Compress -Depth 3 |",
    // The console's code page would garble every letter that is not ASCII.
    "ForEach-Object { [regex]::Replace($_, '[^\\x00-\\x7F]', { '\\u{0:x4}' -f [int][char]$args[0].Value }) }",
  ].join(" ");
}

function readWindowsAllProcessRows(): Effect.Effect<
  ReadonlyArray<ProcessRow>,
  ProcessDiagnosticsError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  return Effect.gen(function* () {
    const queryCommand = buildWindowsAllProcessQueryCommand();
    const useWarmWorker = yield* shouldUseWarmWindowsWorker();
    if (useWarmWorker) {
      const warmStdout = yield* Effect.promise(() =>
        runWindowsPowerShellQuery(queryCommand, PROCESS_QUERY_TIMEOUT_MS),
      );
      if (warmStdout !== null && warmStdout.trim().length > 0) {
        return parseWindowsProcessRows(warmStdout);
      }
    }
    const result = yield* runProcess({
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", queryCommand],
      errorMessage: "Failed to query process diagnostics.",
    });
    if (result.exitCode !== 0) {
      return yield* Effect.fail(
        toProcessDiagnosticsError(result.stderr.trim() || "PowerShell process query failed."),
      );
    }
    return parseWindowsProcessRows(result.stdout);
  });
}

/** Every process on the computer. On Windows `readProcessRows` has only this server's own. */
export function readAllProcessRows(
  platform = process.platform,
): Effect.Effect<
  ReadonlyArray<ProcessRow>,
  ProcessDiagnosticsError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  return (platform === "win32" ? readWindowsAllProcessRows() : readPosixProcessRows()).pipe(
    // An answer that could not be parsed is empty too, and must not read as "nothing runs".
    Effect.filterOrFail(
      (rows) => rows.length > 0,
      () => toProcessDiagnosticsError("The process query returned nothing."),
    ),
  );
}

function uniquePositivePorts(ports: ReadonlyArray<number>): number[] {
  return [...new Set(ports.filter((port) => Number.isInteger(port) && port > 0 && port <= 65535))]
    .map((port) => Math.trunc(port))
    .sort((left, right) => left - right);
}

function uniquePositivePids(pids: ReadonlyArray<number>): number[] {
  // pid 1 is init/launchd — orphan reparenting and pid mentions mined from
  // chat prose can both surface it, and it can never be a background run.
  return [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 1))]
    .map((pid) => Math.trunc(pid))
    .sort((left, right) => left - right);
}

export function buildWindowsListeningPortQueryCommand(
  ports: ReadonlyArray<number>,
  options?: { readonly all?: boolean },
): string {
  const safePorts = uniquePositivePorts(ports);
  if (safePorts.length === 0 && options?.all !== true) {
    return "@() | ConvertTo-Json -Compress -Depth 3";
  }
  const connectionQuery =
    safePorts.length > 0
      ? "$connections = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $ports -contains [int]$_.LocalPort });"
      : "$connections = @(Get-NetTCPConnection -State Listen -ErrorAction Stop);";
  return [
    `$ports = @(${safePorts.join(",")});`,
    connectionQuery,
    "$processIds = [System.Collections.Generic.HashSet[int]]::new();",
    "foreach ($connection in $connections) { [void]$processIds.Add([int]$connection.OwningProcess) }",
    "$processesByPid = @{};",
    "if ($processIds.Count -gt 0) {",
    "Get-CimInstance Win32_Process -Property ProcessId,Name,CommandLine -ErrorAction SilentlyContinue | ForEach-Object {",
    "$processId = [int]$_.ProcessId;",
    "if ($processIds.Contains($processId)) { $processesByPid[$processId] = $_ }",
    "}",
    "}",
    "@($connections | ForEach-Object {",
    // Not `$pid`: PowerShell variables ignore case, and `$PID` is its own,
    // read-only, so assigning it stops the script.
    "$owningPid = [int]$_.OwningProcess;",
    "$process = $processesByPid[$owningPid];",
    "[pscustomobject]@{ LocalPort = [int]$_.LocalPort; OwningProcess = $owningPid; Name = if ($process) { $process.Name } else { '' }; CommandLine = if ($process -and $process.CommandLine) { $process.CommandLine } elseif ($process) { $process.Name } else { '' } }",
    "}) | ConvertTo-Json -Compress -Depth 3",
  ].join(" ");
}

function readWindowsListeningPortRows(
  ports: ReadonlyArray<number>,
  options?: { readonly all?: boolean },
): Effect.Effect<
  ReadonlyArray<ListeningPortRow>,
  ProcessDiagnosticsError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const safePorts = uniquePositivePorts(ports);
  if (safePorts.length === 0 && options?.all !== true) return Effect.succeed([]);
  const readPowerShellRows = runProcess({
    command: resolveWindowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe"),
    args: [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      buildWindowsListeningPortQueryCommand(safePorts, options),
    ],
    errorMessage: "Failed to query local listening ports.",
  }).pipe(
    Effect.flatMap((result) =>
      result.exitCode !== 0
        ? Effect.fail(
            toProcessDiagnosticsError(result.stderr.trim() || "PowerShell port query failed."),
          )
        : Effect.succeed(parseWindowsListeningPortRows(result.stdout)),
    ),
  );
  const readNetstatRows = readWindowsNetstatListeningPortRows(safePorts, options);
  return readNetstatRows.pipe(Effect.catch(() => readPowerShellRows));
}

function readWindowsNetstatListeningPortRows(
  ports: ReadonlyArray<number>,
  options?: { readonly all?: boolean },
): Effect.Effect<
  ReadonlyArray<ListeningPortRow>,
  ProcessDiagnosticsError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const safePorts = uniquePositivePorts(ports);
  if (safePorts.length === 0 && options?.all !== true) return Effect.succeed([]);
  return runProcess({
    command: resolveWindowsSystemExecutable("netstat.exe"),
    // Omit `-p tcp` on Windows because it excludes IPv6 (`[::1]`/`[::]`) TCP listeners.
    args: ["-ano"],
    errorMessage: "Failed to query local listening ports with netstat.",
  }).pipe(
    Effect.flatMap((result) =>
      result.exitCode !== 0
        ? Effect.fail(toProcessDiagnosticsError(result.stderr.trim() || "netstat failed."))
        : Effect.succeed(parseWindowsNetstatListeningPortRows(result.stdout, safePorts, options)),
    ),
  );
}

/**
 * Parses `ss -ltnp` (Linux, iproute2): the local address is the fourth
 * column, and each process listening there is a `("name",pid=N,fd=M)` in the
 * last one. Without the right to see a process, ss leaves it out.
 */
export function parseSsListeningPortRows(output: string): ReadonlyArray<ListeningPortRow> {
  const rows: ListeningPortRow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts[0] !== "LISTEN" || parts.length < 5) continue;
    const portMatch = /:(\d+)$/.exec(parts[3] ?? "");
    const port = portMatch?.[1] ? parsePositiveInt(portMatch[1]) : null;
    if (port === null) continue;
    for (const user of line.matchAll(/\("([^"]*)",pid=(\d+),/g)) {
      const pid = parsePositiveInt(user[2] ?? "");
      if (pid !== null) rows.push({ port, pid, command: user[1] || `PID ${pid}` });
    }
  }
  return rows;
}

function readPosixListeningPortRows(
  ports: ReadonlyArray<number>,
  options?: { readonly all?: boolean },
  platform: NodeJS.Platform = process.platform,
): Effect.Effect<
  ReadonlyArray<ListeningPortRow>,
  ProcessDiagnosticsError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const safePorts = uniquePositivePorts(ports);
  if (safePorts.length === 0 && options?.all !== true) return Effect.succeed([]);
  const wanted = (rows: ReadonlyArray<ListeningPortRow>) =>
    options?.all === true ? rows : rows.filter((row) => safePorts.includes(row.port));
  // lsof exits non-zero when it finds nothing, and also when some processes
  // can't be read while it still lists the others: what it printed counts.
  const readLsof = runProcess({
    command: "lsof",
    args: ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"],
    errorMessage: "Failed to query local listening ports.",
  }).pipe(Effect.map((result) => wanted(parsePosixLsofListeningPortRows(result.stdout))));
  if (platform !== "linux") return readLsof;
  // Many Linux installs have no lsof; ss comes with the system.
  return readLsof.pipe(
    Effect.catch(() =>
      runProcess({
        command: "ss",
        args: ["-ltnp"],
        errorMessage: "Failed to query local listening ports with ss.",
      }).pipe(
        Effect.flatMap((result) =>
          result.exitCode !== 0
            ? Effect.fail(toProcessDiagnosticsError(result.stderr.trim() || "ss failed."))
            : Effect.succeed(wanted(parseSsListeningPortRows(result.stdout))),
        ),
      ),
    ),
  );
}

/**
 * The processes listening for TCP connections on `ports` (every port with
 * `all`): lsof on macOS and Linux (ss when Linux has no lsof), netstat on
 * Windows (PowerShell when netstat fails).
 */
export function readListeningPortRows(
  ports: ReadonlyArray<number>,
  options?: { readonly all?: boolean },
  platform = process.platform,
): Effect.Effect<
  ReadonlyArray<ListeningPortRow>,
  ProcessDiagnosticsError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  return platform === "win32"
    ? readWindowsListeningPortRows(ports, options)
    : readPosixListeningPortRows(ports, options, platform);
}

/**
 * The program a Windows process runs ("node.exe"), from `tasklist`: netstat
 * names no process, and the server's own process query covers only its
 * descendants. Null when it has ended or can't be read.
 */
export function readWindowsProcessName(
  pid: number,
): Effect.Effect<string | null, never, ChildProcessSpawner.ChildProcessSpawner> {
  if (!Number.isInteger(pid) || pid <= 0) return Effect.succeed(null);
  return Effect.gen(function* () {
    const useWarmWorker = yield* shouldUseWarmWindowsWorker();
    if (useWarmWorker) {
      const fast = yield* Effect.promise(() =>
        readWindowsProcessNameFast(pid, PROCESS_QUERY_TIMEOUT_MS),
      );
      if (fast !== undefined) {
        return fast;
      }
    }
    return yield* runProcess({
      command: resolveWindowsSystemExecutable("tasklist.exe"),
      args: ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
      errorMessage: "Failed to read the process name.",
    }).pipe(
      Effect.map((result) => parseTasklistProcessName(result.stdout, pid)),
      Effect.catch(() => Effect.succeed(null)),
    );
  });
}

/** The image name of `pid` in `tasklist /FO CSV /NH` output. */
export function parseTasklistProcessName(output: string, pid: number): string | null {
  for (const line of output.split(/\r?\n/)) {
    const match = /^"([^"]+)","(\d+)"/.exec(line.trim());
    if (match && Number(match[2]) === pid) return match[1] ?? null;
  }
  return null;
}

export const readProcessRows = (platform = process.platform) =>
  platform === "win32" ? readWindowsProcessRows() : readPosixProcessRows();

interface ProcessSnapshotEntry {
  readonly rows: ReadonlyArray<ProcessRow> | null;
  readonly expiresAtMs: number;
  readonly retryAtMs: number;
  readonly consecutiveFailures: number;
  readonly lastError: ProcessDiagnosticsError | null;
}

interface ProcessSnapshotState {
  readonly tree: ProcessSnapshotEntry;
  readonly all: ProcessSnapshotEntry;
}

export interface MakeProcessSnapshotOptions {
  readonly platform?: NodeJS.Platform;
  readonly ttlMs?: number;
  readonly initialFailureBackoffMs?: number;
  readonly maxFailureBackoffMs?: number;
  /** Any failure becomes a {@link ProcessDiagnosticsError}. */
  readonly queryTree?: () => Effect.Effect<ReadonlyArray<ProcessRow>, Error>;
  readonly queryAll?: () => Effect.Effect<ReadonlyArray<ProcessRow>, Error>;
}

function emptyProcessSnapshotEntry(): ProcessSnapshotEntry {
  return {
    rows: null,
    expiresAtMs: 0,
    retryAtMs: 0,
    consecutiveFailures: 0,
    lastError: null,
  };
}

export const makeProcessSnapshot = Effect.fn("makeProcessSnapshot")(function* (
  options: MakeProcessSnapshotOptions = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const forceSpawner = Option.getOrElse(
    yield* Effect.serviceOption(UseChildProcessSpawnerForWindowsDiagnostics),
    () => false,
  );
  const platform = options.platform ?? process.platform;
  const ttlMs = Math.max(0, options.ttlMs ?? PROCESS_SNAPSHOT_TTL_MS);
  const initialFailureBackoffMs = Math.max(
    1,
    options.initialFailureBackoffMs ?? PROCESS_SNAPSHOT_INITIAL_FAILURE_BACKOFF_MS,
  );
  const maxFailureBackoffMs = Math.max(
    initialFailureBackoffMs,
    options.maxFailureBackoffMs ?? PROCESS_SNAPSHOT_MAX_FAILURE_BACKOFF_MS,
  );
  const provideSnapshotEnv = <A, E>(
    effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>,
  ) => {
    const withSpawner = Effect.provideService(
      effect,
      ChildProcessSpawner.ChildProcessSpawner,
      spawner,
    );
    return forceSpawner
      ? Effect.provideService(withSpawner, UseChildProcessSpawnerForWindowsDiagnostics, true)
      : withSpawner;
  };
  const queryTree = options.queryTree ?? (() => provideSnapshotEnv(readProcessRows(platform)));
  const queryAll = options.queryAll ?? (() => provideSnapshotEnv(readAllProcessRows(platform)));
  const state = yield* Ref.make<ProcessSnapshotState>({
    tree: emptyProcessSnapshotEntry(),
    all: emptyProcessSnapshotEntry(),
  });
  const querySemaphore = yield* Semaphore.make(1);

  const readSnapshot = (kind: keyof ProcessSnapshotState) =>
    Effect.gen(function* () {
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const current = (yield* Ref.get(state))[kind];
      if (current.rows !== null && now < current.expiresAtMs) {
        return current.rows;
      }

      return yield* querySemaphore.withPermits(1)(
        Effect.gen(function* () {
          const lockedNow = DateTime.toEpochMillis(yield* DateTime.now);
          const lockedState = yield* Ref.get(state);
          const lockedEntry = lockedState[kind];
          if (lockedEntry.rows !== null && lockedNow < lockedEntry.expiresAtMs) {
            return lockedEntry.rows;
          }
          if (lockedNow < lockedEntry.retryAtMs) {
            if (lockedEntry.rows !== null) {
              return lockedEntry.rows;
            }
            return yield* Effect.fail(
              lockedEntry.lastError ??
                toProcessDiagnosticsError("Process diagnostics are temporarily backing off."),
            );
          }

          const query = kind === "tree" ? queryTree() : queryAll();
          return yield* query.pipe(
            Effect.mapError((cause) =>
              isProcessDiagnosticsError(cause)
                ? cause
                : toProcessDiagnosticsError("Failed to query process diagnostics.", cause),
            ),
            Effect.tap((rows) =>
              DateTime.now.pipe(
                Effect.flatMap((completedAt) =>
                  Ref.update(state, (latest) => ({
                    ...latest,
                    [kind]: {
                      rows,
                      expiresAtMs: DateTime.toEpochMillis(completedAt) + ttlMs,
                      retryAtMs: 0,
                      consecutiveFailures: 0,
                      lastError: null,
                    },
                  })),
                ),
              ),
            ),
            Effect.catch((error) =>
              Effect.gen(function* () {
                const failedAt = DateTime.toEpochMillis(yield* DateTime.now);
                const consecutiveFailures = lockedEntry.consecutiveFailures + 1;
                const failureBackoffMs = Math.min(
                  maxFailureBackoffMs,
                  initialFailureBackoffMs * 2 ** Math.min(consecutiveFailures - 1, 10),
                );
                yield* Ref.update(state, (latest) => ({
                  ...latest,
                  [kind]: {
                    ...lockedEntry,
                    expiresAtMs: 0,
                    retryAtMs: failedAt + failureBackoffMs,
                    consecutiveFailures,
                    lastError: error,
                  },
                }));
                return yield* lockedEntry.rows !== null
                  ? Effect.succeed(lockedEntry.rows)
                  : Effect.fail(error);
              }),
            ),
          );
        }),
      );
    });

  return ProcessSnapshot.of({
    readTree: readSnapshot("tree"),
    readAll: readSnapshot("all"),
  });
});

export const processSnapshotLayer = Layer.effect(ProcessSnapshot, makeProcessSnapshot());

export function aggregateProcessDiagnostics(input: {
  readonly serverPid: number;
  readonly rows: ReadonlyArray<ProcessRow>;
  readonly readAt: DateTime.Utc;
  readonly error?: string;
}): ServerProcessDiagnosticsResult {
  return makeResult(input);
}

function assertDescendantPid(
  pid: number,
): Effect.Effect<void, ProcessDiagnosticsError, ChildProcessSpawner.ChildProcessSpawner> {
  if (pid === process.pid) {
    return Effect.fail(
      toProcessDiagnosticsError("Refusing to signal the Threadlines server process."),
    );
  }

  return readProcessRows().pipe(
    Effect.flatMap((rows) => {
      const filteredRows = rows.filter((row) => !isDiagnosticsQueryProcess(row, process.pid));
      const descendant = buildDescendantEntries(filteredRows, process.pid).some(
        (entry) => entry.pid === pid,
      );
      return descendant
        ? Effect.void
        : Effect.fail(
            toProcessDiagnosticsError(
              `Process ${pid} is not a live descendant of the Threadlines server.`,
            ),
          );
    }),
  );
}

function localhostPortFromUrl(value: string): number | null {
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    if (
      hostname !== "localhost" &&
      hostname !== "127.0.0.1" &&
      hostname !== "[::1]" &&
      hostname !== "::1"
    ) {
      return null;
    }
    if (url.port.length > 0) {
      return parsePositiveInt(url.port);
    }
    if (url.protocol === "http:") return 80;
    if (url.protocol === "https:") return 443;
    return null;
  } catch {
    return null;
  }
}

function compactCommand(command: string): string {
  const normalized =
    normalizeTerminalActivityCommand(command) ?? command.replace(/\s+/g, " ").trim();
  return normalized.length <= 140 ? normalized : `${normalized.slice(0, 137)}...`;
}

function normalizeCommandSearchText(value: string): string {
  return value.toLowerCase().replace(/\\/g, "/").replace(/\s+/g, " ").trim();
}

const standaloneCommandHintExecutables = new Set([
  "bash",
  "bun",
  "cargo",
  "cmd",
  "deno",
  "dotnet",
  "go",
  "node",
  "npm",
  "npx",
  "pnpm",
  "powershell",
  "pwsh",
  "py",
  "python",
  "ruby",
  "sh",
  "sleep",
  "vite",
  "vp",
  "yarn",
]);

function stripCommandHintHead(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  const basename = normalized.split("/").findLast((part) => part.length > 0) ?? value;
  return basename.replace(/\.(?:exe|cmd|bat|ps1)$/i, "");
}

function standaloneCommandHintToken(value: string): string | null {
  if (value.length > 220 || /[.!?]\s/.test(value)) {
    return null;
  }
  const quotedPathMatch = /^["']([^"']+)["'](?:\s+|$)/.exec(value);
  const head = quotedPathMatch?.[1] ?? value.split(/\s+/, 1)[0] ?? "";
  const strippedHead = stripCommandHintHead(head);
  const isPathLike = /^([a-z]:\/|\.{0,2}\/|\/)/i.test(head) || head.includes("/");
  if (!isPathLike && !standaloneCommandHintExecutables.has(strippedHead)) {
    return null;
  }
  return value;
}

function commandHintScriptTokens(value: string): string[] {
  const scriptMatch = /\s-e\s+(?:"([^"]+)"|'([^']+)'|(.+))$/i.exec(value);
  const script = scriptMatch
    ? (scriptMatch[1] ?? scriptMatch[2] ?? scriptMatch[3] ?? "").trim()
    : "";
  if (script.length === 0) {
    return [];
  }
  const tokens: string[] = [];
  for (const quotedText of script.matchAll(/["']([^"']{8,80})["']/g)) {
    const token = quotedText[1]?.trim();
    if (token && !tokens.includes(token)) {
      tokens.push(token);
    }
  }
  const compactScript = script.replace(/\s+/g, " ").trim();
  if (compactScript.length >= 24) {
    tokens.push(compactScript.slice(0, 120));
  }
  return tokens;
}

function commandHintTokens(hints: ReadonlyArray<string>): string[] {
  const tokens: string[] = [];
  const addToken = (value: string | undefined) => {
    const normalized = value ? normalizeCommandSearchText(value) : "";
    if (normalized.length < 6 || tokens.includes(normalized)) {
      return;
    }
    tokens.push(normalized);
  };

  for (const hint of hints) {
    const normalizedHint = normalizeCommandSearchText(hint);
    addToken(standaloneCommandHintToken(normalizedHint) ?? undefined);
    for (const token of commandHintScriptTokens(normalizedHint)) {
      addToken(token);
    }
    const previewMatch = /\bthreadlines-activity-preview-\d+\b/i.exec(hint);
    addToken(previewMatch?.[0]);
    const offsetMatch = /\bthreadlines_port_offset\s*=\s*['"]?(\d+)/i.exec(normalizedHint);
    if (offsetMatch?.[1]) {
      addToken(`threadlines_port_offset='${offsetMatch[1]}`);
      addToken(`threadlines_port_offset=${offsetMatch[1]}`);
    }
    const homeDirMatch = /--home-dir\s+['"]?([^'"\s]+)/i.exec(normalizedHint);
    addToken(homeDirMatch?.[1]);
    if (normalizedHint.includes("scripts/dev-runner.ts")) {
      addToken("scripts/dev-runner.ts");
    }
    if (normalizedHint.includes("start-process")) {
      addToken("start-process");
    }
  }

  return tokens;
}

function descendantPidsForMatches(input: {
  readonly processRows: ReadonlyArray<ProcessRow>;
  readonly commandHints: ReadonlyArray<string>;
}): Set<number> {
  const tokens = commandHintTokens(input.commandHints);
  if (tokens.length === 0) {
    return new Set();
  }

  const childrenByParent = new Map<number, ProcessRow[]>();
  for (const row of input.processRows) {
    const children = childrenByParent.get(row.ppid) ?? [];
    children.push(row);
    childrenByParent.set(row.ppid, children);
  }

  const matchingPids = input.processRows
    .filter((row) => {
      const command = normalizeCommandSearchText(row.command);
      return tokens.some((token) => command.includes(token));
    })
    .map((row) => row.pid);
  const result = new Set<number>();
  const stack = [...matchingPids];

  while (stack.length > 0) {
    const pid = stack.pop();
    if (pid === undefined || result.has(pid)) {
      continue;
    }
    result.add(pid);
    for (const child of childrenByParent.get(pid) ?? []) {
      stack.push(child.pid);
    }
  }

  return result;
}

/** Whether a process's command line holds a command whole: not `npm run dev` in `pnpm run dev:api`. */
function runsCommand(commandLine: string, command: string): boolean {
  const start = commandLine.lastIndexOf(command);
  return (
    start >= 0 &&
    !/[\w.-]/.test(commandLine[start - 1] ?? "") &&
    !/[\w:./-]/.test(commandLine[start + command.length] ?? "")
  );
}

/**
 * The hinted commands that started a process: `npm run dev` for the `node server.mjs` it runs. The
 * nearest parent running one decides, so two servers keep apart. Two hints can name the same
 * command, as `cd web && npm run dev` and `cd api && npm run dev` do. None when the process runs a
 * hinted command itself.
 */
function commandHintsThatStarted(input: {
  readonly pid: number;
  readonly serverPid: number;
  readonly processRowsByPid: ReadonlyMap<number, ProcessRow>;
  readonly commandHints: ReadonlyArray<string>;
}): string[] {
  const hints = input.commandHints
    // A command's last step is the one that keeps running.
    .map((hint) => ({
      hint,
      command: normalizeCommandSearchText(hint.split(/&&|;/).at(-1) ?? hint),
    }))
    .filter(({ command }) => command.length >= 6);
  const visited = new Set<number>([input.serverPid]);
  let row = input.processRowsByPid.get(input.pid);
  while (row && !visited.has(row.pid)) {
    visited.add(row.pid);
    const commandLine = normalizeCommandSearchText(row.command);
    const matches = hints.filter(({ command }) => runsCommand(commandLine, command));
    if (matches.length > 0) {
      if (row.pid === input.pid) return [];
      const longest = Math.max(...matches.map(({ command }) => command.length));
      return matches.filter(({ command }) => command.length === longest).map(({ hint }) => hint);
    }
    row = input.processRowsByPid.get(row.ppid);
  }
  return [];
}

const processOnlyWrapperExecutables = new Set([
  "bash",
  "cmd",
  "conhost",
  "powershell",
  "pwsh",
  "sh",
]);

function commandExecutableName(command: string): string {
  const normalized = command.replace(/\s+/g, " ").trim();
  const quotedPathMatch = /^["']([^"']+)["'](?:\s+|$)/.exec(normalized);
  const head = quotedPathMatch?.[1] ?? normalized.split(/\s+/, 1)[0] ?? "";
  return stripCommandHintHead(head).toLowerCase();
}

function elapsedSortValue(elapsed: string): number {
  const normalized = elapsed.trim();
  if (normalized.length === 0) {
    return Number.POSITIVE_INFINITY;
  }
  const dayMatch = /^(\d+)-(.+)$/.exec(normalized);
  const daySeconds = dayMatch?.[1] ? Number.parseInt(dayMatch[1], 10) * 86_400 : 0;
  const timeText = dayMatch?.[2] ?? normalized;
  const parts = timeText.split(":").map((part) => Number.parseFloat(part));
  if (parts.some((part) => !Number.isFinite(part))) {
    return Number.POSITIVE_INFINITY;
  }
  if (parts.length === 3) {
    return daySeconds + (parts[0] ?? 0) * 3_600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0);
  }
  if (parts.length === 2) {
    return daySeconds + (parts[0] ?? 0) * 60 + (parts[1] ?? 0);
  }
  return daySeconds + (parts[0] ?? 0);
}

function selectHintedProcessOnlyRows(input: {
  readonly processRows: ReadonlyArray<ProcessRow>;
  readonly commandHints: ReadonlyArray<string>;
}): ProcessRow[] {
  const tokens = commandHintTokens(input.commandHints);
  if (tokens.length === 0) {
    return [];
  }
  const hintFingerprints = new Set(
    input.commandHints
      .map((hint) => compactCommand(hint))
      .filter((hint) => hint.length > 0)
      .map((hint) => hint.toLowerCase()),
  );
  const childrenByParent = new Map<number, ProcessRow[]>();
  for (const row of input.processRows) {
    const children = childrenByParent.get(row.ppid) ?? [];
    children.push(row);
    childrenByParent.set(row.ppid, children);
  }

  const candidates = input.processRows
    .map((row) => {
      const command = normalizeCommandSearchText(row.command);
      const matchingTokenCount = tokens.reduce(
        (count, token) => count + (command.includes(token) ? 1 : 0),
        0,
      );
      if (matchingTokenCount === 0) {
        return null;
      }
      const executable = commandExecutableName(row.command);
      const compacted = compactCommand(row.command).toLowerCase();
      const exactCommand = hintFingerprints.has(compacted);
      const wrapper = processOnlyWrapperExecutables.has(executable);
      const childMatches = (childrenByParent.get(row.pid) ?? []).some((child) => {
        const childCommand = normalizeCommandSearchText(child.command);
        return tokens.some((token) => childCommand.includes(token));
      });
      const score =
        (exactCommand ? 1_000 : 0) +
        (wrapper ? 0 : 100) +
        (childMatches ? 0 : 25) +
        matchingTokenCount;
      return { row, score, wrapper, childMatches };
    })
    .filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null)
    .filter((candidate) => !(candidate.wrapper && candidate.childMatches))
    .toSorted((left, right) => {
      if (left.score !== right.score) return right.score - left.score;
      const elapsedComparison =
        elapsedSortValue(left.row.elapsed) - elapsedSortValue(right.row.elapsed);
      if (elapsedComparison !== 0) return elapsedComparison;
      return right.row.pid - left.row.pid;
    });

  const best = candidates[0]?.row;
  return best ? [best] : [];
}

/** Command shapes of the provider CLIs the server spawns for sessions. Path
 *  segments count (`/opt/x/codex app-server`), dotted dirs (`.claude/…` in a
 *  wrapper's args) do not. Muse's launcher execs `muse-bin-<version>`. */
const PROVIDER_SESSION_COMMAND_PATTERN =
  /(?:^|[\s/])(?:claude|codex|cursor-agent|opencode|muse(?:-bin-[\w.-]+)?)(?=$|[\s.])/i;

/** Pi renames its own process `pi` on macOS and Linux: that name alone, so a
 *  job like `node pi.js` is not taken for a Pi chat. */
const PI_PROCESS_TITLE_PATTERN = /^\s*pi\s*$/;

/** Pi where its process keeps Node's command line (Windows): its `pi` script
 *  or Threadlines' copy's `cli.js`, in RPC mode. */
const PI_SESSION_COMMAND_PATTERN =
  /(?:(?:^|[\s\\/])pi(?:\.cmd)?|pi-coding-agent[\\/]dist[\\/](?:bundle[\\/])?cli\.js)\s(?:.*\s)?--mode\s+rpc(?:\s|$)/i;

const isProviderSessionCommand = (command: string) =>
  PROVIDER_SESSION_COMMAND_PATTERN.test(command) ||
  PI_PROCESS_TITLE_PATTERN.test(command) ||
  PI_SESSION_COMMAND_PATTERN.test(command);

/**
 * Pids living under a live provider session's process subtree. A session's
 * own children — shell wrappers around tool calls, search helpers, background
 * commands — are tracked work (the task stream and terminal rows own them),
 * not lost processes, so process-only detection must never resurface them as
 * "detected" rows with stop buttons. Anything truly orphaned reparents to
 * init/launchd, leaves this subtree, and stays detectable.
 */
export function providerSessionShieldedPids(
  rows: ReadonlyArray<ProcessRow>,
  serverPid: number,
): Set<number> {
  const childrenByParent = new Map<number, ProcessRow[]>();
  for (const row of rows) {
    const children = childrenByParent.get(row.ppid) ?? [];
    children.push(row);
    childrenByParent.set(row.ppid, children);
  }

  const collectSubtree = (rootPid: number, into: Set<number>) => {
    const stack = [rootPid];
    while (stack.length > 0) {
      const pid = stack.pop();
      if (pid === undefined || into.has(pid)) continue;
      into.add(pid);
      for (const child of childrenByParent.get(pid) ?? []) {
        stack.push(child.pid);
      }
    }
  };

  const shielded = new Set<number>();
  const serverStack = [...(childrenByParent.get(serverPid) ?? [])];
  const visited = new Set<number>();
  while (serverStack.length > 0) {
    const row = serverStack.pop();
    if (!row || visited.has(row.pid)) continue;
    visited.add(row.pid);
    if (isProviderSessionCommand(row.command)) {
      collectSubtree(row.pid, shielded);
      continue;
    }
    for (const child of childrenByParent.get(row.pid) ?? []) {
      serverStack.push(child);
    }
  }
  return shielded;
}

export function resolveBackgroundRunsFromListeningPorts(input: {
  readonly urls: ReadonlyArray<string>;
  readonly pids?: ReadonlyArray<number> | undefined;
  readonly portRows: ReadonlyArray<ListeningPortRow>;
  readonly processRows?: ReadonlyArray<ProcessRow>;
  readonly commandHints?: ReadonlyArray<string>;
  readonly serverPid?: number;
}): ServerResolveBackgroundRunsResult {
  const serverPid = input.serverPid ?? process.pid;
  const urlsByPort = new Map<number, string[]>();
  for (const url of input.urls) {
    const port = localhostPortFromUrl(url);
    if (port === null) continue;
    const urls = urlsByPort.get(port) ?? [];
    if (!urls.includes(url)) {
      urls.push(url);
    }
    urlsByPort.set(port, urls);
  }

  const hintedPids =
    input.processRows && input.commandHints
      ? descendantPidsForMatches({
          processRows: input.processRows,
          commandHints: input.commandHints,
        })
      : new Set<number>();
  const processCommandByPid = new Map(
    input.processRows?.map((row) => [row.pid, row.command]) ?? [],
  );
  const processElapsedByPid = new Map(
    input.processRows
      ?.filter((row) => row.elapsed.trim().length > 0)
      .map((row) => [row.pid, row.elapsed]) ?? [],
  );
  const processRowsByPid = new Map(input.processRows?.map((row) => [row.pid, row]) ?? []);
  const rowsByPort = new Map<number, ListeningPortRow>();
  for (const row of input.portRows) {
    const matchesUrl = urlsByPort.has(row.port);
    const matchesHint = hintedPids.has(row.pid);
    if ((!matchesUrl && !matchesHint) || rowsByPort.has(row.port)) continue;
    rowsByPort.set(row.port, row);
  }

  const portRunPids = new Set([...rowsByPort.values()].map((row) => row.pid));
  // A bare pid seed carries no command evidence — it may have been mined from
  // chat prose that merely mentioned a pid — so require ancestry evidence:
  // only the server's own descendants qualify. Command-hint matches keep
  // resolving orphaned (reparented) processes because the hint itself is the
  // ownership evidence.
  const serverDescendantPids = new Set(
    buildDescendantEntries(input.processRows ?? [], serverPid).map((entry) => entry.pid),
  );
  const shieldedPids = providerSessionShieldedPids(input.processRows ?? [], serverPid);
  const explicitProcessOnlyRows = uniquePositivePids(input.pids ?? [])
    .filter(
      (pid) => !portRunPids.has(pid) && serverDescendantPids.has(pid) && !shieldedPids.has(pid),
    )
    .flatMap((pid) => {
      const row = processRowsByPid.get(pid);
      return row ? [row] : [];
    });
  const hintedProcessOnlyRows =
    urlsByPort.size === 0 && portRunPids.size === 0
      ? selectHintedProcessOnlyRows({
          processRows: input.processRows ?? [],
          commandHints: input.commandHints ?? [],
        }).filter((row) => !shieldedPids.has(row.pid))
      : [];
  const processOnlyRows = [
    ...new Map(
      [...explicitProcessOnlyRows, ...hintedProcessOnlyRows].map((row) => [row.pid, row]),
    ).values(),
  ];

  const startedBy = (pid: number) => {
    const startedByCommands = commandHintsThatStarted({
      pid,
      serverPid,
      processRowsByPid,
      commandHints: input.commandHints ?? [],
    });
    return startedByCommands.length > 0 ? { startedByCommands } : {};
  };

  return {
    runs: [
      ...[...rowsByPort.values()].map((row) => {
        const urls = urlsByPort.get(row.port) ?? [];
        const primaryUrl = urls[0] ?? `http://localhost:${row.port}`;
        const command = compactCommand(processCommandByPid.get(row.pid) ?? row.command);
        const canStop = row.pid !== serverPid;
        return {
          id: `detected-localhost:${row.port}:${row.pid}`,
          url: primaryUrl,
          urls,
          port: row.port,
          pid: row.pid,
          command,
          ...startedBy(row.pid),
          detail: `PID ${row.pid} on localhost:${row.port} - ${command}`,
          ...(processElapsedByPid.get(row.pid)
            ? { elapsed: processElapsedByPid.get(row.pid) }
            : {}),
          statusLabel: canStop ? "Detected" : "Protected",
          canStop,
        };
      }),
      ...processOnlyRows.map((row) => {
        const command = compactCommand(row.command);
        const canStop = row.pid !== serverPid;
        return {
          id: `detected-process:${row.pid}`,
          url: `process:${row.pid}`,
          urls: [],
          port: null,
          pid: row.pid,
          command,
          ...startedBy(row.pid),
          detail: `PID ${row.pid} - ${command}`,
          ...(processElapsedByPid.get(row.pid)
            ? { elapsed: processElapsedByPid.get(row.pid) }
            : {}),
          statusLabel: canStop ? "Detected" : "Protected",
          canStop,
        };
      }),
    ],
  };
}

export const make = Effect.fn("makeProcessDiagnostics")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const forceSpawner = Option.getOrElse(
    yield* Effect.serviceOption(UseChildProcessSpawnerForWindowsDiagnostics),
    () => false,
  );
  const processSnapshot = yield* ProcessSnapshot;
  const detectedCommandRunFingerprints = yield* Ref.make(new Map<number, string>());
  const backgroundRunResolutionSemaphore = yield* Semaphore.make(1);
  const provideSpawnerEnv = <A, E>(
    effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>,
  ) => {
    const withSpawner = Effect.provideService(
      effect,
      ChildProcessSpawner.ChildProcessSpawner,
      spawner,
    );
    return forceSpawner
      ? Effect.provideService(withSpawner, UseChildProcessSpawnerForWindowsDiagnostics, true)
      : withSpawner;
  };

  const read: ProcessDiagnosticsShape["read"] = Effect.gen(function* () {
    const readAt = yield* DateTime.now;
    const rows = yield* processSnapshot.readTree.pipe(Effect.withTracerEnabled(false));
    return makeResult({ serverPid: process.pid, rows, readAt });
  }).pipe(
    Effect.catch((error: ProcessDiagnosticsError) =>
      DateTime.now.pipe(
        Effect.map((readAt) =>
          makeResult({ serverPid: process.pid, rows: [], readAt, error: error.message }),
        ),
      ),
    ),
  );

  const signal: ProcessDiagnosticsShape["signal"] = Effect.fn("ProcessDiagnostics.signal")(
    function* (input) {
      return yield* assertDescendantPid(input.pid).pipe(
        provideSpawnerEnv,
        Effect.flatMap(() =>
          Effect.try({
            try: () => {
              process.kill(input.pid, input.signal);
              return {
                pid: input.pid,
                signal: input.signal,
                signaled: true,
                message: Option.none(),
              };
            },
            catch: (cause) =>
              toProcessDiagnosticsError(
                `Failed to signal process ${input.pid} with ${input.signal}.`,
                cause,
              ),
          }),
        ),
        Effect.catch((error: ProcessDiagnosticsError) =>
          Effect.succeed({
            pid: input.pid,
            signal: input.signal,
            signaled: false,
            message: Option.some(error.message),
          }),
        ),
      );
    },
  );

  const resolveBackgroundRuns: ProcessDiagnosticsShape["resolveBackgroundRuns"] = (input) =>
    backgroundRunResolutionSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const commandHints = input.commandHints ?? [];
        const pids = uniquePositivePids(input.pids ?? []);
        const ports = input.urls.flatMap((url) => {
          const port = localhostPortFromUrl(url);
          return port === null ? [] : [port];
        });
        const queryAllPorts = ports.length === 0 && commandHints.length > 0;
        const [portRows, recentProcessRows] = yield* Effect.all(
          [
            readListeningPortRows(ports, { all: queryAllPorts }).pipe(
              Effect.withTracerEnabled(false),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.catch(() => Effect.succeed([])),
            ),
            ports.length > 0 || commandHints.length > 0 || pids.length > 0
              ? processSnapshot.readAll.pipe(
                  Effect.withTracerEnabled(false),
                  Effect.catch(() => Effect.succeed([])),
                )
              : Effect.succeed([]),
          ],
          { concurrency: "unbounded" },
        );
        // The shared list can be older than the ports, and miss a server that only just started.
        const missesOwner = portRows.some(
          ({ port, pid }) =>
            ports.includes(port) && !recentProcessRows.some((row) => row.pid === pid),
        );
        const processRows = missesOwner
          ? yield* readAllProcessRows().pipe(
              Effect.withTracerEnabled(false),
              provideSpawnerEnv,
              Effect.catch(() => Effect.succeed(recentProcessRows)),
            )
          : recentProcessRows;
        const result = resolveBackgroundRunsFromListeningPorts({
          urls: input.urls,
          pids,
          portRows,
          processRows,
          commandHints,
        });
        yield* Ref.update(detectedCommandRunFingerprints, (fingerprints) => {
          const next = new Map(fingerprints);
          for (const run of result.runs) {
            if (run.port === null) {
              next.set(run.pid, run.command);
            }
          }
          return next;
        });
        return result;
      }).pipe(Effect.withSpan("ProcessDiagnostics.resolveBackgroundRuns")),
    );

  const stopBackgroundRun: ProcessDiagnosticsShape["stopBackgroundRun"] = Effect.fn(
    "ProcessDiagnostics.stopBackgroundRun",
  )(function* (input) {
    if (input.pid === process.pid) {
      return {
        pid: input.pid,
        signal: input.signal,
        signaled: false,
        message: Option.some("Refusing to signal the Threadlines server process."),
      };
    }

    if (input.port === null) {
      const rows = yield* readAllProcessRows().pipe(
        Effect.withTracerEnabled(false),
        provideSpawnerEnv,
        Effect.catch((error: ProcessDiagnosticsError) =>
          Effect.succeed<ReadonlyArray<ProcessRow>>([]).pipe(
            Effect.tap(() =>
              Effect.logWarning("failed to verify detected background process before stop", {
                pid: input.pid,
                error: error.message,
              }),
            ),
          ),
        ),
      );
      const row = rows.find((processRow) => processRow.pid === input.pid);
      if (!row) {
        return {
          pid: input.pid,
          signal: input.signal,
          signaled: false,
          message: Option.some(`Process ${input.pid} is no longer running.`),
        };
      }
      const fingerprints = yield* Ref.get(detectedCommandRunFingerprints);
      const detectedCommand = fingerprints.get(input.pid);
      if (!detectedCommand || compactCommand(row.command) !== detectedCommand) {
        return {
          pid: input.pid,
          signal: input.signal,
          signaled: false,
          message: Option.some(`Process ${input.pid} is no longer the detected background run.`),
        };
      }
    } else {
      const rows = yield* readListeningPortRows([input.port]).pipe(
        Effect.withTracerEnabled(false),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.catch((error: ProcessDiagnosticsError) =>
          Effect.succeed<ReadonlyArray<ListeningPortRow>>([]).pipe(
            Effect.tap(() =>
              Effect.logWarning("failed to verify detected background run before stop", {
                pid: input.pid,
                port: input.port,
                error: error.message,
              }),
            ),
          ),
        ),
      );
      const stillOwnsPort = rows.some((row) => row.port === input.port && row.pid === input.pid);
      if (!stillOwnsPort) {
        return {
          pid: input.pid,
          signal: input.signal,
          signaled: false,
          message: Option.some(`Process ${input.pid} no longer owns localhost:${input.port}.`),
        };
      }
    }

    return yield* Effect.try({
      try: () => {
        process.kill(input.pid, input.signal);
        return {
          pid: input.pid,
          signal: input.signal,
          signaled: true,
          message: Option.none(),
        };
      },
      catch: (cause) =>
        toProcessDiagnosticsError(
          `Failed to signal process ${input.pid} with ${input.signal}.`,
          cause,
        ),
    }).pipe(
      Effect.catch((error: ProcessDiagnosticsError) =>
        Effect.succeed({
          pid: input.pid,
          signal: input.signal,
          signaled: false,
          message: Option.some(error.message),
        }),
      ),
    );
  });

  return ProcessDiagnostics.of({ read, signal, resolveBackgroundRuns, stopBackgroundRun });
});

export const layer = Layer.effect(ProcessDiagnostics, make());
