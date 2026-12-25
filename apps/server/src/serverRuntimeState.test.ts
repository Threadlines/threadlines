import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  clearOwnPersistedServerRuntimeState,
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
  readPersistedServerRuntimeState,
} from "./serverRuntimeState.ts";

it.layer(NodeServices.layer)("clearOwnPersistedServerRuntimeState", (it) => {
  it.effect("removes this server's file and leaves one a newer server wrote", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "threadlines-runtime-state-" });
      const file = path.join(dir, "server-runtime.json");
      const own = yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1" },
        port: 4001,
      });

      yield* persistServerRuntimeState({ path: file, state: { ...own, pid: own.pid + 1 } });
      yield* clearOwnPersistedServerRuntimeState(file);
      assert.isTrue(Option.isSome(yield* readPersistedServerRuntimeState(file)));

      yield* persistServerRuntimeState({ path: file, state: own });
      yield* clearOwnPersistedServerRuntimeState(file);
      assert.isFalse(yield* fs.exists(file));
    }),
  );
});
