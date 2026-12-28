// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off
import { spawn, type ChildProcess } from "node:child_process";
import { afterAll, describe, expect, it } from "vite-plus/test";

import {
  descendantsFromSnapshot,
  isProcessAlive,
  listDescendantProcessIds,
  listDescendantProcessIdsAsync,
  listProcessTreesAsync,
  listTerminalProcessIds,
  signalProcessSilently,
  terminalProcessIdsFromTable,
} from "./processTree.ts";
import {
  parseWindowsProcessSnapshotTable,
  readWindowsProcessNameFast,
  runWindowsPowerShellQuery,
  teardownWindowsPowerShellWorker,
} from "./windowsPowerShellWorker.ts";

const spawned: ChildProcess[] = [];

function spawnTree(): ChildProcess {
  // Outer bash → inner bash → sleep: two levels deep, so a passing test
  // proves the walk is transitive, not just direct children.
  const child = spawn("bash", ["-c", 'bash -c "sleep 30 & wait" & wait'], {
    stdio: "ignore",
  });
  spawned.push(child);
  return child;
}

async function waitForDescendants(pid: number, count: number): Promise<number[]> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const descendants = listDescendantProcessIds(pid);
    if (descendants.length >= count || Date.now() > deadline) {
      return descendants;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

afterAll(() => {
  for (const child of spawned) {
    if (child.pid === undefined) continue;
    for (const pid of listDescendantProcessIds(child.pid)) {
      signalProcessSilently(pid, "SIGKILL");
    }
    signalProcessSilently(child.pid, "SIGKILL");
  }
});

describe.skipIf(process.platform === "win32")("listDescendantProcessIds", () => {
  it("finds descendants transitively", async () => {
    const root = spawnTree();
    expect(root.pid).toBeDefined();
    if (root.pid === undefined) return;

    const descendants = await waitForDescendants(root.pid, 2);
    expect(descendants.length).toBeGreaterThanOrEqual(2);
    for (const pid of descendants) {
      expect(isProcessAlive(pid)).toBe(true);
    }
  });

  it("returns an empty list for a process without children", () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    spawned.push(child);
    expect(child.pid).toBeDefined();
    if (child.pid === undefined) return;

    expect(listDescendantProcessIds(child.pid)).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("signalProcessSilently", () => {
  it("terminates processes and tolerates already-exited pids", async () => {
    const root = spawnTree();
    expect(root.pid).toBeDefined();
    if (root.pid === undefined) return;
    const rootPid = root.pid;

    const descendants = await waitForDescendants(rootPid, 2);
    const exited = new Promise((resolve) => root.once("exit", resolve));
    for (const pid of descendants) {
      signalProcessSilently(pid, "SIGTERM");
    }
    signalProcessSilently(rootPid, "SIGTERM");
    await exited;

    expect(isProcessAlive(rootPid)).toBe(false);
    // Signaling the now-dead tree again must not throw.
    signalProcessSilently(rootPid, "SIGTERM");
  });
});

describe("terminalProcessIdsFromTable", () => {
  const table = [
    "  100     1 ttys004",
    "  101   100 ttys004", // the shell's child
    "  102   101 ??", // a grandchild that dropped the terminal
    "  103     1 ttys004", // a job left behind, reparented to pid 1
    "  104     1 ttys005", // another tab
    "  105     1 ??",
    "",
  ].join("\n");

  it("finds the shell's descendants and everything else on its terminal", () => {
    expect(terminalProcessIdsFromTable(table, 100)?.toSorted()).toEqual([101, 102, 103]);
  });

  it("finds nothing else for a shell alone on its terminal", () => {
    expect(terminalProcessIdsFromTable(table, 104)).toEqual([]);
  });

  it("matches no terminal for a process without one", () => {
    expect(terminalProcessIdsFromTable(table, 105)).toEqual([]);
  });

  it("can't tell for a shell that isn't in the table", () => {
    expect(terminalProcessIdsFromTable(table, 999)).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("listTerminalProcessIds", () => {
  it("lists a live process's descendants", async () => {
    const root = spawnTree();
    expect(root.pid).toBeDefined();
    if (root.pid === undefined) return;
    const descendants = await waitForDescendants(root.pid, 2);
    expect(listTerminalProcessIds(root.pid)).toEqual(expect.arrayContaining(descendants));
  });
});

describe("Windows process snapshot parsing and cycle-safe tree walking", () => {
  it("parses Toolhelp32 tab-separated rows and tolerates self-parenting/cycles", () => {
    const rows = parseWindowsProcessSnapshotTable(
      [
        "0\t0\t[System Process]",
        "4\t0\tSystem",
        "100\t4\tnode.exe",
        "200\t100\tcmd.exe",
        "300\t200\tvite.exe",
        "400\t500\tcycle-a.exe",
        "500\t400\tcycle-b.exe",
        "bad-line",
      ].join("\r\n"),
    );
    expect(rows).toHaveLength(7);
    expect(rows[2]).toEqual({ pid: 100, ppid: 4, exe: "node.exe" });
    expect(descendantsFromSnapshot(rows, 100)).toEqual([200, 300]);
    expect(descendantsFromSnapshot(rows, 400)).toEqual([500]);
  });
});

describe.runIf(process.platform === "win32")("Windows async process tree queries", () => {
  // The first query starts PowerShell and compiles the Toolhelp32 helper, which
  // has taken over 10 seconds on a busy CI runner. This test is about the
  // answers, not the speed, so it waits longer than the app does.
  const WAIT_MS = 30_000;

  it("finds transitive child and grandchild PIDs on Windows", async () => {
    const childScript = [
      'const { spawn } = require("node:child_process");',
      'const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });',
      'process.stdout.write(String(gc.pid) + "\\n");',
      "setInterval(() => {}, 1000);",
    ].join(" ");
    const parent = spawn(process.execPath, ["-e", childScript], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const parentPid = parent.pid!;
    let grandchildPid: number | undefined;
    try {
      grandchildPid = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("timed out waiting for grandchild")),
          WAIT_MS,
        );
        parent.stdout!.once("data", (chunk: Buffer) => {
          clearTimeout(timer);
          resolve(Number(chunk.toString("utf8").trim()));
        });
      });

      const descendants = await listDescendantProcessIdsAsync(parentPid, WAIT_MS);
      expect(descendants).toContain(grandchildPid);

      const tree = await listProcessTreesAsync([parentPid], WAIT_MS);
      expect(tree).toContain(parentPid);
      expect(tree).toContain(grandchildPid);

      // Verify Toolhelp32 P/Invoke compiled cleanly (not silently falling back to WMI).
      const procName = await readWindowsProcessNameFast(process.pid, WAIT_MS);
      expect(procName?.toLowerCase()).toBe("node.exe");
      const directToolhelp = await runWindowsPowerShellQuery(
        `[TlProcSnap]::ReadName(${process.pid})`,
        WAIT_MS,
      );
      expect(directToolhelp?.trim().toLowerCase()).toBe("node.exe");
    } finally {
      if (grandchildPid !== undefined) signalProcessSilently(grandchildPid, "SIGKILL");
      signalProcessSilently(parentPid, "SIGKILL");
      teardownWindowsPowerShellWorker();
    }
    // Eight waits: a query that can't compile the helper in time waits again
    // for its fallback.
  }, 240_000);
});
