import { describe, expect, it } from "vite-plus/test";
import {
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderAccountUsage,
} from "@threadlines/contracts";

import {
  COMPOSER_USAGE_RING_LIMIT,
  type ProviderAccountUsagePresentation,
  type ProviderAccountUsageWindowPresentation,
  compactUsageMeters,
  composerUsageRings,
  deriveProviderAccountUsagePresentation,
  deriveProviderAccountUsagePresentationForProvider,
  formatProviderTokenCount,
  headlineUsageMeter,
  isProviderUsageNearLimit,
  modelOwnUsageLimit,
  modelUsageLimitLabel,
  providerRateLimitResetCreditsExpirationUrgency,
  providerRateLimitResetCreditExpirationUrgency,
  providerUsageNearLimitColor,
  usageMeterColor,
  usageRingPaceMark,
  usageWindowElapsedPercent,
} from "./providerUsage";

describe("deriveProviderAccountUsagePresentation", () => {
  it("formats billion-scale token counts without million overflow", () => {
    expect(formatProviderTokenCount(6_220_800_000)).toBe("6.22B");
    expect(formatProviderTokenCount(279_500_000)).toBe("279.5m");
  });

  it("rounds a floor down so it never claims more than was counted", () => {
    expect(formatProviderTokenCount(10_600)).toBe("11k");
    expect(formatProviderTokenCount(10_600, { roundDown: true })).toBe("10k");
    expect(formatProviderTokenCount(6_229_999_999, { roundDown: true })).toBe("6.22B");
  });

  it("formats Codex rate limit usage with used percent and reset time", () => {
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-04-10T00:00:00.000Z",
      primaryLimitId: "codex",
      limits: [
        {
          limitId: "codex",
          limitName: "Codex",
          primary: {
            usedPercent: 37,
            remainingPercent: 63,
            resetsAt: 1_800_003_600,
            windowDurationMins: 300,
          },
        },
      ],
    };

    expect(deriveProviderAccountUsagePresentation(usage, 1_800_000_000_000)).toEqual({
      label: "Codex",
      reachedLimit: false,
      resetCredits: {
        availableCount: 0,
        label: "0 resets available",
        shortLabel: "None available",
        detail: "expiration dates unavailable",
      },
      windows: [
        {
          key: "primary",
          windowDurationMins: 300,
          label: "5h",
          detail: "37% used · resets in 1h",
          usedPercent: 37,
          remainingPercent: 63,
          reachedLimit: false,
          warning: false,
          elapsedPercent: 80,
          paceDetail: "80% of the 5-hour window has passed",
        },
      ],
    });
  });

  it("formats both Codex 5h and weekly usage windows", () => {
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-04-10T00:00:00.000Z",
      primaryLimitId: "codex",
      limits: [
        {
          limitId: "codex",
          primary: {
            usedPercent: 37,
            remainingPercent: 63,
            resetsAt: 1_800_003_600,
            windowDurationMins: 300,
          },
          secondary: {
            usedPercent: 64,
            remainingPercent: 36,
            resetsAt: 1_800_604_800,
            windowDurationMins: 10_080,
          },
        },
      ],
    };

    expect(deriveProviderAccountUsagePresentation(usage, 1_800_000_000_000)).toEqual({
      label: "Codex usage",
      reachedLimit: false,
      resetCredits: {
        availableCount: 0,
        label: "0 resets available",
        shortLabel: "None available",
        detail: "expiration dates unavailable",
      },
      windows: [
        {
          key: "primary",
          windowDurationMins: 300,
          label: "5h",
          detail: "37% used · resets in 1h",
          usedPercent: 37,
          remainingPercent: 63,
          reachedLimit: false,
          warning: false,
          elapsedPercent: 80,
          paceDetail: "80% of the 5-hour window has passed",
        },
        {
          key: "secondary",
          windowDurationMins: 10_080,
          label: "Weekly",
          detail: "64% used · ahead of pace · resets in 7d",
          usedPercent: 64,
          remainingPercent: 36,
          reachedLimit: false,
          warning: false,
          elapsedPercent: 0,
          paceDetail: "0% of the week has passed",
        },
      ],
    });
  });

  it("formats available Codex rate-limit reset credits", () => {
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-06-16T00:00:00.000Z",
      primaryLimitId: "codex",
      rateLimitResetCredits: {
        availableCount: 2,
        credits: [
          {
            id: "reset-1",
            resetType: "codexRateLimits",
            status: "available",
            grantedAt: 1_800_000_000,
            expiresAt: 1_802_592_000,
          },
        ],
      },
      limits: [
        {
          limitId: "codex",
          limitName: "Codex",
          primary: {
            usedPercent: 95,
            remainingPercent: 5,
            windowDurationMins: 300,
          },
        },
      ],
    };

    expect(deriveProviderAccountUsagePresentation(usage, 1_800_000_000_000)).toEqual({
      label: "Codex",
      reachedLimit: false,
      resetCredits: {
        availableCount: 2,
        label: "2 resets available",
        shortLabel: "2 available",
        detail: "next expires in 30d",
      },
      windows: [
        {
          key: "primary",
          windowDurationMins: 300,
          label: "5h",
          detail: "95% used",
          usedPercent: 95,
          remainingPercent: 5,
          reachedLimit: false,
          warning: true,
        },
      ],
    });
  });

  it("flags reset credits as expiring soon when a usable credit is near expiration", () => {
    const nowMs = Date.UTC(2026, 6, 14);
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: new Date(nowMs).toISOString(),
      rateLimitResetCredits: {
        availableCount: 1,
        credits: [
          {
            id: "reset-1",
            resetType: "codexRateLimits",
            status: "available",
            grantedAt: Math.floor(nowMs / 1000),
            expiresAt: Math.floor((nowMs + 3 * 24 * 60 * 60 * 1000) / 1000),
          },
        ],
      },
      limits: [],
    };

    expect(deriveProviderAccountUsagePresentation(usage, nowMs)?.resetCredits).toMatchObject({
      expirationUrgency: "soon",
    });
  });

  it("formats threshold-locked Antigravity banked resets with bankedCount and zero available", () => {
    const nowMs = Date.UTC(2026, 6, 14);
    const usage: ServerProviderAccountUsage = {
      source: "claude-oauth-usage",
      checkedAt: new Date(nowMs).toISOString(),
      rateLimitResetCredits: {
        availableCount: 0,
        credits: [
          {
            id: "banked-1",
            resetType: "unknown",
            status: "unknown",
            expiresAt: Math.floor((nowMs + 5 * 24 * 60 * 60 * 1000) / 1000),
            remainingCount: 2,
            title: "Gemini reset",
            description: "Applies to Gemini. Use more quota before claiming.",
            scopeModels: ["Gemini"],
          },
        ],
      },
      limits: [],
    };

    expect(deriveProviderAccountUsagePresentation(usage, nowMs)?.resetCredits).toEqual({
      availableCount: 0,
      bankedCount: 2,
      label: "2 banked · 0 available",
      shortLabel: "2 banked",
      detail: "next expires in 5d",
    });

    const withoutExpiry: ServerProviderAccountUsage = {
      ...usage,
      rateLimitResetCredits: {
        availableCount: 0,
        credits: [
          {
            id: "banked-2",
            resetType: "unknown",
            status: "unknown",
            title: "Gemini reset",
          },
        ],
      },
    };
    expect(deriveProviderAccountUsagePresentation(withoutExpiry, nowMs)?.resetCredits).toEqual({
      availableCount: 0,
      bankedCount: 1,
      label: "1 banked · 0 available",
      shortLabel: "1 banked",
      detail: "use more quota to unlock",
    });
  });

  it("formats Codex token usage history", () => {
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-06-18T00:00:00.000Z",
      limits: [],
      tokenUsage: {
        checkedAt: "2026-06-18T00:00:00.000Z",
        dailyBuckets: [
          { startDate: "2026-06-16", tokens: 1200 },
          { startDate: "2026-06-17", tokens: 3400 },
        ],
        summary: {
          currentStreakDays: 2,
          lifetimeTokens: 4600,
          longestRunningTurnSec: 660,
          longestStreakDays: 5,
          peakDailyTokens: 3400,
        },
      },
    };

    expect(deriveProviderAccountUsagePresentation(usage, 1_800_000_000_000)).toEqual({
      label: "Codex usage",
      reachedLimit: false,
      resetCredits: {
        availableCount: 0,
        label: "0 resets available",
        shortLabel: "None available",
        detail: "expiration dates unavailable",
      },
      tokenUsage: {
        label: "Token history",
        checkedAt: "2026-06-18T00:00:00.000Z",
        scope: "account",
        completeLifetimeHistory: true,
        summary: [
          { key: "lifetimeTokens", label: "Lifetime tokens", value: "4.6k" },
          { key: "peakDailyTokens", label: "Peak tokens", value: "3.4k" },
          { key: "longestRunningTurnSec", label: "Longest task", value: "11m" },
          { key: "currentStreakDays", label: "Current streak", value: "2d" },
          { key: "longestStreakDays", label: "Longest streak", value: "5d" },
        ],
        buckets: [
          {
            startDate: "2026-06-16",
            label: "Jun 16",
            tokens: 1200,
            tokenLabel: "1.2k",
            intensityPercent: 35,
          },
          {
            startDate: "2026-06-17",
            label: "Jun 17",
            tokens: 3400,
            tokenLabel: "3.4k",
            intensityPercent: 100,
          },
        ],
      },
      windows: [],
    });
  });

  it("labels machine-scoped Claude token history honestly", () => {
    const usage: ServerProviderAccountUsage = {
      source: "claude-oauth-usage",
      checkedAt: "2026-08-12T12:00:00.000Z",
      limits: [],
      tokenUsage: {
        checkedAt: "2026-08-12T12:00:00.000Z",
        scope: "local",
        coverageStartDate: "2025-08-12",
        coverageEndDate: "2026-08-12",
        completeLifetimeHistory: false,
        dailyBuckets: [{ startDate: "2026-08-11", tokens: 4200 }],
        summary: { lifetimeTokens: 4200, peakDailyTokens: 4200 },
      },
    };

    expect(deriveProviderAccountUsagePresentation(usage)?.tokenUsage).toMatchObject({
      label: "Local token activity",
      scope: "local",
      coverageStartDate: "2025-08-12",
      coverageEndDate: "2026-08-12",
      completeLifetimeHistory: false,
      summary: [
        { key: "lifetimeTokens", label: "Tracked tokens", value: "4.2k" },
        { key: "peakDailyTokens", label: "Peak tokens", value: "4.2k" },
      ],
    });
  });

  it("does not add a monthly spend-control row to normal Codex usage windows", () => {
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-06-04T00:00:00.000Z",
      limits: [
        {
          limitId: "codex",
          limitName: "Codex",
          planType: "pro",
          primary: {
            usedPercent: 37,
            remainingPercent: 63,
            resetsAt: 1_800_003_600,
            windowDurationMins: 300,
          },
        },
      ],
    };

    expect(deriveProviderAccountUsagePresentation(usage, 1_800_000_000_000)).toEqual({
      label: "Codex",
      reachedLimit: false,
      resetCredits: {
        availableCount: 0,
        label: "0 resets available",
        shortLabel: "None available",
        detail: "expiration dates unavailable",
      },
      windows: [
        {
          key: "primary",
          windowDurationMins: 300,
          label: "5h",
          detail: "37% used · resets in 1h",
          usedPercent: 37,
          remainingPercent: 63,
          reachedLimit: false,
          warning: false,
          elapsedPercent: 80,
          paceDetail: "80% of the 5-hour window has passed",
        },
      ],
    });
  });

  it("marks reached Codex limits", () => {
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-04-10T00:00:00.000Z",
      limits: [
        {
          limitId: "codex",
          rateLimitReachedType: "rate_limit_reached",
          primary: {
            usedPercent: 100,
            remainingPercent: 0,
          },
        },
      ],
    };

    expect(deriveProviderAccountUsagePresentation(usage, 1_800_000_000_000)).toEqual({
      label: "Codex usage",
      reachedLimit: true,
      resetCredits: {
        availableCount: 0,
        label: "0 resets available",
        shortLabel: "None available",
        detail: "expiration dates unavailable",
      },
      windows: [
        {
          key: "primary",
          label: "5h",
          detail: "limit reached",
          usedPercent: 100,
          remainingPercent: 0,
          reachedLimit: true,
          warning: true,
        },
      ],
    });
  });

  it("formats Claude 5h and weekly usage windows from the oauth usage source", () => {
    const usage: ServerProviderAccountUsage = {
      source: "claude-oauth-usage",
      checkedAt: "2026-06-10T00:00:00.000Z",
      primaryLimitId: "claude",
      limits: [
        {
          limitId: "claude",
          primary: {
            usedPercent: 31,
            remainingPercent: 69,
            resetsAt: 1_800_009_120_000,
            windowDurationMins: 300,
          },
          secondary: {
            usedPercent: 69,
            remainingPercent: 31,
            resetsAt: 1_800_604_800_000,
            windowDurationMins: 10_080,
          },
        },
      ],
    };

    expect(deriveProviderAccountUsagePresentation(usage, 1_800_000_000_000)).toEqual({
      label: "Claude usage",
      externalResets: { label: "Use on claude.ai", url: "https://claude.ai/settings/usage" },
      reachedLimit: false,
      windows: [
        {
          key: "primary",
          windowDurationMins: 300,
          label: "5h",
          detail: "31% used · resets in 2h 32m",
          usedPercent: 31,
          remainingPercent: 69,
          reachedLimit: false,
          warning: false,
          elapsedPercent: 49.3,
          paceDetail: "49% of the 5-hour window has passed",
        },
        {
          key: "secondary",
          windowDurationMins: 10_080,
          label: "Weekly",
          detail: "69% used · ahead of pace · resets in 7d",
          usedPercent: 69,
          remainingPercent: 31,
          reachedLimit: false,
          warning: false,
          elapsedPercent: 0,
          paceDetail: "0% of the week has passed",
        },
      ],
    });
  });

  it("appends scoped Claude limits as extra windows honoring provider severity", () => {
    const usage: ServerProviderAccountUsage = {
      source: "claude-oauth-usage",
      checkedAt: "2026-07-03T00:00:00.000Z",
      primaryLimitId: "claude",
      limits: [
        {
          limitId: "claude",
          primary: {
            usedPercent: 35,
            remainingPercent: 65,
            resetsAt: 1_800_009_120_000,
            windowDurationMins: 300,
          },
          secondary: {
            usedPercent: 39,
            remainingPercent: 61,
            resetsAt: 1_800_604_800_000,
            windowDurationMins: 10_080,
          },
          scoped: [
            {
              scopeLabel: "Fable",
              usedPercent: 78,
              remainingPercent: 22,
              resetsAt: 1_800_604_800_000,
              windowDurationMins: 10_080,
              severity: "warning",
            },
          ],
        },
      ],
    };

    const presentation = deriveProviderAccountUsagePresentation(usage, 1_800_000_000_000);
    expect(presentation?.windows).toEqual([
      {
        key: "primary",
        windowDurationMins: 300,
        label: "5h",
        detail: "35% used · resets in 2h 32m",
        usedPercent: 35,
        remainingPercent: 65,
        reachedLimit: false,
        warning: false,
        elapsedPercent: 49.3,
        paceDetail: "49% of the 5-hour window has passed",
      },
      {
        key: "secondary",
        windowDurationMins: 10_080,
        label: "Weekly",
        detail: "39% used · ahead of pace · resets in 7d",
        usedPercent: 39,
        remainingPercent: 61,
        reachedLimit: false,
        warning: false,
        elapsedPercent: 0,
        paceDetail: "0% of the week has passed",
      },
      {
        key: "scoped-0",
        windowDurationMins: 10_080,
        label: "Fable (weekly)",
        shortLabel: "Fable",
        detail: "78% used · ahead of pace · resets in 7d",
        usedPercent: 78,
        remainingPercent: 22,
        reachedLimit: false,
        warning: true,
        elapsedPercent: 0,
        paceDetail: "0% of the week has passed",
        scope: { name: "Fable", period: "Weekly", resetDetail: "resets in 7d" },
      },
    ]);
    expect(presentation?.reachedLimit).toBe(false);
    expect(isProviderUsageNearLimit(presentation ?? null)).toBe(true);
  });

  it("marks reached scoped limits without blocking sibling windows", () => {
    const usage: ServerProviderAccountUsage = {
      source: "claude-oauth-usage",
      checkedAt: "2026-07-03T00:00:00.000Z",
      primaryLimitId: "claude",
      limits: [
        {
          limitId: "claude",
          primary: {
            usedPercent: 35,
            remainingPercent: 65,
            windowDurationMins: 300,
          },
          scoped: [
            {
              scopeLabel: "Fable",
              usedPercent: 100,
              remainingPercent: 0,
              resetsAt: 1_800_604_800_000,
              windowDurationMins: 10_080,
              severity: "exceeded",
            },
          ],
        },
      ],
    };

    const presentation = deriveProviderAccountUsagePresentation(usage, 1_800_000_000_000);
    expect(presentation?.windows).toEqual([
      {
        key: "primary",
        windowDurationMins: 300,
        label: "5h",
        detail: "35% used",
        usedPercent: 35,
        remainingPercent: 65,
        reachedLimit: false,
        warning: false,
      },
      {
        key: "scoped-0",
        windowDurationMins: 10_080,
        label: "Fable (weekly)",
        shortLabel: "Fable",
        detail: "limit reached · resets in 7d",
        usedPercent: 100,
        remainingPercent: 0,
        reachedLimit: true,
        warning: true,
        elapsedPercent: 0,
        paceDetail: "0% of the week has passed",
        scope: { name: "Fable", period: "Weekly", resetDetail: "resets in 7d" },
      },
    ]);
    expect(presentation?.reachedLimit).toBe(true);
  });

  it("marks a capped Claude 5h window as limit reached while keeping weekly usage", () => {
    const usage: ServerProviderAccountUsage = {
      source: "claude-oauth-usage",
      checkedAt: "2026-06-10T15:00:00.000Z",
      primaryLimitId: "claude",
      limits: [
        {
          limitId: "claude",
          primary: {
            usedPercent: 100,
            remainingPercent: 0,
            resetsAt: 1_781_116_200_000,
            windowDurationMins: 300,
          },
          secondary: {
            usedPercent: 9,
            remainingPercent: 91,
            resetsAt: 1_781_233_200_000,
            windowDurationMins: 10_080,
          },
        },
      ],
    };

    expect(deriveProviderAccountUsagePresentation(usage, 1_781_104_200_000)).toEqual({
      label: "Claude usage",
      externalResets: { label: "Use on claude.ai", url: "https://claude.ai/settings/usage" },
      reachedLimit: true,
      windows: [
        {
          key: "primary",
          windowDurationMins: 300,
          label: "5h",
          detail: "limit reached \u00b7 resets in 3h 20m",
          usedPercent: 100,
          remainingPercent: 0,
          reachedLimit: true,
          warning: true,
          elapsedPercent: 33.3,
          paceDetail: "33% of the 5-hour window has passed",
        },
        {
          key: "secondary",
          windowDurationMins: 10_080,
          label: "Weekly",
          detail: "9% used \u00b7 blocked by 5h limit \u00b7 resets in 1d 11h",
          usedPercent: 9,
          remainingPercent: 91,
          reachedLimit: false,
          warning: false,
          elapsedPercent: 78.7,
          paceDetail: "79% of the week has passed",
        },
      ],
    });
  });

  it("keeps weekly usage available when the provider reports the 5h cap as reached", () => {
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-06-10T15:00:00.000Z",
      primaryLimitId: "codex",
      limits: [
        {
          limitId: "codex",
          rateLimitReachedType: "rate_limit_reached",
          primary: {
            usedPercent: 100,
            remainingPercent: 0,
            resetsAt: 1_781_116_200,
            windowDurationMins: 300,
          },
          secondary: {
            usedPercent: 64,
            remainingPercent: 36,
            resetsAt: 1_781_233_200,
            windowDurationMins: 10_080,
          },
        },
      ],
    };

    expect(deriveProviderAccountUsagePresentation(usage, 1_781_104_200_000)).toEqual({
      label: "Codex usage",
      reachedLimit: true,
      resetCredits: {
        availableCount: 0,
        label: "0 resets available",
        shortLabel: "None available",
        detail: "expiration dates unavailable",
      },
      windows: [
        {
          key: "primary",
          windowDurationMins: 300,
          label: "5h",
          detail: "limit reached \u00b7 resets in 3h 20m",
          usedPercent: 100,
          remainingPercent: 0,
          reachedLimit: true,
          warning: true,
          elapsedPercent: 33.3,
          paceDetail: "33% of the 5-hour window has passed",
        },
        {
          key: "secondary",
          windowDurationMins: 10_080,
          label: "Weekly",
          detail: "64% used \u00b7 blocked by 5h limit \u00b7 resets in 1d 11h",
          usedPercent: 64,
          remainingPercent: 36,
          reachedLimit: false,
          warning: false,
          elapsedPercent: 78.7,
          paceDetail: "79% of the week has passed",
        },
      ],
    });
  });

  it("keeps 5h usage available when the provider reports the weekly cap as reached", () => {
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-06-10T15:00:00.000Z",
      primaryLimitId: "codex",
      limits: [
        {
          limitId: "codex",
          rateLimitReachedType: "rate_limit_reached",
          primary: {
            usedPercent: 42,
            remainingPercent: 58,
            resetsAt: 1_781_116_200,
            windowDurationMins: 300,
          },
          secondary: {
            usedPercent: 100,
            remainingPercent: 0,
            resetsAt: 1_781_233_200,
            windowDurationMins: 10_080,
          },
        },
      ],
    };

    expect(deriveProviderAccountUsagePresentation(usage, 1_781_104_200_000)).toEqual({
      label: "Codex usage",
      reachedLimit: true,
      resetCredits: {
        availableCount: 0,
        label: "0 resets available",
        shortLabel: "None available",
        detail: "expiration dates unavailable",
      },
      windows: [
        {
          key: "primary",
          windowDurationMins: 300,
          label: "5h",
          detail: "42% used \u00b7 blocked by weekly limit \u00b7 resets in 3h 20m",
          usedPercent: 42,
          remainingPercent: 58,
          reachedLimit: false,
          warning: false,
          elapsedPercent: 33.3,
          paceDetail: "33% of the 5-hour window has passed",
        },
        {
          key: "secondary",
          windowDurationMins: 10_080,
          label: "Weekly",
          detail: "limit reached \u00b7 resets in 1d 11h",
          usedPercent: 100,
          remainingPercent: 0,
          reachedLimit: true,
          warning: true,
          elapsedPercent: 78.7,
          paceDetail: "79% of the week has passed",
        },
      ],
    });
  });

  it("formats Codex monthly spend-control limits", () => {
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-06-04T00:00:00.000Z",
      limits: [
        {
          limitId: "codex",
          limitName: "Codex",
          planType: "enterprise",
          individualLimit: {
            limit: "$100.00",
            used: "$35.00",
            remainingPercent: 65,
            resetsAt: 1_800_086_400,
          },
        },
      ],
    };

    expect(deriveProviderAccountUsagePresentation(usage, 1_800_000_000_000)).toEqual({
      label: "Codex",
      reachedLimit: false,
      resetCredits: {
        availableCount: 0,
        label: "0 resets available",
        shortLabel: "None available",
        detail: "expiration dates unavailable",
      },
      spendControl: {
        label: "Monthly",
        detail: "$35.00 used of $100.00 - 35% used - resets in 1d",
        usedPercent: 35,
        remainingPercent: 65,
        reachedLimit: false,
        warning: false,
      },
      windows: [],
    });
  });
});

