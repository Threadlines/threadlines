import {
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageBucket,
  type UsageByProject,
  type UsageDay,
  type UsageProviderKind,
  type UsageSummary,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  filterSummaryWindow,
  mergeUsage,
  mergeUsageProjects,
  NO_PROJECT_KEY,
  sumProjectPeriods,
  sumUsagePeriods,
  type EnvironmentUsage,
} from "./usageMerge.ts";

function bucket(overrides: Partial<UsageBucket> = {}): UsageBucket {
  return {
    day: "2026-08-07" as UsageDay,
    provider: "claude",
    model: "claude-fable-5",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    costUsd: 10,
    cacheSavingsUsd: 2,
    costSource: "modelPriced",
    records: 5,
    unpricedRecords: 0,
    sessions: 1,
    ...overrides,
  };
}

interface SourceSpec {
  readonly provider: UsageProviderKind;
  readonly hostId: string;
  readonly homePath: string;
  readonly volumeId?: string;
  readonly distinctSessions?: number;
  readonly lastScannedAt?: string;
  readonly status?: "ok" | "failed";
}

function summary(
  buckets: readonly UsageBucket[],
  sources: readonly SourceSpec[],
  contractVersion: number = USAGE_CONTRACT_VERSION,
): UsageSummary {
  return {
    contractVersion,
    readAt: "2026-08-07T00:00:00.000Z",
    timeZone: "UTC",
    sinceDay: "2026-08-01" as UsageDay,
    untilDay: "2026-08-31" as UsageDay,
    buckets,
    sources: sources.map((source) => ({
      fingerprint: {
        hostId: source.hostId,
        provider: source.provider,
        resolvedHomePath: source.homePath,
        volumeId: source.volumeId ?? `vol-${source.hostId}`,
      },
      status: source.status ?? "ok",
      lastScannedAt: source.lastScannedAt ?? "2026-08-07T00:00:00.000Z",
      scannedFiles: 1,
      skippedFiles: 0,
      distinctSessions: source.distinctSessions ?? 1,
      message: null,
    })),
    pricing: { status: "fresh", source: "litellm", fetchedAt: null, knownModels: 10 },
    scanDurationMs: 1,
  };
}

function environment(id: string, usageSummary: UsageSummary): EnvironmentUsage {
  return { environmentId: id as EnvironmentId, label: id, summary: usageSummary };
}

const claudeSource = (hostId: string): SourceSpec => ({
  provider: "claude",
  hostId,
  homePath: "/Users/will/.claude/projects",
});

