/**
 * The one scan and the one clearing job of this server. Knows no folder and no
 * tool: the sources do (catalog/source.ts).
 */
import {
  StorageError,
  type StorageDrive,
  type StorageDriveOffer,
  type StorageJob,
  type StorageJobItem,
  type StorageReport,
  type StorageSnapshot,
  type StorageSpace,
} from "@threadlines/contracts";
import { randomUUIDv4 } from "@threadlines/shared/uuid";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberHandle from "effect/FiberHandle";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type {
  ClearOutcome,
  Collected,
  Described,
  MeasuredSize,
  SourceLine,
  StorageSource,
} from "./catalog/source.ts";
import { failedOutcome, skipped } from "./catalog/source.ts";
import {
  afterClearing,
  composeReport,
  fillRest,
  replaceSource,
  withoutOverlaps,
} from "./report.ts";
import type { makeSavedState, SavedReport } from "./savedState.ts";
import type { StorageInsightsShape } from "./StorageInsights.ts";
import type { StorageMeasureShape } from "./StorageMeasure.ts";

const STALE_AFTER_MS = 24 * 60 * 60 * 1_000;
const PROGRESS_EVERY_MS = 1_500;

export interface StorageJobsDeps {
  readonly platform: NodeJS.Platform;
  readonly measure: StorageMeasureShape;
  readonly sources: ReadonlyArray<StorageSource>;
  readonly saved: ReturnType<typeof makeSavedState>;
  readonly onBattery: Effect.Effect<boolean>;
  /** Whether a folder is on the drive the report describes. */
  readonly onMainDrive: (path: string) => Effect.Effect<boolean>;
  /** When automatic cleanup last took something, in epoch ms, which leaves the report behind. */
  readonly sweptAtMs?: Effect.Effect<number | null>;
  readonly offerDrive: (
    drives: ReadonlyArray<StorageDrive>,
  ) => Effect.Effect<StorageDriveOffer | null>;
  readonly useDrive: (offer: StorageDriveOffer) => Effect.Effect<void, StorageError>;
  /** Finishes folders an earlier run left half deleted. */
  readonly recover: Effect.Effect<void>;
  /** Hears how each clear ended, for the anonymous counts. */
  readonly cleared?: (summary: StorageClearSummary) => Effect.Effect<void>;
}

/** What one clear did: which kinds of thing and how much, never their names or places. */
export interface StorageClearSummary {
  /** The sources cleared from ("caches", "worktrees"), by their own fixed ids. */
  readonly sources: ReadonlyArray<string>;
  readonly doneCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
  /** Only what is known to have gone: some tools don't say. */
  readonly freedBytes: number;
}

interface State extends Omit<StorageSnapshot, "space"> {
  readonly space: StorageSpace | null;
}

const failed = (message: string) => new StorageError({ code: "failed", message });
const busy = (message: string) => new StorageError({ code: "busy", message });
const stale = (message = "These sizes are out of date. Scan again, then choose what to clear.") =>
  new StorageError({ code: "stale", message });

const NO_DRIVES = "This computer didn't say how full its drives are.";

const now = Clock.currentTimeMillis.pipe(Effect.map((ms) => new Date(ms).toISOString()));

