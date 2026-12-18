/**
 * The browser, described to a model.
 *
 * These descriptions are the entire interface: the agent never sees this code,
 * only these sentences, and a tool it misunderstands is worse than one it does
 * not have. So each says what the tool is for and what to reach for instead,
 * and `browser_snapshot` says outright that it comes first -- an agent that
 * guesses selectors on a page it has not read will spend a turn missing.
 *
 * Deliberately fewer tools than the page can do. Every extra one is another
 * thing to choose wrongly between, and the set below is enough to find a bug,
 * reproduce it, and show what it looks like.
 */
import {
  PreviewAutomationActionStatusSchema,
  PreviewAutomationCloseTabInputSchema,
  PreviewAutomationConsoleInputSchema,
  PreviewAutomationConsoleResultSchema,
  PreviewAutomationDialogInputSchema,
  PreviewAutomationEmptyInputSchema,
  PreviewAutomationErrorSchema,
  PreviewAutomationEvaluateInputSchema,
  PreviewAutomationEvaluateResultSchema,
  PreviewAutomationHistoryInputSchema,
  PreviewAutomationNavigateInputSchema,
  PreviewAutomationNetworkInputSchema,
  PreviewAutomationNetworkResultSchema,
  PreviewAutomationOpenTabInputSchema,
  PreviewAutomationPressInputSchema,
  PreviewAutomationResizeInputSchema,
  PreviewAutomationScreenshotSchema,
  PreviewAutomationSelectTabInputSchema,
  PreviewAutomationServersResultSchema,
  PreviewAutomationSetAppearanceInputSchema,
  PreviewAutomationSnapshotInputSchema,
  PreviewAutomationSnapshotSchema,
  PreviewAutomationStatusSchema,
  PreviewAutomationTabsSchema,
} from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { loadedOnDemand, loadedUpFront } from "./toolLoading.ts";

// Flat target struct for MCP JSON Schema: avoids repeating the 5-branch target
// anyOf union across 6 tools (7 occurrences) and keeps providers that strip
// anyOf from dropping the parameter schema. Handlers validate exactly one key.
const BrowserTabField = { tabId: Schema.optionalKey(Schema.String) };
const BrowserTargetParameter = Schema.Struct({
  ref: Schema.optionalKey(Schema.String),
  locator: Schema.optionalKey(Schema.String),
  selector: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  point: Schema.optionalKey(Schema.Struct({ x: Schema.Finite, y: Schema.Finite })),
}).annotate({
  description: "One of ref, locator, selector, text, or point.",
});

const BrowserClickParameters = Schema.Struct({
  ...BrowserTabField,
  target: BrowserTargetParameter,
  doubleClick: Schema.optionalKey(Schema.Boolean),
});
const BrowserMoveParameters = Schema.Struct({
  ...BrowserTabField,
  target: BrowserTargetParameter,
});
const BrowserDragParameters = Schema.Struct({
  ...BrowserTabField,
  from: BrowserTargetParameter,
  to: BrowserTargetParameter,
});
const BrowserTypeParameters = Schema.Struct({
  ...BrowserTabField,
  target: BrowserTargetParameter,
  text: Schema.String,
  clear: Schema.optionalKey(Schema.Boolean),
  submit: Schema.optionalKey(Schema.Boolean),
});
const BrowserScrollParameters = Schema.Struct({
  ...BrowserTabField,
  deltaX: Schema.optionalKey(Schema.Finite),
  deltaY: Schema.optionalKey(Schema.Finite),
  target: Schema.optionalKey(BrowserTargetParameter),
});
const BrowserWaitForParameters = Schema.Struct({
  ...BrowserTabField,
  target: Schema.optionalKey(BrowserTargetParameter),
  text: Schema.optionalKey(Schema.String),
  urlContains: Schema.optionalKey(Schema.String),
  timeoutMs: Schema.optionalKey(Schema.Finite),
});
const BrowserScreenshotParameters = Schema.Struct({
  ...BrowserTabField,
  fullPage: Schema.optionalKey(Schema.Boolean),
  target: Schema.optionalKey(BrowserTargetParameter),
});
const BrowserSelectParameters = Schema.Struct({
  ...BrowserTabField,
  target: BrowserTargetParameter,
  values: Schema.Array(Schema.String),
});
const BrowserUploadParameters = Schema.Struct({
  ...BrowserTabField,
  target: BrowserTargetParameter,
  files: Schema.Array(Schema.String),
});

