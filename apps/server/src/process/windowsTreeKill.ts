// @effect-diagnostics nodeBuiltinImport:off
/**
 * Ends a command and everything it started, on Windows, without holding up
 * the server.
 *
 * Windows has no process groups to signal, so this takes a `taskkill` launch,
 * and Windows creates a process on the calling thread. On an overloaded
 * computer one launch held the server for 3 to 8 seconds. More commands passed
 * their time limits meanwhile, and each then needed a launch of its own.
 *
 * So a worker thread launches it, and the commands that come due during one
 * launch are ended together by the next.
 */
import { Worker } from "node:worker_threads";

import { resolveWindowsSystemExecutable } from "@threadlines/shared/shell";
import * as Effect from "effect/Effect";
import { ChildProcessSpawner } from "effect/process";

/** A launch this slow is logged. */
const SLOW_LAUNCH_MS = 1_000;
/** Far longer than the slowest launch seen, 8 seconds. */
const SILENCE_MS = 30_000;
/** How long an ended command may take to be reported as exited. */
const EXIT_REPORT_MS = 5_000;

export interface TreeKill {
  /** The process is gone. False when it couldn't be ended this way. */
  readonly gone: boolean;
  /** How long launching `taskkill` took, off the server's thread. */
  readonly launchMs: number;
}

/**
 * Ends the process and all its descendants. `stillRunning` is asked right
 * before the launch: once a process has exited, Windows may give its id to
 * another program. Never rejects.
 */
export type KillTree = (pid: number, stillRunning: () => boolean) => Promise<TreeKill>;

interface KillWorker {
  on(event: "message", listener: (reply: WorkerReply) => void): unknown;
  on(event: "error" | "exit", listener: () => void): unknown;
  postMessage(batch: { readonly id: number; readonly pids: ReadonlyArray<number> }): void;
  ref(): void;
  unref(): void;
  terminate(): unknown;
}

type WorkerReply =
  | { readonly type: "ready" }
  | { readonly type: "launched"; readonly id: number; readonly launchMs: number }
  /** `left`: the processes it was asked to end that still run. */
  | { readonly type: "done"; readonly id: number; readonly left: ReadonlyArray<number> };

const WORKER_SCRIPT = `
"use strict";
const { execFile } = require("node:child_process");
const { parentPort, workerData } = require("node:worker_threads");

const isRunning = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

parentPort.on("message", ({ id, pids }) => {
  const startedAt = performance.now();
  execFile(
    workerData.taskkill,
    [...pids.flatMap((pid) => ["/PID", String(pid)]), "/T", "/F"],
    { windowsHide: true, timeout: 10_000 },
    (error) => {
      // It fails as a whole when one process had already exited, so each is
      // checked. An ended process can take a moment to go.
      const deadline = Date.now() + 1_000;
      const report = () => {
        const left = error ? pids.filter(isRunning) : [];
        if (left.length > 0 && Date.now() < deadline) setTimeout(report, 50);
        else parentPort.postMessage({ type: "done", id, left });
      };
      report();
    },
  );
  parentPort.postMessage({ type: "launched", id, launchMs: performance.now() - startedAt });
});
parentPort.postMessage({ type: "ready" });
`;

const startWorker = (): KillWorker =>
  new Worker(WORKER_SCRIPT, {
    eval: true,
    workerData: { taskkill: resolveWindowsSystemExecutable("taskkill.exe") },
  });

interface Request {
  readonly pid: number;
  readonly stillRunning: () => boolean;
  readonly resolve: (result: TreeKill) => void;
}

/**
 * The worker starts with the first kill, and never keeps the server alive on
 * its own. One that owes an answer and says nothing for `silenceMs` is given up
 * on, so no command's cleanup waits forever.
 */
