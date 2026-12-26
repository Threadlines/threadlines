/**
 * The runs the Insights are counted from (migration 151). A UTC day is written
 * whole or not at all, so what is kept of it is everything it had when it was
 * read.
 */
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  type HistoryDay,
  HistoryJob,
  type HistoryRun,
  KEEP_DAYS,
  type SampledRun,
  utcDay,
} from "./ciInsightRules.ts";
import { isFinished } from "./ciShared.ts";

export class CiHistoryStoreError extends Data.TaggedError("CiHistoryStoreError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export interface CiHistoryStoreShape {
  readonly days: (
    repositoryKey: string,
  ) => Effect.Effect<ReadonlyArray<HistoryDay>, CiHistoryStoreError>;
  /** The runs of `since` (a UTC day) and later. */
  readonly runs: (
    repositoryKey: string,
    since: number,
  ) => Effect.Effect<ReadonlyArray<HistoryRun>, CiHistoryStoreError>;
  /**
   * Replaces the days from `from` to `to` with `runs`, all there are in them.
   * Days too old to count are dropped, whichever repository they are of.
   */
  readonly saveDays: (input: {
    readonly repositoryKey: string;
    readonly from: number;
    readonly to: number;
    readonly runs: ReadonlyArray<HistoryRun>;
    readonly readAt: number;
  }) => Effect.Effect<void, CiHistoryStoreError>;
  /** Takes the days before `day` as they are: the host no longer lists that far back. */
  readonly settleBefore: (
    repositoryKey: string,
    day: number,
    readAt: number,
  ) => Effect.Effect<void, CiHistoryStoreError>;
  /** Forgets the days before `day`: what came between them and it is not known. */
  readonly dropBefore: (
    repositoryKey: string,
    day: number,
  ) => Effect.Effect<void, CiHistoryStoreError>;
  /** A run's jobs in that attempt, or null when they were not read. */
  readonly jobs: (
    repositoryKey: string,
    sampled: SampledRun,
  ) => Effect.Effect<ReadonlyArray<HistoryJob> | null, CiHistoryStoreError>;
  readonly saveJobs: (
    repositoryKey: string,
    sampled: SampledRun,
    jobs: ReadonlyArray<HistoryJob>,
  ) => Effect.Effect<void, CiHistoryStoreError>;
}

export class CiHistoryStore extends Context.Service<CiHistoryStore, CiHistoryStoreShape>()(
  "threadlines/ci/CiHistoryStore",
) {}

