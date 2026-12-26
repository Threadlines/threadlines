/**
 * Best-effort working directory lookup and worktree-aware ranking for local
 * dev servers discovered on this machine.
 */
// @effect-diagnostics nodeBuiltinImport:off - inspects local process CWDs via lsof or /proc
import { execFile } from "node:child_process";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import type { PreviewLocalServer } from "@threadlines/contracts";
import { resolveWindowsSystemExecutable } from "@threadlines/shared/shell";

import { runWindowsPowerShellQuery } from "./windowsPowerShellWorker.ts";

const CWD_LOOKUP_TIMEOUT_MS = 3_000;
const PROGRAMS_TIMEOUT_MS = 15_000;

/**
 * Where this server's helper programs run. In its own folder, which can be a
 * project, each of them would look like a program that is using it.
 */
export const HELPER_CWD = NodePath.parse(process.execPath).root;

export interface LocalServerWorktreeEntry {
  readonly path: string;
  readonly branch: string | null;
}

export interface LocalServerScanContext {
  readonly threadCwd?: string | null | undefined;
  readonly threadBranch?: string | null | undefined;
  readonly threadTerminalPids?: ReadonlySet<number> | undefined;
  readonly projectWorktrees?: ReadonlyArray<LocalServerWorktreeEntry> | undefined;
}

/**
 * Parses `lsof -a -p <pids> -d cwd -Fn` output into a PID -> CWD map.
 * Only records `n<path>` lines that follow `fcwd` so other descriptors cannot
 * pollute the mapping.
 */
export function parseLsofCwds(output: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let pid: number | null = null;
  let inCwd = false;

  for (const line of output.split("\n")) {
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") {
      const parsed = Number.parseInt(value, 10);
      pid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
      inCwd = false;
      continue;
    }
    if (tag === "f") {
      inCwd = value === "cwd";
      continue;
    }
    if (tag === "n" && pid !== null && inCwd && value !== "") {
      cwds.set(pid, value);
      inCwd = false;
    }
  }
  return cwds;
}

/**
 * Looks up current working directories for a small set of discovered HTTP
 * server PIDs. Batched into one `lsof` call on macOS, `/proc/<pid>/cwd` on
 * Linux, and empty on Windows (where terminal PID matching still applies).
 */
export async function readProcessCwds(
  pids: ReadonlyArray<number>,
): Promise<ReadonlyMap<number, string>> {
  const uniquePids = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
  if (uniquePids.length === 0 || process.platform === "win32") {
    return new Map();
  }
  if (process.platform === "linux") {
    const entries = await Promise.all(
      uniquePids.map(async (pid) => {
        try {
          const target = await NodeFs.readlink(`/proc/${pid}/cwd`);
          return [pid, target] as const;
        } catch {
          return null;
        }
      }),
    );
    const map = new Map<number, string>();
    for (const entry of entries) {
      if (entry !== null) map.set(entry[0], entry[1]);
    }
    return map;
  }
  return new Promise((resolve) => {
    execFile(
      "lsof",
      ["-a", "-p", uniquePids.join(","), "-d", "cwd", "-Fn"],
      { encoding: "utf8", timeout: CWD_LOOKUP_TIMEOUT_MS, maxBuffer: 2_000_000 },
      (error, stdout) => {
        const exitedWithCode = typeof (error as { code?: unknown } | null)?.code === "number";
        if (error !== null && (!exitedWithCode || error.killed === true)) {
          resolve(new Map());
          return;
        }
        resolve(parseLsofCwds(stdout));
      },
    );
  });
}

/**
 * Checks whether a process PID is still alive (`ESRCH` returns false; success
 * or `EPERM` returns true so unreadable live processes still fail closed).
 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code !== "ESRCH";
  }
}

/**
 * Whether `/proc/<pid>/stat` shows a process that has ended and only waits for
 * its parent to reap it. A main thread that ended before the other threads
 * looks the same apart from the thread count. The name in the parentheses can
 * hold anything, so this reads from the last one.
 */
export function hasEndedStat(stat: string): boolean {
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return /^[ZXx]$/u.test(fields[0]!) && Number(fields[17]) <= 1;
}

/**
 * Whether any of these processes still runs, and so may be using a folder. One
 * that has ended keeps answering signals until its parent reaps it, so this
 * reads its state too. One whose state can't be read counts as running for as
 * long as it answers.
 */
