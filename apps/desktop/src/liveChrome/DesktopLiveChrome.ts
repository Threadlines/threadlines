/**
 * Zero-extension single-tab real Chrome controller over Chrome 144+'s built-in
 * `DevToolsActivePort` CDP connection (`chrome://inspect/#remote-debugging`).
 *
 * Security & UX invariants enforced locally in `apps/desktop`:
 * - Discovers Chrome strictly via the 2-line `DevToolsActivePort` file (never reads Cookies/SQLite).
 * - Excludes all browser-internal schemes and all Threadlines origins from tab picking,
 *   attachment, and navigation so an agent cannot self-approve through a Chrome tab.
 * - Attaches strictly to ONE user-approved `targetId` (`Target.attachToTarget`) per grant,
 *   reusing Threadlines' vendored `playwrightInjected.js`, `keyEvents.ts`, and `screenshotFit.ts`.
 * - Enforces same-origin non-opaque frame boundaries (`frame.securityOrigin === approvedOrigin`),
 *   blocks screenshots whenever cross-origin or sandboxed iframes are present (no agent override),
 *   verifies `elementFromPoint` occlusion and main-document focus, requires `expectedGeneration`
 *   on ref mutations, strips OAuth query/fragment tokens (origin-only popups, origin+path failed
 *   requests), detaches cleanly without closing tabs, and settles disconnects as `OUTCOME_UNKNOWN`.
 * - Draws a lightweight click-through virtual pointer inside the controlled Chrome tab's isolated
 *   world while updating `DesktopOverlayCoordinator`'s floating Stop pill.
 */
import type {
  ChromeOriginRedirectInfo,
  ComputerCallerIdentity,
  ComputerGrantRecord,
  ComputerGrantRegistry,
  ComputerOpOutcome,
} from "../computerUse/computerUsePolicy.ts";
import type { DesktopOverlayCoordinator } from "../computerUse/DesktopOverlayCoordinator.ts";
import {
  buildAriaSnapshotScript,
  buildInjectedRuntimeScript,
  buildSelectOptionFunction,
  INJECTED_HANDLE,
  INJECTED_WORLD_NAME,
  injectedScriptSource,
} from "../preview/injectedRuntime.ts";
import { cdpKeyPress, toCdpKeyDefinition, type PreviewKeyModifier } from "../preview/keyEvents.ts";
import {
  AGENT_SCREENSHOT_BUDGET_BYTES,
  AGENT_SCREENSHOT_ENCODINGS,
} from "../preview/screenshotFit.ts";
import { CdpClient, CdpError, type CdpEventMessage } from "./CdpClient.ts";
import {
  discoverChromiumDebugEndpoints,
  type ChromeBrowserCandidate,
  type ChromeBrowserId,
  type ChromeDiscoveryEntry,
} from "./chromeDiscovery.ts";
import {
  isExcludedThreadlinesOrigin,
  isValidAriaRef,
  originOfHttpUrl,
  resolveSameSiteHttpsWwwAlias,
  sanitizeFailedRequestUrl,
  sanitizePopupOrigin,
  validateChromeHttpUrl,
} from "./urlSanitizer.ts";

// Windows can stop producing frames for a background or minimized tab. Share
// one deadline across frame checks and encodings without activating the tab.
const WINDOWS_SCREENSHOT_TIMEOUT_MS = 4_000;

function screenshotTimeLeft(deadline: number | undefined): number | undefined {
  if (deadline === undefined) return undefined;
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) throw new CdpError("CDP_TIMEOUT", "Screenshot deadline expired.");
  return remaining;
}

// Always send cleanup commands, even if the capture used the entire budget.
function cleanupTimeLeft(deadline: number | undefined, limit: number): number {
  if (deadline === undefined) return limit;
  return Math.max(1, Math.min(limit, Math.ceil(deadline - performance.now())));
}

const MAX_CONSOLE_ERRORS = 40;
const MAX_FAILED_REQUESTS = 40;
const MAX_TRACKED_REQUESTS = 200;
const MAX_ORIGIN_REDIRECT_BREADCRUMBS = 64;
const ORIGIN_REDIRECT_BREADCRUMB_TTL_MS = 60_000;
const VALID_MODIFIERS = new Set<string>(["Alt", "Control", "Meta", "Shift"]);

export type LiveChromeTabOp =
  | { readonly op: "status" }
  | {
      readonly op: "snapshot";
      readonly maxChars?: number | undefined;
      readonly selector?: string | undefined;
      readonly ref?: string | undefined;
    }
  | { readonly op: "screenshot" }
  | {
      readonly op: "click";
      readonly ref: string;
      readonly doubleClick?: boolean | undefined;
      readonly expectedGeneration: number;
    }
  | {
      readonly op: "type";
      readonly ref: string;
      readonly text: string;
      readonly clear?: boolean | undefined;
      readonly submit?: boolean | undefined;
      readonly expectedGeneration: number;
    }
  | {
      readonly op: "press";
      readonly key: string;
      readonly modifiers?: ReadonlyArray<PreviewKeyModifier> | undefined;
      readonly expectedGeneration?: number | undefined;
    }
  | {
      readonly op: "scroll";
      readonly deltaX?: number | undefined;
      readonly deltaY?: number | undefined;
      readonly expectedGeneration?: number | undefined;
    }
  | {
      readonly op: "select";
      readonly ref: string;
      readonly values: ReadonlyArray<string>;
      readonly expectedGeneration: number;
    }
  | {
      readonly op: "navigate";
      readonly url: string;
    }
  | {
      readonly op: "release";
      readonly reason?: string | undefined;
    };

export interface EligibleChromeTab {
  readonly browserId: ChromeBrowserId;
  readonly browserLabel: string;
  readonly targetId: string;
  readonly title: string;
  readonly origin: string;
  readonly sanitizedUrl: string;
}

interface CdpFrame {
  readonly id: string;
  readonly parentId?: string;
  readonly url: string;
  readonly securityOrigin?: string;
}

interface CdpFrameTree {
  readonly frame: CdpFrame;
  readonly childFrames?: ReadonlyArray<CdpFrameTree>;
}

export interface ConnectedChromeBrowserSummary {
  readonly id: ChromeBrowserId;
  readonly label: string;
}

export interface PreparedChromeOpenTab {
  readonly url: string;
  readonly origin: string;
  readonly displayUrl: string;
  readonly browserId: ChromeBrowserId;
  readonly browserLabel: string;
  readonly alreadyConnected: boolean;
}

export interface AttachedChromeTabGrant extends ComputerGrantRecord {
  readonly title: string;
  readonly sanitizedUrl: string;
  readonly documentGeneration: number;
}

export interface OpenedChromeTabGrant extends ComputerGrantRecord {
  readonly browserId: ChromeBrowserId;
  readonly browserLabel: string;
  readonly targetId: string;
  readonly title: string;
  readonly sanitizedUrl: string;
  readonly documentGeneration: number;
}

interface AttachedTabSession {
  readonly grantId: string;
  readonly browserId: ChromeBrowserId;
  readonly browserLabel: string;
  readonly client: CdpClient;
  readonly targetId: string;
  readonly sessionId: string;
  approvedOrigin: string;
  mainFrameId: string;
  documentGeneration: number;
  currentSanitizedUrl: string;
  currentTitle: string;
  pausedReason: string | null;
  pausedPopupOrigin: string | null;
  readonly consoleErrors: string[];
  readonly failedRequests: Array<{ readonly url: string; readonly detail: string }>;
  readonly oopifTargets: Map<string, { readonly targetId: string; readonly origin: string }>;
  readonly approvedFrameIds: Set<string>;
  readonly disapprovedFrameIds: Set<string>;
  readonly approvedContextIds: Set<number>;
  readonly contextFrameById: Map<number, string>;
  readonly requestUrlsById: Map<string, string>;
  /** Snapshot-time frameSeq -> frameId mapping for resolving `fNeM` refs cleanly. */
  frameSeqToFrameId: Map<number, string>;
  /** Last isolated world contextId created for the main frame (used for safe pointer cleanup). */
  lastMainIsolatedContextId: number | null;
  /** Suppresses navigation-triggered indicator repaints while the owning thread is idle. */
  highlightsSuppressed: boolean;
  /** True only between Target.attachToTarget(about:blank) and Page.navigate in openApprovedTab. */
  awaitingInitialNavigation?: boolean | undefined;
  /** True ONLY during openApprovedTab's initial load so apex <-> www HTTPS aliases can promote cleanly. */
  allowInitialWwwAlias?: boolean | undefined;
  detached: boolean;
  detaching: boolean;
  detachPromise?: Promise<void> | undefined;
}

export interface DesktopLiveChromeOptions {
  readonly registry: ComputerGrantRegistry;
  readonly overlay: DesktopOverlayCoordinator;
  readonly excludedOrigins: ReadonlySet<string>;
  readonly resolveExcludedOrigins?:
    | (() => Promise<ReadonlySet<string>> | ReadonlySet<string>)
    | undefined;
  readonly browserCandidates?: ReadonlyArray<ChromeBrowserCandidate> | undefined;
  readonly connectTimeoutMs?: number | undefined;
  readonly screenshotTimeoutMs?: number | undefined;
  /** Override for both picker and post-task idle close timers (mainly for tests). */
  readonly browserIdleCloseMs?: number | undefined;
  /** How long to keep an unshared tab-picker connection warm (default 135s, > 120s approval timeout). */
  readonly pickerIdleCloseMs?: number | undefined;
  /** Sliding idle TTL after a confirmed tab detach so Chrome doesn't re-prompt every task (default 15m). */
  readonly taskIdleCloseMs?: number | undefined;
  readonly getInjectedSource?: (() => string) | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertOnlyKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): string | null {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      return `Unsupported parameter "${key}".`;
    }
  }
  return null;
}

function parseExpectedGeneration(
  record: Record<string, unknown>,
  required: boolean,
):
  | { readonly ok: true; readonly value: number | undefined }
  | { readonly ok: false; readonly error: string } {
  if (record.expectedGeneration === undefined) {
    if (required) {
      return {
        ok: false,
        error: "expectedGeneration (positive integer from latest snapshot) is required.",
      };
    }
    return { ok: true, value: undefined };
  }
  if (
    typeof record.expectedGeneration === "number" &&
    Number.isInteger(record.expectedGeneration) &&
    record.expectedGeneration > 0
  ) {
    return { ok: true, value: record.expectedGeneration };
  }
  return { ok: false, error: "expectedGeneration must be a positive integer." };
}

/**
 * Validates that an incoming Chrome operation stays strictly within the bounded
 * Phase 2 allowlist (rejecting raw CDP, evaluate, targetId/sessionId overrides,
 * and cross-origin screenshot opt-in params).
 */
export function parseChromeTabOp(
  raw: unknown,
):
  | { readonly ok: true; readonly op: LiveChromeTabOp }
  | { readonly ok: false; readonly error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: "Operation must be a JSON object." };
  }
  const op = raw.op;
  if (typeof op !== "string") {
    return { ok: false, error: "Missing operation name." };
  }

  switch (op) {
    case "status": {
      const bad = assertOnlyKeys(raw, new Set(["op"]));
      return bad ? { ok: false, error: bad } : { ok: true, op: { op: "status" } };
    }
    case "snapshot": {
      const bad = assertOnlyKeys(raw, new Set(["op", "maxChars", "selector", "ref"]));
      if (bad) return { ok: false, error: bad };
      if (
        raw.maxChars !== undefined &&
        (typeof raw.maxChars !== "number" || !Number.isFinite(raw.maxChars) || raw.maxChars < 200)
      ) {
        return { ok: false, error: "maxChars must be a finite number >= 200." };
      }
      if (raw.selector !== undefined && typeof raw.selector !== "string") {
        return { ok: false, error: "selector must be a string." };
      }
      if (raw.ref !== undefined && !isValidAriaRef(raw.ref)) {
        return { ok: false, error: "ref must match an aria snapshot ref like e12 or f1e4." };
      }
      return {
        ok: true,
        op: {
          op: "snapshot",
          ...(raw.maxChars !== undefined ? { maxChars: Math.floor(raw.maxChars) } : {}),
          ...(raw.selector !== undefined ? { selector: raw.selector } : {}),
          ...(raw.ref !== undefined ? { ref: raw.ref } : {}),
        },
      };
    }
    case "screenshot": {
      const bad = assertOnlyKeys(raw, new Set(["op"]));
      return bad ? { ok: false, error: bad } : { ok: true, op: { op: "screenshot" } };
    }
    case "click": {
      const bad = assertOnlyKeys(raw, new Set(["op", "ref", "doubleClick", "expectedGeneration"]));
      if (bad) return { ok: false, error: bad };
      if (!isValidAriaRef(raw.ref)) {
        return { ok: false, error: "click requires a valid snapshot ref like e12." };
      }
      if (raw.doubleClick !== undefined && typeof raw.doubleClick !== "boolean") {
        return { ok: false, error: "doubleClick must be a boolean." };
      }
      const gen = parseExpectedGeneration(raw, true);
      if (!gen.ok) return gen;
      return {
        ok: true,
        op: {
          op: "click",
          ref: raw.ref,
          expectedGeneration: gen.value!,
          ...(raw.doubleClick !== undefined ? { doubleClick: raw.doubleClick } : {}),
        },
      };
    }
    case "type": {
      const bad = assertOnlyKeys(
        raw,
        new Set(["op", "ref", "text", "clear", "submit", "expectedGeneration"]),
      );
      if (bad) return { ok: false, error: bad };
      if (!isValidAriaRef(raw.ref)) {
        return { ok: false, error: "type requires a valid snapshot ref like e12." };
      }
      if (typeof raw.text !== "string") {
        return { ok: false, error: "type requires a text string." };
      }
      if (raw.clear !== undefined && typeof raw.clear !== "boolean") {
        return { ok: false, error: "clear must be a boolean." };
      }
      if (raw.submit !== undefined && typeof raw.submit !== "boolean") {
        return { ok: false, error: "submit must be a boolean." };
      }
      const gen = parseExpectedGeneration(raw, true);
      if (!gen.ok) return gen;
      return {
        ok: true,
        op: {
          op: "type",
          ref: raw.ref,
          text: raw.text,
          expectedGeneration: gen.value!,
          ...(raw.clear !== undefined ? { clear: raw.clear } : {}),
          ...(raw.submit !== undefined ? { submit: raw.submit } : {}),
        },
      };
    }
    case "press": {
      const bad = assertOnlyKeys(raw, new Set(["op", "key", "modifiers", "expectedGeneration"]));
      if (bad) return { ok: false, error: bad };
      if (typeof raw.key !== "string" || raw.key.trim() === "") {
        return { ok: false, error: "press requires a key string." };
      }
      let modifiers: ReadonlyArray<PreviewKeyModifier> | undefined;
      if (raw.modifiers !== undefined) {
        if (!Array.isArray(raw.modifiers)) {
          return { ok: false, error: "modifiers must be an array." };
        }
        const parsed: PreviewKeyModifier[] = [];
        for (const item of raw.modifiers) {
          if (typeof item !== "string" || !VALID_MODIFIERS.has(item)) {
            return { ok: false, error: `Unsupported key modifier "${String(item)}".` };
          }
          parsed.push(item as PreviewKeyModifier);
        }
        modifiers = parsed;
      }
      const gen = parseExpectedGeneration(raw, false);
      if (!gen.ok) return gen;
      return {
        ok: true,
        op: {
          op: "press",
          key: raw.key,
          ...(modifiers !== undefined ? { modifiers } : {}),
          ...(gen.value !== undefined ? { expectedGeneration: gen.value } : {}),
        },
      };
    }
    case "scroll": {
      const bad = assertOnlyKeys(raw, new Set(["op", "deltaX", "deltaY", "expectedGeneration"]));
      if (bad) return { ok: false, error: bad };
      if (
        raw.deltaX !== undefined &&
        (typeof raw.deltaX !== "number" || !Number.isFinite(raw.deltaX))
      ) {
        return { ok: false, error: "deltaX must be a finite number." };
      }
      if (
        raw.deltaY !== undefined &&
        (typeof raw.deltaY !== "number" || !Number.isFinite(raw.deltaY))
      ) {
        return { ok: false, error: "deltaY must be a finite number." };
      }
      const gen = parseExpectedGeneration(raw, false);
      if (!gen.ok) return gen;
      return {
        ok: true,
        op: {
          op: "scroll",
          ...(raw.deltaX !== undefined ? { deltaX: raw.deltaX } : {}),
          ...(raw.deltaY !== undefined ? { deltaY: raw.deltaY } : {}),
          ...(gen.value !== undefined ? { expectedGeneration: gen.value } : {}),
        },
      };
    }
    case "select": {
      const bad = assertOnlyKeys(raw, new Set(["op", "ref", "values", "expectedGeneration"]));
      if (bad) return { ok: false, error: bad };
      if (!isValidAriaRef(raw.ref)) {
        return { ok: false, error: "select requires a valid snapshot ref like e12." };
      }
      if (!Array.isArray(raw.values) || !raw.values.every((v) => typeof v === "string")) {
        return { ok: false, error: "select requires a string array of values." };
      }
      const gen = parseExpectedGeneration(raw, true);
      if (!gen.ok) return gen;
      return {
        ok: true,
        op: {
          op: "select",
          ref: raw.ref,
          values: raw.values,
          expectedGeneration: gen.value!,
        },
      };
    }
    case "navigate": {
      const bad = assertOnlyKeys(raw, new Set(["op", "url"]));
      if (bad) return { ok: false, error: bad };
      if (typeof raw.url !== "string" || raw.url.trim().length === 0) {
        return { ok: false, error: "navigate requires a non-empty url string." };
      }
      return { ok: true, op: { op: "navigate", url: raw.url.trim() } };
    }
    case "release": {
      const bad = assertOnlyKeys(raw, new Set(["op", "reason"]));
      if (bad) return { ok: false, error: bad };
      if (raw.reason !== undefined && typeof raw.reason !== "string") {
        return { ok: false, error: "reason must be a string." };
      }
      return {
        ok: true,
        op: {
          op: "release",
          ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
        },
      };
    }
    default:
      return { ok: false, error: `Operation "${op}" is not allowed in real Chrome mode.` };
  }
}

function isApprovedFrame(
  frame: CdpFrame,
  approvedOrigin: string,
  excludedOrigins: ReadonlySet<string>,
): boolean {
  if (isExcludedThreadlinesOrigin(frame.url, excludedOrigins)) {
    return false;
  }
  if (originOfHttpUrl(frame.url) !== approvedOrigin) {
    return false;
  }
  // Require exact securityOrigin match so sandboxed frames without allow-same-origin
  // (which report opaque origins like "://" or "null") are never treated as same-origin.
  return frame.securityOrigin?.toLowerCase() === approvedOrigin;
}

function syncFrameSets(
  session: AttachedTabSession,
  tree: CdpFrameTree,
  excludedOrigins: ReadonlySet<string>,
): void {
  session.approvedFrameIds.clear();
  session.disapprovedFrameIds.clear();
  const walk = (node: CdpFrameTree) => {
    if (isApprovedFrame(node.frame, session.approvedOrigin, excludedOrigins)) {
      session.approvedFrameIds.add(node.frame.id);
    } else {
      session.disapprovedFrameIds.add(node.frame.id);
    }
    for (const child of node.childFrames ?? []) {
      walk(child);
    }
  };
  walk(tree);
}

interface TopLevelCrossOriginFrame {
  readonly frameId: string;
  readonly parentFrameId: string;
}

function collectFrameSummary(
  tree: CdpFrameTree,
  approvedOrigin: string,
  excludedOrigins: ReadonlySet<string>,
): {
  readonly sameOriginFrameIds: string[];
  readonly crossOriginFrameIds: Set<string>;
  readonly topLevelCrossOriginFrames: TopLevelCrossOriginFrame[];
} {
  const sameOriginFrameIds: string[] = [];
  const crossOriginFrameIds = new Set<string>();
  const topLevelCrossOriginFrames: TopLevelCrossOriginFrame[] = [];
  const walk = (node: CdpFrameTree, parentFrameId: string | null, insideCrossOrigin: boolean) => {
    let nextInsideCrossOrigin = insideCrossOrigin;
    if (parentFrameId !== null) {
      if (insideCrossOrigin) {
        crossOriginFrameIds.add(node.frame.id);
      } else if (isApprovedFrame(node.frame, approvedOrigin, excludedOrigins)) {
        sameOriginFrameIds.push(node.frame.id);
      } else if (
        (node.frame.url === "" || node.frame.url === "about:blank") &&
        node.frame.securityOrigin?.toLowerCase() === approvedOrigin
      ) {
        // Benign empty about:blank frame inheriting the approved origin.
      } else {
        crossOriginFrameIds.add(node.frame.id);
        topLevelCrossOriginFrames.push({ frameId: node.frame.id, parentFrameId });
        nextInsideCrossOrigin = true;
      }
    }
    for (const child of node.childFrames ?? []) {
      walk(child, node.frame.id, nextInsideCrossOrigin);
    }
  };
  walk(tree, null, false);
  return { sameOriginFrameIds, crossOriginFrameIds, topLevelCrossOriginFrames };
}

function parseFrameSeqFromRef(ref: string): number {
  const match = /^f(\d+)e\d+$/u.exec(ref);
  return match?.[1] ? Number.parseInt(match[1], 10) : 0;
}

function readImageDimensions(
  mimeType: "image/png" | "image/jpeg",
  base64: string,
): { readonly width: number; readonly height: number } | null {
  const buf = Buffer.from(base64, "base64");
  if (mimeType === "image/png") {
    // PNG signature (8 bytes) + IHDR length/type (8 bytes) + width (4) + height (4).
    if (
      buf.byteLength >= 24 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47
    ) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
    return null;
  }

  // Scan JPEG markers for SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15.
  if (buf.byteLength < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 < buf.byteLength) {
    if (buf[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buf.byteLength && buf[offset] === 0xff) offset += 1;
    if (offset >= buf.byteLength) break;
    const marker = buf[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (offset + 2 > buf.byteLength) break;
    const segLen = buf.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > buf.byteLength) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && segLen >= 7) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      if (width > 0 && height > 0) return { width, height };
      return null;
    }
    offset += segLen;
  }
  return null;
}

const TAB_TITLE_INDICATOR_PREFIX = "● ";

