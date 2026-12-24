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
import { formatContextWindowTokensCompact } from "../../lib/contextWindow";
import { useServerProviders } from "../../rpc/serverState";
import {
  formatSubagentKind,
  type SubagentProgressItem,
  type ThreadSubagentHistoryEntry,
  type WorkLogEntry,
} from "../../session-logic";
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
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import { Button } from "../ui/button";
import {
  AgentSectionHeading,
  AgentStatusDot,
  GROUP_ROW_DIVIDER_CLASS,
  RowLeadSlot,
  WorkflowPhaseBar,
  type AgentStatusKind,
} from "./AgentStatusPrimitives";
import { AgentProviderGlyph } from "./ProviderInstanceIcon";
import { SubagentInspector } from "./SubagentInspector";
import { SwarmPanel, formatSwarmSummaryMeta } from "./SwarmPanel";
import { WorkflowRunPanel } from "./WorkflowRunPanel";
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
import { resolveSubagentModelLabel } from "./subagentMeta";
import { readSwarmState } from "./swarmClient";
import { deriveSubagentDisplayDetails, type ThreadBackgroundRunItem } from "./threadActivity";
import {
  formatWorkflowClock,
  formatWorkflowSpan,
  workflowLiveLineText,
  workflowRunElapsedMs,
  workflowRunEndWord,
  workflowRunTitle,
} from "./workflowRunView";

const EMPTY_WORK_ENTRIES: ReadonlyArray<WorkLogEntry> = [];
const EMPTY_WORKFLOW_RUNS: ReadonlyArray<OrchestrationWorkflowRun> = [];
const EMPTY_SWARMS: ReadonlyArray<SwarmSnapshot> = [];
const noopStopWorkflow = () => {};

/** Earlier shows this many rows until it is unfolded. */
const EARLIER_FOLDED_ROWS = 3;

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
  /** When that turn started, for the turn clock in the header. */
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

function statusKind(status: AgentBranchStatus): AgentStatusKind {
  return status;
}

interface InspectorSibling {
  readonly agentThreadId: string;
  readonly name: string;
  readonly status: AgentStatusKind;
}

type TurnAgentEntry = Extract<AgentsOverviewEntry, { kind: "agent" }>;
type TurnWorkflowEntry = Extract<AgentsOverviewEntry, { kind: "workflow" }>;

type TurnGroupNode =
  | {
      readonly kind: "agent";
      readonly entry: TurnAgentEntry;
      readonly children: ReadonlyArray<TurnAgentEntry>;
    }
  | {
      readonly kind: "workflow";
      readonly entry: TurnWorkflowEntry;
    };

interface WaitingTurnItem {
  readonly entry: TurnAgentEntry;
  readonly parentName: string | null;
}

/**
 * Splits turn entries into waiting items (including waiting children, so
 * nothing that needs the user is buried under Active) and active root trees
 * with their non-waiting descendants nested underneath.
 */
