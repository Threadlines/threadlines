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

import { LegendList } from "@legendapp/list/react";
import { AgentPageFrame } from "./AgentPageFrame";
import { AgentPageRow, computeBorderlessControlsPlacement } from "./AgentPageRow";
import { ExpandedImageViewerHost } from "./ExpandedImageViewerHost";
import { TranscriptSelectionLayer } from "./TranscriptSelectionPopover";
import { publishMainAreaEndInset, publishMainAreaStart } from "../../mainAreaLayout";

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

/**
 * Focus landing in a page soon after typing in the app counts as the page
 * taking it (AgentPageFrame's focus guard): a reader who just typed clicks
 * into a page a moment later.
 */
const pastTypingWindow = () => new Promise((resolve) => setTimeout(resolve, 1_600));

const DEFAULT_VIEWPORT = { width: 1_600, height: 1_300 } as const;

/**
 * Parks the browser pointer in the bottom-right corner so a prior test's hover
 * or click cannot leave it resting over a newly mounted frame.
 */
async function parkPointerAway() {
  const parking = document.createElement("div");
  parking.style.cssText = "position:fixed;right:0;bottom:0;width:24px;height:24px";
  document.body.append(parking);
  try {
    await userEvent.hover(parking);
  } finally {
    parking.remove();
  }
}

