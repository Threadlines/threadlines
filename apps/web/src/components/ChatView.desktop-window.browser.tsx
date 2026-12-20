import { MessageId } from "@threadlines/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
// Types `cdp()` as Playwright's session.
import type {} from "vite-plus/test/browser-playwright";

import {
  createSnapshotForTargetUser,
  createSnapshotWithSecondaryProject,
  createUserMessage,
  DEFAULT_VIEWPORT,
  LOCAL_ENVIRONMENT_ID,
  mountChatView,
  registerChatViewSuiteHooks,
  setPrimarySessionRole,
  THREAD_REF,
  waitForComposerText,
  waitForElement,
  waitForServerConfigToApply,
} from "./ChatView.browser-harness";
import {
  selectActiveTab,
  selectThreadBrowserState,
  useBrowserPanelStore,
} from "../browserPanelStore";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { useComposerDraftStore } from "../composerDraftStore";
import { ensureLocalApi } from "../localApi";
import { applyGlassTints } from "../theme/themeApply";

// The desktop app: `isElectron` is read when modules load, so this whole file
// runs as the app's own window would (the other ChatView suites are a browser).
vi.mock("../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../env")>()),
  isElectron: true,
}));

vi.mock("../lib/gitStatusState", () => ({
  // Read synchronously by the draft seeder to skip a checkout already known
  // to be missing; these suites never exercise a deleted checkout.
  getGitStatusSnapshot: () => ({ data: null, error: null, cause: null, isPending: false }),
  GIT_STATUS_STALE_MESSAGE: "Source control status isn't updating.",
  useGitStatus: () => ({ data: null, error: null, cause: null, isPending: false }),
  useGitStatuses: () => new Map(),
  rebuildGitStatusSubscription: () => undefined,
  refreshGitStatus: () => Promise.resolve(null),
  refreshLocalGitStatus: () => Promise.resolve(null),
  resetGitStatusStateForTests: () => undefined,
}));

