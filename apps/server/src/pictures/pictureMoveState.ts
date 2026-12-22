// @effect-diagnostics nodeBuiltinImport:off
/**
 * Where the move of old pictures out of the database stands
 * (docs/design/picture-storage.md). One small file in the state folder,
 * because three things read it that share no memory: the job while Threadlines
 * runs, the compaction at the next start, and `threadlines compact-db`.
 *
 * The pictures move in the first part, while the server runs. The database
 * gives the space back in the second, before the next start opens it.
 *
 * @module pictureMoveState
 */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { writeDurableFile } from "../vcs/clearedWorktrees.ts";

export const PICTURE_MOVE_STATE_FILE = "picture-move.json";

export const PictureMovePhase = Schema.Literals([
  /** Pictures are moving. A restart takes it up again from the start: a moved one is skipped. */
  "moving",
  /** The user stopped it. What moved stays moved. */
  "stopped",
  /** Every picture is out; the next start compacts the database. */
  "waiting",
  /** A start is compacting. Found at the next start, it was cut short. */
  "compacting",
  /** The last compaction was cut short. The database is as it was before it. */
  "interrupted",
  /** `reason` says why. */
  "failed",
  "done",
]);
export type PictureMovePhase = typeof PictureMovePhase.Type;

export const PictureMoveState = Schema.Struct({
  version: Schema.Literal(1),
  phase: PictureMovePhase,
  startedAt: Schema.String,
  updatedAt: Schema.String,
  /** Files written so far, and their size. */
  movedPictures: Schema.Number,
  movedBytes: Schema.Number,
  /** For the user, in a sentence. Set on `failed`. */
  reason: Schema.optionalKey(Schema.String),
  /** The database and its side files, before the pictures moved and after the compaction. */
  databaseBytesBefore: Schema.optionalKey(Schema.Number),
  databaseBytesAfter: Schema.optionalKey(Schema.Number),
});
export type PictureMoveState = typeof PictureMoveState.Type;

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(PictureMoveState));

const fileIn = (stateDir: string) => NodePath.join(stateDir, PICTURE_MOVE_STATE_FILE);

/** Null when no move was ever started here, or the file can't be read. */
export const readPictureMoveState = (stateDir: string): Effect.Effect<PictureMoveState | null> =>
  Effect.tryPromise(() => NodeFs.readFile(fileIn(stateDir), "utf8")).pipe(
    Effect.flatMap(decode),
    Effect.orElseSucceed(() => null),
  );

/** On disk, through a power cut, once this succeeds. */
export const writePictureMoveState = (stateDir: string, state: PictureMoveState) =>
  Effect.tryPromise(() => writeDurableFile(fileIn(stateDir), JSON.stringify(state)));
