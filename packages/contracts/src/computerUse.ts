/**
 * Native macOS computer-use and zero-extension real Chrome control contracts
 * (docs/design/native-computer-use-and-chrome.md).
 *
 * Shared between `apps/server` (MCP endpoint, approval broker, WS RPCs) and
 * `apps/web` (Settings -> Computer & Chrome, inline approval cards, composer bar).
 */
import * as Schema from "effect/Schema";

import { ThreadId, ThreadParticipantId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ComputerGrantKind = Schema.Literals(["app", "chrome_tab"]);
export type ComputerGrantKind = typeof ComputerGrantKind.Type;

export const ComputerControlMode = Schema.Literals(["background", "foreground"]);
export type ComputerControlMode = typeof ComputerControlMode.Type;

export const ComputerPermissionStatus = Schema.Literals([
  "ready",
  "not_granted",
  "relaunch_required",
  "restricted",
  "unavailable",
]);
export type ComputerPermissionStatus = typeof ComputerPermissionStatus.Type;

export const ChromeBrowserId = Schema.Literals([
  "chrome",
  "chrome-beta",
  "chrome-canary",
  "brave",
  "edge",
  "custom",
]);
export type ChromeBrowserId = typeof ChromeBrowserId.Type;

export const ChromeBrowserProbeStatus = Schema.Literals([
  "ready",
  "permission_denied",
  "toggle_off",
  "invalid_port_file",
  "not_installed",
]);
export type ChromeBrowserProbeStatus = typeof ChromeBrowserProbeStatus.Type;

export const ChromeBrowserProbeEntry = Schema.Struct({
  id: ChromeBrowserId,
  label: TrimmedNonEmptyString,
  status: ChromeBrowserProbeStatus,
  port: Schema.optionalKey(Schema.Int),
  detail: Schema.optionalKey(Schema.String),
});
export type ChromeBrowserProbeEntry = typeof ChromeBrowserProbeEntry.Type;

export const ConnectedChromeBrowser = Schema.Struct({
  id: ChromeBrowserId,
  label: TrimmedNonEmptyString,
});
export type ConnectedChromeBrowser = typeof ConnectedChromeBrowser.Type;

export const EligibleChromeTabSummary = Schema.Struct({
  browserId: ChromeBrowserId,
  browserLabel: TrimmedNonEmptyString,
  targetId: TrimmedNonEmptyString,
  title: Schema.String,
  origin: TrimmedNonEmptyString,
  sanitizedUrl: TrimmedNonEmptyString,
});
export type EligibleChromeTabSummary = typeof EligibleChromeTabSummary.Type;

export const ComputerActiveGrantSummary = Schema.Struct({
  inspection: Schema.optionalKey(
    Schema.Literals(["snapshot", "screenshot", "interact", "foreground"]),
  ),
  grantId: TrimmedNonEmptyString,
  kind: ComputerGrantKind,
  threadId: ThreadId,
  participantId: Schema.NullOr(ThreadParticipantId),
  agentLabel: Schema.String,
  targetLabel: Schema.String,
  bundleId: Schema.optionalKey(Schema.String),
  chromeBrowserLabel: Schema.optionalKey(Schema.String),
  chromeTargetId: Schema.optionalKey(Schema.String),
  approvedOrigin: Schema.optionalKey(Schema.String),
  status: Schema.Literals(["active", "paused"]),
  /** Whether the agent's latest operation ran in the background or needed the foreground. */
  lastMode: Schema.optionalKey(ComputerControlMode),
  /** Short plain-English description of the agent's latest action on this app or tab. */
  lastAction: Schema.optionalKey(Schema.String),
  expiresAtMs: Schema.Number,
});
export type ComputerActiveGrantSummary = typeof ComputerActiveGrantSummary.Type;

export const ComputerApprovalDecision = Schema.Literals([
  "launch_thread",
  "launch_only",
  "allow_once",
  "allow_thread",
  "block",
  "always_allow",
  "deny",
]);
export type ComputerApprovalDecision = typeof ComputerApprovalDecision.Type;

export type WindowsWindowAccess = "snapshot" | "interact" | "foreground";

export function windowsAccessAllows(access: WindowsWindowAccess, operation: string) {
  return (
    operation === "snapshot" ||
    operation === "screenshot" ||
    (operation === "interact" && access !== "snapshot") ||
    (operation === "foreground" && access === "foreground")
  );
}

export const ComputerAppApprovalRequest = Schema.Struct({
  launch: Schema.optionalKey(
    Schema.Struct({
      computerName: Schema.String,
      publisher: TrimmedNonEmptyString,
      source: Schema.String,
      resolvedTarget: Schema.optionalKey(Schema.String),
      includesInteraction: Schema.Boolean,
      includesForeground: Schema.Boolean,
      overwriteWarning: Schema.Boolean,
    }),
  ),
  windows: Schema.optionalKey(
    Schema.Struct({
      computer: Schema.String,
      publisher: Schema.String,
      pid: Schema.Int,
      operation: Schema.Literals(["snapshot", "screenshot", "interact", "foreground"]),
      includesInteraction: Schema.optionalKey(Schema.Boolean),
      includesForeground: Schema.optionalKey(Schema.Boolean),
      canAlwaysAllow: Schema.optionalKey(Schema.Boolean),
      actionSummary: Schema.optionalKey(Schema.String),
      overwriteWarning: Schema.optionalKey(Schema.Boolean),
      candidates: Schema.Array(Schema.Struct({ windowId: Schema.Int, title: Schema.String })),
    }),
  ),
  kind: Schema.Literal("app"),
  requestId: TrimmedNonEmptyString,
  threadId: ThreadId,
  participantId: Schema.NullOr(ThreadParticipantId),
  agentLabel: Schema.String,
  bundleId: TrimmedNonEmptyString,
  appName: Schema.String,
  isBrowser: Schema.Boolean,
  allowWholeWindowBrowser: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
  createdAt: TrimmedNonEmptyString,
});
export type ComputerAppApprovalRequest = typeof ComputerAppApprovalRequest.Type;

export const ComputerChromeTabApprovalPhase = Schema.Literals(["connecting", "selecting"]);
export type ComputerChromeTabApprovalPhase = typeof ComputerChromeTabApprovalPhase.Type;

export const ComputerChromeTabApprovalRequest = Schema.Struct({
  kind: Schema.Literal("chrome_tab"),
  requestId: TrimmedNonEmptyString,
  threadId: ThreadId,
  participantId: Schema.NullOr(ThreadParticipantId),
  agentLabel: Schema.String,
  /**
   * `"connecting"` while Threadlines is waiting for the user to click Allow in
   * Chrome's native remote debugging prompt; `"selecting"` (or absent from older
   * servers) once the eligible tab list is ready to pick from.
   */
  phase: Schema.optionalKey(ComputerChromeTabApprovalPhase),
  /** Browser name to show while `phase === "connecting"` (e.g. `"Google Chrome"`). */
  connectingBrowserLabel: Schema.optionalKey(Schema.String),
  automatic: Schema.optionalKey(Schema.Boolean),
  tabs: Schema.Array(EligibleChromeTabSummary),
  reason: Schema.optionalKey(Schema.String),
  createdAt: TrimmedNonEmptyString,
});
export type ComputerChromeTabApprovalRequest = typeof ComputerChromeTabApprovalRequest.Type;

export const ComputerChromeOpenTabApprovalPhase = Schema.Literals(["connecting", "confirming"]);
export type ComputerChromeOpenTabApprovalPhase = typeof ComputerChromeOpenTabApprovalPhase.Type;

export const ComputerChromeOpenTabApprovalRequest = Schema.Struct({
  kind: Schema.Literal("chrome_open_tab"),
  requestId: TrimmedNonEmptyString,
  threadId: ThreadId,
  participantId: Schema.NullOr(ThreadParticipantId),
  agentLabel: Schema.String,
  /**
   * `"connecting"` while Threadlines waits for the user to click Allow in
   * Chrome's native remote debugging prompt; `"confirming"` (or absent) once
   * Chrome is connected and ready to open the requested tab on approval.
   */
  phase: Schema.optionalKey(ComputerChromeOpenTabApprovalPhase),
  /** Browser name to show while `phase === "connecting"` (e.g. `"Google Chrome"`). */
  connectingBrowserLabel: Schema.optionalKey(Schema.String),
  automatic: Schema.optionalKey(Schema.Boolean),
  browserId: ChromeBrowserId,
  browserLabel: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  origin: TrimmedNonEmptyString,
  displayUrl: TrimmedNonEmptyString,
  reason: Schema.optionalKey(Schema.String),
  createdAt: TrimmedNonEmptyString,
});
export type ComputerChromeOpenTabApprovalRequest = typeof ComputerChromeOpenTabApprovalRequest.Type;

export const ComputerChromeRedirectApprovalRequest = Schema.Struct({
  kind: Schema.Literal("chrome_redirect"),
  requestId: TrimmedNonEmptyString,
  threadId: ThreadId,
  participantId: Schema.NullOr(ThreadParticipantId),
  agentLabel: Schema.String,
  browserId: ChromeBrowserId,
  browserLabel: TrimmedNonEmptyString,
  fromOrigin: TrimmedNonEmptyString,
  toOrigin: TrimmedNonEmptyString,
  /** Query-free, credential-free origin + pathname for display (never carries OAuth query tokens). */
  toDisplayUrl: TrimmedNonEmptyString,
  createdAt: TrimmedNonEmptyString,
});
export type ComputerChromeRedirectApprovalRequest =
  typeof ComputerChromeRedirectApprovalRequest.Type;

export const ComputerApprovalRequest = Schema.Union([
  ComputerAppApprovalRequest,
  ComputerChromeTabApprovalRequest,
  ComputerChromeOpenTabApprovalRequest,
  ComputerChromeRedirectApprovalRequest,
]);
export type ComputerApprovalRequest = typeof ComputerApprovalRequest.Type;

export const ComputerControlStatus = Schema.Struct({
  enableWindowsAppInspection: Schema.optionalKey(Schema.Boolean),
  enableWindowsAppInteraction: Schema.optionalKey(Schema.Boolean),
  enableWindowsAppLaunch: Schema.optionalKey(Schema.Boolean),
  enableWindowsForegroundControl: Schema.optionalKey(Schema.Boolean),
  windowsInteractionReady: Schema.optionalKey(Schema.Boolean),
  windowsLaunchReady: Schema.optionalKey(Schema.Boolean),
  windowsForegroundReady: Schema.optionalKey(Schema.Boolean),
  windowsHelperReady: Schema.optionalKey(Schema.Boolean),
  desktopBridgeAvailable: Schema.Boolean,
  enableComputerUse: Schema.Boolean,
  enableChromeControl: Schema.Boolean,
  accessibility: ComputerPermissionStatus,
  screenRecording: ComputerPermissionStatus,
  helperDetail: Schema.optionalKey(Schema.String),
  chromeBrowsers: Schema.Array(ChromeBrowserProbeEntry),
  /** Chromium browsers with an open browser-level remote-debugging connection (active or warm idle). */
  connectedChromeBrowsers: Schema.optionalKey(Schema.Array(ConnectedChromeBrowser)),
  activeGrants: Schema.Array(ComputerActiveGrantSummary),
  pendingApprovals: Schema.Array(ComputerApprovalRequest),
  /**
   * Whether this connection may answer approvals, resume grants, and change
   * Computer & Chrome settings: the desktop app's own window or a paired
   * phone or tablet. False for a browser tab on this computer, whose
   * `pendingApprovals` is always empty. Absent from older servers.
   */
  trustedClient: Schema.optionalKey(Schema.Boolean),
  localDesktopClient: Schema.optionalKey(Schema.Boolean),
});
export type ComputerControlStatus = typeof ComputerControlStatus.Type;

export const ComputerGetStateInput = Schema.Struct({
  refresh: Schema.optionalKey(Schema.Boolean),
});
export type ComputerGetStateInput = typeof ComputerGetStateInput.Type;

export const ComputerRespondApprovalInput = Schema.Struct({
  /** Only clients that displayed the write permission can approve it. */
  confirmLaunch: Schema.optionalKey(Schema.Boolean),
  confirmWindow: Schema.optionalKey(Schema.Boolean),
  confirmInteraction: Schema.optionalKey(Schema.Boolean),
  confirmForeground: Schema.optionalKey(Schema.Boolean),
  windowId: Schema.optionalKey(Schema.Int),
  requestId: TrimmedNonEmptyString,
  decision: ComputerApprovalDecision,
  /** Required when approving a `chrome_tab` picker card. */
  browserId: Schema.optionalKey(ChromeBrowserId),
  targetId: Schema.optionalKey(TrimmedNonEmptyString),
  expectedOrigin: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ComputerRespondApprovalInput = typeof ComputerRespondApprovalInput.Type;

export const ComputerRespondApprovalResult = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  decision: ComputerApprovalDecision,
  grantId: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ComputerRespondApprovalResult = typeof ComputerRespondApprovalResult.Type;

export const ComputerRefreshApprovalTabsInput = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  /**
   * When false or omitted (automatic refresh on window focus), only queries
   * already-connected browsers so alt-tabbing back to Threadlines never pops a
   * surprise Chrome remote debugging dialog. Pass true for an explicit Refresh click.
   */
  allowReconnect: Schema.optionalKey(Schema.Boolean),
});
export type ComputerRefreshApprovalTabsInput = typeof ComputerRefreshApprovalTabsInput.Type;

export const ComputerRefreshApprovalTabsResult = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  tabs: Schema.Array(EligibleChromeTabSummary),
});
export type ComputerRefreshApprovalTabsResult = typeof ComputerRefreshApprovalTabsResult.Type;

