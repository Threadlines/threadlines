/**
 * The browser, as the agent sees it.
 *
 * Everything the agent can do to a page has to cross three boundaries: the
 * provider session lives in the server, the page lives in a webview owned by
 * the desktop main process, and the only thing joining them is the browser tab
 * the user already has open. So a tool call becomes a request the server hands
 * to whichever client is showing that thread, and the answer comes back the
 * same way.
 *
 * These are the shapes on that wire. They are deliberately about the page
 * rather than about CDP: an operation names something a person would ask for
 * ("click the sign-in button"), and how it happens is the desktop's business.
 */
import * as Schema from "effect/Schema";

/**
 * Numbers, as a tool schema should describe them.
 *
 * `Schema.Number` round-trips NaN and the infinities as strings, so its JSON
 * Schema is an anyOf of a number and three magic words. That is honest about
 * the codec and useless as a description of "a ref" -- and a client reading it
 * has to decide what to do with a field that might be the string "Infinity".
 */

import { ThreadId } from "./baseSchemas.ts";

export const BROWSER_CLIP_MAX_BYTES = 50 * 1024 * 1024;
export const BROWSER_CLIP_CHUNK_BYTES = 768 * 1024;

/**
 * What the agent may ask of a page.
 *
 * A closed set rather than free-form CDP: the client declares which of these it
 * can service, so a browser panel from an older build is told it cannot do
 * something instead of being handed a command it will silently drop.
 */
export const PreviewAutomationOperationSchema = Schema.Literals([
  "status",
  "tabs",
  "openTab",
  "closeTab",
  "selectTab",
  "snapshot",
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
  "recordingStart",
  "recordingStop",
  "recordingRead",
  "screenshot",
  "resize",
  "setAppearance",
  "dialog",
  "console",
  "network",
]);
export type PreviewAutomationOperation = typeof PreviewAutomationOperationSchema.Type;

export const PREVIEW_AUTOMATION_OPERATIONS = [
  "status",
  "tabs",
  "openTab",
  "closeTab",
  "selectTab",
  "snapshot",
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
  "recordingStart",
  "recordingStop",
  "recordingRead",
  "screenshot",
  "resize",
  "setAppearance",
  "dialog",
  "console",
  "network",
] as const satisfies ReadonlyArray<PreviewAutomationOperation>;

/**
 * How the agent names a thing on the page.
 *
 * `ref` is what a snapshot handed it -- the `eN` beside each node (`f2e7`
 * for one inside a frame), resolved against the tree it came from. `locator`
 * is a Playwright locator, which is the only one of these that can say "the
 * delete button in the third row" -- a thing that is ordinary to want and
 * impossible to express as a role and a name. `selector` is plain CSS, and
 * `text` is for when the agent knows what the button says and nothing else.
 * Those three look in the page first and then in the frames inside it.
 *
 * `point` is none of those: it is a place rather than a thing. A mouse works in
 * coordinates, and an element-only vocabulary quietly rules out everything that
 * happens between elements -- selecting two words out of a heading, drawing on
 * a canvas, dropping onto empty space. Asked to drag across part of a heading,
 * an agent declined the drag tool and scripted a DOM Range instead, which was
 * the right call given what it had been offered.
 *
 * Only the pointer operations take it. There is no node behind a point, so
 * anything that needs an element says so rather than guessing at whatever
 * happens to be under the cursor.
 */
export const PreviewAutomationTargetSchema = Schema.Union([
  Schema.Struct({ ref: Schema.String }),
  Schema.Struct({ locator: Schema.String }),
  Schema.Struct({ selector: Schema.String }),
  Schema.Struct({ text: Schema.String }),
  Schema.Struct({ point: Schema.Struct({ x: Schema.Finite, y: Schema.Finite }) }),
]);
export type PreviewAutomationTarget = typeof PreviewAutomationTargetSchema.Type;

// --- Failures ---------------------------------------------------------------

/**
 * Told apart because the agent should react differently to each.
 *
 * "No browser is open" is a thing to ask the user for; "that element is gone"
 * is a thing to re-snapshot and retry; "the page threw" is a finding to report.
 * Collapsing them into one string would make all three look like the tool being
 * broken.
 */
export class PreviewAutomationNoHostError extends Schema.TaggedError<PreviewAutomationNoHostError>()(
  "PreviewAutomationNoHostError",
  { threadId: ThreadId, operation: PreviewAutomationOperationSchema },
) {
  override get message(): string {
    return `No Threadlines desktop browser is connected for this thread right now, so ${this.operation} has nothing to act on. The browser works while the Threadlines desktop app is open and connected (older servers also need the thread on screen); ask the user to open it rather than using another browser.`;
  }
}

