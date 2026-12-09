import "../../index.css";

import {
  EnvironmentId,
  ProjectId,
  type EnvironmentApi,
  type ExecutionEnvironmentDescriptor,
  type IssueDetail,
  type IssueListEntry,
  type IssueListInput,
  type IssueListResult,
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
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { cleanup, render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import {
  resetSavedEnvironmentRuntimeStoreForTests,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../../rpc/atomRegistry";
import { useStore } from "../../store";
import { SidebarProvider } from "../ui/sidebar";
import { IssuesView } from "./IssuesView";
import {
  DEFAULT_ISSUE_SORT,
  EMPTY_ISSUE_FILTERS,
  type IssueFilters,
  type IssueSelection,
} from "./issues.logic";
import { resetIssueTabsForTests } from "./issueTabsStore";

const ENVIRONMENT_ID = EnvironmentId.make("issues-browser-test");
const PROJECT_ID = ProjectId.make("project-threadlines");

const DESCRIPTOR: ExecutionEnvironmentDescriptor = {
  environmentId: ENVIRONMENT_ID,
  label: "This Mac",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.0-test",
  capabilities: { repositoryIdentity: true, pullRequests: true, issues: true },
};

function makeEntry(overrides: Partial<IssueListEntry> = {}): IssueListEntry {
  return {
    provider: "github",
    host: "github.com",
    container: "acme/api",
    number: 101,
    title: "Handle retry jitter on webhook delivery",
    url: "https://github.com/acme/api/issues/101",
    state: "open",
    stateReason: null,
    author: { login: "ada", isBot: false, avatarUrl: null },
    assignees: [{ login: "will", isBot: false, avatarUrl: null }],
    labels: [{ name: "bug", color: "d73a4a" }],
    commentCount: 3,
    createdAt: "2026-09-01T10:00:00.000Z",
    updatedAt: "2026-09-05T12:00:00.000Z",
    closedAt: null,
    viewerIsAuthor: false,
    viewerIsAssigned: true,
    viewerWriteAccess: "allowed",
    repositories: [
      {
        repository: "acme/api",
        httpsUrl: "https://github.com/acme/api.git",
        sshUrl: "git@github.com:acme/api.git",
      },
    ],
    inWorkspace: false,
    ...overrides,
  };
}

function makeDetail(overrides: Partial<IssueDetail> = {}): IssueDetail {
  return {
    ...makeEntry(),
    body: "Webhook retries cluster together after a brief outage.",
    bodyFormat: "markdown",
    viewer: {
      canWrite: true,
      writeAccess: "allowed",
      canManage: true,
      canComment: true,
    },
    capabilities: {
      comment: true,
      editIssue: true,
      editComment: true,
      closeReopen: true,
      closeReasons: true,
      reactions: true,
      labels: true,
      assignees: true,
      create: true,
      listLabelCandidates: true,
      listAssigneeCandidates: true,
    },
    linkedPullRequests: [],
    reactions: [],
    comments: [],
    commentsHasMore: false,
    commentsNextCursor: null,
    ...overrides,
  };
}

function createTestRouter(children: ReactNode) {
  const rootRoute = createRootRoute({ component: () => children });
  const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/" });
  return createRouter({
    routeTree: rootRoute.addChildren([indexRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
}

function StatefulIssuesHarness() {
  const [scope, setScope] = useState<"maintained" | "authored" | "assigned">("maintained");
  const [state, setState] = useState<"open" | "closed">("open");
  const [selection, setSelection] = useState<IssueSelection | null>(null);
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<IssueFilters>(EMPTY_ISSUE_FILTERS);
  const [sort, setSort] = useState(DEFAULT_ISSUE_SORT);

  return (
    <div className="h-screen w-screen overflow-hidden bg-background text-foreground">
      <SidebarProvider defaultOpen>
        <IssuesView
          scope={scope}
          state={state}
          selection={selection}
          query={query}
          filters={filters}
          sort={sort}
          onScopeChange={setScope}
          onStateChange={setState}
          onSelectionChange={setSelection}
          onQueryChange={setQuery}
          onFiltersChange={setFilters}
          onSortChange={setSort}
        />
      </SidebarProvider>
    </div>
  );
}

function seedStore() {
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
            cwd: "/Users/will/projects/threadlines",
            repositoryIdentity: null,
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
  useSavedEnvironmentRuntimeStore.setState({
    byId: {
      [ENVIRONMENT_ID]: {
        environmentId: ENVIRONMENT_ID,
        connectionState: "connected",
        descriptor: DESCRIPTOR,
      } as never,
    },
  });
}

afterEach(async () => {
  await cleanup();
  __resetEnvironmentApiOverridesForTests();
  resetSavedEnvironmentRuntimeStoreForTests();
  resetAppAtomRegistryForTests();
  resetIssueTabsForTests();
});

describe("IssuesView", () => {
  it("supports scope/state switching, Load more pagination, Bitbucket notice, tabs, New issue, and host-safe Clone & start thread", async () => {
    seedStore();
    const listCalls: IssueListInput[] = [];
    const cloneMock = vi.fn(async () => ({
      cwd: "/Users/will/projects/api",
      repository: "acme/api",
    }));
    const dispatchCommandMock = vi.fn(async () => undefined);
    const createMock = vi.fn(async (input) => ({
      provider: input.provider,
      host: input.host,
      container: input.container,
      number: 555,
      title: input.title,
      url: "https://github.com/acme/api/issues/555",
      state: "open" as const,
    }));

    const page1: IssueListResult = {
      entries: [
        makeEntry({ number: 101, title: "Handle retry jitter on webhook delivery" }),
        makeEntry({
          provider: "gitlab",
          host: "gitlab.corp.internal",
          container: "platform/worker",
          number: 22,
          title: "Queue worker memory spike",
          url: "https://gitlab.corp.internal/platform/worker/-/issues/22",
          repositories: [
            {
              repository: "platform/worker",
              httpsUrl: "https://gitlab.corp.internal/platform/worker.git",
              sshUrl: "git@gitlab.corp.internal:platform/worker.git",
            },
          ],
        }),
      ],
      containers: [
        {
          provider: "github",
          host: "github.com",
          container: "acme/api",
          label: "acme/api",
          openIssueCount: 3,
          viewerWriteAccess: "allowed",
          repositories: [
            {
              repository: "acme/api",
              httpsUrl: "https://github.com/acme/api.git",
              sshUrl: "git@github.com:acme/api.git",
            },
          ],
          inWorkspace: false,
        },
      ],
      hosts: [
        { provider: "github", host: "github.com", account: "will", status: "ready", detail: null },
        {
          provider: "bitbucket",
          host: "bitbucket.org",
          account: null,
          status: "unsupported",
          detail: "Bitbucket Cloud removed its built-in issue tracker in August 2026.",
        },
      ],
      nextCursor: "cursor-page-2",
      hasMore: true,
      errors: [],
    };
    const page2: IssueListResult = {
      ...page1,
      entries: [
        makeEntry({
          provider: "azure-devops",
          host: "dev.azure.com",
          container: "myorg/Platform",
          number: 77,
          workItemType: "Bug",
          hostState: "Doing",
          title: "Fix Azure Boards state sync",
          url: "https://dev.azure.com/myorg/Platform/_workitems/edit/77",
        }),
      ],
      nextCursor: null,
      hasMore: false,
    };

    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      issues: {
        list: vi.fn(async (input: IssueListInput) => {
          listCalls.push(input);
          if (input.cursor === "cursor-page-2") return page2;
          return page1;
        }),
        detail: vi.fn(async (ref) =>
          makeDetail({
            provider: ref.provider,
            host: ref.host,
            container: ref.container,
            number: ref.number,
            title:
              ref.number === 555
                ? "Newly filed issue"
                : ref.number === 22
                  ? "Queue worker memory spike"
                  : "Handle retry jitter on webhook delivery",
            repositories: [
              {
                repository: ref.container,
                httpsUrl: `https://${ref.host}/${ref.container}.git`,
                sshUrl: `git@${ref.host}:${ref.container}.git`,
              },
            ],
          }),
        ),
        comments: vi.fn(async () => ({ comments: [], hasMore: false, nextCursor: null })),
        candidates: vi.fn(async () => ({
          labels: [{ name: "bug", color: "d73a4a" }],
          assignees: [{ login: "will", isBot: false, avatarUrl: null }],
        })),
        create: createMock,
        comment: vi.fn(async () => ({ id: "c1", url: null })),
        update: vi.fn(async () => undefined),
        updateComment: vi.fn(async () => undefined),
        setState: vi.fn(async () => ({
          state: "closed" as const,
          stateReason: "completed" as const,
        })),
        setReaction: vi.fn(async () => undefined),
      },
      sourceControl: {
        cloneRepository: cloneMock,
      },
      orchestration: {
        dispatchCommand: dispatchCommandMock,
      },
    } as unknown as EnvironmentApi);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createTestRouter(<StatefulIssuesHarness />);
    await router.load();

    await render(
      <AppAtomRegistryProvider>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AppAtomRegistryProvider>,
    );

    // First page renders rows and Bitbucket unsupported notice.
    await expect.element(page.getByText("Handle retry jitter on webhook delivery")).toBeVisible();
    await expect.element(page.getByTestId("issues-notice")).toBeVisible();
    await expect.element(page.getByText(/Bitbucket native issues are unavailable/i)).toBeVisible();

    // Load more appends page 2.
    await userEvent.click(page.getByTestId("issues-load-more"));
    await expect.element(page.getByText("Fix Azure Boards state sync")).toBeVisible();

    // Switch scope to Opened by me and state to Closed.
    await userEvent.click(page.getByRole("tab", { name: "Opened by me" }));
    await userEvent.click(page.getByTestId("issues-state-closed"));
    await vi.waitFor(() => {
      expect(listCalls.some((call) => call.scope === "authored" && call.state === "closed")).toBe(
        true,
      );
    });

    // Open an issue and verify tab strip + detail panel.
    await userEvent.click(page.getByRole("button", { name: /Queue worker memory spike/ }));
    await expect.element(page.getByTestId("issue-tab-strip")).toBeVisible();
    await expect
      .element(page.getByTestId("issue-detail-title"))
      .toHaveTextContent("Queue worker memory spike");

    // Clone & start thread uses the self-hosted GitLab host and verified clone URL.
    await userEvent.click(page.getByTestId("issue-start-thread-button"));
    await expect.element(page.getByTestId("clone-issue-repo-dialog")).toBeVisible();
    await userEvent.click(page.getByTestId("clone-issue-repo-submit"));
    await vi.waitFor(() => {
      expect(cloneMock).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "gitlab",
          host: "gitlab.corp.internal",
          remoteUrl: "https://gitlab.corp.internal/platform/worker.git",
        }),
      );
    });

    // Create a new issue from the dialog.
    await userEvent.click(page.getByTestId("issues-new-button"));
    await expect.element(page.getByTestId("create-issue-dialog")).toBeVisible();
    await userEvent.fill(page.getByTestId("create-issue-title-input"), "Newly filed issue");
    await userEvent.click(page.getByTestId("create-issue-submit"));
    await vi.waitFor(() => {
      expect(createMock).toHaveBeenCalledWith(
        expect.objectContaining({
          container: "acme/api",
          title: "Newly filed issue",
        }),
      );
    });
  });

  it("shows Jira keys, offers Start thread for repo-less issues, and files Jira issues with a type and accountId", async () => {
    seedStore();
    const createMock = vi.fn(async (input) => ({
      provider: input.provider,
      host: input.host,
      container: input.container,
      number: 124,
      displayKey: "ENG-124",
      title: input.title,
      url: "https://acme.atlassian.net/browse/ENG-124",
      state: "open" as const,
    }));
    const candidatesMock = vi.fn(async (input: { readonly query?: string }) => ({
      labels: [{ name: "checkout", color: null }],
      assignees:
        input.query === "gra"
          ? [{ login: "Grace Hopper", id: "acc-grace", isBot: false, avatarUrl: null }]
          : [{ login: "Will", id: "acc-will", isBot: false, avatarUrl: null }],
      workItemTypes: ["Task", "Bug", "Story", "Epic"],
    }));
    const jiraEntry = makeEntry({
      provider: "jira",
      host: "acme.atlassian.net",
      container: "ENG",
      number: 123,
      displayKey: "ENG-123",
      title: "Checkout totals drift",
      url: "https://acme.atlassian.net/browse/ENG-123",
      labels: [],
      repositories: [],
    });
    const result: IssueListResult = {
      entries: [jiraEntry],
      containers: [
        {
          provider: "jira",
          host: "acme.atlassian.net",
          container: "ENG",
          label: "Engineering",
          openIssueCount: 1,
          viewerWriteAccess: "allowed",
          repositories: [],
          inWorkspace: false,
        },
      ],
      hosts: [
        {
          provider: "jira",
          host: "acme.atlassian.net",
          account: "will@acme.dev",
          status: "ready",
          detail: null,
        },
      ],
      nextCursor: null,
      hasMore: false,
      errors: [],
    };

    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      issues: {
        list: vi.fn(async () => result),
        detail: vi.fn(async (ref) =>
          makeDetail({
            ...jiraEntry,
            number: ref.number,
            displayKey: `ENG-${ref.number}`,
            capabilities: {
              comment: true,
              editIssue: true,
              editComment: true,
              closeReopen: true,
              closeReasons: false,
              reactions: false,
              labels: true,
              assignees: true,
              create: true,
              listLabelCandidates: true,
              listAssigneeCandidates: true,
            },
          }),
        ),
        comments: vi.fn(async () => ({ comments: [], hasMore: false, nextCursor: null })),
        candidates: candidatesMock,
        create: createMock,
        comment: vi.fn(async () => ({ id: "c1", url: null })),
        update: vi.fn(async () => undefined),
        updateComment: vi.fn(async () => undefined),
        setState: vi.fn(async () => ({ state: "closed" as const, stateReason: null })),
        setReaction: vi.fn(async () => undefined),
      },
    } as unknown as EnvironmentApi);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createTestRouter(<StatefulIssuesHarness />);
    await router.load();
    await render(
      <AppAtomRegistryProvider>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AppAtomRegistryProvider>,
    );

    const row = page.getByRole("button", { name: /issue ENG-123 in ENG: Checkout totals drift/ });
    await expect.element(row).toBeInTheDocument();
    await expect
      .element(page.getByTestId("issues-list-rows").getByText("ENG-123", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByTestId("issues-row-start-thread"))
      .toHaveAttribute("aria-label", "Start thread");

    await userEvent.click(row);
    await expect
      .element(page.getByTestId("issue-tab-strip").getByText("ENG-123", { exact: true }))
      .toBeVisible();
    await expect
      .element(page.getByTestId("issue-start-thread-button"))
      .toHaveTextContent("Start thread");

    // File a Jira bug assigned by accountId found through a server-side search.
    await userEvent.click(page.getByTestId("issues-new-button"));
    await expect.element(page.getByTestId("create-issue-dialog")).toBeVisible();
    await userEvent.click(
      page.getByTestId("create-issue-jira-type").getByRole("radio", { name: "Bug" }),
    );
    await userEvent.fill(page.getByTestId("create-issue-title-input"), "Refund rounding is off");
    await userEvent.fill(page.getByTestId("create-issue-assignee-search"), "gra");
    await vi.waitFor(() => {
      expect(candidatesMock).toHaveBeenCalledWith(expect.objectContaining({ query: "gra" }));
    });
    await userEvent.click(page.getByRole("button", { name: "Grace Hopper" }));
    await userEvent.click(page.getByTestId("create-issue-submit"));
    await vi.waitFor(() => {
      expect(createMock).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "jira",
          container: "ENG",
          title: "Refund rounding is off",
          workItemType: "Bug",
          assignees: ["acc-grace"],
        }),
      );
    });
  });

  it("offers Connect Jira Cloud when nothing is signed in and saves a normalized site", async () => {
    seedStore();
    useSavedEnvironmentRuntimeStore.setState({
      byId: {
        [ENVIRONMENT_ID]: {
          environmentId: ENVIRONMENT_ID,
          connectionState: "connected",
          descriptor: {
            ...DESCRIPTOR,
            capabilities: { ...DESCRIPTOR.capabilities, issuesJira: true },
          },
        } as never,
      },
    });
    const saveMock = vi.fn(async (input: { readonly site: string; readonly email: string }) => ({
      sites: [
        {
          host: input.site,
          account: "Will",
          accountId: "acc-will",
          email: input.email,
          source: "saved" as const,
          status: "authenticated" as const,
          detail: null,
        },
      ],
    }));
    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      issues: {
        list: vi.fn(async () => ({
          entries: [],
          containers: [],
          hosts: [],
          nextCursor: null,
          hasMore: false,
          errors: [],
        })),
        jiraStatus: vi.fn(async () => ({ sites: [] })),
        jiraSaveCredentials: saveMock,
      },
    } as unknown as EnvironmentApi);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createTestRouter(<StatefulIssuesHarness />);
    await router.load();
    await render(
      <AppAtomRegistryProvider>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AppAtomRegistryProvider>,
    );

    await expect.element(page.getByTestId("issues-signin-empty")).toBeVisible();
    await userEvent.click(page.getByTestId("issues-connect-jira"));
    await userEvent.fill(
      page.getByLabelText("Jira Cloud site"),
      "https://Acme.atlassian.net/jira/",
    );
    await userEvent.fill(page.getByLabelText("Atlassian email"), "will@acme.dev");
    await userEvent.fill(page.getByLabelText("API token"), "ATATT-test");
    await userEvent.click(page.getByRole("button", { name: "Verify and save" }));
    await vi.waitFor(() => {
      expect(saveMock).toHaveBeenCalledWith({
        site: "acme.atlassian.net",
        email: "will@acme.dev",
        apiToken: "ATATT-test",
      });
    });
  });

  it("prefixes Gitea/Codeberg/custom-port hosts in rows, filters, and create dialog and loads Gitea candidates", async () => {
    seedStore();
    useSavedEnvironmentRuntimeStore.setState({
      byId: {
        [ENVIRONMENT_ID]: {
          environmentId: ENVIRONMENT_ID,
          connectionState: "connected",
          descriptor: {
            ...DESCRIPTOR,
            capabilities: { ...DESCRIPTOR.capabilities, issuesGitea: true },
          },
        } as never,
      },
    });

    const candidatesMock = vi.fn(async () => ({
      labels: [{ name: "infra", color: "1d76db" }],
      assignees: [{ login: "alice", avatarUrl: null, isBot: false }],
    }));
    const createMock = vi.fn(async (input: Record<string, unknown>) => ({
      provider: "gitea" as const,
      host: String(input.host),
      container: String(input.container),
      number: 13,
      title: String(input.title),
      url: `https://${String(input.host)}/${String(input.container)}/issues/13`,
      state: "open" as const,
    }));
    const listMock = vi.fn(async (_input: IssueListInput): Promise<IssueListResult> => ({
      entries: [
        makeEntry({
          provider: "gitea",
          host: "codeberg.org",
          container: "team/app",
          number: 12,
          title: "Codeberg issue",
          url: "https://codeberg.org/team/app/issues/12",
        }),
        makeEntry({
          provider: "gitea",
          host: "git.corp.internal:8443",
          container: "team/app",
          number: 7,
          title: "Custom port Forgejo issue",
          url: "https://git.corp.internal:8443/team/app/issues/7",
        }),
        makeEntry({
          provider: "github",
          host: "github.com",
          container: "team/app",
          number: 101,
          title: "GitHub issue",
          url: "https://github.com/team/app/issues/101",
        }),
      ],
      containers: [
        {
          provider: "gitea",
          host: "codeberg.org",
          container: "team/app",
          label: "team/app",
          openIssueCount: 1,
          viewerWriteAccess: "allowed",
          repositories: [],
          inWorkspace: true,
        },
        {
          provider: "gitea",
          host: "git.corp.internal:8443",
          container: "team/app",
          label: "team/app",
          openIssueCount: 1,
          viewerWriteAccess: "allowed",
          repositories: [],
          inWorkspace: true,
        },
        {
          provider: "github",
          host: "github.com",
          container: "team/app",
          label: "team/app",
          openIssueCount: 1,
          viewerWriteAccess: "allowed",
          repositories: [],
          inWorkspace: true,
        },
      ],
      hosts: [
        {
          provider: "gitea",
          host: "codeberg.org",
          account: "alice",
          status: "ready",
          detail: null,
        },
        {
          provider: "gitea",
          host: "git.corp.internal:8443",
          account: "alice",
          status: "ready",
          detail: null,
        },
        { provider: "github", host: "github.com", account: "alice", status: "ready", detail: null },
      ],
      nextCursor: null,
      hasMore: false,
      errors: [],
    }));

    __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
      issues: {
        list: listMock,
        detail: vi.fn(async () =>
          makeDetail({
            provider: "gitea",
            host: "codeberg.org",
            container: "team/app",
            number: 13,
            title: "Created on Codeberg",
          }),
        ),
        comments: vi.fn(async () => ({ comments: [], hasMore: false, nextCursor: null })),
        candidates: candidatesMock,
        create: createMock,
        comment: vi.fn(async () => ({ id: "1", url: null })),
        update: vi.fn(async () => undefined),
        updateComment: vi.fn(async () => undefined),
        setState: vi.fn(async () => ({ state: "closed" as const, stateReason: null })),
        setReaction: vi.fn(async () => undefined),
      },
    } as unknown as EnvironmentApi);

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const router = createTestRouter(<StatefulIssuesHarness />);
    await router.load();
    await render(
      <AppAtomRegistryProvider>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AppAtomRegistryProvider>,
    );

    // Multi-host list displays distinct host prefixes for Gitea/Codeberg/custom-port rows.
    await expect.element(page.getByText("codeberg.org/team/app")).toBeVisible();
    await expect.element(page.getByText("git.corp.internal:8443/team/app")).toBeVisible();

    // Create dialog shows host-qualified Gitea containers and fetches candidates via issues.candidates.
    await userEvent.click(page.getByTestId("issues-new-button"));
    await expect.element(page.getByTestId("create-issue-dialog")).toBeVisible();
    await vi.waitFor(() => {
      expect(candidatesMock).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "gitea",
          host: "codeberg.org",
          container: "team/app",
        }),
      );
    });
    await userEvent.fill(page.getByTestId("create-issue-title-input"), "Created on Codeberg");
    await userEvent.click(page.getByTestId("create-issue-submit"));
    await vi.waitFor(() => {
      expect(createMock).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "gitea",
          host: "codeberg.org",
          container: "team/app",
          title: "Created on Codeberg",
        }),
      );
    });
  });
});
