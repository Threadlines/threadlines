import { scopeThreadRef } from "@threadlines/client-runtime";
import type {
  DesktopBridge,
  DesktopPreviewDialogEvent,
  EnvironmentId,
  PreviewAutomationDialogEvent,
  PreviewAutomationHostFeature,
  PreviewAutomationHostMessage,
  PreviewAutomationOperation,
  PreviewAutomationRequest,
  PreviewAutomationResponse,
  ScopedThreadRef,
  ThreadId,
} from "@threadlines/contracts";

import { ensureEnvironmentApi } from "../../environmentApi";
import { createAgentClips } from "./agentClips";
import { holdFocusForAgent, withAgentInputTurn } from "./browserFocusGuard";

/**
 * The end of the wire that can actually touch the page.
 *
 * The broker in the server holds the agent's call; this turns it into a call on
 * the desktop bridge and sends the answer back. It lives in the renderer
 * because that is where the `<webview>` is -- the server has no route to a page
 * at all, and the main process has no idea which tab the user is looking at.
 *
 * Kept apart from the React that drives it so the mapping can be tested without
 * an Electron window: every interesting thing here is which bridge call an
 * operation becomes and what happens when it throws.
 */

/**
 * What this build can service.
 *
 * Sent to the broker on connect and checked there before anything is
 * dispatched, so an older client is told it cannot do something rather than
 * being handed a command it would silently drop.
 */
export const PREVIEW_AUTOMATION_HOST_OPERATIONS = [
  "status",
  "tabs",
  "openTab",
  "closeTab",
  "selectTab",
  "snapshot",
  "navigate",
  "click",
  "move",
  "drag",
  "type",
  "press",
  "scroll",
  "evaluate",
  "waitFor",
  "screenshot",
  "resize",
  "setAppearance",
] as const satisfies ReadonlyArray<PreviewAutomationOperation>;

/**
 * Operations advertised to one environment's broker. Newer operations (such as
 * `dialog` and the extended automation set) are included only when both the
 * server capability and the desktop bridge support them, so connecting to an
 * older server never fails schema validation during host registration.
 */
export function supportedPreviewAutomationOperations(input: {
  readonly browserDialogs?: boolean | undefined;
  readonly browserRecording?: boolean | undefined;
  readonly browserExtendedAutomation?: boolean | undefined;
  /** True only when the browser runs on the same computer as the server/workspace. */
  readonly machineLocal?: boolean | undefined;
  readonly bridge?:
    | Partial<
        Pick<
          DesktopBridge,
          | "previewClip"
          | "previewSetDialogResponse"
          | "previewHistoryInfo"
          | "previewHistoryNavigate"
          | "previewSelect"
          | "previewUpload"
          | "previewDiagnostics"
        >
      >
    | undefined;
}): ReadonlyArray<PreviewAutomationOperation> {
  const operations: PreviewAutomationOperation[] = [...PREVIEW_AUTOMATION_HOST_OPERATIONS];
  if (input.browserRecording && input.bridge?.previewClip) {
    operations.push("recordingStart", "recordingStop", "recordingRead");
  }
  if (input.browserDialogs === true && input.bridge?.previewSetDialogResponse !== undefined) {
    operations.push("dialog");
  }
  if (input.browserExtendedAutomation === true) {
    if (
      input.bridge?.previewHistoryInfo !== undefined &&
      input.bridge?.previewHistoryNavigate !== undefined
    ) {
      operations.push("history");
    }
    if (input.bridge?.previewSelect !== undefined) {
      operations.push("select");
    }
    if (input.machineLocal === true && input.bridge?.previewUpload !== undefined) {
      operations.push("upload");
    }
    if (input.bridge?.previewDiagnostics !== undefined) {
      operations.push("console");
      operations.push("network");
    }
  }
  return operations;
}

/** Protocol features this build understands; see the contract for each. */
export const PREVIEW_AUTOMATION_HOST_FEATURES = [
  "cancel",
] as const satisfies ReadonlyArray<PreviewAutomationHostFeature>;

export function supportedPreviewAutomationFeatures(input: {
  readonly loopbackTunnel?: boolean | undefined;
  readonly browserExtendedAutomation?: boolean | undefined;
  readonly browserRemotePreview?: boolean | undefined;
  readonly bridge?:
    | Partial<
        Pick<DesktopBridge, "previewHistoryInfo" | "previewDiagnostics" | "previewImportCookies">
      >
    | undefined;
}): ReadonlyArray<PreviewAutomationHostFeature> {
  const features: PreviewAutomationHostFeature[] = [...PREVIEW_AUTOMATION_HOST_FEATURES];
  if (input.loopbackTunnel === true) {
    features.push("loopbackTunnel");
  }
  if (
    input.browserExtendedAutomation === true &&
    input.bridge?.previewHistoryInfo !== undefined &&
    input.bridge?.previewDiagnostics !== undefined
  ) {
    features.push("extendedAutomation");
  }
  // Advertise remotePreview only when both server and Phase 3 desktop bridge
  // support per-agent dialog clear/isolation so older desktops never collide.
  if (input.browserRemotePreview === true && input.bridge?.previewImportCookies !== undefined) {
    features.push("remotePreview");
  }
  return features;
}

/**
 * The server stopped waiting for this request. Thrown inside the handler to
 * unwind it; never sent anywhere, since nobody is listening for the answer.
 */
class PreviewAutomationCancelled extends Error {
  constructor() {
    super("The browser request was cancelled.");
  }
}

/** Read through a call: the answer changes across awaits, which narrowing misses. */
function isCancelled(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (isCancelled(signal)) {
    throw new PreviewAutomationCancelled();
  }
}

/**
 * Settles when the signal aborts; never, without one. The listener is removed
 * by `dispose`, so a request that finishes normally leaves nothing behind.
 */
function whenCancelled(signal: AbortSignal | undefined): {
  readonly promise: Promise<never>;
  readonly dispose: () => void;
} {
  let dispose = () => {};
  const promise = new Promise<never>((_resolve, reject) => {
    if (signal === undefined) return;
    if (signal.aborted) {
      reject(new PreviewAutomationCancelled());
      return;
    }
    const onAbort = () => reject(new PreviewAutomationCancelled());
    signal.addEventListener("abort", onAbort, { once: true });
    dispose = () => signal.removeEventListener("abort", onAbort);
  });
  // Observed here so an abort nothing is racing is not an unhandled rejection.
  promise.catch(() => undefined);
  return { promise, dispose };
}