function partitionTurnEntries(entries: ReadonlyArray<AgentsOverviewEntry>): {
  readonly waiting: ReadonlyArray<WaitingTurnItem>;
  readonly active: ReadonlyArray<TurnGroupNode>;
} {
  const waiting: WaitingTurnItem[] = [];
  const active: Array<
    | {
        readonly kind: "agent";
        readonly entry: TurnAgentEntry;
        readonly children: TurnAgentEntry[];
      }
    | { readonly kind: "workflow"; readonly entry: TurnWorkflowEntry }
  > = [];
  let currentRootName: string | null = null;
  let currentRootNode: {
    readonly kind: "agent";
    readonly entry: TurnAgentEntry;
    readonly children: TurnAgentEntry[];
  } | null = null;

  for (const entry of entries) {
    if (entry.kind === "workflow") {
      currentRootName = null;
      currentRootNode = null;
      active.push({ kind: "workflow", entry });
      continue;
    }
    if (entry.lane === 1) {
      currentRootName = entry.branch.name;
      if (entry.branch.status === "waiting") {
        currentRootNode = null;
        waiting.push({ entry, parentName: null });
      } else {
        const node = { kind: "agent" as const, entry, children: [] as TurnAgentEntry[] };
        currentRootNode = node;
        active.push(node);
      }
      continue;
    }
    if (entry.branch.status === "waiting") {
      waiting.push({ entry, parentName: currentRootName });
    } else if (currentRootNode !== null) {
      currentRootNode.children.push(entry);
    } else {
      active.push({ kind: "agent", entry, children: [] });
    }
  }
  return { waiting, active };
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

function AgentDiffStats({ item }: { readonly item: SubagentProgressItem }) {
  const additions = item.telemetry?.additions ?? 0;
  const deletions = item.telemetry?.deletions ?? 0;
  if (additions === 0 && deletions === 0) {
    return null;
  }
  return (
    <span className="shrink-0 font-mono text-[11px] leading-[15px] tabular-nums">
      {additions > 0 ? (
        <span className="text-success-foreground">+{additions.toLocaleString()}</span>
      ) : null}
      {additions > 0 && deletions > 0 ? " " : null}
      {deletions > 0 ? (
        <span className="text-destructive-foreground">−{deletions.toLocaleString()}</span>
      ) : null}
    </span>
  );
}

function agentActivityText(entry: TurnAgentEntry): string {
  const { branch } = entry;
  const { status } = branch;
  if (status === "running" || status === "waiting") {
    return branch.output ?? branch.statusLabel;
  }
  if (status === "completed") {
    return entry.receipt ?? "Reported back";
  }
  if (status === "failed") {
    return entry.receipt ?? branch.statusLabel;
  }
  return "Stopped";
}

function agentIdentityLine(
  item: SubagentProgressItem,
  modelLabel: string | null,
  status: AgentBranchStatus,
  fallbackProviderName: string | null,
): string {
  const live = status === "running" || status === "waiting";
  return [
    modelLabel ?? fallbackProviderName,
    item.reasoningEffort?.trim() || null,
    formatSubagentKind(item),
    live && item.isBackgrounded === true ? "background" : null,
    status === "failed" ? "failed" : status === "stopped" ? "stopped" : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
}

function NeedsYouRow({
  entry,
  parentName,
  modelLabel,
  nowMs,
  threadInstanceId,
  threadDriverKind,
  onOpen,
  onStop,
}: {
  readonly entry: TurnAgentEntry;
  readonly parentName: string | null;
  readonly modelLabel: string | null;
  readonly nowMs: number;
  readonly threadInstanceId: ProviderInstanceId | null | undefined;
  readonly threadDriverKind: string | null | undefined;
  readonly onOpen: (branch: AgentSubagentBranch) => void;
  readonly onStop: (branch: AgentSubagentBranch) => void;
}) {
  const { branch } = entry;
  const { item } = branch;
  const detailId = useId();
  const stoppable = branch.stoppableRun !== null;
  const detail = agentActivityText(entry);
  const agentProvider = resolveSubagentProvider(item);
  const fallbackProviderName = providerDisplayLabel(agentProvider?.driverKind ?? threadDriverKind);
  const identity = [
    agentIdentityLine(item, modelLabel, branch.status, fallbackProviderName),
    parentName ? `under ${parentName}` : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(" · ");
  const showGlyph =
    agentProvider !== null || Boolean(threadInstanceId) || Boolean(threadDriverKind?.trim());

  const headerAndPrompt = (
    <>
      <span className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-[7px]">
          <RowLeadSlot>
            <AgentStatusDot status="waiting" />
          </RowLeadSlot>
          <span className="min-w-0 truncate text-[13px] leading-[18px] font-medium text-foreground">
            {branch.name}
          </span>
        </span>
        <RowTime stoppable={stoppable}>{formatElapsedDurationLabel(item.createdAt, nowMs)}</RowTime>
      </span>
      <span
        id={detailId}
        className="mt-0.5 line-clamp-2 block pl-[21px] text-[12px] leading-[16.5px] text-foreground"
        data-agent-branch-output="true"
      >
        {detail}
      </span>
    </>
  );

  return (
    <div
      className={cn("group/agent-row relative", GROUP_ROW_DIVIDER_CLASS)}
      data-agent-branch="true"
      data-agent-branch-key={entry.key}
      data-agent-branch-status={branch.status}
    >
      <div className="px-3 py-2">
        {branch.transcriptAvailable ? (
          <button
            type="button"
            className={cn(
              "block w-full min-w-0 rounded-sm text-left outline-none focus-ring",
              stoppable && "[@media(hover:none)]:pr-14",
            )}
            aria-label={`Open ${branch.name} transcript`}
            aria-describedby={detailId}
            onClick={() => onOpen(branch)}
          >
            {headerAndPrompt}
          </button>
        ) : (
          <div className={cn("min-w-0", stoppable && "[@media(hover:none)]:pr-14")}>
            {headerAndPrompt}
          </div>
        )}
        <div className="mt-1.5 flex items-center justify-between gap-2 pl-[21px]">
          <span className="flex min-w-0 items-center gap-[5px] text-[11px] leading-[15px] text-muted-foreground">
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
            <span className="truncate">{identity || "Needs you"}</span>
          </span>
          {branch.transcriptAvailable ? (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="shrink-0 text-[12px]"
              onClick={() => onOpen(branch)}
            >
              Review
            </Button>
          ) : null}
        </div>
      </div>
      {stoppable ? (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="absolute top-1.5 right-2 gap-1 text-[12px] text-muted-foreground hover:text-destructive-foreground can-hover:opacity-0 can-hover:group-hover/agent-row:opacity-100 can-hover:group-focus-within/agent-row:opacity-100"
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

function NestedChildrenList({
  childrenEntries,
  modelLabelFor,
  nowMs,
  threadInstanceId,
  threadDriverKind,
  onOpen,
  onStop,
}: {
  readonly childrenEntries: ReadonlyArray<TurnAgentEntry>;
  readonly modelLabelFor: (item: SubagentProgressItem) => string | null;
  readonly nowMs: number;
  readonly threadInstanceId: ProviderInstanceId | null | undefined;
  readonly threadDriverKind: string | null | undefined;
  readonly onOpen: (branch: AgentSubagentBranch) => void;
  readonly onStop: (branch: AgentSubagentBranch) => void;
}) {
  return (
    <div className="mr-3 mb-2 ml-[33px] space-y-0.5 border-l border-border pl-2">
      {childrenEntries.map((child) => (
        <NestedChildRow
          key={child.key}
          entry={child}
          modelLabel={modelLabelFor(child.branch.item)}
          nowMs={nowMs}
          threadInstanceId={threadInstanceId}
          threadDriverKind={threadDriverKind}
          onOpen={onOpen}
          onStop={onStop}
        />
      ))}
    </div>
  );
}

function NestedChildRow({
  entry,
  modelLabel,
  nowMs,
  threadInstanceId,
  threadDriverKind,
  onOpen,
  onStop,
}: {
  readonly entry: TurnAgentEntry;
  readonly modelLabel: string | null;
  readonly nowMs: number;
  readonly threadInstanceId: ProviderInstanceId | null | undefined;
  readonly threadDriverKind: string | null | undefined;
  readonly onOpen: (branch: AgentSubagentBranch) => void;
  readonly onStop: (branch: AgentSubagentBranch) => void;
}) {
  const { branch } = entry;
  const { item, status } = branch;
  const detailId = useId();
  const live = status === "running" || status === "waiting";
  const stoppable = branch.stoppableRun !== null;
  const detail = agentActivityText(entry);
  const agentProvider = resolveSubagentProvider(item);
  const fallbackProviderName = providerDisplayLabel(agentProvider?.driverKind ?? threadDriverKind);
  const identity = agentIdentityLine(item, modelLabel, status, fallbackProviderName);
  const showGlyph =
    agentProvider !== null || Boolean(threadInstanceId) || Boolean(threadDriverKind?.trim());

  const body = (
    <>
      <span className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-[7px]">
          <RowLeadSlot>
            <AgentStatusDot status={statusKind(status)} />
          </RowLeadSlot>
          <span className="min-w-0 truncate text-[12.5px] leading-[18px] font-medium text-foreground">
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
      </span>
      <span
        id={detailId}
        className={cn(
          "block truncate pl-[21px] text-[11.5px] leading-4",
          status === "running" && "text-foreground",
          status === "waiting" && "text-warning-foreground",
          status === "failed" && "text-destructive-foreground",
          (status === "completed" || status === "stopped") && "text-muted-foreground",
        )}
        data-agent-branch-output="true"
      >
        {detail}
      </span>
      {identity ? (
        <span className="mt-0.5 flex items-center gap-[5px] pl-[21px] text-[11px] leading-[15px] text-muted-foreground">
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
          <span className="truncate">{identity}</span>
        </span>
      ) : null}
    </>
  );

  const extraIndentPx = Math.max(0, entry.lane - 2) * 12;

  return (
    <div
      className="group/agent-row relative"
      style={extraIndentPx > 0 ? { marginLeft: extraIndentPx } : undefined}
      data-agent-branch="true"
      data-agent-branch-key={entry.key}
      data-agent-branch-status={status}
    >
      {branch.transcriptAvailable ? (
        <button
          type="button"
          className={cn(
            "block w-full min-w-0 rounded-md px-1.5 py-1 text-left transition-colors duration-150 hover:bg-foreground/[0.04] focus-ring",
            stoppable && "[@media(hover:none)]:pr-16",
          )}
          aria-label={`Open ${branch.name} transcript`}
          aria-describedby={detailId}
          onClick={() => onOpen(branch)}
        >
          {body}
        </button>
      ) : (
        <div className={cn("min-w-0 px-1.5 py-1", stoppable && "[@media(hover:none)]:pr-16")}>
          {body}
        </div>
      )}
      {stoppable ? (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="absolute top-0.5 right-0.5 gap-1 text-[12px] text-muted-foreground hover:text-destructive-foreground can-hover:opacity-0 can-hover:group-hover/agent-row:opacity-100 can-hover:group-focus-within/agent-row:opacity-100"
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

function ActiveAgentRow({
  entry,
  childrenEntries,
  modelLabel,
  modelLabelFor,
  nowMs,
  threadInstanceId,
  threadDriverKind,
  onOpen,
  onStop,
}: {
  readonly entry: TurnAgentEntry;
  readonly childrenEntries: ReadonlyArray<TurnAgentEntry>;
  readonly modelLabel: string | null;
  readonly modelLabelFor: (item: SubagentProgressItem) => string | null;
  readonly nowMs: number;
  readonly threadInstanceId: ProviderInstanceId | null | undefined;
  readonly threadDriverKind: string | null | undefined;
  readonly onOpen: (branch: AgentSubagentBranch) => void;
  readonly onStop: (branch: AgentSubagentBranch) => void;
}) {
  const { branch } = entry;
  const { item, status } = branch;
  const detailId = useId();
  const live = status === "running" || status === "waiting";
  const stoppable = branch.stoppableRun !== null;
  const detail = agentActivityText(entry);
  const agentProvider = resolveSubagentProvider(item);
  const fallbackProviderName = providerDisplayLabel(agentProvider?.driverKind ?? threadDriverKind);
  const identity = agentIdentityLine(item, modelLabel, status, fallbackProviderName);
  const tokens =
    item.telemetry?.totalTokens != null && item.telemetry.totalTokens > 0
      ? formatContextWindowTokensCompact(item.telemetry.totalTokens)
      : null;
  const hasDiff = (item.telemetry?.additions ?? 0) > 0 || (item.telemetry?.deletions ?? 0) > 0;
  const showGlyph =
    agentProvider !== null || Boolean(threadInstanceId) || Boolean(threadDriverKind?.trim());

  const body = (
    <>
      <span className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-[7px]">
          <RowLeadSlot>
            <AgentStatusDot status={statusKind(status)} />
          </RowLeadSlot>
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
      </span>
      <span
        id={detailId}
        className={cn(
          "mt-0.5 block truncate pl-[21px] text-[12px] leading-[16.5px]",
          status === "running" && "text-foreground",
          status === "waiting" && "text-warning-foreground",
          status === "failed" && "text-destructive-foreground",
          (status === "completed" || status === "stopped") && "text-muted-foreground",
        )}
        data-agent-branch-output="true"
      >
        {detail}
      </span>
      {identity || tokens || hasDiff ? (
        <span className="mt-0.5 flex items-center justify-between gap-2 pl-[21px] text-[11px] leading-[15px] text-muted-foreground">
          <span className="flex min-w-0 items-center gap-[5px]">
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
            <span className="truncate">{identity}</span>
          </span>
          <span className="flex shrink-0 items-center gap-2">
            {hasDiff ? (
              <AgentDiffStats item={item} />
            ) : tokens ? (
              <span className="font-mono text-[11px] tabular-nums">{tokens}</span>
            ) : null}
          </span>
        </span>
      ) : null}
    </>
  );

  return (
    <div
      className={cn("group/agent-row relative", GROUP_ROW_DIVIDER_CLASS)}
      data-agent-branch="true"
      data-agent-branch-key={entry.key}
      data-agent-branch-status={status}
    >
      {branch.transcriptAvailable ? (
        <button
          type="button"
          className={cn(
            "block w-full min-w-0 px-3 py-2 text-left transition-colors duration-150 hover:bg-foreground/[0.04] focus-ring",
            stoppable && "[@media(hover:none)]:pr-16",
          )}
          aria-label={`Open ${branch.name} transcript`}
          aria-describedby={detailId}
          onClick={() => onOpen(branch)}
        >
          {body}
        </button>
      ) : (
        <div className={cn("min-w-0 px-3 py-2", stoppable && "[@media(hover:none)]:pr-16")}>
          {body}
        </div>
      )}
      {stoppable ? (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="absolute top-1.5 right-2 gap-1 text-[12px] text-muted-foreground hover:text-destructive-foreground can-hover:opacity-0 can-hover:group-hover/agent-row:opacity-100 can-hover:group-focus-within/agent-row:opacity-100"
          aria-label={`Stop ${branch.name}`}
          data-agent-branch-stop="true"
          onClick={() => onStop(branch)}
        >
          <SquareIcon className="size-2.5 fill-current" aria-hidden="true" />
          Stop
        </Button>
      ) : null}
      {childrenEntries.length > 0 ? (
        <NestedChildrenList
          childrenEntries={childrenEntries}
          modelLabelFor={modelLabelFor}
          nowMs={nowMs}
          threadInstanceId={threadInstanceId}
          threadDriverKind={threadDriverKind}
          onOpen={onOpen}
          onStop={onStop}
        />
      ) : null}
    </div>
  );
}

function EarlierAgentRow({
  entry,
  modelLabel,
  threadInstanceId,
  threadDriverKind,
  onOpen,
}: {
  readonly entry: TurnAgentEntry;
  readonly modelLabel: string | null;
  readonly threadInstanceId: ProviderInstanceId | null | undefined;
  readonly threadDriverKind: string | null | undefined;
  readonly onOpen: (branch: AgentSubagentBranch) => void;
}) {
  const { branch } = entry;
  const { item, status } = branch;
  const detailId = useId();
  const detail = agentActivityText(entry);
  const agentProvider = resolveSubagentProvider(item);
  const showGlyph =
    agentProvider !== null || Boolean(threadInstanceId) || Boolean(threadDriverKind?.trim());
  const metaFallback = [modelLabel, item.reasoningEffort?.trim() || null]
    .filter((part): part is string => Boolean(part))
    .join(" · ");

  const body = (
    <>
      <span className="flex min-w-0 items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-[7px]">
          <RowLeadSlot>
            {showGlyph ? (
              <span className="text-muted-foreground" data-agent-branch-provider="true">
                <AgentProviderGlyph
                  agentProvider={agentProvider}
                  threadInstanceId={threadInstanceId}
                  threadDriverKind={threadDriverKind}
                  className="size-3"
                />
              </span>
            ) : (
              <AgentStatusDot status={statusKind(status)} halo={false} />
            )}
          </RowLeadSlot>
          <span className="min-w-0 truncate text-[12.5px] leading-[18px] font-medium text-foreground">
            {branch.name}
          </span>
        </span>
        <RowTime stoppable={false}>
          <RelativeTimeLabel at={item.updatedAt} />
        </RowTime>
      </span>
      <span
        id={detailId}
        className={cn(
          "block truncate pl-[21px] text-[11.5px] leading-4",
          status === "failed" ? "text-destructive-foreground" : "text-muted-foreground",
        )}
        data-agent-branch-output="true"
      >
        {detail || metaFallback}
      </span>
    </>
  );

  return (
    <div
      className={cn("relative", GROUP_ROW_DIVIDER_CLASS)}
      data-agent-branch="true"
      data-agent-branch-key={entry.key}
      data-agent-branch-status={status}
    >
      {branch.transcriptAvailable ? (
        <button
          type="button"
          className="block w-full min-w-0 px-3 py-[7px] text-left transition-colors duration-150 hover:bg-foreground/[0.04] focus-ring"
          aria-label={`Open ${branch.name} transcript`}
          aria-describedby={detailId}
          onClick={() => onOpen(branch)}
        >
          {body}
        </button>
      ) : (
        <div className="min-w-0 px-3 py-[7px]">{body}</div>
      )}
    </div>
  );
}

function WorkflowRow({
  entry,
  nowMs,
  showProgressBar,
}: {
  readonly entry: TurnWorkflowEntry;
  readonly nowMs: number;
  readonly showProgressBar: boolean;
}) {
  const { run } = entry;
  const running = run.status === "running";
  const endWord = workflowRunEndWord(run);
  const detailId = useId();
  const failed = run.status === "failed" || run.status === "lost";
  return (
    <div
      className={cn("relative", GROUP_ROW_DIVIDER_CLASS)}
      data-agents-panel-workflow-run={run.taskId}
    >
      <button
        type="button"
        className="block w-full min-w-0 px-3 py-2 text-left transition-colors duration-150 hover:bg-foreground/[0.04] focus-ring"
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
        <span className="flex min-w-0 items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-[7px]">
            <RowLeadSlot>
              <WorkflowIcon aria-hidden="true" className="size-3 text-muted-foreground" />
            </RowLeadSlot>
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
        </span>
        <span
          id={detailId}
          className="mt-0.5 block truncate pl-[21px] text-[12px] leading-[16.5px] text-muted-foreground"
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
        {showProgressBar ? (
          <span className="mt-1.5 block pl-[21px]">
            <WorkflowPhaseBar run={run} nowMs={nowMs} />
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
      className={cn("relative", GROUP_ROW_DIVIDER_CLASS)}
      data-agents-panel-swarm={swarm.swarmId}
    >
      <button
        type="button"
        className="block w-full min-w-0 px-3 py-2 text-left transition-colors duration-150 hover:bg-foreground/[0.04] focus-ring"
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
        <span className="flex min-w-0 items-center gap-[7px]">
          <RowLeadSlot>
            <NetworkIcon aria-hidden="true" className="size-3 text-muted-foreground" />
          </RowLeadSlot>
          <span className="min-w-0 truncate text-[13px] leading-[18px] font-medium text-foreground">
            {title}
          </span>
        </span>
        <span
          id={detailId}
          className="mt-0.5 block truncate pl-[21px] text-[12px] leading-[16.5px] text-muted-foreground"
        >
          {swarm.sessionLive ? "Swarm · " : "Swarm, last recorded · "}
          <span className={cn(live && "text-foreground")}>{formatSwarmSummaryMeta(swarm)}</span>
        </span>
      </button>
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

  const [earlierOpen, setEarlierOpen] = useState(false);
  // Opening a folded Earlier agent (from a receipt in the chat) unfolds Earlier,
  // so Back lands on its row rather than on a fold that hides it.
  const [revealedAgentId, setRevealedAgentId] = useState<string | null>(null);
  if (selectedAgentId === null && revealedAgentId !== null) {
    setRevealedAgentId(null);
  } else if (selectedAgentId !== null && selectedAgentId !== revealedAgentId) {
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
  const { waiting: waitingItems, active: activeNodes } = useMemo(
    () => partitionTurnEntries(turnEntries),
    [turnEntries],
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
              status: statusKind(entry.branch.status),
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
        className={cn("flex h-full w-full min-h-0 flex-col bg-rail", !embedded && "drag-region")}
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
        className={cn("flex h-full w-full min-h-0 flex-col bg-rail", !embedded && "drag-region")}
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
      `[data-agent-branch-key="${CSS.escape(firstWaiting.key)}"]`,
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
  const activeCount = activeNodes.length + swarms.length;
  const hasRunningWork =
    overview.runningCount > 0 ||
    swarms.some((swarm) => swarm.sessionLive && swarm.activeWorkerCount > 0);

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
              className="px-3 py-4"
              data-agents-panel-empty="true"
              data-agents-panel-empty-state="never-ran"
            >
              <div className="surface-group px-3 py-3">
                <h3 className="text-[13px] leading-[18px] font-semibold text-foreground">
                  No agents on this thread yet
                </h3>
                <p className="mt-1 text-[12px] leading-[17px] text-muted-foreground">
                  When a turn starts subagents, a workflow, or a swarm, you can monitor progress and
                  inspect transcripts here.
                </p>
              </div>
            </div>
          ) : null
        ) : (
          <div ref={listRef} className="space-y-3 px-3 pt-2.5 pb-4" data-agents-panel-list="true">
            {showTurn ? (
              turnEntries.length === 0 && swarms.length === 0 ? (
                <div
                  className="space-y-2"
                  data-agents-panel-empty="true"
                  data-agents-panel-empty-state="waiting"
                >
                  <div className="flex items-center justify-between gap-2 px-0.5 text-[12px] leading-4 select-none">
                    <span className="flex items-center gap-[7px] font-semibold text-foreground">
                      <RowLeadSlot>
                        <AgentStatusDot status="running" />
                      </RowLeadSlot>
                      This turn
                    </span>
                    <TurnClock clock={turnClock} />
                  </div>
                  <div className="surface-group px-3 py-2.5">
                    <p className="text-[12px] leading-[17px] text-muted-foreground">
                      {waitingOn
                        ? `Waiting on ${waitingOn}. Subagents, workflows, and swarms started during this turn appear here.`
                        : "Waiting on the turn. Subagents, workflows, and swarms started during this turn appear here."}
                    </p>
                  </div>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2 px-0.5 text-[12px] leading-[18px] text-muted-foreground select-none">
                  <span className="min-w-0 truncate" data-agents-panel-summary="true">
                    <span className="font-semibold text-foreground">
                      {turnInFlight ? "This turn" : "Last turn"}
                    </span>
                    {overview.runningCount > 0 ? (
                      <span> · {overview.runningCount} running</span>
                    ) : null}
                    {overview.waitingCount > 0 ? (
                      <>
                        <span> · </span>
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
                  <TurnClock clock={turnClock} />
                </div>
              )
            ) : null}

            {waitingItems.length > 0 ? (
              <div className="space-y-1.5" data-agents-panel-needs-you-group="true">
                <AgentSectionHeading
                  title="Needs you"
                  meta={waitingItems.length > 1 ? waitingItems.length : undefined}
                />
                <div className="overflow-hidden surface-group">
                  {waitingItems.map(({ entry, parentName }) => (
                    <NeedsYouRow
                      key={entry.key}
                      entry={entry}
                      parentName={parentName}
                      modelLabel={modelLabelFor(entry.branch.item)}
                      nowMs={nowMs}
                      threadInstanceId={providerInstanceId}
                      threadDriverKind={providerLabel}
                      onOpen={handleOpen}
                      onStop={handleStop}
                    />
                  ))}
                </div>
              </div>
            ) : null}

            {activeCount > 0 ? (
              <div className="space-y-1.5" data-agents-panel-active-group="true">
                <AgentSectionHeading
                  title={hasRunningWork ? "Active" : "Agents"}
                  meta={activeCount}
                />
                <div className="overflow-hidden surface-group">
                  {swarms.map((swarm) => (
                    <SwarmRow
                      key={swarm.swarmId}
                      environmentId={environmentId}
                      threadId={threadId}
                      swarm={swarm}
                    />
                  ))}
                  {activeNodes.map((node) =>
                    node.kind === "agent" ? (
                      <ActiveAgentRow
                        key={node.entry.key}
                        entry={node.entry}
                        childrenEntries={node.children}
                        modelLabel={modelLabelFor(node.entry.branch.item)}
                        modelLabelFor={modelLabelFor}
                        nowMs={nowMs}
                        threadInstanceId={providerInstanceId}
                        threadDriverKind={providerLabel}
                        onOpen={handleOpen}
                        onStop={handleStop}
                      />
                    ) : (
                      <WorkflowRow
                        key={node.entry.key}
                        entry={node.entry}
                        nowMs={nowMs}
                        showProgressBar
                      />
                    ),
                  )}
                </div>
              </div>
            ) : null}

            {overview.earlier.length > 0 ? (
              <div className="space-y-1.5">
                <AgentSectionHeading
                  title="Earlier"
                  meta={earlierCountLabel(overview.earlier)}
                  data-agents-panel-earlier="true"
                />
                <div className="overflow-hidden surface-group">
                  {shownEarlier.map((entry) =>
                    entry.kind === "agent" ? (
                      <EarlierAgentRow
                        key={entry.key}
                        entry={entry}
                        modelLabel={modelLabelFor(entry.branch.item)}
                        threadInstanceId={providerInstanceId}
                        threadDriverKind={providerLabel}
                        onOpen={handleOpen}
                      />
                    ) : (
                      <WorkflowRow
                        key={entry.key}
                        entry={entry}
                        nowMs={nowMs}
                        showProgressBar={false}
                      />
                    ),
                  )}
                  {overview.earlier.length > EARLIER_FOLDED_ROWS ? (
                    <div className={cn("relative", GROUP_ROW_DIVIDER_CLASS)}>
                      <button
                        type="button"
                        className="flex w-full min-w-0 items-center justify-between gap-2 px-3 py-2 text-left text-[12px] leading-4 text-muted-foreground transition-colors duration-150 hover:bg-foreground/[0.04] hover:text-foreground focus-ring"
                        aria-expanded={earlierOpen}
                        onClick={() => setEarlierOpen((open) => !open)}
                        data-agents-panel-fold="true"
                      >
                        <span>
                          {earlierOpen ? "Show fewer" : `Show ${hiddenEarlier.length} more`}
                        </span>
                        {earlierOpen ? (
                          <ChevronUpIcon className="size-3 shrink-0" aria-hidden="true" />
                        ) : (
                          <ChevronDownIcon className="size-3 shrink-0" aria-hidden="true" />
                        )}
                      </button>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </section>
  );
});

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
      className="shrink-0 font-mono text-[11px] leading-[18px] text-muted-foreground tabular-nums"
      data-agents-panel-clock="true"
    >
      {clock}
    </span>
  );
}
