/**
 * On-demand, auto-exiting Windows PowerShell helper for repeated process / WMI
 * queries (local server discovery and preview device-tool port checks).
 *
 * Cold-starting `powershell.exe` + .NET CLR costs ~250-450 ms on every call.
 * Keeping a single hidden worker alive for 30 seconds of inactivity cuts
 * `GetProcesses()` from ~360 ms (`tasklist.exe`) to ~40 ms and filtered WMI
 * queries from ~425 ms to ~120 ms, while `.unref()` + idle exit ensure it
 * holds zero resources when unused and never keeps Node or test runners alive.
 */
import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import { resolveWindowsSystemExecutable } from "@threadlines/shared/shell";

type PowerShellWorkerProcess = ChildProcessByStdio<Writable, Readable, null>;

const IDLE_SHUTDOWN_MS = 30_000;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

interface PendingRequest {
  readonly marker: string;
  readonly resolve: (value: string | null) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

let workerProcess: PowerShellWorkerProcess | null = null;
let stdoutBuffer = "";
let activeRequest: PendingRequest | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let requestSequence = 0;
let queueTail: Promise<unknown> = Promise.resolve();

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
      teardownWorker();
    }
  }, IDLE_SHUTDOWN_MS);
  idleTimer.unref();
}

function teardownWorker(): void {
  clearIdleTimer();
  const proc = workerProcess;
  workerProcess = null;
  stdoutBuffer = "";
  const pending = activeRequest;
  activeRequest = null;
  if (pending !== null) {
    clearTimeout(pending.timer);
    pending.resolve(null);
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

function ensureWorker(): PowerShellWorkerProcess | null {
  if (workerProcess !== null && workerProcess.exitCode === null && !workerProcess.killed) {
    return workerProcess;
  }
  teardownWorker();
  try {
    const proc = spawn(
      resolveWindowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "-"],
      {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    proc.unref();
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      if (workerProcess !== proc) return;
      stdoutBuffer += chunk;
      if (stdoutBuffer.length > MAX_OUTPUT_BYTES) {
        teardownWorker();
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
      scheduleIdleShutdown();
      current.resolve(output);
    });
    proc.on("error", () => {
      if (workerProcess === proc) {
        teardownWorker();
      }
    });
    proc.on("exit", () => {
      if (workerProcess === proc) {
        teardownWorker();
      }
    });
    workerProcess = proc;
    return proc;
  } catch {
    return null;
  }
}

function runCommandInternal(script: string, timeoutMs: number): Promise<string | null> {
  if (process.platform !== "win32") {
    return Promise.resolve(null);
  }
  clearIdleTimer();
  const proc = ensureWorker();
  if (proc === null) {
    return Promise.resolve(null);
  }
  requestSequence += 1;
  const marker = `__TL_PS_DONE_${process.pid}_${requestSequence}__`;
  return new Promise<string | null>((resolve) => {
    const timer = setTimeout(() => {
      if (activeRequest?.marker === marker) {
        teardownWorker();
      }
    }, timeoutMs);
    timer.unref();
    activeRequest = { marker, resolve, timer };
    try {
      proc.stdin.write(
        `${script}\n[Console]::Out.WriteLine('${marker}')\n[Console]::Out.Flush()\n`,
      );
    } catch {
      teardownWorker();
    }
  });
}

/**
 * Executes a single PowerShell snippet on the shared idle-exiting worker.
 * Returns `null` on timeout, non-Windows platforms, or worker failure.
 */
export function runWindowsPowerShellQuery(
  script: string,
  timeoutMs = 5_000,
): Promise<string | null> {
  if (process.platform !== "win32") {
    return Promise.resolve(null);
  }
  const run = queueTail.then(() => runCommandInternal(script, timeoutMs));
  queueTail = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Explicitly stops the background worker (used in cleanup/tests). */
export function stopWindowsPowerShellWorker(): void {
  teardownWorker();
}
