/**
 * Pure policy, grant lease state machine, per-grant mutation queue, and
 * single desktop-wide foreground input mutex for native computer use and
 * real Chrome control.
 *
 * Kept free of Electron and Node process imports so every security boundary
 * and concurrency invariant can be exhaustively verified in unit tests.
 */
import { type ComputerApprovalMode, windowsAccessAllows } from "@threadlines/contracts";
import { randomBytes } from "node:crypto";

export const DEFAULT_GRANT_LEASE_MS = 15_000;

export const BLOCKED_BUNDLE_PREFIXES: ReadonlyArray<string> = [
  "com.1password.",
  "com.agilebits.",
  "com.bitwarden.",
  "dev.threadlines.",
  "com.threadlines.",
];

export const BLOCKED_EXACT_BUNDLE_IDS: ReadonlySet<string> = new Set([
  "com.apple.passwords",
  "com.apple.keychainaccess",
  "com.apple.systempreferences",
  "org.keepassxc.keepassxc",
  "com.apple.securityagent",
  "com.apple.coreservicesuiagent",
  "com.apple.usernotificationcenter",
  "com.apple.universalaccessauthwarn",
]);

/**
 * Unified browser policy across both native computer-use and real Chrome CDP:
 * browsers cannot be controlled via `computer_*` when Chrome control is off,
 * and require explicit whole-window opt-in even when Chrome control is on.
 */
export const BROWSER_BUNDLE_IDS: ReadonlySet<string> = new Set([
  "com.google.chrome",
  "com.google.chrome.beta",
  "com.google.chrome.canary",
  "com.google.chrome.dev",
  "com.google.chrome.for.testing",
  "org.chromium.chromium",
  "org.chromium.chromium.dev",
  "com.brave.browser",
  "com.brave.browser.beta",
  "com.brave.browser.nightly",
  "com.microsoft.edgemac",
  "com.microsoft.edgemac.beta",
  "com.microsoft.edgemac.dev",
  "com.microsoft.edgemac.canary",
  "company.thebrowser.browser",
  "company.thebrowser.dia",
  "com.apple.safari",
  "com.apple.safaritechnologypreview",
  "org.mozilla.firefox",
  "org.mozilla.firefoxdeveloperedition",
  "org.mozilla.nightly",
  "com.operasoftware.opera",
  "com.vivaldi.vivaldi",
]);

