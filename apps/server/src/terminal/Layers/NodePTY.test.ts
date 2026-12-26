import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import { assert, it } from "@effect/vitest";
import * as Layer from "effect/Layer";

import { layer } from "./NodePTY.ts";
import { PtyAdapter } from "../Services/PTY.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";

const NodePtyTestLayer = layer.pipe(Layer.provideMerge(NodeServices.layer));

it.layer(NodePtyTestLayer)("NodePTY Windows executable resolution", (it) => {
  it.effect("spawns a bare command backed by a PATH batch shim", () =>
    Effect.gen(function* () {
      if (globalThis.process.platform !== "win32") return;

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const pty = yield* PtyAdapter;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "pty-windows-spawn-test-" });
      const executablePath = path.join(dir, "claude.cmd");
      yield* fs.writeFileString(
        executablePath,
        "@echo off\r\nset /p THREADLINES_AUTH_PTY_READY=\r\necho threadlines-auth-pty-ok\r\n",
      );

      const ptyProcess = yield* pty.spawn({
        shell: "claude",
        args: [],
        cwd: dir,
        cols: 100,
        rows: 26,
        env: { ...globalThis.process.env, PATH: dir, PATHEXT: ".EXE;.CMD" },
      });
      const result = yield* Effect.callback<{
        readonly exitCode: number;
        readonly output: string;
      }>((resume) => {
        let output = "";
        let settled = false;
        const unsubscribeData = ptyProcess.onData((data) => {
          output += data;
        });
        let unsubscribeExit = () => {};
        const cleanup = () => {
          clearTimeout(timeout);
          unsubscribeData();
          unsubscribeExit();
        };
        const killSafely = () => {
          try {
            ptyProcess.kill();
          } catch {
            // The native process may already have exited while cleanup races it.
          }
        };
        const settle = (exitCode: number) => {
          if (settled) return;
          settled = true;
          cleanup();
          resume(Effect.succeed({ exitCode, output }));
        };
        const timeout = setTimeout(() => {
          killSafely();
          settle(-1);
        }, 5_000);
        unsubscribeExit = ptyProcess.onExit((event) => {
          settle(event.exitCode);
        });
        ptyProcess.write("\r");
        return Effect.sync(() => {
          if (settled) return;
          settled = true;
          cleanup();
          killSafely();
        });
      });

      assert.equal(result.exitCode, 0);
      assert.match(result.output, /threadlines-auth-pty-ok/u);
    }),
  );
});