export interface PreviewAutomationHostTarget {
  /** Stable browser tab identity used by the agent-facing contract. */
  readonly tabId?: string | null;
  /** The tab the agent acts on: the one the user is looking at. Null when the
   *  panel is open but has no live tab yet. */
  readonly webContentsId: number | null;
  /**
   * Navigating is the one operation the main process cannot do for us: the
   * address belongs to the `<webview>` element, which only the renderer holds.
   * Everything else is a CDP command and goes over the bridge.
   */
  readonly navigate: (url: string, signal?: AbortSignal) => Promise<void>;
  /**
   * Checks project site access for a URL (prompting the user if needed) without
   * loading it yet. Used by history back/forward so an agent cannot bypass site
   * approvals via browser history.
   */
  readonly authorizeUrl?: ((url: string, signal?: AbortSignal) => Promise<void>) | undefined;
  /** How big the page is right now, in its own CSS pixels: the size it was
   *  given, or the panel's when it fills it. The panel is the only one that
   *  knows: the main process cannot see the element and this module should not
   *  reach for it. A question about layout is a question about this. */
  readonly viewport: () => { width: number; height: number };
  /**
   * Records the CSS viewport the agent asked for on the tab, the same as a drag
   * on the frame's edges: the panel scales the frame to fit and the device
   * toolbar shows the size. The guest is told separately, by this module, so
   * the answer read straight afterwards does not race a render.
   */
  readonly setViewport: (viewport: {
    width: number | null;
    height: number | null;
    mobile?: boolean | undefined;
  }) => void;
  /** Where the agent just acted, so the panel can show it happening. */
  readonly onAgentPoint: (point: {
    x: number;
    y: number;
    /** Where a drag began, when this point is the end of one. */
    from?: { x: number; y: number };
  }) => void;
  /** Every page the panel has open. Renderer state, like the viewport: the
   *  main process cannot see the tab strip. */
  readonly tabs: () => ReadonlyArray<{
    id: string;
    title: string;
    url: string;
    active: boolean;
    agent: boolean;
  }>;
  /** Tabs this tab's page has opened, so an action can say which it opened. */
  readonly tabsOpenedByPage?: (() => ReadonlyArray<{ id: string; url: string }>) | undefined;
  /** Sign-in pop-ups this tab's page has open, for the same reason. */
  readonly windowsOpenedByPage?: (() => ReadonlyArray<{ id: number; url: string }>) | undefined;
  /**
   * The server can carry a JPEG screenshot (it advertises
   * `browserScreenshotTypes`). Without it pictures stay PNG.
   */
  readonly screenshotsMayBeJpeg?: boolean | undefined;
  /** Whether the panel is still visible after a tab lifecycle operation. */
  readonly panelOpen?: (() => boolean) | undefined;
  /** Create and resolve a tab for this agent session. */
  readonly openTab?: (
    input: {
      url?: string | undefined;
      background?: boolean | undefined;
    },
    signal?: AbortSignal,
  ) => Promise<PreviewAutomationHostTarget>;
  /** Close a tab and return the listing that remains. */
  readonly closeTab?: (
    tabId: string | null,
  ) => Promise<{ id: string; title: string; url: string } | void>;
  /** Pin this agent to a tab, optionally without moving the user's view. */
  readonly selectTab: (input: {
    tabId?: string | undefined;
    index?: number | undefined;
    background?: boolean | undefined;
  }) => Promise<PreviewAutomationHostTarget> | PreviewAutomationHostTarget | void;
  /** What the agent is doing, in words, for the line under the toolbar. */
  readonly onAgentActivity: (activity: AgentActivity) => void;
  /** The tab changed under the agent because the user acted while it was running. */
  readonly onUserTakeover?: (() => void) | undefined;
  /**
   * Readies the page for the agent's action -- awake, and painted if it is
   * off screen -- and returns the call that marks the action finished.
   */
  readonly beginRecording?: ((cancel: () => void) => Promise<() => void>) | undefined;
  readonly beginWork?: (() => Promise<() => void>) | undefined;
  /**
   * Runs `send` with the page holding the keyboard. Chromium delivers a page's
   * keystrokes to whatever has focus in the window; the main process refuses
   * keys while the page does not hold it, so without this they fail.
   */
  readonly withKeyboard?: (<T>(send: () => Promise<T>) => Promise<T>) | undefined;
}

/**
 * One line of what the agent just did.
 *
 * Emitted here because this is the only place that knows both the operation and
 * what it was aimed at. Without it the only evidence an agent is working is the
 * page changing by itself, which is indistinguishable from the page being
 * broken.
 */
export interface AgentActivity {
  /** Present tense while it runs, past tense once it has answered. */
  readonly phase: "running" | "done";
  /** "clicked", "typed into", "went to" -- a verb, not a tool name. */
  readonly verb: string;
  /** What it acted on, when that is nameable. */
  readonly detail: string | null;
  /** Distinguishes two identical actions in a row. */
  readonly sequence: number;
}

/** The agent's own vocabulary, turned into a person's. */
const ACTIVITY_VERBS: Record<PreviewAutomationOperation, string> = {
  status: "checked",
  tabs: "looked at the tabs",
  openTab: "opened",
  closeTab: "closed",
  selectTab: "switched to",
  snapshot: "read the page",
  navigate: "went to",
  history: "navigated",
  click: "clicked",
  move: "moved to",
  drag: "dragged",
  type: "typed into",
  select: "selected",
  upload: "attached files to",
  press: "pressed",
  scroll: "scrolled",
  evaluate: "ran script on",
  waitFor: "waited on",
  recordingStart: "started recording",
  recordingStop: "stopped recording",
  recordingRead: "saved a recording of",
  screenshot: "looked at the page",
  resize: "resized",
  setAppearance: "restyled",
  dialog: "set dialog response on",
  console: "read console on",
  network: "checked network on",
};

const CONTROLLED_OPERATIONS: ReadonlySet<PreviewAutomationOperation> = new Set([
  "recordingStart",
  "recordingStop",
  "navigate",
  "history",
  "click",
  "move",
  "drag",
  "type",
  "select",
  "upload",
  "press",
  "scroll",
  "evaluate",
  "waitFor",
  "resize",
  "setAppearance",
  "dialog",
]);

/** What the action was aimed at, said the way the user would say it. */
function describeSubject(operation: PreviewAutomationOperation, input: unknown): string | null {
  const value = (input ?? {}) as Record<string, unknown>;
  if (operation === "navigate") {
    return typeof value.url === "string" ? value.url : null;
  }
  if (operation === "history") {
    return typeof value.action === "string" ? value.action : null;
  }
  if (operation === "snapshot") {
    if (typeof value.selector === "string") return value.selector;
    if (typeof value.ref === "string") return value.ref;
    return null;
  }
  if (operation === "screenshot") {
    if (value.fullPage === true) return "full page";
    return nameTarget(value.target);
  }
  if (operation === "console") {
    return typeof value.level === "string" && value.level !== "all" ? value.level : null;
  }
  if (operation === "network") {
    if (typeof value.filter === "string" && value.filter.trim() !== "") return value.filter;
    if (typeof value.requestId === "string") return value.requestId;
    return null;
  }
  if (operation === "press") {
    return typeof value.key === "string" ? value.key : null;
  }
  if (operation === "resize") {
    // The size is the whole story of a resize; "resized" alone reads as a
    // panel that changed shape for no reason.
    return typeof value.width === "number" && typeof value.height === "number"
      ? `${Math.round(value.width)}×${Math.round(value.height)}`
      : "to fit the panel";
  }
  if (operation === "selectTab") {
    if (typeof value.tabId === "string") return value.tabId;
    return typeof value.index === "number" ? `tab ${value.index + 1}` : null;
  }
  if (operation === "openTab") {
    return typeof value.url === "string" ? value.url : "a new tab";
  }
  if (operation === "closeTab") {
    return typeof value.tabId === "string" ? value.tabId : "its tab";
  }
  if (operation === "drag") {
    // Both ends, because "dragged" on its own says nothing about what moved.
    const from = nameTarget(value.from);
    const to = nameTarget(value.to);
    if (from === null || to === null) {
      return from ?? to;
    }
    return `${from} \u2192 ${to}`;
  }
  if (operation === "dialog") {
    return value.accept === true ? "accept" : "dismiss";
  }
  return nameTarget(value.target);
}

