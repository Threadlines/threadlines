// @effect-diagnostics nodeBuiltinImport:off globalTimers:off
/** The app's side of the script watcher: starts it, talks to it, and stands in when it dies. */
import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { toJsonLine } from "./jsonLine.ts";
import { stopScript } from "./scriptProcess.ts";
import { type ScriptReport, ScriptReportSchema, type WantedScripts } from "./watcherProtocol.ts";

/** Longer than the watcher needs to stop scripts that ignore being asked. */
const STOP_LIMIT_MS = 8_000;
/** How long the watcher's last lines may trail its exit. */
const LAST_REPORT_MS = 200;

const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(ScriptReportSchema));

export interface ScriptWatcher {
  readonly send: (wanted: WantedScripts) => void;
  /** Stops every script, and resolves once they are gone. */
  readonly stop: () => Promise<void>;
}

/**
 * The program that runs the watcher in Node mode. An AppImage runs from a
 * mount that goes away with the app, and a watcher run from there dies before
 * it can stop anything. The package file gives the watcher its own mount.
 */
export function watcherExecutable(env: NodeJS.ProcessEnv, execPath: string): string {
  const { APPIMAGE: packageFile, APPDIR: mount } = env;
  // Both are inherited, so another app's AppImage can have set them.
  return packageFile && mount && execPath.startsWith(`${mount}/`) ? packageFile : execPath;
}

export interface ScriptWatcherEvents {
  readonly onReport: (report: Exclude<ScriptReport, { readonly state: "gone" }>) => void;
  /** The watcher ended by itself, and its scripts were stopped. */
  readonly onLost: (reason: string) => void;
}

export function startScriptWatcher(
  input: ScriptWatcherEvents & {
    readonly executable: string;
    readonly entryPath: string;
    readonly listFile: string;
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
  },
): ScriptWatcher {
  /** The shells of which something may still run. */
  const shellPids = new Map<string, number>();
  let stopping: Promise<void> | null = null;

  // Without the flag, some systems have an AppImage's launcher add it in front,
  // where Node refuses it. At the end it is only a word for the watcher.
  const args = [input.entryPath, input.listFile, "--no-sandbox"];
  const child: ChildProcess = spawn(input.executable, args, {
    cwd: input.cwd,
    env: { ...input.env, ELECTRON_RUN_AS_NODE: "1" },
    // Windows ends a process that isn't detached together with the app.
    detached: true,
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const gone = new Promise<void>((resolve) => {
    const finish = (reason: string) => {
      resolve();
      if (stopping === null) input.onLost(reason);
    };
    child.once("error", (error) => finish(error.message));
    child.once("exit", async (exitCode) => {
      // It exits with 0 only after it stopped every script it could.
      if (exitCode !== 0) {
        await new Promise((done) => setTimeout(done, LAST_REPORT_MS));
        // Windows ends what a dead one left (windowsJob.ts).
        if (process.platform !== "win32") {
          await Promise.all([...shellPids.values()].map(stopScript));
        }
      }
      finish("The process that runs these scripts ended. Save one to start them all again.");
    });
  });

  const readLine = (line: string) => {
    const report = Option.getOrNull(decodeReport(line));
    if (report === null) return;
    if (report.state === "gone") {
      shellPids.delete(report.id);
      return;
    }
    if (report.state === "running") shellPids.set(report.id, report.pid);
    input.onReport(report);
  };
  // It has no pipes when the app is out of file handles, which "error" above reports.
  if (child.stdout) createInterface({ input: child.stdout }).on("line", readLine);
  // It can die between two lines, which "exit" above deals with.
  child.stdin?.on("error", () => {});

  const stop = async () => {
    child.stdin?.end();
    // Ending it by force makes the exit above stop the scripts from here.
    const force = setTimeout(() => child.kill("SIGKILL"), STOP_LIMIT_MS);
    await gone;
    clearTimeout(force);
  };

  return {
    send: (wanted) => void child.stdin?.write(toJsonLine(wanted)),
    stop: () => (stopping ??= stop()),
  };
}
