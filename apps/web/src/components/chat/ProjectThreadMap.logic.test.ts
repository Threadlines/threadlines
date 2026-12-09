import { describe, expect, it } from "vite-plus/test";

import {
  deriveThreadMapLanes,
  deriveThreadMapMerges,
  formatThreadMapCaption,
  layoutThreadMap,
  THREAD_MAP_EXPANDED_LANES,
  THREAD_MAP_MAX_STATUS_LANES,
  THREAD_MAP_MIN_DRAWN_WIDTH,
  THREAD_MAP_MIN_LANES,
  threadMapStatusWord,
  type ThreadMapLaneGroup,
  type ThreadMapThreadInput,
  weekLinePosition,
} from "./ProjectThreadMap.logic";

const HOUR_MS = 60 * 60 * 1_000;
const DAY_MS = 24 * HOUR_MS;
const NOW_MS = Date.parse("2026-10-05T20:00:00.000Z");
const ago = (ms: number) => new Date(NOW_MS - ms).toISOString();

function thread(
  key: string,
  statusLabel: ThreadMapThreadInput["statusLabel"],
  overrides: Partial<ThreadMapThreadInput> = {},
): ThreadMapThreadInput {
  return {
    key,
    title: key,
    createdAt: ago(DAY_MS),
    activityAt: ago(HOUR_MS),
    statusLabel,
    ...overrides,
  };
}

describe("deriveThreadMapLanes", () => {
  it("fills a quiet map with recent threads, newest activity first, and counts the rest", () => {
    const { lanes, counts, moreCount } = deriveThreadMapLanes([
      thread("old-idle", null, { activityAt: ago(5 * DAY_MS) }),
      thread("idle", null, { activityAt: ago(2 * HOUR_MS) }),
      thread("older-idle", null, { activityAt: ago(3 * DAY_MS) }),
      thread("running", "Working"),
    ]);

    expect(lanes).toHaveLength(THREAD_MAP_MIN_LANES);
    expect(new Set(lanes.map((lane) => lane.key))).toEqual(
      new Set(["running", "idle", "older-idle"]),
    );
    expect(lanes.find((lane) => lane.key === "idle")).toMatchObject({
      group: "recent",
      tone: null,
      statusLabel: null,
    });
    expect(counts).toEqual({ needsYou: 0, working: 1, finished: 0 });
    expect(moreCount).toBe(1);
  });

  it("gives blocked threads a lane before running and finished ones, and counts them all", () => {
    const { lanes, counts, moreCount } = deriveThreadMapLanes([
      thread("done-1", "Completed"),
      thread("work-1", "Working"),
      thread("work-2", "Waiting"),
      thread("work-3", "Starting"),
      thread("failed", "Failed"),
      thread("approval", "Pending Approval"),
      thread("plan", "Plan Ready"),
      thread("idle", null),
    ]);

    expect(lanes).toHaveLength(THREAD_MAP_MAX_STATUS_LANES);
    expect(new Set(lanes.map((lane) => lane.key))).toEqual(
      new Set(["failed", "approval", "plan", "work-1"]),
    );
    expect(lanes.find((lane) => lane.key === "failed")?.tone).toBe("red");
    // The counts still own up to the threads that did not get a lane.
    expect(counts).toEqual({ needsYou: 3, working: 3, finished: 1 });
    expect(moreCount).toBe(4);
  });

  it("takes up to the expanded limit of either kind when asked for the rest", () => {
    const threads = Array.from({ length: 14 }, (_, index) =>
      thread(`t-${index}`, index < 2 ? "Working" : null, {
        activityAt: ago((index + 1) * HOUR_MS),
      }),
    );
    const { lanes, moreCount } = deriveThreadMapLanes(threads, { expanded: true });

    expect(lanes).toHaveLength(THREAD_MAP_EXPANDED_LANES);
    expect(lanes.filter((lane) => lane.group === "working")).toHaveLength(2);
    expect(moreCount).toBe(4);
  });

  it("orders lanes newest first, the order the layout stacks them from the main line", () => {
    const { lanes } = deriveThreadMapLanes([
      thread("old", "Working", { createdAt: ago(3 * DAY_MS) }),
      thread("new", "Working", { createdAt: ago(HOUR_MS) }),
      thread("mid", "Pending Approval", { createdAt: ago(DAY_MS) }),
    ]);

    expect(lanes.map((lane) => lane.key)).toEqual(["new", "mid", "old"]);
  });
});