describe("usageWindowElapsedPercent", () => {
  const nowMs = 1_800_000_000_000;

  it("places a reading in its window, and leaves out readings it can't place", () => {
    // Two days into a week: 2/7 of the window has passed.
    const week = { windowDurationMins: 10_080, resetsAt: (nowMs + 5 * 86_400_000) / 1000 };
    expect(usageWindowElapsedPercent(week, nowMs)).toBe(28.6);
    // No window length, or a reset time already past or further off than the window.
    expect(usageWindowElapsedPercent({ resetsAt: week.resetsAt }, nowMs)).toBeUndefined();
    expect(usageWindowElapsedPercent({ ...week, resetsAt: nowMs / 1000 - 60 }, nowMs)).toBe(
      undefined,
    );
    expect(
      usageWindowElapsedPercent({ ...week, resetsAt: (nowMs + 8 * 86_400_000) / 1000 }, nowMs),
    ).toBeUndefined();
  });

  it("says a limit is ahead of pace only once usage is clearly past the mark", () => {
    const detailAt = (usedPercent: number) =>
      deriveProviderAccountUsagePresentation(
        {
          source: "codex-rate-limits",
          checkedAt: "2026-04-10T00:00:00.000Z",
          limits: [
            {
              secondary: {
                usedPercent,
                remainingPercent: 100 - usedPercent,
                resetsAt: (nowMs + 5 * 86_400_000) / 1000,
                windowDurationMins: 10_080,
              },
            },
          ],
        },
        nowMs,
      )?.windows[0]?.detail;
    // 28.6% of the week has passed.
    expect(detailAt(30)).toBe("30% used · resets in 5d");
    expect(detailAt(34)).toBe("34% used · ahead of pace · resets in 5d");
  });

  it("shows pace marks on 5h sessions while keeping ahead-of-pace copy on weekly windows", () => {
    const presentation = deriveProviderAccountUsagePresentation(
      {
        source: "grok-billing",
        checkedAt: "2026-04-10T00:00:00.000Z",
        primaryLimitId: "antigravity",
        limits: [
          {
            limitId: "antigravity",
            limitName: "Antigravity usage",
            scoped: [
              {
                scopeLabel: "Gemini",
                usedPercent: 40,
                remainingPercent: 60,
                resetsAt: nowMs + 4 * 3_600_000,
                windowDurationMins: 300,
              },
              {
                scopeLabel: "Gemini",
                usedPercent: 40,
                remainingPercent: 60,
                resetsAt: nowMs + 5 * 86_400_000,
                windowDurationMins: 10_080,
              },
            ],
          },
        ],
      },
      nowMs,
    );

    expect(presentation?.windows).toEqual([
      expect.objectContaining({
        label: "Gemini (5h)",
        detail: "40% used · resets in 4h",
        elapsedPercent: 20,
        paceDetail: "20% of the 5-hour window has passed",
      }),
      expect.objectContaining({
        label: "Gemini (weekly)",
        detail: "40% used · ahead of pace · resets in 5d",
        elapsedPercent: 28.6,
        paceDetail: "29% of the week has passed",
      }),
    ]);
  });
});

