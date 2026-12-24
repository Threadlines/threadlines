import { describe, expect, it } from "@effect/vitest";

import { makeCiRequestBudget } from "./ciRequestBudget.ts";

const HOUR_MS = 3_600_000;

describe("makeCiRequestBudget", () => {
  it("keeps many repositories on a page that is open all day within a small allowance", () => {
    const host = "bitbucket.org";
    const allowance = 1_000;
    const budget = makeCiRequestBudget();
    const asked: number[] = [];
    const freshUntil = Array.from({ length: 40 }, () => 0);
    // The page asks for each repository's list, two requests, as soon as the last answer is old.
    for (let now = 0; now < 6 * HOUR_MS; now += 10_000) {
      for (const [repository, until] of freshUntil.entries()) {
        if (until > now) continue;
        for (let request = 0; request < 2; request += 1) {
          budget.note(host, now, allowance);
          asked.push(now);
        }
        freshUntil[repository] = now + budget.keepMs(host, 8_000, now);
      }
    }
    const inHourBefore = (end: number) =>
      asked.filter((at) => at > end - HOUR_MS && at <= end).length;
    for (let end = HOUR_MS; end <= 6 * HOUR_MS; end += HOUR_MS / 4) {
      expect(inHourBefore(end)).toBeLessThan(allowance);
    }
  });
});
