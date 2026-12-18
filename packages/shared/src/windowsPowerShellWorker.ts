// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
/**
 * On-demand, auto-exiting Windows PowerShell helper for repeated process,
 * process-tree, and WMI queries (local server discovery, preview device-tool
 * port checks, process trees, and server process diagnostics).
 *
 * Cold-starting `powershell.exe` + .NET CLR costs ~250-450 ms on every call.
 * Keeping a single hidden worker alive for 30 seconds of inactivity plus a
 * lazily compiled `CreateToolhelp32Snapshot` P/Invoke cuts full process-tree
 * snapshots from ~240 ms (WMI) / ~475 ms (cold PowerShell) down to ~25-30 ms
 * and filtered diagnostics queries from ~475 ms down to ~90 ms, while
 * `.unref()` + idle exit ensure zero lingering resources.
 */
import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import { recordSyncOperation } from "./syncOperationTracker.ts";
import { resolveWindowsSystemExecutable } from "./shell.ts";

type PowerShellWorkerProcess = ChildProcessByStdio<Writable, Readable, null>;

export interface WindowsProcessSnapshotEntry {
  readonly pid: number;
  readonly ppid: number;
  readonly exe: string;
}

const IDLE_SHUTDOWN_MS = 30_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const TOOLHELP_COMPILE_TIMEOUT_MS = 10_000;

const TOOLHELP_ADD_TYPE_SCRIPT =
  "Add-Type -TypeDefinition '" +
  "using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text; " +
  "public static class TlProcSnap { " +
  "[StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] " +
  "public struct PROCESSENTRY32W { " +
  "public uint dwSize; public uint cntUsage; public uint th32ProcessID; public IntPtr th32DefaultHeapID; " +
  "public uint th32ModuleID; public uint cntThreads; public uint th32ParentProcessID; public int pcPriClassBase; " +
  "public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string szExeFile; } " +
  '[DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID); ' +
  '[DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool Process32FirstW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe); ' +
  '[DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool Process32NextW(IntPtr hSnapshot, ref PROCESSENTRY32W lppe); ' +
  '[DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr hObject); ' +
  "public static string ReadTable() { " +
  "var h = CreateToolhelp32Snapshot(2, 0); if (h == IntPtr.Zero || h == new IntPtr(-1)) return string.Empty; " +
  "try { var pe = new PROCESSENTRY32W(); pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W)); " +
  "var sb = new StringBuilder(8192); " +
  'if (Process32FirstW(h, ref pe)) { do { sb.Append(pe.th32ProcessID).Append("\\t").Append(pe.th32ParentProcessID).Append("\\t").Append(pe.szExeFile).Append("\\n"); } while (Process32NextW(h, ref pe)); } ' +
  "return sb.ToString(); } finally { CloseHandle(h); } } " +
  "public static string ReadName(int targetPid) { " +
  "if (targetPid <= 0) return string.Empty; " +
  "var h = CreateToolhelp32Snapshot(2, 0); if (h == IntPtr.Zero || h == new IntPtr(-1)) return string.Empty; " +
  "try { var pe = new PROCESSENTRY32W(); pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W)); " +
  "if (Process32FirstW(h, ref pe)) { do { if ((int)pe.th32ProcessID == targetPid) return pe.szExeFile ?? string.Empty; } while (Process32NextW(h, ref pe)); } " +
  "return string.Empty; } finally { CloseHandle(h); } } " +
  "public static int[] TreePids(int rootPid) { " +
  "var h = CreateToolhelp32Snapshot(2, 0); if (h == IntPtr.Zero || h == new IntPtr(-1)) return new int[0]; " +
  "try { var pe = new PROCESSENTRY32W(); pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32W)); " +
  "var children = new Dictionary<int, List<int>>(); var hasRoot = false; " +
  "if (Process32FirstW(h, ref pe)) { do { var pid = (int)pe.th32ProcessID; var ppid = (int)pe.th32ParentProcessID; " +
  "if (pid == rootPid) hasRoot = true; " +
  "List<int> list; if (!children.TryGetValue(ppid, out list)) { list = new List<int>(); children[ppid] = list; } list.Add(pid); " +
  "} while (Process32NextW(h, ref pe)); } " +
  "var result = new List<int>(); var seen = new HashSet<int>(); var queue = new Queue<int>(); " +
  "if (hasRoot && seen.Add(rootPid)) { result.Add(rootPid); queue.Enqueue(rootPid); } else if (children.ContainsKey(rootPid)) { seen.Add(rootPid); queue.Enqueue(rootPid); } " +
  "while (queue.Count > 0) { var cur = queue.Dequeue(); List<int> kids; if (!children.TryGetValue(cur, out kids)) continue; " +
  "foreach (var kid in kids) { if (seen.Add(kid)) { result.Add(kid); queue.Enqueue(kid); } } } " +
  "return result.ToArray(); } finally { CloseHandle(h); } } " +
  "}' -ErrorAction Stop; 'OK'";

