/**
 * Native macOS computer-use and zero-extension real Chrome MCP tools
 * (`docs/design/native-computer-use-and-chrome.md`), served at `/mcp/computer`
 * by `McpComputerServer`.
 *
 * Kept small and orthogonal to `threadlines_browser` (built-in dev preview panel)
 * and `threadlines_device` (mobile simulators).
 */
import {
  ChromeClickToolInput,
  ChromeConnectToolInput,
  ChromeNavigateToolInput,
  ChromeOpenTabToolInput,
  ChromePressToolInput,
  ChromeReleaseToolInput,
  ChromeScreenshotToolInput,
  ChromeScrollToolInput,
  ChromeSelectToolInput,
  ChromeSnapshotToolInput,
  ChromeStatusToolInput,
  ChromeTypeToolInput,
  WindowsAppsToolInput,
  WindowsLaunchInput,
  WindowsActionInputs,
  ComputerAppsToolInput,
  ComputerAppToolInput,
  ComputerClickToolInput,
  ComputerDragToolInput,
  ComputerPressToolInput,
  ComputerScreenshotToolInput,
  ComputerScrollToolInput,
  ComputerSnapshotToolInput,
  ComputerTypeToolInput,
} from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import {
  enabledUnixTool,
  enabledWindowsTool,
  providerUnixComputerTools,
  providerWindowsTools,
  type UnixComputerTools,
  type WindowsTools,
} from "../computerUse/platform.ts";
import { loadedOnDemand, loadedUpFront } from "./toolLoading.ts";

export const COMPUTER_MCP_SERVER_NAME = "threadlines_computer";

export const COMPUTER_APPS_TOOL_NAME = "computer_apps";
export const COMPUTER_SNAPSHOT_TOOL_NAME = "computer_snapshot";
export const COMPUTER_SCREENSHOT_TOOL_NAME = "computer_screenshot";
export const COMPUTER_CLICK_TOOL_NAME = "computer_click";
export const COMPUTER_TYPE_TOOL_NAME = "computer_type";
export const COMPUTER_PRESS_TOOL_NAME = "computer_press";
export const COMPUTER_DRAG_TOOL_NAME = "computer_drag";
export const COMPUTER_SCROLL_TOOL_NAME = "computer_scroll";
export const COMPUTER_APP_TOOL_NAME = "computer_app";

export const CHROME_CONNECT_TOOL_NAME = "chrome_connect";
export const CHROME_OPEN_TAB_TOOL_NAME = "chrome_open_tab";
export const CHROME_NAVIGATE_TOOL_NAME = "chrome_navigate";
export const CHROME_STATUS_TOOL_NAME = "chrome_status";
export const CHROME_SNAPSHOT_TOOL_NAME = "chrome_snapshot";
export const CHROME_SCREENSHOT_TOOL_NAME = "chrome_screenshot";
export const CHROME_CLICK_TOOL_NAME = "chrome_click";
export const CHROME_TYPE_TOOL_NAME = "chrome_type";
export const CHROME_PRESS_TOOL_NAME = "chrome_press";
export const CHROME_SCROLL_TOOL_NAME = "chrome_scroll";
export const CHROME_SELECT_TOOL_NAME = "chrome_select";
export const CHROME_RELEASE_TOOL_NAME = "chrome_release";

export const COMPUTER_TOOL_NAMES = [
  COMPUTER_APPS_TOOL_NAME,
  COMPUTER_SNAPSHOT_TOOL_NAME,
  COMPUTER_SCREENSHOT_TOOL_NAME,
  COMPUTER_CLICK_TOOL_NAME,
  COMPUTER_TYPE_TOOL_NAME,
  COMPUTER_PRESS_TOOL_NAME,
  COMPUTER_DRAG_TOOL_NAME,
  COMPUTER_SCROLL_TOOL_NAME,
  COMPUTER_APP_TOOL_NAME,
  CHROME_CONNECT_TOOL_NAME,
  CHROME_OPEN_TAB_TOOL_NAME,
  CHROME_NAVIGATE_TOOL_NAME,
  CHROME_STATUS_TOOL_NAME,
  CHROME_SNAPSHOT_TOOL_NAME,
  CHROME_SCREENSHOT_TOOL_NAME,
  CHROME_CLICK_TOOL_NAME,
  CHROME_TYPE_TOOL_NAME,
  CHROME_PRESS_TOOL_NAME,
  CHROME_SCROLL_TOOL_NAME,
  CHROME_SELECT_TOOL_NAME,
  CHROME_RELEASE_TOOL_NAME,
] as const;

