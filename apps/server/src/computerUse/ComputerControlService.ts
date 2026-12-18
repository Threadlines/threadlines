/**
 * Server-side coordinator for native macOS computer use and zero-extension real
 * Chrome control (`docs/design/native-computer-use-and-chrome.md`, Phase 3).
 *
 * Responsibilities:
 * - Talks ONLY to the local `DesktopControlServer` loopback bridge provided via
 *   `DesktopBackendBootstrap` (`desktopControlUrl`, `desktopControlToken`).
 *   Never transfers grants across linked Fleet computers.
 * - Syncs `enableComputerUse` and `enableChromeControl` from `ServerSettingsService`
 *   into `DesktopControlServer` on startup and on every settings update.
 * - Enforces trusted-client approval (`isTrustedComputerApprovalClient`) for
 *   just-in-time app grants, Chrome tab picker shares, and resuming paused grants.
 * - Renews active 15s desktop grant leases every 5s while the owning MCP session is
 *   alive, and revokes grants immediately when `mcpSessionRegistry.revoke` fires.
 * - Publishes reactive `ComputerControlStatus` snapshots for Settings, inline
 *   approval cards, and the composer live control bar.
 */
import {
  isWindowsOcrRef,
  validWindowsAction,
  stableWindowsAppId,
  windowsAccessAllows,
  type WindowsWindowAccess,
  type ServerSettings,
} from "@threadlines/contracts";
import { hostname } from "node:os";
import {
  setProviderUnixComputerTools,
  setProviderWindowsTools,
  unixComputerTools,
  windowsInteractionAvailable,
  windowsLaunchAvailable,
  windowsForegroundAvailable,
  windowsInspectionAvailable,
  windowsTools,
  type UnixComputerTools,
  type WindowsTools,
} from "./platform.ts";
import crypto from "node:crypto";
import {
  type ChromeBrowserId,
  type ChromeBrowserProbeEntry,
  type ComputerActiveGrantSummary,
  type ComputerApprovalDecision,
  type ComputerApprovalRequest,
  type ComputerChromeOpenTabApprovalRequest,
  type ComputerChromeRedirectApprovalRequest,
  ComputerControlError,
  type ComputerControlMode,
  type ComputerControlStatus,
  type ComputerDisconnectChromeInput,
  type ComputerDisconnectChromeResult,
  type ComputerGrantKind,
  type ComputerPauseGrantInput,
  type ComputerPermissionStatus,
  type ComputerRefreshApprovalTabsInput,
  type ComputerRefreshApprovalTabsResult,
  type ComputerRespondApprovalInput,
  type ComputerRespondApprovalResult,
  type ComputerStopAllInput,
  type ComputerStopAllResult,
  type ComputerStopGrantInput,
  type ComputerUpdateAppListInput,
  type ComputerUpdateAppListResult,
  type ConnectedChromeBrowser,
  type EligibleChromeTabSummary,
  type ThreadId,
  type ThreadParticipantId,
} from "@threadlines/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import {
  type McpInvocationScope,
  type McpSessionRegistryShape,
  mcpSessionRegistry,
} from "../mcp/McpSessionRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { parseLoopbackBridgeUrl } from "./platform.ts";
import {
  type ComputerApprovalClientSession,
  isBrowserBundle,
  isBundleHardBlocked,
  isTrustedComputerApprovalClient,
  isLocalDesktopApproval,
  normalizeBundleId,
} from "./trustedApprovalClient.ts";

export { parseLoopbackBridgeUrl } from "./platform.ts";

const LEASE_TTL_MS = 15_000;
const LEASE_HEARTBEAT_INTERVAL = Duration.seconds(5);
const APPROVAL_TIMEOUT = Duration.seconds(120);
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/u;

const CHROME_BROWSER_BUNDLE_IDS: Readonly<Record<ChromeBrowserId, string | undefined>> = {
  chrome: normalizeBundleId("com.google.Chrome"),
  "chrome-beta": normalizeBundleId("com.google.Chrome.beta"),
  "chrome-canary": normalizeBundleId("com.google.Chrome.canary"),
  brave: normalizeBundleId("com.brave.Browser"),
  edge: normalizeBundleId("com.microsoft.edgemac"),
  custom: undefined,
};

const CHROME_BROWSER_LABELS: Readonly<Record<ChromeBrowserId, string>> = {
  chrome: "Google Chrome",
  "chrome-beta": "Google Chrome Beta",
  "chrome-canary": "Google Chrome Canary",
  brave: "Brave",
  edge: "Microsoft Edge",
  custom: "Chrome",
};

function browserBundleIdFor(browserId: ChromeBrowserId): string | undefined {
  return CHROME_BROWSER_BUNDLE_IDS[browserId];
}

const ALL_CHROME_BROWSER_IDS: ReadonlyArray<ChromeBrowserId> = [
  "chrome",
  "chrome-beta",
  "chrome-canary",
  "brave",
  "edge",
  "custom",
];

const SERVER_MAX_CHROME_URL_LENGTH = 4096;
const SERVER_HTTP_SCHEME_PREFIX_PATTERN = /^https?:\/\//iu;

function hasServerControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
const DEFAULT_EXCLUDED_THREADLINES_HOSTS = new Set([
  "threadlines.dev",
  "www.threadlines.dev",
  "app.threadlines.dev",
]);

function normalizeHttpOrigin(parsed: URL): string | null {
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.origin === "null") return null;
  const cleanHost = parsed.hostname.replace(/\.+$/u, "").toLowerCase();
  if (cleanHost.length === 0) return null;
  const portSuffix = parsed.port ? `:${parsed.port}` : "";
  return `${parsed.protocol}//${cleanHost}${portSuffix}`;
}

function formatServerDisplayUrl(parsed: URL, origin: string): string {
  const pathname = parsed.pathname === "/" && !parsed.search ? "" : parsed.pathname;
  let query = "";
  if (parsed.search.length > 0) {
    query = parsed.search.length <= 40 ? parsed.search : `${parsed.search.slice(0, 37)}...`;
  }
  const combined = `${origin}${pathname}${query}`;
  return combined.length <= 120 ? combined : `${combined.slice(0, 117)}...`;
}

function validateChromeUrlOnServer(
  rawUrl: unknown,
  localServerPort?: number,
):
  | {
      readonly ok: true;
      readonly url: string;
      readonly origin: string;
      readonly displayUrl: string;
    }
  | {
      readonly ok: false;
      readonly code: "INVALID_URL" | "TARGET_BLOCKED";
      readonly detail: string;
    } {
  if (typeof rawUrl !== "string") {
    return { ok: false, code: "INVALID_URL", detail: "URL must be a string." };
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return { ok: false, code: "INVALID_URL", detail: "URL must not be empty." };
  }
  if (trimmed.length > SERVER_MAX_CHROME_URL_LENGTH) {
    return {
      ok: false,
      code: "INVALID_URL",
      detail: "URL is too long (maximum 4096 characters).",
    };
  }
  if (hasServerControlChar(trimmed)) {
    return {
      ok: false,
      code: "INVALID_URL",
      detail: "URL must not contain control characters.",
    };
  }
  if (!SERVER_HTTP_SCHEME_PREFIX_PATTERN.test(trimmed)) {
    return {
      ok: false,
      code: "INVALID_URL",
      detail: "Only http:// and https:// URLs are allowed.",
    };
  }
  const afterScheme = trimmed.slice(trimmed.indexOf("://") + 3);
  const authorityEnd = afterScheme.search(/[/?#]/u);
  const rawAuthority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  if (rawAuthority.includes("@")) {
    return { ok: false, code: "INVALID_URL", detail: "URLs with credentials are not allowed." };
  }
  if (rawAuthority.includes("\\")) {
    return {
      ok: false,
      code: "INVALID_URL",
      detail: "URL authority contains an invalid character.",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: "INVALID_URL", detail: "URL is not a valid http or https URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      code: "INVALID_URL",
      detail: `Only http and https URLs are allowed (got "${parsed.protocol}").`,
    };
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, code: "INVALID_URL", detail: "URLs with credentials are not allowed." };
  }
  if (parsed.hostname.endsWith(".")) {
    return {
      ok: false,
      code: "INVALID_URL",
      detail: "URL hostnames with a trailing dot are not allowed.",
    };
  }
  const origin = normalizeHttpOrigin(parsed);
  if (origin === null) {
    return {
      ok: false,
      code: "INVALID_URL",
      detail: "URL must have a valid http or https origin.",
    };
  }
  const host = parsed.hostname.toLowerCase();
  const effectivePort =
    parsed.port.length > 0
      ? Number.parseInt(parsed.port, 10)
      : parsed.protocol === "https:"
        ? 443
        : 80;
  if (
    DEFAULT_EXCLUDED_THREADLINES_HOSTS.has(host) ||
    host.endsWith(".threadlines.dev") ||
    (typeof localServerPort === "number" &&
      localServerPort > 0 &&
      effectivePort === localServerPort &&
      (host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "0.0.0.0"))
  ) {
    return {
      ok: false,
      code: "TARGET_BLOCKED",
      detail: "Threadlines URLs cannot be opened or controlled through Chrome.",
    };
  }
  return {
    ok: true,
    url: parsed.href,
    origin,
    displayUrl: formatServerDisplayUrl(parsed, origin),
  };
}

const SAFE_NAMED_KEYS = new Set([
  "return",
  "enter",
  "escape",
  "esc",
  "tab",
  "space",
  "backspace",
  "delete",
  "up",
  "down",
  "left",
  "right",
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
  "home",
  "end",
  "pageup",
  "pagedown",
]);
const SAFE_FUNCTION_KEY_PATTERN = /^f(?:[1-9]|1\d|20)$/iu;
const SAFE_SHORTCUT_PATTERN =
  /^(?:(?:cmd|command|meta|ctrl|control|alt|option|shift)\+)+(?:[a-z0-9]|return|enter|escape|esc|tab|space|backspace|delete|up|down|left|right|home|end|pageup|pagedown|f(?:[1-9]|1\d|20))$/iu;

interface DesktopCallerPayload {
  readonly desktopLaunchId: string;
  readonly sessionKey: string;
  readonly sessionGeneration: number;
  readonly threadId: string;
  readonly participantId: string | null;
  readonly agentId: string;
}

interface DesktopChromeRedirectPayload {
  readonly browserId: ChromeBrowserId;
  readonly browserLabel: string;
  readonly targetId: string;
  readonly fromOrigin: string;
  readonly toOrigin: string;
  readonly toDisplayUrl: string;
  readonly occurredBeforeOp?: boolean | undefined;
}

interface DesktopBridgeErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly retryable?: boolean;
  readonly inspectBeforeRetry?: boolean;
  readonly redirect?: unknown;
}

type DesktopBridgeResponse<T = Record<string, unknown>> =
  | { readonly ok: true; readonly result: T }
  | { readonly ok: false; readonly error: DesktopBridgeErrorPayload };

interface TrackedGrant {
  readonly automatic?: boolean;
  readonly inspection?: {
    operation: WindowsWindowAccess;
    savedPublisher?: string;
    threadToken?: string;
    windowId: number;
    pid: number;
  };
  readonly grantId: string;
  readonly kind: ComputerGrantKind;
  readonly caller: DesktopCallerPayload;
  readonly agentLabel: string;
  readonly targetLabel: string;
  readonly bundleId?: string | undefined;
  readonly chromeBrowserId?: ChromeBrowserId | undefined;
  readonly chromeBrowserLabel?: string | undefined;
  readonly chromeTargetId?: string | undefined;
  readonly approvedOrigin?: string | undefined;
  readonly allowOnce: boolean;
  allowOnceClaimed: boolean;
  pausingForTakeover?: boolean;
  status: "active" | "paused";
  lastActionSeq: number;
  lastMode?: ComputerControlMode | undefined;
  lastAction?: string | undefined;
  expiresAtMs: number;
}

type PendingApprovalOutcome =
  | {
      readonly approved: true;
      readonly decision: ComputerApprovalDecision;
      readonly grant?: TrackedGrant | undefined;
      readonly tab?: EligibleChromeTabSummary | undefined;
      readonly documentGeneration?: number | undefined;
      readonly redirectPending?: DesktopChromeRedirectPayload | undefined;
    }
  | { readonly approved: false; readonly code: string; readonly detail: string };

interface PendingApprovalEntry {
  readonly automatic?: boolean;
  readonly pickerId?: string;
  request: ComputerApprovalRequest;
  readonly caller: DesktopCallerPayload;
  readonly requestedBrowserId?: ChromeBrowserId | undefined;
  readonly redirectTargetId?: string | undefined;
  readonly redirectAllowOnce?: boolean | undefined;
  abortConnect?: (() => void) | undefined;
  readonly activeRefreshAborts?: Set<AbortController> | undefined;
  refreshSeq?: number | undefined;
  explicitRefreshInFlight?: number | undefined;
  cancelReason?: { readonly code: string; readonly detail: string } | undefined;
  resolving: boolean;
  cancelled: boolean;
  readonly deferred: Deferred.Deferred<PendingApprovalOutcome>;
}

interface ProbeCache {
  windowsHelperReady?: boolean;
  windowsInteractionReady?: boolean;
  windowsLaunchReady?: boolean;
  windowsForegroundReady?: boolean;
  accessibility: ComputerPermissionStatus;
  screenRecording: ComputerPermissionStatus;
  helperDetail: string | undefined;
  chromeBrowsers: ChromeBrowserProbeEntry[];
  connectedChromeBrowsers: ConnectedChromeBrowser[];
}

export interface ComputerControlServiceShape {
  readonly windowsTools?: () => WindowsTools | undefined;
  readonly unixTools?: () => UnixComputerTools | undefined;
  readonly resolveUnixTools?: () => Effect.Effect<UnixComputerTools | undefined>;
  readonly supportsNativeApps: boolean;
  readonly getState: (
    session: ComputerApprovalClientSession,
    input?: {
      readonly refresh?: boolean | undefined;
    },
  ) => Effect.Effect<ComputerControlStatus, ComputerControlError>;
  readonly streamFor: (
    session: ComputerApprovalClientSession,
  ) => Stream.Stream<ComputerControlStatus>;
  readonly respondApproval: (
    session: ComputerApprovalClientSession,
    input: ComputerRespondApprovalInput,
  ) => Effect.Effect<ComputerRespondApprovalResult, ComputerControlError>;
  readonly refreshApprovalTabs: (
    session: ComputerApprovalClientSession,
    input: ComputerRefreshApprovalTabsInput,
  ) => Effect.Effect<ComputerRefreshApprovalTabsResult, ComputerControlError>;
  readonly pauseGrant: (
    session: ComputerApprovalClientSession,
    input: ComputerPauseGrantInput,
  ) => Effect.Effect<{ readonly grantId: string; readonly paused: boolean }, ComputerControlError>;
  readonly stopGrant: (
    input: ComputerStopGrantInput,
  ) => Effect.Effect<{ readonly revoked: boolean }, ComputerControlError>;
  readonly stopAll: (
    input?: ComputerStopAllInput,
  ) => Effect.Effect<ComputerStopAllResult, ComputerControlError>;
  readonly disconnectChrome: (
    input?: ComputerDisconnectChromeInput,
  ) => Effect.Effect<ComputerDisconnectChromeResult, ComputerControlError>;
  readonly updateAppList: (
    session: ComputerApprovalClientSession,
    input: ComputerUpdateAppListInput,
  ) => Effect.Effect<ComputerUpdateAppListResult, ComputerControlError>;
  readonly notifyThreadTurnEnded: (threadId: ThreadId) => Effect.Effect<void>;

  // MCP tool operations
  readonly listApps: (
    caller: McpInvocationScope,
    input: {
      readonly includeHidden?: boolean | undefined;
      readonly includeInstalled?: boolean;
      readonly query?: string;
    },
  ) => Effect.Effect<Record<string, unknown>, ComputerControlError>;
  readonly launchWindowsApp: (
    caller: McpInvocationScope,
    input: { readonly launchId: string; readonly reason?: string },
  ) => Effect.Effect<Record<string, unknown>, ComputerControlError>;
  readonly snapshotWindow: (
    caller: McpInvocationScope,
    input: {
      readonly bundleId: string;
      readonly pid: number;
      readonly windowId?: number | undefined;
      readonly grantId?: string | undefined;
      readonly ocr?: boolean | undefined;
      readonly maxNodes?: number | undefined;
      readonly reason?: string | undefined;
    },
  ) => Effect.Effect<Record<string, unknown>, ComputerControlError>;
  readonly screenshotWindow: (
    caller: McpInvocationScope,
    input: {
      readonly bundleId: string;
      readonly pid: number;
      readonly windowId?: number | undefined;
      readonly grantId?: string | undefined;
      readonly crop?:
        | {
            readonly x: number;
            readonly y: number;
            readonly width: number;
            readonly height: number;
          }
        | undefined;
      readonly reason?: string | undefined;
    },
  ) => Effect.Effect<
    {
      readonly grantId?: string;
      readonly frameId?: string;
      readonly windowId?: number;
      readonly mimeType: string;
      readonly base64: string;
      readonly width: number;
      readonly height: number;
      readonly logicalWidth: number;
      readonly logicalHeight: number;
      readonly scale: number;
    },
    ComputerControlError
  >;
  readonly runComputerAction: (
    caller: McpInvocationScope,
    action: "click" | "type" | "press" | "drag" | "scroll" | "app",
    input: {
      readonly bundleId: string;
      readonly params: Record<string, unknown>;
      readonly reason?: string | undefined;
    },
  ) => Effect.Effect<Record<string, unknown>, ComputerControlError>;

  readonly connectChromeTab: (
    caller: McpInvocationScope,
    input: {
      readonly browserId?: ChromeBrowserId | undefined;
      readonly reason?: string | undefined;
    },
  ) => Effect.Effect<
    {
      readonly grantId: string;
      readonly browserId: ChromeBrowserId;
      readonly targetId: string;
      readonly origin: string;
      readonly title: string;
      readonly sanitizedUrl: string;
    },
    ComputerControlError
  >;
  readonly openChromeTab: (
    caller: McpInvocationScope,
    input: {
      readonly url: string;
      readonly browserId?: ChromeBrowserId | undefined;
      readonly reason?: string | undefined;
    },
  ) => Effect.Effect<
    {
      readonly grantId: string;
      readonly browserId: ChromeBrowserId;
      readonly targetId: string;
      readonly origin: string;
      readonly title: string;
      readonly sanitizedUrl: string;
      readonly documentGeneration?: number | undefined;
    },
    ComputerControlError
  >;
  readonly invokeChromeOp: (
    caller: McpInvocationScope,
    grantId: string,
    op: Record<string, unknown>,
  ) => Effect.Effect<Record<string, unknown>, ComputerControlError>;
}

export class ComputerControlService extends Context.Service<
  ComputerControlService,
  ComputerControlServiceShape
>()("@threadlines/server/computerUse/ComputerControlService") {}

function asPermissionStatus(raw: unknown): ComputerPermissionStatus {
  if (
    raw === "ready" ||
    raw === "not_granted" ||
    raw === "relaunch_required" ||
    raw === "restricted" ||
    raw === "unavailable"
  ) {
    return raw;
  }
  return "unavailable";
}

function asBrowserProbeEntries(raw: unknown): ChromeBrowserProbeEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: ChromeBrowserProbeEntry[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const id = rec.id;
    const label = rec.label;
    const status = rec.status;
    if (
      (id === "chrome" ||
        id === "chrome-beta" ||
        id === "chrome-canary" ||
        id === "brave" ||
        id === "edge" ||
        id === "custom") &&
      typeof label === "string" &&
      label.trim().length > 0 &&
      (status === "ready" ||
        status === "permission_denied" ||
        status === "toggle_off" ||
        status === "invalid_port_file" ||
        status === "not_installed")
    ) {
      entries.push({
        id,
        label: label.trim(),
        status,
        ...(typeof rec.port === "number" && Number.isInteger(rec.port) ? { port: rec.port } : {}),
        ...(typeof rec.detail === "string" ? { detail: rec.detail } : {}),
      });
    }
  }
  return entries;
}

function asConnectedChromeBrowsers(raw: unknown): ConnectedChromeBrowser[] {
  if (!Array.isArray(raw)) return [];
  const entries: ConnectedChromeBrowser[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const id = rec.id;
    const label = rec.label;
    if (
      (id === "chrome" ||
        id === "chrome-beta" ||
        id === "chrome-canary" ||
        id === "brave" ||
        id === "edge" ||
        id === "custom") &&
      typeof label === "string" &&
      label.trim().length > 0
    ) {
      entries.push({ id, label: label.trim() });
    }
  }
  return entries;
}

function asDesktopChromeRedirect(
  raw: unknown,
  localServerPort?: number,
): DesktopChromeRedirectPayload | null {
  if (typeof raw !== "object" || raw === null) return null;
  const rec = raw as Record<string, unknown>;
  const browserId = rec.browserId;
  if (
    browserId !== "chrome" &&
    browserId !== "chrome-beta" &&
    browserId !== "chrome-canary" &&
    browserId !== "brave" &&
    browserId !== "edge" &&
    browserId !== "custom"
  ) {
    return null;
  }
  if (
    typeof rec.browserLabel !== "string" ||
    rec.browserLabel.trim().length === 0 ||
    typeof rec.targetId !== "string" ||
    rec.targetId.trim().length === 0 ||
    typeof rec.fromOrigin !== "string" ||
    rec.fromOrigin.trim().length === 0 ||
    typeof rec.toOrigin !== "string" ||
    rec.toOrigin.trim().length === 0 ||
    typeof rec.toDisplayUrl !== "string" ||
    rec.toDisplayUrl.trim().length === 0
  ) {
    return null;
  }
  const validatedTo = validateChromeUrlOnServer(rec.toOrigin, localServerPort);
  if (!validatedTo.ok) return null;
  return {
    browserId,
    browserLabel: rec.browserLabel.trim(),
    targetId: rec.targetId.trim(),
    fromOrigin: rec.fromOrigin.trim(),
    toOrigin: validatedTo.origin,
    toDisplayUrl: rec.toDisplayUrl.trim(),
    ...(rec.occurredBeforeOp === true ? { occurredBeforeOp: true } : {}),
  };
}

function asEligibleChromeTabs(raw: unknown): EligibleChromeTabSummary[] {
  if (!Array.isArray(raw)) return [];
  const tabs: EligibleChromeTabSummary[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const browserId = rec.browserId;
    if (
      (browserId === "chrome" ||
        browserId === "chrome-beta" ||
        browserId === "chrome-canary" ||
        browserId === "brave" ||
        browserId === "edge" ||
        browserId === "custom") &&
      typeof rec.browserLabel === "string" &&
      typeof rec.targetId === "string" &&
      typeof rec.title === "string" &&
      typeof rec.origin === "string" &&
      typeof rec.sanitizedUrl === "string"
    ) {
      tabs.push({
        browserId,
        browserLabel: rec.browserLabel,
        targetId: rec.targetId,
        title: rec.title,
        origin: rec.origin,
        sanitizedUrl: rec.sanitizedUrl,
      });
    }
  }
  return tabs;
}

function friendlyAppName(bundleId: string): string {
  const parts = bundleId.split(".").filter((p) => p.length > 0);
  const last = parts.at(-1) ?? bundleId;
  return last.length > 0 ? last[0]!.toUpperCase() + last.slice(1) : bundleId;
}

function formatSafeKeyLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim();
  if (cleaned.length === 0 || cleaned.length > 32) return undefined;
  if (
    SAFE_NAMED_KEYS.has(cleaned.toLowerCase()) ||
    SAFE_FUNCTION_KEY_PATTERN.test(cleaned) ||
    SAFE_SHORTCUT_PATTERN.test(cleaned)
  ) {
    return cleaned;
  }
  return undefined;
}

function recordGrantActivity(
  grant: TrackedGrant,
  mode: ComputerControlMode,
  action: string,
): number {
  grant.lastActionSeq += 1;
  grant.lastMode = mode;
  grant.lastAction = action;
  return grant.lastActionSeq;
}

function describeComputerAction(
  action: "click" | "type" | "press" | "drag" | "scroll" | "app",
  params: Record<string, unknown>,
): { readonly mode: ComputerControlMode; readonly label: string } {
  const hasRef = typeof params.ref === "string" && params.ref.trim().length > 0;
  switch (action) {
    case "click": {
      const mode: ComputerControlMode =
        hasRef && params.doubleClick !== true ? "background" : "foreground";
      return {
        mode,
        label: params.doubleClick === true ? "Double-clicking" : "Clicking",
      };
    }
    case "type": {
      const mode: ComputerControlMode = hasRef ? "background" : "foreground";
      return { mode, label: "Typing text" };
    }
    case "press": {
      const key = formatSafeKeyLabel(params.key);
      return {
        mode: "foreground",
        label: key ? `Pressing ${key}` : "Pressing key",
      };
    }
    case "drag":
      return { mode: "foreground", label: "Dragging in window" };
    case "scroll":
      return { mode: "foreground", label: "Scrolling window" };
    case "app": {
      const sub = typeof params.action === "string" ? params.action : "";
      if (sub === "launch") return { mode: "foreground", label: "Launching app" };
      if (sub === "focus") return { mode: "foreground", label: "Focusing window" };
      if (sub === "move") return { mode: "background", label: "Moving window" };
      if (sub === "resize") return { mode: "background", label: "Resizing window" };
      if (sub === "menu") return { mode: "background", label: "Choosing menu item" };
      return { mode: "background", label: "Updating app window" };
    }
  }
}

function describeChromeOp(op: Record<string, unknown>): string | undefined {
  const opName = typeof op.op === "string" ? op.op : "";
  switch (opName) {
    case "snapshot":
      return "Reading page";
    case "screenshot":
      return "Capturing tab screenshot";
    case "click":
      return op.doubleClick === true ? "Double-clicking on page" : "Clicking on page";
    case "type":
      return "Typing on page";
    case "press": {
      const key = formatSafeKeyLabel(op.key);
      return key ? `Pressing ${key}` : "Pressing key";
    }
    case "scroll":
      return "Scrolling page";
    case "select":
      return "Selecting option";
    case "navigate":
      return "Navigating page";
    default:
      return undefined;
  }
}

function sameDesktopCaller(a: DesktopCallerPayload, b: DesktopCallerPayload): boolean {
  return (
    a.desktopLaunchId === b.desktopLaunchId &&
    a.sessionKey === b.sessionKey &&
    a.sessionGeneration === b.sessionGeneration &&
    a.threadId === b.threadId &&
    a.participantId === b.participantId &&
    a.agentId === b.agentId
  );
}

export interface MakeComputerControlServiceOptions {
  readonly platform?: NodeJS.Platform;
  readonly sessionRegistry?: McpSessionRegistryShape | undefined;
  readonly approvalTimeout?: Duration.Input | undefined;
  readonly heartbeatInterval?: Duration.Input | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

export const makeComputerControlService = (
  options: MakeComputerControlServiceOptions = {},
): Effect.Effect<
  ComputerControlServiceShape,
  never,
  ServerConfig | ServerSettingsService | Scope.Scope
> =>
  Effect.gen(function* () {
    const supportsNativeApps = (options.platform ?? process.platform) === "darwin";
    const requireNativeApps = supportsNativeApps
      ? Effect.void
      : Effect.fail(
          new ComputerControlError({
            code: "UNSUPPORTED_PLATFORM",
            detail: "Native app control is available only on macOS.",
            retryable: false,
          }),
        );
    const config = yield* ServerConfig;
    const settingsService = yield* ServerSettingsService;
    const registry = options.sessionRegistry ?? mcpSessionRegistry;
    const fetchFn = options.fetchImpl ?? globalThis.fetch;
    const approvalTimeout = options.approvalTimeout ?? APPROVAL_TIMEOUT;
    const heartbeatInterval = options.heartbeatInterval ?? LEASE_HEARTBEAT_INTERVAL;

    const bridgeUrl = parseLoopbackBridgeUrl(config.desktopControlUrl);
    const bridgeToken =
      typeof config.desktopControlToken === "string" && config.desktopControlToken.trim().length > 0
        ? config.desktopControlToken.trim()
        : null;
    const desktopLaunchId = config.desktopLaunchId ?? "desktop-local";
    const browserDisabledDetail =
      "Real Chrome control is turned off. Ask the user to turn on Control real Chrome in Settings -> Computer & Chrome.";
    const bridgeAvailable = bridgeUrl !== null && bridgeToken !== null;
    const isWindows = (options.platform ?? process.platform) === "win32";
    const blockIds = new Map<string, string>();
    const blockId = (id: string) => blockIds.get(id) ?? id;
    if (options.platform === undefined) {
      if (isWindows) {
        yield* Effect.addFinalizer(() => Effect.sync(() => setProviderWindowsTools(undefined)));
      } else {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => setProviderUnixComputerTools(undefined)),
        );
      }
    }
    const inspectionAvailable = windowsInspectionAvailable(
      config,
      options.platform ?? process.platform,
    );
    const interactionAvailable = windowsInteractionAvailable(
      config,
      options.platform ?? process.platform,
    );
    const launchAvailable = windowsLaunchAvailable(config, options.platform ?? process.platform);
    const foregroundAvailable = windowsForegroundAvailable(
      config,
      options.platform ?? process.platform,
    );
    let enabled: WindowsTools | undefined = isWindows
      ? { browser: false, inspection: false, interaction: false, foreground: false, launch: false }
      : undefined;
    let unixEnabled: UnixComputerTools | undefined = isWindows
      ? undefined
      : { browser: false, nativeApps: false };
    const inspectionError = (detail: string, code = "TARGET_MISMATCH") =>
      new ComputerControlError({
        code,
        detail: detail + " Do not retry through another tool.",
        retryable: false,
      });
    const inspectionSettings = settingsService.getSettings.pipe(
      Effect.mapError(() =>
        inspectionError("Cannot read inspection settings.", "SETTINGS_UNAVAILABLE"),
      ),
    );

