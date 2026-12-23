// @effect-diagnostics nodeBuiltinImport:off
/**
 * Offline database compaction (`threadlines compact-db`).
 *
 * Prunes dead rows via `StorageMaintenance`, switches existing `auto_vacuum = 0`
 * databases to `auto_vacuum = INCREMENTAL`, and runs `VACUUM` offline so freed
 * pages return to the filesystem without risking Electron's startup deadlines.
 */
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Command, Flag, GlobalFlag } from "effect/cli";

import { makeRuntimeSqliteLayer } from "../persistence/Layers/Sqlite.ts";
import { assertOwnMigrationHistory } from "../persistence/MigrationHistory.ts";
import { runMigrations, DEFAULT_SQLITE_CACHE_SIZE_KIB } from "../persistence/Migrations.ts";
import {
  readDatabasePageStats,
  StorageMaintenanceLive,
} from "../persistence/Layers/StorageMaintenance.ts";
import {
  StorageMaintenance,
  type StorageMaintenanceReport,
} from "../persistence/Services/StorageMaintenance.ts";
import { readPictureMoveState, writePictureMoveState } from "../pictures/pictureMoveState.ts";
import { baseDirFlag, resolveCliAuthConfig } from "./config.ts";

// VACUUM can need two copies for the temporary database and the WAL.
const VACUUM_HEADROOM_BYTES = 512 * 1024 * 1024;
/** A server that is still closing keeps the database a moment longer. */
const LOCK_WAIT_MS = 5_000;

/** What stood in the way, for a caller that words it itself. */
export type CompactDbProblem =
  | { readonly kind: "space"; readonly missingBytes: number; readonly drive: "database" | "temp" }
  | { readonly kind: "locked" }
  | { readonly kind: "damaged" };

export class CompactDbError extends Data.TaggedError("CompactDbError")<{
  readonly message: string;
  readonly problem?: CompactDbProblem;
}> {}

export interface CompactDatabaseInput {
  readonly dbPath: string;
  /**
   * Where a running server records its pid. Without it only SQLite's lock says
   * whether the database is in use.
   */
  readonly serverRuntimeStatePath?: string;
  readonly skipPrune?: boolean;
  /** Override available-disk check in tests. */
  readonly availableBytesOverride?: number;
  /** Override filesystem free-space probe in tests. */
  readonly readAvailableBytes?: (directory: string) => Promise<number>;
}

export interface CompactDatabaseResult {
  readonly dbPath: string;
  readonly sizeBeforeBytes: number;
  readonly sizeAfterBytes: number;
  readonly reclaimedBytes: number;
  readonly autoVacuumBefore: number;
  readonly autoVacuumAfter: number;
  readonly maintenanceReport: StorageMaintenanceReport | null;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 bytes";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  const mib = bytes / (1024 * 1024);
  if (mib >= 1024) {
    return `${(mib / 1024).toFixed(2)} GiB`;
  }
  return `${mib.toFixed(1)} MiB`;
}