describe("mergeUsage", () => {
  it("counts a directory once when two environments on one machine scan it", () => {
    // Worktree servers resolve the same provider home; summing both would
    // double every token on that machine.
    const merged = mergeUsage(
      [
        environment("env-a", summary([bucket()], [claudeSource("mac")])),
        environment("env-b", summary([bucket()], [claudeSource("mac")])),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(10);
    expect(merged.sessions).toBe(1);
    expect(merged.contributingEnvironments).toEqual(["env-a"]);
    expect(merged.environments).toMatchObject([{ environmentId: "env-a", tokenShare: 1 }]);
    expect(merged.duplicateSources).toEqual(["env-b: /Users/will/.claude/projects"]);
  });

  it("keeps two machines apart when hostname and home path collide", () => {
    // Every Mac with the default computer name resolves the same path, so only
    // the filesystem identity can tell them apart.
    const merged = mergeUsage(
      [
        environment(
          "env-a",
          summary([bucket()], [{ ...claudeSource("macbook-pro"), volumeId: "1:2" }]),
        ),
        environment(
          "env-b",
          summary([bucket()], [{ ...claudeSource("macbook-pro"), volumeId: "3:4" }]),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(20);
    expect(merged.duplicateSources).toEqual([]);
  });

  it("drops only the duplicated provider, not the whole environment", () => {
    const merged = mergeUsage(
      [
        environment("env-a", summary([bucket()], [claudeSource("mac")])),
        environment(
          "env-b",
          summary(
            [bucket(), bucket({ provider: "codex", model: "gpt-5.6-sol", costUsd: 3 })],
            [claudeSource("mac"), { provider: "codex", hostId: "mac", homePath: "/x/.codex" }],
          ),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(13);
    expect(merged.providers.map((provider) => provider.provider)).toEqual(["claude", "codex"]);
  });

  it("counts a shared source once when environments share only some of a provider's", () => {
    // Both servers read the terminal's OpenCode database; one also reads an
    // account's own. Buckets name their source, so only the shared one drops.
    const shared: SourceSpec = { provider: "opencode", hostId: "mac", homePath: "/d/opencode.db" };
    const account: SourceSpec = { provider: "opencode", hostId: "mac", homePath: "/a/opencode.db" };
    const openCode = (source: number, costUsd: number) =>
      bucket({ provider: "opencode", model: "opencode/big-pickle", costUsd, source });
    const merged = mergeUsage(
      [
        environment("env-a", summary([openCode(0, 5)], [shared])),
        environment("env-b", summary([openCode(0, 5), openCode(1, 2)], [shared, account])),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(7);
  });

  it("lets another environment's read count when one could not read the source", () => {
    const merged = mergeUsage(
      [
        environment("env-a", summary([], [{ ...claudeSource("mac"), status: "failed" }])),
        environment("env-b", summary([bucket({ source: 0 })], [claudeSource("mac")])),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(10);
    expect(merged.duplicateSources).toEqual([]);
  });

  it("counts a shared directory from the environment that read the most days", () => {
    const whole = summary([bucket()], [claudeSource("mac")]);
    const cutShort = { ...whole, sinceDay: "2026-08-20" as UsageDay, buckets: [] };
    const environments = [environment("env-a", cutShort), environment("env-b", whole)];
    expect(mergeUsage(environments, USAGE_CONTRACT_VERSION).costUsd).toBe(10);

    const narrowed = environments.map((entry) => ({
      ...entry,
      summary: filterSummaryWindow(
        entry.summary,
        "2026-08-05" as UsageDay,
        "2026-08-31" as UsageDay,
      ),
    }));
    expect(mergeUsage(narrowed, USAGE_CONTRACT_VERSION).costUsd).toBe(10);
  });

  it("excludes an environment on an older contract instead of failing", () => {
    const merged = mergeUsage(
      [
        environment("env-a", summary([bucket()], [claudeSource("mac")])),
        environment(
          "env-b",
          summary([bucket()], [claudeSource("windows")], USAGE_CONTRACT_VERSION - 1),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.costUsd).toBe(10);
    expect(merged.staleEnvironments).toEqual(["env-b"]);
  });

  it("keeps each day's models apart, with every token kind", () => {
    const merged = mergeUsage(
      [
        environment(
          "env-a",
          summary(
            [
              bucket(),
              bucket({ model: "claude-haiku-4-5", costUsd: 1 }),
              bucket({ day: "2026-08-08" as UsageDay, costUsd: 3 }),
            ],
            [claudeSource("mac")],
          ),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );

    const [first, second] = merged.daily;
    expect([...(first?.byModel.keys() ?? [])]).toEqual([
      "claude claude-fable-5",
      "claude claude-haiku-4-5",
    ]);
    expect(first?.byModel.get("claude claude-haiku-4-5")).toMatchObject({
      costUsd: 1,
      cachedInputTokens: 1000,
      totalTokens: 1160,
      records: 5,
    });
    expect([...(second?.byModel.keys() ?? [])]).toEqual(["claude claude-fable-5"]);
    expect(merged.models.find((model) => model.model === "claude-fable-5")).toMatchObject({
      key: "claude claude-fable-5",
      costUsd: 13,
      cachedInputTokens: 2000,
      outputTokens: 100,
      totalTokens: 2320,
    });
  });

  it("merges hours across environments and names one whose server reports none", () => {
    const hourStartMs = Date.parse("2026-08-07T14:00:00Z");
    const hour = {
      hourStartMs,
      provider: "claude" as const,
      model: "claude-fable-5",
      totals: bucket().totals,
      costUsd: 2,
      records: 1,
    };
    const merged = mergeUsage(
      [
        environment("env-a", {
          ...summary([bucket()], [claudeSource("mac")]),
          hourlyBuckets: [hour],
        }),
        environment("env-b", {
          ...summary([bucket()], [claudeSource("windows")]),
          hourlyBuckets: [hour],
        }),
        // An older server: its days count, its hours are unknown rather than zero.
        environment("env-c", summary([bucket()], [claudeSource("linux")])),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(
      merged.hourly.map((entry) => [entry.hourStartMs, entry.totalTokens, entry.costUsd]),
    ).toEqual([[hourStartMs, 2320, 4]]);
    expect(merged.hourlyMissingEnvironments).toEqual(["env-c"]);
    expect(merged.totalTokens).toBe(3480);
    expect(sumUsagePeriods(merged.hourly).models).toEqual([
      expect.objectContaining({ key: "claude claude-fable-5", totalTokens: 2320, tokenShare: 1 }),
    ]);
  });

  it("totals tokens without adding reasoning on top of output", () => {
    const merged = mergeUsage(
      [
        environment(
          "env-a",
          summary(
            [
              bucket({
                totals: {
                  uncachedInputTokens: 1,
                  cachedInputTokens: 2,
                  cacheCreationTokens: 3,
                  outputTokens: 4,
                  reasoningTokens: 2,
                },
              }),
            ],
            [claudeSource("mac")],
          ),
        ),
      ],
      USAGE_CONTRACT_VERSION,
    );

    expect(merged.totalTokens).toBe(10);
    expect(merged.reasoningTokens).toBe(2);
  });
});

describe("mergeUsageProjects", () => {
  const cell = (day: string, source: number, project?: number) => {
    const { totals, costUsd, records } = bucket();
    return {
      day: day as UsageDay,
      source,
      totals,
      costUsd,
      records,
      ...(project === undefined ? {} : { project }),
    };
  };
  const withProjects = (
    sources: readonly SourceSpec[],
    buckets: UsageByProject["buckets"],
  ): UsageSummary => ({
    ...summary([], sources),
    projects: {
      list: [
        { projectId: null, name: "shop", path: "/work/shop" },
        { projectId: null, name: "blog", path: "/work/blog" },
      ],
      buckets,
      hourlyBuckets: buckets.map(({ day: _day, ...rest }) => ({ hourStartMs: 3_600_000, ...rest })),
    },
  });
  const codex: SourceSpec = { provider: "codex", hostId: "mac", homePath: "/Users/you/.codex" };

  it("adds one project up across computers, counts a shared folder once and names old servers", () => {
    const merged = mergeUsageProjects(
      [
        environment(
          "env-a",
          withProjects(
            [claudeSource("mac"), codex],
            [cell("2026-08-07", 0, 0), cell("2026-08-07", 1, 0), cell("2026-08-07", 0)],
          ),
        ),
        // The same Claude folder as env-a, read by a second server.
        environment("env-b", withProjects([claudeSource("mac")], [cell("2026-08-07", 0, 0)])),
        environment(
          "env-c",
          withProjects(
            [claudeSource("pc")],
            [cell("2026-08-06", 0, 0), cell("2026-08-07", 0, 0), cell("2026-08-07", 0, 1)],
          ),
        ),
        environment("env-old", summary([bucket()], [claudeSource("laptop")])),
      ],
      USAGE_CONTRACT_VERSION,
      (_environmentId, project) => project.name,
    );
    const totals = (keys: readonly string[]) =>
      sumProjectPeriods(merged, keys).map((project) => [project.key, project.records]);

    expect(totals(["2026-08-07"])).toEqual([
      ["shop", 15],
      [NO_PROJECT_KEY, 5],
      ["blog", 5],
    ]);
    // Only the days asked for count, and an hour is asked for by its start.
    expect(totals(["2026-08-06", "2026-08-05"])).toEqual([["shop", 5]]);
    expect(totals(["3600000"])[0]).toEqual(["shop", 20]);
    expect(sumProjectPeriods(merged, ["2026-08-07"])[0]?.providers).toMatchObject([
      { provider: "claude", records: 10 },
      { provider: "codex", records: 5 },
    ]);
    expect(merged.missingEnvironments).toEqual(["env-old"]);
  });
});
