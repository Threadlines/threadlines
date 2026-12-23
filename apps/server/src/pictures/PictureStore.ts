/**
 * Moves the pictures of new tool steps into files, and puts them back into
 * steps sent to a client that can't load them by reference
 * (docs/design/picture-storage.md).
 *
 * The engine has every command that writes tool steps pass through
 * `prepare`, so no step reaches the database with a big picture in it. A
 * picture that can't be written stays in its step, as before there were files.
 *
 * It also knows which files are in use right now, for the sweep: the same
 * picture can come back after its last step is gone, and its file must not be
 * deleted between the check that finds it and the commit that names it.
 *
 * @module PictureStore
 */
import type {
  OrchestrationCommand,
  OrchestrationEvent,
  OrchestrationThreadActivity,
} from "@threadlines/contracts";
import {
  dropStoredToolPictures,
  inlineToolPictures,
  storedToolPictures,
  storeToolPictures,
} from "@threadlines/shared/chatMedia";
import { parsePictureId } from "@threadlines/shared/storedPictures";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";
import { ServerConfig } from "../config.ts";
import {
  pictureToStore,
  readPictureFile,
  writePictureFile,
  type PictureToStore,
} from "./pictureFiles.ts";

/** Every command waits in one line, so a disk that hangs can't hold it longer. */
const WRITE_TIMEOUT_MS = 2_000;
const READ_CONCURRENCY = 8;

/** A command whose pictures are on their way to files. */
export interface PreparedCommand {
  /** The command to run, once its files are on disk. Never rejects. */
  readonly ready: Promise<{
    readonly command: OrchestrationCommand;
    /** Why a picture stayed in its step. */
    readonly failure?: unknown;
  }>;
  /** Call once the command has committed or failed. */
  readonly settle: () => void;
}

export interface PictureStoreShape {
  /**
   * Starts writing the command's pictures and returns at once, so the caller
   * can put the command in line without losing its place. Null when there is
   * nothing to do.
   */
  readonly prepare: (command: OrchestrationCommand) => PreparedCommand | null;
  /** The steps with their pictures' bytes back in place, for an older client. */
  readonly withBytes: <A extends { readonly payload: unknown }>(
    activities: ReadonlyArray<A>,
  ) => Effect.Effect<ReadonlyArray<A>>;
  readonly eventWithBytes: (event: OrchestrationEvent) => Effect.Effect<OrchestrationEvent>;
  readonly read: (pictureId: string) => Effect.Effect<Buffer | null>;
  /** Marks a picture as in use; the returned function ends that. */
  readonly use: (pictureId: string) => () => void;
  /**
   * Whether a picture is in use, or was since the last `beginSweep`. Ask in
   * the same step as the delete.
   */
  readonly inUse: (pictureId: string) => boolean;
  /** Call before reading which pictures the database names. */
  readonly beginSweep: () => void;
  /** Held by the sweep for a run, and by the move of old pictures throughout. */
  readonly cleanup: Semaphore.Semaphore;
}

export class PictureStore extends Context.Service<PictureStore, PictureStoreShape>()(
  "threadlines/pictures/PictureStore",
) {}

const asPayload = (payload: unknown) =>
  payload !== null && typeof payload === "object" && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : null;

