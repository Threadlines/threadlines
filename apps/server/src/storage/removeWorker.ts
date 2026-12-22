// @effect-diagnostics nodeBuiltinImport:off - forks the worker child process
/**
 * Deletes set-aside folders in a process of their own. A package cache can be
 * a million files, and the server's few file threads would be busy with it for
 * minutes.
 */
import * as childProcess from "node:child_process";
import * as NodeOs from "node:os";

import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { HELPER_CWD } from "../preview/processCwd.ts";
import { removeTree, type FolderIdentity, type RemoveResult } from "./removeFolder.ts";

export interface RemoveRequest {
  readonly target: string;
  readonly identity: FolderIdentity;
  readonly onlyLinks: boolean;
}

export type RemoveFolder = (request: RemoveRequest) => Effect.Effect<RemoveResult>;

/** The other end: one answer for each request. */
export function runStorageRemoveWorker(): void {
  // Electron shows an .asar file as a folder of what is packed in it.
  if (process.versions.electron) Object.assign(process, { noAsar: true });
  process.on("message", (request: RemoveRequest) => {
    void removeTree(request.target, request.identity, { onlyLinks: request.onlyLinks })
      .catch(() => ({ left: 1 }))
      .then((result) => process.send?.(result));
  });
  // The server left, perhaps to be updated, and Windows can't replace a
  // program that still runs. The next start finishes the folder.
  process.on("disconnect", () => process.exit(0));
}

/** Starting one takes longer than deleting a small folder, and a cache can be fifty of those. */
const IDLE_MS = 10_000;

export const makeRemoveWorker = Effect.gen(function* () {
  const lock = yield* Semaphore.make(1);
  let worker: childProcess.ChildProcess | null = null;
  let idle: NodeJS.Timeout | undefined;

  const stop = () => {
    clearTimeout(idle);
    const leaving = worker;
    worker = null;
    // It exits when it sees this, and it has nothing left to do.
    if (leaving?.connected) leaving.disconnect();
  };
  yield* Effect.addFinalizer(() => Effect.sync(stop));

  const start = () => {
    const child = childProcess.fork(process.argv[1] ?? "", ["storage-remove-worker"], {
      cwd: HELPER_CWD,
      execPath: process.execPath,
      execArgv: [],
      env: {
        ...process.env,
        ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
      },
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      windowsHide: true,
    });
    // Without a listener, a failed start would end the server.
    child.on("error", () => undefined);
    child.on("exit", () => {
      if (worker === child) worker = null;
    });
    if (child.pid !== undefined) {
      try {
        NodeOs.setPriority(child.pid, NodeOs.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // It only runs at the usual priority then.
      }
    }
    return child;
  };

  const ask = (request: RemoveRequest) =>
    Effect.promise(
      () =>
        new Promise<RemoveResult>((resolve) => {
          clearTimeout(idle);
          let child: childProcess.ChildProcess;
          try {
            child = worker?.connected ? worker : start();
          } catch {
            resolve({ left: 1 });
            return;
          }
          worker = child;
          const finish = (result: RemoveResult) => {
            child.off("message", answered);
            child.off("error", lost);
            child.off("exit", lost);
            idle = setTimeout(stop, IDLE_MS);
            idle.unref();
            resolve(result);
          };
          const answered = (result: unknown) => finish(result as RemoveResult);
          // What it left is found again at the next start.
          const lost = () => finish({ left: 1 });
          child.on("message", answered);
          child.on("error", lost);
          child.on("exit", lost);
          child.send(request, (cause) => {
            if (cause) lost();
          });
        }),
    );

  const remove: RemoveFolder = (request) =>
    lock.withPermits(1)(ask(request).pipe(Effect.uninterruptible));
  return remove;
});
