// @effect-diagnostics nodeBuiltinImport:off
import fs from "node:fs";

import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";

import {
  compactTraceAttributes,
  makeLocalFileTracer,
  makeTraceSink,
  type TraceRecord,
} from "./observability.ts";

const TraceRecordLine = Schema.Struct({
  name: Schema.String,
  spanId: Schema.String,
  parentSpanId: Schema.optional(Schema.String),
  attributes: Schema.Record(Schema.String, Schema.Unknown),
  events: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      attributes: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
  exit: Schema.optional(
    Schema.Struct({
      _tag: Schema.String,
    }),
  ),
});

const decodeTraceRecordLine = Schema.decodeUnknownSync(Schema.fromJsonString(TraceRecordLine));

const makeRecord = (name: string, suffix = ""): TraceRecord => ({
  type: "effect-span",
  name,
  traceId: `trace-${name}-${suffix}`,
  spanId: `span-${name}-${suffix}`,
  sampled: true,
  kind: "internal",
  startTimeUnixNano: "1",
  endTimeUnixNano: "2",
  durationMs: 1,
  attributes: {
    payload: suffix,
  },
  events: [],
  links: [],
  exit: {
    _tag: "Success",
  },
});

const readTraceRecords = Effect.fn("readTraceRecords")(function* (tracePath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return (yield* fileSystem.readFileString(tracePath))
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => decodeTraceRecordLine(line));
});

const nodeServicesIt = it.layer(NodeServices.layer);

