/**
 * UsageService - scans provider transcripts and returns priced daily usage.
 *
 * The scan reads the provider CLIs' own session files rather than Threadlines'
 * orchestration projections, so usage covers turns driven from the CLI, an
 * editor extension, or any other tool sharing the same provider home. This is
 * the approach `ccusage` takes. OpenCode keeps its sessions in a database
 * instead, and agents that keep nothing are read from the usage ledger
 * Threadlines writes for them (`usageLedger`).
 *
 * Transcripts are append-only, so parsed records are memoised per file by
 * `(size, mtime)`; warm scans only reparse files that changed. A database is
 * queried for the window on every scan. The first scan reads every file, so a
 * client can ask for the newest days before the rest (`readBudgetMs`).
 *
 * A chat that moved here from another computer brought its session along. What
 * was spent there still counts there, so it is left out here
 * (`UsageCarriedSessions`).
 *
 * Cost figures are API list-price equivalents, never billed spend. Subscription
 * plans bill on their own terms and the transcripts carry no invoice.
 *
 * @module UsageService
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeOS from "node:os";

import {
  defaultInstanceIdForDriver,
  OpenCodeSettings,
  ProviderDriverKind,
  USAGE_CONTRACT_VERSION,
  USAGE_LEGACY_PROVIDER_KINDS,
  USAGE_MAX_WINDOW_DAYS,
  USAGE_RECENT_HOURS,
  type UsageByProject,
  UsageDay,
  type UsageProviderKind,
  type UsageSource,
  type UsageSummary,
  type UsageSummaryInput,
  UsageReadError,
} from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { HttpClient, HttpClientResponse } from "effect/http";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import { ServerConfig } from "../config.ts";
import { expandHomePath } from "../pathExpansion.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { cursorSdkSessionsRoot } from "../provider/cursorSdk/CursorSdkPaths.ts";
import { deriveProviderInstanceConfigMap } from "../provider/Layers/ProviderInstanceRegistryHydration.ts";
import { museHostEnvironment } from "../provider/muse/MuseLaunch.ts";
import { museSessionsDir } from "../provider/muse/MuseSettingsFile.ts";
import {
  OPENCODE_DATABASE_FILE_NAME,
  openCodeDatabaseLocation,
} from "../provider/opencode/OpenCodeDataPaths.ts";
import {
  mergeProviderInstanceEnvironment,
  readEnvVar,
} from "../provider/ProviderInstanceEnvironment.ts";
import { piAgentDir } from "../provider/pi/PiBinary.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  type AgentSetup,
  claudeHomePath,
  resolveAccountHistoryDir,
  resolveClaudeProjectsDir,
  resolveCodexSessionsDir,
} from "../workspace/agentHistoryDirs.ts";
import {
  type AggregateResult,
  foldFoldersIntoProjects,
  hourStartOf,
  UsageAggregator,
} from "./usageAggregation.ts";
import { findCarriedUsage, UsageCarriedSessions, type UsageFile } from "./UsageCarriedSessions.ts";
import { USAGE_LEDGER_PROVIDERS, usageLedgerDir } from "./usageLedger.ts";
import { readOpenCodeUsage } from "./usageOpenCode.ts";
import { UsageProjects } from "./UsageProjects.ts";
import {
  type ModelRate,
  parseCompactRateTable,
  parseRateTable,
  type RateTable,
} from "./usagePricing.ts";
import {
  decodeScanCache,
  dedupeWithinFile,
  encodeScanCache,
  pruneScanCache,
  type ScanCache,
} from "./usageScanCache.ts";
import {
  listCursorSdkRunFiles,
  listTranscriptFiles,
  readDirectoryVolumeId,
  readTranscript,
  type TranscriptFile,
  type UsageFileFormat,
} from "./usageTranscriptReader.ts";
import type { UsageRecord } from "./usageTranscripts.ts";

const LITELLM_RATES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

/** Rates move rarely; a day-old table keeps the page working offline. */
const RATES_TTL_MS = 24 * 60 * 60 * 1000;

const RATES_FETCH_TIMEOUT_MS = 10_000;
const SCAN_CACHE_PERSIST_DEBOUNCE_MS = 5_000;
/** Past this the page gets its figures without the split by project. */
const PROJECT_SPLIT_TIMEOUT_MS = 8_000;

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

/**
 * Files are filtered by mtime before opening. The slack covers a session whose
 * last write lands just before local midnight on the window's first day.
 */
const MTIME_SLACK_MS = 36 * 60 * 60 * 1000;

/**
 * The oldest file the longest window lists, with a day for a time zone behind
 * UTC. Older entries are pruned.
 */
const CACHE_RETENTION_MS = (USAGE_MAX_WINDOW_DAYS + 1) * DAY_MS + MTIME_SLACK_MS;

const decodeOpenCodeSettings = Schema.decodeUnknownOption(OpenCodeSettings);

interface UsageFileSource {
  readonly kind: "files";
  readonly provider: UsageProviderKind;
  readonly dir: string;
  /** Only files with this name (Grok keeps usage in `updates.jsonl` beside other logs). */
  readonly fileName?: string | undefined;
  /** How files in `dir` are parsed (defaults to the provider's native transcript parser). */
  readonly format?: UsageFileFormat | undefined;
}

