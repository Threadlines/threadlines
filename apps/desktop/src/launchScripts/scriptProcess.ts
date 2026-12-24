// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
/** One launch script's processes: the shell that runs it, and all that the shell started. */
import { type ChildProcess, execFile, spawn, type SpawnOptions } from "node:child_process";

import {
  descendantsFromSnapshot,
  isProcessAlive,
  signalProcessSilently,
} from "@threadlines/shared/processTree";
import { resolveWindowsSystemExecutable } from "@threadlines/shared/shell";

const IS_WINDOWS = process.platform === "win32";

/** How long a script has to end by itself after SIGTERM. */
const STOP_GRACE_MS = 3_000;
/** How long a forced stop may take to show. */
const FORCED_STOP_MS = 1_000;
const PROCESS_TABLE_TIMEOUT_MS = 2_000;
const TASKKILL_TIMEOUT_MS = 5_000;
/** How long the shell's last lines may trail its exit. */
const LAST_OUTPUT_MS = 200;
const EMPTY_GROUP_CHECK_MS = 500;
const OUTPUT_TAIL_LENGTH = 1_000;

export interface ScriptEnd {
  /** Null when a signal ended the shell, or when it never started. */
  readonly exitCode: number | null;
  /** The last lines the script printed, or why it never started. */
  readonly output: string;
}

export interface RunningScript {
  /** The shell's process, or undefined when it never started. */
  readonly pid: number | undefined;
  /**
   * Stops the shell and what it started, and resolves once they are gone. On
   * Windows, a program that outlived its shell runs until the watcher ends.
   */
  readonly stop: () => Promise<void>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitUntilGone(isAlive: () => boolean, limitMs: number): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (isAlive() && Date.now() < deadline) await sleep(20);
}

function spawnShell(command: string, cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
  const options: SpawnOptions = {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  };
  if (IS_WINDOWS) {
    // As Node's own `shell` option does, so cmd.exe reads the command's quotes as typed.
    return spawn(resolveWindowsSystemExecutable("cmd.exe"), ["/d", "/s", "/c", `"${command}"`], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }
  // A process group of its own, so that one signal reaches everything in it.
  return spawn("/bin/sh", ["-c", command], { ...options, detached: true });
}

/** Ends a process and everything under it. */
function taskkill(pid: number): Promise<void> {
  return new Promise((resolve) => {
    execFile(
      resolveWindowsSystemExecutable("taskkill.exe"),
      ["/F", "/T", "/PID", String(pid)],
      { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS },
      // It also fails for a process that ended first, so the caller looks for itself.
      () => resolve(),
    );
  });
}

/** What programs in the shell's group put in groups of their own, as a shell's jobs are. */
function listOtherGroups(shellPid: number): Promise<number[]> {
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-A", "-o", "pid=,ppid=,pgid="],
      { encoding: "utf8", timeout: PROCESS_TABLE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, table) => {
        if (error !== null) return resolve([]);
        const rows = table
          .split("\n")
          .map((line) => line.trim().split(/\s+/).map(Number))
          .map(([pid = 0, ppid = 0, group = 0]) => ({ pid, ppid, group }));
        const groups = new Map(rows.map((row) => [row.pid, row.group]));
        // From the whole group: the shell may have ended before the rest of it.
        const started = rows
          .filter(({ group }) => group === shellPid)
          .flatMap(({ pid }) => descendantsFromSnapshot(rows, pid));
        resolve([...new Set(started)].filter((pid) => groups.get(pid) !== shellPid));
      },
    );
  });
}

/** Stops a script by its shell, asking first where the system has a way to ask. */
export async function stopScript(shellPid: number): Promise<void> {
  if (IS_WINDOWS) {
    await taskkill(shellPid);
    await waitUntilGone(() => isProcessAlive(shellPid), FORCED_STOP_MS);
    return;
  }
  // Read before the first signal: once a parent is gone, its children can't be told apart.
  const targets = [-shellPid, ...(await listOtherGroups(shellPid))];
  const isAlive = () => targets.some(isProcessAlive);
  for (const target of targets) signalProcessSilently(target, "SIGTERM");
  await waitUntilGone(isAlive, STOP_GRACE_MS);
  if (!isAlive()) return;
  for (const target of targets) signalProcessSilently(target, "SIGKILL");
  await waitUntilGone(isAlive, FORCED_STOP_MS);
}

/** Starts a command as a terminal would run it. */
export function startScript(input: {
  readonly command: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** Its shell ended, or never started. Called once. */
  readonly onEnd: (end: ScriptEnd) => void;
  /** Its number means nothing any more. Called once, unless it never started. */
  readonly onGone: () => void;
}): RunningScript {
  let output = "";
  let ended = false;
  let gone = false;
  const end = (exitCode: number | null) => {
    if (ended) return;
    ended = true;
    input.onEnd({ exitCode, output: output.trim() });
  };

  const child = spawnShell(input.command, input.cwd, input.env);
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding("utf8").on("data", (text: string) => {
      output = (output + text).slice(-OUTPUT_TAIL_LENGTH);
    });
  }
  child.once("error", (error) => {
    output = error.message;
    end(null);
  });

  const { pid } = child;
  if (pid === undefined) return { pid, stop: () => Promise.resolve() };

  child.once("exit", (exitCode) => {
    // A program left running holds the output open, so "close" may never come.
    child.once("close", () => end(exitCode));
    setTimeout(() => end(exitCode), LAST_OUTPUT_MS);
    // The group keeps the shell's number until its last member ends. After
    // that another program can get the number, so it is forgotten here.
    const forgetEmptyGroup = () => {
      if (!IS_WINDOWS && isProcessAlive(-pid)) return;
      clearInterval(check);
      gone = true;
      input.onGone();
    };
    const check = setInterval(forgetEmptyGroup, EMPTY_GROUP_CHECK_MS);
    forgetEmptyGroup();
  });

  return { pid, stop: () => (gone ? Promise.resolve() : stopScript(pid)) };
}
