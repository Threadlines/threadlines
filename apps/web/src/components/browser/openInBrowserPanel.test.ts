import { scopeThreadRef, scopedThreadKey } from "@threadlines/client-runtime";
import { EnvironmentId, ProjectId, ThreadId, type ProjectKind } from "@threadlines/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  registerPreviewWebview,
  resetPreviewWebviewsForTests,
  selectActiveTab,
  selectThreadBrowserState,
  useBrowserPanelStore,
} from "../../browserPanelStore";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStore, type EnvironmentState } from "../../store";
import type { Project, ThreadShell } from "../../types";
import {
  isPlainPrimaryClick,
  openTabForPage,
  openUrlInBrowserPanel,
  webLinkClickTarget,
} from "./openInBrowserPanel";

const ENVIRONMENT_ID = EnvironmentId.make("environment-open-in-browser");
const THREAD_ID = ThreadId.make("thread-open-in-browser");
const PROJECT_ID = ProjectId.make("project-open-in-browser");
const THREAD_REF = scopeThreadRef(ENVIRONMENT_ID, THREAD_ID);

function seedThread(options: { readonly projectKind: ProjectKind | null }): void {
  const projectById =
    options.projectKind === null
      ? {}
      : {
          [PROJECT_ID]: {
            id: PROJECT_ID,
            environmentId: ENVIRONMENT_ID,
            kind: options.projectKind,
            name: "Project",
            cwd: "/repo",
          } satisfies Partial<Project>,
        };
  const environmentState = {
    projectIds: options.projectKind === null ? [] : [PROJECT_ID],
    projectById,
    threadShellById: {
      [THREAD_ID]: { id: THREAD_ID, environmentId: ENVIRONMENT_ID, projectId: PROJECT_ID },
    } as Record<ThreadId, Partial<ThreadShell>>,
  } as unknown as EnvironmentState;

  useStore.setState({
    activeEnvironmentId: ENVIRONMENT_ID,
    environmentStateById: { [ENVIRONMENT_ID]: environmentState },
  });
}

function panelState() {
  return selectThreadBrowserState(
    useBrowserPanelStore.getState().browserStateByThreadKey,
    THREAD_REF,
  );
}

