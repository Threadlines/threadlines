/**
 * What the server and its folder readers say to each other. The Node worker
 * (worker.ts) gets these as IPC messages, the Mac helper
 * (apps/desktop/native/macos/storage-measure) as JSON lines.
 *
 * @module storage/measure/protocol
 */
import { NonNegativeInt } from "@threadlines/contracts";
import * as Schema from "effect/Schema";

import type { MeasureRequest } from "../StorageMeasure.ts";

export interface FolderRequest extends Omit<MeasureRequest, "key"> {
  readonly id: number;
  /** The caller already knows this volume can share blocks between files. */
  readonly mayShareSpace?: boolean;
}

const folderFields = {
  path: Schema.String,
  bytes: Schema.NullOr(NonNegativeInt),
  files: NonNegativeInt,
  unreadable: NonNegativeInt,
  exact: Schema.Boolean,
};

export const FolderMeasured = Schema.Struct({
  ...folderFields,
  missing: Schema.Boolean,
  children: Schema.Array(Schema.Struct(folderFields)),
  folders: Schema.Array(Schema.Struct(folderFields)),
});
export type FolderMeasured = typeof FolderMeasured.Type;

export const ReaderMessage = Schema.Union([
  Schema.Struct({ type: Schema.Literal("ready") }),
  Schema.Struct({ type: Schema.Literal("progress"), id: Schema.Int, files: NonNegativeInt }),
  Schema.Struct({ type: Schema.Literal("measured"), id: Schema.Int, measured: FolderMeasured }),
  /** This reader can't do this request. Another may. */
  Schema.Struct({ type: Schema.Literal("failed"), id: Schema.Int }),
]);
export type ReaderMessage = typeof ReaderMessage.Type;
