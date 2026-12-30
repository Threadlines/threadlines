/**
 * Tells the user when main or a release fails (docs/design/ci-page.md,
 * "Failure alerts"): looks at each watched repository every few minutes,
 * remembers what is broken (CiFailureStore), and sends the phone alert. The
 * rules of what is news are in ciFailureRules.
 */
import {
  type CiAccess,
  type CiAlertsSnapshot,
  type CiAlertsUpdateInput,
  type CiClientInput,
  type CiFailure,
  type CiRepository,
  type CiRepositoryRef,
  type CiRun,
  CiServiceError,
} from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { PushAlerts } from "../pushAlerts/PushAlerts.ts";
import {
  compareRunIds,
  countsForAlerts,
  failureNoticeText,
  failurePath,
  type FailureStream,
  followRuns,
  isUnfinished,
  LOOK_BACK_MS,
  type LookContext,
  PHONE_NOTICE_MAX_AGE_MS,
  repositoryKey,
  streamKey,
} from "./ciFailureRules.ts";
import * as CiFailureStore from "./CiFailureStore.ts";
import { CiService } from "./CiService.ts";

export interface CiFailureAlertsShape {
  /** What is broken and which repositories are watched, now and after each change. */
  readonly snapshots: (client: CiClientInput) => Stream.Stream<CiAlertsSnapshot, CiServiceError>;
  readonly updateAlerts: (
    input: CiAlertsUpdateInput,
  ) => Effect.Effect<CiAlertsSnapshot, CiServiceError>;
  /**
   * Some signed-in account may have changed. What is stored stays hidden until
   * the account of today proves it can see the repository. Call it after
   * CiService.invalidateAuthCaches.
   */
  readonly invalidateAuthCaches: Effect.Effect<void>;
}

export class CiFailureAlerts extends Context.Service<CiFailureAlerts, CiFailureAlertsShape>()(
  "threadlines/ci/CiFailureAlerts",
) {}

const MINUTE_MS = 60_000;
const LOOK_EVERY_MS = 3 * MINUTE_MS;
/** Past this many watched repositories each one is looked at less often. */
const REPOSITORIES_AT_FULL_PACE = 15;
/** Leaves the server's start alone. */
const START_DELAY_MS = 30_000;
/** How often to check for a repository that is due and someone to tell. */
const WAKE_EVERY_MS = 30_000;
const LOOKS_AT_ONCE = 3;
const END_READS_AT_ONCE = 3;
const PAGE_SIZE = 100;
/** 1,000 runs, the most GitHub lists for one question. */
const MAX_PAGES = 10;
/** Read again each time, for a run the host lists late. */
const OVERLAP_MS = 10 * MINUTE_MS;
/** A failed older run counts as new when it ended this long before the last look, or later. */
const LATE_FAILURE_MARGIN_MS = 60 * MINUTE_MS;
/** Of each of these one look reads only so many; the rest have their turn in the next. */
const MAX_UNFINISHED_READS = 10;
const MAX_BROKEN_READS = 5;
const MAX_JOB_READS = 5;
const MAX_WORKFLOW_READS = 5;
/** The most unfinished runs followed in one repository. */
const MAX_UNFINISHED = 50;
const ACCESS_FRESH_MS = 6 * 60 * MINUTE_MS;
const ACCESS_RETRY_MS = 10 * MINUTE_MS;

/** The host's word that this account may not see the repository. Most hide a private one as missing. */
const isRefusal = (error: CiServiceError) =>
  error.reason === "not-found" || error.reason === "forbidden";

/** Whole seconds, as the host's search takes them. */
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

const refOf = (repository: CiRepository): CiRepositoryRef => ({
  projectId: repository.projectId,
  repository: repository.repository,
  host: repository.host,
});

