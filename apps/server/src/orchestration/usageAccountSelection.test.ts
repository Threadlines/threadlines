import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ModelSelection,
  type ServerProvider,
  type ServerProviderAccountUsage,
  type ServerProviderModel,
  type ServerProviderUsageLimit,
  type ServerProviderUsageWindow,
  type UsageSwitchAccount,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { getClaudeModelCapabilities } from "../provider/Layers/ClaudeProvider.ts";
import {
  applyClaudeRateLimitInfoToAccountUsage,
  claudeUsageCheckFromGetUsage,
  normalizeClaudeAccountUsage,
} from "../provider/Layers/ClaudeUsage.ts";
import { mergeCodexAccountUsageRateLimits } from "../provider/Layers/CodexProvider.ts";
import { hasWeeklyReading, selectUsageAccount } from "@threadlines/shared/usageAccountSelection";

const nowMs = Date.parse("2026-01-04T00:00:00Z");
const hour = 3_600_000;
const stamp = (offset = 0) => new Date(nowMs + offset).toISOString();
const first = ProviderInstanceId.make("first");
const second = ProviderInstanceId.make("second");
const third = ProviderInstanceId.make("third");
const fable: ServerProviderModel = {
  name: "Claude Fable 5.2",
  slug: "claude-fable-5-2",
  isCustom: false,
  capabilities: null,
};
const opus = { ...fable, name: "Claude Opus 5.5", slug: "claude-opus-5-5" };
const selection: ModelSelection = { instanceId: first, model: fable.slug };
const reserved = { instanceId: first, capPercent: 90, modelCaps: { Fable: 90 } };

function weekly(hours: number, used = 25): ServerProviderUsageWindow {
  return {
    windowDurationMins: 7 * 24 * 60,
    resetsAt: nowMs + hours * hour,
    usedPercent: used,
    remainingPercent: 100 - used,
  };
}

const session = (hours: number, used = 25) => ({
  ...weekly(hours, used),
  windowDurationMins: 300,
});
const scoped = (hours: number, used = 25, scopeLabel = "Fable") => ({
  ...weekly(hours, used),
  scopeLabel,
});

function usage(...limits: ServerProviderUsageLimit[]): ServerProviderAccountUsage {
  return {
    source: "claude-oauth-usage",
    checkedAt: stamp(),
    primaryLimitId: "claude",
    limits: limits.map((limit) => ({ limitId: "claude", ...limit })),
  };
}

function provider(
  instanceId = first,
  limit: ServerProviderUsageLimit = { secondary: weekly(13) },
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
    continuation: { groupKey: "shared" },
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: instanceId + "@example.invalid" },
    checkedAt: stamp(),
    accountUsage: usage(limit),
    models: [fable, opus],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

type Input = Parameters<typeof selectUsageAccount>[0];
function choose(providers: readonly ServerProvider[], overrides: Partial<Input> = {}) {
  return selectUsageAccount({
    accounts: [{ instanceId: first }, { instanceId: second }],
    selection,
    providers,
    nowMs,
    runtimeMode: "approval-required",
    ...overrides,
  });
}

const unavailable = { kind: "unavailable" };
const selected = (instanceId = first) => ({ kind: "selected", instanceId });