export class PreviewAutomationUnsupportedError extends Schema.TaggedError<PreviewAutomationUnsupportedError>()(
  "PreviewAutomationUnsupportedError",
  { operation: PreviewAutomationOperationSchema },
) {
  override get message(): string {
    return `The connected browser preview cannot perform ${this.operation}.`;
  }
}

export class PreviewAutomationTimeoutError extends Schema.TaggedError<PreviewAutomationTimeoutError>()(
  "PreviewAutomationTimeoutError",
  {
    operation: PreviewAutomationOperationSchema,
    timeoutMs: Schema.Finite,
    /** Set when the time ran out waiting for the user to answer a question. */
    awaitedUser: Schema.optionalKey(Schema.Boolean),
  },
) {
  override get message(): string {
    if (this.awaitedUser === true) {
      return `The user did not answer in time, so ${this.operation} did not happen. Carry on without it, or ask them in the conversation.`;
    }
    return `The browser did not answer ${this.operation} within ${this.timeoutMs}ms. It may still have finished: check browser_status or browser_snapshot before trying it again.`;
  }
}

export class PreviewAutomationDisconnectedError extends Schema.TaggedError<PreviewAutomationDisconnectedError>()(
  "PreviewAutomationDisconnectedError",
  { operation: PreviewAutomationOperationSchema },
) {
  override get message(): string {
    return `The browser preview closed while ${this.operation} was in flight.`;
  }
}

/** The page was reached and said no: a bad selector, a missing element, a throw. */
export class PreviewAutomationExecutionError extends Schema.TaggedError<PreviewAutomationExecutionError>()(
  "PreviewAutomationExecutionError",
  { operation: PreviewAutomationOperationSchema, detail: Schema.String },
) {
  override get message(): string {
    return `${this.operation} failed: ${this.detail}`;
  }
}

/**
 * A page can hand back more than a context window can hold. Refuse, don't
 * truncate silently. A screenshot takes no options to narrow, so it names
 * the moves the agent does have.
 */
export class PreviewAutomationResultTooLargeError extends Schema.TaggedError<PreviewAutomationResultTooLargeError>()(
  "PreviewAutomationResultTooLargeError",
  {
    operation: PreviewAutomationOperationSchema,
    bytes: Schema.Finite,
    limitBytes: Schema.Finite,
  },
) {
  override get message(): string {
    if (this.operation === "screenshot") {
      return `The screenshot came to ${this.bytes} bytes, over the ${this.limitBytes} byte limit. Make the page smaller with browser_resize and take it again, or read the page with browser_snapshot instead.`;
    }
    if (this.operation === "snapshot") {
      return `snapshot returned ${this.bytes} bytes, over the ${this.limitBytes} byte limit. Narrow the snapshot with selector, ref, or maxChars.`;
    }
    return `${this.operation} returned ${this.bytes} bytes, over the ${this.limitBytes} byte limit. Narrow the request.`;
  }
}

export const PreviewAutomationErrorSchema = Schema.Union([
  PreviewAutomationNoHostError,
  PreviewAutomationUnsupportedError,
  PreviewAutomationTimeoutError,
  PreviewAutomationDisconnectedError,
  PreviewAutomationExecutionError,
  PreviewAutomationResultTooLargeError,
]);
export type PreviewAutomationError = typeof PreviewAutomationErrorSchema.Type;

// --- The wire ---------------------------------------------------------------

/**
 * Protocol features beyond the original request/response, declared by the
 * client so the server only sends what that client can read.
 *
 * - `cancel`: the client understands {@link PreviewAutomationCancelSchema} and
 *   stops a request the server has given up on.
 * - `loopbackTunnel`: the client's pages reach the server's `localhost`
 *   through the loopback tunnel (`previewTunnel.ts`), so a thread's browser
 *   can run there even though it is another computer. Only sent to servers
 *   advertising `browserLoopbackTunnel`; older ones would refuse the word.
 */
export const PreviewAutomationHostFeatureSchema = Schema.Literals([
  "cancel",
  "loopbackTunnel",
  "extendedAutomation",
  "remotePreview",
]);
export type PreviewAutomationHostFeature = typeof PreviewAutomationHostFeatureSchema.Type;