function nameTarget(candidate: unknown): string | null {
  const target = candidate as Record<string, unknown> | undefined;
  if (target === undefined) {
    return null;
  }
  // A locator or a selector is machinery; the text on a thing is its name.
  if (typeof target.text === "string") return `"${target.text}"`;
  if (typeof target.ref === "string") return target.ref;
  if (typeof target.selector === "string") return target.selector;
  if (typeof target.locator === "string") return target.locator;
  // A place rather than a thing, so there is no name to give: the coordinates
  // are all there is, and they are what the pointer is about to do.
  const point = target.point as { x?: unknown; y?: unknown } | undefined;
  if (typeof point?.x === "number" && typeof point.y === "number") {
    return `${Math.round(point.x)}, ${Math.round(point.y)}`;
  }
  return null;
}

/**
 * Turns one request into one response.
 *
 * Never rejects. A failure here is an answer -- the agent needs to be told the
 * selector matched nothing so it can re-snapshot and try again, and a rejected
 * promise would instead leave the broker waiting out its timeout for something
 * we already know.
 *
 * Answers null for a request the server cancelled, which is not sent: the
 * agent was already told it timed out. A cancelled request still waiting its
 * turn on a tab never runs. One that has started is left to finish, holding
 * its place in the tab's queue: the desktop cannot stop an action halfway, and
 * letting the next one start alongside it would interleave two actions on one
 * page. The desktop bounds every step, so a stuck action still gives way.
 */
