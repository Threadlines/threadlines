import * as Effect from "effect/Effect";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { reconcileMuseSnapshotAccountUsage, withLivePlanUsage } from "../Drivers/MuseDriver.ts";
import { MuseHostError, type MuseHost } from "../muse/MuseHost.ts";
import {
  museAccountUsage,
  museAuth,
  museAuthUsageCapability,
  museModelCapabilities,
  museModelName,
  readMuseHostSubscriptionUsage,
} from "./MuseProvider.ts";

describe("Muse Code provider snapshot", () => {
  it("shows the plan's 5-hour window and weekly block as usage limits", () => {
    const usage = museAccountUsage(
      {
        tier: "high",
        window: { usedPercent: 40, resetsAtMs: 1_800_000_000_000, windowDurationMins: 300 },
        weekly: { usedPercent: 12, resetsAtMs: 1_800_500_000_000 },
      },
      "2026-10-15T12:00:00.000Z",
    );
    expect(usage?.limits[0]).toMatchObject({
      planType: "high",
      primary: {
        usedPercent: 40,
        remainingPercent: 60,
        resetsAt: 1_800_000_000,
        windowDurationMins: 300,
      },
      secondary: { usedPercent: 12, remainingPercent: 88, resetsAt: 1_800_500_000 },
    });
    expect(museAccountUsage({}, "2026-10-15T12:00:00.000Z")).toBeUndefined();
    // The tier Muse 1.4.9 really sends is an internal number, not a plan name.
    const numbered = museAccountUsage(
      { tier: "27681393394859588", window: { usedPercent: 2, windowDurationMins: 300 } },
      "2026-10-15T12:00:00.000Z",
    );
    expect(numbered?.limits[0]?.planType).toBeUndefined();
  });

  it("marks an API key as billed per use, and a Meta sign-in as the plan", () => {
    // The account's email goes where Settings hides it, not in the label.
    expect(museAuth({ state: "accountLogin", label: " me@example.com " })).toEqual({
      status: "authenticated",
      type: "metaAccount",
      label: "Meta account",
      email: "me@example.com",
    });
    expect(museAuth({ state: "apiKey" }).type).toBe("apiKey");
    expect(museAuth({ state: "loggedOut", credentialRequired: true }).status).toBe(
      "unauthenticated",
    );
    expect(museAuth(undefined).status).toBe("unknown");
  });

  it("names a model readably when Muse's label is just its id", () => {
    expect(museModelName({ modelId: "muse-spark-1.3", displayLabel: "muse-spark-1.3" })).toBe(
      "Muse Spark 1.3",
    );
    expect(museModelName({ modelId: "muse-wonder-1.0" })).toBe("Muse Wonder 1.0");
    expect(museModelName({ modelId: "muse-x", displayLabel: "Muse X (preview)" })).toBe(
      "Muse X (preview)",
    );
  });

  it("offers the reasoning tiers a model reports, without `none`", () => {
    const capabilities = museModelCapabilities({
      variants: ["none", "low", "high", "max"],
      defaultReasoningEffort: "high",
      reasoningEffortVariants: [{ tier: "max", description: "Deepest" }],
    });
    const select = capabilities.optionDescriptors?.[0];
    expect(select?.type === "select" && select.options.map((option) => option.id)).toEqual([
      "low",
      "high",
      "max",
    ]);
    expect(select?.type === "select" && select.currentValue).toBe("high");
  });

  it("prefers tierName over numeric tier IDs and clamps observedAtMs to checkedAt", () => {
    const observedAtMs = Date.parse("2026-10-15T11:40:00.000Z");
    const checkedAt = "2026-10-15T12:00:00.000Z";
    const usage = museAccountUsage(
      {
        observedAtMs,
        tier: "27681393394859588",
        window: { usedPercent: 25, windowDurationMins: 300 },
      },
      checkedAt,
      { tierName: "Muse Code Everyday Usage" },
    );
    expect(usage?.checkedAt).toBe("2026-10-15T11:40:00.000Z");
    expect(usage?.limits[0]?.planType).toBe("Muse Code Everyday Usage");
    expect(usage?.limits[0]?.primary?.checkedAt).toBe("2026-10-15T11:40:00.000Z");
  });

  it("uses tierName as the Meta account auth label and surfaces usage capability notices", () => {
    expect(
      museAuth(
        { state: "accountLogin", label: "me@example.com" },
        {
          tierName: "Muse Code Everyday Usage",
          usageCapability: museAuthUsageCapability({
            accountUsage: undefined,
            subscriptionActive: true,
            refreshErrorKind: undefined,
          }),
        },
      ),
    ).toEqual({
      status: "authenticated",
      type: "metaAccount",
      label: "Muse Code Everyday Usage",
      email: "me@example.com",
      capabilities: {
        usage: {
          status: "unavailable",
          detail: "No usage recorded yet in this window.",
        },
      },
    });
    expect(
      museAuthUsageCapability({
        accountUsage: undefined,
        subscriptionActive: false,
        refreshErrorKind: undefined,
      }),
    ).toBeUndefined();
  });

  const planUsage = { tier: "high", window: { usedPercent: 18, windowDurationMins: 300 } };

  it.each([true, false])("says whether the Meta account pays for a plan (%s)", (active) => {
    const auth = museAuth(
      { state: "accountLogin", label: "me@example.com" },
      { subscriptionActive: active },
    );

    expect(auth).toEqual({
      status: "authenticated",
      type: "metaAccount",
      label: "Meta account",
      email: "me@example.com",
      subscriptionActive: active,
    });
  });

  it.each([
    { said: undefined, usage: {}, plan: true },
    { said: undefined, usage: undefined, plan: undefined },
    { said: false, usage: {}, plan: false },
  ])("takes usage as a plan only when Muse says nothing itself ($said)", (row) => {
    const usage = row.usage && museAccountUsage(planUsage, "2026-10-15T12:00:00.000Z");

    const auth = museAuth(
      { state: "accountLogin", label: "me@example.com" },
      { subscriptionActive: row.said, accountUsage: usage },
    );

    expect(auth.subscriptionActive).toBe(row.plan);
  });

  it.each([
    { login: "the account the check named", label: "me@example.com", plan: true },
    { login: "an account Muse gives no email for", label: undefined, plan: false },
  ])("live usage of one account shows a plan on $login: $plan", ({ label, plan }) => {
    const checked = museAuth({ state: "accountLogin", label }, { subscriptionActive: false });

    const auth = withLivePlanUsage(checked, "metaAccount:me@example.com");

    expect(auth.subscriptionActive).toBe(plan);
  });

  it("prefers usage/refresh on experimental hosts and falls back to usage/read on older or rate-limited hosts", async () => {
    const makeHost = (
      experimentalApi: boolean,
      onRequest: (method: string) => Effect.Effect<Record<string, unknown>, MuseHostError>,
    ): Pick<MuseHost, "initialize" | "request"> => ({
      initialize: {
        serverVersion: "1.4.28",
        grantedCapabilities: [],
        experimentalApi,
        museHome: undefined,
        platformOs: "macos",
        sandboxAvailability: "available",
        sessionDurability: "ephemeral",
      },
      request: (method) => onRequest(method),
    });

    const refreshed = await Effect.runPromise(
      readMuseHostSubscriptionUsage(
        makeHost(true, (method) =>
          method === "usage/refresh"
            ? Effect.succeed({
                subscriptionActive: true,
                tierName: "Muse Code Everyday Usage",
              })
            : Effect.fail(new MuseHostError({ operation: method, detail: "unexpected" })),
        ),
        { state: "accountLogin", label: "me@example.com" },
      ),
    );
    expect(refreshed).toEqual({
      authoritativeRefresh: true,
      subscriptionActive: true,
      tierName: "Muse Code Everyday Usage",
    });

    // Older Muse (< 1.4.28) returns -32601 Method not found -> falls back silently to usage/read.
    const olderFallback = await Effect.runPromise(
      readMuseHostSubscriptionUsage(
        makeHost(true, (method) =>
          method === "usage/refresh"
            ? Effect.fail(
                new MuseHostError({ operation: method, detail: "Method not found", code: -32601 }),
              )
            : Effect.succeed({
                usage: { tier: "high", window: { usedPercent: 18, windowDurationMins: 300 } },
              }),
        ),
        { state: "accountLogin", label: "me@example.com" },
      ),
    );
    expect(olderFallback).toEqual({
      usage: { tier: "high", window: { usedPercent: 18, windowDurationMins: 300 } },
    });

    // Rate-limited usage/refresh (-32080) falls back to usage/read and preserves rate_limited error class.
    const rateLimited = await Effect.runPromise(
      readMuseHostSubscriptionUsage(
        makeHost(true, (method) =>
          method === "usage/refresh"
            ? Effect.fail(
                new MuseHostError({
                  operation: method,
                  detail: "usage/refresh is rate-limited on this host",
                  kind: "usageRefreshRateLimited",
                  code: -32080,
                  retryable: true,
                }),
              )
            : Effect.succeed({}),
        ),
        { state: "accountLogin", label: "me@example.com" },
      ),
    );
    expect(rateLimited).toEqual({ refreshErrorKind: "rate_limited" });
  });

  it("reconciles live usage/changed updates with probes without losing tierName or overwriting newer readings", () => {
    const base = (overrides: {
      checkedAt?: ServerProvider["checkedAt"];
      auth?: ServerProvider["auth"];
      accountUsage?: ServerProvider["accountUsage"];
    }): ServerProvider => ({
      instanceId: ProviderInstanceId.make("muse"),
      driver: ProviderDriverKind.make("muse"),
      enabled: true,
      installed: true,
      version: "1.4.28",
      status: "ready",
      auth: overrides.auth ?? {
        status: "authenticated",
        type: "metaAccount",
        label: "Muse Code Everyday Usage",
        email: "me@example.com",
      },
      checkedAt: overrides.checkedAt ?? "2026-10-15T12:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
      slashSkills: false,
      ...(overrides.accountUsage ? { accountUsage: overrides.accountUsage } : {}),
    });

    const liveUsage = museAccountUsage(
      {
        observedAtMs: Date.parse("2026-10-15T12:01:00.000Z"),
        tier: "27681393394859588",
        window: { usedPercent: 35, windowDurationMins: 300 },
      },
      "2026-10-15T12:01:00.000Z",
    )!;
    const probeUsage = museAccountUsage(
      {
        observedAtMs: Date.parse("2026-10-15T12:00:00.000Z"),
        tier: "27681393394859588",
        window: { usedPercent: 20, windowDurationMins: 300 },
      },
      "2026-10-15T12:00:00.000Z",
      { tierName: "Muse Code Everyday Usage" },
    )!;

    // Live usage/changed newer than probe wins AND inherits tierName from probe.
    const mergedLive = reconcileMuseSnapshotAccountUsage(
      base({ accountUsage: liveUsage }),
      base({ accountUsage: probeUsage }),
      { subscriptionActive: true, authoritativeRefresh: true },
    );
    expect(mergedLive.accountUsage?.limits[0]?.primary?.usedPercent).toBe(35);
    expect(mergedLive.accountUsage?.limits[0]?.planType).toBe("Muse Code Everyday Usage");

    // In-flight live usage/changed newer than an authoritative empty refresh stays intact and drops the notice.
    const liveOverEmpty = reconcileMuseSnapshotAccountUsage(
      base({ accountUsage: liveUsage }),
      base({
        checkedAt: "2026-10-15T12:00:00.000Z",
        auth: {
          status: "authenticated",
          type: "metaAccount",
          label: "Muse Code Everyday Usage",
          email: "me@example.com",
          capabilities: {
            usage: { status: "unavailable", detail: "No usage recorded yet in this window." },
          },
        },
      }),
      { subscriptionActive: true, authoritativeRefresh: true },
    );
    expect(liveOverEmpty.accountUsage?.limits[0]?.primary?.usedPercent).toBe(35);
    expect(liveOverEmpty.auth.capabilities?.usage).toBeUndefined();

    // Authoritative empty refresh AFTER window reset clears stale earlier usage.
    const clearedAfterReset = reconcileMuseSnapshotAccountUsage(
      base({ accountUsage: probeUsage }),
      base({
        checkedAt: "2026-10-15T13:00:00.000Z",
        auth: {
          status: "authenticated",
          type: "metaAccount",
          label: "Muse Code Everyday Usage",
          email: "me@example.com",
          capabilities: {
            usage: { status: "unavailable", detail: "No usage recorded yet in this window." },
          },
        },
      }),
      { subscriptionActive: true, authoritativeRefresh: true },
    );
    expect(clearedAfterReset.accountUsage).toBeUndefined();

    // Explicit subscriptionActive: false (pay-as-you-go) drops old subscription usage.
    const payg = reconcileMuseSnapshotAccountUsage(
      base({ accountUsage: probeUsage }),
      base({ checkedAt: "2026-10-15T13:00:00.000Z" }),
      { subscriptionActive: false, authoritativeRefresh: true },
    );
    expect(payg.accountUsage).toBeUndefined();

    // Non-authoritative fallback (e.g. -32601 -> empty usage/read) never clears valid usage
    // even if the account was previously known to have subscriptionActive: true.
    const fallbackPreserves = reconcileMuseSnapshotAccountUsage(
      base({ accountUsage: probeUsage }),
      base({ checkedAt: "2026-10-15T13:00:00.000Z" }),
      { subscriptionActive: undefined, authoritativeRefresh: false },
    );
    expect(fallbackPreserves.accountUsage?.limits[0]?.primary?.usedPercent).toBe(20);

    // Email-less Meta accounts cannot prove same-account identity and never reuse previous usage.
    const emailLessSwitch = reconcileMuseSnapshotAccountUsage(
      base({
        accountUsage: probeUsage,
        auth: { status: "authenticated", type: "metaAccount", label: "Account A" },
      }),
      base({
        checkedAt: "2026-10-15T13:00:00.000Z",
        auth: {
          status: "authenticated",
          type: "metaAccount",
          label: "Account B",
          capabilities: { usage: { status: "unavailable", reason: "rate_limited" } },
        },
      }),
      { subscriptionActive: true, authoritativeRefresh: true },
    );
    expect(emailLessSwitch.accountUsage).toBeUndefined();
  });
});