/**
 * A client offering to be the browser for every thread of an environment.
 *
 * The server picks one client per thread and keeps it (a thread's tabs and
 * logins live on one computer): the client that opened that thread's browser
 * most recently, or else a client on the server's own machine -- where
 * `localhost` means what the agent means by it -- or else the newest.
 * Advertised by servers with `browserClientHosts`.
 *
 * Servers with `browserLoopbackTunnel` also follow the user: among clients
 * that can reach the agent's `localhost` (on its machine, or through the
 * tunnel), a thread's browser goes to the computer the user touched last, and
 * moves there from one nobody is using (see {@link PreviewAutomationActivitySchema}).
 */
export const PreviewAutomationClientHostSchema = Schema.Struct({
  hostId: Schema.String,
  operations: Schema.Array(PreviewAutomationOperationSchema),
  features: Schema.Array(PreviewAutomationHostFeatureSchema),
  /** The client runs on the same machine as the server. */
  machineLocal: Schema.Boolean,
});
export type PreviewAutomationClientHost = typeof PreviewAutomationClientHostSchema.Type;

/**
 * How long since anyone touched the computer a client runs on, in
 * milliseconds: any key or pointer input on the machine, in Threadlines or not.
 * It answers "is the user at this computer", which is where they will look.
 */
const IdleMsSchema = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * The user opened this thread's browser on this client: route its requests here.
 *
 * With `idleMs` (servers with `browserLoopbackTunnel`), a claim from a
 * computer nobody is using -- a panel restored on launch or reconnect -- does
 * not take the browser from one somebody is.
 */
export const PreviewAutomationClaimSchema = Schema.Struct({
  hostId: Schema.String,
  threadId: ThreadId,
  idleMs: Schema.optionalKey(IdleMsSchema),
});
export type PreviewAutomationClaim = typeof PreviewAutomationClaimSchema.Type;

/**
 * A client's word on how recently its computer was used. Sent now and then
 * while connected, and at once when its window comes to the front. Only sent
 * to servers advertising `browserLoopbackTunnel`.
 */
export const PreviewAutomationActivitySchema = Schema.Struct({
  hostId: Schema.String,
  idleMs: IdleMsSchema,
});
export type PreviewAutomationActivity = typeof PreviewAutomationActivitySchema.Type;

/** A client offering to service requests for one thread's browser panel. */
export const PreviewAutomationHostSchema = Schema.Struct({
  threadId: ThreadId,
  /** Survives a reconnect under the same identity, so a refresh is not a new host. */
  hostId: Schema.String,
  operations: Schema.Array(PreviewAutomationOperationSchema),
  /** Absent from older clients, which get none of the features. */
  features: Schema.optionalKey(Schema.Array(PreviewAutomationHostFeatureSchema)),
});
export type PreviewAutomationHost = typeof PreviewAutomationHostSchema.Type;

export const PreviewAutomationRequestSchema = Schema.Struct({
  requestId: Schema.String,
  /**
   * The thread whose browser this is for. Always set by servers that route to
   * client-wide hosts; a per-thread host already knows, and older servers omit it.
   */
  threadId: Schema.optionalKey(ThreadId),
  /** Opaque identity minted with the provider runtime's browser credential. */
  agentId: Schema.String,
  /** Optional short human-readable label for the calling agent in room threads. */
  agentLabel: Schema.optionalKey(Schema.String),
  operation: PreviewAutomationOperationSchema,
  /** Shaped by the operation; the host validates it against the matching input schema. */
  input: Schema.Json,
  /**
   * This agent last used the thread's browser on another computer, and the
   * browser has moved here since. The pages it saw there are not here: the
   * client lets go of its tab and refuses anything aimed at a page until it
   * opens or chooses one, rather than acting on whatever this computer shows.
   */
  moved: Schema.optionalKey(Schema.Literal(true)),
});
export type PreviewAutomationRequest = typeof PreviewAutomationRequestSchema.Type;

/**
 * The server has stopped waiting for a request: its deadline passed and the
 * agent has already been told. A request still queued behind another on the
 * same tab is dropped; one already running stops at its next checkpoint, so a
 * timed-out action cannot land later as a surprise.
 *
 * Only sent to clients that declared the `cancel` feature.
 */
export const PreviewAutomationCancelSchema = Schema.TaggedStruct("cancel", {
  requestId: Schema.String,
});
export type PreviewAutomationCancel = typeof PreviewAutomationCancelSchema.Type;

/**
 * Another client took this thread's browser: the user opened it there. The
 * client that held it closes its pages for the thread, since nothing will be
 * routed to them any more. Only sent to client-wide hosts.
 */
