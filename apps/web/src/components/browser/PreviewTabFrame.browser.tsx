import "../../index.css";

import { scopeThreadRef, scopedThreadKey } from "@threadlines/client-runtime";
import { EnvironmentId, type ProjectId, ThreadId } from "@threadlines/contracts";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import { resetBrowserLiveStoreForTests, useBrowserLiveStore } from "../../browserLiveStore";
import {
  makeBrowserTab,
  resetPreviewWebviewsForTests,
  useBrowserPanelStore,
} from "../../browserPanelStore";
import { PreviewTabFrame, type PreviewWebview } from "./PreviewTabFrame";

vi.mock("../../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../env")>()),
  isElectron: true,
}));

const ENVIRONMENT = EnvironmentId.make("env-tab-frame");
const THREAD = scopeThreadRef(ENVIRONMENT, ThreadId.make("thread-tab-frame"));
const PROJECT = "project-tab-frame" as ProjectId;
const PARTITION = `persist:threadlines-preview-${"a".repeat(32)}`;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FakeWebviewControls {
  setReadyId: (id: number | null) => void;
  setCurrentUrl: (url: string) => void;
  setTitle: (title: string) => void;
  loadURL: ReturnType<typeof vi.fn<(url: string) => Promise<void>>>;
  reload: ReturnType<typeof vi.fn<() => void>>;
}

function wireFakeWebview(
  element: HTMLElement,
  options: {
    initialId: number | null;
    initialUrl?: string;
    initialTitle?: string;
    loadURLImpl?: (url: string) => Promise<void>;
  },
): FakeWebviewControls {
  let readyId = options.initialId;
  let currentUrl = options.initialUrl ?? "about:blank";
  let title = options.initialTitle ?? "about:blank";
  const loadURL = vi.fn<(url: string) => Promise<void>>(
    options.loadURLImpl ??
      (async (url: string) => {
        currentUrl = url;
      }),
  );
  const reload = vi.fn<() => void>();
  const ensureReady = () => {
    if (readyId === null) {
      throw new Error(
        "The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.",
      );
    }
    return readyId;
  };
  Object.assign(element as unknown as PreviewWebview, {
    getWebContentsId: () => ensureReady(),
    getURL: () => {
      ensureReady();
      return currentUrl;
    },
    getTitle: () => {
      ensureReady();
      return title;
    },
    canGoBack: () => false,
    canGoForward: () => false,
    isLoading: () => false,
    goBack: () => {},
    goForward: () => {},
    reload,
    reloadIgnoringCache: reload,
    setZoomFactor: () => {},
    loadURL: (url: string) => {
      ensureReady();
      return loadURL(url);
    },
    findInPage: () => 0,
    stopFindInPage: () => {},
  });
  return {
    setReadyId: (id) => {
      readyId = id;
    },
    setCurrentUrl: (url) => {
      currentUrl = url;
    },
    setTitle: (next) => {
      title = next;
    },
    loadURL,
    reload,
  };
}