describe("deriveProviderAccountUsagePresentationForProvider", () => {
  const nowMs = Date.parse("2026-07-09T12:00:00.000Z");
  const claude = ProviderDriverKind.make("claudeAgent");
  const readingFrom = (checkedAt: string): ServerProviderAccountUsage => ({
    source: "claude-oauth-usage",
    checkedAt,
    primaryLimitId: "claude",
    limits: [
      {
        limitId: "claude",
        primary: { usedPercent: 31, remainingPercent: 69, windowDurationMins: 300, checkedAt },
      },
    ],
  });
  const tokenAuth = (
    reason?: "signed_out" | "rate_limited" | "unreachable",
  ): ServerProvider["auth"] => ({
    status: "authenticated",
    type: "longLivedOAuthToken",
    capabilities: { usage: { status: "unavailable", ...(reason ? { reason } : {}) } },
  });

  it("asks for sign-in only when Claude is signed out, and keeps the numbers it has", () => {
    // Signed out with no numbers at all: one line and the offer, no empty meters.
    const signedOut = deriveProviderAccountUsagePresentationForProvider(
      { driver: claude, auth: tokenAuth("signed_out") },
      nowMs,
    );
    expect(signedOut).toEqual({
      label: "Claude usage",
      reachedLimit: false,
      windows: [],
      notice: { signIn: true, text: "Claude is signed out. Sign in to see usage." },
    });
    // Nothing to mistake for a reading: no headline figure, no compact lines.
    expect(headlineUsageMeter(signedOut!)).toBeNull();
    expect(compactUsageMeters(signedOut!)).toEqual([]);

    // Signed out, but chats keep the meter fed.
    const fed = deriveProviderAccountUsagePresentationForProvider(
      {
        driver: claude,
        auth: tokenAuth("signed_out"),
        accountUsage: readingFrom("2026-07-09T11:58:00.000Z"),
      },
      nowMs,
    );
    expect(fed?.windows).toEqual([expect.objectContaining({ key: "primary", detail: "31% used" })]);
    expect(fed?.notice).toEqual({
      signIn: true,
      text: "Claude is signed out. Usage updates only when you chat.",
    });
  });

  it("stays quiet about a failed check while the kept numbers are recent", () => {
    for (const reason of ["rate_limited", "unreachable"] as const) {
      const recent = deriveProviderAccountUsagePresentationForProvider(
        {
          driver: claude,
          auth: tokenAuth(reason),
          accountUsage: readingFrom("2026-07-09T11:55:00.000Z"),
        },
        nowMs,
      );
      expect(recent?.notice).toBeUndefined();
      expect(recent?.windows[0]?.detail).toBe("31% used");
    }

    // Once the reading is old, each row says how old and the reason is named.
    const old = deriveProviderAccountUsagePresentationForProvider(
      {
        driver: claude,
        auth: tokenAuth("rate_limited"),
        accountUsage: readingFrom("2026-07-09T09:00:00.000Z"),
      },
      nowMs,
    );
    expect(old?.windows[0]?.detail).toBe("31% used · as of 3h ago");
    expect(old?.notice).toEqual({
      signIn: false,
      text: "Claude is limiting usage checks. Trying again soon.",
    });

    // Nothing to show yet: say it is temporary, and do not offer sign-in.
    expect(
      deriveProviderAccountUsagePresentationForProvider(
        { driver: claude, auth: tokenAuth("unreachable") },
        nowMs,
      )?.notice,
    ).toEqual({ signIn: false, text: "Couldn't check usage just now. Trying again soon." });
  });

  it("keeps local token history beside the notice, which has no meters of its own", () => {
    const presentation = deriveProviderAccountUsagePresentationForProvider(
      {
        driver: claude,
        auth: tokenAuth("signed_out"),
        accountUsage: {
          source: "claude-oauth-usage",
          checkedAt: "2026-07-09T11:58:00.000Z",
          limits: [],
          tokenUsage: {
            scope: "local",
            checkedAt: "2026-07-09T11:58:00.000Z",
            dailyBuckets: [{ startDate: "2026-07-08", tokens: 1_200 }],
            summary: { lifetimeTokens: 1_200 },
          },
        },
      },
      nowMs,
    );

    expect(presentation?.windows).toEqual([]);
    expect(presentation?.tokenUsage?.scope).toBe("local");
    expect(presentation?.notice).toEqual({
      signIn: true,
      text: "Claude is signed out. Sign in to see usage.",
    });
  });

  it("leaves readable Claude limits alone", () => {
    const presentation = deriveProviderAccountUsagePresentationForProvider({
      driver: claude,
      auth: {
        status: "authenticated",
        type: "maxplan",
        capabilities: { usage: { status: "verified" } },
      },
      accountUsage: makeUsage(41),
    });

    expect(presentation?.notice).toBeUndefined();
    expect(presentation?.windows.map((window) => window.usedPercent)).toEqual([41]);
  });

  it("never blames the sign-in for limits a server gives no reason for", () => {
    // A server that gives no reason still gives its own words for it.
    expect(
      deriveProviderAccountUsagePresentationForProvider(
        {
          driver: claude,
          auth: {
            status: "unauthenticated",
            type: "maxplan",
            capabilities: {
              chat: { status: "unavailable" },
              usage: { status: "unavailable", detail: "Usage was not checked." },
            },
          },
        },
        nowMs,
      )?.notice,
    ).toEqual({ signIn: false, text: "Usage was not checked." });

    // A sign-in whose server said nothing about usage: say the limits are
    // missing, and stop there.
    expect(
      deriveProviderAccountUsagePresentationForProvider(
        { driver: claude, auth: { status: "authenticated", type: "maxplan" } },
        nowMs,
      ),
    ).toEqual({
      label: "Claude usage",
      reachedLimit: false,
      windows: [],
      notice: { signIn: false, text: "Plan limits can't be read right now." },
    });
  });

  it("does not report missing Claude limits for API-key auth", () => {
    expect(
      deriveProviderAccountUsagePresentationForProvider(
        {
          driver: claude,
          auth: {
            status: "authenticated",
            type: "apiKey",
            label: "Claude API Key",
            capabilities: { usage: { status: "unavailable" } },
          },
        },
        nowMs,
      ),
    ).toBeNull();
  });

  it("says what Antigravity's server says about its limits, in its words", () => {
    const antigravity = ProviderDriverKind.make("antigravity");
    const reading = (checkedAt: string): ServerProviderAccountUsage => ({
      source: "grok-billing",
      checkedAt,
      primaryLimitId: "antigravity",
      limits: [
        {
          limitId: "antigravity",
          limitName: "Antigravity usage",
          scoped: [
            {
              scopeLabel: "Gemini",
              scopeModels: ["Gemini"],
              usedPercent: 12,
              remainingPercent: 88,
              windowDurationMins: 300,
              checkedAt,
            },
          ],
        },
      ],
    });
    const auth = (
      usage: NonNullable<NonNullable<ServerProvider["auth"]["capabilities"]>["usage"]>,
    ): ServerProvider["auth"] => ({
      status: "authenticated",
      type: "oauth-personal",
      capabilities: { usage },
    });
    const expired = { status: "unavailable" as const, detail: "Start a chat to refresh." };
    const failed = {
      status: "unavailable" as const,
      reason: "unreachable" as const,
      detail: "Couldn't read Antigravity limits.",
    };

    // An expired sign-in is said beside the kept numbers, which show their age.
    const kept = deriveProviderAccountUsagePresentationForProvider(
      {
        driver: antigravity,
        auth: auth(expired),
        accountUsage: reading("2026-07-09T10:00:00.000Z"),
      },
      nowMs,
    );
    expect(kept?.label).toBe("Antigravity usage");
    expect(kept?.windows[0]?.detail).toBe("12% used · as of 2h ago");
    expect(kept?.notice).toEqual({ signIn: false, text: "Start a chat to refresh." });

    // A failed read stays quiet while the numbers are recent, and says so with none.
    expect(
      deriveProviderAccountUsagePresentationForProvider(
        {
          driver: antigravity,
          auth: auth(failed),
          accountUsage: reading("2026-07-09T11:58:00.000Z"),
        },
        nowMs,
      )?.notice,
    ).toBeUndefined();
    expect(
      deriveProviderAccountUsagePresentationForProvider(
        { driver: antigravity, auth: auth(failed) },
        nowMs,
      ),
    ).toEqual({
      label: "Antigravity usage",
      windows: [],
      reachedLimit: false,
      notice: { signIn: false, text: "Couldn't read Antigravity limits." },
    });
  });
});

