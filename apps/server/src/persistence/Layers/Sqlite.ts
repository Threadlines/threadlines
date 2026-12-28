// @effect-diagnostics nodeBuiltinImport:off
import os from "node:os";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as SqlClient from "effect/sql/SqlClient";

import { assertOwnMigrationHistory } from "../MigrationHistory.ts";
import { DEFAULT_SQLITE_CACHE_SIZE_KIB, runMigrations } from "../Migrations.ts";
import { readDatabaseFileAhead, type DatabaseReadAheadResult } from "../readDatabaseFileAhead.ts";
import { SqliteReadWorker, makeReadWorker } from "../readWorker.ts";
import {
  DEFAULT_JOURNAL_SIZE_LIMIT_BYTES,
  DEFAULT_WAL_AUTOCHECKPOINT_PAGES,
  SqliteWalCheckpointer,
  makeWalCheckpointer,
  type SqliteWalCheckpointerShape,
  type WalCheckpointerHandle,
} from "../walCheckpointer.ts";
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

type RuntimeSqliteLayerConfig = {
  readonly filename: string;
  readonly readonly?: boolean;
  readonly onWrite?: () => void;
  readonly spanAttributes?: Record<string, unknown>;
};

export const makeRuntimeSqliteLayer = Effect.fn("makeRuntimeSqliteLayer")(function* (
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

const makeDirectWalCheckpointer = (
  sql: SqlClient.SqlClient,
  defaultMmapBytes: number,
): SqliteWalCheckpointerShape => {
  const checkpointNow = sql
    .unsafe<{
      readonly busy?: number;
      readonly log?: number;
      readonly checkpointed?: number;
    }>("PRAGMA wal_checkpoint(PASSIVE);")
    .pipe(
      Effect.map((rows) => {
        const row = rows[0];
        return {
          busy: typeof row?.busy === "number" ? row.busy : 0,
          log: typeof row?.log === "number" ? row.log : -1,
          checkpointed: typeof row?.checkpointed === "number" ? row.checkpointed : -1,
        };
      }),
      Effect.orElseSucceed(() => null),
    );

  return {
    checkpointNow,
    withMmapSuspended: (body, options) =>
      Effect.gen(function* () {
        if (defaultMmapBytes > 0) {
          yield* sql.unsafe("PRAGMA mmap_size = 0;").pipe(Effect.ignore);
        }
        const value = yield* body;
        const start = yield* Clock.currentTimeMillis;
        const result = yield* checkpointNow;
        options?.onCheckpoint?.(result, Math.max(0, (yield* Clock.currentTimeMillis) - start));
        return value;
      }).pipe(
        Effect.ensuring(
          defaultMmapBytes > 0
            ? sql.unsafe(`PRAGMA mmap_size = ${defaultMmapBytes};`).pipe(Effect.ignore)
            : Effect.void,
        ),
      ),
    isWorkerActive: Effect.succeed(false),
  };
};

/** Pragmas, then migrations. `readAhead` warms the file for the heavy ones (`runMigrations`). */
const setup = (options: {
  readonly filename: string;
  readonly readAhead?: Effect.Effect<DatabaseReadAheadResult>;
  readonly walCheckpointer?: WalCheckpointerHandle;
}) =>
  Layer.effect(
    SqliteWalCheckpointer,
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
      yield* sql.unsafe(`PRAGMA journal_size_limit = ${DEFAULT_JOURNAL_SIZE_LIMIT_BYTES};`);
      // Keep a 2,000-page (~8 MiB) synchronous fallback until the off-thread
      // WAL checkpoint worker confirms it is ready (or if the worker is
      // disabled/unavailable).
      yield* sql.unsafe(`PRAGMA wal_autocheckpoint = ${DEFAULT_WAL_AUTOCHECKPOINT_PAGES};`);
      yield* runMigrations({ readAhead: options.readAhead });
      // Set steady-state mmap_size AFTER migrations so Windows `winMapfile`
      // maps the post-migration file size instead of a 0-byte initial file.
      if (defaultMmapBytes > 0) {
        yield* sql.unsafe(`PRAGMA mmap_size = ${defaultMmapBytes};`);
      }
      // Register shutdown optimize/unmap BEFORE starting the WAL checkpointer
      // so LIFO finalization closes and joins the worker thread first, then
      // optimizes and unmaps main, then closes the main connection last.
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
      if (options.walCheckpointer) {
        return yield* options.walCheckpointer.start(sql);
      }
      return makeDirectWalCheckpointer(sql, defaultMmapBytes);
    }),
  );

