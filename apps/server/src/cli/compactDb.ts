// @effect-diagnostics nodeBuiltinImport:off
/**
 * Offline database compaction (`threadlines compact-db`).
 *
 * Prunes dead rows via `StorageMaintenance`, switches existing `auto_vacuum = 0`
 * databases to `auto_vacuum = INCREMENTAL`, and runs `VACUUM` offline so freed
 * pages return to the filesystem without risking Electron's startup deadlines.
 */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import * as Console from "effect/Console";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { Command, Flag, GlobalFlag } from "effect/cli";

import { makeSqlitePersistenceLive } from "../persistence/Layers/Sqlite.ts";
import { StorageMaintenanceLive } from "../persistence/Layers/StorageMaintenance.ts";
import {
  StorageMaintenance,
  type StorageMaintenanceReport,
} from "../persistence/Services/StorageMaintenance.ts";
import { baseDirFlag, resolveCliAuthConfig } from "./config.ts";

/** Minimum extra free-space headroom above 1.25x DB size required before VACUUM. */
const VACUUM_HEADROOM_BYTES = 512 * 1024 * 1024;

export class CompactDbError extends Data.TaggedError("CompactDbError")<{
  readonly message: string;
}> {}

export interface CompactDatabaseInput {
  readonly dbPath: string;
  readonly serverRuntimeStatePath: string;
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

function formatMiB(bytes: number): string {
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
  } catch {
    return 0;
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

async function readAvailableDiskBytes(directory: string): Promise<number> {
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

    if (isPidAlive(pid)) {
      return yield* new CompactDbError({
        message: `A Threadlines server is currently running (pid ${pid}). Quit Threadlines before running compact-db.`,
      });
    }
  });

export const compactDatabase = (input: CompactDatabaseInput) =>
  Effect.gen(function* () {
    yield* assertServerNotRunning(input.serverRuntimeStatePath);

    const dbExists = yield* Effect.promise(() =>
      NodeFs.stat(input.dbPath).then(
        (stat) => stat.isFile(),
        () => false,
      ),
    );
    if (!dbExists) {
      return yield* new CompactDbError({
        message: `Database not found at ${input.dbPath}.`,
      });
    }

    const sizeBeforeBytes = yield* Effect.promise(() => readDatabaseFootprintBytes(input.dbPath));
    const requiredFreeBytes = Math.ceil(sizeBeforeBytes * 1.25) + VACUUM_HEADROOM_BYTES;
    const probeAvailableBytes = input.readAvailableBytes ?? readAvailableDiskBytes;
    const availableBytes =
      input.availableBytesOverride !== undefined
        ? input.availableBytesOverride
        : yield* Effect.tryPromise({
            try: () => probeAvailableBytes(NodePath.dirname(input.dbPath)),
            catch: () =>
              new CompactDbError({
                message: `Could not determine free disk space for ${NodePath.dirname(input.dbPath)}; refusing to VACUUM safely.`,
              }),
          });
    if (!Number.isFinite(availableBytes) || availableBytes < requiredFreeBytes) {
      return yield* new CompactDbError({
        message: `Not enough free disk space to VACUUM safely: need at least ${formatMiB(requiredFreeBytes)}, only ${formatMiB(availableBytes)} available.`,
      });
    }

    const sqliteLayer = StorageMaintenanceLive.pipe(
      Layer.provideMerge(
        makeSqlitePersistenceLive(input.dbPath, { backgroundWalCheckpoint: false }),
      ),
    );

    const { autoVacuumBefore, autoVacuumAfter, maintenanceReport } = yield* Effect.gen(
      function* () {
        const sql = yield* SqlClient.SqlClient;
        const storageMaintenance = yield* StorageMaintenance;

        const beforeModeRows = yield* sql<{ readonly mode: number }>`
        SELECT auto_vacuum AS "mode" FROM pragma_auto_vacuum
      `;
        const beforeMode = beforeModeRows[0]?.mode ?? 0;

        const report =
          input.skipPrune === true
            ? null
            : yield* storageMaintenance.run({
                historicalThreadLimit: Number.POSITIVE_INFINITY,
                compactionThreadLimit: Number.POSITIVE_INFINITY,
                skipIncrementalVacuum: true,
                maxDurationMillis: Number.POSITIVE_INFINITY,
              });

        // Convert mode-0 databases to incremental auto-vacuum (mode 2) and
        // rewrite the database cleanly so freed pages return to the OS.
        // Release memory-mapped views first so Windows NTFS handles VACUUM cleanly.
        yield* sql.unsafe("PRAGMA mmap_size = 0;").pipe(Effect.ignore);
        yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
        yield* sql`VACUUM;`;
        yield* sql`PRAGMA wal_checkpoint(TRUNCATE);`;

        const afterModeRows = yield* sql<{ readonly mode: number }>`
        SELECT auto_vacuum AS "mode" FROM pragma_auto_vacuum
      `;
        const afterMode = afterModeRows[0]?.mode ?? beforeMode;

        return {
          autoVacuumBefore: beforeMode,
          autoVacuumAfter: afterMode,
          maintenanceReport: report,
        };
      },
    ).pipe(Effect.provide(sqliteLayer));

    const sizeAfterBytes = yield* Effect.promise(() => readDatabaseFootprintBytes(input.dbPath));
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

const skipPruneFlag = Flag.Boolean("skip-prune").pipe(
  Flag.withDescription("Skip running storage maintenance row pruning before VACUUM."),
  Flag.optional,
);

export const compactDbCommand = Command.make("compact-db", {
  baseDir: baseDirFlag,
  skipPrune: skipPruneFlag,
}).pipe(
  Command.withDescription(
    "Offline maintenance: prune superseded rows, enable incremental auto-vacuum, and VACUUM state.sqlite.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const cliLogLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig({ baseDir: flags.baseDir }, cliLogLevel);
      const result = yield* compactDatabase({
        dbPath: config.dbPath,
        serverRuntimeStatePath: config.serverRuntimeStatePath,
        skipPrune: Option.getOrElse(flags.skipPrune, () => false),
      });
      yield* Console.log(
        [
          `Compacted ${result.dbPath}`,
          `  Size: ${formatMiB(result.sizeBeforeBytes)} -> ${formatMiB(result.sizeAfterBytes)} (reclaimed ${formatMiB(result.reclaimedBytes)})`,
          `  auto_vacuum: ${result.autoVacuumBefore} -> ${result.autoVacuumAfter}`,
          ...(result.maintenanceReport
            ? [
                `  Pruned: ${result.maintenanceReport.deletedProjectedMessages} messages, ${result.maintenanceReport.deletedProjectedActivities} activities, ${result.maintenanceReport.deletedProjectedThreadRows} thread rows, ${result.maintenanceReport.deletedProjectedMedia} media, ${result.maintenanceReport.deletedActivityEvents + result.maintenanceReport.deletedThreadEvents} events, ${result.maintenanceReport.deletedReceipts} receipts`,
                ...(result.maintenanceReport.compactedProjectedActivities > 0
                  ? [
                      `  Compacted: ${result.maintenanceReport.compactedProjectedActivities} activity payloads (reclaimed ${formatMiB(result.maintenanceReport.compactedActivityBytes)})`,
                    ]
                  : []),
              ]
            : []),
        ].join("\n"),
      );
    }),
  ),
);