export const PreviewAutomationReleaseSchema = Schema.TaggedStruct("release", {
  threadId: ThreadId,
});
export type PreviewAutomationRelease = typeof PreviewAutomationReleaseSchema.Type;

/** Everything the server sends down a host's subscription. */
export const PreviewAutomationHostMessageSchema = Schema.Union([
  PreviewAutomationRequestSchema,
  PreviewAutomationCancelSchema,
  PreviewAutomationReleaseSchema,
]);
export type PreviewAutomationHostMessage = typeof PreviewAutomationHostMessageSchema.Type;

export const PreviewAutomationResponseSchema = Schema.Struct({
  requestId: Schema.String,
  result: Schema.optionalKey(Schema.Json),
  /** Set when the page refused; carried through as an execution failure. */
  error: Schema.optionalKey(Schema.String),
});
export type PreviewAutomationResponse = typeof PreviewAutomationResponseSchema.Type;

/**
 * A request that is now waiting on the user, not on the page: the browser has
 * asked them something (may the agent visit this site?) and the request goes
 * on once they answer. The server gives it {@link PREVIEW_AUTOMATION_USER_WAIT_MS}
 * from the first such note, once; later notes do not extend it again.
 *
 * Only sent to servers whose environment advertises `browserApprovalWait`.
 */
export const PreviewAutomationProgressSchema = Schema.Struct({
  requestId: Schema.String,
  awaitingUser: Schema.Literal(true),
});
export type PreviewAutomationProgress = typeof PreviewAutomationProgressSchema.Type;

/** How long a request may wait for the user once it says it is. */
export const PREVIEW_AUTOMATION_USER_WAIT_MS = 5 * 60_000;

// --- Operation inputs -------------------------------------------------------

const PreviewAutomationTabTargetFields = {
  /** Exact tab to target. Omit to use this agent session's pinned tab. */
  tabId: Schema.optionalKey(Schema.String),
};

export const PreviewAutomationTabTargetInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
});

export const PreviewAutomationNavigateInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  url: Schema.String,
});

export const PreviewAutomationOpenTabInputSchema = Schema.Struct({
  /** Optional initial address. Omit for a blank tab. */
  url: Schema.optionalKey(Schema.String),
  /** Keep the user's current tab in front. Defaults to false. */
  background: Schema.optionalKey(Schema.Boolean),
});

export const PreviewAutomationCloseTabInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
});

/**
 * Every page the panel has open, not just the one being acted on.
 *
 * Without this an agent has no way to know a second tab exists, so it answers
 * questions about the tab it happens to be on and states, wrongly and with
 * confidence, that there is nothing else.
 */
export const PreviewAutomationTabSchema = Schema.Struct({
  /** Stable identity accepted by every tab-targeted browser tool. */
  id: Schema.String,
  title: Schema.String,
  url: Schema.String,
  /** The tab the user is looking at, which is the one they mean. */
  active: Schema.Boolean,
  /** The tab this agent's actions land on. */
  agent: Schema.Boolean,
});

export const PreviewAutomationBrowserHostSchema = Schema.Struct({
  /** True when the browser panel runs on the same computer as this workspace. */
  local: Schema.Boolean,
  /** Human-readable computer name when known. */
  name: Schema.optionalKey(Schema.String),
  /** Operating system of the computer hosting the browser when known. */
  os: Schema.optionalKey(Schema.String),
});
export type PreviewAutomationBrowserHost = typeof PreviewAutomationBrowserHostSchema.Type;

export const PreviewAutomationTabsSchema = Schema.Struct({
  tabs: Schema.Array(PreviewAutomationTabSchema),
  /** Whether the browser panel remains visible after this operation. */
  panelOpen: Schema.Boolean,
  /** The page that was closed, present only on a successful close. */
  closedTab: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      url: Schema.String,
    }),
  ),
  /**
   * Which computer's browser panel answered. Included when the browser runs on
   * another computer or when multiple desktop clients are connected.
   */
  browserHost: Schema.optionalKey(PreviewAutomationBrowserHostSchema),
});

/** Pin the agent to another tab, optionally leaving the user's view alone. */
export const PreviewAutomationSelectTabInputSchema = Schema.Struct({
  /** Stable tab identity from browser_tabs. Prefer this over index. */
  tabId: Schema.optionalKey(Schema.String),
  /** Compatibility fallback: position in browser_tabs, counting from zero. */
  index: Schema.optionalKey(Schema.Finite),
  /** Pin the agent without changing the user's visible tab. Defaults to false. */
  background: Schema.optionalKey(Schema.Boolean),
});

