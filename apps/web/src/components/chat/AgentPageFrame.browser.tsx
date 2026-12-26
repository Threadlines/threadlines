import "../../index.css";

import {
  AgentPageId,
  AgentPageVersionId,
  EnvironmentId,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { AGENT_PAGE_MIN_HEIGHT, type AgentPageContentSize } from "@threadlines/shared/agentPages";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { useRef } from "react";
import { render } from "vitest-browser-react";

import { AgentPageFrame } from "./AgentPageFrame";
import { AgentPageRow, computeBorderlessControlsPlacement } from "./AgentPageRow";
import { ExpandedImageViewerHost } from "./ExpandedImageViewerHost";
import { TranscriptSelectionLayer } from "./TranscriptSelectionPopover";

// Stored pages by version id: what `pages.read` would return.
const storedPages = vi.hoisted(
  () =>
    new Map<string, string | { readonly kind: "html" | "markdown"; readonly content: string }>(),
);

vi.mock("./agentPageClient", async () => {
  const { AGENT_PAGE_FALLBACK_THEMES } = await import("@threadlines/shared/agentPages");
  const theme = AGENT_PAGE_FALLBACK_THEMES.dark;
  const stored = (ref: { readonly versionId: string }) => {
    const entry = storedPages.get(ref.versionId);
    return typeof entry === "string"
      ? { kind: "html" as const, content: entry }
      : (entry ?? { kind: "html" as const, content: "" });
  };
  return {
    cachedAgentPageContent: stored,
    readAgentPageContent: (ref: { readonly versionId: string }) => Promise.resolve(stored(ref)),
    useAgentPageTheme: () => theme,
  };
});

const versionOf = (versionId: string, content: string) => {
  storedPages.set(versionId, content);
  return {
    environmentId: EnvironmentId.make("environment-local"),
    threadId: ThreadId.make("thread-pages"),
    pageId: AgentPageId.make("page-1"),
    versionId: AgentPageVersionId.make(versionId),
  };
};

// A page's attempt to hide that it is leaving: a capturing listener of its own
// that stops the event before the wrapper's hears it.
const SILENCE_LEAVING = `addEventListener("pagehide", function (event) { event.stopImmediatePropagation(); }, true);`;
const LEAVE = `location.href = "data:text/html,<p>gone</p>";`;

/**
 * Every load of a frame in the document, with the window it loaded in, from
 * before the frame exists: a load that already happened is never waited for.
 * Loads do not bubble, but they are captured on the way down.
 */
function watchFrameLoads() {
  const windows: Array<Window | null> = [];
  const onLoad = (event: Event) => {
    if (event.target instanceof HTMLIFrameElement) windows.push(event.target.contentWindow);
  };
  document.addEventListener("load", onLoad, true);
  return { windows, stop: () => document.removeEventListener("load", onLoad, true) };
}

/** An inline picture of the given size and color. */
const picture = (color: string) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><rect width="160" height="100" fill="${color}"/></svg>`)}`;

/** The frame decides what a load means as it happens; this is time for the answer to show. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 150));

describe("AgentPageFrame", () => {
  let loads: ReturnType<typeof watchFrameLoads> | undefined;
  afterEach(() => loads?.stop());

  it("keeps showing a page whose row is moved in the document", async () => {
    loads = watchFrameLoads();
    const { windows } = loads;
    const version = versionOf("moved", "<p>Signups by week</p>");
    await render(
      <div data-testid="rows">
        <div data-testid="row-above">A step</div>
        <div data-testid="page-row" style={{ height: 160 }}>
          <AgentPageFrame version={version} title="Signups" className="size-full" />
        </div>
      </div>,
    );
    await vi.waitFor(() => expect(windows).toHaveLength(1));
    const frame = document.querySelector("iframe");

    // What the timeline's list does when it re-sorts its rows, in a browser
    // that cannot move a row in place: the row leaves the document and comes
    // back, and the frame loads its page again in a new window.
    const rows = page.getByTestId("rows").element();
    rows.insertBefore(page.getByTestId("page-row").element(), rows.firstChild);
    await vi.waitFor(() => expect(windows).toHaveLength(2));
    // Compared here, not by a matcher: it may not look inside another origin's window.
    expect(windows[0] === windows[1]).toBe(false);

    await settled();
    expect(page.getByText(/was stopped/).elements()).toHaveLength(0);
    expect(document.querySelector("iframe")).toBe(frame);
  });

  it("opens the page's pictures in the image viewer at the one the reader clicked", async () => {
    const version = versionOf(
      "pictures",
      `<img src="${picture("red")}" alt="Before"><img src="${picture("green")}" alt="After">` +
        `<a href="https://example.com"><img src="${picture("blue")}" alt="A link"></a>` +
        `<img src="${picture("gray")}" alt="Handled">` +
        // A page handling its pictures' clicks itself, from the document.
        `<script>document.addEventListener("click", function (event) { if (event.target.alt === "Handled") event.preventDefault(); });</script>`,
    );
    await render(
      <div style={{ height: 160 }}>
        <AgentPageFrame version={version} title="Screens" className="size-full" />
        <ExpandedImageViewerHost />
      </div>,
    );
    const frame = page.frameLocator(page.getByTitle("Screens"));
    const viewer = page.getByRole("dialog", { name: "Expanded image preview" });
    await frame.getByAltText("Handled").click();
    await settled();
    expect(viewer.elements()).toHaveLength(0);

    await frame.getByAltText("After").click();
    // Three pictures: the one inside a link stays the link's.
    await expect.element(viewer.getByText("After (2/3)")).toBeVisible();
    expect(viewer.getByRole("img").element().getAttribute("src")).toBe(picture("green"));
    await userEvent.keyboard("{Escape}");
  });

  it("stops a page that leaves after it loaded, though it hides that it is leaving", async () => {
    const version = versionOf(
      "leaves-later",
      `<p>About to leave</p><script>${SILENCE_LEAVING} addEventListener("load", function () { setTimeout(function () { ${LEAVE} }, 50); });</script>`,
    );
    await render(
      <div style={{ height: 160 }}>
        <AgentPageFrame version={version} title="Later" className="size-full" />
      </div>,
    );

    await expect
      .element(page.getByText("Later tried to open another page and was stopped."))
      .toBeVisible();
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("says a page is loading until its own load handlers have laid it out", async () => {
    const version = versionOf(
      "lays-out-on-load",
      `<div id="chart" style="height: 50px"></div><script>addEventListener("load", function () { document.getElementById("chart").style.height = "300px"; });</script>`,
    );
    const sizes: AgentPageContentSize[] = [];
    await render(
      <div style={{ height: 160 }}>
        <AgentPageFrame
          version={version}
          title="Chart"
          className="size-full"
          onContentSize={(size) => sizes.push(size)}
        />
      </div>,
    );
    await vi.waitFor(() => expect(sizes.some((size) => size.loaded)).toBe(true));
    await settled();
    // HTML pages include an 8px top+bottom gutter (+16px) so shadows and focus rings never clip.
    expect(sizes[0]?.loaded).toBe(false);
    expect(sizes[0]?.height).toBeLessThan(316);
    expect(sizes.filter((size) => size.loaded).map((size) => size.height)).toEqual([316]);
  });
});

describe("AgentPageRow", () => {
  it("lets a page shrink its frame once it has loaded, not while it is loading", async () => {
    // Reports spaced apart, as a page's pictures come in: each is drawn. The
    // last says loading and nothing follows it, as when something the page
    // waits for never comes: in time it is taken at its word.
    const report = (height: number, loaded: boolean, delay: number) =>
      `setTimeout(function () { parent.postMessage({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: ${height}, loaded: ${loaded} } }, "*"); }, ${delay});`;
    const version = versionOf(
      "loading",
      `<div style="height: 300px">A chart</div><script>addEventListener("load", function () { ${report(40, false, 50)} ${report(120, true, 200)} ${report(40, false, 1000)} });</script>`,
    );
    const frameHeights: number[] = [];
    let shrunkAt: number | undefined;
    const watch = new MutationObserver(() => {
      const frame = document.querySelector("iframe");
      if (!frame) return;
      frameHeights.push(frame.getBoundingClientRect().height);
      if (frameHeights.at(-1) === AGENT_PAGE_MIN_HEIGHT) shrunkAt ??= performance.now();
    });
    watch.observe(document.body, { attributes: true, childList: true, subtree: true });
    // When the page's last report came: an older report's wait must not end early.
    let lastLoadingReportAt = 0;
    const onReport = (event: MessageEvent) => {
      if (event.data?.params?.loaded === false) lastLoadingReportAt = performance.now();
    };
    window.addEventListener("message", onReport);
    try {
      await render(
        <div style={{ width: 600 }}>
          <AgentPageRow
            environmentId={version.environmentId}
            threadId={version.threadId}
            page={{
              pageId: version.pageId,
              versionId: version.versionId,
              version: 1,
              turnId: TurnId.make("turn-1"),
              participantId: null,
              title: "Chart",
              kind: "html",
              height: 316,
              heights: [
                [288, 316],
                [1144, 316],
              ],
              createdAt: "2026-10-23T12:00:00.000Z",
              updatedAt: "2026-10-23T12:00:00.000Z",
            }}
            updated={false}
          />
        </div>,
      );
      const frame = page.getByTitle("Chart");
      await expect
        .poll(() => frame.element().getBoundingClientRect().height, { timeout: 5_000 })
        .toBe(AGENT_PAGE_MIN_HEIGHT);
      const drawn = frameHeights.filter((height, index) => height !== frameHeights[index - 1]);
      expect(drawn).toEqual([316, 120, AGENT_PAGE_MIN_HEIGHT]);
      expect(shrunkAt! - lastLoadingReportAt).toBeGreaterThanOrEqual(1_950);
    } finally {
      watch.disconnect();
      window.removeEventListener("message", onReport);
    }
  });

  it("fits a page whose own styles hold it at its frame's height, without growing after it", async () => {
    // A project's stylesheet copied into a mockup: with the body's padding on
    // top of its 100%, the page is always taller than its frame.
    const version = versionOf(
      "follows-frame",
      `<style>html, body { margin: 0; height: 100% } body { padding: 14px 12px }</style>` +
        `<div style="height: 300px">A mockup</div>`,
    );
    await render(
      <div style={{ width: 600 }}>
        <AgentPageRow
          environmentId={version.environmentId}
          threadId={version.threadId}
          page={{
            pageId: version.pageId,
            versionId: version.versionId,
            version: 1,
            turnId: TurnId.make("turn-1"),
            participantId: null,
            title: "Mockup",
            kind: "html",
            height: 400,
            heights: [
              [288, 400],
              [1144, 400],
            ],
            createdAt: "2026-12-22T12:00:00.000Z",
            updatedAt: "2026-12-22T12:00:00.000Z",
          }}
          updated={false}
        />
      </div>,
    );
    const frame = page.getByTitle("Mockup");
    // The box, the body's padding and the 8px gutter on each side.
    const fitted = 300 + 28 + 16;
    await expect.poll(() => frame.element().getBoundingClientRect().height).toBe(fitted);
    await settled();
    expect(frame.element().getBoundingClientRect().height).toBe(fitted);
  });

  it("offers copy and add-note on text the reader selects in a page, as in the chat", async () => {
    const version = versionOf(
      "selectable",
      `<p>Part 2: the products</p><p id="row">edwards-est-vigilant-gsa-ct2.html</p>` +
        // A page cannot raise the actions by itself, without the reader in it.
        `<script>addEventListener("load", function () { parent.postMessage({ jsonrpc: "2.0", method: "threadlines/selection-changed", params: { text: "forged", top: 0, left: 0, bottom: 10, right: 10 } }, "*"); });</script>`,
    );
    const other = versionOf("other", "<p>Another page</p>");
    const onAddHighlight = vi.fn();
    const pageProps = (ref: typeof version, title: string) => ({
      pageId: ref.pageId,
      versionId: ref.versionId,
      version: 1,
      turnId: TurnId.make("turn-1"),
      participantId: null,
      title,
      kind: "html" as const,
      height: 120,
      createdAt: "2026-10-23T12:00:00.000Z",
      updatedAt: "2026-10-23T12:00:00.000Z",
    });
    function Timeline() {
      const containerRef = useRef<HTMLDivElement>(null);
      return (
        <div ref={containerRef} style={{ position: "relative", width: 600, height: 400 }}>
          <AgentPageRow
            environmentId={version.environmentId}
            threadId={version.threadId}
            page={pageProps(version, "Fixes")}
            updated={false}
          />
          <AgentPageRow
            environmentId={other.environmentId}
            threadId={other.threadId}
            page={{ ...pageProps(other, "Other"), pageId: AgentPageId.make("page-2") }}
            updated={false}
          />
          <TranscriptSelectionLayer containerRef={containerRef} onAddHighlight={onAddHighlight} />
        </div>
      );
    }
    let forged = false;
    const onForged = (event: MessageEvent) => {
      if (event.data?.params?.text === "forged") forged = true;
    };
    window.addEventListener("message", onForged);
    await render(<Timeline />);
    const addNote = page.getByRole("button", { name: "Add note" });
    const pageText = page
      .frameLocator(page.getByTitle("Fixes"))
      .getByText("edwards-est-vigilant-gsa-ct2.html");
    await vi.waitFor(() => expect(forged).toBe(true));
    window.removeEventListener("message", onForged);
    await settled();
    expect(addNote.elements()).toHaveLength(0);

    await pageText.tripleClick();
    await expect.element(addNote).toBeVisible();
    // Beside the selected line, not somewhere else on the page.
    const line = page.getByTitle("Fixes").element().getBoundingClientRect();
    const actions = addNote.element().getBoundingClientRect();
    expect(actions.top).toBeGreaterThan(line.top);
    expect(actions.top).toBeLessThan(line.top + 120);

    // A click into another page leaves this page's selection behind, and its actions.
    await page.frameLocator(page.getByTitle("Other")).getByText("Another page").click();
    await page.frameLocator(page.getByTitle("Other")).getByText("Another page").click();
    await expect.poll(() => addNote.elements()).toHaveLength(0);

    await pageText.tripleClick();
    await expect.element(addNote).toBeVisible();

    await addNote.click();
    await expect.element(page.getByPlaceholder("Add context for this highlight")).toHaveFocus();
    await userEvent.keyboard("This one failed");
    await page.getByRole("button", { name: "Add", exact: true }).click();
    expect(onAddHighlight).toHaveBeenCalledWith({
      sourceMessageId: version.pageId,
      sourceRole: "page",
      selectedText: "edwards-est-vigilant-gsa-ct2.html",
      note: "This one failed",
    });
  });

  it("computes top, bottom fallback, clamped last-row, and hidden placements accurately", () => {
    const clipRect = { top: 0, bottom: 400, left: 0, right: 800 };
    const pillSize = { width: 54, height: 28 };

    // Fits cleanly above top-right.
    expect(
      computeBorderlessControlsPlacement({
        pageRect: { top: 60, bottom: 260, left: 20, right: 760 },
        clipRect,
        pillSize,
      }),
    ).toEqual({ side: "top", top: 30, left: 706, bridgePx: 4 });

    // Top clipped at top of viewport -> falls back to bottom-right.
    expect(
      computeBorderlessControlsPlacement({
        pageRect: { top: 12, bottom: 212, left: 20, right: 760 },
        clipRect,
        pillSize,
      }),
    ).toEqual({ side: "bottom", top: 214, left: 706, bridgePx: 4 });

    // Only the last 20px of a tall page remain at the top of the viewport -> bottom fallback still fits.
    expect(
      computeBorderlessControlsPlacement({
        pageRect: { top: -380, bottom: 20, left: 20, right: 760 },
        clipRect,
        pillSize,
      }),
    ).toEqual({ side: "bottom", top: 22, left: 706, bridgePx: 4 });

    // Tall page scrolled past top, bottom is near viewport bottom -> clamps within 8px bottom gutter with zero inward bridge.
    expect(
      computeBorderlessControlsPlacement({
        pageRect: { top: -200, bottom: 376, left: 20, right: 760 },
        clipRect,
        pillSize,
      }),
    ).toEqual({ side: "bottom", top: 370, left: 706, bridgePx: 0 });

    // Extra-tall page scrolled to the middle -> neither edge in view, hidden to avoid overlap.
    expect(
      computeBorderlessControlsPlacement({
        pageRect: { top: -300, bottom: 700, left: 20, right: 760 },
        clipRect,
        pillSize,
      }),
    ).toEqual({ side: "hidden" });

    // Completely scrolled off screen -> hidden.
    expect(
      computeBorderlessControlsPlacement({
        pageRect: { top: -400, bottom: -10, left: 20, right: 760 },
        clipRect,
        pillSize,
      }),
    ).toEqual({ side: "hidden" });

    // RTL aligns to the page's left edge.
    expect(
      computeBorderlessControlsPlacement({
        pageRect: { top: 60, bottom: 260, left: 40, right: 760 },
        clipRect,
        pillSize,
        dir: "rtl",
      }),
    ).toEqual({ side: "top", top: 30, left: 40, bridgePx: 4 });
  });
});