async function readFileBytesIfPresent(filePath: string): Promise<number> {
  try {
    const stat = await NodeFs.stat(filePath);
    return stat.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

async function readDatabaseFootprintBytes(dbPath: string): Promise<number> {
  const [main, wal, shm] = await Promise.all([
    readFileBytesIfPresent(dbPath),
    readFileBytesIfPresent(`${dbPath}-wal`),
    readFileBytesIfPresent(`${dbPath}-shm`),
  ]);
  return main + wal + shm;
}

export async function readAvailableDiskBytes(directory: string): Promise<number> {
  const statfs = await NodeFs.statfs(directory);
  const available = Number(statfs.bavail) * Number(statfs.bsize);
  if (!Number.isFinite(available) || available < 0) {
    throw new Error(`Invalid statfs free-space reading (${available})`);
  }
  return available;
}

const assertServerNotRunning = (
  serverRuntimeStatePath: string,
): Effect.Effect<void, CompactDbError> =>
  Effect.gen(function* () {
    const readOutcome = yield* Effect.promise(
      async (): Promise<
        | { readonly kind: "missing" }
        | { readonly kind: "read"; readonly content: string }
        | { readonly kind: "error" }
      > => {
        try {
          return {
            kind: "read",
            content: await NodeFs.readFile(serverRuntimeStatePath, "utf8"),
          };
        } catch (error) {
          if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
            return { kind: "missing" };
          }
          return { kind: "error" };
        }
      },
    );

    if (readOutcome.kind === "missing") {
      return;
    }
    if (readOutcome.kind === "error") {
      return yield* new CompactDbError({
        message: `Could not verify whether Threadlines is running because ${serverRuntimeStatePath} could not be read. Quit Threadlines before running compact-db.`,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(readOutcome.content.trim());
    } catch {
      return yield* new CompactDbError({
        message: `Could not verify whether Threadlines is running because ${serverRuntimeStatePath} is malformed. Quit Threadlines and inspect or remove that file before running compact-db.`,
      });
    }

    const pid =
      typeof parsed === "object" && parsed !== null && "pid" in parsed
        ? (parsed as { readonly pid?: unknown }).pid
        : undefined;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
      return yield* new CompactDbError({
        message: `Could not verify whether Threadlines is running because ${serverRuntimeStatePath} has no valid pid. Quit Threadlines and inspect or remove that file before running compact-db.`,
      });
    }

    // Every container numbers its processes from 1, so a server that was killed in
    // one can have had the number this process has now. The lock below still finds
    // a server that runs in another container.
    if (pid !== process.pid && isPidAlive(pid)) {
      return yield* new CompactDbError({
        message: `A Threadlines server is currently running (pid ${pid}). Quit Threadlines before running compact-db.`,
      });
    }
  });

// Mirror SQLite's temporary file search without changing process-wide settings.
// https://www.sqlite.org/tempfiles.html#temporary_file_storage_locations
async function sqliteTempDirectory(): Promise<string> {
  if (process.platform === "win32") {
    // GetTempPath checks TMP before TEMP.
    return process.env.TMP || process.env.TEMP || process.env.USERPROFILE || NodeOs.tmpdir();
  }
  for (const dir of [
    process.env.SQLITE_TMPDIR,
    process.env.TMPDIR,
    "/var/tmp",
    "/usr/tmp",
    "/tmp",
    ".",
  ]) {
    if (!dir) continue;
    try {
      if (!(await NodeFs.stat(dir)).isDirectory()) continue;
      await NodeFs.access(dir, NodeFs.constants.W_OK | NodeFs.constants.X_OK);
      return dir;
    } catch {
      // SQLite skips inaccessible directories.
    }
  }
  throw new Error("No writable SQLite temporary directory.");
}

/**
 * The free bytes compacting needs on the database's drive and on the drive
 * SQLite puts temporary files on. For a database that will shrink first, count
 * the bytes that are about to come free in `reusableBytes`.
 */
export const vacuumSpace = (
  dbPath: string,
  stats: { readonly databaseBytes: number; readonly reusableBytes: number },
) =>
  Effect.tryPromise({
    try: async () => {
      const dbDirectory = NodePath.dirname(await NodeFs.realpath(dbPath));
      const tempDirectory = await sqliteTempDirectory();
      const [database, temp] = await Promise.all([NodeFs.stat(dbPath), NodeFs.stat(tempDirectory)]);
      const sharedVolume = database.dev === temp.dev;
      // The temporary database and WAL each hold the rebuilt data. Keep at
      // least one full database of headroom even on a mostly empty database.
      const liveBytes = stats.databaseBytes - stats.reusableBytes;
      const requiredFreeBytes =
        Math.max(database.size, stats.databaseBytes, sharedVolume ? 2 * liveBytes : liveBytes) +
        VACUUM_HEADROOM_BYTES;
      return {
        dbDirectory,
        requiredFreeBytes,
        tempDirectory,
        requiredTempBytes: liveBytes + VACUUM_HEADROOM_BYTES,
        sharedVolume,
      };
    },
    catch: () =>
      new CompactDbError({
        message:
          "Could not locate the database or SQLite temporary directory for the free space check.",
      }),
  });

const readFootprint = (dbPath: string) =>
  Effect.tryPromise({
    try: () => readDatabaseFootprintBytes(dbPath),
    catch: () => new CompactDbError({ message: `Could not measure the database at ${dbPath}.` }),
  });

const requireDatabase = (dbPath: string) =>
  Effect.gen(function* () {
    const dbExists = yield* Effect.promise(() =>
      NodeFs.stat(dbPath).then(
        (stat) => stat.isFile(),
        () => false,
      ),
    );
    if (!dbExists) {
      return yield* new CompactDbError({
        message: `Database not found at ${dbPath}.`,
      });
    }
  });

const checkDirectorySpace = (
  input: CompactDatabaseInput,
  directory: string,
  requiredFreeBytes: number,
  drive: "database" | "temp",
) =>
  Effect.gen(function* () {
    const probeAvailableBytes = input.readAvailableBytes ?? readAvailableDiskBytes;
    const availableBytes =
      input.availableBytesOverride !== undefined
        ? input.availableBytesOverride
        : yield* Effect.tryPromise({
            try: () => probeAvailableBytes(directory),
            catch: () =>
              new CompactDbError({
                message: `Could not determine free disk space for ${directory}.`,
              }),
          });
    if (!Number.isFinite(availableBytes) || availableBytes < requiredFreeBytes) {
      return yield* new CompactDbError({
        message: `Not enough free disk space in ${directory}. VACUUM needs at least ${formatBytes(requiredFreeBytes)}. Only ${formatBytes(availableBytes)} is available.`,
        ...(Number.isFinite(availableBytes)
          ? {
              problem: {
                kind: "space" as const,
                missingBytes: requiredFreeBytes - availableBytes,
                drive,
              },
            }
          : {}),
      });
    }
  });

const checkDiskSpace = (
  input: CompactDatabaseInput,
  space: Effect.Success<ReturnType<typeof vacuumSpace>>,
) =>
  Effect.gen(function* () {
    yield* checkDirectorySpace(input, space.dbDirectory, space.requiredFreeBytes, "database");
    yield* checkDirectorySpace(input, space.tempDirectory, space.requiredTempBytes, "temp");
  });

export const inspectDatabase = (dbPath: string) =>
  Effect.gen(function* () {
    yield* requireDatabase(dbPath);
    const stats = yield* assertOwnMigrationHistory(dbPath).pipe(
      Effect.andThen(readDatabasePageStats),
      Effect.provide(makeRuntimeSqliteLayer({ filename: dbPath, readonly: true })),
    );
    return { ...stats, ...(yield* vacuumSpace(dbPath, stats)) };
  });

const truncateWal = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    readonly busy: number;
    readonly log: number;
    readonly checkpointed: number;
  }>`
    PRAGMA wal_checkpoint(TRUNCATE)
  `;
  if (row?.busy !== 0 || row.log !== 0 || row.checkpointed !== 0) {
    return yield* new CompactDbError({
      message:
        "SQLite could not finish the WAL checkpoint. Quit Threadlines and close other database connections.",
    });
  }
});

