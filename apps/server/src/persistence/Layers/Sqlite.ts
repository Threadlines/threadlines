// @effect-diagnostics nodeBuiltinImport:off
import os from "node:os";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import { assertOwnMigrationHistory } from "../MigrationHistory.ts";
import { DEFAULT_SQLITE_CACHE_SIZE_KIB, runMigrations } from "../Migrations.ts";
import { readDatabaseFileAhead, type DatabaseReadAheadResult } from "../readDatabaseFileAhead.ts";
import { ServerConfig } from "../../config.ts";

/**
 * Cap per-table page scans during `PRAGMA optimize` (SQLite's recommended
 * bound) so shutdown and periodic stats updates finish in milliseconds instead
 * of walking multi-GB tables synchronously.
 */
export const DEFAULT_SQLITE_ANALYSIS_LIMIT = 400;

/**
 * Steady-state SQLite memory-mapped read window (256 MiB) for local file-backed
 * databases on 64-bit platforms. Avoids per-page `ReadFile` / NTFS filter-driver
 * syscalls on warm reads once the working set exceeds the 32 MiB SQLite cache.
 */
export const DEFAULT_SQLITE_MMAP_BYTES = 256 * 1024 * 1024;
const MIN_SQLITE_MMAP_BYTES = 16 * 1024 * 1024;
const SQLITE_PAGE_ALIGN_BYTES = 4096;

/** Idle window after writes stop before running a non-blocking passive WAL checkpoint. */
const IDLE_WAL_CHECKPOINT_QUIET_MS = 10_000;
/** Minimum interval between idle passive WAL checkpoints. */
const IDLE_WAL_CHECKPOINT_COOLDOWN_MS = 30_000;
/** Skip idle passive checkpoints while the WAL file is smaller than 1 MiB (~256 pages). */
const IDLE_WAL_CHECKPOINT_MIN_WAL_BYTES = 1024 * 1024;

export function resolveDefaultSqliteMmapBytes(input: {
  readonly filename: string;
  readonly readonly?: boolean | undefined;
  readonly totalMemoryBytes?: number | undefined;
  readonly arch?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): number {
  if (input.readonly || input.filename === ":memory:") {
    return 0;
  }
  const arch = input.arch ?? process.arch;
  if (arch !== "x64" && arch !== "arm64") {
    return 0;
  }
  const platform = input.platform ?? process.platform;
  // Avoid memory-mapping databases on Windows UNC/SMB shares where a transient
  // network disconnect raises STATUS_IN_PAGE_ERROR.
  if (
    platform === "win32" &&
    (input.filename.startsWith("\\\\") || input.filename.startsWith("//"))
  ) {
    return 0;
  }
  const totalMemoryBytes = input.totalMemoryBytes ?? os.totalmem();
  if (!Number.isFinite(totalMemoryBytes) || totalMemoryBytes <= 0) {
    return 0;
  }
  const bounded = Math.min(DEFAULT_SQLITE_MMAP_BYTES, Math.floor(totalMemoryBytes * 0.0625));
  const aligned = Math.floor(bounded / SQLITE_PAGE_ALIGN_BYTES) * SQLITE_PAGE_ALIGN_BYTES;
  return aligned >= MIN_SQLITE_MMAP_BYTES ? aligned : 0;
}

interface IdleWalCheckpointHandle {
  readonly notifyWrite: () => void;
  readonly start: (sql: SqlClient.SqlClient) => Effect.Effect<void, never, Scope.Scope>;
}

const makeIdleWalCheckpointer = (input: {
  readonly fs: FileSystem.FileSystem;
  readonly dbPath: string;
  readonly defaultMmapBytes: number;
  readonly quietMs?: number;
  readonly cooldownMs?: number;
  readonly minWalBytes?: number;
}) =>
  Effect.gen(function* () {
    const quietMs = input.quietMs ?? IDLE_WAL_CHECKPOINT_QUIET_MS;
    const cooldownMs = input.cooldownMs ?? IDLE_WAL_CHECKPOINT_COOLDOWN_MS;
    const minWalBytes = input.minWalBytes ?? IDLE_WAL_CHECKPOINT_MIN_WAL_BYTES;
    const walPath = `${input.dbPath}-wal`;
    const writeSignal = yield* Queue.sliding<number>(1);
    let active = false;
    let writeGeneration = 0;

    const notifyWrite = () => {
      if (!active) return;
      writeGeneration += 1;
      Queue.offerUnsafe(writeSignal, writeGeneration);
    };

    const start = (sql: SqlClient.SqlClient) =>
      Effect.gen(function* () {
        active = true;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            active = false;
          }),
        );
        let lastCheckpointAtMs = Number.NEGATIVE_INFINITY;
        const loop = Effect.gen(function* () {
          // Park with zero timers until an actual write occurs.
          yield* Queue.take(writeSignal);
          for (;;) {
            const observedGeneration = writeGeneration;
            const nowMs = yield* Clock.currentTimeMillis;
            const cooldownRemainingMs = Math.max(0, lastCheckpointAtMs + cooldownMs - nowMs);
            yield* Effect.sleep(Duration.millis(Math.max(quietMs, cooldownRemainingMs)));
            // Drain any buffered notifications and re-wait if newer writes landed.
            yield* Queue.clear(writeSignal);
            if (writeGeneration !== observedGeneration) {
              continue;
            }
            const walStat = yield* input.fs.stat(walPath).pipe(Effect.option);
            if (walStat._tag === "None" || Number(walStat.value.size) < minWalBytes) {
              break;
            }
            if (writeGeneration !== observedGeneration) {
              continue;
            }
            // Non-blocking PASSIVE checkpoint: drains WAL pages during idle gaps
            // without waiting on concurrent readers, preventing mid-burst
            // 2,000-page autocheckpoint FlushFileBuffers stalls.
            yield* sql.unsafe("PRAGMA wal_checkpoint(PASSIVE);").pipe(Effect.ignore);
            // Refresh Windows mmap view so pages folded into the main DB file
            // during growth are memory-mapped without waiting for a restart.
            if (input.defaultMmapBytes > 0) {
              yield* sql
                .unsafe(`PRAGMA mmap_size = ${input.defaultMmapBytes};`)
                .pipe(Effect.ignore);
            }
            lastCheckpointAtMs = yield* Clock.currentTimeMillis;
            break;
          }
        });
        yield* Effect.forkScoped(Effect.forever(loop));
      });

    return { notifyWrite, start } satisfies IdleWalCheckpointHandle;
  });

