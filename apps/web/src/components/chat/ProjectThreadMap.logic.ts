import type { ThreadStatusPill } from "../Sidebar.logic";
import {
  THREAD_STATUS_PRESENTATION,
  type ThreadStatusGroup,
  type ThreadStatusPresentation,
  type ThreadStatusTone,
} from "./threadStatusGroups";

/**
 * The new-thread screen's map of a project: the main line, a loop above it for
 * each pull request that landed lately, and a named branch below it for each
 * thread worth getting back to. Home draws the same thing zoomed out, one line
 * per project. Everything here is pure, so the picture is tested as data and
 * the components only paint it.
 */

export type ThreadMapTone = ThreadStatusTone;

/** How the counts read a thread, which is coarser than its colour. */
export type ThreadMapGroup = ThreadStatusGroup;

/** A lane's group: a status group, or a recent thread with no status to show. */
export type ThreadMapLaneGroup = ThreadMapGroup | "recent";

/** Lanes for threads with a status. More than this and the map stops reading as a glance. */
export const THREAD_MAP_MAX_STATUS_LANES = 4;
/** Recent threads fill the map up to this many lanes, so a quiet project still shows where it was. */
export const THREAD_MAP_MIN_LANES = 3;
/** Lanes once the user asks for the rest. */
export const THREAD_MAP_EXPANDED_LANES = 10;
export const THREAD_MAP_MAX_LOOPS = 4;
export const THREAD_MAP_MERGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;

export interface ThreadMapThreadInput {
  readonly key: string;
  readonly title: string;
  readonly createdAt: string;
  /** When the thread last moved, for choosing which threads get a lane. */
  readonly activityAt: string;
  /** The sidebar's status for the thread, or null when it shows none. */
  readonly statusLabel: ThreadStatusPill["label"] | null;
}

export interface ThreadMapLane {
  readonly key: string;
  readonly title: string;
  readonly activityAt: string;
  /** Null for a recent thread with nothing to report. */
  readonly statusLabel: ThreadStatusPill["label"] | null;
  /** Null for a recent thread: it draws in the quiet line colour. */
  readonly tone: ThreadMapTone | null;
  readonly group: ThreadMapLaneGroup;
}

export interface ThreadMapCounts {
  readonly needsYou: number;
  readonly working: number;
  readonly finished: number;
}

function timestampMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Which threads get a lane, the counts, and how many threads were left off.
 *
 * Threads the sidebar shows a status for come first, blocked ones before
 * running ones before finished ones, up to {@link THREAD_MAP_MAX_STATUS_LANES}.
 * Recent threads with no status fill the map up to {@link THREAD_MAP_MIN_LANES},
 * so the map also does the job the recent-threads list used to. Expanded, the
 * map takes up to {@link THREAD_MAP_EXPANDED_LANES} of either kind.
 *
 * Lanes come back newest first, which is the order the layout stacks them in,
 * nearest the main line outward.
 */
export function deriveThreadMapLanes(
  threads: readonly ThreadMapThreadInput[],
  options: { readonly expanded?: boolean } = {},
): {
  readonly lanes: readonly ThreadMapLane[];
  readonly counts: ThreadMapCounts;
  /** Threads with no lane, for the "N more" fold. */
  readonly moreCount: number;
} {
  const counts = { needsYou: 0, working: 0, finished: 0 };
  const withStatus: {
    readonly thread: ThreadMapThreadInput;
    readonly statusLabel: ThreadStatusPill["label"];
    readonly presentation: ThreadStatusPresentation;
  }[] = [];
  const recent: ThreadMapThreadInput[] = [];
  for (const thread of threads) {
    if (thread.statusLabel === null) {
      recent.push(thread);
      continue;
    }
    const presentation = THREAD_STATUS_PRESENTATION[thread.statusLabel];
    counts[presentation.group] += 1;
    withStatus.push({ thread, statusLabel: thread.statusLabel, presentation });
  }

  const expanded = options.expanded === true;
  const statusLimit = expanded ? THREAD_MAP_EXPANDED_LANES : THREAD_MAP_MAX_STATUS_LANES;
  const fillTo = expanded ? THREAD_MAP_EXPANDED_LANES : THREAD_MAP_MIN_LANES;

  const statusLanes = withStatus
    .toSorted(
      (left, right) =>
        left.presentation.rank - right.presentation.rank ||
        timestampMs(right.thread.activityAt) - timestampMs(left.thread.activityAt) ||
        left.thread.key.localeCompare(right.thread.key),
    )
    .slice(0, statusLimit)
    .map(({ thread, statusLabel, presentation }): ThreadMapLane => ({
      key: thread.key,
      title: thread.title,
      activityAt: thread.activityAt,
      statusLabel,
      tone: presentation.tone,
      group: presentation.group,
    }));
  const recentLanes = recent
    .toSorted(
      (left, right) =>
        timestampMs(right.activityAt) - timestampMs(left.activityAt) ||
        left.key.localeCompare(right.key),
    )
    .slice(0, Math.max(0, fillTo - statusLanes.length))
    .map((thread): ThreadMapLane => ({
      key: thread.key,
      title: thread.title,
      activityAt: thread.activityAt,
      statusLabel: null,
      tone: null,
      group: "recent",
    }));
  const createdAtByKey = new Map(threads.map((thread) => [thread.key, thread.createdAt]));
  const lanes = [...statusLanes, ...recentLanes].toSorted(
    (left, right) =>
      timestampMs(createdAtByKey.get(right.key) ?? "") -
        timestampMs(createdAtByKey.get(left.key) ?? "") || left.key.localeCompare(right.key),
  );

  return { lanes, counts, moreCount: threads.length - lanes.length };
}