describe("observability", () => {
  it("normalizes circular arrays, maps, and sets without recursing forever", () => {
    const array: Array<unknown> = ["alpha"];
    array.push(array);

    const map = new Map<string, unknown>();
    map.set("self", map);

    const set = new Set<unknown>();
    set.add(set);

    assert.deepStrictEqual(
      compactTraceAttributes({
        array,
        map,
        set,
      }),
      {
        array: ["alpha", "[Circular]"],
        map: { self: "[Circular]" },
        set: ["[Circular]"],
      },
    );
  });

  nodeServicesIt("node services", (it) => {
    it.effect("flushes buffered trace records on close", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");

          const sink = yield* makeTraceSink({
            filePath: tracePath,
            maxBytes: 1024,
            maxFiles: 2,
            batchWindowMs: 10_000,
          });

          sink.push(makeRecord("alpha"));
          sink.push(makeRecord("beta"));
          yield* sink.close();

          const lines = yield* readTraceRecords(tracePath);

          assert.equal(lines.length, 2);
          assert.equal(lines[0]?.name, "alpha");
          assert.equal(lines[1]?.name, "beta");
        }),
      ),
    );

    it.effect("applies local tracer record filters after a span ends", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-local-tracer-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");

          yield* Effect.scoped(
            Effect.gen(function* () {
              const tracer = yield* makeLocalFileTracer({
                filePath: tracePath,
                maxBytes: 1024,
                maxFiles: 2,
                batchWindowMs: 10_000,
                shouldRecord: (record) => record.name !== "filtered-span",
              });
              const layer = Layer.mergeAll(
                Layer.succeed(Tracer.Tracer, tracer),
                Layer.succeed(References.MinimumLogLevel, "Info"),
              );

              yield* Effect.void.pipe(Effect.withSpan("kept-span"), Effect.provide(layer));
              yield* Effect.void.pipe(Effect.withSpan("filtered-span"), Effect.provide(layer));
            }),
          );

          const records = yield* readTraceRecords(tracePath);
          assert.deepStrictEqual(
            records.map((record) => record.name),
            ["kept-span"],
          );
        }),
      ),
    );

    it.effect("chunks buffered trace records without exceeding the rotation size", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");
          const first = makeRecord("first", "\u{1F642}".repeat(32));
          const second = makeRecord("second", "\u{1F642}".repeat(32));
          const maxBytes = Math.max(
            Buffer.byteLength(`${JSON.stringify(first)}\n`),
            Buffer.byteLength(`${JSON.stringify(second)}\n`),
          );

          const sink = yield* makeTraceSink({
            filePath: tracePath,
            maxBytes,
            maxFiles: 2,
            batchWindowMs: 10_000,
          });

          sink.push(first);
          sink.push(second);
          yield* sink.close();

          const files = ["shared.trace.ndjson.1", "shared.trace.ndjson"].filter((entry) =>
            fs.existsSync(path.join(tempDir, entry)),
          );
          assert.deepStrictEqual(files, ["shared.trace.ndjson.1", "shared.trace.ndjson"]);
          for (const entry of files) {
            assert.equal(fs.statSync(path.join(tempDir, entry)).size <= maxBytes, true);
          }
          const names = files.flatMap((entry) =>
            fs
              .readFileSync(path.join(tempDir, entry), "utf8")
              .trim()
              .split("\n")
              .map((line) => decodeTraceRecordLine(line).name),
          );
          assert.deepStrictEqual(names, ["first", "second"]);
        }),
      ),
    );

    it.effect("drops an oversized trace record without dropping later records", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");
          const valid = makeRecord("valid");
          const maxBytes = Buffer.byteLength(`${JSON.stringify(valid)}\n`);

          const sink = yield* makeTraceSink({
            filePath: tracePath,
            maxBytes,
            maxFiles: 2,
            batchWindowMs: 10_000,
          });

          sink.push(makeRecord("oversized", "x".repeat(maxBytes)));
          sink.push(valid);
          yield* sink.close();

          const lines = yield* readTraceRecords(tracePath);
          assert.deepStrictEqual(
            lines.map((line) => line.name),
            ["valid"],
          );
          assert.equal(fs.statSync(tracePath).size <= maxBytes, true);
        }),
      ),
    );

    it.effect("bounds failed trace retries without duplicating earlier records", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");
          const first = makeRecord("first");
          const second = makeRecord("second");
          const third = makeRecord("third");
          const fourth = makeRecord("fourth");
          const recordBytes = (record: TraceRecord) =>
            Buffer.byteLength(`${JSON.stringify(record)}\n`);
          const maxBytes = Math.max(
            recordBytes(first),
            recordBytes(second),
            recordBytes(third),
            recordBytes(fourth),
          );
          const maxBufferedBytes = Math.max(
            recordBytes(second) + recordBytes(third),
            recordBytes(third) + recordBytes(fourth),
          );

          const sink = yield* makeTraceSink({
            filePath: tracePath,
            maxBytes,
            maxFiles: 2,
            batchWindowMs: 10_000,
            maxBufferedBytes,
          });

          const blockingBackup = `${tracePath}.2`;
          fs.mkdirSync(path.join(blockingBackup, "child"), { recursive: true });
          sink.push(first);
          sink.push(second);
          yield* sink.flush;
          sink.push(third);
          sink.push(fourth);
          fs.rmSync(blockingBackup, { recursive: true, force: true });
          yield* sink.flush;

          const names = [
            "shared.trace.ndjson.2",
            "shared.trace.ndjson.1",
            "shared.trace.ndjson",
          ].flatMap((entry) =>
            fs
              .readFileSync(path.join(tempDir, entry), "utf8")
              .trim()
              .split("\n")
              .map((line) => decodeTraceRecordLine(line).name),
          );
          assert.deepStrictEqual(names, ["first", "third", "fourth"]);
        }),
      ),
    );

    it.effect("drops only the invalid trace record when serialization fails", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-trace-sink-" });
          const tracePath = path.join(tempDir, "shared.trace.ndjson");

          const sink = yield* makeTraceSink({
            filePath: tracePath,
            maxBytes: 1024,
            maxFiles: 2,
            batchWindowMs: 10_000,
          });

          const circular: Array<unknown> = [];
          circular.push(circular);

          sink.push(makeRecord("alpha"));
          sink.push({
            ...makeRecord("invalid"),
            attributes: {
              circular,
            },
          } as TraceRecord);
          sink.push(makeRecord("beta"));
          yield* sink.close();

          const lines = yield* readTraceRecords(tracePath);

          assert.deepStrictEqual(
            lines.map((line) => line.name),
            ["alpha", "beta"],
          );
        }),
      ),
    );
  });
});
