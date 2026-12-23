/**
 * Gives back the space moved pictures left in the database
 * (docs/design/picture-storage.md, "Shrinking an existing database", part 2).
 * Runs before this process opens the database, because compacting needs it
 * alone.
 *
 * Only the desktop app waits long enough for it: it reads the two lines printed
 * here (`desktopBootstrap.ts` in contracts). Whatever starts a server elsewhere
 * stops one that stays silent, so there the user runs `threadlines compact-db`.
 *
 * @module compactAtStart
 */
import {
  DATABASE_COMPACTION_FINISHED_LOG_PREFIX,
  DATABASE_COMPACTION_RUNNING_LOG_PREFIX,
} from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { CompactDbError, type CompactDatabaseInput, compactDatabase } from "../cli/compactDb.ts";
import type { ServerConfigShape } from "../config.ts";
import { formatBytes } from "../storage/catalog/source.ts";
import {
  type PictureMoveState,
  readPictureMoveState,
  writePictureMoveState,
} from "./pictureMoveState.ts";

const SQLITE_BUSY = 5;
const SQLITE_FULL = 13;
const SQLITE_DAMAGED = new Set([11, 26]);

/** SQLite's result code, without the extended part, from however deep it was wrapped. */
function sqliteCode(error: unknown, depth = 0): number | null {
  if (depth > 6 || typeof error !== "object" || error === null) return null;
  if ("errcode" in error && typeof error.errcode === "number") return error.errcode & 0xff;
  return (
    ("cause" in error ? sqliteCode(error.cause, depth + 1) : null) ??
    ("reason" in error ? sqliteCode(error.reason, depth + 1) : null)
  );
}

/**
 * For the Storage page and the log. It never quotes SQLite: the desktop app
 * sets the database aside when it reads about damage in a failed start's output.
 */
function describeFailure(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  const problem = error instanceof CompactDbError ? error.problem : undefined;
  if (problem?.kind === "space") {
    const missing = formatBytes(problem.missingBytes);
    return problem.drive === "database"
      ? `The drive needed ${missing} more free space to finish shrinking.`
      : `The drive for temporary files needed ${missing} more free space to finish shrinking.`;
  }
  const code = sqliteCode(error);
  if (problem?.kind === "locked" || code === SQLITE_BUSY) {
    return "Another program was using the database.";
  }
  if (code === SQLITE_FULL) return "The drive filled up before the database could be shrunk.";
  if (problem?.kind === "damaged" || (code !== null && SQLITE_DAMAGED.has(code))) {
    return "The database did not pass a check, so it was not shrunk.";
  }
  return "The database could not be shrunk.";
}

/** Out of this process before the compaction blocks it. */
const printLine = (line: string) =>
  Effect.callback<void>((resume) => {
    process.stdout.write(`${line}\n`, () => resume(Effect.void));
  });

/**
 * Compacting blocks the event loop for minutes, so a handler for a stop signal
 * would not run until it ends. Without handlers the signal ends the process at
 * once, which is safe: SQLite commits the compacted database as a whole.
 */
const withoutSignalHandlers = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      (["SIGINT", "SIGTERM"] as const).map((signal) => {
        const handlers = process.rawListeners(signal) as Array<NodeJS.SignalsListener>;
        process.removeAllListeners(signal);
        return { signal, handlers };
      }),
    ),
    () => work,
    (removed) =>
      Effect.sync(() => {
        for (const { signal, handlers } of removed) {
          for (const handler of handlers) process.on(signal, handler);
        }
      }),
  );

type StartedBy = Pick<ServerConfigShape, "mode" | "desktopBootstrapToken">;

/** The desktop app started this server. The mode alone can be set by hand; the token can't. */
export const compactsAtStart = (config: StartedBy) =>
  config.mode === "desktop" && config.desktopBootstrapToken !== undefined;

export type CompactAtStartConfig = StartedBy &
  Pick<ServerConfigShape, "stateDir" | "dbPath"> &
  Pick<CompactDatabaseInput, "readAvailableBytes">;

/** Never fails: whatever happens here, the server starts. */
export const compactDatabaseAtStart = (config: CompactAtStartConfig): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (!compactsAtStart(config)) return;
    const found = yield* readPictureMoveState(config.stateDir);
    if (found === null) return;

    const save = (
      change: Pick<PictureMoveState, "phase"> & Partial<PictureMoveState>,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const { reason: _reason, ...rest } = found;
        const updatedAt = DateTime.formatIso(yield* DateTime.now);
        yield* writePictureMoveState(config.stateDir, { ...rest, updatedAt, ...change });
        return true;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("could not save where the database compaction stands", {
            phase: change.phase,
            error: String(error.cause),
          }).pipe(Effect.as(false)),
        ),
      );

    if (found.phase === "compacting") {
      yield* save({ phase: "interrupted" });
      return;
    }
    if (found.phase !== "waiting") return;
    // Without the mark, a crash in here would repeat at every start.
    if (!(yield* save({ phase: "compacting" }))) return;

    yield* printLine(`${DATABASE_COMPACTION_RUNNING_LOG_PREFIX}before opening it`);
    const startedAt = yield* Clock.monotonicTimeNanos;
    // No runtime state path: a crash leaves that file behind, and after a
    // reboot its pid can belong to any program. A server that still runs holds
    // the database open, so the lock finds it.
    const exit = yield* compactDatabase({
      dbPath: config.dbPath,
      skipPrune: true,
      ...(config.readAvailableBytes ? { readAvailableBytes: config.readAvailableBytes } : {}),
    }).pipe(Effect.exit, withoutSignalHandlers);
    const tookMs = Number(((yield* Clock.monotonicTimeNanos) - startedAt) / 1_000_000n);
    const reason = Exit.isFailure(exit) ? describeFailure(exit.cause) : null;

    yield* Exit.isSuccess(exit)
      ? save({ phase: "done", databaseBytesAfter: exit.value.sizeAfterBytes })
      : save({ phase: "failed", reason: reason ?? "" });
    yield* printLine(
      `${DATABASE_COMPACTION_FINISHED_LOG_PREFIX}${Duration.format(Duration.millis(tookMs))} (${tookMs}ms)${reason === null ? "" : `, which failed: ${reason}`}`,
    );
  });
