/**
 * Simulators and emulators on this server's machine (docs/design/devices.md).
 * Ported from T3 Code's DeviceService with one host per server.
 *
 * Owns the state clients subscribe to (`DeviceServiceState`), the sessions
 * threads hold on devices, and the agent's way in (`agentOpen`). Nothing
 * installs or starts until a client or an agent asks, and only after the
 * matching setting: the hub after "Use devices", agent-device after "Agents
 * can use devices".
 *
 * Sessions survive a crash. `<stateDir>/device/claims.json` records each one
 * before it is reported open and drops it on close; the next server loads
 * them back, and DeviceThreadReactor releases those whose thread was put away
 * while it was down. Virtual devices booted by Threadlines are tracked with
 * their live boot-instance identity so they shut down automatically after 15
 * minutes with no open viewer or active claiming turn, on server exit, and
 * when "Use devices" turns off. Simulators the user booted outside Threadlines
 * are never shut down automatically.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  type DeviceActionInput,
  type DeviceAgentActivity,
  type DeviceBootError,
  DeviceChannelError,
  type DeviceCloseInput,
  type DeviceDetail,
  type DeviceDetailInput,
  type DeviceError,
  DeviceHostUnavailableError,
  type DeviceId,
  type DeviceLogsInput,
  type DeviceLogsResult,
  DeviceNotFoundError,
  DeviceOperationError,
  type DeviceOpenInput,
  type DevicePlatform,
  DevicePlatformUnavailableError,
  type DeviceServiceState,
  DeviceSession,
  type DeviceShutdownInput,
  type DeviceSummary,
  type DeviceToolElementsResult,
  type DeviceToolInfoResult,
  type DeviceToolLogsResult,
  type ThreadId,
} from "@threadlines/contracts";
import { filterDeviceAxSnapshot } from "@threadlines/shared/deviceAccessibility";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import { ServerConfig } from "../config.ts";
import { mcpDeviceActivityEndpointUrl } from "../mcp/McpHttpServer.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { AnalyticsService } from "../telemetry/Services/AnalyticsService.ts";
import {
  type AgentDeviceActivityConfig,
  agentDeviceLauncherKey,
  bindAgentDeviceLauncher,
  pruneAgentDeviceLaunchers,
  refreshAgentDeviceLauncherActivity,
} from "./AgentDeviceShim.ts";
import {
  agentDeviceConfigPath,
  agentDeviceSession,
  writeAgentDeviceConfig,
} from "./AgentDeviceTarget.ts";
import { readAndroidForegroundApp, readDeviceDetail, runDeviceAction } from "./DeviceActions.ts";
import { readDeviceLogs } from "./DeviceLogs.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { deviceStateDir } from "./DeviceToolchain.ts";
import * as LocalDeviceHost from "./LocalDeviceHost.ts";

export interface DeviceScreenshot {
  readonly device: DeviceSummary;
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
}

/** What `device_open` hands an agent: the device and the launcher bound to it. */
export interface DeviceAgentOpened {
  readonly device: DeviceSummary;
  readonly session: DeviceSession;
  /** Absolute path of the `agent-device` launcher for this thread and device. */
  readonly command: string;
  readonly agentSession: string;
  /** True when an attached Android emulator is running with an external desktop window. */
  readonly windowedEmulator?: boolean | undefined;
}

/** How long a Threadlines-booted virtual device stays up after viewers and turns stop. */
export const DEVICE_IDLE_SHUTDOWN_MS = 15 * 60 * 1000;
/** How long a running launcher command holds its live status without a heartbeat (recovers from SIGKILL). */
export const DEVICE_AGENT_ACTIVITY_LEASE_MS = 60_000;
/** How long the last finished agent device action remains as "recent" before clearing. */
export const DEVICE_AGENT_ACTIVITY_RECENT_MS = 5_000;

const AGENT_DEVICE_COMMAND_LABELS: Readonly<Record<string, string>> = {
  open: "opening app",
  close: "closing app",
  snapshot: "reading screen",
  press: "tapping",
  tap: "tapping",
  click: "tapping",
  longpress: "pressing",
  fill: "typing",
  type: "typing",
  swipe: "scrolling",
  scroll: "scrolling",
  back: "pressing Back",
  home: "pressing Home",
  "app-switcher": "opening app switcher",
  recents: "opening Recents",
  alert: "handling alert",
  settings: "changing settings",
  screenshot: "taking screenshot",
  record: "recording screen",
  install: "installing app",
  apps: "listing apps",
  wait: "waiting",
};

/** Short human-readable phrase for an `agent-device` CLI subcommand (never reads arguments). */
export const describeAgentDeviceCommand = (command: string): string => {
  const normalized = command.trim().toLowerCase();
  const known = AGENT_DEVICE_COMMAND_LABELS[normalized];
  if (known !== undefined) return known;
  const safe = normalized.replace(/[^a-z0-9_-]/g, "").slice(0, 32);
  return safe.length > 0 ? `running ${safe}` : "using device";
};

export interface DeviceAgentActivityReport {
  readonly phase: "start" | "heartbeat" | "end";
  readonly command: string;
  readonly runId: string;
}

/** A session as claims.json keeps it: with the agent-device session it may hold. */
const DeviceClaim = Schema.Struct({
  ...DeviceSession.fields,
  agentSession: Schema.String,
});
type DeviceClaim = typeof DeviceClaim.Type;

/** A virtual device boot that Threadlines initiated, with proof of its boot instance. */
const BootedDeviceRecord = Schema.Struct({
  deviceId: Schema.String,
  platform: Schema.Literals(["ios", "android"]),
  bootInstance: Schema.String,
  bootedAt: Schema.String,
  lastActiveAt: Schema.String,
});
type BootedDeviceRecord = typeof BootedDeviceRecord.Type;

const ClaimsFile = Schema.Struct({
  version: Schema.Literal(1),
  claims: Schema.Array(DeviceClaim),
  /** agent-device sessions whose close the daemon did not confirm: tried again later. */
  pendingReleases: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed([] as ReadonlyArray<string>)),
  ),
  /** Device each pending agent-device release belongs to, so auto-shutdown waits for it. */
  pendingReleaseDevices: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** Virtual devices whose current boot was started by Threadlines. */
  bootedDevices: Schema.optional(Schema.Array(BootedDeviceRecord)),
});
const decodeClaimsFile = Schema.decodeUnknownEffect(Schema.fromJsonString(ClaimsFile));
const encodeClaimsFile = Schema.encodeUnknownEffect(Schema.fromJsonString(ClaimsFile));

export interface DeviceServiceShape {
  readonly state: Effect.Effect<DeviceServiceState>;
  /** The state now and after every change. */
  readonly stream: Stream.Stream<DeviceServiceState>;
  /** The devices; with `refresh`, asks the hub again (starting it). */
  readonly list: (input: {
    readonly refresh?: boolean | undefined;
  }) => Effect.Effect<DeviceServiceState, DeviceError>;
  readonly updateTool: (tool: "hub" | "agent") => Effect.Effect<DeviceServiceState, DeviceError>;
  readonly open: (
    input: DeviceOpenInput,
    openedBy?: "user" | "agent",
  ) => Effect.Effect<DeviceSession, DeviceError>;
  readonly close: (input: DeviceCloseInput) => Effect.Effect<void, DeviceError>;
  readonly shutdown: (input: DeviceShutdownInput) => Effect.Effect<void, DeviceError>;
  readonly detail: (input: DeviceDetailInput) => Effect.Effect<DeviceDetail, DeviceError>;
  readonly action: (input: DeviceActionInput) => Effect.Effect<DeviceDetail, DeviceError>;
  readonly logs: (input: DeviceLogsInput) => Effect.Effect<DeviceLogsResult, DeviceError>;
  readonly screenshot: (deviceId: DeviceId) => Effect.Effect<DeviceScreenshot, DeviceError>;
  /** Takes a screenshot on behalf of an agent, publishing live agent activity for the thread. */
  readonly agentScreenshot: (
    threadId: ThreadId,
    deviceId: DeviceId,
  ) => Effect.Effect<DeviceScreenshot, DeviceError>;
  /** Reads device status/settings on behalf of an agent, publishing live agent activity. */
  readonly agentInfo: (
    threadId: ThreadId,
    deviceId: DeviceId,
  ) => Effect.Effect<DeviceToolInfoResult, DeviceError>;
  /** Reads the live accessibility tree on behalf of an agent, publishing live agent activity. */
  readonly agentElements: (
    threadId: ThreadId,
    input: {
      readonly deviceId: DeviceId;
      readonly search?: string | undefined;
      readonly limit?: number | undefined;
    },
  ) => Effect.Effect<DeviceToolElementsResult, DeviceError>;
  /** Reads filtered device logs on behalf of an agent, publishing live agent activity. */
  readonly agentLogs: (
    threadId: ThreadId,
    input: DeviceLogsInput,
  ) => Effect.Effect<DeviceToolLogsResult, DeviceError>;
  /** Runs a typed device control action on behalf of an agent, publishing live agent activity. */
  readonly agentAction: (
    threadId: ThreadId,
    input: DeviceActionInput,
  ) => Effect.Effect<DeviceToolInfoResult, DeviceError>;
  /**
   * Accepts a loopback activity heartbeat from a bound `agent-device` launcher.
   * Returns false when the token is unknown or agent device access is off.
   */
  readonly reportAgentActivity: (
    token: string,
    report: DeviceAgentActivityReport,
  ) => Effect.Effect<boolean>;
  /** Records the server's bound loopback port and refreshes surviving launchers' activity files. */
  readonly bindActivityPort: (port: number) => Effect.Effect<void>;
  /**
   * An agent opens a device: agent tools readied, the device opened for the
   * thread (`openedBy: "agent"`), and a launcher bound to them.
   */
  readonly agentOpen: (input: {
    readonly threadId: ThreadId;
    readonly deviceId: DeviceId;
    readonly platform: DevicePlatform;
    /** Skip the initial listing when the caller just refreshed devices. */
    readonly alreadyListed?: boolean;
  }) => Effect.Effect<DeviceAgentOpened, DeviceError>;
  /** Every session a thread holds, oldest first. */
  readonly sessionsForThread: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<DeviceSession>>;
  /** The running hub, for the device channel. Never starts it. */
  readonly currentHub: Effect.Effect<DeviceHost.DeviceHubEndpoint | null>;
  /** A thread was archived, deleted or moved: its sessions end; Threadlines-booted devices reap once idle. */
  readonly releaseThread: (threadId: ThreadId) => Effect.Effect<void>;
  /**
   * Holds a viewer channel lease on `deviceId` for the channel's scope. Refuses
   * while `deviceId` is shutting down, and bumps activity on both open and close.
   */
  readonly acquireChannel: (
    deviceId: DeviceId,
  ) => Effect.Effect<void, DeviceChannelError, Scope.Scope>;
  /** Marks any Threadlines-booted devices claimed by `threadId` as active now (e.g. turn ended). */
  readonly touchThreadDevices: (threadId: ThreadId) => Effect.Effect<void>;
  /**
   * Shuts down any Threadlines-booted virtual device with no open channels, no
   * active claiming thread, no unresolved agent release, and idle past the timeout.
   */
  readonly reapIdleBootedDevices: (
    isThreadActive: (threadId: ThreadId) => Effect.Effect<boolean>,
  ) => Effect.Effect<void>;
}

