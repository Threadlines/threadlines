/**
 * View-models for the agents panel: the current turn's orchestration drawn as
 * a thread. Everything the panel renders — ordering, status, the mono meta
 * line, the turn row's one-line summary — is decided here so the component
 * stays a pure projection of it.
 */
import {
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type OrchestrationWorkflowRun,
  type ProviderInstanceId,
  TurnId,
} from "@threadlines/contracts";
import { formatDiffLineStats } from "@threadlines/shared/diffStats";

import {
  formatSubagentDisplayName,
  formatSubagentListName,
  isActiveSubagentStatus,
  type SubagentProgressItem,
  type SubagentResultEntry,
  type ThreadSubagentHistoryEntry,
} from "../../session-logic";
import { formatContextWindowTokensCompact } from "../../lib/contextWindow";
import { pluralize } from "../../lib/utils";
import { formatElapsedDurationLabel } from "../../timestampFormat";
import { formatSubagentMetaParts } from "./subagentMeta";
import { plainAgentStep } from "./activitySteps";
import {
  deriveSubagentDisplayDetails,
  normalizeSubagentInlineText,
  type ThreadBackgroundRunItem,
} from "./threadActivity";

/**
 * What the branch's status dot says. `waiting` is the only one that asks
 * something of the user, while `stopped` records unfinished work without
 * presenting it as a failure.
 */
export type AgentBranchStatus = "running" | "waiting" | "failed" | "stopped" | "completed";

interface AgentBranchBase {
  /** Stable across re-derivations so React keeps row state. */
  readonly key: string;
  readonly status: AgentBranchStatus;
  readonly name: string;
  readonly statusLabel: string;
  /** Mono meta parts, already ordered; joined with `·` by the row. */
  readonly meta: ReadonlyArray<string>;
  /** When the branch last moved, for a row that puts its age ("5m ago") on its
   *  own right edge rather than at the end of the meta run. An instant, so the
   *  row's label keeps itself current and the history never has to be rebuilt
   *  for the clock. Set for settled history rows; a live branch keeps its
   *  elapsed inside `meta`, which is rebuilt as the panel's clock ticks. */
  readonly timeAt: string | null;
  /** One line describing what the branch was asked to do. */
  readonly task: string | null;
  /** One line of the freshest output; live-tinted while running. */
  readonly output: string | null;
  /** Provenance chip for runs, e.g. `codex · detected`. Null for subagents,
   *  which are transcript-backed and drill in instead. */
  readonly tag: string | null;
  /** Visual nesting under the trunk, capped so deep trees stay readable. */
  readonly depth: number;
}

export interface AgentSubagentBranch extends AgentBranchBase {
  readonly kind: "subagent";
  readonly tag: null;
  readonly item: SubagentProgressItem;
  /** Only a subagent the provider can serve a transcript for can drill in. */
  readonly transcriptAvailable: boolean;
  /** The background run this agent is, for agents the provider launched as a
   *  shell command (a `codex exec` in the background). It carries the only
   *  stop handle the row has, so the row lends it the run rows' stop arm.
   *  Null once the agent has settled, and for every provider-native agent. */
  readonly stoppableRun: ThreadBackgroundRunItem | null;
}

/** Background command runs are not agents and never appear in this panel —
 *  the header's activity chip is their surface (rows, terminal toggle, stop).
 *  The alias survives so branch consumers keep reading as "any branch". */
export type AgentBranch = AgentSubagentBranch;

/** How a part of the agents count reads: in the line's own tone, or in the
 *  color of a state that asks for the user (`warning`) or went wrong. */
export type TurnAgentSummaryTone = "default" | "warning" | "destructive";

export interface TurnAgentSummaryPart {
  readonly text: string;
  readonly tone: TurnAgentSummaryTone;
}

export interface TurnAgentSummary {
  /** The count in order (`4 subagents`, `1 done`, `1 needs you`), each part
   *  with its tone, so the UI colors a part without reading its words. */
  readonly parts: ReadonlyArray<TurnAgentSummaryPart>;
  /** `4 subagents · 1 done · 1 needs you` */
  readonly text: string;
  readonly total: number;
}

const MAX_BRANCH_DEPTH = 3;

const STATUS_ORDER: Readonly<Record<AgentBranchStatus, number>> = {
  running: 0,
  waiting: 1,
  failed: 2,
  stopped: 3,
  completed: 4,
};

export function subagentBranchStatus(status: SubagentProgressItem["status"]): AgentBranchStatus {
  if (status === "completed") {
    return "completed";
  }
  if (status === "failed") {
    return "failed";
  }
  if (status === "interrupted") {
    return "stopped";
  }
  if (status === "waiting") {
    return "waiting";
  }
  return "running";
}

export function isLiveAgentBranchStatus(status: AgentBranchStatus): boolean {
  return status === "running" || status === "waiting";
}

/**
 * `gpt-5.6-sol · high`: who is doing the work, as the provider recorded it. The
 * model is the raw slug rather than a catalog display name, because that is what
 * was recorded. Either half can be missing — Claude's spawns state a model but
 * no per-agent effort — so the line carries whatever is actually known.
 */
