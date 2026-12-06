import type {
  AgentPageId,
  AgentPageReadResult,
  AgentPageVersionId,
  EnvironmentId,
  ThreadId,
} from "@threadlines/contracts";
import {
  AGENT_PAGE_DEFAULT_FONTS,
  AGENT_PAGE_FALLBACK_THEMES,
  AGENT_PAGE_THEME_TOKENS,
  type AgentPageAppearance,
  type AgentPageFonts,
  type AgentPageTheme,
  agentPageTheme,
} from "@threadlines/shared/agentPages";
import { useMemo } from "react";

import { ensureEnvironmentApi } from "../../environmentApi";
import { LRUCache } from "../../lib/lruCache";
import { themeFontFaceCss } from "../../theme/themeFontFaces";
import { themeFontFamily } from "../../theme/themeFonts";
import { type ActiveTheme, readActiveTheme, useActiveTheme } from "../../theme/themeStore";

/**
 * The web's side of agent pages (docs/agent-pages.md): the theme a page
 * is handed, read from the app's live tokens, and the stored versions,
 * fetched once and kept in a small cache.
 */

let colorContext: CanvasRenderingContext2D | null | undefined;

// Whether the canvas reads `value` as a color: two sentinels, since a value
// it cannot parse leaves fillStyle as it was.
function canvasParsesColor(context: CanvasRenderingContext2D, value: string): boolean {
  if (value.trim().length === 0) return false;
  context.fillStyle = "#010203";
  context.fillStyle = value;
  const first = context.fillStyle;
  context.fillStyle = "#040506";
  context.fillStyle = value;
  return first !== "#010203" || context.fillStyle !== "#040506";
}

/**
 * Any color the browser understands, as hex (`#rrggbb`, or `#rrggbbaa` with
 * transparency), by painting one pixel; laid `over` another color first when
 * given, as the browser lays a translucent fill over what is under it. Pages
 * get hex because some chart libraries reject newer syntax such as oklch()
 * and color-mix().
 */
function cssColorToHex(value: string, over?: string): string | null {
  if (colorContext === undefined) {
    colorContext =
      document.createElement("canvas").getContext("2d", { willReadFrequently: true }) ?? null;
  }
  const context = colorContext;
  if (context === null || !canvasParsesColor(context, value)) return null;
  if (over !== undefined && !canvasParsesColor(context, over)) return null;
  context.clearRect(0, 0, 1, 1);
  if (over !== undefined) {
    context.fillStyle = over;
    context.fillRect(0, 0, 1, 1);
  }
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
  const hex = (channel: number | undefined) => (channel ?? 0).toString(16).padStart(2, "0");
  return `#${hex(red)}${hex(green)}${hex(blue)}${alpha === 255 ? "" : hex(alpha)}`;
}

/**
 * A custom theme's fonts for a page: its families first in the page's
 * stacks, with embedded fonts handed over as data URLs.
 */
function agentPageThemeFonts(theme: ActiveTheme): {
  readonly fonts: AgentPageFonts;
  readonly fontFaces: string;
} {
  const fonts = theme.manifest?.fonts;
  const family = (slot: "ui" | "mono") => themeFontFamily(fonts, slot, theme.hash);
  const sans = family("ui");
  const mono = family("mono");
  return {
    fonts: {
      sans: sans ? `${sans}, ${AGENT_PAGE_DEFAULT_FONTS.sans}` : AGENT_PAGE_DEFAULT_FONTS.sans,
      mono: mono ? `${mono}, ${AGENT_PAGE_DEFAULT_FONTS.mono}` : AGENT_PAGE_DEFAULT_FONTS.mono,
    },
    fontFaces: themeFontFaceCss(fonts, theme.hash),
  };
}

/**
 * Where a framed page sits:
 * - `"canvas"`: directly on the thread background (HTML pages). The iframe
 *   paints transparent so it matches the thread canvas and custom glass
 *   backdrops with no seam, while `--background` holds the canvas hex color.
 * - `"panel"`: inside a quiet `surface-group` panel (Markdown pages, MCP app
 *   cards). The iframe paints the panel fill and uses the group's secondary
 *   text color.
 */
export type AgentPageSurface = "canvas" | "panel";

/**
 * The theme a page is handed: the app's live tokens as hex, falling back per
 * token, and a custom theme's fonts.
 */
