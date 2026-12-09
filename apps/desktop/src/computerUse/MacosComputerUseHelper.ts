/**
 * On-demand supervisor for the native macOS Swift computer-use helper binary
 * (`threadlines-computer-use`).
 *
 * Lifecycle guarantees:
 * - Spawns at most one child process on demand (never a LaunchAgent or daemon).
 * - Passes `--owner-pid <process.pid>` so the Swift watchdog exits immediately
 *   even if Electron is SIGKILLed.
 * - Shuts down cleanly after 30s idle with zero active grants and zero pending calls.
 * - Multiplexes newline-delimited JSON-RPC responses and floating Stop pill events.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { ComputerOpOutcome, ComputerPolicyError } from "./computerUsePolicy.ts";

export const DEFAULT_HELPER_IDLE_TIMEOUT_MS = 30_000;
/** macOS 14 (Sonoma) corresponds to Darwin 23.x, required for SCScreenshotManager. */
export const MIN_SUPPORTED_MACOS_DARWIN_MAJOR = 23;
const HELPER_BINARY_NAME = "threadlines-computer-use";

export function isSupportedMacosComputerUseDarwinRelease(darwinRelease: string): boolean {
  const majorToken = darwinRelease.trim().split(".")[0] ?? "";
  if (!/^\d+$/u.test(majorToken)) return false;
  return Number.parseInt(majorToken, 10) >= MIN_SUPPORTED_MACOS_DARWIN_MAJOR;
}

export interface HelperPillEvent {
  readonly event: "pill_stop" | "pill_pause" | "pill_resume" | "pill_focus_thread";
  readonly grantId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly detail?: string | null | undefined;
}

export interface MacosHelperOptions {
  readonly binaryPath?: string | undefined;
  readonly resourcesPath?: string | undefined;
  readonly desktopRootDir?: string | undefined;
  readonly idleTimeoutMs?: number | undefined;
  readonly hasActiveGrants?: (() => boolean) | undefined;
  readonly onPillEvent?: ((event: HelperPillEvent) => void) | undefined;
  readonly ownerPid?: number | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly darwinRelease?: string | undefined;
}

interface PendingRpc {
  readonly resolve: (outcome: ComputerOpOutcome) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export function resolveMacosHelperBinaryPath(input: {
  readonly explicitPath?: string | undefined;
  readonly resourcesPath?: string | undefined;
  readonly desktopRootDir?: string | undefined;
}): string | null {
  if (input.explicitPath && fs.existsSync(input.explicitPath)) {
    return input.explicitPath;
  }
  const candidates: string[] = [];
  if (input.resourcesPath) {
    candidates.push(path.join(input.resourcesPath, "bin", HELPER_BINARY_NAME));
  }
  if (input.desktopRootDir) {
    candidates.push(path.join(input.desktopRootDir, "dist-native", HELPER_BINARY_NAME));
  }
  candidates.push(
    path.resolve(import.meta.dirname, "..", "..", "dist-native", HELPER_BINARY_NAME),
    path.resolve(import.meta.dirname, "..", "dist-native", HELPER_BINARY_NAME),
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export class MacosComputerUseHelper {
  private readonly options: MacosHelperOptions;
  private readonly idleTimeoutMs: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuffer = "";
  private nextCallId = 1;
  private readonly pending = new Map<string, PendingRpc>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: MacosHelperOptions = {}) {
    this.options = options;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_HELPER_IDLE_TIMEOUT_MS;
  }

  isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  getPid(): number | null {
    return this.isRunning() ? (this.child?.pid ?? null) : null;
  }

  async call<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs = 20_000,
  ): Promise<ComputerOpOutcome<T>> {
    const platform = this.options.platform ?? process.platform;
    if (platform !== "darwin") {
      return {
        ok: false,
        error: {
          code: "UNSUPPORTED_PLATFORM",
          message: "Native computer use is currently available on macOS only.",
          retryable: false,
        },
      };
    }

    const darwinRelease = this.options.darwinRelease ?? os.release();
    if (!isSupportedMacosComputerUseDarwinRelease(darwinRelease)) {
      return {
        ok: false,
        error: {
          code: "UNSUPPORTED_OS_VERSION",
          message:
            "Native Mac app control requires macOS 14 (Sonoma) or newer. Real Chrome control still works on macOS 13.",
          retryable: false,
        },
      };
    }

    const proc = this.ensureSpawned();
    if (proc === null) {
      return {
        ok: false,
        error: {
          code: "HELPER_UNAVAILABLE",
          message:
            "Native macOS computer-use helper binary is not built. Run `node apps/desktop/scripts/build-macos-computer-use.mjs`.",
          retryable: false,
        },
      };
    }

    this.clearIdleTimer();
    const id = `rpc_${this.nextCallId++}`;

    return new Promise<ComputerOpOutcome<T>>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        // Stop native input BEFORE settling TIMEOUT so the foreground lock is never
        // released while a long keystroke/drag loop is still posting CGEvents.
        void (async () => {
          if (method !== "abort" && this.isRunning()) {
            const aborted = await this.call("abort", undefined, 400);
            if (!aborted.ok) {
              await this.stop();
            }
          }
          resolve({
            ok: false,
            error: {
              code: "TIMEOUT",
              message: `macOS computer-use helper timed out after ${timeoutMs}ms on '${method}'.`,
              retryable: false,
              inspectBeforeRetry: true,
            },
          });
          this.scheduleIdleCheck();
        })();
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        resolve: resolve as (outcome: ComputerOpOutcome) => void,
        timer,
      });

