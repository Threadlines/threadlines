import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderAccountUsage,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildUsageLimitAccounts,
  forecastUsageRunOut,
  rankUsageLimitAccounts,
} from "./usageLimits.logic";

const NOW = Date.parse("2026-12-26T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const WEEK_MINS = 7 * 24 * 60;
const seconds = (ms: number) => Math.round(ms / 1000);

function makeProvider(
  driver: string,
  accountUsage: Partial<ServerProviderAccountUsage> | undefined,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  const checkedAt = new Date(NOW).toISOString();
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    displayName: driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    ...(accountUsage
      ? { accountUsage: { source: "codex-rate-limits", checkedAt, limits: [], ...accountUsage } }
      : {}),
    ...overrides,
  };
}

const weekly = (usedPercent: number, resetsInHours: number) => ({
  usedPercent,
  remainingPercent: 100 - usedPercent,
  resetsAt: seconds(NOW + resetsInHours * HOUR),
  windowDurationMins: WEEK_MINS,
});

describe("forecastUsageRunOut", () => {
  const window = {
    elapsedPercent: 50,
    reachedLimit: false,
    usedPercent: 80,
    windowDurationMins: WEEK_MINS,
  };

  it("says when a weekly limit runs out at the pace so far", () => {
    // 80% took 84 hours, so the other 20% takes 21.
    expect(forecastUsageRunOut(window)).toBe("out in about 21 hours");
    expect(forecastUsageRunOut({ ...window, usedPercent: 60 })).toBe("out in about 2 days");
    expect(forecastUsageRunOut({ ...window, elapsedPercent: 10, usedPercent: 99 })).toBe(
      "out in less than an hour",
    );
  });

  it.each([
    ["it lasts until the reset", { usedPercent: 52 }],
    ["the window has barely started", { elapsedPercent: 5, usedPercent: 30 }],
    ["the window is a short one, used in bursts", { windowDurationMins: 300 }],
    ["it has already run out", { usedPercent: 100, reachedLimit: true }],
  ])("says nothing when %s", (_why, change) => {
    expect(forecastUsageRunOut({ ...window, ...change })).toBeNull();
  });
});

describe("buildUsageLimitAccounts", () => {
  it("offers a Codex reset from the account that holds it, and Claude's on claude.ai", () => {
    const resetCredits = {
      availableCount: 1,
      credits: [
        {
          id: "reset-1",
          resetType: "codexRateLimits" as const,
          status: "available" as const,
          expiresAt: seconds(NOW + 30 * HOUR),
        },
      ],
    };
    const [codex, claude] = buildUsageLimitAccounts(
      [
        makeProvider(
          "codex",
          {
            rateLimitResetCredits: resetCredits,
            limits: [{ limitId: "codex", secondary: weekly(20, 84) }],
          },
          { auth: { status: "authenticated", accountId: "account-1" } },
        ),
        makeProvider("claudeAgent", {
          source: "claude-oauth-usage",
          limits: [{ limitId: "claude", secondary: weekly(20, 84) }],
        }),
      ],
      NOW,
    );

    expect(codex).toMatchObject({
      accountId: "account-1",
      resets: {
        kind: "credits",
        availableCount: 1,
        detail: "expires in 1d 6h",
        urgency: "critical",
        credits: resetCredits,
      },
    });
    expect(claude?.resets).toMatchObject({
      kind: "link",
      link: { url: "https://claude.ai/settings/usage" },
    });
  });

  it("leaves out agents with no plan to meter, and turned-off ones", () => {
    const limits = [{ limitId: "codex", secondary: weekly(20, 84) }];
    expect(
      buildUsageLimitAccounts(
        [
          makeProvider("codex", {}),
          makeProvider("opencode", undefined),
          makeProvider("claudeAgent", { limits }, { enabled: false }),
        ],
        NOW,
      ),
    ).toEqual([]);
  });

  it("keeps a Codex account that is out without saying which limit it reached", () => {
    const [codex] = buildUsageLimitAccounts(
      [
        makeProvider("codex", {
          limits: [
            { limitId: "codex", rateLimitReachedType: "workspace_member_usage_limit_reached" },
          ],
        }),
      ],
      NOW,
    );
    expect(codex?.headline).toMatchObject({ detail: "limit reached", reachedLimit: true });
  });

  it("shows the limit closest to running out, for the account closest to stopping first", () => {
    const accounts = buildUsageLimitAccounts(
      [
        makeProvider("antigravity", { limits: [{ limitId: "a", secondary: weekly(10, 84) }] }),
        makeProvider("codex", {
          limits: [
            {
              limitId: "codex",
              primary: {
                usedPercent: 12,
                remainingPercent: 88,
                resetsAt: seconds(NOW + HOUR),
                windowDurationMins: 300,
              },
              secondary: weekly(80, 84),
            },
          ],
        }),
      ],
      NOW,
    );
    expect(
      rankUsageLimitAccounts(accounts).map(({ headline, label }) => [
        label,
        headline?.label,
        headline?.usedPercent,
        headline?.detail,
        headline?.forecast,
      ]),
    ).toEqual([
      ["codex", "Weekly", 80, "resets in 3d 12h", "out in about 21 hours"],
      ["antigravity", "Weekly", 10, "resets in 3d 12h", null],
    ]);
  });
});