export function claudeComputerToolIds(
  platform: NodeJS.Platform = process.platform,
  flags = providerWindowsTools(),
  unixFlags: UnixComputerTools = providerUnixComputerTools(platform),
) {
  return COMPUTER_TOOL_NAMES.filter((name) =>
    platform === "win32"
      ? enabledWindowsTool(name, flags)
      : enabledUnixTool(name, {
          browser: unixFlags.browser,
          nativeApps: platform === "darwin" && unixFlags.nativeApps,
        }),
  ).map((name) => `mcp__${COMPUTER_MCP_SERVER_NAME}__${name}`);
}
const GenericResult = Schema.Record(Schema.String, Schema.Unknown);

export const ComputerAppsTool = loadedUpFront(
  Tool.make(COMPUTER_APPS_TOOL_NAME, {
    description:
      "List running macOS apps (appName, bundleId, pid, windowCount, approved). Window titles, windowIds, and bounds are returned only for apps approved in this thread.",
    parameters: ComputerAppsToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "List Mac apps")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
);

export const ComputerSnapshotTool = loadedUpFront(
  Tool.make(COMPUTER_SNAPSHOT_TOOL_NAME, {
    description:
      "Read an approved macOS window's Accessibility tree with [ref=eN] and snapshotId. Pass ocr=true for canvas or PDF apps using Apple Vision OCR.",
    parameters: Schema.Struct({ ...ComputerSnapshotToolInput.fields, windowId: Schema.Int }),
    success: GenericResult,
  })
    .annotate(Tool.Title, "Snapshot Mac window")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, true),
);

export const ComputerScreenshotTool = loadedOnDemand(
  Tool.make(COMPUTER_SCREENSHOT_TOOL_NAME, {
    description:
      "Capture one approved macOS window (or a logical-point crop inside it) via ScreenCaptureKit, excluding overlapping windows and scaled 1:1 to logical screen points.",
    parameters: Schema.Struct({ ...ComputerScreenshotToolInput.fields, windowId: Schema.Int }),
    success: GenericResult,
  })
    .annotate(Tool.Title, "Screenshot Mac window")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, true),
);

