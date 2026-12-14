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
  if (process.platform === "win32") {
    return `<threadlines_computer>
Prefer the Threadlines browser panel for previews and ordinary browsing. For signed-in Chrome, Edge or Brave on Windows, use \`${toolPrefix}chrome_connect\` to share an open tab or \`${toolPrefix}chrome_open_tab\` for a new URL. Then call \`${toolPrefix}chrome_snapshot\` with the grantId. Prefer these tools over generic computer use.
</threadlines_computer>`;
  }
  return `<threadlines_computer>
When UI control is needed, prefer these Threadlines tools over generic computer use or browser plugins.
1. Use the Threadlines browser panel for previews and ordinary browsing.
2. For signed-in sites in real Chrome, passkeys or extensions, call \`${toolPrefix}chrome_connect\` to share an open tab or \`${toolPrefix}chrome_open_tab\` for a new tab at a known URL. Then call \`${toolPrefix}chrome_snapshot\` with the grantId.
3. For native Mac apps, call \`${toolPrefix}computer_apps\`, then \`${toolPrefix}computer_snapshot\`.
</threadlines_computer>`;
}