export function makeKillTree(
  createWorker: () => KillWorker = startWorker,
  silenceMs = SILENCE_MS,
): KillTree {
  let waiting: Request[] = [];
  const sent = new Map<number, { readonly requests: ReadonlyArray<Request>; launchMs: number }>();
  let worker: KillWorker | null = null;
  /** The worker is starting, or launching `taskkill`. */
  let busy = false;
  let lastId = 0;
  let silence: NodeJS.Timeout | undefined;

  /** Without a worker nothing here can end them: their callers do it another way. */
  const giveUp = () => {
    const requests = [...[...sent.values()].flatMap((batch) => batch.requests), ...waiting];
    clearTimeout(silence);
    worker = null;
    busy = false;
    sent.clear();
    waiting = [];
    for (const { resolve, stillRunning } of requests) {
      resolve({ gone: !stillRunning(), launchMs: 0 });
    }
  };

  const expectReply = () => {
    clearTimeout(silence);
    if (!busy && sent.size === 0) {
      worker?.unref();
      return;
    }
    silence = setTimeout(() => {
      void worker?.terminate();
      giveUp();
    }, silenceMs);
  };

  const start = (): KillWorker => {
    const started = createWorker();
    const onLost = () => {
      if (worker === started) giveUp();
    };
    started.on("error", onLost);
    started.on("exit", onLost);
    started.on("message", (reply: WorkerReply) => {
      if (worker !== started) return;
      if (reply.type === "done") {
        const batch = sent.get(reply.id);
        sent.delete(reply.id);
        for (const { pid, resolve } of batch?.requests ?? []) {
          resolve({ gone: !reply.left.includes(pid), launchMs: batch?.launchMs ?? 0 });
        }
      } else {
        const batch = reply.type === "launched" ? sent.get(reply.id) : undefined;
        if (batch && reply.type === "launched") batch.launchMs = reply.launchMs;
        busy = false;
        launchNext();
      }
      expectReply();
    });
    return started;
  };

  const launchNext = () => {
    if (busy) return;
    const due: Request[] = [];
    for (const request of waiting) {
      if (request.stillRunning()) due.push(request);
      else request.resolve({ gone: true, launchMs: 0 });
    }
    waiting = due;
    if (due.length === 0) return;
    busy = true;
    try {
      if (worker === null) {
        // They are sent once it is ready, and checked again then.
        worker = start();
      } else {
        worker.ref();
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker has no origin
        worker.postMessage({ id: ++lastId, pids: due.map((request) => request.pid) });
        sent.set(lastId, { requests: due, launchMs: 0 });
        waiting = [];
      }
    } catch {
      giveUp();
      return;
    }
    expectReply();
  };

  return (pid, stillRunning) =>
    new Promise((resolve) => {
      waiting.push({ pid, stillRunning, resolve });
      // Commands whose limits pass together share a launch.
      if (waiting.length === 1) setImmediate(launchNext);
    });
}

/** The server's one tree killer. Windows only. */
export const killWindowsTree: KillTree = makeKillTree();

/**
 * Has the spawner end a running command through {@link killWindowsTree},
 * before Effect's own cleanup would launch `taskkill` on the server's thread.
 * That cleanup still follows: it finds the command gone, or ends one this
 * couldn't.
 */
export const withWindowsTreeKill = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): ChildProcessSpawner.ChildProcessSpawner["Service"] =>
  ChildProcessSpawner.make((command) =>
    // A pipeline's handle names only its last program.
    command._tag === "PipedCommand"
      ? spawner.spawn(command)
      : Effect.gen(function* () {
          const handle = yield* spawner.spawn(command);
          let letGo = false;

          const endTree = Effect.gen(function* () {
            if (!(yield* handle.isRunning)) return;
            const { gone, launchMs } = yield* Effect.promise(() =>
              killWindowsTree(handle.pid, () => Effect.runSync(handle.isRunning)),
            );
            if (launchMs >= SLOW_LAUNCH_MS) {
              yield* Effect.logInfo("ending a command waited for a slow taskkill launch", {
                pid: handle.pid,
                launchMs: Math.round(launchMs),
              });
            }
            if (!gone) return;
            const deadline = Date.now() + EXIT_REPORT_MS;
            while (Date.now() < deadline && (yield* handle.isRunning)) {
              yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
            }
          }).pipe(Effect.ignore);

          yield* Effect.addFinalizer(() => (letGo ? Effect.void : endTree));

          return ChildProcessSpawner.makeHandle({
            ...handle,
            // Effect's own kill can fail for a command that has already exited.
            kill: (options) =>
              Effect.gen(function* () {
                yield* endTree;
                if (yield* handle.isRunning) yield* handle.kill(options);
              }),
            unref: Effect.map(handle.unref, (reref) => {
              letGo = true;
              return Effect.tap(reref, () =>
                Effect.sync(() => {
                  letGo = false;
                }),
              );
            }),
          });
        }),
  );
