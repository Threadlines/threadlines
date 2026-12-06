import { scopeThreadRef, scopedThreadKey } from "@threadlines/client-runtime";
import {
  type DesktopPreviewBrowserCommand,
  EnvironmentId,
  type ProjectId,
  ThreadId,
} from "@threadlines/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import {
  makeBrowserTab,
  registerPreviewWebview,
  useBrowserPanelStore,
  type PreviewWebviewHandle,
} from "../../browserPanelStore";
import { BrowserPanel } from "./BrowserPanel";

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

  it("handles hard-reload and close-tab guest commands", async () => {
    const tab = { ...makeBrowserTab(), url: "http://localhost:5173/" };
    let emitCommand: ((command: DesktopPreviewBrowserCommand) => void) | null = null;
    const onClose = vi.fn();
    const reloadIgnoringCache = vi.fn();
    window.desktopBridge = {
      setTheme: () => Promise.resolve(),
      previewProfilePartition: () =>
        Promise.resolve({
          partition: `persist:threadlines-preview-${"a".repeat(32)}`,
          scope: `persist:threadlines-preview-${"a".repeat(32)}`,
        }),
      onPreviewBrowserCommand: (listener: (command: DesktopPreviewBrowserCommand) => void) => {
        emitCommand = listener;
        return () => {
          emitCommand = null;
        };
      },
    } as unknown as NonNullable<typeof window.desktopBridge>;

    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [scopedThreadKey(THREAD)]: { open: true, tabs: [tab], activeTabId: tab.id },
      },
    });
    const handle = fakeWebviewHandle(77) as PreviewWebviewHandle & {
      reloadIgnoringCache: () => void;
    };
    handle.reloadIgnoringCache = reloadIgnoringCache;
    registerPreviewWebview(THREAD, tab.id, handle);

    const screen = await render(
      <BrowserPanel threadRef={THREAD} projectId={PROJECT} flexGrow={1} onClose={onClose} />,
    );
    try {
      await vi.waitFor(() => expect(emitCommand).not.toBeNull());
      emitCommand!("hard-reload");
      expect(reloadIgnoringCache).toHaveBeenCalledOnce();

      emitCommand!("close-tab");
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      registerPreviewWebview(THREAD, tab.id, null);
      screen.unmount();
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

  it("opens the diagnostics drawer, filters console/network, previews a body, and attaches to the thread", async () => {
    const tab = { ...makeBrowserTab(), url: "http://localhost:5173/dashboard" };
    let capturingBodies = false;
    let attached = true;
    const controls: string[] = [];
    const onAttachPageErrors = vi.fn();

    window.desktopBridge = {
      setTheme: () => Promise.resolve(),
      previewProfilePartition: () =>
        Promise.resolve({
          partition: `persist:threadlines-preview-${"a".repeat(32)}`,
          scope: `persist:threadlines-preview-${"a".repeat(32)}`,
        }),
      previewDiagnostics: vi.fn(async () => ({
        attached,
        capturingBodies,
        console: [
          { level: "info", text: "App mounted", at: "2026-01-01T10:00:00.000Z" },
          { level: "error", text: "TypeError: cannot read foo", at: "2026-01-01T10:00:01.000Z" },
        ],
        requests: [
          {
            requestId: "req-1",
            method: "GET",
            url: "http://localhost:5173/api/health",
            resourceType: "Fetch",
            status: 200,
            statusText: "OK",
            mimeType: "application/json",
            durationMs: 14,
            encodedBytes: 120,
            errorText: null,
            at: "2026-01-01T10:00:00.000Z",
            bodyAvailable: false,
          },
          {
            requestId: "req-2",
            method: "POST",
            url: "http://localhost:5173/api/orders",
            resourceType: "Fetch",
            status: 500,
            statusText: "Internal Server Error",
            mimeType: "application/json",
            durationMs: 42,
            encodedBytes: 256,
            errorText: null,
            at: "2026-01-01T10:00:01.000Z",
            bodyAvailable: true,
          },
        ],
      })),
      previewDiagnosticsControl: vi.fn(async (input: { action: string }) => {
        controls.push(input.action);
        if (input.action === "enable-bodies") capturingBodies = true;
        if (input.action === "disable-bodies") capturingBodies = false;
      }),
      previewNetworkBody: vi.fn(async () => ({
        ok: true as const,
        body: '{"message":"Database timeout"}',
        truncated: false,
        mimeType: "application/json",
        bytes: 30,
      })),
    } as unknown as NonNullable<typeof window.desktopBridge>;

    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [scopedThreadKey(THREAD)]: { open: true, tabs: [tab], activeTabId: tab.id },
      },
    });
    registerPreviewWebview(THREAD, tab.id, fakeWebviewHandle(88));

    const screen = await render(
      <BrowserPanel
        threadRef={THREAD}
        projectId={PROJECT}
        flexGrow={1}
        onClose={() => {}}
        onAttachPageErrors={onAttachPageErrors}
      />,
    );
    try {
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-toggle-diagnostics"]')!
        .click();
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="browser-diagnostics-drawer"]')).not.toBeNull(),
      );
      await vi.waitFor(() =>
        expect(document.body.textContent).toContain("TypeError: cannot read foo"),
      );

      // Filter Console to Errors only and attach the single error entry.
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-diagnostics-errors-only"]')!
        .click();
      await vi.waitFor(() => expect(document.body.textContent).not.toContain("App mounted"));
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-diagnostics-attach-console-1"]')!
        .click();
      expect(onAttachPageErrors).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "console-error.txt",
          text: expect.stringContaining("TypeError: cannot read foo"),
        }),
        scopedThreadKey(THREAD),
      );

      // Switch to Network, toggle Bodies capture, expand failed request, preview body, and attach.
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-diagnostics-tab-network"]')!
        .click();
      await vi.waitFor(() =>
        expect(
          document.querySelector('[data-testid="browser-diagnostics-request-req-2"]'),
        ).not.toBeNull(),
      );
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-diagnostics-capture-bodies"]')!
        .click();
      await vi.waitFor(() => expect(controls).toContain("enable-bodies"));

      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-diagnostics-request-req-2"]')!
        .click();
      await vi.waitFor(() =>
        expect(
          document.querySelector('[data-testid="browser-diagnostics-preview-body-req-2"]'),
        ).not.toBeNull(),
      );
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-diagnostics-preview-body-req-2"]')!
        .click();
      await vi.waitFor(() =>
        expect(
          document.querySelector('[data-testid="browser-diagnostics-body-req-2"]')?.textContent,
        ).toContain("Database timeout"),
      );

      document
        .querySelector<HTMLButtonElement>(
          '[data-testid="browser-diagnostics-attach-network-req-2"]',
        )!
        .click();
      expect(onAttachPageErrors).toHaveBeenLastCalledWith(
        expect.objectContaining({
          name: "network-req-2.txt",
          text: expect.stringContaining("Database timeout"),
        }),
        scopedThreadKey(THREAD),
      );

      // Verify DevTools-open notice appears when detached.
      attached = false;
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-diagnostics-clear"]')!
        .click();
      await vi.waitFor(() =>
        expect(
          document.querySelector('[data-testid="browser-diagnostics-detached-notice"]'),
        ).not.toBeNull(),
      );

      // Close drawer cleanly.
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-diagnostics-close"]')!
        .click();
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="browser-diagnostics-drawer"]')).toBeNull(),
      );
    } finally {
      registerPreviewWebview(THREAD, tab.id, null);
      screen.unmount();
    }
  });
});
