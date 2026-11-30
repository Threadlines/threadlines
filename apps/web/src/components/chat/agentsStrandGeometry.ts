/**
 * Geometry for the Agents tab's strands: the marketing site's trunk and curves
 * (apps/marketing/src/scripts/threads/geometry.ts) drawn over a list of rows.
 *
 * Pure: measured row boxes in, SVG path data and node positions out. The
 * panel measures its rows (StrandArt.tsx) and renders what comes back, so the
 * shapes are testable without a browser.
 *
 * The trunk runs down the list's gutter at `TRUNK_X`. Each agent is a strand
 * that leaves the trunk (or its parent's strand) at the top of its row and
 * curves out to its node, one lane to the right per level. A strand whose
 * agent reported back curves home again at the bottom of its row, so a closed
 * loop reads as "done" and an open strand as "still out".
 */

/** The trunk's x in every drawing, matching the row gutter's left padding. */
export const TRUNK_X = 14;
/** Distance between lanes in the agent list. */
export const LANE_PITCH = 16;
/** Deepest lane drawn; deeper agents share it, so 330px keeps room for names. */
export const MAX_LANE = 3;

/** How far into a row its node sits: the middle of the row's first line. */
export const ROW_NODE_OFFSET = 15;

/**
 * What a node says. `trunk` is the hollow ring a section heading sits on,
 * `dot` the small mark of a fold, and `queued` work that has not started.
 */
export type StrandNodeState =
  | "running"
  | "waiting"
  | "failed"
  | "stopped"
  | "completed"
  | "queued"
  | "retrying"
  | "trunk"
  | "dot";

export interface StrandNodeMark {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly state: StrandNodeState;
  /** A workflow run is a rounded square; everything else is round. */
  readonly shape: "round" | "square";
  /** Header stops and bead strips draw smaller nodes. */
  readonly size: "row" | "small";
}

export interface StrandPath {
  readonly key: string;
  readonly d: string;
  /** `trunk` is the turn's own line, `strand` an agent's, `dashed` work to come. */
  readonly tone: "trunk" | "strand" | "dashed";
  /** The curve home of an agent that just reported back: drawn in once. */
  readonly tieBack?: boolean;
}

export interface StrandDrawing {
  readonly paths: ReadonlyArray<StrandPath>;
  readonly nodes: ReadonlyArray<StrandNodeMark>;
  /** Lowest y the drawing reaches, for sizing its SVG. */
  readonly height: number;
}

export const EMPTY_STRAND_DRAWING: StrandDrawing = { paths: [], nodes: [], height: 0 };

const round1 = (value: number): number => Math.round(value * 10) / 10;

/**
 * The marketing site's switch curve, vertical at both ends: a cubic from
 * (ax, ay) to (bx, by) whose handles sit `k` of the way along the drop.
 * Returns only the `C` segment, to append to a path already at (ax, ay).
 */
export function curveDown(ax: number, ay: number, bx: number, by: number, k = 0.55): string {
  const drop = by - ay;
  return `C${round1(ax)} ${round1(ay + drop * k)} ${round1(bx)} ${round1(by - drop * k)} ${round1(bx)} ${round1(by)}`;
}

/** The same curve on its side, level at both ends. */
export function curveAcross(ax: number, ay: number, bx: number, by: number, k = 0.55): string {
  const run = bx - ax;
  return `C${round1(ax + run * k)} ${round1(ay)} ${round1(bx - run * k)} ${round1(by)} ${round1(bx)} ${round1(by)}`;
}

/** A lane's x, clamped to the deepest lane drawn. */
export function laneX(lane: number): number {
  return TRUNK_X + LANE_PITCH * Math.min(Math.max(lane, 0), MAX_LANE);
}

/** Nodes drawn as hollow rings, whose middles the lines must not show through. */
export function isHollowNode(state: StrandNodeState): boolean {
  return state === "completed" || state === "stopped" || state === "trunk" || state === "queued";
}

