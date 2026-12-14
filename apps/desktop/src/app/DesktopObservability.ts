import {
  makeLocalFileTracer,
  makeTraceSink,
  type TraceRecordHead,
} from "@threadlines/shared/observability";
import { parsePersistedServerObservabilitySettings } from "@threadlines/shared/serverSettings";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as References from "effect/References";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Tracer from "effect/Tracer";
import { OtlpExporter, OtlpSerialization, OtlpTracer } from "effect/observability";

import * as DesktopDataMigration from "./DesktopDataMigration.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { renameWithWindowsRetry } from "./desktopAtomicWrite.ts";

const DESKTOP_LOG_FILE_MAX_BYTES = 10 * 1024 * 1024;
const DESKTOP_LOG_FILE_MAX_FILES = 10;
const DESKTOP_LOG_BATCH_WINDOW_MS = 25;
const DESKTOP_LOG_BATCH_MAX_BYTES = 16 * 1024;
const DESKTOP_BACKEND_CHILD_LOG_FIBER_ID = "#backend-child";
const DESKTOP_TRACE_BATCH_WINDOW_MS = 200;
const DESKTOP_SLOW_TRACE_RECORD_THRESHOLD_MS = 1_000;
const DESKTOP_TRACE_SAMPLE_MODULO = 20;

const sampledDesktopSpanNames = new Set([
  "desktop.backdropMonitor.setBackdropActive",
  "desktop.ipc.invoke",
  "desktop.ipc.preview.memory",
  "desktop.ipc.preview.setLifecycle",
  "PreviewAutomation.attach",
  "PreviewAutomation.attachDebugger",
  "PreviewAutomation.setLifecycle",
]);

function traceSampleHash(input: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return hash >>> 0;
}

export function shouldRecordDesktopLocalTrace(record: TraceRecordHead): boolean {
  if (record.durationMs >= DESKTOP_SLOW_TRACE_RECORD_THRESHOLD_MS || record.events.length > 0) {
    return true;
  }
  if (
    record.type === "effect-span" &&
    record.exit !== undefined &&
    record.exit._tag !== "Success"
  ) {
    return true;
  }
  if (sampledDesktopSpanNames.has(record.name)) {
    return (
      traceSampleHash(`${record.traceId}:${record.spanId}:${record.name}`) %
        DESKTOP_TRACE_SAMPLE_MODULO ===
      0
    );
  }
  return true;
}

function isBrokenPipeError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "EPIPE"
  );
}

function ignoreDevelopmentConsoleBrokenPipe(stream: NodeJS.WriteStream): void {
  stream.on("error", (error) => {
    if (isBrokenPipeError(error)) {
      return;
    }

    throw error;
  });
}

ignoreDevelopmentConsoleBrokenPipe(process.stdout);
ignoreDevelopmentConsoleBrokenPipe(process.stderr);

export interface RotatingLogFileWriter {
  readonly writeBytes: (chunk: Uint8Array) => Effect.Effect<void>;
  readonly writeText: (chunk: string) => Effect.Effect<void>;
  readonly flush: Effect.Effect<void>;
}

export interface DesktopBackendOutputLogShape {
  readonly writeSessionBoundary: (input: {
    readonly phase: "START" | "END";
    readonly details: string;
  }) => Effect.Effect<void>;
  readonly writeOutputChunk: (
    streamName: "stdout" | "stderr",
    chunk: Uint8Array,
  ) => Effect.Effect<void>;
}

export class DesktopBackendOutputLog extends Context.Service<
  DesktopBackendOutputLog,
  DesktopBackendOutputLogShape
>()("threadlines/desktop/BackendOutputLog") {}

const textEncoder = new TextEncoder();
const stdoutTextDecoder = new TextDecoder();
const stderrTextDecoder = new TextDecoder();

export type DesktopLogAnnotations = Record<string, unknown>;

export interface DesktopComponentLogger {
  readonly annotate: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    annotations?: DesktopLogAnnotations,
  ) => Effect.Effect<A, E, R>;
  readonly logDebug: (message: string, annotations?: DesktopLogAnnotations) => Effect.Effect<void>;
  readonly logInfo: (message: string, annotations?: DesktopLogAnnotations) => Effect.Effect<void>;
  readonly logWarning: (
    message: string,
    annotations?: DesktopLogAnnotations,
  ) => Effect.Effect<void>;
  readonly logError: (message: string, annotations?: DesktopLogAnnotations) => Effect.Effect<void>;
}

