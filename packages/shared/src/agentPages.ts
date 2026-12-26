/**
 * Agent pages: self-contained HTML pages and Markdown documents an agent
 * shows inline in a thread with Threadlines' `show_page` tool.
 *
 * The server stores each version exactly as the agent wrote it. Whoever shows
 * one (the web frame, or the server's preview browser) wraps it with
 * `buildAgentPageDocument` (agentPageDocument.ts), which puts the content
 * policy, the theme and the bridge script ahead of everything the page says. Because the wrapper is
 * applied when a page is shown, not when it is stored, a fix here reaches
 * pages published before it.
 *
 * Pages run in a sandboxed frame with an opaque origin. The bridge between a
 * page and its host speaks the MCP Apps messages (JSON-RPC over postMessage,
 * https://github.com/modelcontextprotocol/ext-apps), so the same host can one
 * day drive MCP apps as well.
 */
import {
  type AgentPagePublication,
  type OrchestrationAgentPage,
  THEME_FILE_EXTENSION,
} from "@threadlines/contracts";

export const AGENT_PAGE_SHOW_TOOL_NAME = "show_page";
export const AGENT_PAGE_PREVIEW_TOOL_NAME = "preview_page";

export const AGENT_PAGE_MIN_HEIGHT = 80;
export const AGENT_PAGE_MAX_HEIGHT = 6000;
/**
 * The limit before it was raised to AGENT_PAGE_MAX_HEIGHT. A page published
 * under it with an automatic height taller than that was saved at exactly this
 * height, so a page saved at it fits its content, as automatic pages do. An
 * agent that asks for a frame of exactly this height gets the same.
 */
const EARLIER_AGENT_PAGE_MAX_HEIGHT = 2000;
export const AGENT_PAGE_MAX_TITLE_LENGTH = 120;
/** A stored version, local images already inlined. */
export const AGENT_PAGE_MAX_BYTES = 16 * 1024 * 1024;
/** One local image before inlining. */
export const AGENT_PAGE_MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export type AgentPageKind = "html" | "markdown" | "theme";

/**
 * Frame widths the server measures a page at, from phones to a wide window.
 * Ascending.
 */
export const AGENT_PAGE_MEASURE_WIDTHS = [
  288, 320, 375, 430, 520, 640, 760, 832, 1000, 1144,
] as const;

/**
 * A page's width in the reply column at a normal window size, inside its
 * panel. Agents preview at it, and it picks the measured height when a client
 * cannot know its width yet.
 */
export const AGENT_PAGE_COLUMN_WIDTH = 832;

/**
 * The width a page's automatic height is read at: publishing sets a page's
 * height from its measurements here when the agent gives none, and a frame
 * tells that height from one the agent asked for by reading the same width.
 * It stays put when the column changes, so pages already stored read as they
 * were published.
 */
export const AGENT_PAGE_AUTO_HEIGHT_WIDTH = 880;

/** `[width, contentHeight]` pairs measured at publish, ascending by width. */
export type AgentPageHeights = ReadonlyArray<readonly [width: number, height: number]>;

const MAX_MEASURED_HEIGHTS = 24;

export function clampAgentPageHeight(height: number): number {
  return Math.min(AGENT_PAGE_MAX_HEIGHT, Math.max(AGENT_PAGE_MIN_HEIGHT, Math.round(height)));
}

/** Measured heights from untrusted storage or the wire, or undefined when malformed. */
export function readAgentPageHeights(value: unknown): AgentPageHeights | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MEASURED_HEIGHTS) {
    return undefined;
  }
  const heights = value.flatMap((entry) =>
    Array.isArray(entry) &&
    entry.length === 2 &&
    Number.isInteger(entry[0]) &&
    entry[0] >= 1 &&
    entry[0] <= 10_000 &&
    typeof entry[1] === "number" &&
    Number.isFinite(entry[1])
      ? [[entry[0] as number, clampAgentPageHeight(entry[1])] as const]
      : [],
  );
  return heights.length === value.length
    ? heights.toSorted((left, right) => left[0] - right[0])
    : undefined;
}

// The taller of the heights measured at the nearest widths on each side: a
// breakpoint between two measured widths can make the page as tall as either.
function measuredHeightAt(heights: AgentPageHeights, width: number): number {
  const above = heights.findIndex(([measuredWidth]) => measuredWidth >= width);
  const high = above === -1 ? heights.length - 1 : above;
  const low = heights[high]![0] === width ? high : Math.max(0, high - 1);
  return Math.max(heights[low]![1], heights[high]![1]);
}

/**
 * The frame height for a page at a frame width: the page's own reported
 * height once it has one, else the server's measurement for that width.
 *
 * A page even a few pixels taller than its frame scrolls inside it and takes
 * the reader's wheel, so the frame fits the page. The agent's `height` caps
 * the frame only when it is below the page's automatic height (the agent
 * asked for a scrolling frame) or when the page was never measured. A page
 * saved at the earlier limit fits its content (EARLIER_AGENT_PAGE_MAX_HEIGHT).
 */
