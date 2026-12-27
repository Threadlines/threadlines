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
import fsPromises from "node:fs/promises";
import { Worker } from "node:worker_threads";

import { resolveWindowsSystemExecutable } from "@threadlines/shared/shell";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { type ChildProcess, ChildProcessSpawner } from "effect/process";

/** Ending a command is logged when it takes this long. */
const SLOW_END_MS = 1_000;
/** On an overloaded computer `taskkill` can take well over 10 seconds. */
const TASKKILL_LIMIT_MS = 120_000;
/**
 * A worker that says nothing for longer than `taskkill` may take is stuck in a
 * launch. Giving up on it means launching `taskkill` on the server's thread.
 */
const SILENCE_MS = 150_000;
/** How long an ended command may take to be reported as exited. */
const EXIT_REPORT_MS = 60_000;

export interface TreeKill {
  /** The process is gone. False when it couldn't be ended this way. */
  readonly gone: boolean;
  /** How long launching `taskkill` took, off the server's thread. */
  readonly launchMs: number;
  /** Why there was no worker to end it, when that is the reason. */
  readonly workerLost?: WorkerLost;
}

type WorkerLost = "it failed to start" | "it stopped" | "it went silent";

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
    { windowsHide: true, timeout: ${TASKKILL_LIMIT_MS} },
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
  const giveUp = (workerLost: WorkerLost) => {
    const requests = [...[...sent.values()].flatMap((batch) => batch.requests), ...waiting];
    clearTimeout(silence);
    worker = null;
    busy = false;
    sent.clear();
    waiting = [];
    for (const { resolve, stillRunning } of requests) {
      resolve({ gone: !stillRunning(), launchMs: 0, workerLost });
    }
  };

  const expectReply = () => {
    clearTimeout(silence);
    if (!busy && sent.size === 0) {
      worker?.unref();
      return;
    }
    silence = setTimeout(() => {
      const silent = worker;
      giveUp("it went silent");
      void silent?.terminate();
    }, silenceMs);
  };

  const start = (): KillWorker => {
    const started = createWorker();
    const onLost = () => {
      if (worker === started) giveUp("it stopped");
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
      giveUp("it failed to start");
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
 * couldn't, which is logged.
 */
export const withWindowsTreeKill = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  killTree: KillTree = killWindowsTree,
): ChildProcessSpawner.ChildProcessSpawner["Service"] =>
  ChildProcessSpawner.make((command) =>
    // A pipeline's handle names only its last program.
    command._tag === "PipedCommand"
      ? spawner.spawn(command)
      : Effect.acquireRelease(
          startCommand(spawner, killTree, command),
          // The command's time can run out while it is still starting. Its own
          // scope, closed only here, keeps Effect's cleanup second even then.
          (started, exit) => Effect.andThen(started.end, Scope.close(started.scope, exit)),
        ).pipe(
          Effect.map((started) => started.handle),
          (start) => Effect.andThen(folderAnswers(command.options.cwd), start),
        ),
  );

/**
 * Waits for the working folder, which can stall on a network drive. Starting a
 * command can't be interrupted, so without this one whose time ran out during
 * the wait would still run. A folder that isn't there is Effect's to report.
 */
const folderAnswers = (cwd: string | undefined) =>
  cwd === undefined ? Effect.void : Effect.ignore(Effect.tryPromise(() => fsPromises.access(cwd)));

const startCommand = Effect.fnUntraced(function* (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  killTree: KillTree,
  command: ChildProcess.Command,
) {
  const scope = yield* Scope.make();
  const handle = yield* spawner.spawn(command).pipe(
    Scope.provide(scope),
    Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
  );
  let letGo = false;

  const stillRunning = () => Effect.runSync(handle.isRunning);
  /** Ends the command alone, with no launch. Its id is its own while it runs. */
  const endAlone = () => {
    try {
      if (stillRunning()) process.kill(handle.pid, "SIGKILL");
      return true;
    } catch {
      return false;
    }
  };

  const endTree = Effect.gen(function* () {
    if (!stillRunning()) return;
    const startedAt = Date.now();
    const { gone, launchMs, workerLost } = yield* Effect.promise(() =>
      killTree(handle.pid, stillRunning),
    );
    const tookMs = Date.now() - startedAt;
    if (tookMs >= SLOW_END_MS) {
      yield* Effect.logInfo("ending a command was slow", {
        pid: handle.pid,
        launchMs: Math.round(launchMs),
        tookMs,
      });
    }
    // Where `taskkill` itself failed, launching it again wouldn't help.
    if (gone || (workerLost === undefined && endAlone())) {
      const deadline = Date.now() + EXIT_REPORT_MS;
      while (Date.now() < deadline && stillRunning()) {
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
      }
    }
    if (stillRunning()) {
      yield* Effect.logWarning("ending a command on the server's own thread", {
        pid: handle.pid,
        reason:
          workerLost === undefined
            ? "the command kept running"
            : `the worker can't end it: ${workerLost}`,
      });
    }
  }).pipe(Effect.ignore);

  return {
    scope,
    end: Effect.suspend(() => (letGo ? Effect.void : endTree)),
    handle: ChildProcessSpawner.makeHandle({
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
    }),
  };
});
