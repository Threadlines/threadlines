import "@fontsource-variable/schibsted-grotesk/index.css";
import "@fontsource-variable/cascadia-mono/index.css";
import "../../index.css";

import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DesktopBridge } from "@threadlines/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import { resetTestPage } from "../../lib/testPage.browser-harness";
import { BrowserStorage } from "./BrowserStorage";
import { ClearBrowserDataRow } from "./SettingsPanels";

const mb = 1024 * 1024;
const usage = {
  httpCacheBytes: 63 * mb,
  codeCacheBytes: 49 * mb,
  siteCacheBytes: 560 * mb,
  otherBytes: 58 * mb,
  totalBytes: 730 * mb,
};
const cleared = {
  usage: { ...usage, httpCacheBytes: 0, codeCacheBytes: 0, siteCacheBytes: 0, totalBytes: 58 * mb },
  failedSessions: 0,
  freedBytes: 672 * mb,
};

async function mount(bridge?: Partial<DesktopBridge>) {
  if (bridge) window.desktopBridge = bridge as DesktopBridge;
  await render(
    <QueryClientProvider client={new QueryClient()}>
      {bridge?.previewClearAllBrowsingData && <ClearBrowserDataRow />}
      <BrowserStorage />
    </QueryClientProvider>,
  );
}

async function waitForProductionStyles() {
  await vi.waitFor(() => {
    expect(
      getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
    ).not.toBe("");
  });
  await document.fonts.ready;
}

describe("Browser storage", () => {
  afterEach(async () => {
    delete (window as { desktopBridge?: DesktopBridge }).desktopBridge;
    await resetTestPage();
  });

  it("hides storage controls without the desktop bridge", async () => {
    await mount();
    expect(document.body.textContent).not.toContain("Browser storage");
  });

  it("shows the breakdown at phone width, confirms clearing and reports the updated usage", async () => {
    const clear = vi.fn(async () => cleared);
    await page.viewport(360, 720);
    await mount({ previewStorageUsage: async () => usage, previewClearCaches: clear });
    await waitForProductionStyles();
    for (const label of ["112.0 MB", "560.0 MB", "58.0 MB", "730.0 MB"]) {
      await expect.element(page.getByText(label)).toBeVisible();
    }
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
    const button = page.getByRole("button", { name: "Clear cache", exact: true });
    await button.click();
    const dialog = page.getByRole("alertdialog");
    await expect.element(dialog).toBeVisible();
    expect(dialog.element().textContent).toContain("You stay signed in");
    expect(dialog.element().textContent).toContain("cookies, local storage and site databases");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect.element(dialog).not.toBeInTheDocument();
    expect(clear).not.toHaveBeenCalled();
    await button.click();
    await dialog.getByRole("button", { name: "Clear cache" }).click();
    await expect.element(page.getByRole("status")).toHaveTextContent("Freed 672.0 MB.");
    expect(clear).toHaveBeenCalledTimes(1);
    await expect.element(button).toBeDisabled();
    expect(page.getByText("58.0 MB").all()).toHaveLength(2);
  });

  it("refreshes storage after clearing all browser data", async () => {
    const clearAll = vi.fn(async () => {});
    const inspect = vi.fn(async () => (clearAll.mock.calls.length ? cleared.usage : usage));
    await mount({
      confirm: async () => true,
      previewClearAllBrowsingData: clearAll,
      previewStorageUsage: inspect,
      previewClearCaches: async () => cleared,
    });
    await expect.element(page.getByText("730.0 MB")).toBeVisible();
    await page.getByRole("button", { name: "Clear data", exact: true }).click();
    await expect
      .element(page.getByRole("button", { name: "Clear cache", exact: true }))
      .toBeDisabled();
    await expect.element(page.getByText("730.0 MB")).not.toBeInTheDocument();
    expect(page.getByText("58.0 MB").all()).toHaveLength(2);
    expect(clearAll).toHaveBeenCalledTimes(1);
    expect(inspect).toHaveBeenCalledTimes(2);
  });

  it("can inspect and clear local files offline", async () => {
    onlineManager.setOnline(false);
    try {
      await mount({
        previewStorageUsage: async () => usage,
        previewClearCaches: async () => cleared,
      });
      await page.getByRole("button", { name: "Clear cache", exact: true }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Clear cache" }).click();
      await expect.element(page.getByRole("status")).toHaveTextContent("Freed 672.0 MB.");
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("allows retrying a failed scan and reports partial clears", async () => {
    const inspect = vi.fn(async () => usage).mockRejectedValueOnce(new Error("busy"));
    await mount({
      previewStorageUsage: inspect,
      previewClearCaches: async () => ({ usage, failedSessions: 1, freedBytes: 0 }),
    });
    await expect
      .element(page.getByText("Couldn't measure browser storage. Check again."))
      .toBeVisible();
    await page.getByRole("button", { name: "Check again" }).click();
    await page.getByRole("button", { name: "Clear cache", exact: true }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Clear cache" }).click();
    await expect
      .element(page.getByRole("status"))
      .toHaveTextContent("Freed 0 B. Some caches couldn't be cleared. Try again.");
    expect(inspect).toHaveBeenCalledTimes(2);
  });
});
