// @effect-diagnostics nodeBuiltinImport:off
/**
 * Provider event logger helper.
 *
 * Best-effort writer for observability logs. Each record is formatted as a
 * single effect-style text line in a thread-scoped file. Failures are
 * downgraded to warnings so provider runtime behavior is unaffected.
 */
import fs from "node:fs";
import path from "node:path";

import type { ThreadId } from "@threadlines/contracts";
import { RotatingFileSink } from "@threadlines/shared/logging";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SynchronizedRef from "effect/SynchronizedRef";

import { toSafeThreadAttachmentSegment } from "../../attachmentStore.ts";

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_FILES = 10;
const DEFAULT_BATCH_WINDOW_MS = 200;
const MAX_RETRY_DELAY_MS = 30_000;
const FLUSH_BUFFER_THRESHOLD = 32;
const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024;
const GLOBAL_THREAD_SEGMENT = "_global";
const LOG_SCOPE = "provider-observability";
const DEFAULT_LOG_CLEANUP_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
const DEFAULT_LOG_CLEANUP_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const DEFAULT_LOG_CLEANUP_PROTECT_RECENT_MS = 24 * 60 * 60 * 1_000;
const PROVIDER_LOG_FILE_NAME_PATTERN = /\.log(?:\.\d+)?$/;

export type EventNdjsonStream = "native" | "canonical" | "orchestration";

export interface EventLogWriteOptions {
  /**
   * The record is one token-sized piece of a stream that the log can do
   * without: its content is written whole once the stream ends, or it has none
   * (a progress tick). Several land per second for every streaming agent, so
   * they are left out unless the logger keeps stream fragments. A driver whose
   * reply text is not written whole when a reply is cut off mid-stream (Claude,
   * Codex) leaves those pieces unmarked.
   */
  readonly streamFragment?: boolean;
}

export interface EventNdjsonLogger {
  readonly filePath: string;
  /** False when records tagged `streamFragment: true` are discarded without writing. */
  readonly keepsStreamFragments?: boolean;
  /** True when this logger currently holds an open writer for `filePath` (or its rotations). */
  readonly hasActivePath?: (filePath: string) => boolean;
  write: (
    event: unknown,
    threadId: ThreadId | null,
    options?: EventLogWriteOptions,
  ) => Effect.Effect<void>;
  close: () => Effect.Effect<void>;
}

export interface EventNdjsonLoggerOptions {
  readonly stream: EventNdjsonStream;
  /**
   * Rewrites each record's JSON line before it is written: the native log
   * hides saved keys this way (docs/design/secret-scrubbing.md). A value's
   * JSON-escaped form is one the scrubber looks for, so a key inside a string
   * is found whole.
   */
  readonly scrubLine?: (line: string) => string;
  /** Write records marked as stream fragments too, for debugging streaming. */
  readonly keepStreamFragments?: boolean;
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly batchWindowMs?: number;
  readonly maxBufferedBytes?: number;
}

export interface ProviderEventLogCleanupOptions {
  readonly nowMs?: number;
  readonly maxAgeMs?: number;
  readonly maxTotalBytes?: number;
  readonly protectRecentMs?: number;
  /** Returns true when a live logger owns `filePath` and cleanup must leave it alone. */
  readonly isFileActive?: (filePath: string) => boolean;
}

export interface ProviderEventLogCleanupResult {
  readonly scannedFiles: number;
  readonly deletedFiles: number;
  readonly deletedBytes: number;
  readonly retainedBytes: number;
  readonly errorCount: number;
}

interface ThreadWriter {
  writeMessage: (message: string) => Effect.Effect<void>;
  close: () => Effect.Effect<void>;
}

interface BufferBudget {
  readonly maxBytes: number;
  readonly usedBytes: number;
  reserve: (
    bytes: number,
    allowTemporaryOverflow: boolean,
  ) => { readonly reserved: boolean; readonly reportDrop: boolean };
  release: (bytes: number) => void;
}

