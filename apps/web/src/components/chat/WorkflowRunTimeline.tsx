/**
 * The workflow view's Timeline tab: the run on a map of time (the run loom,
 * workflowStrandGeometry.ts). The header's thread bends into a trunk that
 * runs to now; each phase fans out below it where its first agent started,
 * a strand per agent from its start to its end, and a finished agent taps
 * back into the trunk. Under the drawing every agent has a row that opens it
 * and finds its strand.
 *
 * While the run goes on it redraws every few seconds (discrete steps, not an
 * animation).
 */
import type { OrchestrationWorkflowRun, WorkflowAgent } from "@threadlines/contracts";
import { useEffect, useId, useLayoutEffect, useMemo, useState } from "react";

import { cn } from "~/lib/utils";
import { strandNodeRadius } from "./agentsStrandGeometry";
import { StrandNodeShape } from "./StrandArt";
import {
  LOOM_HALO_WIDTH,
  layoutRunLoom,
  type LoomAgentInput,
  type LoomPhaseInput,
} from "./workflowStrandGeometry";
import {
  WORKFLOW_PANEL_FAN_LIMIT,
  formatWorkflowClock,
  workflowAgentNodeState,
  workflowFoldedAgents,
  workflowPhaseGroups,
  workflowPhaseNodeState,
  workflowTimelineLayout,
  type WorkflowTimelineBar,
} from "./workflowRunView";

const LIVE_REDRAW_MS = 5_000;

/** Width of the element the returned ref lands on, followed as it resizes.
 *  A callback ref, so an element that mounts later (the chart appears once
 *  the first agent starts) is measured too. */
