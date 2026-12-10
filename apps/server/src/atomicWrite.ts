import { randomUUIDv4 } from "@threadlines/shared/uuid";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";

const isWindowsTransientFsError = (error: { readonly cause?: unknown }): boolean => {
  const cause = error.cause;
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause.code === "EPERM" || cause.code === "EACCES" || cause.code === "EBUSY")
  );
};

/**
 * Renames `oldPath` to `newPath`, retrying briefly on Windows transient
 * `EPERM` / `EACCES` / `EBUSY` errors caused by concurrent readers or AV scans.
 */
export const renameWithWindowsRetry = (
  fs: FileSystem.FileSystem,
  oldPath: string,
  newPath: string,
) =>
  fs.rename(oldPath, newPath).pipe(
    Effect.retry({
      times: 10,
      schedule: Schedule.spaced("50 millis"),
      while: isWindowsTransientFsError,
    }),
  );

/**
 * Removes `targetPath`, retrying briefly on Windows transient
 * `EPERM` / `EACCES` / `EBUSY` errors caused by concurrent readers or AV scans.
 */
export const removeWithWindowsRetry = (
  fs: FileSystem.FileSystem,
  targetPath: string,
  options?: { readonly recursive?: boolean; readonly force?: boolean },
) =>
  fs.remove(targetPath, options).pipe(
    Effect.retry({
      times: 6,
      schedule: Schedule.spaced("30 millis"),
      while: isWindowsTransientFsError,
    }),
  );

/**
 * Replaces `filePath` with `contents` in one step: readers see the old file or
 * the new one, never a part. `mode` sets the new file's permissions (0o600
 * for a secret).
 *
 * Writes directly to a sibling temp file instead of `makeTempDirectoryScoped`
 * so we avoid two extra NTFS directory metadata ops per write and never crash
 * the fiber with an `Effect.orDie` defect if Windows Defender/Search Indexer
 * briefly holds a handle during cleanup.
 */
export const writeFileStringAtomically = (input: {
  readonly filePath: string;
  readonly contents: string;
  readonly mode?: number;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempFileId = yield* randomUUIDv4;
    const targetDirectory = path.dirname(input.filePath);

    yield* fs.makeDirectory(targetDirectory, { recursive: true });
    const tempPath = path.join(
      targetDirectory,
      `.${path.basename(input.filePath)}.${tempFileId}.tmp`,
    );
    let renamed = false;

    return yield* Effect.ensuring(
      Effect.gen(function* () {
        yield* fs.writeFileString(
          tempPath,
          input.contents,
          input.mode === undefined ? undefined : { mode: input.mode },
        );
        // Windows readers and virus scanners can briefly block replacement.
        // Retry the rename while keeping both the old file and completed temp file.
        yield* renameWithWindowsRetry(fs, tempPath, input.filePath);
        renamed = true;
      }),
      Effect.suspend(() =>
        renamed
          ? Effect.void
          : removeWithWindowsRetry(fs, tempPath, { force: true }).pipe(Effect.ignore),
      ),
    );
  });
