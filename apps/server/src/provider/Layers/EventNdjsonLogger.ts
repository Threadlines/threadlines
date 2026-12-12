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
const DEFAULT_MAX_FILES = 4;
const DEFAULT_BATCH_WINDOW_MS = 200;
const MAX_RETRY_DELAY_MS = 30_000;
const FLUSH_BUFFER_THRESHOLD = 32;
const DEFAULT_MAX_BUFFERED_BYTES = 1024 * 1024;
const GLOBAL_THREAD_SEGMENT = "_global";
const LOG_SCOPE = "provider-observability";
const DEFAULT_ROTATION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const DEFAULT_LOG_CLEANUP_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000;
const DEFAULT_LOG_CLEANUP_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const DEFAULT_LOG_CLEANUP_PROTECT_RECENT_MS = 24 * 60 * 60 * 1_000;
const PROVIDER_LOG_FILE_NAME_PATTERN = /\.log(?:\.\d+)?$/;
const ACTIVE_LOG_FILE_NAME_PATTERN = /^(.+)\.log$/;
const ROTATED_LOG_FILE_NAME_PATTERN = /\.log\.(\d+)$/;
const BASE64_REDACTION_MIN_PAYLOAD_CHARS = 4_096;
const DATA_URL_BASE64_MARKER = ";base64,";
const DATA_URL_SCHEME = "data:";
const SLASH_CHAR_CODE = "/".charCodeAt(0);
const SEMICOLON_CHAR_CODE = ";".charCodeAt(0);
const BACKSLASH_CHAR_CODE = "\\".charCodeAt(0);
const ASCII_ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

function makeAsciiCharTable(chars: string): Uint8Array {
  const table = new Uint8Array(128);
  for (let index = 0; index < chars.length; index += 1) {
    table[chars.charCodeAt(index)] = 1;
  }
  return table;
}

const BASE64_CHAR_TABLE = makeAsciiCharTable(`${ASCII_ALNUM}+/=_-`);
const MIME_TOKEN_CHAR_TABLE = makeAsciiCharTable(`${ASCII_ALNUM}.+-`);
const MIME_PARAM_CHAR_TABLE = makeAsciiCharTable(`${ASCII_ALNUM}.=+-`);
const MIME_SCAN_CHAR_TABLE = makeAsciiCharTable(`${ASCII_ALNUM}.=+-/;`);

const BASE64_JSON_FIELD_DELIMITERS: ReadonlyArray<{
  readonly prefix: string;
  readonly closing: string;
}> = [
  { prefix: '"data":"', closing: '"' },
  { prefix: '\\"data\\":\\"', closing: '\\"' },
  { prefix: '"base64Data":"', closing: '"' },
  { prefix: '\\"base64Data\\":\\"', closing: '\\"' },
  { prefix: '"b64_json":"', closing: '"' },
  { prefix: '\\"b64_json\\":\\"', closing: '\\"' },
  { prefix: '"result":"', closing: '"' },
  { prefix: '\\"result\\":\\"', closing: '\\"' },
];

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
  /** True when this logger currently holds an open writer for the active base file `filePath`. */
  readonly hasActivePath?: (filePath: string) => boolean;
  /** Closes and removes thread writers that have had no activity for at least `maxIdleMs`. */
  readonly evictIdleWriters?: (maxIdleMs: number, nowMs?: number) => Effect.Effect<number>;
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
  readonly maxRotationAgeMs?: number;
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
  writeMessage: (message: string) => Effect.Effect<boolean>;
  isIdle: (cutoffMs: number) => boolean;
  markClosed: () => void;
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

function getLogRotationIndex(filePath: string): number {
  const match = ROTATED_LOG_FILE_NAME_PATTERN.exec(path.basename(filePath));
  if (!match?.[1]) {
    return 0;
  }
  const index = Number.parseInt(match[1], 10);
  return Number.isFinite(index) && index > 0 ? index : 0;
}

function isInCharTable(table: Uint8Array, charCode: number): boolean {
  return charCode < 128 && table[charCode] === 1;
}

function isValidDataUrlMimeType(line: string, start: number, end: number): boolean {
  if (start === end) {
    return true;
  }
  let index = start;
  const typeStart = index;
  while (index < end && isInCharTable(MIME_TOKEN_CHAR_TABLE, line.charCodeAt(index))) {
    index += 1;
  }
  if (index === typeStart || index >= end || line.charCodeAt(index) !== SLASH_CHAR_CODE) {
    return false;
  }
  index += 1;
  const subtypeStart = index;
  while (index < end && isInCharTable(MIME_TOKEN_CHAR_TABLE, line.charCodeAt(index))) {
    index += 1;
  }
  if (index === subtypeStart) {
    return false;
  }
  while (index < end) {
    if (line.charCodeAt(index) !== SEMICOLON_CHAR_CODE) {
      return false;
    }
    index += 1;
    const paramStart = index;
    while (index < end && isInCharTable(MIME_PARAM_CHAR_TABLE, line.charCodeAt(index))) {
      index += 1;
    }
    if (index === paramStart) {
      return false;
    }
  }
  return true;
}

