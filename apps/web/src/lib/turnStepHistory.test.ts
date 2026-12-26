import {
  type EnvironmentApi,
  EnvironmentId,
  EventId,
  type OrchestrationThreadActivity,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { MAX_THREAD_ACTIVITIES } from "@threadlines/shared/threadLimits";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  __resetEnvironmentApiOverridesForTests,
  __setEnvironmentApiOverrideForTests,
} from "~/environmentApi";
import { deriveWorkLogEntries, type WorkLogEntry } from "~/session-logic";
import {
  keepTurnRows,
  mergeTurnStepHistory,
  readCutTurns,
  type SeenTurns,
  turnsToFetch,
  turnStepsQueryOptions,
  turnsWithCutSteps,
} from "./turnStepHistory";

const turn = (value: string) => TurnId.make(value);
const at = (second: number) => `2026-09-27T10:00:${String(second).padStart(2, "0")}.000Z`;

function activities(count: number, turnId: string, second: number) {
  return Array.from({ length: count }, () => ({
    turnId: turn(turnId) as TurnId | null,
    createdAt: at(second),
  }));
}

function reply(turnId: string, second: number) {
  return { role: "assistant", turnId: turn(turnId), createdAt: at(second) };
}

function step(id: string, turnId: string | null): WorkLogEntry {
  return {
    id,
    createdAt: at(1),
    label: id,
    tone: "tool",
    turnId: turnId === null ? null : turn(turnId),
  };
}

describe("turnStepsQueryOptions", () => {
  afterEach(() => {
    __resetEnvironmentApiOverridesForTests();
    vi.unstubAllGlobals();
  });

  it("asks for shared values and for pictures by reference", async () => {
    vi.stubGlobal("window", {});
    const environmentId = EnvironmentId.make("env-1");
    const threadId = ThreadId.make("thread-1");
    const getTurnActivities = vi.fn(async () => ({ activities: [] }));
    __setEnvironmentApiOverrideForTests(environmentId, {
      orchestration: { getTurnActivities },
    } as unknown as EnvironmentApi);

    await new QueryClient().fetchQuery(
      turnStepsQueryOptions({ environmentId, threadId, turnId: turn("turn-1"), since: null }),
    );

    expect(getTurnActivities).toHaveBeenCalledWith({
      threadId,
      turnId: "turn-1",
      acceptsPayloadRefs: true,
      acceptsStoredPictures: true,
    });
  });
});

describe("turnsWithCutSteps", () => {
  it("cuts nothing while the live feed has room", () => {
    expect(
      turnsWithCutSteps({
        activities: activities(MAX_THREAD_ACTIVITIES - 1, "turn-2", 20),
        messages: [reply("turn-1", 10), reply("turn-2", 30)],
      }),
    ).toEqual(new Set());
  });

  it("names the turn the feed starts in and every turn that replied before it", () => {
    const cut = turnsWithCutSteps({
      // Two pinned rows from an older turn, then a full window starting in turn-2.
      activities: [
        ...activities(2, "turn-1", 5),
        ...activities(10, "turn-2", 20),
        ...activities(MAX_THREAD_ACTIVITIES - 10, "turn-3", 40),
      ],
      messages: [
        { role: "user", createdAt: at(1) },
        reply("turn-1", 10),
        { role: "user", createdAt: at(15) },
        reply("turn-2", 30),
        { role: "user", createdAt: at(35) },
        reply("turn-3", 50),
        { role: "user", createdAt: at(55) },
        reply("turn-4", 58),
      ],
    });
    expect([...cut].toSorted()).toEqual([turn("turn-1"), turn("turn-2")]);
  });

  it("finds the turn the feed cut through when the feed starts outside any turn", () => {
    const cut = turnsWithCutSteps({
      // turn-1's first reply comes after the window starts, on a side answer's row.
      activities: [
        { turnId: null, createdAt: at(20) },
        ...activities(MAX_THREAD_ACTIVITIES - 1, "turn-1", 25),
      ],
      messages: [reply("turn-1", 30)],
    });
    expect([...cut]).toEqual([turn("turn-1")]);
  });
});

