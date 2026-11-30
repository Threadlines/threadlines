/**
 * Geometry for a workflow run's view in the Agents tab (WorkflowRunPanel):
 * the Agents tab's fan-out and the Timeline tab's run loom. Both carry on the
 * thread that runs down the view's header at `TRUNK_X`.
 *
 * Pure: measured rows (the fan) or the run's timings (the loom) in, SVG path
 * data and node positions out. The components render what comes back, using
 * the node rules and drawing primitives in agentsStrandGeometry.ts.
 */
import {
  TRUNK_X,
  curveAcross,
  curveDown,
  isHollowNode,
  strandNodeRadius,
  type StrandDrawing,
  type StrandNodeMark,
  type StrandNodeState,
  type StrandPath,
} from "./agentsStrandGeometry";

const round1 = (value: number): number => Math.round(value * 10) / 10;

/* ------------------------------------------------------------------------ */
/* The fan: phases on the trunk, one lane per agent                          */
/* ------------------------------------------------------------------------ */

/** Distance between the fan's lanes. */
export const FAN_LANE_PITCH = 10;
/** Most lanes one phase fans out to; agents past it share the outermost. */
export const FAN_MAX_LANES = 6;
/** Where a fan row's node sits below its top: the middle of its first line. */
export const FAN_NODE_OFFSET = 15;
/** How far below its phase's node the first strand leaves the trunk, and the
 *  step between the strands that leave after it. */
const FAN_EXIT_DROP = 7;
const FAN_EXIT_STEP = 5;
/** The height of a strand's bend between the trunk and its lane. */
const FAN_BEND = 14;
/** How far below the phase's last row the first strand starts home. */
const FAN_RETURN_DROP = 8;
const FAN_RETURN_STEP = 5;
/** A braid must land this far above the next phase's node. */
const FAN_LANDING_CLEARANCE = 6;
/** The shortest gap between two phases. */
const FAN_MIN_GAP = 8;

/** A lane's x in the fan, clamped to the outermost lane. */
export function fanLaneX(lane: number): number {
  return TRUNK_X + FAN_LANE_PITCH * Math.min(Math.max(lane, 1), FAN_MAX_LANES);
}

/** Where every fan row's text starts, for the deepest lane in the list, so
 *  all rows share one left edge. */
export function fanTextInset(deepestLane: number): number {
  return fanLaneX(Math.max(deepestLane, 1)) + 14;
}

/**
 * Lanes for one phase's rows, top to bottom. The first agent takes the
 * outermost lane and each one after it the next lane in, so the strands nest
 * without crossing. A phase that has not started lists its agents on the
 * first lane: they have not left the trunk yet.
 */
export function fanLanes(count: number, phaseQueued: boolean): ReadonlyArray<number> {
  return Array.from({ length: count }, (_, index) =>
    phaseQueued ? 1 : Math.min(count - index, FAN_MAX_LANES),
  );
}

/**
 * The gap to leave after a phase whose finished agents braid home on
 * `tieBacks` lanes, so the braid lands on the trunk above the next phase's
 * node. Each braided lane comes home one step lower than the one before it.
 */
export function fanGapHeight(tieBacks: number): number {
  if (tieBacks <= 0) return FAN_MIN_GAP;
  // The lowest braid lands this far below the last row's node.
  const landing = FAN_RETURN_DROP + FAN_RETURN_STEP * (tieBacks - 1) + FAN_BEND;
  // The last row ends FAN_NODE_OFFSET below its node at the least; the next
  // phase's node sits FAN_NODE_OFFSET below that row's top.
  return Math.max(FAN_MIN_GAP, Math.ceil(landing + FAN_LANDING_CLEARANCE - 2 * FAN_NODE_OFFSET));
}

/** How many lanes of a phase's agents braid home (finished agents, one
 *  braid per lane). */
export function fanTieBackCount(rows: ReadonlyArray<{ lane: number; done: boolean }>): number {
  return new Set(rows.filter((row) => row.done).map((row) => Math.min(row.lane, FAN_MAX_LANES)))
    .size;
}