async function isAnyStillRunning(pids: ReadonlyArray<number>): Promise<boolean> {
  const alive = pids.filter(isPidAlive);
  if (alive.length === 0) return false;
  if (process.platform === "linux") {
    for (const pid of alive) {
      const stat = await NodeFs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => null);
      if (stat === null ? isPidAlive(pid) : !hasEndedStat(stat)) return true;
    }
    return false;
  }
  const listed = await run("ps", ["-o", "pid=,stat=", "-p", alive.join(",")]);
  const ended = new Set(
    (listed ?? "").split("\n").flatMap((line) => {
      const [pid, state] = line.trim().split(/\s+/u);
      return state?.startsWith("Z") ? [Number(pid)] : [];
    }),
  );
  return alive.some((pid) => !ended.has(pid) && isPidAlive(pid));
}

export interface StrictProcessCwdsResult {
  /** False when one or more live PIDs could not be inspected on this POSIX host. */
  readonly complete: boolean;
  readonly cwds: ReadonlyMap<number, string>;
}

/**
 * Strict variant of {@link readProcessCwds} for safety-critical callers such as
 * automatic worktree cleanup. Reports `complete: false` on POSIX whenever `lsof`
 * or `/proc/<pid>/cwd` cannot inspect any still-running PID.
 *
 * On Windows, every process holds an OS directory handle on its current working
 * directory so folder removal already fails if a process is standing inside it.
 */
export async function readProcessCwdsStrict(
  pids: ReadonlyArray<number>,
): Promise<StrictProcessCwdsResult> {
  const uniquePids = [...new Set(pids.filter((pid) => Number.isInteger(pid) && pid > 0))];
  if (uniquePids.length === 0 || process.platform === "win32") {
    return { complete: true, cwds: new Map() };
  }
  if (process.platform === "linux") {
    const cwds = new Map<number, string>();
    const unread: Array<number> = [];
    await Promise.all(
      uniquePids.map(async (pid) => {
        try {
          const target = await NodeFs.readlink(`/proc/${pid}/cwd`);
          cwds.set(pid, target);
        } catch {
          unread.push(pid);
        }
      }),
    );
    return { complete: !(await isAnyStillRunning(unread)), cwds };
  }
  return new Promise((resolve) => {
    execFile(
      "lsof",
      ["-a", "-p", uniquePids.join(","), "-d", "cwd", "-Fn"],
      { encoding: "utf8", timeout: CWD_LOOKUP_TIMEOUT_MS, maxBuffer: 2_000_000 },
      (error, stdout) => {
        const exitedWithCode = typeof (error as { code?: unknown } | null)?.code === "number";
        if (error !== null && (!exitedWithCode || error.killed === true)) {
          resolve({ complete: false, cwds: new Map() });
          return;
        }
        const cwds = parseLsofCwds(stdout);
        const unread = uniquePids.filter((pid) => !cwds.has(pid));
        resolve(isAnyStillRunning(unread).then((running) => ({ complete: !running, cwds })));
      },
    );
  });
}

/** The git commands this server runs itself, in `lsof -FpRcn` output. */
export function parseLsofOwnGit(output: string, serverPid: number): Set<number> {
  const own = new Set<number>();
  let pid = 0;
  let parent = 0;
  for (const line of output.split("\n")) {
    if (line.startsWith("p")) [pid, parent] = [Number(line.slice(1)), 0];
    else if (line.startsWith("R")) parent = Number(line.slice(1));
    else if (line === "cgit" && parent === serverPid) own.add(pid);
  }
  return own;
}

/** The same from `/proc/<pid>/stat`: `<pid> (<name>) <state> <parent> ...`. */
export const isOwnGitStat = (stat: string, serverPid: number) =>
  new RegExp(`^\\d+ \\(git\\) \\S ${serverPid} `, "u").test(stat);

/**
 * Whether a process of this user whose working directory can't be read is one
 * that never works in a project. Every Linux login has a few of these.
 */
