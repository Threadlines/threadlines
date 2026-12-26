import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  captureLinkSource,
  LINK_SOURCE_STORAGE_KEY,
  type LinkSourceStorage,
  linkSource,
  readLinkSource,
  withoutLinkSource,
} from "./linkSource";

function memoryStorage(initial?: Record<string, string>): LinkSourceStorage {
  const map = new Map(Object.entries(initial ?? {}));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

describe("linkSource", () => {
  afterEach(() => {
    captureLinkSource(new URL("https://www.threadlines.dev/"), {
      referrer: "https://example.com/",
      navigationType: "navigate",
      storage: null,
    });
  });

  it("reads our ref tag first, then a utm_source tag", () => {
    expect(linkSource(new URL("https://www.threadlines.dev/download?ref=X"))).toBe("x");
    expect(linkSource(new URL("https://www.threadlines.dev/?utm_source=newsletter"))).toBe(
      "newsletter",
    );
    expect(linkSource(new URL("https://www.threadlines.dev/?ref=readme&utm_source=x"))).toBe(
      "readme",
    );
    expect(linkSource(new URL("https://www.threadlines.dev/?ref=%20"))).toBeNull();
  });

  it("drops source tags and keeps everything else", () => {
    const url = new URL(
      "https://www.threadlines.dev/compare?ref=x&utm_source=a&utm_medium=b&tab=2#faq",
    );
    expect(withoutLinkSource(url).href).toBe("https://www.threadlines.dev/compare?tab=2#faq");
  });

  it("remembers a link source across internal navigation and overwrites on a new tag", () => {
    const storage = memoryStorage();
    expect(
      captureLinkSource(new URL("https://www.threadlines.dev/?ref=HN"), {
        referrer: "https://news.ycombinator.com/",
        navigationType: "navigate",
        storage,
      }),
    ).toBe("hn");
    expect(storage.getItem(LINK_SOURCE_STORAGE_KEY)).toBe("hn");

    // Moving to /download keeps the remembered source without reporting a second arrival.
    expect(
      captureLinkSource(new URL("https://www.threadlines.dev/download"), {
        referrer: "https://www.threadlines.dev/",
        navigationType: "navigate",
        storage,
      }),
    ).toBeNull();
    expect(readLinkSource({ url: new URL("https://www.threadlines.dev/download"), storage })).toBe(
      "hn",
    );

    // A later tagged arrival in the same tab replaces the older source.
    expect(
      captureLinkSource(new URL("https://www.threadlines.dev/compare/jules?ref=reddit"), {
        referrer: "https://www.reddit.com/",
        navigationType: "navigate",
        storage,
      }),
    ).toBe("reddit");
    expect(readLinkSource({ url: new URL("https://www.threadlines.dev/download"), storage })).toBe(
      "reddit",
    );
  });

  it("clears a stale source on a fresh untagged visit (external or empty referrer), but keeps it on reload", () => {
    const storage = memoryStorage({ [LINK_SOURCE_STORAGE_KEY]: "hn" });

    // Reloading after history.replaceState preserves the external referrer; keep the source.
    captureLinkSource(new URL("https://www.threadlines.dev/"), {
      referrer: "https://news.ycombinator.com/",
      navigationType: "reload",
      storage,
    });
    expect(readLinkSource({ url: new URL("https://www.threadlines.dev/"), storage })).toBe("hn");

    // Back/forward navigation also keeps the source.
    captureLinkSource(new URL("https://www.threadlines.dev/"), {
      referrer: "https://news.ycombinator.com/",
      navigationType: "back_forward",
      storage,
    });
    expect(readLinkSource({ url: new URL("https://www.threadlines.dev/"), storage })).toBe("hn");

    // A fresh untagged arrival via bookmark or rel="noreferrer" (empty referrer) clears the stale source.
    captureLinkSource(new URL("https://www.threadlines.dev/download"), {
      referrer: "",
      navigationType: "navigate",
      storage,
    });
    expect(
      readLinkSource({ url: new URL("https://www.threadlines.dev/download"), storage }),
    ).toBeNull();

    // A fresh untagged arrival from another site also clears the stale source.
    storage.setItem(LINK_SOURCE_STORAGE_KEY, "hn");
    captureLinkSource(new URL("https://www.threadlines.dev/download"), {
      referrer: "https://www.google.com/",
      navigationType: "navigate",
      storage,
    });
    expect(
      readLinkSource({ url: new URL("https://www.threadlines.dev/download"), storage }),
    ).toBeNull();
  });

  it("prefers a live URL tag and uses newer in-memory fallback when a storage write throws", () => {
    const storage = memoryStorage({ [LINK_SOURCE_STORAGE_KEY]: "old" });
    expect(
      readLinkSource({
        url: new URL("https://www.threadlines.dev/download?ref=readme"),
        storage,
      }),
    ).toBe("readme");

    const quotaStorage: LinkSourceStorage = {
      getItem: () => "old",
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(
      captureLinkSource(new URL("https://www.threadlines.dev/download?ref=x-post"), {
        storage: quotaStorage,
      }),
    ).toBe("x-post");
    expect(
      readLinkSource({
        url: new URL("https://www.threadlines.dev/download"),
        storage: quotaStorage,
      }),
    ).toBe("x-post");
  });

  it("normalizes and caps stored source values", () => {
    const oversized = `  ${"A".repeat(80)}  `;
    const storage = memoryStorage({ [LINK_SOURCE_STORAGE_KEY]: oversized });
    expect(readLinkSource({ url: null, storage })).toBe("a".repeat(64));
  });
});
