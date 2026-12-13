/** Check prompt eligibility against the real stores before React renders an approval card. */
import {
  ChildRequestId,
  type ComputerLinkPendingRequest,
  EnvironmentId,
  ThreadId,
} from "@threadlines/contracts";
import { expect, it, vi } from "vite-plus/test";

import { useComputerLinksStore } from "../../environments/links/computerLinks";
import { hasPendingPromptApproval } from "./promptApprovals";

const thread = { environmentId: EnvironmentId.make("home"), threadId: ThreadId.make("thread") };
const remote = EnvironmentId.make("remote");

it("blocks only the requesting thread while a remote request is live and unexpired", ({
  onTestFinished,
}) => {
  const { byEnvironmentId, put, markStale } = useComputerLinksStore.getState();
  onTestFinished(() => useComputerLinksStore.setState({ byEnvironmentId }));
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-01T12:00:00Z"));
  onTestFinished(() => {
    now.mockRestore();
  });
  const request: ComputerLinkPendingRequest = {
    deviceId: "home",
    requestId: ChildRequestId.make("request"),
    fromLabel: "Home",
    parentEnvironmentId: thread.environmentId,
    parentThreadId: thread.threadId,
    parentThreadTitle: "Release",
    askedBy: "Agent",
    title: "Check the build",
    prompt: "Check the build",
    projectName: "Example",
    agent: { instanceId: "example" },
    runtimeMode: "auto",
    createdAt: "2026-12-01T11:00:00Z",
    expiresAt: "2026-12-01T13:00:00Z",
  };
  const snapshot = { inbound: [], outbound: [], pending: [request] };
  put(remote, snapshot);
  expect(hasPendingPromptApproval(thread)).toBe(true);
  expect(hasPendingPromptApproval({ ...thread, environmentId: remote })).toBe(false);
  expect(hasPendingPromptApproval({ ...thread, threadId: ThreadId.make("other") })).toBe(false);
  markStale(remote);
  expect(hasPendingPromptApproval(thread)).toBe(false);
  put(remote, snapshot);
  expect(hasPendingPromptApproval(thread)).toBe(true);
  now.mockReturnValue(Date.parse(request.expiresAt));
  expect(hasPendingPromptApproval(thread)).toBe(false);
});
