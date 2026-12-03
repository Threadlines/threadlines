// @effect-diagnostics nodeBuiltinImport:off
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ThreadId } from "@threadlines/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../../config.ts";
import { layer as SecretScrubberLayer, SecretScrubber } from "../../secrets/SecretScrubber.ts";
import { ProviderEventLoggers, ProviderEventLoggersLive } from "./ProviderEventLoggers.ts";

import {
  cleanupProviderEventLogDirectory,
  type EventNdjsonLogger,
  makeEventNdjsonLogger,
} from "./EventNdjsonLogger.ts";

function parseLogLine(line: string) {
  const match = /^\[([^\]]+)\] ([A-Z]+): (.+)$/.exec(line);
  assert.notEqual(match, null);
  if (!match) {
    throw new Error(`invalid log line: ${line}`);
  }
  const observedAt = match[1];
  const stream = match[2];
  const payload = match[3];
  if (!observedAt || !stream || payload === undefined) {
    throw new Error(`invalid log line: ${line}`);
  }
  return {
    observedAt,
    stream,
    payload,
  };
}

function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Effect.Effect<void> {
  return Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + timeoutMs;
        const check = () => {
          if (predicate()) {
            resolve();
            return;
          }
          if (Date.now() >= deadline) {
            reject(new Error("Timed out waiting for async provider log flush"));
            return;
          }
          setTimeout(check, 5);
        };
        check();
      }),
  );
}

