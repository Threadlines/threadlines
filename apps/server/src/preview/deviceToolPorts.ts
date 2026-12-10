/**
 * Which listeners on this machine belong to device tools, so a preview never
 * reaches one.
 *
 * The device hub (and serve-sim/serve-emu inside it) and the agent-device
 * daemon listen on loopback and accept actions there: touch input, app
 * installs, shell commands. A client must reach them only through the device
 * channel, never through the loopback tunnel (docs/design/devices.md, "The hub
 * is never reachable from a client"). That holds for every copy on this
 * machine, whoever started it -- this server, another Threadlines server, an
 * older release -- so they are found by command line rather than from what
 * this server spawned. Matching by name is for refusing only; nothing here
 * ever signals a process it found this way.
 *
 * A process is a device tool's when its own command line matches, or one of
 * its ancestors' does: an emulator the hub boots is the hub's child and
 * listens on ports of its own.
 */
import { listProcessTreesAsync } from "@threadlines/shared/processTree";
import { execFile } from "node:child_process";

import {
  parseListenerPortNumbers,
  parseWindowsNetstatPortNumbers,
  readListeningSockets,
  readWindowsListeningSockets,
} from "./parseListeningPorts.ts";
import { runWindowsPowerShellQuery } from "./windowsPowerShellWorker.ts";

const SCAN_TIMEOUT_MS = 5_000;

/**
 * The command lines of device tools, as an extended regular expression for
 * `pgrep -f`: the hub's entry point, the agent-device daemon's, and
 * serve-sim/serve-emu run on their own (their vendored entry points, or a bin
 * by that name) in case a hub version spawns them as helpers.
 */
export const DEVICE_TOOL_COMMAND_PATTERN = [
  "expo-device-hub/dist/server/cli\\.mjs",
  "agent-device/dist/src/internal/daemon\\.js",
  "vendor/serve-(sim|emu)/",
  "(^|[/ ])serve-(sim|emu)( |$)",
].join("|");

/**
 * Pids whose command line matches DEVICE_TOOL_COMMAND_PATTERN. Empty when
 * none does, or when this machine has no `pgrep` (a slim container, where no
 * device tool runs either); null when the search failed or ran out of time.
 */
function matchingProcessIds(): Promise<number[] | null> {
  return new Promise((resolve) => {
    execFile(
      "pgrep",
      ["-f", DEVICE_TOOL_COMMAND_PATTERN],
      { encoding: "utf8", timeout: SCAN_TIMEOUT_MS },
      (error, stdout) => {
        const code = (error as { code?: unknown } | null)?.code;
        if (error !== null && error.killed !== true && (code === 1 || code === "ENOENT")) {
          // 1: nothing matched.
          resolve([]);
          return;
        }
        if (error !== null) {
          resolve(null);
          return;
        }
        resolve(
          stdout
            .split("\n")
            .map((line) => Number.parseInt(line.trim(), 10))
            .filter((pid) => Number.isInteger(pid) && pid > 0),
        );
      },
    );
  });
}

const DEVICE_TOOL_COMMAND_REGEX = new RegExp(DEVICE_TOOL_COMMAND_PATTERN, "i");

/**
 * Parses PowerShell `Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress`
 * output and returns every matching device tool process and its descendants.
 */
export function findWindowsDeviceToolProcessIdsFromJson(json: string): ReadonlySet<number> {
  const trimmed = json.trim();
  if (trimmed === "") return new Set();
  const parsed = JSON.parse(trimmed) as unknown;
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const childrenByParent = new Map<number, number[]>();
  const roots: number[] = [];

  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const record = row as {
      ProcessId?: unknown;
      ParentProcessId?: unknown;
      CommandLine?: unknown;
    };
    const pid = typeof record.ProcessId === "number" ? record.ProcessId : Number(record.ProcessId);
    const ppid =
      typeof record.ParentProcessId === "number"
        ? record.ParentProcessId
        : Number(record.ParentProcessId);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (Number.isInteger(ppid) && ppid >= 0) {
      const siblings = childrenByParent.get(ppid);
      if (siblings) siblings.push(pid);
      else childrenByParent.set(ppid, [pid]);
    }
    if (typeof record.CommandLine === "string") {
      // Normalize backslashes so POSIX patterns match Windows command lines too.
      const normalized = record.CommandLine.replaceAll("\\", "/");
      if (DEVICE_TOOL_COMMAND_REGEX.test(normalized)) {
        roots.push(pid);
      }
    }
  }

  const matched = new Set<number>();
  const queue = [...roots];
  for (const pid of queue) {
    if (matched.has(pid)) continue;
    matched.add(pid);
    for (const child of childrenByParent.get(pid) ?? []) {
      if (!matched.has(child)) queue.push(child);
    }
  }
  return matched;
}

// Must be a single line because `powershell.exe -Command -` evaluates stdin line by line.
const WINDOWS_DEVICE_TOOL_WMI_QUERY = `& { $roots = @(); foreach ($p in ([wmisearcher]"SELECT ProcessId,CommandLine FROM Win32_Process WHERE CommandLine LIKE '%expo-device-hub%' OR CommandLine LIKE '%agent-device%' OR CommandLine LIKE '%serve-sim%' OR CommandLine LIKE '%serve-emu%'").Get()) { if ($null -ne $p.CommandLine) { $roots += [pscustomobject]@{ ProcessId = [int]$p.ProcessId; CommandLine = [string]$p.CommandLine } } }; if ($roots.Count -eq 0) { [Console]::Out.WriteLine('NONE') } else { foreach ($r in $roots) { [Console]::Out.WriteLine("R\`t$($r.ProcessId)\`t$($r.CommandLine)") }; foreach ($p in ([wmisearcher]"SELECT ProcessId,ParentProcessId FROM Win32_Process").Get()) { [Console]::Out.WriteLine("P\`t$($p.ProcessId)\`t$($p.ParentProcessId)") } } }`;

