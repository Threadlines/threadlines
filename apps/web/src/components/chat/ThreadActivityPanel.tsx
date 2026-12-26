import type { OrchestrationWorkflowRun, ScopedThreadRef } from "@threadlines/contracts";
import {
  BotIcon,
  CheckIcon,
  ChevronDownIcon,
  CpuIcon,
  ExternalLinkIcon,
  FileTextIcon,
  GlobeIcon,
  SquareIcon,
  TerminalIcon,
  TerminalSquareIcon,
  WorkflowIcon,
} from "lucide-react";
import { useMemo, useState, type ReactElement } from "react";

import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import { proposedPlanTitle } from "../../proposedPlan";
import type {
  ActivePlanState,
  ActivePlanStep,
  ActivePlanStepStatus,
  LatestProposedPlanState,
} from "../../session-logic";
import { formatSpanDurationLabel, formatWorkingDurationLabel } from "../../timestampFormat";
import { cn } from "~/lib/utils";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import { Button } from "../ui/button";
import { LiveNode } from "../ui/threadline";
import { TooltipWrapper } from "../ui/tooltip";
import { activityStepIcon } from "./activityStepIcon";
import type { CurrentWorkLine } from "./activitySteps";
import { presentTense } from "./activityWording";
import { useBackgroundRunOutputLine } from "./backgroundRunOutput";
import {
  backgroundRunAge,
  backgroundRunDetailLine,
  backgroundRunKind,
  backgroundRunLink,
  backgroundRunTooltip,
  type BackgroundRunKind,
  type ThreadBackgroundRunItem,
} from "./threadActivity";
import {
  formatCount,
  keyedPlanSteps,
  PlanProgressBlocks,
  type ThreadTaskProgressState,
  toneTextClassName,
} from "./threadActivityProgress";
import { workflowLiveLineText, workflowRunTitle } from "./workflowRunView";

/** Plans at least this long fold their finished opening steps into one line. */
const FOLD_DONE_FROM_STEPS = 7;

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

/** Spoken status for each step; the glyph carries it visually. */
function taskStatusLabel(status: ActivePlanStepStatus, live: boolean): string {
  if (status === "completed") return "Done";
  if (status === "inProgress") return live ? "Now" : "In progress";
  return "Next";
}

function spanMs(from: string | null, to: string | null): number | null {
  if (!from || !to) return null;
  const span = Date.parse(to) - Date.parse(from);
  return Number.isFinite(span) && span >= 1_000 ? span : null;
}

function latestCompletion(steps: ReadonlyArray<ActivePlanStep>): string | null {
  let latest: string | null = null;
  for (const step of steps) {
    if (step.completedAt && (!latest || Date.parse(step.completedAt) > Date.parse(latest))) {
      latest = step.completedAt;
    }
  }
  return latest;
}

/**
 * How many finished steps at the head of the plan fold into one line. Long
 * plans fold them so what's left stays in view; a finished plan folds whole
 * once it is more than a few steps.
 */
export function foldedDoneStepCount(steps: ReadonlyArray<Pick<ActivePlanStep, "status">>): number {
  const firstOpen = steps.findIndex((step) => step.status !== "completed");
  const doneHead = firstOpen < 0 ? steps.length : firstOpen;
  if (doneHead < 2) return 0;
  const allDone = firstOpen < 0;
  return steps.length >= FOLD_DONE_FROM_STEPS || (allDone && steps.length > 3) ? doneHead : 0;
}

/** A clock for a span still running. Its own component, so the per-second
 *  tick re-renders only the label. */
function LiveDuration({ since, format }: { since: string; format: "working" | "span" }) {
  const nowMs = useRelativeTimeTick(1_000);
  return (
    <>
      {format === "working"
        ? formatWorkingDurationLabel(since, nowMs)
        : formatSpanDurationLabel(nowMs - Date.parse(since))}
    </>
  );
}

