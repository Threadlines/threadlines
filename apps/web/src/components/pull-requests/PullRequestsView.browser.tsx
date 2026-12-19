import "../../index.css";

import {
  EnvironmentId,
  ProjectId,
  type EnvironmentApi,
  type ExecutionEnvironmentDescriptor,
  type PullRequestDetail,
  type PullRequestEntryRelease,
  type PullRequestListEntry,
  type PullRequestListResult,
  type PullRequestListState,
  type PullRequestProjectReleaseTrack,
} from "@threadlines/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { useState, type ReactNode } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import {
  resetSavedEnvironmentRuntimeStoreForTests,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../../rpc/atomRegistry";
import { InboxThreadsProvider, useInboxThreads } from "../../hooks/useInboxThreads";
import { useStore } from "../../store";
import {
  evictPullRequestQueriesForEnvironment,
  pullRequestListQueryOptions,
  pullRequestQueryKeys,
} from "~/lib/pullRequestsReactQuery";
import { SidebarProvider } from "../ui/sidebar";
import { PullRequestsView } from "./PullRequestsView";
import { resetPullRequestTabsForTests } from "./pullRequestTabsStore";
import {
  DEFAULT_PULL_REQUEST_SORT,
  EMPTY_PULL_REQUEST_FILTERS,
  pullRequestFiltersForState,
  pullRequestFiltersToSearch,
  type PullRequestFilters,
  type PullRequestSelection,
  type PullRequestSort,
} from "./pullRequests.logic";

// The dialog watches the checkout's git status, which is a live subscription
// this page never drives. A frozen "not a repo" snapshot keeps it inert.
vi.mock("~/lib/gitStatusState", () => ({
  getGitStatusSnapshot: () => ({ data: null, error: null, cause: null, isPending: false }),
  GIT_STATUS_STALE_MESSAGE: "Source control status isn't updating.",
  useGitStatus: () => ({ data: null, error: null, cause: null, isPending: false }),
  useGitStatuses: () => new Map(),
  rebuildGitStatusSubscription: () => undefined,
  refreshGitStatus: async () => null,
  refreshLocalGitStatus: async () => null,
  resetGitStatusStateForTests: () => undefined,
}));

const ENVIRONMENT_ID = EnvironmentId.make("pull-requests-browser-test");
const PROJECT_ID = ProjectId.make("project-threadlines");
const CWD = "/repo/project";

const DESCRIPTOR: ExecutionEnvironmentDescriptor = {
  environmentId: ENVIRONMENT_ID,
  label: "This device",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.0-test",
  capabilities: { repositoryIdentity: true, pullRequests: true },
};

function makeEntry(overrides: Partial<PullRequestListEntry> = {}): PullRequestListEntry {
  return {
    provider: "github",
    projectId: PROJECT_ID,
    projectTitle: "Threadlines",
    repository: "threadlines/threadlines",
    number: 1,
    title: "Add the pull requests page",
    url: "https://github.com/threadlines/threadlines/pull/1",
    author: { login: "ada", isBot: false, avatarUrl: null },
    headBranch: "feature/pull-requests",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    additions: 12,
    deletions: 3,
    createdAt: "2026-09-01T10:00:00.000Z",
    updatedAt: "2026-09-01T12:00:00.000Z",
    viewerIsAuthor: false,
    viewerReviewRequested: false,
    labels: [],
    origin: "workspace",
    ...overrides,
  };
}

const SHA = (seed: string) => seed.repeat(40).slice(0, 40);

/** A merged row on the main checkout, placed against its release tags. */
function makeMergedEntry(
  number: number,
  title: string,
  release: PullRequestEntryRelease | undefined,
  overrides: Partial<PullRequestListEntry> = {},
): PullRequestListEntry {
  return makeEntry({
    number,
    title,
    state: "merged",
    url: `https://github.com/threadlines/threadlines/pull/${number}`,
    headBranch: `feature/${number}`,
    settledAt: "2026-09-01T12:00:00.000Z",
    ...(release ? { release } : {}),
    ...overrides,
  });
}

/** A main branch with two nightlies ahead of its latest stable tag. */
function makeReleaseTrack(
  overrides: Partial<PullRequestProjectReleaseTrack> = {},
): PullRequestProjectReleaseTrack {
  return {
    projectId: PROJECT_ID,
    defaultBranch: "main",
    headSha: SHA("a"),
    unreleasedCommitCount: 3,
    prereleaseCommitCount: 4,
    latestStable: {
      tag: "v0.13.2",
      sha: SHA("b"),
      taggedAt: "2026-08-28T12:00:00.000Z",
      commitIndex: 7,
    },
    prereleases: [
      {
        tag: "v0.14.0-nightly.20261208.437",
        sha: SHA("c"),
        taggedAt: "2026-08-31T12:00:00.000Z",
        commitIndex: 3,
        commitCount: 2,
      },
      {
        tag: "v0.13.3-nightly.20261207.435",
        sha: SHA("d"),
        taggedAt: "2026-08-30T12:00:00.000Z",
        commitIndex: 5,
        commitCount: 2,
      },
    ],
    isShallow: false,
    ...overrides,
  };
}

/** Rows for {@link makeReleaseTrack}: three unreleased, one per nightly, two stable, one off main. */
function makeReleaseEntries(): PullRequestListEntry[] {
  return [
    makeMergedEntry(1240, "Fold the release summary into the merged tab", {
      channel: "unreleased",
      commitIndex: 0,
    }),
    // Updated most recently, but landed earlier: it keeps its landing place.
    makeMergedEntry(
      1237,
      "Keep the thread rail steady while it scrolls",
      { channel: "unreleased", commitIndex: 2 },
      { updatedAt: "2026-09-05T12:00:00.000Z" },
    ),
    makeMergedEntry(1238, "Read release tags from the default branch", {
      channel: "unreleased",
      commitIndex: 1,
    }),
    makeMergedEntry(1235, "Cap provider logs at a fixed size", {
      channel: "prerelease",
      tag: "v0.14.0-nightly.20261208.437",
      commitIndex: 3,
    }),
    makeMergedEntry(1231, "Show storage savings on bulk delete", {
      channel: "prerelease",
      tag: "v0.13.3-nightly.20261207.435",
      commitIndex: 5,
    }),
    makeMergedEntry(1228, "Add Gitea and Forgejo providers", {
      channel: "stable",
      tag: "v0.13.2",
      commitIndex: 7,
    }),
    makeMergedEntry(1226, "Archive inactive threads after a week", {
      channel: "stable",
      tag: "v0.13.2",
      commitIndex: 9,
    }),
    makeMergedEntry(1230, "Backport the sign-in fix", undefined, {
      baseBranch: "release/0.13",
    }),
  ];
}