interface LoggerState {
  readonly threadWriters: Map<string, ThreadWriter>;
  readonly failedSegments: Set<string>;
}

function logWarning(message: string, context: Record<string, unknown>): Effect.Effect<void> {
  return Effect.logWarning(message, context).pipe(Effect.annotateLogs({ scope: LOG_SCOPE }));
}

interface LogCleanupCandidate {
  readonly filePath: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ino: number;
}

function isFileNotFoundError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  if ("code" in error && (error as { readonly code?: unknown }).code === "ENOENT") {
    return true;
  }
  if ("cause" in error) {
    return isFileNotFoundError((error as { readonly cause?: unknown }).cause);
  }
  return false;
}

function isProviderLogFileName(fileName: string): boolean {
  return PROVIDER_LOG_FILE_NAME_PATTERN.test(fileName);
}

export function cleanupProviderEventLogDirectory(
  directory: string,
  options: ProviderEventLogCleanupOptions = {},
): Effect.Effect<ProviderEventLogCleanupResult> {
  return Effect.gen(function* () {
    const readAt = yield* DateTime.now;
    const nowMs = options.nowMs ?? DateTime.toEpochMillis(readAt);
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_LOG_CLEANUP_MAX_AGE_MS;
    const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_LOG_CLEANUP_MAX_TOTAL_BYTES;
    const protectRecentMs = options.protectRecentMs ?? DEFAULT_LOG_CLEANUP_PROTECT_RECENT_MS;

    const entriesResult = yield* Effect.tryPromise(() =>
      fs.promises.readdir(directory, { withFileTypes: true }),
    ).pipe(Effect.result);
    if (Result.isFailure(entriesResult)) {
      return {
        scannedFiles: 0,
        deletedFiles: 0,
        deletedBytes: 0,
        retainedBytes: 0,
        errorCount: isFileNotFoundError(entriesResult.failure) ? 0 : 1,
      } satisfies ProviderEventLogCleanupResult;
    }

    const matchingPaths = entriesResult.success
      .filter((entry) => entry.isFile() && isProviderLogFileName(entry.name))
      .map((entry) => path.join(directory, entry.name));

    let scannedFiles = 0;
    let deletedFiles = 0;
    let deletedBytes = 0;
    let errorCount = 0;

    const deleteCandidate = (candidate: LogCleanupCandidate): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (options.isFileActive?.(candidate.filePath)) {
          return false;
        }
        // Re-check file identity and mtime immediately before unlink so a
        // resumed thread that wrote to or rotated this file after the initial
        // scan never loses newly written events.
        const freshResult = yield* Effect.tryPromise(() =>
          fs.promises.stat(candidate.filePath),
        ).pipe(Effect.result);
        if (Result.isFailure(freshResult)) {
          if (!isFileNotFoundError(freshResult.failure)) {
            errorCount += 1;
          }
          return false;
        }
        const fresh = freshResult.success;
        if (
          !fresh.isFile() ||
          fresh.ino !== candidate.ino ||
          fresh.size !== candidate.size ||
          fresh.mtimeMs !== candidate.mtimeMs
        ) {
          return false;
        }
        const unlinkResult = yield* Effect.tryPromise(() =>
          fs.promises.unlink(candidate.filePath),
        ).pipe(Effect.result);
        if (Result.isFailure(unlinkResult)) {
          if (!isFileNotFoundError(unlinkResult.failure)) {
            errorCount += 1;
          }
          return false;
        }
        deletedFiles += 1;
        deletedBytes += candidate.size;
        return true;
      });

    const statResults = yield* Effect.forEach(
      matchingPaths,
      (filePath) =>
        Effect.tryPromise(() => fs.promises.stat(filePath)).pipe(
          Effect.map((stat): LogCleanupCandidate | null => {
            if (!stat.isFile()) {
              return null;
            }
            scannedFiles += 1;
            return {
              filePath,
              size: stat.size,
              mtimeMs: stat.mtimeMs,
              ino: stat.ino,
            } satisfies LogCleanupCandidate;
          }),
          Effect.catch((error) => {
            if (!isFileNotFoundError(error)) {
              errorCount += 1;
            }
            return Effect.succeed<LogCleanupCandidate | null>(null);
          }),
        ),
      { concurrency: 16 },
    );

    const expired: LogCleanupCandidate[] = [];
    const remaining: LogCleanupCandidate[] = [];
    for (const candidate of statResults) {
      if (candidate === null) {
        continue;
      }
      if (maxAgeMs >= 0 && nowMs - candidate.mtimeMs > maxAgeMs) {
        expired.push(candidate);
      } else {
        remaining.push(candidate);
      }
    }

    yield* Effect.forEach(
      expired,
      (candidate) =>
        deleteCandidate(candidate).pipe(
          Effect.tap((deleted) =>
            Effect.sync(() => {
              if (!deleted) {
                remaining.push(candidate);
              }
            }),
          ),
        ),
      { concurrency: 16, discard: true },
    );

    let retainedBytes = remaining.reduce((total, candidate) => total + candidate.size, 0);
    if (retainedBytes > maxTotalBytes) {
      const protectedAfterMs = nowMs - protectRecentMs;
      const sizeCleanupCandidates = remaining
        .filter((candidate) => candidate.mtimeMs < protectedAfterMs)
        .toSorted((left, right) => left.mtimeMs - right.mtimeMs);

      for (const candidate of sizeCleanupCandidates) {
        if (retainedBytes <= maxTotalBytes) {
          break;
        }
        if (yield* deleteCandidate(candidate)) {
          retainedBytes -= candidate.size;
        }
      }
    }

    return {
      scannedFiles,
      deletedFiles,
      deletedBytes,
      retainedBytes,
      errorCount,
    } satisfies ProviderEventLogCleanupResult;
  });
}

