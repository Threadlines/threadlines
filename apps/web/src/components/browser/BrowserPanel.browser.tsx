import "../../index.css";

import { scopeThreadRef, scopedThreadKey } from "@threadlines/client-runtime";
import { EnvironmentId, type ProjectId, ThreadId } from "@threadlines/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import {
  makeBrowserTab,
  registerPreviewWebview,
  useBrowserPanelStore,
  type PreviewWebviewHandle,
} from "../../browserPanelStore";
import { BrowserPanel } from "./BrowserPanel";
import { __resetEnvironmentApiOverridesForTests } from "../../environmentApi";
import { resetBrowserHostClaimForTests } from "./browserHostClaim";
import { subscribeToPasskeyTrouble, useChromeSignInStore } from "./browserChromeSignInStore";
import { useBrowserPermissionStore } from "./browserPermissionStore";
import { useActiveBrowserRecordingStore } from "./browserRecorder";

// `isElectron` is read at module load time; this suite runs in desktop mode.
vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  isElectron: true,
}));

const ENVIRONMENT = EnvironmentId.make("env-panel");
const THREAD = scopeThreadRef(ENVIRONMENT, ThreadId.make("thread-panel"));
const PROJECT = "project-panel" as ProjectId;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function fakeWebviewHandle(
  webContentsId: number,
  overrides: Partial<PreviewWebviewHandle> = {},
): PreviewWebviewHandle {
  return {
    getBoundingClientRect: () => new DOMRect(),
    getWebContentsId: () => webContentsId,
    loadURL: () => Promise.resolve(),
    ...overrides,
  };
}

