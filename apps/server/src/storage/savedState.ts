// @effect-diagnostics nodeBuiltinImport:off
/** The last report and the last jobs, kept in the state folder across restarts. */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import { StorageJob, StorageReport } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { writeDurableFile } from "../vcs/clearedWorktrees.ts";

const Folder = Schema.Struct({
  path: Schema.String,
  bytes: Schema.NullOr(Schema.Number),
  files: Schema.Number,
  unreadable: Schema.Number,
  exact: Schema.Boolean,
});
const Size = Schema.Struct({
  ...Folder.fields,
  missing: Schema.Boolean,
  children: Schema.Array(Folder),
  folders: Schema.Array(Folder),
});

export const SavedReport = Schema.Struct({
  version: Schema.Literal(1),
  report: StorageReport,
  /** When the scan began, in epoch ms. `report.scannedAt` is when it ended. */
  scannedFromMs: Schema.optionalKey(Schema.Number),
  /** A clear left rows that may say too much. The next visit to the page scans again. */
  unsure: Schema.optionalKey(Schema.Boolean),
  sizes: Schema.Record(Schema.String, Size),
  /** The lines each row shrinks when it is cleared. */
  itemLines: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  /** The folders behind a row, for the rows that name them. */
  itemPaths: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  /** Which source each row and each line came from. */
  itemSources: Schema.Record(Schema.String, Schema.String),
  lineSources: Schema.Record(Schema.String, Schema.String),
  /** What each source had to say about a category, inside the category's note. */
  sourceNotes: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
});
export type SavedReport = typeof SavedReport.Type;

const SavedJobs = Schema.Struct({
  version: Schema.Literal(1),
  /** Newest first. Kept so that a request sent twice runs once. */
  jobs: Schema.Array(StorageJob),
});

const KEPT_JOBS = 20;

export const makeSavedState = (folder: string) => {
  const reportFile = NodePath.join(folder, "report.json");
  const jobsFile = NodePath.join(folder, "jobs.json");

  const read = <A, I>(file: string, schema: Schema.Codec<A, I>) =>
    Effect.tryPromise(() => NodeFs.readFile(file, "utf8")).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema))),
      Effect.orElseSucceed(() => null),
    );

  /** A job must be on disk before anything is deleted. */
  const write = (file: string, contents: string) =>
    Effect.tryPromise(() => writeDurableFile(file, contents));

  return {
    readReport: read(reportFile, SavedReport),
    writeReport: (saved: SavedReport) => write(reportFile, JSON.stringify(saved)),
    readJobs: read(jobsFile, SavedJobs).pipe(Effect.map((saved) => saved?.jobs ?? [])),
    writeJobs: (jobs: ReadonlyArray<StorageJob>) =>
      write(jobsFile, JSON.stringify({ version: 1, jobs: jobs.slice(0, KEPT_JOBS) })),
  };
};
