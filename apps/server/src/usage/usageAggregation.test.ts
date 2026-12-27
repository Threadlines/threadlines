import { describe, expect, it } from "vite-plus/test";

import { foldFoldersIntoProjects, UsageAggregator } from "./usageAggregation.ts";
import type { RateTable } from "./usagePricing.ts";
import { EMPTY_TOTALS, type UsageRecord } from "./usageTranscripts.ts";

const rates: RateTable = new Map([
  [
    "claude-fable-5",
    {
      inputCostPerToken: 1e-5,
      outputCostPerToken: 5e-5,
      cacheReadCostPerToken: 1e-6,
      cacheCreationCostPerToken: 1.25e-5,
      cacheCreation1hCostPerToken: 2e-5,
    },
  ],
]);

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    // 2026-08-07T04:05Z is still Aug 6 in Los Angeles.
    timestampMs: Date.parse("2026-08-07T04:05:13.944Z"),
    model: "claude-fable-5",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 100,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    cacheCreation1hTokens: 0,
    reportedCostUsd: null,
    dedupeKey: null,
    ...overrides,
  };
}

function aggregate(records: readonly UsageRecord[], timeZone = "UTC") {
  const aggregator = new UsageAggregator({
    timeZone,
    sinceDay: "2026-08-01",
    untilDay: "2026-08-31",
    rates,
  });
  for (const item of records) aggregator.add(item);
  return aggregator.finish();
}

describe("UsageAggregator", () => {
  it("keeps only the first record for a repeated dedupe key", () => {
    const result = aggregate([
      record({ dedupeKey: "msg_1:req_1" }),
      record({ dedupeKey: "msg_1:req_1" }),
      record({ dedupeKey: "msg_1:req_1" }),
    ]);

    expect(result.duplicatesDropped).toBe(2);
    expect(result.buckets[0]?.records).toBe(1);
    expect(result.buckets[0]?.totals.outputTokens).toBe(50);
  });

  it("still sums records that carry no dedupe key", () => {
    const result = aggregate([record(), record()]);

    expect(result.duplicatesDropped).toBe(0);
    expect(result.buckets[0]?.totals.outputTokens).toBe(100);
  });

  it("buckets by the day in the requested time zone", () => {
    const utc = aggregate([record()], "UTC");
    const losAngeles = aggregate([record()], "America/Los_Angeles");

    expect(utc.buckets[0]?.day).toBe("2026-08-07");
    expect(losAngeles.buckets[0]?.day).toBe("2026-08-06");
  });

  it("prices against the rate table", () => {
    const result = aggregate([record()]);

    // 100*1e-5 + 1000*1e-6 + 10*1.25e-5 + 50*5e-5
    expect(result.buckets[0]?.costUsd).toBeCloseTo(0.004625, 9);
    expect(result.buckets[0]?.costSource).toBe("modelPriced");
    // Cached input at full input rates minus what it actually cost.
    expect(result.buckets[0]?.cacheSavingsUsd).toBeCloseTo(0.009, 9);
  });

  it("counts tokens but not cost for a model with no rate", () => {
    const result = aggregate([record({ model: "kimi-k3" })]);

    expect(result.buckets[0]?.costUsd).toBe(0);
    expect(result.buckets[0]?.costSource).toBe("unpriced");
    expect(result.buckets[0]?.unpricedRecords).toBe(1);
    expect(result.buckets[0]?.totals.outputTokens).toBe(50);
  });

  it("leaves out the entries Claude Code writes itself", () => {
    const written = record({ model: "<synthetic>", totals: EMPTY_TOTALS });

    expect(aggregate([record(), written])).toEqual(aggregate([record()]));
  });

  it("prefers a reported cost over the rate table", () => {
    const result = aggregate([record({ reportedCostUsd: 1.25 })]);

    expect(result.buckets[0]?.costUsd).toBe(1.25);
    expect(result.buckets[0]?.costSource).toBe("providerReported");
  });

  it("drops records outside the window and reports whether one contributed", () => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates,
    });

    expect(aggregator.add(record({ dedupeKey: "msg_1:req_1" }))).toBe(true);
    expect(aggregator.add(record({ dedupeKey: "msg_1:req_1" }))).toBe(false);
    // The mtime prefilter admits boundary files whose records fall outside.
    expect(aggregator.add(record({ timestampMs: Date.parse("2026-07-31T23:59:59Z") }))).toBe(false);
    expect(aggregator.add(record({ timestampMs: Date.parse("2026-09-01T00:00:00Z") }))).toBe(false);
    expect(aggregator.add(record({ timestampMs: Date.parse("2026-08-01T00:00:00Z") }))).toBe(true);

    expect(aggregator.finish().outOfWindow).toBe(2);
  });

  it("separates providers and models into their own buckets", () => {
    const result = aggregate([
      record(),
      record({ provider: "codex", model: "gpt-5.6-sol" }),
      record({ model: "claude-opus-5" }),
    ]);

    expect(result.buckets).toHaveLength(3);
  });

  it("breaks recent records out by hour and leaves older ones to the days", () => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates,
      hourlySinceMs: Date.parse("2026-08-07T03:00:00Z"),
    });
    aggregator.add(record({ timestampMs: Date.parse("2026-08-07T04:05:00Z") }));
    aggregator.add(record({ timestampMs: Date.parse("2026-08-07T04:55:00Z") }));
    aggregator.add(record({ timestampMs: Date.parse("2026-08-07T02:59:00Z") }));

    const result = aggregator.finish();

    expect(result.hourlyBuckets).toEqual([
      expect.objectContaining({
        hourStartMs: Date.parse("2026-08-07T04:00:00Z"),
        provider: "claude",
        model: "claude-fable-5",
        records: 2,
        totals: expect.objectContaining({ cachedInputTokens: 2000, outputTokens: 100 }),
      }),
    ]);
    expect(result.buckets.map((bucket) => bucket.records)).toEqual([3]);
  });

  it("splits the same records by folder, asking the conversation for a missing one", () => {
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: "2026-08-01",
      untilDay: "2026-08-31",
      rates,
      hourlySinceMs: Date.parse("2026-08-07T00:00:00Z"),
      byFolder: true,
    });
    aggregator.add(record({ dedupeKey: "a", folder: "/work/shop" }), 0);
    aggregator.add(record({ dedupeKey: "b", folder: "/trees/shop-fix" }), 0);
    // An older copy of a turn that names no folder counts first.
    aggregator.add(record({ dedupeKey: "c", sessionId: "session-b" }), 0);
    aggregator.add(record({ dedupeKey: "c", sessionId: "session-b", folder: "/work/blog" }), 1);
    aggregator.add(record({ dedupeKey: "d", sessionId: "session-c" }), 1);
    const result = aggregator.finish();

    const project = (folder: string) =>
      folder === "/work/blog" ? 1 : folder.includes("shop") ? 0 : undefined;
    const days = foldFoldersIntoProjects(result.folderDays, project);
    expect(days.map(({ project, source, records }) => ({ project, source, records }))).toEqual([
      { project: undefined, source: 1, records: 1 },
      { project: 0, source: 0, records: 2 },
      { project: 1, source: 0, records: 1 },
    ]);
    expect(foldFoldersIntoProjects(result.folderHours, project)).toEqual(
      days.map((day) => ({ ...day, period: Date.parse("2026-08-07T04:00:00Z") })),
    );
    const sum = (cells: readonly { costUsd: number }[]) =>
      cells.reduce((total, cell) => total + cell.costUsd, 0);
    expect(sum(days)).toBeCloseTo(sum(result.buckets), 9);
  });
});
