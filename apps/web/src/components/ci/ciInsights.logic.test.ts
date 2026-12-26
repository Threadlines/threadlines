import type { CiInsightLine, CiInsightNumbers } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  insightChange,
  insightChartTop,
  insightDays,
  insightPasses,
  insightPeriod,
  isInsightReady,
} from "./ciInsights.logic";

const MINUTE = 60_000;
const numbers = (overrides: Partial<CiInsightNumbers> = {}): CiInsightNumbers => ({
  runs: 20,
  passed: 18,
  passedOnRerun: 3,
  failed: 2,
  typicalMs: 6 * MINUTE,
  slowMs: 9 * MINUTE,
  ...overrides,
});
const line = (overrides: Partial<CiInsightLine> = {}): CiInsightLine => ({
  id: "10/pull-request",
  name: "CI",
  kind: "pull-request",
  week: numbers(),
  month: numbers(),
  previousWeek: numbers({ typicalMs: 7.5 * MINUTE }),
  previousMonth: null,
  days: [],
  ...overrides,
});
/** Noon on the viewer's own day. */
const at = (month: number, day: number) => new Date(2026, month - 1, day, 12).toISOString();

describe("isInsightReady", () => {
  it("waits until every run of the span is in, unless no more will come", () => {
    const answer = { since: at(12, 18), reading: "more" as const, readAt: at(12, 26) };
    expect(isInsightReady(answer, 7)).toBe(true);
    expect(isInsightReady(answer, 30)).toBe(false);
    expect(isInsightReady({ ...answer, reading: "paused" }, 30)).toBe(true);
    expect(isInsightReady({ ...answer, since: null }, 7)).toBe(false);
  });
});

describe("insightPeriod", () => {
  it("names the first day that is counted when the span has more", () => {
    const answer = { since: at(12, 18), reading: "paused" as const, readAt: at(12, 26) };
    expect(insightPeriod(answer, 7)).toBe("in the last 7 days");
    expect(insightPeriod(answer, 30)).toBe("since Dec 18");
  });
});

describe("insightPasses", () => {
  it("leaves out a pass that took a re-run, and never rounds up to all of them", () => {
    expect(insightPasses(numbers(), true)).toEqual({ count: 15, of: 20, share: "75%" });
    expect(insightPasses(numbers(), false).share).toBe("90%");
    expect(insightPasses(numbers({ passed: 999, passedOnRerun: 0, failed: 1 }), true).share).toBe(
      "99%",
    );
  });
});

describe("insightChange", () => {
  const answer = { reading: "done" as const, countsReruns: true };

  it("says how the typical time moved, only with enough timed runs on both sides", () => {
    expect(insightChange(line(), 7, answer)).toBe("1m 30s faster than the 7 days before");
    expect(insightChange(line({ week: numbers({ typicalMs: 7.4 * MINUTE }) }), 7, answer)).toBe(
      "About the same as the 7 days before",
    );
    // Five passed, but one of those took a re-run, and that one is not timed.
    const few = numbers({ passed: 5, passedOnRerun: 1 });
    expect(insightChange(line({ previousWeek: few }), 7, answer)).toBe("Too few runs to compare");
  });

  it("says why there is nothing to compare", () => {
    expect(insightChange(line(), 30, answer)).toBe("Older runs aren't counted");
    expect(insightChange(line(), 30, { ...answer, reading: "more" })).toBe("Reading earlier runs");
    const untimed = line({ week: numbers({ typicalMs: null }) });
    expect(insightChange(untimed, 7, answer)).toBe("No run passed on the first try");
    expect(insightChange(untimed, 7, { ...answer, countsReruns: false })).toBe("No run passed");
  });
});

describe("insightDays", () => {
  it("has a place for every day, and a round time at the top that all of them fit under", () => {
    const days = insightDays(
      line({ days: [{ day: "2026-11-30", ...numbers({ slowMs: 10.5 * MINUTE }) }] }),
      7,
      { since: at(11, 28), readAt: at(12, 3) },
    );
    expect(days.map(({ day }) => day)).toEqual([
      "2026-11-27",
      "2026-11-28",
      "2026-11-29",
      "2026-11-30",
      "2026-12-01",
      "2026-12-02",
      "2026-12-03",
    ]);
    expect(days.filter((entry) => entry.numbers !== null).map(({ day }) => day)).toEqual([
      "2026-11-30",
    ]);
    expect(days.filter((entry) => entry.isLeftOut).map(({ day }) => day)).toEqual([
      "2026-11-27",
      "2026-11-28",
    ]);
    expect(insightChartTop(days)).toBe(12 * MINUTE);
  });
});
