import type {
  EnvironmentId,
  OrchestrationWorkflowRun,
  ProviderInstanceId,
  SwarmSnapshot,
  ThreadId,
} from "@threadlines/contracts";
import { ChevronRightIcon, NetworkIcon, WorkflowIcon, XIcon } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import { RelativeTimeLabel } from "../RelativeTimeLabel";

import type {
  SubagentProgressItem,
  ThreadSubagentHistoryEntry,
  WorkLogEntry,
} from "../../session-logic";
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
  formatWorkflowSpan,
  workflowLiveLineText,
  workflowRunElapsedMs,
  workflowRunEndWord,
  workflowRunTitle,
} from "./workflowRunView";
import { Button } from "../ui/button";
import { LiveNode, SectionLabel } from "../ui/threadline";
import { AgentProviderGlyph } from "./ProviderInstanceIcon";
import { SubagentInspector } from "./SubagentInspector";
import { deriveSubagentDisplayDetails, type ThreadBackgroundRunItem } from "./threadActivity";
import {
  buildAgentBranches,
  buildEarlierAgentBranches,
  findAgentsPanelSubagent,
  formatAgentsHeaderMeta,
  formatAgentsPanelSummary,
  hasRunningAgentActivity,
  joinAgentsPanelView,
  resolveSubagentProvider,
  type AgentBranch,
  type AgentBranchStatus,
} from "./agentsPanel.logic";

const EMPTY_WORK_ENTRIES: ReadonlyArray<WorkLogEntry> = [];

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
  /** Drives the trunk hue and the provenance chip, e.g. `codex`; the glyph's
   *  fallback when the instance has no icon of its own. */
  providerLabel?: string | null | undefined;
  /** Whether a turn is running right now. Only changes the empty state: a turn
   *  that has not reached the provider yet may still spawn agents, so the panel
   *  says it is waiting instead of saying the thread has never run one. */
  turnInFlight?: boolean;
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
 *  Claude agents can only be reached by the model. */
function providerAcceptsSubagentInput(providerLabel: string | null | undefined): boolean {
  return providerLabel?.trim().toLowerCase().includes("codex") ?? false;
}

function ConnectedSubagentInspector({
  environmentId,
  threadId,
  item,
  workEntries,
  providerLabel,
  threadCwd,
  onMessageThroughParent,
  onClose,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  item: SubagentProgressItem;
  workEntries: ReadonlyArray<WorkLogEntry> | undefined;
  providerLabel: string | null | undefined;
  threadCwd: string | null | undefined;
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
      canSendInput={providerAcceptsSubagentInput(providerLabel)}
      onMessageThroughParent={onMessageThroughParent}
      onClose={onClose}
    />
  );
}

/** The trunk takes the provider's own hue so the panel reads as that
 *  provider's work; anything else falls back to the hairline colour. */
function trunkColor(providerLabel: string | null | undefined): string {
  const provider = providerLabel?.trim().toLowerCase();
  if (provider?.includes("claude")) {
    return "var(--provider-claude)";
  }
  if (provider?.includes("codex")) {
    return "var(--provider-codex)";
  }
  if (provider?.includes("grok")) {
    return "var(--provider-grok)";
  }
  // Whole word only: "pi" is inside too many other names.
  if (provider === "pi") {
    return "var(--provider-pi)";
  }
  if (provider?.includes("muse")) {
    return "var(--provider-muse)";
  }
  if (provider?.includes("opencode")) {
    return "var(--provider-opencode)";
  }
  // A word of its own, so a name like "Firefox" stays out.
  if (provider !== undefined && /(^|\W)fx(\W|$)/u.test(provider)) {
    return "var(--provider-fx)";
  }
  if (provider?.includes("antigravity")) {
    return "var(--provider-antigravity)";
  }
  return "var(--border)";
}

const TRUNK_STYLE: CSSProperties = {
  background:
    "linear-gradient(to bottom, color-mix(in oklab, var(--agents-trunk) 38%, transparent), color-mix(in oklab, var(--agents-trunk) 10%, transparent) 72%, transparent)",
};

const ARM_STYLE: CSSProperties = {
  background: "color-mix(in oklab, var(--agents-trunk) 26%, transparent)",
};

function BranchNode({ status }: { status: AgentBranchStatus }) {
  if (status === "running") {
    return <LiveNode className="size-2" />;
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        "block size-2 shrink-0 rounded-full",
        status === "waiting" && "bg-amber-500",
        status === "failed" && "bg-destructive",
        status === "stopped" && "bg-muted-foreground/35",
        status === "completed" && "bg-muted-foreground/35",
      )}
    />
  );
}

