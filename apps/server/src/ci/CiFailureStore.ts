/**
 * What the failure alerts remember across restarts (migrations 144 and 147): the
 * streams of runs being followed, the last complete look at each repository,
 * and the user's switches. Read once, then kept in memory; every change is in
 * SQLite before anyone sees it.
 */
import { IsoDateTime } from "@threadlines/contracts";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { type FailureStream, OpenFailure, RunPosition } from "./ciFailureRules.ts";

export class CiFailureStoreError extends Data.TaggedError("CiFailureStoreError")<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export interface CompleteLook {
  /** Runs created before this were listed: the next look lists from here. */
  readonly readFrom: string;
  /** Older runs that failed before this were dealt with. */
  readonly failedFrom: string;
  /** Runs that had not ended yet, by id, newest first. */
  readonly unfinished: ReadonlyArray<string>;
}

export interface SwitchChoice {
  readonly enabled: boolean;
  readonly changedAt: string;
}

export interface RepositoryRecord {
  /** Null until the host said. */
  readonly administers: boolean | null;
  readonly look: CompleteLook | null;
  /** Null while the user has not chosen. */
  readonly choice: SwitchChoice | null;
}

export interface CiFailureState {
  /** Counts up when a signed-in account may have changed. */
  readonly epoch: number;
  readonly streams: ReadonlyMap<string, FailureStream>;
  readonly repositories: ReadonlyMap<string, RepositoryRecord>;
}

const UNKNOWN_REPOSITORY: RepositoryRecord = { administers: null, look: null, choice: null };

export const recordOf = (state: CiFailureState, repositoryKey: string): RepositoryRecord =>
  state.repositories.get(repositoryKey) ?? UNKNOWN_REPOSITORY;

export const isWatched = (record: RepositoryRecord): boolean =>
  record.choice?.enabled ?? record.administers === true;

export const streamsOf = (
  state: CiFailureState,
  repositoryKey: string,
): Map<string, FailureStream> =>
  new Map([...state.streams].filter(([, stream]) => stream.repositoryKey === repositoryKey));

export interface CiFailureStoreShape {
  readonly current: Effect.Effect<CiFailureState>;
  /** Ignored when `epoch` is over. */
  readonly saveAccess: (input: {
    readonly epoch: number;
    readonly repositoryKey: string;
    readonly administers: boolean;
  }) => Effect.Effect<void, CiFailureStoreError>;
  /**
   * Saves a complete look and the streams that follow from it, together.
   * Ignored when the epoch `startedFrom` was read in is over, or the
   * repository's switch changed since.
   */
  readonly saveLook: (input: {
    readonly startedFrom: CiFailureState;
    readonly repositoryKey: string;
    readonly look: CompleteLook;
    readonly follow: (
      known: ReadonlyMap<string, FailureStream>,
    ) => ReadonlyMap<string, FailureStream>;
  }) => Effect.Effect<void, CiFailureStoreError>;
  /** The user looked at these failures. Unknown ids are ignored. */
  readonly markSeen: (failureIds: ReadonlySet<string>) => Effect.Effect<void, CiFailureStoreError>;
  /** The newest choice wins; an older one, or the same again, changes nothing. */
  readonly choose: (
    repositoryKey: string,
    choice: SwitchChoice,
  ) => Effect.Effect<void, CiFailureStoreError>;
  /** What became of a phone alert. Ignored when the failure is gone. */
  readonly saveNotice: (input: {
    readonly streamKey: string;
    readonly failureId: string;
    readonly settled: ReadonlyArray<string>;
    /** Whether a phone is still to get it. */
    readonly owed: boolean;
  }) => Effect.Effect<void, CiFailureStoreError>;
  /**
   * The account can't see this repository: forgets all but the switch, which
   * is the user's and not the account's. Ignored when `epoch` is over.
   */
  readonly forgetRepository: (input: {
    readonly epoch: number;
    readonly repositoryKey: string;
  }) => Effect.Effect<void, CiFailureStoreError>;
  /** Reads that are under way now won't be saved. */
  readonly nextEpoch: Effect.Effect<void>;
}

export class CiFailureStore extends Context.Service<CiFailureStore, CiFailureStoreShape>()(
  "threadlines/ci/CiFailureStore",
) {}

const FailureJson = Schema.fromJsonString(OpenFailure);
const encodeFailure = Schema.encodeEffect(FailureJson);
const StreamRow = Schema.Struct({
  key: Schema.String,
  repositoryKey: Schema.String,
  ...RunPosition.fields,
  endedAt: Schema.NullOr(IsoDateTime),
  failure: Schema.NullOr(FailureJson),
});
const decodeStreamRow = Schema.decodeUnknownOption(StreamRow);
const UnfinishedJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeUnfinished = Schema.decodeUnknownOption(UnfinishedJson);