export const compactDatabase = (input: CompactDatabaseInput) =>
  Effect.gen(function* () {
    if (input.serverRuntimeStatePath !== undefined) {
      yield* assertServerNotRunning(input.serverRuntimeStatePath);
    }
    const sizeBeforeBytes = yield* readFootprint(input.dbPath);
    yield* checkDiskSpace(input, yield* inspectDatabase(input.dbPath));

    // A dedicated connection avoids startup migrations, mmap and checkpoint workers
    // before we hold the lock. SQLite keeps the exclusive lock until close.
    const sqliteLayer = StorageMaintenanceLive.pipe(
      Layer.provideMerge(makeRuntimeSqliteLayer({ filename: input.dbPath })),
    );
    const { autoVacuumBefore, autoVacuumAfter, maintenanceReport } = yield* Effect.gen(
      function* () {
        const sql = yield* SqlClient.SqlClient;
        const storageMaintenance = yield* StorageMaintenance;
        const [lock] = yield* sql<{
          readonly locking_mode: string;
        }>`PRAGMA locking_mode = EXCLUSIVE`;
        if (lock?.locking_mode !== "exclusive") {
          return yield* new CompactDbError({
            message: "SQLite could not enable exclusive locking.",
          });
        }
        yield* sql.unsafe(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
        yield* sql`BEGIN EXCLUSIVE`.pipe(
          Effect.mapError(
            () =>
              new CompactDbError({
                message:
                  "Could not lock the database for compaction. Quit Threadlines and close other database connections.",
                problem: { kind: "locked" },
              }),
          ),
        );
        yield* sql`COMMIT`;
        yield* sql`PRAGMA mmap_size = 0`;
        yield* sql`PRAGMA synchronous = FULL`;
        yield* sql`PRAGMA temp_store = FILE`;
        yield* sql`PRAGMA foreign_keys = ON`;
        yield* sql.unsafe(`PRAGMA cache_size = -${DEFAULT_SQLITE_CACHE_SIZE_KIB}`);
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* truncateWal;
        const before = yield* readDatabasePageStats;
        const [check] = yield* sql<{ readonly quick_check: string }>`PRAGMA quick_check(1)`;
        if (check?.quick_check !== "ok") {
          return yield* new CompactDbError({
            message: "SQLite failed its pre-compaction check. No rows were pruned.",
            problem: { kind: "damaged" },
          });
        }

        let report: StorageMaintenanceReport | null = null;
        if (!input.skipPrune) {
          yield* runMigrations();
          report = yield* storageMaintenance.run({
            historicalThreadLimit: Number.POSITIVE_INFINITY,
            compactionThreadLimit: Number.POSITIVE_INFINITY,
            skipIncrementalVacuum: true,
            maxDurationMillis: Number.POSITIVE_INFINITY,
          });
          yield* truncateWal;
        }
        // Migrations and pruning can change both database size and free space.
        const space = yield* vacuumSpace(input.dbPath, yield* readDatabasePageStats);
        yield* checkDiskSpace(input, space);
        yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
        yield* sql`VACUUM`;
        yield* truncateWal;
        const after = yield* readDatabasePageStats;
        const [integrity] = yield* sql<{
          readonly integrity_check: string;
        }>`PRAGMA integrity_check(1)`;
        if (integrity?.integrity_check !== "ok" || after.autoVacuumMode !== 2) {
          return yield* new CompactDbError({
            message: "SQLite failed integrity or auto-vacuum verification after compaction.",
          });
        }
        return {
          autoVacuumBefore: before.autoVacuumMode,
          autoVacuumAfter: after.autoVacuumMode,
          maintenanceReport: report,
        };
      },
    ).pipe(Effect.provide(sqliteLayer));

    const sizeAfterBytes = yield* readFootprint(input.dbPath);
    return {
      dbPath: input.dbPath,
      sizeBeforeBytes,
      sizeAfterBytes,
      reclaimedBytes: Math.max(0, sizeBeforeBytes - sizeAfterBytes),
      autoVacuumBefore,
      autoVacuumAfter,
      maintenanceReport,
    } satisfies CompactDatabaseResult;
  });

/**
 * Settles the picture move that was waiting for this, so the Storage page
 * stops asking. The database was locked, so a start that still says it is
 * compacting was cut short.
 */
const finishPictureMove = (stateDir: string, result: CompactDatabaseResult) =>
  Effect.gen(function* () {
    const state = yield* readPictureMoveState(stateDir);
    if (
      state === null ||
      !["waiting", "compacting", "interrupted", "failed"].includes(state.phase)
    ) {
      return;
    }
    const { reason: _reason, ...rest } = state;
    yield* writePictureMoveState(stateDir, {
      ...rest,
      phase: "done",
      updatedAt: DateTime.formatIso(yield* DateTime.now),
      databaseBytesBefore: state.databaseBytesBefore ?? result.sizeBeforeBytes,
      databaseBytesAfter: result.sizeAfterBytes,
    });
  }).pipe(
    Effect.catch(() =>
      Console.error(
        "The database was compacted, but Threadlines could not record it. The Storage page may still ask for it.",
      ),
    ),
  );

const skipPruneFlag = Flag.Boolean("skip-prune").pipe(
  Flag.withDescription("Skip running storage maintenance row pruning before VACUUM."),
  Flag.optional,
);

export const compactDbCommand = Command.make("compact-db", {
  baseDir: baseDirFlag,
  skipPrune: skipPruneFlag,
  check: Flag.Boolean("check").pipe(
    Flag.withDefault(false),
    Flag.withDescription(
      "Show reusable space and offline compaction instructions without changing the database.",
    ),
  ),
}).pipe(
  Command.withDescription(
    "Offline maintenance: prune superseded rows, enable incremental auto-vacuum, and VACUUM state.sqlite.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const cliLogLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig({ baseDir: flags.baseDir }, cliLogLevel);
      if (flags.check) {
        const stats = yield* inspectDatabase(config.dbPath);
        const mode = ["NONE", "FULL", "INCREMENTAL"][stats.autoVacuumMode];
        return yield* Console.log(
          [
            config.dbPath,
            `Database size: ${formatBytes(stats.databaseBytes)} (auto_vacuum=${mode})`,
            `Reusable inside SQLite: ${formatBytes(stats.reusableBytes)} (${stats.freePages} free pages)`,
            `Space requiring offline compaction: ${formatBytes(stats.strandedBytes)}`,
            `Free space required on the database drive: ${formatBytes(stats.requiredFreeBytes)}`,
            ...(stats.sharedVolume
              ? []
              : [
                  `Free space required in ${stats.tempDirectory}: ${formatBytes(stats.requiredTempBytes)}`,
                ]),
            ...(stats.autoVacuumMode === 0
              ? [
                  "Quit Threadlines and stop its server. Run `threadlines compact-db --skip-prune` with the same base directory to reclaim space and enable incremental vacuum.",
                  "Omit --skip-prune to also prune old rows. Wait for the command to finish before restarting Threadlines.",
                ]
              : ["SQLite already supports automatic space reclamation."]),
          ].join("\n"),
        );
      }
      const result = yield* compactDatabase({
        dbPath: config.dbPath,
        serverRuntimeStatePath: config.serverRuntimeStatePath,
        skipPrune: Option.getOrElse(flags.skipPrune, () => false),
      });
      yield* finishPictureMove(config.stateDir, result);
      yield* Console.log(
        [
          `Compacted ${result.dbPath}`,
          `  Size: ${formatBytes(result.sizeBeforeBytes)} -> ${formatBytes(result.sizeAfterBytes)} (reclaimed ${formatBytes(result.reclaimedBytes)})`,
          `  auto_vacuum: ${result.autoVacuumBefore} -> ${result.autoVacuumAfter}`,
          ...(result.maintenanceReport
            ? [
                `  Pruned: ${result.maintenanceReport.deletedProjectedMessages} messages, ${result.maintenanceReport.deletedProjectedActivities} activities, ${result.maintenanceReport.deletedProjectedThreadRows} thread rows, ${result.maintenanceReport.deletedProjectedMedia} media, ${result.maintenanceReport.deletedActivityEvents + result.maintenanceReport.deletedThreadEvents} events, ${result.maintenanceReport.deletedReceipts} receipts`,
                ...(result.maintenanceReport.compactedProjectedActivities > 0
                  ? [
                      `  Compacted: ${result.maintenanceReport.compactedProjectedActivities} activity payloads (reclaimed ${formatBytes(result.maintenanceReport.compactedActivityBytes)})`,
                    ]
                  : []),
              ]
            : []),
        ].join("\n"),
      );
    }),
  ),
);