export const ComputerPauseGrantInput = Schema.Struct({
  grantId: TrimmedNonEmptyString,
  paused: Schema.Boolean,
});
export type ComputerPauseGrantInput = typeof ComputerPauseGrantInput.Type;

export const ComputerStopGrantInput = Schema.Struct({
  grantId: TrimmedNonEmptyString,
  reason: Schema.optionalKey(Schema.String),
});
export type ComputerStopGrantInput = typeof ComputerStopGrantInput.Type;

export const ComputerStopAllInput = Schema.Struct({
  reason: Schema.optionalKey(Schema.String),
});
export type ComputerStopAllInput = typeof ComputerStopAllInput.Type;

export const ComputerAppListKind = Schema.Literals(["always_allowed", "blocked"]);
export type ComputerAppListKind = typeof ComputerAppListKind.Type;

export const ComputerUpdateAppListInput = Schema.Struct({
  list: ComputerAppListKind,
  operation: Schema.Literals(["add", "remove"]),
  bundleId: TrimmedNonEmptyString,
});
export type ComputerUpdateAppListInput = typeof ComputerUpdateAppListInput.Type;

export const ComputerUpdateAppListResult = Schema.Struct({
  computerAlwaysAllowedApps: Schema.Array(Schema.String),
  computerBlockedApps: Schema.Array(Schema.String),
});
export type ComputerUpdateAppListResult = typeof ComputerUpdateAppListResult.Type;

