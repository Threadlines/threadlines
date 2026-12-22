import { describe, expect, it } from "vite-plus/test";

import { alongPaths, footerMark, NARROW, THREADS, WIDE } from "./footerMark";

describe.each([
  ["wide", WIDE],
  ["narrow", NARROW],
])("the %s footer logo", (_, spec) => {
  const mark = footerMark(spec, 100);
  const strands = alongPaths(mark.strands, 5);

  it("takes each thread where the agent list leaves it", () => {
    expect(strands).toHaveLength(THREADS);
    for (const [k, points] of strands.entries()) {
      expect(points[0]![0]).toBeCloseTo((k + 0.5) * spec.pitch, 1);
      expect(points[0]![1]).toBe(0);
    }
  });

  it("keeps the threads in order until they are one line", () => {
    for (const [k, points] of strands.entries()) {
      const [x, y] = points.at(-1)!;
      expect(x).toBe(spec.join);
      expect(Math.abs(y - spec.drop)).toBeLessThan(spec.line / 2);
      const next = strands[k + 1];
      if (!next) continue;
      expect(next).toHaveLength(points.length);
      // Each thread is inside the turn of the one before it: right of it, then above it.
      for (const [i, point] of points.entries()) {
        expect(next[i]![0]).toBeGreaterThan(point[0] - 0.01);
        expect(next[i]![1]).toBeLessThan(point[1] + 0.01);
      }
    }
  });

  it("ends the branch in the node, on the name's baseline and clear of its last letter", () => {
    const [branch] = alongPaths([mark.branch], 2);
    expect(branch!.at(-1)![0]).toBeCloseTo(mark.node.x, 1);
    expect(branch!.at(-1)![1]).toBeCloseTo(mark.node.y, 1);
    const inName = branch!.filter(([, y]) => y > mark.word.y + spec.size * 0.24);
    expect(inName.length).toBeGreaterThan(0);
    for (const [x] of inName) expect(x - spec.line / 2).toBeGreaterThan(mark.word.width);
  });
});
