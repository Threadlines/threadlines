import { describe, expect, it } from "vite-plus/test";

import { TRUNK_X } from "./agentsStrandGeometry";
import {
  FAN_MAX_LANES,
  FAN_NODE_OFFSET,
  LOOM_TRUNK_Y,
  fanGapHeight,
  fanLaneX,
  fanLanes,
  fanTieBackCount,
  layoutRunLoom,
  layoutWorkflowFan,
  type FanRow,
} from "./workflowStrandGeometry";

const ROW = 30;

/** Rows stacked from the top, as the panel lays them out. */
function stack(
  rows: ReadonlyArray<Omit<FanRow, "top" | "height" | "lane" | "started"> & Partial<FanRow>>,
): FanRow[] {
  let top = 4;
  return rows.map((row) => {
    const height = row.height ?? (row.kind === "gap" ? 8 : ROW);
    const placed: FanRow = { lane: 0, started: row.state !== "queued", ...row, top, height };
    top += height;
    return placed;
  });
}

/** The last point a path reaches (M, H, V and C commands only). */
function endOf(d: string): { x: number; y: number } {
  let x = 0;
  let y = 0;
  for (const [, command, args] of d.matchAll(/([MHVC])([^MHVC]*)/gu)) {
    const values = args!.trim().split(/\s+/u).map(Number);
    if (command === "H") x = values.at(-1)!;
    else if (command === "V") y = values.at(-1)!;
    else {
      x = values.at(-2)!;
      y = values.at(-1)!;
    }
  }
  return { x, y };
}

describe("fanLanes", () => {
  it("puts the first agent outermost so strands nest, and shares the last lane past the limit", () => {
    expect(fanLanes(3, false)).toEqual([3, 2, 1]);
    expect(fanLanes(8, false)).toEqual([6, 6, 6, 5, 4, 3, 2, 1]);
    expect(Math.max(...fanLanes(20, false))).toBe(FAN_MAX_LANES);
    // Nobody in a phase that has not started has left the trunk.
    expect(fanLanes(3, true)).toEqual([1, 1, 1]);
  });
});

describe("layoutWorkflowFan", () => {
  it("fans a finished phase out and braids every lane back into the trunk above the next phase", () => {
    const tieBacks = fanTieBackCount([
      { lane: 3, done: true },
      { lane: 2, done: true },
      { lane: 1, done: true },
    ]);
    const rows = stack([
      { key: "phase:0", kind: "phase", state: "completed" },
      { key: "a0", kind: "agent", lane: 3, state: "completed" },
      { key: "a1", kind: "agent", lane: 2, state: "completed" },
      { key: "a2", kind: "agent", lane: 1, state: "completed" },
      { key: "gap:0", kind: "gap", state: "trunk", height: fanGapHeight(tieBacks) },
      { key: "phase:1", kind: "phase", state: "running" },
      { key: "a3", kind: "agent", lane: 1, state: "running" },
    ]);
    const drawing = layoutWorkflowFan(rows);

    // The trunk carries on from the header's thread at the top.
    const trunk = drawing.paths.find((path) => path.key === "trunk")!;
    expect(trunk.d.startsWith(`M${TRUNK_X} 0V`)).toBe(true);

    // Each agent's node sits on its lane, at its row's first line.
    const a0 = drawing.nodes.find((node) => node.key === "a0")!;
    expect(a0).toMatchObject({ x: fanLaneX(3), y: rows[1]!.top + FAN_NODE_OFFSET });

    // Three braids, each landing on the trunk before the next phase's node.
    const homes = drawing.paths.filter((path) => path.key.startsWith("phase:0:home:"));
    expect(homes).toHaveLength(3);
    const nextPhaseY = rows[5]!.top + FAN_NODE_OFFSET;
    for (const home of homes) {
      const end = endOf(home.d);
      expect(end.x).toBe(TRUNK_X);
      expect(end.y).toBeLessThan(nextPhaseY - 4);
    }
    // The running agent is still out: no braid for it.
    expect(drawing.paths.some((path) => path.key.startsWith("phase:1:home:"))).toBe(false);
    expect(drawing.paths.some((path) => path.key === "a3:out")).toBe(true);
  });

  it("dashes the trunk on to a phase still to come, whose agents have not left it", () => {
    const rows = stack([
      { key: "phase:0", kind: "phase", state: "running" },
      { key: "a0", kind: "agent", lane: 1, state: "running" },
      { key: "gap:0", kind: "gap", state: "trunk" },
      { key: "phase:1", kind: "phase", state: "queued" },
      { key: "a1", kind: "agent", lane: 1, state: "queued", started: false },
    ]);
    const drawing = layoutWorkflowFan(rows);
    const dashed = drawing.paths.find((path) => path.tone === "dashed")!;
    expect(endOf(dashed.d)).toEqual({ x: TRUNK_X, y: rows[3]!.top + FAN_NODE_OFFSET });
    expect(drawing.paths.some((path) => path.key === "a1:out")).toBe(false);
    expect(drawing.nodes.find((node) => node.key === "a1")?.state).toBe("queued");
  });

  it("dashes the trunk to a phase the run never reached, even once the run ended", () => {
    const rows = stack([
      { key: "phase:0", kind: "phase", state: "failed" },
      { key: "a0", kind: "agent", lane: 1, state: "failed" },
      { key: "gap:0", kind: "gap", state: "trunk" },
      { key: "phase:1", kind: "phase", state: "stopped", started: false },
      { key: "a1", kind: "agent", lane: 1, state: "stopped", started: false },
    ]);
    const dashed = layoutWorkflowFan(rows).paths.find((path) => path.tone === "dashed");
    expect(dashed && endOf(dashed.d).y).toBe(rows[3]!.top + FAN_NODE_OFFSET);
  });

  it("leaves no strand for an agent that never started, even in a phase that ran", () => {
    const drawing = layoutWorkflowFan(
      stack([
        { key: "phase:0", kind: "phase", state: "stopped" },
        { key: "a0", kind: "agent", lane: 2, state: "completed" },
        { key: "a1", kind: "agent", lane: 1, state: "stopped", started: false },
      ]),
    );
    expect(drawing.paths.map((path) => path.key)).toEqual(["trunk", "a0:out", "phase:0:home:2"]);
  });
});

