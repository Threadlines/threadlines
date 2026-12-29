import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";

import {
  SqlitePersistenceMemory,
  DEFAULT_SQLITE_ANALYSIS_LIMIT,
  DEFAULT_SQLITE_MMAP_BYTES,
  resolveDefaultSqliteMmapBytes,
} from "./Layers/Sqlite.ts";
import {
  DEFAULT_SQLITE_CACHE_SIZE_KIB,
  WHOLE_TABLE_MIGRATION_IDS,
  migrationEntries,
  resolveMigrationCacheSizeKiB,
  resolveMigrationMmapBytes,
  runMigrations,
} from "./Migrations.ts";
import * as NodeSqliteClient from "./NodeSqliteClient.ts";

it.effect("gives each in-memory test its own writable, migrated database", () =>
  Effect.gen(function* () {
    const check = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [history] = yield* sql<{
        count: number;
      }>`SELECT count(*) AS count FROM effect_sql_migrations`;
      assert.equal(history?.count, migrationEntries.length);
      yield* sql`CREATE TABLE isolated (id INTEGER PRIMARY KEY)`;
      yield* sql`DELETE FROM effect_sql_migrations`;
    }).pipe(Effect.provide(SqlitePersistenceMemory));
    yield* check;
    yield* check;
    yield* check;
  }),
);

it.layer(NodeSqliteClient.layerMemory())("runMigrations", (it) => {
  it.effect(
    "reads the file ahead once, before the first pending migration that reads whole tables",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // What each read-ahead found: whether migration 068's index existed yet.
        const reads: Array<boolean> = [];
        const readAhead = sql<{ readonly found: number }>`
          SELECT count(*) AS found FROM sqlite_master
          WHERE name = 'idx_orch_events_thread_maintenance'
        `.pipe(
          Effect.map(([row]) => {
            reads.push((row?.found ?? 0) > 0);
          }),
          Effect.orDie,
        );

        yield* runMigrations({ toMigrationInclusive: 50 });
        // 051 through 067 read no whole table.
        yield* runMigrations({ toMigrationInclusive: 67, readAhead });
        assert.deepStrictEqual(reads, []);

        // The remaining heavy migrations share one read-ahead, starting with 068.
        yield* runMigrations({ readAhead });
        assert.deepStrictEqual(reads, [false]);

        // Nothing pending.
        yield* runMigrations({ readAhead });
        assert.deepStrictEqual(reads, [false]);
      }),
  );

  it.effect(
    "reads the file ahead before migration 126 when catching up from 125 and restores pragmas afterward",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 125 });

        let readAheadCalls = 0;
        yield* runMigrations({
          readAhead: Effect.sync(() => {
            readAheadCalls += 1;
            return {
              status: "skipped-large" as const,
              fileBytes: 10 * 1024 * 1024 * 1024,
              totalMemoryBytes: 16 * 1024 * 1024 * 1024,
            };
          }),
        });

        assert.equal(readAheadCalls, 1);

        const [cacheRow] = yield* sql<{ readonly cache_size: number }>`PRAGMA cache_size`;
        const [mmapRow] = yield* sql<{ readonly mmap_size: number }>`PRAGMA mmap_size`;
        assert.equal(cacheRow?.cache_size, -DEFAULT_SQLITE_CACHE_SIZE_KIB);
        assert.equal(mmapRow?.mmap_size ?? 0, 0);
      }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
  );

  it.effect("drops redundant indexes in migration 126 while keeping active ordering indexes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();

      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'index'
      `;
      const names = new Set(indexes.map((row) => row.name));

      for (const dropped of [
        "idx_orch_events_command_id",
        "idx_orch_events_correlation_id",
        "idx_projection_thread_activities_thread_created",
        "idx_projection_thread_activities_thread_sequence",
        "idx_projection_thread_activities_thread_sequence_created_id",
        "idx_projection_thread_messages_thread_created",
      ]) {
        assert.isFalse(names.has(dropped), `expected ${dropped} to be dropped`);
      }

      for (const kept of [
        "idx_projection_thread_messages_thread_created_id",
        "idx_projection_thread_messages_event_order",
        "idx_projection_thread_activities_event_order",
        "idx_projection_thread_activities_prompt_kinds",
        "idx_projection_thread_activities_plan_updates",
        "idx_projection_thread_activities_turn",
      ]) {
        assert.isTrue(names.has(kept), `expected ${kept} to remain`);
      }

      const plan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT created_at AS "createdAt"
        FROM projection_thread_messages
        WHERE thread_id = 'thread-1'
          AND role = 'user'
          AND from_agent IS NULL
          AND from_thread IS NULL
          AND from_outside IS NULL
          AND pull_request_watch IS NULL
        ORDER BY created_at DESC
        LIMIT 1
      `;
      assert.isTrue(
        plan.some((row) => row.detail.includes("idx_projection_thread_messages_thread_created_id")),
        `expected query plan to use idx_projection_thread_messages_thread_created_id, got: ${plan.map((r) => r.detail).join("; ")}`,
      );
    }),
  );
});