/** One measured row of the fan. */
export interface FanRow {
  readonly key: string;
  /**
   * `phase` sits on the trunk, `agent` is a strand, `gap` the space between
   * phases, and `other` anything the trunk only passes (a bead strip, the
   * Show all button).
   */
  readonly kind: "phase" | "agent" | "gap" | "other";
  readonly top: number;
  readonly height: number;
  /** Agents only: the lane its strand runs on (fanLanes). */
  readonly lane: number;
  /** An agent that started has left the trunk; a phase none of whose agents
   *  started hangs off the dashed trunk, whatever its node says. */
  readonly started: boolean;
  /** The node: a phase's or an agent's. `completed` agents braid home. */
  readonly state: StrandNodeState;
}

/**
 * The fan: the trunk runs down the gutter from the header's thread; each
 * phase sits on it as a node and fans out one lane per agent. The strands of
 * finished agents braid back into the trunk below the phase's last row;
 * running and failed ones end at their node. Phases still to come hang off
 * a dashed trunk.
 */
export function layoutWorkflowFan(rows: ReadonlyArray<FanRow>): StrandDrawing {
  const paths: StrandPath[] = [];
  const nodes: StrandNodeMark[] = [];
  let height = 0;
  let solidTo = 0;
  let dashTo: number | null = null;

  interface Member {
    readonly nodeY: number;
    readonly lane: number;
    readonly done: boolean;
  }
  let phase: { readonly key: string; readonly nodeY: number; readonly queued: boolean } | null =
    null;
  let deepest = 1;
  let members: Member[] = [];
  // The phase's last agent row, started or not: the braid starts below it.
  let lastRowY: number | null = null;

  // The deepest lane of each phase, for the order its strands leave in.
  const deepestByPhase = new Map<string, number>();
  {
    let current: string | null = null;
    for (const row of rows) {
      if (row.kind === "phase") current = row.key;
      else if (row.kind === "agent" && current !== null && row.started) {
        deepestByPhase.set(
          current,
          Math.max(deepestByPhase.get(current) ?? 1, Math.min(row.lane, FAN_MAX_LANES)),
        );
      }
    }
  }

  const close = () => {
    if (!phase || phase.queued || members.length === 0 || lastRowY === null) return;
    const lastY = lastRowY;
    // One braid per lane, from the lowest finished agent on it; the inner
    // lanes come home first, so no braid crosses another.
    const lowestDone = new Map<number, number>();
    for (const member of members) {
      if (member.done) lowestDone.set(member.lane, member.nodeY);
    }
    [...lowestDone.entries()]
      .toSorted(([a], [b]) => a - b)
      .forEach(([lane, fromY], order) => {
        const x = fanLaneX(lane);
        const y = lastY + FAN_RETURN_DROP + order * FAN_RETURN_STEP;
        paths.push({
          key: `${phase!.key}:home:${lane}`,
          d: `M${x} ${round1(fromY)}V${round1(y)}${curveDown(x, y, TRUNK_X, y + FAN_BEND)}`,
          tone: "strand",
        });
        solidTo = Math.max(solidTo, y + FAN_BEND);
      });
    solidTo = Math.max(solidTo, lastY);
  };

  for (const row of rows) {
    height = Math.max(height, row.top + row.height);
    const nodeY = row.top + FAN_NODE_OFFSET;
    if (row.kind === "phase") {
      close();
      const queued = row.state === "queued" || !row.started;
      phase = { key: row.key, nodeY, queued };
      deepest = deepestByPhase.get(row.key) ?? 1;
      members = [];
      lastRowY = null;
      if (queued) dashTo = nodeY;
      else solidTo = Math.max(solidTo, nodeY);
      nodes.push({
        key: row.key,
        x: TRUNK_X,
        y: nodeY,
        state: row.state,
        shape: "round",
        size: "row",
      });
      continue;
    }
    if (row.kind !== "agent") continue;
    const lane = Math.min(Math.max(row.lane, 1), FAN_MAX_LANES);
    const x = fanLaneX(lane);
    nodes.push({ key: row.key, x, y: nodeY, state: row.state, shape: "round", size: "row" });
    lastRowY = nodeY;
    if (!row.started || row.state === "queued" || !phase || phase.queued) {
      // Not started: its node waits beside the trunk, no strand yet.
      continue;
    }
    const exitY = phase.nodeY + FAN_EXIT_DROP + (deepest - lane) * FAN_EXIT_STEP;
    const bendEnd = exitY + FAN_BEND;
    paths.push({
      key: `${row.key}:out`,
      d: `M${TRUNK_X} ${round1(exitY)}${curveDown(TRUNK_X, exitY, x, bendEnd)}${
        nodeY > bendEnd ? `V${round1(nodeY)}` : ""
      }`,
      tone: "strand",
    });
    members.push({ nodeY, lane, done: row.state === "completed" });
  }
  close();

  paths.unshift({ key: "trunk", d: `M${TRUNK_X} 0V${round1(solidTo)}`, tone: "trunk" });
  if (dashTo !== null && dashTo > solidTo + 5) {
    paths.splice(1, 0, {
      key: "trunk:to-come",
      d: `M${TRUNK_X} ${round1(solidTo + 5)}V${round1(dashTo)}`,
      tone: "dashed",
    });
  }
  return { paths, nodes, height };
}