export function createPreviewAutomationHandler(
  bridge: DesktopBridge,
  resolveTarget: (request: PreviewAutomationRequest) => PreviewAutomationHostTarget,
  /** Makes a page exist before the target is read; see `prepare` on the hook. */
  prepare?: (request: PreviewAutomationRequest) => Promise<void>,
  options?: {
    readonly clips?: ReturnType<typeof createAgentClips>;
    readonly reportDialogs?: boolean | undefined;
    readonly allowUpload?: boolean | undefined;
  },
): (
  request: PreviewAutomationRequest,
  signal?: AbortSignal,
) => Promise<PreviewAutomationResponse | null> {
  const clips = options?.clips ?? createAgentClips(bridge);
  let sequence = 0;
  const tabTails = new Map<number, Promise<void>>();
  // Keyed by `${agentId}:${guestId}` so two room agents inspecting the same tab
  // never steal each other's unread dialog notifications.
  const lastDialogSeqByAgentGuest = new Map<string, number>();
  // Tracks each agent's armed one-shot dialog answer per guest (along with the
  // tab's controlEpoch when armed) so another room agent running in between
  // cannot consume it and a human takeover invalidates any paused approval.
  const armedDialogByAgentGuest = new Map<
    string,
    { accept: boolean; promptText?: string; controlEpoch: number | null }
  >();
  const desktopArmedOwnerByGuest = new Map<number, string>();
  // Exact set of operations that enter desktop's dialog/navigation scope.
  // Non-dialog-consuming operations like `waitFor` must NOT expire an armed answer.
  const DIALOG_CONSUMING_OPERATIONS = new Set<PreviewAutomationOperation>([
    "navigate",
    "history",
    "click",
    "move",
    "drag",
    "type",
    "select",
    "upload",
    "press",
    "scroll",
    "evaluate",
  ]);
  const dialogCursorKey = (agentId: string, guestId: number) => `${agentId}:${guestId}`;
  const takeUnreadDialogs = (
    agentId: string,
    guestId: number,
    events: ReadonlyArray<DesktopPreviewDialogEvent> | undefined,
  ): ReadonlyArray<PreviewAutomationDialogEvent> | undefined => {
    if (events === undefined || events.length === 0) return undefined;
    const key = dialogCursorKey(agentId, guestId);
    const lastSeq = lastDialogSeqByAgentGuest.get(key) ?? 0;
    const unread = events.filter((event) => event.seq > lastSeq);
    if (unread.length === 0) return undefined;
    lastDialogSeqByAgentGuest.delete(key);
    lastDialogSeqByAgentGuest.set(key, unread[unread.length - 1]!.seq);
    if (lastDialogSeqByAgentGuest.size > 200) {
      const oldest = lastDialogSeqByAgentGuest.keys().next().value;
      if (oldest !== undefined) lastDialogSeqByAgentGuest.delete(oldest);
    }
    return unread.map(({ seq: _seq, ...publicEvent }) => publicEvent);
  };
  const serialize = async <T>(
    key: number | null,
    signal: AbortSignal | undefined,
    task: () => Promise<T>,
  ): Promise<T> => {
    throwIfCancelled(signal);
    if (key === null) return task();
    const previous = tabTails.get(key) ?? Promise.resolve();
    let release = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    tabTails.set(key, tail);
    // Forgotten only once everything ahead of it has also finished. A request
    // cancelled while queued releases its own turn at once, but the tab is not
    // free until the one it was waiting on is done.
    void tail.then(() => {
      if (tabTails.get(key) === tail) tabTails.delete(key);
    });
    const cancelled = whenCancelled(signal);
    try {
      // Only the wait for a turn is raced. Once started, the task runs out.
      await Promise.race([previous, cancelled.promise]);
      return await task();
    } finally {
      cancelled.dispose();
      release();
    }
  };
  return async (
    request: PreviewAutomationRequest,
    signal?: AbortSignal,
  ): Promise<PreviewAutomationResponse | null> => {
    if (request.operation === "recordingRead") {
      try {
        return { requestId: request.requestId, result: await clips.read(request) };
      } catch (cause) {
        return { requestId: request.requestId, error: describe(cause) };
      }
    }
    if (prepare !== undefined) {
      // Never fatal: whatever state preparing leaves behind, the target below
      // describes it, and a target with no page has its own answer.
      await prepare(request).catch(() => undefined);
    }
    if (isCancelled(signal)) {
      return null;
    }
    let target: PreviewAutomationHostTarget;
    try {
      target = resolveTarget(request);
    } catch (cause) {
      // A target that cannot even be read is the same conversation as a page
      // that is not there: an answer, never a rejection the broker waits out.
      return { requestId: request.requestId, error: describe(cause) };
    }
    sequence += 1;
    const verb = ACTIVITY_VERBS[request.operation];
    const detail = describeSubject(request.operation, request.input);
    target.onAgentActivity({ phase: "running", verb, detail, sequence });
    const settle = <T>(response: T): T => {
      target.onAgentActivity({ phase: "done", verb, detail, sequence });
      return response;
    };
    if (
      target.webContentsId === null &&
      request.operation !== "openTab" &&
      request.operation !== "tabs"
    ) {
      return settle({
        requestId: request.requestId,
        error: "The browser panel is open but has no page loaded yet.",
      });
    }
    try {
      const result = await serialize(target.webContentsId, signal, async () => {
        const controlled =
          target.webContentsId !== null && CONTROLLED_OPERATIONS.has(request.operation);
        const before =
          controlled && bridge.previewStatus !== undefined
            ? await bridge.previewStatus({ webContentsId: target.webContentsId as number })
            : null;
        // The last moment to back out before the page is touched.
        throwIfCancelled(signal);
        if (controlled && target.webContentsId !== null)
          clips.onAction(request, target.webContentsId);
        const endWork = (await target.beginWork?.()) ?? (() => {});
        // Acting on a page can pull the user's focus into it; the guard puts
        // it back without waiting while it knows the agent is the cause.
        const releaseFocus = controlled ? holdFocusForAgent() : () => {};
        const dialogCapture: {
          guestId: number;
          events: ReadonlyArray<DesktopPreviewDialogEvent>;
        } | null = { guestId: -1, events: [] };
        let capturedDialogs = false;
        const captureDialogs = (
          guestId: number,
          events: ReadonlyArray<DesktopPreviewDialogEvent> | undefined,
        ) => {
          if (events === undefined) return;
          dialogCapture.guestId = guestId;
          dialogCapture.events = events;
          capturedDialogs = true;
        };
        const guestId = target.webContentsId;
        const usesArmedDialog =
          guestId !== null && DIALOG_CONSUMING_OPERATIONS.has(request.operation);
        if (usesArmedDialog && bridge.previewSetDialogResponse !== undefined) {
          const ownKey = dialogCursorKey(request.agentId, guestId);
          const ownArmed = armedDialogByAgentGuest.get(ownKey);
          const desktopOwner = desktopArmedOwnerByGuest.get(guestId);
          const currentEpoch = before?.controlEpoch ?? null;
          if (ownArmed !== undefined) {
            if (
              ownArmed.controlEpoch !== null &&
              currentEpoch !== null &&
              ownArmed.controlEpoch !== currentEpoch
            ) {
              // Human input occurred since this agent armed its dialog answer:
              // discard the stale approval rather than reinstalling it.
              armedDialogByAgentGuest.delete(ownKey);
              if (desktopOwner === request.agentId) {
                desktopArmedOwnerByGuest.delete(guestId);
              }
            } else if (desktopOwner !== request.agentId) {
              await bridge
                .previewSetDialogResponse({
                  webContentsId: guestId,
                  accept: ownArmed.accept,
                  ...(ownArmed.promptText === undefined ? {} : { promptText: ownArmed.promptText }),
                })
                .catch(() => {});
              desktopArmedOwnerByGuest.set(guestId, request.agentId);
            }
          } else if (desktopOwner !== undefined && desktopOwner !== request.agentId) {
            // Pause another room agent's armed answer so this agent's action
            // cannot consume it; it will be re-armed before that agent acts.
            await bridge
              .previewSetDialogResponse({ webContentsId: guestId, accept: false, clear: true })
              .catch(() => {});
            desktopArmedOwnerByGuest.delete(guestId);
          }
        }
        const outcome = await dispatch(
          bridge,
          target,
          target.webContentsId,
          request,
          signal,
          before?.controlEpoch,
          before?.url,
          captureDialogs,
          clips,
          options?.allowUpload !== false,
        )
          .then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          )
          .finally(() => {
            releaseFocus();
            endWork();
          });
        if (guestId !== null) {
          const ownKey = dialogCursorKey(request.agentId, guestId);
          if (request.operation === "dialog" && outcome.ok) {
            const dialogInput = (request.input ?? {}) as {
              accept?: unknown;
              promptText?: unknown;
            };
            armedDialogByAgentGuest.set(ownKey, {
              accept: dialogInput.accept === true,
              ...(typeof dialogInput.promptText === "string"
                ? { promptText: dialogInput.promptText }
                : {}),
              controlEpoch: before?.controlEpoch ?? null,
            });
            desktopArmedOwnerByGuest.set(guestId, request.agentId);
          } else if (usesArmedDialog) {
            // One-shot armed response expires after the arming agent's next action.
            armedDialogByAgentGuest.delete(ownKey);
            if (desktopArmedOwnerByGuest.get(guestId) === request.agentId) {
              desktopArmedOwnerByGuest.delete(guestId);
            }
          }
        }
        const after =
          controlled && bridge.previewStatus !== undefined
            ? await bridge
                .previewStatus({ webContentsId: target.webContentsId as number })
                // After a failure the failure is the answer, unless the user
                // caused it; a page too far gone to say has nothing to add.
                .catch((cause: unknown) => {
                  if (outcome.ok) throw cause;
                  return null;
                })
            : null;
        // Checked whether or not the action succeeded: the desktop stops an
        // agent's keys once the user takes over, and that is the reason to give.
        if (before !== null && after !== null && before.controlEpoch !== after.controlEpoch) {
          target.onUserTakeover?.();
          throw new Error(
            "The browser action was interrupted because the user took control of this tab.",
          );
        }
        if (!outcome.ok) throw outcome.error;
        // Assemble unread dialog events once at the agent-response boundary so
        // internal status reads and failed calls never lose events.
        const dialogGuestId =
          capturedDialogs && dialogCapture.guestId >= 0
            ? dialogCapture.guestId
            : (target.webContentsId ?? -1);
        const dialogEvents =
          after?.dialogs !== undefined &&
          target.webContentsId !== null &&
          dialogGuestId === target.webContentsId
            ? after.dialogs
            : capturedDialogs
              ? dialogCapture.events
              : undefined;
        const unreadDialogs =
          options?.reportDialogs !== false && dialogGuestId >= 0
            ? takeUnreadDialogs(request.agentId, dialogGuestId, dialogEvents)
            : undefined;
        let finalValue: unknown = outcome.value;
        if (
          unreadDialogs !== undefined &&
          request.operation !== "screenshot" &&
          request.operation !== "tabs" &&
          request.operation !== "closeTab" &&
          typeof outcome.value === "object" &&
          outcome.value !== null
        ) {
          finalValue = { ...(outcome.value as Record<string, unknown>), dialogs: unreadDialogs };
        }
        // Budget snapshot payloads AFTER unread dialogs are attached so the final
        // serialized JSON envelope stays under the 512 KB broker limit and never
        // drops unread dialogs on rejection.
        if (
          request.operation === "snapshot" &&
          typeof finalValue === "object" &&
          finalValue !== null &&
          typeof (finalValue as { page?: unknown }).page === "string"
        ) {
          return boundSnapshotPayload(
            finalValue as { page: string; truncated?: boolean },
            SNAPSHOT_RESULT_BUDGET_BYTES,
          );
        }
        return finalValue;
      });
      // The key is omitted rather than set to undefined: an operation with
      // nothing to report should send nothing, not a hole.
      const response = settle(
        result === undefined
          ? { requestId: request.requestId }
          : {
              requestId: request.requestId,
              result: result as Exclude<PreviewAutomationResponse["result"], undefined>,
            },
      );
      // Cancelled while it ran: it finished, but nobody is waiting to hear.
      return isCancelled(signal) ? null : response;
    } catch (cause) {
      // Settled on the way out too: an action that failed has still stopped,
      // and a line left saying "clicking" would claim it never did.
      const response = settle({ requestId: request.requestId, error: describe(cause) });
      return cause instanceof PreviewAutomationCancelled ? null : response;
    }
  };
}