/**
 * The word a lane spends on its status, the sidebar's where it has one:
 * "working", "approval", "finished". Null for a recent thread, which shows only
 * how long ago it moved.
 */
export function threadMapStatusWord(
  lane: Pick<ThreadMapLane, "statusLabel" | "group">,
): string | null {
  if (lane.statusLabel === null) return null;
  switch (lane.statusLabel) {
    case "Pending Approval":
      return "approval";
    case "Awaiting Input":
      return "input";
    case "Goal Blocked":
      return "blocked";
    case "Goal Budget":
      return "budget";
    case "Working":
    case "Starting":
    case "Answering":
      return "working";
    case "Completed":
      return "finished";
    default:
      return lane.statusLabel.toLowerCase();
  }
}

export interface ThreadMapMergeInput {
  readonly key: string;
  /** One repository on one host, so the listing cap is applied per repository. */
  readonly repositoryScope: string;
  /** When it landed. A landing the host did not date is left off the map. */
  readonly settledAt?: string | undefined;
}

/**
 * The merges inside the window: the newest few to draw, oldest first, every
 * merge in the window (for Home's dots), and how many there were.
 *
 * The listing behind this is capped per repository, and hosts do not order it
 * by merge time (one lists by creation, another by last update), so a full
 * listing proves nothing about what it left out: an old pull request touched
 * today can crowd a recent merge off it. Whenever a repository's listing is
 * full, the count is reported as a floor rather than passed off as exact.
 */
export function deriveThreadMapMerges<T extends ThreadMapMergeInput>(input: {
  readonly entries: readonly T[];
  readonly nowMs: number;
  /** How many settled pull requests the server lists per repository. */
  readonly listLimit: number;
}): {
  readonly loops: readonly T[];
  readonly inWindow: readonly T[];
  readonly count: number;
  readonly countIsFloor: boolean;
} {
  const recent = input.entries
    .filter((entry) => {
      if (entry.settledAt === undefined) return false;
      return input.nowMs - timestampMs(entry.settledAt) <= THREAD_MAP_MERGE_WINDOW_MS;
    })
    .toSorted(
      (left, right) =>
        timestampMs(right.settledAt ?? "") - timestampMs(left.settledAt ?? "") ||
        left.key.localeCompare(right.key),
    );

  const listedPerRepository = new Map<string, number>();
  for (const entry of input.entries) {
    listedPerRepository.set(
      entry.repositoryScope,
      (listedPerRepository.get(entry.repositoryScope) ?? 0) + 1,
    );
  }
  const countIsFloor = [...listedPerRepository.values()].some(
    (listed) => listed >= input.listLimit,
  );

  return {
    loops: recent.slice(0, THREAD_MAP_MAX_LOOPS).toReversed(),
    inWindow: recent.toReversed(),
    count: recent.length,
    countIsFloor,
  };
}

export type ThreadMapCountGroup = ThreadMapGroup | "merged" | "none";

