/**
 * Bridge between the chat view, which knows what the current turn is doing,
 * and the route, which owns the right-panel slot the agents panel renders in.
 *
 * The panel needs live subagent progress and the agents' stop handles — all
 * chat-view state — but it mounts as a sibling of the chat column, next to
 * source control. ChatView publishes here; the route reads. Same shape as the
 * file viewer's store, for the same reason. Background command runs are not
 * part of this source: the header's activity chip is their surface.
 */
import { create } from "zustand";

import type {
  EnvironmentId,
  OrchestrationWorkflowRun,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";

import type {
  SubagentProgressItem,
  ThreadSubagentHistoryEntry,
  WorkLogEntry,
} from "./session-logic";
import type { ThreadBackgroundRunItem } from "./components/chat/threadActivity";
import type { WorkflowRunViewTab } from "./components/chat/WorkflowRunCard";

export interface AgentsPanelSource {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  subagents: ReadonlyArray<SubagentProgressItem>;
  /** Runs the panel lists as subagents rather than as runs, keyed by the tool
   *  call that launched them. They carry the stop handle those agent rows use. */
  subagentRuns: ReadonlyMap<string, ThreadBackgroundRunItem>;
  /** Every agent the thread has run, live or long finished. Published alongside
   *  the live items so the panel and the conversation's receipts resolve the
   *  same set of agents. */
  history: ReadonlyArray<ThreadSubagentHistoryEntry>;
  /** The instance the thread runs on; a spawned agent's row carries its glyph. */
  providerInstanceId: ProviderInstanceId | null;
  /** Provider driver label, e.g. `codex`; drives the trunk hue and run chips. */
  providerLabel: string | null;
  /** True from the moment a turn is dispatched until it settles. Lets the panel
   *  say it is waiting rather than claim the thread has never run an agent
   *  while the provider handoff is still in flight. */
  turnInFlight: boolean;
  /** The thread's latest turn: the one the panel lists under "This turn". Its
   *  workflow runs stay there after they finish, and older ones file under
   *  Earlier. Null before the thread's first turn. */
  activeTurnId: TurnId | null;
  /** When that turn started (or was requested, until it starts), for the
   *  panel's turn clock. */
  turnStartedAt: string | null;
  /** Whether the thread's detail snapshot has synced. Until it has, empty
   *  agent state only means the data has not arrived — consumers that react
   *  to idle→running transitions (the Agents tab auto-open) must not read an
   *  unhydrated publish as observed idleness. */
  hydrated: boolean;
  threadCwd: string | null;
  /** The thread's workflow runs, newest last (see OrchestrationWorkflowRun). */
  workflowRuns: ReadonlyArray<OrchestrationWorkflowRun>;
  onStopBackgroundRun: (run: ThreadBackgroundRunItem) => void;
  onStopWorkflowRun: (taskId: string) => void;
}

/** A workflow run the panel shows, and where in it. */
export interface WorkflowRunSelection {
  readonly taskId: string;
  readonly tab: WorkflowRunViewTab;
  /** The agent whose detail the Agents view shows. */
  readonly agentId: string | null;
  /** Opened to save the run's script as a command. */
  readonly saving: boolean;
}

/** Where a native swarm opens in the Agents tab. */
export type SwarmViewTab = "overview" | "roster" | "board";

/** A native swarm the panel is drilled into, scoped to its environment and thread. */
export interface SwarmSelection {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly swarmId: string;
  readonly tab: SwarmViewTab;
  /** The roster member whose transcript the Roster tab shows. */
  readonly memberId: string | null;
  /** Optional member filter on the Board tab (`SwarmMember.id`). */
  readonly boardMemberFilter: string | null;
  /** Optional channel filter on the Board tab (`SwarmChannel.id`). */
  readonly boardChannelFilter: string | null;
  /** Optional board sequence number jumped to from an Overview reference. */
  readonly highlightSeq: number | null;
}

export interface AgentsPanelActivitySource {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  /** Child-owned work remains in this durable log even though the main
   *  conversation suppresses it. Only a drilled-in inspector subscribes. */
  workEntries: ReadonlyArray<WorkLogEntry>;
}

const EMPTY_WORK_ENTRIES: ReadonlyArray<WorkLogEntry> = [];

interface AgentsPanelStoreState {
  source: AgentsPanelSource | null;
  activitySource: AgentsPanelActivitySource | null;
  /**
   * The agent whose transcript the panel is drilled into. It lives here rather
   * than inside the panel because the drill-in is reachable from outside it:
   * a finished agent's receipt in the conversation opens the rail already
   * pointed at that agent.
   */
  selectedAgentId: string | null;
  /** The workflow run the panel is drilled into; reachable from the chat's
   *  run card like an agent's receipt. */
  selectedWorkflow: WorkflowRunSelection | null;
  /** The native swarm the panel is drilled into (Antigravity `/swarm`). */
  selectedSwarm: SwarmSelection | null;
  publishSource: (source: AgentsPanelSource | null) => void;
  publishActivitySource: (source: AgentsPanelActivitySource | null) => void;
  selectAgent: (agentId: string | null) => void;
  selectWorkflow: (selection: WorkflowRunSelection | null) => void;
  selectSwarm: (selection: SwarmSelection | null) => void;
}

function sameAgentsPanelSource(
  left: AgentsPanelSource | null,
  right: AgentsPanelSource | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.environmentId === right.environmentId &&
    left.threadId === right.threadId &&
    left.subagents === right.subagents &&
    left.subagentRuns === right.subagentRuns &&
    left.history === right.history &&
    left.providerInstanceId === right.providerInstanceId &&
    left.providerLabel === right.providerLabel &&
    left.turnInFlight === right.turnInFlight &&
    left.activeTurnId === right.activeTurnId &&
    left.turnStartedAt === right.turnStartedAt &&
    left.hydrated === right.hydrated &&
    left.threadCwd === right.threadCwd &&
    left.workflowRuns === right.workflowRuns &&
    left.onStopBackgroundRun === right.onStopBackgroundRun &&
    left.onStopWorkflowRun === right.onStopWorkflowRun
  );
}

