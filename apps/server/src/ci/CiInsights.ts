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
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as CiHistoryStore from "./CiHistoryStore.ts";
import type { CiRunsPage } from "./CiProvider.ts";
import {
  DAY_MS,
  type HistoryJob,
  type HistoryStretch,
  insightJobs,
  insightLines,
  type HistoryPlan,
  nextStretches,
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
/** Of all Insights together. GitHub answers twice as many no sooner. */
const READS_AT_ONCE = 10;
/** About as many requests as one answer waits for, and no more than a client does. */
const LOOK_REQUESTS = 40;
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

  const reads = Semaphore.makeUnsafe(READS_AT_ONCE);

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

  const readPage = (ref: CiRepositoryRef, from: number, until: number, page: number) =>
    ci
      .scanRuns(ref, {
        createdSince: iso(from),
        createdUntil: iso(until),
        page,
        perPage: PAGE_SIZE,
      })
      .pipe(reads.withPermits(1));

  const totalOf = (first: CiRunsPage) => first.total ?? first.runs.length;

  /** Every run created from `from` until `until`. `first` is the first page of them. */
  const readRest = (
    ref: CiRepositoryRef,
    from: number,
    until: number,
    first: CiRunsPage,
  ): Effect.Effect<ReadonlyArray<CiRun>, CiServiceError> =>
    Effect.gen(function* () {
      const total = totalOf(first);
      if (total > MAX_LISTED && until - from > MIN_WINDOW_MS) {
        const middle = Math.floor((from + until) / 2 / 1_000) * 1_000;
        const halves = yield* Effect.forEach(
          [
            { from: middle + 1_000, until },
            { from, until: middle },
          ],
          (half) =>
            readPage(ref, half.from, half.until, 1).pipe(
              Effect.flatMap((page) => readRest(ref, half.from, half.until, page)),
            ),
          { concurrency: "unbounded" },
        );
        return halves.flat();
      }
      const pages = Math.ceil(Math.min(total, MAX_LISTED) / PAGE_SIZE);
      const rest = yield* Effect.forEach(
        Array.from({ length: Math.max(0, pages - 1) }, (_, index) => index + 2),
        (page) => readPage(ref, from, until, page),
        { concurrency: "unbounded" },
      );
      return [first, ...rest].flatMap((page) => page.runs);
    });

  const planOf = (key: string) =>
    Effect.all([store.days(key), Clock.currentTimeMillis]).pipe(
      Effect.map(([days, now]) => ({ days, now, plan: planHistory(days, now) })),
      kept("insights"),
    );

  /**
   * Reads days that are due side by side. The first page of each stretch says how
   * many runs it has, and from the newest on as many are read as fit one answer.
   */
  const lookByTime = (ref: CiRepositoryRef, source: CiSource) =>
    Effect.gen(function* () {
      const { days, now, plan } = yield* planOf(source.key);
      const open = (stretches: ReadonlyArray<HistoryStretch>) =>
        Effect.forEach(
          stretches,
          (stretch) => {
            const from = stretch.from * DAY_MS;
            const until = Math.min((stretch.to + 1) * DAY_MS - 1_000, now);
            return readPage(ref, from, until, 1).pipe(
              Effect.map((first) => ({ stretch, from, until, first, total: totalOf(first) })),
            );
          },
          { concurrency: "unbounded" },
        );
      const opened = yield* open(nextStretches(days, plan.toRead, now, READS_AT_ONCE));
      const taken: typeof opened = [];
      let requests = opened.length;
      while (opened.length > 0) {
        const next = opened.shift()!;
        const { from, to } = next.stretch;
        if (next.total > MAX_LISTED && from < to) {
          // Busier than expected: the newest of the same days again, one by one.
          const count = Math.min(READS_AT_ONCE, to - from + 1);
          requests += count;
          if (taken.length > 0 && requests > LOOK_REQUESTS) break;
          // With days left over, those before them wait for the next look as well.
          if (to - from + 1 > count) opened.length = 0;
          const alone = Array.from({ length: count }, (_, index) => ({
            from: to - index,
            to: to - index,
          }));
          opened.unshift(...(yield* open(alone)));
          continue;
        }
        if (next.total > MAX_DAY_RUNS) {
          if (taken.length > 0) break;
          return yield* new CiServiceError({
            operation: "insights",
            reason: "unsupported",
            detail: "This repository has more runs in a day than Insights can count.",
          });
        }
        // Its first page is counted already.
        requests += Math.max(0, Math.ceil(next.total / PAGE_SIZE) - 1);
        if (taken.length > 0 && requests > LOOK_REQUESTS) break;
        taken.push(next);
      }
      const parts = yield* Effect.forEach(taken, ({ stretch, from, until, first }) =>
        readRest(ref, from, until, first).pipe(
          Effect.map((runs) => ({ ...stretch, runs })),
          Effect.forkScoped,
        ),
      );
      // Read side by side, but kept from the newest on. With older days kept and
      // newer ones missing, the numbers would look whole without the last days.
      for (const part of parts) {
        const { from, to, runs } = yield* Fiber.join(part);
        yield* store
          .saveDays({
            repositoryKey: source.key,
            from,
            to,
            // One that was made while it was read counts the next time.
            runs: runs
              .map(toHistoryRun)
              .filter(({ createdAt }) => utcDay(createdAt) >= from && utcDay(createdAt) <= to),
            readAt: now,
          })
          .pipe(kept("insights"));
      }
    }).pipe(Effect.scoped);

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
          const read = yield* ci
            .readJobs(input, {
              runId: run.id,
              ...(attempt === run.attempt ? {} : { earlierAttempt: attempt }),
            })
            .pipe(reads.withPermits(1));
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
        Effect.forEach(sampled, jobsOf, { concurrency: "unbounded" }).pipe(
          Effect.map((found) => found.flat()),
        );
      const [passed, failed] = yield* Effect.all([read(sample.passed), read(sample.failed)], {
        concurrency: "unbounded",
      });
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