/** The counts line, as the phrases it joins. */
export function formatThreadMapCaption(input: {
  readonly hasAnyThread: boolean;
  readonly counts: ThreadMapCounts;
  /** Null when the merged listing has not been read, which is not zero. */
  readonly merged: { readonly count: number; readonly countIsFloor: boolean } | null;
  /** Home's rows say "4 merged"; the project screen adds "this week". */
  readonly mergedSuffix?: string;
}): readonly { readonly group: ThreadMapCountGroup; readonly text: string }[] {
  const parts: { group: ThreadMapCountGroup; text: string }[] = [];
  const { needsYou, working, finished } = input.counts;
  if (working > 0) parts.push({ group: "working", text: `${working} working` });
  if (needsYou > 0) {
    parts.push({
      group: "needsYou",
      text: needsYou === 1 ? "1 needs you" : `${needsYou} need you`,
    });
  }
  if (finished > 0) parts.push({ group: "finished", text: `${finished} finished` });
  if (parts.length === 0) {
    parts.push({
      group: "none",
      text: input.hasAnyThread ? "Nothing running" : "No threads yet",
    });
  }
  if (input.merged !== null && input.merged.count > 0) {
    parts.push({
      group: "merged",
      text: `${input.merged.count}${input.merged.countIsFloor ? "+" : ""} merged${input.mergedSuffix ?? " this week"}`,
    });
  }
  return parts;
}

/**
 * Where a moment falls on Home's week-long line, from 0 (a week ago) to 1
 * (now). Anything older sits at the start; a clock running behind sits at now.
 */
export function weekLinePosition(atIso: string, nowMs: number): number {
  const fraction = 1 - (nowMs - timestampMs(atIso)) / THREAD_MAP_MERGE_WINDOW_MS;
  return Math.min(1, Math.max(0, fraction));
}

/* ------------------------------------------------------------------ layout */

/** Below this width the map is drawn as rows off a gutter line instead. */
export const THREAD_MAP_MIN_DRAWN_WIDTH = 520;
/** How far left of the right edge the main line ends: now. */
const NOW_INSET = 56;
const MAIN_START_X = 8;
/** The main line's height when loops need the room above it, and when not. */
const MAIN_Y_WITH_LOOPS = 78;
const MAIN_Y_BARE = 30;
const LOOP_RISE = 26;
const LOOP_WIDTH = 96;
const LOOP_STEP = 138;
/** The newest loop's end, left of now. */
const LOOP_LAST_INSET = 60;
/** How wide a loop's label may be, centred over the loop. */
export const THREAD_MAP_LOOP_LABEL_WIDTH = 132;
const LANE_FIRST_DROP = 46;
const LANE_GAP = 42;
/** Where the newest lane leaves the main line, and how far each older one steps left. */
const LANE_FIRST_START_X = 228;
const LANE_STEP = 54;
/** An expanded map's lanes curve tighter, so ten of them fit without crossing. */
const COMPACT_LANE_CURVE = 14;
const COMPACT_LANE_STEP = 30;
const COMPACT_LANE_LAST_START_X = 40;
/** Active lanes run almost to now; quiet ones (finished, recent) stop shorter. */
const ACTIVE_TIP_INSET = 44;
const QUIET_TIP_INSET = 110;
/** A lane's label sits this far above its line, its two text rows ending on it. */
const LANE_LABEL_RISE = 25;
const LOOP_LABEL_RISE = 38;
/** Room under the last lane for the "N more" fold. */
const MORE_ROW_HEIGHT = 34;

export interface ThreadMapRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ThreadMapLaneLayout {
  readonly key: string;
  readonly path: string;
  /** Where the branch leaves the main line, and where its curve has landed. */
  readonly startX: number;
  readonly runStartX: number;
  readonly y: number;
  readonly tip: { readonly x: number; readonly y: number };
  /** The label: its top-left corner and the room it has before the tip. */
  readonly label: { readonly x: number; readonly y: number; readonly maxWidth: number };
}

export interface ThreadMapLoopLayout {
  readonly key: string;
  readonly path: string;
  readonly dot: { readonly x: number; readonly y: number };
  /** The label's centre and top. */
  readonly label: { readonly centerX: number; readonly y: number };
}

