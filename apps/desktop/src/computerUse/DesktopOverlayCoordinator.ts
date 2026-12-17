/**
 * Unified overlay, global panic shortcut (`Cmd+Shift+.`), and macOS sleep/lock
 * teardown coordinator shared across BOTH native Mac computer-use grants and
 * real Chrome tab grants.
 */
import type { WindowsStopMode } from "./WindowsBrowserStop.ts";
import type { ComputerGrantRecord, ComputerGrantRegistry } from "./computerUsePolicy.ts";
import type { HelperPillEvent, MacosComputerUseHelper } from "./MacosComputerUseHelper.ts";

export const COMPUTER_CONTROL_PANIC_ACCELERATOR = "CommandOrControl+Shift+.";

export interface OverlayUpdatePayload {
  readonly grantId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly agentLabel: string;
  readonly targetLabel: string;
  readonly modeLabel: string;
  readonly actionLabel?: string | undefined;
  readonly paused?: boolean | undefined;
  readonly targetWindowId?: number | undefined;
  readonly targetWindowBounds?:
    | {
        readonly x: number;
        readonly y: number;
        readonly width: number;
        readonly height: number;
      }
    | undefined;
  readonly pointerPoint?: { readonly x: number; readonly y: number } | undefined;
  readonly pulse?: boolean | undefined;
}

export interface OverlayHostHooks {
  readonly setWindowsStop?: (mode: WindowsStopMode | null, allowOpen: boolean) => void;
  readonly registerGlobalShortcut?: (accelerator: string, onTrigger: () => void) => void;
  readonly unregisterGlobalShortcut?: (accelerator: string) => void;
  readonly subscribePowerSuspend?: (onSuspend: () => void) => () => void;
  readonly onFocusThread?: (threadId: string) => void;
  readonly onActiveGrantCountChanged?: (activeCount: number) => void;
  /** Tears down idle or active external transports (such as Chrome CDP sockets) on Stop all, sleep/lock, or shutdown. */
  readonly onTransportTeardown?: (reason: string) => void | Promise<void>;
}

export class DesktopOverlayCoordinator {
  private readonly registry: ComputerGrantRegistry;
  private readonly helper: MacosComputerUseHelper;
  private readonly hooks: OverlayHostHooks;
  private shortcutRegistered = false;
  private activeGrantCount = 0;
  private transportActive = false;
  private disposed = false;
  private unsubscribePower: (() => void) | null = null;
  private readonly visibleWindowsGrants = new Map<string, string>();
  private displayedThreadId: string | null = null;
  private displayedGrantId: string | null = null;

  constructor(input: {
    readonly registry: ComputerGrantRegistry;
    readonly helper: MacosComputerUseHelper;
    readonly hooks?: OverlayHostHooks;
  }) {
    this.registry = input.registry;
    this.helper = input.helper;
    this.hooks = input.hooks ?? {};

    if (this.hooks.subscribePowerSuspend) {
      this.unsubscribePower = this.hooks.subscribePowerSuspend(() => {
        void this.handleSystemSuspendOrLock();
      });
    }
  }

  private syncPanicShortcut(): void {
    const shouldRegister = !this.disposed && (this.activeGrantCount > 0 || this.transportActive);
    if (shouldRegister) {
      if (!this.shortcutRegistered) {
        this.shortcutRegistered = true;
        this.hooks.registerGlobalShortcut?.(COMPUTER_CONTROL_PANIC_ACCELERATOR, () => {
          void this.stopAll("PANIC_SHORTCUT");
        });
      }
    } else if (this.shortcutRegistered) {
      this.shortcutRegistered = false;
      this.hooks.unregisterGlobalShortcut?.(COMPUTER_CONTROL_PANIC_ACCELERATOR);
    }
  }

  /** Tracks pending or open external transports (such as warm Chrome CDP sockets) so the panic shortcut stays active. */
  setTransportActive(active: boolean): void {
    if (this.transportActive === active) return;
    this.transportActive = active;
    this.syncPanicShortcut();
  }

  /** Called whenever active grant count changes (for either Mac apps or Chrome tabs). */
  onActiveGrantsChanged(activeCount: number): void {
    this.activeGrantCount = activeCount;
    this.hooks.onActiveGrantCountChanged?.(activeCount);
    this.syncPanicShortcut();
    if (activeCount === 0 && this.helper.isRunning()) {
      this.displayedThreadId = null;
      this.displayedGrantId = null;
      void this.helper.call("overlay_hide", undefined, 2_000).finally(() => {
        this.helper.scheduleIdleCheck();
      });
    }
  }

  syncWindowsStop(allowOpen = false): void {
    if (!this.hooks.setWindowsStop) return;
    let mode: WindowsStopMode | null = this.visibleWindowsGrants.size ? "control" : null;
    for (const id of this.visibleWindowsGrants.keys()) {
      const grant = this.registry.getGrant(id);
      const operation = grant?.inspection?.operation;
      if (grant?.status === "paused") continue;
      if (
        operation === "foreground" &&
        (!grant?.inspection?.unified || this.registry.foregroundMutex.currentHolder() === id)
      ) {
        mode = "foreground";
        break;
      }
      if (operation === "interact" || operation === "foreground") mode = "interaction";
    }
    this.hooks.setWindowsStop(mode, allowOpen);
  }