describe("PreviewTabFrame attach and initial load", () => {
  afterEach(() => {
    resetBrowserLiveStoreForTests();
    resetPreviewWebviewsForTests();
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {},
      agentStateByThreadKey: {},
      browserOwnershipByThreadKey: {},
    });
    Reflect.deleteProperty(window, "desktopBridge");
    vi.restoreAllMocks();
  });

  it("recovers on dom-ready when did-attach fires before getWebContentsId is ready", async () => {
    const previewAttach = vi.fn(async () => ({
      url: "about:blank",
      title: "",
      loading: false,
      controlEpoch: 0,
    }));
    window.desktopBridge = {
      previewAttach,
      previewDetach: vi.fn(async () => {}),
    } as unknown as NonNullable<typeof window.desktopBridge>;

    const tab = {
      ...makeBrowserTab(),
      url: "https://supabase.com/dashboard/project/demo",
      title: "Sign In / Providers",
    };
    const screen = await render(
      <PreviewTabFrame
        tab={tab}
        threadRef={THREAD}
        partition={PARTITION}
        scope={PARTITION}
        isActive={false}
        mode="hidden"
        viewport={tab.viewport}
        zoomFactor={1}
        colorScheme="dark"
      />,
    );
    try {
      const webview = document.querySelector<HTMLElement>(
        `[data-testid="browser-frame-${tab.id}"] webview`,
      )!;
      const controls = wireFakeWebview(webview, { initialId: null });

      // Electron can emit did-attach before guestInstanceId is populated when
      // several tabs mount together: getWebContentsId throws here.
      webview.dispatchEvent(new Event("did-attach"));
      expect(previewAttach).not.toHaveBeenCalled();
      expect(controls.loadURL).not.toHaveBeenCalled();

      // Once dom-ready fires, getWebContentsId succeeds and the tab attaches and loads.
      controls.setReadyId(42);
      webview.dispatchEvent(new Event("dom-ready"));

      await vi.waitFor(() => {
        expect(previewAttach).toHaveBeenCalledWith({
          webContentsId: 42,
          visible: false,
        });
        expect(controls.loadURL).toHaveBeenCalledWith(
          "https://supabase.com/dashboard/project/demo",
        );
      });
    } finally {
      screen.unmount();
    }
  });

  it("attaches and loads under StrictMode even if the guest was ready before useEffect ran", async () => {
    const previewAttach = vi.fn(async () => ({
      url: "about:blank",
      title: "",
      loading: false,
      controlEpoch: 0,
    }));
    window.desktopBridge = {
      previewAttach,
      previewDetach: vi.fn(async () => {}),
    } as unknown as NonNullable<typeof window.desktopBridge>;

    const tab = {
      ...makeBrowserTab(),
      url: "https://example.com/already-attached",
    };
    let controls: FakeWebviewControls | null = null;
    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((
      tagName: string,
      options?: ElementCreationOptions,
    ) => {
      const element = originalCreateElement(tagName, options);
      if (tagName.toLowerCase() === "webview" && controls === null) {
        controls = wireFakeWebview(element, { initialId: 77 });
      }
      return element;
    }) as typeof document.createElement);

    const screen = await render(
      <StrictMode>
        <PreviewTabFrame
          tab={tab}
          threadRef={THREAD}
          partition={PARTITION}
          scope={PARTITION}
          isActive={true}
          mode="visible"
          viewport={tab.viewport}
          zoomFactor={1}
          colorScheme="dark"
        />
      </StrictMode>,
    );
    try {
      await vi.waitFor(() => {
        expect(controls).not.toBeNull();
        expect(previewAttach).toHaveBeenCalledWith({
          webContentsId: 77,
          visible: true,
        });
        expect(controls!.loadURL).toHaveBeenCalledWith("https://example.com/already-attached");
      });
    } finally {
      screen.unmount();
    }
  });

  it("waits for navigation policy IPC before calling initial loadURL", async () => {
    const policyGate = deferred<void>();
    const previewSetNavigationPolicy = vi.fn(() => policyGate.promise);
    window.desktopBridge = {
      previewAttach: vi.fn(async () => ({
        url: "about:blank",
        title: "",
        loading: false,
        controlEpoch: 0,
      })),
      previewSetNavigationPolicy,
      previewDetach: vi.fn(async () => {}),
    } as unknown as NonNullable<typeof window.desktopBridge>;
    useBrowserLiveStore.getState().ensureLive(THREAD, PROJECT);

    const tab = {
      ...makeBrowserTab(),
      url: "https://supabase.com/dashboard/project/demo",
    };
    const screen = await render(
      <PreviewTabFrame
        tab={tab}
        threadRef={THREAD}
        partition={PARTITION}
        scope={PARTITION}
        isActive={true}
        mode="visible"
        viewport={tab.viewport}
        zoomFactor={1}
        colorScheme="dark"
      />,
    );
    try {
      const webview = document.querySelector<HTMLElement>(
        `[data-testid="browser-frame-${tab.id}"] webview`,
      )!;
      const controls = wireFakeWebview(webview, { initialId: 51 });
      webview.dispatchEvent(new Event("did-attach"));

      await vi.waitFor(() => expect(previewSetNavigationPolicy).toHaveBeenCalledTimes(1));
      expect(controls.loadURL).not.toHaveBeenCalled();

      policyGate.resolve();
      await vi.waitFor(() =>
        expect(controls.loadURL).toHaveBeenCalledWith(
          "https://supabase.com/dashboard/project/demo",
        ),
      );
    } finally {
      screen.unmount();
    }
  });

  it("retries initial loadURL on dom-ready if loadURL throws before dom-ready", async () => {
    window.desktopBridge = {
      previewAttach: vi.fn(async () => ({
        url: "about:blank",
        title: "",
        loading: false,
        controlEpoch: 0,
      })),
      previewDetach: vi.fn(async () => {}),
    } as unknown as NonNullable<typeof window.desktopBridge>;

    const tab = {
      ...makeBrowserTab(),
      url: "https://example.com/retry-load",
    };
    const screen = await render(
      <PreviewTabFrame
        tab={tab}
        threadRef={THREAD}
        partition={PARTITION}
        scope={PARTITION}
        isActive={true}
        mode="visible"
        viewport={tab.viewport}
        zoomFactor={1}
        colorScheme="dark"
      />,
    );
    try {
      const webview = document.querySelector<HTMLElement>(
        `[data-testid="browser-frame-${tab.id}"] webview`,
      )!;
      let attempts = 0;
      const controls = wireFakeWebview(webview, {
        initialId: 63,
        loadURLImpl: (url: string) => {
          attempts += 1;
          if (attempts === 1) {
            throw new Error(
              "The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.",
            );
          }
          controls.setCurrentUrl(url);
          return Promise.resolve();
        },
      });

      webview.dispatchEvent(new Event("did-attach"));
      await vi.waitFor(() => expect(controls.loadURL).toHaveBeenCalledTimes(1));

      webview.dispatchEvent(new Event("dom-ready"));
      await vi.waitFor(() => expect(controls.loadURL).toHaveBeenCalledTimes(2));
      expect(controls.loadURL).toHaveBeenLastCalledWith("https://example.com/retry-load");
    } finally {
      screen.unmount();
    }
  });

  it("keeps the pending URL when hidden attach fails and loads once visible", async () => {
    const previewAttach = vi.fn(async () => {
      throw new Error("debugger busy");
    });
    window.desktopBridge = {
      previewAttach,
      previewSetVisibility: vi.fn(async () => {}),
      previewDetach: vi.fn(async () => {}),
    } as unknown as NonNullable<typeof window.desktopBridge>;

    const tab = {
      ...makeBrowserTab(),
      url: "https://example.com/hidden-recovery",
    };
    const screen = await render(
      <PreviewTabFrame
        tab={tab}
        threadRef={THREAD}
        partition={PARTITION}
        scope={PARTITION}
        isActive={false}
        mode="hidden"
        viewport={tab.viewport}
        zoomFactor={1}
        colorScheme="dark"
      />,
    );
    try {
      const webview = document.querySelector<HTMLElement>(
        `[data-testid="browser-frame-${tab.id}"] webview`,
      )!;
      const controls = wireFakeWebview(webview, { initialId: 88 });
      webview.dispatchEvent(new Event("did-attach"));

      await vi.waitFor(() => expect(previewAttach).toHaveBeenCalledTimes(1));
      // Must stay on about:blank while hidden without a dialog interceptor.
      expect(controls.loadURL).not.toHaveBeenCalled();

      await screen.rerender(
        <PreviewTabFrame
          tab={tab}
          threadRef={THREAD}
          partition={PARTITION}
          scope={PARTITION}
          isActive={true}
          mode="visible"
          viewport={tab.viewport}
          zoomFactor={1}
          colorScheme="dark"
        />,
      );

      await vi.waitFor(() =>
        expect(controls.loadURL).toHaveBeenCalledWith("https://example.com/hidden-recovery"),
      );
    } finally {
      screen.unmount();
    }
  });

  it("retries previewAttach and loads when a hidden tab with failed attach becomes drawn", async () => {
    const previewAttach = vi
      .fn<() => Promise<{ url: string; title: string; loading: boolean; controlEpoch: number }>>()
      .mockRejectedValueOnce(new Error("transient attach error"))
      .mockResolvedValueOnce({
        url: "about:blank",
        title: "",
        loading: false,
        controlEpoch: 0,
      });
    window.desktopBridge = {
      previewAttach,
      previewSetVisibility: vi.fn(async () => {}),
      previewDetach: vi.fn(async () => {}),
    } as unknown as NonNullable<typeof window.desktopBridge>;

    const tab = {
      ...makeBrowserTab(),
      url: "https://example.com/drawn-recovery",
    };
    const screen = await render(
      <PreviewTabFrame
        tab={tab}
        threadRef={THREAD}
        partition={PARTITION}
        scope={PARTITION}
        isActive={false}
        mode="hidden"
        viewport={tab.viewport}
        zoomFactor={1}
        colorScheme="dark"
      />,
    );
    try {
      const webview = document.querySelector<HTMLElement>(
        `[data-testid="browser-frame-${tab.id}"] webview`,
      )!;
      const controls = wireFakeWebview(webview, { initialId: 89 });
      webview.dispatchEvent(new Event("did-attach"));

      await vi.waitFor(() => expect(previewAttach).toHaveBeenCalledTimes(1));
      expect(controls.loadURL).not.toHaveBeenCalled();

      await screen.rerender(
        <PreviewTabFrame
          tab={tab}
          threadRef={THREAD}
          partition={PARTITION}
          scope={PARTITION}
          isActive={false}
          mode="drawn"
          viewport={tab.viewport}
          zoomFactor={1}
          colorScheme="dark"
        />,
      );

      await vi.waitFor(() => {
        expect(previewAttach).toHaveBeenCalledTimes(2);
        expect(controls.loadURL).toHaveBeenCalledWith("https://example.com/drawn-recovery");
      });
    } finally {
      screen.unmount();
    }
  });

  it("retries previewAttach when a hidden tab becomes drawn while the first attach is still pending", async () => {
    const firstAttach = deferred<{
      url: string;
      title: string;
      loading: boolean;
      controlEpoch: number;
    }>();
    const previewAttach = vi
      .fn<() => Promise<{ url: string; title: string; loading: boolean; controlEpoch: number }>>()
      .mockReturnValueOnce(firstAttach.promise)
      .mockResolvedValueOnce({
        url: "about:blank",
        title: "",
        loading: false,
        controlEpoch: 0,
      });
    window.desktopBridge = {
      previewAttach,
      previewSetVisibility: vi.fn(async () => {}),
      previewDetach: vi.fn(async () => {}),
    } as unknown as NonNullable<typeof window.desktopBridge>;

    const tab = {
      ...makeBrowserTab(),
      url: "https://example.com/drawn-inflight-recovery",
    };
    const screen = await render(
      <PreviewTabFrame
        tab={tab}
        threadRef={THREAD}
        partition={PARTITION}
        scope={PARTITION}
        isActive={false}
        mode="hidden"
        viewport={tab.viewport}
        zoomFactor={1}
        colorScheme="dark"
      />,
    );
    try {
      const webview = document.querySelector<HTMLElement>(
        `[data-testid="browser-frame-${tab.id}"] webview`,
      )!;
      const controls = wireFakeWebview(webview, { initialId: 90 });
      webview.dispatchEvent(new Event("did-attach"));
      await vi.waitFor(() => expect(previewAttach).toHaveBeenCalledTimes(1));

      // Mode becomes drawn before the first attach settles.
      await screen.rerender(
        <PreviewTabFrame
          tab={tab}
          threadRef={THREAD}
          partition={PARTITION}
          scope={PARTITION}
          isActive={false}
          mode="drawn"
          viewport={tab.viewport}
          zoomFactor={1}
          colorScheme="dark"
        />,
      );
      expect(controls.loadURL).not.toHaveBeenCalled();

      firstAttach.reject(new Error("transient attach failure"));
      await vi.waitFor(() => {
        expect(previewAttach).toHaveBeenCalledTimes(2);
        expect(controls.loadURL).toHaveBeenCalledWith(
          "https://example.com/drawn-inflight-recovery",
        );
      });
    } finally {
      screen.unmount();
    }
  });

  it("retries initial loadURL when an async readiness rejection lands after dom-ready", async () => {
    window.desktopBridge = {
      previewAttach: vi.fn(async () => ({
        url: "about:blank",
        title: "",
        loading: false,
        controlEpoch: 0,
      })),
      previewDetach: vi.fn(async () => {}),
    } as unknown as NonNullable<typeof window.desktopBridge>;

    const tab = {
      ...makeBrowserTab(),
      url: "https://example.com/async-retry",
    };
    const screen = await render(
      <PreviewTabFrame
        tab={tab}
        threadRef={THREAD}
        partition={PARTITION}
        scope={PARTITION}
        isActive={true}
        mode="visible"
        viewport={tab.viewport}
        zoomFactor={1}
        colorScheme="dark"
      />,
    );
    try {
      const webview = document.querySelector<HTMLElement>(
        `[data-testid="browser-frame-${tab.id}"] webview`,
      )!;
      const firstLoad = deferred<void>();
      let attempts = 0;
      const controls = wireFakeWebview(webview, {
        initialId: 92,
        loadURLImpl: (url: string) => {
          attempts += 1;
          if (attempts === 1) {
            return firstLoad.promise;
          }
          controls.setCurrentUrl(url);
          return Promise.resolve();
        },
      });

      webview.dispatchEvent(new Event("did-attach"));
      await vi.waitFor(() => expect(controls.loadURL).toHaveBeenCalledTimes(1));

      // dom-ready arrives before the first loadURL promise rejects.
      webview.dispatchEvent(new Event("dom-ready"));
      firstLoad.reject(
        new Error(
          "The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.",
        ),
      );

      await vi.waitFor(() => expect(controls.loadURL).toHaveBeenCalledTimes(2));
      expect(controls.loadURL).toHaveBeenLastCalledWith("https://example.com/async-retry");
    } finally {
      screen.unmount();
    }
  });

  it("closes the tab when its page closes itself, and the panel with the last one", async () => {
    window.desktopBridge = {
      previewAttach: vi.fn(async () => ({
        url: "about:blank",
        title: "",
        loading: false,
        controlEpoch: 0,
      })),
      previewDetach: vi.fn(async () => {}),
    } as unknown as NonNullable<typeof window.desktopBridge>;

    const review = { ...makeBrowserTab(), url: "http://localhost:4100/review" };
    const docs = { ...makeBrowserTab(), url: "https://example.com/docs" };
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [scopedThreadKey(THREAD)]: { open: true, tabs: [review, docs], activeTabId: review.id },
      },
    });
    const panel = () =>
      useBrowserPanelStore.getState().browserStateByThreadKey[scopedThreadKey(THREAD)];
    const screen = await render(
      <>
        {[review, docs].map((tab) => (
          <PreviewTabFrame
            key={tab.id}
            tab={tab}
            threadRef={THREAD}
            partition={PARTITION}
            scope={PARTITION}
            isActive={tab === review}
            mode={tab === review ? "visible" : "hidden"}
            viewport={tab.viewport}
            zoomFactor={1}
            colorScheme="dark"
          />
        ))}
      </>,
    );
    try {
      const closePage = (tabId: string) =>
        document
          .querySelector(`[data-testid="browser-frame-${tabId}"] webview`)!
          .dispatchEvent(new Event("close"));

      closePage(review.id);
      expect(panel()?.tabs.map((tab) => tab.id)).toEqual([docs.id]);
      expect(panel()?.activeTabId).toBe(docs.id);
      expect(panel()?.open).toBe(true);

      closePage(docs.id);
      expect(panel()?.tabs.map((tab) => tab.url)).toEqual([null]);
      expect(panel()?.open).toBe(false);
    } finally {
      screen.unmount();
    }
  });

  it("says when the page didn't load, until one does", async () => {
    window.desktopBridge = {
      previewAttach: vi.fn(async () => ({
        url: "about:blank",
        title: "",
        loading: false,
        controlEpoch: 0,
      })),
      previewDetach: vi.fn(async () => {}),
    } as unknown as NonNullable<typeof window.desktopBridge>;
    const tab = { ...makeBrowserTab(), url: "http://localhost:5173/" };
    const screen = await render(
      <PreviewTabFrame
        tab={tab}
        threadRef={THREAD}
        partition={PARTITION}
        scope={PARTITION}
        isActive={true}
        mode="visible"
        viewport={tab.viewport}
        zoomFactor={1}
        colorScheme="dark"
      />,
    );
    try {
      const webview = document.querySelector<HTMLElement>(
        `[data-testid="browser-frame-${tab.id}"] webview`,
      )!;
      const controls = wireFakeWebview(webview, { initialId: 92 });
      const fail = (errorCode: number, validatedURL: string, isMainFrame = true) =>
        webview.dispatchEvent(
          Object.assign(new Event("did-fail-load"), { errorCode, validatedURL, isMainFrame }),
        );
      const state = screen.getByTestId("browser-page-not-loaded");

      // A frame inside the page, and a load that was stopped, leave the page there.
      fail(-102, "http://localhost:9999/", false);
      fail(-3, "http://localhost:5173/");
      await expect.element(state).not.toBeInTheDocument();

      fail(-102, "http://localhost:5173/");
      await expect.element(state.getByText("http://localhost:5173/")).toBeInTheDocument();
      await expect
        .element(state.getByText(/Start your local server, then try again\.$/))
        .toBeInTheDocument();
      const retry = state.getByRole("button", { name: "Try again" });
      await retry.click();
      expect(controls.reload).toHaveBeenCalledTimes(1);
      webview.dispatchEvent(new Event("did-start-loading"));
      await expect.element(retry).toBeDisabled();
      webview.dispatchEvent(new Event("did-stop-loading"));

      fail(-105, "https://nothing.example/");
      await expect.element(state.getByText("https://nothing.example/")).toBeInTheDocument();
      await expect.element(state.getByText(/^Couldn't find this site\./)).toBeInTheDocument();

      webview.dispatchEvent(new Event("did-navigate"));
      await expect.element(state).not.toBeInTheDocument();
    } finally {
      screen.unmount();
    }
  });

  it("ends an edge resize when the release is missed, and only starts one on the main button", async () => {
    window.desktopBridge = {
      previewAttach: vi.fn(async () => ({
        url: "about:blank",
        title: "",
        loading: false,
        controlEpoch: 0,
      })),
      previewDetach: vi.fn(async () => {}),
    } as unknown as NonNullable<typeof window.desktopBridge>;
    const onResize = vi.fn();
    const tab = { ...makeBrowserTab(), viewport: { width: 200, height: 160 } };
    const screen = await render(
      <div style={{ position: "relative", width: 600, height: 400 }}>
        <PreviewTabFrame
          tab={tab}
          threadRef={THREAD}
          partition={PARTITION}
          scope={PARTITION}
          isActive={true}
          mode="visible"
          viewport={tab.viewport}
          zoomFactor={1}
          colorScheme="dark"
          onResize={onResize}
        />
      </div>,
    );
    try {
      await expect.element(screen.getByTestId("browser-resize-right")).toBeInTheDocument();
      const handle = screen.getByTestId("browser-resize-right").element();
      // The page is laid out once its container has been measured.
      await expect.poll(() => handle.getBoundingClientRect().height).toBe(160);
      const rect = handle.getBoundingClientRect();
      const grip = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      const away = { x: grip.x + 60, y: grip.y };
      const mouse = (
        type: "mouseMoved" | "mousePressed" | "mouseReleased",
        point: typeof grip,
        button: "left" | "right" | "none",
        buttons: number,
      ) =>
        cdp().send("Input.dispatchMouseEvent", { ...point, type, button, buttons, clickCount: 1 });
      // The full-window layer a drag puts up.
      const shield = () => document.querySelector(".fixed.inset-0");

      await mouse("mouseMoved", grip, "none", 0);
      await mouse("mousePressed", grip, "right", 2);
      await mouse("mouseReleased", grip, "right", 0);
      expect(shield()).toBeNull();

      await mouse("mousePressed", grip, "left", 1);
      await expect.poll(shield).not.toBeNull();
      await mouse("mouseMoved", away, "none", 0);
      await expect.poll(shield).toBeNull();
      expect(onResize).not.toHaveBeenCalled();

      await mouse("mouseMoved", grip, "none", 0);
      await mouse("mousePressed", grip, "left", 1);
      await mouse("mouseMoved", away, "left", 1);
      await mouse("mouseReleased", away, "left", 0);
      await expect.poll(() => onResize.mock.lastCall?.[0]).toEqual({ width: 260, height: 160 });
      await expect.poll(shield).toBeNull();
    } finally {
      screen.unmount();
    }
  });

  it("does not overwrite a restored tab title with about:blank", async () => {
    window.desktopBridge = {
      previewAttach: vi.fn(async () => ({
        url: "about:blank",
        title: "",
        loading: false,
        controlEpoch: 0,
      })),
      previewDetach: vi.fn(async () => {}),
    } as unknown as NonNullable<typeof window.desktopBridge>;

    const tab = {
      ...makeBrowserTab(),
      url: "https://supabase.com/dashboard/project/demo",
      title: "Sign In / Providers",
    };
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [scopedThreadKey(THREAD)]: { open: true, tabs: [tab], activeTabId: tab.id },
      },
    });
    const screen = await render(
      <PreviewTabFrame
        tab={tab}
        threadRef={THREAD}
        partition={PARTITION}
        scope={PARTITION}
        isActive={true}
        mode="visible"
        viewport={tab.viewport}
        zoomFactor={1}
        colorScheme="dark"
      />,
    );
    try {
      const webview = document.querySelector<HTMLElement>(
        `[data-testid="browser-frame-${tab.id}"] webview`,
      )!;
      wireFakeWebview(webview, {
        initialId: 91,
        initialUrl: "about:blank",
        initialTitle: "about:blank",
      });

      webview.dispatchEvent(new Event("page-title-updated"));
      const stored =
        useBrowserPanelStore.getState().browserStateByThreadKey[scopedThreadKey(THREAD)]?.tabs[0];
      expect(stored?.title).toBe("Sign In / Providers");
    } finally {
      screen.unmount();
    }
  });
});
