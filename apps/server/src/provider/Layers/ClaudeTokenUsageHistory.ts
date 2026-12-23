/**
 * Local Claude token history for the provider settings heatmap.
 *
 * Claude's OAuth usage endpoint only reports rolling subscription windows. Its
 * calendar history lives on the paired computer instead: Claude Code maintains
 * `stats-cache.json`, and the JSONL transcripts remain the source of truth when
 * that cache has not been generated yet. This reader imports both without
 * coupling the provider card to the all-environment `/usage` projection.
 *
 * Claude Code deletes transcripts `cleanupPeriodDays` after they were last
 * written, so every read is folded into a saved history in the server's state
 * folder (`providerTokenUsageStore`). Days whose files are gone keep their
 * totals there, which turns the import into a rolling 366-day history.
 *
 * Claude Code before 2.1.354 counted a response once per transcript line in its
 * cache, two to three times too high. Those totals are not used any more, and
 * saved days that took them in are repaired once (`claudeHistoryCorrections`).
 *
 * @module provider/Layers/ClaudeTokenUsageHistory
 */
import type {
  ClaudeSettings,
  ServerProviderAccountTokenUsage,
  ServerProviderAccountTokenUsageDailyBucket,
} from "@threadlines/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { resolveClaudeConfigDir, resolveClaudeHomePath } from "../Drivers/ClaudeHome.ts";
import {
  formatProviderTokenUsageDateKey,
  parseProviderTokenUsageDateKey,
  PROVIDER_TOKEN_USAGE_RETENTION_DAYS,
  retainProviderTokenUsageBuckets,
  shiftProviderTokenUsageDateKey,
  summarizeProviderTokenUsageBuckets,
} from "../providerTokenUsageHistory.ts";
import {
  addProviderCacheDays,
  makeProviderTokenUsageStore,
  type DayTotals,
} from "../providerTokenUsageStore.ts";
import {
  aggregateClaudeDays,
  makeClaudeTranscriptCache,
  summarizeClaudeFile,
  type ClaudeCachedFile,
} from "./ClaudeTranscriptCache.ts";
import {
  listTranscriptFiles,
  readClaudeTranscriptRecordsFromOffset,
  type TranscriptFile,
} from "../../usage/usageTranscriptReader.ts";
import { totalTokens } from "../../usage/usageTranscripts.ts";

const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;
const TRANSCRIPT_READ_CONCURRENCY = 4;
const DAY_MS = 86_400_000;

/** The first `dailyModelTokensVersion` that counts each response once. */
const CLAUDE_COUNTED_ONCE_VERSION = 6;

interface ClaudeStatsTokenUsageHistory {
  readonly dailyBuckets: ReadonlyArray<ServerProviderAccountTokenUsageDailyBucket>;
  readonly firstSessionDate?: string;
  readonly lastComputedDate?: string;
  readonly lifetimeTokens?: number;
  /** Totals from a Claude Code that counted responses more than once. Only for the repair. */
  readonly overcountedBuckets?: ReadonlyArray<ServerProviderAccountTokenUsageDailyBucket>;
}

interface TranscriptHistoryScan {
  readonly buckets: ReadonlyArray<ServerProviderAccountTokenUsageDailyBucket>;
  /** `buckets` plus what the checkpoints still know of files deleted since the last scan. */
  readonly knownDays: DayTotals;
  readonly files: ReadonlyArray<TranscriptFile>;
  readonly complete: boolean;
}

const FAILED_SCAN: TranscriptHistoryScan = {
  buckets: [],
  knownDays: new Map(),
  files: [],
  complete: false,
};

/** What today's transcripts add up to on one of Claude Code's own days. */
interface ClaudeDayCount {
  /** Each response once. */
  readonly once: number;
  /** Each response once per transcript line, as Claude Code before 2.1.354 counted. */
  readonly perLine: number;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonNegativeNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;

const normalizeDateKey = (value: unknown): string | undefined =>
  typeof value === "string" && parseProviderTokenUsageDateKey(value) !== null ? value : undefined;

const dateKeyFromUnknownInstant = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? formatProviderTokenUsageDateKey(ms) : undefined;
};

