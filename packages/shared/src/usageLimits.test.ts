import type { ServerProviderAccountUsage } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isAccountUsageNearLimit,
  isModelUsageNearLimit,
  listProviderUsageWindows,
  readAccountUsageBlock,
  readsAnotherLogin,
  sameUsageWorkspace,
  usageLimitForModel,
  usageLimitFromAccountUsage,
  usageScopeHoldsModel,
} from "./usageLimits.ts";

const NOW_MS = Date.parse("2026-11-06T12:00:00.000Z");
const reading = (
  window: { readonly usedPercent: number; readonly resetsAt?: number },
  ordinaryUsageAllowed?: boolean,
): ServerProviderAccountUsage => ({
  source: "codex-rate-limits",
  checkedAt: "2026-11-06T11:59:00.000Z",
  ...(ordinaryUsageAllowed !== undefined ? { ordinaryUsageAllowed } : {}),
  limits: [
    {
      primary: {
        usedPercent: window.usedPercent,
        remainingPercent: 100 - window.usedPercent,
        ...(window.resetsAt !== undefined ? { resetsAt: window.resetsAt } : {}),
      },
    },
  ],
});
const inAnHour = Math.floor(NOW_MS / 1000) + 3600;

describe("readsAnotherLogin", () => {
  // Each row: the login the provider chats as, and the one its usage figures name.
  it.each([
    { figures: "name another login", usageEmail: "you@example.invalid", expected: true },
    { figures: "name its own login", usageEmail: " Me@example.invalid", expected: false },
    { figures: "name none", usageEmail: undefined, expected: false },
  ])("is $expected when the figures $figures", ({ usageEmail, expected }) => {
    const reads = readsAnotherLogin({
      auth: {
        status: "authenticated",
        email: "me@example.invalid",
        ...(usageEmail === undefined ? {} : { usageEmail }),
      },
    });

    expect(reads).toBe(expected);
  });
});

describe("isAccountUsageNearLimit", () => {
  it("is near from the given percent of a window, until that window resets", () => {
    expect(
      isAccountUsageNearLimit(reading({ usedPercent: 89, resetsAt: inAnHour }), NOW_MS, 90),
    ).toBe(false);
    expect(
      isAccountUsageNearLimit(reading({ usedPercent: 90, resetsAt: inAnHour }), NOW_MS, 90),
    ).toBe(true);
    // The reading is older than the reset it names.
    expect(
      isAccountUsageNearLimit(reading({ usedPercent: 95, resetsAt: inAnHour - 7200 }), NOW_MS, 90),
    ).toBe(false);
  });

  it("takes the backend's word that usage isn't allowed, and goes ahead with no reading", () => {
    expect(isAccountUsageNearLimit(reading({ usedPercent: 10 }, false), NOW_MS, 90)).toBe(true);
    expect(isAccountUsageNearLimit(undefined, NOW_MS, 90)).toBe(false);
  });
});

