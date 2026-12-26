// Tool step pictures the server keeps as files: how the chat loads them, and
// what it shows while it does.
import "../../index.css";

import {
  type EnvironmentApi,
  EnvironmentId,
  EventId,
  type OrchestrationThreadActivity,
  TurnId,
} from "@threadlines/contracts";
import type { LegendListRef } from "@legendapp/list/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { delay, http, HttpResponse } from "msw";
import { setupWorker } from "msw/browser";
import { createRef } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { writePrimaryEnvironmentDescriptor } from "../../environments/primary/context";
import { useSavedEnvironmentRegistryStore } from "../../environments/runtime";
import { updateSettings } from "../../hooks/useSettings";
import { resetTestPage } from "../../lib/testPage.browser-harness";
import { deriveWorkLogEntries, type TimelineEntry } from "../../session-logic";
import { ExpandedImageViewerHost } from "./ExpandedImageViewerHost";
import { openExpandedImagePreview } from "./ExpandedImagePreview";
import { MessagesTimeline } from "./MessagesTimeline";

const HERE = EnvironmentId.make("environment-local");
const LINKED = EnvironmentId.make("environment-linked");
const TURN_ID = TurnId.make("turn-1");
const AT = "2026-04-13T12:00:00.000Z";

const pictureId = (digit: number) =>
  `pic-thread-1-${String(digit).repeat(8)}-1111-4111-8111-111111111111`;
const WIDE = pictureId(1);
const TALL = pictureId(2);
const GONE = pictureId(3);
const SIZES: Record<string, readonly [number, number]> = { [WIDE]: [800, 300], [TALL]: [300, 900] };