/**
 * Where one provider keeps its usage: a folder of append-only transcripts,
 * cached per file, or a database queried for the window on every scan.
 */
type UsageScanSource =
  | UsageFileSource
  | {
      readonly kind: "database";
      readonly provider: UsageProviderKind;
      readonly path: string;
      /** The records since `sinceMs`, or `null` when the database could not be read. */
      readonly read: (sinceMs: number) => readonly UsageRecord[] | null;
    };

interface CompactRatesCacheFile {
  readonly fetchedAtMs: number;
  readonly rates: Readonly<Record<string, ModelRate>>;
}

type RatesCacheFile =
  | {
      readonly kind: "compact";
      readonly fetchedAtMs: number;
      readonly rates: unknown;
    }
  | {
      readonly kind: "legacy";
      readonly fetchedAtMs: number;
      readonly document: unknown;
    };

/** A cache file that is not JSON. */
class CacheFileParseError extends Data.TaggedError("CacheFileParseError")<{
  readonly cause: unknown;
}> {}

/**
 * Both on-disk caches hold documents that are narrowed by hand downstream
 * (`decodeScanCache`, `parseRateTable`), so a schema here would only restate
 * `unknown`. A parse failure means one cold scan, never a failed read.
 */
const parseJsonFile = (raw: string): Effect.Effect<unknown, CacheFileParseError> =>
  Effect.try({
    try: () => JSON.parse(raw) as unknown,
    catch: (cause) => new CacheFileParseError({ cause }),
  });

function readRatesCacheFile(document: unknown): RatesCacheFile | null {
  if (typeof document !== "object" || document === null) return null;
  const record = document as {
    readonly fetchedAtMs?: unknown;
    readonly rates?: unknown;
    readonly document?: unknown;
  };
  if (typeof record.fetchedAtMs !== "number" || !Number.isFinite(record.fetchedAtMs)) return null;
  if (record.rates !== undefined) {
    return { kind: "compact", fetchedAtMs: record.fetchedAtMs, rates: record.rates };
  }
  return { kind: "legacy", fetchedAtMs: record.fetchedAtMs, document: record.document };
}

export interface UsageServiceShape {
  readonly readSummary: (input: UsageSummaryInput) => Effect.Effect<UsageSummary, UsageReadError>;
}