/** The radius a node covers, ring included, for masking the lines under it. */
export function strandNodeRadius(node: Pick<StrandNodeMark, "state" | "size">): number {
  if (node.size === "small") {
    return 3;
  }
  switch (node.state) {
    case "waiting":
      return 7.25;
    case "running":
    case "failed":
      return 5;
    case "retrying":
      return 4.5;
    case "queued":
      return 3.25;
    case "dot":
      return 2.5;
    default:
      return 4;
  }
}

/** One measured row of the agent list. */
export interface SeamRow {
  readonly key: string;
  /**
   * `heading` sits on the trunk (This turn, Earlier), `agent` is a strand,
   * `fold` is the Show more row, and `alone` a heading whose turn is live
   * (the waiting state: one live node, no strands yet).
   */
  readonly kind: "heading" | "agent" | "fold" | "alone";
  readonly top: number;
  readonly height: number;
  /** 1 for agents on the trunk, 2 and up for children; 0 for trunk rows. */
  readonly lane: number;
  readonly state: StrandNodeState;
  readonly shape?: "round" | "square";
  /** The agent reported back just now: its tie-back draws in once. */
  readonly justLanded?: boolean;
  /** Where the row's node sits below its top; defaults to `ROW_NODE_OFFSET`. */
  readonly nodeOffset?: number;
}

/** How far above a row's bottom a tie-back starts curving home. */
const TIE_BACK_RISE = 18;

/**
 * The agent list: trunk down the gutter, a strand per agent. A child leaves
 * its parent's strand, which runs on down to meet it; an agent that reported
 * back ties into the line it left before its row ends.
 */
export function layoutSeam(rows: ReadonlyArray<SeamRow>): StrandDrawing {
  const paths: StrandPath[] = [];
  const nodes: StrandNodeMark[] = [];
  // The last agent seen on each lane, so a child finds the strand it leaves.
  const lastOnLane = new Map<number, { readonly nodeY: number; readonly lane: number }>();
  let firstY: number | null = null;
  let lastY: number | null = null;
  let height = 0;

  for (const row of rows) {
    const nodeY = row.top + (row.nodeOffset ?? ROW_NODE_OFFSET);
    const bottom = row.top + row.height;
    height = Math.max(height, bottom);

    if (row.kind !== "agent") {
      firstY ??= nodeY;
      lastY = nodeY;
      const state: StrandNodeState =
        row.kind === "fold" ? "dot" : row.kind === "alone" ? row.state : "trunk";
      nodes.push({ key: row.key, x: TRUNK_X, y: nodeY, state, shape: "round", size: "row" });
      // A heading ends the lanes above it: the next section starts fresh.
      lastOnLane.clear();
      continue;
    }

    const lane = Math.min(Math.max(row.lane, 1), MAX_LANE);
    const x = laneX(lane);
    const parentX = laneX(lane - 1);
    const parent = lane > 1 ? lastOnLane.get(lane - 1) : undefined;
    // A child with no parent row above it (aged out, not recorded) hangs off
    // the trunk instead.
    const fromX = lane > 1 && parent === undefined ? TRUNK_X : parentX;
    if (lane > 1 && parent !== undefined) {
      paths.push({
        key: `${row.key}:reach`,
        d: `M${parentX} ${parent.nodeY}V${row.top}`,
        tone: "strand",
      });
    }
    paths.push({
      key: `${row.key}:out`,
      d: `M${fromX} ${row.top}${curveDown(fromX, row.top, x, nodeY, 0.5)}`,
      tone: "strand",
    });
    if (row.state === "completed") {
      const rise = Math.max(nodeY, bottom - TIE_BACK_RISE);
      paths.push({
        key: `${row.key}:back`,
        d: `M${x} ${nodeY}V${round1(rise)}${curveDown(x, rise, fromX, bottom, 0.5)}`,
        tone: "strand",
        tieBack: row.justLanded === true,
      });
      // A child that came home leaves its parent's strand running past it.
      if (lane > 1 && parent !== undefined) {
        paths.push({
          key: `${row.key}:past`,
          d: `M${parentX} ${row.top}V${bottom}`,
          tone: "strand",
        });
      }
    }
    // A strand that leaves the trunk keeps the trunk running down to it, and
    // to where it ties back in once it has.
    if (fromX === TRUNK_X) {
      firstY ??= row.top;
      lastY = Math.max(lastY ?? row.top, row.state === "completed" ? bottom : row.top);
    }
    nodes.push({
      key: row.key,
      x,
      y: nodeY,
      state: row.state,
      shape: row.shape ?? "round",
      size: "row",
    });
    lastOnLane.set(lane, { nodeY, lane });
    // Deeper lanes belong to this agent now.
    for (const deeper of lastOnLane.keys()) {
      if (deeper > lane) {
        lastOnLane.delete(deeper);
      }
    }
  }

  if (firstY !== null && lastY !== null && lastY > firstY) {
    paths.unshift({ key: "trunk", d: `M${TRUNK_X} ${firstY}V${lastY}`, tone: "trunk" });
  }
  return { paths, nodes, height };
}