/** What the GitHub provider reports it can do, as the detail carries it. */
const GITHUB_CAPABILITIES: PullRequestDetail["capabilities"] = {
  diff: true,
  comment: true,
  actions: ["merge", "close", "reopen", "ready", "draft"],
  mergeMethods: ["squash"],
  updateMethods: ["merge", "rebase"],
  reactions: true,
  review: {
    inlineComment: true,
    reply: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"],
  },
  reviewers: { request: true, listCandidates: true },
  edit: { pullRequest: true, comment: true },
};

function makeDetail(overrides: Partial<PullRequestDetail> = {}): PullRequestDetail {
  return {
    provider: "github",
    projectId: PROJECT_ID,
    projectTitle: "Threadlines",
    workspaceRoot: CWD,
    repository: "threadlines/threadlines",
    number: 1,
    title: "Add the pull requests page",
    body: "",
    url: "https://github.com/threadlines/threadlines/pull/1",
    author: { login: "ada", isBot: false, avatarUrl: null },
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 12,
    deletions: 3,
    changedFiles: 2,
    headBranch: "feature/pull-requests",
    baseBranch: "main",
    createdAt: "2026-09-01T10:00:00.000Z",
    updatedAt: "2026-09-01T12:00:00.000Z",
    mergedAt: null,
    closedAt: null,
    viewerIsAuthor: false,
    reviewers: [],
    labels: [],
    checks: [],
    viewer: { canWrite: false, canReview: false, canManage: false },
    mergeMethods: ["squash"],
    capabilities: GITHUB_CAPABILITIES,
    baseComparison: "up-to-date",
    behindBy: 0,
    autoMergeEnabled: false,
    isStacked: false,
    defaultBranch: "main",
    ...overrides,
  };
}

function makeEnvironmentApi(
  result: PullRequestListResult,
  list?: () => Promise<PullRequestListResult>,
  streamList?: EnvironmentApi["pullRequests"]["streamList"],
): EnvironmentApi {
  return {
    pullRequests: {
      list: list ?? vi.fn(async () => result),
      ...(streamList ? { streamList } : {}),
      detail: vi.fn(async () => makeDetail()),
      activity: vi.fn(async () => ({
        comments: [],
        commits: [],
        reviewThreads: [],
        reactions: [],
      })),
      diff: vi.fn(async () => ({ patch: "", truncated: false })),
      comment: vi.fn(async () => ({ url: null })),
    },
    git: {
      resolvePullRequest: vi.fn(async () => ({
        pullRequest: {
          number: 1,
          title: "Add the pull requests page",
          url: "https://github.com/threadlines/threadlines/pull/1",
          headBranch: "feature/pull-requests",
          baseBranch: "main",
          state: "open" as const,
        },
      })),
    },
  } as unknown as EnvironmentApi;
}

/** One workspace project so a row can find the checkout it belongs to. */
function seedProject(): void {
  useStore.setState({
    activeEnvironmentId: ENVIRONMENT_ID,
    environmentStateById: {
      [ENVIRONMENT_ID]: {
        projectIds: [PROJECT_ID],
        projectById: {
          [PROJECT_ID]: {
            id: PROJECT_ID,
            environmentId: ENVIRONMENT_ID,
            kind: "workspace",
            name: "Threadlines",
            cwd: CWD,
            // The remote is what names the host, which the sign-in page reads
            // to say which tool to sign in with.
            repositoryIdentity: {
              canonicalKey: "github.com/threadlines/threadlines",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://github.com/threadlines/threadlines.git",
              },
              displayName: "threadlines/threadlines",
              provider: "github",
              owner: "threadlines",
              name: "threadlines",
            },
          },
        },
        threadIds: [],
        threadIdsByProjectId: {},
        threadShellById: {},
        threadSessionById: {},
        threadTurnStateById: {},
        messagesByThreadId: {},
        activitiesByThreadId: {},
        proposedPlanIdsByThreadId: {},
        proposedPlanByThreadId: {},
        turnDiffIdsByThreadId: {},
        turnDiffSummaryByThreadId: {},
        agentRequestsByThreadId: {},
        childRequestsByThreadId: {},
        sidebarThreadSummaryById: {},
        bootstrapComplete: true,
      },
    },
  } as never);
}

function createTestRouter(children: ReactNode) {
  const rootRoute = createRootRoute({ component: () => children });
  const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/" });
  return createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
}

/** The params the route would have navigated with, as the page last wrote them. */
let lastSearch: Record<string, unknown> = {};

interface PageStart {
  readonly state?: PullRequestListState;
  readonly filters?: PullRequestFilters;
  readonly sort?: PullRequestSort;
}

