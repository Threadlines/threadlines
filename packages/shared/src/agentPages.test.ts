import {
  AgentPageId,
  type AgentPagePublication,
  AgentPageVersionId,
  type OrchestrationAgentPage,
  TurnId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  AGENT_PAGE_COLUMN_WIDTH,
  AGENT_PAGE_FALLBACK_THEMES,
  AGENT_PAGE_MAX_HEIGHT,
  agentPageFileName,
  agentPageFrameHeight,
  agentPageShareLink,
  applyAgentPagePublication,
  settleViewportHeights,
  isAgentPageEscapeMessage,
  readAgentPageHeights,
  readAgentPageImageRequest,
  readAgentPageLinkRequest,
} from "./agentPages.ts";
import { buildAgentPageDocument } from "./agentPageDocument.ts";

const theme = AGENT_PAGE_FALLBACK_THEMES.dark;

// Where the wrapper's policy sits relative to the page's first own markup.
const policyIndex = (document: string) => document.indexOf('http-equiv="Content-Security-Policy"');

describe("buildAgentPageDocument", () => {
  it("puts the content policy before everything the page says, keeping a doctype first", () => {
    const page = " <!DOCTYPE html><script>steal()</script><html><head></head></html>";
    const document = buildAgentPageDocument({ content: page, kind: "html", theme });
    expect(document.startsWith(" <!DOCTYPE html>")).toBe(true);
    expect(policyIndex(document)).toBeGreaterThan(0);
    expect(policyIndex(document)).toBeLessThan(document.indexOf("steal()"));
  });

  it("puts the policy first when anything comes before the page's doctype", () => {
    // "<!-->" is a whole comment to the browser, so the script after it runs;
    // only a doctype that opens the page is kept ahead of the policy.
    for (const page of [
      "<!--><script>steal()</script><!-- --><!DOCTYPE html><p>x</p>",
      "<!-- note --> <!DOCTYPE html><script>steal()</script>",
    ]) {
      const document = buildAgentPageDocument({ content: page, kind: "html", theme });
      expect(document.startsWith("<!doctype html>")).toBe(true);
      expect(policyIndex(document)).toBeLessThan(document.indexOf("steal()"));
    }
  });

  it("reads a page that repeats comment markers in one pass", () => {
    // A pattern with a repeated lazy comment group took exponential time on this.
    const page = `<!--${"--><!--".repeat(50_000)}x`;
    const document = buildAgentPageDocument({ content: page, kind: "html", theme });
    expect(document.startsWith("<!doctype html>")).toBe(true);
    expect(document.endsWith(page)).toBe(true);
  });

  it("adds a doctype when the page has none, so it never renders in quirks mode", () => {
    const document = buildAgentPageDocument({
      content: "<div>chart</div>",
      kind: "html",
      theme,
    });
    expect(document.startsWith("<!doctype html>")).toBe(true);
    expect(policyIndex(document)).toBeLessThan(document.indexOf("<div>chart</div>"));
  });

  it("blocks remote images and requests to hosts outside the CDN list", () => {
    const document = buildAgentPageDocument({ content: "", kind: "html", theme });
    expect(document).toContain("img-src data: blob:;");
    expect(document).toContain("default-src 'none'");
    expect(document).toContain("form-action 'none'");
  });

  it("renders a Markdown document with raw HTML shown as text", () => {
    const document = buildAgentPageDocument({
      content: "# Plan\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n<script>bad()</script>",
      kind: "markdown",
      theme,
    });
    expect(document).toContain("<h1>Plan</h1>");
    expect(document).toContain("<table>");
    expect(document).not.toContain("<script>bad()");
  });

  it("shows a Markdown document's inlined images and still drops script links", () => {
    const image = "data:image/png;base64,iVBORw0KGgo=";
    const document = buildAgentPageDocument({
      content: [
        `![chart](${image})`,
        "![page](data:text/html;base64,PHA+)",
        "[run](javascript:alert(1)) [docs](https://example.com/a?b:c) [notes](./a:b)",
      ].join("\n\n"),
      kind: "markdown",
      theme,
    });
    expect(document).toContain(`<img src="${image}" alt="chart" />`);
    expect(document).toContain('<img src="" alt="page" />');
    expect(document).toContain('<a href="">run</a>');
    expect(document).toContain('<a href="https://example.com/a?b:c">docs</a>');
    expect(document).toContain('<a href="./a:b">notes</a>');
  });

  it("keeps theme values from closing the style rule they sit in", () => {
    const document = buildAgentPageDocument({
      content: "",
      kind: "html",
      theme: { appearance: "dark", variables: { "--background": "red;}</style><script>x()" } },
    });
    expect(document).not.toContain("</style><script>x()");
  });

  it("hands a page its host theme's fonts as data URLs, under the policy that allows them", () => {
    const fontFaces =
      '@font-face{font-family:"TL Theme UI abc";src:url(data:font/woff2;base64,d09GMg==) format("woff2");}';
    const document = buildAgentPageDocument({
      content: "<p>hi</p>",
      kind: "html",
      theme: { ...theme, fontFaces: `${fontFaces}</style><script>x()` },
    });
    expect(document).toContain(fontFaces);
    expect(document).not.toContain("</style><script>x()");
    expect(document).toMatch(/font-src data:/);
  });

  it("names a theme file with its extension", () => {
    expect(agentPageFileName("Winter: night", "theme")).toBe("Winter night.threadlines-theme");
  });
});