export function makeComponentLogger(component: string): DesktopComponentLogger {
  const annotate: DesktopComponentLogger["annotate"] = (effect, annotations) =>
    effect.pipe(
      Effect.annotateLogs({
        component,
        ...annotations,
      }),
    );

  return {
    annotate,
    logDebug: (message, annotations) => annotate(Effect.logDebug(message), annotations),
    logInfo: (message, annotations) => annotate(Effect.logInfo(message), annotations),
    logWarning: (message, annotations) => annotate(Effect.logWarning(message), annotations),
    logError: (message, annotations) => annotate(Effect.logError(message), annotations),
  };
}

class DesktopLogFileWriterConfigurationError extends Data.TaggedError(
  "DesktopLogFileWriterConfigurationError",
)<{
  readonly option: "maxBytes" | "maxFiles";
  readonly value: number;
}> {
  override get message() {
    return `${this.option} must be >= 1 (received ${this.value})`;
  }
}

type DesktopLogFileWriterError =
  | DesktopLogFileWriterConfigurationError
  | PlatformError.PlatformError;

const sanitizeLogValue = (value: string): string => value.replace(/\s+/g, " ").trim();

const DesktopBackendChildLogRecord = Schema.Struct({
  message: Schema.String,
  level: Schema.Literals(["INFO", "ERROR"]),
  timestamp: Schema.String,
  annotations: Schema.Record(Schema.String, Schema.Unknown),
  spans: Schema.Record(Schema.String, Schema.Unknown),
  fiberId: Schema.String,
});

const encodeDesktopBackendChildLogRecord = Schema.encodeEffect(
  Schema.fromJsonString(DesktopBackendChildLogRecord),
);

const DesktopBackendOutputLogNoop: DesktopBackendOutputLogShape = {
  writeSessionBoundary: () => Effect.void,
  writeOutputChunk: () => Effect.void,
};

const currentDesktopRunId = Effect.gen(function* () {
  const annotations = yield* References.CurrentLogAnnotations;
  const runId = annotations.runId;
  return typeof runId === "string" && runId.length > 0 ? runId : "unknown";
});

const refreshFileSize = (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
): Effect.Effect<number, never> =>
  fileSystem.stat(filePath).pipe(
    Effect.map((stat) => Number(stat.size)),
    Effect.orElseSucceed(() => 0),
  );

