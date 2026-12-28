import "../../index.css";

import {
  EnvironmentId,
  ProjectId,
  type EnvironmentApi,
  type ExecutionEnvironmentDescriptor,
  type PullRequestDetail,
  type PullRequestListEntry,
  type PullRequestListResult,
  type PullRequestListState,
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

  it("loads the rest of a release when its box is picked, and offers a retry when that fails", async () => {
    const shipped = (number: number, title: string, commitIndex: number) =>
      makeEntry({
        number,
        title,
        state: "merged",
        url: `https://github.com/threadlines/threadlines/pull/${number}`,
        release: { channel: "stable", tag: "v0.15.2", commitIndex },
      });
    const recent: PullRequestListResult = {
      viewer: "ada",
      entries: [
        {
          ...shipped(9, "Merged after the release", 0),
          release: { channel: "unreleased", commitIndex: 0 },
        },
      ],
      errors: [],
      projectReleases: [
        {
          projectId: PROJECT_ID,
          defaultBranch: "main",
          headSha: "a".repeat(40),
          unreleasedCommitCount: 1,
          prereleaseCommitCount: 0,
          prereleases: [],
          latestStable: {
            tag: "v0.15.2",
            sha: "b".repeat(40),
            taggedAt: "2026-08-28T12:00:00.000Z",
            commitIndex: 1,
            commitCount: 2,
          },
          isShallow: false,
        },
      ],
    };
    let releaseReads = 0;
    const list = vi.fn(
      async (input?: { readonly release?: string }): Promise<PullRequestListResult> => {
        if (input?.release === undefined) return recent;
        releaseReads += 1;
        if (releaseReads === 1) throw new Error("HTTP 502");
        return {
          viewer: "ada",
          entries: [shipped(8, "Shipped in the release", 1), shipped(7, "Shipped first", 2)],
          errors: [],
        };
      },
    );
    const rendered = await renderPage(recent, { list, start: { state: "merged" } });

    const stable = page.getByTestId("pull-requests-release-bucket-stable");
    await expect.element(stable).toHaveAttribute("aria-label", "Latest stable: 2 commits, v0.15.2");
    // Nothing past the recent rows is read until someone asks for it.
    expect(releaseReads).toBe(0);

    await userEvent.click(stable);
    await expect.element(page.getByText("Couldn't load these pull requests.")).toBeVisible();
    expect(list).toHaveBeenCalledWith({
      state: "merged",
      release: "stable",
      includeAuthored: false,
    });

    await page.getByRole("button", { name: "Try again" }).click();
    await expect.element(page.getByText("Shipped in the release")).toBeVisible();
    await expect.element(page.getByText("Shipped first")).toBeVisible();
    await expect.element(page.getByText("Merged after the release")).not.toBeInTheDocument();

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
});
