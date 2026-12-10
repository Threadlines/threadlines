import { randomUUIDv4 } from "@threadlines/shared/uuid";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

const WINDOWS_TRANSIENT_FS_ERROR_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const DEFAULT_WINDOWS_RETRY_DELAYS_MS = [15, 30, 60, 120, 240] as const;

export interface WindowsFsRetryOptions {
  readonly platform?: NodeJS.Platform;
  readonly retryDelaysMs?: readonly number[];
}

export function isWindowsTransientFsError(error: unknown): boolean {
  if (PlatformError.isPlatformError(error)) {
    const reason = error.reason;
    if (reason._tag === "Busy" || reason._tag === "PermissionDenied") {
      return true;
    }
    const cause = "cause" in reason ? reason.cause : undefined;
    if (typeof cause === "object" && cause !== null && "code" in cause) {
      const code = (cause as { readonly code?: unknown }).code;
      return typeof code === "string" && WINDOWS_TRANSIENT_FS_ERROR_CODES.has(code);
    }
    return false;
  }
  if (typeof error === "object" && error !== null && "cause" in error) {
    const cause = (error as { readonly cause?: unknown }).cause;
    if (typeof cause === "object" && cause !== null && "code" in cause) {
      const code = (cause as { readonly code?: unknown }).code;
      return typeof code === "string" && WINDOWS_TRANSIENT_FS_ERROR_CODES.has(code);
    }
  }
  return false;
}

function sleepRealMillis(ms: number): Effect.Effect<void> {
  if (ms <= 0) {
    return Effect.void;
  }
  return Effect.callback<void>((resume) => {
    const timer = setTimeout(() => resume(Effect.void), ms);
    return Effect.sync(() => clearTimeout(timer));
  });
}

/**
 * Retries transient Windows NTFS lock errors (`EBUSY` / `EPERM` / `EACCES`)
 * caused by antivirus scanners, Search Indexer, or concurrent readers holding
 * a short-lived handle. Uses real timers so Effect `TestClock` tests never
 * hang, and is a zero-overhead pass-through on non-Windows platforms.
 */
export function retryOnWindowsTransientFsError<A, E, R>(
  makeEffect: () => Effect.Effect<A, E, R>,
  options?: WindowsFsRetryOptions,
): Effect.Effect<A, E, R> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") {
    return Effect.suspend(makeEffect);
  }
  const delays = options?.retryDelaysMs ?? DEFAULT_WINDOWS_RETRY_DELAYS_MS;
  const attempt = (index: number): Effect.Effect<A, E, R> =>
    Effect.suspend(makeEffect).pipe(
      Effect.catch((error) => {
        const delayMs = delays[index];
        if (delayMs === undefined || !isWindowsTransientFsError(error)) {
          return Effect.fail(error);
        }
        return sleepRealMillis(delayMs).pipe(Effect.andThen(attempt(index + 1)));
      }),
    );
  return attempt(0);
}

/**
 * Renames `oldPath` to `newPath`, retrying briefly on Windows transient
 * `EBUSY` / `EPERM` / `EACCES` errors.
 */
export function renameWithWindowsRetry(
  fileSystem: FileSystem.FileSystem,
  oldPath: string,
  newPath: string,
  options?: WindowsFsRetryOptions,
): Effect.Effect<void, PlatformError.PlatformError> {
  return retryOnWindowsTransientFsError(() => fileSystem.rename(oldPath, newPath), options);
}

/**
 * Atomically replaces `filePath` with `contents` via a sibling temp file,
 * retrying the rename on transient Windows NTFS lock errors and always
 * cleaning up the temp file if writing or renaming fails.
 */
export function writeFileStringAtomically(input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly filePath: string;
  readonly contents: string;
  readonly platform?: NodeJS.Platform;
  readonly retryDelaysMs?: readonly number[];
}): Effect.Effect<void, PlatformError.PlatformError> {
  return Effect.gen(function* () {
    const directory = input.path.dirname(input.filePath);
    const suffix = (yield* randomUUIDv4).replace(/-/g, "");
    const tempPath = input.path.join(
      directory,
      `.${input.path.basename(input.filePath)}.${process.pid}.${suffix}.tmp`,
    );
    const retryOptions: WindowsFsRetryOptions = {
      ...(input.platform === undefined ? {} : { platform: input.platform }),
      ...(input.retryDelaysMs === undefined ? {} : { retryDelaysMs: input.retryDelaysMs }),
    };

    yield* input.fileSystem.makeDirectory(directory, { recursive: true });
    let renamed = false;
    yield* Effect.ensuring(
      Effect.gen(function* () {
        yield* input.fileSystem.writeFileString(tempPath, input.contents);
        yield* renameWithWindowsRetry(input.fileSystem, tempPath, input.filePath, retryOptions);
        renamed = true;
      }),
      Effect.suspend(() =>
        renamed
          ? Effect.void
          : retryOnWindowsTransientFsError(
              () => input.fileSystem.remove(tempPath, { force: true }),
              retryOptions,
            ).pipe(Effect.ignore),
      ),
    );
  });
}
