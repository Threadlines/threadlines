import { scopeThreadRef, scopedThreadKey } from "@threadlines/client-runtime";
import { EnvironmentId, ThreadId } from "@threadlines/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  makeBrowserTab,
  nextActiveTabId,
  selectThreadBrowserState,
  steppedZoom,
  useBrowserPanelStore,
  waitForPreviewWebview,
  type BrowserTab,
} from "./browserPanelStore";

const THREAD_REF = scopeThreadRef(
  EnvironmentId.make("environment-browser-store"),
  ThreadId.make("thread-browser-store"),
);

function tabs(count: number): BrowserTab[] {
  return Array.from({ length: count }, () => makeBrowserTab());
}

describe("nextActiveTabId", () => {
  it("keeps the active tab when a different one closes", () => {
    const [a, b, c] = tabs(3) as [BrowserTab, BrowserTab, BrowserTab];

    expect(nextActiveTabId([a, b, c], a.id, b.id)).toBe(b.id);
  });

  it("walks right when the active tab closes", () => {
    const [a, b, c] = tabs(3) as [BrowserTab, BrowserTab, BrowserTab];

    expect(nextActiveTabId([a, b, c], b.id, b.id)).toBe(c.id);
  });

  it("falls back to the left at the end of the strip", () => {
    const [a, b, c] = tabs(3) as [BrowserTab, BrowserTab, BrowserTab];

    expect(nextActiveTabId([a, b, c], c.id, c.id)).toBe(b.id);
  });

  it("reports nothing left when the last tab closes", () => {
    const [only] = tabs(1) as [BrowserTab];

    expect(nextActiveTabId([only], only.id, only.id)).toBeNull();
  });
});