describe("threadMapStatusWord", () => {
  it("speaks the sidebar's words, and has none for a recent thread", () => {
    expect(threadMapStatusWord({ statusLabel: "Pending Approval", group: "needsYou" })).toBe(
      "approval",
    );
    expect(threadMapStatusWord({ statusLabel: "Starting", group: "working" })).toBe("working");
    expect(threadMapStatusWord({ statusLabel: "Completed", group: "finished" })).toBe("finished");
    expect(threadMapStatusWord({ statusLabel: null, group: "recent" })).toBeNull();
  });
});

describe("deriveThreadMapMerges", () => {
  const merge = (
    key: string,
    settledAt: string | undefined,
    repositoryScope = "github:acme/app",
  ) => ({
    key,
    repositoryScope,
    settledAt,
  });

  it("draws the newest merges of the week oldest first and counts the rest", () => {
    const result = deriveThreadMapMerges({
      entries: [
        merge("a", ago(6 * DAY_MS)),
        merge("b", ago(2 * DAY_MS)),
        merge("c", ago(HOUR_MS)),
        merge("d", ago(3 * DAY_MS)),
        merge("e", ago(4 * DAY_MS)),
        merge("stale", ago(9 * DAY_MS)),
        merge("undated", undefined),
      ],
      nowMs: NOW_MS,
      listLimit: 30,
    });

    expect(result.loops.map((entry) => entry.key)).toEqual(["e", "d", "b", "c"]);
    expect(result.inWindow.map((entry) => entry.key)).toEqual(["a", "e", "d", "b", "c"]);
    expect(result.count).toBe(5);
    expect(result.countIsFloor).toBe(false);
  });

  it("reports a floor whenever a repository's listing is full", () => {
    // Hosts do not order the capped listing by merge time, so a full one may
    // have left a recent merge out even when it reaches past the week.
    const full = [
      merge("recent-1", ago(HOUR_MS)),
      merge("recent-2", ago(2 * HOUR_MS)),
      merge("old", ago(20 * DAY_MS)),
    ];

    const capped = deriveThreadMapMerges({ entries: full, nowMs: NOW_MS, listLimit: 3 });
    expect(capped.count).toBe(2);
    expect(capped.countIsFloor).toBe(true);
    expect(
      deriveThreadMapMerges({ entries: full, nowMs: NOW_MS, listLimit: 30 }).countIsFloor,
    ).toBe(false);
  });
});

describe("formatThreadMapCaption", () => {
  const none = { needsYou: 0, working: 0, finished: 0 };

  it("does not pass an unread merged listing off as zero merges", () => {
    const caption = formatThreadMapCaption({
      hasAnyThread: true,
      counts: { needsYou: 1, working: 2, finished: 0 },
      merged: null,
    });

    expect(caption.map((part) => part.text)).toEqual(["2 working", "1 needs you"]);
  });

  it("says so when nothing is running, and marks a capped merge count", () => {
    expect(
      formatThreadMapCaption({
        hasAnyThread: true,
        counts: none,
        merged: { count: 30, countIsFloor: true },
      }).map((part) => part.text),
    ).toEqual(["Nothing running", "30+ merged this week"]);
    expect(
      formatThreadMapCaption({
        hasAnyThread: false,
        counts: none,
        merged: { count: 2, countIsFloor: false },
        mergedSuffix: "",
      }).map((part) => part.text),
    ).toEqual(["No threads yet", "2 merged"]);
  });
});

describe("weekLinePosition", () => {
  it("places a moment on the week, clamping the week's ends", () => {
    expect(weekLinePosition(ago(0), NOW_MS)).toBe(1);
    expect(weekLinePosition(ago(3.5 * DAY_MS), NOW_MS)).toBeCloseTo(0.5);
    expect(weekLinePosition(ago(30 * DAY_MS), NOW_MS)).toBe(0);
    expect(weekLinePosition(new Date(NOW_MS + HOUR_MS).toISOString(), NOW_MS)).toBe(1);
  });
});

