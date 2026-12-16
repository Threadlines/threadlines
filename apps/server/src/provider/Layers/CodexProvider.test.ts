import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  CodexSettings,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  ServerProviderAccountUsage,
} from "@threadlines/contracts";
import { selectUsageAccount } from "@threadlines/shared/usageAccountSelection";

import {
  checkCodexProviderStatus,
  type CodexAppServerProviderSnapshot,
  type CodexWorkspaceMemory,
  codexWorkspacesFromSessions,
  mergeCodexAccountUsageRateLimits,
  reconcileCodexSnapshotAccountUsage,
} from "./CodexProvider.ts";

const defaultCodexSettings = Schema.decodeSync(CodexSettings)({});
const decodeAccountUsage = Schema.decodeUnknownSync(ServerProviderAccountUsage);

describe("codexWorkspacesFromSessions", () => {
  it("includes other logins only with explicit support and marks one workspace current", () => {
    const sessions = [
      {
        sessionId: "other",
        isActive: false,
        lastUsedAt: 1,
        email: " other@example.com ",
        selectedWorkspaceAccountId: "same",
        workspaces: [
          { accountId: "same" },
          { accountId: "blocked", canAccessWithSession: false },
          { accountId: "gone", isDeactivated: true },
          { accountId: "gov", isFedrampCompliantWorkspace: true },
        ],
      },
      {
        sessionId: "active",
        isActive: false,
        lastUsedAt: 2,
        displayName: "Work",
        selectedWorkspaceAccountId: "same",
        workspaces: [{ accountId: "same", isFedrampCompliantWorkspace: true }],
      },
      {
        sessionId: "unnamed",
        isActive: false,
        lastUsedAt: 3,
        selectedWorkspaceAccountId: "blocked",
        workspaces: [{ accountId: "blocked", canAccessWithSession: false }, { accountId: "other" }],
      },
    ];
    const list = { activeSessionId: "active", sessions };
    const legacy = [{ id: "same", current: true }];
    expect(codexWorkspacesFromSessions(list)).toEqual(legacy);
    expect(
      codexWorkspacesFromSessions({ ...list, supportsChatgptAccountSwitching: false }),
    ).toEqual(legacy);
    expect(codexWorkspacesFromSessions({ ...list, supportsChatgptAccountSwitching: true })).toEqual(
      [
        { id: "same", sessionId: "other", loginLabel: "other@example.com", current: false },
        { id: "same", sessionId: "active", loginLabel: "Work", current: true },
        { id: "other", sessionId: "unnamed", loginLabel: "Account 3", current: false },
      ],
    );
  });

  it("keeps the current workspace and only offers workspaces this session can use", () => {
    expect(
      codexWorkspacesFromSessions({
        sessions: [
          {
            sessionId: "active",
            isActive: true,
            lastUsedAt: 1,
            selectedWorkspaceAccountId: "current",
            workspaces: [
              { accountId: "current", isDeactivated: true, canAccessWithSession: false },
              { accountId: "removed", isDeactivated: true },
              { accountId: "blocked", canAccessWithSession: false },
              { accountId: "government", isFedrampCompliantWorkspace: true },
              { accountId: "legacy" },
              { accountId: "unspecified", canAccessWithSession: null },
              { accountId: "available", canAccessWithSession: true, name: " Work " },
            ],
          },
        ],
      }),
    ).toEqual([
      { id: "current", current: true },
      { id: "legacy", current: false },
      { id: "unspecified", current: false },
      { id: "available", name: "Work", current: false },
    ]);
  });
});