const make = Effect.gen(function* () {
  const ci = yield* CiService;
  const pushAlerts = yield* PushAlerts;
  const store = yield* CiFailureStore.CiFailureStore;
  const bell = yield* Queue.sliding<void>(1);
  const snapshotRef = yield* SubscriptionRef.make<CiAlertsSnapshot | null>(null);

  let subscribers = 0;
  let repositories: ReadonlyArray<CiRepository> | null = null;
  let repositoriesReadAt = 0;
  const startedAt = yield* Clock.currentTimeMillis;
  /** What the account of today may do, once it could read the repository. */
  const accesses = new Map<string, { readonly access: CiAccess | null; readonly at: number }>();
  /** When each repository last had its turn, whatever came of it. */
  const lookedAt = new Map<string, number>();
  /** When a run was last read by itself, so they take turns. Ids can repeat between repositories. */
  const readAt = new Map<string, number>();
  const turnKey = (ref: CiRepositoryRef, runId: string) => `${ref.host}/${ref.repository}/${runId}`;

  // ----- what clients see ---------------------------------------------------------

  const publish = Effect.gen(function* () {
    if (repositories === null) return;
    const state = yield* store.current;
    const failures: CiFailure[] = [];
    const watched = repositories.map((repository) => {
      const key = repositoryKey(repository);
      const record = CiFailureStore.recordOf(state, key);
      const enabled = CiFailureStore.isWatched(record);
      if (enabled && accesses.get(key)?.access) {
        for (const { failure } of CiFailureStore.streamsOf(state, key).values()) {
          if (failure === null) continue;
          failures.push({
            id: failure.id,
            projectId: repository.projectId,
            host: failure.host,
            repository: failure.repository,
            runId: failure.runId,
            workflowName: failure.workflowName,
            title: failure.title,
            kind: failure.kind,
            branch: failure.branch,
            job: failure.job,
            url: failure.url,
            failedAt: failure.failedAt,
            // A client that starts together with this server would take what
            // was announced before for news once access is read again.
            announce:
              failure.announce &&
              failure.announcedAt !== null &&
              Date.parse(failure.announcedAt) >= startedAt,
            seen: failure.seen,
          });
        }
      }
      return {
        host: repository.host,
        repository: repository.repository,
        enabled,
        changedAt: record.choice?.changedAt ?? null,
      };
    });
    const next: CiAlertsSnapshot = {
      repositories: watched,
      failures: failures.toSorted(
        (left, right) => Date.parse(right.failedAt) - Date.parse(left.failedAt),
      ),
    };
    const before = yield* SubscriptionRef.get(snapshotRef);
    if (JSON.stringify(before) !== JSON.stringify(next)) {
      yield* SubscriptionRef.set(snapshotRef, next);
    }
  });

  const refreshRepositories = Effect.gen(function* () {
    const read = yield* ci.repositories({ allHosts: true });
    repositories = read.repositories;
    repositoriesReadAt = yield* Clock.currentTimeMillis;
    yield* publish;
  });
  const ensureRepositories = Effect.suspend(() =>
    repositories === null ? refreshRepositories : Effect.void,
  );

  // ----- looking --------------------------------------------------------------------

  /** The account can't see it, so nothing from an account that could may show. */
  const forget = (repository: CiRepository, epoch: number) =>
    Effect.gen(function* () {
      if ((yield* store.current).epoch !== epoch) return;
      const key = repositoryKey(repository);
      accesses.set(key, { access: null, at: yield* Clock.currentTimeMillis });
      yield* publish;
      yield* store.forgetRepository({ epoch, repositoryKey: key });
      yield* publish;
    });

  /** Asks what the account may do here, unless it did lately. */
  const refreshAccess = (repository: CiRepository) =>
    Effect.gen(function* () {
      const key = repositoryKey(repository);
      const now = yield* Clock.currentTimeMillis;
      const known = accesses.get(key);
      if (known && now - known.at < (known.access ? ACCESS_FRESH_MS : ACCESS_RETRY_MS)) return;
      if (yield* ci.holdingBack(repository.host)) return;
      const { epoch } = yield* store.current;
      let refused = false;
      const access = yield* ci.access(refOf(repository)).pipe(
        Effect.catch((error) => {
          refused = isRefusal(error);
          return Effect.logDebug("ci alerts: reading access failed", {
            repository: key,
            detail: error.detail,
          }).pipe(Effect.as(null));
        }),
      );
      if ((yield* store.current).epoch !== epoch) return;
      if (refused) return yield* forget(repository, epoch);
      accesses.set(key, { access: access ?? known?.access ?? null, at: now });
      if (access === null) return;
      yield* store.saveAccess({
        epoch,
        repositoryKey: key,
        administers: access.canAdminister,
      });
    });

  /** Every run created since then, newest first. `cutOff`: there were more than the host lists. */
  const readRunsSince = (ref: CiRepositoryRef, createdSince: string) =>
    Effect.gen(function* () {
      const runs: CiRun[] = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const read = yield* ci.scanRuns(ref, { createdSince, page, perPage: PAGE_SIZE });
        runs.push(...read.runs);
        if (!read.hasMore) return { runs, cutOff: false };
      }
      return { runs, cutOff: true };
    });

  /**
   * Whether a run ended since then. Its own date doesn't say: GitHub changes it
   * again when it deletes the run's logs, 90 days later by default.
   */
  const endedSince = (ref: CiRepositoryRef, run: CiRun, since: number) =>
    Effect.gen(function* () {
      if (run.endedAt !== undefined) return Date.parse(run.endedAt) >= since;
      // A run that failed before it had a job ended as it started.
      const endedAt = (yield* ci.jobsEndedAt(ref, run)) ?? run.startedAt;
      return Date.parse(endedAt) >= since;
    }).pipe(
      // Deleted on the host by now.
      Effect.catch((error) =>
        error.reason === "not-found" ? Effect.succeed(false) : Effect.fail(error),
      ),
    );

  /** Runs that failed lately without being in the list: they are older, and were slow or ran again. */
  const readOlderFailures = (input: {
    readonly ref: CiRepositoryRef;
    readonly key: string;
    readonly defaultBranch: string;
    readonly failedSince: number;
    readonly known: ReadonlyMap<string, FailureStream>;
    readonly listed: { readonly runs: ReadonlyArray<CiRun>; readonly cutOff: boolean };
    readonly firstLook: boolean;
  }) =>
    Effect.gen(function* () {
      const { ref, listed } = input;
      const failed = { failedOnly: true, page: 1, perPage: PAGE_SIZE };
      const everywhere = yield* ci.scanRuns(ref, failed);
      const found = new Map(everywhere.runs.map((run) => [run.id, run]));
      if (everywhere.hasMore) {
        // Failed pull requests can fill the page.
        const main = yield* ci.scanRuns(ref, { ...failed, branch: input.defaultBranch });
        for (const run of main.runs) found.set(run.id, run);
        // So can they for a release that went on after days at a manual step.
        for (const event of yield* ci.releaseEvents(ref)) {
          const releases = yield* ci.scanRuns(ref, { ...failed, event });
          for (const run of releases.runs) found.set(run.id, run);
        }
      }
      const inList = new Set(listed.runs.map((run) => run.id));
      const failedLately = yield* Effect.filter(
        [...found.values()].filter(
          (run) =>
            countsForAlerts(run) &&
            !inList.has(run.id) &&
            Date.parse(run.updatedAt) >= input.failedSince,
        ),
        (run) => endedSince(ref, run, input.failedSince),
        { concurrency: END_READS_AT_ONCE },
      );
      const runs: CiRun[] = [];
      /** By workflow: failures that a run we know nothing of may have fixed since. */
      const doubtful = new Map<string, CiRun[]>();
      for (const run of failedLately) {
        if (!listed.cutOff && input.known.has(streamKey(input.key, run))) {
          runs.push(run);
          continue;
        }
        const others = doubtful.get(run.workflowId);
        if (others) others.push(run);
        else doubtful.set(run.workflowId, [run]);
      }
      // The first look checks them all: one left for the next look would be announced there.
      const checked = [...doubtful].slice(0, input.firstLook ? doubtful.size : MAX_WORKFLOW_READS);
      for (const [workflowId, failures] of checked) {
        const newer = yield* ci
          .scanRuns(ref, {
            workflowId,
            createdSince: iso(Math.min(...failures.map((run) => Date.parse(run.createdAt)))),
            page: 1,
            perPage: PAGE_SIZE,
          })
          .pipe(
            // The workflow is gone, so nothing newer can have passed.
            Effect.catch((error) =>
              error.reason === "not-found" ? Effect.succeed({ runs: [] }) : Effect.fail(error),
            ),
          );
        const streams = new Set(failures.map((run) => streamKey(input.key, run)));
        runs.push(
          ...failures,
          ...newer.runs.filter((run) => streams.has(streamKey(input.key, run))),
        );
      }
      return { runs, complete: checked.length === doubtful.size };
    });

  /** Reads runs one by one, those that waited longest first. Null: it was deleted on the host. */
  const readSingly = (ref: CiRepositoryRef, runIds: ReadonlyArray<string>, atMost: number) =>
    Effect.gen(function* () {
      const read = new Map<string, CiRun | null>();
      const lastTurn = (runId: string) => readAt.get(turnKey(ref, runId)) ?? 0;
      const inTurn = runIds.toSorted((left, right) => lastTurn(left) - lastTurn(right));
      for (const runId of inTurn.slice(0, atMost)) {
        readAt.set(turnKey(ref, runId), yield* Clock.currentTimeMillis);
        const run = yield* ci
          .readRun(ref, runId)
          .pipe(
            Effect.catch((error) =>
              error.reason === "not-found" ? Effect.succeed(null) : Effect.fail(error),
            ),
          );
        read.set(runId, run);
      }
      return read;
    });

  /** Which job failed, for the failures that don't say yet. A failed read is tried in the next look. */
  const readJobs = (ref: CiRepositoryRef, streams: ReadonlyMap<string, FailureStream>) =>
    Effect.gen(function* () {
      const wanted = [...streams.values()]
        .flatMap(({ failure }) => (failure !== null && !failure.jobRead ? [failure] : []))
        .toSorted((left, right) => Date.parse(right.failedAt) - Date.parse(left.failedAt))
        .slice(0, MAX_JOB_READS);
      const jobs = new Map<string, string | null>();
      for (const { id, runId, attempt, endedAt } of wanted) {
        const run = { id: runId, attempt, ...(endedAt === undefined ? {} : { endedAt }) };
        yield* ci.failureOf(ref, run).pipe(
          Effect.tap((failure) => Effect.sync(() => jobs.set(id, failure?.job ?? null))),
          Effect.ignore,
        );
      }
      return jobs;
    });

  const lookAt = (repository: CiRepository) =>
    Effect.gen(function* () {
      const key = repositoryKey(repository);
      const access = accesses.get(key)?.access;
      if (!access) return;
      const ref = refOf(repository);
      const startedFrom = yield* store.current;
      const known = CiFailureStore.streamsOf(startedFrom, key);
      const last = CiFailureStore.recordOf(startedFrom, key).look;
      const now = yield* Clock.currentTimeMillis;
      const oldest = now - LOOK_BACK_MS;
      const since = last === null ? oldest : Math.max(oldest, Date.parse(last.readFrom));

      const listed = yield* readRunsSince(ref, iso(since));
      const older = yield* readOlderFailures({
        ref,
        key,
        defaultBranch: access.defaultBranch,
        failedSince: last === null ? oldest : Math.max(oldest, Date.parse(last.failedFrom)),
        known,
        listed,
        firstLook: last === null,
      });
      const read = new Map<string, CiRun | null>();
      for (const run of [...listed.runs, ...older.runs]) read.set(run.id, run);
      const unread = (runIds: ReadonlyArray<string>) => runIds.filter((runId) => !read.has(runId));

      const unfinished = last?.unfinished ?? [];
      const ended = yield* readSingly(ref, unread(unfinished), MAX_UNFINISHED_READS);
      for (const [runId, run] of ended) read.set(runId, run);
      const broken = [...known.values()]
        .filter((stream) => stream.failure !== null)
        .map((stream) => stream.latest.runId);
      const again = yield* readSingly(ref, unread(broken), MAX_BROKEN_READS);
      for (const [runId, run] of again) read.set(runId, run);
      const runs = [...read.values()].filter((run) => run !== null);

      const context: LookContext = {
        host: repository.host,
        repository: repository.repository,
        now,
        firstLook: last === null,
      };
      const jobs = yield* readJobs(ref, followRuns(known, runs, context));

      // By the host's clock where it can be: this computer's may be ahead.
      const newest = Math.max(since, ...listed.runs.map((run) => Date.parse(run.createdAt)));
      const stillGoing = [
        ...unread(unfinished),
        ...runs.filter((run) => countsForAlerts(run) && isUnfinished(run)).map((run) => run.id),
      ];
      yield* store.saveLook({
        startedFrom,
        repositoryKey: key,
        look: {
          readFrom: iso(Math.min(now, newest) - OVERLAP_MS),
          // Stays where it was until every older failure had its check.
          failedFrom:
            last !== null && !older.complete ? last.failedFrom : iso(now - LATE_FAILURE_MARGIN_MS),
          unfinished: stillGoing
            .toSorted((left, right) => compareRunIds(right, left))
            .slice(0, MAX_UNFINISHED),
        },
        follow: (current) => {
          const next = followRuns(current, runs, context);
          for (const [stream, { latest }] of next) {
            if (read.get(latest.runId) === null) next.delete(stream);
          }
          for (const [stream, value] of next) {
            const job = value.failure === null ? undefined : jobs.get(value.failure.id);
            if (value.failure === null || value.failure.jobRead || job === undefined) continue;
            next.set(stream, { ...value, failure: { ...value.failure, job, jobRead: true } });
          }
          return next;
        },
      });
      yield* publish;
    });

  const look = (repository: CiRepository) =>
    Effect.gen(function* () {
      const { epoch } = yield* store.current;
      yield* lookAt(repository).pipe(
        Effect.catchIf(
          (error) => error._tag === "CiServiceError" && isRefusal(error),
          () => forget(repository, epoch),
        ),
      );
    });

  // ----- the phone --------------------------------------------------------------------

  const sendOwedNotices = (repository: CiRepository) =>
    Effect.gen(function* () {
      const key = repositoryKey(repository);
      for (const streamId of CiFailureStore.streamsOf(yield* store.current, key).keys()) {
        // Read again before each one: it may be seen, fixed or switched off by now.
        const state = yield* store.current;
        const failure = state.streams.get(streamId)?.failure;
        if (!failure || failure.notice === null) continue;
        if (!CiFailureStore.isWatched(CiFailureStore.recordOf(state, key))) return;
        if (!accesses.get(key)?.access) return;
        const settled = new Set(failure.notice.settled);
        const expiresAtMs = Date.parse(failure.failedAt) + PHONE_NOTICE_MAX_AGE_MS;
        let owed = false;
        if ((yield* Clock.currentTimeMillis) < expiresAtMs) {
          const results = yield* pushAlerts.sendNotice(
            {
              ...failureNoticeText(failure),
              alertId: failure.id,
              projectId: repository.projectId,
              ciPath: failurePath(failure),
              expiresAtMs,
            },
            settled,
          );
          for (const { registrationId, outcome } of results) {
            if (outcome === "retry") owed = true;
            else settled.add(registrationId);
          }
        }
        yield* store.saveNotice({
          streamKey: streamId,
          failureId: failure.id,
          settled: [...settled],
          owed,
        });
      }
    });

  // ----- taking turns ---------------------------------------------------------------

  /** Logs what went wrong and goes on, so one repository can't stop the others. */
  const logged =
    (what: string, repository?: CiRepository) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning(`ci alerts: ${what} failed`, {
                ...(repository ? { repository: repositoryKey(repository) } : {}),
                cause: Cause.pretty(cause),
              }),
        ),
      );

  const takeTurns = Effect.gen(function* () {
    if (subscribers === 0 && !(yield* pushAlerts.hasPhone)) return;
    const now = yield* Clock.currentTimeMillis;
    if (repositories === null || now - repositoriesReadAt >= LOOK_EVERY_MS) {
      yield* refreshRepositories.pipe(logged("listing repositories"));
    }
    const all = repositories ?? [];
    yield* Effect.forEach(
      all,
      (repository) => refreshAccess(repository).pipe(logged("saving access", repository)),
      { concurrency: LOOKS_AT_ONCE, discard: true },
    );
    yield* publish;

    const state = yield* store.current;
    const watched = all.filter((repository) =>
      CiFailureStore.isWatched(CiFailureStore.recordOf(state, repositoryKey(repository))),
    );
    const every = LOOK_EVERY_MS * Math.max(1, watched.length / REPOSITORIES_AT_FULL_PACE);
    const due = watched.filter((repository) => {
      const at = lookedAt.get(repositoryKey(repository));
      return at === undefined || now - at >= every || at > now;
    });
    yield* Effect.forEach(
      due,
      (repository) =>
        Effect.gen(function* () {
          lookedAt.set(repositoryKey(repository), now);
          if (!(yield* ci.holdingBack(repository.host))) {
            yield* look(repository).pipe(logged("a look", repository));
          }
          yield* sendOwedNotices(repository).pipe(logged("a phone alert", repository));
        }),
      { concurrency: LOOKS_AT_ONCE, discard: true },
    );
  });

  yield* Effect.forkScoped(
    Effect.gen(function* () {
      yield* Effect.sleep(Duration.millis(START_DELAY_MS));
      for (;;) {
        yield* takeTurns.pipe(logged("a round"));
        yield* Queue.take(bell).pipe(Effect.timeoutOption(Duration.millis(WAKE_EVERY_MS)));
      }
    }),
  );

  // ----- what clients ask -------------------------------------------------------------

  const updateAlerts: CiFailureAlertsShape["updateAlerts"] = (input) =>
    Effect.gen(function* () {
      yield* ensureRepositories;
      if (input.seen !== undefined && input.seen.length > 0) {
        yield* store.markSeen(new Set(input.seen));
      }
      // Without a time it is a default, not something the user chose.
      if (input.watch !== undefined && input.watch.changedAt !== null) {
        const key = repositoryKey(input.watch);
        const { enabled, changedAt } = input.watch;
        const before = CiFailureStore.isWatched(CiFailureStore.recordOf(yield* store.current, key));
        yield* store.choose(key, { enabled, changedAt });
        const after = CiFailureStore.isWatched(CiFailureStore.recordOf(yield* store.current, key));
        if (after && !before) {
          lookedAt.delete(key);
          yield* Queue.offer(bell, undefined);
        }
      }
      yield* publish;
      const snapshot = yield* SubscriptionRef.get(snapshotRef);
      return snapshot ?? { repositories: [], failures: [] };
    }).pipe(
      Effect.catchTag("CiFailureStoreError", () =>
        Effect.fail(
          new CiServiceError({
            operation: "updateAlerts",
            detail: "Couldn't save your alert setting. Try again.",
            reason: "failed",
          }),
        ),
      ),
    );

  /** For a client that knows GitHub only. */
  const onGitHub = (snapshot: CiAlertsSnapshot): CiAlertsSnapshot => {
    const others = new Set(
      (repositories ?? []).flatMap(({ provider, host }) => (provider === "github" ? [] : [host])),
    );
    return {
      repositories: snapshot.repositories.filter(({ host }) => !others.has(host)),
      failures: snapshot.failures.filter(({ host }) => !others.has(host)),
    };
  };

  const snapshots: CiFailureAlertsShape["snapshots"] = ({ allHosts }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            subscribers += 1;
          }),
          () =>
            Effect.sync(() => {
              subscribers -= 1;
            }),
        );
        yield* ensureRepositories;
        yield* Queue.offer(bell, undefined);
        return SubscriptionRef.changes(snapshotRef).pipe(
          Stream.filter((snapshot): snapshot is CiAlertsSnapshot => snapshot !== null),
          Stream.map((snapshot) => (allHosts === true ? snapshot : onGitHub(snapshot))),
        );
      }),
    );

  const invalidateAuthCaches = Effect.gen(function* () {
    yield* store.nextEpoch;
    accesses.clear();
    lookedAt.clear();
    yield* publish;
    yield* Queue.offer(bell, undefined);
  });

  return CiFailureAlerts.of({ snapshots, updateAlerts, invalidateAuthCaches });
});

/**
 * Starts looking by itself and stops with the layer. Needs CiService, the
 * server's own PushAlerts and SqlClient.
 */
export const layer = Layer.effect(CiFailureAlerts, make).pipe(Layer.provide(CiFailureStore.layer));
