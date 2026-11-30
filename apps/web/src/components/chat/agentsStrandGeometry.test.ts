import { describe, expect, it } from "vite-plus/test";

import {
  LANE_PITCH,
  TRUNK_X,
  curveDown,
  layoutSeam,
  layoutStops,
  type SeamRow,
} from "./agentsStrandGeometry";

function row(overrides: Partial<SeamRow> & Pick<SeamRow, "key" | "top">): SeamRow {
  return { kind: "agent", height: 40, lane: 1, state: "running", ...overrides };
}

describe("curveDown", () => {
  it("leaves and arrives vertically", () => {
    expect(curveDown(14, 0, 30, 20, 0.5)).toBe("C14 10 30 10 30 20");
  });
});

describe("layoutSeam", () => {
  it("runs the trunk from the first heading to the last trunk row", () => {
    const drawing = layoutSeam([
      row({ key: "turn", kind: "heading", top: 0, height: 30, lane: 0, state: "trunk" }),
      row({ key: "a", top: 30 }),
      row({
        key: "fold",
        kind: "fold",
        top: 70,
        height: 28,
        lane: 0,
        state: "dot",
        nodeOffset: 14,
      }),
    ]);

    expect(drawing.paths[0]).toEqual({ key: "trunk", d: `M${TRUNK_X} 15V84`, tone: "trunk" });
    expect(drawing.nodes.map((node) => [node.key, node.x, node.y, node.state])).toEqual([
      ["turn", TRUNK_X, 15, "trunk"],
      ["a", TRUNK_X + LANE_PITCH, 45, "running"],
      ["fold", TRUNK_X, 84, "dot"],
    ]);
  });

  it("runs the trunk down to the last strand when no row sits on the trunk below it", () => {
    const drawing = layoutSeam([
      row({ key: "turn", kind: "heading", top: 0, height: 30, lane: 0, state: "trunk" }),
      row({ key: "a", top: 30, state: "running" }),
      row({ key: "b", top: 70, state: "completed" }),
    ]);

    // Down past the running strand's start to where the finished one ties back.
    expect(drawing.paths[0]).toEqual({ key: "trunk", d: `M${TRUNK_X} 15V110`, tone: "trunk" });
  });

  it("leaves a running strand open and ties a finished one back in", () => {
    const drawing = layoutSeam([
      row({ key: "out", top: 0, state: "running" }),
      row({ key: "home", top: 40, state: "completed" }),
    ]);
    const keys = drawing.paths.map((path) => path.key);

    expect(keys).toContain("out:out");
    expect(keys).not.toContain("out:back");
    const back = drawing.paths.find((path) => path.key === "home:back");
    expect(back?.d.startsWith(`M${TRUNK_X + LANE_PITCH} 55`)).toBe(true);
    expect(back?.d.endsWith(`${TRUNK_X} 80`)).toBe(true);
  });

  it("starts a child from its parent's strand, and from the trunk when the parent is missing", () => {
    const drawing = layoutSeam([
      row({ key: "parent", top: 0 }),
      row({ key: "child", top: 40, lane: 2 }),
      row({ key: "turn2", kind: "heading", top: 80, lane: 0, state: "trunk" }),
      row({ key: "orphan", top: 110, lane: 2 }),
    ]);
    const path = (key: string) => drawing.paths.find((entry) => entry.key === key)?.d ?? "";

    expect(path("child:reach")).toBe(`M${TRUNK_X + LANE_PITCH} 15V40`);
    expect(path("child:out").startsWith(`M${TRUNK_X + LANE_PITCH} 40`)).toBe(true);
    expect(path("orphan:out").startsWith(`M${TRUNK_X} 110`)).toBe(true);
  });

  it("marks the tie-back of an agent that just reported back to draw in once", () => {
    const drawing = layoutSeam([row({ key: "a", top: 0, state: "completed", justLanded: true })]);

    expect(drawing.paths.find((path) => path.key === "a:back")?.tieBack).toBe(true);
  });
});

describe("layoutStops", () => {
  it("spaces stops evenly and widens the gap at a phase boundary", () => {
    const strip = layoutStops({
      states: ["completed", "completed", "running"],
      pitch: 9,
      y: 5,
      startX: 3,
      size: "small",
      gapsBefore: new Set([2]),
      gapWidth: 7,
    });

    expect(strip.xs).toEqual([3, 12, 28]);
    expect(strip.paths).toEqual([{ key: "stops", d: "M3 5H28", tone: "trunk" }]);
  });
});
