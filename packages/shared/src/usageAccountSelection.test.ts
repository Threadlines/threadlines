import {
  ProviderDriverKind,
  ProviderInstanceId,
  MessageId,
  type ModelSelection,
  type ServerProvider,
  type ServerProviderAccountUsage,
  type ServerProviderModel,
  type ServerProviderUsageWindow,
  type UsageSwitchAccount,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  blockedBySharedCap,
  hasConfiguredUsageCaps,
  hasWeeklyReading,
  isRetryPickCurrent,
  reportedWeeklyModelScopes,
  sameProviderAccount,
  selectUsageAccount,
  usageExhausted,
  usageStillSpent,
  wasOutWhenLastRead,
  weeklyPlanSummary,
} from "./usageAccountSelection.ts";

const NOW = "2026-07-09T00:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const HOUR = 60 * 60_000;
const WEEK_MINS = 7 * 24 * 60;

const id = (value: string) => ProviderInstanceId.make(value);
const window = (
  usedPercent: number,
  resetHours: number | undefined,
  windowDurationMins = WEEK_MINS,
  extra: Partial<ServerProviderUsageWindow> = {},
): ServerProviderUsageWindow => ({
  usedPercent,
  remainingPercent: 100 - usedPercent,
  windowDurationMins,
  ...(resetHours !== undefined ? { resetsAt: NOW_MS + resetHours * HOUR } : {}),
  ...extra,
});

const DEFAULT_MODEL: ServerProviderModel = {
  slug: "claude-fable-5",
  name: "Claude Fable 5",
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        id: "effort",
        label: "Effort",
        type: "select",
        options: [
          { id: "high", label: "High" },
          { id: "max", label: "Max" },
        ],
      },
      { id: "ultracode", label: "Ultracode", type: "boolean" },
      { id: "fastMode", label: "Fast Mode", type: "boolean" },
    ],
  },
};

function makeProvider(
  name: string,
  options: {
    readonly driver?: "claudeAgent" | "codex";
    readonly groupKey?: string | null;
    readonly email?: string;
    readonly accountId?: string;
    readonly weeklyUsed?: number;
    readonly weeklyResetHours?: number | undefined;
    readonly session?: ServerProviderUsageWindow;
    readonly scoped?: ServerProviderAccountUsage["limits"][number]["scoped"];
    readonly accountUsage?: ServerProviderAccountUsage | undefined;
    readonly auth?: Partial<ServerProvider["auth"]>;
    readonly models?: readonly ServerProviderModel[];
    readonly provider?: Partial<ServerProvider>;
  } = {},
): ServerProvider {
  const driver = options.driver ?? "claudeAgent";
  const weekly = window(
    options.weeklyUsed ?? 40,
    "weeklyResetHours" in options ? options.weeklyResetHours : 48,
  );
  const accountUsage: ServerProviderAccountUsage | undefined =
    "accountUsage" in options
      ? options.accountUsage
      : {
          source: driver === "codex" ? "codex-rate-limits" : "claude-oauth-usage",
          checkedAt: NOW,
          primaryLimitId: driver === "codex" ? "codex" : "claude",
          limits: [
            {
              limitId: driver === "codex" ? "codex" : "claude",
              ...(options.session ? { primary: options.session } : {}),
              secondary: weekly,
              ...(options.scoped ? { scoped: options.scoped } : {}),
            },
          ],
        };
  return {
    instanceId: id(name),
    driver: ProviderDriverKind.make(driver),
    continuation:
      options.groupKey === null ? undefined : { groupKey: options.groupKey ?? "shared" },
    installed: true,
    enabled: true,
    version: null,
    status: "ready",
    checkedAt: NOW,
    auth: {
      status: "authenticated",
      email: options.email ?? `${name}@example.invalid`,
      ...(options.accountId ? { accountId: options.accountId } : {}),
      ...options.auth,
    },
    ...(accountUsage !== undefined ? { accountUsage } : {}),
    models: options.models ?? [DEFAULT_MODEL],
    slashCommands: [],
    skills: [],
    ...options.provider,
  };
}

