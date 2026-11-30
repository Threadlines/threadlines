/**
 * A workflow run in the Agents tab: what the chat's run card opens.
 *
 * The header is threaded like an agent's: a nav row (back to Agents, and Stop
 * while it runs or Save as command once it ended), then the run's name and
 * status on a thread that starts at the workflow icon and runs on behind the
 * tabs into the tab below. Agents fans each phase out from that thread, one
 * lane per agent (workflowStrandGeometry.ts); Timeline maps the run against
 * time; Script and Result show the run's files.
 *
 * An agent's transcript is read from the run's own folder, through the run's
 * owner (workflowRunClient), so a run stays readable after a restart.
 */
import type {
  EnvironmentId,
  OrchestrationWorkflowRun,
  ThreadId,
  WorkflowAgent,
} from "@threadlines/contracts";
import { countWorkflowAgents } from "@threadlines/shared/workflowRuns";
import { ChevronLeftIcon, SquareIcon, WorkflowIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { formatTokenCount } from "~/lib/formatTokenCount";
import { cn } from "~/lib/utils";
import { selectAgentsPanelWorkflow, type WorkflowRunSelection } from "../../agentsPanelStore";
import { formatDuration } from "../../session-logic";
import { Button } from "../ui/button";
import { moveBetweenTabs } from "../ui/page-tabs";
import { TickingText } from "../ui/TickingText";
import { layoutStops, type StrandNodeState } from "./agentsStrandGeometry";
import { StrandArt, StrandNodeShape, useStrandLayout } from "./StrandArt";
import { SubagentTranscript, type SubagentTranscriptPageReader } from "./SubagentTranscript";
import type { WorkflowRunViewTab } from "./WorkflowRunCard";
import { WorkflowRunFileView } from "./WorkflowRunFiles";
import { FactsGroup } from "./FactsGroup";
import { WorkflowRunTimeline } from "./WorkflowRunTimeline";
import { WorkflowSaveDialog } from "./WorkflowSaveDialog";
import { readWorkflowAgentTranscriptPage } from "./workflowRunClient";
import {
  WORKFLOW_PANEL_FAN_LIMIT,
  formatWorkflowClock,
  formatWorkflowSpan,
  workflowAgentDisplayState,
  workflowAgentNodeState,
  workflowAgentRetryNote,
  workflowAgentSubline,
  workflowFoldedAgents,
  workflowPhaseGroups,
  workflowPhaseMeta,
  workflowPhaseNodeState,
  workflowRunElapsedMs,
  workflowRunEndNote,
  workflowRunStatusLine,
  workflowRunSubtitle,
  workflowRunTitle,
  type WorkflowTone,
} from "./workflowRunView";
import {
  fanGapHeight,
  fanLanes,
  fanTextInset,
  fanTieBackCount,
  layoutWorkflowFan,
  type FanRow,
} from "./workflowStrandGeometry";

const TABS: ReadonlyArray<{ readonly id: WorkflowRunViewTab; readonly label: string }> = [
  { id: "agents", label: "Agents" },
  { id: "timeline", label: "Timeline" },
  { id: "script", label: "Script" },
  { id: "result", label: "Result" },
];

const TONE_CLASS: Readonly<Record<WorkflowTone, string>> = {
  live: "text-foreground",
  warning: "text-warning-foreground",
  error: "text-destructive-foreground",
  muted: "text-muted-foreground",
};

/** The thread behind the header and the tabs, at the trunk's x. */
const THREAD_LINE_CLASS = "absolute left-[13px] w-[2px] rounded-[1px] bg-(--agent-line)";

function agentRunMs(agent: WorkflowAgent, nowMs: number): number | null {
  if (agent.startedAt === undefined) return null;
  // A settled agent with no recorded duration ran for an unknown time.
  if (agent.state !== "running" && agent.durationMs === undefined) return null;
  const end = agent.state === "running" ? nowMs : agent.startedAt + (agent.durationMs ?? 0);
  return Math.max(0, end - agent.startedAt);
}

function AgentDuration({
  agent,
  live,
  className,
}: {
  readonly agent: WorkflowAgent;
  readonly live: boolean;
  readonly className?: string;
}) {
  return (
    <TickingText
      active={live && agent.state === "running"}
      compute={() => {
        const ms = agentRunMs(agent, Date.now());
        return ms === null ? "" : formatDuration(ms);
      }}
      className={className}
    />
  );
}

/* ------------------------------------------------------------------------ */
/* Agents: the fan                                                           */
/* ------------------------------------------------------------------------ */

interface FanSection {
  readonly key: string;
  readonly title: string;
  readonly meta: string;
  readonly state: StrandNodeState;
  readonly agents: ReadonlyArray<WorkflowAgent>;
  readonly shown: ReadonlyArray<WorkflowAgent>;
  readonly lanes: ReadonlyArray<number>;
  readonly big: boolean;
  readonly open: boolean;
  readonly waitsOn: string | null;
  readonly gap: number;
}

function fanRowsFromDom(
  rows: ReadonlyArray<{ element: HTMLElement; top: number; height: number }>,
) {
  return rows.map((row): FanRow => ({
    key: row.element.dataset.fanKey ?? "",
    kind: (row.element.dataset.fanKind as FanRow["kind"] | undefined) ?? "other",
    top: row.top,
    height: row.height,
    lane: Number(row.element.dataset.fanLane ?? 0),
    started: row.element.dataset.fanStarted === "true",
    state: (row.element.dataset.fanState as StrandNodeState | undefined) ?? "trunk",
  }));
}

/** One bead per agent on short threads of up to 20, wrapping as the panel
 *  narrows. */
const BEADS_PER_STRIP = 20;

function FanBeads({ agents }: { readonly agents: ReadonlyArray<WorkflowAgent> }) {
  const strips: Array<ReadonlyArray<WorkflowAgent>> = [];
  for (let index = 0; index < agents.length; index += BEADS_PER_STRIP) {
    strips.push(agents.slice(index, index + BEADS_PER_STRIP));
  }
  const done = countWorkflowAgents(agents).done;
  return (
    <div
      role="img"
      aria-label={`${done} of ${agents.length} agents done`}
      className="flex flex-wrap gap-x-2 gap-y-1"
      data-workflow-beads="true"
    >
      {strips.map((strip) => {
        const drawing = layoutStops({
          states: strip.map(workflowAgentNodeState),
          pitch: 9,
          y: 5,
          startX: 3,
          size: "small",
        });
        return (
          <span
            key={strip[0]?.index}
            className="relative block h-2.5 shrink-0"
            style={{ width: drawing.width }}
          >
            <StrandArt drawing={{ ...drawing, height: 10 }} width={drawing.width} />
          </span>
        );
      })}
    </div>
  );
}

function FanAgentRow({
  agent,
  lane,
  inset,
  live,
  waitsOn,
  runEnded,
  onOpenAgent,
}: {
  readonly agent: WorkflowAgent;
  readonly lane: number;
  readonly inset: number;
  readonly live: boolean;
  readonly waitsOn: string | null;
  readonly runEnded: boolean;
  readonly onOpenAgent: (agentId: string) => void;
}) {
  const state = workflowAgentNodeState(agent);
  const sub = workflowAgentSubline(agent, { waitsOn, runEnded });
  const body = (
    <>
      <span
        className={cn(
          "min-w-0 truncate text-[12.5px] leading-[18px]",
          state === "queued" ? "text-muted-foreground" : "text-foreground",
        )}
      >
        {agent.label}
      </span>
      <AgentDuration
        agent={agent}
        live={live}
        className="font-mono text-[10.5px] leading-[18px] text-muted-foreground tabular-nums"
      />
      {sub ? (
        <span className={cn("col-span-2 truncate text-[12px] leading-4", TONE_CLASS[sub.tone])}>
          {sub.text}
        </span>
      ) : null}
    </>
  );
  const shared = {
    "data-strand-row": "",
    "data-fan-key": `agent:${agent.index}`,
    "data-fan-kind": "agent",
    "data-fan-lane": lane,
    "data-fan-state": state,
    "data-fan-started": agent.startedAt !== undefined ? "true" : "false",
    "data-workflow-panel-agent": agent.index,
    style: { paddingLeft: inset },
  };
  const rowClass =
    "grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-x-2 py-1.5 pr-3 text-left";
  if (!agent.agentId) {
    // Nothing to open yet, but still in the tab order so its name and state
    // are read out like every other agent's.
    return (
      <button
        type="button"
        aria-disabled="true"
        {...shared}
        className={cn(rowClass, "cursor-default focus-ring")}
      >
        {body}
      </button>
    );
  }
  const agentId = agent.agentId;
  return (
    <button
      type="button"
      {...shared}
      className={cn(
        rowClass,
        "outline-none transition-colors duration-150 hover:bg-foreground/[0.04] focus-ring",
      )}
      onClick={() => onOpenAgent(agentId)}
    >
      {body}
    </button>
  );
}

function AgentFan({
  run,
  onOpenAgent,
}: {
  readonly run: OrchestrationWorkflowRun;
  readonly onOpenAgent: (agentId: string) => void;
}) {
  const running = run.status === "running";
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const listRef = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => workflowPhaseGroups(run, Date.now()), [run]);
  const sections = useMemo(
    () =>
      groups.map((group, index): FanSection => {
        const key = group.phase ? String(group.phase.index) : "loose";
        const big = group.agents.length > WORKFLOW_PANEL_FAN_LIMIT;
        const open = expanded.has(key);
        const shown = big && !open ? workflowFoldedAgents(group.agents) : group.agents;
        const state = workflowPhaseNodeState(group);
        const lanes = fanLanes(shown.length, state === "queued");
        const previous = index > 0 ? groups[index - 1] : undefined;
        return {
          key,
          // A run with phases gathers its untagged agents last.
          title: group.phase === null && groups.length > 1 ? "Other agents" : group.title,
          meta: workflowPhaseMeta(group),
          state,
          agents: group.agents,
          shown,
          lanes,
          big,
          open,
          waitsOn: state === "queued" && previous ? previous.title : null,
          gap: fanGapHeight(
            fanTieBackCount(
              shown.map((agent, position) => ({
                lane: lanes[position] ?? 1,
                done: agent.state === "done" && agent.startedAt !== undefined,
              })),
            ),
          ),
        };
      }),
    [expanded, groups],
  );
  const inset = fanTextInset(Math.max(1, ...sections.flatMap((section) => section.lanes)));
  const structureKey = sections
    .map(
      (section) =>
        `${section.key}:${section.state}:${section.open}:${section.shown
          .map(
            (agent) => `${agent.index}.${workflowAgentNodeState(agent)}.${agent.startedAt ?? ""}`,
          )
          .join(",")}`,
    )
    .join("|");
  const strands = useStrandLayout(listRef, structureKey, (rows) =>
    layoutWorkflowFan(fanRowsFromDom(rows)),
  );
  const toggle = (key: string) =>
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  if (run.agents.length === 0) {
    return <p className="py-6 pr-3 pl-8 text-[12px] text-muted-foreground">No agents yet.</p>;
  }
  return (
    <div ref={listRef} className="relative pt-1" data-workflow-fan="true">
      {sections.map((section) => (
        <FanSectionRows
          key={section.key}
          section={section}
          inset={inset}
          live={running}
          runEnded={!running}
          onOpenAgent={onOpenAgent}
          onToggle={() => toggle(section.key)}
        />
      ))}
      <StrandArt drawing={strands.drawing} width={strands.width} />
    </div>
  );
}

