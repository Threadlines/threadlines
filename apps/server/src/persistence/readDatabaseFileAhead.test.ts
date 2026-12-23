import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readDatabaseFileAhead } from "./readDatabaseFileAhead.ts";

/** What `compact-db` does first, in a process of its own. */
const LOCK_IT = `
  const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
  db.prepare("PRAGMA locking_mode = EXCLUSIVE").get();
  try {
    db.exec("BEGIN EXCLUSIVE");
    console.log("got the lock");
  } catch (error) {
    console.log(error.message);
  }
`;

it.effect("leaves SQLite's lock on the database in place", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(yield* fs.makeTempDirectoryScoped(), "state.sqlite");
    const db = yield* Effect.acquireRelease(
      Effect.sync(() => new DatabaseSync(file)),
      (open) => Effect.sync(() => open.close()),
    );
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE records (id INTEGER)");
    assert.strictEqual((yield* readDatabaseFileAhead(fs, file)).status, "read");

    const other = spawnSync(process.execPath, ["--no-warnings", "-e", LOCK_IT, file], {
      encoding: "utf8",
    });
    assert.strictEqual(other.stdout.trim(), "database is locked", other.stderr);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