describe("background tabs", () => {
  beforeEach(() => {
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {},
      browserOwnershipByThreadKey: {},
    });
  });

  it("creates a live tab without changing the user's active tab", () => {
    const store = useBrowserPanelStore.getState();
    const original = selectThreadBrowserState(store.browserStateByThreadKey, THREAD_REF);
    const openedId = store.openTabWithUrl(THREAD_REF, "http://localhost:5173/", false);
    const next = selectThreadBrowserState(
      useBrowserPanelStore.getState().browserStateByThreadKey,
      THREAD_REF,
    );

    expect(next.activeTabId).toBe(original.activeTabId);
    expect(next.tabs.find((tab) => tab.id === openedId)?.url).toBe("http://localhost:5173/");
  });

  it("shows an agent background tab when the agent opened a closed browser", () => {
    const store = useBrowserPanelStore.getState();

    store.openBrowserForAgent(THREAD_REF, "agent-a");
    const openedId = store.openAgentTab(THREAD_REF, "agent-a", {
      url: "http://localhost:5173/",
      background: true,
    });

    const next = selectThreadBrowserState(
      useBrowserPanelStore.getState().browserStateByThreadKey,
      THREAD_REF,
    );
    expect(next.open).toBe(true);
    expect(next.activeTabId).toBe(openedId);
    expect(next.tabs).toHaveLength(1);
    expect(next.tabs[0]?.url).toBe("http://localhost:5173/");
  });

  it("queues a second site question behind the first instead of replacing it", () => {
    const store = useBrowserPanelStore.getState();
    const question = {
      waiting: false,
      url: "https://example.com/",
      source: "page" as const,
      fromHost: "localhost",
      tabId: "tab-1",
    };
    store.enqueueBrowserApproval(THREAD_REF, { ...question, id: "a", host: "example.com" });
    store.enqueueBrowserApproval(THREAD_REF, { ...question, id: "b", host: "docs.example.org" });
    // The same page trying the same site again asks once, not twice.
    store.enqueueBrowserApproval(THREAD_REF, { ...question, id: "c", host: "example.com" });

    const queued = () =>
      useBrowserPanelStore.getState().pendingApprovalsByThreadKey[scopedThreadKey(THREAD_REF)];
    expect(queued()?.map((entry) => entry.id)).toEqual(["c", "b"]);
    store.removeBrowserApproval(THREAD_REF, "c");
    expect(queued()?.map((entry) => entry.id)).toEqual(["b"]);

    // New tabs are asked about per address: two links to one site are two tabs.
    const newTab = { ...question, host: "example.com", newTab: { background: true } };
    store.enqueueBrowserApproval(THREAD_REF, { ...newTab, id: "d", url: "https://example.com/a" });
    store.enqueueBrowserApproval(THREAD_REF, { ...newTab, id: "e", url: "https://example.com/b" });
    store.enqueueBrowserApproval(THREAD_REF, { ...newTab, id: "f", url: "https://example.com/b" });
    expect(queued()?.map((entry) => entry.id)).toEqual(["b", "d", "f"]);
  });

  it("keeps a later background tab behind, even in a browser the agent opened", () => {
    const store = useBrowserPanelStore.getState();
    store.openBrowserForAgent(THREAD_REF, "agent-a");
    const first = store.openAgentTab(THREAD_REF, "agent-a", { url: "http://localhost:5173/" });
    const second = store.openAgentTab(THREAD_REF, "agent-a", {
      url: "http://localhost:5173/settings",
      background: true,
    });

    const next = selectThreadBrowserState(
      useBrowserPanelStore.getState().browserStateByThreadKey,
      THREAD_REF,
    );
    expect(next.activeTabId).toBe(first);
    expect(next.tabs.map((tab) => tab.id)).toEqual([first, second]);
  });

  it("keeps a user-opened browser focused while adding an agent background tab", () => {
    const store = useBrowserPanelStore.getState();
    store.setBrowserOpen(THREAD_REF, true);
    const original = selectThreadBrowserState(
      useBrowserPanelStore.getState().browserStateByThreadKey,
      THREAD_REF,
    );

    const openedId = store.openAgentTab(THREAD_REF, "agent-a", {
      url: "http://localhost:5173/",
      background: true,
    });

    const next = selectThreadBrowserState(
      useBrowserPanelStore.getState().browserStateByThreadKey,
      THREAD_REF,
    );
    expect(next.open).toBe(true);
    expect(next.activeTabId).toBe(original.activeTabId);
    expect(next.tabs.map((tab) => tab.id)).toContain(openedId);
  });

  it("closes an agent-opened panel when the final agent tab closes", () => {
    const store = useBrowserPanelStore.getState();
    store.openBrowserForAgent(THREAD_REF, "agent-a");
    const openedId = store.openAgentTab(THREAD_REF, "agent-a", {
      url: "http://localhost:5173/",
    });

    store.closeAgentTab(THREAD_REF, "agent-a", openedId);

    const next = selectThreadBrowserState(
      useBrowserPanelStore.getState().browserStateByThreadKey,
      THREAD_REF,
    );
    expect(next.open).toBe(false);
    expect(next.tabs).toHaveLength(1);
    expect(next.tabs[0]?.url).toBeNull();
  });

  it("keeps the panel open when the user took control before the agent tab closed", () => {
    const store = useBrowserPanelStore.getState();
    store.openBrowserForAgent(THREAD_REF, "agent-a");
    const openedId = store.openAgentTab(THREAD_REF, "agent-a", {
      url: "http://localhost:5173/",
    });
    store.markBrowserUserControlled(THREAD_REF);

    store.closeAgentTab(THREAD_REF, "agent-a", openedId);

    const next = selectThreadBrowserState(
      useBrowserPanelStore.getState().browserStateByThreadKey,
      THREAD_REF,
    );
    expect(next.open).toBe(true);
    expect(next.tabs).toHaveLength(1);
    expect(next.tabs[0]?.url).toBeNull();
  });

  it("keeps an agent-opened panel until every agent closes its own tabs", () => {
    const store = useBrowserPanelStore.getState();
    store.openBrowserForAgent(THREAD_REF, "agent-a");
    const first = store.openAgentTab(THREAD_REF, "agent-a", {
      url: "http://localhost:5173/a",
    });
    const second = store.openAgentTab(THREAD_REF, "agent-b", {
      url: "http://localhost:5173/b",
      background: true,
    });

    expect(store.closeAgentTab(THREAD_REF, "agent-a", first)).toEqual({
      closed: true,
      panelOpen: true,
    });
    expect(store.closeAgentTab(THREAD_REF, "agent-b", second)).toEqual({
      closed: true,
      panelOpen: false,
    });
  });

  it("does not let one agent close another agent's tab", () => {
    const store = useBrowserPanelStore.getState();
    store.setBrowserOpen(THREAD_REF, true);
    const openedId = store.openAgentTab(THREAD_REF, "agent-a", {
      url: "http://localhost:5173/",
    });

    expect(store.closeAgentTab(THREAD_REF, "agent-b", openedId)).toEqual({
      closed: false,
      panelOpen: true,
    });
    expect(
      selectThreadBrowserState(
        useBrowserPanelStore.getState().browserStateByThreadKey,
        THREAD_REF,
      ).tabs.some((tab) => tab.id === openedId),
    ).toBe(true);
  });

  it("keeps a user-opened panel after its agent tab closes", () => {
    const store = useBrowserPanelStore.getState();
    store.setBrowserOpen(THREAD_REF, true);
    const openedId = store.openAgentTab(THREAD_REF, "agent-a", {
      url: "http://localhost:5173/",
      background: true,
    });

    expect(store.closeAgentTab(THREAD_REF, "agent-a", openedId)).toEqual({
      closed: true,
      panelOpen: true,
    });
  });
});

