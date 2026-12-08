/**
 * The page tools, `show_page` and `preview_page` (docs/agent-pages.md),
 * served at `/mcp/pages` by McpPagesServer.
 */
import {
  AGENT_PAGE_COLUMN_WIDTH,
  AGENT_PAGE_INLINE_RULES,
  AGENT_PAGE_MAX_HEIGHT,
  AGENT_PAGE_MAX_TITLE_LENGTH,
  AGENT_PAGE_MIN_HEIGHT,
  AGENT_PAGE_PREVIEW_TOOL_NAME,
  AGENT_PAGE_SHOW_TOOL_NAME,
} from "@threadlines/shared/agentPages";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { DEFERRED_TOOL_CALL_NAME, DEFERRED_TOOL_HELP_NAME } from "./deferredToolDispatch.ts";
import {
  THEME_FIND_VSCODE_TOOL_NAME,
  THEME_PREVIEW_TOOL_NAME,
  THEME_SHOW_TOOL_NAME,
} from "./themeTools.ts";
import { loadedUpFront } from "./toolLoading.ts";

/** How the tools are namespaced to a provider: `mcp__threadlines_pages__show_page`. */
export const PAGES_MCP_SERVER_NAME = "threadlines_pages";

/**
 * The endpoint's tools as Claude names them, for its allow list: the page
 * tools and the theme tools beside them, none of which asks.
 */
export const CLAUDE_PAGE_TOOL_IDS = [
  `mcp__${PAGES_MCP_SERVER_NAME}__${AGENT_PAGE_SHOW_TOOL_NAME}`,
  `mcp__${PAGES_MCP_SERVER_NAME}__${AGENT_PAGE_PREVIEW_TOOL_NAME}`,
  `mcp__${PAGES_MCP_SERVER_NAME}__${THEME_SHOW_TOOL_NAME}`,
  `mcp__${PAGES_MCP_SERVER_NAME}__${THEME_PREVIEW_TOOL_NAME}`,
  `mcp__${PAGES_MCP_SERVER_NAME}__${THEME_FIND_VSCODE_TOOL_NAME}`,
] as const;

// The page itself: show_page takes one of html, markdown, path, or previewId;
// preview_page takes one of html, markdown, or path (or guide: true).
const Html = Schema.String.annotate({
  description: "Self-contained HTML.",
});
const Markdown = Schema.String.annotate({
  description: "GFM Markdown.",
});
const PagePath = Schema.String.annotate({
  description: "Absolute .html or .md path in the page assets folder.",
});

export const ShowPageParameters = Schema.Struct({
  title: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(AGENT_PAGE_MAX_TITLE_LENGTH),
  ).annotate({ description: "Short page title." }),
  html: Schema.optionalKey(Html),
  markdown: Schema.optionalKey(Markdown),
  path: Schema.optionalKey(PagePath),
  previewId: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "previewId from preview_page to publish that exact preview without resending HTML.",
    }),
  ),
  height: Schema.optionalKey(
    Schema.Int.annotate({
      description: `Frame height (${AGENT_PAGE_MIN_HEIGHT}-${AGENT_PAGE_MAX_HEIGHT}px); omit to auto-fit.`,
    }),
  ),
  pageId: Schema.optionalKey(
    Schema.String.annotate({
      description: "Existing pageId to update.",
    }),
  ),
  icon: Schema.optionalKey(
    Schema.String.annotate({
      description: "chart, table, diagram, mockup, or doc.",
    }),
  ),
});

export const ShowPageResult = Schema.Struct({
  outcome: Schema.Literals(["shown", "off", "not_allowed", "refused", "failed"]),
  pageId: Schema.optional(Schema.String),
  version: Schema.optional(Schema.Number),
  message: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
});

export const PreviewPageParameters = Schema.Struct({
  html: Schema.optionalKey(Html),
  markdown: Schema.optionalKey(Markdown),
  path: Schema.optionalKey(PagePath),
  width: Schema.optionalKey(
    Schema.Int.annotate({
      description: `Width 240-1600px (default ${AGENT_PAGE_COLUMN_WIDTH}; ~300 phone).`,
    }),
  ),
  appearance: Schema.optionalKey(Schema.Literals(["dark", "light"])),
  guide: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: "Return full layout, theme CSS vars, CDN, and image rules without rendering.",
    }),
  ),
});

// Read-only in the MCP sense: a page shows in the caller's own thread and
// touches no workspace, so plan mode and read-only sandboxes can use it.
export const ShowPageTool = loadedUpFront(
  Tool.make(AGENT_PAGE_SHOW_TOOL_NAME, {
    description: `Show an HTML or Markdown page inline above your reply (chart, table, diagram, interactive mockup, or doc). Call before replying and don't restate it. Check with preview_page first, then pass its previewId (or path) to avoid resending HTML. ${AGENT_PAGE_INLINE_RULES} Call preview_page({ guide: true }) for the CDN allowlist and image rules.`,
    parameters: ShowPageParameters,
    success: ShowPageResult,
  })
    .annotate(Tool.Title, "Show a page")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false),
);

export const PreviewPageTool = loadedUpFront(
  Tool.make(AGENT_PAGE_PREVIEW_TOOL_NAME, {
    description:
      "Render an HTML/Markdown page (inline or via path in the page assets folder) and return a PNG screenshot, contentHeight, console output, and a previewId to pass to show_page. Call preview_page({ guide: true }) for full CSS theme vars, CDN allowlist, layout, and image rules.",
    parameters: PreviewPageParameters,
    success: Schema.Struct({}),
  })
    .annotate(Tool.Title, "Preview a page")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
);