export class UsageService extends Context.Service<UsageService, UsageServiceShape>()(
  "threadlines/usage/UsageService",
) {
  /** Empty summary, for suites that only need the RPC surface to resolve. */
  static readonly layerTest = Layer.succeed(
    UsageService,
    UsageService.of({
      readSummary: (input) =>
        Effect.succeed({
          contractVersion: USAGE_CONTRACT_VERSION,
          readAt: "1970-01-01T00:00:00.000Z",
          timeZone: input.timeZone,
          sinceDay: input.sinceDay,
          untilDay: input.untilDay,
          buckets: [],
          hourlyBuckets: [],
          sources: [],
          pricing: {
            status: "unavailable",
            source: LITELLM_RATES_URL,
            fetchedAt: null,
            knownModels: 0,
          },
          scanDurationMs: 0,
        }),
    }),
  );
}

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig;
  const settingsService = yield* ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;
  const usageProjects = yield* UsageProjects;
  const carriedSessions = yield* UsageCarriedSessions;
  const serviceScope = yield* Scope.Scope;

  const fileCache: ScanCache = new Map();
  const persistLock = yield* Semaphore.make(1);
  let cacheDirty = false;
  let cacheDirtyGeneration = 0;
  let lastAttemptedPersistGeneration = 0;
  let pendingPersistFiber: Fiber.Fiber<void, never> | null = null;
  let closed = false;

  const markCacheDirty = () => {
    cacheDirty = true;
    cacheDirtyGeneration += 1;
  };

  /**
   * Both caches are rebuildable, so a failed write costs one cold scan and must
   * never surface. Written atomically so a crash mid-write cannot leave a
   * truncated document that the next start would reject wholesale.
   */
  const writeCacheFile = (filePath: string, contents: string): Effect.Effect<boolean> =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.as(true),
      Effect.catchCause(() => Effect.succeed(false)),
    );

  const ratesCachePath = path.join(config.stateDir, "usage-model-rates.json");
  const scanCachePath = path.join(config.stateDir, "usage-scan-cache.json");
  let rates: RateTable = new Map();
  let ratesFetchedAtMs: number | null = null;
  let ratesStatus: UsageSummary["pricing"]["status"] = "unavailable";

  /**
   * Loads the LiteLLM rate table, preferring a fresh copy and falling back to
   * the on-disk snapshot. With neither, every model reports as unpriced rather
   * than the page failing.
   */
  const ensureRates = Effect.fn("UsageService.ensureRates")(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (ratesFetchedAtMs !== null && now - ratesFetchedAtMs < RATES_TTL_MS) return;

    if (ratesFetchedAtMs === null) {
      const fromDisk = yield* fileSystem.readFileString(ratesCachePath).pipe(
        Effect.flatMap(parseJsonFile),
        Effect.map(readRatesCacheFile),
        Effect.catchCause(() => Effect.succeed(null)),
      );
      if (fromDisk !== null) {
        const parsed =
          fromDisk.kind === "compact"
            ? parseCompactRateTable(fromDisk.rates)
            : parseRateTable(fromDisk.document);
        if (parsed.size > 0) {
          rates = parsed;
          ratesFetchedAtMs = fromDisk.fetchedAtMs;
          ratesStatus = "cached";
          if (now - fromDisk.fetchedAtMs < RATES_TTL_MS) return;
        }
      }
    }

    const fetched = yield* httpClient.get(LITELLM_RATES_URL).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.timeout(RATES_FETCH_TIMEOUT_MS),
      Effect.catchCause(() => Effect.succeed(null)),
    );
    if (fetched === null) {
      // The refresh failed; whatever we are serving is now past its TTL and
      // must not keep claiming to be fresh.
      if (rates.size > 0) ratesStatus = "cached";
      return;
    }

    const parsed = parseRateTable(fetched);
    if (parsed.size === 0) return;

    rates = parsed;
    ratesFetchedAtMs = now;
    ratesStatus = "fresh";

    // Persist only the parsed 5-field rate table rather than the full 3.7 MB
    // upstream LiteLLM catalog so cold starts read and parse ~25x less JSON.
    yield* writeCacheFile(
      ratesCachePath,
      JSON.stringify({
        fetchedAtMs: now,
        rates: Object.fromEntries(parsed),
      } satisfies CompactRatesCacheFile),
    );
  });

  /**
   * Where a Claude keeps its transcripts. A `homePath` from an older version
   * can name Claude's own folder instead of a home, so what is there decides.
   */
  const resolveClaudeTranscriptDir = Effect.fnUntraced(function* (agent: AgentSetup) {
    const main = yield* resolveClaudeProjectsDir(agent);
    const homePath = claudeHomePath(agent);
    const home = yield* resolveClaudeHomePath({ homePath });
    const candidates = [
      main,
      path.join(home, ".claude", "projects"),
      ...(homePath ? [path.join(home, "projects")] : []),
    ];
    for (const candidate of candidates) {
      const exists = yield* fileSystem
        .exists(candidate)
        .pipe(Effect.catchCause(() => Effect.succeed(false)));
      if (exists) return candidate;
    }
    return main;
  });

  /**
   * Each folder once, however many agents use it or link to it: Codex turns
   * carry nothing to tell a repeat by. Named by its real path, which is also
   * how a second server on this computer names it. The first one stays even
   * when it is missing, so the page can say so.
   */
  const distinctFolders = Effect.fnUntraced(function* (folders: ReadonlyArray<string>) {
    const distinct = new Set<string>();
    for (const [index, folder] of folders.entries()) {
      const real = yield* fileSystem
        .realPath(folder)
        .pipe(Effect.catchCause(() => Effect.succeed(index === 0 ? folder : null)));
      if (real !== null) distinct.add(real);
    }
    return [...distinct];
  });

  /** Resolves where each provider keeps its usage: transcript folders and databases. */
  const resolveSources = Effect.fn("UsageService.resolveSources")(function* () {
    // A settings failure must surface as an error: swallowing it here would
    // present "zero usage from every provider" as a valid answer.
    const settings = yield* settingsService.getSettings.pipe(
      Effect.catchCause(
        (cause) =>
          new UsageReadError({
            reason: "scanFailed",
            // Bounded description; the squashed failure travels as the cause.
            // Squashed, not the Cause tree: a full tree in a Defect field is
            // the unbounded wire payload the bounded detail exists to avoid.
            detail: "Server settings could not be read.",
            cause: Cause.squash(cause),
          }),
      ),
    );

    const instancesById = deriveProviderInstanceConfigMap(settings);
    const instances = Object.values(instancesById);
    // Every Claude and Codex set up here, the default one first, then the
    // terminal's own. After a home is moved in Settings, what was used before
    // is still in the old one.
    const setups = (driver: "claudeAgent" | "codex"): ReadonlyArray<AgentSetup> => {
      const main = instancesById[defaultInstanceIdForDriver(ProviderDriverKind.make(driver))];
      return [
        ...(main ? [main] : []),
        ...instances.filter((instance) => instance !== main && String(instance.driver) === driver),
        {},
      ];
    };
    const accountFolders = (driver: "claudeAgent" | "codex") =>
      Effect.forEach(setups(driver), (agent) => resolveAccountHistoryDir(driver, agent)).pipe(
        Effect.map((folders) => folders.filter((folder) => folder !== null)),
      );
    const claudeFolders = yield* distinctFolders([
      ...(yield* Effect.forEach(setups("claudeAgent"), resolveClaudeTranscriptDir)),
      ...(yield* accountFolders("claudeAgent")),
    ]);
    const codexFolders = yield* distinctFolders([
      ...(yield* Effect.forEach(setups("codex"), (agent) => resolveCodexSessionsDir(agent))),
      ...(yield* accountFolders("codex")),
    ]);

    // The main Grok folder: extra accounts link their `sessions` back to it.
    // Grok is opt-in, so it is a source only once it has kept a conversation.
    const grokEnvHome = readEnvVar(process.env, "GROK_HOME")?.trim();
    const grokHomeDir = grokEnvHome
      ? path.resolve(expandHomePath(grokEnvHome))
      : path.join(NodeOS.homedir(), ".grok");
    const grokSessions = path.join(grokHomeDir, "sessions");
    const grokUsed = yield* fileSystem
      .exists(grokSessions)
      .pipe(Effect.catchCause(() => Effect.succeed(false)));

    // Pi's own folder, which Threadlines' Pi uses too. Its sessions are
    // counted once Pi has kept one.
    const piSessions = path.join(piAgentDir(process.env), "sessions");
    const piUsed = yield* fileSystem
      .exists(piSessions)
      .pipe(Effect.catchCause(() => Effect.succeed(false)));

    const existing = (candidates: Iterable<string>) =>
      Effect.filter([...new Set(candidates)], (candidate) =>
        fileSystem.exists(candidate).pipe(Effect.catchCause(() => Effect.succeed(false))),
      );

    // Muse's own folder, which the terminal and Threadlines' Muse share, plus
    // any folder an instance's own environment moves it to.
    const museFolders = yield* existing([
      museSessionsDir(process.env),
      ...instances
        .filter((instance) => String(instance.driver) === "muse")
        .map((instance) => museSessionsDir(museHostEnvironment(instance.environment))),
    ]);

    // Every OpenCode database: the terminal's own, and the one each instance
    // uses (an account folder gives it its own). A data folder holds one per
    // release channel. A server-URL instance keeps its data on that server.
    const openCodeLocations = [
      openCodeDatabaseLocation({ accountFolder: "", environment: process.env }),
      ...instances.flatMap((instance) => {
        if (String(instance.driver) !== "opencode") return [];
        const openCode = decodeOpenCodeSettings(instance.config ?? {});
        if (Option.isNone(openCode) || openCode.value.serverUrl.trim()) return [];
        const accountFolder = openCode.value.accountFolder.trim();
        return [
          openCodeDatabaseLocation({
            accountFolder: accountFolder ? path.resolve(expandHomePath(accountFolder)) : "",
            environment: mergeProviderInstanceEnvironment(instance.environment ?? []),
          }),
        ];
      }),
    ];
    const openCodeDatabases = yield* existing(
      (yield* Effect.forEach(openCodeLocations, (location) =>
        "file" in location
          ? Effect.succeed([location.file])
          : fileSystem.readDirectory(location.folder).pipe(
              Effect.map((names) =>
                names
                  .filter((name) => OPENCODE_DATABASE_FILE_NAME.test(name))
                  .map((name) => path.join(location.folder, name)),
              ),
              Effect.catchCause(() => Effect.succeed([])),
            ),
      )).flat(),
    );

    // The turn usage Threadlines records for agents that keep none on disk (plus Grok Build).
    const ledgerFolders = yield* Effect.filter(USAGE_LEDGER_PROVIDERS, (provider) =>
      fileSystem
        .exists(usageLedgerDir(config.stateDir, provider))
        .pipe(Effect.catchCause(() => Effect.succeed(false))),
    );
    const hasGrokLedger = ledgerFolders.includes("grok");
    const otherLedgerFolders = ledgerFolders.filter((provider) => provider !== "grok");

    // Pre-ledger Grok Build (`@cursor/sdk`) runs stored under `<stateDir>/provider-sessions/cursor`.
    const cursorSessionsDir = cursorSdkSessionsRoot(config.stateDir);
    const cursorSessionsUsed = yield* fileSystem
      .exists(cursorSessionsDir)
      .pipe(Effect.catchCause(() => Effect.succeed(false)));

    const files = (
      provider: UsageProviderKind,
      dir: string,
      fileName?: string,
      format?: UsageFileFormat,
    ): UsageScanSource => ({
      kind: "files",
      provider,
      dir,
      ...(fileName !== undefined ? { fileName } : {}),
      ...(format !== undefined ? { format } : {}),
    });
    return [
      ...claudeFolders.map((dir) => files("claude", dir)),
      ...codexFolders.map((dir) => files("codex", dir)),
      // Scan the Grok ledger before `@cursor/sdk` runs.json so ledger entries with
      // server-reported cost win per-run deduplication while historical pre-ledger runs remain counted.
      ...(hasGrokLedger
        ? [files("grok", usageLedgerDir(config.stateDir, "grok"), undefined, "ledger")]
        : []),
      ...(cursorSessionsUsed ? [files("grok", cursorSessionsDir, "runs.json", "cursorRuns")] : []),
      ...(grokUsed ? [files("grok", grokSessions, "updates.jsonl", "transcript")] : []),
      ...(piUsed ? [files("pi", piSessions)] : []),
      ...museFolders.map((dir) => files("muse", dir)),
      ...openCodeDatabases.map((databasePath): UsageScanSource => ({
        kind: "database",
        provider: "opencode",
        path: databasePath,
        read: (sinceMs) => readOpenCodeUsage(databasePath, sinceMs),
      })),
      ...otherLedgerFolders.map((provider) =>
        files(provider, usageLedgerDir(config.stateDir, provider), undefined, "ledger"),
      ),
    ];
  });

  /**
   * Loads the persisted scan cache exactly once per process.
   *
   * `Effect.cached` makes concurrent first readers await the same load rather
   * than each seeing a "loaded" flag set before the read finished and cold
   * scanning against an empty cache.
   */
  const ensureScanCacheLoaded = yield* Effect.cached(
    Effect.gen(function* () {
      const document = yield* fileSystem.readFileString(scanCachePath).pipe(
        Effect.flatMap(parseJsonFile),
        Effect.catchCause(() => Effect.succeed(null)),
      );
      if (document === null) return;
      for (const [cachedPath, entry] of decodeScanCache(document)) fileCache.set(cachedPath, entry);
    }),
  );

  const flushScanCacheNow = persistLock.withPermits(1)(
    Effect.gen(function* () {
      if (!cacheDirty) return;
      const generation = cacheDirtyGeneration;
      lastAttemptedPersistGeneration = generation;
      // Cleared only after the write lands and no newer scan dirtied the map,
      // so a failed or superseded persist is retried instead of leaving disk stale.
      const written = yield* writeCacheFile(
        scanCachePath,
        JSON.stringify(encodeScanCache(fileCache)),
      );
      if (written && cacheDirtyGeneration === generation) {
        cacheDirty = false;
      }
    }).pipe(Effect.uninterruptible),
  );

  const schedulePersistScanCache: Effect.Effect<void> = Effect.gen(function* () {
    if (!cacheDirty || closed || pendingPersistFiber !== null) return;
    pendingPersistFiber = yield* Effect.sleep(`${SCAN_CACHE_PERSIST_DEBOUNCE_MS} millis`).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          pendingPersistFiber = null;
          yield* flushScanCacheNow;
          // Only re-arm automatically if a newer scan arrived while the write
          // was in flight; a failed write on an idle server waits for the next
          // scan instead of spinning every 5 seconds.
          if (cacheDirty && !closed && cacheDirtyGeneration !== lastAttemptedPersistGeneration) {
            yield* schedulePersistScanCache;
          }
        }),
      ),
      Effect.forkIn(serviceScope),
    );
  });

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      closed = true;
      const pending = pendingPersistFiber;
      pendingPersistFiber = null;
      if (pending !== null) {
        yield* Fiber.interrupt(pending).pipe(Effect.ignore);
      }
      yield* flushScanCacheNow;
    }).pipe(Effect.ignore),
  );

  /** What a file held when it was last read, or null when it has changed since. */
  const cachedRecords = (
    filePath: string,
    size: number,
    mtimeMs: number,
    provider: UsageProviderKind,
  ): readonly UsageRecord[] | null => {
    const cached = fileCache.get(filePath);
    // Provider is part of the identity: if both providers were ever pointed
    // at one directory, a hit parsed by the other parser must not be reused.
    return cached &&
      cached.size === size &&
      cached.mtimeMs === mtimeMs &&
      cached.provider === provider
      ? cached.records
      : null;
  };

  /** Parses one transcript into the cache, going on from the last read when it has grown. */
  const readIntoCache = async (
    filePath: string,
    size: number,
    mtimeMs: number,
    provider: UsageProviderKind,
    format?: UsageFileFormat,
  ): Promise<readonly UsageRecord[]> => {
    const cached = fileCache.get(filePath);
    const isGrown = cached?.provider === provider && size > cached.size;
    const parsed = await readTranscript(
      filePath,
      provider,
      mtimeMs,
      format,
      isGrown && cached.resume !== undefined
        ? { records: cached.records, resume: cached.resume }
        : undefined,
    );
    // A read failure is not an empty transcript: caching it under this
    // (size, mtime) would silently drop the file's usage until it changes.
    if (parsed === null) return [];
    // Stored already de-duplicated within the file, which is the bulk of all
    // duplicates. The aggregator still runs the cross-file dedupe pass.
    const records = dedupeWithinFile(parsed.records);

    fileCache.set(filePath, {
      size,
      mtimeMs,
      provider,
      records,
      ...(parsed.resume === null ? {} : { resume: parsed.resume }),
    });
    markCacheDirty();
    return records;
  };

  const readsUnderWay = new Map<string, Promise<readonly UsageRecord[]>>();

  /**
   * One transcript's records, from the cache when it is unchanged. Requests
   * that overlap go through the same files in the same order, so a file another
   * one is reading is waited for instead of read twice.
   */
  const readFileRecords = (
    filePath: string,
    size: number,
    mtimeMs: number,
    provider: UsageProviderKind,
    format?: UsageFileFormat,
  ): Effect.Effect<readonly UsageRecord[]> =>
    Effect.gen(function* () {
      for (;;) {
        const unchanged = cachedRecords(filePath, size, mtimeMs, provider);
        if (unchanged !== null) return unchanged;
        const underWay = readsUnderWay.get(filePath);
        if (underWay === undefined) break;
        yield* Effect.promise(() => underWay);
      }
      const read = readIntoCache(filePath, size, mtimeMs, provider, format).finally(() =>
        readsUnderWay.delete(filePath),
      );
      readsUnderWay.set(filePath, read);
      return yield* Effect.promise(() => read);
    });

  const listSourceFiles = (
    source: UsageFileSource,
    sinceMs: number,
  ): Effect.Effect<readonly TranscriptFile[]> =>
    Effect.promise(() =>
      source.format === "cursorRuns"
        ? listCursorSdkRunFiles(source.dir, sinceMs)
        : listTranscriptFiles(source.dir, sinceMs, source.fileName),
    );

  /**
   * Reads the window's files, newest first, and stops once `budgetMs` is up.
   * Returns each source's files, what they held, and the start of the first
   * day whose files are all read: the window's own when none is left. The last
   * day is always read, however long it takes.
   */
  const readNewestFirst = Effect.fn("UsageService.readNewestFirst")(function* (
    scanSources: readonly UsageScanSource[],
    window: { readonly sinceMs: number; readonly untilMs: number },
    budgetMs: number,
  ) {
    const listedFiles = new Map<UsageScanSource, readonly TranscriptFile[]>();
    const newestFirst: { readonly file: TranscriptFile; readonly source: UsageFileSource }[] = [];
    for (const source of scanSources) {
      if (source.kind !== "files") continue;
      const files = yield* listSourceFiles(source, window.sinceMs - MTIME_SLACK_MS);
      listedFiles.set(source, files);
      for (const file of files) newestFirst.push({ file, source });
    }
    newestFirst.sort((left, right) => right.file.mtimeMs - left.file.mtimeMs);

    // Kept for the whole request: another one can put a newer version of a file
    // in the cache meanwhile, and asking again would read this one from the start.
    const recordsOf = new Map<TranscriptFile, readonly UsageRecord[]>();
    const startedAtMs = yield* Clock.currentTimeMillis;
    for (const { file, source } of newestFirst) {
      const { path: filePath, size, mtimeMs } = file;
      const { provider, format } = source;
      const unchanged = cachedRecords(filePath, size, mtimeMs, provider);
      if (unchanged !== null) {
        recordsOf.set(file, unchanged);
        continue;
      }
      if ((yield* Clock.currentTimeMillis) - startedAtMs >= budgetMs) {
        // The first day whose window leaves this file out, and with it every
        // older one: a shorter request for that day would not list them.
        const completeSinceMs = (Math.floor((mtimeMs + MTIME_SLACK_MS) / DAY_MS) + 1) * DAY_MS;
        if (completeSinceMs <= window.untilMs) {
          return { listedFiles, recordsOf, sinceMs: completeSinceMs };
        }
      }
      recordsOf.set(file, yield* readFileRecords(filePath, size, mtimeMs, provider, format));
    }
    return { listedFiles, recordsOf, sinceMs: window.sinceMs };
  });

  interface InFlightSummaryRead {
    readonly deferred: Deferred.Deferred<UsageSummary, UsageReadError>;
    fiber: Fiber.Fiber<void, never> | null;
    waiters: number;
  }
  const inFlightSummaries = new Map<string, InFlightSummaryRead>();

  /**
   * The folder cells as projects. A failed lookup leaves the split out: the
   * page then says projects are missing, and every other figure still stands.
   */
  const splitByProject = (aggregated: AggregateResult): Effect.Effect<UsageByProject | null> => {
    const folders = new Set(
      [...aggregated.folderDays, ...aggregated.folderHours].flatMap((cell) =>
        cell.folder === undefined ? [] : [cell.folder],
      ),
    );
    return usageProjects.resolve(folders).pipe(
      Effect.timeout(PROJECT_SPLIT_TIMEOUT_MS),
      Effect.map(({ list, projectOf }) => ({
        list,
        buckets: foldFoldersIntoProjects(aggregated.folderDays, projectOf).map(
          ({ period, ...cell }) => ({ day: period as UsageDay, ...cell }),
        ),
        hourlyBuckets: foldFoldersIntoProjects(aggregated.folderHours, projectOf).map(
          ({ period, ...cell }) => ({ hourStartMs: period, ...cell }),
        ),
      })),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not split usage by project", { cause }).pipe(Effect.as(null)),
      ),
    );
  };

  const runReadSummary = Effect.fn("UsageService.readSummary")(function* (
    input: UsageSummaryInput,
    shownProviders: ReadonlySet<string>,
    window: { readonly sinceMs: number; readonly untilMs: number },
  ) {
    const startedAtMs = yield* Clock.currentTimeMillis;
    yield* ensureScanCacheLoaded;

    const hostId = NodeOS.hostname();
    // The home resolvers ask for `Path` themselves; satisfy them from the
    // instance we already hold so `readSummary` stays context-free.
    // Only the providers the client can show: one built before a provider
    // existed would fail to decode the whole summary over it.
    const scanSources = (yield* resolveSources().pipe(
      Effect.provideService(Path.Path, path),
    )).filter((source) => shownProviders.has(source.provider));
    const [{ listedFiles, recordsOf, sinceMs }] = yield* Effect.all(
      [
        readNewestFirst(scanSources, window, input.readBudgetMs ?? Number.POSITIVE_INFINITY),
        ensureRates(),
      ],
      { concurrency: "unbounded" },
    );
    // From here on this is a request for the days that are read, so their
    // figures are the ones a request for only them would get.
    const sinceDay =
      sinceMs === window.sinceMs
        ? input.sinceDay
        : UsageDay.make(DateTime.formatIso(DateTime.makeUnsafe(sinceMs)).slice(0, 10));
    const windowStartMs = sinceMs - MTIME_SLACK_MS;
    const filesOf = (source: UsageScanSource) =>
      (listedFiles.get(source) ?? []).filter((file) => file.mtimeMs >= windowStartMs);

    const aggregator = new UsageAggregator({
      timeZone: input.timeZone,
      sinceDay,
      untilDay: input.untilDay,
      rates,
      // The current hour and the USAGE_RECENT_HOURS before it, which is one
      // hour of slack for a client whose clock trails this one.
      hourlySinceMs: hourStartOf(startedAtMs) - USAGE_RECENT_HOURS * HOUR_MS,
      byFolder: input.includeProjects === true,
    });

    // Usage that came with a chat from another computer counts there. Which
    // records those are takes every file of the chat's agent, before any counts.
    const carried = yield* carriedSessions
      .landedSince(windowStartMs)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not tell moved chats' usage apart", { cause }).pipe(
            Effect.as([]),
          ),
        ),
      );
    const carriedProviders = new Set(carried.map(({ provider }) => provider));
    const filesOfCarried: UsageFile[] = [];
    for (const source of scanSources) {
      const { provider } = source;
      if (source.kind !== "files" || !carriedProviders.has(provider)) continue;
      for (const file of filesOf(source)) {
        filesOfCarried.push({ ...file, provider, records: recordsOf.get(file) ?? [] });
      }
    }
    const isCarried = findCarriedUsage(filesOfCarried, carried);

    const sources: UsageSource[] = [];
    const livePaths = new Set<string>();
    const walkedRoots: string[] = [];
    // Deduplicate contributing `@cursor/sdk` agent IDs across the Grok ledger
    // and historical `runs.json` so resuming a pre-upgrade agent does not count
    // the same conversation as two sessions when the client sums source counts.
    const seenCursorAgentSessions = new Set<string>();

    for (const source of scanSources) {
      const { provider } = source;
      // The index this source's summary entry will have; buckets carry it.
      const sourceIndex = sources.length;
      const dir = source.kind === "files" ? source.dir : source.path;
      const volumeId = yield* Effect.promise(() => readDirectoryVolumeId(dir));
      const exists = yield* fileSystem
        .exists(dir)
        .pipe(Effect.catchCause(() => Effect.succeed(false)));
      const scannedAt = yield* DateTime.now;

      if (exists && source.kind === "database") {
        const records = yield* Effect.sync(() => source.read(windowStartMs));
        const sessionIds = new Set<string>();
        for (const record of records ?? []) {
          if (aggregator.add(record, sourceIndex) && record.sessionId.length > 0) {
            sessionIds.add(record.sessionId);
          }
        }
        sources.push({
          fingerprint: { hostId, provider, resolvedHomePath: dir, volumeId },
          status: records === null ? "failed" : "ok",
          lastScannedAt: DateTime.formatIso(scannedAt),
          scannedFiles: records === null ? 0 : 1,
          skippedFiles: records === null ? 1 : 0,
          distinctSessions: sessionIds.size,
          message: records === null ? "The database could not be read." : null,
        });
        continue;
      }

      if (!exists) {
        sources.push({
          fingerprint: { hostId, provider, resolvedHomePath: dir, volumeId },
          status: "missing",
          lastScannedAt: DateTime.formatIso(scannedAt),
          scannedFiles: 0,
          skippedFiles: 0,
          distinctSessions: 0,
          message: "No transcript directory on this environment.",
        });
        continue;
      }

      walkedRoots.push(dir);
      const fileFormat = source.kind === "files" ? source.format : undefined;
      let scannedFiles = 0;
      let skippedFiles = 0;
      // Distinct per directory. Buckets carry per-cell session counts, but a
      // session spans days and models, so clients total this figure instead.
      const sessionIds = new Set<string>();
      const dedupeCursorSession =
        provider === "grok" && (fileFormat === "ledger" || fileFormat === "cursorRuns");

      for (const file of filesOf(source)) {
        livePaths.add(file.path);
        const records = recordsOf.get(file) ?? [];
        if (records.length === 0) {
          skippedFiles += 1;
          continue;
        }
        scannedFiles += 1;
        for (const record of records) {
          if (isCarried(file.path, record)) continue;
          // Only sessions that contributed in-window count: the mtime slack
          // admits boundary files whose records fall outside the range.
          if (aggregator.add(record, sourceIndex) && record.sessionId.length > 0) {
            if (dedupeCursorSession) {
              if (!seenCursorAgentSessions.has(record.sessionId)) {
                seenCursorAgentSessions.add(record.sessionId);
                sessionIds.add(record.sessionId);
              }
            } else {
              sessionIds.add(record.sessionId);
            }
          }
        }
      }

      sources.push({
        fingerprint: { hostId, provider, resolvedHomePath: dir, volumeId },
        status: "ok",
        lastScannedAt: DateTime.formatIso(scannedAt),
        scannedFiles,
        skippedFiles,
        distinctSessions: sessionIds.size,
        message: null,
      });
    }

    const pruned = pruneScanCache(fileCache, {
      livePaths,
      walkedRoots,
      windowStartMs,
      retentionCutoffMs: startedAtMs - CACHE_RETENTION_MS,
    });
    if (pruned > 0) markCacheDirty();
    yield* schedulePersistScanCache;

    const aggregated = aggregator.finish();
    const projects = input.includeProjects === true ? yield* splitByProject(aggregated) : null;
    const readAt = yield* DateTime.now;
    const finishedAtMs = yield* Clock.currentTimeMillis;

    return {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: DateTime.formatIso(readAt),
      timeZone: input.timeZone,
      sinceDay,
      untilDay: input.untilDay,
      buckets: aggregated.buckets,
      hourlyBuckets: aggregated.hourlyBuckets,
      ...(projects === null ? {} : { projects }),
      sources,
      pricing: {
        status: ratesStatus,
        source: LITELLM_RATES_URL,
        fetchedAt:
          ratesFetchedAtMs === null
            ? null
            : DateTime.formatIso(DateTime.makeUnsafe(ratesFetchedAtMs)),
        knownModels: rates.size,
      },
      scanDurationMs: Math.max(0, finishedAtMs - startedAtMs),
    } satisfies UsageSummary;
  });

  const readSummary = (input: UsageSummaryInput): Effect.Effect<UsageSummary, UsageReadError> => {
    if (input.sinceDay > input.untilDay) {
      return Effect.fail(
        new UsageReadError({
          reason: "invalidWindow",
          detail: `sinceDay '${input.sinceDay}' is after untilDay '${input.untilDay}'`,
        }),
      );
    }

    const windowStart = DateTime.make(`${input.sinceDay}T00:00:00Z`);
    const windowEnd = DateTime.make(`${input.untilDay}T00:00:00Z`);
    if (Option.isNone(windowStart) || Option.isNone(windowEnd)) {
      return Effect.fail(
        new UsageReadError({
          reason: "invalidWindow",
          detail: `'${input.sinceDay}'..'${input.untilDay}' is not a valid date range`,
        }),
      );
    }

    const window = {
      sinceMs: DateTime.toEpochMillis(windowStart.value),
      untilMs: DateTime.toEpochMillis(windowEnd.value),
    };
    const spanDays = Math.round((window.untilMs - window.sinceMs) / DAY_MS) + 1;
    // The scan cache only retains this far back, so a longer window would cold
    // scan every call. Reject it rather than silently taking minutes.
    if (spanDays > USAGE_MAX_WINDOW_DAYS) {
      return Effect.fail(
        new UsageReadError({
          reason: "invalidWindow",
          detail: `window of ${spanDays} days exceeds the ${USAGE_MAX_WINDOW_DAYS}-day maximum`,
        }),
      );
    }

    const shownProviders = new Set<string>(input.providers ?? USAGE_LEGACY_PROVIDER_KINDS);
    const key = JSON.stringify([
      input.sinceDay,
      input.untilDay,
      input.timeZone,
      [...shownProviders].toSorted(),
      input.includeProjects === true,
      input.readBudgetMs ?? null,
    ]);

    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        let entry = inFlightSummaries.get(key);
        if (entry === undefined) {
          // Allocate synchronously so Effect's cooperative scheduler cannot
          // yield between the map lookup and insertion.
          const deferred = Deferred.makeUnsafe<UsageSummary, UsageReadError>();
          const created: InFlightSummaryRead = { deferred, fiber: null, waiters: 1 };
          inFlightSummaries.set(key, created);
          created.fiber = yield* Effect.exit(
            Effect.interruptible(runReadSummary(input, shownProviders, window)),
          ).pipe(
            Effect.flatMap((exit) =>
              Effect.sync(() => {
                if (inFlightSummaries.get(key) === created) {
                  inFlightSummaries.delete(key);
                }
              }).pipe(Effect.andThen(Deferred.done(deferred, exit)), Effect.asVoid),
            ),
            Effect.forkDetach,
          );
          entry = created;
        } else {
          entry.waiters += 1;
        }
        const activeEntry = entry;
        return yield* restore(Deferred.await(activeEntry.deferred)).pipe(
          Effect.onInterrupt(() =>
            Effect.suspend(() => {
              activeEntry.waiters -= 1;
              if (activeEntry.waiters <= 0 && inFlightSummaries.get(key) === activeEntry) {
                inFlightSummaries.delete(key);
                return activeEntry.fiber
                  ? Fiber.interrupt(activeEntry.fiber).pipe(Effect.forkDetach, Effect.asVoid)
                  : Effect.void;
              }
              return Effect.void;
            }),
          ),
        );
      }),
    );
  };

  return { readSummary } as const;
});

export const UsageServiceLive = Layer.effect(UsageService, make);
