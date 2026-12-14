import {
  makeLocalFileTracer,
  makeTraceSink,
  type TraceRecordHead,
} from "@threadlines/shared/observability";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Tracer from "effect/Tracer";
import { OtlpExporter, OtlpMetrics, OtlpSerialization, OtlpTracer } from "effect/observability";

import { ServerConfig } from "../../config.ts";
import { ServerLoggerLive } from "../../serverLogger.ts";
import { BrowserTraceCollector } from "../Services/BrowserTraceCollector.ts";

// Exporters need the JSON codec plus the shared flush registry (one per layer build).
const otlpSerializationLayer = Layer.mergeAll(
  OtlpSerialization.layerJson,
  OtlpExporter.layerFlusher,
);
const SLOW_TRACE_RECORD_THRESHOLD_MS = 1_000;
const SQL_TRACE_SAMPLE_MODULO = 100;
const PROJECTION_TRACE_SAMPLE_MODULO = 20;
const PROCESS_TRACE_SAMPLE_MODULO = 20;
const PROVIDER_MESSAGE_TRACE_SAMPLE_MODULO = 100;

// Statement spans are named after the database (`db.system.name`, "sqlite"
// for ours) since effect 4.0.1; older trace files say "sql.execute". Since
// 4.1.2 a transaction's BEGIN, COMMIT and the like are spans of their own, so
// any span the SQL client tags with its database is sampled too.
const sampledSqlSpanNames = new Set(["sqlite", "sql.execute", "sql.transaction"]);
const isSqlSpan = (record: TraceRecordHead): boolean =>
  sampledSqlSpanNames.has(record.name) || record.attributes["db.system.name"] !== undefined;
const sampledProjectionSpanNames = new Set([
  "applyAllProjectorsForEvent",
  "applyPendingApprovalsProjection",
  "applyProjectsProjection",
  "applyThreadActivitiesProjection",
  "applyThreadMessagesProjection",
  "applyThreadProposedPlansProjection",
  "applyThreadSessionsProjection",
  "applyThreadTurnsProjection",
  "applyThreadsProjection",
  "decideOrchestrationCommand",
  "orchestration.command.thread.activity.append",
  "processDomainEvent",
  "processEvent",
  "refreshThreadShellSummary",
  "resolveThreadShell",
  "runProjectorForEvent",
]);
const sampledProcessSpanNames = new Set([
  "createTrace2Monitor",
  "processRunner.collectText",
  "processRunner.runProcessCore",
  "RepositoryIdentityResolver.resolve",
  "resolveRepositoryIdentityFromCacheKey",
  "runGitCommand",
  "VcsDriverRegistry.detect",
  "VcsProcess.run",
]);
/**
 * The Claude driver's spans for each message its CLI streams, a token chunk at
 * a time: several per chunk, most of the file while agents stream. Their log
 * lines live only in these records, so one carrying any is always kept.
 */
const sampledProviderMessageSpanNames = new Set([
  "emitPartialFileChangeProgress",
  "ensureAssistantTextBlock",
  "ensureThinkingBlock",
  "ensureThreadId",
  "handleSdkMessage",
  "handleStreamEvent",
  "handleSubagentForwardedMessage",
  "handleSystemMessage",
  "logNativeSdkMessage",
  "updateResumeCursor",
]);

function traceSampleHash(input: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return hash >>> 0;
}

function shouldKeepSampledTraceRecord(record: TraceRecordHead, modulo: number): boolean {
  return traceSampleHash(`${record.traceId}:${record.spanId}:${record.name}`) % modulo === 0;
}

function hasWarningOrErrorEvent(record: TraceRecordHead): boolean {
  return record.events.some((event) => {
    const level = event.attributes["effect.logLevel"];
    if (typeof level !== "string") {
      return false;
    }
    const normalized = level.toLowerCase();
    return (
      normalized === "warning" ||
      normalized === "warn" ||
      normalized === "error" ||
      normalized === "fatal"
    );
  });
}

export function shouldRecordServerLocalTrace(record: TraceRecordHead): boolean {
  if (record.durationMs >= SLOW_TRACE_RECORD_THRESHOLD_MS || hasWarningOrErrorEvent(record)) {
    return true;
  }

  if (
    record.type === "effect-span" &&
    record.exit !== undefined &&
    record.exit._tag !== "Success"
  ) {
    return true;
  }

  if (isSqlSpan(record)) {
    return shouldKeepSampledTraceRecord(record, SQL_TRACE_SAMPLE_MODULO);
  }

  if (sampledProjectionSpanNames.has(record.name)) {
    return (
      record.events.length > 0 ||
      shouldKeepSampledTraceRecord(record, PROJECTION_TRACE_SAMPLE_MODULO)
    );
  }

  if (sampledProcessSpanNames.has(record.name)) {
    return (
      record.events.length > 0 || shouldKeepSampledTraceRecord(record, PROCESS_TRACE_SAMPLE_MODULO)
    );
  }

  if (sampledProviderMessageSpanNames.has(record.name)) {
    return (
      record.events.length > 0 ||
      shouldKeepSampledTraceRecord(record, PROVIDER_MESSAGE_TRACE_SAMPLE_MODULO)
    );
  }

  return true;
}

export const ObservabilityLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;

    const traceReferencesLayer = Layer.mergeAll(
      Layer.succeed(Tracer.MinimumTraceLevel, config.traceMinLevel),
      Layer.succeed(References.TracerTimingEnabled, config.traceTimingEnabled),
    );

    const tracerLayer = Layer.unwrap(
      Effect.gen(function* () {
        const sink = yield* makeTraceSink({
          filePath: config.serverTracePath,
          maxBytes: config.traceMaxBytes,
          maxFiles: config.traceMaxFiles,
          batchWindowMs: config.traceBatchWindowMs,
        });
        const delegate =
          config.otlpTracesUrl === undefined
            ? undefined
            : yield* OtlpTracer.make({
                url: config.otlpTracesUrl,
                exportInterval: `${config.otlpExportIntervalMs} millis`,
                resource: {
                  serviceName: config.otlpServiceName,
                  attributes: {
                    "service.runtime": "threadlines-server",
                    "service.mode": config.mode,
                  },
                },
              });

        const tracer = yield* makeLocalFileTracer({
          filePath: config.serverTracePath,
          maxBytes: config.traceMaxBytes,
          maxFiles: config.traceMaxFiles,
          batchWindowMs: config.traceBatchWindowMs,
          sink,
          shouldRecord: shouldRecordServerLocalTrace,
          ...(delegate ? { delegate } : {}),
        });

        return Layer.mergeAll(
          Layer.succeed(Tracer.Tracer, tracer),
          Layer.succeed(BrowserTraceCollector, {
            record: (records) =>
              Effect.sync(() => {
                for (const record of records) {
                  sink.push(record);
                }
              }),
          }),
        );
      }),
    ).pipe(Layer.provideMerge(otlpSerializationLayer));

    const metricsLayer =
      config.otlpMetricsUrl === undefined
        ? Layer.empty
        : OtlpMetrics.layer({
            url: config.otlpMetricsUrl,
            exportInterval: `${config.otlpExportIntervalMs} millis`,
            resource: {
              serviceName: config.otlpServiceName,
              attributes: {
                "service.runtime": "threadlines-server",
                "service.mode": config.mode,
              },
            },
          }).pipe(Layer.provideMerge(otlpSerializationLayer));

    return Layer.mergeAll(ServerLoggerLive, traceReferencesLayer, tracerLayer, metricsLayer);
  }),
);
