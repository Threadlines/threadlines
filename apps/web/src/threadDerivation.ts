import { EMPTY_AGENT_REQUEST_STATE, type ThreadId, type TurnId } from "@threadlines/contracts";
import type { EnvironmentState } from "./store";
import type {
  ChatMessage,
  ProposedPlan,
  Thread,
  ThreadSession,
  ThreadShell,
  ThreadTurnState,
  TurnDiffSummary,
} from "./types";

const EMPTY_MESSAGES: ChatMessage[] = [];
const EMPTY_ACTIVITIES: Thread["activities"] = [];
const EMPTY_PROPOSED_PLANS: ProposedPlan[] = [];
const EMPTY_TURN_DIFF_SUMMARIES: TurnDiffSummary[] = [];
const EMPTY_PROPOSED_PLAN_MAP: Record<string, ProposedPlan> = {};
const EMPTY_TURN_DIFF_MAP: Record<TurnId, TurnDiffSummary> = {};

const collectedByIdsCache = new WeakMap<readonly string[], WeakMap<object, readonly unknown[]>>();
const threadCache = new WeakMap<
  ThreadShell,
  {
    session: ThreadSession | null;
    turnState: ThreadTurnState | undefined;
    messages: Thread["messages"];
    activities: Thread["activities"];
    proposedPlans: Thread["proposedPlans"];
    turnDiffSummaries: Thread["turnDiffSummaries"];
    agentRequests: NonNullable<Thread["agentRequests"]>;
    childRequests: Thread["childRequests"];
    settingsRequests: Thread["settingsRequests"];
    secretRequests: Thread["secretRequests"];
    peerMessages: Thread["peerMessages"];
    pages: Thread["pages"];
    workflowRuns: Thread["workflowRuns"];
    subagents: Thread["subagents"];
    commandRequests: Thread["commandRequests"];
    commandRuns: Thread["commandRuns"];
    verification: Thread["verification"];
    thread: Thread;
  }
>();

function collectByIds<TKey extends string, TValue>(
  ids: readonly TKey[] | undefined,
  byId: Record<TKey, TValue> | undefined,
  emptyValue: TValue[],
): TValue[] {
  if (!ids || ids.length === 0 || !byId) {
    return emptyValue;
  }

  const cachedByRecord = collectedByIdsCache.get(ids);
  const cached = cachedByRecord?.get(byId);
  if (cached) {
    return cached as TValue[];
  }

  const nextValues = ids.flatMap((id) => {
    const value = byId[id];
    return value ? [value] : [];
  });
  const nextCachedByRecord = cachedByRecord ?? new WeakMap<object, readonly unknown[]>();
  nextCachedByRecord.set(byId, nextValues);
  if (!cachedByRecord) {
    collectedByIdsCache.set(ids, nextCachedByRecord);
  }
  return nextValues;
}

export function invalidateThreadDerivationCache(shell: ThreadShell | undefined): void {
  if (shell) {
    threadCache.delete(shell);
  }
}

export function selectThreadMessages(
  state: EnvironmentState,
  threadId: ThreadId,
): Thread["messages"] {
  return state.messagesByThreadId[threadId] ?? EMPTY_MESSAGES;
}

export function selectThreadActivities(
  state: EnvironmentState,
  threadId: ThreadId,
): Thread["activities"] {
  return state.activitiesByThreadId[threadId] ?? EMPTY_ACTIVITIES;
}

export function selectThreadProposedPlans(
  state: EnvironmentState,
  threadId: ThreadId,
): Thread["proposedPlans"] {
  return collectByIds(
    state.proposedPlanIdsByThreadId[threadId],
    state.proposedPlanByThreadId[threadId] ?? EMPTY_PROPOSED_PLAN_MAP,
    EMPTY_PROPOSED_PLANS,
  );
}

