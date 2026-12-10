/**
 * The seam between the device service and the machine (docs/design/devices.md).
 * One implementation, LocalDeviceHost: a Threadlines server has one device
 * host, its own machine. A Mac linked in Fleet shows its devices through its
 * own server.
 */
import type {
  DeviceBootError,
  DeviceForegroundApp,
  DeviceHostUnavailableError,
  DeviceOperationError,
  DevicePlatform,
  DevicePlatformAvailability,
  DeviceSummary,
  DeviceToolVersions,
} from "@threadlines/contracts";
import type { DeviceAxTreeSnapshot } from "@threadlines/shared/deviceAccessibility";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** Something went wrong starting or running the device tools; `step` says where. */
export class DeviceHostError extends Schema.TaggedError<DeviceHostError>()("DeviceHostError", {
  step: Schema.String,
  /** Words the user can act on, when there are some. */
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail ?? `Device support failed while ${this.step}.`;
  }
}

/** The running hub: where it listens and the session token it printed. Never leaves the server. */
export interface DeviceHubEndpoint {
  readonly origin: string;
  readonly token: string;
}

/** The running agent-device daemon, read from its own `daemon.json`. */
export interface AgentDeviceEndpoint {
  readonly baseUrl: string;
  readonly token: string;
  /** The agent-device CLI that talks to it. */
  readonly entryPath: string;
}

/** Discovery and lifecycle for the devices a ready host can run. */
export interface DeviceOperations {
  readonly list: Effect.Effect<
    {
      readonly devices: ReadonlyArray<DeviceSummary>;
      readonly detail: string | undefined;
      /** Platforms that could not be listed; their last known devices stay listed. */
      readonly incompletePlatforms: ReadonlyArray<DevicePlatform>;
    },
    DeviceOperationError
  >;
  /**
   * Boots the device (without preparing its stream; callers follow with `attach`
   * once ownership is recorded). Android AVDs change id when they boot (AVD
   * name to emulator serial), so `id` is authoritative; `initiatedByThreadlines`
   * is true only when this call started the boot rather than finding it running.
   */
  readonly boot: (
    device: DeviceSummary,
  ) => Effect.Effect<
    { readonly id: string; readonly initiatedByThreadlines: boolean },
    DeviceOperationError | DeviceBootError | DeviceHostUnavailableError
  >;
  /** Prepares the stream of a device that is already booted. */
  readonly attach: (device: DeviceSummary) => Effect.Effect<void, DeviceOperationError>;
  readonly shutdown: (
    device: {
      readonly id: string;
      readonly platform: DevicePlatform;
    },
    options?: { readonly timeoutMs?: number },
  ) => Effect.Effect<void, DeviceOperationError>;
  readonly screenshot: (device: DeviceSummary) => Effect.Effect<Uint8Array, DeviceOperationError>;
  /** Full accessibility tree snapshot from the running hub (iOS serve-sim `/ax` or Android serve-emu `/accessibility`). */
  readonly accessibility?: (
    device: DeviceSummary,
    options?: { readonly limit?: number },
  ) => Effect.Effect<DeviceAxTreeSnapshot, DeviceOperationError>;
  /** Best-effort foreground app lookup through the hub (iOS serve-sim `/foreground`). */
  readonly foregroundApp?: (device: DeviceSummary) => Effect.Effect<DeviceForegroundApp | null>;
}

/**
 * Identity of one running virtual-device boot:
 * - `booted`: currently running with `instance`, unique to this boot.
 * - `off`: confirmed not running.
 * - `unknown`: could not inspect reliably (auto-shutdown must leave it alone).
 */
export type BootInstanceInspection =
  | { readonly status: "booted"; readonly instance: string }
  | { readonly status: "off" }
  | { readonly status: "unknown" };

export type OwnedDeviceShutdownOutcome =
  | "shut_down"
  | "already_off"
  | "ownership_mismatch"
  | "failed";

export interface DeviceRunResult {
  readonly stdout: string;
  readonly stderr: string;
  /** 124 on timeout, 127 when it could not start. */
  readonly code: number;
  /** True when `outputMode: "truncate"` capped stdout at `maxOutputBytes`. */
  readonly stdoutTruncated?: boolean;
}

