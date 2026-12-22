import * as Effect from "effect/Effect";
import { Command } from "effect/cli";

import { runPictureMoveWorker } from "../pictures/pictureMoveWorker.ts";

/** Internal entry point the server forks to write old pictures to files (see storageRemoveWorker.ts). */
export const pictureMoveWorkerCommand = Command.make("picture-move-worker").pipe(
  Command.withDescription("Internal: move old pictures out of the database."),
  Command.withHandler(() => Effect.sync(runPictureMoveWorker).pipe(Effect.andThen(Effect.never))),
);