describe("openUrlInBrowserPanel", () => {
  beforeEach(() => {
    useStore.setState({ activeEnvironmentId: null, environmentStateById: {} });
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {},
      browserOwnershipByThreadKey: {},
      visitedUrls: [],
    });
    useComposerDraftStore.setState({ draftThreadsByThreadKey: {} });
    resetPreviewWebviewsForTests();
  });

  afterEach(() => {
    resetPreviewWebviewsForTests();
    vi.unstubAllGlobals();
  });

  it("opens the panel and loads the page into the blank tab already there", () => {
    seedThread({ projectKind: "workspace" });

    expect(openUrlInBrowserPanel(THREAD_REF, "localhost:5173")).toBe(true);

    const panel = panelState();
    expect(panel.open).toBe(true);
    expect(panel.tabs).toHaveLength(1);
    expect(selectActiveTab(panel)?.url).toBe("http://localhost:5173/");
  });

  it("gives a second link its own tab rather than replacing the page in front of you", () => {
    seedThread({ projectKind: "workspace" });
    openUrlInBrowserPanel(THREAD_REF, "localhost:5173");

    expect(openUrlInBrowserPanel(THREAD_REF, "http://localhost:3000/docs")).toBe(true);

    const panel = panelState();
    expect(panel.tabs).toHaveLength(2);
    expect(panel.tabs[0]?.url).toBe("http://localhost:5173/");
    expect(selectActiveTab(panel)?.url).toBe("http://localhost:3000/docs");
  });

  it("arms an attached guest with the approved host before loading it", () => {
    seedThread({ projectKind: "workspace" });
    useBrowserPanelStore.getState().setBrowserOpen(THREAD_REF, true);
    const tab = selectActiveTab(panelState())!;
    const order: string[] = [];
    const previewSetNavigationPolicy = vi.fn(async () => {
      order.push("policy");
    });
    vi.stubGlobal("window", {
      desktopBridge: {
        previewSetNavigationPolicy,
        updateClientSettings: vi.fn(async (patch: object) => patch),
        onClientSettingsChanged: () => () => undefined,
      },
    });
    registerPreviewWebview(THREAD_REF, tab.id, {
      getWebContentsId: () => 42,
      loadURL: async () => {
        order.push("load");
      },
      getBoundingClientRect: () => ({}) as DOMRect,
    });

    expect(openUrlInBrowserPanel(THREAD_REF, "https://example.com/docs")).toBe(true);
    expect(previewSetNavigationPolicy).toHaveBeenCalledWith({
      webContentsId: 42,
      approvedDomains: expect.arrayContaining(["example.com"]),
      allowAll: false,
      trustedCertificates: [],
    });
    expect(order).toEqual(["policy", "load"]);
  });

  it("intercepts only an unmodified primary click", () => {
    const click = {
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
    };
    expect(isPlainPrimaryClick(click)).toBe(true);
    expect(isPlainPrimaryClick({ ...click, button: 1 })).toBe(false);
    expect(isPlainPrimaryClick({ ...click, ctrlKey: true })).toBe(false);
    expect(isPlainPrimaryClick({ ...click, shiftKey: true })).toBe(false);
  });

  it("sends the plain click where the user chose and Cmd or Ctrl to the other place", () => {
    const click = {
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
    };
    expect(webLinkClickTarget(click, "browser-panel")).toBe("browser-panel");
    expect(webLinkClickTarget(click, "external")).toBe("external");
    expect(webLinkClickTarget({ ...click, metaKey: true }, "browser-panel")).toBe("external");
    expect(webLinkClickTarget({ ...click, metaKey: true }, "external")).toBe("browser-panel");
    expect(webLinkClickTarget({ ...click, ctrlKey: true }, "external")).toBe("browser-panel");
    // Middle clicks and other modifiers stay the anchor's, whatever the choice.
    expect(webLinkClickTarget({ ...click, button: 1 }, "external")).toBeNull();
    expect(webLinkClickTarget({ ...click, shiftKey: true }, "browser-panel")).toBeNull();
  });

  it("opens links from general chat threads in their browser panel", () => {
    seedThread({ projectKind: "general-chat" });

    expect(openUrlInBrowserPanel(THREAD_REF, "localhost:5173")).toBe(true);
    expect(panelState().open).toBe(true);
    expect(panelState().tabs[0]?.url).toBe("http://localhost:5173/");
  });

  it("does nothing until the thread's project is known", () => {
    expect(openUrlInBrowserPanel(THREAD_REF, "localhost:5173")).toBe(false);
    expect(useBrowserPanelStore.getState().browserStateByThreadKey).toEqual({});
  });

  it("waits for project metadata instead of briefly treating general chat as a workspace", () => {
    seedThread({ projectKind: "workspace" });
    useStore.setState((state) => ({
      environmentStateById: {
        ...state.environmentStateById,
        [ENVIRONMENT_ID]: {
          ...state.environmentStateById[ENVIRONMENT_ID]!,
          projectById: {},
        },
      },
    }));

    expect(openUrlInBrowserPanel(THREAD_REF, "localhost:5173")).toBe(false);
    expect(useBrowserPanelStore.getState().browserStateByThreadKey).toEqual({});
  });

  it("opens links from a pre-send draft thread in its project browser", () => {
    seedThread({ projectKind: "workspace" });
    useStore.setState((state) => ({
      environmentStateById: {
        ...state.environmentStateById,
        [ENVIRONMENT_ID]: {
          ...state.environmentStateById[ENVIRONMENT_ID]!,
          threadShellById: {},
        },
      },
    }));
    useComposerDraftStore.setState({
      draftThreadsByThreadKey: {
        draft: {
          threadId: THREAD_ID,
          environmentId: ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          logicalProjectKey: "draft-project",
          createdAt: "2026-07-28T00:00:00.000Z",
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          envMode: "local",
        },
      },
    });

    expect(openUrlInBrowserPanel(THREAD_REF, "localhost:5173")).toBe(true);
    expect(panelState().open).toBe(true);
  });

  it("refuses an address the browser cannot load", () => {
    seedThread({ projectKind: "workspace" });

    expect(openUrlInBrowserPanel(THREAD_REF, "mailto:someone@example.com")).toBe(false);
    expect(useBrowserPanelStore.getState().browserStateByThreadKey).toEqual({});
  });
});