export const ComputerStopAllResult = Schema.Struct({
  revokedCount: Schema.Int,
});
export type ComputerStopAllResult = typeof ComputerStopAllResult.Type;

export const ComputerDisconnectChromeInput = Schema.Struct({
  browserId: Schema.optionalKey(ChromeBrowserId),
  reason: Schema.optionalKey(Schema.String),
});
export type ComputerDisconnectChromeInput = typeof ComputerDisconnectChromeInput.Type;

export const ComputerDisconnectChromeResult = Schema.Struct({
  disconnectedCount: Schema.Int,
  connectedChromeBrowsers: Schema.Array(ConnectedChromeBrowser),
});
export type ComputerDisconnectChromeResult = typeof ComputerDisconnectChromeResult.Type;

export class ComputerControlError extends Schema.TaggedError<ComputerControlError>()(
  "ComputerControlError",
  {
    code: Schema.String,
    detail: Schema.String,
    retryable: Schema.optionalKey(Schema.Boolean),
    inspectBeforeRetry: Schema.optionalKey(Schema.Boolean),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

// ── MCP tool parameter schemas ───────────────────────────────────────

export const ComputerPointSchema = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
});

export const ComputerCropSchema = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});

export const ComputerKeyModifier = Schema.Literals(["Alt", "Control", "Meta", "Shift"]);
export type ComputerKeyModifier = typeof ComputerKeyModifier.Type;