export function agentPageFrameHeight(
  page: { readonly height: number; readonly heights?: AgentPageHeights | undefined },
  width: number,
  contentHeight?: number,
): number {
  const heights = page.heights;
  if (heights === undefined || heights.length === 0) {
    return clampAgentPageHeight(contentHeight ?? page.height);
  }
  const cap =
    measuredHeightAt(heights, AGENT_PAGE_AUTO_HEIGHT_WIDTH) > page.height &&
    page.height !== EARLIER_AGENT_PAGE_MAX_HEIGHT
      ? page.height
      : AGENT_PAGE_MAX_HEIGHT;
  return clampAgentPageHeight(Math.min(cap, contentHeight ?? measuredHeightAt(heights, width)));
}

/** A readable download name: the title without characters file systems reject. */
export function agentPageFileName(title: string, kind: AgentPageKind): string {
  const name = title
    .replace(/[\\/:*?"<>|\p{Cc}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120)
    .trim();
  if (kind === "theme") return `${name || "Theme"}${THEME_FILE_EXTENSION}`;
  return `${name || "Page"}.${kind === "markdown" ? "md" : "html"}`;
}

/**
 * Whether a turn is still part of its thread: the one running, the latest, or
 * one a message is still stamped with. A turn that was taken back is none of
 * these, so a page arriving late for it is refused. Steps and checkpoints are
 * left out on purpose: a step can still arrive for a turn already taken back,
 * and neither is loaded into the command read model after a restart.
 */
export function threadHasTurn(
  thread: {
    readonly session?: { readonly activeTurnId?: string | null | undefined } | null | undefined;
    readonly latestTurn?: { readonly turnId: string } | null | undefined;
    readonly messages: ReadonlyArray<{ readonly turnId?: string | null | undefined }>;
  },
  turnId: string,
): boolean {
  return (
    thread.session?.activeTurnId === turnId ||
    thread.latestTurn?.turnId === turnId ||
    thread.messages.some((message) => message.turnId === turnId)
  );
}

/** The longest link to an online copy a page may carry. */
export const AGENT_PAGE_MAX_SHARE_URL_LENGTH = 2048;

/**
 * A page's link to the copy its provider put online (a Claude artifact),
 * checked: https only. `host` is what the chat calls the place ("claude.ai").
 * Null: no link, or not one the chat will open.
 */
export function agentPageShareLink(
  shareUrl: string | undefined,
): { readonly url: string; readonly host: string } | null {
  if (shareUrl === undefined || shareUrl.length > AGENT_PAGE_MAX_SHARE_URL_LENGTH) return null;
  let parsed: URL;
  try {
    parsed = new URL(shareUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") return null;
  return { url: parsed.href, host: parsed.hostname.replace(/^www\./, "") };
}

// ---------------------------------------------------------------------------
// What a page may load

/**
 * The only hosts a page may load from: public script and style CDNs and font
 * services, whose request logs nobody who writes a page can read. jsDelivr is
 * limited to its npm paths, since its GitHub paths fetch whatever a repository
 * holds. The server's preview browser reaches nothing else either.
 */
export const AGENT_PAGE_ALLOWED_HOSTS = [
  "cdnjs.cloudflare.com",
  "cdn.jsdelivr.net",
  "unpkg.com",
  "esm.sh",
  "cdn.tailwindcss.com",
  "code.jquery.com",
  "fonts.googleapis.com",
  "fonts.gstatic.com",
  "fonts.bunny.net",
] as const;

const SCRIPT_SOURCES = [
  "https://cdnjs.cloudflare.com",
  "https://cdn.jsdelivr.net/npm/",
  "https://unpkg.com",
  "https://esm.sh",
  "https://cdn.tailwindcss.com",
  "https://code.jquery.com",
].join(" ");
const FONT_SOURCES = "https://fonts.gstatic.com https://fonts.bunny.net";
const STYLESHEET_FONT_SOURCES = "https://fonts.googleapis.com https://fonts.bunny.net";

/**
 * The content policy every page runs under. No remote images, media or
 * frames, and no requests beyond the CDNs, so a page cannot carry what it
 * shows to a server of its own. A page that needs a picture gets it inlined.
 */
export const AGENT_PAGE_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  `script-src 'unsafe-inline' 'unsafe-eval' blob: ${SCRIPT_SOURCES}`,
  `style-src 'unsafe-inline' ${SCRIPT_SOURCES} ${STYLESHEET_FONT_SOURCES}`,
  `font-src data: ${FONT_SOURCES} ${SCRIPT_SOURCES}`,
  "img-src data: blob:",
  "media-src data: blob:",
  `connect-src ${SCRIPT_SOURCES}`,
  "worker-src blob:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/** The sandbox flags of every frame that shows a page, in the app and in previews. */
export const AGENT_PAGE_FRAME_SANDBOX = "allow-scripts allow-forms";

// ---------------------------------------------------------------------------
// Theme

export type AgentPageAppearance = "light" | "dark";

/** The resolved theme a host hands a page: CSS custom properties by name. */
export interface AgentPageTheme {
  readonly appearance: AgentPageAppearance;
  readonly variables: Readonly<Record<string, string>>;
  /**
   * `@font-face` rules for the host theme's own fonts, as data URLs (a custom
   * theme's embedded fonts; the page's policy allows `font-src data:`), so
   * `--font-sans` and `--font-mono` can name them.
   */
  readonly fontFaces?: string;
}

/**
 * Page variable → the app token it takes its value from. The web reads each
 * token's live value and hands the page a hex color, since some chart
 * libraries reject newer color syntax such as oklch(). A page sits on a quiet
 * group's panel in the chat, so its secondary text is the group's, and its
 * background the group's fill over the thread (agentPageClient).
 */
export const AGENT_PAGE_THEME_TOKENS = {
  "--background": "--background",
  "--foreground": "--foreground",
  "--muted": "--muted",
  "--muted-foreground": "--muted-foreground",
  "--card": "--card",
  "--card-foreground": "--card-foreground",
  "--popover": "--popover",
  "--popover-foreground": "--popover-foreground",
  "--primary": "--primary",
  "--primary-foreground": "--primary-foreground",
  "--secondary": "--secondary",
  "--secondary-foreground": "--secondary-foreground",
  "--accent": "--accent",
  "--accent-foreground": "--accent-foreground",
  "--border": "--border",
  "--input": "--input",
  "--ring": "--ring",
  "--destructive": "--destructive",
  "--destructive-foreground": "--destructive-foreground",
  "--info": "--info",
  "--info-foreground": "--info-foreground",
  "--success": "--success",
  "--success-foreground": "--success-foreground",
  "--warning": "--warning",
  "--warning-foreground": "--warning-foreground",
  "--chart-1": "--usage-model-2",
  "--chart-2": "--usage-model-1",
  "--chart-3": "--usage-model-5",
  "--chart-4": "--usage-model-4",
  "--chart-5": "--usage-model-6",
  "--chart-6": "--usage-model-3",
} as const;

export interface AgentPageFonts {
  readonly sans: string;
  readonly mono: string;
}

/** The app's own faces are bundled with it; a page falls back to the system's. */
export const AGENT_PAGE_DEFAULT_FONTS: AgentPageFonts = {
  sans: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
  mono: '"SF Mono", "SFMono-Regular", Consolas, "Liberation Mono", Menlo, monospace',
};

/**
 * Faces the server's headless browser lays pages out with. Arial-metric
 * stand-ins for the system faces readers see, so measured heights wrap close
 * to how a client will.
 */
export const AGENT_PAGE_MEASURE_FONTS: AgentPageFonts = {
  sans: '"Liberation Sans", Arimo, Arial, Helvetica, sans-serif',
  mono: '"Liberation Mono", Cousine, Menlo, Consolas, monospace',
};

const SHARED_VARIABLES = { "--radius": "8px" } as const;

/**
 * Hex approximations of the app's thread canvas palettes, for hosts with no
 * live tokens to read.
 */
export const AGENT_PAGE_FALLBACK_THEMES: Record<AgentPageAppearance, AgentPageTheme> = {
  dark: {
    appearance: "dark",
    variables: {
      "--background": "#1c1c1c",
      "--foreground": "#e8e8e8",
      "--muted": "#ffffff17",
      "--muted-foreground": "#ababab",
      "--card": "#2c2c2c",
      "--card-foreground": "#e8e8e8",
      "--popover": "#313131",
      "--popover-foreground": "#e8e8e8",
      "--primary": "#00347d",
      "--primary-foreground": "#ffffff",
      "--secondary": "#ffffff14",
      "--secondary-foreground": "#e8e8e8",
      "--accent": "#ffffff17",
      "--accent-foreground": "#e8e8e8",
      "--border": "#ffffff24",
      "--input": "#ffffff21",
      "--ring": "#00347d",
      "--destructive": "#f04a50",
      "--destructive-foreground": "#ff6467",
      "--info": "#00347d",
      "--info-foreground": "#1447e6",
      "--success": "#00bc7d",
      "--success-foreground": "#00d492",
      "--warning": "#fe9a00",
      "--warning-foreground": "#ffb900",
      "--chart-1": "#3987e5",
      "--chart-2": "#d95926",
      "--chart-3": "#199e70",
      "--chart-4": "#c98500",
      "--chart-5": "#9085e9",
      "--chart-6": "#d55181",
      ...SHARED_VARIABLES,
    },
  },
  light: {
    appearance: "light",
    variables: {
      "--background": "#f8f8f8",
      "--foreground": "#2a2a2a",
      "--muted": "#0000000a",
      "--muted-foreground": "#636363",
      "--card": "#ffffff",
      "--card-foreground": "#2a2a2a",
      "--popover": "#ffffff",
      "--popover-foreground": "#2a2a2a",
      "--primary": "#00347d",
      "--primary-foreground": "#ffffff",
      "--secondary": "#0000000a",
      "--secondary-foreground": "#2a2a2a",
      "--accent": "#0000000a",
      "--accent-foreground": "#2a2a2a",
      "--border": "#00000014",
      "--input": "#0000001a",
      "--ring": "#00347d",
      "--destructive": "#fb2c36",
      "--destructive-foreground": "#c10007",
      "--info": "#00347d",
      "--info-foreground": "#1447e6",
      "--success": "#00bc7d",
      "--success-foreground": "#007a55",
      "--warning": "#fe9a00",
      "--warning-foreground": "#bb4d00",
      "--chart-1": "#2a78d6",
      "--chart-2": "#eb6834",
      "--chart-3": "#1baf7a",
      "--chart-4": "#eda100",
      "--chart-5": "#4a3aa7",
      "--chart-6": "#e87ba4",
      ...SHARED_VARIABLES,
    },
  },
};

/** A theme with the fonts filled in, as the page's `:root` sees it. */
export function agentPageTheme(
  theme: AgentPageTheme,
  fonts: AgentPageFonts = AGENT_PAGE_DEFAULT_FONTS,
): AgentPageTheme {
  return {
    appearance: theme.appearance,
    variables: {
      ...SHARED_VARIABLES,
      ...theme.variables,
      "--font-sans": fonts.sans,
      "--font-mono": fonts.mono,
    },
    ...(theme.fontFaces ? { fontFaces: theme.fontFaces } : {}),
  };
}

// Variable names and values reach a `<style>` element, so nothing that could
// end the rule, the declaration, or the element gets through.
const VARIABLE_NAME = /^--[a-z0-9-]+$/;
const cleanVariableValue = (value: string) => value.replace(/[;{}<>\\]/g, "");

/** A theme's `@font-face` rules as they may stand in a `<style>` element: nothing that ends it. */
export function agentPageFontFaceRules(theme: AgentPageTheme): string {
  return (theme.fontFaces ?? "").replace(/[<>\\]/g, "");
}

/** A theme as the `:root` rule a page's theme `<style>` holds. */
export function agentPageThemeRule(theme: AgentPageTheme): string {
  const declarations = Object.entries(theme.variables)
    .filter(([name]) => VARIABLE_NAME.test(name))
    .map(([name, value]) => `${name}:${cleanVariableValue(value)};`)
    .join("");
  return `:root{color-scheme:${theme.appearance === "light" ? "light" : "dark"};${declarations}}`;
}

// ---------------------------------------------------------------------------
// Agent-facing guidance (tool descriptions)

/** Which variables a page can style with, for the agent. */
export const AGENT_PAGE_THEME_GUIDE = [
  "Threadlines puts its theme on :root as CSS custom properties that follow the reader's light and dark mode live:",
  "--background (the chat canvas for HTML pages, or the panel fill for Markdown), --foreground, --muted, --muted-foreground, --card, --card-foreground,",
  "--popover, --popover-foreground, --primary, --primary-foreground, --secondary, --secondary-foreground, --accent, --accent-foreground,",
  "--border, --input, --ring, --destructive, --destructive-foreground, --info, --info-foreground, --success, --success-foreground,",
  "--warning, --warning-foreground, --chart-1 … --chart-6 (categorical series for charts), --radius, --font-sans, --font-mono.",
  "Colors are hex values, so chart libraries can use them directly. A base stylesheet sets color and font from them and body margin to 0; your CSS overrides it.",
].join(" ");

/** How a page should sit in a reply, for the agent. */
export const AGENT_PAGE_LAYOUT_GUIDE = [
  `An HTML page sits directly on the reply background in the chat column with no outer card, border, or title bar: about ${AGENT_PAGE_COLUMN_WIDTH}px wide on desktop, about 300px on phones. Markdown pages sit in a quiet panel under their title.`,
  "Leave html, body, and the outermost element without a background color, outer card, border, or side padding so the page blends into the thread. This overrides any general style preference such as a black page background.",
  "Threadlines adds an overridable 8px html gutter on HTML pages so shadows and focus rings never clip. Include a compact heading inside an HTML page if it needs one; do not repeat the title in Markdown.",
  "Size columns and images fluidly (percentages, fr, minmax(), max-width:100%), never a fixed pixel width: the reader can open the page full size, about 1200px wide, and a fluid page grows into it.",
  "The reader can click a picture to see it bigger, so save screenshots at full resolution and let the page scale them down.",
  "The look is dense and flat: structure from type and spacing, quiet fills to group things, thin borders only where needed, shadows only on floating controls. Body text 13-14px, small headings, no hero sizes.",
  "If a box needs its own background (a mock of a specific screen, a demo stage that stands apart), give it at least 16px of padding and var(--radius) corners.",
  "Give charts fixed pixel heights rather than heights that scale with width.",
  "Let content set the page's height, and never use height:100% on html or body: the frame grows to fit the page. An app's own vh heights are drawn for an 800px tall window.",
].join(" ");

/** What a page can and cannot load, for the agent. */
export const AGENT_PAGE_NETWORK_GUIDE = [
  "Write one self-contained page with inline <style> and <script>. For large or edited pages, save the .html or .md file in this thread's page assets folder and pass its absolute path to preview_page and show_page, or pass the previewId returned by preview_page to show_page.",
  "Scripts, stylesheets and fonts load only from cdnjs.cloudflare.com, cdn.jsdelivr.net/npm/, unpkg.com, esm.sh, cdn.tailwindcss.com, code.jquery.com, fonts.googleapis.com, fonts.gstatic.com and fonts.bunny.net; everything else, including fetch() to other hosts, remote images, iframes and forms, is blocked and fails silently.",
  'Put data inline. For a picture, save the image file in this thread\'s page assets folder (named in your Threadlines instructions, and in the error when an image is anywhere else) and reference it by its absolute path (src="/abs/path.png", CSS url(/abs/path.png), Markdown ![](/abs/path.png) or a JS string); Threadlines inlines it when the page is published.',
].join(" ");

/**
 * Compact core rules placed directly in `show_page`'s description so agents
 * avoid black backgrounds and missing theme tokens even before calling `preview_page({ guide: true })`.
 */
export const AGENT_PAGE_INLINE_RULES =
  "HTML sits directly on the thread background (no outer card, background, border, or side padding; 8px html gutter is added). Use theme vars (--background, --foreground, --muted, --muted-foreground, --card, --border, --primary, --chart-1..6, --radius, --font-sans, --font-mono), never fixed dark backgrounds. Fluid widths (~832px desktop, ~300px phone).";

// ---------------------------------------------------------------------------
// Heights that follow the viewport

/**
 * The window an app's `100vh` is drawn for. A page's frame grows to fit the
 * page, so a height that follows the frame would make it grow again and again.
 */
export const AGENT_PAGE_WINDOW_HEIGHT = 800;

// Change stylesheets, style attributes, and scripts (which may write either); skip comments whole.
// Linear scanners consume unclosed comments, tags, or quotes through EOF without backtracking.
const HTML_COMMENT_END = /--!?>/g;
/** Elements whose content is text up to their closing tag, whatever tags it seems to have. */
const HTML_TEXT_CLOSE: Readonly<Record<string, RegExp>> = {
  script: /<\/script\s*>/gi,
  style: /<\/style\s*>/gi,
  textarea: /<\/textarea\s*>/gi,
  title: /<\/title\s*>/gi,
};
const TAG_STYLE =
  /\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]*))|=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)/gi;
