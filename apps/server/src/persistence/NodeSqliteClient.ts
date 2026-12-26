/**
 * Port of `@effect/sql-sqlite-node` that uses the native `node:sqlite`
 * bindings instead of `better-sqlite3`.
 *
 * @module SqliteClient
 */
import { DatabaseSync, type StatementSync } from "node:sqlite";

import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Client from "effect/sql/SqlClient";
import type { Connection } from "effect/sql/SqlConnection";
import { SqlError, classifySqliteError } from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";

import {
  openDatabase,
  closeDatabase,
  prepareStatement,
  statementAll,
  statementRun,
  timeDatabaseCall,
} from "../observability/databaseCallTime.ts";

const ATTR_DB_SYSTEM_NAME = "db.system.name";

export const TypeId: TypeId = "~local/sqlite-node/SqliteClient";

export type TypeId = "~local/sqlite-node/SqliteClient";

/**
 * SqliteClient - Effect service tag for the sqlite SQL client.
 */
export const SqliteClient = Context.Service<Client.SqlClient>(
  "threadlines/persistence/NodeSqliteClient",
);

export interface SqliteClientConfig {
  readonly filename: string;
  readonly readonly?: boolean | undefined;
  readonly allowExtension?: boolean | undefined;
  readonly prepareCacheSize?: number | undefined;
  readonly prepareCacheTTL?: Duration.Input | undefined;
  readonly onWrite?: (() => void) | undefined;
  readonly spanAttributes?: Record<string, unknown> | undefined;
  readonly transformResultNames?: ((str: string) => string) | undefined;
  readonly transformQueryNames?: ((str: string) => string) | undefined;
}

export interface SqliteMemoryClientConfig extends Omit<
  SqliteClientConfig,
  "filename" | "readonly"
> {
  readonly onOpen?: (database: DatabaseSync) => void;
}

/**
 * Verify that the current Node.js version includes the `node:sqlite` APIs
 * used by `NodeSqliteClient` — specifically `StatementSync.columns()` (added
 * in Node 22.16.0 / 23.11.0).
 *
 * @see https://github.com/nodejs/node/pull/57490
 */
const checkNodeSqliteCompat = () => {
  const parts = process.versions.node.split(".").map(Number);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const supported = (major === 22 && minor >= 16) || (major === 23 && minor >= 11) || major >= 24;

  if (!supported) {
    return Effect.die(
      `Node.js ${process.versions.node} is missing required node:sqlite APIs ` +
        `(StatementSync.columns). Upgrade to Node.js >=22.16, >=23.11, or >=24.`,
    );
  }
  return Effect.void;
};

const WRITE_STATEMENT_PATTERN =
  /^\s*(?:(?:WITH\b[\s\S]*?)?(?:INSERT|UPDATE|DELETE|REPLACE)|CREATE|DROP|ALTER|VACUUM|REINDEX)\b/i;

interface PreparedStatementEntry {
  readonly statement: StatementSync;
  readonly hasRows: boolean;
  readonly isWrite: boolean;
  readBigInts: boolean;
  readonly expiresAt: number;
}

const statementColumns = timeDatabaseCall("sqlite.columns", (statement: StatementSync) =>
  statement.columns(),
);
const setReadBigInts = timeDatabaseCall(
  "sqlite.setReadBigInts",
  (statement: StatementSync, enabled: boolean) => statement.setReadBigInts(enabled),
);
const setReturnArrays = timeDatabaseCall(
  "sqlite.setReturnArrays",
  (statement: StatementSync, enabled: boolean) => statement.setReturnArrays(enabled),
);
const inTransaction = timeDatabaseCall(
  "sqlite.isTransaction",
  (db: DatabaseSync) => db.isTransaction,
);