const makeRotatingLogFileWriter = Effect.fn("makeRotatingLogFileWriter")(function* (input: {
  readonly filePath: string;
  readonly maxBytes?: number;
  readonly maxFiles?: number;
}): Effect.fn.Return<
  RotatingLogFileWriter,
  DesktopLogFileWriterError,
  FileSystem.FileSystem | Path.Path | Scope.Scope
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const writerScope = yield* Scope.Scope;
  const maxBytes = input.maxBytes ?? DESKTOP_LOG_FILE_MAX_BYTES;
  const maxFiles = input.maxFiles ?? DESKTOP_LOG_FILE_MAX_FILES;
  const directory = path.dirname(input.filePath);
  const baseName = path.basename(input.filePath);

  if (maxBytes < 1) {
    return yield* new DesktopLogFileWriterConfigurationError({
      option: "maxBytes",
      value: maxBytes,
    });
  }
  if (maxFiles < 1) {
    return yield* new DesktopLogFileWriterConfigurationError({
      option: "maxFiles",
      value: maxFiles,
    });
  }

  yield* fileSystem.makeDirectory(directory, { recursive: true });

  const withSuffix = (index: number) => `${input.filePath}.${index}`;
  const currentSize = yield* Ref.make(yield* refreshFileSize(fileSystem, input.filePath));
  const mutex = yield* Semaphore.make(1);
  let pendingChunks: Array<Uint8Array> = [];
  let pendingBytes = 0;
  let flushTimer: Fiber.Fiber<void, never> | null = null;
  let closed = false;

  const pruneOverflowBackups = Effect.gen(function* () {
    const entries = yield* fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
    for (const entry of entries) {
      if (!entry.startsWith(`${baseName}.`)) continue;
      const suffix = Number(entry.slice(baseName.length + 1));
      if (!Number.isInteger(suffix) || suffix <= maxFiles) continue;
      yield* fileSystem.remove(path.join(directory, entry), { force: true }).pipe(Effect.ignore);
    }
  });

  const rotate = Effect.gen(function* () {
    yield* fileSystem.remove(withSuffix(maxFiles), { force: true }).pipe(Effect.ignore);
    for (let index = maxFiles - 1; index >= 1; index -= 1) {
      const source = withSuffix(index);
      const sourceExists = yield* fileSystem.exists(source).pipe(Effect.orElseSucceed(() => false));
      if (sourceExists) {
        yield* renameWithWindowsRetry(fileSystem, source, withSuffix(index + 1));
      }
    }
    const currentExists = yield* fileSystem
      .exists(input.filePath)
      .pipe(Effect.orElseSucceed(() => false));
    if (currentExists) {
      yield* renameWithWindowsRetry(fileSystem, input.filePath, withSuffix(1));
    }
    yield* Ref.set(currentSize, 0);
  }).pipe(
    Effect.catch(() =>
      refreshFileSize(fileSystem, input.filePath).pipe(
        Effect.flatMap((size) => Ref.set(currentSize, size)),
      ),
    ),
  );

  const writeCombinedLocked = (combined: Uint8Array): Effect.Effect<void> =>
    Effect.gen(function* () {
      const beforeSize = yield* Ref.get(currentSize);
      if (beforeSize > 0 && beforeSize + combined.byteLength > maxBytes) {
        yield* rotate;
      }

      yield* fileSystem.writeFile(input.filePath, combined, { flag: "a" });
      const afterSize = (yield* Ref.get(currentSize)) + combined.byteLength;
      yield* Ref.set(currentSize, afterSize);

      if (afterSize > maxBytes) {
        yield* rotate;
      }
    }).pipe(
      Effect.catch(() =>
        refreshFileSize(fileSystem, input.filePath).pipe(
          Effect.flatMap((size) => Ref.set(currentSize, size)),
        ),
      ),
    );

  const flushPending: Effect.Effect<void> = mutex.withPermits(1)(
    Effect.gen(function* () {
      if (pendingChunks.length === 0) {
        return;
      }
      const chunks = pendingChunks;
      const totalBytes = pendingBytes;
      pendingChunks = [];
      pendingBytes = 0;

      let combined: Uint8Array;
      if (chunks.length === 1) {
        combined = chunks[0]!;
      } else {
        combined = new Uint8Array(totalBytes);
        let offset = 0;
        for (const chunk of chunks) {
          combined.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }
      yield* writeCombinedLocked(combined);
    }).pipe(Effect.uninterruptible),
  );

  const flush: Effect.Effect<void> = Effect.gen(function* () {
    const timer = flushTimer;
    flushTimer = null;
    if (timer !== null) {
      yield* Fiber.interrupt(timer).pipe(Effect.ignore);
    }
    yield* flushPending;
  });

  const writeBytes = (chunk: Uint8Array): Effect.Effect<void> => {
    if (chunk.byteLength === 0) return Effect.void;

    return Effect.gen(function* () {
      pendingChunks.push(chunk);
      pendingBytes += chunk.byteLength;

      if (closed || pendingBytes >= DESKTOP_LOG_BATCH_MAX_BYTES) {
        yield* flush;
        return;
      }

      if (flushTimer === null) {
        flushTimer = yield* Effect.sleep(`${DESKTOP_LOG_BATCH_WINDOW_MS} millis`).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              flushTimer = null;
              yield* flushPending;
            }),
          ),
          Effect.forkIn(writerScope),
        );
      }
    });
  };

  yield* pruneOverflowBackups;
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
    }).pipe(Effect.andThen(flush), Effect.ignore),
  );

  return {
    writeBytes,
    writeText: (chunk) => writeBytes(textEncoder.encode(chunk)),
    flush,
  } satisfies RotatingLogFileWriter;
});

const readPersistedOtlpTracesUrl: Effect.Effect<
  Option.Option<string>,
  never,
  FileSystem.FileSystem | DesktopEnvironment.DesktopEnvironment
> = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const raw = yield* fileSystem.readFileString(environment.serverSettingsPath).pipe(Effect.option);
  if (Option.isNone(raw)) {
    return Option.none();
  }

  const parsed = parsePersistedServerObservabilitySettings(raw.value);
  return Option.fromNullishOr(parsed.otlpTracesUrl);
});

const resolveOtlpTracesUrl = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (Option.isSome(environment.otlpTracesUrl)) {
    return environment.otlpTracesUrl;
  }
  return yield* readPersistedOtlpTracesUrl;
});

const writeDevelopmentConsoleOutput = (
  streamName: "stdout" | "stderr",
  chunk: Uint8Array,
): Effect.Effect<void> =>
  Effect.sync(() => {
    const output = streamName === "stderr" ? process.stderr : process.stdout;
    try {
      output.write(chunk);
    } catch (error) {
      if (!isBrokenPipeError(error)) {
        throw error;
      }
    }
  }).pipe(Effect.ignore);