const SCRIPT_STYLE =
  /<!--[\s\S]*?(?:-->|$)|<style(?=[\s/>])[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]*))|\.\s*(?:cssText|height|minHeight|maxHeight|blockSize|minBlockSize|maxBlockSize)\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|`([^`]*)(?:`|$))|\.setProperty\s*\(\s*["'](?:height|min-height|max-height|block-size|min-block-size|max-block-size)["']\s*,\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|`([^`]*)(?:`|$))/gi;
// vb and vmax follow the frame height too; vmin stays, as the frame width caps it.
// Lookbehind skips base64 runs and class identifiers such as `.h-100vh`.
const VIEWPORT_HEIGHT_UNIT =
  /(?<![\w.+/\\-])[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?[sld]?v(?:h|b|max)(?![\w-])/i;
const VIEWPORT_HEIGHT_UNITS = new RegExp(VIEWPORT_HEIGHT_UNIT.source, "gi");
// In CSS, skip escapes, unquoted url(), comments, and strings (such as `content:"100vh"`).
const CSS_VIEWPORT_HEIGHT_UNIT = new RegExp(
  String.raw`\\[\s\S]|url\((?!\s*["'])[^)]*\)?|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n\f])*"?|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n\f])*'?|(${VIEWPORT_HEIGHT_UNIT.source})`,
  "gi",
);

const isAsciiLetter = (code: number): boolean =>
  (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

const isAsciiWhitespace = (code: number): boolean =>
  code === 32 || code === 9 || code === 10 || code === 12 || code === 13;

function findHtmlCommentEnd(html: string, commentStart: number): number {
  if (html.startsWith("<!-->", commentStart)) return commentStart + 5;
  if (html.startsWith("<!--->", commentStart)) return commentStart + 6;
  HTML_COMMENT_END.lastIndex = commentStart + 4;
  const match = HTML_COMMENT_END.exec(html);
  return match ? match.index + match[0].length : html.length;
}

function findHtmlTagEnd(html: string, start: number): number {
  let index = start;
  while (index < html.length) {
    const ch = html[index]!;
    if (ch === ">") return index;
    if (ch === "=") {
      index += 1;
      while (index < html.length && isAsciiWhitespace(html.charCodeAt(index))) index += 1;
      const quote = html[index];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, index + 1);
        if (close === -1) return html.length;
        index = close + 1;
      }
      continue;
    }
    index += 1;
  }
  return html.length;
}

/** `50vh` as pixels of the window; `vmax` as `vw`, the longer side of a wide one. */
const settledLength = (length: string): string =>
  /max$/i.test(length)
    ? length.replace(/[sld]?vmax$/i, "vw")
    : `${Math.round(Number.parseFloat(length) * AGENT_PAGE_WINDOW_HEIGHT) / 100}px`;

const settleCss = (css: string): string =>
  css.replace(CSS_VIEWPORT_HEIGHT_UNIT, (whole, length: string | undefined) =>
    length === undefined ? whole : settledLength(length),
  );

/** Changes only what `pattern` captured; a match without a capture is skipped text. */
const settleSource = (source: string, pattern: RegExp, settle: (css: string) => string): string =>
  source.replace(pattern, (whole: string, ...found: ReadonlyArray<unknown>) => {
    const css = found.slice(0, -2).find((capture) => typeof capture === "string") as
      | string
      | undefined;
    if (css === undefined) return whole;
    // Every pattern ends with its capture and what closes it.
    const start = whole.lastIndexOf(css);
    return whole.slice(0, start) + settle(css) + whole.slice(start + css.length);
  });

/**
 * CSS inside a script's strings. Their quotes aren't the CSS's own, so nothing
 * is skipped: a height that still followed the frame would be worse.
 */
const settleScriptCss = (css: string): string => css.replace(VIEWPORT_HEIGHT_UNITS, settledLength);

/**
 * An HTML page with its viewport heights (`100vh`, `50dvh`, `100vmax`) set to
 * fixed ones, in its stylesheets, inline styles and the styles its scripts
 * write. Everything else, prose about `100vh` included, stays as written.
 */
export function settleViewportHeights(html: string): string {
  let settled = "";
  let copied = 0;
  const change = (start: number, end: number, settle: (part: string) => string) => {
    const part = html.slice(start, end);
    const changed = settle(part);
    if (changed === part) return;
    settled += html.slice(copied, start) + changed;
    copied = end;
  };
  let index = 0;
  while (index < html.length) {
    const lt = html.indexOf("<", index);
    if (lt === -1) break;
    if (html.startsWith("<!--", lt)) {
      index = findHtmlCommentEnd(html, lt);
      continue;
    }
    if (lt + 1 >= html.length || !isAsciiLetter(html.charCodeAt(lt + 1))) {
      index = lt + 1;
      continue;
    }
    let nameEnd = lt + 2;
    while (nameEnd < html.length) {
      const code = html.charCodeAt(nameEnd);
      if (isAsciiWhitespace(code) || code === 47 || code === 62) break;
      nameEnd += 1;
    }
    const tagName = html.slice(lt + 1, nameEnd).toLowerCase();
    const tagEnd = findHtmlTagEnd(html, nameEnd);
    change(nameEnd, tagEnd, (attributes) => settleSource(attributes, TAG_STYLE, settleCss));
    const bodyStart = tagEnd < html.length ? tagEnd + 1 : html.length;
    const closePattern = Object.hasOwn(HTML_TEXT_CLOSE, tagName)
      ? HTML_TEXT_CLOSE[tagName]
      : undefined;
    if (closePattern !== undefined) {
      closePattern.lastIndex = bodyStart;
      const closeMatch = closePattern.exec(html);
      const bodyEnd = closeMatch ? closeMatch.index : html.length;
      if (tagName === "script") {
        change(bodyStart, bodyEnd, (body) => settleSource(body, SCRIPT_STYLE, settleScriptCss));
      } else if (tagName === "style") {
        change(bodyStart, bodyEnd, settleCss);
      }
      index = closeMatch ? closeMatch.index + closeMatch[0].length : html.length;
      continue;
    }
    index = bodyStart;
  }
  return settled + html.slice(copied);
}

/** Full authoring guide returned by `preview_page({ guide: true })`. */
export const AGENT_PAGE_AUTHORING_GUIDE = [
  AGENT_PAGE_NETWORK_GUIDE,
  AGENT_PAGE_LAYOUT_GUIDE,
  AGENT_PAGE_THEME_GUIDE,
].join("\n\n");

// ---------------------------------------------------------------------------
// Bridge messages (MCP Apps names)

export const SIZE_CHANGED_METHOD = "ui/notifications/size-changed";
export const OPEN_LINK_METHOD = "ui/open-link";
export const HOST_CONTEXT_CHANGED_METHOD = "ui/notifications/host-context-changed";
// Threadlines' own: the page's document is going away (it navigated itself).
export const PAGE_LEFT_METHOD = "threadlines/page-left";
// Threadlines' own: the reader clicked a picture in the page to see it bigger.
export const OPEN_IMAGE_METHOD = "threadlines/open-image";
// Threadlines' own: whether a page taller than its frame has more to scroll to
// above or below what the frame shows.
export const SCROLL_EDGES_METHOD = "threadlines/scroll-edges";
// Threadlines' own: the text the reader selected in the page and where it is,
// or that the selection is gone, so the host can offer to copy it or add a
// note on it as it does for the chat's own text.
export const SELECTION_CHANGED_METHOD = "threadlines/selection-changed";
// Threadlines' own: the reader pressed Escape in a full-size frame and the
// page itself did not consume it, so the host can dismiss the dialog.
export const PAGE_ESCAPE_METHOD = "threadlines/escape";

/** The most selected text a page reports; the host's own selections are held to the same. */
export const AGENT_PAGE_MAX_SELECTION_LENGTH = 8_000;

/** The most pictures one request may hand the image viewer. Even. */
export const MAX_OPEN_IMAGES = 200;
const MAX_IMAGE_ALT_LENGTH = 300;
// The only pictures a page can load (its content policy allows data: and
// blob: images, and a blob: URL means nothing outside the page's own window).
const DATA_IMAGE_URL = /^data:image\/[a-z0-9.+-]+[;,]/i;

export interface AgentPageImage {
  readonly src: string;
  readonly alt: string;
}

/** A framed page's own height, and whether the page had finished loading. */
export interface AgentPageContentSize {
  readonly height: number;
  /**
   * False while the page's pictures and other loads are still coming in, when
   * it can report less than it ends up needing. A notification that does not
   * say counts as loaded.
   */
  readonly loaded: boolean;
}

/** The content size in a framed page's `size-changed` notification. */
export function readAgentPageContentSize(data: unknown): AgentPageContentSize | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== SIZE_CHANGED_METHOD) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { height, loaded } = params as { height?: unknown; loaded?: unknown };
  if (typeof height !== "number" || !Number.isFinite(height) || height <= 0) return undefined;
  return { height, loaded: loaded !== false };
}

