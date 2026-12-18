import "../index.css";

import { THEME_FILE_FORMAT, type ThemeManifest } from "@threadlines/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import monoFontUrl from "@fontsource-variable/cascadia-mono/files/cascadia-mono-latin-wght-normal.woff2?url";

import { useAgentPageTheme } from "../components/chat/agentPageClient";
import { StickyGroupHeader } from "../components/ui/StickyGroupHeader";
import { resetTestPage } from "../lib/testPage.browser-harness";
import { resolveThemeTokens } from "@threadlines/shared/themeTokens";

import { measureBackdropZones } from "./backdropZones";
import { cssGlassTints, glassClarity, glassFloors, glassTextRatio, glassTintCss } from "./glass";
import { applyGlassTints } from "./themeApply";
import { embeddedFontFamily } from "./themeFonts";
import {
  THEME_PAINT_STORAGE_KEY,
  THEME_STORAGE_KEY,
  serializeThemeChoice,
  themeChoiceKey,
} from "./themeChoice";
import {
  adoptStoredThemeChoice,
  chooseTheme,
  endThemeTrial,
  startThemeTrial,
  syncBrowserChromeColor,
} from "./themeStore";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);

const darkTheme = (foreground: string, extra: Partial<ThemeManifest> = {}): ThemeManifest => ({
  format: THEME_FILE_FORMAT,
  name: "Winter night",
  base: "dark",
  colors: {
    background: "#0a1029",
    foreground,
    mutedForeground: "#a3aed2",
    accent: "#2fd6b0",
    accentForeground: "#03231c",
  },
  ...extra,
});

const lightTheme: ThemeManifest = {
  format: THEME_FILE_FORMAT,
  name: "Dunes",
  base: "light",
  colors: {
    background: "#fbf6ee",
    foreground: "#2a1f16",
    mutedForeground: "#6f5b48",
    accent: "#b8532a",
    accentForeground: "#fff7ef",
  },
};

const unsaved = (hash: string, name: string) => ({ kind: "unsaved" as const, hash, name });

const root = () => document.documentElement;
const token = (name: string) => getComputedStyle(root()).getPropertyValue(`--${name}`).trim();

/** What a built-in theme puts on the document: the tokens index.css declares and the classes. */
function builtinSnapshot() {
  return {
    dark: root().classList.contains("dark"),
    theme: root().getAttribute("data-theme"),
    glass: root().hasAttribute("data-glass"),
    style: document.getElementById("tl-theme"),
    background: token("background"),
    foreground: token("foreground"),
    surface: token("surface-solid"),
    sans: token("font-sans"),
  };
}

