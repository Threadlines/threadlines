import { describe, expect, it } from "vite-plus/test";

import {
  decodeScanCache,
  dedupeWithinFile,
  encodeScanCache,
  pruneScanCache,
  type ScanCache,
} from "./usageScanCache.ts";
import { initialCodexScanState, type UsageRecord } from "./usageTranscripts.ts";

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "claude",
    timestampMs: 1_786_000_000_000,
    model: "claude-fable-5",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 2,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    cacheCreation1hTokens: 4,
    reportedCostUsd: null,
    dedupeKey: "msg_1:req_1",
    ...overrides,
  };
}

function cacheWith(entries: readonly [string, number, readonly UsageRecord[]][]): ScanCache {
  const cache: ScanCache = new Map();
  for (const [path, mtimeMs, records] of entries) {
    cache.set(path, { size: records.length * 10, mtimeMs, provider: "claude", records });
  }
  return cache;
}

describe("scan cache round trip", () => {
  it("restores records unchanged", () => {
    const original = cacheWith([
      ["/a.jsonl", 100, [record(), record({ dedupeKey: "msg_2:req_2", model: "claude-opus-5" })]],
      ["/b.jsonl", 200, [record({ sessionId: "session-b", reportedCostUsd: 1.5 })]],
      ["/d.jsonl", 200, [record({ folder: "/work/shop" })]],
    ]);
    // Every provider's files are kept, not only Claude's and Codex's.
    original.set("/c.jsonl", {
      size: 10,
      mtimeMs: 300,
      provider: "muse",
      records: [record({ provider: "muse", model: "muse-spark-1.3" })],
    });
    // A transcript in use is read on from here after a restart.
    original.set("/e.jsonl", {
      size: 10,
      mtimeMs: 300,
      provider: "codex",
      records: [record({ provider: "codex" })],
      resume: {
        nextOffset: 10,
        tailSignature: "7b7d0a",
        folder: null,
        codex: { ...initialCodexScanState(), model: "gpt" },
      },
    });

    const restored = decodeScanCache(JSON.parse(JSON.stringify(encodeScanCache(original))));

    expect(restored.get("/a.jsonl")).toEqual(original.get("/a.jsonl"));
    expect(restored.get("/b.jsonl")).toEqual(original.get("/b.jsonl"));
    expect(restored.get("/c.jsonl")).toEqual(original.get("/c.jsonl"));
    expect(restored.get("/d.jsonl")).toEqual(original.get("/d.jsonl"));
    expect(restored.get("/e.jsonl")).toEqual(original.get("/e.jsonl"));
  });

  it("reads a file whole again when where it ended makes no sense", () => {
    const encoded = encodeScanCache(cacheWith([["/a.jsonl", 100, [record()]]]));
    const poisoned = {
      ...encoded,
      files: { "/a.jsonl": { ...encoded.files["/a.jsonl"]!, g: { nextOffset: "10" } } },
    };
    const restored = decodeScanCache(JSON.parse(JSON.stringify(poisoned))).get("/a.jsonl");
    expect(restored?.records).toHaveLength(1);
    expect(restored?.resume).toBeUndefined();
  });

  it("interns repeated model and session strings", () => {
    const encoded = encodeScanCache(
      cacheWith([["/a.jsonl", 100, [record(), record({ dedupeKey: "msg_2:req_2" }), record()]]]),
    );

    expect(encoded.models).toEqual(["claude-fable-5"]);
    expect(encoded.sessions).toEqual(["session-a"]);
  });

  it("treats a corrupt or foreign document as an empty cache", () => {
    // A bad cache should cost one cold scan, never a broken page.
    expect(decodeScanCache(null).size).toBe(0);
    expect(decodeScanCache("nonsense").size).toBe(0);
    expect(decodeScanCache({ version: 999, models: [], sessions: [], files: {} }).size).toBe(0);
  });

  it("rejects the whole cache when an intern table holds a non-string", () => {
    // models: [1] would pass the undefined guard, put a number in a record's
    // model, and crash normalizeModelName at aggregate time.
    const poisoned = {
      ...encodeScanCache(cacheWith([["/a.jsonl", 100, [record()]]])),
      models: [1],
    };

    expect(decodeScanCache(JSON.parse(JSON.stringify(poisoned))).size).toBe(0);
  });

  it("re-parses a file whose folder points nowhere, instead of losing its project", () => {
    const encoded = encodeScanCache(
      cacheWith([
        ["/a.jsonl", 100, [record({ folder: "/work/shop" })]],
        ["/none.jsonl", 100, [record()]],
      ]),
    );

    const restored = decodeScanCache(JSON.parse(JSON.stringify({ ...encoded, folders: [] })));
    expect([...restored.keys()]).toEqual(["/none.jsonl"]);
  });

  it("drops the whole entry when any row is corrupt, forcing a cold re-parse", () => {
    // Keeping the surviving rows under the original (size, mtime) would read as
    // a valid warm hit and the file would never be re-parsed.
    const encoded = encodeScanCache(
      cacheWith([
        ["/a.jsonl", 100, [record(), record({ dedupeKey: "msg_2:req_2" })]],
        ["/good.jsonl", 100, [record()]],
      ]),
    );
    const rows = encoded.files["/a.jsonl"]!.r;
    const poisoned = {
      ...encoded,
      files: {
        ...encoded.files,
        "/a.jsonl": {
          ...encoded.files["/a.jsonl"]!,
          r: [rows[0]!, [...rows[1]!.slice(0, 3), "not-a-number", ...rows[1]!.slice(4)]],
        },
      },
    };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(poisoned)));
    expect([...restored.keys()]).toEqual(["/good.jsonl"]);
  });
});