function resolveThreadSegment(raw: string | null | undefined): string {
  const normalized = typeof raw === "string" ? toSafeThreadAttachmentSegment(raw) : null;
  return normalized ?? GLOBAL_THREAD_SEGMENT;
}

function resolveStreamLabel(stream: EventNdjsonStream): string {
  switch (stream) {
    case "native":
      return "NTIVE";
    case "canonical":
    case "orchestration":
    default:
      return "CANON";
  }
}

function formatLogLine(streamLabel: string, observedAt: string, message: string): string {
  return `[${observedAt}] ${streamLabel}: ${message}\n`;
}

const toLogMessage = Effect.fnUntraced(function* (
  event: unknown,
): Effect.fn.Return<string | undefined> {
  const serialized = yield* Effect.sync(() => {
    try {
      return { ok: true as const, value: JSON.stringify(event) };
    } catch (error) {
      return { ok: false as const, error };
    }
  });

  if (!serialized.ok) {
    yield* logWarning("failed to serialize provider event log record", {
      error: serialized.error,
    });
    return undefined;
  }

  if (typeof serialized.value !== "string") {
    return undefined;
  }

  return serialized.value;
});

function makeBufferBudget(maxBytes: number): BufferBudget {
  let usedBytes = 0;
  let dropReported = false;

  return {
    maxBytes,
    get usedBytes() {
      return usedBytes;
    },
    reserve(bytes, allowTemporaryOverflow) {
      if (bytes > maxBytes - usedBytes && !(allowTemporaryOverflow && usedBytes === 0)) {
        const reportDrop = !dropReported;
        dropReported = true;
        return { reserved: false, reportDrop };
      }
      usedBytes += bytes;
      return { reserved: true, reportDrop: false };
    },
    release(bytes) {
      usedBytes = Math.max(0, usedBytes - bytes);
      if (usedBytes < maxBytes) {
        dropReported = false;
      }
    },
  };
}

