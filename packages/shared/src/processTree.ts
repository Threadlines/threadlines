// @effect-diagnostics nodeBuiltinImport:off
import { execFile, execFileSync } from "node:child_process";

import { recordSyncOperation } from "./syncOperationTracker.ts";
import {
  readWindowsProcessSnapshot,
  type WindowsProcessSnapshotEntry,
} from "./windowsPowerShellWorker.ts";

function readProcessTable(args: string[]): string {
  const start = performance.now();
  try {
    return execFileSync("ps", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } finally {
    recordSyncOperation("process.ps", start);
  }
}

/**
 * Live descendant pids of a process (children, grandchildren, …) from a
 * single `ps` snapshot. Capture BEFORE signaling the root: once it dies,
 * surviving descendants reparent to pid 1 and can no longer be attributed.
 * POSIX only — on Windows a signal-less pty kill already terminates the
 * whole console tree, so this returns an empty list there.
 */
export function listDescendantProcessIds(rootPid: number): number[] {
  if (process.platform === "win32") return [];
  let table: string;
  try {
    table = readProcessTable(["-eo", "pid=,ppid="]);
  } catch {
    return [];
  }
  return descendantsFromTable(table, rootPid);
}

/**
 * listDescendantProcessIds without blocking the event loop: `ps` on POSIX, or
 * `CreateToolhelp32Snapshot` via the shared idle-exiting PowerShell worker on
 * Windows, given at most `timeoutMs`. Null when the table couldn't be read.
 */
export function listDescendantProcessIdsAsync(
  rootPid: number,
  timeoutMs: number,
): Promise<number[] | null> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return Promise.resolve([]);
  if (process.platform === "win32") {
    return readWindowsProcessSnapshot(timeoutMs).then((rows) =>
      rows === null ? null : descendantsFromSnapshot(rows, rootPid),
    );
  }
  return readParentTableAsync(timeoutMs).then((table) =>
    table === null ? null : descendantsFromTable(table, rootPid),
  );
}

/**
 * Every process in the trees rooted at `rootPids`: the roots themselves and
 * all their descendants, from one snapshot (`ps` on POSIX,
 * `CreateToolhelp32Snapshot` on Windows). Roots that have already exited are
 * still listed. Null when the table couldn't be read.
 */
export function listProcessTreesAsync(
  rootPids: ReadonlyArray<number>,
  timeoutMs: number,
): Promise<number[] | null> {
  if (rootPids.length === 0) return Promise.resolve([]);
  if (process.platform === "win32") {
    return readWindowsProcessSnapshot(timeoutMs).then((rows) => {
      if (rows === null) return null;
      const members = new Set(rootPids);
      for (const root of rootPids) {
        for (const pid of descendantsFromSnapshot(rows, root)) members.add(pid);
      }
      return [...members];
    });
  }
  return readParentTableAsync(timeoutMs).then((table) => {
    if (table === null) return null;
    const members = new Set(rootPids);
    for (const root of rootPids) {
      for (const pid of descendantsFromTable(table, root)) members.add(pid);
    }
    return [...members];
  });
}

/** A `ps -eo pid=,ppid=` table, or null when it couldn't be read in time. */
function readParentTableAsync(timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-eo", "pid=,ppid="],
      { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        resolve(error === null ? stdout : null);
      },
    );
  });
}

/** The descendants of `rootPid` from `(pid, ppid)` snapshot rows, cycle-safe. */
export function descendantsFromSnapshot(
  rows: ReadonlyArray<Pick<WindowsProcessSnapshotEntry, "pid" | "ppid">>,
  rootPid: number,
): number[] {
  const childrenByParent = new Map<number, number[]>();
  for (const row of rows) {
    // Ignore self-parenting entries such as Windows System Idle Process (0 -> 0).
    if (row.pid === row.ppid) continue;
    const siblings = childrenByParent.get(row.ppid);
    if (siblings) {
      siblings.push(row.pid);
    } else {
      childrenByParent.set(row.ppid, [row.pid]);
    }
  }

  const descendants: number[] = [];
  const visited = new Set<number>([rootPid]);
  const queue: number[] = [rootPid];
  for (const parent of queue) {
    for (const child of childrenByParent.get(parent) ?? []) {
      if (visited.has(child)) continue;
      visited.add(child);
      descendants.push(child);
      queue.push(child);
    }
  }
  return descendants;
}

/** The descendants of `rootPid` in a `ps -eo pid=,ppid=` table. */
export function descendantsFromTable(table: string, rootPid: number): number[] {
  const rows: Array<{ pid: number; ppid: number }> = [];
  for (const line of table.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]) });
  }
  return descendantsFromSnapshot(rows, rootPid);
}

/** `ps` prints these for a process with no controlling terminal. */
const NO_TERMINAL = new Set(["?", "??", "-"]);

/**
 * The processes in a `ps -A -o pid=,ppid=,tty=` table that stopping the shell
 * `shellPid` would touch: its descendants, and anything else on its terminal
 * (a background job its parent left behind keeps the terminal after
 * reparenting to pid 1). Null when the shell isn't in the table.
 */
export function terminalProcessIdsFromTable(table: string, shellPid: number): number[] | null {
  const rows: Array<{ pid: number; ppid: number; tty: string }> = [];
  for (const line of table.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), tty: match[3]! });
  }
  const shell = rows.find((row) => row.pid === shellPid);
  if (shell === undefined) return null;

  const touched = new Set<number>();
  const queue = [shellPid];
  for (const parent of queue) {
    for (const row of rows) {
      if (row.ppid !== parent || touched.has(row.pid)) continue;
      touched.add(row.pid);
      queue.push(row.pid);
    }
  }
  if (!NO_TERMINAL.has(shell.tty)) {
    for (const row of rows) {
      if (row.tty === shell.tty && row.pid !== shellPid) touched.add(row.pid);
    }
  }
  return [...touched];
}

/**
 * Other processes that live and die with a terminal's shell (see
 * terminalProcessIdsFromTable), from a single `ps` snapshot. Null when that
 * can't be known: on Windows, or when the process table can't be read.
 */
export function listTerminalProcessIds(shellPid: number): number[] | null {
  if (process.platform === "win32") return null;
  try {
    const table = readProcessTable(["-A", "-o", "pid=,ppid=,tty="]);
    return terminalProcessIdsFromTable(table, shellPid);
  } catch {
    return null;
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists, though we lack permission to signal it
    // (common on Windows for elevated/system processes).
    return (error as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

/** Best-effort signal delivery; a process that already exited is not an error. */
export function signalProcessSilently(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Exited or inaccessible.
  }
}