export const ComputerAppsToolInput = Schema.Struct({
  includeHidden: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Include running apps without visible windows (default false).",
    }),
  ),
});

export const ComputerSnapshotToolInput = Schema.Struct({
  bundleId: TrimmedNonEmptyString.annotate({
    description: "App identifier of the target app (from computer_apps).",
  }),
  pid: Schema.Int.annotate({ description: "Process ID of the target app (from computer_apps)." }),
  grantId: Schema.optionalKey(TrimmedNonEmptyString),
  windowId: Schema.optionalKey(
    Schema.Int.annotate({
      description: "Target window ID (from computer_apps once approved).",
    }),
  ),
  ocr: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Request OCR if supported on the window image for canvas/PDF apps.",
    }),
  ),
  maxNodes: Schema.optionalKey(
    Schema.Int.annotate({ description: "Maximum accessibility nodes to return." }),
  ),
  reason: Schema.optionalKey(
    Schema.String.annotate({
      description: "Short user-facing reason shown if approval is needed for this app.",
    }),
  ),
});

export const ComputerScreenshotToolInput = Schema.Struct({
  bundleId: TrimmedNonEmptyString.annotate({
    description: "App identifier of the target app.",
  }),
  pid: Schema.Int.annotate({ description: "Process ID of the target app." }),
  grantId: Schema.optionalKey(TrimmedNonEmptyString),
  windowId: Schema.optionalKey(
    Schema.Int.annotate({ description: "Approved window ID to capture." }),
  ),
  crop: Schema.optionalKey(
    ComputerCropSchema.annotate({
      description: "Optional window-relative crop rectangle in logical points.",
    }),
  ),
  reason: Schema.optionalKey(
    Schema.String.annotate({
      description: "Short user-facing reason shown if approval is needed for this app.",
    }),
  ),
});

