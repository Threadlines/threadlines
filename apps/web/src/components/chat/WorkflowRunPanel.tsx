/**
 * A workflow run in the Agents tab: what the chat's run card opens.
 *
 * Header with back button, Stop (or Save as command once settled), run title,
 * segmented phase progress bar, and quiet stats group. Below the underline
 * tabs: Agents renders each phase as a quiet group, Timeline maps agents on
 * full-width stacked bars, and Script/Result show the run's files.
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
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronUpIcon,
  SquareIcon,
  WorkflowIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import { formatTokenCount } from "~/lib/formatTokenCount";
import { cn } from "~/lib/utils";
import { selectAgentsPanelWorkflow, type WorkflowRunSelection } from "../../agentsPanelStore";
import { formatDuration } from "../../session-logic";
import { Button } from "../ui/button";
import { moveBetweenTabs } from "../ui/page-tabs";
import { TickingText } from "../ui/TickingText";
import {
  AgentSectionHeading,
  AgentStatusDot,
  GROUP_ROW_DIVIDER_CLASS,
  RowLeadSlot,
  WorkflowPhaseBar,
  type AgentStatusKind,
} from "./AgentStatusPrimitives";
import { FactsGroup } from "./FactsGroup";
import { SubagentTranscript, type SubagentTranscriptPageReader } from "./SubagentTranscript";
import type { WorkflowRunViewTab } from "./WorkflowRunCard";
import { WorkflowRunFileView } from "./WorkflowRunFiles";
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
/* Agents: quiet phase groups                                                */
/* ------------------------------------------------------------------------ */

interface PhaseSection {
  readonly key: string;
  readonly title: string;
  readonly meta: string;
  readonly state: AgentStatusKind;
  readonly agents: ReadonlyArray<WorkflowAgent>;
  readonly shown: ReadonlyArray<WorkflowAgent>;
  readonly big: boolean;
  readonly open: boolean;
  readonly waitsOn: string | null;
}

/** Compact progress bar summarizing a large folded phase without beads. */
function PhaseFoldSummaryBar({ agents }: { readonly agents: ReadonlyArray<WorkflowAgent> }) {
  const counts = countWorkflowAgents(agents);
  const total = Math.max(1, counts.total);
  const donePct = (counts.done / total) * 100;
  const failedPct = (counts.failed / total) * 100;
  const runningPct = (counts.running / total) * 100;
  return (
    <div className="px-3 pt-2.5 pb-2">
      <div
        role="img"
        aria-label={`${counts.done} of ${agents.length} agents done`}
        data-workflow-phase-progress="true"
        className="flex h-1.5 w-full overflow-hidden rounded-full bg-border"
      >
        {donePct > 0 ? (
          <span className="h-full bg-muted-foreground/60" style={{ width: `${donePct}%` }} />
        ) : null}
        {runningPct > 0 ? (
          <span className="h-full bg-primary-graph" style={{ width: `${runningPct}%` }} />
        ) : null}
        {failedPct > 0 ? (
          <span className="h-full bg-destructive" style={{ width: `${failedPct}%` }} />
        ) : null}
      </div>
    </div>
  );
}

function PhaseAgentRow({
  agent,
  live,
  waitsOn,
  runEnded,
  onOpenAgent,
}: {
  readonly agent: WorkflowAgent;
  readonly live: boolean;
  readonly waitsOn: string | null;
  readonly runEnded: boolean;
  readonly onOpenAgent: (agentId: string) => void;
}) {
  const state = workflowAgentNodeState(agent);
  const sub = workflowAgentSubline(agent, { waitsOn, runEnded });
  const body = (
    <>
      <span className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-[7px]">
          <RowLeadSlot>
            <AgentStatusDot status={state} halo={state === "running"} />
          </RowLeadSlot>
          <span
            className={cn(
              "min-w-0 truncate text-[12.5px] leading-[18px] font-medium",
              state === "queued" ? "font-normal text-muted-foreground" : "text-foreground",
            )}
          >
            {agent.label}
          </span>
        </span>
        {state === "queued" && !runEnded ? (
          <span className="shrink-0 font-mono text-[11px] leading-[18px] text-muted-foreground">
            Queued
          </span>
        ) : (
          <AgentDuration
            agent={agent}
            live={live}
            className="shrink-0 font-mono text-[11px] leading-[18px] text-muted-foreground tabular-nums"
          />
        )}
      </span>
      {sub ? (
        <span
          className={cn(
            "mt-0.5 block truncate pl-[21px] text-[12px] leading-4",
            TONE_CLASS[sub.tone],
          )}
        >
          {sub.text}
        </span>
      ) : null}
    </>
  );

  const rowClass = cn(
    "block w-full min-w-0 px-3 py-2 text-left outline-none focus-ring",
    GROUP_ROW_DIVIDER_CLASS,
  );
  if (!agent.agentId) {
    // Nothing to open yet, but still in the tab order so its name and state
    // are read out like every other agent's.
    return (
      <button
        type="button"
        aria-disabled="true"
        data-workflow-panel-agent={agent.index}
        className={cn(rowClass, "cursor-default")}
      >
        {body}
      </button>
    );
  }
  const agentId = agent.agentId;
  return (
    <button
      type="button"
      data-workflow-panel-agent={agent.index}
      className={cn(rowClass, "transition-colors duration-150 hover:bg-foreground/[0.04]")}
      onClick={() => onOpenAgent(agentId)}
    >
      {body}
    </button>
  );
}