export function isBundleHardBlocked(bundleId: string): boolean {
  const lower = bundleId.trim().toLowerCase();
  if (lower.length === 0) return true;
  if (BLOCKED_EXACT_BUNDLE_IDS.has(lower)) return true;
  return BLOCKED_BUNDLE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

export function isBrowserBundle(bundleId: string): boolean {
  return BROWSER_BUNDLE_IDS.has(bundleId.trim().toLowerCase());
}

export type ComputerGrantKind = "app" | "chrome_tab";

export interface ComputerCallerIdentity {
  readonly desktopLaunchId: string;
  readonly sessionKey: string;
  readonly sessionGeneration: number;
  readonly threadId: string;
  readonly participantId: string | null;
  readonly agentId: string;
}

export interface WindowInspection {
  readonly blockId: string;
  readonly windowId: number;
  readonly pid: number;
  readonly unified?: boolean;
  operation: "snapshot" | "screenshot" | "interact" | "foreground";
  readonly once: boolean;
}
export interface ComputerGrantRecord {
  readonly automatic?: boolean;
  readonly inspection?: WindowInspection;
  consumed?: boolean;
  pauseEpoch?: number;
  readonly startByMs?: number;
  readonly grantId: string;
  readonly kind: ComputerGrantKind;
  readonly caller: ComputerCallerIdentity;
  readonly agentLabel: string;
  targetLabel: string;
  readonly bundleId?: string | undefined;
  readonly chromeTargetId?: string | undefined;
  approvedOrigin?: string | undefined;
  readonly allowWholeWindowBrowser: boolean;
  expiresAtMs: number;
  status: "active" | "paused" | "revoked";
  revokedReason: string | null;
}

export interface ComputerControlFeatureFlags {
  readonly computerAppApprovalMode?: ComputerApprovalMode;
  readonly chromeApprovalMode?: ComputerApprovalMode;
  readonly computerBlockedApps?: readonly string[];
  readonly blockedBrowserIds?: readonly string[];
  readonly enableWindowsAppLaunch?: boolean;
  readonly enableWindowsForegroundControl?: boolean;
  readonly enableWindowsAppInteraction?: boolean;
  readonly enableWindowsAppInspection?: boolean;
  readonly windowsBlockedApps?: readonly string[];
  readonly enableComputerUse: boolean;
  readonly enableChromeControl: boolean;
}

export interface ChromeOriginRedirectInfo {
  readonly browserId: string;
  readonly browserLabel: string;
  readonly targetId: string;
  readonly fromOrigin: string;
  readonly toOrigin: string;
  readonly toDisplayUrl: string;
  /** True when the redirect had already ended the grant before the current op was dispatched. */
  readonly occurredBeforeOp?: boolean | undefined;
}

export interface ComputerPolicyError {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly inspectBeforeRetry?: boolean;
  readonly redirect?: ChromeOriginRedirectInfo | undefined;
}

export type ComputerOpOutcome<T = unknown> =
  | { readonly ok: true; readonly result: T }
  | { readonly ok: false; readonly error: ComputerPolicyError };

interface QueuedMutation {
  readonly isForeground: boolean;
  readonly run: () => Promise<ComputerOpOutcome>;
  readonly resolve: (value: ComputerOpOutcome) => void;
  started: boolean;
  settled: boolean;
}

interface ForegroundWaiter {
  readonly shared: boolean;
  readonly grantId: string;
  readonly resolve: (acquired: boolean) => void;
  cancelled: boolean;
}

/**
 * Single desktop-wide foreground input mutex.
 *
 * macOS has one shared foreground focus and hardware cursor across all apps.
 * Background AX and CDP actions run per-grant without contending here, while
 * every foreground CGEvent step acquires this single lock so two agents never
 * steal focus from each other mid-keystroke.
 */
export class ForegroundInputMutex {
  private readers = new Set<string>();
  private holderGrantId: string | null = null;
  private readonly waiters: ForegroundWaiter[] = [];

  isIdle() {
    return !this.holderGrantId && !this.readers.size && !this.waiters.length;
  }

  currentHolder(): string | null {
    return this.holderGrantId;
  }

  acquire(grantId: string, shared = false): Promise<boolean> {
    return new Promise((resolve) => {
      this.waiters.push({ grantId, shared, resolve, cancelled: false });
      this.drain();
    });
  }

  // A queued writer prevents new readers from starving it.
  private drain() {
    while (!this.holderGrantId && this.waiters.length) {
      const next = this.waiters[0]!;
      if (!next.cancelled && !next.shared && this.readers.size) return;
      this.waiters.shift();
      if (next.cancelled) continue;
      if (next.shared) this.readers.add(next.grantId);
      else this.holderGrantId = next.grantId;
      next.resolve(true);
    }
  }
  release(grantId: string) {
    this.readers.delete(grantId);
    if (this.holderGrantId === grantId) this.holderGrantId = null;
    this.drain();
  }

  cancelWaitersForGrant(grantId: string): void {
    for (const waiter of this.waiters) {
      if (waiter.grantId === grantId && !waiter.cancelled) {
        waiter.cancelled = true;
        waiter.resolve(false);
      }
    }
    this.drain();
  }

  cancelAllWaiters(): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      if (waiter !== undefined && !waiter.cancelled) {
        waiter.cancelled = true;
        waiter.resolve(false);
      }
    }
  }
}

export interface ComputerGrantRegistryCallbacks {
  readonly onActiveGrantsChanged?: (activeCount: number) => void;
  readonly onGrantRevoked?: (grant: ComputerGrantRecord, reason: string) => void;
  readonly onGrantPausedChanged?: (grant: ComputerGrantRecord) => void;
  readonly onAbortInFlightNeeded?: (
    reason: string,
    grant: ComputerGrantRecord,
    foreground: boolean,
  ) => void;
}

export class ComputerGrantRegistry {
  private readonly grants = new Map<string, ComputerGrantRecord>();
  private readonly inFlightByGrant = new Map<string, QueuedMutation>();
  private readonly queueByGrant = new Map<string, QueuedMutation[]>();
  // Window IDs belong to individual workers. Serialize by process across threads.
  private readonly windowsLocks = new Map<number, ForegroundInputMutex>();
  readonly foregroundMutex = new ForegroundInputMutex();

  private flags: ComputerControlFeatureFlags;
  private readonly leaseMs: number;
  private readonly now: () => number;
  private readonly callbacks: ComputerGrantRegistryCallbacks;

  constructor(
    options: {
      readonly initialFlags?: ComputerControlFeatureFlags;
      readonly leaseMs?: number;
      readonly now?: () => number;
      readonly callbacks?: ComputerGrantRegistryCallbacks;
    } = {},
  ) {
    this.flags = options.initialFlags ?? {
      enableComputerUse: false,
      enableChromeControl: false,
    };
    this.leaseMs = options.leaseMs ?? DEFAULT_GRANT_LEASE_MS;
    this.now = options.now ?? (() => Date.now());
    this.callbacks = options.callbacks ?? {};
  }

