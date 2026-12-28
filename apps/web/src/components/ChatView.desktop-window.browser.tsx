import { MessageId } from "@threadlines/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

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
import { RIGHT_PANEL_INLINE_SIDEBAR_WIDTH_STORAGE_KEY } from "../rightPanelLayout";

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

  it("keeps the chat readable with the browser and the right panel open, and a set panel width where it fits", async () => {
    const previousBrowserState = useBrowserPanelStore.getState();
    // Wider than fits here: shown narrower, and back once there is room.
    localStorage.setItem(RIGHT_PANEL_INLINE_SIDEBAR_WIDTH_STORAGE_KEY, "420");
    useBrowserPanelStore.getState().setBrowserOpen(THREAD_REF, true);
    // What the default window comes to on a 1280 px wide screen.
    const mounted = await mountChatView({
      viewport: { ...DEFAULT_VIEWPORT, width: 1_152, height: 760 },
      snapshot: createSnapshotWithSecondaryProject(),
      initialPath: `/${LOCAL_ENVIRONMENT_ID}/${THREAD_REF.threadId}?sourceControl=1`,
    });
    const width = (selector: string) =>
      document.querySelector(selector)?.getBoundingClientRect().width ?? 0;
    const rightPanel = () =>
      width("[data-chat-right-panel='true']") ||
      width("[data-side='right'] [data-slot='sidebar-container']");
    try {
      await vi.waitFor(
        () => {
          expect(rightPanel()).toBeGreaterThan(200);
          expect(rightPanel()).toBeLessThan(420);
          expect(width("[data-chat-column]")).toBeGreaterThanOrEqual(339);
          expect(width("[data-testid='browser-panel-address']")).toBeGreaterThanOrEqual(80);
        },
        { timeout: 8_000, interval: 16 },
      );
      await mounted.setViewport({ ...DEFAULT_VIEWPORT, width: 1_600, height: 760 });
      // The panel's border is on the outside.
      await vi.waitFor(() => expect(rightPanel()).toBeGreaterThanOrEqual(419));
      expect(width("[data-chat-column]")).toBeGreaterThanOrEqual(339);
    } finally {
      await mounted.cleanup();
      useBrowserPanelStore.setState(previousBrowserState);
      localStorage.removeItem(RIGHT_PANEL_INLINE_SIDEBAR_WIDTH_STORAGE_KEY);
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
