import type { ScopedThreadRef } from "@threadlines/contracts";
import type { OrchestrationWorkflowRun } from "@threadlines/contracts";
import { memo, useState } from "react";
import { FileTextIcon, ListTodoIcon, RadioIcon } from "lucide-react";

import { useWindowDragPress } from "../../hooks/useWindowDragPress";
import type { ActivePlanState } from "../../session-logic";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { presentTense } from "./activityWording";
import { LazyThreadActivityPanel } from "./chatLazyParts";
import type { ThreadBackgroundRunItem } from "./threadActivity";
import {
  type ActivityTone,
  formatCount,
  PlanProgressBlocks,
  type PlanStepLike,
  type ThreadTaskProgressState,
  toneTextClassName,
} from "./threadActivityProgress";

interface ThreadActivityPopoverProps {
  taskProgress: ThreadTaskProgressState | null;
  backgroundRuns: ReadonlyArray<ThreadBackgroundRunItem>;
  /** Workflow runs still going: listed with their progress and their Stop. */
  workflowRuns?: ReadonlyArray<OrchestrationWorkflowRun> | undefined;
  onOpenWorkflowRun?: ((taskId: string) => void) | undefined;
  onStopWorkflowRun?: ((taskId: string) => void) | undefined;
  /** The thread the runs belong to; where their output is read from. */
  threadRef: ScopedThreadRef | null;
  onToggleBackgroundRunTerminal: (terminalId: string) => void;
  onStopBackgroundRun: (run: ThreadBackgroundRunItem) => void;
  onViewProposedPlan?: (() => void) | undefined;
  onImplementProposedPlan?: (() => void) | undefined;
  onDismissProposedPlan?: (() => void) | undefined;
}

/** The task half of the top-bar button: the plan's progress, or a plan
 *  waiting to be built. */
interface TaskTriggerPart {
  /** Present when there are steps to draw as progress blocks. */
  steps: ReadonlyArray<PlanStepLike> | null;
  label: string;
  ariaLabel: string;
  tone: ActivityTone;
  live: boolean;
}

interface ActivityTriggerState {
  tasks: TaskTriggerPart | null;
  runCount: number;
  ariaLabel: string;
  tooltipText: string;
  summary: string;
}

/** The closest the panel comes to a screen edge: the header's own side
 *  padding on phones, so the panel lines up with what sits above it. */
const ACTIVITY_POPOVER_EDGE_GUTTER_PX = 12;
/** Slide along the button to stay on screen rather than flip to its other
 *  edge, which on a phone left a narrow panel hanging off one side. */
const ACTIVITY_POPOVER_COLLISION_AVOIDANCE = { align: "shift" } as const;
/**
 * The panel's width is CSS, not measured: on a phone it spans the screen
 * between the gutters, otherwise about a third of the window (20rem to
 * 30rem). The width then changes in the same layout the positioner reads, so
 * the open panel stays put against its button while the window resizes,
 * with no remount (which would replay its entrance and close any steps the
 * reader unfolded). The screen's side strips (an iPhone Duo's status dock,
 * sideStrips.ts) come out of the space it spans, the way they come out of its
 * collision padding, so its Stop buttons never sit under the dock.
 */
const ACTIVITY_POPOVER_WIDTH_CLASS_NAME =
  "w-[clamp(20rem,36vw,30rem)] max-w-[calc(100vw-1.5rem-var(--safe-area-left)-var(--safe-area-right))] max-sm:w-[calc(100vw-1.5rem-var(--safe-area-left)-var(--safe-area-right))]";

const EMPTY_WORKFLOW_RUNS: ReadonlyArray<OrchestrationWorkflowRun> = [];

// ---------------------------------------------------------------------------
// Trigger
// ---------------------------------------------------------------------------