const makeThreadWriter = Effect.fnUntraced(function* (input: {
  readonly filePath: string;
  readonly maxBytes: number;
  readonly maxFiles: number;
  readonly batchWindowMs: number;
  readonly bufferBudget: BufferBudget;
  readonly streamLabel: string;
}): Effect.fn.Return<ThreadWriter | undefined> {
  const sinkResult = yield* Effect.sync(() => {
    try {
      return {
        ok: true as const,
        sink: new RotatingFileSink({
          filePath: input.filePath,
          maxBytes: input.maxBytes,
          maxFiles: input.maxFiles,
          throwOnError: true,
          asyncInit: true,
        }),
      };
    } catch (error) {
      return { ok: false as const, error };
    }
  });

  if (!sinkResult.ok) {
    yield* logWarning("failed to initialize provider thread log file", {
      filePath: input.filePath,
      error: sinkResult.error,
    });
    return undefined;
  }

  const sink = sinkResult.sink;
  const scope = yield* Scope.make();
  const flushSemaphore = yield* Semaphore.make(1);
  const initialRetryDelayMs =
    input.batchWindowMs > 0 ? input.batchWindowMs : DEFAULT_BATCH_WINDOW_MS;
  let closed = false;
  let flushScheduled = false;
  let immediateFlushScheduled = false;
  let recovering = false;
  let failureReported = false;
  let oversizedRecordWarningReported = false;
  let nextRetryDelayMs = initialRetryDelayMs;
  let bufferedBytes = 0;
  let buffer: Array<{ readonly line: string; readonly bytes: number }> = [];

  type FlushAttemptResult =
    | { readonly ok: true; readonly attempted: boolean }
    | {
        readonly ok: false;
        readonly error: unknown;
        readonly droppedRecords: number;
        readonly droppedBytes: number;
      };

  const runFlushAsync = (allowDuringBackoff: boolean) =>
    flushSemaphore.withPermits(1)(
      Effect.gen(function* () {
        if (buffer.length === 0 || (!allowDuringBackoff && recovering)) {
          return {
            result: { ok: true as const, attempted: false } satisfies FlushAttemptResult,
            reportFailure: false,
          };
        }

        const messages = buffer;
        buffer = [];
        bufferedBytes = 0;
        let persistedCount = 0;
        let failureError: unknown = undefined;
        let failed = false;

        while (persistedCount < messages.length) {
          const firstMessage = messages[persistedCount];
          if (!firstMessage) {
            break;
          }
          let nextIndex = persistedCount + 1;
          let chunkBytes = firstMessage.bytes;
          while (nextIndex < messages.length) {
            const nextMessage = messages[nextIndex];
            if (!nextMessage || chunkBytes + nextMessage.bytes > input.maxBytes) {
              break;
            }
            chunkBytes += nextMessage.bytes;
            nextIndex += 1;
          }
          const chunk = messages
            .slice(persistedCount, nextIndex)
            .map((message) => message.line)
            .join("");
          const writeOutcome = yield* Effect.tryPromise(() => sink.writeAsync(chunk)).pipe(
            Effect.as({ ok: true as const }),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          );
          if (!writeOutcome.ok) {
            failed = true;
            failureError = writeOutcome.error;
            break;
          }
          input.bufferBudget.release(chunkBytes);
          persistedCount = nextIndex;
        }

        if (!failed) {
          recovering = false;
          failureReported = false;
          nextRetryDelayMs = initialRetryDelayMs;
          return {
            result: { ok: true as const, attempted: true } satisfies FlushAttemptResult,
            reportFailure: false,
          };
        }

        buffer = [...messages.slice(persistedCount), ...buffer];
        bufferedBytes = buffer.reduce((total, message) => total + message.bytes, 0);
        let droppedRecords = 0;
        let droppedBytes = 0;
        while (input.bufferBudget.usedBytes > input.bufferBudget.maxBytes && buffer.length > 0) {
          const dropped = buffer.pop();
          if (!dropped) {
            break;
          }
          bufferedBytes -= dropped.bytes;
          input.bufferBudget.release(dropped.bytes);
          droppedRecords += 1;
          droppedBytes += dropped.bytes;
        }

        nextRetryDelayMs = recovering
          ? Math.min(MAX_RETRY_DELAY_MS, nextRetryDelayMs * 2)
          : initialRetryDelayMs;
        recovering = true;
        const reportFailure = !failureReported;
        failureReported = true;
        return {
          result: {
            ok: false as const,
            error: failureError,
            droppedRecords,
            droppedBytes,
          } satisfies FlushAttemptResult,
          reportFailure,
        };
      }).pipe(Effect.uninterruptible, Effect.withTracerEnabled(false)),
    );

  const reportFlushResult = (outcome: {
    readonly result: FlushAttemptResult;
    readonly reportFailure: boolean;
  }) =>
    outcome.result.ok || !outcome.reportFailure
      ? Effect.void
      : logWarning("provider event log batch flush failed", {
          filePath: input.filePath,
          error: outcome.result.error,
          droppedRecords: outcome.result.droppedRecords,
          droppedBytes: outcome.result.droppedBytes,
        });

  const flush = runFlushAsync(true).pipe(
    Effect.flatMap(reportFlushResult),
    Effect.withTracerEnabled(false),
  );

  function scheduleFlush(immediate = false): Effect.Effect<void> {
    const delayMs = immediate ? 0 : recovering ? nextRetryDelayMs : initialRetryDelayMs;
    const wait = delayMs > 0 ? Effect.sleep(`${delayMs} millis`) : Effect.void;
    return Effect.forkIn(
      wait.pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const outcome = yield* runFlushAsync(true);
            yield* reportFlushResult(outcome);

            const retry = yield* Effect.sync(() => {
              if (immediate) {
                immediateFlushScheduled = false;
              }
              if (closed || buffer.length === 0) {
                if (!immediate) {
                  flushScheduled = false;
                }
                return false;
              }
              if (immediate && flushScheduled) {
                return false;
              }
              flushScheduled = true;
              return true;
            });
            if (retry) {
              yield* scheduleFlush();
            }
          }),
        ),
      ),
      scope,
      { startImmediately: true },
    ).pipe(Effect.asVoid);
  }

  const writeMessage = (message: string) =>
    Effect.gen(function* () {
      const observedAt = DateTime.formatIso(yield* DateTime.now);
      const line = formatLogLine(input.streamLabel, observedAt, message);
      const bytes = Buffer.byteLength(line);

      const enqueueAttempt = (allowFlushRetry: boolean) =>
        Effect.sync(() => {
          if (closed) {
            return {
              kind: "done" as const,
              flushNow: false,
              schedule: false,
              scheduleImmediate: false,
              droppedBytes: 0,
              reportDrop: false,
              reportOversized: false,
            };
          }
          if (bytes > input.maxBytes) {
            const reportOversized = !oversizedRecordWarningReported;
            oversizedRecordWarningReported = true;
            return {
              kind: "done" as const,
              flushNow: false,
              schedule: false,
              scheduleImmediate: false,
              droppedBytes: bytes,
              reportDrop: false,
              reportOversized,
            };
          }
          if (
            allowFlushRetry &&
            !recovering &&
            bytes > input.bufferBudget.maxBytes - input.bufferBudget.usedBytes &&
            input.bufferBudget.usedBytes > 0
          ) {
            // A healthy disk may still be draining an asynchronous batch flush.
            // Wait for flush backpressure to free budget instead of dropping.
            return { kind: "drain_and_retry" as const };
          }
          const reservation = input.bufferBudget.reserve(bytes, !recovering);
          if (!reservation.reserved) {
            return {
              kind: "done" as const,
              flushNow: false,
              schedule: false,
              scheduleImmediate: false,
              droppedBytes: bytes,
              reportDrop: reservation.reportDrop,
              reportOversized: false,
            };
          }
          buffer.push({ line, bytes });
          bufferedBytes += bytes;

          // Synchronous flush only when batching is disabled or the byte budget is full;
          // reaching the record-count threshold kicks off an immediate background flush
          // so hot send/streaming callers do not stall on disk I/O.
          if (
            !recovering &&
            (input.batchWindowMs <= 0 || bufferedBytes >= input.bufferBudget.maxBytes)
          ) {
            return {
              kind: "done" as const,
              flushNow: true,
              schedule: false,
              scheduleImmediate: false,
              droppedBytes: 0,
              reportDrop: false,
              reportOversized: false,
            };
          }

          if (!recovering && buffer.length >= FLUSH_BUFFER_THRESHOLD && !immediateFlushScheduled) {
            immediateFlushScheduled = true;
            return {
              kind: "done" as const,
              flushNow: false,
              schedule: true,
              scheduleImmediate: true,
              droppedBytes: 0,
              reportDrop: false,
              reportOversized: false,
            };
          }

          if (!flushScheduled && (input.batchWindowMs > 0 || recovering)) {
            flushScheduled = true;
            return {
              kind: "done" as const,
              flushNow: false,
              schedule: true,
              scheduleImmediate: false,
              droppedBytes: 0,
              reportDrop: false,
              reportOversized: false,
            };
          }
          return {
            kind: "done" as const,
            flushNow: false,
            schedule: false,
            scheduleImmediate: false,
            droppedBytes: 0,
            reportDrop: false,
            reportOversized: false,
          };
        });

      const firstAttempt = yield* enqueueAttempt(true);
      const action =
        firstAttempt.kind === "drain_and_retry"
          ? yield* flush.pipe(Effect.andThen(enqueueAttempt(false)))
          : firstAttempt;
      if (action.kind !== "done") {
        return;
      }
      if (action.reportOversized) {
        yield* logWarning("provider event log record exceeds file limit; dropping record", {
          filePath: input.filePath,
          maxBytes: input.maxBytes,
          droppedRecords: 1,
          droppedBytes: action.droppedBytes,
        });
      }
      if (action.reportDrop) {
        yield* logWarning("provider event log buffer limit reached; dropping record", {
          filePath: input.filePath,
          maxBufferedBytes: input.bufferBudget.maxBytes,
          bufferedBytes: input.bufferBudget.usedBytes,
          droppedRecords: 1,
          droppedBytes: action.droppedBytes,
        });
      }
      let scheduleAfterFlush = action.schedule;
      if (action.flushNow) {
        const outcome = yield* runFlushAsync(false);
        yield* reportFlushResult(outcome);
        if ((!outcome.result.ok || recovering) && !closed && buffer.length > 0 && !flushScheduled) {
          flushScheduled = true;
          scheduleAfterFlush = true;
        }
      }
      if (scheduleAfterFlush) {
        yield* scheduleFlush(action.scheduleImmediate);
      }
    }).pipe(Effect.uninterruptible, Effect.withTracerEnabled(false));

  const close = Effect.gen(function* () {
    closed = true;
    yield* Scope.close(scope, Exit.void);
    yield* flush;
    yield* Effect.sync(() => {
      input.bufferBudget.release(bufferedBytes);
      bufferedBytes = 0;
      buffer = [];
    });
  }).pipe(Effect.withTracerEnabled(false));

  return {
    writeMessage,
    close: () => close,
  } satisfies ThreadWriter;
});

