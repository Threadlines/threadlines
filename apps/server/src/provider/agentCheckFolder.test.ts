import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { ServerConfig } from "../config.ts";
import { agentCheckFolder } from "./agentCheckFolder.ts";

const folderFor = (cwd: string, home: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig;
    const folder = yield* agentCheckFolder(home);
    return {
      folder: path.relative(stateDir, folder) === "agent-checks" ? "ours" : folder,
      entries: yield* fileSystem
        .readDirectory(folder)
        .pipe(Effect.orElseSucceed(() => ["unreadable"])),
    };
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(cwd, { prefix: "agent-check-folder-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  );

describe("agentCheckFolder", () => {
  // On a Mac, an agent looking through the home folder makes macOS ask for
  // Desktop, Documents and Downloads.
  it.effect("keeps agent checks out of the home folder and leaves a project's folder alone", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = path.resolve("/people/alice");
      expect(yield* folderFor(home, home)).toEqual({ folder: "ours", entries: [] });
      expect((yield* folderFor(path.dirname(home), home)).folder).toBe("ours");
      const project = path.join(home, "shop");
      expect((yield* folderFor(project, home)).folder).toBe(project);
      expect((yield* folderFor(path.resolve("/people/alicia"), home)).folder).not.toBe("ours");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
