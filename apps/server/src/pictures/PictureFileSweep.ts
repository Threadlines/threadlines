// @effect-diagnostics nodeBuiltinImport:off
/**
 * Removes picture files no tool step shows any more: those of deleted
 * threads and of turns a revert took back, and ones whose step never committed
 * (docs/design/picture-storage.md).
 *
 * Unlike a page file, a picture file can come back into use: an agent that
 * sees the same picture again gets the same name. So right before a delete it
 * asks the PictureStore, which marks a file in use before looking at it, and
 * the answer and the delete are one step nothing can come between.
 *
 * It deletes only after a checkpoint that follows its read of the rows.
 * SQLite can lose its last commits in a power cut, and a revert lost that way
 * brings back a step that needs its file.
 *
 * Folders of threads this database has no row for are left alone (see
 * `knownThreadFolders`), and files younger than an hour stay. Each run looks
 * at everything again, so the next makes up for one that stops early.
 */
import { unlinkSync } from "node:fs";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import type { OrchestrationEvent } from "@threadlines/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { knownThreadFolders } from "../persistence/knownThreadFolders.ts";
import {
  isIncompleteWalCheckpoint,
  SqliteWalCheckpointer,
} from "../persistence/walCheckpointer.ts";
import { pictureIdOfFile, picturesDirOf } from "./pictureFiles.ts";
import { PictureStore } from "./PictureStore.ts";

export const PICTURE_FILE_GRACE_MS = 60 * 60_000;
const INITIAL_DELAY = Duration.minutes(2);
const RUN_INTERVAL = Duration.minutes(30);
/** After a delete or revert, a short wait so a burst of them is one run. */
const SETTLE_DELAY = Duration.seconds(5);
const READ_ROWS = 200;

const isPictureRowLoss = (event: OrchestrationEvent) =>
  event.type === "thread.deleted" || event.type === "thread.reverted";

interface PictureFile {
  readonly path: string;
  /** Null for one left half-written. */
  readonly pictureId: string | null;
}

/** What is in one thread's folder. */
const filesIn = (picturesDir: string, threadFolder: string) =>
  Effect.promise(async (): Promise<ReadonlyArray<PictureFile>> => {
    const folder = NodePath.join(picturesDir, threadFolder);
    const entries = await NodeFs.readdir(folder, { withFileTypes: true }).catch(() => []);
    return entries.flatMap((entry) => {
      if (!entry.isFile()) return [];
      const pictureId = pictureIdOfFile(threadFolder, entry.name);
      if (pictureId === null && !entry.name.endsWith(".tmp")) return [];
      return [{ path: NodePath.join(folder, entry.name), pictureId }];
    });
  });