const WMI_PROCESS_SNAPSHOT_SCRIPT =
  'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name -ErrorAction Stop | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.Name)" }';

export type PowerShellQueryResult =
  | { readonly status: "ok"; readonly stdout: string }
  | { readonly status: "timeout" | "failed" };

interface PendingRequest {
  readonly marker: string;
  readonly failureMarker: string | null;
  readonly resolve: (value: PowerShellQueryResult) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

let workerProcess: PowerShellWorkerProcess | null = null;
let toolhelpState: "unloaded" | "loaded" | "unavailable" = "unloaded";
let stdoutBuffer = "";
let activeRequest: PendingRequest | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let requestSequence = 0;
let queueTail: Promise<unknown> = Promise.resolve();

let exitHookRegistered = false;

type RefableStream = {
  ref?: () => void;
  unref?: () => void;
};

/**
 * Unref/ref both the child process AND its stdio pipe handles so an idle
 * worker never keeps a short-lived Node/CLI/test process alive for 30 seconds
 * while still keeping the event loop alive during an active request.
 */
function setWorkerReferenced(proc: PowerShellWorkerProcess, referenced: boolean): void {
  const stdin = proc.stdin as unknown as RefableStream;
  const stdout = proc.stdout as unknown as RefableStream;
  if (referenced) {
    proc.ref();
    stdin.ref?.();
    stdout.ref?.();
  } else {
    proc.unref();
    stdin.unref?.();
    stdout.unref?.();
  }
}

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleShutdown(): void {
  clearIdleTimer();
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (activeRequest === null) {
      teardownWindowsPowerShellWorker();
    }
  }, IDLE_SHUTDOWN_MS);
  idleTimer.unref();
}

export function teardownWindowsPowerShellWorker(): void {
  clearIdleTimer();
  if (exitHookRegistered) {
    exitHookRegistered = false;
    process.off("exit", teardownWindowsPowerShellWorker);
  }
  const proc = workerProcess;
  workerProcess = null;
  toolhelpState = "unloaded";
  stdoutBuffer = "";
  const pending = activeRequest;
  activeRequest = null;
  if (pending !== null) {
    clearTimeout(pending.timer);
    pending.resolve({ status: "failed" });
  }
  if (proc !== null) {
    try {
      proc.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
    try {
      proc.kill();
    } catch {
      // Ignore already-exited worker.
    }
  }
}

function spawnWorker(): PowerShellWorkerProcess {
  const start = performance.now();
  try {
    return spawn(
      resolveWindowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "-"],
      {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    );
  } finally {
    recordSyncOperation("process.spawnPowerShell", start);
  }
}

function ensureWorker(): PowerShellWorkerProcess | null {
  if (workerProcess !== null && workerProcess.exitCode === null && !workerProcess.killed) {
    return workerProcess;
  }
  teardownWindowsPowerShellWorker();
  try {
    const proc = spawnWorker();
    setWorkerReferenced(proc, false);
    if (!exitHookRegistered) {
      exitHookRegistered = true;
      process.once("exit", teardownWindowsPowerShellWorker);
    }
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      if (workerProcess !== proc) return;
      stdoutBuffer += chunk;
      if (stdoutBuffer.length > MAX_OUTPUT_BYTES) {
        teardownWindowsPowerShellWorker();
        return;
      }
      const current = activeRequest;
      if (current === null) return;
      const markerIndex = stdoutBuffer.indexOf(current.marker);
      if (markerIndex === -1) return;
      const output = stdoutBuffer.slice(0, markerIndex);
      stdoutBuffer = stdoutBuffer.slice(markerIndex + current.marker.length);
      activeRequest = null;
      clearTimeout(current.timer);
      setWorkerReferenced(proc, false);
      scheduleIdleShutdown();
      current.resolve(
        current.failureMarker !== null && output.includes(current.failureMarker)
          ? { status: "failed" }
          : { status: "ok", stdout: output },
      );
    });
    proc.on("error", () => {
      if (workerProcess === proc) {
        teardownWindowsPowerShellWorker();
      }
    });
    proc.on("exit", () => {
      if (workerProcess === proc) {
        teardownWindowsPowerShellWorker();
      }
    });
    workerProcess = proc;
    return proc;
  } catch {
    return null;
  }
}