/** Stands in for the route, which owns the state, the selection, the filters and the sort. */
function SelectablePullRequestsView({ start }: { readonly start?: PageStart }) {
  const [state, setState] = useState<PullRequestListState>(start?.state ?? "open");
  const [selection, setSelection] = useState<PullRequestSelection | null>(null);
  const [filters, setFilters] = useState<PullRequestFilters>(
    start?.filters ?? EMPTY_PULL_REQUEST_FILTERS,
  );
  const [sort, setSort] = useState<PullRequestSort>(start?.sort ?? DEFAULT_PULL_REQUEST_SORT);
  return (
    <PullRequestsView
      state={state}
      selection={selection}
      filters={filters}
      sort={sort}
      onStateChange={(next) => {
        // The route carries the filters over to the new tab the same way.
        const carried = pullRequestFiltersForState(filters, next);
        lastSearch = pullRequestFiltersToSearch(carried, sort);
        setFilters(carried);
        setState(next);
      }}
      onSelectionChange={setSelection}
      onFiltersChange={(next) => {
        lastSearch = pullRequestFiltersToSearch(next, sort);
        setFilters(next);
      }}
      onSortChange={(next) => {
        lastSearch = pullRequestFiltersToSearch(filters, next);
        setSort(next);
      }}
    />
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function renderPage(
  result: PullRequestListResult,
  options?: {
    readonly list?: () => Promise<PullRequestListResult>;
    readonly streamList?: EnvironmentApi["pullRequests"]["streamList"];
    readonly startInBackground?: boolean;
    readonly start?: PageStart;
  },
) {
  __setEnvironmentApiOverrideForTests(
    ENVIRONMENT_ID,
    makeEnvironmentApi(result, options?.list, options?.streamList),
  );
  useSavedEnvironmentRuntimeStore.getState().patch(ENVIRONMENT_ID, {
    connectionState: "connected",
    authState: "authenticated",
    descriptor: options?.streamList
      ? { ...DESCRIPTOR, capabilities: { ...DESCRIPTOR.capabilities, pullRequestListStream: true } }
      : DESCRIPTOR,
  });

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  if (options?.startInBackground) {
    void queryClient.prefetchQuery(
      pullRequestListQueryOptions({ environmentId: ENVIRONMENT_ID, state: "open" }),
    );
  }
  const host = document.createElement("div");
  host.style.width = "1000px";
  host.style.height = "900px";
  document.body.append(host);

  const router = createTestRouter(
    <AppAtomRegistryProvider>
      <SidebarProvider>
        <QueryClientProvider client={queryClient}>
          <SelectablePullRequestsView {...(options?.start ? { start: options.start } : {})} />
        </QueryClientProvider>
      </SidebarProvider>
    </AppAtomRegistryProvider>,
  );
  const screen = await render(<RouterProvider router={router} />, { container: host });

  return {
    queryClient,
    async cleanup() {
      await screen.unmount();
      queryClient.clear();
      host.remove();
    },
  };
}

describe("PullRequestsView", () => {
  beforeEach(() => {
    resetAppAtomRegistryForTests();
    resetSavedEnvironmentRuntimeStoreForTests();
    // The strip is a session, not a render: one test's open tabs would
    // otherwise still be open in the next one.
    resetPullRequestTabsForTests();
    seedProject();
  });

  afterEach(() => {
    __resetEnvironmentApiOverridesForTests();
    resetSavedEnvironmentRuntimeStoreForTests();
    useStore.setState({ activeEnvironmentId: null, environmentStateById: {} } as never);
  });

  it("wraps a thread from a targeted lookup while only the open list runs", async () => {
    const result = { viewer: "ada", entries: [], errors: [] };
    const list = vi.fn(async () => result);
    const api = makeEnvironmentApi(result, list);
    const now = new Date().toISOString();
    const lookup = vi.fn(async () => ({
      supported: true,
      answers: [
        {
          item: { branch: "feature/pull-requests" },
          answeredAt: now,
          pullRequest: {
            ...makeEntry({ state: "merged" }),
            updatedAt: now,
            settledAt: now,
            autoMergeEnabled: false,
          },
        },
      ],
    }));
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      ...api,
      pullRequests: { ...api.pullRequests, lookup },
    } as unknown as EnvironmentApi);
    useSavedEnvironmentRuntimeStore.getState().patch(ENVIRONMENT_ID, {
      connectionState: "connected",
      authState: "authenticated",
      descriptor: DESCRIPTOR,
    });
    const current = useStore.getState().environmentStateById[ENVIRONMENT_ID]!;
    useStore.setState({
      environmentStateById: {
        [ENVIRONMENT_ID]: {
          ...current,
          threadIds: ["inbox"],
          sidebarThreadSummaryById: {
            inbox: {
              id: "inbox",
              environmentId: ENVIRONMENT_ID,
              projectId: PROJECT_ID,
              title: "Feature",
              branch: "feature/pull-requests",
              archivedAt: null,
              pinnedAt: null,
              latestTurn: null,
              session: null,
              createdAt: now,
              updatedAt: now,
              latestUserMessageAt: null,
              doneOverride: null,
              lastSeenAt: null,
            },
          },
        },
      },
    } as never);
    function Inbox() {
      const { entries, pullRequestByThreadKey } = useInboxThreads();
      const entry = entries[0];
      return (
        <div>
          {entry?.isDone && pullRequestByThreadKey.get(entry.threadKey)?.state === "merged"
            ? "Wrapped"
            : "Active"}
        </div>
      );
    }
    const client = new QueryClient();
    const router = createTestRouter(
      <AppAtomRegistryProvider>
        <QueryClientProvider client={client}>
          <InboxThreadsProvider>
            <Inbox />
          </InboxThreadsProvider>
        </QueryClientProvider>
      </AppAtomRegistryProvider>,
    );
    const screen = await render(<RouterProvider router={router} />);
    try {
      await expect.element(page.getByText("Wrapped")).toBeVisible();
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(list.mock.calls).toEqual([[{ state: "open" }]]);
    } finally {
      await screen.unmount();
      client.clear();
    }
  });

  for (const state of ["merged", "closed"] as const) {
    it("loads and manually refreshes the " + state + " list", async () => {
      const result = { viewer: "ada", entries: [makeEntry({ state })], errors: [] };
      const list = vi.fn(async () => result);
      const screen = await renderPage(result, { list, start: { state } });
      try {
        await vi.waitFor(() => expect(list).toHaveBeenCalledWith({ state }));
        await userEvent.click(page.getByTestId("pull-requests-refresh"));
        await vi.waitFor(() => expect(list).toHaveBeenCalledWith({ state, force: true }));
      } finally {
        await screen.cleanup();
      }
    });
  }

  it("shows finished repositories while the sidebar waits for the whole list", async () => {
    const first = {
      viewer: "ada",
      entries: [makeEntry({ title: "Improve search speed" })],
      errors: [],
    };
    const second = makeEntry({
      title: "Update the guide",
      number: 2,
      repository: "threadlines/docs",
    });
    const final = { ...first, entries: [...first.entries, second] };
    const pending = deferred<PullRequestListResult>();
    const onProgress = deferred<(partial: PullRequestListResult) => void>();
    const list = vi.fn(async () => final);
    const rendered = await renderPage(final, {
      list,
      streamList: (_, publish) => {
        onProgress.resolve(publish);
        return pending.promise;
      },
    });
    try {
      const publish = await onProgress.promise;
      await expect
        .element(page.getByRole("status", { name: "Loading pull requests" }))
        .toBeVisible();
      publish(first);
      await expect.element(page.getByText("Improve search speed")).toBeVisible();
      expect(
        rendered.queryClient.getQueryData(pullRequestQueryKeys.list(ENVIRONMENT_ID, "open")),
      ).toBeUndefined();
      await userEvent.fill(page.getByRole("searchbox"), "guide");
      await expect
        .element(page.getByRole("status", { name: "Loading pull requests" }))
        .toBeVisible();
      pending.resolve(final);
      await expect.element(page.getByText("Update the guide")).toBeVisible();
      expect(
        rendered.queryClient.getQueryData(pullRequestQueryKeys.list(ENVIRONMENT_ID, "open")),
      ).toEqual(final);
      expect(list).not.toHaveBeenCalled();
    } finally {
      pending.resolve(final);
      await rendered.cleanup();
    }
  });

  it("joins a background read and keeps its first row mounted when the listing completes", async () => {
    const first = { viewer: "ada", entries: [makeEntry({ title: "Early row" })], errors: [] };
    const final = {
      ...first,
      entries: [...first.entries, makeEntry({ number: 2, title: "Late row" })],
    };
    const pending = deferred<PullRequestListResult>();
    const streamList = vi.fn<NonNullable<EnvironmentApi["pullRequests"]["streamList"]>>(
      (_, publish) => {
        publish(first);
        return pending.promise;
      },
    );
    const rendered = await renderPage(final, { streamList, startInBackground: true });
    try {
      const early = page.getByText("Early row");
      await expect.element(early).toBeVisible();
      const node = early.element();
      pending.resolve(final);
      await expect.element(page.getByText("Late row")).toBeVisible();
      expect(early.element()).toBe(node);
      expect(streamList).toHaveBeenCalledTimes(1);
    } finally {
      pending.resolve(final);
      await rendered.cleanup();
    }
  });

  it("ignores the previous account's stream after a reset", async () => {
    const first = { viewer: "ada", entries: [makeEntry({ title: "Private change" })], errors: [] };
    const current = {
      viewer: "bea",
      entries: [makeEntry({ title: "Current change" })],
      errors: [],
    };
    const previous = deferred<PullRequestListResult>();
    const next = deferred<PullRequestListResult>();
    const newPublisher = deferred<(partial: PullRequestListResult) => void>();
    let publishOld: ((partial: PullRequestListResult) => void) | undefined;
    const rendered = await renderPage(current, {
      streamList: (_, publish) => {
        if (publishOld) {
          newPublisher.resolve(publish);
          return next.promise;
        }
        publishOld = publish;
        publish(first);
        return previous.promise;
      },
    });
    try {
      await expect.element(page.getByText("Private change")).toBeVisible();
      evictPullRequestQueriesForEnvironment(rendered.queryClient, ENVIRONMENT_ID);
      await expect
        .element(page.getByRole("status", { name: "Loading pull requests" }))
        .toBeVisible();
      const publishNew = await newPublisher.promise;
      publishNew(current);
      await expect.element(page.getByText("Current change")).toBeVisible();
      publishOld!(first);
      previous.reject(new Error("The signed-in account changed."));
      await previous.promise.catch(() => undefined);
      await expect.element(page.getByText("Current change")).toBeVisible();
      expect(page.getByText("Private change").elements()).toHaveLength(0);
      next.resolve(current);
      await expect.element(page.getByText("Current change")).toBeVisible();
    } finally {
      previous.resolve(first);
      next.resolve(current);
      await rendered.cleanup();
    }
  });

  it("keeps an answered empty list visible while a second computer retries", async () => {
    const other = EnvironmentId.make("other");
    const empty = { viewer: "ada", entries: [], errors: [] };
    const retry = deferred<PullRequestListResult>();
    const list = vi.fn(() => retry.promise).mockRejectedValueOnce(new Error("Disconnected"));
    __setEnvironmentApiOverrideForTests(other, makeEnvironmentApi(empty, list));
    useSavedEnvironmentRuntimeStore.getState().patch(other, {
      connectionState: "connected",
      authState: "authenticated",
      descriptor: { ...DESCRIPTOR, environmentId: other, label: "Other" },
    });
    const rendered = await renderPage(empty);
    try {
      await expect.element(page.getByText("No open pull requests.")).toBeVisible();
      const notice = page.getByText("Couldn't reach 1 computer");
      await expect.element(notice).toBeVisible();
      const refetch = rendered.queryClient.refetchQueries({
        queryKey: pullRequestQueryKeys.list(other, "open"),
      });
      await expect.element(notice).not.toBeInTheDocument();
      expect(list).toHaveBeenCalledTimes(2);
      await expect.element(page.getByText("No open pull requests.")).toBeVisible();
      retry.resolve(empty);
      await refetch;
    } finally {
      retry.resolve(empty);
      await rendered.cleanup();
    }
  });

  it("removes unfinished rows if the stream fails", async () => {
    const first = {
      viewer: "ada",
      entries: [makeEntry({ title: "Improve search speed" })],
      errors: [],
    };
    const pending = deferred<PullRequestListResult>();
    const rendered = await renderPage(first, {
      streamList: (_, publish) => {
        publish(first);
        return pending.promise;
      },
    });
    try {
      await expect.element(page.getByText("Improve search speed")).toBeVisible();
      pending.reject(new Error("Disconnected"));
      await expect.element(page.getByText("Couldn't load pull requests")).toBeVisible();
      expect(page.getByTestId("pull-requests-row").elements()).toHaveLength(0);
    } finally {
      await rendered.cleanup();
    }
  });

  it("groups the open list by what needs the viewer", async () => {
    const rendered = await renderPage({
      viewer: "ada",
      entries: [
        makeEntry({ number: 1, title: "Needs a review", viewerReviewRequested: true }),
        makeEntry({ number: 2, title: "Mine and quiet", viewerIsAuthor: true }),
        makeEntry({ number: 3, title: "Mine and approved", viewerIsAuthor: true }),
        makeEntry({ number: 4, title: "Someone else's work" }),
        makeEntry({
          number: 5,
          title: "Sent upstream",
          viewerIsAuthor: true,
          viewerCanWrite: false,
        }),
      ],
      errors: [],
    });

    await expect.element(page.getByText("Needs you · 1")).toBeVisible();
    await expect.element(page.getByText("Yours · 2")).toBeVisible();
    await expect.element(page.getByText("Incoming · 1")).toBeVisible();
    await expect.element(page.getByText("Contributions · 1")).toBeVisible();

    await rendered.cleanup();
  });

  it("asks the user to sign in when every project is unauthenticated", async () => {
    const rendered = await renderPage({
      viewer: null,
      entries: [],
      errors: [
        {
          projectId: PROJECT_ID,
          projectTitle: "Threadlines",
          repository: "threadlines/threadlines",
          reason: "unauthenticated",
          detail: "gh: not logged into any GitHub hosts",
        },
      ],
    });

    await expect.element(page.getByText("Sign in to GitHub CLI")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Open Source Control settings" }))
      .toBeVisible();

    await rendered.cleanup();
  });

  it("says the list could not load, then loads it on Try again", async () => {
    const listed: PullRequestListResult = {
      viewer: "ada",
      entries: [makeEntry({ number: 7, title: "Loaded on the second try" })],
      errors: [],
    };
    const list = vi
      .fn<() => Promise<PullRequestListResult>>()
      .mockRejectedValueOnce(
        new Error("Lost the connection to the Threadlines server before it answered."),
      )
      .mockResolvedValue(listed);
    const rendered = await renderPage(listed, { list });

    await expect.element(page.getByText("Couldn't load pull requests")).toBeVisible();
    await expect
      .element(page.getByText("Lost the connection to the Threadlines server before it answered."))
      .toBeVisible();
    // The page says it once; the notice would only repeat it.
    expect(document.querySelector('[data-testid="pull-requests-notice"]')).toBeNull();

    await page.getByRole("button", { name: "Try again" }).click();
    await expect.element(page.getByText("Loaded on the second try")).toBeVisible();

    await rendered.cleanup();
  });

  it("opens a row into the detail column and closes back to the list", async () => {
    const rendered = await renderPage({
      viewer: "ada",
      entries: [makeEntry()],
      errors: [],
    });

    await userEvent.click(page.getByTestId("pull-requests-row"));
    await expect.element(page.getByTestId("pull-requests-detail-column")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Close pull request details" }));
    expect(page.getByTestId("pull-requests-detail-column").elements()).toHaveLength(0);
    await expect.element(page.getByTestId("pull-requests-row")).toBeVisible();

    await rendered.cleanup();
  });

  it("keeps both open pull requests as tabs and closes back onto the other", async () => {
    const rendered = await renderPage({
      viewer: "ada",
      entries: [
        makeEntry({ number: 1, title: "First" }),
        makeEntry({ number: 2, title: "Second" }),
      ],
      errors: [],
    });

    await userEvent.click(page.getByRole("button", { name: "Open pull request #1: First" }));
    await userEvent.click(page.getByRole("button", { name: "Open pull request #2: Second" }));

    const strip = page.getByTestId("pull-request-tab-strip");
    await expect.element(strip.getByRole("tab", { name: /#1/ })).toBeVisible();
    await expect.element(strip.getByRole("tab", { name: /#2/ })).toBeVisible();

    // Closing the one on screen falls back to what is left rather than back to
    // the bare list. Both the tab and its ✕ are named by repository as well as
    // number, since two repositories can hold the same one.
    await userEvent.click(page.getByRole("button", { name: "Close threadlines/threadlines #2" }));

    await vi.waitFor(() => {
      expect(strip.getByRole("tab", { name: /#2/ }).elements()).toHaveLength(0);
    });
    await expect.element(strip.getByRole("tab", { name: /#1/ })).toBeVisible();
    await expect.element(page.getByTestId("pull-requests-detail-column")).toBeVisible();

    await rendered.cleanup();
  });

  it("walks the tab strip with the arrow keys and hands focus on after a close", async () => {
    const rendered = await renderPage({
      viewer: "ada",
      entries: [
        makeEntry({ number: 1, title: "First" }),
        makeEntry({ number: 2, title: "Second" }),
      ],
      errors: [],
    });

    await userEvent.click(page.getByRole("button", { name: "Open pull request #1: First" }));
    await userEvent.click(page.getByRole("button", { name: "Open pull request #2: Second" }));

    const strip = page.getByTestId("pull-request-tab-strip");
    const second = strip.getByRole("tab", { name: /#2/ });
    await userEvent.click(second);
    // The arrows only move the detail; handing the cursor to the new title
    // would end the walk on its first step.
    await userEvent.keyboard("{ArrowLeft}");
    // The title is what used to take the cursor, so the check waits until it is
    // on screen before asking where the cursor is.
    await expect
      .element(page.getByRole("heading", { name: "Add the pull requests page" }))
      .toBeVisible();
    const walked = document.activeElement;
    expect(walked?.getAttribute("role")).toBe("tab");
    expect(walked?.textContent).toContain("#1");
    expect(walked?.getAttribute("aria-selected")).toBe("true");

    // A ✕ pressed from the keyboard takes its own element away, so the tab that
    // steps into its place takes the cursor.
    const close = page.getByRole("button", { name: "Close threadlines/threadlines #1" });
    close.element().focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => {
      const focused = document.activeElement;
      expect(focused?.getAttribute("role")).toBe("tab");
      expect(focused?.textContent).toContain("#2");
    });

    await rendered.cleanup();
  });

  it("steps back to the list from the detail on a phone", async () => {
    await page.viewport(390, 800);
    try {
      const rendered = await renderPage({
        viewer: "ada",
        entries: [makeEntry()],
        errors: [],
      });

      await userEvent.click(page.getByTestId("pull-requests-row"));
      await expect.element(page.getByTestId("pull-requests-detail-column")).toBeVisible();
      // The detail stands in for the list here, so the way out is a step back
      // rather than the close that sits beside a visible list.
      await expect.element(page.getByTestId("pull-requests-row")).not.toBeVisible();
      expect(
        page.getByRole("button", { name: "Close pull request details" }).elements(),
      ).toHaveLength(0);

      await userEvent.click(page.getByRole("button", { name: "Back to pull requests" }));
      await expect.element(page.getByTestId("pull-requests-row")).toBeVisible();
      expect(page.getByTestId("pull-requests-detail-column").elements()).toHaveLength(0);

      await rendered.cleanup();
    } finally {
      await page.viewport(1_600, 1_300);
    }
  });

  it("narrows the list from the filters menu and gives the rows back from the chip", async () => {
    const rendered = await renderPage({
      viewer: "ada",
      entries: [
        makeEntry({ number: 1, title: "Mine", viewerIsAuthor: true }),
        makeEntry({
          number: 2,
          title: "Someone else's",
          author: { login: "grace", isBot: false, avatarUrl: null },
        }),
      ],
      errors: [],
    });

    await expect.element(page.getByText("Someone else's")).toBeVisible();
    await userEvent.click(page.getByTestId("pull-requests-filters"));
    // The authors are the ones the loaded rows carry, so ada is a line to pick
    // rather than a login to spell.
    await userEvent.click(page.getByRole("menuitem", { name: /^Author/ }));
    // The field keeps its own typing: a menu would otherwise read the letters
    // as a jump to the item that starts with them.
    await userEvent.fill(page.getByRole("textbox", { name: "Search authors" }), "ad");
    // One author at a time, so the choices are radios and a reader hears which
    // one is current.
    await vi.waitFor(() => {
      expect(
        page.getByRole("menuitemradio", { name: "grace", exact: true }).elements(),
      ).toHaveLength(0);
    });
    await userEvent.click(page.getByRole("menuitemradio", { name: "ada", exact: true }));

    await expect.element(page.getByText("Author: ada")).toBeVisible();
    // What the route would put in the URL, which is how a link keeps the filter.
    expect(lastSearch).toEqual({ author: "ada" });
    await vi.waitFor(() => {
      expect(page.getByTestId("pull-requests-row").elements()).toHaveLength(1);
    });

    await userEvent.click(page.getByRole("button", { name: "Remove filter Author: ada" }));
    await expect.element(page.getByText("Someone else's")).toBeVisible();

    await rendered.cleanup();
  });

  it("draws the conflict, the reviews, the checks and an author the host gave no picture for", async () => {
    const rendered = await renderPage({
      viewer: "ada",
      entries: [
        makeEntry({
          number: 7,
          title: "Bump the runner",
          author: { login: "dependabot[bot]", isBot: true, avatarUrl: null },
          mergeability: "conflicting",
          reviewDecision: "approved",
          checksState: "failure",
          autoMergeEnabled: true,
          labels: [{ name: "dependencies", color: "0366d6" }],
        }),
      ],
      errors: [],
    });

    await expect.element(page.getByText("Bump the runner")).toBeVisible();
    // The triangle stands in for the open glyph, and says so in words.
    expect(page.getByText("Conflicts with main").elements()).toHaveLength(1);
    // The standing instruction is a word on the meta line, not a glyph.
    expect(page.getByText("auto-merge").elements()).toHaveLength(1);
    // The reviews and the checks are both glyphs, and each carries the words
    // the row no longer spends its meta line on.
    expect(page.getByText("Approved").elements()).toHaveLength(1);
    expect(page.getByText("Some checks failed").elements()).toHaveLength(1);
    // No picture to load, so the avatar is the login's first letter.
    expect(document.querySelectorAll("#pull-requests-list img")).toHaveLength(0);
    expect(
      [...document.querySelectorAll("#pull-requests-list span")].filter(
        (element) => element.textContent === "D",
      ),
    ).toHaveLength(1);

    await rendered.cleanup();
  });

  it("names the repository of a pull request from outside the workspace", async () => {
    const rendered = await renderPage({
      viewer: "ada",
      entries: [
        makeEntry({
          number: 9,
          title: "Teach the runner to wait",
          origin: "authored",
          repository: "openai/codex",
          projectTitle: "openai/codex",
          url: "https://github.com/openai/codex/pull/9",
          viewerIsAuthor: true,
        }),
      ],
      errors: [],
    });

    // The list spans one repository, so only the row's own origin earns it a name.
    await expect.element(page.getByText("openai/codex")).toBeVisible();
    // Nothing here is checked out on that branch, so there is nothing to open.
    expect(page.getByRole("button", { name: "Review in a thread" }).elements()).toHaveLength(0);
    expect(page.getByRole("button", { name: "Open on GitHub" }).elements()).toHaveLength(1);

    await rendered.cleanup();
  });

  it("opens the checkout dialog prefilled with the pull request URL", async () => {
    const rendered = await renderPage({
      viewer: "ada",
      entries: [
        makeEntry({ number: 42, url: "https://github.com/threadlines/threadlines/pull/42" }),
      ],
      errors: [],
    });

    await expect.element(page.getByTestId("pull-requests-row")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Review in a thread" }));

    const referenceInput = page.getByPlaceholder(/URL, checkout command/);
    await expect.element(referenceInput).toBeVisible();
    await expect
      .element(referenceInput)
      .toHaveValue("https://github.com/threadlines/threadlines/pull/42");

    await rendered.cleanup();
  });

  it("keeps ordinary queue lag quiet and names queue failures and missing checks", async () => {
    const rendered = await renderPage({
      viewer: "ada",
      entries: [
        makeEntry({
          number: 11,
          title: "Waiting to queue",
          mergeQueueStatus: "enabled",
          mergeGate: "behind",
          autoMergeEnabled: true,
        }),
        makeEntry({
          number: 12,
          title: "Removed from queue",
          mergeQueueStatus: "failed",
          mergeGate: "behind",
        }),
        makeEntry({
          number: 13,
          title: "Waiting for CI",
          mergeQueueStatus: "missing-checks",
          mergeGate: "blocked",
        }),
      ],
      errors: [],
    });
    await expect.element(page.getByText("Waiting to queue")).toBeVisible();
    await expect.element(page.getByText("queue failed")).toBeVisible();
    await expect.element(page.getByText("missing checks")).toBeVisible();
    expect(page.getByText("update branch").elements()).toHaveLength(0);
    expect(page.getByTestId("pull-request-row-blocked").elements()).toHaveLength(0);
    await rendered.cleanup();
  });

  it("shows update branch and blocked status indicators on open list rows", async () => {
    const rendered = await renderPage({
      viewer: "ada",
      entries: [
        makeEntry({
          number: 1256,
          title: "Strict non-queue PR behind main",
          viewerIsAuthor: true,
          mergeGate: "blocked",
          needsBranchUpdate: true,
          autoMergeEnabled: true,
        }),
        makeEntry({
          number: 1257,
          title: "Blocked by required check",
          viewerIsAuthor: true,
          mergeGate: "blocked",
        }),
      ],
      errors: [],
    });

    await expect.element(page.getByText("Strict non-queue PR behind main")).toBeVisible();
    await expect.element(page.getByTestId("pull-request-row-merge-alert")).toBeVisible();
    await expect.element(page.getByTestId("pull-request-row-blocked")).toBeVisible();

    await rendered.cleanup();
  });

  describe("release tags on the Merged tab", () => {
    const PROJECT_KEY = `${ENVIRONMENT_ID}:${PROJECT_ID}`;

    /** Dividers, notes and rows in the order they stand on the page. */
    function listOrder(): string[] {
      return [
        ...document.querySelectorAll(
          '[data-testid="pull-requests-release-divider"], [data-testid="pull-requests-release-note"], [data-testid="pull-requests-row"]',
        ),
      ].map((element) => {
        const testId = element.getAttribute("data-testid");
        if (testId === "pull-requests-row") {
          return /#\d+/.exec(element.getAttribute("aria-label") ?? "")?.[0] ?? "?";
        }
        if (testId === "pull-requests-release-divider") {
          return `[${element.querySelector("span")?.textContent ?? ""}]`;
        }
        return element.textContent ?? "";
      });
    }

    /** Each row's release word, keyed by its number; null where it carries none. */
    function rowReleaseWords(): Record<string, string | null> {
      return Object.fromEntries(
        [...document.querySelectorAll('[data-testid="pull-requests-row"]')].map((row) => [
          /#\d+/.exec(row.getAttribute("aria-label") ?? "")?.[0] ?? "?",
          row.parentElement?.querySelector('[data-testid="pull-request-row-release"]')
            ?.textContent ?? null,
        ]),
      );
    }

    function bucket(channel: "unreleased" | "prerelease" | "stable") {
      return page.getByTestId(`pull-requests-release-bucket-${channel}`);
    }

    it("cuts a tagged project's merged list by the tags its rows shipped in", async () => {
      const rendered = await renderPage(
        {
          viewer: "ada",
          entries: makeReleaseEntries(),
          errors: [],
          projectReleases: [makeReleaseTrack()],
        },
        { start: { state: "merged" } },
      );

      await expect.element(page.getByTestId("pull-requests-release-summary")).toBeVisible();
      await expect
        .element(bucket("unreleased"))
        .toHaveAttribute("aria-label", "Unreleased: 3 pull requests");
      await expect
        .element(bucket("prerelease"))
        .toHaveAttribute(
          "aria-label",
          "In prerelease: 2 pull requests, v0.14.0-nightly.20261208.437",
        );
      await expect
        .element(bucket("stable"))
        .toHaveAttribute("aria-label", "Latest stable: 2 pull requests, v0.13.2");
      expect(bucket("unreleased").element().textContent).toContain("3 commits on main");
      // Each run of rows sits under the tag it shipped in, newest first, in the
      // order the commits landed: #1237 was touched last but landed before #1238.
      await vi.waitFor(() => {
        expect(listOrder()).toEqual([
          "#1240",
          "#1238",
          "#1237",
          "[v0.14.0-nightly.20261208.437]",
          "#1235",
          "[v0.13.3-nightly.20261207.435]",
          "#1231",
          "[v0.13.2]",
          "#1228",
          "#1226",
          "[Other branches]",
          "#1230",
        ]);
      });
      // The dividers already say where each row shipped.
      expect(page.getByTestId("pull-request-row-release").elements()).toHaveLength(0);

      await rendered.cleanup();
    });

    it("narrows to one bucket and shows every row again on a second press", async () => {
      const rendered = await renderPage(
        {
          viewer: "ada",
          entries: makeReleaseEntries(),
          errors: [],
          projectReleases: [makeReleaseTrack()],
        },
        { start: { state: "merged" } },
      );

      await userEvent.click(bucket("prerelease"));
      await expect.element(bucket("prerelease")).toHaveAttribute("aria-pressed", "true");
      expect(lastSearch).toEqual({ release: "prerelease" });
      await vi.waitFor(() => {
        expect(listOrder()).toEqual([
          "[v0.14.0-nightly.20261208.437]",
          "#1235",
          "[v0.13.3-nightly.20261207.435]",
          "#1231",
        ]);
      });

      await userEvent.click(bucket("prerelease"));
      await expect.element(bucket("prerelease")).toHaveAttribute("aria-pressed", "false");
      expect(lastSearch).toEqual({});
      await vi.waitFor(() => {
        expect(page.getByTestId("pull-requests-row").elements()).toHaveLength(8);
      });

      await rendered.cleanup();
    });

    it("offers two buckets on a stable-only repository and warns once five wait unreleased", async () => {
      const unreleased = [1250, 1249, 1248, 1247, 1246].map((number, index) =>
        makeMergedEntry(number, `Unreleased change ${number}`, {
          channel: "unreleased",
          commitIndex: index,
        }),
      );
      const rendered = await renderPage(
        {
          viewer: "ada",
          entries: [
            ...unreleased,
            makeMergedEntry(1228, "Add Gitea and Forgejo providers", {
              channel: "stable",
              tag: "v0.13.2",
              commitIndex: 5,
            }),
          ],
          errors: [],
          projectReleases: [
            makeReleaseTrack({
              unreleasedCommitCount: 5,
              prereleaseCommitCount: 0,
              prereleases: [],
              latestStable: {
                tag: "v0.13.2",
                sha: SHA("b"),
                taggedAt: "2026-08-28T12:00:00.000Z",
                commitIndex: 5,
              },
            }),
          ],
        },
        { start: { state: "merged" } },
      );

      await expect.element(bucket("unreleased")).toBeVisible();
      await expect.element(bucket("stable")).toBeVisible();
      expect(bucket("prerelease").elements()).toHaveLength(0);
      const count = bucket("unreleased").element().querySelector("span:nth-child(2)");
      expect(count?.textContent).toBe("5");
      expect(count?.className).toContain("text-warning-foreground");

      await rendered.cleanup();
    });

    it("lets the bucket go when the project changes or the tab leaves Merged", async () => {
      const rendered = await renderPage(
        {
          viewer: "ada",
          entries: makeReleaseEntries(),
          errors: [],
          projectReleases: [makeReleaseTrack()],
        },
        {
          start: {
            state: "merged",
            filters: { ...EMPTY_PULL_REQUEST_FILTERS, project: PROJECT_KEY, release: "prerelease" },
          },
        },
      );

      await expect.element(bucket("prerelease")).toHaveAttribute("aria-pressed", "true");
      await vi.waitFor(() => {
        expect(page.getByTestId("pull-requests-row").elements()).toHaveLength(2);
      });

      // Clearing the project takes the bucket with it, even though the list is
      // still one project and the summary stays.
      await userEvent.click(
        page.getByRole("button", { name: "Remove filter Project: Threadlines" }),
      );
      expect(lastSearch).toEqual({});
      await expect.element(bucket("prerelease")).toHaveAttribute("aria-pressed", "false");
      await vi.waitFor(() => {
        expect(page.getByTestId("pull-requests-row").elements()).toHaveLength(8);
      });

      await userEvent.click(bucket("stable"));
      expect(lastSearch).toEqual({ release: "stable" });
      await userEvent.click(page.getByRole("tab", { name: "Closed" }));
      expect(lastSearch).toEqual({});
      expect(page.getByTestId("pull-requests-release-summary").elements()).toHaveLength(0);

      await rendered.cleanup();
    });

    it("shows the release summary and distinct row tags across several projects when one is tagged", async () => {
      const otherProject = ProjectId.make("project-docs");
      const rendered = await renderPage(
        {
          viewer: "ada",
          entries: [
            ...makeReleaseEntries(),
            makeMergedEntry(77, "Fix a typo in the docs", undefined, {
              projectId: otherProject,
              projectTitle: "Docs",
              repository: "threadlines/docs",
              url: "https://github.com/threadlines/docs/pull/77",
            }),
          ],
          errors: [],
          projectReleases: [makeReleaseTrack()],
        },
        { start: { state: "merged" } },
      );

      await vi.waitFor(() => {
        expect(page.getByTestId("pull-requests-row").elements()).toHaveLength(9);
      });
      await expect.element(page.getByTestId("pull-requests-release-summary")).toBeVisible();
      expect(bucket("unreleased").element().textContent).toContain(
        "3 commits on main · Threadlines",
      );
      expect(page.getByTestId("pull-requests-release-divider").elements()).toHaveLength(0);
      expect(rowReleaseWords()).toEqual({
        "#1240": "unreleased",
        "#1237": "unreleased",
        "#1238": "unreleased",
        "#1235": "nightly.20261208.437",
        "#1231": "nightly.20261207.435",
        "#1228": "v0.13.2",
        "#1226": "v0.13.2",
        "#1230": null,
        "#77": null,
      });

      // Clicking a release bucket narrows All projects to matching tagged rows.
      await userEvent.click(bucket("prerelease"));
      await expect.element(bucket("prerelease")).toHaveAttribute("aria-pressed", "true");
      await vi.waitFor(() => {
        expect(Object.keys(rowReleaseWords()).toSorted()).toEqual(["#1231", "#1235"]);
      });

      // Pressing again restores all rows, including untagged projects.
      await userEvent.click(bucket("prerelease"));
      await vi.waitFor(() => {
        expect(page.getByTestId("pull-requests-row").elements()).toHaveLength(9);
      });

      await rendered.cleanup();
    });

    it("aggregates the summary strip across multiple tagged projects in All projects", async () => {
      const cliProject = ProjectId.make("project-cli");
      const docsProject = ProjectId.make("project-docs");
      const rendered = await renderPage(
        {
          viewer: "ada",
          entries: [
            ...makeReleaseEntries(),
            makeMergedEntry(
              214,
              "Stream headless JSON events",
              { channel: "unreleased", commitIndex: 0 },
              {
                projectId: cliProject,
                projectTitle: "CLI",
                repository: "threadlines/cli",
                url: "https://github.com/threadlines/cli/pull/214",
              },
            ),
            makeMergedEntry(
              212,
              "Retry transient reconnect errors",
              { channel: "unreleased", commitIndex: 1 },
              {
                projectId: cliProject,
                projectTitle: "CLI",
                repository: "threadlines/cli",
                url: "https://github.com/threadlines/cli/pull/212",
              },
            ),
            makeMergedEntry(
              205,
              "Honor NO_COLOR in subcommands",
              { channel: "stable", tag: "v1.4.0", commitIndex: 4 },
              {
                projectId: cliProject,
                projectTitle: "CLI",
                repository: "threadlines/cli",
                url: "https://github.com/threadlines/cli/pull/205",
              },
            ),
            makeMergedEntry(77, "Fix a typo in the docs", undefined, {
              projectId: docsProject,
              projectTitle: "Docs",
              repository: "threadlines/docs",
              url: "https://github.com/threadlines/docs/pull/77",
            }),
          ],
          errors: [],
          projectReleases: [
            makeReleaseTrack(),
            makeReleaseTrack({
              projectId: cliProject,
              unreleasedCommitCount: 2,
              prereleases: [],
              latestStable: {
                tag: "v1.4.0",
                sha: SHA("e"),
                taggedAt: "2026-08-25T12:00:00.000Z",
                commitIndex: 4,
              },
            }),
          ],
        },
        { start: { state: "merged" } },
      );

      await vi.waitFor(() => {
        expect(page.getByTestId("pull-requests-row").elements()).toHaveLength(12);
      });
      await expect
        .element(bucket("unreleased"))
        .toHaveAttribute("aria-label", "Unreleased: 5 pull requests, across 2 projects");
      expect(bucket("unreleased").element().textContent).toContain("5 commits across 2 projects");
      const unreleasedCount = bucket("unreleased").element().querySelector("span:nth-child(2)");
      expect(unreleasedCount?.className).toContain("text-warning-foreground");
      expect(bucket("stable").element().textContent).toContain("2 projects");

      await userEvent.click(bucket("stable"));
      await vi.waitFor(() => {
        expect(Object.keys(rowReleaseWords()).toSorted()).toEqual(["#1226", "#1228", "#205"]);
      });

      await rendered.cleanup();
    });

    it("leaves an untagged repository's merged list as it was and ignores a stale bucket", async () => {
      const rendered = await renderPage(
        { viewer: "ada", entries: makeReleaseEntries(), errors: [] },
        {
          start: { state: "merged", filters: { ...EMPTY_PULL_REQUEST_FILTERS, release: "stable" } },
        },
      );

      await vi.waitFor(() => {
        expect(page.getByTestId("pull-requests-row").elements()).toHaveLength(8);
      });
      expect(page.getByTestId("pull-requests-release-summary").elements()).toHaveLength(0);
      expect(page.getByTestId("pull-requests-release-divider").elements()).toHaveLength(0);

      await rendered.cleanup();
    });

    it("keeps a flat list with a release word per row under the size sorts", async () => {
      const rendered = await renderPage(
        {
          viewer: "ada",
          entries: makeReleaseEntries(),
          errors: [],
          projectReleases: [makeReleaseTrack()],
        },
        { start: { state: "merged", sort: "largest" } },
      );

      await expect.element(page.getByTestId("pull-requests-release-summary")).toBeVisible();
      await vi.waitFor(() => {
        expect(page.getByTestId("pull-requests-row").elements()).toHaveLength(8);
      });
      expect(page.getByTestId("pull-requests-release-divider").elements()).toHaveLength(0);
      expect(rowReleaseWords()["#1235"]).toBe("nightly.20261208.437");

      await userEvent.click(bucket("stable"));
      await vi.waitFor(() => {
        expect(Object.keys(rowReleaseWords()).toSorted()).toEqual(["#1226", "#1228"]);
      });

      await rendered.cleanup();
    });

    it("explains a latest stable tag older than the 30 loaded rows", async () => {
      const entries = Array.from({ length: 30 }, (_, index) =>
        makeMergedEntry(2000 - index, `Nightly change ${index + 1}`, {
          channel: "prerelease",
          tag: "v0.14.0-nightly.20261208.437",
          commitIndex: index + 3,
        }),
      );
      const rendered = await renderPage(
        {
          viewer: "ada",
          entries,
          errors: [],
          projectReleases: [
            makeReleaseTrack({
              latestStable: {
                tag: "v0.13.2",
                sha: SHA("b"),
                taggedAt: "2026-08-20T12:00:00.000Z",
                commitIndex: 48,
              },
              prereleases: [
                {
                  tag: "v0.14.0-nightly.20261208.437",
                  sha: SHA("c"),
                  taggedAt: "2026-08-31T12:00:00.000Z",
                  commitIndex: 3,
                  commitCount: 45,
                },
              ],
            }),
          ],
        },
        { start: { state: "merged" } },
      );

      await expect
        .element(
          page.getByText(
            "48 commits since v0.13.2 · showing the 30 most recent merged pull requests",
          ),
        )
        .toBeInTheDocument();

      await userEvent.click(bucket("stable"));
      await expect
        .element(
          page.getByText(
            "v0.13.2 is older than the 30 most recent merged pull requests. 48 commits landed on main since.",
          ),
        )
        .toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Show all merged" }));
      expect(lastSearch).toEqual({});
      await vi.waitFor(() => {
        expect(page.getByTestId("pull-requests-row").elements()).toHaveLength(30);
      });

      await rendered.cleanup();
    });

    it("notes direct commits when no unreleased pull request accounts for them", async () => {
      const rendered = await renderPage(
        {
          viewer: "ada",
          entries: makeReleaseEntries().filter((entry) => entry.release?.channel !== "unreleased"),
          errors: [],
          projectReleases: [makeReleaseTrack({ unreleasedCommitCount: 2 })],
        },
        { start: { state: "merged" } },
      );

      await expect
        .element(bucket("unreleased"))
        .toHaveAttribute("aria-label", "Unreleased: 0 pull requests");
      expect(bucket("unreleased").element().textContent).toContain("2 commits on main");
      await vi.waitFor(() => {
        expect(listOrder().slice(0, 3)).toEqual([
          "2 direct commits on main",
          "[v0.14.0-nightly.20261208.437]",
          "#1235",
        ]);
      });

      await rendered.cleanup();
    });
  });
});