const makeUsage = (usedPercent: number): ServerProviderAccountUsage => ({
  source: "claude-oauth-usage",
  checkedAt: "2026-06-10T00:00:00.000Z",
  limits: [
    {
      limitId: "claude",
      primary: {
        usedPercent,
        remainingPercent: 100 - usedPercent,
        windowDurationMins: 300,
      },
    },
  ],
});

describe("isProviderUsageNearLimit", () => {
  it("is false for null presentations and usage below the threshold", () => {
    expect(isProviderUsageNearLimit(null)).toBe(false);
    expect(isProviderUsageNearLimit(deriveProviderAccountUsagePresentation(makeUsage(74)))).toBe(
      false,
    );
  });

  it("is true once any window crosses the threshold", () => {
    expect(isProviderUsageNearLimit(deriveProviderAccountUsagePresentation(makeUsage(75)))).toBe(
      true,
    );
  });

  it("blends the meter color from amber at the threshold to red at 100%", () => {
    expect(usageMeterColor(60, false)).toBeUndefined();
    expect(usageMeterColor(75, true)).toBe(
      "color-mix(in oklab, var(--color-destructive) 0%, var(--color-warning))",
    );
    expect(usageMeterColor(87.5, true)).toBe(
      "color-mix(in oklab, var(--color-destructive) 50%, var(--color-warning))",
    );
    expect(usageMeterColor(100, true)).toBe(
      "color-mix(in oklab, var(--color-destructive) 100%, var(--color-warning))",
    );
    // Provider-reported severity below the threshold stays amber.
    expect(usageMeterColor(40, true)).toBe(
      "color-mix(in oklab, var(--color-destructive) 0%, var(--color-warning))",
    );
  });

  it("colors the near-limit dot by the hottest meter and fully red when a limit is reached", () => {
    expect(providerUsageNearLimitColor(deriveProviderAccountUsagePresentation(makeUsage(50)))).toBe(
      undefined,
    );
    expect(providerUsageNearLimitColor(deriveProviderAccountUsagePresentation(makeUsage(80)))).toBe(
      "color-mix(in oklab, var(--color-destructive) 20%, var(--color-warning))",
    );
    const reached: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-04-10T00:00:00.000Z",
      limits: [
        {
          limitId: "codex",
          rateLimitReachedType: "rate_limit_reached",
          primary: { usedPercent: 12, remainingPercent: 88 },
        },
      ],
    };
    expect(providerUsageNearLimitColor(deriveProviderAccountUsagePresentation(reached))).toBe(
      "color-mix(in oklab, var(--color-destructive) 100%, var(--color-warning))",
    );
  });

  it("is true when the limit is reached even with low window percentages", () => {
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-04-10T00:00:00.000Z",
      limits: [
        {
          limitId: "codex",
          rateLimitReachedType: "rate_limit_reached",
          primary: { usedPercent: 12, remainingPercent: 88 },
        },
      ],
    };
    expect(isProviderUsageNearLimit(deriveProviderAccountUsagePresentation(usage))).toBe(true);
  });

  it("is true when the monthly spend control crosses the threshold", () => {
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-06-04T00:00:00.000Z",
      limits: [
        {
          limitId: "codex",
          individualLimit: {
            limit: "$100.00",
            used: "$95.00",
            remainingPercent: 5,
          },
        },
      ],
    };
    expect(isProviderUsageNearLimit(deriveProviderAccountUsagePresentation(usage))).toBe(true);
  });
});