/** Whether a framed page has more to scroll to above and below what its frame shows. */
export interface AgentPageScrollEdges {
  readonly above: boolean;
  readonly below: boolean;
}

/** A framed page's `scroll-edges` notification. */
export function readAgentPageScrollEdges(data: unknown): AgentPageScrollEdges | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== SCROLL_EDGES_METHOD) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { above, below } = params as { above?: unknown; below?: unknown };
  return { above: above === true, below: below === true };
}

/**
 * Text the reader selected in a framed page, and its box in the frame's
 * viewport, in the page's CSS px. The page says what is selected, so the text
 * is the page's word; a host only acts on it while the reader is in the page.
 */
export interface AgentPageTextSelection {
  readonly text: string;
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
  /**
   * The page's viewport width in its own CSS px. Against the frame's drawn
   * width it gives the frame's zoom, which the box is drawn at.
   */
  readonly viewportWidth: number | undefined;
}

/**
 * A framed page's `selection-changed` notification: the selection, or null
 * once the page has none. Undefined when `data` is not one, or is malformed.
 */
export function readAgentPageSelection(data: unknown): AgentPageTextSelection | null | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== SELECTION_CHANGED_METHOD) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { text, top, left, bottom, right, width } = params as Record<string, unknown>;
  if (text === null) return null;
  if (typeof text !== "string") return undefined;
  const box = [top, left, bottom, right];
  if (!box.every((value) => typeof value === "number" && Number.isFinite(value))) return undefined;
  const trimmed = text.trim().slice(0, AGENT_PAGE_MAX_SELECTION_LENGTH);
  if (trimmed.length === 0) return null;
  return {
    text: trimmed,
    top: top as number,
    left: left as number,
    bottom: bottom as number,
    right: right as number,
    viewportWidth:
      typeof width === "number" && Number.isFinite(width) && width > 0 ? width : undefined,
  };
}