function taskSummary(
  activePlan: ActivePlanState | null,
  activeProposedPlan: boolean,
  live: boolean,
): string {
  if (!live && activeProposedPlan) {
    return "Plan ready to implement";
  }
  if (!activePlan || activePlan.steps.length === 0) {
    return activeProposedPlan ? "Plan ready to implement" : "No current tasks";
  }

  const total = activePlan.steps.length;
  const completedCount = activePlan.steps.filter((step) => step.status === "completed").length;
  const activeStep = live
    ? activePlan.steps.find((step) => step.status === "inProgress")
    : undefined;

  if (activeStep) {
    return presentTense(activeStep.step);
  }

  if (completedCount === total) {
    return "All steps complete";
  }

  return `${completedCount} of ${total} complete`;
}

export function deriveThreadActivityTriggerState(input: {
  taskProgress: ThreadTaskProgressState | null;
  backgroundRuns: ReadonlyArray<ThreadBackgroundRunItem>;
  /** Running workflows count as runs on the button. */
  workflowRunCount?: number;
}): ActivityTriggerState | null {
  const { taskProgress, backgroundRuns } = input;
  const runCount = backgroundRuns.length + (input.workflowRunCount ?? 0);
  const prefersProposedPlan =
    taskProgress !== null && !taskProgress.live && taskProgress.activeProposedPlan !== null;
  const taskSummaryText = taskProgress
    ? taskSummary(
        taskProgress.activePlan,
        taskProgress.activeProposedPlan !== null,
        taskProgress.live,
      )
    : null;
  const runSummaryText =
    runCount > 0 ? formatCount(runCount, "background run", "background runs") : null;
  const summaryParts = [taskSummaryText, runSummaryText].filter((part): part is string =>
    Boolean(part),
  );

  if (summaryParts.length === 0) {
    return null;
  }

  const badge = taskProgress?.badge ?? null;
  const tasks: TaskTriggerPart | null = badge
    ? {
        steps: prefersProposedPlan ? null : (taskProgress?.activePlan?.steps ?? null),
        label: badge.label,
        ariaLabel: badge.ariaLabel,
        tone: badge.tone,
        live: taskProgress?.live ?? false,
      }
    : null;
  const summary = summaryParts.join(" / ");
  const ariaLabel =
    taskProgress !== null && runCount > 0
      ? "Thread activity"
      : (tasks?.ariaLabel ?? runSummaryText ?? "Thread activity");

  return {
    tasks,
    runCount,
    ariaLabel,
    tooltipText: `Activity: ${summary}. Click to view details.`,
    summary,
  };
}

/**
 * The counts on the button ("3/6", "2"). The text box is trimmed to the
 * digits' own height (cap height to baseline), so centering it against an
 * icon centers the glyphs rather than the font's line box, which sat bare
 * digits like "1" a hair above the icon beside them.
 */
const TRIGGER_COUNT_CLASS_NAME =
  "font-mono text-[10.5px] font-semibold leading-none tabular-nums [text-box:trim-both_cap_alphabetic]";