function agentIdentityMetaParts(item: SubagentProgressItem): ReadonlyArray<string> {
  return [item.model?.trim() || null, item.reasoningEffort?.trim() || null].filter(
    (part): part is string => part !== null,
  );
}

/**
 * `+401 −1`: how much the agent actually wrote, summed over its own edits. Sits
 * last on the line, where the thread's own counts sit in the left sidebar, and
 * is absent until the agent has changed something.
 */
function agentDiffMetaParts(item: SubagentProgressItem): ReadonlyArray<string> {
  const label = formatDiffLineStats({
    additions: item.telemetry?.additions ?? 0,
    deletions: item.telemetry?.deletions ?? 0,
  });
  return label === null ? [] : [label];
}

function subagentBranch(
  item: SubagentProgressItem,
  nowMs: number | undefined,
  runsBySpawnCallId?: ReadonlyMap<string, ThreadBackgroundRunItem>,
): AgentSubagentBranch {
  const status = subagentBranchStatus(item.status);
  const details = deriveSubagentDisplayDetails(item);
  const live = isLiveAgentBranchStatus(status);
  const stoppableRun =
    live && item.spawnCallId ? (runsBySpawnCallId?.get(item.spawnCallId) ?? null) : null;
  return {
    kind: "subagent",
    key: `subagent:${item.id}`,
    status,
    name: formatSubagentDisplayName(item),
    statusLabel: item.statusLabel,
    // Identity first, then the running totals: a live row's meta line had the
    // width for both and was spending it on the elapsed clock alone. Leading
    // with the model also keeps the line still while the clock ticks.
    meta: [
      ...agentIdentityMetaParts(item),
      // Launched without the turn waiting on it: the parent is not blocked
      // here, and the row can outlive the turn.
      ...(live && item.isBackgrounded === true ? ["background"] : []),
      ...formatSubagentMetaParts(item, {
        context: details.context,
        elapsed: live ? formatElapsedDurationLabel(item.createdAt, nowMs ?? Date.now()) : null,
      }),
      ...agentDiffMetaParts(item),
    ],
    timeAt: null,
    task: details.goal,
    // The step the provider reports is the freshest signal; the agent's own
    // streamed prose is the fallback when there is no task stream.
    output: live
      ? (formatLiveAgentStep(item) ??
        (item.liveBody ? normalizeSubagentInlineText(item.liveBody) : null))
      : null,
    tag: null,
    depth: Math.min(Math.max(item.treeDepth ?? 0, 0), MAX_BRANCH_DEPTH),
    item,
    transcriptAvailable: item.agentThreadId !== null,
    stoppableRun: stoppableRun !== null && stoppableRun.canStop ? stoppableRun : null,
  };
}

/**
 * Running first, then waiting, then failed, then completed — the order in
 * which a branch is likely to need attention. Within a group, oldest first;
 * branches with no start time (background runs) keep their incoming order
 * after the timed ones.
 */
export function buildAgentBranches(input: {
  readonly subagents: ReadonlyArray<SubagentProgressItem>;
  /** Background runs that are already listed as subagents, keyed by the tool
   *  call that launched them. Lends each matching row its stop handle. */
  readonly subagentRuns?: ReadonlyMap<string, ThreadBackgroundRunItem> | undefined;
  /** What the rows' times are measured against. A panel that shows them passes
   *  a ticking clock (`useRelativeTimeTick`); left out, they are read once. */
  readonly nowMs?: number | undefined;
}): ReadonlyArray<AgentBranch> {
  const branches = input.subagents.map((item) => ({
    branch: subagentBranch(item, input.nowMs, input.subagentRuns),
    startedAtMs: parseTimestamp(item.createdAt),
  }));

  return branches
    .toSorted((left, right) => {
      const statusComparison = STATUS_ORDER[left.branch.status] - STATUS_ORDER[right.branch.status];
      if (statusComparison !== 0) {
        return statusComparison;
      }
      if (left.startedAtMs === null || right.startedAtMs === null) {
        return left.startedAtMs === right.startedAtMs ? 0 : left.startedAtMs === null ? 1 : -1;
      }
      return left.startedAtMs - right.startedAtMs;
    })
    .map((entry) => entry.branch);
}

/**
 * The mono meta for a finished agent in the history section: `model · effort ·
 * tokens`. The model is shown exactly as the provider stored it
 * (`claude-opus-5`) rather than resolved to a catalog display name -- history is
 * a record of what ran, and the raw slug is the thing that was recorded. Tokens
 * and effort only appear when known. When it ran is not in here: a history row
 * puts that on its own right edge, where a left-sidebar row does.
 */
function formatAgentHistoryMeta(item: SubagentProgressItem): ReadonlyArray<string> {
  const totalTokens = item.telemetry?.totalTokens ?? null;
  return [
    ...agentIdentityMetaParts(item),
    ...(totalTokens !== null && totalTokens > 0
      ? [`${formatContextWindowTokensCompact(totalTokens)} tokens`]
      : []),
    ...agentDiffMetaParts(item),
  ];
}

