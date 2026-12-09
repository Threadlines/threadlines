/**
 * Native Mac computer-use and real Chrome tools, introduced to a model
 * (docs/design/native-computer-use-and-chrome.md).
 *
 * Sent only to sessions started with `computerTools`. Sets a clear tier order
 * so models do not open native Mac automation or real Chrome when the built-in
 * dev preview panel already fits.
 */
import { COMPUTER_MCP_SERVER_NAME } from "../mcp/computerTools.ts";

export function buildComputerInstructions(
  toolPrefix: string = `mcp__${COMPUTER_MCP_SERVER_NAME}__`,
): string {
  return `<threadlines_computer>
Use the right control tier for the job:
1. For localhost dev servers, previews, and ordinary web inspection, use the built-in \`threadlines_browser\` panel first.
2. When you need the user's real Chrome session (signed-in sites, passkeys, or extensions), call \`${toolPrefix}chrome_connect\` to let the user share one already-open tab or \`${toolPrefix}chrome_open_tab\` to ask to open a specific URL in a new background tab. Once approved, drive only that tab with \`${toolPrefix}chrome_navigate\` (same origin only; use \`${toolPrefix}chrome_open_tab\` for another origin), \`${toolPrefix}chrome_snapshot\`, \`${toolPrefix}chrome_screenshot\`, \`${toolPrefix}chrome_click\`, \`${toolPrefix}chrome_type\`, \`${toolPrefix}chrome_press\`, \`${toolPrefix}chrome_scroll\`, \`${toolPrefix}chrome_select\`, and \`${toolPrefix}chrome_release\`. Call \`${toolPrefix}chrome_release\` before ending your turn once you are finished with the tab unless the user asks you to keep watching it.
3. For native Mac apps outside the browser, start with \`${toolPrefix}computer_apps\`, then inspect with \`${toolPrefix}computer_snapshot\` (pass \`ocr: true\` for canvas apps) or \`${toolPrefix}computer_screenshot\`, and act with \`${toolPrefix}computer_click\`, \`${toolPrefix}computer_type\`, \`${toolPrefix}computer_press\`, \`${toolPrefix}computer_drag\`, \`${toolPrefix}computer_scroll\`, and \`${toolPrefix}computer_app\`. Prefer element refs from snapshots so actions run in the background without moving the user's cursor. If a call returns \`USER_TOOK_CONTROL\` or \`OUTCOME_UNKNOWN\`, stop and inspect before retrying.
</threadlines_computer>`;
}