const sumTokenFields = (value: unknown): number | undefined => {
  if (!isRecord(value)) return undefined;
  const fields = [
    value["inputTokens"],
    value["outputTokens"],
    value["cacheReadInputTokens"],
    value["cacheCreationInputTokens"],
  ];
  if (!fields.some((field) => nonNegativeNumber(field) !== undefined)) return undefined;
  return fields.reduce<number>((sum, field) => sum + (nonNegativeNumber(field) ?? 0), 0);
};

/**
 * Claude Code deletes a transcript `cleanupPeriodDays` after it was last
 * written; 30 when unset. A setting above 30 is not trusted for what is
 * already gone: it may have been raised after files were deleted under the
 * default.
 */
const CLAUDE_DEFAULT_CLEANUP_PERIOD_DAYS = 30;

/** Read `cleanupPeriodDays` from a Claude settings document, if it holds a usable one. */
export const claudeCleanupPeriodDays = (document: unknown): number | undefined => {
  if (!isRecord(document)) return undefined;
  const value = document["cleanupPeriodDays"];
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
};

/**
 * The first day a transcript scan has seen in full: a day's records sit in
 * files last written that day or later, and Claude Code keeps every file
 * written in the last `cleanupPeriodDays`. With 0 it keeps none, so no day is
 * known in full.
 */
export const claudeTranscriptsCompleteFrom = (
  today: string,
  cleanupPeriodDays: number | undefined,
): string | undefined => {
  const keptDays = Math.min(
    cleanupPeriodDays ?? CLAUDE_DEFAULT_CLEANUP_PERIOD_DAYS,
    CLAUDE_DEFAULT_CLEANUP_PERIOD_DAYS,
  );
  return keptDays < 1 ? undefined : shiftProviderTokenUsageDateKey(today, -(keptDays - 1));
};

/** Narrow Claude Code's deliberately undocumented, rebuildable stats cache. */
export function parseClaudeStatsTokenUsage(document: unknown): ClaudeStatsTokenUsageHistory | null {
  if (!isRecord(document) || !Array.isArray(document["dailyModelTokens"])) return null;

  const tokensByDay = new Map<string, number>();
  for (const entry of document["dailyModelTokens"]) {
    if (!isRecord(entry)) continue;
    const date = normalizeDateKey(entry["date"]);
    const tokensByModel = entry["tokensByModel"];
    if (!date || !isRecord(tokensByModel)) continue;
    const tokens = Object.values(tokensByModel).reduce<number>(
      (sum, value) => sum + (nonNegativeNumber(value) ?? 0),
      0,
    );
    tokensByDay.set(date, (tokensByDay.get(date) ?? 0) + tokens);
  }

  const modelUsage = document["modelUsage"];
  let lifetimeTokens: number | undefined;
  if (isRecord(modelUsage)) {
    const totals = Object.values(modelUsage)
      .map(sumTokenFields)
      .filter((value): value is number => value !== undefined);
    if (totals.length > 0) lifetimeTokens = totals.reduce((sum, value) => sum + value, 0);
  }
  const firstSessionDate = dateKeyFromUnknownInstant(document["firstSessionDate"]);
  const lastComputedDate = normalizeDateKey(document["lastComputedDate"]);

  // The dates below don't depend on how tokens were counted, so they stay
  // usable. The top-level `version` did not change with the correction.
  const countedOnce =
    (nonNegativeNumber(document["dailyModelTokensVersion"]) ?? 0) >= CLAUDE_COUNTED_ONCE_VERSION;
  const buckets = [...tokensByDay.entries()]
    .map(([startDate, tokens]) => ({ startDate, tokens }))
    .toSorted((left, right) => left.startDate.localeCompare(right.startDate));

  return {
    dailyBuckets: countedOnce ? buckets : [],
    ...(firstSessionDate ? { firstSessionDate } : {}),
    ...(lastComputedDate ? { lastComputedDate } : {}),
    ...(countedOnce && lifetimeTokens !== undefined ? { lifetimeTokens } : {}),
    ...(countedOnce ? {} : { overcountedBuckets: buckets }),
  };
}