const BoundedScrollDelta = Schema.Finite.check(
  Schema.isBetween({ minimum: -50_000, maximum: 50_000 }),
);

export const ComputerClickToolInput = Schema.Struct({
  grantId: Schema.optionalKey(TrimmedNonEmptyString),
  bundleId: TrimmedNonEmptyString,
  pid: Schema.Int,
  windowId: Schema.Int,
  ref: Schema.optionalKey(
    TrimmedNonEmptyString.annotate({
      description: "Element ref (e.g. e12 or t4) from computer_snapshot.",
    }),
  ),
  snapshotId: Schema.optionalKey(
    TrimmedNonEmptyString.annotate({
      description: "snapshotId returned with ref by computer_snapshot (e.g. snap_1).",
    }),
  ),
  point: Schema.optionalKey(
    ComputerPointSchema.annotate({
      description: "Window-relative logical coordinates when no ref is available.",
    }),
  ),
  button: Schema.optionalKey(Schema.Literals(["left", "right"])),
  doubleClick: Schema.optionalKey(Schema.Boolean),
  actionLabel: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
});

export const ComputerTypeToolInput = Schema.Struct({
  grantId: Schema.optionalKey(TrimmedNonEmptyString),
  bundleId: TrimmedNonEmptyString,
  pid: Schema.Int,
  windowId: Schema.Int,
  text: Schema.String.annotate({ description: "Text to insert." }),
  ref: Schema.optionalKey(TrimmedNonEmptyString),
  snapshotId: Schema.optionalKey(TrimmedNonEmptyString),
  clear: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Replace existing field contents instead of inserting at caret (default false).",
    }),
  ),
  submit: Schema.optionalKey(
    Schema.Boolean.annotate({ description: "Press Return after typing (default false)." }),
  ),
  actionLabel: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
});