describe("layoutThreadMap", () => {
  const lanes = (groups: readonly ThreadMapLaneGroup[]) =>
    groups.map((group, index) => ({ key: `lane-${index}`, group }));

  it("never lets two branches cross, at four lanes or ten", () => {
    for (const groups of [
      ["working", "working", "needsYou", "finished"] as const,
      Array.from({ length: 10 }, () => "recent" as const),
    ]) {
      const layout = layoutThreadMap({
        width: 700,
        lanes: lanes(groups),
        loops: [{ key: "a" }, { key: "b" }, { key: "c" }],
        hasMore: false,
      });

      // Each older branch has landed on its lane before the next newer one
      // leaves the main line, and each sits on a lower lane than the last.
      for (let index = 1; index < layout.lanes.length; index += 1) {
        const newer = layout.lanes[index - 1]!;
        const older = layout.lanes[index]!;
        expect(older.runStartX).toBeLessThanOrEqual(newer.startX);
        expect(older.y).toBeGreaterThan(newer.y);
      }
      expect(layout.lanes.every((lane) => lane.startX > 0)).toBe(true);
      // Every label has room to say something before its tip.
      expect(layout.lanes.every((lane) => lane.label.maxWidth >= 160)).toBe(true);
    }
  });

  it("keeps loops in order, clear of each other, with the newest nearest now", () => {
    const layout = layoutThreadMap({
      width: 700,
      lanes: [],
      loops: [{ key: "oldest" }, { key: "middle" }, { key: "newest" }],
      hasMore: false,
    });

    expect(layout.loops.map((loop) => loop.key)).toEqual(["oldest", "middle", "newest"]);
    for (let index = 1; index < layout.loops.length; index += 1) {
      const left = layout.loops[index - 1]!;
      const right = layout.loops[index]!;
      expect(right.label.centerX - left.label.centerX).toBeGreaterThanOrEqual(132);
    }
    expect(layout.loops.at(-1)!.dot.x).toBeLessThan(layout.end.x);
  });

  it("drops the oldest loops a narrow column has no room for", () => {
    const four = [{ key: "a" }, { key: "b" }, { key: "c" }, { key: "d" }];
    const wide = layoutThreadMap({ width: 760, lanes: [], loops: four, hasMore: false });
    const narrow = layoutThreadMap({
      width: THREAD_MAP_MIN_DRAWN_WIDTH,
      lanes: [],
      loops: four,
      hasMore: false,
    });

    expect(wide.loops.map((loop) => loop.key)).toEqual(["a", "b", "c", "d"]);
    expect(narrow.loops.length).toBeLessThan(4);
    expect(narrow.loops.at(-1)!.key).toBe("d");
    expect(narrow.loops.every((loop) => loop.label.centerX - 66 >= 0)).toBe(true);
  });

  it("stops a quiet thread's branch short of a running one, and holds room for the fold", () => {
    const layout = layoutThreadMap({
      width: 700,
      lanes: lanes(["working", "finished"]),
      loops: [],
      hasMore: false,
    });
    const withFold = layoutThreadMap({
      width: 700,
      lanes: lanes(["working", "finished"]),
      loops: [],
      hasMore: true,
    });
    const bare = layoutThreadMap({ width: 700, lanes: [], loops: [], hasMore: false });

    expect(layout.lanes[1]!.tip.x).toBeLessThan(layout.lanes[0]!.tip.x);
    expect(layout.lanes[0]!.tip.x).toBeLessThan(layout.end.x);
    expect(withFold.more).not.toBeNull();
    expect(withFold.height).toBeGreaterThan(layout.height);
    // Nothing to draw above or below the main line: no space held for it.
    expect(bare.height).toBeLessThan(layout.height);
    expect(bare.mainY).toBeLessThan(
      layoutThreadMap({ width: 700, lanes: [], loops: [{ key: "a" }], hasMore: false }).mainY,
    );
  });
});