  /**
   * Hides the floating overlay immediately when the currently displayed grant is
   * revoked (for example after an `allow_once` action finishes while another
   * thread still keeps an idle `allow_thread` grant).
   */
  onGrantRevoked(grantId: string): void {
    if (this.visibleWindowsGrants.delete(grantId)) this.syncWindowsStop();
    if (this.displayedGrantId !== grantId) {
      return;
    }
    this.displayedGrantId = null;
    this.displayedThreadId = null;
    if (this.helper.isRunning()) {
      void this.helper
        .call("overlay_hide", undefined, 2_000)
        .catch(() => undefined)
        .finally(() => {
          this.helper.scheduleIdleCheck();
        });
    }
  }

  /**
   * Hides the floating screen overlay (Stop pill, target border, virtual pointer)
   * when the thread currently displayed on the pill finishes its turn, while
   * keeping `allow_thread` permissions intact for follow-up turns.
   */
  async hideOverlayForIdleThread(threadId: string): Promise<void> {
    for (const [id, thread] of this.visibleWindowsGrants) {
      if (thread === threadId && !this.registry.getGrant(id)?.inspection)
        this.visibleWindowsGrants.delete(id);
    }
    this.syncWindowsStop();
    if (this.displayedThreadId !== threadId) {
      return;
    }
    this.displayedThreadId = null;
    this.displayedGrantId = null;
    if (this.helper.isRunning()) {
      await this.helper.call("overlay_hide", undefined, 2_000).catch(() => undefined);
      this.helper.scheduleIdleCheck();
    }
  }

  /** Shows or updates the floating Stop pill, target window frame, and optional virtual pointer. */
  async updateOverlay(payload: OverlayUpdatePayload): Promise<void> {
    if (process.platform !== "darwin") return;
    if (payload.threadId !== undefined) {
      this.displayedThreadId = payload.threadId;
    }
    if (payload.grantId !== undefined) {
      this.displayedGrantId = payload.grantId;
    }
    await this.helper.call("overlay_update", payload, 5_000);
  }

  /** Reflects a grant on the floating Stop pill, preserving/refreshing target window border when targetWindowId is known. */
  async showGrantOnPill(
    grant: ComputerGrantRecord,
    actionLabel?: string,
    modeOverride?: string,
    targetWindowId?: number,
  ): Promise<void> {
    if (
      this.hooks.setWindowsStop &&
      (grant.kind === "chrome_tab" || grant.inspection !== undefined) &&
      grant.status !== "revoked" &&
      !this.disposed
    ) {
      this.visibleWindowsGrants.set(grant.grantId, grant.caller.threadId);
      this.syncWindowsStop(true);
    }
    await this.refreshGrantOnPill(grant, actionLabel, modeOverride, targetWindowId);
  }

  // Resume and popup events can change the Mac label while the agent is idle.
  // Neither event should reopen the Windows Stop window.
  async refreshGrantOnPill(
    grant: ComputerGrantRecord,
    actionLabel?: string,
    modeOverride?: string,
    targetWindowId?: number,
  ): Promise<void> {
    const modeLabel =
      modeOverride ?? (grant.kind === "chrome_tab" ? "Background tab" : "Background");
    await this.updateOverlay({
      grantId: grant.grantId,
      threadId: grant.caller.threadId,
      agentLabel: grant.agentLabel,
      targetLabel: grant.targetLabel,
      modeLabel,
      ...(actionLabel !== undefined ? { actionLabel } : {}),
      ...(targetWindowId !== undefined ? { targetWindowId } : {}),
      paused: grant.status === "paused",
    });
  }

  /** Handles Stop, Pause, Resume, and Focus-Thread clicks emitted from the floating Stop pill. */
  handlePillEvent(event: HelperPillEvent): void {
    if (event.event === "pill_stop") {
      if (event.grantId) {
        this.registry.revokeGrant(event.grantId, "USER_STOPPED_PILL");
        // If another grant is still active, keep the Stop pill visible for that remaining grant.
        const remaining = this.registry.listActiveGrants()[0];
        if (remaining !== undefined) {
          void this.showGrantOnPill(remaining);
        }
      } else {
        void this.stopAll("USER_STOPPED_PILL");
      }
      return;
    }

    if (event.event === "pill_pause" || event.event === "pill_resume") {
      const paused = event.event === "pill_pause";
      if (event.grantId) {
        this.registry.setPaused(event.grantId, paused);
        const grant = this.registry.getGrant(event.grantId);
        if (grant && grant.status !== "revoked") {
          void this.showGrantOnPill(grant, paused ? "Paused" : "Resumed");
        }
      }
      return;
    }

    if (event.event === "pill_focus_thread" && event.threadId) {
      this.hooks.onFocusThread?.(event.threadId);
    }
  }

  /** Immediately revokes every active grant, aborts in-flight input, closes transports, and tears down overlays. */
  async stopAll(reason: string): Promise<number> {
    const revoked = this.registry.revokeAll(reason);
    this.displayedThreadId = null;
    this.displayedGrantId = null;
    await this.helper.abortInFlight();
    await this.hooks.onTransportTeardown?.(reason);
    if (this.helper.isRunning()) {
      await this.helper.call("overlay_hide", undefined, 2_000);
      this.helper.scheduleIdleCheck();
    }
    return revoked;
  }

  /** Cancels pending waits/grants before macOS sleeps or locks so buffered clicks never fire on wake. */
  async handleSystemSuspendOrLock(): Promise<void> {
    await this.stopAll("SYSTEM_SUSPENDED");
    await this.helper.stop();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.activeGrantCount = 0;
    this.transportActive = false;
    this.unsubscribePower?.();
    this.unsubscribePower = null;
    this.syncPanicShortcut();
    this.registry.revokeAll("APP_SHUTTING_DOWN");
    await this.hooks.onTransportTeardown?.("APP_SHUTTING_DOWN");
    await this.helper.stop();
  }
}