export const PreviewAutomationClickInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  target: PreviewAutomationTargetSchema,
  /** A double click is one gesture, not two calls: two calls are two clicks. */
  doubleClick: Schema.optionalKey(Schema.Boolean),
});

export const PreviewAutomationMoveInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  target: PreviewAutomationTargetSchema,
});

export const PreviewAutomationDragInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  from: PreviewAutomationTargetSchema,
  to: PreviewAutomationTargetSchema,
});

export const PreviewAutomationTypeInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  target: PreviewAutomationTargetSchema,
  text: Schema.String,
  /** Replaces what is there. Without it the text is appended. */
  clear: Schema.optionalKey(Schema.Boolean),
  /** Presses Enter afterwards, which is how most single-field forms are sent. */
  submit: Schema.optionalKey(Schema.Boolean),
});

export const PreviewAutomationPressInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  key: Schema.String,
  modifiers: Schema.optionalKey(Schema.Array(Schema.Literals(["Alt", "Control", "Meta", "Shift"]))),
});

export const PreviewAutomationScrollInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  /** Positive is down and right, matching a wheel. */
  deltaX: Schema.optionalKey(Schema.Finite),
  deltaY: Schema.optionalKey(Schema.Finite),
  /** Scrolls this into view instead, when the agent knows where it wants to be. */
  target: Schema.optionalKey(PreviewAutomationTargetSchema),
});

export const PreviewAutomationEvaluateInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  /** Evaluated in the page. The result has to survive JSON. */
  expression: Schema.String,
});

export const PreviewAutomationWaitForInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  /** All supplied conditions have to hold at once before this returns. */
  target: Schema.optionalKey(PreviewAutomationTargetSchema),
  text: Schema.optionalKey(Schema.String),
  urlContains: Schema.optionalKey(Schema.String),
  timeoutMs: Schema.optionalKey(Schema.Finite),
});

export const PreviewAutomationResizeInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  /** null for both means fill the panel and reflow with it. */
  width: Schema.NullOr(Schema.Finite),
  height: Schema.NullOr(Schema.Finite),
  /** True enables mobile viewport metrics and touch emulation. */
  mobile: Schema.optionalKey(Schema.Boolean),
});

export const PreviewAutomationSetAppearanceInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  colorScheme: Schema.Literals(["light", "dark"]),
});

export const PreviewAutomationDialogTypeSchema = Schema.Literals([
  "alert",
  "confirm",
  "prompt",
  "beforeunload",
]);
export type PreviewAutomationDialogType = typeof PreviewAutomationDialogTypeSchema.Type;

export const PreviewAutomationDialogEventSchema = Schema.Struct({
  type: PreviewAutomationDialogTypeSchema,
  message: Schema.String,
  defaultPrompt: Schema.optionalKey(Schema.String),
  /** Whether the dialog was accepted (OK) or dismissed (Cancel). */
  accepted: Schema.Boolean,
  /** Text returned to the page when type is "prompt" and accepted is true. */
  promptText: Schema.optionalKey(Schema.String),
});
export type PreviewAutomationDialogEvent = typeof PreviewAutomationDialogEventSchema.Type;

export const PreviewAutomationDialogInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  /** Whether to accept (OK) or dismiss (Cancel) the next confirm() or prompt() dialog. */
  accept: Schema.Boolean,
  /** Text returned when the next dialog is a prompt() and accept is true. */
  promptText: Schema.optionalKey(Schema.String),
});
export type PreviewAutomationDialogInput = typeof PreviewAutomationDialogInputSchema.Type;

export const PreviewAutomationEmptyInputSchema = PreviewAutomationTabTargetInputSchema;

export const PreviewAutomationSnapshotInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  /** Optional CSS selector to scope the aria snapshot to a subtree. */
  selector: Schema.optionalKey(Schema.String),
  /** Optional ref (e.g. `e7` or `f2e7`) from an earlier snapshot to scope to a subtree. */
  ref: Schema.optionalKey(Schema.String),
  /** Optional maximum characters for the returned aria tree. */
  maxChars: Schema.optionalKey(Schema.Finite),
});
export type PreviewAutomationSnapshotInput = typeof PreviewAutomationSnapshotInputSchema.Type;

export const PreviewAutomationScreenshotInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  /** Capture the full scrollable document (bounded height) instead of only the viewport. */
  fullPage: Schema.optionalKey(Schema.Boolean),
  /** Crop the screenshot to one target element scrolled into view. */
  target: Schema.optionalKey(PreviewAutomationTargetSchema),
});
export type PreviewAutomationScreenshotInput = typeof PreviewAutomationScreenshotInputSchema.Type;

export const PreviewAutomationHistoryInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  action: Schema.Literals(["back", "forward", "reload"]),
  /** Skip HTTP cache when action is "reload". */
  ignoreCache: Schema.optionalKey(Schema.Boolean),
});
export type PreviewAutomationHistoryInput = typeof PreviewAutomationHistoryInputSchema.Type;

export const PreviewAutomationSelectInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  target: PreviewAutomationTargetSchema,
  /** Option values or visible labels to select on a <select> element. */
  values: Schema.Array(Schema.String),
});
export type PreviewAutomationSelectInput = typeof PreviewAutomationSelectInputSchema.Type;

export const PreviewAutomationUploadInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  target: PreviewAutomationTargetSchema,
  /** Local file paths inside the thread checkout or this thread's page assets folder. */
  files: Schema.Array(Schema.String),
});
export type PreviewAutomationUploadInput = typeof PreviewAutomationUploadInputSchema.Type;

export const PreviewAutomationConsoleInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  level: Schema.optionalKey(Schema.Literals(["all", "error", "warn", "info", "log"])),
  limit: Schema.optionalKey(Schema.Finite),
  clear: Schema.optionalKey(Schema.Boolean),
});
export type PreviewAutomationConsoleInput = typeof PreviewAutomationConsoleInputSchema.Type;

export const PreviewAutomationNetworkInputSchema = Schema.Struct({
  ...PreviewAutomationTabTargetFields,
  /** Substring filter matched against request URL or method. */
  filter: Schema.optionalKey(Schema.String),
  failedOnly: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(Schema.Finite),
  /** Fetch details (and opt-in body when includeBody is true) for one requestId. */
  requestId: Schema.optionalKey(Schema.String),
  /** Read response body for `requestId` (only for loopback/private or same-origin text responses). */
  includeBody: Schema.optionalKey(Schema.Boolean),
  /** Enable or disable bounded response body buffering for future requests on this tab. */
  captureBodies: Schema.optionalKey(Schema.Boolean),
});
export type PreviewAutomationNetworkInput = typeof PreviewAutomationNetworkInputSchema.Type;

// --- Operation results ------------------------------------------------------

export const PreviewAutomationStatusSchema = Schema.Struct({
  tabId: Schema.String,
  url: Schema.String,
  title: Schema.String,
  loading: Schema.Boolean,
  width: Schema.Finite,
  height: Schema.Finite,
  /**
   * JavaScript dialogs (`alert`, `confirm`, `prompt`, `beforeunload`)
   * intercepted on this tab since the previous tool response. Omitted when
   * none fired.
   */
  dialogs: Schema.optionalKey(Schema.Array(PreviewAutomationDialogEventSchema)),
  /**
   * Which computer's browser panel answered. Included when the browser runs on
   * another computer or when multiple desktop clients are connected.
   */
  browserHost: Schema.optionalKey(PreviewAutomationBrowserHostSchema),
});
export type PreviewAutomationStatus = typeof PreviewAutomationStatusSchema.Type;

export const PreviewAutomationEvaluateResultSchema = Schema.Struct({
  result: Schema.Unknown,
  dialogs: Schema.optionalKey(Schema.Array(PreviewAutomationDialogEventSchema)),
  /**
   * Which computer's browser panel answered. Included when the browser runs on
   * another computer or when multiple desktop clients are connected.
   */
  browserHost: Schema.optionalKey(PreviewAutomationBrowserHostSchema),
});
export type PreviewAutomationEvaluateResult = typeof PreviewAutomationEvaluateResultSchema.Type;

/**
 * Where the page ended up after an action that can follow a link: a click, a
 * key press, typing with submit.
 */
export const PreviewAutomationActionStatusSchema = Schema.Struct({
  ...PreviewAutomationStatusSchema.fields,
  /**
   * Tabs the action made the page open: a link with `target="_blank"`, a
   * `window.open`. They open beside the agent's tab without moving it there,
   * so without this the click reads as having done nothing. Omitted when none
   * opened.
   */
  openedTabs: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.String, url: Schema.String })),
  ),
  /**
   * Sign-in pop-ups the action made the page open. Each is a window of its own
   * for the user to finish in; no browser tool acts in it. Omitted when none
   * opened.
   */
  openedWindows: Schema.optionalKey(Schema.Array(Schema.Struct({ url: Schema.String }))),
});
export type PreviewAutomationActionStatus = typeof PreviewAutomationActionStatusSchema.Type;