/** One pass, against the rows as they are now. Gives the number of files removed. */
export const runPictureFileSweep = (options?: {
  readonly graceMs?: number;
  /** For tests: runs once everything is decided and nothing is deleted yet. */
  readonly beforeDelete?: Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const store = yield* PictureStore;
    const checkpointer = yield* SqliteWalCheckpointer;
    const picturesDir = picturesDirOf(config.attachmentsDir);

    store.beginSweep();
    const threads = yield* knownThreadFolders;
    const folders = yield* Effect.promise(() =>
      NodeFs.readdir(picturesDir, { withFileTypes: true }).catch(() => []),
    );
    const unused: PictureFile[] = [];
    const emptied: string[] = [];
    for (const folder of folders) {
      const live = threads.get(folder.name);
      if (!folder.isDirectory() || live === undefined) continue;
      const files = yield* filesIn(picturesDir, folder.name);
      const named = new Set<string>();
      for (const threadId of live) {
        const rows = yield* sql<{ readonly id: string }>`
          SELECT json_extract(ref_json, '$.id') AS "id"
          FROM projection_thread_media
          WHERE thread_id = ${threadId} AND json_extract(ref_json, '$.kind') = 'stored'
        `;
        for (const { id } of rows) named.add(id);
      }
      const isUnnamed = ({ pictureId }: PictureFile) => pictureId === null || !named.has(pictureId);
      if (live.length > 0 && files.some(isUnnamed)) {
        // The media rows are made from the steps. Ask the steps themselves
        // before a file goes, so an index that missed one costs no picture.
        for (const threadId of live) {
          for (const id of yield* picturesNamedBySteps(threadId, folder.name)) named.add(id);
        }
      }
      unused.push(...files.filter(isUnnamed));
      emptied.push(NodePath.join(picturesDir, folder.name));
      yield* Effect.yieldNow;
    }

    let removed = 0;
    if (unused.length > 0) {
      const checkpoint = yield* checkpointer.checkpointNow;
      if (checkpoint === null || isIncompleteWalCheckpoint(checkpoint)) return 0;
      yield* options?.beforeDelete ?? Effect.void;
      const grace = options?.graceMs ?? PICTURE_FILE_GRACE_MS;
      removed = yield* Effect.promise(async () => {
        let count = 0;
        for (const { path, pictureId } of unused) {
          const info = await NodeFs.lstat(path).catch(() => null);
          if (info === null || Date.now() - info.mtimeMs < grace) continue;
          // No await from here to the delete.
          if (pictureId !== null && store.inUse(pictureId)) continue;
          try {
            unlinkSync(path);
            count += 1;
          } catch {
            // Open in another program, on Windows. The next run tries again.
          }
        }
        return count;
      });
    }
    // Fails, as it should, for a folder that still holds something.
    yield* Effect.promise(() =>
      Promise.all(emptied.map((folder) => NodeFs.rmdir(folder).catch(() => undefined))),
    );
    if (removed > 0) yield* Effect.logDebug("removed picture files no step shows", { removed });
    return removed;
  });

const picturesNamedBySteps = (threadId: string, threadFolder: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const ids = new Set<string>();
    const pattern = new RegExp(`pic-${threadFolder}-[0-9a-f-]{36}`, "gu");
    const steps = yield* sql<{ readonly id: string }>`
      SELECT activity_id AS "id" FROM projection_thread_activities WHERE thread_id = ${threadId}
    `;
    // A long thread's steps are read a few at a time.
    for (let at = 0; at < steps.length; at += READ_ROWS) {
      const batch = steps.slice(at, at + READ_ROWS).map((step) => step.id);
      const rows = yield* sql<{ readonly payload: string }>`
        SELECT payload_json AS "payload"
        FROM projection_thread_activities
        WHERE ${sql.in("activity_id", batch)}
          AND instr(payload_json, ${`pic-${threadFolder}-`}) > 0
      `;
      for (const { payload } of rows) {
        for (const [id] of payload.matchAll(pattern)) ids.add(id);
      }
      yield* Effect.yieldNow;
    }
    return ids;
  });

export const PictureFileSweepLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngineService;
    const store = yield* PictureStore;
    const services =
      yield* Effect.context<Effect.Services<ReturnType<typeof runPictureFileSweep>>>();
    // Not while old pictures are being moved to files: those are written
    // before any row names them.
    const runOnce = store.cleanup
      .withPermitsIfAvailable(1)(runPictureFileSweep())
      .pipe(
        Effect.provide(services),
        Effect.catchCause((cause) =>
          Effect.logWarning("picture file sweep failed", { cause: String(cause) }),
        ),
      );
    yield* Effect.forkScoped(
      Effect.sleep(INITIAL_DELAY).pipe(
        Effect.andThen(Effect.forever(runOnce.pipe(Effect.andThen(Effect.sleep(RUN_INTERVAL))))),
      ),
    );
    yield* Effect.forkScoped(
      engine.streamDomainEvents.pipe(
        Stream.filter(isPictureRowLoss),
        Stream.debounce(SETTLE_DELAY),
        Stream.runForEach(() => runOnce),
      ),
    );
  }),
);
