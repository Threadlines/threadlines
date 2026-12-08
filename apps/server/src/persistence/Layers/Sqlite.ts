import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { assertOwnMigrationHistory } from "../MigrationHistory.ts";
import { DEFAULT_SQLITE_CACHE_SIZE_KIB, runMigrations } from "../Migrations.ts";
import { readDatabaseFileAhead, type DatabaseReadAheadResult } from "../readDatabaseFileAhead.ts";
import { ServerConfig } from "../../config.ts";

type RuntimeSqliteLayerConfig = {
  readonly filename: string;
  readonly readonly?: boolean;
  readonly spanAttributes?: Record<string, unknown>;
};

const makeRuntimeSqliteLayer = Effect.fn("makeRuntimeSqliteLayer")(function* (
  config: RuntimeSqliteLayerConfig,
) {
  if (process.versions.bun !== undefined) {
    const clientModule = yield* Effect.promise(() => import("@effect/sql-sqlite-bun/SqliteClient"));
    return clientModule.layer({
      ...config,
      // Defer WAL until `setup` inspects `page_count` so brand-new databases
      // enable `auto_vacuum = INCREMENTAL` before page 1 is initialized.
      ...(config.readonly ? {} : { disableWAL: true }),
    });
  }
  const clientModule = yield* Effect.promise(() => import("../NodeSqliteClient.ts"));
  return clientModule.layer(config);
}, Layer.unwrap);

/** Pragmas, then migrations. `readAhead` warms the file for the heavy ones (`runMigrations`). */
const setup = (readAhead?: Effect.Effect<DatabaseReadAheadResult>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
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
      yield* runMigrations({ readAhead });
      yield* Effect.addFinalizer(() => Effect.ignore(sql`PRAGMA optimize;`));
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

  return Layer.provideMerge(
    setup(readDatabaseFileAhead(fs, dbPath)),
    makeRuntimeSqliteLayer({
      filename: dbPath,
      spanAttributes: {
        "db.name": path.basename(dbPath),
        "service.name": "threadlines-server",
      },
    }),
  );
}, Layer.unwrap);

export const SqlitePersistenceMemory = Layer.provideMerge(
  setup(),
  makeRuntimeSqliteLayer({ filename: ":memory:" }),
);

export const layerConfig = Layer.unwrap(
  Effect.map(Effect.service(ServerConfig), ({ dbPath }) => makeSqlitePersistenceLive(dbPath)),
);