function runCommandWithStatus(
  script: string,
  timeoutMs: number,
  reportScriptFailure: boolean,
): Promise<PowerShellQueryResult> {
  if (process.platform !== "win32") {
    return Promise.resolve({ status: "failed" });
  }
  clearIdleTimer();
  const proc = ensureWorker();
  if (proc === null) {
    return Promise.resolve({ status: "failed" });
  }
  const sequence = ++requestSequence;
  const marker = `__TL_PS_DONE_${process.pid}_${sequence}__`;
  // Legacy queries use empty output for an exited process. Only the diagnostic
  // query needs to distinguish a caught exception from an empty result.
  const failureMarker = reportScriptFailure ? `__TL_PS_FAILED_${process.pid}_${sequence}__` : null;
  return new Promise<PowerShellQueryResult>((resolve) => {
    const timer = setTimeout(() => {
      resolve({ status: "timeout" });
      if (activeRequest?.marker === marker) {
        activeRequest = null;
        teardownWindowsPowerShellWorker();
      }
    }, timeoutMs);
    timer.unref();

    activeRequest = { marker, failureMarker, resolve, timer };
    setWorkerReferenced(proc, true);
    const singleLineScript = script.replace(/\r?\n+/g, "; ").trim();
    const onError = failureMarker === null ? "" : `[Console]::Out.WriteLine('${failureMarker}')`;
    const payload = `try { ${singleLineScript} } catch {${onError}} ; [Console]::Out.WriteLine('${marker}')\r\n`;
    try {
      proc.stdin.write(payload);
    } catch {
      teardownWindowsPowerShellWorker();
    }
  });
}

async function runCommandInternal(script: string, timeoutMs: number): Promise<string | null> {
  const result = await runCommandWithStatus(script, timeoutMs, false);
  return result.status === "ok" ? result.stdout : null;
}

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = queueTail.then(fn, fn);
  queueTail = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export function runWindowsPowerShellQueryWithStatus(
  script: string,
  timeoutMs: number,
): Promise<PowerShellQueryResult> {
  return enqueue(() => runCommandWithStatus(script, timeoutMs, true));
}

/**
 * Runs a single PowerShell command in the shared idle-exiting worker, serialized
 * so concurrent callers safely share one `.NET`/PowerShell process. Returns
 * `null` if the worker fails or times out so callers can fall back cleanly.
 */
export function runWindowsPowerShellQuery(
  script: string,
  timeoutMs: number,
): Promise<string | null> {
  if (process.platform !== "win32") {
    return Promise.resolve(null);
  }
  return enqueue(() => runCommandInternal(script, timeoutMs));
}

async function ensureToolhelpLoadedLocked(timeoutMs: number): Promise<boolean> {
  if (toolhelpState === "loaded") return true;
  if (toolhelpState === "unavailable") return false;
  const compileTimeout = Math.max(timeoutMs, TOOLHELP_COMPILE_TIMEOUT_MS);
  const compiled = await runCommandInternal(TOOLHELP_ADD_TYPE_SCRIPT, compileTimeout);
  if (compiled !== null && compiled.includes("OK")) {
    toolhelpState = "loaded";
    return true;
  }
  // If the worker died (e.g. timeout), leave state unloaded; if PowerShell
  // stayed alive but Add-Type failed (e.g. Constrained Language Mode), avoid
  // retrying compilation on every call.
  if (workerProcess !== null) {
    toolhelpState = "unavailable";
  }
  return false;
}

/** Parses `<pid>\t<ppid>\t<exe>` rows returned by `TlProcSnap.ReadTable()` or WMI fallback. */
export function parseWindowsProcessSnapshotTable(
  output: string,
): ReadonlyArray<WindowsProcessSnapshotEntry> {
  const rows: WindowsProcessSnapshotEntry[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const firstTab = line.indexOf("\t");
    if (firstTab <= 0) continue;
    const secondTab = line.indexOf("\t", firstTab + 1);
    if (secondTab <= firstTab + 1) continue;
    const pid = Number(line.slice(0, firstTab));
    const ppid = Number(line.slice(firstTab + 1, secondTab));
    const exe = line.slice(secondTab + 1).trim();
    if (!Number.isInteger(pid) || pid < 0 || !Number.isInteger(ppid) || ppid < 0) continue;
    rows.push({ pid, ppid, exe });
  }
  return rows;
}