/** With the attempt, because a run that goes on after it was read has other jobs. */
const JobsJson = Schema.fromJsonString(
  Schema.Struct({ attempt: Schema.Number, jobs: Schema.Array(HistoryJob) }),
);
const decodeJobs = Schema.decodeUnknownOption(JobsJson);
const encodeJobs = Schema.encodeEffect(JobsJson);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const failsAs =
    (operation: string) =>
    <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, CiHistoryStoreError> =>
      effect.pipe(Effect.mapError((cause) => new CiHistoryStoreError({ operation, cause })));

  const writeRun = (repositoryKey: string, run: HistoryRun) => sql`
    INSERT INTO ci_history_runs (
      repository_key, run_id, day, workflow_id, workflow_name, kind, event, title, status,
      attempt, created_at, started_at, ended_at
    ) VALUES (
      ${repositoryKey}, ${run.id}, ${utcDay(run.createdAt)}, ${run.workflowId},
      ${run.workflowName}, ${run.kind}, ${run.event}, ${run.title}, ${run.status},
      ${run.attempt}, ${run.createdAt}, ${run.startedAt}, ${run.endedAt}
    )
    ON CONFLICT (repository_key, run_id) DO UPDATE SET
      workflow_name = excluded.workflow_name,
      title = excluded.title,
      status = excluded.status,
      attempt = excluded.attempt,
      started_at = excluded.started_at,
      ended_at = excluded.ended_at,
      jobs_json = CASE
        WHEN attempt = excluded.attempt AND ended_at = excluded.ended_at THEN jobs_json
      END
  `;

  return CiHistoryStore.of({
    days: (repositoryKey) =>
      sql<HistoryDay>`
        SELECT day, read_at AS "readAt", unfinished, (
          SELECT COUNT(*) FROM ci_history_runs AS run
          WHERE run.repository_key = known.repository_key AND run.day = known.day
        ) AS "runs"
        FROM ci_history_days AS known
        WHERE repository_key = ${repositoryKey}
      `.pipe(failsAs("days")),
    runs: (repositoryKey, since) =>
      sql<HistoryRun>`
        SELECT run_id AS "id", workflow_id AS "workflowId", workflow_name AS "workflowName", kind,
          event, title, status, attempt, created_at AS "createdAt", started_at AS "startedAt",
          ended_at AS "endedAt"
        FROM ci_history_runs
        WHERE repository_key = ${repositoryKey} AND day >= ${since}
      `.pipe(failsAs("runs")),
    saveDays: ({ repositoryKey, from, to, runs, readAt }) =>
      Effect.gen(function* () {
        const unfinished = new Map<number, number>();
        for (const { status, createdAt } of runs) {
          const day = utcDay(createdAt);
          if (!isFinished(status)) unfinished.set(day, (unfinished.get(day) ?? 0) + 1);
        }
        yield* sql`
          DELETE FROM ci_history_runs
          WHERE repository_key = ${repositoryKey} AND day BETWEEN ${from} AND ${to}
            AND run_id NOT IN (SELECT value FROM json_each(${JSON.stringify(runs.map(({ id }) => id))}))
        `;
        for (const run of runs) yield* writeRun(repositoryKey, run);
        for (let day = from; day <= to; day += 1) {
          yield* sql`
            INSERT OR REPLACE INTO ci_history_days (repository_key, day, read_at, unfinished)
            VALUES (${repositoryKey}, ${day}, ${readAt}, ${unfinished.get(day) ?? 0})
          `;
        }
        const oldest = utcDay(readAt) - KEEP_DAYS + 1;
        yield* sql`DELETE FROM ci_history_days WHERE day < ${oldest}`;
        yield* sql`DELETE FROM ci_history_runs WHERE day < ${oldest}`;
      }).pipe(sql.withTransaction, failsAs("saveDays")),
    settleBefore: (repositoryKey, day, readAt) =>
      sql`
        UPDATE ci_history_days SET read_at = ${readAt}
        WHERE repository_key = ${repositoryKey} AND day < ${day}
      `.pipe(Effect.asVoid, failsAs("settleBefore")),
    dropBefore: (repositoryKey, day) =>
      Effect.gen(function* () {
        yield* sql`
          DELETE FROM ci_history_days WHERE repository_key = ${repositoryKey} AND day < ${day}
        `;
        yield* sql`
          DELETE FROM ci_history_runs WHERE repository_key = ${repositoryKey} AND day < ${day}
        `;
      }).pipe(sql.withTransaction, failsAs("dropBefore")),
    jobs: (repositoryKey, { run, attempt }) =>
      sql<{ readonly jobs: string | null }>`
        SELECT jobs_json AS "jobs" FROM ci_history_runs
        WHERE repository_key = ${repositoryKey} AND run_id = ${run.id}
      `.pipe(
        Effect.map(([row]) =>
          Option.match(decodeJobs(row?.jobs), {
            onNone: () => null,
            onSome: (kept) => (kept.attempt === attempt ? kept.jobs : null),
          }),
        ),
        failsAs("jobs"),
      ),
    saveJobs: (repositoryKey, { run, attempt }, jobs) =>
      encodeJobs({ attempt, jobs }).pipe(
        Effect.flatMap(
          (json) => sql`
            UPDATE ci_history_runs SET jobs_json = ${json}
            WHERE repository_key = ${repositoryKey} AND run_id = ${run.id}
              AND attempt = ${run.attempt} AND ended_at = ${run.endedAt}
          `,
        ),
        failsAs("saveJobs"),
      ),
  });
});

export const layer = Layer.effect(CiHistoryStore, make);
