import "../../index.css";

import {
  EnvironmentId,
  ProjectId,
  type CiFailure,
  type DesktopBridge,
  type EnvironmentApi,
  type ExecutionEnvironmentDescriptor,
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
import { page } from "vite-plus/test/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { cleanup, render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import {
  resetSavedEnvironmentRuntimeStoreForTests,
  useSavedEnvironmentRuntimeStore,
} from "../../environments/runtime";
import {
  __resetIssuesUnreadStoreForTests,
  useIssuesUnreadStore,
  workspaceIssueContainerKey,
} from "../../lib/issuesUnreadStore";
import { useCiAlertsStore } from "../../lib/ciAlertsStore";
import { useScheduledTasksStore } from "../../lib/scheduledTasksState";
import { AppAtomRegistryProvider, resetAppAtomRegistryForTests } from "../../rpc/atomRegistry";
import { useStore } from "../../store";
import { SidebarProvider } from "../ui/sidebar";
import { NavigationRail, SidebarDestinationRow } from "./NavigationRail";

const ENVIRONMENT_ID = EnvironmentId.make("rail-browser-test");

const DESCRIPTOR: ExecutionEnvironmentDescriptor = {
  environmentId: ENVIRONMENT_ID,
  label: "This device",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
    pullRequests: true,
    issues: true,
    ci: true,
    scheduledTasks: true,
  },
};

async function waitForProductionStyles(): Promise<void> {
  await vi.waitFor(
    () => {
      expect(
        getComputedStyle(document.documentElement).getPropertyValue("--background").trim(),
      ).not.toBe("");
    },
    { timeout: 4_000, interval: 16 },
  );
}

