import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  trackGuidePlay,
  trackGuideDownload,
  trackInstallerDownload,
  trackLinkArrival,
} from "./analytics";
import { captureLinkSource, type LinkSourceStorage } from "./linkSource";

interface QueuedEvent {
  name: string;
  data?: Record<string, unknown>;
}

function createSessionStorage(): LinkSourceStorage {
  const store = new Map<string, string>();
  return {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
}

function queuedEvents(): QueuedEvent[] {
  const queue = (globalThis.window as Window & { vaq?: [string, unknown?][] }).vaq ?? [];
  return queue.filter(([kind]) => kind === "event").map(([, payload]) => payload as QueuedEvent);
}

describe("analytics", () => {
  beforeEach(() => {
    const storage = createSessionStorage();
    vi.stubGlobal("window", { vam: "production" });
    vi.stubGlobal("sessionStorage", storage);
    vi.stubGlobal("location", { href: "https://www.threadlines.dev/download" });
  });

  afterEach(() => {
    captureLinkSource(new URL("https://www.threadlines.dev/"), {
      referrer: "https://example.com/",
      navigationType: "navigate",
      storage: null,
    });
    vi.unstubAllGlobals();
  });

  it("keeps guide clicks separate from installer downloads", () => {
    const guide = "/guides/vibe-coding-video-games";
    trackGuidePlay(guide);
    trackGuideDownload(guide, "header");
    trackGuideDownload(guide, "end");
    trackGuideDownload(guide, "nav");
    trackGuideDownload(guide, "footer");
    expect(queuedEvents()).toEqual([
      { name: "Play guide demo", data: { guide } },
      ...["header", "end", "nav", "footer"].map((placement) => ({
        name: "Click guide download",
        data: { guide, placement },
      })),
    ]);
  });

  it("tracks link arrivals with 2 properties", () => {
    trackLinkArrival("readme", "/download");

    const events = queuedEvents();
    expect(events).toEqual([
      {
        name: "Arrived from link",
        data: { source: "readme", page: "/download" },
        options: undefined,
      },
    ]);
    expect(Object.keys(events[0]!.data!)).toHaveLength(2);
  });

  it("tracks only Download installer when no link source is remembered", () => {
    trackInstallerDownload("macArm", "primary");

    const events = queuedEvents();
    expect(events).toEqual([
      {
        name: "Download installer",
        data: { platform: "macArm", placement: "primary" },
        options: undefined,
      },
    ]);
    expect(Object.keys(events[0]!.data!)).toHaveLength(2);
  });

  it("emits Download from link alongside Download installer when a link source was captured earlier in the tab", () => {
    captureLinkSource(new URL("https://www.threadlines.dev/?ref=HN"), {
      referrer: "https://news.ycombinator.com/",
      navigationType: "navigate",
    });

    trackInstallerDownload("winX64", "list");

    const events = queuedEvents();
    expect(events).toEqual([
      {
        name: "Download installer",
        data: { platform: "winX64", placement: "list" },
        options: undefined,
      },
      {
        name: "Download from link",
        data: { source: "hn", platform: "winX64" },
        options: undefined,
      },
    ]);
    // Vercel Pro caps custom events at 2 properties.
    for (const event of events) {
      expect(Object.keys(event.data ?? {}).length).toBeLessThanOrEqual(2);
    }
  });
});