/** Everything here reaches out of the machine and into a live page. */
const pageTool = <T extends Tool.Any>(tool: T): T => tool.annotate(Tool.OpenWorld, true) as T;

const readsOnly = <T extends Tool.Any>(tool: T): T =>
  pageTool(tool).annotate(Tool.Readonly, true).annotate(Tool.Destructive, false) as T;

const changesThePage = <T extends Tool.Any>(tool: T): T =>
  pageTool(tool).annotate(Tool.Readonly, false).annotate(Tool.Destructive, true) as T;

export const BrowserSnapshotTool = loadedUpFront(
  readsOnly(
    Tool.make("browser_snapshot", {
      description:
        "Read the open page (or a subtree via `selector`/`ref`, bounded by `maxChars`) as an aria tree with `[ref=eN]` (iframes nested, e.g. `f2e7`), plus URL, title, console output, and failed requests. Call before acting; prefer `ref` or `locator`.",
      parameters: PreviewAutomationSnapshotInputSchema,
      success: PreviewAutomationSnapshotSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Read the page"),
  ),
);

export const BrowserRecordingStartTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_recording_start", {
      description:
        "Record a silent tab clip at 30 fps. Stage first. Call browser_recording_stop on the same tab. Capture stops at 50 MiB or 3 idle minutes. Save within 10 minutes.",
      parameters: Schema.Struct(BrowserTabField),
      success: Schema.Struct({ tabId: Schema.String }),
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Start browser recording"),
  ),
);

export const BrowserRecordingStopTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_recording_stop", {
      description:
        "Save the tab recording to this chat. Include the returned markdown in your reply to play it inline.",
      parameters: Schema.Struct(BrowserTabField),
      success: Schema.Struct({
        markdown: Schema.String,
        sizeBytes: Schema.Int,
        truncated: Schema.Boolean,
      }),
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Save browser recording"),
  ),
);

