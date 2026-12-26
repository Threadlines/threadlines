import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderAccountTokenUsage,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildUsageYear, buildUsageYearHistories } from "./usageYear.logic";

const TODAY = Date.parse("2026-12-26T00:00:00Z");
const CHECKED_AT = "2026-12-26T09:00:00.000Z";

function makeProvider(
  driver: "claudeAgent" | "codex",
  instanceId: string,
  days: Readonly<Record<string, number>>,
  tokenUsage: Partial<ServerProviderAccountTokenUsage> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    // Codex says which account it is by email alone.
    auth: { status: "authenticated", email: "dev@example.com" },
    checkedAt: CHECKED_AT,
    models: [],
    slashCommands: [],
    skills: [],
    accountUsage: {
      source: driver === "codex" ? "codex-rate-limits" : "claude-oauth-usage",
      checkedAt: CHECKED_AT,
      limits: [],
      tokenUsage: {
        checkedAt: CHECKED_AT,
        scope: driver === "codex" ? "account" : "local",
        dailyBuckets: Object.entries(days).map(([startDate, tokens]) => ({ startDate, tokens })),
        summary: {},
        ...tokenUsage,
      },
    },
  };
}

const codexDays = { "2026-10-02": 50, "2026-12-23": 10, "2026-12-24": 10 };
const claudeDays = { "2026-12-24": 5, "2026-12-25": 20 };

describe("buildUsageYear", () => {
  it("adds the agents up, counting an account two sign-ins share once", () => {
    const histories = buildUsageYearHistories(
      [
        makeProvider("codex", "codex", codexDays, {
          completeLifetimeHistory: true,
          summary: { longestRunningTurnSec: 3_600 },
        }),
        makeProvider("codex", "codex-work", codexDays, { completeLifetimeHistory: true }),
        makeProvider("claudeAgent", "claude", claudeDays, { coverageStartDate: "2026-12-01" }),
      ],
      TODAY,
    );

    expect(buildUsageYear(histories, "all", TODAY)).toMatchObject({
      totalTokens: 95,
      // Today is still empty, which doesn't end a streak that ran through yesterday.
      currentStreak: "3 days",
      longestStreak: "3 days",
      busiestMonth: { label: "October 2026", tokens: 50 },
      longestTask: "1h",
      // Before Claude's history starts, a quiet day may not have been one.
      history: { coverageStartDate: "2026-12-01", completeLifetimeHistory: false },
    });
    expect(buildUsageYear(histories, "claude", TODAY)).toMatchObject({
      totalTokens: 25,
      currentStreak: "2 days",
      longestTask: null,
    });
    expect(buildUsageYear(histories, "codex", TODAY)?.currentStreak).toBe("0 days");
  });

  it("leaves out what is more than a year old", () => {
    const lifetime = { completeLifetimeHistory: true };
    const longAgo = { "2025-06-01": 9, "2025-06-02": 9, "2025-06-03": 9 };
    expect(
      buildUsageYearHistories([makeProvider("codex", "codex", longAgo, lifetime)], TODAY),
    ).toEqual([]);

    const histories = buildUsageYearHistories(
      [makeProvider("codex", "codex", { ...longAgo, "2026-12-26": 1 }, lifetime)],
      TODAY,
    );
    expect(buildUsageYear(histories, "all", TODAY)).toMatchObject({
      totalTokens: 1,
      longestStreak: "1 day",
    });
  });

  it("keeps a streak as of the last reading, when later days are unknown", () => {
    const histories = buildUsageYearHistories(
      [
        makeProvider(
          "claudeAgent",
          "claude",
          { "2026-12-20": 1, "2026-12-21": 1, "2026-12-22": 1 },
          { coverageStartDate: "2026-12-01", coverageEndDate: "2026-12-22" },
        ),
      ],
      TODAY,
    );
    expect(buildUsageYear(histories, "all", TODAY)?.currentStreak).toBe("3 days");
  });

  it("says a streak that reaches the start of the history may be longer", () => {
    const histories = buildUsageYearHistories(
      [
        makeProvider(
          "claudeAgent",
          "claude",
          { "2026-12-24": 1, "2026-12-25": 1, "2026-12-26": 1 },
          { coverageStartDate: "2026-12-24" },
        ),
      ],
      TODAY,
    );
    expect(buildUsageYear(histories, "all", TODAY)?.currentStreak).toBe("3+ days");
  });
});
