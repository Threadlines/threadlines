import type { OrchestrationThreadGoal } from "@threadlines/contracts";

type GoalEnding = Pick<OrchestrationThreadGoal, "status" | "endedByLimit">;

/**
 * The goal is over because a limit in its own text was reached ("or stop after
 * 20 turns"), not because it was met. It travels as `complete` plus a mark, so
 * older apps and computers can still read it.
 */
export function goalEndedByLimit(goal: GoalEnding | null | undefined): boolean {
  return goal?.status === "complete" && goal.endedByLimit === true;
}

/** Still something to reach: working, paused, stuck, or stopped at its own limit. */
export function goalUnfinished(goal: GoalEnding | null | undefined): boolean {
  return goal != null && (goal.status !== "complete" || goalEndedByLimit(goal));
}
