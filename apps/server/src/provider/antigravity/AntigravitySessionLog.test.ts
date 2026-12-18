// @effect-diagnostics nodeBuiltinImport:off
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import * as Effect from "effect/Effect";
import { expect, it } from "vite-plus/test";

import { readDatabaseCallMs } from "../../observability/databaseCallTime.ts";
import { antigravityLogPosition, antigravityTurnSteps } from "./AntigravitySessionLog.ts";

it("counts the SQLite work for both log reads and skips a cached position", async () => {
  const profile = await mkdtemp(join(tmpdir(), "agy-log-"));
  try {
    const logs = join(profile, "antigravity-acp", "conversations");
    await mkdir(logs, { recursive: true });
    const db = new DatabaseSync(join(logs, "session.db"));
    try {
      db.exec(
        "CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB); INSERT INTO steps VALUES(1,15,NULL)",
      );
    } finally {
      db.close();
    }
    const before = readDatabaseCallMs();
    expect(await Effect.runPromise(antigravityLogPosition(profile, "session"))).toBe(1);
    const first = readDatabaseCallMs();
    expect(first).toBeGreaterThan(before);
    expect(await Effect.runPromise(antigravityLogPosition(profile, "session"))).toBe(1);
    expect(readDatabaseCallMs()).toBe(first);
    expect(await Effect.runPromise(antigravityTurnSteps(profile, "session", 0))).toEqual({
      errorText: undefined,
      reachedModel: true,
    });
    expect(readDatabaseCallMs()).toBeGreaterThan(first);
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});