const SELECTION: ModelSelection = { instanceId: id("a"), model: DEFAULT_MODEL.slug };
const FABLE_52 = { ...DEFAULT_MODEL, slug: "claude-fable-5-2", name: "Claude Fable 5.2" };
const FABLE_WEEK = { ...window(0, undefined), scopeLabel: "Fable" };

describe("usageStillSpent", () => {
  const plan = (resetHours: number) => ({ secondary: window(40, resetHours) });
  const feature = { limitId: "feature", primary: window(10, -1, 300) };
  // Codex can leave out the plan's own name while it names the features.
  it.each([
    ["an unnamed plan beside a feature that reset", undefined, plan(48), feature, true],
    ["an unnamed plan that reset", undefined, plan(-1), feature, false],
    [
      "a plan beside a feature that refused too and reset",
      "codex",
      { limitId: "codex", ...plan(48) },
      { ...feature, rateLimitReachedType: "session" },
      true,
    ],
  ])("follows the account's refusal on %s", (_, primaryLimitId, planLimit, other, spent) => {
    const accountUsage: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: NOW,
      ordinaryUsageAllowed: false,
      ...(primaryLimitId ? { primaryLimitId } : {}),
      limits: [planLimit, other],
    };
    const provider = makeProvider("a", { driver: "codex", accountUsage });
    expect(usageStillSpent(provider, DEFAULT_MODEL, NOW_MS)).toBe(spent);
  });
});

describe("wasOutWhenLastRead", () => {
  const OPUS = { ...DEFAULT_MODEL, slug: "claude-opus-5-5", name: "Claude Opus 5.5" };
  const models = [FABLE_52, OPUS];
  const fableSpent = { scoped: [{ ...window(100, 88), scopeLabel: "Fable" }], models };
  const refused: ServerProviderAccountUsage = {
    source: "claude-oauth-usage",
    checkedAt: NOW,
    limits: [{ limitId: "claude", secondary: window(40, 48), rateLimitReachedType: "weekly" }],
  };
  const withExtraUsage = (remainingPercent: number): ServerProviderAccountUsage => ({
    source: "claude-oauth-usage",
    checkedAt: NOW,
    limits: [
      {
        limitId: "claude",
        secondary: window(40, 48),
        scoped: fableSpent.scoped,
        extraUsage: { limit: "$50", used: "$1", remainingPercent },
      },
    ],
  });

  it.each([
    ["the model's own week is spent", FABLE_52, fableSpent, true],
    ["another model's week is spent", OPUS, fableSpent, false],
    ["the plan's week is spent", OPUS, { weeklyUsed: 100, models }, true],
    ["both have room", FABLE_52, { scoped: [FABLE_WEEK], models }, false],
    ["the session is spent", OPUS, { session: window(100, 1, 300), models }, true],
    ["it was refused with room on every window", OPUS, { accountUsage: refused, models }, false],
    ["there is no reading", FABLE_52, { accountUsage: undefined, models }, false],
    ["extra usage has room", FABLE_52, { accountUsage: withExtraUsage(98), models }, false],
    ["extra usage is spent too", FABLE_52, { accountUsage: withExtraUsage(0), models }, true],
  ])("%s", (_, model, options, out) => {
    expect(wasOutWhenLastRead(makeProvider("a", options), model.slug)).toBe(out);
  });
});

describe("isRetryPickCurrent", () => {
  const message = MessageId.make("message-1");
  const failed = { lastError: "Credits required", lastErrorAt: NOW };
  const stopped = { lastError: null };
  const failurePick = { instanceId: id("b"), model: "gpt-5", lastErrorAt: NOW };
  const stopPick = { instanceId: id("b"), model: "gpt-5", stoppedMessageId: message };

  it.each([
    ["the same failure", failurePick, failed, message, true],
    ["a later failure", failurePick, { ...failed, lastErrorAt: "later" }, message, false],
    ["a cleared failure", failurePick, { lastError: null, lastErrorAt: NOW }, message, false],
    ["the stopped message", stopPick, stopped, message, true],
    ["the stopped message with an error", stopPick, failed, message, true],
    ["another stopped message", stopPick, stopped, MessageId.make("message-2"), false],
    ["no message to retry", stopPick, stopped, null, false],
  ])("%s", (_, pick, session, messageId, current) => {
    expect(isRetryPickCurrent(pick, session, messageId)).toBe(current);
  });
});

