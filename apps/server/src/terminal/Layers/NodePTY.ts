import { execFile } from "node:child_process";
import { createRequire } from "node:module";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { resolveCommandPath, resolveWindowsSystemExecutable } from "@threadlines/shared/shell";
import { recordSyncOperation } from "@threadlines/shared/syncOperationTracker";
import { withUsualCommandLookup } from "@threadlines/shared/windowsCommandLookup";
import { PtyAdapter } from "../Services/PTY.ts";
import {
  PtySpawnError,
  type PtyAdapterShape,
  type PtyExitEvent,
  type PtyProcess,
} from "../Services/PTY.ts";

let didEnsureSpawnHelperExecutable = false;

/**
 * node-pty's Windows backend searches PATH for the shell name exactly as
 * provided, without applying PATHEXT. Resolve bare commands ourselves so a
 * configured `claude` or `codex` finds the installed `.exe` / `.cmd` file.
 * Unix node-pty already performs the expected PATH lookup, so keep its input
 * unchanged.
 */
export function resolveNodePtyShell(
  shell: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") return shell;
  return resolveCommandPath(shell, { env, platform }) ?? shell;
}

const resolveNodePtySpawnHelperPath = Effect.gen(function* () {
  const requireForNodePty = createRequire(import.meta.url);
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;

  const packageJsonPath = requireForNodePty.resolve("node-pty/package.json");
  const packageDir = path.dirname(packageJsonPath);
  const candidates = [
    path.join(packageDir, "build", "Release", "spawn-helper"),
    path.join(packageDir, "build", "Debug", "spawn-helper"),
    path.join(packageDir, "prebuilds", `${process.platform}-${process.arch}`, "spawn-helper"),
  ];

  for (const candidate of candidates) {
    if (yield* fs.exists(candidate)) {
      return candidate;
    }
  }
  return null;
}).pipe(Effect.orElseSucceed(() => null));

export const ensureNodePtySpawnHelperExecutable = Effect.fn(function* (explicitPath?: string) {
  const fs = yield* FileSystem.FileSystem;
  if (process.platform === "win32") return;
  if (!explicitPath && didEnsureSpawnHelperExecutable) return;

  const helperPath = explicitPath ?? (yield* resolveNodePtySpawnHelperPath);
  if (!helperPath) return;
  if (!explicitPath) {
    didEnsureSpawnHelperExecutable = true;
  }

  if (!(yield* fs.exists(helperPath))) {
    return;
  }

  // Best-effort: avoid FileSystem.stat in packaged mode where some fs metadata can be missing.
  yield* fs.chmod(helperPath, 0o755).pipe(Effect.orElseSucceed(() => undefined));
});

class NodePtyProcess implements PtyProcess {
  private readonly process: import("node-pty").IPty;

  constructor(process: import("node-pty").IPty) {
    this.process = process;
  }

  get pid(): number {
    return this.process.pid;
  }

  write(data: string): void {
    const start = performance.now();
    try {
      this.process.write(data);
    } finally {
      recordSyncOperation("pty.write", start);
    }
  }

  resize(cols: number, rows: number): void {
    const start = performance.now();
    try {
      this.process.resize(cols, rows);
    } catch {
      // On Windows ConPTY, `node-pty` marks `_exitCode` immediately on process
      // exit but defers emitting `'exit'` by ~1s while flushing buffered output;
      // resizing during that window throws "Cannot resize a pty that has already
      // exited". Treat post-exit resizes as a harmless no-op.
    } finally {
      recordSyncOperation("pty.resize", start);
    }
  }

  kill(signal?: string): void {
    const pid = this.process.pid;
    if (globalThis.process.platform === "win32" && Number.isInteger(pid) && pid > 0) {
      // `node-pty`'s Windows `kill()` forks `conpty_console_list_agent` asynchronously
      // while synchronously closing the pseudoconsole, which races and orphans
      // child dev servers/watchers (locking ports and NTFS worktrees). Also
      // `windowsTerminal.kill()` is deferred forever if the PTY never emitted
      // output yet. Terminate the process tree explicitly via `taskkill /T /F`
      // alongside `pty.kill()`.
      execFile(
        resolveWindowsSystemExecutable("taskkill.exe"),
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 5_000 },
        () => undefined,
      );
    }
    const start = performance.now();
    try {
      this.process.kill(signal);
    } catch {
      // Already exited or closed.
    } finally {
      recordSyncOperation("pty.kill", start);
    }
  }

  onData(callback: (data: string) => void): () => void {
    const disposable = this.process.onData(callback);
    return () => {
      disposable.dispose();
    };
  }

  onExit(callback: (event: PtyExitEvent) => void): () => void {
    const disposable = this.process.onExit((event) => {
      callback({
        exitCode: event.exitCode,
        signal: event.signal ?? null,
      });
    });
    return () => {
      disposable.dispose();
    };
  }
}

export const layer = Layer.effect(
  PtyAdapter,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const nodePty = yield* Effect.promise(() => import("node-pty"));

    // node-pty's Windows kill path forks a helper to list the shell's console
    // processes and takes the first IPC message back as the answer. Under
    // `node --watch` the server carries WATCH_REPORT_DEPENDENCIES, which the
    // forked helper inherits; its module loader then reports its own requires
    // over that same channel, node-pty reads `consoleProcessList` off the
    // wrong message, and the resulting unhandled rejection takes the server
    // down. The fork is deferred until the pty reports ready, so the variable
    // has to stay unset rather than be hidden around the kill call. The server
    // loads its module graph eagerly, so watch mode loses nothing here.
    if (globalThis.process.platform === "win32") {
      delete globalThis.process.env.WATCH_REPORT_DEPENDENCIES;
    }

    const ensureNodePtySpawnHelperExecutableCached = yield* Effect.cached(
      ensureNodePtySpawnHelperExecutable().pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed(() => undefined),
      ),
    );

    return {
      spawn: Effect.fn(function* (input) {
        yield* ensureNodePtySpawnHelperExecutableCached;
        // Terminals and sign-in prompts look up commands as they would outside Threadlines.
        const env = withUsualCommandLookup(input.env);
        // On Windows, `node-pty@1.1.0` creates a ConPTY, spawns a background
        // `conoutSocketWorker` Worker thread, and opens pipes BEFORE calling
        // `connect()` — if the shell executable does not exist (e.g. `pwsh.exe`
        // on machines without PowerShell 7), `connect()` throws without closing
        // the Worker or ConPTY, leaking both permanently. Pre-verify existence
        // via `resolveCommandPath` so missing shells fail fast with zero leaks.
        const resolvedShell =
          globalThis.process.platform === "win32"
            ? resolveCommandPath(input.shell, { env, platform: "win32" })
            : input.shell;
        if (resolvedShell === null) {
          return yield* new PtySpawnError({
            adapter: "node-pty",
            message: `File not found: ${input.shell}`,
          });
        }
        const ptyProcess = yield* Effect.try({
          try: () => {
            const start = performance.now();
            try {
              return nodePty.spawn(resolvedShell, input.args ?? [], {
                cwd: input.cwd,
                cols: input.cols,
                rows: input.rows,
                env,
                name: globalThis.process.platform === "win32" ? "xterm-color" : "xterm-256color",
              });
            } finally {
              recordSyncOperation("pty.spawn", start);
            }
          },
          catch: (cause) =>
            new PtySpawnError({
              adapter: "node-pty",
              message: cause instanceof Error ? cause.message : "Failed to spawn PTY process",
              cause,
            }),
        });
        return new NodePtyProcess(ptyProcess);
      }),
    } satisfies PtyAdapterShape;
  }),
);