const svg = ([width, height]: readonly [number, number]) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="teal"/></svg>`;

/** The answers wait for this, so a test can look at a picture still loading. */
let gate: Promise<void> = Promise.resolve();
function holdAnswers(): () => void {
  let release = () => {};
  gate = new Promise((resolve) => {
    release = resolve;
  });
  return release;
}
const httpReads: string[] = [];
const rpcReads: string[] = [];

const worker = setupWorker(
  http.get("*/attachments/:id", async ({ params }) => {
    const id = String(params.id);
    httpReads.push(id);
    await gate;
    await delay(0);
    const size = SIZES[id];
    return size
      ? HttpResponse.text(svg(size), { headers: { "Content-Type": "image/svg+xml" } })
      : new HttpResponse(null, { status: 404 });
  }),
);

const stored = (id: string, [width, height] = SIZES[id] ?? [800, 300]) => ({
  type: "stored" as const,
  id,
  media_type: "image/png",
  size: 40_000,
  width,
  height,
});

/** A screenshot tool's step that returned `pictures`. */
function step(
  pictures: ReadonlyArray<ReturnType<typeof stored>>,
  kind: "tool.updated" | "tool.completed" = "tool.completed",
): OrchestrationThreadActivity {
  return {
    id: EventId.make(`shot-${kind}`),
    createdAt: AT,
    kind,
    summary: "Tool call",
    tone: "tool",
    turnId: TURN_ID,
    payload: {
      itemType: "dynamic_tool_call",
      title: "browser_screenshot",
      toolCallId: "shot",
      // A step still running draws on the working row, without its pictures.
      status: "completed",
      data: {
        toolName: "browser_screenshot",
        result: { content: pictures.map((source) => ({ type: "image", source })) },
        item: { id: "shot" },
      },
    },
  };
}

function chat(activities: ReadonlyArray<OrchestrationThreadActivity>, environmentId = HERE) {
  const timelineEntries: TimelineEntry[] = deriveWorkLogEntries(activities).map((entry) => ({
    id: entry.id,
    kind: "work",
    createdAt: entry.createdAt,
    entry,
  }));
  return (
    <QueryClientProvider client={queryClient}>
      <div style={{ height: 700, width: 600 }}>
        <MessagesTimeline
          isWorking={false}
          activeTurnInProgress={false}
          activeTurnId={null}
          activeTurnStartedAt={null}
          listRef={createRef<LegendListRef | null>()}
          turnDiffSummaryByAssistantMessageId={new Map()}
          routeThreadKey={`${environmentId}:thread-1`}
          onOpenTurnDiff={() => {}}
          revertTurnCountByUserMessageId={new Map()}
          onRevertUserMessage={() => {}}
          isRevertingCheckpoint={false}
          onImageExpand={openExpandedImagePreview}
          onPreviewFile={() => {}}
          activeThreadEnvironmentId={environmentId}
          markdownCwd={undefined}
          resolvedTheme="dark"
          timestampFormat="24-hour"
          workspaceRoot={undefined}
          onIsAtEndChange={() => {}}
          timelineEntries={timelineEntries}
        />
      </div>
      <ExpandedImageViewerHost />
    </QueryClientProvider>
  );
}

let queryClient = new QueryClient();

const tiles = () => [
  ...document.querySelectorAll<HTMLImageElement>('button[aria-label^="Preview "] img'),
];
const loadedTiles = () => tiles().filter((image) => image.complete && image.naturalWidth > 0);

beforeAll(async () => {
  await worker.start({
    onUnhandledFrame: "bypass",
    quiet: true,
    serviceWorker: { url: "/mockServiceWorker.js" },
  });
  await vi.waitFor(() =>
    expect(
      getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
    ).not.toBe(""),
  );
  writePrimaryEnvironmentDescriptor({
    environmentId: HERE,
    label: "This Mac",
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.8.0",
    capabilities: { repositoryIdentity: true },
  });
  useSavedEnvironmentRegistryStore.setState({
    byId: {
      [LINKED]: {
        environmentId: LINKED,
        label: "Mac mini",
        wsBaseUrl: "ws://mac-mini.local",
        httpBaseUrl: "http://mac-mini.local",
        createdAt: AT,
        lastConnectedAt: null,
      },
    },
  });
  __setEnvironmentApiOverrideForTests(LINKED, {
    attachments: {
      read: async ({ attachmentId }: { readonly attachmentId: string }) => {
        rpcReads.push(attachmentId);
        await gate;
        const size = SIZES[attachmentId];
        if (!size) throw new Error("No such attachment.");
        const picture = svg(size);
        return {
          attachmentId,
          mimeType: "image/svg+xml",
          base64: btoa(picture),
          sizeBytes: picture.length,
        };
      },
    },
  } as unknown as EnvironmentApi);
});

afterEach(async () => {
  await resetTestPage();
  gate = Promise.resolve();
  httpReads.length = 0;
  rpcReads.length = 0;
  queryClient = new QueryClient();
});

afterAll(() => {
  __resetEnvironmentApiOverridesForTests();
  useSavedEnvironmentRegistryStore.setState({ byId: {} });
  writePrimaryEnvironmentDescriptor(null);
  worker.stop();
});

describe("stored pictures in the chat", () => {
  /** Out of the Feed, whose tiles are all one height and never name a picture. */
  const showFullSize = () => updateSettings({ foldProgressNotes: false });
  afterEach(() => updateSettings({ foldProgressNotes: true }));

  it.each([
    { from: "over HTTP on this computer", environmentId: HERE, own: httpReads, other: rpcReads },
    { from: "over RPC from a linked one", environmentId: LINKED, own: rpcReads, other: httpReads },
  ])("loads $from, in a tile that keeps its height", async ({ environmentId, own, other }) => {
    showFullSize();
    // One the row's height cap leaves alone, and one it cuts.
    for (const id of [WIDE, TALL]) {
      own.length = 0;
      const release = holdAnswers();
      const screen = await render(chat([step([stored(id)])], environmentId));
      const tile = () => document.querySelector(".max-w-\\[420px\\] > div");
      await vi.waitFor(() => expect(own).toEqual([id]));
      expect(loadedTiles()).toHaveLength(0);
      const held = tile()!.getBoundingClientRect().height;
      expect(held).toBeGreaterThan(100);

      release();
      await vi.waitFor(() => expect(loadedTiles()).toHaveLength(1));
      expect(tile()!.getBoundingClientRect().height).toBeCloseTo(held, 0);
      expect(other).toEqual([]);
      await screen.unmount();
    }
  });

  it.each([
    { where: "this computer", environmentId: HERE },
    { where: "a linked one", environmentId: LINKED },
  ])("shows the name of a picture whose file is gone from $where", async ({ environmentId }) => {
    showFullSize();
    await render(chat([step([stored(GONE)])], environmentId));
    await vi.waitFor(
      () => {
        const name = page.getByText("shot.png", { exact: true }).element();
        expect(name.getBoundingClientRect().height).toBe(72);
      },
      { timeout: 5_000 },
    );
    expect(tiles()).toHaveLength(0);
  });

  it("puts a finished step's picture in place of the unfinished one's", async () => {
    const updated = step([stored(GONE)], "tool.updated");
    const screen = await render(chat([updated]));
    await vi.waitFor(() => expect(httpReads).toEqual([GONE]));

    await screen.rerender(chat([updated, step([stored(WIDE)])]));
    await vi.waitFor(() => expect(loadedTiles()).toHaveLength(1), { timeout: 5_000 });
    expect(tiles().map((image) => new URL(image.src).pathname)).toEqual([`/attachments/${WIDE}`]);
    // The unfinished one is not left beside it, by picture or by name.
    await expect.element(page.getByText("shot.png", { exact: true })).not.toBeInTheDocument();
  });

  it.each([
    { where: "this computer", environmentId: HERE },
    { where: "a linked one", environmentId: LINKED },
  ])("steps through all of a step's pictures from $where", async ({ environmentId }) => {
    await render(chat([step([stored(WIDE), stored(TALL), stored(GONE)])], environmentId));
    await vi.waitFor(() => expect(loadedTiles()).toHaveLength(2), { timeout: 5_000 });
    await userEvent.click(tiles()[0]!);

    const viewer = page.getByRole("dialog", { name: "Expanded image preview" });
    const shownWidth = () => viewer.element().querySelector("img")?.naturalWidth;
    await expect.element(viewer).toMatchTextContent("(1/3)");
    await vi.waitFor(() => expect(shownWidth()).toBe(800));

    await userEvent.keyboard("{ArrowRight}");
    await expect.element(viewer).toMatchTextContent("(2/3)");
    await vi.waitFor(() => expect(shownWidth()).toBe(300));

    await userEvent.keyboard("{ArrowRight}");
    await expect.element(viewer).toMatchTextContent("Couldn't load this picture.");
    await userEvent.keyboard("{Escape}");
  });
});
