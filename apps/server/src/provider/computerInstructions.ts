/**
 * Native Mac computer-use and real Chrome tools, introduced to a model
 * (docs/design/native-computer-use-and-chrome.md).
 *
 * Sent only to sessions started with `computerTools`. Sets a clear tier order
 * so models do not open native Mac automation or real Chrome when the built-in
 * dev preview panel already fits.
 */
import {
  providerUnixComputerTools,
  providerWindowsTools,
  type UnixComputerTools,
} from "../computerUse/platform.ts";
import { COMPUTER_MCP_SERVER_NAME } from "../mcp/computerTools.ts";

export function buildComputerInstructions(
  toolPrefix: string = `mcp__${COMPUTER_MCP_SERVER_NAME}__`,
  platform: NodeJS.Platform = process.platform,
  flags = providerWindowsTools(),
  unixFlags: UnixComputerTools = providerUnixComputerTools(platform),
): string {
  if (platform === "win32") {
    if (!flags.browser && !flags.inspection) return "";
    return `<threadlines_computer>
Default to the Threadlines browser panel for all web work, including external sites and sites that may need sign-in (it keeps its own persistent sign-ins).
${flags.browser ? `Use real Chrome, Edge or Brave only when the user asks for it, refers to an open tab there, or the browser panel cannot cross a login, passkey, or extension wall: call ${toolPrefix}chrome_connect to share an open tab or ${toolPrefix}chrome_open_tab for a new background tab, then ${toolPrefix}chrome_snapshot with the grantId. A URL or possible sign-in alone is not enough to use real Chrome.` : ""}
${flags.inspection ? `For read-only Windows inspection prefer ${toolPrefix}computer_apps, then ${toolPrefix}computer_snapshot or ${toolPrefix}computer_screenshot. Set ocr=true on snapshots for WebView2, Electron, canvas or PDF text. With mode="foreground" enabled, click or scroll by latest OCR ref (tN) or point, and drag between points. This includes verified WebView2 panes. Other embedded processes are read-only. Use a listed windowId or omit it for the picker. Reuse windowId and grantId across approved reads and actions.` : ""}
${flags.launch ? `Find signed Windows apps with ${toolPrefix}computer_apps(includeInstalled=true, query). Use ${toolPrefix}computer_app(action="launch", launchId). Local thread approval covers relaunches. Only reuse a grant if bound=true.` : ""}
${flags.inspection && flags.interaction ? `Prefer background ${toolPrefix}computer_click, ${toolPrefix}computer_type or ${toolPrefix}computer_scroll with windowId, snapshotId and an eN ref. Fill empty eN fields directly with ${toolPrefix}computer_type without clicking first. For menu commands prefer ${toolPrefix}computer_app(action="menu", menuPath=["View","Refresh"]). After successful background typing, reuse untouched eN refs with the same snapshotId. Refresh after other actions and before using points or OCR again. Never replay uncertain actions. Only clear=true replaces text.` : ""}
${flags.foreground ? `Windows foreground control requires mode="foreground" and window approval on the Windows PC. Use ${toolPrefix}computer_press for Enter or Tab, ${toolPrefix}computer_drag within one window, and ${toolPrefix}computer_app to focus or restore. Foreground pointer actions move the user's mouse. Never auto-escalate or retry after takeover, denial or uncertain input.` : ""}
Other computer tools remain available for unsupported tasks. Never retry denied, blocked or revoked access through another tool.
</threadlines_computer>`;
  }
  const showBrowser = unixFlags.browser;
  const showNative = platform === "darwin" && unixFlags.nativeApps;
  if (!showBrowser && !showNative) return "";
  const lines = [
    "When UI control is needed, prefer these Threadlines tools over generic computer use or browser plugins.",
    "1. Default to the Threadlines browser panel for all web work, including external sites, local apps, and sites that may need sign-in (it keeps its own persistent sign-ins).",
    ...(showBrowser
      ? [
          `2. Use real Chrome only when the user asks for Chrome, refers to a tab already open there, or the browser panel hits a login, passkey, or extension wall it cannot cross. A URL or possible sign-in alone is not a reason to use Chrome. Call \`${toolPrefix}chrome_connect\` to share an open tab (or \`${toolPrefix}chrome_open_tab\` for a specific URL), then \`${toolPrefix}chrome_snapshot\` with the grantId.`,
        ]
      : []),
    ...(showNative
      ? [
          `${showBrowser ? "3" : "2"}. For native Mac apps (never as a fallback for web pages), call \`${toolPrefix}computer_apps\`, then \`${toolPrefix}computer_snapshot\`.`,
        ]
      : []),
    "Never switch tools to bypass a denial.",
  ];
  return `<threadlines_computer>\n${lines.join("\n")}\n</threadlines_computer>`;
}