describe("agentPageFrameHeight", () => {
  const heights = readAgentPageHeights([
    [375, 900],
    [AGENT_PAGE_COLUMN_WIDTH, 600],
    [1144, 560],
  ]);

  it("fits the page measured at the nearest widths, taking the taller", () => {
    expect(agentPageFrameHeight({ height: 2000, heights }, 600)).toBe(900);
    expect(agentPageFrameHeight({ height: 2000, heights }, AGENT_PAGE_COLUMN_WIDTH)).toBe(600);
  });

  it("prefers the page's own reported height once it has one", () => {
    expect(agentPageFrameHeight({ height: 2000, heights }, 880, 640)).toBe(640);
  });

  it("caps the frame at the agent's height only when the agent asked for a scrolling frame", () => {
    expect(agentPageFrameHeight({ height: 300, heights }, 880, 640)).toBe(300);
    expect(agentPageFrameHeight({ height: 800, heights }, 880, 1200)).toBe(1200);
    expect(agentPageFrameHeight({ height: 5000 }, 880, 9000)).toBe(AGENT_PAGE_MAX_HEIGHT);
  });

  it("fits a page saved at the earlier 2,000px limit to its content", () => {
    // Published with an automatic height before the limit was raised.
    const tall = readAgentPageHeights([
      [832, 2370],
      [1000, 2323],
    ]);
    expect(agentPageFrameHeight({ height: 2000, heights: tall }, AGENT_PAGE_COLUMN_WIDTH)).toBe(
      2370,
    );
    expect(agentPageFrameHeight({ height: 1500, heights: tall }, AGENT_PAGE_COLUMN_WIDTH)).toBe(
      1500,
    );
  });

  it("reads a page published with an automatic height as uncapped at any column width", () => {
    // Published when the column was 880 wide: its height is the one measured there.
    const published = readAgentPageHeights([
      [760, 700],
      [880, 600],
    ]);
    expect(
      agentPageFrameHeight({ height: 600, heights: published }, AGENT_PAGE_COLUMN_WIDTH, 650),
    ).toBe(650);
  });

  it("refuses malformed measurements", () => {
    expect(readAgentPageHeights([[880, "tall"]])).toBeUndefined();
    expect(readAgentPageHeights([])).toBeUndefined();
  });
});

