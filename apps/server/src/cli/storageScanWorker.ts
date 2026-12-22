import * as Effect from "effect/Effect";
import { Command } from "effect/cli";

import { runStorageScanWorker } from "../storage/measure/worker.ts";

/**
 * Internal entry point the server forks to read folder sizes, routed through
 * the CLI for the same reason as `dictation-worker`. The worker exits itself
 * when the parent disconnects, so the handler never completes.
 */
export const storageScanWorkerCommand = Command.make("storage-scan-worker").pipe(
  Command.withDescription("Internal: read folder sizes for the Storage page."),
  Command.withHandler(() => Effect.sync(runStorageScanWorker).pipe(Effect.andThen(Effect.never))),
);