function TriggerContent({ state }: { state: ActivityTriggerState }) {
  const { tasks, runCount } = state;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {tasks ? (
        <span className="flex items-center gap-1" data-activity-trigger-part="tasks">
          {tasks.steps && tasks.steps.length > 0 ? (
            <PlanProgressBlocks steps={tasks.steps} variant="trigger" live={tasks.live} />
          ) : tasks.tone === "ready" ? (
            <FileTextIcon className={cn("size-3", toneTextClassName("ready"))} aria-hidden="true" />
          ) : (
            <ListTodoIcon className="size-3" aria-hidden="true" />
          )}
          <span className={cn(TRIGGER_COUNT_CLASS_NAME, toneTextClassName(tasks.tone))}>
            {tasks.label}
          </span>
        </span>
      ) : null}
      {tasks && runCount > 0 ? <span aria-hidden="true" className="h-3 w-px bg-border" /> : null}
      {runCount > 0 ? (
        <span className="flex items-center gap-1" data-activity-trigger-part="runs">
          <RadioIcon className="size-3" aria-hidden="true" />
          <span className={TRIGGER_COUNT_CLASS_NAME}>{runCount}</span>
        </span>
      ) : null}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Popover
// ---------------------------------------------------------------------------

function keyboardOpensIntoPopup(openType: string): boolean {
  return openType === "keyboard";
}

export const ThreadActivityPopover = memo(function ThreadActivityPopover({
  taskProgress,
  backgroundRuns,
  workflowRuns = EMPTY_WORKFLOW_RUNS,
  onOpenWorkflowRun,
  onStopWorkflowRun,
  threadRef,
  onToggleBackgroundRunTerminal,
  onStopBackgroundRun,
  onViewProposedPlan,
  onImplementProposedPlan,
  onDismissProposedPlan,
}: ThreadActivityPopoverProps) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const triggerState = deriveThreadActivityTriggerState({
    taskProgress,
    backgroundRuns,
    workflowRunCount: workflowRuns.length,
  });
  const dragPress = useWindowDragPress({
    enabled: triggerState !== null,
    onDragStart: () => setPopoverOpen(false),
  });

  if (!triggerState) {
    return null;
  }

  const closeThen = (action: (() => void) | undefined) =>
    action
      ? () => {
          setPopoverOpen(false);
          action();
        }
      : undefined;
  const closeThen1 = (action: ((taskId: string) => void) | undefined) =>
    action
      ? (taskId: string) => {
          setPopoverOpen(false);
          action(taskId);
        }
      : undefined;
  const showsTasks =
    taskProgress !== null &&
    ((taskProgress.activePlan?.steps.length ?? 0) > 0 || taskProgress.activeProposedPlan !== null);

  return (
    <Tooltip>
      <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  {...(dragPress ?? {})}
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="min-w-6 px-1.5 text-[11px] [-webkit-app-region:no-drag]"
                  aria-label={triggerState.ariaLabel}
                />
              }
            />
          }
        >
          <TriggerContent state={triggerState} />
        </TooltipTrigger>
        <TooltipPopup side="bottom" sideOffset={8} className="max-w-72">
          {triggerState.tooltipText}
        </TooltipPopup>
        <PopoverPopup
          align="end"
          collisionAvoidance={ACTIVITY_POPOVER_COLLISION_AVOIDANCE}
          collisionPadding={ACTIVITY_POPOVER_EDGE_GUTTER_PX}
          // The positioner sizes to the panel. Its default size is the panel's
          // as measured once on open, which a later width change outgrew, and
          // the panel then slid off its button.
          positionerClassName="h-auto w-auto transition-none"
          side="bottom"
          sideOffset={8}
          // Keyboard users land on the first control; a click leaves focus on
          // the button, so no row opens already showing its actions.
          initialFocus={keyboardOpensIntoPopup}
          className={cn(
            "max-h-[min(34rem,var(--available-height))] overflow-y-auto [&_[data-slot=popover-viewport]]:py-3 [&_[data-slot=popover-viewport]]:[--viewport-inline-padding:--spacing(2)]",
            ACTIVITY_POPOVER_WIDTH_CLASS_NAME,
          )}
        >
          <LazyThreadActivityPanel
            taskProgress={taskProgress}
            showsTasks={showsTasks}
            backgroundRuns={backgroundRuns}
            workflowRuns={workflowRuns}
            threadRef={threadRef}
            onOpenWorkflowRun={closeThen1(onOpenWorkflowRun)}
            onStopWorkflowRun={onStopWorkflowRun}
            onToggleBackgroundRunTerminal={onToggleBackgroundRunTerminal}
            onStopBackgroundRun={onStopBackgroundRun}
            onViewProposedPlan={closeThen(onViewProposedPlan)}
            onImplementProposedPlan={closeThen(onImplementProposedPlan)}
            onDismissProposedPlan={closeThen(onDismissProposedPlan)}
          />
        </PopoverPopup>
      </Popover>
    </Tooltip>
  );
});
