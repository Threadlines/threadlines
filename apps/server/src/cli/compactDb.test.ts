// @effect-diagnostics nodeBuiltinImport:off
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@threadlines/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import { Command } from "effect/cli";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import { makeSqlitePersistenceLive } from "../persistence/Layers/Sqlite.ts";
import { StorageMaintenanceLive } from "../persistence/Layers/StorageMaintenance.ts";
import { StorageMaintenance } from "../persistence/Services/StorageMaintenance.ts";
import { readPictureMoveState, writePictureMoveState } from "../pictures/pictureMoveState.ts";
import { compactDatabase, compactDbCommand, inspectDatabase } from "./compactDb.ts";

const NOW_ISO = "2026-07-03T00:00:00.000Z";

const legacyFixture = Effect.gen(function* () {
  const dir = yield* Effect.promise(() =>
    NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-freelist-")),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => NodeFs.rm(dir, { recursive: true, force: true })),
  );
  const dbPath = NodePath.join(dir, "state.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      PRAGMA auto_vacuum = NONE;
      PRAGMA journal_mode = WAL;
      CREATE TABLE records (id INTEGER PRIMARY KEY, value BLOB CHECK(length(value) > 0));
      INSERT INTO records VALUES (1, randomblob(128)), (3, randomblob(128));
      INSERT INTO records VALUES (2, zeroblob(4194304));
      DELETE FROM records WHERE id = 2;
    `);
    const rows = db.prepare("SELECT * FROM records ORDER BY id").all();
    const freePages = Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count);
    const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size);
    assert.isAbove(freePages, 0);
    return {
      dbPath,
      serverRuntimeStatePath: NodePath.join(dir, "server-runtime.json"),
      rows,
      freePages,
      pageSize,
    };
  } finally {
    db.close();
  }
});

it.layer(NodeServices.layer)("compact-db", (it) => {
  it.effect("reports stranded bytes without migrating or modifying the database", () =>
    Effect.gen(function* () {
      const fixture = yield* legacyFixture;
      const original = yield* Effect.promise(() => NodeFs.readFile(fixture.dbPath));
      const stats = yield* inspectDatabase(fixture.dbPath);
      assert.equal(stats.autoVacuumMode, 0);
      assert.equal(stats.freePages, fixture.freePages);
      assert.equal(stats.strandedBytes, fixture.freePages * fixture.pageSize);
      assert.equal(stats.requiredFreeBytes, original.length + 512 * 1024 * 1024);
      assert.equal(
        stats.requiredTempBytes,
        original.length - stats.strandedBytes + 512 * 1024 * 1024,
      );
      const error = yield* Effect.flip(
        compactDatabase({ ...fixture, availableBytesOverride: stats.requiredFreeBytes - 1 }),
      );
      assert.match(String(error), /Not enough free disk space/);
      assert.isTrue(original.equals(yield* Effect.promise(() => NodeFs.readFile(fixture.dbPath))));
    }),
  );

  it.effect("accepts the database size plus margin when most pages are free", () =>
    Effect.gen(function* () {
      const fixture = yield* legacyFixture;
      const stats = yield* inspectDatabase(fixture.dbPath);
      const result = yield* compactDatabase({
        ...fixture,
        skipPrune: true,
        availableBytesOverride: stats.databaseBytes + 512 * 1024 * 1024,
      });
      assert.equal(result.autoVacuumAfter, 2);
      const packed = yield* inspectDatabase(fixture.dbPath);
      assert.equal(packed.freePages, 0);
      assert.equal(
        packed.requiredFreeBytes,
        (packed.sharedVolume ? 2 : 1) * packed.databaseBytes + 512 * 1024 * 1024,
      );
    }),
  );

  it.effect("refuses before pruning when only the temporary directory lacks space", () =>
    Effect.gen(function* () {
      const fixture = yield* legacyFixture;
      const stats = yield* inspectDatabase(fixture.dbPath);
      const original = yield* Effect.promise(() => NodeFs.readFile(fixture.dbPath));
      const error = yield* Effect.flip(
        compactDatabase({
          ...fixture,
          readAvailableBytes: async (directory) =>
            directory === stats.tempDirectory ? stats.requiredTempBytes - 1 : 2 ** 40,
        }),
      );
      assert.match(String(error), /Not enough free disk space/);
      assert.include(String(error), stats.tempDirectory);
      assert.isTrue(original.equals(yield* Effect.promise(() => NodeFs.readFile(fixture.dbPath))));
    }),
  );

  it.effect("checks and compacts a stopped server with committed rows still in the WAL", () =>
    Effect.gen(function* () {
      const fixture = yield* legacyFixture;
      const baseDir = NodePath.dirname(fixture.dbPath);
      const dbPath = NodePath.join(baseDir, "userdata", "state.sqlite");
      yield* Effect.promise(() => NodeFs.mkdir(NodePath.dirname(dbPath)));
      const source = new DatabaseSync(fixture.dbPath);
      try {
        source.exec("PRAGMA wal_autocheckpoint = 0; INSERT INTO records VALUES (4, 'only in WAL')");
        // Copy a stationary snapshot before close checkpoints the new row.
        yield* Effect.promise(() => NodeFs.copyFile(fixture.dbPath, dbPath));
        yield* Effect.promise(() => NodeFs.copyFile(fixture.dbPath + "-wal", dbPath + "-wal"));
      } finally {
        source.close();
      }
      // Killed in a container, the server left its number behind. This process, in
      // the next container, got the same one.
      yield* Effect.promise(() =>
        NodeFs.writeFile(
          NodePath.join(baseDir, "userdata", "server-runtime.json"),
          JSON.stringify({ version: 1, pid: process.pid, port: 3773, startedAt: NOW_ISO }),
        ),
      );
      const run = Command.runWith(compactDbCommand, { version: "0.0.0" });
      // The Storage page asks for this until the state says it is done.
      const stateDir = NodePath.dirname(dbPath);
      yield* writePictureMoveState(stateDir, {
        version: 1,
        phase: "failed",
        reason: "The disk needs 2.0 GB more free space.",
        startedAt: NOW_ISO,
        updatedAt: NOW_ISO,
        movedPictures: 1,
        movedBytes: 1,
      });
      yield* run(["--base-dir", baseDir, "--check"]);
      assert.equal((yield* inspectDatabase(dbPath)).autoVacuumMode, 0);
      assert.equal((yield* readPictureMoveState(stateDir))?.phase, "failed");
      yield* run(["--base-dir", baseDir, "--skip-prune"]);
      const settled = yield* readPictureMoveState(stateDir);
      assert.equal(settled?.phase, "done");
      assert.isUndefined(settled?.reason);
      assert.isBelow(settled?.databaseBytesAfter ?? Infinity, settled?.databaseBytesBefore ?? 0);
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(
          db.prepare("SELECT value FROM records WHERE id = 4").get()?.value,
          "only in WAL",
        );
        assert.equal(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum, 2);
        assert.equal(
          db
            .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'effect_sql_migrations'")
            .get()?.n,
          0,
        );
      } finally {
        db.close();
      }
    }).pipe(
      Effect.provide(
        Layer.merge(NetService.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
      ),
    ),
  );

  it.effect("refuses a busy WAL database even when no server PID was recorded", () =>
    Effect.gen(function* () {
      const fixture = yield* legacyFixture;
      const reader = new DatabaseSync(fixture.dbPath);
      try {
        reader.exec("BEGIN; SELECT * FROM records;");
        const error = yield* Effect.flip(compactDatabase(fixture));
        assert.match(String(error), /Could not lock/);
        assert.deepEqual(reader.prepare("SELECT * FROM records ORDER BY id").all(), fixture.rows);
      } finally {
        reader.close();
      }
      assert.equal((yield* inspectDatabase(fixture.dbPath)).autoVacuumMode, 0);
    }),
  );

  it.effect("waits for a server that is still closing", () =>
    Effect.gen(function* () {
      const fixture = yield* legacyFixture;
      // Its own process: waiting for the lock blocks this one.
      const closing = spawn(
        process.execPath,
        [
          "-e",
          `const { DatabaseSync } = require("node:sqlite");
           const db = new DatabaseSync(process.argv[1]);
           db.exec("BEGIN; SELECT * FROM records;");
           process.stdout.write("open");
           setTimeout(() => db.close(), 1000);`,
          fixture.dbPath,
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      yield* Effect.promise(() => once(closing.stdout, "data"));
      const result = yield* compactDatabase({ ...fixture, skipPrune: true });
      assert.equal(result.autoVacuumAfter, 2);
    }),
  );

  it.effect("rechecks free space under the exclusive lock before VACUUM", () =>
    Effect.gen(function* () {
      const fixture = yield* legacyFixture;
      const stats = yield* inspectDatabase(fixture.dbPath);
      let probes = 0;
      const error = yield* Effect.flip(
        compactDatabase({
          ...fixture,
          skipPrune: true,
          readAvailableBytes: async (directory) => {
            if (directory !== stats.dbDirectory || ++probes === 1) return 2 ** 40;
            const reader = new DatabaseSync(fixture.dbPath);
            try {
              assert.throws(() => reader.prepare("SELECT * FROM records").all(), /locked/);
            } finally {
              reader.close();
            }
            return 0;
          },
        }),
      );
      assert.match(String(error), /Not enough free disk space/);
      assert.equal(probes, 2);
      assert.equal((yield* inspectDatabase(fixture.dbPath)).autoVacuumMode, 0);
    }),
  );

  it.effect("refuses to rebuild a database that fails quick_check", () =>
    Effect.gen(function* () {
      const fixture = yield* legacyFixture;
      const db = new DatabaseSync(fixture.dbPath);
      try {
        db.exec(
          "PRAGMA ignore_check_constraints = ON; INSERT INTO records VALUES (4, zeroblob(0))",
        );
      } finally {
        db.close();
      }
      const error = yield* Effect.flip(compactDatabase(fixture));
      assert.match(String(error), /pre-compaction check/);
      assert.equal((yield* inspectDatabase(fixture.dbPath)).autoVacuumMode, 0);
    }),
  );

  it.effect("preserves surviving rows and enables subsequent live reclamation", () =>
    Effect.gen(function* () {
      const fixture = yield* legacyFixture;
      const { dbPath } = fixture;
      const runMaintenance = Effect.gen(function* () {
        const maintenance = yield* StorageMaintenance;
        return yield* maintenance.runOnce;
      }).pipe(
        Effect.provide(
          StorageMaintenanceLive.pipe(
            Layer.provideMerge(
              makeSqlitePersistenceLive(dbPath, { backgroundWalCheckpoint: false }),
            ),
          ),
        ),
      );
      const legacy = yield* runMaintenance;
      assert.equal(legacy.autoVacuumMode, 0);
      assert.equal(legacy.reclaimedPages, 0);
      assert.equal(legacy.strandedBytes, legacy.reusableBytes);
      assert.isAbove(legacy.strandedBytes, 1024 * 1024);

      const before = (yield* Effect.promise(() => NodeFs.stat(dbPath))).size;
      const result = yield* compactDatabase({ ...fixture, skipPrune: true });
      const after = (yield* Effect.promise(() => NodeFs.stat(dbPath))).size;
      assert.isAbove(before - after, 1024 * 1024);
      assert.equal(result.autoVacuumBefore, 0);
      assert.equal(result.autoVacuumAfter, 2);
      assert.equal(result.maintenanceReport, null);
      assert.equal((yield* inspectDatabase(dbPath)).databaseBytes, after);
      const db = new DatabaseSync(dbPath);
      try {
        assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
        assert.equal(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum, 2);
        assert.deepEqual(db.prepare("SELECT * FROM records ORDER BY id").all(), fixture.rows);
        db.exec(
          "INSERT INTO records VALUES (4, zeroblob(4194304)); DELETE FROM records WHERE id = 4;",
        );
      } finally {
        db.close();
      }
      const pending = yield* inspectDatabase(dbPath);
      assert.equal(pending.strandedBytes, 0);
      assert.isAbove(pending.freePages, 256);
      let checkpoints = 0;
      const maintenance = yield* runMaintenance.pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          if (statement.compile()[0].includes("wal_checkpoint(PASSIVE)")) checkpoints++;
          return Effect.succeed(statement);
        }),
      );
      assert.equal(checkpoints, 1);
      assert.equal(maintenance.autoVacuumMode, 2);
      assert.equal(maintenance.reclaimedPages, pending.freePages);
      assert.equal(maintenance.freePages, 0);
      assert.isBelow(
        (yield* Effect.promise(() => NodeFs.stat(dbPath))).size,
        pending.databaseBytes,
      );
    }),
  );

  it.effect(
    "converts a mode-0 database to incremental auto-vacuum, prunes, and shrinks file size",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.promise(() =>
          NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-compact-db-")),
        );
        try {
          const dbPath = NodePath.join(tmpDir, "state.sqlite");
          const runtimeStatePath = NodePath.join(tmpDir, "server-runtime.json");

          // Pre-create a mode-0 SQLite file (simulating an existing live install).
          const legacy = new DatabaseSync(dbPath);
          legacy.exec(
            "PRAGMA auto_vacuum = NONE; CREATE TABLE _seed (id INTEGER); DROP TABLE _seed;",
          );
          legacy.close();

          // Run normal migrations and populate bloat (expired receipts).
          const nowMillis = yield* Clock.currentTimeMillis;
          const oldIso = DateTime.formatIso(
            DateTime.makeUnsafe(nowMillis - 30 * 24 * 60 * 60 * 1_000),
          );
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const bigPayload = "x".repeat(64 * 1024);
            for (let i = 0; i < 32; i += 1) {
              yield* sql`
              INSERT INTO orchestration_command_receipts (
                command_id, aggregate_kind, aggregate_id, accepted_at,
                result_sequence, status, error
              )
              VALUES (${`cmd-old-${i}`}, 'thread', 't-1', ${oldIso}, 1, 'rejected', ${bigPayload})
            `;
            }
            yield* sql`PRAGMA wal_checkpoint(TRUNCATE);`;
          }).pipe(Effect.provide(makeSqlitePersistenceLive(dbPath)));

          const result = yield* compactDatabase({
            dbPath,
            serverRuntimeStatePath: runtimeStatePath,
          });

          assert.equal(result.autoVacuumBefore, 0);
          assert.equal(result.autoVacuumAfter, 2);
          assert.equal(result.maintenanceReport?.deletedReceipts, 32);
          assert.isAbove(result.reclaimedBytes, 1024 * 1024);
          assert.isBelow(result.sizeAfterBytes, result.sizeBeforeBytes);
        } finally {
          yield* Effect.promise(() => NodeFs.rm(tmpDir, { recursive: true, force: true }));
        }
      }),
  );

  it.effect("refuses to run when a live server pid is recorded in server-runtime.json", () =>
    Effect.gen(function* () {
      const tmpDir = yield* Effect.promise(() =>
        NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-compact-live-")),
      );
      try {
        const dbPath = NodePath.join(tmpDir, "state.sqlite");
        const runtimeStatePath = NodePath.join(tmpDir, "server-runtime.json");
        yield* Effect.promise(() => NodeFs.writeFile(dbPath, ""));
        yield* Effect.promise(() =>
          NodeFs.writeFile(
            runtimeStatePath,
            JSON.stringify({
              version: 1,
              // Another process that is certainly running.
              pid: process.ppid,
              port: 3773,
              origin: "http://127.0.0.1:3773",
              startedAt: NOW_ISO,
            }),
          ),
        );

        const exit = yield* Effect.exit(
          compactDatabase({
            dbPath,
            serverRuntimeStatePath: runtimeStatePath,
          }),
        );
        assert.isTrue(Exit.isFailure(exit));
      } finally {
        yield* Effect.promise(() => NodeFs.rm(tmpDir, { recursive: true, force: true }));
      }
    }),
  );

  it.effect(
    "fails closed before pruning or changing auto_vacuum when server-runtime.json is unreadable or statfs fails",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.promise(() =>
          NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-compact-failclosed-")),
        );
        try {
          const dbPath = NodePath.join(tmpDir, "state.sqlite");
          const malformedRuntimePath = NodePath.join(tmpDir, "server-runtime-bad.json");
          const missingRuntimePath = NodePath.join(tmpDir, "server-runtime-missing.json");

          // Create a real mode-0 database with an expired receipt row so we can verify
          // neither pruning nor auto_vacuum conversion ran when guards fail.
          const legacy = new DatabaseSync(dbPath);
          legacy.exec(
            "PRAGMA auto_vacuum = NONE; CREATE TABLE _seed (id INTEGER); DROP TABLE _seed;",
          );
          legacy.close();

          const nowMillis = yield* Clock.currentTimeMillis;
          const oldIso = DateTime.formatIso(
            DateTime.makeUnsafe(nowMillis - 30 * 24 * 60 * 60 * 1_000),
          );
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
              INSERT INTO orchestration_command_receipts (
                command_id, aggregate_kind, aggregate_id, accepted_at,
                result_sequence, status, error
              )
              VALUES ('cmd-old-guard', 'thread', 't-1', ${oldIso}, 1, 'rejected', 'boom')
            `;
            yield* sql`PRAGMA wal_checkpoint(TRUNCATE);`;
          }).pipe(Effect.provide(makeSqlitePersistenceLive(dbPath)));

          // Case 1: malformed server-runtime.json -> must fail closed.
          yield* Effect.promise(() => NodeFs.writeFile(malformedRuntimePath, "{not-valid-json"));
          const runtimeExit = yield* Effect.exit(
            compactDatabase({
              dbPath,
              serverRuntimeStatePath: malformedRuntimePath,
            }),
          );
          assert.isTrue(Exit.isFailure(runtimeExit));

          // Case 2: failed statfs probe -> must fail closed.
          const statfsExit = yield* Effect.exit(
            compactDatabase({
              dbPath,
              serverRuntimeStatePath: missingRuntimePath,
              readAvailableBytes: () => Promise.reject(new Error("statfs unsupported")),
            }),
          );
          assert.isTrue(Exit.isFailure(statfsExit));

          // Verify database was untouched: still mode 0 and expired receipt still present.
          const check = new DatabaseSync(dbPath, { readOnly: true });
          const modeRow = check.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number };
          const receiptRow = check
            .prepare(
              "SELECT COUNT(*) AS count FROM orchestration_command_receipts WHERE command_id = 'cmd-old-guard'",
            )
            .get() as { count: number };
          check.close();
          assert.equal(modeRow.auto_vacuum, 0);
          assert.equal(receiptRow.count, 1);
        } finally {
          yield* Effect.promise(() => NodeFs.rm(tmpDir, { recursive: true, force: true }));
        }
      }),
  );

  it.effect(
    "prunes and compacts all historical threads beyond the live 25-thread batch cap in one offline run",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.promise(() =>
          NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-compact-all-threads-")),
        );
        try {
          const dbPath = NodePath.join(tmpDir, "state.sqlite");
          const runtimeStatePath = NodePath.join(tmpDir, "server-runtime.json");
          const staleIso = DateTime.formatIso(
            DateTime.makeUnsafe((yield* Clock.currentTimeMillis) - 30 * 24 * 60 * 60 * 1_000),
          );
          const threadCount = 30;
          const bigStdout = "x".repeat(4_000);

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            for (let i = 0; i < threadCount; i += 1) {
              const threadId = `compact-thread-${i}`;
              yield* sql`
                INSERT INTO projection_threads (
                  thread_id, project_id, title, created_at, updated_at, model_selection_json
                )
                VALUES (${threadId}, 'proj-c', 'Old', ${staleIso}, ${staleIso}, '{}')
              `;
              yield* sql`
                INSERT INTO projection_thread_activities (
                  activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at, event_sequence
                )
                VALUES (
                  ${`compact-act-${i}`},
                  ${threadId},
                  'turn-1',
                  'tool',
                  'tool.completed',
                  'Run',
                  ${JSON.stringify({ itemType: "command_execution", data: { item: { stdout: bigStdout } } })},
                  1,
                  ${staleIso},
                  ${100 + i}
                )
              `;
            }
            yield* sql`
              INSERT OR REPLACE INTO projection_state (projector, last_applied_sequence, updated_at)
              VALUES ('test', 1000, ${NOW_ISO})
            `;
            yield* sql`PRAGMA wal_checkpoint(TRUNCATE);`;
          }).pipe(
            Effect.provide(makeSqlitePersistenceLive(dbPath, { backgroundWalCheckpoint: false })),
          );

          const result = yield* compactDatabase({
            dbPath,
            serverRuntimeStatePath: runtimeStatePath,
          });

          assert.equal(result.maintenanceReport?.historicalThreadsChecked, threadCount);
          assert.equal(result.maintenanceReport?.compactedProjectedActivities, threadCount);
          assert.isAbove(result.maintenanceReport?.compactedActivityBytes ?? 0, 50_000);
        } finally {
          yield* Effect.promise(() => NodeFs.rm(tmpDir, { recursive: true, force: true }));
        }
      }),
  );
});
