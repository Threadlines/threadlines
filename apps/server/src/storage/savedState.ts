// @effect-diagnostics nodeBuiltinImport:off
/** The last report and the last jobs, kept in the state folder across restarts. */
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import { StorageJob, StorageReport } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { randomUUIDv4 } from "@threadlines/shared/uuid";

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
  sizes: Schema.Record(Schema.String, Size),
  /** The lines each row shrinks when it is cleared. */
  itemLines: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  /** Which source each row came from. */
  itemSources: Schema.Record(Schema.String, Schema.String),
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

  /** Flushed before it is put in place: a job must be on disk before anything is deleted. */
  const write = (file: string, contents: string) =>
    Effect.gen(function* () {
      const id = yield* randomUUIDv4;
      const temporary = `${file}.${id}.tmp`;
      yield* Effect.tryPromise(async () => {
        await NodeFs.mkdir(folder, { recursive: true, mode: 0o700 });
        await NodeFs.writeFile(temporary, contents, { mode: 0o600, flush: true });
        for (let attempt = 0; ; attempt += 1) {
          try {
            await NodeFs.rename(temporary, file);
            return;
          } catch (cause) {
            // A virus scanner can hold the old file for a moment on Windows.
            if (attempt >= 10 || process.platform !== "win32") {
              await NodeFs.rm(temporary, { force: true });
              throw cause;
            }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }
      });
    });

  return {
    readReport: read(reportFile, SavedReport),
    writeReport: (saved: SavedReport) => write(reportFile, JSON.stringify(saved)),
    readJobs: read(jobsFile, SavedJobs).pipe(Effect.map((saved) => saved?.jobs ?? [])),
    writeJobs: (jobs: ReadonlyArray<StorageJob>) =>
      write(jobsFile, JSON.stringify({ version: 1, jobs: jobs.slice(0, KEPT_JOBS) })),
  };
};
