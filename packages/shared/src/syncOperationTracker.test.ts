import { describe, expect, it } from "vite-plus/test";
import { readSlowSyncOperationsBetween, recordSyncOperation } from "./syncOperationTracker.ts";

describe("slow synchronous operations", () => {
  it("keeps only slow calls and reports the longest overlapping calls first", () => {
    recordSyncOperation("sqlite.prepare", 100, 124.99);
    recordSyncOperation("sqlite.run", 130, 155);
    recordSyncOperation("pty.write", 160, 260);
    recordSyncOperation("pty.resize", 265, 300);
    expect(readSlowSyncOperationsBetween(120, 275).map((entry) => entry.durationMs)).toEqual([
      100, 35, 25,
    ]);
    expect(readSlowSyncOperationsBetween(155, 265)).toEqual([
      {
        category: "pty",
        op: "pty.write",
        startedAtMonoMs: 160,
        endedAtMonoMs: 260,
        durationMs: 100,
      },
    ]);
    expect(readSlowSyncOperationsBetween(145, 170, 1)[0]?.op).toBe("pty.write");
    expect(readSlowSyncOperationsBetween(120, 275, 0)).toEqual([]);
    expect(readSlowSyncOperationsBetween(180, 180)).toEqual([]);
  });

  it("evicts the oldest of 65 calls and caps the log at eight entries", () => {
    for (let i = 0; i < 65; i++) {
      const start = 1000 + i * 100;
      recordSyncOperation("fs.stat", start, start + 90 - i);
    }
    expect(readSlowSyncOperationsBetween(1000, 1100)).toEqual([]);
    expect(readSlowSyncOperationsBetween(1100, 7500, 100).map((op) => op.durationMs)).toEqual([
      89, 88, 87, 86, 85, 84, 83, 82,
    ]);
    expect(readSlowSyncOperationsBetween(7400, 7500)).toHaveLength(1);
  });
});