async function dispatch(
  bridge: DesktopBridge,
  target: PreviewAutomationHostTarget,
  webContentsId: number | null,
  request: PreviewAutomationRequest,
  /** Reaches the operations that can wait on the user, so a cancel stops the wait. */
  signal: AbortSignal | undefined,
  /** The tab's controlEpoch as the action began; keys stop if the user takes over. */
  controlEpoch: number | undefined,
  /** The guest's current URL read before a controlled operation began. */
  currentGuestUrl: string | undefined,
  captureDialogs: (
    guestId: number,
    events: ReadonlyArray<DesktopPreviewDialogEvent> | undefined,
  ) => void,
  clips: ReturnType<typeof createAgentClips>,
  allowUpload: boolean,
): Promise<unknown> {
  const input = (request.input ?? {}) as Record<string, never>;
  const sinceEpoch = controlEpoch === undefined ? {} : { controlEpoch };
  const callOn = <T>(
    targetWebContentsId: number,
    method: ((...args: never[]) => Promise<T>) | undefined,
    args: unknown,
  ): Promise<T> => {
    if (method === undefined) {
      // The bridge is built from the same contract as the operation list above,
      // so this means the two drifted rather than that the user did anything.
      throw new Error(`This build cannot perform ${request.operation}.`);
    }
    // Place host-resolved webContentsId LAST so untrusted or remote input
    // objects can never override which guest tab an IPC call acts on.
    return (method as (arg: unknown) => Promise<T>)({
      ...(args as object),
      webContentsId: targetWebContentsId,
    });
  };
  const call = <T>(method: ((...args: never[]) => Promise<T>) | undefined, args: unknown) => {
    if (webContentsId === null) throw new Error("The browser tab is not attached yet.");
    return callOn(webContentsId, method, args);
  };
  const withKeyboard = <T>(send: () => Promise<T>): Promise<T> =>
    target.withKeyboard === undefined ? send() : target.withKeyboard(send);
  // A link the action followed into a new tab leaves this page where it was,
  // so the result names the tab: otherwise the click reads as a miss, and a
  // retried click opens a second one. Only tabs already open by the time the
  // page is asked where it stands; a page that opens one later is not caught.
  const tabsOpenedBefore = new Set((target.tabsOpenedByPage?.() ?? []).map((tab) => tab.id));
  const windowsOpenedBefore = new Set(
    (target.windowsOpenedByPage?.() ?? []).map((popup) => popup.id),
  );
  const readStatusOn = async (targetWebContentsId: number) => {
    const status = await callOn(targetWebContentsId, bridge.previewStatus, {});
    captureDialogs(targetWebContentsId, status.dialogs);
    return status;
  };
  const readStatus = () => {
    if (webContentsId === null) throw new Error("The browser tab is not attached yet.");
    return readStatusOn(webContentsId);
  };
  const actionStatus = async () => {
    const status = toStatus(target.tabId ?? "", await readStatus(), target.viewport());
    const openedTabs = (target.tabsOpenedByPage?.() ?? []).filter(
      (tab) => !tabsOpenedBefore.has(tab.id),
    );
    const openedWindows = (target.windowsOpenedByPage?.() ?? [])
      .filter((popup) => !windowsOpenedBefore.has(popup.id))
      .map((popup) => ({ url: popup.url }));
    return {
      ...status,
      ...(openedTabs.length === 0 ? {} : { openedTabs }),
      ...(openedWindows.length === 0 ? {} : { openedWindows }),
    };
  };

  switch (request.operation) {
    case "status":
      return toStatus(target.tabId ?? "", await readStatus(), target.viewport());
    case "snapshot": {
      const snapshotInput = input as {
        selector?: unknown;
        ref?: unknown;
        maxChars?: unknown;
      };
      const snapshot = await call(bridge.previewSnapshot, {
        ...(typeof snapshotInput.selector === "string" ? { selector: snapshotInput.selector } : {}),
        ...(typeof snapshotInput.ref === "string" ? { ref: snapshotInput.ref } : {}),
        ...(typeof snapshotInput.maxChars === "number" && Number.isFinite(snapshotInput.maxChars)
          ? { maxChars: snapshotInput.maxChars }
          : {}),
      });
      if (webContentsId !== null) captureDialogs(webContentsId, snapshot.dialogs);
      return {
        ...toStatus(target.tabId ?? "", snapshot, target.viewport()),
        page: snapshot.page,
        ...(snapshot.truncated === true ? { truncated: true } : {}),
        console: snapshot.console.slice(-MAX_SNAPSHOT_CONSOLE_ENTRIES).map((entry) => ({
          level: entry.level,
          text: trimText(entry.text, MAX_SNAPSHOT_ENTRY_CHARS),
        })),
        networkFailures: snapshot.networkFailures
          .slice(-MAX_SNAPSHOT_NETWORK_FAILURES)
          .map((failure) => ({
            url: trimText(failure.url, MAX_SNAPSHOT_URL_CHARS),
            detail: trimText(
              failure.errorText ?? `HTTP ${failure.status ?? "error"}`,
              MAX_SNAPSHOT_URL_CHARS,
            ),
          })),
      };
    }
    case "navigate": {
      if (webContentsId !== null) {
        await bridge.previewSetNavigationScope?.({ webContentsId, active: true }).catch(() => {});
      }
      try {
        await target.navigate(String((input as { url?: unknown }).url ?? ""), signal);
      } finally {
        if (webContentsId !== null) {
          await bridge
            .previewSetNavigationScope?.({ webContentsId, active: false })
            .catch(() => {});
        }
      }
      return toStatus(target.tabId ?? "", await readStatus(), target.viewport());
    }
    case "history": {
      const historyInput = input as { action?: unknown; ignoreCache?: unknown };
      const action = historyInput.action;
      if (action !== "back" && action !== "forward" && action !== "reload") {
        throw new Error(`Unsupported history action: ${String(action)}.`);
      }
      let expectedUrl: string | undefined;
      if (action === "back" || action === "forward") {
        const readDestination = async () => {
          const info = await call(bridge.previewHistoryInfo, {});
          const url = action === "back" ? info.backUrl : info.forwardUrl;
          if (url === null) {
            throw new Error(
              action === "back"
                ? "There is no previous page in this tab's history."
                : "There is no next page in this tab's history.",
            );
          }
          return url;
        };
        expectedUrl = await readDestination();
        if (target.authorizeUrl !== undefined) {
          let approvedUrl = expectedUrl;
          let matched = false;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            await target.authorizeUrl(approvedUrl, signal);
            throwIfCancelled(signal);
            const refreshed = await readDestination();
            if (refreshed === approvedUrl) {
              expectedUrl = refreshed;
              matched = true;
              break;
            }
            approvedUrl = refreshed;
          }
          if (!matched) {
            throw new Error(
              "The tab's history changed while waiting for site approval. Check browser_status and try again.",
            );
          }
        }
      }
      if (webContentsId !== null) {
        await bridge.previewSetNavigationScope?.({ webContentsId, active: true }).catch(() => {});
      }
      try {
        const storedTabUrl =
          action === "reload" && target.tabId !== null && target.tabId !== undefined
            ? (target.tabs().find((tab) => tab.id === target.tabId)?.url ?? "")
            : "";
        if (
          action === "reload" &&
          (currentGuestUrl === "" || currentGuestUrl === "about:blank") &&
          storedTabUrl !== "" &&
          storedTabUrl !== "about:blank"
        ) {
          await target.navigate(storedTabUrl, signal);
        } else {
          await call(bridge.previewHistoryNavigate, {
            action,
            ...(expectedUrl === undefined ? {} : { expectedUrl }),
            ...(action === "reload" && typeof historyInput.ignoreCache === "boolean"
              ? { ignoreCache: historyInput.ignoreCache }
              : {}),
          });
        }
      } finally {
        if (webContentsId !== null) {
          await bridge
            .previewSetNavigationScope?.({ webContentsId, active: false })
            .catch(() => {});
        }
      }
      return toStatus(target.tabId ?? "", await readStatus(), target.viewport());
    }
    // Every action answers with where the page ended up. An action that
    // returned nothing failed MCP validation and was shown to the agent as an
    // error, which invited a retry -- and a retried click clicks twice.
    case "click": {
      const point = await withAgentInputTurn(() =>
        call(bridge.previewClick, { ...input, ...sinceEpoch }),
      );
      // Shown before the page is asked what changed, so the mark lands while
      // the click is still the most recent thing that happened.
      target.onAgentPoint(point);
      return actionStatus();
    }
    case "move": {
      const point = await call(bridge.previewMove, input);
      target.onAgentPoint(point);
      return toStatus(target.tabId ?? "", await readStatus(), target.viewport());
    }
    case "drag": {
      const gesture = await withAgentInputTurn(() =>
        call(bridge.previewDrag, { ...input, ...sinceEpoch }),
      );
      // The whole drag has already happened by the time we hear about it, so
      // the pointer replays it: pressed at one end, travelling, released at the
      // other. Sending only the result would show the destination and lose the
      // gesture, which is the part worth seeing.
      target.onAgentPoint({ ...gesture.to, from: gesture.from });
      return toStatus(target.tabId ?? "", await readStatus(), target.viewport());
    }
    case "tabs":
      return { tabs: target.tabs(), panelOpen: target.panelOpen?.() ?? true };
    case "openTab": {
      if (target.openTab === undefined) throw new Error("This build cannot open browser tabs.");
      const opened = await target.openTab(input, signal);
      if (opened.webContentsId === null) throw new Error("The new browser tab did not attach.");
      return toStatus(
        opened.tabId ?? "",
        await readStatusOn(opened.webContentsId),
        opened.viewport(),
      );
    }
    case "closeTab": {
      if (target.closeTab === undefined) throw new Error("This build cannot close browser tabs.");
      const closingTabId = typeof input.tabId === "string" ? input.tabId : (target.tabId ?? null);
      const beforeClose = target.tabs().find((tab) => tab.id === closingTabId);
      const reportedClosedTab = await target.closeTab(closingTabId);
      const closedTab =
        reportedClosedTab ??
        (beforeClose === undefined
          ? undefined
          : { id: beforeClose.id, title: beforeClose.title, url: beforeClose.url });
      return {
        tabs: target.tabs(),
        panelOpen: target.panelOpen?.() ?? true,
        ...(closedTab === undefined ? {} : { closedTab }),
      };
    }
    case "selectTab": {
      const selected = await target.selectTab(input);
      if (selected === undefined) throw new Error("The browser tab could not be selected.");
      if (selected.webContentsId === null)
        throw new Error("The selected browser tab did not attach.");
      return toStatus(
        selected.tabId ?? "",
        await readStatusOn(selected.webContentsId),
        selected.viewport(),
      );
    }
    case "type": {
      // Two steps, so the page needs the keyboard only while the keys go out:
      // the click focuses the field inside the page, then the keys follow.
      // Each takes its own turn; a slow click cannot run into the keys of
      // whichever agent goes next.
      const { target: field, ...keys } = input as { target?: unknown };
      const point = await withAgentInputTurn(() =>
        call(bridge.previewClick, { target: field, ...sinceEpoch }),
      );
      target.onAgentPoint(point);
      await withAgentInputTurn(() =>
        withKeyboard(() => call(bridge.previewType, { ...keys, ...sinceEpoch })),
      );
      return actionStatus();
    }
    case "press":
      await withAgentInputTurn(() =>
        withKeyboard(() => call(bridge.previewPress, { ...input, ...sinceEpoch })),
      );
      return actionStatus();
    case "select":
      await withAgentInputTurn(() => call(bridge.previewSelect, { ...input, ...sinceEpoch }));
      return actionStatus();
    case "upload":
      if (!allowUpload) {
        throw new Error(
          "File uploads are only allowed when the browser runs on the same computer as the workspace.",
        );
      }
      await withAgentInputTurn(() => call(bridge.previewUpload, { ...input, ...sinceEpoch }));
      return actionStatus();
    case "scroll":
      await call(bridge.previewScroll, input);
      return toStatus(target.tabId ?? "", await readStatus(), target.viewport());
    case "waitFor":
      await call(bridge.previewWaitFor, input);
      return toStatus(target.tabId ?? "", await readStatus(), target.viewport());
    case "evaluate":
      // Wrapped, because an expression that returns an array or a number is a
      // perfectly good answer and used to fail validation *after* running. One
      // that returns nothing (`button.click()`) answers null: undefined can't
      // be sent.
      return { result: (await call(bridge.previewEvaluate, input)) ?? null };
    case "recordingStart":
    case "recordingStop": {
      if (webContentsId === null || !target.tabId) throw new Error("Open a tab before recording.");
      return request.operation === "recordingStart"
        ? clips.start(
            request,
            webContentsId,
            target.tabId,
            controlEpoch,
            signal,
            target.beginRecording,
          )
        : clips.stop(request, webContentsId);
    }
    case "screenshot": {
      const shotInput = input as { fullPage?: unknown; target?: unknown };
      // Sized for the model: the page's own CSS pixels, small enough to carry.
      const shot = await call(bridge.previewScreenshot, {
        forAgent: true,
        ...(target.screenshotsMayBeJpeg === true ? { jpeg: true } : {}),
        ...(shotInput.fullPage === true ? { fullPage: true } : {}),
        ...(shotInput.target === undefined ? {} : { target: shotInput.target }),
      });
      // Base64 without the data-url header: the tool hands this to the model as
      // an image block, which wants the bytes rather than a URL. The header
      // still says what the bytes are, and the image block has to say it too.
      const comma = shot.dataUrl.indexOf(",");
      const mimeType = screenshotMimeType(shot.dataUrl.slice(0, Math.max(comma, 0)));
      return {
        data: shot.dataUrl.slice(comma + 1),
        width: shot.width,
        height: shot.height,
        ...(mimeType === null ? {} : { mimeType }),
        ...(shot.scale === undefined ? {} : { scale: shot.scale }),
        ...(shot.originX === undefined ? {} : { originX: shot.originX }),
        ...(shot.originY === undefined ? {} : { originY: shot.originY }),
        ...(shot.coordinateSpace === undefined ? {} : { coordinateSpace: shot.coordinateSpace }),
      };
    }
    case "resize": {
      await call(bridge.previewSetViewport, input);
      // Recorded on the tab only once the guest has taken it, so a frame never
      // shows a size the page was not given.
      const size = input as { width?: number | null; height?: number | null; mobile?: unknown };
      target.setViewport({
        width: size.width ?? null,
        height: size.height ?? null,
        ...(typeof size.mobile === "boolean" ? { mobile: size.mobile } : {}),
      });
      return toStatus(target.tabId ?? "", await readStatus(), target.viewport());
    }
    case "setAppearance":
      await call(bridge.previewSetColorScheme, input);
      return toStatus(target.tabId ?? "", await readStatus(), target.viewport());
    case "dialog":
      await call(bridge.previewSetDialogResponse, input);
      return toStatus(target.tabId ?? "", await readStatus(), target.viewport());
    case "console": {
      const consoleInput = input as { level?: unknown; limit?: unknown; clear?: unknown };
      const diag = await call(bridge.previewDiagnostics, {});
      const level = typeof consoleInput.level === "string" ? consoleInput.level : "all";
      const filtered =
        level === "all"
          ? diag.console
          : diag.console.filter((entry) => matchesConsoleLevel(entry.level, level));
      const limit = clampDiagnosticLimit(consoleInput.limit, 50, 250);
      const entries = fitTrailingEntriesToBudget(
        filtered.slice(-limit),
        DIAGNOSTIC_RESULT_BUDGET_BYTES,
      );
      if (consoleInput.clear === true && bridge.previewDiagnosticsControl !== undefined) {
        await call(bridge.previewDiagnosticsControl, { action: "clear-console" });
      }
      return {
        tabId: target.tabId ?? "",
        total: filtered.length,
        entries,
      };
    }
    case "network": {
      const netInput = input as {
        filter?: unknown;
        failedOnly?: unknown;
        limit?: unknown;
        requestId?: unknown;
        includeBody?: unknown;
        captureBodies?: unknown;
      };
      if (
        typeof netInput.captureBodies === "boolean" &&
        bridge.previewDiagnosticsControl !== undefined
      ) {
        await call(bridge.previewDiagnosticsControl, {
          action: netInput.captureBodies ? "enable-bodies" : "disable-bodies",
        });
      }
      const diag = await call(bridge.previewDiagnostics, {});
      const filterText =
        typeof netInput.filter === "string" ? netInput.filter.trim().toLowerCase() : "";
      const requestIdFilter =
        typeof netInput.requestId === "string" && netInput.requestId !== ""
          ? netInput.requestId
          : null;
      const failedOnly = netInput.failedOnly === true;
      const filtered = diag.requests.filter((entry) => {
        if (requestIdFilter !== null && entry.requestId !== requestIdFilter) return false;
        if (
          failedOnly &&
          entry.errorText === null &&
          (entry.status === null || entry.status < 400)
        ) {
          return false;
        }
        if (filterText !== "") {
          const hay = `${entry.method} ${entry.url} ${entry.resourceType}`.toLowerCase();
          if (!hay.includes(filterText)) return false;
        }
        return true;
      });
      const limit = clampDiagnosticLimit(netInput.limit, 50, 200);
      const requests = fitTrailingEntriesToBudget(
        filtered.slice(-limit),
        DIAGNOSTIC_RESULT_BUDGET_BYTES,
      );
      let bodyPatch: {
        selectedBody?: {
          body: string;
          truncated: boolean;
          mimeType: string | null;
          bytes: number;
        } | null;
        bodyRefusal?: string;
      } = {};
      if (netInput.includeBody === true && requestIdFilter !== null) {
        const bodyResult = await call(bridge.previewNetworkBody, { requestId: requestIdFilter });
        if (bodyResult.ok) {
          bodyPatch = {
            selectedBody: {
              body: bodyResult.body,
              truncated: bodyResult.truncated,
              mimeType: bodyResult.mimeType,
              bytes: bodyResult.bytes,
            },
          };
        } else {
          bodyPatch = {
            selectedBody: null,
            bodyRefusal: bodyResult.reason,
          };
        }
      }
      return {
        tabId: target.tabId ?? "",
        capturingBodies: diag.capturingBodies,
        total: filtered.length,
        requests,
        ...bodyPatch,
      };
    }
  }
}

