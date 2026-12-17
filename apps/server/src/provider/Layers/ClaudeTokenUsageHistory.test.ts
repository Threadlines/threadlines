import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import * as reader from "../../usage/usageTranscriptReader.ts";
import { UsageAggregator } from "../../usage/usageAggregation.ts";
import { parseClaudeLine, totalTokens } from "../../usage/usageTranscripts.ts";
import { makeClaudeTokenUsageHistoryReader } from "./ClaudeTokenUsageHistory.ts";
import { aggregateClaudeDays, summarizeClaudeFile } from "./ClaudeTranscriptCache.ts";

const today = "2026-04-15";
const line = (id: string | undefined, tokens: number, day = today) =>
  JSON.stringify({
    type: "assistant",
    timestamp: day + "T12:00:00Z",
    sessionId: "private-session",
    message: { id, model: "private-model", usage: { input_tokens: tokens } },
  }) + "\n";

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "claude-history-" });
  const dir = path.join(homePath, ".claude", "projects");
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* TestClock.setTime(Date.parse(today + "T14:00:00Z"));
  const stateDir = path.join(homePath, "state");
  const restart = makeClaudeTokenUsageHistoryReader(
    { homePath, accountFolder: "" },
    {},
    { stateDir },
  );
  const reads = vi.spyOn(reader, "readClaudeTranscriptRecordsFromOffset");
  return {
    fs,
    path,
    restart,
    reads,
    a: path.join(dir, "a.jsonl"),
    b: path.join(dir, "b.jsonl"),
    stateDir,
  };
});