describe("theme store, applied", () => {
  afterEach(async () => {
    chooseTheme({ kind: "builtin", id: "light" });
    applyGlassTints(null);
    await resetTestPage();
  });

  it("puts a custom theme's tokens and base on the document, and a built-in back exactly as it was", async () => {
    chooseTheme({ kind: "builtin", id: "light" });
    const before = builtinSnapshot();
    expect(before).toMatchObject({ dark: false, theme: null, glass: false, style: null });

    const dark = startThemeTrial({
      choice: unsaved(HASH_A, "Winter night"),
      manifest: darkTheme("#e7ecff"),
    });
    // The first custom theme waits for the token code; later ones apply at once.
    await vi.waitFor(() => expect(root().getAttribute("data-theme-version")).toBe(HASH_A));
    expect(root().classList.contains("dark")).toBe(true);
    expect(token("background")).toBe("#0a1029");
    expect(token("foreground")).toBe("#e7ecff");
    expect(token("surface-solid")).toBe("#0a1029");

    const light = startThemeTrial({ choice: unsaved(HASH_B, "Dunes"), manifest: lightTheme });
    expect(root().classList.contains("dark")).toBe(false);
    expect(token("background")).toBe("#fbf6ee");

    endThemeTrial(light.id);
    endThemeTrial(dark.id);
    expect(builtinSnapshot()).toEqual(before);
  });

  it("names a system font list in the theme's CSS as a list, not one family", async () => {
    const dark = startThemeTrial({
      choice: unsaved(HASH_A, "Phosphor-like"),
      manifest: darkTheme("#e7ecff", {
        fonts: { ui: { family: 'ui-monospace, "SF Mono", Menlo, monospace', source: "system" } },
      }),
    });
    await vi.waitFor(() => expect(root().getAttribute("data-theme-version")).toBe(HASH_A));
    expect(token("font-sans").startsWith('ui-monospace, "SF Mono", "Menlo", monospace,')).toBe(
      true,
    );
    endThemeTrial(dark.id);
  });

  it("moves every surface's glass with the Glass slider: solid, the theme's own, then clear", () => {
    const glass = { frame: 0.3, list: 0.4, column: 0.6, composer: 0.5, blur: 18 };
    expect(glassFloors(glass, 0)).toEqual({ frame: 1, list: 1, column: 1, composer: 1, page: 1 });
    // The theme's own in the middle; a page's column follows the thread's.
    expect(glassFloors(glass, 50)).toEqual({
      frame: 0.3,
      list: 0.4,
      column: 0.6,
      // The message box is never clearer than the column it sits in.
      composer: 0.6,
      page: 0.6,
    });
    expect(glassFloors(glass, 75)).toMatchObject({ frame: 0.15, column: 0.3, page: 0.3 });
    expect(glassFloors(glass, 100)).toEqual({ frame: 0, list: 0, column: 0, composer: 0, page: 0 });
    // Text over the art keeps 4.5:1 up to the theme's own, easing to 3:1 by three quarters.
    expect([0, 50, 62.5, 75, 100].map((level) => glassTextRatio(glass, level))).toEqual([
      4.5, 4.5, 3.75, 3, 3,
    ]);
    // A theme that puts its art first keeps 3:1 throughout.
    expect(glassTextRatio({ ...glass, readability: "relaxed" }, 0)).toBe(3);
    // The last quarter fades the frost and the readability tint out: all gone at Clear.
    expect([0, 50, 75, 87.5, 100].map(glassClarity)).toEqual([0, 0, 0, 0.5, 1]);
  });

  it.each(["default", "observer"])(
    "shows a glass group's solid fill only while pinned (%s)",
    async (mode) => {
      // Chromium supports scroll-state. Exercise the other path there too.
      const supports =
        mode === "observer" ? vi.spyOn(CSS, "supports").mockReturnValue(false) : null;
      try {
        const screen = await render(
          <div data-testid="scroller" style={{ height: 120, overflow: "auto" }}>
            <div style={{ height: 40 }} />
            <div className="surface-group p-2.5">
              <StickyGroupHeader>Turn changes</StickyGroupHeader>
              <div style={{ height: 400 }} />
            </div>
          </div>,
        );
        const scroller = screen.getByTestId("scroller").element();
        const fill = scroller.querySelector("[data-sticky-group-fill]")!;
        const visibility = () => getComputedStyle(fill).visibility;
        expect(visibility()).toBe("visible");
        root().setAttribute("data-glass", "");
        expect(visibility()).toBe("hidden");

        // Both the observer and scroll-state queries update when a frame is drawn.
        const onceDrawn = { timeout: 10_000 };
        scroller.scrollTop = 200;
        await vi.waitFor(() => expect(visibility()).toBe("visible"), onceDrawn);
        scroller.scrollTop = 0;
        await vi.waitFor(() => expect(visibility()).toBe("hidden"), onceDrawn);
      } finally {
        supports?.mockRestore();
        root().removeAttribute("data-glass");
      }
    },
  );

  it("draws glass only for a theme with art: clear canvas layers, tinted surfaces, opaque sticky headers, no fades", async () => {
    const screen = await render(
      <div data-slot="sidebar-wrapper" className="bg-frame">
        <div data-slot="app-titlebar" data-testid="title" className="bg-frame" />
        <div data-slot="app-panel-shape" data-testid="panel" className="bg-background">
          <div data-slot="app-panel">
            <div data-chat-view="" data-testid="view" className="bg-background">
              <div data-chat-column="" data-testid="column">
                <div data-testid="sticky" className="surface-group-solid" />
                <div data-testid="fade" className="glass-fade" />
              </div>
            </div>
            <div data-empty-home="" data-testid="home" className="bg-background" />
          </div>
        </div>
      </div>,
    );
    // ThemeBackdropLayer marks a page the art shows on; the home screen is one.
    root().setAttribute("data-glass-page", "art");
    // How opaque a surface's fill is (color-mix() computes to color(srgb ... / a)).
    const alpha = (testId: string) => {
      const value = getComputedStyle(screen.getByTestId(testId).element()).backgroundColor;
      const slash = /\/\s*([\d.]+)\)$/.exec(value);
      if (slash) return Number(slash[1]);
      const rgba = /^rgba\(.*,\s*([\d.]+)\)$/.exec(value);
      return rgba ? Number(rgba[1]) : 1;
    };
    try {
      // A custom theme without art changes no surface.
      const plain = startThemeTrial({
        choice: unsaved(HASH_A, "Winter night"),
        manifest: darkTheme("#e7ecff"),
      });
      expect(root().hasAttribute("data-glass")).toBe(false);
      expect(alpha("panel")).toBe(1);
      endThemeTrial(plain.id);

      const glass = { frame: 0.7, list: 0.6, column: 0.5, composer: 0.8, blur: 16 };
      const withArt = darkTheme("#e7ecff", {
        glass,
        backdrop: { mode: "grid", script: "threadlines.backdrop({})", maxFps: 12 },
      });
      startThemeTrial({ choice: unsaved(HASH_B, "Aurora"), manifest: withArt });
      expect(root().hasAttribute("data-glass")).toBe(true);
      expect(alpha("panel")).toBe(0);
      expect(alpha("view")).toBe(0);
      // Before the art reports, text surfaces stay opaque.
      expect(alpha("title")).toBe(1);
      expect(getComputedStyle(screen.getByTestId("fade").element()).display).toBe("none");

      // The art runs: its frame tints the zones, so the surfaces turn clear.
      const floors = glassFloors(glass, 50);
      applyGlassTints(
        glassTintCss(
          cssGlassTints(
            floors,
            { kind: "running", fps: 12, msPerSecond: 3, energy: "light", throttled: false },
            false,
            0,
          ),
        ),
        true,
      );
      expect(root().hasAttribute("data-glass-framed")).toBe(true);
      expect(alpha("title")).toBe(0);
      expect(alpha("column")).toBe(0);
      expect(alpha("home")).toBe(0);

      // Motion: Still on a computer: the frame stands on one frame and tints it, so still clear.
      applyGlassTints(
        glassTintCss(
          cssGlassTints(
            floors,
            { kind: "still", reason: "motion", minimumTint: 0.65, framed: true },
            false,
            0,
          ),
        ),
        true,
      );
      expect(root().hasAttribute("data-glass-framed")).toBe(true);
      expect(alpha("column")).toBe(0);

      // The still image instead: each surface paints its floor, raised to the still's minimum.
      applyGlassTints(
        glassTintCss(
          cssGlassTints(floors, { kind: "still", reason: "motion", minimumTint: 0.65 }, false, 0),
        ),
        false,
      );
      expect(root().hasAttribute("data-glass-framed")).toBe(false);
      expect(alpha("title")).toBeCloseTo(0.7, 2);
      expect(alpha("column")).toBeCloseTo(0.65, 2);
      // The home screen's text keeps a tint over the still too.
      expect(alpha("home")).toBeCloseTo(0.65, 2);
      // Sticky headers hide what scrolls under them.
      expect(alpha("sticky")).toBe(1);

      // Glass at Clear: no floor and no readability raise, so the still shows as it is.
      applyGlassTints(
        glassTintCss(
          cssGlassTints(
            glassFloors(glass, 100),
            { kind: "still", reason: "motion", minimumTint: 0.65 },
            false,
            glassClarity(100),
          ),
        ),
      );
      expect(alpha("title")).toBe(0);
      expect(alpha("column")).toBe(0);
      expect(alpha("home")).toBe(0);
      expect(alpha("sticky")).toBe(1);
    } finally {
      root().removeAttribute("data-glass-page");
      await screen.unmount();
    }
  });

  it("loads a theme's fonts when its content arrives after its colors", async () => {
    // Another window keeps a theme this window has never held: its colors come
    // from the paint record at once, its content only once IndexedDB answers.
    const bytes = new Uint8Array(await (await fetch(monoFontUrl)).arrayBuffer());
    const data = btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
    const manifest = darkTheme("#e7ecff", {
      fonts: {
        mono: {
          family: "Cascadia Mono",
          source: "google",
          weight: 400,
          data,
          faces: [{ weight: 700, data }],
        },
      },
    });
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("threadlines-themes", 1);
      request.onupgradeneeded = () =>
        request.result.createObjectStore("contents", { keyPath: "hash" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction("contents", "readwrite");
      transaction.objectStore("contents").put({ hash: HASH_C, manifest, usedAt: Date.now() });
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
    database.close();
    const choice = unsaved(HASH_C, "Winter night");
    const tokens = resolveThemeTokens(manifest);
    localStorage.setItem(THEME_STORAGE_KEY, serializeThemeChoice(choice, "dark"));
    localStorage.setItem(
      THEME_PAINT_STORAGE_KEY,
      JSON.stringify({
        v: 1,
        key: themeChoiceKey(choice),
        hash: HASH_C,
        base: "dark",
        surface: tokens["surface-solid"],
        tokens,
        glass: false,
      }),
    );

    adoptStoredThemeChoice();
    const family = embeddedFontFamily(HASH_C, "mono", manifest.fonts!.mono);
    await expect
      .poll(() =>
        Array.from(document.fonts)
          .filter((face) => face.family === family && face.status === "loaded")
          .map((face) => face.weight)
          .toSorted(),
      )
      .toEqual(["400", "700"]);
    expect(token("font-mono").startsWith(`"${family}"`)).toBe(true);
  });

  it("hands agent pages new tokens on a same-base switch", async () => {
    function Probe() {
      return <output>{useAgentPageTheme().variables["--foreground"]}</output>;
    }
    const screen = await render(<Probe />);
    const pageForeground = screen.getByRole("status");
    try {
      startThemeTrial({ choice: unsaved(HASH_A, "Winter night"), manifest: darkTheme("#e7ecff") });
      await expect.element(pageForeground).toHaveTextContent("#e7ecff");
      // Another dark theme: the light-or-dark doesn't move, the page's colors must.
      const second = startThemeTrial({
        choice: unsaved(HASH_B, "Ink"),
        manifest: darkTheme("#ffd6e8"),
      });
      await expect.element(pageForeground).toHaveTextContent("#ffd6e8");
      endThemeTrial(second.id);
    } finally {
      await screen.unmount();
    }
  });

  it("skips chrome reads and writes between threads until the shell or theme changes", () => {
    chooseTheme({ kind: "builtin", id: "light" });
    const inset = document.createElement("main");
    inset.dataset.slot = "sidebar-inset";
    inset.style.backgroundColor = "rgb(12, 34, 56)";
    document.body.append(inset);
    const page = document.createElement("div");
    page.dataset.browserChromeSurface = "";
    page.style.backgroundColor = "rgb(65, 43, 21)";
    const syncRoute = () => syncBrowserChromeColor({ onlyIfChanged: true });
    const reads = vi.spyOn(window, "getComputedStyle");
    const writes = new MutationObserver(() => {});
    try {
      syncRoute();
      expect(root().style.backgroundColor).toBe(inset.style.backgroundColor);
      reads.mockClear();
      writes.observe(root(), { attributes: true, subtree: true });
      inset.replaceChildren(document.createElement("article"));
      syncRoute();
      expect(reads).not.toHaveBeenCalled();
      expect(writes.takeRecords()).toHaveLength(0);

      const rule = document.createElement("style");
      rule.textContent =
        "main[data-browser-chrome-surface] { background-color: rgb(20, 30, 40) !important }";
      inset.append(rule);
      inset.dataset.browserChromeSurface = "";
      syncRoute();
      expect(root().style.backgroundColor).toBe("rgb(20, 30, 40)");
      delete inset.dataset.browserChromeSurface;
      syncRoute();
      expect(root().style.backgroundColor).toBe(inset.style.backgroundColor);

      inset.append(page);
      syncRoute();
      expect(document.body.style.backgroundColor).toBe(page.style.backgroundColor);
      inset.remove();
      syncRoute();
      const light = root().style.backgroundColor;
      expect(light).not.toBe(page.style.backgroundColor);
      root().classList.add("dark");
      syncRoute();
      expect(root().style.backgroundColor).not.toBe(light);
    } finally {
      writes.disconnect();
      reads.mockRestore();
      inset.remove();
      root().classList.remove("dark");
      syncBrowserChromeColor();
    }
  });

  it("leaves matching custom fills and meta alone and clears the body for glass", async () => {
    const trial = startThemeTrial({
      choice: unsaved(HASH_A, "Winter night"),
      manifest: darkTheme("#e7ecff"),
    });
    const writes = new MutationObserver(() => {});
    try {
      await vi.waitFor(() => expect(root().getAttribute("data-theme-version")).toBe(HASH_A));
      syncBrowserChromeColor();
      writes.observe(root(), { attributes: true, subtree: true });
      syncBrowserChromeColor({ onlyIfChanged: true });
      syncBrowserChromeColor();
      expect(writes.takeRecords()).toHaveLength(0);
      expect(document.body.style.backgroundColor).toBe("rgb(10, 16, 41)");
      root().setAttribute("data-glass", "");
      syncBrowserChromeColor({ onlyIfChanged: true });
      expect(document.body.style.backgroundColor).toBe("");
      expect(root().style.backgroundColor).toBe("rgb(10, 16, 41)");
    } finally {
      writes.disconnect();
      root().removeAttribute("data-glass");
      endThemeTrial(trial.id);
    }
  });

  it("collapses static media theme-color tags into one active unconditional tag", () => {
    const previous = [...document.head.querySelectorAll('meta[name="theme-color"]')];
    for (const tag of previous) tag.remove();
    const lightTag = document.createElement("meta");
    lightTag.name = "theme-color";
    lightTag.media = "(prefers-color-scheme: light)";
    lightTag.content = "#ffffff";
    const darkTag = document.createElement("meta");
    darkTag.name = "theme-color";
    darkTag.media = "(prefers-color-scheme: dark)";
    darkTag.content = "#161616";
    document.head.prepend(lightTag, darkTag);

    const trial = startThemeTrial({
      choice: unsaved(HASH_A, "Winter night"),
      manifest: darkTheme("#e7ecff"),
    });
    try {
      syncBrowserChromeColor();

      const tags = [...document.head.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
      expect(tags).toHaveLength(1);
      expect(tags[0]?.hasAttribute("media")).toBe(false);
      expect(tags[0]?.content).toBe("#0a1029");

      // Switching built-in light -> dark with no sidebar surface in the DOM
      // reads the updated CSS token instead of the stale inline body fill.
      endThemeTrial(trial.id);
      chooseTheme({ kind: "builtin", id: "light" });
      syncBrowserChromeColor();
      const lightChrome = document.head.querySelector<HTMLMetaElement>(
        'meta[name="theme-color"]',
      )?.content;
      chooseTheme({ kind: "builtin", id: "dark" });
      syncBrowserChromeColor();
      const darkChrome = document.head.querySelector<HTMLMetaElement>(
        'meta[name="theme-color"]',
      )?.content;
      expect(lightChrome).toBeTruthy();
      expect(darkChrome).toBeTruthy();
      expect(darkChrome).not.toBe(lightChrome);
    } finally {
      endThemeTrial(trial.id);
      chooseTheme({ kind: "builtin", id: "system" });
      for (const tag of document.head.querySelectorAll('meta[name="theme-color"]')) tag.remove();
      for (const tag of previous) document.head.append(tag);
    }
  });
});

describe("backdrop zones", () => {
  afterEach(async () => {
    await resetTestPage();
  });

  it("lets the art show on the home screen, frosting each block of its text", async () => {
    const screen = await render(
      <div style={{ position: "fixed", inset: 0 }}>
        <div data-slot="app-panel" style={{ position: "absolute", inset: 0 }}>
          <div
            data-empty-home=""
            style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center" }}
          >
            <div style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
              {/* Mid fade-in: invisible and 7 px below where it settles. */}
              <h2 style={{ margin: 0, opacity: 0, transform: "translateY(7px)" }}>
                Start your first thread
              </h2>
              <p style={{ margin: "8px 0 28px" }}>Start a general chat, or add a project.</p>
              <button type="button">New general chat</button>
              <p style={{ marginTop: 120 }}>Star on GitHub</p>
            </div>
          </div>
        </div>
      </div>,
    );
    try {
      const { zones, artShown } = measureBackdropZones(
        document,
        { width: window.innerWidth, height: window.innerHeight },
        resolveThemeTokens(darkTheme("#e7ecff")),
        glassFloors({ frame: 0.7, list: 0.6, column: 0.5, composer: 0.8, blur: 16 }, 50),
      );
      expect(artShown).toBe(true);
      const contains = (id: string, text: string, shift = 0) => {
        const zone = zones.find((candidate) => candidate.id === id);
        const element = [...document.querySelectorAll("h2, p, button")].find(
          (candidate) => candidate.textContent === text,
        )!;
        // The patch hugs the text itself, not the element's padding.
        const range = document.createRange();
        range.selectNodeContents(element);
        const box = range.getBoundingClientRect();
        const core = zone!.core;
        return (
          core.x <= box.left + 1 &&
          core.y <= box.top + shift + 1 &&
          core.x + core.w >= box.right - 1 &&
          core.y + core.h >= box.bottom + shift - 1
        );
      };
      // The heading, its line and the button share a patch; the links far below get their own.
      expect(zones.map((zone) => zone.id)).toEqual(["home-0", "home-1"]);
      // The fading heading counts, where it is now and where it settles.
      expect(contains("home-0", "Start your first thread")).toBe(true);
      expect(contains("home-0", "Start your first thread", -7)).toBe(true);
      expect(contains("home-0", "New general chat")).toBe(true);
      expect(contains("home-1", "Star on GitHub")).toBe(true);
    } finally {
      await screen.unmount();
    }
  });

  it("lets the art show on a phone's new-thread screen: a patch for each block of text, the composer hard, no column", async () => {
    const at = (left: number, top: number, width: number, height: number) =>
      ({ position: "absolute", left, top, width, height }) as const;
    const screen = await render(
      <div style={{ position: "fixed", inset: 0 }}>
        <div data-slot="app-panel" style={{ position: "absolute", inset: 0 }}>
          <div data-chat-view="" style={{ position: "absolute", inset: 0 }}>
            <div data-chat-column="" style={{ position: "absolute", inset: 0 }}>
              <div data-draft-stacked="" style={at(0, 40, 360, 300)}>
                {/* A short line close above a long one: each gets a patch of its own width. */}
                <p style={{ ...at(140, 4, 120, 16), margin: 0, fontSize: 12 }}>Nothing running</p>
                {/* Mid fade-in, like the home screen's heading. */}
                <h2 style={{ ...at(60, 40, 240, 28), margin: 0, opacity: 0 }}>What's next?</h2>
                <p style={{ ...at(20, 200, 200, 20), margin: 0 }}>Active and recent</p>
              </div>
              {/* Something else the column holds: it must not sit on raw art either. */}
              <p style={{ ...at(20, 380, 200, 20), margin: 0 }}>A notice</p>
              <div style={at(0, 500, 360, 160)}>
                <form data-chat-composer-form="" style={at(10, 0, 340, 120)}>
                  {/* In the form but on no glass surface of its own (the goal editor):
                      its label, and a field whose text is no text node. */}
                  <p style={{ ...at(10, 0, 40, 20), margin: 0 }}>Goal</p>
                  <input
                    aria-label="Objective"
                    placeholder="What should it reach?"
                    style={{ ...at(60, 0, 260, 20), boxSizing: "border-box" }}
                  />
                  <div
                    data-glass-surface="composer"
                    style={{ ...at(0, 30, 340, 90), borderRadius: 16 }}
                  >
                    Ask anything
                  </div>
                </form>
                <p style={{ ...at(20, 134, 200, 20), margin: 0 }}>Current checkout</p>
              </div>
            </div>
          </div>
        </div>
      </div>,
    );
    try {
      const { zones, artShown } = measureBackdropZones(
        document,
        { width: window.innerWidth, height: window.innerHeight },
        resolveThemeTokens(darkTheme("#e7ecff")),
        glassFloors({ frame: 0.7, list: 0.6, column: 0.5, composer: 0.8, blur: 16 }, 50),
      );
      expect(artShown).toBe(true);
      // One soft patch a line of text (the composer's own words are its hard patch's), no reading column.
      expect(zones.map((zone) => `${zone.id}:${zone.edge}`)).toEqual([
        "draft-0:soft",
        "draft-1:soft",
        "draft-2:soft",
        "draft-3:soft",
        "draft-4:soft",
        "draft-5:soft",
        "composer:hard",
      ]);
      const covers = (id: string, text: string) => {
        const { core } = zones.find((zone) => zone.id === id)!;
        const element = [...document.querySelectorAll("h2, p")].find(
          (candidate) => candidate.textContent === text,
        )!;
        const range = document.createRange();
        range.selectNodeContents(element);
        const box = range.getBoundingClientRect();
        return (
          core.x <= box.left + 1 &&
          core.y <= box.top + 1 &&
          core.x + core.w >= box.right - 1 &&
          core.y + core.h >= box.bottom - 1
        );
      };
      expect(covers("draft-0", "Nothing running")).toBe(true);
      expect(covers("draft-1", "What's next?")).toBe(true);
      expect(covers("draft-2", "Active and recent")).toBe(true);
      expect(covers("draft-3", "A notice")).toBe(true);
      expect(covers("draft-4", "Goal")).toBe(true);
      expect(covers("draft-5", "Current checkout")).toBe(true);
      // The field beside the label is inside the label's patch, though it holds no text node.
      const field = document.querySelector("input")!.getBoundingClientRect();
      const goal = zones.find((zone) => zone.id === "draft-4")!.core;
      expect(goal.x <= field.left + 1 && goal.x + goal.w >= field.right - 1).toBe(true);
      // The short line's patch is its own width: the art shows beside it.
      const patch = (id: string) => zones.find((zone) => zone.id === id)!.rect;
      expect(patch("draft-0").w).toBeLessThan(patch("draft-1").w);
      // The room between the text and the composer is left to the art.
      const clear = { x: 300, y: 450 };
      expect(
        zones.some(
          ({ rect }) =>
            clear.x >= rect.x &&
            clear.x <= rect.x + rect.w &&
            clear.y >= rect.y &&
            clear.y <= rect.y + rect.h,
        ),
      ).toBe(false);
    } finally {
      await screen.unmount();
    }
  });

  it("frosts that screen's column whole when its text would need more patches than the frame has zones", async () => {
    const screen = await render(
      <div style={{ position: "fixed", inset: 0 }}>
        <div data-slot="app-panel" style={{ position: "absolute", inset: 0 }}>
          <div data-chat-view="" style={{ position: "absolute", inset: 0 }}>
            <div data-chat-column="" style={{ position: "absolute", inset: 0 }}>
              <div data-draft-stacked="">
                {/* Twenty lines, each too far from the next to share a patch. */}
                {Array.from({ length: 20 }, (_, index) => (
                  <p
                    key={index}
                    style={{ position: "absolute", left: 20, top: index * 80, margin: 0 }}
                  >
                    Line {index}
                  </p>
                ))}
              </div>
              <form data-chat-composer-form="" />
            </div>
          </div>
        </div>
      </div>,
    );
    try {
      const { zones } = measureBackdropZones(
        document,
        { width: 400, height: 2000 },
        resolveThemeTokens(darkTheme("#e7ecff")),
        glassFloors({ frame: 0.7, list: 0.6, column: 0.5, composer: 0.8, blur: 16 }, 50),
      );
      expect(zones.map((zone) => zone.id)).toEqual(["column"]);
    } finally {
      await screen.unmount();
    }
  });

  it("frosts a settings page's column the full height of the page, the art around it", async () => {
    const at = (left: number, top: number, width: number, height: number) =>
      ({ position: "absolute", left, top, width, height }) as const;
    const screen = await render(
      <div style={{ position: "fixed", inset: 0 }}>
        <div data-slot="app-panel" style={{ ...at(48, 38, 952, 600), overflow: "hidden" }}>
          <div data-slot="sidebar-inset" style={at(250, 0, 702, 600)}>
            {/* The header narrow windows and phones show. */}
            <header data-glass-page-header="" style={at(0, 0, 702, 40)}>
              Settings
            </header>
            <div data-glass-page-content="" style={{ ...at(0, 40, 702, 560), overflow: "auto" }}>
              <div data-glass-page-column="" style={at(111, 32, 480, 1200)}>
                <h1>General</h1>
              </div>
            </div>
          </div>
        </div>
      </div>,
    );
    try {
      const tokens = resolveThemeTokens(darkTheme("#e7ecff"));
      // Glass at Solid: a page follows the slider like a thread does.
      const floors = glassFloors(
        { frame: 0.7, list: 0.6, column: 0.5, composer: 0.8, blur: 16 },
        0,
      );
      const { zones, artShown } = measureBackdropZones(
        document,
        { width: window.innerWidth, height: window.innerHeight },
        tokens,
        floors,
      );
      expect(artShown).toBe(true);
      expect(zones.find((zone) => zone.id === "page")).toMatchObject({
        edge: "soft",
        // The column, the full visible height of the page...
        core: { x: 409, y: 78, w: 480, h: 560 },
        // ...frosted a margin wider on each side.
        rect: { x: 361, y: 78, w: 576, h: 560 },
        tint: 1,
        tintColor: "#0a1029",
      });
      expect(zones.find((zone) => zone.id === "page-header")).toMatchObject({
        edge: "hard",
        rect: { x: 297, y: 37, w: 704, h: 42 },
        tint: 1,
      });
    } finally {
      await screen.unmount();
    }
  });

  it("frosts a page that marks nothing whole beside the thread list, so the art never shows raw behind it", async () => {
    const at = (left: number, top: number, width: number, height: number) =>
      ({ position: "absolute", left, top, width, height }) as const;
    const screen = await render(
      <div style={{ position: "fixed", inset: 0 }}>
        <div data-slot="app-panel" style={{ ...at(48, 38, 952, 600), overflow: "hidden" }}>
          <div data-slot="sidebar">
            <div data-slot="sidebar-container">
              <div data-slot="sidebar-inner" style={at(0, 0, 250, 600)} />
            </div>
          </div>
          <div style={at(250, 0, 702, 600)}>Usage</div>
        </div>
      </div>,
    );
    try {
      const { zones, artShown } = measureBackdropZones(
        document,
        { width: window.innerWidth, height: window.innerHeight },
        resolveThemeTokens(darkTheme("#e7ecff")),
        glassFloors({ frame: 0.7, list: 0.6, column: 0.5, composer: 0.8, blur: 16 }, 50),
      );
      expect(artShown).toBe(true);
      expect(zones.find((zone) => zone.id === "page")).toMatchObject({
        edge: "soft",
        core: { x: 298, y: 38, w: 702, h: 600 },
        rect: { x: 298, y: 38, w: 702, h: 600 },
      });
    } finally {
      await screen.unmount();
    }
  });

  it("frosts the frame, list and composer hard (the composer rounded like its outline), and the reading column soft around the messages", async () => {
    const at = (left: number, top: number, width: number, height: number) =>
      ({ position: "absolute", left, top, width, height }) as const;
    const screen = await render(
      <div style={{ position: "fixed", inset: 0 }}>
        <div data-slot="app-titlebar" style={at(0, 0, 1000, 38)} />
        <nav data-slot="navigation-rail" style={at(0, 38, 48, 600)} />
        <div data-slot="app-panel" style={{ ...at(48, 38, 952, 600), overflow: "hidden" }}>
          <div data-slot="sidebar">
            <div data-slot="sidebar-container">
              <div data-slot="sidebar-inner" style={at(0, 0, 250, 600)} />
            </div>
          </div>
          <div data-chat-view="" style={at(250, 0, 702, 600)}>
            <div data-chat-column="" style={{ position: "absolute", inset: 0 }}>
              <div data-timeline-root="" style={at(151, 0, 400, 500)} />
              <form data-chat-composer-form="" style={at(151, 400, 400, 190)}>
                {/* The theme picker above the composer: a glass panel of its own. */}
                <div
                  data-glass-surface="theme-picker"
                  style={{ ...at(0, 0, 400, 100), borderRadius: 12 }}
                />
                <div
                  data-glass-surface="composer"
                  style={{ ...at(0, 130, 400, 60), borderRadius: "13px 13px 13px 0" }}
                />
              </form>
            </div>
          </div>
        </div>
      </div>,
    );
    try {
      const tokens = resolveThemeTokens(darkTheme("#e7ecff"));
      const floors = glassFloors(
        { frame: 0.7, list: 0.6, column: 0.5, composer: 0.8, blur: 16 },
        50,
      );
      const { zones, artShown } = measureBackdropZones(
        document,
        { width: window.innerWidth, height: window.innerHeight },
        tokens,
        floors,
      );
      expect(artShown).toBe(true);
      const byId = Object.fromEntries(zones.map((zone) => [zone.id, zone]));
      // Hard zones reach one px past their boxes, so the borders between them frost too.
      expect(byId.title).toMatchObject({
        edge: "hard",
        rect: { x: -1, y: -1, w: 1002, h: 40 },
        tint: 0.7,
      });
      expect(byId["rail-0"]).toMatchObject({ rect: { x: -1, y: 37, w: 50, h: 602 } });
      expect(byId.list).toMatchObject({ rect: { x: 47, y: 37, w: 252, h: 602 }, tint: 0.6 });
      expect(byId.column).toMatchObject({
        edge: "soft",
        // The messages and the composer, the full height of the column...
        core: { x: 449, y: 38, w: 400, h: 600 },
        // ...frosted a margin wider on each side.
        rect: { x: 401, y: 38, w: 496, h: 600 },
        tint: 0.5,
        tintColor: "#0a1029",
      });
      // The composer's outline, not the whole form; its rounded corners grow a px with it.
      expect(byId.composer).toMatchObject({
        edge: "hard",
        rect: { x: 448, y: 567, w: 402, h: 62 },
        radii: [14, 14, 14, 0],
        tint: 0.8,
      });
      expect(byId["theme-picker"]).toMatchObject({
        edge: "hard",
        rect: { x: 448, y: 437, w: 402, h: 102 },
        radii: [13, 13, 13, 13],
        tint: 0.8,
      });
    } finally {
      await screen.unmount();
    }
  });
});