function hasOddPrecedingBackslashes(line: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && line.charCodeAt(i) === BACKSLASH_CHAR_CODE; i -= 1) {
    backslashes += 1;
  }
  return (backslashes & 1) === 1;
}

function redactDataUrlBase64Payloads(line: string): string {
  let markerIndex = line.indexOf(DATA_URL_BASE64_MARKER, 0);
  if (markerIndex === -1) {
    return line;
  }
  let parts: Array<string> | undefined;
  let cursor = 0;
  while (markerIndex !== -1) {
    let mimeStart = markerIndex;
    while (
      mimeStart > cursor &&
      isInCharTable(MIME_SCAN_CHAR_TABLE, line.charCodeAt(mimeStart - 1))
    ) {
      mimeStart -= 1;
    }
    const schemeStart = mimeStart - DATA_URL_SCHEME.length;
    if (
      schemeStart >= cursor &&
      line.startsWith(DATA_URL_SCHEME, schemeStart) &&
      isValidDataUrlMimeType(line, mimeStart, markerIndex)
    ) {
      const payloadStart = markerIndex + DATA_URL_BASE64_MARKER.length;
      let payloadEnd = payloadStart;
      while (
        payloadEnd < line.length &&
        isInCharTable(BASE64_CHAR_TABLE, line.charCodeAt(payloadEnd))
      ) {
        payloadEnd += 1;
      }
      const payloadLength = payloadEnd - payloadStart;
      if (payloadLength >= BASE64_REDACTION_MIN_PAYLOAD_CHARS) {
        parts ??= [];
        parts.push(line.slice(cursor, payloadStart), `[base64 omitted: ${payloadLength} chars]`);
        cursor = payloadEnd;
      }
      markerIndex = line.indexOf(DATA_URL_BASE64_MARKER, payloadEnd);
      continue;
    }
    markerIndex = line.indexOf(DATA_URL_BASE64_MARKER, markerIndex + DATA_URL_BASE64_MARKER.length);
  }
  if (parts === undefined) {
    return line;
  }
  parts.push(line.slice(cursor));
  return parts.join("");
}

function redactJsonFieldBase64Payloads(line: string, prefix: string, closing: string): string {
  let matchIndex = line.indexOf(prefix, 0);
  if (matchIndex === -1) {
    return line;
  }
  let parts: Array<string> | undefined;
  let cursor = 0;
  while (matchIndex !== -1) {
    if (hasOddPrecedingBackslashes(line, matchIndex)) {
      matchIndex = line.indexOf(prefix, matchIndex + prefix.length);
      continue;
    }
    const payloadStart = matchIndex + prefix.length;
    let payloadEnd = payloadStart;
    while (
      payloadEnd < line.length &&
      isInCharTable(BASE64_CHAR_TABLE, line.charCodeAt(payloadEnd))
    ) {
      payloadEnd += 1;
    }
    const payloadLength = payloadEnd - payloadStart;
    if (
      payloadLength >= BASE64_REDACTION_MIN_PAYLOAD_CHARS &&
      line.startsWith(closing, payloadEnd)
    ) {
      parts ??= [];
      parts.push(line.slice(cursor, payloadStart), `[base64 omitted: ${payloadLength} chars]`);
      cursor = payloadEnd;
      matchIndex = line.indexOf(prefix, payloadEnd + closing.length);
      continue;
    }
    matchIndex = line.indexOf(prefix, payloadEnd > payloadStart ? payloadEnd : payloadStart);
  }
  if (parts === undefined) {
    return line;
  }
  parts.push(line.slice(cursor));
  return parts.join("");
}

/**
 * Redacts large inline base64 payloads without regex backtracking so multi-megabyte
 * image/audio attachments cannot overflow V8's stack. Handles both direct JSON fields
 * and singly-escaped JSON strings (such as raw ACP protocol log records).
 */
function redactLargeBase64Payloads(line: string): string {
  if (line.length <= BASE64_REDACTION_MIN_PAYLOAD_CHARS) {
    return line;
  }
  let next = redactDataUrlBase64Payloads(line);
  if (next.length <= BASE64_REDACTION_MIN_PAYLOAD_CHARS) {
    return next;
  }
  for (const { prefix, closing } of BASE64_JSON_FIELD_DELIMITERS) {
    next = redactJsonFieldBase64Payloads(next, prefix, closing);
    if (next.length <= BASE64_REDACTION_MIN_PAYLOAD_CHARS) {
      return next;
    }
  }
  return next;
}

