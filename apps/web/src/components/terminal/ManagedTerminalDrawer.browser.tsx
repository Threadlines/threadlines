import "../../index.css";

import { scopeThreadRef } from "@threadlines/client-runtime";
import { EnvironmentId, ThreadId } from "@threadlines/contracts";
import { page } from "vite-plus/test/browser";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

// The drawer's code can't be downloaded: what Safari says when it can't.
vi.mock("../ThreadTerminalDrawer", () => ({
  get default() {
    throw new TypeError("Importing a module script failed.");
  },
}));

import { useTerminalStateStore } from "../../terminalStateStore";
import { ManagedTerminalDrawer } from "./ManagedTerminalDrawer";

const THREAD_REF = scopeThreadRef(EnvironmentId.make("environment-local"), ThreadId.make("thread"));

beforeEach(() => {
  useTerminalStateStore.getState().setTerminalOpen(THREAD_REF, true);
});

afterEach(() => {
  useTerminalStateStore.setState({ terminalStateByThreadKey: {} });
});

it("keeps the chat up when the terminal's code can't be downloaded", async () => {
  const onHide = vi.fn();
  const screen = await render(
    <>
      <p>The chat</p>
      <ManagedTerminalDrawer
        threadRef={THREAD_REF}
        layout="drawer"
        cwd="/repo/project"
        worktreePath={null}
        runtimeEnv={{}}
        visible
        focusRequestId={0}
        findRequested={false}
        onFindRequestHandled={() => undefined}
        splitShortcutLabel={undefined}
        newShortcutLabel={undefined}
        closeShortcutLabel={undefined}
        hideShortcutLabel={undefined}
        findShortcutLabel={undefined}
        keybindings={[]}
        onAddTerminalContext={null}
        onCloseTerminal={() => undefined}
        onRestartTerminal={() => undefined}
        onHideTerminal={onHide}
      />
    </>,
  );
  try {
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("The terminal didn't load. Reloading usually fixes this.");
    await expect.element(page.getByRole("button", { name: "Reload" })).toBeVisible();
    await expect.element(page.getByText("The chat")).toBeVisible();

    await page.getByRole("button", { name: "Hide terminal" }).click();
    expect(onHide).toHaveBeenCalledOnce();
  } finally {
    await screen.unmount();
  }
});