function parseWindowsDeviceToolQueryOutput(output: string): ReadonlySet<number> | null {
  const trimmed = output.trim();
  if (trimmed === "NONE") return new Set();
  const roots: number[] = [];
  const childrenByParent = new Map<number, number[]>();
  let sawValidRow = false;

  for (const rawLine of trimmed.split(/\r?\n/)) {
    if (rawLine.startsWith("R\t")) {
      sawValidRow = true;
      const secondTab = rawLine.indexOf("\t", 2);
      if (secondTab === -1) continue;
      const pid = Number.parseInt(rawLine.slice(2, secondTab), 10);
      const commandLine = rawLine.slice(secondTab + 1).replaceAll("\\", "/");
      if (Number.isInteger(pid) && pid > 0 && DEVICE_TOOL_COMMAND_REGEX.test(commandLine)) {
        roots.push(pid);
      }
    } else if (rawLine.startsWith("P\t")) {
      sawValidRow = true;
      const secondTab = rawLine.indexOf("\t", 2);
      if (secondTab === -1) continue;
      const pid = Number.parseInt(rawLine.slice(2, secondTab), 10);
      const ppid = Number.parseInt(rawLine.slice(secondTab + 1), 10);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      if (Number.isInteger(ppid) && ppid >= 0) {
        const siblings = childrenByParent.get(ppid);
        if (siblings) siblings.push(pid);
        else childrenByParent.set(ppid, [pid]);
      }
    }
  }
  if (!sawValidRow) return null;

  const matched = new Set<number>();
  const queue = [...roots];
  for (const pid of queue) {
    if (matched.has(pid)) continue;
    matched.add(pid);
    for (const child of childrenByParent.get(pid) ?? []) {
      if (!matched.has(child)) queue.push(child);
    }
  }
  return matched;
}

async function findWindowsDeviceToolProcessIds(): Promise<ReadonlySet<number> | null> {
  const output = await runWindowsPowerShellQuery(WINDOWS_DEVICE_TOOL_WMI_QUERY, SCAN_TIMEOUT_MS);
  if (output === null) return null;
  return parseWindowsDeviceToolQueryOutput(output);
}

/**
 * Every process that belongs to a device tool: the matches and all their
 * descendants. Null when that can't be known.
 */
export async function findDeviceToolProcessIds(): Promise<ReadonlySet<number> | null> {
  if (process.platform === "win32") return findWindowsDeviceToolProcessIds();
  const roots = await matchingProcessIds();
  if (roots === null) return null;
  if (roots.length === 0) return new Set();
  const tree = await listProcessTreesAsync(roots, SCAN_TIMEOUT_MS);
  return tree === null ? null : new Set(tree);
}

/** Every port a device tool listens on, at any address. Null when that can't be known. */
async function scanDeviceToolPorts(): Promise<ReadonlySet<number> | null> {
  const pids = await findDeviceToolProcessIds();
  if (pids === null) return null;
  if (pids.size === 0) return new Set();
  if (process.platform === "win32") {
    const output = await readWindowsListeningSockets();
    return output === null ? null : new Set(parseWindowsNetstatPortNumbers(output, pids));
  }
  const output = await readListeningSockets({ pids: [...pids] });
  return output === null ? null : new Set(parseListenerPortNumbers(output));
}

/**
 * Runs `scan` for callers that each need an answer from after they asked.
 * A caller arriving mid-scan waits for the next one, which every caller
 * arriving meanwhile shares: a page opening dozens of connections at once
 * costs two scans, not dozens, and none is answered from before it asked.
 */
function freshScans<A>(scan: () => Promise<A>): () => Promise<A> {
  let running: Promise<A> | null = null;
  let queued: Promise<A> | null = null;
  const start = (): Promise<A> => {
    const current: Promise<A> = scan().finally(() => {
      if (running === current) running = null;
    });
    running = current;
    return current;
  };
  return () => {
    if (running === null) return start();
    if (queued === null) {
      const next = running.then(
        () => undefined,
        () => undefined,
      );
      queued = next.then(() => {
        queued = null;
        return start();
      });
    }
    return queued;
  };
}

/**
 * Ports this process's own device tools listen on, by tool, as the device host
 * starts and stops them. Refused on every platform, including where the scan
 * above cannot run (Windows, a machine without `pgrep`).
 */
const ownToolPorts = new Map<string, number>();

/**
 * The device host records the port one of its tools listens on, or with null
 * forgets it. `onlyIf` forgets only while that port is still the recorded one,
 * so a replaced hub stopping after its successor started leaves the new port.
 */
export function setOwnDeviceToolPort(
  tool: "hub" | "agent",
  port: number | null,
  onlyIf?: number,
): void {
  if (port !== null) ownToolPorts.set(tool, port);
  else if (onlyIf === undefined || ownToolPorts.get(tool) === onlyIf) ownToolPorts.delete(tool);
}

/** Ports recorded directly by this server's own device host. */
export function getOwnDeviceToolPorts(): ReadonlySet<number> {
  return new Set(ownToolPorts.values());
}

const scanOnce = freshScans(scanDeviceToolPorts);

/**
 * The ports device tools listen on right now: this server's own, plus a scan
 * begun after the call. Never cached: a port that was a dev server's a moment
 * ago may be the hub's now. Null when the scan can't tell, which callers treat
 * as a refusal.
 */
export const currentDeviceToolPorts = async (): Promise<ReadonlySet<number> | null> => {
  const scanned = await scanOnce();
  return scanned === null ? null : new Set([...scanned, ...ownToolPorts.values()]);
};
