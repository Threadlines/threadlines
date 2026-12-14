import { EnvironmentId, ProjectId, ThreadId, type ScopedThreadRef } from "@threadlines/contracts";
import { scopedThreadKey } from "@threadlines/client-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { useBrowserLiveStore } from "../../browserLiveStore";
import {
  registerPreviewWebview,
  useBrowserPanelStore,
  type PreviewWebviewHandle,
} from "../../browserPanelStore";
import {
  beginAgentWork,
  hasLifecycleWork,
  notePageHidden,
  notePageRendererGone,
  resetBrowserLifecycleForTests,
  runBrowserLifecycleCheck,
} from "./browserLifecycle";
import { LIFECYCLE_LIMITS } from "./browserLifecyclePlan";
import { RESPONSIVE_VIEWPORT } from "./pageSizes";

const THREAD_REF: ScopedThreadRef = {
  environmentId: EnvironmentId.make("env-local"),
  threadId: ThreadId.make("thread-browser-lifecycle"),
};
const PROJECT_ID = ProjectId.make("project-browser-lifecycle");
const TAB_ID = "tab-1";
const WEB_CONTENTS_ID = 4201;

function resetStores(): void {
  resetBrowserLifecycleForTests();
  registerPreviewWebview(THREAD_REF, TAB_ID, null);
  useBrowserLiveStore.setState({
    liveByThreadKey: {},
    shownThreadKey: null,
    slotSize: null,
    pageStateByThreadKey: {},
    navStateByThreadKey: {},
    overlayElement: null,
  });
  useBrowserPanelStore.setState({
    browserStateByThreadKey: {},
    pendingApprovalsByThreadKey: {},
  });
}

function mountHiddenTab(options: { readonly evicted?: boolean } = {}): void {
  const key = scopedThreadKey(THREAD_REF);
  useBrowserLiveStore.getState().ensureLive(THREAD_REF, PROJECT_ID);
  useBrowserLiveStore.getState().setShown(null);
  if (options.evicted) {
    useBrowserLiveStore.getState().setPageState(THREAD_REF, TAB_ID, { evicted: true });
  }
  useBrowserPanelStore.setState({
    browserStateByThreadKey: {
      [key]: {
        open: true,
        activeTabId: TAB_ID,
        tabs: [
          {
            id: TAB_ID,
            url: "https://example.com",
            title: "Example",
            faviconUrl: null,
            viewport: RESPONSIVE_VIEWPORT,
            zoomFactor: 1,
          },
        ],
      },
    },
  });
  registerPreviewWebview(THREAD_REF, TAB_ID, {
    getWebContentsId: () => WEB_CONTENTS_ID,
  } as unknown as PreviewWebviewHandle);
}