const toDayTotals = (
  buckets: ReadonlyArray<ServerProviderAccountTokenUsageDailyBucket>,
): DayTotals => new Map(buckets.map((bucket) => [bucket.startDate, bucket.tokens] as const));

/** Claude Code's own cache starts its days at local midnight. Ours start at UTC midnight. */
const localDateKey = (ms: number): string => {
  const date = new Date(ms);
  return formatProviderTokenUsageDateKey(
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()),
  );
};

/** Whether the transcripts on disk still hold everything the cache counted on one of its days. */
const holdsAllCachedUsage = (
  stats: ClaudeStatsTokenUsageHistory,
  cached: DayTotals,
  counts: ReadonlyMap<string, ClaudeDayCount>,
  localDay: string,
): boolean => {
  const count = counts.get(localDay);
  const onDisk = (stats.overcountedBuckets ? count?.perLine : count?.once) ?? 0;
  return (cached.get(localDay) ?? 0) <= onDisk;
};

/**
 * The saved days that go down to what the scan counted. Lowering a day that is
 * really that high loses history for good, so it takes proof that Claude's
 * overcounting cache is where the saved total came from: the total is exactly
 * what that cache holds for the day, or exactly what the transcripts add up to
 * counted once per line. The transcripts must also still hold everything the
 * cache counted, because people delete them by hand. A day the cache has no
 * total for was never raised by it. A day without that proof stays as it is,
 * and so does every day past the cleanup window.
 */
export const claudeHistoryCorrections = (input: {
  readonly saved: DayTotals;
  readonly stats: ClaudeStatsTokenUsageHistory;
  /** Each day's total from a complete scan. */
  readonly scanned: DayTotals;
  /** Transcript totals by local day. */
  readonly counts: ReadonlyMap<string, ClaudeDayCount>;
  readonly completeFrom: string;
}): DayTotals => {
  const { saved, stats, scanned, counts, completeFrom } = input;
  const overcounted = toDayTotals(stats.overcountedBuckets ?? []);
  const cached = stats.overcountedBuckets ? overcounted : toDayTotals(stats.dailyBuckets);
  const corrections = new Map<string, number>();
  for (const [day, tokens] of saved) {
    const known = scanned.get(day) ?? 0;
    const startMs = parseProviderTokenUsageDateKey(day);
    if (day < completeFrom || tokens <= known || !cached.has(day) || startMs === null) continue;
    if (tokens !== overcounted.get(day) && tokens !== counts.get(day)?.perLine) continue;
    const localDays = [localDateKey(startMs), localDateKey(startMs + DAY_MS - 1)];
    if (localDays.every((localDay) => holdsAllCachedUsage(stats, cached, counts, localDay))) {
      corrections.set(day, known);
    }
  }
  return corrections;
};

const clampDateKey = (value: string, minimum: string, maximum: string): string =>
  value < minimum ? minimum : value > maximum ? maximum : value;

