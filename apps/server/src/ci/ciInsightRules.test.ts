import { assert, describe, it } from "@effect/vitest";

import {
  DAY_MS,
  type HistoryJob,
  type HistoryRun,
  insightJobs,
  insightLines,
  nextStretches,
  planHistory,
  utcDay,
} from "./ciInsightRules.ts";

const NOW = Date.parse("2026-12-26T18:00:00Z");
const MINUTE = 60_000;

let nextId = 0;
/** A pull request run that passed the first time. */
const run = (daysAgo: number, minutes: number, overrides: Partial<HistoryRun> = {}): HistoryRun => {
  const createdAt = NOW - daysAgo * DAY_MS;
  nextId += 1;
  return {
    id: String(nextId),
    workflowId: "10",
    workflowName: "CI",
    kind: "pull-request",
    event: "pull_request",
    title: null,
    status: "success",
    attempt: 1,
    createdAt,
    startedAt: createdAt,
    endedAt: createdAt + minutes * MINUTE,
    ...overrides,
  };
};
const linesOf = (runs: ReadonlyArray<HistoryRun>, since = 0, timeZone = "UTC") =>
  insightLines({ runs, since, now: NOW, timeZone });

describe("insightLines", () => {
  it("times only runs that passed the first time, and counts how the rest ended", () => {
    const [line] = linesOf([
      run(1, 4),
      run(1, 6),
      run(2, 20),
      // Only its failed jobs ran again.
      run(2, 1, { attempt: 2 }),
      run(3, 2, { status: "failure" }),
      run(3, 1, { status: "cancelled" }),
      run(0, 1, { status: "running" }),
      run(10, 9),
    ]);
    assert.deepInclude(line, {
      name: "CI",
      week: {
        runs: 6,
        passed: 4,
        passedOnRerun: 1,
        failed: 1,
        typicalMs: 6 * MINUTE,
        slowMs: null,
      },
    });
    assert.strictEqual(line!.previousWeek?.typicalMs, 9 * MINUTE);
    assert.strictEqual(line!.month.runs, 7);
  });

  it("takes the time halfway between the middle two", () => {
    assert.strictEqual(linesOf([run(1, 2), run(1, 10)])[0]!.week.typicalMs, 6 * MINUTE);
  });

  it("compares with the time before only once all of that is known", () => {
    const runs = [run(1, 5), run(8, 10)];
    assert.strictEqual(linesOf(runs, NOW - 15 * DAY_MS)[0]!.previousWeek?.runs, 1);
    assert.isNull(linesOf(runs, NOW - 10 * DAY_MS)[0]!.previousWeek);
  });

  it("keeps the stages and the kinds of a hand-started workflow apart, and leaves errands out", () => {
    const release = { workflowId: "20", workflowName: "Release", kind: "main" } as const;
    const lines = linesOf([
      run(1, 5),
      run(1, 5, { kind: "merge-queue", event: "merge_group" }),
      run(1, 15, { ...release, event: "schedule", title: "Release nightly 1.2.0" }),
      run(2, 16, { ...release, event: "schedule", title: "Release nightly 1.1.0" }),
      run(3, 25, { ...release, event: "workflow_dispatch", title: "Release stable" }),
      run(1, 0.5, { workflowId: "30", workflowName: "Labels", kind: "main", event: "schedule" }),
    ]);
    assert.deepEqual(
      lines.map(({ name, kind, month }) => [name, kind, month.runs]),
      [
        // What takes the most time in all comes first.
        ["Release nightly 1.2.0", "main", 2],
        ["Release stable", "main", 1],
        ["CI", "pull-request", 1],
        ["CI", "merge-queue", 1],
      ],
    );
  });

  it("counts a run on the viewer's own day", () => {
    // 03:00 UTC is still the evening before in New York.
    const late = run(0, 5, { createdAt: Date.parse("2026-12-25T03:00:00Z") });
    assert.deepEqual(
      ["UTC", "America/New_York"].map((zone) => linesOf([late], 0, zone)[0]!.days[0]!.day),
      ["2026-12-25", "2026-12-24"],
    );
  });

  it("starts each day at its own midnight when a clock change skips today's", () => {
    const createdAt = Date.parse("2026-09-05T00:30:00-04:00");
    const [line] = insightLines({
      runs: [run(0, 5, { createdAt, startedAt: createdAt, endedAt: createdAt + MINUTE })],
      since: 0,
      now: Date.parse("2026-09-06T12:00:00-03:00"),
      timeZone: "America/Santiago",
    });
    assert.strictEqual(line!.days[0]!.day, "2026-09-05");
  });
});