describe("a model's own usage limit", () => {
  const NOW = 1_800_000_000_000;
  /** Claude this week: the account at `weekly`%, Fable's own week at `fable`%. */
  const claude = (weekly: number, fable: number) =>
    deriveProviderAccountUsagePresentation(
      {
        source: "claude-oauth-usage",
        checkedAt: "2026-07-03T00:00:00.000Z",
        primaryLimitId: "claude",
        limits: [
          {
            limitId: "claude",
            secondary: {
              usedPercent: weekly,
              remainingPercent: 100 - weekly,
              resetsAt: NOW + 3 * 86_400_000 + 16 * 3_600_000,
              windowDurationMins: 10_080,
            },
            scoped: [
              {
                scopeLabel: "Fable",
                usedPercent: fable,
                remainingPercent: 100 - fable,
                resetsAt: NOW + 3 * 86_400_000 + 16 * 3_600_000,
                windowDurationMins: 10_080,
              },
            ],
          },
        ],
      },
      NOW,
    );

  it("matches every model named after the limit, as whole words only", () => {
    const usage = claude(40, 64);
    expect(modelOwnUsageLimit(usage, "Claude Fable 5.2")?.usedPercent).toBe(64);
    expect(modelOwnUsageLimit(usage, "Claude Fable 5.1")?.usedPercent).toBe(64);
    expect(modelOwnUsageLimit(usage, "Claude Opus 5.5")).toBeNull();
    expect(modelOwnUsageLimit(usage, "Fablesque 1")).toBeNull();
  });

  it("reads grey, then amber, then red with when it resets", () => {
    const label = (fable: number) =>
      modelUsageLimitLabel(modelOwnUsageLimit(claude(40, fable), "Claude Fable 5.2")!);
    expect(label(64)).toMatchObject({ text: "64% of week", tone: "normal" });
    expect(label(82)).toMatchObject({ text: "82% of week", tone: "warning" });
    expect(label(100)).toMatchObject({ text: "Limit · resets in 3d 16h", tone: "reached" });
  });

  const antigravity = deriveProviderAccountUsagePresentation(
    {
      source: "grok-billing",
      checkedAt: "2026-07-03T00:00:00.000Z",
      primaryLimitId: "antigravity",
      limits: [
        {
          limitId: "antigravity",
          limitName: "Antigravity usage",
          scoped: [
            ["Gemini", ["Gemini"], 300, 20],
            ["Gemini", ["Gemini"], 10_080, 35],
            ["Gemini 4 Argon", ["Argon"], 10_080, 90],
            ["Claude & GPT", ["Claude", "GPT"], 300, 60],
          ].map(([scopeLabel, scopeModels, windowDurationMins, usedPercent]) => ({
            scopeLabel: scopeLabel as string,
            scopeModels: scopeModels as string[],
            ...(scopeLabel === "Gemini" ? { scopeExcludes: ["Argon"] } : {}),
            usedPercent: usedPercent as number,
            remainingPercent: 100 - (usedPercent as number),
            windowDurationMins: windowDurationMins as number,
          })),
        },
      ],
    },
    NOW,
  );

  it("gives each Antigravity model its own family's limit", () => {
    expect(modelOwnUsageLimit(antigravity, "Gemini 3.1 Pro")?.usedPercent).toBe(35);
    expect(modelOwnUsageLimit(antigravity, "Gemini 4 Argon")?.usedPercent).toBe(90);
    expect(modelOwnUsageLimit(antigravity, "Claude Sonnet 5.5")?.label).toBe("Claude & GPT (5h)");
    expect(modelOwnUsageLimit(antigravity, "GPT-OSS 120B")?.usedPercent).toBe(60);
  });

  it("keeps the period on short labels two windows share", () => {
    expect(compactUsageMeters(antigravity!, 10).map((line) => line.label)).toEqual([
      "Gemini (5h)",
      "Gemini (weekly)",
      "Gemini 4 Argon",
      "Claude & GPT",
    ]);
  });

  it("leaves a model's own limit out of the account's near-limit mark", () => {
    // Fable's week is used up, the account's is not: only Fable's row says so.
    expect(isProviderUsageNearLimit(claude(40, 100), { modelLimits: false })).toBe(false);
    expect(isProviderUsageNearLimit(claude(40, 100))).toBe(true);
    expect(isProviderUsageNearLimit(claude(84, 10), { modelLimits: false })).toBe(true);
    // An account out of its plan, with no windows to say so.
    const outOfPlan = deriveProviderAccountUsagePresentation(
      {
        source: "codex-rate-limits",
        checkedAt: "2026-07-03T00:00:00.000Z",
        limits: [
          {
            limitId: "codex",
            rateLimitReachedType: "rate_limit_reached",
            primary: { usedPercent: 40, remainingPercent: 60 },
          },
        ],
      },
      NOW,
    );
    expect(isProviderUsageNearLimit(outOfPlan, { modelLimits: false })).toBe(true);
  });
});