describe("Antigravity's family limits", () => {
  const gemini = { name: "Gemini", models: ["Gemini"], excludes: ["Argon"] };
  const shared = { name: "Claude & GPT", models: ["Claude", "GPT"] };

  it("hold the models of their family and leave out those with a pool of their own", () => {
    expect(usageScopeHoldsModel(gemini, "Gemini 3.1 Pro")).toBe(true);
    expect(usageScopeHoldsModel(gemini, "Gemini 4 Argon")).toBe(false);
    expect(
      usageScopeHoldsModel({ name: "Gemini 4 Argon", models: ["Argon"] }, "Gemini 4 Argon"),
    ).toBe(true);
    expect(usageScopeHoldsModel(shared, "Claude Sonnet 5.5")).toBe(true);
    expect(usageScopeHoldsModel(shared, "GPT-OSS 120B")).toBe(true);
    expect(usageScopeHoldsModel(shared, "Gemini 3.1 Pro")).toBe(false);
    // A model's own limit (Claude's) still matches its name as whole words.
    expect(usageScopeHoldsModel({ name: "Opus 5" }, "Claude Opus 5.5")).toBe(false);
    expect(usageScopeHoldsModel({ name: "Fable" }, "Claude Fable 5.2")).toBe(true);
  });

  it("stop a model only on its own family's spent window", () => {
    const resetsAt = NOW_MS + 3_600_000;
    const usage: ServerProviderAccountUsage = {
      source: "grok-billing",
      checkedAt: "2026-11-06T11:59:00.000Z",
      limits: [
        {
          limitId: "antigravity",
          scoped: [
            {
              scopeLabel: "Gemini",
              scopeModels: ["Gemini"],
              usedPercent: 40,
              remainingPercent: 60,
            },
            {
              scopeLabel: "Claude & GPT",
              scopeModels: ["Claude", "GPT"],
              usedPercent: 100,
              remainingPercent: 0,
              resetsAt,
              windowDurationMins: 300,
            },
          ],
        },
      ],
    };
    expect(usageLimitForModel(usage, "Claude Opus 5.5", NOW_MS)).toEqual({
      window: "session",
      resetsAt: new Date(resetsAt).toISOString(),
    });
    expect(usageLimitForModel(usage, "Gemini 3.1 Pro", NOW_MS)).toBeUndefined();
    // Past its reset, the reading is older than the window.
    expect(usageLimitForModel(usage, "Claude Opus 5.5", resetsAt + 1)).toBeUndefined();
  });

  it("checks near-limit per model pool without blocking unrelated families", () => {
    const resetsAt = NOW_MS + 3_600_000;
    const usage: ServerProviderAccountUsage = {
      source: "grok-billing",
      checkedAt: "2026-11-06T11:59:00.000Z",
      limits: [
        {
          limitId: "antigravity",
          scoped: [
            {
              scopeLabel: "Gemini",
              scopeModels: ["Gemini"],
              scopeExcludes: ["Hydrogen"],
              usedPercent: 30,
              remainingPercent: 70,
              resetsAt,
            },
            {
              scopeLabel: "Gemini Hydrogen",
              scopeModels: ["Hydrogen"],
              usedPercent: 90,
              remainingPercent: 10,
              resetsAt,
            },
            {
              scopeLabel: "Claude & GPT",
              scopeModels: ["Claude", "GPT"],
              usedPercent: 96,
              remainingPercent: 4,
              resetsAt,
            },
          ],
        },
      ],
    };
    expect(isModelUsageNearLimit(usage, "Gemini 4 Hydrogen", NOW_MS, 90)).toBe(true);
    expect(isModelUsageNearLimit(usage, "Gemini 3.8 Flash", NOW_MS, 90)).toBe(false);
    expect(isModelUsageNearLimit(usage, "Claude Opus 5.5", NOW_MS, 90)).toBe(true);
    // Past reset, the stale reading no longer blocks.
    expect(isModelUsageNearLimit(usage, "Gemini 4 Hydrogen", resetsAt + 1, 90)).toBe(false);
  });
});

