import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isProcessAlive, signalProcessSilently } from "@threadlines/shared/processTree";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { type ScriptWatcher, startScriptWatcher, watcherExecutable } from "./watcherClient.ts";
import type { ScriptReport } from "./watcherProtocol.ts";

const isWindows = process.platform === "win32";
const watcherEntry = fileURLToPath(new URL("./scriptWatcher.ts", import.meta.url));
const ownerEntry = fileURLToPath(new URL("./testing/scriptOwner.ts", import.meta.url));
const TEST_TIMEOUT = 60_000;
const WAIT = { timeout: 25_000, interval: 25 };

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

function startWatcher(executable = process.execPath): {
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
    env: process.env,
    onReport: (report) => reports.push(report),
    onLost: (reason) => lost.push(reason),
  });
  watchers.push(watcher);
  return { watcher, reports, lost };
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
    TEST_TIMEOUT,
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
    TEST_TIMEOUT,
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
    TEST_TIMEOUT,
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
    TEST_TIMEOUT,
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
    TEST_TIMEOUT,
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
    TEST_TIMEOUT,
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
    TEST_TIMEOUT,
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
    TEST_TIMEOUT,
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