describe("compactUsageMeters", () => {
  const window = (key: string, label: string, usedPercent: number, shortLabel?: string) => ({
    key,
    label,
    ...(shortLabel ? { shortLabel } : {}),
    detail: `${usedPercent}% used`,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    reachedLimit: false,
    warning: false,
  });

  it("lists every window in order, with scoped windows under their short label", () => {
    const lines = compactUsageMeters({
      windows: [
        window("primary", "5h", 29),
        window("secondary", "Weekly", 49),
        window("scoped-0", "Fable (weekly)", 0, "Fable"),
      ],
    });

    expect(lines.map((line) => [line.label, line.usedPercent])).toEqual([
      ["5h", 29],
      ["Weekly", 49],
      ["Fable", 0],
    ]);
  });

  it("past the limit keeps the account-wide windows and the fullest of the rest", () => {
    const lines = compactUsageMeters(
      {
        windows: [
          window("primary", "5h", 1),
          window("secondary", "Weekly", 2),
          window("scoped-0", "Fable (weekly)", 10, "Fable"),
          window("scoped-1", "Opus (weekly)", 80, "Opus"),
          window("scoped-2", "Sonnet (weekly)", 40, "Sonnet"),
        ],
      },
      4,
    );

    expect(lines.map((line) => line.label)).toEqual(["5h", "Weekly", "Opus", "Sonnet"]);
  });

  it("keeps 5h and Weekly when a spend control takes the first line", () => {
    const lines = compactUsageMeters(
      {
        spendControl: {
          label: "Monthly",
          detail: "5% used",
          usedPercent: 5,
          remainingPercent: 95,
          reachedLimit: false,
          warning: false,
        },
        windows: [
          window("primary", "5h", 1),
          window("secondary", "Weekly", 2),
          window("scoped-0", "Fable (weekly)", 10, "Fable"),
          window("scoped-1", "Opus (weekly)", 80, "Opus"),
        ],
      },
      4,
    );

    expect(lines.map((line) => line.label)).toEqual(["Monthly", "5h", "Weekly", "Opus"]);
  });
});

describe("providerRateLimitResetCreditExpirationUrgency", () => {
  const nowMs = Date.UTC(2026, 6, 14);
  const daysFromNow = (days: number) => (nowMs + days * 24 * 60 * 60 * 1000) / 1000;

  it("grades expiration urgency from remaining time", () => {
    expect(providerRateLimitResetCreditExpirationUrgency(undefined, nowMs)).toBe("normal");
    expect(providerRateLimitResetCreditExpirationUrgency(daysFromNow(-1), nowMs)).toBe("expired");
    expect(providerRateLimitResetCreditExpirationUrgency(daysFromNow(1), nowMs)).toBe("critical");
    expect(providerRateLimitResetCreditExpirationUrgency(daysFromNow(4), nowMs)).toBe("soon");
    expect(providerRateLimitResetCreditExpirationUrgency(daysFromNow(30), nowMs)).toBe("normal");
  });

  it("reports the highest urgency among usable credits only", () => {
    const credit = (status: "available" | "redeemed", expiresInDays: number) =>
      ({
        id: `reset-${status}-${expiresInDays}`,
        resetType: "codexRateLimits",
        status,
        grantedAt: daysFromNow(-30),
        expiresAt: daysFromNow(expiresInDays),
      }) as const;

    expect(providerRateLimitResetCreditsExpirationUrgency(undefined, nowMs)).toBeUndefined();
    expect(
      providerRateLimitResetCreditsExpirationUrgency([credit("available", 30)], nowMs),
    ).toBeUndefined();
    expect(
      providerRateLimitResetCreditsExpirationUrgency([credit("redeemed", 3)], nowMs),
    ).toBeUndefined();
    expect(
      providerRateLimitResetCreditsExpirationUrgency([credit("available", -1)], nowMs),
    ).toBeUndefined();
    expect(
      providerRateLimitResetCreditsExpirationUrgency(
        [credit("available", 30), credit("available", 3)],
        nowMs,
      ),
    ).toBe("soon");
    expect(
      providerRateLimitResetCreditsExpirationUrgency(
        [credit("available", 3), credit("available", 1)],
        nowMs,
      ),
    ).toBe("critical");
  });
});