/* ------------------------------------------------------------------------ */
/* The run loom: the run on a map of time                                   */
/* ------------------------------------------------------------------------ */

/** The trunk's y in the loom; phase labels sit above it. */
export const LOOM_TRUNK_Y = 30;
/** Where the time axis starts: just past the bend from the header's thread. */
export const LOOM_AXIS_X = 34;
/** Room kept right of now for the phases still to come. */
const LOOM_TO_COME_ROOM = 40;
const LOOM_RIGHT_PAD = 12;
/** Lane pitch while a phase has this many agents or fewer; denser past it. */
const LOOM_PITCH = 13;
const LOOM_ROOMY_LANES = 12;
const LOOM_MIN_PITCH = 7;
/** Most stagger between the strands of one phase leaving the trunk. */
const LOOM_MAX_STAGGER = 18;
const LOOM_STAGGER_STEP = 3;
/** The halo a nearer strand cuts out of the farther ones it crosses. */
export const LOOM_HALO_WIDTH = 5;

export interface LoomPhaseInput {
  readonly key: string;
  readonly title: string;
  /** `completed`, `running`, `failed` or `stopped` once it started; `queued`
   *  before. */
  readonly state: StrandNodeState;
  /** Where its first agent started, as a fraction of the axis; null before. */
  readonly start: number | null;
}

export interface LoomAgentInput {
  readonly key: string;
  readonly phaseKey: string;
  /** Its node: `completed` agents tap back into the trunk instead. */
  readonly state: StrandNodeState;
  /** Where it started and ended (or now), as fractions of the axis. Null
   *  start: still waiting to start. */
  readonly start: number | null;
  readonly end: number;
  /** Where its wait began, when it waited before it started. */
  readonly waitFrom: number | null;
}

export interface LoomStrand {
  readonly key: string;
  /** Its run (solid) and its wait (dashed), either absent. */
  readonly runD: string | null;
  readonly waitD: string | null;
  /** Both together, for the halo it cuts out of farther strands. */
  readonly haloD: string;
  readonly node: StrandNodeMark | null;
}

export interface RunLoom {
  /** The header's thread turning into the trunk, on to now. */
  readonly trunkD: string;
  /** Dashed from now to the phases still to come. */
  readonly toComeD: string | null;
  /** Farthest lane first: each one is drawn over the ones before it. */
  readonly strands: ReadonlyArray<LoomStrand>;
  readonly phaseNodes: ReadonlyArray<StrandNodeMark>;
  /** Hollow nodes on the trunk, which the lines must not show through. */
  readonly hollows: ReadonlyArray<StrandNodeMark>;
  readonly labels: ReadonlyArray<{
    readonly key: string;
    readonly title: string;
    readonly x: number;
    readonly maxWidth: number;
    readonly align: "start" | "end";
    readonly live: boolean;
  }>;
  readonly ticks: ReadonlyArray<{
    readonly x: number;
    readonly label: string;
    readonly align: "start" | "middle" | "end";
  }>;
  readonly height: number;
  readonly lanePitch: number;
}

