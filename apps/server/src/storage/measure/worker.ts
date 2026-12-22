// @effect-diagnostics nodeBuiltinImport:off - child process entry, plain Node
/**
 * The process behind `storage-scan-worker`: reads one folder at a time for the
 * server, which forks a few of them (pool.ts).
 *
 * @module storage/measure/worker
 */
import * as NodeOs from "node:os";

import type { FolderRequest, ReaderMessage } from "./protocol.ts";
import { measureFolder } from "./walk.ts";

export function runStorageScanWorker(): void {
  try {
    NodeOs.setPriority(NodeOs.constants.priority.PRIORITY_BELOW_NORMAL);
  } catch {
    // Not allowed here. The scan only runs at the usual priority.
  }
  // Electron shows an .asar file as a folder of what is packed in it.
  if (process.versions.electron) Object.assign(process, { noAsar: true });
  const send = (message: ReaderMessage): void => {
    process.send?.(message);
  };

  process.on("message", (request: FolderRequest) => {
    void measureFolder(request, (files) => send({ type: "progress", id: request.id, files })).then(
      (measured) => send({ type: "measured", id: request.id, measured }),
      () => send({ type: "failed", id: request.id }),
    );
  });
  // The walk looks at its messages every few milliseconds, so this ends it midway too.
  process.on("disconnect", () => {
    process.exit(0);
  });
  send({ type: "ready" });
}
