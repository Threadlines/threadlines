/**
 * Lists and parses `lsof -iTCP -sTCP:LISTEN -P -n -F pcn`.
 *
 * `-F` emits one field per line behind a single-character tag, which is the
 * only lsof output worth depending on: the human-readable table changes shape
 * between versions and locales. Tags arrive in sets -- `p` (pid) and `c`
 * (command) describe the process, and every `n` (address) line after them
 * belongs to that process until the next `p`.
 */
import { execFile } from "node:child_process";

import { resolveWindowsSystemExecutable } from "@threadlines/shared/shell";
import { runWindowsPowerShellQuery } from "./windowsPowerShellWorker.ts";

const LSOF_TIMEOUT_MS = 5_000;

export interface ListeningPort {
  port: number;
  processName: string;
  pid: number;
  /**
   * The loopback address the listener actually accepts connections on. A
   * server bound only to ::1 (Node resolves "localhost" that way on some
   * machines) refuses 127.0.0.1, so probing the wrong family reports a live
   * server as absent.
   */
  probeHost: "127.0.0.1" | "::1";
}

/** Maps a bound address to the loopback it is reachable at, or null for none. */
function loopbackProbeHost(address: string): "127.0.0.1" | "::1" | null {
  const host = address.slice(0, address.lastIndexOf(":"));
  switch (host) {
    case "*":
    case "":
    case "0.0.0.0":
    case "127.0.0.1":
    case "localhost":
      return "127.0.0.1";
    case "[::1]":
    case "::1":
    case "[::]":
    case "::":
      return "::1";
    default:
      return null;
  }
}

/**
 * The port of an lsof `n` address, or null when it is not a listener's. IPv6
 * arrives bracketed, and lsof writes "->" for established connections; a
 * listener has no peer.
 */
function listenerPort(address: string): number | null {
  if (address.includes("->")) return null;
  const port = Number.parseInt(address.slice(address.lastIndexOf(":") + 1), 10);
  return Number.isNaN(port) || port <= 0 ? null : port;
}

