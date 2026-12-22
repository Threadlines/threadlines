/**
 * Reads how much space folders take, off the server's event loop
 * (docs/design/storage-page.md, "Scanning"). Knows nothing about what the
 * folders are for: the catalog names them.
 *
 * @module storage/StorageMeasure
 */
import type { StorageDrive } from "@threadlines/contracts";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import type * as Effect from "effect/Effect";

export interface MeasureRequest {
  /** The caller's name for it. */
  readonly key: string;
  readonly path: string;
  /**
   * `freed`: what deleting the folder gives back. A file with a link outside
   * it, or an APFS block shared with a file outside it, counts as nothing.
   * `allocated`: what the folder holds, each file once however many links it has.
   */
  readonly count: "freed" | "allocated";
  /** Also give each folder directly inside, on its own. */
  readonly children?: boolean;
  /**
   * Also give each folder with one of these names, at any depth, on its own.
   * The outermost only: a `node_modules` inside a `node_modules` is part of it.
   */
  readonly folderNames?: ReadonlyArray<string>;
  /** Absolute paths not entered or counted. */
  readonly skip?: ReadonlyArray<string>;
}

export interface MeasuredFolder {
  readonly path: string;
  /** Null when the folder itself could not be read. */
  readonly bytes: number | null;
  /** Everything inside that is neither a folder nor a link. */
  readonly files: number;
  /** Folders inside that could not be read, so `bytes` is a minimum. */
  readonly unreadable: number;
  /** False when files here may share space that could not be measured: `bytes` is a maximum. */
  readonly exact: boolean;
}

export interface Measured extends MeasuredFolder {
  readonly key: string;
  /** Nothing is there, so `bytes` is 0. A link in its place is not followed: `bytes` is null. */
  readonly missing: boolean;
  readonly children: ReadonlyArray<MeasuredFolder>;
  readonly folders: ReadonlyArray<MeasuredFolder>;
}

export class StorageMeasureError extends Schema.TaggedError<StorageMeasureError>()(
  "StorageMeasureError",
  { message: Schema.String },
) {}

export interface StorageMeasureShape {
  /** Every fixed drive that can be written to, the one with the home folder marked `main`. */
  readonly drives: Effect.Effect<ReadonlyArray<StorageDrive>, StorageMeasureError>;
  /**
   * Interrupting it stops the workers. One folder that can't be read never
   * fails the rest. Never follows links or enters another volume.
   */
  readonly measure: (
    requests: ReadonlyArray<MeasureRequest>,
    onProgress: (filesSeen: number) => Effect.Effect<void>,
  ) => Effect.Effect<ReadonlyMap<string, Measured>, StorageMeasureError>;
}

export class StorageMeasure extends Context.Service<StorageMeasure, StorageMeasureShape>()(
  "threadlines/storage/StorageMeasure",
) {}