/** Which of a frame's edges fade out, read from its mask. */
function fadedEdges(frame: HTMLElement) {
  const mask = frame.style.maskImage;
  return {
    top: mask.startsWith("linear-gradient(transparent"),
    bottom: mask.endsWith("transparent)"),
  };
}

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

  it("fades the edge a page goes on past, and follows the reader's scrolling", async () => {
    const version = versionOf("tall", `<div style="height: 600px">A long report</div>`);
    const short = versionOf("short", `<p>A short note</p>`);
    // Held at the frame's height, it outgrows its body without the body
    // changing size.
    const board = versionOf(
      "board",
      `<style>html, body { height: 100% }</style><div id="list" style="height: 40px">Tasks</div>` +
        `<script>addEventListener("load", function () { setTimeout(function () { document.getElementById("list").style.height = "600px"; }, 100); });</script>`,
    );
    await render(
      <div>
        <div style={{ height: 160 }}>
          <AgentPageFrame version={version} title="Report" className="size-full" />
        </div>
        <div style={{ height: 160 }}>
          <AgentPageFrame version={short} title="Note" className="size-full" />
        </div>
        <div style={{ height: 160 }}>
          <AgentPageFrame version={board} title="Board" className="size-full" />
        </div>
      </div>,
    );
    const frame = page.getByTitle("Report").element() as HTMLElement;
    await vi.waitFor(() => expect(fadedEdges(frame)).toEqual({ top: false, bottom: true }));

    await userEvent.wheel(frame, { delta: { y: 200 } });
    await vi.waitFor(() => expect(fadedEdges(frame)).toEqual({ top: true, bottom: true }));
    await userEvent.wheel(frame, { delta: { y: 1000 } });
    await vi.waitFor(() => expect(fadedEdges(frame)).toEqual({ top: true, bottom: false }));

    expect(fadedEdges(page.getByTitle("Note").element() as HTMLElement)).toEqual({
      top: false,
      bottom: false,
    });
    const boardFrame = page.getByTitle("Board").element() as HTMLElement;
    await vi.waitFor(() => expect(fadedEdges(boardFrame)).toEqual({ top: false, bottom: true }));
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

  it("offers the same actions in the full-size view, beside the text at any zoom", async () => {
    const version = versionOf(
      "full-size",
      `<p style="margin:0;position:absolute;top:200px;left:20px">fire-lite-ann-rly.html</p>`,
    );
    const onAddHighlight = vi.fn();
    await render(
      <AgentPageRow
        environmentId={version.environmentId}
        threadId={version.threadId}
        page={{
          pageId: version.pageId,
          versionId: version.versionId,
          version: 1,
          turnId: TurnId.make("turn-1"),
          participantId: null,
          title: "Products",
          kind: "html",
          height: 120,
          createdAt: "2026-10-23T12:00:00.000Z",
          updatedAt: "2026-10-23T12:00:00.000Z",
        }}
        updated={false}
        onAddHighlight={onAddHighlight}
      />,
    );
    await userEvent.hover(page.getByTitle("Products"));
    await page.getByRole("button", { name: "Open Products full size" }).click();
    const dialog = page.getByRole("dialog");
    const addNote = dialog.getByRole("button", { name: "Add note" });
    const frame = dialog.getByTitle("Products");
    const line = page.frameLocator(frame).getByText("fire-lite-ann-rly.html");
    const actionsBelowFrameTop = () =>
      addNote.element().getBoundingClientRect().top - frame.element().getBoundingClientRect().top;
    const zoomIn = dialog.getByRole("button", { name: "Zoom in" });
    // The view has loaded the page and settled its focus.
    await expect.element(zoomIn).toBeEnabled();
    // The test before typed its note just now.
    await pastTypingWindow();
    await line.tripleClick();
    await expect.element(addNote).toBeVisible();
    // The line sits 200px down the page.
    expect(actionsBelowFrameTop()).toBeGreaterThan(210);
    expect(actionsBelowFrameTop()).toBeLessThan(260);

    // Zoomed to 125% it is drawn 250px down, and the actions follow it.
    await zoomIn.click();
    await zoomIn.click();
    await expect.element(dialog.getByText("125%")).toBeVisible();
    await expect.poll(actionsBelowFrameTop).toBeGreaterThan(265);

    // Escape in the note, even on its buttons, closes the note, not the full-size view.
    const noteInput = dialog.getByPlaceholder("Add context for this highlight");
    await addNote.click();
    await expect.element(noteInput).toHaveFocus();
    await userEvent.keyboard("Discontinued");
    await userEvent.keyboard("{Tab}");
    await expect.element(dialog.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect
      .poll(() => dialog.getByRole("button", { name: "Add", exact: true }).elements())
      .toHaveLength(0);
    await expect.element(dialog).toBeVisible();

    await dialog.getByRole("button", { name: /^Zoom 125%/ }).click();
    await pastTypingWindow();
    await line.tripleClick();
    await expect.element(addNote).toBeVisible();
    await addNote.click();
    await expect.element(noteInput).toHaveFocus();
    await userEvent.keyboard("Discontinued");
    // A look at the source keeps the note being written.
    const source = dialog.getByRole("button", { name: "Source" });
    await source.click();
    await source.click();
    await expect.element(noteInput).toHaveValue("Discontinued");
    await dialog.getByRole("button", { name: "Add", exact: true }).click();
    expect(onAddHighlight).toHaveBeenCalledWith({
      sourceMessageId: version.pageId,
      sourceRole: "page",
      selectedText: "fire-lite-ann-rly.html",
      note: "Discontinued",
    });
  });

  it("renders HTML pages borderless on canvas, collapses to a titled row, and keeps Markdown paneled", async () => {
    const htmlVersion = versionOf("canvas-html", "<p>Interactive demo</p>");
    const mdVersion = {
      environmentId: EnvironmentId.make("environment-local"),
      threadId: ThreadId.make("thread-pages"),
      pageId: AgentPageId.make("page-md"),
      versionId: AgentPageVersionId.make("panel-md"),
    };
    storedPages.set("panel-md", { kind: "markdown", content: "# Notes\n\nDetails." });

    await render(
      <div style={{ width: 640 }}>
        <AgentPageRow
          environmentId={htmlVersion.environmentId}
          threadId={htmlVersion.threadId}
          page={{
            pageId: htmlVersion.pageId,
            versionId: htmlVersion.versionId,
            version: 1,
            turnId: TurnId.make("turn-1"),
            participantId: null,
            title: "Hover pills",
            kind: "html",
            height: 120,
            createdAt: "2026-12-05T12:00:00.000Z",
            updatedAt: "2026-12-05T12:00:00.000Z",
          }}
          updated={false}
        />
        <AgentPageRow
          environmentId={mdVersion.environmentId}
          threadId={mdVersion.threadId}
          page={{
            pageId: mdVersion.pageId,
            versionId: mdVersion.versionId,
            version: 1,
            turnId: TurnId.make("turn-1"),
            participantId: null,
            title: "Design Notes",
            kind: "markdown",
            height: 120,
            createdAt: "2026-12-05T12:00:00.000Z",
            updatedAt: "2026-12-05T12:00:00.000Z",
          }}
          updated={false}
        />
      </div>,
    );

    const htmlRow = document.querySelector(`[data-agent-page-row="${htmlVersion.pageId}"]`)!;
    const mdRow = document.querySelector(`[data-agent-page-row="${mdVersion.pageId}"]`)!;
    expect(htmlRow.getAttribute("data-agent-page-surface")).toBe("canvas");
    expect(mdRow.getAttribute("data-agent-page-surface")).toBe("panel");
    await expect.element(page.getByText("Design Notes")).toBeVisible();

    // Minimizing a borderless HTML page folds it into a quiet titled row.
    await userEvent.hover(page.getByTitle("Hover pills"));
    await page.getByRole("button", { name: "Minimize Hover pills" }).click();
    expect(htmlRow.getAttribute("data-agent-page-surface")).toBe("panel");
    await expect.element(page.getByText("Hover pills")).toBeVisible();

    // Clicking the collapsed title restores the borderless HTML canvas.
    await page.getByText("Hover pills").click();
    expect(htmlRow.getAttribute("data-agent-page-surface")).toBe("canvas");
  });

  it("contains scrollIntoView inside inline frames and closes full-size on unhandled Escape", async () => {
    const version = versionOf(
      "scroll-and-esc",
      `<button id="btn" type="button" onclick="document.getElementById('target').scrollIntoView()">Jump</button>` +
        `<div style="height: 220px"></div><div id="target">Bottom</div>`,
    );
    await render(
      <div data-testid="chat-scroller" style={{ width: 640, height: 260, overflowY: "auto" }}>
        <div style={{ height: 400 }}>Older messages</div>
        <AgentPageRow
          environmentId={version.environmentId}
          threadId={version.threadId}
          page={{
            pageId: version.pageId,
            versionId: version.versionId,
            version: 1,
            turnId: TurnId.make("turn-1"),
            participantId: null,
            title: "Scroll test",
            kind: "html",
            height: 180,
            createdAt: "2026-12-05T12:00:00.000Z",
            updatedAt: "2026-12-05T12:00:00.000Z",
          }}
          updated={false}
        />
      </div>,
    );

    const scroller = page.getByTestId("chat-scroller").element() as HTMLDivElement;
    scroller.scrollTop = 300;
    const beforeScroll = scroller.scrollTop;
    const inlineFrame = page.frameLocator(page.getByTitle("Scroll test"));
    await inlineFrame.getByRole("button", { name: "Jump" }).click();
    await settled();
    expect(scroller.scrollTop).toBe(beforeScroll);

    // Open full size, focus inside the iframe, and press Escape to close the dialog.
    await page.getByRole("button", { name: "Open Scroll test full size" }).click();
    const dialog = page.getByRole("dialog");
    await expect.element(dialog).toBeVisible();
    await pastTypingWindow();
    const dialogFrame = page.frameLocator(dialog.getByTitle("Scroll test"));
    await dialogFrame.getByRole("button", { name: "Jump" }).click();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => page.getByRole("dialog").elements()).toHaveLength(0);
  });

  it("reveals the expand button on hover and centers full-size over the whole window above sidebars", async () => {
    const version = versionOf("centered-full-size", `<p>Wide chart</p>`);
    await page.viewport(1_600, 1_000);
    publishMainAreaStart(360);
    publishMainAreaEndInset(0);
    try {
      await render(
        <div style={{ width: 640 }}>
          <AgentPageRow
            environmentId={version.environmentId}
            threadId={version.threadId}
            page={{
              pageId: version.pageId,
              versionId: version.versionId,
              version: 1,
              turnId: TurnId.make("turn-1"),
              participantId: null,
              title: "Wide chart",
              kind: "html",
              height: 120,
              createdAt: "2026-12-05T12:00:00.000Z",
              updatedAt: "2026-12-05T12:00:00.000Z",
            }}
            updated={false}
          />
        </div>,
      );
      const expandButton = page.getByRole("button", { name: "Open Wide chart full size" });
      const pill = expandButton.element().parentElement!;
      // Hovering inside the page iframe reveals the floating corner controls.
      await userEvent.hover(page.getByTitle("Wide chart"));
      await expect
        .poll(() => Number.parseFloat(window.getComputedStyle(pill).opacity))
        .toBeGreaterThan(0.95);

      await expandButton.click();
      const dialog = page.getByRole("dialog");
      await expect.element(dialog).toBeVisible();
      const viewport = document.querySelector<HTMLElement>('[data-slot="dialog-viewport"]')!;
      const popup = document.querySelector<HTMLElement>('[data-slot="dialog-popup"]')!;

      const assertCenteredOnWindow = async () => {
        await vi.waitFor(() => {
          const vpRect = viewport.getBoundingClientRect();
          expect(vpRect.left).toBe(0);
          expect(vpRect.right).toBe(window.innerWidth);
          expect(Number(window.getComputedStyle(viewport).zIndex)).toBeGreaterThanOrEqual(50);
          const rect = popup.getBoundingClientRect();
          expect((rect.left + rect.right) / 2).toBeCloseTo(window.innerWidth / 2, 0);
          // 1200px dialog on a 1600px window starts at 200px, overlaying a 360px left sidebar.
          expect(rect.left).toBeLessThan(360);
        });
      };

      await assertCenteredOnWindow();
      // Right sidebar open too: still centered on the full window, overlaying both sidebars.
      publishMainAreaEndInset(420);
      await assertCenteredOnWindow();
      // Left closed, right open: still centered on the full window.
      publishMainAreaStart(0);
      await assertCenteredOnWindow();
    } finally {
      publishMainAreaStart(0);
      publishMainAreaEndInset(0);
      await page.viewport(DEFAULT_VIEWPORT.width, DEFAULT_VIEWPORT.height);
    }
  });

  it("floats controls above top-right outside LegendList rows, hides on leave, and falls back to bottom-right when scrolled", async () => {
    const version = versionOf(
      "floating-fallback",
      `<div style="height: 440px; padding: 8px; box-sizing: border-box;">` +
        `<div style="display:flex;justify-content:space-between"><span>Header</span><span>Badge</span></div>` +
        `<div style="margin-top: 380px">Bottom row</div>` +
        `</div>`,
    );
    try {
      await page.viewport(800, 500);
      // The test before clicks the expand button inside the top-left region of the viewport;
      // park the pointer away before mounting so Chromium cannot fire a synthetic mouseenter.
      await parkPointerAway();
      const rows = [
        { id: "intro", kind: "intro" as const },
        { id: "page", kind: "page" as const },
        { id: "outro", kind: "outro" as const },
      ];

      await render(
        <div data-testid="timeline-shell" className="relative h-[300px] w-[720px]">
          <LegendList
            data={rows}
            keyExtractor={(item) => item.id}
            estimatedItemSize={200}
            recycleItems={false}
            data-chat-messages-list="true"
            className="h-full overflow-x-hidden px-4"
            ListHeaderComponent={<div className="h-4" />}
            ListFooterComponent={<div className="h-4" />}
            renderItem={({ item }) => (
              <div className="mx-auto w-full max-w-4xl overflow-x-clip px-2">
                {item.kind === "intro" ? (
                  <div data-testid="intro-row" className="pb-3 pt-2">
                    Preceding message line
                  </div>
                ) : item.kind === "page" ? (
                  <div className="pb-2">
                    <AgentPageRow
                      environmentId={version.environmentId}
                      threadId={version.threadId}
                      page={{
                        pageId: version.pageId,
                        versionId: version.versionId,
                        version: 1,
                        turnId: TurnId.make("turn-1"),
                        participantId: null,
                        title: "Tall report",
                        kind: "html",
                        height: 460,
                        createdAt: "2026-12-07T01:00:00.000Z",
                        updatedAt: "2026-12-07T01:00:00.000Z",
                      }}
                      updated={false}
                    />
                  </div>
                ) : (
                  <div className="pb-4 pt-2">Follow-up reply</div>
                )}
              </div>
            )}
          />
        </div>,
      );

      const frame = page.getByTitle("Tall report");
      const expandButton = page.getByRole("button", { name: "Open Tall report full size" });
      const pill = expandButton.element().parentElement!;
      const wrapper = pill.parentElement!;

      // At rest: hidden and does not intercept pointer events over preceding text.
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      expect(window.getComputedStyle(pill).opacity).toBe("0");
      expect(window.getComputedStyle(wrapper).pointerEvents).toBe("none");

      // Hovering near the top reveals the pill strictly above the HTML frame.
      await userEvent.hover(frame, { position: { x: 120, y: 40 } });
      await expect
        .poll(() => Number.parseFloat(window.getComputedStyle(pill).opacity))
        .toBeGreaterThan(0.95);
      expect(wrapper.getAttribute("data-agent-page-controls")).toBe("top");
      const frameTopRect = frame.element().getBoundingClientRect();
      const topPillRect = pill.getBoundingClientRect();
      expect(topPillRect.bottom).toBeLessThanOrEqual(frameTopRect.top);

      // Moving onto the pill keeps it open; moving away to the preceding message hides it again.
      await userEvent.hover(expandButton);
      expect(Number.parseFloat(window.getComputedStyle(pill).opacity)).toBeGreaterThan(0.95);
      await userEvent.hover(page.getByTestId("intro-row"), { position: { x: 16, y: 12 } });
      await expect
        .poll(() => Number.parseFloat(window.getComputedStyle(pill).opacity))
        .toBeLessThan(0.05);
      expect(window.getComputedStyle(wrapper).pointerEvents).toBe("none");

      // Scroll so the top edge leaves the viewport while the bottom edge is visible.
      const scroller = document.querySelector<HTMLElement>("[data-chat-messages-list]")!;
      scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
      await settled();

      await userEvent.hover(frame, { position: { x: 120, y: 380 } });
      await expect.poll(() => wrapper.getAttribute("data-agent-page-controls")).toBe("bottom");
      await expect
        .poll(() => Number.parseFloat(window.getComputedStyle(pill).opacity))
        .toBeGreaterThan(0.95);
      const frameBottomRect = frame.element().getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const bottomPillRect = pill.getBoundingClientRect();
      expect(bottomPillRect.top).toBeGreaterThanOrEqual(frameBottomRect.bottom - 8);
      expect(bottomPillRect.bottom).toBeLessThanOrEqual(scrollerRect.bottom);

      // Wheel scrolling while hovered over the portaled pill scrolls the transcript.
      const beforeWheelScroll = scroller.scrollTop;
      wrapper.dispatchEvent(new WheelEvent("wheel", { deltaY: -80, bubbles: true }));
      expect(scroller.scrollTop).toBeLessThan(beforeWheelScroll);
    } finally {
      await page.viewport(DEFAULT_VIEWPORT.width, DEFAULT_VIEWPORT.height);
    }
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
