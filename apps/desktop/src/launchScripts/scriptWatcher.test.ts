import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isProcessAlive, signalProcessSilently } from "@threadlines/shared/processTree";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { toJsonLine } from "./jsonLine.ts";
import { TEST_TIMEOUT_MS, WAIT_MS } from "./testing/limits.ts";
import { type ScriptWatcher, startScriptWatcher, watcherExecutable } from "./watcherClient.ts";
import type { ScriptReport } from "./watcherProtocol.ts";

const isWindows = process.platform === "win32";
const watcherEntry = fileURLToPath(new URL("./scriptWatcher.ts", import.meta.url));
const ownerEntry = fileURLToPath(new URL("./testing/scriptOwner.ts", import.meta.url));
const WAIT = { timeout: WAIT_MS, interval: 25 };

/**
 * A user's program that needs its port to itself. It writes its process id
 * once it has the port, or "busy" when an earlier run still holds it. With
 * "stubborn" it ignores being asked to stop. A "supervisor" has another copy
 * do the work, in a process group of its own, and waits for it.
 */
const PROGRAM = `
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createServer } from "node:net";
const [, program, log, port, manner] = process.argv;
if (manner === "stubborn") process.on("SIGTERM", () => {});
if (manner === "supervisor") {
  spawn(process.execPath, [program, log, port], { detached: true, stdio: "ignore" });
} else createServer()
  .once("error", () => {
    appendFileSync(log, "busy\\n");
    process.exit(1);
  })
  .listen(Number(port), "127.0.0.1", () => appendFileSync(log, process.pid + "\\n"));
`;

/**
 * Loaded into a watcher, it has every attempt to stop a script fail while the
 * file "stuck" exists. While the file "hold" also exists, Windows `taskkill`
 * waits until the test removes "hold" so a queued edit arrives deterministically
 * during the in-flight stop. It leaves the file "tried" behind.
 */
const STUCK = `
import childProcess from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const failsToStop = () => {
  if (!existsSync("stuck")) return false;
  writeFileSync("tried", "");
  return true;
};
const { kill } = process;
process.kill = (pid, signal) => (signal !== 0 && failsToStop()) || kill.call(process, pid, signal);
const { execFile } = childProcess;
childProcess.execFile = (file, args, options, done) => {
  if (!(file.endsWith("taskkill.exe") && failsToStop())) return execFile(file, args, options, done);
  const finish = () => done(new Error("taskkill failed"), "");
  if (!existsSync("hold")) return setTimeout(finish, 20);
  const deadline = Date.now() + 10_000;
  const poll = () => (!existsSync("hold") || Date.now() >= deadline ? finish() : setTimeout(poll, 20));
  poll();
};
syncBuiltinESMExports();
`;

let folder: string;
let listFile: string;
let logFile: string;
let port: number;
let owners: ChildProcess[];
let watchers: ScriptWatcher[];

/** What the program wrote so far: one entry per run. */
const runs = () =>
  fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean) : [];

async function waitForRuns(count: number): Promise<number[]> {
  await vi.waitFor(() => expect(runs()).toHaveLength(count), WAIT);
  return runs().map(Number);
}

const waitUntilGone = (pid: number) =>
  vi.waitFor(() => expect(isProcessAlive(pid)).toBe(false), WAIT);

const programCommand = (manner = "") =>
  [process.execPath, path.join(folder, "program.mjs"), logFile, String(port), manner]
    .map((word) => `"${word}"`)
    .join(" ");

/** Has the shell end while the program goes on. */
const programLeftBehind = (manner = "") =>
  isWindows ? `start "" /b ${programCommand(manner)}` : `${programCommand(manner)} & exit 0`;

/** Starts a process that holds a watcher as the app does, so that a test can end it. */
function openApp(command: string): ChildProcess {
  const owner = spawn(process.execPath, [ownerEntry, listFile, command], { stdio: "ignore" });
  owners.push(owner);
  return owner;
}

function startWatcher(
  executable = process.execPath,
  env = process.env,
): {
  readonly watcher: ScriptWatcher;
  readonly reports: ScriptReport[];
  readonly lost: string[];
} {
  const reports: ScriptReport[] = [];
  const lost: string[] = [];
  const watcher = startScriptWatcher({
    executable,
    entryPath: watcherEntry,
    listFile,
    cwd: folder,
    env,
    onReport: (report) => reports.push(report),
    onLost: (reason) => lost.push(reason),
  });
  watchers.push(watcher);
  return { watcher, reports, lost };
}

/** Has a watcher run a script that it can't stop for now. */
async function startStuckScript() {
  fs.writeFileSync(path.join(folder, "stuck.mjs"), STUCK);
  fs.writeFileSync(path.join(folder, "stuck"), "");
  const env = { ...process.env, NODE_OPTIONS: "--import=./stuck.mjs" };
  const { watcher, reports } = startWatcher(process.execPath, env);
  watcher.send([{ id: "old", command: programCommand() }]);
  await waitForRuns(1);
  return { watcher, reports };
}

