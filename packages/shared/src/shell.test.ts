import { describe, expect, it } from "vite-plus/test";
import { constants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  mergePathValues,
  refreshWindowsPath,
  resolveCommandOutsideWorkingFolder,
  resolveCommandPath,
} from "./shell.ts";

describe("mergePathValues", () => {
  it("dedupes case-insensitively on Windows while preserving preferred order", () => {
    expect(
      mergePathValues(
        'C:\\Users\\testuser\\AppData\\Roaming\\npm;"C:\\Program Files\\nodejs"',
        "c:\\users\\testuser\\appdata\\roaming\\npm;C:\\Windows\\System32",
        "win32",
      ),
    ).toBe(
      'C:\\Users\\testuser\\AppData\\Roaming\\npm;"C:\\Program Files\\nodejs";C:\\Windows\\System32',
    );
  });

  it("dedupes case-sensitively on POSIX", () => {
    expect(mergePathValues("/usr/local/bin:/usr/bin", "/usr/bin:/USR/BIN", "linux")).toBe(
      "/usr/local/bin:/usr/bin:/USR/BIN",
    );
  });
});

describe("resolveCommandPath", () => {
  it("invalidates its positive cache immediately when an earlier PATH directory gets a new binary", () => {
    if (process.platform === "win32") return;
    const firstDir = mkdtempSync(join(tmpdir(), "tl-path-first-"));
    const secondDir = mkdtempSync(join(tmpdir(), "tl-path-second-"));
    try {
      const cmd = `tl-cache-probe-${Date.now()}`;
      const secondBin = join(secondDir, cmd);
      writeFileSync(secondBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const env = { PATH: `${firstDir}:${secondDir}` };

      expect(resolveCommandPath(cmd, { env })).toBe(secondBin);

      // Install a higher-priority binary in the earlier PATH directory.
      const firstBin = join(firstDir, cmd);
      writeFileSync(firstBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      expect(resolveCommandPath(cmd, { env })).toBe(firstBin);
    } finally {
      rmSync(firstDir, { recursive: true, force: true });
      rmSync(secondDir, { recursive: true, force: true });
    }
  });

  it("passes over a Mac's own git until Apple's developer tools are installed", () => {
    const git = (path: string, installed: boolean, command = "git") =>
      resolveCommandPath(command, {
        platform: "darwin",
        env: { PATH: path },
        fileSystem: { isFile: () => true, canAccess: () => true },
        appleDeveloperToolsInstalled: () => installed,
      });
    expect(git("/usr/bin", true)).toBe("/usr/bin/git");
    expect(git("/usr/bin", false)).toBeNull();
    expect(git("/usr/bin", false, "/usr/bin/git")).toBeNull();
    expect(git("/usr/bin:/opt/homebrew/bin", false)).toBe("/opt/homebrew/bin/git");
    expect(git("/usr/bin", false, "ssh")).toBe("/usr/bin/ssh");
  });

  it("recognizes a launchable Windows App Execution Alias when stat is denied", () => {
    expect(
      resolveCommandPath("winget", {
        platform: "win32",
        env: { PATH: "C:\\Users\\testuser\\AppData\\Local\\Microsoft\\WindowsApps" },
        fileSystem: {
          isFile: () => {
            throw new Error("EACCES");
          },
          canAccess: (filePath, mode) => filePath.endsWith("winget.EXE") && mode === constants.F_OK,
        },
      }),
    ).toBe("C:\\Users\\testuser\\AppData\\Local\\Microsoft\\WindowsApps\\winget.EXE");
  });

  it("keeps a bare command away from PATH entries that mean the working folder", () => {
    const tools = mkdtempSync(join(tmpdir(), "tl-outside-cwd-"));
    try {
      writeFileSync(join(tools, "git.exe"), "");
      const outside = (path: string, command = "git") =>
        resolveCommandOutsideWorkingFolder(command, { PATH: path }, "win32");

      expect(outside(tools)).toBe("git");
      expect(outside(`.;${tools}`)).toBe(join(tools, "git.exe"));
      expect(outside(`"";${tools}`)).toBe(join(tools, "git.exe"));
      expect(outside(`.;${tools}`, "gh")).toBeNull();
      expect(resolveCommandOutsideWorkingFolder("gh", { PATH: "." }, "darwin")).toBe("gh");
    } finally {
      rmSync(tools, { recursive: true, force: true });
    }
  });

  it("skips Windows PATH entries that would resolve against the working folder", () => {
    const resolved = resolveCommandPath("git", {
      platform: "win32",
      env: { Path: '.;tools;C:relative;"C:\\Program Files\\Git\\cmd"', Pathext: ".EXE" },
      fileSystem: { isFile: () => true, canAccess: () => true },
    });

    expect(resolved).toBe("C:\\Program Files\\Git\\cmd\\git.exe");
  });
});

describe("refreshWindowsPath", () => {
  // Discovery refreshes PATH on every client connect; overlapping refreshes
  // share one PowerShell run.
  it("shares one PowerShell run between overlapping refreshes", async () => {
    const env = { PATH: "C:\\Configured", USERPROFILE: "C:\\Users\\testuser" };
    const pendingReads: Array<(value: Partial<Record<string, string>>) => void> = [];
    const readEnvironment = () =>
      new Promise<Partial<Record<string, string>>>((resolve) => {
        pendingReads.push(resolve);
      });
    const finishReads = (path: string) => {
      for (const finish of pendingReads.splice(0)) finish({ PATH: path });
    };

    const first = refreshWindowsPath({ env, platform: "win32", readEnvironment });
    const second = refreshWindowsPath({ env, platform: "win32", readEnvironment });
    expect(pendingReads).toHaveLength(1);
    finishReads("D:\\Installed");
    await Promise.all([first, second]);
    expect(env.PATH.split(";")).toContain("D:\\Installed");

    // A read that began before an installer finished may miss what it added.
    const running = refreshWindowsPath({ env, platform: "win32", readEnvironment });
    const afterInstall = refreshWindowsPath({
      env,
      platform: "win32",
      readEnvironment,
      afterInstall: true,
    });
    expect(pendingReads).toHaveLength(2);
    finishReads("E:\\JustInstalled");
    await Promise.all([running, afterInstall]);
    expect(env.PATH.split(";")).toContain("E:\\JustInstalled");
  });
});