describe("migration runner concurrency and guards", () => {
  it("registers migration IDs in strictly increasing order", () => {
    // The runner skips a reused ID as if another process had applied it.
    let previousId = 0;
    for (const [id, name] of migrationEntries) {
      assert.isAbove(id, previousId, `Migration ${id}_${name} must follow ID ${previousId}`);
      previousId = id;
    }
  });

  it.live(
    "continues through the requested target when another connection already committed an earlier step",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tl-migrations-race-"));
        const dbPath = NodePath.join(tempDir, "state.sqlite");
        const latestId = migrationEntries[migrationEntries.length - 1]![0];
        try {
          // Bring the DB to 125 first.
          yield* runMigrations({ toMigrationInclusive: 125 }).pipe(
            Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
          );

          // Simulate runner A committing 126 while runner B starts from 125:
          // runner B must skip 126 and still apply 127 instead of returning early.
          const [appliedA, appliedB] = yield* Effect.all(
            [
              runMigrations({ toMigrationInclusive: 126 }).pipe(
                Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
              ),
              runMigrations().pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath }))),
            ],
            { concurrency: "unbounded" },
          );

          const recorded = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql<{ readonly migration_id: number }>`
              SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id ASC
            `;
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));

          assert.equal(recorded[recorded.length - 1]?.migration_id, latestId);
          assert.isTrue(
            appliedA.some(([id]) => id === 126) || appliedB.some(([id]) => id === 126),
            "expected one runner to apply 126",
          );
          assert.isTrue(
            appliedB.some(([id]) => id === latestId),
            `expected full runner to reach ${latestId}`,
          );
        } finally {
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.live(
    "retries writer lock contention when another process holds SQLite busy past busy_timeout",
    () =>
      Effect.gen(function* () {
        const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "tl-migrations-busy-"));
        const dbPath = NodePath.join(tempDir, "state.sqlite");
        const latestId = migrationEntries[migrationEntries.length - 1]![0];
        const blocker = new DatabaseSync(dbPath);
        try {
          yield* runMigrations({ toMigrationInclusive: 125 }).pipe(
            Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
          );

          // Hold a write transaction on a separate connection longer than
          // the runner's short busy_timeout, then release it.
          blocker.exec("BEGIN IMMEDIATE");

          const runnerFiber = yield* Effect.forkChild(
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`PRAGMA busy_timeout = 25;`;
              return yield* runMigrations();
            }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath }))),
          );

          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 120)));
          blocker.exec("COMMIT");

          const applied = yield* Fiber.join(runnerFiber);
          assert.isTrue(applied.some(([id]) => id === 126));
          assert.isTrue(applied.some(([id]) => id === latestId));
        } finally {
          blocker.close();
          NodeFS.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it("clamps temporary migration cache_size and mmap_size safely", () => {
    assert.equal(resolveMigrationCacheSizeKiB(4 * 1024 ** 3), 131_072);
    assert.equal(resolveMigrationCacheSizeKiB(512 * 1024 ** 2), DEFAULT_SQLITE_CACHE_SIZE_KIB);
    assert.equal(resolveMigrationMmapBytes(10 * 1024 ** 3, 16 * 1024 ** 3), 2 * 1024 * 1024 * 1024);
    assert.equal(resolveMigrationMmapBytes(3 * 1024 ** 3, 4 * 1024 ** 3), 1024 * 1024 * 1024);
  });

  it("resolves steady-state SQLite mmap_size safely across platforms and path types", () => {
    assert.equal(DEFAULT_SQLITE_ANALYSIS_LIMIT, 400);
    assert.equal(
      resolveDefaultSqliteMmapBytes({
        filename: "C:\\Users\\demo\\.threadlines\\state.sqlite",
        totalMemoryBytes: 16 * 1024 ** 3,
        arch: "x64",
        platform: "win32",
      }),
      DEFAULT_SQLITE_MMAP_BYTES,
    );
    // Low-RAM machine scales down proportionally.
    assert.equal(
      resolveDefaultSqliteMmapBytes({
        filename: "/tmp/state.sqlite",
        totalMemoryBytes: 2 * 1024 ** 3,
        arch: "arm64",
        platform: "darwin",
      }),
      128 * 1024 * 1024,
    );
    // Skip memory-mapping for :memory:, readonly, 32-bit, or Windows UNC network shares.
    assert.equal(
      resolveDefaultSqliteMmapBytes({
        filename: ":memory:",
        totalMemoryBytes: 16 * 1024 ** 3,
        arch: "x64",
      }),
      0,
    );
    assert.equal(
      resolveDefaultSqliteMmapBytes({
        filename: "/tmp/state.sqlite",
        readonly: true,
        totalMemoryBytes: 16 * 1024 ** 3,
        arch: "x64",
      }),
      0,
    );
    assert.equal(
      resolveDefaultSqliteMmapBytes({
        filename: "/tmp/state.sqlite",
        totalMemoryBytes: 16 * 1024 ** 3,
        arch: "ia32",
      }),
      0,
    );
    assert.equal(
      resolveDefaultSqliteMmapBytes({
        filename: "\\\\fileserver\\share\\state.sqlite",
        totalMemoryBytes: 16 * 1024 ** 3,
        arch: "x64",
        platform: "win32",
      }),
      0,
    );
  });

  it("lists every heavy large-table migration in WHOLE_TABLE_MIGRATION_IDS", () => {
    const migrationsDir = NodePath.resolve(
      NodePath.dirname(fileURLToPath(import.meta.url)),
      "Migrations",
    );
    // Migrations that intentionally touch large tables only via selective indexed lookups
    // (or create empty initial tables in 1..5, or only put a trigger on one, as 155 does).
    const indexedOrInitialAllowlist = new Set([1, 2, 3, 4, 5, 77, 140, 155]);
    const heavyStatementPattern =
      /\b(?:CREATE\s+(?:UNIQUE\s+)?INDEX|DROP\s+INDEX|UPDATE|DELETE\s+FROM|INSERT\s+INTO[^;`]*?SELECT)\b[^;`]*\b(?:(?:orchestration_events|projection_thread_activities|projection_thread_messages|orchestration_command_receipts|checkpoint_diff_blobs)\b|(?:idx_orch_|idx_projection_thread_activities_|idx_projection_thread_messages_)\w+)/i;

    // Self-check: ensure the detector catches migration 126's actual DROP INDEX SQL.
    const migration126Source = NodeFS.readFileSync(
      NodePath.join(migrationsDir, "126_DropRedundantIndexes.ts"),
      "utf8",
    )
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "");
    assert.isTrue(
      heavyStatementPattern.test(migration126Source),
      "guard pattern must match 126_DropRedundantIndexes.ts",
    );

    const missing: Array<string> = [];
    for (const [id, name] of migrationEntries) {
      if (indexedOrInitialAllowlist.has(id) || WHOLE_TABLE_MIGRATION_IDS.has(id)) continue;
      const prefix = `${String(id).padStart(3, "0")}_`;
      const fileName = NodeFS.readdirSync(migrationsDir).find(
        (entry) => entry.startsWith(prefix) && entry.endsWith(".ts") && !entry.endsWith(".test.ts"),
      );
      if (!fileName) continue;
      const source = NodeFS.readFileSync(NodePath.join(migrationsDir, fileName), "utf8");
      // Strip block comments and line comments so doc mentions do not false-positive.
      const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
      if (heavyStatementPattern.test(withoutComments)) {
        missing.push(`${id}_${name}`);
      }
    }

    assert.deepStrictEqual(
      missing,
      [],
      `Migrations touching large tables or indexes must be added to WHOLE_TABLE_MIGRATION_IDS (or explicitly allowlisted if purely indexed): ${missing.join(", ")}`,
    );
  });
});