/** One phase's rows, all direct children of the fan so they are measured. */
function FanSectionRows({
  section,
  inset,
  live,
  runEnded,
  onOpenAgent,
  onToggle,
}: {
  readonly section: FanSection;
  readonly inset: number;
  readonly live: boolean;
  readonly runEnded: boolean;
  readonly onOpenAgent: (agentId: string) => void;
  readonly onToggle: () => void;
}) {
  return (
    <>
      <div
        data-strand-row=""
        data-fan-key={`phase:${section.key}`}
        data-fan-kind="phase"
        data-fan-state={section.state}
        data-fan-started={section.agents.some((agent) => agent.startedAt !== undefined)}
        data-workflow-phase-row={section.key}
        className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2 py-1.5 pr-3"
        style={{ paddingLeft: inset }}
      >
        <h3 className="truncate text-[12.5px] leading-[18px] font-semibold text-foreground">
          {section.title}
        </h3>
        <span className="font-mono text-[10.5px] leading-[18px] text-muted-foreground tabular-nums">
          {section.meta}
        </span>
      </div>
      {section.big && !section.open ? (
        <div
          data-strand-row=""
          data-fan-key={`beads:${section.key}`}
          data-fan-kind="other"
          className="pr-3 pb-1.5"
          style={{ paddingLeft: inset }}
        >
          <FanBeads agents={section.agents} />
        </div>
      ) : null}
      {section.shown.map((agent, position) => (
        <FanAgentRow
          key={agent.index}
          agent={agent}
          lane={section.lanes[position] ?? 1}
          inset={inset}
          live={live}
          waitsOn={section.waitsOn}
          runEnded={runEnded}
          onOpenAgent={onOpenAgent}
        />
      ))}
      {section.big ? (
        <div
          data-strand-row=""
          data-fan-key={`fold:${section.key}`}
          data-fan-kind="other"
          className="pr-3"
          style={{ paddingLeft: inset }}
        >
          <button
            type="button"
            className="rounded-sm py-1 text-[12px] leading-4 text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-ring"
            aria-expanded={section.open}
            onClick={onToggle}
          >
            {section.open ? "Show fewer" : `Show all ${section.agents.length} agents`}
          </button>
        </div>
      ) : null}
      <div
        aria-hidden="true"
        data-strand-row=""
        data-fan-key={`gap:${section.key}`}
        data-fan-kind="gap"
        style={{ height: section.gap }}
      />
    </>
  );
}

