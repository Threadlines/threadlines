import { scopedThreadKey, scopeThreadRef } from "@threadlines/client-runtime";
import { EnvironmentId, ProjectId, ThreadId } from "@threadlines/contracts";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { makeBrowserTab, useBrowserPanelStore } from "../../browserPanelStore";
import { getClientSettings, updateSettings } from "../../hooks/useSettings";
import { BrowserPanel } from "./BrowserPanel";

const THREAD_REF = scopeThreadRef(
  EnvironmentId.make("environment-browser-panel"),
  ThreadId.make("thread-browser-panel"),
);
const THREAD_KEY = scopedThreadKey(THREAD_REF);

function seedBrowserPanel(viewport: { width: number | null; height: number | null }) {
  const tab = { ...makeBrowserTab(), viewport };
  useBrowserPanelStore.setState({
    browserStateByThreadKey: {
      [THREAD_KEY]: { open: true, tabs: [tab], activeTabId: tab.id },
    },
    agentStateByThreadKey: {},
    browserOwnershipByThreadKey: {},
    pendingApprovalsByThreadKey: {},
    deviceToolbarOpen: true,
  });
}

function resetBrowserPanel() {
  useBrowserPanelStore.setState({
    browserStateByThreadKey: {},
    agentStateByThreadKey: {},
    browserOwnershipByThreadKey: {},
    pendingApprovalsByThreadKey: {},
    deviceToolbarOpen: false,
  });
}

describe("BrowserPanel new tabs a page asked for", () => {
  it("opens every tab waiting on the site once it is allowed, behind the tab in front", async () => {
    const opener = { ...makeBrowserTab(), url: "http://localhost:5173/" };
    const reading = { ...makeBrowserTab(), url: "http://localhost:5173/notes" };
    const request = (id: string, url: string) => ({
      id,
      waiting: false,
      host: "docs.example.org",
      url,
      source: "page" as const,
      fromHost: "localhost",
      tabId: opener.id,
      newTab: { background: false },
    });
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [THREAD_KEY]: { open: true, tabs: [opener, reading], activeTabId: reading.id },
      },
      agentStateByThreadKey: {},
      browserOwnershipByThreadKey: {},
      pendingApprovalsByThreadKey: {
        [THREAD_KEY]: [
          request("a", "https://docs.example.org/a"),
          request("b", "https://docs.example.org/b"),
        ],
      },
    });
    const screen = await render(
      <BrowserPanel threadRef={THREAD_REF} flexGrow={1} onClose={() => {}} />,
    );

    try {
      await expect
        .element(page.getByTestId("browser-approval-bar"))
        .toMatchTextContent("localhost wants to open docs.example.org in a new tab");
      await page.getByTestId("browser-approval-allow").click();

      const state = useBrowserPanelStore.getState();
      const thread = state.browserStateByThreadKey[THREAD_KEY];
      expect(thread?.tabs.map((tab) => tab.url)).toEqual([
        "http://localhost:5173/",
        "https://docs.example.org/a",
        "https://docs.example.org/b",
        "http://localhost:5173/notes",
      ]);
      expect(thread?.activeTabId).toBe(reading.id);
      expect(state.pendingApprovalsByThreadKey[THREAD_KEY]).toBeUndefined();
    } finally {
      screen.unmount();
      resetBrowserPanel();
    }
  });
});

describe("BrowserPanel untrusted local certificate", () => {
  it("trusts the one certificate for the project and loads the page again", async () => {
    const projectId = ProjectId.make("project-local-https");
    const fingerprint = "sha256/QHiX/6L4pzA8W3GbW6cWbW9/S0lVcxlCbxoSyy9+XMg=";
    const tab = { ...makeBrowserTab(), url: "https://localhost:8443/" };
    useBrowserPanelStore.setState({
      browserStateByThreadKey: {
        [THREAD_KEY]: { open: true, tabs: [tab], activeTabId: tab.id },
      },
      agentStateByThreadKey: {},
      browserOwnershipByThreadKey: {},
      pendingApprovalsByThreadKey: {
        [THREAD_KEY]: [
          {
            id: "certificate",
            waiting: false,
            host: "localhost",
            url: "https://localhost:8443/dashboard",
            source: "page",
            fromHost: null,
            tabId: tab.id,
            certificate: { fingerprint },
          },
        ],
      },
    });
    const screen = await render(
      <BrowserPanel threadRef={THREAD_REF} projectId={projectId} flexGrow={1} onClose={() => {}} />,
    );

    try {
      await expect
        .element(page.getByTestId("browser-approval-bar"))
        .toMatchTextContent("localhost uses a certificate this browser doesn't trust");
      // A certificate is trusted one at a time; there is no "every site" for it.
      expect(document.querySelector('[data-testid="browser-approval-allow-all"]')).toBeNull();
      await page.getByTestId("browser-approval-allow").click();

      expect(getClientSettings().agentBrowserTrustedCertificates[projectId]).toEqual([
        { host: "localhost", fingerprint },
      ]);
      const state = useBrowserPanelStore.getState();
      expect(state.browserStateByThreadKey[THREAD_KEY]?.tabs[0]?.url).toBe(
        "https://localhost:8443/dashboard",
      );
      expect(state.pendingApprovalsByThreadKey[THREAD_KEY]).toBeUndefined();
    } finally {
      screen.unmount();
      resetBrowserPanel();
      updateSettings({ agentBrowserTrustedCertificates: {} });
    }
  });
});