async function isLinuxProcessWithoutProject(
  pid: number,
  uid: number,
  error: unknown,
): Promise<boolean> {
  // It ended, or is ending and has let go of its folder.
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT" || code === "ESRCH") return true;
  // Root owns the links of a program that hides itself, such as ssh-agent or
  // the sshd of a login. The folder around them still belongs to the user.
  const owner = await NodeFs.lstat(`/proc/${pid}/cwd`).then(
    (link) => link.uid,
    () => null,
  );
  if (owner !== uid) return true;
  const stat = await NodeFs.readFile(`/proc/${pid}/stat`, "utf8").catch(() => null);
  // Ended and not reaped yet, or the systemd that runs this user's services. It
  // may set wake-up alarms, and Linux hides it from programs that may not.
  return stat === null || hasEndedStat(stat) || /^\d+ \(systemd\) \S 1 /u.test(stat);
}

// Escaped, because the session prints in the PC's old code page, which has no
// room for most names. The last line says that nothing cut the list short.
const WINDOWS_PROGRAMS_SCRIPT =
  "& { $ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process -Property ProcessId,ExecutablePath | Where-Object { $_.ExecutablePath } | ForEach-Object { [string]$_.ProcessId + '|' + [uri]::EscapeDataString($_.ExecutablePath) }; 'end' }";

/** Each process's program file, from `<pid>|<escaped path>` lines. Null without the `end` line. */
export function parseWindowsPrograms(output: string | null): Map<number, string> | null {
  const lines = (output ?? "").trimEnd().split("\n");
  if (lines.pop()?.trim() !== "end") return null;
  const programs = new Map<number, string>();
  for (const line of lines) {
    const match = /^(\d+)\|(\S+)$/u.exec(line.trim());
    if (match) programs.set(Number(match[1]), decodeURIComponent(match[2]!));
  }
  return programs;
}

/**
 * Windows doesn't say where a program works, but it refuses to move a folder
 * one stands in. It does not refuse for a program that only runs from there:
 * the folder moves, and then everything but the running file gets deleted.
 */
async function readWindowsPrograms(): Promise<StrictProcessCwdsResult> {
  const programs =
    parseWindowsPrograms(
      await runWindowsPowerShellQuery(WINDOWS_PROGRAMS_SCRIPT, PROGRAMS_TIMEOUT_MS),
    ) ??
    parseWindowsPrograms(
      await run(resolveWindowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe"), [
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        WINDOWS_PROGRAMS_SCRIPT,
      ]),
    );
  if (programs === null) return { complete: false, cwds: new Map() };
  // Windows gives the path a program was started by, such as a short name or
  // one through a junction.
  const real = new Map<string, string>();
  await Promise.all(
    [...new Set(programs.values())].map(async (path) => {
      real.set(path, await NodeFs.realpath(path).catch(() => path));
    }),
  );
  return {
    // This server is always among them. The few without a path are Windows' own.
    complete: programs.has(process.pid),
    cwds: new Map([...programs].map(([pid, path]) => [pid, real.get(path)!])),
  };
}

const run = (command: string, args: ReadonlyArray<string>) =>
  new Promise<string | null>((resolve) => {
    execFile(
      command,
      [...args],
      {
        cwd: HELPER_CWD,
        encoding: "utf8",
        timeout: PROGRAMS_TIMEOUT_MS,
        maxBuffer: 32_000_000,
        windowsHide: true,
      },
      (error, stdout) => {
        const exitedWithCode = typeof (error as { code?: unknown } | null)?.code === "number";
        resolve(error !== null && (!exitedWithCode || error.killed === true) ? null : stdout);
      },
    );
  });

/**
 * The working directory of every process this user runs, so work started
 * outside Threadlines is seen too. On Windows, which doesn't expose those, the
 * program file of each process instead. `complete: false` when one of them
 * can't be read. Leaves out the short git commands this server runs in
 * projects all day.
 */