/**
 * A thread through a single column (the agent view's identity block and its
 * transcript): one straight line at `x` from `fromY` to `toY`, with a node per
 * entry. Kept here so every drawing in the tab shares one set of node rules.
 */
export interface ThreadStop {
  readonly key: string;
  readonly y: number;
  readonly state: StrandNodeState;
  readonly size?: "row" | "small";
}

export function layoutThread(input: {
  readonly x: number;
  readonly fromY: number;
  readonly toY: number;
  readonly stops: ReadonlyArray<ThreadStop>;
}): StrandDrawing {
  const nodes = input.stops.map((stop): StrandNodeMark => ({
    key: stop.key,
    x: input.x,
    y: stop.y,
    state: stop.state,
    shape: "round",
    size: stop.size ?? "row",
  }));
  const paths: StrandPath[] =
    input.toY > input.fromY
      ? [{ key: "thread", d: `M${input.x} ${input.fromY}V${input.toY}`, tone: "strand" }]
      : [];
  return { paths, nodes, height: Math.max(input.toY, ...input.stops.map((stop) => stop.y)) };
}

/**
 * The stops along a short horizontal thread: sibling agents in the agent view's
 * header, or one bead per agent under a workflow row. `pitch` is the distance
 * between stops; `gaps` adds extra space before the listed indexes (a phase
 * boundary in a bead strip).
 */
export function layoutStops(input: {
  readonly states: ReadonlyArray<StrandNodeState>;
  readonly pitch: number;
  readonly y: number;
  readonly startX: number;
  readonly size: "row" | "small";
  readonly gapsBefore?: ReadonlySet<number>;
  readonly gapWidth?: number;
}): StrandDrawing & { readonly width: number; readonly xs: ReadonlyArray<number> } {
  const xs: number[] = [];
  let x = input.startX;
  input.states.forEach((_, index) => {
    if (index > 0) {
      x += input.pitch + (input.gapsBefore?.has(index) ? (input.gapWidth ?? 0) : 0);
    }
    xs.push(x);
  });
  const nodes = input.states.map((state, index): StrandNodeMark => ({
    key: `stop:${index}`,
    x: xs[index] ?? 0,
    y: input.y,
    state,
    shape: "round",
    size: input.size,
  }));
  const first = xs[0];
  const last = xs[xs.length - 1];
  const paths: StrandPath[] =
    first !== undefined && last !== undefined && last > first
      ? [{ key: "stops", d: `M${first} ${input.y}H${last}`, tone: "trunk" }]
      : [];
  return {
    paths,
    nodes,
    height: input.y * 2,
    width: (last ?? input.startX) + input.startX,
    xs,
  };
}
