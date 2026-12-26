/** What the header's activity button (ThreadActivityPopover) and the panel it opens both draw. */
import type { PlanTaskBadgeState } from "../../planPanelState";
import type {
  ActivePlanState,
  ActivePlanStep,
  ActivePlanStepStatus,
  LatestProposedPlanState,
} from "../../session-logic";
import { cn } from "~/lib/utils";
import type { CurrentWorkLine } from "./activitySteps";

export interface ThreadTaskProgressState {
  activePlan: ActivePlanState | null;
  activeProposedPlan: LatestProposedPlanState | null;
  badge: PlanTaskBadgeState | null;
  label: string;
  /** True while the turn that wrote the plan is still running: its clocks
   *  tick and its current step carries the live node. */
  live: boolean;
  /** What the agent is on right now, shown under the current step while the
   *  plan is live. */
  currentWork: CurrentWorkLine | null;
}

export type ActivityTone = PlanTaskBadgeState["tone"];
export type PlanStepLike = Pick<ActivePlanStep, "step" | "status">;

/** Plans up to this long draw one block per step on the top-bar button;
 *  longer ones draw a single bar. */
const TRIGGER_BLOCK_LIMIT = 10;
/** The same limit for the bar across the top of the panel. */
const PANEL_BLOCK_LIMIT = 16;

export function toneTextClassName(tone: ActivityTone): string {
  if (tone === "active") return "text-primary-readable";
  if (tone === "complete") return "text-success-foreground";
  if (tone === "ready") return "text-amber-600 dark:text-amber-400";
  return "text-muted-foreground";
}

export function formatCount(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function keyedPlanSteps<Step extends PlanStepLike>(steps: ReadonlyArray<Step>) {
  const seenKeys = new Map<string, number>();
  return steps.map((step) => {
    const count = seenKeys.get(step.step) ?? 0;
    seenKeys.set(step.step, count + 1);
    return { key: count === 0 ? step.step : `${step.step}:${count}`, step };
  });
}

function progressBlockClassName(
  status: ActivePlanStepStatus,
  allDone: boolean,
  live: boolean,
): string {
  if (allDone) return "bg-success";
  if (status === "completed") return "bg-foreground/55";
  if (status === "inProgress") return live ? "bg-primary-graph" : "bg-foreground/35";
  return "bg-foreground/15";
}

/**
 * The plan's progress at a glance: one block per step, filled in as steps
 * finish, the step in hand in the accent colour while live, all green once
 * everything is done. A plan too long for blocks draws one bar split the same
 * way.
 */
export function PlanProgressBlocks({
  steps,
  variant,
  live,
}: {
  steps: ReadonlyArray<PlanStepLike>;
  variant: "trigger" | "panel";
  live: boolean;
}) {
  const allDone = steps.every((step) => step.status === "completed");
  const blockLimit = variant === "trigger" ? TRIGGER_BLOCK_LIMIT : PANEL_BLOCK_LIMIT;
  if (steps.length <= blockLimit) {
    return (
      <span
        aria-hidden="true"
        data-plan-progress={variant}
        className={cn("flex", variant === "trigger" ? "items-center gap-[1.5px]" : "gap-0.5")}
      >
        {keyedPlanSteps(steps).map(({ key, step }) => (
          <span
            key={key}
            className={cn(
              variant === "trigger" ? "h-1 w-[5px] rounded-[1px]" : "h-[3px] flex-1 rounded-full",
              progressBlockClassName(step.status, allDone, live),
            )}
          />
        ))}
      </span>
    );
  }

  const doneCount = steps.filter((step) => step.status === "completed").length;
  const currentCount = steps.filter((step) => step.status === "inProgress").length;
  return (
    <span
      aria-hidden="true"
      data-plan-progress={variant}
      className={cn(
        "flex overflow-hidden rounded-full bg-foreground/15",
        variant === "trigger" ? "h-1 w-[34px]" : "h-[3px] w-full",
      )}
    >
      <span
        className={allDone ? "bg-success" : "bg-foreground/55"}
        style={{ flex: `${doneCount} 1 0` }}
      />
      <span
        className={live ? "bg-primary-graph" : "bg-foreground/35"}
        style={{ flex: `${currentCount} 1 0` }}
      />
      <span style={{ flex: `${steps.length - doneCount - currentCount} 1 0` }} />
    </span>
  );
}