describe("fanGapHeight", () => {
  it("grows with the braid so it always lands before the next phase", () => {
    expect(fanGapHeight(0)).toBe(fanGapHeight(1));
    expect(fanGapHeight(6)).toBeGreaterThan(fanGapHeight(2));
  });
});

describe("layoutRunLoom", () => {
  const ticks = [
    { at: 0, label: "0" },
    { at: 0.5, label: "30s" },
  ];

  it("taps a finished strand back into the trunk and runs a live one on to now", () => {
    const loom = layoutRunLoom({
      width: 330,
      phases: [
        { key: "0", title: "Review", state: "completed", start: 0 },
        { key: "1", title: "Verify", state: "running", start: 0.5 },
      ],
      agents: [
        { key: "a0", phaseKey: "0", state: "completed", start: 0, end: 0.4, waitFrom: null },
        { key: "a1", phaseKey: "0", state: "completed", start: 0, end: 0.45, waitFrom: null },
        { key: "a2", phaseKey: "1", state: "running", start: 0.5, end: 1, waitFrom: null },
      ],
      ticks,
    });

    const byKey = new Map(loom.strands.map((strand) => [strand.key, strand]));
    expect(endOf(byKey.get("a0")!.runD!).y).toBe(LOOM_TRUNK_Y);
    expect(byKey.get("a0")!.node).toBeNull();
    // Nothing is to come, so now is near the right edge.
    expect(byKey.get("a2")!.node).toMatchObject({ state: "running", x: 330 - 12 });
    // The farther lane is listed first, so the nearer one is drawn over it.
    expect(loom.strands.map((strand) => strand.key)).toEqual(["a1", "a0", "a2"]);
    expect(loom.toComeD).toBeNull();
    expect(loom.labels.map((label) => label.title)).toEqual(["Review", "Verify"]);
    expect(loom.ticks[0]).toMatchObject({ align: "start", label: "0" });
  });

  it("dashes a wait, and keeps room right of now for the phases still to come", () => {
    const loom = layoutRunLoom({
      width: 330,
      phases: [
        { key: "0", title: "Review", state: "running", start: 0 },
        { key: "1", title: "Write up", state: "queued", start: null },
      ],
      agents: [
        { key: "a0", phaseKey: "0", state: "running", start: 0, end: 1, waitFrom: null },
        { key: "a1", phaseKey: "0", state: "running", start: 0.5, end: 1, waitFrom: 0 },
        { key: "a2", phaseKey: "0", state: "queued", start: null, end: 1, waitFrom: 0.2 },
      ],
      ticks,
    });
    const byKey = new Map(loom.strands.map((strand) => [strand.key, strand]));
    expect(byKey.get("a1")!.waitD).not.toBeNull();
    expect(byKey.get("a1")!.runD).not.toBeNull();
    expect(byKey.get("a2")!.runD).toBeNull();
    expect(byKey.get("a2")!.node?.state).toBe("queued");
    expect(loom.toComeD).not.toBeNull();
    const now = byKey.get("a0")!.node!.x;
    expect(now).toBeLessThan(330 - 40);
    expect(loom.labels.at(-1)).toMatchObject({ title: "Write up", align: "end" });
    // The phase to come waits at the right edge, a hollow node on the trunk.
    expect(loom.hollows.map((node) => node.key)).toEqual(["1"]);
  });

  it("leaves out a phase label with no room before the next phase", () => {
    const loom = layoutRunLoom({
      width: 330,
      phases: [
        { key: "0", title: "Collect", state: "completed", start: 0 },
        { key: "1", title: "Review", state: "running", start: 0.02 },
      ],
      agents: [
        { key: "a0", phaseKey: "0", state: "completed", start: 0, end: 0.02, waitFrom: null },
        { key: "a1", phaseKey: "1", state: "running", start: 0.02, end: 1, waitFrom: null },
      ],
      ticks,
    });
    expect(loom.labels.map((label) => label.title)).toEqual(["Review"]);
    expect(loom.phaseNodes).toHaveLength(2);
  });

  it("packs lanes tighter for a very wide phase, so the drawing stays bounded", () => {
    const agents = Array.from({ length: 40 }, (_, index) => ({
      key: `a${index}`,
      phaseKey: "0",
      state: "running" as const,
      start: 0,
      end: 1,
      waitFrom: null,
    }));
    const loom = layoutRunLoom({
      width: 330,
      phases: [{ key: "0", title: "Review", state: "running", start: 0 }],
      agents,
      ticks,
    });
    expect(loom.lanePitch).toBeLessThan(13);
    expect(loom.height).toBeLessThan(LOOM_TRUNK_Y + 13 * 40);
  });
});