beforeEach(async () => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "threadlines-launch-scripts-"));
  listFile = path.join(folder, "launch-scripts.json");
  logFile = path.join(folder, "runs.log");
  fs.writeFileSync(path.join(folder, "program.mjs"), PROGRAM);
  port = await new Promise<number>((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port: free } = server.address() as net.AddressInfo;
      server.close(() => resolve(free));
    });
  });
  owners = [];
  watchers = [];
});

afterEach(async () => {
  for (const owner of owners) owner.kill("SIGKILL");
  fs.rmSync(path.join(folder, "hold"), { force: true });
  fs.rmSync(path.join(folder, "stuck"), { force: true });
  await Promise.all(watchers.map((watcher) => watcher.stop()));
  for (const pid of runs().map(Number).filter(Number.isInteger)) {
    signalProcessSilently(pid, "SIGKILL");
  }
  fs.rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

describe("the script watcher", () => {
  it.each([
    { left: "its own program", command: () => programCommand() },
    { left: "a program its shell left behind", command: () => programLeftBehind() },
    { left: "what such a program started", command: () => programLeftBehind("supervisor") },
  ])(
    "stops $left when the app is killed",
    async ({ command }) => {
      const app = openApp(command());
      const [pid] = await waitForRuns(1);

      app.kill("SIGKILL");

      await waitUntilGone(pid!);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "stops every script when the app dies partway through sending the list",
    async () => {
      const watcher = spawn(process.execPath, [watcherEntry, listFile], {
        cwd: folder,
        stdio: ["pipe", "ignore", "ignore"],
      });
      owners.push(watcher);
      const list = toJsonLine([{ id: "script", command: programCommand() }]);
      watcher.stdin.write(list);
      const [pid] = await waitForRuns(1);

      watcher.stdin.end(list.slice(0, 20));

      await waitUntilGone(pid!);
      // On Windows its scripts end with it, however it ends.
      await vi.waitFor(() => expect(watcher.exitCode).toBe(0), WAIT);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "starts a script only once its run from before a crash has ended",
    async () => {
      const crashed = openApp(programCommand("stubborn"));
      const [before] = await waitForRuns(1);
      crashed.kill("SIGKILL");

      openApp(programCommand());

      const [, after] = await waitForRuns(2);
      expect(after).not.toBeNaN();
      expect(isProcessAlive(before!)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "ends an edited script before it starts the new command",
    async () => {
      const { watcher } = startWatcher();
      watcher.send([{ id: "old", command: programCommand("stubborn") }]);
      await waitForRuns(1);

      watcher.send([{ id: "new", command: programCommand() }]);

      const [, edited] = await waitForRuns(2);
      expect(edited).not.toBeNaN();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "says so instead of starting an edited script when the old one can't be stopped",
    async () => {
      const { watcher, reports } = await startStuckScript();
      const hold = path.join(folder, "hold");
      fs.writeFileSync(hold, "");
      watcher.send([{ id: "mistyped", command: "echo mistyped" }]);
      const tried = path.join(folder, "tried");
      await vi.waitFor(() => expect(fs.existsSync(tried)).toBe(true), WAIT);

      watcher.send([{ id: "new", command: programCommand() }]);
      fs.rmSync(hold, { force: true });

      await vi.waitFor(() => expect(reports.at(-1)?.id).toBe("new"), WAIT);
      expect(reports.slice(1)).toEqual([
        {
          id: "new",
          state: "failed",
          exitCode: null,
          output: expect.stringContaining(`Still running: ${programCommand()}`),
        },
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "starts an edited script on a later save, once the old one can be stopped",
    async () => {
      const { watcher, reports } = await startStuckScript();
      watcher.send([{ id: "new", command: programCommand() }]);
      await vi.waitFor(() => expect(reports.at(-1)?.id).toBe("new"), WAIT);
      fs.rmSync(path.join(folder, "stuck"));

      watcher.send([{ id: "newer", command: programCommand() }]);

      const [, edited] = await waitForRuns(2);
      expect(edited).not.toBeNaN();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "never starts a command that was replaced while an earlier one still stops",
    async () => {
      const { watcher, reports } = startWatcher();
      watcher.send([{ id: "old", command: programCommand("stubborn") }]);
      await waitForRuns(1);
      watcher.send([{ id: "mistyped", command: "echo mistyped" }]);

      watcher.send([{ id: "new", command: programCommand() }]);

      await waitForRuns(2);
      expect(reports.map(({ id }) => id)).not.toContain("mistyped");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "has ended every script once it is told to stop",
    async () => {
      const { watcher, lost } = startWatcher();
      watcher.send([{ id: "script", command: programCommand() }]);
      const [pid] = await waitForRuns(1);

      await watcher.stop();

      expect(isProcessAlive(pid!)).toBe(false);
      expect(lost).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "tells how a script ended",
    async () => {
      const { watcher, reports } = startWatcher();

      watcher.send([
        { id: "done", command: "echo ready" },
        { id: "typo", command: "no-such-program-here" },
        // Node's readline would end a line at this character.
        { id: "separator", command: "echo \u2028" },
      ]);

      await vi.waitFor(
        () => expect(reports.filter(({ state }) => state !== "running")).toHaveLength(3),
        WAIT,
      );
      expect(reports).toContainEqual({
        id: "done",
        state: "finished",
        exitCode: 0,
        output: "ready",
      });
      expect(reports).toContainEqual({
        id: "typo",
        state: "failed",
        exitCode: isWindows ? 1 : 127,
        output: expect.stringContaining("no-such-program-here"),
      });
      expect(reports).toContainEqual(
        expect.objectContaining({ id: "separator", state: "finished" }),
      );
    },
    TEST_TIMEOUT_MS,
  );

  // Windows ends them by itself, as it does the program left behind above.
  it.skipIf(isWindows).each([
    { left: "a script", command: () => programCommand() },
    { left: "a program its shell left behind", command: () => programLeftBehind() },
  ])(
    "has $left ended by the app when it dies, and can be started again",
    async ({ command }) => {
      const first = startWatcher();
      first.watcher.send([{ id: "script", command: command() }]);
      const [pid] = await waitForRuns(1);

      // A script's shell is the watcher's own child, so it can name its parent.
      first.watcher.send([
        { id: "script", command: command() },
        { id: "killer", command: "sleep 1; kill -9 $PPID" },
      ]);

      await vi.waitFor(() => expect(first.lost).toHaveLength(1), WAIT);
      expect(isProcessAlive(pid!)).toBe(false);
      startWatcher().watcher.send([{ id: "script", command: programCommand() }]);
      const [, again] = await waitForRuns(2);
      expect(again).not.toBeNaN();
    },
    TEST_TIMEOUT_MS,
  );
});

describe("an AppImage", () => {
  it.skipIf(isWindows)(
    "runs scripts when its launcher adds --no-sandbox",
    async () => {
      // As the launcher does where the system allows no sandbox: in front, unless it is there.
      const appRun = path.join(folder, "Threadlines.AppImage");
      const launcher = `#!/usr/bin/env bash
for arg in "$@"; do [ "$arg" = --no-sandbox ] && exec "${process.execPath}" "$@"; done
exec "${process.execPath}" --no-sandbox "$@"
`;
      fs.writeFileSync(appRun, launcher, { mode: 0o755 });
      const { watcher, reports, lost } = startWatcher(appRun);

      watcher.send([{ id: "script", command: "echo ready" }]);

      await vi.waitFor(() => expect(reports.length + lost.length * 2).toBeGreaterThan(1), WAIT);
      expect(lost).toEqual([]);
      expect(reports).toContainEqual(expect.objectContaining({ id: "script", state: "finished" }));
    },
    TEST_TIMEOUT_MS,
  );
});

describe("a watcher that ends by itself", () => {
  it("says why its program couldn't be started", async () => {
    const { lost } = startWatcher(path.join(folder, "no-such-program"));

    await vi.waitFor(() => expect(lost).toEqual([expect.stringContaining("ENOENT")]), WAIT);
  });

  // Nothing on Windows asks a program without a window to end.
  it.skipIf(isWindows)(
    "blames no script for being stopped with it",
    async () => {
      const { watcher, reports, lost } = startWatcher();
      const script = { id: "script", command: programCommand() };
      watcher.send([script]);
      await waitForRuns(1);

      watcher.send([script, { id: "killer", command: "kill $PPID" }]);

      await vi.waitFor(() => expect(lost).toHaveLength(1), WAIT);
      expect(reports.filter(({ id }) => id === "script").map(({ state }) => state)).not.toContain(
        "failed",
      );
    },
    TEST_TIMEOUT_MS,
  );
});

describe("watcherExecutable", () => {
  const appImage = { APPIMAGE: "/home/me/Threadlines.AppImage", APPDIR: "/tmp/.mount_Thread1" };

  it.each([
    {
      app: "an AppImage: its package file, which outlives the app's mount",
      env: appImage,
      execPath: "/tmp/.mount_Thread1/threadlines",
      expected: "/home/me/Threadlines.AppImage",
    },
    {
      app: "an installed app opened from another AppImage: itself",
      env: appImage,
      execPath: "/opt/Threadlines/threadlines",
      expected: "/opt/Threadlines/threadlines",
    },
    {
      app: "any other app: itself",
      env: {},
      execPath: "C:\\Threadlines\\Threadlines.exe",
      expected: "C:\\Threadlines\\Threadlines.exe",
    },
  ])("runs $app", ({ env, execPath, expected }) => {
    expect(watcherExecutable(env, execPath)).toBe(expected);
  });
});
