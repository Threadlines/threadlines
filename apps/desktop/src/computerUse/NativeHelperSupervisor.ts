import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { ComputerOpOutcome, ComputerPolicyError } from "./computerUsePolicy.ts";

export const DEFAULT_HELPER_IDLE_TIMEOUT_MS = 30_000;

export interface NativeHelperOptions {
  readonly onWorkerReset?: () => void;
  readonly binaryPath?: string | undefined;
  readonly resourcesPath?: string | undefined;
  readonly desktopRootDir?: string | undefined;
  readonly idleTimeoutMs?: number | undefined;
  readonly hasActiveGrants?: (() => boolean) | undefined;
  readonly ownerPid?: number | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

interface PendingRpc {
  readonly resolve: (outcome: ComputerOpOutcome) => void;
  readonly timer?: ReturnType<typeof setTimeout>;
}

export function resolveHelperBinaryPath(
  binaryName: string,
  input: {
    readonly explicitPath?: string | undefined;
    readonly resourcesPath?: string | undefined;
    readonly desktopRootDir?: string | undefined;
  },
): string | null {
  if (input.explicitPath && fs.existsSync(input.explicitPath)) {
    return input.explicitPath;
  }
  const candidates: string[] = [];
  if (input.resourcesPath) {
    candidates.push(path.join(input.resourcesPath, "bin", binaryName));
  }
  if (input.desktopRootDir) {
    candidates.push(path.join(input.desktopRootDir, "dist-native", binaryName));
  }
  candidates.push(
    path.resolve(import.meta.dirname, "..", "..", "dist-native", binaryName),
    path.resolve(import.meta.dirname, "..", "dist-native", binaryName),
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

/** One line per request or reply. The desktop owns the only child and all timers. */
export abstract class NativeHelperSupervisor {
  protected abstract validate(method: string): ComputerPolicyError | undefined;
  protected onEvent(_event: Record<string, unknown>): void {}
  private readonly idleTimeoutMs: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuffer = "";
  private foregroundBroker = false;
  private releasing: Promise<void> | null = null;
  private nextCallId = 1;
  private readonly pending = new Map<string, PendingRpc>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly options: NativeHelperOptions;
  private readonly system: string;
  private readonly binaryName: string;
  private readonly buildScript: string;

  constructor(
    options: NativeHelperOptions,
    system: string,
    binaryName: string,
    buildScript: string,
  ) {
    this.options = options;
    this.system = system;
    this.binaryName = binaryName;
    this.buildScript = buildScript;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_HELPER_IDLE_TIMEOUT_MS;
  }

  isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  getPid(): number | null {
    return this.isRunning() ? (this.child?.pid ?? null) : null;
  }

  protected launchArgs(): string[] {
    return [];
  }

  async call<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs = 20_000,
  ): Promise<ComputerOpOutcome<T>> {
    const error = this.validate(method);
    if (error) return { ok: false, error };
    return this.sendRpc<T>(method, params, timeoutMs);
  }

  protected beforeDispatch?(method: string, proc: ChildProcessWithoutNullStreams): void;

  protected async sendRpc<T>(
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<ComputerOpOutcome<T>> {
    if (this.releasing)
      return {
        ok: false,
        error: {
          code: "ABORTED",
          message: "Windows foreground control is stopping.",
          retryable: false,
        },
      };
    const proc = this.ensureSpawned();
    if (proc === null) {
      return {
        ok: false,
        error: {
          code: "HELPER_UNAVAILABLE",
          message: `Native ${this.system} computer-use helper binary is not built. Run \`node apps/desktop/scripts/${this.buildScript}\`.`,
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
          const foreground = this.foregroundBroker && method.startsWith("foreground_");
          if (
            (this.system !== "Windows" || method !== "overlay_hide") &&
            method !== "abort" &&
            method !== "cancel_foreground" &&
            this.isRunning()
          ) {
            const aborted = foreground
              ? await this.sendRpc<{ released: boolean }>("cancel_foreground", undefined, 400)
              : await this.call("abort", undefined, 400);
            if (!foreground) this.options.onWorkerReset?.();
            if (
              !aborted.ok ||
              (foreground && (aborted.result as { released?: boolean })?.released !== true)
            ) {
              await this.stop();
            }
          }
          resolve({
            ok: false,
            error: {
              code: foreground ? "OUTCOME_UNKNOWN" : "TIMEOUT",
              message: `${this.system} computer-use helper timed out after ${timeoutMs}ms on '${method}'.`,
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
        this.beforeDispatch?.(method, proc);
        proc.stdin.write(`${payload}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({
          ok: false,
          error: {
            code: "HELPER_DISCONNECTED",
            message: `Could not write to ${this.system} helper: ${err instanceof Error ? err.message : String(err)}`,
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
    if (!this.foregroundBroker) return this.stopProcess();
    this.releasing ??= this.stopProcess().finally(() => {
      this.releasing = null;
    });
    return this.releasing;
  }

  private async stopProcess(): Promise<void> {
    this.clearIdleTimer();
    const proc = this.child;
    if (proc && this.foregroundBroker) {
      // Windows terminates a process immediately on SIGTERM. Give the broker
      // a chance to release its synthetic input before any forced shutdown.
      await new Promise<void>((resolve) => {
        const id = `shutdown_${this.nextCallId++}`;
        const finish = () => {
          clearTimeout(timer);
          this.pending.delete(id);
          proc.off("exit", finish);
          resolve();
        };
        // A negative acknowledgement still needs the original exit deadline.
        // Keep this timer separate from the one cleared on any RPC reply.
        const timer = setTimeout(finish, 2_000);
        this.pending.set(id, {
          resolve: (reply) => {
            if (reply.ok && (reply.result as { released?: boolean })?.released === true) finish();
          },
        });
        proc.once("exit", finish);
        proc.stdin.end(JSON.stringify({ id, method: "shutdown" }) + "\n");
      });
      this.clearIdleTimer();
      if (proc !== this.child) return;
    }
    this.child = null;
    this.stdoutBuffer = "";
    this.failAllPending({
      code: "OUTCOME_UNKNOWN",
      message: `${this.system} computer-use helper stopped while an operation was in flight.`,
      retryable: false,
      inspectBeforeRetry: true,
    });
    if (proc === null) return;
    this.options.onWorkerReset?.();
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
    const binaryPath = resolveHelperBinaryPath(this.binaryName, {
      explicitPath: this.options.binaryPath,
      resourcesPath: this.options.resourcesPath,
      desktopRootDir: this.options.desktopRootDir,
    });
    if (binaryPath === null) {
      return null;
    }

    const ownerPid = this.options.ownerPid ?? process.pid;
    const args = this.launchArgs();
    this.foregroundBroker = this.system === "Windows" && args.includes("--foreground");
    const proc = spawn(binaryPath, ["--owner-pid", String(ownerPid), ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = proc;
    this.stdoutBuffer = "";

    // Pipe errors may arrive asynchronously after a worker crash.
    proc.stdin.on("error", () => {
      if (this.child === proc) void this.stop();
    });
    proc.stderr.resume();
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
      this.options.onWorkerReset?.();
      this.stdoutBuffer = "";
      this.clearIdleTimer();
      this.failAllPending({
        code: "OUTCOME_UNKNOWN",
        message: `${this.system} computer-use helper exited unexpectedly while an action was in flight.`,
        retryable: false,
        inspectBeforeRetry: true,
      });
    });

    proc.on("error", () => {
      if (this.child !== proc) return;
      this.child = null;
      this.options.onWorkerReset?.();
      this.clearIdleTimer();
      this.failAllPending({
        code: "HELPER_UNAVAILABLE",
        message: `Could not launch ${this.system} computer-use helper.`,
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

    if (this.foregroundBroker && parsed.userTookControl === true)
      this.onEvent({ event: "takeover" });
    if (typeof parsed.event === "string") {
      this.onEvent(parsed);
      return;
    }

    if (typeof parsed.id === "string") {
      const entry = this.pending.get(parsed.id);
      if (entry === undefined) {
        // A timed-out foreground verification may outlive its caller. Only
        // invalidate window IDs if the broker actually lost the MTA worker.
        if (this.foregroundBroker && parsed.workerReset === true) this.options.onWorkerReset?.();
        return;
      }
      this.pending.delete(parsed.id);
      clearTimeout(entry.timer);
      if (parsed.ok === true) {
        entry.resolve({ ok: true, result: parsed.result });
      } else {
        const err = (parsed.error ?? {}) as Partial<ComputerPolicyError>;
        if (
          parsed.workerReset === true ||
          (parsed.workerReset !== false &&
            ["ABORTED", "TIMEOUT", "HELPER_DISCONNECTED"].includes(err.code ?? ""))
        )
          this.options.onWorkerReset?.();
        entry.resolve({
          ok: false,
          error: {
            code: typeof err.code === "string" ? err.code : "INTERNAL_ERROR",
            message: typeof err.message === "string" ? err.message : "Helper returned an error.",
            retryable: Boolean(err.retryable),
            ...(err.inspectBeforeRetry === true ? { inspectBeforeRetry: true } : {}),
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