export class DeviceService extends Context.Service<DeviceService, DeviceServiceShape>()(
  "@threadlines/server/device/DeviceService",
) {}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_END = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

/** The one complete PNG in `bytes` (from its signature to its IEND chunk), with its size. */
export const extractPng = (
  bytes: Uint8Array,
): { readonly png: Uint8Array; readonly width: number; readonly height: number } | undefined => {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const start = buffer.indexOf(Buffer.from(PNG_SIGNATURE));
  if (start < 0) return undefined;
  const end = buffer.indexOf(PNG_END, start);
  if (end < 0 || end - start < 24) return undefined;
  const png = new Uint8Array(buffer.subarray(start, end + PNG_END.length));
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  if (view.getUint32(12) !== 0x49484452) return undefined;
  return { png, width: view.getUint32(16), height: view.getUint32(20) };
};

const sameSession = (
  a: { readonly threadId: ThreadId; readonly deviceId: DeviceId },
  b: { readonly threadId: ThreadId; readonly deviceId: DeviceId },
) => a.threadId === b.threadId && a.deviceId === b.deviceId;

const agentTargetArgs = (device: DeviceSummary): ReadonlyArray<string> =>
  device.platform === "ios"
    ? ["--platform", "ios", "--udid", device.id]
    : ["--platform", "android", "--serial", device.id];

const hostUnavailable = (error: DeviceHost.DeviceHostError) =>
  new DeviceHostUnavailableError({ reason: error.message });

const deviceKey = (deviceId: string) => deviceId.toUpperCase();

export interface DeviceServiceOptions {
  readonly idleShutdownMs?: number;
  readonly agentActivityLeaseMs?: number;
  readonly agentActivityRecentMs?: number;
}