export const makeClaudeTokenUsageHistoryReader = Effect.fn("ClaudeTokenUsageHistory.makeReader")(
  function* (
    settings: Pick<ClaudeSettings, "homePath" | "accountFolder">,
    environment: NodeJS.ProcessEnv = process.env,
    options: {
      /** The server's state folder, where the saved history lives. Without it nothing is saved. */
      readonly stateDir?: string;
    } = {},
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const resolvedHomePath = yield* resolveClaudeHomePath(settings);
    const configDir = yield* resolveClaudeConfigDir(settings, environment);
    const configDirExists = yield* fileSystem
      .exists(configDir)
      .pipe(Effect.catchCause(() => Effect.succeed(false)));
    // A `homePath` that already names a `.claude` folder is read as-is.
    const dataDir = configDirExists ? configDir : resolvedHomePath;
    const statsCachePath = path.join(dataDir, "stats-cache.json");
    const claudeSettingsPath = path.join(dataDir, "settings.json");
    const transcriptDir = path.join(dataDir, "projects");
    let fileCache: Map<string, ClaudeCachedFile> | undefined;
    const store = options.stateDir
      ? yield* makeProviderTokenUsageStore({
          stateDir: options.stateDir,
          provider: "claude",
          source: dataDir,
        })
      : undefined;

    const readStatsCache = Effect.gen(function* () {
      const raw = yield* fileSystem
        .readFileString(statsCachePath)
        .pipe(Effect.catchCause(() => Effect.succeed(null)));
      if (raw === null) return null;
      try {
        return parseClaudeStatsTokenUsage(JSON.parse(raw) as unknown);
      } catch {
        return null;
      }
    });

    const readCleanupPeriodDays = fileSystem.readFileString(claudeSettingsPath).pipe(
      Effect.map((raw) => {
        try {
          return claudeCleanupPeriodDays(JSON.parse(raw) as unknown);
        } catch {
          return undefined;
        }
      }),
      Effect.catchCause(() => Effect.succeed(undefined)),
    );

    // Keep rebuildable checkpoints separate from saved history. Bump the
    // directory version if the Claude parser or summary format changes.
    const checkpoints =
      store && options.stateDir
        ? yield* makeClaudeTranscriptCache(
            path.join(options.stateDir, "claude-transcripts-v1", path.basename(store.filePath)),
          )
        : undefined;

    const scanTranscripts = Effect.fn("ClaudeTokenUsageHistory.scanTranscripts")(function* (
      sinceDay: string,
      untilDay: string,
    ): Effect.fn.Return<TranscriptHistoryScan> {
      const sinceMs = parseProviderTokenUsageDateKey(sinceDay);
      if (sinceMs === null) return FAILED_SCAN;
      const started = yield* Clock.currentTimeMillis;
      const before = process.memoryUsage();
      const metrics = { bytesRead: 0, maxLineBytes: 0, filesCacheHit: 0 };
      const previous =
        fileCache ?? (checkpoints ? yield* checkpoints.load : new Map<string, ClaudeCachedFile>());
      let complete = true;
      const files = yield* Effect.promise(() =>
        listTranscriptFiles(transcriptDir, sinceMs - MTIME_SLACK_MS, undefined, () => {
          complete = false;
        }),
      );
      // forEach preserves path order even when reads finish out of order.
      const entries = yield* Effect.forEach(
        files,
        (file) =>
          Effect.promise(async () => {
            const cached = previous.get(file.path);
            if (
              cached &&
              file.ino !== undefined &&
              file.ino > 0 &&
              cached.ino === file.ino &&
              cached.size === file.size &&
              cached.mtimeMs === file.mtimeMs &&
              cached.ctimeMs === file.ctimeMs
            ) {
              metrics.filesCacheHit++;
              return cached;
            }
            // A rewrite followed by an append can leave the old tail intact.
            // Rebuild changed files before saving their counts across restarts.
            const read = await readClaudeTranscriptRecordsFromOffset(
              file.path,
              0,
              undefined,
              metrics,
            );
            if (!read) {
              complete = false;
              return undefined;
            }
            return { ...file, days: summarizeClaudeFile(read.records) };
          }),
        { concurrency: TRANSCRIPT_READ_CONCURRENCY },
      );
      const current = entries.filter((entry) => entry !== undefined);
      const buckets = aggregateClaudeDays(current, sinceDay, untilDay);
      // A partial scan cannot prove that an unseen transcript was deleted.
      const nextCache = new Map(complete ? undefined : previous);
      for (const entry of current) nextCache.set(entry.path, entry);
      const deleted = [...previous.values()].filter((entry) => !nextCache.has(entry.path));
      const knownDays = toDayTotals(
        aggregateClaudeDays([...current, ...deleted], sinceDay, untilDay),
      );
      const updated = current.length > metrics.filesCacheHit;
      const removed = complete && nextCache.size < previous.size;
      if (checkpoints && (updated || removed)) {
        yield* checkpoints.save(nextCache.values());
      }
      fileCache = nextCache;
      const after = process.memoryUsage();
      yield* Effect.annotateCurrentSpan({
        ...metrics,
        filesScanned: files.length - metrics.filesCacheHit,
        complete,
        durationMs: (yield* Clock.currentTimeMillis) - started,
        rssDeltaBytes: after.rss - before.rss,
        heapUsedDeltaBytes: after.heapUsed - before.heapUsed,
        arrayBuffersDeltaBytes: after.arrayBuffers - before.arrayBuffers,
        processMaxRssBytes: process.resourceUsage().maxRSS * 1024,
      });
      return { complete, buckets, knownDays, files };
    });

    // The checkpoints hold neither local days nor repeated lines, so the repair
    // reads the files itself. It does that once.
    const countLocalDays = Effect.fn("ClaudeTokenUsageHistory.countLocalDays")(function* (
      files: ReadonlyArray<TranscriptFile>,
    ) {
      const days = new Map<string, { perLine: number; responses: Map<string, number> }>();
      let anonymous = 0;
      const reads = yield* Effect.forEach(
        files,
        (file) =>
          Effect.promise(async () => {
            const read = await readClaudeTranscriptRecordsFromOffset(file.path, 0);
            for (const record of read?.records ?? []) {
              const dateKey = localDateKey(record.timestampMs);
              const day = days.get(dateKey) ?? { perLine: 0, responses: new Map() };
              days.set(dateKey, day);
              const tokens = totalTokens(record.totals);
              const key = record.dedupeKey ?? `anonymous-${anonymous++}`;
              day.perLine += tokens;
              day.responses.set(key, Math.max(day.responses.get(key) ?? 0, tokens));
            }
            return read !== null;
          }),
        { concurrency: TRANSCRIPT_READ_CONCURRENCY },
      );
      if (!reads.every(Boolean)) return undefined;
      return new Map<string, ClaudeDayCount>(
        [...days].map(([dateKey, { perLine, responses }]) => [
          dateKey,
          { perLine, once: [...responses.values()].reduce((sum, tokens) => sum + tokens, 0) },
        ]),
      );
    });

    return Effect.gen(function* () {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const today = checkedAt.slice(0, 10);
      const firstRetainedDate = shiftProviderTokenUsageDateKey(
        today,
        -(PROVIDER_TOKEN_USAGE_RETENTION_DAYS - 1),
      );
      if (!firstRetainedDate) return undefined;

      const stats = yield* readStatsCache;
      const transcriptDirExists = yield* fileSystem
        .exists(transcriptDir)
        .pipe(Effect.catchCause(() => Effect.succeed(false)));
      if (!stats && !transcriptDirExists && !store) return undefined;

      // The scan covers every day Claude Code still keeps transcripts for,
      // and, when the stats cache is older, the days since its last one.
      const transcriptsCompleteFrom = claudeTranscriptsCompleteFrom(
        today,
        yield* readCleanupPeriodDays,
      );
      // Without totals to build on, the cache's last day is no place to resume from.
      const statsResumeDate =
        (stats?.overcountedBuckets ? undefined : stats?.lastComputedDate) ?? firstRetainedDate;
      const scanStartDate = clampDateKey(
        transcriptsCompleteFrom && transcriptsCompleteFrom < statsResumeDate
          ? transcriptsCompleteFrom
          : statsResumeDate,
        firstRetainedDate,
        today,
      );
      const scan = transcriptDirExists
        ? yield* scanTranscripts(scanStartDate, today).pipe(
            Effect.catchCause(() => Effect.succeed(FAILED_SCAN)),
          )
        : FAILED_SCAN;
      const cacheDays = stats?.dailyBuckets ?? [];

      // The days this reading saw in full: only the kept transcripts, and only
      // when every one was read. The stats cache is not proof of a quiet day:
      // Claude Code may have built it after transcripts were already gone.
      const readingCompleteFrom = scan.complete ? transcriptsCompleteFrom : undefined;

      const history = store ? yield* store.history : undefined;
      const counts =
        history && !history.repaired && stats && readingCompleteFrom
          ? yield* countLocalDays(scan.files)
          : undefined;
      // A cache that was never there has raised no saved day, and from here on
      // an overcounted one can't either.
      const noCacheToRepair =
        history !== undefined &&
        !history.repaired &&
        readingCompleteFrom !== undefined &&
        !(yield* fileSystem
          .exists(statsCachePath)
          .pipe(Effect.catchCause(() => Effect.succeed(true))));
      const repair = (saved: DayTotals): DayTotals | undefined => {
        if (noCacheToRepair) return new Map();
        if (!stats || !counts || !readingCompleteFrom) return undefined;
        return claudeHistoryCorrections({
          saved,
          stats,
          scanned: scan.knownDays,
          counts,
          completeFrom: readingCompleteFrom,
        });
      };
      // The first time, the cache may still know usage whose transcripts were
      // deleted by hand. Take those days in before the scan speaks for them,
      // unless the history has them: Claude can't correct such a day either.
      const cachedDays = toDayTotals(cacheDays);
      const deletedByHand =
        stats && counts && readingCompleteFrom
          ? cacheDays.filter(
              ({ startDate }) =>
                startDate >= readingCompleteFrom &&
                !history?.days.has(startDate) &&
                !holdsAllCachedUsage(stats, cachedDays, counts, startDate),
            )
          : [];

      const remembered = store
        ? yield* store.remember({
            reading: [...scan.buckets, ...deletedByHand],
            today,
            cacheDays,
            repair,
            ...(readingCompleteFrom ? { completeFrom: readingCompleteFrom } : {}),
          })
        : undefined;
      const completeRange =
        remembered?.completeRange ??
        (!store && readingCompleteFrom ? { from: readingCompleteFrom, through: today } : undefined);
      const allBuckets =
        remembered?.buckets ??
        [...addProviderCacheDays(toDayTotals(scan.buckets), cachedDays, completeRange)]
          .map(([startDate, tokens]) => ({ startDate, tokens }))
          .toSorted((left, right) => left.startDate.localeCompare(right.startDate));
      // A partial read with no known range has nothing safe to claim; the
      // last complete reading the registry holds stays on screen.
      if (!scan.complete && !completeRange) return undefined;
      const retainedBuckets = retainProviderTokenUsageBuckets(allBuckets, today);

      // The calendar's days, plus what Claude's own total knows beyond its
      // daily figures. Days don't shrink when a transcript is deleted, so
      // neither does the total.
      const sumTokens = (buckets: ReadonlyArray<ServerProviderAccountTokenUsageDailyBucket>) =>
        buckets.reduce((sum, bucket) => sum + bucket.tokens, 0);
      const lifetimeTokens =
        sumTokens(allBuckets) + Math.max(0, (stats?.lifetimeTokens ?? 0) - sumTokens(cacheDays));
      // Coverage is the run of days whose totals are known, zeros included.
      // Outside it the calendar shows a quiet day as "unavailable", not zero.
      const coverageStartDate = completeRange
        ? clampDateKey(completeRange.from, firstRetainedDate, today)
        : undefined;
      const coverageEndDate = completeRange
        ? clampDateKey(completeRange.through, firstRetainedDate, today)
        : undefined;
      const completeLifetimeHistory = Boolean(
        stats?.firstSessionDate &&
        stats.firstSessionDate >= firstRetainedDate &&
        completeRange &&
        completeRange.from <= stats.firstSessionDate &&
        coverageEndDate === today,
      );

      return {
        checkedAt,
        scope: "local",
        ...(coverageStartDate ? { coverageStartDate } : {}),
        ...(coverageEndDate ? { coverageEndDate } : {}),
        completeLifetimeHistory,
        dailyBuckets: retainedBuckets,
        summary: summarizeProviderTokenUsageBuckets({
          buckets: allBuckets,
          anchorDateKey: today,
          lifetimeTokens,
        }),
      } satisfies ServerProviderAccountTokenUsage;
    });
  },
);