/**
 * The read worker for a file database. Built on top of `setup`, so it reads
 * the migrated file and is closed before the main connection.
 */
const readWorker = (options: {
  readonly dbPath: string;
  readonly spanAttributes: Record<string, unknown>;
}) =>
  Layer.effect(
    SqliteReadWorker,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const version = yield* sql<{ readonly version: string }>`
        SELECT sqlite_version() AS "version"
      `.pipe(
        Effect.map((rows) => rows[0]?.version ?? ""),
        Effect.orElseSucceed(() => ""),
      );
      return yield* makeReadWorker({
        dbPath: options.dbPath,
        sqliteVersion: version,
        cacheSizeKib: DEFAULT_SQLITE_CACHE_SIZE_KIB,
        spanAttributes: options.spanAttributes,
      });
    }),
  ).pipe(Layer.provide(Reactivity.layer));

export interface SqlitePersistenceLiveOptions {
  readonly backgroundWalCheckpoint?: boolean;
}

export const makeSqlitePersistenceLive = Effect.fn("makeSqlitePersistenceLive")(function* (
  dbPath: string,
  options?: SqlitePersistenceLiveOptions,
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
  const walCheckpointer =
    options?.backgroundWalCheckpoint === false
      ? undefined
      : yield* makeWalCheckpointer({
          fs,
          dbPath,
          defaultMmapBytes,
        });

  const spanAttributes = {
    "db.name": path.basename(dbPath),
    "service.name": "threadlines-server",
  };
  return Layer.provideMerge(
    readWorker({ dbPath, spanAttributes }),
    Layer.provideMerge(
      setup({
        filename: dbPath,
        readAhead: readDatabaseFileAhead(fs, dbPath),
        ...(walCheckpointer ? { walCheckpointer } : {}),
      }),
      makeRuntimeSqliteLayer({
        filename: dbPath,
        ...(walCheckpointer ? { onWrite: walCheckpointer.notifyWrite } : {}),
        spanAttributes,
      }),
    ),
  );
}, Layer.unwrap);

// Tests build this layer many times per file. Save only the empty, migrated
// database, before the first consumer can write to it. Each build still owns
// its connection, applies its pragmas and checks for pending migrations.
let migratedMemory: Uint8Array | undefined;

export const SqlitePersistenceMemory = Layer.unwrap(
  Effect.gen(function* () {
    const initialize = setup({ filename: ":memory:" });
    if (process.versions.bun !== undefined) {
      return Layer.provideMerge(initialize, makeRuntimeSqliteLayer({ filename: ":memory:" }));
    }

    const client = yield* Effect.promise(() => import("../NodeSqliteClient.ts"));
    let snapshot: (() => Uint8Array) | undefined;
    const memory = client.layerMemory({
      onOpen(db) {
        // Older supported Node releases lack both methods.
        if (typeof db.deserialize !== "function" || typeof db.serialize !== "function") return;
        if (migratedMemory) {
          db.deserialize(migratedMemory);
        } else {
          snapshot = () => db.serialize();
        }
      },
    });
    return Layer.provideMerge(initialize, memory).pipe(
      Layer.tap(() =>
        Effect.sync(() => {
          if (snapshot) migratedMemory ??= snapshot();
        }),
      ),
    );
  }),
);

export const layerConfig = Layer.unwrap(
  Effect.map(Effect.service(ServerConfig), ({ dbPath }) => makeSqlitePersistenceLive(dbPath)),
);
