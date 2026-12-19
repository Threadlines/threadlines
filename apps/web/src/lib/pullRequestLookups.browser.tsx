import { useEffect } from "react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
import { usePullRequestLookups, pullRequestLookupQueryOptions } from "./pullRequestLookups";
import {
  pullRequestLookupKey,
  type PullRequestEntry,
  type PullRequestLookupAnswers,
} from "../components/pull-requests/pullRequests.logic";
import {
  clearPullRequestRecordsForEnvironment,
  receivePullRequestRecord,
} from "../environments/pullRequests/pullRequestRecordsStore";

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

function lookupFixture(
  branches: string[],
  delayMs = 0,
  mode: "active" | "background" = "background",
) {
  const environmentId = EnvironmentId.make("poll-browser");
  const client = new QueryClient();
  const requests = branches.map((branch) => ({
    environmentId,
    projectId: ProjectId.make("project"),
    key: pullRequestLookupKey("github:github.com:owner/repo", { branch }),
    repository: "owner/repo",
    item: { branch },
  }));
  const updatedAt = new Date().toISOString();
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
          observedAt: now,
          pullRequest: ["open", "merged", "closed"].includes(branch)
            ? {
                number: 1,
                state: branch,
                headBranch: branch,
                title: branch,
                url: "https://github.com/owner/repo/pull/1",
                updatedAt,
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
  const commits = vi.fn<(answers: PullRequestLookupAnswers) => void>();
  function Threads({
    settledEntries,
    covered,
  }: {
    settledEntries: PullRequestEntry[];
    covered: boolean;
  }) {
    const answers = usePullRequestLookups(covered ? [] : requests, {
      settledEntries,
      mode,
      openEntries: covered
        ? [
            {
              origin: "workspace",
              provider: "github",
              host: "github.com",
              repository: "owner/repo",
              headBranch: "missing",
              number: 2,
            } as PullRequestEntry,
          ]
        : [],
    });
    useEffect(() => {
      commits(answers);
    }, [answers]);
    return <div>{answers.size}</div>;
  }
  const view = (shown: boolean, settledEntries: PullRequestEntry[] = [], covered = false) => (
    <QueryClientProvider client={client}>
      <SurfaceShownContext.Provider value={shown}>
        <Threads settledEntries={settledEntries} covered={covered} />
      </SurfaceShownContext.Provider>
    </QueryClientProvider>
  );
  return { client, lookup, view, environmentId, commits, requests };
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
  const { client, lookup, view, commits } = lookupFixture(
    Array.from({ length: 763 }, (_, i) => "topic-" + i),
    // Each response lands more than a batch window after the last one.
    50,
  );
  const screen = await render(view(true));
  try {
    await vi.waitFor(() => expect(commits.mock.calls.at(-1)?.[0].size).toBe(763));
    expect(lookup).toHaveBeenCalledTimes(16);
    commits.mockClear();
    lookup.mockClear();
    for (let minute = 1; minute <= 120; minute++) {
      const before = lookup.mock.calls.length;
      vi.advanceTimersByTime(60_000);
      await vi.waitFor(() => expect(client.isFetching()).toBe(0));
      expect(lookup.mock.calls.length - before).toBeLessThanOrEqual(1);
    }
    const sizes = lookup.mock.calls.map(([input]) => input.items.length);
    // The last two batches of the third pass fall just outside two hours.
    expect(sizes).toHaveLength(46);
    expect(sizes.filter((size) => size === 50)).toHaveLength(44);
    expect(sizes.filter((size) => size === 13)).toHaveLength(2);
    expect(commits).not.toHaveBeenCalled();
    await screen.rerender(view(false));
    vi.advanceTimersByTime(5 * 60 * 60_000);
    expect(client.isFetching()).toBe(0);
    expect(lookup).toHaveBeenCalledTimes(46);
    // Reattaching stale cached queries must not start a second cold sweep.
    await screen.rerender(view(false, [], true));
    await screen.rerender(view(true));
    expect(client.isFetching()).toBe(0);
    vi.advanceTimersByTime(60_000);
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(47));
  } finally {
    await screen.unmount();
    client.clear();
    vi.useRealTimers();
    focus.mockRestore();
    __resetEnvironmentApiOverridesForTests();
  }
});

it("polls open PRs every five minutes and resumes only stale open PRs on reconnect", async () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.useFakeTimers();
  const { client, lookup, view } = lookupFixture(["open", "merged", "closed", "missing"]);
  const stop = startPullRequestAttentionRefresh(client);
  const screen = await render(view(true));
  try {
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 50);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup.mock.calls[1]?.[0].items).toEqual([{ branch: "open" }]);
    onlineManager.setOnline(false);
    await vi.advanceTimersByTimeAsync(120 * 60_000);
    expect(
      client
        .getQueryCache()
        .getAll()
        .every((q) => q.state.fetchStatus === "idle"),
    ).toBe(true);
    onlineManager.setOnline(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(lookup.mock.calls[2]?.[0].items).toEqual([{ branch: "open" }]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lookup.mock.calls[3]?.[0].items).toEqual([
      { branch: "missing" },
      { branch: "merged" },
      { branch: "closed" },
    ]);
  } finally {
    stop();
    onlineManager.setOnline(true);
    await screen.unmount();
    client.clear();
    vi.useRealTimers();
    focus.mockRestore();
    __resetEnvironmentApiOverridesForTests();
  }
});

