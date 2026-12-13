// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as NodeSqliteClient from "./NodeSqliteClient.ts";
import {
  DEFAULT_WAL_AUTOCHECKPOINT_PAGES,
  isIncompleteWalCheckpoint,
  makeWalCheckpointer,
  supportsSafeConcurrentWalCheckpoint,
} from "./walCheckpointer.ts";

describe("walCheckpointer pure guards", () => {
  it("gates concurrent worker checkpoints on SQLite >= 3.51.3 (WAL-reset fix)", () => {
    assert.isFalse(supportsSafeConcurrentWalCheckpoint("3.51.2"));
    assert.isFalse(supportsSafeConcurrentWalCheckpoint("3.50.9"));
    assert.isFalse(supportsSafeConcurrentWalCheckpoint("3.45.0"));
    assert.isFalse(supportsSafeConcurrentWalCheckpoint("2.99.99"));
    assert.isFalse(supportsSafeConcurrentWalCheckpoint(""));
    assert.isFalse(supportsSafeConcurrentWalCheckpoint("invalid"));

    assert.isTrue(supportsSafeConcurrentWalCheckpoint("3.51.3"));
    assert.isTrue(supportsSafeConcurrentWalCheckpoint("3.51.10"));
    assert.isTrue(supportsSafeConcurrentWalCheckpoint("3.52.0"));
    assert.isTrue(supportsSafeConcurrentWalCheckpoint("3.54.1"));
    assert.isTrue(supportsSafeConcurrentWalCheckpoint("4.0.0"));
  });

  it("treats busy, negative counts, and busy=0 partial progress as incomplete checkpoints", () => {
    assert.isFalse(isIncompleteWalCheckpoint({ busy: 0, log: 0, checkpointed: 0 }));
    assert.isFalse(isIncompleteWalCheckpoint({ busy: 0, log: 120, checkpointed: 120 }));
    assert.isTrue(isIncompleteWalCheckpoint({ busy: 0, log: 120, checkpointed: 80 }));
    assert.isTrue(isIncompleteWalCheckpoint({ busy: 1, log: 120, checkpointed: 120 }));
    assert.isTrue(isIncompleteWalCheckpoint({ busy: 1, log: -1, checkpointed: -1 }));
    assert.isTrue(isIncompleteWalCheckpoint({ busy: 0, log: -1, checkpointed: -1 }));
  });
});