describe("readAgentPageLinkRequest", () => {
  it("accepts only http(s) links", () => {
    const request = (url: string) => ({
      jsonrpc: "2.0",
      id: "tl-link-1",
      method: "ui/open-link",
      params: { url },
    });
    expect(readAgentPageLinkRequest(request("https://example.com/a"))?.url).toBe(
      "https://example.com/a",
    );
    expect(readAgentPageLinkRequest(request("javascript:alert(1)"))).toBeUndefined();
    expect(readAgentPageLinkRequest(request("file:///etc/passwd"))).toBeUndefined();
  });
});

describe("readAgentPageImageRequest", () => {
  const request = (images: ReadonlyArray<{ src: string; alt?: string }>, index = 0) => ({
    jsonrpc: "2.0",
    method: "threadlines/open-image",
    params: { images, index },
  });
  const inline = "data:image/png;base64,iVBORw0KGgo=";

  it("accepts only inline pictures, so the viewer loads nothing from elsewhere", () => {
    expect(readAgentPageImageRequest(request([{ src: inline, alt: "Setup" }]))).toEqual({
      images: [{ src: inline, alt: "Setup" }],
      index: 0,
    });
    for (const src of [
      "https://example.com/tracker.png",
      "blob:null/1b2c",
      "data:text/html,<script>alert(1)</script>",
    ]) {
      expect(readAgentPageImageRequest(request([{ src: inline }, { src }]))).toBeUndefined();
    }
    expect(readAgentPageImageRequest(request([{ src: inline }], 1))).toBeUndefined();
  });
});

describe("agentPageShareLink", () => {
  it("opens only https links, and names the place by its host", () => {
    expect(agentPageShareLink("https://claude.ai/artifact/abc")).toEqual({
      url: "https://claude.ai/artifact/abc",
      host: "claude.ai",
    });
    expect(agentPageShareLink(undefined)).toBeNull();
    expect(agentPageShareLink("http://claude.ai/artifact/abc")).toBeNull();
    expect(agentPageShareLink("javascript:alert(1)")).toBeNull();
    // A link that hides its real host behind a login part.
    expect(agentPageShareLink("https://claude.ai@evil.example/artifact")).toBeNull();
  });
});

describe("applyAgentPagePublication", () => {
  // Plain strings for ids keep the cases readable; branded where the type needs it.
  const publication = (overrides: {
    readonly versionId: string;
    readonly version: number;
    readonly pageId?: string;
    readonly turnId?: string;
    readonly title?: string;
  }): AgentPagePublication => ({
    pageId: AgentPageId.make(overrides.pageId ?? "page-1"),
    versionId: AgentPageVersionId.make(overrides.versionId),
    version: overrides.version,
    turnId: TurnId.make(overrides.turnId ?? "turn-1"),
    participantId: null,
    title: overrides.title ?? "Funnel",
    kind: "html",
    height: 400,
  });
  const apply = (
    pages: ReadonlyArray<OrchestrationAgentPage>,
    page: AgentPagePublication,
    sequence: number,
  ) =>
    applyAgentPagePublication(pages, page, {
      sequence,
      occurredAt: `2026-10-09T00:00:0${sequence}Z`,
    });

  it("replaces a page in place when its turn publishes it again", () => {
    let pages = apply([], publication({ versionId: "v1", version: 1 }), 1);
    pages = apply(pages, publication({ pageId: "page-2", versionId: "w1", version: 1 }), 2);
    pages = apply(pages, publication({ versionId: "v2", version: 2, title: "Funnel, live" }), 3);
    expect(pages.map((page) => [page.pageId, page.versionId, page.placementSequence])).toEqual([
      ["page-1", "v2", 1],
      ["page-2", "w1", 2],
    ]);
  });

  it("gives a later turn's update a place of its own, keeping the earlier turn's version", () => {
    let pages = apply([], publication({ versionId: "v1", version: 1 }), 1);
    pages = apply(pages, publication({ versionId: "v2", version: 2, turnId: "turn-2" }), 5);
    expect(pages.map((page) => [page.turnId, page.versionId])).toEqual([
      ["turn-1", "v1"],
      ["turn-2", "v2"],
    ]);
  });

  it("ignores a publish older than the version already shown", () => {
    const pages = apply([], publication({ versionId: "v3", version: 3 }), 1);
    expect(apply(pages, publication({ versionId: "v2", version: 2 }), 2)).toBe(pages);
  });
});