describe("ChatView (full app): the desktop app's window", () => {
  registerChatViewSuiteHooks();

  it("keeps the desktop layout in a window narrower than a phone's breakpoint", async () => {
    const root = document.documentElement;
    // What main.tsx sets in the desktop app, and the Windows window controls'
    // reserve that env(titlebar-area-*) reports.
    root.classList.add("electron", "wco");
    root.style.setProperty("--workspace-controls-right", "150px");
    const mounted = await mountChatView({
      // The window's minimum width (MIN_MAIN_WINDOW_WIDTH in DesktopWindow.ts).
      viewport: { ...DEFAULT_VIEWPORT, name: "desktop-minimum", width: 480 },
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-desktop-minimum" as MessageId,
        targetText: "desktop minimum",
      }),
    });

    try {
      // The title row and the rail stay; the page keeps its rounded corner.
      const titleRow = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-testid="app-titlebar"]'),
        "The desktop app should keep its title row at its minimum width.",
      );
      expect(document.querySelector('[data-slot="navigation-rail"]')).not.toBeNull();
      const panel = document.querySelector<HTMLElement>('[data-testid="app-panel"]')!;
      const shape = document.querySelector<HTMLElement>('[data-slot="app-panel-shape"]')!;
      expect(getComputedStyle(shape).borderTopLeftRadius).not.toBe("0px");
      const corner = document.querySelector<HTMLElement>('[data-slot="app-panel-corner"]')!;
      expect(getComputedStyle(corner).display).not.toBe("none");

      // The list floats over the page, closed, instead of sitting beside it.
      const list = panel.querySelector<HTMLElement>(':scope > [data-slot="sidebar"]')!;
      await vi.waitFor(() => {
        expect(list.hasAttribute("data-overlay")).toBe(true);
        expect(list.dataset.state).toBe("collapsed");
      });

      // The thread's header has a row of its own, title included, and nothing
      // in the title row reaches the window controls.
      await vi.waitFor(() => {
        const ownRow = document.querySelector<HTMLElement>('header[data-find-region="chat"]');
        expect(ownRow?.querySelector("h2")?.textContent).toBe("Browser test thread");
        expect(ownRow!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
          titleRow.getBoundingClientRect().bottom,
        );
      });
      const controlsStart = window.innerWidth - 150;
      for (const control of titleRow.querySelectorAll("button, a")) {
        if (control.getBoundingClientRect().width === 0) continue;
        expect(control.getBoundingClientRect().right).toBeLessThanOrEqual(controlsStart);
      }

      // Wide again: the header goes back up, and the list beside the page.
      await mounted.setViewport({ ...DEFAULT_VIEWPORT, name: "desktop-wide", width: 1200 });
      await vi.waitFor(() => {
        expect(
          document.querySelector('[data-testid="titlebar-slot"] [data-active-thread-title]'),
        ).not.toBeNull();
        expect(list.hasAttribute("data-overlay")).toBe(false);
        expect(list.dataset.state).toBe("expanded");
      });
    } finally {
      await mounted.cleanup();
      root.style.removeProperty("--workspace-controls-right");
      root.classList.remove("electron", "wco");
    }
  });

  it("rounds the panel's corner without a mask layer the size of the panel", async () => {
    // A rounded clip around the panel's pages gives every separately drawn
    // part inside it (the chat's scroller, the list's) a mask as big as the
    // panel: a drawn layer that belongs to no element (index.css, "The work
    // panel's rounded corner").
    document.documentElement.classList.add("electron");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-desktop-corner" as MessageId,
        targetText: "desktop corner",
      }),
    });
    const session = cdp();
    try {
      await waitForElement(
        () => document.querySelector<HTMLElement>('[data-slot="sidebar-inner"]'),
        "The thread list should show beside the thread.",
      );
      const panel = document.querySelector<HTMLElement>('[data-testid="app-panel"]')!;
      const panelArea = panel.clientWidth * panel.clientHeight * devicePixelRatio ** 2;
      let layers: ReadonlyArray<{
        readonly drawsContent: boolean;
        readonly backendNodeId?: number;
        readonly width: number;
        readonly height: number;
      }> | null = null;
      session.on("LayerTree.layerTreeDidChange", (event) => {
        if (event.layers) layers = event.layers;
      });
      await session.send("LayerTree.enable");
      // The tree is reported on the next frame the page draws, and again as
      // it changes: wait for one where the chat's scroller is drawn on its
      // own, so there is something to mask (an early frame can come before
      // it is). A busy runner can take seconds to composite the chat.
      const awaitScrollerLayer = () =>
        vi.waitFor(
          () => {
            document.body.style.outline = document.body.style.outline ? "" : "0 solid transparent";
            expect(layers?.some((layer) => layer.drawsContent && layer.backendNodeId)).toBe(true);
          },
          { timeout: 5_000 },
        );
      await awaitScrollerLayer();
      // While something fades (a pill or button appearing in the chat), the
      // browser lifts what it overlaps onto layers of their own until the
      // fade ends. The rounded clip's masks stay for good: read the tree
      // once the fades that end have ended (a spinner never does).
      await Promise.all(
        document
          .getAnimations()
          .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
          .map((animation) => animation.finished.catch(() => undefined)),
      );
      layers = null;
      await awaitScrollerLayer();
      const masks = layers!.filter(
        (layer) =>
          layer.drawsContent &&
          layer.backendNodeId === undefined &&
          layer.width * layer.height >= panelArea * 0.5,
      );
      expect(masks).toEqual([]);
    } finally {
      await session.send("LayerTree.disable");
      document.body.style.outline = "";
      await mounted.cleanup();
      document.documentElement.classList.remove("electron");
    }
  });

  it("keeps glass mode's rounded top-left corner without panel-sized mask layers", async () => {
    const root = document.documentElement;
    root.classList.add("electron");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-desktop-glass-corner" as MessageId,
        targetText: "desktop glass corner",
      }),
    });
    const session = cdp();
    const backdrop = document.createElement("div");
    backdrop.setAttribute("aria-hidden", "true");
    backdrop.style.cssText =
      "position:fixed;inset:0;z-index:-1;pointer-events:none;background:rgb(0, 220, 40)";
    document.body.appendChild(backdrop);

    const readCornerPixel = async (x: number, y: number) => {
      const { data } = (await session.send("Page.captureScreenshot", {
        format: "png",
        clip: { x: Math.floor(x), y: Math.floor(y), width: 2, height: 2, scale: 1 },
      })) as { data: string };
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      return { r: r!, g: g!, b: b! };
    };

    try {
      const sidebarInner = await waitForElement(
        () => document.querySelector<HTMLElement>('[data-slot="sidebar-inner"]'),
        "The thread list should show beside the thread.",
      );
      const panel = document.querySelector<HTMLElement>('[data-testid="app-panel"]')!;
      const shape = document.querySelector<HTMLElement>('[data-slot="app-panel-shape"]')!;
      const sidebar = panel.querySelector<HTMLElement>(':scope > [data-slot="sidebar"]')!;

      // Live framed glass: CSS glass surfaces are transparent while the backdrop
      // frame paints tints behind them.
      root.setAttribute("data-glass", "");
      root.setAttribute("data-glass-page", "art");
      applyGlassTints(
        "--glass-frame: 0%; --glass-list: 0%; --glass-column: 0%; --glass-composer: 0%; --glass-page: 0%;",
        true,
      );

      expect(getComputedStyle(shape).borderTopLeftRadius).not.toBe("0px");
      expect(getComputedStyle(panel).borderTopLeftRadius).toBe("0px");

      let layers: ReadonlyArray<{
        readonly drawsContent: boolean;
        readonly backendNodeId?: number;
        readonly width: number;
        readonly height: number;
      }> | null = null;
      session.on("LayerTree.layerTreeDidChange", (event) => {
        if (event.layers) layers = event.layers;
      });
      await session.send("LayerTree.enable");

      const assertNoPanelSizedMasks = async () => {
        await Promise.all(
          document
            .getAnimations()
            .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
            .map((animation) => animation.finished.catch(() => undefined)),
        );
        layers = null;
        await vi.waitFor(
          () => {
            document.body.style.outline = document.body.style.outline ? "" : "0 solid transparent";
            expect(layers?.some((layer) => layer.drawsContent && layer.backendNodeId)).toBe(true);
          },
          { timeout: 5_000 },
        );
        const panelArea = panel.clientWidth * panel.clientHeight * devicePixelRatio ** 2;
        const masks = layers!.filter(
          (layer) =>
            layer.drawsContent &&
            layer.backendNodeId === undefined &&
            layer.width * layer.height >= panelArea * 0.5,
        );
        expect(masks).toEqual([]);
      };

      // Expanded docked list on framed glass: zero panel-sized masks.
      await assertNoPanelSizedMasks();

      // Narrow floating overlay list: solid `--sidebar` fill rounds locally when
      // settled open (still zero panel-sized masks) and clips the panel while
      // `data-sliding` is active during the 220 ms slide.
      await mounted.setViewport({ ...DEFAULT_VIEWPORT, name: "desktop-narrow-glass", width: 520 });
      await vi.waitFor(() => {
        expect(sidebar.hasAttribute("data-overlay")).toBe(true);
        expect(sidebar.dataset.state).toBe("collapsed");
      });
      await assertNoPanelSizedMasks();

      // Open the floating overlay drawer and wait for the 220 ms slide to settle.
      const toggle = document.querySelector<HTMLButtonElement>(
        '[data-testid="titlebar-sidebar-toggle"]',
      );
      expect(toggle).not.toBeNull();
      toggle!.click();
      await vi.waitFor(() => {
        expect(sidebar.dataset.state).toBe("expanded");
        expect(sidebar.hasAttribute("data-sliding")).toBe(true);
        expect(getComputedStyle(panel).borderTopLeftRadius).not.toBe("0px");
      });
      await vi.waitFor(() => expect(sidebar.hasAttribute("data-sliding")).toBe(false), {
        timeout: 2_000,
      });
      expect(getComputedStyle(panel).borderTopLeftRadius).toBe("0px");
      expect(getComputedStyle(sidebarInner).borderTopLeftRadius).not.toBe("0px");
      await assertNoPanelSizedMasks();

      // Pixel check at the outer top-left corner of the solid floating overlay:
      // outside the 10 px curve shows the bright-green backdrop, not sidebar fill.
      const shapeRect = shape.getBoundingClientRect();
      const outerCorner = await readCornerPixel(shapeRect.left + 1, shapeRect.top + 1);
      expect(outerCorner.g).toBeGreaterThan(150);
      expect(outerCorner.r).toBeLessThan(80);
      // Inside the curve shows the solid floating sidebar fill (not green).
      const innerCorner = await readCornerPixel(shapeRect.left + 14, shapeRect.top + 14);
      expect(innerCorner.g - innerCorner.r).toBeLessThan(80);

      // Unframed CSS fallback (startup / still image): panel restores its rounded
      // clip so translucent page fills (Usage, Settings, Chat) stay clipped round.
      applyGlassTints(
        "--glass-frame: 70%; --glass-list: 60%; --glass-column: 65%; --glass-composer: 80%; --glass-page: 65%;",
        false,
      );
      expect(getComputedStyle(panel).borderTopLeftRadius).not.toBe("0px");
    } finally {
      await session.send("LayerTree.disable");
      backdrop.remove();
      applyGlassTints(null);
      root.removeAttribute("data-glass");
      root.removeAttribute("data-glass-page");
      document.body.style.outline = "";
      await mounted.cleanup();
      root.classList.remove("electron");
    }
  });

  it("mounts the layer that holds every thread's browser pages", async () => {
    // Its code is a chunk only the desktop app fetches (routes/__root.tsx), so
    // the window has to load it and mount it by itself, with no panel open.
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-desktop-browser-host" as MessageId,
        targetText: "desktop browser host",
      }),
    });

    try {
      await waitForElement(
        () => document.querySelector<HTMLElement>('[data-testid="browser-host-layer"]'),
        "The desktop app should mount the browser host layer at its root.",
      );
    } finally {
      await mounted.cleanup();
    }
  });

  const checklistPath = `/${LOCAL_ENVIRONMENT_ID}/thread-secondary-project`;
  const checklistHref = `https://app.threadlines.dev${checklistPath}`;
  function threadBrowser() {
    return selectThreadBrowserState(
      useBrowserPanelStore.getState().browserStateByThreadKey,
      THREAD_REF,
    );
  }

  it("opens a chat link in place and keeps both browsers and Copy on its menu", async () => {
    const base = createSnapshotWithSecondaryProject();
    const message = createUserMessage({
      id: MessageId.make("msg-user-thread-link"),
      text: checklistHref,
      offsetSeconds: 1,
    });
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: {
        ...base,
        threads: [{ ...base.threads[0]!, messages: [message] }, ...base.threads.slice(1)],
      },
    });
    const menu = vi.spyOn(ensureLocalApi().contextMenu, "show").mockResolvedValue(null);
    try {
      const link = page.getByRole("link", { name: checklistHref });
      await link.click({ button: "right" });
      expect(menu.mock.calls.at(-1)?.[0].map((item) => item.id)).toEqual([
        "open-browser-panel",
        "open-external",
        "copy-link",
      ]);
      await link.click();
      await expect.element(page.getByRole("heading", { name: "Release checklist" })).toBeVisible();
      expect(mounted.router.state.location.pathname).toBe(checklistPath);
      expect(threadBrowser().open).toBe(false);
    } finally {
      menu.mockRestore();
      await mounted.cleanup();
    }
  });

  it("keeps a chat link in a draft opening in the browser panel", async () => {
    const previousBrowserState = useBrowserPanelStore.getState();
    useComposerDraftStore.getState().setPrompt(THREAD_REF, checklistHref);
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotWithSecondaryProject(),
    });
    try {
      await waitForComposerText(checklistHref);
      const token = await waitForElement(
        () => document.querySelector<HTMLElement>(".composer-link-token"),
        "The draft URL should become a link.",
      );
      await userEvent.click(token);
      await page.getByRole("link", { name: "Open", exact: true }).click();
      expect(selectActiveTab(threadBrowser())?.url).toBe(checklistHref);
      await waitForComposerText(checklistHref);
    } finally {
      await mounted.cleanup();
      useBrowserPanelStore.setState(previousBrowserState);
    }
  });

  it("offers the one-time link in the palette when other devices can reach this computer", async () => {
    // The palette's Settings source asks what exists as Settings does: here
    // the desktop app's owner, with the computer open to its network.
    setPrimarySessionRole("owner");
    const mounted = await mountChatView({
      viewport: DEFAULT_VIEWPORT,
      snapshot: createSnapshotForTargetUser({
        targetMessageId: "msg-user-palette-settings-desktop" as MessageId,
        targetText: "palette settings desktop",
      }),
    });
    window.desktopBridge = {
      getServerExposureState: vi.fn().mockResolvedValue({
        mode: "network-accessible",
        endpointUrl: "http://192.168.1.44:3773",
        advertisedHost: "192.168.1.44",
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      }),
      getAdvertisedEndpoints: vi.fn().mockResolvedValue([]),
    } as unknown as NonNullable<typeof window.desktopBridge>;

    try {
      await waitForServerConfigToApply();
      useCommandPaletteStore.getState().setOpen(true);
      await page.getByPlaceholder("Search threads, commands and settings").fill("one-time link");
      await expect
        .element(
          page
            .getByTestId("command-palette")
            .getByText("One-time link for this network", { exact: true }),
        )
        .toBeInTheDocument();
    } finally {
      setPrimarySessionRole(null);
      Reflect.deleteProperty(window, "desktopBridge");
      await mounted.cleanup();
    }
  });
});