describe("EventNdjsonLogger", () => {
  it.effect("removes old provider log files without touching unrelated files", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-log-cleanup-"));
      const nowMs = Date.parse("2026-06-17T12:00:00.000Z");
      const oldLogPath = path.join(tempDir, "thread-old.log");
      const recentLogPath = path.join(tempDir, "thread-recent.log");
      const unrelatedPath = path.join(tempDir, "state.sqlite");

      try {
        fs.writeFileSync(oldLogPath, "old");
        fs.writeFileSync(recentLogPath, "recent");
        fs.writeFileSync(unrelatedPath, "database");
        const oldTimeSeconds = (nowMs - 31 * 24 * 60 * 60 * 1_000) / 1_000;
        const recentTimeSeconds = (nowMs - 60_000) / 1_000;
        fs.utimesSync(oldLogPath, oldTimeSeconds, oldTimeSeconds);
        fs.utimesSync(recentLogPath, recentTimeSeconds, recentTimeSeconds);
        fs.utimesSync(unrelatedPath, oldTimeSeconds, oldTimeSeconds);

        const result = yield* cleanupProviderEventLogDirectory(tempDir, {
          nowMs,
          maxAgeMs: 30 * 24 * 60 * 60 * 1_000,
          maxTotalBytes: 1_000,
        });

        assert.equal(result.scannedFiles, 2);
        assert.equal(result.deletedFiles, 1);
        assert.equal(fs.existsSync(oldLogPath), false);
        assert.equal(fs.existsSync(recentLogPath), true);
        assert.equal(fs.existsSync(unrelatedPath), true);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("shrinks provider logs by deleting older unprotected files first", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-log-cleanup-"));
      const nowMs = Date.parse("2026-06-17T12:00:00.000Z");
      const oldestLogPath = path.join(tempDir, "thread-oldest.log");
      const olderLogPath = path.join(tempDir, "thread-older.log.1");
      const recentLogPath = path.join(tempDir, "thread-recent.log");

      try {
        fs.writeFileSync(oldestLogPath, "x".repeat(80));
        fs.writeFileSync(olderLogPath, "y".repeat(80));
        fs.writeFileSync(recentLogPath, "z".repeat(80));
        const oldestTimeSeconds = (nowMs - 7 * 24 * 60 * 60 * 1_000) / 1_000;
        const olderTimeSeconds = (nowMs - 6 * 24 * 60 * 60 * 1_000) / 1_000;
        const recentTimeSeconds = (nowMs - 60_000) / 1_000;
        fs.utimesSync(oldestLogPath, oldestTimeSeconds, oldestTimeSeconds);
        fs.utimesSync(olderLogPath, olderTimeSeconds, olderTimeSeconds);
        fs.utimesSync(recentLogPath, recentTimeSeconds, recentTimeSeconds);

        const result = yield* cleanupProviderEventLogDirectory(tempDir, {
          nowMs,
          maxAgeMs: 30 * 24 * 60 * 60 * 1_000,
          maxTotalBytes: 120,
          protectRecentMs: 24 * 60 * 60 * 1_000,
        });

        assert.equal(result.scannedFiles, 3);
        assert.equal(result.deletedFiles, 2);
        assert.equal(fs.existsSync(oldestLogPath), false);
        assert.equal(fs.existsSync(olderLogPath), false);
        assert.equal(fs.existsSync(recentLogPath), true);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("writes effect-style lines to thread-scoped files", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-log-"));
      const basePath = path.join(tempDir, "provider-native.ndjson");

      try {
        const logger = yield* makeEventNdjsonLogger(basePath, { stream: "native" });
        assert.notEqual(logger, undefined);
        if (!logger) {
          return;
        }

        yield* logger.write(
          { threadId: "provider-thread-1", id: "evt-1" },
          ThreadId.make("thread-1"),
        );
        yield* logger.write(
          { type: "turn.completed", threadId: "provider-thread-2", id: "evt-2" },
          ThreadId.make("thread-2"),
        );
        yield* logger.close();

        const threadOnePath = path.join(tempDir, "thread-1.log");
        const threadTwoPath = path.join(tempDir, "thread-2.log");
        assert.equal(fs.existsSync(threadOnePath), true);
        assert.equal(fs.existsSync(threadTwoPath), true);

        const first = parseLogLine(fs.readFileSync(threadOnePath, "utf8").trim());
        const second = parseLogLine(fs.readFileSync(threadTwoPath, "utf8").trim());

        assert.equal(Number.isNaN(Date.parse(first.observedAt)), false);
        assert.equal(first.stream, "NTIVE");
        assert.equal(first.payload, '{"threadId":"provider-thread-1","id":"evt-1"}');

        assert.equal(Number.isNaN(Date.parse(second.observedAt)), false);
        assert.equal(second.stream, "NTIVE");
        assert.equal(
          second.payload,
          '{"type":"turn.completed","threadId":"provider-thread-2","id":"evt-2"}',
        );
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("hides saved keys in the native log, as written by the shared loggers", () =>
    Effect.gen(function* () {
      const scrubber = yield* SecretScrubber;
      scrubber.watch("STRIPE_SECRET_KEY", "sk_test_51Hq9xYz");
      // A value that ends in a quote: matched against the raw line, it would
      // take the closing quote of an innocent field that holds the rest.
      scrubber.watch("QUOTED_KEY", 'abc1234"');
      const { native } = yield* ProviderEventLoggers;
      const { providerEventLogPath } = yield* ServerConfig;
      assert.notEqual(native, undefined);
      if (!native) return;
      yield* native.write(
        {
          method: "item/completed",
          params: { output: "STRIPE_SECRET_KEY=sk_test_51Hq9xYz", note: "abc1234" },
        },
        ThreadId.make("thread-1"),
      );
      yield* native.close();
      const written = fs.readFileSync(
        path.join(path.dirname(providerEventLogPath), "thread-1.log"),
        "utf8",
      );
      const payload = JSON.parse(parseLogLine(written.trim()).payload) as {
        params: { output: string; note: string };
      };
      assert.deepEqual(payload.params, {
        output: "STRIPE_SECRET_KEY=[STRIPE_SECRET_KEY hidden]",
        note: "abc1234",
      });
      assert.notInclude(written, "sk_test_51Hq9xYz");
    }).pipe(
      Effect.provide(
        ProviderEventLoggersLive.pipe(
          Layer.provideMerge(SecretScrubberLayer),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "tl-native-log-" })),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("leaves stream fragments out unless the logger keeps them", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-log-"));
      const threadId = ThreadId.make("thread-1");

      try {
        const writeThree = (logger: EventNdjsonLogger) =>
          Effect.gen(function* () {
            yield* logger.write({ id: "piece-1" }, threadId, { streamFragment: true });
            yield* logger.write({ id: "whole" }, threadId);
            yield* logger.write({ id: "piece-2" }, threadId, { streamFragment: true });
            yield* logger.close();
          });
        const readIds = (directory: string) =>
          fs
            .readFileSync(path.join(directory, "thread-1.log"), "utf8")
            .trim()
            .split("\n")
            .map((line) => (JSON.parse(parseLogLine(line).payload) as { id: string }).id);

        const plainDir = path.join(tempDir, "plain");
        const plain = yield* makeEventNdjsonLogger(path.join(plainDir, "events.log"), {
          stream: "native",
        });
        assert.notEqual(plain, undefined);
        if (!plain) return;
        yield* writeThree(plain);
        assert.deepEqual(readIds(plainDir), ["whole"]);

        const keepingDir = path.join(tempDir, "keeping");
        const keeping = yield* makeEventNdjsonLogger(path.join(keepingDir, "events.log"), {
          stream: "native",
          keepStreamFragments: true,
        });
        assert.notEqual(keeping, undefined);
        if (!keeping) return;
        yield* writeThree(keeping);
        assert.deepEqual(readIds(keepingDir), ["piece-1", "whole", "piece-2"]);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("flushes after the batch window and re-arms for later writes", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-log-"));
      const basePath = path.join(tempDir, "provider-canonical.ndjson");
      const globalPath = path.join(tempDir, "_global.log");
      let logger: EventNdjsonLogger | undefined;

      try {
        logger = yield* makeEventNdjsonLogger(basePath, {
          stream: "canonical",
          batchWindowMs: 1_000,
        });
        assert.notEqual(logger, undefined);
        if (!logger) {
          return;
        }

        yield* logger.write({ id: "evt-first" }, null);
        assert.equal(fs.existsSync(globalPath), false);
        yield* TestClock.adjust("999 millis");
        yield* Effect.yieldNow;
        assert.equal(fs.existsSync(globalPath), false);
        yield* TestClock.adjust("1 millis");
        yield* waitUntil(() => fs.existsSync(globalPath));
        yield* Effect.yieldNow;
        assert.equal(fs.existsSync(globalPath), true);

        yield* logger.write({ id: "evt-second" }, null);
        assert.equal(fs.readFileSync(globalPath, "utf8").includes("evt-second"), false);
        yield* TestClock.adjust("1 second");
        yield* waitUntil(() => fs.readFileSync(globalPath, "utf8").includes("evt-second"));

        const lines = fs
          .readFileSync(globalPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => parseLogLine(line));
        assert.deepEqual(
          lines.map((line) => line.payload),
          ['{"id":"evt-first"}', '{"id":"evt-second"}'],
        );
      } finally {
        if (logger) {
          yield* logger.close();
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("flushes immediately when buffered bytes reach the configured cap", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-log-"));
      const basePath = path.join(tempDir, "provider-native.ndjson");
      const globalPath = path.join(tempDir, "_global.log");
      let logger: EventNdjsonLogger | undefined;

      try {
        logger = yield* makeEventNdjsonLogger(basePath, {
          stream: "native",
          batchWindowMs: 10_000,
          maxBufferedBytes: 350,
        });
        assert.notEqual(logger, undefined);
        if (!logger) {
          return;
        }

        yield* logger.write({ id: "evt-byte-threshold", payload: "\u{1F642}".repeat(100) }, null);
        assert.equal(fs.existsSync(globalPath), true);
        assert.equal(fs.readFileSync(globalPath, "utf8").includes("evt-byte-threshold"), true);

        // A burst that exceeds maxBufferedBytes drains cleanly on a healthy disk without dropping.
        for (let i = 0; i < 40; i += 1) {
          yield* logger.write({ id: `evt-burst-${i}`, payload: "a".repeat(80) }, null);
        }
        yield* logger.close();
        logger = undefined;
        const lines = fs
          .readFileSync(globalPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(parseLogLine(line).payload).id as string);
        assert.equal(lines.length, 41);
        assert.equal(lines[40], "evt-burst-39");
      } finally {
        if (logger) {
          yield* logger.close();
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("drops oversized records before the rotating sink can append them", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-log-"));
      const basePath = path.join(tempDir, "provider-canonical.ndjson");
      const globalPath = path.join(tempDir, "_global.log");
      const blockingBackup = `${globalPath}.2`;
      let logger: EventNdjsonLogger | undefined;

      try {
        yield* TestClock.setTime(0);
        logger = yield* makeEventNdjsonLogger(basePath, {
          stream: "canonical",
          maxBytes: 180,
          maxFiles: 2,
          batchWindowMs: 0,
        });
        assert.notEqual(logger, undefined);
        if (!logger) {
          return;
        }

        fs.mkdirSync(path.join(blockingBackup, "child"), { recursive: true });
        yield* logger.write({ id: "evt-oversized", payload: "x".repeat(300) }, null);
        fs.rmSync(blockingBackup, { recursive: true, force: true });
        yield* TestClock.adjust("200 millis");
        yield* Effect.yieldNow;
        yield* logger.write({ id: "evt-small" }, null);

        const payloadIds = fs
          .readdirSync(tempDir)
          .filter((entry) => entry === "_global.log" || entry.startsWith("_global.log."))
          .flatMap((entry) =>
            fs
              .readFileSync(path.join(tempDir, entry), "utf8")
              .trim()
              .split("\n")
              .map((line) => JSON.parse(parseLogLine(line).payload).id as string),
          );
        assert.deepEqual(payloadIds, ["evt-small"]);
      } finally {
        if (logger) {
          yield* logger.close();
        }
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("waits for the retry timer and does not duplicate completed chunks", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-log-"));
      const basePath = path.join(tempDir, "provider-canonical.ndjson");
      const realAppendFile = fs.promises.appendFile.bind(fs.promises);
      let appendAttempts = 0;
      let failWritesAfterFirst = true;
      let logger: EventNdjsonLogger | undefined;
      const appendSpy = vi.spyOn(fs.promises, "appendFile").mockImplementation(async (...args) => {
        appendAttempts += 1;
        if (failWritesAfterFirst && appendAttempts > 1) {
          throw new Error("simulated provider log write failure");
        }
        await Reflect.apply(realAppendFile, fs.promises, args);
      });

      try {
        yield* TestClock.setTime(0);
        logger = yield* makeEventNdjsonLogger(basePath, {
          stream: "canonical",
          maxBytes: 180,
          maxFiles: 10,
          batchWindowMs: 1_000,
          maxBufferedBytes: 2_000,
        });
        assert.notEqual(logger, undefined);
        if (!logger) {
          return;
        }

        yield* logger.write({ id: "evt-1", payload: "x".repeat(60) }, null);
        yield* logger.write({ id: "evt-2", payload: "x".repeat(60) }, null);
        yield* logger.write({ id: "evt-3", payload: "x".repeat(60) }, null);
        yield* TestClock.adjust("1 second");
        yield* waitUntil(() => appendAttempts === 2);
        yield* Effect.yieldNow;
        assert.equal(appendAttempts, 2);

        yield* logger.write({ id: "evt-4", payload: "x".repeat(60) }, null);
        assert.equal(appendAttempts, 2);
        yield* TestClock.adjust("999 millis");
        yield* Effect.yieldNow;
        assert.equal(appendAttempts, 2);

        failWritesAfterFirst = false;
        yield* TestClock.adjust("1 millis");
        yield* waitUntil(() => appendAttempts >= 4);
        yield* TestClock.adjust("1 second");
        yield* waitUntil(() => {
          const entries = fs
            .readdirSync(tempDir)
            .filter((entry) => entry === "_global.log" || entry.startsWith("_global.log."));
          return entries.some((entry) =>
            fs.readFileSync(path.join(tempDir, entry), "utf8").includes("evt-4"),
          );
        });
        const payloadIds = fs
          .readdirSync(tempDir)
          .filter((entry) => entry === "_global.log" || entry.startsWith("_global.log."))
          .flatMap((entry) =>
            fs
              .readFileSync(path.join(tempDir, entry), "utf8")
              .trim()
              .split("\n")
              .map((line) => JSON.parse(parseLogLine(line).payload).id as string),
          )
          .toSorted();
        assert.deepEqual(payloadIds, ["evt-1", "evt-2", "evt-3", "evt-4"]);
      } finally {
        if (logger) {
          yield* logger.close();
        }
        appendSpy.mockRestore();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("bounds buffered records globally across thread writers", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-log-"));
      const basePath = path.join(tempDir, "provider-canonical.ndjson");
      const realAppendFile = fs.promises.appendFile.bind(fs.promises);
      let failWrites = true;
      let logger: EventNdjsonLogger | undefined;
      let failedAttemptCount = 0;
      const appendSpy = vi.spyOn(fs.promises, "appendFile").mockImplementation(async (...args) => {
        if (failWrites) {
          failedAttemptCount += 1;
          throw new Error("simulated provider log write failure");
        }
        await Reflect.apply(realAppendFile, fs.promises, args);
      });

      try {
        yield* TestClock.setTime(0);
        logger = yield* makeEventNdjsonLogger(basePath, {
          stream: "canonical",
          batchWindowMs: 1_000,
          maxBufferedBytes: 500,
        });
        assert.notEqual(logger, undefined);
        if (!logger) {
          return;
        }

        for (let index = 0; index < 20; index += 1) {
          yield* logger.write(
            { id: `evt-${index}`, payload: "x".repeat(40) },
            ThreadId.make(`thread-${index}`),
          );
        }
        yield* TestClock.adjust("1 second");
        yield* waitUntil(() => failedAttemptCount > 0);

        failWrites = false;
        yield* TestClock.adjust("1 second");
        yield* waitUntil(
          () => fs.readdirSync(tempDir).filter((entry) => entry.endsWith(".log")).length > 0,
        );
        const logFiles = fs.readdirSync(tempDir).filter((entry) => entry.endsWith(".log"));
        const persistedBytes = logFiles.reduce(
          (total, entry) => total + fs.statSync(path.join(tempDir, entry)).size,
          0,
        );
        const persistedRecords = logFiles.reduce(
          (total, entry) =>
            total + fs.readFileSync(path.join(tempDir, entry), "utf8").trim().split("\n").length,
          0,
        );
        assert.equal(persistedBytes <= 500, true);
        assert.equal(persistedRecords > 0, true);
        assert.equal(persistedRecords < 20, true);
      } finally {
        if (logger) {
          yield* logger.close();
        }
        appendSpy.mockRestore();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect(
    "falls back to a global segment when orchestration thread id is missing or invalid",
    () =>
      Effect.gen(function* () {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-log-"));
        const basePath = path.join(tempDir, "provider-canonical.ndjson");

        try {
          const logger = yield* makeEventNdjsonLogger(basePath, { stream: "orchestration" });
          assert.notEqual(logger, undefined);
          if (!logger) {
            return;
          }

          yield* logger.write({ id: "evt-no-thread" }, null);
          yield* logger.write({ id: "evt-invalid-thread" }, "!!!" as unknown as ThreadId);
          yield* logger.close();

          const globalPath = path.join(tempDir, "_global.log");
          assert.equal(fs.existsSync(globalPath), true);
          const lines = fs
            .readFileSync(globalPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => parseLogLine(line));
          assert.equal(lines.length, 2);
          assert.equal(Number.isNaN(Date.parse(lines[0]?.observedAt ?? "")), false);
          assert.equal(Number.isNaN(Date.parse(lines[1]?.observedAt ?? "")), false);
          assert.equal(lines[0]?.stream, "CANON");
          assert.equal(lines[0]?.payload, '{"id":"evt-no-thread"}');
          assert.equal(lines[1]?.stream, "CANON");
          assert.equal(lines[1]?.payload, '{"id":"evt-invalid-thread"}');
        } finally {
          fs.rmSync(tempDir, { recursive: true, force: true });
        }
      }),
  );

  it.effect("serializes concurrent first writes for the same segment", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-log-"));
      const basePath = path.join(tempDir, "provider-canonical.ndjson");

      try {
        const logger = yield* makeEventNdjsonLogger(basePath, {
          stream: "canonical",
          batchWindowMs: 0,
        });
        assert.notEqual(logger, undefined);
        if (!logger) {
          return;
        }

        yield* Effect.all(
          [
            logger.write({ id: "evt-concurrent-1" }, null),
            logger.write({ id: "evt-concurrent-2" }, null),
          ],
          { concurrency: "unbounded" },
        );
        yield* logger.close();

        const globalPath = path.join(tempDir, "_global.log");
        assert.equal(fs.existsSync(globalPath), true);
        const lines = fs
          .readFileSync(globalPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => parseLogLine(line));

        assert.equal(lines.length, 2);
        assert.deepEqual(lines.map((line) => line.payload).toSorted(), [
          '{"id":"evt-concurrent-1"}',
          '{"id":"evt-concurrent-2"}',
        ]);
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );

  it.effect("rotates per-thread files when max size is exceeded", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-log-"));
      const basePath = path.join(tempDir, "provider-native.ndjson");

      try {
        const logger = yield* makeEventNdjsonLogger(basePath, {
          stream: "native",
          maxBytes: 200,
          maxFiles: 2,
        });
        assert.notEqual(logger, undefined);
        if (!logger) {
          return;
        }

        for (let index = 0; index < 10; index += 1) {
          yield* logger.write(
            {
              threadId: "provider-thread-rotate",
              id: `evt-${index}`,
              payload: "x".repeat(40),
            },
            ThreadId.make("thread-rotate"),
          );
        }
        yield* logger.close();

        const fileStem = "thread-rotate.log";
        const matchingFiles = fs
          .readdirSync(tempDir)
          .filter((entry) => entry === fileStem || entry.startsWith(`${fileStem}.`))
          .toSorted();

        assert.equal(
          matchingFiles.some((entry) => entry === `${fileStem}.1`),
          true,
        );
        assert.equal(
          matchingFiles.some((entry) => entry === fileStem || entry === `${fileStem}.2`),
          true,
        );
        assert.equal(
          matchingFiles.some((entry) => entry === `${fileStem}.3`),
          false,
        );
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }),
  );
});