/**
 * A finished agent from an earlier turn. It renders through the same row as a
 * live branch — the dot dims itself once the status is `completed` — but its
 * meta is a record rather than a running total, and its signal line is what it
 * reported back rather than what it is doing now.
 */
function historyBranch(entry: ThreadSubagentHistoryEntry): AgentSubagentBranch {
  const { item, resultBody } = entry;
  const details = deriveSubagentDisplayDetails(item);
  return {
    kind: "subagent",
    key: `history:${item.id}`,
    status: subagentBranchStatus(item.status),
    name: formatSubagentDisplayName(item),
    statusLabel: item.statusLabel,
    meta: formatAgentHistoryMeta(item),
    timeAt: item.updatedAt,
    // What it was asked to do stays on the record for the row's tooltip; the row
    // itself spends its one prose line on what came back, which is the more
    // useful half and the same slot a live agent puts its progress in.
    task: details.goal,
    output: resultBody === null ? null : formatSubagentReceiptSummary(resultBody),
    tag: null,
    depth: Math.min(Math.max(item.treeDepth ?? 0, 0), MAX_BRANCH_DEPTH),
    item,
    transcriptAvailable: item.agentThreadId !== null,
    // A filed-away agent is not running, so there is nothing to stop.
    stoppableRun: null,
  };
}

export interface AgentsPanelView {
  /** The turn's own agents, in attention order. */
  readonly current: ReadonlyArray<AgentBranch>;
  /** Agents from earlier in the thread, newest first. */
  readonly earlier: ReadonlyArray<AgentSubagentBranch>;
  /** False only when the thread has never run an agent at all. Background
   *  command runs do not appear in this panel at all — the header's activity
   *  chip is their surface. */
  readonly hasAny: boolean;
}

/** `codex` as the panel says it: the provider's own name, capitalised. */
export function providerDisplayLabel(providerLabel: string | null | undefined): string | null {
  const provider = providerLabel?.trim();
  if (!provider) {
    return null;
  }
  return (
    PROVIDER_DISPLAY_NAMES[provider as ProviderDriverKind] ??
    provider.charAt(0).toUpperCase() + provider.slice(1)
  );
}

/**
 * The panel's whole list: the live turn on top, then everything this thread has
 * run before it. The two sources overlap — a live agent is also in the thread's
 * history — so the live record wins, since only it carries streaming output.
 */
export function buildAgentsPanelView(input: {
  readonly subagents: ReadonlyArray<SubagentProgressItem>;
  readonly subagentRuns?: ReadonlyMap<string, ThreadBackgroundRunItem> | undefined;
  readonly history?: ReadonlyArray<ThreadSubagentHistoryEntry> | undefined;
  readonly nowMs?: number | undefined;
}): AgentsPanelView {
  return joinAgentsPanelView(buildAgentBranches(input), buildEarlierAgentBranches(input));
}

/**
 * Everything this thread ran before the live turn, newest first. Needs no
 * clock, so a panel can tick its live half every second without rebuilding
 * this one.
 */
export function buildEarlierAgentBranches(input: {
  readonly subagents: ReadonlyArray<SubagentProgressItem>;
  readonly history?: ReadonlyArray<ThreadSubagentHistoryEntry> | undefined;
}): ReadonlyArray<AgentSubagentBranch> {
  const currentAgentKeys = new Set(input.subagents.map(subagentIdentity));
  return (input.history ?? [])
    .filter((entry) => !currentAgentKeys.has(subagentIdentity(entry.item)))
    .map(historyBranch)
    .toSorted(
      (left, right) =>
        (parseTimestamp(right.item.updatedAt) ?? 0) - (parseTimestamp(left.item.updatedAt) ?? 0),
    );
}

/** The panel's list from its two halves, built apart or together. */
export function joinAgentsPanelView(
  current: ReadonlyArray<AgentBranch>,
  earlier: ReadonlyArray<AgentSubagentBranch>,
): AgentsPanelView {
  return { current, earlier, hasAny: current.length > 0 || earlier.length > 0 };
}

/** `agentThreadId` is the id every other surface addresses an agent by; the
 *  record id is the fallback for an agent whose thread id never arrived. */
function subagentIdentity(item: SubagentProgressItem): string {
  return item.agentThreadId ?? item.id;
}

/** Resolves a drill-in against both sources, so a receipt for an agent that
 *  finished three turns ago opens its inspector just like a live one. */
export function findAgentsPanelSubagent(
  view: AgentsPanelView,
  agentThreadId: string | null,
): SubagentProgressItem | null {
  if (agentThreadId === null) {
    return null;
  }
  for (const branch of [...view.current, ...view.earlier]) {
    if (branch.kind === "subagent" && branch.item.agentThreadId === agentThreadId) {
      return branch.item;
    }
  }
  return null;
}