export const makePictureStore = (attachmentsDir: string, writeTimeoutMs = WRITE_TIMEOUT_MS) =>
  Effect.gen(function* () {
    const cleanup = yield* Semaphore.make(1);
    const writing = new Map<string, number>();
    const usedSinceSweep = new Set<string>();

    const use: PictureStoreShape["use"] = (id) => {
      writing.set(id, (writing.get(id) ?? 0) + 1);
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        usedSinceSweep.add(id);
        const left = (writing.get(id) ?? 1) - 1;
        if (left > 0) writing.set(id, left);
        else writing.delete(id);
      };
    };

    /** One step, with its big pictures as references, and the files those need. */
    const prepareActivity = (
      activity: OrchestrationThreadActivity,
      threadFolder: string,
      imported: boolean,
    ) => {
      const payload = asPayload(activity.payload);
      if (payload === null || !activity.kind.startsWith("tool.")) return null;
      // Only this server writes references, and only for the thread's own files.
      const own = dropStoredToolPictures(
        payload,
        (ref) => imported || parsePictureId(ref.id)?.threadFolder !== threadFolder,
      );
      const pictures = new Map<string, PictureToStore>();
      const stored = storeToolPictures(own, (base64) => {
        const picture = pictureToStore(threadFolder, base64);
        if (picture === null) return null;
        pictures.set(picture.ref.id, picture);
        return picture.ref;
      });
      // One it already names must not be swept before the step is saved.
      const kept = storedToolPictures(own).map((ref) => ref.id);
      if (stored === payload && kept.length === 0) return null;
      return {
        withFiles: stored === payload ? activity : { ...activity, payload: stored },
        withBytes: own === payload ? activity : { ...activity, payload: own },
        pictures: [...pictures.values()],
        inUse: [...pictures.keys(), ...kept],
      };
    };

    const prepare: PictureStoreShape["prepare"] = (command) => {
      const activities =
        command.type === "thread.activity.append"
          ? [command.activity]
          : command.type === "thread.import"
            ? command.activities
            : null;
      const threadFolder =
        activities === null || !("threadId" in command) || command.threadId === null
          ? null
          : toSafeThreadAttachmentSegment(command.threadId);
      if (activities === null || threadFolder === null) return null;
      const prepared = activities.map((activity) =>
        prepareActivity(activity, threadFolder, command.type === "thread.import"),
      );
      if (prepared.every((entry) => entry === null)) return null;

      const withActivities = (
        next: ReadonlyArray<OrchestrationThreadActivity>,
      ): OrchestrationCommand =>
        command.type === "thread.activity.append"
          ? { ...command, activity: next[0]! }
          : command.type === "thread.import"
            ? { ...command, activities: next }
            : command;

      const release = prepared.flatMap((entry) => (entry?.inUse ?? []).map(use));
      let failure: unknown;
      const written = Promise.all(
        prepared.map(async (entry, index) => {
          if (entry === null) return activities[index]!;
          try {
            for (const picture of entry.pictures) await writePictureFile(attachmentsDir, picture);
            return entry.withFiles;
          } catch (cause) {
            failure = cause;
            return entry.withBytes;
          }
        }),
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tooLate = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), writeTimeoutMs);
      });
      return {
        ready: Promise.race([written, tooLate]).then((next) => {
          clearTimeout(timer);
          if (next === null) {
            return {
              command: withActivities(
                prepared.map((entry, index) => entry?.withBytes ?? activities[index]!),
              ),
              failure: new Error("Writing the picture took too long."),
            };
          }
          return {
            command: withActivities(next),
            ...(failure === undefined ? {} : { failure }),
          };
        }),
        // A write that came too late is still going.
        settle: () => void written.then(() => release.forEach((end) => end())),
      };
    };

    const read: PictureStoreShape["read"] = (id) =>
      Effect.promise(() => readPictureFile(attachmentsDir, id));

    const withBytes: PictureStoreShape["withBytes"] = (activities) =>
      Effect.gen(function* () {
        const ids = new Set(
          activities.flatMap((activity) =>
            storedToolPictures(asPayload(activity.payload)).map((ref) => ref.id),
          ),
        );
        if (ids.size === 0) return activities;
        const base64 = new Map<string, string>();
        yield* Effect.forEach(
          ids,
          (id) =>
            read(id).pipe(
              Effect.tap((bytes) =>
                Effect.sync(() => {
                  if (bytes !== null) base64.set(id, bytes.toString("base64"));
                }),
              ),
            ),
          { concurrency: READ_CONCURRENCY, discard: true },
        );
        return activities.map((activity) => {
          const payload = asPayload(activity.payload);
          const whole = inlineToolPictures(payload, (ref) => base64.get(ref.id) ?? null);
          return whole === payload ? activity : { ...activity, payload: whole };
        });
      });

    const eventWithBytes: PictureStoreShape["eventWithBytes"] = (event) =>
      event.type !== "thread.activity-appended"
        ? Effect.succeed(event)
        : withBytes([event.payload.activity]).pipe(
            Effect.map(([activity]) =>
              activity === undefined || activity === event.payload.activity
                ? event
                : { ...event, payload: { ...event.payload, activity } },
            ),
          );

    return {
      prepare,
      withBytes,
      eventWithBytes,
      read,
      use,
      inUse: (id) => writing.has(id) || usedSinceSweep.has(id),
      beginSweep: () => usedSinceSweep.clear(),
      cleanup,
    } satisfies PictureStoreShape;
  });

export const PictureStoreLive = Layer.effect(
  PictureStore,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return yield* makePictureStore(config.attachmentsDir);
  }),
);
