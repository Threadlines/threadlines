import * as NodeFs from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { ProjectionThreadActivityRepositoryLive } from "../persistence/Layers/ProjectionThreadActivities.ts";
import { layerConfig as SqlitePersistenceConfigured } from "../persistence/Layers/Sqlite.ts";
import { ProjectionThreadActivityRepository } from "../persistence/Services/ProjectionThreadActivities.ts";
import { screenshotPayload, testPng, toolStep } from "../testUtils/pictures.ts";
import {
  findPictureFile,
  picturesDirOf,
  pictureToStore,
  writePictureFile,
} from "./pictureFiles.ts";
import { runPictureFileSweep } from "./PictureFileSweep.ts";
import { PictureStore, PictureStoreLive } from "./PictureStore.ts";

const layer = ProjectionThreadActivityRepositoryLive.pipe(
  Layer.provideMerge(PictureStoreLive),
  Layer.provideMerge(SqlitePersistenceConfigured),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "picture-sweep-" })),
  Layer.provideMerge(NodeServices.layer),
);

const addThread = (threadId: string, state: { archived?: boolean; deleted?: boolean } = {}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = "2026-03-01T00:00:00.000Z";
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
        pending_approval_count, pending_user_input_count, has_actionable_proposed_plan,
        created_at, updated_at, archived_at, deleted_at
      )
      VALUES (
        ${threadId}, 'project', ${threadId}, '{"provider":"codex","model":"gpt-5-codex"}',
        'full-access', 'default', 0, 0, 0, ${at}, ${at},
        ${state.archived ? at : null}, ${state.deleted ? at : null}
      )
    `;
  });

/** Puts a picture in a file, as old as asked, and gives its id. */
const addPicture = (threadId: string, seed: number, ageHours = 2) =>
  Effect.gen(function* () {
    const { attachmentsDir } = yield* ServerConfig;
    const picture = pictureToStore(threadId, testPng(seed).toString("base64"))!;
    yield* Effect.promise(async () => {
      await writePictureFile(attachmentsDir, picture);
      const at = new Date(Date.now() - ageHours * 3_600_000);
      NodeFs.utimesSync((await findPictureFile(attachmentsDir, picture.ref.id))!, at, at);
    });
    return picture.ref.id;
  });

/** A step showing the picture, stored as the engine stores it. */
const addStep = (threadId: string, stepId: string, seed: number) =>
  Effect.gen(function* () {
    const store = yield* PictureStore;
    const activities = yield* ProjectionThreadActivityRepository;
    const step = toolStep(stepId, screenshotPayload(testPng(seed)));
    const prepared = store.prepare({
      type: "thread.activity.append",
      commandId: stepId as never,
      threadId: ThreadId.make(threadId),
      activity: step,
      createdAt: step.createdAt,
    })!;
    const { command } = yield* Effect.promise(() => prepared.ready);
    if (command.type !== "thread.activity.append") return;
    const { id, ...rest } = command.activity;
    yield* activities.upsert({ ...rest, activityId: id, threadId: ThreadId.make(threadId) });
    prepared.settle();
  });

const exists = (pictureId: string) =>
  Effect.gen(function* () {
    const { attachmentsDir } = yield* ServerConfig;
    return (yield* Effect.promise(() => findPictureFile(attachmentsDir, pictureId))) !== null;
  });

it.effect("removes only old files no step of a live thread shows", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { attachmentsDir } = yield* ServerConfig;
    yield* addThread("live");
    yield* addThread("archived", { archived: true });
    yield* addThread("deleted", { deleted: true });
    const shown = yield* addPicture("live", 1);
    const archived = yield* addPicture("archived", 1);
    const ofDeletedThread = yield* addPicture("deleted", 1);
    yield* addStep("live", "step-1", 1);
    yield* addStep("archived", "step-2", 1);
    yield* addStep("deleted", "step-3", 1);
    // Its media row is gone, but the step still shows it.
    const missedByIndex = yield* addPicture("live", 2);
    yield* addStep("live", "step-4", 2);
    yield* sql`DELETE FROM projection_thread_media WHERE source_id = 'step-4'`;
    // The turn that showed it was reverted.
    const reverted = yield* addPicture("live", 3);
    const fresh = yield* addPicture("live", 4, 0);
    // A database set aside after damage may still need it.
    const ofUnknownThread = yield* addPicture("unknown", 1);
    const halfWritten = NodePath.join(picturesDirOf(attachmentsDir), "live", "x.png.1.tmp");
    NodeFs.writeFileSync(halfWritten, "half");
    NodeFs.utimesSync(halfWritten, 0, 0);

    // What the steps above did counts as in use until a sweep has started since.
    assert.strictEqual(yield* runPictureFileSweep(), 3);

    assert.deepEqual(
      yield* Effect.all({
        shown: exists(shown),
        archived: exists(archived),
        missedByIndex: exists(missedByIndex),
        fresh: exists(fresh),
        ofUnknownThread: exists(ofUnknownThread),
        ofDeletedThread: exists(ofDeletedThread),
        reverted: exists(reverted),
      }),
      {
        shown: true,
        archived: true,
        missedByIndex: true,
        fresh: true,
        ofUnknownThread: true,
        ofDeletedThread: false,
        reverted: false,
      },
    );
    assert.isFalse(NodeFs.existsSync(halfWritten));
  }).pipe(Effect.provide(layer)),
);

it.effect("spares a picture a new step shows just before the delete", () =>
  Effect.gen(function* () {
    yield* addThread("live");
    const again = yield* addPicture("live", 1);
    const context = yield* Effect.context<Layer.Success<typeof layer>>();
    const removed = yield* runPictureFileSweep({
      beforeDelete: addStep("live", "step-1", 1).pipe(Effect.provide(context), Effect.orDie),
    });
    assert.strictEqual(removed, 0);
    assert.isTrue(yield* exists(again));
  }).pipe(Effect.provide(layer)),
);
