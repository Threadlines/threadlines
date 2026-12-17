import { createRequire } from "node:module";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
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
  readonly launchCapable?: boolean;
  readonly launchEnabled?: boolean;
  readonly foregroundCapable?: boolean;
  readonly foreground?: boolean;
  readonly onMonitor?: (id: string, point: Electron.Point & { avoid?: Electron.Point[] }) => void;
  readonly onTakeover?: () => void;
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
  private launchEnabled: boolean;
  private launchProcess: ChildProcessWithoutNullStreams | undefined;
  private interaction: boolean;
  private foreground: boolean;
  private readonly windows: WindowsHelperOptions;
  constructor(windows: WindowsHelperOptions = {}) {
    super(
      { ...windows, hasActiveGrants: windows.hasActiveNativeGrants },
      "Windows",
      BINARY,
      "build-windows-computer-use.mjs",
    );
    this.windows = windows;
    this.launchEnabled = windows.launchCapable === true && windows.launchEnabled === true;
    this.interaction = windows.interaction === true;
    this.foreground =
      this.interaction && windows.foregroundCapable === true && windows.foreground === true;
  }

  protected override beforeDispatch(method: string, proc: ChildProcessWithoutNullStreams) {
    if (this.windows.launchCapable && this.launchProcess !== proc) {
      this.launchProcess = proc;
      // sendRpc writes synchronously. The broker processes the gate before the first request.
      if (this.launchEnabled && method !== "set_launch") void this.setLaunch(true);
    }
    if (
      !method.startsWith("foreground_") ||
      !this.foreground ||
      !proc.pid ||
      process.platform !== "win32"
    )
      return;
    // Only the process currently in front can delegate activation. If delegation
    // fails, the broker still has to verify foreground ownership before input.
    try {
      const handoff = createRequire(proc.spawnfile)("./threadlines-win32-focus.node");
      handoff(proc.pid);
    } catch {
      // Older desktop packages may lack the addon.
    }
  }

  protected override launchArgs() {
    return [...this.controlArgs(), ...(this.windows.launchCapable ? ["--launch"] : [])];
  }
  private controlArgs() {
    if (this.windows.foregroundCapable)
      return this.foreground
        ? ["--foreground"]
        : ["--foreground", this.interaction ? "--interaction" : "--managed"];
    return this.interaction ? ["--interaction"] : this.windows.managed ? ["--managed"] : [];
  }
  protected override onEvent(event: Record<string, unknown>) {
    if (
      event.event === "monitor" &&
      typeof event.overlayId === "string" &&
      typeof event.x === "number" &&
      typeof event.y === "number" &&
      Number.isSafeInteger(event.x) &&
      Number.isSafeInteger(event.y)
    )
      this.windows.onMonitor?.(event.overlayId, {
        x: event.x,
        y: event.y,
        ...(Array.isArray(event.avoid) &&
        event.avoid.length <= 13 &&
        event.avoid.every((p) => Number.isSafeInteger(p?.x) && Number.isSafeInteger(p?.y))
          ? { avoid: event.avoid }
          : {}),
      });
    if (event.event === "takeover") this.windows.onTakeover?.();
  }
  hideOverlay() {
    if (this.isRunning()) void this.sendRpc("overlay_hide", undefined, 1000);
  }
  async setLaunch(enabled: boolean) {
    this.launchEnabled = this.windows.launchCapable === true && enabled;
    if (
      this.windows.launchCapable &&
      this.isRunning() &&
      !(await this.sendRpc("set_launch", { enabled: this.launchEnabled }, 1000)).ok
    )
      await this.stop();
  }
  async cancelLaunch() {
    if (
      this.windows.launchCapable &&
      this.isRunning() &&
      !(await this.sendRpc("cancel_launch", undefined, 1000)).ok
    )
      await this.stop();
  }
  async cancelForeground() {
    if (!this.windows.foregroundCapable || !this.isRunning()) return;
    const reply = await this.sendRpc<{ released: boolean }>("cancel_foreground", undefined, 500);
    if (!reply.ok || !reply.result.released) await this.stop();
  }
  async setForeground(enabled: boolean) {
    enabled = enabled && this.windows.foregroundCapable === true && this.interaction;
    if (this.foreground === enabled) return;
    this.foreground = enabled;
    if (!this.isRunning()) return;
    const reply = await this.sendRpc<{ released: boolean }>("set_foreground", { enabled }, 1000);
    if (!reply.ok || (!enabled && !reply.result.released)) await this.stop();
  }
  async setInteraction(enabled: boolean) {
    if (!enabled && this.foreground) void this.setForeground(false);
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
      !(this.launchEnabled && ["installed_apps", "launch_info", "launch_app"].includes(method)) &&
      !(
        this.foreground &&
        this.interaction &&
        [
          "foreground_click",
          "foreground_type",
          "foreground_scroll",
          "foreground_press",
          "foreground_drag",
          "foreground_app",
        ].includes(method)
      ) &&
      !(this.interaction && ["click", "type", "scroll", "menu"].includes(method))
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