const makeWithDatabase = Effect.fn("makeWithDatabase")(function* (
  options: SqliteClientConfig,
  createDatabase: () => DatabaseSync,
  onOpen?: (database: DatabaseSync) => void,
): Effect.fn.Return<Client.SqlClient, never, Scope.Scope | Reactivity.Reactivity> {
  yield* checkNodeSqliteCompat();

  const compiler = Statement.makeCompilerSqlite(options.transformQueryNames);
  const transformRows = options.transformResultNames
    ? Statement.defaultTransforms(options.transformResultNames).array
    : undefined;

  const makeConnection = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const db = openDatabase(createDatabase);
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => closeDatabase(db)),
    );

    onOpen?.(db);

    const prepareCacheCapacity = options.prepareCacheSize ?? 1024;
    const prepareCacheTtlMs = Duration.toMillis(options.prepareCacheTTL ?? Duration.minutes(10));
    const prepareCacheEnabled = prepareCacheCapacity > 0 && prepareCacheTtlMs > 0;
    const prepareCache = new Map<string, PreparedStatementEntry>();
    let lastPreparedSql: string | undefined;
    let lastPreparedEntry: PreparedStatementEntry | undefined;
    const onWrite = options.onWrite;

    const notifyWrite = () => {
      if (onWrite === undefined) return;
      try {
        onWrite();
      } catch {
        // Never allow passive write notifications to disrupt SQL execution.
      }
    };

    const prepareEntrySync = (sql: string, expiresAt: number): PreparedStatementEntry => {
      const statement = prepareStatement(db, sql);
      return {
        statement,
        // incremental_vacuum yields a zero-column row per page. run() stops
        // after the first page, so drain the whole bounded batch with all().
        hasRows:
          statementColumns(statement).length > 0 || /^\s*PRAGMA\s+incremental_vacuum\b/i.test(sql),
        isWrite: onWrite !== undefined && WRITE_STATEMENT_PATTERN.test(sql),
        readBigInts: false,
        expiresAt,
      };
    };

    // Synchronous LRU Map backed by the single-connection semaphore avoids
    // Effect.Cache fiber/deferred allocations on every prepared query hit.
    const getPreparedEntrySync = (sql: string): PreparedStatementEntry => {
      if (!prepareCacheEnabled) {
        return prepareEntrySync(sql, 0);
      }
      const now = Date.now();
      if (
        sql === lastPreparedSql &&
        lastPreparedEntry !== undefined &&
        lastPreparedEntry.expiresAt > now
      ) {
        return lastPreparedEntry;
      }
      const cached = prepareCache.get(sql);
      if (cached !== undefined) {
        if (cached.expiresAt > now) {
          if (prepareCache.size >= prepareCacheCapacity / 2) {
            prepareCache.delete(sql);
            prepareCache.set(sql, cached);
          }
          lastPreparedSql = sql;
          lastPreparedEntry = cached;
          return cached;
        }
        prepareCache.delete(sql);
      }
      const entry = prepareEntrySync(sql, now + prepareCacheTtlMs);
      if (prepareCache.size >= prepareCacheCapacity) {
        const oldestKey = prepareCache.keys().next().value;
        if (oldestKey !== undefined) {
          prepareCache.delete(oldestKey);
        }
      }
      prepareCache.set(sql, entry);
      lastPreparedSql = sql;
      lastPreparedEntry = entry;
      return entry;
    };

    const executeEntry = (
      entry: PreparedStatementEntry,
      params: ReadonlyArray<unknown>,
      raw: boolean,
      wantBigInts: boolean,
    ): Effect.Effect<ReadonlyArray<any>, SqlError> => {
      if (entry.readBigInts !== wantBigInts) {
        setReadBigInts(entry.statement, wantBigInts);
        entry.readBigInts = wantBigInts;
      }
      try {
        if (entry.hasRows) {
          const rows = statementAll(entry.statement, params);
          if (entry.isWrite) notifyWrite();
          return Effect.succeed(rows);
        }
        const result = statementRun(entry.statement, params);
        if (entry.isWrite) notifyWrite();
        return Effect.succeed(raw ? (result as unknown as ReadonlyArray<any>) : []);
      } catch (cause) {
        return Effect.fail(
          new SqlError({
            reason: classifySqliteError(cause, {
              message: "Failed to execute statement",
              operation: "execute",
            }),
          }),
        );
      }
    };

    const executeValuesEntry = (
      entry: PreparedStatementEntry,
      params: ReadonlyArray<unknown>,
      wantBigInts: boolean,
    ): Effect.Effect<ReadonlyArray<ReadonlyArray<unknown>>, SqlError> => {
      if (entry.readBigInts !== wantBigInts) {
        setReadBigInts(entry.statement, wantBigInts);
        entry.readBigInts = wantBigInts;
      }
      try {
        if (entry.hasRows) {
          setReturnArrays(entry.statement, true);
          try {
            // Safe to cast to array after we've setReturnArrays(true)
            const rows = statementAll(entry.statement, params) as unknown as ReadonlyArray<
              ReadonlyArray<unknown>
            >;
            if (entry.isWrite) notifyWrite();
            return Effect.succeed(rows);
          } finally {
            setReturnArrays(entry.statement, false);
          }
        }
        statementRun(entry.statement, params);
        if (entry.isWrite) notifyWrite();
        return Effect.succeed([]);
      } catch (cause) {
        return Effect.fail(
          new SqlError({
            reason: classifySqliteError(cause, {
              message: "Failed to execute statement",
              operation: "execute",
            }),
          }),
        );
      }
    };

    const run = (sql: string, params: ReadonlyArray<unknown>, raw = false) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        let entry: PreparedStatementEntry;
        try {
          entry = getPreparedEntrySync(sql);
        } catch (cause) {
          return Effect.fail(
            new SqlError({
              reason: classifySqliteError(cause, {
                message: "Failed to prepare statement",
                operation: "prepare",
              }),
            }),
          );
        }
        return executeEntry(
          entry,
          params,
          raw,
          Boolean(Context.get(fiber.context, Client.SafeIntegers)),
        );
      });

    const runUnprepared = (sql: string, params: ReadonlyArray<unknown>) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        let entry: PreparedStatementEntry;
        try {
          entry = prepareEntrySync(sql, 0);
        } catch (cause) {
          return Effect.fail(
            new SqlError({
              reason: classifySqliteError(cause, {
                message: "Failed to prepare statement",
                operation: "prepare",
              }),
            }),
          );
        }
        return executeEntry(
          entry,
          params,
          false,
          Boolean(Context.get(fiber.context, Client.SafeIntegers)),
        );
      });

    const runValues = (sql: string, params: ReadonlyArray<unknown>, useCache: boolean) =>
      Effect.withFiber<ReadonlyArray<ReadonlyArray<unknown>>, SqlError>((fiber) => {
        let entry: PreparedStatementEntry;
        try {
          entry = useCache ? getPreparedEntrySync(sql) : prepareEntrySync(sql, 0);
        } catch (cause) {
          return Effect.fail(
            new SqlError({
              reason: classifySqliteError(cause, {
                message: "Failed to prepare statement",
                operation: "prepare",
              }),
            }),
          );
        }
        return executeValuesEntry(
          entry,
          params,
          Boolean(Context.get(fiber.context, Client.SafeIntegers)),
        );
      });

    interface SqliteConnection extends Connection {
      readonly isTransaction: () => boolean;
    }

    const connection = identity<SqliteConnection>({
      isTransaction: () => inTransaction(db),
      execute(sql, params, rowTransform) {
        return rowTransform ? Effect.map(run(sql, params), rowTransform) : run(sql, params);
      },
      executeRaw(sql, params) {
        return run(sql, params, true);
      },
      executeValues(sql, params) {
        return runValues(sql, params, true);
      },
      executeValuesUnprepared(sql, params) {
        return runValues(sql, params ?? [], false);
      },
      executeUnprepared(sql, params, rowTransform) {
        const effect = runUnprepared(sql, params ?? []);
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die("executeStream not implemented");
      },
    });
    return connection;
  });

  const semaphore = yield* Semaphore.make(1);
  const connection = yield* makeConnection;
  const { acquirer, borrower, isTransaction, onCommitFailure, transactionAcquirer } =
    Client.makeSqliteAcquirers({
      connection: Effect.succeed(connection),
      semaphore,
      isTransaction: (conn) => conn.isTransaction(),
    });

  return yield* Client.make({
    driver: "sqlite-node",
    acquirer,
    borrower,
    compiler,
    transactionAcquirer,
    onCommitFailure,
    isTransaction,
    prepareTransactionControls: true,
    releaseSavepoint: (name) => `RELEASE SAVEPOINT ${name}`,
    spanAttributes: [
      ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
      [ATTR_DB_SYSTEM_NAME, "sqlite"],
    ],
    transformRows,
  });
});

