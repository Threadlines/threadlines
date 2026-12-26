import { describe, expect, it } from "vite-plus/test";

import { MAX_RETAINED_PLAN_UPDATES, retainThreadActivities } from "./threadActivityRetention.ts";

describe("retainThreadActivities", () => {
  it("keeps a current thread action review and its answer together outside the window", () => {
    const request = { kind: "thread.action-requested", turnId: "current" };
    const receipt = { kind: "thread.action-answered", turnId: "current" };
    const recent = { kind: "tool.completed", turnId: "current" };
    const history = [{ ...request, turnId: "old" }, { ...receipt, turnId: "old" }, request, recent];
    expect(retainThreadActivities(history, 1)).toEqual([request, recent]);
    expect(retainThreadActivities([...history, receipt, recent], 1)).toEqual([
      request,
      receipt,
      recent,
    ]);
  });

  it("keeps an answered question with its answer, never the question alone", () => {
    const question = (id: string) => ({
      id,
      kind: "user-input.requested",
      payload: { requestId: id },
    });
    const answer = (id: string) => ({
      id: `${id}-answer`,
      kind: "user-input.resolved",
      payload: { requestId: id, answers: { color: "Blue" } },
    });
    const old = Array.from({ length: 20 }, (_, index) => [
      question(`q${index}`),
      answer(`q${index}`),
    ]).flat();
    const kept = retainThreadActivities(
      [...old, { id: "recent", kind: "tool.started", payload: {} }],
      1,
    );

    expect(kept.map((activity) => activity.id)).toEqual([
      ...old.slice(-32).map((activity) => activity.id),
      "recent",
    ]);
  });

  it("keeps only the latest prompt suggestion from before the recent window", () => {
    const activities = [
      { id: "suggestion-old", kind: "prompt-suggestion.updated", turnId: "turn-1" },
      { id: "suggestion", kind: "prompt-suggestion.updated", turnId: "turn-2" },
      { id: "side-1", kind: "tool.started", turnId: "side" },
      { id: "side-2", kind: "tool.completed", turnId: "side" },
    ];

    // A side agent or background work adds rows while the composer still offers it.
    expect(retainThreadActivities(activities, 2).map((activity) => activity.id)).toEqual([
      "suggestion",
      "side-1",
      "side-2",
    ]);
  });

  it("keeps only the latest plan update from before the recent window", () => {
    const activities = [
      { id: "plan-1", kind: "turn.plan.updated", payload: { plan: [] } },
      { id: "plan-2", kind: "turn.plan.updated", payload: { plan: [] } },
      { id: "open", kind: "approval.requested", payload: { requestId: "r1" } },
      { id: "old-note", kind: "runtime.note" },
      { id: "recent-1", kind: "tool.started" },
      { id: "recent-2", kind: "tool.completed" },
    ];

    expect(retainThreadActivities(activities, 2).map((activity) => activity.id)).toEqual([
      "plan-2",
      "open",
      "recent-1",
      "recent-2",
    ]);
  });

  it("keeps every plan update from the turn that last updated the plan", () => {
    const activities = [
      { id: "plan-old-turn", kind: "turn.plan.updated", turnId: "turn-1", payload: {} },
      { id: "plan-start", kind: "turn.plan.updated", turnId: "turn-2", payload: {} },
      { id: "note", kind: "runtime.note", turnId: "turn-2" },
      { id: "plan-step-2", kind: "turn.plan.updated", turnId: "turn-2", payload: {} },
      { id: "recent-1", kind: "tool.started", turnId: "turn-2" },
      { id: "recent-2", kind: "tool.completed", turnId: "turn-2" },
    ];

    // The task list times its steps from these, so they outlive the window.
    expect(retainThreadActivities(activities, 2).map((activity) => activity.id)).toEqual([
      "plan-start",
      "plan-step-2",
      "recent-1",
      "recent-2",
    ]);
  });

  it("keeps no more than the newest plan updates of an endlessly replanning turn", () => {
    const planUpdates = Array.from({ length: MAX_RETAINED_PLAN_UPDATES + 20 }, (_, index) => ({
      id: `plan-${index}`,
      kind: "turn.plan.updated",
      turnId: "turn-1",
      payload: {},
    }));
    const activities = [
      ...planUpdates,
      { id: "recent-1", kind: "tool.started", turnId: "turn-1" },
      { id: "recent-2", kind: "tool.completed", turnId: "turn-1" },
    ];

    const retainedPlans = retainThreadActivities(activities, 2).filter(
      (activity) => activity.kind === "turn.plan.updated",
    );
    expect(retainedPlans).toHaveLength(MAX_RETAINED_PLAN_UPDATES);
    expect(retainedPlans.at(-1)?.id).toBe(`plan-${MAX_RETAINED_PLAN_UPDATES + 19}`);
  });

  it("returns the log untouched while it fits the window", () => {
    const activities = [{ id: "a", kind: "runtime.note" }];
    expect(retainThreadActivities(activities, 5)).toEqual(activities);
  });
});