describe("spend controls and Claude extra usage", () => {
  const resetsAtSec = Math.floor(NOW_MS / 1000) + 86_400;
  const resetsAtMs = resetsAtSec * 1000;

  it("blocks on finite spend controls and exposes them to Continue-at-reset with their own timestamp", () => {
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-11-06T12:00:00.000Z",
      limits: [
        {
          limitId: "codex",
          spendControlReached: true,
          spendControlCheckedAt: "2026-11-06T11:30:00.000Z",
          individualLimit: {
            limit: "$100.00",
            used: "$100.00",
            remainingPercent: 0,
            resetsAt: resetsAtSec,
            reached: true,
            checkedAt: "2026-11-06T11:30:00.000Z",
          },
          primary: {
            usedPercent: 10,
            remainingPercent: 90,
            resetsAt: inAnHour,
            windowDurationMins: 300,
            checkedAt: "2026-11-06T12:00:00.000Z",
          },
        },
      ],
    };

    expect(readAccountUsageBlock(usage, NOW_MS)).toEqual({
      state: "blocked",
      resetsAtMs,
      window: undefined,
    });
    expect(usageLimitFromAccountUsage(usage, NOW_MS)).toEqual({
      resetsAt: new Date(resetsAtMs).toISOString(),
    });
    const windows = listProviderUsageWindows(
      { auth: { status: "authenticated" }, accountUsage: usage },
      NOW_MS,
    );
    expect(windows?.find((entry) => entry.key === "codex:individualLimit")).toEqual({
      key: "codex:individualLimit",
      spent: true,
      resetsAtMs,
      readAtMs: Date.parse("2026-11-06T11:30:00.000Z"),
    });
    // Past the monthly reset, the stale reading no longer blocks.
    expect(readAccountUsageBlock(usage, resetsAtMs + 1)).toEqual({ state: "open" });
  });

  it("recovers when a newer explicit spendControlReached: false arrives without a new individualLimit", () => {
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-11-06T12:00:00.000Z",
      limits: [
        {
          limitId: "codex",
          spendControlReached: false,
          spendControlCheckedAt: "2026-11-06T11:55:00.000Z",
          individualLimit: {
            limit: "$100.00",
            used: "$100.00",
            remainingPercent: 0,
            resetsAt: resetsAtSec,
            checkedAt: "2026-11-06T11:30:00.000Z",
          },
        },
      ],
    };

    expect(readAccountUsageBlock(usage, NOW_MS)).toEqual({ state: "open" });
    const windows = listProviderUsageWindows(
      { auth: { status: "authenticated" }, accountUsage: usage },
      NOW_MS,
    );
    expect(windows?.find((entry) => entry.key === "codex:individualLimit")).toEqual({
      key: "codex:individualLimit",
      spent: false,
      resetsAtMs,
      readAtMs: Date.parse("2026-11-06T11:55:00.000Z"),
    });
  });

  it("blocks on spendControlReached: true even without an individualLimit snapshot", () => {
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-11-06T12:00:00.000Z",
      limits: [{ limitId: "codex", spendControlReached: true }],
    };

    expect(readAccountUsageBlock(usage, NOW_MS)).toEqual({
      state: "blocked",
      resetsAtMs: null,
      window: undefined,
    });
  });

  it("does not let an expired individualLimit reset mask a fresher spendControlReached: true", () => {
    const pastResetSec = Math.floor((NOW_MS - 60_000) / 1000);
    const usage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-11-06T12:00:00.000Z",
      limits: [
        {
          limitId: "codex",
          spendControlReached: true,
          spendControlCheckedAt: "2026-11-06T12:00:00.000Z",
          individualLimit: {
            limit: "$100.00",
            used: "$100.00",
            remainingPercent: 0,
            resetsAt: pastResetSec,
            reached: true,
            checkedAt: "2026-11-06T11:50:00.000Z",
          },
        },
      ],
    };

    expect(readAccountUsageBlock(usage, NOW_MS)).toEqual({
      state: "blocked",
      resetsAtMs: null,
      window: undefined,
    });
    const windows = listProviderUsageWindows(
      { auth: { status: "authenticated" }, accountUsage: usage },
      NOW_MS,
    );
    expect(windows?.find((entry) => entry.key === "codex:individualLimit")).toEqual({
      key: "codex:individualLimit",
      spent: true,
      resetsAtMs: undefined,
      readAtMs: Date.parse("2026-11-06T12:00:00.000Z"),
    });
  });

  it("never blocks on unlimited spend controls or Claude extraUsage", () => {
    const usage: ServerProviderAccountUsage = {
      source: "claude-oauth-usage",
      checkedAt: "2026-11-06T12:00:00.000Z",
      limits: [
        {
          limitId: "claude",
          primary: {
            usedPercent: 20,
            remainingPercent: 80,
            resetsAt: inAnHour,
            windowDurationMins: 300,
          },
          individualLimit: {
            limit: "unlimited",
            used: "$12.00",
            remainingPercent: 0,
            unlimited: true,
          },
          extraUsage: {
            limit: "$50.00",
            used: "$50.00",
            remainingPercent: 0,
            reached: true,
          },
        },
      ],
    };

    expect(readAccountUsageBlock(usage, NOW_MS)).toEqual({ state: "open" });
    expect(isAccountUsageNearLimit(usage, NOW_MS, 90)).toBe(false);
    const windows = listProviderUsageWindows(
      { auth: { status: "authenticated" }, accountUsage: usage },
      NOW_MS,
    );
    expect(windows?.some((entry) => entry.key.includes("individualLimit"))).toBe(false);
  });

  it("treats matching ambiguous workspace lists as the same display workspace", () => {
    const ambiguous = {
      status: "authenticated" as const,
      workspaces: [
        { id: "ws-1", current: false },
        { id: "ws-2", current: false },
      ],
    };
    const selected = {
      status: "authenticated" as const,
      workspaces: [{ id: "ws-1", current: true }],
    };
    expect(sameUsageWorkspace(ambiguous, ambiguous)).toBe(true);
    expect(sameUsageWorkspace(ambiguous, selected)).toBe(false);
  });
});