describe("tabs a page opens", () => {
  beforeEach(() => {
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {},
      browserOwnershipByThreadKey: {},
    });
  });

  const currentTabs = () =>
    selectThreadBrowserState(useBrowserPanelStore.getState().browserStateByThreadKey, THREAD_REF);

  it("lines up beside the page that opened them, in the order they opened", () => {
    const store = useBrowserPanelStore.getState();
    const opener = store.openTabWithUrl(THREAD_REF, "http://localhost:5173/");
    const later = store.openTabWithUrl(THREAD_REF, "http://localhost:5173/settings", false);

    const first = store.openTabFromPage(THREAD_REF, {
      openerTabId: opener,
      url: "https://example.com/a",
      activate: false,
    });
    const second = store.openTabFromPage(THREAD_REF, {
      openerTabId: opener,
      url: "https://example.com/b",
      activate: false,
    });
    // A tab the first one opens stays with it, and the opener's next tab
    // still goes after everything the opener started.
    const nested = store.openTabFromPage(THREAD_REF, {
      openerTabId: first,
      url: "https://example.com/a/more",
      activate: false,
    });
    const third = store.openTabFromPage(THREAD_REF, {
      openerTabId: opener,
      url: "https://example.com/c",
      activate: false,
    });

    expect(
      currentTabs()
        .tabs.slice(1)
        .map((tab) => tab.id),
    ).toEqual([opener, first, nested, second, third, later]);
    expect(currentTabs().activeTabId).toBe(opener);
    const shown = store.openTabFromPage(THREAD_REF, {
      openerTabId: opener,
      url: "https://example.com/d",
      activate: true,
    });
    expect(currentTabs().activeTabId).toBe(shown);
  });

  it("gives a tab opened by an agent's page to that agent, so it can close it", () => {
    const store = useBrowserPanelStore.getState();
    store.openBrowserForAgent(THREAD_REF, "agent-a");
    const agentTab = store.openAgentTab(THREAD_REF, "agent-a", { url: "http://localhost:5173/" });

    const opened = store.openTabFromPage(THREAD_REF, {
      openerTabId: agentTab,
      url: "https://example.com/",
      activate: false,
    });

    expect(store.closeAgentTab(THREAD_REF, "agent-a", opened).closed).toBe(true);
    expect(currentTabs().tabs.map((tab) => tab.id)).toEqual([agentTab]);
  });
});

