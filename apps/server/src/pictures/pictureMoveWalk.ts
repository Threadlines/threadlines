/**
 * Finds the pictures old tool steps still hold and writes them to files
 * (docs/design/picture-storage.md, "Shrinking an existing database", part 1).
 *
 * Runs in a process of its own (pictureMoveWorker.ts): old pictures are
 * gigabytes to read, decode, hash and flush. It only reads the database. The
 * server changes the rows, one at a time, and only those that still hold what
 * was read here.
 *
 * @module pictureMoveWalk
 */
import { createHash } from "node:crypto";

import { storeToolPictures } from "@threadlines/shared/chatMedia";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";
import {
  PICTURE_FILE_MIN_BYTES,
  pictureToStore,
  writePictureFile,
  type PictureToStore,
} from "./pictureFiles.ts";

const WINDOW_ROWS = 500;
/** What the smallest picture kept as a file takes as base64. */
const MIN_PAYLOAD_BYTES = Math.floor((PICTURE_FILE_MIN_BYTES * 4) / 3);

/** One row whose pictures are now on disk, and what it should hold instead. */
export interface PictureRowChange {
  readonly table: "step" | "event";
  readonly rowid: number;
  /** Whose row it was. SQLite gives a deleted row's number to a new one. */
  readonly id: string;
  readonly threadId: string;
  /** The payload this was made from. A row that holds another one is left alone. */
  readonly payloadHash: string;
  readonly nextPayload: string;
  readonly pictureIds: ReadonlyArray<string>;
  /** Files written for it, and their size. */
  readonly files: number;
  readonly fileBytes: number;
}

/** Why the walk ended before it was through. */
export class PictureWalkFailed extends Data.TaggedError("PictureWalkFailed")<{
  readonly kind: "disk-full" | "other";
  readonly detail: string;
}> {
  override get message(): string {
    return this.detail;
  }
}

export const payloadHash = (payload: string | Uint8Array) =>
  createHash("sha256").update(payload).digest("hex");

const isFullDisk = (cause: unknown) =>
  ["ENOSPC", "EDQUOT"].includes(String((cause as NodeJS.ErrnoException | undefined)?.code));