export function selectThreadTurnDiffSummaries(
  state: EnvironmentState,
  threadId: ThreadId,
): Thread["turnDiffSummaries"] {
  return collectByIds(
    state.turnDiffIdsByThreadId[threadId],
    state.turnDiffSummaryByThreadId[threadId] ?? EMPTY_TURN_DIFF_MAP,
    EMPTY_TURN_DIFF_SUMMARIES,
  );
}

export function getThreadFromEnvironmentState(
  state: EnvironmentState,
  threadId: ThreadId,
): Thread | undefined {
  const shell = state.threadShellById[threadId];
  if (!shell) {
    return undefined;
  }

  const session = state.threadSessionById[threadId] ?? null;
  const turnState = state.threadTurnStateById[threadId];
  const messages = selectThreadMessages(state, threadId);
  const activities = selectThreadActivities(state, threadId);
  const proposedPlans = selectThreadProposedPlans(state, threadId);
  const turnDiffSummaries = selectThreadTurnDiffSummaries(state, threadId);
  const agentRequests = state.agentRequestsByThreadId[threadId] ?? EMPTY_AGENT_REQUEST_STATE;
  // Absent until the detail stream loads it, so the shell's counts stand meanwhile.
  const childRequests = state.childRequestsByThreadId[threadId];
  // Likewise: the shell's pendingSettingsChange stands until the detail loads.
  const settingsRequests = state.settingsRequestsByThreadId?.[threadId];
  // And the shell's pendingSecretRequest.
  const secretRequests = state.secretRequestsByThreadId?.[threadId];
  const peerMessages = state.peerMessagesByThreadId?.[threadId];
  const pages = state.pagesByThreadId?.[threadId];
  const workflowRuns = state.workflowRunsByThreadId?.[threadId];
  const subagents = state.subagentsByThreadId?.[threadId];
  const commandRequests = state.commandRequestsByThreadId?.[threadId];
  const commandRuns = state.commandRunsByThreadId?.[threadId];
  const verification = state.verificationByThreadId?.[threadId];
  const cached = threadCache.get(shell);

  if (
    cached &&
    cached.session === session &&
    cached.turnState === turnState &&
    cached.messages === messages &&
    cached.activities === activities &&
    cached.proposedPlans === proposedPlans &&
    cached.turnDiffSummaries === turnDiffSummaries &&
    cached.agentRequests === agentRequests &&
    cached.childRequests === childRequests &&
    cached.settingsRequests === settingsRequests &&
    cached.secretRequests === secretRequests &&
    cached.peerMessages === peerMessages &&
    cached.pages === pages &&
    cached.workflowRuns === workflowRuns &&
    cached.subagents === subagents &&
    cached.commandRequests === commandRequests &&
    cached.commandRuns === commandRuns &&
    cached.verification === verification
  ) {
    return cached.thread;
  }

  const thread: Thread = {
    ...shell,
    session,
    latestTurn: turnState?.latestTurn ?? null,
    pendingSourceProposedPlan: turnState?.pendingSourceProposedPlan,
    messages,
    activities,
    proposedPlans,
    turnDiffSummaries,
    agentRequests,
    ...(childRequests !== undefined ? { childRequests } : {}),
    ...(settingsRequests !== undefined ? { settingsRequests } : {}),
    ...(secretRequests !== undefined ? { secretRequests } : {}),
    ...(peerMessages !== undefined ? { peerMessages } : {}),
    ...(pages !== undefined ? { pages } : {}),
    ...(workflowRuns !== undefined ? { workflowRuns } : {}),
    ...(subagents !== undefined ? { subagents } : {}),
    ...(commandRequests !== undefined ? { commandRequests } : {}),
    ...(commandRuns !== undefined ? { commandRuns } : {}),
    ...(verification !== undefined ? { verification } : {}),
  };

  threadCache.set(shell, {
    session,
    turnState,
    messages,
    activities,
    proposedPlans,
    turnDiffSummaries,
    agentRequests,
    childRequests,
    settingsRequests,
    secretRequests,
    peerMessages,
    pages,
    workflowRuns,
    subagents,
    commandRequests,
    commandRuns,
    verification,
    thread,
  });

  return thread;
}
