import * as NodeFs from "node:fs";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  type StorageMovePicturesInput,
  type StoragePictureMove,
  ThreadId,
} from "@threadlines/contracts";
import { inlineToolPictures, storedToolPictures } from "@threadlines/shared/chatMedia";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { ServerConfig } from "../config.ts";
import { ProjectionThreadActivityRepositoryLive } from "../persistence/Layers/ProjectionThreadActivities.ts";
import { layerConfig as SqlitePersistenceConfigured } from "../persistence/Layers/Sqlite.ts";
import { ProjectionThreadActivityRepository } from "../persistence/Services/ProjectionThreadActivities.ts";
import { generatedPicturePayload, screenshotPayload, testPng } from "../testUtils/pictures.ts";
import { readPictureFile } from "./pictureFiles.ts";
import {
  compactCommand,
  compactInDockerCommand,
  makePictureMove,
  type PictureMoveOptions,
} from "./PictureMove.ts";
import { readPictureMoveState, writePictureMoveState } from "./pictureMoveState.ts";
import { PictureWalkFailed } from "./pictureMoveWalk.ts";
import { walkPicturesHere } from "./pictureMoveWorker.ts";
import { PictureStoreLive } from "./PictureStore.ts";

const layer = ProjectionThreadActivityRepositoryLive.pipe(
  Layer.provideMerge(PictureStoreLive),
  Layer.provideMerge(SqlitePersistenceConfigured),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "picture-move-" })),
  Layer.provideMerge(NodeServices.layer),
);

const makeMove = (options: PictureMoveOptions = {}) =>
  makePictureMove({
    walk: walkPicturesHere,
    worthBytes: 1,
    readAvailableBytes: () => Promise.resolve(1e15),
    ...options,
  });

let requests = 0;
const press = (
  move: Effect.Success<ReturnType<typeof makePictureMove>>,
  action: StorageMovePicturesInput["action"],
  requestId = `request-${requests++}`,
) => move.request({ action, requestId });

/** As every database was before Dec 2026: it can't give space back while it is open. */
const makeOlderDatabase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe("PRAGMA auto_vacuum = NONE");
  yield* sql.unsafe("VACUUM");
  const [mode] = yield* sql<{ readonly auto_vacuum: number }>`PRAGMA auto_vacuum`;
  assert.strictEqual(mode?.auto_vacuum, 0);
});

const at = "2026-03-01T00:00:00.000Z";

const addThread = (threadId: string, deletedAt: string | null = null) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
        pending_approval_count, pending_user_input_count, has_actionable_proposed_plan,
        created_at, updated_at, deleted_at
      )
      VALUES (
        ${threadId}, 'project', ${threadId}, '{"provider":"codex","model":"gpt-5-codex"}',
        'full-access', 'default', 0, 0, 0, ${at}, ${at}, ${deletedAt}
      )
    `;
  });

const stepOf = (id: string, payload: unknown) => ({
  id: EventId.make(id),
  tone: "tool" as const,
  kind: "tool.completed",
  summary: "Tool",
  payload,
  turnId: null,
  createdAt: at,
});

/** A step as it was stored before pictures were files, and its event. */
const addOldStep = (
  threadId: string,
  id: string,
  payload: unknown,
  options: { readonly eventOnly?: boolean } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const activities = yield* ProjectionThreadActivityRepository;
    const { id: activityId, ...step } = stepOf(id, payload);
    if (!options.eventOnly) {
      yield* activities.upsert({ ...step, activityId, threadId: ThreadId.make(threadId) });
    }
    yield* sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
        actor_kind, payload_json, metadata_json
      )
      VALUES (
        ${`event-${id}`}, 'thread', ${threadId},
        (SELECT COUNT(*) FROM orchestration_events), 'thread.activity-appended', ${at},
        'provider', ${JSON.stringify({ threadId, activity: stepOf(id, payload) })}, '{}'
      )
    `;
  });

