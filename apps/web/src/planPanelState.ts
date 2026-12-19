import { useMemo } from "react";
import type { ThreadId } from "@threadlines/contracts";

import { useStore } from "./store";
import type { Thread } from "./types";
import {
  hasActionableProposedPlan,
  type ActivePlanState,
  type LatestProposedPlanState,
} from "./session-logic";

const EMPTY_PROPOSED_PLANS: Thread["proposedPlans"] = [];

export type ThreadPlanCatalogEntry = Pick<Thread, "id" | "proposedPlans">;

export interface PlanTaskBadgeState {
  label: string;
  ariaLabel: string;
  tone: "active" | "complete" | "ready" | "idle";
  pulse: boolean;
}

export function useThreadPlanCatalog(threadIds: readonly ThreadId[]): ThreadPlanCatalogEntry[] {
  return useStore(
    useMemo(() => {
      let previousThreadIds: readonly ThreadId[] = [];
      let previousResult: ThreadPlanCatalogEntry[] = [];
      let previousEntries = new Map<
        ThreadId,
        {
          shell: object | null;
          proposedPlanIds: readonly string[] | undefined;
          proposedPlansById: Record<string, Thread["proposedPlans"][number]> | undefined;
          entry: ThreadPlanCatalogEntry;
        }
      >();

      return (state) => {
        const sameThreadIds =
          previousThreadIds.length === threadIds.length &&
          previousThreadIds.every((id, index) => id === threadIds[index]);
        const nextEntries = new Map<
          ThreadId,
          {
            shell: object | null;
            proposedPlanIds: readonly string[] | undefined;
            proposedPlansById: Record<string, Thread["proposedPlans"][number]> | undefined;
            entry: ThreadPlanCatalogEntry;
          }
        >();
        const nextResult: ThreadPlanCatalogEntry[] = [];
        let changed = !sameThreadIds;

        for (const threadId of threadIds) {
          let shell: object | undefined;
          let proposedPlanIds: readonly string[] | undefined;
          let proposedPlansById: Record<string, Thread["proposedPlans"][number]> | undefined;

          for (const environmentState of Object.values(state.environmentStateById)) {
            const matchedShell = environmentState.threadShellById[threadId];
            if (!matchedShell) {
              continue;
            }
            shell = matchedShell;
            proposedPlanIds = environmentState.proposedPlanIdsByThreadId[threadId];
            proposedPlansById = environmentState.proposedPlanByThreadId[threadId] as
              | Record<string, Thread["proposedPlans"][number]>
              | undefined;
            break;
          }

          if (!shell) {
            const previous = previousEntries.get(threadId);
            if (
              previous &&
              previous.shell === null &&
              previous.proposedPlanIds === undefined &&
              previous.proposedPlansById === undefined
            ) {
              nextEntries.set(threadId, previous);
              continue;
            }
            changed = true;
            nextEntries.set(threadId, {
              shell: null,
              proposedPlanIds: undefined,
              proposedPlansById: undefined,
              entry: { id: threadId, proposedPlans: EMPTY_PROPOSED_PLANS },
            });
            continue;
          }

          const previous = previousEntries.get(threadId);
          if (
            previous &&
            previous.shell === shell &&
            previous.proposedPlanIds === proposedPlanIds &&
            previous.proposedPlansById === proposedPlansById
          ) {
            nextEntries.set(threadId, previous);
            nextResult.push(previous.entry);
            continue;
          }

          changed = true;
          const proposedPlans =
            proposedPlanIds && proposedPlanIds.length > 0 && proposedPlansById
              ? proposedPlanIds.flatMap((planId) => {
                  const proposedPlan = proposedPlansById?.[planId];
                  return proposedPlan ? [proposedPlan] : [];
                })
              : EMPTY_PROPOSED_PLANS;
          const entry = { id: threadId, proposedPlans };
          nextEntries.set(threadId, {
            shell,
            proposedPlanIds,
            proposedPlansById,
            entry,
          });
          nextResult.push(entry);
        }

        if (!changed && previousResult.length === nextResult.length) {
          return previousResult;
        }

        previousThreadIds = threadIds;
        previousEntries = nextEntries;
        previousResult = nextResult;
        return nextResult;
      };
    }, [threadIds]),
  );
}

export function derivePlanTaskBadge(input: {
  activePlan: ActivePlanState | null;
  activeProposedPlan: LatestProposedPlanState | null;
  /** True while the turn that wrote `activePlan` is still running. */
  live?: boolean;
}): PlanTaskBadgeState | null {
  const { activePlan, activeProposedPlan } = input;
  const live = input.live ?? true;
  const hasLivePlan = live && activePlan !== null && activePlan.steps.length > 0;
  const readyProposedPlan = hasActionableProposedPlan(activeProposedPlan)
    ? activeProposedPlan
    : null;

  if (!hasLivePlan && readyProposedPlan !== null) {
    return {
      label: "Plan",
      ariaLabel: "Plan ready",
      tone: "ready",
      pulse: true,
    };
  }

  if (activePlan && activePlan.steps.length > 0) {
    const total = activePlan.steps.length;
    const activeStepIndex = activePlan.steps.findIndex((step) => step.status === "inProgress");
    const liveActiveStepIndex = live ? activeStepIndex : -1;
    const completedCount = activePlan.steps.filter((step) => step.status === "completed").length;
    // The count is finished work over total, so it matches the filled-in dots
    // in the popover; the pulse says a step is running. Before anything
    // starts, "0/N" reads like stalled progress, so show the queued count.
    const started = activeStepIndex >= 0 || completedCount > 0;
    const label = started ? `${completedCount}/${total}` : `${total}`;
    const tone =
      completedCount === total
        ? "complete"
        : liveActiveStepIndex >= 0
          ? "active"
          : completedCount > 0 || !live
            ? "idle"
            : "ready";

    return {
      label,
      ariaLabel:
        liveActiveStepIndex >= 0
          ? `Tasks, ${completedCount} of ${total} done, working on step ${liveActiveStepIndex + 1}`
          : completedCount === total
            ? `Tasks complete, ${completedCount} of ${total}`
            : started
              ? `Tasks, ${completedCount} of ${total} done`
              : `Tasks, ${total} steps queued`,
      tone,
      pulse: liveActiveStepIndex >= 0,
    };
  }

  return null;
}