const asRecord = (value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const parse = (json: string) => {
  try {
    return asRecord(JSON.parse(json));
  } catch {
    return null;
  }
};

/**
 * Goes over every row once, steps first: an event's copy of a picture goes
 * only when a step names the file, because the sweep keeps files for steps
 * alone. `offer` returns when the server has dealt with the row. A picture
 * that can't be written leaves its row as it is; only a full disk ends the walk.
 */
export const walkOldPictures = (input: {
  readonly attachmentsDir: string;
  readonly offer: (change: PictureRowChange) => Effect.Effect<void, PictureWalkFailed>;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const convert = (row: {
      readonly table: "step" | "event";
      readonly rowid: number;
      readonly id: string;
      readonly threadId: string;
      readonly payloadJson: string;
      /** The pictures it may refer to; null for any. */
      readonly allowed: ReadonlySet<string> | null;
    }) =>
      Effect.gen(function* () {
        const whole = parse(row.payloadJson);
        const threadFolder = toSafeThreadAttachmentSegment(row.threadId);
        if (whole === null || threadFolder === null) return;
        const activity = row.table === "event" ? asRecord(whole.activity) : null;
        const payload = row.table === "event" ? asRecord(activity?.payload) : whole;
        const pictures = new Map<string, PictureToStore>();
        const next = storeToolPictures(payload, (base64) => {
          const picture = pictureToStore(threadFolder, base64);
          if (picture === null || row.allowed?.has(picture.ref.id) === false) return null;
          pictures.set(picture.ref.id, picture);
          return picture.ref;
        });
        if (pictures.size === 0) return;
        const written = yield* Effect.promise(async () => {
          let files = 0;
          let fileBytes = 0;
          try {
            for (const picture of pictures.values()) {
              if (!(await writePictureFile(input.attachmentsDir, picture))) continue;
              files += 1;
              fileBytes += picture.bytes.byteLength;
            }
            return { files, fileBytes };
          } catch (cause) {
            return { cause };
          }
        });
        if ("cause" in written) {
          if (!isFullDisk(written.cause)) return;
          return yield* new PictureWalkFailed({
            kind: "disk-full",
            detail: String(written.cause),
          });
        }
        yield* input.offer({
          table: row.table,
          rowid: row.rowid,
          id: row.id,
          threadId: row.threadId,
          payloadHash: payloadHash(row.payloadJson),
          nextPayload: JSON.stringify(
            row.table === "event" ? { ...whole, activity: { ...activity, payload: next } } : next,
          ),
          pictureIds: [...pictures.keys()],
          ...written,
        });
      });

    const [steps] = yield* sql<{ readonly first: number | null; readonly last: number | null }>`
      SELECT MIN(rowid) AS "first", MAX(rowid) AS "last" FROM projection_thread_activities
    `;
    for (let from = steps?.first ?? 1; from <= (steps?.last ?? 0); from += WINDOW_ROWS) {
      const rows = yield* sql<{ readonly rowid: number }>`
        SELECT rowid AS "rowid"
        FROM projection_thread_activities
        WHERE rowid BETWEEN ${from} AND ${from + WINDOW_ROWS - 1}
          AND octet_length(payload_json) >= ${MIN_PAYLOAD_BYTES}
          AND kind LIKE 'tool.%'
          AND thread_id IN (SELECT thread_id FROM projection_threads WHERE deleted_at IS NULL)
      `;
      for (const { rowid } of rows) {
        const [row] = yield* sql<{
          readonly id: string;
          readonly threadId: string;
          readonly payloadJson: string;
        }>`
          SELECT activity_id AS "id", thread_id AS "threadId", payload_json AS "payloadJson"
          FROM projection_thread_activities
          WHERE rowid = ${rowid}
        `;
        if (row) yield* convert({ ...row, table: "step", rowid, allowed: null });
      }
    }

    const namedByThread = new Map<string, ReadonlySet<string>>();
    const namedBy = (threadId: string) =>
      Effect.gen(function* () {
        const known = namedByThread.get(threadId);
        if (known) return known;
        const rows = yield* sql<{ readonly id: string }>`
          SELECT json_extract(ref_json, '$.id') AS "id"
          FROM projection_thread_media
          WHERE thread_id = ${threadId} AND json_extract(ref_json, '$.kind') = 'stored'
        `;
        const named = new Set(rows.map((row) => row.id));
        namedByThread.set(threadId, named);
        return named;
      });
    const [events] = yield* sql<{ readonly first: number | null; readonly last: number | null }>`
      SELECT MIN(sequence) AS "first", MAX(sequence) AS "last" FROM orchestration_events
    `;
    for (let from = events?.first ?? 1; from <= (events?.last ?? 0); from += WINDOW_ROWS) {
      const rows = yield* sql<{ readonly rowid: number; readonly threadId: string }>`
        SELECT sequence AS "rowid", stream_id AS "threadId"
        FROM orchestration_events
        WHERE sequence BETWEEN ${from} AND ${from + WINDOW_ROWS - 1}
          AND octet_length(payload_json) >= ${MIN_PAYLOAD_BYTES}
          AND event_type = 'thread.activity-appended'
      `;
      for (const { rowid, threadId } of rows) {
        const allowed = yield* namedBy(threadId);
        if (allowed.size === 0) continue;
        const [row] = yield* sql<{ readonly id: string; readonly payloadJson: string }>`
          SELECT event_id AS "id", payload_json AS "payloadJson"
          FROM orchestration_events
          WHERE sequence = ${rowid}
        `;
        if (row) yield* convert({ ...row, threadId, table: "event", rowid, allowed });
      }
    }
  });
