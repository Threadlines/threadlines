import "../../index.css";

import type { DesktopBridge, DesktopLaunchScript } from "@threadlines/contracts";
import { page } from "vite-plus/test/browser";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import { LaunchScriptsSection } from "./LaunchScriptsSection";
import { resetTestPage } from "../../lib/testPage.browser-harness";

const RELAY: DesktopLaunchScript = {
  id: "relay",
  command: "node relay.js",
  state: "running",
  exitCode: null,
  output: "",
};

/** The desktop app's side: its list, and how it reports a change to the page. */
function installBridge(scripts: readonly DesktopLaunchScript[]) {
  let report: (scripts: readonly DesktopLaunchScript[]) => void = () => {};
  const bridge = {
    getLaunchScripts: async () => scripts,
    onLaunchScriptsChanged: (listener: typeof report) => {
      report = listener;
      return () => {};
    },
    saveLaunchScript: vi.fn(async () => {}),
    removeLaunchScript: vi.fn(async () => {}),
    confirm: vi.fn(async () => true),
  };
  window.desktopBridge = bridge as unknown as DesktopBridge;
  return { ...bridge, report: (next: readonly DesktopLaunchScript[]) => report(next) };
}

describe("LaunchScriptsSection", () => {
  afterEach(async () => {
    delete (window as { desktopBridge?: DesktopBridge }).desktopBridge;
    await resetTestPage();
  });

  it("says how a script failed, with what it printed", async () => {
    const desktop = installBridge([RELAY]);
    await render(<LaunchScriptsSection />);
    await expect.element(page.getByText("Running", { exact: true })).toBeInTheDocument();

    desktop.report([
      { ...RELAY, state: "failed", exitCode: 1, output: "Cannot find module relay.js" },
    ]);

    await expect.element(page.getByText("Failed with exit code 1")).toBeInTheDocument();
    await expect.element(page.getByText("Cannot find module relay.js")).toBeInTheDocument();
  });

  it("says why the list can't be read, and not that it is empty", async () => {
    const desktop = installBridge([]);
    window.desktopBridge = {
      ...desktop,
      getLaunchScripts: () => Promise.reject(new Error("The list couldn't be read")),
    } as unknown as DesktopBridge;

    await render(<LaunchScriptsSection />);

    await expect.element(page.getByText("The list couldn't be read")).toBeInTheDocument();
    await expect.element(page.getByText("No scripts yet.")).not.toBeInTheDocument();
  });

  it("adds a command", async () => {
    const desktop = installBridge([]);
    await render(<LaunchScriptsSection />);

    await page.getByRole("button", { name: "Add a script" }).click();
    await page.getByLabelText("Command").fill("node relay.js");
    await page.getByRole("button", { name: "Add", exact: true }).click();

    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(desktop.saveLaunchScript).toHaveBeenCalledWith({ id: null, command: "node relay.js" });
  });

  it("edits the command it was opened on", async () => {
    const desktop = installBridge([RELAY]);
    await render(<LaunchScriptsSection />);

    await page.getByRole("button", { name: "Edit" }).click();
    await expect.element(page.getByLabelText("Command")).toHaveValue("node relay.js");
    await page.getByLabelText("Command").fill("node relay.js --quiet");
    await page.getByRole("button", { name: "Save" }).click();

    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    expect(desktop.saveLaunchScript).toHaveBeenCalledWith({
      id: "relay",
      command: "node relay.js --quiet",
    });
  });

  it("removes a script only after a yes", async () => {
    const desktop = installBridge([RELAY]);
    desktop.confirm.mockResolvedValueOnce(false);
    await render(<LaunchScriptsSection />);
    const remove = page.getByRole("button", { name: "Remove" });

    await remove.click();
    await vi.waitFor(() => expect(desktop.confirm).toHaveBeenCalledTimes(1));
    expect(desktop.removeLaunchScript).not.toHaveBeenCalled();

    await remove.click();
    await vi.waitFor(() => expect(desktop.removeLaunchScript).toHaveBeenCalledWith("relay"));
  });
});