function buildInTabPointerScript(x: number, y: number, _agentLabel: string): string {
  // Matches Threadlines' internal browser `AgentPointer` (`apps/web/src/components/browser/AgentPointer.tsx`):
  // Lucide `MousePointer2` filled in `--primary-readable` with a rounded white rim painted under the fill,
  // distance-scaled cubic-bezier(0.32, 0.04, 0.22, 1) glide, Web Animations API ping ring (100% CSP-safe,
  // zero `<style>` injection so strict `style-src 'nonce-...'` sites like google.com never block it),
  // and 55% resting opacity.
  return `(() => {
    const id = "__threadlines_live_chrome_pointer";
    let host = document.getElementById(id);
    if (!host) {
      host = document.createElement("div");
      host.id = id;
      host.style.cssText =
        "position:fixed;inset:0;margin:0;padding:0;border:0;pointer-events:none;z-index:2147483647;overflow:hidden;";
      (document.documentElement || document.body)?.appendChild(host);
    }
    let wrap = host.querySelector("[data-tl-pointer='1']");
    const targetX = ${JSON.stringify(x)};
    const targetY = ${JSON.stringify(y)};
    const prev = globalThis.__tlPointerPos || null;
    let duration = 0;
    if (wrap && prev) {
      const dist = Math.hypot(targetX - prev.x, targetY - prev.y);
      duration = Math.min(240, Math.max(120, Math.round(dist * 0.45)));
    }
    globalThis.__tlPointerPos = { x: targetX, y: targetY };

    if (!wrap) {
      wrap = document.createElement("div");
      wrap.dataset.tlPointer = "1";
      wrap.style.cssText =
        "position:fixed;left:0;top:0;pointer-events:none;will-change:transform,opacity;" +
        "transform:translate3d(" + targetX + "px," + targetY + "px,0);opacity:1;";
      const svgNS = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(svgNS, "svg");
      svg.setAttribute("width", "24");
      svg.setAttribute("height", "24");
      svg.setAttribute("viewBox", "0 0 24 24");
      svg.style.cssText =
        "position:relative;display:block;transform:translate(-3px,-3px);" +
        "filter:drop-shadow(0 1px 3px rgba(0,0,0,0.45));";
      const path = document.createElementNS(svgNS, "path");
      path.setAttribute(
        "d",
        "M3.688 3.037a.497.497 0 0 0-.651.651l6.5 15.999a.501.501 0 0 0 .947-.062l1.569-6.083a2 2 0 0 1 1.448-1.479l6.124-1.579a.5.5 0 0 0 .063-.947z",
      );
      path.setAttribute("fill", "#2b55df");
      path.setAttribute("stroke", "#ffffff");
      path.setAttribute("stroke-width", "3.2");
      path.setAttribute("stroke-linejoin", "round");
      path.setAttribute("stroke-linecap", "round");
      path.setAttribute("paint-order", "stroke");
      svg.appendChild(path);
      wrap.appendChild(svg);
      host.appendChild(wrap);
    } else {
      wrap.style.transition =
        "transform " + duration + "ms cubic-bezier(0.32,0.04,0.22,1), opacity 280ms ease-out";
      wrap.style.opacity = "1";
      wrap.style.transform = "translate3d(" + targetX + "px," + targetY + "px,0)";
    }

    const oldRing = wrap.querySelector("[data-tl-ring='1']");
    if (oldRing) oldRing.remove();
    const ring = document.createElement("span");
    ring.dataset.tlRing = "1";
    ring.style.cssText =
      "position:absolute;left:-12px;top:-12px;width:24px;height:24px;border-radius:999px;" +
      "background:rgba(43,85,223,0.32);pointer-events:none;transform:scale(0.85);opacity:0.95;";
    wrap.insertBefore(ring, wrap.firstChild);
    if (typeof ring.animate === "function") {
      try {
        ring.animate(
          [
            { transform: "scale(0.85)", opacity: 0.95 },
            { transform: "scale(2.1)", opacity: 0 },
          ],
          { duration: 620, easing: "cubic-bezier(0, 0, 0.2, 1)", fill: "forwards" },
        );
      } catch {}
    }

    clearTimeout(globalThis.__tlPointerSettleTimer);
    clearTimeout(globalThis.__tlPointerTimer);
    clearTimeout(globalThis.__tlPointerRemoveTimer);
    globalThis.__tlPointerSettleTimer = setTimeout(() => {
      if (wrap) wrap.style.opacity = "0.55";
    }, 900);
    globalThis.__tlPointerTimer = setTimeout(() => {
      if (wrap) {
        wrap.style.transition = "opacity 420ms ease-out";
        wrap.style.opacity = "0";
      }
      globalThis.__tlPointerRemoveTimer = setTimeout(() => {
        if (host && host.parentNode) host.remove();
        globalThis.__tlPointerPos = null;
      }, 440);
    }, 4000);
    return { duration };
  })()`;
}

function buildInTabBorderScript(agentLabel: string): string {
  return `(() => {
    const prefix = ${JSON.stringify(TAB_TITLE_INDICATOR_PREFIX)};
    if (typeof document.title === "string") {
      if (!document.title.startsWith(prefix)) {
        document.title = prefix + document.title;
        globalThis.__tlTitlePrefixed = true;
      } else if (globalThis.__tlTitlePrefixed !== true) {
        // Site already owned a leading dot; never strip it on cleanup.
        globalThis.__tlTitlePrefixed = false;
      }
    }
    const id = "__threadlines_live_chrome_border";
    clearTimeout(globalThis.__tlBorderTimer);
    clearTimeout(globalThis.__tlBorderRemoveTimer);
    let host = document.getElementById(id);
    if (!host) {
      host = document.createElement("div");
      host.id = id;
      host.style.cssText =
        "position:fixed;inset:0;margin:0;padding:0;border:0;pointer-events:none;z-index:2147483646;" +
        "box-shadow:inset 0 0 0 3px rgba(37,99,235,0.82);transition:opacity 240ms ease;";
      const badge = document.createElement("div");
      badge.dataset.tlBadge = "1";
      badge.style.cssText =
        "position:fixed;top:8px;right:12px;padding:3px 9px;border-radius:999px;" +
        "background:rgba(29,78,216,0.92);color:#fff;font:600 11px/1.3 -apple-system,BlinkMacSystemFont,sans-serif;" +
        "box-shadow:0 2px 8px rgba(0,0,0,0.22);pointer-events:none;white-space:nowrap;";
      host.appendChild(badge);
      (document.documentElement || document.body)?.appendChild(host);
    }
    host.style.opacity = "1";
    const badge = host.querySelector("[data-tl-badge='1']");
    if (badge) {
      badge.textContent = ${JSON.stringify(agentLabel.slice(0, 18))} + " · Threadlines";
    }
    globalThis.__tlBorderTimer = setTimeout(() => {
      host.style.opacity = "0";
      globalThis.__tlBorderRemoveTimer = setTimeout(() => {
        if (host && host.parentNode) host.remove();
      }, 260);
    }, 45000);
    return true;
  })()`;
}

const REMOVE_IN_TAB_VIEWPORT_OVERLAY_SCRIPT = `(() => {
  clearTimeout(globalThis.__tlPointerSettleTimer);
  clearTimeout(globalThis.__tlPointerTimer);
  clearTimeout(globalThis.__tlPointerRemoveTimer);
  clearTimeout(globalThis.__tlBorderTimer);
  clearTimeout(globalThis.__tlBorderRemoveTimer);
  globalThis.__tlPointerPos = null;
  const pointer = document.getElementById("__threadlines_live_chrome_pointer");
  if (pointer && pointer.parentNode) pointer.remove();
  const border = document.getElementById("__threadlines_live_chrome_border");
  if (border && border.parentNode) border.remove();
  return true;
})()`;

const REMOVE_IN_TAB_POINTER_SCRIPT = `(() => {
  const prefix = ${JSON.stringify(TAB_TITLE_INDICATOR_PREFIX)};
  if (
    globalThis.__tlTitlePrefixed === true &&
    typeof document.title === "string" &&
    document.title.startsWith(prefix)
  ) {
    document.title = document.title.slice(prefix.length);
  }
  globalThis.__tlTitlePrefixed = false;
  clearTimeout(globalThis.__tlPointerSettleTimer);
  clearTimeout(globalThis.__tlPointerTimer);
  clearTimeout(globalThis.__tlPointerRemoveTimer);
  clearTimeout(globalThis.__tlBorderTimer);
  clearTimeout(globalThis.__tlBorderRemoveTimer);
  globalThis.__tlPointerPos = null;
  const pointer = document.getElementById("__threadlines_live_chrome_pointer");
  if (pointer && pointer.parentNode) pointer.remove();
  const border = document.getElementById("__threadlines_live_chrome_border");
  if (border && border.parentNode) border.remove();
  return true;
})()`;

/**
 * Shared in-page helper that tests whether an embedded frame element contributes
 * any visible pixels to the top-level viewport, walking up ancestor same-origin
 * iframes (`win.frameElement`) and failing closed on CSS transforms or unreachable
 * ancestors. Any element with `width > 0` and `height > 0` intersecting the
 * clipped top viewport is treated as visible (including 1px strips).
 */
const IS_ELEMENT_VISIBLE_IN_TOP_VIEWPORT_BODY = `
  let cur = el;
  let box = null;
  while (cur) {
    let win;
    try {
      win = cur.ownerDocument && cur.ownerDocument.defaultView;
    } catch {
      return true;
    }
    if (!win) return true;
    const style = win.getComputedStyle(cur);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse" ||
      Number.parseFloat(style.opacity) === 0
    ) {
      return false;
    }
    if (style.transform && style.transform !== "none") {
      return true;
    }
    const rect = cur.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    if (box === null) {
      box = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    } else {
      const borderLeft = Number.parseFloat(style.borderLeftWidth) || 0;
      const borderTop = Number.parseFloat(style.borderTopWidth) || 0;
      const paddingLeft = Number.parseFloat(style.paddingLeft) || 0;
      const paddingTop = Number.parseFloat(style.paddingTop) || 0;
      const contentLeft = rect.left + borderLeft + paddingLeft;
      const contentTop = rect.top + borderTop + paddingTop;
      box = {
        left: Math.max(rect.left, contentLeft + box.left),
        top: Math.max(rect.top, contentTop + box.top),
        right: Math.min(rect.right, contentLeft + box.right),
        bottom: Math.min(rect.bottom, contentTop + box.bottom),
      };
    }
    if (box.right <= box.left || box.bottom <= box.top) return false;
    const vw = win.innerWidth || win.document?.documentElement?.clientWidth || 0;
    const vh = win.innerHeight || win.document?.documentElement?.clientHeight || 0;
    box = {
      left: Math.max(0, box.left),
      top: Math.max(0, box.top),
      right: Math.min(vw, box.right),
      bottom: Math.min(vh, box.bottom),
    };
    if (box.right <= box.left || box.bottom <= box.top) return false;
    let nextParent = null;
    try {
      nextParent = win.frameElement;
    } catch {
      return true;
    }
    if (!nextParent) {
      let isTop = false;
      try {
        isTop = win === win.top;
      } catch {
        isTop = false;
      }
      if (!isTop) return true;
      break;
    }
    cur = nextParent;
  }
  return true;
`;

const IS_THIS_VISIBLE_IN_TOP_VIEWPORT_FN = `function() { const el = this; ${IS_ELEMENT_VISIBLE_IN_TOP_VIEWPORT_BODY} }`;

interface ConnectedBrowserMeta {
  readonly client: CdpClient;
  readonly label: string;
  readonly wsUrl: string;
  hasCompletedTask: boolean;
}

interface PendingBrowserConnect {
  readonly wsUrl: string;
  readonly controller: AbortController;
  readonly promise: Promise<CdpClient>;
  waiters: number;
}

const DEFAULT_PICKER_IDLE_CLOSE_MS = 135_000;
const DEFAULT_TASK_IDLE_CLOSE_MS = 15 * 60_000;

function isAlreadyDetachedCdpError(err: unknown): boolean {
  if (!(err instanceof CdpError)) return false;
  if (err.cdpCode === -32001) return true;
  const msg = err.message.toLowerCase();
  return (
    msg.includes("no target with given id") ||
    msg.includes("session with given id not found") ||
    msg.includes("target closed") ||
    msg.includes("detached")
  );
}

export class DesktopLiveChrome {
  private readonly registry: ComputerGrantRegistry;
  private readonly overlay: DesktopOverlayCoordinator;
  private readonly staticExcludedOrigins: ReadonlySet<string>;
  private readonly resolveExcludedOrigins:
    | (() => Promise<ReadonlySet<string>> | ReadonlySet<string>)
    | undefined;
  private excludedOriginsCache: Set<string>;
  private readonly browserCandidates: ReadonlyArray<ChromeBrowserCandidate> | undefined;
  private readonly connectTimeoutMs: number;
  private readonly screenshotTimeoutMs: number | undefined;
  private readonly pickerIdleCloseMs: number;
  private readonly taskIdleCloseMs: number;
  private readonly getInjectedSource: () => string;

  private readonly clientsByBrowser = new Map<ChromeBrowserId, CdpClient>();
  private readonly clientMetaByBrowser = new Map<ChromeBrowserId, ConnectedBrowserMeta>();
  private readonly pendingBrowserConnects = new Map<ChromeBrowserId, PendingBrowserConnect>();
  private readonly idleCloseTimers = new Map<ChromeBrowserId, ReturnType<typeof setTimeout>>();
  private readonly sessionsByGrantId = new Map<string, AttachedTabSession>();
  private readonly grantIdBySessionId = new Map<string, string>();
  private readonly grantIdByTargetId = new Map<string, string>();
  private readonly navigationWaiters = new Map<string, Set<() => void>>();
  private readonly lastOriginRedirectByGrantId = new Map<
    string,
    { readonly redirect: ChromeOriginRedirectInfo; readonly recordedAtMs: number }
  >();
  private lifecycleEpoch = 0;

  constructor(options: DesktopLiveChromeOptions) {
    this.registry = options.registry;
    this.overlay = options.overlay;
    this.staticExcludedOrigins = options.excludedOrigins;
    this.resolveExcludedOrigins = options.resolveExcludedOrigins;
    this.excludedOriginsCache = new Set(options.excludedOrigins);
    this.browserCandidates = options.browserCandidates;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 60_000;
    this.screenshotTimeoutMs =
      options.screenshotTimeoutMs ??
      (process.platform === "win32" ? WINDOWS_SCREENSHOT_TIMEOUT_MS : undefined);
    this.pickerIdleCloseMs =
      options.pickerIdleCloseMs ?? options.browserIdleCloseMs ?? DEFAULT_PICKER_IDLE_CLOSE_MS;
    this.taskIdleCloseMs =
      options.taskIdleCloseMs ?? options.browserIdleCloseMs ?? DEFAULT_TASK_IDLE_CLOSE_MS;
    this.getInjectedSource = options.getInjectedSource ?? injectedScriptSource;
  }

  /** Currently open browser-level CDP connections (active or warm-idle). */
  connectedBrowsers(): ReadonlyArray<ConnectedChromeBrowserSummary> {
    const out: ConnectedChromeBrowserSummary[] = [];
    for (const [id, meta] of this.clientMetaByBrowser) {
      if (this.clientsByBrowser.get(id) === meta.client && meta.client.isOpen()) {
        out.push({ id, label: meta.label });
      }
    }
    return out;
  }

  /** Whether a warm browser-level connection is already open for `browserId` (or any browser). */
  hasConnectedBrowser(browserId?: ChromeBrowserId): boolean {
    if (browserId !== undefined) {
      const client = this.clientsByBrowser.get(browserId);
      return client !== undefined && client.isOpen();
    }
    for (const client of this.clientsByBrowser.values()) {
      if (client.isOpen()) return true;
    }
    return false;
  }

  private get excludedOrigins(): ReadonlySet<string> {
    return this.excludedOriginsCache;
  }

  private async refreshExcludedOrigins(): Promise<void> {
    if (this.resolveExcludedOrigins === undefined) return;
    try {
      const dynamic = await this.resolveExcludedOrigins();
      const merged = new Set(this.staticExcludedOrigins);
      for (const origin of dynamic) {
        merged.add(origin);
      }
      this.excludedOriginsCache = merged;
    } catch {
      // Keep last known excluded origins on transient resolution failure.
    }
  }

  probeBrowsers(): ReadonlyArray<ChromeDiscoveryEntry> {
    return discoverChromiumDebugEndpoints(
      this.browserCandidates !== undefined ? { candidates: this.browserCandidates } : {},
    );
  }

  /**
   * Lists eligible http(s) tabs locally for the trusted Tab Picker UI.
   * Filters out browser-internal URLs AND all Threadlines origins.
   * Never expose raw tab lists directly to a model before user selection.
   */
  private automaticChromeAllowed(browserId: ChromeBrowserId) {
    const flags = this.registry.getFeatureFlags();
    return (
      flags.enableChromeControl &&
      flags.chromeApprovalMode === "always" &&
      !flags.blockedBrowserIds?.includes(browserId)
    );
  }