describe("walCheckpointer on disk", () => {
  const openSqliteInScope = (dbPath: string, onWrite: () => void, scope: Scope.Scope) =>
    Layer.buildWithScope(NodeSqliteClient.layer({ filename: dbPath, onWrite }), scope).pipe(
      Effect.map((ctx) => Context.get(ctx, SqlClient.SqlClient)),
    );

  it.live(
    "runs off-thread PASSIVE checkpoints during continuous writes, sets wal_autocheckpoint=0, and releases handles on close",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.promise(() =>
          NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-wal-ckpt-")),
        );
        const dbPath = NodePath.join(tmpDir, "state.sqlite");
        const fs = yield* FileSystem.FileSystem;

        try {
          const scope = yield* Scope.make();
          try {
            const checkpointerHandle = yield* makeWalCheckpointer({
              fs,
              dbPath,
              defaultMmapBytes: 16 * 1024 * 1024,
              quietMs: 5_000,
              maxActiveIntervalMs: 120,
              minCheckpointIntervalMs: 40,
              minIdleWalBytes: 4 * 1024,
              burstWriteThreshold: 50,
              workerStartDelayMs: 10,
              workerStartBurstThreshold: 1,
            });
            const sql = yield* openSqliteInScope(dbPath, checkpointerHandle.notifyWrite, scope);

            yield* sql`PRAGMA journal_mode = WAL;`;
            yield* sql`PRAGMA synchronous = NORMAL;`;
            yield* sql.unsafe(`PRAGMA wal_autocheckpoint = ${DEFAULT_WAL_AUTOCHECKPOINT_PAGES};`);
            yield* sql`CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`;

            const service = yield* checkpointerHandle.start(sql).pipe(Scope.provide(scope));

            // Continuous streaming writes: the old idle checkpointer would reset
            // its quiet window on every write and starve; the active interval /
            // burst trigger must still drain frames off-thread.
            const payload = "x".repeat(4096);
            for (let i = 0; i < 40; i += 1) {
              yield* sql`INSERT INTO items (body) VALUES (${payload})`;
              if (i === 5) {
                yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 60)));
              }
            }

            // Wait for the background worker to activate and complete an active checkpoint.
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 250)));

            const [versionRow] = yield* sql<{ readonly version: string }>`
              SELECT sqlite_version() AS "version"
            `;
            const hostSupportsWorker = supportsSafeConcurrentWalCheckpoint(
              versionRow?.version ?? "",
            );
            const [autoCkptRow] = yield* sql<{ readonly wal_autocheckpoint: number }>`
              PRAGMA wal_autocheckpoint
            `;
            if (hostSupportsWorker) {
              assert.isTrue(yield* service.isWorkerActive);
              assert.equal(autoCkptRow?.wal_autocheckpoint, 0);
            } else {
              assert.isFalse(yield* service.isWorkerActive);
              assert.equal(autoCkptRow?.wal_autocheckpoint, DEFAULT_WAL_AUTOCHECKPOINT_PAGES);
            }

            const explicit = yield* service.checkpointNow;
            assert.isNotNull(explicit);
            assert.equal(explicit?.busy, 0);
            assert.equal(explicit?.checkpointed, explicit?.log);
          } finally {
            yield* Scope.close(scope, Exit.void);
          }

          // Immediate unlink proves worker + main handles closed cleanly before Scope.close resolved.
          yield* Effect.promise(() => NodeFs.unlink(dbPath));
        } finally {
          yield* Effect.promise(() => NodeFs.rm(tmpDir, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("keeps wal_autocheckpoint=2000 and disables the worker on SQLite < 3.51.3", () =>
    Effect.gen(function* () {
      const tmpDir = yield* Effect.promise(() =>
        NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-wal-oldsqlite-")),
      );
      const dbPath = NodePath.join(tmpDir, "state.sqlite");
      const fs = yield* FileSystem.FileSystem;

      try {
        const scope = yield* Scope.make();
        try {
          const checkpointerHandle = yield* makeWalCheckpointer({
            fs,
            dbPath,
            defaultMmapBytes: 0,
            sqliteVersionOverride: "3.51.2",
            workerStartDelayMs: 0,
            workerStartBurstThreshold: 1,
          });
          const sql = yield* openSqliteInScope(dbPath, checkpointerHandle.notifyWrite, scope);

          yield* sql`PRAGMA journal_mode = WAL;`;
          yield* sql.unsafe(`PRAGMA wal_autocheckpoint = ${DEFAULT_WAL_AUTOCHECKPOINT_PAGES};`);
          yield* sql`CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`;

          const service = yield* checkpointerHandle.start(sql).pipe(Scope.provide(scope));
          yield* sql`INSERT INTO items (body) VALUES ('hello')`;

          const result = yield* service.checkpointNow;
          assert.isNotNull(result);
          assert.isFalse(yield* service.isWorkerActive);

          const [autoCkptRow] = yield* sql<{ readonly wal_autocheckpoint: number }>`
              PRAGMA wal_autocheckpoint
            `;
          assert.equal(autoCkptRow?.wal_autocheckpoint, DEFAULT_WAL_AUTOCHECKPOINT_PAGES);
        } finally {
          yield* Scope.close(scope, Exit.void);
        }
        yield* Effect.promise(() => NodeFs.unlink(dbPath));
      } finally {
        yield* Effect.promise(() => NodeFs.rm(tmpDir, { recursive: true, force: true }));
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "restores wal_autocheckpoint=2000 and settles pending checkpoints when the worker crashes",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.promise(() =>
          NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-wal-crash-")),
        );
        const dbPath = NodePath.join(tmpDir, "state.sqlite");
        const fs = yield* FileSystem.FileSystem;

        const crashingWorkerScript = `
          const { parentPort } = require("node:worker_threads");
          parentPort.postMessage({ type: "ready" });
          parentPort.on("message", (msg) => {
            if (msg && msg.type === "checkpoint") {
              process.exit(42);
            }
            if (msg && msg.type === "close") {
              process.exit(0);
            }
          });
        `;

        try {
          const scope = yield* Scope.make();
          try {
            const checkpointerHandle = yield* makeWalCheckpointer({
              fs,
              dbPath,
              defaultMmapBytes: 0,
              sqliteVersionOverride: "3.51.3",
              workerStartDelayMs: 0,
              workerStartBurstThreshold: 1,
              workerScriptOverride: crashingWorkerScript,
            });
            const sql = yield* openSqliteInScope(dbPath, checkpointerHandle.notifyWrite, scope);

            yield* sql`PRAGMA journal_mode = WAL;`;
            yield* sql.unsafe(`PRAGMA wal_autocheckpoint = ${DEFAULT_WAL_AUTOCHECKPOINT_PAGES};`);
            yield* sql`CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`;

            const service = yield* checkpointerHandle.start(sql).pipe(Scope.provide(scope));
            // Trigger checkpointNow: worker boots, sets wal_autocheckpoint=0,
            // then crashes on the checkpoint message. Pending call must settle
            // cleanly via fallback and main connection must restore 2000.
            const result = yield* service.checkpointNow;
            assert.isNotNull(result);

            // Give the failure-watcher fiber a turn to run PRAGMA wal_autocheckpoint = 2000.
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 60)));

            assert.isFalse(yield* service.isWorkerActive);
            const [autoCkptRow] = yield* sql<{ readonly wal_autocheckpoint: number }>`
              PRAGMA wal_autocheckpoint
            `;
            assert.equal(autoCkptRow?.wal_autocheckpoint, DEFAULT_WAL_AUTOCHECKPOINT_PAGES);
          } finally {
            yield* Scope.close(scope, Exit.void);
          }
          yield* Effect.promise(() => NodeFs.unlink(dbPath));
        } finally {
          yield* Effect.promise(() => NodeFs.rm(tmpDir, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "suspends mmap_size during withMmapSuspended and restores it even if the body fails",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.promise(() =>
          NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-wal-mmap-")),
        );
        const dbPath = NodePath.join(tmpDir, "state.sqlite");
        const fs = yield* FileSystem.FileSystem;
        const mmapBytes = 16 * 1024 * 1024;

        try {
          const scope = yield* Scope.make();
          try {
            const checkpointerHandle = yield* makeWalCheckpointer({
              fs,
              dbPath,
              defaultMmapBytes: mmapBytes,
              workerStartDelayMs: 0,
              workerStartBurstThreshold: 1,
            });
            const sql = yield* openSqliteInScope(dbPath, checkpointerHandle.notifyWrite, scope);

            yield* sql`PRAGMA journal_mode = WAL;`;
            yield* sql`CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`;
            yield* sql.unsafe(`PRAGMA mmap_size = ${mmapBytes};`);

            const service = yield* checkpointerHandle.start(sql).pipe(Scope.provide(scope));

            const insideMmap = yield* service.withMmapSuspended(
              sql<{ readonly mmap_size: number }>`PRAGMA mmap_size`.pipe(
                Effect.map((rows) => rows[0]?.mmap_size ?? -1),
              ),
            );
            assert.equal(insideMmap, 0);

            const [afterOk] = yield* sql<{ readonly mmap_size: number }>`PRAGMA mmap_size`;
            assert.equal(afterOk?.mmap_size, mmapBytes);

            const exit = yield* Effect.exit(
              service.withMmapSuspended(Effect.fail("boom" as const)),
            );
            assert.isTrue(Exit.isFailure(exit));

            const [afterFail] = yield* sql<{ readonly mmap_size: number }>`PRAGMA mmap_size`;
            assert.equal(afterFail?.mmap_size, mmapBytes);
          } finally {
            yield* Scope.close(scope, Exit.void);
          }
          yield* Effect.promise(() => NodeFs.unlink(dbPath));
        } finally {
          yield* Effect.promise(() => NodeFs.rm(tmpDir, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("closes cleanly when the scope ends immediately after starting the worker", () =>
    Effect.gen(function* () {
      const tmpDir = yield* Effect.promise(() =>
        NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-wal-fastclose-")),
      );
      const dbPath = NodePath.join(tmpDir, "state.sqlite");
      const fs = yield* FileSystem.FileSystem;

      try {
        const scope = yield* Scope.make();
        const checkpointerHandle = yield* makeWalCheckpointer({
          fs,
          dbPath,
          defaultMmapBytes: 0,
          sqliteVersionOverride: "3.51.3",
          workerStartDelayMs: 0,
          workerStartBurstThreshold: 1,
        });
        const sql = yield* openSqliteInScope(dbPath, checkpointerHandle.notifyWrite, scope);
        yield* sql`PRAGMA journal_mode = WAL;`;
        yield* sql`CREATE TABLE items (id INTEGER PRIMARY KEY)`;
        yield* checkpointerHandle.start(sql).pipe(Scope.provide(scope));
        yield* sql`INSERT INTO items DEFAULT VALUES`;
        // Close immediately while worker startup is in flight.
        yield* Scope.close(scope, Exit.void);
        yield* Effect.promise(() => NodeFs.unlink(dbPath));
      } finally {
        yield* Effect.promise(() => NodeFs.rm(tmpDir, { recursive: true, force: true }));
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "restores wal_autocheckpoint=2000 and fails over when the worker returns ok: false without exiting",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.promise(() =>
          NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-wal-okfalse-")),
        );
        const dbPath = NodePath.join(tmpDir, "state.sqlite");
        const fs = yield* FileSystem.FileSystem;

        const failingWorkerScript = `
          const { parentPort } = require("node:worker_threads");
          parentPort.postMessage({ type: "ready" });
          parentPort.on("message", (msg) => {
            if (msg && msg.type === "checkpoint") {
              parentPort.postMessage({
                type: "result",
                id: msg.id,
                ok: false,
                error: "simulated sqlite io error",
              });
            }
            if (msg && msg.type === "close") {
              process.exit(0);
            }
          });
        `;

        try {
          const scope = yield* Scope.make();
          try {
            const checkpointerHandle = yield* makeWalCheckpointer({
              fs,
              dbPath,
              defaultMmapBytes: 0,
              sqliteVersionOverride: "3.51.3",
              workerStartDelayMs: 0,
              workerStartBurstThreshold: 1,
              workerScriptOverride: failingWorkerScript,
            });
            const sql = yield* openSqliteInScope(dbPath, checkpointerHandle.notifyWrite, scope);

            yield* sql`PRAGMA journal_mode = WAL;`;
            yield* sql.unsafe(`PRAGMA wal_autocheckpoint = ${DEFAULT_WAL_AUTOCHECKPOINT_PAGES};`);
            yield* sql`CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`;

            const service = yield* checkpointerHandle.start(sql).pipe(Scope.provide(scope));
            const result = yield* service.checkpointNow;
            assert.isNotNull(result);

            // Allow failure-watcher fiber to restore PRAGMA wal_autocheckpoint = 2000.
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 60)));

            assert.isFalse(yield* service.isWorkerActive);
            const [autoCkptRow] = yield* sql<{ readonly wal_autocheckpoint: number }>`
              PRAGMA wal_autocheckpoint
            `;
            assert.equal(autoCkptRow?.wal_autocheckpoint, DEFAULT_WAL_AUTOCHECKPOINT_PAGES);
          } finally {
            yield* Scope.close(scope, Exit.void);
          }
          yield* Effect.promise(() => NodeFs.unlink(dbPath));
        } finally {
          yield* Effect.promise(() => NodeFs.rm(tmpDir, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "retries incomplete trailing PASSIVE checkpoints inside withMmapSuspended before restoring mmap_size",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.promise(() =>
          NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-wal-retry-")),
        );
        const dbPath = NodePath.join(tmpDir, "state.sqlite");
        const fs = yield* FileSystem.FileSystem;
        const mmapBytes = 16 * 1024 * 1024;

        const retryWorkerScript = `
          const { parentPort } = require("node:worker_threads");
          let calls = 0;
          parentPort.postMessage({ type: "ready" });
          parentPort.on("message", (msg) => {
            if (msg && msg.type === "checkpoint") {
              calls += 1;
              parentPort.postMessage(
                calls === 1
                  ? { type: "result", id: msg.id, ok: true, busy: 0, log: 100, checkpointed: 50 }
                  : { type: "result", id: msg.id, ok: true, busy: 0, log: 100, checkpointed: 100 },
              );
            }
            if (msg && msg.type === "close") {
              process.exit(0);
            }
          });
        `;

        try {
          const scope = yield* Scope.make();
          try {
            const checkpointerHandle = yield* makeWalCheckpointer({
              fs,
              dbPath,
              defaultMmapBytes: mmapBytes,
              sqliteVersionOverride: "3.51.3",
              workerStartDelayMs: 0,
              workerStartBurstThreshold: 1,
              mmapCheckpointRetryDelayMs: 5,
              workerScriptOverride: retryWorkerScript,
            });
            const sql = yield* openSqliteInScope(dbPath, checkpointerHandle.notifyWrite, scope);

            yield* sql`PRAGMA journal_mode = WAL;`;
            yield* sql`CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`;
            yield* sql.unsafe(`PRAGMA mmap_size = ${mmapBytes};`);

            const service = yield* checkpointerHandle.start(sql).pipe(Scope.provide(scope));
            let recordedResult: {
              readonly busy: number;
              readonly log: number;
              readonly checkpointed: number;
            } | null = null;
            const order: string[] = [];

            yield* service
              .withMmapSuspended(
                sql<{ readonly mmap_size: number }>`PRAGMA mmap_size`.pipe(
                  Effect.map((rows) => {
                    assert.equal(rows[0]?.mmap_size, 0);
                  }),
                ),
                {
                  onCheckpoint: (result) => {
                    recordedResult = result;
                    order.push("checkpoint-complete");
                  },
                },
              )
              .pipe(
                Effect.provideService(Statement.CurrentTransformer, (statement) => {
                  const [compiled] = statement.compile();
                  if (compiled.includes(`PRAGMA mmap_size = ${mmapBytes}`)) {
                    order.push("mmap-restored");
                  }
                  return Effect.succeed(statement);
                }),
              );

            // Verify the second attempt completed BEFORE mmap_size was restored.
            assert.deepEqual(recordedResult, { busy: 0, log: 100, checkpointed: 100 });
            assert.deepEqual(order, ["checkpoint-complete", "mmap-restored"]);
            const [afterRestore] = yield* sql<{ readonly mmap_size: number }>`PRAGMA mmap_size`;
            assert.equal(afterRestore?.mmap_size, mmapBytes);
          } finally {
            yield* Scope.close(scope, Exit.void);
          }
          yield* Effect.promise(() => NodeFs.unlink(dbPath));
        } finally {
          yield* Effect.promise(() => NodeFs.rm(tmpDir, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "handles synchronous Worker constructor failure cleanly and keeps worker unreferenced after listener setup",
    () =>
      Effect.gen(function* () {
        const tmpDir = yield* Effect.promise(() =>
          NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "threadlines-wal-syncerr-")),
        );
        const dbPath = NodePath.join(tmpDir, "state.sqlite");
        const fs = yield* FileSystem.FileSystem;

        try {
          // 1. Synchronous throw from Worker constructor must not hit readyTimer TDZ.
          const scope = yield* Scope.make();
          try {
            const checkpointerHandle = yield* makeWalCheckpointer({
              fs,
              dbPath,
              defaultMmapBytes: 0,
              sqliteVersionOverride: "3.51.3",
              workerStartDelayMs: 0,
              workerStartBurstThreshold: 1,
              createWorkerOverride: () => {
                throw new Error("worker permission denied");
              },
            });
            const sql = yield* openSqliteInScope(dbPath, checkpointerHandle.notifyWrite, scope);
            yield* sql`PRAGMA journal_mode = WAL;`;
            yield* sql.unsafe(`PRAGMA wal_autocheckpoint = ${DEFAULT_WAL_AUTOCHECKPOINT_PAGES};`);
            yield* sql`CREATE TABLE items (id INTEGER PRIMARY KEY)`;

            const service = yield* checkpointerHandle.start(sql).pipe(Scope.provide(scope));
            const result = yield* service.checkpointNow;
            assert.isNotNull(result);
            assert.isFalse(yield* service.isWorkerActive);
            const [autoCkptRow] = yield* sql<{ readonly wal_autocheckpoint: number }>`
              PRAGMA wal_autocheckpoint
            `;
            assert.equal(autoCkptRow?.wal_autocheckpoint, DEFAULT_WAL_AUTOCHECKPOINT_PAGES);
          } finally {
            yield* Scope.close(scope, Exit.void);
          }

          // 2. Active worker must stay unreferenced after message listener registration.
          const scope2 = yield* Scope.make();
          try {
            const beforeMessagePorts = process
              .getActiveResourcesInfo()
              .filter((r) => r === "MessagePort" || r === "Worker").length;
            const idleWorkerScript = `
              const { parentPort } = require("node:worker_threads");
              parentPort.postMessage({ type: "ready" });
              parentPort.on("message", (msg) => {
                if (msg && msg.type === "checkpoint") {
                  parentPort.postMessage({ type: "result", id: msg.id, ok: true, busy: 0, log: 0, checkpointed: 0 });
                }
                if (msg && msg.type === "close") {
                  process.exit(0);
                }
              });
            `;
            const checkpointerHandle = yield* makeWalCheckpointer({
              fs,
              dbPath,
              defaultMmapBytes: 0,
              sqliteVersionOverride: "3.51.3",
              workerStartDelayMs: 0,
              workerStartBurstThreshold: 1,
              workerScriptOverride: idleWorkerScript,
            });
            const sql = yield* openSqliteInScope(dbPath, checkpointerHandle.notifyWrite, scope2);
            yield* sql`PRAGMA journal_mode = WAL;`;
            const service = yield* checkpointerHandle.start(sql).pipe(Scope.provide(scope2));
            yield* service.checkpointNow;
            assert.isTrue(yield* service.isWorkerActive);

            const afterMessagePorts = process
              .getActiveResourcesInfo()
              .filter((r) => r === "MessagePort" || r === "Worker").length;
            assert.equal(afterMessagePorts, beforeMessagePorts);
          } finally {
            yield* Scope.close(scope2, Exit.void);
          }

          yield* Effect.promise(() => NodeFs.unlink(dbPath));
        } finally {
          yield* Effect.promise(() => NodeFs.rm(tmpDir, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