/** Listeners this machine's browser can reach, one per port, sorted by port. */
export function parseListeningPorts(lsofOutput: string): ListeningPort[] {
  const byPort = new Map<number, ListeningPort>();
  let pid: number | null = null;
  let processName = "";

  for (const line of lsofOutput.split("\n")) {
    const tag = line[0];
    const value = line.slice(1);
    if (tag === "p") {
      const parsed = Number.parseInt(value, 10);
      pid = Number.isNaN(parsed) ? null : parsed;
      // A new process clears the previous command: pairing an address with the
      // wrong name is worse than showing none.
      processName = "";
      continue;
    }
    if (tag === "c") {
      processName = value;
      continue;
    }
    if (tag !== "n" || pid === null) {
      continue;
    }
    const port = listenerPort(value);
    const probeHost = port === null ? null : loopbackProbeHost(value);
    if (port === null || probeHost === null) {
      continue;
    }
    // The same port often appears twice, once per address family: one entry,
    // probed over IPv4 when either family accepts it.
    const existing = byPort.get(port);
    if (existing === undefined) {
      byPort.set(port, { port, processName, pid, probeHost });
    } else if (probeHost === "127.0.0.1") {
      existing.probeHost = probeHost;
    }
  }

  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

/**
 * Every port listened on in lsof output, at any address. For refusing
 * ports: a listener bound only to 127.0.0.2 is not offered as a server, but a
 * tunnel can still reach it.
 */
export function parseListenerPortNumbers(lsofOutput: string): number[] {
  const ports = new Set<number>();
  for (const line of lsofOutput.split("\n")) {
    if (line[0] !== "n") continue;
    const port = listenerPort(line.slice(1));
    if (port !== null) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

const NON_LISTENING_TCP_STATES = new Set([
  "BOUND",
  "CLOSED",
  "CLOSE_WAIT",
  "CLOSING",
  "ESTABLISHED",
  "FIN_WAIT_1",
  "FIN_WAIT_2",
  "LAST_ACK",
  "SYN_RECEIVED",
  "SYN_SENT",
  "TIME_WAIT",
]);

/**
 * Locale-independent check for a listening TCP row in Windows `netstat -ano`
 * output. `netstat` localizes the State column (`ABHÖREN`, `ESCUCHANDO`, ...),
 * so matching only `"LISTENING"` misses every listener on non-English Windows.
 * Listening TCP sockets always have an unbound wildcard Foreign Address
 * (`0.0.0.0:0`, `[::]:0`, or `*:*`).
 */
export function isWindowsNetstatListeningRow(foreignAddress: string, state: string): boolean {
  const upperState = state.toUpperCase();
  if (upperState === "LISTENING") return true;
  if (NON_LISTENING_TCP_STATES.has(upperState)) return false;
  return foreignAddress === "0.0.0.0:0" || foreignAddress === "[::]:0" || foreignAddress === "*:*";
}

/**
 * Parses `netstat -ano` output on Windows into reachable loopback listeners,
 * covering both IPv4 and IPv6 (`[::1]`, `[::]`), one per port, sorted by port.
 * Prefers IPv4 when a port listens on both address families.
 */
export function parseWindowsNetstatPorts(
  output: string,
  processNames?: ReadonlyMap<number, string>,
): ListeningPort[] {
  const byPort = new Map<number, ListeningPort>();
  for (const rawLine of output.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.toUpperCase().startsWith("TCP ")) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 5) continue;
    const localAddress = parts[1] ?? "";
    const foreignAddress = parts[2] ?? "";
    const state = parts[3] ?? "";
    const pid = Number.parseInt(parts[4] ?? "", 10);
    if (
      !isWindowsNetstatListeningRow(foreignAddress, state) ||
      !Number.isInteger(pid) ||
      pid <= 0
    ) {
      continue;
    }
    const port = listenerPort(localAddress);
    const probeHost = port === null ? null : loopbackProbeHost(localAddress);
    if (port === null || probeHost === null) continue;
    const processName = processNames?.get(pid) ?? "";
    const existing = byPort.get(port);
    if (existing === undefined) {
      byPort.set(port, { port, processName, pid, probeHost });
    } else if (probeHost === "127.0.0.1") {
      existing.probeHost = probeHost;
      if (existing.processName === "" && processName !== "") {
        existing.processName = processName;
      }
    }
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

/**
 * Every listening TCP port (IPv4 and IPv6) in Windows `netstat -ano` output,
 * optionally restricted to a set of PIDs.
 */
export function parseWindowsNetstatPortNumbers(
  output: string,
  pids?: ReadonlySet<number>,
): number[] {
  const ports = new Set<number>();
  for (const rawLine of output.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.toUpperCase().startsWith("TCP ")) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 5) continue;
    const localAddress = parts[1] ?? "";
    const foreignAddress = parts[2] ?? "";
    const state = parts[3] ?? "";
    const pid = Number.parseInt(parts[4] ?? "", 10);
    if (
      !isWindowsNetstatListeningRow(foreignAddress, state) ||
      !Number.isInteger(pid) ||
      pid <= 0
    ) {
      continue;
    }
    if (pids !== undefined && !pids.has(pid)) continue;
    const port = listenerPort(localAddress);
    if (port !== null) ports.add(port);
  }
  return [...ports].sort((a, b) => a - b);
}

/**
 * Runs `netstat.exe -ano` on Windows (omitting `-p TCP`, which excludes TCPv6
 * `[::1]` / `[::]` listeners on Windows), hiding any console window.
 */
export function readWindowsListeningSockets(): Promise<string | null> {
  if (process.platform !== "win32") return Promise.resolve("");
  return new Promise((resolve) => {
    execFile(
      resolveWindowsSystemExecutable("netstat.exe"),
      ["-ano"],
      { encoding: "utf8", timeout: LSOF_TIMEOUT_MS, maxBuffer: 4_000_000, windowsHide: true },
      (error, stdout) => {
        if (error !== null) {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * Best-effort PID -> executable name map on Windows via `tasklist /FO CSV /NH`,
 * so discovered local servers still display a process name when a page has no
 * `<title>`.
 */
export function parseWindowsTasklistCsv(output: string): Map<number, string> {
  const names = new Map<number, string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const match = /^"([^"]+)","(\d+)"/.exec(rawLine.trim());
    if (!match) continue;
    const image = match[1]!.replace(/\.exe$/i, "");
    const pid = Number.parseInt(match[2]!, 10);
    if (Number.isInteger(pid) && pid > 0) {
      names.set(pid, image);
    }
  }
  return names;
}

function parseWindowsDotNetProcessList(output: string): Map<number, string> {
  const names = new Map<number, string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const sep = rawLine.indexOf("\t");
    if (sep <= 0) continue;
    const pid = Number.parseInt(rawLine.slice(0, sep), 10);
    const name = rawLine.slice(sep + 1).trim();
    if (Number.isInteger(pid) && pid > 0 && name.length > 0) {
      names.set(pid, name);
    }
  }
  return names;
}

async function readWindowsProcessNames(): Promise<Map<number, string>> {
  if (process.platform !== "win32") return new Map();
  // Use the shared idle-exiting PowerShell worker (~40 ms vs ~360 ms for tasklist.exe).
  const fastOutput = await runWindowsPowerShellQuery(
    '[System.Diagnostics.Process]::GetProcesses() | ForEach-Object { $_.Id.ToString() + "`t" + $_.ProcessName }',
    LSOF_TIMEOUT_MS,
  );
  if (fastOutput !== null) {
    return parseWindowsDotNetProcessList(fastOutput);
  }
  return new Promise((resolve) => {
    execFile(
      resolveWindowsSystemExecutable("tasklist.exe"),
      ["/FO", "CSV", "/NH"],
      { encoding: "utf8", timeout: LSOF_TIMEOUT_MS, maxBuffer: 4_000_000, windowsHide: true },
      (error, stdout) => {
        if (error !== null) {
          resolve(new Map());
          return;
        }
        resolve(parseWindowsTasklistCsv(stdout));
      },
    );
  });
}

/** Cross-platform loopback listener discovery for local HTTP server probing. */
export async function readListeningPorts(): Promise<ListeningPort[] | null> {
  if (process.platform === "win32") {
    const [output, names] = await Promise.all([
      readWindowsListeningSockets(),
      readWindowsProcessNames(),
    ]);
    return output === null ? null : parseWindowsNetstatPorts(output, names);
  }
  const output = await readListeningSockets();
  return output === null ? null : parseListeningPorts(output);
}

/**
 * Runs `lsof -iTCP -sTCP:LISTEN -P -n -F pcn`, for every process or only
 * `pids`, and hands back what it printed. Null when lsof is missing or ran out
 * of time; empty on Windows, which has no lsof.
 */
export function readListeningSockets(options?: {
  readonly pids?: ReadonlyArray<number>;
}): Promise<string | null> {
  if (process.platform === "win32") return Promise.resolve("");
  const pids = options?.pids;
  if (pids !== undefined && pids.length === 0) return Promise.resolve("");
  const args = [
    ...(pids === undefined ? [] : ["-a", "-p", pids.join(",")]),
    "-iTCP",
    "-sTCP:LISTEN",
    "-P",
    "-n",
    "-F",
    "pcn",
  ];
  return new Promise((resolve) => {
    execFile(
      "lsof",
      args,
      { encoding: "utf8", timeout: LSOF_TIMEOUT_MS, maxBuffer: 4_000_000 },
      (error, stdout) => {
        // lsof exits 1 when some descriptors are unreadable, or some of the
        // given pids hold no listener, while still printing the ones it found,
        // so its output stands then. Not when it never ran or was cut off:
        // half a list read as a whole one would leave listeners out.
        const exitedWithCode = typeof (error as { code?: unknown } | null)?.code === "number";
        if (error !== null && (!exitedWithCode || error.killed === true)) {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );
  });
}
