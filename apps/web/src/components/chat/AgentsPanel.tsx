import type {
  EnvironmentId,
  OrchestrationWorkflowRun,
  ProviderInstanceId,
  SwarmSnapshot,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  NetworkIcon,
  SquareIcon,
  WorkflowIcon,
  XIcon,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import { RelativeTimeLabel } from "../RelativeTimeLabel";

import type {
  SubagentProgressItem,
  ThreadSubagentHistoryEntry,
  WorkLogEntry,
} from "../../session-logic";
import { useServerProviders } from "../../rpc/serverState";
import { formatElapsedDurationLabel } from "../../timestampFormat";
import { cn } from "~/lib/utils";
import {
  selectAgentsPanelAgent,
  selectAgentsPanelSwarm,
  selectAgentsPanelWorkflow,
  useAgentsPanelWorkEntries,
  useSelectedAgentId,
  useSelectedSwarm,
  useSelectedWorkflow,
} from "../../agentsPanelStore";
import { SwarmPanel, formatSwarmSummaryMeta } from "./SwarmPanel";
import { readSwarmState } from "./swarmClient";
import { WorkflowRunPanel } from "./WorkflowRunPanel";
import {
  formatWorkflowClock,
  formatWorkflowSpan,
  workflowAgentDisplayState,
  workflowLiveLineText,
  workflowRunElapsedMs,
  workflowRunEndWord,
  workflowRunTitle,
} from "./workflowRunView";
import { Button } from "../ui/button";
import { AgentProviderGlyph } from "./ProviderInstanceIcon";
import { SubagentInspector } from "./SubagentInspector";
import { resolveSubagentModelLabel } from "./subagentMeta";
import { deriveSubagentDisplayDetails, type ThreadBackgroundRunItem } from "./threadActivity";
import {
  buildAgentBranches,
  buildAgentsOverview,
  buildEarlierAgentBranches,
  findAgentsPanelSubagent,
  joinAgentsPanelView,
  providerDisplayLabel,
  resolveSubagentProvider,
  type AgentBranchStatus,
  type AgentSubagentBranch,
  type AgentsOverviewEntry,
} from "./agentsPanel.logic";
import {
  layoutSeam,
  layoutStops,
  type SeamRow,
  type StrandNodeState,
} from "./agentsStrandGeometry";
import { StrandArt, useStrandLayout, type MeasuredStrandRow } from "./StrandArt";

const EMPTY_WORK_ENTRIES: ReadonlyArray<WorkLogEntry> = [];
const EMPTY_WORKFLOW_RUNS: ReadonlyArray<OrchestrationWorkflowRun> = [];
const EMPTY_SWARMS: ReadonlyArray<SwarmSnapshot> = [];
const noopStopWorkflow = () => {};
const NO_KEYS: ReadonlySet<string> = new Set();

/** Earlier shows this many rows until it is unfolded. */
const EARLIER_FOLDED_ROWS = 3;
/** Beads under the fold row before the rest become a count. */
const FOLD_BEADS = 14;
/** How long a strand that just tied back keeps its draw-in class. */
const LANDING_MS = 600;

export interface AgentsPanelProps {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  subagents: ReadonlyArray<SubagentProgressItem>;
  /** Background runs already listed above as subagents, keyed by the tool call
   *  that launched them. They are not rendered as rows; they only give the
   *  matching agent row a stop handle. */
  subagentRuns?: ReadonlyMap<string, ThreadBackgroundRunItem> | undefined;
  /** Every agent the thread has run, from its durable activity projection. Keeps
   *  the panel populated (and receipts resolvable) after the turn ends. */
  history?: ReadonlyArray<ThreadSubagentHistoryEntry> | undefined;
  /** Work attributed to spawned children. These rows are intentionally absent
   *  from the main conversation and belong in the selected child's inspector. */
  workEntries?: ReadonlyArray<WorkLogEntry> | undefined;
  /** The instance the thread runs on: the mark on a spawned agent's row when
   *  nothing records which provider runs that agent. */
  providerInstanceId?: ProviderInstanceId | null | undefined;
  /** The thread's provider driver, e.g. `codex`: the glyph's fallback, and the
   *  name the waiting state gives the agent it is waiting on. */
  providerLabel?: string | null | undefined;
  /** Whether a turn is running right now. A turn that has not reached the
   *  provider yet may still start agents, so the panel says it is waiting
   *  instead of saying the thread has never run one. */
  turnInFlight?: boolean;
  /** The thread's latest turn. Workflow runs from it stay under "This turn"
   *  after they finish; older ones file under Earlier. */
  activeTurnId?: TurnId | null | undefined;
  /** When that turn started, for the turn clock on the trunk. */
  turnStartedAt?: string | null | undefined;
  /** Whether the thread's data has loaded. Until it has, an empty roster only
   *  means nothing arrived yet, so the panel claims nothing. */
  hydrated?: boolean;
  /** Working directory, used to resolve file references in agent prose. */
  threadCwd?: string | null | undefined;
  /** Set when the panel renders inside the sidebar's tab strip, which already
   *  carries the window chrome, the panel's name and its dismissal. */
  embedded?: boolean;
  /** False while the Agents tab is kept mounted but hidden in the right panel,
   *  pausing background swarm polling. Defaults to true. */
  visible?: boolean;
  /** The thread's workflow runs: listed here, and opened into WorkflowRunPanel. */
  workflowRuns?: ReadonlyArray<OrchestrationWorkflowRun> | undefined;
  onStopWorkflowRun?: ((taskId: string) => void) | undefined;
  onStopBackgroundRun: (run: ThreadBackgroundRunItem) => void;
  onMessageThroughParent?: ((agentName: string) => void) | undefined;
  onClose?: (() => void) | undefined;
}

/** Only Codex lets the host start a turn on a spawned agent's own thread;
 *  Claude agents can only be reached by the model. Asked of the agent's own
 *  provider, so a Codex agent launched from a Claude thread still qualifies. */
function providerAcceptsSubagentInput(
  item: SubagentProgressItem,
  threadProviderLabel: string | null | undefined,
): boolean {
  const provider = resolveSubagentProvider(item)?.driverKind ?? threadProviderLabel;
  return provider?.trim().toLowerCase().includes("codex") ?? false;
}

function strandState(status: AgentBranchStatus): StrandNodeState {
  return status;
}

function workflowStrandState(run: OrchestrationWorkflowRun): StrandNodeState {
  if (run.status === "running") {
    return "running";
  }
  return run.status === "failed" || run.status === "lost" ? "failed" : "completed";
}

interface InspectorSibling {
  readonly agentThreadId: string;
  readonly name: string;
  readonly state: StrandNodeState;
}

function ConnectedSubagentInspector({
  environmentId,
  threadId,
  item,
  workEntries,
  providerLabel,
  providerInstanceId,
  threadCwd,
  siblings,
  parent,
  onMessageThroughParent,
  onClose,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  item: SubagentProgressItem;
  workEntries: ReadonlyArray<WorkLogEntry> | undefined;
  providerLabel: string | null | undefined;
  providerInstanceId: ProviderInstanceId | null | undefined;
  threadCwd: string | null | undefined;
  siblings: ReadonlyArray<InspectorSibling>;
  parent: { readonly agentThreadId: string; readonly name: string } | null;
  onMessageThroughParent: ((agentName: string) => void) | undefined;
  onClose: () => void;
}) {
  const publishedWorkEntries = useAgentsPanelWorkEntries({
    environmentId,
    threadId,
    enabled: workEntries === undefined,
  });
  const selectedWorkEntries = useMemo(() => {
    const agentThreadId = item.agentThreadId;
    if (!agentThreadId) {
      return EMPTY_WORK_ENTRIES;
    }
    return (workEntries ?? publishedWorkEntries).filter(
      (entry) =>
        entry.sourceAgentThreadId === agentThreadId ||
        // Background tasks the agent started in its own conversation: for
        // Claude the owner spawn call id is the agent's thread id.
        entry.ownerAgentToolUseId === agentThreadId,
    );
  }, [item.agentThreadId, publishedWorkEntries, workEntries]);

  return (
    <SubagentInspector
      environmentId={environmentId}
      threadId={threadId}
      item={item}
      activityEntries={selectedWorkEntries}
      details={deriveSubagentDisplayDetails(item)}
      cwd={threadCwd ?? undefined}
      dismissVariant="back"
      canSendInput={providerAcceptsSubagentInput(item, providerLabel)}
      threadProviderKind={providerLabel}
      threadProviderInstanceId={providerInstanceId}
      siblings={siblings}
      onSelectSibling={selectAgentsPanelAgent}
      parent={parent}
      onOpenParent={selectAgentsPanelAgent}
      onMessageThroughParent={onMessageThroughParent}
      onClose={onClose}
    />
  );
}

/** A row the strand drawing measures. `lane` 0 sits on the trunk itself. */
function strandRowProps(input: {
  readonly key: string;
  readonly kind: SeamRow["kind"];
  readonly lane: number;
  readonly state: StrandNodeState;
  readonly shape?: "round" | "square";
  readonly nodeOffset: number;
}) {
  return {
    "data-strand-row": input.kind,
    "data-strand-key": input.key,
    "data-strand-lane": String(input.lane),
    "data-strand-state": input.state,
    "data-strand-shape": input.shape ?? "round",
    "data-strand-node-offset": String(input.nodeOffset),
  };
}

function seamRowsFromDom(
  rows: ReadonlyArray<MeasuredStrandRow>,
  landed: ReadonlySet<string>,
): ReadonlyArray<SeamRow> {
  return rows.map(({ element, top, height }) => {
    const data = element.dataset;
    const key = data.strandKey ?? "";
    return {
      key,
      kind: (data.strandRow as SeamRow["kind"] | undefined) ?? "agent",
      top,
      height,
      lane: Number(data.strandLane ?? 0),
      state: (data.strandState as StrandNodeState | undefined) ?? "completed",
      shape: data.strandShape === "square" ? "square" : "round",
      nodeOffset: Number(data.strandNodeOffset ?? 15),
      justLanded: landed.has(key),
    };
  });
}

/** A short thread of small nodes under a row: a workflow's agents, or the
 *  agents behind the Earlier fold. */
function BeadStrip({
  states,
  gapsBefore,
  overflow = 0,
}: {
  states: ReadonlyArray<StrandNodeState>;
  gapsBefore?: ReadonlySet<number>;
  overflow?: number;
}) {
  if (states.length === 0) {
    return null;
  }
  const strip = layoutStops({
    states,
    pitch: 9,
    y: 5,
    startX: 3,
    size: "small",
    ...(gapsBefore ? { gapsBefore, gapWidth: 7 } : {}),
  });
  return (
    <span className="flex items-center gap-1.5" data-agents-beads="true">
      <span className="relative block h-2.5 shrink-0" style={{ width: strip.width }}>
        <StrandArt drawing={{ ...strip, height: 10 }} width={strip.width} />
      </span>
      {overflow > 0 ? (
        <span className="font-mono text-[11px] leading-4 text-muted-foreground tabular-nums">
          +{overflow}
        </span>
      ) : null}
    </span>
  );
}

/** The time on a row's right edge, which gives its place to Stop on hover. */
function RowTime({ children, stoppable }: { children: ReactNode; stoppable: boolean }) {
  return (
    <span
      className={cn(
        "shrink-0 font-mono text-[11px] leading-[18px] text-muted-foreground tabular-nums",
        stoppable &&
          "can-hover:group-hover/agent-row:invisible can-hover:group-focus-within/agent-row:invisible",
      )}
      data-agent-row-time="true"
    >
      {children}
    </span>
  );
}

const ROW_BUTTON_CLASS =
  "grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-x-2 py-[7px] pr-3 text-left transition-colors duration-150 hover:bg-foreground/[0.04] focus-ring";

function AgentRow({
  entry,
  modelLabel,
  nowMs,
  threadInstanceId,
  threadDriverKind,
  onOpen,
  onStop,
}: {
  entry: Extract<AgentsOverviewEntry, { kind: "agent" }>;
  modelLabel: string | null;
  nowMs: number;
  threadInstanceId: ProviderInstanceId | null | undefined;
  threadDriverKind: string | null | undefined;
  onOpen: (branch: AgentSubagentBranch) => void;
  onStop: (branch: AgentSubagentBranch) => void;
}) {
  const { branch, lane } = entry;
  const detailId = useId();
  const { item, status } = branch;
  const live = status === "running" || status === "waiting";
  const stoppable = branch.stoppableRun !== null;
  const identity = [modelLabel, item.reasoningEffort?.trim() || null]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  const detail =
    status === "running" || status === "waiting"
      ? (branch.output ?? branch.statusLabel)
      : status === "completed"
        ? (entry.receipt ?? "Reported back")
        : status === "failed"
          ? (entry.receipt ?? branch.statusLabel)
          : "Stopped";
  const background = live && item.isBackgrounded === true ? " · in background" : "";
  const agentProvider = resolveSubagentProvider(item);
  const showGlyph =
    agentProvider !== null || Boolean(threadInstanceId) || Boolean(threadDriverKind?.trim());

  const body = (
    <>
      <span className="flex min-w-0 items-center gap-1.5">
        {showGlyph ? (
          <span className="shrink-0 text-muted-foreground" data-agent-branch-provider="true">
            <AgentProviderGlyph
              agentProvider={agentProvider}
              threadInstanceId={threadInstanceId}
              threadDriverKind={threadDriverKind}
              className="size-3"
            />
          </span>
        ) : null}
        <span className="min-w-0 truncate text-[13px] leading-[18px] font-medium text-foreground">
          {branch.name}
        </span>
      </span>
      <RowTime stoppable={stoppable}>
        {live ? (
          formatElapsedDurationLabel(item.createdAt, nowMs)
        ) : (
          <RelativeTimeLabel at={item.updatedAt} />
        )}
      </RowTime>
      <span
        id={detailId}
        className="col-span-2 block truncate text-[12px] leading-4 text-muted-foreground"
        data-agent-branch-output="true"
      >
        {identity ? <span>{identity} · </span> : null}
        <span
          className={cn(
            status === "running" && "text-foreground",
            status === "waiting" && "text-warning-foreground",
            status === "failed" && "text-destructive-foreground",
          )}
        >
          {detail}
        </span>
        {background}
      </span>
    </>
  );

  return (
    <div
      className="group/agent-row relative"
      data-agent-branch="true"
      data-agent-branch-status={status}
      {...strandRowProps({
        key: entry.key,
        kind: "agent",
        lane,
        state: strandState(status),
        nodeOffset: 16,
      })}
    >
      {branch.transcriptAvailable ? (
        <button
          type="button"
          className={cn(ROW_BUTTON_CLASS, stoppable && "[@media(hover:none)]:pr-16")}
          style={{ paddingLeft: 28 + lane * 16 }}
          aria-label={`Open ${branch.name} transcript`}
          aria-describedby={detailId}
          onClick={() => onOpen(branch)}
        >
          {body}
        </button>
      ) : (
        <div
          className={cn(
            ROW_BUTTON_CLASS,
            "hover:bg-transparent",
            stoppable && "[@media(hover:none)]:pr-16",
          )}
          style={{ paddingLeft: 28 + lane * 16 }}
        >
          {body}
        </div>
      )}
      {stoppable ? (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="absolute top-1 right-1.5 gap-1 text-[12px] text-muted-foreground hover:text-destructive-foreground can-hover:opacity-0 can-hover:group-hover/agent-row:opacity-100 can-hover:group-focus-within/agent-row:opacity-100"
          aria-label={`Stop ${branch.name}`}
          data-agent-branch-stop="true"
          onClick={() => onStop(branch)}
        >
          <SquareIcon className="size-2.5 fill-current" aria-hidden="true" />
          Stop
        </Button>
      ) : null}
    </div>
  );
}

function workflowBeads(run: OrchestrationWorkflowRun): {
  readonly states: ReadonlyArray<StrandNodeState>;
  readonly gapsBefore: ReadonlySet<number>;
} {
  const states: StrandNodeState[] = [];
  const gapsBefore = new Set<number>();
  let lastPhase: number | null | undefined;
  const ordered = run.agents.toSorted(
    (left, right) => (left.phaseIndex ?? -1) - (right.phaseIndex ?? -1),
  );
  for (const agent of ordered) {
    if (states.length > 0 && agent.phaseIndex !== lastPhase) {
      gapsBefore.add(states.length);
    }
    lastPhase = agent.phaseIndex;
    const shown = workflowAgentDisplayState(agent);
    states.push(
      shown === "running"
        ? "running"
        : shown === "retrying"
          ? "retrying"
          : shown === "failed"
            ? "failed"
            : shown === "queued"
              ? "queued"
              : shown === "skipped"
                ? "stopped"
                : "completed",
    );
  }
  return { states, gapsBefore };
}

function WorkflowRow({
  entry,
  nowMs,
  showBeads,
}: {
  entry: Extract<AgentsOverviewEntry, { kind: "workflow" }>;
  nowMs: number;
  showBeads: boolean;
}) {
  const { run } = entry;
  const running = run.status === "running";
  const endWord = workflowRunEndWord(run);
  const beads = useMemo(() => workflowBeads(run), [run]);
  const detailId = useId();
  const failed = run.status === "failed" || run.status === "lost";
  return (
    <div
      className="relative"
      data-agents-panel-workflow-run={run.taskId}
      {...strandRowProps({
        key: entry.key,
        kind: "agent",
        lane: entry.lane,
        state: workflowStrandState(run),
        shape: "square",
        nodeOffset: 16,
      })}
    >
      <button
        type="button"
        className={ROW_BUTTON_CLASS}
        style={{ paddingLeft: 28 + entry.lane * 16 }}
        aria-label={`Open ${workflowRunTitle(run)} workflow`}
        aria-describedby={detailId}
        onClick={() =>
          selectAgentsPanelWorkflow({
            taskId: run.taskId,
            tab: "agents",
            agentId: null,
            saving: false,
          })
        }
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <WorkflowIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate text-[13px] leading-[18px] font-medium text-foreground">
            {workflowRunTitle(run)}
          </span>
        </span>
        <RowTime stoppable={false}>
          {running ? (
            formatWorkflowClock(workflowRunElapsedMs(run, nowMs))
          ) : (
            <RelativeTimeLabel at={run.endedAt ?? run.updatedAt} />
          )}
        </RowTime>
        <span
          id={detailId}
          className="col-span-2 block truncate text-[12px] leading-4 text-muted-foreground"
        >
          <span>Workflow · </span>
          <span
            className={cn(running && "text-foreground", failed && "text-destructive-foreground")}
          >
            {running
              ? workflowLiveLineText(run)
              : `${endWord ?? "Ended"} · ${formatWorkflowSpan(workflowRunElapsedMs(run, nowMs))} · ${run.agents.length} agents`}
          </span>
        </span>
        {showBeads && beads.states.length > 0 ? (
          <span className="col-span-2 mt-1.5 mb-px block">
            <BeadStrip states={beads.states} gapsBefore={beads.gapsBefore} />
          </span>
        ) : null}
      </button>
    </div>
  );
}

/**
 * Serialized on-disk swarm reader for the active thread. Chains the next poll
 * only after the previous request settles, pauses while hidden or stopped, and
 * discards responses from a previous `(environmentId, threadId)`.
 */
function useThreadSwarms(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly visible: boolean;
  readonly turnInFlight: boolean;
  readonly selectedSwarmId: string | null;
  readonly aroundSeq: number | null;
}) {
  const { environmentId, threadId, visible, turnInFlight, selectedSwarmId, aroundSeq } = input;
  const [state, setState] = useState<{
    readonly key: string;
    readonly swarms: ReadonlyArray<SwarmSnapshot>;
  }>({ key: `${environmentId}:${threadId}`, swarms: EMPTY_SWARMS });
  const [refreshNonce, setRefreshNonce] = useState(0);
  const currentKey = `${environmentId}:${threadId}`;
  const swarms = state.key === currentKey ? state.swarms : EMPTY_SWARMS;
  const swarmsRef = useRef(swarms);
  swarmsRef.current = swarms;

  const refresh = useCallback(() => {
    setRefreshNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    let inFlight = false;
    let pendingRerun = false;
    let requestSeq = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const nextPollDelay = (latest: ReadonlyArray<SwarmSnapshot>): number | null => {
      if (latest.some((swarm) => swarm.sessionLive && swarm.activeWorkerCount > 0)) {
        return 2_000;
      }
      if (latest.some((swarm) => swarm.sessionLive)) {
        return selectedSwarmId !== null ? 6_000 : 10_000;
      }
      // Poll while any turn is in flight so a room participant's first swarm is
      // discovered even when the primary thread provider is not Antigravity.
      if (turnInFlight) {
        return 3_000;
      }
      return null;
    };

    const run = async () => {
      clearTimer();
      if (cancelled || (typeof document !== "undefined" && document.visibilityState === "hidden")) {
        return;
      }
      if (inFlight) {
        pendingRerun = true;
        return;
      }
      inFlight = true;
      const mySeq = ++requestSeq;
      let latest = swarmsRef.current;
      try {
        const result = await readSwarmState({
          environmentId,
          threadId,
          ...(aroundSeq !== null && selectedSwarmId !== null
            ? { swarmId: selectedSwarmId, aroundSeq }
            : {}),
        });
        if (cancelled || mySeq !== requestSeq) return;
        if (aroundSeq !== null && selectedSwarmId !== null && swarmsRef.current.length > 1) {
          // Merge the narrowed `aroundSeq` snapshot without dropping other room swarms.
          const updated = result.swarms[0];
          latest = updated
            ? swarmsRef.current.map((entry) =>
                entry.swarmId === updated.swarmId ? updated : entry,
              )
            : swarmsRef.current;
        } else {
          latest = result.swarms;
        }
        setState({ key: currentKey, swarms: latest });
      } catch {
        if (cancelled || mySeq !== requestSeq) return;
      } finally {
        inFlight = false;
      }
      if (cancelled) return;
      if (pendingRerun) {
        pendingRerun = false;
        void run();
        return;
      }
      const delay = nextPollDelay(latest);
      if (delay !== null) {
        timer = setTimeout(() => {
          void run();
        }, delay);
      }
    };

    void run();

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        clearTimer();
        pendingRerun = false;
      } else {
        void run();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      cancelled = true;
      clearTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [
    aroundSeq,
    currentKey,
    environmentId,
    refreshNonce,
    selectedSwarmId,
    threadId,
    turnInFlight,
    visible,
  ]);

  return { swarms, refresh };
}

/** An Antigravity swarm on the turn's line: a square node like a workflow's,
 *  opening its own view. */
function SwarmRow({
  environmentId,
  threadId,
  swarm,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly swarm: SwarmSnapshot;
}) {
  const live = swarm.sessionLive && swarm.activeWorkerCount > 0;
  const title = swarm.title ?? "Swarm";
  const detailId = useId();
  return (
    <div
      className="relative"
      data-agents-panel-swarm={swarm.swarmId}
      {...strandRowProps({
        key: `swarm:${swarm.swarmId}`,
        kind: "agent",
        lane: 1,
        state: live ? "running" : "completed",
        shape: "square",
        nodeOffset: 16,
      })}
    >
      <button
        type="button"
        className={ROW_BUTTON_CLASS}
        style={{ paddingLeft: 44 }}
        aria-label={`Open ${title} swarm`}
        aria-describedby={detailId}
        onClick={() =>
          selectAgentsPanelSwarm({
            environmentId,
            threadId,
            swarmId: swarm.swarmId,
            tab: "overview",
            memberId: null,
            boardMemberFilter: null,
            boardChannelFilter: null,
            highlightSeq: null,
          })
        }
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <NetworkIcon aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
          <span className="min-w-0 truncate text-[13px] leading-[18px] font-medium text-foreground">
            {title}
          </span>
        </span>
        <span />
        <span
          id={detailId}
          className="col-span-2 block truncate text-[12px] leading-4 text-muted-foreground"
        >
          {swarm.sessionLive ? "Swarm · " : "Swarm, last recorded · "}
          <span className={cn(live && "text-foreground")}>{formatSwarmSummaryMeta(swarm)}</span>
        </span>
      </button>
    </div>
  );
}

function HeadingRow({
  rowKey,
  kind = "heading",
  state = "trunk",
  children,
  trailing,
}: {
  rowKey: string;
  kind?: "heading" | "alone";
  state?: StrandNodeState;
  children: ReactNode;
  trailing?: ReactNode;
}) {
  return (
    <div
      className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-2 py-1.5 pr-3 pl-7 select-none"
      {...strandRowProps({ key: rowKey, kind, lane: 0, state, nodeOffset: 15 })}
    >
      {children}
      {trailing ? <span className="shrink-0">{trailing}</span> : <span />}
    </div>
  );
}

export const AgentsPanel = memo(function AgentsPanel({
  environmentId,
  threadId,
  subagents,
  subagentRuns,
  history,
  workEntries,
  providerInstanceId,
  providerLabel,
  turnInFlight = false,
  activeTurnId = null,
  turnStartedAt = null,
  hydrated = true,
  threadCwd,
  embedded = false,
  visible = true,
  workflowRuns = EMPTY_WORKFLOW_RUNS,
  onStopWorkflowRun,
  onStopBackgroundRun,
  onMessageThroughParent,
  onClose,
}: AgentsPanelProps) {
  const selectedAgentId = useSelectedAgentId();
  const selectedWorkflow = useSelectedWorkflow();
  const rawSelectedSwarm = useSelectedSwarm();
  const selectedSwarm =
    rawSelectedSwarm &&
    rawSelectedSwarm.environmentId === environmentId &&
    rawSelectedSwarm.threadId === threadId
      ? rawSelectedSwarm
      : null;
  const selectedRun = selectedWorkflow
    ? workflowRuns.find((run) => run.taskId === selectedWorkflow.taskId)
    : undefined;
  const { swarms, refresh: refreshSwarms } = useThreadSwarms({
    environmentId,
    threadId,
    visible,
    turnInFlight,
    selectedSwarmId: selectedSwarm?.swarmId ?? null,
    aroundSeq: selectedSwarm?.highlightSeq ?? null,
  });
  const selectedSwarmSnapshot = selectedSwarm
    ? swarms.find((entry) => entry.swarmId === selectedSwarm.swarmId)
    : undefined;
  const providers = useServerProviders();

  const anyLive =
    turnInFlight ||
    subagents.some((item) => item.status !== "completed" && item.status !== "failed") ||
    workflowRuns.some((run) => run.status === "running");
  // Live rows count up by the second; settled ones say how long ago, by the minute.
  const nowMs = useRelativeTimeTick(anyLive ? 1_000 : 60_000);
  // The roster's order and shape need no clock: rows read `nowMs` themselves.
  const branches = useMemo(
    () => buildAgentBranches({ subagents, subagentRuns }),
    [subagentRuns, subagents],
  );
  const earlierBranches = useMemo(
    () => buildEarlierAgentBranches({ subagents, history }),
    [history, subagents],
  );
  const view = useMemo(
    () => joinAgentsPanelView(branches, earlierBranches),
    [branches, earlierBranches],
  );
  const overview = useMemo(
    () =>
      buildAgentsOverview({
        branches,
        earlier: earlierBranches,
        history,
        workflowRuns,
        activeTurnId,
      }),
    [activeTurnId, branches, earlierBranches, history, workflowRuns],
  );
  const selectedSubagent = findAgentsPanelSubagent(view, selectedAgentId);

  // An agent that reports back while the panel watches ties its strand home
  // once. Seen only through a status change between renders, never on first
  // paint; derived here rather than in an effect so the drawing and the row
  // change in the same frame.
  const [statusMemo, setStatusMemo] = useState<{
    readonly branches: ReadonlyArray<AgentSubagentBranch>;
    readonly landed: ReadonlySet<string>;
  }>(() => ({ branches, landed: NO_KEYS }));
  if (statusMemo.branches !== branches) {
    const previous = new Map(statusMemo.branches.map((branch) => [branch.key, branch.status]));
    const justLanded = branches
      .filter(
        (branch) =>
          branch.status === "completed" &&
          (previous.get(branch.key) === "running" || previous.get(branch.key) === "waiting"),
      )
      .map((branch) => branch.key);
    setStatusMemo({
      branches,
      landed: justLanded.length > 0 ? new Set(justLanded) : statusMemo.landed,
    });
  }
  const landed = statusMemo.landed;
  useEffect(() => {
    if (landed.size === 0) {
      return;
    }
    const timer = setTimeout(
      () => setStatusMemo((memo) => ({ ...memo, landed: NO_KEYS })),
      LANDING_MS,
    );
    return () => clearTimeout(timer);
  }, [landed]);

  const [earlierOpen, setEarlierOpen] = useState(false);
  // Opening a folded Earlier agent (from a receipt in the chat) unfolds Earlier,
  // so Back lands on its row rather than on a fold that hides it.
  const [revealedAgentId, setRevealedAgentId] = useState<string | null>(null);
  if (selectedAgentId !== null && selectedAgentId !== revealedAgentId) {
    const index = overview.earlier.findIndex(
      (entry) => entry.kind === "agent" && entry.branch.item.agentThreadId === selectedAgentId,
    );
    if (index >= EARLIER_FOLDED_ROWS) {
      setRevealedAgentId(selectedAgentId);
      setEarlierOpen(true);
    }
  }

  const handleOpen = useCallback((branch: AgentSubagentBranch) => {
    if (branch.item.agentThreadId) {
      selectAgentsPanelAgent(branch.item.agentThreadId);
    }
  }, []);
  const handleStop = useCallback(
    (branch: AgentSubagentBranch) => {
      if (branch.stoppableRun) {
        onStopBackgroundRun(branch.stoppableRun);
      }
    },
    [onStopBackgroundRun],
  );
  const handleBack = useCallback(() => {
    selectAgentsPanelAgent(null);
  }, []);

  const listRef = useRef<HTMLDivElement>(null);
  const shownEarlier = earlierOpen
    ? overview.earlier
    : overview.earlier.slice(0, EARLIER_FOLDED_ROWS);
  const hiddenEarlier = overview.earlier.slice(shownEarlier.length);
  const turnEntries = overview.turn;
  const structureKey = [
    ...turnEntries.map((entry) => `${entry.key}:${entry.lane}:${entryState(entry)}`),
    "|",
    ...shownEarlier.map((entry) => `${entry.key}:${entryState(entry)}`),
    hiddenEarlier.length,
    turnInFlight ? "live" : "idle",
    // The list unmounts while a drill-in covers it; coming back must measure.
    selectedSubagent !== null || selectedRun !== undefined || selectedSwarmSnapshot !== undefined
      ? "covered"
      : "shown",
    ...swarms.map(
      (swarm) => `swarm:${swarm.swarmId}:${swarm.sessionLive && swarm.activeWorkerCount > 0}`,
    ),
    [...landed].join(","),
  ].join(" ");
  const strands = useStrandLayout(listRef, structureKey, (rows) =>
    layoutSeam(seamRowsFromDom(rows, landed)),
  );

  const inspectorSiblings = useMemo((): ReadonlyArray<InspectorSibling> => {
    const inTurn = turnEntries.some(
      (entry) =>
        entry.kind === "agent" &&
        selectedSubagent !== null &&
        entry.branch.item.agentThreadId === selectedSubagent.agentThreadId,
    );
    if (!inTurn) {
      return [];
    }
    return turnEntries.flatMap((entry) =>
      entry.kind === "agent" && entry.branch.item.agentThreadId
        ? [
            {
              agentThreadId: entry.branch.item.agentThreadId,
              name: entry.branch.name,
              state: strandState(entry.branch.status),
            },
          ]
        : [],
    );
  }, [selectedSubagent, turnEntries]);
  const inspectorParent = useMemo(() => {
    const parentPath = selectedSubagent?.parentAgentPath?.trim();
    if (!selectedSubagent || !parentPath) {
      return null;
    }
    const parent = [...branches, ...earlierBranches].find(
      (branch) =>
        branch.item.agentPath?.trim() === parentPath &&
        branch.item.turnId === selectedSubagent.turnId &&
        branch.item.agentThreadId !== null,
    );
    return parent?.item.agentThreadId
      ? { agentThreadId: parent.item.agentThreadId, name: parent.name }
      : null;
  }, [branches, earlierBranches, selectedSubagent]);

  if (selectedSwarm && selectedSwarmSnapshot) {
    return (
      <div
        className={cn("flex h-full w-full min-h-0 flex-col bg-rail", !embedded && "drag-region")}
        data-agents-panel="swarm-drill-in"
      >
        <SwarmPanel
          key={selectedSwarmSnapshot.swarmId}
          environmentId={environmentId}
          threadId={threadId}
          swarm={selectedSwarmSnapshot}
          selection={selectedSwarm}
          cwd={threadCwd ?? undefined}
          visible={visible}
          onBack={() => selectAgentsPanelSwarm(null)}
          onRefresh={refreshSwarms}
        />
      </div>
    );
  }

  // A workflow run takes the whole panel too: its header carries its name,
  // Stop, and the way back to the list.
  if (selectedWorkflow && selectedRun) {
    return (
      <div
        className={cn("flex h-full min-h-0 flex-col bg-rail", !embedded && "drag-region")}
        data-agents-panel="workflow-drill-in"
      >
        <WorkflowRunPanel
          key={selectedRun.taskId}
          environmentId={environmentId}
          threadId={threadId}
          run={selectedRun}
          selection={selectedWorkflow}
          cwd={threadCwd ?? undefined}
          onBack={() => selectAgentsPanelWorkflow(null)}
          onStop={onStopWorkflowRun ?? noopStopWorkflow}
        />
      </div>
    );
  }

  // A drill-in takes the whole panel: the inspector's own header carries the
  // agent's name and the way back.
  if (selectedSubagent) {
    return (
      <div
        className={cn("flex h-full min-h-0 flex-col bg-rail", !embedded && "drag-region")}
        data-agents-panel="drill-in"
      >
        <ConnectedSubagentInspector
          key={selectedSubagent.id}
          environmentId={environmentId}
          threadId={threadId}
          item={selectedSubagent}
          workEntries={workEntries}
          providerLabel={providerLabel}
          providerInstanceId={providerInstanceId}
          threadCwd={threadCwd}
          siblings={inspectorSiblings}
          parent={inspectorParent}
          onMessageThroughParent={onMessageThroughParent}
          onClose={handleBack}
        />
      </div>
    );
  }

  const firstWaiting = turnEntries.find(
    (entry) => entry.kind === "agent" && entry.branch.status === "waiting",
  );
  const openWaiting = () => {
    if (firstWaiting?.kind !== "agent") {
      return;
    }
    if (firstWaiting.branch.item.agentThreadId) {
      handleOpen(firstWaiting.branch);
      return;
    }
    const row = listRef.current?.querySelector<HTMLElement>(
      `[data-strand-key="${CSS.escape(firstWaiting.key)}"]`,
    );
    row?.scrollIntoView({ block: "nearest" });
    row?.focus();
  };
  const turnClock =
    turnInFlight && turnStartedAt
      ? formatWorkflowClock(Math.max(0, nowMs - Date.parse(turnStartedAt)))
      : null;
  const modelLabelFor = (item: SubagentProgressItem) =>
    resolveSubagentModelLabel(providers, item.model);
  const waitingOn = providerDisplayLabel(providerLabel);
  const showTurn = turnEntries.length > 0 || swarms.length > 0 || turnInFlight;
  const neverRan = !overview.hasAny && swarms.length === 0 && !turnInFlight;

  return (
    <section
      className="flex h-full w-full min-h-0 flex-col bg-rail"
      aria-label="Agents"
      data-agents-panel="tree"
    >
      {embedded ? null : (
        <div className="drag-region shrink-0 border-b border-border">
          <div className="flex h-12 items-center gap-2 px-4 py-2 wco:min-h-[env(titlebar-area-height)] wco:pr-[calc(100vw-env(titlebar-area-width)-env(titlebar-area-x)+1em)]">
            <h2 className="min-w-0 truncate text-[13px] font-semibold text-foreground">Agents</h2>
            {onClose ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="-mr-1 ml-auto shrink-0"
                aria-label="Close panel"
                onClick={onClose}
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {neverRan ? (
          hydrated ? (
            <div
              className="relative px-4 pt-[22px] pb-6 pl-8"
              data-agents-panel-empty="true"
              data-agents-panel-empty-state="never-ran"
            >
              <svg
                aria-hidden="true"
                className="absolute top-[22px] left-[9px] overflow-visible"
                width={10}
                height={18}
              >
                <circle
                  cx={5}
                  cy={9}
                  r={4}
                  className="fill-none stroke-(--agent-line) [stroke-width:2px]"
                />
              </svg>
              <h3 className="text-[13px] leading-[18px] font-semibold text-foreground">
                No agents on this thread yet
              </h3>
              <p className="mt-1 max-w-[34ch] text-[12px] leading-[17px] text-muted-foreground">
                When an agent starts subagents or a workflow, each one branches off here and ties
                back in when its result lands.
              </p>
            </div>
          ) : null
        ) : (
          <div ref={listRef} className="relative pt-1 pb-2.5" data-agents-panel-list="true">
            {showTurn ? (
              turnEntries.length === 0 && swarms.length === 0 ? (
                <HeadingRow
                  rowKey="turn"
                  kind="alone"
                  state="running"
                  trailing={<TurnClock clock={turnClock} />}
                >
                  <span
                    className="min-w-0"
                    data-agents-panel-empty="true"
                    data-agents-panel-empty-state="waiting"
                  >
                    <span className="block text-[12px] leading-[18px] font-semibold text-muted-foreground">
                      This turn
                    </span>
                    <span className="block text-[12px] leading-4 text-muted-foreground">
                      {waitingOn
                        ? `Waiting on ${waitingOn}. Agents and workflows it starts branch off here.`
                        : "Waiting on the turn. Agents and workflows it starts branch off here."}
                    </span>
                  </span>
                </HeadingRow>
              ) : (
                <HeadingRow rowKey="turn" trailing={<TurnClock clock={turnClock} />}>
                  <span
                    className="min-w-0 truncate text-[12px] leading-[18px] font-semibold text-muted-foreground"
                    data-agents-panel-summary="true"
                  >
                    {turnInFlight ? "This turn" : "Last turn"}
                    {overview.runningCount > 0 ? (
                      <span className="font-normal"> · {overview.runningCount} running</span>
                    ) : null}
                    {overview.waitingCount > 0 ? (
                      <>
                        <span className="font-normal"> · </span>
                        <button
                          type="button"
                          className="rounded-sm font-medium text-warning-foreground hover:underline focus-ring"
                          onClick={openWaiting}
                          data-agents-panel-needs-you="true"
                        >
                          {overview.waitingCount} needs you
                        </button>
                      </>
                    ) : null}
                  </span>
                </HeadingRow>
              )
            ) : null}
            {swarms.map((swarm) => (
              <SwarmRow
                key={swarm.swarmId}
                environmentId={environmentId}
                threadId={threadId}
                swarm={swarm}
              />
            ))}
            {turnEntries.map((entry) =>
              entry.kind === "agent" ? (
                <AgentRow
                  key={entry.key}
                  entry={entry}
                  modelLabel={modelLabelFor(entry.branch.item)}
                  nowMs={nowMs}
                  threadInstanceId={providerInstanceId}
                  threadDriverKind={providerLabel}
                  onOpen={handleOpen}
                  onStop={handleStop}
                />
              ) : (
                <WorkflowRow key={entry.key} entry={entry} nowMs={nowMs} showBeads />
              ),
            )}
            {overview.earlier.length > 0 ? (
              <>
                {showTurn ? <div className="h-2.5" aria-hidden="true" /> : null}
                <HeadingRow rowKey="earlier">
                  <span
                    className="truncate text-[12px] leading-[18px] font-semibold text-muted-foreground"
                    data-agents-panel-earlier="true"
                  >
                    Earlier
                    <span className="font-normal"> · {earlierCountLabel(overview.earlier)}</span>
                  </span>
                </HeadingRow>
                {shownEarlier.map((entry) =>
                  entry.kind === "agent" ? (
                    <AgentRow
                      key={entry.key}
                      entry={entry}
                      modelLabel={modelLabelFor(entry.branch.item)}
                      nowMs={nowMs}
                      threadInstanceId={providerInstanceId}
                      threadDriverKind={providerLabel}
                      onOpen={handleOpen}
                      onStop={handleStop}
                    />
                  ) : (
                    <WorkflowRow key={entry.key} entry={entry} nowMs={nowMs} showBeads={false} />
                  ),
                )}
                {overview.earlier.length > EARLIER_FOLDED_ROWS ? (
                  <div
                    className="relative"
                    {...strandRowProps({
                      key: "fold",
                      kind: "fold",
                      lane: 0,
                      state: "dot",
                      nodeOffset: 14,
                    })}
                  >
                    <button
                      type="button"
                      className="flex w-full min-w-0 items-center justify-between gap-2 py-1.5 pr-3 pl-7 text-left text-[12px] leading-4 text-muted-foreground transition-colors duration-150 hover:text-foreground focus-ring"
                      aria-expanded={earlierOpen}
                      onClick={() => setEarlierOpen((open) => !open)}
                      data-agents-panel-fold="true"
                    >
                      <span className="flex items-center gap-1.5">
                        {earlierOpen ? (
                          <ChevronUpIcon className="size-3" aria-hidden="true" />
                        ) : (
                          <ChevronDownIcon className="size-3" aria-hidden="true" />
                        )}
                        {earlierOpen ? "Show fewer" : `Show ${hiddenEarlier.length} more`}
                      </span>
                      {earlierOpen ? null : (
                        <BeadStrip
                          states={hiddenEarlier
                            .slice(0, FOLD_BEADS)
                            .map((entry) => entryState(entry))}
                          overflow={Math.max(0, hiddenEarlier.length - FOLD_BEADS)}
                        />
                      )}
                    </button>
                  </div>
                ) : null}
              </>
            ) : null}
            <StrandArt drawing={strands.drawing} width={strands.width} />
          </div>
        )}
      </div>
    </section>
  );
});

function entryState(entry: AgentsOverviewEntry): StrandNodeState {
  return entry.kind === "agent" ? strandState(entry.branch.status) : workflowStrandState(entry.run);
}

/** `14 agents`, or just the count when workflow runs are among them. */
function earlierCountLabel(entries: ReadonlyArray<AgentsOverviewEntry>): string {
  if (entries.every((entry) => entry.kind === "agent")) {
    return `${entries.length} ${entries.length === 1 ? "agent" : "agents"}`;
  }
  return String(entries.length);
}

function TurnClock({ clock }: { clock: string | null }) {
  if (clock === null) {
    return null;
  }
  return (
    <span
      className="font-mono text-[11px] leading-[18px] text-muted-foreground tabular-nums"
      data-agents-panel-clock="true"
    >
      {clock}
    </span>
  );
}