export const makeWithOptions = (options?: DeviceServiceOptions) =>
  Effect.gen(function* () {
    const idleShutdownMs = Math.max(1, options?.idleShutdownMs ?? DEVICE_IDLE_SHUTDOWN_MS);
    const agentActivityLeaseMs = Math.max(
      1,
      options?.agentActivityLeaseMs ?? DEVICE_AGENT_ACTIVITY_LEASE_MS,
    );
    const agentActivityRecentMs = Math.max(
      1,
      options?.agentActivityRecentMs ?? DEVICE_AGENT_ACTIVITY_RECENT_MS,
    );
    const host = yield* DeviceHost.DeviceHost;
    const settings = yield* ServerSettingsService;
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const scope = yield* Scope.Scope;
    const analytics = yield* Effect.serviceOption(AnalyticsService);
    const stateDir = config.stateDir;
    const claimsPath = path.join(deviceStateDir(path, stateDir), "claims.json");
    const services = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );

    const readDeviceSettings = settings.getSettings.pipe(
      Effect.map((value) => ({
        enabled: value.enableDevices,
        agentAccessEnabled: value.agentDeviceAccess,
      })),
      Effect.mapError(
        () => new DeviceOperationError({ operation: "settings", reason: "settings_failed" }),
      ),
    );
    const initialSettings = yield* readDeviceSettings.pipe(
      Effect.orElseSucceed(() => ({ enabled: false, agentAccessEnabled: false })),
    );

    // Claims a previous run left. A file that can't be read is kept as it is and treated as none.
    const loaded = yield* fs.readFileString(claimsPath).pipe(
      Effect.flatMap(decodeClaimsFile),
      Effect.catch(() =>
        Effect.succeed({
          claims: [] as ReadonlyArray<DeviceClaim>,
          pendingReleases: [] as ReadonlyArray<string>,
          pendingReleaseDevices: undefined as Readonly<Record<string, string>> | undefined,
          bootedDevices: undefined as ReadonlyArray<BootedDeviceRecord> | undefined,
        }),
      ),
    );
    // What claims.json holds. Changed only once the file says the same, so a
    // failed write never leaves memory and disk telling different stories.
    let claims: ReadonlyMap<string, DeviceClaim> = new Map(
      loaded.claims.map((claim) => [claim.agentSession, claim]),
    );
    let pendingReleases: ReadonlySet<string> = new Set(loaded.pendingReleases);
    let pendingReleaseDevices: ReadonlyMap<string, DeviceId> = new Map(
      Object.entries(loaded.pendingReleaseDevices ?? {}).filter(([name]) =>
        pendingReleases.has(name),
      ),
    );
    let bootedDevices: ReadonlyMap<string, BootedDeviceRecord> = new Map(
      (loaded.bootedDevices ?? []).map((record) => [deviceKey(record.deviceId), record]),
    );
    const activeChannels = new Map<string, number>();
    const lastActivityMs = new Map<string, number>();
    for (const [key, record] of bootedDevices) {
      const parsed = Date.parse(record.lastActiveAt);
      if (Number.isFinite(parsed)) lastActivityMs.set(key, parsed);
    }
    /** Devices currently reserved for shutdown; opens wait on the deferred and channels/RPCs refuse. */
    const shuttingDown = new Map<string, Deferred.Deferred<void>>();
    /** In-flight cold boots keyed by normalized device id so concurrent opens share one boot. */
    const inFlightBoots = new Map<
      string,
      Deferred.Deferred<
        { readonly bootedId: string; readonly recorded: boolean },
        DeviceOperationError | DeviceBootError | DeviceHostUnavailableError
      >
    >();

    const bootedIds = () => [...bootedDevices.values()].map((record) => record.deviceId);

    const claimsLock = yield* Semaphore.make(1);
    const saveClaims = (update: {
      readonly claims?: ReadonlyMap<string, DeviceClaim>;
      readonly pendingReleases?: ReadonlySet<string>;
      readonly pendingReleaseDevices?: ReadonlyMap<string, DeviceId>;
      readonly bootedDevices?: ReadonlyMap<string, BootedDeviceRecord>;
    }) =>
      Effect.gen(function* () {
        const nextClaims = update.claims ?? claims;
        const nextPending = update.pendingReleases ?? pendingReleases;
        const rawPendingDevices = update.pendingReleaseDevices ?? pendingReleaseDevices;
        const nextPendingDevices = new Map(
          [...rawPendingDevices.entries()].filter(([name]) => nextPending.has(name)),
        );
        const nextBooted = update.bootedDevices ?? bootedDevices;
        const pendingDeviceRecord = Object.fromEntries(nextPendingDevices);
        const bootedList = [...nextBooted.values()];
        const contents = yield* encodeClaimsFile({
          version: 1,
          claims: [...nextClaims.values()],
          pendingReleases: [...nextPending],
          ...(Object.keys(pendingDeviceRecord).length > 0
            ? { pendingReleaseDevices: pendingDeviceRecord }
            : {}),
          ...(bootedList.length > 0 ? { bootedDevices: bootedList } : {}),
        });
        yield* writeFileStringAtomically({ filePath: claimsPath, contents }).pipe(services);
        claims = nextClaims;
        pendingReleases = nextPending;
        pendingReleaseDevices = nextPendingDevices;
        bootedDevices = nextBooted;
      }).pipe(
        Effect.mapError(
          () => new DeviceOperationError({ operation: "save claim", reason: "settings_failed" }),
        ),
      );
    /** Changes the claims under their lock, from the latest ones. */
    const changeClaims = (
      change: (current: {
        readonly claims: ReadonlyMap<string, DeviceClaim>;
        readonly pendingReleases: ReadonlySet<string>;
        readonly pendingReleaseDevices: ReadonlyMap<string, DeviceId>;
        readonly bootedDevices: ReadonlyMap<string, BootedDeviceRecord>;
      }) => {
        readonly claims?: ReadonlyMap<string, DeviceClaim>;
        readonly pendingReleases?: ReadonlySet<string>;
        readonly pendingReleaseDevices?: ReadonlyMap<string, DeviceId>;
        readonly bootedDevices?: ReadonlyMap<string, BootedDeviceRecord>;
      },
    ) =>
      claimsLock.withPermit(
        Effect.suspend(() =>
          saveClaims(change({ claims, pendingReleases, pendingReleaseDevices, bootedDevices })),
        ),
      );

    /**
     * Ends every agent-device session on the pending list that the daemon now
     * confirms. A session the daemon would not close stays listed, so the next
     * close, agent tools starting, or the next server tries again.
     */
    const retryPendingReleasesWith = (options?: {
      readonly timeoutMs?: number;
      readonly batchBudgetMs?: number;
    }) =>
      Effect.suspend(() => {
        const names = [...pendingReleases];
        if (names.length === 0) return Effect.void;
        const done = new Set<string>();
        const releaseBatch = Effect.forEach(
          names,
          (name) =>
            host
              .releaseAgentSession(name, options)
              .pipe(
                Effect.tap((confirmed) =>
                  confirmed ? Effect.sync(() => done.add(name)) : Effect.void,
                ),
              ),
          { concurrency: 4, discard: true },
        );
        const bounded =
          options?.batchBudgetMs !== undefined
            ? releaseBatch.pipe(Effect.timeoutOption(Duration.millis(options.batchBudgetMs)))
            : releaseBatch;
        return bounded.pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (done.size === 0) return Effect.void;
              return changeClaims((current) => ({
                pendingReleases: new Set(
                  [...current.pendingReleases].filter((name) => !done.has(name)),
                ),
                pendingReleaseDevices: new Map(
                  [...current.pendingReleaseDevices.entries()].filter(([name]) => !done.has(name)),
                ),
              }));
            }),
          ),
          Effect.catch((error) =>
            Effect.logWarning("Could not save device claims", { detail: error.message }),
          ),
        );
      });
    const retryPendingReleases = retryPendingReleasesWith();

    /**
     * True when `deviceId` (or an unattributed legacy entry) still awaits daemon
     * confirmation for a session close. Automatic shutdown waits until this clears.
     */
    const hasPendingReleaseFor = (deviceId: DeviceId): boolean => {
      const targetKey = deviceKey(deviceId);
      for (const session of pendingReleases) {
        const mapped = pendingReleaseDevices.get(session);
        if (mapped === undefined || deviceKey(mapped) === targetKey) return true;
      }
      return false;
    };

    const toSession = ({ agentSession: _agentSession, ...session }: DeviceClaim): DeviceSession =>
      session;

    const initialSummary = yield* host.summary;
    // Every state is a whole snapshot, so a subscriber that stops reading needs
    // only the newest: older ones slide out instead of piling up in memory.
    const statePubSub = yield* PubSub.sliding<DeviceServiceState>(2);
    const stateRef = yield* SynchronizedRef.make<DeviceServiceState>({
      enabled: initialSettings.enabled,
      agentAccessEnabled: initialSettings.agentAccessEnabled,
      hostStatus: initialSettings.enabled ? "idle" : "disabled",
      platforms: initialSummary.platforms,
      incompletePlatforms: [],
      ...(initialSummary.tools ? { tools: initialSummary.tools } : {}),
      ...(initialSummary.toolInspectionError
        ? { toolInspectionError: initialSummary.toolInspectionError }
        : {}),
      hubInstalled: initialSummary.hubInstalled,
      agentDeviceInstalled: initialSummary.agentDeviceInstalled,
      devices: [],
      sessions: [...claims.values()].map(toSession),
      bootedByThreadlinesIds: bootedIds(),
      bootingDevices: [],
      agentActivity: [],
      revision: 0,
    });
    const lifecycleLock = yield* Semaphore.make(1);
    const launcherLock = yield* Semaphore.make(1);
    const activityLock = yield* Semaphore.make(1);

    const publish = (update: (state: DeviceServiceState) => DeviceServiceState) =>
      SynchronizedRef.modifyEffect(stateRef, (state) => {
        const next = { ...update(state), revision: state.revision + 1 };
        return PubSub.publish(statePubSub, next).pipe(Effect.as([next, next] as const));
      }).pipe(Effect.uninterruptible);

    const currentState = SynchronizedRef.get(stateRef);

    // ── Agent device activity & per-session launcher credentials ──────────
    let activityPort: number | null = config.port > 0 ? config.port : null;
    let activitySequence = 0;
    let activityLeaseNonce = 0;
    const sessionActivityKey = (threadId: ThreadId, deviceId: DeviceId) =>
      `${threadId}\u0000${deviceKey(deviceId)}`;
    const activityTokens = new Map<
      string,
      { readonly threadId: ThreadId; readonly deviceId: DeviceId; readonly key: string }
    >();
    const tokenBySessionKey = new Map<string, string>();
    const activityRuns = new Map<
      string,
      {
        readonly threadId: ThreadId;
        deviceId: DeviceId;
        readonly inFlight: Map<
          string,
          {
            readonly label: string;
            readonly leaseId: number;
            readonly timeoutFiber: Fiber.Fiber<void, never>;
          }
        >;
        recentFiber: Fiber.Fiber<void, never> | null;
        current: DeviceAgentActivity | null;
      }
    >();

    const currentActivityList = (): ReadonlyArray<DeviceAgentActivity> =>
      [...activityRuns.values()]
        .map((entry) => entry.current)
        .filter((entry): entry is DeviceAgentActivity => entry !== null);

    const publishActivitySnapshot = publish((state) => ({
      ...state,
      agentActivity: currentActivityList(),
    }));

    const mintActivityConfig = (
      threadId: ThreadId,
      deviceId: DeviceId,
    ): AgentDeviceActivityConfig | undefined => {
      if (activityPort === null) return undefined;
      const key = sessionActivityKey(threadId, deviceId);
      const previous = tokenBySessionKey.get(key);
      if (previous !== undefined) activityTokens.delete(previous);
      const token = randomBytes(32).toString("base64url");
      tokenBySessionKey.set(key, token);
      activityTokens.set(token, { threadId, deviceId, key });
      return { url: mcpDeviceActivityEndpointUrl(activityPort), token };
    };

    const resolveActivityToken = (
      token: string,
    ): {
      readonly threadId: ThreadId;
      readonly deviceId: DeviceId;
      readonly key: string;
    } | null => {
      if (token.length === 0) return null;
      const candidate = Buffer.from(token);
      for (const [known, entry] of activityTokens) {
        const knownBuffer = Buffer.from(known);
        if (knownBuffer.length !== candidate.length) continue;
        if (timingSafeEqual(knownBuffer, candidate)) return entry;
      }
      return null;
    };

    const interruptFiber = (fiber: Fiber.Fiber<void, never> | null | undefined) =>
      fiber ? Fiber.interrupt(fiber).pipe(Effect.ignore) : Effect.void;

    const clearActivityForSessions = (
      sessions: ReadonlyArray<{ readonly threadId: ThreadId; readonly deviceId: DeviceId }>,
    ) =>
      activityLock.withPermit(
        Effect.gen(function* () {
          let changed = false;
          for (const session of sessions) {
            const key = sessionActivityKey(session.threadId, session.deviceId);
            const token = tokenBySessionKey.get(key);
            if (token !== undefined) {
              tokenBySessionKey.delete(key);
              activityTokens.delete(token);
            }
            const run = activityRuns.get(key);
            if (!run) continue;
            for (const flight of run.inFlight.values()) {
              yield* interruptFiber(flight.timeoutFiber);
            }
            yield* interruptFiber(run.recentFiber);
            activityRuns.delete(key);
            if (run.current !== null) changed = true;
          }
          if (changed) yield* publishActivitySnapshot;
        }),
      );

    const clearAllActivity = activityLock.withPermit(
      Effect.gen(function* () {
        tokenBySessionKey.clear();
        activityTokens.clear();
        let changed = false;
        for (const run of activityRuns.values()) {
          for (const flight of run.inFlight.values()) {
            yield* interruptFiber(flight.timeoutFiber);
          }
          yield* interruptFiber(run.recentFiber);
          if (run.current !== null) changed = true;
        }
        activityRuns.clear();
        if (changed) yield* publishActivitySnapshot;
      }),
    );

    const endActivityRun = (
      key: string,
      runId: string,
      options?: {
        readonly markRecent: boolean;
        readonly fromTimeout?: boolean;
        readonly expectedLeaseId?: number;
      },
    ) =>
      activityLock.withPermit(
        Effect.gen(function* () {
          const run = activityRuns.get(key);
          if (!run) return;
          const flight = run.inFlight.get(runId);
          if (!flight) return;
          if (
            options?.expectedLeaseId !== undefined &&
            flight.leaseId !== options.expectedLeaseId
          ) {
            return;
          }
          run.inFlight.delete(runId);
          if (options?.fromTimeout !== true) {
            yield* interruptFiber(flight.timeoutFiber);
          }
          const remaining = [...run.inFlight.values()].at(-1);
          if (remaining !== undefined) {
            activitySequence += 1;
            run.current = {
              threadId: run.threadId,
              deviceId: run.deviceId,
              label: remaining.label,
              phase: "running",
              updatedAt: DateTime.formatIso(yield* DateTime.now),
              sequence: activitySequence,
            };
            yield* publishActivitySnapshot;
            return;
          }
          if (options?.markRecent) {
            yield* interruptFiber(run.recentFiber);
            activitySequence += 1;
            const recentSeq = activitySequence;
            run.current = {
              threadId: run.threadId,
              deviceId: run.deviceId,
              label: flight.label,
              phase: "recent",
              updatedAt: DateTime.formatIso(yield* DateTime.now),
              sequence: recentSeq,
            };
            const recentFiber = yield* Effect.sleep(Duration.millis(agentActivityRecentMs)).pipe(
              Effect.andThen(
                activityLock.withPermit(
                  Effect.gen(function* () {
                    const latest = activityRuns.get(key);
                    if (
                      !latest ||
                      latest.inFlight.size > 0 ||
                      latest.current?.sequence !== recentSeq
                    ) {
                      return;
                    }
                    latest.recentFiber = null;
                    latest.current = null;
                    activityRuns.delete(key);
                    yield* publishActivitySnapshot;
                  }),
                ),
              ),
              Effect.forkIn(scope),
            );
            run.recentFiber = recentFiber;
            yield* publishActivitySnapshot;
            return;
          }
          yield* interruptFiber(run.recentFiber);
          activityRuns.delete(key);
          yield* publishActivitySnapshot;
        }),
      );

    const startOrRenewActivityRun = (input: {
      readonly threadId: ThreadId;
      readonly deviceId: DeviceId;
      readonly runId: string;
      readonly label: string;
      readonly heartbeatOnly?: boolean;
    }) =>
      activityLock.withPermit(
        Effect.gen(function* () {
          const key = sessionActivityKey(input.threadId, input.deviceId);
          let run = activityRuns.get(key);
          if (!run) {
            run = {
              threadId: input.threadId,
              deviceId: input.deviceId,
              inFlight: new Map(),
              recentFiber: null,
              current: null,
            };
            activityRuns.set(key, run);
          }
          run.deviceId = input.deviceId;
          const existing = run.inFlight.get(input.runId);
          if (existing) yield* interruptFiber(existing.timeoutFiber);
          yield* interruptFiber(run.recentFiber);
          run.recentFiber = null;
          const leaseId = ++activityLeaseNonce;
          const timeoutFiber = yield* Effect.sleep(Duration.millis(agentActivityLeaseMs)).pipe(
            Effect.andThen(
              endActivityRun(key, input.runId, {
                markRecent: false,
                fromTimeout: true,
                expectedLeaseId: leaseId,
              }),
            ),
            Effect.forkIn(scope),
          );
          const label = existing?.label ?? input.label;
          run.inFlight.set(input.runId, { label, leaseId, timeoutFiber });
          // Renewing an already-current run keeps its sequence unchanged so heartbeats never look like new actions.
          if (
            input.heartbeatOnly &&
            existing !== undefined &&
            run.current?.phase === "running" &&
            run.current.label === label
          ) {
            return;
          }
          activitySequence += 1;
          run.current = {
            threadId: input.threadId,
            deviceId: input.deviceId,
            label,
            phase: "running",
            updatedAt: DateTime.formatIso(yield* DateTime.now),
            sequence: activitySequence,
          };
          yield* publishActivitySnapshot;
        }),
      );

    const withAgentActivity = <A, E, R>(
      threadId: ThreadId,
      deviceId: DeviceId,
      label: string,
      work: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      Effect.gen(function* () {
        const runId = `mcp-${randomBytes(8).toString("hex")}`;
        const key = sessionActivityKey(threadId, deviceId);
        yield* startOrRenewActivityRun({ threadId, deviceId, runId, label });
        return yield* work.pipe(
          Effect.ensuring(endActivityRun(key, runId, { markRecent: true }).pipe(Effect.ignore)),
        );
      });

    const refreshSurvivingLaunchers = launcherLock.withPermit(
      Effect.gen(function* () {
        if (activityPort === null) return;
        const deviceSettings = yield* readDeviceSettings.pipe(
          Effect.orElseSucceed(() => ({ enabled: false, agentAccessEnabled: false })),
        );
        if (!deviceSettings.enabled || !deviceSettings.agentAccessEnabled) return;
        const { sessions } = yield* currentState;
        for (const session of sessions) {
          const activity = yield* activityLock.withPermit(
            Effect.sync(() => mintActivityConfig(session.threadId, session.deviceId)),
          );
          if (activity === undefined) continue;
          yield* refreshAgentDeviceLauncherActivity({
            stateDir,
            threadId: session.threadId,
            deviceId: session.deviceId,
            activity,
          }).pipe(services, Effect.ignore);
        }
      }),
    );

    const touchDeviceActivity = (deviceId: DeviceId, persist = false) =>
      Effect.gen(function* () {
        const key = deviceKey(deviceId);
        const nowMs = yield* Clock.currentTimeMillis;
        lastActivityMs.set(key, nowMs);
        if (!persist || !bootedDevices.has(key)) return;
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        yield* changeClaims((current) => {
          const existing = current.bootedDevices.get(key);
          if (!existing) return {};
          return {
            bootedDevices: new Map([
              ...current.bootedDevices,
              [key, { ...existing, lastActiveAt: nowIso }],
            ]),
          };
        }).pipe(Effect.ignore);
      });

    const recordBootedDevice = (input: {
      readonly deviceId: DeviceId;
      readonly platform: DevicePlatform;
      readonly bootInstance: string;
    }) =>
      Effect.gen(function* () {
        const key = deviceKey(input.deviceId);
        const nowMs = yield* Clock.currentTimeMillis;
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        lastActivityMs.set(key, nowMs);
        yield* changeClaims((current) => ({
          bootedDevices: new Map([
            ...current.bootedDevices,
            [
              key,
              {
                deviceId: input.deviceId,
                platform: input.platform,
                bootInstance: input.bootInstance,
                bootedAt: nowIso,
                lastActiveAt: nowIso,
              },
            ],
          ]),
        }));
        yield* publish((state) => ({
          ...state,
          bootedByThreadlinesIds: bootedIds(),
        }));
      });

    const forgetBootedDevices = (keys: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const drop = new Set(keys.filter((key) => bootedDevices.has(key)));
        if (drop.size === 0) return;
        yield* changeClaims((current) => ({
          bootedDevices: new Map(
            [...current.bootedDevices.entries()].filter(([key]) => !drop.has(key)),
          ),
        })).pipe(Effect.ignore);
        for (const key of drop) lastActivityMs.delete(key);
        yield* publish((state) => ({
          ...state,
          bootedByThreadlinesIds: bootedIds(),
        }));
      });

    const waitForDeviceShutdown = (deviceId: DeviceId) =>
      Effect.gen(function* () {
        const key = deviceKey(deviceId);
        while (true) {
          const pending = shuttingDown.get(key);
          if (!pending) return;
          yield* Deferred.await(pending);
        }
      });

    const withShutdownReservation = <A, E, R>(
      deviceId: DeviceId,
      work: Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R> =>
      Effect.gen(function* () {
        const key = deviceKey(deviceId);
        while (true) {
          const existing = shuttingDown.get(key);
          if (!existing) break;
          yield* Deferred.await(existing);
        }
        const gate = yield* Deferred.make<void>();
        shuttingDown.set(key, gate);
        return yield* work.pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              if (shuttingDown.get(key) === gate) shuttingDown.delete(key);
              yield* Deferred.succeed(gate, undefined);
            }),
          ),
        );
      });

    const publishSummary = host.summary.pipe(
      Effect.flatMap((summary) =>
        publish((state) => {
          const { tools: _tools, toolInspectionError: _error, ...rest } = state;
          return {
            ...rest,
            platforms: summary.platforms,
            hubInstalled: summary.hubInstalled,
            agentDeviceInstalled: summary.agentDeviceInstalled,
            ...(summary.tools ? { tools: summary.tools } : {}),
            ...(summary.toolInspectionError
              ? { toolInspectionError: summary.toolInspectionError }
              : {}),
          };
        }),
      ),
    );

    const setHostStatus = (status: DeviceServiceState["hostStatus"], detail?: string) =>
      publish((state) => {
        const { hostStatusDetail: _detail, ...rest } = state;
        return { ...rest, hostStatus: status, ...(detail ? { hostStatusDetail: detail } : {}) };
      });

    const requireEnabled = Effect.gen(function* () {
      if (!(yield* readDeviceSettings).enabled) {
        return yield* new DeviceHostUnavailableError({
          reason: "Devices are off. Turn on Use devices in Settings → Devices first.",
        });
      }
    });

    /**
     * Runs `work` once in the service's own scope and lets any number of
     * callers wait on it. A caller that goes away (a Device tab closed during
     * the first install) stops waiting; the install and start carry on, so the
     * hub never stays half-started with its status stuck on "installing".
     */
    const shared = <A>(work: Effect.Effect<A, DeviceError>) =>
      Effect.gen(function* () {
        const slot = yield* SynchronizedRef.make<Fiber.Fiber<A, DeviceError> | null>(null);
        return SynchronizedRef.modifyEffect(slot, (running) =>
          running !== null
            ? Effect.succeed([running, running] as const)
            : work.pipe(
                Effect.ensuring(SynchronizedRef.set(slot, null)),
                Effect.forkIn(scope),
                Effect.map((fiber) => [fiber, fiber] as const),
              ),
        ).pipe(Effect.flatMap(Fiber.join));
      });

    const readiness = yield* shared(
      Effect.gen(function* () {
        yield* requireEnabled;
        const ready = yield* host
          .ensureReady((phase, detail) => setHostStatus(phase, detail).pipe(Effect.asVoid))
          .pipe(
            Effect.tapError((error) => setHostStatus("failed", error.message)),
            Effect.mapError(hostUnavailable),
          );
        const { hostStatus } = yield* currentState;
        if (hostStatus !== "ready") {
          // The first listing and "ready" go out together; a failed listing still leaves the hub ready.
          yield* refresh(ready, { markReady: true }).pipe(
            Effect.catch(() => setHostStatus("ready")),
          );
          yield* publishSummary;
        }
        return ready;
      }).pipe(lifecycleLock.withPermit, Effect.withSpan("DeviceService.readiness")),
    );

    const agentReadiness = yield* shared(
      Effect.gen(function* () {
        const deviceSettings = yield* readDeviceSettings;
        if (!deviceSettings.enabled || !deviceSettings.agentAccessEnabled) {
          return yield* new DeviceHostUnavailableError({
            reason:
              "Agents can't use devices on this computer. Ask the user to turn on Use devices and Agents can use devices in Settings → Devices.",
          });
        }
        const wasReady = (yield* currentState).hostStatus === "ready";
        const ready = yield* host
          .ensureAgentReady((phase, detail) => setHostStatus(phase, detail).pipe(Effect.asVoid))
          .pipe(
            Effect.tapError((error) =>
              wasReady
                ? host.current.pipe(
                    Effect.flatMap((hub) =>
                      hub !== null
                        ? setHostStatus("ready")
                        : setHostStatus("failed", error.message),
                    ),
                  )
                : setHostStatus("failed", error.message),
            ),
            Effect.mapError(hostUnavailable),
          );
        yield* setHostStatus("ready");
        yield* publishSummary;
        yield* retryPendingReleases;
        return ready;
      }).pipe(lifecycleLock.withPermit, Effect.withSpan("DeviceService.agentReadiness")),
    );

    /**
     * Lists the devices and publishes them. With `markReady`, the hub's "ready"
     * goes out in the same state as the listing, so a client never sees a ready
     * hub with no devices while the first listing is still on its way.
     */
    const refresh = Effect.fn("DeviceService.refresh")(function* (
      ready: DeviceHost.DeviceHostReady,
      options?: { readonly markReady?: boolean },
    ) {
      // Snapshot before the async listing so a concurrent open that boots and
      // records a device while `list` is in flight is never erased by a stale response.
      const bootedBeforeList = new Map(bootedDevices);
      const { devices, detail, incompletePlatforms } = yield* ready.devices.list;
      if (!(yield* readDeviceSettings).enabled) return yield* currentState;
      // Drop Threadlines-booted records that existed before the listing started and
      // whose platform listed cleanly with the device off.
      const goneBootedKeys: Array<string> = [];
      for (const [key, beforeRecord] of bootedBeforeList) {
        if (incompletePlatforms.includes(beforeRecord.platform)) continue;
        if (shuttingDown.has(key)) continue;
        const currentRecord = bootedDevices.get(key);
        if (!currentRecord || currentRecord.bootInstance !== beforeRecord.bootInstance) continue;
        const listed = devices.find(
          (candidate) =>
            candidate.platform === beforeRecord.platform && deviceKey(candidate.id) === key,
        );
        if (!listed || !listed.booted) goneBootedKeys.push(key);
      }
      if (goneBootedKeys.length > 0) {
        yield* forgetBootedDevices(goneBootedKeys);
      }
      return yield* publish((state) => {
        const { hostStatusDetail: _detail, ...rest } = state;
        const mergedDevices = [
          ...state.devices.filter((device) => incompletePlatforms.includes(device.platform)),
          ...devices
            .filter((device) => !incompletePlatforms.includes(device.platform))
            .map((device) =>
              shuttingDown.has(deviceKey(device.id)) ? { ...device, booted: false } : device,
            ),
        ];
        return {
          ...rest,
          ...(options?.markReady ? { hostStatus: "ready" as const } : {}),
          ...(detail ? { hostStatusDetail: detail } : {}),
          incompletePlatforms: [...incompletePlatforms],
          // A platform that could not be listed keeps its last known devices.
          devices: mergedDevices,
          bootedByThreadlinesIds: bootedIds(),
        };
      });
    });

    const list: DeviceServiceShape["list"] = (input) =>
      Effect.gen(function* () {
        if (!(yield* readDeviceSettings).enabled) return yield* currentState;
        if (input.refresh !== true) return yield* currentState;
        const platforms = (yield* host.summary).platforms;
        if (!platforms.some((platform) => platform.available)) {
          yield* publishSummary;
          return yield* currentState;
        }
        const ready = yield* readiness;
        return yield* refresh(ready);
      }).pipe(Effect.withSpan("DeviceService.list"));

    const ensurePlatform = Effect.fn("DeviceService.ensurePlatform")(function* (
      platform: DevicePlatform,
    ) {
      const availability = yield* host.platformAvailability(platform);
      if (!availability.available) {
        return yield* new DevicePlatformUnavailableError({
          platform,
          reason: availability.reason ?? "This platform's tools are missing.",
        });
      }
    });

    const findDevice = (state: DeviceServiceState, deviceId: string) =>
      state.devices.find((device) => device.id === deviceId);

    /** serve-emu encodes emulator video with ffmpeg's libx264; without it there is nothing to show. */
    const requireAndroidVideo = Effect.fn("DeviceService.requireAndroidVideo")(function* (
      ready: DeviceHost.DeviceHostReady,
    ) {
      const encoders = yield* ready.run(ready.nodePath, [
        "-e",
        `const { spawnSync } = require("node:child_process");
const result = spawnSync(process.env.SERVE_EMU_FFMPEG?.trim() || "ffmpeg", ["-hide_banner", "-encoders"], {
  stdio: "inherit", timeout: 10000, killSignal: "SIGKILL", windowsHide: true,
});
process.exitCode = result.error ? 1 : (result.status ?? 1);`,
      ]);
      if (encoders.code !== 0) {
        return yield* new DevicePlatformUnavailableError({
          platform: "android",
          reason:
            "Android emulator video needs ffmpeg with the libx264 encoder. Install it on this computer's PATH (or set SERVE_EMU_FFMPEG), restart Threadlines, then open the emulator again.",
        });
      }
      if (!/^\s*V\S*[ \t]+libx264(?:[ \t]|$)/m.test(`${encoders.stdout}\n${encoders.stderr}`)) {
        return yield* new DevicePlatformUnavailableError({
          platform: "android",
          reason:
            "Android emulator video needs the libx264 encoder. Install an ffmpeg build that includes libx264, restart Threadlines, then open the emulator again.",
        });
      }
    });

    /** Records the claim, then publishes the session: a claim is on disk before anyone sees it open. */
    /**
     * How many times each thread has been released (archived, moved, deleted).
     * An open notes the count when it starts and records nothing if it changed,
     * so a thread put away while its device was still booting keeps no claim.
     */
    const releaseCounts = new Map<ThreadId, number>();

    const recordSession = (
      session: DeviceSession,
      releasesAtStart: number,
      clearBootingId?: DeviceId,
    ) =>
      Effect.gen(function* () {
        const deviceSettings = yield* readDeviceSettings;
        if (!deviceSettings.enabled) {
          return yield* new DeviceHostUnavailableError({
            reason: "Devices were turned off while the device was opening.",
          });
        }
        if (session.openedBy === "agent" && !deviceSettings.agentAccessEnabled) {
          return yield* new DeviceHostUnavailableError({
            reason: "Agent device access was turned off while the device was opening.",
          });
        }
        if ((releaseCounts.get(session.threadId) ?? 0) !== releasesAtStart) {
          return yield* new DeviceHostUnavailableError({
            reason: "The thread was put away while the device was opening.",
          });
        }
        if (shuttingDown.has(deviceKey(session.deviceId))) {
          return yield* new DeviceHostUnavailableError({
            reason: "The device is shutting down. Open it again once it finishes.",
          });
        }
        const agentSession = agentDeviceSession(session.threadId, session.deviceId);
        // Reclaiming this deterministic session name cancels any stale pending release
        // for it so a background sweep cannot close the reopened session's app.
        yield* changeClaims((current) => ({
          claims: new Map([...current.claims, [agentSession, { ...session, agentSession }]]),
          pendingReleases: new Set(
            [...current.pendingReleases].filter((name) => name !== agentSession),
          ),
          pendingReleaseDevices: new Map(
            [...current.pendingReleaseDevices.entries()].filter(([name]) => name !== agentSession),
          ),
        }));
        yield* touchDeviceActivity(session.deviceId, true);
        yield* publish((state) => ({
          ...state,
          sessions: [
            ...state.sessions.filter((existing) => !sameSession(existing, session)),
            session,
          ],
          bootingDevices:
            clearBootingId === undefined
              ? state.bootingDevices
              : state.bootingDevices.filter(
                  (entry) =>
                    !(
                      entry.threadId === session.threadId &&
                      deviceKey(entry.id) === deviceKey(clearBootingId)
                    ),
                ),
          bootedByThreadlinesIds: bootedIds(),
        }));
      }).pipe(lifecycleLock.withPermit);

    const openInternal = (
      input: DeviceOpenInput,
      openedBy: "user" | "agent",
      skipInitialRefresh = false,
    ) =>
      Effect.gen(function* () {
        const startedNanos = yield* Clock.monotonicTimeNanos;
        const elapsedMs = Clock.monotonicTimeNanos.pipe(
          Effect.map((now) => Math.max(0, Math.round(Number(now - startedNanos) / 1_000_000))),
        );
        const recordAnalytics = (event: string, properties: Readonly<Record<string, unknown>>) =>
          Option.isSome(analytics) ? analytics.value.record(event, properties) : Effect.void;
        let activeBootingId: DeviceId | undefined;
        const clearActiveBoot = Effect.suspend(() => {
          const targetId = activeBootingId;
          if (targetId === undefined) return Effect.void;
          activeBootingId = undefined;
          return Effect.gen(function* () {
            const state = yield* currentState;
            const stillListed = state.bootingDevices.some(
              (entry) =>
                entry.threadId === input.threadId && deviceKey(entry.id) === deviceKey(targetId),
            );
            if (!stillListed) return;
            yield* publish((current) => ({
              ...current,
              bootingDevices: current.bootingDevices.filter(
                (entry) =>
                  !(
                    entry.threadId === input.threadId && deviceKey(entry.id) === deviceKey(targetId)
                  ),
              ),
            }));
          });
        });

        return yield* Effect.gen(function* () {
          const releasesAtStart = releaseCounts.get(input.threadId) ?? 0;
          yield* waitForDeviceShutdown(input.deviceId);
          yield* ensurePlatform(input.platform);
          const ready = yield* readiness;
          let state = yield* currentState;
          let device = skipInitialRefresh ? findDevice(state, input.deviceId) : undefined;
          if (!device) {
            state = yield* refresh(ready);
            device = findDevice(state, input.deviceId);
          }
          if (!device) return yield* new DeviceNotFoundError({ deviceId: input.deviceId });
          yield* waitForDeviceShutdown(device.id);
          if (device.platform === "android" && !device.physical) yield* requireAndroidVideo(ready);
          let bootedNow = false;
          if (!device.booted && input.boot !== false) {
            const targetDevice = device;
            const booting = { ...targetDevice, threadId: input.threadId, openedBy };
            activeBootingId = targetDevice.id;
            yield* publish((current) => ({
              ...current,
              bootingDevices: [
                ...current.bootingDevices.filter(
                  (entry) =>
                    !(
                      entry.threadId === booting.threadId &&
                      deviceKey(entry.id) === deviceKey(booting.id)
                    ),
                ),
                booting,
              ],
            }));
            // Run boot + ownership ledger update in the service scope so caller
            // cancellation or a later attach/claim failure never strands an untracked boot,
            // and coalesce concurrent opens on the same cold device onto one boot call.
            // Only boots where `boot()` reports `initiatedByThreadlines: true` are owned.
            const bootMapKey = deviceKey(targetDevice.id);
            let bootDeferred = inFlightBoots.get(bootMapKey);
            if (bootDeferred === undefined) {
              const candidate = yield* Deferred.make<
                { readonly bootedId: string; readonly recorded: boolean },
                DeviceOperationError | DeviceBootError | DeviceHostUnavailableError
              >();
              const raced = inFlightBoots.get(bootMapKey);
              if (raced !== undefined) {
                bootDeferred = raced;
              } else {
                inFlightBoots.set(bootMapKey, candidate);
                bootDeferred = candidate;
                yield* Effect.gen(function* () {
                  const bootResult = yield* ready.devices.boot(targetDevice);
                  const bootedId = bootResult.id;
                  let recorded = false;
                  if (!targetDevice.physical && bootResult.initiatedByThreadlines) {
                    const afterBoot = yield* host.inspectBootInstance({
                      id: bootedId,
                      platform: targetDevice.platform,
                    });
                    if (afterBoot.status === "booted") {
                      yield* recordBootedDevice({
                        deviceId: bootedId,
                        platform: targetDevice.platform,
                        bootInstance: afterBoot.instance,
                      }).pipe(Effect.ignore);
                      recorded = true;
                      // Devices turned off while this boot ran: shut it right back down.
                      const enabledNow = (yield* readDeviceSettings.pipe(
                        Effect.orElseSucceed(() => ({
                          enabled: false,
                          agentAccessEnabled: false,
                        })),
                      )).enabled;
                      if (!enabledNow) {
                        yield* withShutdownReservation(
                          bootedId,
                          host
                            .shutdownOwnedDevice({
                              id: bootedId,
                              platform: targetDevice.platform,
                              bootInstance: afterBoot.instance,
                            })
                            .pipe(
                              Effect.flatMap((outcome) =>
                                outcome === "failed"
                                  ? Effect.void
                                  : forgetBootedDevices([deviceKey(bootedId)]),
                              ),
                            ),
                        ).pipe(Effect.ignore);
                      }
                    }
                  }
                  return { bootedId, recorded };
                }).pipe(
                  Effect.exit,
                  Effect.flatMap((exit) => Deferred.done(candidate, exit)),
                  Effect.ensuring(
                    Effect.sync(() => {
                      if (inFlightBoots.get(bootMapKey) === candidate) {
                        inFlightBoots.delete(bootMapKey);
                      }
                    }),
                  ),
                  Effect.forkIn(scope),
                );
              }
            }
            const { bootedId, recorded } = yield* Deferred.await(bootDeferred);
            bootedNow = recorded;
            // Attach stream separately after boot ownership is already persisted.
            yield* ready.devices.attach({ ...targetDevice, id: bootedId });
            state = yield* refresh(ready);
            // Retained entries predate the boot, so only a complete listing confirms the booted device.
            device = state.incompletePlatforms.includes(targetDevice.platform)
              ? undefined
              : (findDevice(state, bootedId) ?? findDevice(state, targetDevice.id));
            if (!device) return yield* new DeviceNotFoundError({ deviceId: input.deviceId });
          } else if (device.booted) {
            yield* ready.devices.attach(device);
          }
          const opened = device;
          const earlier = (yield* currentState).sessions.find(
            (session) => session.deviceId === opened.id && session.bootedByThreadlines,
          );
          const session: DeviceSession = {
            threadId: input.threadId,
            deviceId: opened.id,
            platform: opened.platform,
            openedAt: DateTime.formatIso(yield* DateTime.now),
            bootedByThreadlines:
              bootedNow || earlier !== undefined || bootedDevices.has(deviceKey(opened.id)),
            openedBy,
          };
          yield* recordSession(session, releasesAtStart, activeBootingId);
          activeBootingId = undefined;
          yield* recordAnalytics("device.session.opened", {
            devicePlatform: opened.platform,
            openedBy,
            bootedNow,
            physical: opened.physical,
            durationMs: yield* elapsedMs,
          });
          return session;
        }).pipe(
          Effect.ensuring(clearActiveBoot),
          Effect.tapError((error) =>
            Effect.flatMap(elapsedMs, (durationMs) =>
              recordAnalytics("device.session.open_failed", {
                devicePlatform: input.platform,
                openedBy,
                errorKind: error._tag,
                durationMs,
              }),
            ),
          ),
        );
      }).pipe(Effect.withSpan("DeviceService.open"));

    const open: DeviceServiceShape["open"] = (input, openedBy = "user") =>
      openInternal(input, openedBy, false);

    /** Removes launchers whose session is gone. Under the launcher lock, so binding never races it. */
    const pruneLaunchers = launcherLock.withPermit(
      Effect.gen(function* () {
        const { sessions } = yield* currentState;
        const live = new Set(
          sessions.map((session) => agentDeviceLauncherKey(session.threadId, session.deviceId)),
        );
        yield* pruneAgentDeviceLaunchers({ stateDir, live }).pipe(services);
      }),
    );

    /**
     * Ends sessions: drops their claims and queues their agent-device sessions on
     * `pendingReleases` (with their device ids) in one disk write, then updates
     * state, prunes launchers, and tries to release them on the daemon.
     */
    const endSessions = (
      ending: ReadonlyArray<DeviceSession>,
      options?: { readonly timeoutMs?: number; readonly batchBudgetMs?: number },
    ) =>
      Effect.gen(function* () {
        if (ending.length === 0) return;
        const entries = ending.map(
          (session) =>
            [agentDeviceSession(session.threadId, session.deviceId), session.deviceId] as const,
        );
        const names = entries.map(([name]) => name);
        // The claims go first, and as one write: a session reported closed is closed on disk too.
        // Their agent-device sessions wait on the pending list until the daemon confirms them.
        yield* changeClaims((current) => ({
          claims: new Map([...current.claims].filter(([name]) => !names.includes(name))),
          pendingReleases: new Set([...current.pendingReleases, ...names]),
          pendingReleaseDevices: new Map([...current.pendingReleaseDevices, ...entries]),
        }));
        yield* publish((state) => ({
          ...state,
          sessions: state.sessions.filter(
            (session) => !ending.some((ended) => sameSession(ended, session)),
          ),
        }));
        yield* clearActivityForSessions(ending);
        yield* pruneLaunchers;
        yield* retryPendingReleasesWith(options);
      });

    const shutdownDevice = Effect.fn("DeviceService.shutdownDevice")(function* (
      ready: DeviceHost.DeviceHostReady,
      deviceId: DeviceId,
      platform: DevicePlatform,
    ) {
      yield* ready.devices.shutdown({ id: deviceId, platform });
      yield* forgetBootedDevices([deviceKey(deviceId)]);
      yield* publish((state) => ({
        ...state,
        devices: state.devices.map((device) =>
          deviceKey(device.id) === deviceKey(deviceId) ? { ...device, booted: false } : device,
        ),
        bootedByThreadlinesIds: bootedIds(),
      }));
    });

    const refreshQuietly = (ready: DeviceHost.DeviceHostReady) =>
      refresh(ready).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Device listing unavailable after shutdown", { cause }),
        ),
      );

    const close: DeviceServiceShape["close"] = (input) =>
      Effect.gen(function* () {
        const { sessions } = yield* currentState;
        const closing = sessions.filter(
          (session) =>
            session.threadId === input.threadId &&
            (input.deviceId === undefined || session.deviceId === input.deviceId),
        );
        if (!input.shutdown) {
          yield* lifecycleLock.withPermit(endSessions(closing));
          for (const session of closing) {
            yield* touchDeviceActivity(session.deviceId, true);
          }
          return;
        }
        const uniqueTargets = [
          ...new Map(closing.map((session) => [deviceKey(session.deviceId), session])).values(),
        ];
        for (const target of uniqueTargets) {
          yield* withShutdownReservation(
            target.deviceId,
            Effect.gen(function* () {
              // Re-read sessions inside the reservation so no concurrent open slips through.
              const liveSessions = (yield* currentState).sessions.filter(
                (session) => deviceKey(session.deviceId) === deviceKey(target.deviceId),
              );
              yield* lifecycleLock.withPermit(endSessions(liveSessions));
              const ready = yield* readiness;
              yield* shutdownDevice(ready, target.deviceId, target.platform);
              yield* refreshQuietly(ready);
            }),
          );
        }
      }).pipe(Effect.withSpan("DeviceService.close"));

    const shutdown: DeviceServiceShape["shutdown"] = (input) =>
      withShutdownReservation(
        input.deviceId,
        Effect.gen(function* () {
          const liveSessions = (yield* currentState).sessions.filter(
            (session) => deviceKey(session.deviceId) === deviceKey(input.deviceId),
          );
          yield* lifecycleLock.withPermit(endSessions(liveSessions));
          const ready = yield* readiness;
          yield* shutdownDevice(ready, input.deviceId, input.platform);
          yield* refreshQuietly(ready);
        }),
      ).pipe(Effect.withSpan("DeviceService.shutdown"));

    const resolveDevice = Effect.fn("DeviceService.resolveDevice")(function* (deviceId: DeviceId) {
      if (shuttingDown.has(deviceKey(deviceId))) {
        return yield* new DeviceOperationError({
          operation: "device",
          reason: "hub_rejected",
          detail: "That device is shutting down.",
        });
      }
      const ready = yield* readiness;
      const device =
        findDevice(yield* currentState, deviceId) ?? findDevice(yield* refresh(ready), deviceId);
      if (!device) return yield* new DeviceNotFoundError({ deviceId });
      yield* touchDeviceActivity(device.id);
      return { ready, device };
    });

    const readDetailFor = Effect.fn("DeviceService.readDetailFor")(function* (
      ready: DeviceHost.DeviceHostReady,
      device: DeviceSummary,
    ) {
      const read = yield* readDeviceDetail(ready, device.platform, device.id);
      const foregroundApp =
        read.foregroundApp ??
        (ready.devices.foregroundApp ? yield* ready.devices.foregroundApp(device) : null);
      return {
        deviceId: device.id,
        settings: read.settings,
        foregroundApp,
        readAt: DateTime.formatIso(yield* DateTime.now),
      } satisfies DeviceDetail;
    });

    const detail: DeviceServiceShape["detail"] = (input) =>
      Effect.gen(function* () {
        const { ready, device } = yield* resolveDevice(input.deviceId);
        return yield* readDetailFor(ready, device);
      }).pipe(Effect.withSpan("DeviceService.detail"));

    const action: DeviceServiceShape["action"] = (input) =>
      Effect.gen(function* () {
        const { ready, device } = yield* resolveDevice(input.deviceId);
        yield* runDeviceAction(ready, device.platform, input);
        return yield* readDetailFor(ready, device);
      }).pipe(Effect.withSpan("DeviceService.action"));

    const logs: DeviceServiceShape["logs"] = (input) =>
      Effect.gen(function* () {
        const { ready, device } = yield* resolveDevice(input.deviceId);
        return yield* readDeviceLogs(ready, device, input);
      }).pipe(Effect.withSpan("DeviceService.logs"));

    const screenshot: DeviceServiceShape["screenshot"] = (deviceId) =>
      Effect.gen(function* () {
        const { ready, device } = yield* resolveDevice(deviceId);
        const bytes = yield* ready.devices.screenshot(device);
        const extracted = extractPng(bytes);
        if (extracted === undefined) {
          return yield* new DeviceOperationError({
            operation: "screenshot",
            reason: "hub_rejected",
            detail: `The device hub returned ${bytes.length} bytes without a complete PNG.`,
          });
        }
        return { device, ...extracted };
      }).pipe(Effect.withSpan("DeviceService.screenshot"));

    const agentScreenshot: DeviceServiceShape["agentScreenshot"] = (threadId, deviceId) =>
      withAgentActivity(threadId, deviceId, "taking screenshot", screenshot(deviceId));

    const agentInfo: DeviceServiceShape["agentInfo"] = (threadId, deviceId) =>
      withAgentActivity(
        threadId,
        deviceId,
        "checking device",
        Effect.gen(function* () {
          const { ready, device } = yield* resolveDevice(deviceId);
          const read = yield* readDetailFor(ready, device);
          return {
            device,
            settings: read.settings,
            foregroundApp: read.foregroundApp,
            readAt: read.readAt,
          } satisfies DeviceToolInfoResult;
        }).pipe(Effect.withSpan("DeviceService.agentInfo")),
      );

    const agentElements: DeviceServiceShape["agentElements"] = (threadId, input) =>
      withAgentActivity(
        threadId,
        input.deviceId,
        "reading screen",
        Effect.gen(function* () {
          const { ready, device } = yield* resolveDevice(input.deviceId);
          if (!ready.devices.accessibility) {
            return yield* new DeviceOperationError({
              operation: "accessibility",
              reason: "hub_rejected",
              detail: "Accessibility tree lookup is not supported by this device host.",
            });
          }
          const [rawSnapshot, foregroundApp] = yield* Effect.all(
            [
              ready.devices.accessibility(
                device,
                input.search?.trim() ? { limit: 10_000 } : undefined,
              ),
              device.platform === "ios"
                ? ready.devices.foregroundApp
                  ? ready.devices.foregroundApp(device)
                  : Effect.succeed(null)
                : readAndroidForegroundApp(ready.run, device.id),
            ],
            { concurrency: 2 },
          );
          const filtered = filterDeviceAxSnapshot(rawSnapshot, {
            search: input.search,
            limit: input.limit ?? 200,
          });
          return {
            device,
            foregroundApp,
            screenWidth: filtered.screenWidth,
            screenHeight: filtered.screenHeight,
            nodes: [...filtered.nodes],
            totalCount: filtered.totalCount,
            truncated: filtered.truncated,
            readAt: DateTime.formatIso(yield* DateTime.now),
          } satisfies DeviceToolElementsResult;
        }).pipe(Effect.withSpan("DeviceService.agentElements")),
      );

    const agentLogs: DeviceServiceShape["agentLogs"] = (threadId, input) =>
      withAgentActivity(
        threadId,
        input.deviceId,
        "reading logs",
        Effect.gen(function* () {
          const { ready, device } = yield* resolveDevice(input.deviceId);
          const result = yield* readDeviceLogs(ready, device, input);
          return {
            device,
            foregroundApp: result.foregroundApp,
            entries: [...result.entries],
            truncated: result.truncated,
            source: result.source,
            ...(result.filterNote !== undefined ? { filterNote: result.filterNote } : {}),
            readAt: result.readAt,
          } satisfies DeviceToolLogsResult;
        }).pipe(Effect.withSpan("DeviceService.agentLogs")),
      );

    const actionActivityLabel = (type: DeviceActionInput["type"]): string => {
      switch (type) {
        case "launchApp":
          return "opening app";
        case "terminateApp":
          return "closing app";
        case "openUrl":
          return "opening URL";
        case "setOrientation":
          return "rotating device";
        case "setLocation":
        case "clearLocation":
          return "changing location";
        case "setPermission":
          return "changing permission";
        case "shake":
          return "shaking device";
        case "sendPush":
          return "sending push";
        default:
          return "changing settings";
      }
    };

    const agentAction: DeviceServiceShape["agentAction"] = (threadId, input) =>
      withAgentActivity(
        threadId,
        input.deviceId,
        actionActivityLabel(input.type),
        Effect.gen(function* () {
          const { ready, device } = yield* resolveDevice(input.deviceId);
          yield* runDeviceAction(ready, device.platform, input);
          const read = yield* readDetailFor(ready, device);
          return {
            device,
            settings: read.settings,
            foregroundApp: read.foregroundApp,
            readAt: read.readAt,
          } satisfies DeviceToolInfoResult;
        }).pipe(Effect.withSpan("DeviceService.agentAction")),
      );

    const reportAgentActivity: DeviceServiceShape["reportAgentActivity"] = (token, report) =>
      Effect.gen(function* () {
        const resolved = yield* activityLock.withPermit(
          Effect.sync(() => resolveActivityToken(token)),
        );
        if (resolved === null) return false;
        const state = yield* currentState;
        if (!state.enabled || !state.agentAccessEnabled) return false;
        if (
          !state.sessions.some(
            (session) =>
              session.threadId === resolved.threadId &&
              deviceKey(session.deviceId) === deviceKey(resolved.deviceId),
          )
        ) {
          return false;
        }
        const runId = report.runId.trim().slice(0, 128);
        if (runId.length === 0) return false;
        yield* touchDeviceActivity(resolved.deviceId);
        if (report.phase === "end") {
          yield* endActivityRun(resolved.key, runId, { markRecent: true });
        } else {
          yield* startOrRenewActivityRun({
            threadId: resolved.threadId,
            deviceId: resolved.deviceId,
            runId,
            label: describeAgentDeviceCommand(report.command),
            heartbeatOnly: report.phase === "heartbeat",
          });
        }
        return true;
      });

    const bindActivityPort: DeviceServiceShape["bindActivityPort"] = (port) =>
      Effect.gen(function* () {
        if (!Number.isInteger(port) || port <= 0) return;
        activityPort = port;
        yield* refreshSurvivingLaunchers;
      });

    const agentOpen: DeviceServiceShape["agentOpen"] = (input) =>
      Effect.gen(function* () {
        // Consent and agent tools first, before anything boots or a session is recorded.
        const agentReady = yield* agentReadiness;
        const session = yield* openInternal(input, "agent", input.alreadyListed === true);
        const device = findDevice(yield* currentState, session.deviceId);
        if (!device) return yield* new DeviceNotFoundError({ deviceId: session.deviceId });
        const configPath = agentDeviceConfigPath(path, stateDir);
        const agentSession = agentDeviceSession(session.threadId, session.deviceId);
        const targetArgs = [
          ...agentTargetArgs(device),
          "--config",
          configPath,
          "--session",
          agentSession,
        ];
        const command = yield* launcherLock.withPermit(
          Effect.gen(function* () {
            const deviceSettings = yield* readDeviceSettings;
            if (!deviceSettings.enabled || !deviceSettings.agentAccessEnabled) {
              return Option.none<string>();
            }
            const { sessions } = yield* currentState;
            // Closed while it opened: no launcher for a session that is gone.
            if (!sessions.some((live) => sameSession(live, session))) return Option.none<string>();
            yield* writeAgentDeviceConfig(configPath, agentReady.agentDevice).pipe(
              services,
              Effect.mapError(
                () =>
                  new DeviceOperationError({
                    operation: "configure agent",
                    reason: "settings_failed",
                  }),
              ),
            );
            const activity = yield* activityLock.withPermit(
              Effect.sync(() => mintActivityConfig(session.threadId, session.deviceId)),
            );
            return Option.some(
              yield* bindAgentDeviceLauncher({
                stateDir,
                threadId: session.threadId,
                deviceId: session.deviceId,
                node: agentReady.nodePath,
                entryPath: agentReady.agentDevice.entryPath,
                targetArgs,
                ...(activity !== undefined ? { activity } : {}),
              }).pipe(
                services,
                Effect.mapError(
                  () =>
                    new DeviceOperationError({
                      operation: "prepare agent-device",
                      reason: "settings_failed",
                    }),
                ),
              ),
            );
          }),
        );
        if (Option.isNone(command)) {
          return yield* new DeviceHostUnavailableError({
            reason:
              "The device was closed or agent access was turned off while it was opening. Call device_open again only if you still need it.",
          });
        }
        const windowedEmulator =
          device.platform === "android" &&
          !device.physical &&
          !session.bootedByThreadlines &&
          host.isAndroidEmulatorWindowed !== undefined
            ? yield* host
                .isAndroidEmulatorWindowed({ id: device.id, name: device.name })
                .pipe(Effect.orElseSucceed(() => false))
            : false;
        return {
          device,
          session,
          command: command.value,
          agentSession,
          ...(windowedEmulator ? { windowedEmulator: true } : {}),
        };
      }).pipe(Effect.withSpan("DeviceService.agentOpen"));

    const sessionsForThread: DeviceServiceShape["sessionsForThread"] = (threadId) =>
      currentState.pipe(
        Effect.map((state) => state.sessions.filter((session) => session.threadId === threadId)),
      );

    const releaseThread: DeviceServiceShape["releaseThread"] = (threadId) =>
      Effect.sync(() => releaseCounts.set(threadId, (releaseCounts.get(threadId) ?? 0) + 1)).pipe(
        Effect.andThen(sessionsForThread(threadId)),
        Effect.flatMap((sessions) =>
          lifecycleLock.withPermit(endSessions(sessions)).pipe(
            Effect.andThen(
              Effect.forEach(sessions, (session) => touchDeviceActivity(session.deviceId, true), {
                discard: true,
              }),
            ),
          ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not release a thread's devices", { threadId, cause }),
        ),
      );

    const acquireChannel: DeviceServiceShape["acquireChannel"] = (deviceId) =>
      Effect.gen(function* () {
        const key = deviceKey(deviceId);
        if (shuttingDown.has(key)) {
          return yield* new DeviceChannelError({
            reason: "unavailable",
            detail: "That device is shutting down.",
          });
        }
        activeChannels.set(key, (activeChannels.get(key) ?? 0) + 1);
        yield* touchDeviceActivity(deviceId);
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const next = (activeChannels.get(key) ?? 1) - 1;
            if (next <= 0) {
              activeChannels.delete(key);
              // Persist when the last viewer leaves so a crash still honors the full grace window.
              yield* touchDeviceActivity(deviceId, true);
            } else {
              activeChannels.set(key, next);
              yield* touchDeviceActivity(deviceId);
            }
          }).pipe(Effect.ignore),
        );
      });

    const touchThreadDevices: DeviceServiceShape["touchThreadDevices"] = (threadId) =>
      Effect.gen(function* () {
        const sessions = yield* sessionsForThread(threadId);
        for (const session of sessions) {
          yield* touchDeviceActivity(session.deviceId, true);
        }
      }).pipe(Effect.ignore);

    const reapIdleBootedDevices: DeviceServiceShape["reapIdleBootedDevices"] = (isThreadActive) =>
      Effect.gen(function* () {
        yield* retryPendingReleases;
        const now = yield* Clock.currentTimeMillis;
        const candidates = [...bootedDevices.values()];
        for (const record of candidates) {
          const key = deviceKey(record.deviceId);
          if (shuttingDown.has(key)) continue;
          if ((activeChannels.get(key) ?? 0) > 0) {
            lastActivityMs.set(key, now);
            continue;
          }
          const persistedMs = Date.parse(record.lastActiveAt);
          const lastActive = Math.max(
            lastActivityMs.get(key) ?? 0,
            Number.isFinite(persistedMs) ? persistedMs : 0,
          );
          if (now - lastActive < idleShutdownMs) continue;

          const claimingSessions = (yield* currentState).sessions.filter(
            (session) => deviceKey(session.deviceId) === key,
          );
          let threadActive = false;
          for (const session of claimingSessions) {
            const active = yield* isThreadActive(session.threadId).pipe(
              Effect.orElseSucceed(() => true),
            );
            if (active) {
              threadActive = true;
              break;
            }
          }
          if (threadActive) {
            yield* touchDeviceActivity(record.deviceId, true);
            continue;
          }
          if (hasPendingReleaseFor(record.deviceId)) continue;

          // Reserve atomically and re-check eligibility so a viewer or open that arrived
          // while we queried thread state is never cut off.
          if (shuttingDown.has(key)) continue;
          const gate = yield* Deferred.make<void>();
          shuttingDown.set(key, gate);
          yield* Effect.gen(function* () {
            const currentNow = yield* Clock.currentTimeMillis;
            const freshLastActive = Math.max(
              lastActivityMs.get(key) ?? 0,
              Number.isFinite(persistedMs) ? persistedMs : 0,
            );
            if (
              !bootedDevices.has(key) ||
              (activeChannels.get(key) ?? 0) > 0 ||
              currentNow - freshLastActive < idleShutdownMs
            ) {
              return;
            }
            // Verify boot ownership BEFORE ending sessions so an externally rebooted
            // simulator's live Threadlines session and app are never disturbed.
            const liveBeforeClose = yield* host.inspectBootInstance({
              id: record.deviceId,
              platform: record.platform,
            });
            if (liveBeforeClose.status === "unknown") return;
            if (liveBeforeClose.status === "off") {
              yield* forgetBootedDevices([key]);
              yield* publish((state) => ({
                ...state,
                devices: state.devices.map((device) =>
                  deviceKey(device.id) === key ? { ...device, booted: false } : device,
                ),
                bootedByThreadlinesIds: bootedIds(),
              }));
              return;
            }
            if (liveBeforeClose.instance !== record.bootInstance) {
              // Externally rebooted: drop our stale ownership entry and leave the user's session alone.
              yield* forgetBootedDevices([key]);
              return;
            }

            const liveSessions = (yield* currentState).sessions.filter(
              (session) => deviceKey(session.deviceId) === key,
            );
            if (liveSessions.length > 0) {
              yield* lifecycleLock.withPermit(endSessions(liveSessions)).pipe(Effect.ignore);
            }
            // Do not power off while an agent-device session close is still unconfirmed:
            // a live XCTest runner can reboot the simulator immediately after simctl shutdown.
            if (hasPendingReleaseFor(record.deviceId)) return;

            const outcome = yield* host.shutdownOwnedDevice({
              id: record.deviceId,
              platform: record.platform,
              bootInstance: record.bootInstance,
            });
            if (outcome === "failed") return;
            yield* forgetBootedDevices([key]);
            if (outcome === "shut_down" || outcome === "already_off") {
              yield* publish((state) => ({
                ...state,
                devices: state.devices.map((device) =>
                  deviceKey(device.id) === key ? { ...device, booted: false } : device,
                ),
                bootedByThreadlinesIds: bootedIds(),
              }));
              const ready = yield* host.current;
              if (ready !== null) yield* refreshQuietly(ready);
            }
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                if (shuttingDown.get(key) === gate) shuttingDown.delete(key);
                yield* Deferred.succeed(gate, undefined);
              }),
            ),
          );
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Idle device shutdown sweep failed", { cause }),
        ),
      );

    /**
     * Shuts down Threadlines-booted virtual devices inside a single overall time
     * budget (desktop allows 8 s for backend exit). Runs outside `lifecycleLock`
     * so it can never invert locks against a concurrent Power off. Reserves strict
     * sub-budgets for agent cleanup, parallel device power-off, and hub stop.
     */
    const shutdownOwnedOnExit = (options: {
      readonly dropAllClaims: boolean;
      readonly budgetMs: number;
    }) =>
      Effect.gen(function* () {
        const deadline = (yield* Clock.currentTimeMillis) + options.budgetMs;
        const remaining = () =>
          Clock.currentTimeMillis.pipe(Effect.map((now) => Math.max(0, deadline - now)));

        const owned = [...bootedDevices.values()];
        const ownedKeys = new Set(owned.map((record) => deviceKey(record.deviceId)));
        const endingSessions = [...claims.values()]
          .map(toSession)
          .filter((session) => options.dropAllClaims || ownedKeys.has(deviceKey(session.deviceId)));

        // Reserve guaranteed headroom for Phase 2 (device power-off) and Phase 3 (hub stop)
        // so slow agent-session releases can never starve simulator shutdown.
        const reservedForShutdownAndHub =
          owned.length > 0 ? Math.min(3_500, Math.floor(options.budgetMs * 0.65)) : 1_000;
        const phase1Deadline = Math.max(
          (yield* Clock.currentTimeMillis) + 500,
          deadline - reservedForShutdownAndHub,
        );
        const phase1Remaining = () =>
          Clock.currentTimeMillis.pipe(Effect.map((now) => Math.max(0, phase1Deadline - now)));

        let agentStopped = true;
        if (endingSessions.length > 0 || options.dropAllClaims || owned.length > 0) {
          if (endingSessions.length > 0) {
            const releaseBudget = Math.max(400, Math.floor((yield* phase1Remaining()) * 0.5));
            yield* endSessions(endingSessions, {
              timeoutMs: Math.min(1_000, releaseBudget),
              batchBudgetMs: releaseBudget,
            }).pipe(Effect.ignore);
          }
          if (options.dropAllClaims) {
            yield* launcherLock
              .withPermit(
                Effect.gen(function* () {
                  yield* pruneAgentDeviceLaunchers({ stateDir, live: new Set() }).pipe(services);
                  yield* fs
                    .remove(agentDeviceConfigPath(path, stateDir), { force: true })
                    .pipe(Effect.ignore);
                }),
              )
              .pipe(Effect.ignore);
          }
          const stopAgentBudget = Math.max(400, yield* phase1Remaining());
          agentStopped = yield* host
            .stopAgent({ timeoutMs: stopAgentBudget })
            .pipe(Effect.orElseSucceed(() => false));
          if (agentStopped) {
            yield* retryPendingReleasesWith({ timeoutMs: 300, batchBudgetMs: 400 }).pipe(
              Effect.ignore,
            );
          }
        }

        const phase2Budget = Math.max(0, (yield* remaining()) - 1_000);
        if (owned.length > 0 && phase2Budget > 0) {
          const resolvedKeys: Array<string> = [];
          yield* Effect.forEach(
            owned,
            (record) =>
              Effect.gen(function* () {
                const key = deviceKey(record.deviceId);
                if (!agentStopped && hasPendingReleaseFor(record.deviceId)) return;
                const outcome = yield* withShutdownReservation(
                  record.deviceId,
                  host.shutdownOwnedDevice(
                    {
                      id: record.deviceId,
                      platform: record.platform,
                      bootInstance: record.bootInstance,
                    },
                    { timeoutMs: phase2Budget },
                  ),
                );
                if (outcome !== "failed") resolvedKeys.push(key);
              }).pipe(Effect.ignore),
            { concurrency: "unbounded" },
          ).pipe(Effect.timeoutOption(Duration.millis(phase2Budget)));
          if (resolvedKeys.length > 0) {
            yield* forgetBootedDevices(resolvedKeys);
          }
        }

        const stopBudget = Math.max(1_000, yield* remaining());
        yield* host.stop({ timeoutMs: stopBudget }).pipe(Effect.ignore);
        if (options.dropAllClaims) {
          yield* retryPendingReleasesWith({ timeoutMs: 300, batchBudgetMs: 400 }).pipe(
            Effect.ignore,
          );
        }
      }).pipe(Effect.ignore);

    const updateTool: DeviceServiceShape["updateTool"] = (tool) =>
      Effect.gen(function* () {
        yield* requireEnabled;
        const deviceSettings = yield* readDeviceSettings;
        if (tool === "agent" && !deviceSettings.agentAccessEnabled) {
          return yield* new DeviceHostUnavailableError({
            reason: "Agent tools install only once Agents can use devices is on.",
          });
        }
        yield* host.updateTool(tool).pipe(
          Effect.mapError(
            (error) =>
              new DeviceOperationError({
                operation: "update device tool",
                reason: "command_failed",
                detail: error.message,
              }),
          ),
        );
        return yield* publishSummary;
      }).pipe(lifecycleLock.withPermit, Effect.withSpan("DeviceService.updateTool"));

    /**
     * Agent access off: every agent-device session is ended, every launcher and
     * the daemon config they read are removed, then the daemon stops. A daemon
     * that would not stop is reported, never assumed gone.
     */
    const withdrawAgentAccess = Effect.gen(function* () {
      yield* clearAllActivity;
      yield* changeClaims((current) => ({
        pendingReleases: new Set([...current.pendingReleases, ...current.claims.keys()]),
        pendingReleaseDevices: new Map([
          ...current.pendingReleaseDevices,
          ...[...current.claims.entries()].map(([name, claim]) => [name, claim.deviceId] as const),
        ]),
      })).pipe(Effect.ignore);
      yield* retryPendingReleases;
      yield* launcherLock.withPermit(
        Effect.gen(function* () {
          yield* pruneAgentDeviceLaunchers({ stateDir, live: new Set() }).pipe(services);
          yield* fs
            .remove(agentDeviceConfigPath(path, stateDir), { force: true })
            .pipe(Effect.ignore);
        }),
      );
      const stopped = yield* host.stopAgent();
      if (stopped) {
        yield* retryPendingReleases;
      } else {
        yield* setHostStatus(
          (yield* currentState).hostStatus,
          `Agent tools did not stop. Their logs are in ${path.join(deviceStateDir(path, stateDir), "agent-device")}; restarting Threadlines stops them.`,
        );
      }
    });

    /** "Use devices" off stops the hub, daemon, and Threadlines-booted virtual devices; agent access off stops the daemon. */
    const applySettings = (next: {
      readonly enabled: boolean;
      readonly agentAccessEnabled: boolean;
    }) =>
      Effect.gen(function* () {
        const previous = yield* currentState;
        if (
          previous.enabled === next.enabled &&
          previous.agentAccessEnabled === next.agentAccessEnabled
        ) {
          return;
        }
        yield* publish((state) => {
          const { hostStatusDetail: _detail, ...rest } = state;
          return {
            ...rest,
            enabled: next.enabled,
            agentAccessEnabled: next.agentAccessEnabled,
            hostStatus: next.enabled
              ? state.hostStatus === "disabled"
                ? "idle"
                : state.hostStatus
              : "disabled",
            ...(next.enabled && state.hostStatusDetail
              ? { hostStatusDetail: state.hostStatusDetail }
              : {}),
            devices: next.enabled ? state.devices : [],
            sessions: next.enabled ? state.sessions : [],
            bootingDevices: next.enabled ? state.bootingDevices : [],
            agentActivity:
              next.enabled && next.agentAccessEnabled ? (state.agentActivity ?? []) : [],
          };
        });
        // Published first, then stopped: the agent tools check this state on every
        // call, so they refuse from the moment the switch turns off, not after the
        // daemon or hub has finished stopping. Run outside `lifecycleLock` so a
        // concurrent Power off holding a device reservation cannot deadlock.
        if (!next.enabled) {
          yield* clearAllActivity;
          yield* shutdownOwnedOnExit({ dropAllClaims: true, budgetMs: 10_000 });
        } else if (!next.agentAccessEnabled && previous.agentAccessEnabled) {
          yield* lifecycleLock.withPermit(withdrawAgentAccess);
        }
        // Agent access turned on: fetch agent-device now, in the background, so the
        // first device_open is quick. Nothing starts until an agent asks.
        if (next.enabled && next.agentAccessEnabled && !previous.agentAccessEnabled) {
          yield* refreshSurvivingLaunchers.pipe(Effect.ignore);
          yield* host.updateTool("agent").pipe(
            Effect.andThen(publishSummary),
            Effect.catch((error) =>
              Effect.logWarning("Could not install agent tools", { detail: error.message }),
            ),
            Effect.forkIn(scope),
          );
        }
      });

    yield* settings.streamChanges.pipe(
      Stream.map((value) => ({
        enabled: value.enableDevices,
        agentAccessEnabled: value.agentDeviceAccess,
      })),
      // One change that fails (a claims write, say) must not end the watcher.
      Stream.runForEach((next) =>
        applySettings(next).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not apply device settings", { cause }),
          ),
        ),
      ),
      Effect.catchCause((cause) => Effect.logWarning("Device settings watcher stopped", { cause })),
      Effect.forkIn(scope),
    );

    // Launchers for sessions that no longer exist (the claims file is the record),
    // surviving launchers refreshed for this server's port, and agent-device sessions
    // an earlier run could not end.
    yield* pruneLaunchers.pipe(Effect.ignore);
    yield* refreshSurvivingLaunchers.pipe(Effect.ignore);
    yield* retryPendingReleases.pipe(Effect.forkIn(scope));

    // Stop the daemon, Threadlines-booted virtual devices, and hub within Desktop's 8 s grace window.
    yield* Effect.addFinalizer(() =>
      clearAllActivity.pipe(
        Effect.andThen(shutdownOwnedOnExit({ dropAllClaims: false, budgetMs: 5_500 })),
      ),
    );

    return DeviceService.of({
      state: currentState,
      stream: Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before reading so no change is lost.
          const subscription = yield* PubSub.subscribe(statePubSub);
          const initial = yield* currentState;
          return Stream.concat(
            Stream.make(initial),
            Stream.fromSubscription(subscription).pipe(
              Stream.filter((state) => state.revision > initial.revision),
            ),
          );
        }),
      ),
      list,
      updateTool,
      open,
      close,
      shutdown,
      detail,
      action,
      logs,
      screenshot,
      agentScreenshot,
      agentInfo,
      agentElements,
      agentLogs,
      agentAction,
      reportAgentActivity,
      bindActivityPort,
      agentOpen,
      sessionsForThread,
      currentHub: host.current.pipe(Effect.map((ready) => ready?.hub ?? null)),
      releaseThread,
      acquireChannel,
      touchThreadDevices,
      reapIdleBootedDevices,
    });
  });

export const make = makeWithOptions();

export const layer = Layer.effect(DeviceService, make).pipe(Layer.provide(LocalDeviceHost.layer));