function PlanMeta({ plan, live }: { plan: ActivePlanState; live: boolean }) {
  const total = plan.steps.length;
  const doneCount = plan.steps.filter((step) => step.status === "completed").length;
  const started = doneCount > 0 || plan.steps.some((step) => step.status === "inProgress");
  const allDone = doneCount === total;
  const finishedSpan = spanMs(plan.startedAt, allDone ? latestCompletion(plan.steps) : null);
  // A plan still open whose turn ended (stopped, interrupted) has no honest
  // total: its last update says nothing about when the work stopped.
  const elapsed =
    live && !allDone ? (
      <LiveDuration since={plan.startedAt} format="span" />
    ) : finishedSpan !== null ? (
      formatSpanDurationLabel(finishedSpan)
    ) : null;
  const count = allDone
    ? `All ${total} done`
    : started
      ? `${doneCount} of ${total} done`
      : formatCount(total, "step", "steps");

  return (
    <span
      className={cn(
        "shrink-0 font-mono text-[10.5px] text-muted-foreground",
        allDone && "text-success-foreground",
      )}
      data-plan-meta="true"
    >
      {count}
      {elapsed !== null ? <> · {elapsed}</> : null}
    </span>
  );
}

function StepGlyph({ status, live }: { status: ActivePlanStepStatus; live: boolean }) {
  if (status === "completed") {
    return (
      <CheckIcon className="size-[11px] stroke-[2.5] text-muted-foreground" aria-hidden="true" />
    );
  }
  if (status === "inProgress") {
    return live ? (
      <LiveNode className="size-[7px]" />
    ) : (
      <span aria-hidden="true" className="size-[7px] rounded-full bg-foreground/45" />
    );
  }
  return (
    <span
      aria-hidden="true"
      className="size-[7px] rounded-full border border-muted-foreground/40"
    />
  );
}

/** One step of the plan: a glyph for where it stands, its words, and how long
 *  it took (or, for the one in hand, how long it has been going). */
function PlanStepRow({
  step,
  live,
  currentWork,
}: {
  step: ActivePlanStep;
  live: boolean;
  currentWork: CurrentWorkLine | null;
}) {
  const isNow = step.status === "inProgress";
  const isLiveNow = isNow && live;
  const doneSpan = step.status === "completed" ? spanMs(step.startedAt, step.completedAt) : null;
  return (
    <div
      className={cn(
        "grid grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-x-2 rounded-md p-1",
        isLiveNow && "bg-accent/50",
      )}
      data-plan-step-status={step.status}
    >
      <span className="flex h-4 items-center justify-center">
        <StepGlyph status={step.status} live={live} />
      </span>
      <span
        className={cn(
          "min-w-0 text-[12px] leading-4 break-words",
          step.status === "completed" && "text-muted-foreground/80",
          isLiveNow && "font-medium text-foreground",
          (step.status === "pending" || (isNow && !live)) && "text-foreground/80",
        )}
      >
        <span className="sr-only">{taskStatusLabel(step.status, live)}: </span>
        {/* Only a live turn's step in hand reads as happening now. */}
        {isLiveNow ? presentTense(step.step) : step.step}
        {isLiveNow && currentWork ? (
          <span
            className={cn(
              "mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px] font-normal text-muted-foreground",
              !currentWork.running && "text-muted-foreground/70",
            )}
            data-plan-current-work="true"
          >
            {activityStepIcon(currentWork, "size-2.5 shrink-0")}
            <span className="truncate">{currentWork.label}</span>
          </span>
        ) : null}
      </span>
      <span
        className={cn(
          "font-mono text-[10.5px] leading-4 text-muted-foreground/55",
          isLiveNow && "text-primary-readable",
        )}
      >
        {isLiveNow && step.startedAt ? (
          <LiveDuration since={step.startedAt} format="working" />
        ) : doneSpan !== null ? (
          formatSpanDurationLabel(doneSpan)
        ) : null}
      </span>
    </div>
  );
}