/** A page's `ui/open-link` request, if `data` is one with an http(s) URL. */
export function readAgentPageLinkRequest(
  data: unknown,
): { readonly id: string | number; readonly url: string } | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, id, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== OPEN_LINK_METHOD) return undefined;
  if (typeof id !== "string" && typeof id !== "number") return undefined;
  const url =
    typeof params === "object" && params !== null ? (params as { url?: unknown }).url : undefined;
  return typeof url === "string" && /^https?:\/\//i.test(url) ? { id, url } : undefined;
}

/**
 * A page's request to show its pictures bigger: every picture it offers, in
 * page order, and the one the reader clicked. Undefined unless every picture
 * is an inline image, so the viewer never loads anything from elsewhere.
 */
export function readAgentPageImageRequest(
  data: unknown,
): { readonly images: ReadonlyArray<AgentPageImage>; readonly index: number } | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { jsonrpc, method, params } = data as Record<string, unknown>;
  if (jsonrpc !== "2.0" || method !== OPEN_IMAGE_METHOD) return undefined;
  if (typeof params !== "object" || params === null) return undefined;
  const { images, index } = params as { images?: unknown; index?: unknown };
  if (!Array.isArray(images) || images.length === 0 || images.length > MAX_OPEN_IMAGES) {
    return undefined;
  }
  if (typeof index !== "number" || !Number.isInteger(index) || index < 0) return undefined;
  if (index >= images.length) return undefined;
  const read = images.flatMap((image): AgentPageImage[] => {
    if (typeof image !== "object" || image === null) return [];
    const { src, alt } = image as { src?: unknown; alt?: unknown };
    if (typeof src !== "string" || !DATA_IMAGE_URL.test(src)) return [];
    return [{ src, alt: typeof alt === "string" ? alt.slice(0, MAX_IMAGE_ALT_LENGTH) : "" }];
  });
  return read.length === images.length ? { images: read, index } : undefined;
}

