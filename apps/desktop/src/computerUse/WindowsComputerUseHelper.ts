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
  "snapshot",
  "screenshot",
  "abort",
  "shutdown",
]);

export interface WindowsHelperOptions extends Omit<NativeHelperOptions, "hasActiveGrants"> {
  readonly arch?: NodeJS.Architecture;
  readonly hasActiveNativeGrants?: () => boolean;
}

export function resolveWindowsHelperBinaryPath(
  input: Parameters<typeof resolveHelperBinaryPath>[1],
): string | null {
  return resolveHelperBinaryPath(BINARY, input);
}

export class WindowsComputerUseHelper extends NativeHelperSupervisor {
  private readonly windows: WindowsHelperOptions;
  constructor(windows: WindowsHelperOptions = {}) {
    super(
      { ...windows, hasActiveGrants: windows.hasActiveNativeGrants },
      "Windows",
      BINARY,
      "build-windows-computer-use.mjs",
    );
    this.windows = windows;
  }

  protected override validate(method: string): ComputerPolicyError | undefined {
    if (!METHODS.has(method)) {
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