function PlanSteps({
  plan,
  live,
  currentWork,
}: {
  plan: ActivePlanState;
  live: boolean;
  currentWork: CurrentWorkLine | null;
}) {
  const [foldOpen, setFoldOpen] = useState(false);
  const rows = useMemo(() => keyedPlanSteps(plan.steps), [plan.steps]);
  const foldCount = foldedDoneStepCount(plan.steps);
  const allDone = plan.steps.every((step) => step.status === "completed");
  // A finished plan's header already carries its total.
  const foldSpan =
    foldCount > 0 && !allDone
      ? spanMs(plan.startedAt, latestCompletion(plan.steps.slice(0, foldCount)))
      : null;
  const renderRow = ({ key, step }: (typeof rows)[number]) => (
    <PlanStepRow key={key} step={step} live={live} currentWork={currentWork} />
  );

  return (
    <div className="min-w-0">
      {foldCount > 0 ? (
        <button
          type="button"
          className="grid w-full cursor-pointer grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-x-2 rounded-md p-1 text-left text-muted-foreground transition-colors hover:text-foreground focus-ring"
          aria-expanded={foldOpen}
          onClick={() => setFoldOpen((value) => !value)}
          data-plan-fold="true"
        >
          <span className="flex h-4 items-center justify-center">
            <CheckIcon
              className={cn(
                "size-[11px] stroke-[2.5]",
                allDone ? "text-success-foreground" : "text-muted-foreground",
              )}
              aria-hidden="true"
            />
          </span>
          <span className="flex min-w-0 items-center gap-1 text-[12px] leading-4">
            {formatCount(foldCount, "step done", "steps done")}
            <ChevronDownIcon
              className={cn("size-3 opacity-70 transition-transform", foldOpen && "rotate-180")}
              aria-hidden="true"
            />
          </span>
          <span className="font-mono text-[10.5px] leading-4 text-muted-foreground/55">
            {foldSpan !== null ? formatSpanDurationLabel(foldSpan) : null}
          </span>
        </button>
      ) : null}
      {(foldOpen ? rows : rows.slice(foldCount)).map(renderRow)}
    </div>
  );
}