export const makeEventNdjsonLogger = Effect.fnUntraced(function* (
  filePath: string,
  options: EventNdjsonLoggerOptions,
): Effect.fn.Return<EventNdjsonLogger | undefined> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const batchWindowMs = options.batchWindowMs ?? DEFAULT_BATCH_WINDOW_MS;
  const requestedMaxBufferedBytes = options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
  const maxBufferedBytes = Number.isFinite(requestedMaxBufferedBytes)
    ? Math.max(1, Math.trunc(requestedMaxBufferedBytes))
    : DEFAULT_MAX_BUFFERED_BYTES;
  const streamLabel = resolveStreamLabel(options.stream);

  const directoryReady = yield* Effect.sync(() => {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      return true;
    } catch (error) {
      return { ok: false as const, error };
    }
  });
  if (directoryReady !== true) {
    yield* logWarning("failed to create provider event log directory", {
      filePath,
      error: directoryReady.error,
    });
    return undefined;
  }

  const stateRef = yield* SynchronizedRef.make<LoggerState>({
    threadWriters: new Map(),
    failedSegments: new Set(),
  });
  // Lock-free fast-path mirror updated under `stateRef` so hot writes avoid
  // acquiring the `SynchronizedRef` semaphore once a thread writer exists.
  const threadWritersFastPath = new Map<string, ThreadWriter>();
  const failedSegmentsFastPath = new Set<string>();
  const bufferBudget = makeBufferBudget(maxBufferedBytes);

  const resolveThreadWriter = (threadSegment: string): Effect.Effect<ThreadWriter | undefined> => {
    if (failedSegmentsFastPath.has(threadSegment)) {
      return Effect.succeed(undefined);
    }
    const fastExisting = threadWritersFastPath.get(threadSegment);
    if (fastExisting !== undefined) {
      return Effect.succeed(fastExisting);
    }
    return SynchronizedRef.modifyEffect(stateRef, (state) => {
      if (state.failedSegments.has(threadSegment)) {
        return Effect.succeed([undefined, state] as const);
      }

      const existing = state.threadWriters.get(threadSegment);
      if (existing) {
        return Effect.succeed([existing, state] as const);
      }

      return makeThreadWriter({
        filePath: path.join(path.dirname(filePath), `${threadSegment}.log`),
        maxBytes,
        maxFiles,
        batchWindowMs,
        bufferBudget,
        streamLabel,
      }).pipe(
        Effect.map((writer) => {
          if (!writer) {
            const nextFailedSegments = new Set(state.failedSegments);
            nextFailedSegments.add(threadSegment);
            failedSegmentsFastPath.add(threadSegment);
            return [
              undefined,
              {
                ...state,
                failedSegments: nextFailedSegments,
              },
            ] as const;
          }

          const nextThreadWriters = new Map(state.threadWriters);
          nextThreadWriters.set(threadSegment, writer);
          threadWritersFastPath.set(threadSegment, writer);
          return [
            writer,
            {
              ...state,
              threadWriters: nextThreadWriters,
            },
          ] as const;
        }),
      );
    });
  };

  const write = Effect.fnUntraced(function* (event: unknown, threadId: ThreadId | null) {
    const threadSegment = resolveThreadSegment(threadId);
    const serialized = yield* toLogMessage(event);
    if (!serialized) {
      return;
    }
    const message = options.scrubLine === undefined ? serialized : options.scrubLine(serialized);

    const writer = yield* resolveThreadWriter(threadSegment);
    if (!writer) {
      return;
    }

    yield* writer.writeMessage(message);
  });

  const close = Effect.fnUntraced(function* () {
    yield* SynchronizedRef.modifyEffect(stateRef, (state) =>
      Effect.gen(function* () {
        threadWritersFastPath.clear();
        failedSegmentsFastPath.clear();
        for (const writer of state.threadWriters.values()) {
          yield* writer.close();
        }

        return [
          undefined,
          {
            threadWriters: new Map<string, ThreadWriter>(),
            failedSegments: new Set<string>(),
          },
        ] as const;
      }),
    );
  });

  const keepStreamFragments = options.keepStreamFragments === true;
  const logDirectory = path.dirname(filePath);
  const hasActivePath = (candidatePath: string): boolean => {
    if (path.dirname(candidatePath) !== logDirectory) {
      return false;
    }
    const baseName = path.basename(candidatePath);
    const segment = baseName.replace(PROVIDER_LOG_FILE_NAME_PATTERN, "");
    return segment.length > 0 && threadWritersFastPath.has(segment);
  };

  return {
    filePath,
    keepsStreamFragments: keepStreamFragments,
    hasActivePath,
    write: (event, threadId, writeOptions) =>
      writeOptions?.streamFragment === true && !keepStreamFragments
        ? Effect.void
        : write(event, threadId).pipe(Effect.withTracerEnabled(false)),
    close,
  } satisfies EventNdjsonLogger;
});