describe("a running turn longer than the live feed", () => {
  const running = turn("turn-1");
  const full = MAX_THREAD_ACTIVITIES;
  const row = (
    sequence: number,
    kind: string,
    payload: Record<string, unknown> = {},
    turnId: TurnId | null = running,
  ): OrchestrationThreadActivity => ({
    id: EventId.make(`row-${sequence}`),
    kind,
    tone: "tool",
    summary: "Ran command",
    payload,
    turnId,
    eventSequence: sequence,
    createdAt: new Date(Date.parse(at(0)) + sequence * 1_000).toISOString(),
  });
  const command = (sequence: number, kind: string, id: string, fields: object = {}) =>
    row(sequence, kind, {
      itemType: "command_execution",
      toolCallId: id,
      detail: id,
      ...fields,
    });
  /** Rows that fill the feed and are no steps. */
  const filler = (from: number, to: number, turnId: TurnId | null = running) =>
    Array.from({ length: to - from + 1 }, (_, index) =>
      row(from + index, "context-window.updated", {}, turnId),
    );
  /** The chat after each of these feeds, the way ChatView reads it. */
  const open = () => {
    let seen: SeenTurns | undefined;
    return (all: OrchestrationThreadActivity[], fetched?: OrchestrationThreadActivity[]) => {
      const activities = all.slice(-full);
      const cutTurnIds = turnsWithCutSteps({ activities, messages: [] });
      seen = keepTurnRows(seen, {
        activities,
        ownActivities: activities,
        activeTurnId: running,
        cutTurnIds,
      });
      const { history, incompleteTurnIds } = readCutTurns({
        cutTurnIds,
        seen,
        fetched: new Map(
          fetched ? [[running, { turnId: running, entries: [], rows: fetched }]] : [],
        ),
        live: deriveWorkLogEntries(activities, running),
        activeTurnId: running,
      });
      return {
        steps: history.get(running),
        incomplete: incompleteTurnIds.has(running),
        asks: turnsToFetch({ turnIds: [], cutTurnIds, seen }).map(({ since }) => since),
      };
    };
  };

  it("keeps the steps the feed drops, as if it had dropped none", () => {
    const feed = open();
    const start = [
      command(1, "tool.started", "read"),
      command(2, "tool.completed", "read"),
      command(3, "tool.started", "test"),
    ];
    expect(feed(start)).toEqual({ steps: undefined, incomplete: false, asks: [] });

    // The test's result lands long after its first row left the feed, and
    // another agent's rows can fill all of it.
    const long = [
      ...start,
      ...filler(4, full + 3),
      command(full + 4, "tool.completed", "test", { status: "failed" }),
    ];
    feed(long.slice(0, full + 1));
    expect(feed(long)).toEqual({
      steps: deriveWorkLogEntries(long, running),
      incomplete: false,
      asks: [],
    });
    expect(feed(long).steps).toHaveLength(2);
    const others = [...long, ...filler(full + 5, 2 * full + 4, null)];
    feed(others.slice(0, full + 200));
    expect(feed(others).steps).toEqual(deriveWorkLogEntries(long, running));
  });

  it("asks once for the rows from before the chat opened, and again after a gap", () => {
    const feed = open();
    const start = [command(1, "tool.started", "test"), ...filler(2, full + 1)];
    expect(feed(start)).toEqual({ steps: undefined, incomplete: true, asks: [full + 1] });

    const later = [...start, command(full + 2, "tool.completed", "test")];
    expect(feed(later, start)).toEqual({
      steps: deriveWorkLogEntries(later, running),
      incomplete: false,
      asks: [full + 1],
    });
    // Offline for longer than the feed reaches back.
    const back = [...later, ...filler(full + 3, 3 * full)];
    expect(feed(back)).toEqual({ steps: undefined, incomplete: true, asks: [3 * full] });

    // Another agent's rows left nothing of the turn to see in the feed.
    const hidden = [...start.slice(0, 1), ...filler(2, full + 1, null)];
    expect(open()(hidden)).toMatchObject({ incomplete: true, asks: [full + 1] });
  });

  it("lets go of steps the thread was reverted to before", () => {
    const feed = open();
    const steps = [command(1, "tool.completed", "read"), command(2, "tool.completed", "test")];
    feed(steps);
    feed([...steps, ...filler(3, full + 2)]);
    expect(feed(steps.slice(0, 1))).toEqual({ steps: undefined, incomplete: false, asks: [] });
  });
});

describe("mergeTurnStepHistory", () => {
  it("tells a fetched turn whole and keeps every other live step", () => {
    const live = [step("cut-tail", "turn-1"), step("side", null), step("newer", "turn-2")];
    const history = new Map([
      [turn("turn-1"), [step("first", "turn-1"), step("cut-tail", "turn-1")]],
    ]);

    expect(mergeTurnStepHistory(live, history).map((entry) => entry.id)).toEqual([
      "first",
      "cut-tail",
      "side",
      "newer",
    ]);
  });
});