export const BrowserScreenshotTool = loadedUpFront(
  readsOnly(
    Tool.make("browser_screenshot", {
      description:
        "Capture what the browser panel looks like visually (viewport, `fullPage: true`, or cropped to `target`). Use browser_snapshot instead to act on elements or read console errors.",
      parameters: BrowserScreenshotParameters,
      success: PreviewAutomationScreenshotSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Look at the page"),
  ),
);

export const BrowserStatusTool = loadedOnDemand(
  readsOnly(
    Tool.make("browser_status", {
      description:
        "Current URL, title, viewport size, and loading state. Cheap check after navigation.",
      parameters: PreviewAutomationEmptyInputSchema,
      success: PreviewAutomationStatusSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Check the browser"),
  ),
);

export const BrowserTabsTool = loadedOnDemand(
  readsOnly(
    Tool.make("browser_tabs", {
      description:
        "List open browser tabs with stable tabIds (marking user-visible and agent-pinned tabs). Pass tabId to any browser tool to act without switching the user's view.",
      success: PreviewAutomationTabsSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "List tabs"),
  ),
);

export const BrowserOpenTabTool = loadedUpFront(
  changesThePage(
    Tool.make("browser_open_tab", {
      description:
        "Open an agent-owned tab in the browser panel and pin future actions to it. Use background true to keep the user's tab. Optional URL loads right away (new external sites ask once).",
      parameters: PreviewAutomationOpenTabInputSchema,
      success: PreviewAutomationStatusSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Open a tab"),
  ),
);

export const BrowserCloseTabTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_close_tab", {
      description:
        "Close one of this agent's tabs (omit tabId for pinned tab). Returns remaining tabs.",
      parameters: PreviewAutomationCloseTabInputSchema,
      success: PreviewAutomationTabsSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Close a tab"),
  ),
);

export const BrowserSelectTabTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_select_tab", {
      description:
        "Pin future actions to another open tab (prefer tabId from browser_tabs). Set background true to keep the user's visible tab unchanged.",
      parameters: PreviewAutomationSelectTabInputSchema,
      success: PreviewAutomationStatusSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Switch tab"),
  ),
);

export const BrowserNavigateTool = loadedUpFront(
  changesThePage(
    Tool.make("browser_navigate", {
      description:
        "Go to a URL in the browser panel (local and allowed domains load immediately; new external sites ask once). Use browser_open_tab with background true to keep the user's tab.",
      parameters: PreviewAutomationNavigateInputSchema,
      success: PreviewAutomationStatusSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Go to a page"),
  ),
);

export const BrowserClickTool = loadedUpFront(
  changesThePage(
    Tool.make("browser_click", {
      description:
        'Click an element and return updated page state. Prefer `ref` from browser_snapshot; `locator` takes a strict Playwright locator (e.g. `internal:role=button[name="Save"i]`), `selector` is CSS, `text` matches visible text (searches page then frames). Do not retry a succeeded destructive click. New tabs appear in `openedTabs` (use browser_select_tab); sign-in pop-ups appear in `openedWindows` (ask the user to complete them). Intercepted `alert`/`confirm`/`prompt` dialogs appear in `dialogs` (call browser_dialog before retrying to accept a confirm or answer a prompt).',
      parameters: BrowserClickParameters,
      success: PreviewAutomationActionStatusSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Click"),
  ),
);

export const BrowserMoveTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_move", {
      description:
        "Hover the pointer over a target or `{point: {x, y}}` without clicking (for hover menus and tooltips).",
      parameters: BrowserMoveParameters,
      success: PreviewAutomationStatusSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Move"),
  ),
);

export const BrowserDragTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_drag", {
      description:
        "Drag from one target or `{point: {x, y}}` to another (text selection, reordering, sliders). Measure sub-element coordinates with browser_evaluate when needed.",
      parameters: BrowserDragParameters,
      success: PreviewAutomationStatusSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Drag"),
  ),
);

export const BrowserTypeTool = loadedUpFront(
  changesThePage(
    Tool.make("browser_type", {
      description:
        "Click and type into a text field (`clear` replaces existing text, `submit` presses Enter). Fails if the target does not accept text.",
      parameters: BrowserTypeParameters,
      success: PreviewAutomationActionStatusSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Type"),
  ),
);

export const BrowserPressTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_press", {
      description:
        "Press a key or shortcut on the focused element (Enter, Escape, Tab, arrows, modifiers). Use browser_type to enter text.",
      parameters: PreviewAutomationPressInputSchema,
      success: PreviewAutomationActionStatusSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Press a key"),
  ),
);

export const BrowserScrollTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_scroll", {
      description: "Scroll by `deltaX`/`deltaY` or until `target` is in view.",
      parameters: BrowserScrollParameters,
      success: PreviewAutomationStatusSchema,
      failure: PreviewAutomationErrorSchema,
    })
      .annotate(Tool.Title, "Scroll")
      .annotate(Tool.Destructive, false),
  ),
);

export const BrowserWaitForTool = loadedOnDemand(
  readsOnly(
    Tool.make("browser_wait_for", {
      description: "Wait until all given conditions hold (`target`, `text`, `urlContains`).",
      parameters: BrowserWaitForParameters,
      success: PreviewAutomationStatusSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Wait for the page"),
  ),
);

export const BrowserEvaluateTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_evaluate", {
      description:
        "Evaluate JavaScript in the page and return `{result}` (JSON-serializable values).",
      parameters: PreviewAutomationEvaluateInputSchema,
      success: PreviewAutomationEvaluateResultSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Run JavaScript"),
  ),
);

export const BrowserResizeTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_resize", {
      description:
        "Set CSS viewport size (and optional `mobile: true` for touch emulation). Pass null for both to refill the panel.",
      parameters: PreviewAutomationResizeInputSchema,
      success: PreviewAutomationStatusSchema,
      failure: PreviewAutomationErrorSchema,
    })
      .annotate(Tool.Title, "Resize the page")
      .annotate(Tool.Destructive, false),
  ),
);