/* ------------------------------------------------------------------------ */
/* One agent                                                                 */
/* ------------------------------------------------------------------------ */

const AGENT_STATUS: Readonly<
  Record<ReturnType<typeof workflowAgentDisplayState>, { label: string; className: string }>
> = {
  queued: { label: "Waiting to start", className: "text-muted-foreground" },
  running: { label: "Running", className: "text-primary-readable" },
  retrying: { label: "Running again", className: "text-warning-foreground" },
  done: { label: "Done", className: "text-muted-foreground" },
  failed: { label: "Failed", className: "text-destructive-foreground" },
  skipped: { label: "Skipped", className: "text-muted-foreground" },
};

function AgentDetail({
  environmentId,
  threadId,
  run,
  agent,
  cwd,
  onBack,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly run: OrchestrationWorkflowRun;
  readonly agent: WorkflowAgent;
  readonly cwd: string | undefined;
  readonly onBack: () => void;
}) {
  const running = agent.state === "running";
  const display = workflowAgentDisplayState(agent);
  const status = AGENT_STATUS[display];
  const readPage = useCallback<SubagentTranscriptPageReader>(
    (page) =>
      readWorkflowAgentTranscriptPage({
        environmentId,
        threadId,
        taskId: run.taskId,
        agentId: page.agentId,
        ...(page.limit !== undefined ? { limit: page.limit } : {}),
        ...(page.offset !== undefined ? { offset: page.offset } : {}),
        ...(page.fromEnd !== undefined ? { fromEnd: page.fromEnd } : {}),
      }),
    [environmentId, run.taskId, threadId],
  );
  const agentIds = useMemo(() => (agent.agentId ? [agent.agentId] : []), [agent.agentId]);
  const facts: Array<{ label: string; value: ReactNode }> = [];
  if (agent.startedAt !== undefined) {
    facts.push({
      label: "Time",
      value: <AgentDuration agent={agent} live={run.status === "running"} />,
    });
  }
  if (agent.tokens !== undefined && agent.tokens > 0) {
    facts.push({ label: "Tokens", value: formatTokenCount(agent.tokens) });
  }
  if (agent.toolCalls !== undefined && agent.toolCalls > 0) {
    facts.push({ label: "Steps", value: agent.toolCalls.toLocaleString() });
  }
  const retried = (agent.attempt ?? 1) > 1;
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-workflow-agent-detail={agent.index}>
      <div className="relative flex min-h-9 shrink-0 items-center gap-1 px-2 pt-1.5">
        <span aria-hidden="true" className={cn(THREAD_LINE_CLASS, "top-0 bottom-0")} />
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="relative ml-5 shrink-0 gap-0.5 pr-1.5 pl-0.5 text-[12px] font-normal text-muted-foreground hover:text-foreground"
          onClick={onBack}
        >
          <ChevronLeftIcon className="size-3.5 opacity-100" aria-hidden="true" />
          All agents
        </Button>
      </div>
      <div className="relative shrink-0 pt-1 pr-3 pb-3 pl-8" data-workflow-agent-identity="true">
        <span aria-hidden="true" className={cn(THREAD_LINE_CLASS, "top-0 h-[8px]")} />
        <svg
          aria-hidden="true"
          width={14}
          height={14}
          className="absolute top-[7px] left-[7px] overflow-visible"
        >
          <StrandNodeShape
            node={{
              key: "agent",
              x: 7,
              y: 7,
              state: workflowAgentNodeState(agent),
              shape: "round",
              size: "row",
            }}
          />
        </svg>
        <span
          aria-hidden="true"
          className="absolute top-[20px] bottom-0 left-[13px] w-[2px] rounded-[1px] bg-muted-foreground"
        />
        <h3 className="truncate text-[13.5px] leading-5 font-semibold text-foreground">
          {agent.label}
        </h3>
        <p className="mt-px text-[12px] leading-4 text-muted-foreground">
          <span className={cn("font-medium", status.className)}>{status.label}</span>
          {agent.model ? ` · ${agent.model}` : null}
          {agent.isolation === "worktree" ? " · own copy of the repo" : null}
        </p>
        {retried ? (
          <p className="mt-px text-[12px] leading-4 text-muted-foreground">
            {workflowAgentRetryNote(agent)}
          </p>
        ) : null}
        {agent.error && (agent.state === "failed" || agent.state === "skipped") ? (
          <p
            className={cn(
              "mt-1 text-[12px] leading-[17px]",
              agent.state === "failed" ? "text-destructive-foreground" : "text-muted-foreground",
            )}
          >
            {agent.error}
          </p>
        ) : null}
        <FactsGroup facts={facts} data-workflow-facts="true" />
      </div>
      {agentIds.length > 0 ? (
        <SubagentTranscript
          key={agent.agentId}
          environmentId={environmentId}
          threadId={threadId}
          agentIds={agentIds}
          readPage={readPage}
          follow={running}
          scrollable
          cwd={cwd}
          objective={agent.instructionsPreview ?? null}
          fallbackBody={agent.resultPreview ?? null}
          liveStep={running ? (agent.lastStep ?? null) : null}
          className="min-h-0 flex-1"
        />
      ) : (
        <p className="py-6 pr-3 pl-8 text-[12px] text-muted-foreground">
          This agent has not started yet.
        </p>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------ */
/* The view                                                                  */
/* ------------------------------------------------------------------------ */

const STATUS_WORD_CLASS: Readonly<
  Record<ReturnType<typeof workflowRunStatusLine>["tone"], string>
> = {
  running: "text-primary-readable",
  finished: "text-muted-foreground",
  failed: "text-destructive-foreground",
  stopped: "text-muted-foreground",
};

export function WorkflowRunPanel({
  environmentId,
  threadId,
  run,
  selection,
  cwd,
  onBack,
  onStop,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly run: OrchestrationWorkflowRun;
  readonly selection: WorkflowRunSelection;
  readonly cwd: string | undefined;
  readonly onBack: () => void;
  readonly onStop: (taskId: string) => void;
}) {
  const running = run.status === "running";
  const title = workflowRunTitle(run);
  const subtitle = workflowRunSubtitle(run);
  const endNote = workflowRunEndNote(run);
  const statusLine = workflowRunStatusLine(run);
  const [saveOpen, setSaveOpen] = useState(false);
  // The chat's "Save as command…" opens the panel asking for the dialog.
  useEffect(() => {
    if (selection.saving && !running) setSaveOpen(true);
  }, [running, selection.saving]);
  const onSaveOpenChange = (open: boolean) => {
    setSaveOpen(open);
    if (!open && selection.saving) selectAgentsPanelWorkflow({ ...selection, saving: false });
  };
  const select = (next: Partial<WorkflowRunSelection>) =>
    selectAgentsPanelWorkflow({ ...selection, saving: false, ...next });
  const agent =
    selection.agentId !== null
      ? run.agents.find((entry) => entry.agentId === selection.agentId)
      : undefined;
  const openAgent = (agentId: string) => select({ tab: "agents", agentId });
  const panelId = `workflow-run-${run.taskId}`;

  const facts: Array<{ label: string; value: ReactNode }> = [
    {
      label: "Time",
      value: running ? (
        <TickingText
          active
          compute={() => formatWorkflowClock(workflowRunElapsedMs(run, Date.now()))}
        />
      ) : (
        formatWorkflowSpan(workflowRunElapsedMs(run, Date.now()))
      ),
    },
  ];
  if (run.agents.length > 0) facts.push({ label: "Agents", value: run.agents.length });
  if (run.totalTokens > 0)
    facts.push({ label: "Tokens", value: formatTokenCount(run.totalTokens) });
  if (run.totalToolCalls > 0) {
    facts.push({ label: "Steps", value: run.totalToolCalls.toLocaleString() });
  }

  return (
    <section
      className="flex h-full min-h-0 flex-col bg-rail"
      aria-label={`Workflow: ${title}`}
      data-agents-panel="workflow"
      data-workflow-panel-run={run.taskId}
    >
      <div className="flex min-h-9 shrink-0 items-center gap-1 px-2 pt-1.5">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="shrink-0 gap-0.5 pr-1.5 pl-0.5 text-[12px] font-normal text-muted-foreground hover:text-foreground"
          aria-label="Back to agents"
          onClick={onBack}
        >
          <ChevronLeftIcon className="size-3.5 opacity-100" aria-hidden="true" />
          Agents
        </Button>
        <span className="ml-auto flex shrink-0 items-center">
          {running ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="gap-1 text-[12px] text-muted-foreground hover:text-destructive-foreground"
              onClick={() => onStop(run.taskId)}
            >
              <SquareIcon className="size-2.5 fill-current opacity-100" aria-hidden="true" />
              Stop
            </Button>
          ) : !run.hiddenScript ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-[12px] text-muted-foreground hover:text-foreground"
              onClick={() => setSaveOpen(true)}
            >
              Save as command…
            </Button>
          ) : null}
        </span>
      </div>
      <div className="relative shrink-0 pt-1 pr-3 pb-3 pl-8" data-workflow-identity="true">
        <span aria-hidden="true" className={cn(THREAD_LINE_CLASS, "top-[26px] bottom-0")} />
        <WorkflowIcon
          aria-hidden="true"
          className="absolute top-[7px] left-[7px] size-3.5 text-muted-foreground"
        />
        <h2 className="truncate text-[13.5px] leading-5 font-semibold text-foreground">{title}</h2>
        {subtitle ? (
          <p className="mt-px line-clamp-2 text-[12px] leading-4 text-muted-foreground">
            {subtitle}
          </p>
        ) : null}
        <p
          className="mt-px text-[12px] leading-4 text-muted-foreground"
          data-workflow-status="true"
        >
          <span className={cn("font-medium", STATUS_WORD_CLASS[statusLine.tone])}>
            {statusLine.word}
          </span>
          {statusLine.facts.map((fact) => ` · ${fact}`).join("")}
        </p>
        {endNote ? (
          <p
            className={cn(
              "mt-1 line-clamp-2 text-[12px] leading-[17px]",
              run.status === "stopped" ? "text-muted-foreground" : "text-destructive-foreground",
            )}
          >
            {endNote}
          </p>
        ) : null}
        <FactsGroup facts={facts} data-workflow-facts="true" />
      </div>
      <div
        role="tablist"
        aria-label="Workflow views"
        className="relative flex shrink-0 gap-4 border-b border-border pr-3 pl-8"
      >
        <span aria-hidden="true" className={cn(THREAD_LINE_CLASS, "top-0 -bottom-px")} />
        {TABS.map((tab) => {
          const active = selection.tab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              aria-controls={panelId}
              tabIndex={active ? 0 : -1}
              className={cn(
                "-mb-px border-b-2 pt-[7px] pb-1.5 text-[12px] leading-4 font-medium transition-colors duration-150 outline-none focus-ring",
                active
                  ? "border-foreground text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
              )}
              onClick={() => select({ tab: tab.id, agentId: null })}
              onKeyDown={moveBetweenTabs}
            >
              {tab.label}
            </button>
          );
        })}
      </div>
      <div id={panelId} role="tabpanel" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {selection.tab === "agents" ? (
          agent ? (
            <AgentDetail
              environmentId={environmentId}
              threadId={threadId}
              run={run}
              agent={agent}
              cwd={cwd}
              onBack={() => select({ agentId: null })}
            />
          ) : (
            <AgentFan run={run} onOpenAgent={openAgent} />
          )
        ) : null}
        {selection.tab === "timeline" ? (
          <WorkflowRunTimeline run={run} onOpenAgent={openAgent} />
        ) : null}
        {selection.tab === "script" || selection.tab === "result" ? (
          <WorkflowRunFileView
            environmentId={environmentId}
            threadId={threadId}
            run={run}
            file={selection.tab}
            cwd={cwd}
          />
        ) : null}
      </div>
      {!running && !run.hiddenScript ? (
        <WorkflowSaveDialog
          open={saveOpen}
          onOpenChange={onSaveOpenChange}
          environmentId={environmentId}
          threadId={threadId}
          taskId={run.taskId}
        />
      ) : null}
    </section>
  );
}
