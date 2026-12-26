/**
 * The CI page's Insights (docs/design/ci-page.md): how long a repository's
 * workflows take, how often they pass and what fails. Counted from runs this
 * server keeps (CiHistoryStore), so a look at the host only has to bring in the
 * days that are new or may have changed. The rules are in ciInsightRules.
 */
import {
  type CiInsightJobsInput,
  type CiInsightJobsResult,
  type CiInsightsInput,
  type CiInsightsResult,
  type CiRepositoryRef,
  type CiRun,
  CiServiceError,
} from "@threadlines/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as CiHistoryStore from "./CiHistoryStore.ts";
import {
  DAY_MS,
  type HistoryJob,
  insightJobs,
  insightLines,
  KEEP_DAYS,
  type HistoryPlan,
  planHistory,
  type SampledRun,
  sampleRuns,
  toHistoryJob,
  toHistoryRun,
  utcDay,
} from "./ciInsightRules.ts";
import { CiService, type CiSource } from "./CiService.ts";

export interface CiInsightsShape {
  /** Brings in what is missing, the newest first and a part at a time, then counts. */
  readonly insights: (input: CiInsightsInput) => Effect.Effect<CiInsightsResult, CiServiceError>;
  readonly insightJobs: (
    input: CiInsightJobsInput,
  ) => Effect.Effect<CiInsightJobsResult, CiServiceError>;
}

export class CiInsights extends Context.Service<CiInsights, CiInsightsShape>()(
  "threadlines/ci/CiInsights",
) {}

const PAGE_SIZE = 100;
/** The most runs GitHub lists for one question, however many there are. */
const MAX_LISTED = 1_000;
/** A window this short is not split further. */
const MIN_WINDOW_MS = 60_000;
const READS_AT_ONCE = 5;
/** One answer reads on until it has made this many requests. The first is wanted soon. */
const FIRST_LOOK_REQUESTS = 5;
const LOOK_REQUESTS = 12;
/** About how many runs to read at once: a few pages side by side. */
const WINDOW_RUNS = 600;
/** A day with more takes longer to read than a client waits for an answer. */
const MAX_DAY_RUNS = 5_000;
/** On a host that only lists the newest first, one after another. */
const MAX_PAGES_THROUGH = 10;

/** Whole seconds, as the host's search takes them. */
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