interface RepositoryRow {
  readonly key: string;
  readonly administers: number | null;
  readonly readFrom: string | null;
  readonly failedFrom: string | null;
  readonly unfinished: string | null;
  readonly enabled: number | null;
  readonly changedAt: string | null;
}

/** What a change writes; null removes a stream. */
interface Changes {
  readonly streams: ReadonlyMap<string, FailureStream | null>;
  readonly repositories: ReadonlyMap<string, RepositoryRecord>;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const lock = yield* Semaphore.make(1);

  const load = Effect.gen(function* () {
    const streams = new Map<string, FailureStream>();
    const streamRows = yield* sql`
      SELECT stream_key AS "key", repository_key AS "repositoryKey", run_id AS "runId",
        run_attempt AS "attempt", run_created_at AS "createdAt", run_ended_at AS "endedAt",
        failure_json AS "failure"
      FROM ci_failure_streams
    `;
    for (const row of streamRows) {
      const decoded = decodeStreamRow(row);
      if (Option.isNone(decoded)) continue;
      const { key, repositoryKey, failure, endedAt, ...position } = decoded.value;
      const latest = endedAt === null ? position : { ...position, endedAt };
      streams.set(key, { key, repositoryKey, latest, failure });
    }
    const repositories = new Map<string, RepositoryRecord>();
    const repositoryRows = yield* sql<RepositoryRow>`
      SELECT repository_key AS "key", administers, read_from AS "readFrom",
        failed_from AS "failedFrom", unfinished_json AS "unfinished", enabled, changed_at AS "changedAt"
      FROM ci_failure_repositories
    `;
    for (const row of repositoryRows) {
      repositories.set(row.key, {
        administers: row.administers === null ? null : row.administers === 1,
        look:
          row.readFrom === null || row.failedFrom === null
            ? null
            : {
                readFrom: row.readFrom,
                failedFrom: row.failedFrom,
                unfinished: Option.getOrElse(decodeUnfinished(row.unfinished), () => []),
              },
        choice:
          row.enabled === null || row.changedAt === null
            ? null
            : { enabled: row.enabled === 1, changedAt: row.changedAt },
      });
    }
    return { epoch: 0, streams, repositories } satisfies CiFailureState;
  });

  let state: CiFailureState = yield* load.pipe(
    Effect.catch((cause) =>
      Effect.logWarning("ci alerts: reading what is stored failed", { cause }).pipe(
        Effect.as<CiFailureState>({ epoch: 0, streams: new Map(), repositories: new Map() }),
      ),
    ),
  );

  const writeStream = (key: string, stream: FailureStream | null) =>
    Effect.gen(function* () {
      if (stream === null) {
        yield* sql`DELETE FROM ci_failure_streams WHERE stream_key = ${key}`;
        return;
      }
      const { latest } = stream;
      const failure = stream.failure === null ? null : yield* encodeFailure(stream.failure);
      yield* sql`
        INSERT INTO ci_failure_streams (
          stream_key, repository_key, run_id, run_attempt, run_created_at, run_ended_at, failure_json
        ) VALUES (
          ${key}, ${stream.repositoryKey}, ${latest.runId}, ${latest.attempt}, ${latest.createdAt},
          ${latest.endedAt ?? null}, ${failure}
        )
        ON CONFLICT(stream_key) DO UPDATE SET
          run_id = excluded.run_id,
          run_attempt = excluded.run_attempt,
          run_created_at = excluded.run_created_at,
          run_ended_at = excluded.run_ended_at,
          failure_json = excluded.failure_json
      `;
    });

  const writeRepository = (key: string, { administers, look, choice }: RepositoryRecord) =>
    sql`
      INSERT INTO ci_failure_repositories (
        repository_key, administers, read_from, failed_from, unfinished_json, enabled, changed_at
      ) VALUES (
        ${key}, ${administers === null ? null : administers ? 1 : 0}, ${look?.readFrom ?? null},
        ${look?.failedFrom ?? null}, ${look === null ? null : JSON.stringify(look.unfinished)},
        ${choice === null ? null : choice.enabled ? 1 : 0},
        ${choice?.changedAt ?? null}
      )
      ON CONFLICT(repository_key) DO UPDATE SET
        administers = excluded.administers,
        read_from = excluded.read_from,
        failed_from = excluded.failed_from,
        unfinished_json = excluded.unfinished_json,
        enabled = excluded.enabled,
        changed_at = excluded.changed_at
    `;