describe("unlimited spend controls, spendControlReached, and Claude extraUsage", () => {
  const nowMs = Date.UTC(2026, 6, 14, 12, 0, 0);
  const inOneDaySec = Math.floor((nowMs + 24 * 60 * 60 * 1000) / 1000);

  it("formats unlimited spend controls without warnings and skips them in headline and compact meters", () => {
    const presentation = deriveProviderAccountUsagePresentation(
      {
        source: "codex-rate-limits",
        checkedAt: new Date(nowMs).toISOString(),
        primaryLimitId: "codex",
        limits: [
          {
            limitId: "codex",
            limitName: "Codex",
            planType: "enterprise",
            individualLimit: {
              limit: "unlimited",
              used: "$12.50",
              remainingPercent: 100,
              resetsAt: inOneDaySec,
              unlimited: true,
            },
            primary: {
              usedPercent: 34,
              remainingPercent: 66,
              resetsAt: inOneDaySec,
              windowDurationMins: 300,
            },
          },
        ],
      },
      nowMs,
    );

    expect(presentation?.spendControl).toEqual({
      label: "Monthly",
      detail: "$12.50 used - no cap - resets in 1d",
      usedPercent: 0,
      remainingPercent: 100,
      reachedLimit: false,
      warning: false,
      unlimited: true,
    });
    expect(presentation?.reachedLimit).toBe(false);
    // Unlimited cap must fall through to the 5h window in headline and compact stacks,
    // even when spendControlReached is true.
    expect(headlineUsageMeter(presentation!)?.label).toBe("5h");
    expect(compactUsageMeters(presentation!).map((line) => line.label)).toEqual(["5h"]);

    const unlimitedReached = deriveProviderAccountUsagePresentation(
      {
        source: "codex-rate-limits",
        checkedAt: new Date(nowMs).toISOString(),
        primaryLimitId: "codex",
        limits: [
          {
            limitId: "codex",
            limitName: "Codex",
            planType: "enterprise",
            spendControlReached: true,
            individualLimit: {
              limit: "unlimited",
              used: "$12.50",
              remainingPercent: 100,
              resetsAt: inOneDaySec,
              unlimited: true,
              reached: true,
            },
            primary: {
              usedPercent: 34,
              remainingPercent: 66,
              resetsAt: inOneDaySec,
              windowDurationMins: 300,
            },
          },
        ],
      },
      nowMs,
    );
    expect(unlimitedReached?.reachedLimit).toBe(true);
    expect(headlineUsageMeter(unlimitedReached!)?.label).toBe("5h");
    expect(compactUsageMeters(unlimitedReached!).map((line) => line.label)).toEqual(["5h"]);

    // Standalone spendControlReached: true without windows or individualLimit
    // still produces a visible Monthly limit-reached row instead of null.
    const standaloneBlocked = deriveProviderAccountUsagePresentation(
      {
        source: "codex-rate-limits",
        checkedAt: new Date(nowMs).toISOString(),
        primaryLimitId: "codex",
        limits: [{ limitId: "codex", spendControlReached: true }],
      },
      nowMs,
    );
    expect(standaloneBlocked?.reachedLimit).toBe(true);
    expect(standaloneBlocked?.spendControl).toEqual({
      label: "Monthly",
      detail: "limit reached",
      usedPercent: 100,
      remainingPercent: 0,
      reachedLimit: true,
      warning: true,
    });
  });

  it("surfaces spendControlReached and clears it when a newer explicit false arrives", () => {
    const blocked = deriveProviderAccountUsagePresentation(
      {
        source: "codex-rate-limits",
        checkedAt: new Date(nowMs).toISOString(),
        primaryLimitId: "codex",
        limits: [
          {
            limitId: "codex",
            limitName: "Codex",
            planType: "enterprise",
            spendControlReached: true,
            spendControlCheckedAt: new Date(nowMs - 60_000).toISOString(),
            individualLimit: {
              limit: "$100.00",
              used: "$98.00",
              remainingPercent: 2,
              resetsAt: inOneDaySec,
              checkedAt: new Date(nowMs - 120_000).toISOString(),
            },
            primary: {
              usedPercent: 20,
              remainingPercent: 80,
              resetsAt: inOneDaySec,
              windowDurationMins: 300,
            },
          },
        ],
      },
      nowMs,
    );
    expect(blocked?.reachedLimit).toBe(true);
    expect(blocked?.spendControl?.reachedLimit).toBe(true);
    expect(blocked?.spendControl?.usedPercent).toBe(100);
    expect(blocked?.windows[0]?.detail).toContain("blocked by monthly limit");

    const recovered = deriveProviderAccountUsagePresentation(
      {
        source: "codex-rate-limits",
        checkedAt: new Date(nowMs).toISOString(),
        primaryLimitId: "codex",
        limits: [
          {
            limitId: "codex",
            limitName: "Codex",
            planType: "enterprise",
            spendControlReached: false,
            spendControlCheckedAt: new Date(nowMs - 30_000).toISOString(),
            individualLimit: {
              limit: "$100.00",
              used: "$100.00",
              remainingPercent: 0,
              resetsAt: inOneDaySec,
              checkedAt: new Date(nowMs - 120_000).toISOString(),
            },
          },
        ],
      },
      nowMs,
    );
    expect(recovered?.reachedLimit).toBe(false);
    expect(recovered?.spendControl?.reachedLimit).toBe(false);
  });

  it("presents Claude extraUsage separately from spendControl without blocking plan windows", () => {
    const presentation = deriveProviderAccountUsagePresentation(
      {
        source: "claude-oauth-usage",
        checkedAt: new Date(nowMs).toISOString(),
        primaryLimitId: "claude",
        limits: [
          {
            limitId: "claude",
            primary: {
              usedPercent: 30,
              remainingPercent: 70,
              resetsAt: inOneDaySec,
              windowDurationMins: 300,
            },
            extraUsage: {
              limit: "$50.00",
              used: "$12.00",
              remainingPercent: 76,
              reached: true,
            },
          },
        ],
      },
      nowMs,
    );

    expect(presentation?.spendControl).toBeUndefined();
    expect(presentation?.extraUsage).toEqual({
      label: "Extra usage",
      detail: "$12.00 used of $50.00 - limit reached",
      usedPercent: 100,
      remainingPercent: 76,
      reachedLimit: true,
      warning: true,
    });
    expect(presentation?.reachedLimit).toBe(false);
    expect(presentation?.windows[0]?.detail).not.toContain("blocked");
    expect(headlineUsageMeter(presentation!)?.label).toBe("5h");
  });

  it("presents fx AI Gateway credits, Token Pass, custom-labeled budgets, and omits empty Codex credits", () => {
    const fxPresentation = deriveProviderAccountUsagePresentation(
      {
        source: "grok-billing",
        checkedAt: new Date(nowMs).toISOString(),
        primaryLimitId: "fx-gateway",
        limits: [
          {
            limitId: "fx-gateway",
            limitName: "AI Gateway · my-team",
            credits: {
              hasCredits: true,
              unlimited: false,
              balance: "$4.99",
              used: "$0.34",
              tokenPassBalance: "$25.00",
              tokenPassResetsAt: inOneDaySec,
              checkedAt: new Date(nowMs).toISOString(),
            },
            individualLimit: {
              label: "Weekly budget",
              limit: "$50.00",
              used: "$12.50",
              remainingPercent: 75,
              checkedAt: new Date(nowMs).toISOString(),
            },
          },
        ],
      },
      nowMs,
    );

    expect(fxPresentation?.label).toBe("AI Gateway · my-team");
    expect(fxPresentation?.balances).toEqual([
      {
        key: "credits",
        label: "Credits",
        shortLabel: "$4.99 left",
        detail: "$4.99 left · $0.34 used",
      },
      {
        key: "token-pass",
        label: "Token Pass",
        shortLabel: "$25.00 left",
        detail: "$25.00 left · resets in 1d",
      },
    ]);
    expect(fxPresentation?.spendControl?.label).toBe("Weekly budget");
    expect(isProviderUsageNearLimit(fxPresentation)).toBe(false);

    // Codex empty credits ({ hasCredits: false, unlimited: false }) stay omitted.
    const codexEmptyCredits = deriveProviderAccountUsagePresentation(
      {
        source: "codex-rate-limits",
        checkedAt: new Date(nowMs).toISOString(),
        primaryLimitId: "codex",
        limits: [
          {
            limitId: "codex",
            credits: { hasCredits: false, unlimited: false },
            primary: { usedPercent: 20, remainingPercent: 80, windowDurationMins: 300 },
          },
        ],
      },
      nowMs,
    );
    expect(codexEmptyCredits?.balances).toBeUndefined();

    // Muse zero-usage-yet notice uses a calm "No usage yet" compact label.
    const museNoUsage = deriveProviderAccountUsagePresentationForProvider(
      {
        driver: ProviderDriverKind.make("muse"),
        auth: {
          status: "authenticated",
          type: "metaAccount",
          label: "Muse Code Everyday Usage",
          capabilities: {
            usage: {
              status: "unavailable",
              detail: "No usage recorded yet in this window.",
            },
          },
        },
      },
      nowMs,
    );
    expect(museNoUsage).toEqual({
      label: "Muse Code usage",
      windows: [],
      reachedLimit: false,
      notice: {
        signIn: false,
        text: "No usage recorded yet in this window.",
        shortLabel: "No usage yet",
      },
    });
  });
});

