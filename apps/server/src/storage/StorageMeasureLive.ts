// @effect-diagnostics nodeBuiltinImport:off
/**
 * Reads folder sizes in child processes: the Mac helper that comes with the
 * desktop app, or the server's own `storage-scan-worker`.
 *
 * @module storage/StorageMeasureLive
 */
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";
import { readDrives, readWindowsVolumes } from "./measure/drives.ts";
import { ScanPool, type ScanPoolOptions } from "./measure/pool.ts";
import { StorageMeasure, StorageMeasureError, type StorageMeasureShape } from "./StorageMeasure.ts";

const PROGRESS_INTERVAL = "300 millis";

/** Copies on a ReFS drive, which includes Windows' Dev Drive, can share their blocks. */
const readSharingVolumes = async (): Promise<(path: string) => boolean> => {
  if (process.platform !== "win32") return () => false;
  const roots = new Set(
    (await readWindowsVolumes())
      .filter((volume) => volume.format.toLowerCase() === "refs")
      .map((volume) => volume.root),
  );
  return (path) => roots.has(NodePath.parse(NodePath.resolve(path)).root.toUpperCase());
};

export const makeStorageMeasure = (
  options: Omit<ScanPoolOptions, "mayShareSpace">,
): StorageMeasureShape => ({
  drives: Effect.tryPromise({
    try: () => readDrives(),
    catch: () => new StorageMeasureError({ message: "Could not read this computer's drives." }),
  }),
  measure: (requests, onProgress) =>
    Effect.gen(function* () {
      if (requests.length === 0) return new Map();
      const mayShareSpace = yield* Effect.promise(readSharingVolumes);
      let reported = 0;
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => new ScanPool({ ...options, mayShareSpace })),
        (pool) => {
          const report = Effect.suspend(() => {
            const files = pool.filesSeen;
            if (files === reported) return Effect.void;
            reported = files;
            return onProgress(files);
          });
          return Effect.tryPromise({
            try: () => pool.run(requests),
            catch: () => new StorageMeasureError({ message: "Could not start reading folders." }),
          }).pipe(
            Effect.raceFirst(
              Effect.sleep(PROGRESS_INTERVAL).pipe(Effect.andThen(report), Effect.forever),
            ),
            Effect.tap(() => report),
          );
        },
        // Waits for the processes to be gone, also when the scan is cancelled.
        (pool) => Effect.promise(() => pool.stop()),
      );
    }),
});

export const StorageMeasureLive = Layer.effect(
  StorageMeasure,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    return makeStorageMeasure({
      workerEntry: process.argv[1] ?? "",
      helperPath: config.storageMeasureHelperPath,
    });
  }),
);
