// @effect-diagnostics nodeBuiltinImport:off - Effect has no worker that owns a child's extra pipes.
/** Adapts the preview browser's two debugging pipes and diagnostics for the CDP client. */
import { isAbsolute } from "node:path";
import { Worker } from "node:worker_threads";

import * as NodeSink from "@effect/platform-node/NodeSink";
import * as NodeStream from "@effect/platform-node/NodeStream";
import { hideWindowsConsole } from "@threadlines/shared/childProcess";
import { withUsualCommandLookup } from "@threadlines/shared/windowsCommandLookup";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { killWindowsTree, type KillTree } from "../../process/windowsTreeKill.ts";

// Like windowsTreeKill, keep this worker self-contained in the packaged server.
// Only the trusted launch arguments cross in workerData. CDP uses backpressured
// binary streams in both directions and never shares a channel with diagnostics.
const LAUNCH = `
"use strict";
const { spawn } = require("node:child_process");
const { parentPort, workerData } = require("node:worker_threads");
const child = spawn(workerData.executable, workerData.args, {
  windowsHide: true,
  stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
});

// If this worker itself fails, use only its own still-open child handle.
const stop = () => {
  if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
};
process.once("exit", stop);
child.on("error", error => parentPort.postMessage({ type: "error", code: error.code }));
child.once("spawn", () => {
  parentPort.postMessage({ type: "started", pid: child.pid });
  // Fallback if taskkill could not end the tree. Only this worker owns the handle.
  parentPort.once("message", stop);
  const [, , diagnostics, input, output] = child.stdio;
  for (const pipe of [diagnostics, input, output]) {
    pipe.on("error", () => pipe.destroy());
  }
  process.stdin.pipe(input);
  output.pipe(process.stdout);
  diagnostics.pipe(process.stderr);
  // Losing either CDP pipe ends the preview even if Chrome hasn't exited.
  const disconnect = () => {
    output.unpipe(process.stdout);
    if (!process.stdout.writableEnded) process.stdout.end();
  };
  diagnostics.once("close", () => process.stderr.end());
  output.once("close", disconnect);
  input.once("error", disconnect);
  input.once("close", () => {
    // A finite request can end before the last response is read.
    if (!process.stdin.readableEnded) disconnect();
  });
});
child.once("exit", (code, signal) => {
  parentPort.postMessage({ type: "exit", status: code === null ? "signal " + signal : "exit code " + code });
});
child.once("close", () => {
  process.stdin.destroy();
  parentPort.close();
});
`;

/** Messages contain only lifecycle information. Chrome cannot write to this port. */
type Notice =
  | { readonly type: "started"; readonly pid: number }
  | { readonly type: "exit"; readonly status: string }
  | { readonly type: "error"; readonly code?: string };

/** Keep the scope alive across a slow native launch so cancellation still owns the eventual child. */
function startWorker(executable: string, args: ReadonlyArray<string>, killTree: KillTree) {
  // Bypassing the platform spawner is safe only for a pinned, absolute executable.
  if (!isAbsolute(executable)) throw new Error("Preview browser path must be absolute");
  const worker = new Worker(LAUNCH, {
    eval: true,
    workerData: { executable, args },
    env: withUsualCommandLookup(process.env),
    execArgv: [],
    stdin: true,
    stdout: true,
    stderr: true,
  });
  const ready = Promise.withResolvers<number>();
  const exit = Promise.withResolvers<string>();
  let running = true;
  // Preserve the system error code without copying paths or arguments into the reply.
  const failed = (code?: string) =>
    ready.reject(new Error("Preview browser launch failed" + (code ? " (" + code + ")" : "")));
  worker.on("error", (error) => failed((error as NodeJS.ErrnoException).code ?? "worker error"));
  worker.once("exit", () => {
    // After worker loss no live handle can vouch for the PID. Never kill a recycled PID.
    running = false;
    failed("worker exited");
    exit.resolve("worker exited");
  });
  worker.on("message", (message: Notice) => {
    switch (message.type) {
      case "started":
        ready.resolve(message.pid);
        break;
      case "exit":
        running = false;
        exit.resolve(message.status);
        break;
      case "error":
        failed(message.code);
        break;
    }
  });

  return ready.promise
    .catch(async (error: unknown) => {
      await worker.terminate();
      throw error;
    })
    .then((pid) => ({
      worker,
      status: Effect.promise(() => exit.promise),
      async close() {
        if (running) {
          const result = await killTree(pid, () => running);
          if (running && !result.gone) {
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker port
            worker.postMessage("stop");
          }
          // Do not leave the worker waiting on inherited pipes after Chrome is gone.
          let timer: NodeJS.Timeout | undefined;
          await Promise.race([
            exit.promise,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 2_000);
            }),
          ]);
          clearTimeout(timer);
        }
        await worker.terminate();
      },
    }));
}

// Effect's spawner names the signal that ended a child only in its error message.
const EXIT_SIGNAL = /signal: '(\w+)'/;

/** Keep the launch, both pipes and process cleanup inside the browser's existing scope. */
export const spawnPreview = Effect.fnUntraced(function* (
  executable: string,
  args: ReadonlyArray<string>,
  input: Stream.Stream<Uint8Array>,
  platform: NodeJS.Platform = process.platform,
  killTree: KillTree = killWindowsTree,
) {
  if (platform === "win32" && process.versions.bun === undefined) {
    // Cancellation waits for the native spawn result, so the lease and temporary
    // profile stay valid until a late child is reaped. Only this preview waits.
    const { worker, status } = yield* Effect.acquireRelease(
      Effect.tryPromise(() => startWorker(executable, args, killTree)),
      (started) => Effect.promise(() => started.close()),
    );
    yield* input.pipe(
      Stream.run(
        NodeSink.fromWritable({
          evaluate: () => worker.stdin!,
          onError: (error) => new Cause.UnknownError(error),
        }),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
    return {
      output: NodeStream.fromReadable({ evaluate: () => worker.stdout }),
      stderr: NodeStream.fromReadable({ evaluate: () => worker.stderr }),
      status,
    };
  }

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      executable,
      args,
      hideWindowsConsole({
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        forceKillAfter: "2 seconds",
        additionalFds: {
          fd3: { type: "input", stream: input },
          fd4: { type: "output" },
        },
      }),
    ),
  );
  return {
    output: child.getOutputFd(4).pipe(Stream.mapError((error) => new Cause.UnknownError(error))),
    stderr: child.stderr.pipe(Stream.mapError((error) => new Cause.UnknownError(error))),
    status: child.exitCode.pipe(
      Effect.map((code) => `exit code ${code}`),
      Effect.catch((error) =>
        Effect.succeed(`signal ${EXIT_SIGNAL.exec(String(error.cause))?.[1] ?? "unknown"}`),
      ),
    ),
  };
});
