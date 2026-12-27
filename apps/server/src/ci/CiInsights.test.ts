import {
  type CiInsightsInput,
  type CiJob,
  CiRun,
  CiServiceError,
  ProjectId,
} from "@threadlines/contracts";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { CiInsights, layer } from "./CiInsights.ts";
import type { CiRunsQuery } from "./CiProvider.ts";
import { CiService, type CiSource } from "./CiService.ts";

const START = Date.parse("2026-12-26T12:00:00Z");
const DAY_MS = 86_400_000;
const REPOSITORY: CiInsightsInput = {
  projectId: ProjectId.make("project-1"),
  host: "github.com",
  repository: "owner/repo",
  timeZone: "UTC",
};
const decodeRun = Schema.decodeUnknownSync(CiRun);

/** A host whose runs the test changes, on a fresh database. */
const makeHarness = Effect.gen(function* () {
  yield* TestClock.setTime(START);
  const host = {
    runs: [] as CiRun[],
    jobs: new Map<string, ReadonlyArray<CiJob>>(),
    history: { byTime: true, attempts: "readable", hasJobs: true } as CiSource["history"],
    refused: false,
    /** Pages after this one fail. */
    lastPage: Infinity,
    holdingBack: false,
    lists: [] as CiRunsQuery[],
    jobReads: [] as string[],
    /** How many questions it had to answer at the same time. */
    underWay: 0,
    mostUnderWay: 0,
  };
  const addRun = (daysAgo: number, overrides: Partial<CiRun> = {}) => {
    const at = START - daysAgo * DAY_MS;
    const iso = (ms: number) => new Date(ms).toISOString();
    const id = String(host.runs.length + 1);
    host.runs.push(
      decodeRun({
        id,
        attempt: 1,
        number: 1,
        title: "feat: something",
        workflowId: "7",
        workflowName: "CI",
        workflowPath: null,
        event: "pull_request",
        kind: "pull-request",
        status: "success",
        branch: "feat",
        commitSha: "abc",
        actor: null,
        pullRequestNumber: 1,
        createdAt: iso(at),
        startedAt: iso(at),
        updatedAt: iso(at + 300_000),
        url: `https://github.com/owner/repo/actions/runs/${id}`,
        ...overrides,
      }),
    );
    return id;
  };
  const asked = <A>(answer: () => A, fails = false) =>
    Effect.gen(function* () {
      host.underWay += 1;
      host.mostUnderWay = Math.max(host.mostUnderWay, host.underWay);
      yield* Effect.yieldNow;
      host.underWay -= 1;
      if (!host.refused && !fails) return answer();
      return yield* new CiServiceError({
        operation: "test",
        reason: "not-found",
        detail: "Not found.",
      });
    });
  const ci = Layer.mock(CiService)({
    source: () =>
      asked(() => ({ key: "github.com/owner/repo", host: "github.com", history: host.history })),
    holdingBack: () => Effect.sync(() => host.holdingBack),
    scanRuns: (_ref, query) =>
      asked(() => {
        host.lists.push(query);
        const found = host.runs
          .filter(
            ({ createdAt }) =>
              Date.parse(createdAt) >= Date.parse(query.createdSince ?? "1970-01-01") &&
              Date.parse(createdAt) <= Date.parse(query.createdUntil ?? "9999-01-01"),
          )
          .toSorted((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
        const end = query.page * query.perPage;
        return {
          runs: found.slice(end - query.perPage, end),
          hasMore: found.length > end,
          ...(host.history.byTime ? { total: found.length } : {}),
        };
      }, query.page > host.lastPage),
    readJobs: (_ref, { runId, earlierAttempt }) =>
      asked(() => {
        const read = earlierAttempt === undefined ? runId : `${runId}/${earlierAttempt}`;
        host.jobReads.push(read);
        return host.jobs.get(read) ?? [];
      }),
  });
  const context = yield* Layer.build(
    layer.pipe(Layer.provide(ci), Layer.provide(SqlitePersistenceMemory)),
  );
  const insights = Context.get(context, CiInsights);
  /** Asks until there is nothing more to read. */
  const readAll = Effect.gen(function* () {
    let answer = yield* insights.insights(REPOSITORY);
    while (answer.reading === "more") answer = yield* insights.insights(REPOSITORY);
    return answer;
  });
  return { host, addRun, insights, readAll };
});

it.effect("reads the past once, and afterwards only the days that can change", () =>
  Effect.gen(function* () {
    const { host, addRun, insights, readAll } = yield* makeHarness;
    for (const daysAgo of [0, 1, 6, 20, 45]) addRun(daysAgo);
    const first = yield* readAll;
    assert.strictEqual(first.lines[0]?.month.runs, 4);
    assert.strictEqual(first.lines[0]?.previousMonth?.runs, 1);

    host.lists.length = 0;
    yield* insights.insights(REPOSITORY);
    assert.lengthOf(host.lists, 0);

    addRun(0);
    yield* TestClock.adjust("10 minutes");
    assert.strictEqual((yield* readAll).lines[0]?.month.runs, 5);
    assert.deepEqual(
      host.lists.map(({ createdSince }) => createdSince),
      ["2026-12-25T00:00:00Z"],
    );
  }),
);

it.effect("has the month on show in its first answer, also after a very busy week", () =>
  Effect.gen(function* () {
    const { host, addRun, insights } = yield* makeHarness;
    for (let index = 0; index < 2_400; index += 1) addRun((index / 2_400) * 7);
    addRun(25);
    addRun(40);
    const { lines, reading, since } = yield* insights.insights(REPOSITORY);
    assert.strictEqual(lines[0]?.month.runs, 2_401);
    assert.strictEqual(since, "2026-11-26T00:00:00Z");
    assert.strictEqual(reading, "more");
    assert.strictEqual(host.mostUnderWay, 10);
  }),
);

it.effect("keeps no older days when the newest could not be read", () =>
  Effect.gen(function* () {
    const { host, addRun, insights, readAll } = yield* makeHarness;
    for (let index = 0; index < 250; index += 1) addRun(0.4 * (index / 250));
    addRun(20);
    host.lastPage = 1;
    yield* Effect.flip(insights.insights(REPOSITORY));
    // Otherwise the month would look whole without today's runs.
    assert.isNull((yield* insights.insights({ ...REPOSITORY, storedOnly: true })).since);
    host.lastPage = Infinity;
    assert.strictEqual((yield* readAll).lines[0]?.month.runs, 251);
  }),
);

it.effect("stays within its requests when older days are far busier than the last", () =>
  Effect.gen(function* () {
    const { host, addRun, insights, readAll } = yield* makeHarness;
    for (let index = 0; index < 6_000; index += 1) addRun(31 + index / 200);
    yield* insights.insights(REPOSITORY);
    host.lists.length = 0;
    assert.strictEqual((yield* insights.insights(REPOSITORY)).reading, "more");
    assert.isAtMost(host.lists.length, 40);
    assert.strictEqual((yield* readAll).reading, "done");
  }),
);

it.effect("reads all of a day that has more runs than the host lists at once", () =>
  Effect.gen(function* () {
    const { addRun, readAll } = yield* makeHarness;
    for (let index = 0; index < 1_250; index += 1) addRun(0.4 * (index / 1_250));
    assert.strictEqual((yield* readAll).lines[0]?.week.runs, 1_250);
  }),
);

it.effect("reads a busy month after a quiet weekend a few days at a time", () =>
  Effect.gen(function* () {
    const { host, addRun, insights, readAll } = yield* makeHarness;
    for (let index = 0; index < 2_400; index += 1) addRun(3 + index / 50);
    yield* insights.insights(REPOSITORY);
    // Before it stops to answer, and to look at how many requests are left.
    assert.isBelow(host.lists.length, 20);
    assert.strictEqual((yield* readAll).lines[0]?.month.runs, 1_326);
  }),
);

it.effect("takes over what a re-run changed and drops what the host deleted", () =>
  Effect.gen(function* () {
    const { host, addRun, readAll } = yield* makeHarness;
    addRun(0, { status: "failure" });
    addRun(0);
    assert.strictEqual((yield* readAll).lines[0]?.week.failed, 1);
    host.runs = [{ ...host.runs[0]!, status: "success", attempt: 2 }];
    yield* TestClock.adjust("10 minutes");
    assert.deepInclude((yield* readAll).lines[0]?.week, {
      runs: 1,
      failed: 0,
      passedOnRerun: 1,
    });
  }),
);

it.effect("shows what is kept only to an account that can read the repository", () =>
  Effect.gen(function* () {
    const { host, addRun, insights, readAll } = yield* makeHarness;
    addRun(1);
    yield* readAll;
    const stored = { ...REPOSITORY, storedOnly: true };
    host.lists.length = 0;
    assert.lengthOf((yield* insights.insights(stored)).lines, 1);
    assert.lengthOf(host.lists, 0);
    host.refused = true;
    assert.strictEqual((yield* Effect.flip(insights.insights(stored))).reason, "not-found");
  }),
);

it.effect("stops reading older runs while the host's requests run low", () =>
  Effect.gen(function* () {
    const { host, addRun, insights } = yield* makeHarness;
    for (let index = 0; index < 900; index += 1) addRun(index / 100);
    assert.strictEqual((yield* insights.insights(REPOSITORY)).reading, "more");
    host.holdingBack = true;
    host.lists.length = 0;
    const held = yield* insights.insights(REPOSITORY);
    assert.strictEqual(held.reading, "paused");
    assert.isAbove(held.lines[0]!.week.runs, 0);
    assert.lengthOf(host.lists, 0);
  }),
);

it.effect("goes as far back as a host allows that only lists the newest first", () =>
  Effect.gen(function* () {
    const { host, addRun, insights } = yield* makeHarness;
    host.history = { byTime: false, attempts: "uncounted", hasJobs: true };
    // 1,000 of them are read, which ends somewhere in the tenth day back.
    for (let index = 0; index < 1_500; index += 1) addRun(index / 100);
    const answer = yield* insights.insights(REPOSITORY);
    assert.strictEqual(answer.reading, "done");
    assert.strictEqual(answer.since, "2026-12-17T00:00:00Z");
    host.lists.length = 0;
    yield* TestClock.adjust("10 minutes");
    yield* insights.insights(REPOSITORY);
    assert.lengthOf(host.lists, 2);
  }),
);

it.effect("keeps the days that have dropped off the end of such a host's list", () =>
  Effect.gen(function* () {
    const { host, addRun, insights } = yield* makeHarness;
    host.history = { byTime: false, attempts: "uncounted", hasJobs: true };
    for (let index = 0; index < 1_500; index += 1) addRun(index / 400);
    const { since } = yield* insights.insights(REPOSITORY);
    assert.strictEqual(since, "2026-12-25T00:00:00Z");
    for (let index = 0; index < 800; index += 1) addRun(-1 + index / 800);
    yield* TestClock.adjust("1 day");
    const later = yield* insights.insights(REPOSITORY);
    assert.strictEqual(later.since, since);
    host.lists.length = 0;
    yield* insights.insights(REPOSITORY);
    assert.lengthOf(host.lists, 0);
  }),
);

it.effect("looks into a run once, and into the attempt that failed", () =>
  Effect.gen(function* () {
    const { host, addRun, insights, readAll } = yield* makeHarness;
    const job = (name: string, status: CiJob["status"]): CiJob => ({
      id: "1",
      name,
      status,
      startedAt: "2026-12-26T10:00:00Z",
      completedAt: "2026-12-26T10:04:00Z",
      url: null,
      steps: [],
    });
    const passed = addRun(0);
    const rerun = addRun(1, { attempt: 2 });
    host.jobs.set(passed, [job("Test", "success")]);
    host.jobs.set(`${rerun}/1`, [job("Test", "success"), job("Lint", "failure")]);
    const { lines } = yield* readAll;
    const read = insights.insightJobs({ ...REPOSITORY, line: lines[0]!.id, span: 7 });
    const answer = yield* read;
    assert.deepEqual(answer.jobs, [{ name: "Test", parts: 1, typicalMs: 240_000 }]);
    assert.deepEqual(answer.failing, [{ job: "Lint", step: null, runs: 1, runId: rerun }]);
    assert.deepEqual(host.jobReads, [passed, `${rerun}/1`]);
    assert.deepEqual(yield* read, answer);
    assert.lengthOf(host.jobReads, 2);
  }),
);
