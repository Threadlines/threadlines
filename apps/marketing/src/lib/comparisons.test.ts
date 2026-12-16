import { describe, expect, it } from "vite-plus/test";

import { COMPARISONS, groupComparisonRows, type ComparisonRow } from "./comparisons";

describe("groupComparisonRows", () => {
  const row = (label: string, group?: string): ComparisonRow => ({
    icon: "check",
    label,
    ...(group !== undefined ? { group } : {}),
    threadlines: { mark: "yes", text: "Yes" },
    other: { mark: "no", text: "No" },
  });

  it("keeps ungrouped rows in one unlabeled group", () => {
    const groups = groupComparisonRows([row("A"), row("B")]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.label).toBeUndefined();
    expect(groups[0]?.rows.map((item) => item.label)).toEqual(["A", "B"]);
  });

  it("splits consecutive rows whenever the group label changes", () => {
    const groups = groupComparisonRows([
      row("Rooms", "Where they differ most"),
      row("Jujutsu", "Where they differ most"),
      row("Agents", "Agents and automation"),
      row("Price", "Basics"),
    ]);
    expect(groups.map((g) => ({ label: g.label, count: g.rows.length }))).toEqual([
      { label: "Where they differ most", count: 2 },
      { label: "Agents and automation", count: 1 },
      { label: "Basics", count: 1 },
    ]);
  });
});

describe("COMPARISONS", () => {
  it("keeps unique slugs, valid check dates, and non-empty rows", () => {
    const slugs = new Set(COMPARISONS.map((comparison) => comparison.slug));
    expect(slugs.size).toBe(COMPARISONS.length);
    for (const comparison of COMPARISONS) {
      expect(comparison.checkedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(comparison.rows.length).toBeGreaterThan(0);
      expect(comparison.sources.length).toBeGreaterThan(0);
    }
  });
});
