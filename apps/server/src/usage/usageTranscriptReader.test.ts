// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  readClaudeTranscriptRecordsFromOffset as read,
  readTranscriptRecords,
} from "./usageTranscriptReader.ts";
import { parseClaudeLine } from "./usageTranscripts.ts";

const chunk = 64 * 1024;
const timestamp = "2026-04-01T12:00:00Z";
const assistant = JSON.stringify({
  type: "assistant",
  timestamp,
  message: { model: "m", usage: { input_tokens: 123 } },
});
const tail = (text: string) => Buffer.from(text).subarray(-64).toString("hex");

describe("streaming JSONL reads", () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "usage-reader-"));
    file = path.join(dir, "session.jsonl");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("skips joining long tool results and joins a split usage line only once", async () => {
    const tool = JSON.stringify({ text: "x".repeat(20 * chunk) });
    const padded =
      " ".repeat(39 * chunk - tool.length - 1 - assistant.indexOf('"usage"') - 3) + assistant;
    const text = tool + "\n" + padded + "\n";
    await fs.writeFile(file, text);
    const concat = vi.spyOn(Buffer, "concat");
    const metrics = { bytesRead: 0, maxLineBytes: 0 };
    const result = await read(file, 0, undefined, metrics);
    expect(concat).toHaveBeenCalledTimes(1);
    expect(metrics).toEqual({ bytesRead: text.length, maxLineBytes: tool.length });
    expect(result).toEqual({
      records: [parseClaudeLine(assistant)],
      nextOffset: text.length,
      tailSignature: tail(text),
    });
    expect(await readTranscriptRecords(file, "claude", 0)).toEqual(result?.records);
  });

  it("preserves split UTF-8, split CRLF, literal marker matching and byte offsets", async () => {
    const unicode = assistant.replace('"m"', '"🎵"').replace('"usage":', '"usage"  : ');
    const line = " ".repeat(chunk - unicode.indexOf("🎵") - 1) + unicode;
    const escaped = assistant.replace('"usage"', '"us\\u0061ge"');
    const text =
      line + " ".repeat(2 * chunk - Buffer.byteLength(line) - 1) + "\r\n" + escaped + "\r\n";
    await fs.writeFile(file, text);
    const expected = [parseClaudeLine(unicode)];
    expect(await read(file, 0)).toEqual({
      records: expected,
      nextOffset: Buffer.byteLength(text),
      tailSignature: tail(text),
    });
    expect(await readTranscriptRecords(file, "claude", 0)).toEqual(expected);
  });

  it.each([true, false])(
    "retries a huge unfinished EOF line on append (usage %s)",
    async (usage) => {
      const prefix = "{}\n";
      const line =
        '{"data":"' + "x".repeat(18 * chunk) + '",' + (usage ? assistant : '{"ok":true}').slice(1);
      await fs.writeFile(file, prefix + line.slice(0, -1));
      const first = await read(file, 0);
      expect(first).toEqual({
        records: [],
        nextOffset: prefix.length,
        tailSignature: tail(prefix),
      });
      await fs.appendFile(file, "}\r");
      const second = await read(file, prefix.length, first?.tailSignature);
      expect(second).toEqual({
        records: usage ? [parseClaudeLine(assistant)] : [],
        nextOffset: prefix.length + line.length + 1,
        tailSignature: tail(line + "\r"),
      });
      await fs.appendFile(file, "\n" + assistant);
      const next = await read(file, second!.nextOffset, second!.tailSignature);
      expect(next?.records).toEqual([parseClaudeLine(assistant)]);
      expect(next?.tailSignature).toBe(tail(assistant));
      expect(await read(file, next!.nextOffset, next!.tailSignature)).toEqual({
        ...next,
        records: [],
      });
    },
  );

  it("rejects rewritten anchors and truncations even with a pending line", async () => {
    await fs.writeFile(file, assistant + "\n{");
    const first = (await read(file, 0))!;
    expect(first.tailSignature).toBe(tail(assistant + "\n"));
    await fs.writeFile(file, assistant.replace("123", "456") + "\n{}");
    expect(await read(file, first.nextOffset, first.tailSignature)).toBeNull();
    await fs.truncate(file, 1);
    expect(await read(file, first.nextOffset, first.tailSignature)).toBeNull();
  });

  it("keeps Codex context and session lines across bare CR and long split markers", async () => {
    const meta = JSON.stringify({ type: "session_meta", payload: { id: "a" } });
    const context = JSON.stringify({ type: "turn_context", payload: { model: "model" } });
    const count = JSON.stringify({
      timestamp,
      payload: { type: "token_count", info: { last_token_usage: { input_tokens: 7 } } },
    });
    let text = "";
    for (const [line, marker] of [
      [meta, "session_meta"],
      [context, "turn_context"],
      [count, "token_count"],
    ] as const) {
      text +=
        " ".repeat(18 * chunk - (text.length % chunk) - line.indexOf(marker) - 2) + line + "\r";
    }
    await fs.writeFile(file, text);
    expect(await readTranscriptRecords(file, "codex", 0)).toMatchObject([
      { model: "model", sessionId: "a", totals: { uncachedInputTokens: 7 } },
    ]);
  });
});