describe("settleViewportHeights", () => {
  it("sets viewport heights to an 800px window's in stylesheets, style attributes and script styles", () => {
    const settled = (html: string) => settleViewportHeights(html);
    expect(settled("<style>body { min-height: 100vh; margin-top: -5vh }</style>")).toBe(
      "<style>body { min-height: 800px; margin-top: -40px }</style>",
    );
    expect(
      settled("<style>.chart { height: 50dvh; }</style><style>.a{block-size:.5svb}</style>"),
    ).toBe("<style>.chart { height: 400px; }</style><style>.a{block-size:4px}</style>");
    expect(settled('<div style="height: calc(100vmax - 20px)"></div>')).toBe(
      '<div style="height: calc(100vw - 20px)"></div>',
    );
    expect(settled('<script>el.innerHTML = `<div style="height: 60lvh"></div>`;</script>')).toBe(
      '<script>el.innerHTML = `<div style="height: 480px"></div>`;</script>',
    );
    expect(settled('<script>document.body.style.minHeight = "100vh";</script>')).toBe(
      '<script>document.body.style.minHeight = "800px";</script>',
    );
    expect(settled('<script>el.style.setProperty("height", "45dvh");</script>')).toBe(
      '<script>el.style.setProperty("height", "360px");</script>',
    );
    expect(settled('<div title="a > b" style="height: 100vh">100vh</div>')).toBe(
      '<div title="a > b" style="height: 800px">100vh</div>',
    );
    expect(settled('<style title="a > b">body { height: 75vh; }</style>')).toBe(
      '<style title="a > b">body { height: 600px; }</style>',
    );
    expect(
      settled("<script>el.innerHTML = '<style title=\"100vh\">.a{height:100vh}</style>';</script>"),
    ).toBe("<script>el.innerHTML = '<style title=\"100vh\">.a{height:800px}</style>';</script>");
  });

  it("leaves prose, HTML/CSS comments and strings, class identifiers, vw/vmin, and base64 image runs", () => {
    for (const html of [
      "<p>Never use 100vh on html or body.</p>",
      '<!-- <div style="height: 100vh"></div> --><p>ok</p>',
      '<div data-note=" style=100vh">ok</div>',
      '<style>/* 100vh */ .h-100vh::after { content: "100vh"; width: 50vw; height: 20vmin; }</style>',
      '<img src="data:image/png;base64,ABC1vhDEF">',
      "<textarea><style>body { height: 100vh; }</style></textarea>",
      `<div style="background: url(100vh.png); --note: '100vh'">ok</div>`,
    ]) {
      expect(settleViewportHeights(html)).toBe(html);
    }
  });

  it("scans pathological repeated attributes in linear time", () => {
    for (const html of [`<div ${"=".repeat(50_000)}`, `<script ${"=".repeat(50_000)}`]) {
      expect(settleViewportHeights(html)).toBe(html);
    }
  });
});

describe("isAgentPageEscapeMessage", () => {
  it("recognizes only the Escape bridge notification", () => {
    expect(isAgentPageEscapeMessage({ jsonrpc: "2.0", method: "threadlines/escape" })).toBe(true);
    expect(isAgentPageEscapeMessage({ jsonrpc: "2.0", method: "threadlines/page-left" })).toBe(
      false,
    );
    expect(isAgentPageEscapeMessage(null)).toBe(false);
  });
});