describe("Claude transcript history", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("matches the global aggregator before filtering by day", () => {
    const files = [
      [line("a", 3, "2026-04-14"), line("a", 8), line("b", 4), line(undefined, 1)],
      [line("b", 7), line("a", 10), line(undefined, 2), line("c", 9), line("d", 0)],
    ].map((lines) => lines.map((raw) => parseClaudeLine(raw)!));
    const aggregator = new UsageAggregator({
      timeZone: "UTC",
      sinceDay: today,
      untilDay: today,
      rates: new Map(),
    });
    for (const records of files) for (const record of records) aggregator.add(record);
    const summaries = files.map((records, i) => ({
      path: String(i),
      size: 1,
      mtimeMs: 1,
      days: summarizeClaudeFile(records),
    }));
    assert.deepStrictEqual(
      aggregateClaudeDays(summaries, today, today),
      aggregator
        .finish()
        .buckets.map((bucket) => ({ startDate: bucket.day, tokens: totalTokens(bucket.totals) })),
    );
  });

  it.layer(NodeServices.layer)((it) => {
    it.effect(
      "reuses only unchanged files after restart and promotes the next copy after deletion",
      () =>
        Effect.gen(function* () {
          const { fs, path, a, b, restart, reads, stateDir } = yield* setup;
          yield* fs.writeFileString(a, line("dup", 2));
          yield* fs.writeFileString(b, line("dup", 9) + line("unique", 1));
          const first = yield* restart;
          assert.strictEqual((yield* first)?.summary.lifetimeTokens, 3);
          assert.strictEqual(reads.mock.calls.length, 2);
          const cacheDir = path.join(stateDir, "claude-transcripts-v1");
          const [file] = yield* fs.readDirectory(cacheDir);
          const cachePath = path.join(cacheDir, file!);
          const raw = yield* fs.readFileString(cachePath);
          assert.isFalse(
            /private-model|private-session|tailSignature|timestamp|input_tokens/.test(raw),
          );
          reads.mockClear();
          const second = yield* restart;
          assert.strictEqual((yield* second)?.summary.lifetimeTokens, 3);
          assert.strictEqual(reads.mock.calls.length, 0);
          yield* fs.remove(a);
          const third = yield* restart;
          assert.strictEqual((yield* third)?.summary.lifetimeTokens, 10);
          assert.strictEqual(reads.mock.calls.length, 0);
          yield* fs.writeFileString(b, line("dup", 30));
          const fourth = yield* restart;
          assert.strictEqual((yield* fourth)?.summary.lifetimeTokens, 30);
          assert.deepStrictEqual(
            reads.mock.calls.map(([file, offset]) => [file, offset]),
            [[b, 0]],
          );
          yield* fs.writeFileString(cachePath, "broken");
          const fifth = yield* restart;
          assert.strictEqual((yield* fifth)?.summary.lifetimeTokens, 30);
          assert.strictEqual(reads.mock.calls.length, 2);
        }),
    );

    it.effect(
      "counts a completed write and detects an earlier edit even when the old tail still matches",
      () =>
        Effect.gen(function* () {
          const { fs, a, restart, reads } = yield* setup;
          const first = line("a", 4);
          const second = line("b", 6);
          yield* fs.writeFileString(a, first + second.slice(0, -5));
          const read = yield* restart;
          assert.strictEqual((yield* read)?.summary.lifetimeTokens, 4);
          yield* fs.writeFileString(a, first + second);
          assert.strictEqual((yield* read)?.summary.lifetimeTokens, 10);
          yield* fs.writeFileString(a, line("a", 9) + second + line("c", 1));
          assert.strictEqual((yield* read)?.summary.lifetimeTokens, 16);
          const cold = yield* restart;
          assert.strictEqual((yield* cold)?.summary.lifetimeTokens, 16);
          assert.strictEqual(reads.mock.calls.length, 3);
        }),
    );

    it.effect("invalidates a same-size replacement with a different inode", () =>
      Effect.gen(function* () {
        const { fs, a, b, restart, reads } = yield* setup;
        yield* fs.writeFileString(a, line("a", 4));
        const first = yield* restart;
        assert.strictEqual((yield* first)?.summary.lifetimeTokens, 4);
        yield* fs.writeFileString(b, line("a", 9));
        yield* fs.remove(a);
        yield* fs.rename(b, a);
        const cold = yield* restart;
        assert.strictEqual((yield* cold)?.summary.lifetimeTokens, 9);
        assert.strictEqual(reads.mock.calls.length, 2);
      }),
    );

    it.effect("keeps unseen checkpoints and saves successful reads during a partial scan", () =>
      Effect.gen(function* () {
        const { fs, path, a, b, restart, reads } = yield* setup;
        yield* fs.writeFileString(a, line("a", 4));
        yield* fs.writeFileString(b, line("b", 2));
        const read = yield* restart;
        assert.strictEqual((yield* read)?.summary.lifetimeTokens, 6);
        reads.mockClear();

        yield* fs.writeFileString(b, line("b", 12));
        const list = reader.listTranscriptFiles;
        vi.spyOn(reader, "listTranscriptFiles").mockImplementationOnce(
          async (root, since, name, onUnreadable) => {
            onUnreadable?.(path.dirname(a));
            return (await list(root, since, name)).filter((file) => file.path !== a);
          },
        );
        assert.strictEqual((yield* read)?.summary.lifetimeTokens, 12);
        assert.deepStrictEqual(
          reads.mock.calls.map(([file]) => file),
          [b],
        );
        reads.mockClear();

        const cold = yield* restart;
        assert.strictEqual((yield* cold)?.summary.lifetimeTokens, 16);
        assert.strictEqual((yield* read)?.summary.lifetimeTokens, 16);
        assert.strictEqual(reads.mock.calls.length, 0);
      }),
    );

    it.effect("leaves checkpoints intact when the only changed file fails to read", () =>
      Effect.gen(function* () {
        const { fs, path, a, b, restart, reads, stateDir } = yield* setup;
        yield* fs.writeFileString(a, line("a", 4));
        yield* fs.writeFileString(b, line("b", 2));
        const read = yield* restart;
        assert.strictEqual((yield* read)?.summary.lifetimeTokens, 6);
        const dir = path.join(stateDir, "claude-transcripts-v1");
        const [file] = yield* fs.readDirectory(dir);
        const checkpoint = fs.readFileString(path.join(dir, file!));
        const before = yield* checkpoint;

        yield* fs.writeFileString(a, line("a", 10));
        reads.mockResolvedValueOnce(null);
        yield* read;
        assert.strictEqual(yield* checkpoint, before);
        reads.mockClear();
        const cold = yield* restart;
        assert.strictEqual((yield* cold)?.summary.lifetimeTokens, 12);
        assert.deepStrictEqual(
          reads.mock.calls.map(([file]) => file),
          [a],
        );
      }),
    );

    it.effect("retries failed files without extending complete coverage", () =>
      Effect.gen(function* () {
        const { fs, a, restart, reads } = yield* setup;
        yield* fs.writeFileString(a, line("a", 7));
        reads.mockResolvedValueOnce(null);
        const read = yield* restart;
        assert.isUndefined(yield* read);
        const retry = yield* restart;
        assert.strictEqual((yield* retry)?.coverageEndDate, today);
        assert.strictEqual(reads.mock.calls.length, 2);
      }),
    );
  });
});
