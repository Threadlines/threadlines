// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
/**
 * The process that runs the desktop app's launch scripts. The app can't clean
 * up after its own crash, so this runs beside it, in Node mode, and holds a
 * pipe from it. The pipe closes however the app ends, and then this stops
 * every script and exits.
 *
 * Runs as `scriptWatcher <file that holds the list>`, in the folder the
 * scripts should run in.
 */
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { userCommandEnvironment } from "@threadlines/shared/commandEnvironment";

import { toJsonLine } from "./jsonLine.ts";
import { type RunningScript, startScript } from "./scriptProcess.ts";
// Types only: the watcher loads nothing but Node's own modules, so it starts fast.
import type { ScriptReport, WantedScripts } from "./watcherProtocol.ts";
import { endProgramsWithThisProcess } from "./windowsJob.ts";

/** Longer than an earlier watcher can need to stop its scripts. */
const EARLIER_WATCHER_LIMIT_MS = 15_000;

const listFile = process.argv[2] ?? "";
const scripts = new Map<string, RunningScript>();
/** Holds the name that only one watcher per list can have. */
let nameHolder: Server | null = null;
/** The newest list, which can arrive while an older one is still being applied. */
let latest: WantedScripts = [];
let appGone = false;

const report = (value: ScriptReport) => process.stdout.write(toJsonLine(value));

const reportFailure = (id: string, error: unknown) =>
  report({
    id,
    state: "failed",
    exitCode: null,
    output: error instanceof Error ? error.message : String(error),
  });

function takeName(address: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", reject);
    server.listen(address, () => resolve(server));
  });
}

function isAnswered(address: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(address, () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/** Waits for an earlier watcher to finish, so that no script runs twice after a crash. */
async function waitForName(): Promise<Server> {
  const name = `threadlines-scripts-${createHash("sha256").update(listFile).digest("hex").slice(0, 16)}`;
  const isWindows = process.platform === "win32";
  const address = isWindows ? `\\\\.\\pipe\\${name}` : join(tmpdir(), `${name}.sock`);
  const deadline = Date.now() + EARLIER_WATCHER_LIMIT_MS;
  for (;;) {
    try {
      return await takeName(address);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    }
    if (Date.now() > deadline) {
      throw new Error(
        "Scripts from the last time Threadlines was open are still stopping. Save this one to try again.",
      );
    }
    // A watcher that was killed leaves its socket file, and nobody answers it.
    if (!isWindows && !(await isAnswered(address))) rmSync(address, { force: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function start(id: string, command: string): void {
  try {
    const script = startScript({
      command,
      cwd: process.cwd(),
      env: userCommandEnvironment(process.env),
      onEnd: ({ exitCode, output }) => {
        // Being stopped is no news about a script.
        if (appGone) return;
        report({ id, state: exitCode === 0 ? "finished" : "failed", exitCode, output });
      },
      onGone: () => report({ id, state: "gone" }),
    });
    scripts.set(id, script);
    if (script.pid !== undefined) report({ id, state: "running", pid: script.pid });
  } catch (error) {
    reportFailure(id, error);
  }
}

/** A newer list comes next, or leaving does, and either one stops what this list drops. */
const isOutdated = (wanted: WantedScripts) => appGone || wanted !== latest;

async function apply(wanted: WantedScripts): Promise<void> {
  if (isOutdated(wanted)) return;
  const ids = new Set(wanted.map(({ id }) => id));
  const dropped = [...scripts].filter(([id]) => !ids.has(id));
  const stillRunning: string[] = [];
  // First, so that an edited command finds its port or file free.
  await Promise.all(
    dropped.map(async ([id, script]) => {
      if (await script.stop()) scripts.delete(id);
      else stillRunning.push(script.command);
    }),
  );

  if (isOutdated(wanted)) return;
  const added = wanted.filter(({ id }) => !scripts.has(id));
  // Any of them can be the edited command, which must not run twice. The next list tries again.
  if (stillRunning.length > 0) {
    for (const { id } of added) {
      reportFailure(
        id,
        `This script wasn't started, because one you changed or removed is still running and couldn't be stopped. Save this one to try again.\n\nStill running: ${stillRunning.join("\n")}`,
      );
    }
    return;
  }
  try {
    nameHolder ??= await waitForName();
  } catch (error) {
    for (const { id } of added) reportFailure(id, error);
    return;
  }
  if (isOutdated(wanted)) return;
  for (const { id, command } of added) start(id, command);
}

async function leave(): Promise<never> {
  await Promise.all([...scripts.values()].map((script) => script.stop()));
  // This removes the socket file. On Windows the name goes with this process, as its job does.
  if (process.platform !== "win32") await new Promise((resolve) => nameHolder?.close(resolve));
  process.exit(0);
}

let work = endProgramsWithThisProcess();

function noticeAppGone(): void {
  if (appGone) return;
  appGone = true;
  // No script starts before the name is held, so there is nothing to wait for.
  if (nameHolder === null) process.exit(0);
  work = work.then(leave, leave);
}

// Once the app is gone its ends of both pipes fail, which must not end this first.
process.stdin.on("error", () => {});
process.stdout.on("error", () => {});
createInterface({ input: process.stdin })
  .on("line", (line) => {
    let wanted: WantedScripts;
    try {
      wanted = JSON.parse(line) as WantedScripts;
    } catch {
      // The app died partway through sending it, so "close" comes next.
      return;
    }
    latest = wanted;
    work = work.then(() => apply(wanted));
  })
  .once("close", noticeAppGone);
process.stdin.once("close", noticeAppGone);
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, noticeAppGone);
