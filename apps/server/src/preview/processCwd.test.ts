import { describe, expect, it } from "vite-plus/test";

import { findWindowsDeviceToolProcessIdsFromJson } from "./deviceToolPorts.ts";
import {
  isOwnGitStat,
  parseLsofCwds,
  parseLsofOwnGit,
  parseWindowsPrograms,
  rankLocalServers,
} from "./processCwd.ts";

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
