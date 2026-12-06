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
  PreviewAutomationDialogInputSchema,
  PreviewAutomationEmptyInputSchema,
  PreviewAutomationErrorSchema,
  PreviewAutomationEvaluateInputSchema,
  PreviewAutomationEvaluateResultSchema,
  PreviewAutomationNavigateInputSchema,
  PreviewAutomationOpenTabInputSchema,
  PreviewAutomationPressInputSchema,
  PreviewAutomationResizeInputSchema,
  PreviewAutomationScreenshotSchema,
  PreviewAutomationSelectTabInputSchema,
  PreviewAutomationSetAppearanceInputSchema,
  PreviewAutomationSnapshotSchema,
  PreviewAutomationStatusSchema,
  PreviewAutomationTabsSchema,
} from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";
import { loadedOnDemand } from "./toolLoading.ts";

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

/** Everything here reaches out of the machine and into a live page. */
const pageTool = <T extends Tool.Any>(tool: T): T => tool.annotate(Tool.OpenWorld, true) as T;

const readsOnly = <T extends Tool.Any>(tool: T): T =>
  pageTool(tool).annotate(Tool.Readonly, true).annotate(Tool.Destructive, false) as T;

const changesThePage = <T extends Tool.Any>(tool: T): T =>
  pageTool(tool).annotate(Tool.Readonly, false).annotate(Tool.Destructive, true) as T;

export const BrowserSnapshotTool = readsOnly(
  Tool.make("browser_snapshot", {
    description:
      "Read the open page as an accessibility tree with `[ref=eN]` (iframes nested, e.g. `f2e7`), plus URL, title, console output, and failed requests. Call before acting; prefer `ref`, or use a Playwright `locator` when a ref isn't enough.",
    parameters: PreviewAutomationEmptyInputSchema,
    success: PreviewAutomationSnapshotSchema,
    failure: PreviewAutomationErrorSchema,
  }).annotate(Tool.Title, "Read the page"),
);

export const BrowserScreenshotTool = readsOnly(
  Tool.make("browser_screenshot", {
    description:
      "Capture what the browser panel looks like visually (layout, spacing, color). Use browser_snapshot instead to act on elements or read console errors.",
    parameters: PreviewAutomationEmptyInputSchema,
    success: PreviewAutomationScreenshotSchema,
    failure: PreviewAutomationErrorSchema,
  }).annotate(Tool.Title, "Look at the page"),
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

export const BrowserOpenTabTool = loadedOnDemand(
  changesThePage(
    Tool.make("browser_open_tab", {
      description:
        "Create a tab owned by this agent and pin future actions to it. Optional URL loads immediately (non-local sites may ask the user). Set background true to leave the user's visible tab alone.",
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

export const BrowserNavigateTool = changesThePage(
  Tool.make("browser_navigate", {
    description:
      "Navigate the browser tab to a URL. Local/private addresses load immediately; external sites may wait up to 5 minutes for user approval.",
    parameters: PreviewAutomationNavigateInputSchema,
    success: PreviewAutomationStatusSchema,
    failure: PreviewAutomationErrorSchema,
  }).annotate(Tool.Title, "Go to a page"),
);

export const BrowserClickTool = changesThePage(
  Tool.make("browser_click", {
    description:
      'Click an element and return updated page state. Prefer `ref` from browser_snapshot; `locator` takes a strict Playwright locator (e.g. `internal:role=button[name="Save"i]`), `selector` is CSS, `text` matches visible text (searches page then frames). Do not retry a succeeded destructive click. New tabs appear in `openedTabs` (use browser_select_tab); sign-in pop-ups appear in `openedWindows` (ask the user to complete them). Intercepted `alert`/`confirm`/`prompt` dialogs appear in `dialogs` (call browser_dialog before retrying to accept a confirm or answer a prompt).',
    parameters: BrowserClickParameters,
    success: PreviewAutomationActionStatusSchema,
    failure: PreviewAutomationErrorSchema,
  }).annotate(Tool.Title, "Click"),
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

export const BrowserTypeTool = changesThePage(
  Tool.make("browser_type", {
    description:
      "Click and type into a text field (`clear` replaces existing text, `submit` presses Enter). Fails if the target does not accept text.",
    parameters: BrowserTypeParameters,
    success: PreviewAutomationActionStatusSchema,
    failure: PreviewAutomationErrorSchema,
  }).annotate(Tool.Title, "Type"),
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
        "Set CSS viewport size to inspect responsive layouts (panel scales to fit). Pass null for both to refill the panel.",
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

/**
 * Everything except the screenshot.
 *
 * The screenshot is registered by hand rather than through the toolkit,
 * because a toolkit puts a tool's result in `structuredContent` and a picture
 * in a JSON string is a picture nobody can see. See McpHttpServer.
 */
export const BrowserStandardToolkit = Toolkit.make(
  BrowserSnapshotTool,
  BrowserStatusTool,
  BrowserTabsTool,
  BrowserOpenTabTool,
  BrowserCloseTabTool,
  BrowserSelectTabTool,
  BrowserNavigateTool,
  BrowserClickTool,
  BrowserMoveTool,
  BrowserDragTool,
  BrowserTypeTool,
  BrowserPressTool,
  BrowserScrollTool,
  BrowserWaitForTool,
  BrowserEvaluateTool,
  BrowserResizeTool,
  BrowserSetAppearanceTool,
  BrowserDialogTool,
);

/** On its own, so it can answer with an image instead of a description of one. */
export const BrowserScreenshotToolkit = Toolkit.make(BrowserScreenshotTool);
