/**
 * VerificationRunner - runs a project verification script quietly in the
 * background (without opening a terminal tab), bounds and scrubs its output,
 * enforces a timeout, and terminates the entire descendant process tree on
 * timeout, cancellation, or shutdown.
 *
 * @module VerificationRunner
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { resolveWindowsSystemExecutable } from "@threadlines/shared/shell";
import {
  clipVerificationOutputTail,
  VERIFICATION_UI_OUTPUT_MAX_CHARS,
} from "@threadlines/shared/threadVerification";
import { withUsualCommandLookup } from "@threadlines/shared/windowsCommandLookup";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { SecretScrubber } from "../secrets/SecretScrubber.ts";
import { holdWorktree } from "../vcs/worktreeGate.ts";

const MAX_BUFFER_BYTES = 64 * 1024;
const KILL_ESCALATION_MS = 2_000;

export interface VerificationExecInput {
  readonly command: string;
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly timeoutMs: number;
}

export interface VerificationExecResult {
  readonly exitCode: number | null;
  /** True when the shell itself couldn't be started, so nothing ran. */
  readonly failedToStart?: boolean;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly durationMs: number;
  readonly outputTail: string | null;
}

export interface VerificationRunnerShape {
  readonly run: (input: VerificationExecInput) => Effect.Effect<VerificationExecResult>;
  /** Whether the command needs npm packages that this checkout doesn't have. */
  readonly packagesMissing: (
    input: Pick<VerificationExecInput, "command" | "cwd">,
  ) => Effect.Effect<boolean>;
}

export class VerificationRunner extends Context.Service<
  VerificationRunner,
  VerificationRunnerShape
>()("threadlines/verification/VerificationRunner") {}

function resolveShellLaunch(
  command: string,
  platform: NodeJS.Platform = process.platform,
): {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly windowsVerbatimArguments?: boolean;
} {
  if (platform === "win32") {
    // As Node's own `shell` option does. Otherwise Node writes the command's
    // quotes as `\"`, which cmd.exe passes on as part of the words.
    return {
      executable: resolveWindowsSystemExecutable("cmd.exe"),
      args: ["/d", "/s", "/c", `"${command}"`],
      windowsVerbatimArguments: true,
    };
  }
  return {
    executable: "/bin/sh",
    args: ["-c", command],
  };
}

function terminateProcessTree(
  child: ChildProcess,
  platform: NodeJS.Platform = process.platform,
): () => void {
  const pid = child.pid;
  if (pid === undefined) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    return () => {};
  }

  if (platform === "win32") {
    try {
      const killer = spawn(
        resolveWindowsSystemExecutable("taskkill.exe"),
        ["/PID", String(pid), "/T", "/F"],
        { stdio: "ignore", windowsHide: true },
      );
      killer.unref();
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
    return () => {};
  }

  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Already gone.
      }
    }
  };

  signalGroup("SIGTERM");
  const escalation = setTimeout(() => {
    // Only send SIGKILL if the detached process group still has live members;
    // the OS will not reuse the PGID while any descendant remains in it.
    try {
      process.kill(-pid, 0);
    } catch {
      return;
    }
    signalGroup("SIGKILL");
  }, KILL_ESCALATION_MS);
  escalation.unref();
  return () => clearTimeout(escalation);
}

class TailBuffer {
  private chunks: Buffer[] = [];
  private totalBytes = 0;

  push(chunk: Buffer): void {
    if (chunk.byteLength === 0) return;
    if (chunk.byteLength >= MAX_BUFFER_BYTES) {
      this.chunks = [chunk.subarray(chunk.byteLength - MAX_BUFFER_BYTES)];
      this.totalBytes = MAX_BUFFER_BYTES;
      return;
    }
    this.chunks.push(chunk);
    this.totalBytes += chunk.byteLength;
    while (this.totalBytes > MAX_BUFFER_BYTES && this.chunks.length > 0) {
      const head = this.chunks[0]!;
      const excess = this.totalBytes - MAX_BUFFER_BYTES;
      if (head.byteLength <= excess) {
        this.chunks.shift();
        this.totalBytes -= head.byteLength;
      } else {
        this.chunks[0] = head.subarray(excess);
        this.totalBytes -= excess;
        break;
      }
    }
  }

  toString(): string {
    if (this.chunks.length === 0) return "";
    return Buffer.concat(this.chunks, this.totalBytes).toString("utf8");
  }
}

