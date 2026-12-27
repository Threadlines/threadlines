import "../../index.css";

import type { DesktopBridge, DesktopUpdateState } from "@threadlines/contracts";
import { formatReleaseNotesBlock } from "@threadlines/shared/releaseNotes";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

vi.mock("../../branding", async (original) => ({
  ...(await original<object>()),
  APP_VERSION: "1.0.1-nightly.20261224.11",
  APP_BUILD_CHANNEL_LABEL: "Nightly",
}));
vi.mock("../../lib/whatsNewTelemetry", () => ({ recordWhatsNewEvent: () => {} }));

import { closeWhatsNewDialog, WhatsNewDialogHost } from "../WhatsNewDialog";
import { RailUpdateButton } from "./RailUpdateButton";

const WAITING = "1.0.1-nightly.20261226.12";

const release = (version: string, titles: ReadonlyArray<string>) => ({
  tag_name: `v${version}`,
  body: formatReleaseNotesBlock({ changes: titles.map((title) => ({ title })) }),
  html_url: "https://github.com/Threadlines/threadlines/releases",
  published_at: "2026-12-26T00:00:00Z",
  draft: false,
});

const updateState: DesktopUpdateState = {
  enabled: true,
  status: "downloaded",
  channel: "nightly",
  currentVersion: "1.0.1-nightly.20261224.11",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: WAITING,
  downloadedVersion: WAITING,
  downloadPercent: 100,
  checkedAt: "2026-12-26T00:00:00Z",
  message: null,
  errorContext: null,
  canRetry: false,
};

describe("RailUpdateButton", () => {
  afterEach(() => {
    closeWhatsNewDialog();
    vi.restoreAllMocks();
    delete window.desktopBridge;
  });

  async function showCard() {
    const installUpdate = vi.fn();
    window.desktopBridge = {
      getUpdateState: async () => updateState,
      onUpdateState: () => () => {},
      getPreviousAppVersion: () => null,
      installUpdate,
    } as unknown as DesktopBridge;
    const github = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () =>
        Response.json([
          release(WAITING, ["feat: one", "feat: two", "feat: three", "fix: four"]),
          release("1.0.1-nightly.20261224.11", ["feat: the build you have"]),
        ]),
      );
    const queryClient = new QueryClient();
    const mounted = await render(
      <QueryClientProvider client={queryClient}>
        <div style={{ position: "fixed", bottom: 40, left: 8 }}>
          <RailUpdateButton />
        </div>
        <WhatsNewDialogHost />
      </QueryClientProvider>,
    );
    await page.getByTestId("rail-update").hover();
    const card = page.getByTestId("rail-update-card");
    await expect.element(card).toMatchTextContent(/4 changes since yours/);
    return { card, github, installUpdate, mounted, queryClient };
  }

  it("opens every change of the waiting update from its card, without restarting", async () => {
    const { card, installUpdate, mounted } = await showCard();
    await expect.element(card).not.toMatchTextContent(/Four/);
    await card.getByRole("button", { name: "See all 4" }).click();

    const notes = page.getByTestId("whats-new-nightly");
    await expect.element(notes).toMatchTextContent(/4 changes since build 11, the one you have/);
    await expect.element(notes).toMatchTextContent(/Four/);
    await expect.element(card).not.toBeInTheDocument();
    expect(installUpdate).not.toHaveBeenCalled();
    await mounted.unmount();
  });

  it("keeps the changes it has when GitHub stops answering", async () => {
    const { card, github, mounted, queryClient } = await showCard();
    github.mockRejectedValue(new TypeError("offline"));
    await queryClient.invalidateQueries({ queryKey: ["whats-new"] });
    await card.getByRole("button", { name: "See all 4" }).click();

    await expect.element(page.getByTestId("whats-new-nightly")).toMatchTextContent(/Four/);
    await expect.element(page.getByTestId("whats-new-github-error")).not.toBeInTheDocument();
    await mounted.unmount();
  });
});
