// @effect-diagnostics nodeBuiltinImport:off
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { DatabaseSync } from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { afterEach, vi } from "vite-plus/test";

import { compactDatabaseAtStart } from "./compactAtStart.ts";
import {
  type PictureMovePhase,
  type PictureMoveState,
  readPictureMoveState,
  writePictureMoveState,
} from "./pictureMoveState.ts";

const folders: Array<string> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const folder of folders.splice(0)) NodeFs.rmSync(folder, { recursive: true, force: true });
});

const waitingState: PictureMoveState = {
  version: 1,
  phase: "waiting",
  startedAt: "2026-12-22T10:00:00.000Z",
  updatedAt: "2026-12-22T10:05:00.000Z",
  movedPictures: 3,
  movedBytes: 4_000_000,
  databaseBytesBefore: 9_000_000,
};

/** A database with `rows` rows left after as many were deleted. */
const makeDatabase = (phase: PictureMovePhase, rows = 40) =>
  Effect.gen(function* () {
    const stateDir = NodeFs.mkdtempSync(
      NodePath.join(NodeOs.tmpdir(), "threadlines-compact-start-"),
    );
    folders.push(stateDir);
    const dbPath = NodePath.join(stateDir, "state.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE records (id INTEGER PRIMARY KEY, value BLOB);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows * 2})
        INSERT INTO records SELECT i, randomblob(65536) FROM n;
      DELETE FROM records WHERE id % 2 = 0;
    `);
    db.close();
    yield* writePictureMoveState(stateDir, { ...waitingState, phase }).pipe(Effect.orDie);
    return {
      mode: "desktop" as const,
      desktopBootstrapToken: "token",
      stateDir,
      dbPath,
      before: readRows(dbPath),
    };
  });

/** Every row's content, from a connection that also checks the whole file. */
const readRows = (dbPath: string) => {
  const db = new DatabaseSync(dbPath);
  try {
    assert.equal(db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    const rows = db.prepare("SELECT id, value FROM records ORDER BY id").all();
    return rows.map(({ id, value }) => ({
      id,
      hash: createHash("sha256")
        .update(value as Uint8Array)
        .digest("hex"),
    }));
  } finally {
    db.close();
  }
};

const captureLines = () => {
  const lines: Array<string> = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((text: string, done?: () => void) => {
    if (text.length > 0) lines.push(text.trimEnd());
    if (typeof done === "function") done();
    return true;
  }) as typeof process.stdout.write);
  return lines;
};

it.effect("compacts a waiting database and says when it starts and ends", () =>
  Effect.gen(function* () {
    const database = yield* makeDatabase("waiting");
    // A crash left this behind, and its pid belongs to a running program now.
    NodeFs.writeFileSync(
      NodePath.join(database.stateDir, "server-runtime.json"),
      JSON.stringify({ version: 1, pid: process.pid }),
    );
    const sizeBefore = NodeFs.statSync(database.dbPath).size;
    const onStop = () => undefined;
    process.on("SIGTERM", onStop);
    const lines = captureLines();
    yield* compactDatabaseAtStart(database);
    vi.restoreAllMocks();

    const state = yield* readPictureMoveState(database.stateDir);
    const sizeAfter = sizeOf(database.dbPath) + sizeOf(`${database.dbPath}-shm`);
    assert.equal(state?.phase, "done");
    assert.equal(state?.databaseBytesBefore, waitingState.databaseBytesBefore);
    assert.equal(state?.databaseBytesAfter, sizeAfter);
    assert.isBelow(sizeAfter, sizeBefore * 0.6);
    assert.deepEqual(readRows(database.dbPath), database.before);
    assert.equal(lines.length, 2);
    assert.equal(lines[0], "Compacting the database before opening it");
    assert.match(lines[1] ?? "", /^Finished compacting the database in .+ \(\d+ms\)$/);
    // The server's own handlers are back for the rest of its life.
    assert.include(process.listeners("SIGTERM"), onStop);
    process.off("SIGTERM", onStop);
  }),
);

it.effect("leaves the database alone and says how much space is missing", () =>
  Effect.gen(function* () {
    const database = yield* makeDatabase("waiting");
    const bytes = NodeFs.readFileSync(database.dbPath);
    const lines = captureLines();
    yield* compactDatabaseAtStart({ ...database, readAvailableBytes: async () => 0 });
    vi.restoreAllMocks();

    const state = yield* readPictureMoveState(database.stateDir);
    assert.equal(state?.phase, "failed");
    assert.match(
      state?.reason ?? "",
      /^The drive needed 5\d\d MB more free space to finish shrinking\.$/,
    );
    assert.isTrue(bytes.equals(NodeFs.readFileSync(database.dbPath)));
    // The desktop app stops waiting on this line, so a failure has one too.
    assert.match(
      lines[1] ?? "",
      /^Finished compacting the database in .+ \(\d+ms\), which failed: /,
    );
  }),
);

it.effect("leaves a database alone that another program keeps open", () =>
  Effect.gen(function* () {
    const database = yield* makeDatabase("waiting");
    const other = new DatabaseSync(database.dbPath);
    captureLines();
    try {
      other.prepare("SELECT count(*) FROM records").get();
      yield* compactDatabaseAtStart(database);
    } finally {
      other.close();
    }
    vi.restoreAllMocks();
    const state = yield* readPictureMoveState(database.stateDir);
    assert.equal(state?.phase, "failed");
    assert.equal(state?.reason, "Another program was using the database.");
    assert.deepEqual(readRows(database.dbPath), database.before);
  }),
);

it.effect("does not try again by itself after a try that was cut short", () =>
  Effect.gen(function* () {
    const database = yield* makeDatabase("compacting");
    const bytes = NodeFs.readFileSync(database.dbPath);
    yield* compactDatabaseAtStart(database);
    assert.equal((yield* readPictureMoveState(database.stateDir))?.phase, "interrupted");
    yield* compactDatabaseAtStart(database);
    assert.equal((yield* readPictureMoveState(database.stateDir))?.phase, "interrupted");
    assert.isTrue(bytes.equals(NodeFs.readFileSync(database.dbPath)));
  }),
);

it.effect("leaves the job waiting on a server the desktop app did not start", () =>
  Effect.gen(function* () {
    const database = yield* makeDatabase("waiting");
    const bytes = NodeFs.readFileSync(database.dbPath);
    yield* compactDatabaseAtStart({ ...database, mode: "web" });
    assert.deepEqual(yield* readPictureMoveState(database.stateDir), waitingState);
    assert.isTrue(bytes.equals(NodeFs.readFileSync(database.dbPath)));
  }),
);

// Root writes into a read-only folder anyway, and Windows ignores the mode.
it.effect.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "does not compact when it can't mark the start",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase("waiting");
      const bytes = NodeFs.readFileSync(database.dbPath);
      NodeFs.chmodSync(database.stateDir, 0o500);
      try {
        yield* compactDatabaseAtStart(database);
      } finally {
        NodeFs.chmodSync(database.stateDir, 0o700);
      }
      assert.deepEqual(yield* readPictureMoveState(database.stateDir), waitingState);
      assert.isTrue(bytes.equals(NodeFs.readFileSync(database.dbPath)));
    }),
);

/** Ends the child's compaction once `isTime` says so. Null when the child finished first. */
const cutShort = (
  { stateDir, dbPath }: { readonly stateDir: string; readonly dbPath: string },
  signal: NodeJS.Signals,
  isTime: () => boolean,
) =>
  Effect.promise(
    () =>
      new Promise<NodeJS.Signals | null>((resolve, reject) => {
        const module = new URL("./compactAtStart.ts", import.meta.url).href;
        const child = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `import * as Effect from "effect/Effect";
             import { compactDatabaseAtStart } from ${JSON.stringify(module)};
             // Like the server's own: it would hold the signal until SQLite returns.
             process.on("SIGTERM", () => {});
             await Effect.runPromise(compactDatabaseAtStart(${JSON.stringify({ mode: "desktop", desktopBootstrapToken: "token", stateDir, dbPath })}));`,
          ],
          { cwd: import.meta.dirname, stdio: ["ignore", "pipe", "pipe"] },
        );
        let output = "";
        child.stdout.on("data", (chunk) => (output += String(chunk)));
        child.stderr.on("data", (chunk) => (output += String(chunk)));
        const timer = setInterval(() => {
          if (output.includes("Compacting the database ") && isTime()) {
            clearInterval(timer);
            child.kill(signal);
          }
        }, 1);
        child.on("error", reject);
        child.on("exit", (code, exitSignal) => {
          clearInterval(timer);
          if (code !== null && code !== 0) reject(new Error(output));
          else resolve(output.includes("Finished compacting") ? null : exitSignal);
        });
      }),
  );

const sizeOf = (path: string) => NodeFs.statSync(path, { throwIfNoEntry: false })?.size ?? 0;

// Windows reports the size of a file another process writes too late to aim by.
describe.skipIf(process.platform === "win32")("a compaction that is cut short", () => {
  it.effect.each([
    { moment: "while the new copy is written to the WAL", signal: "SIGKILL" as const },
    { moment: "while the WAL is copied back into the database", signal: "SIGKILL" as const },
    { moment: "by the desktop app's quit signal", signal: "SIGTERM" as const },
  ])("keeps every row when the process is ended $moment", ({ moment, signal }) =>
    Effect.gen(function* () {
      const database = yield* makeDatabase("waiting", 1_500);
      const wal = `${database.dbPath}-wal`;
      const liveBytes = 1_500 * 65_536;
      const lastWrite = () => NodeFs.statSync(database.dbPath).mtimeMs;
      let writtenAt: number | undefined;
      const isTime = () => {
        if (sizeOf(wal) < liveBytes / 10) return false;
        // While the WAL grows, the database file itself is not written.
        writtenAt ??= lastWrite();
        return !moment.includes("copied back") || lastWrite() > writtenAt;
      };

      assert.equal(yield* cutShort(database, signal, isTime), signal);
      // The end came with the copy still in the WAL.
      assert.isAbove(sizeOf(wal), liveBytes / 10);
      assert.equal((yield* readPictureMoveState(database.stateDir))?.phase, "compacting");

      yield* compactDatabaseAtStart(database);
      assert.equal((yield* readPictureMoveState(database.stateDir))?.phase, "interrupted");
      assert.deepEqual(readRows(database.dbPath), database.before);
    }),
  );
});