  getFeatureFlags(): ComputerControlFeatureFlags {
    return this.flags;
  }

  setFeatureFlags(next: ComputerControlFeatureFlags): void {
    const prev = this.flags;
    this.flags = next;
    for (const g of this.grants.values()) {
      if (g.status !== "revoked" && g.automatic && !this.permitsAutomatic(g.kind, g.bundleId)) {
        this.revokeGrant(g.grantId, "APPROVAL_CHANGED");
        continue;
      }
      const w = g.inspection;
      if (
        w?.unified &&
        g.status !== "revoked" &&
        next.enableWindowsAppInspection &&
        !next.windowsBlockedApps?.includes(w.blockId)
      ) {
        const reduced = !next.enableWindowsAppInteraction
          ? "snapshot"
          : w.operation === "foreground" && !next.enableWindowsForegroundControl
            ? "interact"
            : w.operation;
        if (w.operation !== reduced) {
          w.operation = reduced;
          const task = this.inFlightByGrant.get(g.grantId);
          if (task?.started && (task.isForeground || reduced === "snapshot"))
            this.callbacks.onAbortInFlightNeeded?.("INTERACTION_DISABLED", g, task.isForeground);
        }
        continue;
      }
      if (
        g.inspection &&
        (!next.enableWindowsAppInspection ||
          ((g.inspection.operation === "interact" || g.inspection.operation === "foreground") &&
            !next.enableWindowsAppInteraction) ||
          (g.inspection.operation === "foreground" && !next.enableWindowsForegroundControl) ||
          next.windowsBlockedApps?.includes(g.inspection.blockId))
      )
        this.revokeGrant(g.grantId, "INSPECTION_DISABLED");
    }
    if (prev.enableComputerUse && !next.enableComputerUse) {
      for (const grant of this.grants.values()) {
        if (grant.status !== "revoked" && grant.kind === "app") {
          this.revokeGrant(grant.grantId, "COMPUTER_USE_DISABLED");
        }
      }
    }
    if (prev.enableChromeControl && !next.enableChromeControl) {
      for (const grant of this.grants.values()) {
        if (
          grant.status !== "revoked" &&
          (grant.kind === "chrome_tab" ||
            (grant.bundleId !== undefined && isBrowserBundle(grant.bundleId)))
        ) {
          this.revokeGrant(grant.grantId, "CHROME_CONTROL_DISABLED");
        }
      }
    }
  }

  listActiveGrants(): ReadonlyArray<ComputerGrantRecord> {
    this.sweepExpiredLeases();
    return [...this.grants.values()].filter((g) => g.status !== "revoked");
  }

  getGrant(grantId: string): ComputerGrantRecord | undefined {
    return this.grants.get(grantId);
  }

  /**
   * Returns all approved bundleIds owned by this exact caller so `computer_apps`
   * reveals window titles and bounds ONLY for apps consented to by this thread/agent.
   */
  approvedBundleIdsForCaller(caller: ComputerCallerIdentity): ReadonlySet<string> {
    this.sweepExpiredLeases();
    const out = new Set<string>();
    for (const grant of this.grants.values()) {
      if (grant.status !== "active") continue;
      if (grant.kind !== "app" || grant.bundleId === undefined) continue;
      if (!this.callerMatches(grant.caller, caller)) continue;
      if (isBundleHardBlocked(grant.bundleId)) continue;
      if (
        isBrowserBundle(grant.bundleId) &&
        (!this.flags.enableChromeControl || !grant.allowWholeWindowBrowser)
      ) {
        continue;
      }
      out.add(grant.bundleId);
    }
    return out;
  }

  private permitsAutomatic(kind: ComputerGrantKind, bundleId?: string) {
    if (kind === "chrome_tab") return this.flags.chromeApprovalMode === "always";
    return (
      this.flags.computerAppApprovalMode === "always" &&
      !!bundleId &&
      !isBrowserBundle(bundleId) &&
      !this.flags.computerBlockedApps?.includes(bundleId.trim().toLowerCase()) &&
      !this.flags.windowsBlockedApps?.includes(bundleId)
    );
  }