it("keeps saved logins through a failed workspace read after switching accounts", async () => {
  const memory: CodexWorkspaceMemory = {};
  const routing = {
    chatgptAccountId: "shared",
    backendOrigin: "https://chatgpt.com",
    accountRoutingOverride: "NO_CONSTRAINT",
  } as const;
  const check = (
    email: string,
    accountSessions?: CodexAppServerProviderSnapshot["accountSessions"],
    workspaceRouting: typeof routing | null = routing,
  ) => {
    const snapshot: CodexAppServerProviderSnapshot = {
      version: "0.178.0",
      account: {
        account: { type: "chatgpt", email, planType: "pro" },
        requiresOpenaiAuth: false,
        workspaceRouting,
      },
      ...(accountSessions ? { accountSessions } : {}),
      models: [],
      skills: [],
    };
    return Effect.runPromise(
      checkCodexProviderStatus(
        defaultCodexSettings,
        () => Effect.succeed(snapshot),
        process.env,
        memory,
      ).pipe(Effect.provide(NodeServices.layer)),
    );
  };

  const sessions = ["one", "two"].map((sessionId) => ({
    sessionId,
    email: sessionId + "@example.com",
    isActive: sessionId === "one",
    lastUsedAt: 1,
    selectedWorkspaceAccountId: "shared",
    workspaces: [{ accountId: "shared" }],
  }));
  await check("one@example.com", {
    sessions: [
      ...sessions,
      {
        sessionId: "unnamed",
        displayName: "unrelated@example.com",
        isActive: false,
        lastUsedAt: 1,
        workspaces: [],
      },
    ],
    supportsChatgptAccountSwitching: true,
  });
  for (const route of [routing, null]) {
    const { auth } = await check("two@example.com", undefined, route);
    expect(auth.supportsChatgptAccountSwitching).toBe(true);
    expect(auth.workspaces).toMatchObject([
      { sessionId: "one", current: false },
      { sessionId: "two", current: true },
    ]);
  }
  const { auth } = await check("unrelated@example.com");
  expect(auth.supportsChatgptAccountSwitching).toBeUndefined();
  expect(auth.workspaces).toBeUndefined();
  expect(memory.last).toBeUndefined();
});

