import "../index.css";

import type { DesktopBridge } from "@threadlines/contracts";
import { page } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { useCommandHandlers } from "../commands/commandHandlers";
import { resetTestPage } from "../lib/testPage.browser-harness";
import { closeWhatsNewDialog, openWhatsNewDialog, WhatsNewDialogHost } from "./WhatsNewDialog";

const recordWhatsNewEvent = vi.hoisted(() => vi.fn());
vi.mock("../lib/whatsNewTelemetry", () => ({ recordWhatsNewEvent }));

// A stable build, reading the real changelog files.
vi.mock("../branding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../branding")>()),
  APP_VERSION: "0.15.2",
  APP_BUILD_CHANNEL_LABEL: "Latest",
}));

// Clips come from the marketing site: keep the test off the network.
vi.mock("@threadlines/shared/releaseNotes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@threadlines/shared/releaseNotes")>()),
  RELEASE_NOTES_SITE_URL: window.location.origin,
}));

let mounted: Awaited<ReturnType<typeof render>> | null = null;

function OpenProject({ onSetUpChecks }: { readonly onSetUpChecks: () => void }) {
  useCommandHandlers({ "project.checks": { run: onSetUpChecks, opensDialog: true } });
  return null;
}

describe("What's new after skipping releases", () => {
  afterEach(async () => {
    closeWhatsNewDialog();
    await mounted?.unmount();
    mounted = null;
    recordWhatsNewEvent.mockClear();
    Reflect.deleteProperty(window, "desktopBridge");
    await resetTestPage();
  });

  it("leads with a feature from each release, and Show me closes it and opens the picked one", async () => {
    window.desktopBridge = {
      getPreviousAppVersion: () => "0.14.1",
    } as unknown as DesktopBridge;
    const onSetUpChecks = vi.fn();
    mounted = await render(
      <>
        <OpenProject onSetUpChecks={onSetUpChecks} />
        <WhatsNewDialogHost />
      </>,
    );
    openWhatsNewDialog("notice");

    await expect
      .element(page.getByTestId("whats-new-release-picker"))
      .toMatchTextContent(/Since v0\.14\.1/);
    const features = page.getByTestId("whats-new-feature");
    await expect.element(features.nth(2)).toBeVisible();
    expect(features.elements().map((row) => row.querySelector("button")?.textContent)).toEqual([
      "Let agents use your apps and Chromev0.15.0",
      "Draw on a picture to show what you meanv0.15.2",
      "Run tests and checks after agent editsv0.15.1",
    ]);
    // Nothing here can open the first one's page, so it has no button.
    await expect.element(page.getByText(/^Turn it on in Settings/)).toBeVisible();
    await expect.element(page.getByRole("button", { name: "Show me" })).not.toBeInTheDocument();

    await page.getByRole("button", { name: /Run tests and checks/ }).click();
    await page.getByRole("button", { name: "Show me" }).click();
    await expect.element(page.getByTestId("whats-new-dialog")).not.toBeInTheDocument();
    await vi.waitFor(() => expect(onSetUpChecks).toHaveBeenCalledTimes(1));
    expect(recordWhatsNewEvent.mock.calls.map(([event]) => event)).toEqual([
      { kind: "opened", from: "notice" },
      { kind: "show_me_clicked", version: "0.15.1", target: "command:project.checks" },
    ]);
  });
});
