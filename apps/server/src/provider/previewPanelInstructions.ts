/**
 * The browser panel, introduced to a model.
 *
 * Two jobs, in this order. First, sell it: an agent that needs to look at a web
 * page reaches for whatever browser it already knows -- Chrome DevTools,
 * Playwright, a bundled browser plugin -- unless its instructions say the panel
 * beside the chat is the one to use, and why. Second, disambiguate: Codex ships
 * a browser plugin whose skill claims the phrase "in-app browser" as one of its
 * own aliases and tells the model outright not to use external MCP browser
 * tools for it. Asked to click something "in our browser", the model followed
 * that skill, found no ChatGPT in-app browser, silently fell back to the user's
 * real Chrome, and reported on a signed-in personal session -- while telling
 * the user it was using the in-app browser. It was not being careless; it was
 * obeying a skill that had claimed the words.
 *
 * A tool description can do neither job. The model commits to a skill before
 * it reads the tool list, and Claude does not see MCP tool descriptions at all
 * until it searches for them. System-level text can, because developer-role
 * instructions outrank a skill file, which reaches the model as tool output.
 *
 * One body with the rivals named per provider, so every provider hears the same
 * story about the same panel. Kept short on purpose: every line here competes
 * with the user's actual task on every turn.
 */

interface PreviewPanelRivals {
  /** What the user does not mean by "the in-app browser", for this provider. */
  readonly notThePanel: string;
  /** The browser tooling this provider would otherwise reach for. */
  readonly doNotUse: string;
}

export type PreviewPanelProvider =
  | "claude"
  | "codex"
  | "cursor"
  | "opencode"
  | "muse"
  | "pi"
  | "antigravity";

const RIVALS: Record<PreviewPanelProvider, PreviewPanelRivals> = {
  claude: {
    notThePanel: "Claude in Chrome",
    doNotUse:
      "Do not use Claude in Chrome, the Chrome DevTools MCP tools, Playwright, or any other browser automation for the user's panel.",
  },
  codex: {
    notThePanel: "Codex's own in-app browser",
    doNotUse:
      "Do not use the Browser plugin, the Chrome plugin, or any other browser automation for the user's panel.",
  },
  cursor: {
    notThePanel: "Grok Build's built-in browser",
    doNotUse:
      "Do not use Chrome, Playwright, or any other browser automation for the user's panel.",
  },
  opencode: {
    notThePanel: "OpenCode's own browser tool",
    doNotUse:
      "Do not use OpenCode's browser tool, Playwright, or any other browser automation for the user's panel.",
  },
  muse: {
    notThePanel: "Muse Code's own web fetch or computer use",
    doNotUse:
      "Do not use web_fetch, computer use, Playwright, or any other browser automation for the user's panel.",
  },
  pi: {
    notThePanel: "a browser tool from a Pi extension or MCP server",
    doNotUse:
      "Do not use browser tools from other Pi extensions or MCP servers, Playwright, or any other browser automation for the user's panel.",
  },
  antigravity: {
    notThePanel: "Antigravity's built-in browser agent",
    doNotUse:
      "Do not use Antigravity's built-in browser tools, Chrome, Playwright, or any other browser automation for the user's panel.",
  },
};

/** How Claude and Codex name the browser tools: `mcp__<server>__<tool>`. */
const MCP_BROWSER_TOOL_PREFIX = "mcp__threadlines_browser__";

export function browserDemoInstructions(toolPrefix = MCP_BROWSER_TOOL_PREFIX): string {
  return `When you build a browser game or change gameplay, include a short gameplay video in your final reply even if the user didn't ask for one. Do the same for animations or timing changes in a local app. Use screenshots for static UI. For in-chat mockups, use the page tools when available. Never start a local server or open a browser tab to verify an inline mockup.

1. For a clip, open your own local preview with safe demo data using \`${toolPrefix}browser_open_tab\` with \`background: true\`. Record other sites only on explicit request.
2. Stage the scene, call \`${toolPrefix}browser_recording_start\`, play through the change, then call \`${toolPrefix}browser_recording_stop\` on the same tab. Aim for 5 to 12 seconds. Search for these tools if needed.
3. Paste the returned Markdown into your final reply so the user can play the clip in chat. If recording fails, explain why and use screenshots.`;
}

/**
 * `toolPrefix` is what precedes each browser tool's own name for this
 * provider; OpenCode names tools `<server>_<tool>` with a per-thread server.
 */
export function buildPreviewPanelInstructions(
  provider: PreviewPanelProvider,
  toolPrefix: string = MCP_BROWSER_TOOL_PREFIX,
): string {
  const rivals = RIVALS[provider];
  // Codex receives the demo steps as application context on coding turns.
  const demos = provider === "codex" ? "" : `${browserDemoInstructions(toolPrefix)}\n\n`;
  return `<threadlines_browser>
Use the Threadlines browser panel beside this chat to visit sites and test local apps and games. The user can watch, click and mark up pages there. Use it even if Playwright is installed.

${demos}Only the MCP tools \`${toolPrefix}*\` control the panel. Your first call opens it. Start with \`${toolPrefix}browser_snapshot\` for an open page or \`${toolPrefix}browser_navigate\` for a new address. Use a background tab to leave the user's tab alone. If a call reports no browser is connected, tell the user no Threadlines desktop app is connected before trying another browser.

When the user says "our browser", "the browser", "the in-app browser", "the preview", or "the page", they mean that panel. They do not mean Chrome, and they do not mean ${rivals.notThePanel}; those are different surfaces and none of them can see what the user is looking at.

${rivals.doNotUse} Use those only when the user explicitly asks for Chrome or for a browser outside Threadlines.
</threadlines_browser>`;
}

/** Appended to Claude's system prompt on every session. */
export const CLAUDE_PREVIEW_PANEL_INSTRUCTIONS = buildPreviewPanelInstructions("claude");

/** Appended to Codex's developer instructions on every turn. */
export const CODEX_PREVIEW_PANEL_DEVELOPER_INSTRUCTIONS = buildPreviewPanelInstructions("codex");
