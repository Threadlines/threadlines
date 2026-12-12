import { scopeThreadRef, scopedThreadKey } from "@threadlines/client-runtime";
import {
  type DesktopPreviewBrowserCommand,
  type DesktopPreviewPermissionPromptRequest,
  type EnvironmentApi,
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
import { useAgentRecordingStore } from "./agentRecordingStore";
import { BrowserPanel } from "./BrowserPanel";
import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { useBrowserLiveStore } from "../../browserLiveStore";
import {
  markThreadBrowserReleased,
  registerEnvironmentBrowserHost,
  resetBrowserHostClaimForTests,
} from "./browserHostClaim";
import { useBrowserPermissionStore } from "./browserPermissionStore";
import { useActiveBrowserRecordingStore } from "./browserRecorder";
import { useBrowserVisualDiffStore } from "./BrowserVisualDiff";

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

  it("pins before/after visual diff, shows named room agent badge, handles loopback permission prompts, and starts/discards flow recording", async () => {
    const TINY_PNG =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const tab = {
      ...makeBrowserTab(),
      url: "http://localhost:5173/app",
      title: "App",
      faviconUrl: TINY_PNG,
    };
    let emitPermission: ((req: DesktopPreviewPermissionPromptRequest) => void) | null = null;
    const resolvePermission = vi.fn(() => Promise.resolve());
    const startFlow = vi.fn(() => Promise.resolve());
    const stopFlow = vi.fn(() =>
      Promise.resolve({
        startedAt: "2026-12-06T14:00:00.000Z",
        durationMs: 1000,
        initialUrl: "http://localhost:5173/app",
        events: [],
        consoleErrors: [],
        networkFailures: [],
        truncated: false,
      }),
    );
    const onScreenshot = vi.fn(() => true);

    window.desktopBridge = {
      setTheme: () => Promise.resolve(),
      previewProfilePartition: () =>
        Promise.resolve({
          partition: `persist:threadlines-preview-${"a".repeat(32)}`,
          scope: `persist:threadlines-preview-${"a".repeat(32)}`,
        }),
      previewScreenshot: vi.fn(() =>
        Promise.resolve({ dataUrl: TINY_PNG, width: 800, height: 600 }),
      ),
      onPreviewPermissionPrompt: (
        listener: (req: DesktopPreviewPermissionPromptRequest) => void,
      ) => {
        emitPermission = listener;
        return () => {
          emitPermission = null;
        };
      },
      onPreviewPermissionPromptDismiss: () => () => {},
      resolvePreviewPermissionPrompt: resolvePermission,
      previewStartFlowRecording: startFlow,
      previewStopFlowRecording: stopFlow,
    } as unknown as NonNullable<typeof window.desktopBridge>;

    const overlayHost = document.createElement("div");
    document.body.appendChild(overlayHost);
    useBrowserLiveStore.getState().setOverlayElement(overlayHost);
    useBrowserVisualDiffStore.setState({ pinnedByKey: {} });
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [scopedThreadKey(THREAD)]: { open: true, tabs: [tab], activeTabId: tab.id },
      },
      browserOwnershipByThreadKey: {
        [scopedThreadKey(THREAD)]: {
          openedBy: "user",
          userControlled: true,
          agentOwnerByTabId: { [tab.id]: "agent-astra" },
        },
      },
      agentStateByThreadKey: {
        [scopedThreadKey(THREAD)]: {
          tabId: tab.id,
          pointByTabId: {},
          activity: { phase: "running", verb: "clicked", detail: "Save", sequence: 1 },
          agentsById: {
            "agent-astra": {
              tabId: tab.id,
              label: "Astra",
              activity: { phase: "running", verb: "clicked", detail: "Save", sequence: 1 },
            },
          },
        },
      },
    });
    registerPreviewWebview(THREAD, tab.id, fakeWebviewHandle(310));

    const screen = await render(
      <BrowserPanel
        threadRef={THREAD}
        projectId={PROJECT}
        flexGrow={1}
        onClose={() => {}}
        onScreenshot={onScreenshot}
      />,
    );
    try {
      // Tab strip preserves site favicon AND renders the named room agent badge.
      const tabEl = document.querySelector(`[data-testid="browser-tab-${tab.id}"]`)!;
      expect(tabEl.querySelector("img")).not.toBeNull();
      expect(
        tabEl.querySelector(`[data-testid="browser-tab-agent-${tab.id}"]`)?.textContent,
      ).toContain("Astra");
      expect(document.querySelector('[data-testid="agent-activity-line"]')?.textContent).toContain(
        "Astra",
      );

      // Loopback permission bar appears and resolves Allow for site.
      await vi.waitFor(() => expect(emitPermission).not.toBeNull());
      emitPermission!({
        requestId: "perm-1",
        webContentsId: 310,
        origin: "http://localhost:5173",
        permission: "media",
        mediaTypes: ["audio", "video"],
      });
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="browser-permission-bar"]')).not.toBeNull(),
      );
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-permission-allow-site"]')!
        .click();
      expect(resolvePermission).toHaveBeenCalledWith({
        requestId: "perm-1",
        decision: "allow-site",
      });

      // Pin before capture via overflow menu -> visual diff bar -> compare -> attach pair.
      document.querySelector<HTMLButtonElement>('[data-testid="browser-overflow"]')!.click();
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="browser-pin-before"]')).not.toBeNull(),
      );
      document.querySelector<HTMLElement>('[data-testid="browser-pin-before"]')!.click();
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="browser-visual-diff-bar"]')).not.toBeNull(),
      );
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-visual-diff-compare"]')!
        .click();
      await vi.waitFor(() =>
        expect(
          overlayHost.querySelector('[data-testid="browser-visual-diff-overlay"]'),
        ).not.toBeNull(),
      );
      overlayHost
        .querySelector<HTMLButtonElement>('[data-testid="browser-visual-diff-mode-split"]')!
        .click();
      overlayHost
        .querySelector<HTMLButtonElement>('[data-testid="browser-visual-diff-overlay-attach"]')!
        .click();
      await vi.waitFor(() => expect(onScreenshot).toHaveBeenCalledTimes(2));
      expect(onScreenshot).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ name: "before-localhost-5173.png" }),
        scopedThreadKey(THREAD),
      );
      expect(onScreenshot).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ name: "after-localhost-5173.png" }),
        scopedThreadKey(THREAD),
      );

      const cancel = vi.fn();
      const remove = useAgentRecordingStore
        .getState()
        .register(scopedThreadKey(THREAD), tab.id, cancel);
      try {
        await vi.waitFor(() => expect(document.body.textContent).toContain("Agent recording App"));
        const discard = Array.from(document.querySelectorAll("button")).find(
          (button) => button.textContent === "Discard",
        );
        discard?.click();
        expect(cancel).toHaveBeenCalledOnce();
        expect(stopFlow).not.toHaveBeenCalled();
      } finally {
        remove();
      }

      // Start and discard flow recording cleanly.
      document.querySelector<HTMLButtonElement>('[data-testid="browser-overflow"]')!.click();
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="browser-record-flow"]')).not.toBeNull(),
      );
      document.querySelector<HTMLElement>('[data-testid="browser-record-flow"]')!.click();
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="browser-recording-bar"]')).not.toBeNull(),
      );
      expect(startFlow).toHaveBeenCalledWith({ webContentsId: 310 });
      document
        .querySelector<HTMLButtonElement>('[data-testid="browser-recording-discard"]')!
        .click();
      await vi.waitFor(() =>
        expect(document.querySelector('[data-testid="browser-recording-bar"]')).toBeNull(),
      );
      expect(stopFlow).toHaveBeenCalledWith({ webContentsId: 310 });
    } finally {
      useBrowserLiveStore.getState().setOverlayElement(null);
      useBrowserVisualDiffStore.setState({ pinnedByKey: {} });
      overlayHost.remove();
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

  it("re-claims an already-mounted panel on pointer interaction after release", async () => {
    const claim = vi.fn(async () => undefined);
    __setEnvironmentApiOverrideForTests(ENVIRONMENT, {
      previewAutomation: { claim },
    } as unknown as EnvironmentApi);
    registerEnvironmentBrowserHost(ENVIRONMENT, {
      hostId: "client:mac",
      clientHosts: true,
      presence: true,
    });
    window.desktopBridge = {
      setTheme: () => Promise.resolve(),
      getSystemIdleMs: vi.fn(async () => 0),
      previewProfilePartition: () =>
        Promise.resolve({
          partition: `persist:threadlines-preview-${"a".repeat(32)}`,
          scope: `persist:threadlines-preview-${"a".repeat(32)}`,
        }),
    } as unknown as NonNullable<typeof window.desktopBridge>;

    const tab = { ...makeBrowserTab(), url: "https://example.com/" };
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [scopedThreadKey(THREAD)]: { open: true, tabs: [tab], activeTabId: tab.id },
      },
    });

    const screen = await render(
      <BrowserPanel threadRef={THREAD} projectId={PROJECT} flexGrow={1} onClose={() => {}} />,
    );
    try {
      await vi.waitFor(() => expect(claim).toHaveBeenCalledTimes(1));

      const panel = document.querySelector<HTMLElement>('[data-testid="browser-panel"]')!;
      // Clicking while already owned does not send redundant claims.
      panel.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      await Promise.resolve();
      expect(claim).toHaveBeenCalledTimes(1);

      // Another computer took the thread; clicking inside the already-open panel re-claims it.
      markThreadBrowserReleased(THREAD);
      panel.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      await vi.waitFor(() => expect(claim).toHaveBeenCalledTimes(2));
      expect(claim).toHaveBeenLastCalledWith({
        hostId: "client:mac",
        threadId: THREAD.threadId,
        idleMs: 0,
      });
    } finally {
      screen.unmount();
    }
  });
});