describe("BrowserPanel desktop controls and annotation teardown", () => {
  afterEach(() => {
    useBrowserPanelStore.setState({ browserStateByThreadKey: {}, agentStateByThreadKey: {} });
    useBrowserPermissionStore.getState().reset();
    useChromeSignInStore.getState().reset();
    useActiveBrowserRecordingStore.setState({ byThreadKey: {} });
    resetBrowserHostClaimForTests();
    __resetEnvironmentApiOverridesForTests();
    Reflect.deleteProperty(window, "desktopBridge");
  });

  it("clears drawing ink and disarms the toolbar when cancelled inside the page", async () => {
    const tab = { ...makeBrowserTab(), url: "http://localhost:5173/" };
    const setModes: Array<string | null> = [];
    const drawingWait = deferred<null>();
    window.desktopBridge = {
      setTheme: () => Promise.resolve(),
      previewProfilePartition: () =>
        Promise.resolve({
          partition: `persist:threadlines-preview-${"a".repeat(32)}`,
          scope: `persist:threadlines-preview-${"a".repeat(32)}`,
        }),
      previewSetAnnotationMode: vi.fn((input: { mode: string | null }) => {
        setModes.push(input.mode);
        return Promise.resolve();
      }),
      previewAwaitDrawing: vi.fn(() => drawingWait.promise),
    } as unknown as NonNullable<typeof window.desktopBridge>;

    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [scopedThreadKey(THREAD)]: { open: true, tabs: [tab], activeTabId: tab.id },
      },
    });
    registerPreviewWebview(THREAD, tab.id, fakeWebviewHandle(42));

    const screen = await render(
      <BrowserPanel threadRef={THREAD} projectId={PROJECT} flexGrow={1} onClose={() => {}} />,
    );
    try {
      const menuTrigger = document.querySelector<HTMLButtonElement>(
        '[data-testid="browser-page-tool-menu"]',
      )!;
      menuTrigger.click();
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="browser-page-tool-draw"]')).not.toBeNull(),
      );
      document.querySelector<HTMLElement>('[data-testid="browser-page-tool-draw"]')!.click();

      await vi.waitFor(() => expect(setModes).toContain("draw"));
      const armButton = document.querySelector<HTMLButtonElement>(
        '[data-testid="browser-page-tool-arm"]',
      )!;
      expect(armButton.getAttribute("aria-label")).toBe("Clear drawing");

      drawingWait.resolve(null);
      await vi.waitFor(() => {
        expect(setModes).toEqual(["draw", null]);
        expect(armButton.getAttribute("aria-label")).toBe("Draw");
      });
    } finally {
      registerPreviewWebview(THREAD, tab.id, null);
      screen.unmount();
    }
  });

  it("drops in-flight picks and cancels the overlay when unmounted on thread switch", async () => {
    const tab = { ...makeBrowserTab(), url: "http://localhost:5173/" };
    const pickWait = deferred<ReadonlyArray<Record<string, unknown>>>();
    const cancelPick = vi.fn(() => Promise.resolve());
    const onPickElement = vi.fn();
    window.desktopBridge = {
      setTheme: () => Promise.resolve(),
      previewProfilePartition: () =>
        Promise.resolve({
          partition: `persist:threadlines-preview-${"a".repeat(32)}`,
          scope: `persist:threadlines-preview-${"a".repeat(32)}`,
        }),
      previewPickElement: vi.fn(() => pickWait.promise),
      previewCancelPick: cancelPick,
    } as unknown as NonNullable<typeof window.desktopBridge>;

    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [scopedThreadKey(THREAD)]: { open: true, tabs: [tab], activeTabId: tab.id },
      },
    });
    registerPreviewWebview(THREAD, tab.id, fakeWebviewHandle(99));

    const screen = await render(
      <BrowserPanel
        threadRef={THREAD}
        projectId={PROJECT}
        flexGrow={1}
        onClose={() => {}}
        onPickElement={onPickElement}
      />,
    );
    try {
      document.querySelector<HTMLButtonElement>('[data-testid="browser-page-tool-arm"]')!.click();
      await vi.waitFor(() =>
        expect(window.desktopBridge?.previewPickElement).toHaveBeenCalledOnce(),
      );
      // Simulate switching away to another thread before the pick resolves.
      screen.unmount();
      expect(cancelPick).toHaveBeenCalledWith({ webContentsId: 99 });

      pickWait.resolve([
        {
          note: "stale",
          styleChanges: [],
          tagName: "button",
          role: "button",
          name: "Save",
          selector: "#save",
          text: "Save",
          rect: { x: 0, y: 0, width: 10, height: 10 },
          url: "http://localhost:5173/",
        },
      ]);
      await Promise.resolve();
      await Promise.resolve();
      expect(onPickElement).not.toHaveBeenCalled();
    } finally {
      registerPreviewWebview(THREAD, tab.id, null);
    }
  });

  it("does not start awaiting a drawing if torn down while arming draw mode", async () => {
    const tab = { ...makeBrowserTab(), url: "http://localhost:5173/" };
    const armWait = deferred<void>();
    const awaitDrawing = vi.fn(() => Promise.resolve(null));
    window.desktopBridge = {
      setTheme: () => Promise.resolve(),
      previewProfilePartition: () =>
        Promise.resolve({
          partition: `persist:threadlines-preview-${"a".repeat(32)}`,
          scope: `persist:threadlines-preview-${"a".repeat(32)}`,
        }),
      previewSetAnnotationMode: vi.fn((input: { mode: string | null }) =>
        input.mode === "draw" ? armWait.promise : Promise.resolve(),
      ),
      previewAwaitDrawing: awaitDrawing,
    } as unknown as NonNullable<typeof window.desktopBridge>;

    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [scopedThreadKey(THREAD)]: { open: true, tabs: [tab], activeTabId: tab.id },
      },
    });
    registerPreviewWebview(THREAD, tab.id, fakeWebviewHandle(61));

    const screen = await render(
      <BrowserPanel threadRef={THREAD} projectId={PROJECT} flexGrow={1} onClose={() => {}} />,
    );
    try {
      document.querySelector<HTMLButtonElement>('[data-testid="browser-page-tool-menu"]')!.click();
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="browser-page-tool-draw"]')).not.toBeNull(),
      );
      document.querySelector<HTMLElement>('[data-testid="browser-page-tool-draw"]')!.click();
      await vi.waitFor(() =>
        expect(window.desktopBridge?.previewSetAnnotationMode).toHaveBeenCalledWith({
          webContentsId: 61,
          mode: "draw",
        }),
      );

      screen.unmount();
      armWait.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(awaitDrawing).not.toHaveBeenCalled();
    } finally {
      registerPreviewWebview(THREAD, tab.id, null);
    }
  });

  it("keeps strokes and lets the user retry when drawing screenshot capture fails", async () => {
    const tab = { ...makeBrowserTab(), url: "http://localhost:5173/" };
    const setModes: Array<string | null> = [];
    const firstAttempt = deferred<{ note: string | null; elements: [] }>();
    const secondAttempt = deferred<{ note: string | null; elements: [] }>();
    let attempt = 0;
    const onDrawing = vi.fn();
    let screenshotAttempt = 0;
    window.desktopBridge = {
      setTheme: () => Promise.resolve(),
      previewProfilePartition: () =>
        Promise.resolve({
          partition: `persist:threadlines-preview-${"a".repeat(32)}`,
          scope: `persist:threadlines-preview-${"a".repeat(32)}`,
        }),
      previewSetAnnotationMode: vi.fn((input: { mode: string | null }) => {
        setModes.push(input.mode);
        return Promise.resolve();
      }),
      previewAwaitDrawing: vi.fn(() => {
        attempt += 1;
        return attempt === 1 ? firstAttempt.promise : secondAttempt.promise;
      }),
      previewScreenshot: vi.fn(() => {
        screenshotAttempt += 1;
        if (screenshotAttempt === 1) {
          return Promise.reject(new Error("transient capture failure"));
        }
        return Promise.resolve({ dataUrl: "data:image/png;base64,AAAA" });
      }),
    } as unknown as NonNullable<typeof window.desktopBridge>;

    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [scopedThreadKey(THREAD)]: { open: true, tabs: [tab], activeTabId: tab.id },
      },
    });
    registerPreviewWebview(THREAD, tab.id, fakeWebviewHandle(62));

    const screen = await render(
      <BrowserPanel
        threadRef={THREAD}
        projectId={PROJECT}
        flexGrow={1}
        onClose={() => {}}
        onDrawing={onDrawing}
      />,
    );
    try {
      document.querySelector<HTMLButtonElement>('[data-testid="browser-page-tool-menu"]')!.click();
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="browser-page-tool-draw"]')).not.toBeNull(),
      );
      document.querySelector<HTMLElement>('[data-testid="browser-page-tool-draw"]')!.click();
      await vi.waitFor(() => expect(setModes).toEqual(["draw"]));

      firstAttempt.resolve({ note: "Fix padding", elements: [] });
      await vi.waitFor(() => expect(setModes).toEqual(["draw", "draw"]));
      expect(onDrawing).not.toHaveBeenCalled();

      secondAttempt.resolve({ note: "Fix padding", elements: [] });
      await vi.waitFor(() => {
        expect(onDrawing).toHaveBeenCalledOnce();
        expect(setModes).toEqual(["draw", "draw", null]);
      });
    } finally {
      registerPreviewWebview(THREAD, tab.id, null);
      screen.unmount();
    }
  });

  it("waits for navigation policy and loads the stored tab URL when Reload or Hard reload runs on about:blank", async () => {
    const tab = { ...makeBrowserTab(), url: "https://supabase.com/dashboard/project/demo" };
    const loadURL = vi.fn(async () => {});
    const reload = vi.fn();
    const reloadIgnoringCache = vi.fn();
    let currentUrl = "about:blank";
    const firstPolicyGate = deferred<void>();
    const previewSetNavigationPolicy = vi
      .fn<() => Promise<void>>()
      .mockReturnValueOnce(firstPolicyGate.promise)
      .mockResolvedValue(undefined);
    window.desktopBridge = {
      setTheme: () => Promise.resolve(),
      previewProfilePartition: () =>
        Promise.resolve({
          partition: `persist:threadlines-preview-${"a".repeat(32)}`,
          scope: `persist:threadlines-preview-${"a".repeat(32)}`,
        }),
      previewSetNavigationPolicy,
    } as unknown as NonNullable<typeof window.desktopBridge>;

    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [scopedThreadKey(THREAD)]: { open: true, tabs: [tab], activeTabId: tab.id },
      },
    });
    registerPreviewWebview(
      THREAD,
      tab.id,
      Object.assign(fakeWebviewHandle(401, { loadURL }), {
        getURL: () => currentUrl,
        reload,
        reloadIgnoringCache,
      }),
    );

    const screen = await render(
      <BrowserPanel threadRef={THREAD} projectId={PROJECT} flexGrow={1} onClose={() => {}} />,
    );
    try {
      const reloadButton = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Reload"]',
      )!;
      reloadButton.click();
      await vi.waitFor(() => expect(previewSetNavigationPolicy).toHaveBeenCalledTimes(1));
      expect(loadURL).not.toHaveBeenCalled();

      firstPolicyGate.resolve();
      await vi.waitFor(() =>
        expect(loadURL).toHaveBeenCalledWith("https://supabase.com/dashboard/project/demo"),
      );
      expect(reload).not.toHaveBeenCalled();

      // Overflow menu "Hard reload" also recovers a tab still at about:blank.
      document.querySelector<HTMLButtonElement>('[data-testid="browser-overflow"]')!.click();
      const hardReloadItem = await vi.waitFor(() => {
        const item = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
          (el) => el.textContent?.trim() === "Hard reload",
        );
        expect(item).toBeDefined();
        return item!;
      });
      hardReloadItem.click();
      await vi.waitFor(() => expect(loadURL).toHaveBeenCalledTimes(2));
      expect(reloadIgnoringCache).not.toHaveBeenCalled();

      currentUrl = "https://supabase.com/dashboard/project/demo";
      reloadButton.click();
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      registerPreviewWebview(THREAD, tab.id, null);
      screen.unmount();
    }
  });

  it("gives a narrow panel's row to the address while someone types in it", async () => {
    const tab = { ...makeBrowserTab(), url: "http://localhost:5173/" };
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [scopedThreadKey(THREAD)]: { open: true, tabs: [tab], activeTabId: tab.id },
      },
    });
    const screen = await render(
      <div style={{ display: "flex", width: 235, height: 400 }}>
        <BrowserPanel threadRef={THREAD} projectId={PROJECT} flexGrow={1} onClose={() => {}} />
      </div>,
    );
    try {
      const address = document.querySelector<HTMLInputElement>(
        '[data-testid="browser-panel-address"]',
      )!;
      const options = document.querySelector<HTMLElement>('[data-testid="browser-overflow"]')!;
      address.focus();
      expect(address.getBoundingClientRect().width).toBeGreaterThan(130);
      // Out of the way, and one Tab brings them back.
      expect(options.parentElement!.getBoundingClientRect().width).toBe(0);
      await userEvent.keyboard("{Tab}");
      expect(options.parentElement!.contains(document.activeElement)).toBe(true);
      expect(options.parentElement!.getBoundingClientRect().width).toBeGreaterThan(50);
    } finally {
      screen.unmount();
    }
  });

  /** The panel on a public page, with the desktop's side of "Sign in with Chrome" scripted. */
  async function renderSignInPanel(bridge: Partial<NonNullable<typeof window.desktopBridge>>) {
    const tab = { ...makeBrowserTab(), url: "https://github.com/login" };
    const loadURL = vi.fn(async () => {});
    window.desktopBridge = {
      setTheme: () => Promise.resolve(),
      previewProfilePartition: () =>
        Promise.resolve({
          partition: `persist:threadlines-preview-${"a".repeat(32)}`,
          scope: `persist:threadlines-preview-${"a".repeat(32)}`,
        }),
      previewSetNavigationPolicy: () => Promise.resolve(),
      ...bridge,
    } as unknown as NonNullable<typeof window.desktopBridge>;
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [scopedThreadKey(THREAD)]: { open: true, tabs: [tab], activeTabId: tab.id },
      },
    });
    registerPreviewWebview(THREAD, tab.id, fakeWebviewHandle(77, { loadURL }));
    const screen = await render(
      <BrowserPanel threadRef={THREAD} projectId={PROJECT} flexGrow={1} onClose={() => {}} />,
    );
    const bar = screen.getByTestId("browser-chrome-sign-in-bar");
    return {
      screen,
      loadURL,
      bar,
      says: (text: string) => vi.waitFor(() => expect(bar.element().textContent).toContain(text)),
      unmount: () => {
        registerPreviewWebview(THREAD, tab.id, null);
        screen.unmount();
      },
    };
  }

  it("walks through signing in with Chrome and opens the signed-in page", async () => {
    const start = vi
      .fn()
      .mockResolvedValueOnce({
        status: "debugging-off",
        browserId: "brave",
        browserLabel: "Brave",
      })
      .mockResolvedValue({ status: "waiting", site: "github.com", browserLabel: "Brave" });
    const onOkta = { status: "other-site", site: "okta.com", expectedSite: "github.com" };
    const finish = vi
      .fn()
      .mockResolvedValueOnce({ status: "nothing-to-copy", site: "github.com" })
      .mockResolvedValueOnce(onOkta)
      .mockResolvedValueOnce({ status: "nothing-to-copy", site: "okta.com" })
      .mockResolvedValueOnce(onOkta)
      .mockResolvedValue({
        status: "copied",
        site: "okta.com",
        browserLabel: "Brave",
        url: "https://acme.okta.com/home",
        skipped: 0,
      });
    const { screen, bar, says, loadURL, unmount } = await renderSignInPanel({
      previewStartChromeSignIn: start,
      previewFinishChromeSignIn: finish,
    });
    try {
      await screen.getByTestId("browser-overflow").click();
      await screen.getByTestId("browser-chrome-sign-in").click();
      await says("brave://inspect/#remote-debugging");

      await screen.getByTestId("browser-chrome-sign-in-start").click();
      await says("Sign in to github.com in Brave");

      await screen.getByTestId("browser-chrome-sign-in-copy").click();
      await says("No github.com sign-in in Brave yet");

      await screen.getByTestId("browser-chrome-sign-in-copy").click();
      await says("Brave is on okta.com now");
      expect(finish).toHaveBeenLastCalledWith({ webContentsId: 77 });
      expect(loadURL).not.toHaveBeenCalled();

      await screen.getByTestId("browser-chrome-sign-in-copy").click();
      await says("No okta.com sign-in in Brave yet");
      await screen.getByTestId("browser-chrome-sign-in-copy").click();
      await says("Brave is on okta.com now");

      await screen.getByTestId("browser-chrome-sign-in-copy").click();
      await expect.element(bar).not.toBeInTheDocument();
      expect(finish).toHaveBeenLastCalledWith({ webContentsId: 77, confirmedSite: "okta.com" });
      // Agreeing to copy a site is not agreeing that the project may visit it.
      const question = screen.getByTestId("browser-approval-bar");
      await expect.element(question).toBeVisible();
      expect(question.element().textContent).toContain("wants to visit acme.okta.com");
      expect(loadURL).not.toHaveBeenCalled();
      await screen.getByTestId("browser-approval-allow").click();
      await vi.waitFor(() => expect(loadURL).toHaveBeenCalledWith("https://acme.okta.com/home"));

      // A site the project already visits opens without a question.
      loadURL.mockClear();
      await screen.getByTestId("browser-overflow").click();
      await screen.getByTestId("browser-chrome-sign-in").click();
      await screen.getByTestId("browser-chrome-sign-in-copy").click();
      await vi.waitFor(() => expect(loadURL).toHaveBeenCalledWith("https://acme.okta.com/home"));
      await expect.element(question).not.toBeInTheDocument();
    } finally {
      unmount();
    }
  });

  it("offers Chrome when a passkey fails, until it is dismissed for that site", async () => {
    let report: Parameters<
      NonNullable<NonNullable<typeof window.desktopBridge>["onPreviewPasskeyTrouble"]>
    >[0] = () => {};
    const { screen, bar, says, unmount } = await renderSignInPanel({
      previewStartChromeSignIn: vi.fn(),
      onPreviewPasskeyTrouble: (listener) => {
        report = listener;
        return () => {};
      },
    });
    const unsubscribe = subscribeToPasskeyTrouble();
    const trouble = { webContentsId: 77, host: "github.com", site: "github.com", stuck: true };
    try {
      report(trouble);
      await says("Sign in to github.com with Chrome instead");
      // A slow passkey that worked after all.
      report({ ...trouble, stuck: false });
      await expect.element(bar).not.toBeInTheDocument();

      report(trouble);
      await screen.getByTestId("browser-chrome-sign-in-close").click();
      await expect.element(bar).not.toBeInTheDocument();
      report(trouble);
      expect(useChromeSignInStore.getState().steps).toEqual({});

      // What was left over from another site does not silence this one.
      useChromeSignInStore.setState({
        declinedSites: new Set(),
        steps: {
          77: { step: "stopped", host: "a.example", problem: "not-running", browserLabel: "Brave" },
        },
      });
      await expect.element(bar).not.toBeInTheDocument();
      report(trouble);
      await says("Sign in to github.com with Chrome instead");
    } finally {
      unsubscribe();
      unmount();
    }
  });
});