describe("openTabForPage", () => {
  beforeEach(() => {
    useStore.setState({ activeEnvironmentId: null, environmentStateById: {} });
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {},
      browserOwnershipByThreadKey: {},
      pendingApprovalsByThreadKey: {},
      visitedUrls: [],
    });
    seedThread({ projectKind: "workspace" });
    openUrlInBrowserPanel(THREAD_REF, "localhost:5173");
  });

  const pageAsks = (input: { openerTabId: string; url: string; background: boolean }) =>
    openTabForPage({ threadRef: THREAD_REF, projectId: PROJECT_ID, ...input });

  it("opens beside the page, in front only when that page is in front", () => {
    const opener = selectActiveTab(panelState())!.id;

    pageAsks({ openerTabId: opener, url: "http://localhost:5173/docs", background: true });
    expect(selectActiveTab(panelState())?.id).toBe(opener);

    pageAsks({ openerTabId: opener, url: "http://localhost:5173/help", background: false });
    const helpTab = selectActiveTab(panelState())!;
    expect(helpTab.url).toBe("http://localhost:5173/help");
    expect(panelState().tabs.map((tab) => tab.url)).toEqual([
      "http://localhost:5173/",
      "http://localhost:5173/docs",
      "http://localhost:5173/help",
    ]);

    // A page that is not in front, as an agent's often is, opens behind.
    pageAsks({ openerTabId: opener, url: "http://localhost:5173/faq", background: false });
    expect(selectActiveTab(panelState())?.id).toBe(helpTab.id);
  });

  it("stops opening tabs for pages once they have filled the strip", () => {
    const opener = selectActiveTab(panelState())!.id;
    for (let index = 0; index < 25; index += 1) {
      pageAsks({ openerTabId: opener, url: `http://localhost:5173/${index}`, background: true });
    }

    expect(panelState().tabs).toHaveLength(21);
    // The user's own tabs are theirs to open.
    useBrowserPanelStore.getState().openTab(THREAD_REF);
    expect(panelState().tabs).toHaveLength(22);
  });

  it("counts tabs waiting on a site question against the same limit", () => {
    const opener = selectActiveTab(panelState())!.id;
    for (let index = 0; index < 25; index += 1) {
      pageAsks({ openerTabId: opener, url: `https://shop.example.org/${index}`, background: true });
    }

    const questions =
      useBrowserPanelStore.getState().pendingApprovalsByThreadKey[scopedThreadKey(THREAD_REF)] ??
      [];
    expect(questions).toHaveLength(20);
  });

  it("asks before a page opens a site the project has not allowed", () => {
    const opener = selectActiveTab(panelState())!.id;

    pageAsks({ openerTabId: opener, url: "https://shop.example.org/pricing", background: false });

    expect(panelState().tabs).toHaveLength(1);
    const [question] =
      useBrowserPanelStore.getState().pendingApprovalsByThreadKey[scopedThreadKey(THREAD_REF)] ??
      [];
    expect(question).toMatchObject({
      host: "shop.example.org",
      url: "https://shop.example.org/pricing",
      source: "page",
      fromHost: "localhost",
      tabId: opener,
      newTab: { background: false },
    });
  });
});