describe("mergeCodexAccountUsageRateLimits", () => {
  const checkedAt = "2026-07-09T00:00:00.000Z";
  const currentUsage: ServerProviderAccountUsage = {
    source: "codex-rate-limits",
    checkedAt: "2026-07-08T23:00:00.000Z",
    primaryLimitId: "codex",
    limits: [
      {
        limitId: "codex",
        limitName: "Codex",
        primary: { usedPercent: 20, remainingPercent: 80, resetsAt: 1_782_000_000 },
        secondary: { usedPercent: 50, remainingPercent: 50, resetsAt: 1_782_500_000 },
      },
      {
        limitId: "gpt",
        primary: { usedPercent: 5, remainingPercent: 95 },
      },
    ],
  };

  it("can display a first notification while waiting for a full plan reading", () => {
    expect(
      mergeCodexAccountUsageRateLimits(
        undefined,
        {
          limitId: "codex",
          primary: { usedPercent: 33, resetsAt: 1_783_000_000, windowDurationMins: 300 },
        },
        checkedAt,
      ),
    ).toEqual({
      source: "codex-rate-limits",
      checkedAt,
      pendingPlanRead: true,
      primaryLimitId: "codex",
      limits: [
        {
          limitId: "codex",
          primary: {
            usedPercent: 33,
            remainingPercent: 67,
            resetsAt: 1_783_000_000,
            windowDurationMins: 300,
          },
        },
      ],
    });
  });

  it("merges a sparse window update into the matching limit", () => {
    const next = mergeCodexAccountUsageRateLimits(
      currentUsage,
      {
        limitId: "codex",
        primary: { usedPercent: 42, resetsAt: 1_783_100_000 },
      },
      checkedAt,
    );
    expect(next).toEqual({
      ...currentUsage,
      checkedAt,
      limits: [
        {
          limitId: "codex",
          limitName: "Codex",
          primary: { usedPercent: 42, remainingPercent: 58, resetsAt: 1_783_100_000 },
          secondary: { ...currentUsage.limits[0]?.secondary, checkedAt: currentUsage.checkedAt },
        },
        {
          limitId: "gpt",
          primary: { ...currentUsage.limits[1]?.primary, checkedAt: currentUsage.checkedAt },
        },
      ],
    });
  });

  it("keeps a 15-minute-old week ineligible until the week itself is refreshed", () => {
    const nowMs = Date.parse(checkedAt);
    const earlier = new Date(nowMs - 15 * 60_000).toISOString();
    const instanceId = ProviderInstanceId.make("codex");
    const primary = { usedPercent: 20, resetsAt: nowMs / 1000 + 3600, windowDurationMins: 300 };
    const secondary = {
      usedPercent: 95,
      resetsAt: nowMs / 1000 + 7200,
      windowDurationMins: 10_080,
    };
    const previous: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: earlier,
      primaryLimitId: "codex",
      limits: [{ limitId: "codex", secondary: { ...secondary, remainingPercent: 5 } }],
    };
    function route(accountUsage: ServerProviderAccountUsage | undefined) {
      return selectUsageAccount({
        nowMs,
        accounts: [{ instanceId, capPercent: 90 }],
        selection: { instanceId, model: "gpt" },
        runtimeMode: "approval-required",
        providers: [
          {
            instanceId,
            driver: ProviderDriverKind.make("codex"),
            continuation: { groupKey: "shared" },
            installed: true,
            enabled: true,
            version: null,
            status: "ready",
            auth: { status: "authenticated", type: "chatgpt", email: "test@example.invalid" },
            checkedAt,
            accountUsage,
            models: [{ name: "GPT", slug: "gpt", isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
          },
        ],
      });
    }
    const sessionOnly = mergeCodexAccountUsageRateLimits(previous, { primary }, checkedAt);
    expect(route(sessionOnly)).toEqual({
      kind: "unavailable",
      reason: "usage_stale",
      hasStaleUsage: true,
    });
    expect(sessionOnly?.limits[0]?.secondary?.checkedAt).toBe(earlier);
    const refreshed = mergeCodexAccountUsageRateLimits(sessionOnly, { secondary }, checkedAt);
    expect(route(refreshed)).toEqual({ kind: "selected", instanceId });
    expect(previous.limits[0]?.secondary?.checkedAt).toBeUndefined();
  });

  it("preserves original window times on untouched limits and across successive notifications", () => {
    const older = "2026-07-08T22:00:00.000Z";
    const previous: ServerProviderAccountUsage = {
      ...currentUsage,
      limits: [
        {
          limitId: "codex",
          primary: { usedPercent: 20, remainingPercent: 80 },
          secondary: { usedPercent: 30, remainingPercent: 70, checkedAt: older },
          scoped: [
            { scopeLabel: "GPT", usedPercent: 20, remainingPercent: 80 },
            { scopeLabel: "Other", usedPercent: 15, remainingPercent: 85, checkedAt: older },
          ],
        },
      ],
    };
    const appended = mergeCodexAccountUsageRateLimits(
      previous,
      {
        limitId: "new",
        primary: { usedPercent: 15 },
      },
      checkedAt,
    );
    const retained = appended?.limits[0];
    expect(retained?.primary?.checkedAt).toBe(previous.checkedAt);
    expect(retained?.secondary?.checkedAt).toBe(older);
    expect(retained?.scoped?.map((window) => window.checkedAt)).toEqual([
      previous.checkedAt,
      older,
    ]);
    const next = mergeCodexAccountUsageRateLimits(
      appended,
      {
        limitId: "codex",
        primary: { usedPercent: 40 },
      },
      "2026-07-09T00:01:00.000Z",
    );
    expect(next?.limits[0]?.secondary).toEqual(retained?.secondary);
    expect(next?.limits[0]?.scoped).toEqual(retained?.scoped);
    expect(next?.limits[1]?.primary?.checkedAt).toBe(checkedAt);
  });

  it("merges id-less updates into the primary limit", () => {
    const next = mergeCodexAccountUsageRateLimits(
      currentUsage,
      { secondary: { usedPercent: 61 } },
      checkedAt,
    );
    expect(next?.limits[0]?.secondary).toEqual({ usedPercent: 61, remainingPercent: 39 });
    expect(next?.limits[0]?.primary).toEqual({
      ...currentUsage.limits[0]?.primary,
      checkedAt: currentUsage.checkedAt,
    });
    expect(next?.limits[1]).toEqual({
      limitId: "gpt",
      primary: { ...currentUsage.limits[1]?.primary, checkedAt: currentUsage.checkedAt },
    });
  });

  it("appends updates that reference a limit not seen before", () => {
    const next = mergeCodexAccountUsageRateLimits(
      currentUsage,
      { limitId: "new-limit", primary: { usedPercent: 1 } },
      checkedAt,
    );
    expect(next?.limits).toHaveLength(3);
    expect(next?.limits[2]).toEqual({
      limitId: "new-limit",
      primary: { usedPercent: 1, remainingPercent: 99 },
    });
  });

  it("returns undefined when the notification carries nothing usable", () => {
    expect(mergeCodexAccountUsageRateLimits(currentUsage, {}, checkedAt)).toBeUndefined();
  });

  it("keeps monthly spend for custom providers and gateways without a ChatGPT plan", () => {
    for (const planType of [null, "unknown"]) {
      const usage = mergeCodexAccountUsageRateLimits(
        undefined,
        {
          limitId: "gateway",
          planType,
          spendControlReached: true,
          individualLimit: {
            limit: "25",
            used: "25",
            unit: "usd",
            remainingPercent: 0,
            resetsAt: 1_800_086_400,
          },
        },
        checkedAt,
      );
      expect(usage?.limits[0]?.individualLimit).toEqual({
        limit: "$25.00",
        used: "$25.00",
        remainingPercent: 0,
        resetsAt: 1_800_086_400,
        reached: true,
        checkedAt,
      });
    }
  });

  it("formats spend controls by unit, handles unlimited caps, and inherits enterprise plan on sparse updates", () => {
    const initial: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-07-08T23:00:00.000Z",
      primaryLimitId: "codex",
      limits: [
        {
          limitId: "codex",
          planType: "ent26",
          primary: { usedPercent: 10, remainingPercent: 90 },
        },
      ],
    };

    // Sparse update omits planType but inherits ent26 from the existing limit.
    const withUsd = mergeCodexAccountUsageRateLimits(
      initial,
      {
        limitId: "codex",
        individualLimit: {
          limit: "100",
          used: "12.5",
          remainingPercent: 88,
          resetsAt: 1_800_086_400,
          unit: "usd",
        },
      },
      checkedAt,
    );
    expect(withUsd?.limits[0]?.individualLimit).toEqual({
      limit: "$100.00",
      used: "$12.50",
      remainingPercent: 88,
      resetsAt: 1_800_086_400,
      checkedAt,
    });

    // Credit unit + unlimited cap forces remainingPercent: 100 and unlimited: true.
    const withUnlimitedCredits = mergeCodexAccountUsageRateLimits(
      initial,
      {
        limitId: "codex",
        planType: "self_serve_business_usage_based",
        individualLimit: {
          limit: "unlimited",
          used: "42",
          remainingPercent: 0,
          resetsAt: 1_800_086_400,
          unit: "credit",
        },
      },
      checkedAt,
    );
    expect(withUnlimitedCredits?.limits[0]?.individualLimit).toEqual({
      limit: "unlimited",
      used: "42 credits",
      remainingPercent: 100,
      resetsAt: 1_800_086_400,
      unlimited: true,
      checkedAt,
    });
  });

  it("tracks spendControlReached across sparse updates and pins timestamps on unrelated window updates", () => {
    const initial: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-07-08T23:00:00.000Z",
      primaryLimitId: "codex",
      limits: [
        {
          limitId: "codex",
          planType: "enterprise",
          spendControlReached: true,
          individualLimit: {
            limit: "$100.00",
            used: "$100.00",
            remainingPercent: 0,
            resetsAt: 1_800_086_400,
            reached: true,
          },
          primary: { usedPercent: 20, remainingPercent: 80 },
        },
      ],
    };

    // An unrelated sparse update with spendControlReached: null keeps prior true
    // and pins the spend-control timestamps to the earlier probe time.
    const afterUnrelated = mergeCodexAccountUsageRateLimits(
      initial,
      {
        limitId: "codex",
        primary: { usedPercent: 35 },
        spendControlReached: null,
      },
      "2026-07-08T23:30:00.000Z",
    )!;
    expect(afterUnrelated.limits[0]?.spendControlReached).toBe(true);
    expect(afterUnrelated.limits[0]?.spendControlCheckedAt).toBe("2026-07-08T23:00:00.000Z");
    expect(afterUnrelated.limits[0]?.individualLimit?.checkedAt).toBe("2026-07-08T23:00:00.000Z");
    expect(afterUnrelated.limits[0]?.individualLimit?.reached).toBe(true);

    // An explicit spendControlReached: false updates the timestamp and clears reached.
    const afterRecovery = mergeCodexAccountUsageRateLimits(
      afterUnrelated,
      {
        limitId: "codex",
        spendControlReached: false,
      },
      "2026-07-08T23:45:00.000Z",
    )!;
    expect(afterRecovery.limits[0]?.spendControlReached).toBe(false);
    expect(afterRecovery.limits[0]?.spendControlCheckedAt).toBe("2026-07-08T23:45:00.000Z");
    expect(afterRecovery.limits[0]?.individualLimit?.reached).toBeUndefined();
    expect(afterRecovery.limits[0]?.individualLimit?.checkedAt).toBe("2026-07-08T23:00:00.000Z");

    // Updating bucket B must pin untouched bucket A's cap timestamp to the
    // earlier probe time instead of letting it float to bucket B's timestamp.
    const twoBuckets: ServerProviderAccountUsage = {
      source: "codex-rate-limits",
      checkedAt: "2026-07-08T23:00:00.000Z",
      primaryLimitId: "codex",
      limits: [
        {
          limitId: "codex",
          planType: "enterprise",
          spendControlReached: true,
          individualLimit: {
            limit: "$100.00",
            used: "$100.00",
            remainingPercent: 0,
            resetsAt: 1_800_086_400,
            reached: true,
          },
        },
        {
          limitId: "other",
          primary: { usedPercent: 10, remainingPercent: 90 },
        },
      ],
    };
    const afterOtherBucket = mergeCodexAccountUsageRateLimits(
      twoBuckets,
      { limitId: "other", primary: { usedPercent: 25 } },
      "2026-07-08T23:40:00.000Z",
    )!;
    expect(afterOtherBucket.limits[0]?.individualLimit?.checkedAt).toBe("2026-07-08T23:00:00.000Z");
    expect(afterOtherBucket.limits[0]?.spendControlCheckedAt).toBe("2026-07-08T23:00:00.000Z");
  });
});