/** Labels narrower than this are left out; the node still marks the phase. */
const MIN_LABEL_WIDTH = 24;

/** The pitch between lanes for a phase this many agents deep. */
export function loomLanePitch(deepestLane: number): number {
  if (deepestLane <= LOOM_ROOMY_LANES) return LOOM_PITCH;
  return Math.max(LOOM_MIN_PITCH, round1((LOOM_PITCH * LOOM_ROOMY_LANES) / deepestLane));
}

/**
 * The run on a map of time, from the marketing site's loom. The header's
 * thread bends into a trunk that runs left to right to now; each phase sits
 * on it where its first agent started and fans out below it, one lane per
 * agent in order. A strand runs from its agent's start to its end; a
 * finished one taps back into the trunk, a running one reaches now, and a
 * wait before it started is dashed. Strands are listed farthest lane first,
 * so a nearer one is drawn over the farther ones it crosses.
 */
export function layoutRunLoom(input: {
  readonly width: number;
  readonly phases: ReadonlyArray<LoomPhaseInput>;
  readonly agents: ReadonlyArray<LoomAgentInput>;
  /** Time ticks, `at` as a fraction of the axis. */
  readonly ticks: ReadonlyArray<{ readonly at: number; readonly label: string }>;
}): RunLoom {
  const toCome = input.phases.filter((phase) => phase.start === null && phase.state === "queued");
  const xNow = Math.max(
    LOOM_AXIS_X + 40,
    input.width - LOOM_RIGHT_PAD - (toCome.length > 0 ? LOOM_TO_COME_ROOM : 0),
  );
  const x = (at: number) => LOOM_AXIS_X + Math.min(Math.max(at, 0), 1) * (xNow - LOOM_AXIS_X);
  const TY = LOOM_TRUNK_Y;

  const byPhase = new Map<string, LoomAgentInput[]>();
  for (const agent of input.agents) {
    const list = byPhase.get(agent.phaseKey) ?? [];
    list.push(agent);
    byPhase.set(agent.phaseKey, list);
  }
  const deepest = Math.max(1, ...[...byPhase.values()].map((list) => list.length));
  const pitch = loomLanePitch(deepest);

  const placed: Array<{ readonly lane: number; readonly strand: LoomStrand }> = [];
  for (const [, agents] of byPhase) {
    const count = agents.length;
    const stagger = count > 1 ? Math.min(LOOM_STAGGER_STEP, LOOM_MAX_STAGGER / (count - 1)) : 0;
    agents.forEach((agent, index) => {
      const lane = index + 1;
      const y = TY + pitch * lane;
      const drop = y - TY;
      // The outer lanes leave first, so the strands of one phase nest.
      const offset = (count - lane) * stagger;
      const bend = 5 + 0.22 * drop;
      const home = 5 + 0.2 * drop;
      const leaveAt = agent.waitFrom ?? agent.start;
      const xLeave = round1(x(leaveAt ?? agent.end) + offset);
      const xLane = round1(xLeave + bend);
      const leave = `M${xLeave} ${TY}${curveAcross(xLeave, TY, xLane, y)}`;
      const xStart = agent.start === null ? null : Math.max(xLane, round1(x(agent.start)));
      const xEnd = Math.max(xStart ?? xLane, round1(x(agent.end)));

      let waitD: string | null = null;
      let runD: string | null = null;
      let node: StrandNodeMark | null = null;
      const endNode = (state: StrandNodeState, at: number) => {
        node = { key: agent.key, x: round1(at), y, state, shape: "round", size: "row" };
      };

      if (xStart === null) {
        // Still waiting: dashed from when it was queued to now.
        const stop = round1(xEnd - strandNodeRadius({ state: "queued", size: "row" }) - 1);
        waitD = `${leave}${stop > xLane ? `H${stop}` : ""}`;
        endNode("queued", xEnd);
      } else {
        const waited = agent.waitFrom !== null && xStart - xLane >= 2;
        const runFrom = waited ? `M${xStart} ${y}` : leave;
        if (waited) waitD = `${leave}H${xStart}`;
        if (agent.state === "completed") {
          const xBack = round1(Math.max(xStart, xEnd - home));
          const land = round1(xBack + home);
          runD = `${runFrom}H${xBack}${curveAcross(xBack, y, land, TY)}`;
        } else {
          const hollow = isHollowNode(agent.state);
          const stop = hollow
            ? round1(xEnd - strandNodeRadius({ state: agent.state, size: "row" }) - 1)
            : xEnd;
          runD = `${runFrom}${stop > xStart ? `H${stop}` : ""}`;
          endNode(agent.state, xEnd);
        }
      }
      placed.push({
        lane,
        strand: {
          key: agent.key,
          runD,
          waitD,
          haloD: [waitD, runD].filter((d) => d !== null).join(""),
          node,
        },
      });
    });
  }
  // Farthest first; a stable sort keeps phase order within a lane.
  const strands = placed.toSorted((a, b) => b.lane - a.lane).map((entry) => entry.strand);

  const started = input.phases.filter((phase) => phase.start !== null);
  const phaseNodes: StrandNodeMark[] = started.map((phase) => ({
    key: phase.key,
    x: round1(x(phase.start!)),
    y: TY,
    state: phase.state,
    shape: "round",
    size: "row",
  }));
  const toComeX = round1(input.width - LOOM_RIGHT_PAD + 2);
  if (toCome.length > 0) {
    phaseNodes.push({
      key: toCome[0]!.key,
      x: toComeX,
      y: TY,
      state: "queued",
      shape: "round",
      size: "row",
    });
  }

  // Labels: each started phase from its node to the next one; the next phase
  // to come at the right edge.
  const toComeWidth = toCome.length > 0 ? Math.min(input.width * 0.4, 120) : 0;
  const labels: Array<RunLoom["labels"][number]> = [];
  started.forEach((phase, index) => {
    const at = round1(x(phase.start!) - 4);
    const next = started[index + 1];
    const limit =
      next !== undefined
        ? x(next.start!) - 4
        : input.width - LOOM_RIGHT_PAD - (toComeWidth > 0 ? toComeWidth + 8 : 0);
    const maxWidth = Math.floor(limit - at - 6);
    if (maxWidth >= MIN_LABEL_WIDTH) {
      labels.push({
        key: phase.key,
        title: phase.title,
        x: at,
        maxWidth,
        align: "start",
        live: phase.state === "running",
      });
    }
  });
  if (toCome.length > 0) {
    labels.push({
      key: toCome[0]!.key,
      title: toCome[0]!.title,
      x: input.width - 6,
      maxWidth: Math.floor(toComeWidth),
      align: "end",
      live: false,
    });
  }

  const hollows = phaseNodes.filter((node) => isHollowNode(node.state));
  const ticks = input.ticks.map((tick, index) => {
    const at = round1(x(tick.at));
    const align: "start" | "middle" | "end" =
      index === 0 ? "start" : at > input.width - 24 ? "end" : "middle";
    return { x: at, label: tick.label, align };
  });

  return {
    trunkD: `M${TRUNK_X} 0V${TY - 12}C${TRUNK_X} ${TY - 5.4} ${TRUNK_X + 5.4} ${TY} ${TRUNK_X + 12} ${TY}H${round1(xNow)}`,
    toComeD: toCome.length > 0 ? `M${round1(xNow + 6)} ${TY}H${toComeX}` : null,
    strands,
    phaseNodes,
    hollows,
    labels,
    ticks,
    height: TY + pitch * deepest + 10,
    lanePitch: pitch,
  };
}
