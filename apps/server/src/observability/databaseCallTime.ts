/**
 * How long this process has spent inside synchronous database calls, in
 * total. The SQLite driver (`persistence/NodeSqliteClient.ts`) holds the
 * event loop for the whole of each call, so the stall monitor reads this to
 * tell a freeze spent in the database from any other (`StallMonitor.ts`).
 */
import { performance } from "node:perf_hooks";
import type { DatabaseSync, StatementSync, SQLInputValue } from "node:sqlite";
import {
  type DatabaseOperation,
  recordSyncOperation,
} from "@threadlines/shared/syncOperationTracker";

let databaseCallMs = 0;

// Wrap once at module load. Fixed arguments avoid a closure or rest array per query.
export function timeDatabaseCall<A, R>(op: DatabaseOperation, call: (a: A) => R): (a: A) => R;
export function timeDatabaseCall<A, B, R>(
  op: DatabaseOperation,
  call: (a: A, b: B) => R,
): (a: A, b: B) => R;
export function timeDatabaseCall<A, B, C, R>(
  op: DatabaseOperation,
  call: (a: A, b: B, c: C) => R,
): (a: A, b: B, c: C) => R;
export function timeDatabaseCall<A, B, C, R>(op: DatabaseOperation, call: (a: A, b: B, c: C) => R) {
  return (a: A, b: B, c: C): R => {
    const startedAt = performance.now();
    try {
      return call(a, b, c);
    } finally {
      const endedAt = performance.now();
      databaseCallMs += endedAt - startedAt;
      recordSyncOperation(op, startedAt, endedAt);
    }
  };
}

export const openDatabase = timeDatabaseCall("sqlite.open", (open: () => DatabaseSync) => open());
export const closeDatabase = timeDatabaseCall("sqlite.close", (db: DatabaseSync) => db.close());
export const prepareStatement = timeDatabaseCall(
  "sqlite.prepare",
  (db: DatabaseSync, sql: string) => db.prepare(sql),
);
export const statementAll = timeDatabaseCall(
  "sqlite.all",
  (statement: StatementSync, params: ReadonlyArray<unknown>) =>
    statement.all(...(params as readonly SQLInputValue[])),
);
export const statementRun = timeDatabaseCall(
  "sqlite.run",
  (statement: StatementSync, params: ReadonlyArray<unknown>) =>
    statement.run(...(params as readonly SQLInputValue[])),
);

/** Milliseconds spent inside database calls since this process started. */
export function readDatabaseCallMs(): number {
  return databaseCallMs;
}