describe("selectUsageAccount", () => {
  it("uses the same plan window for the settings hint and a named manual offer", () => {
    const capped = provider(first, { secondary: weekly(13, 90) });
    const accounts = [{ instanceId: first, capPercent: 90 }, { instanceId: second }];
    expect(hasWeeklyReading(capped)).toBe(true);
    expect(hasWeeklyReading(provider(first, { scoped: [scoped(3)] }))).toBe(false);
    expect(
      hasWeeklyReading(provider(first, { secondary: { ...weekly(3), windowDurationMins: 43200 } })),
    ).toBe(false);
    expect(choose([capped, provider(second)], { accounts })).toEqual(selected(second));
    expect(choose([capped, provider(second)], { accounts, onlyCurrent: true })).toEqual(
      unavailable,
    );
    const released = provider(first, { secondary: weekly(5, 90) });
    expect(choose([released, provider(second)], { accounts, onlyCurrent: true })).toEqual(
      selected(first),
    );
  });

  it("leaves off-pool selections manual and never adds an unlisted fallback", () => {
    expect(choose([], { accounts: [] })).toEqual({ kind: "manual" });
    expect(choose([provider(second)], { accounts: [{ instanceId: second }] })).toEqual({
      kind: "manual",
    });
    expect(choose([provider(second)])).toEqual(unavailable);
    expect(choose([provider(), provider(third)], { excluded: [first] })).toEqual(unavailable);
  });

  it("prefers 13h to 5d20 even when its session ends later and it has less room", () => {
    const later = provider(first, { primary: session(1), secondary: weekly(5 * 24 + 20, 10) });
    const earlier = provider(second, {
      primary: session(4),
      secondary: { ...weekly(13, 89), resetsAt: (nowMs + 13 * hour) / 1_000 },
    });
    expect(choose([later, earlier])).toEqual(selected(second));
    expect(choose([later, earlier], { excluded: [second] })).toEqual(selected());
    expect(choose([later, earlier], { excluded: [first, second] })).toEqual(unavailable);
  });

  it("requires a full Claude model list before a weekly reading can authorize a send", () => {
    const current = provider(first, { secondary: weekly(140) });
    const plan = { utilization: 25, resets_at: stamp(13 * hour) };
    const check = (extra: Record<string, unknown>) => {
      const reading = claudeUsageCheckFromGetUsage(
        { rate_limits_available: true, rate_limits: { seven_day: plan, ...extra } },
        stamp(),
      );
      if (reading._tag !== "Fresh") throw new Error("Missing plan reading");
      return provider(second, undefined, { accountUsage: reading.usage });
    };
    const spent = check({ model_scoped: [{ ...plan, display_name: "Fable", utilization: 100 }] });
    expect(choose([current, spent])).toEqual(selected());
    // A fresh plan percentage or a named week for a different model does not
    // prove the spent Fable window went away after restart.
    const family = { display_name: "Fable" };
    const row = { group: "weekly", percent: 25, resets_at: plan.resets_at };
    for (const sparse of [
      check({}),
      check({ seven_day_opus: plan }),
      check({ model_scoped: [{ ...plan, ...family, utilization: null }] }),
      check({
        model_scoped: [
          { ...plan, display_name: "Opus" },
          { ...plan, display_name: " " },
        ],
      }),
      check({ limits: [{ ...row, scope: { model: family }, percent: null }] }),
      check({ limits: [{ ...row, scope: { model: {} } }] }),
      check({ limits: [{ ...row, kind: "weekly_scoped", scope: null }] }),
    ]) {
      expect(sparse.accountUsage?.limits[0]?.secondary?.usedPercent).toBe(25);
      expect(choose([current, sparse])).toEqual(selected());
      expect(choose([current, sparse], { excluded: [first] })).toEqual(unavailable);
      expect(hasWeeklyReading(sparse)).toBe(false);
    }
    for (const complete of [
      check({ limits: [] }),
      check({ model_scoped: [] }),
      check({ limits: [{ ...row, kind: "weekly_all", scope: null }] }),
      check({ limits: [{ ...row, scope: { model: family } }] }),
    ]) {
      expect(choose([current, complete])).toEqual(selected(second));
    }
  });

  it("does not use an isolated Claude chat event as a complete weekly reading", () => {
    for (const prior of [undefined, usage()]) {
      const update = applyClaudeRateLimitInfoToAccountUsage(
        prior,
        { rateLimitType: "seven_day", utilization: 0.25, resetsAt: (nowMs + 13 * hour) / 1000 },
        stamp(),
      );
      expect(update?.limits[0]?.secondary?.usedPercent).toBe(25);
      expect(choose([{ ...provider(), accountUsage: update! }])).toEqual(unavailable);
    }
  });

  it("ranks by the earliest applicable week, including a model's own week", () => {
    const other = provider(second, {
      secondary: weekly(30),
      scoped: [scoped(1, 100, "Opus"), scoped(12)],
    });
    expect(choose([provider(), other])).toEqual(selected(second));
    expect(choose([provider(), other], { selection: { ...selection, model: opus.slug } })).toEqual(
      selected(),
    );
  });

  it("never ranks or releases by a monthly limit, but still checks it for exhaustion", () => {
    function other(used: number) {
      return provider(second, {
        secondary: weekly(30),
        scoped: [{ ...scoped(1, used), windowDurationMins: 43_200 }],
      });
    }
    expect(choose([provider(), other(25)])).toEqual(selected());
    expect(choose([other(25)], { selection: { ...selection, instanceId: second } })).toEqual(
      selected(second),
    );
    expect(choose([other(100)], { selection: { ...selection, instanceId: second } })).toEqual(
      unavailable,
    );
    expect(
      choose([other(95)], {
        selection: { ...selection, instanceId: second },
        accounts: [{ ...reserved, instanceId: second }],
      }),
    ).toEqual(unavailable);
  });

  it("breaks ties by current account then configured order, independent of snapshot order", () => {
    const accounts = [{ instanceId: third }, { instanceId: second }, { instanceId: first }];
    const providers = [provider(second), provider(), provider(third)];
    expect(choose(providers, { accounts })).toEqual(selected());
    expect(choose(providers, { accounts, excluded: [first] })).toEqual(selected(third));
  });

  it("does not bypass a cap or exclusion through another enrolled instance of the same account", () => {
    const capped = provider(first, { secondary: weekly(13, 99) });
    const alias = provider(second, undefined, {
      auth: { status: "authenticated", email: "FIRST@example.invalid" },
    });
    const accounts = [{ instanceId: first, capPercent: 90 }, { instanceId: second }];
    expect(choose([capped, alias], { accounts })).toEqual(unavailable);
    expect(choose([capped, alias], { excluded: [first] })).toEqual(unavailable);
    const auth = { status: "authenticated" as const, accountId: "same" };
    expect(
      choose(
        [
          { ...capped, auth },
          { ...alias, auth },
        ],
        { accounts },
      ),
    ).toEqual(unavailable);
    expect(choose([provider(), alias], { accounts: [{ instanceId: first }] })).toEqual(selected());
    expect(
      choose([capped, alias, provider(third)], {
        accounts: [...accounts, { instanceId: third }],
      }),
    ).toEqual(selected(third));
  });

  it("requires an unambiguous source and the same nonempty history and driver", () => {
    const different = provider(second, undefined, { continuation: { groupKey: "other" } });
    const unknown = provider(first, undefined, { continuation: undefined });
    const codex = provider(second, undefined, {
      driver: ProviderDriverKind.make("codex"),
      accountUsage: { ...usage({ secondary: weekly(1) }), source: "codex-rate-limits" },
    });
    expect(choose([provider(), different], { excluded: [first] })).toEqual(unavailable);
    expect(choose([unknown, provider(second)])).toEqual(unavailable);
    expect(choose([provider(), provider(), provider(second)])).toEqual(unavailable);
    expect(choose([provider(), codex])).toEqual(selected());
    expect(choose([provider(), provider(second), provider(second)], { excluded: [first] })).toEqual(
      unavailable,
    );
  });

  it("keeps Fable 5.2 Max with Ultracode when moving to the earlier account", () => {
    const capabilities = getClaudeModelCapabilities(fable.slug);
    const model = { ...fable, capabilities };
    const current = provider(first, { secondary: weekly(140) }, { models: [model] });
    const next = provider(
      second,
      { secondary: weekly(13), scoped: [scoped(13)] },
      { models: [model] },
    );
    const options = {
      accounts: [{ instanceId: first }, { ...reserved, instanceId: second }],
      selection: {
        ...selection,
        options: [
          { id: "effort", value: "max" },
          { id: "ultracode", value: true },
        ],
      },
    };
    expect(choose([current, next], options)).toEqual(selected(second));
    const withoutUltracode = {
      ...model,
      capabilities: {
        ...capabilities,
        optionDescriptors: (capabilities.optionDescriptors ?? []).filter(
          ({ id }) => id !== "ultracode",
        ),
      },
    };
    expect(choose([current, { ...next, models: [withoutUltracode] }], options)).toEqual(selected());
  });

  it("keeps manually selected models out of automatic switches when only the CLI lists them", () => {
    const current = provider(first, { secondary: weekly(140) });
    const next = provider(second);
    for (const alternate of [
      { ...next, modelCatalogSource: "fallback" as const },
      { ...next, models: [{ ...fable, fallbackOnly: true as const }] },
      { ...next, models: [{ ...fable, isCustom: true }] },
    ]) {
      expect(choose([current, alternate])).toEqual(selected());
      const onAlternate = { ...selection, instanceId: second };
      expect(choose([current, alternate], { selection: onAlternate, onlyCurrent: true })).toEqual(
        selected(second),
      );
      expect(
        choose([current, alternate], {
          selection: onAlternate,
          onlyCurrent: true,
          sourceInstanceId: first,
        }),
      ).toEqual(unavailable);
    }
  });

  it.each([
    { modelCatalogSource: "fallback" as const },
    { models: [{ ...fable, fallbackOnly: true as const }] },
    { models: [{ ...fable, isCustom: true }] },
  ])("keeps a manual source model on its account even if another lists the slug (%#)", (model) => {
    const current = provider(first, { secondary: weekly(140) }, model);
    const next = provider(second);
    expect(choose([current, next])).toEqual(selected());
    expect(choose([current, next], { excluded: [first] })).toEqual(unavailable);
    expect(
      choose([current, next], {
        selection: { ...selection, instanceId: second },
        onlyCurrent: true,
        sourceInstanceId: first,
      }),
    ).toEqual(unavailable);
  });

  it("does not spend paid Claude Fast Mode credits on another account", () => {
    const models = [{ ...fable, capabilities: getClaudeModelCapabilities(fable.slug) }];
    const providers = [
      provider(first, { secondary: weekly(140) }, { models }),
      provider(second, { secondary: weekly(13) }, { models }),
    ];
    const fast = { ...selection, options: [{ id: "fastMode", value: true }] };
    expect(choose(providers, { selection: fast })).toEqual(selected());
    expect(choose(providers, { selection: fast, excluded: [first] })).toEqual(unavailable);
    expect(
      choose(providers, {
        selection: { ...selection, options: [{ id: "fastMode", value: false }] },
      }),
    ).toEqual(selected(second));
  });

  it("requires a matching usage session for Claude's long-lived chat token", () => {
    const auth = {
      status: "authenticated",
      type: "longLivedOAuthToken",
      email: "one@example.invalid",
    } as const;
    const chat = provider(first, undefined, { auth });
    expect(choose([chat])).toEqual(unavailable);
    const verified = {
      ...chat,
      accountUsage: { ...chat.accountUsage!, matchesChatAccount: true as const },
    };
    expect(choose([verified])).toEqual(selected());
    expect(
      choose([{ ...verified, auth: { ...auth, usageEmail: "another@example.invalid" } }]),
    ).toEqual(unavailable);
  });

  it("rejects a Codex workspace list with no clear current workspace", () => {
    const codex = provider(first, undefined, {
      driver: ProviderDriverKind.make("codex"),
      accountUsage: { ...usage({ secondary: weekly(2) }), source: "codex-rate-limits" },
    });
    const withWorkspaces = (current: boolean[]) => ({
      ...codex,
      auth: {
        ...codex.auth,
        workspaces: current.map((value, i) => ({ id: String(i), current: value })),
      },
    });
    expect(choose([withWorkspaces([true, false])])).toEqual(selected());
    expect(choose([withWorkspaces([false, false])])).toEqual(unavailable);
    expect(choose([withWorkspaces([true, true])])).toEqual(unavailable);
  });

  it("waits for a full Codex plan before using a first sparse weekly reading", () => {
    for (const limitId of ["feature", undefined]) {
      const accountUsage = mergeCodexAccountUsageRateLimits(
        undefined,
        {
          ...(limitId ? { limitId } : {}),
          secondary: {
            windowDurationMins: 10_080,
            usedPercent: 8,
            resetsAt: (nowMs + 2 * hour) / 1000,
          },
        },
        stamp(),
      );
      const codex = provider(first, undefined, {
        driver: ProviderDriverKind.make("codex"),
        accountUsage,
      });
      expect(choose([codex])).toEqual(unavailable);
      expect(hasWeeklyReading(codex)).toBe(false);
      const stillPartial = mergeCodexAccountUsageRateLimits(
        accountUsage,
        {
          primary: { windowDurationMins: 300, usedPercent: 12, resetsAt: (nowMs + hour) / 1000 },
        },
        stamp(),
      );
      expect(choose([{ ...codex, accountUsage: stillPartial }])).toEqual(unavailable);
    }
  });

  describe("reserves", () => {
    function route(limit: ServerProviderUsageLimit, account: UsageSwitchAccount = reserved) {
      return choose([provider(first, limit)], { accounts: [account] });
    }

    it("reads Claude's actual usage windows and option descriptors, including the new week", () => {
      const model = { ...fable, capabilities: getClaudeModelCapabilities(fable.slug) };
      function fromClaude(planHours: number | null, familyHours: number) {
        const accountUsage = normalizeClaudeAccountUsage(
          {
            five_hour: { utilization: 91, resets_at: stamp(hour) },
            seven_day:
              planHours === null ? null : { utilization: 90, resets_at: stamp(planHours * hour) },
            limits: [
              {
                kind: "weekly_scoped",
                group: "weekly",
                percent: 94,
                resets_at: stamp(familyHours * hour),
                scope: { model: { display_name: "Fable" } },
              },
            ],
          },
          stamp(),
        );
        const claude = provider(first, undefined, {
          accountUsage,
          models: [model],
          auth: {
            status: "authenticated",
            type: "max",
            email: "claude@example.invalid",
            capabilities: { chat: { status: "configured" }, usage: { status: "verified" } },
          },
        });
        return choose([claude], {
          accounts: [reserved],
          selection: {
            ...selection,
            options: [
              { id: "effort", value: "high" },
              { id: "fastMode", value: false },
            ],
          },
        });
      }
      expect(fromClaude(null, 2)).toEqual(unavailable);
      expect(fromClaude(5, 5)).toEqual(selected());
      expect(fromClaude(6, 5)).toEqual(unavailable);
      expect(fromClaude(5, 6)).toEqual(unavailable);
      expect(fromClaude(0, 5)).toEqual(unavailable);
      expect(fromClaude(168, 5)).toEqual(unavailable);
      expect(fromClaude(5, 168)).toEqual(unavailable);
    });

    it("holds at either 90% cap until that specific reset is within five hours", () => {
      const below = { secondary: weekly(13, 89), scoped: [scoped(14, 89)] };
      expect(route(below)).toEqual(selected());
      expect(route({ ...below, secondary: weekly(13, 90) })).toEqual(unavailable);
      expect(route({ ...below, scoped: [scoped(14, 90)] })).toEqual(unavailable);
      expect(route({ ...below, secondary: weekly(5, 90) })).toEqual(selected());
      expect(route({ ...below, scoped: [scoped(5, 99)] })).toEqual(selected());
      expect(route({ ...below, scoped: [scoped(5 + 1 / hour, 90)] })).toEqual(unavailable);
      expect(route({ secondary: weekly(4, 92), scoped: [scoped(6, 91)] })).toEqual(unavailable);
      expect(route({ secondary: weekly(6, 92), scoped: [scoped(4, 91)] })).toEqual(unavailable);
    });

    it("applies the custom release interval, including zero, without releasing hard limits", () => {
      const both = { secondary: weekly(2, 99), scoped: [scoped(2, 99)] };
      expect(route(both, { ...reserved, releaseHours: 0 })).toEqual(unavailable);
      expect(route(both, { ...reserved, releaseHours: 1 })).toEqual(unavailable);
      expect(route(both, { ...reserved, releaseHours: 2 })).toEqual(selected());
      expect(route({ ...both, secondary: weekly(2, 100) })).toEqual(unavailable);
      expect(route({ ...both, scoped: [scoped(1, 100)] })).toEqual(unavailable);
      expect(route({ ...both, primary: session(1, 100) })).toEqual(unavailable);
    });

    it("uses the plan's weekly clock for a capped session and still enforces the model cap", () => {
      const limit = { primary: session(0.1, 90), secondary: weekly(6), scoped: [scoped(1)] };
      expect(route(limit)).toEqual(unavailable);
      expect(route({ ...limit, secondary: weekly(5) })).toEqual(selected());
      expect(route({ ...limit, secondary: undefined })).toEqual(unavailable);
      const released = { ...limit, secondary: weekly(3) };
      expect(route({ ...released, scoped: [scoped(12, 89)] })).toEqual(selected());
      expect(route({ ...released, scoped: [scoped(12, 90)] })).toEqual(unavailable);
    });

    it("respects independent model and plan thresholds, a missing model reading and other models", () => {
      const limit = { secondary: weekly(8, 85), scoped: [scoped(9, 85)] };
      expect(route(limit, { ...reserved, modelCaps: { fAbLe: 85 } })).toEqual(unavailable);
      expect(route(limit, { ...reserved, modelCaps: { [fable.slug]: 85 } })).toEqual(unavailable);
      expect(route(limit, { ...reserved, modelCaps: { [fable.name]: 85 } })).toEqual(unavailable);
      expect(route({ secondary: weekly(8) })).toEqual(unavailable);
      const full = provider(first, { secondary: weekly(8), scoped: [scoped(9, 100)] });
      expect(
        choose([full], { selection: { ...selection, model: opus.slug }, accounts: [reserved] }),
      ).toEqual(selected());
    });

    it("uses the stricter of reported usage and reported remaining percentage", () => {
      const limit = { secondary: weekly(8, 30), scoped: [scoped(9, 30)] };
      expect(route({ ...limit, secondary: { ...weekly(8, 30), remainingPercent: 10 } })).toEqual(
        unavailable,
      );
      expect(route({ ...limit, scoped: [{ ...scoped(9, 91), remainingPercent: 90 }] })).toEqual(
        unavailable,
      );
    });

    it("does not substitute a broader or short-only model reading for a missing Fable week", () => {
      const broad = scoped(12, 15, "Claude");
      expect(route({ secondary: weekly(10), scoped: [broad] })).toEqual(unavailable);
      expect(
        route(
          { secondary: weekly(10), scoped: [broad] },
          {
            ...reserved,
            modelCaps: { [fable.slug]: 90 },
          },
        ),
      ).toEqual(unavailable);
      expect(
        route({ secondary: weekly(10), scoped: [{ ...session(2), scopeLabel: "Fable" }, broad] }),
      ).toEqual(unavailable);
      expect(
        route({ secondary: weekly(10), scoped: [broad, scoped(13, 20, "Claude Fable")] }),
      ).toEqual(selected());
      expect(route({ secondary: weekly(10), scoped: [scoped(2, 95, "Claude Fable")] })).toEqual(
        unavailable,
      );
    });

    it("uses a model's own weekly clock for that model's short limit", () => {
      const short = { ...session(1, 90), scopeLabel: "Fable" };
      expect(route({ secondary: weekly(1), scoped: [short, scoped(12)] })).toEqual(unavailable);
      expect(route({ secondary: weekly(12), scoped: [short, scoped(5)] })).toEqual(selected());
    });

    it("never substitutes Fable's week for missing Claude plan usage", () => {
      expect(route({ scoped: [scoped(1, 98)] })).toEqual(unavailable);
      expect(route({ primary: session(2), scoped: [scoped(13, 15)] })).toEqual(unavailable);
      expect(route({ secondary: weekly(13), scoped: [scoped(1, 98)] })).toEqual(selected());
    });

    it("requires the Codex plan week even beside a fresh scoped or unrelated week", () => {
      function codex(...limits: ServerProviderUsageLimit[]) {
        return choose([
          provider(first, undefined, {
            driver: ProviderDriverKind.make("codex"),
            accountUsage: {
              ...usage(...limits),
              primaryLimitId: "plan",
              source: "codex-rate-limits",
            },
          }),
        ]);
      }
      const plan = { limitId: "plan", primary: session(1), scoped: [scoped(2)] };
      expect(codex(plan)).toEqual(unavailable);
      expect(codex(plan, { limitId: "other", secondary: weekly(5) })).toEqual(unavailable);
      expect(codex({ ...plan, secondary: weekly(9) })).toEqual(selected());
      expect(
        codex({ ...plan, secondary: weekly(9) }, { limitId: "plan", secondary: weekly(1) }),
      ).toEqual(unavailable);
    });

    it("refuses an anonymous Codex plan even if another bucket got the primary label", () => {
      const ambiguous = provider(first, undefined, {
        driver: ProviderDriverKind.make("codex"),
        accountUsage: {
          source: "codex-rate-limits",
          primaryLimitId: "other",
          checkedAt: stamp(),
          limits: [{ secondary: weekly(30, 95) }, { limitId: "other", secondary: weekly(2, 10) }],
        },
      });
      expect(choose([ambiguous], { accounts: [{ instanceId: first, capPercent: 90 }] })).toEqual(
        unavailable,
      );
      expect(hasWeeklyReading(ambiguous)).toBe(false);
    });

    it("never borrows an unrelated Codex limit's clock for ranking or release", () => {
      function codex(instanceId: ProviderInstanceId, hours: number, used: number) {
        return provider(instanceId, undefined, {
          driver: ProviderDriverKind.make("codex"),
          accountUsage: {
            source: "codex-rate-limits",
            primaryLimitId: "codex",
            checkedAt: stamp(),
            limits: [
              { limitId: "other", secondary: weekly(1) },
              { limitId: "codex", secondary: weekly(hours, used) },
            ],
          },
        });
      }
      expect(choose([codex(first, 140, 20), codex(second, 13, 60)])).toEqual(selected(second));
      expect(
        choose([codex(first, 140, 90)], {
          accounts: [{ instanceId: first, capPercent: 90 }],
        }),
      ).toEqual(unavailable);
    });

    it("keeps OpenCode's monthly plan limit separate from its weekly clock", () => {
      function openCode(monthlyUsed: number, hasWeek: boolean) {
        const primaryLimitId = "opencode";
        return choose(
          [
            provider(first, undefined, {
              driver: ProviderDriverKind.make("opencode"),
              accountUsage: {
                source: "grok-billing",
                primaryLimitId,
                checkedAt: stamp(),
                limits: [
                  {
                    limitId: primaryLimitId,
                    secondary: hasWeek ? weekly(3, 91) : undefined,
                    scoped: [{ ...scoped(1, monthlyUsed, "Monthly"), windowDurationMins: 43_200 }],
                  },
                ],
              },
            }),
          ],
          { accounts: [{ instanceId: first, capPercent: 90 }] },
        );
      }
      expect(openCode(10, true)).toEqual(selected());
      expect(openCode(10, false)).toEqual(unavailable);
      expect(openCode(90, true)).toEqual(unavailable);
      expect(openCode(100, true)).toEqual(unavailable);
    });

    it("refuses duplicated or contradictory Claude plan clocks even inside release", () => {
      const limit = { secondary: weekly(2, 92), scoped: [scoped(1)] };
      for (const other of [weekly(2, 92), weekly(4), weekly(12)]) {
        expect(route({ ...limit, primary: other })).toEqual(unavailable);
        const accountUsage = usage(limit, { secondary: other });
        expect(
          choose([provider(first, undefined, { accountUsage })], { accounts: [reserved] }),
        ).toEqual(unavailable);
      }
      expect(route({ ...limit, limitId: "other" })).toEqual(unavailable);
      expect(route({ ...limit, limitId: undefined })).toEqual(unavailable);
      expect(route({ ...limit, primary: session(1), secondary: undefined })).toEqual(unavailable);
      expect(route({ ...limit, primary: { ...session(1), windowDurationMins: 1_440 } })).toEqual(
        unavailable,
      );
      for (const primaryLimitId of ["other", undefined]) {
        const accountUsage = { ...usage(limit), primaryLimitId };
        expect(
          choose([provider(first, undefined, { accountUsage })], { accounts: [reserved] }),
        ).toEqual(unavailable);
      }
      expect(
        route({ ...limit, secondary: { ...weekly(2, 92), windowDurationMins: 43_200 } }),
      ).toEqual(unavailable);
    });

    it("does not release a reserve on duplicate or ambiguous model clocks", () => {
      const secondary = weekly(2);
      const full = scoped(1, 95);
      for (const other of [full, scoped(12), scoped(2, 95, "Claude Fable")]) {
        expect(route({ secondary, scoped: [full, other] })).toEqual(unavailable);
        expect(route({ secondary, scoped: [full, other] }, { instanceId: first })).toEqual(
          unavailable,
        );
      }
    });

    it("supports Antigravity's scoped-only pools and applies the overall cap", () => {
      function antigravity(limit: ServerProviderUsageLimit, primaryLimitId = "antigravity") {
        return choose(
          [
            provider(first, undefined, {
              driver: ProviderDriverKind.make("antigravity"),
              accountUsage: {
                ...usage({ ...limit, limitId: primaryLimitId }),
                primaryLimitId,
                source: "grok-billing",
              },
            }),
          ],
          { accounts: [{ instanceId: first, capPercent: 90 }] },
        );
      }
      expect(antigravity({ primary: session(2), scoped: [scoped(12, 90)] })).toEqual(unavailable);
      expect(antigravity({ scoped: [scoped(1, 98)] })).toEqual(selected());
      expect(antigravity({ scoped: [scoped(1, 98)] }, "opencode")).toEqual(unavailable);
      expect(antigravity({ scoped: [scoped(1, 98), scoped(8, 10)] })).toEqual(unavailable);
      expect(antigravity({ scoped: [scoped(10, 50, "Opus")] })).toEqual(unavailable);
    });
  });

  it("respects model-family exclusions and whole model versions", () => {
    const match = {
      ...scoped(9, 100, "Claude & GPT"),
      scopeModels: ["Claude", "GPT"],
      scopeExcludes: ["Opus 5.5"],
    };
    const accountUsage = {
      ...usage({
        limitId: "antigravity",
        scoped: [match, scoped(8, 100, "Opus 5"), scoped(8, 30, "Opus 5.5")],
      }),
      primaryLimitId: "antigravity",
      source: "grok-billing" as const,
    };
    const antigravity = provider(first, undefined, {
      accountUsage,
      auth: { status: "authenticated", accountId: "opaque" },
      driver: ProviderDriverKind.make("antigravity"),
    });
    expect(choose([antigravity])).toEqual(unavailable);
    expect(choose([antigravity], { selection: { ...selection, model: opus.slug } })).toEqual(
      selected(),
    );
  });

  it("requires the exact slug, runtime access and every explicit option", () => {
    const options = [
      { id: "effort", value: "high" },
      { id: "fastMode", value: false },
    ];
    const configured: ServerProviderModel = {
      ...fable,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            type: "select",
            label: "Effort",
            options: [{ id: "high", label: "High" }],
          },
          { id: "fastMode", type: "boolean", label: "Fast" },
        ],
      },
    };
    function modelRoute(model: ServerProviderModel, overrides: Partial<Input> = {}) {
      return choose([provider(first, undefined, { models: [model] })], {
        selection: { ...selection, options },
        ...overrides,
      });
    }
    expect(modelRoute(configured)).toEqual(selected());
    expect(modelRoute(fable)).toEqual(unavailable);
    expect(modelRoute({ ...configured, slug: "other", aliases: [fable.slug] })).toEqual(
      unavailable,
    );
    expect(modelRoute({ ...configured, keptForExistingPicks: true })).toEqual(unavailable);
    expect(modelRoute({ ...configured, supportedRuntimeModes: ["full-access"] })).toEqual(
      unavailable,
    );
    expect(modelRoute(configured, { runtimeMode: "auto" })).toEqual(unavailable);
    for (const invalid of [
      { id: "effort", value: "max" },
      { id: "fastMode", value: "false" },
      { id: "newOption", value: true },
    ]) {
      expect(modelRoute(configured, { selection: { ...selection, options: [invalid] } })).toEqual(
        unavailable,
      );
    }
  });

  it("requires a ready subscription with an attributable usage reading", () => {
    const auth = provider().auth;
    const mismatches: Partial<ServerProvider>[] = [
      { enabled: false },
      { installed: false },
      { availability: "unavailable" },
      { runnable: false },
      { status: "warning" },
      { statusReason: "provider_probe_timeout" },
      { auth: { ...auth, status: "unknown" } },
      { auth: { status: "authenticated" } },
      { auth: { ...auth, type: "api_key" } },
      { auth: { ...auth, usageEmail: "other@example.invalid" } },
      { auth: { ...auth, capabilities: { usage: { status: "unavailable" } } } },
      { auth: { ...auth, capabilities: { chat: { status: "unknown" } } } },
      { accountUsage: undefined },
      { accountUsage: { ...usage({ secondary: weekly(2) }), source: "codex-rate-limits" } },
    ];
    for (const mismatch of mismatches) {
      const candidate = provider(first, undefined, mismatch);
      expect(choose([candidate]), JSON.stringify(mismatch)).toEqual(unavailable);
      expect(choose([candidate, provider(second)]), JSON.stringify(mismatch)).toEqual(
        selected(second),
      );
    }
    const matching = { ...auth, usageEmail: auth.email?.toUpperCase() };
    expect(choose([provider(first, undefined, { auth: matching })])).toEqual(selected());
  });

  it("never maps missing, malformed, expired or impossible readings to available usage", () => {
    expect(choose([provider(first, {})])).toEqual(unavailable);
    expect(choose([provider(first, { primary: session(1) })])).toEqual(unavailable);
    const invalid: Partial<ServerProviderUsageWindow>[] = [
      { windowDurationMins: undefined },
      { windowDurationMins: 2 * 24 * 60 },
      { resetsAt: undefined },
      { resetsAt: nowMs },
      { resetsAt: nowMs - 1 },
      { resetsAt: nowMs + 8 * 24 * hour },
      { resetsAt: Number.NaN },
      { usedPercent: -1 },
      { usedPercent: Number.NaN },
      { remainingPercent: 0 },
      { remainingPercent: 101 },
    ];
    for (const values of invalid) {
      const limit = { secondary: weekly(6), scoped: [{ ...scoped(9), ...values }] };
      expect(choose([provider(first, limit)]), JSON.stringify(values)).toEqual(unavailable);
    }
  });

  it("checks freshness of the snapshot and each applicable carried reading separately", () => {
    const limit = { secondary: weekly(13) };
    for (const checkedAt of ["invalid", stamp(1), stamp(-600_000)]) {
      const accountUsage = { ...usage(limit), checkedAt };
      expect(choose([provider(first, limit, { accountUsage })])).toEqual(unavailable);
      const oldSession = { ...session(1), checkedAt };
      expect(choose([provider(first, { ...limit, primary: oldSession })])).toEqual(unavailable);
      const oldFable = { ...scoped(8), checkedAt };
      const source = provider(first, { ...limit, scoped: [oldFable] });
      expect(choose([source])).toEqual(unavailable);
      expect(choose([source], { selection: { ...selection, model: opus.slug } })).toEqual(
        selected(),
      );
    }
    const fresh = { ...usage(limit), checkedAt: stamp(-599_999) };
    expect(choose([provider(first, limit, { accountUsage: fresh })])).toEqual(selected());
  });

  it("honors backend and spend refusals even during release", () => {
    const limit = { secondary: weekly(2, 95) };
    const blocks = [
      { ...usage(limit), ordinaryUsageAllowed: false },
      usage(limit, { spendControlReached: true }),
      usage({ ...limit, rateLimitReachedType: "weekly" }),
      usage({ ...limit, individualLimit: { limit: "20", used: "20", remainingPercent: 0 } }),
      usage({ ...limit, spendControlReached: false, spendControlCheckedAt: stamp(-600_000) }),
      usage({
        ...limit,
        individualLimit: { limit: "20", used: "1", remainingPercent: 95, checkedAt: stamp(1) },
      }),
    ];
    for (const accountUsage of blocks) {
      const source = provider(first, undefined, { accountUsage });
      expect(choose([source], { accounts: [{ instanceId: first, capPercent: 90 }] })).toEqual(
        unavailable,
      );
    }
  });
});
