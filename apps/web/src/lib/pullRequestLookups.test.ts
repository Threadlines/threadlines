import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("../environmentApi", () => ({
  ensureEnvironmentApi: vi.fn(),
}));

const readEnvironmentDescriptorMock = vi.fn();
vi.mock("~/environments/runtime", () => ({
  readEnvironmentDescriptor: (...args: unknown[]) => readEnvironmentDescriptorMock(...args),
  useSavedEnvironmentRegistryStore: vi.fn(),
  useSavedEnvironmentRuntimeStore: vi.fn(),
}));

import {
  EnvironmentId,
  ProjectId,
  type PullRequestLookupInput,
  type PullRequestLookupResult,
  type PullRequestState,
} from "@threadlines/contracts";

import {
  receivePullRequestRecord,
  clearPullRequestRecordsForEnvironment,
} from "../environments/pullRequests/pullRequestRecordsStore";
import { ensureEnvironmentApi } from "../environmentApi";
import { gitRunStackedActionMutationOptions } from "./gitReactQuery";
import { invalidateBranchLookup, pullRequestQueryKeys } from "./pullRequestsReactQuery";
import { pollPullRequestLookups, pullRequestLookupQueryOptions } from "./pullRequestLookups";

const ENVIRONMENT = EnvironmentId.make("environment-a");
const PROJECT = ProjectId.make("project-a");
const STATES: Record<number, PullRequestState> = { 1: "open", 2: "merged", 3: "closed" };

const lookupRequest = (number: number) => ({
  key: `pr-${number}`,
  environmentId: ENVIRONMENT,
  projectId: PROJECT,
  repository: "owner/repo",
  item: { number },
});

