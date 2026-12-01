/**
 * The theme tools, `preview_theme` and `show_theme`
 * (docs/design/custom-themes.md, "Agent tools"), served beside the page tools
 * at `/mcp/pages` by McpPagesServer. A theme an agent shows is a page of kind
 * `theme`: the chat draws it as a theme row with Try it.
 */
import { THEME_FILE_EXTENSION, THEME_FILE_FORMAT } from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { loadedOnDemand } from "./toolLoading.ts";

export const THEME_PREVIEW_TOOL_NAME = "preview_theme";
export const THEME_SHOW_TOOL_NAME = "show_theme";
export const THEME_FIND_VSCODE_TOOL_NAME = "find_vscode_theme";

const Theme = Schema.Record(Schema.String, Schema.Unknown).annotate({
  description: "Theme JSON object. Call preview_theme({ guide: true }) for the full schema.",
});
const ThemePath = Schema.String.annotate({
  description: "Or absolute path to a .threadlines-theme/.json file in the page assets folder.",
});

export const PreviewThemeParameters = Schema.Struct({
  theme: Schema.optionalKey(Theme),
  path: Schema.optionalKey(ThemePath),
  guide: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "Return full theme format, backdrop draw API, performance rules, and design guide without rendering.",
    }),
  ),
});

export const ShowThemeParameters = Schema.Struct({
  theme: Schema.optionalKey(Theme),
  path: Schema.optionalKey(ThemePath),
  pageId: Schema.optionalKey(
    Schema.String.annotate({
      description: "Existing pageId to update in place (same turn) or version (later turn).",
    }),
  ),
});

export const ShowThemeResult = Schema.Struct({
  outcome: Schema.Literals(["shown", "off", "not_allowed", "refused", "failed"]),
  pageId: Schema.optional(Schema.String),
  version: Schema.optional(Schema.Number),
  message: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
});

export const PreviewThemeTool = loadedOnDemand(
  Tool.make(THEME_PREVIEW_TOOL_NAME, {
    description: `Preview a Threadlines theme (desktop & phone screenshots, readability, art cost, console). Pass theme or path (${THEME_FILE_EXTENSION}). Minimal: {"format":"${THEME_FILE_FORMAT}","name":"...","base":"dark"|"light","colors":{"background":"#rrggbb","foreground":"#rrggbb","mutedForeground":"#rrggbb","accent":"#rrggbb","accentForeground":"#rrggbb"}}. Call preview_theme({ guide: true }) first for full schema and backdrop API.`,
    parameters: PreviewThemeParameters,
    success: Schema.Struct({}),
  })
    .annotate(Tool.Title, "Preview a theme")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, false),
);

// Read-only in the MCP sense, like show_page: the row shows in the caller's
// own thread, and nothing changes until the user tries and keeps the theme.
export const ShowThemeTool = loadedOnDemand(
  Tool.make(THEME_SHOW_TOOL_NAME, {
    description:
      "Offer a Threadlines theme row above your reply with a preview still and Try it button. Check with preview_theme first (failing readability is refused). Pass the same theme object or path you previewed. Don't redescribe the theme in your reply.",
    parameters: ShowThemeParameters,
    success: ShowThemeResult,
  })
    .annotate(Tool.Title, "Offer a theme")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, false)
    .annotate(Tool.OpenWorld, false),
);

export const FindVsCodeThemeParameters = Schema.Struct({
  query: Schema.String.annotate({
    description: 'Theme name or keywords (e.g. "Dracula", "tokyo night").',
  }),
});

// Read-only in the MCP sense: it writes theme files into this thread's own
// page assets folder, and nothing changes until the user tries one.
export const FindVsCodeThemeTool = loadedOnDemand(
  Tool.make(THEME_FIND_VSCODE_TOOL_NAME, {
    description:
      "Search openly licensed VS Code color themes on Open VSX and save top matches as readable .threadlines-theme files in this thread's page assets folder. Offer a match via show_theme({ path }); no preview needed unless edited. Colors only.",
    parameters: FindVsCodeThemeParameters,
    success: Schema.Struct({}),
  })
    .annotate(Tool.Title, "Find a VS Code theme")
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.Idempotent, true)
    .annotate(Tool.OpenWorld, true),
);
