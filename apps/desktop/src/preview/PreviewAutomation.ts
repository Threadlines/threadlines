/**
 * CDP control of preview tabs.
 *
 * Attaches Chrome DevTools Protocol to a preview <webview>'s WebContents. CDP
 * rather than `executeJavaScript` because it operates at the browser level
 * instead of inside the page's JavaScript sandbox: it is unaffected by
 * same-origin policy, and its input events are real ones, so hover, focus and
 * blur behave as they would for a person. Synthetic DOM events would not.
 *
 * Console and failed requests are collected here rather than on demand,
 * because by the time anyone asks, the interesting message has already been
 * printed. The buffers reset on navigation so they describe the current page.
 */

import { readMacScreenLock } from "./macScreenLock.ts";
import { createPreviewClip, drawAppPage } from "./PreviewClip.ts";
import type {
  DesktopPreviewAnnotationMode,
  DesktopPreviewContainerStep,
  DesktopPreviewDiagnostics,
  DesktopPreviewDiagnosticsControlInput,
  DesktopPreviewDrawing,
  DesktopPreviewClickInput,
  DesktopPreviewDragInput,
  DesktopPreviewDragResult,
  DesktopPreviewClip,
  DesktopPreviewFlowEvent,
  DesktopPreviewFlowRecordingResult,
  DesktopPreviewFrameworkHint,
  DesktopPreviewHistoryInfo,
  DesktopPreviewHistoryNavigateInput,
  DesktopPreviewNetworkBodyInput,
  DesktopPreviewNetworkBodyResult,
  DesktopPreviewNetworkRequest,
  DesktopPreviewPickedElement,
  DesktopPreviewPoint,
  DesktopPreviewPickMode,
  DesktopPreviewConsoleEntry,
  DesktopPreviewDialogEvent,
  DesktopPreviewEvaluateInput,
  DesktopPreviewNetworkFailure,
  DesktopPreviewMoveInput,
  DesktopPreviewCertificateUntrusted,
  DesktopPreviewNavigationBlocked,
  DesktopPreviewUserControl,
  DesktopPreviewPressInput,
  DesktopPreviewScrollInput,
  DesktopPreviewSelectInput,
  DesktopPreviewSetDialogResponseInput,
  DesktopPreviewSnapshot,
  DesktopPreviewSnapshotInput,
  DesktopPreviewScreenshot,
  DesktopPreviewScreenshotInput,
  DesktopPreviewStatus,
  DesktopPreviewTarget,
  DesktopPreviewTypeInput,
  DesktopPreviewUploadInput,
  DesktopPreviewLifecycleState,
  DesktopPreviewMemory,
  DesktopPreviewWaitForInput,
  PreviewAutomationTarget,
} from "@threadlines/contracts";
import {
  isBrowserCertificateTrusted,
  isBrowserHostAllowed,
  isPrivateNetworkHost,
  normalizePreviewWaitForTimeoutMs,
  PREVIEW_AGENT_KEYBOARD_HOLD_MS,
  PREVIEW_AGENT_KEYS_DEADLINE_MS,
  withBrowserApproval,
  withTrustedCertificate,
  type BrowserSiteAccess,
} from "@threadlines/shared/preview";
import { randomBytes } from "node:crypto";
import {
  app,
  BrowserWindow,
  nativeImage,
  powerMonitor,
  session,
  webContents,
  type NativeImage,
  type WebContents,
} from "electron";

import { isAppWindow } from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import {
  AGENT_SCREENSHOT_BUDGET_BYTES,
  AGENT_SCREENSHOT_ENCODINGS,
  AGENT_SCREENSHOT_LEGACY_BUDGET_BYTES,
  AGENT_SCREENSHOT_MAX_EDGE,
  AGENT_SCREENSHOT_PNG_ENCODINGS,
  fitScreenshot,
} from "./screenshotFit.ts";
import { cdpKeyPress, toCdpKeyDefinition, toCdpModifierBitmask } from "./keyEvents.ts";
import {
  buildPreviewDialogScript,
  MAX_PREVIEW_DIALOG_EVENTS,
  parsePreviewDialogPayload,
  PREVIEW_DIALOG_BINDING,
  type ArmedPreviewDialogResponse,
} from "./previewDialogScript.ts";
import { parsePasskeyWatchPayload, passkeyTroubleOf } from "./previewPasskeyWatch.ts";
import {
  buildAriaSnapshotScript,
  buildInjectedRuntimeScript,
  buildInstantScrollScript,
  buildLocatorQueryScript,
  buildFindScript,
  buildSelectOptionFunction,
  VISIBLE_FRAME_OWNERS_SCRIPT,
  INJECTED_WORLD_NAME,
  injectedRuntimeReadyExpression,
  type NamedTarget,
} from "./injectedRuntime.ts";
import {
  boundConsoleText,
  extractDiagnosticOrigin,
  isBodyCaptureOriginAllowed,
  isTextLikeMimeType,
  MAX_CONSOLE_ENTRIES,
  MAX_NETWORK_BODY_BYTES,
  MAX_NETWORK_REQUESTS,
  NETWORK_CAPTURE_RESOURCE_BUFFER_BYTES,
  NETWORK_CAPTURE_TOTAL_BUFFER_BYTES,
  sanitizeDiagnosticUrl,
  truncateUtf8Text,
} from "./networkDiagnostics.ts";
import {
  type Affine,
  applyAffine,
  composeAffine,
  frameAffine,
  frameToParentAffine,
  IDENTITY_AFFINE,
} from "./frameAffine.ts";
import { isHostInjectedConsoleEntry } from "./previewConsoleNoise.ts";
import {
  browserIdentity,
  CHILD_TARGET_AUTO_ATTACH,
  followSiteIdentity,
  presentIdentityToChild,
} from "./previewIdentity.ts";
import {
  buildDrawOverlayScript,
  DRAW_OVERLAY_BINDING,
  DRAW_OVERLAY_STASH,
  DRAW_OVERLAY_TEARDOWN_SCRIPT,
  MAX_DRAW_ELEMENTS,
} from "./drawOverlayScript.ts";
import * as PreviewScopes from "./PreviewScopes.ts";
import type { SignInPopupCertificateRefusal } from "./signInPopups.ts";
import { buildRevealElementScript } from "./revealElementScript.ts";
import {
  buildTextReceiverScript,
  isTextReceiver,
  type TextReceiver,
} from "./textReceiverScript.ts";
import {
  buildFlowRecorderScript,
  FLOW_RECORDER_BINDING,
  FLOW_RECORDER_TEARDOWN_SCRIPT,
  FLOW_RECORDER_WORLD_NAME,
  MAX_FLOW_EVENTS,
  parseFlowRecorderPayload,
  toFlowEvent,
} from "./flowRecorderScript.ts";
import {
  buildPickOverlayScript,
  MAX_ANNOTATION_NOTE_CHARS,
  MAX_PICK_ELEMENTS,
  PICK_OVERLAY_BINDING,
  PICK_OVERLAY_STASH,
  PICK_OVERLAY_TEARDOWN_SCRIPT,
} from "./pickOverlayScript.ts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

/** Drag-and-drop and text selection depend on held movement between press and release. */
const DRAG_MOVE_STEPS = 10;

const MAX_NETWORK_FAILURES = 100;
const MAX_TRACKED_REQUEST_URLS = 1000;
const DEFAULT_MAX_SNAPSHOT_CHARS = 350_000;
const MIN_SNAPSHOT_CHARS = 1_000;
const MAX_SNAPSHOT_CHARS = 400_000;
const MAX_FULL_PAGE_HEIGHT_CSS = 12_000;
const MAX_FULL_PAGE_TILES = 8;
const HISTORY_NAVIGATION_TIMEOUT_MS = 15_000;
/** See `sendCommand`: comfortably inside the broker's twenty second deadline. */
const CDP_COMMAND_TIMEOUT = "15 seconds";
const PAGE_DID_NOT_ANSWER = "the page did not answer in time";
/**
 * Said when a capture times out. A capture waits for the page to draw, which
 * it can stop doing while the rest of it still answers; said plainly so the
 * agent does not guess at a reason.
 */
const PAGE_DID_NOT_DRAW =
  "the page did not draw a new picture in time. browser_snapshot and browser_evaluate still work, and a later screenshot may succeed";
/**
 * Said when a capture comes back empty, which Electron does for a page with no
 * size on screen. Refused rather than handed to the agent as a blank image.
 */
const PAGE_HAS_NO_PICTURE =
  "the page has no picture to capture: it has no size on screen right now. browser_snapshot and browser_evaluate still work, and a later screenshot may succeed";
/**
 * Resolves once the page has drawn two more frames: by then whatever changed
 * before it ran (the agent's click, the user's ink) is in the picture a
 * capture copies. Never resolves while the page is not drawing at all.
 */
const NEXT_TWO_FRAMES_SCRIPT =
  "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))";
/**
 * How long a capture may take while the screen is locked. It normally answers
 * in well under a second there too (`drawAppPage`). On a system that draws
 * nothing while locked it would wait until the user is back, so it gives up
 * sooner than usual and says why.
 */
const LOCKED_CAPTURE_TIMEOUT = "3 seconds";
/** Said to the agent as the reason; it reads as "screenshot failed: ...". */
const SCREEN_LOCKED =
  "the screen is locked and the page did not draw, so it cannot be captured. browser_snapshot and browser_evaluate still work, and captures work again once the screen is unlocked";
/**
 * How long an agent's keys wait for the page to take focus. The renderer
 * focuses it straight after sending them, so this is normally one poll.
 */
const PAGE_FOCUS_WAIT_MS = 250;
const PAGE_FOCUS_POLL = "4 millis";
/**
 * How long typing waits for the click before it to put focus in a field. A
 * page may focus its field a moment after the click (a search button that
 * opens the box it then focuses). Together with the wait above this stays well
 * inside the time the page holds the keyboard (PREVIEW_AGENT_KEYS_DEADLINE_MS).
 */
const TEXT_FIELD_WAIT_MS = 400;
const TEXT_FIELD_POLL = "20 millis";
/** How long a page has to select a field's contents before typing gives up. */
const TEXT_FIELD_CLEAR_MS = 200;
const NO_TEXT_FIELD =
  "the click did not put the cursor in a field that takes text, so nothing was typed; aim at the text field itself, or press keys one at a time for a control like a date picker";
/** The CDP object group holding the field an agent left focused in a frame. */
const FRAME_FIELD_OBJECT_GROUP = "threadlines-frame-field";
/**
 * The element holding focus in the document the script runs in, following
 * open shadow roots and the frames it can reach into. A frame it cannot reach
 * into (one from another site) is returned as the frame's element, to be
 * followed through that frame's own session. With `skipOwnDocument`, an
 * element in the script's own document counts as nothing: focus on the top
 * page needs no remembering.
 */
const focusedElementScript = (skipOwnDocument: boolean) => `(() => {
  let element = document.activeElement;
  for (let depth = 0; depth < 16 && element !== null; depth += 1) {
    if (element.shadowRoot && element.shadowRoot.activeElement) {
      element = element.shadowRoot.activeElement;
      continue;
    }
    if (element.tagName !== "IFRAME" && element.tagName !== "FRAME") break;
    let inner = null;
    try {
      inner = element.contentDocument;
    } catch {
      inner = null;
    }
    if (inner === null) return element;
    element = inner.activeElement;
  }
  if (element === null || element === element.ownerDocument.body || element === element.ownerDocument.documentElement) return null;
  return ${skipOwnDocument} && element.ownerDocument === document ? null : element;
})()`;
/**
 * Run on that field. "kept" when it still has focus in its own document, so
 * nothing took it away; "restored" once its frame and then the field are
 * focused again; "gone" when the page no longer has it or will not focus it.
 */
const REFOCUS_FRAME_FIELD_FUNCTION = `function () {
  if (!this.isConnected) return "gone";
  const root = this.getRootNode();
  if (root.activeElement === this) return "kept";
  this.ownerDocument.defaultView.focus();
  this.focus({ preventScroll: true });
  return root.activeElement === this ? "restored" : "gone";
}`;
/** The world the focused field is looked for in, in a frame its parent's script cannot reach. */
const FRAME_FIELD_WORLD_NAME = "threadlines-frame-field";
/** How long one frame gets to say whether it shows the text `waitFor` waits for. */
const FRAME_TEXT_TIMEOUT_MS = 1_000;
/** The world `waitFor` reads a frame's text in. */
const FRAME_TEXT_WORLD_NAME = "threadlines-frame-text";
/** A frame in `Page.getFrameTree`, and the frames inside it. */
interface FrameTreeNode {
  readonly frame?: { readonly id?: string };
  readonly childFrames?: ReadonlyArray<FrameTreeNode>;
}
/** How long keys wait for focus to go back to the field in a frame. */
const FRAME_FIELD_FOCUS_WAIT_MS = 250;
const FRAME_FIELD_FOCUS_LOST =
  "the keyboard focus left the field in the frame the agent was typing in, so nothing was typed; click the field again";
/**
 * An agent's script may wait on purpose (a promise that settles after an
 * animation, a fetch), so it gets nearly all of the broker's deadline.
 */
const AGENT_SCRIPT_TIMEOUT = "18 seconds";
const SCRIPT_DID_NOT_FINISH =
  "the script did not finish within 18 seconds. Split a longer wait over several calls";
/** How deep `routePoint` and `snapshot` follow frames inside frames. */
const MAX_FRAME_DEPTH = 8;
/** A snapshot ref in a frame: `f2e7` is element 7 in frame 2. */
const FRAME_REF = /^f(\d+)e\d+$/;
/**
 * A frame's line in a snapshot: indent, the line up to its attributes' end, and
 * its ref. Fallback text an `<iframe>` carries (`: Loading…`) is dropped when
 * the frame's own content goes under it; a browser never shows that text.
 */
const SNAPSHOT_FRAME_LINE = /^(\s*)(- iframe\b[^\n]*?\[ref=([^\]\s]+)\][^:\n]*)(?::.*)?$/;
/** How many frames a snapshot reads, how long each may take, and how long they may take in all. */
const MAX_SNAPSHOT_FRAMES = 40;
const SNAPSHOT_FRAME_TIMEOUT = "2 seconds";
const SNAPSHOT_FRAMES_BUDGET_MS = 8_000;
/** How long a selector, locator or text may spend looking through frames. */
const FRAME_SEARCH_BUDGET_MS = 5_000;
/** Elements whose content is a frame of its own. */
const FRAME_OWNER_NODE_NAMES = new Set(["IFRAME", "FRAME", "OBJECT", "EMBED", "FENCEDFRAME"]);
/** The world `frameViewportSize` reads in. */
const FRAME_METRICS_WORLD_NAME = "threadlines-frame-metrics";
/** How long one frame gets to answer `routePoint`, and how long it may take in all. */
const FRAME_ROUTE_TIMEOUT = "1 second";
const FRAME_ROUTE_BUDGET = "3 seconds";

/** The session agent input goes to (the page's when undefined) and the page→frame mapping. */
interface FrameRoute {
  readonly sessionId: string | undefined;
  readonly toFrame: Affine;
}

const pageRoute: FrameRoute = { sessionId: undefined, toFrame: IDENTITY_AFFINE };

export class PreviewTargetMissingError extends Schema.TaggedError<PreviewTargetMissingError>()(
  "PreviewTargetMissingError",
  { webContentsId: Schema.Number },
) {
  override get message(): string {
    return `No live preview tab with webContents id ${this.webContentsId}.`;
  }
}

export class PreviewCommandError extends Schema.TaggedError<PreviewCommandError>()(
  "PreviewCommandError",
  { webContentsId: Schema.Number, method: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    const detail =
      this.cause instanceof Error
        ? this.cause.message
        : typeof this.cause === "string"
          ? this.cause
          : String(this.cause);
    return `Preview command ${this.method} failed for webContents ${this.webContentsId}: ${detail}`;
  }
}

export type PreviewAutomationError = PreviewTargetMissingError | PreviewCommandError;

interface TrackedNetworkRequest {
  readonly requestId: string;
  readonly cdpRequestId: string;
  readonly sessionId: string | undefined;
  readonly method: string;
  /** Sanitized URL safe for UI, MCP, and attachments (no userinfo, secret query params, or data: payloads). */
  url: string;
  /** HTTP(S) origin only (no credentials, path, or query) for body capture eligibility checks. */
  origin: string | null;
  /** Document navigation loaderId so main-document requests survive `Page.frameNavigated`. */
  loaderId: string | null;
  resourceType: string;
  status: number | null;
  statusText: string | null;
  mimeType: string | null;
  startedTimestamp: number | null;
  durationMs: number | null;
  encodedBytes: number | null;
  errorText: string | null;
  readonly at: string;
  finished: boolean;
  bodyBuffered: boolean;
}

interface AttachedTab {
  contents: WebContents;
  console: DesktopPreviewConsoleEntry[];
  networkFailures: DesktopPreviewNetworkFailure[];
  /** Bounded chronological ring of allowlisted network requests (never holds POST data or headers). */
  networkRequests: TrackedNetworkRequest[];
  /** `${sessionId ?? ""}:${cdpRequestId}` -> request record. */
  networkByKey: Map<string, TrackedNetworkRequest>;
  /** True only when user or agent explicitly enabled bounded response body buffering. */
  capturingBodies: boolean;
  /** Monotonic id generator for public requestIds across sessions. */
  nextRequestSeq: number;
  /** Child CDP sessions (OOPIFs / workers) where Network.enable is kept in sync. */
  childNetworkSessions: Set<string>;
  /**
   * requestId -> url, because `Network.loadingFailed` reports only the id.
   * Without this a request that fails below HTTP -- DNS, connection refused,
   * blocked -- would be reported as an opaque id instead of an address.
   */
  requestUrls: Map<string, string>;
  controlEpoch: number;
  expectedAgentInputs: Array<{ kind: "mouseDown" | "mouseWheel"; expiresAt: number }>;
  /** Until when the user's keys are kept out of the page; see `agentKeys`. */
  holdUserKeysUntil: number;
  /** Identifies which `agentKeys` loan owns `holdUserKeysUntil` so release is scoped. */
  holdUserKeysToken: number;
  /** Reference count of active element-description calls holding `Accessibility.enable` open. */
  accessibilityUsers: number;
  /** Frame id -> its own CDP session, for frames in other processes; see `routePoint`. */
  frameSessions: Map<string, string>;
  /**
   * For each such session, the frame it is for and that frame's element in
   * the session around it: how a point in the frame maps out to the page.
   */
  sessionOwners: Map<string, SessionOwner>;
  /**
   * The page's frames by the number their snapshot refs carry (`f2e7` is in
   * frame 2), as the last snapshot found them; see `frameNumberingOf` for how
   * numbers are given.
   */
  framesByOrdinal: Map<number, InjectedFrame>;
  /** True once `Page.enable` has succeeded on this debugger attachment. */
  pageDomainEnabled: boolean;
  /** Cached top-level frame id for this debugger attachment; updated on navigation. */
  mainFrameId: string | undefined;
  dispose: () => void;
}

/**
 * A frame the element engine runs in: its id, the session that reaches it (the
 * page's when undefined), and the number its snapshot refs carry.
 */
interface InjectedFrame {
  readonly sessionId: string | undefined;
  readonly frameId: string;
  readonly ordinal: number;
}

interface SessionOwner {
  readonly frameId: string;
  readonly parentSessionId: string | undefined;
  readonly ownerBackendNodeId: number;
}

/** A frame element, and the frame in it with the session that reaches that frame. */
interface FrameOwner {
  readonly sessionId: string | undefined;
  readonly frameId: string;
  readonly ownerBackendNodeId: number;
}

/** Whether a page in this state runs normally, with focus emulated. */
const runsInFull = (state: DesktopPreviewLifecycleState): boolean =>
  state === "active" || state === "working";

/** What a named target that matched nothing says, in the page or its frames. */
const namedTargetMissing = (target: NamedTarget): string =>
  "selector" in target
    ? `no element matches selector ${JSON.stringify(target.selector)} in the page or its frames; take a new snapshot or use a different selector`
    : "locator" in target
      ? `no element matches ${JSON.stringify(target.locator)} in the page or its frames; take a new snapshot or loosen the locator`
      : target.text.trim() === ""
        ? "an empty text target cannot identify an element; provide visible text, a selector, or a snapshot ref"
        : `no visible element has text ${JSON.stringify(target.text)} in the page or its frames; take a new snapshot, use a selector, or try a shorter text`;

/** What one snapshot may still spend on frames: until when, and how many it has read. */
interface SnapshotBudget {
  readonly deadline: number;
  frames: number;
}

/** An element, and the session its node id belongs to (the page's when undefined). */
interface NodeRef {
  readonly backendNodeId: number;
  readonly sessionId: string | undefined;
}

/**
 * The sites one guest's own pages may navigate to.
 *
 * Deliberately not part of `AttachedTab`: that record comes and goes with the
 * CDP attachment -- opening DevTools on the page is enough to drop it -- and a
 * navigation guard that lapsed whenever the debugger did would be no guard at
 * all. This one lives as long as the guest does.
 */
interface NavigationGuard {
  access: BrowserSiteAccess;
}