export const makeStorageJobs = (deps: StorageJobsDeps) =>
  Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const lock = yield* Semaphore.make(1);
    const scanFiber = yield* FiberHandle.make<void, never>();
    const state = yield* SubscriptionRef.make<State>({
      space: null,
      report: null,
      scan: null,
      scanError: null,
      job: null,
      driveOffer: null,
    });
    const change = (update: (current: State) => State) => SubscriptionRef.update(state, update);
    const current = SubscriptionRef.get(state);

    let saved: SavedReport | null = null;
    let jobs: ReadonlyArray<StorageJob> = [];
    // One at a time, each with the newest list: a slow write would undo a later one.
    const writing = yield* Semaphore.make(1);
    const writeJobs = writing.withPermits(1)(Effect.suspend(() => deps.saved.writeJobs(jobs)));

    const keepReport = (next: SavedReport) =>
      Effect.sync(() => {
        saved = next;
      }).pipe(
        Effect.andThen(deps.saved.writeReport(next)),
        Effect.catchCause((cause) => Effect.logWarning("storage.report-not-saved", { cause })),
        Effect.andThen(change((before) => ({ ...before, report: next.report }))),
      );

    const readSpace = Effect.gen(function* () {
      const drives = yield* deps.measure.drives.pipe(Effect.mapError(() => failed(NO_DRIVES)));
      return { drives, readAt: yield* now } satisfies StorageSpace;
    });
    const refreshSpace = readSpace.pipe(
      Effect.tap((space) => change((before) => ({ ...before, space }))),
    );

    // ----- at the start -----------------------------------------------------------

    /** A job a restart cut short is reported, never run again by itself. */
    const cutShort = (job: StorageJob, finishedAt: string): StorageJob => ({
      ...job,
      finishedAt,
      interrupted: true,
      items: job.items.map((item): StorageJobItem =>
        item.status === "running"
          ? {
              ...item,
              status: "failed",
              message:
                "Threadlines restarted before this finished. Scan again to see what is left.",
            }
          : item.status === "waiting"
            ? {
                ...item,
                status: "skipped",
                message: "Threadlines restarted before this started, so nothing was cleared.",
              }
            : item,
      ),
    });

    const load = yield* Effect.cached(
      Effect.gen(function* () {
        saved = yield* deps.saved.readReport;
        jobs = yield* deps.saved.readJobs;
        const last = jobs[0];
        if (last && last.finishedAt === null) {
          jobs = [cutShort(last, yield* now), ...jobs.slice(1)];
          yield* writeJobs.pipe(Effect.ignore);
        }
        yield* change((before) => ({
          ...before,
          report: saved?.report ?? null,
          job: jobs[0] ?? null,
        }));
      }),
    );
    yield* load.pipe(Effect.andThen(deps.recover), Effect.forkIn(scope));

    // ----- scanning ---------------------------------------------------------------

    /** The lines about a folder on another drive, by id. */
    const linesElsewhere = (lines: ReadonlyArray<SourceLine>) =>
      Effect.gen(function* () {
        const elsewhere = new Set<string>();
        for (const line of lines) {
          if (line.path !== undefined && !(yield* deps.onMainDrive(line.path))) {
            elsewhere.add(line.id);
          }
        }
        return elsewhere;
      });

    /** Whether all a clear took was on another drive. False when it doesn't say what it took. */
    const freedElsewhere = (before: SavedReport, { freedBytes, lineIds, sizes }: ClearOutcome) =>
      Effect.gen(function* () {
        if (!freedBytes) return false;
        const took = sizes
          ? Object.entries(before.sizes).flatMap(([key, { path, folders }]) =>
              (sizes.get(key)?.folders.length ?? -1) < folders.length ? [path] : [],
            )
          : (lineIds ?? []).flatMap((id) => before.sizes[id]?.path ?? []);
        for (const path of took) if (yield* deps.onMainDrive(path)) return false;
        return took.length > 0;
      });

    /** Whose each row and line is, and what a clear needs to know about them. */
    const indexOf = (
      described: ReadonlyArray<{ readonly source: StorageSource; readonly result: Described }>,
    ) => {
      const items = described.flatMap(({ source, result }) =>
        result.items.map((row) => ({ ...row, id: row.item.id, source: source.id })),
      );
      return {
        itemLines: Object.fromEntries(items.map(({ id, lineIds }) => [id, lineIds])),
        itemPaths: Object.fromEntries(items.map(({ id, paths }) => [id, paths ?? []])),
        itemSources: Object.fromEntries(items.map(({ id, source }) => [id, source])),
        lineSources: Object.fromEntries(
          described.flatMap(({ source, result }) =>
            result.lines.map((line) => [line.id, source.id]),
          ),
        ),
        sourceNotes: Object.fromEntries(
          described.map(({ source, result }) => [source.id, result.notes ?? {}]),
        ),
      };
    };

    const scanning = Effect.gen(function* () {
      const scannedFromMs = yield* Clock.currentTimeMillis;
      let progressAt = 0;
      const collected = yield* Effect.forEach(
        deps.sources,
        (source) => source.collect.pipe(Effect.map((found) => ({ source, found }))),
        { concurrency: 3 },
      );
      const sizes: ReadonlyMap<string, MeasuredSize> = yield* deps.measure.measure(
        withoutOverlaps(collected.flatMap(({ found }) => found.requests)),
        (filesSeen) =>
          Effect.gen(function* () {
            // Every change goes to every client with the whole report.
            const at = yield* Clock.currentTimeMillis;
            if (at - progressAt < PROGRESS_EVERY_MS) return;
            progressAt = at;
            yield* change((before) =>
              before.scan === null ? before : { ...before, scan: { ...before.scan, filesSeen } },
            );
          }),
      );
      const described = collected.map(({ source, found }) => ({
        source,
        result: found.describe(sizes),
      }));
      const elsewhere = yield* linesElsewhere(described.flatMap(({ result }) => result.lines));
      const space = yield* refreshSpace;
      const drive = space.drives.find((candidate) => candidate.main) ?? space.drives[0];
      if (!drive) return yield* failed(NO_DRIVES);
      const report = composeReport({
        scanId: yield* randomUUIDv4,
        scannedAt: yield* now,
        drive,
        platform: deps.platform,
        described: described.map(({ result }) => result),
        elsewhere,
      });
      yield* keepReport({
        version: 1,
        report,
        scannedFromMs,
        sizes: Object.fromEntries([...sizes].map(([key, size]) => [key, withoutKey(size)])),
        ...indexOf(described),
      });
      const driveOffer = yield* deps.offerDrive(space.drives);
      yield* change((before) => ({ ...before, driveOffer }));
    });

    const runScan = scanning.pipe(
      Effect.exit,
      Effect.flatMap((exit) =>
        Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)
          ? Effect.void
          : Effect.logWarning("storage.scan-failed", { cause: exit.cause }).pipe(
              Effect.andThen(
                change((before) => ({
                  ...before,
                  scanError: Option.match(Cause.findErrorOption(exit.cause), {
                    onNone: () => "Something went wrong.",
                    onSome: ({ message }) => message,
                  }),
                })),
              ),
            ),
      ),
      Effect.ensuring(change((before) => ({ ...before, scan: null }))),
    );

    const jobRuns = (before: State) => before.job !== null && before.job.finishedAt === null;

    const scan = lock.withPermits(1)(
      Effect.gen(function* () {
        yield* load;
        const before = yield* current;
        if (before.scan !== null) return;
        if (jobRuns(before)) {
          return yield* busy("Threadlines is clearing files. Scan again when it is done.");
        }
        const startedAt = yield* now;
        // Together, or a client that leaves in between leaves a scan nobody runs.
        yield* change((state) => ({
          ...state,
          scan: { startedAt, filesSeen: 0 },
          scanError: null,
        })).pipe(Effect.andThen(FiberHandle.run(scanFiber, runScan)), Effect.uninterruptible);
      }),
    );

    const cancelScan = lock.withPermits(1)(
      FiberHandle.clear(scanFiber).pipe(
        Effect.andThen(change((before) => ({ ...before, scan: null }))),
      ),
    );

    const scanIfStale = Effect.gen(function* () {
      const before = yield* current;
      if (before.scan !== null || jobRuns(before)) return;
      const { report, job } = before;
      const age = report
        ? (yield* Clock.currentTimeMillis) - Date.parse(report.scannedAt)
        : Number.POSITIVE_INFINITY;
      // Nobody noted what a clear got done that a restart cut short.
      const sweptAtMs = deps.sweptAtMs ? yield* deps.sweptAtMs : null;
      const isUnsure =
        saved?.unsure === true ||
        (report !== null &&
          sweptAtMs !== null &&
          // Also during the scan, which may have measured it before.
          sweptAtMs > (saved?.scannedFromMs ?? Date.parse(report.scannedAt))) ||
        (report !== null &&
          job?.interrupted === true &&
          job.finishedAt !== null &&
          Date.parse(job.finishedAt) > Date.parse(report.scannedAt));
      if ((age < STALE_AFTER_MS && !isUnsure) || (yield* deps.onBattery)) return;
      yield* scan;
    }).pipe(Effect.ignore);

    // ----- clearing ---------------------------------------------------------------

    const keepJob = (job: StorageJob) =>
      Effect.sync(() => {
        jobs = [job, ...jobs.filter((other) => other.requestId !== job.requestId)];
      }).pipe(Effect.andThen(change((before) => ({ ...before, job }))), Effect.andThen(writeJobs));

    /** The report with this free space, and a last line that makes the bar add up to it. */
    const withSpace = (report: StorageReport, space: StorageSpace): StorageReport => {
      const drive = space.drives.find((candidate) => candidate.id === report.drive.id);
      return drive
        ? { ...report, drive, categories: fillRest(report.categories, drive, deps.platform) }
        : report;
    };
    const settle = (report: StorageReport) =>
      refreshSpace.pipe(
        Effect.map((space) => withSpace(report, space)),
        Effect.orElseSucceed(() => report),
      );

    /**
     * Puts what a clear changed on the report. False when that leaves rows that
     * may say too much, because their source could not list everything just now.
     */
    const noteOutcome = (input: {
      readonly before: SavedReport;
      readonly itemId: string;
      readonly source: StorageSource | undefined;
      readonly looked: Map<string, Collected>;
      readonly outcome: ClearOutcome;
    }) =>
      Effect.gen(function* () {
        const { before, itemId, source, looked, outcome } = input;
        const sizes = outcome.sizes ?? new Map(Object.entries(before.sizes));
        if (source && outcome.refresh) looked.set(source.id, yield* source.collect);
        const described =
          source && (outcome.refresh || outcome.sizes)
            ? looked.get(source.id)?.describe(sizes)
            : undefined;
        if (source && described && !described.incomplete) {
          const elsewhere = yield* linesElsewhere(described.lines);
          const own = (sources: Readonly<Record<string, string>>) =>
            new Set(Object.keys(sources).filter((id) => sources[id] === source.id));
          const index = indexOf([{ source, result: described }]);
          const report = replaceSource(before.report, {
            itemIds: own(before.itemSources),
            lineIds: own(before.lineSources),
            notes: before.sourceNotes[source.id],
            described: {
              ...described,
              lines: described.lines.filter((line) => !elsewhere.has(line.id)),
            },
            ...(outcome.sizes ? { cleared: { itemId, freedBytes: outcome.freedBytes } } : {}),
          });
          yield* keepReport({
            ...before,
            report: yield* settle(report),
            sizes: Object.fromEntries(sizes),
            itemLines: { ...before.itemLines, ...index.itemLines },
            itemPaths: { ...before.itemPaths, ...index.itemPaths },
            itemSources: { ...before.itemSources, ...index.itemSources },
            lineSources: { ...before.lineSources, ...index.lineSources },
            sourceNotes: { ...before.sourceNotes, ...index.sourceNotes },
          });
          return true;
        }
        const changed =
          outcome.status === "done" ||
          (outcome.freedBytes ?? 0) > 0 ||
          (outcome.clearedPartIds?.length ?? 0) > 0;
        if (changed) {
          const report = afterClearing(before.report, {
            itemId,
            freedBytes: outcome.freedBytes,
            clearedPartIds: outcome.clearedPartIds ? new Set(outcome.clearedPartIds) : null,
            lineIds: outcome.lineIds ?? before.itemLines[itemId] ?? [],
          });
          yield* keepReport({
            ...before,
            report: yield* settle(report),
            sizes: Object.fromEntries(sizes),
            ...(described ? { unsure: true } : {}),
          });
        }
        return described === undefined;
      });

    const clearing = (first: StorageJob, picks: ReadonlyMap<string, ReadonlySet<string> | null>) =>
      Effect.gen(function* () {
        let job = first;
        const update = (itemId: string, patch: Partial<StorageJobItem>) =>
          Effect.suspend(() => {
            job = {
              ...job,
              items: job.items.map((item) =>
                item.itemId === itemId ? { ...item, ...patch } : item,
              ),
            };
            return keepJob(job).pipe(
              Effect.catchCause((cause) => Effect.logWarning("storage.job-not-saved", { cause })),
            );
          });
        const looked = new Map<string, Collected>();
        const clearedFrom = new Set<string>();
        // From before the first one, which may leave out what the next was asked to clear.
        const counted = saved?.itemPaths ?? {};
        for (const { itemId } of first.items) {
          const before = saved;
          if (before === null) break;
          yield* update(itemId, { status: "running" });
          const source = deps.sources.find((entry) => entry.id === before.itemSources[itemId]);
          const outcome = yield* Effect.gen(function* () {
            if (!source) return skipped("This is no longer on the list. Scan again.");
            clearedFrom.add(source.id);
            const found = looked.get(source.id) ?? (yield* source.collect);
            looked.set(source.id, found);
            const clear = found.clear({
              itemId,
              partIds: picks.get(itemId) ?? null,
              paths: counted[itemId] ?? [],
              sizes: new Map(Object.entries(before.sizes)),
              scannedFromMs: before.scannedFromMs ?? Date.parse(before.report.scannedAt),
              // Only for people watching, so it is not worth a write to disk.
              progress: (message) =>
                change((state) =>
                  state.job === null
                    ? state
                    : {
                        ...state,
                        job: {
                          ...state.job,
                          items: state.job.items.map((item) =>
                            item.itemId === itemId ? { ...item, message } : item,
                          ),
                        },
                      },
                ),
            });
            return yield* clear ?? Effect.succeed(skipped("Nothing left to clear. Scan again."));
          }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("storage.clear-failed", { itemId, cause }).pipe(
                    Effect.as(
                      failedOutcome(
                        "Something went wrong while clearing this. Scan again to see what is left.",
                      ),
                    ),
                  ),
            ),
          );

          const isKnown = yield* noteOutcome({ before, itemId, source, looked, outcome }).pipe(
            // The files are gone either way, and the job must still end.
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : Effect.logWarning("storage.report-not-updated", { itemId, cause }).pipe(
                    Effect.as(false),
                  ),
            ),
          );
          const message = [outcome.message, isKnown ? null : "Scan again to see what is left."]
            .filter(Boolean)
            .join(" ");
          yield* update(itemId, {
            status: outcome.status,
            freedBytes: outcome.freedBytes,
            ...((yield* freedElsewhere(before, outcome)) ? { onOtherDrive: true } : {}),
            ...(message ? { message } : {}),
          });
        }
        job = { ...job, finishedAt: yield* now };
        yield* keepJob(job).pipe(
          Effect.catchCause((cause) => Effect.logWarning("storage.job-not-saved", { cause })),
        );
        if (deps.cleared) {
          const countOf = (status: StorageJobItem["status"]) =>
            job.items.filter((item) => item.status === status).length;
          yield* deps.cleared({
            sources: [...clearedFrom].toSorted(),
            doneCount: countOf("done"),
            skippedCount: countOf("skipped"),
            failedCount: countOf("failed"),
            freedBytes: job.items.reduce((sum, item) => sum + (item.freedBytes ?? 0), 0),
          });
        }
      });

    const run: StorageInsightsShape["run"] = (input) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          yield* load;
          const again = jobs.find((job) => job.requestId === input.requestId);
          if (again) return again;
          const before = yield* current;
          if (jobRuns(before)) {
            return yield* busy(
              "Something is already being cleared, perhaps from another device. Try again when it finishes.",
            );
          }
          if (before.scan !== null) {
            return yield* busy("Wait for the scan to finish, or stop it first.");
          }
          const report = before.report;
          if (report === null || report.scanId !== input.scanId) return yield* stale();
          const picks = new Map<string, ReadonlySet<string> | null>();
          const items: StorageJobItem[] = [];
          for (const { itemId, partIds } of input.items) {
            const item = report.items.find((candidate) => candidate.id === itemId);
            if (!item || item.cleared || picks.has(itemId)) return yield* stale();
            const offered = item.parts.filter((part) => part.selectable).map((part) => part.id);
            // Without a list there could be one the user never saw.
            const picked = offered.filter((id) => partIds?.includes(id));
            if (offered.length > 0 && picked.length === 0) return yield* stale();
            picks.set(itemId, offered.length > 0 ? new Set(picked) : null);
            items.push({ itemId, title: item.title, status: "waiting", freedBytes: null });
          }
          const job: StorageJob = {
            requestId: input.requestId,
            startedAt: yield* now,
            finishedAt: null,
            items,
          };
          const earlier = jobs;
          // On disk first, and then run whatever happens to the client that asked.
          yield* keepJob(job).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("storage.job-not-saved", { cause }).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    jobs = earlier;
                  }),
                ),
                Effect.andThen(change((state) => ({ ...state, job: before.job }))),
                Effect.andThen(
                  failed(
                    "Threadlines could not save to its own folder, so nothing was cleared. If the drive is full, delete something yourself first.",
                  ),
                ),
              ),
            ),
            Effect.andThen(clearing(job, picks).pipe(Effect.forkIn(scope))),
            Effect.uninterruptible,
          );
          return job;
        }),
      );

    const useDrive: StorageInsightsShape["useDrive"] = ({ driveId }) =>
      Effect.gen(function* () {
        const { driveOffer } = yield* current;
        if (driveOffer === null || driveOffer.driveId !== driveId) {
          return yield* stale("This offer is out of date. Scan again to see which drive has room.");
        }
        yield* deps.useDrive(driveOffer);
        yield* change((before) => ({ ...before, driveOffer: null }));
      });

    const subscribe: StorageInsightsShape["subscribe"] = (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* load;
          const space = yield* refreshSpace;
          yield* change((state) =>
            state.report === null || jobRuns(state)
              ? state
              : { ...state, report: withSpace(state.report, space) },
          );
          if ((yield* current).driveOffer === null) {
            const driveOffer = yield* deps.offerDrive(space.drives);
            yield* change((before) => ({ ...before, driveOffer }));
          }
          if (input.scanIfStale) yield* scanIfStale;
          return SubscriptionRef.changes(state).pipe(
            Stream.map((value) => ({ ...value, space: value.space ?? space })),
          );
        }),
      );

    return {
      readSpace,
      subscribe,
      scan,
      cancelScan,
      run,
      useDrive,
    } satisfies Omit<StorageInsightsShape, "movePictures" | "lowSpace" | "markLowSpaceSeen">;
  });

/** Saved under its key already. */
const withoutKey = (size: MeasuredSize): MeasuredSize => ({
  path: size.path,
  bytes: size.bytes,
  files: size.files,
  unreadable: size.unreadable,
  exact: size.exact,
  missing: size.missing,
  children: size.children,
  folders: size.folders,
});