const make = Effect.gen(function* () {
  const ci = yield* CiService;
  const store = yield* CiHistoryStore.CiHistoryStore;
  /** One look at a repository at a time: whoever waits finds the days read. */
  const locks = new Map<string, Semaphore.Semaphore>();
  const lockOf = (key: string) => {
    const known = locks.get(key);
    if (known !== undefined) return known;
    const lock = Semaphore.makeUnsafe(1);
    locks.set(key, lock);
    return lock;
  };

  const kept =
    (operation: string) =>
    <A>(effect: Effect.Effect<A, CiHistoryStore.CiHistoryStoreError>) =>
      effect.pipe(
        Effect.tapError(({ cause }) =>
          Effect.logWarning("ci insights: the kept runs failed", { operation, cause }),
        ),
        Effect.mapError(
          () =>
            new CiServiceError({
              operation,
              reason: "failed",
              detail: "This computer couldn't read or save its CI history. Try again.",
            }),
        ),
      );

  /**
   * Every run created from `from` until `until`, and how many requests that took.
   * Null for the runs when there are more than `atMost`: then it stops after the first page.
   */
  const readBetween = (
    ref: CiRepositoryRef,
    from: number,
    until: number,
    atMost = Infinity,
  ): Effect.Effect<
    {
      readonly runs: ReadonlyArray<CiRun> | null;
      readonly total: number;
      readonly requests: number;
    },
    CiServiceError
  > =>
    Effect.gen(function* () {
      const read = (page: number) =>
        ci.scanRuns(ref, {
          createdSince: iso(from),
          createdUntil: iso(until),
          page,
          perPage: PAGE_SIZE,
        });
      const first = yield* read(1);
      const total = first.total ?? first.runs.length;
      if (total > atMost) return { runs: null, total, requests: 1 };
      if (total > MAX_LISTED && until - from > MIN_WINDOW_MS) {
        const middle = Math.floor((from + until) / 2 / 1_000) * 1_000;
        const [newer, older] = yield* Effect.all([
          readBetween(ref, middle + 1_000, until),
          readBetween(ref, from, middle),
        ]);
        return {
          runs: [...(newer.runs ?? []), ...(older.runs ?? [])],
          total,
          requests: 1 + newer.requests + older.requests,
        };
      }
      const pages = Math.ceil(Math.min(total, MAX_LISTED) / PAGE_SIZE);
      const rest = yield* Effect.forEach(
        Array.from({ length: Math.max(0, pages - 1) }, (_, index) => index + 2),
        read,
        { concurrency: READS_AT_ONCE },
      );
      return {
        runs: [first, ...rest].flatMap((page) => page.runs),
        total,
        requests: Math.max(1, pages),
      };
    });

  const planOf = (key: string) =>
    Effect.all([store.days(key), Clock.currentTimeMillis]).pipe(
      Effect.map(([days, now]) => ({ days, now, plan: planHistory(days, now) })),
      kept("insights"),
    );

  /** Reads the days that are due, the newest first, as many at once as make a few pages. */
  const lookByTime = (ref: CiRepositoryRef, source: CiSource) =>
    Effect.gen(function* () {
      let requests = 0;
      let length = 2;
      let { days, plan } = yield* planOf(source.key);
      const enough = days.length === 0 ? FIRST_LOOK_REQUESTS : LOOK_REQUESTS;
      while (requests < enough && plan.toRead.length > 0) {
        if (requests > 0 && (yield* ci.holdingBack(source.host))) return;
        const to = plan.toRead[0]!;
        // As many of the days before it as are due too.
        const inRow = plan.toRead.findIndex((day, index) => day !== to - index);
        const from = to - Math.min(length, inRow === -1 ? plan.toRead.length : inRow) + 1;
        const now = yield* Clock.currentTimeMillis;
        const read = yield* readBetween(
          ref,
          from * DAY_MS,
          Math.min((to + 1) * DAY_MS - 1_000, now),
          from === to ? MAX_DAY_RUNS : MAX_LISTED,
        );
        requests += read.requests;
        if (read.runs === null) {
          if (from === to) {
            return yield* new CiServiceError({
              operation: "insights",
              reason: "unsupported",
              detail: "This repository has more runs in a day than Insights can count.",
            });
          }
          // Busier than the days after it: fewer of them at once.
          length = Math.max(1, Math.floor(((to - from + 1) * WINDOW_RUNS) / read.total));
          continue;
        }
        yield* store
          .saveDays({
            repositoryKey: source.key,
            from,
            to,
            // One that was made while it was read counts the next time.
            runs: read.runs
              .map(toHistoryRun)
              .filter(({ createdAt }) => utcDay(createdAt) >= from && utcDay(createdAt) <= to),
            readAt: now,
          })
          .pipe(kept("insights"));
        const perDay = read.runs.length / (to - from + 1);
        length = Math.min(KEEP_DAYS, Math.max(1, Math.floor(WINDOW_RUNS / Math.max(1, perDay))));
        ({ plan } = yield* planOf(source.key));
      }
    });

  /** For a host that lists the newest first and nothing else: back to the oldest day that is due. */
  const lookThrough = (ref: CiRepositoryRef, source: CiSource) =>
    Effect.gen(function* () {
      const { days, now, plan } = yield* planOf(source.key);
      const today = utcDay(now);
      // What lies before the first look's end was too far down the list then, and still is.
      const oldestKept = Math.min(...days.map(({ day }) => day));
      const due = plan.toRead.filter((day) => days.length === 0 || day >= oldestKept);
      const from = due.at(-1);
      if (from === undefined) return;
      const runs: CiRun[] = [];
      let hasMore = true;
      for (let page = 1; hasMore && page <= MAX_PAGES_THROUGH; page += 1) {
        const read = yield* ci.scanRuns(ref, {
          createdSince: iso(from * DAY_MS),
          page,
          perPage: PAGE_SIZE,
        });
        runs.push(...read.runs);
        ({ hasMore } = read);
      }
      const history = runs.map(toHistoryRun);
      // The day the list broke off in is not whole.
      const last = Math.min(...history.map(({ createdAt }) => utcDay(createdAt)));
      const reached = hasMore ? Math.min(today, last + 1) : from;
      yield* store
        .saveDays({
          repositoryKey: source.key,
          from: reached,
          to: today,
          runs: history.filter(({ createdAt }) => utcDay(createdAt) >= reached),
          readAt: now,
        })
        .pipe(kept("insights"));
      if (!hasMore) return;
      const known = new Set(days.map(({ day }) => day));
      const missing = due.find((day) => day < reached && !known.has(day));
      if (missing !== undefined)
        yield* store.dropBefore(source.key, missing).pipe(kept("insights"));
      yield* store.settleBefore(source.key, reached, now).pipe(kept("insights"));
    });

  const insights: CiInsightsShape["insights"] = Effect.fn("CiInsights.insights")(function* (input) {
    // What is kept is shown only to an account that can read the repository now.
    const source = yield* ci.source(input);
    const { byTime, attempts, hasJobs } = source.history;
    if (input.storedOnly !== true) {
      yield* Effect.gen(function* () {
        const { plan } = yield* planOf(source.key);
        // With nothing to show yet it is what the user opened.
        if (plan.keptSince !== null && (yield* ci.holdingBack(source.host))) return;
        yield* byTime ? lookByTime(input, source) : lookThrough(input, source);
      }).pipe(lockOf(source.key).withPermits(1));
    }
    const { now, plan } = yield* planOf(source.key);
    const since = plan.keptSince;
    const runs = since === null ? [] : yield* store.runs(source.key, since).pipe(kept("insights"));
    // The account may have changed while the host answered.
    yield* ci.source(input);
    return {
      lines:
        since === null
          ? []
          : insightLines({ runs, since: since * DAY_MS, now, timeZone: input.timeZone }),
      since: since === null ? null : iso(since * DAY_MS),
      reading: yield* readingOf(source, plan),
      countsReruns: attempts !== "uncounted",
      hasJobs,
      readAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
    };
  });

  const readingOf = (
    { host, history }: CiSource,
    { toRead }: HistoryPlan,
  ): Effect.Effect<CiInsightsResult["reading"]> =>
    !history.byTime || toRead.length === 0
      ? Effect.succeed("done")
      : ci.holdingBack(host).pipe(Effect.map((held) => (held ? "paused" : "more")));

  const insightJobsOf: CiInsightsShape["insightJobs"] = Effect.fn("CiInsights.insightJobs")(
    function* (input) {
      const source = yield* ci.source(input);
      const { attempts, hasJobs } = source.history;
      const { now, plan } = yield* planOf(source.key);
      const runs =
        plan.keptSince === null || !hasJobs
          ? []
          : yield* store.runs(source.key, plan.keptSince).pipe(kept("insightJobs"));
      const sample = sampleRuns({
        runs,
        line: input.line,
        span: input.span,
        now,
        timeZone: input.timeZone,
        readsEarlierAttempts: attempts === "readable",
      });
      const refusals: CiServiceError[] = [];
      const jobsOf = (sampled: SampledRun) =>
        Effect.gen(function* () {
          const known = yield* store.jobs(source.key, sampled).pipe(kept("insightJobs"));
          if (known !== null) return [{ runId: sampled.run.id, jobs: known }];
          const { run, attempt } = sampled;
          const read = yield* ci.readJobs(input, {
            runId: run.id,
            ...(attempt === run.attempt ? {} : { earlierAttempt: attempt }),
          });
          const jobs: ReadonlyArray<HistoryJob> = read.map(toHistoryJob);
          yield* store.saveJobs(source.key, sampled, jobs).pipe(kept("insightJobs"));
          return [{ runId: run.id, jobs }];
        }).pipe(
          // One run the host no longer has takes nothing from the others.
          Effect.catch((error) => {
            refusals.push(error);
            return Effect.succeed([]);
          }),
        );
      const read = (sampled: ReadonlyArray<SampledRun>) =>
        Effect.forEach(sampled, jobsOf, { concurrency: READS_AT_ONCE }).pipe(
          Effect.map((found) => found.flat()),
        );
      const passed = yield* read(sample.passed);
      const failed = yield* read(sample.failed);
      if (passed.length + failed.length === 0 && refusals[0] !== undefined)
        return yield* refusals[0];
      yield* ci.source(input);
      return {
        ...insightJobs({ passed: passed.map(({ jobs }) => jobs), failed }),
        countsReruns: attempts === "readable",
      };
    },
  );

  return CiInsights.of({ insights, insightJobs: insightJobsOf });
});

export const layer = Layer.effect(CiInsights, make).pipe(Layer.provide(CiHistoryStore.layer));