export const BrowserSetAppearanceTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_set_appearance", {
      description:
        "Emulate the page's preferred light or dark color scheme without changing the Threadlines app theme.",
      parameters: PreviewAutomationSetAppearanceInputSchema,
      success: PreviewAutomationStatusSchema,
      failure: PreviewAutomationErrorSchema,
    })
      .annotate(Tool.Title, "Set page appearance")
      .annotate(Tool.Destructive, false),
  ),
);

export const BrowserDialogTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_dialog", {
      description:
        "Set the one-shot answer (`accept`, and optional `promptText`) for the next `confirm()` or `prompt()` dialog (or `beforeunload` on navigation) triggered by your next browser action. Without this, confirm and prompt dialogs are dismissed automatically and reported in `dialogs`.",
      parameters: PreviewAutomationDialogInputSchema,
      success: PreviewAutomationStatusSchema,
      failure: PreviewAutomationErrorSchema,
    })
      .annotate(Tool.Title, "Set next dialog response")
      .annotate(Tool.Destructive, false),
  ),
);

export const BrowserHistoryTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_history", {
      description: "Go `back`, `forward`, or `reload` (with optional `ignoreCache: true`).",
      parameters: PreviewAutomationHistoryInputSchema,
      success: PreviewAutomationStatusSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Navigate history"),
  ),
);

export const BrowserSelectTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_select", {
      description: "Select option `values` (by value or visible label) on a `<select>` element.",
      parameters: BrowserSelectParameters,
      success: PreviewAutomationActionStatusSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Select option"),
  ),
);

export const BrowserUploadTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_upload", {
      description:
        'Attach local `files` (from this workspace or thread page assets) to an `<input type="file">`.',
      parameters: BrowserUploadParameters,
      success: PreviewAutomationActionStatusSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Upload files"),
  ),
);

export const BrowserConsoleTool = loadedOnDemand(
  readsOnly(
    Tool.make("browser_console", {
      description: "Read console messages for a tab (filter by `level`, optional `limit`/`clear`).",
      parameters: PreviewAutomationConsoleInputSchema,
      success: PreviewAutomationConsoleResultSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Read console"),
  ),
);

export const BrowserNetworkTool = loadedOnDemand(
  readsOnly(
    Tool.make("browser_network", {
      description:
        "Read recent network requests (`filter`, `failedOnly`, `limit`), toggle opt-in body buffering (`captureBodies`), or read one local/same-origin text body (`requestId` + `includeBody: true`).",
      parameters: PreviewAutomationNetworkInputSchema,
      success: PreviewAutomationNetworkResultSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "Inspect network"),
  ),
);

export const BrowserServersTool = loadedOnDemand(
  readsOnly(
    Tool.make("browser_servers", {
      description:
        "List running local HTTP dev servers on this machine, ranked with this thread's worktree first (URL, port, title, branch, match).",
      success: PreviewAutomationServersResultSchema,
      failure: PreviewAutomationErrorSchema,
    }).annotate(Tool.Title, "List local servers"),
  ),
);

/**
 * Everything except the screenshot.
 *
 * The screenshot is registered by hand rather than through the toolkit,
 * because a toolkit puts a tool's result in `structuredContent` and a picture
 * in a JSON string is a picture nobody can see. See McpHttpServer.
 */
export const BrowserStandardToolkit = Toolkit.make(
  BrowserRecordingStartTool,
  BrowserRecordingStopTool,
  BrowserSnapshotTool,
  BrowserStatusTool,
  BrowserTabsTool,
  BrowserOpenTabTool,
  BrowserCloseTabTool,
  BrowserSelectTabTool,
  BrowserNavigateTool,
  BrowserHistoryTool,
  BrowserClickTool,
  BrowserMoveTool,
  BrowserDragTool,
  BrowserTypeTool,
  BrowserSelectTool,
  BrowserUploadTool,
  BrowserPressTool,
  BrowserScrollTool,
  BrowserWaitForTool,
  BrowserEvaluateTool,
  BrowserResizeTool,
  BrowserSetAppearanceTool,
  BrowserDialogTool,
  BrowserConsoleTool,
  BrowserNetworkTool,
  BrowserServersTool,
);

/** On its own, so it can answer with an image instead of a description of one. */
export const BrowserScreenshotToolkit = Toolkit.make(BrowserScreenshotTool);