describe("selectUsageAccount", () => {
  // Each peer advertises the same model and has the earlier plan reset.
  it.each([
    { name: "only a general Claude week", scoped: [{ ...FABLE_WEEK, scopeLabel: "Claude" }] },
    { name: "another version", scoped: [{ ...FABLE_WEEK, scopeLabel: "Fable 5" }] },
    { name: "only a session", scoped: [{ ...FABLE_WEEK, windowDurationMins: 300 }] },
    {
      name: "a stale Fable week",
      scoped: [{ ...FABLE_WEEK, checkedAt: new Date(NOW_MS - HOUR).toISOString() }],
    },
    { name: "a spent Fable week", scoped: [{ ...window(100, 12), scopeLabel: "Fable" }] },
    { name: "no model week", scoped: [] },
  ])("keeps Fable 5.2 on the chosen login when a peer reports $name", ({ scoped }) => {
    const peer = makeProvider("b", { models: [FABLE_52], weeklyResetHours: 12, scoped });

    const selected = selectUsageAccount({
      nowMs: NOW_MS,
      accounts: [{ instanceId: id("a") }, { instanceId: id("b") }],
      providers: [makeProvider("a", { models: [FABLE_52] }), peer],
      selection: { ...SELECTION, model: FABLE_52.slug },
      runtimeMode: "full-access",
    });

    expect(selected).toEqual({ kind: "selected", instanceId: id("a") });
  });

  it.each([
    {
      name: "refuses a missing Fable week despite available extra usage",
      extraUsage: { used: "0", limit: "10", remainingPercent: 100 },
      scoped: [],
      expected: { kind: "unavailable", reason: "usage_stale" },
    },
    {
      name: "accepts a matching week despite depleted extra usage",
      extraUsage: { used: "10", limit: "10", remainingPercent: 0 },
      scoped: [{ ...window(40, 24), scopeLabel: "Fable 5.2" }],
      expected: { kind: "selected", instanceId: id("b") },
    },
  ])("rechecks the prepared Fable destination and $name", ({ extraUsage, scoped, expected }) => {
    const target = makeProvider("b", {
      models: [FABLE_52],
      accountUsage: {
        source: "claude-oauth-usage",
        checkedAt: NOW,
        primaryLimitId: "claude",
        limits: [{ limitId: "claude", secondary: window(20, 12), extraUsage, scoped }],
      },
    });

    const prepared = {
      nowMs: NOW_MS,
      accounts: [{ instanceId: id("a") }, { instanceId: id("b") }],
      providers: [makeProvider("a", { models: [FABLE_52] }), target],
      selection: { model: FABLE_52.slug, instanceId: id("b") },
      sourceInstanceId: id("a"),
      onlyCurrent: true,
      runtimeMode: "full-access",
    } as const;

    expect(selectUsageAccount(prepared)).toMatchObject(expected);
    expect(selectUsageAccount({ ...prepared, automaticDestination: false })).toMatchObject({
      kind: "selected",
      instanceId: id("b"),
    });
  });

  it("does not infer exhaustion from a peer's missing Fable week", () => {
    const exhausted = usageExhausted({
      nowMs: NOW_MS,
      accounts: [{ instanceId: id("a") }, { instanceId: id("b") }],
      providers: [makeProvider("a", { weeklyUsed: 100 }), makeProvider("b")],
      selection: SELECTION,
      runtimeMode: "full-access",
    });

    expect(exhausted).toBe(false);
  });

  it("reports missing Fable usage when the current Fable week is spent", () => {
    const current = makeProvider("a", { scoped: [{ ...window(100, 12), scopeLabel: "Fable" }] });

    const selected = selectUsageAccount({
      nowMs: NOW_MS,
      accounts: [{ instanceId: id("a") }, { instanceId: id("b") }],
      providers: [current, makeProvider("b")],
      selection: SELECTION,
      runtimeMode: "full-access",
    });

    expect(selected).toEqual({
      kind: "unavailable",
      reason: "usage_stale",
      hasStaleUsage: true,
      hasUnconfirmedFable: true,
    });
  });

  it("keeps a configured cap ahead of a peer's missing Fable week", () => {
    const selected = selectUsageAccount({
      nowMs: NOW_MS,
      accounts: [{ instanceId: id("a"), capPercent: 80 }, { instanceId: id("b") }],
      providers: [makeProvider("a", { weeklyUsed: 90 }), makeProvider("b")],
      selection: SELECTION,
      runtimeMode: "full-access",
    });

    expect(selected).toEqual({
      kind: "unavailable",
      reason: "cap_reached",
      capPercent: 80,
      liftsAtMs: NOW_MS + 43 * HOUR,
      hasStaleUsage: true,
    });
  });

  it("still switches Opus on plan usage alone", () => {
    const opus = { ...DEFAULT_MODEL, slug: "claude-opus-5", name: "Claude Opus 5" };

    const selected = selectUsageAccount({
      nowMs: NOW_MS,
      accounts: [{ instanceId: id("a") }, { instanceId: id("b") }],
      providers: [
        makeProvider("a", { models: [opus] }),
        makeProvider("b", { models: [opus], weeklyResetHours: 12 }),
      ],
      selection: { ...SELECTION, model: opus.slug },
      runtimeMode: "full-access",
    });

    expect(selected).toEqual({ kind: "selected", instanceId: id("b") });
  });

  it("allows an unlisted entry in a separate workspace with its own allowance", () => {
    const workspace = (name: string) => {
      const entry = makeProvider(name, { driver: "codex", email: "same@example.invalid" });
      return { ...entry, auth: { ...entry.auth, workspaces: [{ id: name, current: true }] } };
    };
    expect(
      blockedBySharedCap(SELECTION, {
        accounts: [{ instanceId: id("b"), capPercent: 40 }],
        providers: [workspace("a"), workspace("b")],
        nowMs: NOW_MS,
      }),
    ).toBeNull();
  });

  it.each([
    { scenario: "below the cap", used: 39, reset: 48, fable: 79, blocked: null },
    { scenario: "after release", used: 42, reset: 4, fable: 79, blocked: null },
    { scenario: "at the model cap", used: 39, reset: 48, fable: 80, blocked: "cap_reached" },
  ])(
    "checks a custom preset against the listed model's alias $scenario",
    ({ used, reset, fable, blocked }) => {
      const pick = makeProvider("a", {
        email: "b@example.invalid",
        models: [{ ...DEFAULT_MODEL, slug: "fable", isCustom: true }],
      });
      const listed = makeProvider("b", {
        models: [{ ...FABLE_52, aliases: ["fable"] }],
        weeklyUsed: used,
        weeklyResetHours: reset,
        scoped: [{ ...window(fable, 24), scopeLabel: "Fable" }],
      });
      expect(
        blockedBySharedCap(
          { instanceId: pick.instanceId, model: "fable" },
          {
            accounts: [{ instanceId: id("b"), capPercent: 40, modelCaps: { [FABLE_52.slug]: 80 } }],
            providers: [pick, listed],
            nowMs: NOW_MS,
          },
        ),
      ).toBe(blocked);
    },
  );

  it("does not guess which model's cap applies to an ambiguous preset", () => {
    const providers = [
      makeProvider("a", { email: "b@example.invalid" }),
      makeProvider("b", {
        models: [DEFAULT_MODEL, FABLE_52].map((model) => ({ ...model, aliases: ["fable"] })),
      }),
    ];
    expect(
      blockedBySharedCap(
        { ...SELECTION, model: "fable" },
        { accounts: [{ instanceId: id("b"), capPercent: 90 }], providers, nowMs: NOW_MS },
      ),
    ).toBe("cap_reached");
  });

  // Each row pairs an unlisted entry with the settings on the listed one.
  it.each([
    {
      scenario: "the same email in another history folder",
      pick: makeProvider("a", { email: " B@example.invalid ", groupKey: "other" }),
      listed: makeProvider("b", { weeklyUsed: 90 }),
      limits: { capPercent: 90 },
      expected: "cap_reached",
    },
    {
      scenario: "the same account ID with a model cap",
      pick: makeProvider("a", { accountId: "shared" }),
      listed: makeProvider("b", {
        accountId: "shared",
        scoped: [{ ...window(80, 24), scopeLabel: "Fable" }],
      }),
      limits: { modelCaps: { Fable: 80 } },
      expected: "cap_reached",
    },
    {
      scenario: "the same login but no fresh usage reading",
      pick: makeProvider("a", { email: "b@example.invalid" }),
      listed: makeProvider("b", { accountUsage: undefined }),
      limits: { capPercent: 90 },
      expected: "usage_stale",
    },
    {
      scenario: "the same email on a gateway whose last check failed",
      pick: makeProvider("a", {
        driver: "codex",
        email: "b@example.invalid",
        auth: { type: "chatgpt", modelProviderUnknown: true },
      }),
      listed: makeProvider("b", {
        driver: "codex",
        weeklyUsed: 90,
        auth: { type: "chatgpt" },
      }),
      limits: { capPercent: 90 },
      expected: null,
    },
    {
      scenario: "the same login below its account cap",
      pick: makeProvider("a", { email: "b@example.invalid" }),
      listed: makeProvider("b"),
      limits: { capPercent: 90 },
      expected: null,
    },
    {
      scenario: "a different login",
      pick: makeProvider("a"),
      listed: makeProvider("b"),
      limits: { capPercent: 90 },
      expected: null,
    },
    {
      scenario: "an unconfirmed login",
      pick: makeProvider("a", { email: "" }),
      listed: makeProvider("b"),
      limits: { capPercent: 90 },
      expected: null,
    },
    {
      scenario: "the same login without a reserve",
      pick: makeProvider("a", { email: "b@example.invalid" }),
      listed: makeProvider("b"),
      limits: { capPercent: 100 },
      expected: null,
    },
  ])("checks an unlisted entry with $scenario", ({ pick, listed, limits, expected }) => {
    const result = blockedBySharedCap(SELECTION, {
      accounts: [{ instanceId: listed.instanceId, ...limits }],
      providers: [pick, listed],
      nowMs: NOW_MS,
    });

    expect(result).toBe(expected);
  });

  it("leaves off-pool selections manual and picks the earliest weekly reset among compatible accounts", () => {
    const a = makeProvider("a", { weeklyUsed: 10, weeklyResetHours: 140 });
    const b = makeProvider("b", {
      weeklyUsed: 70,
      weeklyResetHours: 13,
      session: window(85, 4, 300),
      scoped: [FABLE_WEEK],
    });
    const c = makeProvider("c", { weeklyUsed: 5, weeklyResetHours: 6, scoped: [FABLE_WEEK] });

    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("b") }],
        providers: [a, b, c],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toEqual({ kind: "manual" });

    // Prefers 13h over 5d20h even with higher usage and ignores unlisted account c.
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a") }, { instanceId: id("b") }],
        providers: [a, b, c],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toEqual({ kind: "selected", instanceId: id("b") });

    // Breaks equal reset ties in favor of the current account, independent of provider order.
    const tied = makeProvider("b", { weeklyUsed: 5, weeklyResetHours: 140, scoped: [FABLE_WEEK] });
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("b") }, { instanceId: id("a") }],
        providers: [tied, a],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toEqual({ kind: "selected", instanceId: id("a") });
  });

  it("allows untouched 0% windows with no reset time without inventing an early release", () => {
    const active = makeProvider("a", {
      weeklyUsed: 20,
      weeklyResetHours: 40,
      session: window(0, undefined, 300),
    });
    const untouchedBackup = makeProvider("b", {
      weeklyUsed: 0,
      weeklyResetHours: undefined,
      session: window(0, undefined, 300),
      scoped: [{ ...window(0, undefined), scopeLabel: "Fable" }],
    });

    // Active clock (40h) wins over untouched backup (Infinity) so expiring quota burns first.
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a") }, { instanceId: id("b") }],
        providers: [active, untouchedBackup],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toEqual({ kind: "selected", instanceId: id("a") });

    // When active is excluded (hit a limit), the idle untouched backup is selected.
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a") }, { instanceId: id("b") }],
        providers: [active, untouchedBackup],
        selection: SELECTION,
        excluded: [id("a")],
        runtimeMode: "full-access",
      }),
    ).toEqual({ kind: "selected", instanceId: id("b") });

    // A non-zero window without resetsAt is still rejected for a capped account.
    const broken = makeProvider("a", { weeklyUsed: 15, weeklyResetHours: undefined });
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a"), capPercent: 90 }],
        providers: [broken],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toMatchObject({ kind: "unavailable", reason: "usage_stale" });
  });

  it("fails open to an uncapped current account on stale usage, but blocks capped or exhausted accounts", () => {
    const staleAt = new Date(NOW_MS - 20 * 60_000).toISOString();
    const staleA = makeProvider("a", {
      accountUsage: {
        source: "claude-oauth-usage",
        checkedAt: staleAt,
        primaryLimitId: "claude",
        limits: [{ limitId: "claude", secondary: window(30, 48) }],
      },
    });
    const exhaustedA = makeProvider("a", { weeklyUsed: 100, weeklyResetHours: 48 });

    // Uncapped current account stays sendable when its usage reading went stale.
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a") }],
        providers: [staleA],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toEqual({ kind: "selected", instanceId: id("a"), fallback: "usage_stale" });

    // Never fail open onto a different switch target or an excluded account.
    const other = makeProvider("other", { weeklyUsed: 10, weeklyResetHours: 72 });
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a") }, { instanceId: id("other") }],
        providers: [staleA, other],
        selection: SELECTION,
        sourceInstanceId: id("other"),
        excluded: [id("other")],
        runtimeMode: "full-access",
      }),
    ).toMatchObject({ kind: "unavailable", reason: "usage_stale" });

    // Capped account fails closed on stale readings; known-exhausted account fails closed even uncapped.
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a"), capPercent: 90 }],
        providers: [staleA],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toMatchObject({ kind: "unavailable", reason: "usage_stale" });
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a") }],
        providers: [exhaustedA],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toMatchObject({ kind: "unavailable" });
  });

  it("keeps sending on a chosen Google Cloud login, which reports no usage", () => {
    const cloud = makeProvider("a", {
      driver: "codex",
      accountUsage: undefined,
      auth: { type: "gcp" },
    });

    const selected = selectUsageAccount({
      nowMs: NOW_MS,
      accounts: [{ instanceId: id("a") }],
      providers: [cloud],
      selection: SELECTION,
      runtimeMode: "full-access",
    });

    expect(selected).toEqual({ kind: "selected", instanceId: id("a"), fallback: "usage_stale" });
  });

  it("keeps sending on a long-lived token when the full reading is another login's", () => {
    const token = makeProvider("a", {
      weeklyUsed: 100,
      auth: { type: "longLivedOAuthToken", usageEmail: "other@example.invalid" },
    });

    const selected = selectUsageAccount({
      nowMs: NOW_MS,
      accounts: [{ instanceId: id("a") }],
      providers: [token],
      selection: SELECTION,
      runtimeMode: "full-access",
    });

    expect(selected).toEqual({ kind: "selected", instanceId: id("a"), fallback: "usage_stale" });
  });

  it("tolerates minor clock skew and provider reset-hour rounding while rejecting invalid timestamps", () => {
    const slightlyAhead = makeProvider("a", {
      accountUsage: {
        source: "claude-oauth-usage",
        checkedAt: new Date(NOW_MS + 30_000).toISOString(),
        primaryLimitId: "claude",
        // 7d + 45m rounded reset (within 65m rounding slack)
        limits: [{ limitId: "claude", secondary: window(25, 168.75) }],
      },
    });
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a"), capPercent: 90 }],
        providers: [slightlyAhead],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toEqual({ kind: "selected", instanceId: id("a") });

    const absurdReset = makeProvider("a", { weeklyUsed: 25, weeklyResetHours: 200 });
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a"), capPercent: 90 }],
        providers: [absurdReset],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toMatchObject({ kind: "unavailable", reason: "usage_stale" });
  });

  it("enforces account and model reserve caps, independent early-lift hours, and version boundaries", () => {
    const a = makeProvider("a", {
      weeklyUsed: 90,
      weeklyResetHours: 10,
      scoped: [{ ...window(85, 6), scopeLabel: "Fable" }],
    });
    const b = makeProvider("b", {
      weeklyUsed: 20,
      weeklyResetHours: 120,
      scoped: [{ ...window(20, 120), scopeLabel: "Fable" }],
    });

    // Account cap 90% holds a at 10h (> 5h default release), so b is picked.
    const accounts: readonly UsageSwitchAccount[] = [
      { instanceId: id("a"), capPercent: 90, releaseHours: 5, modelCaps: { Fable: 80 } },
      { instanceId: id("b") },
    ];
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts,
        providers: [a, b],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toEqual({ kind: "selected", instanceId: id("b") });

    // With releaseHours: 12 both plan (10h) and Fable (6h) caps lift -> picks a (earliest reset).
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [
          { instanceId: id("a"), capPercent: 90, releaseHours: 12, modelCaps: { Fable: 80 } },
          { instanceId: id("b") },
        ],
        providers: [a, b],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toEqual({ kind: "selected", instanceId: id("a") });

    // releaseHours: 0 never lifts a cap before reset; short session resets never lift weekly caps.
    const sessionCapped = makeProvider("a", {
      weeklyUsed: 40,
      weeklyResetHours: 48,
      session: window(92, 1, 300),
    });
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a"), capPercent: 90, releaseHours: 0 }],
        providers: [sessionCapped],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toMatchObject({ kind: "unavailable", reason: "cap_reached", capPercent: 90 });

    // "Opus 5" must not match "claude-opus-5-5" and scopeExcludes must win over broad matches.
    const opus55: ServerProviderModel = {
      slug: "claude-opus-5-5",
      name: "Claude Opus 5.5",
      isCustom: false,
      capabilities: null,
    };
    const scopedProvider = makeProvider("a", {
      weeklyUsed: 20,
      weeklyResetHours: 24,
      models: [opus55],
      scoped: [
        { ...window(95, 24), scopeLabel: "Opus 5" },
        {
          ...window(95, 24),
          scopeLabel: "Claude",
          scopeModels: ["Opus"],
          scopeExcludes: ["Opus 5.5"],
        },
      ],
    });
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a"), capPercent: 90 }],
        providers: [scopedProvider],
        selection: { instanceId: id("a"), model: opus55.slug },
        runtimeMode: "full-access",
      }),
    ).toEqual({ kind: "selected", instanceId: id("a") });
  });

  it("rejects duplicate logins, unverified Codex gateways, unadvertised models, and Claude Fast Mode switches", () => {
    const a1 = makeProvider("a", { email: "same@example.invalid", weeklyResetHours: 40 });
    const a2 = makeProvider("b", { email: "SAME@example.invalid", weeklyResetHours: 10 });
    expect(sameProviderAccount(a1, a2)).toBe(true);
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a") }, { instanceId: id("b") }],
        providers: [a1, a2],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toEqual({ kind: "unavailable", reason: "duplicate_login" });

    // Codex with unknown model provider cannot be routed automatically, even when a verified peer exists.
    const codexUnknown = makeProvider("a", {
      driver: "codex",
      auth: { type: "chatgpt", modelProviderUnknown: true },
    });
    const codexVerified = makeProvider("b", {
      driver: "codex",
      weeklyResetHours: 10,
      auth: { type: "chatgpt" },
    });
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a") }, { instanceId: id("b") }],
        providers: [codexUnknown, codexVerified],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toMatchObject({ kind: "unavailable" });

    // Stale capped peer still signals hasStaleUsage even when current hits a reserve cap.
    const cappedCurrent = makeProvider("a", { weeklyUsed: 95, weeklyResetHours: 48 });
    const stalePeer = makeProvider("b", {
      accountUsage: {
        source: "claude-oauth-usage",
        checkedAt: new Date(NOW_MS - 20 * 60_000).toISOString(),
        primaryLimitId: "claude",
        limits: [{ limitId: "claude", secondary: window(20, 24), scoped: [FABLE_WEEK] }],
      },
    });
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [
          { instanceId: id("a"), capPercent: 90 },
          { instanceId: id("b"), capPercent: 90 },
        ],
        providers: [cappedCurrent, stalePeer],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toMatchObject({ kind: "unavailable", reason: "cap_reached", hasStaleUsage: true });

    // Claude long-lived token requires proven matchesChatAccount; pendingPlanRead blocks capped routing.
    const unverifiedLongLived = makeProvider("a", {
      auth: { type: "longLivedOAuthToken" },
    });
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a"), capPercent: 90 }],
        providers: [unverifiedLongLived],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toMatchObject({ kind: "unavailable", reason: "usage_stale" });

    // Claude Fast Mode cannot silently switch accounts, and options must be supported by target.
    const a = makeProvider("a", { weeklyResetHours: 140 });
    const b = makeProvider("b", { weeklyResetHours: 12, scoped: [FABLE_WEEK] });
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a") }, { instanceId: id("b") }],
        providers: [a, b],
        selection: {
          ...SELECTION,
          options: [{ id: "fastMode", value: true }],
        },
        runtimeMode: "full-access",
      }),
    ).toEqual({ kind: "selected", instanceId: id("a") });

    // Preserves effort=max + ultracode=true when switching to a compatible account.
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a") }, { instanceId: id("b") }],
        providers: [a, b],
        selection: {
          ...SELECTION,
          options: [
            { id: "effort", value: "max" },
            { id: "ultracode", value: true },
          ],
        },
        runtimeMode: "full-access",
      }),
    ).toEqual({ kind: "selected", instanceId: id("b") });

    // Never switches to a fallback-only catalog or custom model.
    const fallbackTarget = makeProvider("b", {
      weeklyResetHours: 12,
      scoped: [FABLE_WEEK],
      provider: { modelCatalogSource: "fallback" },
    });
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a") }, { instanceId: id("b") }],
        providers: [a, fallbackTarget],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toEqual({ kind: "selected", instanceId: id("a") });
  });

  it("requires a clear Codex workspace and designated plan limit, and exposes Settings summary helpers", () => {
    const ambiguousWorkspace = makeProvider("a", {
      driver: "codex",
      auth: {
        type: "chatgpt",
        workspaces: [
          { id: "ws-1", current: false },
          { id: "ws-2", current: false },
        ],
      },
    });
    expect(
      selectUsageAccount({
        nowMs: NOW_MS,
        accounts: [{ instanceId: id("a"), capPercent: 90 }],
        providers: [ambiguousWorkspace],
        selection: SELECTION,
        runtimeMode: "full-access",
      }),
    ).toMatchObject({ kind: "unavailable", reason: "usage_stale" });

    const pendingPlan = makeProvider("a", {
      accountUsage: {
        source: "claude-oauth-usage",
        checkedAt: NOW,
        pendingPlanRead: true,
        primaryLimitId: "claude",
        limits: [{ limitId: "claude", secondary: window(10, 24) }],
      },
    });
    expect(hasWeeklyReading(pendingPlan)).toBe(false);
    expect(weeklyPlanSummary(pendingPlan, NOW_MS)).toBeNull();

    const rich = makeProvider("a", {
      weeklyUsed: 42,
      weeklyResetHours: 36,
      scoped: [
        { ...window(30, 36), scopeLabel: "Claude" },
        { ...window(65, 24), scopeLabel: "Fable" },
        { ...window(12, 24), scopeLabel: "Sonnet" },
        { ...window(10, 4, 300), scopeLabel: "ShortOnly" },
      ],
    });
    expect(hasWeeklyReading(rich)).toBe(true);
    expect(reportedWeeklyModelScopes(rich)).toEqual(["Fable", "Sonnet"]);
    expect(weeklyPlanSummary(rich, NOW_MS)).toEqual({
      usedPercent: 42,
      resetsAtMs: NOW_MS + 36 * HOUR,
    });
    expect(hasConfiguredUsageCaps({ instanceId: id("a") })).toBe(false);
    expect(hasConfiguredUsageCaps({ instanceId: id("a"), capPercent: 100 })).toBe(false);
    expect(hasConfiguredUsageCaps({ instanceId: id("a"), capPercent: 90 })).toBe(true);
    expect(hasConfiguredUsageCaps({ instanceId: id("a"), modelCaps: { Fable: 80 } })).toBe(true);
  });
});