type RuntimeSqliteLayerConfig = {
  readonly filename: string;
  readonly readonly?: boolean;
  readonly onWrite?: () => void;
  readonly spanAttributes?: Record<string, unknown>;
};

const makeRuntimeSqliteLayer = Effect.fn("makeRuntimeSqliteLayer")(function* (
  config: RuntimeSqliteLayerConfig,
) {
  if (process.versions.bun !== undefined) {
    const clientModule = yield* Effect.promise(() => import("@effect/sql-sqlite-bun/SqliteClient"));
    return clientModule.layer({
      filename: config.filename,
      ...(config.readonly !== undefined ? { readonly: config.readonly } : {}),
      ...(config.spanAttributes !== undefined ? { spanAttributes: config.spanAttributes } : {}),
      // Defer WAL until `setup` inspects `page_count` so brand-new databases
      // enable `auto_vacuum = INCREMENTAL` before page 1 is initialized.
      ...(config.readonly ? {} : { disableWAL: true }),
    });
  }
  const clientModule = yield* Effect.promise(() => import("../NodeSqliteClient.ts"));
  return clientModule.layer(config);
}, Layer.unwrap);

/** Pragmas, then migrations. `readAhead` warms the file for the heavy ones (`runMigrations`). */
const setup = (options: {
  readonly filename: string;
  readonly readAhead?: Effect.Effect<DatabaseReadAheadResult>;
  readonly idleCheckpointer?: IdleWalCheckpointHandle;
}) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const defaultMmapBytes = resolveDefaultSqliteMmapBytes({ filename: options.filename });
      // Enable incremental auto-vacuum on brand-new databases before WAL or
      // migrations initialize page 1. Existing mode-0 databases stay untouched
      // here so desktop startup never blocks on a synchronous full VACUUM; use
      // the offline `compact-db` CLI command to convert an existing database.
      const existingPages = yield* sql<{ readonly count: number }>`
        SELECT page_count AS "count" FROM pragma_page_count
      `.pipe(
        Effect.map((rows) => rows[0]?.count ?? 1),
        Effect.orElseSucceed(() => 1),
      );
      if (existingPages === 0) {
        yield* sql`PRAGMA auto_vacuum = INCREMENTAL;`;
      }
      yield* sql`PRAGMA busy_timeout = 5000;`;
      yield* sql`PRAGMA journal_mode = WAL;`;
      // NORMAL is the recommended pairing with WAL: commits skip the per-commit
      // fsync (expensive on Windows/laptop disks) while remaining crash-safe;
      // only an OS/power failure can lose the most recent commits, never
      // corrupt the database.
      yield* sql`PRAGMA synchronous = NORMAL;`;
      yield* sql`PRAGMA foreign_keys = ON;`;
      // Keep temp B-trees (ORDER BY, GROUP BY, FTS5, migration index builds) in
      // RAM instead of spilling temporary files into %TEMP% under NTFS/Defender.
      yield* sql`PRAGMA temp_store = MEMORY;`;
      // 32 MiB of page cache instead of SQLite's 2 MiB default. A big install's
      // database runs to gigabytes, and the default let one chat open evict the
      // pages the next one needed: repeated thread loads on payload-heavy chats
      // took about twice as long.
      yield* sql.unsafe(`PRAGMA cache_size = -${DEFAULT_SQLITE_CACHE_SIZE_KIB};`);
      // Bound ANALYZE / PRAGMA optimize page scans so shutdown never stalls for
      // seconds re-analyzing multi-GB tables.
      yield* sql.unsafe(`PRAGMA analysis_limit = ${DEFAULT_SQLITE_ANALYSIS_LIMIT};`);
      // The WAL file never shrinks on its own: a reader that holds a snapshot
      // while many commits land (a long read, a storage prune) grows it to
      // hundreds of megabytes and it stays that size. With a limit, SQLite
      // trims it back once a checkpoint lets the WAL start over.
      yield* sql`PRAGMA journal_size_limit = 33554432;`;
      // Double SQLite's default 1,000-page (~4 MiB) autocheckpoint threshold to
      // ~8 MiB so streaming bursts hit fewer synchronous NTFS FlushFileBuffers
      // checkpoints on the Node event loop while staying well under the 32 MiB
      // journal_size_limit.
      yield* sql`PRAGMA wal_autocheckpoint = 2000;`;
      yield* runMigrations({ readAhead: options.readAhead });
      // Set steady-state mmap_size AFTER migrations so Windows `winMapfile`
      // maps the post-migration file size instead of a 0-byte initial file.
      if (defaultMmapBytes > 0) {
        yield* sql.unsafe(`PRAGMA mmap_size = ${defaultMmapBytes};`);
      }
      if (options.idleCheckpointer) {
        yield* options.idleCheckpointer.start(sql);
      }
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          yield* sql
            .unsafe(`PRAGMA analysis_limit = ${DEFAULT_SQLITE_ANALYSIS_LIMIT};`)
            .pipe(Effect.ignore);
          yield* Effect.ignore(sql`PRAGMA optimize;`);
          // Explicitly unmap memory-mapped views before `db.close()` so Windows
          // releases the file mapping immediately on shutdown or recovery.
          if (defaultMmapBytes > 0) {
            yield* sql.unsafe("PRAGMA mmap_size = 0;").pipe(Effect.ignore);
          }
        }),
      );
    }),
  );

