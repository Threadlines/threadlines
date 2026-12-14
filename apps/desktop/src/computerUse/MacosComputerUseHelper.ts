import os from "node:os";
import type { ComputerPolicyError } from "./computerUsePolicy.ts";
import {
  NativeHelperSupervisor,
  type NativeHelperOptions,
  resolveHelperBinaryPath,
} from "./NativeHelperSupervisor.ts";

export { DEFAULT_HELPER_IDLE_TIMEOUT_MS } from "./NativeHelperSupervisor.ts";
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

export interface MacosHelperOptions extends NativeHelperOptions {
  readonly onPillEvent?: ((event: HelperPillEvent) => void) | undefined;
  readonly darwinRelease?: string | undefined;
}

export function resolveMacosHelperBinaryPath(
  input: Parameters<typeof resolveHelperBinaryPath>[1],
): string | null {
  return resolveHelperBinaryPath(HELPER_BINARY_NAME, input);
}

export class MacosComputerUseHelper extends NativeHelperSupervisor {
  private readonly mac: MacosHelperOptions;
  constructor(mac: MacosHelperOptions = {}) {
    super(mac, "macOS", HELPER_BINARY_NAME, "build-macos-computer-use.mjs");
    this.mac = mac;
  }

  protected override validate(): ComputerPolicyError | undefined {
    if ((this.mac.platform ?? process.platform) !== "darwin") {
      return {
        code: "UNSUPPORTED_PLATFORM",
        message: "Native computer use is currently available on macOS only.",
        retryable: false,
      };
    }
    if (!isSupportedMacosComputerUseDarwinRelease(this.mac.darwinRelease ?? os.release())) {
      return {
        code: "UNSUPPORTED_OS_VERSION",
        message:
          "Native Mac app control requires macOS 14 (Sonoma) or newer. Real Chrome control still works on macOS 13.",
        retryable: false,
      };
    }
    return undefined;
  }

  protected override onEvent(parsed: Record<string, unknown>): void {
    const evt = parsed.event;
    if (
      evt === "pill_stop" ||
      evt === "pill_pause" ||
      evt === "pill_resume" ||
      evt === "pill_focus_thread"
    ) {
      this.mac.onPillEvent?.({
        event: evt,
        grantId: typeof parsed.grantId === "string" ? parsed.grantId : null,
        threadId: typeof parsed.threadId === "string" ? parsed.threadId : null,
        detail: typeof parsed.detail === "string" ? parsed.detail : null,
      });
    }
  }
}