function seedEnvironment(
  issuesListMock: ReturnType<typeof vi.fn>,
  options?: { readonly includeGitHubWorkspaceProject?: boolean },
) {
  const projectId = ProjectId.make("proj-threadlines");
  const hasProject = options?.includeGitHubWorkspaceProject === true;
  useStore.setState({
    activeEnvironmentId: ENVIRONMENT_ID,
    environmentStateById: {
      [ENVIRONMENT_ID]: {
        projectIds: hasProject ? [projectId] : [],
        projectById: hasProject
          ? {
              [projectId]: {
                id: projectId,
                environmentId: ENVIRONMENT_ID,
                name: "threadlines",
                cwd: "/repo/threadlines",
                kind: "workspace",
                repositoryIdentity: {
                  provider: "github",
                  host: "github.com",
                  owner: "Threadlines",
                  name: "threadlines",
                  nameWithOwner: "Threadlines/threadlines",
                  canonicalKey: "github:github.com/threadlines/threadlines",
                  rootPath: "/repo/threadlines",
                },
                defaultModelSelection: null,
                scripts: [],
              },
            }
          : {},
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
  useScheduledTasksStore.setState({
    byEnvironment: {
      [ENVIRONMENT_ID]: { supported: true, tasks: [], hydrated: true } as never,
    },
  });
  __setEnvironmentApiOverrideForTests(ENVIRONMENT_ID, {
    pullRequests: {
      list: vi.fn(async () => ({
        entries: [],
        errors: [],
        fetchedAt: "2026-12-08T00:00:00Z",
      })),
    },
    issues: {
      list: issuesListMock,
    },
  } as unknown as EnvironmentApi);
}

beforeEach(() => {
  resetAppAtomRegistryForTests();
  __resetIssuesUnreadStoreForTests();
  useCiAlertsStore.setState({ failures: [], repositories: [] });
});

afterEach(async () => {
  await cleanup();
  Reflect.deleteProperty(window, "desktopBridge");
  __resetEnvironmentApiOverridesForTests();
  resetSavedEnvironmentRuntimeStoreForTests();
  resetAppAtomRegistryForTests();
  __resetIssuesUnreadStoreForTests();
});

describe("NavigationRail and SidebarDestinationRow", () => {
  it("renders Issues beside Pull Requests without polling when no eligible workspace repo exists", async () => {
    const issuesListMock = vi.fn();
    seedEnvironment(issuesListMock);
    await waitForProductionStyles();

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rootRoute = createRootRoute({
      component: () => (
        <SidebarProvider defaultOpen>
          <NavigationRail />
        </SidebarProvider>
      ),
    });
    const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/" });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    await render(
      <AppAtomRegistryProvider>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AppAtomRegistryProvider>,
    );

    const rail = page.getByTestId("navigation-rail");
    await expect.element(rail).toBeVisible();
    await expect.element(page.getByTestId("rail-pull-requests")).toBeVisible();
    await expect.element(page.getByTestId("rail-issues")).toBeVisible();

    // Issues must not poll in the background or render a needs-you badge on the rail.
    expect(issuesListMock).not.toHaveBeenCalled();
    const issuesBtn = document.querySelector('[data-testid="rail-issues"]')!;
    expect(issuesBtn.querySelector('[data-testid="rail-needs-you-badge"]')).toBeNull();
  });

  it("puts the update button above Settings once the desktop app says it can update", async () => {
    seedEnvironment(vi.fn());
    await waitForProductionStyles();
    window.desktopBridge = {
      getUpdateState: vi.fn().mockResolvedValue({
        enabled: true,
        status: "downloaded",
        channel: "latest",
        currentVersion: "0.8.1",
        availableVersion: "0.8.2",
        downloadedVersion: "0.8.2",
      }),
      onUpdateState: () => () => {},
    } as unknown as DesktopBridge;

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rootRoute = createRootRoute({
      component: () => (
        <SidebarProvider defaultOpen>
          <NavigationRail />
        </SidebarProvider>
      ),
    });
    const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/" });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    await render(
      <AppAtomRegistryProvider>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AppAtomRegistryProvider>,
    );

    const update = page.getByTestId("rail-update");
    await expect.element(update).toHaveAccessibleName(/^Update to v0\.8\.2/);
    expect(update.element().nextElementSibling).toBe(page.getByTestId("rail-settings").element());
  });

  it("wraps all 10 phone destinations cleanly within 288px without overlapping, each name inside its button", async () => {
    const issuesListMock = vi.fn();
    seedEnvironment(issuesListMock);
    await waitForProductionStyles();

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rootRoute = createRootRoute({
      component: () => (
        <div
          data-testid="phone-sheet-frame"
          style={{ width: "288px" }}
          className="overflow-hidden border border-border bg-sidebar pt-2"
        >
          <SidebarProvider defaultOpen>
            <SidebarDestinationRow />
          </SidebarProvider>
        </div>
      ),
    });
    const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/" });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    await render(
      <AppAtomRegistryProvider>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AppAtomRegistryProvider>,
    );

    const frame = document.querySelector('[data-testid="phone-sheet-frame"]')!;
    const frameRect = frame.getBoundingClientRect();
    const buttons = [...frame.querySelectorAll<HTMLElement>('[data-testid^="rail-"]')];
    expect(buttons.length).toBe(10);

    const rowTops = new Set<number>();
    const rects = buttons.map((button) => {
      const rect = button.getBoundingClientRect();
      rowTops.add(Math.round(rect.top));
      // Every destination must stay strictly inside the 288px phone sheet.
      expect(rect.left).toBeGreaterThanOrEqual(frameRect.left - 0.5);
      expect(rect.right).toBeLessThanOrEqual(frameRect.right + 0.5);
      return rect;
    });

    // Wraps cleanly onto 2 tight rows without stretching across the full sheet height.
    const sortedTops = [...rowTops].toSorted((a, b) => a - b);
    expect(sortedTops.length).toBe(2);
    expect(sortedTops[1]! - sortedTops[0]!).toBeLessThan(80);

    // The name is part of the button: a finger on it, or just under it, lands
    // on the button, which is big enough to hit.
    for (const button of buttons) {
      const rect = button.getBoundingClientRect();
      expect(rect.width).toBeGreaterThanOrEqual(44);
      expect(rect.height).toBeGreaterThanOrEqual(44);
      const name = [...button.querySelectorAll("span")].find((span) => span.textContent !== "")!;
      const nameRect = name.getBoundingClientRect();
      const x = nameRect.left + nameRect.width / 2;
      for (const y of [nameRect.top + nameRect.height / 2, nameRect.bottom + 4]) {
        expect(document.elementFromPoint(x, y)?.closest("button")).toBe(button);
      }
    }

    // No two buttons overlap.
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i]!;
        const b = rects[j]!;
        const overlaps = !(
          a.right <= b.left + 0.5 ||
          b.right <= a.left + 0.5 ||
          a.bottom <= b.top + 0.5 ||
          b.bottom <= a.top + 0.5
        );
        expect(overlaps).toBe(false);
      }
    }
  });

  it("shows an unread dot on desktop rail and phone drawer for new local workspace issue activity and clears on visiting Issues", async () => {
    const seenKey = workspaceIssueContainerKey(ENVIRONMENT_ID, {
      provider: "github",
      host: "github.com",
      container: "Threadlines/threadlines",
    });
    useIssuesUnreadStore
      .getState()
      .observeWorkspaceActivity(
        new Map([
          [
            seenKey,
            { floorAt: "", entries: [{ number: 1200, updatedAt: "2026-12-07T10:00:00Z" }] },
          ],
        ]),
        {
          markAllSeen: true,
        },
      );

    const listResult: IssueListResult = {
      entries: [
        {
          provider: "github",
          host: "github.com",
          container: "Threadlines/threadlines",
          account: "badcuban",
          number: 1255,
          title: "New workspace issue",
          url: "https://github.com/Threadlines/threadlines/issues/1255",
          state: "open",
          stateReason: null,
          author: { login: "alice", isBot: false, avatarUrl: null },
          assignees: [],
          labels: [],
          commentCount: 0,
          createdAt: "2026-12-08T01:00:00Z",
          updatedAt: "2026-12-08T01:00:00Z",
          closedAt: null,
          viewerIsAuthor: false,
          viewerIsAssigned: false,
          viewerWriteAccess: "allowed",
          repositories: [
            {
              repository: "Threadlines/threadlines",
              httpsUrl: "https://github.com/Threadlines/threadlines.git",
              sshUrl: "git@github.com:Threadlines/threadlines.git",
            },
          ],
          inWorkspace: true,
        },
      ],
      containers: [
        {
          provider: "github",
          host: "github.com",
          container: "Threadlines/threadlines",
          account: "badcuban",
          label: "Threadlines/threadlines",
          openIssueCount: 1,
          viewerWriteAccess: "allowed",
          repositories: [
            {
              repository: "Threadlines/threadlines",
              httpsUrl: "https://github.com/Threadlines/threadlines.git",
              sshUrl: "git@github.com:Threadlines/threadlines.git",
            },
          ],
          inWorkspace: true,
        },
      ],
      hosts: [
        {
          provider: "github",
          host: "github.com",
          account: "badcuban",
          status: "ready",
          detail: null,
        },
      ],
      nextCursor: null,
      hasMore: false,
      errors: [],
    };
    const issuesListMock = vi.fn(async () => listResult);
    seedEnvironment(issuesListMock, { includeGitHubWorkspaceProject: true });
    await waitForProductionStyles();

    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rootRoute = createRootRoute({
      component: () => (
        <SidebarProvider defaultOpen>
          <div className="flex items-start gap-4">
            <NavigationRail />
            <div style={{ width: "288px" }}>
              <SidebarDestinationRow />
            </div>
          </div>
        </SidebarProvider>
      ),
    });
    const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/" });
    const issuesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/issues" });
    const router = createRouter({
      routeTree: rootRoute.addChildren([indexRoute, issuesRoute]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();

    await render(
      <AppAtomRegistryProvider>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AppAtomRegistryProvider>,
    );

    await vi.waitFor(() => {
      expect(issuesListMock).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: "maintained",
          state: "open",
          workspaceOnly: true,
        }),
      );
      const issuesButtons = document.querySelectorAll('[data-testid="rail-issues"]');
      expect(issuesButtons.length).toBe(2);
      for (const btn of issuesButtons) {
        expect(btn.querySelector('[data-testid="rail-unread-dot"]')).not.toBeNull();
        expect(btn.querySelector('[data-testid="rail-needs-you-badge"]')).toBeNull();
      }
    });

    // Navigating to /issues clears the unread dot and advances the watermark.
    await router.navigate({
      to: "/issues",
      search: { scope: "maintained", state: "open" },
    });
    await vi.waitFor(() => {
      const issuesButtons = document.querySelectorAll('[data-testid="rail-issues"]');
      for (const btn of issuesButtons) {
        expect(btn.querySelector('[data-testid="rail-unread-dot"]')).toBeNull();
      }
      expect(useIssuesUnreadStore.getState().seenByKey[seenKey]).toEqual({
        at: "2026-12-08T01:00:00Z",
        numbers: [1255],
      });
    });

    // Returning to / keeps the dot cleared until newer activity arrives.
    await router.navigate({ to: "/" });
    await vi.waitFor(() => {
      const issuesButtons = document.querySelectorAll('[data-testid="rail-issues"]');
      for (const btn of issuesButtons) {
        expect(btn.querySelector('[data-testid="rail-unread-dot"]')).toBeNull();
      }
    });
    await queryClient.cancelQueries();
  });

  it("puts CI after Issues, with a dot and a count in its name while failures are unseen", async () => {
    seedEnvironment(vi.fn());
    await waitForProductionStyles();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const rootRoute = createRootRoute({
      component: () => (
        <SidebarProvider defaultOpen>
          <NavigationRail />
          <div style={{ width: "300px" }} className="bg-sidebar pt-2">
            <SidebarDestinationRow />
          </div>
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([
        createRoute({ getParentRoute: () => rootRoute, path: "/" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });
    await router.load();
    await render(
      <AppAtomRegistryProvider>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AppAtomRegistryProvider>,
    );
    const buttons = () => [...document.querySelectorAll('[data-testid="rail-ci"]')];
    const dots = () =>
      document.querySelectorAll('[data-testid="rail-ci"] [data-testid="rail-unread-dot"]').length;
    await vi.waitFor(() => expect(buttons()).toHaveLength(2));
    const order = [
      ...page.getByTestId("navigation-rail").element().querySelectorAll('[data-testid^="rail-"]'),
    ].map((element) => element.getAttribute("data-testid"));
    expect(order.indexOf("rail-ci")).toBe(order.indexOf("rail-issues") + 1);
    expect(dots()).toBe(0);

    const failure = { seen: false } as CiFailure;
    useCiAlertsStore.setState({ failures: [failure, failure, { ...failure, seen: true }] });
    await vi.waitFor(() => {
      expect(dots()).toBe(2);
      for (const button of buttons()) {
        expect(button.getAttribute("aria-label")).toBe("CI, 2 unseen failures");
      }
    });

    useCiAlertsStore.setState({ failures: [{ ...failure, seen: true }] });
    await vi.waitFor(() => expect(dots()).toBe(0));

    // An older server has no CI page.
    useSavedEnvironmentRuntimeStore.setState((state) => ({
      byId: {
        [ENVIRONMENT_ID]: {
          ...state.byId[ENVIRONMENT_ID]!,
          descriptor: { ...DESCRIPTOR, capabilities: { ...DESCRIPTOR.capabilities, ci: false } },
        },
      },
    }));
    await vi.waitFor(() => expect(buttons()).toHaveLength(0));
  });
});
