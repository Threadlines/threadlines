import { describe, expect, it } from "vite-plus/test";

import { derivePlanTaskBadge } from "./planPanelState";
import type { ActivePlanState, LatestProposedPlanState } from "./session-logic";

function plan(
  statuses: ReadonlyArray<ActivePlanState["steps"][number]["status"]>,
): ActivePlanState {
  return {
    createdAt: "2026-09-06T08:00:00.000Z",
    startedAt: "2026-09-06T08:00:00.000Z",
    turnId: null,
    steps: statuses.map((status, index) => ({
      step: `Step ${index + 1}`,
      status,
      startedAt: null,
      completedAt: null,
    })),
  };
}

function proposedPlan(overrides: Partial<LatestProposedPlanState> = {}): LatestProposedPlanState {
  return {
    id: "plan-1",
    createdAt: "2026-09-06T09:00:00.000Z",
    updatedAt: "2026-09-06T09:00:00.000Z",
    turnId: null,
    planMarkdown: "# Ship the fix\n\n- step 1",
    implementedAt: null,
    implementationThreadId: null,
    dismissedAt: null,
    ...overrides,
  };
}

describe("derivePlanTaskBadge", () => {
  it("counts finished steps, not the step being worked on", () => {
    const badge = derivePlanTaskBadge({
      activePlan: plan(["completed", "inProgress", "pending"]),
      activeProposedPlan: null,
    });

    expect(badge).toMatchObject({ label: "1/3", tone: "active", pulse: true });
    expect(badge?.ariaLabel).toBe("Tasks, 1 of 3 done, working on step 2");
  });

  it("shows the queued count before anything starts and goes green when everything is done", () => {
    expect(
      derivePlanTaskBadge({ activePlan: plan(["pending", "pending"]), activeProposedPlan: null }),
    ).toMatchObject({ label: "2", tone: "ready", pulse: false });
    expect(
      derivePlanTaskBadge({
        activePlan: plan(["completed", "completed"]),
        activeProposedPlan: null,
      }),
    ).toMatchObject({ label: "2/2", tone: "complete", pulse: false });
  });

  it("prefers a settled ready proposed plan over a carried-over older task list", () => {
    const badge = derivePlanTaskBadge({
      activePlan: plan([
        "inProgress",
        "pending",
        "pending",
        "pending",
        "pending",
        "pending",
        "pending",
      ]),
      activeProposedPlan: proposedPlan(),
      live: false,
    });

    expect(badge).toEqual({
      label: "Plan",
      ariaLabel: "Plan ready",
      tone: "ready",
      pulse: true,
    });
  });

  it("keeps live task progress ahead of a proposed plan while a turn is running", () => {
    const badge = derivePlanTaskBadge({
      activePlan: plan(["completed", "inProgress", "pending"]),
      activeProposedPlan: proposedPlan(),
      live: true,
    });

    expect(badge).toMatchObject({ label: "1/3", tone: "active", pulse: true });
  });

  it("treats a stopped task list with an in-progress step as idle instead of active", () => {
    const badge = derivePlanTaskBadge({
      activePlan: plan([
        "inProgress",
        "pending",
        "pending",
        "pending",
        "pending",
        "pending",
        "pending",
      ]),
      activeProposedPlan: null,
      live: false,
    });

    expect(badge).toEqual({
      label: "0/7",
      ariaLabel: "Tasks, 0 of 7 done",
      tone: "idle",
      pulse: false,
    });
  });

  it("ignores dismissed proposed plans", () => {
    expect(
      derivePlanTaskBadge({
        activePlan: null,
        activeProposedPlan: proposedPlan({ dismissedAt: "2026-09-06T09:05:00.000Z" }),
        live: false,
      }),
    ).toBeNull();
  });
});
