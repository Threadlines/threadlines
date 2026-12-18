import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  EnvironmentId,
  ProjectId,
  type EnvironmentApi,
  type PullRequestLookupInput,
} from "@threadlines/contracts";
import { expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../environmentApi";
import { invalidateBranchLookup, startPullRequestAttentionRefresh } from "./pullRequestsReactQuery";
import { SurfaceShownContext } from "./pageAttention";
import { usePullRequestLookups } from "./pullRequestLookups";

it("drops queued branch reads once the open list covers their threads", async () => {
  const environmentId = EnvironmentId.make("lookup-browser");
  const projectId = ProjectId.make("lookup-project");
  const client = new QueryClient();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const lookup = vi.fn(async (input: PullRequestLookupInput) => {
    await gate;
    return {
      supported: true,
      answers: input.items.map((item) => ({
        item,
        answeredAt: new Date().toISOString(),
        pullRequest: null,
      })),
    };
  });
  __setEnvironmentApiOverrideForTests(environmentId, {
    pullRequests: { lookup },
  } as unknown as EnvironmentApi);
  const requests = Array.from({ length: 6 }, (_, i) => ({
    key: "thread-" + i,
    environmentId,
    projectId,
    repository: "owner/repo" + i,
    host: "github.com",
    item: { branch: "feature" },
  }));
  function Threads({ covered }: { covered: boolean }) {
    const answers = usePullRequestLookups(covered ? requests.filter((_, i) => i !== 4) : requests);
    return <div>{answers.size}</div>;
  }
  const view = (covered: boolean) => (
    <QueryClientProvider client={client}>
      <Threads covered={covered} />
    </QueryClientProvider>
  );
  const screen = await render(view(false));
  try {
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(4));
    await screen.rerender(view(true));
    release();
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    expect(lookup.mock.calls.map(([input]) => input.repository)).toEqual([
      "owner/repo0",
      "owner/repo1",
      "owner/repo2",
      "owner/repo3",
      "owner/repo5",
    ]);
  } finally {
    release();
    await screen.unmount();
    client.clear();
    __resetEnvironmentApiOverridesForTests();
  }
});

function lookupFixture(branches: string[], delayMs = 0) {
  const environmentId = EnvironmentId.make("poll-browser");
  const client = new QueryClient();
  const requests = branches.map((branch) => ({
    environmentId,
    projectId: ProjectId.make("project"),
    key: branch,
    repository: "owner/repo",
    item: { branch },
  }));
  const lookup = vi.fn(async (input: PullRequestLookupInput) => {
    if (delayMs) vi.setSystemTime(Date.now() + delayMs);
    return {
      supported: true,
      answers: input.items.map((item) => {
        const branch = "branch" in item ? item.branch : "";
        const now = new Date().toISOString();
        return {
          item,
          answeredAt: now,
          pullRequest: ["open", "merged", "closed"].includes(branch)
            ? {
                number: 1,
                state: branch,
                headBranch: branch,
                title: branch,
                url: "https://github.com/owner/repo/pull/1",
                updatedAt: now,
                isDraft: false,
                autoMergeEnabled: false,
                additions: 1,
                deletions: 0,
              }
            : null,
        };
      }),
    };
  });
  __setEnvironmentApiOverrideForTests(environmentId, {
    pullRequests: { lookup },
  } as unknown as EnvironmentApi);
  function Threads() {
    const answers = usePullRequestLookups(requests);
    return <div>{answers.size}</div>;
  }
  const view = (shown: boolean) => (
    <QueryClientProvider client={client}>
      <SurfaceShownContext.Provider value={shown}>
        <Threads />
      </SurfaceShownContext.Provider>
    </QueryClientProvider>
  );
  return { client, lookup, view, environmentId };
}

it("refreshes only open branches on attention return after a minute", async () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.useFakeTimers();
  const { client, lookup, view } = lookupFixture(["open", "merged", "closed", "missing"]);
  const stop = startPullRequestAttentionRefresh(client);
  const screen = await render(view(true));
  try {
    await vi.advanceTimersByTimeAsync(50);
    expect(lookup).toHaveBeenCalledTimes(1);
    focus.mockReturnValue(false);
    window.dispatchEvent(new Event("blur"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lookup).toHaveBeenCalledTimes(1);
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(50);
    expect(lookup.mock.calls[1]?.[0].items).toEqual([{ branch: "open" }]);
  } finally {
    stop();
    await screen.unmount();
    client.clear();
    vi.useRealTimers();
    focus.mockRestore();
    __resetEnvironmentApiOverridesForTests();
  }
});

it("immediately rechecks just the active branch that gained a PR", async () => {
  const { client, lookup, view, environmentId } = lookupFixture(["missing", "closed"]);
  const screen = await render(view(true));
  try {
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    invalidateBranchLookup(client, environmentId, { branch: "missing" });
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
    expect(lookup.mock.calls[1]![0]).toMatchObject({ force: true, items: [{ branch: "missing" }] });
  } finally {
    await screen.unmount();
    client.clear();
    __resetEnvironmentApiOverridesForTests();
  }
});

it("keeps 763 branches together across two hours and pauses hidden surfaces", async () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  const { client, lookup, view } = lookupFixture(
    Array.from({ length: 763 }, (_, i) => "topic-" + i),
    // Each response lands more than a batch window after the last one.
    50,
  );
  const screen = await render(view(true));
  try {
    const expectSweep = async () => {
      await vi.waitFor(() => expect(client.isFetching()).toBe(0));
      expect(lookup).toHaveBeenCalledTimes(16);
      expect(lookup.mock.calls.flatMap(([input]) => input.items)).toHaveLength(763);
      lookup.mockClear();
    };
    await expectSweep();
    for (let i = 0; i < 12; i++) {
      vi.advanceTimersByTime(600_000);
      await expectSweep();
    }
    await screen.rerender(view(false));
    vi.advanceTimersByTime(600_000);
    expect(client.isFetching()).toBe(0);
    expect(lookup).not.toHaveBeenCalled();
  } finally {
    await screen.unmount();
    client.clear();
    vi.useRealTimers();
    focus.mockRestore();
    __resetEnvironmentApiOverridesForTests();
  }
});