export interface ThreadMapLayout {
  readonly width: number;
  readonly height: number;
  readonly mainY: number;
  readonly mainPath: string;
  /** Now: where the main line ends and the live line to the composer leaves. */
  readonly end: { readonly x: number; readonly y: number };
  readonly lanes: readonly ThreadMapLaneLayout[];
  readonly loops: readonly ThreadMapLoopLayout[];
  /** The "N more" fold's top-left corner, under the last lane. */
  readonly more: { readonly x: number; readonly y: number } | null;
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/** How many loops fit left of now at this width, newest first. */
function loopsThatFit(width: number): number {
  const lastEnd = width - NOW_INSET - LOOP_LAST_INSET;
  return Math.max(0, Math.floor((lastEnd - LOOP_WIDTH - MAIN_START_X) / LOOP_STEP) + 1);
}

/**
 * Places the lines for a column `width` wide. A schematic rather than a time
 * scale: order is kept, distance is not, so three threads started this
 * morning do not pile up on the right edge.
 *
 * Lanes arrive newest first. The newest leaves the main line last and takes
 * the lane nearest it; each older one leaves earlier and drops further, so an
 * older branch has finished falling before a newer one starts and no two
 * lines cross. Each lane carries its name on the line, so the map needs no
 * hover to be read.
 */
export function layoutThreadMap(input: {
  readonly width: number;
  readonly lanes: readonly Pick<ThreadMapLane, "key" | "group">[];
  readonly loops: readonly { readonly key: string }[];
  readonly hasMore: boolean;
}): ThreadMapLayout {
  const width = Math.max(THREAD_MAP_MIN_DRAWN_WIDTH, Math.round(input.width));
  const nowX = width - NOW_INSET;
  const lanes = input.lanes.slice(0, THREAD_MAP_EXPANDED_LANES);
  const loops = input.loops.slice(-Math.min(THREAD_MAP_MAX_LOOPS, loopsThatFit(width)));
  const mainY = loops.length > 0 ? MAIN_Y_WITH_LOOPS : MAIN_Y_BARE;
  const compact = lanes.length > THREAD_MAP_MAX_STATUS_LANES;

  let previousStartX: number | null = null;
  const laneLayouts = lanes.map((lane, index): ThreadMapLaneLayout => {
    const y = mainY + LANE_FIRST_DROP + LANE_GAP * index;
    const curve = compact ? COMPACT_LANE_CURVE : 14 + (y - mainY) * 0.11;
    // Each older lane leaves at least its own curve's width earlier, so it
    // has landed before the newer one leaves.
    const startX =
      previousStartX === null
        ? compact
          ? COMPACT_LANE_LAST_START_X + (lanes.length - 1) * COMPACT_LANE_STEP
          : LANE_FIRST_START_X
        : previousStartX - Math.max(compact ? COMPACT_LANE_STEP : LANE_STEP, 2 * curve + 2);
    previousStartX = startX;
    const runStartX = startX + 2 * curve;
    const quiet = lane.group === "finished" || lane.group === "recent";
    const tipX = nowX - (quiet ? QUIET_TIP_INSET : ACTIVE_TIP_INSET);
    return {
      key: lane.key,
      path: `M ${round(startX)} ${mainY} C ${round(startX + curve)} ${mainY} ${round(startX + curve)} ${y} ${round(runStartX)} ${y} L ${round(tipX)} ${y}`,
      startX: round(startX),
      runStartX: round(runStartX),
      y,
      tip: { x: round(tipX), y },
      label: {
        x: Math.round(runStartX + 2),
        y: y - LANE_LABEL_RISE,
        maxWidth: Math.max(0, Math.round(tipX - runStartX - 14)),
      },
    };
  });

  const loopTopY = mainY - LOOP_RISE;
  const loopLayouts = loops.map((loop, index): ThreadMapLoopLayout => {
    // The newest loop sits nearest now; older ones step left from it.
    const fromNewest = loops.length - 1 - index;
    const endX = nowX - LOOP_LAST_INSET - fromNewest * LOOP_STEP;
    const startX = endX - LOOP_WIDTH;
    return {
      key: loop.key,
      path: `M ${startX} ${mainY} C ${startX + 13} ${mainY} ${startX + 13} ${loopTopY} ${startX + 26} ${loopTopY} L ${endX - 26} ${loopTopY} C ${endX - 13} ${loopTopY} ${endX - 13} ${mainY} ${endX} ${mainY}`,
      dot: { x: endX, y: mainY },
      label: { centerX: startX + LOOP_WIDTH / 2, y: loopTopY - LOOP_LABEL_RISE },
    };
  });

  const lastLane = laneLayouts.at(-1);
  const bottom = (lastLane?.y ?? mainY + 30) + 16;
  const more =
    input.hasMore && lastLane
      ? { x: Math.round(lastLane.runStartX + 2), y: lastLane.y + 10 }
      : null;
  return {
    width,
    height: bottom + (more ? MORE_ROW_HEIGHT - 12 : 0),
    mainY,
    mainPath: `M ${MAIN_START_X} ${mainY} L ${nowX} ${mainY}`,
    end: { x: nowX, y: mainY },
    lanes: laneLayouts,
    loops: loopLayouts,
    more,
  };
}