export class PreviewAutomation extends Context.Service<
  PreviewAutomation,
  {
    readonly attach: (
      webContentsId: number,
      options?: {
        readonly visible?: boolean | undefined;
        readonly agentControlled?: boolean | undefined;
      },
    ) => Effect.Effect<DesktopPreviewStatus, PreviewAutomationError>;
    /**
     * `attach` for a guest the panel has not asked about yet, so its first
     * page is told which browser this is (`previewIdentity.ts`). It leaves the
     * navigation guard to `attach`: a project's first page has no policy yet,
     * and guarding it this early would ask about sites the project allows.
     */
    readonly attachAhead: (
      webContentsId: number,
    ) => Effect.Effect<DesktopPreviewStatus, PreviewAutomationError>;
    readonly detach: (webContentsId: number) => Effect.Effect<void>;
    /**
     * Replaces the sites this guest's own pages may navigate to. Until it is
     * called the guest is private-network-only, so an unpushed policy refuses
     * rather than allows.
     */
    readonly setNavigationPolicy: (
      webContentsId: number,
      access: BrowserSiteAccess,
    ) => Effect.Effect<void, PreviewAutomationError>;
    /**
     * Holds a page's sign-in pop-up to the page's own sites, live, so what the
     * project allows later reaches the pop-up too, and to web addresses only.
     * A refused navigation goes to `onRefused`, and an untrusted private-network
     * certificate goes to `onUntrustedCertificate` rather than to the panel,
     * which cannot see the pop-up.
     */
    readonly guardPopup: (
      openerWebContentsId: number,
      popup: WebContents,
      onRefused: (url: string, host: string) => void,
      onUntrustedCertificate?: SignInPopupCertificateRefusal,
    ) => Effect.Effect<void, PreviewAutomationError>;
    /**
     * Lets a page, and its pop-ups, go to a site now: the user allowed it from
     * a pop-up's question, and the renderer records the answer and pushes the
     * project's policy back only after a round trip.
     */
    readonly allowSite: (
      webContentsId: number,
      host: string,
      allowAll: boolean,
    ) => Effect.Effect<void, PreviewAutomationError>;
    /**
     * Trusts a private-network certificate for a page and its pop-ups right
     * away, before the renderer's settings round trip pushes the updated policy.
     */
    readonly trustCertificate: (
      webContentsId: number,
      host: string,
      fingerprint: string,
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly status: (
      webContentsId: number,
    ) => Effect.Effect<DesktopPreviewStatus, PreviewAutomationError>;
    /** Whether any frame of the page has the keyboard. */
    readonly hasKeyboard: (webContentsId: number) => Effect.Effect<boolean, PreviewAutomationError>;
    readonly evaluate: (
      input: DesktopPreviewEvaluateInput,
    ) => Effect.Effect<unknown, PreviewAutomationError>;
    readonly snapshot: (
      input: DesktopPreviewSnapshotInput,
    ) => Effect.Effect<DesktopPreviewSnapshot, PreviewAutomationError>;
    readonly historyInfo: (
      webContentsId: number,
    ) => Effect.Effect<DesktopPreviewHistoryInfo, PreviewAutomationError>;
    readonly historyNavigate: (
      input: DesktopPreviewHistoryNavigateInput,
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly select: (
      input: DesktopPreviewSelectInput,
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly upload: (
      input: DesktopPreviewUploadInput,
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly diagnostics: (
      webContentsId: number,
    ) => Effect.Effect<DesktopPreviewDiagnostics, PreviewAutomationError>;
    readonly diagnosticsControl: (
      input: DesktopPreviewDiagnosticsControlInput,
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly networkBody: (
      input: DesktopPreviewNetworkBodyInput,
    ) => Effect.Effect<DesktopPreviewNetworkBodyResult, PreviewAutomationError>;
    readonly openDevTools: (webContentsId: number) => Effect.Effect<void, PreviewAutomationError>;
    readonly setViewport: (
      webContentsId: number,
      size: { width: number | null; height: number | null; mobile?: boolean | undefined },
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly pickElement: (
      webContentsId: number,
      colorScheme: "light" | "dark",
      mode: DesktopPreviewPickMode,
    ) => Effect.Effect<ReadonlyArray<DesktopPreviewPickedElement>, PreviewAutomationError>;
    readonly cancelPick: (webContentsId: number) => Effect.Effect<void, PreviewAutomationError>;
    readonly setAnnotationMode: (
      webContentsId: number,
      mode: DesktopPreviewAnnotationMode | null,
    ) => Effect.Effect<void, PreviewAutomationError>;
    /** Resolves when the user attaches a drawing, or empty if they discard it
     *  or the mode is turned off. */
    readonly awaitDrawing: (
      webContentsId: number,
    ) => Effect.Effect<DesktopPreviewDrawing | null, PreviewAutomationError>;
    readonly revealElement: (
      webContentsId: number,
      selector: string,
      containerPath?: ReadonlyArray<DesktopPreviewContainerStep>,
    ) => Effect.Effect<boolean, PreviewAutomationError>;
    readonly setColorScheme: (
      webContentsId: number,
      colorScheme: "light" | "dark",
    ) => Effect.Effect<void, PreviewAutomationError>;
    /**
     * Sets how a page runs; see `DesktopPreviewLifecycleInputSchema`. Changes
     * for one page apply in the order they were asked for, so a wake asked for
     * after a freeze always lands last; and every other command makes a
     * background or frozen page active first, so nothing ever waits on a page
     * that cannot answer.
     */
    readonly setLifecycle: (
      webContentsId: number,
      state: DesktopPreviewLifecycleState,
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly setVisibility: (
      webContentsId: number,
      visible: boolean,
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly refreshWindowVisibility: (window: BrowserWindow) => Effect.Effect<void>;
    readonly setDialogResponse: (
      input: DesktopPreviewSetDialogResponseInput,
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly setNavigationScope: (
      webContentsId: number,
      active: boolean,
    ) => Effect.Effect<void, PreviewAutomationError>;
    /** Memory held by every browser page's process; see `DesktopPreviewMemorySchema`. */
    readonly memory: Effect.Effect<DesktopPreviewMemory>;
    readonly screenshot: (
      input: DesktopPreviewScreenshotInput,
    ) => Effect.Effect<DesktopPreviewScreenshot, PreviewAutomationError>;
    readonly click: (
      input: DesktopPreviewClickInput,
    ) => Effect.Effect<DesktopPreviewPoint, PreviewAutomationError>;
    readonly move: (
      input: DesktopPreviewMoveInput,
    ) => Effect.Effect<DesktopPreviewPoint, PreviewAutomationError>;
    readonly drag: (
      input: DesktopPreviewDragInput,
    ) => Effect.Effect<DesktopPreviewDragResult, PreviewAutomationError>;
    readonly type: (input: DesktopPreviewTypeInput) => Effect.Effect<void, PreviewAutomationError>;
    readonly press: (
      input: DesktopPreviewPressInput,
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly scroll: (
      input: DesktopPreviewScrollInput,
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly waitFor: (
      input: DesktopPreviewWaitForInput,
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly clip: (input: DesktopPreviewClip) => Effect.Effect<string, PreviewAutomationError>;
    readonly startFlowRecording: (
      webContentsId: number,
    ) => Effect.Effect<void, PreviewAutomationError>;
    readonly stopFlowRecording: (
      webContentsId: number,
    ) => Effect.Effect<DesktopPreviewFlowRecordingResult, PreviewAutomationError>;
  }
>()("@threadlines/desktop/preview/PreviewAutomation") {}

/** What the overlay reports: how many elements it left behind, and what the
 *  user said about them. */
interface PickResult {
  count: number;
  note: string | null;
  styleChanges: ReadonlyArray<{ property: string; from: string; to: string }>;
}

/**
 * A capture made fit for a model.
 *
 * At the page's CSS pixels rather than the display's -- half the width and a
 * quarter of the bytes on a Retina screen -- so a point in the picture is the
 * same point on the page, then encoded as the cheapest picture that fits (see
 * `fitScreenshot`). Never given an empty capture: `screenshot` refuses one.
 * Resized here, from the full capture: asking Chromium for a smaller one
 * (CDP's scaled clip) re-renders the page at the new scale, which the user
 * sees as the page flashing at half size.
 */
const encodeForAgent = (
  captured: NativeImage,
  /**
   * The page's own `devicePixelRatio`: the display's scale times the page's
   * zoom. The capture is in device pixels and covers the whole page area,
   * scrollbars included, so this rather than the viewport's reported width
   * is what turns it back into CSS pixels without squeezing it.
   */
  devicePixelRatio: number,
  /** Whether the server can carry a JPEG; see `DesktopPreviewScreenshotInputSchema`. */
  jpeg: boolean,
): { readonly dataUrl: string; readonly scale?: number } => {
  if (!Number.isFinite(devicePixelRatio) || devicePixelRatio <= 0) {
    // Nothing to size it by; passed on as it came.
    return { dataUrl: `data:image/png;base64,${captured.toPNG().toString("base64")}` };
  }
  const capturedSize = captured.getSize();
  const width = capturedSize.width / devicePixelRatio;
  const height = capturedSize.height / devicePixelRatio;
  const toMaxEdge = Math.min(1, AGENT_SCREENSHOT_MAX_EDGE / Math.max(width, height));
  const sized = new Map<number, NativeImage>();
  const atScale = (scale: number) => {
    const existing = sized.get(scale);
    if (existing !== undefined) return existing;
    const target = {
      width: Math.max(1, Math.round(width * scale * toMaxEdge)),
      height: Math.max(1, Math.round(height * scale * toMaxEdge)),
    };
    const image =
      capturedSize.width === target.width && capturedSize.height === target.height
        ? captured
        : captured.resize({ ...target, quality: "good" });
    sized.set(scale, image);
    return image;
  };
  const fitted = fitScreenshot(
    (encoding) =>
      encoding.mimeType === "image/png"
        ? atScale(encoding.scale).toPNG()
        : atScale(encoding.scale).toJPEG(encoding.quality),
    // A server that cannot take a JPEG is older, and so is its result limit.
    jpeg ? AGENT_SCREENSHOT_BUDGET_BYTES : AGENT_SCREENSHOT_LEGACY_BUDGET_BYTES,
    jpeg ? AGENT_SCREENSHOT_ENCODINGS : AGENT_SCREENSHOT_PNG_ENCODINGS,
  );
  const scale = fitted.scale * toMaxEdge;
  return {
    dataUrl: `data:${fitted.mimeType};base64,${Buffer.from(fitted.bytes).toString("base64")}`,
    ...(scale === 1 ? {} : { scale }),
  };
};

export const make = Effect.gen(function* PreviewAutomationMake() {
  const scopes = yield* PreviewScopes.PreviewScopes;
  const clips = new Map<number, ReturnType<typeof createPreviewClip>>();
  const attached = new Map<number, AttachedTab>();
  /**
   * Per tab, the field inside a frame that the agent's last click or keys
   * left focused, as a handle in the CDP session that reaches it (the page's
   * when undefined), and the tab's control epoch then; see
   * `returnFocusToFrameField`.
   */
  const frameFields = new Map<
    number,
    {
      readonly sessionId: string | undefined;
      readonly objectId: string;
      readonly controlEpoch: number;
    }
  >();
  /**
   * The pick a page is currently waiting on, if any.
   *
   * Only one can be armed at a time, so starting another -- or cancelling --
   * has to settle the previous one now. Left to time out on its own it would
   * eventually run its teardown, which by then would be tearing down the
   * overlay belonging to whatever replaced it.
   */
  const pendingPicks = new Map<number, { supersede: () => void }>();
  /** Whoever is waiting for a drawing to be attached, so turning the mode off
   *  can release them. */
  const drawWaiters = new Map<number, () => void>();
  /** Per-tab binding token authenticating drawing overlay replies. */
  const drawTokens = new Map<number, string>();
  /** Monotonic generation per tab so stale setAnnotationMode calls cannot overwrite newer ones. */
  const drawGenerations = new Map<number, number>();
  /** Incremented whenever a drawing wait is cancelled (mode null/idle or crash) so in-flight awaitDrawing calls bail out. */
  const drawWaitGenerations = new Map<number, number>();
  /** Current annotation mode per tab; awaitDrawing only waits while "draw" or "erase" is active. */
  const drawActiveModes = new Map<number, DesktopPreviewAnnotationMode>();
  let nextKeyboardLoanToken = 0;
  const navigationGuards = new Map<number, NavigationGuard>();
  const popupCertificateHandlers = new Map<number, SignInPopupCertificateRefusal>();

  /**
   * Whether the screen is locked, from the system's own notices. A capture then
   * gives up sooner and says why, and only macOS records (`drawsWhileLocked`).
   *
   * Behind a locked screen macOS counts the app's window as out of sight, and
   * a tab that came up since is in no picture of it until `drawAppPage` puts it
   * there. Minimised and hidden windows are not the same -- tried on a real
   * window, both captured a fresh picture in under a tenth of a second on
   * macOS. On Windows a minimised window's pages draw about twice a second, so
   * a capture takes a few seconds, and a hidden one's draw only while
   * `working` (see `setLifecycle`). `powerMonitor` cannot be used before the
   * app is ready, which is after this service is built, hence the wait.
   */
  let screenLocked = false;
  // The notices only cover locks that began after the app was ready to hear
  // them. Windows says at the moment of capture. On macOS Electron goes by the
  // same notices, so an app started behind a locked screen (after an update)
  // asks macOS itself, once, unless a notice came first.
  let screenLockKnown = false;
  const learnScreenLock = Effect.promise(async () => {
    if (screenLockKnown) return;
    const locked = await readMacScreenLock();
    if (screenLockKnown) return;
    screenLockKnown = true;
    screenLocked = locked;
  });
  const isScreenLocked = () => {
    if (screenLocked) return true;
    try {
      return powerMonitor.getSystemIdleState(1) === "locked";
    } catch {
      return false;
    }
  };
  /** Tried on macOS only. Elsewhere a recording could freeze at the lock and still look saved. */
  const drawsWhileLocked = process.platform === "darwin";
  /**
   * `drawAppPage` before a tab is used or captured: the first draw lays a new
   * tab out, which is one pixel wide until then, and the second shows it at that
   * size. A window that will not draw does not hold the rest up.
   */
  const ensureDrawn = (contents: WebContents) =>
    Effect.promise(() => drawAppPage(contents).then(() => drawAppPage(contents))).pipe(
      Effect.timeoutOption("1 second"),
    );
  void app.whenReady().then(() => {
    powerMonitor.on("lock-screen", () => {
      screenLockKnown = true;
      screenLocked = true;
      if (!drawsWhileLocked) for (const clip of clips.values()) clip.stop();
    });
    powerMonitor.on("unlock-screen", () => {
      screenLockKnown = true;
      screenLocked = false;
    });
  });

  /**
   * The site a navigation is aimed at, or null when it is not aimed at one.
   *
   * Only http(s) has a host to approve. `about:`, `blob:` and `data:` name no
   * site, and Chromium already refuses the top-level navigations among them
   * that would matter -- refusing them here as "unapproved host" would instead
   * break `about:blank`, which is how every empty tab starts.
   */
  const navigationHost = (url: string): string | null => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return null;
      }
      return parsed.hostname === "" ? null : parsed.hostname;
    } catch {
      return null;
    }
  };

  /**
   * Tells the renderer a page tried to go somewhere it may not.
   *
   * Sent to the window embedding the guest, because that is the renderer that
   * owns the tab and can put the question in front of the user. Every app
   * window is the fallback rather than silence: the notice is addressed by
   * webContents id, so a window that does not own this tab ignores it.
   */
  const reportBlockedNavigation = (contents: WebContents, url: string, blockedHost: string) => {
    const payload: DesktopPreviewNavigationBlocked = {
      webContentsId: contents.id,
      host: blockedHost,
      url,
      // Who was navigating. The agent's own navigations are refused in the
      // renderer before they start, so anything blocked here came from a page
      // -- a redirect or a link -- and the prompt should say which one.
      fromHost: navigationHost(contents.getURL()),
    };
    const embedder = contents.hostWebContents;
    if (embedder !== null && !embedder.isDestroyed()) {
      embedder.send(IpcChannels.PREVIEW_NAVIGATION_BLOCKED_CHANNEL, payload);
      return;
    }
    for (const window of BrowserWindow.getAllWindows()) {
      if (isAppWindow(window)) {
        window.webContents.send(IpcChannels.PREVIEW_NAVIGATION_BLOCKED_CHANNEL, payload);
      }
    }
  };

  /** Sends to the app window showing a page, or to every app window when it is in none. */
  const sendToApp = (contents: WebContents, channel: string, payload: unknown) => {
    const embedder = contents.hostWebContents;
    if (embedder !== null && !embedder.isDestroyed()) {
      embedder.send(channel, payload);
      return;
    }
    for (const window of BrowserWindow.getAllWindows()) {
      if (isAppWindow(window)) {
        window.webContents.send(channel, payload);
      }
    }
  };

  const reportUserControl = (contents: WebContents, input: DesktopPreviewUserControl["input"]) => {
    const payload: DesktopPreviewUserControl = { webContentsId: contents.id, input };
    sendToApp(contents, IpcChannels.PREVIEW_USER_CONTROL_CHANNEL, payload);
  };

  /**
   * Tells the app when the frame that had a page's keyboard is gone and nothing
   * in the page has it now, as after signing in through an embedded form.
   *
   * Focus emulation (see `attachDebugger`) has the page believe it is focused
   * throughout, so it never asks for the keyboard back. A field the user clicks
   * shows a caret, and their keys go to the app's own document. Only the app
   * can hand the keyboard over again; see `browserFocusGuard`.
   */
  const reportKeyboardLost = (contents: WebContents) => {
    if (contents.focusedFrame !== null) return;
    const payload: DesktopPreviewTarget = { webContentsId: contents.id };
    sendToApp(contents, IpcChannels.PREVIEW_KEYBOARD_LOST_CHANNEL, payload);
  };

  /**
   * The sites each project was last allowed, by its scope (`PreviewScopes.ts`).
   *
   * A project's pages share one policy, but the renderer hands the policy to
   * each page only once it has attached, and a new page starts loading before
   * that. A page could open a tab at an allowed address that redirects at
   * once, and the redirect would land before anything guarded the new page.
   * So a page born into a project that already has a policy is guarded with
   * it from the start. The first page of a project has nothing to inherit and
   * waits for its own, as before: holding it to private sites meanwhile would
   * ask about sites the project already allows.
   *
   * By project rather than by session: with sign-ins shared, one session holds
   * every project's pages, and one project's "any site" must not reach
   * another's new tab.
   */
  const accessByScope = new Map<string, BrowserSiteAccess>();
  const scopeAccessOf = (contents: WebContents): BrowserSiteAccess | undefined => {
    const scope = scopes.scopeOf(contents);
    return scope === null ? undefined : accessByScope.get(scope);
  };
  const recordScopeAccess = (contents: WebContents, access: BrowserSiteAccess) => {
    const scope = scopes.scopeOf(contents);
    if (scope !== null) accessByScope.set(scope, access);
  };

  /**
   * Holds a page's own navigations to a guard's sites: a refused one is
   * stopped, and `onRefused` hears where it was going.
   *
   * `webOnly` is for sign-in pop-ups. A window outside the panel goes only to
   * web addresses, so a `blob:` or `data:` page its opener made cannot pose as
   * a site in it. Panel tabs keep those, since they name no site (see
   * `navigationHost`).
   */
  const armNavigationGuard = (
    contents: WebContents,
    guard: NavigationGuard,
    onRefused: (url: string, host: string) => void,
    webOnly: boolean,
  ) => {
    const refuse = (details: {
      readonly url: string;
      readonly isMainFrame: boolean;
      readonly preventDefault: () => void;
    }) => {
      // Only the top-level document. An iframe is the page's own composition,
      // not somewhere the browser went.
      if (!details.isMainFrame) {
        return;
      }
      const blockedHost = navigationHost(details.url);
      if (blockedHost === null) {
        if (webOnly) details.preventDefault();
        return;
      }
      if (isBrowserHostAllowed(blockedHost, guard.access)) {
        return;
      }
      details.preventDefault();
      onRefused(details.url, blockedHost);
    };
    // Both, because a link click and a 302 arriving mid-load are the same
    // event to the user: the page ended up somewhere nobody approved.
    contents.on("will-navigate", refuse);
    contents.on("will-redirect", refuse);
    contents.once("destroyed", () => {
      contents.off("will-navigate", refuse);
      contents.off("will-redirect", refuse);
    });
  };

  /**
   * Arms the guest's own navigations against the guest's allowlist.
   *
   * Registered at attach as well as when a policy arrives, so a tab whose
   * policy has not been pushed yet is still held to private-network-only rather
   * than being left open until the renderer gets round to it.
   */
  const ensureNavigationGuard = (contents: WebContents): NavigationGuard => {
    const existing = navigationGuards.get(contents.id);
    if (existing !== undefined) {
      return existing;
    }
    const guard: NavigationGuard = {
      access: scopeAccessOf(contents) ?? { allowAll: false, approvedHosts: [] },
    };
    armNavigationGuard(
      contents,
      guard,
      (url, host) => reportBlockedNavigation(contents, url, host),
      false,
    );
    contents.once("destroyed", () => navigationGuards.delete(contents.id));
    navigationGuards.set(contents.id, guard);
    return guard;
  };

  app.on("web-contents-created", (_event, contents) => {
    if (contents.getType() === "webview" && scopeAccessOf(contents) !== undefined) {
      ensureNavigationGuard(contents);
    }
  });

  /**
   * The host a certificate was presented for. A page's own loads are `https:`,
   * and a dev server's live reload runs over `wss:` on the same host with the
   * same certificate, so both count.
   */
  const certificateHost = (url: string): string | null => {
    try {
      const parsed = new URL(url);
      return (parsed.protocol === "https:" || parsed.protocol === "wss:") && parsed.hostname !== ""
        ? parsed.hostname
        : null;
    } catch {
      return null;
    }
  };

  /**
   * Tells the panel a page on the user's own machine or network was refused
   * for its certificate, so it can offer to trust it. Sent like a blocked
   * navigation: to the window embedding the page, or every app window.
   */
  const reportUntrustedCertificate = (
    contents: WebContents,
    payload: DesktopPreviewCertificateUntrusted,
  ) => {
    const embedder = contents.hostWebContents;
    if (embedder !== null && !embedder.isDestroyed()) {
      embedder.send(IpcChannels.PREVIEW_CERTIFICATE_UNTRUSTED_CHANNEL, payload);
      return;
    }
    for (const window of BrowserWindow.getAllWindows()) {
      if (isAppWindow(window)) {
        window.webContents.send(IpcChannels.PREVIEW_CERTIFICATE_UNTRUSTED_CHANNEL, payload);
      }
    }
  };

  /**
   * A certificate the system does not trust, met by a browser page.
   *
   * A dev server on the user's own machine or network often serves HTTPS with
   * a certificate it made itself. One the user trusted for the project goes
   * through; any other is refused, as Chromium would, and when it is the
   * address of a page on a private host the panel is told so it can offer to
   * trust it. Chromium asks again for every new connection, which is what
   * lets taking trust back work (see `setNavigationPolicy`). The app's own
   * window, in the default session, is left to Chromium.
   */
  app.on("certificate-error", (event, contents, url, error, certificate, callback, isMainFrame) => {
    if (contents.isDestroyed() || contents.session === session.defaultSession) return;
    // The project's latest policy rather than this page's copy: trust taken
    // back reaches the project with the first page told, and a page told a
    // moment later must not let the certificate back in meanwhile.
    //
    // Per project even in a shared session, though the session pools its
    // connections: a page of another project can ride one opened under this
    // trust without being asked. Only to the same host with the same
    // certificate, which the user trusted for their own server.
    const access = scopeAccessOf(contents) ?? navigationGuards.get(contents.id)?.access;
    const host = certificateHost(url);
    if (
      host !== null &&
      access !== undefined &&
      isBrowserCertificateTrusted(host, certificate.fingerprint, access)
    ) {
      event.preventDefault();
      callback(true);
      return;
    }
    if (isMainFrame && host !== null && isPrivateNetworkHost(host)) {
      const popupHandler = popupCertificateHandlers.get(contents.id);
      if (popupHandler !== undefined) {
        event.preventDefault();
        let settled = false;
        const decide = (trusted: boolean) => {
          if (settled) return;
          settled = true;
          callback(trusted);
        };
        popupHandler(url, host, certificate.fingerprint, error, decide);
        return;
      }
      callback(false);
      if (contents.getType() === "webview") {
        reportUntrustedCertificate(contents, {
          webContentsId: contents.id,
          host,
          url,
          fingerprint: certificate.fingerprint,
          error,
        });
      }
      return;
    }
    callback(false);
  });

  const resolve = (webContentsId: number) =>
    Effect.suspend(() => {
      const contents = webContents.fromId(webContentsId);
      return contents === undefined || contents.isDestroyed() || contents.getType() !== "webview"
        ? Effect.fail(new PreviewTargetMissingError({ webContentsId }))
        : Effect.succeed(contents);
    });

  /**
   * One DevTools command, bounded.
   *
   * A page that has stopped answering -- a busy loop, a renderer that hung --
   * would otherwise leave the call pending forever, and with it every action
   * queued behind it on that tab. Nothing here legitimately waits this long:
   * waits poll with short commands, and the element picker listens for events
   * rather than holding a command open. The agent's own script is the one
   * exception, and gets as long as its tool call can afford.
   */
  const sendCommand = (
    contents: WebContents,
    method: string,
    params?: Record<string, unknown>,
    options?: {
      readonly timeout?: Duration.Input | undefined;
      /** Asked in the same synchronous step as the send; a reason refuses it. */
      readonly refusal?: () => string | null;
      /** Why the page did not answer, when the caller knows better. */
      readonly timedOut?: () => string;
      /** A frame's own session (`routePoint`); the page's when absent. */
      readonly sessionId?: string | undefined;
    },
  ) =>
    Effect.tryPromise({
      try: () => {
        const reason = options?.refusal?.() ?? null;
        return reason === null
          ? contents.debugger.sendCommand(method, params ?? {}, options?.sessionId)
          : Promise.reject(reason);
      },
      catch: (cause) => new PreviewCommandError({ webContentsId: contents.id, method, cause }),
    }).pipe(
      Effect.timeoutOrElse({
        duration: options?.timeout ?? CDP_COMMAND_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new PreviewCommandError({
              webContentsId: contents.id,
              method,
              cause: options?.timedOut?.() ?? PAGE_DID_NOT_ANSWER,
            }),
          ),
      }),
    );

  /**
   * One agent action's keystrokes into a page; `keys` sends them through the
   * `send` it is given.
   *
   * Chromium does not deliver a guest's keystrokes to the guest. It delivers
   * them to whatever holds keyboard focus in the window, and when that is the
   * app -- the composer the user is typing in -- the agent's text and its Enter
   * land there and send a message. So the renderer gives the page focus for
   * the length of the keys (`withPageKeyboard` in the focus guard), just
   * behind this request, and:
   *
   * - The user's keys are held out of the page from the moment the request
   *   arrives for as long as the renderer may hold the loan, or until they
   *   press in the page themselves: until then, focus is the page's only on
   *   loan, and the renderer may be too busy to have handed it back yet.
   * - Each key waits for the page to hold focus, and is refused if it does not,
   *   if the renderer may be taking focus back by now, or if the user has
   *   taken control of the page since the action began (`controlEpoch`): the
   *   field the agent clicked may no longer be the one with focus. A loan that
   *   failed or ran out is an error, never keys in the wrong place. The check
   *   rides inside the send because Chromium picks the receiver synchronously
   *   while the command is dispatched: nothing can move focus between the two.
   */
  const agentKeys = <A, E, R>(
    webContentsId: number,
    controlEpoch: number | undefined,
    keys: (
      send: (
        method: string,
        params: Record<string, unknown>,
      ) => Effect.Effect<unknown, PreviewCommandError>,
      page: {
        readonly contents: WebContents;
        /**
         * The same check `send` makes, for a step that is not a CDP command:
         * a reason not to touch the page now, or null. Ask in the same
         * synchronous step as the act.
         */
        readonly refusal: () => string | null;
      },
    ) => Effect.Effect<A, E, R>,
  ) =>
    Effect.suspend(() => {
      const startedAt = Date.now();
      const loanToken = ++nextKeyboardLoanToken;
      const holdUserKeys = () => {
        const tab = attached.get(webContentsId);
        // Not for a page the user has taken over: these keys will be refused,
        // and the user's own are for the page.
        if (
          tab === undefined ||
          (controlEpoch !== undefined && tab.controlEpoch !== controlEpoch)
        ) {
          return;
        }
        tab.holdUserKeysToken = loanToken;
        tab.holdUserKeysUntil = startedAt + PREVIEW_AGENT_KEYBOARD_HOLD_MS;
      };
      const releaseUserKeys = () => {
        const tab = attached.get(webContentsId);
        if (tab !== undefined && tab.holdUserKeysToken === loanToken) {
          tab.holdUserKeysUntil = 0;
        }
      };
      // On arrival, before anything that waits: the focus is right behind.
      holdUserKeys();
      const arrivedTab = attached.get(webContentsId);
      // Whether the page held the keyboard before this loan: only then can the
      // loan have taken focus from a field in a frame. See
      // `returnFocusToFrameField`.
      const arrivedUnfocused =
        arrivedTab === undefined || arrivedTab.contents.focusedFrame === null;
      const epochAtStart = controlEpoch ?? arrivedTab?.controlEpoch;
      return resolveAttached(webContentsId).pipe(
        Effect.flatMap((contents) =>
          Effect.gen(function* () {
            // Again, in case attaching just made the tab's record.
            holdUserKeys();
            while (contents.focusedFrame === null && Date.now() - startedAt < PAGE_FOCUS_WAIT_MS) {
              yield* Effect.sleep(PAGE_FOCUS_POLL);
            }
            const inFrameField = yield* returnFocusToFrameField(
              contents,
              controlEpoch,
              arrivedUnfocused,
            );
            let sent = 0;
            const refusal = () => {
              const tab = attached.get(webContentsId);
              const reason =
                controlEpoch !== undefined && tab !== undefined && tab.controlEpoch !== controlEpoch
                  ? "the user took control of this tab"
                  : contents.focusedFrame === null
                    ? "the page did not have keyboard focus"
                    : Date.now() - startedAt > PREVIEW_AGENT_KEYS_DEADLINE_MS
                      ? "the page took too long to take the keys"
                      : null;
              if (reason === null) {
                sent += 1;
                return null;
              }
              return sent === 0
                ? `${reason}, so nothing was typed; try again`
                : `${reason}, so only part of the input reached it; check the field before trying again`;
            };
            let keysSent = false;
            const send = (method: string, params: Record<string, unknown>) =>
              sendCommand(contents, method, params, {
                refusal: () => {
                  // Before the first key only: a key may move focus out of
                  // the frame on purpose (Tab).
                  if (inFrameField && !keysSent && topFrameHasFocus(contents)) {
                    return FRAME_FIELD_FOCUS_LOST;
                  }
                  const reason = refusal();
                  if (reason === null) keysSent = true;
                  return reason;
                },
              });
            const result = yield* keys(send, { contents, refusal });
            // Where these keys left focus (a Tab into a frame, a field the
            // page moved to) is where the next keys start.
            yield* rememberFrameField(contents, epochAtStart);
            return result;
          }),
        ),
        Effect.ensuring(Effect.sync(releaseUserKeys)),
      );
    });

  const failCommand = (contents: WebContents, method: string, cause: string) =>
    Effect.fail(new PreviewCommandError({ webContentsId: contents.id, method, cause }));

  /** Whether the page's keyboard focus is on its top document rather than in a frame. */
  const topFrameHasFocus = (contents: WebContents) =>
    contents.focusedFrame !== null &&
    contents.focusedFrame.frameTreeNodeId === contents.mainFrame.frameTreeNodeId;

  /**
   * Whether the page shows `text`, in its top document or in any of its
   * frames. Each process the page runs in is asked for its frames, and each
   * frame is read in a world of our own, so a frame's origin does not keep
   * it out. All are asked at once, each until `deadline`; one that does not
   * answer counts as not showing it.
   */
  const pageShowsText = (contents: WebContents, text: string, deadline: number) => {
    const timeout = () =>
      Duration.millis(Math.max(1, Math.min(FRAME_TEXT_TIMEOUT_MS, deadline - Date.now())));
    const expression = `Boolean(document.body?.innerText.includes(${JSON.stringify(text)}))`;
    const shown = (answer: unknown) =>
      (answer as { result?: { value?: unknown } }).result?.value === true;
    const frameShows = (sessionId: string | undefined, frameId: string) =>
      Effect.gen(function* () {
        const world = (yield* sendCommand(
          contents,
          "Page.createIsolatedWorld",
          { frameId, worldName: FRAME_TEXT_WORLD_NAME, grantUniveralAccess: false },
          { sessionId, timeout: timeout() },
        )) as { executionContextId?: number };
        if (world.executionContextId === undefined) return false;
        return shown(
          yield* sendCommand(
            contents,
            "Runtime.evaluate",
            { expression, contextId: world.executionContextId, returnByValue: true },
            { sessionId, timeout: timeout() },
          ),
        );
      }).pipe(Effect.orElseSucceed(() => false));
    const processShows = (sessionId: string | undefined) =>
      Effect.gen(function* () {
        const tree = (yield* sendCommand(
          contents,
          "Page.getFrameTree",
          {},
          { sessionId, timeout: timeout() },
        ).pipe(Effect.orElseSucceed(() => null))) as { frameTree?: FrameTreeNode } | null;
        const frameIds: string[] = [];
        const collect = (node: FrameTreeNode | undefined, depth: number) => {
          if (node?.frame?.id === undefined || depth > MAX_FRAME_DEPTH) return;
          frameIds.push(node.frame.id);
          for (const child of node.childFrames ?? []) collect(child, depth + 1);
        };
        collect(tree?.frameTree, 0);
        if (frameIds.length === 0) {
          // No frame list: at least the document this session runs in.
          return yield* sendCommand(
            contents,
            "Runtime.evaluate",
            { expression, returnByValue: true },
            { sessionId, timeout: timeout() },
          ).pipe(
            Effect.map(shown),
            Effect.orElseSucceed(() => false),
          );
        }
        const answers = yield* Effect.forEach(frameIds, (id) => frameShows(sessionId, id), {
          concurrency: "unbounded",
        });
        return answers.includes(true);
      });
    const sessions: Array<string | undefined> = [
      undefined,
      ...new Set(attached.get(contents.id)?.frameSessions.values() ?? []),
    ];
    return Effect.forEach(sessions, processShows, { concurrency: "unbounded" }).pipe(
      Effect.map((answers) => answers.includes(true)),
    );
  };

  /** Lets go of the field handle kept for a tab, if there is one. */
  const forgetFrameField = (contents: WebContents) =>
    Effect.suspend(() => {
      const field = frameFields.get(contents.id);
      frameFields.delete(contents.id);
      return field === undefined
        ? Effect.void
        : sendCommand(
            contents,
            "Runtime.releaseObjectGroup",
            { objectGroup: FRAME_FIELD_OBJECT_GROUP },
            { sessionId: field.sessionId },
          ).pipe(Effect.ignore);
    });

  /**
   * Puts the keyboard back on the field in a frame that the agent left
   * focused, when lending the page the keyboard took it away. Says whether
   * the keys are meant for that field.
   *
   * The renderer lends the page the keyboard by focusing its <webview>. When
   * the webview did not hold focus already (the user was typing in the app),
   * Chromium treats that as focus entering the page from outside: it gives
   * focus to the top document and clears the focused element of the frame
   * that had it. A field the agent clicked in a frame loses focus, and its
   * keys land on the top page's body. Only that case is undone: the page
   * arrived without focus, its top body holds focus now, and the field the
   * agent's last input left focused has lost focus in its own document. Focus
   * the page moved itself, onto a field of the top page or out of a frame
   * that kept its field, stays where the page put it.
   */
  const returnFocusToFrameField = (
    contents: WebContents,
    controlEpoch: number | undefined,
    arrivedUnfocused: boolean,
  ) =>
    Effect.gen(function* () {
      const field = frameFields.get(contents.id);
      if (field === undefined) return false;
      const current = () =>
        frameFields.get(contents.id) === field &&
        attached.get(contents.id)?.controlEpoch === field.controlEpoch &&
        (controlEpoch === undefined || controlEpoch === field.controlEpoch);
      if (!current()) return false;
      if (!topFrameHasFocus(contents)) return true;
      if (!arrivedUnfocused) return false;
      const onTopBody = (yield* evaluateInjected(
        contents,
        `(() => {
          const active = document.activeElement;
          return active === null || active === document.body || active === document.documentElement || active.tagName === "IFRAME" || active.tagName === "FRAME";
        })()`,
        { returnByValue: true },
      ).pipe(Effect.orElseSucceed(() => ({ value: false })))) as { value?: unknown };
      // Checked again after the wait: a user who took over the tab meanwhile
      // keeps the focus they chose.
      if (onTopBody.value !== true || !current()) return false;
      const outcome = yield* sendCommand(
        contents,
        "Runtime.callFunctionOn",
        {
          objectId: field.objectId,
          functionDeclaration: REFOCUS_FRAME_FIELD_FUNCTION,
          returnByValue: true,
          userGesture: true,
        },
        { sessionId: field.sessionId },
      ).pipe(
        Effect.map((answer) => (answer as { result?: { value?: unknown } }).result?.value),
        Effect.orElseSucceed(() => "gone"),
      );
      if (outcome === "kept") return false;
      if (outcome === "restored") {
        const startedAt = Date.now();
        while (topFrameHasFocus(contents) && Date.now() - startedAt < FRAME_FIELD_FOCUS_WAIT_MS) {
          yield* Effect.sleep(PAGE_FOCUS_POLL);
        }
        if (!topFrameHasFocus(contents)) return true;
      }
      // The field the keys were for is gone or will not take focus, and the
      // top page holds it instead: the keys would land there.
      yield* forgetFrameField(contents);
      return yield* failCommand(contents, "Input.dispatchKeyEvent", FRAME_FIELD_FOCUS_LOST);
    });

  /**
   * The field holding focus inside one of the page's frames, as a handle in
   * the CDP session that reaches its frame, or null when focus is on the top
   * page or nowhere. Follows focus down from the top page: into a frame from
   * another site through its own session, and into a frame from another
   * origin that shares its parent's process through a world of our own in
   * that frame. So it does not depend on how the input that put focus there
   * was routed (a click whose frame routing gave up, or a Tab into a frame).
   */
  const findFocusedFrameField = (contents: WebContents) => {
    // Every session a handle was asked for in, so an interrupted walk lets
    // go of what it holds.
    const touched = new Set<string | undefined>();
    return Effect.gen(function* () {
      const frameSessions = attached.get(contents.id)?.frameSessions;
      let sessionId: string | undefined;
      let contextId: number | undefined;
      for (let depth = 0; depth < MAX_FRAME_DEPTH; depth += 1) {
        touched.add(sessionId);
        const found = (yield* sendCommand(
          contents,
          "Runtime.evaluate",
          {
            expression: focusedElementScript(depth === 0),
            objectGroup: FRAME_FIELD_OBJECT_GROUP,
            ...(contextId === undefined ? {} : { contextId }),
          },
          { sessionId },
        )) as { result?: { objectId?: string } };
        const objectId = found.result?.objectId;
        if (objectId === undefined) return null;
        const described = (yield* sendCommand(
          contents,
          "DOM.describeNode",
          { objectId },
          { sessionId },
        ).pipe(Effect.orElseSucceed(() => null))) as {
          node?: { nodeName?: string; frameId?: string };
        } | null;
        const node = described?.node;
        if (node?.frameId === undefined || !FRAME_OWNER_NODE_NAMES.has(node.nodeName ?? "")) {
          return { sessionId, objectId };
        }
        yield* sendCommand(contents, "Runtime.releaseObject", { objectId }, { sessionId }).pipe(
          Effect.ignore,
        );
        const inner = frameSessions?.get(node.frameId);
        if (inner !== undefined && inner !== sessionId) {
          sessionId = inner;
          contextId = undefined;
          continue;
        }
        // The frame runs in this same process, but its origin keeps the
        // parent's script out.
        const world = (yield* sendCommand(
          contents,
          "Page.createIsolatedWorld",
          { frameId: node.frameId, worldName: FRAME_FIELD_WORLD_NAME, grantUniveralAccess: false },
          { sessionId },
        ).pipe(Effect.orElseSucceed(() => null))) as { executionContextId?: number } | null;
        if (world?.executionContextId === undefined) return null;
        contextId = world.executionContextId;
      }
      return null;
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.forEach(
          touched,
          (sessionId) =>
            sendCommand(
              contents,
              "Runtime.releaseObjectGroup",
              { objectGroup: FRAME_FIELD_OBJECT_GROUP },
              { sessionId },
            ).pipe(Effect.ignore),
          { discard: true },
        ),
      ),
    );
  };

  /**
   * Keeps a handle on the field inside a frame that holds focus after an
   * agent's click or keys, for `returnFocusToFrameField`, replacing the one
   * before. Nothing is kept once the user has taken over the tab since the
   * input (`controlEpoch`).
   */
  const rememberFrameField = (contents: WebContents, controlEpoch: number | undefined) =>
    Effect.gen(function* () {
      yield* forgetFrameField(contents);
      if (controlEpoch === undefined) return;
      const unchanged = () => attached.get(contents.id)?.controlEpoch === controlEpoch;
      if (!unchanged()) return;
      const field = yield* findFocusedFrameField(contents);
      if (field === null) return;
      if (!unchanged() || frameFields.has(contents.id)) {
        yield* sendCommand(
          contents,
          "Runtime.releaseObject",
          { objectId: field.objectId },
          { sessionId: field.sessionId },
        ).pipe(Effect.ignore);
        return;
      }
      frameFields.set(contents.id, { ...field, controlEpoch });
    }).pipe(Effect.ignore);

  /** One run of the text-receiver script in the frame that holds the keyboard. */
  const askTextReceiver = (contents: WebContents, script: string) =>
    Effect.tryPromise(async (): Promise<unknown> =>
      contents.focusedFrame?.executeJavaScript(script),
    ).pipe(
      Effect.map((answer): TextReceiver => (isTextReceiver(answer) ? answer : "none")),
      // A page that cannot be asked has nothing to type into.
      Effect.orElseSucceed((): TextReceiver => "none"),
    );

  /**
   * What would take text typed now (`textReceiverScript.ts`), waiting a
   * moment for the page to focus a field. Only looks; changes nothing.
   */
  const findTextReceiver = (contents: WebContents) =>
    Effect.gen(function* () {
      const script = buildTextReceiverScript();
      for (;;) {
        const receiver = yield* askTextReceiver(contents, script);
        if (receiver !== "none") return receiver;
        yield* Effect.sleep(TEXT_FIELD_POLL);
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: TEXT_FIELD_WAIT_MS,
        orElse: () => Effect.succeed<TextReceiver>("none"),
      }),
    );

  /**
   * Selects a field's contents so the text typed next replaces them, in the
   * same step in the page that checks the field still has focus, and says
   * what it found there. The page is told when to give up, so one that
   * answers late changes nothing.
   */
  const clearTextReceiver = (contents: WebContents, refusal: () => string | null) =>
    Effect.suspend(() => {
      const reason = refusal();
      return reason === null
        ? askTextReceiver(
            contents,
            buildTextReceiverScript({ clearBefore: Date.now() + TEXT_FIELD_CLEAR_MS }),
          ).pipe(
            Effect.timeoutOrElse({
              duration: TEXT_FIELD_CLEAR_MS,
              orElse: () => Effect.succeed<TextReceiver>("none"),
            }),
          )
        : failCommand(contents, "Input.insertText", reason);
    });

  const targetDescription = (target: PreviewAutomationTarget): string =>
    "ref" in target
      ? `ref ${target.ref}`
      : "locator" in target
        ? `locator ${JSON.stringify(target.locator)}`
        : "selector" in target
          ? `selector ${JSON.stringify(target.selector)}`
          : "text" in target
            ? `text ${JSON.stringify(target.text)}`
            : `${target.point.x},${target.point.y}`;

  /**
   * The isolated world our element engine lives in, created if it is not there.
   *
   * Asked for on every use rather than tracked: Chrome returns the existing
   * world for a name it already knows, and a navigation quietly destroys the
   * old one. Tracking it ourselves would mean holding an id that goes stale
   * exactly when a page changes, which is the moment this gets used.
   */
  /** The engine's world in a frame (the page's top one when none is given), built on first use. */
  const injectedWorld = Effect.fn("PreviewAutomation.injectedWorld")(function* (
    contents: WebContents,
    frame?: InjectedFrame,
    timeout?: Duration.Input,
  ) {
    const sessionId = frame?.sessionId;
    const tab = frame?.frameId === undefined ? attached.get(contents.id) : undefined;
    const startedAt = Date.now();
    const totalBudgetMs = Duration.toMillis(
      Duration.fromInputUnsafe(timeout ?? CDP_COMMAND_TIMEOUT),
    );
    const remainingTimeout = (): Duration.Input | undefined => {
      const remainingMs = totalBudgetMs - (Date.now() - startedAt);
      return remainingMs > 0 ? Duration.millis(remainingMs) : undefined;
    };
    const readMainFrameId = (stepTimeout?: Duration.Input) =>
      Effect.gen(function* () {
        if (!tab?.pageDomainEnabled) {
          yield* sendCommand(contents, "Page.enable", {}, { timeout: stepTimeout });
          if (tab) {
            tab.pageDomainEnabled = true;
          }
        }
        const tree = (yield* sendCommand(
          contents,
          "Page.getFrameTree",
          {},
          { timeout: stepTimeout },
        )) as {
          frameTree?: { frame?: { id?: string } };
        };
        const resolved = tree.frameTree?.frame?.id;
        if (resolved === undefined) {
          return yield* failCommand(contents, "Page.getFrameTree", "the page has no main frame");
        }
        if (tab) {
          tab.mainFrameId = resolved;
        }
        return resolved;
      });

    const createWorld = (targetFrameId: string, stepTimeout?: Duration.Input) =>
      sendCommand(
        contents,
        "Page.createIsolatedWorld",
        { frameId: targetFrameId, worldName: INJECTED_WORLD_NAME, grantUniveralAccess: false },
        { sessionId, timeout: stepTimeout },
      ) as Effect.Effect<{ executionContextId?: number }, PreviewCommandError>;

    let frameId = frame?.frameId;
    let usedCachedMainFrame = false;
    if (frameId === undefined) {
      if (tab?.mainFrameId !== undefined) {
        frameId = tab.mainFrameId;
        usedCachedMainFrame = true;
      } else {
        frameId = yield* readMainFrameId(timeout);
      }
    }
    const world = usedCachedMainFrame
      ? yield* createWorld(frameId, timeout).pipe(
          Effect.catch((error) => {
            const retryTimeout = remainingTimeout();
            // Do not re-probe a hung page after its timeout expired.
            if (error.cause === PAGE_DID_NOT_ANSWER || retryTimeout === undefined) {
              return Effect.fail(error);
            }
            return Effect.gen(function* () {
              if (tab) {
                tab.mainFrameId = undefined;
              }
              const refreshedFrameId = yield* readMainFrameId(retryTimeout);
              const createTimeout = remainingTimeout();
              if (createTimeout === undefined) {
                return yield* Effect.fail(error);
              }
              return yield* createWorld(refreshedFrameId, createTimeout);
            });
          }),
        )
      : yield* createWorld(frameId, timeout);
    const contextId = world.executionContextId;
    if (contextId === undefined) {
      return yield* failCommand(
        contents,
        "Page.createIsolatedWorld",
        "could not create an isolated world for the element engine",
      );
    }
    // The engine's source is large; it is sent only to a world without it.
    const built = (yield* sendCommand(
      contents,
      "Runtime.evaluate",
      {
        expression: injectedRuntimeReadyExpression(frame?.ordinal ?? 0),
        contextId,
        returnByValue: true,
      },
      { sessionId, timeout },
    )) as { result?: { value?: unknown } };
    if (built.result?.value !== true) {
      yield* sendCommand(
        contents,
        "Runtime.evaluate",
        {
          expression: buildInjectedRuntimeScript(undefined, frame?.ordinal ?? 0),
          contextId,
          returnByValue: true,
        },
        { sessionId, timeout },
      );
    }
    return contextId;
  });

  /** Runs an expression in the engine's world, surfacing a page-side throw. */
  const evaluateInjected = Effect.fn("PreviewAutomation.evaluateInjected")(function* (
    contents: WebContents,
    expression: string,
    options?: {
      readonly returnByValue?: boolean;
      /** A frame inside the page; its top one when absent. */
      readonly frame?: InjectedFrame;
      readonly timeout?: Duration.Input;
      /** Puts the result, and objects read from it, in a group released together. */
      readonly objectGroup?: string;
    },
  ) {
    const sessionId = options?.frame?.sessionId;
    const contextId = yield* injectedWorld(contents, options?.frame, options?.timeout);
    const result = (yield* sendCommand(
      contents,
      "Runtime.evaluate",
      {
        expression,
        contextId,
        returnByValue: options?.returnByValue ?? false,
        awaitPromise: true,
        ...(options?.objectGroup === undefined ? {} : { objectGroup: options.objectGroup }),
      },
      { sessionId, timeout: options?.timeout },
    )) as {
      result?: { objectId?: string; value?: unknown };
      exceptionDetails?: { exception?: { description?: string; value?: unknown }; text?: string };
    };
    if (result.exceptionDetails !== undefined) {
      const exception = result.exceptionDetails.exception;
      // The engine's own messages say what to do differently, so they are
      // carried through rather than replaced with something generic.
      const detail =
        (typeof exception?.value === "string" ? exception.value : undefined) ??
        exception?.description?.split("\n")[0] ??
        result.exceptionDetails.text ??
        "the element engine failed";
      return yield* failCommand(contents, "injected.evaluate", detail);
    }
    return result.result ?? {};
  });

  /** A point (refused: it names no element) or a snapshot ref in the page's top document. */
  const resolveTarget = Effect.fn("PreviewAutomation.resolveTarget")(function* (
    contents: WebContents,
    target: PreviewAutomationTarget,
  ) {
    if ("point" in target) {
      // Deliberately not "whatever is at those coordinates". This operation
      // needs a specific node, and hit-testing a point would hand it a parent,
      // an overlay or the body -- wrong in a way that looks like it worked.
      return yield* failCommand(
        contents,
        "resolveTarget",
        "a point names a place, not an element; this needs a ref, locator, selector or text",
      );
    }
    if ("ref" in target) {
      // A ref is the `eN` from the aria snapshot, and Playwright's own
      // `aria-ref=` engine is what resolves it against the tree that issued it.
      // Resolving it as anything else -- a node id, an index -- would work
      // right up until the page re-rendered.
      const handle = yield* evaluateInjected(
        contents,
        buildLocatorQueryScript(`aria-ref=${target.ref}`),
      );
      const objectId = handle.objectId;
      if (objectId === undefined) {
        return yield* failCommand(
          contents,
          "resolveTarget",
          `ref ${target.ref} no longer resolves; take a new snapshot and use its refs`,
        );
      }
      const described = (yield* sendCommand(contents, "DOM.describeNode", { objectId })) as {
        node?: { backendNodeId?: number };
      };
      yield* sendCommand(contents, "Runtime.releaseObject", { objectId }).pipe(Effect.ignore);
      const backendNodeId = described.node?.backendNodeId;
      if (backendNodeId === undefined) {
        return yield* failCommand(
          contents,
          "resolveTarget",
          `the element at ref ${target.ref} disappeared; take a new snapshot and try again`,
        );
      }
      return backendNodeId;
    }

    // Named targets (a selector, a locator, text) are `findNamed`'s.
    return yield* failCommand(
      contents,
      "resolveTarget",
      "this target names an element; resolveNode looks for it in the page and its frames",
    );
  });

  /**
   * The element a target names, with the session its node id belongs to. A
   * snapshot ref inside a frame (`f2e7`) resolves in that frame, through the
   * engine there that issued it; one in the page's top document, there. A
   * selector, a locator or text is looked for in the top document and then in
   * each frame (`findNamed`).
   */
  const resolveNode = Effect.fn("PreviewAutomation.resolveNode")(function* (
    contents: WebContents,
    target: PreviewAutomationTarget,
    /** How long a search of the page's frames may take; see `findNamed`. */
    frameBudgetMs = FRAME_SEARCH_BUDGET_MS,
  ) {
    if ("selector" in target || "locator" in target || "text" in target) {
      return yield* findNamed(contents, target, frameBudgetMs);
    }
    const frameRef = "ref" in target ? FRAME_REF.exec(target.ref) : null;
    if (frameRef === null || !("ref" in target)) {
      const backendNodeId = yield* resolveTarget(contents, target);
      return { backendNodeId, sessionId: undefined } satisfies NodeRef;
    }
    const frame = attached.get(contents.id)?.framesByOrdinal.get(Number(frameRef[1]));
    if (frame === undefined) {
      return yield* failCommand(
        contents,
        "resolveTarget",
        `ref ${target.ref} no longer resolves; take a new snapshot and use its refs`,
      );
    }
    const handle = yield* evaluateInjected(
      contents,
      buildLocatorQueryScript(`aria-ref=${target.ref}`),
      { frame },
    );
    const objectId = handle.objectId;
    if (objectId === undefined) {
      return yield* failCommand(
        contents,
        "resolveTarget",
        `ref ${target.ref} no longer resolves; take a new snapshot and use its refs`,
      );
    }
    const described = (yield* sendCommand(
      contents,
      "DOM.describeNode",
      { objectId },
      { sessionId: frame.sessionId },
    ).pipe(Effect.ensuring(releaseInBackground(contents, objectId, frame.sessionId)))) as {
      node?: { backendNodeId?: number };
    };
    const backendNodeId = described.node?.backendNodeId;
    if (backendNodeId === undefined) {
      return yield* failCommand(
        contents,
        "resolveTarget",
        `the element at ref ${target.ref} disappeared; take a new snapshot and try again`,
      );
    }
    return { backendNodeId, sessionId: frame.sessionId } satisfies NodeRef;
  });

  /**
   * The page's content as text with refs, and its frames' content nested
   * under each frame's line (see `snapshot`). Each frame is read in the
   * engine there, under the number its refs carry. A frame that does not
   * answer within what is left of the snapshot's budget, or past its frame
   * count, stays a bare line.
   */
  const snapshotFrame = (
    contents: WebContents,
    tab: AttachedTab,
    frame: InjectedFrame | undefined,
    depth: number,
    budget: SnapshotBudget,
  ): Effect.Effect<string, PreviewCommandError | PreviewTargetMissingError> =>
    Effect.gen(function* () {
      const result = yield* evaluateInjected(contents, buildAriaSnapshotScript(), {
        returnByValue: true,
        ...(frame === undefined ? {} : { frame, timeout: SNAPSHOT_FRAME_TIMEOUT }),
      });
      const text = typeof result.value === "string" ? result.value : "";
      if (depth >= MAX_FRAME_DEPTH) return text;
      const lines: string[] = [];
      for (const line of text.split("\n")) {
        const match = SNAPSHOT_FRAME_LINE.exec(line);
        const remaining = budget.deadline - Date.now();
        if (match === null || remaining <= 0 || budget.frames >= MAX_SNAPSHOT_FRAMES) {
          lines.push(line);
          continue;
        }
        budget.frames += 1;
        const [, indent = "", head = "", ref = ""] = match;
        const inner = yield* frameContents(contents, tab, frame, ref, depth, budget).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(remaining),
            orElse: () => Effect.succeed([] as ReadonlyArray<string>),
          }),
          Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
        );
        if (inner.length === 0) {
          lines.push(line);
          continue;
        }
        lines.push(`${indent}${head}:`);
        for (const innerLine of inner) lines.push(`${indent}  ${innerLine}`);
      }
      return lines.join("\n");
    });

  /** The lines of the frame an `iframe` ref shows, numbered for its refs and recorded for them. */
  const frameContents = (
    contents: WebContents,
    tab: AttachedTab,
    frame: InjectedFrame | undefined,
    ref: string,
    depth: number,
    budget: SnapshotBudget,
  ): Effect.Effect<ReadonlyArray<string>, PreviewCommandError | PreviewTargetMissingError> =>
    Effect.gen(function* () {
      const child = yield* frameAtRef(contents, frame, ref);
      if (child === null) return [];
      const childFrame = recordFrame(contents, tab, frame, child);
      const inner = yield* snapshotFrame(contents, tab, childFrame, depth + 1, budget);
      return inner.split("\n").filter((line) => line.trim() !== "");
    });

  /**
   * A frame found inside `parent` (by a snapshot or a search), numbered for
   * its refs and recorded: its number, and for one in a process of its own,
   * the element it sits in, which is how its points map out to the page.
   */
  const recordFrame = (
    contents: WebContents,
    tab: AttachedTab,
    parent: InjectedFrame | undefined,
    child: FrameOwner,
  ): InjectedFrame => {
    const numbering = frameNumberingOf(contents.id);
    const ordinal = numbering.ordinals.get(child.frameId) ?? numbering.next++;
    numbering.ordinals.set(child.frameId, ordinal);
    const frame: InjectedFrame = { sessionId: child.sessionId, frameId: child.frameId, ordinal };
    tab.framesByOrdinal.set(ordinal, frame);
    if (child.sessionId !== undefined && child.sessionId !== parent?.sessionId) {
      tab.sessionOwners.set(child.sessionId, {
        frameId: child.frameId,
        parentSessionId: parent?.sessionId,
        ownerBackendNodeId: child.ownerBackendNodeId,
      });
    }
    return frame;
  };

  /**
   * The element a selector, a locator or visible text names: in the page's
   * top document if it is there, which is what an agent naming it most likely
   * meant, else in the first frame, in document order, that has it. A target
   * that is wrong rather than absent (an invalid selector, a locator matching
   * several elements) fails where it is found wrong. A frame that does not
   * answer in time is passed over, and the frames get `frameBudgetMs` in all,
   * so a lookup answers before the agent's call runs out.
   */
  const findNamed = Effect.fn("PreviewAutomation.findNamed")(function* (
    contents: WebContents,
    target: NamedTarget,
    frameBudgetMs: number,
  ) {
    if ("text" in target && target.text.trim() === "") {
      return yield* failCommand(contents, "resolveTarget", namedTargetMissing(target));
    }
    const script = buildFindScript(target);
    const top = yield* evaluateInjected(contents, script);
    if (top.objectId !== undefined) return yield* describeFound(contents, top.objectId, undefined);
    const tab = attached.get(contents.id);
    if (tab === undefined || frameBudgetMs <= 0) {
      return yield* failCommand(contents, "resolveTarget", namedTargetMissing(target));
    }
    const deadline = Date.now() + frameBudgetMs;
    const inFrames = Effect.gen(function* () {
      const frames = yield* listFrames(contents, tab, deadline);
      for (const frame of frames) {
        const found = yield* evaluateInjected(contents, script, {
          frame,
          timeout: SNAPSHOT_FRAME_TIMEOUT,
        }).pipe(
          Effect.catchTag("PreviewCommandError", (error) =>
            error.method === "injected.evaluate"
              ? Effect.fail(error)
              : Effect.succeed({} as { objectId?: string }),
          ),
        );
        if (found.objectId !== undefined) {
          return yield* describeFound(contents, found.objectId, frame.sessionId);
        }
      }
      return null;
    });
    const found = yield* inFrames.pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(frameBudgetMs),
        orElse: () => Effect.succeed("timed out" as const),
      }),
    );
    if (found === "timed out") {
      return yield* failCommand(
        contents,
        "resolveTarget",
        `${namedTargetMissing(target)} (some of the page's frames did not answer in time)`,
      );
    }
    return found ?? (yield* failCommand(contents, "resolveTarget", namedTargetMissing(target)));
  });

  /** A found element's node, in the session of the frame it was found in. */
  const describeFound = Effect.fn("PreviewAutomation.describeFound")(function* (
    contents: WebContents,
    objectId: string,
    sessionId: string | undefined,
  ) {
    const described = (yield* sendCommand(
      contents,
      "DOM.describeNode",
      { objectId },
      { sessionId },
    ).pipe(Effect.ensuring(releaseInBackground(contents, objectId, sessionId)))) as {
      node?: { backendNodeId?: number };
    };
    const backendNodeId = described.node?.backendNodeId;
    if (backendNodeId === undefined) {
      return yield* failCommand(
        contents,
        "resolveTarget",
        "the element disappeared as it was found; take a new snapshot and try again",
      );
    }
    return { backendNodeId, sessionId } satisfies NodeRef;
  });

  /**
   * Every frame on show in the page, in document order with each frame's own
   * frames right after it, within a snapshot's depth and count until `deadline`.
   */
  const listFrames = (contents: WebContents, tab: AttachedTab, deadline: number) =>
    Effect.gen(function* () {
      const frames: InjectedFrame[] = [];
      const visit = (
        frame: InjectedFrame | undefined,
        depth: number,
      ): Effect.Effect<void, PreviewTargetMissingError> =>
        Effect.gen(function* () {
          if (depth >= MAX_FRAME_DEPTH) return;
          const owners = yield* frameOwnersIn(contents, frame).pipe(
            Effect.catchTag("PreviewCommandError", () =>
              Effect.succeed([] as ReadonlyArray<FrameOwner>),
            ),
          );
          for (const owner of owners) {
            if (frames.length >= MAX_SNAPSHOT_FRAMES || Date.now() > deadline) return;
            const child = recordFrame(contents, tab, frame, owner);
            frames.push(child);
            yield* visit(child, depth + 1);
          }
        });
      yield* visit(undefined, 0);
      return frames;
    });

  /** The frame elements in one frame's document, in order, each with the frame it shows. */
  const frameOwnersIn = Effect.fn("PreviewAutomation.frameOwnersIn")(function* (
    contents: WebContents,
    frame: InjectedFrame | undefined,
  ) {
    const sessionId = frame?.sessionId;
    // Everything read here, down to the list's own prototype, is let go of
    // together at the end.
    const objectGroup = `threadlines-frame-owners-${++frameOwnerLookups}`;
    return yield* Effect.gen(function* () {
      const list = yield* evaluateInjected(contents, VISIBLE_FRAME_OWNERS_SCRIPT, {
        ...(frame === undefined ? {} : { frame }),
        timeout: SNAPSHOT_FRAME_TIMEOUT,
        objectGroup,
      });
      if (list.objectId === undefined) return [];
      const properties = (yield* sendCommand(
        contents,
        "Runtime.getProperties",
        { objectId: list.objectId, ownProperties: true },
        { sessionId, timeout: SNAPSHOT_FRAME_TIMEOUT },
      )) as {
        result?: ReadonlyArray<{ name?: string; value?: { objectId?: string } }>;
      };
      const elements = (properties.result ?? []).flatMap((property) =>
        /^\d+$/.test(property.name ?? "") && property.value?.objectId !== undefined
          ? [property.value.objectId]
          : [],
      );
      const tab = attached.get(contents.id);
      const owners: FrameOwner[] = [];
      for (const objectId of elements) {
        const described = (yield* sendCommand(
          contents,
          "DOM.describeNode",
          { objectId },
          { sessionId, timeout: SNAPSHOT_FRAME_TIMEOUT },
        ).pipe(Effect.orElseSucceed(() => null))) as {
          node?: { backendNodeId?: number; frameId?: string };
        } | null;
        const frameId = described?.node?.frameId;
        const ownerBackendNodeId = described?.node?.backendNodeId;
        // A frame element with no frame in it yet (not loaded, or emptied).
        if (frameId === undefined || ownerBackendNodeId === undefined) continue;
        owners.push({
          sessionId: tab?.frameSessions.get(frameId) ?? sessionId,
          frameId,
          ownerBackendNodeId,
        });
      }
      return owners;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (contents.isDestroyed() || !contents.debugger.isAttached()) return;
          contents.debugger
            .sendCommand("Runtime.releaseObjectGroup", { objectGroup }, sessionId)
            .catch(() => {});
        }),
      ),
    );
  });

  /**
   * Lets go of a page object without waiting on the page: a frame that stops
   * answering must not hold up a snapshot past its budget.
   */
  const releaseInBackground = (
    contents: WebContents,
    objectId: string,
    sessionId: string | undefined,
  ) =>
    Effect.sync(() => {
      if (contents.isDestroyed() || !contents.debugger.isAttached()) return;
      contents.debugger
        .sendCommand("Runtime.releaseObject", { objectId }, sessionId)
        .catch(() => {});
    });

  /** The frame an `iframe` ref in a snapshot of `frame` shows, and that frame's element. */
  const frameAtRef = Effect.fn("PreviewAutomation.frameAtRef")(function* (
    contents: WebContents,
    frame: InjectedFrame | undefined,
    ref: string,
  ) {
    const sessionId = frame?.sessionId;
    const handle = yield* evaluateInjected(contents, buildLocatorQueryScript(`aria-ref=${ref}`), {
      ...(frame === undefined ? {} : { frame }),
      timeout: SNAPSHOT_FRAME_TIMEOUT,
    });
    const objectId = handle.objectId;
    if (objectId === undefined) return null;
    const described = (yield* sendCommand(
      contents,
      "DOM.describeNode",
      { objectId },
      { sessionId, timeout: SNAPSHOT_FRAME_TIMEOUT },
    ).pipe(Effect.ensuring(releaseInBackground(contents, objectId, sessionId)))) as {
      node?: { backendNodeId?: number; frameId?: string };
    };
    const frameId = described.node?.frameId;
    const ownerBackendNodeId = described.node?.backendNodeId;
    if (frameId === undefined || ownerBackendNodeId === undefined) return null;
    const tab = attached.get(contents.id);
    // A frame in a process of its own is reached through its own session;
    // one in the same process, through the session around it.
    const frameSession = tab?.frameSessions.get(frameId) ?? sessionId;
    return { sessionId: frameSession, frameId, ownerBackendNodeId } satisfies FrameOwner;
  });

  /**
   * Turns a picked node into something that still means something later.
   *
   * Everything is read in one page-side evaluation so the description matches a
   * single moment: reading the tag, then the text, then the box across separate
   * round trips would let the page change underneath and produce a description
   * that never existed.
   */
  const describePickedNode = (send: typeof sendCommand) =>
    Effect.fn("PreviewAutomation.describePickedNode")(function* (
      contents: WebContents,
      backendNodeId: number,
    ) {
      const resolved = yield* send(contents, "DOM.resolveNode", { backendNodeId });
      const objectId = (resolved as { object?: { objectId?: string } }).object?.objectId;
      if (objectId === undefined) {
        return null;
      }

      const description = yield* send(contents, "Runtime.callFunctionOn", {
        objectId,
        returnByValue: true,
        functionDeclaration: `function () {
      const element = this;
      const ownerDoc = element.ownerDocument || document;
      const ownerWin = ownerDoc.defaultView || window;
      // Climb through reachable same-origin frameElement ancestors rather than
      // comparing against window: Runtime.callFunctionOn executes in the
      // resolved node's own iframe realm when picking inside a same-origin frame.
      let topWin = ownerWin;
      for (let climb = 0; topWin && climb < 12; climb += 1) {
        let frameEl = null;
        try {
          frameEl = topWin.frameElement;
        } catch {
          break;
        }
        if (!frameEl || !frameEl.ownerDocument || !frameEl.ownerDocument.defaultView) break;
        topWin = frameEl.ownerDocument.defaultView;
      }
      const topViewportRect = (node) => {
        const raw = node.getBoundingClientRect();
        let dx = 0;
        let dy = 0;
        let win = node.ownerDocument && node.ownerDocument.defaultView;
        let guard = 0;
        while (win && guard < 12) {
          guard += 1;
          let frameEl = null;
          try {
            frameEl = win.frameElement;
          } catch {
            break;
          }
          if (!frameEl) break;
          const fr = frameEl.getBoundingClientRect();
          dx += fr.left;
          dy += fr.top;
          win = frameEl.ownerDocument && frameEl.ownerDocument.defaultView;
        }
        return {
          x: Math.round(raw.x + dx),
          y: Math.round(raw.y + dy),
          width: Math.round(raw.width),
          height: Math.round(raw.height),
        };
      };
      // A path within one root (document or shadow root): id when unique,
      // otherwise tag plus nth-of-type up to a sensible depth. Checks
      // ShadowRoot.children too so direct same-tag children stay distinct.
      const pathInRoot = (node) => {
        const parts = [];
        let current = node;
        while (current && current.nodeType === 1 && parts.length < 5) {
          if (current.id) {
            parts.unshift('#' + CSS.escape(current.id));
            break;
          }
          const tag = current.tagName.toLowerCase();
          const parentEl = current.parentElement;
          const parentContainer =
            parentEl || (current.parentNode && current.parentNode.children ? current.parentNode : null);
          if (!parentContainer) {
            parts.unshift(tag);
            break;
          }
          const siblings = [...parentContainer.children].filter((c) => c.tagName === current.tagName);
          parts.unshift(
            siblings.length > 1 ? tag + ':nth-of-type(' + (siblings.indexOf(current) + 1) + ')' : tag,
          );
          if (!parentEl) break;
          current = parentEl;
        }
        return parts.join(' > ');
      };
      // Walk out through open shadow hosts and same-origin iframes so sibling
      // instances and nested frames stay uniquely addressable.
      const containerPath = [];
      let cursor = element;
      for (let guard = 0; cursor && guard < 12; guard += 1) {
        const root = typeof cursor.getRootNode === 'function' ? cursor.getRootNode() : null;
        if (root && root.host && root.host.nodeType === 1) {
          containerPath.unshift({ kind: 'shadow', selector: pathInRoot(root.host) });
          cursor = root.host;
          continue;
        }
        const doc = cursor.ownerDocument;
        const win = doc && doc.defaultView;
        if (win) {
          let frameEl = null;
          try {
            frameEl = win.frameElement;
          } catch {
            frameEl = null;
          }
          if (frameEl && frameEl.nodeType === 1) {
            containerPath.unshift({ kind: 'frame', selector: pathInRoot(frameEl) });
            cursor = frameEl;
            continue;
          }
        }
        break;
      }
      const rawClassName =
        typeof element.className === 'string'
          ? element.className
          : typeof element.getAttribute === 'function'
            ? element.getAttribute('class') || ''
            : '';
      const className = rawClassName.replace(/\\s+/g, ' ').trim().slice(0, 200);
      const testIdRaw =
        (typeof element.getAttribute === 'function' &&
          (element.getAttribute('data-testid') ||
            element.getAttribute('data-test') ||
            element.getAttribute('data-cy'))) ||
        '';
      const testId = testIdRaw.trim().slice(0, 120);
      const computedStyles = [];
      try {
        const cs = ownerWin.getComputedStyle(element);
        const picks = [
          'display',
          'position',
          'color',
          'background-color',
          'font-size',
          'font-weight',
          'padding',
          'border-radius',
        ];
        for (const prop of picks) {
          const val = (cs.getPropertyValue(prop) || '').trim();
          if (!val) continue;
          if (prop === 'position' && val === 'static') continue;
          if (prop === 'background-color' && (val === 'rgba(0, 0, 0, 0)' || val === 'transparent')) continue;
          if ((prop === 'padding' || prop === 'border-radius') && val === '0px') continue;
          computedStyles.push({ property: prop, value: val.slice(0, 80) });
        }
      } catch {
        // Ignore unavailable computed style.
      }
      let framework = null;
      try {
        const formatDebugSource = (src) => {
          if (!src || typeof src.fileName !== 'string' || !src.fileName.trim()) return null;
          const file = src.fileName.trim();
          const line = typeof src.lineNumber === 'number' ? ':' + src.lineNumber : '';
          const col = typeof src.columnNumber === 'number' ? ':' + src.columnNumber : '';
          return (file + line + col).slice(0, 240);
        };
        const keys = Object.keys(element);
        const reactKey = keys.find(
          (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'),
        );
        if (reactKey) {
          const startFiber = element[reactKey];
          let fiber = startFiber;
          for (let step = 0; fiber && step < 25; step += 1) {
            const type = fiber.type;
            let compName = null;
            if (typeof type === 'function') {
              compName = type.displayName || type.name || null;
            } else if (type && typeof type === 'object') {
              compName =
                type.displayName ||
                (type.render && (type.render.displayName || type.render.name)) ||
                (type.type && (type.type.displayName || type.type.name)) ||
                null;
            }
            if (
              typeof compName === 'string' &&
              compName.trim() !== '' &&
              !compName.startsWith('_') &&
              compName !== 'Fragment' &&
              compName !== 'Suspense'
            ) {
              const source =
                formatDebugSource(startFiber && startFiber._debugSource) ||
                formatDebugSource(fiber._debugSource) ||
                formatDebugSource(fiber._debugOwner && fiber._debugOwner._debugSource);
              const hasDevFiberMeta =
                source !== null ||
                (startFiber && (startFiber._debugOwner !== undefined || startFiber._debugStack !== undefined)) ||
                fiber._debugOwner !== undefined ||
                fiber._debugStack !== undefined;
              if (hasDevFiberMeta) {
                framework = {
                  name: 'react',
                  component: compName.trim().slice(0, 120),
                  ...(source ? { source } : {}),
                  provenance: 'dev-metadata',
                };
              }
              break;
            }
            fiber = fiber.return;
          }
        }
        if (!framework && element.__vueParentComponent) {
          const comp = element.__vueParentComponent;
          const type = comp && comp.type;
          const compName = (type && (type.__name || type.name)) || null;
          if (typeof compName === 'string' && compName.trim() !== '') {
            const file = type && typeof type.__file === 'string' ? type.__file.trim().slice(0, 240) : null;
            framework = {
              name: 'vue',
              component: compName.trim().slice(0, 120),
              ...(file ? { source: file } : {}),
              provenance: 'dev-metadata',
            };
          }
        }
        if (!framework && element.__vue__ && element.__vue__.$options) {
          const opts = element.__vue__.$options;
          const compName = opts.name || opts._componentTag || null;
          if (typeof compName === 'string' && compName.trim() !== '') {
            const file = typeof opts.__file === 'string' ? opts.__file.trim().slice(0, 240) : null;
            framework = {
              name: 'vue',
              component: compName.trim().slice(0, 120),
              ...(file ? { source: file } : {}),
              provenance: 'dev-metadata',
            };
          }
        }
        if (!framework && element.__svelte_meta && element.__svelte_meta.loc) {
          const loc = element.__svelte_meta.loc;
          if (typeof loc.file === 'string' && loc.file.trim() !== '') {
            const file = loc.file.trim();
            const stem = (file.split(/[\\\\/]/).pop() || file).replace(/\\.svelte$/i, '');
            const line = typeof loc.line === 'number' ? ':' + (loc.line + 1) : '';
            framework = {
              name: 'svelte',
              component: stem.slice(0, 120),
              source: (file + line).slice(0, 240),
              provenance: 'dev-metadata',
            };
          }
        }
      } catch {
        framework = null;
      }
      // Spaces collapse but line breaks survive: a heading and the paragraph
      // after it are different lines, and squashing them together reads as one
      // run-on sentence wherever this is shown.
      const text = (element.innerText || element.textContent || '')
        .replace(/[^\\S\\n]+/g, ' ')
        .replace(/\\n{2,}/g, '\\n')
        .trim();
      const inSubframe = ownerWin !== topWin;
      const frameUrl =
        inSubframe && ownerDoc.location && typeof ownerDoc.location.href === 'string'
          ? ownerDoc.location.href
          : null;
      const topUrl =
        topWin && topWin.location && typeof topWin.location.href === 'string'
          ? topWin.location.href
          : location.href;
      return {
        tagName: element.tagName.toLowerCase(),
        selector: pathInRoot(element),
        text: text === '' ? null : text.slice(0, 200),
        rect: topViewportRect(element),
        url: topUrl,
        className: className === '' ? null : className,
        testId: testId === '' ? null : testId,
        computedStyles,
        framework,
        frameUrl,
        containerPath,
      };
    }`,
      });

      yield* send(contents, "Runtime.releaseObject", { objectId }).pipe(Effect.ignore);

      const value = (description as { result?: { value?: Record<string, unknown> } }).result?.value;
      if (value === undefined) {
        return null;
      }

      // Role and name come from the accessibility tree, which is how the agent
      // identifies elements everywhere else in this feature.
      const axNode = yield* send(contents, "Accessibility.getPartialAXTree", {
        backendNodeId,
        fetchRelatives: false,
      }).pipe(Effect.orElseSucceed(() => ({}) as Record<string, unknown>));
      const nodes = (axNode as { nodes?: ReadonlyArray<Record<string, unknown>> }).nodes ?? [];
      const first = nodes[0];
      // An AX property is { type, value } -- the string sits one level down,
      // not two. Reading it a level too deep yielded undefined for every
      // element, which the fallback below then reported as "no role", silently.
      const readValue = (field: unknown): string | null => {
        const raw = (field as { value?: unknown } | undefined)?.value;
        return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
      };

      const className = typeof value.className === "string" ? value.className : null;
      const testId = typeof value.testId === "string" ? value.testId : null;
      const frameUrl = typeof value.frameUrl === "string" ? value.frameUrl : null;
      const computedStyles = Array.isArray(value.computedStyles)
        ? (value.computedStyles as ReadonlyArray<{ property: string; value: string }>)
        : [];
      const containerPath = Array.isArray(value.containerPath)
        ? (value.containerPath as ReadonlyArray<DesktopPreviewContainerStep>)
        : [];
      const framework =
        value.framework !== null && typeof value.framework === "object"
          ? (value.framework as DesktopPreviewFrameworkHint)
          : null;

      return {
        // Both come from the user rather than the DOM; the caller attaches them.
        note: null,
        styleChanges: [],
        tagName: String(value.tagName ?? "element"),
        role: first === undefined ? null : readValue(first.role),
        name: first === undefined ? null : readValue(first.name),
        selector: String(value.selector ?? ""),
        text: (value.text as string | null) ?? null,
        rect: value.rect as { x: number; y: number; width: number; height: number },
        url: contents.getURL() || String(value.url ?? ""),
        ...(className === null ? {} : { className }),
        ...(testId === null ? {} : { testId }),
        ...(computedStyles.length === 0 ? {} : { computedStyles }),
        ...(framework === null ? {} : { framework }),
        ...(frameUrl === null ? {} : { frameUrl }),
        ...(containerPath.length === 0 ? {} : { containerPath }),
      } satisfies DesktopPreviewPickedElement;
    });

  /**
   * Describes the elements an overlay left behind for us.
   *
   * Read back by identity rather than by hit-testing a point again: the second
   * test can land on a different element than the one the user watched light
   * up, and for a region or a circled group no single point names the set at
   * all. Must run before the overlay is torn down, since the teardown is what
   * drops the handles.
   */
  const withAccessibilityEnabled = <A, E, R>(
    contents: WebContents,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.gen(function* () {
        const tab = attached.get(contents.id);
        if (tab === undefined) {
          return null;
        }
        tab.accessibilityUsers += 1;
        // Idempotent in CDP: running on every acquire avoids racing a second
        // caller ahead of an in-flight enable, while refcounting delays disable.
        yield* sendCommand(contents, "Accessibility.enable").pipe(Effect.ignore);
        return tab;
      }),
      () => effect,
      (tab) =>
        Effect.gen(function* () {
          if (tab === null) {
            return;
          }
          tab.accessibilityUsers = Math.max(0, tab.accessibilityUsers - 1);
          if (tab.accessibilityUsers === 0 && attached.get(contents.id) === tab) {
            yield* sendCommand(contents, "Accessibility.disable").pipe(Effect.ignore);
          }
        }),
    );

  const describeStashed = Effect.fn("PreviewAutomation.describeStashed")(function* (
    contents: WebContents,
    stash: string,
    count: number,
  ) {
    if (count <= 0) {
      return [];
    }
    return yield* withAccessibilityEnabled(
      contents,
      Effect.gen(function* () {
        const described: DesktopPreviewPickedElement[] = [];
        for (let index = 0; index < count; index += 1) {
          const handle = (yield* sendCommand(contents, "Runtime.evaluate", {
            expression: `window[${JSON.stringify(stash)}][${index}]`,
          })) as { result?: { objectId?: string } };
          const objectId = handle.result?.objectId;
          if (objectId === undefined) {
            continue;
          }
          const node = (yield* sendCommand(contents, "DOM.describeNode", { objectId })) as {
            node?: { backendNodeId?: number };
          };
          yield* sendCommand(contents, "Runtime.releaseObject", { objectId }).pipe(Effect.ignore);
          const backendNodeId = node.node?.backendNodeId;
          if (backendNodeId === undefined) {
            continue;
          }
          const element = yield* describePickedNode(sendCommand)(contents, backendNodeId);
          if (element !== null) {
            described.push(element);
          }
        }
        return described;
      }),
    );
  });

  const buildStatus = (webContentsId: number, contents: WebContents): DesktopPreviewStatus => {
    const tab = attached.get(webContentsId);
    const dialogs = dialogStates.get(webContentsId)?.events;
    return {
      webContentsId,
      url: contents.getURL(),
      title: contents.getTitle(),
      loading: contents.isLoading(),
      attached: contents.debugger.isAttached(),
      controlEpoch: tab?.controlEpoch ?? 0,
      console: tab?.console ?? [],
      networkFailures: tab?.networkFailures ?? [],
      ...(dialogs !== undefined && dialogs.length > 0 ? { dialogs: [...dialogs] } : {}),
    };
  };

  /**
   * Attaches the debugger, or re-attaches one that has gone.
   *
   * The bookkeeping map is not the question: it records that we set a tab up,
   * not that the debugger is still on it. Only one client may attach at a time,
   * so opening DevTools on the page takes it away from us, and a crashed or
   * reloaded guest drops it too. Asking the map alone meant that once the
   * attachment was lost it never came back, and every command after that failed
   * with "No target available" -- which reads as the whole browser being broken
   * rather than as one thing to redo.
   */
  const attachLocks = new Map<number, Semaphore.Semaphore>();
  const attachLockOf = (webContentsId: number): Semaphore.Semaphore => {
    let lock = attachLocks.get(webContentsId);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      attachLocks.set(webContentsId, lock);
    }
    return lock;
  };

  const attachDebugger = Effect.fn("PreviewAutomation.attachDebugger")(function* (
    webContentsId: number,
  ) {
    // Verify the guest exists before creating a per-id lock entry so destroyed
    // ids cannot leak semaphores.
    yield* resolve(webContentsId);
    return yield* attachLockOf(webContentsId).withPermits(1)(
      Effect.gen(function* () {
        const contents = yield* resolve(webContentsId);
        const identity = browserIdentity(app);
        if (attached.has(webContentsId) && contents.debugger.isAttached()) {
          return buildStatus(webContentsId, contents);
        }
        // Set up once before, but not attached now: the old listeners belong to an
        // attachment that no longer exists, and leaving them would double every
        // console entry once a new one is made.
        const stale = attached.get(webContentsId);
        if (stale !== undefined) {
          stale.dispose();
          attached.delete(webContentsId);
          frameFields.delete(webContentsId);
        }

        const tab: AttachedTab = {
          contents,
          console: [],
          networkFailures: [],
          networkRequests: [],
          networkByKey: new Map(),
          capturingBodies: false,
          nextRequestSeq: 0,
          childNetworkSessions: new Set(),
          requestUrls: new Map(),
          controlEpoch: 0,
          expectedAgentInputs: [],
          holdUserKeysUntil: 0,
          holdUserKeysToken: 0,
          accessibilityUsers: 0,
          frameSessions: new Map(),
          sessionOwners: new Map(),
          framesByOrdinal: new Map(),
          pageDomainEnabled: false,
          mainFrameId: undefined,
          dispose: () => {},
        };

        let attachedHere = false;
        if (!contents.debugger.isAttached()) {
          yield* Effect.try({
            try: () => contents.debugger.attach("1.3"),
            catch: (cause) =>
              new PreviewCommandError({ webContentsId, method: "debugger.attach", cause }),
          });
          attachedHere = true;
        }
        let committed = false;
        // First, ahead of everything that only the agent needs, and before this
        // waits on anything: the page's first request must already carry the name
        // its site gets (`previewIdentity.ts`).
        const siteIdentity = followSiteIdentity(contents, identity);

        const pushConsole = (entry: DesktopPreviewConsoleEntry) => {
          if (isHostInjectedConsoleEntry(entry)) {
            return;
          }
          const bounded = {
            ...entry,
            text: boundConsoleText(entry.text),
          };
          tab.console.push(bounded);
          if (tab.console.length > MAX_CONSOLE_ENTRIES) tab.console.shift();
          const flowState = flowRecordings.get(webContentsId);
          if (
            flowState !== undefined &&
            (bounded.level === "error" || bounded.level === "warning") &&
            flowState.consoleErrors.length < 50
          ) {
            flowState.consoleErrors.push(bounded);
          }
        };

        const consumeExpectedAgentInput = (kind: "mouseDown" | "mouseWheel") => {
          const now = Date.now();
          tab.expectedAgentInputs = tab.expectedAgentInputs.filter(
            (entry) => entry.expiresAt > now,
          );
          const index = tab.expectedAgentInputs.findIndex((entry) => entry.kind === kind);
          if (index < 0) return false;
          tab.expectedAgentInputs.splice(index, 1);
          return true;
        };
        // Only the user's keys come through here: the agent's are CDP key events,
        // a kind Electron does not report.
        const onBeforeInput = (event: { preventDefault: () => void }, input: { type?: string }) => {
          // The page holds focus only so the agent's keys reach it; a key the user
          // typed meanwhile was meant for wherever they were typing, and in the
          // page it could fire a shortcut or land in the middle of the agent's text.
          // Releases too: a page may act on the keyup of an Enter pressed elsewhere.
          if (Date.now() < tab.holdUserKeysUntil) {
            event.preventDefault();
            return;
          }
          if (input.type !== "keyDown") return;
          tab.controlEpoch += 1;
          clips.get(webContentsId)?.stop();
          onHumanControlOfDialogs(webContentsId, contents);
          reportUserControl(contents, "keyboard");
        };
        const onBeforeMouse = (_event: unknown, input: { type?: string }) => {
          const kind =
            input.type === "mouseDown"
              ? "mouseDown"
              : input.type === "mouseWheel"
                ? "mouseWheel"
                : null;
          if (kind !== null && !consumeExpectedAgentInput(kind)) {
            // A press in the page is the user choosing it; their keys are for it.
            if (kind === "mouseDown") tab.holdUserKeysUntil = 0;
            tab.controlEpoch += 1;
            clips.get(webContentsId)?.stop();
            onHumanControlOfDialogs(webContentsId, contents);
            reportUserControl(contents, kind === "mouseDown" ? "pointer" : "wheel");
          }
        };
        contents.on("before-input-event", onBeforeInput);
        contents.on("before-mouse-event", onBeforeMouse);
        // Not the debugger's `Page.frameNavigated`: on the way to another site
        // that arrives while the old page's frame still counts as focused.
        const onNavigated = () => reportKeyboardLost(contents);
        contents.on("did-navigate", onNavigated);

        // The page's console, its uncaught errors and the browser's own complaints
        // about it, from every frame, as Electron reports them. Never through the
        // debugger's `Runtime.enable`: a page can tell when that is on, and
        // sign-in bot checks look (GoDaddy's refused a hand-typed sign-in for that
        // alone). Nothing in this file may turn it on; bindings and evaluation
        // work without it.
        const onConsole = (details: { level: string; message: string }) => {
          pushConsole({
            level: details.level,
            text: details.message,
            at: new Date().toISOString(),
          });
        };
        contents.on("console-message", onConsole);

        const onMessage = (
          _event: unknown,
          method: string,
          params: Record<string, unknown>,
          sessionId?: string,
        ) => {
          if (method === "Page.screencastFrame" && !sessionId) {
            clips.get(webContentsId)?.paint(params);
            return;
          }
          if (method === "Target.attachedToTarget") {
            const info = params.targetInfo as { targetId?: unknown; type?: unknown } | undefined;
            const childSession = params.sessionId;
            if (typeof childSession !== "string") return;
            // A frame in another process (another site's, or a sandboxed one) or a
            // worker, with a CDP session of its own. Each names the browser for
            // itself, and reports the frames and workers inside it in turn.
            presentIdentityToChild(contents.debugger, siteIdentity.current(), childSession);
            if (
              info?.type === "iframe" ||
              info?.type === "worker" ||
              info?.type === "shared_worker"
            ) {
              tab.childNetworkSessions.add(childSession);
              void contents.debugger
                .sendCommand(
                  "Network.enable",
                  {
                    maxTotalBufferSize: tab.capturingBodies
                      ? NETWORK_CAPTURE_TOTAL_BUFFER_BYTES
                      : 0,
                    maxResourceBufferSize: tab.capturingBodies
                      ? NETWORK_CAPTURE_RESOURCE_BUFFER_BYTES
                      : 0,
                  },
                  childSession,
                )
                .catch(() => {});
            }
            if (info?.type === "iframe" && typeof info.targetId === "string") {
              // Agent input goes straight into a frame's session (`routePoint`).
              // An iframe target's id is its frame's id, as DOM.describeNode names it.
              tab.frameSessions.set(info.targetId, childSession);
              installDialogInterceptorOnChild(contents, dialogStateOf(webContentsId), childSession);
              const flowState = flowRecordings.get(webContentsId);
              if (flowState !== undefined) {
                installFlowRecorderOnChild(contents, flowState, childSession);
              }
            }
            return;
          }
          if (method === "Target.detachedFromTarget") {
            for (const [frameId, frameSession] of tab.frameSessions) {
              if (frameSession === params.sessionId) tab.frameSessions.delete(frameId);
            }
            if (typeof params.sessionId === "string") {
              const detachedSession = params.sessionId;
              tab.childNetworkSessions.delete(detachedSession);
              for (const [key, entry] of tab.networkByKey) {
                if (entry.sessionId === detachedSession) {
                  entry.bodyBuffered = false;
                  tab.networkByKey.delete(key);
                }
              }
              tab.sessionOwners.delete(detachedSession);
              const flowState = flowRecordings.get(webContentsId);
              if (flowState !== undefined) {
                flowState.childNewDocumentScriptIds.delete(detachedSession);
              }
              const dialogState = dialogStates.get(webContentsId);
              if (dialogState !== undefined) {
                dialogState.childNewDocumentScriptIds.delete(detachedSession);
                if (dialogState.lastTargetSessionId === detachedSession) {
                  dialogState.lastTargetSessionId = undefined;
                }
              }
            }
            return;
          }
          if (method === "Runtime.bindingCalled" && params.name === FLOW_RECORDER_BINDING) {
            const flowState = flowRecordings.get(webContentsId);
            if (flowState !== undefined) {
              const parsed = parseFlowRecorderPayload(
                String(params.payload ?? ""),
                flowState.token,
              );
              if (parsed !== null) {
                if (flowState.events.length < MAX_FLOW_EVENTS) {
                  flowState.events.push(
                    toFlowEvent(
                      parsed,
                      Date.now() - flowState.startedAtMs,
                      sanitizeDiagnosticUrl(contents.getURL()),
                    ),
                  );
                } else {
                  flowState.truncated = true;
                }
              }
            }
            return;
          }
          if (method === "Runtime.bindingCalled" && params.name === PREVIEW_DIALOG_BINDING) {
            const passkey = parsePasskeyWatchPayload(String(params.payload ?? ""));
            if (passkey !== null) {
              const trouble = passkeyTroubleOf(contents, passkey.stuck);
              if (trouble !== null) {
                sendToApp(contents, IpcChannels.PREVIEW_PASSKEY_TROUBLE_CHANNEL, trouble);
              }
              return;
            }
            const payload = parsePreviewDialogPayload(String(params.payload ?? ""));
            if (payload !== null) {
              const dialogState = dialogStateOf(webContentsId);
              if (payload.consumedArmed) {
                dialogState.armed = null;
              }
              recordDialogEvent(webContentsId, {
                type: payload.type,
                message: payload.message,
                ...(payload.defaultPrompt === undefined
                  ? {}
                  : { defaultPrompt: payload.defaultPrompt }),
                accepted: payload.accepted,
                ...(payload.promptText === undefined ? {} : { promptText: payload.promptText }),
              });
            }
            return;
          }
          const normalizedSession =
            sessionId !== undefined && sessionId !== "" ? sessionId : undefined;
          const netKey = (cdpRequestId: string) => `${normalizedSession ?? ""}:${cdpRequestId}`;
          if (method === "Network.requestWillBeSent") {
            const cdpRequestId = String(params.requestId ?? "");
            const request = params.request as { url?: string; method?: string } | undefined;
            const rawUrl = typeof request?.url === "string" ? request.url : "";
            if (cdpRequestId !== "" && rawUrl !== "") {
              const key = netKey(cdpRequestId);
              const sanitized = sanitizeDiagnosticUrl(rawUrl);
              tab.requestUrls.delete(key);
              tab.requestUrls.set(key, sanitized);
              if (tab.requestUrls.size > MAX_TRACKED_REQUEST_URLS) {
                const oldestKey = tab.requestUrls.keys().next().value;
                if (oldestKey !== undefined) {
                  tab.requestUrls.delete(oldestKey);
                }
              }
              // Explicit metadata allowlist: never store POST bodies, headers, or raw URLs with secrets.
              const ts = typeof params.timestamp === "number" ? params.timestamp : null;
              const resourceType =
                typeof params.type === "string" && params.type !== "" ? params.type : "Other";
              const origin = extractDiagnosticOrigin(rawUrl);
              const loaderId =
                typeof params.loaderId === "string" && params.loaderId !== ""
                  ? params.loaderId
                  : null;
              const existing = tab.networkByKey.get(key);
              if (existing !== undefined) {
                // Redirect reuses the same CDP requestId; keep latest URL and reset timing.
                existing.url = sanitized;
                existing.origin = origin;
                existing.loaderId = loaderId ?? existing.loaderId;
                existing.resourceType = resourceType;
                existing.startedTimestamp = ts;
                existing.bodyBuffered = tab.capturingBodies;
              } else {
                tab.nextRequestSeq += 1;
                const record: TrackedNetworkRequest = {
                  requestId: `req-${tab.nextRequestSeq}`,
                  cdpRequestId,
                  sessionId: normalizedSession,
                  method:
                    typeof request?.method === "string" && request.method !== ""
                      ? request.method.toUpperCase()
                      : "GET",
                  url: sanitized,
                  origin,
                  loaderId,
                  resourceType,
                  status: null,
                  statusText: null,
                  mimeType: null,
                  startedTimestamp: ts,
                  durationMs: null,
                  encodedBytes: null,
                  errorText: null,
                  at: new Date().toISOString(),
                  finished: false,
                  bodyBuffered: tab.capturingBodies,
                };
                tab.networkByKey.set(key, record);
                tab.networkRequests.push(record);
                if (tab.networkRequests.length > MAX_NETWORK_REQUESTS) {
                  const evicted = tab.networkRequests.shift();
                  if (evicted !== undefined) {
                    const evictedKey = `${evicted.sessionId ?? ""}:${evicted.cdpRequestId}`;
                    if (tab.networkByKey.get(evictedKey) === evicted) {
                      tab.networkByKey.delete(evictedKey);
                    }
                  }
                }
              }
            }
            return;
          }
          if (method === "Network.responseReceived") {
            const cdpRequestId = String(params.requestId ?? "");
            const key = netKey(cdpRequestId);
            const response = params.response as
              | { url?: string; status?: number; statusText?: string; mimeType?: string }
              | undefined;
            const record = tab.networkByKey.get(key);
            if (record !== undefined && response !== undefined) {
              if (typeof response.url === "string" && response.url !== "") {
                record.origin = extractDiagnosticOrigin(response.url);
                record.url = sanitizeDiagnosticUrl(response.url);
              }
              if (
                record.loaderId === null &&
                typeof params.loaderId === "string" &&
                params.loaderId !== ""
              ) {
                record.loaderId = params.loaderId;
              }
              if (typeof response.status === "number") record.status = response.status;
              if (typeof response.statusText === "string") record.statusText = response.statusText;
              if (typeof response.mimeType === "string") record.mimeType = response.mimeType;
            }
            if (response?.status !== undefined && response.status >= 400) {
              const failure: DesktopPreviewNetworkFailure = {
                url: sanitizeDiagnosticUrl(response.url ?? tab.requestUrls.get(key) ?? ""),
                status: response.status,
                errorText: null,
                at: new Date().toISOString(),
              };
              tab.networkFailures.push(failure);
              if (tab.networkFailures.length > MAX_NETWORK_FAILURES) tab.networkFailures.shift();
              const flowState = flowRecordings.get(webContentsId);
              if (flowState !== undefined && flowState.networkFailures.length < 50) {
                flowState.networkFailures.push(failure);
              }
            }
            return;
          }
          if (method === "Network.loadingFinished") {
            const cdpRequestId = String(params.requestId ?? "");
            const key = netKey(cdpRequestId);
            const record = tab.networkByKey.get(key);
            if (record !== undefined) {
              record.finished = true;
              const ts = typeof params.timestamp === "number" ? params.timestamp : null;
              if (ts !== null && record.startedTimestamp !== null) {
                record.durationMs = Math.max(0, Math.round((ts - record.startedTimestamp) * 1000));
              }
              if (typeof params.encodedDataLength === "number") {
                record.encodedBytes = Math.max(0, Math.round(params.encodedDataLength));
              }
            }
            if (cdpRequestId !== "") {
              tab.requestUrls.delete(key);
            }
            return;
          }
          if (method === "Network.loadingFailed") {
            const cdpRequestId = String(params.requestId ?? "");
            const key = netKey(cdpRequestId);
            const errorText = String(params.errorText ?? "request failed");
            const record = tab.networkByKey.get(key);
            if (record !== undefined) {
              record.finished = true;
              record.errorText = errorText;
              record.bodyBuffered = false;
              const ts = typeof params.timestamp === "number" ? params.timestamp : null;
              if (ts !== null && record.startedTimestamp !== null) {
                record.durationMs = Math.max(0, Math.round((ts - record.startedTimestamp) * 1000));
              }
            }
            const failure: DesktopPreviewNetworkFailure = {
              url: record?.url ?? tab.requestUrls.get(key) ?? "",
              status: null,
              errorText,
              at: new Date().toISOString(),
            };
            tab.networkFailures.push(failure);
            tab.requestUrls.delete(key);
            if (tab.networkFailures.length > MAX_NETWORK_FAILURES) tab.networkFailures.shift();
            const flowState = flowRecordings.get(webContentsId);
            if (flowState !== undefined && flowState.networkFailures.length < 50) {
              flowState.networkFailures.push(failure);
            }
            return;
          }
          // Non-network page events apply only to the top session.
          if (normalizedSession !== undefined) return;
          if (method === "Log.entryAdded") {
            // Only what the page's console never carries: a resource that failed
            // to load. The rest of this log (CSP violations, CORS refusals, mixed
            // content) reaches `onConsole` too, and would be counted twice.
            const entry = params.entry as
              | { level?: string; text?: string; source?: string }
              | undefined;
            if (entry?.source !== "network") return;
            pushConsole({
              level: entry.level ?? "info",
              text: entry.text ?? "",
              at: new Date().toISOString(),
            });
            return;
          }
          if (method === "Page.frameDetached") {
            // A "swap" only moves the frame to another process.
            if (params.reason === "remove") reportKeyboardLost(contents);
            return;
          }
          if (method === "Page.frameNavigated") {
            const frame = params.frame as
              | { id?: string; parentId?: string; loaderId?: string }
              | undefined;
            // Only the main frame: an iframe navigating is not a new page, and
            // clearing on it would discard the diagnostics being asked about.
            if (frame?.parentId === undefined) {
              tab.mainFrameId = typeof frame?.id === "string" ? frame.id : undefined;
              const committedLoaderId =
                typeof frame?.loaderId === "string" && frame.loaderId !== ""
                  ? frame.loaderId
                  : null;
              // Retain requests belonging to the committed navigation (the main
              // document request arrives before Page.frameNavigated commits it).
              const retained =
                committedLoaderId === null
                  ? []
                  : tab.networkRequests.filter((entry) => entry.loaderId === committedLoaderId);
              tab.console.length = 0;
              tab.networkFailures.length = 0;
              tab.networkRequests.length = 0;
              tab.networkByKey.clear();
              tab.requestUrls.clear();
              for (const entry of retained) {
                const key = `${entry.sessionId ?? ""}:${entry.cdpRequestId}`;
                tab.networkRequests.push(entry);
                tab.networkByKey.set(key, entry);
                if (!entry.finished) {
                  tab.requestUrls.set(key, entry.url);
                }
                if ((entry.status !== null && entry.status >= 400) || entry.errorText !== null) {
                  tab.networkFailures.push({
                    url: entry.url,
                    status: entry.status,
                    errorText: entry.errorText,
                    at: entry.at,
                  });
                }
              }
              const dialogState = dialogStates.get(webContentsId);
              if (dialogState !== undefined) {
                dialogState.lastTargetSessionId = undefined;
                if (!dialogState.navigationArmed) {
                  dialogState.armed = null;
                }
                // Without `Runtime.enable`, CDP bindings are per execution context,
                // so re-attach the binding on each new document and flush any
                // dialog events queued during inline load scripts.
                const rebindSource = buildPreviewDialogScript({
                  token: dialogState.token,
                  intercept: shouldInterceptDialogs(contents, dialogState),
                  armed: dialogState.navigationArmed ? dialogState.armed : null,
                });
                void contents.debugger
                  .sendCommand("Runtime.addBinding", { name: PREVIEW_DIALOG_BINDING })
                  .then(() =>
                    contents.debugger.sendCommand("Runtime.evaluate", { expression: rebindSource }),
                  )
                  .catch(() => {});
              }
              const flowState = flowRecordings.get(webContentsId);
              if (flowState !== undefined && typeof frame?.id === "string") {
                const source = buildFlowRecorderScript(flowState.token);
                void contents.debugger
                  .sendCommand("Runtime.addBinding", {
                    name: FLOW_RECORDER_BINDING,
                    executionContextName: FLOW_RECORDER_WORLD_NAME,
                  })
                  .then(() => installFlowRecorderIntoFrameTree(contents, source))
                  .catch(() => {});
              }
              // A new page's frames: refs into the old ones' stop resolving. The
              // numbering runs on, so an old ref never matches a new frame.
              tab.framesByOrdinal.clear();
              frameNumbering.get(webContentsId)?.ordinals.clear();
            }
          }
        };

        // Held for the cleanup below: a page that closes itself is destroyed before
        // its debugger detaches, and reading `contents.debugger` then throws.
        const pageDebugger = contents.debugger;
        pageDebugger.on("message", onMessage);
        trackDestruction(webContentsId, contents);
        // Electron tells us when the attachment goes -- DevTools opening, the guest
        // crashing, someone calling detach. Dropping the record here is what lets
        // the next command notice and rebuild rather than fail.
        const onDetach = () => {
          attached.get(webContentsId)?.dispose();
          attached.delete(webContentsId);
          frameFields.delete(webContentsId);
          // Detaching the debugger drops Chromium's frozen and focus-emulation
          // overrides; only Electron's `working` background-throttling override survives.
          const entry = lifecycles.get(webContentsId);
          if (entry !== undefined && entry.state !== "working") {
            entry.state = "active";
          }
        };
        pageDebugger.on("detach", onDetach);
        tab.dispose = () => {
          clips.get(webContentsId)?.stop();
          siteIdentity.stop();
          pageDebugger.off("message", onMessage);
          pageDebugger.off("detach", onDetach);
          contents.off("before-input-event", onBeforeInput);
          contents.off("before-mouse-event", onBeforeMouse);
          contents.off("did-navigate", onNavigated);
          contents.off("console-message", onConsole);
        };
        attached.set(webContentsId, tab);

        return yield* Effect.gen(function* () {
          // Best effort. Without it, frames in other processes and workers are not
          // told the browser's name separately, and input meant for such a frame
          // lands as it did before, on the frame's element.
          yield* sendCommand(contents, "Target.setAutoAttach", CHILD_TARGET_AUTO_ATTACH).pipe(
            Effect.ignore,
          );

          yield* sendCommand(contents, "Page.enable");
          tab.pageDomainEnabled = true;
          ensureUnloadListener(contents);
          const dialogState = dialogStateOf(webContentsId);
          // Reset stale CDP script ids from any prior attachment on this guest.
          dialogState.newDocumentScriptId = undefined;
          dialogState.childNewDocumentScriptIds.clear();
          yield* sendCommand(contents, "Runtime.addBinding", {
            name: PREVIEW_DIALOG_BINDING,
          }).pipe(Effect.ignore);
          yield* syncDialogInterceptor(contents, dialogState, {
            armed: dialogState.navigationArmed ? dialogState.armed : null,
            updateNewDocument: true,
          }).pipe(Effect.ignore);
          // We only record request URLs and failures and never call
          // `Network.getResponseBody`, so tell Chromium not to buffer response bodies.
          yield* sendCommand(contents, "Network.enable", {
            maxTotalBufferSize: 0,
            maxResourceBufferSize: 0,
          });
          yield* sendCommand(contents, "Log.enable");
          // The guest believes it is focused even while the user's caret is
          // elsewhere in the embedding window. Agent input pulls focus onto the
          // <webview> and the web client hands it straight back (browserFocusGuard);
          // without this, that hand-back would fire blur into the page and close
          // the menus and dropdowns the agent just opened. Not for a page set to
          // run in the background: see `setLifecycle`.
          const lifecycleState = lifecycles.get(webContentsId)?.state ?? "active";
          yield* sendCommand(contents, "Emulation.setFocusEmulationEnabled", {
            enabled: runsInFull(lifecycleState),
          }).pipe(Effect.ignore);
          // Electron gives <webview> guests a transparent base canvas, so pages
          // that omit a root background let Threadlines's dark panel show
          // through and produce transparent pixels in capturePage() screenshots.
          // Setting an opaque white default matches Chrome, and Blink still
          // paints #121212 when a page opts into color-scheme: dark.
          yield* sendCommand(contents, "Emulation.setDefaultBackgroundColorOverride", {
            color: { r: 255, g: 255, b: 255, a: 1 },
          }).pipe(Effect.ignore);

          committed = true;
          return buildStatus(webContentsId, contents);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (committed) return;
              tab.dispose();
              if (attached.get(webContentsId) === tab) {
                attached.delete(webContentsId);
                frameFields.delete(webContentsId);
              }
              if (attachedHere && !contents.isDestroyed() && contents.debugger.isAttached()) {
                try {
                  contents.debugger.detach();
                } catch {
                  // Already detached or destroyed.
                }
              }
            }),
          ),
        );
      }),
    );
  });

  const attach = Effect.fn("PreviewAutomation.attach")(function* (
    webContentsId: number,
    options?: {
      readonly visible?: boolean | undefined;
      readonly agentControlled?: boolean | undefined;
    },
  ) {
    const contents = yield* resolve(webContentsId);
    // Before anything else, and outside the debugger's lifecycle: a guest that
    // exists is a guest that can be sent somewhere by its own page.
    ensureNavigationGuard(contents);
    const dialogState = dialogStateOf(webContentsId);
    let dialogConfigChanged = false;
    if (options?.visible !== undefined && dialogState.visible !== options.visible) {
      dialogState.visible = options.visible;
      dialogConfigChanged = true;
    }
    if (options?.agentControlled === true && !dialogState.agentControlled) {
      dialogState.agentControlled = true;
      dialogConfigChanged = true;
    }
    const status = yield* attachDebugger(webContentsId);
    if (dialogConfigChanged) {
      yield* syncDialogInterceptor(contents, dialogState, {
        armed: dialogState.navigationArmed ? dialogState.armed : null,
        updateNewDocument: true,
      }).pipe(Effect.ignore);
    }
    return status;
  });

  /**
   * The tab, with a debugger certainly on it.
   *
   * Every operation goes through this rather than through `resolve`, because
   * the attachment can be taken away at any moment -- DevTools opening on the
   * page is enough -- and the alternative is a browser that works until it
   * quietly does not. Attaching is cheap when it is already attached.
   */
  /**
   * How each page runs, with a one-at-a-time lock per page so a freeze and a
   * wake asked for in quick succession land in that order.
   *
   * Focus emulation is what this turns on and off besides freezing. Chromium
   * implements it by counting the page as captured, and a captured page is a
   * visible one: it is never slowed when hidden, and a freeze is silently
   * ignored. So a page sent to the background loses it, and gets it back when
   * it is next shown or acted on.
   *
   * A `working` page also has background throttling off. Focus emulation keeps
   * a page painting in a hidden window on macOS but not on Windows, where a
   * window closed to the tray stops drawing its pages altogether and a capture
   * waits forever. With throttling off on one page, Electron keeps the whole
   * window drawing, which is why only pages an agent is using get it.
   */
  /**
   * Each guest's frame numbers (the `2` in a ref `f2e7`), by frame id, and the
   * next number to give. Kept for the life of the guest, not of a debugger
   * attachment: DevTools opening and closing would otherwise start the count
   * again, and an old ref would name a new frame. A frame keeps its number
   * across snapshots; on a new page the numbers given so far are forgotten
   * and the count runs on.
   */
  /** Names each frame-owner lookup's object group apart. */
  let frameOwnerLookups = 0;

  interface GuestDialogState {
    readonly token: string;
    visible: boolean;
    agentControlled: boolean;
    armed: ArmedPreviewDialogResponse | null;
    navigationArmed: boolean;
    activeAgentActions: number;
    lastTargetSessionId: string | undefined;
    readonly events: DesktopPreviewDialogEvent[];
    newDocumentScriptId: string | undefined;
    readonly childNewDocumentScriptIds: Map<string, string>;
    unloadListenerInstalled: boolean;
  }

  let nextDialogSeq = 0;
  const dialogStates = new Map<number, GuestDialogState>();

  interface GuestFlowRecordingState {
    readonly token: string;
    readonly startedAtMs: number;
    readonly startedAtIso: string;
    readonly initialUrl: string;
    newDocumentScriptId: string | undefined;
    readonly childNewDocumentScriptIds: Map<string, string>;
    readonly events: DesktopPreviewFlowEvent[];
    readonly consoleErrors: DesktopPreviewConsoleEntry[];
    readonly networkFailures: DesktopPreviewNetworkFailure[];
    truncated: boolean;
    readonly cleanupListeners: () => void;
  }

  const flowRecordings = new Map<number, GuestFlowRecordingState>();

  interface CdpFrameTreeNode {
    frame?: { id?: string };
    childFrames?: ReadonlyArray<CdpFrameTreeNode>;
  }

  const collectFrameIds = (node: CdpFrameTreeNode | undefined, out: string[] = []): string[] => {
    if (node === undefined) return out;
    if (typeof node.frame?.id === "string") out.push(node.frame.id);
    if (Array.isArray(node.childFrames)) {
      for (const child of node.childFrames) {
        collectFrameIds(child, out);
      }
    }
    return out;
  };

  const evalFlowScriptInFrames = async (
    contents: WebContents,
    script: string,
    sessionId?: string,
  ): Promise<void> => {
    if (contents.isDestroyed() || !contents.debugger.isAttached()) return;
    const tree = (await contents.debugger
      .sendCommand("Page.getFrameTree", {}, sessionId)
      .catch(() => ({}))) as { frameTree?: CdpFrameTreeNode };
    const frameIds = collectFrameIds(tree.frameTree);
    for (const frameId of frameIds) {
      const world = (await contents.debugger
        .sendCommand(
          "Page.createIsolatedWorld",
          {
            frameId,
            worldName: FLOW_RECORDER_WORLD_NAME,
            grantUniveralAccess: false,
          },
          sessionId,
        )
        .catch(() => ({}))) as { executionContextId?: unknown };
      if (typeof world.executionContextId === "number") {
        await contents.debugger
          .sendCommand(
            "Runtime.evaluate",
            {
              expression: script,
              contextId: world.executionContextId,
            },
            sessionId,
          )
          .catch(() => {});
      }
    }
  };

  const installFlowRecorderIntoFrameTree = (
    contents: WebContents,
    source: string,
    sessionId?: string,
  ): Promise<void> => evalFlowScriptInFrames(contents, source, sessionId);

  const installFlowRecorderOnChild = (
    contents: WebContents,
    state: GuestFlowRecordingState,
    childSession: string,
  ): void => {
    const source = buildFlowRecorderScript(state.token);
    void contents.debugger
      .sendCommand(
        "Runtime.addBinding",
        { name: FLOW_RECORDER_BINDING, executionContextName: FLOW_RECORDER_WORLD_NAME },
        childSession,
      )
      .catch(() => {});
    void contents.debugger
      .sendCommand(
        "Page.addScriptToEvaluateOnNewDocument",
        { source, worldName: FLOW_RECORDER_WORLD_NAME },
        childSession,
      )
      .then((res) => {
        const identifier = (res as { identifier?: unknown } | undefined)?.identifier;
        if (typeof identifier === "string") {
          state.childNewDocumentScriptIds.set(childSession, identifier);
        }
      })
      .catch(() => {});
    void installFlowRecorderIntoFrameTree(contents, source, childSession);
  };

  const teardownFlowRecording = (
    webContentsId: number,
    contents: WebContents | undefined,
  ): void => {
    const state = flowRecordings.get(webContentsId);
    if (state === undefined) return;
    flowRecordings.delete(webContentsId);
    state.cleanupListeners();
    if (contents !== undefined && !contents.isDestroyed() && contents.debugger.isAttached()) {
      if (state.newDocumentScriptId !== undefined) {
        void contents.debugger
          .sendCommand("Page.removeScriptToEvaluateOnNewDocument", {
            identifier: state.newDocumentScriptId,
          })
          .catch(() => {});
      }
      void evalFlowScriptInFrames(contents, FLOW_RECORDER_TEARDOWN_SCRIPT);
      void contents.debugger
        .sendCommand("Runtime.removeBinding", { name: FLOW_RECORDER_BINDING })
        .catch(() => {});
      const tab = attached.get(webContentsId);
      const childSessions = new Set<string>([
        ...state.childNewDocumentScriptIds.keys(),
        ...(tab?.frameSessions.values() ?? []),
      ]);
      for (const childSession of childSessions) {
        const childScriptId = state.childNewDocumentScriptIds.get(childSession);
        if (childScriptId !== undefined) {
          void contents.debugger
            .sendCommand(
              "Page.removeScriptToEvaluateOnNewDocument",
              { identifier: childScriptId },
              childSession,
            )
            .catch(() => {});
        }
        void evalFlowScriptInFrames(contents, FLOW_RECORDER_TEARDOWN_SCRIPT, childSession);
        void contents.debugger
          .sendCommand("Runtime.removeBinding", { name: FLOW_RECORDER_BINDING }, childSession)
          .catch(() => {});
      }
      state.childNewDocumentScriptIds.clear();
    }
  };
  const dialogStateOf = (webContentsId: number): GuestDialogState => {
    let state = dialogStates.get(webContentsId);
    if (state === undefined) {
      state = {
        token: randomBytes(16).toString("hex"),
        visible: false,
        agentControlled: false,
        armed: null,
        navigationArmed: false,
        activeAgentActions: 0,
        lastTargetSessionId: undefined,
        events: [],
        newDocumentScriptId: undefined,
        childNewDocumentScriptIds: new Map(),
        unloadListenerInstalled: false,
      };
      dialogStates.set(webContentsId, state);
    }
    return state;
  };

  const recordDialogEvent = (
    webContentsId: number,
    event: Omit<DesktopPreviewDialogEvent, "seq">,
  ): void => {
    const state = dialogStateOf(webContentsId);
    nextDialogSeq += 1;
    state.events.push({ seq: nextDialogSeq, ...event });
    if (state.events.length > MAX_PREVIEW_DIALOG_EVENTS) {
      state.events.shift();
    }
  };

  const shouldInterceptDialogs = (contents: WebContents, state: GuestDialogState): boolean => {
    if (!state.visible || state.agentControlled || state.navigationArmed || state.armed !== null) {
      return true;
    }
    const ownerWindow = BrowserWindow.fromWebContents(contents.hostWebContents ?? contents);
    if (ownerWindow !== null && (!ownerWindow.isVisible() || ownerWindow.isMinimized())) {
      return true;
    }
    return false;
  };

  const replaceMainNewDocumentScript = (
    contents: WebContents,
    state: GuestDialogState,
    armedForNewDoc: ArmedPreviewDialogResponse | null,
  ): void => {
    if (contents.isDestroyed() || !contents.debugger.isAttached()) return;
    const prior = state.newDocumentScriptId;
    state.newDocumentScriptId = undefined;
    if (prior !== undefined) {
      void contents.debugger
        .sendCommand("Page.removeScriptToEvaluateOnNewDocument", { identifier: prior })
        .catch(() => {});
    }
    const source = buildPreviewDialogScript({
      token: state.token,
      intercept: shouldInterceptDialogs(contents, state),
      armed: armedForNewDoc,
    });
    void contents.debugger
      .sendCommand("Page.addScriptToEvaluateOnNewDocument", { source })
      .then((res) => {
        const identifier = (res as { identifier?: unknown } | undefined)?.identifier;
        if (typeof identifier === "string") {
          state.newDocumentScriptId = identifier;
        }
      })
      .catch(() => {});
  };

  const ensureUnloadListener = (contents: WebContents): void => {
    const state = dialogStateOf(contents.id);
    if (state.unloadListenerInstalled) return;
    state.unloadListenerInstalled = true;
    contents.on("will-prevent-unload", (event) => {
      if ((state.navigationArmed || state.activeAgentActions > 0) && state.armed?.accept === true) {
        state.armed = null;
        // Strip the armed answer from the new-document script immediately so
        // the destination document cannot spend the same one-shot approval.
        replaceMainNewDocumentScript(contents, state, null);
        event.preventDefault();
        recordDialogEvent(contents.id, { type: "beforeunload", message: "", accepted: true });
        return;
      }
      // Preserve the page's unload veto by default so unsaved edits are never
      // silently discarded. Electron already resolves this without an OS popup.
      recordDialogEvent(contents.id, { type: "beforeunload", message: "", accepted: false });
    });
  };

  const installDialogInterceptorOnChild = (
    contents: WebContents,
    state: GuestDialogState,
    childSession: string,
  ): void => {
    const source = buildPreviewDialogScript({
      token: state.token,
      intercept: shouldInterceptDialogs(contents, state),
      armed: null,
    });
    void contents.debugger
      .sendCommand("Runtime.addBinding", { name: PREVIEW_DIALOG_BINDING }, childSession)
      .catch(() => {});
    void contents.debugger
      .sendCommand("Page.addScriptToEvaluateOnNewDocument", { source }, childSession)
      .then((res) => {
        const identifier = (res as { identifier?: unknown } | undefined)?.identifier;
        if (typeof identifier === "string") {
          state.childNewDocumentScriptIds.set(childSession, identifier);
        }
      })
      .catch(() => {});
    void contents.debugger
      .sendCommand("Runtime.evaluate", { expression: source }, childSession)
      .catch(() => {});
  };

  const syncDialogInterceptor = Effect.fn("PreviewAutomation.syncDialogInterceptor")(function* (
    contents: WebContents,
    state: GuestDialogState,
    options?: {
      readonly targetSessionId?: string | undefined;
      readonly armed?: ArmedPreviewDialogResponse | null | undefined;
      readonly updateNewDocument?: boolean | undefined;
      readonly newDocumentArmed?: ArmedPreviewDialogResponse | null | undefined;
    },
  ) {
    if (contents.isDestroyed() || !contents.debugger.isAttached()) return;
    const intercept = shouldInterceptDialogs(contents, state);
    const armed = options?.armed ?? null;
    const targetSessionId = options?.targetSessionId;
    const tab = attached.get(contents.id);

    if (options?.updateNewDocument === true) {
      if (state.newDocumentScriptId !== undefined) {
        yield* sendCommand(contents, "Page.removeScriptToEvaluateOnNewDocument", {
          identifier: state.newDocumentScriptId,
        }).pipe(Effect.ignore);
        state.newDocumentScriptId = undefined;
      }
      const newDocSource = buildPreviewDialogScript({
        token: state.token,
        intercept,
        armed: options.newDocumentArmed ?? null,
      });
      const added = (yield* sendCommand(contents, "Page.addScriptToEvaluateOnNewDocument", {
        source: newDocSource,
      }).pipe(Effect.orElseSucceed(() => ({})))) as { identifier?: unknown };
      if (typeof added.identifier === "string") {
        state.newDocumentScriptId = added.identifier;
      }
      if (tab !== undefined) {
        const childNewDocSource = buildPreviewDialogScript({
          token: state.token,
          intercept,
          armed: null,
        });
        for (const childSession of tab.frameSessions.values()) {
          const prior = state.childNewDocumentScriptIds.get(childSession);
          if (prior !== undefined) {
            yield* sendCommand(
              contents,
              "Page.removeScriptToEvaluateOnNewDocument",
              { identifier: prior },
              { sessionId: childSession },
            ).pipe(Effect.ignore);
            state.childNewDocumentScriptIds.delete(childSession);
          }
          const childAdded = (yield* sendCommand(
            contents,
            "Page.addScriptToEvaluateOnNewDocument",
            { source: childNewDocSource },
            { sessionId: childSession },
          ).pipe(Effect.orElseSucceed(() => ({})))) as { identifier?: unknown };
          if (typeof childAdded.identifier === "string") {
            state.childNewDocumentScriptIds.set(childSession, childAdded.identifier);
          }
        }
      }
    }

    const mainSource = buildPreviewDialogScript({
      token: state.token,
      intercept,
      armed: targetSessionId === undefined ? armed : null,
    });
    // Without `Runtime.enable`, `Runtime.addBinding` binds only the current
    // execution context, so re-adding it here ensures every newly navigated
    // document gets a live binding and flushes any events queued during load.
    yield* sendCommand(contents, "Runtime.addBinding", {
      name: PREVIEW_DIALOG_BINDING,
    }).pipe(Effect.ignore);
    yield* sendCommand(contents, "Runtime.evaluate", { expression: mainSource }).pipe(
      Effect.ignore,
    );
    if (tab !== undefined) {
      for (const childSession of tab.frameSessions.values()) {
        const childSource = buildPreviewDialogScript({
          token: state.token,
          intercept,
          armed: targetSessionId === childSession ? armed : null,
        });
        yield* sendCommand(
          contents,
          "Runtime.addBinding",
          { name: PREVIEW_DIALOG_BINDING },
          { sessionId: childSession },
        ).pipe(Effect.ignore);
        yield* sendCommand(
          contents,
          "Runtime.evaluate",
          { expression: childSource },
          { sessionId: childSession },
        ).pipe(Effect.ignore);
      }
    }
  });

  const onHumanControlOfDialogs = (webContentsId: number, contents: WebContents): void => {
    const state = dialogStates.get(webContentsId);
    if (state === undefined) return;
    state.agentControlled = false;
    state.armed = null;
    state.navigationArmed = false;
    state.lastTargetSessionId = undefined;
    if (contents.isDestroyed() || !contents.debugger.isAttached()) return;
    const intercept = shouldInterceptDialogs(contents, state);
    const source = buildPreviewDialogScript({
      token: state.token,
      intercept,
      armed: null,
    });
    void contents.debugger.sendCommand("Runtime.evaluate", { expression: source }).catch(() => {});
    const tab = attached.get(webContentsId);
    if (tab !== undefined) {
      for (const childSession of tab.frameSessions.values()) {
        void contents.debugger
          .sendCommand("Runtime.evaluate", { expression: source }, childSession)
          .catch(() => {});
      }
    }
    replaceMainNewDocumentScript(contents, state, null);
  };

  const resolveActiveKeyboardSession = (
    webContentsId: number,
    state: GuestDialogState,
  ): string | undefined => {
    const candidate = state.lastTargetSessionId;
    if (candidate === undefined) return undefined;
    const tab = attached.get(webContentsId);
    if (tab === undefined) return undefined;
    for (const sessionId of tab.frameSessions.values()) {
      if (sessionId === candidate) return candidate;
    }
    state.lastTargetSessionId = undefined;
    return undefined;
  };

  const withAgentDialogScope = <A, E>(
    contents: WebContents,
    targetSessionId: string | undefined,
    effect: Effect.Effect<A, E>,
    options?: { readonly recordTargetSession?: boolean | undefined },
  ): Effect.Effect<A, E> =>
    Effect.gen(function* () {
      const state = dialogStateOf(contents.id);
      const wasAgentControlled = state.agentControlled;
      state.agentControlled = true;
      state.activeAgentActions += 1;
      if (options?.recordTargetSession === true) {
        state.lastTargetSessionId = targetSessionId;
      }
      const armedToUse = state.armed;
      yield* syncDialogInterceptor(contents, state, {
        targetSessionId,
        armed: armedToUse,
        updateNewDocument: !wasAgentControlled,
      }).pipe(Effect.ignore);
      return yield* effect.pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            state.activeAgentActions = Math.max(0, state.activeAgentActions - 1);
            // Expire any unused armed response after the single next action so
            // it cannot authorize an unrelated later navigation or click.
            if (state.activeAgentActions === 0 && !state.navigationArmed) {
              state.armed = null;
            }
            yield* syncDialogInterceptor(contents, state, {
              targetSessionId,
              armed: null,
            }).pipe(Effect.ignore);
          }),
        ),
      );
    });

  const ensureControlEpochUnchanged = (
    contents: WebContents,
    expectedEpoch: number | undefined,
    method: string,
  ): Effect.Effect<void, PreviewCommandError> => {
    if (expectedEpoch === undefined) return Effect.void;
    const currentEpoch = attached.get(contents.id)?.controlEpoch;
    if (currentEpoch !== undefined && currentEpoch !== expectedEpoch) {
      return failCommand(contents, method, "the user took control of this tab");
    }
    return Effect.void;
  };

  const trackedDestruction = new WeakSet<WebContents>();
  // Registered once per guest (outside `tab.dispose`) so detaching the debugger
  // (e.g. opening DevTools) never drops cleanup for `frameNumbering` and `lifecycles`.
  const trackDestruction = (webContentsId: number, contents: WebContents) => {
    if (trackedDestruction.has(contents)) return;
    trackedDestruction.add(contents);
    const onRenderGone = () => {
      pendingPicks.get(webContentsId)?.supersede();
      drawGenerations.set(webContentsId, (drawGenerations.get(webContentsId) ?? 0) + 1);
      drawWaitGenerations.set(webContentsId, (drawWaitGenerations.get(webContentsId) ?? 0) + 1);
      drawActiveModes.delete(webContentsId);
      drawWaiters.get(webContentsId)?.();
      drawTokens.delete(webContentsId);
      attached.get(webContentsId)?.dispose();
      attached.delete(webContentsId);
      frameFields.delete(webContentsId);
      const previousLifecycle = lifecycles.get(webContentsId);
      if (previousLifecycle?.state === "working" && !contents.isDestroyed()) {
        try {
          contents.setBackgroundThrottling(true);
        } catch {
          // Best-effort throttling restore when a working guest renderer dies.
        }
      }
      lifecycles.delete(webContentsId);
    };
    contents.on("render-process-gone", onRenderGone);
    contents.once("destroyed", () => {
      contents.off("render-process-gone", onRenderGone);
      pendingPicks.get(webContentsId)?.supersede();
      drawWaiters.get(webContentsId)?.();
      drawTokens.delete(webContentsId);
      drawGenerations.delete(webContentsId);
      drawWaitGenerations.delete(webContentsId);
      drawActiveModes.delete(webContentsId);
      frameNumbering.delete(webContentsId);
      attached.get(webContentsId)?.dispose();
      attached.delete(webContentsId);
      frameFields.delete(webContentsId);
      attachLocks.delete(webContentsId);
      lifecycles.delete(webContentsId);
      dialogStates.delete(webContentsId);
    });
  };

  const frameNumbering = new Map<
    number,
    { readonly ordinals: Map<string, number>; next: number }
  >();
  const frameNumberingOf = (webContentsId: number) => {
    let numbering = frameNumbering.get(webContentsId);
    if (numbering === undefined) {
      numbering = { ordinals: new Map(), next: 1 };
      frameNumbering.set(webContentsId, numbering);
    }
    return numbering;
  };

  const lifecycles = new Map<
    number,
    { state: DesktopPreviewLifecycleState; readonly lock: Semaphore.Semaphore }
  >();
  const lifecycleOf = (webContentsId: number) => {
    let entry = lifecycles.get(webContentsId);
    if (entry === undefined) {
      entry = { state: "active", lock: Semaphore.makeUnsafe(1) };
      lifecycles.set(webContentsId, entry);
    }
    return entry;
  };

  const setLifecycle = Effect.fn("PreviewAutomation.setLifecycle")(function* (
    webContentsId: number,
    state: DesktopPreviewLifecycleState,
  ) {
    yield* resolve(webContentsId);
    const entry = lifecycleOf(webContentsId);
    yield* entry.lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* resolve(webContentsId);
        const alreadyAttached = attached.has(webContentsId) && current.debugger.isAttached();
        if (entry.state === state && alreadyAttached) return;
        const from: DesktopPreviewLifecycleState = alreadyAttached
          ? entry.state
          : entry.state === "working"
            ? "working"
            : "active";
        if (!alreadyAttached && state === "active") {
          if (from === "working") {
            // Kept by Electron for the page's life, new renderers included.
            current.setBackgroundThrottling(true);
          }
          entry.state = "active";
          return;
        }
        entry.state = from;
        yield* attach(webContentsId);
        const contents = yield* resolve(webContentsId);
        if (from === state) {
          return;
        }
        if (from === "frozen") {
          yield* sendCommand(contents, "Page.setWebLifecycleState", { state: "active" });
        }
        if (runsInFull(from) !== runsInFull(state)) {
          yield* sendCommand(contents, "Emulation.setFocusEmulationEnabled", {
            enabled: runsInFull(state),
          });
        }
        if ((from === "working") !== (state === "working")) {
          // Kept by Electron for the page's life, new renderers included.
          contents.setBackgroundThrottling(state !== "working");
          if (state === "working") yield* ensureDrawn(contents);
        }
        if (state === "frozen") {
          yield* sendCommand(contents, "Page.setWebLifecycleState", { state: "frozen" });
        }
        entry.state = state;
      }),
    );
  });

  const resolveAttached = Effect.fn("PreviewAutomation.resolveAttached")(function* (
    webContentsId: number,
  ) {
    yield* attach(webContentsId);
    // A frozen page answers nothing, so a command for one would only time out,
    // and one without focus emulation can lose its menus to a blur. The panel
    // readies pages before acting on them; this is the backstop.
    if (!runsInFull(lifecycles.get(webContentsId)?.state ?? "active")) {
      yield* setLifecycle(webContentsId, "active");
    }
    return yield* resolve(webContentsId);
  });

  /** The centre of an element, in the page's top viewport. */
  const centerOf = Effect.fn("PreviewAutomation.centerOf")(function* (
    contents: WebContents,
    node: NodeRef,
  ) {
    const { backendNodeId, sessionId } = node;
    const box = (yield* sendCommand(
      contents,
      "DOM.getBoxModel",
      { backendNodeId },
      { sessionId },
    )) as {
      model?: { content?: ReadonlyArray<number> };
    };
    const quad = box.model?.content;
    if (quad === undefined || quad.length < 8) {
      return yield* Effect.fail(
        new PreviewCommandError({
          webContentsId: contents.id,
          method: "DOM.getBoxModel",
          cause: `element ${backendNodeId} has no layout box`,
        }),
      );
    }
    // Centre of the border box: the quad is four corner pairs, clockwise.
    const center = {
      x: (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4,
      y: (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4,
    };
    return yield* toPagePoint(contents, sessionId, center);
  });

  /**
   * A point in a frame's session out to the page's top viewport, frame by
   * frame through the elements the frames sit in (recorded by `snapshot`).
   * Input then goes through `routePoint`, as any point does, so it lands in
   * the frame the way a person's click would.
   */
  const toPagePoint = Effect.fn("PreviewAutomation.toPagePoint")(function* (
    contents: WebContents,
    sessionId: string | undefined,
    point: { readonly x: number; readonly y: number },
  ) {
    const owners = attached.get(contents.id)?.sessionOwners;
    let current = sessionId;
    let at = point;
    for (let depth = 0; current !== undefined; depth += 1) {
      const owner = owners?.get(current);
      if (owner === undefined || depth >= MAX_FRAME_DEPTH) {
        return yield* failCommand(
          contents,
          "resolveTarget",
          "the frame this element is in has gone; take a new snapshot and try again",
        );
      }
      const box = (yield* sendCommand(
        contents,
        "DOM.getBoxModel",
        { backendNodeId: owner.ownerBackendNodeId },
        { sessionId: owner.parentSessionId },
      )) as { model?: { content?: ReadonlyArray<number> } };
      const quad = box.model?.content;
      const size = yield* frameViewportSize(contents, owner.frameId, current);
      if (quad === undefined || quad.length < 8 || size === null) {
        return yield* failCommand(
          contents,
          "resolveTarget",
          "the frame this element is in did not say where it is; try again",
        );
      }
      at = applyAffine(frameToParentAffine(quad, size), at);
      current = owner.parentSessionId;
    }
    return at;
  });

  const targetPoint = Effect.fn("PreviewAutomation.targetPoint")(function* (
    contents: WebContents,
    target: PreviewAutomationTarget,
  ) {
    // A point is already the answer. Everything else has to be found first and
    // then reduced to its centre.
    if ("point" in target) {
      return target.point;
    }
    const node = yield* resolveNode(contents, target);
    return yield* centerOf(contents, node);
  });

  /**
   * A frame's own viewport size in its own CSS pixels, scrollbars included,
   * read in a world of the panel's own so the page cannot misreport it; null
   * when the frame does not answer promptly.
   */
  const frameViewportSize = Effect.fn("PreviewAutomation.frameViewportSize")(function* (
    contents: WebContents,
    frameId: string,
    sessionId: string,
  ) {
    const world = (yield* sendCommand(
      contents,
      "Page.createIsolatedWorld",
      { frameId, worldName: FRAME_METRICS_WORLD_NAME, grantUniveralAccess: false },
      { sessionId, timeout: FRAME_ROUTE_TIMEOUT },
    ).pipe(Effect.orElseSucceed(() => null))) as { executionContextId?: number } | null;
    if (world?.executionContextId === undefined) return null;
    const read = (yield* sendCommand(
      contents,
      "Runtime.evaluate",
      {
        expression: "[innerWidth, innerHeight]",
        contextId: world.executionContextId,
        returnByValue: true,
      },
      { sessionId, timeout: FRAME_ROUTE_TIMEOUT },
    ).pipe(Effect.orElseSucceed(() => null))) as { result?: { value?: unknown } } | null;
    const value = read?.result?.value;
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [width, height] = value as ReadonlyArray<unknown>;
    return typeof width === "number" && typeof height === "number" && width > 0 && height > 0
      ? { width, height }
      : null;
  });

  /**
   * Where agent mouse input at a point in the page goes: the session of the
   * frame under it, and how a page point maps into that frame.
   *
   * Chromium hands input sent to a page to the frame under the point by hit
   * testing the window, and the panel takes a page the user is not looking at
   * out of hit testing (`pointer-events: none` on its element, so the user's
   * own clicks pass through it to the app). A frame running in another
   * process is then out of reach: the input lands on the page's top document,
   * on the frame's element. So the point is followed down through such frames
   * here, and the input is sent straight into the innermost one through its
   * own session. Frames in the page's own process need nothing; the page's
   * input reaches them. Each frame's placement is followed whatever it is (an
   * offset, a CSS zoom, any transform), from the corners Chromium reports for
   * the frame's element and the frame's own size. Within a time budget: past
   * it the input goes to the page, as it did before frames were followed.
   */
  const routePoint = (contents: WebContents, point: { readonly x: number; readonly y: number }) => {
    // Hit test and input use the same pixel, so an overlay's edge cannot fall
    // between them.
    const at = { x: Math.round(point.x), y: Math.round(point.y) };
    return followFrames(contents, at).pipe(
      Effect.timeoutOrElse({
        duration: FRAME_ROUTE_BUDGET,
        orElse: () => Effect.succeed(pageRoute),
      }),
      Effect.map((route) => ({
        sessionId: route.sessionId,
        at: applyAffine(route.toFrame, at),
        toFrame: (page: { readonly x: number; readonly y: number }) =>
          applyAffine(route.toFrame, page),
      })),
    );
  };

  const followFrames = Effect.fn("PreviewAutomation.followFrames")(function* (
    contents: WebContents,
    point: { readonly x: number; readonly y: number },
  ) {
    const frameSessions = attached.get(contents.id)?.frameSessions;
    // A page with no such frames needs no looking.
    if (frameSessions === undefined || frameSessions.size === 0) return pageRoute;
    let route: FrameRoute = pageRoute;
    const visited = new Set<string>();
    for (let depth = 0; depth < MAX_FRAME_DEPTH; depth += 1) {
      const { sessionId } = route;
      const local = applyAffine(route.toFrame, point);
      // The hit test takes document coordinates: the viewport point plus how
      // far the frame is scrolled.
      const metrics = (yield* sendCommand(
        contents,
        "Page.getLayoutMetrics",
        {},
        { sessionId, timeout: FRAME_ROUTE_TIMEOUT },
      ).pipe(Effect.orElseSucceed(() => null))) as {
        cssLayoutViewport?: { pageX?: number; pageY?: number };
      } | null;
      const hit = (yield* sendCommand(
        contents,
        "DOM.getNodeForLocation",
        {
          x: Math.round(local.x + (metrics?.cssLayoutViewport?.pageX ?? 0)),
          y: Math.round(local.y + (metrics?.cssLayoutViewport?.pageY ?? 0)),
        },
        { sessionId, timeout: FRAME_ROUTE_TIMEOUT },
      ).pipe(Effect.orElseSucceed(() => null))) as { backendNodeId?: number } | null;
      if (hit?.backendNodeId === undefined) break;
      const backendNodeId = hit.backendNodeId;
      const described = (yield* sendCommand(
        contents,
        "DOM.describeNode",
        { backendNodeId },
        { sessionId, timeout: FRAME_ROUTE_TIMEOUT },
      ).pipe(Effect.orElseSucceed(() => null))) as {
        node?: { nodeName?: string; frameId?: string };
      } | null;
      // Only a frame's element leads into it: a document's root element
      // carries its own frame's id too.
      const node = described?.node;
      if (node?.frameId === undefined || !FRAME_OWNER_NODE_NAMES.has(node.nodeName ?? "")) break;
      const frameId = node.frameId;
      const frameSession = frameSessions.get(frameId);
      if (frameSession === undefined || visited.has(frameSession)) break;
      const box = (yield* sendCommand(
        contents,
        "DOM.getBoxModel",
        { backendNodeId },
        { sessionId, timeout: FRAME_ROUTE_TIMEOUT },
      ).pipe(Effect.orElseSucceed(() => null))) as {
        model?: { content?: ReadonlyArray<number> };
      } | null;
      const quad = box?.model?.content;
      if (quad === undefined || quad.length < 8) break;
      // Without the frame's own size its placement is unknown: the input
      // stops at the frame mapped so far rather than guess.
      const size = yield* frameViewportSize(contents, frameId, frameSession);
      if (size === null) break;
      const into = frameAffine(quad, size);
      if (into === null) break;
      route = { sessionId: frameSession, toFrame: composeAffine(into, route.toFrame) };
      visited.add(frameSession);
    }
    return route;
  });

  const expectAgentInput = (webContentsId: number, kind: "mouseDown" | "mouseWheel") => {
    attached.get(webContentsId)?.expectedAgentInputs.push({ kind, expiresAt: Date.now() + 1_000 });
  };

  return PreviewAutomation.of({
    attach,
    attachAhead: attachDebugger,
    detach: (webContentsId: number) =>
      Effect.sync(() => {
        const tab = attached.get(webContentsId);
        teardownFlowRecording(webContentsId, tab?.contents);
        if (tab === undefined) return;
        tab.dispose();
        attached.delete(webContentsId);
        frameFields.delete(webContentsId);
        if (!tab.contents.isDestroyed() && tab.contents.debugger.isAttached()) {
          tab.contents.debugger.detach();
        }
      }),
    setNavigationPolicy: Effect.fn("PreviewAutomation.setNavigationPolicy")(function* (
      webContentsId: number,
      access: BrowserSiteAccess,
    ) {
      const contents = yield* resolve(webContentsId);
      const before = scopeAccessOf(contents)?.trustedCertificates ?? [];
      ensureNavigationGuard(contents).access = access;
      recordScopeAccess(contents, access);
      // Trust taken back. Connections made under it stay open and Chromium
      // reuses them without asking again, so the session's connections close
      // and the next load is asked about afresh.
      if (
        before.some((entry) => !isBrowserCertificateTrusted(entry.host, entry.fingerprint, access))
      ) {
        yield* Effect.promise(() => contents.session.closeAllConnections());
      }
    }),
    guardPopup: Effect.fn("PreviewAutomation.guardPopup")(function* (
      openerWebContentsId: number,
      popup: WebContents,
      onRefused: (url: string, host: string) => void,
      onUntrustedCertificate?: SignInPopupCertificateRefusal,
    ) {
      const opener = yield* resolve(openerWebContentsId);
      // Its opener's project, for its certificates and for counting the
      // project's pop-ups.
      scopes.adopt(popup, opener);
      // The opener's own guard object, not a copy: a policy pushed to the page
      // later is the pop-up's policy too.
      armNavigationGuard(popup, ensureNavigationGuard(opener), onRefused, true);
      if (onUntrustedCertificate !== undefined) {
        popupCertificateHandlers.set(popup.id, onUntrustedCertificate);
        popup.once("destroyed", () => popupCertificateHandlers.delete(popup.id));
      }
    }),
    allowSite: Effect.fn("PreviewAutomation.allowSite")(function* (
      webContentsId: number,
      host: string,
      allowAll: boolean,
    ) {
      const contents = yield* resolve(webContentsId);
      const guard = ensureNavigationGuard(contents);
      const access: BrowserSiteAccess = allowAll
        ? { ...guard.access, allowAll: true }
        : { ...guard.access, approvedHosts: withBrowserApproval(guard.access.approvedHosts, host) };
      guard.access = access;
      recordScopeAccess(contents, access);
    }),
    trustCertificate: Effect.fn("PreviewAutomation.trustCertificate")(function* (
      webContentsId: number,
      host: string,
      fingerprint: string,
    ) {
      const contents = yield* resolve(webContentsId);
      const guard = ensureNavigationGuard(contents);
      const access: BrowserSiteAccess = {
        ...guard.access,
        trustedCertificates: withTrustedCertificate(guard.access.trustedCertificates ?? [], {
          host,
          fingerprint,
        }),
      };
      guard.access = access;
      recordScopeAccess(contents, access);
    }),
    status: Effect.fn("PreviewAutomation.status")(function* (webContentsId: number) {
      // Passive read: polling status from the UI must not force debugger
      // reattachment while DevTools is open or wake a background/frozen tab.
      const contents = yield* resolve(webContentsId);
      return buildStatus(webContentsId, contents);
    }),
    hasKeyboard: Effect.fn("PreviewAutomation.hasKeyboard")(function* (webContentsId: number) {
      const contents = yield* resolve(webContentsId);
      return contents.focusedFrame !== null;
    }),
    snapshot: Effect.fn("PreviewAutomation.snapshot")(function* (
      input: DesktopPreviewSnapshotInput,
    ) {
      const contents = yield* resolveAttached(input.webContentsId);
      const tab = attached.get(contents.id);
      const budget: SnapshotBudget = {
        deadline: Date.now() + SNAPSHOT_FRAMES_BUDGET_MS,
        frames: 0,
      };
      const expandFrames = (
        text: string,
        frame: InjectedFrame | undefined,
        depth: number,
      ): Effect.Effect<string, PreviewCommandError | PreviewTargetMissingError> =>
        Effect.gen(function* () {
          if (tab === undefined || depth >= MAX_FRAME_DEPTH) return text;
          const lines: string[] = [];
          for (const line of text.split("\n")) {
            const match = SNAPSHOT_FRAME_LINE.exec(line);
            const remaining = budget.deadline - Date.now();
            if (match === null || remaining <= 0 || budget.frames >= MAX_SNAPSHOT_FRAMES) {
              lines.push(line);
              continue;
            }
            budget.frames += 1;
            const [, indent = "", head = "", ref = ""] = match;
            const inner = yield* frameContents(contents, tab, frame, ref, depth, budget).pipe(
              Effect.timeoutOrElse({
                duration: Duration.millis(remaining),
                orElse: () => Effect.succeed([] as ReadonlyArray<string>),
              }),
              Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
            );
            if (inner.length === 0) {
              lines.push(line);
              continue;
            }
            lines.push(`${indent}${head}:`);
            for (const innerLine of inner) lines.push(`${indent}  ${innerLine}`);
          }
          return lines.join("\n");
        });

      let rawPage = "";
      if (tab !== undefined) {
        if (input.ref !== undefined) {
          const frameMatch = FRAME_REF.exec(input.ref);
          const targetFrame =
            frameMatch === null ? undefined : tab.framesByOrdinal.get(Number(frameMatch[1]));
          if (frameMatch !== null && targetFrame === undefined) {
            return yield* failCommand(
              contents,
              "snapshot",
              `ref ${input.ref} no longer resolves; take a new snapshot and use its refs`,
            );
          }
          const result = yield* evaluateInjected(
            contents,
            buildAriaSnapshotScript({ ref: input.ref }),
            {
              returnByValue: true,
              ...(targetFrame === undefined ? {} : { frame: targetFrame }),
            },
          );
          rawPage = yield* expandFrames(
            typeof result.value === "string" ? result.value : "",
            targetFrame,
            targetFrame === undefined ? 0 : 1,
          );
        } else if (input.selector !== undefined) {
          const script = buildAriaSnapshotScript({ selector: input.selector });
          const topResult = yield* evaluateInjected(contents, script, { returnByValue: true });
          if (typeof topResult.value === "string") {
            rawPage = yield* expandFrames(topResult.value, undefined, 0);
          } else {
            const frames = yield* listFrames(contents, tab, Date.now() + FRAME_SEARCH_BUDGET_MS);
            let matchedFrame: InjectedFrame | undefined;
            let matchedText: string | null = null;
            for (const frame of frames) {
              const found = yield* evaluateInjected(contents, script, {
                frame,
                returnByValue: true,
                timeout: SNAPSHOT_FRAME_TIMEOUT,
              }).pipe(
                Effect.catchTag("PreviewCommandError", (error) =>
                  error.method === "injected.evaluate"
                    ? Effect.fail(error)
                    : Effect.succeed({ value: null }),
                ),
              );
              if (typeof found.value === "string") {
                matchedFrame = frame;
                matchedText = found.value;
                break;
              }
            }
            if (matchedText === null) {
              return yield* failCommand(
                contents,
                "snapshot",
                `no element matches selector ${JSON.stringify(input.selector)}; take a full snapshot or use a different selector`,
              );
            }
            rawPage = yield* expandFrames(matchedText, matchedFrame, 1);
          }
        } else {
          rawPage = yield* snapshotFrame(contents, tab, undefined, 0, budget);
        }
      }

      const maxChars =
        input.maxChars === undefined || !Number.isFinite(input.maxChars)
          ? DEFAULT_MAX_SNAPSHOT_CHARS
          : Math.max(MIN_SNAPSHOT_CHARS, Math.min(MAX_SNAPSHOT_CHARS, Math.round(input.maxChars)));
      let page = rawPage;
      let truncated = false;
      if (rawPage.length > maxChars) {
        truncated = true;
        const cut = rawPage.slice(0, maxChars);
        const lastNewline = cut.lastIndexOf("\n");
        const cleanCut = lastNewline > maxChars * 0.8 ? cut.slice(0, lastNewline) : cut;
        page = `${cleanCut}\n... [truncated; pass selector, ref, or maxChars to inspect a subtree]`;
      }

      return {
        ...buildStatus(input.webContentsId, contents),
        page,
        ...(truncated ? { truncated: true } : {}),
      };
    }),
    historyInfo: Effect.fn("PreviewAutomation.historyInfo")(function* (webContentsId: number) {
      const contents = yield* resolve(webContentsId);
      const history = contents.navigationHistory;
      const index = history.getActiveIndex();
      const backUrl =
        index > 0 && history.canGoBack() ? (history.getEntryAtIndex(index - 1)?.url ?? null) : null;
      const forwardUrl = history.canGoForward()
        ? (history.getEntryAtIndex(index + 1)?.url ?? null)
        : null;
      return { backUrl, forwardUrl } satisfies DesktopPreviewHistoryInfo;
    }),
    historyNavigate: Effect.fn("PreviewAutomation.historyNavigate")(function* (
      input: DesktopPreviewHistoryNavigateInput,
    ) {
      const contents = yield* resolveAttached(input.webContentsId);
      const waitForStop = (trigger: () => void) =>
        Effect.callback<void, PreviewCommandError>((resume) => {
          let settled = false;
          const cleanup = () => {
            clearTimeout(timer);
            if (!contents.isDestroyed()) {
              contents.off("did-stop-loading", onStop);
              contents.off("did-fail-load", onFail);
              contents.off("destroyed", onDestroyed);
            }
          };
          const succeed = () => {
            if (settled) return;
            settled = true;
            cleanup();
            resume(Effect.void);
          };
          const fail = (cause: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            resume(
              Effect.fail(
                new PreviewCommandError({
                  webContentsId: contents.id,
                  method: "navigationHistory",
                  cause,
                }),
              ),
            );
          };
          const onStop = () => succeed();
          const onDestroyed = () => fail("The browser tab closed during navigation.");
          const onFail = (
            _event: unknown,
            errorCode: number,
            errorDescription: string,
            _validatedUrl: string,
            isMainFrame: boolean,
          ) => {
            if (!isMainFrame || errorCode === -3) return;
            fail(
              errorDescription
                ? `Navigation failed (${errorDescription}).`
                : `Navigation failed (error ${errorCode}).`,
            );
          };
          const timer = setTimeout(
            () =>
              fail(
                `Timed out waiting for navigation to finish (${HISTORY_NAVIGATION_TIMEOUT_MS}ms).`,
              ),
            HISTORY_NAVIGATION_TIMEOUT_MS,
          );
          contents.on("did-stop-loading", onStop);
          contents.on("did-fail-load", onFail);
          contents.once("destroyed", onDestroyed);
          try {
            trigger();
          } catch (cause) {
            fail(cause);
          }
          return Effect.sync(() => {
            if (!settled) {
              settled = true;
              cleanup();
            }
          });
        });

      if (input.action === "reload") {
        yield* waitForStop(() => {
          if (input.ignoreCache === true) {
            contents.reloadIgnoringCache();
          } else {
            contents.reload();
          }
        });
        return;
      }

      const history = contents.navigationHistory;
      const offset = input.action === "back" ? -1 : 1;
      const targetIndex = history.getActiveIndex() + offset;
      if (!history.canGoToOffset(offset) || targetIndex < 0) {
        return yield* failCommand(
          contents,
          "navigationHistory",
          input.action === "back"
            ? "There is no previous page in this tab's history."
            : "There is no next page in this tab's history.",
        );
      }
      const entry = history.getEntryAtIndex(targetIndex);
      if (entry === null || entry === undefined) {
        return yield* failCommand(
          contents,
          "navigationHistory",
          input.action === "back"
            ? "There is no previous page in this tab's history."
            : "There is no next page in this tab's history.",
        );
      }
      if (input.expectedUrl !== undefined && entry.url !== input.expectedUrl) {
        return yield* failCommand(
          contents,
          "navigationHistory",
          "Tab history changed while waiting for site approval; retry the action.",
        );
      }
      yield* waitForStop(() => {
        history.goToIndex(targetIndex);
      });
    }),
    select: Effect.fn("PreviewAutomation.select")(function* (input: DesktopPreviewSelectInput) {
      const contents = yield* resolveAttached(input.webContentsId);
      yield* ensureControlEpochUnchanged(contents, input.controlEpoch, "previewSelect");
      const node = yield* resolveNode(contents, input.target);
      const resolved = (yield* sendCommand(
        contents,
        "DOM.resolveNode",
        { backendNodeId: node.backendNodeId },
        { sessionId: node.sessionId },
      )) as { object?: { objectId?: string } };
      const objectId = resolved.object?.objectId;
      if (objectId === undefined) {
        return yield* failCommand(
          contents,
          "previewSelect",
          "The target element is no longer attached to the page.",
        );
      }
      yield* ensureControlEpochUnchanged(contents, input.controlEpoch, "previewSelect");
      const outcome = (yield* withAgentDialogScope(
        contents,
        node.sessionId,
        sendCommand(
          contents,
          "Runtime.callFunctionOn",
          {
            objectId,
            returnByValue: true,
            functionDeclaration: buildSelectOptionFunction(input.values),
          },
          { sessionId: node.sessionId },
        ),
      ).pipe(Effect.ensuring(releaseInBackground(contents, objectId, node.sessionId)))) as {
        result?: { value?: { ok?: boolean; error?: string } };
      };
      if (outcome.result?.value?.ok !== true) {
        return yield* failCommand(
          contents,
          "previewSelect",
          outcome.result?.value?.error ?? "Could not select the requested option.",
        );
      }
    }),
    upload: Effect.fn("PreviewAutomation.upload")(function* (input: DesktopPreviewUploadInput) {
      const contents = yield* resolveAttached(input.webContentsId);
      yield* ensureControlEpochUnchanged(contents, input.controlEpoch, "previewUpload");
      const node = yield* resolveNode(contents, input.target);
      const resolved = (yield* sendCommand(
        contents,
        "DOM.resolveNode",
        { backendNodeId: node.backendNodeId },
        { sessionId: node.sessionId },
      )) as { object?: { objectId?: string } };
      const objectId = resolved.object?.objectId;
      if (objectId === undefined) {
        return yield* failCommand(
          contents,
          "previewUpload",
          "The target file input is no longer attached to the page.",
        );
      }
      const check = (yield* sendCommand(
        contents,
        "Runtime.callFunctionOn",
        {
          objectId,
          returnByValue: true,
          functionDeclaration: `function () {
            if (!this || this.tagName !== "INPUT" || String(this.type || "").toLowerCase() !== "file") {
              return { ok: false, error: "Target is not an <input type=\\"file\\"> element." };
            }
            if (this.disabled) {
              return { ok: false, error: "The file input is disabled." };
            }
            if (!this.multiple && ${input.files.length} > 1) {
              return { ok: false, error: "This file input accepts only one file." };
            }
            return { ok: true };
          }`,
        },
        { sessionId: node.sessionId },
      ).pipe(Effect.ensuring(releaseInBackground(contents, objectId, node.sessionId)))) as {
        result?: { value?: { ok?: boolean; error?: string } };
      };
      if (check.result?.value?.ok !== true) {
        return yield* failCommand(
          contents,
          "previewUpload",
          check.result?.value?.error ?? "Target is not a valid file input.",
        );
      }
      yield* ensureControlEpochUnchanged(contents, input.controlEpoch, "previewUpload");
      yield* withAgentDialogScope(
        contents,
        node.sessionId,
        sendCommand(
          contents,
          "DOM.setFileInputFiles",
          { backendNodeId: node.backendNodeId, files: [...input.files] },
          { sessionId: node.sessionId },
        ).pipe(Effect.asVoid),
      );
    }),
    diagnostics: Effect.fn("PreviewAutomation.diagnostics")(function* (webContentsId: number) {
      // Passive read: never force debugger reattachment when DevTools is open.
      const contents = yield* resolve(webContentsId);
      const tab = attached.get(webContentsId);
      const isAttached = contents.debugger.isAttached() && tab !== undefined;
      const pageUrl = contents.getURL();
      const requests: DesktopPreviewNetworkRequest[] =
        tab === undefined
          ? []
          : tab.networkRequests.map((record) => ({
              requestId: record.requestId,
              method: record.method,
              url: record.url,
              resourceType: record.resourceType,
              status: record.status,
              statusText: record.statusText,
              mimeType: record.mimeType,
              durationMs: record.durationMs,
              encodedBytes: record.encodedBytes,
              errorText: record.errorText,
              at: record.at,
              bodyAvailable:
                record.bodyBuffered &&
                record.finished &&
                record.errorText === null &&
                record.origin !== null &&
                isTextLikeMimeType(record.mimeType) &&
                isBodyCaptureOriginAllowed(record.origin, pageUrl).ok,
            }));
      return {
        attached: isAttached,
        capturingBodies: tab?.capturingBodies ?? false,
        console: tab === undefined ? [] : [...tab.console],
        requests,
      } satisfies DesktopPreviewDiagnostics;
    }),
    diagnosticsControl: Effect.fn("PreviewAutomation.diagnosticsControl")(function* (
      input: DesktopPreviewDiagnosticsControlInput,
    ) {
      if (input.action === "clear" || input.action === "clear-console") {
        yield* resolve(input.webContentsId);
        const tab = attached.get(input.webContentsId);
        if (tab === undefined) return;
        tab.console.length = 0;
        if (input.action === "clear") {
          tab.networkRequests.length = 0;
          tab.networkByKey.clear();
          tab.networkFailures.length = 0;
          tab.requestUrls.clear();
        }
        return;
      }
      const contents = yield* resolveAttached(input.webContentsId);
      const tab = attached.get(input.webContentsId);
      if (tab === undefined) return;
      const enable = input.action === "enable-bodies";
      tab.capturingBodies = enable;
      const params = {
        maxTotalBufferSize: enable ? NETWORK_CAPTURE_TOTAL_BUFFER_BYTES : 0,
        maxResourceBufferSize: enable ? NETWORK_CAPTURE_RESOURCE_BUFFER_BYTES : 0,
      };
      yield* sendCommand(contents, "Network.enable", params);
      for (const childSession of tab.childNetworkSessions) {
        yield* sendCommand(contents, "Network.enable", params, { sessionId: childSession }).pipe(
          Effect.ignore,
        );
      }
    }),
    networkBody: Effect.fn("PreviewAutomation.networkBody")(function* (
      input: DesktopPreviewNetworkBodyInput,
    ) {
      const contents = yield* resolve(input.webContentsId);
      const tab = attached.get(input.webContentsId);
      if (!contents.debugger.isAttached() || tab === undefined) {
        return {
          ok: false,
          reason: "DevTools is open or the debugger is detached; close DevTools to read bodies.",
        } satisfies DesktopPreviewNetworkBodyResult;
      }
      const record = tab.networkRequests.find((entry) => entry.requestId === input.requestId);
      if (record === undefined) {
        return {
          ok: false,
          reason: `No recorded network request with id ${input.requestId}.`,
        } satisfies DesktopPreviewNetworkBodyResult;
      }
      const originCheck = isBodyCaptureOriginAllowed(record.origin ?? "", contents.getURL());
      if (!originCheck.ok) {
        return originCheck satisfies DesktopPreviewNetworkBodyResult;
      }
      if (!isTextLikeMimeType(record.mimeType)) {
        return {
          ok: false,
          reason: "Response body preview is only available for text and JSON responses.",
        } satisfies DesktopPreviewNetworkBodyResult;
      }
      if (!record.bodyBuffered) {
        return {
          ok: false,
          reason:
            "Body capture was off when this request ran. Enable body capture and trigger the request again.",
        } satisfies DesktopPreviewNetworkBodyResult;
      }
      const fetched = yield* sendCommand(
        contents,
        "Network.getResponseBody",
        { requestId: record.cdpRequestId },
        { sessionId: record.sessionId },
      ).pipe(
        Effect.map((value) => value as { body?: string; base64Encoded?: boolean }),
        Effect.orElseSucceed(() => null),
      );
      if (fetched === null || typeof fetched.body !== "string") {
        return {
          ok: false,
          reason: "Response body is no longer buffered by Chromium.",
        } satisfies DesktopPreviewNetworkBodyResult;
      }
      const decoded =
        fetched.base64Encoded === true
          ? Buffer.from(fetched.body, "base64").toString("utf8")
          : fetched.body;
      const trimmed = truncateUtf8Text(decoded, MAX_NETWORK_BODY_BYTES);
      return {
        ok: true,
        body: trimmed.text,
        truncated: trimmed.truncated,
        mimeType: record.mimeType,
        bytes: trimmed.bytes,
      } satisfies DesktopPreviewNetworkBodyResult;
    }),
    setViewport: Effect.fn("PreviewAutomation.setViewport")(function* (
      webContentsId: number,
      size: { width: number | null; height: number | null; mobile?: boolean | undefined },
    ) {
      const contents = yield* resolveAttached(webContentsId);
      // Resizing the element alone leaves the page believing it is still the
      // old size: media queries do not re-evaluate and innerWidth is unchanged,
      // so a narrow frame just clips a desktop layout instead of showing the
      // mobile one. Overriding the metrics is what device mode actually is.
      if (size.width === null || size.height === null) {
        yield* sendCommand(contents, "Emulation.clearDeviceMetricsOverride", {});
        yield* sendCommand(contents, "Emulation.setTouchEmulationEnabled", {
          enabled: false,
        }).pipe(Effect.ignore);
        return;
      }
      const mobile = size.mobile === true;
      yield* sendCommand(contents, "Emulation.setDeviceMetricsOverride", {
        width: size.width,
        height: size.height,
        // Zero means "use the host's", which keeps text crisp on a retina
        // display rather than rendering the page at 1x.
        deviceScaleFactor: 0,
        mobile,
      });
      yield* sendCommand(contents, "Emulation.setTouchEmulationEnabled", {
        enabled: mobile,
        ...(mobile ? { maxTouchPoints: 5 } : {}),
      }).pipe(Effect.ignore);
    }),
    /**
     * Uses DevTools' own element picker rather than injecting a script into the
     * page. The guest keeps its preload stripped and context isolation intact,
     * and the highlight the user sees while choosing is Chromium's, so it
     * behaves exactly as it does in DevTools.
     */
    pickElement: Effect.fn("PreviewAutomation.pickElement")(function* (
      webContentsId: number,
      colorScheme: "light" | "dark",
      mode: DesktopPreviewPickMode,
    ) {
      const contents = yield* resolveAttached(webContentsId);
      const pickToken = randomBytes(16).toString("hex");
      const clampPickCount = (value: unknown): number | null =>
        typeof value === "number" && Number.isInteger(value) && value >= 0
          ? Math.min(value, MAX_PICK_ELEMENTS)
          : null;

      type PickEvent =
        | { readonly kind: "chosen"; readonly count: number }
        | { readonly kind: "final"; readonly result: PickResult | null };
      const eventQueue: PickEvent[] = [];
      let closed = false;
      let superseded = false;
      let listenersAttached = false;
      let overlayInstalled = false;
      let notifyWaiter: (() => void) | null = null;
      const push = (event: PickEvent) => {
        if (closed) return;
        eventQueue.push(event);
        notifyWaiter?.();
      };

      // Wire supersede synchronously before any async CDP setup so cancelling
      // or replacing this pick mid-setup cannot leave an orphan overlay or waiter.
      const token = {
        supersede: () => {
          superseded = true;
          if (pendingPicks.get(webContentsId) === token) {
            pendingPicks.delete(webContentsId);
          }
          push({ kind: "final", result: null });
        },
      };
      pendingPicks.get(webContentsId)?.supersede();
      pendingPicks.set(webContentsId, token);

      const onMessage = (_event: unknown, method: string, params: Record<string, unknown>) => {
        if (method === "Page.frameNavigated") {
          const frame = params.frame as { parentId?: string } | undefined;
          // Main frame only. The document the overlay lived in is gone; any
          // last words it had (the pagehide auto-attach below) arrive on this
          // same ordered stream before this does, so a note in progress is
          // already in the queue and this settles only a truly idle pick.
          if (frame?.parentId === undefined) {
            push({ kind: "final", result: null });
          }
          return;
        }
        if (method !== "Runtime.bindingCalled" || params.name !== PICK_OVERLAY_BINDING) {
          return;
        }
        try {
          const payload = JSON.parse(String(params.payload ?? "{}")) as {
            token?: unknown;
            chosen?: unknown;
            count?: unknown;
            note?: unknown;
            styleChanges?: unknown;
            cancelled?: unknown;
          };
          if (payload.token !== pickToken) {
            return;
          }
          const chosenCount = clampPickCount(payload.chosen);
          if (chosenCount !== null) {
            push({ kind: "chosen", count: chosenCount });
            return;
          }
          const finalCount = clampPickCount(payload.count);
          const note =
            typeof payload.note === "string"
              ? payload.note.slice(0, MAX_ANNOTATION_NOTE_CHARS)
              : null;
          const styleChanges = Array.isArray(payload.styleChanges)
            ? payload.styleChanges
                .filter(
                  (entry): entry is { property: string; from: string; to: string } =>
                    typeof entry === "object" &&
                    entry !== null &&
                    typeof (entry as { property?: unknown }).property === "string" &&
                    typeof (entry as { from?: unknown }).from === "string" &&
                    typeof (entry as { to?: unknown }).to === "string",
                )
                .slice(0, 20)
            : [];
          push({
            kind: "final",
            result:
              payload.cancelled === true || finalCount === null || finalCount < 1
                ? null
                : {
                    count: finalCount,
                    note,
                    styleChanges,
                  },
          });
        } catch {
          // Ignore malformed unauthenticated binding calls from the guest page.
          return;
        }
      };
      const onClosed = () => push({ kind: "final", result: null });

      return yield* Effect.gen(function* () {
        yield* sendCommand(contents, "DOM.enable", {});
        // The binding is how the injected overlay reports back. Adding it twice
        // is harmless, and it must exist before the script that calls it runs.
        // It lasts as long as the document, which is as long as the overlay.
        yield* sendCommand(contents, "Runtime.addBinding", {
          name: PICK_OVERLAY_BINDING,
        }).pipe(Effect.ignore);

        if (superseded) {
          return [] as DesktopPreviewPickedElement[];
        }

        // Attach listeners before installing the overlay so early events
        // cannot be missed.
        contents.debugger.on("message", onMessage);
        contents.debugger.on("detach", onClosed);
        contents.on("render-process-gone", onClosed);
        listenersAttached = true;
        overlayInstalled = true;

        yield* sendCommand(contents, "Runtime.evaluate", {
          expression: buildPickOverlayScript(colorScheme, mode, pickToken),
        });

        if (superseded) {
          return [] as DesktopPreviewPickedElement[];
        }

        const nextEvent = () =>
          new Promise<PickEvent>((resolve) => {
            const take = () => {
              const event = eventQueue.shift();
              if (event === undefined) {
                notifyWaiter = take;
                return;
              }
              notifyWaiter = null;
              resolve(event);
            };
            take();
          });

        // The wait is a loop rather than one promise, because the overlay
        // speaks twice: once when elements are chosen -- so they can be
        // described while they still exist -- and once when the note is
        // settled. Between the two the page is free to die (a dev server
        // reloading it, most often), and the early description is what lets the
        // annotation survive that.
        let earlyDescribed: DesktopPreviewPickedElement[] = [];
        let picked: PickResult | null = null;
        for (;;) {
          const event = yield* Effect.promise(() => nextEvent());
          if (event.kind === "chosen") {
            earlyDescribed = yield* describeStashed(contents, PICK_OVERLAY_STASH, event.count).pipe(
              Effect.orElseSucceed(() => []),
            );
            continue;
          }
          picked = event.result;
          break;
        }

        // Described before the ensuring block runs teardown, because teardown
        // drops the overlay's handles on the elements it chose.
        const described: DesktopPreviewPickedElement[] = [];
        const current = !superseded && pendingPicks.get(webContentsId) === token;
        if (current && picked !== null) {
          let elements = yield* describeStashed(contents, PICK_OVERLAY_STASH, picked.count).pipe(
            Effect.orElseSucceed((): DesktopPreviewPickedElement[] => []),
          );
          // Fewer than were chosen means the document died with the stash --
          // the note arrived from pagehide -- and the descriptions taken at
          // choose time are the ones that still know the elements.
          if (elements.length < picked.count && earlyDescribed.length > elements.length) {
            elements = earlyDescribed;
          }
          for (const element of elements) {
            described.push({
              ...element,
              note: picked.note,
              // Attached to the element they were made on. A region shares one
              // note but tweaks only ever apply to a lone element, so this is
              // never spread across a set.
              styleChanges: picked.styleChanges,
            });
          }
        }
        return described;
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            closed = true;
            if (listenersAttached && !contents.isDestroyed()) {
              contents.debugger.off("message", onMessage);
              contents.debugger.off("detach", onClosed);
              contents.off("render-process-gone", onClosed);
            }
            const active = pendingPicks.get(webContentsId);
            if (active === token) {
              pendingPicks.delete(webContentsId);
            }
            // Tear down when we still own the pick OR when cancelPick cleared
            // the slot while our setup was in flight. Never tear down when a
            // newer pick replaced us in pendingPicks.
            if (
              overlayInstalled &&
              (active === token || active === undefined) &&
              !contents.isDestroyed()
            ) {
              yield* sendCommand(contents, "Runtime.evaluate", {
                expression: PICK_OVERLAY_TEARDOWN_SCRIPT,
              }).pipe(Effect.ignore);
            }
          }),
        ),
      );
    }),
    awaitDrawing: Effect.fn("PreviewAutomation.awaitDrawing")(function* (webContentsId: number) {
      const expectedToken = drawTokens.get(webContentsId);
      const startWaitGen = drawWaitGenerations.get(webContentsId) ?? 0;
      const isInkModeActive = () => {
        const activeMode = drawActiveModes.get(webContentsId);
        return activeMode === "draw" || activeMode === "erase";
      };
      if (expectedToken === undefined || expectedToken === "" || !isInkModeActive()) {
        return null;
      }
      const contents = yield* resolveAttached(webContentsId);
      yield* sendCommand(contents, "DOM.enable", {});
      yield* sendCommand(contents, "Runtime.addBinding", {
        name: DRAW_OVERLAY_BINDING,
      }).pipe(Effect.ignore);

      if (
        drawTokens.get(webContentsId) !== expectedToken ||
        (drawWaitGenerations.get(webContentsId) ?? 0) !== startWaitGen ||
        !isInkModeActive()
      ) {
        return null;
      }

      // Settle any previous waiter before installing ours so it never leaks.
      drawWaiters.get(webContentsId)?.();

      let finishWaiter: (() => void) | null = null;
      const attachedResult = yield* Effect.tryPromise({
        try: () =>
          new Promise<{ note: string | null; count: number } | null>((settle) => {
            let done = false;
            const cleanup = () => {
              if (!contents.isDestroyed()) {
                contents.debugger.off("message", onMessage);
                contents.debugger.off("detach", onClosed);
                contents.off("render-process-gone", onClosed);
              }
              if (finishWaiter !== null && drawWaiters.get(webContentsId) === finishWaiter) {
                drawWaiters.delete(webContentsId);
              }
            };
            const finish = (value: { note: string | null; count: number } | null) => {
              if (done) return;
              done = true;
              cleanup();
              settle(value);
            };
            const onClosed = () => finish(null);
            const onMessage = (
              _event: unknown,
              method: string,
              params: Record<string, unknown>,
            ) => {
              if (method === "Page.frameNavigated") {
                const frame = params.frame as { parentId?: string } | undefined;
                if (frame?.parentId === undefined) {
                  finish(null);
                }
                return;
              }
              if (method !== "Runtime.bindingCalled" || params.name !== DRAW_OVERLAY_BINDING) {
                return;
              }
              try {
                const payload = JSON.parse(String(params.payload ?? "{}")) as {
                  token?: unknown;
                  note?: unknown;
                  count?: unknown;
                  cancelled?: unknown;
                };
                if (payload.token !== expectedToken) {
                  return;
                }
                const count =
                  typeof payload.count === "number" &&
                  Number.isInteger(payload.count) &&
                  payload.count >= 0
                    ? Math.min(payload.count, MAX_DRAW_ELEMENTS)
                    : 0;
                const note =
                  typeof payload.note === "string"
                    ? payload.note.slice(0, MAX_ANNOTATION_NOTE_CHARS)
                    : null;
                finish(payload.cancelled === true ? null : { note, count });
              } catch {
                // Ignore malformed unauthenticated binding calls from the guest page.
                return;
              }
            };
            contents.debugger.on("message", onMessage);
            contents.debugger.on("detach", onClosed);
            contents.on("render-process-gone", onClosed);
            // No timeout: unlike a pick, drawing is not a question waiting on an
            // answer. The mode stays armed until the user puts the pen down,
            // and turning it off is what cancels this.
            finishWaiter = () => finish(null);
            drawWaiters.set(webContentsId, finishWaiter);
          }),
        catch: (cause) =>
          new PreviewCommandError({ webContentsId, method: "Runtime.bindingCalled", cause }),
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (finishWaiter !== null && drawWaiters.get(webContentsId) === finishWaiter) {
              finishWaiter();
            }
          }),
        ),
      );
      if (attachedResult === null) {
        return null;
      }

      // Described while the ink is still up, because the caller photographs the
      // page next and the strokes have to be in the picture.
      const elements = yield* describeStashed(contents, DRAW_OVERLAY_STASH, attachedResult.count);
      return {
        note: attachedResult.note,
        elements: elements.map((element) => ({ ...element, note: attachedResult.note })),
      } satisfies DesktopPreviewDrawing;
    }),
    setAnnotationMode: Effect.fn("PreviewAutomation.setAnnotationMode")(function* (
      webContentsId: number,
      mode: DesktopPreviewAnnotationMode | null,
    ) {
      const gen = (drawGenerations.get(webContentsId) ?? 0) + 1;
      drawGenerations.set(webContentsId, gen);
      if (mode === null || mode === "idle") {
        // Clearing the marks is how a drawing is abandoned and parking them is
        // how it is set aside; either way whoever is waiting on one has to stop
        // waiting rather than outlive the pen. Coming back to it starts a new
        // wait, and the ink is still there to attach.
        drawWaitGenerations.set(webContentsId, (drawWaitGenerations.get(webContentsId) ?? 0) + 1);
        drawWaiters.get(webContentsId)?.();
      }
      let reuseExisting = false;
      let drawToken = "";
      if (mode === null) {
        drawActiveModes.delete(webContentsId);
        drawTokens.delete(webContentsId);
      } else {
        drawActiveModes.set(webContentsId, mode);
        const existingToken = drawTokens.get(webContentsId);
        if (existingToken !== undefined) {
          reuseExisting = true;
          drawToken = existingToken;
        } else {
          drawToken = randomBytes(16).toString("hex");
          drawTokens.set(webContentsId, drawToken);
        }
      }

      const contents = yield* resolveAttached(webContentsId);
      if (drawGenerations.get(webContentsId) !== gen) {
        return;
      }
      if (mode !== null) {
        // A binding lasts only as long as its document. Whoever is waiting on
        // a drawing added it to the page they started on; the overlay drawn
        // now may be on the next one.
        yield* sendCommand(contents, "Runtime.addBinding", {
          name: DRAW_OVERLAY_BINDING,
        }).pipe(Effect.ignore);
        if (drawGenerations.get(webContentsId) !== gen) {
          return;
        }
      }
      // Nothing is read back, so this is a plain evaluation rather than the
      // binding round trip picking needs.
      yield* sendCommand(contents, "Runtime.evaluate", {
        expression:
          mode === null
            ? DRAW_OVERLAY_TEARDOWN_SCRIPT
            : buildDrawOverlayScript(mode, drawToken, { reuseExisting }),
      });
    }),
    revealElement: Effect.fn("PreviewAutomation.revealElement")(function* (
      webContentsId: number,
      selector: string,
      containerPath?: ReadonlyArray<DesktopPreviewContainerStep>,
    ) {
      const contents = yield* resolveAttached(webContentsId);
      const result = (yield* sendCommand(contents, "Runtime.evaluate", {
        expression: buildRevealElementScript(selector, containerPath),
        returnByValue: true,
      })) as { result?: { value?: unknown } };
      return result.result?.value === true;
    }),
    cancelPick: Effect.fn("PreviewAutomation.cancelPick")(function* (webContentsId: number) {
      const contents = yield* resolveAttached(webContentsId);
      pendingPicks.get(webContentsId)?.supersede();
      yield* sendCommand(contents, "Runtime.evaluate", {
        expression: PICK_OVERLAY_TEARDOWN_SCRIPT,
      }).pipe(Effect.ignore);
    }),
    setLifecycle,
    setVisibility: Effect.fn("PreviewAutomation.setVisibility")(function* (
      webContentsId: number,
      visible: boolean,
    ) {
      const contents = yield* resolve(webContentsId);
      trackDestruction(webContentsId, contents);
      const state = dialogStateOf(webContentsId);
      if (state.visible === visible) return;
      state.visible = visible;
      if (contents.debugger.isAttached()) {
        yield* syncDialogInterceptor(contents, state, {
          armed: state.navigationArmed ? state.armed : null,
          updateNewDocument: true,
        }).pipe(Effect.ignore);
      }
    }),
    refreshWindowVisibility: Effect.fn("PreviewAutomation.refreshWindowVisibility")(function* (
      window: BrowserWindow,
    ) {
      if (window.isDestroyed() || window.webContents.isDestroyed()) return;
      const hostId = window.webContents.id;
      for (const contents of webContents.getAllWebContents()) {
        if (contents.isDestroyed() || contents.getType() !== "webview") continue;
        if (contents.hostWebContents?.id !== hostId) continue;
        const state = dialogStates.get(contents.id);
        if (state === undefined || !contents.debugger.isAttached()) continue;
        yield* syncDialogInterceptor(contents, state, {
          armed: state.navigationArmed ? state.armed : null,
          updateNewDocument: true,
        }).pipe(Effect.ignore);
      }
    }),
    setDialogResponse: Effect.fn("PreviewAutomation.setDialogResponse")(function* (
      input: DesktopPreviewSetDialogResponseInput,
    ) {
      const contents = yield* resolveAttached(input.webContentsId);
      const state = dialogStateOf(input.webContentsId);
      if (input.clear === true) {
        state.armed = null;
        yield* syncDialogInterceptor(contents, state, {
          armed: null,
          updateNewDocument: false,
        }).pipe(Effect.ignore);
        return;
      }
      const wasAgentControlled = state.agentControlled;
      state.agentControlled = true;
      state.armed = {
        accept: input.accept,
        ...(input.promptText === undefined ? {} : { promptText: input.promptText }),
      };
      // Keep the page's armed slot empty between actions so a human click
      // cannot accidentally consume an armed answer; only ensure interception
      // is active.
      yield* syncDialogInterceptor(contents, state, {
        armed: null,
        updateNewDocument: !wasAgentControlled,
      }).pipe(Effect.ignore);
    }),
    setNavigationScope: Effect.fn("PreviewAutomation.setNavigationScope")(function* (
      webContentsId: number,
      active: boolean,
    ) {
      const contents = yield* resolveAttached(webContentsId);
      const state = dialogStateOf(webContentsId);
      if (active) {
        state.agentControlled = true;
        state.navigationArmed = true;
        yield* syncDialogInterceptor(contents, state, {
          armed: state.armed,
          updateNewDocument: true,
          newDocumentArmed: state.armed,
        }).pipe(Effect.ignore);
      } else {
        state.navigationArmed = false;
        // Expire any unused armed answer after the navigation finishes.
        state.armed = null;
        yield* syncDialogInterceptor(contents, state, {
          armed: null,
          updateNewDocument: true,
          newDocumentArmed: null,
        }).pipe(Effect.ignore);
      }
    }),
    memory: Effect.sync(() => {
      // Every guest here is a browser page: the window refuses any other
      // webview at attach.
      const byProcess = new Map<number, number[]>();
      const lifecycleStates: Array<{
        readonly webContentsId: number;
        readonly state: DesktopPreviewLifecycleState;
      }> = [];
      for (const contents of webContents.getAllWebContents()) {
        if (contents.isDestroyed() || contents.getType() !== "webview") continue;
        const pid = contents.getOSProcessId();
        const ids = byProcess.get(pid) ?? [];
        ids.push(contents.id);
        byProcess.set(pid, ids);
        const recordedState = lifecycles.get(contents.id)?.state ?? "active";
        const isAttached = attached.has(contents.id) && contents.debugger.isAttached();
        const effectiveState: DesktopPreviewLifecycleState = isAttached
          ? recordedState
          : recordedState === "working"
            ? "working"
            : "active";
        lifecycleStates.push({ webContentsId: contents.id, state: effectiveState });
      }
      const metrics = app.getAppMetrics();
      return {
        processes: [...byProcess].map(([pid, webContentsIds]) => ({
          pid,
          workingSetKb: metrics.find((metric) => metric.pid === pid)?.memory.workingSetSize ?? 0,
          webContentsIds,
        })),
        lifecycles: lifecycleStates,
      };
    }),
    setColorScheme: Effect.fn("PreviewAutomation.setColorScheme")(function* (
      webContentsId: number,
      colorScheme: "light" | "dark",
    ) {
      const contents = yield* resolveAttached(webContentsId);
      // Emulated rather than set on the guest: the page decides what to do with
      // prefers-color-scheme, and pages that ignore it are left alone.
      yield* sendCommand(contents, "Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: colorScheme }],
      });
    }),
    openDevTools: Effect.fn("PreviewAutomation.openDevTools")(function* (webContentsId: number) {
      const contents = yield* resolve(webContentsId);
      // Undocked: the guest is a small pane inside our layout, and devtools
      // docked into it would leave almost nothing of the page visible.
      yield* Effect.sync(() => {
        contents.openDevTools({ mode: "detach" });
      });
    }),
    screenshot: Effect.fn("PreviewAutomation.screenshot")(function* (
      input: DesktopPreviewScreenshotInput,
    ) {
      const contents = yield* resolveAttached(input.webContentsId);
      const forAgent = input.forAgent === true;
      yield* learnScreenLock;
      const lockedAtStart = isScreenLocked();
      // Before anything is measured: this can change the tab's size.
      yield* ensureDrawn(contents);

      const captureFrame = () =>
        Effect.gen(function* () {
          // Bounded by the deadline below, which also says why it ran out.
          yield* evaluateInjected(contents, NEXT_TWO_FRAMES_SCRIPT, {
            returnByValue: true,
            timeout: Duration.infinity,
          });
          return yield* Effect.tryPromise({
            try: () => contents.capturePage(undefined, { stayHidden: false, stayAwake: false }),
            catch: (cause) =>
              new PreviewCommandError({ webContentsId: contents.id, method: "capturePage", cause }),
          });
        }).pipe(
          Effect.timeoutOrElse({
            duration: lockedAtStart ? LOCKED_CAPTURE_TIMEOUT : CDP_COMMAND_TIMEOUT,
            orElse: () =>
              failCommand(
                contents,
                "capturePage",
                lockedAtStart || isScreenLocked() ? SCREEN_LOCKED : PAGE_DID_NOT_DRAW,
              ),
          }),
        );

      const readDevicePixelRatio = () =>
        evaluateInjected(contents, "window.devicePixelRatio", { returnByValue: true }).pipe(
          Effect.map((ratio) => (typeof ratio.value === "number" ? ratio.value : 0)),
        );

      // Element-cropped screenshot: scroll target into view, capture viewport via
      // capturePage (no display-on lock), and crop in device pixel space.
      if (input.target !== undefined) {
        const node = yield* resolveNode(contents, input.target);
        yield* sendCommand(
          contents,
          "DOM.scrollIntoViewIfNeeded",
          { backendNodeId: node.backendNodeId },
          { sessionId: node.sessionId },
        ).pipe(Effect.ignore);
        const captured = yield* captureFrame();
        if (captured.isEmpty()) {
          return yield* failCommand(contents, "capturePage", PAGE_HAS_NO_PICTURE);
        }
        const metrics = (yield* sendCommand(contents, "Page.getLayoutMetrics", {})) as {
          cssVisualViewport?: { clientWidth?: number; clientHeight?: number };
        };
        const viewportW = metrics.cssVisualViewport?.clientWidth ?? 0;
        const viewportH = metrics.cssVisualViewport?.clientHeight ?? 0;
        if (viewportW <= 0 || viewportH <= 0) {
          return yield* failCommand(contents, "capturePage", PAGE_HAS_NO_PICTURE);
        }
        const box = (yield* sendCommand(
          contents,
          "DOM.getBoxModel",
          { backendNodeId: node.backendNodeId },
          { sessionId: node.sessionId },
        )) as { model?: { border?: ReadonlyArray<number>; content?: ReadonlyArray<number> } };
        const quad = box.model?.border ?? box.model?.content;
        if (quad === undefined || quad.length < 8) {
          return yield* failCommand(
            contents,
            "capturePage",
            "Target element has no visible layout box.",
          );
        }
        const corners = [
          yield* toPagePoint(contents, node.sessionId, { x: quad[0]!, y: quad[1]! }),
          yield* toPagePoint(contents, node.sessionId, { x: quad[2]!, y: quad[3]! }),
          yield* toPagePoint(contents, node.sessionId, { x: quad[4]!, y: quad[5]! }),
          yield* toPagePoint(contents, node.sessionId, { x: quad[6]!, y: quad[7]! }),
        ];
        const left = Math.max(0, Math.min(...corners.map((c) => c.x)));
        const top = Math.max(0, Math.min(...corners.map((c) => c.y)));
        const right = Math.min(viewportW, Math.max(...corners.map((c) => c.x)));
        const bottom = Math.min(viewportH, Math.max(...corners.map((c) => c.y)));
        const cssWidth = right - left;
        const cssHeight = bottom - top;
        if (cssWidth < 1 || cssHeight < 1) {
          return yield* failCommand(
            contents,
            "capturePage",
            "Target element is outside the visible viewport or has zero size.",
          );
        }
        const imgSize = captured.getSize();
        const pxPerCssX = imgSize.width / viewportW;
        const pxPerCssY = imgSize.height / viewportH;
        const cropX = Math.max(0, Math.min(imgSize.width - 1, Math.floor(left * pxPerCssX)));
        const cropY = Math.max(0, Math.min(imgSize.height - 1, Math.floor(top * pxPerCssY)));
        const cropW = Math.max(1, Math.min(imgSize.width - cropX, Math.ceil(cssWidth * pxPerCssX)));
        const cropH = Math.max(
          1,
          Math.min(imgSize.height - cropY, Math.ceil(cssHeight * pxPerCssY)),
        );
        const cropped = captured.crop({ x: cropX, y: cropY, width: cropW, height: cropH });
        const width = Math.round(cssWidth);
        const height = Math.round(cssHeight);
        const originX = Math.round(left);
        const originY = Math.round(top);
        if (!forAgent) {
          return {
            dataUrl: `data:image/png;base64,${cropped.toPNG().toString("base64")}`,
            width,
            height,
            originX,
            originY,
            coordinateSpace: "viewport" as const,
          };
        }
        return {
          ...encodeForAgent(cropped, pxPerCssX, input.jpeg === true),
          width,
          height,
          originX,
          originY,
          coordinateSpace: "viewport" as const,
        };
      }

      // Full-page screenshot via bounded scroll + capturePage stitching so we
      // never invoke Page.captureScreenshot (which leaks a display-on lock).
      if (input.fullPage === true) {
        const scrollInfo = (yield* evaluateInjected(
          contents,
          `(() => ({
            scrollX: window.scrollX || 0,
            scrollY: window.scrollY || 0,
            vw: window.innerWidth || document.documentElement.clientWidth || 0,
            vh: window.innerHeight || document.documentElement.clientHeight || 0,
            scrollHeight: Math.max(
              document.documentElement ? document.documentElement.scrollHeight : 0,
              document.body ? document.body.scrollHeight : 0,
            ),
          }))()`,
          { returnByValue: true },
        )).value as
          | {
              scrollX?: unknown;
              scrollY?: unknown;
              vw?: unknown;
              vh?: unknown;
              scrollHeight?: unknown;
            }
          | undefined;
        const finiteOrZero = (value: unknown): number =>
          typeof value === "number" && Number.isFinite(value) ? value : 0;
        const origX = finiteOrZero(scrollInfo?.scrollX);
        const origY = finiteOrZero(scrollInfo?.scrollY);
        const vw = finiteOrZero(scrollInfo?.vw);
        const vh = finiteOrZero(scrollInfo?.vh);
        const totalCssHeight = Math.min(
          Math.max(finiteOrZero(scrollInfo?.scrollHeight), vh),
          MAX_FULL_PAGE_HEIGHT_CSS,
        );
        if (vw <= 0 || vh <= 0 || totalCssHeight <= vh) {
          // Fits in one viewport; fall through to single viewport capture with document space.
          const captured = yield* captureFrame();
          if (forAgent && captured.isEmpty()) {
            return yield* failCommand(contents, "capturePage", PAGE_HAS_NO_PICTURE);
          }
          const width = Math.round(vw);
          const height = Math.round(vh);
          if (!forAgent) {
            return {
              dataUrl: `data:image/png;base64,${captured.toPNG().toString("base64")}`,
              width,
              height,
              originX: 0,
              originY: 0,
              coordinateSpace: "document" as const,
            };
          }
          const dpr = yield* readDevicePixelRatio();
          return {
            ...encodeForAgent(captured, dpr, input.jpeg === true),
            width,
            height,
            originX: 0,
            originY: 0,
            coordinateSpace: "document" as const,
          };
        }

        const stitched = yield* Effect.gen(function* () {
          const bitmapChunks: Buffer[] = [];
          let tileWidthPx = 0;
          let totalRowsPx = 0;
          let pxPerCssY = 1;
          let coveredCssY = 0;

          for (
            let tileIndex = 0;
            tileIndex < MAX_FULL_PAGE_TILES && coveredCssY < totalCssHeight;
            tileIndex += 1
          ) {
            const targetY = coveredCssY;
            const actualYRes = yield* evaluateInjected(
              contents,
              buildInstantScrollScript(origX, targetY),
              { returnByValue: true },
            );
            const actualY = typeof actualYRes.value === "number" ? actualYRes.value : targetY;
            const tile = yield* captureFrame();
            if (tile.isEmpty()) {
              return yield* failCommand(contents, "capturePage", PAGE_HAS_NO_PICTURE);
            }
            const size = tile.getSize();
            if (size.width <= 0 || size.height <= 0) break;
            if (tileIndex === 0) {
              tileWidthPx = size.width;
              pxPerCssY = size.height / vh;
            } else if (size.width !== tileWidthPx) {
              break;
            }
            const raw = tile.toBitmap();
            const stride = tileWidthPx * 4;
            const overlapCss = Math.max(0, coveredCssY - actualY);
            const skipRows = Math.min(size.height, Math.round(overlapCss * pxPerCssY));
            const remainingCss = Math.max(0, totalCssHeight - coveredCssY);
            const takeRows = Math.min(
              size.height - skipRows,
              Math.max(1, Math.round(remainingCss * pxPerCssY)),
            );
            if (takeRows > 0) {
              bitmapChunks.push(raw.subarray(skipRows * stride, (skipRows + takeRows) * stride));
              totalRowsPx += takeRows;
              coveredCssY += takeRows / pxPerCssY;
            }
            // If scroll clamped at the bottom of the page, we are done.
            if (actualY + vh >= totalCssHeight - 1 || (tileIndex > 0 && overlapCss >= vh - 1)) {
              break;
            }
          }

          if (tileWidthPx <= 0 || totalRowsPx <= 0) {
            return yield* failCommand(contents, "capturePage", PAGE_HAS_NO_PICTURE);
          }
          const combined = nativeImage.createFromBitmap(Buffer.concat(bitmapChunks), {
            width: tileWidthPx,
            height: totalRowsPx,
          });
          return {
            image: combined,
            cssHeight: Math.round(totalRowsPx / pxPerCssY),
            pxPerCssX: tileWidthPx / vw,
          };
        }).pipe(
          Effect.ensuring(
            evaluateInjected(contents, buildInstantScrollScript(origX, origY), {
              returnByValue: true,
            }).pipe(Effect.ignore),
          ),
        );

        const width = Math.round(vw);
        if (!forAgent) {
          return {
            dataUrl: `data:image/png;base64,${stitched.image.toPNG().toString("base64")}`,
            width,
            height: stitched.cssHeight,
            originX: 0,
            originY: 0,
            coordinateSpace: "document" as const,
          };
        }
        return {
          ...encodeForAgent(stitched.image, stitched.pxPerCssX, input.jpeg === true),
          width,
          height: stitched.cssHeight,
          originX: 0,
          originY: 0,
          coordinateSpace: "document" as const,
        };
      }

      // Standard viewport screenshot via capturePage (stayAwake: false).
      const captured = yield* captureFrame();
      if (forAgent && captured.isEmpty()) {
        return yield* failCommand(contents, "capturePage", PAGE_HAS_NO_PICTURE);
      }
      const metrics = (yield* sendCommand(contents, "Page.getLayoutMetrics", {})) as {
        cssVisualViewport?: { clientWidth?: number; clientHeight?: number };
      };
      const width = Math.round(metrics.cssVisualViewport?.clientWidth ?? 0);
      const height = Math.round(metrics.cssVisualViewport?.clientHeight ?? 0);
      if (!forAgent) {
        // An empty picture stays empty: the panel reads that as a failed capture.
        return {
          dataUrl: `data:image/png;base64,${captured.toPNG().toString("base64")}`,
          width,
          height,
        };
      }
      const devicePixelRatio = yield* readDevicePixelRatio();
      return {
        ...encodeForAgent(captured, devicePixelRatio, input.jpeg === true),
        width,
        height,
      };
    }),
    click: Effect.fn("PreviewAutomation.click")(function* (input: DesktopPreviewClickInput) {
      const contents = yield* resolveAttached(input.webContentsId);
      const epochAtStart = input.controlEpoch ?? attached.get(contents.id)?.controlEpoch;
      const point = yield* targetPoint(contents, input.target);
      const route = yield* routePoint(contents, point);
      const at = route.at;
      const totalClicks = input.doubleClick === true ? 2 : 1;
      return yield* withAgentDialogScope(
        contents,
        route.sessionId,
        Effect.gen(function* () {
          // Real input events rather than element.click(): hover, focus and blur
          // fire as they would for a person, and a handler that checks isTrusted
          // behaves the same way too. A double-click dispatches clickCount 1
          // followed by clickCount 2 so dblclick listeners fire reliably.
          for (let clickCount = 1; clickCount <= totalClicks; clickCount += 1) {
            yield* ensureControlEpochUnchanged(
              contents,
              input.controlEpoch,
              "Input.dispatchMouseEvent",
            );
            expectAgentInput(contents.id, "mouseDown");
            yield* sendCommand(
              contents,
              "Input.dispatchMouseEvent",
              { type: "mousePressed", x: at.x, y: at.y, button: "left", clickCount },
              { sessionId: route.sessionId },
            );
            yield* ensureControlEpochUnchanged(
              contents,
              input.controlEpoch,
              "Input.dispatchMouseEvent",
            );
            yield* sendCommand(
              contents,
              "Input.dispatchMouseEvent",
              { type: "mouseReleased", x: at.x, y: at.y, button: "left", clickCount },
              { sessionId: route.sessionId },
            );
          }
          yield* rememberFrameField(contents, epochAtStart);
          return point;
        }),
        { recordTargetSession: true },
      );
    }),
    move: Effect.fn("PreviewAutomation.move")(function* (input: DesktopPreviewMoveInput) {
      const contents = yield* resolveAttached(input.webContentsId);
      const point = yield* targetPoint(contents, input.target);
      const route = yield* routePoint(contents, point);
      const at = route.at;
      return yield* withAgentDialogScope(
        contents,
        route.sessionId,
        Effect.gen(function* () {
          yield* sendCommand(
            contents,
            "Input.dispatchMouseEvent",
            { type: "mouseMoved", x: at.x, y: at.y },
            { sessionId: route.sessionId },
          );
          return point;
        }),
      );
    }),
    drag: Effect.fn("PreviewAutomation.drag")(function* (input: DesktopPreviewDragInput) {
      const contents = yield* resolveAttached(input.webContentsId);
      const from = yield* targetPoint(contents, input.from);
      const to = yield* targetPoint(contents, input.to);
      // The whole drag goes to the frame it starts in, as a held button
      // keeps a person's drag there, even past its edge.
      const route = yield* routePoint(contents, from);
      const start = route.at;
      const end = route.toFrame(to);
      return yield* withAgentDialogScope(
        contents,
        route.sessionId,
        Effect.gen(function* () {
          yield* ensureControlEpochUnchanged(
            contents,
            input.controlEpoch,
            "Input.dispatchMouseEvent",
          );
          expectAgentInput(contents.id, "mouseDown");
          yield* sendCommand(
            contents,
            "Input.dispatchMouseEvent",
            { type: "mousePressed", x: start.x, y: start.y, button: "left", clickCount: 1 },
            { sessionId: route.sessionId },
          );
          for (let step = 1; step <= DRAG_MOVE_STEPS; step += 1) {
            yield* ensureControlEpochUnchanged(
              contents,
              input.controlEpoch,
              "Input.dispatchMouseEvent",
            );
            const progress = step / DRAG_MOVE_STEPS;
            yield* sendCommand(
              contents,
              "Input.dispatchMouseEvent",
              {
                type: "mouseMoved",
                x: start.x + (end.x - start.x) * progress,
                y: start.y + (end.y - start.y) * progress,
                button: "left",
                buttons: 1,
              },
              { sessionId: route.sessionId },
            );
          }
          yield* ensureControlEpochUnchanged(
            contents,
            input.controlEpoch,
            "Input.dispatchMouseEvent",
          );
          yield* sendCommand(
            contents,
            "Input.dispatchMouseEvent",
            { type: "mouseReleased", x: end.x, y: end.y, button: "left", clickCount: 1 },
            { sessionId: route.sessionId },
          );
          return { from, to };
        }),
      );
    }),
    // Into whatever the page has focused: the renderer clicks the field first,
    // as its own step, so the page needs the keyboard only for the keys.
    type: Effect.fn("PreviewAutomation.type")(function* (input: DesktopPreviewTypeInput) {
      yield* agentKeys(input.webContentsId, input.controlEpoch, (send, { contents, refusal }) =>
        withAgentDialogScope(
          contents,
          resolveActiveKeyboardSession(contents.id, dialogStateOf(contents.id)),
          Effect.gen(function* () {
            // The click may have landed on something that takes no text: a
            // button, a label, a layer over the field. Then nothing is sent,
            // and the agent hears that nothing was typed. Sending "select all"
            // regardless is what used to highlight the whole page.
            let receiver = yield* findTextReceiver(contents);
            if (receiver === "field" && input.clear === true) {
              receiver = yield* clearTextReceiver(contents, refusal);
            }
            if (receiver === "none") {
              return yield* failCommand(contents, "Input.insertText", NO_TEXT_FIELD);
            }
            if (receiver === "editContext" && input.clear === true) {
              // The editor draws its own text and selects it on its own
              // shortcut, so it gets the chord a person would press. No `text`:
              // the chord must not also type an "a".
              const chord = {
                key: "a",
                code: "KeyA",
                windowsVirtualKeyCode: 65,
                modifiers: toCdpModifierBitmask([
                  process.platform === "darwin" ? "Meta" : "Control",
                ]),
              };
              yield* send("Input.dispatchKeyEvent", { type: "keyDown", ...chord });
              yield* send("Input.dispatchKeyEvent", { type: "keyUp", ...chord });
            }
            if (input.text === "" && input.clear === true) {
              // `Input.insertText({ text: "" })` is a no-op over selected text;
              // Backspace removes the selection cleanly.
              const backspace = toCdpKeyDefinition("Backspace");
              yield* send("Input.dispatchKeyEvent", { type: "keyDown", ...backspace });
              yield* send("Input.dispatchKeyEvent", { type: "keyUp", ...backspace });
            } else {
              yield* send("Input.insertText", { text: input.text });
            }
            if (input.submit === true) {
              const enter = toCdpKeyDefinition("Enter");
              yield* send("Input.dispatchKeyEvent", { type: "keyDown", ...enter });
              const { text: _text, ...releasedEnter } = enter;
              yield* send("Input.dispatchKeyEvent", { type: "keyUp", ...releasedEnter });
            }
          }),
        ),
      );
    }),
    press: Effect.fn("PreviewAutomation.press")(function* (input: DesktopPreviewPressInput) {
      const { down, up } = cdpKeyPress(input.key, input.modifiers);
      yield* agentKeys(input.webContentsId, input.controlEpoch, (send, { contents }) =>
        withAgentDialogScope(
          contents,
          resolveActiveKeyboardSession(contents.id, dialogStateOf(contents.id)),
          Effect.gen(function* () {
            yield* send("Input.dispatchKeyEvent", down);
            yield* send("Input.dispatchKeyEvent", up);
          }),
        ),
      );
    }),
    scroll: Effect.fn("PreviewAutomation.scroll")(function* (input: DesktopPreviewScrollInput) {
      const contents = yield* resolveAttached(input.webContentsId);
      if (input.target !== undefined) {
        const node = yield* resolveNode(contents, input.target);
        yield* withAgentDialogScope(
          contents,
          node.sessionId,
          sendCommand(
            contents,
            "DOM.scrollIntoViewIfNeeded",
            { backendNodeId: node.backendNodeId },
            { sessionId: node.sessionId },
          ).pipe(Effect.asVoid),
        );
        return;
      }

      const metrics = (yield* sendCommand(contents, "Page.getLayoutMetrics", {})) as {
        cssVisualViewport?: { clientWidth?: number; clientHeight?: number };
      };
      const center = {
        x: (metrics.cssVisualViewport?.clientWidth ?? 0) / 2,
        y: (metrics.cssVisualViewport?.clientHeight ?? 0) / 2,
      };
      const route = yield* routePoint(contents, center);
      const at = route.at;
      yield* withAgentDialogScope(
        contents,
        route.sessionId,
        Effect.gen(function* () {
          expectAgentInput(contents.id, "mouseWheel");
          yield* sendCommand(
            contents,
            "Input.dispatchMouseEvent",
            {
              type: "mouseWheel",
              x: at.x,
              y: at.y,
              deltaX: input.deltaX ?? 0,
              deltaY: input.deltaY ?? 0,
            },
            { sessionId: route.sessionId },
          );
        }),
      );
    }),
    evaluate: Effect.fn("PreviewAutomation.evaluate")(function* (
      input: DesktopPreviewEvaluateInput,
    ) {
      const contents = yield* resolveAttached(input.webContentsId);
      return yield* withAgentDialogScope(
        contents,
        undefined,
        Effect.gen(function* () {
          const result = (yield* sendCommand(
            contents,
            "Runtime.evaluate",
            {
              expression: input.expression,
              returnByValue: true,
              awaitPromise: true,
            },
            { timeout: AGENT_SCRIPT_TIMEOUT, timedOut: () => SCRIPT_DID_NOT_FINISH },
          )) as {
            result?: { value?: unknown; unserializableValue?: string };
            exceptionDetails?: {
              text?: string;
              exception?: { description?: string; value?: unknown };
            };
          };
          if (result.exceptionDetails !== undefined) {
            const exception = result.exceptionDetails.exception;
            const detail =
              exception?.description ??
              (exception?.value === undefined ? undefined : String(exception.value)) ??
              result.exceptionDetails.text ??
              "the expression threw an exception";
            return yield* failCommand(contents, "Runtime.evaluate", detail);
          }
          // NaN, Infinity and a bigint arrive as text ("NaN", "10n").
          return result.result?.value ?? result.result?.unserializableValue;
        }),
      );
    }),
    waitFor: Effect.fn("PreviewAutomation.waitFor")(function* (input: DesktopPreviewWaitForInput) {
      const contents = yield* resolveAttached(input.webContentsId);
      // The same number the broker built this call's deadline from, so the
      // wait always gives up before the agent is told it timed out.
      const timeoutMs = normalizePreviewWaitForTimeoutMs(input.timeoutMs);
      const startedAt = Date.now();
      let unmet: string[] = [];

      while (true) {
        unmet = [];

        if (input.target !== undefined) {
          const left = timeoutMs - (Date.now() - startedAt);
          const found = yield* resolveNode(
            contents,
            input.target,
            Math.min(FRAME_SEARCH_BUDGET_MS, left),
          ).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (!found) {
            unmet.push(`target ${targetDescription(input.target)}`);
          }
        }

        if (input.text !== undefined) {
          const left = timeoutMs - (Date.now() - startedAt);
          const seen = yield* pageShowsText(
            contents,
            input.text,
            Date.now() + Math.min(FRAME_SEARCH_BUDGET_MS, Math.max(0, left)),
          );
          if (!seen) {
            unmet.push(`page text ${JSON.stringify(input.text)}`);
          }
        }

        if (input.urlContains !== undefined && !contents.getURL().includes(input.urlContains)) {
          unmet.push(`URL containing ${JSON.stringify(input.urlContains)}`);
        }

        if (unmet.length === 0) {
          return;
        }

        if (Date.now() - startedAt >= timeoutMs) {
          return yield* failCommand(
            contents,
            "waitFor",
            `timed out after ${timeoutMs}ms; these conditions never became true together: ${unmet.join(", ")}`,
          );
        }

        yield* Effect.sleep("150 millis");
      }
    }),
    clip: Effect.fn("PreviewAutomation.clip")(function* (input) {
      const { webContentsId, token, action } = input;
      const current = clips.get(webContentsId);
      if (action === "stop") {
        if (current?.token === token) current.stop();
        return "";
      }
      if (action === "frame") {
        if (!current || current.token !== token) {
          return yield* new PreviewCommandError({
            webContentsId,
            method: "record",
            cause: "Recording interrupted.",
          });
        }
        const frame = yield* Effect.tryPromise({
          try: () => current.next(),
          catch: (cause) => new PreviewCommandError({ webContentsId, method: "record", cause }),
        });
        if (frame === "" && current.isStarved() && isScreenLocked()) {
          return yield* new PreviewCommandError({
            webContentsId,
            method: "record",
            cause: SCREEN_LOCKED,
          });
        }
        return frame;
      }
      const contents = yield* resolveAttached(webContentsId);
      yield* learnScreenLock;
      if (!drawsWhileLocked && isScreenLocked()) {
        return yield* failCommand(contents, "record", SCREEN_LOCKED);
      }
      if (
        clips.has(webContentsId) ||
        attached.get(webContentsId)?.controlEpoch !== input.controlEpoch
      ) {
        return yield* failCommand(contents, "record", "The tab is busy or the user took control.");
      }
      const clip = createPreviewClip(contents, token, () => clips.delete(webContentsId));
      clips.set(webContentsId, clip);
      yield* Effect.gen(function* () {
        yield* ensureDrawn(contents);
        // Discarded, or taken over by the user, in the meantime.
        if (clips.get(webContentsId) !== clip) {
          return yield* failCommand(contents, "record", "Recording interrupted.");
        }
        yield* sendCommand(contents, "Page.startScreencast", {
          format: "jpeg",
          quality: 88,
          maxWidth: 1600,
          maxHeight: 1200,
          everyNthFrame: 1,
        });
      }).pipe(Effect.onError(() => Effect.sync(clip.stop)));
      return "";
    }),
    startFlowRecording: Effect.fn("PreviewAutomation.startFlowRecording")(function* (
      webContentsId: number,
    ) {
      const contents = yield* resolveAttached(webContentsId);
      teardownFlowRecording(webContentsId, contents);

      const token = randomBytes(16).toString("hex");
      const startedAtMs = Date.now();
      const startedAtIso = new Date(startedAtMs).toISOString();
      const initialUrl = sanitizeDiagnosticUrl(contents.getURL());

      const recordNav = (_event: unknown, url: string) => {
        const current = flowRecordings.get(webContentsId);
        if (current === undefined) return;
        if (current.events.length < MAX_FLOW_EVENTS) {
          current.events.push({
            atMs: Math.max(0, Date.now() - current.startedAtMs),
            kind: "navigate",
            url: sanitizeDiagnosticUrl(url),
          });
        } else {
          current.truncated = true;
        }
      };
      const onDestroyed = () => {
        const current = flowRecordings.get(webContentsId);
        if (current !== undefined) {
          flowRecordings.delete(webContentsId);
          current.cleanupListeners();
        }
      };
      contents.on("did-navigate", recordNav);
      contents.on("did-navigate-in-page", recordNav);
      contents.once("destroyed", onDestroyed);

      const state: GuestFlowRecordingState = {
        token,
        startedAtMs,
        startedAtIso,
        initialUrl,
        newDocumentScriptId: undefined,
        childNewDocumentScriptIds: new Map(),
        events: [],
        consoleErrors: [],
        networkFailures: [],
        truncated: false,
        cleanupListeners: () => {
          if (!contents.isDestroyed()) {
            contents.off("did-navigate", recordNav);
            contents.off("did-navigate-in-page", recordNav);
            contents.off("destroyed", onDestroyed);
          }
        },
      };
      flowRecordings.set(webContentsId, state);

      const source = buildFlowRecorderScript(token);
      yield* Effect.gen(function* () {
        yield* sendCommand(contents, "Runtime.addBinding", {
          name: FLOW_RECORDER_BINDING,
          executionContextName: FLOW_RECORDER_WORLD_NAME,
        });
        const added = (yield* sendCommand(contents, "Page.addScriptToEvaluateOnNewDocument", {
          source,
          worldName: FLOW_RECORDER_WORLD_NAME,
        })) as { identifier?: unknown };
        if (typeof added.identifier === "string") {
          state.newDocumentScriptId = added.identifier;
        }
        // Immediately install into the currently loaded main document and all
        // same-process child iframes, plus any out-of-process iframe sessions.
        yield* Effect.promise(() => installFlowRecorderIntoFrameTree(contents, source));
        const tab = attached.get(webContentsId);
        if (tab !== undefined) {
          for (const childSession of tab.frameSessions.values()) {
            installFlowRecorderOnChild(contents, state, childSession);
          }
        }
      }).pipe(
        Effect.onError(() => Effect.sync(() => teardownFlowRecording(webContentsId, contents))),
      );
    }),
    stopFlowRecording: (webContentsId: number) =>
      Effect.sync(() => {
        const state = flowRecordings.get(webContentsId);
        if (state === undefined) {
          return {
            startedAt: new Date().toISOString(),
            durationMs: 0,
            initialUrl: "",
            events: [],
            consoleErrors: [],
            networkFailures: [],
            truncated: false,
          };
        }
        const contents = webContents.fromId(webContentsId);
        teardownFlowRecording(webContentsId, contents);
        return {
          startedAt: state.startedAtIso,
          durationMs: Math.max(0, Date.now() - state.startedAtMs),
          initialUrl: state.initialUrl,
          events: [...state.events],
          consoleErrors: [...state.consoleErrors],
          networkFailures: [...state.networkFailures],
          truncated: state.truncated,
        };
      }),
  });
}).pipe(Effect.withSpan("PreviewAutomation.make"));

export const layer = Layer.effect(PreviewAutomation, make);
