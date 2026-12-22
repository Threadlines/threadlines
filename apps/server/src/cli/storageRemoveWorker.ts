import * as Effect from "effect/Effect";
import { Command } from "effect/cli";

import { runStorageRemoveWorker } from "../storage/removeWorker.ts";

/** Internal entry point the server forks to delete folders it set aside (see dictationWorker.ts). */
export const storageRemoveWorkerCommand = Command.make("storage-remove-worker").pipe(
  Command.withDescription("Internal: delete a folder cleared from the Storage page."),
  Command.withHandler(() => Effect.sync(runStorageRemoveWorker).pipe(Effect.andThen(Effect.never))),
);
