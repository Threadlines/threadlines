import { describe, expect, it } from "vite-plus/test";

import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderAccountUsage,
} from "@threadlines/contracts";

import {
  mergeCodexAccountUsageRateLimits,
  reconcileCodexSnapshotAccountUsage,
} from "./CodexProvider.ts";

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

  it("creates a fresh snapshot when no usage exists yet", () => {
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
          secondary: { usedPercent: 50, remainingPercent: 50, resetsAt: 1_782_500_000 },
        },
        currentUsage.limits[1]!,
      ],
    });
  });

  it("merges id-less updates into the primary limit", () => {
    const next = mergeCodexAccountUsageRateLimits(
      currentUsage,
      { secondary: { usedPercent: 61 } },
      checkedAt,
    );
    expect(next?.limits[0]?.secondary).toEqual({ usedPercent: 61, remainingPercent: 39 });
    expect(next?.limits[0]?.primary).toEqual(currentUsage.limits[0]?.primary);
    expect(next?.limits[1]).toEqual(currentUsage.limits[1]);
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
