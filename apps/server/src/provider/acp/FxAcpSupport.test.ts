import { afterEach, describe, expect, it } from "vite-plus/test";

import type * as EffectAcpSchema from "effect-acp/schema";

import {
  buildFxAccountUsage,
  clearFxBillingCacheForTests,
  FX_ACP_DESCRIPTOR,
  fxBillingIdentityKey,
  mergeFxBillingReadings,
  parseFxCreditsOutput,
  parseFxUsageOutput,
} from "./FxAcpSupport.ts";

const fxConfigOptions = (
  provider: string,
  model = "moonshotai/kimi-k3",
): ReadonlyArray<EffectAcpSchema.SessionConfigOption> => [
  {
    id: "provider",
    name: "Provider",
    category: "model_config",
    type: "select",
    currentValue: provider,
    options: [
      { value: "gateway", name: "Vercel AI Gateway" },
      { value: "google", name: "Google" },
      { value: "codex", name: "Codex subscription" },
      { value: "grok", name: "Grok subscription" },
    ],
  },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: model,
    options: [{ value: model, name: model }],
  },
  {
    id: "effort",
    name: "Reasoning Effort",
    category: "thought_level",
    type: "select",
    currentValue: "auto",
    options: [
      { value: "auto", name: "Auto" },
      { value: "high", name: "High" },
    ],
  },
];

describe("FX_MODEL_OPTION_MAPPING", () => {
  it("falls back to the active provider's model after a catalog switch", () => {
    const google = fxConfigOptions("google", "gemini-4-hydrogen");
    const codex = fxConfigOptions("codex", "gpt-5.6-sol");
    const resolve = (
      model: string,
      configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
    ) => FX_ACP_DESCRIPTOR.resolveModelId!(model, { configOptions, selections: [] });
    expect(resolve("moonshotai/kimi-k3", google)).toBeUndefined();
    expect(resolve("gemini-4-hydrogen", google)).toBe("gemini-4-hydrogen");
    expect(resolve("gemini-4-hydrogen", codex)).toBeUndefined();
    expect(resolve("gpt-5.6-sol", codex)).toBe("gpt-5.6-sol");
    expect(resolve("gemini-4-hydrogen", fxConfigOptions("gateway"))).toBeUndefined();
    expect(resolve("custom/model", fxConfigOptions("gateway"))).toBe("custom/model");
    expect(resolve("custom/model", [])).toBe("custom/model");
  });
});

