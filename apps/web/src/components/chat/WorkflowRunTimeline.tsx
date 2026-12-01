/**
 * The workflow view's Timeline tab: full-width stacked bars grouped by phase
 * inside a quiet group. Each agent's label sits above its bar so the bar gets
 * the entire panel width even at 330px.
 *
 * While the run goes on it redraws every few seconds (discrete steps, not an
 * animation).
 */
import type { OrchestrationWorkflowRun, WorkflowAgent } from "@threadlines/contracts";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { cn } from "~/lib/utils";
import { AgentStatusDot, RowLeadSlot } from "./AgentStatusPrimitives";
import {
  WORKFLOW_PANEL_FAN_LIMIT,
  formatWorkflowClock,
  workflowAgentNodeState,
  workflowFoldedAgents,
  workflowPhaseGroups,
  workflowTimelineLayout,
  type WorkflowTimelineBar,
} from "./workflowRunView";

const LIVE_REDRAW_MS = 5_000;

/** "1:12–3:05", "1:12–now", or "waiting": when an agent ran, from the run's
 *  first moment. */
function barRange(bar: WorkflowTimelineBar | undefined, startMs: number): string {
  if (!bar) return "waiting";
  if (!bar.started) return "waiting";
  const from = formatWorkflowClock(Math.max(0, (bar.agent.startedAt ?? startMs) - startMs));
  if (bar.agent.state === "running") return `${from}–now`;
  if (bar.durationMs === null) return `from ${from}`;
  const to = formatWorkflowClock(
    Math.max(0, (bar.agent.startedAt ?? startMs) + (bar.durationMs ?? 0) - startMs),
  );
  return `${from}–${to}`;
}