  // CDP target order says nothing about focus. Read only visibility in an isolated
  // world so a page cannot impersonate the selected tab by replacing hasFocus.
  private async tabActivity(client: CdpClient, tab: EligibleChromeTab, signal?: AbortSignal) {
    const allowed = () => !signal?.aborted && this.automaticChromeAllowed(tab.browserId);
    // Existing grants emulate focus even in the background. Never count them as active.
    if (!allowed() || this.grantIdByTargetId.has(tab.targetId)) return;
    const { sessionId } = await client.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: tab.targetId,
      flatten: true,
    });
    try {
      if (!allowed()) return;
      const { frameTree } = await client.send<{
        frameTree: { frame: { id: string; url: string } };
      }>("Page.getFrameTree", {}, sessionId, 1500);
      const frame = frameTree.frame;
      if (
        !allowed() ||
        originOfHttpUrl(frame.url) !== tab.origin ||
        isExcludedThreadlinesOrigin(frame.url, this.excludedOrigins)
      )
        return;
      const { executionContextId } = await client.send<{ executionContextId: number }>(
        "Page.createIsolatedWorld",
        {
          frameId: frame.id,
          worldName: "Threadlines tab visibility",
        },
        sessionId,
        1500,
      );
      if (!allowed()) return;
      const { result } = await client.send<{ result: { value?: unknown } }>(
        "Runtime.evaluate",
        {
          expression: "document.visibilityState === 'visible' ? (document.hasFocus() ? 2 : 1) : 0",
          contextId: executionContextId,
          returnByValue: true,
          silent: true,
        },
        sessionId,
        1500,
      );
      return result.value;
    } finally {
      await client.send("Target.detachFromTarget", { sessionId }, undefined, 1500);
    }
  }

  async listEligibleTabs(
    options: {
      readonly automatic?: boolean;
      readonly browserId?: ChromeBrowserId | undefined;
      readonly connectedOnly?: boolean | undefined;
      readonly signal?: AbortSignal | undefined;
    } = {},
  ): Promise<ComputerOpOutcome<{ readonly tabs: ReadonlyArray<EligibleChromeTab> }>> {
    const startEpoch = this.lifecycleEpoch;
    if (!this.registry.getFeatureFlags().enableChromeControl) {
      return {
        ok: false,
        error: {
          code: "CHROME_CONTROL_DISABLED",
          message: "Real Chrome control is turned off in Settings -> Computer & Chrome.",
          retryable: false,
        },
      };
    }

    await this.refreshExcludedOrigins();

    if (
      this.lifecycleEpoch !== startEpoch ||
      options.signal?.aborted ||
      !this.registry.getFeatureFlags().enableChromeControl
    ) {
      return {
        ok: false,
        error: {
          code: !this.registry.getFeatureFlags().enableChromeControl
            ? "CHROME_CONTROL_DISABLED"
            : "CONNECT_CANCELLED",
          message: !this.registry.getFeatureFlags().enableChromeControl
            ? "Real Chrome control is turned off in Settings -> Computer & Chrome."
            : "Chrome tab listing was cancelled.",
          retryable: false,
        },
      };
    }

    const discovered = this.probeBrowsers();
    const candidates = options.browserId
      ? discovered.filter((entry) => entry.id === options.browserId)
      : discovered;
    let readyEntries = candidates.filter(
      (entry): entry is Extract<ChromeDiscoveryEntry, { readonly status: "ready" }> =>
        entry.status === "ready",
    );

    if (options.automatic && readyEntries.length) {
      const allowed = readyEntries.filter((e) => this.automaticChromeAllowed(e.id));
      const preferred =
        allowed.find(
          (e) =>
            this.clientsByBrowser.get(e.id)?.isOpen() &&
            this.clientMetaByBrowser.get(e.id)?.wsUrl === e.wsUrl,
        ) ?? allowed[0];
      if (!preferred)
        return {
          ok: false,
          error: {
            code: "TARGET_BLOCKED",
            message: "No browser permits automatic access.",
            retryable: false,
          },
        };
      readyEntries = [preferred];
    }
    if (readyEntries.length === 0) {
      const nonReady = candidates.filter(
        (e): e is Extract<ChromeDiscoveryEntry, { readonly detail: string }> =>
          e.status !== "ready",
      );
      const denied = nonReady.find((e) => e.status === "permission_denied");
      if (denied) {
        return {
          ok: false,
          error: {
            code: "CHROME_FOLDER_PERMISSION_DENIED",
            message: denied.detail,
            retryable: false,
          },
        };
      }
      const toggleOff = nonReady.find((e) => e.status === "toggle_off");
      return {
        ok: false,
        error: {
          code: "CHROME_DEBUGGING_OFF",
          message:
            toggleOff?.detail ??
            "Open your browser and turn on remote debugging. Check Settings > Computer & Chrome in Threadlines for the address.",
          retryable: false,
        },
      };
    }

    const tabs: EligibleChromeTab[] = [];
    let lastError: CdpError | null = null;
    const listedBrowsers = new Set<ChromeBrowserId>();

    try {
      for (const entry of readyEntries) {
        if (
          this.lifecycleEpoch !== startEpoch ||
          options.signal?.aborted ||
          !this.registry.getFeatureFlags().enableChromeControl
        ) {
          return {
            ok: false,
            error: {
              code: !this.registry.getFeatureFlags().enableChromeControl
                ? "CHROME_CONTROL_DISABLED"
                : "CONNECT_CANCELLED",
              message: !this.registry.getFeatureFlags().enableChromeControl
                ? "Real Chrome control is turned off in Settings -> Computer & Chrome."
                : "Chrome tab listing was cancelled.",
              retryable: false,
            },
          };
        }
        let client: CdpClient;
        let openedTemporarily = false;
        try {
          const existing = this.clientsByBrowser.get(entry.id);
          const existingMeta = this.clientMetaByBrowser.get(entry.id);
          if (existing && existing.isOpen() && existingMeta?.wsUrl === entry.wsUrl) {
            this.cancelBrowserIdleClose(entry.id);
            client = existing;
          } else if (options.connectedOnly === true) {
            continue;
          } else {
            client = await this.connectBrowser(entry, options.signal);
            openedTemporarily = true;
          }
        } catch (err) {
          lastError =
            err instanceof CdpError
              ? err
              : new CdpError(
                  "CDP_CONNECT_FAILED",
                  err instanceof Error ? err.message : String(err),
                );
          continue;
        }

        if (this.lifecycleEpoch !== startEpoch || options.signal?.aborted) {
          if (!this.hasActiveGrantForBrowser(entry.id)) {
            if (openedTemporarily) {
              this.closeBrowserIfIdle(entry.id);
            } else {
              listedBrowsers.add(entry.id);
            }
          }
          return {
            ok: false,
            error: {
              code: "CONNECT_CANCELLED",
              message: "Chrome tab listing was cancelled.",
              retryable: false,
            },
          };
        }

        try {
          const res = await client.send<{
            readonly targetInfos?: ReadonlyArray<{
              readonly targetId?: string;
              readonly type?: string;
              readonly title?: string;
              readonly url?: string;
            }>;
          }>("Target.getTargets");

          for (const info of res.targetInfos ?? []) {
            if (info.type !== "page" || !info.targetId || !info.url) continue;
            const origin = originOfHttpUrl(info.url);
            if (origin === null) continue;
            if (isExcludedThreadlinesOrigin(info.url, this.excludedOrigins)) continue;
            tabs.push({
              browserId: entry.id,
              browserLabel: entry.label,
              targetId: info.targetId,
              title: (info.title ?? "").trim() || origin,
              origin,
              sanitizedUrl: sanitizeFailedRequestUrl(info.url),
            });
          }
          listedBrowsers.add(entry.id);
          if (options.automatic && tabs.length > 1) {
            // Bound concurrent debugger sessions even with hundreds of open tabs.
            const states: unknown[] = [];
            for (let i = 0; i < tabs.length; i += 8) {
              states.push(
                ...(await Promise.all(
                  tabs
                    .slice(i, i + 8)
                    .map((tab) =>
                      this.tabActivity(client, tab, options.signal).catch(() => undefined),
                    ),
                )),
              );
              if (
                this.lifecycleEpoch !== startEpoch ||
                options.signal?.aborted ||
                !this.automaticChromeAllowed(entry.id)
              )
                return {
                  ok: false,
                  error: {
                    code: "CONNECT_CANCELLED",
                    message: "Chrome tab selection stopped.",
                    retryable: false,
                  },
                };
            }
            const focused = states.includes(2);
            const selected = tabs.filter((_, index) => states[index] === (focused ? 2 : 1));
            if (selected.length !== 1 || (!focused && states.includes(undefined)))
              return {
                ok: false,
                error: {
                  code: "TAB_REQUIRED",
                  message: "Select one Chrome tab or use chrome_open_tab to open a page.",
                  retryable: false,
                },
              };
            return { ok: true, result: { tabs: selected } };
          }
        } catch (err) {
          lastError =
            err instanceof CdpError
              ? err
              : new CdpError("CDP_COMMAND_ERROR", err instanceof Error ? err.message : String(err));
          if (!this.hasActiveGrantForBrowser(entry.id)) {
            this.closeBrowserIfIdle(entry.id);
          }
        }
      }
    } finally {
      // Arm picker / task idle timers only AFTER every ready browser has finished listing
      // so the first browser's 135s picker window never ticks down while a second browser prompts.
      for (const browserId of listedBrowsers) {
        if (!this.hasActiveGrantForBrowser(browserId) && this.clientsByBrowser.has(browserId)) {
          const meta = this.clientMetaByBrowser.get(browserId);
          const idleMs = meta?.hasCompletedTask ? this.taskIdleCloseMs : this.pickerIdleCloseMs;
          this.scheduleBrowserIdleClose(browserId, idleMs);
        }
      }
    }

    if (tabs.length === 0 && lastError !== null) {
      return {
        ok: false,
        error: {
          code: lastError.code,
          message: lastError.message,
          retryable: lastError.code === "CHROME_CONSENT_TIMEOUT",
        },
      };
    }

    return { ok: true, result: { tabs } };
  }

  /**
   * Attaches strictly to ONE user-approved Chrome tab (`targetId`) bound to the
   * exact `expectedOrigin` shown in the Tab Picker, and registers a scoped `chrome_tab` grant.
   */
  async attachApprovedTab(input: {
    readonly automatic?: boolean;
    readonly browserId: ChromeBrowserId;
    readonly targetId: string;
    readonly expectedOrigin: string;
    readonly caller: ComputerCallerIdentity;
    readonly agentLabel: string;
    readonly leaseMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<ComputerOpOutcome<AttachedChromeTabGrant>> {
    if (input.automatic && !this.automaticChromeAllowed(input.browserId))
      return {
        ok: false,
        error: {
          code: "TARGET_BLOCKED",
          message: "Automatic tab approval is unavailable.",
          retryable: false,
        },
      };
    const startEpoch = this.lifecycleEpoch;
    if (!this.registry.getFeatureFlags().enableChromeControl) {
      return {
        ok: false,
        error: {
          code: "CHROME_CONTROL_DISABLED",
          message: "Real Chrome control is turned off in Settings -> Computer & Chrome.",
          retryable: false,
        },
      };
    }

    await this.refreshExcludedOrigins();

    const isAborted = (): boolean =>
      this.lifecycleEpoch !== startEpoch ||
      input.signal?.aborted === true ||
      (input.automatic === true && !this.automaticChromeAllowed(input.browserId)) ||
      !this.registry.getFeatureFlags().enableChromeControl;
    if (isAborted()) {
      return {
        ok: false,
        error: {
          code: !this.registry.getFeatureFlags().enableChromeControl
            ? "CHROME_CONTROL_DISABLED"
            : "CONNECT_CANCELLED",
          message: !this.registry.getFeatureFlags().enableChromeControl
            ? "Real Chrome control is turned off in Settings -> Computer & Chrome."
            : "Chrome tab attachment was cancelled before completion.",
          retryable: false,
        },
      };
    }

    const expectedOrigin = originOfHttpUrl(input.expectedOrigin);
    if (
      expectedOrigin === null ||
      isExcludedThreadlinesOrigin(expectedOrigin, this.excludedOrigins)
    ) {
      return {
        ok: false,
        error: {
          code: "TARGET_BLOCKED",
          message:
            "Only ordinary http and https tabs outside Threadlines can be shared from Chrome.",
          retryable: false,
        },
      };
    }

    const entry = this.probeBrowsers().find(
      (b): b is Extract<ChromeDiscoveryEntry, { readonly status: "ready" }> =>
        b.id === input.browserId && b.status === "ready",
    );
    if (entry === undefined) {
      return {
        ok: false,
        error: {
          code: "CHROME_DEBUGGING_OFF",
          message: "Chrome remote debugging is not active for the selected browser.",
          retryable: false,
        },
      };
    }

    let client: CdpClient;
    try {
      client = await this.connectBrowser(entry, input.signal);
    } catch (err) {
      const cdpErr =
        err instanceof CdpError
          ? err
          : new CdpError("CDP_CONNECT_FAILED", err instanceof Error ? err.message : String(err));
      return {
        ok: false,
        error: {
          code: cdpErr.code,
          message: cdpErr.message,
          retryable: cdpErr.code === "CHROME_CONSENT_TIMEOUT",
        },
      };
    }

    if (isAborted()) {
      this.closeBrowserIfIdle(input.browserId);
      return {
        ok: false,
        error: {
          code: "CONNECT_CANCELLED",
          message: "Chrome tab attachment was cancelled before completion.",
          retryable: false,
        },
      };
    }

    // Re-verify the approved target's live URL matches the exact origin shown in the picker.
    let liveTargetUrl = "";
    let liveTargetTitle = "";
    try {
      const targets = await client.send<{
        readonly targetInfos?: ReadonlyArray<{
          readonly targetId?: string;
          readonly type?: string;
          readonly title?: string;
          readonly url?: string;
        }>;
      }>("Target.getTargets");
      const found = targets.targetInfos?.find(
        (t) => t.targetId === input.targetId && t.type === "page",
      );
      if (!found || !found.url) {
        this.releaseUnusedBrowserSocket(input.browserId);
        return {
          ok: false,
          error: {
            code: "TAB_NOT_FOUND",
            message: "The chosen Chrome tab is no longer open.",
            retryable: false,
          },
        };
      }
      liveTargetUrl = found.url;
      liveTargetTitle = found.title ?? "";
    } catch (err) {
      this.closeBrowserIfIdle(input.browserId);
      return {
        ok: false,
        error: {
          code: "CDP_COMMAND_ERROR",
          message: err instanceof Error ? err.message : "Could not inspect Chrome tab.",
          retryable: false,
        },
      };
    }

    if (isAborted()) {
      this.releaseUnusedBrowserSocket(input.browserId);
      return {
        ok: false,
        error: {
          code: "CONNECT_CANCELLED",
          message: "Chrome tab attachment was cancelled before completion.",
          retryable: false,
        },
      };
    }

    const approvedOrigin = originOfHttpUrl(liveTargetUrl);
    if (
      approvedOrigin === null ||
      isExcludedThreadlinesOrigin(liveTargetUrl, this.excludedOrigins)
    ) {
      this.releaseUnusedBrowserSocket(input.browserId);
      return {
        ok: false,
        error: {
          code: "TARGET_BLOCKED",
          message:
            "Only ordinary http and https tabs outside Threadlines can be shared from Chrome.",
          retryable: false,
        },
      };
    }
    if (approvedOrigin !== expectedOrigin) {
      this.releaseUnusedBrowserSocket(input.browserId);
      return {
        ok: false,
        error: {
          code: "ORIGIN_CHANGED",
          message:
            "The selected Chrome tab navigated to a different origin before sharing completed. Pick the tab again to confirm.",
          retryable: false,
        },
      };
    }

    // Replace any existing grant targeting the same Chrome tab cleanly.
    const priorGrantId = this.grantIdByTargetId.get(input.targetId);
    if (priorGrantId !== undefined) {
      if (input.automatic && this.registry.getGrant(priorGrantId)?.status !== "revoked")
        return {
          ok: false,
          error: {
            code: "TAB_ALREADY_SHARED",
            message: "This tab is already shared. Use its existing grant or open another tab.",
            retryable: false,
          },
        };
      this.registry.revokeGrant(priorGrantId, "REPLACED_BY_NEW_GRANT");
      await this.detachGrantSession(priorGrantId);
    }

    if (isAborted()) {
      this.closeBrowserIfIdle(input.browserId);
      return {
        ok: false,
        error: {
          code: "CONNECT_CANCELLED",
          message: "Chrome tab attachment was cancelled before completion.",
          retryable: false,
        },
      };
    }

    const registered = this.registry.registerGrant({
      automatic: input.automatic === true,
      kind: "chrome_tab",
      caller: input.caller,
      agentLabel: input.agentLabel,
      targetLabel: `${entry.id === "chrome" ? "Chrome" : entry.label} (${new URL(approvedOrigin).host})`,
      chromeTargetId: input.targetId,
      approvedOrigin,
      leaseMs: input.leaseMs,
    });
    if (!registered.ok) {
      this.closeBrowserIfIdle(input.browserId);
      return registered;
    }

    let sessionId = "";
    let sessionRecorded = false;
    try {
      const attached = await client.send<{ readonly sessionId?: string }>("Target.attachToTarget", {
        targetId: input.targetId,
        flatten: true,
      });
      if (!attached.sessionId) {
        throw new Error("Chrome did not return a sessionId for Target.attachToTarget.");
      }
      sessionId = attached.sessionId;

      const session: AttachedTabSession = {
        grantId: registered.grant.grantId,
        browserId: input.browserId,
        browserLabel: entry.label,
        client,
        targetId: input.targetId,
        sessionId,
        approvedOrigin,
        mainFrameId: "",
        documentGeneration: 1,
        currentSanitizedUrl: sanitizeFailedRequestUrl(liveTargetUrl),
        currentTitle: liveTargetTitle.trim() || approvedOrigin,
        pausedReason: null,
        pausedPopupOrigin: null,
        consoleErrors: [],
        failedRequests: [],
        oopifTargets: new Map(),
        approvedFrameIds: new Set(),
        disapprovedFrameIds: new Set(),
        approvedContextIds: new Set(),
        contextFrameById: new Map(),
        requestUrlsById: new Map(),
        frameSeqToFrameId: new Map(),
        lastMainIsolatedContextId: null,
        highlightsSuppressed: false,
        detached: false,
        detaching: false,
      };
      this.sessionsByGrantId.set(registered.grant.grantId, session);
      sessionRecorded = true;
      this.grantIdBySessionId.set(sessionId, registered.grant.grantId);
      this.grantIdByTargetId.set(input.targetId, registered.grant.grantId);
      const browserMeta = this.clientMetaByBrowser.get(input.browserId);
      if (browserMeta && browserMeta.client === client) {
        browserMeta.hasCompletedTask = true;
      }

      await client.send("Page.enable", undefined, sessionId);
      const { frameTree } = await client.send<{ readonly frameTree: CdpFrameTree }>(
        "Page.getFrameTree",
        undefined,
        sessionId,
      );
      if (isAborted()) {
        throw new CdpError(
          "CONNECT_CANCELLED",
          "Chrome tab attachment was cancelled during setup.",
        );
      }
      if (!isApprovedFrame(frameTree.frame, approvedOrigin, this.excludedOrigins)) {
        throw new Error(
          "Tab navigated away or has an opaque sandboxed origin before attach completed.",
        );
      }
      session.mainFrameId = frameTree.frame.id;
      syncFrameSets(session, frameTree, this.excludedOrigins);
      await client.send("Runtime.enable", undefined, sessionId);
      await client.send("Network.enable", undefined, sessionId);
      try {
        // Keep background tabs responsive to CDP input without stealing tab or OS focus from the user.
        await client.send(
          "Emulation.setFocusEmulationEnabled",
          { enabled: true },
          sessionId,
          3_000,
        );
      } catch {
        // Best-effort only.
      }
      await client.send(
        "Target.setAutoAttach",
        {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
        },
        sessionId,
      );

      if (isAborted()) {
        throw new CdpError(
          "CONNECT_CANCELLED",
          "Chrome tab attachment was cancelled during setup.",
        );
      }

      // Show the active Chrome grant on the floating Stop pill and paint a subtle
      // click-through border inside the controlled tab immediately.
      void this.overlay.showGrantOnPill(registered.grant, "Connected", "Background tab");
      try {
        const mainCtx = await this.ensureInjectedWorld(client, session, frameTree.frame.id, 0);
        await this.paintInTabBorder(
          client,
          session.sessionId,
          mainCtx,
          registered.grant.agentLabel,
        );
      } catch {
        // Best-effort tab border only.
      }
      const postPaintGrant = this.registry.getGrant(registered.grant.grantId);
      if (
        isAborted() ||
        session.detached ||
        postPaintGrant === undefined ||
        postPaintGrant.status === "revoked"
      ) {
        this.lastOriginRedirectByGrantId.delete(registered.grant.grantId);
        await this.detachGrantSession(registered.grant.grantId);
        const revokedReason = postPaintGrant?.revokedReason ?? registered.grant.revokedReason;
        if (revokedReason === "ORIGIN_CHANGED") {
          return {
            ok: false,
            error: {
              code: "ORIGIN_CHANGED",
              message:
                "The Chrome tab navigated to a different origin while attaching, so Threadlines released control.",
              retryable: false,
            },
          };
        }
        return {
          ok: false,
          error: {
            code: isAborted() ? "CONNECT_CANCELLED" : "GRANT_REVOKED",
            message: isAborted()
              ? "Chrome tab attachment was cancelled during setup."
              : `Chrome tab attachment ended (${revokedReason ?? "revoked"}) before completion.`,
            retryable: false,
          },
        };
      }
      return {
        ok: true,
        result: {
          ...registered.grant,
          title: session.currentTitle,
          sanitizedUrl: session.currentSanitizedUrl,
          documentGeneration: session.documentGeneration,
        },
      };
    } catch (err) {
      const cancelled = err instanceof CdpError && err.code === "CONNECT_CANCELLED";
      this.registry.revokeGrant(
        registered.grant.grantId,
        cancelled ? "CONNECT_CANCELLED" : "ATTACH_FAILED",
      );
      if (sessionRecorded) {
        await this.detachGrantSession(registered.grant.grantId);
      } else if (err instanceof CdpError && err.code === "CDP_COMMAND_ERROR") {
        // Chrome definitively rejected Target.attachToTarget (e.g. target already closed);
        // keep other threads' active grants on the shared browser connection intact.
        this.releaseUnusedBrowserSocket(input.browserId);
      } else {
        // Target.attachToTarget timed out or disconnected before returning a sessionId; fail
        // closed so Chrome never keeps an un-timered socket or an unconfirmed attached target.
        if (this.clientsByBrowser.get(input.browserId) === client) {
          this.clientsByBrowser.delete(input.browserId);
          this.clientMetaByBrowser.delete(input.browserId);
          this.cancelBrowserIdleClose(input.browserId);
        }
        client.close("ATTACH_FAILED_UNKNOWN_STATE");
        this.syncTransportState();
      }
      return {
        ok: false,
        error: {
          code: cancelled ? "CONNECT_CANCELLED" : "CHROME_ATTACH_FAILED",
          message: cancelled
            ? "Chrome tab attachment was cancelled."
            : `Could not attach to Chrome tab: ${err instanceof Error ? err.message : String(err)}`,
          retryable: false,
        },
      };
    }
  }

  /**
   * Validates an agent-requested URL against http/https, credentials, and Threadlines'
   * full self-origin exclusion list, selects the target Chromium browser (preferring an
   * already-connected warm browser unless `browserId` is specified), and optionally
   * connects the browser-level CDP socket so Chrome's Allow dialog can run before the
   * user confirms opening the tab.
   */
  async prepareOpenTab(input: {
    readonly url: string;
    readonly browserId?: ChromeBrowserId | undefined;
    readonly blockedBrowserIds?: ReadonlyArray<ChromeBrowserId> | undefined;
    readonly connect?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<ComputerOpOutcome<PreparedChromeOpenTab>> {
    const startEpoch = this.lifecycleEpoch;
    if (!this.registry.getFeatureFlags().enableChromeControl) {
      return {
        ok: false,
        error: {
          code: "CHROME_CONTROL_DISABLED",
          message: "Real Chrome control is turned off in Settings -> Computer & Chrome.",
          retryable: false,
        },
      };
    }

    await this.refreshExcludedOrigins();

    const isAborted = (): boolean =>
      this.lifecycleEpoch !== startEpoch ||
      input.signal?.aborted === true ||
      !this.registry.getFeatureFlags().enableChromeControl;
    if (isAborted()) {
      return {
        ok: false,
        error: {
          code: !this.registry.getFeatureFlags().enableChromeControl
            ? "CHROME_CONTROL_DISABLED"
            : "CONNECT_CANCELLED",
          message: !this.registry.getFeatureFlags().enableChromeControl
            ? "Real Chrome control is turned off in Settings -> Computer & Chrome."
            : "Chrome tab request was cancelled.",
          retryable: false,
        },
      };
    }

    const validated = validateChromeHttpUrl(input.url);
    if (!validated.ok) {
      return {
        ok: false,
        error: {
          code: "INVALID_URL",
          message: validated.error,
          retryable: false,
        },
      };
    }
    if (isExcludedThreadlinesOrigin(validated.value.url, this.excludedOrigins)) {
      return {
        ok: false,
        error: {
          code: "TARGET_BLOCKED",
          message: "Threadlines URLs cannot be opened or controlled through Chrome.",
          retryable: false,
        },
      };
    }

    const blocked = new Set<ChromeBrowserId>(input.blockedBrowserIds ?? []);
    if (input.browserId !== undefined && blocked.has(input.browserId)) {
      return {
        ok: false,
        error: {
          code: "TARGET_BLOCKED",
          message: "The requested Chromium browser is blocked in Settings -> Computer & Chrome.",
          retryable: false,
        },
      };
    }

    const discovered = this.probeBrowsers();
    const candidates =
      input.browserId !== undefined
        ? discovered.filter((entry) => entry.id === input.browserId)
        : discovered;
    const allReady = candidates.filter(
      (entry): entry is Extract<ChromeDiscoveryEntry, { readonly status: "ready" }> =>
        entry.status === "ready",
    );
    const readyEntries = allReady.filter((entry) => !blocked.has(entry.id));

    if (readyEntries.length === 0) {
      if (allReady.length > 0) {
        return {
          ok: false,
          error: {
            code: "TARGET_BLOCKED",
            message: "All ready Chromium browsers are blocked in Settings -> Computer & Chrome.",
            retryable: false,
          },
        };
      }
      const nonReady = candidates.filter(
        (e): e is Extract<ChromeDiscoveryEntry, { readonly detail: string }> =>
          e.status !== "ready" && !blocked.has(e.id),
      );
      const denied = nonReady.find((e) => e.status === "permission_denied");
      if (denied) {
        return {
          ok: false,
          error: {
            code: "CHROME_FOLDER_PERMISSION_DENIED",
            message: denied.detail,
            retryable: false,
          },
        };
      }
      const toggleOff = nonReady.find((e) => e.status === "toggle_off");
      return {
        ok: false,
        error: {
          code: "CHROME_DEBUGGING_OFF",
          message:
            toggleOff?.detail ??
            "Open your browser and turn on remote debugging. Check Settings > Computer & Chrome in Threadlines for the address.",
          retryable: false,
        },
      };
    }

    // Prefer an already-connected warm browser; otherwise pick the first ready browser.
    const isEntryConnected = (
      entry: Extract<ChromeDiscoveryEntry, { readonly status: "ready" }>,
    ): boolean => {
      const existing = this.clientsByBrowser.get(entry.id);
      const existingMeta = this.clientMetaByBrowser.get(entry.id);
      return existing !== undefined && existing.isOpen() && existingMeta?.wsUrl === entry.wsUrl;
    };
    const chosen = readyEntries.find(isEntryConnected) ?? readyEntries[0]!;
    const alreadyConnected = isEntryConnected(chosen);

    if (input.connect === true) {
      if (!alreadyConnected) {
        try {
          await this.connectBrowser(chosen, input.signal);
        } catch (err) {
          const cdpErr =
            err instanceof CdpError
              ? err
              : new CdpError(
                  "CDP_CONNECT_FAILED",
                  err instanceof Error ? err.message : String(err),
                );
          return {
            ok: false,
            error: {
              code: cdpErr.code,
              message: cdpErr.message,
              retryable: cdpErr.code === "CHROME_CONSENT_TIMEOUT",
            },
          };
        }
      } else {
        this.cancelBrowserIdleClose(chosen.id);
      }

      if (isAborted()) {
        if (!alreadyConnected) {
          this.closeBrowserIfIdle(chosen.id);
        } else if (
          !this.hasActiveGrantForBrowser(chosen.id) &&
          this.clientsByBrowser.has(chosen.id)
        ) {
          const meta = this.clientMetaByBrowser.get(chosen.id);
          const idleMs = meta?.hasCompletedTask ? this.taskIdleCloseMs : this.pickerIdleCloseMs;
          this.scheduleBrowserIdleClose(chosen.id, idleMs);
        }
        return {
          ok: false,
          error: {
            code: !this.registry.getFeatureFlags().enableChromeControl
              ? "CHROME_CONTROL_DISABLED"
              : "CONNECT_CANCELLED",
            message: !this.registry.getFeatureFlags().enableChromeControl
              ? "Real Chrome control is turned off in Settings -> Computer & Chrome."
              : "Chrome connection was cancelled.",
            retryable: false,
          },
        };
      }

      // Keep the connection warm across the 120s approval card window (135s picker / 15m task).
      if (!this.hasActiveGrantForBrowser(chosen.id) && this.clientsByBrowser.has(chosen.id)) {
        const meta = this.clientMetaByBrowser.get(chosen.id);
        const idleMs = meta?.hasCompletedTask ? this.taskIdleCloseMs : this.pickerIdleCloseMs;
        this.scheduleBrowserIdleClose(chosen.id, idleMs);
      }
    }

    return {
      ok: true,
      result: {
        url: validated.value.url,
        origin: validated.value.origin,
        displayUrl: validated.value.displayUrl,
        browserId: chosen.id,
        browserLabel: chosen.label,
        alreadyConnected,
      },
    };
  }

  /**
   * Opens a user-approved URL in a new background Chrome tab without bringing Chrome to the
   * foreground, attaches to that single target locked to `expectedOrigin`, navigates to `url`,
   * and revokes cleanly (leaving the tab open) if the first load redirects off-origin.
   */
  async openApprovedTab(input: {
    readonly automatic?: boolean;
    readonly browserId: ChromeBrowserId;
    readonly url: string;
    readonly expectedOrigin: string;
    readonly caller: ComputerCallerIdentity;
    readonly agentLabel: string;
    readonly leaseMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<ComputerOpOutcome<OpenedChromeTabGrant>> {
    if (input.automatic && !this.automaticChromeAllowed(input.browserId))
      return {
        ok: false,
        error: {
          code: "TARGET_BLOCKED",
          message: "Automatic tab approval is unavailable.",
          retryable: false,
        },
      };
    const startEpoch = this.lifecycleEpoch;
    if (!this.registry.getFeatureFlags().enableChromeControl) {
      return {
        ok: false,
        error: {
          code: "CHROME_CONTROL_DISABLED",
          message: "Real Chrome control is turned off in Settings -> Computer & Chrome.",
          retryable: false,
        },
      };
    }

    await this.refreshExcludedOrigins();

    const isAborted = (): boolean =>
      this.lifecycleEpoch !== startEpoch ||
      input.signal?.aborted === true ||
      (input.automatic === true && !this.automaticChromeAllowed(input.browserId)) ||
      !this.registry.getFeatureFlags().enableChromeControl;
    if (isAborted()) {
      return {
        ok: false,
        error: {
          code: !this.registry.getFeatureFlags().enableChromeControl
            ? "CHROME_CONTROL_DISABLED"
            : "CONNECT_CANCELLED",
          message: !this.registry.getFeatureFlags().enableChromeControl
            ? "Real Chrome control is turned off in Settings -> Computer & Chrome."
            : "Opening Chrome tab was cancelled before completion.",
          retryable: false,
        },
      };
    }

    const validated = validateChromeHttpUrl(input.url);
    if (!validated.ok) {
      return {
        ok: false,
        error: {
          code: "INVALID_URL",
          message: validated.error,
          retryable: false,
        },
      };
    }
    const expectedOrigin = originOfHttpUrl(input.expectedOrigin);
    if (
      expectedOrigin === null ||
      expectedOrigin !== validated.value.origin ||
      isExcludedThreadlinesOrigin(validated.value.url, this.excludedOrigins)
    ) {
      return {
        ok: false,
        error: {
          code: "TARGET_BLOCKED",
          message:
            "Only ordinary http and https URLs outside Threadlines matching the approved origin can be opened.",
          retryable: false,
        },
      };
    }
    const approvedOrigin = validated.value.origin;

    const entry = this.probeBrowsers().find(
      (b): b is Extract<ChromeDiscoveryEntry, { readonly status: "ready" }> =>
        b.id === input.browserId && b.status === "ready",
    );
    if (entry === undefined) {
      return {
        ok: false,
        error: {
          code: "CHROME_DEBUGGING_OFF",
          message: "Chrome remote debugging is not active for the selected browser.",
          retryable: false,
        },
      };
    }

    let client: CdpClient;
    try {
      client = await this.connectBrowser(entry, input.signal);
    } catch (err) {
      const cdpErr =
        err instanceof CdpError
          ? err
          : new CdpError("CDP_CONNECT_FAILED", err instanceof Error ? err.message : String(err));
      return {
        ok: false,
        error: {
          code: cdpErr.code,
          message: cdpErr.message,
          retryable: cdpErr.code === "CHROME_CONSENT_TIMEOUT",
        },
      };
    }

    if (isAborted()) {
      this.releaseUnusedBrowserSocket(input.browserId);
      return {
        ok: false,
        error: {
          code: "CONNECT_CANCELLED",
          message: "Opening Chrome tab was cancelled before completion.",
          retryable: false,
        },
      };
    }

    // Create the background tab on about:blank FIRST so we can attach and enable Page/Runtime/
    // Network/Target observers before the very first response byte arrives, preventing races
    // on slow loads or immediate 302 redirects.
    let targetId = "";
    try {
      const created = await client.send<{ readonly targetId?: string }>("Target.createTarget", {
        url: "about:blank",
        background: true,
      });
      if (!created.targetId) {
        throw new Error("Chrome did not return a targetId for Target.createTarget.");
      }
      targetId = created.targetId;
    } catch (err) {
      this.releaseUnusedBrowserSocket(input.browserId);
      return {
        ok: false,
        error: {
          code: err instanceof CdpError ? err.code : "CHROME_OPEN_TAB_FAILED",
          message: `Could not open a new tab in ${entry.label}: ${err instanceof Error ? err.message : String(err)}`,
          retryable: false,
        },
      };
    }

    const bestEffortCloseUnusedBlankTab = async (): Promise<void> => {
      if (!targetId || !client.isOpen()) return;
      try {
        await client.send("Target.closeTarget", { targetId }, undefined, 1_500);
      } catch {
        // Best-effort cleanup of unnavigated blank tab only.
      }
    };

    if (isAborted()) {
      await bestEffortCloseUnusedBlankTab();
      this.releaseUnusedBrowserSocket(input.browserId);
      return {
        ok: false,
        error: {
          code: "CONNECT_CANCELLED",
          message: "Opening Chrome tab was cancelled before completion.",
          retryable: false,
        },
      };
    }

    const host = new URL(approvedOrigin).host;
    const registered = this.registry.registerGrant({
      automatic: input.automatic === true,
      kind: "chrome_tab",
      caller: input.caller,
      agentLabel: input.agentLabel,
      targetLabel: `${entry.id === "chrome" ? "Chrome" : entry.label} (${host})`,
      chromeTargetId: targetId,
      approvedOrigin,
      leaseMs: input.leaseMs,
    });
    if (!registered.ok) {
      await bestEffortCloseUnusedBlankTab();
      this.releaseUnusedBrowserSocket(input.browserId);
      return registered;
    }

    let sessionId = "";
    let sessionRecorded = false;
    let startedNavigation = false;
    try {
      const attached = await client.send<{ readonly sessionId?: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      if (!attached.sessionId) {
        throw new Error("Chrome did not return a sessionId for Target.attachToTarget.");
      }
      sessionId = attached.sessionId;

      const session: AttachedTabSession = {
        grantId: registered.grant.grantId,
        browserId: input.browserId,
        browserLabel: entry.label,
        client,
        targetId,
        sessionId,
        approvedOrigin,
        mainFrameId: "",
        documentGeneration: 1,
        currentSanitizedUrl: sanitizeFailedRequestUrl(validated.value.url),
        currentTitle: host,
        pausedReason: null,
        pausedPopupOrigin: null,
        consoleErrors: [],
        failedRequests: [],
        oopifTargets: new Map(),
        approvedFrameIds: new Set(),
        disapprovedFrameIds: new Set(),
        approvedContextIds: new Set(),
        contextFrameById: new Map(),
        requestUrlsById: new Map(),
        frameSeqToFrameId: new Map(),
        lastMainIsolatedContextId: null,
        highlightsSuppressed: false,
        awaitingInitialNavigation: true,
        allowInitialWwwAlias: true,
        detached: false,
        detaching: false,
      };
      this.sessionsByGrantId.set(registered.grant.grantId, session);
      sessionRecorded = true;
      this.grantIdBySessionId.set(sessionId, registered.grant.grantId);
      this.grantIdByTargetId.set(targetId, registered.grant.grantId);
      const browserMeta = this.clientMetaByBrowser.get(input.browserId);
      if (browserMeta && browserMeta.client === client) {
        browserMeta.hasCompletedTask = true;
      }

      await client.send("Page.enable", undefined, sessionId);
      await client.send("Runtime.enable", undefined, sessionId);
      await client.send("Network.enable", undefined, sessionId);
      try {
        await client.send(
          "Emulation.setFocusEmulationEnabled",
          { enabled: true },
          sessionId,
          3_000,
        );
      } catch {
        // Best-effort only.
      }
      await client.send(
        "Target.setAutoAttach",
        {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
        },
        sessionId,
      );

      if (isAborted()) {
        throw new CdpError("CONNECT_CANCELLED", "Opening Chrome tab was cancelled during setup.");
      }

      session.awaitingInitialNavigation = false;
      startedNavigation = true;
      const waiter = this.createNavigationWaiter(registered.grant.grantId, input.signal);
      let navRes: {
        readonly frameId?: string;
        readonly loaderId?: string;
        readonly errorText?: string;
        readonly isDownload?: boolean;
      };
      try {
        navRes = await client.send<{
          readonly frameId?: string;
          readonly loaderId?: string;
          readonly errorText?: string;
          readonly isDownload?: boolean;
        }>("Page.navigate", { url: validated.value.url }, sessionId, 30_000);

        if (navRes.isDownload === true) {
          this.registry.revokeGrant(registered.grant.grantId, "NAVIGATE_DOWNLOAD");
          await this.detachGrantSession(registered.grant.grantId);
          return {
            ok: false,
            error: {
              code: "CHROME_NAVIGATE_DOWNLOAD",
              message: "The requested URL triggered a download instead of loading a page.",
              retryable: false,
            },
          };
        }
        if (typeof navRes.errorText === "string" && navRes.errorText.length > 0) {
          const liveAfterErr = this.registry.getGrant(registered.grant.grantId);
          if (
            liveAfterErr?.status === "revoked" &&
            liveAfterErr.revokedReason === "ORIGIN_CHANGED"
          ) {
            await this.detachGrantSession(registered.grant.grantId);
            const redirect = this.consumeOriginRedirect(registered.grant.grantId);
            return {
              ok: false,
              error: {
                code: "ORIGIN_CHANGED",
                message:
                  "The opened Chrome tab redirected to a different origin, so Threadlines released control and left the tab open.",
                retryable: false,
                ...(redirect !== null ? { redirect } : {}),
              },
            };
          }
          this.registry.revokeGrant(registered.grant.grantId, "NAVIGATE_FAILED");
          await this.detachGrantSession(registered.grant.grantId);
          return {
            ok: false,
            error: {
              code: "CHROME_NAVIGATE_FAILED",
              message: `Could not load ${validated.value.displayUrl}: ${navRes.errorText}`,
              retryable: false,
            },
          };
        }

        if (
          navRes.loaderId !== undefined &&
          !session.detached &&
          registered.grant.status === "active"
        ) {
          await waiter.wait(4_000);
        }
      } finally {
        waiter.dispose();
      }

      if (isAborted()) {
        throw new CdpError("CONNECT_CANCELLED", "Opening Chrome tab was cancelled during load.");
      }

      if (session.detached || registered.grant.status === "revoked") {
        await this.detachGrantSession(registered.grant.grantId);
        if (registered.grant.revokedReason === "ORIGIN_CHANGED") {
          const redirect = this.consumeOriginRedirect(registered.grant.grantId);
          return {
            ok: false,
            error: {
              code: "ORIGIN_CHANGED",
              message:
                "The opened Chrome tab redirected to a different origin, so Threadlines released control and left the tab open.",
              retryable: false,
              ...(redirect !== null ? { redirect } : {}),
            },
          };
        }
        if (registered.grant.revokedReason === "NAVIGATE_FAILED") {
          return {
            ok: false,
            error: {
              code: "CHROME_NAVIGATE_FAILED",
              message: `Could not load ${validated.value.displayUrl}.`,
              retryable: false,
            },
          };
        }
        return {
          ok: false,
          error: {
            code: "GRANT_REVOKED",
            message: `Control ended (${registered.grant.revokedReason ?? "revoked"}) while loading the new tab.`,
            retryable: false,
          },
        };
      }

      const { frameTree } = await client.send<{ readonly frameTree: CdpFrameTree }>(
        "Page.getFrameTree",
        undefined,
        sessionId,
      );
      if (isAborted()) {
        throw new CdpError("CONNECT_CANCELLED", "Opening Chrome tab was cancelled during load.");
      }
      if (!isApprovedFrame(frameTree.frame, session.approvedOrigin, this.excludedOrigins)) {
        const promoted = this.tryPromoteInitialWwwAlias(
          registered.grant.grantId,
          session,
          frameTree.frame,
        );
        if (!promoted) {
          const isErrorPage = frameTree.frame.url.startsWith("chrome-error://");
          const redirect = isErrorPage
            ? null
            : (this.consumeOriginRedirect(registered.grant.grantId) ??
              this.buildOriginRedirect(
                session,
                frameTree.frame.url,
                frameTree.frame.securityOrigin,
              ));
          this.registry.revokeGrant(
            registered.grant.grantId,
            isErrorPage ? "NAVIGATE_FAILED" : "ORIGIN_CHANGED",
          );
          await this.detachGrantSession(registered.grant.grantId);
          return isErrorPage
            ? {
                ok: false,
                error: {
                  code: "CHROME_NAVIGATE_FAILED",
                  message: `Could not load ${validated.value.displayUrl}${navRes.errorText ? `: ${navRes.errorText}` : "."}`,
                  retryable: false,
                },
              }
            : {
                ok: false,
                error: {
                  code: "ORIGIN_CHANGED",
                  message:
                    "The opened Chrome tab redirected to a different origin, so Threadlines released control and left the tab open.",
                  retryable: false,
                  ...(redirect !== null ? { redirect } : {}),
                },
              };
        }
      }

      session.allowInitialWwwAlias = false;
      session.mainFrameId = frameTree.frame.id;
      syncFrameSets(session, frameTree, this.excludedOrigins);
      session.currentSanitizedUrl = sanitizeFailedRequestUrl(frameTree.frame.url);
      const title = await this.readCleanTargetTitle(client, targetId);
      if (title !== null) {
        session.currentTitle = title;
      }

      void this.overlay.showGrantOnPill(registered.grant, "Opened tab", "Background tab");
      if (registered.grant.status === "active" && !session.highlightsSuppressed) {
        try {
          const mainCtx = await this.ensureInjectedWorld(client, session, frameTree.frame.id, 0);
          await this.paintInTabBorder(
            client,
            session.sessionId,
            mainCtx,
            registered.grant.agentLabel,
          );
        } catch {
          // Best-effort tab border only; DOMContentLoaded/load listener also repaints.
        }
      }

      const postPaintGrant = this.registry.getGrant(registered.grant.grantId);
      if (session.detached || postPaintGrant === undefined || postPaintGrant.status === "revoked") {
        await this.detachGrantSession(registered.grant.grantId);
        const revokedReason = postPaintGrant?.revokedReason ?? registered.grant.revokedReason;
        if (revokedReason === "ORIGIN_CHANGED") {
          const redirect = this.consumeOriginRedirect(registered.grant.grantId);
          return {
            ok: false,
            error: {
              code: "ORIGIN_CHANGED",
              message:
                "The opened Chrome tab redirected to a different origin, so Threadlines released control and left the tab open.",
              retryable: false,
              ...(redirect !== null ? { redirect } : {}),
            },
          };
        }
        return {
          ok: false,
          error: {
            code: "GRANT_REVOKED",
            message: `Control ended (${revokedReason ?? "revoked"}) while opening the tab.`,
            retryable: false,
          },
        };
      }

      return {
        ok: true,
        result: {
          ...postPaintGrant,
          approvedOrigin: session.approvedOrigin,
          browserId: entry.id,
          browserLabel: entry.label,
          targetId,
          title: session.currentTitle,
          sanitizedUrl: session.currentSanitizedUrl,
          documentGeneration: session.documentGeneration,
        },
      };
    } catch (err) {
      if (
        registered.grant.status === "revoked" &&
        registered.grant.revokedReason === "ORIGIN_CHANGED"
      ) {
        await this.detachGrantSession(registered.grant.grantId);
        const redirect = this.consumeOriginRedirect(registered.grant.grantId);
        return {
          ok: false,
          error: {
            code: "ORIGIN_CHANGED",
            message:
              "The opened Chrome tab redirected to a different origin, so Threadlines released control and left the tab open.",
            retryable: false,
            ...(redirect !== null ? { redirect } : {}),
          },
        };
      }
      if (
        registered.grant.status === "revoked" &&
        registered.grant.revokedReason === "NAVIGATE_FAILED"
      ) {
        await this.detachGrantSession(registered.grant.grantId);
        return {
          ok: false,
          error: {
            code: "CHROME_NAVIGATE_FAILED",
            message: `Could not load ${validated.value.displayUrl}.`,
            retryable: false,
          },
        };
      }
      const cancelled = err instanceof CdpError && err.code === "CONNECT_CANCELLED";
      this.registry.revokeGrant(
        registered.grant.grantId,
        cancelled ? "CONNECT_CANCELLED" : "ATTACH_FAILED",
      );
      if (sessionRecorded) {
        await this.detachGrantSession(registered.grant.grantId);
        if (!startedNavigation) {
          await bestEffortCloseUnusedBlankTab();
        }
      } else if (err instanceof CdpError && err.code === "CDP_COMMAND_ERROR") {
        // Chrome definitively rejected Target.attachToTarget (e.g. newly opened tab closed
        // before attach completed); do not close the shared socket or drop other threads' tabs.
        if (!startedNavigation) {
          await bestEffortCloseUnusedBlankTab();
        }
        this.releaseUnusedBrowserSocket(input.browserId);
      } else {
        if (!startedNavigation) {
          await bestEffortCloseUnusedBlankTab();
        }
        if (this.clientsByBrowser.get(input.browserId) === client) {
          this.clientsByBrowser.delete(input.browserId);
          this.clientMetaByBrowser.delete(input.browserId);
          this.cancelBrowserIdleClose(input.browserId);
        }
        client.close("OPEN_TAB_FAILED_UNKNOWN_STATE");
        this.syncTransportState();
      }
      return {
        ok: false,
        error: {
          code: cancelled ? "CONNECT_CANCELLED" : "CHROME_OPEN_TAB_FAILED",
          message: cancelled
            ? "Opening Chrome tab was cancelled."
            : `Could not open Chrome tab: ${err instanceof Error ? err.message : String(err)}`,
          retryable: false,
        },
      };
    }
  }

  /**
   * Executes one strictly bounded operation on an approved real Chrome tab.
   */
  async invokeTabOperation(input: {
    readonly grantId: string;
    readonly caller: ComputerCallerIdentity;
    readonly op: unknown;
  }): Promise<ComputerOpOutcome> {
    const parsed = parseChromeTabOp(input.op);
    if (!parsed.ok) {
      return {
        ok: false,
        error: { code: "OP_NOT_ALLOWED", message: parsed.error, retryable: false },
      };
    }

    const op = parsed.op;
    if (op.op === "release") {
      const auth = this.registry.authorizeCall({
        grantId: input.grantId,
        caller: input.caller,
        expectedKind: "chrome_tab",
      });
      if (!auth.ok && auth.error.code !== "GRANT_PAUSED" && auth.error.code !== "GRANT_REVOKED") {
        return auth;
      }
      this.lastOriginRedirectByGrantId.delete(input.grantId);
      this.registry.revokeGrant(input.grantId, op.reason ?? "AGENT_RELEASED");
      await this.detachGrantSession(input.grantId);
      return { ok: true, result: { released: true, grantId: input.grantId } };
    }

    if (op.op === "status") {
      const auth = this.registry.authorizeCall({
        grantId: input.grantId,
        caller: input.caller,
        expectedKind: "chrome_tab",
      });
      if (!auth.ok) {
        if (auth.error.code !== "GRANT_PAUSED") return auth;
        if (!this.registry.getFeatureFlags().enableChromeControl) {
          this.registry.revokeGrant(input.grantId, "CHROME_CONTROL_DISABLED");
          return {
            ok: false,
            error: {
              code: "CHROME_CONTROL_DISABLED",
              message: "Real Chrome control is turned off.",
              retryable: false,
            },
          };
        }
        const pausedGrant = this.registry.getGrant(input.grantId);
        if (pausedGrant === undefined) return auth;
        return this.executeCheckedOp(pausedGrant, op, false);
      }
      return this.executeCheckedOp(auth.grant, op, false);
    }

    const isMutation =
      op.op === "click" ||
      op.op === "type" ||
      op.op === "press" ||
      op.op === "scroll" ||
      op.op === "select" ||
      op.op === "navigate";

    if (!isMutation) {
      const auth = this.registry.authorizeCall({
        grantId: input.grantId,
        caller: input.caller,
        expectedKind: "chrome_tab",
      });
      if (!auth.ok) {
        return this.finalizeOpOutcome(input.grantId, auth, true);
      }
      const outcome = await this.executeCheckedOp(auth.grant, op, false);
      return this.finalizeOpOutcome(input.grantId, outcome, false);
    }

    // Mutations serialize per grant; CDP runs 100% in the background (`isForeground: false`).
    let executed = false;
    let navigateDispatched = false;
    const outcome = await this.registry.runSerializedMutation({
      grantId: input.grantId,
      caller: input.caller,
      expectedKind: "chrome_tab",
      isForeground: false,
      execute: (grant) => {
        executed = true;
        return this.executeCheckedOp(grant, op, true, () => {
          navigateDispatched = true;
        });
      },
    });
    const occurredBeforeOp = op.op === "navigate" ? !navigateDispatched : !executed;
    return this.finalizeOpOutcome(input.grantId, outcome, occurredBeforeOp);
  }

  /** Called by DesktopControlRuntime whenever a chrome_tab grant is revoked for any reason. */
  async handleGrantRevoked(grantId: string): Promise<void> {
    if (this.registry.getGrant(grantId)?.revokedReason !== "ORIGIN_CHANGED") {
      this.lastOriginRedirectByGrantId.delete(grantId);
    }
    await this.detachGrantSession(grantId);
  }

  /** Clears stale SSO popup pause details when the user resumes, and syncs tab highlight. */
  handleGrantPausedChanged(grant: ComputerGrantRecord): void {
    const session = this.sessionsByGrantId.get(grant.grantId);
    if (session === undefined) return;
    if (grant.status === "active") {
      session.pausedReason = null;
      session.pausedPopupOrigin = null;
      if (!session.highlightsSuppressed) {
        void this.repaintInTabIndicator(session, grant.agentLabel);
      }
    } else if (grant.status === "paused") {
      void this.clearInTabOverlays(session);
      this.notifyNavigationWaiters(grant.grantId);
    }
  }

  /** Removes in-tab visual borders and pointers for every attached tab owned by an idle thread. */
  async clearTabHighlightsForThread(threadId: string): Promise<void> {
    const tasks: Array<Promise<void>> = [];
    for (const [grantId, session] of this.sessionsByGrantId) {
      if (session.detached) continue;
      const grant = this.registry.getGrant(grantId);
      if (grant?.caller.threadId === threadId) {
        session.highlightsSuppressed = true;
        tasks.push(this.clearInTabOverlays(session));
      }
    }
    await Promise.all(tasks);
  }

  /**
   * Disconnects Chrome browser-level CDP connections cleanly.
   * When `idleOnly` is true, closes only unshared picker connections that have not
   * yet completed an approved task (for example when the user denies a first-time picker).
   */
  async disconnectBrowser(
    options: {
      readonly browserId?: ChromeBrowserId | undefined;
      readonly idleOnly?: boolean | undefined;
      readonly reason?: string | undefined;
    } = {},
  ): Promise<number> {
    const reason = options.reason ?? "USER_DISCONNECTED";
    const targetIds: ChromeBrowserId[] = options.browserId
      ? [options.browserId]
      : Array.from(
          new Set<ChromeBrowserId>([
            ...this.clientsByBrowser.keys(),
            ...this.pendingBrowserConnects.keys(),
            ...this.idleCloseTimers.keys(),
          ]),
        );

    if (!options.idleOnly && options.browserId === undefined) {
      const countBefore = new Set<ChromeBrowserId>([
        ...this.clientsByBrowser.keys(),
        ...this.pendingBrowserConnects.keys(),
      ]).size;
      for (const session of Array.from(this.sessionsByGrantId.values())) {
        this.registry.revokeGrant(session.grantId, reason);
      }
      await this.closeAll(reason);
      return countBefore;
    }

    let disconnected = 0;
    for (const browserId of targetIds) {
      if (options.idleOnly) {
        if (this.hasActiveGrantForBrowser(browserId)) continue;
        const meta = this.clientMetaByBrowser.get(browserId);
        if (meta?.hasCompletedTask) continue;
      }

      const pending = this.pendingBrowserConnects.get(browserId);
      if (pending && (!options.idleOnly || pending.waiters === 0)) {
        this.pendingBrowserConnects.delete(browserId);
        pending.controller.abort();
        disconnected += 1;
      }

      this.cancelBrowserIdleClose(browserId);

      // Revoke and detach any active grants on this browser when doing an explicit disconnect.
      if (!options.idleOnly) {
        for (const [grantId, rec] of Array.from(this.lastOriginRedirectByGrantId.entries())) {
          if (rec.redirect.browserId === browserId) {
            this.lastOriginRedirectByGrantId.delete(grantId);
          }
        }
        const grantsForBrowser = Array.from(this.sessionsByGrantId.values()).filter(
          (session) => session.browserId === browserId,
        );
        for (const session of grantsForBrowser) {
          this.registry.revokeGrant(session.grantId, reason);
          await this.detachGrantSession(session.grantId);
        }
        this.cancelBrowserIdleClose(browserId);
      }

      const client = this.clientsByBrowser.get(browserId);
      if (client) {
        this.clientsByBrowser.delete(browserId);
        this.clientMetaByBrowser.delete(browserId);
        client.close(reason);
        disconnected += 1;
      }
    }
    this.syncTransportState();
    return disconnected;
  }

  async closeAll(reason = "LIVE_CHROME_SHUTDOWN"): Promise<void> {
    this.lifecycleEpoch += 1;
    for (const pending of Array.from(this.pendingBrowserConnects.values())) {
      pending.controller.abort();
    }
    this.pendingBrowserConnects.clear();
    for (const timer of this.idleCloseTimers.values()) {
      clearTimeout(timer);
    }
    this.idleCloseTimers.clear();
    for (const grantId of Array.from(this.sessionsByGrantId.keys())) {
      await this.detachGrantSession(grantId);
    }
    for (const timer of this.idleCloseTimers.values()) {
      clearTimeout(timer);
    }
    this.idleCloseTimers.clear();
    for (const client of this.clientsByBrowser.values()) {
      client.close(reason);
    }
    this.clientsByBrowser.clear();
    this.clientMetaByBrowser.clear();
    for (const waiters of Array.from(this.navigationWaiters.values())) {
      for (const fn of Array.from(waiters)) {
        fn();
      }
    }
    this.navigationWaiters.clear();
    this.lastOriginRedirectByGrantId.clear();
    this.syncTransportState();
  }

  /**
   * Re-checks grant and session liveness between sub-steps of a multi-step CDP action
   * so pausing (including `Page.windowOpen` SSO popups) or revoking immediately halts
   * before subsequent clear/insert/submit steps execute.
   */
  private checkStillActive(
    grant: ComputerGrantRecord,
    session: AttachedTabSession,
    dispatchedAnyInput: boolean,
  ): ComputerOpOutcome | null {
    if (session.detached || grant.status === "revoked") {
      return dispatchedAnyInput
        ? {
            ok: false,
            error: {
              code: "OUTCOME_UNKNOWN",
              message: `Control ended (${grant.revokedReason ?? "revoked"}) mid-action. Inspect the page before retrying.`,
              retryable: false,
              inspectBeforeRetry: true,
            },
          }
        : {
            ok: false,
            error: {
              code: "GRANT_REVOKED",
              message: `Control ended (${grant.revokedReason ?? "revoked"}).`,
              retryable: false,
            },
          };
    }
    if (grant.status === "paused") {
      return dispatchedAnyInput
        ? {
            ok: false,
            error: {
              code: "GRANT_PAUSED",
              message:
                "Control paused mid-action (for example, a sign-in popup opened or the user paused). Remaining input steps were aborted.",
              retryable: false,
              inspectBeforeRetry: true,
            },
          }
        : {
            ok: false,
            error: {
              code: "GRANT_PAUSED",
              message: "Control is paused by the user. Wait until they resume or stop.",
              retryable: true,
            },
          };
    }
    return null;
  }

  private async executeCheckedOp(
    grant: ComputerGrantRecord,
    op: LiveChromeTabOp,
    isMutation: boolean,
    onNavigateDispatched?: (() => void) | undefined,
  ): Promise<ComputerOpOutcome> {
    await this.refreshExcludedOrigins();
    const session = this.sessionsByGrantId.get(grant.grantId);
    const client = session ? this.clientsByBrowser.get(session.browserId) : undefined;
    if (!session || session.detached || !client || !client.isOpen()) {
      return {
        ok: false,
        error: {
          code: "TAB_DISCONNECTED",
          message: "Chrome tab connection ended. Ask the user to share this tab again.",
          retryable: false,
        },
      };
    }

    const deadline =
      op.op === "screenshot" && this.screenshotTimeoutMs !== undefined
        ? performance.now() + this.screenshotTimeoutMs
        : undefined;

    // Revalidate live committed origin and securityOrigin BEFORE every read or write.
    let frameTree: CdpFrameTree;
    try {
      const res = await client.send<{ readonly frameTree: CdpFrameTree }>(
        "Page.getFrameTree",
        undefined,
        session.sessionId,
        screenshotTimeLeft(deadline),
      );
      frameTree = res.frameTree;
    } catch (err) {
      if (grant.status === "revoked" && grant.revokedReason === "ORIGIN_CHANGED") {
        await this.detachGrantSession(grant.grantId);
        const redirect = this.consumeOriginRedirect(grant.grantId);
        return {
          ok: false,
          error: {
            code: "ORIGIN_CHANGED",
            message:
              "The Chrome tab navigated to a different or opaque origin, so Threadlines released control.",
            retryable: false,
            ...(redirect !== null ? { redirect: { ...redirect, occurredBeforeOp: true } } : {}),
          },
        };
      }
      const isAmbiguous =
        err instanceof CdpError &&
        (err.code === "CDP_DISCONNECTED" || (isMutation && err.code === "CDP_TIMEOUT"));
      return {
        ok: false,
        error: {
          code: isAmbiguous ? "OUTCOME_UNKNOWN" : "TAB_UNREACHABLE",
          message: err instanceof Error ? err.message : "Could not reach Chrome tab.",
          retryable: false,
          ...(isAmbiguous ? { inspectBeforeRetry: true } : {}),
        },
      };
    }

    if (!isApprovedFrame(frameTree.frame, session.approvedOrigin, this.excludedOrigins)) {
      const baseRedirect = this.buildOriginRedirect(
        session,
        frameTree.frame.url,
        frameTree.frame.securityOrigin,
      );
      const redirect = baseRedirect !== null ? { ...baseRedirect, occurredBeforeOp: true } : null;
      this.registry.revokeGrant(grant.grantId, "ORIGIN_CHANGED", redirect ?? undefined);
      await this.detachGrantSession(grant.grantId);
      return {
        ok: false,
        error: {
          code: "ORIGIN_CHANGED",
          message:
            "The Chrome tab navigated to a different or opaque origin, so Threadlines released control.",
          retryable: false,
          ...(redirect !== null ? { redirect } : {}),
        },
      };
    }

    session.currentSanitizedUrl = sanitizeFailedRequestUrl(frameTree.frame.url);

    if (
      "expectedGeneration" in op &&
      op.expectedGeneration !== undefined &&
      op.expectedGeneration !== session.documentGeneration
    ) {
      return {
        ok: false,
        error: {
          code: "STALE_DOCUMENT_REF",
          message:
            "The Chrome tab reloaded or navigated since the last snapshot. Take a fresh snapshot before acting.",
          retryable: false,
        },
      };
    }

    try {
      if (op.op === "screenshot") {
        return await this.captureFittedScreenshot(client, grant, session, frameTree, deadline);
      }
      return await this.runAuthorizedOp(
        client,
        grant,
        session,
        frameTree,
        op,
        onNavigateDispatched,
      );
    } catch (err) {
      if (grant.status === "revoked" && grant.revokedReason === "ORIGIN_CHANGED") {
        await this.detachGrantSession(grant.grantId);
        const redirect = this.consumeOriginRedirect(grant.grantId);
        return {
          ok: false,
          error: {
            code: "ORIGIN_CHANGED",
            message:
              "The Chrome tab navigated to a different or opaque origin, so Threadlines released control.",
            retryable: false,
            ...(redirect !== null ? { redirect } : {}),
          },
        };
      }
      if (grant.status === "revoked" && grant.revokedReason === "NAVIGATE_FAILED") {
        await this.detachGrantSession(grant.grantId);
        return {
          ok: false,
          error: {
            code: "CHROME_NAVIGATE_FAILED",
            message: "Chrome could not load the requested page.",
            retryable: false,
          },
        };
      }
      if (deadline !== undefined && err instanceof CdpError && err.code === "CDP_TIMEOUT") {
        return (
          this.checkStillActive(grant, session, false) ?? {
            ok: false,
            error: {
              code: err.code,
              message:
                "Chrome timed out taking a screenshot. Use chrome_snapshot with the same grantId to read the page. If an image is essential and the tab is hidden, ask the user to show the tab before retrying.",
              retryable: false,
            },
          }
        );
      }
      const isAmbiguous =
        err instanceof CdpError &&
        (err.code === "CDP_DISCONNECTED" || (isMutation && err.code === "CDP_TIMEOUT"));
      if (isAmbiguous) {
        return {
          ok: false,
          error: {
            code: "OUTCOME_UNKNOWN",
            message:
              "Chrome disconnected or timed out while the action was in flight. Inspect the page before retrying.",
            retryable: false,
            inspectBeforeRetry: true,
          },
        };
      }
      return {
        ok: false,
        error: {
          code: err instanceof CdpError ? err.code : "CHROME_OP_FAILED",
          message: err instanceof Error ? err.message : String(err),
          retryable: false,
        },
      };
    }
  }

  private async runAuthorizedOp(
    client: CdpClient,
    grant: ComputerGrantRecord,
    session: AttachedTabSession,
    frameTree: CdpFrameTree,
    op: LiveChromeTabOp,
    onNavigateDispatched?: (() => void) | undefined,
  ): Promise<ComputerOpOutcome> {
    if (op.op === "status") {
      return {
        ok: true,
        result: {
          grantId: grant.grantId,
          approvedOrigin: session.approvedOrigin,
          url: session.currentSanitizedUrl,
          title: session.currentTitle,
          documentGeneration: session.documentGeneration,
          status: grant.status,
          ...(session.pausedReason ? { pausedReason: session.pausedReason } : {}),
          ...(session.pausedPopupOrigin ? { pausedPopupOrigin: session.pausedPopupOrigin } : {}),
        },
      };
    }

    const mainFrameId = frameTree.frame.id;
    const frameSummary = collectFrameSummary(
      frameTree,
      session.approvedOrigin,
      this.excludedOrigins,
    );
    const sameOriginIdSet = new Set<string>(frameSummary.sameOriginFrameIds);
    const allCrossOriginIds = new Set<string>(frameSummary.crossOriginFrameIds);
    // Every out-of-process iframe (`type: "iframe"` via Target.setAutoAttach) is isolated
    // by Chrome's renderer boundary (either cross-origin OR an isolated sandboxed iframe
    // whose URL still matches approvedOrigin). Treat every OOPIF not in sameOriginIdSet
    // as a non-approved frame so sandboxed same-URL OOPIFs are never misclassified.
    for (const oopif of session.oopifTargets.values()) {
      if (!sameOriginIdSet.has(oopif.targetId)) {
        allCrossOriginIds.add(oopif.targetId);
      }
    }
    const totalCrossOriginFrames = allCrossOriginIds.size;

    if (op.op === "snapshot") {
      session.highlightsSuppressed = false;
      void this.overlay.showGrantOnPill(grant, "Reading page", "Background tab");
      const mainCtx = await this.ensureInjectedWorld(client, session, mainFrameId, 0);
      await this.paintInTabBorder(client, session.sessionId, mainCtx, grant.agentLabel);
      const snapRes = await client.send<{
        readonly result?: { readonly value?: string | null };
        readonly exceptionDetails?: { readonly text?: string };
      }>(
        "Runtime.evaluate",
        {
          expression: buildAriaSnapshotScript({
            ...(op.selector !== undefined ? { selector: op.selector } : {}),
            ...(op.ref !== undefined ? { ref: op.ref } : {}),
          }),
          contextId: mainCtx,
          returnByValue: true,
        },
        session.sessionId,
      );
      if (snapRes.exceptionDetails) {
        return {
          ok: false,
          error: {
            code: "SNAPSHOT_FAILED",
            message: snapRes.exceptionDetails.text ?? "Could not snapshot target element.",
            retryable: false,
          },
        };
      }

      let aria = snapRes.result?.value ?? "";
      const nextFrameMap = new Map<number, string>([[0, mainFrameId]]);
      let frameSeq = 1;
      for (const childFrameId of frameSummary.sameOriginFrameIds) {
        nextFrameMap.set(frameSeq, childFrameId);
        try {
          const childCtx = await this.ensureInjectedWorld(client, session, childFrameId, frameSeq);
          const childSnap = await client.send<{ readonly result?: { readonly value?: string } }>(
            "Runtime.evaluate",
            {
              expression: buildAriaSnapshotScript(),
              contextId: childCtx,
              returnByValue: true,
            },
            session.sessionId,
          );
          if (childSnap.result?.value) {
            aria += `\n# same-origin iframe f${frameSeq}\n${childSnap.result.value}`;
          }
        } catch {
          // Child frame detached mid-snapshot.
        }
        frameSeq += 1;
      }
      session.frameSeqToFrameId = nextFrameMap;

      const maxChars = op.maxChars ?? 32_000;
      const truncated = aria.length > maxChars;
      return {
        ok: true,
        result: {
          url: session.currentSanitizedUrl,
          title: session.currentTitle,
          documentGeneration: session.documentGeneration,
          ariaSnapshot: truncated ? aria.slice(0, maxChars) : aria,
          truncated,
          skippedCrossOriginFrames: totalCrossOriginFrames,
          consoleErrors: [...session.consoleErrors],
          failedRequests: [...session.failedRequests],
        },
      };
    }

    if (op.op === "navigate") {
      const validated = validateChromeHttpUrl(op.url);
      if (!validated.ok) {
        return {
          ok: false,
          error: {
            code: "INVALID_URL",
            message: validated.error,
            retryable: false,
          },
        };
      }
      if (isExcludedThreadlinesOrigin(validated.value.url, this.excludedOrigins)) {
        return {
          ok: false,
          error: {
            code: "TARGET_BLOCKED",
            message: "Threadlines URLs cannot be opened or navigated to through Chrome.",
            retryable: false,
          },
        };
      }
      if (validated.value.origin !== session.approvedOrigin) {
        return {
          ok: false,
          error: {
            code: "CROSS_ORIGIN_NAVIGATION_BLOCKED",
            message: `chrome_navigate only allows URLs on the approved origin (${session.approvedOrigin}). Call chrome_open_tab to ask the user to open ${validated.value.origin} in a new tab.`,
            retryable: false,
          },
        };
      }

      const preCheck = this.checkStillActive(grant, session, false);
      if (preCheck !== null) return preCheck;

      session.highlightsSuppressed = false;
      void this.overlay.showGrantOnPill(grant, "Navigating page", "Background tab");
      const genBefore = session.documentGeneration;
      const waiter = this.createNavigationWaiter(grant.grantId);
      let navRes: {
        readonly frameId?: string;
        readonly loaderId?: string;
        readonly errorText?: string;
        readonly isDownload?: boolean;
      };
      try {
        onNavigateDispatched?.();
        navRes = await client.send<{
          readonly frameId?: string;
          readonly loaderId?: string;
          readonly errorText?: string;
          readonly isDownload?: boolean;
        }>("Page.navigate", { url: validated.value.url }, session.sessionId, 30_000);

        if (navRes.isDownload === true) {
          return {
            ok: false,
            error: {
              code: "CHROME_NAVIGATE_DOWNLOAD",
              message: "The URL triggered a download instead of navigating the tab.",
              retryable: false,
            },
          };
        }
        if (typeof navRes.errorText === "string" && navRes.errorText.length > 0) {
          const liveAfterErr = this.registry.getGrant(grant.grantId);
          if (
            liveAfterErr?.status === "revoked" &&
            liveAfterErr.revokedReason === "ORIGIN_CHANGED"
          ) {
            await this.detachGrantSession(grant.grantId);
            const redirect = this.consumeOriginRedirect(grant.grantId);
            return {
              ok: false,
              error: {
                code: "ORIGIN_CHANGED",
                message:
                  "The Chrome tab redirected to a different origin, so Threadlines released control.",
                retryable: false,
                ...(redirect !== null ? { redirect } : {}),
              },
            };
          }
          if (navRes.errorText === "net::ERR_ABORTED") {
            // An aborted navigation (for example user pressed Stop before commit) leaves the
            // prior document in place; verify the live frame instead of reporting navigated: true.
            if (!session.detached && liveAfterErr?.status === "active") {
              try {
                const { frameTree: checkTree } = await client.send<{
                  readonly frameTree: CdpFrameTree;
                }>("Page.getFrameTree", undefined, session.sessionId);
                if (
                  isApprovedFrame(checkTree.frame, session.approvedOrigin, this.excludedOrigins)
                ) {
                  return {
                    ok: false,
                    error: {
                      code: "CHROME_NAVIGATE_ABORTED",
                      message: `Navigation to ${validated.value.displayUrl} was aborted before completing (${navRes.errorText}).`,
                      retryable: true,
                    },
                  };
                }
                const isErrorPage = checkTree.frame.url.startsWith("chrome-error://");
                const redirect = isErrorPage
                  ? null
                  : this.buildOriginRedirect(
                      session,
                      checkTree.frame.url,
                      checkTree.frame.securityOrigin,
                    );
                this.registry.revokeGrant(
                  grant.grantId,
                  isErrorPage ? "NAVIGATE_FAILED" : "ORIGIN_CHANGED",
                  redirect ?? undefined,
                );
                await this.detachGrantSession(grant.grantId);
                return isErrorPage
                  ? {
                      ok: false,
                      error: {
                        code: "CHROME_NAVIGATE_FAILED",
                        message: `Could not navigate to ${validated.value.displayUrl}: ${navRes.errorText}`,
                        retryable: false,
                      },
                    }
                  : {
                      ok: false,
                      error: {
                        code: "ORIGIN_CHANGED",
                        message:
                          "The Chrome tab redirected to a different origin, so Threadlines released control.",
                        retryable: false,
                        ...(redirect !== null ? { redirect } : {}),
                      },
                    };
              } catch {
                // Fall through to fail-closed CHROME_NAVIGATE_FAILED below.
              }
            }
          }
          this.registry.revokeGrant(grant.grantId, "NAVIGATE_FAILED");
          await this.detachGrantSession(grant.grantId);
          return {
            ok: false,
            error: {
              code: "CHROME_NAVIGATE_FAILED",
              message: `Could not navigate to ${validated.value.displayUrl}: ${navRes.errorText}`,
              retryable: false,
            },
          };
        }

        if (navRes.loaderId !== undefined && !session.detached && grant.status === "active") {
          await waiter.wait(4_000);
        }
      } finally {
        waiter.dispose();
      }

      if (session.detached || grant.status === "revoked") {
        await this.detachGrantSession(grant.grantId);
        if (grant.revokedReason === "ORIGIN_CHANGED") {
          const redirect = this.consumeOriginRedirect(grant.grantId);
          return {
            ok: false,
            error: {
              code: "ORIGIN_CHANGED",
              message:
                "The Chrome tab redirected to a different origin, so Threadlines released control.",
              retryable: false,
              ...(redirect !== null ? { redirect } : {}),
            },
          };
        }
        if (grant.revokedReason === "NAVIGATE_FAILED") {
          return {
            ok: false,
            error: {
              code: "CHROME_NAVIGATE_FAILED",
              message: `Could not navigate to ${validated.value.displayUrl}.`,
              retryable: false,
            },
          };
        }
        return {
          ok: false,
          error: {
            code: "GRANT_REVOKED",
            message: `Control ended (${grant.revokedReason ?? "revoked"}) during navigation.`,
            retryable: false,
          },
        };
      }

      const { frameTree: freshTree } = await client.send<{ readonly frameTree: CdpFrameTree }>(
        "Page.getFrameTree",
        undefined,
        session.sessionId,
      );
      if (!isApprovedFrame(freshTree.frame, session.approvedOrigin, this.excludedOrigins)) {
        const isErrorPage = freshTree.frame.url.startsWith("chrome-error://");
        const redirect = isErrorPage
          ? null
          : this.buildOriginRedirect(session, freshTree.frame.url, freshTree.frame.securityOrigin);
        this.registry.revokeGrant(
          grant.grantId,
          isErrorPage ? "NAVIGATE_FAILED" : "ORIGIN_CHANGED",
          redirect ?? undefined,
        );
        await this.detachGrantSession(grant.grantId);
        return isErrorPage
          ? {
              ok: false,
              error: {
                code: "CHROME_NAVIGATE_FAILED",
                message: `Could not navigate to ${validated.value.displayUrl}${navRes.errorText ? `: ${navRes.errorText}` : "."}`,
                retryable: false,
              },
            }
          : {
              ok: false,
              error: {
                code: "ORIGIN_CHANGED",
                message:
                  "The Chrome tab redirected to a different origin, so Threadlines released control.",
                retryable: false,
                ...(redirect !== null ? { redirect } : {}),
              },
            };
      }

      session.mainFrameId = freshTree.frame.id;
      syncFrameSets(session, freshTree, this.excludedOrigins);
      session.currentSanitizedUrl = sanitizeFailedRequestUrl(freshTree.frame.url);
      session.frameSeqToFrameId.clear();
      // Always advance documentGeneration so the agent must take a fresh snapshot after navigate.
      if (session.documentGeneration === genBefore) {
        session.documentGeneration += 1;
      }

      const freshTitle = await this.readCleanTargetTitle(client, session.targetId);
      if (freshTitle !== null) {
        session.currentTitle = freshTitle;
      }

      if (grant.status === "active" && !session.highlightsSuppressed && !session.detached) {
        await this.repaintInTabIndicator(session, grant.agentLabel);
      }

      const postNavGrant = this.registry.getGrant(grant.grantId);
      if (session.detached || postNavGrant === undefined || postNavGrant.status === "revoked") {
        await this.detachGrantSession(grant.grantId);
        const revokedReason = postNavGrant?.revokedReason ?? grant.revokedReason;
        if (revokedReason === "ORIGIN_CHANGED") {
          const redirect = this.consumeOriginRedirect(grant.grantId);
          return {
            ok: false,
            error: {
              code: "ORIGIN_CHANGED",
              message:
                "The Chrome tab redirected to a different origin, so Threadlines released control.",
              retryable: false,
              ...(redirect !== null ? { redirect } : {}),
            },
          };
        }
        return {
          ok: false,
          error: {
            code: "GRANT_REVOKED",
            message: `Control ended (${revokedReason ?? "revoked"}) during navigation.`,
            retryable: false,
          },
        };
      }

      return {
        ok: true,
        result: {
          navigated: true,
          url: session.currentSanitizedUrl,
          title: session.currentTitle,
          documentGeneration: session.documentGeneration,
        },
      };
    }

    session.highlightsSuppressed = false;
    const mainCtx = await this.ensureInjectedWorld(client, session, mainFrameId, 0);
    await this.paintInTabBorder(client, session.sessionId, mainCtx, grant.agentLabel);

    if (op.op === "click") {
      void this.overlay.showGrantOnPill(grant, `Clicking ${op.ref}`, "Background tab");
      const initialPoint = await this.resolveTargetCenter(
        client,
        session,
        mainFrameId,
        mainCtx,
        op.ref,
      );
      if (!initialPoint.ok) {
        return {
          ok: false,
          error: { code: initialPoint.code, message: initialPoint.error, retryable: false },
        };
      }
      let activePoint = initialPoint;
      try {
        const preCheck = this.checkStillActive(grant, session, false);
        if (preCheck !== null) return preCheck;
        const generationBeforeBeat = session.documentGeneration;
        const glideMs = await this.paintInTabPointer(
          client,
          session.sessionId,
          mainCtx,
          activePoint.x,
          activePoint.y,
          grant.agentLabel,
        );
        // Brief beat so the user sees the cursor finish gliding and pulse before a click navigates.
        await new Promise((r) => setTimeout(r, Math.max(140, glideMs + 40)));
        const preMoveCheck = this.checkStillActive(grant, session, false);
        if (preMoveCheck !== null) return preMoveCheck;
        if (session.documentGeneration !== generationBeforeBeat) {
          return {
            ok: false,
            error: {
              code: "STALE_DOCUMENT_REF",
              message:
                "The Chrome tab navigated while aiming at the target. Take a fresh snapshot before clicking.",
              retryable: false,
            },
          };
        }
        // Re-verify the target element and its live hit point immediately before pressing.
        const freshPoint = await this.resolveTargetCenter(
          client,
          session,
          mainFrameId,
          mainCtx,
          op.ref,
        );
        if (!freshPoint.ok) {
          return {
            ok: false,
            error: { code: freshPoint.code, message: freshPoint.error, retryable: false },
          };
        }
        if (freshPoint.owningFrameObjectId !== activePoint.owningFrameObjectId) {
          await this.releaseRemoteObject(
            client,
            session.sessionId,
            activePoint.owningFrameObjectId,
          );
        }
        activePoint = freshPoint;
        const clickCount = op.doubleClick ? 2 : 1;
        await client.send(
          "Input.dispatchMouseEvent",
          { type: "mouseMoved", x: activePoint.x, y: activePoint.y },
          session.sessionId,
        );
        const prePressCheck = this.checkStillActive(grant, session, false);
        if (prePressCheck !== null) return prePressCheck;
        if (session.documentGeneration !== generationBeforeBeat) {
          return {
            ok: false,
            error: {
              code: "STALE_DOCUMENT_REF",
              message:
                "The Chrome tab navigated before the click landed. Take a fresh snapshot before retrying.",
              retryable: false,
            },
          };
        }
        await client.send(
          "Input.dispatchMouseEvent",
          { type: "mousePressed", x: activePoint.x, y: activePoint.y, button: "left", clickCount },
          session.sessionId,
        );
        const midClickCheck = this.checkStillActive(grant, session, true);
        if (midClickCheck !== null) return midClickCheck;
        await client.send(
          "Input.dispatchMouseEvent",
          { type: "mouseReleased", x: activePoint.x, y: activePoint.y, button: "left", clickCount },
          session.sessionId,
        );
        return {
          ok: true,
          result: { clicked: op.ref, documentGeneration: session.documentGeneration },
        };
      } finally {
        await this.releaseRemoteObject(client, session.sessionId, activePoint.owningFrameObjectId);
      }
    }

    if (op.op === "type") {
      void this.overlay.showGrantOnPill(grant, `Typing into ${op.ref}`, "Background tab");
      const initialPoint = await this.resolveTargetCenter(
        client,
        session,
        mainFrameId,
        mainCtx,
        op.ref,
      );
      if (!initialPoint.ok) {
        return {
          ok: false,
          error: { code: initialPoint.code, message: initialPoint.error, retryable: false },
        };
      }
      let activePoint = initialPoint;
      try {
        const preCheck = this.checkStillActive(grant, session, false);
        if (preCheck !== null) return preCheck;
        const generationBeforeBeat = session.documentGeneration;
        const glideMs = await this.paintInTabPointer(
          client,
          session.sessionId,
          mainCtx,
          activePoint.x,
          activePoint.y,
          grant.agentLabel,
        );
        await new Promise((r) => setTimeout(r, Math.max(140, glideMs + 40)));
        const preTypeClickCheck = this.checkStillActive(grant, session, false);
        if (preTypeClickCheck !== null) return preTypeClickCheck;
        if (session.documentGeneration !== generationBeforeBeat) {
          return {
            ok: false,
            error: {
              code: "STALE_DOCUMENT_REF",
              message:
                "The Chrome tab navigated while aiming at the input. Take a fresh snapshot before typing.",
              retryable: false,
            },
          };
        }
        const freshPoint = await this.resolveTargetCenter(
          client,
          session,
          mainFrameId,
          mainCtx,
          op.ref,
        );
        if (!freshPoint.ok) {
          return {
            ok: false,
            error: { code: freshPoint.code, message: freshPoint.error, retryable: false },
          };
        }
        if (freshPoint.owningFrameObjectId !== activePoint.owningFrameObjectId) {
          await this.releaseRemoteObject(
            client,
            session.sessionId,
            activePoint.owningFrameObjectId,
          );
        }
        activePoint = freshPoint;
        await client.send(
          "Input.dispatchMouseEvent",
          {
            type: "mousePressed",
            x: activePoint.x,
            y: activePoint.y,
            button: "left",
            clickCount: 1,
          },
          session.sessionId,
        );
        await client.send(
          "Input.dispatchMouseEvent",
          {
            type: "mouseReleased",
            x: activePoint.x,
            y: activePoint.y,
            button: "left",
            clickCount: 1,
          },
          session.sessionId,
        );
        // Stop immediately if clicking the field opened an SSO popup or user paused/stopped control.
        const postClickCheck = this.checkStillActive(grant, session, true);
        if (postClickCheck !== null) return postClickCheck;
        const focusCheck = await this.ensureDocumentFocus(
          client,
          session.sessionId,
          mainCtx,
          activePoint.targetContextId,
          op.ref,
          activePoint.owningFrameObjectId,
        );
        if (!focusCheck.ok) {
          return {
            ok: false,
            error: { code: focusCheck.code, message: focusCheck.error, retryable: false },
          };
        }
        const preClearCheck = this.checkStillActive(grant, session, true);
        if (preClearCheck !== null) return preClearCheck;
        if (op.clear) {
          await client.send(
            "Runtime.evaluate",
            {
              expression: `(() => {
                const el = document.activeElement;
                if (!el) return;
                if (typeof el.select === "function") {
                  try { el.select(); return; } catch {}
                }
                if (el.isContentEditable) {
                  const sel = window.getSelection();
                  if (sel) {
                    sel.selectAllChildren(el);
                    return;
                  }
                }
                try { document.execCommand("selectAll"); } catch {}
              })()`,
              contextId: activePoint.targetContextId,
              returnByValue: true,
            },
            session.sessionId,
          );
          const bs = toCdpKeyDefinition("Backspace");
          await client.send(
            "Input.dispatchKeyEvent",
            {
              type: "keyDown",
              key: bs.key,
              code: bs.code,
              windowsVirtualKeyCode: bs.windowsVirtualKeyCode,
            },
            session.sessionId,
          );
          await client.send(
            "Input.dispatchKeyEvent",
            {
              type: "keyUp",
              key: bs.key,
              code: bs.code,
              windowsVirtualKeyCode: bs.windowsVirtualKeyCode,
            },
            session.sessionId,
          );
        }
        const preInsertCheck = this.checkStillActive(grant, session, true);
        if (preInsertCheck !== null) return preInsertCheck;
        await client.send("Input.insertText", { text: op.text }, session.sessionId);
        if (op.submit) {
          const preSubmitCheck = this.checkStillActive(grant, session, true);
          if (preSubmitCheck !== null) return preSubmitCheck;
          const enter = toCdpKeyDefinition("Enter");
          await client.send(
            "Input.dispatchKeyEvent",
            {
              type: "keyDown",
              key: enter.key,
              code: enter.code,
              windowsVirtualKeyCode: enter.windowsVirtualKeyCode,
              text: enter.text,
            },
            session.sessionId,
          );
          await client.send(
            "Input.dispatchKeyEvent",
            {
              type: "keyUp",
              key: enter.key,
              code: enter.code,
              windowsVirtualKeyCode: enter.windowsVirtualKeyCode,
            },
            session.sessionId,
          );
        }
        return {
          ok: true,
          result: { typed: op.ref, documentGeneration: session.documentGeneration },
        };
      } finally {
        await this.releaseRemoteObject(client, session.sessionId, activePoint.owningFrameObjectId);
      }
    }

    if (op.op === "press") {
      void this.overlay.showGrantOnPill(grant, `Pressing ${op.key}`, "Background tab");
      const focusCheck = await this.ensureDocumentFocus(
        client,
        session.sessionId,
        mainCtx,
        mainCtx,
      );
      if (!focusCheck.ok) {
        return {
          ok: false,
          error: { code: focusCheck.code, message: focusCheck.error, retryable: false },
        };
      }
      const preKeyCheck = this.checkStillActive(grant, session, false);
      if (preKeyCheck !== null) return preKeyCheck;
      const { down, up } = cdpKeyPress(op.key, op.modifiers);
      await client.send("Input.dispatchKeyEvent", down, session.sessionId);
      await client.send("Input.dispatchKeyEvent", up, session.sessionId);
      return {
        ok: true,
        result: { pressed: op.key, documentGeneration: session.documentGeneration },
      };
    }

    if (op.op === "scroll") {
      void this.overlay.showGrantOnPill(grant, "Scrolling", "Background tab");
      const deltaX = op.deltaX ?? 0;
      const deltaY = op.deltaY ?? 300;
      await client.send(
        "Runtime.evaluate",
        { expression: `window.scrollBy(${deltaX}, ${deltaY})`, contextId: mainCtx },
        session.sessionId,
      );
      return {
        ok: true,
        result: { scrolled: { deltaX, deltaY }, documentGeneration: session.documentGeneration },
      };
    }

    if (op.op === "select") {
      void this.overlay.showGrantOnPill(grant, `Selecting ${op.ref}`, "Background tab");
      // Run full visibility and occlusion verification (same as click/type) before mutating <select>.
      const point = await this.resolveTargetCenter(client, session, mainFrameId, mainCtx, op.ref);
      if (!point.ok) {
        return {
          ok: false,
          error: { code: point.code, message: point.error, retryable: false },
        };
      }
      try {
        const preCheck = this.checkStillActive(grant, session, false);
        if (preCheck !== null) return preCheck;
        await this.paintInTabPointer(
          client,
          session.sessionId,
          mainCtx,
          point.x,
          point.y,
          grant.agentLabel,
        );
        const resolved = await client.send<{
          readonly result?: { readonly objectId?: string };
        }>(
          "Runtime.evaluate",
          {
            expression: `(() => {
              const injected = globalThis.${INJECTED_HANDLE};
              if (!injected) return null;
              const parsed = injected.parseSelector(${JSON.stringify(`aria-ref=${op.ref}`)});
              return injected.querySelectorAll(parsed, document)[0] ?? null;
            })()`,
            contextId: point.targetContextId,
            returnByValue: false,
          },
          session.sessionId,
        );
        const objectId = resolved.result?.objectId;
        if (!objectId) {
          return {
            ok: false,
            error: {
              code: "SELECT_FAILED",
              message: `Ref ${op.ref} did not resolve to a <select> element.`,
              retryable: false,
            },
          };
        }
        try {
          const callRes = await client.send<{
            readonly result?: {
              readonly value?: { readonly ok: boolean; readonly error?: string };
            };
          }>(
            "Runtime.callFunctionOn",
            {
              objectId,
              functionDeclaration: buildSelectOptionFunction(op.values),
              returnByValue: true,
            },
            session.sessionId,
          );
          const outcome = callRes.result?.value;
          if (!outcome?.ok) {
            return {
              ok: false,
              error: {
                code: "SELECT_FAILED",
                message: outcome?.error ?? "Select failed.",
                retryable: false,
              },
            };
          }
          return {
            ok: true,
            result: { selected: op.ref, documentGeneration: session.documentGeneration },
          };
        } finally {
          await this.releaseRemoteObject(client, session.sessionId, objectId);
        }
      } finally {
        await this.releaseRemoteObject(client, session.sessionId, point.owningFrameObjectId);
      }
    }

    return {
      ok: false,
      error: { code: "OP_NOT_ALLOWED", message: "Unsupported operation.", retryable: false },
    };
  }

  /**
   * Detects visible cross-origin frames, isolated OOPIFs, and ANY visible sandboxed
   * iframe (including `<iframe sandbox="allow-same-origin">`) or plugin embed
   * (`<object>`/`<embed>`) in the main frame or same-origin child frames so
   * screenshots never capture untrusted frames.
   *
   * Each top-level cross-origin CDP frame is verified individually via
   * `DOM.getFrameOwner` (which penetrates closed shadow roots) and fails closed if
   * its owner cannot be resolved or intersects the top-level viewport.
   */
  private async hasRestrictedEmbeddedFrames(
    client: CdpClient,
    session: AttachedTabSession,
    frameTree: CdpFrameTree,
    deadline: number | undefined,
  ): Promise<boolean> {
    const frameSummary = collectFrameSummary(
      frameTree,
      session.approvedOrigin,
      this.excludedOrigins,
    );
    const sameOriginIdSet = new Set<string>(frameSummary.sameOriginFrameIds);
    const framesToInspect = [frameTree.frame.id, ...frameSummary.sameOriginFrameIds];
    const worldByFrameId = new Map<string, number>();

    for (const fid of framesToInspect) {
      const world = await client.send<{ readonly executionContextId: number }>(
        "Page.createIsolatedWorld",
        {
          frameId: fid,
          worldName: INJECTED_WORLD_NAME,
          grantUniveralAccess: false,
        },
        session.sessionId,
        screenshotTimeLeft(deadline),
      );
      worldByFrameId.set(fid, world.executionContextId);
    }

    // 1. Verify EVERY top-level cross-origin CDP frame individually via DOM.getFrameOwner
    //    so a hidden ordinary-DOM iframe can never mask a visible frame in a closed shadow root.
    const framesToVerifyOwner: Array<{
      readonly frameId: string;
      readonly parentFrameId: string;
    }> = [...frameSummary.topLevelCrossOriginFrames];
    for (const oopif of session.oopifTargets.values()) {
      if (
        !sameOriginIdSet.has(oopif.targetId) &&
        !frameSummary.crossOriginFrameIds.has(oopif.targetId)
      ) {
        framesToVerifyOwner.push({
          frameId: oopif.targetId,
          parentFrameId: frameTree.frame.id,
        });
      }
    }

    for (const target of framesToVerifyOwner) {
      const ownerCtxId = worldByFrameId.get(target.parentFrameId);
      if (ownerCtxId === undefined) {
        return true;
      }
      let objectId: string | undefined;
      try {
        const ownerRes = await client.send<{ readonly backendNodeId?: number }>(
          "DOM.getFrameOwner",
          { frameId: target.frameId },
          session.sessionId,
          screenshotTimeLeft(deadline),
        );
        if (ownerRes.backendNodeId === undefined) {
          return true;
        }
        const resolved = await client.send<{ readonly object?: { readonly objectId?: string } }>(
          "DOM.resolveNode",
          { backendNodeId: ownerRes.backendNodeId, executionContextId: ownerCtxId },
          session.sessionId,
          screenshotTimeLeft(deadline),
        );
        objectId = resolved.object?.objectId;
        if (!objectId) {
          return true;
        }
        const vis = await client.send<{ readonly result?: { readonly value?: unknown } }>(
          "Runtime.callFunctionOn",
          {
            objectId,
            functionDeclaration: IS_THIS_VISIBLE_IN_TOP_VIEWPORT_FN,
            returnByValue: true,
          },
          session.sessionId,
          screenshotTimeLeft(deadline),
        );
        // Require strict `false` (verified zero-pixel / hidden / off-viewport); fail closed otherwise.
        if (vis.result?.value !== false) {
          return true;
        }
      } catch (err) {
        if (deadline !== undefined && err instanceof CdpError && err.code === "CDP_TIMEOUT")
          throw err;
        return true;
      } finally {
        await this.releaseRemoteObject(client, session.sessionId, objectId, deadline);
      }
    }

    // 2. Also walk the DOM + open shadow roots of the main frame and same-origin child
    //    frames to catch visible `<iframe sandbox="allow-same-origin">`, `<object>`,
    //    `<embed>`, and any cross-origin iframe not yet attached in CDP.
    const inspectScript = `(() => {
      const approved = ${JSON.stringify(session.approvedOrigin)};
      const isVisibleInTopViewport = (el) => { ${IS_ELEMENT_VISIBLE_IN_TOP_VIEWPORT_BODY} };

      const isIframeRestricted = (el) => {
        if (el.hasAttribute("sandbox")) return true;
        try {
          const doc = el.contentDocument;
          if (!doc) return true;
          const origin = doc.location?.origin;
          if (!origin || origin === "null") return true;
          if (origin !== approved) return true;
        } catch {
          return true;
        }
        const rawSrc = el.getAttribute("src");
        if (rawSrc && rawSrc.trim().length > 0 && !rawSrc.trim().startsWith("about:")) {
          try {
            const parsed = new URL(rawSrc, document.baseURI);
            if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin !== approved) {
              return true;
            }
          } catch {
            return true;
          }
        }
        return false;
      };

      let visibleRestricted = false;
      const visit = (root) => {
        if (!root || !root.querySelectorAll) return;
        for (const el of root.querySelectorAll("iframe, object, embed")) {
          const tag = el.tagName;
          const restricted = tag === "OBJECT" || tag === "EMBED" || isIframeRestricted(el);
          if (restricted && isVisibleInTopViewport(el)) {
            visibleRestricted = true;
            return;
          }
        }
        for (const host of root.querySelectorAll("*")) {
          if (host.shadowRoot) {
            visit(host.shadowRoot);
            if (visibleRestricted) return;
          }
        }
      };

      visit(document);
      return visibleRestricted;
    })()`;

    for (const fid of framesToInspect) {
      const ctxId = worldByFrameId.get(fid);
      if (ctxId === undefined) return true;
      const check = await client.send<{ readonly result?: { readonly value?: unknown } }>(
        "Runtime.evaluate",
        {
          expression: inspectScript,
          contextId: ctxId,
          returnByValue: true,
        },
        session.sessionId,
        screenshotTimeLeft(deadline),
      );
      if (check.result?.value !== false) {
        return true;
      }
    }

    return false;
  }

  private async captureFittedScreenshot(
    client: CdpClient,
    grant: ComputerGrantRecord,
    session: AttachedTabSession,
    frameTree: CdpFrameTree,
    deadline: number | undefined,
  ): Promise<ComputerOpOutcome> {
    void this.overlay.showGrantOnPill(grant, "Taking screenshot", "Background tab");
    const restricted = await this.hasRestrictedEmbeddedFrames(client, session, frameTree, deadline);
    if (restricted) {
      return {
        ok: false,
        error: {
          code: "CROSS_ORIGIN_IFRAME_VISIBLE",
          message:
            "This Chrome tab contains a cross-origin or sandboxed embedded frame. Screenshots are blocked so third-party frames are not captured.",
          retryable: false,
        },
      };
    }

    // Temporarily hide our own in-tab highlight border and pointer so screenshots stay clean,
    // without flickering the Chrome tab-strip title indicator off and back on.
    await this.clearInTabOverlays(session, { keepTabTitle: true, deadline });
    try {
      return await this.captureFittedScreenshotInner(client, grant, session, deadline);
    } finally {
      if (
        !session.detached &&
        grant.status === "active" &&
        session.lastMainIsolatedContextId !== null
      ) {
        await this.paintInTabBorder(
          client,
          session.sessionId,
          session.lastMainIsolatedContextId,
          grant.agentLabel,
          deadline,
        );
      }
    }
  }

  private async captureFittedScreenshotInner(
    client: CdpClient,
    grant: ComputerGrantRecord,
    session: AttachedTabSession,
    deadline: number | undefined,
  ): Promise<ComputerOpOutcome> {
    const metrics = await client.send<{
      readonly cssLayoutViewport?: {
        readonly clientWidth?: number;
        readonly clientHeight?: number;
      };
      readonly cssVisualViewport?: {
        readonly pageX?: number;
        readonly pageY?: number;
        readonly clientWidth?: number;
        readonly clientHeight?: number;
      };
    }>("Page.getLayoutMetrics", undefined, session.sessionId, screenshotTimeLeft(deadline));

    const logicalWidth = Math.max(
      1,
      Math.round(
        metrics.cssVisualViewport?.clientWidth ?? metrics.cssLayoutViewport?.clientWidth ?? 1280,
      ),
    );
    const logicalHeight = Math.max(
      1,
      Math.round(
        metrics.cssVisualViewport?.clientHeight ?? metrics.cssLayoutViewport?.clientHeight ?? 800,
      ),
    );
    const pageX = metrics.cssVisualViewport?.pageX ?? 0;
    const pageY = metrics.cssVisualViewport?.pageY ?? 0;

    // Reuse preview's AGENT_SCREENSHOT_ENCODINGS ladder (PNG 1:1 first, then JPEG quality ladder).
    for (const attempt of AGENT_SCREENSHOT_ENCODINGS) {
      const preCheck = this.checkStillActive(grant, session, false);
      if (preCheck !== null) return preCheck;
      const format = attempt.mimeType === "image/png" ? "png" : "jpeg";
      const shot = await client.send<{ readonly data: string }>(
        "Page.captureScreenshot",
        {
          format,
          ...(attempt.mimeType === "image/jpeg" ? { quality: attempt.quality } : {}),
          clip: {
            x: pageX,
            y: pageY,
            width: logicalWidth,
            height: logicalHeight,
            scale: attempt.scale,
          },
        },
        session.sessionId,
        screenshotTimeLeft(deadline),
      );
      const byteLength = Buffer.byteLength(shot.data, "base64");
      if (byteLength <= AGENT_SCREENSHOT_BUDGET_BYTES) {
        // Post-capture revalidation: discard pixels if origin changed, grant paused/revoked,
        // or a cross-origin/sandboxed frame appeared while captureScreenshot was running.
        const postGrantCheck = this.checkStillActive(grant, session, false);
        if (postGrantCheck !== null) return postGrantCheck;
        const { frameTree: postTree } = await client.send<{ readonly frameTree: CdpFrameTree }>(
          "Page.getFrameTree",
          undefined,
          session.sessionId,
          screenshotTimeLeft(deadline),
        );
        if (!isApprovedFrame(postTree.frame, session.approvedOrigin, this.excludedOrigins)) {
          const redirect =
            this.consumeOriginRedirect(grant.grantId) ??
            this.buildOriginRedirect(session, postTree.frame.url, postTree.frame.securityOrigin);
          this.registry.revokeGrant(grant.grantId, "ORIGIN_CHANGED", redirect ?? undefined);
          await this.detachGrantSession(grant.grantId);
          return {
            ok: false,
            error: {
              code: "ORIGIN_CHANGED",
              message:
                "The Chrome tab navigated to a different or opaque origin during screenshot capture.",
              retryable: false,
              ...(redirect !== null ? { redirect } : {}),
            },
          };
        }
        if (await this.hasRestrictedEmbeddedFrames(client, session, postTree, deadline)) {
          return {
            ok: false,
            error: {
              code: "CROSS_ORIGIN_IFRAME_VISIBLE",
              message:
                "A cross-origin or sandboxed frame appeared during screenshot capture; image discarded.",
              retryable: false,
            },
          };
        }
        const dims = readImageDimensions(attempt.mimeType, shot.data);
        const width = dims?.width ?? Math.max(1, Math.round(logicalWidth * attempt.scale));
        const height = dims?.height ?? Math.max(1, Math.round(logicalHeight * attempt.scale));
        const effectiveScale = Number((width / logicalWidth).toFixed(4));
        return {
          ok: true,
          result: {
            mimeType: attempt.mimeType,
            base64: shot.data,
            width,
            height,
            logicalWidth,
            logicalHeight,
            scale: effectiveScale,
            documentGeneration: session.documentGeneration,
          },
        };
      }
    }

    return {
      ok: false,
      error: {
        code: "SCREENSHOT_TOO_LARGE",
        message: "Viewport screenshot exceeded the maximum byte budget even after compression.",
        retryable: false,
      },
    };
  }

  private async ensureInjectedWorld(
    client: CdpClient,
    session: AttachedTabSession,
    frameId: string,
    frameSeq: number,
  ): Promise<number> {
    const world = await client.send<{ readonly executionContextId: number }>(
      "Page.createIsolatedWorld",
      {
        frameId,
        worldName: INJECTED_WORLD_NAME,
        grantUniveralAccess: false,
      },
      session.sessionId,
    );
    await client.send(
      "Runtime.evaluate",
      {
        expression: buildInjectedRuntimeScript(this.getInjectedSource(), frameSeq),
        contextId: world.executionContextId,
        returnByValue: true,
      },
      session.sessionId,
    );
    if (frameSeq === 0) {
      session.lastMainIsolatedContextId = world.executionContextId;
    }
    return world.executionContextId;
  }

  private async releaseRemoteObject(
    client: CdpClient,
    sessionId: string,
    objectId: string | undefined,
    deadline?: number,
  ): Promise<void> {
    if (objectId === undefined) return;
    try {
      await client.send(
        "Runtime.releaseObject",
        { objectId },
        sessionId,
        cleanupTimeLeft(deadline, 1_500),
      );
    } catch {
      // Ignore cleanup failures.
    }
  }

  private async resolveTargetCenter(
    client: CdpClient,
    session: AttachedTabSession,
    mainFrameId: string,
    mainCtx: number,
    ref: string,
  ): Promise<
    | {
        readonly ok: true;
        readonly x: number;
        readonly y: number;
        readonly targetContextId: number;
        readonly owningFrameObjectId?: string | undefined;
      }
    | {
        readonly ok: false;
        readonly code: "TARGET_NOT_FOUND" | "TARGET_OCCLUDED";
        readonly error: string;
      }
  > {
    const frameSeq = parseFrameSeqFromRef(ref);
    if (frameSeq !== 0) {
      const childFrameId = session.frameSeqToFrameId.get(frameSeq);
      if (!childFrameId || !session.approvedFrameIds.has(childFrameId)) {
        return {
          ok: false,
          code: "TARGET_NOT_FOUND",
          error: `Same-origin child frame for ref ${ref} is no longer available; take a fresh snapshot.`,
        };
      }
      // Locate owning iframe element inside mainCtx isolated world and verify viewport occlusion.
      const ownerRes = await client.send<{ readonly backendNodeId?: number }>(
        "DOM.getFrameOwner",
        { frameId: childFrameId },
        session.sessionId,
      );
      if (ownerRes.backendNodeId === undefined) {
        return {
          ok: false,
          code: "TARGET_NOT_FOUND",
          error: "Could not locate owning same-origin iframe.",
        };
      }
      const resolvedOwner = await client.send<{ readonly object?: { readonly objectId?: string } }>(
        "DOM.resolveNode",
        { backendNodeId: ownerRes.backendNodeId, executionContextId: mainCtx },
        session.sessionId,
      );
      const owningFrameObjectId = resolvedOwner.object?.objectId;
      if (!owningFrameObjectId) {
        return {
          ok: false,
          code: "TARGET_NOT_FOUND",
          error: "Could not resolve owning same-origin iframe handle.",
        };
      }

      const ownerGeom = await client.send<{
        readonly result?: {
          readonly value?: {
            readonly contentLeft: number;
            readonly contentTop: number;
            readonly left: number;
            readonly top: number;
            readonly right: number;
            readonly bottom: number;
          };
        };
      }>(
        "Runtime.callFunctionOn",
        {
          objectId: owningFrameObjectId,
          functionDeclaration: `function() {
            this.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
            const r = this.getBoundingClientRect();
            const cs = window.getComputedStyle(this);
            const bl = parseFloat(cs.borderLeftWidth) || 0;
            const bt = parseFloat(cs.borderTopWidth) || 0;
            const pl = parseFloat(cs.paddingLeft) || 0;
            const pt = parseFloat(cs.paddingTop) || 0;
            return {
              contentLeft: r.left + bl + pl,
              contentTop: r.top + bt + pt,
              left: r.left,
              top: r.top,
              right: r.right,
              bottom: r.bottom,
            };
          }`,
          returnByValue: true,
        },
        session.sessionId,
      );
      const geom = ownerGeom.result?.value;
      if (!geom || geom.right <= geom.left || geom.bottom <= geom.top) {
        await this.releaseRemoteObject(client, session.sessionId, owningFrameObjectId);
        return {
          ok: false,
          code: "TARGET_NOT_FOUND",
          error: "Owning same-origin iframe is hidden.",
        };
      }

      const childCtx = await this.ensureInjectedWorld(client, session, childFrameId, frameSeq);
      const childPt = await this.evalElementCenterInContext(
        client,
        session.sessionId,
        childCtx,
        ref,
      );
      if (!childPt.ok) {
        await this.releaseRemoteObject(client, session.sessionId, owningFrameObjectId);
        return childPt;
      }

      const absX = geom.contentLeft + childPt.x;
      const absY = geom.contentTop + childPt.y;

      const parentHit = await client.send<{
        readonly result?: { readonly value?: { readonly ok: boolean; readonly error?: string } };
      }>(
        "Runtime.callFunctionOn",
        {
          objectId: owningFrameObjectId,
          arguments: [{ value: absX }, { value: absY }],
          functionDeclaration: `function(ax, ay) {
            const r = this.getBoundingClientRect();
            if (ax < 0 || ay < 0 || ax > window.innerWidth || ay > window.innerHeight) {
              return { ok: false, error: "Same-origin iframe target is outside the visible viewport." };
            }
            if (ax < r.left || ax > r.right || ay < r.top || ay > r.bottom) {
              return { ok: false, error: "Same-origin iframe target is clipped outside its frame." };
            }
            const hit = document.elementFromPoint(ax, ay);
            if (hit !== this) {
              return {
                ok: false,
                error: "Same-origin iframe target is occluded by another element (" + (hit ? hit.tagName.toLowerCase() : "none") + "); refusing to click.",
              };
            }
            return { ok: true };
          }`,
          returnByValue: true,
        },
        session.sessionId,
      );
      if (!parentHit.result?.value?.ok) {
        await this.releaseRemoteObject(client, session.sessionId, owningFrameObjectId);
        return {
          ok: false,
          code: "TARGET_OCCLUDED",
          error:
            parentHit.result?.value?.error ??
            "Same-origin iframe target is occluded in the parent document.",
        };
      }

      return { ok: true, x: absX, y: absY, targetContextId: childCtx, owningFrameObjectId };
    }

    if (mainFrameId.length === 0) {
      return { ok: false, code: "TARGET_NOT_FOUND", error: "Main frame is unavailable." };
    }
    const pt = await this.evalElementCenterInContext(client, session.sessionId, mainCtx, ref);
    if (!pt.ok) return pt;
    return { ok: true, x: pt.x, y: pt.y, targetContextId: mainCtx };
  }

  private async evalElementCenterInContext(
    client: CdpClient,
    sessionId: string,
    contextId: number,
    ref: string,
  ): Promise<
    | { readonly ok: true; readonly x: number; readonly y: number }
    | {
        readonly ok: false;
        readonly code: "TARGET_NOT_FOUND" | "TARGET_OCCLUDED";
        readonly error: string;
      }
  > {
    const res = await client.send<{
      readonly result?: {
        readonly value?: {
          readonly ok: boolean;
          readonly x?: number;
          readonly y?: number;
          readonly code?: "TARGET_NOT_FOUND" | "TARGET_OCCLUDED";
          readonly error?: string;
        };
      };
    }>(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const injected = globalThis.${INJECTED_HANDLE};
          if (!injected) return { ok: false, code: "TARGET_NOT_FOUND", error: "Element engine is not loaded; take a snapshot first." };
          const refLabel = ${JSON.stringify(ref)};
          const parsed = injected.parseSelector("aria-ref=" + refLabel);
          const matches = injected.querySelectorAll(parsed, document);
          if (matches.length === 0) return { ok: false, code: "TARGET_NOT_FOUND", error: "Ref " + refLabel + " no longer matches; take a fresh snapshot." };
          const el = matches[0];
          el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return { ok: false, code: "TARGET_NOT_FOUND", error: "Target element is hidden." };
          const embeddedTags = new Set(["IFRAME", "FRAME", "OBJECT", "EMBED"]);
          const containsComposed = (ancestor, descendant) => {
            let node = descendant;
            while (node) {
              if (node === ancestor) return true;
              node = node.parentNode || (node.host ? node.host : null);
            }
            return false;
          };
          const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
          const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
          let lastNonHit = null;
          let hitEmbedded = false;

          const tryPoint = (px, py) => {
            if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
            if (px < 0 || py < 0 || px >= vw || py >= vh) return null;
            const hit = document.elementFromPoint(px, py);
            if (!hit) return null;
            if (embeddedTags.has(hit.tagName)) {
              hitEmbedded = true;
              return null;
            }
            // Require the hit element to be el, inside el, or a label bound to el.
            // Never accept an ancestor of el (for example the container div around an L-shaped
            // multi-line anchor link like Google Search results, where the outer bbox center falls
            // in blank space outside the link itself).
            if (containsComposed(el, hit) || (hit.tagName === "LABEL" && hit.control === el)) {
              return { ok: true, x: px, y: py };
            }
            lastNonHit = hit;
            return null;
          };

          // 1. Standard center of bounding box.
          let resolved = tryPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          if (resolved) return resolved;

          // 2. Individual inline/fragment client rects (largest visible rects first).
          const clientRects = Array.from(el.getClientRects ? el.getClientRects() : [])
            .filter((r) => r.width > 1 && r.height > 1)
            .sort((a, b) => b.width * b.height - a.width * a.height);
          for (const cr of clientRects) {
            resolved = tryPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
            if (resolved) return resolved;
          }

          // 3. Visible descendant content (e.g. heading inside a multi-row anchor link).
          const descendants = el.querySelectorAll
            ? Array.from(el.querySelectorAll("h1, h2, h3, h4, h5, h6, a, button, span, p, img, svg, div"))
            : [];
          for (const child of descendants) {
            const cr = child.getBoundingClientRect();
            if (cr.width <= 1 || cr.height <= 1) continue;
            resolved = tryPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
            if (resolved) return resolved;
          }

          // 4. Fallback inset grid inside the bounding box.
          for (const fx of [0.25, 0.75, 0.15, 0.85]) {
            for (const fy of [0.75, 0.25, 0.5]) {
              resolved = tryPoint(rect.left + rect.width * fx, rect.top + rect.height * fy);
              if (resolved) return resolved;
            }
          }

          if (hitEmbedded) {
            return { ok: false, code: "TARGET_OCCLUDED", error: "Target element is covered by an embedded frame; refusing to click." };
          }
          if (lastNonHit) {
            return {
              ok: false,
              code: "TARGET_OCCLUDED",
              error: "Target element is occluded by another element (" + lastNonHit.tagName.toLowerCase() + "); refusing to click.",
            };
          }
          return { ok: false, code: "TARGET_OCCLUDED", error: "Target element is outside the visible viewport or not clickable." };
        })()`,
        contextId,
        returnByValue: true,
      },
      sessionId,
    );

    const val = res.result?.value;
    if (!val || !val.ok || val.x === undefined || val.y === undefined) {
      return {
        ok: false,
        code: val?.code ?? "TARGET_NOT_FOUND",
        error: val?.error ?? "Could not locate ref in the document.",
      };
    }
    return { ok: true, x: val.x, y: val.y };
  }

  private async ensureDocumentFocus(
    client: CdpClient,
    sessionId: string,
    mainContextId: number,
    targetContextId: number,
    expectedRef?: string,
    owningFrameObjectId?: string,
  ): Promise<
    | { readonly ok: true }
    | {
        readonly ok: false;
        readonly code: "FOCUS_IN_EMBEDDED_FRAME" | "TARGET_NOT_FOCUSED";
        readonly error: string;
      }
  > {
    if (owningFrameObjectId !== undefined) {
      // For a same-origin child frame ref (`fNeM`), verify main document focus is on that EXACT approved iframe.
      const parentCheck = await client.send<{
        readonly result?: { readonly value?: boolean };
      }>(
        "Runtime.callFunctionOn",
        {
          objectId: owningFrameObjectId,
          functionDeclaration: `function() { return document.activeElement === this; }`,
          returnByValue: true,
        },
        sessionId,
      );
      if (parentCheck.result?.value !== true) {
        return {
          ok: false,
          code: "FOCUS_IN_EMBEDDED_FRAME",
          error:
            "Keyboard focus is not inside the approved same-origin iframe; refusing to send keyboard input.",
        };
      }
    }

    const res = await client.send<{
      readonly result?: {
        readonly value?: {
          readonly ok: boolean;
          readonly code?: "FOCUS_IN_EMBEDDED_FRAME" | "TARGET_NOT_FOCUSED";
          readonly error?: string;
        };
      };
    }>(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const embeddedTags = new Set(["IFRAME", "FRAME", "OBJECT", "EMBED"]);
          const isEmbedded = (node) => Boolean(node && embeddedTags.has(node.tagName));
          if (isEmbedded(document.activeElement)) {
            return { ok: false, code: "FOCUS_IN_EMBEDDED_FRAME", error: "Keyboard focus is inside an embedded frame; refusing to send keyboard input." };
          }
          const expectedRef = ${JSON.stringify(expectedRef ?? null)};
          if (expectedRef !== null) {
            const injected = globalThis.${INJECTED_HANDLE};
            if (!injected) return { ok: false, code: "TARGET_NOT_FOCUSED", error: "Element engine is not loaded; take a snapshot first." };
            const parsed = injected.parseSelector("aria-ref=" + expectedRef);
            const el = injected.querySelectorAll(parsed, document)[0];
            if (!el) return { ok: false, code: "TARGET_NOT_FOCUSED", error: "Target element disappeared before typing." };
            const containsComposed = (ancestor, descendant) => {
              let node = descendant;
              while (node) {
                if (node === ancestor) return true;
                node = node.parentNode || (node.host ? node.host : null);
              }
              return false;
            };
            const isOnTarget = (active) =>
              Boolean(
                active &&
                active !== document.body &&
                active !== document.documentElement &&
                (containsComposed(el, active) || containsComposed(active, el))
              );
            if (!isOnTarget(document.activeElement) && typeof el.focus === "function") {
              el.focus();
            }
            if (isEmbedded(document.activeElement)) {
              return { ok: false, code: "FOCUS_IN_EMBEDDED_FRAME", error: "Keyboard focus moved into an embedded frame; refusing to send keyboard input." };
            }
            if (!isOnTarget(document.activeElement)) {
              return { ok: false, code: "TARGET_NOT_FOCUSED", error: "Keyboard focus did not stay on target element " + expectedRef + "; refusing to clear or type into a different control." };
            }
          }
          return { ok: true };
        })()`,
        contextId: owningFrameObjectId !== undefined ? targetContextId : mainContextId,
        returnByValue: true,
      },
      sessionId,
    );
    const val = res.result?.value;
    return val?.ok
      ? { ok: true }
      : {
          ok: false,
          code: val?.code ?? "FOCUS_IN_EMBEDDED_FRAME",
          error: val?.error ?? "Could not verify document focus.",
        };
  }

  private async paintInTabBorder(
    client: CdpClient,
    sessionId: string,
    contextId: number,
    agentLabel: string,
    deadline?: number,
  ): Promise<void> {
    try {
      await client.send(
        "Runtime.evaluate",
        { expression: buildInTabBorderScript(agentLabel), contextId, returnByValue: true },
        sessionId,
        cleanupTimeLeft(deadline, 2_000),
      );
    } catch {
      // Best-effort visual indicator only.
    }
  }

  private async repaintInTabIndicator(
    session: AttachedTabSession,
    agentLabel: string,
  ): Promise<void> {
    if (session.detached || session.highlightsSuppressed || session.mainFrameId.length === 0) {
      return;
    }
    const grant = this.registry.getGrant(session.grantId);
    if (grant === undefined || grant.status !== "active") return;
    const client = this.clientsByBrowser.get(session.browserId);
    if (!client || !client.isOpen()) return;
    try {
      const ctx =
        session.lastMainIsolatedContextId ??
        (await this.ensureInjectedWorld(client, session, session.mainFrameId, 0));
      if (
        session.detached ||
        session.highlightsSuppressed ||
        this.registry.getGrant(session.grantId)?.status !== "active"
      ) {
        return;
      }
      await this.paintInTabBorder(client, session.sessionId, ctx, agentLabel);
    } catch {
      // Best-effort visual indicator only.
    }
  }

  private async clearInTabOverlays(
    session: AttachedTabSession,
    options?: {
      readonly keepTabTitle?: boolean | undefined;
      readonly deadline?: number | undefined;
    },
  ): Promise<void> {
    if (session.detached || session.lastMainIsolatedContextId === null) return;
    const client = this.clientsByBrowser.get(session.browserId);
    if (!client || !client.isOpen()) return;
    try {
      await client.send(
        "Runtime.evaluate",
        {
          expression: options?.keepTabTitle
            ? REMOVE_IN_TAB_VIEWPORT_OVERLAY_SCRIPT
            : REMOVE_IN_TAB_POINTER_SCRIPT,
          contextId: session.lastMainIsolatedContextId,
          returnByValue: true,
        },
        session.sessionId,
        cleanupTimeLeft(options?.deadline, 1_500),
      );
    } catch {
      // Best-effort isolated-world cleanup only.
    }
  }

  private async paintInTabPointer(
    client: CdpClient,
    sessionId: string,
    contextId: number,
    x: number,
    y: number,
    agentLabel: string,
  ): Promise<number> {
    try {
      const res = await client.send<{
        readonly result?: { readonly value?: { readonly duration?: number } };
      }>(
        "Runtime.evaluate",
        { expression: buildInTabPointerScript(x, y, agentLabel), contextId, returnByValue: true },
        sessionId,
        2_000,
      );
      const dur = res.result?.value?.duration;
      return typeof dur === "number" && Number.isFinite(dur) ? Math.max(0, Math.min(240, dur)) : 0;
    } catch {
      // Best-effort visual indicator only.
      return 0;
    }
  }

  private async connectBrowser(
    entry: Extract<ChromeDiscoveryEntry, { readonly status: "ready" }>,
    signal?: AbortSignal,
  ): Promise<CdpClient> {
    this.cancelBrowserIdleClose(entry.id);
    const existing = this.clientsByBrowser.get(entry.id);
    const existingMeta = this.clientMetaByBrowser.get(entry.id);
    if (existing) {
      if (existing.isOpen() && existingMeta?.wsUrl === entry.wsUrl) {
        return existing;
      }
      // Chrome restarted with a new DevToolsActivePort endpoint or closed: drop stale socket first.
      this.clientsByBrowser.delete(entry.id);
      this.clientMetaByBrowser.delete(entry.id);
      existing.close("CHROME_ENDPOINT_CHANGED");
      this.syncTransportState();
    }

    if (signal?.aborted) {
      throw new CdpError("CONNECT_CANCELLED", "Chrome connection was cancelled.");
    }

    // Deduplicate concurrent handshakes per browser so overlapping pickers never
    // trigger two Chrome prompts or overwrite each other in `clientsByBrowser`.
    let pending = this.pendingBrowserConnects.get(entry.id);
    if (pending && pending.wsUrl !== entry.wsUrl) {
      this.pendingBrowserConnects.delete(entry.id);
      pending.controller.abort();
      pending = undefined;
      this.syncTransportState();
    }

    if (!pending) {
      const controller = new AbortController();
      const connectEpoch = this.lifecycleEpoch;
      let createdRef: PendingBrowserConnect | undefined;
      const promise = (async () => {
        let client: CdpClient;
        try {
          client = await CdpClient.connect(entry.wsUrl, {
            browserLabel: entry.label,
            connectTimeoutMs: this.connectTimeoutMs,
            signal: controller.signal,
          });
        } finally {
          if (
            createdRef !== undefined &&
            this.pendingBrowserConnects.get(entry.id) === createdRef
          ) {
            this.pendingBrowserConnects.delete(entry.id);
            this.syncTransportState();
          }
        }
        if (controller.signal.aborted || this.lifecycleEpoch !== connectEpoch) {
          client.close("CONNECT_CANCELLED");
          throw new CdpError("CONNECT_CANCELLED", "Chrome connection was cancelled.");
        }
        this.clientsByBrowser.set(entry.id, client);
        this.clientMetaByBrowser.set(entry.id, {
          client,
          label: entry.label,
          wsUrl: entry.wsUrl,
          hasCompletedTask: false,
        });
        this.syncTransportState();

        client.onEvent((event) => this.handleCdpEvent(entry.id, event));
        client.onClose(() => {
          if (this.clientsByBrowser.get(entry.id) === client) {
            this.clientsByBrowser.delete(entry.id);
            this.clientMetaByBrowser.delete(entry.id);
            this.cancelBrowserIdleClose(entry.id);
            this.syncTransportState();
          }
          // Scope disconnect cleanup strictly to sessions owned by THIS client instance.
          for (const session of Array.from(this.sessionsByGrantId.values())) {
            if (session.client === client && !session.detached) {
              session.detached = true;
              this.grantIdBySessionId.delete(session.sessionId);
              if (this.grantIdByTargetId.get(session.targetId) === session.grantId) {
                this.grantIdByTargetId.delete(session.targetId);
              }
              this.sessionsByGrantId.delete(session.grantId);
              this.registry.revokeGrant(session.grantId, "CHROME_DISCONNECTED");
              this.notifyNavigationWaiters(session.grantId);
            }
          }
        });
        return client;
      })();
      const created: PendingBrowserConnect = {
        wsUrl: entry.wsUrl,
        controller,
        waiters: 0,
        promise,
      };
      createdRef = created;
      this.pendingBrowserConnects.set(entry.id, created);
      this.syncTransportState();
      pending = created;
    }

    const activePending = pending;
    activePending.waiters += 1;

    return new Promise<CdpClient>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        signal?.removeEventListener("abort", onCallerAbort);
        activePending.waiters = Math.max(0, activePending.waiters - 1);
      };
      const onCallerAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (activePending.waiters === 0) {
          if (this.pendingBrowserConnects.get(entry.id) === activePending) {
            this.pendingBrowserConnects.delete(entry.id);
            this.syncTransportState();
          }
          activePending.controller.abort();
        }
        reject(new CdpError("CONNECT_CANCELLED", "Chrome connection was cancelled."));
      };
      signal?.addEventListener("abort", onCallerAbort, { once: true });

      activePending.promise.then(
        (client) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(client);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      );
    });
  }

  private handleCdpEvent(browserId: ChromeBrowserId, event: CdpEventMessage): void {
    // Browser-level detachment or target destruction events have no sessionId.
    if (event.sessionId === undefined) {
      if (event.method === "Target.detachedFromTarget") {
        const sid = typeof event.params.sessionId === "string" ? event.params.sessionId : undefined;
        const grantId = sid ? this.grantIdBySessionId.get(sid) : undefined;
        if (grantId) {
          this.registry.revokeGrant(grantId, "CHROME_DETACHED");
          void this.detachGrantSession(grantId);
          this.notifyNavigationWaiters(grantId);
        }
      } else if (event.method === "Target.targetDestroyed") {
        const tid = typeof event.params.targetId === "string" ? event.params.targetId : undefined;
        const grantId = tid ? this.grantIdByTargetId.get(tid) : undefined;
        if (grantId) {
          this.registry.revokeGrant(grantId, "TAB_CLOSED");
          void this.detachGrantSession(grantId);
          this.notifyNavigationWaiters(grantId);
        }
      }
      return;
    }

    // Ignore events from any sessionId other than an explicitly attached approved tab session
    // (this automatically drops all events from flattened auto-attached child OOPIF targets!).
    const grantId = this.grantIdBySessionId.get(event.sessionId);
    if (grantId === undefined) return;
    const session = this.sessionsByGrantId.get(grantId);
    if (session === undefined || session.detached || session.browserId !== browserId) return;

    const grant = this.registry.getGrant(grantId);
    if (grant === undefined || grant.status === "revoked") return;

    const params = event.params;

    if (event.method === "Runtime.executionContextCreated") {
      const ctx = params.context as
        | {
            readonly id?: number;
            readonly name?: string;
            readonly origin?: string;
            readonly auxData?: { readonly frameId?: string };
          }
        | undefined;
      if (typeof ctx?.id === "number") {
        const frameId = ctx.auxData?.frameId;
        if (frameId !== undefined) {
          session.contextFrameById.set(ctx.id, frameId);
        }
        const isApprovedOrigin = ctx.origin?.toLowerCase() === session.approvedOrigin;
        const frameAllowed = frameId === undefined || !session.disapprovedFrameIds.has(frameId);
        if (isApprovedOrigin && frameAllowed && ctx.name !== INJECTED_WORLD_NAME) {
          session.approvedContextIds.add(ctx.id);
        }
      }
      return;
    }

    if (event.method === "Runtime.executionContextDestroyed") {
      if (typeof params.executionContextId === "number") {
        session.approvedContextIds.delete(params.executionContextId);
        session.contextFrameById.delete(params.executionContextId);
        if (session.lastMainIsolatedContextId === params.executionContextId) {
          session.lastMainIsolatedContextId = null;
        }
      }
      return;
    }

    if (event.method === "Runtime.executionContextsCleared") {
      session.approvedContextIds.clear();
      session.contextFrameById.clear();
      session.lastMainIsolatedContextId = null;
      return;
    }

    if (event.method === "Runtime.consoleAPICalled" && params.type === "error") {
      const ctxId = params.executionContextId;
      if (typeof ctxId !== "number" || !session.approvedContextIds.has(ctxId)) return;
      const args = Array.isArray(params.args) ? params.args : [];
      const text = args
        .map((a) => {
          const rec = a as { value?: unknown; description?: string };
          return rec.value !== undefined ? String(rec.value) : (rec.description ?? "");
        })
        .join(" ")
        .slice(0, 300);
      session.consoleErrors.push(text);
      if (session.consoleErrors.length > MAX_CONSOLE_ERRORS) session.consoleErrors.shift();
      return;
    }

    if (event.method === "Network.requestWillBeSent") {
      const reqId = params.requestId;
      const frameId = params.frameId;
      const req = params.request as { readonly url?: string } | undefined;
      if (
        typeof reqId === "string" &&
        typeof frameId === "string" &&
        session.approvedFrameIds.has(frameId) &&
        typeof req?.url === "string"
      ) {
        if (session.requestUrlsById.size >= MAX_TRACKED_REQUESTS) {
          const oldest = session.requestUrlsById.keys().next().value;
          if (oldest !== undefined) session.requestUrlsById.delete(oldest);
        }
        session.requestUrlsById.set(reqId, sanitizeFailedRequestUrl(req.url));
      }
      return;
    }

    if (event.method === "Network.loadingFailed") {
      const reqId = params.requestId;
      if (typeof reqId === "string") {
        const sanitized = session.requestUrlsById.get(reqId);
        session.requestUrlsById.delete(reqId);
        if (sanitized !== undefined) {
          session.failedRequests.push({
            url: sanitized,
            detail: String(params.errorText ?? "loadingFailed"),
          });
          if (session.failedRequests.length > MAX_FAILED_REQUESTS) session.failedRequests.shift();
        }
      }
      return;
    }

    if (event.method === "Network.responseReceived") {
      const reqId = params.requestId;
      const frameId = params.frameId;
      if (typeof reqId === "string") session.requestUrlsById.delete(reqId);
      if (typeof frameId !== "string" || !session.approvedFrameIds.has(frameId)) return;
      const response = params.response as
        | { readonly url?: string; readonly status?: number }
        | undefined;
      if (response && typeof response.status === "number" && response.status >= 400) {
        session.failedRequests.push({
          url: sanitizeFailedRequestUrl(response.url ?? ""),
          detail: `HTTP ${response.status}`,
        });
        if (session.failedRequests.length > MAX_FAILED_REQUESTS) session.failedRequests.shift();
      }
      return;
    }

    if (event.method === "Target.attachedToTarget") {
      const info = params.targetInfo as
        | { readonly targetId?: string; readonly type?: string; readonly url?: string }
        | undefined;
      const key = typeof params.sessionId === "string" ? params.sessionId : info?.targetId;
      if (info?.type === "iframe" && key !== undefined) {
        session.oopifTargets.set(key, {
          targetId: info.targetId ?? key,
          origin: originOfHttpUrl(info.url ?? "") ?? "opaque",
        });
      }
      return;
    }

    if (event.method === "Target.detachedFromTarget") {
      if (typeof params.sessionId === "string") session.oopifTargets.delete(params.sessionId);
      if (typeof params.targetId === "string") session.oopifTargets.delete(params.targetId);
      return;
    }

    if (event.method === "Page.frameNavigated") {
      const frame = params.frame as CdpFrame | undefined;
      if (!frame) return;
      if (!frame.parentId && typeof frame.url === "string") {
        if (
          session.awaitingInitialNavigation === true &&
          (frame.url === "" || frame.url === "about:blank")
        ) {
          session.mainFrameId = frame.id;
          return;
        }
        session.consoleErrors.length = 0;
        session.failedRequests.length = 0;
        session.oopifTargets.clear();
        session.approvedFrameIds.clear();
        session.disapprovedFrameIds.clear();
        session.approvedContextIds.clear();
        session.contextFrameById.clear();
        session.requestUrlsById.clear();
        session.frameSeqToFrameId.clear();
        session.lastMainIsolatedContextId = null;

        if (!isApprovedFrame(frame, session.approvedOrigin, this.excludedOrigins)) {
          if (!this.tryPromoteInitialWwwAlias(grantId, session, frame)) {
            const isErrorPage = frame.url.startsWith("chrome-error://");
            const redirect = isErrorPage
              ? null
              : this.buildOriginRedirect(session, frame.url, frame.securityOrigin);
            if (redirect !== null && !this.registry.hasInFlightMutation(grantId)) {
              this.recordOriginRedirect(grantId, redirect);
            }
            this.registry.revokeGrant(
              grantId,
              isErrorPage ? "NAVIGATE_FAILED" : "ORIGIN_CHANGED",
              redirect ?? undefined,
            );
            void this.detachGrantSession(grantId);
            this.notifyNavigationWaiters(grantId);
            return;
          }
        }
        session.allowInitialWwwAlias = false;
        session.mainFrameId = frame.id;
        session.approvedFrameIds.add(frame.id);
        session.currentSanitizedUrl = sanitizeFailedRequestUrl(frame.url);
        session.documentGeneration += 1;
      } else if (frame.parentId) {
        if (isApprovedFrame(frame, session.approvedOrigin, this.excludedOrigins)) {
          session.disapprovedFrameIds.delete(frame.id);
          session.approvedFrameIds.add(frame.id);
        } else {
          session.approvedFrameIds.delete(frame.id);
          session.disapprovedFrameIds.add(frame.id);
          for (const [ctxId, ctxFrameId] of session.contextFrameById) {
            if (ctxFrameId === frame.id) {
              session.approvedContextIds.delete(ctxId);
            }
          }
        }
      }
      return;
    }

    if (event.method === "Page.frameDetached" && typeof params.frameId === "string") {
      session.approvedFrameIds.delete(params.frameId);
      session.disapprovedFrameIds.delete(params.frameId);
      for (const [ctxId, ctxFrameId] of session.contextFrameById) {
        if (ctxFrameId === params.frameId) {
          session.approvedContextIds.delete(ctxId);
          session.contextFrameById.delete(ctxId);
        }
      }
      return;
    }

    if (event.method === "Page.navigatedWithinDocument" && typeof params.url === "string") {
      // Ignore same-document hash/history updates from child frames so an iframe hash
      // change never overwrites the top-level URL or revokes an approved tab grant.
      if (typeof params.frameId === "string" && params.frameId !== session.mainFrameId) {
        return;
      }
      if (
        originOfHttpUrl(params.url) !== session.approvedOrigin ||
        isExcludedThreadlinesOrigin(params.url, this.excludedOrigins)
      ) {
        const redirect = this.buildOriginRedirect(session, params.url);
        if (redirect !== null && !this.registry.hasInFlightMutation(grantId)) {
          this.recordOriginRedirect(grantId, redirect);
        }
        this.registry.revokeGrant(grantId, "ORIGIN_CHANGED", redirect ?? undefined);
        void this.detachGrantSession(grantId);
        return;
      }
      session.currentSanitizedUrl = sanitizeFailedRequestUrl(params.url);
      session.documentGeneration += 1;
      return;
    }

    if (event.method === "Page.domContentEventFired" || event.method === "Page.loadEventFired") {
      session.allowInitialWwwAlias = false;
      this.notifyNavigationWaiters(grantId);
      if (!session.detached && !session.highlightsSuppressed && grant.status === "active") {
        void this.repaintInTabIndicator(session, grant.agentLabel);
      }
      return;
    }

    if (event.method === "Page.windowOpen" && typeof params.url === "string") {
      const popupOrigin = sanitizePopupOrigin(params.url);
      session.pausedReason = "SSO_POPUP_OPENED";
      session.pausedPopupOrigin = popupOrigin;
      this.registry.setPaused(grantId, true);
      this.notifyNavigationWaiters(grantId);
      void this.overlay.refreshGrantOnPill(
        grant,
        `Paused for sign-in (${popupOrigin})`,
        "Background tab",
      );
    }
  }

  private buildOriginRedirect(
    session: AttachedTabSession,
    rawUrl: string,
    securityOrigin?: string | undefined,
  ): ChromeOriginRedirectInfo | null {
    const toOrigin = originOfHttpUrl(rawUrl);
    if (toOrigin === null || toOrigin === session.approvedOrigin) {
      return null;
    }
    if (securityOrigin !== undefined && securityOrigin.toLowerCase() !== toOrigin) {
      return null;
    }
    if (isExcludedThreadlinesOrigin(rawUrl, this.excludedOrigins)) {
      return null;
    }
    const toDisplayUrl = sanitizeFailedRequestUrl(rawUrl);
    if (toDisplayUrl === "restricted" || toDisplayUrl === "about:blank") {
      return null;
    }
    return {
      browserId: session.browserId,
      browserLabel: session.browserLabel,
      targetId: session.targetId,
      fromOrigin: session.approvedOrigin,
      toOrigin,
      toDisplayUrl,
    };
  }

  private recordOriginRedirect(grantId: string, redirect: ChromeOriginRedirectInfo): void {
    this.lastOriginRedirectByGrantId.set(grantId, {
      redirect,
      recordedAtMs: Date.now(),
    });
    if (this.lastOriginRedirectByGrantId.size > MAX_ORIGIN_REDIRECT_BREADCRUMBS) {
      const oldest = this.lastOriginRedirectByGrantId.keys().next().value;
      if (oldest !== undefined) {
        this.lastOriginRedirectByGrantId.delete(oldest);
      }
    }
  }

  private consumeOriginRedirect(grantId: string): ChromeOriginRedirectInfo | null {
    const entry = this.lastOriginRedirectByGrantId.get(grantId);
    if (entry === undefined) return null;
    this.lastOriginRedirectByGrantId.delete(grantId);
    if (Date.now() - entry.recordedAtMs > ORIGIN_REDIRECT_BREADCRUMB_TTL_MS) {
      return null;
    }
    if (isExcludedThreadlinesOrigin(entry.redirect.toOrigin, this.excludedOrigins)) {
      return null;
    }
    return entry.redirect;
  }

  private async finalizeOpOutcome<T>(
    grantId: string,
    outcome: ComputerOpOutcome<T>,
    occurredBeforeOp: boolean,
  ): Promise<ComputerOpOutcome<T>> {
    if (outcome.ok) return outcome;
    const grant = this.registry.getGrant(grantId);
    if (grant?.status === "revoked" && this.sessionsByGrantId.has(grantId)) {
      await this.detachGrantSession(grantId);
    }
    if (outcome.error.code === "ORIGIN_CHANGED" && outcome.error.redirect !== undefined) {
      if (!occurredBeforeOp || outcome.error.redirect.occurredBeforeOp === true) {
        return outcome;
      }
      return {
        ok: false,
        error: {
          ...outcome.error,
          redirect: { ...outcome.error.redirect, occurredBeforeOp: true },
        },
      };
    }
    if (
      !this.registry.getFeatureFlags().enableChromeControl ||
      grant?.revokedReason !== "ORIGIN_CHANGED"
    ) {
      return outcome;
    }
    if (
      outcome.error.code !== "GRANT_REVOKED" &&
      outcome.error.code !== "ORIGIN_CHANGED" &&
      outcome.error.code !== "CDP_COMMAND_ERROR" &&
      outcome.error.code !== "CDP_DISCONNECTED" &&
      outcome.error.code !== "TAB_DISCONNECTED"
    ) {
      return outcome;
    }
    const redirect = this.consumeOriginRedirect(grantId);
    if (redirect === null) {
      return outcome;
    }
    return {
      ok: false,
      error: {
        code: "ORIGIN_CHANGED",
        message: "The Chrome tab navigated to a different origin, so Threadlines released control.",
        retryable: false,
        redirect: occurredBeforeOp ? { ...redirect, occurredBeforeOp: true } : redirect,
      },
    };
  }

  private tryPromoteInitialWwwAlias(
    grantId: string,
    session: AttachedTabSession,
    frame: CdpFrame,
  ): boolean {
    if (session.allowInitialWwwAlias !== true) return false;
    const aliasOrigin = resolveSameSiteHttpsWwwAlias(
      session.approvedOrigin,
      frame.url,
      this.excludedOrigins,
    );
    if (aliasOrigin === null) return false;
    if (frame.securityOrigin?.toLowerCase() !== aliasOrigin) return false;
    session.approvedOrigin = aliasOrigin;
    session.allowInitialWwwAlias = false;
    const host = new URL(aliasOrigin).host;
    const shortBrowser = session.browserId === "chrome" ? "Chrome" : session.browserLabel;
    this.registry.updateChromeGrantOrigin(grantId, aliasOrigin, `${shortBrowser} (${host})`);
    return true;
  }

  private createNavigationWaiter(
    grantId: string,
    signal?: AbortSignal,
  ): { readonly wait: (timeoutMs: number) => Promise<void>; readonly dispose: () => void } {
    let fired = false;
    let resolveWait: (() => void) | null = null;
    const trigger = () => {
      fired = true;
      if (resolveWait !== null) {
        const fn = resolveWait;
        resolveWait = null;
        fn();
      }
    };
    let set = this.navigationWaiters.get(grantId);
    if (set === undefined) {
      set = new Set();
      this.navigationWaiters.set(grantId, set);
    }
    set.add(trigger);
    signal?.addEventListener("abort", trigger, { once: true });

    const dispose = () => {
      signal?.removeEventListener("abort", trigger);
      const cur = this.navigationWaiters.get(grantId);
      if (cur !== undefined) {
        cur.delete(trigger);
        if (cur.size === 0) {
          this.navigationWaiters.delete(grantId);
        }
      }
      trigger();
    };

    const wait = (timeoutMs: number): Promise<void> => {
      if (fired || signal?.aborted) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          resolveWait = null;
          resolve();
        }, timeoutMs);
        timer.unref?.();
        resolveWait = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    };

    return { wait, dispose };
  }

  private notifyNavigationWaiters(grantId: string): void {
    const waiters = this.navigationWaiters.get(grantId);
    if (waiters === undefined) return;
    for (const fn of Array.from(waiters)) {
      fn();
    }
  }

  private async readCleanTargetTitle(client: CdpClient, targetId: string): Promise<string | null> {
    try {
      const info = await client.send<{ readonly targetInfo?: { readonly title?: string } }>(
        "Target.getTargetInfo",
        { targetId },
        undefined,
        2_000,
      );
      const raw = info.targetInfo?.title?.trim();
      if (!raw) return null;
      const cleaned = raw.startsWith(TAB_TITLE_INDICATOR_PREFIX)
        ? raw.slice(TAB_TITLE_INDICATOR_PREFIX.length).trim()
        : raw;
      return cleaned.length > 0 ? cleaned : null;
    } catch {
      return null;
    }
  }

  private detachGrantSession(grantId: string): Promise<void> {
    const session = this.sessionsByGrantId.get(grantId);
    if (session === undefined) return Promise.resolve();
    if (session.detachPromise !== undefined) return session.detachPromise;
    session.detached = true;
    session.detaching = true;
    this.notifyNavigationWaiters(grantId);
    this.grantIdBySessionId.delete(session.sessionId);
    if (this.grantIdByTargetId.get(session.targetId) === grantId) {
      this.grantIdByTargetId.delete(session.targetId);
    }

    const skipSessionCleanup = this.registry.getGrant(grantId)?.revokedReason === "ORIGIN_CHANGED";
    const promise = (async () => {
      const client = session.client;
      let detachConfirmed = false;
      try {
        if (client.isOpen()) {
          if (!skipSessionCleanup && session.lastMainIsolatedContextId !== null) {
            try {
              await client.send(
                "Runtime.evaluate",
                {
                  expression: REMOVE_IN_TAB_POINTER_SCRIPT,
                  contextId: session.lastMainIsolatedContextId,
                  returnByValue: true,
                },
                session.sessionId,
                1_500,
              );
            } catch {
              // Best-effort isolated-world pointer cleanup only.
            }
          }
          if (!skipSessionCleanup) {
            try {
              await client.send(
                "Emulation.setFocusEmulationEnabled",
                { enabled: false },
                session.sessionId,
                1_500,
              );
            } catch {
              // Best-effort focus emulation cleanup only.
            }
          }
          try {
            // Detach ONLY: never close the user's tab or discard unsaved forms.
            await client.send(
              "Target.detachFromTarget",
              { sessionId: session.sessionId },
              undefined,
              2_000,
            );
            detachConfirmed = true;
          } catch (err) {
            detachConfirmed = isAlreadyDetachedCdpError(err);
          }
        }
      } finally {
        this.sessionsByGrantId.delete(grantId);
      }

      if (!detachConfirmed) {
        // Never keep a browser WebSocket warm if Chrome did not confirm tab detach.
        if (this.clientsByBrowser.get(session.browserId) === client) {
          this.clientsByBrowser.delete(session.browserId);
          this.clientMetaByBrowser.delete(session.browserId);
          this.cancelBrowserIdleClose(session.browserId);
        }
        client.close("DETACH_UNCONFIRMED");
        this.syncTransportState();
        return;
      }

      // Confirmed clean detach: keep the browser-level socket warm on a sliding 15m TTL
      // (with zero attached tab targets or enabled DevTools domains) so Chrome 144+ does
      // not show "Allow remote debugging?" again for the user's next task.
      if (
        this.clientsByBrowser.get(session.browserId) === client &&
        client.isOpen() &&
        !this.hasActiveGrantForBrowser(session.browserId)
      ) {
        this.scheduleBrowserIdleClose(session.browserId, this.taskIdleCloseMs);
      }
    })();
    session.detachPromise = promise;
    return promise;
  }

  private hasActiveGrantForBrowser(browserId: ChromeBrowserId): boolean {
    for (const session of this.sessionsByGrantId.values()) {
      if (session.browserId === browserId && (!session.detached || session.detaching)) {
        return true;
      }
    }
    return false;
  }

  private cancelBrowserIdleClose(browserId: ChromeBrowserId): void {
    const timer = this.idleCloseTimers.get(browserId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.idleCloseTimers.delete(browserId);
    }
  }

  private scheduleBrowserIdleClose(browserId: ChromeBrowserId, idleMs: number): void {
    this.cancelBrowserIdleClose(browserId);
    if (idleMs <= 0) {
      this.closeBrowserIfIdle(browserId);
      return;
    }
    const timer = setTimeout(() => {
      this.idleCloseTimers.delete(browserId);
      this.closeBrowserIfIdle(browserId);
    }, idleMs);
    timer.unref?.();
    this.idleCloseTimers.set(browserId, timer);
  }

  private releaseUnusedBrowserSocket(browserId: ChromeBrowserId): void {
    if (this.hasActiveGrantForBrowser(browserId)) return;
    const meta = this.clientMetaByBrowser.get(browserId);
    if (meta?.hasCompletedTask) {
      this.scheduleBrowserIdleClose(browserId, this.taskIdleCloseMs);
      return;
    }
    this.closeBrowserIfIdle(browserId);
  }

  private syncTransportState(): void {
    const active = this.clientsByBrowser.size > 0 || this.pendingBrowserConnects.size > 0;
    this.overlay.setTransportActive(active);
  }

  private closeBrowserIfIdle(browserId: ChromeBrowserId): void {
    this.cancelBrowserIdleClose(browserId);
    if (this.hasActiveGrantForBrowser(browserId)) return;
    const client = this.clientsByBrowser.get(browserId);
    if (client) {
      this.clientsByBrowser.delete(browserId);
      this.clientMetaByBrowser.delete(browserId);
      client.close("NO_ACTIVE_CHROME_GRANTS");
      this.syncTransportState();
    }
  }
}
