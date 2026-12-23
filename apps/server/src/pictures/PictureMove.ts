/**
 * Shrinks the database of someone who used Threadlines before pictures were
 * files: moves the old ones out while the server runs, then gives the space
 * back. A newer database can do that while it is open. An older one can't, so
 * that is left to the next start, which compacts it (compactAtStart.ts), or to
 * `threadlines compact-db`. See docs/design/picture-storage.md.
 *
 * It starts only when the user asks. Until the space comes back the disk is
 * fuller than before, so nothing here may run on its own.
 *
 * @module PictureMove
 */
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import {
  StorageError,
  type StorageMovePicturesInput,
  type StoragePictureMove,
} from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberHandle from "effect/FiberHandle";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import packageJson from "../../package.json" with { type: "json" };
import { readAvailableDiskBytes, vacuumSpace } from "../cli/compactDb.ts";
import { ServerConfig } from "../config.ts";
import { threadMediaBackfillPending } from "../media/ThreadMediaBackfill.ts";
import { readDatabasePageStats } from "../persistence/Layers/StorageMaintenance.ts";
import { INCREMENTAL_AUTO_VACUUM, makeReclaimFreePages } from "../persistence/reclaimFreePages.ts";
import { replaceThreadMedia, threadMediaForActivity } from "../persistence/threadMedia.ts";
import { formatBytes } from "../storage/catalog/source.ts";
import { compactsAtStart } from "./compactAtStart.ts";
import { PICTURE_FILE_MIN_BYTES } from "./pictureFiles.ts";
import { payloadHash, PictureWalkFailed, type PictureRowChange } from "./pictureMoveWalk.ts";
import {
  readPictureMoveState,
  writePictureMoveState,
  type PictureMoveState,
} from "./pictureMoveState.ts";
import { walkPicturesInWorker, type WalkPictures } from "./pictureMoveWorker.ts";
import { PictureStore } from "./PictureStore.ts";

/** Below this it isn't worth a longer start. */
const WORTH_BYTES = 500_000_000;
/** A move a restart cut short goes on once the start has settled down. */
const RESUME_AFTER = "30 seconds";
const PROGRESS_EVERY_MS = 1_000;
const SPACE_CHECK_EVERY = 200;
/** Free space on top of what the job needs, because other programs use the disk too. */
const SPARE_BYTES = 1_000_000_000;
/** It stops when less than this is left of that. */
const LEAST_SPARE_BYTES = 500_000_000;
/** Between two rounds of giving pages back, about 64 MB each. */
const GIVE_BACK_PAUSE = "25 millis";
/** Requests to remember, for one that is sent again after a lost connection. */
const REMEMBERED_REQUESTS = 50;
/** How long the page says what came free. */
const SHOW_DONE_MS = 24 * 60 * 60_000;
/**
 * Checking and compacting 15 GB took up to 3 minutes on a Mac. On a Windows PC
 * 3.6 GB took 2 minutes.
 */
const COMPACTED_PER_MINUTE = process.platform === "win32" ? 2_000_000_000 : 5_000_000_000;

export interface PictureMoveShape {
  /** What the Storage page shows now, then each change. Null for no row. */
  readonly changes: Stream.Stream<StoragePictureMove | null>;
  /** Looks again at what could come free. */
  readonly refresh: Effect.Effect<void>;
  /** Starts or stops it. A request sent twice counts once. */
  readonly request: (input: StorageMovePicturesInput) => Effect.Effect<void, StorageError>;
}

export class PictureMove extends Context.Service<PictureMove, PictureMoveShape>()(
  "threadlines/pictures/PictureMove",
) {}

export interface PictureMoveOptions {
  readonly walk?: WalkPictures;
  readonly worthBytes?: number;
  readonly readAvailableBytes?: (directory: string) => Promise<number>;
  readonly writeState?: typeof writePictureMoveState;
}