export const ComputerClickTool = loadedOnDemand(
  Tool.make(COMPUTER_CLICK_TOOL_NAME, {
    description:
      "Click, double-click, or right-click an approved Mac window by ref + snapshotId (prefers non-blocking background AXPress) or window-relative {x, y}.",
    parameters: ComputerClickToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Click in Mac app")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

export const ComputerTypeTool = loadedOnDemand(
  Tool.make(COMPUTER_TYPE_TOOL_NAME, {
    description:
      "Type text into an approved Mac window ref + snapshotId or focused field. clear=false inserts at the caret without wiping drafts; clear=true replaces the field.",
    parameters: ComputerTypeToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Type in Mac app")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

export const ComputerPressTool = loadedOnDemand(
  Tool.make(COMPUTER_PRESS_TOOL_NAME, {
    description:
      "Press a key or keyboard shortcut (such as Enter, Escape, Tab, or Meta+k) inside an approved Mac window after verifying frontmost focus.",
    parameters: ComputerPressToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Press key in Mac app")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

export const ComputerDragTool = loadedOnDemand(
  Tool.make(COMPUTER_DRAG_TOOL_NAME, {
    description: "Drag between two window-relative logical points inside an approved Mac window.",
    parameters: ComputerDragToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Drag in Mac app")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

export const ComputerScrollTool = loadedOnDemand(
  Tool.make(COMPUTER_SCROLL_TOOL_NAME, {
    description: "Scroll inside an approved Mac window.",
    parameters: ComputerScrollToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Scroll Mac window")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

export const ComputerAppTool = loadedOnDemand(
  Tool.make(COMPUTER_APP_TOOL_NAME, {
    description:
      "Launch an approved Mac app, focus/move/resize one of its windows, or invoke a native menu bar item (such as ['File', 'Export...']).",
    parameters: ComputerAppToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Control Mac app window or menu")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

export const ChromeConnectTool = loadedUpFront(
  Tool.make(CHROME_CONNECT_TOOL_NAME, {
    description:
      "Only when the user asks for their real Chrome/Brave/Edge browser, refers to a tab already open there, or hits a sign-in, passkey, or extension wall in threadlines_browser: share one open tab from their real browser. Always allow selects the active or only eligible tab; otherwise the user picks. Returns a single-tab grantId.",
    parameters: ChromeConnectToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Connect to real Chrome tab")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

export const ChromeOpenTabTool = loadedOnDemand(
  Tool.make(CHROME_OPEN_TAB_TOOL_NAME, {
    description:
      "Only when the user asks to open a URL in their real Chrome/Brave/Edge browser, when threadlines_browser cannot handle a site's existing session, passkey, or extension, or when moving to another origin from an active Chrome grant: open an http or https URL in a new background tab in their real browser. Asks for approval unless Always allow is on. Default to threadlines_browser (browser_open_tab) for ordinary web pages. Returns a single-tab grantId locked to the destination origin.",
    parameters: ChromeOpenTabToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Open URL in real Chrome tab")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

export const ChromeNavigateTool = loadedOnDemand(
  Tool.make(CHROME_NAVIGATE_TOOL_NAME, {
    description:
      "Navigate an approved real Chrome tab to another URL on the exact same origin (scheme, host, and port) without asking for approval again. Advances documentGeneration; call chrome_snapshot before acting on the new page. Rejected for other origins (use chrome_open_tab instead).",
    parameters: ChromeNavigateToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Navigate real Chrome tab")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

export const ChromeStatusTool = loadedOnDemand(
  Tool.make(CHROME_STATUS_TOOL_NAME, {
    description:
      "Inspect the status, sanitized URL, documentGeneration, and pause state (such as SSO_POPUP_OPENED) of an approved real Chrome tab grant.",
    parameters: ChromeStatusToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Check real Chrome tab status")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
);

export const ChromeSnapshotTool = loadedUpFront(
  Tool.make(CHROME_SNAPSHOT_TOOL_NAME, {
    description:
      "Read the aria snapshot ([ref=eN]), documentGeneration, approved-origin console errors, and query-stripped failed requests of an approved real Chrome tab.",
    parameters: ChromeSnapshotToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Snapshot real Chrome tab")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, true),
);

export const ChromeScreenshotTool = loadedOnDemand(
  Tool.make(CHROME_SCREENSHOT_TOOL_NAME, {
    description:
      "Capture the viewport of an approved real Chrome tab as an image. Blocked automatically if cross-origin or sandboxed iframes are present.",
    parameters: ChromeScreenshotToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Screenshot real Chrome tab")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, true),
);

export const ChromeClickTool = loadedOnDemand(
  Tool.make(CHROME_CLICK_TOOL_NAME, {
    description:
      "Click an element ref (from chrome_snapshot) in an approved real Chrome tab without stealing focus. Requires expectedGeneration.",
    parameters: ChromeClickToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Click in real Chrome tab")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

export const ChromeTypeTool = loadedOnDemand(
  Tool.make(CHROME_TYPE_TOOL_NAME, {
    description:
      "Type text into an element ref in an approved real Chrome tab without stealing focus. Requires expectedGeneration.",
    parameters: ChromeTypeToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Type in real Chrome tab")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

export const ChromePressTool = loadedOnDemand(
  Tool.make(CHROME_PRESS_TOOL_NAME, {
    description: "Press a key or shortcut inside an approved real Chrome tab.",
    parameters: ChromePressToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Press key in real Chrome tab")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

export const ChromeScrollTool = loadedOnDemand(
  Tool.make(CHROME_SCROLL_TOOL_NAME, {
    description: "Scroll an approved real Chrome tab.",
    parameters: ChromeScrollToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Scroll real Chrome tab")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

export const ChromeSelectTool = loadedOnDemand(
  Tool.make(CHROME_SELECT_TOOL_NAME, {
    description:
      "Select option values on a visible <select> ref in an approved real Chrome tab. Requires expectedGeneration.",
    parameters: ChromeSelectToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Select option in real Chrome tab")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, true)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, true),
);

export const ChromeReleaseTool = loadedOnDemand(
  Tool.make(CHROME_RELEASE_TOOL_NAME, {
    description:
      "Release Threadlines' control of a shared real Chrome tab and detach cleanly without closing the tab.",
    parameters: ChromeReleaseToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "Release real Chrome tab")
    .annotate(Tool.Readonly, false)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
);

export const COMPUTER_TOOLS = [
  ComputerAppsTool,
  ComputerSnapshotTool,
  ComputerScreenshotTool,
  ComputerClickTool,
  ComputerTypeTool,
  ComputerPressTool,
  ComputerDragTool,
  ComputerScrollTool,
  ComputerAppTool,
  ChromeConnectTool,
  ChromeOpenTabTool,
  ChromeNavigateTool,
  ChromeStatusTool,
  ChromeSnapshotTool,
  ChromeScreenshotTool,
  ChromeClickTool,
  ChromeTypeTool,
  ChromePressTool,
  ChromeScrollTool,
  ChromeSelectTool,
  ChromeReleaseTool,
];

const pickerHelp =
  "Pass a listed windowId for apps with multiple windows. Reuse windowId and grantId across approved actions and reads on that window.";
const windowsActionTarget = {
  bundleId: ComputerClickToolInput.fields.bundleId,
  pid: Schema.Int,
  windowId: Schema.Int,
  ref: Schema.NonEmptyString,
  snapshotId: Schema.NonEmptyString,
  grantId: ComputerClickToolInput.fields.grantId,
};
const interactionHelp =
  " Use a fresh eN control ref. Reuse the grantId for this approved window. Inspect after acting and never replay an uncertain action.";
const foregroundDescriptions = {
  click: "Click a ref in the background. Foreground allows a point, right-click or double-click.",
  type: "Fill empty fields in the background without clicking first. After success, reuse the snapshotId for untouched eN refs. Foreground inserts at the focused caret. Use clear=true only to replace text. No submit or control characters.",
  scroll:
    "Scroll by ref in the background. Foreground accepts a point or ref and one signed delta up to 1200.",
  press:
    "Press Enter, Tab, Shift+Tab, Space, Escape, Backspace, Delete, Home, End, Left, Right, Up, Down, PageUp or PageDown on the focused ref.",
  drag: "Drag between two points in one window.",
  app: "Focus or restore an existing approved window. Cannot launch or quit an app.",
};
const windowsForegroundTools = Object.entries(WindowsActionInputs).map(([action, parameters]) =>
  loadedOnDemand(
    Tool.make(`computer_${action}`, {
      description:
        foregroundDescriptions[action as keyof typeof foregroundDescriptions] +
        " Reuse the window grantId. Foreground requires mode=foreground and local approval. Never auto-escalate or replay." +
        (["click", "type", "scroll"].includes(action)
          ? " Background requires a fresh eN ref."
          : "") +
        (["click", "scroll", "drag"].includes(action)
          ? " For points use snapshotId with window coordinates or frameId with screenshot pixels."
          : ""),
      parameters,
      success: GenericResult,
    })
      .annotate(Tool.Readonly, false)
      .annotate(Tool.Destructive, true)
      .annotate(Tool.Idempotent, false),
  ),
);
const windowsBackgroundTools = [
  loadedOnDemand(
    Tool.make(COMPUTER_CLICK_TOOL_NAME, {
      description: "Activate a Windows control once in the background." + interactionHelp,
      parameters: Schema.Struct(windowsActionTarget),
      success: GenericResult,
    })
      .annotate(Tool.Title, "Activate Windows control")
      .annotate(Tool.Readonly, false)
      .annotate(Tool.Destructive, true)
      .annotate(Tool.Idempotent, false),
  ),
  loadedOnDemand(
    Tool.make(COMPUTER_TYPE_TOOL_NAME, {
      description:
        "Fill empty Windows fields in the background without clicking first. After success, reuse the grantId and snapshotId for untouched eN refs. Use clear=true only to replace text. Cannot submit. Never replay an uncertain action.",
      parameters: Schema.Struct({
        ...windowsActionTarget,
        text: Schema.String,
        clear: Schema.optionalKey(Schema.Boolean),
      }),
      success: GenericResult,
    })
      .annotate(Tool.Title, "Fill Windows field")
      .annotate(Tool.Readonly, false)
      .annotate(Tool.Destructive, true)
      .annotate(Tool.Idempotent, false),
  ),
  loadedOnDemand(
    Tool.make(COMPUTER_SCROLL_TOOL_NAME, {
      description:
        "Scroll a Windows control in the background. Use signed deltaX or deltaY. Magnitudes of 100 or more request a large step." +
        interactionHelp,
      parameters: Schema.Struct({
        ...windowsActionTarget,
        deltaX: ComputerScrollToolInput.fields.deltaX,
        deltaY: ComputerScrollToolInput.fields.deltaY,
      }),
      success: GenericResult,
    })
      .annotate(Tool.Title, "Scroll Windows control")
      .annotate(Tool.Readonly, false)
      .annotate(Tool.Idempotent, false),
  ),
];
const launchApps = loadedUpFront(
  Tool.make(COMPUTER_APPS_TOOL_NAME, {
    description:
      "List running Windows apps. Set includeInstalled=true and optional query to find signed apps and launchIds.",
    parameters: WindowsAppsToolInput,
    success: GenericResult,
  })
    .annotate(Tool.Title, "List Windows apps")
    .annotate(Tool.Readonly, true),
);
const windowsAppTool = ({ launch, foreground, interaction }: WindowsTools) =>
  loadedOnDemand(
    Tool.make(COMPUTER_APP_TOOL_NAME, {
      description: [
        interaction && "Choose a background menuPath such as ['View','Refresh'] with action=menu.",
        foreground && "Focus or restore with mode=foreground.",
        (interaction || foreground) && "Use bundleId, pid, windowId and grantId.",
        launch && "Launch signed apps by launchId only. Local thread approval covers relaunches.",
      ]
        .filter(Boolean)
        .join(" "),
      parameters:
        !interaction && !foreground
          ? WindowsLaunchInput
          : Schema.Struct({
              action: Schema.Literals([
                ...(interaction ? ["menu"] : []),
                ...(foreground ? ["focus", "restore"] : []),
                ...(launch ? ["launch"] : []),
              ]),
              ...(launch
                ? {
                    launchId: Schema.optionalKey(Schema.NonEmptyString),
                    reason: WindowsLaunchInput.fields.reason,
                  }
                : {}),
              bundleId: launch ? Schema.optionalKey(Schema.NonEmptyString) : Schema.NonEmptyString,
              pid: launch ? Schema.optionalKey(Schema.Int) : Schema.Int,
              windowId: launch ? Schema.optionalKey(Schema.Int) : Schema.Int,
              grantId: WindowsActionInputs.app.fields.grantId,
              ...(interaction ? { menuPath: WindowsActionInputs.app.fields.menuPath } : {}),
              ...(foreground ? { mode: WindowsActionInputs.app.fields.mode } : {}),
            }),
      success: GenericResult,
    })
      .annotate(Tool.Readonly, false)
      .annotate(Tool.Destructive, true)
      .annotate(Tool.Idempotent, false),
  );
const windowsInspectionTools = [
  loadedUpFront(
    Tool.make(COMPUTER_APPS_TOOL_NAME, {
      description:
        "List running Windows apps with their app identifier, PID, publisher and window count. Always allowed apps include eligible windows and IDs.",
      parameters: ComputerAppsToolInput,
      success: GenericResult,
    })
      .annotate(Tool.Title, "List Windows apps")
      .annotate(Tool.Readonly, true),
  ),
  loadedUpFront(
    Tool.make(COMPUTER_SNAPSHOT_TOOL_NAME, {
      description:
        "Read Windows UI Automation controls. Set ocr=true for WebView2, Electron, canvas or PDF text. In the host or verified WebView2 panes, use foreground click or scroll with the latest ocrItems refs (tN) or points. Drag uses points. Other embedded processes are read-only. " +
        pickerHelp,
      parameters: ComputerSnapshotToolInput,
      success: GenericResult,
    })
      .annotate(Tool.Title, "Read Windows controls")
      .annotate(Tool.Readonly, true),
  ),
  loadedOnDemand(
    Tool.make(COMPUTER_SCREENSHOT_TOOL_NAME, {
      description: "Capture one approved Windows window. " + pickerHelp,
      parameters: ComputerScreenshotToolInput,
      success: GenericResult,
    })
      .annotate(Tool.Title, "Capture Windows window")
      .annotate(Tool.Readonly, true),
  ),
];
export function computerToolsForPlatform(
  platform: NodeJS.Platform,
  flags: WindowsTools = providerWindowsTools(),
  unixFlags: UnixComputerTools = providerUnixComputerTools(platform),
) {
  if (platform !== "win32") {
    const effective: UnixComputerTools = {
      browser: unixFlags.browser,
      nativeApps: platform === "darwin" && unixFlags.nativeApps,
    };
    return COMPUTER_TOOLS.filter((tool) => enabledUnixTool(tool.name, effective));
  }
  return [
    ...(flags.foreground ? windowsForegroundTools : windowsBackgroundTools).filter(
      (t) => t.name !== COMPUTER_APP_TOOL_NAME,
    ),
    ...windowsInspectionTools,
    windowsAppTool(flags),
    ...COMPUTER_TOOLS.filter((t) => t.name.startsWith("chrome_")),
  ]
    .filter((t) => enabledWindowsTool(t.name, flags))
    .map((t) => (flags.launch && t.name === COMPUTER_APPS_TOOL_NAME ? launchApps : t));
}