describe("steppedZoom", () => {
  it("moves to the next familiar step rather than drifting", () => {
    expect(steppedZoom(1, 1)).toBe(1.1);
    expect(steppedZoom(1, -1)).toBe(0.9);
    expect(steppedZoom(1.1, 1)).toBe(1.25);
  });

  it("stops at the ends instead of running away", () => {
    expect(steppedZoom(2, 1)).toBe(2);
    expect(steppedZoom(0.5, -1)).toBe(0.5);
  });

  it("snaps a value between steps onto the grid", () => {
    expect(steppedZoom(1.05, 1)).toBe(1.1);
    expect(steppedZoom(1.05, -1)).toBe(1);
  });
});

describe("waitForPreviewWebview", () => {
  it("returns the page as soon as one registers, without waiting out the cap", async () => {
    let element: string | null = null;
    const listeners = new Set<() => void>();

    const waited = waitForPreviewWebview<string>({
      resolve: () => element,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      timeoutMs: 5_000,
    });

    // The panel mounts its element a tick after the agent asked for it.
    element = "webview";
    for (const listener of listeners) listener();

    expect(await waited).toBe("webview");
    // The subscription is not left behind once it has served its purpose.
    expect(listeners.size).toBe(0);
  });

  it("gives up at the cap so a panel that never mounts still answers", async () => {
    const timers: Array<() => void> = [];

    const waited = waitForPreviewWebview<string>({
      resolve: () => null,
      subscribe: () => () => undefined,
      timeoutMs: 5_000,
      setTimeoutFn: ((callback: () => void) => {
        timers.push(callback);
        return 1 as unknown as ReturnType<typeof setTimeout>;
      }) as unknown as typeof globalThis.setTimeout,
      clearTimeoutFn: (() => undefined) as unknown as typeof globalThis.clearTimeout,
    });

    timers[0]?.();

    // Null rather than a rejection: the caller reports "no page" the way it
    // always has instead of the agent seeing a thrown error.
    expect(await waited).toBeNull();
  });
});

describe("ephemeral private tabs", () => {
  beforeEach(() => {
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {},
      browserOwnershipByThreadKey: {},
      visitedUrls: [],
    });
  });

  it("strips ephemeral tabs from persisted state, skips visitedUrls, and propagates to child tabs", () => {
    const store = useBrowserPanelStore.getState();
    const normalTabId = store.openTab(THREAD_REF, true);
    store.setTabUrl(THREAD_REF, normalTabId, "https://public.example.com/");

    const privateTabId = store.openTab(THREAD_REF, true, { ephemeral: true });
    store.setTabUrl(THREAD_REF, privateTabId, "https://secret-private.example.com/token");

    const childTabId = store.openTabFromPage(THREAD_REF, {
      openerTabId: privateTabId,
      url: "https://secret-child.example.com/step2",
      activate: false,
    });

    const state = useBrowserPanelStore.getState();
    const threadTabs = selectThreadBrowserState(state.browserStateByThreadKey, THREAD_REF).tabs;
    expect(threadTabs.find((tab) => tab.id === privateTabId)?.ephemeral).toBe(true);
    expect(threadTabs.find((tab) => tab.id === childTabId)?.ephemeral).toBe(true);

    // Neither private tab nor its child may enter autocomplete history.
    expect(state.visitedUrls.map((entry) => entry.url)).toEqual(["https://public.example.com/"]);

    // Persistence partialize must omit ephemeral tabs completely.
    const partialize = useBrowserPanelStore.persist.getOptions().partialize!;
    const persisted = partialize(state) as {
      browserStateByThreadKey: Record<string, { tabs: BrowserTab[]; activeTabId: string }>;
    };
    const persistedThread = persisted.browserStateByThreadKey[scopedThreadKey(THREAD_REF)];
    expect(persistedThread).toBeDefined();
    expect(persistedThread!.tabs.some((tab) => tab.ephemeral === true)).toBe(false);
    expect(persistedThread!.tabs.some((tab) => tab.url?.includes("secret-"))).toBe(false);
    expect(persistedThread!.tabs.some((tab) => tab.id === persistedThread!.activeTabId)).toBe(true);
  });
});