export const PreviewAutomationSnapshotSchema = Schema.Struct({
  ...PreviewAutomationStatusSchema.fields,
  /**
   * The page as an aria tree, the way Playwright renders it: nesting, roles,
   * accessible names, the actual text, and a `[ref=eN]` on everything. One
   * string rather than an array of elements, because the shape of a page is
   * half of what it means and a flat list throws that away.
   */
  page: Schema.String,
  /** True when the aria tree was trimmed to stay within budget. */
  truncated: Schema.optionalKey(Schema.Boolean),
  /** What the page has complained about since it loaded. Usually the answer. */
  console: Schema.Array(Schema.Struct({ level: Schema.String, text: Schema.String })),
  networkFailures: Schema.Array(Schema.Struct({ url: Schema.String, detail: Schema.String })),
});
export type PreviewAutomationSnapshot = typeof PreviewAutomationSnapshotSchema.Type;

export const PreviewAutomationConsoleResultSchema = Schema.Struct({
  tabId: Schema.String,
  total: Schema.Finite,
  entries: Schema.Array(
    Schema.Struct({
      level: Schema.String,
      text: Schema.String,
      at: Schema.String,
    }),
  ),
  dialogs: Schema.optionalKey(Schema.Array(PreviewAutomationDialogEventSchema)),
  /**
   * Which computer's browser panel answered. Included when the browser runs on
   * another computer or when multiple desktop clients are connected.
   */
  browserHost: Schema.optionalKey(PreviewAutomationBrowserHostSchema),
});
export type PreviewAutomationConsoleResult = typeof PreviewAutomationConsoleResultSchema.Type;

export const PreviewAutomationNetworkRequestSchema = Schema.Struct({
  requestId: Schema.String,
  method: Schema.String,
  url: Schema.String,
  resourceType: Schema.String,
  status: Schema.NullOr(Schema.Finite),
  statusText: Schema.NullOr(Schema.String),
  mimeType: Schema.NullOr(Schema.String),
  durationMs: Schema.NullOr(Schema.Finite),
  encodedBytes: Schema.NullOr(Schema.Finite),
  errorText: Schema.NullOr(Schema.String),
  at: Schema.String,
  bodyAvailable: Schema.Boolean,
});
export type PreviewAutomationNetworkRequest = typeof PreviewAutomationNetworkRequestSchema.Type;

export const PreviewAutomationNetworkBodySchema = Schema.Struct({
  body: Schema.String,
  truncated: Schema.Boolean,
  mimeType: Schema.NullOr(Schema.String),
  bytes: Schema.Finite,
});
export type PreviewAutomationNetworkBody = typeof PreviewAutomationNetworkBodySchema.Type;

export const PreviewAutomationNetworkResultSchema = Schema.Struct({
  tabId: Schema.String,
  capturingBodies: Schema.Boolean,
  total: Schema.Finite,
  requests: Schema.Array(PreviewAutomationNetworkRequestSchema),
  selectedBody: Schema.optionalKey(Schema.NullOr(PreviewAutomationNetworkBodySchema)),
  bodyRefusal: Schema.optionalKey(Schema.String),
  dialogs: Schema.optionalKey(Schema.Array(PreviewAutomationDialogEventSchema)),
  /**
   * Which computer's browser panel answered. Included when the browser runs on
   * another computer or when multiple desktop clients are connected.
   */
  browserHost: Schema.optionalKey(PreviewAutomationBrowserHostSchema),
});
export type PreviewAutomationNetworkResult = typeof PreviewAutomationNetworkResultSchema.Type;

export const PreviewAutomationScreenshotSchema = Schema.Struct({
  /** Base64 image, so it can go back as an image block the model actually sees. */
  data: Schema.String,
  /** The captured region's size in CSS pixels. */
  width: Schema.Finite,
  height: Schema.Finite,
  /** What `data` is. Absent from older clients, which only send PNG. */
  mimeType: Schema.optionalKey(Schema.Literals(["image/png", "image/jpeg"])),
  /**
   * Image pixels per CSS pixel, when the picture had to be shrunk to fit; a
   * point in the image divided by this is the point on the page. Absent means
   * the picture is at the page's own scale, or an older client did not say.
   */
  scale: Schema.optionalKey(Schema.Finite),
  /** Top-left CSS pixel origin of a cropped screenshot inside `coordinateSpace`. */
  originX: Schema.optionalKey(Schema.Finite),
  originY: Schema.optionalKey(Schema.Finite),
  /** Whether image coordinates map to the current viewport or the full scrollable document. */
  coordinateSpace: Schema.optionalKey(Schema.Literals(["viewport", "document"])),
  /**
   * Which computer's browser panel captured this screenshot. Included when the
   * browser runs on another computer or when multiple desktop clients are connected.
   */
  browserHost: Schema.optionalKey(PreviewAutomationBrowserHostSchema),
});
export type PreviewAutomationScreenshot = typeof PreviewAutomationScreenshotSchema.Type;