function useElementWidth(): readonly [(element: HTMLElement | null) => void, number] {
  const [element, setElement] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    if (!element) return;
    setWidth(element.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return [setElement, width];
}

/** "1:12–3:05", "1:12–now", or "waiting": when an agent ran, from the run's
 *  first moment. */
function barRange(bar: WorkflowTimelineBar | undefined, startMs: number): string {
  if (!bar) return "";
  if (!bar.started) return "waiting";
  const from = formatWorkflowClock(Math.max(0, (bar.agent.startedAt ?? startMs) - startMs));
  if (bar.agent.state === "running") return `${from}–now`;
  if (bar.durationMs === null) return `from ${from}`;
  const to = formatWorkflowClock(
    Math.max(0, (bar.agent.startedAt ?? startMs) + (bar.durationMs ?? 0) - startMs),
  );
  return `${from}–${to}`;
}

const STRAND_CLASS =
  "fill-none [stroke-linecap:round] [stroke-linejoin:round] transition-[stroke] duration-150";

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
  const [hostRef, width] = useElementWidth();
  const [highlight, setHighlight] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const rawId = useId();
  const id = rawId.replace(/[^a-zA-Z0-9_-]/gu, "");

  const barsByAgent = useMemo(() => {
    const map = new Map<number, WorkflowTimelineBar>();
    for (const group of layout.groups) for (const bar of group.bars) map.set(bar.agent.index, bar);
    return map;
  }, [layout]);

  const loom = useMemo(() => {
    if (width <= 0) return null;
    const phases: LoomPhaseInput[] = [];
    const agents: LoomAgentInput[] = [];
    layout.groups.forEach((entry, index) => {
      const group = groups[index];
      const started = entry.bars.filter((bar) => bar.started);
      const start = started.length > 0 ? Math.min(...started.map((bar) => bar.left)) / 100 : null;
      phases.push({
        key: entry.key,
        title: entry.title,
        // A phase that never started in a run that ended is left off.
        state:
          start === null
            ? running
              ? "queued"
              : "stopped"
            : group
              ? workflowPhaseNodeState(group)
              : "completed",
        start,
      });
      for (const bar of entry.bars) {
        agents.push({
          key: String(bar.agent.index),
          phaseKey: entry.key,
          state: workflowAgentNodeState(bar.agent),
          start: bar.started ? bar.left / 100 : null,
          end: (bar.left + bar.width) / 100,
          waitFrom: bar.waitLeft !== null ? bar.waitLeft / 100 : null,
        });
      }
    });
    return layoutRunLoom({
      width,
      phases,
      agents,
      ticks: layout.ticks.map((tick) => ({ at: tick.at / 100, label: tick.label })),
    });
  }, [groups, layout, running, width]);

  const hasBars = layout.groups.some((group) => group.bars.length > 0);
  if (!hasBars) {
    return <p className="px-3 py-6 text-[12px] text-muted-foreground">No agent has started yet.</p>;
  }

  const strands = loom?.strands ?? [];
  const last = strands.length - 1;
  const hollows = loom?.hollows ?? [];
  const maskBox = loom
    ? { x: -8, y: -8, width: width + 16, height: loom.height + 16 }
    : { x: 0, y: 0, width: 0, height: 0 };

  return (
    <div className="pb-3 text-[12px]" data-workflow-timeline="true">
      <div ref={hostRef} className="max-h-[20rem] overflow-x-hidden overflow-y-auto">
        <div className="relative" style={{ height: loom?.height ?? 0 }}>
          {loom ? (
            <svg
              aria-hidden="true"
              width={width}
              height={loom.height}
              viewBox={`0 0 ${width} ${loom.height}`}
              className="pointer-events-none absolute top-0 left-0 overflow-visible"
              data-workflow-loom="true"
            >
              <defs>
                {strands.map((strand, index) => (
                  <path key={strand.key} id={`${id}h${index}`} d={strand.haloD} />
                ))}
                {/* Each strand's mask cuts out the halos of every strand drawn
                    after it: one group per strand, each holding the next
                    strand's halo and the group after it. */}
                {strands.map((strand, index) =>
                  index < last ? (
                    <g key={strand.key} id={`${id}a${index}`}>
                      <use href={`#${id}h${index + 1}`} />
                      {index + 1 < last ? <use href={`#${id}a${index + 1}`} /> : null}
                    </g>
                  ) : null,
                )}
                <g id={`${id}hollow`}>
                  {hollows.map((node) => (
                    <circle
                      key={node.key}
                      cx={node.x}
                      cy={node.y}
                      r={strandNodeRadius(node)}
                      fill="black"
                    />
                  ))}
                </g>
                {strands.map((strand, index) => (
                  <mask
                    key={strand.key}
                    id={`${id}m${index}`}
                    maskUnits="userSpaceOnUse"
                    {...maskBox}
                  >
                    <rect {...maskBox} fill="white" />
                    {index < last ? (
                      <g
                        fill="none"
                        stroke="black"
                        strokeWidth={LOOM_HALO_WIDTH}
                        strokeLinecap="round"
                      >
                        <use href={`#${id}a${index}`} />
                      </g>
                    ) : null}
                    <use href={`#${id}hollow`} />
                  </mask>
                ))}
                <mask id={`${id}mt`} maskUnits="userSpaceOnUse" {...maskBox}>
                  <rect {...maskBox} fill="white" />
                  <use href={`#${id}hollow`} />
                </mask>
              </defs>
              {strands.map((strand, index) => {
                const lit = highlight === strand.key;
                return (
                  <g key={strand.key} mask={`url(#${id}m${index})`} data-loom-strand={strand.key}>
                    {strand.waitD ? (
                      <path
                        d={strand.waitD}
                        className={cn(
                          STRAND_CLASS,
                          "[stroke-dasharray:1_5] [stroke-width:2px]",
                          lit ? "stroke-foreground" : "stroke-(--agent-line)",
                        )}
                      />
                    ) : null}
                    {strand.runD ? (
                      <path
                        d={strand.runD}
                        className={cn(
                          STRAND_CLASS,
                          "[stroke-width:1.75px]",
                          lit ? "stroke-foreground" : "stroke-muted-foreground",
                        )}
                      />
                    ) : null}
                  </g>
                );
              })}
              <g mask={`url(#${id}mt)`}>
                <path
                  d={loom.trunkD}
                  className="fill-none stroke-(--agent-line) [stroke-linecap:round] [stroke-width:2px]"
                />
                {loom.toComeD ? (
                  <path
                    d={loom.toComeD}
                    className="fill-none stroke-(--agent-line) [stroke-dasharray:1_5] [stroke-linecap:round] [stroke-width:2px]"
                  />
                ) : null}
              </g>
              {loom.phaseNodes.map((node) => (
                <g key={node.key} data-loom-phase={node.key} data-strand-state={node.state}>
                  <StrandNodeShape node={node} />
                </g>
              ))}
              {strands.map((strand) =>
                strand.node ? (
                  <g key={strand.key} data-strand-state={strand.node.state}>
                    <StrandNodeShape node={strand.node} />
                  </g>
                ) : null,
              )}
            </svg>
          ) : null}
          {loom?.labels.map((label) => (
            <span
              key={label.key}
              aria-hidden="true"
              className={cn(
                "absolute top-1 truncate text-[11.5px] leading-4 whitespace-nowrap select-none",
                label.live ? "font-semibold text-foreground" : "text-muted-foreground",
              )}
              style={
                label.align === "start"
                  ? { left: label.x, maxWidth: label.maxWidth }
                  : { right: width - label.x, maxWidth: label.maxWidth }
              }
            >
              {label.title}
            </span>
          ))}
        </div>
      </div>
      <div aria-hidden="true" className="relative h-4">
        {loom?.ticks.map((tick) => (
          <span
            key={tick.label}
            className="absolute top-0.5 font-mono text-[10.5px] whitespace-nowrap text-muted-foreground tabular-nums select-none"
            style={{
              left: tick.x,
              transform:
                tick.align === "start"
                  ? undefined
                  : tick.align === "end"
                    ? "translateX(-100%)"
                    : "translateX(-50%)",
            }}
          >
            {tick.label}
          </span>
        ))}
      </div>
      <div className="pt-2" data-workflow-timeline-list="true">
        {layout.groups.map((entry, index) => {
          const group = groups[index];
          const agents = group?.agents ?? entry.bars.map((bar) => bar.agent);
          if (agents.length === 0) return null;
          const big = agents.length > WORKFLOW_PANEL_FAN_LIMIT;
          const open = expanded.has(entry.key);
          const shown = big && !open ? workflowFoldedAgents(agents) : agents;
          return (
            <section key={entry.key} aria-label={entry.title} className="pb-1">
              <h3 className="truncate pt-1.5 pr-3 pb-0.5 pl-8 text-[12px] leading-4 font-semibold text-muted-foreground">
                {entry.title}
              </h3>
              {shown.map((agent) => (
                <TimelineRow
                  key={agent.index}
                  agent={agent}
                  range={barRange(barsByAgent.get(agent.index), layout.startMs)}
                  onOpenAgent={onOpenAgent}
                  onHighlight={setHighlight}
                />
              ))}
              {big ? (
                <button
                  type="button"
                  className="ml-8 rounded-sm py-1 text-[12px] leading-4 text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-ring"
                  onClick={() =>
                    setExpanded((previous) => {
                      const next = new Set(previous);
                      if (open) next.delete(entry.key);
                      else next.add(entry.key);
                      return next;
                    })
                  }
                >
                  {open ? "Show fewer" : `Show all ${agents.length} agents`}
                </button>
              ) : null}
            </section>
          );
        })}
      </div>
    </div>
  );
}