const compactDbArguments = (baseDir: string, platform: NodeJS.Platform) => {
  if (baseDir === NodePath.join(NodeOs.homedir(), ".threadlines")) return "compact-db";
  if (/^[\w./:\\-]+$/u.test(baseDir)) return `compact-db --base-dir ${baseDir}`;
  return `compact-db --base-dir ${
    platform === "win32" ? `"${baseDir}"` : `'${baseDir.replaceAll("'", `'\\''`)}'`
  }`;
};

/**
 * Compacts this server's database, typed on its computer. It names the version,
 * because the server may have come from `npx` and left no command behind.
 */
export const compactCommand = (baseDir: string, platform: NodeJS.Platform = process.platform) =>
  `npx -y @threadlines/server@${packageJson.version} ${compactDbArguments(baseDir, platform)}`;

/**
 * The same for a server in our Docker image. Its container stops with it, so a
 * second one of the same image does the work on the first one's volumes. One
 * line does it all, because this page is gone while the server is stopped.
 *
 * The files Docker mounts into a container name its id. The hostname often is
 * the id too, but people change that. Without an id the user fills in the name:
 * a guess could stop another container.
 */
export const compactInDockerCommand = (mountinfo: string, baseDir: string) => {
  const id = /\/containers\/([0-9a-f]{12})[0-9a-f]{52}\//u.exec(mountinfo)?.[1];
  const container = id ?? "YOUR_CONTAINER";
  return [
    `docker stop ${container} &&`,
    `docker run --rm --volumes-from ${container}`,
    `"$(docker inspect --format '{{.Image}}' ${container})"`,
    `${compactDbArguments(baseDir, "linux")};`,
    `docker start ${container}`,
  ].join(" ");
};

export const makePictureMove = (options: PictureMoveOptions = {}) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const store = yield* PictureStore;
    const walk = options.walk ?? walkPicturesInWorker;
    const readAvailableBytes = options.readAvailableBytes ?? readAvailableDiskBytes;
    const writeState = options.writeState ?? writePictureMoveState;
    const reclaimFreePages = yield* makeReclaimFreePages;
    const restartCompacts = compactsAtStart(config);
    // docker/Dockerfile sets this.
    const dockerCommand =
      process.env.THREADLINES_DOCKER_IMAGE === "1"
        ? compactInDockerCommand(
            yield* Effect.promise(() =>
              NodeFs.readFile("/proc/self/mountinfo", "utf8").catch(() => ""),
            ),
            config.baseDir,
          )
        : null;
    const running = yield* FiberHandle.make<void, never>();
    const lock = yield* Semaphore.make(1);
    const shown = yield* SubscriptionRef.make<StoragePictureMove | null>(null);

    // ----- what there is to gain ---------------------------------------------------

    /** The pictures steps still hold. A call's rows repeat them, and share a file. */
    const measure = Effect.gen(function* () {
      const [found] = yield* sql<{
        readonly pictures: number;
        readonly rowBytes: number | null;
        readonly fileBytes: number | null;
      }>`
        SELECT COUNT(*) AS "pictures", SUM(bytes * copies) AS "rowBytes", SUM(bytes) AS "fileBytes"
        FROM (
          SELECT COUNT(*) AS copies, MAX(json_extract(media.ref_json, '$.size')) AS bytes
          FROM projection_thread_media AS media
          INNER JOIN projection_threads AS threads
            ON threads.thread_id = media.thread_id AND threads.deleted_at IS NULL
          WHERE media.source_kind = 'activity'
            AND json_extract(media.ref_json, '$.kind') = 'inline'
            AND json_extract(media.ref_json, '$.size') >= ${PICTURE_FILE_MIN_BYTES}
          GROUP BY media.thread_id, json_extract(media.ref_json, '$.call'),
            json_extract(media.ref_json, '$.index')
        )
      `;
      const pages = yield* readDatabasePageStats;
      return {
        ...pages,
        /** The database gives space back while it is open. */
        givesBack: pages.autoVacuumMode === INCREMENTAL_AUTO_VACUUM,
        pictures: found?.pictures ?? 0,
        fileBytes: found?.fileBytes ?? 0,
        /** As base64, which is how they are stored. */
        inRowBytes: Math.ceil(((found?.rowBytes ?? 0) * 4) / 3),
      };
    }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    type Measured = Effect.Success<typeof measure>;

    /** The free space the whole job needs, and how much of it is missing. */
    const checkSpace = (measured: Measured, spareBytes = SPARE_BYTES) =>
      Effect.gen(function* () {
        const compaction = measured.givesBack
          ? null
          : yield* vacuumSpace(config.dbPath, {
              databaseBytes: measured.databaseBytes,
              reusableBytes: Math.min(
                measured.databaseBytes,
                measured.reusableBytes + measured.inRowBytes,
              ),
            });
        // With every picture out of a database that gives space back, going on only frees some.
        const onlyFrees = measured.givesBack && measured.fileBytes === 0;
        const requiredBytes = onlyFrees
          ? 0
          : measured.fileBytes + (compaction?.requiredFreeBytes ?? 0) + spareBytes;
        const missing = (directory: string, required: number) =>
          Effect.tryPromise(() => readAvailableBytes(directory)).pipe(
            Effect.map((available) => Math.max(0, required - available)),
          );
        const missingBytes = yield* missing(
          compaction?.dbDirectory ?? NodePath.dirname(config.dbPath),
          requiredBytes,
        );
        const missingTempBytes =
          compaction === null || compaction.sharedVolume
            ? 0
            : yield* missing(compaction.tempDirectory, compaction.requiredTempBytes);
        return {
          requiredBytes,
          problem:
            missingBytes > 0
              ? `The drive needs ${formatBytes(missingBytes)} more free space.`
              : missingTempBytes > 0
                ? `The drive for temporary files needs ${formatBytes(missingTempBytes)} more free space.`
                : null,
        };
      });

    // ----- what the page shows -----------------------------------------------------

    const describe = (state: PictureMoveState | null): Effect.Effect<StoragePictureMove | null> =>
      Effect.gen(function* () {
        const isOver =
          state === null ||
          (state.phase === "done" &&
            (yield* DateTime.now).epochMilliseconds - Date.parse(state.updatedAt) > SHOW_DONE_MS);
        // Until older chats are looked through, nobody knows what they hold.
        if (isOver && (yield* threadMediaBackfillPending(sql))) return null;
        const title = "Threadlines database";
        if (!isOver && state.phase === "done") {
          const { databaseBytesBefore: before, databaseBytesAfter: after } = state;
          return {
            phase: "done",
            title,
            detail: "Pictures from old chats are in files now.",
            bytes:
              before === undefined || after === undefined
                ? null
                : Math.max(0, before - after - state.movedBytes),
          } satisfies StoragePictureMove;
        }

        const measured = yield* measure;
        const minutes = Math.max(1, Math.round(measured.databaseBytes / COMPACTED_PER_MINUTE));
        const aboutMinutes = minutes === 1 ? "about a minute" : `about ${minutes} minutes`;
        // Copies in the event log aren't counted, so more may come free.
        const gain =
          measured.inRowBytes -
          measured.fileBytes +
          (isOver ? measured.strandedBytes : measured.reusableBytes - state.movedBytes);
        const bytes = gain > 0 ? gain : null;
        if (!isOver && state.phase === "moving" && givingBack) {
          return {
            phase: "moving",
            title,
            detail: "The pictures are in files now. Threadlines is freeing the space.",
            bytes,
          } satisfies StoragePictureMove;
        }
        if (!isOver && state.phase === "moving") {
          return {
            phase: "moving",
            title,
            detail: "Threadlines is moving pictures to files. You can keep working.",
            bytes,
            progress: {
              done: state.movedPictures,
              total: state.movedPictures + measured.pictures,
            },
          } satisfies StoragePictureMove;
        }
        if (!isOver && state.phase === "waiting") {
          return {
            phase: "waiting",
            title,
            detail: restartCompacts
              ? `The pictures are in files now. Restart Threadlines to get the space back. Restarting takes ${aboutMinutes} longer.`
              : dockerCommand !== null
                ? `The pictures are in files now. To get the space back, run this command on the Docker host, not in Threadlines. It stops the container, shrinks the database and starts the container again. That takes ${aboutMinutes}.`
                : `The pictures are in files now. To get the space back, stop the Threadlines server and run this command on the same computer. It takes ${aboutMinutes}.`,
            bytes,
            ...(restartCompacts
              ? {}
              : { command: dockerCommand ?? compactCommand(config.baseDir) }),
          } satisfies StoragePictureMove;
        }

        if (isOver && gain < (options.worthBytes ?? WORTH_BYTES)) return null;
        const { requiredBytes, problem } = yield* checkSpace(measured);
        const blocked = problem === null ? {} : { blocked: problem };
        if (isOver) {
          return {
            phase: "ready",
            title,
            detail:
              "The database holds pictures from old chats. Moving them to files shrinks it. No picture is lost.",
            bytes,
            action: {
              label: "Shrink",
              confirm: {
                title: "Shrink the Threadlines database?",
                text: [
                  "Threadlines moves pictures from old chats to files while you keep working.",
                  ...(measured.givesBack
                    ? ["The space only comes back at the end."]
                    : [
                        restartCompacts
                          ? `Then restart Threadlines to get the space back. Restarting takes ${aboutMinutes} longer.`
                          : dockerCommand !== null
                            ? `Then run the command this row will show to get the space back. It stops the container for ${aboutMinutes}.`
                            : `Then stop the Threadlines server and run the command this row will show to get the space back. That takes ${aboutMinutes}.`,
                      ]),
                  `The drive gets fuller before that, so this needs ${formatBytes(requiredBytes)} of free space.`,
                ].join(" "),
              },
            },
            ...blocked,
          } satisfies StoragePictureMove;
        }
        const phase =
          state.phase === "stopped" || state.phase === "failed" ? state.phase : "interrupted";
        return {
          phase,
          title,
          detail:
            phase === "stopped"
              ? "Shrinking was stopped before it finished. The space only comes back at the end."
              : phase === "failed"
                ? (state.reason ?? "The database could not be shrunk.")
                : "Threadlines closed before shrinking finished. Nothing is lost.",
          bytes,
          action: { label: phase === "stopped" ? "Continue" : "Try again" },
          ...blocked,
        } satisfies StoragePictureMove;
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("could not tell what shrinking the database would free", {
            cause: Cause.pretty(cause),
          }).pipe(Effect.as(null)),
        ),
      );

    let state = yield* readPictureMoveState(config.stateDir);
    /** The pictures are out, and the open database is returning their pages. */
    let givingBack = false;
    // One at a time: one that began before a change must not end after it.
    const showing = yield* Semaphore.make(1);
    const show = showing.withPermits(1)(
      Effect.suspend(() => describe(state)).pipe(
        Effect.flatMap((next) => SubscriptionRef.set(shown, next)),
      ),
    );

    /**
     * The page shows the change even when the disk is too full to keep it. A
     * write is always waited for: a late one would undo what was saved next.
     */
    const save = (change: Omit<Partial<PictureMoveState>, "version" | "updatedAt">) =>
      Effect.gen(function* () {
        const at = DateTime.formatIso(yield* DateTime.now);
        const { reason: _reason, ...kept } = state ?? {
          version: 1 as const,
          phase: "moving" as const,
          startedAt: at,
          movedPictures: 0,
          movedBytes: 0,
        };
        const next = { ...kept, updatedAt: at, ...change } satisfies PictureMoveState;
        state = next;
        yield* writeState(config.stateDir, next);
      }).pipe(Effect.uninterruptible);

    // ----- moving ------------------------------------------------------------------

    /** Puts one row's references in place of its bytes, unless the row changed meanwhile. */
    const apply = (change: PictureRowChange) =>
      sql.withTransaction(
        Effect.gen(function* () {
          if (change.table === "step") {
            const [row] = yield* sql<{
              readonly activityId: string;
              readonly threadId: string;
              readonly turnId: string | null;
              readonly kind: string;
              readonly payload: Uint8Array;
              readonly createdAt: string;
              readonly eventSequence: number | null;
            }>`
              SELECT
                activity_id AS "activityId",
                thread_id AS "threadId",
                turn_id AS "turnId",
                kind,
                CAST(payload_json AS BLOB) AS "payload",
                created_at AS "createdAt",
                event_sequence AS "eventSequence"
              FROM projection_thread_activities
              WHERE rowid = ${change.rowid}
                AND activity_id = ${change.id}
                AND thread_id = ${change.threadId}
            `;
            if (row === undefined || payloadHash(row.payload) !== change.payloadHash) return;
            yield* sql`
              UPDATE projection_thread_activities
              SET payload_json = ${change.nextPayload}
              WHERE rowid = ${change.rowid}
            `;
            yield* replaceThreadMedia(
              sql,
              row.activityId,
              threadMediaForActivity({ ...row, payload: JSON.parse(change.nextPayload) }),
            );
            return;
          }
          const [row] = yield* sql<{ readonly payload: Uint8Array }>`
            SELECT CAST(payload_json AS BLOB) AS "payload"
            FROM orchestration_events
            WHERE sequence = ${change.rowid}
              AND event_id = ${change.id}
              AND stream_id = ${change.threadId}
          `;
          if (row === undefined || payloadHash(row.payload) !== change.payloadHash) return;
          // A revert since the row was read may have taken the step that keeps the file.
          for (const id of change.pictureIds) {
            const [step] = yield* sql`
              SELECT 1 FROM projection_thread_media
              WHERE thread_id = ${change.threadId}
                AND source_kind = 'activity'
                AND json_extract(ref_json, '$.id') = ${id}
              LIMIT 1
            `;
            if (step === undefined) return;
          }
          yield* sql`
            UPDATE orchestration_events
            SET payload_json = ${change.nextPayload}
            WHERE sequence = ${change.rowid}
          `;
        }),
      );

    const requireSpace = Effect.gen(function* () {
      const { problem } = yield* checkSpace(yield* measure, LEAST_SPARE_BYTES);
      if (problem !== null) {
        return yield* new PictureWalkFailed({ kind: "disk-full", detail: problem });
      }
    });

    /** In rounds, because each one holds the server for a moment. */
    const giveSpaceBack = Effect.gen(function* () {
      for (;;) {
        const { reclaimedPages } = yield* reclaimFreePages(
          INCREMENTAL_AUTO_VACUUM,
          Number.POSITIVE_INFINITY,
        ).pipe(Effect.uninterruptible);
        const { reusableBytes, databaseBytes } = yield* readDatabasePageStats.pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
        );
        if (reclaimedPages === 0 || reusableBytes === 0) return databaseBytes;
        yield* Effect.sleep(GIVE_BACK_PAUSE);
      }
    });

    const move = Effect.gen(function* () {
      // A resumed move may find the disk fuller than the one that started it.
      yield* requireSpace;
      let changes = 0;
      let notedAt = 0;
      const offer = (change: PictureRowChange) =>
        Effect.gen(function* () {
          yield* apply(change);
          if (state === null) return;
          state = {
            ...state,
            movedPictures: state.movedPictures + change.files,
            movedBytes: state.movedBytes + change.fileBytes,
          };
          changes += 1;
          if (changes % SPACE_CHECK_EVERY === 0) yield* requireSpace;
          const now = (yield* DateTime.now).epochMilliseconds;
          if (now - notedAt < PROGRESS_EVERY_MS) return;
          notedAt = now;
          // Only the count: a restart goes over every row again anyway.
          yield* save({}).pipe(Effect.ignore);
          yield* SubscriptionRef.update(shown, (row) =>
            row?.progress === undefined || state === null
              ? row
              : {
                  ...row,
                  progress: {
                    done: state.movedPictures,
                    total: Math.max(row.progress.total, state.movedPictures),
                  },
                },
          );
        }).pipe(
          Effect.mapError((error) =>
            error instanceof PictureWalkFailed
              ? error
              : new PictureWalkFailed({ kind: "other", detail: String(error) }),
          ),
        );
      yield* walk({ dbPath: config.dbPath, attachmentsDir: config.attachmentsDir }, offer).pipe(
        store.cleanup.withPermits(1),
      );
      if ((yield* measure).givesBack) {
        givingBack = true;
        yield* show;
        yield* save({ phase: "done", databaseBytesAfter: yield* giveSpaceBack });
      } else {
        yield* save({ phase: "waiting" });
      }
      yield* Effect.logInfo("moved old pictures out of the database", {
        pictures: state?.movedPictures,
        bytes: state?.movedBytes,
      });
    }).pipe(
      // Not a stop. A bug in here must not leave the page counting forever.
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
        const error = Cause.squash(cause);
        return Effect.logWarning("moving old pictures out of the database failed", {
          cause: Cause.pretty(cause),
        }).pipe(
          Effect.andThen(
            save({
              phase: "failed",
              reason:
                error instanceof PictureWalkFailed && error.kind === "disk-full"
                  ? "There was not enough free space to finish. No picture is lost."
                  : "Something went wrong while moving pictures. No picture is lost.",
            }),
          ),
          Effect.ignore,
        );
      }),
      Effect.ensuring(Effect.sync(() => (givingBack = false))),
      Effect.andThen(show),
    );

    const isRunning = FiberHandle.get(running).pipe(
      Effect.map((fiber) => fiber._tag === "Some" && fiber.value.pollUnsafe() === undefined),
    );

    const start = Effect.gen(function* () {
      if (yield* isRunning) return;
      const before = yield* describe(state);
      const refuse = (message: string) => new StorageError({ code: "failed", message });
      if (before === null || before.action === undefined) {
        yield* show;
        return yield* refuse("There is nothing to shrink right now.");
      }
      if (before.blocked !== undefined) return yield* refuse(before.blocked);
      const previous = state;
      if (before.phase === "ready") state = null;
      const { databaseBytes } = yield* readDatabasePageStats.pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      yield* save({
        phase: "moving",
        databaseBytesBefore: state?.databaseBytesBefore ?? databaseBytes,
      }).pipe(Effect.tapError(() => Effect.sync(() => (state = previous))));
      yield* show;
      yield* FiberHandle.run(running, move);
    }).pipe(
      Effect.catchTag(["SqlError", "UnknownError", "NoSuchElementError"], () =>
        Effect.fail(
          new StorageError({
            code: "failed",
            message: "Something went wrong before shrinking started. Try again.",
          }),
        ),
      ),
    );

    const stop = Effect.gen(function* () {
      yield* FiberHandle.clear(running);
      if (state?.phase === "moving") yield* save({ phase: "stopped" }).pipe(Effect.ignore);
      yield* show;
    });

    const handled: Array<string> = [];
    const request: PictureMoveShape["request"] = ({ action, requestId }) =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          // It came through the first time. Someone may have pressed the other button since.
          if (handled.includes(requestId)) return;
          yield* action === "start" ? start : stop;
          handled.push(requestId);
          if (handled.length > REMEMBERED_REQUESTS) handled.shift();
        }).pipe(Effect.uninterruptible),
      );

    if (state?.phase === "moving") {
      yield* FiberHandle.run(running, Effect.sleep(RESUME_AFTER).pipe(Effect.andThen(move)));
    }

    return PictureMove.of({
      changes: SubscriptionRef.changes(shown),
      refresh: show,
      request,
    });
  });

export const PictureMoveLive = Layer.effect(PictureMove, makePictureMove());