export type LiveAgentBranchStatus = Extract<AgentBranchStatus, "running" | "waiting">;

export interface LiveAgentStatusRow {
  readonly id: string;
  /** Who the line is while it lives. An agent's record starts as
   *  "pending:<call>" and moves to its thread id once the provider names it;
   *  the key stays the same across that move (liveAgentLineKey). */
  readonly key: string;
  readonly agentThreadId: string | null;
  /** Its own name, else its task in a few words (formatSubagentListName). */
  readonly name: string;
  /** The freshest thing the agent has said it is doing. Null only for an
   *  agent waiting on the user that has said nothing, which the line words as
   *  "Needs you" alone. */
  readonly step: string | null;
  readonly status: LiveAgentBranchStatus;
  /** When it started, for the line's elapsed clock. */
  readonly startedAt: string;
  /** Who runs it (resolveSubagentProvider), for the line's face. */
  readonly provider: SubagentProviderRef | null;
}

export interface LiveAgentStatusRoster {
  readonly rows: ReadonlyArray<LiveAgentStatusRow>;
  readonly hiddenCount: number;
}

/** How many live agents get a line of their own; the rest fold into "+N". */
export const LIVE_AGENT_LINE_LIMIT = 3;

/**
 * A stable, compact roster for the turn's live agents. It follows the panel's
 * status/start-time order rather than update time, so one agent reporting a new
 * step cannot displace another agent's row.
 */
export function formatLiveAgentStatusRows(
  subagents: ReadonlyArray<SubagentProgressItem>,
  limit: number = LIVE_AGENT_LINE_LIMIT,
): LiveAgentStatusRoster {
  const liveBranches = buildAgentBranches({ subagents }).filter((branch) =>
    isLiveAgentBranchStatus(branch.status),
  );
  const visibleLimit = Math.max(0, Math.trunc(limit));
  const agentsBySpawnCall = new Map<string, number>();
  for (const item of subagents) {
    if (item.spawnCallId) {
      agentsBySpawnCall.set(item.spawnCallId, (agentsBySpawnCall.get(item.spawnCallId) ?? 0) + 1);
    }
  }

  return {
    rows: liveBranches.slice(0, visibleLimit).map((branch) => ({
      id: branch.item.id,
      key: liveAgentLineKey(branch.item, agentsBySpawnCall),
      agentThreadId: branch.item.agentThreadId,
      name: formatSubagentListName(branch.item),
      step:
        liveAgentStep(branch.item) ??
        (branch.status === "waiting" ? null : branch.statusLabel.trim() || "Working"),
      status: branch.status === "waiting" ? "waiting" : "running",
      startedAt: branch.item.createdAt,
      provider: resolveSubagentProvider(branch.item),
    })),
    hiddenCount: Math.max(0, liveBranches.length - visibleLimit),
  };
}

/** A live line's key: the call that spawned the agent when that call spawned
 *  it alone, which holds from the pending record to the named one. A call
 *  that spawned several agents can't tell them apart, so each keeps its id. */
function liveAgentLineKey(
  item: SubagentProgressItem,
  agentsBySpawnCall: ReadonlyMap<string, number>,
): string {
  return item.spawnCallId && agentsBySpawnCall.get(item.spawnCallId) === 1
    ? `spawn:${item.spawnCallId}`
    : item.id;
}

/** The step a live agent reports, worded the way the conversation words
 *  steps ("Editing workVan.ts" rather than the full path). */
export function formatLiveAgentStep(item: SubagentProgressItem): string | null {
  const step = item.telemetry?.step?.trim();
  return step ? plainAgentStep(step) : null;
}

/** The provider's reported step, else the agent's own newest prose. */
function liveAgentStep(item: SubagentProgressItem): string | null {
  const step = formatLiveAgentStep(item);
  if (step) {
    return step;
  }
  const line = item.liveBody
    ?.split("\n")
    .map((value) => value.trim())
    .find((value) => value.length > 0);
  return line ? normalizeSubagentInlineText(line) : null;
}

/** One live agent as the header draws it: a face, and a line in its tooltip. */
export interface LiveAgentFace {
  readonly id: string;
  /** Its own name, else its task in a few words (formatSubagentListName). */
  readonly name: string;
  /** Blocked on the user; its face is outlined in amber. */
  readonly waiting: boolean;
  readonly startedAt: string;
  /** Who runs this agent, for its face's mark; null when nothing recorded
   *  says, which leaves the thread's own provider. */
  readonly provider: SubagentProviderRef | null;
}

/** A provider to draw a mark for: the driver, and the exact instance of it
 *  when one is known (an account, a community agent with its own icon). */
export interface SubagentProviderRef {
  readonly driverKind: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId | null;
}

/**
 * The provider that runs an agent, from what the server recorded about it.
 *
 * A launcher that runs another provider's agent names it (a Claude thread
 * launching `codex exec`); that provider has no instance here, so only its
 * driver is known. Otherwise the agent runs on the session that reported it,
 * instance included. An agent recorded before either was tracked resolves to
 * null and the caller falls back to the thread's provider.
 */