/**
 * Live work branches off a trunk; finished work is filed away flat.
 *
 * `branch` draws the tree: the trunk down the panel's left, an arm out to each
 * row, content on a 20px gutter. `flat` drops all of it and uses the left
 * sidebar's row language instead -- content on the panel's 12px gutter, the time
 * on the row's own right edge -- because a settled agent is a record, and a
 * record does not need to show what it hangs off.
 */
type BranchRowVariant = "branch" | "flat";

/** A row that opens something says so at its right edge, on hover and focus
 *  only. The column is always reserved, so nothing shifts when it appears. */
function RowDisclosure({ visible }: { visible: boolean }) {
  return (
    <span className="flex w-3 shrink-0 items-center justify-end self-center">
      {visible ? (
        <ChevronRightIcon
          aria-hidden="true"
          className="size-3 text-muted-foreground/0 transition-colors group-hover/agent-row:text-muted-foreground/45 group-focus-visible/agent-row:text-muted-foreground/45"
          data-agent-branch-disclosure="true"
        />
      ) : null}
    </span>
  );
}

function BranchRow({
  branch,
  variant,
  threadInstanceId,
  threadDriverKind,
  onSelect,
  onStop,
}: {
  branch: AgentBranch;
  variant: BranchRowVariant;
  /** The thread's provider: the mark ahead of an agent's name when nothing
   *  records which provider runs it. No provider at all draws no mark. */
  threadInstanceId: ProviderInstanceId | null | undefined;
  threadDriverKind: string | null | undefined;
  onSelect: (branch: AgentBranch) => void;
  onStop: (branch: AgentBranch) => void;
}) {
  const interactive = branch.transcriptAvailable;
  const meta = branch.meta.join(" · ");
  const ariaLabel = `Open ${branch.name} transcript`;

  // An agent the provider launched as a background shell command borrows a
  // stop arm from the run it is — the same control the activity chip offers.
  const canStop = branch.stoppableRun !== null;
  const flat = variant === "flat";
  // Flat rows carry no trunk to hang a status dot off, and a filed-away agent
  // that simply finished has nothing to say with one. Anything else does.
  const showNode = !flat || branch.status !== "completed";
  const agentProvider = resolveSubagentProvider(branch.item);
  const showProvider =
    agentProvider !== null || Boolean(threadInstanceId) || Boolean(threadDriverKind?.trim());

  const body = (
    <>
      {showNode ? (
        <span
          className={cn("flex shrink-0 items-center", flat ? "mt-1" : "mt-1.5")}
          data-agent-branch-node="true"
        >
          <BranchNode status={branch.status} />
        </span>
      ) : null}
      <span className="min-w-0">
        {/* The name owns its line. `model · effort · tokens` used to sit beside
            it on a 45% leash, which at 330px meant the panel's most answerable
            question -- which model, how hard, how long ago -- was the one thing
            always cut off. It gets the full width underneath instead, paid for
            out of the row's vertical padding rather than its height. */}
        <span className={cn("flex min-w-0 items-baseline gap-2", canStop && "pr-9")}>
          {showProvider ? (
            <span
              className="translate-y-px shrink-0 text-muted-foreground/70"
              data-agent-branch-provider="true"
            >
              <AgentProviderGlyph
                agentProvider={agentProvider}
                threadInstanceId={threadInstanceId}
                threadDriverKind={threadDriverKind}
                className="size-3"
              />
            </span>
          ) : null}
          <span className="min-w-0 flex-1 truncate text-[13px] leading-5 font-medium text-foreground/90">
            {branch.name}
          </span>
          {branch.tag ? (
            <span
              className="shrink-0 font-mono text-[10px] leading-4 text-muted-foreground/50"
              data-agent-branch-tag="true"
            >
              {branch.tag}
            </span>
          ) : null}
          {/* Where a left thread row puts its time: end of the title line, mono,
              right-aligned. Only a settled row has one to put there. */}
          {branch.timeAt ? (
            <span
              className="shrink-0 font-mono text-[11px] leading-4 text-muted-foreground/45 tabular-nums"
              data-agent-branch-time="true"
            >
              <RelativeTimeLabel at={branch.timeAt} />
            </span>
          ) : null}
        </span>
        {meta ? (
          <span
            className="block truncate font-mono text-[11px] leading-4 text-muted-foreground/55 tabular-nums"
            data-agent-branch-meta="true"
            title={meta}
          >
            {meta}
          </span>
        ) : null}
        {/* One prose line, not two. What the agent was asked to do mostly
            restated its own name, so it moved to the row's tooltip and to the
            drill-in, leaving the line for the thing that changes: the step it is
            on, or the result it came back with. */}
        {branch.output ? (
          <span
            className={cn(
              "block truncate text-[11px] leading-4",
              branch.status === "running" ? "text-primary-readable/75" : "text-muted-foreground/55",
            )}
            data-agent-branch-output="true"
            title={branch.output}
          >
            {branch.output}
          </span>
        ) : null}
      </span>
      <RowDisclosure visible={interactive} />
    </>
  );

  const rowClassName = cn(
    "group/agent-row grid w-full items-start gap-2 py-1.5 pr-3 text-left",
    showNode ? "grid-cols-[auto_minmax(0,1fr)_auto]" : "grid-cols-[minmax(0,1fr)_auto]",
    flat
      ? // Everything else on the panel starts here, and so does a filed row.
        "pl-3"
      : // Narrow enough that the tree costs one glyph's width, wide enough that
        // the arm still reads as an arm.
        "gap-x-2.5 pl-[calc(1.25rem+var(--branch-indent))]",
  );
  // What the agent was asked to do, kept hoverable now that it is off the row.
  const rowTitle = branch.task ?? undefined;

  return (
    <li
      className="relative"
      style={{ ["--branch-indent"]: `${branch.depth * 12}px` } as CSSProperties}
      data-agent-branch="true"
      data-agent-branch-kind={branch.kind}
      data-agent-branch-status={branch.status}
      data-agent-branch-variant={variant}
    >
      {/* Centred on the node rather than measured to it: the node sits one line
          height into the row (py-1.5 + half of the name's leading-5), so the arm
          stays level with it whichever way the arm's own thickness goes. */}
      {flat ? null : (
        <span
          aria-hidden="true"
          data-agent-branch-arm="true"
          className="pointer-events-none absolute top-4 left-2.5 h-0.5 w-[calc(0.625rem+var(--branch-indent))] -translate-y-1/2 rounded-full"
          style={ARM_STYLE}
        />
      )}
      {interactive ? (
        <button
          type="button"
          className={cn(rowClassName, "transition-colors hover:bg-foreground/[0.03] focus-ring")}
          aria-label={ariaLabel}
          title={rowTitle}
          onClick={() => onSelect(branch)}
        >
          {body}
        </button>
      ) : (
        <div className={rowClassName} title={rowTitle}>
          {body}
        </div>
      )}
      {canStop ? (
        <button
          type="button"
          className="absolute top-1.5 right-2 rounded-[var(--app-radius-badge)] px-1.5 py-0.5 font-mono text-[10px] leading-4 text-muted-foreground/55 transition-colors hover:text-destructive focus-ring"
          aria-label={`Stop ${branch.name}`}
          data-agent-branch-stop="true"
          onClick={() => onStop(branch)}
        >
          stop
        </button>
      ) : null}
    </li>
  );
}

