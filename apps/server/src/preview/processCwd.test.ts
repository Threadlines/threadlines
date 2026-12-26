// @effect-diagnostics nodeBuiltinImport:off - starts a real process to read
import { spawn } from "node:child_process";
import { once } from "node:events";

import { describe, expect, it } from "vite-plus/test";

import { findWindowsDeviceToolProcessIdsFromJson } from "./deviceToolPorts.ts";
import {
  hasEndedStat,
  isOwnGitStat,
  parseLsofCwds,
  parseLsofOwnGit,
  parseWindowsPrograms,
  rankLocalServers,
  readProcessCwdsStrict,
} from "./processCwd.ts";

/** False for a process of another user, whose folder is hidden from this one. */
function canSignal(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

describe("parseLsofCwds", () => {
  it("parses cwd entries per pid and ignores non-cwd descriptors", () => {
    const output = [
      "p101",
      "fcwd",
      "n/Users/dev/repo-worktree-a/apps/web",
      "f3",
      "n/tmp/should-ignore",
      "p202",
      "fcwd",
      "n/Users/dev/repo",
    ].join("\n");

    expect(parseLsofCwds(output)).toEqual(
      new Map([
        [101, "/Users/dev/repo-worktree-a/apps/web"],
        [202, "/Users/dev/repo"],
      ]),
    );
  });
});

describe.skipIf(process.platform === "win32")("readProcessCwdsStrict", () => {
  it("does not wait on a process that has ended but was never reaped", async () => {
    // The shell becomes a `sleep`, which never reaps the child it inherits.
    const parent = spawn("/bin/sh", ["-c", "sleep 0.2 & echo $!; exec sleep 60"], {
      cwd: "/",
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      const [printed] = await once(parent.stdout, "data");
      const ended = Number(String(printed).trim());
      await expect
        .poll(() => readProcessCwdsStrict([parent.pid!, ended]), { timeout: 10_000 })
        .toEqual({ complete: true, cwds: new Map([[parent.pid!, "/"]]) });
      // Still there to answer, so it was left out for having ended.
      expect(process.kill(ended, 0)).toBe(true);
    } finally {
      parent.kill("SIGKILL");
    }
  });

  it.skipIf(canSignal(1))("is incomplete for a running process it can't read", async () => {
    expect((await readProcessCwdsStrict([process.pid, 1])).complete).toBe(false);
  });
});

it("tells an ended Linux process from a running one", () => {
  const stat = (name: string, state: string, threads: number) =>
    `42 (${name}) ${state} 7 42 7 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 ${threads} 0 99 0 0\n`;
  expect(hasEndedStat(stat("git", "Z", 1))).toBe(true);
  expect(hasEndedStat(stat("git", "S", 1))).toBe(false);
  expect(hasEndedStat(stat("a) Z b", "S", 1))).toBe(false);
  // Its main thread is gone, but others still work.
  expect(hasEndedStat(stat("worker", "Z", 3))).toBe(false);
});

it("tells the server's own git from everyone else's", () => {
  const lsof = ["p11", "R7", "cgit", "fcwd", "n/repo", "p12", "R8", "cgit", "fcwd", "n/repo"];
  const agent = ["p13", "R7", "cclaude", "fcwd", "n/repo"];
  const output = [...lsof, ...agent].join("\n");
  expect(parseLsofOwnGit(output, 7)).toEqual(new Set([11]));
  expect(parseLsofCwds(output).size).toBe(3);

  expect(isOwnGitStat("11 (git) R 7 11 7 0", 7)).toBe(true);
  expect(isOwnGitStat("12 (git) R 8 12 8 0", 7)).toBe(false);
  expect(isOwnGitStat("13 (claude) S 7 13 7 0", 7)).toBe(false);
});

it("reads where Windows programs are, whatever language the folder is in", () => {
  const output = `4120|C%3A%5CUsers%5CJos%C3%A9%5Capp%20one%5Ctool.exe\r\nnot a program\r\n`;
  expect(parseWindowsPrograms(`${output}end\r\n`)).toEqual(
    new Map([[4120, "C:\\Users\\José\\app one\\tool.exe"]]),
  );
  // Cut short, so a program that is missing may still run.
  expect(parseWindowsPrograms(output)).toBeNull();
});

describe("rankLocalServers", () => {
  it("ranks current thread servers first, sibling worktrees second, and other servers last", () => {
    const servers = [
      { port: 3000, processName: "node", pid: 1, title: "Unrelated" },
      { port: 4000, processName: "vite", pid: 2, title: "Main Checkout" },
      { port: 5173, processName: "vite", pid: 3, title: "Current Worktree" },
      { port: 5174, processName: "node", pid: 4, title: "Terminal Child" },
    ];
    const cwds = new Map([
      [1, "/Users/dev/other-project"],
      [2, "/Users/dev/repo/apps/web"],
      [3, "/Users/dev/repo/.worktrees/feature-x/apps/web"],
    ]);

    const ranked = rankLocalServers(
      servers,
      {
        threadCwd: "/Users/dev/repo/.worktrees/feature-x",
        threadBranch: "feat/x",
        threadTerminalPids: new Set([4]),
        projectWorktrees: [
          { path: "/Users/dev/repo", branch: "main" },
          { path: "/Users/dev/repo/.worktrees/feature-x", branch: "feat/x" },
        ],
      },
      cwds,
    );

    expect(ranked.map((s) => ({ port: s.port, match: s.match, branch: s.branch }))).toEqual([
      { port: 5173, match: "thread", branch: "feat/x" },
      { port: 5174, match: "thread", branch: "feat/x" },
      { port: 4000, match: "worktree", branch: "main" },
      { port: 3000, match: "other", branch: undefined },
    ]);
  });
});

describe("findWindowsDeviceToolProcessIdsFromJson", () => {
  it("matches device tools with Windows paths and includes their descendants", () => {
    const json = JSON.stringify([
      {
        ProcessId: 100,
        ParentProcessId: 10,
        CommandLine:
          'node.exe "C:\\Program Files\\Threadlines\\expo-device-hub\\dist\\server\\cli.mjs"',
      },
      {
        ProcessId: 101,
        ParentProcessId: 100,
        CommandLine: "qemu-system-x86_64.exe -avd Pixel_8",
      },
      {
        ProcessId: 200,
        ParentProcessId: 10,
        CommandLine: "node.exe vite --port 5173",
      },
    ]);

    expect([...findWindowsDeviceToolProcessIdsFromJson(json)].sort((a, b) => a - b)).toEqual([
      100, 101,
    ]);
  });
});