export function resolveSubagentProvider(
  item: Pick<
    SubagentProgressItem,
    "agentProvider" | "sessionProvider" | "sessionProviderInstanceId"
  >,
): SubagentProviderRef | null {
  const named = item.agentProvider ?? null;
  const session = item.sessionProvider ?? null;
  if (named !== null && named !== session) {
    return { driverKind: named, instanceId: null };
  }
  return session === null
    ? null
    : { driverKind: session, instanceId: item.sessionProviderInstanceId ?? null };
}

export interface LiveAgentIndicator {
  /** How many agents are live right now; at least 1. */
  readonly count: number;
  /** How many of them are blocked on the user: the only live state that asks
   *  something of them. */
  readonly waitingCount: number;
  /** Every live agent, the ones waiting on the user first and then oldest
   *  first, so a face that asks for something is never folded into "+N". */
  readonly agents: ReadonlyArray<LiveAgentFace>;
}

/**
 * The agents running right now, for the header's agent faces and the sidebar
 * launcher's counts. Null when nothing is live.
 */
export function summarizeLiveAgents(input: {
  readonly subagents: ReadonlyArray<SubagentProgressItem>;
}): LiveAgentIndicator | null {
  // Background command runs deliberately do not count: a CI watcher is not an
  // agent, and every live-agent affordance keyed off this (tab dot, header
  // faces, launcher counts) would otherwise claim one is working.
  const agents = input.subagents
    .flatMap((item): LiveAgentFace[] => {
      const status = subagentBranchStatus(item.status);
      if (!isLiveAgentBranchStatus(status)) {
        return [];
      }
      return [
        {
          id: item.id,
          name: formatSubagentListName(item),
          waiting: status === "waiting",
          startedAt: item.createdAt,
          provider: resolveSubagentProvider(item),
        },
      ];
    })
    .toSorted(
      (left, right) =>
        Number(right.waiting) - Number(left.waiting) ||
        left.startedAt.localeCompare(right.startedAt),
    );
  if (agents.length === 0) {
    return null;
  }
  return {
    count: agents.length,
    waitingCount: agents.filter((agent) => agent.waiting).length,
    agents,
  };
}

const SUBAGENT_RECEIPT_TRUNCATION_MARKER_RE =
  /^\[(?:earlier(?:\s+subagent)?\s+)?output\s+truncated\]$/iu;

/**
 * The one line a finished agent's receipt shows in the conversation: the first
 * line of its result with the markdown that opens it stripped, so a report
 * that starts with `## Findings` or `- Fixed the thing` reads as prose in a
 * row that has no room for formatting. Skips leading truncation markers from
 * tail-trimmed reports so existing history rows still show real text.
 */