  /** One change at a time: decided from the state as it is then, saved, then visible. */
  const change = (operation: string, decide: () => Changes | null) =>
    Effect.gen(function* () {
      const changes = decide();
      if (changes === null) return;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (const [key, stream] of changes.streams) yield* writeStream(key, stream);
          for (const [key, record] of changes.repositories) yield* writeRepository(key, record);
        }),
      );
      const streams = new Map(state.streams);
      for (const [key, stream] of changes.streams) {
        if (stream === null) streams.delete(key);
        else streams.set(key, stream);
      }
      state = {
        ...state,
        streams,
        repositories: new Map([...state.repositories, ...changes.repositories]),
      };
    }).pipe(
      Effect.uninterruptible,
      lock.withPermits(1),
      Effect.mapError((cause) => new CiFailureStoreError({ operation, cause })),
    );

  /** A new record. Watching that starts or stops forgets the past, so it starts with a first look. */
  const withRecord = (key: string, next: RepositoryRecord): Changes => {
    if (isWatched(recordOf(state, key)) === isWatched(next)) {
      return { streams: new Map(), repositories: new Map([[key, next]]) };
    }
    return {
      streams: new Map([...streamsOf(state, key).keys()].map((stream) => [stream, null])),
      repositories: new Map([[key, { ...next, look: null }]]),
    };
  };

  /** Rewrites the open failures `update` returns something for. */
  const changeFailures = (
    operation: string,
    update: (failure: OpenFailure, stream: FailureStream) => OpenFailure | null,
  ) =>
    change(operation, () => {
      const streams = new Map<string, FailureStream>();
      for (const [key, stream] of state.streams) {
        const failure = stream.failure === null ? null : update(stream.failure, stream);
        if (failure !== null) streams.set(key, { ...stream, failure });
      }
      return streams.size === 0 ? null : { streams, repositories: new Map() };
    });

  return CiFailureStore.of({
    current: Effect.sync(() => state),
    saveAccess: ({ epoch, repositoryKey, administers }) =>
      change("saveAccess", () => {
        const record = recordOf(state, repositoryKey);
        return epoch !== state.epoch || record.administers === administers
          ? null
          : withRecord(repositoryKey, { ...record, administers });
      }),
    saveLook: ({ startedFrom, repositoryKey, look, follow }) =>
      change("saveLook", () => {
        const record = recordOf(state, repositoryKey);
        if (
          startedFrom.epoch !== state.epoch ||
          !isWatched(record) ||
          recordOf(startedFrom, repositoryKey).look?.failedFrom !== record.look?.failedFrom
        ) {
          return null;
        }
        const known = streamsOf(state, repositoryKey);
        const next = follow(known);
        const streams = new Map<string, FailureStream | null>();
        for (const key of known.keys()) if (!next.has(key)) streams.set(key, null);
        for (const [key, stream] of next) if (known.get(key) !== stream) streams.set(key, stream);
        return { streams, repositories: new Map([[repositoryKey, { ...record, look }]]) };
      }),
    markSeen: (failureIds) =>
      changeFailures("markSeen", (failure) =>
        failure.seen || !failureIds.has(failure.id)
          ? null
          : { ...failure, seen: true, notice: null },
      ),
    choose: (repositoryKey, choice) =>
      change("choose", () => {
        const record = recordOf(state, repositoryKey);
        return record.choice !== null &&
          Date.parse(record.choice.changedAt) >= Date.parse(choice.changedAt)
          ? null
          : withRecord(repositoryKey, { ...record, choice });
      }),
    saveNotice: ({ streamKey, failureId, settled, owed }) =>
      changeFailures("saveNotice", (failure, stream) =>
        stream.key === streamKey && failure.id === failureId && failure.notice !== null
          ? { ...failure, notice: owed ? { settled } : null }
          : null,
      ),
    forgetRepository: ({ epoch, repositoryKey }) =>
      change("forgetRepository", () => {
        const { administers, look, choice } = recordOf(state, repositoryKey);
        if (epoch !== state.epoch || (administers === null && look === null)) return null;
        return {
          streams: new Map([...streamsOf(state, repositoryKey).keys()].map((key) => [key, null])),
          repositories: new Map([[repositoryKey, { administers: null, look: null, choice }]]),
        };
      }),
    nextEpoch: Effect.sync(() => {
      state = { ...state, epoch: state.epoch + 1 };
    }).pipe(lock.withPermits(1)),
  });
});

export const layer = Layer.effect(CiFailureStore, make);