export function cleanupProviderEventLogDirectory(
  directory: string,
  options: ProviderEventLogCleanupOptions = {},
): Effect.Effect<ProviderEventLogCleanupResult> {
  return Effect.gen(function* () {
    const readAt = yield* DateTime.now;
    const nowMs = options.nowMs ?? DateTime.toEpochMillis(readAt);
    const maxAgeMs = options.maxAgeMs ?? DEFAULT_LOG_CLEANUP_MAX_AGE_MS;
    const maxRotationAgeMs =
      options.maxRotationAgeMs ?? options.maxAgeMs ?? DEFAULT_ROTATION_MAX_AGE_MS;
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
          fs.promises.lstat(candidate.filePath),
        ).pipe(Effect.result);
        if (Result.isFailure(freshResult)) {
          if (!isFileNotFoundError(freshResult.failure)) {
            errorCount += 1;
          }
          return false;
        }
        const fresh = freshResult.success;
        if (
          options.isFileActive?.(candidate.filePath) ||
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
        Effect.tryPromise(() => fs.promises.lstat(filePath)).pipe(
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
      const ageLimit = getLogRotationIndex(candidate.filePath) > 0 ? maxRotationAgeMs : maxAgeMs;
      if (ageLimit >= 0 && nowMs - candidate.mtimeMs > ageLimit) {
        expired.push(candidate);
      } else {
        remaining.push(candidate);
      }
    }

    const skippedPaths = new Set<string>();
    yield* Effect.forEach(
      expired,
      (candidate) =>
        deleteCandidate(candidate).pipe(
          Effect.tap((deleted) =>
            Effect.sync(() => {
              if (!deleted) {
                skippedPaths.add(candidate.filePath);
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
      const olderCandidates = remaining
        .filter(
          (candidate) =>
            !skippedPaths.has(candidate.filePath) && candidate.mtimeMs < protectedAfterMs,
        )
        .toSorted((left, right) => left.mtimeMs - right.mtimeMs);

      for (const candidate of olderCandidates) {
        if (retainedBytes <= maxTotalBytes) {
          break;
        }
        if (yield* deleteCandidate(candidate)) {
          retainedBytes -= candidate.size;
        } else {
          skippedPaths.add(candidate.filePath);
        }
      }

      // If files within the recent window still exceed the total byte cap
      // (for example on a long-running server with many busy threads), prune
      // non-active rotated backups first and then oldest non-active logs.
      if (retainedBytes > maxTotalBytes) {
        const recentCandidates = remaining
          .filter(
            (candidate) =>
              !skippedPaths.has(candidate.filePath) && candidate.mtimeMs >= protectedAfterMs,
          )
          .toSorted((left, right) => {
            const leftRotation = getLogRotationIndex(left.filePath);
            const rightRotation = getLogRotationIndex(right.filePath);
            const leftIsRotated = leftRotation > 0;
            const rightIsRotated = rightRotation > 0;
            if (leftIsRotated !== rightIsRotated) {
              return leftIsRotated ? -1 : 1;
            }
            if (left.mtimeMs !== right.mtimeMs) {
              return left.mtimeMs - right.mtimeMs;
            }
            return rightRotation - leftRotation;
          });

        for (const candidate of recentCandidates) {
          if (retainedBytes <= maxTotalBytes) {
            break;
          }
          if (yield* deleteCandidate(candidate)) {
            retainedBytes -= candidate.size;
          }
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
  let activeFlushes = 0;
  let lastActivityMs = DateTime.toEpochMillis(yield* DateTime.now);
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
        activeFlushes += 1;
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
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (activeFlushes > 0) {
              activeFlushes -= 1;
            }
          }),
        ),
        Effect.uninterruptible,
        Effect.withTracerEnabled(false),
      ),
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

  const writeMessage = (message: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const observedAt = DateTime.formatIso(now);
      const observedAtMs = DateTime.toEpochMillis(now);
      const line = formatLogLine(input.streamLabel, observedAt, message);
      const bytes = Buffer.byteLength(line);

      const enqueueAttempt = (allowFlushRetry: boolean) =>
        Effect.sync(() => {
          if (closed) {
            return { kind: "closed" as const };
          }
          lastActivityMs = observedAtMs;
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
      if (action.kind === "closed") {
        return false;
      }
      if (action.kind !== "done") {
        return true;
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
      return true;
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
    isIdle: (cutoffMs) =>
      !closed &&
      activeFlushes === 0 &&
      buffer.length === 0 &&
      !flushScheduled &&
      !immediateFlushScheduled &&
      !recovering &&
      lastActivityMs <= cutoffMs,
    markClosed: () => {
      closed = true;
    },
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
  let loggerClosed = false;

  const resolveThreadWriter = (threadSegment: string): Effect.Effect<ThreadWriter | undefined> => {
    if (loggerClosed || failedSegmentsFastPath.has(threadSegment)) {
      return Effect.succeed(undefined);
    }
    const fastExisting = threadWritersFastPath.get(threadSegment);
    if (fastExisting !== undefined) {
      return Effect.succeed(fastExisting);
    }
    return SynchronizedRef.modifyEffect(stateRef, (state) => {
      if (loggerClosed || state.failedSegments.has(threadSegment)) {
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
    const prepared = yield* Effect.sync(() => {
      try {
        const redacted = redactLargeBase64Payloads(serialized);
        const message = options.scrubLine === undefined ? redacted : options.scrubLine(redacted);
        return { ok: true as const, value: message };
      } catch (error) {
        return { ok: false as const, error };
      }
    });
    if (!prepared.ok) {
      yield* logWarning("failed to prepare provider event log record", {
        errorName: prepared.error instanceof Error ? prepared.error.name : typeof prepared.error,
      });
      return;
    }
    const message = prepared.value;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (loggerClosed) {
        return;
      }
      const writer = yield* resolveThreadWriter(threadSegment);
      if (!writer) {
        return;
      }
      const accepted = yield* writer.writeMessage(message);
      if (accepted) {
        return;
      }
    }
  });

  const evictIdleWriters = Effect.fnUntraced(function* (
    maxIdleMs: number,
    nowMs?: number,
  ): Effect.fn.Return<number> {
    const resolvedNowMs = nowMs ?? DateTime.toEpochMillis(yield* DateTime.now);
    const cutoffMs = resolvedNowMs - Math.max(0, maxIdleMs);
    const evicted = yield* SynchronizedRef.modifyEffect(stateRef, (state) =>
      Effect.sync(() => {
        const toEvict: Array<ThreadWriter> = [];
        let nextThreadWriters: Map<string, ThreadWriter> | undefined;
        for (const [segment, writer] of state.threadWriters) {
          if (!writer.isIdle(cutoffMs)) {
            continue;
          }
          if (nextThreadWriters === undefined) {
            nextThreadWriters = new Map(state.threadWriters);
          }
          writer.markClosed();
          nextThreadWriters.delete(segment);
          threadWritersFastPath.delete(segment);
          toEvict.push(writer);
        }
        if (nextThreadWriters === undefined) {
          return [toEvict, state] as const;
        }
        return [
          toEvict,
          {
            ...state,
            threadWriters: nextThreadWriters,
          },
        ] as const;
      }),
    );
    for (const writer of evicted) {
      yield* writer.close();
    }
    return evicted.length;
  });

  const close = Effect.fnUntraced(function* () {
    const writers = yield* SynchronizedRef.modifyEffect(stateRef, (state) =>
      Effect.sync(() => {
        loggerClosed = true;
        threadWritersFastPath.clear();
        failedSegmentsFastPath.clear();
        const existingWriters = Array.from(state.threadWriters.values());
        for (const writer of existingWriters) {
          writer.markClosed();
        }
        return [
          existingWriters,
          {
            threadWriters: new Map<string, ThreadWriter>(),
            failedSegments: new Set<string>(),
          },
        ] as const;
      }),
    );
    for (const writer of writers) {
      yield* writer.close();
    }
  });

  const keepStreamFragments = options.keepStreamFragments === true;
  const logDirectory = path.dirname(filePath);
  const hasActivePath = (candidatePath: string): boolean => {
    if (path.dirname(candidatePath) !== logDirectory) {
      return false;
    }
    const match = ACTIVE_LOG_FILE_NAME_PATTERN.exec(path.basename(candidatePath));
    const segment = match?.[1];
    return segment !== undefined && segment.length > 0 && threadWritersFastPath.has(segment);
  };

  return {
    filePath,
    keepsStreamFragments: keepStreamFragments,
    hasActivePath,
    evictIdleWriters,
    write: (event, threadId, writeOptions) =>
      writeOptions?.streamFragment === true && !keepStreamFragments
        ? Effect.void
        : write(event, threadId).pipe(
            Effect.catchDefect((defect) =>
              logWarning("unexpected failure while writing provider event log record", {
                errorName: defect instanceof Error ? defect.name : typeof defect,
              }),
            ),
            Effect.withTracerEnabled(false),
          ),
    close,
  } satisfies EventNdjsonLogger;
});