export const ComputerPressToolInput = Schema.Struct({
  bundleId: TrimmedNonEmptyString,
  pid: Schema.Int,
  windowId: Schema.Int,
  key: TrimmedNonEmptyString.annotate({
    description: "Key name such as Enter, Escape, Tab, ArrowDown, or a character like k.",
  }),
  modifiers: Schema.optionalKey(Schema.Array(ComputerKeyModifier)),
  actionLabel: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
});

export const ComputerDragToolInput = Schema.Struct({
  bundleId: TrimmedNonEmptyString,
  pid: Schema.Int,
  windowId: Schema.Int,
  from: ComputerPointSchema.annotate({ description: "Start point in window-relative points." }),
  to: ComputerPointSchema.annotate({ description: "End point in window-relative points." }),
  actionLabel: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
});

export const ComputerScrollToolInput = Schema.Struct({
  grantId: Schema.optionalKey(TrimmedNonEmptyString),
  bundleId: TrimmedNonEmptyString,
  pid: Schema.Int,
  windowId: Schema.Int,
  point: Schema.optionalKey(ComputerPointSchema),
  ref: Schema.optionalKey(TrimmedNonEmptyString),
  snapshotId: Schema.optionalKey(TrimmedNonEmptyString),
  deltaX: Schema.optionalKey(BoundedScrollDelta),
  deltaY: Schema.optionalKey(BoundedScrollDelta),
  actionLabel: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
});

export const ComputerAppToolInput = Schema.Struct({
  bundleId: TrimmedNonEmptyString,
  pid: Schema.optionalKey(Schema.Int),
  windowId: Schema.optionalKey(Schema.Int),
  action: Schema.Literals(["launch", "focus", "move", "resize", "menu"]),
  x: Schema.optionalKey(Schema.Finite),
  y: Schema.optionalKey(Schema.Finite),
  width: Schema.optionalKey(Schema.Finite),
  height: Schema.optionalKey(Schema.Finite),
  menuPath: Schema.optionalKey(
    Schema.Array(TrimmedNonEmptyString).annotate({
      description: 'Menu item path for action="menu", e.g. ["File", "Export..."].',
    }),
  ),
  actionLabel: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
});

export const ChromeConnectToolInput = Schema.Struct({
  browserId: Schema.optionalKey(
    ChromeBrowserId.annotate({ description: "Optional browser preference (chrome, brave, edge)." }),
  ),
  reason: Schema.optionalKey(
    Schema.String.annotate({
      description: "Short explanation shown on the Chrome tab-picker approval card.",
    }),
  ),
});

export const ChromeOpenTabToolInput = Schema.Struct({
  url: TrimmedNonEmptyString.annotate({
    description:
      "Exact http or https URL to open in a new background Chrome tab (no credentials, browser-internal schemes, or Threadlines origins).",
  }),
  browserId: Schema.optionalKey(
    ChromeBrowserId.annotate({
      description:
        "Optional browser preference (chrome, brave, edge). Defaults to the already-connected browser, else the first ready browser.",
    }),
  ),
  reason: Schema.optionalKey(
    Schema.String.annotate({
      description: "Short explanation shown on the new-tab approval card.",
    }),
  ),
});

export const ChromeNavigateToolInput = Schema.Struct({
  grantId: TrimmedNonEmptyString.annotate({
    description: "Grant ID returned by chrome_connect or chrome_open_tab.",
  }),
  url: TrimmedNonEmptyString.annotate({
    description:
      "Destination http or https URL on the exact same origin (scheme, host, and port) as the grant. Use chrome_open_tab for another origin.",
  }),
});

export const ChromeStatusToolInput = Schema.Struct({
  grantId: TrimmedNonEmptyString.annotate({
    description: "Grant ID returned by chrome_connect or chrome_open_tab.",
  }),
});