describe("pruneScanCache", () => {
  const retentionCutoffMs = 1000;

  it("drops entries older than retention", () => {
    const cache = cacheWith([["/old.jsonl", 500, [record()]]]);

    const removed = pruneScanCache(cache, {
      livePaths: new Set(),
      walkedRoots: ["/"],
      windowStartMs: 400,
      retentionCutoffMs,
    });

    expect(removed).toBe(1);
    expect(cache.size).toBe(0);
  });

  it("drops in-window entries whose file has disappeared but keeps the ones seen", () => {
    const cache = cacheWith([
      ["/gone.jsonl", 5000, [record()]],
      ["/live.jsonl", 5000, [record()]],
    ]);

    pruneScanCache(cache, {
      livePaths: new Set(["/live.jsonl"]),
      walkedRoots: ["/"],
      windowStartMs: 4000,
      retentionCutoffMs,
    });

    expect([...cache.keys()]).toEqual(["/live.jsonl"]);
  });

  it("keeps entries outside the walked window that are still within retention", () => {
    // Viewing 7 days must not evict the 90-day entries, which that walk never
    // looked for and so cannot prove are gone.
    const cache = cacheWith([["/older-but-valid.jsonl", 2000, [record()]]]);

    const removed = pruneScanCache(cache, {
      livePaths: new Set(),
      walkedRoots: ["/"],
      windowStartMs: 4000,
      retentionCutoffMs,
    });

    expect(removed).toBe(0);
  });

  it("keeps in-window entries for a provider whose directory was not walked", () => {
    // A missing provider root or failed settings read leaves livePaths without
    // that provider's files. Its warm entries must survive the pass.
    const cache = cacheWith([["/codex/sessions/a.jsonl", 5000, [record()]]]);

    const removed = pruneScanCache(cache, {
      livePaths: new Set(),
      walkedRoots: ["/claude/projects"],
      windowStartMs: 4000,
      retentionCutoffMs,
    });

    expect(removed).toBe(0);
  });
});

describe("dedupeWithinFile", () => {
  it("keeps the first record per dedupe key", () => {
    const kept = dedupeWithinFile([
      record({ totals: { ...record().totals, outputTokens: 1 } }),
      record({ totals: { ...record().totals, outputTokens: 999 } }),
      record({ dedupeKey: "msg_2:req_2" }),
    ]);

    expect(kept).toHaveLength(2);
    expect(kept[0]?.totals.outputTokens).toBe(1);
  });

  it("keeps every record that has no dedupe key", () => {
    // Codex records are unique per rollout and carry no key.
    expect(
      dedupeWithinFile([record({ dedupeKey: null }), record({ dedupeKey: null })]),
    ).toHaveLength(2);
  });
});