export function formatSubagentReceiptSummary(body: string): string | null {
  for (const rawLine of body.split("\n")) {
    const trimmed = rawLine.trim();
    if (SUBAGENT_RECEIPT_TRUNCATION_MARKER_RE.test(trimmed)) {
      continue;
    }
    const plain = trimmed
      .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s+|\d+[.)]\s+)/u, "")
      .replace(/[*_`]/gu, "")
      .trim();
    if (plain.length > 0) {
      return plain;
    }
  }
  return null;
}

/**
 * How a finished agent's receipt says the run behind its report ended. An
 * agent sent back to work after it reported is live again: its record holds
 * only its latest state, so the receipt says the report came in and claims no
 * outcome for it (`status` null).
 */
export function formatSubagentReceiptOutcome(result: Pick<SubagentResultEntry, "status">): {
  readonly status: "completed" | "failed" | "stopped" | null;
  readonly label: string;
} {
  const status = subagentBranchStatus(result.status);
  switch (status) {
    case "completed":
      return { status, label: "Finished" };
    case "failed":
      return { status, label: "Failed" };
    case "stopped":
      return { status, label: "Stopped" };
    default:
      return { status: null, label: "Reported back" };
  }
}

/**
 * Whether the rail has anything live to show right now. The panel's header
 * node and the rail tab's node read from this so they never disagree.
 */
/** Whether an actual agent is running. Background command runs do not count —
 *  see summarizeLiveAgents — so the Agents tab's live dot and its auto-open
 *  never fire for a plain background command. */
export function hasRunningAgentActivity(input: {
  readonly subagents: ReadonlyArray<SubagentProgressItem>;
}): boolean {
  return input.subagents.some((item) => subagentBranchStatus(item.status) === "running");
}

function parseTimestamp(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/** The subagents a turn spawned, for the timeline's per-turn activity row. */
export function selectSubagentsForTurns(
  subagents: ReadonlyArray<SubagentProgressItem>,
  turnIds: ReadonlySet<TurnId>,
): ReadonlyArray<SubagentProgressItem> {
  if (turnIds.size === 0) {
    return [];
  }
  return subagents.filter((item) => item.turnId !== null && turnIds.has(item.turnId));
}

/** The subagents a turnless activity group references by spawn call. A
 *  background agent's stream lands between turns, so the group at the tail of
 *  the conversation can only name its agents through the spawn ids its rows
 *  carry. Matches every identity a roster item answers to: Claude reuses the
 *  spawn tool_use id as the agent id, Codex children have their own ids. */
function selectSubagentsForSpawnIds(
  subagents: ReadonlyArray<SubagentProgressItem>,
  spawnCallIds: ReadonlySet<string>,
): ReadonlyArray<SubagentProgressItem> {
  if (spawnCallIds.size === 0) {
    return [];
  }
  return subagents.filter(
    (item) =>
      (item.spawnCallId != null && spawnCallIds.has(item.spawnCallId)) ||
      spawnCallIds.has(item.id) ||
      (item.agentThreadId !== null && spawnCallIds.has(item.agentThreadId)),
  );
}

/**
 * The agents a turn's activity row summarizes.
 *
 * Live turn-agent state only describes the turn in flight: it is scoped to the
 * latest turn and drops settled agents once that turn ends, so after a reload it
 * knows nothing at all. A settled turn's tracker therefore reads the thread's
 * durable agent history — the same records the panel's history section lists,
 * each already tagged with the turn that spawned it.
 *
 * Both sources are consulted for every turn and the live record wins per agent,
 * because only it carries streaming status and telemetry. History then fills in
 * every agent the live state no longer knows about, which is all of them on a
 * cold load and none of them mid-turn.
 */
export function selectTurnAgents(input: {
  readonly live: ReadonlyArray<SubagentProgressItem>;
  readonly history: ReadonlyArray<ThreadSubagentHistoryEntry> | undefined;
  readonly turnIds: ReadonlySet<TurnId>;
  /** Spawn-call fallback for turnless groups; see selectSubagentsForSpawnIds. */
  readonly spawnCallIds?: ReadonlySet<string>;
}): ReadonlyArray<SubagentProgressItem> {
  const spawnCallIds = input.spawnCallIds ?? new Set<string>();
  const select = (subagents: ReadonlyArray<SubagentProgressItem>) => {
    const byTurn = selectSubagentsForTurns(subagents, input.turnIds);
    const turnIdentities = new Set(byTurn.map(subagentIdentity));
    return [
      ...byTurn,
      // The spawn fallback only names agents no turn claims. An agent with a
      // turn attribution is already summarized by the group that owns that
      // turn's tracker; re-selecting it here would render a second "Agent
      // working" tracker under the turnless tail group its background stream
      // creates below the settled response.
      ...selectSubagentsForSpawnIds(subagents, spawnCallIds).filter(
        (item) => item.turnId === null && !turnIdentities.has(subagentIdentity(item)),
      ),
    ];
  };
  const live = select(input.live);
  if (input.history === undefined || input.history.length === 0) {
    return live;
  }
  return mergeSubagentLists(live, select(input.history.map((entry) => entry.item)));
}

/** `primary`, then each agent of `extra` it does not already hold. The primary
 *  record wins per agent, so pass the live one first: only it carries
 *  streaming status and telemetry. */
export function mergeSubagentLists(
  primary: ReadonlyArray<SubagentProgressItem>,
  extra: ReadonlyArray<SubagentProgressItem>,
): ReadonlyArray<SubagentProgressItem> {
  if (extra.length === 0) {
    return primary;
  }
  const identities = new Set(primary.map(subagentIdentity));
  return [...primary, ...extra.filter((item) => !identities.has(subagentIdentity(item)))];
}

/** What a turn's tracker can name an agent still working by: the turn that
 *  spawned it, or for a turnless group, any id its spawn call answers to (see
 *  selectSubagentsForSpawnIds). A tracker that names one hands its chip to the
 *  working row until the last of them lands. */
export interface LiveAgentTrackerKeys {
  readonly turnIds: ReadonlySet<TurnId>;
  readonly spawnCallIds: ReadonlySet<string>;
}

export const NO_LIVE_AGENT_TRACKER_KEYS: LiveAgentTrackerKeys = {
  turnIds: new Set(),
  spawnCallIds: new Set(),
};

/**
 * The keys of the agents still working, as one line per key, sorted: equal
 * exactly when the keys are. A memo keyed on it re-derives the rows when an
 * agent starts or lands, not on every step an agent reports.
 */
export function liveAgentTrackerSignature(subagents: ReadonlyArray<SubagentProgressItem>): string {
  const keys = new Set<string>();
  for (const item of subagents) {
    // The same test that keeps the working row up for agents (liveAgentCount).
    if (!isActiveSubagentStatus(item.status)) {
      continue;
    }
    if (item.turnId !== null) {
      keys.add(`turn ${item.turnId}`);
      continue;
    }
    // Only a turnless agent is named by spawn id, as in selectTurnAgents.
    for (const id of [item.id, item.spawnCallId, item.agentThreadId]) {
      if (id != null) keys.add(`spawn ${id}`);
    }
  }
  return [...keys].toSorted().join("\n");
}

export function parseLiveAgentTrackerSignature(signature: string): LiveAgentTrackerKeys {
  if (signature.length === 0) {
    return NO_LIVE_AGENT_TRACKER_KEYS;
  }
  const turnIds = new Set<TurnId>();
  const spawnCallIds = new Set<string>();
  for (const key of signature.split("\n")) {
    const [kind, ...rest] = key.split(" ");
    const id = rest.join(" ");
    if (kind === "turn") turnIds.add(TurnId.make(id));
    else spawnCallIds.add(id);
  }
  return { turnIds, spawnCallIds };
}

/**
 * The turn row's compact read: how many agents ran, how they settled, and how
 * many are asking for something. Counts that are zero stay out of the line.
 */
export function summarizeTurnAgents(
  subagents: ReadonlyArray<SubagentProgressItem>,
): TurnAgentSummary | null {
  if (subagents.length === 0) {
    return null;
  }

  const statuses = subagents.map((item) => subagentBranchStatus(item.status));
  const countOf = (status: AgentBranchStatus) =>
    statuses.filter((candidate) => candidate === status).length;
  const doneCount = countOf("completed");
  const failedCount = countOf("failed");
  const runningCount = countOf("running");
  const stoppedCount = countOf("stopped");
  const waitingCount = countOf("waiting");
  const hasMixedStates = doneCount + failedCount + stoppedCount + waitingCount > 0;

  const part = (text: string, tone: TurnAgentSummaryTone = "default"): TurnAgentSummaryPart => ({
    text,
    tone,
  });
  const parts = [
    part(pluralize(statuses.length, "subagent")),
    runningCount > 0 && hasMixedStates ? part(`${runningCount} running`) : null,
    doneCount > 0 ? part(`${doneCount} done`) : null,
    failedCount > 0 ? part(`${failedCount} failed`, "destructive") : null,
    stoppedCount > 0 ? part(`${stoppedCount} stopped`) : null,
    waitingCount > 0 ? part(`${waitingCount} needs you`, "warning") : null,
  ].filter((candidate): candidate is TurnAgentSummaryPart => candidate !== null);

  return {
    parts,
    text: parts.map((candidate) => candidate.text).join(" · "),
    total: statuses.length,
  };
}

/** One row of the overview's strand drawing: an agent, or a workflow run. */
export type AgentsOverviewEntry =
  | {
      readonly kind: "agent";
      readonly key: string;
      readonly branch: AgentSubagentBranch;
      /** 1 on the trunk, 2 and up for children (capped: deep trees share a lane). */
      readonly lane: number;
      /** What it reported back, as one line, once it has. */
      readonly receipt: string | null;
    }
  | {
      readonly kind: "workflow";
      readonly key: string;
      readonly run: OrchestrationWorkflowRun;
      readonly lane: 1;
    };

export interface AgentsOverview {
  /** The latest turn's agents and workflow runs in the order they started,
   *  each child right under the agent that started it. */
  readonly turn: ReadonlyArray<AgentsOverviewEntry>;
  /** Everything before it, newest first, on the trunk itself. */
  readonly earlier: ReadonlyArray<AgentsOverviewEntry>;
  readonly runningCount: number;
  readonly waitingCount: number;
  /** False only when the thread has never run an agent or a workflow. */
  readonly hasAny: boolean;
}

/** The deepest lane a child is drawn on; deeper ones share it. */
const MAX_OVERVIEW_LANE = 3;

function workflowStartedAtMs(run: OrchestrationWorkflowRun): number {
  return parseTimestamp(run.startedAt) ?? 0;
}

function workflowSettledAtMs(run: OrchestrationWorkflowRun): number {
  return parseTimestamp(run.endedAt ?? run.updatedAt) ?? workflowStartedAtMs(run);
}

/**
 * The overview the Agents tab draws as strands. The live roster (`branches`,
 * one per current subagent) keeps its live state and stop handles; the
 * thread's history lends each finished one what it reported back. A workflow
 * run belongs to the turn while it runs or when it ran in `activeTurnId`;
 * every other run files under Earlier, so no run disappears.
 */
export function buildAgentsOverview(input: {
  readonly branches: ReadonlyArray<AgentSubagentBranch>;
  readonly earlier: ReadonlyArray<AgentSubagentBranch>;
  readonly history?: ReadonlyArray<ThreadSubagentHistoryEntry> | undefined;
  readonly workflowRuns?: ReadonlyArray<OrchestrationWorkflowRun> | undefined;
  readonly activeTurnId?: TurnId | null | undefined;
}): AgentsOverview {
  const receipts = new Map<string, string | null>();
  for (const entry of input.history ?? []) {
    if (entry.resultBody !== null) {
      receipts.set(subagentIdentity(entry.item), formatSubagentReceiptSummary(entry.resultBody));
    }
  }

  // Once the turn settles its finished agents leave the live roster and live
  // on only in the history; they still belong to the turn.
  const inLatestTurn = (branch: AgentSubagentBranch) =>
    input.activeTurnId != null && branch.item.turnId === input.activeTurnId;
  const roster = [...input.branches, ...input.earlier.filter(inLatestTurn)];
  const olderHistory = input.earlier.filter((branch) => !inLatestTurn(branch));
  // What a settled agent reported back: a finished one's result, a failed
  // one's error.
  const receiptFor = (branch: AgentSubagentBranch): string | null =>
    branch.status === "completed" || branch.status === "failed"
      ? (receipts.get(subagentIdentity(branch.item)) ?? null)
      : null;

  // Who started whom: a child names its parent's path, within the same turn.
  const byPath = new Map<string, AgentSubagentBranch>();
  for (const branch of roster) {
    const path = branch.item.agentPath?.trim();
    if (path) {
      byPath.set(`${branch.item.turnId ?? ""}|${path}`, branch);
    }
  }
  const parentOf = (branch: AgentSubagentBranch): AgentSubagentBranch | null => {
    const parentPath = branch.item.parentAgentPath?.trim();
    if (!parentPath) {
      return null;
    }
    const parent = byPath.get(`${branch.item.turnId ?? ""}|${parentPath}`) ?? null;
    return parent === branch ? null : parent;
  };
  const children = new Map<AgentSubagentBranch, AgentSubagentBranch[]>();
  const roots: AgentSubagentBranch[] = [];
  for (const branch of roster) {
    const parent = parentOf(branch);
    if (parent === null) {
      roots.push(branch);
    } else {
      const siblings = children.get(parent) ?? [];
      siblings.push(branch);
      children.set(parent, siblings);
    }
  }
  const startedAt = (branch: AgentSubagentBranch): number =>
    parseTimestamp(branch.item.createdAt) ?? Number.MAX_SAFE_INTEGER;
  const byStart = (left: AgentSubagentBranch, right: AgentSubagentBranch) =>
    startedAt(left) - startedAt(right);

  const agentEntry = (branch: AgentSubagentBranch, lane: number): AgentsOverviewEntry => ({
    kind: "agent",
    key: branch.key,
    branch,
    lane,
    receipt: receiptFor(branch),
  });
  const visited = new Set<AgentSubagentBranch>();
  const subtree = (branch: AgentSubagentBranch, depth: number): AgentsOverviewEntry[] => {
    if (visited.has(branch)) {
      return [];
    }
    visited.add(branch);
    const own = agentEntry(branch, 1 + Math.min(depth, MAX_OVERVIEW_LANE - 1));
    const kids = (children.get(branch) ?? []).toSorted(byStart);
    return [own, ...kids.flatMap((child) => subtree(child, depth + 1))];
  };

  const turnRuns: OrchestrationWorkflowRun[] = [];
  const earlierRuns: OrchestrationWorkflowRun[] = [];
  for (const run of input.workflowRuns ?? []) {
    const inTurn =
      run.status === "running" ||
      (input.activeTurnId != null && run.turnId !== null && run.turnId === input.activeTurnId);
    (inTurn ? turnRuns : earlierRuns).push(run);
  }

  // Roots and this turn's runs share the trunk, in the order they started.
  type Root =
    | { readonly at: number; readonly branch: AgentSubagentBranch }
    | { readonly at: number; readonly run: OrchestrationWorkflowRun };
  const rootItems: Root[] = [
    ...roots.map((branch) => ({ at: startedAt(branch), branch })),
    ...turnRuns.map((run) => ({ at: workflowStartedAtMs(run), run })),
  ].toSorted((left, right) => left.at - right.at);
  const turn: AgentsOverviewEntry[] = rootItems.flatMap((root): AgentsOverviewEntry[] =>
    "run" in root
      ? [{ kind: "workflow", key: `workflow:${root.run.taskId}`, run: root.run, lane: 1 }]
      : subtree(root.branch, 0),
  );
  // A cycle in recorded parentage would leave agents unvisited; keep them.
  for (const branch of roster.toSorted(byStart)) {
    if (!visited.has(branch)) {
      turn.push(...subtree(branch, 0));
    }
  }

  type Dated = { readonly at: number; readonly entry: AgentsOverviewEntry };
  const earlier: AgentsOverviewEntry[] = [
    ...olderHistory.map((branch): Dated => ({
      at: parseTimestamp(branch.item.updatedAt) ?? 0,
      entry: { kind: "agent", key: branch.key, branch, lane: 1, receipt: receiptFor(branch) },
    })),
    ...earlierRuns.map((run): Dated => ({
      at: workflowSettledAtMs(run),
      entry: { kind: "workflow", key: `workflow:${run.taskId}`, run, lane: 1 },
    })),
  ]
    .toSorted((left, right) => right.at - left.at)
    .map((dated) => dated.entry);

  return {
    turn,
    earlier,
    runningCount:
      input.branches.filter((branch) => branch.status === "running").length +
      turnRuns.filter((run) => run.status === "running").length,
    waitingCount: input.branches.filter((branch) => branch.status === "waiting").length,
    hasAny: turn.length > 0 || earlier.length > 0,
  };
}
