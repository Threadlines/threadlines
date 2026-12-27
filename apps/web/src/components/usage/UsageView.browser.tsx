import "../../index.css";

import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type EnvironmentApi,
  type LocalApi,
  type ServerConfig,
  type ServerProvider,
  type UsageSummary,
  type UsageSummaryInput,
} from "@threadlines/contracts";
import { formatDayShort, windowStartDay } from "@threadlines/shared/usageFormat";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "vitest-browser-react";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "../../environmentApi";
import { writePrimaryEnvironmentDescriptor } from "../../environments/primary";
import { useSavedEnvironmentRegistryStore } from "../../environments/runtime";
import { __resetLocalApiForTests } from "../../localApi";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { resetServerStateForTests, setServerConfigSnapshot } from "../../rpc/serverState";
import { SidebarProvider } from "../ui/sidebar";
import { ToastProvider } from "../ui/toast";
import type { UsageTab } from "./usageRoute.logic";
import { UsageView } from "./UsageView";

const STUDIO = EnvironmentId.make("usage-studio");
const LAPTOP = EnvironmentId.make("usage-laptop");
const seconds = (ms: number) => Math.round(ms / 1000);

function makeCodex(): ServerProvider {
  const nowMs = Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    accountUsage: {
      source: "codex-rate-limits",
      checkedAt,
      rateLimitResetCredits: {
        availableCount: 1,
        accountId: "account-1",
        credits: [
          {
            id: "reset-1",
            resetType: "codexRateLimits",
            status: "available",
            expiresAt: seconds(nowMs + 10 * 86_400_000),
          },
        ],
      },
      limits: [
        {
          limitId: "codex",
          secondary: {
            usedPercent: 40,
            remainingPercent: 60,
            resetsAt: seconds(nowMs + 3 * 86_400_000),
            windowDurationMins: 10_080,
          },
        },
      ],
    },
  };
}

function makeSummary({ sinceDay, untilDay }: UsageSummaryInput): UsageSummary {
  const totals = {
    uncachedInputTokens: 1_000,
    cachedInputTokens: 9_000,
    cacheCreationTokens: 0,
    outputTokens: 500,
    reasoningTokens: 0,
  };
  return {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: new Date().toISOString(),
    timeZone: "UTC",
    sinceDay,
    untilDay,
    buckets: [
      {
        day: UsageDay.make(untilDay),
        provider: "codex",
        model: "gpt-6.3-astra",
        totals,
        costUsd: 1.5,
        cacheSavingsUsd: 0,
        costSource: "modelPriced",
        records: 3,
        unpricedRecords: 0,
        sessions: 1,
      },
    ],
    projects: {
      list: [{ projectId: null, name: "notes", path: "/code/notes" }],
      buckets: [
        {
          day: UsageDay.make(untilDay),
          project: 0,
          source: 0,
          totals,
          costUsd: 1.5,
          records: 3,
        },
      ],
      hourlyBuckets: [],
    },
    sources: [
      {
        fingerprint: {
          hostId: "studio",
          provider: "codex",
          resolvedHomePath: "/home/you/.codex",
          volumeId: "studio",
        },
        status: "ok",
        lastScannedAt: new Date().toISOString(),
        scannedFiles: 1,
        skippedFiles: 0,
        distinctSessions: 1,
        message: null,
      },
    ],
    pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 1 },
    scanDurationMs: 1,
  };
}

/** Stands in for the route, which keeps the tab in the address. */
function RoutedUsageView() {
  const [tab, setTab] = useState<UsageTab>("overview");
  return <UsageView tab={tab} onTabChange={setTab} />;
}

let cleanup: (() => Promise<void>) | null = null;

async function renderUsage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = document.createElement("div");
  host.style.height = "100dvh";
  document.body.append(host);
  const rootRoute = createRootRoute({
    component: () => (
      <AppAtomRegistryProvider>
        <QueryClientProvider client={queryClient}>
          <ToastProvider>
            <SidebarProvider className="h-full min-h-0">
              <RoutedUsageView />
            </SidebarProvider>
          </ToastProvider>
        </QueryClientProvider>
      </AppAtomRegistryProvider>
    ),
  });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const screen = await render(<RouterProvider router={router} />, { container: host });
  cleanup = async () => {
    await screen.unmount();
    queryClient.clear();
    host.remove();
  };
}

