// @effect-diagnostics nodeBuiltinImport:off
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import { ProjectionThreadPageRepositoryLive } from "../persistence/Layers/ProjectionThreadPages.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { AgentPages } from "./AgentPages.ts";
import { runPageFileSweep, sweepPageFiles } from "./PageFileSweep.ts";

const PAGE = "11111111-1111-4111-8111-111111111111";
const KEPT = "22222222-2222-4222-8222-222222222222";
const ORPHAN = "33333333-3333-4333-8333-333333333333";
const PENDING = "44444444-4444-4444-8444-444444444444";
const YOUNG = "55555555-5555-4555-8555-555555555555";

describe("sweepPageFiles", () => {
  let pagesDir: string;

  beforeEach(() => {
    pagesDir = fs.mkdtempSync(path.join(os.tmpdir(), "tl-page-sweep-"));
  });
  afterEach(() => {
    fs.rmSync(pagesDir, { recursive: true, force: true });
  });

  const write = (thread: string, versionId: string, ageMs: number, extension = "html") => {
    const file = path.join(pagesDir, thread, PAGE, `${versionId}.${extension}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "<p>page</p>");
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(file, at, at);
    return file;
  };

  it("removes old files no live row names, and keeps live, pending and young ones", async () => {
    const hour = 60 * 60_000;
    const kept = write("thread-a", KEPT, 2 * hour);
    // A theme row's version is the theme's JSON.
    const keptTheme = write("thread-b", KEPT, 2 * hour, "json");
    const orphan = write("thread-a", ORPHAN, 2 * hour);
    const pending = write("thread-a", PENDING, 2 * hour);
    const young = write("thread-a", YOUNG, 60_000);
    const deletedThread = write("thread-gone", KEPT, 2 * hour);

    const removed = await sweepPageFiles({
      pagesDir,
      threads: new Set(["thread-a", "thread-b", "thread-gone"]),
      keep: new Set([`thread-a/${PAGE}/${KEPT}`, `thread-b/${PAGE}/${KEPT}`]),
      pending: new Set([PENDING]),
      now: Date.now(),
    });

    expect(removed).toBe(2);
    expect(fs.existsSync(kept)).toBe(true);
    expect(fs.existsSync(keptTheme)).toBe(true);
    expect(fs.existsSync(pending)).toBe(true);
    expect(fs.existsSync(young)).toBe(true);
    expect(fs.existsSync(orphan)).toBe(false);
    // A deleted thread's rows are gone, so its folder goes too.
    expect(fs.existsSync(deletedThread)).toBe(false);
    expect(fs.existsSync(path.join(pagesDir, "thread-gone"))).toBe(false);
  });
});

describe("runPageFileSweep", () => {
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "tl-page-sweep-run-"));
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("leaves pages alone when the database has never had their thread", async () => {
    // The desktop app sets a damaged database aside and starts an empty one.
    // The old database still needs its pages if it is ever repaired.
    const files = await Effect.runPromise(
      Effect.gen(function* () {
        const config = yield* ServerConfig;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
            created_at, updated_at, deleted_at
          )
          VALUES (
            'thread-deleted', 'project-1', 'Deleted', '{"instanceId":"codex","model":"gpt-5"}',
            'full-access', 'default', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z',
            '2026-12-01T00:00:00.000Z'
          )
        `;
        const write = (thread: string) => {
          const file = path.join(config.pagesDir, thread, PAGE, `${KEPT}.html`);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, "<p>page</p>");
          const old = new Date(Date.now() - 2 * 60 * 60_000);
          fs.utimesSync(file, old, old);
          return file;
        };
        const unknown = write("thread-from-old-database");
        const deleted = write("thread-deleted");
        yield* runPageFileSweep;
        return { unknown: fs.existsSync(unknown), deleted: fs.existsSync(deleted) };
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ProjectionThreadPageRepositoryLive,
            Layer.mock(AgentPages)({
              assetsDirOf: () => null,
              pendingVersionIds: Effect.succeed(new Set<string>()),
            }),
          ).pipe(
            Layer.provideMerge(SqlitePersistenceMemory),
            Layer.provideMerge(ServerConfig.layerTest(home, home)),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
    );

    expect(files).toEqual({ unknown: true, deleted: false });
  });
});