/** Whether `data` says the page's document is going away. */
export function isAgentPageLeftMessage(data: unknown): boolean {
  if (typeof data !== "object" || data === null) return false;
  const { jsonrpc, method } = data as Record<string, unknown>;
  return jsonrpc === "2.0" && method === PAGE_LEFT_METHOD;
}

/** Whether `data` says the reader pressed an unhandled Escape inside the page. */
export function isAgentPageEscapeMessage(data: unknown): boolean {
  if (typeof data !== "object" || data === null) return false;
  const { jsonrpc, method } = data as Record<string, unknown>;
  return jsonrpc === "2.0" && method === PAGE_ESCAPE_METHOD;
}

/** The empty result a host sends back for a page's request. */
export function agentPageResult(id: string | number) {
  return { jsonrpc: "2.0", id, result: {} } as const;
}

/** The notification a host posts into a mounted page when the theme changes. */
export function agentPageThemeMessage(theme: AgentPageTheme) {
  return {
    jsonrpc: "2.0",
    method: HOST_CONTEXT_CHANGED_METHOD,
    params: {
      theme: theme.appearance,
      // `css.fonts` is MCP Apps' place for a host's font rules.
      styles: { variables: theme.variables, css: { fonts: agentPageFontFaceRules(theme) } },
    },
  } as const;
}