describe("composerUsageRings", () => {
  const window = (
    key: string,
    label: string,
    usedPercent: number,
    extra: Partial<ProviderAccountUsageWindowPresentation> = {},
  ): ProviderAccountUsageWindowPresentation => ({
    key,
    label,
    detail: `${usedPercent}% used`,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    reachedLimit: usedPercent >= 100,
    warning: usedPercent >= 75,
    ...extra,
  });
  const scoped = (key: string, name: string, usedPercent: number) =>
    window(key, `${name} (weekly)`, usedPercent, {
      shortLabel: name,
      windowDurationMins: 10_080,
      scope: { name, period: "Weekly", resetDetail: "resets in 3d" },
    });
  const presentation = (
    windows: ReadonlyArray<ProviderAccountUsageWindowPresentation>,
    extra: Partial<ProviderAccountUsagePresentation> = {},
  ): ProviderAccountUsagePresentation => ({
    label: "Claude usage",
    reachedLimit: windows.some((entry) => entry.reachedLimit),
    windows,
    ...extra,
  });
  const fiveHour = window("primary", "5h", 62, { windowDurationMins: 300 });
  const weekly = window("secondary", "Weekly", 34, { windowDurationMins: 10_080 });

  it("draws no rings without percentage limits", () => {
    expect(composerUsageRings(null).rings).toEqual([]);
    expect(composerUsageRings(presentation([])).rings).toEqual([]);
    // A balance or an uncapped spend control has nothing to fill.
    expect(
      composerUsageRings(
        presentation([], {
          balances: [
            { key: "credits", label: "Credits", shortLabel: "$4.99 left", detail: "$4.99 left" },
          ],
          spendControl: {
            label: "Monthly",
            detail: "$12.50 used · no cap",
            usedPercent: 0,
            remainingPercent: 100,
            reachedLimit: false,
            warning: false,
            unlimited: true,
          },
        }),
      ).rings,
    ).toEqual([]);
  });

  it("puts the longest window outside, then shorter windows, then the model's own cap", () => {
    const { rings } = composerUsageRings(
      presentation([fiveHour, weekly, scoped("scoped-0", "Opus", 81)]),
      ["Claude Opus 5.5", "Opus 5.5", "claude-opus-5-5"],
    );
    expect(rings.map((ring) => ring.key)).toEqual(["secondary", "primary", "scoped-0"]);
    expect(rings.map((ring) => ring.warning)).toEqual([false, false, true]);
  });

  it("orders by window length rather than key, and the spend control outermost", () => {
    // Codex free plans report their week as the primary window.
    const { rings } = composerUsageRings(
      presentation(
        [
          window("primary", "Weekly", 20, { windowDurationMins: 10_080 }),
          window("secondary", "5h", 10, { windowDurationMins: 300 }),
        ],
        {
          spendControl: {
            label: "Monthly",
            detail: "$40 of $100 used",
            usedPercent: 40,
            remainingPercent: 60,
            reachedLimit: false,
            warning: false,
          },
        },
      ),
    );
    expect(rings.map((ring) => ring.key)).toEqual(["spend-control", "primary", "secondary"]);
  });

  it("counts a model's own cap only for that model", () => {
    const usage = presentation([
      weekly,
      scoped("scoped-0", "Fable", 91),
      scoped("scoped-1", "Sonnet", 20),
    ]);
    const forOpus = composerUsageRings(usage, ["Claude Opus 5.5", "Opus 5.5", "opus"]);
    expect(forOpus.rings.map((ring) => ring.key)).toEqual(["secondary"]);
    expect(forOpus.applicableWindows.map((entry) => entry.key)).toEqual(["secondary"]);
    expect(forOpus.otherModelWindows.map((entry) => entry.key)).toEqual(["scoped-0", "scoped-1"]);

    // An alias or short name matches as well as the display name.
    const forFable = composerUsageRings(usage, ["claude-fable-5-2", "fable"]);
    expect(forFable.rings.map((ring) => ring.key)).toEqual(["secondary", "scoped-0"]);
    expect(forFable.otherModelWindows.map((entry) => entry.key)).toEqual(["scoped-1"]);

    // With no model named, every window counts.
    expect(composerUsageRings(usage).rings.map((ring) => ring.key)).toEqual([
      "secondary",
      "scoped-0",
      "scoped-1",
    ]);
  });

  it("keeps reached and warning limits first when more than three apply", () => {
    const { rings } = composerUsageRings(
      presentation(
        [
          window("primary", "5h", 20, { windowDurationMins: 300 }),
          window("secondary", "Weekly", 30, { windowDurationMins: 10_080 }),
          scoped("scoped-0", "Opus", 100),
          window("daily", "Daily", 80, { windowDurationMins: 1_440 }),
        ],
        {
          spendControl: {
            label: "Monthly",
            detail: "$10 of $100 used",
            usedPercent: 10,
            remainingPercent: 90,
            reachedLimit: false,
            warning: false,
          },
        },
      ),
      ["Claude Opus 5.5"],
    );
    expect(COMPOSER_USAGE_RING_LIMIT).toBe(3);
    // Reached, then warning, then the outermost; drawn back in ring order.
    expect(rings.map((ring) => ring.key)).toEqual(["spend-control", "daily", "scoped-0"]);
  });

  it("fills a reached limit all the way", () => {
    const { rings } = composerUsageRings(
      presentation([window("primary", "5h", 40, { reachedLimit: true, warning: true })]),
    );
    expect(rings).toEqual([
      { key: "primary", label: "5h", usedPercent: 100, warning: true, reachedLimit: true },
    ]);
  });

  it("draws one full ring for an account that is out with nothing to draw", () => {
    const out = {
      key: "account-limit",
      label: "Limit reached",
      usedPercent: 100,
      warning: true,
      reachedLimit: true,
    };
    // Codex can report the account out with no windows.
    expect(composerUsageRings(presentation([], { reachedLimit: true })).rings).toEqual([out]);
    // An uncapped spend control reported reached.
    expect(
      composerUsageRings(
        presentation([], {
          reachedLimit: true,
          spendControl: {
            label: "Monthly",
            detail: "limit reached",
            usedPercent: 0,
            remainingPercent: 100,
            reachedLimit: true,
            warning: true,
            unlimited: true,
          },
        }),
      ).rings,
    ).toEqual([
      {
        key: "spend-control",
        label: "Monthly",
        usedPercent: 100,
        warning: true,
        reachedLimit: true,
      },
    ]);
    // Another model's cap being reached is not this model being out.
    expect(
      composerUsageRings(presentation([scoped("scoped-0", "Fable", 100)]), ["Claude Opus 5.5"])
        .rings,
    ).toEqual([]);
  });
});

describe("composerUsageRings with real readings", () => {
  it("keeps a Codex account reported out with no windows, and draws it as one full ring", () => {
    const presentation = deriveProviderAccountUsagePresentation(
      {
        source: "codex-rate-limits",
        checkedAt: "2026-04-10T00:00:00.000Z",
        primaryLimitId: "codex",
        limits: [
          { limitId: "codex", rateLimitReachedType: "workspace_member_usage_limit_reached" },
        ],
      },
      1_800_000_000_000,
    );
    expect(presentation?.reachedLimit).toBe(true);
    expect(presentation?.windows).toEqual([]);
    expect(
      composerUsageRings(presentation, ["GPT-6.3 Astra"]).rings.map((ring) => ring.key),
    ).toEqual(["account-limit"]);
  });

  it("counts a scoped window named for a period, like OpenCode Go's monthly meter, for every model", () => {
    const presentation = deriveProviderAccountUsagePresentation(
      {
        source: "codex-rate-limits",
        checkedAt: "2026-04-10T00:00:00.000Z",
        primaryLimitId: "go",
        limits: [
          {
            limitId: "go",
            primary: { usedPercent: 20, remainingPercent: 80, windowDurationMins: 300 },
            scoped: [
              {
                scopeLabel: "Monthly",
                usedPercent: 90,
                remainingPercent: 10,
                windowDurationMins: 43_200,
              },
            ],
          },
        ],
      },
      1_800_000_000_000,
    );
    const result = composerUsageRings(presentation, ["Claude Opus 4.5"]);
    expect(result.rings.map((ring) => ring.key)).toEqual(["scoped-0", "primary"]);
    expect(result.rings[0]?.warning).toBe(true);
    expect(result.otherModelWindows).toEqual([]);
  });
});

describe("usage ring pace marks", () => {
  const window = (
    key: string,
    usedPercent: number,
    elapsedPercent: number | undefined,
    windowDurationMins: number,
  ): ProviderAccountUsageWindowPresentation => ({
    key,
    label: key,
    detail: `${usedPercent}% used`,
    usedPercent,
    remainingPercent: 100 - usedPercent,
    reachedLimit: usedPercent >= 100,
    warning: usedPercent >= 75,
    windowDurationMins,
    ...(elapsedPercent !== undefined
      ? { elapsedPercent, paceDetail: `${elapsedPercent}% passed` }
      : {}),
  });

  it("carries each window's pace onto its ring, and none onto a spend control", () => {
    const { rings } = composerUsageRings({
      label: "Codex usage",
      reachedLimit: false,
      spendControl: {
        label: "Monthly",
        detail: "$40 of $100 used",
        usedPercent: 40,
        remainingPercent: 60,
        reachedLimit: false,
        warning: false,
      },
      windows: [window("primary", 30, 58, 300), window("secondary", 24, undefined, 10_080)],
    });
    expect(rings.map((ring) => [ring.key, ring.elapsedPercent])).toEqual([
      ["spend-control", undefined],
      ["secondary", undefined],
      ["primary", 58],
    ]);
    expect("elapsedPercent" in rings[0]!).toBe(false);
  });

  // The outer of three rings, and the inner one.
  const OUTER = { radius: 10.8, strokeWidth: 2.1 };
  const INNER = { radius: 4.3, strokeWidth: 2.1 };
  const mark = (
    usedPercent: number,
    elapsedPercent: number | undefined,
    ring = OUTER,
    reachedLimit = false,
  ) =>
    usageRingPaceMark(
      { usedPercent, reachedLimit, ...(elapsedPercent !== undefined ? { elapsedPercent } : {}) },
      ring.radius,
      ring.strokeWidth,
    );

  it("draws a tick on the track when usage is behind pace", () => {
    expect(mark(24, 47)).toEqual({ kind: "tick", angle: (2 * Math.PI * 47) / 100, cutWidth: 2.3 });
    // An empty ring has no fill end to collide with.
    expect(mark(0, 50)?.kind).toBe("tick");
  });

  it("cuts the fill, painting nothing, when usage is ahead of pace", () => {
    const ahead = mark(62, 30);
    expect(ahead?.kind).toBe("notch");
    expect(ahead?.cutWidth).toBeCloseTo(0.55 * 2.1);
  });

  it("hides the mark where it would run into the fill's end or the top of the ring", () => {
    // 3 points short of pace on the outer ring: inside the fill's rounded end.
    expect(mark(44, 47)).toBeNull();
    expect(mark(49, 47)).toBeNull();
    // The inner ring is short, so the same gap in points is smaller there.
    expect(mark(40, 47, INNER)).toBeNull();
    expect(mark(30, 47, INNER)?.kind).toBe("tick");
    // Next to the top, where the arc starts and the full ring closes.
    expect(mark(0, 2)).toBeNull();
    expect(mark(0, 98)).toBeNull();
  });

  it("draws no mark without a pace or once the limit is reached", () => {
    expect(mark(30, undefined)).toBeNull();
    expect(mark(100, 40, OUTER, true)).toBeNull();
    expect(mark(40, 20, OUTER, true)).toBeNull();
    expect(mark(99.6, 40)).toBeNull();
  });
});