  registerGrant(input: {
    readonly automatic?: boolean;
    readonly inspection?: WindowInspection;
    readonly kind: ComputerGrantKind;
    readonly caller: ComputerCallerIdentity;
    readonly agentLabel: string;
    readonly targetLabel: string;
    readonly bundleId?: string | undefined;
    readonly chromeTargetId?: string | undefined;
    readonly approvedOrigin?: string | undefined;
    readonly allowWholeWindowBrowser?: boolean | undefined;
    readonly leaseMs?: number | undefined;
  }):
    | { readonly ok: true; readonly grant: ComputerGrantRecord }
    | { readonly ok: false; readonly error: ComputerPolicyError } {
    if (input.automatic && !this.permitsAutomatic(input.kind, input.bundleId)) {
      return {
        ok: false,
        error: {
          code: "INVALID_APPROVAL_DECISION",
          message: "Automatic approval is unavailable.",
          retryable: false,
        },
      };
    }
    if (input.kind === "app") {
      if (
        input.inspection &&
        (!input.bundleId?.startsWith("win:") ||
          this.flags.windowsBlockedApps?.includes(input.inspection.blockId))
      ) {
        return {
          ok: false,
          error: {
            code: "TARGET_BLOCKED",
            message: "App inspection is blocked.",
            retryable: false,
          },
        };
      }
      if (
        !(input.inspection
          ? this.flags.enableWindowsAppInspection &&
            (input.inspection.operation === "foreground"
              ? (input.inspection.unified || input.inspection.once) &&
                this.flags.enableWindowsAppInteraction &&
                this.flags.enableWindowsForegroundControl
              : input.inspection.operation !== "interact" || this.flags.enableWindowsAppInteraction)
          : this.flags.enableComputerUse)
      ) {
        return {
          ok: false,
          error: {
            code: "COMPUTER_USE_DISABLED",
            message: "Mac app control is turned off in Settings -> Computer & Chrome.",
            retryable: false,
          },
        };
      }
      const bundleId = input.bundleId?.trim() ?? "";
      if (bundleId.length === 0) {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "App grant requires a non-empty bundleId.",
            retryable: false,
          },
        };
      }
      if (isBundleHardBlocked(bundleId)) {
        return {
          ok: false,
          error: {
            code: "TARGET_BLOCKED",
            message: `Application '${bundleId}' is protected and cannot be approved for agent control.`,
            retryable: false,
          },
        };
      }
      if (isBrowserBundle(bundleId)) {
        if (!this.flags.enableChromeControl) {
          return {
            ok: false,
            error: {
              code: "CHROME_CONTROL_DISABLED",
              message:
                "Web browser control is turned off in Settings -> Computer & Chrome. Turn on Control real Chrome first.",
              retryable: false,
            },
          };
        }
        if (input.allowWholeWindowBrowser !== true) {
          return {
            ok: false,
            error: {
              code: "WHOLE_BROWSER_CONSENT_REQUIRED",
              message:
                "Browsers default to single-tab Chrome control. Whole-window native browser control requires explicit whole-window approval.",
              retryable: false,
            },
          };
        }
      }
    } else {
      if (!this.flags.enableChromeControl) {
        return {
          ok: false,
          error: {
            code: "CHROME_CONTROL_DISABLED",
            message: "Real Chrome control is turned off in Settings -> Computer & Chrome.",
            retryable: false,
          },
        };
      }
      if (!input.chromeTargetId || !input.approvedOrigin) {
        return {
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: "Chrome tab grant requires chromeTargetId and approvedOrigin.",
            retryable: false,
          },
        };
      }
    }

    const grantId = `cgrant_${randomBytes(12).toString("hex")}`;
    // Cap lease duration at the registry's maximum lease TTL so callers cannot defeat heartbeat expiry.
    const ttl = Math.min(this.leaseMs, Math.max(2_000, input.leaseMs ?? this.leaseMs));
    const record: ComputerGrantRecord = {
      ...(input.automatic ? { automatic: true } : {}),
      ...(input.inspection ? { inspection: input.inspection } : {}),
      grantId,
      kind: input.kind,
      caller: input.caller,
      agentLabel: input.agentLabel,
      targetLabel: input.targetLabel,
      ...(input.bundleId !== undefined ? { bundleId: input.bundleId } : {}),
      ...(input.chromeTargetId !== undefined ? { chromeTargetId: input.chromeTargetId } : {}),
      ...(input.approvedOrigin !== undefined ? { approvedOrigin: input.approvedOrigin } : {}),
      allowWholeWindowBrowser: input.allowWholeWindowBrowser === true,
      expiresAtMs:
        this.now() + (input.inspection?.operation === "foreground" ? Math.min(ttl, 25_000) : ttl),
      // A foreground request may wait behind one 20s UIA call. Heartbeats
      // keep the lease alive but cannot extend the deadline for starting it.
      ...(input.inspection?.operation === "foreground" && input.inspection.once
        ? { startByMs: this.now() + 25_000 }
        : {}),
      status: "active",
      revokedReason: null,
    };

    this.grants.set(grantId, record);
    this.emitActiveCount();
    return { ok: true, grant: record };
  }

  renewLease(
    grantId: string,
    caller: ComputerCallerIdentity,
    leaseMs?: number,
  ):
    | { readonly ok: true; readonly expiresAtMs: number }
    | { readonly ok: false; readonly error: ComputerPolicyError } {
    this.sweepExpiredLeases();
    const record = this.grants.get(grantId);
    if (record === undefined) {
      return {
        ok: false,
        error: { code: "GRANT_NOT_FOUND", message: "No matching active grant.", retryable: false },
      };
    }
    if (!this.callerMatches(record.caller, caller)) {
      return {
        ok: false,
        error: {
          code: "GRANT_MISMATCH",
          message: "Grant belongs to another thread, agent, or desktop launch.",
          retryable: false,
        },
      };
    }
    if (record.status === "revoked") {
      return {
        ok: false,
        error: {
          code: "GRANT_REVOKED",
          message: `Grant already ended (${record.revokedReason ?? "revoked"}).`,
          retryable: false,
        },
      };
    }
    const ttl = Math.min(this.leaseMs, Math.max(2_000, leaseMs ?? this.leaseMs));
    record.expiresAtMs =
      record.startByMs !== undefined && !record.consumed
        ? Math.min(this.now() + ttl, record.startByMs)
        : this.now() + ttl;
    return { ok: true, expiresAtMs: record.expiresAtMs };
  }

  authorizeCall(input: {
    readonly inspection?: { pid: unknown; windowId: unknown; operation: string };
    readonly grantId: string;
    readonly caller: ComputerCallerIdentity;
    readonly expectedKind?: ComputerGrantKind | undefined;
    readonly expectedBundleId?: string | undefined;
  }):
    | { readonly ok: true; readonly grant: ComputerGrantRecord }
    | { readonly ok: false; readonly error: ComputerPolicyError } {
    this.sweepExpiredLeases();
    const record = this.grants.get(input.grantId);
    if (record === undefined) {
      return {
        ok: false,
        error: {
          code: "GRANT_NOT_FOUND",
          message: "No active control grant matches this ID. Ask the user to approve access again.",
          retryable: false,
        },
      };
    }
    if (!this.callerMatches(record.caller, input.caller)) {
      return {
        ok: false,
        error: {
          code: "GRANT_MISMATCH",
          message: "This control grant belongs to another thread, participant, or desktop launch.",
          retryable: false,
        },
      };
    }
    if (input.expectedKind !== undefined && record.kind !== input.expectedKind) {
      return {
        ok: false,
        error: {
          code: "GRANT_KIND_MISMATCH",
          message:
            input.expectedKind === "app"
              ? "A Chrome tab grant cannot authorize native Mac app actions."
              : "A Mac app grant cannot authorize Chrome tab actions.",
          retryable: false,
        },
      };
    }
    if (record.status === "revoked") {
      return {
        ok: false,
        error: {
          code: "GRANT_REVOKED",
          message: `Control ended (${record.revokedReason ?? "revoked"}). Ask the user to approve again.`,
          retryable: false,
        },
      };
    }
    if (record.status === "paused") {
      return {
        ok: false,
        error: {
          code: "GRANT_PAUSED",
          message: "Control is paused by the user. Wait until they resume or stop.",
          retryable: true,
        },
      };
    }
    if (record.kind === "app") {
      if (record.inspection || input.inspection) {
        const w = record.inspection;
        if (
          !this.flags.enableWindowsAppInspection ||
          ((w?.operation === "interact" || w?.operation === "foreground") &&
            !this.flags.enableWindowsAppInteraction) ||
          (w?.operation === "foreground" && !this.flags.enableWindowsForegroundControl) ||
          !w ||
          !input.inspection ||
          w.pid !== input.inspection.pid ||
          w.windowId !== input.inspection.windowId ||
          (w.unified && w.operation !== "screenshot"
            ? !windowsAccessAllows(w.operation, input.inspection.operation)
            : w.operation !== input.inspection.operation) ||
          input.expectedBundleId !== record.bundleId ||
          record.consumed
        ) {
          return {
            ok: false,
            error: {
              code: "TARGET_MISMATCH",
              message: "The window or operation was not approved.",
              retryable: false,
            },
          };
        }
        return { ok: true, grant: record };
      }
      if (!this.flags.enableComputerUse) {
        this.revokeGrant(record.grantId, "COMPUTER_USE_DISABLED");
        return {
          ok: false,
          error: {
            code: "COMPUTER_USE_DISABLED",
            message: "Mac app control is turned off.",
            retryable: false,
          },
        };
      }
      if (record.bundleId !== undefined && isBundleHardBlocked(record.bundleId)) {
        this.revokeGrant(record.grantId, "TARGET_BLOCKED");
        return {
          ok: false,
          error: {
            code: "TARGET_BLOCKED",
            message: `Target '${record.bundleId}' is protected.`,
            retryable: false,
          },
        };
      }
      if (
        record.bundleId !== undefined &&
        isBrowserBundle(record.bundleId) &&
        (!this.flags.enableChromeControl || !record.allowWholeWindowBrowser)
      ) {
        this.revokeGrant(record.grantId, "CHROME_CONTROL_DISABLED");
        return {
          ok: false,
          error: {
            code: "CHROME_CONTROL_DISABLED",
            message: "Browser control is disabled or lacks whole-window consent.",
            retryable: false,
          },
        };
      }
      if (
        input.expectedBundleId !== undefined &&
        record.bundleId !== undefined &&
        input.expectedBundleId.toLowerCase() !== record.bundleId.toLowerCase()
      ) {
        return {
          ok: false,
          error: {
            code: "TARGET_MISMATCH",
            message: `Grant is scoped to '${record.bundleId}', not '${input.expectedBundleId}'.`,
            retryable: false,
          },
        };
      }
    } else if (!this.flags.enableChromeControl) {
      this.revokeGrant(record.grantId, "CHROME_CONTROL_DISABLED");
      return {
        ok: false,
        error: {
          code: "CHROME_CONTROL_DISABLED",
          message: "Real Chrome control is turned off.",
          retryable: false,
        },
      };
    }
    return { ok: true, grant: record };
  }

  cancelQueuedForeground() {
    for (const grant of this.grants.values()) {
      if (grant.inspection?.unified && grant.inspection.operation === "foreground") {
        this.setPaused(grant.grantId, true);
        continue;
      }
      if (
        grant.inspection?.operation === "foreground" &&
        !this.inFlightByGrant.get(grant.grantId)?.started
      )
        this.revokeGrant(grant.grantId, "USER_TOOK_CONTROL");
    }
  }

  // Serialize by grant, then by Windows PID. Background UIA calls share
  // the desktop lock. Foreground input needs it exclusively.
  runSerializedMutation<T>(input: {
    readonly inspection?: { pid: number; windowId: number; operation: "interact" | "foreground" };
    readonly grantId: string;
    readonly caller: ComputerCallerIdentity;
    readonly expectedKind?: ComputerGrantKind | undefined;
    readonly expectedBundleId?: string | undefined;
    readonly isForeground: boolean;
    readonly execute: (grant: ComputerGrantRecord) => Promise<ComputerOpOutcome<T>>;
  }): Promise<ComputerOpOutcome<T>> {
    const precheck = this.authorizeCall({
      ...(input.inspection ? { inspection: input.inspection } : {}),
      grantId: input.grantId,
      caller: input.caller,
      expectedKind: input.expectedKind,
      expectedBundleId: input.expectedBundleId,
    });
    if (!precheck.ok) {
      return Promise.resolve(precheck);
    }

    return new Promise<ComputerOpOutcome<T>>((resolve) => {
      const task: QueuedMutation = {
        isForeground: input.isForeground,
        started: false,
        settled: false,
        resolve: resolve as (value: ComputerOpOutcome) => void,
        run: async () => {
          const auth = this.authorizeCall({
            ...(input.inspection ? { inspection: input.inspection } : {}),
            grantId: input.grantId,
            caller: input.caller,
            expectedKind: input.expectedKind,
            expectedBundleId: input.expectedBundleId,
          });
          if (!auth.ok) return auth;

          if (!input.isForeground && !input.inspection) return input.execute(auth.grant);
          const pid = input.inspection?.pid;
          const mutex =
            pid === undefined
              ? this.foregroundMutex
              : (this.windowsLocks.get(pid) ?? new ForegroundInputMutex());
          if (pid !== undefined) this.windowsLocks.set(pid, mutex);
          const acquired = await mutex.acquire(input.grantId);
          if (!acquired) {
            const current = this.grants.get(input.grantId);
            return {
              ok: false,
              error: {
                code: current?.status === "paused" ? "GRANT_PAUSED" : "GRANT_REVOKED",
                message: "Action cancelled while waiting for foreground input.",
                retryable: false,
              },
            };
          }
          let global = false;
          try {
            if (pid !== undefined) {
              if (auth.grant.status !== "active")
                return {
                  ok: false,
                  error: {
                    code: "GRANT_REVOKED",
                    message: "Window control ended.",
                    retryable: false,
                  },
                };
              global = await this.foregroundMutex.acquire(
                input.grantId,
                input.inspection?.operation !== "foreground",
              );
              if (!global)
                return {
                  ok: false,
                  error: {
                    code: "GRANT_REVOKED",
                    message: "Window control ended.",
                    retryable: false,
                  },
                };
            }
            const postLockAuth = this.authorizeCall({
              ...(input.inspection ? { inspection: input.inspection } : {}),
              grantId: input.grantId,
              caller: input.caller,
              expectedKind: input.expectedKind,
              expectedBundleId: input.expectedBundleId,
            });
            if (!postLockAuth.ok) return postLockAuth;
            task.started = true;
            const fg = input.inspection?.operation === "foreground";
            if (fg) {
              if (postLockAuth.grant.inspection?.once) postLockAuth.grant.consumed = true;
              postLockAuth.grant.expiresAtMs = this.now() + this.leaseMs;
            }
            const result = await input.execute(postLockAuth.grant);
            if (fg && !result.ok && result.error.code === "USER_TOOK_CONTROL")
              this.cancelQueuedForeground();
            return result;
          } finally {
            if (global) this.foregroundMutex.release(input.grantId);
            mutex.release(input.grantId);
            if (pid !== undefined && !mutex.currentHolder()) this.windowsLocks.delete(pid);
          }
        },
      };

      const queue = this.queueByGrant.get(input.grantId) ?? [];
      queue.push(task);
      this.queueByGrant.set(input.grantId, queue);
      void this.drainGrantQueue(input.grantId);
    });
  }

  private async drainGrantQueue(grantId: string): Promise<void> {
    if (this.inFlightByGrant.has(grantId)) return;
    const queue = this.queueByGrant.get(grantId);
    if (queue === undefined) return;

    while (queue.length > 0) {
      const next = queue.shift();
      if (next === undefined || next.settled) continue;

      const grant = this.grants.get(grantId);
      if (grant === undefined || grant.status !== "active") {
        next.settled = true;
        next.resolve({
          ok: false,
          error: {
            code: grant?.status === "paused" ? "GRANT_PAUSED" : "GRANT_REVOKED",
            message: `Queued action cancelled because control is ${grant?.status ?? "revoked"}.`,
            retryable: false,
          },
        });
        continue;
      }

      next.started = !grant.inspection;
      this.inFlightByGrant.set(grantId, next);
      try {
        const res = await next.run();
        if (!next.settled) {
          next.settled = true;
          next.resolve(res);
        }
      } catch (err) {
        if (!next.settled) {
          next.settled = true;
          next.resolve({
            ok: false,
            error: {
              code: "OUTCOME_UNKNOWN",
              message: grant.inspection
                ? "Action interrupted. Inspect before retrying."
                : `Action interrupted (${err instanceof Error ? err.message : String(err)}). Inspect the app state before retrying.`,
              retryable: false,
              inspectBeforeRetry: true,
            },
          });
        }
      } finally {
        if (this.inFlightByGrant.get(grantId) === next) {
          this.inFlightByGrant.delete(grantId);
        }
      }
    }
  }

  setPaused(grantId: string, paused: boolean): boolean {
    const record = this.grants.get(grantId);
    if (record === undefined || record.status === "revoked") return false;
    if (paused && record.inspection && !record.inspection.unified)
      return this.revokeGrant(grantId, "USER_PAUSED");
    const nextStatus = paused ? "paused" : "active";
    if (record.status === nextStatus) return true;
    record.status = nextStatus;
    if (paused) {
      record.pauseEpoch = (record.pauseEpoch ?? 0) + 1;
      if (record.inspection)
        this.windowsLocks.get(record.inspection.pid)?.cancelWaitersForGrant(grantId);
      this.foregroundMutex.cancelWaitersForGrant(grantId);
      this.cancelQueuedForGrant(grantId, "GRANT_PAUSED", "Control was paused by the user.");
      const task = this.inFlightByGrant.get(grantId);
      if (task?.started) {
        this.callbacks.onAbortInFlightNeeded?.("USER_PAUSED", record, task.isForeground);
      }
    }
    this.callbacks.onGrantPausedChanged?.(record);
    return true;
  }

  hasInFlightMutation(grantId: string): boolean {
    const inFlight = this.inFlightByGrant.get(grantId);
    return inFlight !== undefined && !inFlight.settled;
  }

  updateChromeGrantOrigin(grantId: string, approvedOrigin: string, targetLabel: string): boolean {
    const record = this.grants.get(grantId);
    if (record === undefined || record.kind !== "chrome_tab" || record.status === "revoked") {
      return false;
    }
    record.approvedOrigin = approvedOrigin;
    record.targetLabel = targetLabel;
    return true;
  }

  revokeGrant(
    grantId: string,
    reason: string,
    redirect?: ChromeOriginRedirectInfo | undefined,
  ): boolean {
    const record = this.grants.get(grantId);
    if (record === undefined || record.status === "revoked") return false;
    record.status = "revoked";
    record.revokedReason = reason;

    this.foregroundMutex.cancelWaitersForGrant(grantId);
    if (record.inspection)
      this.windowsLocks.get(record.inspection.pid)?.cancelWaitersForGrant(grantId);
    this.cancelQueuedForGrant(
      grantId,
      "GRANT_REVOKED",
      `Queued action cancelled before dispatch because control ended (${reason}).`,
    );

    const inFlight = this.inFlightByGrant.get(grantId);
    if (inFlight !== undefined && !inFlight.settled) {
      inFlight.settled = true;
      if (record.inspection && !inFlight.started) {
        inFlight.resolve({
          ok: false,
          error: { code: "GRANT_REVOKED", message: "Cancelled before dispatch.", retryable: false },
        });
      } else if (record.kind === "chrome_tab" && reason === "ORIGIN_CHANGED") {
        inFlight.resolve({
          ok: false,
          error: {
            code: "ORIGIN_CHANGED",
            message:
              "The Chrome tab navigated or redirected to a different origin, so Threadlines released control.",
            retryable: false,
            ...(redirect !== undefined ? { redirect } : {}),
          },
        });
      } else if (record.kind === "chrome_tab" && reason === "NAVIGATE_FAILED") {
        inFlight.resolve({
          ok: false,
          error: {
            code: "CHROME_NAVIGATE_FAILED",
            message: "Chrome could not load the requested page.",
            retryable: false,
          },
        });
      } else {
        inFlight.resolve({
          ok: false,
          error: {
            code: "OUTCOME_UNKNOWN",
            message: `Control ended (${reason}) while an action was already in flight. Inspect app state before retrying.`,
            retryable: false,
            inspectBeforeRetry: true,
          },
        });
        this.callbacks.onAbortInFlightNeeded?.(reason, record, inFlight.isForeground);
      }
    }

    this.callbacks.onGrantRevoked?.(record, reason);
    this.emitActiveCount();
    return true;
  }

  revokeSession(sessionKey: string, sessionGeneration: number, reason = "SESSION_STOPPED"): number {
    let count = 0;
    for (const grant of this.grants.values()) {
      if (
        grant.status !== "revoked" &&
        grant.caller.sessionKey === sessionKey &&
        grant.caller.sessionGeneration === sessionGeneration
      ) {
        if (this.revokeGrant(grant.grantId, reason)) {
          count += 1;
        }
      }
    }
    return count;
  }

  revokeAll(reason: string): number {
    this.foregroundMutex.cancelAllWaiters();
    let count = 0;
    for (const grant of this.grants.values()) {
      if (grant.status !== "revoked") {
        if (this.revokeGrant(grant.grantId, reason)) {
          count += 1;
        }
      }
    }

    return count;
  }

  sweepExpiredLeases(): number {
    const currentNow = this.now();
    let expired = 0;
    for (const grant of this.grants.values()) {
      if (grant.status !== "revoked" && grant.expiresAtMs <= currentNow) {
        if (this.revokeGrant(grant.grantId, "LEASE_EXPIRED")) {
          expired += 1;
        }
      }
    }
    return expired;
  }

  private cancelQueuedForGrant(grantId: string, code: string, message: string): void {
    const queue = this.queueByGrant.get(grantId);
    if (queue === undefined) return;
    while (queue.length > 0) {
      const item = queue.shift();
      if (item === undefined || item.settled) continue;
      item.settled = true;
      item.resolve({
        ok: false,
        error: { code, message, retryable: false },
      });
    }
  }

  callerMatches(a: ComputerCallerIdentity, b: ComputerCallerIdentity): boolean {
    return (
      a.desktopLaunchId === b.desktopLaunchId &&
      a.sessionKey === b.sessionKey &&
      a.sessionGeneration === b.sessionGeneration &&
      a.threadId === b.threadId &&
      a.participantId === b.participantId &&
      a.agentId === b.agentId
    );
  }

  private emitActiveCount(): void {
    let active = 0;
    for (const grant of this.grants.values()) {
      if (grant.status !== "revoked") active += 1;
    }
    this.callbacks.onActiveGrantsChanged?.(active);
  }
}
