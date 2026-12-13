/** Exercise the prompt guard against the computer stream followed by the composer. */
import {
  type ComputerApprovalRequest,
  type ComputerControlStatus,
  type EnvironmentApi,
  EnvironmentId,
  ThreadId,
} from "@threadlines/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { resetTestPage } from "../../lib/testPage.browser-harness";
import { resetComputerStateForTests, useComputerControlState } from "../computer/computerState";
import { hasPendingPromptApproval, usePendingPromptApproval } from "./promptApprovals";

const thread = { environmentId: EnvironmentId.make("home"), threadId: ThreadId.make("thread") };

// Keep these separate so the composer's subscription cannot redraw the prompt for it.
function Composer() {
  useComputerControlState(thread.environmentId, true);
  return null;
}

function Prompt() {
  return <button disabled={usePendingPromptApproval(thread)}>Follow up</button>;
}

afterEach(async () => {
  await resetTestPage();
  resetComputerStateForTests();
  __resetEnvironmentApiOverridesForTests();
});

it("blocks both the click and the next render while this thread awaits computer control", async () => {
  const subscribeState = vi.fn<EnvironmentApi["computer"]["subscribeState"]>(() => () => undefined);
  __setEnvironmentApiOverrideForTests(thread.environmentId, {
    computer: { subscribeState },
  } as unknown as EnvironmentApi);
  await render(
    <>
      <Composer />
      <Prompt />
    </>,
  );
  const button = page.getByRole("button", { name: "Follow up" });
  await expect.element(button).toBeEnabled();
  expect(subscribeState).toHaveBeenCalledTimes(1);
  const publish = subscribeState.mock.calls[0]![0];
  const request: ComputerApprovalRequest = {
    kind: "app",
    requestId: "request",
    threadId: thread.threadId,
    participantId: null,
    agentLabel: "Agent",
    bundleId: "com.example.notes",
    appName: "Notes",
    isBrowser: false,
    allowWholeWindowBrowser: false,
    createdAt: "2026-12-01T11:00:00Z",
  };
  const status: ComputerControlStatus = {
    desktopBridgeAvailable: true,
    enableComputerUse: true,
    enableChromeControl: false,
    accessibility: "ready",
    screenRecording: "ready",
    chromeBrowsers: [],
    activeGrants: [],
    pendingApprovals: [request],
  };
  publish(status);
  expect(hasPendingPromptApproval(thread)).toBe(true);
  expect(hasPendingPromptApproval({ ...thread, environmentId: EnvironmentId.make("other") })).toBe(
    false,
  );
  await expect.element(button).toBeDisabled();
  publish({ ...status, pendingApprovals: [{ ...request, threadId: ThreadId.make("other") }] });
  expect(hasPendingPromptApproval(thread)).toBe(false);
  await expect.element(button).toBeEnabled();
});