function TimelineRow({
  agent,
  range,
  onOpenAgent,
  onHighlight,
}: {
  readonly agent: WorkflowAgent;
  readonly range: string;
  readonly onOpenAgent: (agentId: string) => void;
  readonly onHighlight: (key: string | null) => void;
}) {
  const key = String(agent.index);
  const state = workflowAgentNodeState(agent);
  const content = (
    <>
      <svg
        aria-hidden="true"
        width={12}
        height={12}
        className="absolute top-[7px] left-[14px] overflow-visible"
      >
        <StrandNodeShape node={{ key, x: 6, y: 6, state, shape: "round", size: "small" }} />
      </svg>
      <span
        className={cn(
          "min-w-0 truncate text-[12.5px] leading-[18px]",
          state === "queued" ? "text-muted-foreground" : "text-foreground",
        )}
      >
        {agent.label}
      </span>
      <span className="font-mono text-[10.5px] leading-[18px] text-muted-foreground tabular-nums">
        {range}
      </span>
    </>
  );
  const rowClass =
    "relative grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 py-[3px] pr-3 pl-8 text-left";
  if (!agent.agentId) {
    // Nothing to open yet, but still in the tab order so its name and state
    // are read out like every other agent's.
    return (
      <button
        type="button"
        aria-disabled="true"
        className={cn(rowClass, "cursor-default focus-ring")}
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
      className={cn(
        rowClass,
        "outline-none transition-colors duration-150 hover:bg-foreground/[0.03] focus-ring",
      )}
      data-workflow-timeline-agent={agent.index}
      onClick={() => onOpenAgent(agentId)}
      onPointerEnter={() => onHighlight(key)}
      onPointerLeave={() => onHighlight(null)}
      onFocus={() => onHighlight(key)}
      onBlur={() => onHighlight(null)}
    >
      {content}
    </button>
  );
}