const EMPTY_WORKFLOW_RUNS: ReadonlyArray<OrchestrationWorkflowRun> = [];
const EMPTY_SWARMS: ReadonlyArray<SwarmSnapshot> = [];
const noopStopWorkflow = () => {};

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

function SwarmsList({
  environmentId,
  threadId,
  swarms,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly swarms: ReadonlyArray<SwarmSnapshot>;
}) {
  if (swarms.length === 0) return null;
  return (
    <section aria-label="Swarm" data-agents-panel-swarms="true">
      <SectionLabel className="px-3 py-1.5" tick={false}>
        {swarms.length === 1 ? "Swarm" : "Swarms"}
      </SectionLabel>
      <ul className="divide-y divide-border/40 border-y border-border/40">
        {swarms.map((swarm) => {
          const live = swarm.sessionLive && swarm.activeWorkerCount > 0;
          const title = swarm.title ?? "Swarm";
          const meta = formatSwarmSummaryMeta(swarm);
          return (
            <li key={swarm.swarmId}>
              <button
                type="button"
                className="group/agent-row grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2 py-1.5 pr-3 pl-3 text-left outline-none hover:bg-foreground/[0.03] focus-ring"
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
                data-agents-panel-swarm={swarm.swarmId}
              >
                <NetworkIcon
                  aria-hidden="true"
                  className={cn(
                    "mt-0.5 size-3.5",
                    live ? "text-primary-readable" : "text-muted-foreground",
                  )}
                />
                <span className="min-w-0">
                  <span className="flex min-w-0 items-baseline gap-1.5">
                    <span className="min-w-0 truncate text-[13px] leading-5 font-medium text-foreground/90">
                      {title}
                    </span>
                    {!swarm.sessionLive ? (
                      <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                        last recorded
                      </span>
                    ) : null}
                  </span>
                  <span className="block truncate font-mono text-[11px] leading-4 text-muted-foreground tabular-nums">
                    {meta}
                  </span>
                </span>
                <ChevronRightIcon
                  aria-hidden="true"
                  className="mt-1 size-3 text-muted-foreground/40 group-hover/agent-row:text-muted-foreground"
                />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * The thread's workflow runs, newest first: the ones still going, then the
 * ones that ended (its past runs). A row opens the run's own view.
 */
function WorkflowRunsList({ runs }: { runs: ReadonlyArray<OrchestrationWorkflowRun> }) {
  if (runs.length === 0) return null;
  const ordered = runs
    .toReversed()
    .toSorted(
      (left, right) => Number(right.status === "running") - Number(left.status === "running"),
    );
  return (
    <section aria-label="Workflows" data-agents-panel-workflows="true">
      <SectionLabel className="px-3 py-1.5" tick={false}>
        Workflows
      </SectionLabel>
      <ul className="divide-y divide-border/40 border-y border-border/40">
        {ordered.map((run) => {
          const running = run.status === "running";
          const endWord = workflowRunEndWord(run);
          return (
            <li key={run.taskId}>
              <button
                type="button"
                className="group/agent-row grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2 py-1.5 pr-3 pl-3 text-left outline-none focus-ring hover:bg-foreground/[0.03]"
                onClick={() =>
                  selectAgentsPanelWorkflow({
                    taskId: run.taskId,
                    tab: "agents",
                    agentId: null,
                    saving: false,
                  })
                }
                data-agents-panel-workflow-run={run.taskId}
              >
                <WorkflowIcon
                  aria-hidden="true"
                  className={cn(
                    "mt-0.5 size-3.5",
                    running ? "text-primary-readable" : "text-muted-foreground",
                  )}
                />
                <span className="min-w-0">
                  <span className="block truncate text-[13px] leading-5 font-medium text-foreground/90">
                    {workflowRunTitle(run)}
                  </span>
                  <span className="block truncate font-mono text-[11px] leading-4 text-muted-foreground tabular-nums">
                    {running
                      ? workflowLiveLineText(run)
                      : `${endWord} · ${formatWorkflowSpan(workflowRunElapsedMs(run, Date.now()))} · ${run.agents.length} agents`}
                  </span>
                </span>
                <ChevronRightIcon
                  aria-hidden="true"
                  className="mt-1 size-3 text-muted-foreground/40 group-hover/agent-row:text-muted-foreground"
                />
              </button>
            </li>
          );
        })}
      </ul>
    </section>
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

  const anyRunning = hasRunningAgentActivity({ subagents });
  // A live agent's time counts up by the second; a settled one's says how
  // long ago, by the minute.
  const nowMs = useRelativeTimeTick(anyRunning ? 1_000 : 60_000);
  // Built in two halves so the clock rebuilds only the live one; history rows
  // keep their ages current themselves.
  const current = useMemo(
    () => buildAgentBranches({ subagents, subagentRuns, nowMs }),
    [nowMs, subagentRuns, subagents],
  );
  const earlier = useMemo(
    () => buildEarlierAgentBranches({ subagents, history }),
    [history, subagents],
  );
  const view = useMemo(() => joinAgentsPanelView(current, earlier), [current, earlier]);
  const headerMeta = useMemo(
    () => formatAgentsHeaderMeta({ subagents, nowMs }),
    [nowMs, subagents],
  );
  const headerSummary = useMemo(
    () => formatAgentsPanelSummary(view, providerLabel),
    [providerLabel, view],
  );
  const selectedSubagent = findAgentsPanelSubagent(view, selectedAgentId);

  const handleSelect = useCallback((branch: AgentBranch) => {
    if (branch.item.agentThreadId) {
      selectAgentsPanelAgent(branch.item.agentThreadId);
    }
  }, []);

  const handleStop = useCallback(
    (branch: AgentBranch) => {
      if (branch.stoppableRun) {
        onStopBackgroundRun(branch.stoppableRun);
      }
    },
    [onStopBackgroundRun],
  );

  const handleBack = useCallback(() => {
    selectAgentsPanelAgent(null);
  }, []);

  const inspector = selectedSubagent ? (
    <ConnectedSubagentInspector
      key={selectedSubagent.id}
      environmentId={environmentId}
      threadId={threadId}
      item={selectedSubagent}
      workEntries={workEntries}
      providerLabel={providerLabel}
      threadCwd={threadCwd}
      onMessageThroughParent={onMessageThroughParent}
      onClose={handleBack}
    />
  ) : null;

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
  // agent's name and the way back, and there is nothing in the panel header
  // worth keeping over it.
  if (inspector) {
    return (
      <div
        className={cn("flex h-full min-h-0 flex-col bg-rail", !embedded && "drag-region")}
        data-agents-panel="drill-in"
      >
        {inspector}
      </div>
    );
  }

  return (
    <section
      className="flex h-full w-full min-h-0 flex-col bg-rail"
      aria-label="Agents"
      data-agents-panel="tree"
    >
      {/* Embedded, the strip above already names the panel and closes it, so all
          that is left worth a row is the turn's counts — and only when there
          are any. */}
      {embedded ? (
        headerMeta || headerSummary ? (
          <div className="flex h-7 shrink-0 items-center gap-2 border-b border-border px-3">
            {anyRunning ? <LiveNode className="size-1.5" /> : null}
            {headerSummary ? (
              <span
                className="min-w-0 truncate text-[11px] leading-4 text-muted-foreground/70"
                data-agents-panel-summary="true"
              >
                {headerSummary}
              </span>
            ) : null}
            <span className="ml-auto shrink-0 truncate font-mono text-[10px] text-muted-foreground/55 tabular-nums">
              {headerMeta}
            </span>
          </div>
        ) : null
      ) : (
        <div className="drag-region shrink-0 border-b border-border">
          <div className="flex h-12 items-center gap-2 px-4 py-2 wco:min-h-[env(titlebar-area-height)] wco:pr-[calc(100vw-env(titlebar-area-width)-env(titlebar-area-x)+1em)]">
            {anyRunning ? <LiveNode className="size-1.5" /> : null}
            <h2
              aria-label="Agents"
              className="min-w-0 truncate text-[11px] font-medium tracking-wider text-muted-foreground/70 uppercase"
            >
              Agents <span className="text-muted-foreground/35">·</span> this turn
            </h2>
            <span className="ml-auto shrink-0 truncate font-mono text-[10px] text-muted-foreground/55 tabular-nums">
              {headerMeta}
            </span>
            {onClose ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="-mr-1 shrink-0"
                aria-label="Close panel"
                onClick={onClose}
              >
                <XIcon className="size-3.5" aria-hidden="true" />
              </Button>
            ) : null}
          </div>
        </div>
      )}

      <div
        className="min-h-0 flex-1 overflow-y-auto"
        style={{ ["--agents-trunk"]: trunkColor(providerLabel) } as CSSProperties}
      >
        <SwarmsList environmentId={environmentId} threadId={threadId} swarms={swarms} />
        <WorkflowRunsList runs={workflowRuns} />
        {!view.hasAny && (workflowRuns.length > 0 || swarms.length > 0) ? null : !view.hasAny ? (
          <p
            className="px-3 py-6 text-[12px] text-muted-foreground/55"
            data-agents-panel-empty="true"
            data-agents-panel-empty-state={turnInFlight ? "waiting" : "never-ran"}
          >
            {turnInFlight
              ? "Waiting on the turn. Agents will appear here when the model spawns them."
              : "No agents yet. Subagents and background runs on this thread will appear here."}
          </p>
        ) : (
          <div>
            {/* The trunk belongs to the live turn and stops with it: alive is
                branching, done is filed away. Where it ends is where Earlier
                begins, which is the whole point of the two row shapes. */}
            {view.current.length > 0 ? (
              <div className="relative">
                <span
                  aria-hidden="true"
                  data-agents-panel-trunk="true"
                  className="pointer-events-none absolute top-0 bottom-0 left-2.5 w-0.5 rounded-full"
                  style={TRUNK_STYLE}
                />
                {/* Faint dividers: enough to separate rows into a list, not
                    enough to box each one into a slab. */}
                <ul className="relative divide-y divide-border/40">
                  {view.current.map((branch) => (
                    <BranchRow
                      key={branch.key}
                      branch={branch}
                      variant="branch"
                      threadInstanceId={providerInstanceId}
                      threadDriverKind={providerLabel}
                      onSelect={handleSelect}
                      onStop={handleStop}
                    />
                  ))}
                </ul>
              </div>
            ) : null}
            {view.earlier.length > 0 ? (
              <>
                <SectionLabel className="px-3 py-1.5" tick={false} data-agents-panel-earlier="true">
                  Earlier
                </SectionLabel>
                <ul className="divide-y divide-border/40 border-t border-border/40">
                  {view.earlier.map((branch) => (
                    <BranchRow
                      key={branch.key}
                      branch={branch}
                      variant="flat"
                      threadInstanceId={providerInstanceId}
                      threadDriverKind={providerLabel}
                      onSelect={handleSelect}
                      onStop={handleStop}
                    />
                  ))}
                </ul>
              </>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
});