export const ChromeSnapshotToolInput = Schema.Struct({
  grantId: TrimmedNonEmptyString,
  maxChars: Schema.optionalKey(Schema.Int),
  selector: Schema.optionalKey(Schema.String),
  ref: Schema.optionalKey(TrimmedNonEmptyString),
});

export const ChromeScreenshotToolInput = Schema.Struct({
  grantId: TrimmedNonEmptyString,
});

export const ChromeClickToolInput = Schema.Struct({
  grantId: TrimmedNonEmptyString,
  ref: TrimmedNonEmptyString.annotate({ description: "Aria ref like e12 or f1e4." }),
  expectedGeneration: Schema.Int.annotate({
    description: "documentGeneration from the latest chrome_snapshot.",
  }),
  doubleClick: Schema.optionalKey(Schema.Boolean),
});

export const ChromeTypeToolInput = Schema.Struct({
  grantId: TrimmedNonEmptyString,
  ref: TrimmedNonEmptyString,
  text: Schema.String,
  expectedGeneration: Schema.Int,
  clear: Schema.optionalKey(Schema.Boolean),
  submit: Schema.optionalKey(Schema.Boolean),
});

export const ChromePressToolInput = Schema.Struct({
  grantId: TrimmedNonEmptyString,
  key: TrimmedNonEmptyString,
  modifiers: Schema.optionalKey(Schema.Array(ComputerKeyModifier)),
  expectedGeneration: Schema.optionalKey(Schema.Int),
});

export const ChromeScrollToolInput = Schema.Struct({
  grantId: TrimmedNonEmptyString,
  deltaX: Schema.optionalKey(BoundedScrollDelta),
  deltaY: Schema.optionalKey(BoundedScrollDelta),
  expectedGeneration: Schema.optionalKey(Schema.Int),
});

export const ChromeSelectToolInput = Schema.Struct({
  grantId: TrimmedNonEmptyString,
  ref: TrimmedNonEmptyString,
  values: Schema.Array(Schema.String),
  expectedGeneration: Schema.Int,
});

export const ChromeReleaseToolInput = Schema.Struct({
  grantId: TrimmedNonEmptyString,
  reason: Schema.optionalKey(Schema.String),
});

// Windows has a separate schema so Mac tools never advertise Windows-only modes.
const windowsWindow = { bundleId: TrimmedNonEmptyString, pid: Schema.Int, windowId: Schema.Int };
const windowsMode = Schema.optionalKey(Schema.Literals(["background", "foreground"]));
const windowsForeground = {
  ...windowsWindow,
  grantId: Schema.optionalKey(TrimmedNonEmptyString),
  mode: Schema.Literal("foreground"),
};
const windowsRef = { snapshotId: TrimmedNonEmptyString, ref: TrimmedNonEmptyString };
const windowsFrame = {
  snapshotId: Schema.optionalKey(TrimmedNonEmptyString),
  frameId: Schema.optionalKey(TrimmedNonEmptyString),
};
const windowsPointer = {
  ...windowsWindow,
  ...windowsFrame,
  mode: windowsMode,
  ref: Schema.optionalKey(TrimmedNonEmptyString),
  point: Schema.optionalKey(ComputerPointSchema),
  grantId: Schema.optionalKey(TrimmedNonEmptyString),
};
export const WindowsAppsToolInput = Schema.Struct({
  ...ComputerAppsToolInput.fields,
  includeInstalled: Schema.optionalKey(Schema.Boolean),
  query: Schema.optionalKey(TrimmedNonEmptyString),
});
export const WindowsLaunchInput = Schema.Struct({
  action: Schema.Literal("launch"),
  launchId: TrimmedNonEmptyString,
  reason: Schema.optionalKey(Schema.String),
});
export const WindowsActionInputs = {
  click: Schema.Struct({
    ...windowsPointer,
    button: ComputerClickToolInput.fields.button,
    doubleClick: Schema.optionalKey(Schema.Boolean),
  }),
  type: Schema.Struct({
    ...windowsWindow,
    ...windowsRef,
    mode: windowsMode,
    grantId: Schema.optionalKey(TrimmedNonEmptyString),
    text: Schema.String,
    clear: Schema.optionalKey(Schema.Boolean),
  }),
  scroll: Schema.Struct({
    ...windowsPointer,
    deltaX: Schema.optionalKey(BoundedScrollDelta),
    deltaY: Schema.optionalKey(BoundedScrollDelta),
  }),
  press: Schema.Struct({ ...windowsForeground, ...windowsRef, key: TrimmedNonEmptyString }),
  drag: Schema.Struct({
    ...windowsForeground,
    ...windowsFrame,
    from: ComputerPointSchema,
    to: ComputerPointSchema,
  }),
  app: Schema.Struct({
    ...windowsWindow,
    grantId: windowsForeground.grantId,
    mode: windowsMode,
    action: Schema.Literals(["focus", "restore", "menu"]),
    menuPath: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  }),
};

