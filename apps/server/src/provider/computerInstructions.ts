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
2. For signed-in sites, passkeys, or extensions in the user's real Chrome, call \`${toolPrefix}chrome_connect\` (share an open tab) or \`${toolPrefix}chrome_open_tab\` (open a URL in a new background tab).
3. For native Mac apps outside the browser, start with \`${toolPrefix}computer_apps\`, then inspect with \`${toolPrefix}computer_snapshot\`.
</threadlines_computer>`;
}
