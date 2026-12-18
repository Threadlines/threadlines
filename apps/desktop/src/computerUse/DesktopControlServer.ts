/**
 * Strictly loopback-bound desktop control bridge (`127.0.0.1:<ephemeralPort>`)
 * owned by `apps/desktop` (Electron main process) and passed exclusively to the
 * local `apps/server` process spawned via `DesktopBackendBootstrap`.
 *
 * Keeps macOS TCC attribution on `Threadlines.app`, serves computer-use and
 * real Chrome calls even when the Threadlines window is closed or driven from
 * a phone, and prevents Fleet host migration across linked computers.
 */
import { WindowsComputerUseHelper } from "./WindowsComputerUseHelper.ts";
import {
  stableWindowsAppId,
  isWindowsOcrRef,
  validWindowsAction,
  windowsAccessAllows,
  type WindowsWindowAccess,
  FleetDesktopCommand,
  type FleetDesktopStatus,
} from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import crypto from "node:crypto";
import http from "node:http";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import { powerMonitor } from "electron";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as ElectronGlobalShortcut from "../electron/ElectronGlobalShortcut.ts";
import * as ElectronPowerSaveBlocker from "../electron/ElectronPowerSaveBlocker.ts";
import { type ChromeBrowserId } from "../liveChrome/chromeDiscovery.ts";
import {
  DesktopLiveChrome,
  type DesktopLiveChromeOptions,
} from "../liveChrome/DesktopLiveChrome.ts";
import { buildExcludedThreadlinesOrigins } from "../liveChrome/urlSanitizer.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import {
  ComputerGrantRegistry,
  type ComputerCallerIdentity,
  type ComputerControlFeatureFlags,
  type ComputerGrantKind,
  type ComputerOpOutcome,
} from "./computerUsePolicy.ts";
import {
  DesktopOverlayCoordinator,
  type OverlayHostHooks,
  type OverlayUpdatePayload,
} from "./DesktopOverlayCoordinator.ts";
import { createWindowsBrowserStop } from "./WindowsBrowserStop.ts";
import { MacosComputerUseHelper, type MacosHelperOptions } from "./MacosComputerUseHelper.ts";

const decodeUpdateCommand = Schema.decodeUnknownSync(FleetDesktopCommand, {
  onExcessProperty: "error",
});
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const LEASE_SWEEP_INTERVAL_MS = 5_000;
const ADVERTISED_ORIGINS_CACHE_TTL_MS = 15_000;
const DEFAULT_SLEEP_INHIBITION_LEASE_MS = 90_000;
const DEFAULT_SLEEP_INHIBITION_STOP_RETRY_MS = 5_000;
const VALID_CHROME_BROWSER_IDS = new Set<string>([
  "chrome",
  "chrome-beta",
  "chrome-canary",
  "brave",
  "edge",
  "custom",
]);

interface LaunchInfo {
  launchId: string;
  bundleId: string;
  blockId?: string;
  resolvedTarget: string;
  source: string;
  publisher: string;
  appName: string;
}
interface WindowsApproval {
  caller: ComputerCallerIdentity;
  bundleId: string;
  blockId: string;
  publisher: string;
  access: WindowsWindowAccess;
  pid: number;
  windowId: number;
  local: boolean;
}

interface LaunchTicket {
  automatic?: boolean;
  reuseToken?: string;
  caller: ComputerCallerIdentity;
  info: LaunchInfo;
  access: WindowsWindowAccess;
  expires: number;
  running: boolean;
}
export interface DesktopControlEndpointInfo {
  readonly windowsAppInspection?: boolean;
  readonly windowsAppInteraction?: boolean;
  readonly windowsAppLaunch?: boolean;
  readonly windowsForegroundControl?: boolean;
  readonly url: string;
  readonly token: string;
  readonly port: number;
}

export interface DesktopSleepInhibitionHooks {
  readonly preventAppSuspension: () => Promise<number> | number;
  readonly stop: (id: number) => Promise<void> | void;
}

export interface DesktopControlRuntimeOptions {
  readonly token?: string | undefined;
  readonly initialFlags?: ComputerControlFeatureFlags | undefined;
  readonly leaseMs?: number | undefined;
  readonly helperOptions?: Omit<MacosHelperOptions, "hasActiveGrants" | "onPillEvent"> | undefined;
  readonly overlayHooks?: OverlayHostHooks | undefined;
  readonly powerSaveBlockerHooks?: DesktopSleepInhibitionHooks | undefined;
  readonly sleepInhibitionLeaseMs?: number | undefined;
  readonly sleepInhibitionStopRetryMs?: number | undefined;
  readonly liveChromeOptions?:
    | (Omit<DesktopLiveChromeOptions, "registry" | "overlay" | "excludedOrigins"> & {
        readonly excludedOrigins?: ReadonlySet<string> | undefined;
      })
    | undefined;
}

/** What agents control right now, for the menu bar Stop item. */
export interface ActiveComputerControl {
  readonly apps: number;
  readonly browserTabs: number;
}

export const NO_ACTIVE_COMPUTER_CONTROL: ActiveComputerControl = { apps: 0, browserTabs: 0 };

export type ActiveComputerControlListener = (control: ActiveComputerControl) => void;