describe("reconcileCodexSnapshotAccountUsage", () => {
  function makeProviderSnapshot(
    accountUsage: ServerProviderAccountUsage | undefined,
    email = "dev@example.com",
    checkedAt = accountUsage?.checkedAt ?? "2026-07-09T00:00:00.000Z",
  ): ServerProvider {
    return {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: "0.175.0",
      status: "ready",
      auth: { status: "authenticated", type: "chatgpt", email },
      ...(accountUsage ? { accountUsage } : {}),
      checkedAt,
      models: [],
      slashCommands: [],
      skills: [],
    };
  }

  const probeAt = "2026-07-09T00:00:00.000Z";
  const liveAt = "2026-07-09T00:00:05.000Z";
  const nowMs = Date.parse(liveAt);
  const plan = {
    limitId: "codex",
    primary: {
      usedPercent: 12,
      remainingPercent: 88,
      windowDurationMins: 300,
      resetsAt: nowMs / 1000 + 3600,
    },
    secondary: {
      usedPercent: 89,
      remainingPercent: 11,
      windowDurationMins: 10_080,
      resetsAt: nowMs / 1000 + 86_400,
    },
  };
  const probeUsage: ServerProviderAccountUsage = {
    source: "codex-rate-limits",
    checkedAt: probeAt,
    primaryLimitId: "codex",
    limits: [plan],
  };

  function route(provider: ServerProvider) {
    const { instanceId } = provider;
    return selectUsageAccount({
      nowMs,
      accounts: [{ instanceId, capPercent: 90 }],
      selection: { instanceId, model: "gpt" },
      runtimeMode: "approval-required",
      providers: [
        {
          ...provider,
          continuation: { groupKey: "shared" },
          models: [{ name: "GPT", slug: "gpt", isCustom: false, capabilities: null }],
        },
      ],
    });
  }

  it.each(["primary", "secondary"] as const)(
    "protects the cap when a newer %s update races a full probe",
    (slot) => {
      const probe = makeProviderSnapshot(probeUsage);
      const before = { ...probeUsage, checkedAt: "2026-07-08T23:45:00.000Z" };
      const updated = { ...plan[slot], usedPercent: 91, remainingPercent: 9 };
      const live = makeProviderSnapshot(
        mergeCodexAccountUsageRateLimits(before, { [slot]: updated }, liveAt),
      );
      const reconciled = reconcileCodexSnapshotAccountUsage(live, probe);
      expect(route(probe).kind).toBe("selected");
      expect(route(reconciled).kind).toBe("unavailable");
      expect(reconciled.accountUsage?.limits[0]).toEqual({
        ...plan,
        [slot]: { ...updated, checkedAt: liveAt },
      });
    },
  );

  const refusal = "workspace_member_usage_limit_reached";
  it.each([
    { limitId: "codex", withWeek: false },
    { limitId: "codex", withWeek: true },
    { limitId: "feature", withWeek: false },
  ])(
    "keeps a newer rolling refusal for $limitId with week = $withWeek",
    ({ limitId, withWeek }) => {
      const refusedAt = "2026-07-09T00:00:02.000Z";
      const live = makeProviderSnapshot(
        mergeCodexAccountUsageRateLimits(
          probeUsage,
          {
            limitId,
            rateLimitReachedType: refusal,
            ...(withWeek ? { secondary: plan.secondary } : {}),
          },
          refusedAt,
        ),
      );
      const probe = makeProviderSnapshot(probeUsage);
      const reconciled = reconcileCodexSnapshotAccountUsage(live, probe);
      expect(route(probe).kind).toBe("selected");
      expect(route(live).kind).toBe("unavailable");
      expect(route(reconciled).kind).toBe("unavailable");
      const decoded = decodeAccountUsage(reconciled.accountUsage);
      expect(decoded.limits.find((limit) => limit.limitId === limitId)).toMatchObject({
        rateLimitReachedType: refusal,
        rateLimitReachedCheckedAt: refusedAt,
      });
      const earlier = makeProviderSnapshot({
        ...probeUsage,
        checkedAt: "2026-07-09T00:00:01.000Z",
      });
      const stillBlocked = reconcileCodexSnapshotAccountUsage(
        makeProviderSnapshot(decoded),
        earlier,
      );
      expect(route(stillBlocked).kind).toBe("unavailable");
      const fresh = makeProviderSnapshot({ ...probeUsage, checkedAt: liveAt });
      expect(reconcileCodexSnapshotAccountUsage(stillBlocked, fresh)).toBe(fresh);
      expect(route(fresh).kind).toBe("selected");
    },
  );

  it.each(["codex", "feature"])(
    "does not revive an older rolling refusal when a newer window keeps %s",
    (limitId) => {
      const earlier = "2026-07-08T23:59:00.000Z";
      const previous = {
        ...probeUsage,
        checkedAt: earlier,
        limits:
          limitId === "codex"
            ? [{ ...plan, rateLimitReachedType: refusal }]
            : [plan, { limitId, rateLimitReachedType: refusal }],
      };
      const live = makeProviderSnapshot(
        mergeCodexAccountUsageRateLimits(
          previous,
          {
            limitId,
            rateLimitReachedType: null,
            spendControlReached: false,
            primary: plan.primary,
          },
          liveAt,
        ),
      );
      // A null in a sparse event and an explicit spend-control recovery do
      // not clear a different refusal. The full probe between the two can.
      expect(route(live).kind).toBe("unavailable");
      const current = live.accountUsage?.limits.find((limit) => limit.limitId === limitId);
      expect(current?.rateLimitReachedCheckedAt).toBe(earlier);
      const merged = reconcileCodexSnapshotAccountUsage(live, makeProviderSnapshot(probeUsage));
      const retained = merged.accountUsage?.limits.find((limit) => limit.limitId === limitId);
      expect(retained?.primary?.checkedAt).toBe(liveAt);
      expect(retained?.rateLimitReachedType).toBeUndefined();
      expect(retained?.rateLimitReachedCheckedAt).toBeUndefined();
      expect(route(merged).kind).toBe("selected");
    },
  );

  it("keeps a weekly reset and respects a newer session timestamp on the probe", () => {
    const expired = {
      ...plan.secondary,
      usedPercent: 100,
      remainingPercent: 0,
      resetsAt: nowMs / 1000 - 1,
    };
    const reset = { ...plan.secondary, usedPercent: 1, remainingPercent: 99 };
    const session = { ...plan.primary, checkedAt: liveAt };
    const probe = makeProviderSnapshot({
      ...probeUsage,
      limits: [{ ...plan, primary: session, secondary: expired }],
    });
    const live = makeProviderSnapshot({
      ...probeUsage,
      checkedAt: liveAt,
      limits: [
        {
          ...plan,
          primary: {
            ...plan.primary,
            usedPercent: 91,
            remainingPercent: 9,
            checkedAt: "2026-07-09T00:00:02.000Z",
          },
          secondary: reset,
        },
      ],
    });
    const reconciled = reconcileCodexSnapshotAccountUsage(live, probe);
    expect(route(probe).kind).toBe("unavailable");
    expect(route(reconciled).kind).toBe("selected");
    expect(reconciled.accountUsage?.limits[0]).toEqual({
      ...plan,
      primary: session,
      secondary: { ...reset, checkedAt: liveAt },
    });
  });

  it("keeps a newer window the probe omitted without promoting an unconfirmed plan", () => {
    const live = makeProviderSnapshot({ ...probeUsage, checkedAt: liveAt });
    const partial = makeProviderSnapshot({
      ...probeUsage,
      limits: [{ limitId: "codex", primary: plan.primary }],
    });
    const expected = { ...plan.secondary, checkedAt: liveAt };
    const merged = reconcileCodexSnapshotAccountUsage(live, partial);
    expect(merged.accountUsage?.limits[0]?.secondary).toEqual(expected);
    expect(route(merged).kind).toBe("selected");
    for (const missing of [
      makeProviderSnapshot(undefined),
      makeProviderSnapshot({ ...probeUsage, limits: [] }),
      makeProviderSnapshot({ ...probeUsage, limits: [{ limitId: "feature" }] }),
      makeProviderSnapshot({
        source: "codex-rate-limits",
        checkedAt: probeAt,
        limits: [{ limitId: "feature" }],
      }),
    ]) {
      const result = reconcileCodexSnapshotAccountUsage(live, missing);
      expect(
        result.accountUsage?.limits.find((limit) => limit.limitId === "codex")?.secondary,
      ).toEqual(expected);
      expect(result.accountUsage?.pendingPlanRead).toBe(true);
      expect(route(result).kind).toBe("unavailable");
    }
  });

  it("does not refresh an old week when a newer session survives the probe", () => {
    const staleAt = "2026-07-08T23:45:00.000Z";
    const live = makeProviderSnapshot(
      mergeCodexAccountUsageRateLimits(
        { ...probeUsage, checkedAt: staleAt },
        { primary: plan.primary },
        liveAt,
      ),
    );
    const probe = makeProviderSnapshot({
      ...probeUsage,
      limits: [{ ...plan, secondary: { ...plan.secondary, checkedAt: staleAt } }],
    });
    const reconciled = reconcileCodexSnapshotAccountUsage(live, probe);
    expect(reconciled.accountUsage?.limits[0]?.primary?.checkedAt).toBe(liveAt);
    expect(reconciled.accountUsage?.limits[0]?.secondary?.checkedAt).toBe(staleAt);
    expect(route(reconciled).kind).toBe("unavailable");
  });

  it("does not promote the first feature reading when a partial probe keeps its spend check", () => {
    const live = makeProviderSnapshot(
      mergeCodexAccountUsageRateLimits(
        undefined,
        {
          limitId: "feature",
          spendControlReached: false,
          secondary: { usedPercent: 8, windowDurationMins: 10080, resetsAt: 1783555200 },
        },
        "2026-07-09T00:00:05Z",
      ),
    );
    const partial = makeProviderSnapshot({
      source: "codex-rate-limits",
      checkedAt: "2026-07-09T00:00:00Z",
      limits: [
        {
          limitId: "feature",
          secondary: {
            usedPercent: 8,
            remainingPercent: 92,
            windowDurationMins: 10080,
            resetsAt: 1783555200,
          },
        },
      ],
    });
    expect(reconcileCodexSnapshotAccountUsage(live, partial).accountUsage?.pendingPlanRead).toBe(
      true,
    );
    const full = makeProviderSnapshot({ ...partial.accountUsage!, primaryLimitId: "feature" });
    expect(
      reconcileCodexSnapshotAccountUsage(live, full).accountUsage?.pendingPlanRead,
    ).toBeUndefined();
  });

  it("keeps a live spend-control block when an older probe returns empty limits or omits the limit ID", () => {
    const live = makeProviderSnapshot({
      source: "codex-rate-limits",
      checkedAt: "2026-07-09T00:00:02.000Z",
      primaryLimitId: "codex",
      limits: [
        {
          limitId: "codex",
          spendControlReached: true,
          spendControlCheckedAt: "2026-07-09T00:00:02.000Z",
        },
      ],
    });
    const probeWithEmptyLimits = makeProviderSnapshot({
      source: "codex-rate-limits",
      checkedAt: "2026-07-09T00:00:00.000Z",
      limits: [],
    });
    const reconciledEmpty = reconcileCodexSnapshotAccountUsage(live, probeWithEmptyLimits);
    expect(reconciledEmpty.accountUsage?.limits).toEqual(live.accountUsage?.limits);

    const probeWithoutUsage = makeProviderSnapshot(
      undefined,
      "dev@example.com",
      "2026-07-09T00:00:00.000Z",
    );
    const reconciledUndefined = reconcileCodexSnapshotAccountUsage(live, probeWithoutUsage);
    expect(reconciledUndefined.accountUsage?.limits).toEqual(live.accountUsage?.limits);

    // A probe without a selected workspace cannot inherit another workspace's spend controls.
    const personal = {
      ...live,
      auth: { ...live.auth, workspaces: [{ id: "personal", current: true }] },
    };
    expect(reconcileCodexSnapshotAccountUsage(personal, probeWithoutUsage)).toBe(probeWithoutUsage);
  });

  it("keeps a live spend-control block that arrived while an older probe was in flight", () => {
    const live = makeProviderSnapshot({
      source: "codex-rate-limits",
      checkedAt: "2026-07-09T00:00:02.000Z",
      primaryLimitId: "codex",
      limits: [
        {
          limitId: "codex",
          planType: "enterprise",
          spendControlReached: true,
          spendControlCheckedAt: "2026-07-09T00:00:02.000Z",
          individualLimit: {
            limit: "$100.00",
            used: "$100.00",
            remainingPercent: 0,
            resetsAt: 1_800_086_400,
            reached: true,
            checkedAt: "2026-07-09T00:00:02.000Z",
          },
        },
      ],
    });
    const staleProbe = makeProviderSnapshot({
      source: "codex-rate-limits",
      checkedAt: "2026-07-09T00:00:00.000Z",
      primaryLimitId: "codex",
      limits: [
        {
          limitId: "codex",
          planType: "enterprise",
          spendControlReached: false,
          individualLimit: {
            limit: "$100.00",
            used: "$80.00",
            remainingPercent: 20,
            resetsAt: 1_800_086_400,
          },
        },
      ],
    });

    const reconciled = reconcileCodexSnapshotAccountUsage(live, staleProbe);
    expect(reconciled.accountUsage?.limits[0]?.spendControlReached).toBe(true);
    expect(reconciled.accountUsage?.limits[0]?.individualLimit?.reached).toBe(true);
    expect(reconciled.accountUsage?.limits[0]?.individualLimit?.used).toBe("$100.00");
  });

  it("keeps a live spend-control recovery that arrived while an older probe was in flight", () => {
    const liveRecovered = makeProviderSnapshot({
      source: "codex-rate-limits",
      checkedAt: "2026-07-09T00:00:05.000Z",
      primaryLimitId: "codex",
      limits: [
        {
          limitId: "codex",
          planType: "enterprise",
          spendControlReached: false,
          spendControlCheckedAt: "2026-07-09T00:00:05.000Z",
          individualLimit: {
            limit: "$100.00",
            used: "$100.00",
            remainingPercent: 0,
            resetsAt: 1_800_086_400,
            checkedAt: "2026-07-08T23:55:00.000Z",
          },
        },
      ],
    });
    const staleBlockedProbe = makeProviderSnapshot({
      source: "codex-rate-limits",
      checkedAt: "2026-07-09T00:00:00.000Z",
      primaryLimitId: "codex",
      limits: [
        {
          limitId: "codex",
          planType: "enterprise",
          spendControlReached: true,
          individualLimit: {
            limit: "$100.00",
            used: "$100.00",
            remainingPercent: 0,
            resetsAt: 1_800_086_400,
            reached: true,
          },
        },
      ],
    });

    const reconciled = reconcileCodexSnapshotAccountUsage(liveRecovered, staleBlockedProbe);
    expect(reconciled.accountUsage?.limits[0]?.spendControlReached).toBe(false);
    expect(reconciled.accountUsage?.limits[0]?.spendControlCheckedAt).toBe(
      "2026-07-09T00:00:05.000Z",
    );
    expect(reconciled.accountUsage?.limits[0]?.individualLimit?.reached).toBeUndefined();

    // A different account must not inherit the previous account's spend-control state.
    const otherAccountProbe = makeProviderSnapshot(
      staleBlockedProbe.accountUsage!,
      "other@example.com",
    );
    expect(
      reconcileCodexSnapshotAccountUsage(liveRecovered, otherAccountProbe).accountUsage?.limits[0]
        ?.spendControlReached,
    ).toBe(true);
  });
});