const writeBackendChildLogRecord = Effect.fn("desktop.observability.writeBackendChildLogRecord")(
  function* (
    logFile: RotatingLogFileWriter,
    input: {
      readonly message: string;
      readonly level: "INFO" | "ERROR";
      readonly annotations: Record<string, unknown>;
    },
  ): Effect.fn.Return<void> {
    return yield* Effect.gen(function* () {
      const timestamp = DateTime.formatIso(yield* DateTime.now);
      const encoded = yield* encodeDesktopBackendChildLogRecord({
        message: input.message,
        level: input.level,
        timestamp,
        annotations: input.annotations,
        spans: {},
        fiberId: DESKTOP_BACKEND_CHILD_LOG_FIBER_ID,
      });
      yield* logFile.writeText(`${encoded}\n`);
    }).pipe(Effect.ignore({ log: true }));
  },
);

const backendOutputLogLayer = Layer.effect(
  DesktopBackendOutputLog,
  Effect.gen(function* () {
    yield* DesktopDataMigration.DesktopDataMigration;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;

    const writer = yield* makeRotatingLogFileWriter({
      filePath: environment.path.join(environment.logDir, "server-child.log"),
    }).pipe(Effect.option);

    return Option.match(writer, {
      onNone: () => DesktopBackendOutputLogNoop,
      onSome: (logFile) =>
        ({
          writeSessionBoundary: Effect.fn(
            "desktop.observability.backendOutput.writeSessionBoundary",
          )(function* ({ phase, details }) {
            const runId = yield* currentDesktopRunId;
            yield* writeBackendChildLogRecord(logFile, {
              message: `backend child process session ${phase.toLowerCase()}`,
              level: "INFO",
              annotations: {
                component: "desktop-backend-child",
                runId,
                phase,
                details: sanitizeLogValue(details),
              },
            });
            yield* logFile.flush;
          }),
          writeOutputChunk: Effect.fn("desktop.observability.backendOutput.writeOutputChunk")(
            function* (streamName, chunk) {
              if (environment.isDevelopment) {
                yield* writeDevelopmentConsoleOutput(streamName, chunk);
              }
              const runId = yield* currentDesktopRunId;
              yield* writeBackendChildLogRecord(logFile, {
                message: "backend child process output",
                level: streamName === "stderr" ? "ERROR" : "INFO",
                annotations: {
                  component: "desktop-backend-child",
                  runId,
                  stream: streamName,
                  text: (streamName === "stderr" ? stderrTextDecoder : stdoutTextDecoder).decode(
                    chunk,
                    { stream: true },
                  ),
                },
              });
            },
          ),
        }) satisfies DesktopBackendOutputLogShape,
    });
  }),
);

const desktopLoggerLayer = Layer.mergeAll(
  Logger.layer([Logger.consolePretty(), Logger.tracerLogger], { mergeWithExisting: false }),
  Layer.succeed(References.MinimumLogLevel, "Info"),
);

const tracerLayer = Layer.unwrap(
  Effect.gen(function* () {
    yield* DesktopDataMigration.DesktopDataMigration;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const otlpTracesUrl = yield* resolveOtlpTracesUrl;
    const tracePath = environment.path.join(environment.logDir, "desktop.trace.ndjson");
    const sink = yield* makeTraceSink({
      filePath: tracePath,
      maxBytes: DESKTOP_LOG_FILE_MAX_BYTES,
      maxFiles: DESKTOP_LOG_FILE_MAX_FILES,
      batchWindowMs: DESKTOP_TRACE_BATCH_WINDOW_MS,
    });
    const delegate = Option.isNone(otlpTracesUrl)
      ? undefined
      : yield* OtlpTracer.make({
          url: otlpTracesUrl.value,
          exportInterval: `${environment.otlpExportIntervalMs} millis`,
          resource: {
            serviceName: "desktop",
            attributes: {
              "service.runtime": "desktop",
              "service.mode": environment.isDevelopment ? "development" : "packaged",
            },
          },
        });
    const tracer = yield* makeLocalFileTracer({
      filePath: tracePath,
      maxBytes: DESKTOP_LOG_FILE_MAX_BYTES,
      maxFiles: DESKTOP_LOG_FILE_MAX_FILES,
      batchWindowMs: DESKTOP_TRACE_BATCH_WINDOW_MS,
      sink,
      shouldRecord: shouldRecordDesktopLocalTrace,
      ...(delegate ? { delegate } : {}),
    });

    return Layer.succeed(Tracer.Tracer, tracer);
  }),
).pipe(Layer.provideMerge(Layer.mergeAll(OtlpSerialization.layerJson, OtlpExporter.layerFlusher)));

export const layer = Layer.mergeAll(
  backendOutputLogLayer,
  desktopLoggerLayer,
  tracerLayer,
  Layer.succeed(Tracer.MinimumTraceLevel, "Info"),
  Layer.succeed(References.TracerTimingEnabled, true),
);