const payloadsOf = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const [step] = yield* sql<{ readonly payload: string }>`
      SELECT payload_json AS "payload" FROM projection_thread_activities WHERE activity_id = ${id}
    `;
    const [event] = yield* sql<{ readonly payload: string }>`
      SELECT payload_json AS "payload" FROM orchestration_events WHERE event_id = ${`event-${id}`}
    `;
    return {
      step: step ? (JSON.parse(step.payload) as Record<string, unknown>) : null,
      event: event
        ? (JSON.parse(event.payload) as { activity: { payload: Record<string, unknown> } }).activity
            .payload
        : null,
    };
  });

/** A payload with the bytes of its files back in it. */
const withFiles = (payload: Record<string, unknown> | null) =>
  Effect.gen(function* () {
    const { attachmentsDir } = yield* ServerConfig;
    const files = new Map<string, string>();
    for (const ref of storedToolPictures(payload)) {
      const bytes = yield* Effect.promise(() => readPictureFile(attachmentsDir, ref.id));
      if (bytes !== null) files.set(ref.id, bytes.toString("base64"));
    }
    return inlineToolPictures(payload, (ref) => files.get(ref.id) ?? null);
  });

const untilPhase = (
  move: Effect.Success<ReturnType<typeof makePictureMove>>,
  ...phases: ReadonlyArray<StoragePictureMove["phase"]>
) =>
  move.changes.pipe(
    Stream.filter((row) => row !== null && phases.includes(row.phase)),
    Stream.runHead,
  );