function timingSafeBearerMatch(headerValue: string | undefined, expectedToken: string): boolean {
  if (!headerValue || !headerValue.startsWith("Bearer ")) return false;
  const provided = Buffer.from(headerValue.slice("Bearer ".length).trim(), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  if (provided.byteLength !== expected.byteLength) return false;
  return crypto.timingSafeEqual(provided, expected);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCallerIdentity(raw: unknown): ComputerCallerIdentity | null {
  if (!isPlainObject(raw)) return null;
  if (
    typeof raw.desktopLaunchId !== "string" ||
    raw.desktopLaunchId.trim() === "" ||
    typeof raw.sessionKey !== "string" ||
    raw.sessionKey.trim() === "" ||
    typeof raw.sessionGeneration !== "number" ||
    !Number.isInteger(raw.sessionGeneration) ||
    typeof raw.threadId !== "string" ||
    raw.threadId.trim() === "" ||
    (raw.participantId !== null && typeof raw.participantId !== "string") ||
    typeof raw.agentId !== "string" ||
    raw.agentId.trim() === ""
  ) {
    return null;
  }
  return {
    desktopLaunchId: raw.desktopLaunchId,
    sessionKey: raw.sessionKey,
    sessionGeneration: raw.sessionGeneration,
    threadId: raw.threadId,
    participantId: raw.participantId,
    agentId: raw.agentId,
  };
}

/**
 * Runtime object owning the loopback HTTP server, grant registry, Swift helper,
 * and overlay coordinator. Usable directly in unit/integration tests and
 * wrapped as an Effect service (`DesktopControlServer`) inside `apps/desktop`.
 */
export class DesktopControlRuntime {
  updateHandler: ((command: FleetDesktopCommand) => Promise<FleetDesktopStatus>) | undefined;

  readonly token: string;
  readonly registry: ComputerGrantRegistry;
  readonly helper: MacosComputerUseHelper;
  readonly windowsHelper: WindowsComputerUseHelper | null;
  private readonly windowsThreads = new Map<string, WindowsComputerUseHelper>();
  private readonly helperOptions: DesktopControlRuntimeOptions["helperOptions"];
  private windowsReady = false;
  private windowsInteractionReady = false;
  private windowsForegroundReady = false;
  private windowsLaunchReady = false;
  private launchEpoch = 0;
  // Track requests that have not received a ticket yet. A session can end during verification.
  private readonly launchPreflights = new Set<ComputerCallerIdentity>();
  private readonly launches = new Map<string, LaunchTicket>();
  private cancelLaunches(matches: (ticket: LaunchTicket, id: string) => boolean) {
    for (const [id, ticket] of this.launches) {
      if (!matches(ticket, id)) continue;
      this.launches.delete(id);
      const worker = this.windowsThreads.get(ticket.caller.threadId);
      const lock = "launch:" + id;
      this.registry.foregroundMutex.cancelWaitersForGrant(lock);
      if (this.registry.foregroundMutex.currentHolder() === lock) void worker?.cancelLaunch();
      worker?.scheduleIdleCheck();
    }
  }
  private managedWorkers = false;
  private interactionEpoch = 0;
  private foregroundEpoch = 0;
  private foregroundTakenOver = false;
  private readonly pickers = new Map<
    string,
    {
      blockId: string;
      caller: ComputerCallerIdentity;
      pid: number;
      bundleId: string;
      operation: "snapshot" | "screenshot" | "interact" | "foreground";
      fromLaunch?: boolean;
      automatic?: boolean;
      publisher: string;
      reuseToken?: string;
      unified: boolean;
      ids: number[];
      expires: number;
    }
  >();
  // These receipts stay on the authenticated desktop bridge. The model never sees them.
  private readonly approvals = new Map<string, WindowsApproval>();

  private forgetWindows(matches: (a: WindowsApproval) => boolean) {
    for (const [token, a] of this.approvals) {
      if (!matches(a)) continue;
      this.approvals.delete(token);
      this.overlay.setRememberedWindowsAccess(this.approvals.size > 0);
      this.cancelLaunches((t) => t.reuseToken === token);
      this.windowsThreads.get(a.caller.threadId)?.scheduleIdleCheck();
    }
  }

  private processExited(pid: number) {
    if (process.platform !== "win32") return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
  }

  private readonly exitedWindows = new Set<string>();
  private pruneExited() {
    if (!this.windowsHelper) return;
    for (const grant of this.registry.listActiveGrants()) {
      if (grant.inspection && this.processExited(grant.inspection.pid))
        this.registry.revokeGrant(grant.grantId, "TARGET_EXITED");
    }
  }

  private readonly reading = new Set<string>();
  readonly overlay: DesktopOverlayCoordinator;
  readonly liveChrome: DesktopLiveChrome;

  private readonly server: http.Server;
  private readonly powerSaveBlockerHooks: DesktopSleepInhibitionHooks | undefined;
  private readonly sleepInhibitionLeaseMs: number;
  private readonly sleepInhibitionStopRetryMs: number;
  private readonly activeControlListeners = new Set<ActiveComputerControlListener>();
  private activeControl: ActiveComputerControl = NO_ACTIVE_COMPUTER_CONTROL;
  private activeControlPublishQueued = false;
  private port = 0;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private sleepInhibitionBlockerId: number | null = null;
  private readonly pendingReleaseBlockerIds = new Set<number>();
  private sleepInhibitionExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private sleepInhibitionRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private sleepInhibitionGeneration = 1;
  private sleepInhibitionAccepting = true;
  private activeBackendLaunchId: string | null = null;
  private sleepInhibitionChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(options: DesktopControlRuntimeOptions = {}) {
    this.token = options.token ?? crypto.randomBytes(24).toString("hex");
    this.powerSaveBlockerHooks = options.powerSaveBlockerHooks;
    this.sleepInhibitionLeaseMs =
      options.sleepInhibitionLeaseMs ?? DEFAULT_SLEEP_INHIBITION_LEASE_MS;
    this.sleepInhibitionStopRetryMs =
      options.sleepInhibitionStopRetryMs ?? DEFAULT_SLEEP_INHIBITION_STOP_RETRY_MS;
    let coordinator: DesktopOverlayCoordinator | null = null;
    let liveChrome: DesktopLiveChrome | null = null;

    const windows = (options.helperOptions?.platform ?? process.platform) === "win32";
    this.helperOptions = options.helperOptions;
    this.windowsHelper = windows ? new WindowsComputerUseHelper(options.helperOptions) : null;
    const threads = this.windowsThreads;
    const reading = this.reading;
    this.registry = new ComputerGrantRegistry({
      ...(options.initialFlags !== undefined ? { initialFlags: options.initialFlags } : {}),
      ...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
      callbacks: {
        onActiveGrantsChanged(activeCount) {
          coordinator?.onActiveGrantsChanged(activeCount);
        },
        onGrantRevoked: (grant, reason) => {
          if (grant.inspection && reason === "TARGET_EXITED") {
            this.exitedWindows.add(grant.grantId);
            if (this.exitedWindows.size > 128)
              this.exitedWindows.delete(this.exitedWindows.values().next().value!);
          }
          if (
            grant.inspection &&
            !["TURN_ENDED", "TARGET_EXITED", "APPROVAL_REPLACED", "ALLOW_ONCE_COMPLETED"].includes(
              reason,
            )
          )
            this.forgetWindows(
              (a) =>
                a.bundleId === grant.bundleId &&
                this.registry.callerMatches(a.caller, grant.caller),
            );
          if (grant.inspection) {
            const native = threads.get(grant.caller.threadId);
            if (reading.delete(grant.grantId)) void native?.abortInFlight();
            native?.scheduleIdleCheck();
          }
          if (grant.kind === "chrome_tab") {
            void liveChrome?.handleGrantRevoked(grant.grantId);
          }
          coordinator?.onGrantRevoked(grant.grantId);
        },
        onGrantPausedChanged: (grant) => {
          if (grant.inspection && grant.status === "paused")
            this.forgetWindows(
              (a) =>
                a.bundleId === grant.bundleId &&
                this.registry.callerMatches(a.caller, grant.caller),
            );
          if (windows) coordinator?.syncWindowsStop();
          if (grant.kind === "chrome_tab") {
            liveChrome?.handleGrantPausedChanged(grant);
          }
          if (grant.status === "active") {
            void coordinator?.refreshGrantOnPill(
              grant,
              "Resumed",
              grant.kind === "chrome_tab" ? "Background tab" : "Background",
            );
          }
        },
        onAbortInFlightNeeded(_reason, grant, foreground) {
          if (grant.inspection && foreground)
            void threads.get(grant.caller.threadId)?.cancelForeground();
          else if (grant.inspection) void threads.get(grant.caller.threadId)?.abortInFlight();
          else if (!windows) void helper.abortInFlight();
        },
      },
    });

    const helper = new MacosComputerUseHelper({
      ...options.helperOptions,
      hasActiveGrants: () => this.registry.listActiveGrants().length > 0,
      onPillEvent: (event) => {
        coordinator?.handlePillEvent(event);
      },
    });
    this.helper = helper;

    const overlayHooks = options.overlayHooks;
    coordinator = new DesktopOverlayCoordinator({
      registry: this.registry,
      helper: this.helper,
      hooks: {
        ...overlayHooks,
        hideWindowsOverlay: (id) => threads.get(id)?.hideOverlay(),
        onFocusThread: (id) => {
          if (!windows || !this.registry.foregroundMutex.currentHolder())
            overlayHooks?.onFocusThread?.(id);
        },
        onActiveGrantCountChanged: (activeCount) => {
          overlayHooks?.onActiveGrantCountChanged?.(activeCount);
          this.queueActiveControlPublish();
        },
        onTransportTeardown: async (reason) => {
          await this.stopWindowsInspection();
          await overlayHooks?.onTransportTeardown?.(reason);
          await liveChrome?.closeAll(reason);
        },
      },
    });
    this.overlay = coordinator;

    const baseExcluded = options.liveChromeOptions?.excludedOrigins ?? new Set<string>();
    const externalResolver = options.liveChromeOptions?.resolveExcludedOrigins;
    liveChrome = new DesktopLiveChrome({
      ...options.liveChromeOptions,
      registry: this.registry,
      overlay: this.overlay,
      excludedOrigins: baseExcluded,
      resolveExcludedOrigins: async () => {
        const merged = new Set<string>(baseExcluded);
        if (this.port > 0) {
          for (const origin of buildExcludedThreadlinesOrigins({ localServerPorts: [this.port] })) {
            merged.add(origin);
          }
        }
        if (externalResolver !== undefined) {
          const extra = await externalResolver();
          for (const origin of extra) {
            merged.add(origin);
          }
        }
        return merged;
      },
    });
    this.liveChrome = liveChrome;

    this.server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
  }

  async start(): Promise<DesktopControlEndpointInfo> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        this.server.off("error", onError);
        const addr = this.server.address();
        if (addr === null || typeof addr === "string") {
          reject(new Error("DesktopControlServer bound an unexpected address."));
          return;
        }
        this.port = addr.port;
        resolve();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      // Strictly loopback: never expose on non-loopback interfaces.
      this.server.listen(0, "127.0.0.1");
    });

    this.sweepTimer = setInterval(() => {
      for (const [id, picker] of this.pickers)
        if (picker.expires <= Date.now()) {
          this.pickers.delete(id);
          this.windowsThreads.get(picker.caller.threadId)?.scheduleIdleCheck();
        }
      this.cancelLaunches((t) => t.expires <= Date.now());
      this.pruneExited();
      this.registry.sweepExpiredLeases();
    }, LEASE_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref?.();

    if (this.windowsHelper) {
      const probe = await this.windowsHelper.call<{
        canInspect: boolean;
        canLaunch?: boolean;
        launchEnabled?: boolean;
        canForeground?: boolean;
        accessibility: string;
        protocolVersion?: number;
      }>("probe", undefined, 10000);
      this.windowsReady =
        probe.ok && probe.result.canInspect && probe.result.accessibility === "ready";
      // Read-only probes report canInteract=false even for a capable helper.
      const version = probe.ok ? (probe.result.protocolVersion ?? 0) : 0;
      this.windowsInteractionReady = this.windowsReady && version >= 2;
      this.windowsForegroundReady =
        this.windowsInteractionReady &&
        version >= 4 &&
        probe.ok &&
        probe.result.canForeground === true;
      this.windowsLaunchReady =
        this.windowsReady &&
        probe.ok &&
        probe.result.canLaunch === true &&
        probe.result.launchEnabled === false;
      this.managedWorkers = this.windowsInteractionReady && version >= 3;
    }
    return this.endpointInfo();
  }

  /** The current active control, as last published to listeners. */
  currentActiveControl(): ActiveComputerControl {
    return this.activeControl;
  }

  /**
   * Calls the listener now and whenever the number of controlled apps or
   * browser tabs changes. Returns the unsubscribe.
   */
  subscribeActiveControl(listener: ActiveComputerControlListener): () => void {
    this.activeControlListeners.add(listener);
    listener(this.activeControl);
    return () => {
      this.activeControlListeners.delete(listener);
    };
  }

  /**
   * The registry reports a change from inside its own revoke and sweep calls,
   * so the breakdown is read once those return, and a burst of changes (Stop
   * all revoking several grants) reaches listeners once.
   */
  private queueActiveControlPublish(): void {
    if (this.activeControlPublishQueued) return;
    this.activeControlPublishQueued = true;
    queueMicrotask(() => {
      this.activeControlPublishQueued = false;
      let apps = 0;
      let browserTabs = 0;
      for (const grant of this.registry.listActiveGrants()) {
        if (grant.kind === "chrome_tab") browserTabs += 1;
        else apps += 1;
      }
      if (apps === this.activeControl.apps && browserTabs === this.activeControl.browserTabs) {
        return;
      }
      this.activeControl = { apps, browserTabs };
      for (const listener of this.activeControlListeners) {
        listener(this.activeControl);
      }
    });
  }

  pauseFromWindowsPill(grantId: string, paused: boolean) {
    this.registry.sweepExpiredLeases();
    if (this.overlay.canToggleWindowsGrant(grantId, paused)) this.pauseGrant(grantId, paused, true);
  }

  private pauseGrant(
    grantId: string,
    paused: boolean,
    localDesktopClient: boolean,
  ): ComputerOpOutcome {
    const resumeForeground =
      !paused && this.registry.getGrant(grantId)?.inspection?.operation === "foreground";
    if (resumeForeground && localDesktopClient !== true)
      return {
        ok: false,
        error: {
          code: "UNTRUSTED_APPROVAL_CLIENT",
          message: "Resume mouse and keyboard access on the Windows PC.",
          retryable: false,
        },
      };
    const updated = this.registry.setPaused(grantId, paused);
    if (!updated) {
      return {
        ok: false,
        error: {
          code: "GRANT_NOT_FOUND",
          message: "No active grant matches grantId.",
          retryable: false,
        },
      };
    }
    if (resumeForeground) this.foregroundTakenOver = false;
    return { ok: true, result: { grantId, paused } };
  }

  // The native worker owns its window IDs. Aborting a blocked read must not
  // invalidate another thread's grants or its pending window picker.
  private inspectionWorker(threadId: string) {
    const existing = this.windowsThreads.get(threadId);
    if (existing) return existing;
    const worker = new WindowsComputerUseHelper({
      ...this.helperOptions,
      managed: this.managedWorkers,
      launchCapable: this.windowsLaunchReady,
      launchEnabled: this.registry.getFeatureFlags().enableWindowsAppLaunch === true,
      foregroundCapable: this.windowsForegroundReady,
      foreground: this.registry.getFeatureFlags().enableWindowsForegroundControl === true,
      onMonitor: (id, point) => this.overlay.setWindowsMonitor(id, point),
      onTakeover: () => {
        this.foregroundTakenOver = true;
        this.forgetWindows(() => true);
        this.launchEpoch++;
        this.cancelLaunches(() => true);
        this.registry.cancelQueuedForeground();
        this.foregroundEpoch++;
        for (const [id, p] of this.pickers)
          if (p.fromLaunch || p.operation === "foreground") this.pickers.delete(id);
      },
      interaction: this.registry.getFeatureFlags().enableWindowsAppInteraction === true,
      onWorkerReset: () => {
        if (this.windowsThreads.get(threadId) !== worker) return;
        if (!worker.isRunning()) this.windowsThreads.delete(threadId);
        this.forgetWindows((a) => a.caller.threadId === threadId);
        for (const caller of this.launchPreflights)
          if (caller.threadId === threadId) this.launchPreflights.delete(caller);
        this.cancelLaunches((t) => t.caller.threadId === threadId);
        for (const [id, picker] of this.pickers)
          if (picker.caller.threadId === threadId) this.pickers.delete(id);
        for (const grant of this.registry.listActiveGrants()) {
          if (!grant.inspection || grant.caller.threadId !== threadId) continue;
          this.reading.delete(grant.grantId);
          this.registry.revokeGrant(grant.grantId, "WORKER_RESET");
        }
      },
      hasActiveNativeGrants: () =>
        Array.from(this.approvals.values()).some((a) => a.caller.threadId === threadId) ||
        Array.from(this.launches.values()).some((t) => t.caller.threadId === threadId) ||
        Array.from(this.pickers.values()).some((p) => p.caller.threadId === threadId) ||
        this.registry
          .listActiveGrants()
          .some((g) => g.inspection && g.caller.threadId === threadId),
    });
    this.windowsThreads.set(threadId, worker);
    return worker;
  }

  private async stopWindowsInspection() {
    this.forgetWindows(() => true);
    this.launchEpoch++;
    this.cancelLaunches(() => true);
    this.pickers.clear();
    const workers = [...this.windowsThreads.values()];
    this.windowsThreads.clear();
    await Promise.all([this.windowsHelper?.stop(), ...workers.map((worker) => worker.stop())]);
  }

  endpointInfo(): DesktopControlEndpointInfo {
    return {
      url: `http://127.0.0.1:${this.port}`,
      token: this.token,
      port: this.port,
      ...(this.windowsLaunchReady ? { windowsAppLaunch: true } : {}),
      ...(this.windowsReady ? { windowsAppInspection: true } : {}),
      ...(this.windowsForegroundReady ? { windowsForegroundControl: true } : {}),
      ...(this.windowsInteractionReady ? { windowsAppInteraction: true } : {}),
    };
  }

  private enqueueSleepInhibition<T>(task: () => Promise<T>): Promise<T> {
    const run = this.sleepInhibitionChain.then(task, task);
    this.sleepInhibitionChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private clearSleepInhibitionTimer(): void {
    if (this.sleepInhibitionExpiryTimer !== null) {
      clearTimeout(this.sleepInhibitionExpiryTimer);
      this.sleepInhibitionExpiryTimer = null;
    }
  }

  private clearSleepInhibitionRetryTimer(): void {
    if (this.sleepInhibitionRetryTimer !== null) {
      clearTimeout(this.sleepInhibitionRetryTimer);
      this.sleepInhibitionRetryTimer = null;
    }
  }

  private scheduleSleepInhibitionReleaseRetry(): void {
    if (
      this.closed ||
      this.pendingReleaseBlockerIds.size === 0 ||
      this.sleepInhibitionRetryTimer !== null
    ) {
      return;
    }
    const retryTimer = setTimeout(() => {
      this.sleepInhibitionRetryTimer = null;
      void this.enqueueSleepInhibition(() => this.drainPendingReleaseBlockers());
    }, this.sleepInhibitionStopRetryMs);
    retryTimer.unref?.();
    this.sleepInhibitionRetryTimer = retryTimer;
  }

  private async drainPendingReleaseBlockers(): Promise<void> {
    if (this.pendingReleaseBlockerIds.size === 0) {
      this.clearSleepInhibitionRetryTimer();
      return;
    }
    const hooks = this.powerSaveBlockerHooks;
    if (!hooks) {
      this.pendingReleaseBlockerIds.clear();
      this.clearSleepInhibitionRetryTimer();
      return;
    }
    for (const blockerId of this.pendingReleaseBlockerIds) {
      try {
        await hooks.stop(blockerId);
        this.pendingReleaseBlockerIds.delete(blockerId);
      } catch {
        // Retain blockerId so a later release, retry timer, exit, or close retries stop().
      }
    }
    if (this.pendingReleaseBlockerIds.size > 0) {
      this.scheduleSleepInhibitionReleaseRetry();
    } else {
      this.clearSleepInhibitionRetryTimer();
    }
  }

  private async releaseSleepInhibitionUnchecked(): Promise<void> {
    this.clearSleepInhibitionTimer();
    if (this.sleepInhibitionBlockerId !== null) {
      this.pendingReleaseBlockerIds.add(this.sleepInhibitionBlockerId);
      this.sleepInhibitionBlockerId = null;
    }
    await this.drainPendingReleaseBlockers();
  }

  /** Called by DesktopBackendManager right before starting a new local backend launch. */
  async onBackendStarting(desktopLaunchId?: string): Promise<void> {
    const normalizedLaunchId =
      typeof desktopLaunchId === "string" && desktopLaunchId.trim().length > 0
        ? desktopLaunchId.trim()
        : null;
    this.sleepInhibitionGeneration += 1;
    this.activeBackendLaunchId = normalizedLaunchId;
    this.sleepInhibitionAccepting = true;
    await this.enqueueSleepInhibition(() => this.releaseSleepInhibitionUnchecked());
  }

  /** Called by DesktopBackendManager whenever the spawned local backend exits or restarts. */
  async onBackendExited(): Promise<void> {
    // Synchronously invalidate the active backend generation before awaiting so
    // any buffered or in-flight `active: true` sleep-inhibition request from the
    // shutting-down backend cannot reacquire a blocker.
    this.sleepInhibitionAccepting = false;
    this.sleepInhibitionGeneration += 1;
    this.activeBackendLaunchId = null;
    await this.enqueueSleepInhibition(() => this.releaseSleepInhibitionUnchecked());
    await this.overlay.stopAll("BACKEND_EXITED");
    await this.liveChrome.closeAll();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.sleepInhibitionAccepting = false;
    this.sleepInhibitionGeneration += 1;
    this.activeBackendLaunchId = null;
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.clearSleepInhibitionRetryTimer();
    await this.enqueueSleepInhibition(() => this.releaseSleepInhibitionUnchecked());
    await this.liveChrome.closeAll();
    await this.overlay.dispose();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (!timingSafeBearerMatch(req.headers.authorization, this.token)) {
      this.sendJson(res, 401, {
        ok: false,
        error: {
          code: "UNAUTHORIZED",
          message: "Desktop control bearer token required.",
          retryable: false,
        },
      });
      return;
    }

    const url = req.url?.split("?")[0] ?? "/";

    if (req.method === "GET" && url === "/v1/grants") {
      this.sendJson(res, 200, {
        ok: true,
        result: {
          flags: this.registry.getFeatureFlags(),
          grants: this.registry.listActiveGrants(),
        },
      });
      return;
    }

    if (req.method !== "POST") {
      this.sendJson(res, 405, {
        ok: false,
        error: { code: "METHOD_NOT_ALLOWED", message: "Use POST.", retryable: false },
      });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await this.readJsonBody(req);
    } catch (err) {
      this.sendJson(res, 400, {
        ok: false,
        error: {
          code: "INVALID_REQUEST",
          message: err instanceof Error ? err.message : "Malformed JSON body.",
          retryable: false,
        },
      });
      return;
    }

    const requestAbort = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) {
        requestAbort.abort();
      }
    };
    res.once("close", onClose);
    try {
      const outcome = await this.dispatchPost(url, body, requestAbort.signal);
      if (!res.writableEnded) {
        this.sendJson(res, outcome.ok ? 200 : 400, outcome);
      }
    } finally {
      res.off("close", onClose);
    }
  }

  private async dispatchPost(
    route: string,
    body: Record<string, unknown>,
    requestSignal: AbortSignal,
  ): Promise<ComputerOpOutcome> {
    if (route === "/v1/power/sleep-inhibition") {
      if (typeof body.active !== "boolean") {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "active boolean is required.",
            retryable: false,
          },
        };
      }
      const hooks = this.powerSaveBlockerHooks;
      if (!hooks) {
        return { ok: true, result: { supported: false, active: false } };
      }
      const active = body.active;
      const requestLaunchId =
        typeof body.desktopLaunchId === "string" && body.desktopLaunchId.trim().length > 0
          ? body.desktopLaunchId.trim()
          : undefined;
      const leaseMs = this.sleepInhibitionLeaseMs;

      return this.enqueueSleepInhibition(async (): Promise<ComputerOpOutcome> => {
        if (!active) {
          // A late release from an older backend launch must not drop a newer
          // launch's active sleep assertion.
          if (
            this.activeBackendLaunchId !== null &&
            requestLaunchId !== this.activeBackendLaunchId
          ) {
            return {
              ok: true,
              result: { supported: true, active: this.sleepInhibitionBlockerId !== null },
            };
          }
          await this.releaseSleepInhibitionUnchecked();
          return {
            ok: true,
            result: {
              supported: true,
              active:
                this.sleepInhibitionBlockerId !== null || this.pendingReleaseBlockerIds.size > 0,
            },
          };
        }

        if (
          requestSignal.aborted ||
          this.closed ||
          !this.sleepInhibitionAccepting ||
          (this.activeBackendLaunchId !== null && requestLaunchId !== this.activeBackendLaunchId)
        ) {
          return { ok: true, result: { supported: false, active: false } };
        }

        await this.drainPendingReleaseBlockers();
        const generation = this.sleepInhibitionGeneration;
        if (this.sleepInhibitionBlockerId === null) {
          let blockerId: number;
          try {
            blockerId = await hooks.preventAppSuspension();
          } catch {
            return { ok: true, result: { supported: false, active: false } };
          }
          if (
            requestSignal.aborted ||
            this.closed ||
            !this.sleepInhibitionAccepting ||
            this.sleepInhibitionGeneration !== generation
          ) {
            this.pendingReleaseBlockerIds.add(blockerId);
            await this.drainPendingReleaseBlockers();
            return { ok: true, result: { supported: false, active: false } };
          }
          this.sleepInhibitionBlockerId = blockerId;
        }

        this.clearSleepInhibitionTimer();
        const expiryTimer = setTimeout(() => {
          void this.enqueueSleepInhibition(async () => {
            if (
              this.sleepInhibitionExpiryTimer === expiryTimer &&
              this.sleepInhibitionGeneration === generation
            ) {
              await this.releaseSleepInhibitionUnchecked();
            }
          });
        }, leaseMs);
        expiryTimer.unref?.();
        this.sleepInhibitionExpiryTimer = expiryTimer;

        return { ok: true, result: { supported: true, active: true, leaseMs } };
      });
    }

    if (route === "/v1/updates") {
      if (!this.updateHandler) return { ok: true, result: null };
      try {
        // The backend releases its admission hold on a bridge timeout. Never
        // start a queued request once that deadline has passed.
        if (
          requestSignal.aborted ||
          typeof body.validUntil !== "number" ||
          body.validUntil <= Date.now()
        ) {
          throw new Error("Expired request");
        }
        const command = decodeUpdateCommand(body.command);
        return { ok: true, result: await this.updateHandler(command) };
      } catch {
        return {
          ok: false,
          error: { code: "INVALID_REQUEST", message: "Review the update again.", retryable: false },
        };
      }
    }

    if (route === "/v1/probe") {
      return (this.windowsHelper ?? this.helper).call("probe", undefined, 10_000);
    }

    if (route === "/v1/settings/sync") {
      const current = this.registry.getFeatureFlags();
      const enableComputerUse =
        typeof body.enableComputerUse === "boolean"
          ? body.enableComputerUse
          : current.enableComputerUse;
      const enableChromeControl =
        typeof body.enableChromeControl === "boolean"
          ? body.enableChromeControl
          : current.enableChromeControl;
      const enableWindowsAppInspection =
        this.windowsReady && body.enableWindowsAppInspection === true;
      const enableWindowsAppLaunch =
        enableWindowsAppInspection &&
        this.windowsLaunchReady &&
        body.enableWindowsAppLaunch === true;
      const enableWindowsAppInteraction =
        enableWindowsAppInspection &&
        this.windowsInteractionReady &&
        body.enableWindowsAppInteraction === true;
      const enableWindowsForegroundControl =
        enableWindowsAppInteraction &&
        this.windowsForegroundReady &&
        body.enableWindowsForegroundControl === true;
      const windowsBlockedApps = Array.isArray(body.windowsBlockedApps)
        ? body.windowsBlockedApps.filter((v): v is string => typeof v === "string")
        : [];
      const computerAppApprovalMode = body.computerAppApprovalMode === "always" ? "always" : "ask";
      const chromeApprovalMode = body.chromeApprovalMode === "always" ? "always" : "ask";
      this.registry.setFeatureFlags({
        computerAppApprovalMode,
        chromeApprovalMode,
        computerBlockedApps: Array.isArray(body.computerBlockedApps)
          ? body.computerBlockedApps.filter((v): v is string => typeof v === "string")
          : [],
        blockedBrowserIds: Array.isArray(body.blockedBrowserIds)
          ? body.blockedBrowserIds.filter((v): v is string => typeof v === "string")
          : [],
        enableComputerUse: !this.windowsHelper && enableComputerUse,
        enableChromeControl,
        ...(this.windowsHelper
          ? {
              enableWindowsAppInspection,
              enableWindowsAppLaunch,
              enableWindowsAppInteraction,
              enableWindowsForegroundControl,
              windowsBlockedApps,
            }
          : {}),
      });
      if (this.windowsHelper) {
        if (computerAppApprovalMode !== "always") {
          this.cancelLaunches((t) => t.automatic === true);
          for (const [id, p] of this.pickers) if (p.automatic) this.pickers.delete(id);
        }
        this.overlay.syncWindowsStop();
        this.forgetWindows(
          (a) =>
            !enableWindowsAppInspection ||
            (current.enableWindowsAppInteraction && !enableWindowsAppInteraction) ||
            (current.enableWindowsForegroundControl && !enableWindowsForegroundControl) ||
            (current.enableWindowsAppLaunch === true && !enableWindowsAppLaunch) ||
            (a.access !== "snapshot" && !enableWindowsAppInteraction) ||
            (a.access === "foreground" && !enableWindowsForegroundControl) ||
            windowsBlockedApps.includes(a.bundleId) ||
            windowsBlockedApps.includes(a.blockId),
        );
        if (!!current.enableWindowsAppLaunch !== enableWindowsAppLaunch) this.launchEpoch++;
        this.cancelLaunches(
          (t) =>
            !enableWindowsAppLaunch ||
            windowsBlockedApps.includes(t.info.bundleId) ||
            windowsBlockedApps.includes(t.info.blockId ?? t.info.bundleId) ||
            (t.running &&
              ((t.access !== "snapshot" && !enableWindowsAppInteraction) ||
                (t.access === "foreground" && !enableWindowsForegroundControl))),
        );
        if (
          !!current.enableWindowsAppLaunch !== enableWindowsAppLaunch &&
          enableWindowsAppInspection
        )
          await Promise.all(
            [...this.windowsThreads.values()].map((worker) =>
              worker.setLaunch(enableWindowsAppLaunch),
            ),
          );
        for (const [id, p] of this.pickers)
          if (
            !enableWindowsAppInspection ||
            (p.fromLaunch && !enableWindowsAppLaunch) ||
            (p.operation === "interact" && !enableWindowsAppInteraction) ||
            (p.operation === "foreground" && !enableWindowsForegroundControl) ||
            windowsBlockedApps.includes(p.blockId)
          )
            this.pickers.delete(id);
        if (
          current.enableWindowsAppInteraction !== enableWindowsAppInteraction ||
          current.enableWindowsForegroundControl !== enableWindowsForegroundControl
        ) {
          if (current.enableWindowsAppInteraction !== enableWindowsAppInteraction)
            this.interactionEpoch++;
          this.foregroundEpoch++;
          if (enableWindowsAppInspection)
            await Promise.all(
              [...this.windowsThreads.values()].map((worker) =>
                Promise.all([
                  worker.setInteraction(enableWindowsAppInteraction),
                  worker.setForeground(enableWindowsForegroundControl),
                ]),
              ),
            );
        }
        if (current.enableWindowsAppInspection && !enableWindowsAppInspection)
          await this.stopWindowsInspection();
      }
      // Ensure idle or pending Chrome CDP sockets close immediately when Chrome control flips off.
      if (!enableChromeControl) {
        await this.liveChrome.closeAll("CHROME_CONTROL_DISABLED");
      }
      return { ok: true, result: this.registry.getFeatureFlags() };
    }

    const refused = (message: string, code = "TARGET_MISMATCH") => ({
      ok: false as const,
      error: { code, message, retryable: false },
    });
    if (this.windowsHelper && route.startsWith("/v1/computer/")) {
      const flags = this.registry.getFeatureFlags();
      if (!flags.enableWindowsAppInspection)
        return refused("Windows inspection is disabled.", "COMPUTER_USE_DISABLED");
      const caller = parseCallerIdentity(body.caller);
      if (
        !caller ||
        this.closed ||
        !this.sleepInhibitionAccepting ||
        (this.activeBackendLaunchId && caller.desktopLaunchId !== this.activeBackendLaunchId)
      )
        return refused("Invalid inspection caller.");
      if (
        route === "/v1/computer/installed_apps" ||
        route === "/v1/computer/launch_info" ||
        route === "/v1/computer/launch_app"
      ) {
        if (!flags.enableWindowsAppLaunch)
          return refused("Windows app launching is off.", "COMPUTER_USE_DISABLED");
        const epoch = this.launchEpoch;
        const worker = this.inspectionWorker(caller.threadId);
        const live = () =>
          !requestSignal.aborted &&
          epoch === this.launchEpoch &&
          this.windowsThreads.get(caller.threadId) === worker &&
          this.registry.getFeatureFlags().enableWindowsAppLaunch;
        const eligible = (app: LaunchInfo) => {
          const blocked = this.registry.getFeatureFlags().windowsBlockedApps;
          return (
            stableWindowsAppId(app.bundleId) &&
            !!app.publisher?.trim() &&
            !blocked?.includes(app.bundleId) &&
            !blocked?.includes(app.blockId ?? app.bundleId)
          );
        };
        if (route === "/v1/computer/installed_apps") {
          const result = await worker.call<{ apps: LaunchInfo[] }>(
            "installed_apps",
            typeof body.query === "string" ? { query: body.query } : {},
            22_000,
          );
          if (!result.ok) return result;
          if (!live()) return refused("Discovery stopped.", "USER_STOPPED");
          return {
            ok: true,
            result: {
              apps: result.result.apps
                .filter(eligible)
                .map(
                  ({
                    launchId,
                    bundleId,
                    appName,
                    publisher,
                    resolvedTarget,
                    source,
                    blockId,
                  }) => ({
                    launchId,
                    bundleId,
                    appName,
                    publisher,
                    source,
                    blockId,
                    resolvedTarget: resolvedTarget.split(/[\\/]/u).pop(),
                  }),
                ),
            },
          };
        }
        const launchId = body.launchId;
        if (typeof launchId !== "string" || !launchId) return refused("Choose an installed app.");
        if (route === "/v1/computer/launch_info") {
          this.launchPreflights.add(caller);
          const info = await worker.call<LaunchInfo>("launch_info", { launchId }, 22_000);
          if (!this.launchPreflights.delete(caller))
            return refused("Launch stopped.", "USER_STOPPED");
          if (!info.ok) return info;
          if (
            !live() ||
            info.result.launchId !== launchId ||
            !info.result.resolvedTarget ||
            !eligible(info.result)
          )
            return refused("This app cannot be launched.", "TARGET_BLOCKED");
          if (this.launches.size >= 64) return refused("Too many launch requests.", "BUSY");
          const launchTicket = crypto.randomUUID();
          const current = this.registry.getFeatureFlags();
          const access =
            current.enableWindowsForegroundControl && !this.foregroundTakenOver
              ? "foreground"
              : current.enableWindowsAppInteraction
                ? "interact"
                : "snapshot";
          const reuse =
            !this.foregroundTakenOver &&
            [...this.approvals].find(
              ([, a]) =>
                a.local &&
                this.registry.callerMatches(a.caller, caller) &&
                a.bundleId === info.result.bundleId &&
                a.publisher === info.result.publisher &&
                a.blockId === (info.result.blockId ?? info.result.bundleId) &&
                windowsAccessAllows(access, a.access) &&
                this.processExited(a.pid),
            );
          this.launches.set(launchTicket, {
            caller,
            info: info.result,
            access,
            running: false,
            expires: Date.now() + 125_000,
          });
          return {
            ok: true,
            result: {
              ...info.result,
              launchTicket,
              requiresConfirmation: this.foregroundTakenOver,
              access,
              ...(reuse ? { reuseToken: reuse[0] } : {}),
            },
          };
        }
        const id = typeof body.launchTicket === "string" ? body.launchTicket : "";
        const ticket = this.launches.get(id);
        if (
          !ticket ||
          ticket.running ||
          !this.registry.callerMatches(ticket.caller, caller) ||
          ticket.info.launchId !== launchId ||
          ticket.info.bundleId !== body.bundleId ||
          ticket.expires <= Date.now()
        )
          return refused("Launch approval expired.", "PICKER_EXPIRED");
        const { info } = ticket;
        const token = typeof body.reuseToken === "string" ? body.reuseToken : undefined;
        const prior = token ? this.approvals.get(token) : undefined;
        if (
          body.reuseToken !== undefined &&
          (!prior ||
            !prior.local ||
            !this.registry.callerMatches(prior.caller, caller) ||
            prior.bundleId !== info.bundleId ||
            prior.publisher !== info.publisher ||
            prior.blockId !== (info.blockId ?? info.bundleId) ||
            !windowsAccessAllows(ticket.access, prior.access) ||
            this.foregroundTakenOver ||
            !this.processExited(prior.pid) ||
            [...this.launches.values(), ...this.pickers.values()].some(
              (p) => p.reuseToken === token,
            ) ||
            body.bind !== true)
        )
          return refused("Launch approval expired.", "PICKER_EXPIRED");
        const access = prior?.access ?? ticket.access;
        if (token) ticket.reuseToken = token;
        const bind = body.bind;
        ticket.automatic = body.automatic === true;
        if (
          ticket.automatic &&
          (token || !bind || this.foregroundTakenOver || flags.computerAppApprovalMode !== "always")
        )
          return refused("Launch needs approval.", "INVALID_APPROVAL_DECISION");
        const canBind = () => {
          const current = this.registry.getFeatureFlags();
          return (
            access === "snapshot" ||
            (current.enableWindowsAppInteraction &&
              body.confirmInteraction === true &&
              (access !== "foreground" ||
                (current.enableWindowsForegroundControl &&
                  body.confirmForeground === true &&
                  !this.foregroundTakenOver)))
          );
        };
        if (
          typeof bind !== "boolean" ||
          body.confirmLaunch !== true ||
          (bind && (!canBind() || access !== body.access))
        )
          return refused(
            "Confirm the launch and window access on this PC.",
            "INVALID_APPROVAL_DECISION",
          );
        if (this.registry.foregroundMutex.currentHolder())
          return refused("Another action is active.", "BUSY");
        ticket.running = true;
        // The approval deadline only limits when a launch may start. Bound queue time separately.
        ticket.expires = Date.now() + 25_000;
        const abort = () => this.cancelLaunches((t) => t === ticket);
        requestSignal.addEventListener("abort", abort, { once: true });
        const valid = () =>
          live() &&
          this.launches.get(id) === ticket &&
          (!ticket.automatic ||
            (!this.foregroundTakenOver &&
              this.registry.getFeatureFlags().computerAppApprovalMode === "always")) &&
          (!token || this.approvals.get(token) === prior) &&
          ticket.expires > Date.now() &&
          eligible(info) &&
          (!bind || canBind());
        // Opening an app can take focus. Hold the same lock as foreground input.
        const lock = "launch:" + id;
        try {
          if (!(await this.registry.foregroundMutex.acquire(lock)) || !valid())
            return refused("Launch stopped.", "USER_STOPPED");
          // The two native RPCs have their own deadlines once dispatched.
          ticket.expires = Number.POSITIVE_INFINITY;
          const fresh = await worker.call<LaunchInfo>("launch_info", { launchId }, 22_000);
          if (!fresh.ok) return fresh;
          if (
            !valid() ||
            fresh.result.launchId !== launchId ||
            fresh.result.bundleId !== info.bundleId ||
            fresh.result.publisher !== info.publisher ||
            fresh.result.resolvedTarget !== info.resolvedTarget ||
            fresh.result.blockId !== info.blockId ||
            fresh.result.source !== info.source ||
            !eligible(fresh.result)
          )
            return refused("Launch target changed.", "TARGET_MISMATCH");
          const opened = await worker.call<
            LaunchInfo & {
              launched: boolean;
              bound: boolean;
              disabled?: boolean;
              pid: number;
              reason?: string;
              title: string;
              windowId: number;
            }
          >("launch_app", { launchId, bind }, 22_000);
          if (!opened.ok) return opened;
          const app = opened.result;
          if (!valid() || app.launched !== true)
            return refused("Launch stopped. Check the app before retrying.", "OUTCOME_UNKNOWN");
          if (!bind) return { ok: true, result: { launched: true, bound: false } };
          const unbound = {
            ok: true as const,
            result: { launched: true, bound: false, reason: "UNBOUND" },
          };
          if (
            app.bundleId !== info.bundleId ||
            app.publisher !== info.publisher ||
            !eligible(app) ||
            (app.blockId ?? app.bundleId) !== (info.blockId ?? info.bundleId) ||
            !Number.isSafeInteger(app.pid) ||
            app.pid <= 0
          )
            return unbound;
          const identity = { pid: app.pid, bundleId: info.bundleId, appName: info.appName };
          if (!app.bound)
            return app.reason === "MULTIPLE_WINDOWS"
              ? {
                  ok: true,
                  result: { ...identity, launched: true, bound: false, reason: app.reason },
                }
              : unbound;
          if (
            !Number.isSafeInteger(app.windowId) ||
            app.windowId <= 0 ||
            typeof app.title !== "string"
          )
            return unbound;
          this.pickers.set(id, {
            caller,
            fromLaunch: true,
            automatic: ticket.automatic,
            publisher: info.publisher,
            ...(token ? { reuseToken: token } : {}),
            unified: true,
            operation: access,
            blockId: info.blockId ?? info.bundleId,
            bundleId: info.bundleId,
            pid: app.pid,
            ids: [app.windowId],
            expires: Date.now() + 10_000,
          });
          return {
            ok: true,
            result: {
              ...identity,
              launched: true,
              bound: true,
              ...(app.disabled === true ? { disabled: true } : {}),
              windowId: app.windowId,
              title: app.title,
            },
          };
        } finally {
          this.registry.foregroundMutex.release(lock);
          this.launches.delete(id);
          requestSignal.removeEventListener("abort", abort);
          worker.scheduleIdleCheck();
        }
      }
      if (route === "/v1/computer/apps") {
        const result = await this.inspectionWorker(caller.threadId).call<{
          apps: { blockId: string }[];
        }>("apps");
        if (!result.ok) return result;
        const current = this.registry.getFeatureFlags();
        if (!current.enableWindowsAppInspection)
          return refused("Inspection stopped.", "USER_STOPPED");
        return {
          ok: true,
          result: {
            apps: result.result.apps.filter(
              (app) => !current.windowsBlockedApps?.includes(app.blockId),
            ),
          },
        };
      }
      if (route === "/v1/computer/cancel_picker") {
        const id = typeof body.pickerId === "string" ? body.pickerId : "";
        this.cancelLaunches(
          (t, key) => key === id && this.registry.callerMatches(t.caller, caller),
        );
        const picker = this.pickers.get(id);
        if (picker && this.registry.callerMatches(picker.caller, caller)) {
          this.pickers.delete(id);
          this.windowsThreads.get(caller.threadId)?.scheduleIdleCheck();
        }
        return { ok: true, result: {} };
      }
      if (route === "/v1/computer/app_windows" || route === "/v1/computer/window_info") {
        const { pid, bundleId, operation, windowId } = body;
        const unified = body.access !== undefined;
        const access = body.access;
        if (
          unified &&
          ((access !== "snapshot" && access !== "interact" && access !== "foreground") ||
            typeof operation !== "string" ||
            !windowsAccessAllows(access, operation) ||
            (access === "foreground" && !flags.enableWindowsForegroundControl) ||
            (access !== "snapshot" && !flags.enableWindowsAppInteraction))
        )
          return refused("Invalid access for this window.");
        const ceiling = unified ? (access as WindowsWindowAccess) : undefined;
        const epoch =
          (ceiling ?? operation) === "foreground" ? this.foregroundEpoch : this.interactionEpoch;
        const interact = route === "/v1/computer/window_info";
        if (
          typeof pid !== "number" ||
          typeof bundleId !== "string" ||
          flags.windowsBlockedApps?.includes(bundleId) ||
          (operation !== "snapshot" &&
            operation !== "screenshot" &&
            operation !== "interact" &&
            operation !== "foreground") ||
          (operation === "foreground" && !flags.enableWindowsForegroundControl) ||
          interact !== (operation === "interact" || operation === "foreground") ||
          (interact && (!flags.enableWindowsAppInteraction || !Number.isSafeInteger(windowId)))
        )
          return refused("Invalid inspection request.");
        const worker = this.inspectionWorker(caller.threadId);
        const res = await worker.call<{
          blockId: string;
          appName: string;
          publisher: string;
          windows: Array<{ windowId: number; title: string }>;
          title?: string;
          windowId?: number;
          pid?: number;
          bundleId?: string;
        }>(interact ? "window_info" : "app_windows", {
          pid,
          bundleId,
          ...(interact ? { windowId } : {}),
        });
        if (!res.ok) return res;
        const current = this.registry.getFeatureFlags();
        if (!current.enableWindowsAppInspection)
          return refused("Inspection stopped.", "USER_STOPPED");
        if (
          (ceiling === "foreground" && epoch !== this.foregroundEpoch) ||
          (ceiling === "interact" && epoch !== this.interactionEpoch) ||
          (interact &&
            (epoch !==
              ((ceiling ?? operation) === "foreground"
                ? this.foregroundEpoch
                : this.interactionEpoch) ||
              !current.enableWindowsAppInteraction ||
              (operation === "foreground" && !current.enableWindowsForegroundControl) ||
              res.result.windowId !== windowId ||
              res.result.pid !== pid ||
              res.result.bundleId !== bundleId ||
              typeof res.result.title !== "string"))
        )
          return refused("Window interaction is unavailable.");
        const windows = interact
          ? [{ windowId: res.result.windowId!, title: res.result.title! }]
          : res.result.windows;
        if (this.windowsThreads.get(caller.threadId) !== worker)
          return refused("Inspection stopped.", "USER_STOPPED");
        if (
          current.windowsBlockedApps?.includes(bundleId) ||
          current.windowsBlockedApps?.includes(res.result.blockId)
        )
          return refused("App blocked.", "TARGET_BLOCKED");
        for (const [key, p] of this.pickers) if (p.expires < Date.now()) this.pickers.delete(key);
        // A tray app may close its window but keep the same process alive.
        if (!interact && windows.length < 100) {
          for (const g of this.registry.listActiveGrants()) {
            if (
              g.inspection?.pid === pid &&
              g.bundleId === bundleId &&
              this.registry.callerMatches(g.caller, caller) &&
              !windows.some((w) => w.windowId === g.inspection!.windowId)
            )
              this.registry.revokeGrant(g.grantId, "TARGET_EXITED");
          }
        }
        if (!windows.length) return refused("No eligible windows are open.", "TARGET_NOT_FOUND");
        if (body.listOnly === true) return { ok: true, result: res.result };
        if (this.pickers.size >= 128) return refused("Too many pending window requests.", "BUSY");
        const pickerId = crypto.randomUUID();
        const prior =
          typeof body.threadToken === "string" ? this.approvals.get(body.threadToken) : undefined;
        const reusable =
          prior &&
          this.registry.callerMatches(prior.caller, caller) &&
          prior.bundleId === bundleId &&
          prior.blockId === res.result.blockId &&
          prior.publisher === res.result.publisher &&
          prior.access === ceiling &&
          (prior.pid === pid
            ? windows.some((w) => w.windowId === prior.windowId)
            : !interact &&
              stableWindowsAppId(bundleId) &&
              !!prior.publisher.trim() &&
              windows.length === 1 &&
              this.processExited(prior.pid));
        this.pickers.set(pickerId, {
          blockId: res.result.blockId,
          publisher: res.result.publisher,
          caller,
          pid,
          bundleId,
          operation: ceiling ?? operation,
          unified,
          ids: windows.map((w) => w.windowId),
          expires: Date.now() + 125000,
        });
        return {
          ok: true,
          result: {
            ...res.result,
            windows,
            pickerId,
            requiresConfirmation: ceiling === "foreground" && this.foregroundTakenOver,
            ...(reusable ? { threadToken: body.threadToken } : {}),
          },
        };
      }
      if (route === "/v1/computer/action") {
        const { action, params, grantId } = body;
        if (
          !flags.enableWindowsAppInteraction ||
          typeof action !== "string" ||
          !isPlainObject(params) ||
          !validWindowsAction(action, params, flags.enableWindowsForegroundControl === true)
        )
          return refused("Unsupported Windows action.", "UNSUPPORTED_ACTION");
        const { pid, windowId, bundleId, mode, ...options } = params;
        const foreground = mode === "foreground";
        if (isWindowsOcrRef(options.ref) && !foreground)
          return refused("OCR refs require explicit foreground control.", "NEEDS_FOREGROUND");
        if (
          typeof pid !== "number" ||
          typeof windowId !== "number" ||
          typeof bundleId !== "string" ||
          typeof grantId !== "string"
        )
          return refused("Missing window identity.");
        let once = false;
        const result = await this.registry.runSerializedMutation({
          grantId,
          caller,
          expectedKind: "app",
          expectedBundleId: bundleId,
          isForeground: foreground,
          inspection: { pid, windowId, operation: foreground ? "foreground" : "interact" },
          execute: async (grant) => {
            once = grant.inspection?.once === true;
            if (once) grant.consumed = true;
            const worker = this.windowsThreads.get(caller.threadId);
            if (!worker) return refused("Window access ended.", "GRANT_REVOKED");
            const pauseEpoch = grant.pauseEpoch;
            const labels: Record<string, string> = {
              click: "Clicking",
              type: "Typing",
              drag: "Dragging",
              scroll: "Scrolling",
              press: "Pressing a key",
              app: foreground ? "Focusing window" : "Choosing menu item",
            };
            const overlayId = this.overlay.beginWindowsAction(
              grant,
              labels[action] ?? "Working",
              foreground,
            );
            const reply = await worker
              .call(foreground ? "foreground_" + action : action === "app" ? "menu" : action, {
                pid,
                windowId,
                bundleId,
                ...options,
                overlayId,
              })
              .finally(() => this.overlay.finishWindowsAction(overlayId));
            this.registry.sweepExpiredLeases();
            if (
              ((grant.status !== "active" || grant.pauseEpoch !== pauseEpoch) &&
                (reply.ok || reply.error.code !== "USER_TOOK_CONTROL")) ||
              (foreground && grant.inspection?.operation !== "foreground") ||
              grant.inspection?.operation === "snapshot" ||
              (!reply.ok &&
                ["TIMEOUT", "HELPER_DISCONNECTED", "ABORTED"].includes(reply.error.code))
            )
              return {
                ok: false,
                error: {
                  code: "OUTCOME_UNKNOWN",
                  message: "Inspect the window before retrying.",
                  retryable: false,
                  inspectBeforeRetry: true,
                },
              };
            return reply;
          },
        });
        if (once) this.registry.revokeGrant(grantId, "ALLOW_ONCE_COMPLETED");
        else if (foreground && this.registry.getGrant(grantId)?.inspection?.unified)
          this.overlay.syncWindowsStop();
        return result;
      }
      const operation =
        route === "/v1/computer/snapshot"
          ? "snapshot"
          : route === "/v1/computer/screenshot"
            ? "screenshot"
            : null;
      if (!operation) return refused("Windows inspection is read-only.", "UNSUPPORTED_ACTION");
      const params = body.params;
      if (
        !isPlainObject(params) ||
        typeof body.grantId !== "string" ||
        typeof params.bundleId !== "string"
      )
        return refused("Missing window grant.");
      const auth = this.registry.authorizeCall({
        caller,
        grantId: body.grantId,
        expectedKind: "app",
        expectedBundleId: params.bundleId,
        inspection: { pid: params.pid, windowId: params.windowId, operation },
      });
      if (!auth.ok) return auth;
      const g = auth.grant;
      if (this.reading.has(g.grantId)) return refused("A read is in progress.", "BUSY");
      if (g.inspection?.once) g.consumed = true;
      const pauseEpoch = g.pauseEpoch;
      this.reading.add(g.grantId);
      try {
        const worker = this.windowsThreads.get(caller.threadId);
        if (!worker) return refused("Inspection stopped.", "GRANT_REVOKED");
        const overlayId = this.overlay.beginWindowsAction(
          g,
          operation === "snapshot"
            ? params.ocr === true
              ? "Reading window with OCR"
              : "Reading controls"
            : "Taking screenshot",
        );
        const result = await worker
          .call(operation, { ...params, overlayId })
          .finally(() => this.overlay.finishWindowsAction(overlayId));
        this.registry.sweepExpiredLeases();
        return g.status === "active" && pauseEpoch === g.pauseEpoch
          ? result
          : refused("Window access stopped. Do not retry through another tool.", "GRANT_REVOKED");
      } finally {
        this.reading.delete(g.grantId);
        if (g.inspection?.once) this.registry.revokeGrant(g.grantId, "ALLOW_ONCE_COMPLETED");
      }
    }
    if (this.windowsHelper && route === "/v1/grants/pending-windows") {
      return {
        ok: true,
        result: {
          pickerIds: [...this.pickers.keys(), ...this.launches.keys()],
          threadTokens: [...this.approvals.keys()],
        },
      };
    }
    if (route === "/v1/grants/register") {
      const caller = parseCallerIdentity(body.caller);
      const kind =
        body.kind === "app" || body.kind === "chrome_tab" ? (body.kind as ComputerGrantKind) : null;
      if (caller === null || kind === null) {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "register requires valid caller identity and grant kind.",
            retryable: false,
          },
        };
      }
      let inspection;
      let receipt: WindowsApproval | undefined;
      let threadToken: string | undefined;
      if (this.windowsHelper && kind === "app") {
        const picker =
          typeof body.pickerId === "string" ? this.pickers.get(body.pickerId) : undefined;
        if (
          !picker ||
          picker.expires < Date.now() ||
          !this.registry.callerMatches(picker.caller, caller) ||
          picker.bundleId !== body.bundleId ||
          typeof body.windowId !== "number" ||
          !picker.ids.includes(body.windowId)
        )
          return refused("This window picker is no longer active.", "PICKER_EXPIRED");
        if (
          (body.automatic === true &&
            (body.remember !== undefined || body.threadToken !== undefined)) ||
          (picker.fromLaunch &&
            (!!picker.automatic !== (body.automatic === true) ||
              !this.registry.getFeatureFlags().enableWindowsAppLaunch ||
              body.confirmLaunch !== true ||
              body.once !== false ||
              (picker.operation === "foreground" &&
                (this.foregroundTakenOver || !this.registry.foregroundMutex.isIdle())))) ||
          (picker.unified &&
            (body.confirmWindow !== true ||
              (picker.operation !== "snapshot" && body.confirmInteraction !== true))) ||
          (picker.operation === "foreground" &&
            ((!picker.unified && body.once !== true) ||
              body.confirmForeground !== true ||
              ((body.savedApproval === true || body.automatic === true) &&
                this.foregroundTakenOver) ||
              this.registry.foregroundMutex.currentHolder()))
        )
          return refused(
            "Foreground control requires a fresh local approval while idle.",
            "INVALID_APPROVAL_DECISION",
          );
        if (picker.reuseToken !== undefined && picker.reuseToken !== body.threadToken)
          return refused("Launch access ended.", "PICKER_EXPIRED");
        if (body.threadToken !== undefined) {
          const prior =
            typeof body.threadToken === "string" ? this.approvals.get(body.threadToken) : undefined;
          if (
            !prior ||
            !this.registry.callerMatches(prior.caller, caller) ||
            prior.bundleId !== picker.bundleId ||
            prior.publisher !== picker.publisher ||
            prior.blockId !== picker.blockId ||
            prior.access !== picker.operation ||
            body.once !== false ||
            (this.foregroundTakenOver && prior.access === "foreground")
          )
            return refused("Thread approval ended.", "PICKER_EXPIRED");
          const exact = prior.pid === picker.pid && prior.windowId === body.windowId;
          if (
            (!exact || picker.fromLaunch) &&
            (!stableWindowsAppId(prior.bundleId) ||
              !prior.publisher.trim() ||
              picker.ids.length !== 1 ||
              prior.pid === picker.pid ||
              !this.processExited(prior.pid))
          )
            return refused("Choose a window.", "WINDOW_REQUIRED");
          receipt = { ...prior, pid: picker.pid, windowId: body.windowId };
          threadToken = String(body.threadToken);
        } else if (
          picker.unified &&
          body.once === false &&
          (body.remember === "local" || body.remember === "remote") &&
          picker.operation !== "screenshot"
        ) {
          threadToken = crypto.randomUUID();
          receipt = {
            caller,
            pid: picker.pid,
            windowId: body.windowId,
            bundleId: picker.bundleId,
            blockId: picker.blockId,
            publisher: picker.publisher,
            access: picker.operation,
            local:
              body.remember === "local" &&
              this.registry.getFeatureFlags().enableWindowsAppLaunch === true,
          };
        }
        this.pickers.delete(String(body.pickerId));
        inspection = {
          unified: picker.unified,
          blockId: picker.blockId,
          pid: picker.pid,
          windowId: body.windowId,
          operation: picker.operation,
          once: body.once !== false,
        };
      }
      if (inspection) {
        this.pruneExited();
        if (body.threadToken !== undefined && (!threadToken || !this.approvals.has(threadToken)))
          return refused("Thread approval ended.", "PICKER_EXPIRED");
      }
      const res = this.registry.registerGrant({
        automatic: body.automatic === true,
        ...(inspection ? { inspection } : {}),
        kind,
        caller,
        agentLabel:
          typeof body.agentLabel === "string" && body.agentLabel.trim()
            ? body.agentLabel.trim()
            : "Agent",
        targetLabel:
          typeof body.targetLabel === "string" && body.targetLabel.trim()
            ? body.targetLabel.trim()
            : "App",
        bundleId: typeof body.bundleId === "string" ? body.bundleId : undefined,
        chromeTargetId: typeof body.chromeTargetId === "string" ? body.chromeTargetId : undefined,
        approvedOrigin: typeof body.approvedOrigin === "string" ? body.approvedOrigin : undefined,
        allowWholeWindowBrowser: body.allowWholeWindowBrowser === true,
        leaseMs: typeof body.leaseMs === "number" ? body.leaseMs : undefined,
      });
      if (!res.ok) return res;
      if (
        inspection?.operation === "foreground" &&
        body.savedApproval !== true &&
        body.automatic !== true
      )
        this.foregroundTakenOver = false;
      void this.overlay.showGrantOnPill(res.grant);
      if (receipt && threadToken) {
        if (!this.approvals.has(threadToken))
          this.forgetWindows(
            (a) => a.bundleId === body.bundleId && this.registry.callerMatches(a.caller, caller),
          );
        this.approvals.set(threadToken, receipt);
        this.overlay.setRememberedWindowsAccess(true);
      }
      return {
        ok: true,
        result: {
          ...res.grant,
          ...(inspection && this.exitedWindows.size
            ? { exitedGrantIds: [...this.exitedWindows] }
            : {}),
          ...(threadToken ? { threadToken } : {}),
        },
      };
    }

    if (route === "/v1/grants/renew") {
      const caller = parseCallerIdentity(body.caller);
      if (caller === null || typeof body.grantId !== "string") {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "renew requires grantId and caller.",
            retryable: false,
          },
        };
      }
      const target = this.registry.getGrant(body.grantId);
      if (target?.inspection && this.registry.callerMatches(target.caller, caller)) {
        if (target.status !== "revoked" && this.processExited(target.inspection.pid))
          this.registry.revokeGrant(body.grantId, "TARGET_EXITED");
        if (target.revokedReason === "TARGET_EXITED")
          return refused("The app closed.", "TARGET_EXITED");
      }
      const res = this.registry.renewLease(
        body.grantId,
        caller,
        typeof body.leaseMs === "number" ? body.leaseMs : undefined,
      );
      return res.ok
        ? {
            ok: true,
            result: {
              expiresAtMs: res.expiresAtMs,
              paused: this.registry.getGrant(body.grantId)?.status === "paused",
            },
          }
        : res;
    }

    if (route === "/v1/grants/revoke") {
      if (typeof body.grantId !== "string") {
        return {
          ok: false,
          error: { code: "INVALID_REQUEST", message: "revoke requires grantId.", retryable: false },
        };
      }
      const target = this.registry.getGrant(body.grantId);
      const paused = target?.status === "paused";
      if (target?.inspection && (paused || (target.status === "revoked" && body.userStop === true)))
        this.forgetWindows(
          (a) =>
            a.bundleId === target.bundleId && this.registry.callerMatches(a.caller, target.caller),
        );
      const revoked = this.registry.revokeGrant(
        body.grantId,
        typeof body.reason === "string" ? body.reason : "REVOKED",
      );
      return {
        ok: true,
        result: {
          revoked,
          ...(paused ? { paused } : {}),
          ...(target?.revokedReason === "TARGET_EXITED" ? { reason: "TARGET_EXITED" } : {}),
        },
      };
    }

    if (route === "/v1/grants/revoke-session") {
      if (typeof body.sessionKey !== "string" || typeof body.sessionGeneration !== "number") {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "revoke-session requires sessionKey and sessionGeneration.",
            retryable: false,
          },
        };
      }
      const sameSession = (c: ComputerCallerIdentity) =>
        c.sessionKey === body.sessionKey && c.sessionGeneration === body.sessionGeneration;
      for (const caller of this.launchPreflights)
        if (sameSession(caller)) this.launchPreflights.delete(caller);
      this.forgetWindows((a) => sameSession(a.caller));
      this.cancelLaunches((t) => sameSession(t.caller));
      for (const [id, p] of this.pickers)
        if (p.fromLaunch && sameSession(p.caller)) this.pickers.delete(id);
      const revokedCount = this.registry.revokeSession(
        body.sessionKey,
        body.sessionGeneration,
        typeof body.reason === "string" ? body.reason : "SESSION_STOPPED",
      );
      return { ok: true, result: { revokedCount } };
    }

    if (route === "/v1/grants/stop-all") {
      const revokedCount = await this.overlay.stopAll(
        typeof body.reason === "string" ? body.reason : "USER_STOPPED",
      );
      return { ok: true, result: { revokedCount } };
    }

    if (route === "/v1/grants/pause") {
      if (typeof body.grantId !== "string" || typeof body.paused !== "boolean") {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "pause requires grantId and boolean paused.",
            retryable: false,
          },
        };
      }
      return this.pauseGrant(body.grantId, body.paused, body.localDesktopClient === true);
    }

    if (route === "/v1/chrome/probe") {
      return {
        ok: true,
        result: {
          browsers: this.liveChrome.probeBrowsers(),
          connectedBrowsers: this.liveChrome.connectedBrowsers(),
        },
      };
    }

    if (route === "/v1/chrome/disconnect") {
      const browserId =
        typeof body.browserId === "string" && VALID_CHROME_BROWSER_IDS.has(body.browserId)
          ? (body.browserId as ChromeBrowserId)
          : undefined;
      if (body.browserId !== undefined && browserId === undefined) {
        return {
          ok: false,
          error: { code: "INVALID_REQUEST", message: "Invalid browserId.", retryable: false },
        };
      }
      const disconnectedCount = await this.liveChrome.disconnectBrowser({
        browserId,
        idleOnly: body.idleOnly === true,
        reason: typeof body.reason === "string" ? body.reason : "USER_DISCONNECTED",
      });
      return {
        ok: true,
        result: {
          disconnectedCount,
          connectedBrowsers: this.liveChrome.connectedBrowsers(),
        },
      };
    }

    if (route === "/v1/chrome/tabs") {
      const browserId =
        typeof body.browserId === "string" && VALID_CHROME_BROWSER_IDS.has(body.browserId)
          ? (body.browserId as ChromeBrowserId)
          : undefined;
      if (body.browserId !== undefined && browserId === undefined) {
        return {
          ok: false,
          error: { code: "INVALID_REQUEST", message: "Invalid browserId.", retryable: false },
        };
      }
      const listed = await this.liveChrome.listEligibleTabs({
        automatic: body.automatic === true,
        browserId,
        connectedOnly: body.connectedOnly === true,
        signal: requestSignal,
      });
      if (!listed.ok) return listed;
      return {
        ok: true,
        result: {
          ...listed.result,
          connectedBrowsers: this.liveChrome.connectedBrowsers(),
        },
      };
    }

    if (route === "/v1/chrome/attach") {
      const caller = parseCallerIdentity(body.caller);
      const browserId =
        typeof body.browserId === "string" && VALID_CHROME_BROWSER_IDS.has(body.browserId)
          ? (body.browserId as ChromeBrowserId)
          : null;
      const targetId = typeof body.targetId === "string" ? body.targetId.trim() : "";
      const expectedOrigin =
        typeof body.expectedOrigin === "string" ? body.expectedOrigin.trim() : "";
      if (
        caller === null ||
        browserId === null ||
        targetId.length === 0 ||
        expectedOrigin.length === 0
      ) {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message:
              "chrome/attach requires caller, valid browserId, targetId, and expectedOrigin.",
            retryable: false,
          },
        };
      }
      const attached = await this.liveChrome.attachApprovedTab({
        automatic: body.automatic === true,
        browserId,
        targetId,
        expectedOrigin,
        caller,
        agentLabel:
          typeof body.agentLabel === "string" && body.agentLabel.trim()
            ? body.agentLabel.trim()
            : "Agent",
        leaseMs: typeof body.leaseMs === "number" ? body.leaseMs : undefined,
        signal: requestSignal,
      });
      if (!attached.ok) return attached;
      return {
        ok: true,
        result: {
          ...attached.result,
          connectedBrowsers: this.liveChrome.connectedBrowsers(),
        },
      };
    }

    if (route === "/v1/chrome/prepare-open") {
      const url = typeof body.url === "string" ? body.url.trim() : "";
      if (url.length === 0) {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "chrome/prepare-open requires a url.",
            retryable: false,
          },
        };
      }
      const browserId =
        typeof body.browserId === "string" && VALID_CHROME_BROWSER_IDS.has(body.browserId)
          ? (body.browserId as ChromeBrowserId)
          : undefined;
      if (body.browserId !== undefined && browserId === undefined) {
        return {
          ok: false,
          error: { code: "INVALID_REQUEST", message: "Invalid browserId.", retryable: false },
        };
      }
      const blockedBrowserIds = Array.isArray(body.blockedBrowserIds)
        ? body.blockedBrowserIds.filter(
            (id): id is ChromeBrowserId =>
              typeof id === "string" && VALID_CHROME_BROWSER_IDS.has(id),
          )
        : undefined;
      const prepared = await this.liveChrome.prepareOpenTab({
        url,
        browserId,
        blockedBrowserIds,
        connect: body.connect === true,
        signal: requestSignal,
      });
      if (!prepared.ok) return prepared;
      return {
        ok: true,
        result: {
          ...prepared.result,
          connectedBrowsers: this.liveChrome.connectedBrowsers(),
        },
      };
    }

    if (route === "/v1/chrome/open-tab") {
      const caller = parseCallerIdentity(body.caller);
      const browserId =
        typeof body.browserId === "string" && VALID_CHROME_BROWSER_IDS.has(body.browserId)
          ? (body.browserId as ChromeBrowserId)
          : null;
      const url = typeof body.url === "string" ? body.url.trim() : "";
      const expectedOrigin =
        typeof body.expectedOrigin === "string" ? body.expectedOrigin.trim() : "";
      if (
        caller === null ||
        browserId === null ||
        url.length === 0 ||
        expectedOrigin.length === 0
      ) {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "chrome/open-tab requires caller, valid browserId, url, and expectedOrigin.",
            retryable: false,
          },
        };
      }
      const opened = await this.liveChrome.openApprovedTab({
        automatic: body.automatic === true,
        browserId,
        url,
        expectedOrigin,
        caller,
        agentLabel:
          typeof body.agentLabel === "string" && body.agentLabel.trim()
            ? body.agentLabel.trim()
            : "Agent",
        leaseMs: typeof body.leaseMs === "number" ? body.leaseMs : undefined,
        signal: requestSignal,
      });
      if (!opened.ok) return opened;
      return {
        ok: true,
        result: {
          ...opened.result,
          connectedBrowsers: this.liveChrome.connectedBrowsers(),
        },
      };
    }

    if (route === "/v1/chrome/op") {
      const caller = parseCallerIdentity(body.caller);
      const grantId = typeof body.grantId === "string" ? body.grantId : "";
      if (caller === null || grantId === "" || body.op === undefined) {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "chrome/op requires grantId, caller, and op.",
            retryable: false,
          },
        };
      }
      const opOutcome = await this.liveChrome.invokeTabOperation({ grantId, caller, op: body.op });
      if (
        opOutcome.ok &&
        isPlainObject(body.op) &&
        body.op.op === "release" &&
        isPlainObject(opOutcome.result)
      ) {
        return {
          ok: true,
          result: {
            ...opOutcome.result,
            connectedBrowsers: this.liveChrome.connectedBrowsers(),
          },
        };
      }
      return opOutcome;
    }

    if (route === "/v1/overlay/update") {
      if (
        typeof body.agentLabel !== "string" ||
        typeof body.targetLabel !== "string" ||
        typeof body.modeLabel !== "string"
      ) {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "overlay/update requires agentLabel, targetLabel, and modeLabel.",
            retryable: false,
          },
        };
      }
      await this.overlay.updateOverlay(body as unknown as OverlayUpdatePayload);
      return { ok: true, result: {} };
    }

    if (route === "/v1/overlay/thread-idle") {
      const threadId = typeof body.threadId === "string" ? body.threadId.trim() : "";
      if (threadId.length === 0) {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "overlay/thread-idle requires threadId.",
            retryable: false,
          },
        };
      }
      await Promise.all([
        this.overlay.hideOverlayForIdleThread(
          threadId,
          Array.isArray(body.endedWindows) ? new Set<string>(body.endedWindows) : undefined,
        ),
        this.liveChrome.clearTabHighlightsForThread(threadId),
      ]);
      return { ok: true, result: { hidden: true } };
    }

    if (route === "/v1/computer/apps") {
      if (!this.registry.getFeatureFlags().enableComputerUse) {
        return {
          ok: false,
          error: {
            code: "COMPUTER_USE_DISABLED",
            message: "Mac app control is turned off in Settings -> Computer & Chrome.",
            retryable: false,
          },
        };
      }
      const caller = parseCallerIdentity(body.caller);
      if (caller === null) {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "computer/apps requires caller.",
            retryable: false,
          },
        };
      }
      const approvedBundleIds = [...this.registry.approvedBundleIdsForCaller(caller)];
      return this.helper.call("apps", {
        approvedBundleIds,
        ...(typeof body.includeHidden === "boolean" ? { includeHidden: body.includeHidden } : {}),
      });
    }

    if (route === "/v1/computer/snapshot" || route === "/v1/computer/screenshot") {
      const caller = parseCallerIdentity(body.caller);
      const grantId = typeof body.grantId === "string" ? body.grantId : "";
      const params = isPlainObject(body.params) ? body.params : null;
      if (caller === null || grantId === "" || params === null) {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "Requires grantId, caller, and params.",
            retryable: false,
          },
        };
      }
      const expectedBundleId = typeof params.bundleId === "string" ? params.bundleId : undefined;
      const auth = this.registry.authorizeCall({
        grantId,
        caller,
        expectedKind: "app",
        expectedBundleId,
      });
      if (!auth.ok) return auth;
      const method = route.endsWith("snapshot") ? "snapshot" : "screenshot";
      return this.helper.call(method, {
        ...params,
        // Always bind the helper call to the grant's approved bundleId so Swift verifies live PID identity.
        bundleId: auth.grant.bundleId,
      });
    }

    if (route === "/v1/computer/action") {
      const caller = parseCallerIdentity(body.caller);
      const grantId = typeof body.grantId === "string" ? body.grantId : "";
      const action = typeof body.action === "string" ? body.action : "";
      const params = isPlainObject(body.params) ? body.params : null;
      const allowedActions = new Set(["click", "type", "press", "drag", "scroll", "app"]);
      if (caller === null || grantId === "" || !allowedActions.has(action) || params === null) {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "computer/action requires grantId, caller, valid action, and params.",
            retryable: false,
          },
        };
      }
      const expectedBundleId = typeof params.bundleId === "string" ? params.bundleId : undefined;
      const hasNonEmptyRef = typeof params.ref === "string" && params.ref.trim().length > 0;
      const tryBackgroundFirst =
        (action === "click" && hasNonEmptyRef && params.doubleClick !== true) ||
        (action === "type" && hasNonEmptyRef);
      const isForeground =
        action === "press" ||
        action === "drag" ||
        action === "scroll" ||
        (action === "click" && !tryBackgroundFirst) ||
        (action === "type" && !tryBackgroundFirst) ||
        (action === "app" && (params.action === "focus" || params.action === "launch"));
      const targetWindowId =
        typeof params.windowId === "number" && Number.isInteger(params.windowId)
          ? params.windowId
          : undefined;

      return this.registry.runSerializedMutation({
        grantId,
        caller,
        expectedKind: "app",
        expectedBundleId,
        isForeground,
        execute: async (grant) => {
          const actionLabel =
            typeof params.actionLabel === "string" ? params.actionLabel : `Running ${action}`;
          const boundParams = {
            ...params,
            bundleId: grant.bundleId,
            agentLabel: grant.agentLabel,
          };

          if (tryBackgroundFirst) {
            void this.overlay.showGrantOnPill(grant, actionLabel, "Background", targetWindowId);
            const bgRes = await this.helper.call(action, {
              ...boundParams,
              allowForegroundFallback: false,
            });
            if (
              bgRes.ok ||
              (bgRes.error.code !== "NEEDS_FOREGROUND" &&
                bgRes.error.code !== "NEEDS_FOREGROUND_SUBMIT_ONLY")
            ) {
              return bgRes;
            }
            const submitOnly = bgRes.error.code === "NEEDS_FOREGROUND_SUBMIT_ONLY";
            const submitInterrupted = (message: string): ComputerOpOutcome => ({
              ok: false,
              error: {
                code: "OUTCOME_UNKNOWN",
                message: `Text was already edited. Submission was not confirmed. ${message} Inspect the field before retrying.`,
                retryable: false,
                inspectBeforeRetry: true,
              },
            });
            // Escalate safely through the single desktop-wide foreground input lock.
            const acquired = await this.registry.foregroundMutex.acquire(grant.grantId);
            if (!acquired) {
              if (submitOnly) return submitInterrupted("Foreground input was cancelled.");
              const current = this.registry.getGrant(grant.grantId);
              return {
                ok: false,
                error: {
                  code: current?.status === "paused" ? "GRANT_PAUSED" : "GRANT_REVOKED",
                  message: "Action cancelled while waiting for foreground input.",
                  retryable: false,
                },
              };
            }
            try {
              const postLockAuth = this.registry.authorizeCall({
                grantId: grant.grantId,
                caller,
                expectedKind: "app",
                expectedBundleId,
              });
              if (!postLockAuth.ok) {
                return submitOnly ? submitInterrupted(postLockAuth.error.message) : postLockAuth;
              }
              void this.overlay.showGrantOnPill(grant, actionLabel, "Foreground", targetWindowId);
              if (submitOnly) {
                const submission = await this.helper.call("submit", {
                  pid: params.pid,
                  windowId: params.windowId,
                  bundleId: grant.bundleId,
                  snapshotId: params.snapshotId,
                  ref: params.ref,
                });
                return submission.ok ? submission : submitInterrupted(submission.error.message);
              }
              return await this.helper.call(action, {
                ...boundParams,
                allowForegroundFallback: true,
              });
            } finally {
              this.registry.foregroundMutex.release(grant.grantId);
            }
          }

          const modeLabel = isForeground ? "Foreground" : "Background";
          void this.overlay.showGrantOnPill(grant, actionLabel, modeLabel, targetWindowId);
          return this.helper.call(action, {
            ...boundParams,
            ...(action === "click" || action === "type" ? { allowForegroundFallback: true } : {}),
          });
        },
      });
    }

    return {
      ok: false,
      error: { code: "NOT_FOUND", message: `Unknown route '${route}'.`, retryable: false },
    };
  }

  private readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on("data", (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > MAX_BODY_BYTES) {
          req.destroy();
          reject(new Error("Request body exceeds limit."));
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (raw.length === 0) {
          resolve({});
          return;
        }
        try {
          const parsed: unknown = JSON.parse(raw);
          if (!isPlainObject(parsed)) {
            reject(new Error("Request body must be a JSON object."));
            return;
          }
          resolve(parsed);
        } catch {
          reject(new Error("Request body is not valid JSON."));
        }
      });
      req.on("error", reject);
    });
  }

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(body);
  }
}

