/**
 * What fills this computer's disk, and clearing it (docs/design/storage-page.md).
 * One for the whole server: a scan or a clear goes on when the client leaves,
 * and every client sees the same one.
 *
 * @module storage/StorageInsights
 */
import type {
  StorageError,
  StorageJob,
  StorageLowSpaceState,
  StorageMovePicturesInput,
  StorageRunInput,
  StorageSnapshot,
  StorageSpace,
  StorageSubscribeInput,
  StorageUseDriveInput,
} from "@threadlines/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Stream from "effect/Stream";

export interface StorageInsightsShape {
  /** Free space alone. Never scans or loads a report. */
  readonly readSpace: Effect.Effect<StorageSpace, StorageError>;
  /** The state now, then each change to it. */
  readonly subscribe: (
    input: StorageSubscribeInput,
  ) => Stream.Stream<StorageSnapshot, StorageError>;
  readonly scan: Effect.Effect<void, StorageError>;
  readonly cancelScan: Effect.Effect<void>;
  readonly run: (input: StorageRunInput) => Effect.Effect<StorageJob, StorageError>;
  readonly useDrive: (input: StorageUseDriveInput) => Effect.Effect<void, StorageError>;
  readonly movePictures: (input: StorageMovePicturesInput) => Effect.Effect<void, StorageError>;
  /** Drives that ran low and nobody has seen yet, now and after each change. */
  readonly lowSpace: Stream.Stream<StorageLowSpaceState>;
  readonly markLowSpaceSeen: (ids: ReadonlyArray<string>) => Effect.Effect<void>;
}

export class StorageInsights extends Context.Service<StorageInsights, StorageInsightsShape>()(
  "threadlines/storage/StorageInsights",
) {}