      const payload =
        params === undefined
          ? JSON.stringify({ id, method })
          : JSON.stringify({ id, method, params });

      try {
        proc.stdin.write(`${payload}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({
          ok: false,
          error: {
            code: "HELPER_DISCONNECTED",
            message: `Could not write to macOS helper: ${err instanceof Error ? err.message : String(err)}`,
            retryable: true,
          },
        });
        this.scheduleIdleCheck();
      }
    });
  }

  /** Immediately interrupts any active foreground wait or drag/type loop. */
  async abortInFlight(): Promise<void> {
    if (!this.isRunning()) return;
    await this.call("abort", undefined, 2_000);
  }

  /** Stops the helper process cleanly and settles any pending calls as OUTCOME_UNKNOWN. */
  async stop(): Promise<void> {
    this.clearIdleTimer();
    const proc = this.child;
    this.child = null;
    this.stdoutBuffer = "";
    this.failAllPending({
      code: "OUTCOME_UNKNOWN",
      message: "macOS computer-use helper stopped while an operation was in flight.",
      retryable: false,
      inspectBeforeRetry: true,
    });
    if (proc === null) return;

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      if (proc.exitCode !== null) {
        finish();
        return;
      }
      proc.once("exit", finish);
      try {
        proc.stdin.end();
      } catch {
        // Ignore pipe close race.
      }
      const termTimer = setTimeout(() => {
        if (proc.exitCode === null) {
          proc.kill("SIGTERM");
        }
      }, 150);
      termTimer.unref?.();
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null) {
          proc.kill("SIGKILL");
        }
        finish();
      }, 1_100);
      killTimer.unref?.();
    });
  }

  scheduleIdleCheck(): void {
    this.clearIdleTimer();
    if (!this.isRunning()) return;
    if (this.pending.size > 0) return;
    if (this.options.hasActiveGrants?.() === true) return;
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0 && this.options.hasActiveGrants?.() !== true) {
        void this.stop();
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private ensureSpawned(): ChildProcessWithoutNullStreams | null {
    if (this.isRunning()) {
      return this.child;
    }
    const binaryPath = resolveMacosHelperBinaryPath({
      explicitPath: this.options.binaryPath,
      resourcesPath: this.options.resourcesPath,
      desktopRootDir: this.options.desktopRootDir,
    });
    if (binaryPath === null) {
      return null;
    }

    const ownerPid = this.options.ownerPid ?? process.pid;
    const proc = spawn(binaryPath, ["--owner-pid", String(ownerPid)], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = proc;
    this.stdoutBuffer = "";

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      if (this.child !== proc) return;
      this.stdoutBuffer += chunk;
      let newlineIdx = this.stdoutBuffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = this.stdoutBuffer.slice(0, newlineIdx).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
        if (line.length > 0) {
          this.handleStdoutLine(line);
        }
        newlineIdx = this.stdoutBuffer.indexOf("\n");
      }
    });

    proc.on("exit", () => {
      if (this.child !== proc) return;
      this.child = null;
      this.stdoutBuffer = "";
      this.clearIdleTimer();
      this.failAllPending({
        code: "OUTCOME_UNKNOWN",
        message: "macOS computer-use helper exited unexpectedly while an action was in flight.",
        retryable: false,
        inspectBeforeRetry: true,
      });
    });

    proc.on("error", () => {
      if (this.child !== proc) return;
      this.child = null;
      this.clearIdleTimer();
      this.failAllPending({
        code: "HELPER_UNAVAILABLE",
        message: "Could not launch macOS computer-use helper.",
        retryable: false,
      });
    });

    return proc;
  }

  private handleStdoutLine(line: string): void {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof parsed.event === "string") {
      const evt = parsed.event;
      if (
        evt === "pill_stop" ||
        evt === "pill_pause" ||
        evt === "pill_resume" ||
        evt === "pill_focus_thread"
      ) {
        this.options.onPillEvent?.({
          event: evt,
          grantId: typeof parsed.grantId === "string" ? parsed.grantId : null,
          threadId: typeof parsed.threadId === "string" ? parsed.threadId : null,
          detail: typeof parsed.detail === "string" ? parsed.detail : null,
        });
      }
      return;
    }

    if (typeof parsed.id === "string") {
      const entry = this.pending.get(parsed.id);
      if (entry === undefined) return;
      this.pending.delete(parsed.id);
      clearTimeout(entry.timer);
      if (parsed.ok === true) {
        entry.resolve({ ok: true, result: parsed.result });
      } else {
        const err = (parsed.error ?? {}) as Partial<ComputerPolicyError>;
        entry.resolve({
          ok: false,
          error: {
            code: typeof err.code === "string" ? err.code : "INTERNAL_ERROR",
            message: typeof err.message === "string" ? err.message : "Helper returned an error.",
            retryable: Boolean(err.retryable),
          },
        });
      }
      this.scheduleIdleCheck();
    }
  }

  private failAllPending(error: ComputerPolicyError): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve({ ok: false, error });
    }
  }
}