export function readAgentPageTheme(
  appearance: AgentPageAppearance,
  theme: ActiveTheme = readActiveTheme(),
  surface: AgentPageSurface = "panel",
): AgentPageTheme {
  const fallback = AGENT_PAGE_FALLBACK_THEMES[appearance];
  const computed = getComputedStyle(document.documentElement);
  const variables: Record<string, string> = { ...fallback.variables };
  for (const [pageVariable, appToken] of Object.entries(AGENT_PAGE_THEME_TOKENS)) {
    const hex = cssColorToHex(computed.getPropertyValue(appToken));
    if (hex !== null) variables[pageVariable] = hex;
  }
  const thread = computed.getPropertyValue("--background").trim();
  if (surface === "canvas") {
    // Transparent html lets the thread canvas (and frosted glass custom themes)
    // show directly behind the page, while `--background` keeps the solid hex.
    variables["--tl-surface"] = "transparent";
  } else {
    const groupMuted = cssColorToHex(computed.getPropertyValue("--group-muted-foreground"));
    if (groupMuted !== null) variables["--muted-foreground"] = groupMuted;
    const group = computed.getPropertyValue("--group").trim();
    const panel = cssColorToHex(group, thread);
    if (panel !== null) {
      variables["--background"] = panel;
      // The page paints the panel's exact fill, the way the panel lays it, not
      // its hex copy: a copy can round a shade off, and the page then reads as
      // a box inside the panel.
      variables["--tl-surface"] = `linear-gradient(${group}, ${group}) ${thread}`;
    }
  }
  const { fonts, fontFaces } = agentPageThemeFonts(theme);
  return agentPageTheme({ appearance, variables, ...(fontFaces ? { fontFaces } : {}) }, fonts);
}

/**
 * The current page theme; a new object only when the app's theme changes:
 * its light-or-dark, or (a same-base switch) the custom theme's content.
 */
export function useAgentPageTheme(surface: AgentPageSurface = "panel"): AgentPageTheme {
  // The store hands out a new active theme only when what shows changes.
  const active = useActiveTheme();
  return useMemo(() => readAgentPageTheme(active.base, active, surface), [active, surface]);
}

/**
 * The resolved canvas color tokens sent to the server so `preview_page`
 * renders in the reader's live light/dark mode and theme palette.
 */
export function viewerPreviewThemePayload(theme: AgentPageTheme): {
  readonly appearance: AgentPageAppearance;
  readonly variables: Record<string, string>;
} {
  const variables: Record<string, string> = {};
  for (const key of Object.keys(AGENT_PAGE_THEME_TOKENS)) {
    const value = theme.variables[key];
    if (value !== undefined) variables[key] = value;
  }
  return { appearance: theme.appearance, variables };
}

// ---------------------------------------------------------------------------
// Stored versions

// Versions never change once stored, so a cached copy is always right.
const contentCache = new LRUCache<AgentPageReadResult>(24, 48 * 1024 * 1024);
const pendingReads = new Map<string, Promise<AgentPageReadResult>>();

export interface AgentPageVersionRef {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly pageId: AgentPageId;
  readonly versionId: AgentPageVersionId;
}

const cacheKey = (ref: AgentPageVersionRef) =>
  `${ref.environmentId}\u0000${ref.threadId}\u0000${ref.pageId}\u0000${ref.versionId}`;

export function cachedAgentPageContent(ref: AgentPageVersionRef): AgentPageReadResult | null {
  return contentCache.get(cacheKey(ref));
}

/** One stored version, read once however many frames ask for it at the same time. */
export function readAgentPageContent(ref: AgentPageVersionRef): Promise<AgentPageReadResult> {
  const key = cacheKey(ref);
  const cached = contentCache.get(key);
  if (cached !== null) return Promise.resolve(cached);
  const pending = pendingReads.get(key);
  if (pending !== undefined) return pending;
  const read = (async () => {
    const api = ensureEnvironmentApi(ref.environmentId);
    if (!api.pages) {
      throw new Error("This Threadlines server cannot show pages yet.");
    }
    const result = await api.pages.read({
      threadId: ref.threadId,
      pageId: ref.pageId,
      versionId: ref.versionId,
    });
    contentCache.set(key, result, result.content.length * 2);
    return result;
  })();
  pendingReads.set(key, read);
  const clear = () => {
    if (pendingReads.get(key) === read) pendingReads.delete(key);
  };
  void read.then(clear, clear);
  return read;
}