const make = (
  options: SqliteClientConfig,
): Effect.Effect<Client.SqlClient, never, Scope.Scope | Reactivity.Reactivity> =>
  makeWithDatabase(
    options,
    () =>
      new DatabaseSync(options.filename, {
        readOnly: options.readonly ?? false,
        allowExtension: options.allowExtension ?? false,
      }),
  );

const makeMemory = (
  config: SqliteMemoryClientConfig = {},
): Effect.Effect<Client.SqlClient, never, Scope.Scope | Reactivity.Reactivity> =>
  makeWithDatabase(
    {
      ...config,
      filename: ":memory:",
      readonly: false,
    },
    () => {
      const database = new DatabaseSync(":memory:", {
        allowExtension: config.allowExtension ?? false,
      });
      return database;
    },
    config.onOpen,
  );

export const layerConfig = (
  config: Config.Wrap<SqliteClientConfig>,
): Layer.Layer<Client.SqlClient, Config.ConfigError> =>
  Layer.effectContext(
    Config.unwrap(config)

      .pipe(
        Effect.flatMap(make),
        Effect.map((client) =>
          Context.make(SqliteClient, client).pipe(Context.add(Client.SqlClient, client)),
        ),
      ),
  ).pipe(Layer.provide(Reactivity.layer));

export const layer = (config: SqliteClientConfig): Layer.Layer<Client.SqlClient> =>
  Layer.effectContext(
    Effect.map(make(config), (client) =>
      Context.make(SqliteClient, client).pipe(Context.add(Client.SqlClient, client)),
    ),
  ).pipe(Layer.provide(Reactivity.layer));

export const layerMemory = (config: SqliteMemoryClientConfig = {}): Layer.Layer<Client.SqlClient> =>
  Layer.effectContext(
    Effect.map(makeMemory(config), (client) =>
      Context.make(SqliteClient, client).pipe(Context.add(Client.SqlClient, client)),
    ),
  ).pipe(Layer.provide(Reactivity.layer));