/** Tools that a check can only run once `package.json` is installed. */
const NODE_TOOL_COMMAND =
  /(?:^|[\s;&|(])(?:npm|npx|pnpm|pnpx|yarn|bun|bunx|vp|turbo|nx|lerna|node|tsc|vite|vitest|jest|eslint|biome|playwright|cypress|next)(?:\.cmd)?(?=$|[\s;&|)])/;

function declaresPackages(manifestPath: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    return ["dependencies", "devDependencies"].some((key) => {
      const packages = manifest[key];
      return typeof packages === "object" && packages !== null && Object.keys(packages).length > 0;
    });
  } catch {
    return false;
  }
}

function checkoutLacksPackages(input: { readonly command: string; readonly cwd: string }): boolean {
  if (!NODE_TOOL_COMMAND.test(input.command)) return false;
  let needsPackages = false;
  // Node looks for packages in every parent folder, so this does too.
  for (let folder = path.resolve(input.cwd); ; folder = path.dirname(folder)) {
    // Yarn's Plug'n'Play keeps no node_modules.
    if (["node_modules", ".pnp.cjs", ".pnp.js"].some((name) => existsSync(path.join(folder, name))))
      return false;
    needsPackages ||= declaresPackages(path.join(folder, "package.json"));
    if (path.dirname(folder) === folder) return needsPackages;
  }
}

export const makeVerificationRunner = Effect.gen(function* () {
  const scrubber = yield* SecretScrubber;

  const scrub = (raw: string): string | null => {
    if (raw.trim().length === 0) return null;
    try {
      const scrubbed = scrubber.scrubText(raw).text;
      return clipVerificationOutputTail(scrubbed, VERIFICATION_UI_OUTPUT_MAX_CHARS);
    } catch {
      return "[Verification output redacted: secret scrubbing failed.]";
    }
  };

  const runCommand: VerificationRunnerShape["run"] = (input) =>
    Effect.callback<VerificationExecResult>((resume) => {
      const startedAtMs = Date.now();
      const { executable, args, windowsVerbatimArguments } = resolveShellLaunch(input.command);
      const env = withUsualCommandLookup({
        ...process.env,
        ...input.env,
      });
      const tail = new TailBuffer();
      let settled = false;
      let timedOut = false;
      let cancelled = false;
      let clearEscalation: (() => void) | null = null;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

      let child: ChildProcess;
      try {
        child = spawn(executable, args, {
          cwd: input.cwd,
          env,
          stdio: ["ignore", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true,
          windowsVerbatimArguments,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        resume(
          Effect.succeed({
            exitCode: null,
            failedToStart: true,
            timedOut: false,
            cancelled: false,
            durationMs: Math.max(0, Date.now() - startedAtMs),
            outputTail: scrub(`Failed to start verification command: ${message}`),
          }),
        );
        return Effect.void;
      }

      const finish = (exitCode: number | null, failedToStart = false) => {
        if (settled) return;
        settled = true;
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        // Keep the unref'd SIGKILL escalation timer armed on timeout or cancel so
        // descendants that ignore SIGTERM after the shell closes are still reaped.
        if (!timedOut && !cancelled) {
          clearEscalation?.();
          clearEscalation = null;
        }
        resume(
          Effect.succeed({
            exitCode,
            failedToStart,
            timedOut,
            cancelled,
            durationMs: Math.max(0, Date.now() - startedAtMs),
            outputTail: scrub(tail.toString()),
          }),
        );
      };

      child.stdout?.on("data", (chunk: Buffer) => tail.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => tail.push(chunk));
      child.once("error", (error) => {
        tail.push(Buffer.from(`\n${error.message}`, "utf8"));
        finish(null, child.pid === undefined);
      });
      child.once("close", (code) => {
        finish(code);
      });

      if (input.timeoutMs > 0) {
        timeoutHandle = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          clearEscalation = terminateProcessTree(child);
        }, input.timeoutMs);
        timeoutHandle.unref();
      }

      return Effect.sync(() => {
        if (settled) return;
        cancelled = true;
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        clearEscalation = terminateProcessTree(child);
      });
    });

  // For as long as it runs: a check isn't listed anywhere as using the folder.
  const run: VerificationRunnerShape["run"] = (input) => holdWorktree(input.cwd, runCommand(input));

  const packagesMissing: VerificationRunnerShape["packagesMissing"] = (input) =>
    Effect.sync(() => checkoutLacksPackages(input));

  return { run, packagesMissing } satisfies VerificationRunnerShape;
});

export const VerificationRunnerLive = Layer.effect(VerificationRunner, makeVerificationRunner);
