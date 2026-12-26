import { describe, expect, it } from "vite-plus/test";

import { pickWeightedShard } from "./test-shards.ts";

describe("pickWeightedShard", () => {
  // Shaped like the server suite: a few heavy orchestration files and a long
  // tail of small ones, with ties to exercise the path tie-break.
  const files = [
    { key: "src/orchestration/Reactor.test.ts", seconds: 57 },
    { key: "src/orchestration/Ingestion.test.ts", seconds: 23 },
    { key: "src/vcs/Broadcaster.test.ts", seconds: 23 },
    { key: "src/git/GitManager.test.ts", seconds: 13 },
    ...Array.from({ length: 120 }, (_, i) => ({
      key: `src/small/file${String(i).padStart(3, "0")}.test.ts`,
      seconds: 0.5 + (i % 7) * 0.3,
    })),
  ];

  it("leaves room for the longest file when other files run beside it", () => {
    const files = [10, 6, 4, 3, 2].map((seconds) => ({ key: String(seconds), seconds }));
    const first = pickWeightedShard(files, 1, 2, true);
    const second = pickWeightedShard(files, 2, 2, true);
    expect(first.map((file) => file.seconds)).toEqual([10]);
    expect(second.map((file) => file.seconds)).toEqual([6, 4, 3, 2]);
  });

  it("runs every file in exactly one shard, whatever order the files arrive in", () => {
    const count = 3;
    const shards = Array.from({ length: count }, (_, i) =>
      pickWeightedShard(i % 2 === 0 ? files : files.toReversed(), i + 1, count),
    );

    const picked = shards.flat().map((file) => file.key);
    expect(picked.toSorted()).toEqual(files.map((file) => file.key).toSorted());
    expect(new Set(picked).size).toBe(files.length);

    const loads = shards.map((shard) => shard.reduce((sum, file) => sum + file.seconds, 0));
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThan(2);
  });
});