/** Budget below the 512 KB broker limit, enforced on the complete serialized snapshot (including dialogs). */
const SNAPSHOT_RESULT_BUDGET_BYTES = 490_000;
const DIAGNOSTIC_RESULT_BUDGET_BYTES = 420_000;
const MAX_SNAPSHOT_CONSOLE_ENTRIES = 30;
const MAX_SNAPSHOT_NETWORK_FAILURES = 20;
const MAX_SNAPSHOT_ENTRY_CHARS = 1_000;
const MAX_SNAPSHOT_URL_CHARS = 500;
const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function trimText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}…`;
}

function clampDiagnosticLimit(value: unknown, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(value)));
}

function matchesConsoleLevel(entryLevel: string, filterLevel: string): boolean {
  const normalized = entryLevel.toLowerCase();
  if (filterLevel === "warn") {
    return normalized === "warn" || normalized === "warning";
  }
  return normalized === filterLevel;
}

function fitTrailingEntriesToBudget<T>(entries: ReadonlyArray<T>, maxBytes: number): T[] {
  if (entries.length === 0) return [];
  if (utf8ByteLength(JSON.stringify(entries)) <= maxBytes) return [...entries];
  const kept: T[] = [];
  let usedBytes = 2; // []
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i]!;
    const itemBytes = utf8ByteLength(JSON.stringify(item)) + (kept.length > 0 ? 1 : 0);
    if (usedBytes + itemBytes > maxBytes) break;
    kept.push(item);
    usedBytes += itemBytes;
  }
  kept.reverse();
  return kept;
}

function sliceUtf16Clean(text: string, maxLength: number): string {
  if (maxLength <= 0) return "";
  let end = Math.min(text.length, maxLength);
  if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) {
    end -= 1;
  }
  const sliced = text.slice(0, end);
  const lastNewline = sliced.lastIndexOf("\n");
  if (lastNewline >= Math.floor(end * 0.85)) {
    return sliced.slice(0, lastNewline);
  }
  return sliced;
}

function boundSnapshotPayload<T extends { page: string; truncated?: boolean }>(
  payload: T,
  maxBytes: number = SNAPSHOT_RESULT_BUDGET_BYTES,
): T {
  if (utf8ByteLength(JSON.stringify(payload)) <= maxBytes) {
    return payload;
  }
  const suffix = "\n# ... snapshot truncated to fit response size limit";
  let low = 0;
  let high = payload.page.length;
  let best = "";
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidatePage = `${sliceUtf16Clean(payload.page, mid)}${suffix}`;
    const candidateBytes = utf8ByteLength(
      JSON.stringify({ ...payload, page: candidatePage, truncated: true }),
    );
    if (candidateBytes <= maxBytes) {
      best = candidatePage;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return {
    ...payload,
    page: best,
    truncated: true,
  };
}

/** The image type a data-url header (`data:image/jpeg;base64`) names, if it is one we send. */
function screenshotMimeType(header: string): "image/png" | "image/jpeg" | null {
  const type = header
    .replace(/^data:/, "")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  return type === "image/png" || type === "image/jpeg" ? type : null;
}

/**
 * The desktop's status, in the shape the agent was promised.
 *
 * These are two different vocabularies and the host is where they meet: the
 * bridge speaks of webContents and attachment, the contract speaks of a page
 * and its size. Passing one through as the other is what made every snapshot
 * fail on a missing key.
 */
function toStatus(
  tabId: string,
  status: { url: string; title: string; loading: boolean },
  size: { width: number; height: number },
): { tabId: string; url: string; title: string; loading: boolean; width: number; height: number } {
  // The size comes from the panel rather than from here: it is the one part of
  // a page's state that neither the main process nor this module can see, and
  // a question about layout is a question about it.
  return { tabId, url: status.url, title: status.title, loading: status.loading, ...size };
}

/**
 * Whatever came back, as a sentence the agent can act on.
 *
 * Electron wraps a main-process throw in its own prefix, which turns a useful
 * "no element matches ..." into something that reads like the tool is broken.
 * The original message is the part worth keeping.
 */
function describe(cause: unknown): string {
  const message =
    cause instanceof Error ? cause.message : typeof cause === "string" ? cause : String(cause);
  const marker = "Error invoking remote method";
  if (!message.startsWith(marker)) {
    return message;
  }
  const lastColon = message.lastIndexOf(": ");
  return lastColon < 0 ? message : message.slice(lastColon + 2);
}

/**
 * Sends an answer to the agent. One that can't be sent, because it holds
 * something JSON can't, is replaced by the reason: the action has already run,
 * and silence would have the agent wait out its deadline and run it again.
 */
export async function sendPreviewAnswer(
  respond: (response: PreviewAutomationResponse) => Promise<void>,
  response: PreviewAutomationResponse,
): Promise<void> {
  try {
    await respond(response);
  } catch {
    // When this fails too the connection is gone, and the broker has already
    // failed the request for the agent.
    await respond({
      requestId: response.requestId,
      error:
        "The browser did this, but its answer could not be sent back. Check the page before trying again. A script has to return plain JSON.",
    }).catch(() => undefined);
  }
}

/**
 * Makes this client the browser for one environment's threads, for as long as
 * the returned call has not been made.
 *
 * With a server that routes to client-wide hosts, one subscription serves
 * every thread: each request names its thread, and the server picks which
 * client holds which thread (see `PreviewAutomationClientHostSchema`). An
 * older server only reaches a thread a client is showing, one subscription
 * per thread, so then this follows the thread on screen.
 *
 * Registration is the subscription: while it is open the agent's calls land
 * here, and when it closes -- socket dropped, app closing -- the broker forgets
 * the host and tells anything still waiting that the browser went away.
 */
export function connectEnvironmentBrowserHost(input: {
  readonly environmentId: EnvironmentId;
  /**
   * Who this client is to the environment, kept across reconnects: the same
   * pages are still here, and a new name would read as another computer.
   */
  readonly hostId?: string;
  /** The client runs on the server's machine, so its `localhost` is the agent's. */
  readonly machineLocal: boolean;
  /** Whether the server routes to client-wide hosts; read when connecting. */
  readonly clientHosts: boolean;
  /**
   * The client's pages reach the server's `localhost` through the loopback
   * tunnel, so the server may give it threads though it is another computer.
   */
  readonly loopbackTunnel?: boolean;
  /** Whether the server supports the `dialog` operation and `dialogs` responses. */
  readonly browserDialogs?: boolean;
  /** Whether the server supports extended browser operations and feature negotiation. */
  readonly browserRecording?: boolean;
  readonly browserExtendedAutomation?: boolean;
  /** Whether the server supports live remote/phone browser preview. */
  readonly browserRemotePreview?: boolean;
  readonly resolveTarget: (
    threadRef: ScopedThreadRef,
    request: PreviewAutomationRequest,
  ) => PreviewAutomationHostTarget;
  readonly prepare: (
    threadRef: ScopedThreadRef,
    request: PreviewAutomationRequest,
  ) => Promise<void>;
  /** Another client took this thread's browser. */
  readonly onRelease: (threadRef: ScopedThreadRef) => void;
  /**
   * The connection came back after dropping. The server forgot which threads
   * this client held; the caller claims back the one the user is looking at.
   */
  readonly onReconnect: () => void;
  /** For an older server: the thread on screen in this environment, and its changes. */
  readonly shownThread: {
    readonly current: () => ThreadId | null;
    readonly subscribe: (listener: () => void) => () => void;
  };
}): { readonly hostId: string; readonly disconnect: () => void } {
  const bridge = window.desktopBridge;
  const hostId = input.hostId ?? `client:${Math.random().toString(36).slice(2)}`;
  if (bridge === undefined) {
    return { hostId, disconnect: () => {} };
  }
  const api = ensureEnvironmentApi(input.environmentId);
  // Requests still being worked on, so a cancel can reach the one it names and
  // a release every one for its thread.
  const inFlight = new Map<string, { controller: AbortController; threadId: ThreadId | null }>();

  const clips = createAgentClips(bridge);
  const listen = (fallbackThreadId: ThreadId | null) => {
    const handle = createPreviewAutomationHandler(
      bridge,
      (request) => input.resolveTarget(threadRefOf(request, fallbackThreadId), request),
      (request) => input.prepare(threadRefOf(request, fallbackThreadId), request),
      {
        clips,
        reportDialogs: input.browserDialogs === true,
        allowUpload: input.machineLocal === true,
      },
    );
    return (message: PreviewAutomationHostMessage) => {
      if ("_tag" in message) {
        if (message._tag === "cancel") {
          inFlight.get(message.requestId)?.controller.abort();
        } else {
          // The server has already failed these for the agent; work still
          // going here -- a question waiting on the user, a page loading --
          // must stop, not land on pages nobody is routed to any more.
          for (const entry of inFlight.values()) {
            if (entry.threadId === message.threadId) entry.controller.abort();
          }
          clips.discard(message.threadId);
          input.onRelease(scopeThreadRef(input.environmentId, message.threadId));
        }
        return;
      }
      const request = message;
      const controller = new AbortController();
      inFlight.set(request.requestId, {
        controller,
        threadId: request.threadId ?? fallbackThreadId,
      });
      // The handler promises never to reject, but a request that slips
      // through anyway must still answer: an unhandled rejection here is
      // twenty seconds of silence for the agent, with nothing logged.
      void handle(request, controller.signal)
        .catch((cause): PreviewAutomationResponse => ({
          requestId: request.requestId,
          error: describe(cause),
        }))
        .then((response) => {
          inFlight.delete(request.requestId);
          return response === null
            ? undefined
            : sendPreviewAnswer(api.previewAutomation.respond, response);
        });
    };
  };
  const threadRefOf = (request: PreviewAutomationRequest, fallback: ThreadId | null) => {
    const threadId = request.threadId ?? fallback;
    if (threadId === null || threadId === undefined) {
      throw new Error("The browser request did not say which thread it was for.");
    }
    return scopeThreadRef(input.environmentId, threadId);
  };
  const abortAll = () => {
    // The broker has already failed these for the agent; stop the work too.
    for (const entry of inFlight.values()) entry.controller.abort();
    clips.discard();
    inFlight.clear();
  };

  const operations = supportedPreviewAutomationOperations({
    browserDialogs: input.browserDialogs,
    browserRecording: input.browserRecording,
    browserExtendedAutomation: input.browserExtendedAutomation,
    machineLocal: input.machineLocal,
    bridge,
  });
  const clientFeatures = supportedPreviewAutomationFeatures({
    loopbackTunnel: input.loopbackTunnel,
    browserExtendedAutomation: input.browserExtendedAutomation,
    browserRemotePreview: input.browserRemotePreview,
    bridge,
  });
  const perThreadFeatures = supportedPreviewAutomationFeatures({
    loopbackTunnel: false,
    browserExtendedAutomation: input.browserExtendedAutomation,
    browserRemotePreview: input.browserRemotePreview,
    bridge,
  });

  if (input.clientHosts) {
    const unsubscribe = api.previewAutomation.connectClient(
      {
        hostId,
        operations,
        features: clientFeatures,
        machineLocal: input.machineLocal,
      },
      listen(null),
      {
        onRetry: () => {
          abortAll();
        },
        onResubscribe: () => {
          abortAll();
          input.onReconnect();
        },
      },
    );
    return {
      hostId,
      disconnect: () => {
        abortAll();
        unsubscribe();
      },
    };
  }

  // An older server: one registration for the thread on screen, moved as it changes.
  let current: { threadId: ThreadId; unsubscribe: () => void } | null = null;
  const follow = () => {
    const threadId = input.shownThread.current();
    if (current?.threadId === threadId) return;
    abortAll();
    current?.unsubscribe();
    current =
      threadId === null
        ? null
        : {
            threadId,
            unsubscribe: api.previewAutomation.connect(
              {
                threadId,
                hostId: `${threadId}:${Math.random().toString(36).slice(2)}`,
                operations,
                features: perThreadFeatures,
              },
              listen(threadId),
              {
                onRetry: () => {
                  abortAll();
                },
              },
            ),
          };
  };
  follow();
  const stopFollowing = input.shownThread.subscribe(follow);
  return {
    hostId,
    disconnect: () => {
      stopFollowing();
      abortAll();
      current?.unsubscribe();
      current = null;
    },
  };
}