describe("pull request lookups", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-25T12:00:00.000Z"));
    readEnvironmentDescriptorMock.mockReturnValue(null);
  });
  afterEach(() => {
    vi.useRealTimers();
    clearPullRequestRecordsForEnvironment(ENVIRONMENT);
  });

  it("paces cold queries across reconnects, putting wrap candidates first and bypassing for explicit reads", async () => {
    const client = new QueryClient();
    const lookup = vi.fn(async (input: PullRequestLookupInput) => ({
      supported: true,
      answers: input.items.map((item) => ({
        item,
        answeredAt: new Date().toISOString(),
        pullRequest: null,
      })),
    }));
    vi.mocked(ensureEnvironmentApi).mockReturnValue({ pullRequests: { lookup } } as never);
    const requests = Array.from({ length: 763 }, (_, i) => ({
      ...lookupRequest(i),
      item: { branch: "topic-" + i },
      repository: i < 700 ? "owner/a" : "owner/z",
    }));
    const queries = requests.map((request) => pullRequestLookupQueryOptions(request));
    const mount = () =>
      queries.map((options) => new QueryObserver(client, options).subscribe(() => {}));
    let stops = mount();
    const poll = (initial: boolean) =>
      pollPullRequestLookups(
        client,
        requests,
        queries,
        "background",
        initial,
        () => new Set(["pr-762"]),
      );
    const idle = () => vi.waitFor(() => expect(client.isFetching()).toBe(0));
    try {
      expect(client.isFetching()).toBe(0);
      poll(true);
      await idle();
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup.mock.calls[0]![0].items).toHaveLength(50);
      expect(lookup.mock.calls[0]![0].items[0]).toEqual({ branch: "topic-762" });
      await client.fetchQuery(pullRequestLookupQueryOptions(requests[699]!, "active"));
      await client.invalidateQueries({ queryKey: queries[698]!.queryKey, exact: true });
      expect(lookup.mock.calls[1]![0].items).toEqual([{ branch: "topic-699" }]);
      expect(lookup.mock.calls[2]![0]).toMatchObject({
        force: true,
        items: [{ branch: "topic-698" }],
      });
      for (const stop of stops) stop();
      stops = mount();
      poll(true);
      expect(client.isFetching()).toBe(0);
      for (let minute = 1; minute <= 15; minute++) {
        vi.setSystemTime(Date.now() + 60_000);
        poll(false);
        await idle();
        expect(lookup).toHaveBeenCalledTimes(3 + minute);
      }
      expect(lookup.mock.calls.slice(3, 5).map(([input]) => input.repository)).toEqual([
        "owner/a",
        "owner/z",
      ]);
      expect(queries.every(({ queryKey }) => client.getQueryData(queryKey) !== undefined)).toBe(
        true,
      );
    } finally {
      for (const stop of stops) stop();
      client.clear();
    }
  });

  it("paces failed cold reads through remounts and retries without forcing the host", async () => {
    const client = new QueryClient();
    const requests = Array.from({ length: 110 }, (_, i) => ({
      ...lookupRequest(i),
      item: { branch: "topic-" + i },
    }));
    const queries = requests.map((request) => pullRequestLookupQueryOptions(request));
    const lookup = vi.fn(async (_input: PullRequestLookupInput) => {
      throw new Error("Rate limited");
    });
    vi.mocked(ensureEnvironmentApi).mockReturnValue({ pullRequests: { lookup } } as never);
    const mount = () =>
      queries.map((options) => new QueryObserver(client, options).subscribe(() => {}));
    let stops = mount();
    const tick = async (initial: boolean) => {
      pollPullRequestLookups(client, requests, queries, "background", initial);
      await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    };
    try {
      await tick(true);
      for (const stop of stops) stop();
      stops = mount();
      expect(client.isFetching()).toBe(0);
      for (let i = 0; i < 10; i++) {
        vi.setSystemTime(Date.now() + 60_000);
        await tick(false);
      }
      expect(lookup.mock.calls.map(([input]) => input.items.length)).toEqual([50, 50, 10, 50]);
      expect(lookup.mock.calls.every(([input]) => !input.force)).toBe(true);
    } finally {
      for (const stop of stops) stop();
      client.clear();
    }
  });

  it("moves past an interrupted cold batch even when every lookup is still unanswered", async () => {
    const client = new QueryClient();
    const requests = Array.from({ length: 53 }, (_, i) => ({
      ...lookupRequest(i),
      item: { branch: "topic-" + i },
      repository: i === 52 ? "owner/b" : "owner/a",
    }));
    const queries = requests.map((request) => pullRequestLookupQueryOptions(request));
    const mount = () =>
      queries.map((options) => new QueryObserver(client, options).subscribe(() => {}));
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
    vi.mocked(ensureEnvironmentApi).mockReturnValue({ pullRequests: { lookup } } as never);
    try {
      for (let i = 0; i < 3; i++) {
        const stops = mount();
        pollPullRequestLookups(client, requests, queries, "background", true);
        await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(i + 1));
        for (const stop of stops) stop();
        vi.setSystemTime(Date.now() + 60_000);
      }
      expect(lookup.mock.calls.map(([input]) => input.items[0])).toEqual([
        { branch: "topic-0" },
        { branch: "topic-52" },
        { branch: "topic-50" },
      ]);
    } finally {
      release();
      client.clear();
    }
  });

  it("refreshes uncached branches and linked numbers on a landing without sweeping unrelated history", async () => {
    const client = new QueryClient();
    const lookup = vi.fn(async (input: PullRequestLookupInput) => ({
      supported: true,
      answers: input.items.map((item) => ({
        item,
        answeredAt: new Date().toISOString(),
        pullRequest: null,
      })),
    }));
    vi.mocked(ensureEnvironmentApi).mockReturnValue({ pullRequests: { lookup } } as never);
    const requests = [
      lookupRequest(9),
      lookupRequest(10),
      { ...lookupRequest(11), item: { branch: "topic" } },
    ];
    const stops = requests.map((request) =>
      new QueryObserver(client, pullRequestLookupQueryOptions(request)).subscribe(() => {}),
    );
    const record = {
      provider: "github" as const,
      repository: "owner/repo",
      headBranch: "topic",
      number: 9,
      state: "merged" as const,
      url: "https://github.com/owner/repo/pull/9",
      title: "Done",
      sequence: 1,
      observedAt: new Date().toISOString(),
    };
    try {
      invalidateBranchLookup(client, ENVIRONMENT, { branch: "topic", record, wasOpen: true });
      await vi.waitFor(() => expect(client.isFetching()).toBe(0));
      expect(lookup.mock.calls[0]?.[0]).toMatchObject({
        force: true,
        items: [{ number: 9 }, { branch: "topic" }],
      });
      vi.setSystemTime(Date.now() + 60_000);
      invalidateBranchLookup(client, ENVIRONMENT, {
        branch: "topic",
        record: { ...record, number: 12, observedAt: new Date().toISOString() },
      });
      await vi.waitFor(() => expect(client.isFetching()).toBe(0));
      expect(lookup.mock.calls[1]?.[0].items).toEqual([{ branch: "topic" }]);
    } finally {
      for (const stop of stops) stop();
      client.clear();
    }
  });

  it("bounds simultaneous repository reads and batches late arrivals with queued branches", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inputs: PullRequestLookupInput[] = [];
    const lookup = async (input: PullRequestLookupInput) => {
      inputs.push(input);
      if (input.projectId === PROJECT) await gate;
      return {
        supported: true,
        answers: input.items.map((item) => ({
          item,
          answeredAt: new Date().toISOString(),
          pullRequest: null,
        })),
      };
    };
    vi.mocked(ensureEnvironmentApi).mockReturnValue({ pullRequests: { lookup } } as never);
    const client = new QueryClient();
    const read = (repository: string, branch: string) =>
      client.fetchQuery(
        pullRequestLookupQueryOptions({
          ...lookupRequest(1),
          repository,
          item: { branch },
        }),
      );
    const reads = Array.from({ length: 28 }, (_, i) => read(`owner/repo${i}`, "feature"));
    await vi.waitFor(() => expect(inputs).toHaveLength(4));
    await client.fetchQuery(
      pullRequestLookupQueryOptions({
        ...lookupRequest(1),
        environmentId: EnvironmentId.make("other"),
        projectId: ProjectId.make("other"),
      }),
    );
    expect(inputs).toHaveLength(5);
    reads.push(read("Owner/Repo27", "feature"), read("owner/repo27", "Feature"));
    release();
    await Promise.all(reads);
    expect(inputs).toHaveLength(29);
    expect(inputs.at(-1)?.items).toEqual([{ branch: "feature" }, { branch: "Feature" }]);
    await read("owner/repo27", "new");
    expect(inputs).toHaveLength(30);
  });

  it("rechecks queued numbers without inferring branch, missing, stale or cross-host answers", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inputs: PullRequestLookupInput[] = [];
    const lookup = async (input: PullRequestLookupInput) => {
      inputs.push(input);
      await gate;
      return {
        supported: true,
        answers: input.items.map((item) => ({
          item,
          answeredAt: new Date().toISOString(),
          pullRequest: null,
        })),
      };
    };
    vi.mocked(ensureEnvironmentApi).mockReturnValue({ pullRequests: { lookup } } as never);
    const client = new QueryClient();
    const read = (number: number, repository = "owner/repo") =>
      pullRequestLookupQueryOptions({ ...lookupRequest(number), repository, host: "github.com" });
    const blockers = Array.from({ length: 4 }, (_, i) =>
      client.fetchQuery(read(1, "owner/busy" + i)),
    );
    const queued = [1, 2, 3, 4, 5, 6, 7, 9, 10].map((n) => client.fetchQuery(read(n)));
    const branch = client.fetchQuery(
      pullRequestLookupQueryOptions({
        ...lookupRequest(1),
        host: "github.com",
        item: { branch: "main" },
      }),
    );
    const cached = client.fetchQuery(read(8, "owner/cached"));
    await vi.waitFor(() => expect(inputs).toHaveLength(4));
    const row = {
      provider: "github",
      repository: "Owner/Repo",
      projectId: PROJECT,
      host: "github.com",
      headBranch: "main",
      number: 1,
      url: "https://github.com/owner/repo/pull/1",
      observedAt: new Date(Date.now() - 5000).toISOString(),
      state: "open",
      autoMergeEnabled: true,
      mergeQueueStatus: "queued",
      origin: "workspace",
    };
    client.setQueryData(pullRequestQueryKeys.list(ENVIRONMENT, "open"), {
      entries: [
        row,
        { ...row, number: 2, host: "other.host" },
        { ...row, number: 3, observedAt: new Date(Date.now() - 60_000).toISOString() },
        { ...row, number: 4, mergeQueueStatus: undefined },
        { ...row, number: 5, repository: "owner/different" },
        { ...row, number: 9, origin: "authored" },
        { ...row, number: 10, url: "https://github.com/owner/repo/pull/10" },
      ],
    });
    client.setQueryData(pullRequestQueryKeys.list(ENVIRONMENT, "merged"), {
      entries: [{ ...row, number: 6, state: "merged" }],
    });
    receivePullRequestRecord(ENVIRONMENT, {
      ...row,
      number: 10,
      provider: "github",
      url: "https://github.com/owner/repo/pull/10",
      title: "Already closed",
      state: "closed",
      sequence: 1,
      mergeQueueStatus: "disabled",
      observedAt: new Date().toISOString(),
    });
    client.setQueryData(read(8, "owner/cached").queryKey, {
      supported: true,
      pullRequest: null,
      answeredAt: row.observedAt,
    });
    release();
    const answers = await Promise.all(queued);
    await Promise.all([...blockers, branch, cached]);
    expect(answers[0]).toMatchObject({
      cacheAgeMs: 5000,
      pullRequest: { number: 1, autoMergeEnabled: true },
    });
    expect(answers[5]).toMatchObject({ pullRequest: { number: 6, state: "merged" } });
    expect(inputs).toHaveLength(5);
    expect(inputs[4]?.items).toEqual([
      { number: 2 },
      { number: 3 },
      { number: 4 },
      { number: 5 },
      { number: 7 },
      { number: 9 },
      { number: 10 },
      { branch: "main" },
    ]);
  });

  it("counts unique items against the wire limit and resolves every reader", async () => {
    const sizes: number[] = [];
    const lookup = async (input: PullRequestLookupInput) => {
      sizes.push(input.items.length);
      return { supported: false, answers: [] };
    };
    vi.mocked(ensureEnvironmentApi).mockReturnValue({ pullRequests: { lookup } } as never);
    const reads = Array.from({ length: 52 }, (_, i) =>
      new QueryClient().fetchQuery(pullRequestLookupQueryOptions(lookupRequest(i || 1))),
    );
    expect(await Promise.all(reads)).toHaveLength(52);
    expect(sizes).toEqual([50, 1]);
  });

  it("never polls unsupported hosts or merged numbers, even in the selected chat", async () => {
    const client = new QueryClient();
    const lookup = vi.fn();
    vi.mocked(ensureEnvironmentApi).mockReturnValue({ pullRequests: { lookup } } as never);
    const unsupported = pullRequestLookupQueryOptions(lookupRequest(1), "active");
    const merged = pullRequestLookupQueryOptions(lookupRequest(2), "active");
    client.setQueryData(unsupported.queryKey, { supported: false });
    client.setQueryData(merged.queryKey, {
      supported: true,
      answeredAt: new Date().toISOString(),
      pullRequest: { state: "merged", number: 2 },
    } as never);
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    await client.fetchQuery(unsupported);
    await client.fetchQuery(merged);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("keeps only the remaining lifetime of a cached answer even when the clocks differ", async () => {
    const lookup = vi.fn(async (input: PullRequestLookupInput) => ({
      supported: true,
      answers: input.items.map((item) => ({
        item,
        answeredAt: "2026-10-25T14:00:00.000Z",
        cacheAgeMs: 20_000,
        pullRequest: null,
      })),
    }));
    vi.mocked(ensureEnvironmentApi).mockReturnValue({ pullRequests: { lookup } } as never);
    const client = new QueryClient();
    const fetch = () => client.fetchQuery(pullRequestLookupQueryOptions(lookupRequest(1)));
    await fetch();
    vi.setSystemTime(Date.now() + 9_999);
    await fetch();
    expect(lookup).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 1);
    await fetch();
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("expires missing branches after 15 minutes, settled after 30 and open after 30 seconds", async () => {
    const client = new QueryClient();
    const lookup = vi.fn(async (input: PullRequestLookupInput) => ({
      supported: true,
      answers: input.items.map((item) => ({
        item,
        answeredAt: new Date().toISOString(),
        pullRequest: null,
      })),
    }));
    vi.mocked(ensureEnvironmentApi).mockReturnValue({ pullRequests: { lookup } } as never);
    const options = ["open", "merged", "closed", "missing"].map((branch, i) => {
      const opt = pullRequestLookupQueryOptions({ ...lookupRequest(i), item: { branch } });
      client.setQueryData(opt.queryKey, {
        supported: true,
        answeredAt: new Date().toISOString(),
        pullRequest: branch === "missing" ? null : { state: branch, number: i + 1 },
      } as never);
      return opt;
    });
    const mount = () => Promise.all(options.map((opt) => client.fetchQuery(opt)));
    vi.setSystemTime(Date.now() + 30_000);
    await mount();
    expect(lookup.mock.calls[0]![0].items).toEqual([{ branch: "open" }]);
    vi.setSystemTime(Date.now() + 870_000);
    await mount();
    expect(lookup.mock.calls[1]![0].items).toEqual([{ branch: "missing" }]);
    vi.setSystemTime(Date.now() + 900_000);
    await mount();
    expect(lookup.mock.calls[2]![0].items).toEqual([
      { branch: "open" },
      { branch: "merged" },
      { branch: "closed" },
    ]);
  });

  it("backs off identical reads and resets after a write, payload change or active chat read", async () => {
    const client = new QueryClient();
    const request = { ...lookupRequest(1), item: { branch: "topic" } };
    const lookup = vi.fn(async (input: PullRequestLookupInput) => ({
      supported: true,
      answers: input.items.map((item) => ({
        item,
        answeredAt: new Date().toISOString(),
        pullRequest: null,
      })),
    }));
    vi.mocked(ensureEnvironmentApi).mockReturnValue({ pullRequests: { lookup } } as never);
    const options = pullRequestLookupQueryOptions(request);
    const read = (minutes: number) => {
      vi.setSystemTime(Date.now() + minutes * 60_000);
      return client.fetchQuery(options);
    };
    await read(0);
    for (const interval of [15, 30, 60, 240, 240]) {
      const before = lookup.mock.calls.length;
      await read(interval - 1);
      expect(lookup).toHaveBeenCalledTimes(before);
      await read(1);
      expect(lookup).toHaveBeenCalledTimes(before + 1);
    }
    invalidateBranchLookup(client, ENVIRONMENT, { branch: "topic" });
    await read(0);
    expect(lookup.mock.calls.at(-1)?.[0].force).toBe(true);
    await read(15);
    expect(lookup).toHaveBeenCalledTimes(8);
    await read(10);
    expect(lookup).toHaveBeenCalledTimes(8);
    await client.fetchQuery(pullRequestLookupQueryOptions(request, "active"));
    expect(lookup.mock.calls.at(-1)?.[0].force).toBe(true);
    await read(15);
    expect(lookup).toHaveBeenCalledTimes(10);
    client.setQueryData(options.queryKey, {
      supported: true,
      pullRequest: { state: "closed", number: 1 },
      answeredAt: new Date().toISOString(),
      unchanged: 3,
    } as never);
    await read(240);
    await read(15);
    expect(lookup).toHaveBeenCalledTimes(12);
  });

  it("rechecks just the affected branches after push, PR creation and checkout observations", async () => {
    const queryClient = new QueryClient();
    const lookup = vi.fn(async (input: PullRequestLookupInput) => ({
      supported: true,
      answers: input.items.map((item) => ({
        item,
        answeredAt: new Date().toISOString(),
        pullRequest: null,
      })),
    }));
    vi.mocked(ensureEnvironmentApi).mockReturnValue({ pullRequests: { lookup } } as never);
    const options = ["new", "active", "pushed", "unrelated"].map((branch) =>
      pullRequestLookupQueryOptions({ ...lookupRequest(1), host: "github.com", item: { branch } }),
    );
    const mount = () => Promise.all(options.map((opt) => queryClient.fetchQuery(opt)));
    await mount();
    const action = gitRunStackedActionMutationOptions({
      environmentId: ENVIRONMENT,
      projectId: PROJECT,
      cwd: "/repo",
      queryClient,
    });
    await action.onSuccess!(
      { pr: { status: "created", headBranch: "new" } } as never,
      {} as never,
      undefined,
      undefined as never,
    );
    await action.onSuccess!(
      {
        pr: { status: "skipped_not_requested" },
        push: { status: "pushed", branch: "pushed" },
      } as never,
      {} as never,
      undefined,
      undefined as never,
    );
    vi.setSystemTime(Date.now() + 1_000);
    invalidateBranchLookup(queryClient, ENVIRONMENT, {
      branch: "active",
      record: {
        provider: "github",
        host: "github.com",
        repository: "owner/repo",
        headBranch: "active",
        number: 9,
        state: "open",
        url: "https://github.com/owner/repo/pull/9",
        title: "New",
        sequence: 1,
        observedAt: new Date().toISOString(),
      },
    });
    await mount();
    expect(lookup.mock.calls[1]![0]).toMatchObject({
      force: true,
      items: [{ branch: "new" }, { branch: "active" }, { branch: "pushed" }],
    });
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["tools", "Org/Project/Tools", "dev.azure.com", true],
    ["Org/Project/Tools", "tools", "dev.azure.com", true],
    ["Org/Other/Tools", "Org/Project/Tools", "dev.azure.com", false],
    ["tools", "Org/Project/Tools", "github.com", false],
  ] as const)(
    "matches Azure observation %s against %s on %s",
    (repository, cached, host, matches) => {
      const client = new QueryClient();
      const key = pullRequestQueryKeys.lookup(
        ENVIRONMENT,
        PROJECT,
        cached,
        { branch: "topic" },
        host,
      );
      client.setQueryData(key, {
        supported: true,
        answeredAt: new Date().toISOString(),
        pullRequest: null,
      });
      invalidateBranchLookup(client, ENVIRONMENT, {
        branch: "topic",
        record: {
          provider: "azure-devops",
          host: "dev.azure.com",
          repository,
          headBranch: "topic",
          number: 9,
          state: "open",
          url: "https://dev.azure.com/Org/Project/_git/Tools/pullrequest/9",
          title: "New",
          sequence: 1,
          observedAt: new Date(Date.now() + 1_000).toISOString(),
        },
      });
      expect(client.getQueryState(key)?.isInvalidated).toBe(matches);
    },
  );

  it("asks the host again only about answers that can still move", async () => {
    const asked: number[] = [];
    const lookup = vi.fn(
      async (input: PullRequestLookupInput): Promise<PullRequestLookupResult> => {
        const answers = input.items.map((item) => {
          const number = "number" in item ? item.number : 0;
          asked.push(number);
          return {
            item,
            answeredAt: new Date().toISOString(),
            pullRequest: {
              number,
              title: `Pull request ${number}`,
              url: `https://github.com/owner/repo/pull/${number}`,
              headBranch: `branch-${number}`,
              state: STATES[number] ?? "open",
              isDraft: false,
              additions: 1,
              deletions: 1,
              updatedAt: new Date().toISOString(),
              autoMergeEnabled: false,
            },
          };
        });
        return { supported: true, answers };
      },
    );
    vi.mocked(ensureEnvironmentApi).mockReturnValue({ pullRequests: { lookup } } as never);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // A surface mounting reads each row's answer, fetching only what is stale.
    const mount = () =>
      Promise.all(
        [1, 2, 3].map((number) =>
          client.fetchQuery(pullRequestLookupQueryOptions(lookupRequest(number))),
        ),
      );

    await mount();
    expect(asked.toSorted()).toEqual([1, 2, 3]);

    // A minute later: only the open one is asked about again.
    asked.length = 0;
    vi.setSystemTime(new Date("2026-10-25T12:01:00.000Z"));
    await mount();
    expect(asked).toEqual([1]);

    // Past the settled poll interval the closed one is due too; the merged one never is.
    asked.length = 0;
    vi.setSystemTime(new Date("2026-10-25T12:32:00.000Z"));
    await mount();
    expect(asked.toSorted()).toEqual([1, 3]);
  });

  it("batches lookups per host and forwards host only when the server advertises hostScopedPullRequests", async () => {
    const inputs: PullRequestLookupInput[] = [];
    const lookup = vi.fn(
      async (input: PullRequestLookupInput): Promise<PullRequestLookupResult> => {
        inputs.push(input);
        return {
          supported: true,
          answers: input.items.map((item) => ({
            item,
            answeredAt: new Date().toISOString(),
            pullRequest: null,
          })),
        };
      },
    );
    vi.mocked(ensureEnvironmentApi).mockReturnValue({ pullRequests: { lookup } } as never);

    // Capable server receives host and separate batches per host.
    readEnvironmentDescriptorMock.mockReturnValue({
      capabilities: { hostScopedPullRequests: true },
    });
    const capableClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await Promise.all([
      capableClient.fetchQuery(
        pullRequestLookupQueryOptions({ ...lookupRequest(42), host: "github.com" }),
      ),
      capableClient.fetchQuery(
        pullRequestLookupQueryOptions({ ...lookupRequest(42), host: "github.acme.internal" }),
      ),
    ]);
    expect(inputs).toHaveLength(2);
    expect(inputs.map((item) => item.host).toSorted()).toEqual([
      "github.acme.internal",
      "github.com",
    ]);

    // Older server omits host and collapses qualified Azure DevOps repo names to bare repo.
    inputs.length = 0;
    readEnvironmentDescriptorMock.mockReturnValue({ capabilities: {} });
    const legacyClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await legacyClient.fetchQuery(
      pullRequestLookupQueryOptions({
        ...lookupRequest(7),
        host: "dev.azure.com",
        repository: "orgA/proj1/tools",
      }),
    );
    expect(inputs).toEqual([
      {
        projectId: PROJECT,
        repository: "tools",
        items: [{ number: 7 }],
      },
    ]);
  });
});