/**
 * The short note a provider gets at session start: that pages exist, and
 * where this thread's page images go. The rules are in the tool descriptions.
 */
export function buildAgentPageInstructions(input: {
  readonly assetsDir: string;
  /**
   * How to find the folder, for a provider whose harness already lists it,
   * in place of its path. The path holds the thread's id; in Claude Code's
   * system prompt it made the prompt differ thread to thread, so nothing
   * after it could be read back from the prompt cache.
   */
  readonly assetsDirListedAs?: string;
  /** What precedes each page tool's name for this provider. */
  readonly toolPrefix?: string;
  /** True when deferred theme tools live behind `tool_help` and `tool_call` on this endpoint. */
  readonly compactDeferredTools?: boolean;
  /** This provider's own way of showing visuals, which Threadlines does not display. */
  readonly rival?: string;
}): string {
  const prefix = input.toolPrefix ?? `mcp__${PAGES_MCP_SERVER_NAME}__`;
  const themeLine =
    input.compactDeferredTools === true
      ? `When the user wants Threadlines itself to look different (a theme: colors, fonts, live art behind the app), inspect and run \`${THEME_PREVIEW_TOOL_NAME}\`, \`${THEME_SHOW_TOOL_NAME}\`, or \`${THEME_FIND_VSCODE_TOOL_NAME}\` via \`${prefix}${DEFERRED_TOOL_HELP_NAME}\` and \`${prefix}${DEFERRED_TOOL_CALL_NAME}\`; theme files go in the same folder.`
      : `When the user wants Threadlines itself to look different (a theme: colors, fonts, live art behind the app), make it with \`${prefix}${THEME_PREVIEW_TOOL_NAME}\` and offer it with \`${prefix}${THEME_SHOW_TOOL_NAME}\`; theme files go in the same folder.`;
  return `<threadlines_pages>
When a chart, table, diagram, image collage, interactive UI mockup, or data comparison says more than prose, show it inline with \`${prefix}${AGENT_PAGE_SHOW_TOOL_NAME}\` (check it first with \`${prefix}${AGENT_PAGE_PREVIEW_TOOL_NAME}\`, then pass the returned \`previewId\` or file \`path\`). Do not write an HTML file for the user to open or start a local server for an inline visual. If the user asks for an image file to post or share elsewhere, save a PNG and share its path instead.${input.rival !== undefined ? ` ${input.rival}` : ""} Local images and saved page files for \`path\` go in ${input.assetsDirListedAs ?? input.assetsDir}; reference them by absolute path.
${themeLine}
</threadlines_pages>`;
}

/** Claude Code's own publishing tools, which put a page on claude.ai. */
export const CLAUDE_ARTIFACT_TOOL_NAME = "Artifact";
export const CLAUDE_ARTIFACT_TOOL_NAMES = [
  CLAUDE_ARTIFACT_TOOL_NAME,
  "ArtifactComments",
  "ArtifactData",
] as const;

/** Environment that turns the Artifact tool on for an SDK session, without opening a browser tab per publish. */
export const CLAUDE_ARTIFACT_ENVIRONMENT = {
  CLAUDE_CODE_ARTIFACT: "1",
  CLAUDE_CODE_ARTIFACT_AUTO_OPEN: "0",
} as const;

/**
 * What a Claude session with artifacts on is told: `show_page` stays the
 * default, and a publish needs no second page (docs/agent-pages.md).
 */
export const CLAUDE_ARTIFACT_INSTRUCTIONS = `<threadlines_artifacts>
Your ${CLAUDE_ARTIFACT_TOOL_NAME} tool is on. It uploads a page to claude.ai, so use it only when the user asks for an artifact, or for a page they can open or share on claude.ai. Threadlines then shows the file you published in the chat as a page, with its claude.ai link, so do not also show it with \`mcp__${PAGES_MCP_SERVER_NAME}__${AGENT_PAGE_SHOW_TOOL_NAME}\`. Every other page goes through \`mcp__${PAGES_MCP_SERVER_NAME}__${AGENT_PAGE_SHOW_TOOL_NAME}\`, which keeps it on this computer.
</threadlines_artifacts>`;

/**
 * Environment that keeps the Artifact tool off, even when Threadlines itself
 * was started with it switched on: the setting is what decides.
 */
export const CLAUDE_ARTIFACT_OFF_ENVIRONMENT = {
  CLAUDE_CODE_ARTIFACT: "0",
} as const;

/** What Claude is told when it tries to publish after artifacts were turned off. */
export const CLAUDE_ARTIFACTS_OFF_REASON = `Claude artifacts are turned off in this Threadlines, so nothing was uploaded. Show the page with mcp__${PAGES_MCP_SERVER_NAME}__${AGENT_PAGE_SHOW_TOOL_NAME} instead, and don't try again.`;

/**
 * Codex's Visualize plugin claims "visualize" and in-conversation visuals
 * for itself, and its output is a reference only OpenAI's app draws.
 */
export const CODEX_PAGE_RIVAL =
  "Do not use the Visualize skill or write visualize{...} references for this; Threadlines does not display them.";
