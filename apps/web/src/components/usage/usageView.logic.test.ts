import {
  ProviderDriverKind,
  ProviderInstanceId,
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type ServerProvider,
  type UsageBreakdownWindow,
  type UsageBucket,
  type UsageDay,
  type UsageHourBucket,
  type UsageProviderKind,
} from "@threadlines/contracts";
import { mergeUsage, type MergedUsage } from "@threadlines/shared/usageMerge";
import { describe, expect, it } from "vite-plus/test";

import {
  assignUsageModelSlots,
  buildDayWindowView,
  buildHourWindowView,
  buildUsageBarChart,
  buildUsageLimitHabitLines,
  buildUsagePlanLimitRows,
  buildUsageStats,
  visibleUsageModels,
} from "./usageView.logic";

function bucket(input: {
  readonly day: string;
  readonly provider?: UsageProviderKind;
  readonly model: string;
  readonly cached: number;
  readonly uncached: number;
}): UsageBucket {
  return {
    day: input.day as UsageDay,
    provider: input.provider ?? "claude",
    model: input.model,
    totals: {
      uncachedInputTokens: input.uncached,
      cachedInputTokens: input.cached,
      cacheCreationTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
    costUsd: 1,
    cacheSavingsUsd: 0,
    costSource: "modelPriced",
    records: 1,
    unpricedRecords: 0,
    sessions: 1,
  };
}

function merge(
  buckets: readonly UsageBucket[],
  hourlyBuckets: readonly UsageHourBucket[] = [],
): MergedUsage {
  return mergeUsage(
    [
      {
        environmentId: "env-a" as EnvironmentId,
        label: "Studio",
        summary: {
          contractVersion: USAGE_CONTRACT_VERSION,
          readAt: "2026-09-25T00:00:00.000Z",
          timeZone: "UTC",
          sinceDay: "2026-06-28" as UsageDay,
          untilDay: "2026-09-25" as UsageDay,
          buckets,
          hourlyBuckets,
          sources: (["claude", "codex"] as const).map((provider) => ({
            fingerprint: {
              hostId: "studio",
              provider,
              resolvedHomePath: `/${provider}`,
              volumeId: "1",
            },
            status: "ok" as const,
            lastScannedAt: "2026-09-25T00:00:00.000Z",
            scannedFiles: 1,
            skippedFiles: 0,
            distinctSessions: 1,
            message: null,
          })),
          pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 1 },
          scanDurationMs: 1,
        },
      },
    ],
    USAGE_CONTRACT_VERSION,
  );
}

describe("assignUsageModelSlots", () => {
  it("gives the leading Claude model the first slot and folds models past six", () => {
    const merged = merge([
      bucket({
        day: "2026-09-25",
        provider: "codex",
        model: "gpt-6-astra",
        cached: 900,
        uncached: 100,
      }),
      bucket({ day: "2026-09-25", model: "claude-fable-5-1", cached: 500, uncached: 100 }),
      ...["a", "b", "c", "d", "e"].map((suffix, index) =>
        bucket({ day: "2026-09-25", model: `claude-${suffix}`, cached: 0, uncached: 50 - index }),
      ),
    ]);

    const slots = assignUsageModelSlots(visibleUsageModels(merged));

    // Terracotta stays with Claude even when a Codex model used more.
    expect(slots.get("claude claude-fable-5-1")).toBe(0);
    expect(slots.get("codex gpt-6-astra")).toBe(1);
    expect(slots.get("claude claude-d")).toBe(5);
    expect(slots.has("claude claude-e")).toBe(false);
  });
});

describe("buildUsageBarChart", () => {
  it("takes cache reads out of every bar when they are left out", () => {
    const merged = merge([
      bucket({ day: "2026-09-25", model: "claude-fable-5-1", cached: 9_000, uncached: 1_000 }),
      bucket({
        day: "2026-09-25",
        provider: "codex",
        model: "gpt-6-astra",
        cached: 0,
        uncached: 500,
      }),
    ]);
    const view = buildDayWindowView({
      merged,
      scanDaily: merged.daily,
      scanSinceDay: "2026-06-28",
      sinceDay: "2026-09-25",
      untilDay: "2026-09-25",
    });
    const chartFor = (includeCacheReads: boolean) =>
      buildUsageBarChart({
        view,
        group: "models",
        metric: "tokens",
        includeCacheReads,
        modelSlots: assignUsageModelSlots(visibleUsageModels(merged)),
      }).columns[0];

    expect(chartFor(true)?.totalLabel).toBe("10.5K");
    expect(chartFor(true)?.entries.map((entry) => entry.label)).toEqual([
      "claude-fable-5-1",
      "gpt-6-astra",
    ]);
    expect(chartFor(false)?.totalLabel).toBe("1.5K");
    expect(chartFor(false)?.entries.map((entry) => entry.valueLabel)).toEqual(["1K", "500"]);
  });
});

