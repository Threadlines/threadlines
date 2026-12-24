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
  readonly command: string;
  /** The shell's process, or undefined when it never started. */
  readonly pid: number | undefined;
  /**
   * Stops the shell and what it started, and resolves to whether they are
   * gone. On Windows, a program that outlived its shell runs until the watcher
   * ends. Elsewhere, one in a process group of its own is missed when its
   * parent ended first or `ps` fails.
   */
  readonly stop: () => Promise<boolean>;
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

/** What one of the system's own tools printed, or null when it failed, for whatever reason. */
function runTool(file: string, args: string[], timeout: number): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        file,
        args,
        { encoding: "utf8", windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 },
        (error, output) => resolve(error === null ? output : null),
      );
    } catch {
      // Node throws when memory is out, and a stop has to go on without the tool.
      resolve(null);
    }
  });
}

/** What programs in the shell's group put in groups of their own, as a shell's jobs are. */
async function listOtherGroups(shellPid: number): Promise<number[]> {
  const table = await runTool("ps", ["-A", "-o", "pid=,ppid=,pgid="], PROCESS_TABLE_TIMEOUT_MS);
  const rows = (table ?? "")
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .map(([pid = 0, ppid = 0, group = 0]) => ({ pid, ppid, group }));
  const groups = new Map(rows.map((row) => [row.pid, row.group]));
  // From the whole group: the shell may have ended before the rest of it.
  const started = rows
    .filter(({ group }) => group === shellPid)
    .flatMap(({ pid }) => descendantsFromSnapshot(rows, pid));
  return [...new Set(started)].filter((pid) => groups.get(pid) !== shellPid);
}

/**
 * Stops a script by its shell, asking first where the system has a way to ask.
 * Resolves to whether it is gone.
 */
export async function stopScript(shellPid: number): Promise<boolean> {
  if (IS_WINDOWS) {
    // It also fails for a script that ended first, so what counts is whether it is gone.
    await runTool(
      resolveWindowsSystemExecutable("taskkill.exe"),
      ["/F", "/T", "/PID", String(shellPid)],
      TASKKILL_TIMEOUT_MS,
    );
    await waitUntilGone(() => isProcessAlive(shellPid), FORCED_STOP_MS);
    return !isProcessAlive(shellPid);
  }
  // Read before the first signal: once a parent is gone, its children can't be told apart.
  let left = [-shellPid, ...(await listOtherGroups(shellPid))];
  const isAnyAlive = () => {
    // What is gone is forgotten at once: another program can get its number.
    left = left.filter(isProcessAlive);
    return left.length > 0;
  };
  for (const target of left) signalProcessSilently(target, "SIGTERM");
  await waitUntilGone(isAnyAlive, STOP_GRACE_MS);
  for (const target of left) signalProcessSilently(target, "SIGKILL");
  await waitUntilGone(isAnyAlive, FORCED_STOP_MS);
  return !isAnyAlive();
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

  const { command } = input;
  const { pid } = child;
  if (pid === undefined) return { command, pid, stop: () => Promise.resolve(true) };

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

  return { command, pid, stop: () => (gone ? Promise.resolve(true) : stopScript(pid)) };
}
