// @effect-diagnostics nodeBuiltinImport:off
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  readClaudeTranscriptRecordsFromOffset as read,
  readTranscript,
} from "./usageTranscriptReader.ts";
import { parseClaudeLine } from "./usageTranscripts.ts";

const readTranscriptRecords = async (...input: Parameters<typeof readTranscript>) =>
  (await readTranscript(...input))?.records ?? null;

const chunk = 64 * 1024;
const timestamp = "2026-04-01T12:00:00Z";
const assistant = JSON.stringify({
  type: "assistant",
  timestamp,
  message: { model: "m", usage: { input_tokens: 123 } },
});
/** One Muse model call, and one `@cursor/sdk` run, in as few fields as count. */
const MUSE_MODEL_CALL = {
  id: "call-1",
  payload_type: "runtime.session",
  stream: { kind: "session", id: "sub" },
  recorded_at: 1_792_131_040_527_451,
  payload: {
    kind: "run",
    event: {
      kind: "model_completed",
      model: "muse",
      usage: { input_tokens: 5, output_tokens: 1, cached_tokens: 0 },
    },
  },
};
const CURSOR_RUN = {
  agentId: "agent",
  runId: "run",
  usage: { inputTokens: 5, outputTokens: 1 },
  endedAt: 1_792_131_040_527,
};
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

  it("reads only what was added to a transcript, with what the lines before it said", async () => {
    const line = (type: string, payload: object, second: number) =>
      JSON.stringify({ type, timestamp: `2026-04-01T12:00:0${second}Z`, payload }) + "\n";
    const usage = (tokens: number, second: number) =>
      line(
        "event_msg",
        { type: "token_count", info: { last_token_usage: { input_tokens: tokens } } },
        second,
      );
    const opening =
      line("session_meta", { id: "session", cwd: "/work/shop" }, 0) +
      line("turn_context", { model: "gpt" }, 1) +
      usage(5, 2);
    await fs.writeFile(file, opening + usage(7, 3).slice(0, 40));
    const first = await readTranscript(file, "codex", 0);
    expect(first?.records).toHaveLength(1);
    // The line that was half written, one Codex repeats, and a new one.
    await fs.writeFile(file, opening + usage(7, 3) + usage(7, 4) + usage(9, 5));
    const whole = await readTranscript(file, "codex", 0);
    expect(whole?.records).toMatchObject(
      [5, 7, 9].map((uncachedInputTokens) => ({
        model: "gpt",
        sessionId: "session",
        folder: "/work/shop",
        totals: { uncachedInputTokens },
      })),
    );
    expect(await readTranscript(file, "codex", 0, undefined, first!)).toEqual(whole);
    expect(
      (await readTranscript(file, "codex", 0, undefined, { ...first!, records: [] }))?.records,
    ).toEqual(whole?.records.slice(1));

    // Damaged in the cache: from the start with records already, and Codex without its state.
    for (const damage of [{ nextOffset: 0, tailSignature: "" }, { codex: null }]) {
      const resume = { ...first!.resume!, ...damage };
      expect(await readTranscript(file, "codex", 0, undefined, { ...first!, resume })).toEqual(
        whole,
      );
    }

    // Rewritten, and longer than it was.
    await fs.writeFile(
      file,
      opening.replace('"gpt"', '"new"') + usage(8, 3) + usage(9, 4) + usage(6, 5) + usage(4, 6),
    );
    expect(await readTranscript(file, "codex", 0, undefined, whole!)).toEqual(
      await readTranscript(file, "codex", 0),
    );
  });

  it("gives every record the folder its conversation started in", async () => {
    const save = async (name: string, ...lines: readonly object[]) => {
      const saved = path.join(dir, name);
      await fs.mkdir(path.dirname(saved), { recursive: true });
      await fs.writeFile(saved, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
      return saved;
    };
    const folders = async (saved: string, provider: "claude" | "grok" | "muse") =>
      (await readTranscriptRecords(saved, provider, 0))?.map((record) => record.folder);
    const turn = (cwd: string) => ({ ...JSON.parse(assistant), cwd });

    // An agent that changes folder is still working on the same project.
    const claude = await save("a.jsonl", turn("/work/shop"), turn("/work/shop/apps/web"));
    expect(await folders(claude, "claude")).toEqual(["/work/shop", "/work/shop"]);

    const grok = await save("%2Fwork%2Fshop/id/updates.jsonl", {
      timestamp: Date.parse(timestamp),
      params: {
        sessionId: "s",
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "p",
          usage: { modelUsage: { m: { inputTokens: 5, outputTokens: 1 } } },
        },
      },
    });
    expect(await folders(grok, "grok")).toEqual(["/work/shop"]);

    await save("muse/s/session.jsonl", { payload: { workspace_root: "/work/shop" } });
    const subagent = await save("muse/s/subagent/x/session.jsonl", MUSE_MODEL_CALL);
    expect(await folders(subagent, "muse")).toEqual(["/work/shop"]);

    const runs = path.join(dir, "agent", "runs.json");
    await save("agent/agent.json", { cwd: "/work/shop" });
    await fs.writeFile(runs, JSON.stringify([CURSOR_RUN]));
    const cursor = await readTranscriptRecords(runs, "grok", 0, "cursorRuns");
    expect(cursor?.map((record) => record.folder)).toEqual(["/work/shop"]);
  });
});