    let foregroundBatches = 0;
    const savedWindowsApp = (settings: ServerSettings, bundleId: string, publisher: string) =>
      stableWindowsAppId(bundleId) && publisher?.trim()
        ? settings.windowsAllowedApps.find(
            (app) => app.bundleId === bundleId && app.publisher === publisher,
          )
        : undefined;
    function windowAccess(
      settings: ServerSettings,
      limit: WindowsWindowAccess = "foreground",
    ): WindowsWindowAccess {
      if (!interactionAvailable || !settings.enableWindowsAppInteraction || limit === "snapshot")
        return "snapshot";
      return foregroundAvailable &&
        settings.enableWindowsForegroundControl &&
        limit === "foreground"
        ? "foreground"
        : "interact";
    }
    const grantsById = new Map<string, TrackedGrant>();
    // Window IDs are local to each worker. Serialize registration for overlapping
    // requests without holding up controls on other windows or threads.
    const openingWindows = new Set<string>();
    const pendingApprovals = new Map<string, PendingApprovalEntry>();
    const inFlightChromeConnects = new Map<string, ChromeBrowserId | undefined>();
    const threadsWithOverlay = new Set<string>();
    /**
     * Thread-scoped app approvals (`Allow for this thread`) retained across turns
     * even after the active runtime grant is ended at turn completion. Cleared on
     * explicit Stop, Stop all, toggle-off, blocklist add, or session revocation.
     */
    const threadApprovedApps = new Map<string, Set<string>>();
    /**
     * Bounded memory of recently turn-ended app grants so a Stop click that races
     * with turn completion (while the composer row is still visible) still revokes
     * the thread-level approval.
     */
    const recentEndedAppGrants = new Map<
      string,
      { readonly caller: DesktopCallerPayload; readonly bundleId: string }
    >();
    /**
     * Bounded caller-scoped alias map so after a same-tab redirect follow mints a fresh
     * desktop grantId, an agent that keeps passing the prior grantId seamlessly targets
     * the live grant until it is released, stopped, disconnected, or the session ends.
     */
    const redirectAliasByGrantId = new Map<
      string,
      { readonly targetGrantId: string; readonly caller: DesktopCallerPayload }
    >();
    /**
     * Bounded 60s memory of chrome_tab grants cleared by heartbeat renewal so an agent's
     * next call after a link-click cross-origin navigation can still retrieve desktop's
     * one-shot redirect breadcrumb even if heartbeat ran in between.
     */
    const recentlyEndedChromeGrants = new Map<
      string,
      {
        readonly caller: DesktopCallerPayload;
        readonly allowOnce: boolean;
        readonly allowOnceClaimed: boolean;
        readonly bundleId?: string | undefined;
        readonly chromeBrowserId?: ChromeBrowserId | undefined;
        readonly endedAtMs: number;
      }
    >();
    /** Deduplicates concurrent auto-registrations for the same caller + app bundleId. */
    const inFlightAppGrantRegistrations = new Map<
      string,
      Deferred.Deferred<TrackedGrant, ComputerControlError>
    >();
    let stopAllEpoch = 0;

    const isUnexpiredRecentlyEnded = (grantId: string, nowMs: number = Date.now()): boolean => {
      const ended = recentlyEndedChromeGrants.get(grantId);
      if (ended === undefined) return false;
      if (nowMs - ended.endedAtMs <= 60_000) return true;
      recentlyEndedChromeGrants.delete(grantId);
      return false;
    };

    const resolveGrantIdForCaller = (grantId: string, caller: DesktopCallerPayload): string => {
      if (grantsById.has(grantId)) return grantId;
      const alias = redirectAliasByGrantId.get(grantId);
      if (
        alias !== undefined &&
        sameDesktopCaller(alias.caller, caller) &&
        (grantsById.has(alias.targetGrantId) || isUnexpiredRecentlyEnded(alias.targetGrantId))
      ) {
        return alias.targetGrantId;
      }
      return grantId;
    };

    const recordRedirectAlias = (
      oldGrantId: string,
      newGrantId: string,
      caller: DesktopCallerPayload,
    ): void => {
      if (oldGrantId === newGrantId) return;
      for (const [key, entry] of Array.from(redirectAliasByGrantId.entries())) {
        if (entry.targetGrantId === oldGrantId && sameDesktopCaller(entry.caller, caller)) {
          redirectAliasByGrantId.set(key, { targetGrantId: newGrantId, caller });
        }
      }
      redirectAliasByGrantId.set(oldGrantId, { targetGrantId: newGrantId, caller });
      if (redirectAliasByGrantId.size > 128) {
        const nowMs = Date.now();
        // First prune aliases pointing at grants that are neither active nor recently ended.
        for (const [key, entry] of Array.from(redirectAliasByGrantId.entries())) {
          if (
            !grantsById.has(entry.targetGrantId) &&
            !isUnexpiredRecentlyEnded(entry.targetGrantId, nowMs)
          ) {
            redirectAliasByGrantId.delete(key);
          }
        }
      }
      if (redirectAliasByGrantId.size > 128) {
        // Next prefer evicting aliases for inactive (recently-ended) grants before any active grant.
        for (const [key, entry] of Array.from(redirectAliasByGrantId.entries())) {
          if (!grantsById.has(entry.targetGrantId)) {
            redirectAliasByGrantId.delete(key);
            if (redirectAliasByGrantId.size <= 128) break;
          }
        }
      }
      if (redirectAliasByGrantId.size > 128) {
        const oldest = redirectAliasByGrantId.keys().next().value;
        if (oldest !== undefined) redirectAliasByGrantId.delete(oldest);
      }
    };

    const clearRedirectAliasesForGrant = (grantId: string): void => {
      redirectAliasByGrantId.delete(grantId);
      recentlyEndedChromeGrants.delete(grantId);
      for (const [key, entry] of Array.from(redirectAliasByGrantId.entries())) {
        if (entry.targetGrantId === grantId) {
          redirectAliasByGrantId.delete(key);
        }
      }
    };

    const rememberHeartbeatEndedChromeGrant = (grant: TrackedGrant): void => {
      if (grant.kind !== "chrome_tab") return;
      recentlyEndedChromeGrants.set(grant.grantId, {
        caller: grant.caller,
        allowOnce: grant.allowOnce,
        allowOnceClaimed: grant.allowOnceClaimed,
        bundleId: grant.bundleId,
        chromeBrowserId: grant.chromeBrowserId,
        endedAtMs: Date.now(),
      });
      if (recentlyEndedChromeGrants.size > 64) {
        const oldest = recentlyEndedChromeGrants.keys().next().value;
        if (oldest !== undefined) recentlyEndedChromeGrants.delete(oldest);
      }
    };

    const threadApprovalCallerKey = (caller: DesktopCallerPayload): string =>
      `${caller.sessionKey}:${caller.sessionGeneration}:${caller.threadId}:${caller.participantId ?? ""}:${caller.agentId}`;

    // The desktop owns the receipt. A Stop between turns invalidates it even
    // when there is no live grant for the heartbeat to renew.
    type WindowsThreadApproval = {
      automatic?: never;
      caller: DesktopCallerPayload;
      bundleId: string;
      token: string;
      publisher: string;
      signed: boolean;
      access: WindowsWindowAccess;
      localApproved: boolean;
      pid: number;
      windowId: number;
    };
    // Saved app aliases locate a window. Only a current Settings entry can authorize it.
    type SavedWindowAlias = Pick<
      WindowsThreadApproval,
      "caller" | "bundleId" | "publisher" | "access"
    > & { token?: undefined; automatic?: boolean };
    const threadApprovedWindowsApps = new Map<string, WindowsThreadApproval>();
    const recentEndedWindowsGrants = new Map<
      string,
      { approval: WindowsThreadApproval | SavedWindowAlias; pid: number; windowId: number }
    >();
    const approvalKeyForWindows = (caller: DesktopCallerPayload, id: string) =>
      JSON.stringify([threadApprovalCallerKey(caller), id]);
    const approvalForWindows = (caller: DesktopCallerPayload, id: string) => {
      const a = threadApprovedWindowsApps.get(approvalKeyForWindows(caller, id));
      return a && sameDesktopCaller(a.caller, caller) ? a : undefined;
    };
    const forgetWindows = (matches: (a: WindowsThreadApproval | SavedWindowAlias) => boolean) => {
      for (const [key, a] of threadApprovedWindowsApps)
        if (matches(a)) threadApprovedWindowsApps.delete(key);
      for (const [id, ended] of recentEndedWindowsGrants)
        if (matches(ended.approval)) recentEndedWindowsGrants.delete(id);
    };
    const recordWindowsApproval = (g: TrackedGrant, publisher: string, localApproved: boolean) => {
      const w = g.inspection;
      if (!g.bundleId || g.allowOnce || !w?.threadToken) return;
      const key = approvalKeyForWindows(g.caller, g.bundleId);
      const prior = threadApprovedWindowsApps.get(key);
      if (prior?.token === w.threadToken) {
        prior.pid = w.pid;
        prior.windowId = w.windowId;
        return;
      }
      if (prior) forgetWindows((a) => a === prior);
      threadApprovedWindowsApps.set(key, {
        caller: g.caller,
        bundleId: g.bundleId,
        token: w.threadToken,
        publisher,
        localApproved,
        access: w.operation,
        pid: w.pid,
        windowId: w.windowId,
        signed:
          stableWindowsAppId(g.bundleId) &&
          !!publisher.trim() &&
          blockId(g.bundleId) === g.bundleId,
      });
    };
    const endWindowsGrant = (g: TrackedGrant) => {
      const w = g.inspection;
      if (!w || !g.bundleId || g.allowOnce) return;
      const approval: WindowsThreadApproval | SavedWindowAlias | undefined =
        w.savedPublisher || g.automatic
          ? {
              caller: g.caller,
              bundleId: g.bundleId,
              publisher: w.savedPublisher ?? "",
              automatic: g.automatic === true,
              access: w.operation,
            }
          : approvalForWindows(g.caller, g.bundleId);
      if (!approval || approval.token !== w.threadToken) return;
      if (g.status !== "active") {
        forgetWindows((a) => a === approval);
        return;
      }
      recentEndedWindowsGrants.set(g.grantId, { approval, pid: w.pid, windowId: w.windowId });
      if (recentEndedWindowsGrants.size > 64)
        recentEndedWindowsGrants.delete(recentEndedWindowsGrants.keys().next().value!);
    };
    type RegisteredWindow = {
      grantId: string;
      expiresAtMs?: number;
      threadToken?: string;
      exitedGrantIds?: string[];
    };
    const pruneExitedWindows = (reg: RegisteredWindow) => {
      for (const id of reg.exitedGrantIds ?? []) {
        const g = grantsById.get(id);
        if (g?.inspection) {
          grantsById.delete(id);
          endWindowsGrant(g);
        }
      }
    };

    const hasOtherPendingChromeApproval = (
      excludeRequestId: string,
      browserId?: ChromeBrowserId,
    ): boolean => {
      for (const [reqId, other] of pendingApprovals) {
        if (
          reqId === excludeRequestId ||
          other.cancelled ||
          (other.request.kind !== "chrome_tab" &&
            other.request.kind !== "chrome_open_tab" &&
            other.request.kind !== "chrome_redirect")
        ) {
          continue;
        }
        if (
          browserId === undefined ||
          other.requestedBrowserId === undefined ||
          other.requestedBrowserId === browserId ||
          (other.request.kind === "chrome_tab" &&
            other.request.tabs.some((tab) => tab.browserId === browserId)) ||
          ((other.request.kind === "chrome_open_tab" || other.request.kind === "chrome_redirect") &&
            other.request.browserId === browserId)
        ) {
          return true;
        }
      }
      for (const [reqId, requested] of inFlightChromeConnects) {
        if (reqId === excludeRequestId) continue;
        if (browserId === undefined || requested === undefined || requested === browserId) {
          return true;
        }
      }
      return false;
    };

    const dropThreadApproval = (caller: DesktopCallerPayload, bundleId: string): void => {
      const key = threadApprovalCallerKey(caller);
      const set = threadApprovedApps.get(key);
      if (set !== undefined) {
        set.delete(bundleId);
        if (set.size === 0) {
          threadApprovedApps.delete(key);
        }
      }
    };

    const dropThreadApprovalForGrant = (grant: TrackedGrant | undefined): void => {
      if (grant === undefined || grant.kind !== "app" || grant.bundleId === undefined) return;
      if (grant.inspection) {
        recentEndedWindowsGrants.delete(grant.grantId);
        if (grant.inspection.threadToken)
          forgetWindows((a) => a.token === grant.inspection?.threadToken);
        return;
      }
      dropThreadApproval(grant.caller, grant.bundleId);
    };

    const rememberEndedAppGrant = (grant: TrackedGrant): void => {
      if (grant.kind !== "app" || grant.bundleId === undefined) return;
      recentEndedAppGrants.set(grant.grantId, {
        caller: grant.caller,
        bundleId: grant.bundleId,
      });
      if (recentEndedAppGrants.size > 64) {
        const oldest = recentEndedAppGrants.keys().next().value;
        if (oldest !== undefined) recentEndedAppGrants.delete(oldest);
      }
    };
    const probeCache: ProbeCache = {
      accessibility: bridgeAvailable && supportsNativeApps ? "not_granted" : "unavailable",
      screenRecording: bridgeAvailable && supportsNativeApps ? "not_granted" : "unavailable",
      helperDetail: bridgeAvailable
        ? undefined
        : "Computer and Chrome control require the Threadlines desktop app on this computer.",
      chromeBrowsers: [],
      connectedChromeBrowsers: [],
    };

    const statusPubSub = yield* PubSub.unbounded<ComputerControlStatus>();

    const toDesktopCaller = (scope: McpInvocationScope): DesktopCallerPayload => ({
      desktopLaunchId,
      sessionKey: String(scope.sessionKey),
      sessionGeneration: scope.generation,
      threadId: String(scope.threadId),
      participantId: scope.participantId === null ? null : String(scope.participantId),
      agentId: scope.agentId,
    });

    const agentLabelFor = (scope: McpInvocationScope): string =>
      scope.participantId !== null ? `Agent ${String(scope.participantId).slice(0, 8)}` : "Agent";

    const buildStatus = Effect.gen(function* () {
      const settings = yield* settingsService.getSettings.pipe(
        Effect.orElseSucceed(() => ({
          enableComputerUse: false,
          enableChromeControl: false,
        })),
      );
      const activeGrants: ComputerActiveGrantSummary[] = [...grantsById.values()].map((g) => ({
        grantId: g.grantId,
        kind: g.kind,
        ...(g.inspection ? { inspection: g.inspection.operation } : {}),
        threadId: g.caller.threadId as ThreadId,
        participantId: g.caller.participantId as ThreadParticipantId | null,
        agentLabel: g.agentLabel,
        targetLabel: g.targetLabel,
        ...(g.bundleId !== undefined ? { bundleId: g.bundleId } : {}),
        ...(g.chromeBrowserLabel !== undefined ? { chromeBrowserLabel: g.chromeBrowserLabel } : {}),
        ...(g.chromeTargetId !== undefined ? { chromeTargetId: g.chromeTargetId } : {}),
        ...(g.approvedOrigin !== undefined ? { approvedOrigin: g.approvedOrigin } : {}),
        status: g.status,
        ...(g.lastMode !== undefined ? { lastMode: g.lastMode } : {}),
        ...(g.lastAction !== undefined ? { lastAction: g.lastAction } : {}),
        expiresAtMs: g.expiresAtMs,
      }));
      return {
        desktopBridgeAvailable: bridgeAvailable,
        ...(inspectionAvailable
          ? {
              enableWindowsAppInspection: enabled?.inspection === true,
              ...(interactionAvailable
                ? {
                    enableWindowsAppInteraction: enabled?.interaction === true,
                    windowsInteractionReady: probeCache.windowsInteractionReady ?? true,
                    ...(foregroundAvailable
                      ? {
                          enableWindowsForegroundControl: enabled?.foreground === true,
                          windowsForegroundReady: probeCache.windowsForegroundReady ?? true,
                        }
                      : {}),
                  }
                : {}),
              ...(launchAvailable
                ? {
                    enableWindowsAppLaunch: enabled?.launch === true,
                    windowsLaunchReady: probeCache.windowsLaunchReady ?? true,
                  }
                : {}),
              windowsHelperReady: probeCache.windowsHelperReady ?? true,
            }
          : {}),
        enableComputerUse: supportsNativeApps && settings.enableComputerUse,
        enableChromeControl: settings.enableChromeControl,
        accessibility: probeCache.accessibility,
        screenRecording: probeCache.screenRecording,
        ...(probeCache.helperDetail !== undefined ? { helperDetail: probeCache.helperDetail } : {}),
        chromeBrowsers: [...probeCache.chromeBrowsers],
        connectedChromeBrowsers: [...probeCache.connectedChromeBrowsers],
        activeGrants,
        pendingApprovals: [...pendingApprovals.values()]
          .filter((p) =>
            p.automatic
              ? (p.request.kind === "chrome_tab" || p.request.kind === "chrome_open_tab") &&
                p.request.phase === "connecting"
              : !(p.resolving && p.request.kind === "app" && p.request.launch),
          )
          .map((entry) => entry.request),
      } satisfies ComputerControlStatus;
    });

    const publishStatus = buildStatus.pipe(
      Effect.flatMap((status) => PubSub.publish(statusPubSub, status)),
      Effect.asVoid,
      Effect.ignore,
    );

    const postBridgeDetailed = <T = Record<string, unknown>>(
      route: string,
      body: Record<string, unknown> = {},
      signal?: AbortSignal | undefined,
    ): Effect.Effect<
      | { readonly ok: true; readonly value: T }
      | {
          readonly ok: false;
          readonly error: ComputerControlError;
          readonly redirect?: DesktopChromeRedirectPayload | undefined;
        }
    > =>
      Effect.gen(function* () {
        if (!bridgeAvailable || bridgeUrl === null || bridgeToken === null) {
          return {
            ok: false as const,
            error: new ComputerControlError({
              code: "DESKTOP_BRIDGE_UNAVAILABLE",
              detail:
                "Native computer use and real Chrome control are only available when running inside the Threadlines desktop app on this computer.",
              retryable: false,
            }),
          };
        }
        const fetchOutcome = yield* Effect.tryPromise({
          try: async () => {
            const res = await fetchFn(`${bridgeUrl}${route}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${bridgeToken}`,
              },
              body: JSON.stringify(body),
              ...(signal !== undefined ? { signal } : {}),
            });
            const json = (await res.json()) as DesktopBridgeResponse<T>;
            return json;
          },
          catch: (err) =>
            signal?.aborted
              ? new ComputerControlError({
                  code: "CONNECT_CANCELLED",
                  detail: "Request was cancelled.",
                  retryable: false,
                })
              : new ComputerControlError({
                  code: "DESKTOP_BRIDGE_UNREACHABLE",
                  detail: `Could not reach the local Threadlines desktop control bridge: ${err instanceof Error ? err.message : String(err)}`,
                  retryable: true,
                }),
        }).pipe(Effect.result);

