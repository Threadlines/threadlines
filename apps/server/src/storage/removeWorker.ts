// @effect-diagnostics nodeBuiltinImport:off - forks the worker child process
/**
 * Deletes set-aside folders in a process of their own. A package cache can be
 * a million files, and the server's few file threads would be busy with it for
 * minutes.
 */
import * as childProcess from "node:child_process";
import * as NodeOs from "node:os";

import * as Effect from "effect/Effect";

import { removeTree, type FolderIdentity, type RemoveResult } from "./removeFolder.ts";

export interface RemoveRequest {
  readonly target: string;
  readonly identity: FolderIdentity;
  readonly onlyLinks: boolean;
}

export type RemoveFolder = (request: RemoveRequest) => Effect.Effect<RemoveResult>;

/** The other end: one request, one answer. */
export function runStorageRemoveWorker(): void {
  process.on("message", (request: RemoveRequest) => {
    void removeTree(request.target, request.identity, { onlyLinks: request.onlyLinks })
      .catch(() => ({ left: 1 }))
      .then((result) => process.send?.(result, () => process.exit(0)));
  });
  // The server left, perhaps to be updated, and Windows can't replace a
  // program that still runs. The next start finishes the folder.
  process.on("disconnect", () => process.exit(0));
}

export const removeInWorker: RemoveFolder = (request) =>
  Effect.callback<RemoveResult>((resume) => {
    let settled = false;
    const finish = (result: RemoveResult) => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(result));
    };
    let child: childProcess.ChildProcess;
    try {
      child = childProcess.fork(process.argv[1] ?? "", ["storage-remove-worker"], {
        execPath: process.execPath,
        execArgv: [],
        env: {
          ...process.env,
          ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
        },
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        windowsHide: true,
      });
    } catch {
      finish({ left: 1 });
      return;
    }
    child.on("message", (result) => finish(result as RemoveResult));
    child.on("error", () => finish({ left: 1 }));
    child.on("exit", () => finish({ left: 1 }));
    if (child.pid !== undefined) {
      try {
        NodeOs.setPriority(child.pid, NodeOs.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // It only runs at the usual priority then.
      }
    }
    child.send(request, (cause) => {
      if (cause) finish({ left: 1 });
    });
    return Effect.sync(() => {
      settled = true;
      child.removeAllListeners();
      child.on("error", () => undefined);
      child.kill();
    });
  });