export function WorkflowRunTimeline({
  run,
  onOpenAgent,
}: {
  readonly run: OrchestrationWorkflowRun;
  readonly onOpenAgent: (agentId: string) => void;
}) {
  const running = run.status === "running";
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => setNowMs(Date.now()), LIVE_REDRAW_MS);
    return () => clearInterval(id);
  }, [running]);
  const layout = useMemo(() => workflowTimelineLayout(run, nowMs), [run, nowMs]);
  const groups = useMemo(() => workflowPhaseGroups(run, nowMs), [run, nowMs]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());

  const barsByAgent = useMemo(() => {
    const map = new Map<number, WorkflowTimelineBar>();
    for (const group of layout.groups) for (const bar of group.bars) map.set(bar.agent.index, bar);
    return map;
  }, [layout]);

  const hasBars = layout.groups.some((group) => group.bars.length > 0);
  if (!hasBars) {
    return <p className="px-3 py-6 text-[12px] text-muted-foreground">No agent has started yet.</p>;
  }

  const interiorTicks = layout.ticks.filter((tick) => tick.at > 4 && tick.at < 96);
  const showPhaseTitles = layout.groups.filter((entry) => entry.bars.length > 0).length > 1;

  return (
    <div className="px-3 pt-3 pb-4 text-[12px]" data-workflow-timeline="true">
      <div className="surface-group px-3 py-2.5" data-workflow-timeline-list="true">
        <div
          aria-hidden="true"
          className="relative mb-2.5 h-4 border-b border-border pb-1 font-mono text-[10.5px] leading-3 text-muted-foreground tabular-nums select-none"
        >
          {layout.ticks.map((tick, index) => {
            const isFirst = index === 0;
            const isLast = index === layout.ticks.length - 1 && tick.at > 88;
            return (
              <span
                key={tick.label}
                className="absolute top-0 whitespace-nowrap"
                style={{
                  left: `${tick.at}%`,
                  transform: isFirst
                    ? undefined
                    : isLast
                      ? "translateX(-100%)"
                      : "translateX(-50%)",
                }}
              >
                {tick.label}
              </span>
            );
          })}
        </div>

        <div className="space-y-3">
          {layout.groups.map((entry, index) => {
            const group = groups[index];
            const agents = group?.agents ?? entry.bars.map((bar) => bar.agent);
            if (agents.length === 0) return null;
            const big = agents.length > WORKFLOW_PANEL_FAN_LIMIT;
            const open = expanded.has(entry.key);
            const shown = big && !open ? workflowFoldedAgents(agents) : agents;
            return (
              <section key={entry.key} aria-label={entry.title} className="space-y-2">
                {showPhaseTitles ? (
                  <h3 className="truncate text-[11px] leading-4 font-semibold text-muted-foreground select-none">
                    {entry.title}
                  </h3>
                ) : null}
                <div className="space-y-2">
                  {shown.map((agent) => (
                    <TimelineBarRow
                      key={agent.index}
                      agent={agent}
                      bar={barsByAgent.get(agent.index)}
                      range={barRange(barsByAgent.get(agent.index), layout.startMs)}
                      gridTicks={interiorTicks}
                      onOpenAgent={onOpenAgent}
                    />
                  ))}
                </div>
                {big ? (
                  <button
                    type="button"
                    className="flex items-center gap-1 rounded-sm pt-0.5 text-[12px] leading-4 text-muted-foreground transition-colors duration-150 outline-none hover:text-foreground focus-ring"
                    onClick={() =>
                      setExpanded((previous) => {
                        const next = new Set(previous);
                        if (open) next.delete(entry.key);
                        else next.add(entry.key);
                        return next;
                      })
                    }
                  >
                    {open ? (
                      <ChevronUpIcon className="size-3" aria-hidden="true" />
                    ) : (
                      <ChevronDownIcon className="size-3" aria-hidden="true" />
                    )}
                    {open ? "Show fewer" : `Show all ${agents.length} agents`}
                  </button>
                ) : null}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function TimelineBarRow({
  agent,
  bar,
  range,
  gridTicks,
  onOpenAgent,
}: {
  readonly agent: WorkflowAgent;
  readonly bar: WorkflowTimelineBar | undefined;
  readonly range: string;
  readonly gridTicks: ReadonlyArray<{ readonly at: number; readonly label: string }>;
  readonly onOpenAgent: (agentId: string) => void;
}) {
  const state = workflowAgentNodeState(agent);
  const content = (
    <>
      <span className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-[7px]">
          <RowLeadSlot>
            <AgentStatusDot status={state} halo={state === "running"} />
          </RowLeadSlot>
          <span
            className={cn(
              "min-w-0 truncate text-[12px] leading-[17px]",
              state === "queued" ? "text-muted-foreground" : "font-medium text-foreground",
            )}
          >
            {agent.label}
          </span>
        </span>
        <span className="shrink-0 font-mono text-[10.5px] leading-[17px] text-muted-foreground tabular-nums">
          {range}
        </span>
      </span>
      <span className="mt-1 block">
        <span className="relative block h-[7px] w-full overflow-hidden rounded-[4px] bg-foreground/[0.06]">
          {gridTicks.map((tick) => (
            <span
              key={tick.label}
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 w-px bg-(--group-divider)"
              style={{ left: `${tick.at}%` }}
            />
          ))}
          {bar && bar.waitLeft !== null && bar.waitWidth !== null && bar.waitWidth > 0 ? (
            <span
              aria-hidden="true"
              className="absolute inset-y-0 rounded-[4px] bg-border"
              style={{ left: `${bar.waitLeft}%`, width: `${bar.waitWidth}%` }}
            />
          ) : null}
          {bar && bar.started ? (
            <span
              aria-hidden="true"
              data-workflow-timeline-bar={agent.index}
              className={cn(
                "absolute inset-y-0 rounded-[4px]",
                state === "running" && "bg-primary-graph",
                state === "retrying" && "bg-warning",
                state === "failed" && "bg-destructive",
                (state === "completed" || state === "stopped") && "bg-muted-foreground/50",
              )}
              style={{ left: `${bar.left}%`, width: `${Math.max(bar.width, 1.5)}%` }}
            />
          ) : null}
        </span>
      </span>
    </>
  );

  const rowClass =
    "block w-full min-w-0 rounded-md px-1 py-1 -mx-1 text-left outline-none focus-ring";
  if (!agent.agentId) {
    // Nothing to open yet, but still in the tab order so its name and state
    // are read out like every other agent's.
    return (
      <button
        type="button"
        aria-disabled="true"
        className={cn(rowClass, "cursor-default")}
        data-workflow-timeline-agent={agent.index}
      >
        {content}
      </button>
    );
  }
  const agentId = agent.agentId;
  return (
    <button
      type="button"
      className={cn(rowClass, "transition-colors duration-150 hover:bg-foreground/[0.04]")}
      data-workflow-timeline-agent={agent.index}
      onClick={() => onOpenAgent(agentId)}
    >
      {content}
    </button>
  );
}