// ---------------------------------------------------------------------------
// A thread's pages (the server's read model, its SQL projection and the web
// store all apply publications through this)

/** Pages a thread keeps, oldest dropped first. */
export const MAX_THREAD_AGENT_PAGES = 200;

/**
 * Whether a publication is older than what the thread already shows for its
 * page. Versions count up per page across the thread, so a slow publish that
 * lands after a newer one never replaces it.
 */
export function isStaleAgentPagePublication(
  pages: ReadonlyArray<Pick<OrchestrationAgentPage, "pageId" | "version">>,
  publication: Pick<AgentPagePublication, "pageId" | "version">,
): boolean {
  return pages.some(
    (page) => page.pageId === publication.pageId && page.version >= publication.version,
  );
}

/**
 * A thread's pages after one publication. Publishing a page again in the turn
 * that showed it replaces it where it stands; a page first shown in an earlier
 * turn gets an entry of its own in this turn. Stale publications change nothing.
 */
export function applyAgentPagePublication(
  pages: ReadonlyArray<OrchestrationAgentPage>,
  publication: AgentPagePublication,
  event: { readonly sequence: number; readonly occurredAt: string },
): ReadonlyArray<OrchestrationAgentPage> {
  if (isStaleAgentPagePublication(pages, publication)) return pages;
  const existing = pages.find(
    (page) => page.pageId === publication.pageId && page.turnId === publication.turnId,
  );
  const next: OrchestrationAgentPage = {
    ...publication,
    placementSequence: existing?.placementSequence ?? event.sequence,
    eventSequence: event.sequence,
    createdAt: existing?.createdAt ?? event.occurredAt,
    updatedAt: event.occurredAt,
  };
  return [...pages.filter((page) => page !== existing), next]
    .toSorted(compareAgentPagePlacement)
    .slice(-MAX_THREAD_AGENT_PAGES);
}

/** Where a page stands in its thread: where it was first shown in its turn. */
export function compareAgentPagePlacement(
  left: Pick<OrchestrationAgentPage, "placementSequence" | "createdAt" | "versionId">,
  right: Pick<OrchestrationAgentPage, "placementSequence" | "createdAt" | "versionId">,
): number {
  return (
    (left.placementSequence ?? -1) - (right.placementSequence ?? -1) ||
    left.createdAt.localeCompare(right.createdAt) ||
    left.versionId.localeCompare(right.versionId)
  );
}