function sameAgentsPanelActivitySource(
  left: AgentsPanelActivitySource | null,
  right: AgentsPanelActivitySource | null,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.environmentId === right.environmentId &&
    left.threadId === right.threadId &&
    left.workEntries === right.workEntries
  );
}

export const useAgentsPanelStore = create<AgentsPanelStoreState>((set) => ({
  source: null,
  activitySource: null,
  selectedAgentId: null,
  selectedWorkflow: null,
  selectedSwarm: null,
  publishSource: (source) => {
    set((state) => {
      if (sameAgentsPanelSource(state.source, source)) {
        return state;
      }
      // A drill-in belongs to the environment + thread it was opened from;
      // leaving either drops it rather than pointing the panel at stale state.
      const sameThread =
        state.source?.environmentId === source?.environmentId &&
        state.source?.threadId === source?.threadId;
      return {
        source,
        selectedAgentId: sameThread ? state.selectedAgentId : null,
        selectedWorkflow: sameThread ? state.selectedWorkflow : null,
        selectedSwarm: sameThread ? state.selectedSwarm : null,
      };
    });
  },
  publishActivitySource: (activitySource) => {
    set((state) =>
      sameAgentsPanelActivitySource(state.activitySource, activitySource)
        ? state
        : { activitySource },
    );
  },
  selectAgent: (agentId) => {
    set({
      selectedAgentId: agentId,
      ...(agentId !== null ? { selectedWorkflow: null, selectedSwarm: null } : {}),
    });
  },
  selectWorkflow: (selection) => {
    set({
      selectedWorkflow: selection,
      ...(selection !== null ? { selectedAgentId: null, selectedSwarm: null } : {}),
    });
  },
  selectSwarm: (selection) => {
    set({
      selectedSwarm: selection,
      ...(selection !== null ? { selectedAgentId: null, selectedWorkflow: null } : {}),
    });
  },
}));

export function useSelectedSwarm(): SwarmSelection | null {
  return useAgentsPanelStore((state) => state.selectedSwarm);
}

export function selectAgentsPanelSwarm(selection: SwarmSelection | null): void {
  useAgentsPanelStore.getState().selectSwarm(selection);
}

export function useSelectedWorkflow(): WorkflowRunSelection | null {
  return useAgentsPanelStore((state) => state.selectedWorkflow);
}

export function selectAgentsPanelWorkflow(selection: WorkflowRunSelection | null): void {
  useAgentsPanelStore.getState().selectWorkflow(selection);
}

export function useAgentsPanelSource(): AgentsPanelSource | null {
  return useAgentsPanelStore((state) => state.source);
}

export function useSelectedAgentId(): string | null {
  return useAgentsPanelStore((state) => state.selectedAgentId);
}

/** Detailed child activity changes much more often than the tree. Keep it out
 * of the route subscription and wake only the inspector that can render it. */
export function useAgentsPanelWorkEntries(input: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  enabled?: boolean;
}): ReadonlyArray<WorkLogEntry> {
  return useAgentsPanelStore((state) => {
    if (input.enabled === false) {
      return EMPTY_WORK_ENTRIES;
    }
    const source = state.activitySource;
    return source?.environmentId === input.environmentId && source.threadId === input.threadId
      ? source.workEntries
      : EMPTY_WORK_ENTRIES;
  });
}

export function publishAgentsPanelSource(source: AgentsPanelSource | null): void {
  useAgentsPanelStore.getState().publishSource(source);
}

export function publishAgentsPanelActivitySource(source: AgentsPanelActivitySource | null): void {
  useAgentsPanelStore.getState().publishActivitySource(source);
}

export function selectAgentsPanelAgent(agentId: string | null): void {
  useAgentsPanelStore.getState().selectAgent(agentId);
}

export function resetAgentsPanelSourceForTests(): void {
  useAgentsPanelStore.setState({
    source: null,
    activitySource: null,
    selectedAgentId: null,
    selectedWorkflow: null,
    selectedSwarm: null,
  });
}
