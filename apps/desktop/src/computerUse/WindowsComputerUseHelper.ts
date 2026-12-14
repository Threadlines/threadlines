import type { ComputerPolicyError } from "./computerUsePolicy.ts";
import {
  NativeHelperSupervisor,
  type NativeHelperOptions,
  resolveHelperBinaryPath,
} from "./NativeHelperSupervisor.ts";

const BINARY = "threadlines-computer-use.exe";
const METHODS = new Set([
  "probe",
  "apps",
  "app_windows",
  "window_info",
  "snapshot",
  "screenshot",
  "abort",
  "shutdown",
]);

export interface WindowsHelperOptions extends Omit<NativeHelperOptions, "hasActiveGrants"> {
  readonly interaction?: boolean;
  readonly managed?: boolean;
  readonly arch?: NodeJS.Architecture;
  readonly hasActiveNativeGrants?: () => boolean;
}

export function resolveWindowsHelperBinaryPath(
  input: Parameters<typeof resolveHelperBinaryPath>[1],
): string | null {
  return resolveHelperBinaryPath(BINARY, input);
}

export class WindowsComputerUseHelper extends NativeHelperSupervisor {
  private interaction: boolean;
  private readonly windows: WindowsHelperOptions;
  constructor(windows: WindowsHelperOptions = {}) {
    super(
      { ...windows, hasActiveGrants: windows.hasActiveNativeGrants },
      "Windows",
      BINARY,
      "build-windows-computer-use.mjs",
    );
    this.windows = windows;
    this.interaction = windows.interaction === true;
  }

  protected override launchArgs() {
    return this.interaction ? ["--interaction"] : this.windows.managed ? ["--managed"] : [];
  }
  async setInteraction(enabled: boolean) {
    if (this.interaction === enabled) return;
    this.interaction = enabled;
    if (!this.isRunning()) return;
    // This RPC queues behind reads with a 20s deadline. The local gate
    // closes synchronously, so a slow capture need not lose its window IDs.
    if (!this.windows.managed || !(await this.sendRpc("set_interaction", { enabled }, 22_000)).ok)
      await this.stop();
  }

  protected override validate(method: string): ComputerPolicyError | undefined {
    if (
      !METHODS.has(method) &&
      !(this.interaction && ["click", "type", "scroll"].includes(method))
    ) {
      return {
        code: "UNSUPPORTED_ACTION",
        message: "Windows app inspection is read-only.",
        retryable: false,
      };
    }
    if (
      (this.windows.platform ?? process.platform) !== "win32" ||
      (this.windows.arch ?? process.arch) !== "x64"
    ) {
      return {
        code: "UNSUPPORTED_PLATFORM",
        message: "Windows app inspection requires Windows x64.",
        retryable: false,
      };
    }
    return undefined;
  }
}