describe("browserLifecycle", () => {
  const originalWindow = globalThis.window;

  beforeEach(() => {
    resetStores();
  });

  afterEach(() => {
    resetStores();
    vi.restoreAllMocks();
    if (originalWindow === undefined) {
      Reflect.deleteProperty(globalThis, "window");
    } else {
      Object.defineProperty(globalThis, "window", {
        value: originalWindow,
        configurable: true,
        writable: true,
      });
    }
  });

  it("ignores evicted hidden tabs in hasLifecycleWork", () => {
    mountHiddenTab({ evicted: false });
    expect(hasLifecycleWork()).toBe(true);

    useBrowserLiveStore.getState().setPageState(THREAD_REF, TAB_ID, { evicted: true });
    expect(hasLifecycleWork()).toBe(false);
  });

  it("avoids duplicate freeze IPC on transition ticks and skips steady-state reconciliation when desktop matches", async () => {
    let desktopState: "active" | "working" | "background" | "frozen" = "active";
    const previewSetLifecycle = vi.fn(
      async (input: {
        readonly webContentsId: number;
        readonly state: "active" | "working" | "background" | "frozen";
      }) => {
        desktopState = input.state;
      },
    );
    const previewMemory = vi.fn(async () => ({
      processes: [{ pid: 99, workingSetKb: 50_000, webContentsIds: [WEB_CONTENTS_ID] }],
      lifecycles: [{ webContentsId: WEB_CONTENTS_ID, state: desktopState }],
    }));

    Object.defineProperty(globalThis, "window", {
      value: {
        desktopBridge: {
          previewMemory,
          previewSetLifecycle,
        },
      },
      configurable: true,
      writable: true,
    });

    const baseNow = 10 * 60 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(baseNow);
    mountHiddenTab();
    notePageHidden(THREAD_REF, TAB_ID);
    await Promise.resolve();
    expect(previewSetLifecycle).toHaveBeenCalledTimes(1);
    expect(previewSetLifecycle).toHaveBeenLastCalledWith({
      webContentsId: WEB_CONTENTS_ID,
      state: "background",
    });

    // Transition pass (background -> frozen): memory snapshot initially reported
    // "background", so reconciliation must not emit a duplicate "frozen" IPC.
    previewSetLifecycle.mockClear();
    const freezeNow = baseNow + LIFECYCLE_LIMITS.freezeAfterMs + 1_000;
    await runBrowserLifecycleCheck(freezeNow);
    expect(previewSetLifecycle).toHaveBeenCalledTimes(1);
    expect(previewSetLifecycle).toHaveBeenLastCalledWith({
      webContentsId: WEB_CONTENTS_ID,
      state: "frozen",
    });

    // Steady-state pass: desktop already reports "frozen", so zero lifecycle IPCs fire.
    previewSetLifecycle.mockClear();
    await runBrowserLifecycleCheck(freezeNow + 60_000);
    expect(previewSetLifecycle).toHaveBeenCalledTimes(0);

    // Drift recovery: if desktop dropped back to "active" (for example after a
    // hidden theme command or debugger detach), reconciliation re-freezes it once.
    desktopState = "active";
    await runBrowserLifecycleCheck(freezeNow + 120_000);
    expect(previewSetLifecycle).toHaveBeenCalledTimes(1);
    expect(previewSetLifecycle).toHaveBeenLastCalledWith({
      webContentsId: WEB_CONTENTS_ID,
      state: "frozen",
    });
  });

  it("re-applies working state after a renderer crash invalidates or drifts desktop throttling", async () => {
    let desktopState: "active" | "working" | "background" | "frozen" = "active";
    const previewSetLifecycle = vi.fn(
      async (input: {
        readonly webContentsId: number;
        readonly state: "active" | "working" | "background" | "frozen";
      }) => {
        desktopState = input.state;
      },
    );
    const previewMemory = vi.fn(async () => ({
      processes: [{ pid: 99, workingSetKb: 50_000, webContentsIds: [WEB_CONTENTS_ID] }],
      lifecycles: [{ webContentsId: WEB_CONTENTS_ID, state: desktopState }],
    }));

    Object.defineProperty(globalThis, "window", {
      value: {
        desktopBridge: {
          previewMemory,
          previewSetLifecycle,
        },
      },
      configurable: true,
      writable: true,
    });

    const baseNow = 10 * 60 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(baseNow);
    mountHiddenTab();
    // Mark drawn so beginAgentWork does not wait for requestAnimationFrame in node.
    useBrowserLiveStore.getState().setPageState(THREAD_REF, TAB_ID, { drawn: true });

    const endFirst = await beginAgentWork(THREAD_REF, TAB_ID);
    expect(previewSetLifecycle).toHaveBeenCalledTimes(1);
    expect(previewSetLifecycle).toHaveBeenLastCalledWith({
      webContentsId: WEB_CONTENTS_ID,
      state: "working",
    });

    // If desktop lost `working` state (e.g. renderer crashed), reconciliation re-asserts it.
    previewSetLifecycle.mockClear();
    desktopState = "active";
    await runBrowserLifecycleCheck(baseNow + 5_000);
    expect(previewSetLifecycle).toHaveBeenCalledTimes(1);
    expect(previewSetLifecycle).toHaveBeenLastCalledWith({
      webContentsId: WEB_CONTENTS_ID,
      state: "working",
    });

    // When PreviewTabFrame handles `render-process-gone`, notePageRendererGone
    // clears web state so an immediate resume re-sends `working` without waiting.
    endFirst();
    previewSetLifecycle.mockClear();
    desktopState = "active";
    notePageRendererGone(THREAD_REF, TAB_ID);
    const endSecond = await beginAgentWork(THREAD_REF, TAB_ID);
    expect(previewSetLifecycle).toHaveBeenCalledTimes(1);
    expect(previewSetLifecycle).toHaveBeenLastCalledWith({
      webContentsId: WEB_CONTENTS_ID,
      state: "working",
    });
    endSecond();
  });
});