describe("planHistory", () => {
  const today = utcDay(NOW);
  const day = (daysAgo: number, readMinutesAgo: number, unfinished = 0) => ({
    day: today - daysAgo,
    readAt: NOW - readMinutesAgo * MINUTE,
    unfinished,
    runs: 1,
  });
  const HOUR = 60;

  it("reads a day again while its runs can still change", () => {
    const days = [
      day(0, 6),
      day(1, 2),
      day(2, 25 * HOUR),
      day(3, 6, 1),
      day(4, 6),
      // Read long after it was over, and one of them had a run that waited for someone.
      ...Array.from({ length: 57 }, (_, index) => day(index + 5, 24 * HOUR, index === 30 ? 1 : 0)),
    ];
    assert.deepEqual(
      planHistory(days, NOW).toRead.map((read) => today - read),
      [0, 2, 3, 35],
    );
  });

  it("knows how far back there is no gap", () => {
    const plan = planHistory([day(1, 1), day(2, 1), day(4, 1)], NOW);
    assert.strictEqual(plan.keptSince, today - 2);
    assert.deepEqual(
      plan.toRead.slice(0, 2).map((read) => today - read),
      [0, 3],
    );
  });

  it("leaves older days alone once there are plenty of runs", () => {
    const busy = { ...day(1, 1), runs: 10_000 };
    assert.deepEqual(planHistory([day(0, 1), busy], NOW).toRead, []);
  });
});

describe("nextStretches", () => {
  const today = utcDay(NOW);
  const kept = (daysAgo: number, runs: number) => ({
    day: today - daysAgo,
    readAt: 0,
    unfinished: 0,
    runs,
  });
  /** How many days ago each stretch begins and ends. */
  const stretches = (days: ReturnType<typeof kept>[], due: ReadonlyArray<number>) =>
    nextStretches(
      days,
      due.map((daysAgo) => today - daysAgo),
      NOW,
      10,
    ).map(({ from, to }) => [today - from, today - to]);
  const upTo = (count: number) => Array.from({ length: count }, (_, daysAgo) => daysAgo);

  it("covers the month on show at once when nothing is known yet", () => {
    assert.deepEqual(stretches([], upTo(62)), [
      ...upTo(7).map((daysAgo) => [daysAgo, daysAgo]),
      [14, 7],
      [22, 15],
      [30, 23],
    ]);
  });

  it("reads more days at once where fewer runs are expected", () => {
    const days = [kept(0, 100), kept(1, 450), kept(2, 200)];
    assert.deepEqual(stretches(days, [0, 1, 2]), [
      [1, 0],
      [2, 2],
    ]);
    // Older days are taken for about as busy as those that are known: 250 runs each.
    assert.deepEqual(stretches(days, [40, 41, 42]), [
      [41, 40],
      [42, 42],
    ]);
  });
});

describe("insightJobs", () => {
  /** Ready at `from`, started a minute later, over at `to`; all in minutes. */
  const job = (name: string, from: number, to: number, step?: string): HistoryJob => ({
    name,
    status: step === undefined ? "success" : "failure",
    queuedAt: from * MINUTE,
    startedAt: (from + 1) * MINUTE,
    endedAt: to * MINUTE,
    step: step ?? null,
  });

  it("takes the longest part of a split job, and how long a machine takes to come", () => {
    const passed = [
      [job("Test (1/2)", 0, 5), job("Test (2/2)", 0, 9), job("Lint", 0, 3)],
      [job("Test (1/2)", 0, 7), job("Test (2/2)", 0, 4), job("Lint", 0, 4)],
      [job("Test (1/2)", 0, 8), job("Test (2/2)", 0, 2), job("Lint", 0, 3)],
    ];
    const { jobs, waitMs } = insightJobs({ passed, failed: [] });
    assert.deepEqual(jobs, [
      { name: "Test", parts: 2, typicalMs: 7 * MINUTE },
      { name: "Lint", parts: 1, typicalMs: 2 * MINUTE },
    ]);
    assert.strictEqual(waitMs, MINUTE);
  });

  it("names what failed most often, not the job that only waits for the others", () => {
    const gate = (at: number): HistoryJob => ({
      ...job("All checks", at, at, "Check the others"),
      startedAt: at * MINUTE,
      endedAt: at * MINUTE + 5_000,
    });
    const { failing, neverStarted } = insightJobs({
      passed: [],
      failed: [
        { runId: "3", jobs: [job("Lint", 0, 2, "Lint"), gate(3)] },
        {
          runId: "2",
          jobs: [job("Test (1/2)", 0, 5, "Run"), job("Test (2/2)", 0, 5, "Run"), gate(6)],
        },
        { runId: "1", jobs: [job("Test (2/2)", 0, 5, "Run"), gate(6)] },
        { runId: "0", jobs: [] },
      ],
    });
    assert.strictEqual(neverStarted, 1);
    assert.deepEqual(failing, [
      { job: "Test", step: "Run", runs: 2, runId: "2" },
      { job: "Lint", step: "Lint", runs: 1, runId: "3" },
    ]);
  });
});