/**
 * Reads a full Windows process snapshot (`pid`, `ppid`, `exe`) via
 * `CreateToolhelp32Snapshot` inside the warm PowerShell worker (~25-30 ms),
 * falling back to WMI `Win32_Process` if `Add-Type` is unavailable.
 */
export function readWindowsProcessSnapshot(
  timeoutMs: number,
): Promise<ReadonlyArray<WindowsProcessSnapshotEntry> | null> {
  if (process.platform !== "win32") {
    return Promise.resolve(null);
  }
  return enqueue(async () => {
    const loaded = await ensureToolhelpLoadedLocked(timeoutMs);
    const script = loaded ? "[TlProcSnap]::ReadTable()" : WMI_PROCESS_SNAPSHOT_SCRIPT;
    const output = await runCommandInternal(script, timeoutMs);
    if (output === null) {
      return null;
    }
    const parsed = parseWindowsProcessSnapshotTable(output);
    return parsed.length > 0 ? parsed : null;
  });
}

/**
 * Reads one Windows process executable name (e.g. `"node.exe"`) via
 * `CreateToolhelp32Snapshot` inside the warm PowerShell worker (~25 ms vs
 * ~150-360 ms for `tasklist.exe`), returning `undefined` if the worker fails
 * (so callers can fall back) and `null` when the PID was not found.
 */
export function readWindowsProcessNameFast(
  pid: number,
  timeoutMs: number,
): Promise<string | null | undefined> {
  if (process.platform !== "win32") {
    return Promise.resolve(undefined);
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    return Promise.resolve(null);
  }
  const safePid = Math.trunc(pid);
  return enqueue(async () => {
    const loaded = await ensureToolhelpLoadedLocked(timeoutMs);
    if (loaded) {
      const output = await runCommandInternal(`[TlProcSnap]::ReadName(${safePid})`, timeoutMs);
      if (output === null) return undefined;
      const trimmed = output.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    const fallbackOutput = await runCommandInternal(
      `$p = [System.Diagnostics.Process]::GetProcessById(${safePid}); if ($p -and $p.ProcessName) { if ($p.ProcessName -match '\\.exe$') { $p.ProcessName } else { $p.ProcessName + '.exe' } }`,
      timeoutMs,
    );
    if (fallbackOutput === null) return undefined;
    const trimmed = fallbackOutput.trim();
    return trimmed.length > 0 ? trimmed : null;
  });
}

/**
 * Queries WMI `Win32_Process` details ONLY for `serverPid` and its live
 * descendants using `CreateToolhelp32Snapshot` + a filtered WMI query in a
 * single warm PowerShell round-trip (~90 ms vs ~475 ms cold full-table WMI).
 * Falls back cleanly to `fallbackScript` if the tree is large (>40 processes)
 * or `Add-Type` is unavailable.
 */
export function readWindowsServerTreeDiagnosticsJson(
  serverPid: number,
  fallbackScript: string,
  timeoutMs: number,
): Promise<string | null> {
  if (process.platform !== "win32") {
    return Promise.resolve(null);
  }
  const safeServerPid = Math.max(1, Math.trunc(serverPid));
  return enqueue(async () => {
    const loaded = await ensureToolhelpLoadedLocked(timeoutMs);
    if (!loaded) {
      return runCommandInternal(fallbackScript, timeoutMs);
    }
    const script = [
      `$pids = @([TlProcSnap]::TreePids(${safeServerPid}));`,
      "if ($pids.Count -eq 0) { '[]' }",
      "elseif ($pids.Count -le 40) {",
      "$filter = ($pids | ForEach-Object { \"ProcessId=$_\" }) -join ' OR ';",
      "@(Get-CimInstance Win32_Process -Filter $filter -Property ProcessId,ParentProcessId,Name,CommandLine,Status,WorkingSetSize,KernelModeTime,UserModeTime -ErrorAction Stop | ForEach-Object {",
      "[pscustomobject]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; Name = $_.Name; CommandLine = $_.CommandLine; Status = $_.Status; WorkingSetSize = $_.WorkingSetSize; CpuTime100ns = [uint64]$_.KernelModeTime + [uint64]$_.UserModeTime }",
      "}) | ConvertTo-Json -Compress -Depth 3",
      "} else {",
      fallbackScript,
      "}",
    ].join(" ");
    return runCommandInternal(script, timeoutMs);
  });
}