export interface DeviceHostReady {
  /** The Node.js the tools run on (Threadlines' managed one). */
  readonly nodePath: string;
  readonly hub: DeviceHubEndpoint;
  readonly devices: DeviceOperations;
  /** Runs a command with the Android SDK on PATH. Never fails: see `code`. */
  readonly run: (
    command: string,
    args: ReadonlyArray<string>,
    options?: {
      readonly timeoutMs?: number;
      readonly stdin?: string;
      readonly maxOutputBytes?: number;
      readonly outputMode?: "error" | "truncate";
    },
  ) => Effect.Effect<DeviceRunResult>;
  /** serve-sim's helper binaries, for the Tools drawer. Null where the install lacks one. */
  readonly helpers: {
    readonly serveSimAxSettings: string | null;
    readonly serveSimCli: string | null;
  };
  /**
   * Ends an agent-device session on the running daemon. Present only while
   * the daemon runs; cleanup never starts a daemon or a device.
   */
  readonly releaseAgentSession?: (session: string) => Effect.Effect<void, DeviceOperationError>;
}

export interface DeviceHostAgentReady extends DeviceHostReady {
  readonly agentDevice: AgentDeviceEndpoint;
}

export interface DeviceHostSummary {
  readonly platforms: ReadonlyArray<DevicePlatformAvailability>;
  readonly hubInstalled: boolean;
  readonly agentDeviceInstalled: boolean;
  readonly tools: DeviceToolVersions | undefined;
  readonly toolInspectionError: string | undefined;
}

export type DeviceHostPhase = "installing" | "starting";

export class DeviceHost extends Context.Service<
  DeviceHost,
  {
    readonly summary: Effect.Effect<DeviceHostSummary>;
    readonly platformAvailability: (
      platform: DevicePlatform,
    ) => Effect.Effect<DevicePlatformAvailability>;
    /** Installs (when missing) and starts the hub. */
    readonly ensureReady: (
      onPhase: (phase: DeviceHostPhase, detail?: string) => Effect.Effect<void>,
    ) => Effect.Effect<DeviceHostReady, DeviceHostError>;
    /** As `ensureReady`, and installs and starts the agent-device daemon too. */
    readonly ensureAgentReady: (
      onPhase: (phase: DeviceHostPhase, detail?: string) => Effect.Effect<void>,
    ) => Effect.Effect<DeviceHostAgentReady, DeviceHostError>;
    /** Installs the pinned version of a tool; restarts it if it was running. */
    readonly updateTool: (tool: "hub" | "agent") => Effect.Effect<void, DeviceHostError>;
    /** The running hub, without starting anything. */
    readonly current: Effect.Effect<DeviceHostReady | null>;
    /**
     * Ends an agent-device session on whatever daemon runs for this state
     * folder, this server's or one an earlier run left. Never starts one.
     * True when the session is gone (closed now, already released, or no
     * daemon runs: a daemon that is gone took its sessions with it); false when
     * a live daemon did not confirm the close, so the caller keeps its claim
     * and can try again.
     */
    readonly releaseAgentSession: (
      session: string,
      options?: { readonly timeoutMs?: number },
    ) => Effect.Effect<boolean>;
    /**
     * Stops the agent-device daemon through its own CLI. True once no daemon
     * runs for this state folder; false when one may still be running.
     */
    readonly stopAgent: (options?: { readonly timeoutMs?: number }) => Effect.Effect<boolean>;
    /**
     * Reads the current boot-instance identity of a virtual device without
     * starting the hub. Used to prove Threadlines initiated a specific boot
     * and verify it is still the same instance before automatic shutdown.
     */
    readonly inspectBootInstance: (device: {
      readonly id: string;
      readonly platform: DevicePlatform;
    }) => Effect.Effect<BootInstanceInspection>;
    /**
     * Returns true when a running Android emulator appears to have a desktop
     * window (launched outside Threadlines without `-no-window`). Optional so
     * test mocks can omit it; returns false when uncertain.
     */
    readonly isAndroidEmulatorWindowed?: (device: {
      readonly id: string;
      readonly name: string;
    }) => Effect.Effect<boolean>;
    /**
     * Shuts down a virtual device only if its live boot instance still matches
     * `bootInstance`. Uses the running hub when available, otherwise falls back
     * to `simctl shutdown` / `adb emu kill` directly without starting the hub.
     */
    readonly shutdownOwnedDevice: (
      device: {
        readonly id: string;
        readonly platform: DevicePlatform;
        readonly bootInstance: string;
      },
      options?: { readonly timeoutMs?: number },
    ) => Effect.Effect<OwnedDeviceShutdownOutcome>;
    /** Stops the hub and the daemon. */
    readonly stop: (options?: { readonly timeoutMs?: number }) => Effect.Effect<void>;
  }
>()("@threadlines/server/device/DeviceHost") {}