export const makeSqlitePersistenceLive = Effect.fn("makeSqlitePersistenceLive")(function* (
  dbPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });

  // Another app's database is refused before it is opened for writing.
  if (yield* fs.exists(dbPath)) {
    yield* assertOwnMigrationHistory(dbPath).pipe(
      Effect.provide(makeRuntimeSqliteLayer({ filename: dbPath, readonly: true })),
    );
  }

  const defaultMmapBytes = resolveDefaultSqliteMmapBytes({ filename: dbPath });
  const idleCheckpointer = yield* makeIdleWalCheckpointer({
    fs,
    dbPath,
    defaultMmapBytes,
  });

  return Layer.provideMerge(
    setup({
      filename: dbPath,
      readAhead: readDatabaseFileAhead(fs, dbPath),
      idleCheckpointer,
    }),
    makeRuntimeSqliteLayer({
      filename: dbPath,
      onWrite: idleCheckpointer.notifyWrite,
      spanAttributes: {
        "db.name": path.basename(dbPath),
        "service.name": "threadlines-server",
      },
    }),
  );
}, Layer.unwrap);

export const SqlitePersistenceMemory = Layer.provideMerge(
  setup({ filename: ":memory:" }),
  makeRuntimeSqliteLayer({ filename: ":memory:" }),
);

export const layerConfig = Layer.unwrap(
  Effect.map(Effect.service(ServerConfig), ({ dbPath }) => makeSqlitePersistenceLive(dbPath)),
);
