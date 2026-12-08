// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";

import { makeSqlitePersistenceLive } from "../persistence/Layers/Sqlite.ts";
import { compactDatabase } from "./compactDb.ts";

const NOW_ISO = "2026-07-03T00:00:00.000Z";

it.layer(NodeServices.layer)("compact-db", (it) => {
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
              pid: process.pid,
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

  it.effect("refuses to VACUUM when free disk space is below the safety margin", () =>
    Effect.gen(function* () {
      const tmpDir = yield* Effect.promise(() =>
        NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-compact-space-")),
      );
      try {
        const dbPath = NodePath.join(tmpDir, "state.sqlite");
        const runtimeStatePath = NodePath.join(tmpDir, "server-runtime.json");
        yield* Effect.promise(() => NodeFs.writeFile(dbPath, "placeholder"));

        const exit = yield* Effect.exit(
          compactDatabase({
            dbPath,
            serverRuntimeStatePath: runtimeStatePath,
            availableBytesOverride: 1024,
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
});