describe("fx credits and usage parsing", () => {
  afterEach(() => {
    clearFxBillingCacheForTests();
  });

  it("parses fx credits --json including balance, used, plan, and Token Pass", () => {
    const basic = parseFxCreditsOutput({
      stdout:
        '{"kind":"credits","balance":"4.98697307","used":"0.33555837","plan":null,"token_pass":null}\n',
      stderr: "",
      code: 0,
    });
    expect(basic).toEqual({
      ok: true,
      reading: {
        balance: 4.98697307,
        used: 0.33555837,
      },
    });

    const withPass = parseFxCreditsOutput({
      stdout:
        '{"kind":"credits","balance":"12.50","used":"3.25","plan":"pro","token_pass":{"remaining":"25.00","resets_at":"2026-12-31T00:00:00Z"}}\n',
      stderr: "",
      code: 0,
    });
    expect(withPass).toEqual({
      ok: true,
      reading: {
        balance: 12.5,
        used: 3.25,
        plan: "pro",
        tokenPassRemaining: 25,
        tokenPassResetsAt: Math.round(Date.parse("2026-12-31T00:00:00Z") / 1000),
      },
    });

    expect(
      parseFxCreditsOutput({
        stdout: '{"kind":"credits","error":"failed to fetch credits from gateway"}\n',
        stderr: "",
        code: 0,
      }),
    ).toEqual({ ok: false });

    expect(parseFxCreditsOutput({ stdout: "", stderr: "unknown command", code: 2 })).toEqual({
      ok: false,
    });
  });

  it("parses fx usage --period month --json for budget caps, uncapped spend, and authoritative empty results", () => {
    const uncapped = parseFxUsageOutput({
      stdout:
        '{"kind":"usage","schema_version":2,"source":"ai_gateway","period":"month","status":"ready","reason":null,"fetched_at_ms":1796828247844,"budget":null,"totals":{"total_tokens":156419,"spend":0.01480258}}\n',
      stderr: "",
      code: 0,
    });
    expect(uncapped).toEqual({
      ok: true,
      reading: { monthlySpend: 0.01480258 },
    });

    const capped = parseFxUsageOutput({
      stdout:
        '{"kind":"usage","schema_version":2,"source":"ai_gateway","period":"month","status":"ready","budget":{"limit":50,"spent":50,"period":"weekly"},"totals":{"spend":50}}\n',
      stderr: "",
      code: 0,
    });
    expect(capped).toEqual({
      ok: true,
      reading: {
        budget: { limit: 50, spent: 50, period: "weekly" },
        monthlySpend: 50,
      },
    });

    // Authoritative ready response with no budget and zero spend clears old caps.
    const empty = parseFxUsageOutput({
      stdout:
        '{"kind":"usage","schema_version":2,"source":"ai_gateway","period":"month","status":"ready","budget":null,"totals":{"spend":0}}\n',
      stderr: "",
      code: 0,
    });
    expect(empty).toEqual({ ok: true, reading: undefined });

    // Non-gateway or non-ready outputs are ignored as non-authoritative failures.
    expect(
      parseFxUsageOutput({
        stdout: '{"kind":"usage","source":"codex","status":"ready","budget":null}\n',
        stderr: "",
        code: 0,
      }),
    ).toEqual({ ok: false });
  });

  it("builds account usage under grok-billing with credits, Token Pass, and budget caps", () => {
    const checkedAt = "2026-12-09T12:00:00.000Z";
    const usage = buildFxAccountUsage({
      team: "badcubans-projects",
      credits: {
        reading: {
          balance: 4.98697307,
          used: 0.33555837,
          plan: "pro",
          tokenPassRemaining: 25,
          tokenPassResetsAt: 1_800_000_000,
        },
        checkedAt,
      },
      usage: {
        reading: {
          budget: { limit: 50, spent: 50, period: "weekly" },
          monthlySpend: 120,
        },
        checkedAt,
      },
      checkedAt,
    });

    expect(usage).toEqual({
      source: "grok-billing",
      checkedAt,
      primaryLimitId: "fx-gateway",
      limits: [
        {
          limitId: "fx-gateway",
          limitName: "AI Gateway · badcubans-projects",
          planType: "pro",
          rateLimitReachedType: "budget",
          credits: {
            hasCredits: true,
            unlimited: false,
            balance: "$4.99",
            used: "$0.34",
            tokenPassBalance: "$25.00",
            tokenPassResetsAt: 1_800_000_000,
            checkedAt,
          },
          individualLimit: {
            label: "Weekly budget",
            limit: "$50.00",
            used: "$50.00",
            remainingPercent: 0,
            reached: true,
            checkedAt,
          },
          extraUsage: {
            label: "Monthly",
            limit: "unlimited",
            used: "$120.00",
            remainingPercent: 100,
            unlimited: true,
            checkedAt,
          },
        },
      ],
    });

    // Uncapped monthly spend emits an unlimited spend control without blocking.
    const uncapped = buildFxAccountUsage({
      usage: { reading: { monthlySpend: 0.002 }, checkedAt },
      checkedAt,
    });
    expect(uncapped?.limits[0]?.individualLimit).toEqual({
      limit: "unlimited",
      used: "<$0.01",
      remainingPercent: 100,
      unlimited: true,
      checkedAt,
    });
    expect(uncapped?.limits[0]?.rateLimitReachedType).toBeUndefined();
  });

  it("handles independent credits/usage failures and refuses to reuse billing across unverified keys", () => {
    const t1 = "2026-12-09T12:00:00.000Z";
    const t2 = "2026-12-09T12:20:00.000Z";
    const t3 = "2026-12-09T12:25:00.000Z";
    const teamAKey = fxBillingIdentityKey({
      binaryPath: "fx",
      authSource: "AI_GATEWAY_API_KEY",
      team: undefined,
      environment: { AI_GATEWAY_API_KEY: "key-team-a" },
    });
    const teamBKey = fxBillingIdentityKey({
      binaryPath: "fx",
      authSource: "AI_GATEWAY_API_KEY",
      team: undefined,
      environment: { AI_GATEWAY_API_KEY: "key-team-b" },
    });
    const unverifiedKey = fxBillingIdentityKey({
      binaryPath: "fx",
      authSource: "api key",
      team: undefined,
      environment: {},
    });
    const storedKeyWithUnrelatedEnv = fxBillingIdentityKey({
      binaryPath: "fx",
      authSource: "api key",
      team: undefined,
      environment: { VERCEL_OIDC_TOKEN: "unrelated-oidc-token" },
    });

    expect(teamAKey).toBeDefined();
    expect(teamBKey).toBeDefined();
    expect(teamAKey).not.toBe(teamBKey);
    expect(unverifiedKey).toBeUndefined();
    expect(storedKeyWithUnrelatedEnv).toBeUndefined();

    // Seed both components for team A at t1.
    mergeFxBillingReadings({
      identityKey: teamAKey,
      creditsOutcome: { ok: true, reading: { balance: 10, used: 2 } },
      usageOutcome: { ok: true, reading: { budget: { limit: 50, spent: 20, period: "monthly" } } },
      checkedAt: t1,
    });

    // At t2 credits refresh succeeds while usage fails: credits gets t2, budget keeps t1.
    const partial = mergeFxBillingReadings({
      identityKey: teamAKey,
      creditsOutcome: { ok: true, reading: { balance: 9.5, used: 2.5 } },
      usageOutcome: { ok: false },
      checkedAt: t2,
    });
    expect(partial.credits).toEqual({ reading: { balance: 9.5, used: 2.5 }, checkedAt: t2 });
    expect(partial.usage).toEqual({
      reading: { budget: { limit: 50, spent: 20, period: "monthly" } },
      checkedAt: t1,
    });

    // At t3 an authoritative empty usage response clears the old budget cap while credits fails and keeps t2.
    const cleared = mergeFxBillingReadings({
      identityKey: teamAKey,
      creditsOutcome: { ok: false },
      usageOutcome: { ok: true, reading: undefined },
      checkedAt: t3,
    });
    expect(cleared.credits).toEqual({ reading: { balance: 9.5, used: 2.5 }, checkedAt: t2 });
    expect(cleared.usage).toBeUndefined();
    const built = buildFxAccountUsage({
      credits: cleared.credits,
      usage: cleared.usage,
      checkedAt: t3,
    });
    expect(built?.checkedAt).toBe(t2);

    // Team B never inherits Team A's cache on failure.
    const teamBOnFailure = mergeFxBillingReadings({
      identityKey: teamBKey,
      creditsOutcome: { ok: false },
      usageOutcome: { ok: false },
      checkedAt: t3,
    });
    expect(teamBOnFailure).toEqual({});

    // Unverified stored key never caches across failed lookups.
    mergeFxBillingReadings({
      identityKey: unverifiedKey,
      creditsOutcome: { ok: true, reading: { balance: 100 } },
      usageOutcome: { ok: false },
      checkedAt: t1,
    });
    expect(
      mergeFxBillingReadings({
        identityKey: unverifiedKey,
        creditsOutcome: { ok: false },
        usageOutcome: { ok: false },
        checkedAt: t2,
      }),
    ).toEqual({});
  });
});
