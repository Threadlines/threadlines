import "../../index.css";

import {
  EnvironmentId,
  type EnvironmentApi,
  type ExecutionEnvironmentDescriptor,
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

function seedEnvironment(issuesListMock: ReturnType<typeof vi.fn>) {
  useStore.setState({
    activeEnvironmentId: ENVIRONMENT_ID,
    environmentStateById: {
      [ENVIRONMENT_ID]: {
        projectIds: [],
        projectById: {},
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
      list: vi.fn(async () => ({ entries: [], failures: [], viewer: null })),
    },
    issues: {
      list: issuesListMock,
    },
  } as unknown as EnvironmentApi);
}

beforeEach(() => {
  resetAppAtomRegistryForTests();
});

afterEach(async () => {
  await cleanup();
  __resetEnvironmentApiOverridesForTests();
  resetSavedEnvironmentRuntimeStoreForTests();
  resetAppAtomRegistryForTests();
});

describe("NavigationRail and SidebarDestinationRow", () => {
  it("renders Issues beside Pull Requests on desktop without background polling or a rail badge", async () => {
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

  it("wraps all 9 phone destinations cleanly within 288px without horizontal overflow or overlapping targets", async () => {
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
    expect(buttons.length).toBe(9);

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

    // No two icon buttons overlap.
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
});