function PhaseGroups({
  run,
  onOpenAgent,
}: {
  readonly run: OrchestrationWorkflowRun;
  readonly onOpenAgent: (agentId: string) => void;
}) {
  const running = run.status === "running";
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const groups = useMemo(() => workflowPhaseGroups(run, Date.now()), [run]);
  const sections = useMemo(
    () =>
      groups.map((group, index): PhaseSection => {
        const key = group.phase ? String(group.phase.index) : "loose";
        const big = group.agents.length > WORKFLOW_PANEL_FAN_LIMIT;
        const open = expanded.has(key);
        const shown = big && !open ? workflowFoldedAgents(group.agents) : group.agents;
        const state = workflowPhaseNodeState(group);
        const previous = index > 0 ? groups[index - 1] : undefined;
        return {
          key,
          // A run with phases gathers its untagged agents last.
          title: group.phase === null && groups.length > 1 ? "Other agents" : group.title,
          meta: workflowPhaseMeta(group),
          state,
          agents: group.agents,
          shown,
          big,
          open,
          waitsOn: state === "queued" && previous ? previous.title : null,
        };
      }),
    [expanded, groups],
  );
  const toggle = (key: string) =>
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  if (run.agents.length === 0) {
    return <p className="px-3 py-6 text-[12px] text-muted-foreground">No agents yet.</p>;
  }
  return (
    <div className="space-y-3.5 px-3 pt-3 pb-4" data-workflow-phases="true">
      {sections.map((section) => (
        <div key={section.key} className="space-y-1.5" data-workflow-phase-row={section.key}>
          <AgentSectionHeading title={section.title} meta={section.meta} />
          <div className="overflow-hidden surface-group">
            {section.big && !section.open ? <PhaseFoldSummaryBar agents={section.agents} /> : null}
            {section.shown.map((agent) => (
              <PhaseAgentRow
                key={agent.index}
                agent={agent}
                live={running}
                waitsOn={section.waitsOn}
                runEnded={!running}
                onOpenAgent={onOpenAgent}
              />
            ))}
            {section.big ? (
              <div className={cn("relative", GROUP_ROW_DIVIDER_CLASS)}>
                <button
                  type="button"
                  className="flex w-full min-w-0 items-center justify-between gap-2 px-3 py-2 text-left text-[12px] leading-4 text-muted-foreground transition-colors duration-150 outline-none hover:bg-foreground/[0.04] hover:text-foreground focus-ring"
                  aria-expanded={section.open}
                  onClick={() => toggle(section.key)}
                >
                  <span>
                    {section.open ? "Show fewer" : `Show all ${section.agents.length} agents`}
                  </span>
                  {section.open ? (
                    <ChevronUpIcon className="size-3 shrink-0" aria-hidden="true" />
                  ) : (
                    <ChevronDownIcon className="size-3 shrink-0" aria-hidden="true" />
                  )}
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ))}
    </div>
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
      <div className="flex min-h-9 shrink-0 items-center gap-1 px-2 pt-1.5">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="shrink-0 gap-0.5 pr-1.5 pl-0.5 text-[12px] font-normal text-muted-foreground hover:text-foreground"
          onClick={onBack}
        >
          <ChevronLeftIcon className="size-3.5 opacity-100" aria-hidden="true" />
          All agents
        </Button>
      </div>
      <div className="shrink-0 px-3 pt-0.5 pb-2.5" data-workflow-agent-identity="true">
        <div className="flex min-w-0 items-center gap-[7px]">
          <RowLeadSlot>
            <AgentStatusDot status={workflowAgentNodeState(agent)} />
          </RowLeadSlot>
          <h3 className="min-w-0 truncate text-[13.5px] leading-5 font-semibold text-foreground">
            {agent.label}
          </h3>
        </div>
        <p className="mt-0.5 text-[12px] leading-4 text-muted-foreground">
          <span className={cn("font-medium", status.className)}>{status.label}</span>
          {agent.model ? ` · ${agent.model}` : null}
          {agent.isolation === "worktree" ? " · own copy of the repo" : null}
        </p>
        {retried ? (
          <p className="mt-0.5 text-[12px] leading-4 text-muted-foreground">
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
        <p className="px-3 py-6 text-[12px] text-muted-foreground">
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
      <div className="shrink-0 px-3 pt-0.5 pb-2.5" data-workflow-identity="true">
        <div className="flex min-w-0 items-center gap-[7px]">
          <RowLeadSlot>
            <WorkflowIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
          </RowLeadSlot>
          <h2 className="min-w-0 truncate text-[14px] leading-5 font-semibold tracking-[-0.01em] text-foreground">
            {title}
          </h2>
        </div>
        {subtitle ? (
          <p className="mt-0.5 line-clamp-2 text-[12px] leading-4 text-muted-foreground">
            {subtitle}
          </p>
        ) : null}
        <p
          className="mt-0.5 text-[12px] leading-4 text-muted-foreground"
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
        <WorkflowPhaseBar run={run} className="mt-2.5" />
        <FactsGroup facts={facts} data-workflow-facts="true" />
      </div>
      <div
        role="tablist"
        aria-label="Workflow views"
        className="flex shrink-0 gap-4 border-b border-border px-3"
      >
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
            <PhaseGroups run={run} onOpenAgent={openAgent} />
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