describe("BrowserPanel address bar", () => {
  it("searches for typed words with the chosen search engine, and still loads an address", async () => {
    seedBrowserPanel({ width: null, height: null });
    updateSettings({ browserSearchEngine: "duckduckgo" });
    const screen = await render(
      <BrowserPanel threadRef={THREAD_REF} flexGrow={1} onClose={() => {}} />,
    );
    const tabUrl = () =>
      useBrowserPanelStore.getState().browserStateByThreadKey[THREAD_KEY]?.tabs[0]?.url;

    try {
      const address = page.getByTestId("browser-panel-address");
      await address.fill("how to center a div");
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() =>
        expect(tabUrl()).toBe("https://duckduckgo.com/?q=how+to+center+a+div"),
      );

      // An address no other test visits: the bar completes an address from
      // the pages this browser has been to, and that history is shared.
      await address.fill("address-bar.example/docs");
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => expect(tabUrl()).toBe("https://address-bar.example/docs"));
    } finally {
      screen.unmount();
      resetBrowserPanel();
      updateSettings({ browserSearchEngine: "google" });
    }
  });
});

describe("BrowserPanel device toolbar", () => {
  it("labels an unnamed fixed viewport as custom and can return it to responsive", async () => {
    seedBrowserPanel({ width: 430, height: 691 });
    const screen = await render(
      <BrowserPanel threadRef={THREAD_REF} flexGrow={1} onClose={() => {}} />,
    );

    try {
      const preset = page.getByTestId("browser-device-preset");
      await expect.element(preset).toHaveTextContent("Custom");

      await preset.click();
      await page.getByTestId("browser-page-size-responsive").click();

      const activeTab =
        useBrowserPanelStore.getState().browserStateByThreadKey[THREAD_KEY]?.tabs[0];
      expect(activeTab?.viewport).toEqual({ width: null, height: null });
    } finally {
      screen.unmount();
      resetBrowserPanel();
    }
  });

  it("opens new tabs, and a thread's first tab, at the size chosen for new tabs", async () => {
    seedBrowserPanel({ width: null, height: null });
    const screen = await render(
      <BrowserPanel threadRef={THREAD_REF} flexGrow={1} onClose={() => {}} />,
    );
    const laptop = { width: 1280, height: 800 };
    const otherThread = scopeThreadRef(
      EnvironmentId.make("environment-browser-panel"),
      ThreadId.make("thread-browser-panel-other"),
    );

    try {
      const preset = page.getByTestId("browser-device-preset");
      await preset.click();
      await page.getByTestId("browser-page-size-laptop").click();
      await expect.element(preset).toHaveTextContent("Laptop");

      await preset.click();
      await page.getByTestId("browser-new-tab-size").click();
      expect(getClientSettings().browserNewTabSize).toEqual(laptop);

      const store = useBrowserPanelStore.getState();
      const newTabId = store.openTab(THREAD_REF);
      const tabs = useBrowserPanelStore.getState().browserStateByThreadKey[THREAD_KEY]?.tabs;
      expect(tabs?.find((tab) => tab.id === newTabId)?.viewport).toEqual(laptop);

      store.toggleBrowserOpen(otherThread);
      expect(
        useBrowserPanelStore.getState().browserStateByThreadKey[scopedThreadKey(otherThread)]
          ?.tabs[0]?.viewport,
      ).toEqual(laptop);
    } finally {
      screen.unmount();
      resetBrowserPanel();
      updateSettings({ browserNewTabSize: null });
    }
  });
});