export function isWindowsOcrRef(ref: unknown): boolean {
  return typeof ref === "string" && /^t[0-9]+$/u.test(ref);
}

export function validWindowsAction(
  action: string,
  p: Record<string, unknown>,
  foregroundEnabled: boolean,
) {
  if (isWindowsOcrRef(p.ref) && action !== "click" && action !== "scroll") return false;
  const foreground = p.mode === "foreground";
  if (p.mode !== undefined && p.mode !== "background" && !foreground) return false;
  if (
    !Number.isSafeInteger(p.pid) ||
    !Number.isSafeInteger(p.windowId) ||
    p.modifiers !== undefined ||
    p.submit === true ||
    p.x !== undefined ||
    p.y !== undefined
  )
    return false;
  const snapshot = typeof p.snapshotId === "string" && !!p.snapshotId;
  const frame = typeof p.frameId === "string" && !!p.frameId;
  const ref =
    snapshot &&
    typeof p.ref === "string" &&
    !!p.ref &&
    p.frameId === undefined &&
    p.point === undefined;
  if (action === "app" && p.action === "menu")
    return (
      !foreground &&
      Array.isArray(p.menuPath) &&
      p.menuPath.length >= 1 &&
      p.menuPath.length <= 6 &&
      p.menuPath.every(
        (s: unknown) =>
          typeof s === "string" &&
          s.length > 0 &&
          s.length <= 160 &&
          s === s.trim() &&
          !s.includes("\0"),
      ) &&
      Object.keys(p).every((k) =>
        ["bundleId", "pid", "windowId", "grantId", "action", "menuPath", "mode"].includes(k),
      )
    );
  if (p.menuPath !== undefined) return false;
  const basic = action === "click" || action === "type" || action === "scroll";
  if (!foreground)
    return basic && ref && !p.doubleClick && (p.button === undefined || p.button === "left");
  if (!foregroundEnabled) return false;
  if (action === "app") return p.action === "focus" || p.action === "restore";
  if (action === "press")
    return (
      ref &&
      typeof p.key === "string" &&
      /^(enter|tab|shift\+tab|escape|space|backspace|delete|home|end|(?:arrow)?(?:left|right|up|down)|pageup|pagedown)$/iu.test(
        p.key,
      )
    );
  if (action === "type") {
    if (!ref || typeof p.text !== "string" || !p.text.length || p.text.length > 1024) return false;
    for (const unit of p.text) {
      const code = unit.codePointAt(0)!;
      if (
        code < 32 ||
        (code >= 127 && code <= 159) ||
        code === 0x2028 ||
        code === 0x2029 ||
        (code >= 0xd800 && code <= 0xdfff)
      )
        return false;
    }
    return true;
  }
  if (action === "scroll") {
    const x = p.deltaX ?? 0,
      y = p.deltaY ?? 0;
    if (
      typeof x !== "number" ||
      typeof y !== "number" ||
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      (x === 0) === (y === 0) ||
      Math.abs(x + y) > 1200
    )
      return false;
  }
  if (action === "drag") return snapshot !== frame && !!p.from && !!p.to && p.ref === undefined;
  return basic && (ref || (p.ref === undefined && !!p.point && snapshot !== frame));
}