describe("UsageView", () => {
  beforeEach(() => {
    writePrimaryEnvironmentDescriptor({
      environmentId: STUDIO,
      label: "Studio",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "0.0.0-test",
      capabilities: { repositoryIdentity: true },
    });
    setServerConfigSnapshot({ providers: [makeCodex()], settings: {} } as unknown as ServerConfig);
    __setEnvironmentApiOverrideForTests(STUDIO, {
      usage: { summary: async (input: UsageSummaryInput) => makeSummary(input) },
    } as unknown as EnvironmentApi);
  });

  afterEach(async () => {
    await cleanup?.();
    cleanup = null;
    useSavedEnvironmentRegistryStore.setState({ byId: {} });
    __resetEnvironmentApiOverridesForTests();
    writePrimaryEnvironmentDescriptor(null);
    resetServerStateForTests();
    Reflect.deleteProperty(window, "nativeApi");
    await __resetLocalApiForTests();
  });

  it("spends the chosen reset from the Overview, and opens a panel's tab", async () => {
    const consume = vi.fn(async () => ({ outcome: "reset" as const }));
    window.nativeApi = {
      persistence: {
        getClientSettings: async () => null,
        updateClientSettings: async (patch: object) => patch,
        subscribeClientSettings: () => () => undefined,
      },
      server: { consumeProviderRateLimitResetCredit: consume },
    } as unknown as LocalApi;
    await renderUsage();

    await expect.element(page.getByText(/^1 reset left, expires in/)).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Use a reset for Codex" }));
    expect(consume).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Use reset", exact: true }));
    await expect.element(page.getByText("Codex usage reset", { exact: true })).toBeVisible();
    expect(consume).toHaveBeenCalledTimes(1);
    expect(consume).toHaveBeenCalledWith({
      instanceId: "codex",
      accountId: "account-1",
      creditId: "reset-1",
      idempotencyKey: expect.any(String),
    });

    await userEvent.click(page.getByRole("button", { name: /^Projects/ }));
    await expect
      .element(page.getByRole("tab", { name: "Projects" }))
      .toHaveAttribute("aria-selected", "true");
    await userEvent.click(page.getByRole("button", { name: /notes/ }));
    await expect.element(page.getByText("/code/notes")).toBeVisible();
  });

  it("says what a bar on the Overview held while the mouse is on it", async () => {
    await renderUsage();

    const bars = page.getByTestId("usage-chart-day");
    const card = page.getByTestId("usage-chart-card");
    await userEvent.hover(bars.last());
    await expect.element(card).toMatchTextContent("today so fargpt-6.3-astra10.5K100%Total10.5K");
    await userEvent.hover(bars.first());
    await expect.element(card).toMatchTextContent("No activity");
    await userEvent.hover(page.getByRole("tab", { name: "Overview" }));
    await expect.element(card).not.toBeInTheDocument();
  });

  /** A server that answers each request when told to, and what it was asked. */
  function answerByHand() {
    const asked: {
      readonly input: UsageSummaryInput;
      readonly answer: (daysRead?: number) => void;
      readonly fail: (message: string) => void;
    }[] = [];
    __setEnvironmentApiOverrideForTests(STUDIO, {
      usage: {
        summary: (input: UsageSummaryInput) =>
          new Promise<UsageSummary>((resolve, reject) => {
            asked.push({
              input,
              answer: (daysRead = 90) =>
                resolve(
                  makeSummary({
                    ...input,
                    sinceDay: UsageDay.make(windowStartDay(input.untilDay, daysRead)),
                  }),
                ),
              fail: (message) => reject(new Error(message)),
            });
          }),
      },
    } as unknown as EnvironmentApi);
    return asked;
  }

  it("shows the newest days while it reads the rest, and refreshes all of them at once", async () => {
    const asked = answerByHand();
    await renderUsage();
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    asked[0]!.answer(8);

    const note = page.getByTestId("usage-still-reading");
    const since = formatDayShort(windowStartDay(asked[0]!.input.untilDay, 8));
    await expect.element(note).toHaveTextContent(`Still reading the days before ${since}.`);
    await expect
      .element(page.getByRole("button", { name: `Last 30 days Since ${since}` }))
      .toBeVisible();
    await userEvent.hover(page.getByTestId("usage-chart-day").first());
    await expect.element(page.getByTestId("usage-chart-card")).toMatchTextContent("Not read");

    // A week is all there, but not the week before it.
    await userEvent.click(page.getByTestId("usage-window-7"));
    await expect.element(note).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("tab", { name: "Activity" }));
    await expect.element(page.getByText("1 of 7 days active")).toBeVisible();
    await expect.element(page.getByText("Older days haven't been read")).toBeVisible();

    await vi.waitFor(() => expect(asked).toHaveLength(2));
    expect(asked[1]!.input.readBudgetMs).toBeGreaterThan(asked[0]!.input.readBudgetMs!);
    asked[1]!.answer();
    await expect.element(page.getByText("No activity in the 7 days before")).toBeVisible();

    await userEvent.click(page.getByTestId("usage-refresh"));
    await vi.waitFor(() => expect(asked).toHaveLength(3));
    expect(asked[2]!.input.readBudgetMs).toBeUndefined();
    asked[2]!.answer();
  });

  it("keeps the days it read when the older ones fail, and says so", async () => {
    const asked = answerByHand();
    await renderUsage();
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    asked[0]!.answer(8);
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    asked[1]!.fail("Studio went to sleep.");

    const since = formatDayShort(windowStartDay(asked[0]!.input.untilDay, 8));
    await expect
      .element(page.getByTestId("usage-not-counted"))
      .toHaveTextContent(`Studio is only counted from ${since}. See Computers`);
    await expect.element(page.getByTestId("usage-still-reading")).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "See Computers" }));
    await expect
      .element(
        page.getByText(`Couldn't read its usage from before ${since}. Studio went to sleep.`),
      )
      .toBeVisible();
  });

  it("says when a computer isn't counted, and why", async () => {
    useSavedEnvironmentRegistryStore.setState({
      byId: {
        [LAPTOP]: {
          environmentId: LAPTOP,
          label: "Laptop",
          wsBaseUrl: "ws://127.0.0.1:1",
          httpBaseUrl: "http://127.0.0.1:1",
          createdAt: "2026-12-01T00:00:00.000Z",
          lastConnectedAt: null,
        },
      },
    });
    __setEnvironmentApiOverrideForTests(LAPTOP, {
      usage: { summary: async () => Promise.reject(new Error("Laptop is asleep.")) },
    } as unknown as EnvironmentApi);
    await renderUsage();

    await expect
      .element(page.getByTestId("usage-not-counted"))
      .toHaveTextContent("Laptop isn't counted in these totals. See Computers");
    await userEvent.click(page.getByRole("button", { name: "See Computers" }));
    await expect.element(page.getByText("Not reporting")).toBeVisible();
    await expect.element(page.getByText("Laptop is asleep.")).toBeVisible();
  });
});