export async function readUserProcessCwdsStrict(): Promise<StrictProcessCwdsResult> {
  if (process.platform === "win32") return readWindowsPrograms();
  const uid = process.getuid?.();
  if (uid === undefined) return { complete: true, cwds: new Map() };
  if (process.platform === "linux") {
    const cwds = new Map<number, string>();
    let complete = true;
    const pids = (await NodeFs.readdir("/proc")).filter((name) => /^\d+$/u.test(name)).map(Number);
    for (let start = 0; start < pids.length; start += 64) {
      await Promise.all(
        pids.slice(start, start + 64).map(async (pid) => {
          try {
            if ((await NodeFs.stat(`/proc/${pid}`)).uid !== uid) return;
            const cwd = await NodeFs.readlink(`/proc/${pid}/cwd`);
            const stat = await NodeFs.readFile(`/proc/${pid}/stat`, "utf8");
            if (!isOwnGitStat(stat, process.pid)) cwds.set(pid, cwd);
          } catch (error) {
            if (!(await isLinuxProcessWithoutProject(pid, uid, error))) complete = false;
          }
        }),
      );
    }
    return { complete, cwds };
  }
  const listed = await run("ps", ["-U", String(uid), "-o", "pid=,stat="]);
  const open = await run("lsof", ["-a", "-u", String(uid), "-d", "cwd", "-FRcn"]);
  if (listed === null || open === null) return { complete: false, cwds: new Map() };
  const cwds = parseLsofCwds(open);
  const ownGit = parseLsofOwnGit(open, process.pid);
  for (const pid of ownGit) cwds.delete(pid);
  const rows = listed.split("\n").flatMap((line) => {
    const [pid, state] = line.trim().split(/\s+/u);
    return pid && state && !state.startsWith("Z") ? [Number(pid)] : [];
  });
  const unread = rows.filter((pid) => !cwds.has(pid) && !ownGit.has(pid) && pid !== process.pid);
  const complete = rows.length > 0 && cwds.size > 0 && !(await isAnyStillRunning(unread));
  return { complete, cwds };
}

function normalizePath(value: string): string {
  const resolved = NodePath.resolve(value);
  const trimmed = resolved.length > 1 ? resolved.replace(/[\\/]+$/, "") : resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

function isPathWithin(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  if (root === "/" || root === "\\") return candidate.startsWith(root);
  return candidate.startsWith(`${root}${NodePath.sep}`);
}

const MATCH_RANK: Record<"thread" | "worktree" | "other", number> = {
  thread: 0,
  worktree: 1,
  other: 2,
};

/**
 * Classifies and sorts discovered local servers against the active thread's
 * worktree, sibling project worktrees, and live terminal process trees.
 * More specific (longer) worktree paths win over parent repo roots.
 */
export function rankLocalServers(
  servers: ReadonlyArray<PreviewLocalServer>,
  context: LocalServerScanContext,
  cwdsByPid?: ReadonlyMap<number, string>,
): ReadonlyArray<PreviewLocalServer> {
  const candidates: Array<{
    readonly kind: "thread" | "worktree";
    readonly path: string;
    readonly branch: string | null;
  }> = [];

  const threadCwd =
    context.threadCwd !== undefined && context.threadCwd !== null && context.threadCwd.trim() !== ""
      ? normalizePath(context.threadCwd)
      : null;

  if (threadCwd !== null) {
    candidates.push({
      kind: "thread",
      path: threadCwd,
      branch: context.threadBranch ?? null,
    });
  }

  for (const worktree of context.projectWorktrees ?? []) {
    if (worktree.path.trim() === "") continue;
    const normalized = normalizePath(worktree.path);
    if (normalized === threadCwd) continue;
    candidates.push({
      kind: "worktree",
      path: normalized,
      branch: worktree.branch ?? null,
    });
  }

  const enriched = servers.map((server): PreviewLocalServer => {
    const cwd = cwdsByPid?.get(server.pid) ?? server.cwd ?? null;
    if (context.threadTerminalPids?.has(server.pid) === true) {
      return {
        ...server,
        ...(cwd === null ? {} : { cwd }),
        ...(context.threadBranch !== undefined ? { branch: context.threadBranch } : {}),
        match: "thread",
      };
    }

    if (cwd !== null && cwd.trim() !== "") {
      const normalizedCwd = normalizePath(cwd);
      let best: (typeof candidates)[number] | null = null;
      for (const candidate of candidates) {
        if (!isPathWithin(candidate.path, normalizedCwd)) continue;
        if (
          best === null ||
          candidate.path.length > best.path.length ||
          (candidate.path.length === best.path.length &&
            candidate.kind === "thread" &&
            best.kind !== "thread")
        ) {
          best = candidate;
        }
      }
      if (best !== null) {
        return {
          ...server,
          cwd,
          ...(best.branch === null ? {} : { branch: best.branch }),
          match: best.kind,
        };
      }
    }

    return {
      ...server,
      ...(cwd === null ? {} : { cwd }),
      match: "other",
    };
  });

  return [...enriched].sort((left, right) => {
    const rankDiff = MATCH_RANK[left.match ?? "other"] - MATCH_RANK[right.match ?? "other"];
    return rankDiff !== 0 ? rankDiff : left.port - right.port;
  });
}