function ProposedPlanSummary({
  plan,
  onView,
  onImplement,
  onDismiss,
}: {
  plan: LatestProposedPlanState;
  onView?: (() => void) | undefined;
  onImplement?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
}) {
  const title = proposedPlanTitle(plan.planMarkdown) ?? "Plan ready";
  return (
    <div className="min-w-0">
      <button
        type="button"
        className={cn(
          "grid w-full grid-cols-[16px_minmax(0,1fr)] items-start gap-x-2 rounded-md p-1 text-left",
          onView && "cursor-pointer transition-colors hover:bg-accent/50 focus-ring",
        )}
        disabled={!onView}
        aria-label="View plan in conversation"
        onClick={onView}
      >
        <span className="flex h-4 items-center justify-center">
          <FileTextIcon className={cn("size-3", toneTextClassName("ready"))} aria-hidden="true" />
        </span>
        <span className="min-w-0">
          <span className="block truncate text-[12px] leading-4 text-foreground/90" title={title}>
            {title}
          </span>
          <span className="mt-0.5 block text-[11px] text-muted-foreground/70">
            Ready to implement
          </span>
        </span>
      </button>
      {onImplement || onDismiss ? (
        <div className="mt-1.5 flex justify-end gap-1.5 px-1">
          {onDismiss ? (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="h-6 px-2 text-[11px] text-muted-foreground/80 hover:text-destructive"
              onClick={onDismiss}
            >
              Dismiss
            </Button>
          ) : null}
          {onImplement ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              onClick={onImplement}
            >
              Implement
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SectionHeader({ title, meta }: { title: string; meta: ReactElement | null }) {
  return (
    <div className="mb-1.5 flex min-w-0 items-baseline justify-between gap-3 px-1">
      <span className="truncate text-xs font-semibold text-foreground">{title}</span>
      {meta}
    </div>
  );
}

function TaskSection({
  taskProgress,
  onViewProposedPlan,
  onImplementProposedPlan,
  onDismissProposedPlan,
}: {
  taskProgress: ThreadTaskProgressState;
  onViewProposedPlan?: (() => void) | undefined;
  onImplementProposedPlan?: (() => void) | undefined;
  onDismissProposedPlan?: (() => void) | undefined;
}) {
  const { activePlan, activeProposedPlan, live, currentWork } = taskProgress;

  if (!live && activeProposedPlan) {
    return (
      <section className="min-w-0" aria-label="Plan ready">
        <SectionHeader
          title="Plan ready"
          meta={
            <span className={cn("shrink-0 font-mono text-[10.5px]", toneTextClassName("ready"))}>
              <RelativeTimeLabel at={activeProposedPlan.createdAt} />
            </span>
          }
        />
        <ProposedPlanSummary
          plan={activeProposedPlan}
          onView={onViewProposedPlan}
          onImplement={onImplementProposedPlan}
          onDismiss={onDismissProposedPlan}
        />
      </section>
    );
  }

  if (activePlan && activePlan.steps.length > 0) {
    return (
      <section className="min-w-0" aria-label={taskProgress.label}>
        <SectionHeader
          title={taskProgress.label}
          meta={<PlanMeta plan={activePlan} live={live} />}
        />
        <div className="mb-1.5 px-1">
          <PlanProgressBlocks steps={activePlan.steps} variant="panel" live={live} />
        </div>
        <PlanSteps plan={activePlan} live={live} currentWork={currentWork} />
      </section>
    );
  }

  if (activeProposedPlan) {
    return (
      <section className="min-w-0" aria-label="Plan ready">
        <SectionHeader
          title="Plan ready"
          meta={
            <span className={cn("shrink-0 font-mono text-[10.5px]", toneTextClassName("ready"))}>
              <RelativeTimeLabel at={activeProposedPlan.createdAt} />
            </span>
          }
        />
        <ProposedPlanSummary
          plan={activeProposedPlan}
          onView={onViewProposedPlan}
          onImplement={onImplementProposedPlan}
          onDismiss={onDismissProposedPlan}
        />
      </section>
    );
  }

  return null;
}

// ---------------------------------------------------------------------------
// Background runs
// ---------------------------------------------------------------------------

const RUN_KIND_ICONS: Readonly<Record<BackgroundRunKind, (className: string) => ReactElement>> = {
  preview: (className) => <GlobeIcon className={className} aria-hidden="true" />,
  terminal: (className) => <TerminalIcon className={className} aria-hidden="true" />,
  command: (className) => <TerminalIcon className={className} aria-hidden="true" />,
  task: (className) => <BotIcon className={className} aria-hidden="true" />,
  process: (className) => <CpuIcon className={className} aria-hidden="true" />,
};

/** The open-terminal action shows while its run is hovered or focused, and
 *  always on touch screens, where there is no hover. Stop always shows: it is
 *  the action a reader comes to the list for, and should never need finding. */
const RUN_ACTION_REVEAL_CLASS_NAME =
  "opacity-0 transition-opacity group-hover/run:opacity-100 group-focus-within/run:opacity-100 pointer-coarse:opacity-100";

function BackgroundRunRow({
  run,
  threadRef,
  onToggleTerminal,
  onStop,
}: {
  run: ThreadBackgroundRunItem;
  threadRef: ScopedThreadRef | null;
  onToggleTerminal: (terminalId: string) => void;
  onStop: (run: ThreadBackgroundRunItem) => void;
}) {
  const outputLine = useBackgroundRunOutputLine(run, threadRef);
  const kind = backgroundRunKind(run);
  const link = backgroundRunLink(run);
  const detailLine = backgroundRunDetailLine({ ...run, outputLine });
  const age = backgroundRunAge(run);
  const terminalId = run.terminalId;
  const terminalActionLabel = `${run.terminalVisible ? "Close" : "Open"} ${run.label}`;

  return (
    <div
      className="group/run grid grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-x-2 px-1 py-1.5 transition-colors hover:bg-accent/40"
      data-background-run-kind={kind}
    >
      <span className="flex h-4 items-center justify-center text-muted-foreground">
        {RUN_KIND_ICONS[kind]("size-3")}
      </span>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2 leading-4">
          <TooltipWrapper tooltip={backgroundRunTooltip(run)}>
            <span
              className={cn(
                "min-w-0 truncate text-[12px]",
                run.described === false ? "text-foreground/80" : "font-medium text-foreground",
              )}
            >
              {run.label}
            </span>
          </TooltipWrapper>
          {link ? (
            <a
              href={link.href}
              target="_blank"
              rel="noreferrer"
              className="inline-flex shrink-0 items-center gap-0.5 font-mono text-[10.5px] text-primary-readable hover:underline focus-ring"
              title={link.href}
            >
              {link.label}
              <ExternalLinkIcon className="size-2.5" aria-hidden="true" />
            </a>
          ) : null}
        </div>
        {detailLine ? (
          <div
            className={cn(
              "mt-0.5 truncate text-[10.5px] leading-[15px] text-muted-foreground/75",
              detailLine.kind === "prose" ? "text-[11px]" : "font-mono",
            )}
            title={detailLine.text}
            data-background-run-detail={detailLine.kind}
          >
            {detailLine.text}
          </div>
        ) : null}
      </div>
      <div className="-my-0.5 flex h-5 items-center gap-0.5">
        {age ? (
          <span className="mr-0.5 font-mono text-[10.5px] text-muted-foreground/55">
            {age.live ? <LiveDuration since={age.since} format="span" /> : age.label}
          </span>
        ) : null}
        {terminalId ? (
          <TooltipWrapper tooltip={terminalActionLabel}>
            <button
              type="button"
              className={cn(
                "inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-ring",
                run.terminalVisible ? "bg-muted text-foreground" : RUN_ACTION_REVEAL_CLASS_NAME,
              )}
              aria-label={terminalActionLabel}
              aria-pressed={run.terminalVisible}
              onClick={() => onToggleTerminal(terminalId)}
            >
              <TerminalSquareIcon className="size-3" aria-hidden="true" />
            </button>
          </TooltipWrapper>
        ) : null}
        {run.canStop ? (
          <TooltipWrapper tooltip={`Stop ${run.label}`}>
            <button
              type="button"
              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-destructive transition-colors hover:bg-destructive/10 focus-ring"
              aria-label={`Stop ${run.label}`}
              onClick={() => onStop(run)}
            >
              <SquareIcon className="size-2 fill-current" aria-hidden="true" />
            </button>
          </TooltipWrapper>
        ) : null}
      </div>
    </div>
  );
}

function WorkflowRunRow({
  run,
  onOpen,
  onStop,
}: {
  run: OrchestrationWorkflowRun;
  onOpen: ((taskId: string) => void) | undefined;
  onStop: ((taskId: string) => void) | undefined;
}) {
  const title = workflowRunTitle(run);
  const progress = workflowLiveLineText(run);
  return (
    <div
      className="group/run grid grid-cols-[16px_minmax(0,1fr)_auto] items-start gap-x-2 px-1 py-1.5 transition-colors hover:bg-accent/40"
      data-workflow-run-row={run.taskId}
    >
      <span className="flex h-4 items-center justify-center text-muted-foreground">
        <WorkflowIcon className="size-3" aria-hidden="true" />
      </span>
      <button
        type="button"
        className="min-w-0 cursor-pointer text-left outline-none focus-ring"
        onClick={() => onOpen?.(run.taskId)}
        aria-label={`Open ${title}`}
      >
        <div className="truncate text-[12px] leading-4 font-medium text-foreground">{title}</div>
        <div className="mt-0.5 truncate font-mono text-[10.5px] leading-[15px] text-muted-foreground">
          {progress}
        </div>
      </button>
      <div className="-my-0.5 flex h-5 items-center gap-0.5">
        <span className="mr-0.5 font-mono text-[10.5px] text-muted-foreground/55">
          <LiveDuration since={run.startedAt} format="span" />
        </span>
        {onStop ? (
          <TooltipWrapper tooltip={`Stop ${title}`}>
            <button
              type="button"
              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-destructive transition-colors hover:bg-destructive/10 focus-ring"
              aria-label={`Stop ${title}`}
              onClick={() => onStop(run.taskId)}
            >
              <SquareIcon className="size-2 fill-current" aria-hidden="true" />
            </button>
          </TooltipWrapper>
        ) : null}
      </div>
    </div>
  );
}

function WorkflowRunsSection({
  runs,
  onOpen,
  onStop,
}: {
  runs: ReadonlyArray<OrchestrationWorkflowRun>;
  onOpen: ((taskId: string) => void) | undefined;
  onStop: ((taskId: string) => void) | undefined;
}) {
  if (runs.length === 0) {
    return null;
  }
  return (
    <section className="min-w-0" aria-label="Workflows">
      <SectionHeader
        title="Workflows"
        meta={
          <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
            {runs.length}
          </span>
        }
      />
      <div className="divide-y divide-border/60">
        {runs.map((run) => (
          <WorkflowRunRow key={run.taskId} run={run} onOpen={onOpen} onStop={onStop} />
        ))}
      </div>
    </section>
  );
}

function BackgroundRunsSection({
  backgroundRuns,
  threadRef,
  onToggleBackgroundRunTerminal,
  onStopBackgroundRun,
}: {
  backgroundRuns: ReadonlyArray<ThreadBackgroundRunItem>;
  threadRef: ScopedThreadRef | null;
  onToggleBackgroundRunTerminal: (terminalId: string) => void;
  onStopBackgroundRun: (run: ThreadBackgroundRunItem) => void;
}) {
  if (backgroundRuns.length === 0) {
    return null;
  }

  return (
    <section className="min-w-0" aria-label="Running in the background">
      <SectionHeader
        title="Running in the background"
        meta={
          <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
            {backgroundRuns.length}
          </span>
        }
      />
      <div className="divide-y divide-border/60">
        {backgroundRuns.map((run) => (
          <BackgroundRunRow
            key={run.id}
            run={run}
            threadRef={threadRef}
            onToggleTerminal={onToggleBackgroundRunTerminal}
            onStop={onStopBackgroundRun}
          />
        ))}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

/** What the header's activity button opens. A chunk of its own (chatLazyParts). */
export function ThreadActivityPanel({
  taskProgress,
  showsTasks,
  backgroundRuns,
  workflowRuns,
  threadRef,
  onOpenWorkflowRun,
  onStopWorkflowRun,
  onToggleBackgroundRunTerminal,
  onStopBackgroundRun,
  onViewProposedPlan,
  onImplementProposedPlan,
  onDismissProposedPlan,
}: {
  taskProgress: ThreadTaskProgressState | null;
  showsTasks: boolean;
  backgroundRuns: ReadonlyArray<ThreadBackgroundRunItem>;
  workflowRuns: ReadonlyArray<OrchestrationWorkflowRun>;
  threadRef: ScopedThreadRef | null;
  onOpenWorkflowRun: ((taskId: string) => void) | undefined;
  onStopWorkflowRun: ((taskId: string) => void) | undefined;
  onToggleBackgroundRunTerminal: (terminalId: string) => void;
  onStopBackgroundRun: (run: ThreadBackgroundRunItem) => void;
  onViewProposedPlan: (() => void) | undefined;
  onImplementProposedPlan: (() => void) | undefined;
  onDismissProposedPlan: (() => void) | undefined;
}) {
  return (
    <div className="min-w-0">
      {taskProgress && showsTasks ? (
        <TaskSection
          taskProgress={taskProgress}
          onViewProposedPlan={onViewProposedPlan}
          onImplementProposedPlan={onImplementProposedPlan}
          onDismissProposedPlan={onDismissProposedPlan}
        />
      ) : null}
      {showsTasks && (workflowRuns.length > 0 || backgroundRuns.length > 0) ? (
        <div aria-hidden="true" className="mx-1 my-2.5 h-px bg-border/60" />
      ) : null}
      <WorkflowRunsSection
        runs={workflowRuns}
        onOpen={onOpenWorkflowRun}
        onStop={onStopWorkflowRun}
      />
      {workflowRuns.length > 0 && backgroundRuns.length > 0 ? (
        <div aria-hidden="true" className="mx-1 my-2.5 h-px bg-border/60" />
      ) : null}
      <BackgroundRunsSection
        backgroundRuns={backgroundRuns}
        threadRef={threadRef}
        onToggleBackgroundRunTerminal={onToggleBackgroundRunTerminal}
        onStopBackgroundRun={onStopBackgroundRun}
      />
    </div>
  );
}