export interface DesktopControlServerShape {
  readonly registerUpdates?: (
    handler: NonNullable<DesktopControlRuntime["updateHandler"]>,
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly endpoint: Effect.Effect<DesktopControlEndpointInfo>;
  readonly onBackendStarting?: (desktopLaunchId?: string) => Effect.Effect<void>;
  readonly onBackendExited: Effect.Effect<void>;
  readonly stopAll: (reason: string) => Effect.Effect<number>;
  /**
   * Calls the listener with the current apps and browser tabs under agent
   * control, then on every change, until the scope closes.
   */
  readonly subscribeActiveControl: (
    listener: ActiveComputerControlListener,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

export class DesktopControlServer extends Context.Service<
  DesktopControlServer,
  DesktopControlServerShape
>()("threadlines/desktop/ControlServer") {}

export const layer = Layer.effect(
  DesktopControlServer,
  Effect.gen(function* () {
    const config = yield* DesktopConfig.DesktopConfig;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const globalShortcut = yield* ElectronGlobalShortcut.ElectronGlobalShortcut;
    const powerSaveBlocker = yield* Effect.serviceOption(
      ElectronPowerSaveBlocker.ElectronPowerSaveBlocker,
    );
    const desktopWindow = yield* Effect.serviceOption(DesktopWindow.DesktopWindow);
    const serverExposure = yield* Effect.serviceOption(DesktopServerExposure.DesktopServerExposure);

    const staticExtraOrigins: string[] = [...config.desktopHttpsEndpointUrls];
    if (Option.isSome(config.devServerUrl)) {
      staticExtraOrigins.push(config.devServerUrl.value.origin);
    }
    const staticPorts: number[] = [];
    if (Option.isSome(config.configuredBackendPort)) {
      staticPorts.push(config.configuredBackendPort.value);
    }
    const staticExcludedOrigins = buildExcludedThreadlinesOrigins({
      localServerPorts: staticPorts,
      extraOrigins: staticExtraOrigins,
    });

    let cachedAdvertisedOrigins: string[] = [];
    let cachedAdvertisedExpiresAt = 0;

    const showStop =
      environment.platform === "win32"
        ? createWindowsBrowserStop(
            () => {
              void runtime.overlay.stopAll("USER_STOPPED_PILL").catch(() => undefined);
            },
            (id, paused) => runtime.pauseFromWindowsPill(id, paused),
          )
        : undefined;
    const runtime: DesktopControlRuntime = new DesktopControlRuntime({
      helperOptions: {
        resourcesPath: environment.resourcesPath,
        desktopRootDir: environment.appRoot,
        ownerPid: process.pid,
      },
      liveChromeOptions: {
        excludedOrigins: staticExcludedOrigins,
        resolveExcludedOrigins: async () => {
          if (Option.isNone(serverExposure)) {
            return staticExcludedOrigins;
          }
          const localPorts: number[] = [...staticPorts];
          const extraOrigins: string[] = [...staticExtraOrigins];
          try {
            const [backendCfg, exposureState] = await Promise.all([
              Effect.runPromise(serverExposure.value.backendConfig),
              Effect.runPromise(serverExposure.value.getState),
            ]);
            if (backendCfg.port > 0) localPorts.push(backendCfg.port);
            if (backendCfg.tailscaleServeEnabled && backendCfg.tailscaleServePort > 0) {
              localPorts.push(backendCfg.tailscaleServePort);
            }
            if (exposureState.endpointUrl) {
              extraOrigins.push(exposureState.endpointUrl);
            }
            const now = Date.now();
            if (now >= cachedAdvertisedExpiresAt) {
              cachedAdvertisedExpiresAt = now + ADVERTISED_ORIGINS_CACHE_TTL_MS;
              const endpoints = await Effect.runPromise(
                serverExposure.value.getAdvertisedEndpoints.pipe(Effect.orElseSucceed(() => [])),
              );
              cachedAdvertisedOrigins = endpoints
                .map((ep) => ep.httpBaseUrl)
                .filter((u): u is string => typeof u === "string" && u.length > 0);
            }
            extraOrigins.push(...cachedAdvertisedOrigins);
          } catch {
            // Keep static excluded origins on transient lookup failure.
          }
          return buildExcludedThreadlinesOrigins({
            localServerPorts: localPorts,
            extraOrigins,
          });
        },
      },
      ...(Option.isSome(powerSaveBlocker)
        ? {
            powerSaveBlockerHooks: {
              preventAppSuspension: () =>
                Effect.runPromise(powerSaveBlocker.value.preventAppSuspension),
              stop: (id: number) => Effect.runPromise(powerSaveBlocker.value.stop(id)),
            },
          }
        : {}),
      overlayHooks: {
        ...(showStop ? { setWindowsStop: showStop } : {}),
        registerGlobalShortcut(accelerator, onTrigger) {
          void Effect.runPromise(globalShortcut.register(accelerator, onTrigger));
        },
        unregisterGlobalShortcut(accelerator) {
          void Effect.runPromise(globalShortcut.unregister(accelerator));
        },
        subscribePowerSuspend(onSuspend) {
          const handler = () => onSuspend();
          powerMonitor.on("suspend", handler);
          powerMonitor.on("lock-screen", handler);
          return () => {
            powerMonitor.off("suspend", handler);
            powerMonitor.off("lock-screen", handler);
          };
        },
        onFocusThread(threadId) {
          if (Option.isSome(desktopWindow)) {
            const action =
              threadId.trim().length > 0
                ? desktopWindow.value.dispatchMenuAction(DesktopWindow.OPEN_THREAD_MENU_ACTION, {
                    threadId: threadId.trim(),
                  })
                : desktopWindow.value.revealOrCreateMain;
            void Effect.runPromise(action.pipe(Effect.ignore));
          }
        },
      },
    });

    yield* Effect.acquireRelease(
      Effect.promise(() => runtime.start()),
      () => Effect.promise(() => runtime.close()).pipe(Effect.ignore),
    );

    return DesktopControlServer.of({
      registerUpdates: (handler) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            runtime.updateHandler = handler;
          }),
          () =>
            Effect.sync(() => {
              runtime.updateHandler = undefined;
            }),
        ),
      endpoint: Effect.sync(() => runtime.endpointInfo()),
      onBackendStarting: (desktopLaunchId) =>
        Effect.promise(() => runtime.onBackendStarting(desktopLaunchId)).pipe(Effect.ignore),
      onBackendExited: Effect.promise(() => runtime.onBackendExited()).pipe(Effect.ignore),
      stopAll: (reason) =>
        Effect.promise(() => runtime.overlay.stopAll(reason)).pipe(Effect.orElseSucceed(() => 0)),
      subscribeActiveControl: (listener) =>
        Effect.acquireRelease(
          Effect.sync(() => runtime.subscribeActiveControl(listener)),
          (unsubscribe) => Effect.sync(unsubscribe),
        ).pipe(Effect.asVoid),
    });
  }),
);