describe("buildUsageStats", () => {
  const scan = merge([
    bucket({ day: "2026-09-15", model: "claude-fable-5-1", cached: 0, uncached: 1_000 }),
    bucket({ day: "2026-09-20", model: "claude-fable-5-1", cached: 0, uncached: 1_500 }),
  ]);
  const previousStat = (sinceDay: string) => {
    const window = merge(
      [bucket({ day: "2026-09-20", model: "claude-fable-5-1", cached: 0, uncached: 1_500 })].filter(
        (entry) => entry.day >= sinceDay,
      ),
    );
    const view = buildDayWindowView({
      merged: window,
      scanDaily: scan.daily,
      scanSinceDay: "2026-06-28",
      sinceDay,
      untilDay: "2026-09-25",
    });
    return buildUsageStats(view).at(-1);
  };

  it("compares with the same number of days right before the window", () => {
    expect(previousStat("2026-09-19")).toEqual({
      label: "vs previous 7 days",
      value: "+50%",
      context: "1K from Sep 12 to Sep 18",
    });
  });

  it("says n/a rather than compare against days the scan never read", () => {
    expect(previousStat("2026-06-28")?.value).toBe("n/a");
  });

  it("counts the last 24 hours by hour and compares with the 24 before", () => {
    const hour = (iso: string, uncached: number): UsageHourBucket => ({
      hourStartMs: Date.parse(iso),
      provider: "claude",
      model: "claude-fable-5-1",
      totals: {
        uncachedInputTokens: uncached,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
      costUsd: 1,
      records: 1,
    });
    const merged = merge(
      [],
      [
        // Too old for either stretch.
        hour("2026-09-23T10:00:00Z", 9_000),
        // The 24 hours before the window.
        hour("2026-09-24T13:00:00Z", 1_000),
        hour("2026-09-25T13:00:00Z", 500),
        hour("2026-09-25T14:00:00Z", 1_000),
      ],
    );

    const view = buildHourWindowView({
      hourly: merged.hourly,
      anchorMs: Date.parse("2026-09-25T14:20:00Z"),
    });

    expect(view.periods).toHaveLength(24);
    expect(view.periods.at(-1)?.isCurrent).toBe(true);
    expect(view.breakdown.totalTokens).toBe(1_500);
    expect(buildUsageStats(view).map((stat) => [stat.label, stat.value, stat.context])).toEqual([
      ["Hourly average", "750", "2 of 24 hours active"],
      ["Busiest hour", "1K", expect.any(String)],
      ["This hour so far", "1K", "133% of an average hour"],
      ["Cache hit rate", "0.0%", "of input came from cache"],
      ["vs previous 24 hours", "+50%", "1K in the 24 hours before"],
    ]);
  });
});

describe("buildUsageLimitHabitLines", () => {
  const window = (overrides: Partial<UsageBreakdownWindow>): UsageBreakdownWindow => ({
    requestCount: 100,
    sessionCount: 4,
    behaviors: [],
    ...overrides,
  });
  const claude = ProviderInstanceId.make("claudeAgent");
  const work = ProviderInstanceId.make("claude-work");
  const result = {
    breakdowns: [
      {
        instanceId: claude,
        status: "ready" as const,
        readAt: "2026-10-18T12:00:00.000Z",
        day: window({ requestCount: 0, sessionCount: 0 }),
        week: window({
          behaviors: [
            { key: "high_parallel", pct: 52, count: 900 },
            { key: "long_context", pct: 92, count: 1300 },
            // One Threadlines has no words for yet.
            { key: "newer_habit", pct: 70, count: 10 },
            { key: "cron", pct: 48, count: 5 },
            { key: "subagent_heavy", pct: 84, count: 18 },
            { key: "max_effort", pct: 30, count: 40 },
          ],
        }),
      },
      { instanceId: work, status: "unavailable" as const },
    ],
  };

  it("names the four biggest habits for the week, and gives nothing for a quiet day", () => {
    const week = buildUsageLimitHabitLines(result, 7);
    expect(week.get(claude)?.habits.map((habit) => [habit.phrase, habit.pct])).toEqual([
      ["long chats", 92],
      ["heavy subagent use", 84],
      ["many chats at once", 52],
      ["all-day chats", 48],
    ]);
    // No report, no line.
    expect(week.has(work)).toBe(false);
    // A month view shows the week too: Claude reports nothing longer.
    expect(buildUsageLimitHabitLines(result, 30).get(claude)?.window).toBe("week");
    expect(buildUsageLimitHabitLines(result, "24h").has(claude)).toBe(false);
  });

  it("still returns attribution and recommendations when behaviors is empty", () => {
    const lines = buildUsageLimitHabitLines(
      {
        breakdowns: [
          {
            instanceId: claude,
            status: "ready",
            readAt: "2026-10-18T12:00:00.000Z",
            day: window({ requestCount: 0, sessionCount: 0 }),
            week: window({
              requestCount: 25,
              sessionCount: 3,
              behaviors: [],
              agents: [{ name: "reviewer", pct: 41 }],
              skills: [{ name: "council", pct: 22 }],
              plugins: [{ name: "supabase", pct: 12 }],
              mcpServers: [{ name: "threadlines_browser", pct: 18 }],
              recommendations: [
                {
                  key: "skill",
                  pct: 22,
                  title: "Trim council prompts",
                  detail: "22% of local usage",
                },
                {
                  key: "agent",
                  pct: 41,
                  title: "Run reviewer on a smaller model",
                },
              ],
            }),
          },
        ],
      },
      7,
    );

    const line = lines.get(claude);
    expect(line).toBeDefined();
    expect(line?.habits).toEqual([]);
    expect(line?.sources).toEqual([
      { kind: "agent", name: "reviewer", pct: 41 },
      { kind: "skill", name: "council", pct: 22 },
      { kind: "mcpServer", name: "threadlines_browser", pct: 18 },
      { kind: "plugin", name: "supabase", pct: 12 },
    ]);
    expect(line?.recommendations.map((item) => item.title)).toEqual([
      "Run reviewer on a smaller model",
      "Trim council prompts",
    ]);
  });
});

describe("buildUsagePlanLimitRows", () => {
  it("maps cursor driver to grok usage color and includes fx credit balances without progress bars", () => {
    const nowMs = Date.parse("2026-12-09T12:00:00.000Z");
    const makeProvider = (
      driver: ServerProvider["driver"],
      accountUsage: ServerProvider["accountUsage"],
    ): ServerProvider => ({
      instanceId: ProviderInstanceId.make(driver),
      driver,
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: new Date(nowMs).toISOString(),
      models: [],
      slashCommands: [],
      skills: [],
      slashSkills: false,
      ...(accountUsage ? { accountUsage } : {}),
    });

    const rows = buildUsagePlanLimitRows(
      [
        makeProvider(ProviderDriverKind.make("cursor"), {
          source: "grok-billing",
          checkedAt: new Date(nowMs).toISOString(),
          limits: [
            {
              limitId: "cursor",
              primary: { usedPercent: 10, remainingPercent: 90, windowDurationMins: 300 },
            },
          ],
        }),
        makeProvider(ProviderDriverKind.make("fx"), {
          source: "grok-billing",
          checkedAt: new Date(nowMs).toISOString(),
          primaryLimitId: "fx-gateway",
          limits: [
            {
              limitId: "fx-gateway",
              limitName: "AI Gateway",
              credits: {
                hasCredits: true,
                unlimited: false,
                balance: "$4.99",
                used: "$0.34",
                checkedAt: new Date(nowMs).toISOString(),
              },
              individualLimit: {
                limit: "unlimited",
                used: "$0.01",
                remainingPercent: 100,
                unlimited: true,
                checkedAt: new Date(nowMs).toISOString(),
              },
            },
          ],
        }),
      ],
      nowMs,
    );

    expect(rows[0]?.provider).toBe("grok");
    expect(rows[1]?.provider).toBe("fx");
    expect(rows[1]?.meters).toEqual([
      {
        key: "credits",
        label: "Credits",
        detail: "$4.99 left · $0.34 used",
        usedPercent: 0,
        warning: false,
        reachedLimit: false,
        unlimited: true,
      },
      {
        key: "spend-control",
        label: "Monthly",
        detail: "$0.01 used - no cap",
        usedPercent: 0,
        warning: false,
        reachedLimit: false,
        unlimited: true,
      },
    ]);
  });
});