it("shares unchanged answers until a listing or record changes which read wins", async () => {
  const { client, view, environmentId, commits, requests } = lookupFixture(["missing", "closed"]);
  const screen = await render(view(true));
  const latest = () => commits.mock.calls.at(-1)?.[0];
  try {
    await vi.waitFor(() => expect(latest()?.size).toBe(2));
    const first = latest()!;
    const missing = requests[0]!.key;
    const closed = requests[1]!.key;
    const between = new Date().toISOString();
    await client.refetchQueries();
    await screen.rerender(view(true));
    expect(latest()).toBe(first);

    const listed = {
      origin: "workspace",
      provider: "github",
      host: "github.com",
      repository: "owner/repo",
      headBranch: "missing",
      number: 2,
      createdAt: between,
    } as PullRequestEntry;
    await screen.rerender(view(true, [listed]));
    expect(latest()?.get(missing)?.answeredAt).toBeGreaterThan(Date.parse(between));
    expect(latest()?.get(closed)).toBe(first.get(closed));

    receivePullRequestRecord(environmentId, {
      provider: "github",
      repository: "owner/repo",
      number: 1,
      sequence: 1,
      observedAt: between,
      title: "Reopened",
      url: "https://github.com/owner/repo/pull/1",
      headBranch: "closed",
      state: "open",
    });
    await vi.waitFor(() =>
      expect(latest()?.get(closed)?.pullRequest?.observedAt).toBeGreaterThan(Date.parse(between)),
    );
    expect(first.get(closed)?.pullRequest?.observedAt).toBeLessThanOrEqual(Date.parse(between));

    const key = pullRequestLookupQueryOptions(requests[1]!).queryKey;
    const data = client.getQueryData(key);
    if (!data?.supported || !data.pullRequest) throw new Error("Expected a closed PR");
    client.setQueryData(key, { ...data, pullRequest: { ...data.pullRequest, state: "open" } });
    await vi.waitFor(() => expect(latest()?.get(closed)?.pullRequest?.state).toBe("open"));
  } finally {
    await screen.unmount();
    client.clear();
    clearPullRequestRecordsForEnvironment(environmentId);
    __resetEnvironmentApiOverridesForTests();
  }
});

it("rechecks a reused branch when the open list drops it, even offscreen", async () => {
  const { client, lookup, view } = lookupFixture(["missing"]);
  const screen = await render(view(false));
  try {
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1));
    await screen.rerender(view(false, [], true));
    expect(lookup).toHaveBeenCalledTimes(1);
    await screen.rerender(view(false));
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(2));
    expect(lookup.mock.calls[1]![0]).toMatchObject({ force: true, items: [{ branch: "missing" }] });
  } finally {
    await screen.unmount();
    client.clear();
    __resetEnvironmentApiOverridesForTests();
  }
});

it("does not queue the whole inbox when mounted offline", async () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.useFakeTimers();
  onlineManager.setOnline(false);
  const { client, lookup, view } = lookupFixture(
    Array.from({ length: 110 }, (_, i) => "topic-" + i),
  );
  const stop = startPullRequestAttentionRefresh(client);
  const screen = await render(view(true));
  try {
    onlineManager.setOnline(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(lookup).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup.mock.calls[0]?.[0].items).toHaveLength(50);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(lookup.mock.calls.map(([input]) => input.items.length)).toEqual([50, 50, 10]);
  } finally {
    stop();
    onlineManager.setOnline(true);
    await screen.unmount();
    client.clear();
    vi.useRealTimers();
    focus.mockRestore();
    __resetEnvironmentApiOverridesForTests();
  }
});

it("rechecks expired history immediately when the selected chat becomes visible", async () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.useFakeTimers();
  const { client, lookup, view } = lookupFixture(["closed", "missing"], 0, "active");
  const screen = await render(view(false));
  try {
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(lookup).toHaveBeenCalledTimes(1);
    await screen.rerender(view(true));
    await vi.advanceTimersByTimeAsync(50);
    expect(lookup.mock.calls[1]?.[0]).toMatchObject({
      force: true,
      items: [{ branch: "closed" }, { branch: "missing" }],
    });
  } finally {
    await screen.unmount();
    client.clear();
    vi.useRealTimers();
    focus.mockRestore();
    __resetEnvironmentApiOverridesForTests();
  }
});