it.effect("moves every picture a live thread shows, and gives the same bytes back", () =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig;
    yield* makeOlderDatabase;
    yield* addThread("live");
    yield* addThread("gone", at);
    const shot = screenshotPayload(testPng(1), testPng(2));
    const drawn = generatedPicturePayload(testPng(3));
    const small = screenshotPayload(testPng(4, 2_000));
    const reverted = screenshotPayload(testPng(5));
    yield* addOldStep("live", "shot", shot);
    yield* addOldStep("live", "shot-again", shot);
    yield* addOldStep("live", "drawn", drawn);
    yield* addOldStep("live", "small", small);
    yield* addOldStep("live", "reverted", reverted, { eventOnly: true });
    yield* addOldStep("gone", "of-deleted-thread", shot);

    const move = yield* makeMove();
    yield* press(move, "start");
    const waiting = yield* untilPhase(move, "waiting");
    assert.match(
      (waiting._tag === "Some" && waiting.value?.command) || "",
      /^npx -y @threadlines\/server@\S+ compact-db --base-dir \S/,
    );

    for (const [id, original] of [
      ["shot", shot],
      ["shot-again", shot],
      ["drawn", drawn],
    ] as const) {
      const { step, event } = yield* payloadsOf(id);
      for (const payload of [step, event]) {
        assert.isBelow(JSON.stringify(payload).length, 2_000);
        assert.deepEqual(yield* withFiles(payload), original);
      }
    }
    assert.deepEqual(yield* payloadsOf("small"), { step: small, event: small } as never);
    // No step names its file, so the sweep would delete it.
    assert.deepEqual((yield* payloadsOf("reverted")).event, reverted);
    assert.deepEqual((yield* payloadsOf("of-deleted-thread")).step, shot);

    const state = yield* readPictureMoveState(stateDir);
    assert.strictEqual(state?.phase, "waiting");
    assert.strictEqual(state?.movedPictures, 3);

    // The page keeps what moved: the media rows follow the steps.
    const sql = yield* SqlClient.SqlClient;
    const kinds = yield* sql<{ readonly kind: string }>`
      SELECT json_extract(ref_json, '$.kind') AS "kind" FROM projection_thread_media
      WHERE source_id IN ('shot', 'drawn')
    `;
    assert.deepEqual(
      kinds.map((row) => row.kind),
      ["stored", "stored", "stored"],
    );
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("leaves a row alone that changed after it was read", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const activities = yield* ProjectionThreadActivityRepository;
    yield* addThread("live");
    const newer = screenshotPayload(testPng(2));
    yield* addOldStep("live", "changed", screenshotPayload(testPng(1)));
    yield* addOldStep("live", "reverted", screenshotPayload(testPng(3)));
    yield* addThread("other");
    const same = screenshotPayload(testPng(4));
    yield* addOldStep("live", "replaced", same);
    const kept = (yield* payloadsOf("reverted")).event;
    const move = yield* makeMove({
      walk: (request, offer) =>
        walkPicturesHere(request, (change) =>
          Effect.gen(function* () {
            if (change.table === "step" && change.rowid === 1) {
              yield* sql`
                UPDATE projection_thread_activities SET payload_json = ${JSON.stringify(newer)}
                WHERE activity_id = 'changed'
              `;
            }
            if (change.table === "step" && change.id === "replaced") {
              // A revert, and then another chat's step gets the number it had.
              yield* sql`DELETE FROM projection_thread_activities WHERE activity_id = 'replaced'`;
              yield* sql`DELETE FROM projection_thread_media WHERE source_id = 'replaced'`;
              yield* addOldStep("other", "took-its-place", same).pipe(
                Effect.provideService(SqlClient.SqlClient, sql),
                Effect.provideService(ProjectionThreadActivityRepository, activities),
              );
              const [row] = yield* sql<{ readonly rowid: number }>`
                SELECT rowid AS "rowid" FROM projection_thread_activities
                WHERE activity_id = 'took-its-place'
              `;
              assert.strictEqual(row?.rowid, change.rowid);
            }
            if (change.table === "event") {
              yield* sql`DELETE FROM projection_thread_activities WHERE activity_id = 'reverted'`;
              yield* sql`DELETE FROM projection_thread_media WHERE source_id = 'reverted'`;
            }
            yield* offer(change);
          }).pipe(
            Effect.catch((error) =>
              error._tag === "PictureWalkFailed" ? Effect.fail(error) : Effect.die(error),
            ),
          ),
        ),
    });
    yield* press(move, "start");
    const ended = yield* untilPhase(move, "done", "failed");
    assert.isTrue(ended._tag === "Some" && ended.value?.phase === "done");
    assert.deepEqual((yield* payloadsOf("changed")).step, newer as never);
    assert.deepEqual((yield* payloadsOf("took-its-place")).step, same);
    assert.deepEqual((yield* payloadsOf("reverted")).event, kept);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("stops when asked, and goes on after that or after a restart", () =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig;
    yield* addThread("live");
    yield* addOldStep("live", "first", screenshotPayload(testPng(1)));
    yield* addOldStep("live", "second", screenshotPayload(testPng(2)));
    const firstDone = yield* Deferred.make<void>();
    const move = yield* makeMove({
      walk: (request, offer) =>
        walkPicturesHere(request, (change) =>
          offer(change).pipe(
            Effect.andThen(Deferred.succeed(firstDone, undefined)),
            Effect.andThen(Effect.never),
          ),
        ),
    });
    yield* press(move, "start");
    yield* Deferred.await(firstDone);
    yield* press(move, "stop");
    const stopped = yield* untilPhase(move, "stopped");
    assert.strictEqual(stopped._tag === "Some" && stopped.value?.action?.label, "Continue");
    const moved = (payload: Record<string, unknown> | null) => storedToolPictures(payload).length;
    assert.strictEqual(moved((yield* payloadsOf("first")).step), 1);
    assert.strictEqual(moved((yield* payloadsOf("second")).step), 0);

    // As a server that closed in the middle leaves it.
    const state = (yield* readPictureMoveState(stateDir))!;
    yield* writePictureMoveState(stateDir, { ...state, phase: "moving" });
    const restarted = yield* makeMove();
    yield* TestClock.adjust("1 minute");
    yield* untilPhase(restarted, "done");
    assert.strictEqual(moved((yield* payloadsOf("second")).step), 1);
    assert.strictEqual((yield* readPictureMoveState(stateDir))?.movedPictures, 2);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("doesn't start without the free space the whole job needs", () =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig;
    yield* addThread("live");
    yield* addOldStep("live", "shot", screenshotPayload(testPng(1)));
    const move = yield* makeMove({ readAvailableBytes: () => Promise.resolve(1_000) });
    const refused = yield* press(move, "start").pipe(Effect.flip);
    assert.match(refused.message, /more free space/);
    assert.isFalse(NodeFs.existsSync(`${stateDir}/picture-move.json`));
    assert.strictEqual(storedToolPictures((yield* payloadsOf("shot")).step).length, 0);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("gives the space back by itself when the database can", () =>
  Effect.gen(function* () {
    const { stateDir, dbPath } = yield* ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    yield* addThread("live");
    for (let index = 0; index < 20; index += 1) {
      yield* addOldStep("live", `shot-${index}`, screenshotPayload(testPng(index, 200_000)));
    }
    yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
    const sizeBefore = NodeFs.statSync(dbPath).size;

    const move = yield* makeMove();
    yield* move.refresh;
    const ready = yield* untilPhase(move, "ready");
    assert.notMatch(
      (ready._tag === "Some" && ready.value?.action?.confirm?.text) || "",
      /restart threadlines|command/i,
    );
    yield* press(move, "start");
    const done = yield* untilPhase(move, "done", "failed", "waiting");
    assert.isTrue(done._tag === "Some" && done.value?.phase === "done");
    assert.isAbove((done._tag === "Some" && done.value?.bytes) || 0, 4_000_000);

    const [free] = yield* sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`;
    assert.strictEqual(free?.freelist_count, 0);
    yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
    assert.isBelow(NodeFs.statSync(dbPath).size, sizeBefore / 4);
    const state = yield* readPictureMoveState(stateDir);
    assert.strictEqual(state?.phase, "done");
    assert.isBelow(state?.databaseBytesAfter ?? Infinity, state?.databaseBytesBefore ?? 0);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("doesn't go on after a restart when the disk has filled up", () =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig;
    yield* addThread("live");
    yield* addOldStep("live", "shot", screenshotPayload(testPng(1)));
    yield* writePictureMoveState(stateDir, {
      version: 1,
      phase: "moving",
      startedAt: at,
      updatedAt: at,
      movedPictures: 0,
      movedBytes: 0,
    });
    // Room for the picture, but not for what must stay free beside it.
    const move = yield* makeMove({ readAvailableBytes: () => Promise.resolve(400_000_000) });
    yield* TestClock.adjust("1 minute");
    const failed = yield* untilPhase(move, "failed", "done");
    assert.isTrue(failed._tag === "Some" && failed.value?.phase === "failed");
    assert.strictEqual(storedToolPictures((yield* payloadsOf("shot")).step).length, 0);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps a stop, whatever was being saved, and a start that is sent twice", () =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig;
    yield* addThread("live");
    yield* addOldStep("live", "first", screenshotPayload(testPng(1)));
    yield* addOldStep("live", "second", screenshotPayload(testPng(2)));
    const saving = yield* Deferred.make<void>();
    let finishSaving = () => {};
    const slowDisk = new Promise<void>((resolve) => (finishSaving = resolve));
    let walks = 0;
    // The first save of how far it is comes a second into the clock.
    yield* TestClock.adjust("1 minute");
    const move = yield* makeMove({
      walk: (request, offer) => {
        walks += 1;
        return walkPicturesHere(request, (change) => offer(change)).pipe(
          Effect.andThen(Effect.never),
        );
      },
      writeState: (dir, state) =>
        state.phase === "moving" && state.movedPictures > 0
          ? Deferred.succeed(saving, undefined).pipe(
              Effect.andThen(
                Effect.tryPromise(async () => {
                  await slowDisk;
                  await Effect.runPromise(writePictureMoveState(dir, state));
                }),
              ),
            )
          : writePictureMoveState(dir, state),
    });
    yield* press(move, "start", "pressed-once");
    yield* Deferred.await(saving);
    const stopping = yield* Effect.forkChild(press(move, "stop"));
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)));
    finishSaving();
    yield* Fiber.join(stopping);
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)));
    assert.strictEqual((yield* readPictureMoveState(stateDir))?.phase, "stopped");

    // The page lost its connection before it heard that this one had worked.
    yield* press(move, "start", "pressed-once");
    assert.strictEqual((yield* readPictureMoveState(stateDir))?.phase, "stopped");
    assert.strictEqual(walks, 1);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("shows a move that started while another page was still looking", () =>
  Effect.gen(function* () {
    yield* addThread("live");
    yield* addOldStep("live", "shot", screenshotPayload(testPng(1)));
    const looking = yield* Deferred.make<void>();
    let finishLooking = () => {};
    const slowLook = new Promise<void>((resolve) => (finishLooking = resolve));
    let looks = 0;
    const move = yield* makeMove({
      walk: () => Effect.never,
      readAvailableBytes: async () => {
        looks += 1;
        if (looks === 1) {
          Effect.runSync(Deferred.succeed(looking, undefined));
          await slowLook;
        }
        return 1e15;
      },
    });
    const refreshing = yield* Effect.forkChild(move.refresh);
    yield* Deferred.await(looking);
    const starting = yield* Effect.forkChild(press(move, "start"));
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)));
    finishLooking();
    yield* Fiber.join(refreshing);
    yield* Fiber.join(starting);
    const now = yield* Stream.runHead(move.changes);
    assert.strictEqual(now._tag === "Some" && now.value?.phase, "moving");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("says it failed even when the disk is too full to save that", () =>
  Effect.gen(function* () {
    yield* addThread("live");
    yield* addOldStep("live", "shot", screenshotPayload(testPng(1)));
    const move = yield* makeMove({
      walk: () => Effect.fail(new PictureWalkFailed({ kind: "disk-full", detail: "ENOSPC" })),
      writeState: (dir, state) =>
        state.phase === "failed"
          ? Effect.tryPromise(() => Promise.reject(new Error("ENOSPC")))
          : writePictureMoveState(dir, state),
    });
    yield* press(move, "start");
    const failed = yield* untilPhase(move, "failed");
    assert.strictEqual(failed._tag === "Some" && failed.value?.action?.label, "Try again");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it("names the folder in the command when it isn't the usual one", () => {
  const usual = compactCommand(NodePath.join(NodeOs.homedir(), ".threadlines"));
  assert.match(usual, /^npx -y @threadlines\/server@\S+ compact-db$/);
  assert.strictEqual(compactCommand("/data", "linux"), `${usual} --base-dir /data`);
  assert.strictEqual(
    compactCommand("/mnt/Kim's data", "linux"),
    `${usual} --base-dir '/mnt/Kim'\\''s data'`,
  );
  assert.strictEqual(compactCommand("D:\\My data", "win32"), `${usual} --base-dir "D:\\My data"`);
});

it("shrinks from a second container in Docker, and starts the first one again", () => {
  const home = NodePath.join(NodeOs.homedir(), ".threadlines");
  const id = "8788b602226a";
  const mounts = `154 144 254:1 /var/lib/docker/containers/${id}${"0".repeat(52)}/hostname /etc/hostname rw - ext4 /dev/vda1 rw`;
  assert.strictEqual(
    compactInDockerCommand(mounts, home),
    `docker stop ${id} && docker run --rm --volumes-from ${id} "$(docker inspect --format '{{.Image}}' ${id})" compact-db; docker start ${id}`,
  );
  // Without an id it names no container, so it can't stop the wrong one.
  assert.match(
    compactInDockerCommand("", "/data"),
    /^docker stop YOUR_CONTAINER && .* compact-db --base-dir \/data; docker start YOUR_CONTAINER$/,
  );
});
