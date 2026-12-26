import * as NodeOS from "node:os";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ServerConfig } from "../config.ts";

/**
 * Where an agent runs while Threadlines only asks it about itself: its
 * version, sign-in, models and limits. An agent may look through the folder it
 * runs in, and the desktop app itself runs in the home folder. There, macOS
 * asks the person to let Threadlines into their Desktop, Documents and
 * Downloads, so those checks get an empty folder of ours instead. A server
 * started in a project keeps that project, whose settings the agent may need.
 */
export const agentCheckFolder = Effect.fn("agentCheckFolder")(function* (
  home: string = NodeOS.homedir(),
) {
  const { cwd, stateDir } = yield* ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeFromCwd = path.relative(cwd, home);
  const holdsHome = homeFromCwd.split(path.sep)[0] !== ".." && !path.isAbsolute(homeFromCwd);
  if (!holdsHome) return cwd;
  const folder = path.join(stateDir, "agent-checks");
  return yield* fileSystem.makeDirectory(folder, { recursive: true }).pipe(
    Effect.as(folder),
    Effect.orElseSucceed(() => cwd),
  );
});