        if (fetchOutcome._tag === "Failure") {
          return { ok: false as const, error: fetchOutcome.failure };
        }
        const response = fetchOutcome.success;
        if (!response.ok) {
          const redirect = asDesktopChromeRedirect(response.error.redirect, config.port);
          return {
            ok: false as const,
            error: new ComputerControlError({
              code: response.error.code,
              detail: response.error.message,
              ...(response.error.retryable !== undefined
                ? { retryable: response.error.retryable }
                : {}),
              ...(response.error.inspectBeforeRetry !== undefined
                ? { inspectBeforeRetry: response.error.inspectBeforeRetry }
                : {}),
            }),
            ...(redirect !== null ? { redirect } : {}),
          };
        }
        return { ok: true as const, value: response.result };
      });

    const postBridge = <T = Record<string, unknown>>(
      route: string,
      body: Record<string, unknown> = {},
      signal?: AbortSignal | undefined,
    ): Effect.Effect<T, ComputerControlError> =>
      postBridgeDetailed<T>(route, body, signal).pipe(
        Effect.flatMap((res) => (res.ok ? Effect.succeed(res.value) : Effect.fail(res.error))),
      );

    const resolveUnixTools = (): Effect.Effect<UnixComputerTools | undefined> =>
      isWindows
        ? Effect.succeed(undefined)
        : settingsService.getSettings.pipe(
            Effect.map((settings) => {
              unixEnabled = unixComputerTools(settings, options.platform ?? process.platform);
              if (options.platform === undefined) setProviderUnixComputerTools(unixEnabled);
              return unixEnabled;
            }),
            Effect.orElseSucceed(() => unixEnabled),
          );

    const syncFlagsToDesktop = (flags: {
      readonly computerAppApprovalMode?: ServerSettings["computerAppApprovalMode"];
      readonly chromeApprovalMode?: ServerSettings["chromeApprovalMode"];
      readonly enableWindowsAppInspection?: boolean;
      readonly enableWindowsAppInteraction?: boolean;
      readonly enableWindowsAppLaunch?: boolean;
      readonly enableWindowsForegroundControl?: boolean;
      readonly windowsAllowedApps?: ServerSettings["windowsAllowedApps"];
      readonly windowsBlockedApps?: readonly { bundleId: string }[];
      readonly enableComputerUse: boolean;
      readonly enableChromeControl: boolean;
      readonly computerBlockedApps?: ReadonlyArray<string> | undefined;
    }): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (isWindows) {
          const prior = enabled;
          enabled = windowsTools(
            bridgeAvailable ? flags : undefined,
            inspectionAvailable,
            interactionAvailable,
            foregroundAvailable,
            launchAvailable,
          );
          if (
            !enabled.inspection ||
            (prior?.launch && !enabled.launch) ||
            (prior?.interaction && !enabled.interaction) ||
            (prior?.foreground && !enabled.foreground)
          )
            forgetWindows(() => true);
          forgetWindows(
            (a) =>
              (!a.token &&
                (a.automatic
                  ? flags.computerAppApprovalMode !== "always"
                  : !flags.windowsAllowedApps?.some(
                      (saved) =>
                        saved.bundleId === a.bundleId &&
                        saved.publisher === a.publisher &&
                        windowsAccessAllows(saved.access, a.access),
                    ))) ||
              !!flags.windowsBlockedApps?.some(
                (b) => b.bundleId === a.bundleId || b.bundleId === blockId(a.bundleId),
              ),
          );
          if (options.platform === undefined) setProviderWindowsTools(enabled);
        } else {
          unixEnabled = unixComputerTools(flags, options.platform ?? process.platform);
          if (options.platform === undefined) setProviderUnixComputerTools(unixEnabled);
        }
        if (!bridgeAvailable) return;
        const blockedWindows = inspectionAvailable
          ? (flags.windowsBlockedApps?.map((a) => a.bundleId) ?? [])
          : [];
        const blockedSet = new Set((flags.computerBlockedApps ?? []).map(normalizeBundleId));
        yield* postBridge("/v1/settings/sync", {
          computerAppApprovalMode: flags.computerAppApprovalMode ?? "ask",
          chromeApprovalMode: flags.chromeApprovalMode ?? "ask",
          computerBlockedApps: [...blockedSet],
          blockedBrowserIds: ALL_CHROME_BROWSER_IDS.filter((id) =>
            blockedSet.has(browserBundleIdFor(id) ?? ""),
          ),
          ...(inspectionAvailable
            ? {
                enableWindowsAppInspection: enabled?.inspection === true,
                enableWindowsAppInteraction: enabled?.interaction === true,
                enableWindowsForegroundControl: enabled?.foreground === true,
                enableWindowsAppLaunch: enabled?.launch === true,
                windowsBlockedApps: blockedWindows,
              }
            : {}),
          enableComputerUse: supportsNativeApps && flags.enableComputerUse,
          enableChromeControl: flags.enableChromeControl,
        }).pipe(Effect.ignore);
        // Mirror local revocations when toggles flip off or apps are added to the blocklist.
        let changed = false;
        const automaticAllowed = (app: boolean) =>
          (app ? flags.computerAppApprovalMode : flags.chromeApprovalMode) === "always";
        for (const [id, pending] of pendingApprovals) {
          if (!pending.automatic || automaticAllowed(pending.request.kind === "app")) continue;
          pending.cancelled = true;
          pending.abortConnect?.();
          pendingApprovals.delete(id);
          yield* Deferred.succeed(pending.deferred, {
            approved: false,
            code: "USER_STOPPED",
            detail: "Approval settings changed.",
          });
        }
        for (const [id, grant] of grantsById) {
          if (!grant.automatic || automaticAllowed(grant.kind === "app")) continue;
          grantsById.delete(id);
          clearRedirectAliasesForGrant(id);
          changed = true;
          yield* postBridge("/v1/grants/revoke", { grantId: id, reason: "APPROVAL_CHANGED" }).pipe(
            Effect.ignore,
          );
        }
        for (const id of blockedWindows) blockedSet.add(id);
        for (const [id, key] of blockIds) if (blockedSet.has(key)) blockedSet.add(id);
        for (const [id, grant] of grantsById) {
          const w = grant.inspection;
          if (!w) continue;
          if (
            w.savedPublisher &&
            !flags.windowsAllowedApps?.some(
              (app) =>
                app.bundleId === grant.bundleId &&
                app.publisher === w.savedPublisher &&
                windowsAccessAllows(app.access, w.operation),
            )
          ) {
            grantsById.delete(id);
            changed = true;
            yield* postBridge("/v1/grants/revoke", { grantId: id, reason: "APP_REMOVED" }).pipe(
              Effect.ignore,
            );
            continue;
          }
          const reduced = !enabled?.interaction
            ? "snapshot"
            : !enabled.foreground && w.operation === "foreground"
              ? "interact"
              : w.operation;
          if (reduced !== w.operation) {
            w.operation = reduced;
            changed = true;
          }
        }
        for (const [id, pending] of pendingApprovals) {
          if (pending.request.kind !== "app") continue;
          const launch = pending.request.launch;
          if (
            !launch ||
            (enabled?.launch &&
              (!launch.includesForeground || enabled.foreground) &&
              (!launch.includesInteraction || enabled.interaction) &&
              !blockedSet.has(pending.request.bundleId))
          )
            continue;
          pending.cancelled = true;
          pending.abortConnect?.();
          pendingApprovals.delete(id);
          yield* Deferred.succeed(pending.deferred, {
            approved: false,
            code: "USER_STOPPED",
            detail: "Launch access changed.",
          });
          changed = true;
        }
        for (const operation of ["interact", "foreground"] as const) {
          if (operation === "interact" ? enabled?.interaction : enabled?.foreground) continue;
          for (const [id, pending] of pendingApprovals) {
            if (
              pending.request.kind !== "app" ||
              !(operation === "foreground"
                ? pending.request.windows?.includesForeground
                : pending.request.windows?.includesInteraction)
            )
              continue;
            pending.cancelled = true;
            pendingApprovals.delete(id);
            changed = true;
            yield* Deferred.succeed(pending.deferred, {
              approved: false,
              code: "COMPUTER_USE_DISABLED",
              detail: "Window interaction was turned off.",
            });
          }
        }
        if (!enabled?.inspection && (!supportsNativeApps || !flags.enableComputerUse)) {
          threadApprovedApps.clear();
          for (const [id, grant] of grantsById) {
            if (grant.kind === "app") {
              grantsById.delete(id);
              changed = true;
            }
          }
          for (const [reqId, pending] of pendingApprovals) {
            if (pending.request.kind === "app") {
              pending.cancelled = true;
              pendingApprovals.delete(reqId);
              yield* Deferred.succeed(pending.deferred, {
                approved: false,
                code: "COMPUTER_USE_DISABLED",
                detail: isWindows
                  ? "Windows inspection was turned off in Settings."
                  : "Mac app control was turned off in Settings -> Computer & Chrome.",
              }).pipe(Effect.ignore);
              changed = true;
            }
          }
        }
        if (!flags.enableChromeControl) {
          if (probeCache.connectedChromeBrowsers.length > 0) {
            probeCache.connectedChromeBrowsers = [];
            changed = true;
          }
          redirectAliasByGrantId.clear();
          recentlyEndedChromeGrants.clear();
          for (const [key, set] of Array.from(threadApprovedApps.entries())) {
            for (const b of Array.from(set)) {
              if (isBrowserBundle(b)) set.delete(b);
            }
            if (set.size === 0) threadApprovedApps.delete(key);
          }
          for (const [id, grant] of grantsById) {
            if (
              grant.kind === "chrome_tab" ||
              (grant.bundleId !== undefined && isBrowserBundle(grant.bundleId))
            ) {
              grantsById.delete(id);
              clearRedirectAliasesForGrant(id);
              changed = true;
            }
          }
          recentlyEndedChromeGrants.clear();
          redirectAliasByGrantId.clear();
          for (const [reqId, pending] of pendingApprovals) {
            if (
              pending.request.kind === "chrome_tab" ||
              pending.request.kind === "chrome_open_tab" ||
              pending.request.kind === "chrome_redirect" ||
              (pending.request.kind === "app" && pending.request.isBrowser)
            ) {
              const reason = {
                code: "CHROME_CONTROL_DISABLED",
                detail: "Real Chrome control was turned off in Settings -> Computer & Chrome.",
              };
              pending.cancelled = true;
              pending.cancelReason = reason;
              pending.abortConnect?.();
              pendingApprovals.delete(reqId);
              yield* Deferred.succeed(pending.deferred, {
                approved: false,
                ...reason,
              }).pipe(Effect.ignore);
              changed = true;
            }
          }
        }
        if (blockedSet.size > 0) {
          for (const connected of Array.from(probeCache.connectedChromeBrowsers)) {
            const browserBundle = browserBundleIdFor(connected.id);
            if (browserBundle !== undefined && blockedSet.has(browserBundle)) {
              const disRes = yield* postBridge<{ readonly connectedBrowsers?: unknown }>(
                "/v1/chrome/disconnect",
                { browserId: connected.id, reason: "TARGET_BLOCKED" },
              ).pipe(Effect.result);
              probeCache.connectedChromeBrowsers =
                disRes._tag === "Success" && Array.isArray(disRes.success.connectedBrowsers)
                  ? asConnectedChromeBrowsers(disRes.success.connectedBrowsers)
                  : probeCache.connectedChromeBrowsers.filter((b) => b.id !== connected.id);
              changed = true;
            }
          }
          for (const [key, set] of Array.from(threadApprovedApps.entries())) {
            for (const b of blockedSet) {
              set.delete(b);
            }
            if (set.size === 0) threadApprovedApps.delete(key);
          }
          for (const [id, grant] of Array.from(grantsById.entries())) {
            if (grant.bundleId !== undefined && blockedSet.has(grant.bundleId)) {
              grantsById.delete(id);
              clearRedirectAliasesForGrant(id);
              changed = true;
              yield* postBridge("/v1/grants/revoke", {
                grantId: id,
                reason: "TARGET_BLOCKED",
              }).pipe(Effect.ignore);
            }
          }
          for (const [id, ended] of Array.from(recentlyEndedChromeGrants.entries())) {
            if (ended.bundleId !== undefined && blockedSet.has(ended.bundleId)) {
              recentlyEndedChromeGrants.delete(id);
            }
          }
          for (const [reqId, pending] of Array.from(pendingApprovals.entries())) {
            if (pending.request.kind === "app" && blockedSet.has(pending.request.bundleId)) {
              const reason = {
                code: "TARGET_BLOCKED",
                detail: pending.request.windows
                  ? "The user blocked this app."
                  : `Application '${pending.request.bundleId}' was added to blocked apps in Settings -> Computer & Chrome.`,
              };
              pending.cancelled = true;
              pending.cancelReason = reason;
              pendingApprovals.delete(reqId);
              yield* Deferred.succeed(pending.deferred, {
                approved: false,
                ...reason,
              }).pipe(Effect.ignore);
              changed = true;
              continue;
            }
            if (
              pending.request.kind === "chrome_open_tab" ||
              pending.request.kind === "chrome_redirect"
            ) {
              const browserBundle = browserBundleIdFor(pending.request.browserId);
              if (browserBundle !== undefined && blockedSet.has(browserBundle)) {
                const reason = {
                  code: "TARGET_BLOCKED",
                  detail:
                    "Chrome browser was added to blocked apps in Settings -> Computer & Chrome.",
                };
                pending.cancelled = true;
                pending.cancelReason = reason;
                pending.abortConnect?.();
                pendingApprovals.delete(reqId);
                yield* Deferred.succeed(pending.deferred, {
                  approved: false,
                  ...reason,
                }).pipe(Effect.ignore);
                changed = true;
              }
              continue;
            }
            if (pending.request.kind === "chrome_tab") {
              const requestedBundle =
                pending.requestedBrowserId !== undefined
                  ? browserBundleIdFor(pending.requestedBrowserId)
                  : undefined;
              const blockedWhileConnecting =
                pending.request.phase === "connecting" &&
                requestedBundle !== undefined &&
                blockedSet.has(requestedBundle);
              const allTabsBlocked =
                pending.request.tabs.length > 0 &&
                pending.request.tabs.every((tab) => {
                  const browserBundle = browserBundleIdFor(tab.browserId);
                  return browserBundle !== undefined && blockedSet.has(browserBundle);
                });
              if (blockedWhileConnecting || allTabsBlocked) {
                const reason = {
                  code: "TARGET_BLOCKED",
                  detail:
                    "Chrome browser was added to blocked apps in Settings -> Computer & Chrome.",
                };
                pending.cancelled = true;
                pending.cancelReason = reason;
                pending.abortConnect?.();
                pendingApprovals.delete(reqId);
                yield* Deferred.succeed(pending.deferred, {
                  approved: false,
                  ...reason,
                }).pipe(Effect.ignore);
                changed = true;
              }
            }
          }
        }
        if (changed) {
          yield* publishStatus;
        }
      });

    const refreshProbes = Effect.gen(function* () {
      if (!bridgeAvailable) return;
      const before = JSON.stringify(probeCache);
      const [probeRes, chromeRes] = yield* Effect.all(
        [
          !supportsNativeApps && !inspectionAvailable
            ? Effect.succeed(null)
            : postBridge<{
                readonly canInspect?: boolean;
                readonly protocolVersion?: number;
                readonly canLaunch?: boolean;
                readonly canForeground?: boolean;
                readonly accessibility?: unknown;
                readonly screenRecording?: unknown;
                readonly detail?: unknown;
              }>("/v1/probe", {}).pipe(Effect.result),
          postBridge<{
            readonly browsers?: unknown;
            readonly connectedBrowsers?: unknown;
          }>("/v1/chrome/probe", {}).pipe(Effect.result),
        ],
        { concurrency: 2 },
      );
      if (inspectionAvailable)
        probeCache.windowsHelperReady =
          probeRes?._tag === "Success" &&
          probeRes.success.canInspect === true &&
          probeRes.success.accessibility === "ready";
      if (launchAvailable)
        probeCache.windowsLaunchReady =
          probeCache.windowsHelperReady === true &&
          probeRes?._tag === "Success" &&
          probeRes.success.canLaunch === true;
      if (interactionAvailable)
        probeCache.windowsInteractionReady =
          probeCache.windowsHelperReady === true &&
          probeRes?._tag === "Success" &&
          (probeRes.success.protocolVersion ?? 0) >= 2;
      if (foregroundAvailable)
        probeCache.windowsForegroundReady =
          probeCache.windowsInteractionReady === true &&
          probeRes?._tag === "Success" &&
          probeRes.success.canForeground === true &&
          (probeRes.success.protocolVersion ?? 0) >= 4;
      if (probeRes?._tag === "Success") {
        probeCache.accessibility = asPermissionStatus(probeRes.success.accessibility);
        probeCache.screenRecording = asPermissionStatus(probeRes.success.screenRecording);
        probeCache.helperDetail =
          typeof probeRes.success.detail === "string" ? probeRes.success.detail : undefined;
      } else if (probeRes !== null) {
        probeCache.helperDetail = probeRes.failure.detail;
      }
      if (chromeRes._tag === "Success") {
        probeCache.chromeBrowsers = asBrowserProbeEntries(chromeRes.success.browsers);
        if (Array.isArray(chromeRes.success.connectedBrowsers)) {
          probeCache.connectedChromeBrowsers = asConnectedChromeBrowsers(
            chromeRes.success.connectedBrowsers,
          );
        }
      }
      if (JSON.stringify(probeCache) !== before) {
        yield* publishStatus;
      }
    });

    const refreshConnectedChromeBrowsers = Effect.gen(function* () {
      if (!bridgeAvailable) return false;
      const before = JSON.stringify(probeCache.connectedChromeBrowsers);
      const chromeRes = yield* postBridge<{ readonly connectedBrowsers?: unknown }>(
        "/v1/chrome/probe",
        {},
      ).pipe(Effect.result);
      if (chromeRes._tag === "Success" && Array.isArray(chromeRes.success.connectedBrowsers)) {
        probeCache.connectedChromeBrowsers = asConnectedChromeBrowsers(
          chromeRes.success.connectedBrowsers,
        );
      }
      return JSON.stringify(probeCache.connectedChromeBrowsers) !== before;
    });

    // Initial settings sync to desktop bridge on service startup.
    const initialSettings = yield* settingsService.getSettings.pipe(
      Effect.orElseSucceed(() => ({
        enableComputerUse: false,
        enableChromeControl: false,
        computerBlockedApps: [] as ReadonlyArray<string>,
      })),
    );
    yield* syncFlagsToDesktop(initialSettings);

    let prevEnableComputerUse = initialSettings.enableComputerUse;
    let prevInspection = enabled?.inspection === true;
    let prevEnableChromeControl = initialSettings.enableChromeControl;
    // Subscribe synchronously before returning so immediate settings updates are never missed.
    const settingsChanges = yield* settingsService.subscribeChanges;
    yield* Stream.runForEach(settingsChanges, (nextSettings) => {
      const turnedOn =
        (inspectionAvailable && !prevInspection && nextSettings.enableWindowsAppInspection) ||
        (!prevEnableComputerUse && nextSettings.enableComputerUse) ||
        (!prevEnableChromeControl && nextSettings.enableChromeControl);
      prevInspection = nextSettings.enableWindowsAppInspection;
      prevEnableComputerUse = nextSettings.enableComputerUse;
      prevEnableChromeControl = nextSettings.enableChromeControl;
      return syncFlagsToDesktop(nextSettings).pipe(
        Effect.andThen(publishStatus),
        Effect.andThen(
          turnedOn
            ? refreshProbes.pipe(Effect.andThen(publishStatus), Effect.ignore, Effect.forkScoped)
            : Effect.void,
        ),
      );
    }).pipe(Effect.ignore, Effect.forkScoped);

    const reconcilePickers = Effect.gen(function* () {
      let changed = false;
      // A desktop Stop or a native worker restart invalidates outstanding pickers.
      // Only reconcile requests that existed before this round trip.
      const waiting = [...pendingApprovals.values()].filter((p) => p.pickerId && !p.resolving);
      const remembered = new Set(threadApprovedWindowsApps.values());
      if (waiting.length || remembered.size) {
        const current = yield* postBridge<{ pickerIds: string[]; threadTokens?: string[] }>(
          "/v1/grants/pending-windows",
          {},
        ).pipe(Effect.result);
        if (current._tag === "Success") {
          const tokens = new Set(current.success.threadTokens);
          forgetWindows((a) => !!a.token && remembered.has(a) && !tokens.has(a.token));
          const active = new Set(current.success.pickerIds);
          for (const entry of waiting) {
            const id = entry.request.requestId;
            if (entry.resolving || active.has(entry.pickerId!) || !pendingApprovals.delete(id))
              continue;
            entry.cancelled = true;
            yield* Deferred.succeed(entry.deferred, {
              approved: false,
              code: "PICKER_EXPIRED",
              detail: "Window inspection stopped.",
            });
            changed = true;
          }
        }
      }
      return changed;
    });

    // Renew active leases every 5s while the owning MCP session is live.
    const heartbeatTick = Effect.gen(function* () {
      if (!bridgeAvailable) return;
      let changed = yield* reconcilePickers;
      for (const grant of Array.from(grantsById.values())) {
        const alive = yield* registry.isLive(
          grant.caller.sessionKey as ThreadId,
          grant.caller.sessionGeneration,
        );
        if (!alive) {
          grantsById.delete(grant.grantId);
          clearRedirectAliasesForGrant(grant.grantId);
          changed = true;
          yield* postBridge("/v1/grants/revoke", {
            grantId: grant.grantId,
            reason: "SESSION_STOPPED",
          }).pipe(Effect.ignore);
          continue;
        }
        const statusBeforeRenew = grant.pausingForTakeover ? undefined : grant.status;
        const renewed = yield* postBridge<{ readonly expiresAtMs?: number; paused?: boolean }>(
          "/v1/grants/renew",
          {
            grantId: grant.grantId,
            caller: grant.caller,
            leaseMs: LEASE_TTL_MS,
          },
        ).pipe(Effect.result);
        if (renewed._tag === "Success") {
          // The local pill can change either state without a server round trip.
          // Ignore an older renewal if a chat control changed it in the meantime.
          const paused = renewed.success.paused;
          if (
            (isWindows || grant.inspection) &&
            typeof paused === "boolean" &&
            !grant.pausingForTakeover &&
            grant.status === statusBeforeRenew &&
            paused !== (grant.status === "paused")
          ) {
            grant.status = paused ? "paused" : "active";
            if (paused && grant.inspection) dropThreadApprovalForGrant(grant);
            changed = true;
          }
          if (typeof renewed.success.expiresAtMs === "number") {
            grant.expiresAtMs = renewed.success.expiresAtMs;
          }
        } else if (renewed.failure.code === "TARGET_EXITED" && grant.inspection) {
          if (grantsById.delete(grant.grantId)) {
            endWindowsGrant(grant);
            changed = true;
          }
        } else if (
          renewed.failure.code === "GRANT_REVOKED" ||
          renewed.failure.code === "GRANT_NOT_FOUND" ||
          renewed.failure.code === "GRANT_MISMATCH"
        ) {
          // Only drop thread approval if this grant was still active locally (not already
          // cleanly ended by `notifyThreadTurnEnded` while renewal was in flight).
          if (grantsById.delete(grant.grantId)) {
            if (grant.kind === "chrome_tab" && renewed.failure.code === "GRANT_REVOKED") {
              rememberHeartbeatEndedChromeGrant(grant);
            } else {
              clearRedirectAliasesForGrant(grant.grantId);
            }
            dropThreadApprovalForGrant(grant);
            changed = true;
          }
        }
      }
      if (probeCache.connectedChromeBrowsers.length > 0) {
        const chromeChanged = yield* refreshConnectedChromeBrowsers;
        if (chromeChanged) changed = true;
      }
      if (changed) {
        yield* publishStatus;
      }
    });

    yield* Effect.repeat(heartbeatTick, Schedule.spaced(heartbeatInterval)).pipe(
      Effect.ignore,
      Effect.forkScoped,
    );

    // Subscribe to McpSessionRegistry revocations so stopped/replaced sessions lose desktop grants immediately.
    const unsubscribeRevoke = registry.onRevoke((sessionKey, generation) => {
      const keyStr = String(sessionKey);
      forgetWindows(
        (a) => a.caller.sessionKey === keyStr && a.caller.sessionGeneration === generation,
      );
      const approvalPrefix = `${keyStr}:${generation}:`;
      for (const key of Array.from(threadApprovedApps.keys())) {
        if (key.startsWith(approvalPrefix)) {
          threadApprovedApps.delete(key);
        }
      }
      for (const [grantId, ended] of Array.from(recentEndedAppGrants.entries())) {
        if (ended.caller.sessionKey === keyStr && ended.caller.sessionGeneration === generation) {
          recentEndedAppGrants.delete(grantId);
        }
      }
      for (const [grantId, ended] of Array.from(recentlyEndedChromeGrants.entries())) {
        if (ended.caller.sessionKey === keyStr && ended.caller.sessionGeneration === generation) {
          recentlyEndedChromeGrants.delete(grantId);
        }
      }
      for (const [grantId, alias] of Array.from(redirectAliasByGrantId.entries())) {
        if (alias.caller.sessionKey === keyStr && alias.caller.sessionGeneration === generation) {
          redirectAliasByGrantId.delete(grantId);
        }
      }
      let hadTracked = false;
      for (const [grantId, grant] of Array.from(grantsById.entries())) {
        if (grant.caller.sessionKey === keyStr && grant.caller.sessionGeneration === generation) {
          grantsById.delete(grantId);
          hadTracked = true;
        }
      }
      for (const [reqId, pending] of Array.from(pendingApprovals.entries())) {
        if (
          pending.caller.sessionKey === keyStr &&
          pending.caller.sessionGeneration === generation
        ) {
          const reason = {
            code: "SESSION_STOPPED",
            detail: "The agent session stopped before approval was answered.",
          };
          pending.cancelled = true;
          pending.cancelReason = reason;
          pending.abortConnect?.();
          pendingApprovals.delete(reqId);
          hadTracked = true;
          Deferred.doneUnsafe(
            pending.deferred,
            Effect.succeed({
              approved: false,
              ...reason,
            }),
          );
        }
      }
      if (bridgeAvailable && hadTracked) {
        void Effect.runPromise(
          postBridge("/v1/grants/revoke-session", {
            sessionKey: keyStr,
            sessionGeneration: generation,
            reason: "SESSION_STOPPED",
          }).pipe(Effect.ignore, Effect.andThen(publishStatus)),
        );
      } else if (hadTracked) {
        void Effect.runPromise(publishStatus);
      }
    });

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        unsubscribeRevoke();
      }).pipe(
        Effect.andThen(
          bridgeAvailable
            ? postBridge("/v1/grants/stop-all", { reason: "SERVER_SHUTDOWN" }).pipe(Effect.ignore)
            : Effect.void,
        ),
      ),
    );

    const registerDesktopAppGrant = (input: {
      readonly automatic?: boolean;
      readonly caller: DesktopCallerPayload;
      readonly agentLabel: string;
      readonly bundleId: string;
      readonly appName: string;
      readonly allowWholeWindowBrowser: boolean;
      readonly allowOnce: boolean;
    }): Effect.Effect<TrackedGrant, ComputerControlError> =>
      Effect.gen(function* () {
        const epochAtStart = stopAllEpoch;
        const reg = yield* postBridge<{
          readonly grantId: string;
          readonly expiresAtMs?: number;
        }>("/v1/grants/register", {
          kind: "app",
          automatic: input.automatic === true,
          caller: input.caller,
          agentLabel: input.agentLabel,
          targetLabel: input.appName,
          bundleId: input.bundleId,
          allowWholeWindowBrowser: input.allowWholeWindowBrowser,
          leaseMs: LEASE_TTL_MS,
        });
        const stillLive = yield* registry.isLive(
          input.caller.sessionKey as ThreadId,
          input.caller.sessionGeneration,
        );
        const currentSettings = yield* settingsService.getSettings.pipe(
          Effect.orElseSucceed(() => ({
            enableComputerUse: false,
            enableChromeControl: false,
            computerBlockedApps: [] as ReadonlyArray<string>,
          })),
        );
        const blockedNow = currentSettings.computerBlockedApps.some(
          (b) => normalizeBundleId(b) === input.bundleId,
        );
        const disabledNow =
          !currentSettings.enableComputerUse ||
          (input.automatic &&
            !(
              "computerAppApprovalMode" in currentSettings &&
              currentSettings.computerAppApprovalMode === "always"
            )) ||
          (isBrowserBundle(input.bundleId) && !currentSettings.enableChromeControl);
        if (!stillLive || epochAtStart !== stopAllEpoch || blockedNow || disabledNow) {
          const reason = blockedNow
            ? "TARGET_BLOCKED"
            : disabledNow
              ? "COMPUTER_USE_DISABLED"
              : "SESSION_STOPPED";
          yield* postBridge("/v1/grants/revoke", {
            grantId: reg.grantId,
            reason,
          }).pipe(Effect.ignore);
          return yield* new ComputerControlError({
            code: reason,
            detail: blockedNow
              ? `Application '${input.bundleId}' was blocked while registering the grant.`
              : disabledNow
                ? "Computer or Chrome control was turned off while registering the grant."
                : "The agent session stopped while registering the app grant.",
            retryable: false,
          });
        }
        const tracked: TrackedGrant = {
          grantId: reg.grantId,
          automatic: input.automatic === true,
          kind: "app",
          caller: input.caller,
          agentLabel: input.agentLabel,
          targetLabel: input.appName,
          bundleId: input.bundleId,
          allowOnce: input.allowOnce,
          allowOnceClaimed: false,
          status: "active",
          lastActionSeq: 0,
          expiresAtMs: reg.expiresAtMs ?? Date.now() + LEASE_TTL_MS,
        };
        grantsById.set(tracked.grantId, tracked);
        threadsWithOverlay.add(input.caller.threadId);
        yield* publishStatus;
        return tracked;
      });

    const revokeGrantInternal = (
      grantId: string,
      reason: string,
      userStop = false,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        grantsById.delete(grantId);
        clearRedirectAliasesForGrant(grantId);
        const res = yield* postBridge<{ readonly revoked?: boolean }>("/v1/grants/revoke", {
          grantId,
          reason,
          ...(userStop ? { userStop: true } : {}),
        }).pipe(Effect.result);
        yield* publishStatus;
        return res._tag === "Success" ? res.success.revoked === true : false;
      });

    const ensureAppGrant = (
      scope: McpInvocationScope,
      rawBundleId: string,
      reason?: string,
    ): Effect.Effect<
      { readonly grant: TrackedGrant; readonly autoRevoke: boolean },
      ComputerControlError
    > =>
      Effect.gen(function* () {
        yield* requireNativeApps;
        const settings = yield* settingsService.getSettings.pipe(
          Effect.mapError(
            (err) =>
              new ComputerControlError({
                code: "SETTINGS_UNAVAILABLE",
                detail: err.message,
                retryable: false,
              }),
          ),
        );
        if (!supportsNativeApps || !settings.enableComputerUse) {
          return yield* new ComputerControlError({
            code: "COMPUTER_USE_DISABLED",
            detail:
              "Mac app control is turned off. Ask the user to turn on Control Mac apps in Settings -> Computer & Chrome.",
            retryable: false,
          });
        }

        const bundleId = normalizeBundleId(rawBundleId);
        if (isBundleHardBlocked(bundleId)) {
          return yield* new ComputerControlError({
            code: "TARGET_BLOCKED",
            detail: `Application '${rawBundleId}' is protected and cannot be approved for agent control.`,
            retryable: false,
          });
        }
        if (settings.computerBlockedApps.some((b) => normalizeBundleId(b) === bundleId)) {
          return yield* new ComputerControlError({
            code: "TARGET_BLOCKED",
            detail: `Application '${rawBundleId}' is on the user's blocked apps list in Settings -> Computer & Chrome.`,
            retryable: false,
          });
        }

        const browserApp = isBrowserBundle(bundleId);
        if (browserApp && !settings.enableChromeControl) {
          return yield* new ComputerControlError({
            code: "CHROME_CONTROL_DISABLED",
            detail:
              "Web browser control is turned off in Settings -> Computer & Chrome. Turn on Control real Chrome first.",
            retryable: false,
          });
        }

        const caller = toDesktopCaller(scope);
        // Reuse an existing non-one-shot active grant pinned strictly to this caller + bundleId.
        for (const existing of grantsById.values()) {
          if (
            existing.kind === "app" &&
            (!existing.automatic || settings.computerAppApprovalMode === "always") &&
            !existing.allowOnce &&
            existing.bundleId === bundleId &&
            sameDesktopCaller(existing.caller, caller)
          ) {
            return { grant: existing, autoRevoke: false };
          }
        }

        const appName = friendlyAppName(rawBundleId);
        const agentLabel = agentLabelFor(scope);

        // Always-allowed list applies only to non-browser, non-hard-blocked apps.
        // Thread-level approvals (`Allow for this thread`) re-activate seamlessly on follow-up turns.
        const alwaysAllowed =
          !browserApp &&
          settings.computerAlwaysAllowedApps.some((b) => normalizeBundleId(b) === bundleId);
        const threadApproved =
          threadApprovedApps.get(threadApprovalCallerKey(caller))?.has(bundleId) === true;
        const automatic =
          !browserApp &&
          !alwaysAllowed &&
          !threadApproved &&
          settings.computerAppApprovalMode === "always";
        if (alwaysAllowed || threadApproved || automatic) {
          const dedupeKey = `${threadApprovalCallerKey(caller)}:${bundleId}`;
          const existingRegistration = inFlightAppGrantRegistrations.get(dedupeKey);
          if (existingRegistration !== undefined) {
            const grant = yield* Deferred.await(existingRegistration);
            return { grant, autoRevoke: false };
          }
          const regDeferred = yield* Deferred.make<TrackedGrant, ComputerControlError>();
          inFlightAppGrantRegistrations.set(dedupeKey, regDeferred);
          const grant = yield* registerDesktopAppGrant({
            automatic,
            caller,
            agentLabel,
            bundleId,
            appName,
            allowWholeWindowBrowser: browserApp,
            allowOnce: false,
          }).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => {
                if (inFlightAppGrantRegistrations.get(dedupeKey) === regDeferred) {
                  inFlightAppGrantRegistrations.delete(dedupeKey);
                }
              }).pipe(
                Effect.andThen(
                  Deferred.done(
                    regDeferred,
                    exit._tag === "Success"
                      ? exit
                      : exit.cause.reasons.some((r) => r._tag === "Interrupt")
                        ? Exit.fail(
                            new ComputerControlError({
                              code: "SESSION_STOPPED",
                              detail: "App grant registration was interrupted.",
                              retryable: true,
                            }),
                          )
                        : exit,
                  ).pipe(Effect.ignore),
                ),
              ),
            ),
          );
          return { grant, autoRevoke: false };
        }

        // Prevent duplicate concurrent approval cards for the same caller + bundleId.
        for (const existingPending of pendingApprovals.values()) {
          if (
            existingPending.request.kind === "app" &&
            existingPending.request.bundleId === bundleId &&
            sameDesktopCaller(existingPending.caller, caller)
          ) {
            return yield* new ComputerControlError({
              code: "APPROVAL_ALREADY_PENDING",
              detail: `An approval request for ${appName} is already waiting for the user.`,
              retryable: true,
            });
          }
        }

        // Just-in-time user approval card (must be answered by a trusted approval client).
        const requestId = `cappr_${crypto.randomBytes(10).toString("hex")}`;
        const deferred = yield* Deferred.make<PendingApprovalOutcome>();
        const request: ComputerApprovalRequest = {
          kind: "app",
          requestId,
          threadId: scope.threadId,
          participantId: scope.participantId,
          agentLabel,
          bundleId,
          appName,
          isBrowser: browserApp,
          allowWholeWindowBrowser: browserApp,
          ...(reason !== undefined && reason.trim().length > 0 ? { reason: reason.trim() } : {}),
          createdAt: new Date().toISOString(),
        };
        const entry: PendingApprovalEntry = {
          request,
          caller,
          resolving: false,
          cancelled: false,
          deferred,
        };
        pendingApprovals.set(requestId, entry);
        yield* publishStatus;

        const decisionOpt = yield* Deferred.await(deferred).pipe(
          Effect.timeoutOption(approvalTimeout),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              entry.cancelled = true;
              pendingApprovals.delete(requestId);
            }).pipe(Effect.andThen(publishStatus)),
          ),
        );

        pendingApprovals.delete(requestId);
        if (decisionOpt._tag === "None") {
          entry.cancelled = true;
          yield* publishStatus;
          return yield* new ComputerControlError({
            code: "APPROVAL_TIMED_OUT",
            detail: `Timed out waiting for user approval to control ${appName}.`,
            retryable: true,
          });
        }
        const outcome = decisionOpt.value;
        if (!outcome.approved || outcome.grant === undefined) {
          return yield* new ComputerControlError({
            code: outcome.approved ? "GRANT_FAILED" : outcome.code,
            detail: outcome.approved
              ? "App grant approval did not return a grant."
              : outcome.detail,
            retryable: false,
          });
        }
        return {
          grant: outcome.grant,
          autoRevoke: outcome.decision === "allow_once",
        };
      });

    const withAppGrant = <A>(
      scope: McpInvocationScope,
      bundleId: string,
      reason: string | undefined,
      run: (grant: TrackedGrant) => Effect.Effect<A, ComputerControlError>,
    ): Effect.Effect<A, ComputerControlError> =>
      Effect.gen(function* () {
        const { grant, autoRevoke } = yield* ensureAppGrant(scope, bundleId, reason);
        return yield* run(grant).pipe(
          Effect.tapError((err) => {
            if (err.code === "GRANT_REVOKED" || err.code === "GRANT_NOT_FOUND") {
              if (grantsById.delete(grant.grantId)) {
                dropThreadApprovalForGrant(grant);
                return publishStatus;
              }
            }
            return Effect.void;
          }),
          Effect.ensuring(
            autoRevoke ? revokeGrantInternal(grant.grantId, "ALLOW_ONCE_COMPLETED") : Effect.void,
          ),
        );
      });

    const statusForSession = (
      status: ComputerControlStatus,
      session: ComputerApprovalClientSession,
    ): ComputerControlStatus =>
      isTrustedComputerApprovalClient(session)
        ? {
            ...status,
            trustedClient: true,
            localDesktopClient: isLocalDesktopApproval(session),
            pendingApprovals: isLocalDesktopApproval(session)
              ? status.pendingApprovals
              : status.pendingApprovals.map((request) => {
                  if (request.kind !== "app" || !request.launch) return request;
                  const { resolvedTarget: _, ...launch } = request.launch;
                  return { ...request, launch };
                }),
          }
        : {
            ...status,
            trustedClient: false,
            localDesktopClient: false,
            // Untrusted same-machine browser tabs cannot answer approvals and must
            // not see candidate Chrome tabs or pending requests before approval.
            pendingApprovals: [],
          };

    const getState: ComputerControlServiceShape["getState"] = (session, input) =>
      Effect.gen(function* () {
        if (input?.refresh !== false) {
          yield* refreshProbes;
        }
        const status = yield* buildStatus;
        return statusForSession(status, session);
      });

    const streamFor: ComputerControlServiceShape["streamFor"] = (session) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const initial = yield* buildStatus;
          const updates = Stream.fromPubSub(statusPubSub);
          return Stream.concat(Stream.make(initial), updates).pipe(
            Stream.map((status) => statusForSession(status, session)),
          );
        }),
      );

    const respondApproval: ComputerControlServiceShape["respondApproval"] = (session, input) =>
      Effect.gen(function* () {
        if (!isTrustedComputerApprovalClient(session)) {
          return yield* new ComputerControlError({
            code: "UNTRUSTED_APPROVAL_CLIENT",
            detail:
              "Computer and Chrome approvals can only be answered from the Threadlines desktop app or a paired remote device, not from a local browser tab.",
            retryable: false,
          });
        }
        const pending = pendingApprovals.get(input.requestId);
        if (
          pending === undefined ||
          pending.cancelled ||
          (pending.automatic && (input.decision !== "deny" || pending.request.kind === "app"))
        ) {
          return yield* new ComputerControlError({
            code: "APPROVAL_NOT_FOUND",
            detail: "This approval request is no longer pending.",
            retryable: false,
          });
        }
        const launch = pending.request.kind === "app" && pending.request.launch;
        const launchChoice = input.decision === "launch_thread" || input.decision === "launch_only";
        if (launch && input.decision !== "deny") {
          if (!isLocalDesktopApproval(session))
            return yield* inspectionError(
              "Approve on the Windows PC.",
              "UNTRUSTED_APPROVAL_CLIENT",
            );
          if (pending.resolving)
            return yield* inspectionError("Launch already confirmed.", "APPROVAL_ALREADY_PENDING");
          if (
            !launchChoice ||
            input.confirmLaunch !== true ||
            (input.decision === "launch_thread" &&
              ((launch.includesInteraction && input.confirmInteraction !== true) ||
                (launch.includesForeground && input.confirmForeground !== true)))
          )
            return yield* inspectionError(
              "Confirm the launch and requested access.",
              "INVALID_APPROVAL_DECISION",
            );
          if (foregroundBatches > 0)
            return yield* inspectionError("Another foreground action is active.", "BUSY");
          pending.resolving = true;
          yield* Deferred.succeed(pending.deferred, { approved: true, decision: input.decision });
          yield* publishStatus;
          return { requestId: input.requestId, decision: input.decision };
        }
        if (launchChoice)
          return yield* inspectionError(
            "This request cannot launch an app.",
            "INVALID_APPROVAL_DECISION",
          );
        if (pending.request.kind === "app" && pending.request.windows?.includesForeground) {
          if (!isLocalDesktopApproval(session))
            return yield* inspectionError(
              "Answer this request on the Windows PC.",
              "UNTRUSTED_APPROVAL_CLIENT",
            );
          if (input.decision !== "deny" && input.decision !== "block") {
            if (input.confirmForeground !== true)
              return yield* inspectionError(
                "Confirm mouse and keyboard access on the Windows PC.",
                "INVALID_APPROVAL_DECISION",
              );
            if (
              foregroundBatches > 0 ||
              [...pendingApprovals.values()].some(
                (p) =>
                  p !== pending &&
                  p.resolving &&
                  p.request.kind === "app" &&
                  p.request.windows?.includesForeground,
              )
            )
              return yield* inspectionError("Another foreground action is active.", "BUSY");
          }
        }
        if (pending.resolving) {
          return yield* new ComputerControlError({
            code: "APPROVAL_ALREADY_PENDING",
            detail: "This approval request is already being processed.",
            retryable: false,
          });
        }

        if (input.decision === "block") {
          const req = pending.request;
          if (req.kind !== "app" || !req.windows)
            return yield* inspectionError(
              "Only Windows apps can be blocked here.",
              "INVALID_APPROVAL_DECISION",
            );
          pending.resolving = true;
          const saved = yield* settingsService
            .updateSettingsWith((current) =>
              Effect.succeed({
                windowsBlockedApps: [
                  ...current.windowsBlockedApps.filter((a) => a.bundleId !== blockId(req.bundleId)),
                  { bundleId: blockId(req.bundleId), appName: req.appName },
                ],
              }),
            )
            .pipe(
              Effect.mapError(() =>
                inspectionError("Could not save block.", "SETTINGS_WRITE_FAILED"),
              ),
              Effect.tapError(() =>
                Effect.sync(() => {
                  pending.resolving = false;
                }),
              ),
            );
          yield* syncFlagsToDesktop(saved);
          return { requestId: input.requestId, decision: input.decision };
        }
        if (input.decision === "deny") {
          const reason =
            pending.request.kind === "chrome_redirect"
              ? {
                  code: "ORIGIN_CHANGED",
                  detail:
                    "The Chrome tab navigated to a different origin, and the user chose to stop control. The tab was left open.",
                }
              : {
                  code: "APPROVAL_DENIED",
                  detail: "The user denied control access.",
                };
          pending.cancelled = true;
          pending.cancelReason = reason;
          pending.abortConnect?.();
          pendingApprovals.delete(input.requestId);
          yield* Deferred.succeed(pending.deferred, {
            approved: false,
            ...reason,
          });
          if (
            (pending.request.kind === "chrome_tab" ||
              pending.request.kind === "chrome_open_tab" ||
              pending.request.kind === "chrome_redirect") &&
            bridgeAvailable &&
            !hasOtherPendingChromeApproval(input.requestId, pending.requestedBrowserId)
          ) {
            const disRes = yield* postBridge<{ readonly connectedBrowsers?: unknown }>(
              "/v1/chrome/disconnect",
              {
                idleOnly: true,
                ...(pending.requestedBrowserId !== undefined
                  ? { browserId: pending.requestedBrowserId }
                  : {}),
                reason: "APPROVAL_DENIED",
              },
            ).pipe(Effect.result);
            if (disRes._tag === "Success" && Array.isArray(disRes.success.connectedBrowsers)) {
              probeCache.connectedChromeBrowsers = asConnectedChromeBrowsers(
                disRes.success.connectedBrowsers,
              );
            }
          }
          yield* publishStatus;
          return {
            requestId: input.requestId,
            decision: input.decision,
          } satisfies ComputerRespondApprovalResult;
        }

        if (pending.request.kind === "app") {
          const req = pending.request;
          const w = req.windows;
          const windowId = input.windowId;
          const access: WindowsWindowAccess = w?.includesForeground
            ? "foreground"
            : w?.includesInteraction
              ? "interact"
              : "snapshot";
          if (
            w &&
            (input.confirmWindow !== true ||
              (w.includesInteraction && input.confirmInteraction !== true))
          )
            return yield* inspectionError(
              "Confirm all permissions for this window in an updated Threadlines app.",
              "INVALID_APPROVAL_DECISION",
            );
          if (
            w &&
            ((input.decision === "always_allow" && !w.canAlwaysAllow) ||
              !w.candidates.some((v) => v.windowId === windowId))
          )
            return yield* inspectionError(
              "Choose one offered window for this request.",
              "INVALID_APPROVAL_DECISION",
            );
          if (req.isBrowser && input.decision === "always_allow") {
            return yield* new ComputerControlError({
              code: "WHOLE_BROWSER_ALWAYS_ALLOW_FORBIDDEN",
              detail:
                "Whole-window browser access cannot be saved as Always allow. Choose Allow once or Allow for this thread instead.",
              retryable: false,
            });
          }

          pending.resolving = true;
          const reg = yield* postBridge<RegisteredWindow>("/v1/grants/register", {
            kind: "app",
            caller: pending.caller,
            agentLabel: req.agentLabel,
            targetLabel: req.appName,
            ...(w
              ? {
                  confirmWindow: true,
                  confirmInteraction: w.includesInteraction,
                  confirmForeground: w.includesForeground,
                  pickerId: pending.pickerId,
                  windowId,
                  once: input.decision === "allow_once",
                  ...(input.decision === "allow_thread"
                    ? { remember: isLocalDesktopApproval(session) ? "local" : "remote" }
                    : {}),
                }
              : {}),
            bundleId: req.bundleId,
            allowWholeWindowBrowser: req.allowWholeWindowBrowser,
            leaseMs: LEASE_TTL_MS,
          }).pipe(
            Effect.tapError((error) =>
              Effect.gen(function* () {
                pending.resolving = false;
                if (
                  w &&
                  error.code === "PICKER_EXPIRED" &&
                  pendingApprovals.delete(input.requestId)
                ) {
                  pending.cancelled = true;
                  yield* Deferred.succeed(pending.deferred, {
                    approved: false,
                    code: error.code,
                    detail: error.detail,
                  });
                  yield* publishStatus;
                }
              }),
            ),
          );

          const checkAppApprovalStillValid = Effect.gen(function* () {
            if (pending.cancelled || pendingApprovals.get(input.requestId) !== pending) {
              return {
                ok: false as const,
                code: "APPROVAL_NOT_FOUND",
                detail: "This approval request was cancelled while registering the grant.",
              };
            }
            const live = yield* registry.isLive(
              pending.caller.sessionKey as ThreadId,
              pending.caller.sessionGeneration,
            );
            if (!live) {
              return {
                ok: false as const,
                code: "SESSION_STOPPED",
                detail: "The agent session stopped while registering the grant.",
              };
            }
            const latest = yield* settingsService.getSettings.pipe(
              Effect.orElseSucceed(() => ({
                enableComputerUse: false,
                enableChromeControl: false,
                computerBlockedApps: [] as ReadonlyArray<string>,
              })),
            );
            if (w) {
              if (
                !inspectionAvailable ||
                !("enableWindowsAppInspection" in latest) ||
                !latest.enableWindowsAppInspection ||
                (w.includesForeground &&
                  (!foregroundAvailable || !latest.enableWindowsForegroundControl)) ||
                (w.includesInteraction &&
                  (!interactionAvailable || !latest.enableWindowsAppInteraction)) ||
                latest.windowsBlockedApps.some(
                  (a) => a.bundleId === req.bundleId || a.bundleId === blockId(req.bundleId),
                )
              )
                return {
                  ok: false as const,
                  code: "TARGET_BLOCKED",
                  detail: "Window inspection is no longer allowed.",
                };
              return { ok: true as const };
            }
            if (!latest.enableComputerUse || (req.isBrowser && !latest.enableChromeControl)) {
              return {
                ok: false as const,
                code: "COMPUTER_USE_DISABLED",
                detail: "Computer or Chrome control was turned off while approving.",
              };
            }
            if (latest.computerBlockedApps.some((b) => normalizeBundleId(b) === req.bundleId)) {
              return {
                ok: false as const,
                code: "TARGET_BLOCKED",
                detail: `Application '${req.bundleId}' was blocked while approving.`,
              };
            }
            return { ok: true as const };
          });

          const validBeforeSave = yield* checkAppApprovalStillValid;
          if (!validBeforeSave.ok) {
            yield* postBridge("/v1/grants/revoke", {
              grantId: reg.grantId,
              reason: validBeforeSave.code,
            }).pipe(Effect.ignore);
            return yield* new ComputerControlError({
              code: validBeforeSave.code,
              detail: validBeforeSave.detail,
              retryable: false,
            });
          }

          if (input.decision === "always_allow") {
            // Atomic read-modify-write under ServerSettingsService's writeSemaphore so
            // concurrent approvals or removals never overwrite each other, and a cancelled
            // or newly blocked approval never writes to disk.
            const writeResult = yield* settingsService
              .updateSettingsWith((current) => {
                if (pending.cancelled || pendingApprovals.get(input.requestId) !== pending) {
                  return Effect.fail(
                    new ComputerControlError({
                      code: "APPROVAL_NOT_FOUND",
                      detail:
                        "This approval request was cancelled before always-allow could be saved.",
                      retryable: false,
                    }),
                  );
                }
                if (w) {
                  if (
                    !w.canAlwaysAllow ||
                    !stableWindowsAppId(req.bundleId) ||
                    !w.publisher.trim() ||
                    current.windowsBlockedApps.some(
                      (app) => app.bundleId === blockId(req.bundleId),
                    ) ||
                    !current.enableWindowsAppInspection ||
                    (w.includesInteraction && !current.enableWindowsAppInteraction) ||
                    (w.includesForeground && !current.enableWindowsForegroundControl)
                  )
                    return Effect.fail(
                      inspectionError("This app cannot be saved.", "TARGET_BLOCKED"),
                    );
                  return Effect.succeed({
                    windowsAllowedApps: [
                      ...current.windowsAllowedApps.filter((app) => app.bundleId !== req.bundleId),
                      {
                        bundleId: req.bundleId,
                        appName: req.appName,
                        publisher: w.publisher,
                        access,
                      },
                    ],
                  });
                }
                if (!current.enableComputerUse) {
                  return Effect.fail(
                    new ComputerControlError({
                      code: "COMPUTER_USE_DISABLED",
                      detail: "Mac app control was turned off before always-allow could be saved.",
                      retryable: false,
                    }),
                  );
                }
                if (
                  current.computerBlockedApps.some((b) => normalizeBundleId(b) === req.bundleId)
                ) {
                  return Effect.fail(
                    new ComputerControlError({
                      code: "TARGET_BLOCKED",
                      detail: `Application '${req.bundleId}' was blocked before always-allow could be saved.`,
                      retryable: false,
                    }),
                  );
                }
                const existing = current.computerAlwaysAllowedApps.map(normalizeBundleId);
                if (existing.includes(req.bundleId)) {
                  return Effect.succeed({});
                }
                return Effect.succeed({
                  computerAlwaysAllowedApps: [...current.computerAlwaysAllowedApps, req.bundleId],
                });
              })
              .pipe(
                Effect.mapError((err) =>
                  err._tag === "ComputerControlError"
                    ? err
                    : new ComputerControlError({
                        code: "SETTINGS_WRITE_FAILED",
                        detail: err.message,
                        retryable: false,
                      }),
                ),
                Effect.result,
              );

            if (writeResult._tag === "Failure") {
              yield* postBridge("/v1/grants/revoke", {
                grantId: reg.grantId,
                reason: writeResult.failure.code,
              }).pipe(Effect.ignore);
              pending.resolving = false;
              return yield* writeResult.failure;
            }

            // Re-verify after settings I/O in case Stop All / revoke / timeout arrived mid-write.
            const validAfterSave = yield* checkAppApprovalStillValid;
            if (!validAfterSave.ok) {
              yield* postBridge("/v1/grants/revoke", {
                grantId: reg.grantId,
                reason: validAfterSave.code,
              }).pipe(Effect.ignore);
              return yield* new ComputerControlError({
                code: validAfterSave.code,
                detail: validAfterSave.detail,
                retryable: false,
              });
            }
          }

          const grant: TrackedGrant = {
            grantId: reg.grantId,
            kind: "app",
            caller: pending.caller,
            agentLabel: req.agentLabel,
            targetLabel: req.appName,
            bundleId: req.bundleId,
            allowOnce: input.decision === "allow_once",
            ...(w
              ? {
                  inspection: {
                    pid: w.pid,
                    ...(input.decision === "allow_thread" && reg.threadToken
                      ? { threadToken: reg.threadToken }
                      : {}),
                    operation: access,
                    windowId: windowId!,
                    ...(input.decision === "always_allow" ? { savedPublisher: w.publisher } : {}),
                  },
                }
              : {}),
            allowOnceClaimed: false,
            status: "active",
            lastActionSeq: 0,
            expiresAtMs: reg.expiresAtMs ?? Date.now() + LEASE_TTL_MS,
          };
          pruneExitedWindows(reg);
          if (w) recordWindowsApproval(grant, w.publisher, isLocalDesktopApproval(session));
          const replaced: string[] = [];
          if (w && !grant.allowOnce) {
            for (const prior of grantsById.values()) {
              if (
                prior.inspection?.windowId === windowId &&
                prior.inspection?.pid === w.pid &&
                prior.bundleId === grant.bundleId &&
                sameDesktopCaller(prior.caller, grant.caller)
              ) {
                grantsById.delete(prior.grantId);
                replaced.push(prior.grantId);
              }
            }
          }
          grantsById.set(grant.grantId, grant);
          if (!w && input.decision === "allow_thread") {
            const approvalKey = threadApprovalCallerKey(pending.caller);
            let approvedSet = threadApprovedApps.get(approvalKey);
            if (approvedSet === undefined) {
              approvedSet = new Set<string>();
              threadApprovedApps.set(approvalKey, approvedSet);
            }
            approvedSet.add(req.bundleId);
          }
          threadsWithOverlay.add(pending.caller.threadId);
          pendingApprovals.delete(input.requestId);
          for (const id of replaced)
            yield* postBridge("/v1/grants/revoke", {
              grantId: id,
              reason: "APPROVAL_REPLACED",
            }).pipe(Effect.ignore);
          yield* Deferred.succeed(pending.deferred, {
            approved: true,
            decision: input.decision,
            grant,
          });
          yield* publishStatus;
          return {
            requestId: input.requestId,
            decision: input.decision,
            grantId: grant.grantId,
          } satisfies ComputerRespondApprovalResult;
        }

        return yield* approveChrome(pending, input);
      });

    const approveChrome = (
      pending: PendingApprovalEntry,
      input: ComputerRespondApprovalInput,
    ): Effect.Effect<ComputerRespondApprovalResult, ComputerControlError> =>
      Effect.gen(function* () {
        if (
          pending.request.kind === "app" ||
          pending.cancelled ||
          pendingApprovals.get(input.requestId) !== pending
        )
          return yield* inspectionError("This tab request ended.", "APPROVAL_NOT_FOUND");
        if (pending.request.kind === "chrome_redirect") {
          const req = pending.request;
          if (input.decision === "always_allow") {
            return yield* new ComputerControlError({
              code: "INVALID_APPROVAL_DECISION",
              detail:
                "Following a Chrome redirect does not support Always allow. Choose Follow or Stop.",
              retryable: false,
            });
          }
          if (
            (input.browserId !== undefined && input.browserId !== req.browserId) ||
            (input.expectedOrigin !== undefined && input.expectedOrigin !== req.toOrigin)
          ) {
            return yield* new ComputerControlError({
              code: "INVALID_TAB_SELECTION",
              detail: "Approval payload does not match the redirected Chrome tab.",
              retryable: false,
            });
          }
          const targetId = pending.redirectTargetId;
          if (!targetId) {
            return yield* new ComputerControlError({
              code: "APPROVAL_NOT_FOUND",
              detail: "This redirect request is missing its tab target.",
              retryable: false,
            });
          }

          const selectedBrowserBundleId = browserBundleIdFor(req.browserId);
          const preAttachSettings = yield* settingsService.getSettings.pipe(
            Effect.orElseSucceed(() => ({
              enableChromeControl: false,
              computerBlockedApps: [] as ReadonlyArray<string>,
            })),
          );
          if (!preAttachSettings.enableChromeControl) {
            return yield* new ComputerControlError({
              code: "CHROME_CONTROL_DISABLED",
              detail: "Real Chrome control is turned off in Settings -> Computer & Chrome.",
              retryable: false,
            });
          }
          if (
            selectedBrowserBundleId !== undefined &&
            preAttachSettings.computerBlockedApps
              .map(normalizeBundleId)
              .includes(selectedBrowserBundleId)
          ) {
            return yield* new ComputerControlError({
              code: "TARGET_BLOCKED",
              detail: `Browser '${selectedBrowserBundleId}' is blocked in Settings -> Computer & Chrome.`,
              retryable: false,
            });
          }

          if (pending.cancelled || pendingApprovals.get(input.requestId) !== pending) {
            return yield* new ComputerControlError({
              code: "APPROVAL_NOT_FOUND",
              detail: "This approval request is no longer pending.",
              retryable: false,
            });
          }
          if (pending.resolving) {
            return yield* new ComputerControlError({
              code: "APPROVAL_ALREADY_PENDING",
              detail: "This approval request is already being processed.",
              retryable: false,
            });
          }

          pending.resolving = true;
          const attachAbort = new AbortController();
          pending.abortConnect = () => attachAbort.abort();
          const attachOutcome = yield* postBridge<{
            readonly grantId: string;
            readonly approvedOrigin?: string;
            readonly title?: string;
            readonly sanitizedUrl?: string;
            readonly documentGeneration?: number;
            readonly expiresAtMs?: number;
            readonly connectedBrowsers?: unknown;
          }>(
            "/v1/chrome/attach",
            {
              browserId: req.browserId,
              targetId,
              expectedOrigin: req.toOrigin,
              ...(pending.automatic ? { automatic: true } : {}),
              caller: pending.caller,
              agentLabel: req.agentLabel,
              leaseMs: LEASE_TTL_MS,
            },
            attachAbort.signal,
          ).pipe(Effect.result);

          if (attachOutcome._tag === "Failure") {
            const err = attachOutcome.failure;
            if (
              err.code === "ORIGIN_CHANGED" ||
              err.code === "TAB_NOT_FOUND" ||
              err.code === "TARGET_BLOCKED"
            ) {
              pendingApprovals.delete(input.requestId);
              yield* Deferred.succeed(pending.deferred, {
                approved: false,
                code: err.code,
                detail: err.detail,
              }).pipe(Effect.ignore);
              yield* refreshConnectedChromeBrowsers;
              yield* publishStatus;
              return yield* err;
            }
            if (!pending.cancelled && pendingApprovals.get(input.requestId) === pending) {
              pending.resolving = false;
            }
            return yield* err;
          }

          const attached = attachOutcome.success;
          if (Array.isArray(attached.connectedBrowsers)) {
            probeCache.connectedChromeBrowsers = asConnectedChromeBrowsers(
              attached.connectedBrowsers,
            );
          }

          const latestSettings = yield* settingsService.getSettings.pipe(
            Effect.orElseSucceed(() => ({
              enableChromeControl: false,
              computerBlockedApps: [] as ReadonlyArray<string>,
            })),
          );
          const browserBlockedAfterAttach =
            selectedBrowserBundleId !== undefined &&
            latestSettings.computerBlockedApps
              .map(normalizeBundleId)
              .includes(selectedBrowserBundleId);
          const stillLive =
            !pending.cancelled &&
            pendingApprovals.get(input.requestId) === pending &&
            latestSettings.enableChromeControl &&
            (!pending.automatic ||
              ("chromeApprovalMode" in latestSettings &&
                latestSettings.chromeApprovalMode === "always")) &&
            !browserBlockedAfterAttach &&
            (yield* registry.isLive(
              pending.caller.sessionKey as ThreadId,
              pending.caller.sessionGeneration,
            ));
          if (!stillLive) {
            yield* postBridge("/v1/grants/revoke", {
              grantId: attached.grantId,
              reason: browserBlockedAfterAttach ? "TARGET_BLOCKED" : "APPROVAL_SUPERSEDED",
            }).pipe(Effect.ignore);
            return yield* new ComputerControlError({
              code: browserBlockedAfterAttach ? "TARGET_BLOCKED" : "APPROVAL_NOT_FOUND",
              detail: browserBlockedAfterAttach
                ? `Browser '${selectedBrowserBundleId}' was blocked in Settings -> Computer & Chrome.`
                : "This Chrome redirect request was cancelled while re-attaching to the tab.",
              retryable: false,
            });
          }

          const approvedOrigin = attached.approvedOrigin ?? req.toOrigin;
          const tracked: TrackedGrant = {
            grantId: attached.grantId,
            kind: "chrome_tab",
            ...(pending.automatic ? { automatic: true } : {}),
            caller: pending.caller,
            agentLabel: req.agentLabel,
            targetLabel: `${req.browserId === "chrome" ? "Chrome" : req.browserLabel} (${new URL(approvedOrigin).host})`,
            ...(selectedBrowserBundleId !== undefined ? { bundleId: selectedBrowserBundleId } : {}),
            chromeBrowserId: req.browserId,
            chromeBrowserLabel: req.browserLabel,
            chromeTargetId: targetId,
            approvedOrigin,
            allowOnce: pending.redirectAllowOnce === true,
            allowOnceClaimed: false,
            status: "active",
            lastActionSeq: 1,
            lastMode: "background",
            lastAction: "Followed redirect",
            expiresAtMs: attached.expiresAtMs ?? Date.now() + LEASE_TTL_MS,
          };
          grantsById.set(tracked.grantId, tracked);
          threadsWithOverlay.add(pending.caller.threadId);
          pendingApprovals.delete(input.requestId);
          yield* Deferred.succeed(pending.deferred, {
            approved: true,
            decision: input.decision,
            grant: tracked,
            tab: {
              browserId: req.browserId,
              browserLabel: req.browserLabel,
              targetId,
              title: attached.title ?? new URL(approvedOrigin).host,
              origin: approvedOrigin,
              sanitizedUrl: attached.sanitizedUrl ?? req.toDisplayUrl,
            },
            ...(typeof attached.documentGeneration === "number"
              ? { documentGeneration: attached.documentGeneration }
              : {}),
          });
          yield* publishStatus;
          return {
            requestId: input.requestId,
            decision: input.decision,
            grantId: tracked.grantId,
          } satisfies ComputerRespondApprovalResult;
        }

        if (pending.request.kind === "chrome_open_tab") {
          const req = pending.request;
          if (req.phase === "connecting") {
            return yield* new ComputerControlError({
              code: "APPROVAL_NOT_READY",
              detail: "Still waiting for Chrome remote debugging permission.",
              retryable: true,
            });
          }
          if (input.decision === "always_allow") {
            return yield* new ComputerControlError({
              code: "INVALID_APPROVAL_DECISION",
              detail:
                "Opening a Chrome tab does not support Always allow. Choose Open once or Open for this thread.",
              retryable: false,
            });
          }
          if (
            (input.browserId !== undefined && input.browserId !== req.browserId) ||
            (input.expectedOrigin !== undefined && input.expectedOrigin !== req.origin)
          ) {
            return yield* new ComputerControlError({
              code: "INVALID_TAB_SELECTION",
              detail: "Approval payload does not match the requested Chrome tab.",
              retryable: false,
            });
          }

          const selectedBrowserBundleId = browserBundleIdFor(req.browserId);
          const preOpenSettings = yield* settingsService.getSettings.pipe(
            Effect.orElseSucceed(() => ({
              enableChromeControl: false,
              computerBlockedApps: [] as ReadonlyArray<string>,
            })),
          );
          if (!preOpenSettings.enableChromeControl) {
            return yield* new ComputerControlError({
              code: "CHROME_CONTROL_DISABLED",
              detail: "Real Chrome control is turned off in Settings -> Computer & Chrome.",
              retryable: false,
            });
          }
          if (
            selectedBrowserBundleId !== undefined &&
            preOpenSettings.computerBlockedApps
              .map(normalizeBundleId)
              .includes(selectedBrowserBundleId)
          ) {
            return yield* new ComputerControlError({
              code: "TARGET_BLOCKED",
              detail: `Browser '${selectedBrowserBundleId}' is blocked in Settings -> Computer & Chrome.`,
              retryable: false,
            });
          }

          // Re-verify approval liveness after async settings read before opening a tab.
          if (pending.cancelled || pendingApprovals.get(input.requestId) !== pending) {
            return yield* new ComputerControlError({
              code: "APPROVAL_NOT_FOUND",
              detail: "This approval request is no longer pending.",
              retryable: false,
            });
          }
          if (pending.resolving) {
            return yield* new ComputerControlError({
              code: "APPROVAL_ALREADY_PENDING",
              detail: "This approval request is already being processed.",
              retryable: false,
            });
          }

          pending.resolving = true;
          const openAbort = new AbortController();
          pending.abortConnect = () => openAbort.abort();
          const openOutcome = yield* postBridgeDetailed<{
            readonly grantId: string;
            readonly targetId: string;
            readonly approvedOrigin?: string;
            readonly title?: string;
            readonly sanitizedUrl?: string;
            readonly documentGeneration?: number;
            readonly expiresAtMs?: number;
            readonly connectedBrowsers?: unknown;
          }>(
            "/v1/chrome/open-tab",
            {
              browserId: req.browserId,
              url: req.url,
              expectedOrigin: req.origin,
              ...(pending.automatic ? { automatic: true } : {}),
              caller: pending.caller,
              agentLabel: req.agentLabel,
              leaseMs: LEASE_TTL_MS,
            },
            openAbort.signal,
          );

          if (!openOutcome.ok) {
            const err = openOutcome.error;
            if (
              err.code === "ORIGIN_CHANGED" &&
              openOutcome.redirect !== undefined &&
              !pending.cancelled &&
              pendingApprovals.get(input.requestId) === pending
            ) {
              // The newly opened tab redirected to another non-excluded http(s) origin and
              // desktop already revoked & detached. Close the open-tab card cleanly and hand
              // the redirect metadata to `openChromeTab` so it raises a Follow card on the same tab.
              pendingApprovals.delete(input.requestId);
              yield* Deferred.succeed(pending.deferred, {
                approved: true,
                decision: input.decision,
                redirectPending: openOutcome.redirect,
              }).pipe(Effect.ignore);
              yield* refreshConnectedChromeBrowsers;
              yield* publishStatus;
              return {
                requestId: input.requestId,
                decision: input.decision,
              } satisfies ComputerRespondApprovalResult;
            }
            if (
              err.code === "ORIGIN_CHANGED" ||
              err.code === "CHROME_NAVIGATE_FAILED" ||
              err.code === "CHROME_NAVIGATE_DOWNLOAD"
            ) {
              // The tab was already opened in Chrome and redirected off-origin or failed to load;
              // close the approval card and deliver the failure directly to the waiting agent.
              pendingApprovals.delete(input.requestId);
              yield* Deferred.succeed(pending.deferred, {
                approved: false,
                code: err.code,
                detail: err.detail,
              }).pipe(Effect.ignore);
              yield* refreshConnectedChromeBrowsers;
              yield* publishStatus;
              return yield* err;
            }
            if (!pending.cancelled && pendingApprovals.get(input.requestId) === pending) {
              pending.resolving = false;
            }
            return yield* err;
          }

          const opened = openOutcome.value;
          if (Array.isArray(opened.connectedBrowsers)) {
            probeCache.connectedChromeBrowsers = asConnectedChromeBrowsers(
              opened.connectedBrowsers,
            );
          }

          const latestOpenSettings = yield* settingsService.getSettings.pipe(
            Effect.orElseSucceed(() => ({
              enableChromeControl: false,
              computerBlockedApps: [] as ReadonlyArray<string>,
            })),
          );
          const browserBlockedAfterOpen =
            selectedBrowserBundleId !== undefined &&
            latestOpenSettings.computerBlockedApps
              .map(normalizeBundleId)
              .includes(selectedBrowserBundleId);
          const stillLive =
            !pending.cancelled &&
            pendingApprovals.get(input.requestId) === pending &&
            latestOpenSettings.enableChromeControl &&
            (!pending.automatic ||
              ("chromeApprovalMode" in latestOpenSettings &&
                latestOpenSettings.chromeApprovalMode === "always")) &&
            !browserBlockedAfterOpen &&
            (yield* registry.isLive(
              pending.caller.sessionKey as ThreadId,
              pending.caller.sessionGeneration,
            ));
          if (!stillLive) {
            yield* postBridge("/v1/grants/revoke", {
              grantId: opened.grantId,
              reason: browserBlockedAfterOpen ? "TARGET_BLOCKED" : "APPROVAL_SUPERSEDED",
            }).pipe(Effect.ignore);
            return yield* new ComputerControlError({
              code: browserBlockedAfterOpen ? "TARGET_BLOCKED" : "APPROVAL_NOT_FOUND",
              detail: browserBlockedAfterOpen
                ? `Browser '${selectedBrowserBundleId}' was blocked in Settings -> Computer & Chrome.`
                : "This Chrome tab open request was cancelled while opening the tab.",
              retryable: false,
            });
          }

          const approvedOrigin = opened.approvedOrigin ?? req.origin;
          const tracked: TrackedGrant = {
            grantId: opened.grantId,
            kind: "chrome_tab",
            ...(pending.automatic ? { automatic: true } : {}),
            caller: pending.caller,
            agentLabel: req.agentLabel,
            targetLabel: `${req.browserId === "chrome" ? "Chrome" : req.browserLabel} (${new URL(approvedOrigin).host})`,
            ...(selectedBrowserBundleId !== undefined ? { bundleId: selectedBrowserBundleId } : {}),
            chromeBrowserId: req.browserId,
            chromeBrowserLabel: req.browserLabel,
            chromeTargetId: opened.targetId,
            approvedOrigin,
            allowOnce: input.decision === "allow_once",
            allowOnceClaimed: false,
            status: "active",
            lastActionSeq: 1,
            lastMode: "background",
            lastAction: "Opened tab",
            expiresAtMs: opened.expiresAtMs ?? Date.now() + LEASE_TTL_MS,
          };
          grantsById.set(tracked.grantId, tracked);
          threadsWithOverlay.add(pending.caller.threadId);
          pendingApprovals.delete(input.requestId);
          yield* Deferred.succeed(pending.deferred, {
            approved: true,
            decision: input.decision,
            grant: tracked,
            tab: {
              browserId: req.browserId,
              browserLabel: req.browserLabel,
              targetId: opened.targetId,
              title: opened.title ?? new URL(approvedOrigin).host,
              origin: approvedOrigin,
              sanitizedUrl: opened.sanitizedUrl ?? approvedOrigin,
            },
            ...(typeof opened.documentGeneration === "number"
              ? { documentGeneration: opened.documentGeneration }
              : {}),
          });
          yield* publishStatus;
          return {
            requestId: input.requestId,
            decision: input.decision,
            grantId: tracked.grantId,
          } satisfies ComputerRespondApprovalResult;
        }

        // `chrome_tab` approval: strictly validate selection against the exact offered eligible tabs.
        if (pending.request.phase === "connecting") {
          return yield* new ComputerControlError({
            code: "APPROVAL_NOT_READY",
            detail: "Still waiting for Chrome remote debugging permission.",
            retryable: true,
          });
        }
        if (input.decision === "always_allow") {
          return yield* new ComputerControlError({
            code: "INVALID_APPROVAL_DECISION",
            detail:
              "Chrome tab sharing is scoped to one chosen tab and does not support Always allow.",
            retryable: false,
          });
        }
        const selectedTab = pending.request.tabs.find(
          (tab) =>
            tab.browserId === input.browserId &&
            tab.targetId === input.targetId &&
            tab.origin === input.expectedOrigin,
        );
        if (selectedTab === undefined) {
          return yield* new ComputerControlError({
            code: "INVALID_TAB_SELECTION",
            detail:
              "Select one of the eligible Chrome tabs shown in the approval card (matching browserId, targetId, and expectedOrigin).",
            retryable: false,
          });
        }

        const selectedBrowserBundleId = browserBundleIdFor(selectedTab.browserId);
        const preAttachSettings = yield* settingsService.getSettings.pipe(
          Effect.orElseSucceed(() => ({
            enableChromeControl: false,
            computerBlockedApps: [] as ReadonlyArray<string>,
          })),
        );
        if (
          selectedBrowserBundleId !== undefined &&
          preAttachSettings.computerBlockedApps
            .map(normalizeBundleId)
            .includes(selectedBrowserBundleId)
        ) {
          return yield* new ComputerControlError({
            code: "TARGET_BLOCKED",
            detail: `Browser '${selectedBrowserBundleId}' is blocked in Settings -> Computer & Chrome.`,
            retryable: false,
          });
        }

        pending.resolving = true;
        pending.abortConnect?.();
        const attached = yield* postBridge<{
          readonly grantId: string;
          readonly approvedOrigin?: string;
          readonly expiresAtMs?: number;
          readonly connectedBrowsers?: unknown;
        }>("/v1/chrome/attach", {
          browserId: selectedTab.browserId,
          targetId: selectedTab.targetId,
          expectedOrigin: selectedTab.origin,
          ...(pending.automatic ? { automatic: true } : {}),
          caller: pending.caller,
          agentLabel: pending.request.agentLabel,
          leaseMs: LEASE_TTL_MS,
        }).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              pending.resolving = false;
            }),
          ),
        );
        if (Array.isArray(attached.connectedBrowsers)) {
          probeCache.connectedChromeBrowsers = asConnectedChromeBrowsers(
            attached.connectedBrowsers,
          );
        }

        const latestChromeSettings = yield* settingsService.getSettings.pipe(
          Effect.orElseSucceed(() => ({
            enableChromeControl: false,
            computerBlockedApps: [] as ReadonlyArray<string>,
          })),
        );
        const browserBlockedAfterAttach =
          selectedBrowserBundleId !== undefined &&
          latestChromeSettings.computerBlockedApps
            .map(normalizeBundleId)
            .includes(selectedBrowserBundleId);
        const stillLive =
          !pending.cancelled &&
          pendingApprovals.get(input.requestId) === pending &&
          latestChromeSettings.enableChromeControl &&
          (!pending.automatic ||
            ("chromeApprovalMode" in latestChromeSettings &&
              latestChromeSettings.chromeApprovalMode === "always")) &&
          !browserBlockedAfterAttach &&
          (yield* registry.isLive(
            pending.caller.sessionKey as ThreadId,
            pending.caller.sessionGeneration,
          ));
        if (!stillLive) {
          yield* postBridge("/v1/grants/revoke", {
            grantId: attached.grantId,
            reason: browserBlockedAfterAttach ? "TARGET_BLOCKED" : "APPROVAL_SUPERSEDED",
          }).pipe(Effect.ignore);
          return yield* new ComputerControlError({
            code: browserBlockedAfterAttach ? "TARGET_BLOCKED" : "APPROVAL_NOT_FOUND",
            detail: browserBlockedAfterAttach
              ? `Browser '${selectedBrowserBundleId}' was blocked in Settings -> Computer & Chrome.`
              : "This Chrome tab share request was cancelled while attaching to the tab.",
            retryable: false,
          });
        }

        const tracked: TrackedGrant = {
          grantId: attached.grantId,
          kind: "chrome_tab",
          ...(pending.automatic ? { automatic: true } : {}),
          caller: pending.caller,
          agentLabel: pending.request.agentLabel,
          targetLabel: `${selectedTab.browserId === "chrome" ? "Chrome" : selectedTab.browserLabel} (${new URL(selectedTab.origin).host})`,
          ...(selectedBrowserBundleId !== undefined ? { bundleId: selectedBrowserBundleId } : {}),
          chromeBrowserId: selectedTab.browserId,
          chromeBrowserLabel: selectedTab.browserLabel,
          chromeTargetId: selectedTab.targetId,
          approvedOrigin: attached.approvedOrigin ?? selectedTab.origin,
          allowOnce: input.decision === "allow_once",
          allowOnceClaimed: false,
          status: "active",
          lastActionSeq: 1,
          lastMode: "background",
          lastAction: "Connected to tab",
          expiresAtMs: attached.expiresAtMs ?? Date.now() + LEASE_TTL_MS,
        };
        grantsById.set(tracked.grantId, tracked);
        threadsWithOverlay.add(pending.caller.threadId);
        pendingApprovals.delete(input.requestId);
        yield* Deferred.succeed(pending.deferred, {
          approved: true,
          decision: input.decision,
          grant: tracked,
          tab: selectedTab,
        });
        yield* publishStatus;
        return {
          requestId: input.requestId,
          decision: input.decision,
          grantId: tracked.grantId,
        } satisfies ComputerRespondApprovalResult;
      });

    // Keep automatic operations cancellable by Stop and Disconnect. Only the
    // browser's connection prompt needs a visible explanation in this mode.
    const requestChromeApproval = (entry: PendingApprovalEntry) =>
      Effect.gen(function* () {
        const request = entry.request;
        const { requestId } = request;
        pendingApprovals.set(requestId, entry);
        if (!entry.automatic) return yield* publishStatus;
        yield* publishStatus;
        const current = yield* settingsService.getSettings.pipe(Effect.option);
        if (
          current._tag === "None" ||
          !current.value.enableChromeControl ||
          current.value.chromeApprovalMode !== "always"
        ) {
          pendingApprovals.delete(requestId);
          yield* Deferred.succeed(entry.deferred, {
            approved: false,
            code: "USER_STOPPED",
            detail: "Chrome approval settings changed.",
          });
          return;
        }
        const tab = request.kind === "chrome_tab" ? request.tabs[0] : undefined;
        yield* approveChrome(entry, {
          requestId,
          decision: "allow_thread",
          ...(tab
            ? { targetId: tab.targetId, browserId: tab.browserId, expectedOrigin: tab.origin }
            : {}),
        }).pipe(
          Effect.catch((err) =>
            Deferred.succeed(entry.deferred, {
              approved: false,
              code: err.code,
              detail: err.detail,
            }),
          ),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              entry.cancelled = true;
              entry.abortConnect?.();
              pendingApprovals.delete(requestId);
            }),
          ),
        );
      });

    const refreshApprovalTabs: ComputerControlServiceShape["refreshApprovalTabs"] = (
      session,
      input,
    ) =>
      Effect.gen(function* () {
        if (!isTrustedComputerApprovalClient(session)) {
          return yield* new ComputerControlError({
            code: "UNTRUSTED_APPROVAL_CLIENT",
            detail:
              "Refreshing Chrome tab candidates requires the Threadlines desktop app or a paired remote device, not a local browser tab.",
            retryable: false,
          });
        }
        const pending = pendingApprovals.get(input.requestId);
        if (pending === undefined || pending.automatic || pending.cancelled) {
          return yield* new ComputerControlError({
            code: "APPROVAL_NOT_FOUND",
            detail: "This approval request is no longer pending.",
            retryable: false,
          });
        }
        if (pending.request.kind !== "chrome_tab" || pending.request.phase === "connecting") {
          return yield* new ComputerControlError({
            code: "APPROVAL_NOT_READY",
            detail: "This approval request is not ready to refresh Chrome tabs.",
            retryable: true,
          });
        }
        if (pending.resolving) {
          return yield* new ComputerControlError({
            code: "APPROVAL_ALREADY_PENDING",
            detail: "This approval request is already being processed.",
            retryable: false,
          });
        }

        const settings = yield* settingsService.getSettings.pipe(
          Effect.mapError(
            (err) =>
              new ComputerControlError({
                code: "SETTINGS_UNAVAILABLE",
                detail: err.message,
                retryable: false,
              }),
          ),
        );
        if (!settings.enableChromeControl) {
          return yield* new ComputerControlError({
            code: "CHROME_CONTROL_DISABLED",
            detail: "Real Chrome control is turned off in Settings -> Computer & Chrome.",
            retryable: false,
          });
        }
        const blockedSet = new Set(settings.computerBlockedApps.map(normalizeBundleId));
        if (pending.requestedBrowserId !== undefined) {
          const requestedBrowserBundle = browserBundleIdFor(pending.requestedBrowserId);
          if (requestedBrowserBundle !== undefined && blockedSet.has(requestedBrowserBundle)) {
            return yield* new ComputerControlError({
              code: "TARGET_BLOCKED",
              detail: `Browser '${requestedBrowserBundle}' is blocked in Settings -> Computer & Chrome.`,
              retryable: false,
            });
          }
        }

        // Re-verify approval liveness after async settings read before touching the desktop bridge.
        if (pending.cancelled || pendingApprovals.get(input.requestId) !== pending) {
          return yield* new ComputerControlError({
            code: "APPROVAL_NOT_FOUND",
            detail: "This approval request is no longer pending.",
            retryable: false,
          });
        }
        if (pending.resolving) {
          return yield* new ComputerControlError({
            code: "APPROVAL_ALREADY_PENDING",
            detail: "This approval request is already being processed.",
            retryable: false,
          });
        }

        // Never let a passive focus refresh supersede an explicit reconnect refresh already in flight.
        if (input.allowReconnect !== true && (pending.explicitRefreshInFlight ?? 0) > 0) {
          return {
            requestId: input.requestId,
            tabs: pending.request.kind === "chrome_tab" ? [...pending.request.tabs] : [],
          } satisfies ComputerRefreshApprovalTabsResult;
        }

        const seq = (pending.refreshSeq ?? 0) + 1;
        pending.refreshSeq = seq;
        const refreshAbort = new AbortController();
        pending.activeRefreshAborts?.add(refreshAbort);
        if (input.allowReconnect === true) {
          pending.explicitRefreshInFlight = (pending.explicitRefreshInFlight ?? 0) + 1;
        }

        const tabsOutcome = yield* postBridge<{
          readonly tabs?: unknown;
          readonly connectedBrowsers?: unknown;
        }>(
          "/v1/chrome/tabs",
          {
            ...(pending.requestedBrowserId !== undefined
              ? { browserId: pending.requestedBrowserId }
              : {}),
            ...(input.allowReconnect === true ? {} : { connectedOnly: true }),
          },
          refreshAbort.signal,
        ).pipe(
          Effect.result,
          Effect.ensuring(
            Effect.sync(() => {
              pending.activeRefreshAborts?.delete(refreshAbort);
              if (input.allowReconnect === true) {
                pending.explicitRefreshInFlight = Math.max(
                  0,
                  (pending.explicitRefreshInFlight ?? 1) - 1,
                );
              }
            }),
          ),
        );

        if (
          tabsOutcome._tag === "Success" &&
          Array.isArray(tabsOutcome.success.connectedBrowsers)
        ) {
          probeCache.connectedChromeBrowsers = asConnectedChromeBrowsers(
            tabsOutcome.success.connectedBrowsers,
          );
        }

        if (pending.cancelled || pendingApprovals.get(input.requestId) !== pending) {
          if (
            tabsOutcome._tag === "Success" &&
            input.allowReconnect === true &&
            !hasOtherPendingChromeApproval(input.requestId, pending.requestedBrowserId)
          ) {
            const disRes = yield* postBridge<{ readonly connectedBrowsers?: unknown }>(
              "/v1/chrome/disconnect",
              {
                idleOnly: true,
                ...(pending.requestedBrowserId !== undefined
                  ? { browserId: pending.requestedBrowserId }
                  : {}),
                reason: "REFRESH_SUPERSEDED",
              },
            ).pipe(Effect.result);
            if (disRes._tag === "Success" && Array.isArray(disRes.success.connectedBrowsers)) {
              probeCache.connectedChromeBrowsers = asConnectedChromeBrowsers(
                disRes.success.connectedBrowsers,
              );
            }
            yield* publishStatus;
          }
          return yield* new ComputerControlError({
            code: "APPROVAL_NOT_FOUND",
            detail: "This approval request is no longer pending.",
            retryable: false,
          });
        }

        if (pending.resolving) {
          return yield* new ComputerControlError({
            code: "APPROVAL_ALREADY_PENDING",
            detail: "This approval request is already being processed.",
            retryable: false,
          });
        }

        if (tabsOutcome._tag === "Failure") {
          return yield* tabsOutcome.failure;
        }

        if (pending.refreshSeq !== seq) {
          return {
            requestId: input.requestId,
            tabs: pending.request.kind === "chrome_tab" ? [...pending.request.tabs] : [],
          } satisfies ComputerRefreshApprovalTabsResult;
        }

        const latestSettings = yield* settingsService.getSettings.pipe(
          Effect.orElseSucceed(() => ({
            enableChromeControl: false,
            computerBlockedApps: [] as ReadonlyArray<string>,
          })),
        );
        if (!latestSettings.enableChromeControl) {
          return yield* new ComputerControlError({
            code: "CHROME_CONTROL_DISABLED",
            detail: "Real Chrome control is turned off in Settings -> Computer & Chrome.",
            retryable: false,
          });
        }
        const latestBlocked = new Set(latestSettings.computerBlockedApps.map(normalizeBundleId));
        const tabs = asEligibleChromeTabs(tabsOutcome.success.tabs).filter((tab) => {
          const browserBundle = browserBundleIdFor(tab.browserId);
          return browserBundle === undefined || !latestBlocked.has(browserBundle);
        });

        // Re-check approval identity, attachment, and refresh sequence right before mutating.
        if (pending.cancelled || pendingApprovals.get(input.requestId) !== pending) {
          return yield* new ComputerControlError({
            code: "APPROVAL_NOT_FOUND",
            detail: "This approval request is no longer pending.",
            retryable: false,
          });
        }
        if (pending.resolving) {
          return yield* new ComputerControlError({
            code: "APPROVAL_ALREADY_PENDING",
            detail: "This approval request is already being processed.",
            retryable: false,
          });
        }
        if (pending.refreshSeq !== seq) {
          return {
            requestId: input.requestId,
            tabs: pending.request.kind === "chrome_tab" ? [...pending.request.tabs] : [],
          } satisfies ComputerRefreshApprovalTabsResult;
        }

        pending.request = {
          ...pending.request,
          phase: "selecting",
          tabs,
        };
        yield* publishStatus;
        return {
          requestId: input.requestId,
          tabs,
        } satisfies ComputerRefreshApprovalTabsResult;
      });

    const pauseGrant: ComputerControlServiceShape["pauseGrant"] = (session, input) =>
      Effect.gen(function* () {
        // Pausing is an emergency brake (any authenticated session). Resuming requires a trusted client.
        if (!input.paused && !isTrustedComputerApprovalClient(session)) {
          return yield* new ComputerControlError({
            code: "UNTRUSTED_APPROVAL_CLIENT",
            detail:
              "Resuming computer or Chrome control requires the Threadlines desktop app or a paired remote device.",
            retryable: false,
          });
        }
        if (!input.paused && isWindows && !grantsById.has(input.grantId))
          return yield* inspectionError("This approval is no longer active.", "GRANT_NOT_FOUND");
        if (
          !input.paused &&
          grantsById.get(input.grantId)?.inspection?.operation === "foreground" &&
          !isLocalDesktopApproval(session)
        )
          return yield* inspectionError(
            "Resume mouse and keyboard access on the Windows PC.",
            "UNTRUSTED_APPROVAL_CLIENT",
          );
        const res = yield* postBridge<{ readonly grantId: string; readonly paused: boolean }>(
          "/v1/grants/pause",
          {
            grantId: input.grantId,
            paused: input.paused,
            localDesktopClient: isLocalDesktopApproval(session),
          },
        );
        const tracked = grantsById.get(input.grantId);
        if (tracked !== undefined) {
          tracked.status = res.paused ? "paused" : "active";
          if (tracked.inspection && res.paused) dropThreadApprovalForGrant(tracked);
          yield* publishStatus;
        }
        return res;
      });

    const stopGrant: ComputerControlServiceShape["stopGrant"] = (input) =>
      Effect.gen(function* () {
        const active = grantsById.get(input.grantId);
        const ended = recentEndedAppGrants.get(input.grantId);
        const previous = recentEndedWindowsGrants.get(input.grantId)?.approval;
        if (previous) {
          forgetWindows((a) => a === previous);
          for (const other of grantsById.values())
            if (previous.token && other.inspection?.threadToken === previous.token)
              yield* revokeGrantInternal(other.grantId, input.reason ?? "USER_STOPPED").pipe(
                Effect.ignore,
              );
        }
        if (active !== undefined) {
          for (const [id, pending] of pendingApprovals) {
            if (
              pending.request.kind !== "app" ||
              !pending.request.launch ||
              !sameDesktopCaller(active.caller, pending.caller)
            )
              continue;
            pending.cancelled = true;
            pending.abortConnect?.();
            pendingApprovals.delete(id);
            yield* Deferred.succeed(pending.deferred, {
              approved: false,
              code: "USER_STOPPED",
              detail: "Launch stopped.",
            });
          }
          dropThreadApprovalForGrant(active);
          if (!active.inspection && active.kind === "app" && active.bundleId !== undefined) {
            for (const [otherId, otherGrant] of Array.from(grantsById.entries())) {
              if (
                otherId !== input.grantId &&
                otherGrant.kind === "app" &&
                otherGrant.bundleId === active.bundleId &&
                sameDesktopCaller(otherGrant.caller, active.caller)
              ) {
                yield* revokeGrantInternal(otherId, input.reason ?? "USER_STOPPED").pipe(
                  Effect.ignore,
                );
              }
            }
          }
        } else if (ended !== undefined) {
          recentEndedAppGrants.delete(input.grantId);
          dropThreadApproval(ended.caller, ended.bundleId);
        }
        const revoked = yield* revokeGrantInternal(
          input.grantId,
          input.reason ?? "USER_STOPPED",
          true,
        );
        if (active?.kind === "chrome_tab") {
          const chromeChanged = yield* refreshConnectedChromeBrowsers;
          if (chromeChanged) {
            yield* publishStatus;
          }
        }
        return { revoked };
      });

    const stopAll: ComputerControlServiceShape["stopAll"] = (input) =>
      Effect.gen(function* () {
        const reason = input?.reason ?? "USER_STOPPED";
        stopAllEpoch += 1;
        grantsById.clear();
        redirectAliasByGrantId.clear();
        recentlyEndedChromeGrants.clear();
        threadsWithOverlay.clear();
        threadApprovedApps.clear();
        recentEndedAppGrants.clear();
        forgetWindows(() => true);
        probeCache.connectedChromeBrowsers = [];
        for (const [reqId, pending] of Array.from(pendingApprovals.entries())) {
          const cancelReason = {
            code: "USER_STOPPED",
            detail: "Stopped by the user.",
          };
          pending.cancelled = true;
          pending.cancelReason = cancelReason;
          pending.abortConnect?.();
          pendingApprovals.delete(reqId);
          yield* Deferred.succeed(pending.deferred, {
            approved: false,
            ...cancelReason,
          }).pipe(Effect.ignore);
        }
        if (!bridgeAvailable) {
          yield* publishStatus;
          return { revokedCount: 0 };
        }
        const res = yield* postBridge<{ readonly revokedCount?: number }>("/v1/grants/stop-all", {
          reason,
        });
        yield* publishStatus;
        return { revokedCount: res.revokedCount ?? 0 };
      });

    const disconnectChrome: ComputerControlServiceShape["disconnectChrome"] = (input) =>
      Effect.gen(function* () {
        const browserId = input?.browserId;
        const reason = input?.reason ?? "USER_DISCONNECTED";
        for (const [grantId, grant] of Array.from(grantsById.entries())) {
          if (
            grant.kind === "chrome_tab" &&
            (browserId === undefined || grant.chromeBrowserId === browserId)
          ) {
            grantsById.delete(grantId);
            clearRedirectAliasesForGrant(grantId);
          }
        }
        for (const [grantId, ended] of Array.from(recentlyEndedChromeGrants.entries())) {
          if (browserId === undefined || ended.chromeBrowserId === browserId) {
            recentlyEndedChromeGrants.delete(grantId);
          }
        }
        for (const [reqId, pending] of Array.from(pendingApprovals.entries())) {
          if (
            pending.request.kind !== "chrome_tab" &&
            pending.request.kind !== "chrome_open_tab" &&
            pending.request.kind !== "chrome_redirect"
          ) {
            continue;
          }
          const matchesBrowser =
            browserId === undefined ||
            pending.requestedBrowserId === browserId ||
            (pending.request.kind === "chrome_tab" &&
              pending.request.tabs.some((tab) => tab.browserId === browserId)) ||
            ((pending.request.kind === "chrome_open_tab" ||
              pending.request.kind === "chrome_redirect") &&
              pending.request.browserId === browserId);
          if (!matchesBrowser) continue;
          const cancelReason = {
            code: "USER_DISCONNECTED",
            detail: "Disconnected from Chrome by the user.",
          };
          pending.cancelled = true;
          pending.cancelReason = cancelReason;
          pending.abortConnect?.();
          pendingApprovals.delete(reqId);
          yield* Deferred.succeed(pending.deferred, {
            approved: false,
            ...cancelReason,
          }).pipe(Effect.ignore);
        }
        if (!bridgeAvailable) {
          probeCache.connectedChromeBrowsers =
            browserId === undefined
              ? []
              : probeCache.connectedChromeBrowsers.filter((b) => b.id !== browserId);
          yield* publishStatus;
          return {
            disconnectedCount: 0,
            connectedChromeBrowsers: [...probeCache.connectedChromeBrowsers],
          } satisfies ComputerDisconnectChromeResult;
        }
        const res = yield* postBridge<{
          readonly disconnectedCount?: number;
          readonly connectedBrowsers?: unknown;
        }>("/v1/chrome/disconnect", {
          ...(browserId !== undefined ? { browserId } : {}),
          reason,
        });
        probeCache.connectedChromeBrowsers = Array.isArray(res.connectedBrowsers)
          ? asConnectedChromeBrowsers(res.connectedBrowsers)
          : browserId === undefined
            ? []
            : probeCache.connectedChromeBrowsers.filter((b) => b.id !== browserId);
        yield* publishStatus;
        return {
          disconnectedCount: res.disconnectedCount ?? 0,
          connectedChromeBrowsers: [...probeCache.connectedChromeBrowsers],
        } satisfies ComputerDisconnectChromeResult;
      });

    const updateAppList: ComputerControlServiceShape["updateAppList"] = (session, input) =>
      Effect.gen(function* () {
        yield* requireNativeApps;
        if (!isTrustedComputerApprovalClient(session)) {
          return yield* new ComputerControlError({
            code: "UNTRUSTED_APPROVAL_CLIENT",
            detail:
              "Computer and Chrome app permissions can only be changed from the Threadlines desktop app or a paired phone or tablet.",
            retryable: false,
          });
        }
        const trimmed = input.bundleId.trim();
        if (!BUNDLE_ID_PATTERN.test(trimmed)) {
          return yield* new ComputerControlError({
            code: "INVALID_BUNDLE_ID",
            detail: "Enter a bundle ID, like com.example.App.",
            retryable: false,
          });
        }
        const normalized = normalizeBundleId(trimmed);
        if (input.list === "always_allowed" && input.operation === "add") {
          if (isBundleHardBlocked(normalized)) {
            return yield* new ComputerControlError({
              code: "TARGET_BLOCKED",
              detail: `Application '${trimmed}' is protected and cannot be added to always-allowed apps.`,
              retryable: false,
            });
          }
          if (isBrowserBundle(normalized)) {
            return yield* new ComputerControlError({
              code: "WHOLE_BROWSER_ALWAYS_ALLOW_FORBIDDEN",
              detail: `Browser '${trimmed}' cannot be added to always-allowed apps.`,
              retryable: false,
            });
          }
        }

        const updated = yield* settingsService
          .updateSettingsWith((current) => {
            if (input.list === "blocked") {
              if (input.operation === "add") {
                const alreadyBlocked = current.computerBlockedApps.some(
                  (entry) => normalizeBundleId(entry) === normalized,
                );
                const nextBlocked = alreadyBlocked
                  ? current.computerBlockedApps
                  : [...current.computerBlockedApps, trimmed];
                const nextAllowed = current.computerAlwaysAllowedApps.filter(
                  (entry) => normalizeBundleId(entry) !== normalized,
                );
                if (
                  alreadyBlocked &&
                  nextAllowed.length === current.computerAlwaysAllowedApps.length
                ) {
                  return Effect.succeed({});
                }
                return Effect.succeed({
                  computerBlockedApps: nextBlocked,
                  ...(nextAllowed.length !== current.computerAlwaysAllowedApps.length
                    ? { computerAlwaysAllowedApps: nextAllowed }
                    : {}),
                });
              }
              const nextBlocked = current.computerBlockedApps.filter(
                (entry) => normalizeBundleId(entry) !== normalized,
              );
              if (nextBlocked.length === current.computerBlockedApps.length) {
                return Effect.succeed({});
              }
              return Effect.succeed({ computerBlockedApps: nextBlocked });
            }

            if (input.operation === "add") {
              if (
                current.computerBlockedApps.some((entry) => normalizeBundleId(entry) === normalized)
              ) {
                return Effect.fail(
                  new ComputerControlError({
                    code: "TARGET_BLOCKED",
                    detail: `Application '${trimmed}' is currently blocked. Remove it from Blocked apps first.`,
                    retryable: false,
                  }),
                );
              }
              const alreadyAllowed = current.computerAlwaysAllowedApps.some(
                (entry) => normalizeBundleId(entry) === normalized,
              );
              if (alreadyAllowed) return Effect.succeed({});
              return Effect.succeed({
                computerAlwaysAllowedApps: [...current.computerAlwaysAllowedApps, trimmed],
              });
            }

            const nextAllowed = current.computerAlwaysAllowedApps.filter(
              (entry) => normalizeBundleId(entry) !== normalized,
            );
            if (nextAllowed.length === current.computerAlwaysAllowedApps.length) {
              return Effect.succeed({});
            }
            return Effect.succeed({ computerAlwaysAllowedApps: nextAllowed });
          })
          .pipe(
            Effect.mapError((err) =>
              err._tag === "ComputerControlError"
                ? err
                : new ComputerControlError({
                    code: "SETTINGS_WRITE_FAILED",
                    detail: err.message,
                    retryable: false,
                  }),
            ),
          );

        return {
          computerAlwaysAllowedApps: [...updated.computerAlwaysAllowedApps],
          computerBlockedApps: [...updated.computerBlockedApps],
        } satisfies ComputerUpdateAppListResult;
      });

    type WindowInput = Parameters<ComputerControlServiceShape["snapshotWindow"]>[1] & {
      crop?: unknown;
      mutation?: {
        action: "click" | "type" | "scroll" | "app" | "drag" | "press";
        label: string;
        params: Record<string, unknown>;
      };
    };
    const inspectWindow = <A extends Record<string, unknown>>(
      scope: McpInvocationScope,
      input: WindowInput,
      operation: "snapshot" | "screenshot" | "interact" | "foreground",
    ) =>
      Effect.gen(function* () {
        const write = operation === "interact" || operation === "foreground";
        const epoch = stopAllEpoch;
        const caller = toDesktopCaller(scope);
        const { bundleId, pid } = input;
        const check = Effect.gen(function* () {
          const settings = yield* inspectionSettings;
          if (!inspectionAvailable || !settings.enableWindowsAppInspection)
            return yield* inspectionError("Windows inspection is off.", "COMPUTER_USE_DISABLED");
          if (
            write &&
            (!interactionAvailable || !settings.enableWindowsAppInteraction || !input.mutation)
          )
            return yield* inspectionError("Windows interaction is off.", "COMPUTER_USE_DISABLED");
          if (
            operation === "foreground" &&
            (!foregroundAvailable || !settings.enableWindowsForegroundControl)
          )
            return yield* inspectionError("Foreground control is off.", "COMPUTER_USE_DISABLED");
          if (
            settings.windowsBlockedApps.some(
              (a) => a.bundleId === bundleId || a.bundleId === blockId(bundleId),
            )
          )
            return yield* inspectionError("The user blocked this app.", "TARGET_BLOCKED");
          if (
            !(yield* registry.isLive(scope.sessionKey, scope.generation)) ||
            epoch !== stopAllEpoch
          )
            return yield* inspectionError("Inspection stopped.", "SESSION_STOPPED");
          return settings;
        });
        const initial = yield* check;
        const prior = approvalForWindows(caller, bundleId);
        const remembered =
          prior &&
          windowsAccessAllows(prior.access, operation) &&
          windowAccess(initial, prior.access) === prior.access &&
          (prior.access !== "foreground" || prior.localApproved)
            ? prior
            : undefined;
        const ended = input.grantId ? recentEndedWindowsGrants.get(input.grantId) : undefined;
        const savedAlias =
          ended &&
          !ended.approval.token &&
          sameDesktopCaller(caller, ended.approval.caller) &&
          bundleId === ended.approval.bundleId &&
          windowsAccessAllows(ended.approval.access, operation) &&
          (ended.approval.automatic
            ? initial.computerAppApprovalMode === "always"
            : savedWindowsApp(initial, bundleId, ended.approval.publisher));
        const requestedId =
          ended &&
          (savedAlias || ended.approval === remembered) &&
          ended.pid === pid &&
          ended.windowId === input.windowId
            ? undefined
            : input.grantId;
        const matches = [...grantsById.values()].filter(
          (g) =>
            g.inspection &&
            (!g.automatic || initial.computerAppApprovalMode === "always") &&
            !g.allowOnce &&
            sameDesktopCaller(g.caller, caller) &&
            g.bundleId === bundleId &&
            g.inspection.pid === pid &&
            (input.windowId === undefined || g.inspection.windowId === input.windowId),
        );
        let grant =
          requestedId !== undefined
            ? matches.find((g) => g.grantId === requestedId)
            : matches.length === 1 &&
                (input.windowId !== undefined ||
                  (!matches[0]?.inspection?.savedPublisher && !matches[0]?.automatic)) &&
                windowsAccessAllows(matches[0]!.inspection!.operation, operation)
              ? matches[0]
              : undefined;
        if (
          requestedId !== undefined &&
          (!grant?.inspection ||
            grant.inspection.windowId !== input.windowId ||
            !windowsAccessAllows(grant.inspection.operation, operation))
        )
          return yield* inspectionError(
            "No active approval for this window and operation.",
            "GRANT_MISMATCH",
          );
        if (grant?.status === "paused" || (!grant && matches.some((g) => g.status === "paused")))
          return yield* inspectionError("Window access is paused.", "GRANT_PAUSED");
        if (!grant) {
          const key = JSON.stringify([caller, bundleId, pid]);
          const windowKey = key + ":" + (input.windowId ?? "*");
          if (
            openingWindows.has(windowKey) ||
            openingWindows.has(key + ":*") ||
            (input.windowId === undefined &&
              [...openingWindows].some((k) => k.startsWith(key + ":")))
          )
            return yield* inspectionError(
              "An approval for this window is already pending.",
              "APPROVAL_ALREADY_PENDING",
            );
          openingWindows.add(windowKey);
          grant = yield* Effect.gen(function* () {
            const saved = initial.windowsAllowedApps.find(
              (app) => app.bundleId === bundleId && windowsAccessAllows(app.access, operation),
            );
            const autoEnabled = initial.computerAppApprovalMode === "always";
            const access = windowAccess(
              initial,
              autoEnabled ? undefined : (remembered?.access ?? saved?.access),
            );
            // A single window_info result cannot prove the relaunched app has just one window.
            const single = write && (!remembered || remembered.pid === pid);
            const picker = yield* postBridge<{
              pickerId: string;
              threadToken?: string;
              requiresConfirmation?: boolean;
              blockId?: string;
              appName: string;
              publisher: string;
              windows: { windowId: number; title: string }[];
            }>(single ? "/v1/computer/window_info" : "/v1/computer/app_windows", {
              caller,
              bundleId,
              pid,
              operation: write && !single ? "snapshot" : operation,
              access,
              ...(remembered ? { threadToken: remembered.token } : {}),
              ...(single ? { windowId: input.windowId } : {}),
            });
            if (
              single &&
              (picker.windows.length !== 1 || picker.windows[0]?.windowId !== input.windowId)
            )
              return yield* inspectionError("Window identity changed.");
            if (picker.blockId && picker.blockId !== bundleId)
              blockIds.set(bundleId, picker.blockId);
            if (!picker.windows.length)
              return yield* inspectionError("No eligible windows are open.", "TARGET_NOT_FOUND");
            const latest = yield* check;
            const canAlwaysAllow =
              stableWindowsAppId(bundleId) &&
              !!picker.publisher?.trim() &&
              blockId(bundleId) === bundleId;
            const singleCandidate = picker.windows.length === 1;
            if (input.windowId !== undefined)
              picker.windows = picker.windows.filter((w) => w.windowId === input.windowId);
            if (!picker.windows.length)
              return yield* inspectionError("Window identity changed.", "GRANT_MISMATCH");
            const reuse =
              remembered &&
              windowsAccessAllows(remembered.access, access) &&
              picker.threadToken === remembered.token &&
              approvalForWindows(caller, bundleId) === remembered &&
              remembered.publisher === picker.publisher &&
              picker.windows.length === 1 &&
              ((remembered.pid === pid && remembered.windowId === picker.windows[0]!.windowId) ||
                (singleCandidate && remembered.pid !== pid && remembered.signed && canAlwaysAllow))
                ? remembered
                : undefined;
            const persistent =
              saved &&
              canAlwaysAllow &&
              windowsAccessAllows(saved.access, access) &&
              savedWindowsApp(latest, bundleId, picker.publisher)?.access === saved.access;
            const automatic =
              autoEnabled && latest.computerAppApprovalMode === "always" && !reuse && !persistent;
            if (!picker.requiresConfirmation && (reuse || persistent || automatic)) {
              if (picker.windows.length !== 1) {
                yield* postBridge("/v1/computer/cancel_picker", {
                  caller,
                  pickerId: picker.pickerId,
                }).pipe(Effect.ignore);
                return yield* inspectionError(
                  "Choose a windowId from computer_apps.",
                  "WINDOW_REQUIRED",
                );
              }
              const selectedId = picker.windows[0]!.windowId;
              const existing = matches.find((g) => g.inspection?.windowId === selectedId);
              if (
                existing?.inspection &&
                windowsAccessAllows(existing.inspection.operation, operation)
              ) {
                yield* postBridge("/v1/computer/cancel_picker", {
                  caller,
                  pickerId: picker.pickerId,
                }).pipe(Effect.ignore);
                return existing;
              }
              const reg = yield* postBridge<RegisteredWindow>("/v1/grants/register", {
                kind: "app",
                caller,
                agentLabel: agentLabelFor(scope),
                targetLabel: picker.appName,
                bundleId,
                pickerId: picker.pickerId,
                windowId: selectedId,
                once: false,
                leaseMs: LEASE_TTL_MS,
                ...(reuse
                  ? { threadToken: reuse.token }
                  : automatic
                    ? { automatic: true }
                    : { savedApproval: true }),
                confirmWindow: true,
                confirmInteraction: access !== "snapshot",
                confirmForeground: access === "foreground",
              });
              const current = yield* check.pipe(
                Effect.tapError(() => revokeGrantInternal(reg.grantId, "APP_REMOVED")),
              );
              if (
                (reuse
                  ? approvalForWindows(caller, bundleId) !== reuse ||
                    reg.threadToken !== reuse.token
                  : automatic
                    ? current.computerAppApprovalMode !== "always"
                    : !saved ||
                      savedWindowsApp(current, bundleId, picker.publisher)?.access !==
                        saved.access) ||
                windowAccess(current, access) !== access
              ) {
                yield* revokeGrantInternal(reg.grantId, "APP_REMOVED");
                return yield* inspectionError("The saved approval changed.", "GRANT_REVOKED");
              }
              const created: TrackedGrant = {
                automatic,
                grantId: reg.grantId,
                kind: "app",
                caller,
                agentLabel: agentLabelFor(scope),
                targetLabel: picker.appName,
                bundleId,
                inspection: {
                  windowId: selectedId,
                  pid,
                  operation: access,
                  ...(reuse
                    ? { threadToken: reuse.token }
                    : automatic
                      ? {}
                      : { savedPublisher: picker.publisher }),
                },
                allowOnce: false,
                allowOnceClaimed: false,
                status: "active",
                lastActionSeq: 0,
                expiresAtMs: reg.expiresAtMs ?? Date.now() + LEASE_TTL_MS,
              };
              pruneExitedWindows(reg);
              if (reuse) recordWindowsApproval(created, picker.publisher, reuse.localApproved);
              grantsById.set(created.grantId, created);
              if (existing) yield* revokeGrantInternal(existing.grantId, "APPROVAL_REPLACED");
              threadsWithOverlay.add(caller.threadId);
              return created;
            } else {
              const requestId = "cappr_" + crypto.randomUUID();
              const deferred = yield* Deferred.make<PendingApprovalOutcome>();
              const entry: PendingApprovalEntry = {
                caller,
                pickerId: picker.pickerId,
                resolving: false,
                cancelled: false,
                deferred,
                request: {
                  kind: "app",
                  requestId,
                  threadId: scope.threadId,
                  participantId: scope.participantId,
                  agentLabel: agentLabelFor(scope),
                  bundleId,
                  appName: picker.appName,
                  isBrowser: false,
                  allowWholeWindowBrowser: false,
                  ...(input.reason ? { reason: input.reason } : {}),
                  createdAt: new Date().toISOString(),
                  windows: {
                    computer: hostname(),
                    publisher: picker.publisher,
                    pid,
                    operation,
                    includesForeground: access === "foreground",
                    includesInteraction: access !== "snapshot",
                    canAlwaysAllow,
                    overwriteWarning: access !== "snapshot",
                    ...(input.mutation ? { actionSummary: input.mutation.label } : {}),
                    candidates: picker.windows.map(({ windowId, title }) => ({ windowId, title })),
                  },
                },
              };
              pendingApprovals.set(requestId, entry);
              const outcome = yield* publishStatus.pipe(
                Effect.andThen(Deferred.await(deferred)),
                Effect.timeoutOption(approvalTimeout),
                Effect.ensuring(
                  Effect.gen(function* () {
                    if (pendingApprovals.delete(requestId)) {
                      entry.cancelled = true;
                      yield* publishStatus;
                    }
                    if (entry.cancelled) {
                      yield* postBridge("/v1/computer/cancel_picker", {
                        caller,
                        pickerId: picker.pickerId,
                      }).pipe(Effect.ignore);
                    }
                  }),
                ),
              );
              if (outcome._tag === "None")
                return yield* inspectionError("Window approval timed out.", "APPROVAL_TIMED_OUT");
              if (!outcome.value.approved)
                return yield* inspectionError(outcome.value.detail, outcome.value.code);
              return outcome.value.grant;
            }
          }).pipe(Effect.ensuring(Effect.sync(() => openingWindows.delete(windowKey))));
        }
        if (!grant?.inspection) return yield* inspectionError("No window was approved.");
        const selected = grant;
        const verifyWindow = Effect.gen(function* () {
          const settings = yield* check;
          const w = selected.inspection!;
          if (w.savedPublisher) {
            const saved = savedWindowsApp(settings, bundleId, w.savedPublisher);
            if (!saved || !windowsAccessAllows(saved.access, operation))
              return yield* inspectionError("This saved approval has ended.", "GRANT_REVOKED");
          }
          if (
            !windowsAccessAllows(w.operation, operation) ||
            selected.status !== "active" ||
            grantsById.get(selected.grantId) !== selected
          )
            return yield* inspectionError("Window access stopped.", "GRANT_REVOKED");
        });
        const windowId = grant.inspection.windowId;
        const grantId = grant.grantId;
        return yield* Effect.gen(function* () {
          yield* verifyWindow;
          recordGrantActivity(
            selected,
            operation === "foreground" ? "foreground" : "background",
            input.mutation?.label ??
              (operation === "snapshot"
                ? input.ocr
                  ? "Reading window with OCR"
                  : "Reading controls"
                : "Taking a screenshot"),
          );
          yield* publishStatus;
          if (input.mutation) {
            const unknown = () =>
              new ComputerControlError({
                code: "OUTCOME_UNKNOWN",
                detail:
                  "The action may have run. Inspect before retrying. Do not retry through another tool.",
                inspectBeforeRetry: true,
                retryable: false,
              });
            yield* verifyWindow;
            if (operation === "foreground") foregroundBatches++;
            const result = yield* postBridge<A>("/v1/computer/action", {
              caller,
              grantId,
              action: input.mutation.action,
              params: { ...input.mutation.params, bundleId, pid, windowId },
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (operation === "foreground") foregroundBatches--;
                }),
              ),
              Effect.mapError((err) =>
                [
                  "DESKTOP_BRIDGE_UNREACHABLE",
                  "TIMEOUT",
                  "ABORTED",
                  "HELPER_DISCONNECTED",
                  "OUTCOME_UNKNOWN",
                ].includes(err.code)
                  ? unknown()
                  : err,
              ),
            );
            yield* verifyWindow.pipe(Effect.mapError(unknown));
            return { ...result, windowId, grantId };
          }
          const result = yield* postBridge<A>("/v1/computer/" + operation, {
            caller,
            grantId,
            params: {
              bundleId,
              pid,
              windowId,
              maxNodes: input.maxNodes,
              crop: input.crop,
              ...(operation === "snapshot" && input.ocr === true ? { ocr: true } : {}),
            },
          });
          yield* verifyWindow;
          return { ...result, windowId, grantId };
        }).pipe(
          Effect.tapError((err) => {
            if (selected.status === "paused" || err.code === "GRANT_PAUSED") return Effect.void;
            if (err.code === "TARGET_NOT_FOUND" && input.mutation?.params.action === "menu")
              return Effect.void;
            if (err.code === "TARGET_NOT_FOUND" || err.code === "TARGET_EXITED") {
              if (!grantsById.has(grantId)) return Effect.void;
              endWindowsGrant(selected);
              return revokeGrantInternal(grantId, "TARGET_EXITED");
            }
            if (!input.mutation)
              return ["GRANT_REVOKED", "TARGET_BLOCKED", "GRANT_NOT_FOUND"].includes(err.code)
                ? revokeGrantInternal(grantId, "READ_FAILED")
                : Effect.void;
            if (
              [
                "NEEDS_FOREGROUND",
                "STALE_SNAPSHOT",
                "TARGET_DISABLED",
                "TARGET_READ_ONLY",
                "UNSUPPORTED_ACTION",
                "INVALID_REQUEST",
                "VALUE_TOO_LARGE",
              ].includes(err.code)
            )
              return Effect.void;
            return Effect.gen(function* () {
              if (
                operation === "foreground" &&
                (err.code === "USER_TOOK_CONTROL" || err.code === "OUTCOME_UNKNOWN")
              ) {
                forgetWindows(() => true);
                for (const g of grantsById.values())
                  if (g.inspection?.operation === "foreground" && !g.allowOnce) {
                    g.status = "paused";
                    g.pausingForTakeover = true;
                    try {
                      yield* postBridge("/v1/grants/pause", {
                        grantId: g.grantId,
                        paused: true,
                      }).pipe(Effect.ignore);
                    } finally {
                      g.pausingForTakeover = false;
                    }
                  }
                yield* publishStatus;
              } else if (err.code === "GRANT_REVOKED" || err.code === "TARGET_BLOCKED")
                yield* revokeGrantInternal(grantId, "INTERACTION_FAILED");
              // A takeover may be reported as uncertain after partial input.
              if (operation === "foreground" && (yield* reconcilePickers)) yield* publishStatus;
            });
          }),
          Effect.ensuring(
            selected.allowOnce ? revokeGrantInternal(grantId, "ALLOW_ONCE_COMPLETED") : Effect.void,
          ),
        );
      });
    type InstalledApp = {
      appName: string;
      publisher: string;
      bundleId: string;
      blockId?: string;
      launchId: string;
      source: string;
      resolvedTarget: string;
    };
    const launchBlocked = (settings: ServerSettings, app: InstalledApp) =>
      !stableWindowsAppId(app.bundleId) ||
      !app.publisher?.trim() ||
      settings.windowsBlockedApps.some(
        (b) => b.bundleId === app.bundleId || b.bundleId === app.blockId,
      );

    const launchWindowsApp: ComputerControlServiceShape["launchWindowsApp"] = (scope, input) =>
      Effect.gen(function* () {
        const caller = toDesktopCaller(scope);
        const epoch = stopAllEpoch;
        const check = (app?: InstalledApp, access?: WindowsWindowAccess) =>
          Effect.gen(function* () {
            const settings = yield* inspectionSettings;
            if (
              !enabled?.launch ||
              !settings.enableWindowsAppInspection ||
              !settings.enableWindowsAppLaunch
            )
              return yield* inspectionError(
                "Turn on Launch Windows apps in Settings.",
                "COMPUTER_USE_DISABLED",
              );
            if (app && launchBlocked(settings, app))
              return yield* inspectionError("This app is blocked.", "TARGET_BLOCKED");
            if (access && windowAccess(settings, access) !== access)
              return yield* inspectionError("Window access changed.", "GRANT_REVOKED");
            if (
              !(yield* registry.isLive(scope.sessionKey, scope.generation)) ||
              epoch !== stopAllEpoch
            )
              return yield* inspectionError("Launch stopped.", "USER_STOPPED");
            return settings;
          });
        const initial = yield* check();
        const { launchId } = input;
        if (
          !launchId ||
          Object.keys(input).some((key) => !["launchId", "reason", "action"].includes(key))
        )
          return yield* inspectionError("Choose an installed app.", "INVALID_REQUEST");
        const app = yield* postBridge<
          InstalledApp & {
            requiresConfirmation?: boolean;
            launchTicket: string;
            access: WindowsWindowAccess;
            reuseToken?: string;
          }
        >("/v1/computer/launch_info", { caller, launchId });
        const pickerId = app.launchTicket;
        if (!pickerId) return yield* inspectionError("Launch information is unavailable.");
        const requestId = "cappr_" + crypto.randomUUID();
        const deferred = yield* Deferred.make<PendingApprovalOutcome>();
        const reason = input.reason
          ?.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
          .trim()
          .slice(0, 240);
        const prior = approvalForWindows(caller, app.bundleId);
        const reuse =
          prior?.signed &&
          prior.localApproved &&
          app.reuseToken === prior.token &&
          app.publisher === prior.publisher &&
          windowsAccessAllows(app.access, prior.access)
            ? prior
            : undefined;
        const automatic =
          !reuse &&
          !app.requiresConfirmation &&
          foregroundBatches === 0 &&
          initial.computerAppApprovalMode === "always";
        const access = reuse?.access ?? app.access;
        const controller = new AbortController();
        const entry: PendingApprovalEntry = {
          caller,
          pickerId,
          automatic,
          deferred,
          resolving: false,
          cancelled: false,
          abortConnect: () => controller.abort(),
          request: {
            kind: "app",
            agentLabel: agentLabelFor(scope),
            requestId,
            threadId: scope.threadId,
            participantId: scope.participantId,
            bundleId: app.bundleId,
            appName: app.appName,
            isBrowser: false,
            allowWholeWindowBrowser: false,
            createdAt: new Date().toISOString(),
            ...(reason ? { reason } : {}),
            launch: {
              computerName: hostname(),
              publisher: app.publisher,
              source: app.source,
              resolvedTarget: app.resolvedTarget,
              includesInteraction: access !== "snapshot",
              includesForeground: access === "foreground",
              overwriteWarning: access !== "snapshot",
            },
          },
        };
        if (app.blockId) blockIds.set(app.bundleId, app.blockId);
        const valid = () =>
          (!reuse || approvalForWindows(caller, app.bundleId) === reuse) &&
          !entry.cancelled &&
          pendingApprovals.get(requestId) === entry &&
          epoch === stopAllEpoch;
        return yield* Effect.gen(function* () {
          if (
            app.launchId !== launchId ||
            !app.resolvedTarget ||
            !["snapshot", "interact", "foreground"].includes(access)
          )
            return yield* inspectionError("Launch information is unavailable.");
          yield* check(app, access);
          entry.resolving = !!reuse || automatic;
          pendingApprovals.set(requestId, entry);
          if (reuse || automatic)
            yield* Deferred.succeed(deferred, { approved: true, decision: "launch_thread" });
          else yield* publishStatus;
          const answer = yield* Deferred.await(deferred).pipe(
            Effect.timeoutOption(approvalTimeout),
          );
          if (answer._tag === "None")
            return yield* inspectionError("Launch approval timed out.", "APPROVAL_TIMED_OUT");
          if (!answer.value.approved)
            return yield* inspectionError(answer.value.detail, answer.value.code);
          const bind = answer.value.decision === "launch_thread";
          if (!bind && answer.value.decision !== "launch_only")
            return yield* inspectionError("Launch denied.", "APPROVAL_DENIED");
          const verify = Effect.gen(function* () {
            const latest = yield* check(app, bind ? access : undefined);
            if (automatic && (latest.computerAppApprovalMode !== "always" || foregroundBatches > 0))
              return yield* inspectionError("Launch access changed.", "USER_STOPPED");
            if (!valid() || (bind && access === "foreground" && foregroundBatches > 0))
              return yield* inspectionError("Launch stopped.", "USER_STOPPED");
          });
          yield* verify;
          const confirmation = {
            confirmLaunch: true,
            ...(bind && access !== "snapshot" ? { confirmInteraction: true } : {}),
            ...(bind && access === "foreground" ? { confirmForeground: true } : {}),
          };
          const uncertain = () =>
            new ComputerControlError({
              code: "OUTCOME_UNKNOWN",
              detail: "The app may have opened. Check before retrying.",
              retryable: false,
              inspectBeforeRetry: true,
            });
          const result = yield* postBridge<{
            launched: boolean;
            bound: boolean;
            disabled?: boolean;
            reason?: string;
            pid: number;
            bundleId: string;
            windowId: number;
            title: string;
          }>(
            "/v1/computer/launch_app",
            {
              caller,
              launchId,
              launchTicket: pickerId,
              automatic,
              ...(reuse ? { reuseToken: reuse.token } : {}),
              bundleId: app.bundleId,
              access,
              bind,
              ...confirmation,
            },
            controller.signal,
          ).pipe(
            Effect.mapError((error) =>
              [
                "CONNECT_CANCELLED",
                "DESKTOP_BRIDGE_UNREACHABLE",
                "TIMEOUT",
                "HELPER_DISCONNECTED",
                "OUTCOME_UNKNOWN",
              ].includes(error.code)
                ? uncertain()
                : error,
            ),
          );
          yield* verify.pipe(Effect.mapError(uncertain));
          if (result.launched !== true) return yield* uncertain();
          if (!bind) return { launched: true, bound: false };
          const identity = { bundleId: app.bundleId, pid: result.pid };
          if (
            !result.bound ||
            result.bundleId !== app.bundleId ||
            !Number.isSafeInteger(result.pid) ||
            result.pid <= 0 ||
            !Number.isSafeInteger(result.windowId) ||
            result.windowId <= 0 ||
            typeof result.title !== "string"
          ) {
            if (
              result.reason === "MULTIPLE_WINDOWS" &&
              result.bundleId === app.bundleId &&
              Number.isSafeInteger(result.pid)
            )
              return {
                launched: true,
                bound: false,
                reason: "MULTIPLE_WINDOWS",
                ...identity,
                appName: app.appName,
              };
            return { launched: true, bound: false, reason: "UNBOUND" };
          }
          const { windowId, title } = result;
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const reg = yield* postBridge<RegisteredWindow>("/v1/grants/register", {
                caller,
                kind: "app",
                pickerId,
                windowId,
                bundleId: app.bundleId,
                ...(reuse
                  ? { threadToken: reuse.token }
                  : automatic
                    ? { automatic: true }
                    : { remember: "local" }),
                once: false,
                confirmWindow: true,
                ...confirmation,
                targetLabel: app.appName,
                agentLabel: entry.request.agentLabel,
                leaseMs: LEASE_TTL_MS,
              }).pipe(Effect.mapError(uncertain));
              const final = yield* verify.pipe(Effect.result);
              if (
                final._tag === "Failure" ||
                !valid() ||
                (reuse && reg.threadToken !== reuse.token)
              ) {
                yield* postBridge("/v1/grants/revoke", {
                  grantId: reg.grantId,
                  reason: "USER_STOPPED",
                }).pipe(Effect.ignore);
                return yield* uncertain();
              }
              pruneExitedWindows(reg);
              const launchedGrant: TrackedGrant = {
                automatic,
                grantId: reg.grantId,
                kind: "app",
                caller,
                agentLabel: entry.request.agentLabel,
                targetLabel: app.appName,
                bundleId: app.bundleId,
                inspection: {
                  pid: result.pid,
                  windowId,
                  operation: access,
                  ...(reg.threadToken ? { threadToken: reg.threadToken } : {}),
                },
                status: "active",
                allowOnce: false,
                allowOnceClaimed: false,
                lastActionSeq: 0,
                expiresAtMs: reg.expiresAtMs ?? Date.now() + LEASE_TTL_MS,
              };
              recordWindowsApproval(launchedGrant, app.publisher, true);
              grantsById.set(reg.grantId, launchedGrant);
              threadsWithOverlay.add(caller.threadId);
              return {
                launched: true,
                bound: true,
                ...(result.disabled === true ? { disabled: true } : {}),
                ...identity,
                windowId,
                title,
                grantId: reg.grantId,
              };
            }),
          );
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              controller.abort();
              pendingApprovals.delete(requestId);
              yield* postBridge("/v1/computer/cancel_picker", { caller, pickerId }).pipe(
                Effect.ignore,
              );
              yield* publishStatus;
            }),
          ),
        );
      });

    const listApps: ComputerControlServiceShape["listApps"] = (scope, input) =>
      Effect.gen(function* () {
        if (isWindows) {
          const settings = yield* inspectionSettings;
          if (!inspectionAvailable || !settings.enableWindowsAppInspection)
            return yield* inspectionError("Windows inspection is off.", "COMPUTER_USE_DISABLED");
          const caller = toDesktopCaller(scope);
          const epoch = stopAllEpoch;
          if (
            (input.includeInstalled !== undefined || input.query !== undefined) &&
            (!enabled?.launch || !settings.enableWindowsAppLaunch)
          )
            return yield* inspectionError(
              "Windows launch discovery is off.",
              "COMPUTER_USE_DISABLED",
            );
          const installed =
            input.includeInstalled || input.query !== undefined
              ? (yield* postBridge<{ apps: InstalledApp[] }>("/v1/computer/installed_apps", {
                  caller,
                  ...(input.query ? { query: input.query } : {}),
                })).apps
              : undefined;
          const result = yield* postBridge<{
            apps: { bundleId: string; blockId?: string; pid: number; publisher: string }[];
          }>("/v1/computer/apps", { caller });
          const apps: Record<string, unknown>[] = [];
          for (const { blockId: key, ...app } of result.apps) {
            if (
              settings.windowsBlockedApps.some(
                (b) => b.bundleId === app.bundleId || b.bundleId === key,
              )
            )
              continue;
            const row: Record<string, unknown> = { ...app, approved: false };
            apps.push(row);
            if (
              settings.computerAppApprovalMode !== "always" &&
              !savedWindowsApp(settings, app.bundleId, app.publisher)
            )
              continue;
            if (
              [...grantsById.values()].some(
                (g) =>
                  g.bundleId === app.bundleId &&
                  sameDesktopCaller(g.caller, caller) &&
                  g.status === "paused",
              )
            )
              continue;
            const listed = yield* postBridge<{ windows: unknown[]; publisher: string }>(
              "/v1/computer/app_windows",
              {
                caller,
                bundleId: app.bundleId,
                pid: app.pid,
                operation: "snapshot",
                listOnly: true,
              },
            ).pipe(Effect.result);
            if (listed._tag === "Success" && listed.success.publisher === app.publisher) {
              row.approved = true;
              row.windows = listed.success.windows;
            }
          }
          const current = yield* inspectionSettings;
          if (
            epoch !== stopAllEpoch ||
            !current.enableWindowsAppInspection ||
            apps.some(
              (app) =>
                app.approved &&
                current.computerAppApprovalMode !== "always" &&
                !savedWindowsApp(current, String(app.bundleId), String(app.publisher)),
            )
          )
            return yield* inspectionError("Window access changed.", "GRANT_REVOKED");
          if (installed && (!enabled?.launch || !current.enableWindowsAppLaunch))
            return yield* inspectionError("Launch stopped.", "USER_STOPPED");
          return {
            apps,
            ...(installed
              ? {
                  installedApps: installed
                    .filter((app) => !launchBlocked(settings, app) && !launchBlocked(current, app))
                    .map(({ launchId, bundleId, appName, publisher, resolvedTarget, source }) => ({
                      launchId,
                      bundleId,
                      appName,
                      publisher,
                      source,
                      resolvedTarget: resolvedTarget.split(/[\\/]/u).pop(),
                    })),
                }
              : {}),
          };
        }
        yield* requireNativeApps;
        const settings = yield* settingsService.getSettings.pipe(
          Effect.mapError(
            (err) =>
              new ComputerControlError({
                code: "SETTINGS_UNAVAILABLE",
                detail: err.message,
                retryable: false,
              }),
          ),
        );
        if (!supportsNativeApps || !settings.enableComputerUse) {
          return yield* new ComputerControlError({
            code: "COMPUTER_USE_DISABLED",
            detail:
              "Mac app control is turned off. Ask the user to turn on Control Mac apps in Settings -> Computer & Chrome.",
            retryable: false,
          });
        }
        return yield* postBridge<Record<string, unknown>>("/v1/computer/apps", {
          caller: toDesktopCaller(scope),
          ...(input.includeHidden !== undefined ? { includeHidden: input.includeHidden } : {}),
        });
      });

    const snapshotWindow: ComputerControlServiceShape["snapshotWindow"] = (scope, input) =>
      isWindows
        ? inspectWindow<Record<string, unknown>>(scope, input, "snapshot")
        : input.windowId === undefined
          ? Effect.fail(
              new ComputerControlError({
                code: "INVALID_REQUEST",
                detail: "Mac windows require a windowId.",
                retryable: false,
              }),
            )
          : withAppGrant(scope, input.bundleId, input.reason, (grant) =>
              Effect.gen(function* () {
                recordGrantActivity(
                  grant,
                  "background",
                  input.ocr === true ? "Reading window with OCR" : "Reading window",
                );
                yield* publishStatus;
                return yield* postBridge<Record<string, unknown>>("/v1/computer/snapshot", {
                  grantId: grant.grantId,
                  caller: grant.caller,
                  params: {
                    bundleId: grant.bundleId,
                    pid: input.pid,
                    windowId: input.windowId,
                    ...(input.ocr !== undefined ? { includeOcr: input.ocr } : {}),
                    ...(input.maxNodes !== undefined ? { maxNodes: input.maxNodes } : {}),
                  },
                });
              }),
            );

    const screenshotWindow: ComputerControlServiceShape["screenshotWindow"] = (scope, input) =>
      isWindows
        ? inspectWindow<{
            mimeType: string;
            base64: string;
            width: number;
            height: number;
            logicalWidth: number;
            logicalHeight: number;
            scale: number;
          }>(scope, input, "screenshot")
        : input.windowId === undefined
          ? Effect.fail(
              new ComputerControlError({
                code: "INVALID_REQUEST",
                detail: "Mac windows require a windowId.",
                retryable: false,
              }),
            )
          : withAppGrant(scope, input.bundleId, input.reason, (grant) =>
              Effect.gen(function* () {
                recordGrantActivity(grant, "background", "Capturing window screenshot");
                yield* publishStatus;
                return yield* postBridge<{
                  readonly mimeType: string;
                  readonly base64: string;
                  readonly width: number;
                  readonly height: number;
                  readonly logicalWidth: number;
                  readonly logicalHeight: number;
                  readonly scale: number;
                }>("/v1/computer/screenshot", {
                  grantId: grant.grantId,
                  caller: grant.caller,
                  params: {
                    bundleId: grant.bundleId,
                    pid: input.pid,
                    windowId: input.windowId,
                    ...(input.crop !== undefined ? { crop: input.crop } : {}),
                  },
                });
              }),
            );

    const runWindowsAction: ComputerControlServiceShape["runComputerAction"] = (
      scope,
      action,
      input,
    ) => {
      const { grantId, pid, windowId, actionLabel: _, ...params } = input.params;
      if (
        typeof pid !== "number" ||
        typeof windowId !== "number" ||
        (grantId !== undefined && typeof grantId !== "string") ||
        !validWindowsAction(action, input.params, enabled?.foreground === true)
      )
        return Effect.fail(inspectionError("Unsupported Windows action.", "UNSUPPORTED_ACTION"));
      if (isWindowsOcrRef(params.ref) && params.mode !== "foreground")
        return Effect.fail(
          inspectionError("OCR refs require explicit foreground control.", "NEEDS_FOREGROUND"),
        );
      const label = {
        click: "Clicking a control",
        type: "Filling a field",
        scroll: "Scrolling",
        drag: "Dragging in the window",
        press: "Pressing " + String(params.key),
        app:
          params.action === "menu"
            ? "Choosing menu item"
            : params.action === "restore"
              ? "Restoring the window"
              : "Focusing the window",
      }[action];
      return inspectWindow(
        scope,
        { bundleId: input.bundleId, pid, windowId, grantId, mutation: { action, label, params } },
        params.mode === "foreground" ? "foreground" : "interact",
      );
    };
    const runComputerAction: ComputerControlServiceShape["runComputerAction"] = (
      scope,
      action,
      input,
    ) =>
      isWindows
        ? runWindowsAction(scope, action, input)
        : withAppGrant(scope, input.bundleId, input.reason, (grant) =>
            Effect.gen(function* () {
              const initial = describeComputerAction(action, input.params);
              const actionSeq = recordGrantActivity(grant, initial.mode, initial.label);
              yield* publishStatus;
              const result = yield* postBridge<Record<string, unknown>>("/v1/computer/action", {
                grantId: grant.grantId,
                caller: grant.caller,
                action,
                params: {
                  ...input.params,
                  bundleId: grant.bundleId,
                },
              });
              // Refine background/foreground mode from the actual execution mode reported by Swift
              // (e.g. an AX click that fell back to foreground CGEvent), only if no newer action
              // has superseded this one on the same grant.
              if (typeof result.mode === "string") {
                const actualMode: ComputerControlMode =
                  result.mode === "foreground_cgevent"
                    ? "foreground"
                    : result.mode === "background_ax"
                      ? "background"
                      : initial.mode;
                if (
                  grantsById.get(grant.grantId) === grant &&
                  grant.lastActionSeq === actionSeq &&
                  actualMode !== grant.lastMode
                ) {
                  grant.lastMode = actualMode;
                  yield* publishStatus;
                }
              }
              return result;
            }),
          );

    const connectChromeTab: ComputerControlServiceShape["connectChromeTab"] = (scope, input) =>
      Effect.gen(function* () {
        const epochAtStart = stopAllEpoch;
        const settings = yield* settingsService.getSettings.pipe(
          Effect.mapError(
            (err) =>
              new ComputerControlError({
                code: "SETTINGS_UNAVAILABLE",
                detail: err.message,
                retryable: false,
              }),
          ),
        );
        if (!settings.enableChromeControl) {
          return yield* new ComputerControlError({
            code: "CHROME_CONTROL_DISABLED",
            detail: browserDisabledDetail,
            retryable: false,
          });
        }

        const blockedSet = new Set(settings.computerBlockedApps.map(normalizeBundleId));
        if (input.browserId !== undefined) {
          const requestedBrowserBundle = browserBundleIdFor(input.browserId);
          if (requestedBrowserBundle !== undefined && blockedSet.has(requestedBrowserBundle)) {
            return yield* new ComputerControlError({
              code: "TARGET_BLOCKED",
              detail: `Browser '${requestedBrowserBundle}' is blocked in Settings -> Computer & Chrome.`,
              retryable: false,
            });
          }
        }

        if (!bridgeAvailable) {
          return yield* new ComputerControlError({
            code: "DESKTOP_BRIDGE_UNAVAILABLE",
            detail:
              "Native computer use and real Chrome control are only available when running inside the Threadlines desktop app on this computer.",
            retryable: false,
          });
        }
        // On a cold start the user may never have opened Settings. Name the
        // browser that will actually prompt, including an Edge-only desktop.
        if (!supportsNativeApps && input.browserId === undefined) yield* refreshProbes;
        const connectSessionLive = yield* registry.isLive(scope.sessionKey, scope.generation);
        if (stopAllEpoch !== epochAtStart || !connectSessionLive) {
          return yield* new ComputerControlError({
            code: stopAllEpoch !== epochAtStart ? "USER_STOPPED" : "SESSION_STOPPED",
            detail:
              stopAllEpoch !== epochAtStart
                ? "Stopped by the user."
                : "The agent session stopped before Chrome tab approval started.",
            retryable: false,
          });
        }

        const caller = toDesktopCaller(scope);
        const requestId = `ctab_${crypto.randomBytes(10).toString("hex")}`;
        const deferred = yield* Deferred.make<PendingApprovalOutcome>();
        const connectAbort = new AbortController();
        const activeRefreshAborts = new Set<AbortController>();
        const connectingBrowserLabel =
          input.browserId !== undefined
            ? (probeCache.chromeBrowsers.find((b) => b.id === input.browserId)?.label ??
              CHROME_BROWSER_LABELS[input.browserId])
            : (probeCache.chromeBrowsers.find(
                (b) => b.status === "ready" && !blockedSet.has(browserBundleIdFor(b.id) ?? ""),
              )?.label ?? (!supportsNativeApps ? "your browser" : "Chrome"));
        const alreadyConnected =
          input.browserId !== undefined
            ? probeCache.connectedChromeBrowsers.some((b) => b.id === input.browserId)
            : probeCache.connectedChromeBrowsers.length > 0;
        const connectingRequest: ComputerApprovalRequest = {
          kind: "chrome_tab",
          requestId,
          threadId: scope.threadId,
          participantId: scope.participantId,
          agentLabel: agentLabelFor(scope),
          phase: "connecting",
          ...(settings.chromeApprovalMode === "always" ? { automatic: true } : {}),
          connectingBrowserLabel,
          tabs: [],
          ...(input.reason !== undefined && input.reason.trim().length > 0
            ? { reason: input.reason.trim() }
            : {}),
          createdAt: new Date().toISOString(),
        };
        const entry: PendingApprovalEntry = {
          automatic: settings.chromeApprovalMode === "always",
          request: connectingRequest,
          caller,
          requestedBrowserId: input.browserId,
          activeRefreshAborts,
          abortConnect: () => {
            connectAbort.abort();
            for (const c of activeRefreshAborts) {
              c.abort();
            }
          },
          resolving: false,
          cancelled: false,
          deferred,
        };

        let connecting = true;
        inFlightChromeConnects.set(requestId, input.browserId);
        let showConnectingLaterFiber: Fiber.Fiber<void, never> | undefined;
        if (!alreadyConnected) {
          // Cold Chrome connect: show "Click Allow in Chrome" BEFORE opening the WebSocket so
          // Threadlines explains Chrome's unnamed "Allow remote debugging?" dialog right away.
          pendingApprovals.set(requestId, entry);
          yield* publishStatus;
        } else {
          // Warm Chrome connect normally returns in milliseconds; only show the connecting cue
          // if Chrome takes >250ms (for example if Chrome restarted and prompted again).
          showConnectingLaterFiber = yield* Effect.sleep(Duration.millis(250)).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                if (connecting && !entry.cancelled) {
                  pendingApprovals.set(requestId, entry);
                  yield* publishStatus;
                }
              }),
            ),
            Effect.forkChild,
          );
        }

        const disconnectUnsharedPicker = (reason: string) =>
          hasOtherPendingChromeApproval(requestId, input.browserId)
            ? Effect.void
            : postBridge<{ readonly connectedBrowsers?: unknown }>("/v1/chrome/disconnect", {
                idleOnly: true,
                ...(input.browserId !== undefined ? { browserId: input.browserId } : {}),
                reason,
              }).pipe(
                Effect.result,
                Effect.map((res) => {
                  if (res._tag === "Success" && Array.isArray(res.success.connectedBrowsers)) {
                    probeCache.connectedChromeBrowsers = asConnectedChromeBrowsers(
                      res.success.connectedBrowsers,
                    );
                  }
                }),
              );

        const tabsOutcome = yield* postBridge<{
          readonly tabs?: unknown;
          readonly connectedBrowsers?: unknown;
        }>(
          "/v1/chrome/tabs",
          {
            ...(entry.automatic ? { automatic: true } : {}),
            ...(input.browserId !== undefined ? { browserId: input.browserId } : {}),
          },
          connectAbort.signal,
        ).pipe(
          Effect.result,
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              connecting = false;
              inFlightChromeConnects.delete(requestId);
              entry.cancelled = true;
              connectAbort.abort();
              if (showConnectingLaterFiber !== undefined) {
                yield* Fiber.interrupt(showConnectingLaterFiber);
              }
              pendingApprovals.delete(requestId);
              yield* disconnectUnsharedPicker("CONNECT_INTERRUPTED");
              yield* publishStatus;
            }),
          ),
        );
        connecting = false;
        inFlightChromeConnects.delete(requestId);
        if (showConnectingLaterFiber !== undefined) {
          yield* Fiber.interrupt(showConnectingLaterFiber);
        }

        if (entry.cancelled) {
          pendingApprovals.delete(requestId);
          if (tabsOutcome._tag === "Success") {
            yield* disconnectUnsharedPicker("CONNECT_CANCELLED");
          }
          yield* publishStatus;
          return yield* new ComputerControlError({
            code: entry.cancelReason?.code ?? "CONNECT_CANCELLED",
            detail: entry.cancelReason?.detail ?? "Chrome connection was cancelled.",
            retryable: false,
          });
        }

        if (tabsOutcome._tag === "Failure") {
          pendingApprovals.delete(requestId);
          yield* publishStatus;
          return yield* tabsOutcome.failure;
        }

        const tabsRes = tabsOutcome.success;
        if (Array.isArray(tabsRes.connectedBrowsers)) {
          probeCache.connectedChromeBrowsers = asConnectedChromeBrowsers(tabsRes.connectedBrowsers);
        }

        const allTabs = asEligibleChromeTabs(tabsRes.tabs);
        const tabs = allTabs.filter((tab) => {
          if (entry.automatic) {
            const validated = validateChromeUrlOnServer(tab.origin, config.port);
            if (
              !validated.ok ||
              validated.origin !== tab.origin ||
              (input.browserId && input.browserId !== tab.browserId)
            )
              return false;
          }
          const browserBundle = browserBundleIdFor(tab.browserId);
          return browserBundle === undefined || !blockedSet.has(browserBundle);
        });
        const allBlocked =
          allTabs.length > 0 &&
          allTabs.every((tab) => blockedSet.has(browserBundleIdFor(tab.browserId) ?? ""));
        // Only the desktop can identify the active tab. Filtering multiple candidates
        // down to one here would silently select a different tab.
        if (entry.automatic && !allBlocked && (allTabs.length !== 1 || tabs.length !== 1)) {
          pendingApprovals.delete(requestId);
          yield* disconnectUnsharedPicker("TAB_REQUIRED");
          yield* publishStatus;
          return yield* new ComputerControlError({
            code: "TAB_REQUIRED",
            detail: "Open or select a web page first, or use chrome_open_tab.",
            retryable: false,
          });
        }
        if (allBlocked) {
          pendingApprovals.delete(requestId);
          yield* disconnectUnsharedPicker("TARGET_BLOCKED");
          yield* publishStatus;
          return yield* new ComputerControlError({
            code: "TARGET_BLOCKED",
            detail:
              "All open Chromium browsers with shareable tabs are blocked in Settings -> Computer & Chrome.",
            retryable: false,
          });
        }

        entry.abortConnect = () => {
          for (const c of activeRefreshAborts) {
            c.abort();
          }
        };
        entry.request = {
          kind: "chrome_tab",
          requestId,
          threadId: scope.threadId,
          participantId: scope.participantId,
          agentLabel: agentLabelFor(scope),
          phase: "selecting",
          tabs,
          ...(input.reason !== undefined && input.reason.trim().length > 0
            ? { reason: input.reason.trim() }
            : {}),
          createdAt: connectingRequest.createdAt,
        };
        yield* requestChromeApproval(entry);

        const decisionOpt = yield* Deferred.await(deferred).pipe(
          Effect.timeoutOption(approvalTimeout),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              entry.cancelled = true;
              entry.abortConnect?.();
              pendingApprovals.delete(requestId);
              yield* disconnectUnsharedPicker("APPROVAL_INTERRUPTED");
              yield* publishStatus;
            }),
          ),
        );
        pendingApprovals.delete(requestId);
        if (decisionOpt._tag === "None") {
          entry.cancelled = true;
          entry.abortConnect?.();
          yield* disconnectUnsharedPicker("APPROVAL_TIMED_OUT");
          yield* publishStatus;
          return yield* new ComputerControlError({
            code: "APPROVAL_TIMED_OUT",
            detail: "Timed out waiting for the user to choose a Chrome tab to share.",
            retryable: true,
          });
        }
        const outcome = decisionOpt.value;
        if (!outcome.approved || outcome.grant === undefined || outcome.tab === undefined) {
          return yield* new ComputerControlError({
            code: outcome.approved ? "ATTACH_FAILED" : outcome.code,
            detail: outcome.approved
              ? "Chrome tab attachment did not return tab metadata."
              : outcome.detail,
            retryable: false,
          });
        }
        return {
          grantId: outcome.grant.grantId,
          browserId: outcome.tab.browserId,
          targetId: outcome.tab.targetId,
          origin: outcome.tab.origin,
          title: outcome.tab.title,
          sanitizedUrl: outcome.tab.sanitizedUrl,
        };
      });

    const requestChromeRedirectFollow = (
      scope: McpInvocationScope,
      input: {
        readonly redirect: DesktopChromeRedirectPayload;
        readonly allowOnce: boolean;
        readonly epochAtStart: number;
      },
    ): Effect.Effect<
      {
        readonly grant: TrackedGrant;
        readonly tab: EligibleChromeTabSummary;
        readonly documentGeneration?: number | undefined;
      },
      ComputerControlError
    > =>
      Effect.gen(function* () {
        const settings = yield* settingsService.getSettings.pipe(
          Effect.orElseSucceed(() => ({
            enableChromeControl: false,
            computerBlockedApps: [] as ReadonlyArray<string>,
          })),
        );
        const blockedSet = new Set(settings.computerBlockedApps.map(normalizeBundleId));
        const browserBundle = browserBundleIdFor(input.redirect.browserId);
        const sessionLive = yield* registry.isLive(scope.sessionKey, scope.generation);
        if (
          !settings.enableChromeControl ||
          stopAllEpoch !== input.epochAtStart ||
          !sessionLive ||
          (browserBundle !== undefined && blockedSet.has(browserBundle))
        ) {
          return yield* new ComputerControlError({
            code: "ORIGIN_CHANGED",
            detail:
              "The Chrome tab navigated to a different origin, so Threadlines released control and left the tab open.",
            retryable: false,
          });
        }

        const caller = toDesktopCaller(scope);
        const requestId = `credir_${crypto.randomBytes(10).toString("hex")}`;
        const deferred = yield* Deferred.make<PendingApprovalOutcome>();
        const redirectRequest: ComputerChromeRedirectApprovalRequest = {
          kind: "chrome_redirect",
          requestId,
          threadId: scope.threadId,
          participantId: scope.participantId,
          agentLabel: agentLabelFor(scope),
          browserId: input.redirect.browserId,
          browserLabel: input.redirect.browserLabel,
          fromOrigin: input.redirect.fromOrigin,
          toOrigin: input.redirect.toOrigin,
          toDisplayUrl: input.redirect.toDisplayUrl,
          createdAt: new Date().toISOString(),
        };
        const entry: PendingApprovalEntry = {
          automatic: "chromeApprovalMode" in settings && settings.chromeApprovalMode === "always",
          request: redirectRequest,
          caller,
          requestedBrowserId: input.redirect.browserId,
          redirectTargetId: input.redirect.targetId,
          redirectAllowOnce: input.allowOnce,
          abortConnect: () => undefined,
          resolving: false,
          cancelled: false,
          deferred,
        };
        const disconnectUnsharedRedirect = (disconnectReason: string) =>
          hasOtherPendingChromeApproval(requestId, input.redirect.browserId)
            ? Effect.void
            : postBridge<{ readonly connectedBrowsers?: unknown }>("/v1/chrome/disconnect", {
                idleOnly: true,
                browserId: input.redirect.browserId,
                reason: disconnectReason,
              }).pipe(
                Effect.result,
                Effect.map((res) => {
                  if (res._tag === "Success" && Array.isArray(res.success.connectedBrowsers)) {
                    probeCache.connectedChromeBrowsers = asConnectedChromeBrowsers(
                      res.success.connectedBrowsers,
                    );
                  }
                }),
              );

        yield* requestChromeApproval(entry);

        const decisionOpt = yield* Deferred.await(deferred).pipe(
          Effect.timeoutOption(approvalTimeout),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              entry.cancelled = true;
              entry.abortConnect?.();
              pendingApprovals.delete(requestId);
              yield* disconnectUnsharedRedirect("APPROVAL_INTERRUPTED");
              yield* publishStatus;
            }),
          ),
        );
        pendingApprovals.delete(requestId);
        if (decisionOpt._tag === "None") {
          entry.cancelled = true;
          entry.abortConnect?.();
          yield* disconnectUnsharedRedirect("APPROVAL_TIMED_OUT");
          yield* publishStatus;
          return yield* new ComputerControlError({
            code: "ORIGIN_CHANGED",
            detail:
              "The Chrome tab navigated to a different origin and redirect confirmation timed out. The tab was left open.",
            retryable: false,
          });
        }
        const outcome = decisionOpt.value;
        if (!outcome.approved || outcome.grant === undefined || outcome.tab === undefined) {
          return yield* new ComputerControlError({
            code: "ORIGIN_CHANGED",
            detail:
              "The Chrome tab navigated to a different origin, so Threadlines released control and left the tab open.",
            retryable: false,
          });
        }
        return {
          grant: outcome.grant,
          tab: outcome.tab,
          ...(outcome.documentGeneration !== undefined
            ? { documentGeneration: outcome.documentGeneration }
            : {}),
        };
      });

    const openChromeTab: ComputerControlServiceShape["openChromeTab"] = (scope, input) =>
      Effect.gen(function* () {
        const epochAtStart = stopAllEpoch;
        const settings = yield* settingsService.getSettings.pipe(
          Effect.mapError(
            (err) =>
              new ComputerControlError({
                code: "SETTINGS_UNAVAILABLE",
                detail: err.message,
                retryable: false,
              }),
          ),
        );
        if (!settings.enableChromeControl) {
          return yield* new ComputerControlError({
            code: "CHROME_CONTROL_DISABLED",
            detail: browserDisabledDetail,
            retryable: false,
          });
        }

        const validatedUrl = validateChromeUrlOnServer(input.url, config.port);
        if (!validatedUrl.ok) {
          return yield* new ComputerControlError({
            code: validatedUrl.code,
            detail: validatedUrl.detail,
            retryable: false,
          });
        }

        const blockedSet = new Set(settings.computerBlockedApps.map(normalizeBundleId));
        if (input.browserId !== undefined) {
          const requestedBrowserBundle = browserBundleIdFor(input.browserId);
          if (requestedBrowserBundle !== undefined && blockedSet.has(requestedBrowserBundle)) {
            return yield* new ComputerControlError({
              code: "TARGET_BLOCKED",
              detail: `Browser '${requestedBrowserBundle}' is blocked in Settings -> Computer & Chrome.`,
              retryable: false,
            });
          }
        }
        const blockedBrowserIds = ALL_CHROME_BROWSER_IDS.filter((id) => {
          const bundle = browserBundleIdFor(id);
          return bundle !== undefined && blockedSet.has(bundle);
        });

        if (!bridgeAvailable) {
          return yield* new ComputerControlError({
            code: "DESKTOP_BRIDGE_UNAVAILABLE",
            detail:
              "Native computer use and real Chrome control are only available when running inside the Threadlines desktop app on this computer.",
            retryable: false,
          });
        }

        // Fast non-connecting preflight: validates against desktop's full dynamic Threadlines
        // excluded-origin list and picks the target browser (warm connected browser first).
        const preflight = yield* postBridge<{
          readonly url?: string;
          readonly origin?: string;
          readonly displayUrl?: string;
          readonly browserId?: ChromeBrowserId;
          readonly browserLabel?: string;
          readonly alreadyConnected?: boolean;
          readonly connectedBrowsers?: unknown;
        }>("/v1/chrome/prepare-open", {
          url: validatedUrl.url,
          ...(input.browserId !== undefined ? { browserId: input.browserId } : {}),
          ...(blockedBrowserIds.length > 0 ? { blockedBrowserIds } : {}),
          connect: false,
        });
        if (Array.isArray(preflight.connectedBrowsers)) {
          probeCache.connectedChromeBrowsers = asConnectedChromeBrowsers(
            preflight.connectedBrowsers,
          );
        }

        // Re-check Stop all and session liveness after async preflight so a Stop all arriving
        // mid-preflight cannot be bypassed by starting a fresh Chrome connection or approval card.
        const sessionLiveAfterPreflight = yield* registry.isLive(
          scope.sessionKey,
          scope.generation,
        );
        if (stopAllEpoch !== epochAtStart || !sessionLiveAfterPreflight) {
          return yield* new ComputerControlError({
            code: stopAllEpoch !== epochAtStart ? "USER_STOPPED" : "SESSION_STOPPED",
            detail:
              stopAllEpoch !== epochAtStart
                ? "Stopped by the user."
                : "The agent session stopped before Chrome tab approval started.",
            retryable: false,
          });
        }

        const resolvedBrowserId: ChromeBrowserId =
          preflight.browserId ?? input.browserId ?? "chrome";
        const resolvedBrowserLabel =
          (typeof preflight.browserLabel === "string" && preflight.browserLabel.trim().length > 0
            ? preflight.browserLabel.trim()
            : undefined) ??
          probeCache.chromeBrowsers.find((b) => b.id === resolvedBrowserId)?.label ??
          CHROME_BROWSER_LABELS[resolvedBrowserId];
        const resolvedUrl =
          typeof preflight.url === "string" && preflight.url.trim().length > 0
            ? preflight.url.trim()
            : validatedUrl.url;
        const resolvedOrigin =
          typeof preflight.origin === "string" && preflight.origin.trim().length > 0
            ? preflight.origin.trim()
            : validatedUrl.origin;
        const resolvedDisplayUrl =
          typeof preflight.displayUrl === "string" && preflight.displayUrl.trim().length > 0
            ? preflight.displayUrl.trim()
            : validatedUrl.displayUrl;
        const alreadyConnected =
          preflight.alreadyConnected === true ||
          probeCache.connectedChromeBrowsers.some((b) => b.id === resolvedBrowserId);

        const resolvedBrowserBundle = browserBundleIdFor(resolvedBrowserId);
        if (resolvedBrowserBundle !== undefined && blockedSet.has(resolvedBrowserBundle)) {
          return yield* new ComputerControlError({
            code: "TARGET_BLOCKED",
            detail: `Browser '${resolvedBrowserBundle}' is blocked in Settings -> Computer & Chrome.`,
            retryable: false,
          });
        }

        const caller = toDesktopCaller(scope);
        const requestId = `copen_${crypto.randomBytes(10).toString("hex")}`;
        const deferred = yield* Deferred.make<PendingApprovalOutcome>();
        const connectAbort = new AbortController();
        const reason =
          input.reason !== undefined && input.reason.trim().length > 0
            ? input.reason.trim()
            : undefined;
        const createdAt = new Date().toISOString();
        const connectingRequest: ComputerChromeOpenTabApprovalRequest = {
          kind: "chrome_open_tab",
          requestId,
          threadId: scope.threadId,
          participantId: scope.participantId,
          agentLabel: agentLabelFor(scope),
          phase: "connecting",
          ...(settings.chromeApprovalMode === "always" ? { automatic: true } : {}),
          connectingBrowserLabel: resolvedBrowserLabel,
          browserId: resolvedBrowserId,
          browserLabel: resolvedBrowserLabel,
          url: resolvedUrl,
          origin: resolvedOrigin,
          displayUrl: resolvedDisplayUrl,
          ...(reason !== undefined ? { reason } : {}),
          createdAt,
        };
        const entry: PendingApprovalEntry = {
          automatic: settings.chromeApprovalMode === "always",
          request: connectingRequest,
          caller,
          requestedBrowserId: resolvedBrowserId,
          abortConnect: () => connectAbort.abort(),
          resolving: false,
          cancelled: false,
          deferred,
        };

        const disconnectUnsharedChrome = (disconnectReason: string) =>
          hasOtherPendingChromeApproval(requestId, resolvedBrowserId)
            ? Effect.void
            : postBridge<{ readonly connectedBrowsers?: unknown }>("/v1/chrome/disconnect", {
                idleOnly: true,
                browserId: resolvedBrowserId,
                reason: disconnectReason,
              }).pipe(
                Effect.result,
                Effect.map((res) => {
                  if (res._tag === "Success" && Array.isArray(res.success.connectedBrowsers)) {
                    probeCache.connectedChromeBrowsers = asConnectedChromeBrowsers(
                      res.success.connectedBrowsers,
                    );
                  }
                }),
              );

        let connecting = true;
        inFlightChromeConnects.set(requestId, resolvedBrowserId);
        let showConnectingLaterFiber: Fiber.Fiber<void, never> | undefined;
        if (!alreadyConnected) {
          pendingApprovals.set(requestId, entry);
          yield* publishStatus;
        } else {
          showConnectingLaterFiber = yield* Effect.sleep(Duration.millis(250)).pipe(
            Effect.andThen(
              Effect.gen(function* () {
                if (connecting && !entry.cancelled) {
                  pendingApprovals.set(requestId, entry);
                  yield* publishStatus;
                }
              }),
            ),
            Effect.forkChild,
          );
        }

        const connectOutcome = yield* postBridge<{ readonly connectedBrowsers?: unknown }>(
          "/v1/chrome/prepare-open",
          {
            url: resolvedUrl,
            browserId: resolvedBrowserId,
            ...(blockedBrowserIds.length > 0 ? { blockedBrowserIds } : {}),
            connect: true,
          },
          connectAbort.signal,
        ).pipe(
          Effect.result,
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              connecting = false;
              inFlightChromeConnects.delete(requestId);
              entry.cancelled = true;
              connectAbort.abort();
              if (showConnectingLaterFiber !== undefined) {
                yield* Fiber.interrupt(showConnectingLaterFiber);
              }
              pendingApprovals.delete(requestId);
              yield* disconnectUnsharedChrome("CONNECT_INTERRUPTED");
              yield* publishStatus;
            }),
          ),
        );
        connecting = false;
        inFlightChromeConnects.delete(requestId);
        if (showConnectingLaterFiber !== undefined) {
          yield* Fiber.interrupt(showConnectingLaterFiber);
        }

        if (entry.cancelled) {
          pendingApprovals.delete(requestId);
          if (connectOutcome._tag === "Success") {
            yield* disconnectUnsharedChrome("CONNECT_CANCELLED");
          }
          yield* publishStatus;
          return yield* new ComputerControlError({
            code: entry.cancelReason?.code ?? "CONNECT_CANCELLED",
            detail: entry.cancelReason?.detail ?? "Chrome connection was cancelled.",
            retryable: false,
          });
        }

        if (connectOutcome._tag === "Failure") {
          pendingApprovals.delete(requestId);
          yield* publishStatus;
          return yield* connectOutcome.failure;
        }

        if (Array.isArray(connectOutcome.success.connectedBrowsers)) {
          probeCache.connectedChromeBrowsers = asConnectedChromeBrowsers(
            connectOutcome.success.connectedBrowsers,
          );
        }

        const latestSettings = yield* settingsService.getSettings.pipe(
          Effect.orElseSucceed(() => ({
            enableChromeControl: false,
            computerBlockedApps: [] as ReadonlyArray<string>,
          })),
        );
        const latestBlocked = new Set(latestSettings.computerBlockedApps.map(normalizeBundleId));
        const sessionLiveAfterConnect = yield* registry.isLive(scope.sessionKey, scope.generation);
        if (
          stopAllEpoch !== epochAtStart ||
          !sessionLiveAfterConnect ||
          !latestSettings.enableChromeControl ||
          (resolvedBrowserBundle !== undefined && latestBlocked.has(resolvedBrowserBundle))
        ) {
          const abortCode =
            stopAllEpoch !== epochAtStart
              ? "USER_STOPPED"
              : !sessionLiveAfterConnect
                ? "SESSION_STOPPED"
                : !latestSettings.enableChromeControl
                  ? "CHROME_CONTROL_DISABLED"
                  : "TARGET_BLOCKED";
          pendingApprovals.delete(requestId);
          yield* disconnectUnsharedChrome(abortCode);
          yield* publishStatus;
          return yield* new ComputerControlError({
            code: abortCode,
            detail:
              abortCode === "USER_STOPPED"
                ? "Stopped by the user."
                : abortCode === "SESSION_STOPPED"
                  ? "The agent session stopped before Chrome tab approval started."
                  : abortCode === "TARGET_BLOCKED"
                    ? `Browser '${resolvedBrowserBundle}' is blocked in Settings -> Computer & Chrome.`
                    : "Real Chrome control is turned off in Settings -> Computer & Chrome.",
            retryable: false,
          });
        }

        entry.abortConnect = () => undefined;
        entry.request = {
          kind: "chrome_open_tab",
          requestId,
          threadId: scope.threadId,
          participantId: scope.participantId,
          agentLabel: agentLabelFor(scope),
          phase: "confirming",
          browserId: resolvedBrowserId,
          browserLabel: resolvedBrowserLabel,
          url: resolvedUrl,
          origin: resolvedOrigin,
          displayUrl: resolvedDisplayUrl,
          ...(reason !== undefined ? { reason } : {}),
          createdAt,
        };
        yield* requestChromeApproval(entry);

        const decisionOpt = yield* Deferred.await(deferred).pipe(
          Effect.timeoutOption(approvalTimeout),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              entry.cancelled = true;
              entry.abortConnect?.();
              pendingApprovals.delete(requestId);
              yield* disconnectUnsharedChrome("APPROVAL_INTERRUPTED");
              yield* publishStatus;
            }),
          ),
        );
        pendingApprovals.delete(requestId);
        if (decisionOpt._tag === "None") {
          entry.cancelled = true;
          entry.abortConnect?.();
          yield* disconnectUnsharedChrome("APPROVAL_TIMED_OUT");
          yield* publishStatus;
          return yield* new ComputerControlError({
            code: "APPROVAL_TIMED_OUT",
            detail: `Timed out waiting for user approval to open ${resolvedDisplayUrl} in ${resolvedBrowserLabel}.`,
            retryable: true,
          });
        }
        const outcome = decisionOpt.value;
        if (outcome.approved && outcome.redirectPending !== undefined) {
          const followed = yield* requestChromeRedirectFollow(scope, {
            redirect: outcome.redirectPending,
            allowOnce: outcome.decision === "allow_once",
            epochAtStart,
          });
          return {
            grantId: followed.grant.grantId,
            browserId: followed.tab.browserId,
            targetId: followed.tab.targetId,
            origin: followed.tab.origin,
            title: followed.tab.title,
            sanitizedUrl: followed.tab.sanitizedUrl,
            ...(followed.documentGeneration !== undefined
              ? { documentGeneration: followed.documentGeneration }
              : {}),
          };
        }
        if (!outcome.approved || outcome.grant === undefined || outcome.tab === undefined) {
          return yield* new ComputerControlError({
            code: outcome.approved ? "CHROME_OPEN_TAB_FAILED" : outcome.code,
            detail: outcome.approved
              ? "Opening Chrome tab did not return tab metadata."
              : outcome.detail,
            retryable: false,
          });
        }
        return {
          grantId: outcome.grant.grantId,
          browserId: outcome.tab.browserId,
          targetId: outcome.tab.targetId,
          origin: outcome.tab.origin,
          title: outcome.tab.title,
          sanitizedUrl: outcome.tab.sanitizedUrl,
          ...(outcome.documentGeneration !== undefined
            ? { documentGeneration: outcome.documentGeneration }
            : {}),
        };
      });

    const invokeChromeOp: ComputerControlServiceShape["invokeChromeOp"] = (scope, grantId, op) =>
      Effect.gen(function* () {
        const epochAtStart = stopAllEpoch;
        const settings = yield* settingsService.getSettings.pipe(
          Effect.mapError(
            (err) =>
              new ComputerControlError({
                code: "SETTINGS_UNAVAILABLE",
                detail: err.message,
                retryable: false,
              }),
          ),
        );
        if (!settings.enableChromeControl) {
          return yield* new ComputerControlError({
            code: "CHROME_CONTROL_DISABLED",
            detail: "Real Chrome control is turned off in Settings -> Computer & Chrome.",
            retryable: false,
          });
        }
        const caller = toDesktopCaller(scope);
        const resolvedGrantId = resolveGrantIdForCaller(grantId, caller);
        const opName = typeof op.op === "string" ? op.op : "";
        const blockedSet = new Set(settings.computerBlockedApps.map(normalizeBundleId));

        const completeRedirectFollowOp = (
          oldGrantId: string,
          redirect: DesktopChromeRedirectPayload,
          opPayload: Record<string, unknown>,
          alreadyRevokedBeforeCall: boolean,
          preserveAllowOnce: boolean,
        ): Effect.Effect<Record<string, unknown>, ComputerControlError> =>
          Effect.gen(function* () {
            const followed = yield* requestChromeRedirectFollow(scope, {
              redirect,
              allowOnce: preserveAllowOnce,
              epochAtStart,
            }).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  clearRedirectAliasesForGrant(oldGrantId);
                }),
              ),
            );
            recordRedirectAlias(oldGrantId, followed.grant.grantId, caller);
            if (grantId !== oldGrantId) {
              recordRedirectAlias(grantId, followed.grant.grantId, caller);
            }
            if (opName === "navigate" && !alreadyRevokedBeforeCall) {
              return {
                navigated: true,
                grantId: followed.grant.grantId,
                origin: followed.tab.origin,
                url: followed.tab.sanitizedUrl,
                title: followed.tab.title,
                documentGeneration: followed.documentGeneration ?? 1,
              };
            }
            if (opName === "snapshot" || opName === "screenshot") {
              const followDesc = describeChromeOp(opPayload);
              if (followDesc !== undefined) {
                recordGrantActivity(followed.grant, "background", followDesc);
                yield* publishStatus;
              }
              const readRes = yield* postBridge<Record<string, unknown>>("/v1/chrome/op", {
                grantId: followed.grant.grantId,
                caller,
                op: opPayload,
              });
              return {
                ...readRes,
                grantId: followed.grant.grantId,
                origin: followed.tab.origin,
              };
            }
            return yield* new ComputerControlError({
              code: "STALE_DOCUMENT_REF",
              detail: `The Chrome tab moved to ${followed.tab.origin} and Threadlines followed it (grantId: ${followed.grant.grantId}). Call chrome_snapshot before acting on the new page.`,
              retryable: false,
            });
          });

        const tracked = grantsById.get(resolvedGrantId);
        if (tracked === undefined || tracked.kind !== "chrome_tab") {
          const recentlyEnded = recentlyEndedChromeGrants.get(resolvedGrantId);
          if (
            recentlyEnded !== undefined &&
            Date.now() - recentlyEnded.endedAtMs <= 60_000 &&
            !(recentlyEnded.allowOnce && recentlyEnded.allowOnceClaimed) &&
            sameDesktopCaller(recentlyEnded.caller, caller) &&
            (recentlyEnded.bundleId === undefined || !blockedSet.has(recentlyEnded.bundleId)) &&
            opName !== "release" &&
            opName !== "status"
          ) {
            recentlyEndedChromeGrants.delete(resolvedGrantId);
            const probeRes = yield* postBridgeDetailed<Record<string, unknown>>("/v1/chrome/op", {
              grantId: resolvedGrantId,
              caller,
              op,
            });
            if (!probeRes.ok && probeRes.error.code === "ORIGIN_CHANGED" && probeRes.redirect) {
              return yield* completeRedirectFollowOp(
                resolvedGrantId,
                probeRes.redirect,
                op,
                true,
                recentlyEnded.allowOnce,
              );
            }
            clearRedirectAliasesForGrant(resolvedGrantId);
          }
          return yield* new ComputerControlError({
            code: "GRANT_REVOKED",
            detail: "This Chrome tab grant is no longer active.",
            retryable: false,
          });
        }
        if (!sameDesktopCaller(tracked.caller, caller)) {
          return yield* new ComputerControlError({
            code: "GRANT_MISMATCH",
            detail:
              "This Chrome tab grant belongs to another thread, participant, or desktop launch.",
            retryable: false,
          });
        }
        if (tracked.automatic && settings.chromeApprovalMode !== "always") {
          yield* revokeGrantInternal(resolvedGrantId, "APPROVAL_CHANGED");
          return yield* inspectionError("Tab access ended.", "GRANT_REVOKED");
        }
        if (tracked.bundleId !== undefined && blockedSet.has(tracked.bundleId)) {
          yield* revokeGrantInternal(resolvedGrantId, "TARGET_BLOCKED");
          return yield* new ComputerControlError({
            code: "TARGET_BLOCKED",
            detail: `Browser '${tracked.bundleId}' is blocked in Settings -> Computer & Chrome.`,
            retryable: false,
          });
        }
        // Reject invalid or cross-origin navigate URLs before claiming an allow_once mutation
        // or recording activity so the user's existing grant stays intact.
        let opPayload = op;
        if (opName === "navigate") {
          const validatedNav = validateChromeUrlOnServer(op.url, config.port);
          if (!validatedNav.ok) {
            return yield* new ComputerControlError({
              code: validatedNav.code,
              detail: validatedNav.detail,
              retryable: false,
            });
          }
          if (
            tracked.approvedOrigin !== undefined &&
            validatedNav.origin !== tracked.approvedOrigin
          ) {
            return yield* new ComputerControlError({
              code: "CROSS_ORIGIN_NAVIGATION_BLOCKED",
              detail: `chrome_navigate only allows URLs on the approved origin (${tracked.approvedOrigin}). Call chrome_open_tab to ask the user to open ${validatedNav.origin} in a new tab.`,
              retryable: false,
            });
          }
          opPayload = { op: "navigate", url: validatedNav.url };
        }
        const isMutatingOp =
          opName === "click" ||
          opName === "type" ||
          opName === "press" ||
          opName === "scroll" ||
          opName === "select" ||
          opName === "navigate";
        const shouldAutoRevoke = tracked.allowOnce && isMutatingOp;
        // Atomically claim the single allowed mutation before any async yield so
        // concurrent tool calls cannot send two mutations under one allow_once grant.
        if (shouldAutoRevoke) {
          if (tracked.allowOnceClaimed) {
            return yield* new ComputerControlError({
              code: "GRANT_REVOKED",
              detail: "This one-shot Chrome tab grant has already been used.",
              retryable: false,
            });
          }
          tracked.allowOnceClaimed = true;
        }
        const actionDesc = describeChromeOp(opPayload);
        if (actionDesc !== undefined) {
          recordGrantActivity(tracked, "background", actionDesc);
          yield* publishStatus;
        }
        const opOutcome = yield* postBridgeDetailed<Record<string, unknown>>("/v1/chrome/op", {
          grantId: resolvedGrantId,
          caller,
          op: opPayload,
        }).pipe(
          Effect.ensuring(
            shouldAutoRevoke
              ? revokeGrantInternal(resolvedGrantId, "ALLOW_ONCE_COMPLETED").pipe(
                  Effect.andThen(refreshConnectedChromeBrowsers),
                  Effect.andThen(publishStatus),
                )
              : Effect.void,
          ),
        );

        if (!opOutcome.ok) {
          const err = opOutcome.error;
          if (
            err.code === "GRANT_REVOKED" ||
            err.code === "GRANT_NOT_FOUND" ||
            err.code === "ORIGIN_CHANGED" ||
            err.code === "TAB_DISCONNECTED" ||
            err.code === "CHROME_NAVIGATE_FAILED"
          ) {
            grantsById.delete(resolvedGrantId);
            if (
              err.code === "ORIGIN_CHANGED" &&
              opOutcome.redirect !== undefined &&
              !(tracked.allowOnce && tracked.allowOnceClaimed) &&
              opName !== "release" &&
              opName !== "status"
            ) {
              yield* refreshConnectedChromeBrowsers;
              yield* publishStatus;
              return yield* completeRedirectFollowOp(
                resolvedGrantId,
                opOutcome.redirect,
                opPayload,
                opOutcome.redirect.occurredBeforeOp === true,
                tracked.allowOnce,
              );
            }
            clearRedirectAliasesForGrant(resolvedGrantId);
            yield* refreshConnectedChromeBrowsers;
            yield* publishStatus;
          }
          return yield* err;
        }

        const result = opOutcome.value;
        if (opName === "release") {
          grantsById.delete(resolvedGrantId);
          clearRedirectAliasesForGrant(resolvedGrantId);
          if (Array.isArray(result.connectedBrowsers)) {
            probeCache.connectedChromeBrowsers = asConnectedChromeBrowsers(
              result.connectedBrowsers,
            );
          }
          yield* publishStatus;
        }
        return result;
      });

    const notifyThreadTurnEnded: ComputerControlServiceShape["notifyThreadTurnEnded"] = (
      threadId,
    ) =>
      Effect.gen(function* () {
        if (!bridgeAvailable) return;
        const hadRecentOverlay = threadsWithOverlay.delete(threadId);
        let hasGrantForThread = false;
        const appGrantsToEnd: TrackedGrant[] = [];
        for (const [grantId, grant] of Array.from(grantsById.entries())) {
          if (grant.caller.threadId !== threadId) continue;
          hasGrantForThread = true;
          // Remove live rows before waiting for the desktop to close the pill.
          if (grant.kind === "app") {
            grantsById.delete(grantId);
            if (grant.inspection) endWindowsGrant(grant);
            else rememberEndedAppGrant(grant);
            appGrantsToEnd.push(grant);
          }
        }
        if (appGrantsToEnd.length > 0) {
          yield* publishStatus;
        }
        if (appGrantsToEnd.length > 0) {
          yield* Effect.all(
            appGrantsToEnd.map((grant) =>
              postBridge<{ revoked?: boolean; paused?: boolean; reason?: string }>(
                "/v1/grants/revoke",
                {
                  grantId: grant.grantId,
                  reason: "TURN_ENDED",
                },
              ).pipe(
                Effect.result,
                Effect.map((res) => {
                  // If the desktop already revoked this grant before turn end (for example
                  // via Stop on the floating pill or panic shortcut), drop thread approval too.
                  if (
                    grant.inspection
                      ? res._tag === "Failure" ||
                        res.success.paused ||
                        (!res.success.revoked && res.success.reason !== "TARGET_EXITED")
                      : res._tag === "Success" && res.success.revoked === false
                  ) {
                    dropThreadApprovalForGrant(grant);
                  }
                }),
              ),
            ),
            { concurrency: "unbounded" },
          );
        }
        if (!hadRecentOverlay && !hasGrantForThread) return;
        yield* postBridge("/v1/overlay/thread-idle", {
          threadId,
          ...(isWindows
            ? { endedWindows: appGrantsToEnd.filter((g) => g.inspection).map((g) => g.grantId) }
            : {}),
        }).pipe(Effect.ignore);
      });

    return ComputerControlService.of({
      supportsNativeApps,
      windowsTools: () => enabled,
      unixTools: () => unixEnabled,
      resolveUnixTools,
      getState,
      streamFor,
      respondApproval,
      refreshApprovalTabs,
      pauseGrant,
      stopGrant,
      stopAll,
      disconnectChrome,
      updateAppList,
      notifyThreadTurnEnded,
      listApps,
      launchWindowsApp,
      snapshotWindow,
      screenshotWindow,
      runComputerAction,
      connectChromeTab,
      openChromeTab,
      invokeChromeOp,
    });
  });

export const layer = Layer.effect(ComputerControlService, makeComputerControlService());