export const PreviewAutomationServersResultSchema = Schema.Struct({
  servers: Schema.Array(
    Schema.Struct({
      url: Schema.String,
      port: Schema.Finite,
      title: Schema.NullOr(Schema.String),
      processName: Schema.String,
      branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
      match: Schema.optionalKey(Schema.Literals(["thread", "worktree", "other"])),
    }),
  ),
});
export type PreviewAutomationServersResult = typeof PreviewAutomationServersResultSchema.Type;

// --- Remote / phone live browser preview (strict closed command set) --------

export const PreviewRemoteStatusInputSchema = Schema.Struct({
  threadId: ThreadId,
});
export type PreviewRemoteStatusInput = typeof PreviewRemoteStatusInputSchema.Type;

export const PreviewRemoteStatusResultSchema = Schema.Struct({
  connected: Schema.Boolean,
});
export type PreviewRemoteStatusResult = typeof PreviewRemoteStatusResultSchema.Type;

/**
 * Closed set of interactive browser operations permitted from remote web/phone
 * viewers. Deliberately excludes `evaluate`, `upload`, `dialog`, raw selectors,
 * and destructive diagnostic mutations.
 */
export const PreviewRemoteCommandActionSchema = Schema.Union([
  Schema.TaggedStruct("tabs", {}),
  Schema.TaggedStruct("openTab", {
    url: Schema.optionalKey(Schema.String),
    background: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("closeTab", {
    tabId: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct("selectTab", {
    tabId: Schema.optionalKey(Schema.String),
    index: Schema.optionalKey(Schema.Finite),
    background: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("status", {
    tabId: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct("navigate", {
    tabId: Schema.optionalKey(Schema.String),
    url: Schema.String,
  }),
  Schema.TaggedStruct("history", {
    tabId: Schema.optionalKey(Schema.String),
    action: Schema.Literals(["back", "forward", "reload"]),
    ignoreCache: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("click", {
    tabId: Schema.optionalKey(Schema.String),
    x: Schema.Finite,
    y: Schema.Finite,
    doubleClick: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("scroll", {
    tabId: Schema.optionalKey(Schema.String),
    deltaX: Schema.optionalKey(Schema.Finite),
    deltaY: Schema.optionalKey(Schema.Finite),
  }),
  Schema.TaggedStruct("type", {
    tabId: Schema.optionalKey(Schema.String),
    x: Schema.Finite,
    y: Schema.Finite,
    text: Schema.String,
    clear: Schema.optionalKey(Schema.Boolean),
    submit: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("press", {
    tabId: Schema.optionalKey(Schema.String),
    key: Schema.String,
    modifiers: Schema.optionalKey(
      Schema.Array(Schema.Literals(["Alt", "Control", "Meta", "Shift"])),
    ),
  }),
  Schema.TaggedStruct("screenshot", {
    tabId: Schema.optionalKey(Schema.String),
  }),
  Schema.TaggedStruct("resize", {
    tabId: Schema.optionalKey(Schema.String),
    width: Schema.NullOr(Schema.Finite),
    height: Schema.NullOr(Schema.Finite),
    mobile: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("console", {
    tabId: Schema.optionalKey(Schema.String),
    level: Schema.optionalKey(Schema.Literals(["all", "error", "warn", "info", "log"])),
    limit: Schema.optionalKey(Schema.Finite),
  }),
  Schema.TaggedStruct("network", {
    tabId: Schema.optionalKey(Schema.String),
    filter: Schema.optionalKey(Schema.String),
    failedOnly: Schema.optionalKey(Schema.Boolean),
    limit: Schema.optionalKey(Schema.Finite),
  }),
]);
export type PreviewRemoteCommandAction = typeof PreviewRemoteCommandActionSchema.Type;

export const PreviewRemoteCommandInputSchema = Schema.Struct({
  threadId: ThreadId,
  command: PreviewRemoteCommandActionSchema,
});
export type PreviewRemoteCommandInput = typeof PreviewRemoteCommandInputSchema.Type;
