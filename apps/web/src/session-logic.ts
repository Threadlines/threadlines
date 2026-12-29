import { readToolImages, type ToolImagePreview } from "@threadlines/shared/chatMedia";

export { isWholeBase64 } from "@threadlines/shared/chatMedia";
import { checkBackActivityLabel } from "./components/chat/checkBacks";
import { saysBackgrounded } from "./components/chat/shellCommands";
import * as Option from "effect/Option";
import { formatWorkflowProgress } from "@threadlines/shared/workflowRuns";
import * as Schema from "effect/Schema";
import * as Arr from "effect/Array";
import { compareTranscriptPosition } from "@threadlines/shared/transcriptOrder";
import { isTurnAside } from "@threadlines/shared/transcriptRevert";
import { isAgentOrigin } from "@threadlines/shared/roomAgentRequests";
import { isMcpAppResourceUri } from "@threadlines/shared/mcpApps";
import { isWindowsAbsolutePath } from "@threadlines/shared/path";
import {
  type McpAppRef,
  type OrchestrationAgentPage,
  type OrchestrationWorkflowRun,
  type OrchestrationCommandRequest,
  isToolLifecycleItemType,
  type MessageId,
  ModelSelection,
  isProviderDriverKind,
  isProviderInstanceId,
  type MessageAgentModel,
  type OrchestrationAwaitedBackgroundTask,
  type OrchestrationLatestTurn,
  type OrchestrationSubagent,
  CHECKPOINT_FILES_ACTIVITY_ID_PREFIX,
  type OrchestrationThreadActivity,
  ProviderApprovalDecision,
  ProviderDriverKind,
  ProviderInstanceId,
  type ThreadForkContextPayload,
  type ThreadParticipantId,
  ThreadForkSeedOutcomeActivityKind,
  ThreadNativeSessionFellBackActivityKind,
  type ThreadForkSeedOutcomePayload,
  type ToolLifecycleItemType,
  type ThreadId,
  type TurnId,
} from "@threadlines/contracts";
import {
  countUnifiedDiffStats,
  type DiffLineStats,
  type FileChangeStat,
} from "@threadlines/shared/diffStats";
import {
  isProviderAuthErrorMessage,
  providerAuthReconnectCommand,
} from "@threadlines/shared/providerAuth";
import {
  claudeSubagentActivityItem,
  claudeSubagentNotificationTaskId,
  isClaudeAgentTaskPayload,
  isClaudeSubagentToolName,
  isSpawnAgentTool,
  normalizeStatusToken,
} from "@threadlines/shared/claudeSubagentActivity";
import { isRootAgentPath } from "@threadlines/shared/subagentPath";
import { isSubagentWaitPoll, reportedSubagentStatus } from "@threadlines/shared/subagentProjection";
import {
  extensionMcpOAuthActionIntent,
  extensionMcpOAuthActionLabel,
  providerMcpLoginCommand,
  type ExtensionMcpLoginProvider,
  type ExtensionMcpOAuthActionIntent,
} from "./mcpAuthStatus";
import { filterSupersededManualContextCompactionActivities } from "./lib/contextCompactionActivities";
import { formatContextWindowTokens } from "./lib/contextWindow";
import { keyedMemo } from "./lib/derivationMemo";
import {
  THREAD_MOVE_FAILED_ACTIVITY_KIND,
  THREAD_MOVE_NOT_STARTED_ACTIVITY_KIND,
  THREAD_MOVED_IN_ACTIVITY_KIND,
} from "./threadMove";

import { workLogQuestion, type WorkLogQuestion } from "./questionReply";
import type {
  ChatMessage,
  ProposedPlan,
  SessionPhase,
  Thread,
  ThreadSession,
  TurnDiffSummary,
} from "./types";
import {
  compareActivitiesByOrder,
  findLatestProposedPlan,
  isLatestTurnSettled,
  readApprovalRequestKind,
  toLatestProposedPlanState,
  type LatestProposedPlanState,
  type LatestTurnTiming,
  type PendingApproval,
  type SessionLifecycleState,
} from "./sessionShellLogic";

export {
  PROVIDER_OPTIONS,
  derivePendingApprovals,
  derivePendingUserInputs,
  describedAwaitedTasks,
  findLatestProposedPlan,
  formatAwaitedTasks,
  formatBackgroundWaitWord,
  hasActionableProposedPlan,
  isBlockingUserInput,
  isLatestTurnSettled,
  isWaitingOnBackgroundTasks,
  sumTurnDiffStats,
  type LatestProposedPlanState,
  type PendingApproval,
  type PendingUserInput,
  type PendingWorkflowApproval,
  type ProviderPickerKind,
} from "./sessionShellLogic";

export type WorkLogImagePreview = ToolImagePreview;

export interface ProviderAuthReconnectAction {
  provider: ProviderDriverKind;
  command: string;
  message: string;
  /** The added agent whose sign-in failed; absent for the thread's own. */
  participantId?: ThreadParticipantId | undefined;
}

export interface McpAuthReconnectAction {
  provider: ProviderDriverKind;
  providerInstanceId?: ProviderInstanceId | undefined;
  serverName: string;
  serverLabel: string;
  intent: ExtensionMcpOAuthActionIntent;
  actionLabel: string;
  message: string;
  terminalCommand: string;
}

export interface WorkLogMcpCall {
  readonly server: string;
  readonly tool: string;
  readonly arguments?: unknown;
}

export interface WorkLogWebLink {
  readonly url: string;
  readonly title?: string;
  readonly viewed?: boolean;
}

export interface WorkLogEntry {
  webLinks?: ReadonlyArray<WorkLogWebLink>;
  id: string;
  /** The app a finished MCP tool call's tool ships: the chat shows it as a
   *  card under the step. */
  mcpApp?: McpAppRef;
  eventSequence?: number | undefined;
  createdAt: string;
  /** Provider-stamped lifecycle completion time. Combined with `createdAt`
   *  after started/completed rows collapse to produce an accurate duration. */
  completedAt?: string;
  /** When its call came back, for a command that went on in the background:
   *  `completedAt` is then when the command really ended. */
  backgroundedAt?: string;
  label: string;
  detail?: string;
  command?: string;
  rawCommand?: string;
  commandCwd?: string;
  /** The plain label the agent wrote for a shell command ("Check both PRs'
   *  branches on GitHub"). Claude writes one for nearly every command; Codex
   *  writes none, and the timeline reads its wording off the command. */
  description?: string;
  /** Tail of the streamed command output, retained for inline failure
   *  context and the expandable output view on command rows. */
  outputPreview?: string;
  /** ISO timestamp of the latest streamed command output update, when available. */
  outputUpdatedAt?: string;
  /** What the call last said about its progress while it ran ("Scanning 3 of
   *  10"), kept when a later update of the same call replaces `detail`. */
  progressText?: string;
  /**
   * What an MCP tool call answered, as text: its structured result when the
   * provider kept one (Codex), else its text content (Codex, Claude's
   * `tool_result`). Set only for MCP calls; the chat reads Threadlines' own
   * room tools' results from it.
   */
  toolResult?: string;
  exitCode?: number;
  changedFiles?: ReadonlyArray<string>;
  /** Exact per-file +/- counts reported by the provider for this tool call.
   *  Preferred over checkpoint-derived turn diffs when present. */
  changedFileStats?: ReadonlyArray<FileChangeStat>;
  images?: ReadonlyArray<WorkLogImagePreview>;
  /** Structured MCP call identity when the provider reported it directly
   *  (`server`, `tool`, and `arguments`), so wording does not rely on
   *  regex-parsing `detail`. */
  mcpCall?: WorkLogMcpCall;
  tone: "thinking" | "tool" | "info" | "warning" | "error";
  toolTitle?: string;
  /** The projected activity kind this row was derived from. Every derived entry
   *  carries one; it is optional here only so hand-built entries (tests,
   *  synthesized summary rows) do not have to invent an activity. */
  activityKind?: OrchestrationThreadActivity["kind"];
  /** What a finished task was, in the provider's words: `local_bash` for a
   *  shell command. */
  taskType?: string;
  itemType?: ToolLifecycleItemType;
  /** Whether a subagent tool row creates an agent or only coordinates one.
   *  Coordination calls stay in the transcript without inflating delegation
   *  counts in the compact activity summary. */
  subagentOperation?: "delegation" | "coordination";
  /** Set when this row narrates a spawned subagent's own activity rather than
   *  the main model's. Drives the indented child-row rendering in the
   *  timeline. */
  subagentTask?: { subagentType: string | null; toolUseId: string | null };
  /** The spawned agent this row's activity actually belongs to, as stamped by
   *  the provider. Unlike `subagentTask` — which a parent's own Task tool rows
   *  also carry — this is set only when the work was done BY the child, so it
   *  is the test for "this is not the main agent's activity". The conversation
   *  excludes these rows; the rail's Agents tab owns them. */
  sourceAgentThreadId?: string;
  /** Spawn call of the agent whose conversation started this background task
   *  (e.g. a test run the agent kicked off). Set only on task rows the
   *  provider stamped with an owner; the rail's per-agent work view includes
   *  these rows alongside the `sourceAgentThreadId` ones. */
  ownerAgentToolUseId?: string;
  /** Provider tool call id backing this row, when the activity carried one.
   *  Lets the timeline correlate a subagent lane with its spawn row. */
  toolCallId?: string;
  /** Provider agent ids spawned by this collab tool call, correlated from
   *  task activities. Drives the on-demand nested transcript fetch. */
  spawnedAgentIds?: ReadonlyArray<string>;
  requestKind?: PendingApproval["requestKind"];
  executionState?: "running" | "completed" | "failed";
  /** When the step stood still for the user's answer to an approval, in
   *  milliseconds, in order and apart. Its time leaves these out. */
  approvalWaits?: ReadonlyArray<ApprovalWait>;
  /** The command has no result, whatever `executionState` says: it went on in
   *  the background or the chat moved on while it ran, or it was stopped. */
  unfinished?: "running" | "stopped";
  /** On an error that came without its turn, as most do: the agent its message
   *  went to, which it stays under once the chat goes on with another. On the
   *  request that starts a turn: the agent it names. */
  sentTo?: MessageAgentModel;
  /** Set on a failed step that never ran because something turned it down:
   *  it reads as blocked, not as something that went wrong. */
  blocked?: WorkLogStepBlock;
  authReconnect?: ProviderAuthReconnectAction;
  mcpAuthReconnect?: McpAuthReconnectAction;
  providerLifecyclePhase?: "preparing" | "waiting-for-model" | "provider-status";
  /** Dynamic anchor label for `provider-status` entries (the provider's own words). */
  providerLifecycleLabel?: string;
  /** True while this row is the provider's private (content-free) reasoning.
   *  The chat renders no row for it — the working anchor's status label names
   *  the state instead — and the entry leaves the log if the thinking
   *  completes without ever producing a readable summary. */
  redactedThinking?: boolean;
  turnId?: TurnId | null;
  modelFallback?: ModelFallbackState;
  /** What the step says about a question to the user (questionReply.ts). */
  question?: WorkLogQuestion;
}

export type ApprovalWait = readonly [from: number, to: number];

/** Who turned a step down: the provider's auto-mode reviewer, one of its
 *  other safety checks, the user, or something that did not say (Claude
 *  Code's worktree and sleep guards, a Codex step declined before it ran). */
export interface WorkLogStepBlock {
  readonly by: "auto-mode" | "safety-check" | "user" | "other";
  /** The reviewer's own reason ("Production Deploy"), when it gave one. */
  readonly reason?: string;
}

export interface ModelFallbackState {
  requestedModel: string;
  activeModel: string;
  reason: string | null;
  detail: string | null;
  createdAt: string;
  turnId: TurnId | null;
}

export type ActiveModelFallbackState = ModelFallbackState;

interface DerivedWorkLogEntry extends WorkLogEntry {
  activityKind: OrchestrationThreadActivity["kind"];
  collapseKey?: string;
  browserReceipt?: BrowserReceipt;
  /** The shell command a finished background task belongs to (Claude reports
   *  long and backgrounded commands as tasks as well as tool calls). */
  taskToolUseId?: string;
  taskStatus?: string;
}

interface BrowserReceipt {
  tabId: string;
  openedUrl: string | null;
  finalUrl: string | null;
  verifications: ReadonlyArray<string>;
  tabClosed: boolean;
  panelOpen: boolean | null;
}

export type ActivePlanStepStatus = "pending" | "inProgress" | "completed";

export interface ActivePlanStep {
  step: string;
  status: ActivePlanStepStatus;
  /** When the step went in progress in the turn it is being worked in. Null
   *  when no update ever showed it in progress (providers sometimes tick
   *  several steps done at once), so its duration is unknown rather than
   *  guessed. */
  startedAt: string | null;
  /** When an update first showed the step done; null until then. */
  completedAt: string | null;
}

export interface ActivePlanState {
  /** When the newest version of the plan arrived. */
  createdAt: string;
  /** When this plan was first written in the turn that last updated it. The
   *  plan's elapsed time counts from here, so a plan carried over from an
   *  earlier turn does not count the hours the thread sat idle. */
  startedAt: string;
  turnId: TurnId | null;
  explanation?: string | null;
  steps: ActivePlanStep[];
}

export type SubagentProgressStatus =
  | "starting"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "interrupted";

/** Live counters a provider reports for a running agent. Claude streams these
 *  on every `task.progress`; providers without task telemetry leave them null. */
export interface SubagentTelemetry {
  /** What the agent is doing right now, e.g. "Running the test suite". */
  step: string | null;
  totalTokens: number | null;
  toolUses: number | null;
  durationMs: number | null;
  /** Lines this agent added/removed, summed over the edits attributed to it.
   *  Like the thread's own rollup, an edit that touches a file twice counts
   *  twice — these are the size of the work, not a diff against a baseline. */
  additions: number | null;
  deletions: number | null;
}

export interface SubagentProgressItem {
  id: string;
  agentThreadId: string | null;
  /** Provider id that addresses this agent's transcript. Claude names each
   *  transcript after the task id it reports on the task stream, which differs
   *  from the spawning tool call id this record is keyed by; Codex addresses
   *  transcripts by the child thread id, which is already the record id. */
  transcriptAgentId: string | null;
  /** Tool call that spawned this agent. Providers that launch an agent through
   *  an ordinary tool (a background `codex exec`) also report it on the task
   *  stream under the same id, which is how the plain run row is matched to
   *  this record. */
  spawnCallId?: string | null;
  /** Who runs this agent, as the server records it (see OrchestrationSubagent):
   *  the provider its launcher named when that is not the launching session's
   *  own (a Claude thread launching a Codex agent), and the provider and
   *  instance of the session that reported it. All absent on agents recorded
   *  before this was tracked; those ran on their thread's provider. */
  agentProvider?: ProviderDriverKind | null;
  sessionProvider?: ProviderDriverKind | null;
  sessionProviderInstanceId?: ProviderInstanceId | null;
  /** Stable V2 hierarchy path (for example `/root/research/database`). */
  agentPath?: string | null;
  parentAgentPath?: string | null;
  /** Visual nesting below the first child of `/root`. */
  treeDepth?: number;
  /** See OrchestrationSubagent.isBackgrounded. */
  isBackgrounded?: boolean;
  turnId: TurnId | null;
  label: string;
  nickname?: string | null;
  role: string | null;
  objective: string | null;
  status: SubagentProgressStatus;
  statusLabel: string;
  model: string | null;
  reasoningEffort: string | null;
  /** Latest streamed message from the still-running agent
   *  (`forwardSubagentText`); null once the terminal result lands. */
  liveBody: string | null;
  /** Provider task counters, when the provider reports them. */
  telemetry: SubagentTelemetry | null;
  createdAt: string;
  updatedAt: string;
}

export interface SubagentProgressBadgeState {
  label: string;
  ariaLabel: string;
  tone: "active" | "complete" | "warning" | "idle";
  pulse: boolean;
}

export interface SubagentProgressState {
  items: SubagentProgressItem[];
  activeCount: number;
  completedCount: number;
  failedCount: number;
  stoppedCount: number;
  totalCount: number;
  summary: string;
  badge: SubagentProgressBadgeState;
}

export interface SubagentResultEntry {
  id: string;
  eventSequence?: number | undefined;
  createdAt: string;
  turnId: TurnId | null;
  agentThreadId: string;
  label: string;
  nickname?: string | null;
  role: string | null;
  objective: string | null;
  /** The agent's lifecycle status now. Settled, it is how the run behind this
   *  report ended: a failed or stopped agent files a report too, and its
   *  receipt must not read as a success. An agent sent back to work is live
   *  again, and nothing on record says how its earlier run ended. */
  status: SubagentProgressStatus;
  /** Who ran it, for its mark (see SubagentProgressItem). */
  agentProvider?: ProviderDriverKind | null;
  sessionProvider?: ProviderDriverKind | null;
  sessionProviderInstanceId?: ProviderInstanceId | null;
  body: string;
  model: string | null;
  reasoningEffort: string | null;
}

export interface SubagentLiveEntry {
  id: string;
  eventSequence?: number | undefined;
  createdAt: string;
  turnId: TurnId | null;
  agentThreadId: string;
  label: string;
  nickname?: string | null;
  role: string | null;
  objective: string | null;
  body: string;
  model: string | null;
  reasoningEffort: string | null;
}

export function formatSubagentDisplayName(input: {
  label: string;
  nickname?: string | null;
  role?: string | null;
}): string {
  const nickname = asTrimmedString(input.nickname);
  if (nickname) {
    return nickname;
  }

  const role = asTrimmedString(input.role);
  if (role) {
    return formatSubagentNameToken(role) ?? "Subagent";
  }

  const label = asTrimmedString(input.label);
  const labelWithoutSuffix = label?.replace(/\s+subagent$/iu, "").trim();
  if (labelWithoutSuffix && labelWithoutSuffix.toLowerCase() !== "subagent") {
    return labelWithoutSuffix;
  }

  return "Subagent";
}

const MAX_SUBAGENT_TASK_NAME_LENGTH = 120;
const MAX_SUBAGENT_PROMPT_NAME_LENGTH = 80;

/** A `codex exec` launch, wherever a command can start. Runs recorded before
 *  their prompt was read keep this in place of a task, and it is no name. */
const CODEX_LAUNCH_COMMAND =
  /(?:^|[;&|\n][ \t]*|\b(?:timeout|gtimeout)[ \t]+\S+[ \t]+|\b(?:env|nohup)[ \t]+)codex[ \t]+(?:exec|e)[ \t]/u;

/** What providers call an agent with no specialty. Naming one says nothing the
 *  provider's own mark doesn't. */
const PLAIN_SUBAGENT_KINDS: ReadonlySet<string> = new Set([
  "general purpose",
  "general",
  "worker",
  "claude",
  "codex",
]);

/** An agent's kind in words, unless it is one that says nothing. */
function specialSubagentKind(role: string | null | undefined): string | null {
  const kind = formatSubagentNameToken(role ?? "");
  return kind === null || PLAIN_SUBAGENT_KINDS.has(kind.toLowerCase()) ? null : kind;
}

/**
 * An agent's whole task as its name, when it was given one short enough to
 * read as a title ("Research Effect 4 stable upgrade"). A lone slug
 * (`auth_audit`) reads as words.
 */
export function formatSubagentTaskName(objective: string | null): string | null {
  const task = objective?.trim() ?? "";
  if (task.length === 0 || /[\r\n]/u.test(task) || CODEX_LAUNCH_COMMAND.test(task)) {
    return null;
  }
  const title = task.replace(/\s+/gu, " ");
  if (title.length > MAX_SUBAGENT_TASK_NAME_LENGTH) {
    return null;
  }
  return /^[\p{L}\p{N}]+(?:[_-][\p{L}\p{N}]+)+$/u.test(title)
    ? (formatSubagentNameToken(title) ?? title)
    : title;
}

/**
 * The first sentence of a whole prompt, up to any aside, as a name: "Review
 * the last commit on this branch" from "Review the last commit on this branch
 * (run `git show`). It is…".
 */
function formatSubagentPromptName(objective: string | null): string | null {
  if (!objective || CODEX_LAUNCH_COMMAND.test(objective)) {
    return null;
  }
  const isLabel = (text: string) => text.split(" ").length < 3;
  const upTo = (text: string, end: RegExp) => {
    const index = text.search(end);
    return index === -1 ? text : text.slice(0, index);
  };
  for (const rawLine of objective.split("\n")) {
    const line = rawLine
      .replace(/^[\s#>*-]+/u, "")
      .replace(/\s+/gu, " ")
      .trim();
    // "# Task", "Context:" and "<task>" head a prompt without saying it.
    const heads = /^\s*#/u.test(rawLine) || line.endsWith(":");
    if (line.length === 0 || (heads && isLabel(line)) || /^<[^<>]*>$/u.test(line)) {
      continue;
    }
    const sentence = upTo(line, /[.?!:;](?: |$)| \(/u);
    // "Goal: fix the login button" runs past its own label.
    const name =
      line[sentence.length] === ":" && isLabel(sentence)
        ? upTo(line, /[.?!;](?: |$)| \(/u)
        : sentence;
    if (name.length <= MAX_SUBAGENT_PROMPT_NAME_LENGTH) {
      return name || null;
    }
    const clipped = name.slice(0, MAX_SUBAGENT_PROMPT_NAME_LENGTH);
    const lastSpace = clipped.lastIndexOf(" ");
    return `${lastSpace > 0 ? clipped.slice(0, lastSpace) : clipped}…`;
  }
  return null;
}

/**
 * What the app calls an agent wherever several can run side by side (the live
 * roster, the header's faces, a finished agent's receipt, the Agents tab and
 * an agent opened from it). The first of these it has: the name its provider
 * gave it (a Codex nickname), its task, a kind that says what it does ("Cursor
 * SDK update analyst"), the opening of its prompt, and last the plain kind it
 * shares with every other ("General purpose").
 */
export function formatSubagentListName(input: {
  label: string;
  nickname?: string | null;
  role?: string | null;
  objective: string | null;
}): string {
  return (
    asTrimmedString(input.nickname) ??
    formatSubagentTaskName(input.objective) ??
    specialSubagentKind(input.role) ??
    formatSubagentPromptName(input.objective) ??
    formatSubagentDisplayName(input)
  );
}

/**
 * The kind of agent ("Explore", "Web fetch"), for the quiet line beside a name
 * that is its task. Null for a kind that says nothing, and when the kind is
 * already the name.
 */
export function formatSubagentKind(input: {
  label: string;
  nickname?: string | null;
  role?: string | null;
  objective: string | null;
}): string | null {
  const kind = specialSubagentKind(input.role);
  return kind === formatSubagentListName(input) ? null : kind;
}

export function shouldShowSubagentDisplayChip(input: {
  label: string;
  nickname?: string | null;
  role?: string | null;
}): boolean {
  return formatSubagentDisplayName(input) !== "Subagent";
}

export interface ForkContextEntry {
  id: string;
  eventSequence?: number | undefined;
  createdAt: string;
  payload: ThreadForkContextPayload;
  /** How the forked session was actually seeded, from the reactor's
   *  `thread.fork.seed-outcome` activity. Absent until that turn settles
   *  (and on threads forked before the outcome activity existed). */
  seedMode?: ThreadForkSeedOutcomePayload["seedMode"];
}

/**
 * Where a thread that moved here from another computer starts being this
 * computer's: the end of the history it brought (the `thread.moved-in`
 * activity). Revert never reaches past it.
 */
export interface MovedInEntry {
  readonly id: string;
  readonly eventSequence?: number | undefined;
  readonly createdAt: string;
  /** The computer it came from, by the name it had then. */
  readonly fromLabel: string;
  readonly movedAt: string;
  /**
   * What its agent got here: its own session
   * (`memory`), or a summary of the conversation. `fell_back`: the later
   * line that says a carried session couldn't be resumed here, so it got a
   * summary instead.
   */
  readonly agentGot: "memory" | "summary" | "fell_back";
  /**
   * What came along besides the conversation ("its goal", "2 queued
   * messages"), and what didn't, each a full sentence with why, in the
   * server's plain words. Empty on the
   * fell-back line, and for a move from before they were said.
   */
  readonly brought: ReadonlyArray<string>;
  readonly left: ReadonlyArray<string>;
}

/** An MCP app card: the finished tool call whose tool ships the app.
 */
export interface McpAppEntry {
  readonly toolCallId: string;
  readonly ref: McpAppRef;
  readonly turnId: TurnId | null;
}

export type TimelineEntry = { eventSequence?: number | undefined } & (
  | {
      id: string;
      kind: "message";
      createdAt: string;
      message: ChatMessage;
    }
  | {
      id: string;
      kind: "proposed-plan";
      createdAt: string;
      proposedPlan: ProposedPlan;
    }
  | {
      id: string;
      kind: "work";
      createdAt: string;
      entry: WorkLogEntry;
    }
  | {
      id: string;
      kind: "subagent-result";
      createdAt: string;
      result: SubagentResultEntry;
    }
  | {
      id: string;
      kind: "subagent-live";
      createdAt: string;
      live: SubagentLiveEntry;
    }
  | {
      id: string;
      kind: "fork-context";
      createdAt: string;
      forkContext: ForkContextEntry;
    }
  | {
      id: string;
      kind: "moved-in";
      createdAt: string;
      movedIn: MovedInEntry;
    }
  | {
      id: string;
      kind: "page";
      createdAt: string;
      page: OrchestrationAgentPage;
    }
  | {
      id: string;
      kind: "workflow-run";
      createdAt: string;
      run: OrchestrationWorkflowRun;
    }
  | {
      id: string;
      kind: "mcp-app";
      createdAt: string;
      app: McpAppEntry;
    }
  | {
      id: string;
      kind: "command-request";
      createdAt: string;
      request: OrchestrationCommandRequest;
    }
);

export function formatDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "0ms";
  if (durationMs < 1_000) return `${Math.max(1, Math.round(durationMs))}ms`;
  if (durationMs < 10_000) return `${(durationMs / 1_000).toFixed(1)}s`;
  if (durationMs < 60_000) return `${Math.round(durationMs / 1_000)}s`;
  const minutes = Math.floor(durationMs / 60_000);
  const seconds = Math.round((durationMs % 60_000) / 1_000);
  if (seconds === 0) return `${minutes}m`;
  if (seconds === 60) return `${minutes + 1}m`;
  return `${minutes}m ${seconds}s`;
}

type SessionActivityState = SessionLifecycleState & Partial<Pick<ThreadSession, "updatedAt">>;

/**
 * The working row's words while a thread waits on one workflow and nothing
 * else: "Workflow · Verify · 2 of 4 agents". Null when it waits on anything
 * more, or the workflow has reported no progress.
 */
export function formatSoleAwaitedWorkflow(
  tasks: ReadonlyArray<OrchestrationAwaitedBackgroundTask>,
): string | null {
  if (tasks.length !== 1) return null;
  const progress = tasks[0]?.kind === "workflow" ? tasks[0].workflow : undefined;
  return progress ? `Workflow · ${formatWorkflowProgress(progress)}` : null;
}

export function deriveActiveModelFallbackState(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  latestTurn: OrchestrationLatestTurn | null | undefined,
): ActiveModelFallbackState | null {
  if (latestTurn?.state !== "running") {
    return null;
  }

  const ordered = [...activities].toSorted(compareActivitiesByOrder);
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const activity = ordered[index];
    if (!activity || activity.kind !== "provider.model.rerouted") {
      continue;
    }
    if (activity.turnId !== null && activity.turnId !== latestTurn.turnId) {
      continue;
    }

    const payload = asRecord(activity.payload);
    const modelFallback = deriveModelFallbackFromActivity(activity, payload);
    if (!modelFallback) {
      continue;
    }
    return modelFallback;
  }

  return null;
}

function deriveModelFallbackFromActivity(
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown> | null,
): ModelFallbackState | null {
  if (activity.kind !== "provider.model.rerouted") {
    return null;
  }
  const requestedModel = asTrimmedString(payload?.fromModel);
  const activeModel = asTrimmedString(payload?.toModel);
  if (!requestedModel || !activeModel) {
    return null;
  }
  return {
    requestedModel,
    activeModel,
    reason: asTrimmedString(payload?.reason),
    detail: asTrimmedString(payload?.detail),
    createdAt: activity.createdAt,
    turnId: activity.turnId,
  };
}

export function deriveActiveWorkStartedAt(
  latestTurn: LatestTurnTiming | null,
  session: SessionActivityState | null,
  sendStartedAt: string | null,
): string | null {
  const runningTurnId =
    session?.orchestrationStatus === "running" ? (session.activeTurnId ?? null) : null;
  if (session?.orchestrationStatus === "starting") {
    return sendStartedAt ?? session.updatedAt ?? null;
  }
  if (runningTurnId !== null) {
    if (latestTurn?.turnId === runningTurnId) {
      return latestTurn.startedAt ?? sendStartedAt;
    }
    return sendStartedAt;
  }
  if (!isLatestTurnSettled(latestTurn, session)) {
    return latestTurn?.startedAt ?? sendStartedAt;
  }
  return sendStartedAt;
}

/**
 * The computer to name with a thread's agent: only when the app is connected
 * to more than one computer and the thread is on one other than this
 * device's own. Null when there is nothing worth naming.
 */
export function deriveThreadComputerName(input: {
  readonly threadEnvironmentId: string;
  readonly primaryEnvironmentId: string | null;
  readonly connectedEnvironmentIds: ReadonlyArray<string>;
  readonly computerLabel: string | null | undefined;
}): string | null {
  if (input.threadEnvironmentId === input.primaryEnvironmentId) return null;
  const connected = new Set(input.connectedEnvironmentIds);
  if (input.primaryEnvironmentId !== null) connected.add(input.primaryEnvironmentId);
  if (connected.size < 2) return null;
  return input.computerLabel?.trim() || null;
}

/**
 * What the chat calls an agent whose program is starting: its instance's
 * name, with the computer when there is one worth naming ("Codex on Mac
 * mini"), or "the agent" when the instance is gone.
 */
export function describeLaunchingAgent(input: {
  readonly agentName: string | null | undefined;
  readonly computerName: string | null;
}): string {
  const agent = input.agentName?.trim() || "the agent";
  return input.computerName ? `${agent} on ${input.computerName}` : agent;
}

export function deriveActiveStatusLabel(input: {
  phase: SessionPhase;
  workLogEntries: ReadonlyArray<WorkLogEntry>;
  latestTurnId?: TurnId | null;
  isConnecting?: boolean;
  isSendBusy?: boolean;
  isPreparingWorktree?: boolean;
  isRevertingCheckpoint?: boolean;
  pendingApprovalCount?: number;
  pendingUserInputCount?: number;
  isSessionStarting?: boolean;
  /** While the session starts, the agent whose program is starting, if one is
   *  (see describeLaunchingAgent). Otherwise the turn is being prepared. */
  launchingAgent?: string | null;
}): string {
  if (input.isRevertingCheckpoint) return "Reverting checkpoint";
  if (input.isPreparingWorktree) return "Preparing worktree";
  if ((input.pendingUserInputCount ?? 0) > 0) return "Waiting for input";
  if ((input.pendingApprovalCount ?? 0) > 0) return "Waiting for approval";
  if (input.isSessionStarting) {
    return input.launchingAgent ? `Starting ${input.launchingAgent}` : "Preparing turn";
  }
  if (input.phase === "connecting" || input.isConnecting) return "Connecting";
  if (input.isSendBusy) return input.phase === "disconnected" ? "Connecting" : "Sending";
  // Private reasoning renders no timeline row; the working anchor's label is
  // where the user sees it. Only the word changes — the anchor keeps timing
  // the whole turn. Spawned agents' rows share this log, so read the main
  // agent's newest row: a child's thinking must not flip the parent's word.
  const lastEntry = input.workLogEntries.findLast(
    (entry) => entry.sourceAgentThreadId === undefined,
  );
  if (lastEntry?.redactedThinking && lastEntry.executionState === "running") {
    return "Thinking";
  }
  if (input.phase === "running") return "Working";

  return "Working";
}

/**
 * The answer a message typed while `approval` waits gives it: "no", so the
 * agent reads the message as what to do instead. An agent that can't be told
 * no is stopped ("cancel"), and the message starts its next turn. Null when
 * it offers neither.
 */
export function approvalDeclineDecision(
  approval: Pick<PendingApproval, "availableDecisions">,
): Extract<ProviderApprovalDecision, "decline" | "cancel"> | null {
  const offered = approval.availableDecisions;
  if (!offered || offered.includes("decline")) return "decline";
  return offered.includes("cancel") ? "cancel" : null;
}

export function deriveActivePlanState(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  latestTurnId: TurnId | undefined,
): ActivePlanState | null {
  const ordered = [...activities].toSorted(compareActivitiesByOrder);
  const allPlanActivities = ordered.filter((activity) => activity.kind === "turn.plan.updated");
  // Prefer plan from the current turn; fall back to the most recent plan from any turn
  // so that TodoWrite tasks persist across follow-up messages.
  const latest = Option.firstSomeOf([
    ...(latestTurnId
      ? Arr.findLast(allPlanActivities, (activity) => activity.turnId === latestTurnId)
      : Option.none()),
    Arr.last(allPlanActivities),
  ]).pipe(Option.getOrNull);
  if (!latest) {
    return null;
  }
  const payload =
    latest.payload && typeof latest.payload === "object"
      ? (latest.payload as Record<string, unknown>)
      : null;
  const steps = parsePlanSteps(payload);
  if (!steps || steps.length === 0) {
    return null;
  }
  const timing = replayPlanStepTiming(
    allPlanActivities.slice(0, allPlanActivities.indexOf(latest) + 1),
  );
  const keys = planStepKeys(steps);
  return {
    createdAt: latest.createdAt,
    startedAt: timing.startedAt ?? latest.createdAt,
    turnId: latest.turnId,
    ...(payload && "explanation" in payload
      ? { explanation: payload.explanation as string | null }
      : {}),
    steps: steps.map((step, index) => {
      const stepTiming = timing.steps.get(keys[index]!);
      return {
        ...step,
        startedAt: stepTiming?.startedAt ?? null,
        completedAt: stepTiming?.completedAt ?? null,
      };
    }),
  };
}

type PlanStepSnapshot = Pick<ActivePlanStep, "step" | "status">;

function parsePlanSteps(payload: Record<string, unknown> | null): PlanStepSnapshot[] | null {
  const rawPlan = payload?.plan;
  if (!Array.isArray(rawPlan)) {
    return null;
  }
  return rawPlan.flatMap((entry): PlanStepSnapshot[] => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as Record<string, unknown>;
    if (typeof record.step !== "string") {
      return [];
    }
    const status =
      record.status === "completed" || record.status === "inProgress" ? record.status : "pending";
    return [{ step: record.step, status }];
  });
}

/** A step is known by its text; a repeated text is told apart by how many
 *  times it came before. */
function planStepKeys(steps: ReadonlyArray<PlanStepSnapshot>): string[] {
  const seen = new Map<string, number>();
  return steps.map((step) => {
    const count = seen.get(step.step) ?? 0;
    seen.set(step.step, count + 1);
    return `${count}:${step.step}`;
  });
}

interface PlanStepTimingState {
  status: ActivePlanStepStatus;
  startedAt: string | null;
  startedTurnId: TurnId | null;
  completedAt: string | null;
}

/**
 * Replays every version of a plan, oldest first, to learn when each step
 * started and finished. Plans only carry statuses, so the times are the
 * moments an update showed a change. A version that shares no step with the
 * one before it is a new plan and starts the clock over. Time only counts
 * within one turn: a step still open when a new turn picks it up restarts
 * from there, and one closed in a later turn than it started has no duration.
 */
function replayPlanStepTiming(planActivities: ReadonlyArray<OrchestrationThreadActivity>): {
  startedAt: string | null;
  steps: ReadonlyMap<string, PlanStepTimingState>;
} {
  const steps = new Map<string, PlanStepTimingState>();
  let startedAt: string | null = null;
  let previousKeys: ReadonlySet<string> | null = null;
  let previousTextCounts: ReadonlyMap<string, number> = new Map();
  let previousTurnId: TurnId | null = null;
  for (const activity of planActivities) {
    const snapshot = parsePlanSteps(
      activity.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : null,
    );
    if (!snapshot) {
      continue;
    }
    if (snapshot.length === 0) {
      // A cleared plan ends the old one; whatever comes next starts fresh.
      steps.clear();
      previousKeys = new Set();
      previousTextCounts = new Map();
      previousTurnId = activity.turnId;
      continue;
    }
    const keys = planStepKeys(snapshot);
    const priorKeys = previousKeys;
    const continuesPlan = priorKeys !== null && keys.some((key) => priorKeys.has(key));
    if (!continuesPlan) {
      steps.clear();
    }
    if (!continuesPlan || activity.turnId !== previousTurnId) {
      startedAt = activity.createdAt;
    }
    // Repeated step texts are told apart by position among their twins; when
    // the number of twins changes, positions no longer line up, so their
    // times start over rather than pass to the wrong twin.
    const textCounts = new Map<string, number>();
    for (const step of snapshot) {
      textCounts.set(step.step, (textCounts.get(step.step) ?? 0) + 1);
    }
    for (const [text, count] of previousTextCounts) {
      if (count > 1 || (textCounts.get(text) ?? 0) > 1) {
        if (textCounts.get(text) !== count) {
          for (const key of steps.keys()) {
            if (key.slice(key.indexOf(":") + 1) === text) steps.delete(key);
          }
        }
      }
    }
    // A step dropped from the plan takes its times with it; if it comes back,
    // it starts over.
    const keySet = new Set(keys);
    for (const key of steps.keys()) {
      if (!keySet.has(key)) steps.delete(key);
    }
    previousKeys = keySet;
    previousTextCounts = textCounts;
    previousTurnId = activity.turnId;
    snapshot.forEach((step, index) => {
      const key = keys[index]!;
      steps.set(key, nextPlanStepTiming(steps.get(key), step.status, activity));
    });
  }
  return { startedAt, steps };
}

function nextPlanStepTiming(
  previous: PlanStepTimingState | undefined,
  status: ActivePlanStepStatus,
  activity: OrchestrationThreadActivity,
): PlanStepTimingState {
  if (status === "pending") {
    return { status, startedAt: null, startedTurnId: null, completedAt: null };
  }
  if (status === "inProgress") {
    return previous?.status === "inProgress" && previous.startedTurnId === activity.turnId
      ? previous
      : {
          status,
          startedAt: activity.createdAt,
          startedTurnId: activity.turnId,
          completedAt: null,
        };
  }
  if (previous?.status === "completed") {
    return previous;
  }
  const startedThisTurn =
    previous?.status === "inProgress" && previous.startedTurnId === activity.turnId;
  return {
    status,
    startedAt: startedThisTurn ? previous.startedAt : null,
    startedTurnId: startedThisTurn ? previous.startedTurnId : null,
    completedAt: activity.createdAt,
  };
}

export function findSidebarProposedPlan(input: {
  threads: ReadonlyArray<Pick<Thread, "id" | "proposedPlans">>;
  latestTurn: Pick<OrchestrationLatestTurn, "turnId" | "sourceProposedPlan"> | null;
  latestTurnSettled: boolean;
  threadId: ThreadId | string | null | undefined;
}): LatestProposedPlanState | null {
  const activeThreadPlans =
    input.threads.find((thread) => thread.id === input.threadId)?.proposedPlans ?? [];

  if (!input.latestTurnSettled) {
    const sourceProposedPlan = input.latestTurn?.sourceProposedPlan;
    if (sourceProposedPlan) {
      const sourcePlan = input.threads
        .find((thread) => thread.id === sourceProposedPlan.threadId)
        ?.proposedPlans.find((plan) => plan.id === sourceProposedPlan.planId);
      if (sourcePlan) {
        return toLatestProposedPlanState(sourcePlan);
      }
    }
  }

  return findLatestProposedPlan(activeThreadPlans, input.latestTurn?.turnId ?? null);
}

/** The three facts about who runs an agent, each known or null. */
interface SubagentProviders {
  agentProvider: ProviderDriverKind | null;
  sessionProvider: ProviderDriverKind | null;
  sessionProviderInstanceId: ProviderInstanceId | null;
}
/** The same three as a record may carry them: any may be missing. */
type KnownSubagentProviders = Pick<SubagentProgressItem, keyof SubagentProviders>;

/**
 * Who runs an agent after one more activity, mirroring the server roster: the
 * launcher-named provider and the reporting session's provider and instance
 * are three independent facts, each kept until an activity states it again.
 * Only a metadata activity can name the agent's provider.
 */
function mergeSubagentProviders(
  previous: KnownSubagentProviders | undefined,
  input: {
    readonly payload: Record<string, unknown> | null;
    readonly namesAgentProvider?: boolean;
  },
): SubagentProviders {
  const kind = (value: unknown) => {
    const text = asTrimmedString(value);
    return text !== null && isProviderDriverKind(text) ? text : null;
  };
  const instance = asTrimmedString(input.payload?.sessionProviderInstanceId);
  return {
    agentProvider:
      (input.namesAgentProvider ? kind(input.payload?.agentProvider) : null) ??
      previous?.agentProvider ??
      null,
    sessionProvider: kind(input.payload?.sessionProvider) ?? previous?.sessionProvider ?? null,
    sessionProviderInstanceId:
      (instance !== null && isProviderInstanceId(instance) ? instance : null) ??
      previous?.sessionProviderInstanceId ??
      null,
  };
}

/** When a placeholder record takes over an agent's record, what either knew
 *  about who runs the agent is kept: the placeholder's first, then the
 *  record's it replaces. */
function keepSubagentProviders(
  incoming: KnownSubagentProviders,
  replaced: KnownSubagentProviders | undefined,
): SubagentProviders {
  return {
    agentProvider: incoming.agentProvider ?? replaced?.agentProvider ?? null,
    sessionProvider: incoming.sessionProvider ?? replaced?.sessionProvider ?? null,
    sessionProviderInstanceId:
      incoming.sessionProviderInstanceId ?? replaced?.sessionProviderInstanceId ?? null,
  };
}

interface InternalSubagentRecord
  extends Omit<SubagentProgressItem, keyof SubagentProviders>, SubagentProviders {
  resultEventSequence?: number | undefined;
  liveEventSequence?: number | undefined;
  /** Exact model id from the agent's own messages, as opposed to the alias a
   *  spawn asked for. Sticky: later lifecycle rows only carry the alias
   *  again, and the model has not changed. */
  resolvedModel: string | null;
  liveBodyUpdatedAt: string | null;
  resultActivityId: string | null;
  resultBody: string | null;
  resultCreatedAt: string | null;
}

interface CollabAgentStateSnapshot {
  status: string | null;
  message: string | null;
}

export function deriveSubagentProgressState(input: {
  activities: ReadonlyArray<OrchestrationThreadActivity>;
  subagents?: ReadonlyArray<OrchestrationSubagent>;
  latestTurnId?: TurnId | null | undefined;
  latestTurnSettled?: boolean | undefined;
}): SubagentProgressState | null {
  const records = collectSubagentActivityRecords(input.activities, {
    subagents: input.subagents,
  });
  return deriveSubagentProgressStateFromRecords(records, input);
}

function deriveSubagentProgressStateFromRecords(
  records: ReadonlyArray<InternalSubagentRecord>,
  input: {
    latestTurnId?: TurnId | null | undefined;
    latestTurnSettled?: boolean | undefined;
  },
): SubagentProgressState | null {
  const latestTurnId = input.latestTurnId ?? null;
  const scopedRecords = records.filter(
    (record) =>
      latestTurnId === null ||
      record.turnId === latestTurnId ||
      isActiveSubagentStatus(record.status),
  );
  // Finished agents remain useful while their parent turn is still running:
  // they explain a shrinking active count and make the completed badge/state
  // reachable. Once the turn settles, successful agents clear with the rest
  // of the transient activity UI while failed and stopped work remains visible.
  const visibleRecords = scopedRecords.filter(
    (record) => record.status !== "completed" || input.latestTurnSettled === false,
  );
  const items = visibleRecords.map(toSubagentProgressItem);
  if (items.length === 0) {
    return null;
  }

  const activeCount = items.filter((item) => isActiveSubagentStatus(item.status)).length;
  const failedCount = items.filter((item) => isFailedSubagentStatus(item.status)).length;
  const stoppedCount = items.filter((item) => item.status === "interrupted").length;
  if (
    input.latestTurnSettled === true &&
    activeCount === 0 &&
    failedCount === 0 &&
    stoppedCount === 0
  ) {
    return null;
  }

  const completedCount = items.filter((item) => item.status === "completed").length;
  const totalCount = items.length;
  const summary = summarizeSubagentProgress({
    activeCount,
    completedCount,
    failedCount,
    stoppedCount,
    totalCount,
  });
  const badge = deriveSubagentProgressBadge({
    activeCount,
    completedCount,
    failedCount,
    stoppedCount,
    totalCount,
  });

  return {
    items,
    activeCount,
    completedCount,
    failedCount,
    stoppedCount,
    totalCount,
    summary,
    badge,
  };
}

/** Strips the bookkeeping fields the collector carries for its own use. */
function toSubagentProgressItem(record: InternalSubagentRecord): SubagentProgressItem {
  const {
    resolvedModel: _resolvedModel,
    liveBodyUpdatedAt: _liveBodyUpdatedAt,
    resultActivityId: _resultActivityId,
    resultBody: _resultBody,
    resultCreatedAt: _resultCreatedAt,
    resultEventSequence: _resultEventSequence,
    liveEventSequence: _liveEventSequence,
    ...item
  } = record;
  return item;
}

/** One agent this thread has run, at its latest known lifecycle state. */
export interface ThreadSubagentHistoryEntry {
  readonly item: SubagentProgressItem;
  /** The agent's final report, when it filed one. */
  readonly resultBody: string | null;
}

/**
 * Every agent the thread has ever spawned, oldest first, with no turn scoping.
 *
 * {@link deriveSubagentProgressState} answers "what is this turn doing", so it
 * scopes to the latest turn and drops settled agents once that turn ends. The
 * agents panel's history needs the other question — "what has this thread run"
 * — which is the same collector without the visibility filter. It reads from
 * the thread's projected activities, so it survives turn end and reload alike
 * (bounded only by the server's `MAX_THREAD_ACTIVITIES` window, which caps
 * every activity-derived read model equally).
 */
export function deriveThreadSubagentHistory(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  subagents: ReadonlyArray<OrchestrationSubagent> = [],
): ThreadSubagentHistoryEntry[] {
  return deriveThreadSubagentHistoryFromRecords(
    collectSubagentActivityRecords(activities, { subagents }),
  );
}

function deriveThreadSubagentHistoryFromRecords(
  records: ReadonlyArray<InternalSubagentRecord>,
): ThreadSubagentHistoryEntry[] {
  return records.map((record) => ({
    item: toSubagentProgressItem(record),
    resultBody: record.resultBody,
  }));
}

export function deriveSubagentResultEntries(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  subagents: ReadonlyArray<OrchestrationSubagent> = [],
): SubagentResultEntry[] {
  return deriveSubagentResultEntriesFromRecords(
    collectSubagentActivityRecords(activities, { subagents }),
  );
}

function deriveSubagentResultEntriesFromRecords(
  records: ReadonlyArray<InternalSubagentRecord>,
): SubagentResultEntry[] {
  return records
    .filter(
      (
        record,
      ): record is InternalSubagentRecord & {
        agentThreadId: string;
        resultActivityId: string;
        resultBody: string;
        resultCreatedAt: string;
      } =>
        record.agentThreadId !== null &&
        record.resultActivityId !== null &&
        record.resultBody !== null &&
        record.resultCreatedAt !== null,
    )
    .map((record) => ({
      id: `subagent-result:${record.turnId ?? "no-turn"}:${record.agentThreadId}`,
      createdAt: record.resultCreatedAt,
      ...(record.resultEventSequence !== undefined
        ? { eventSequence: record.resultEventSequence }
        : {}),
      turnId: record.turnId,
      agentThreadId: record.agentThreadId,
      label: record.label,
      ...(record.nickname ? { nickname: record.nickname } : {}),
      role: record.role,
      objective: record.objective,
      status: record.status,
      agentProvider: record.agentProvider,
      sessionProvider: record.sessionProvider,
      sessionProviderInstanceId: record.sessionProviderInstanceId,
      body: record.resultBody,
      model: record.model,
      reasoningEffort: record.reasoningEffort,
    }))
    .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
}

/** Latest streamed commentary for each still-running child agent. These rows
 *  are transient: the terminal result clears `liveBody` and replaces them
 *  with the durable subagent-result row. */
export function deriveSubagentLiveEntries(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  subagents: ReadonlyArray<OrchestrationSubagent> = [],
): SubagentLiveEntry[] {
  return deriveSubagentLiveEntriesFromRecords(
    collectSubagentActivityRecords(activities, { subagents }),
  );
}

function deriveSubagentLiveEntriesFromRecords(
  records: ReadonlyArray<InternalSubagentRecord>,
): SubagentLiveEntry[] {
  return records
    .filter(
      (
        record,
      ): record is InternalSubagentRecord & {
        agentThreadId: string;
        liveBody: string;
        liveBodyUpdatedAt: string;
      } =>
        record.agentThreadId !== null &&
        record.liveBody !== null &&
        record.liveBodyUpdatedAt !== null &&
        isActiveSubagentStatus(record.status),
    )
    .map((record) => ({
      id: `subagent-live:${record.turnId ?? "no-turn"}:${record.agentThreadId}`,
      createdAt: record.liveBodyUpdatedAt,
      ...(record.liveEventSequence !== undefined
        ? { eventSequence: record.liveEventSequence }
        : {}),
      turnId: record.turnId,
      agentThreadId: record.agentThreadId,
      label: record.label,
      ...(record.nickname ? { nickname: record.nickname } : {}),
      role: record.role,
      objective: record.objective,
      body: record.liveBody,
      model: record.model,
      reasoningEffort: record.reasoningEffort,
    }))
    .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export interface SubagentActivityState {
  readonly progress: SubagentProgressState | null;
  readonly history: ThreadSubagentHistoryEntry[];
  readonly resultEntries: SubagentResultEntry[];
  readonly liveEntries: SubagentLiveEntry[];
}

/** Derives every subagent view from one ordered activity fold. The active chat
 *  consumes all four results together, so sorting and scanning the same
 *  activity history separately only adds work to every streamed update. */
export function deriveSubagentActivityState(input: {
  activities: ReadonlyArray<OrchestrationThreadActivity>;
  subagents?: ReadonlyArray<OrchestrationSubagent>;
  latestTurnId?: TurnId | null | undefined;
  latestTurnSettled?: boolean | undefined;
  /** The thread's provider session has stopped. Its agents stopped with it, so
   *  an agent whose end was never reported reads as stopped, not running. */
  sessionStopped?: boolean | undefined;
}): SubagentActivityState {
  const collected = collectSubagentActivityRecords(input.activities, {
    subagents: input.subagents,
  });
  const records = input.sessionStopped ? collected.map(stopLiveSubagentRecord) : collected;
  return {
    progress: deriveSubagentProgressStateFromRecords(records, input),
    history: deriveThreadSubagentHistoryFromRecords(records),
    resultEntries: deriveSubagentResultEntriesFromRecords(records),
    liveEntries: deriveSubagentLiveEntriesFromRecords(records),
  };
}

function stopLiveSubagentRecord(record: InternalSubagentRecord): InternalSubagentRecord {
  return isActiveSubagentStatus(record.status)
    ? { ...record, status: "interrupted", statusLabel: subagentProgressStatusLabel("interrupted") }
    : record;
}

function asForkContextPayload(payload: unknown): ThreadForkContextPayload | null {
  const record = asRecord(payload);
  if (!record) {
    return null;
  }
  if (
    typeof record.sourceThreadId !== "string" ||
    typeof record.sourceThreadTitle !== "string" ||
    typeof record.sourceMessageId !== "string" ||
    typeof record.sourceMessageRole !== "string" ||
    typeof record.sourceMessageText !== "string" ||
    typeof record.sourceMessageCreatedAt !== "string" ||
    record.workspaceMode !== "current" ||
    typeof record.includedMessageCount !== "number" ||
    typeof record.includedToolSummaryCount !== "number" ||
    typeof record.includedAttachmentCount !== "number" ||
    typeof record.omittedAttachmentCount !== "number" ||
    typeof record.contextText !== "string" ||
    !Array.isArray(record.attachments) ||
    typeof record.createdAt !== "string"
  ) {
    return null;
  }
  return record as unknown as ThreadForkContextPayload;
}

function asForkSeedMode(payload: unknown): ThreadForkSeedOutcomePayload["seedMode"] | null {
  const seedMode = asRecord(payload)?.seedMode;
  return seedMode === "provider-native" || seedMode === "context-seed" ? seedMode : null;
}

export function deriveForkContextEntries(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ForkContextEntry[] {
  // A forked thread carries a single fork-context activity; the seed outcome
  // arrives as a separate activity once the initial turn dispatch settles.
  const seedMode = activities
    .filter((activity) => activity.kind === ThreadForkSeedOutcomeActivityKind)
    .map((activity) => asForkSeedMode(activity.payload))
    .findLast((mode) => mode !== null);
  return activities
    .filter((activity) => activity.kind === "thread.fork.context")
    .flatMap((activity) => {
      const payload = asForkContextPayload(activity.payload);
      if (!payload) {
        return [];
      }
      return [
        {
          id: activity.id,
          createdAt: activity.createdAt,
          payload,
          ...(activity.eventSequence !== undefined
            ? { eventSequence: activity.eventSequence }
            : {}),
          ...(seedMode != null ? { seedMode } : {}),
        },
      ];
    })
    .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
}

/**
 * The moved-in boundaries a thread's activities hold (one for a thread that
 * moved here), and after it the line that says its carried session fell back.
 */
export function deriveMovedInEntries(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): MovedInEntry[] {
  let boundary: MovedInEntry | undefined;
  return activities.flatMap((activity): MovedInEntry[] => {
    const base = {
      id: activity.id,
      createdAt: activity.createdAt,
      ...(activity.eventSequence !== undefined ? { eventSequence: activity.eventSequence } : {}),
    };
    if (activity.kind === ThreadNativeSessionFellBackActivityKind) {
      return boundary === undefined
        ? []
        : [
            {
              ...base,
              fromLabel: boundary.fromLabel,
              movedAt: boundary.movedAt,
              agentGot: "fell_back",
              brought: [],
              left: [],
            },
          ];
    }
    if (activity.kind !== THREAD_MOVED_IN_ACTIVITY_KIND) return [];
    const payload = asRecord(activity.payload);
    const fromLabel = asTrimmedString(payload?.fromLabel);
    if (!fromLabel) {
      return [];
    }
    boundary = {
      ...base,
      fromLabel,
      movedAt: asTrimmedString(payload?.movedAt) ?? activity.createdAt,
      agentGot: payload?.nativeSession === "carried" ? "memory" : "summary",
      brought: trimmedStrings(payload?.brought),
      left: trimmedStrings(payload?.left),
    };
    return [boundary];
  });
}

interface TurnModelSelection {
  readonly model: string | null;
  readonly reasoningEffort: string | null;
}

/** Effort rides in the selection's option list rather than a named field, and
 *  the id differs by provider family (`reasoningEffort` for Codex/Claude,
 *  `effort` for the legacy shape still stored on older threads). */
function readSelectionReasoningEffort(options: unknown): string | null {
  if (!Array.isArray(options)) {
    return null;
  }
  for (const option of options) {
    const record = asRecord(option);
    const id = asTrimmedString(record?.id);
    if (id === "reasoningEffort" || id === "effort") {
      const value = asTrimmedString(record?.value);
      if (value !== null) {
        return value;
      }
    }
  }
  return null;
}

/**
 * The dispatched selection a turn lifecycle activity states, or null when it
 * states none. `provider.turn.preparing` nests it under `modelSelection`;
 * `provider.turn.started` reports the provider's own view at the top level,
 * which only some drivers populate but which is the more authoritative of the
 * two when they disagree.
 */
function readTurnActivityModelSelection(
  activity: OrchestrationThreadActivity,
): TurnModelSelection | null {
  const payload = asRecord(activity.payload);
  if (payload === null) {
    return null;
  }
  const selection =
    activity.kind === "provider.turn.preparing"
      ? asRecord(payload.modelSelection)
      : activity.kind === "provider.turn.started"
        ? payload
        : null;
  if (selection === null) {
    return null;
  }
  const model = asTrimmedString(selection.model);
  const reasoningEffort =
    readSelectionReasoningEffort(selection.options) ?? asTrimmedString(selection.effort);
  return model === null && reasoningEffort === null ? null : { model, reasoningEffort };
}

/**
 * What each turn was dispatched with, keyed by turn.
 *
 * Some provider lifecycle items need the parent turn's dispatched selection as
 * a seed when they first reveal a child. A native Codex `subAgentActivity`
 * spawn is different: its omitted model and effort mean unknown, and later
 * coordination items (`wait`, `sendInput`, `closeAgent`) must not retroactively
 * replace that omission with the parent turn's settings.
 *
 * `provider.turn.preparing` is the only activity that always carries the
 * selection, and it is projected *before* the provider hands back a turn id, so
 * it is stored unscoped (`turnId: null`). It describes the dispatch of the next
 * turn to appear in the stream, so its selection is held and attributed to the
 * first turn seen after it. A turn that already has a selection is left alone,
 * which keeps a late activity tagged with an older turn (a background agent
 * settling across a prompt boundary) from stealing the pending one.
 */
function collectTurnModelSelections(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlyMap<TurnId, TurnModelSelection> {
  const byTurnId = new Map<TurnId, TurnModelSelection>();
  let pending: TurnModelSelection | null = null;

  const merge = (turnId: TurnId, selection: TurnModelSelection) => {
    const previous = byTurnId.get(turnId);
    byTurnId.set(turnId, {
      model: selection.model ?? previous?.model ?? null,
      reasoningEffort: selection.reasoningEffort ?? previous?.reasoningEffort ?? null,
    });
  };

  /** The held dispatch is only a floor, so it is applied before whatever the
   *  activity itself says and never overwrites a field that arrived scoped. */
  const claimPending = (turnId: TurnId) => {
    if (pending === null || byTurnId.has(turnId)) {
      return;
    }
    merge(turnId, pending);
    pending = null;
  };

  for (const activity of activities) {
    const turnId = activity.turnId ?? null;
    const selection = readTurnActivityModelSelection(activity);
    if (selection !== null && turnId === null) {
      pending = selection;
      continue;
    }
    if (turnId === null) {
      continue;
    }
    claimPending(turnId);
    if (selection !== null) {
      merge(turnId, selection);
    }
  }
  return byTurnId;
}

const decodeModelSelection = Schema.decodeUnknownOption(ModelSelection);

/**
 * The model each turn of the thread's own agent was sent with, keyed by turn,
 * and the newest one sent, which is the live turn's before the provider names
 * it. `provider.turn.preparing` records the selection before the provider
 * hands back a turn id, so it belongs to the first turn seen after it that was
 * not seen before it: a late step of an older turn never takes it. A send that
 * recorded no selection (a retry) is taken to run on the last one sent, which
 * is what the server picks unless it restarted and the thread's saved model
 * moved in between. Room agents' turns and side answers are not the thread's
 * own agent's, so their activities are skipped. Bounded, like every
 * activity-derived read, by the server's `MAX_THREAD_ACTIVITIES` window.
 */
export function deriveTurnDispatchedModelSelections(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): {
  readonly byTurn: ReadonlyMap<TurnId, ModelSelection>;
  readonly latest: ModelSelection | null;
} {
  const byTurn = new Map<TurnId, ModelSelection>();
  const seen = new Set<TurnId>();
  let latest: ModelSelection | null = null;
  let pending: ModelSelection | null = null;
  for (const activity of activities.toSorted(compareActivitiesByOrder)) {
    if (activity.participantId != null || activity.sideTurnId !== undefined) {
      continue;
    }
    const turnId = activity.turnId ?? null;
    if (activity.kind === "provider.turn.preparing" && turnId === null) {
      pending =
        Option.getOrNull(decodeModelSelection(asRecord(activity.payload)?.modelSelection)) ??
        latest;
      latest = pending;
      continue;
    }
    if (turnId === null || seen.has(turnId)) {
      continue;
    }
    seen.add(turnId);
    if (pending !== null) {
      byTurn.set(turnId, pending);
      pending = null;
    }
  }
  return { byTurn, latest };
}

/** Kept per send, so an error's agent stays the same object between renders. */
const sendStamps = new WeakMap<OrchestrationThreadActivity, MessageAgentModel | null>();

function sendStamp(send: OrchestrationThreadActivity): MessageAgentModel | null {
  let stamp = sendStamps.get(send);
  if (stamp === undefined) {
    const modelSelection = Option.getOrNull(
      decodeModelSelection(asRecord(send.payload)?.modelSelection),
    );
    stamp = modelSelection && { modelSelection, nameIndex: 1 };
    sendStamps.set(send, stamp);
  }
  return stamp;
}

/** Who the message before each error went to, for errors that came without
 *  their turn, and who each send names. By activity id. Ends at another agent's first step in the chat:
 *  from there a send doesn't say which agent it went to. */
function collectErrorSends(
  ordered: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlyMap<string, MessageAgentModel> {
  const sends = new Map<string, MessageAgentModel>();
  let latest: MessageAgentModel | null = null;
  for (const activity of ordered) {
    if (activity.sideTurnId !== undefined) continue;
    if (activity.participantId != null) break;
    if (activity.turnId) continue;
    if (activity.kind === "provider.turn.preparing") {
      const stamp = sendStamp(activity);
      if (stamp === null) continue;
      sends.set(activity.id, stamp);
      latest = stamp;
    } else if (activity.tone === "error" && latest !== null) {
      sends.set(activity.id, latest);
    }
  }
  return sends;
}

/** The model the thread's own agent was last asked with. A Retry can change it, and
 *  the retried message keeps the model it was first sent to. Only for a chat no
 *  other agent joined, whose sends would count too. */
export function lastSentModel(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ModelSelection | null {
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    const activity = activities[index]!;
    if (activity.kind !== "provider.turn.preparing" || activity.sideTurnId !== undefined) continue;
    const stamp = sendStamp(activity);
    if (stamp !== null) return stamp.modelSelection;
  }
  return null;
}

/** The model `messageId` last went to, when the chat's latest send was of that message.
 *  A computer on an older version doesn't say which message a send was of. */
export function lastSentModelOf(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  messageId: MessageId,
): ModelSelection | null {
  const send = activities.findLast(
    (activity) =>
      activity.kind === "provider.turn.preparing" &&
      activity.sideTurnId === undefined &&
      sendStamp(activity) !== null,
  );
  return send && asRecord(send.payload)?.messageId === messageId
    ? (sendStamp(send)?.modelSelection ?? null)
    : null;
}

function subagentResultEventSequence(
  previous: InternalSubagentRecord | undefined,
  activity: OrchestrationThreadActivity,
  resultBody: string | null,
): number | undefined {
  // A retained activity keeps its first position even when its payload was
  // updated. The roster can therefore hold a newer position for the same result.
  if (previous?.resultBody === resultBody && previous.resultEventSequence !== undefined) {
    return Math.max(
      previous.resultEventSequence,
      activity.eventSequence ?? previous.resultEventSequence,
    );
  }
  return activity.eventSequence;
}

function collectSubagentActivityRecords(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  options: {
    subagents?: ReadonlyArray<OrchestrationSubagent> | undefined;
  },
): InternalSubagentRecord[] {
  const byAgentId = new Map<string, InternalSubagentRecord>();
  const pendingSpawnKeysByCallId = new Map<string, string>();
  const sortedActivities = [...activities].toSorted(compareActivitiesByOrder);

  // The server owns an uncapped roster so identity and spawn settings survive
  // activity compaction. Recent activities overlay these seeds with live
  // lifecycle state and telemetry below.
  for (const subagent of options.subagents ?? []) {
    const agentId = subagent.agentThreadId ?? subagent.id;
    const label = subagentDisplayLabel({
      role: subagent.role,
      nickname: null,
    });
    // A roster row still waiting on its agent id is a placeholder like any
    // other: the activity that names the id must take it over, even when the
    // spawn activity that would have registered it has left the window.
    if (agentId.startsWith("pending:") && subagent.spawnCallId) {
      pendingSpawnKeysByCallId.set(subagent.spawnCallId, agentId);
    }
    byAgentId.set(agentId, {
      id: agentId,
      agentThreadId: subagent.agentThreadId,
      transcriptAgentId: subagent.transcriptAgentId,
      spawnCallId: subagent.spawnCallId,
      agentPath: subagent.agentPath,
      parentAgentPath: subagent.parentAgentPath,
      treeDepth: subagent.treeDepth,
      ...(subagent.isBackgrounded !== undefined ? { isBackgrounded: subagent.isBackgrounded } : {}),
      agentProvider: subagent.agentProvider ?? null,
      sessionProvider: subagent.sessionProvider ?? null,
      sessionProviderInstanceId: subagent.sessionProviderInstanceId ?? null,
      turnId: subagent.turnId,
      label,
      ...(subagent.nickname ? { nickname: subagent.nickname } : {}),
      role: subagent.role,
      objective: subagent.objective,
      status: subagent.status,
      statusLabel: subagentProgressStatusLabel(subagent.status),
      resolvedModel: subagent.resolvedModel,
      model: subagent.resolvedModel ?? subagent.requestedModel,
      reasoningEffort: subagent.reasoningEffort,
      liveBody: null,
      liveBodyUpdatedAt: null,
      telemetry: null,
      createdAt: subagent.createdAt,
      updatedAt: subagent.updatedAt,
      resultActivityId: subagent.resultBody === null ? null : `subagent-result:${agentId}`,
      resultBody: subagent.resultBody,
      resultCreatedAt: subagent.resultCreatedAt,
      resultEventSequence: subagent.resultEventSequence,
      liveEventSequence: subagent.liveEventSequence,
    });
  }

  // The same task stream carries per-agent counters and the provider's own
  // agent id. They arrive on their own activities, so they are collected up
  // front and merged into the record the spawning tool call builds.
  const telemetryByToolUseId = new Map<string, SubagentTelemetry>();
  const activityTelemetryByAgentId = collectSubagentActivityTelemetry(sortedActivities);
  const turnModelSelections = collectTurnModelSelections(sortedActivities);
  const taskIdByToolUseId = new Map<string, string>();
  // The task id is what names an agent across every edge of its task stream:
  // a synthesized completion carries no toolUseId (the SDK reporting a
  // background agent lost to a session restart), and a resumed agent reports
  // its later runs under the call that revived it rather than under its spawn.
  // The roster's transcript link seeds the map so the link survives activity
  // compaction; the first start edge in the window fills in the rest.
  const toolUseIdByTaskId = new Map<string, string>();
  for (const subagent of options.subagents ?? []) {
    if (subagent.transcriptAgentId !== null && !toolUseIdByTaskId.has(subagent.transcriptAgentId)) {
      toolUseIdByTaskId.set(subagent.transcriptAgentId, subagent.agentThreadId ?? subagent.id);
    }
  }
  for (const activity of sortedActivities) {
    if (
      activity.kind !== "task.started" &&
      activity.kind !== "task.progress" &&
      activity.kind !== "task.completed"
    ) {
      continue;
    }
    const payload = asRecord(activity.payload);
    const taskId = asTrimmedString(payload?.taskId);
    const toolUseId =
      (taskId ? toolUseIdByTaskId.get(taskId) : undefined) ?? asTrimmedString(payload?.toolUseId);
    if (!toolUseId) {
      continue;
    }
    if (taskId && !taskIdByToolUseId.has(toolUseId)) {
      taskIdByToolUseId.set(toolUseId, taskId);
    }
    if (taskId && !toolUseIdByTaskId.has(taskId)) {
      toolUseIdByTaskId.set(taskId, toolUseId);
    }
    const telemetry = mergeSubagentTelemetry(
      telemetryByToolUseId.get(toolUseId),
      payload ?? {},
      // A settled task is no longer working on a step; its totals still are
      // the best summary of what the agent did.
      activity.kind === "task.completed",
    );
    if (telemetry) {
      telemetryByToolUseId.set(toolUseId, telemetry);
    }
  }

  for (const activity of sortedActivities) {
    const payload =
      activity.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : null;
    if (payload === null) {
      continue;
    }

    // Background agents settle between prompts, so their task.completed lands
    // in a different (or no) turn. It links back via toolUseId and only
    // updates already-known records, so it bypasses turn scoping.
    if (activity.kind === "task.completed") {
      applySubagentTaskCompletion(byAgentId, activity, payload, toolUseIdByTaskId);
      continue;
    }

    // An agent task's start and progress edges: a settled record whose task
    // reports work again is the same agent running again, and the task stream
    // is where a roster-seeded record picks up its counters and current step.
    if (activity.kind === "task.started" || activity.kind === "task.progress") {
      applySubagentTaskRun(byAgentId, activity, payload, {
        toolUseIdByTaskId,
        telemetryByToolUseId,
        activityTelemetryByAgentId,
      });
      continue;
    }

    // Promoted runs (a background `codex exec` launched by the main model)
    // narrate their whole lifecycle through semantic metadata activities
    // rather than collab tool items; without this fold the agent only ever
    // reaches the UI through a durable-roster snapshot, i.e. after a reload.
    if (activity.kind === "subagent.metadata") {
      applySubagentMetadataActivity(byAgentId, pendingSpawnKeysByCallId, activity, payload);
      continue;
    }

    if (extractWorkLogItemType(payload) !== "collab_agent_tool_call") {
      continue;
    }

    const data = asRecord(payload?.data);
    const nativeItem = asRecord(data?.item);
    const item =
      nativeItem ??
      claudeSubagentActivityItem({
        activityId: activity.id,
        activityKind: activity.kind,
        payload,
        data,
      });
    if (!item) {
      continue;
    }
    if (isRootAgentPath(asTrimmedString(item.agentPath))) {
      continue;
    }
    // Native interactions include messages that leave an idle child idle.
    // Older snapshots labeled them running; only child lifecycle events can
    // restart the agent, even when replaying those saved activities.
    if (item.type === "subAgentActivity" && item.kind === "interacted") {
      continue;
    }

    const toolCallId =
      asTrimmedString(item.id) ??
      asTrimmedString(data?.itemId) ??
      asTrimmedString(payload?.toolCallId) ??
      activity.id;
    const tool = asTrimmedString(item.tool)?.trim() ?? null;
    const prompt = asTrimmedString(item.prompt) ?? asTrimmedString(payload?.detail);
    const model = asTrimmedString(item.model);
    const resolvedModel = asTrimmedString(item.resolvedModel);
    const reasoningEffort = asTrimmedString(item.reasoningEffort);
    const receiverThreadIds = stringArray(item.receiverThreadIds);
    const agentStates = extractCollabAgentStates(item.agentsStates);
    const agentIds = uniqueStrings([...receiverThreadIds, ...agentStates.keys()]).filter(
      (id) => !isSubagentWaitPoll(tool, agentStates.get(id)?.status ?? null),
    );
    const resolvedAgentIds =
      agentIds.length > 0 ? agentIds : isSpawnAgentTool(tool) ? [`pending:${toolCallId}`] : [];
    const itemStatus = asTrimmedString(item.status) ?? asTrimmedString(payload?.status);

    // A replayed final report is filed under the call the adapter knows the
    // agent by. After a provider restart that is the call that resumed the
    // agent, which owns no record; the task id it carries still names the
    // agent. Mirrors the server roster.
    const receiptOwner = findSubagentReceiptOwner(
      byAgentId,
      data,
      resolvedAgentIds,
      toolUseIdByTaskId,
    );
    if (receiptOwner) {
      applySubagentReceipt(byAgentId, receiptOwner, activity, {
        tool,
        itemStatus,
        state: agentStates.get(toolCallId) ?? null,
        reportedBy: mergeSubagentProviders(undefined, { payload: payload ?? null }),
      });
      continue;
    }

    const pendingKey = pendingSpawnKeysByCallId.get(toolCallId);
    const firstConcreteAgentId = resolvedAgentIds.find(
      (agentId) => !agentId.startsWith("pending:"),
    );
    if (pendingKey && firstConcreteAgentId) {
      const pendingRecord = byAgentId.get(pendingKey);
      if (pendingRecord) {
        byAgentId.set(firstConcreteAgentId, {
          ...pendingRecord,
          ...keepSubagentProviders(pendingRecord, byAgentId.get(firstConcreteAgentId)),
          id: firstConcreteAgentId,
          agentThreadId: firstConcreteAgentId,
          updatedAt: activity.createdAt,
        });
        byAgentId.delete(pendingKey);
      }
      pendingSpawnKeysByCallId.delete(toolCallId);
    }

    for (const agentId of resolvedAgentIds) {
      const previous = byAgentId.get(agentId);
      // Fold every agent to its latest lifecycle state before applying turn
      // visibility. Codex children can outlive their spawning root turn even
      // though they have no separate task.* stream like Claude does.
      const pendingAgent = agentId.startsWith("pending:");
      if (pendingAgent) {
        pendingSpawnKeysByCallId.set(toolCallId, agentId);
      }
      const state = agentStates.get(agentId) ?? null;
      const stateStatus = state?.status ?? null;
      const stateMessage = state?.message ?? null;
      const reportedStatus = normalizeSubagentProgressStatus({
        tool,
        itemStatus,
        stateStatus,
      });
      // A forwarded message says the agent spoke, not that it runs: Claude
      // keeps forwarding an agent's messages under its spawn call after the
      // run settles. Only its task stream can revive a settled agent
      // (applySubagentTaskRun). Mirrors the server roster.
      const status =
        nativeItem === null &&
        asTrimmedString(data?.subagentLiveText) !== null &&
        previous !== undefined &&
        !isActiveSubagentStatus(previous.status) &&
        isActiveSubagentStatus(reportedStatus)
          ? previous.status
          : reportedStatus;
      const parsedObjective = parseSubagentObjective(prompt);
      const pathMetadata = deriveSubagentPathMetadata(
        asTrimmedString(item.agentPath) ?? previous?.agentPath ?? null,
      );
      const role =
        asTrimmedString(item.agentRole) ??
        asTrimmedString(item.role) ??
        parsedObjective.role ??
        subagentRoleFromAgentPath(pathMetadata?.agentPath ?? null) ??
        previous?.role ??
        null;
      const nickname =
        asTrimmedString(item.agentNickname) ??
        asTrimmedString(item.agent_nickname) ??
        asTrimmedString(item.nickname) ??
        previous?.nickname ??
        null;
      const label = subagentDisplayLabel({
        role,
        nickname: null,
      });
      const objective = parsedObjective.objective ?? prompt ?? previous?.objective ?? null;
      const terminalResult = isTerminalSubagentResult({
        itemStatus,
        stateStatus,
        stateMessage,
      });
      const resultBody = terminalResult ? stateMessage : (previous?.resultBody ?? null);
      const resultCreatedAt = terminalResult
        ? activity.createdAt
        : (previous?.resultCreatedAt ?? null);
      const resultActivityId = terminalResult ? activity.id : (previous?.resultActivityId ?? null);
      // Streamed progress text from a still-running agent; the terminal
      // result supersedes it.
      const liveBody =
        resultBody !== null
          ? null
          : (asTrimmedString(data?.subagentLiveText) ?? previous?.liveBody ?? null);
      const liveBodyUpdatedAt =
        resultBody !== null
          ? null
          : asTrimmedString(data?.subagentLiveText)
            ? (asTrimmedString(data?.subagentLiveTextAt) ?? activity.createdAt)
            : (previous?.liveBodyUpdatedAt ?? null);

      const turnId = activity.turnId ?? previous?.turnId ?? null;
      // What the spawn asked for always wins; the turn's own selection is the
      // floor for spawns that stated nothing. That includes native
      // `subAgentActivity` spawns: Codex v2 clones the parent thread's config
      // into the child and never states the child's model or effort on the
      // wire, so the parent turn's dispatched selection is the truthful
      // default. Explicit spawn args and provider-stated models (rare, and
      // absent from the v2 wire today) still override it above.
      const inherited = turnId === null ? undefined : turnModelSelections.get(turnId);

      byAgentId.set(agentId, {
        id: agentId,
        agentThreadId: pendingAgent ? null : agentId,
        transcriptAgentId: pendingAgent
          ? null
          : (taskIdByToolUseId.get(agentId) ?? previous?.transcriptAgentId ?? agentId),
        spawnCallId: toolCallId,
        agentPath: pathMetadata?.agentPath ?? null,
        parentAgentPath: pathMetadata?.parentAgentPath ?? null,
        treeDepth: pathMetadata?.treeDepth ?? 0,
        ...mergeSubagentProviders(previous, { payload: payload ?? null }),
        turnId,
        label,
        ...(nickname ? { nickname } : {}),
        role,
        objective,
        status,
        statusLabel: subagentProgressStatusLabel(status),
        resolvedModel: resolvedModel ?? previous?.resolvedModel ?? null,
        model:
          resolvedModel ??
          previous?.resolvedModel ??
          model ??
          previous?.model ??
          inherited?.model ??
          null,
        reasoningEffort:
          reasoningEffort ?? previous?.reasoningEffort ?? inherited?.reasoningEffort ?? null,
        liveBody,
        liveBodyUpdatedAt,
        // Claude supplies a dedicated task stream. Codex child work arrives as
        // ordinary activities tagged with the child thread id, so fold those
        // into the same compact live-step shape.
        telemetry:
          combineSubagentTelemetry(
            telemetryByToolUseId.get(agentId),
            activityTelemetryByAgentId.get(agentId),
          ) ??
          previous?.telemetry ??
          null,
        createdAt: previous?.createdAt ?? activity.createdAt,
        updatedAt: activity.createdAt,
        resultActivityId,
        resultEventSequence: terminalResult
          ? subagentResultEventSequence(previous, activity, resultBody)
          : previous?.resultEventSequence,
        liveEventSequence: asTrimmedString(data?.subagentLiveText)
          ? activity.eventSequence
          : previous?.liveEventSequence,
        resultBody,
        resultCreatedAt,
      });
    }
  }

  return [...byAgentId.values()].toSorted((left, right) => {
    const createdAtComparison = left.createdAt.localeCompare(right.createdAt);
    return createdAtComparison === 0 ? left.id.localeCompare(right.id) : createdAtComparison;
  });
}

function collectSubagentActivityTelemetry(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlyMap<string, SubagentTelemetry> {
  const byAgentId = new Map<string, SubagentTelemetry>();
  const attributedActivities = activities.filter((activity) => {
    const payload = asRecord(activity.payload);
    const data = asRecord(payload?.data);
    return Boolean(
      asTrimmedString(payload?.sourceAgentThreadId) ?? asTrimmedString(data?.sourceAgentThreadId),
    );
  });
  for (const entry of deriveWorkLogEntries(attributedActivities)) {
    const agentId = entry.subagentTask?.toolUseId;
    if (!agentId) {
      continue;
    }
    const runningStep =
      entry.executionState === "running"
        ? entry.itemType === "command_execution"
          ? "Running command"
          : entry.itemType === "file_change"
            ? "Editing files"
            : entry.itemType === "web_search"
              ? "Searching the web"
              : null
        : null;
    // The step describes the moment, so the newest entry wins; the line
    // counts describe the whole run, so they accumulate.
    const previous = byAgentId.get(agentId);
    const edited = sumChangedFileStats(entry.changedFileStats);
    byAgentId.set(agentId, {
      step: (runningStep ?? entry.label.trim()) || null,
      totalTokens: null,
      toolUses: null,
      durationMs: null,
      additions: edited
        ? (previous?.additions ?? 0) + edited.additions
        : (previous?.additions ?? null),
      deletions: edited
        ? (previous?.deletions ?? 0) + edited.deletions
        : (previous?.deletions ?? null),
    });
  }
  return byAgentId;
}

/** Total +/- across one work-log entry's per-file stats, or null when the
 *  entry changed no files. */
function sumChangedFileStats(
  stats: ReadonlyArray<FileChangeStat> | undefined,
): DiffLineStats | null {
  if (!stats || stats.length === 0) {
    return null;
  }
  let additions = 0;
  let deletions = 0;
  for (const stat of stats) {
    additions += stat.additions;
    deletions += stat.deletions;
  }
  return { additions, deletions };
}

/** Folds one task activity into the running telemetry for an agent. Counters
 *  are cumulative and only ever move forward, so a later activity that omits
 *  them (task.completed carries no usage) keeps the last known totals. Only
 *  task.progress reports a step; task.started/completed carry the task
 *  description instead, which the record already shows as the goal. */
function mergeSubagentTelemetry(
  previous: SubagentTelemetry | undefined,
  payload: Record<string, unknown>,
  settled: boolean,
): SubagentTelemetry | null {
  const usage = asRecord(payload.usage);
  const step = settled ? null : asTrimmedString(payload.detail);
  const next: SubagentTelemetry = {
    step: step ?? (settled ? null : (previous?.step ?? null)),
    totalTokens: asPositiveNumber(usage?.total_tokens) ?? previous?.totalTokens ?? null,
    toolUses: asPositiveNumber(usage?.tool_uses) ?? previous?.toolUses ?? null,
    durationMs: asPositiveNumber(usage?.duration_ms) ?? previous?.durationMs ?? null,
    additions: previous?.additions ?? null,
    deletions: previous?.deletions ?? null,
  };
  return next.step === null &&
    next.totalTokens === null &&
    next.toolUses === null &&
    next.durationMs === null &&
    next.additions === null &&
    next.deletions === null
    ? null
    : next;
}

/** Task-stream counters and activity-derived line counts describe the same
 *  agent from two feeds: Claude reports usage on its task stream but the edits
 *  only through forwarded items, and a Codex child has no task stream at all.
 *  Taking whichever exists field by field is what lets one agent show both. */
function combineSubagentTelemetry(
  taskStream: SubagentTelemetry | undefined,
  activityDerived: SubagentTelemetry | undefined,
): SubagentTelemetry | null {
  if (!taskStream) {
    return activityDerived ?? null;
  }
  return {
    step: taskStream.step ?? activityDerived?.step ?? null,
    totalTokens: taskStream.totalTokens,
    toolUses: taskStream.toolUses,
    durationMs: taskStream.durationMs,
    additions: taskStream.additions ?? activityDerived?.additions ?? null,
    deletions: taskStream.deletions ?? activityDerived?.deletions ?? null,
  };
}

function asPositiveNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/** Settles a spawned agent's status from a task.completed activity that links
 *  back via toolUseId. Status only — the agent's message arrives through the
 *  tool item completion replay, and the task summary is not agent output. */
function applySubagentTaskCompletion(
  byAgentId: Map<string, InternalSubagentRecord>,
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown>,
  toolUseIdByTaskId: ReadonlyMap<string, string>,
): void {
  const record = findSubagentRecordForTask(byAgentId, payload, toolUseIdByTaskId)?.record;
  if (!record) {
    return;
  }
  const rawStatus = asTrimmedString(payload.status);
  const status: SubagentProgressStatus =
    rawStatus === "failed" ? "failed" : rawStatus === "stopped" ? "interrupted" : "completed";
  byAgentId.set(record.id, {
    ...record,
    status,
    statusLabel: subagentProgressStatusLabel(status),
    // The task settled; live progress text no longer describes the agent.
    liveBody: null,
    liveBodyUpdatedAt: null,
    telemetry: record.telemetry ? { ...record.telemetry, step: null } : record.telemetry,
    updatedAt: activity.createdAt,
  });
}

/** The record an agent task's edge belongs to, with the tool use id its
 *  counters are kept under. The task id wins over the reported call: a
 *  synthesized completion carries no toolUseId, and a resumed run reports
 *  under the call that revived it, while the spawn owns the row. Update-only
 *  by construction: a task naming no known record yields none. */
function findSubagentRecordForTask(
  byAgentId: ReadonlyMap<string, InternalSubagentRecord>,
  payload: Record<string, unknown>,
  toolUseIdByTaskId: ReadonlyMap<string, string>,
): { readonly record: InternalSubagentRecord; readonly toolUseId: string } | undefined {
  const taskId = asTrimmedString(payload.taskId);
  const toolUseId =
    (taskId ? toolUseIdByTaskId.get(taskId) : undefined) ?? asTrimmedString(payload.toolUseId);
  if (!toolUseId) {
    return undefined;
  }
  const ownerKey = byAgentId.has(toolUseId)
    ? toolUseId
    : findSubagentKeyBySpawnCallId(byAgentId, toolUseId);
  const record = ownerKey ? byAgentId.get(ownerKey) : undefined;
  return record ? { record, toolUseId } : undefined;
}

/** Folds an agent task's start or progress edge into its record. Mirrors the
 *  server roster: a settled record whose task reports work again is the same
 *  agent running again (Claude's `SendMessage` revives a background agent
 *  under its original task id, inside the turn that sent the message), not a
 *  second row. The task stream is also where a record seeded from the roster
 *  picks up its counters and current step once its spawn item has aged out of
 *  the activity window. Background commands share these activity kinds and
 *  are skipped. */
function applySubagentTaskRun(
  byAgentId: Map<string, InternalSubagentRecord>,
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown>,
  links: {
    readonly toolUseIdByTaskId: ReadonlyMap<string, string>;
    readonly telemetryByToolUseId: ReadonlyMap<string, SubagentTelemetry>;
    readonly activityTelemetryByAgentId: ReadonlyMap<string, SubagentTelemetry>;
  },
): void {
  if (!isClaudeAgentTaskPayload(payload)) {
    return;
  }
  const match = findSubagentRecordForTask(byAgentId, payload, links.toolUseIdByTaskId);
  if (!match) {
    return;
  }
  const { record, toolUseId } = match;
  const reopened = !isActiveSubagentStatus(record.status);
  const status: SubagentProgressStatus = reopened ? "running" : record.status;
  byAgentId.set(record.id, {
    ...record,
    status,
    statusLabel: subagentProgressStatusLabel(status),
    turnId: reopened ? (activity.turnId ?? record.turnId) : record.turnId,
    telemetry:
      combineSubagentTelemetry(
        links.telemetryByToolUseId.get(toolUseId),
        links.activityTelemetryByAgentId.get(record.id),
      ) ?? record.telemetry,
    updatedAt: reopened ? activity.createdAt : record.updatedAt,
  });
}

/** The record a replayed task-notification result belongs to when the item it
 *  completes owns none. Null when the item owns a record (the normal fold
 *  applies) or when nothing names the agent (the item then stands for itself,
 *  so the agent's only output is kept). */
function findSubagentReceiptOwner(
  byAgentId: ReadonlyMap<string, InternalSubagentRecord>,
  data: Record<string, unknown> | null,
  itemAgentIds: ReadonlyArray<string>,
  toolUseIdByTaskId: ReadonlyMap<string, string>,
): InternalSubagentRecord | null {
  const taskId = claudeSubagentNotificationTaskId(data);
  if (!taskId) {
    return null;
  }
  const itemOwnsRecord = itemAgentIds.some(
    (agentId) =>
      byAgentId.has(agentId) || findSubagentKeyBySpawnCallId(byAgentId, agentId) !== null,
  );
  if (itemOwnsRecord) {
    return null;
  }
  const ownerToolUseId = toolUseIdByTaskId.get(taskId);
  if (ownerToolUseId === undefined) {
    return null;
  }
  const ownerKey = byAgentId.has(ownerToolUseId)
    ? ownerToolUseId
    : findSubagentKeyBySpawnCallId(byAgentId, ownerToolUseId);
  return (ownerKey ? byAgentId.get(ownerKey) : undefined) ?? null;
}

/** Lands a replayed final report on the record that owns the agent. Only the
 *  lifecycle changes: the synthesized item knows nothing else about the agent,
 *  and its detail is the notification summary, not the objective. */
function applySubagentReceipt(
  byAgentId: Map<string, InternalSubagentRecord>,
  record: InternalSubagentRecord,
  activity: OrchestrationThreadActivity,
  input: {
    readonly tool: string | null;
    readonly itemStatus: string | null;
    readonly state: CollabAgentStateSnapshot | null;
    /** The session the receipt came from. Mirrors the server roster: it only
     *  fills a gap, on an agent recorded before sessions were tracked. */
    readonly reportedBy: SubagentProviders;
  },
): void {
  const stateStatus = input.state?.status ?? null;
  const stateMessage = input.state?.message ?? null;
  if (isSubagentWaitPoll(input.tool, stateStatus)) return;
  const status = normalizeSubagentProgressStatus({
    tool: input.tool,
    itemStatus: input.itemStatus,
    stateStatus,
  });
  const terminalResult = isTerminalSubagentResult({
    itemStatus: input.itemStatus,
    stateStatus,
    stateMessage,
  });
  byAgentId.set(record.id, {
    ...record,
    ...keepSubagentProviders(record, { ...input.reportedBy, agentProvider: null }),
    status,
    statusLabel: subagentProgressStatusLabel(status),
    liveBody: terminalResult ? null : record.liveBody,
    liveBodyUpdatedAt: terminalResult ? null : record.liveBodyUpdatedAt,
    resultActivityId: terminalResult ? activity.id : record.resultActivityId,
    resultEventSequence: terminalResult
      ? subagentResultEventSequence(record, activity, stateMessage)
      : record.resultEventSequence,
    resultBody: terminalResult ? stateMessage : record.resultBody,
    resultCreatedAt: terminalResult ? activity.createdAt : record.resultCreatedAt,
    updatedAt: activity.createdAt,
  });
}

/** Folds a semantic `subagent.metadata` activity (the promoted-run lifecycle
 *  channel: role, objective, effective settings, status, final result) into
 *  the same records collab tool items build. Mirrors the server projection's
 *  metadata patch so the live view and the durable roster tell one story. */
function applySubagentMetadataActivity(
  byAgentId: Map<string, InternalSubagentRecord>,
  pendingSpawnKeysByCallId: Map<string, string>,
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown>,
): void {
  const agentThreadId = asTrimmedString(payload.agentThreadId);
  const callId = asTrimmedString(payload.spawnCallId) ?? asTrimmedString(payload.callId);
  // Later updates (notably completion) usually carry only the call id, so
  // resolve through the record that already owns it: either the roster seed
  // or the earlier update that migrated the pending record onto the agent id.
  // Otherwise the completion would land on a fresh pending record and the
  // real one would stay "Running" forever.
  const ownerKey = callId ? findSubagentKeyBySpawnCallId(byAgentId, callId) : null;
  const key = agentThreadId ?? ownerKey ?? (callId ? `pending:${callId}` : null);
  if (!key) {
    return;
  }

  // The id usually arrives on a later metadata update than the spawn; migrate
  // the pending record the same way collab items do.
  if (agentThreadId && callId) {
    const pendingKey = pendingSpawnKeysByCallId.get(callId);
    if (pendingKey) {
      const pendingRecord = byAgentId.get(pendingKey);
      if (pendingRecord) {
        byAgentId.set(agentThreadId, {
          ...pendingRecord,
          ...keepSubagentProviders(pendingRecord, byAgentId.get(agentThreadId)),
          id: agentThreadId,
          agentThreadId,
          updatedAt: activity.createdAt,
        });
        byAgentId.delete(pendingKey);
      }
      pendingSpawnKeysByCallId.delete(callId);
    }
  }

  const previous = byAgentId.get(key);
  const rawStatus = asTrimmedString(payload.status);
  const explicitStatus: SubagentProgressStatus | null =
    rawStatus === "starting" ||
    rawStatus === "running" ||
    rawStatus === "waiting" ||
    rawStatus === "completed" ||
    rawStatus === "failed" ||
    rawStatus === "interrupted"
      ? rawStatus
      : null;
  // A patch that states no lifecycle status (a background flag, a nesting
  // depth) describes an agent some other activity introduced. When none did —
  // a shell command moved to the background, a resume call for a spawn this
  // window never saw — there is no agent to describe. The server roster
  // creates no row for such a patch either.
  if (!previous && explicitStatus === null) {
    return;
  }
  if (!agentThreadId && callId && key.startsWith("pending:")) {
    pendingSpawnKeysByCallId.set(callId, key);
  }
  const status: SubagentProgressStatus = explicitStatus ?? previous?.status ?? "running";
  const role =
    asTrimmedString(payload.agentRole) ??
    asTrimmedString(payload.role) ??
    asTrimmedString(payload.taskName) ??
    previous?.role ??
    null;
  const nickname =
    asTrimmedString(payload.nickname) ??
    asTrimmedString(payload.agentNickname) ??
    previous?.nickname ??
    null;
  const modelSource =
    asTrimmedString(payload.modelSource) ?? asTrimmedString(payload.modelProvenance);
  const model = asTrimmedString(payload.model);
  const requestedModel =
    asTrimmedString(payload.requestedModel) ??
    (modelSource === "explicit" || modelSource === "inherited" ? model : null);
  const resolvedModel =
    asTrimmedString(payload.resolvedModel) ??
    (modelSource === "provider" ? model : null) ??
    previous?.resolvedModel ??
    null;
  const resultBody =
    (typeof payload.resultBody === "string" && payload.resultBody.trim().length > 0
      ? payload.resultBody
      : null) ??
    previous?.resultBody ??
    null;
  const resultIsNew = resultBody !== null && (previous?.resultBody ?? null) === null;

  byAgentId.set(key, {
    id: key,
    agentThreadId: agentThreadId ?? previous?.agentThreadId ?? null,
    transcriptAgentId:
      asTrimmedString(payload.transcriptAgentId) ?? previous?.transcriptAgentId ?? agentThreadId,
    spawnCallId: callId ?? previous?.spawnCallId ?? null,
    agentPath: asTrimmedString(payload.agentPath) ?? previous?.agentPath ?? null,
    parentAgentPath: asTrimmedString(payload.parentAgentPath) ?? previous?.parentAgentPath ?? null,
    treeDepth: previous?.treeDepth ?? 0,
    ...(previous?.isBackgrounded !== undefined ? { isBackgrounded: previous.isBackgrounded } : {}),
    ...mergeSubagentProviders(previous, { payload, namesAgentProvider: true }),
    turnId: activity.turnId ?? previous?.turnId ?? null,
    label: subagentDisplayLabel({ role, nickname: null }),
    ...(nickname ? { nickname } : {}),
    role,
    objective:
      asTrimmedString(payload.objective) ??
      asTrimmedString(payload.prompt) ??
      previous?.objective ??
      null,
    status,
    statusLabel: subagentProgressStatusLabel(status),
    resolvedModel,
    model: resolvedModel ?? requestedModel ?? previous?.model ?? null,
    reasoningEffort: asTrimmedString(payload.reasoningEffort) ?? previous?.reasoningEffort ?? null,
    // A settled agent's live text no longer describes it.
    liveBody: resultBody !== null ? null : (previous?.liveBody ?? null),
    liveBodyUpdatedAt: resultBody !== null ? null : (previous?.liveBodyUpdatedAt ?? null),
    telemetry: previous?.telemetry ?? null,
    createdAt: previous?.createdAt ?? activity.createdAt,
    updatedAt: activity.createdAt,
    resultActivityId: resultIsNew ? activity.id : (previous?.resultActivityId ?? null),
    resultEventSequence: resultIsNew ? activity.eventSequence : previous?.resultEventSequence,
    liveEventSequence: previous?.liveEventSequence,
    resultBody,
    resultCreatedAt: resultIsNew
      ? (asTrimmedString(payload.resultCreatedAt) ?? activity.createdAt)
      : (previous?.resultCreatedAt ?? null),
  });
}

function findSubagentKeyBySpawnCallId(
  byAgentId: ReadonlyMap<string, InternalSubagentRecord>,
  callId: string,
): string | null {
  for (const [key, record] of byAgentId) {
    if (record.spawnCallId === callId) {
      return key;
    }
  }
  return null;
}

function extractCollabAgentStates(value: unknown): Map<string, CollabAgentStateSnapshot> {
  const record = asRecord(value);
  const result = new Map<string, CollabAgentStateSnapshot>();
  if (!record) {
    return result;
  }

  for (const [agentThreadId, rawState] of Object.entries(record)) {
    const state = asRecord(rawState);
    if (!agentThreadId || !state) {
      continue;
    }
    result.set(agentThreadId, {
      status: asTrimmedString(state.status),
      message: asTrimmedString(state.message),
    });
  }
  return result;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map((entry) => asTrimmedString(entry))
    .filter((entry): entry is string => entry !== null);
}

function subagentRoleFromAgentPath(agentPath: string | null): string | null {
  const lastSegment = agentPath
    ?.split(/[\\/]+/u)
    .findLast((segment) => segment.trim().length > 0)
    ?.trim();
  return lastSegment && lastSegment.toLowerCase() !== "root" ? lastSegment : null;
}

interface SubagentPathMetadata {
  agentPath: string;
  parentAgentPath: string | null;
  treeDepth: number;
}

function deriveSubagentPathMetadata(agentPath: string | null): SubagentPathMetadata | null {
  if (!agentPath) {
    return null;
  }

  const segments = agentPath
    .split(/[\\/]+/u)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return null;
  }

  const normalizedPath = `/${segments.join("/")}`;
  const rootOffset = segments[0]?.toLowerCase() === "root" ? 1 : 0;
  const agentSegments = segments.slice(rootOffset);
  const treeDepth = Math.max(0, agentSegments.length - 1);
  const parentSegments = segments.slice(0, -1);

  return {
    agentPath: normalizedPath,
    parentAgentPath:
      agentSegments.length > 1 && parentSegments.length > 0 ? `/${parentSegments.join("/")}` : null,
    treeDepth,
  };
}

function isTerminalSubagentResult(input: {
  itemStatus: string | null;
  stateStatus: string | null;
  stateMessage: string | null;
}): input is typeof input & { stateMessage: string } {
  if (input.stateMessage === null) {
    return false;
  }

  const normalizedState = normalizeStatusToken(input.stateStatus);
  if (
    normalizedState !== "completed" &&
    normalizedState !== "shutdown" &&
    normalizedState !== "errored" &&
    normalizedState !== "error" &&
    normalizedState !== "interrupted"
  ) {
    return false;
  }

  const normalizedItem = normalizeStatusToken(input.itemStatus);
  if (normalizedItem !== "" && normalizedItem !== "completed") {
    return false;
  }
  return true;
}

function normalizeSubagentProgressStatus(input: {
  tool: string | null;
  itemStatus: string | null;
  stateStatus: string | null;
}): SubagentProgressStatus {
  const reported = reportedSubagentStatus(input.stateStatus);
  if (reported) return reported;

  const normalizedTool = input.tool?.trim().toLowerCase();
  const normalizedItem = normalizeStatusToken(input.itemStatus);
  if (normalizedTool === "spawnagent" && normalizedItem !== "completed") {
    return "starting";
  }
  if (normalizedTool === "closeagent" && normalizedItem !== "completed") {
    return "waiting";
  }
  if (normalizedItem === "failed" || normalizedItem === "errored" || normalizedItem === "error") {
    return "failed";
  }
  if (normalizedItem === "interrupted") {
    return "interrupted";
  }
  if (normalizedItem === "completed" && normalizedTool === "closeagent") {
    return "completed";
  }
  if (
    normalizedItem === "inprogress" ||
    normalizedItem === "running" ||
    normalizedItem === "pending"
  ) {
    return normalizedTool === "spawnagent" ? "starting" : "running";
  }
  return "running";
}

export function isActiveSubagentStatus(status: SubagentProgressStatus): boolean {
  return status === "starting" || status === "running" || status === "waiting";
}

function isFailedSubagentStatus(status: SubagentProgressStatus): boolean {
  return status === "failed";
}

function subagentProgressStatusLabel(status: SubagentProgressStatus): string {
  switch (status) {
    case "starting":
      return "Starting";
    case "running":
      return "Running";
    case "waiting":
      return "Waiting";
    case "completed":
      return "Done";
    case "failed":
      return "Error";
    case "interrupted":
      return "Stopped";
  }
}

function parseSubagentObjective(prompt: string | null): {
  role: string | null;
  objective: string | null;
} {
  if (!prompt) {
    return { role: null, objective: null };
  }

  const firstLine = prompt
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  const source = firstLine ?? prompt.trim();
  const roleMatch = /^([A-Za-z][A-Za-z0-9_-]{1,32})\s*:\s*(.+)$/u.exec(source);
  const objective = source.replace(/^(?:read-only\s+task|task)\.\s*/iu, "").trim();
  if (roleMatch) {
    return {
      role: roleMatch[1]?.replace(/[_-]+/gu, " ").toLowerCase() ?? null,
      objective: roleMatch[2]?.trim() ?? objective,
    };
  }
  return {
    role: null,
    objective: objective || null,
  };
}

function subagentDisplayLabel(input: { role: string | null; nickname: string | null }): string {
  const raw = input.nickname ?? input.role;
  if (!raw) {
    return "Subagent";
  }
  const normalized = formatSubagentNameToken(raw);
  if (!normalized) {
    return "Subagent";
  }
  return `${normalized} subagent`;
}

function formatSubagentNameToken(value: string): string | null {
  const normalized = value.replace(/[_-]+/gu, " ").replace(/\s+/gu, " ").trim();
  if (!normalized) {
    return null;
  }
  return `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}`;
}

function summarizeSubagentProgress(input: {
  activeCount: number;
  completedCount: number;
  failedCount: number;
  stoppedCount: number;
  totalCount: number;
}): string {
  if (input.activeCount > 0) {
    return formatSubagentCount(input.activeCount, "subagent active", "subagents active");
  }
  if (input.failedCount > 0) {
    return formatSubagentCount(
      input.failedCount,
      "subagent needs attention",
      "subagents need attention",
    );
  }
  if (input.stoppedCount > 0) {
    return formatSubagentCount(input.stoppedCount, "subagent stopped", "subagents stopped");
  }
  if (input.completedCount > 0) {
    return formatSubagentCount(input.completedCount, "subagent finished", "subagents finished");
  }
  return formatSubagentCount(input.totalCount, "subagent", "subagents");
}

function deriveSubagentProgressBadge(input: {
  activeCount: number;
  completedCount: number;
  failedCount: number;
  stoppedCount: number;
  totalCount: number;
}): SubagentProgressBadgeState {
  if (input.activeCount > 0) {
    return {
      label: String(input.activeCount),
      ariaLabel: formatSubagentCount(input.activeCount, "subagent active", "subagents active"),
      tone: "active",
      pulse: true,
    };
  }
  if (input.failedCount > 0) {
    return {
      label: String(input.failedCount),
      ariaLabel: formatSubagentCount(
        input.failedCount,
        "subagent needs attention",
        "subagents need attention",
      ),
      tone: "warning",
      pulse: false,
    };
  }
  if (input.stoppedCount > 0) {
    return {
      label: String(input.stoppedCount),
      ariaLabel: formatSubagentCount(input.stoppedCount, "subagent stopped", "subagents stopped"),
      tone: "idle",
      pulse: false,
    };
  }
  if (input.completedCount > 0) {
    return {
      label: String(input.completedCount),
      ariaLabel: formatSubagentCount(
        input.completedCount,
        "subagent finished",
        "subagents finished",
      ),
      tone: "complete",
      pulse: false,
    };
  }
  return {
    label: String(input.totalCount),
    ariaLabel: formatSubagentCount(input.totalCount, "subagent", "subagents"),
    tone: "idle",
    pulse: false,
  };
}

function formatSubagentCount(count: number, singular: string, plural: string): string {
  return `${count.toLocaleString()} ${count === 1 ? singular : plural}`;
}

/** The thread's workflow tasks: Claude reports a workflow as one background
 *  task of type `local_workflow`, named on its start. */
function collectWorkflowTaskIds(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const activity of activities) {
    if (activity.kind !== "task.started" && activity.kind !== "task.completed") continue;
    const payload = asRecord(activity.payload);
    const taskId = asTrimmedString(payload?.taskId);
    if (taskId && asTrimmedString(payload?.taskType) === "local_workflow") ids.add(taskId);
  }
  return ids;
}

function isWorkflowTaskActivity(
  activity: OrchestrationThreadActivity,
  workflowTaskIds: ReadonlySet<string>,
): boolean {
  if (activity.kind !== "task.progress" && activity.kind !== "task.completed") return false;
  const taskId = asTrimmedString(asRecord(activity.payload)?.taskId);
  return taskId !== null && workflowTaskIds.has(taskId);
}

export function deriveWorkLogEntries(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  activeTurnId?: TurnId | null,
): WorkLogEntry[] {
  const ordered = filterRecoveredApiRetries(
    filterPairedGuardianReviewWarnings(
      filterSupersededManualContextCompactionActivities(activities).toSorted(
        compareActivitiesByOrder,
      ),
    ),
  );
  const agentTaskIndex = collectAgentTaskIndex(ordered);
  const denials = collectPermissionDenials(ordered);
  const approvalWaits = collectApprovalWaits(ordered);
  const workflowTaskIds = collectWorkflowTaskIds(ordered);
  const errorSends = collectErrorSends(ordered);
  const entries = ordered
    // A denial is told on the step it turned down.
    .filter((activity) => permissionDenialToolUseId(activity) === null)
    // The Claude SDK's own diagnostics ("[ede_diagnostic] result_type=user
    // ...") say nothing a reader can act on.
    .filter(
      (activity) =>
        activity.kind !== "runtime.error" ||
        !(asTrimmedString(asRecord(activity.payload)?.message) ?? "").startsWith(
          "[ede_diagnostic]",
        ),
    )
    // The approval card shows a request while it is open (from the raw
    // activities), and the call's own row shows what came of it. As entries
    // they would read as extra runs, or merge into an edit's row.
    .filter((activity) => activity.kind !== "approval.requested")
    .filter((activity) => activity.kind !== "approval.resolved")
    .filter((activity) => activity.kind !== "task.started")
    // A workflow's progress and end are its run card's (WorkflowRunCard).
    .filter((activity) => !isWorkflowTaskActivity(activity, workflowTaskIds))
    .filter((activity) => activity.kind !== "subagent.result")
    .filter((activity) => activity.kind !== "subagent.metadata")
    .filter((activity) => activity.kind !== "thread.fork.context")
    // A moved thread's boundary is its own row, and so is the line that says
    // its carried session fell back (deriveMovedInEntries).
    .filter((activity) => activity.kind !== THREAD_MOVED_IN_ACTIVITY_KIND)
    .filter((activity) => activity.kind !== ThreadNativeSessionFellBackActivityKind)
    .filter((activity) => activity.kind !== "context-window.updated")
    // Account telemetry; belongs in a usage meter, not the work narrative.
    .filter((activity) => activity.kind !== "account.rate-limits.updated")
    .filter((activity) => activity.kind !== "account.updated")
    // MCP startup and OAuth status is ambient extension health. It belongs in
    // plugin settings unless an actual tool call or provider turn is blocked.
    .filter((activity) => activity.kind !== "mcp.status.updated")
    .filter((activity) => activity.kind !== "mcp.oauth.completed")
    .filter((activity) => !isQuietHookActivity(activity))
    .filter((activity) => activity.kind !== "prompt-suggestion.updated")
    .filter((activity) => !isToolHeartbeatActivity(activity))
    .filter(
      (activity) =>
        activity.kind !== "provider.model.safety-buffering" ||
        (activity.turnId === activeTurnId && asRecord(activity.payload)?.showBufferingUi === true),
    )
    .filter((activity) => activity.summary !== "Checkpoint captured")
    .filter((activity) => !isPlanBoundaryToolActivity(activity))
    .filter((activity) => !isSubagentNotificationReplayActivity(activity))
    .map((activity) => {
      const entry = toDerivedWorkLogEntry(activity, agentTaskIndex);
      const sentTo = errorSends.get(activity.id);
      return sentTo ? { ...entry, sentTo } : entry;
    });
  // `activityKind` and `redactedThinking` stay on the emitted entries: the
  // conversation timeline keys its agent-lifecycle parking on the former and
  // its private-thinking row suppression on the latter. Only the
  // derivation-internal collapse key comes off.
  return enrichGenericThinkingEntries(
    collapseBrowserReceipts(
      markBlockedSteps(
        foldCommandTaskCompletions(
          collapseDerivedWorkLogEntries(dropCountedCheckpointFileSummaries(entries)).filter(
            shouldKeepDerivedWorkLogEntry,
          ),
        ),
        denials,
      ).map((entry) => {
        const waits = entry.toolCallId ? approvalWaits.get(entry.toolCallId) : undefined;
        return waits ? { ...entry, approvalWaits: joinWaits(waits) } : entry;
      }),
    ),
  ).map(
    ({
      collapseKey: _collapseKey,
      browserReceipt: _browserReceipt,
      taskToolUseId: _taskToolUseId,
      taskStatus: _taskStatus,
      ...entry
    }) => entry,
  );
}

/** How long each tool call waited for the user, by its call id. */
function collectApprovalWaits(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlyMap<string, ReadonlyArray<ApprovalWait>> {
  const open = new Map<string, { readonly toolCallId: string; readonly from: number }>();
  const waits = new Map<string, ApprovalWait[]>();
  for (const activity of activities) {
    if (activity.kind !== "approval.requested" && activity.kind !== "approval.resolved") continue;
    const payload = asRecord(activity.payload);
    const requestId = asTrimmedString(payload?.requestId);
    const at = Date.parse(activity.createdAt);
    if (!requestId || !Number.isFinite(at)) continue;
    if (activity.kind === "approval.requested") {
      const toolCallId = asTrimmedString(payload?.toolCallId);
      if (toolCallId) open.set(requestId, { toolCallId, from: at });
      continue;
    }
    const asked = open.get(requestId);
    if (!asked) continue;
    open.delete(requestId);
    waits.set(asked.toolCallId, [...(waits.get(asked.toolCallId) ?? []), [asked.from, at]]);
  }
  return waits;
}

/** The same waits in order and apart: one step can ask twice at once (for a
 *  folder, and to run). */
function joinWaits(waits: ReadonlyArray<ApprovalWait>): ReadonlyArray<ApprovalWait> {
  const apart: ApprovalWait[] = [];
  for (const wait of waits.toSorted((a, b) => a[0] - b[0])) {
    const last = apart.at(-1);
    if (last && wait[0] <= last[1]) apart.splice(-1, 1, [last[0], Math.max(last[1], wait[1])]);
    else apart.push(wait);
  }
  return apart;
}

/** A hook that worked is plugin housekeeping (a plugin's note at session
 *  start, a formatter after each edit), so only one that failed or was
 *  cancelled gets a row: its completion, which names the hook and says why.
 *  Its start and output stay quiet even while it runs. */
function isQuietHookActivity(activity: OrchestrationThreadActivity): boolean {
  if (activity.kind === "hook.started" || activity.kind === "hook.progress") {
    return true;
  }
  return activity.kind === "hook.completed" && asRecord(activity.payload)?.outcome === "success";
}

/** A provider's connection retries matter only while they last: once the
 *  provider answers again in that turn (a thought, a tool call, a usage
 *  update), they drop out. Retries nothing followed stay, as one line. */
function filterRecoveredApiRetries(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): OrchestrationThreadActivity[] {
  const lastAnswerIndexByTurn = new Map<string, number>();
  activities.forEach((activity, index) => {
    if (
      activity.turnId &&
      (activity.kind === "context-window.updated" ||
        activity.kind === "thinking.progress" ||
        activity.kind.startsWith("tool."))
    ) {
      lastAnswerIndexByTurn.set(activity.turnId, index);
    }
  });
  return activities.filter((activity, index) => {
    if (
      activity.kind !== "runtime.warning" ||
      asTrimmedString(asRecord(activity.payload)?.warningKind) !== "api-retry" ||
      !activity.turnId
    ) {
      return true;
    }
    const lastAnswer = lastAnswerIndexByTurn.get(activity.turnId);
    return lastAnswer === undefined || lastAnswer < index;
  });
}

/** The tool call a permission denial names (Claude reports each one as a
 *  runtime warning), or null for any other activity. */
function permissionDenialToolUseId(activity: OrchestrationThreadActivity): string | null {
  if (activity.kind !== "runtime.warning") {
    return null;
  }
  const detail = asRecord(asRecord(activity.payload)?.detail);
  return asTrimmedString(detail?.subtype) === "permission_denied"
    ? asTrimmedString(detail?.tool_use_id)
    : null;
}

/** Steps the user or a provider's reviewer turned down, by tool call id. */
function collectPermissionDenials(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlyMap<string, WorkLogStepBlock> {
  const denials = new Map<string, WorkLogStepBlock>();
  const askedAbout = new Map<string, string>();
  for (const activity of activities) {
    if (activity.kind === "approval.requested" || activity.kind === "approval.resolved") {
      const payload = asRecord(activity.payload);
      const requestId = asTrimmedString(payload?.requestId);
      const toolCallId = asTrimmedString(payload?.toolCallId);
      if (!requestId) continue;
      if (activity.kind === "approval.requested") {
        if (toolCallId) askedAbout.set(requestId, toolCallId);
      } else if (payload?.decision === "decline") {
        const declined = askedAbout.get(requestId);
        if (declined) denials.set(declined, { by: "user" });
      }
      continue;
    }
    const toolUseId = permissionDenialToolUseId(activity);
    if (!toolUseId) {
      continue;
    }
    const detail = asRecord(asRecord(activity.payload)?.detail);
    const reason = denialReason(asTrimmedString(detail?.decision_reason));
    denials.set(toolUseId, {
      by:
        asTrimmedString(detail?.decision_reason_type) === "classifier"
          ? "auto-mode"
          : "safety-check",
      ...(reason ? { reason } : {}),
    });
  }
  return denials;
}

/** "[Production Deploy]" reads as "Production Deploy". The generic "Blocked by
 *  classifier" says nothing the step's own line does not. */
function denialReason(reason: string | null): string | null {
  if (!reason || /^blocked by classifier\.?$/iu.test(reason)) {
    return null;
  }
  return reason.replace(/^\[(.*)\]\.?$/u, "$1").trim() || null;
}

/** Claude's reply when the user turns a step down at its permission prompt. */
const USER_DECLINED_REPLY = /^The user doesn't want to proceed with this tool use\b/u;
/** Claude Code's own guards answer a command they stop with a fixed reply. */
const GUARD_REPLY =
  /^(?:<tool_use_error>)?(?:Blocked: |This session is isolated in the worktree\b)/u;

/** Marks the failed steps that never ran because something turned them down,
 *  so they read as blocked rather than as something that went wrong. */
function markBlockedSteps(
  entries: ReadonlyArray<DerivedWorkLogEntry>,
  denials: ReadonlyMap<string, WorkLogStepBlock>,
): DerivedWorkLogEntry[] {
  return entries.map((entry) => {
    if (entry.executionState !== "failed") {
      return entry;
    }
    const reply = entry.outputPreview?.trimStart() ?? "";
    const blocked =
      (entry.toolCallId ? denials.get(entry.toolCallId) : undefined) ??
      (USER_DECLINED_REPLY.test(reply)
        ? { by: "user" as const }
        : GUARD_REPLY.test(reply)
          ? { by: "other" as const }
          : entry.blocked);
    return blocked && blocked !== entry.blocked ? { ...entry, blocked } : entry;
  });
}

/** Codex emits a human-readable guardian warning immediately before the
 *  structured approval-review completion that replaces it. Drop only the
 *  harmless approved duplicate; every non-approved guardian warning remains
 *  visible. */
function filterPairedGuardianReviewWarnings(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): OrchestrationThreadActivity[] {
  const filtered: OrchestrationThreadActivity[] = [];
  for (const activity of activities) {
    const payload = asRecord(activity.payload);
    const isApprovedReviewCompletion =
      activity.kind === "task.completed" &&
      asTrimmedString(payload?.taskType) === "approval-review" &&
      asTrimmedString(asRecord(payload?.approvalReview)?.status) === "approved";
    const previous = filtered.at(-1);
    const previousPayload = previous ? asRecord(previous.payload) : null;
    if (
      isApprovedReviewCompletion &&
      previous?.kind === "runtime.warning" &&
      asTrimmedString(previousPayload?.warningKind) === "guardian"
    ) {
      filtered.pop();
    }
    filtered.push(activity);
  }
  return filtered;
}

/** The task-notification completion replay re-emits the original Task tool
 *  call with the agent's final message. The work log already narrates the
 *  completion via its task.completed entry, and the message itself renders as
 *  the subagent result row — a second tool row would duplicate both. */
function isSubagentNotificationReplayActivity(activity: OrchestrationThreadActivity): boolean {
  if (
    activity.kind !== "tool.started" &&
    activity.kind !== "tool.updated" &&
    activity.kind !== "tool.completed"
  ) {
    return false;
  }
  const payload = asRecord(activity.payload);
  return asRecord(asRecord(payload?.data)?.taskNotification) !== null;
}

function isPlanBoundaryToolActivity(activity: OrchestrationThreadActivity): boolean {
  if (
    activity.kind !== "tool.started" &&
    activity.kind !== "tool.updated" &&
    activity.kind !== "tool.completed"
  ) {
    return false;
  }

  const payload =
    activity.payload && typeof activity.payload === "object"
      ? (activity.payload as Record<string, unknown>)
      : null;
  if (typeof payload?.detail === "string" && payload.detail.startsWith("ExitPlanMode:")) {
    return true;
  }
  // Todo/task-tracker updates already render through the plan progress UI;
  // the raw tool calls would duplicate them in the work log.
  const toolName = asRecord(payload?.data)?.toolName;
  if (typeof toolName !== "string") {
    return false;
  }
  const normalized = toolName.toLowerCase();
  return (
    normalized.includes("todowrite") ||
    normalized === "taskcreate" ||
    normalized === "taskupdate" ||
    normalized === "taskget" ||
    normalized === "tasklist"
  );
}

interface AgentTaskIndex {
  /** Task ids spawned through the Agent/Task tool. `task.completed` payloads
   *  omit `subagentType`, so membership is collected from any lifecycle row
   *  that carries it and applied across the task's whole lifecycle. Background
   *  command tasks never carry it and stay unmarked. */
  readonly agentTaskIds: ReadonlySet<string>;
  /** Spawning collab tool call id → agent (task) ids it launched. */
  readonly agentIdsByToolUseId: ReadonlyMap<string, ReadonlyArray<string>>;
}

function collectAgentTaskIndex(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): AgentTaskIndex {
  const agentTaskIds = new Set<string>();
  const agentIdsByToolUseId = new Map<string, string[]>();
  for (const activity of activities) {
    if (
      activity.kind !== "task.started" &&
      activity.kind !== "task.progress" &&
      activity.kind !== "task.completed"
    ) {
      continue;
    }
    const payload = asRecord(activity.payload);
    const taskId = asTrimmedString(payload?.taskId);
    if (!taskId || !asTrimmedString(payload?.subagentType)) {
      continue;
    }
    agentTaskIds.add(taskId);
    const toolUseId = asTrimmedString(payload?.toolUseId);
    if (toolUseId) {
      const ids = agentIdsByToolUseId.get(toolUseId) ?? [];
      if (!ids.includes(taskId)) {
        ids.push(taskId);
        agentIdsByToolUseId.set(toolUseId, ids);
      }
    }
  }
  return { agentTaskIds, agentIdsByToolUseId };
}

// Codex sends both a raw search call and a typed item. Saved activity can
// contain either. Only a page action tells us the agent actually opened it.
function webSearchLinks(payload: Record<string, unknown> | null): WorkLogWebLink[] {
  const item = asRecord(asRecord(payload?.data)?.item);
  if (item?.type !== "webSearch" && item?.type !== "web_search_call") return [];
  const action = asRecord(item.action);
  const links = new Map<string, WorkLogWebLink>();
  function add(value: unknown, title?: unknown, viewed = false) {
    const raw = asTrimmedString(value);
    if (!raw || !/^https?:\/\//iu.test(raw) || /\s/u.test(raw)) return;
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return;
    }
    if (url.username || url.password || links.has(url.href)) return;
    const label = asTrimmedString(title);
    links.set(url.href, {
      url: url.href,
      ...(label ? { title: label } : {}),
      ...(viewed ? { viewed } : {}),
    });
  }
  if (
    action &&
    ["openPage", "findInPage", "open_page", "find_in_page"].includes(String(action.type))
  ) {
    add(action.url, undefined, true);
  }
  if (Array.isArray(item.results)) {
    for (const result of item.results) {
      const record = asRecord(result);
      add(record?.url, record?.title);
    }
  }
  return [...links.values()];
}

function toDerivedWorkLogEntry(
  activity: OrchestrationThreadActivity,
  agentTaskIndex: AgentTaskIndex,
): DerivedWorkLogEntry {
  const payload =
    activity.payload && typeof activity.payload === "object"
      ? (activity.payload as Record<string, unknown>)
      : null;
  const modelFallback = deriveModelFallbackFromActivity(activity, payload);
  const commandPreview = extractToolCommand(payload, {
    detailMayBeCommand: activity.kind !== "tool.output.updated",
  });
  const itemType = extractWorkLogItemType(payload);
  // Read-only tools (Grep/Read/Glob...) carry `path` arguments in their
  // inputs; only file-change-shaped entries may treat paths as edits.
  const canCarryChangedFiles =
    itemType === undefined || itemType === "file_change" || itemType === "collab_agent_tool_call";
  const changedFiles = canCarryChangedFiles ? extractChangedFiles(payload) : [];
  const changedFileStats = canCarryChangedFiles ? extractChangedFileStats(payload) : [];
  const images = extractWorkLogImages(payload);
  const title = extractToolTitle(payload);
  const isTaskActivity =
    activity.kind === "task.progress" ||
    activity.kind === "task.completed" ||
    activity.kind === "thinking.progress";
  const isRedactedThinkingActivity =
    activity.kind === "thinking.progress" && payload?.redacted === true;
  const taskSummary =
    isTaskActivity && typeof payload?.summary === "string" && payload.summary.length > 0
      ? payload.summary
      : null;
  const taskDetailAsLabel =
    isTaskActivity &&
    !isRedactedThinkingActivity &&
    !taskSummary &&
    typeof payload?.detail === "string" &&
    payload.detail.length > 0
      ? payload.detail
      : null;
  const taskLabel = taskSummary || taskDetailAsLabel;
  const runtimeWarningDisplay = deriveRuntimeWarningDisplay(activity, payload);
  // A dropped move says why under its "Couldn't move to …", and a queued
  // move that never started under its "Didn't move to …".
  const moveFailureReason =
    activity.kind === THREAD_MOVE_FAILED_ACTIVITY_KIND
      ? asTrimmedString(payload?.reason)
      : activity.kind === THREAD_MOVE_NOT_STARTED_ACTIVITY_KIND
        ? asTrimmedString(payload?.words)
        : null;
  const detail = moveFailureReason
    ? moveFailureReason
    : activity.kind === "context-compaction"
      ? extractContextCompactionDetail(payload)
      : isTaskActivity
        ? !taskDetailAsLabel &&
          payload &&
          typeof payload.detail === "string" &&
          payload.detail.length > 0
          ? stripTrailingExitCode(payload.detail).output
          : null
        : (runtimeWarningDisplay?.detail ??
          extractRuntimeActivityDetail(activity, payload) ??
          extractToolDetail(payload, title ?? activity.summary));
  const toolCallId = isTaskActivity ? null : extractToolCallId(payload);
  const browserReceipt = deriveBrowserReceipt(payload);
  const entry: DerivedWorkLogEntry = {
    id: activity.id,
    ...(activity.eventSequence !== undefined ? { eventSequence: activity.eventSequence } : {}),
    createdAt: activity.createdAt,
    label:
      runtimeWarningDisplay?.label ??
      checkBackActivityLabel(activity.kind, activity.payload, Date.now()) ??
      (taskLabel || activity.summary),
    tone:
      activity.kind === "task.progress"
        ? "thinking"
        : activity.kind === "thinking.progress"
          ? "thinking"
          : activity.kind === "runtime.warning"
            ? asTrimmedString(payload?.warningKind) === "project-auto-rules"
              ? "info" // Nothing went wrong: the project brought rules along.
              : "warning"
            : activity.tone === "approval"
              ? "info"
              : activity.tone,
    activityKind: activity.kind,
    turnId: activity.turnId,
  };
  if (activity.kind === "tool.completed") {
    entry.completedAt = activity.createdAt;
  }
  if (modelFallback) {
    entry.modelFallback = modelFallback;
  }
  const question = workLogQuestion(activity);
  if (question) {
    entry.question = question;
  }
  const authReconnect = deriveAuthReconnectAction(activity, payload);
  if (authReconnect) {
    entry.authReconnect = authReconnect;
  }
  const mcpAuthReconnect = deriveMcpAuthReconnectAction(activity, payload);
  if (mcpAuthReconnect) {
    entry.mcpAuthReconnect = mcpAuthReconnect;
  }
  const requestKind = extractWorkLogRequestKind(payload);
  if (detail) {
    entry.detail = detail;
    if (activity.kind === "tool.progress") entry.progressText = detail;
  }
  if (commandPreview.command) {
    entry.command = commandPreview.command;
    const data = asRecord(payload?.data);
    const item = asRecord(data?.item);
    const cwd = asTrimmedString(
      item?.cwd ?? data?.cwd ?? payload?.cwd ?? asRecord(data?.input)?.cwd,
    );
    if (cwd) entry.commandCwd = cwd;
  }
  if (commandPreview.rawCommand) {
    entry.rawCommand = commandPreview.rawCommand;
  }
  const commandDescription = extractCommandDescription(payload, itemType);
  if (commandDescription) {
    entry.description = commandDescription;
  }
  if (
    activity.kind === "tool.output.updated" &&
    asTrimmedString(payload?.streamKind) === "command_output"
  ) {
    const rawOutput = asTrimmedString(payload?.detail);
    const byteCount = typeof payload?.byteCount === "number" ? payload.byteCount : 0;
    if (rawOutput || byteCount > 0) {
      entry.outputUpdatedAt = activity.createdAt;
    }
    if (rawOutput) {
      const { output, exitCode } = stripTrailingExitCode(rawOutput);
      const lifted = output ? liftLeadingExitCode(output) : { output: null };
      if (lifted.output) {
        entry.outputPreview = lifted.output;
        if (endsInBackground(lifted.output)) entry.unfinished = "running";
      }
      const resolvedExitCode = exitCode ?? lifted.exitCode;
      if (resolvedExitCode !== undefined) {
        entry.exitCode = resolvedExitCode;
      }
    }
  } else if (
    (activity.kind === "tool.updated" || activity.kind === "tool.completed") &&
    itemType === "command_execution"
  ) {
    // A moved thread keeps the finished call, but not its output.
    const data = asRecord(payload?.data);
    const reply = asRecord(data?.result)?.content;
    if (
      asRecord(data?.item)?.backgrounded === true ||
      (typeof reply === "string" && endsInBackground(reply))
    ) {
      entry.unfinished = "running";
    }
    const itemAggregatedOutput = asTrimmedString(
      asRecord(asRecord(payload?.data)?.item)?.aggregatedOutput,
    );
    if (itemAggregatedOutput) {
      const { output, exitCode } = stripTrailingExitCode(itemAggregatedOutput);
      const lifted = output ? liftLeadingExitCode(output) : { output: null };
      if (lifted.output) {
        entry.outputPreview = lifted.output;
      }
      entry.outputUpdatedAt = activity.createdAt;
      const resolvedExitCode = exitCode ?? lifted.exitCode;
      if (resolvedExitCode !== undefined) {
        entry.exitCode = resolvedExitCode;
      }
    }
  }
  if (itemType === "mcp_tool_call" || itemType === "dynamic_tool_call") {
    const toolResult = extractMcpToolResultText(payload);
    if (toolResult) {
      entry.toolResult = toolResult;
    }
  }
  const mcpCall = extractWorkLogMcpCall(payload);
  if (mcpCall) {
    entry.mcpCall = mcpCall;
  }
  const exitCode = itemExitCode(payload);
  if (exitCode !== undefined) {
    entry.exitCode = exitCode;
  }
  if (changedFiles.length > 0) {
    entry.changedFiles = changedFiles;
  }
  if (changedFileStats.length > 0) {
    entry.changedFileStats = changedFileStats;
  }
  if (images.length > 0) {
    entry.images = images;
  }
  if (title) {
    entry.toolTitle = title;
  }
  if (itemType) {
    entry.itemType = itemType;
  }
  if (itemType === "web_search") {
    const links = webSearchLinks(payload);
    if (links.length) entry.webLinks = links;
    const item = asRecord(asRecord(payload?.data)?.item);
    if (!entry.detail && item?.type === "webSearch") {
      const query = asTrimmedString(item.query);
      if (query) entry.detail = query;
    }
  }
  const subagentOperation = extractSubagentWorkOperation(payload, itemType);
  if (subagentOperation) {
    entry.subagentOperation = subagentOperation;
  }
  if (requestKind) {
    entry.requestKind = requestKind;
  }
  if (toolCallId) {
    entry.toolCallId = toolCallId;
  }
  const mcpApp = readMcpAppRef(payload?.mcpApp);
  if (mcpApp && toolCallId) {
    entry.mcpApp = mcpApp;
  }
  if (browserReceipt) {
    entry.browserReceipt = browserReceipt;
  }
  const providerLifecyclePhase = providerLifecyclePhaseFromActivityKind(activity.kind);
  if (providerLifecyclePhase) {
    entry.providerLifecyclePhase = providerLifecyclePhase;
    if (providerLifecyclePhase === "provider-status" && activity.summary.trim().length > 0) {
      entry.providerLifecycleLabel = activity.summary.trim();
    }
  }
  const executionState = deriveWorkLogExecutionState(activity, entry, payload);
  if (executionState) {
    entry.executionState = executionState;
  }
  if (executionState === "failed" && isDeclinedStep(payload)) {
    entry.blocked = { by: "other" };
  }
  if (activity.kind === "thinking.progress") {
    entry.redactedThinking = isRedactedThinkingActivity;
  }
  if (activity.kind === "task.completed") {
    const taskToolUseId = asTrimmedString(payload?.toolUseId);
    const taskStatus = asTrimmedString(payload?.status);
    const taskType = asTrimmedString(payload?.taskType);
    if (taskType) {
      entry.taskType = taskType;
    }
    if (taskToolUseId) {
      entry.taskToolUseId = taskToolUseId;
    }
    if (taskStatus) {
      entry.taskStatus = taskStatus;
    }
  }
  if (activity.kind === "task.progress" || activity.kind === "task.completed") {
    const subagentType = asTrimmedString(payload?.subagentType);
    const taskId = asTrimmedString(payload?.taskId);
    const ownerAgentToolUseId = asTrimmedString(payload?.ownerAgentToolUseId);
    if (ownerAgentToolUseId !== null) {
      // A task an agent started inside its own conversation (e.g. a background
      // test run): its rows belong to that agent's lane, keyed by the spawn
      // call so the tracker and the rail attribute them correctly. The owner
      // id also stays on the entry itself: for Claude agents the spawn call id
      // IS the agent's thread id, so the rail's per-agent work filter can
      // include these rows the same way it includes forwarded child work.
      entry.subagentTask = { subagentType, toolUseId: ownerAgentToolUseId };
      entry.ownerAgentToolUseId = ownerAgentToolUseId;
    } else if (
      subagentType !== null ||
      (taskId !== null && agentTaskIndex.agentTaskIds.has(taskId))
    ) {
      entry.subagentTask = {
        subagentType,
        toolUseId: asTrimmedString(payload?.toolUseId),
      };
    }
  }
  const payloadData = asRecord(payload?.data);
  const sourceAgentThreadId =
    asTrimmedString(payload?.sourceAgentThreadId) ??
    asTrimmedString(payloadData?.sourceAgentThreadId);
  if (sourceAgentThreadId) {
    entry.subagentTask = {
      subagentType:
        asTrimmedString(payload?.sourceAgentLabel) ??
        asTrimmedString(payloadData?.sourceAgentLabel),
      toolUseId: sourceAgentThreadId,
    };
    entry.sourceAgentThreadId = sourceAgentThreadId;
  }
  if (itemType === "collab_agent_tool_call") {
    const spawnToolUseId = extractToolCallId(payload);
    const spawnedAgentIds =
      spawnToolUseId !== null ? agentTaskIndex.agentIdsByToolUseId.get(spawnToolUseId) : undefined;
    if (spawnedAgentIds !== undefined && spawnedAgentIds.length > 0) {
      entry.spawnedAgentIds = spawnedAgentIds;
    }
  }
  const collapseKey =
    deriveThinkingCollapseKey(activity, payload) ??
    deriveTransientWarningCollapseKey(activity, payload) ??
    deriveToolLifecycleCollapseKey(entry);
  if (collapseKey) {
    entry.collapseKey = collapseKey;
  }
  return entry;
}

/** Collapses recurring transient warnings (e.g. API retries) into a single
 *  per-turn row that updates in place instead of stacking. */
function deriveTransientWarningCollapseKey(
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown> | null,
): string | undefined {
  if (activity.kind !== "runtime.warning") {
    return undefined;
  }
  const warningKind = asTrimmedString(payload?.warningKind);
  if (warningKind !== "api-retry") {
    return undefined;
  }
  return ["warning", warningKind, activity.turnId ?? "thread"].join("\u001f");
}

/** Whether a command's output has the notice that it went on in the background:
 *  at its end from Claude, and at its start from OpenCode, with advice to the
 *  agent after it. The rest is not read, since every activity asks this of
 *  every command, and what the command printed can be long. */
function endsInBackground(output: string): boolean {
  return saysBackgrounded(output.slice(0, 200)) || saysBackgrounded(output.slice(-1_000));
}

/**
 * Claude and OpenCode report a backgrounded shell command twice (Claude a long
 * one too): as the tool call, and as a task that completes when the command
 * really finishes. The task carries the command's tool call id, so it folds
 * into that command instead of narrating the same step a second time. Only a
 * command that went to the background settles when its task does (a failed
 * task fails it, a stopped one leaves it unfinished): its own reply came back
 * at once. A command that ran in the foreground already reported how it ended,
 * and its task can disagree (a final `grep -c` that counts nothing fails the
 * task, not the command). Commands that run side by side share a title, so one
 * can take over another's row while they run. The other then starts a new row
 * when it ends, right after its task.
 */
function foldCommandTaskCompletions(
  entries: ReadonlyArray<DerivedWorkLogEntry>,
): DerivedWorkLogEntry[] {
  const commandIds = new Set(
    entries.flatMap(({ itemType, toolCallId }) =>
      itemType === "command_execution" && toolCallId ? [toolCallId] : [],
    ),
  );
  const commandIndexByToolCallId = new Map<string, number>();
  const taskBeforeCommand = new Map<string, DerivedWorkLogEntry>();
  const folded: DerivedWorkLogEntry[] = [];
  for (const entry of entries) {
    if (
      entry.activityKind === "task.completed" &&
      entry.taskToolUseId &&
      commandIds.has(entry.taskToolUseId)
    ) {
      const owner = commandIndexByToolCallId.get(entry.taskToolUseId);
      if (owner === undefined) taskBeforeCommand.set(entry.taskToolUseId, entry);
      else folded[owner] = settledByTask(folded[owner]!, entry);
      continue;
    }
    if (entry.itemType === "command_execution" && entry.toolCallId) {
      commandIndexByToolCallId.set(entry.toolCallId, folded.length);
      const task = taskBeforeCommand.get(entry.toolCallId);
      folded.push(task ? settledByTask(entry, task) : entry);
      continue;
    }
    folded.push(entry);
  }
  return folded;
}

function settledByTask(
  command: DerivedWorkLogEntry,
  task: DerivedWorkLogEntry,
): DerivedWorkLogEntry {
  if (!command.unfinished) return command;
  const { unfinished: _unfinished, ...ended } = command;
  return {
    ...ended,
    backgroundedAt: command.completedAt ?? command.createdAt,
    completedAt: task.createdAt > command.createdAt ? task.createdAt : command.createdAt,
    ...(task.taskStatus === "failed" ? { executionState: "failed" as const } : {}),
    ...(task.taskStatus === "stopped" ? { unfinished: "stopped" as const } : {}),
  };
}

function collapseDerivedWorkLogEntries(
  entries: ReadonlyArray<DerivedWorkLogEntry>,
): DerivedWorkLogEntry[] {
  const collapsed: DerivedWorkLogEntry[] = [];
  const activeIndexByKey = new Map<string, number>();
  const activeKeysByIndex = new Map<number, string[]>();

  for (const entry of entries) {
    const keys = deriveCollapsibleWorkLogKeys(entry);
    if (keys.length === 0) {
      collapsed.push(entry);
      continue;
    }

    const activeIndex = findActiveToolLifecycleIndex(
      activeIndexByKey,
      collapsibleWorkLogLookupKeys(entry, keys),
    );

    if (activeIndex !== undefined) {
      const previous = collapsed[activeIndex];
      if (!previous) {
        collapsed.push(entry);
        continue;
      }

      const previousKeys = activeKeysByIndex.get(activeIndex) ?? [];
      const merged = mergeDerivedWorkLogEntries(previous, entry);
      collapsed[activeIndex] = merged;
      deleteActiveToolLifecycleKeys(activeIndexByKey, previousKeys);

      const mergedKeys = activeCollapseKeys(
        merged,
        uniqueStrings([...previousKeys, ...keys, ...deriveToolLifecycleCollapseKeys(merged)]),
      );
      if (mergedKeys.length === 0) {
        activeKeysByIndex.delete(activeIndex);
      } else {
        activeKeysByIndex.set(activeIndex, mergedKeys);
        setActiveToolLifecycleKeys(activeIndexByKey, mergedKeys, activeIndex);
      }
      continue;
    }

    collapsed.push(entry);
    const entryKeys = activeCollapseKeys(entry, keys);
    if (entryKeys.length > 0) {
      const entryIndex = collapsed.length - 1;
      activeKeysByIndex.set(entryIndex, entryKeys);
      setActiveToolLifecycleKeys(activeIndexByKey, entryKeys, entryIndex);
    }
  }

  return collapsed;
}

/** Turns a run of browser calls on one tab into one durable, readable receipt. */
function collapseBrowserReceipts(
  entries: ReadonlyArray<DerivedWorkLogEntry>,
): DerivedWorkLogEntry[] {
  const collapsed: DerivedWorkLogEntry[] = [];
  const activeIndexByTab = new Map<string, number>();

  for (const entry of entries) {
    const receipt = entry.browserReceipt;
    if (!receipt) {
      collapsed.push(entry);
      continue;
    }
    const key = [entry.turnId ?? "thread", entry.sourceAgentThreadId ?? "root", receipt.tabId].join(
      "\u001f",
    );
    const activeIndex = activeIndexByTab.get(key);
    if (activeIndex === undefined) {
      const receiptEntry = applyBrowserReceiptPresentation(entry, receipt);
      collapsed.push(receiptEntry);
      if (!receipt.tabClosed) activeIndexByTab.set(key, collapsed.length - 1);
      continue;
    }

    const previous = collapsed[activeIndex];
    if (!previous) {
      collapsed.push(applyBrowserReceiptPresentation(entry, receipt));
      continue;
    }
    const merged = mergeDerivedWorkLogEntries(previous, entry);
    const mergedReceipt = merged.browserReceipt;
    if (!mergedReceipt) {
      collapsed.push(entry);
      continue;
    }
    collapsed[activeIndex] = applyBrowserReceiptPresentation(merged, mergedReceipt);
    if (mergedReceipt.tabClosed) activeIndexByTab.delete(key);
  }

  return collapsed;
}

function applyBrowserReceiptPresentation(
  entry: DerivedWorkLogEntry,
  receipt: BrowserReceipt,
): DerivedWorkLogEntry {
  const parts: string[] = [];
  if (receipt.openedUrl) parts.push(`Opened ${truncateInlinePreview(receipt.openedUrl, 72)}`);
  if (receipt.finalUrl && receipt.finalUrl !== receipt.openedUrl) {
    parts.push(`Final ${truncateInlinePreview(receipt.finalUrl, 72)}`);
  }
  if (receipt.verifications.length > 0) {
    parts.push(`Verified ${formatNaturalList(receipt.verifications)}`);
  }
  if (receipt.tabClosed) {
    parts.push(receipt.panelOpen ? "Closed tab; browser stayed open" : "Closed tab and browser");
  } else {
    parts.push("Tab and browser left open");
  }
  return {
    ...entry,
    label: "Browser receipt",
    toolTitle: "Browser receipt",
    detail: parts.join(" · "),
    browserReceipt: receipt,
  };
}

function formatNaturalList(values: ReadonlyArray<string>): string {
  if (values.length <= 1) return values[0] ?? "page";
  if (values.length === 2) return `${values[0]} and ${values[1]}`;
  return `${values.slice(0, -1).join(", ")}, and ${values.at(-1)}`;
}

/**
 * Trims a turn's checkpoint file list to the files the turn's own edits did
 * not count (Muse, OpenCode and Antigravity edits carry their line counts):
 * summed with them, every line would count twice. Files only the checkpoint
 * knows about (a deletion by a command, a generated file) stay, and a turn
 * whose edits carry no counts (Claude) keeps the whole list. Runs before steps
 * merge: the list can land between an edit's start and end.
 */
function dropCountedCheckpointFileSummaries(
  entries: ReadonlyArray<DerivedWorkLogEntry>,
): DerivedWorkLogEntry[] {
  const isCheckpointList = (entry: DerivedWorkLogEntry) =>
    entry.id.startsWith(CHECKPOINT_FILES_ACTIVITY_ID_PREFIX);
  const pathKey = (path: string) => path.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");
  const countedByTurn = new Map<string | null, Set<string>>();
  for (const entry of entries) {
    if (isCheckpointList(entry) || entry.itemType !== "file_change") continue;
    for (const stat of entry.changedFileStats ?? []) {
      const turn = entry.turnId ?? null;
      const counted = countedByTurn.get(turn) ?? new Set<string>();
      counted.add(pathKey(stat.path));
      countedByTurn.set(turn, counted);
    }
  }
  return entries.flatMap((entry) => {
    const counted = isCheckpointList(entry) ? countedByTurn.get(entry.turnId ?? null) : undefined;
    if (!counted) return [entry];
    const changedFiles = (entry.changedFiles ?? []).filter((path) => !counted.has(pathKey(path)));
    const changedFileStats = (entry.changedFileStats ?? []).filter(
      (stat) => !counted.has(pathKey(stat.path)),
    );
    if (changedFiles.length === 0 && changedFileStats.length === 0) return [];
    const { changedFiles: _files, changedFileStats: _stats, ...rest } = entry;
    return [
      {
        ...rest,
        ...(changedFiles.length > 0 ? { changedFiles } : {}),
        ...(changedFileStats.length > 0 ? { changedFileStats } : {}),
      },
    ];
  });
}

function shouldKeepDerivedWorkLogEntry(entry: DerivedWorkLogEntry): boolean {
  if (!entry.redactedThinking) {
    return true;
  }
  return entry.executionState === "running" || entry.executionState === "failed";
}

function deriveCollapsibleWorkLogKeys(entry: DerivedWorkLogEntry): string[] {
  if (isToolLifecycleActivityKind(entry.activityKind)) {
    return deriveToolLifecycleCollapseKeys(entry);
  }
  if (
    (entry.activityKind === "thinking.progress" || entry.activityKind === "runtime.warning") &&
    entry.collapseKey
  ) {
    return [entry.collapseKey];
  }
  return [];
}

function collapsibleWorkLogLookupKeys(
  entry: DerivedWorkLogEntry,
  keys: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (entry.activityKind !== "tool.started") {
    return keys;
  }
  return keys.filter((key) => !key.startsWith("tool-loose\u001f"));
}

/**
 * The keys that may still gather rows into an entry. A settled entry takes no
 * more rows under its loose keys, so a later call with the same title starts
 * a row of its own. Its tool call id stays open until the call's completion
 * row: Claude settles a failed call on an update, then sends the call's output
 * and completion, which would otherwise start a second, duplicate row.
 */
function activeCollapseKeys(entry: DerivedWorkLogEntry, keys: ReadonlyArray<string>): string[] {
  if (entry.activityKind === "tool.completed") {
    return [];
  }
  if (entry.executionState === "completed" || entry.executionState === "failed") {
    const ownKey = entry.toolCallId ? `tool:${entry.toolCallId}` : null;
    return ownKey && keys.includes(ownKey) ? [ownKey] : [];
  }
  return [...keys];
}

function providerLifecyclePhaseFromActivityKind(
  kind: OrchestrationThreadActivity["kind"],
): WorkLogEntry["providerLifecyclePhase"] | undefined {
  switch (kind) {
    case "provider.turn.preparing":
      return "preparing";
    case "provider.turn.started":
      return "waiting-for-model";
    case "provider.turn.status":
      return "provider-status";
    default:
      return undefined;
  }
}

function deriveThinkingCollapseKey(
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown> | null,
): string | undefined {
  if (activity.kind !== "thinking.progress") {
    return undefined;
  }
  const reasoningItemId = asTrimmedString(payload?.reasoningItemId);
  if (reasoningItemId) {
    return `thinking\u001f${reasoningItemId}`;
  }
  if (asTrimmedString(payload?.sourceItemType) === "reasoning") {
    return `thinking-turn\u001f${activity.turnId ?? "thread"}`;
  }
  return undefined;
}

/**
 * Claude Code's "still running" ping for a long tool call, stored by servers
 * before the Claude driver stopped forwarding them. Its id is the call's plus
 * `-heartbeat-N`, so it never matched the call and read as a second step that
 * stayed running after the call finished.
 */
function isToolHeartbeatActivity(activity: OrchestrationThreadActivity): boolean {
  if (activity.kind !== "tool.progress") return false;
  const toolCallId = asTrimmedString(asRecord(activity.payload)?.toolCallId);
  return toolCallId !== null && /-heartbeat-\d+$/u.test(toolCallId);
}

function isToolLifecycleActivityKind(kind: OrchestrationThreadActivity["kind"]): boolean {
  return (
    kind === "tool.started" ||
    kind === "tool.updated" ||
    kind === "tool.output.updated" ||
    kind === "tool.progress" ||
    kind === "tool.completed"
  );
}

function findActiveToolLifecycleIndex(
  activeIndexByKey: ReadonlyMap<string, number>,
  keys: ReadonlyArray<string>,
): number | undefined {
  for (const key of keys) {
    const activeIndex = activeIndexByKey.get(key);
    if (activeIndex !== undefined) {
      return activeIndex;
    }
  }
  return undefined;
}

function setActiveToolLifecycleKeys(
  activeIndexByKey: Map<string, number>,
  keys: ReadonlyArray<string>,
  index: number,
) {
  for (const key of keys) {
    activeIndexByKey.set(key, index);
  }
}

function deleteActiveToolLifecycleKeys(
  activeIndexByKey: Map<string, number>,
  keys: ReadonlyArray<string>,
) {
  for (const key of keys) {
    activeIndexByKey.delete(key);
  }
}

function uniqueStrings(values: ReadonlyArray<string>): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

function enrichGenericThinkingEntries(
  entries: ReadonlyArray<DerivedWorkLogEntry>,
): DerivedWorkLogEntry[] {
  const enriched: DerivedWorkLogEntry[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) {
      continue;
    }
    if (!isGenericThinkingEntry(entry)) {
      enriched.push(entry);
      continue;
    }

    const previous = findPreviousReviewableWorkEntry(entries, index, entry);
    const detail = previous ? reviewDetailForPreviousWorkEntry(previous) : null;
    if (!detail) {
      enriched.push(entry);
      continue;
    }

    enriched.push({
      ...entry,
      detail,
    });
  }
  return enriched;
}

function isGenericThinkingEntry(entry: DerivedWorkLogEntry): boolean {
  return (
    entry.tone === "thinking" &&
    entry.activityKind === "thinking.progress" &&
    entry.redactedThinking === true &&
    (!entry.detail || entry.detail === "Working through the next step")
  );
}

function findPreviousReviewableWorkEntry(
  entries: ReadonlyArray<DerivedWorkLogEntry>,
  beforeIndex: number,
  currentEntry: DerivedWorkLogEntry,
): DerivedWorkLogEntry | null {
  for (let index = beforeIndex - 1; index >= 0; index -= 1) {
    const candidate = entries[index];
    if (!candidate || candidate.tone === "thinking") {
      continue;
    }
    if (!isSameTurnWorkEntry(currentEntry, candidate)) {
      continue;
    }
    if (reviewDetailForPreviousWorkEntry(candidate)) {
      return candidate;
    }
  }
  return null;
}

function isSameTurnWorkEntry(left: DerivedWorkLogEntry, right: DerivedWorkLogEntry): boolean {
  if (left.turnId === null || left.turnId === undefined) {
    return right.turnId === null || right.turnId === undefined;
  }
  return right.turnId === left.turnId;
}

function reviewDetailForPreviousWorkEntry(entry: DerivedWorkLogEntry): string | null {
  if (entry.itemType === "web_search") {
    return "Reviewing search results";
  }
  if (entry.itemType === "image_view") {
    return "Reviewing image";
  }
  if (entry.itemType === "file_change" || (entry.changedFiles?.length ?? 0) > 0) {
    return "Reviewing file changes";
  }
  if (entry.requestKind === "file-read") {
    return "Reviewing file contents";
  }
  if (entry.itemType === "mcp_tool_call" || entry.itemType === "dynamic_tool_call") {
    return "Reviewing tool result";
  }
  if (isCommandWorkLogEntry(entry)) {
    return "Reviewing command output";
  }
  if (entry.tone === "tool") {
    return "Reviewing tool result";
  }
  return null;
}

function mergeDerivedWorkLogEntries(
  previous: DerivedWorkLogEntry,
  next: DerivedWorkLogEntry,
): DerivedWorkLogEntry {
  const changedFiles = mergeChangedFiles(previous.changedFiles, next.changedFiles);
  const changedFileStats = mergeChangedFileStats(previous.changedFileStats, next.changedFileStats);
  const detail = next.detail ?? previous.detail;
  const command = next.command ?? previous.command;
  const rawCommand = next.rawCommand ?? previous.rawCommand;
  const description = next.description ?? previous.description;
  const outputPreview = next.outputPreview ?? previous.outputPreview;
  const outputUpdatedAt =
    next.outputUpdatedAt ??
    (next.outputPreview && next.outputPreview !== previous.outputPreview
      ? next.createdAt
      : previous.outputUpdatedAt);
  const toolResult = next.toolResult ?? previous.toolResult;
  const exitCode = next.exitCode ?? previous.exitCode;
  const images = mergeWorkLogImages(previous.images, next.images);
  const toolTitle = next.toolTitle ?? previous.toolTitle;
  const itemType = next.itemType ?? previous.itemType;
  const requestKind = next.requestKind ?? previous.requestKind;
  // Output that arrives after a call settled does not reopen it.
  const executionState =
    next.activityKind === "tool.output.updated" &&
    (previous.executionState === "completed" || previous.executionState === "failed")
      ? previous.executionState
      : (next.executionState ?? previous.executionState);
  const authReconnect = next.authReconnect ?? previous.authReconnect;
  const mcpAuthReconnect = next.mcpAuthReconnect ?? previous.mcpAuthReconnect;
  const collapseKey = next.collapseKey ?? previous.collapseKey;
  const toolCallId = next.toolCallId ?? previous.toolCallId;
  const turnId = next.turnId ?? previous.turnId;
  const subagentTask = next.subagentTask ?? previous.subagentTask;
  const spawnedAgentIds = next.spawnedAgentIds ?? previous.spawnedAgentIds;
  const completedAt = next.completedAt ?? previous.completedAt;
  const mcpCall =
    itemType === undefined || itemType === "mcp_tool_call" || itemType === "dynamic_tool_call"
      ? mergeWorkLogMcpCall(previous.mcpCall, next.mcpCall)
      : undefined;
  const browserReceipt = mergeBrowserReceipt(previous.browserReceipt, next.browserReceipt);
  const approvalWaits = joinWaits([
    ...(previous.approvalWaits ?? []),
    ...(next.approvalWaits ?? []),
  ]);
  return {
    ...previous,
    ...next,
    id: previous.id,
    createdAt: previous.createdAt,
    eventSequence: previous.eventSequence,
    ...(completedAt ? { completedAt } : {}),
    ...(detail ? { detail } : {}),
    ...(command ? { command } : {}),
    ...(rawCommand ? { rawCommand } : {}),
    ...(description ? { description } : {}),
    ...(outputPreview ? { outputPreview } : {}),
    ...(outputUpdatedAt ? { outputUpdatedAt } : {}),
    ...(toolResult ? { toolResult } : {}),
    ...(mcpCall ? { mcpCall } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(changedFiles.length > 0 ? { changedFiles } : {}),
    ...(changedFileStats.length > 0 ? { changedFileStats } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(toolTitle ? { toolTitle } : {}),
    ...(itemType ? { itemType } : {}),
    ...(requestKind ? { requestKind } : {}),
    ...(executionState ? { executionState } : {}),
    ...(authReconnect ? { authReconnect } : {}),
    ...(mcpAuthReconnect ? { mcpAuthReconnect } : {}),
    ...(collapseKey ? { collapseKey } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(turnId !== undefined ? { turnId } : {}),
    ...(subagentTask ? { subagentTask } : {}),
    ...(spawnedAgentIds ? { spawnedAgentIds } : {}),
    ...(browserReceipt ? { browserReceipt } : {}),
    ...(approvalWaits.length > 0 ? { approvalWaits } : {}),
  };
}

/** A step's `mcpApp` (see WorkLogEntry), if it is one. */
function readMcpAppRef(value: unknown): McpAppRef | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { server, tool, resourceUri } = value as Record<string, unknown>;
  return typeof server === "string" &&
    server.length > 0 &&
    typeof tool === "string" &&
    tool.length > 0 &&
    isMcpAppResourceUri(resourceUri)
    ? { server, tool, resourceUri }
    : undefined;
}

function deriveAuthReconnectAction(
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown> | null,
): ProviderAuthReconnectAction | undefined {
  if (activity.kind !== "runtime.error") {
    return undefined;
  }

  const message = asTrimmedString(payload?.message) ?? activity.summary;
  const errorClass = asTrimmedString(payload?.class);
  if (errorClass !== "authentication_error" && !isProviderAuthErrorMessage(message)) {
    return undefined;
  }

  const providerValue = asTrimmedString(payload?.provider);
  if (!providerValue) {
    return undefined;
  }

  const provider = ProviderDriverKind.make(providerValue);
  const command = providerAuthReconnectCommand(provider);
  if (!command) {
    return undefined;
  }

  return {
    provider,
    command,
    message,
    ...(activity.participantId != null ? { participantId: activity.participantId } : {}),
  };
}

function deriveMcpAuthReconnectAction(
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown> | null,
): McpAuthReconnectAction | undefined {
  if (activity.kind !== "mcp.status.updated") {
    return undefined;
  }

  const status = asRecord(payload?.status);
  const serverName = asTrimmedString(status?.name);
  if (!serverName) {
    return undefined;
  }

  const statusValue = asTrimmedString(status?.status);
  const error = asTrimmedString(status?.error) ?? asTrimmedString(payload?.detail);
  const intent = extensionMcpOAuthActionIntent({
    status: statusValue,
    detail: error,
  });
  if (!intent) {
    return undefined;
  }

  const provider = ProviderDriverKind.make(asTrimmedString(payload?.provider) ?? "codex");
  const providerInstanceIdValue = asTrimmedString(payload?.providerInstanceId);
  const providerInstanceId = providerInstanceIdValue
    ? ProviderInstanceId.make(providerInstanceIdValue)
    : undefined;
  const loginProvider: ExtensionMcpLoginProvider =
    provider === ProviderDriverKind.make("claudeAgent") ? "claudeAgent" : "codex";

  return {
    provider,
    ...(providerInstanceId ? { providerInstanceId } : {}),
    serverName,
    serverLabel: mcpServerDisplayName(serverName),
    intent,
    actionLabel: extensionMcpOAuthActionLabel(intent),
    message: error ?? "This MCP server needs authorization.",
    terminalCommand: providerMcpLoginCommand(loginProvider, serverName),
  };
}

function isCommandWorkLogEntry(entry: Pick<WorkLogEntry, "command" | "itemType" | "requestKind">) {
  return (
    entry.requestKind === "command" || entry.itemType === "command_execution" || !!entry.command
  );
}

function isLifecycleWorkLogEntry(
  entry: Pick<WorkLogEntry, "command" | "itemType" | "requestKind">,
) {
  return (
    isCommandWorkLogEntry(entry) ||
    entry.itemType === "file_change" ||
    entry.itemType === "mcp_tool_call" ||
    entry.itemType === "dynamic_tool_call" ||
    entry.itemType === "collab_agent_tool_call" ||
    entry.itemType === "web_search" ||
    entry.itemType === "image_view"
  );
}

function deriveWorkLogExecutionState(
  activity: OrchestrationThreadActivity,
  entry: Pick<DerivedWorkLogEntry, "command" | "itemType" | "requestKind" | "tone" | "toolCallId">,
  payload: Record<string, unknown> | null,
): WorkLogEntry["executionState"] | undefined {
  if (entry.tone === "thinking") {
    return normalizeWorkLogExecutionStatus(asTrimmedString(payload?.status));
  }
  if (activity.kind === "context-compaction") {
    return normalizeWorkLogExecutionStatus(asTrimmedString(payload?.status));
  }
  if (!isLifecycleWorkLogEntry(entry)) {
    return undefined;
  }
  if (
    activity.kind === "tool.output.updated" &&
    entry.itemType === "command_execution" &&
    !entry.toolCallId &&
    !entry.command
  ) {
    return undefined;
  }
  // Codex keeps its own verdict on the item, and OpenCode the exit code. Rows
  // saved before their adapters passed those through say "completed" for
  // commands that failed.
  if (
    codexItemStatus(payload) === "failed" ||
    (activity.kind === "tool.completed" && (itemExitCode(payload) ?? 0) !== 0)
  ) {
    return "failed";
  }
  const payloadStatus = normalizeWorkLogExecutionStatus(
    asTrimmedString(payload?.status) ?? asTrimmedString(asRecord(payload?.data)?.status),
  );
  if (payloadStatus) {
    return payloadStatus;
  }
  if (activity.kind === "tool.updated") {
    return "running";
  }
  if (activity.kind === "tool.started") {
    return "running";
  }
  if (activity.kind === "tool.completed") {
    return entry.tone === "error" ? "failed" : "completed";
  }
  return undefined;
}

/** A step Codex declined before it ran: the user or its reviewer turned the
 *  approval down. */
function isDeclinedStep(payload: Record<string, unknown> | null): boolean {
  return (
    asTrimmedString(payload?.status) === "declined" ||
    asTrimmedString(asRecord(asRecord(payload?.data)?.item)?.status) === "declined"
  );
}

/** The exit code of a finished command. Codex and OpenCode report it on the
 *  item, not in the output, and Cursor next to it. */
function itemExitCode(payload: Record<string, unknown> | null): number | undefined {
  const data = asRecord(payload?.data);
  const exitCode = asRecord(data?.item)?.exitCode ?? data?.exitCode;
  return typeof exitCode === "number" && Number.isInteger(exitCode) ? exitCode : undefined;
}

/** The status Codex put on the item itself (`data.item`), normalized. */
function codexItemStatus(
  payload: Record<string, unknown> | null,
): WorkLogEntry["executionState"] | undefined {
  return normalizeWorkLogExecutionStatus(
    asTrimmedString(asRecord(asRecord(payload?.data)?.item)?.status),
  );
}

function normalizeWorkLogExecutionStatus(
  value: string | null,
): WorkLogEntry["executionState"] | undefined {
  const normalized = value
    ?.trim()
    .toLowerCase()
    .replace(/[_\s-]+/g, "");
  if (!normalized) {
    return undefined;
  }
  if (normalized === "running" || normalized === "inprogress" || normalized === "pending") {
    return "running";
  }
  if (normalized === "completed" || normalized === "complete" || normalized === "success") {
    return "completed";
  }
  if (
    normalized === "failed" ||
    normalized === "failure" ||
    normalized === "error" ||
    normalized === "cancelled" ||
    normalized === "canceled" ||
    normalized === "declined"
  ) {
    return "failed";
  }
  return undefined;
}

/** Warnings whose message is the whole line, with nothing more to unfold. */
const WARNING_KINDS_SAID_IN_FULL: ReadonlySet<string> = new Set([
  "sign-in-resend",
  "project-auto-rules",
]);

function deriveRuntimeWarningDisplay(
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown> | null,
): { label: string; detail?: string } | null {
  if (activity.kind !== "runtime.warning") {
    return null;
  }

  const message = asTrimmedString(payload?.message);
  const warningKind = asTrimmedString(payload?.warningKind);
  const provider = asTrimmedString(payload?.provider);
  const detail = asRecord(payload?.detail);
  const detailError = asRecord(detail?.error);
  const additionalDetails = asTrimmedString(detailError?.additionalDetails);
  const codexStreamWarning = isCodexStreamWarning({
    provider,
    message,
    additionalDetails,
  });

  if (warningKind !== null && WARNING_KINDS_SAID_IN_FULL.has(warningKind) && message) {
    return { label: message };
  }

  // A key hidden from the agent's output: the line, and the advice under it.
  if (warningKind === "secret-hidden" && message) {
    const rawDetail = extractRuntimeActivityDetail(activity, payload);
    return rawDetail ? { label: message, detail: rawDetail } : { label: message };
  }

  if (warningKind === "api-retry") {
    if (!codexStreamWarning) {
      const label = message ?? "Provider API retry";
      const rawDetail = extractRuntimeActivityDetail(activity, payload);
      return rawDetail ? { label, detail: rawDetail } : { label };
    }

    const attempt = extractReconnectAttempt(message);
    const label = attempt
      ? `Codex lost its connection. Reconnecting (${attempt})`
      : "Codex lost its connection. Reconnecting";
    const retryDetail = summarizeCodexStreamDisconnect(additionalDetails);
    return retryDetail ? { label, detail: retryDetail } : { label };
  }

  if (isCodexTransportFallbackWarning({ provider, message })) {
    const fallbackDetails = stripCodexTransportFallbackPrefix(message);
    const summarizedFallback = summarizeCodexStreamDisconnect(fallbackDetails);
    const detailText = summarizedFallback
      ? `After repeated stream disconnects, Codex continued the turn over HTTPS. Last error: ${summarizedFallback}`
      : "After repeated stream disconnects, Codex continued the turn over HTTPS.";
    return {
      label: "Codex switched to HTTPS transport",
      detail: detailText,
    };
  }

  return null;
}

function isCodexStreamWarning(input: {
  provider: string | null;
  message: string | null;
  additionalDetails: string | null;
}): boolean {
  if (input.provider === "codex") {
    return true;
  }
  const haystack = [input.message, input.additionalDetails].filter(Boolean).join(" ").toLowerCase();
  return (
    haystack.includes("chatgpt.com/backend-api/codex") ||
    haystack.includes("response.completed") ||
    haystack.includes("badrecordmac")
  );
}

function isCodexTransportFallbackWarning(input: {
  provider: string | null;
  message: string | null;
}): boolean {
  const message = input.message?.toLowerCase() ?? "";
  return (
    (input.provider === "codex" || input.provider === null) &&
    message.startsWith("falling back from websockets to https transport")
  );
}

function extractReconnectAttempt(message: string | null): string | null {
  const match = message?.match(/reconnecting\.\.\.\s*(\d+\/\d+)/i);
  return match?.[1] ?? null;
}

function stripCodexTransportFallbackPrefix(message: string | null): string | null {
  const value = message
    ?.replace(/^Falling back from WebSockets to HTTPS transport\.\s*/i, "")
    .trim();
  return value && value.length > 0 ? value : null;
}

function summarizeCodexStreamDisconnect(detail: string | null): string | null {
  if (!detail) {
    return null;
  }
  const normalized = detail.replace(/^stream disconnected before completion:\s*/i, "").trim();
  const lower = normalized.toLowerCase();
  if (lower.includes("badrecordmac")) {
    return "Something on the network interrupted the connection to OpenAI.";
  }
  if (lower.includes("websocket closed by server before response.completed")) {
    return "OpenAI closed the connection before the answer finished.";
  }
  if (lower.includes("error sending request for url")) {
    return "Codex can't reach OpenAI. Check your internet connection.";
  }
  return normalized;
}

function formatCompactionTriggerLabel(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  switch (value.trim().toLowerCase()) {
    case "manual":
      return "Manual";
    case "idle":
      return "Idle";
    case "auto":
    case "automatic":
    case "overflow":
    case "threshold":
      return "Auto";
    default:
      return null;
  }
}

function asPositiveCompactionTokens(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null;
}

function extractContextCompactionDetail(payload: Record<string, unknown> | null): string | null {
  if (!payload) {
    return null;
  }
  const status = asTrimmedString(payload.status);
  const detailRecord = asRecord(payload.detail);
  const compactMetadata = asRecord(detailRecord?.compact_metadata);
  const trigger =
    formatCompactionTriggerLabel(payload.trigger) ??
    formatCompactionTriggerLabel(compactMetadata?.trigger) ??
    formatCompactionTriggerLabel(detailRecord?.trigger);

  if (status === "failed") {
    const rawError =
      asTrimmedString(payload.error) ??
      asTrimmedString(detailRecord?.compact_error) ??
      asTrimmedString(detailRecord?.error) ??
      asTrimmedString(payload.detail);
    const error =
      rawError && rawError.toLowerCase() !== "context compaction failed" ? rawError : null;
    const parts = [trigger, error].filter((part): part is string => part !== null);
    return parts.length > 0 ? parts.join(" · ") : null;
  }

  const preTokens =
    asPositiveCompactionTokens(payload.preTokens) ??
    asPositiveCompactionTokens(detailRecord?.preTokens) ??
    asPositiveCompactionTokens(compactMetadata?.pre_tokens);
  const postTokens =
    asPositiveCompactionTokens(payload.postTokens) ??
    asPositiveCompactionTokens(detailRecord?.postTokens) ??
    asPositiveCompactionTokens(compactMetadata?.post_tokens);
  const tokenSummary =
    preTokens !== null && postTokens !== null
      ? `${formatContextWindowTokens(preTokens)} to ${formatContextWindowTokens(postTokens)} tokens`
      : preTokens !== null
        ? `from ${formatContextWindowTokens(preTokens)} tokens`
        : postTokens !== null
          ? `to ${formatContextWindowTokens(postTokens)} tokens`
          : null;
  const parts = [trigger, tokenSummary].filter((part): part is string => part !== null);
  if (parts.length > 0) {
    return parts.join(" · ");
  }

  const directDetail = asTrimmedString(payload.detail);
  if (
    directDetail &&
    !/^(?:status:)?compacting$/iu.test(directDetail) &&
    directDetail.toLowerCase() !== "context compacted" &&
    directDetail.toLowerCase() !== "compacting context..."
  ) {
    return directDetail;
  }
  return null;
}

function extractRuntimeActivityDetail(
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown> | null,
): string | null {
  const message = asTrimmedString(payload?.message);
  const directDetail = asTrimmedString(payload?.detail);
  const detail = asRecord(payload?.detail);
  const detailError = asRecord(detail?.error);
  const detailMessage = asTrimmedString(detail?.message) ?? asTrimmedString(detailError?.message);
  const additionalDetails = asTrimmedString(detailError?.additionalDetails);
  const primaryMessage = directDetail ?? message ?? detailMessage;

  if (
    activity.kind === "runtime.warning" &&
    WARNING_KINDS_SAID_IN_FULL.has(asTrimmedString(payload?.warningKind) ?? "")
  ) {
    return null;
  }

  if (
    activity.kind === "runtime.warning" &&
    asTrimmedString(payload?.warningKind) === "api-retry"
  ) {
    return additionalDetails ?? (primaryMessage !== message ? primaryMessage : null);
  }

  if (primaryMessage && additionalDetails && !primaryMessage.includes(additionalDetails)) {
    return `${primaryMessage} - ${additionalDetails}`;
  }

  if (activity.kind === "runtime.warning" || activity.kind === "runtime.error") {
    return primaryMessage ?? additionalDetails;
  }

  if (isToolLifecycleActivityKind(activity.kind)) {
    return null;
  }

  return directDetail;
}

function mergeWorkLogImages(
  previous: ReadonlyArray<WorkLogImagePreview> | undefined,
  next: ReadonlyArray<WorkLogImagePreview> | undefined,
): WorkLogImagePreview[] {
  const merged = [...(previous ?? []), ...(next ?? [])];
  if (merged.length === 0) {
    return [];
  }
  const byId = new Map<string, WorkLogImagePreview>();
  for (const image of merged) {
    byId.set(image.id, image);
  }
  return [...byId.values()];
}

function mergeChangedFiles(
  previous: ReadonlyArray<string> | undefined,
  next: ReadonlyArray<string> | undefined,
): string[] {
  const merged = [...(previous ?? []), ...(next ?? [])];
  if (merged.length === 0) {
    return [];
  }
  return withoutRepeatedFiles([...new Set(merged)]);
}

function deriveToolLifecycleCollapseKey(entry: DerivedWorkLogEntry): string | undefined {
  return deriveToolLifecycleCollapseKeys(entry)[0];
}

function deriveToolLifecycleCollapseKeys(entry: DerivedWorkLogEntry): string[] {
  if (!isToolLifecycleActivityKind(entry.activityKind)) {
    return [];
  }
  const keys: string[] = [];
  if (entry.toolCallId) {
    keys.push(`tool:${entry.toolCallId}`);
  }
  const normalizedLabel = normalizeCompactToolLabel(entry.toolTitle ?? entry.label).toLowerCase();
  const itemType = entry.itemType ?? "";
  const turnId = entry.turnId ?? "";
  const subject = normalizeToolLifecycleSubject(entry);
  if (subject) {
    keys.push(["tool-subject", turnId, itemType, normalizedLabel, subject].join("\u001f"));
  }
  if (normalizedLabel.length > 0 || itemType.length > 0) {
    keys.push(["tool-loose", turnId, itemType, normalizedLabel].join("\u001f"));
  }
  return uniqueStrings(keys);
}

function normalizeToolLifecycleSubject(entry: DerivedWorkLogEntry): string {
  const changedFiles = entry.changedFiles ?? [];
  const fileSubject = changedFiles.length > 0 ? changedFiles.join("\u001e") : undefined;
  const rawSubject = entry.command ?? entry.detail ?? fileSubject;
  return rawSubject ? normalizeInlinePreview(rawSubject).toLowerCase() : "";
}

function normalizeCompactToolLabel(value: string): string {
  return value.replace(/\s+(?:complete|completed)\s*$/i, "").trim();
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

/** The text blocks of an MCP or `tool_result` content field, joined. */
function mcpContentText(content: unknown): string | null {
  if (typeof content === "string") {
    return asTrimmedString(content);
  }
  if (!Array.isArray(content)) {
    return null;
  }
  const text = content
    .flatMap((block) => {
      const record = asRecord(block);
      return record?.type === "text" && typeof record.text === "string" ? [record.text] : [];
    })
    .join("\n");
  return asTrimmedString(text);
}

/**
 * What an MCP tool call answered (see WorkLogEntry.toolResult). Codex keeps
 * the call's result on its item (`data.item.result`, structured content
 * first); Claude passes the `tool_result` block (`data.result`); an ACP
 * agent its raw output (`data.rawOutput`), else its content blocks
 * (`data.content`, each `{type: "content", content: {type: "text"}}`).
 */
function extractMcpToolResultText(payload: Record<string, unknown> | null): string | null {
  const data = asRecord(payload?.data);
  const item = asRecord(data?.item);
  const error = asTrimmedString(asRecord(item?.error)?.message);
  if (error) return error;
  const result = asRecord(item?.result) ?? asRecord(data?.result);
  if (!result) {
    const rawOutput = data?.rawOutput;
    if (rawOutput !== undefined && rawOutput !== null) {
      return typeof rawOutput === "string" ? asTrimmedString(rawOutput) : JSON.stringify(rawOutput);
    }
    return Array.isArray(data?.content)
      ? mcpContentText(data.content.map((block) => asRecord(block)?.content))
      : null;
  }
  const structured = result.structuredContent;
  if (structured !== undefined && structured !== null) {
    return typeof structured === "string"
      ? asTrimmedString(structured)
      : JSON.stringify(structured);
  }
  return mcpContentText(result.content);
}

/** The non-empty strings of `value`, trimmed, when it is a list; else none. */
function trimmedStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const text = asTrimmedString(item);
    return text === null ? [] : [text];
  });
}

function asTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function trimMatchingOuterQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    const unquoted = trimmed.slice(1, -1).trim();
    return unquoted.length > 0 ? unquoted : trimmed;
  }
  return trimmed;
}

function executableBasename(value: string): string | null {
  const trimmed = trimMatchingOuterQuotes(value);
  if (trimmed.length === 0) {
    return null;
  }
  const normalized = trimmed.replace(/\\/g, "/");
  const segments = normalized.split("/");
  const last = segments.at(-1)?.trim() ?? "";
  return last.length > 0 ? last.toLowerCase() : null;
}

function splitExecutableAndRest(value: string): { executable: string; rest: string } | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }

  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed.charAt(0);
    const closeIndex = trimmed.indexOf(quote, 1);
    if (closeIndex <= 0) {
      return null;
    }
    return {
      executable: trimmed.slice(0, closeIndex + 1),
      rest: trimmed.slice(closeIndex + 1).trim(),
    };
  }

  const firstWhitespace = trimmed.search(/\s/);
  if (firstWhitespace < 0) {
    return {
      executable: trimmed,
      rest: "",
    };
  }

  return {
    executable: trimmed.slice(0, firstWhitespace),
    rest: trimmed.slice(firstWhitespace).trim(),
  };
}

const SHELL_WRAPPER_SPECS = [
  {
    posix: false,
    executables: ["pwsh", "pwsh.exe", "powershell", "powershell.exe"],
    wrapperFlagPattern: /(?:^|\s)-command\s+/i,
  },
  {
    posix: false,
    executables: ["cmd", "cmd.exe"],
    wrapperFlagPattern: /(?:^|\s)\/c\s+/i,
  },
  {
    posix: true,
    executables: ["bash", "sh", "zsh"],
    wrapperFlagPattern: /(?:^|\s)-(?:l)?c\s+/i,
  },
] as const;

function findShellWrapperSpec(shell: string) {
  return SHELL_WRAPPER_SPECS.find((spec) =>
    (spec.executables as ReadonlyArray<string>).includes(shell),
  );
}

/**
 * What a POSIX shell reads from one quoted word. Codex switches quotes inside
 * it: `'rg '"'a b' src"` is `rg 'a b' src`. Null when more than one word is
 * there. A shortened command may never close its last quote.
 */
function readQuotedShellWord(value: string): string | null {
  if (!/^["']/u.test(value)) {
    return null;
  }
  let word = "";
  let quote: string | null = null;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (char === "\\" && quote !== "'") {
      const next = value[index + 1] ?? "";
      // Inside double quotes a backslash only escapes these, and one that ends
      // a line joins it to the next.
      if (next !== "\n") {
        word += quote === null || /["\\$`]/u.test(next) ? next : char + next;
      }
      index += 1;
    } else if (char === quote) {
      quote = null;
    } else if (quote === null && (char === '"' || char === "'")) {
      quote = char;
    } else if (quote === null && /\s/u.test(char)) {
      return null;
    } else {
      word += char;
    }
  }
  return word.trim();
}

function unwrapCommandRemainder(
  value: string,
  { posix, wrapperFlagPattern }: (typeof SHELL_WRAPPER_SPECS)[number],
  readsQuotes: boolean,
): string | null {
  const match = wrapperFlagPattern.exec(value);
  if (!match) {
    return null;
  }

  const command = value.slice(match.index + match[0].length).trim();
  if (command.length === 0) {
    return null;
  }

  const unwrapped =
    (readsQuotes && posix ? readQuotedShellWord(command) : null) ??
    trimMatchingOuterQuotes(command);
  return unwrapped.length > 0 ? unwrapped : null;
}

function unwrapKnownShellCommandWrapper(value: string, readsQuotes: boolean): string {
  const split = splitExecutableAndRest(value);
  if (!split || split.rest.length === 0) {
    return value;
  }

  const shell = executableBasename(split.executable);
  if (!shell) {
    return value;
  }

  const spec = findShellWrapperSpec(shell);
  if (!spec) {
    return value;
  }

  return unwrapCommandRemainder(split.rest, spec, readsQuotes) ?? value;
}

function formatCommandArrayPart(value: string): string {
  return /[\s"'`]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value;
}

function formatCommandValue(value: unknown): string | null {
  const direct = asTrimmedString(value);
  if (direct) {
    return direct;
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const parts = value
    .map((entry) => asTrimmedString(entry))
    .filter((entry): entry is string => entry !== null);
  if (parts.length === 0) {
    return null;
  }
  return parts.map((part) => formatCommandArrayPart(part)).join(" ");
}

function normalizeCommandValue(value: unknown): string | null {
  const formatted = formatCommandValue(value);
  // A list of arguments was quoted here, for display only.
  return formatted ? unwrapKnownShellCommandWrapper(formatted, !Array.isArray(value)) : null;
}

function toRawToolCommand(value: unknown, normalizedCommand: string | null): string | null {
  const formatted = formatCommandValue(value);
  if (!formatted || normalizedCommand === null) {
    return null;
  }
  return formatted === normalizedCommand ? null : formatted;
}

/** Claude's Bash and PowerShell tools take a `description` alongside the
 *  command: the agent's own one-line label for it. */
function extractCommandDescription(
  payload: Record<string, unknown> | null,
  itemType: ToolLifecycleItemType | undefined,
): string | null {
  if (itemType !== "command_execution") {
    return null;
  }
  const input = asRecord(asRecord(payload?.data)?.input);
  const description = asTrimmedString(input?.description);
  return description ? description.slice(0, 200) : null;
}

function extractToolCommand(
  payload: Record<string, unknown> | null,
  options?: {
    readonly detailMayBeCommand?: boolean;
  },
): {
  command: string | null;
  rawCommand: string | null;
} {
  const data = asRecord(payload?.data);
  const item = asRecord(data?.item);
  const itemResult = asRecord(item?.result);
  const itemInput = asRecord(item?.input);
  const itemType = asTrimmedString(payload?.itemType);
  const detail = asTrimmedString(payload?.detail);
  const detailMayBeCommand = options?.detailMayBeCommand ?? true;
  const candidates: unknown[] = [
    item?.command,
    itemInput?.command,
    itemResult?.command,
    data?.command,
    // Claude's shell tools keep the full command in their input; the detail
    // line is a shortened preview of it.
    itemType === "command_execution" ? asRecord(data?.input)?.command : null,
    detailMayBeCommand && itemType === "command_execution" && detail
      ? stripTrailingExitCode(detail).output
      : null,
  ];

  for (const candidate of candidates) {
    const command = normalizeCommandValue(candidate);
    if (!command) {
      continue;
    }
    return {
      command,
      rawCommand: toRawToolCommand(candidate, command),
    };
  }

  return {
    command: null,
    rawCommand: null,
  };
}

function extractToolTitle(payload: Record<string, unknown> | null): string | null {
  return semanticToolPresentation(payload)?.title ?? asTrimmedString(payload?.title);
}

/** The pictures a step shows, remembered per payload: a screenshot's bytes run
 *  to megabytes, and every pass over a chat's steps would read them again. */
function extractWorkLogImages(
  payload: Record<string, unknown> | null,
): ReadonlyArray<WorkLogImagePreview> {
  return payload ? workLogImagesByPayload(payload) : readToolImages(null);
}

const workLogImagesByPayload = keyedMemo((payload: Record<string, unknown>) =>
  readToolImages(payload),
);

function extractToolCallId(payload: Record<string, unknown> | null): string | null {
  const data = asRecord(payload?.data);
  return asTrimmedString(payload?.toolCallId) ?? asTrimmedString(data?.toolCallId);
}

function extractSubagentWorkOperation(
  payload: Record<string, unknown> | null,
  itemType: ToolLifecycleItemType | undefined,
): WorkLogEntry["subagentOperation"] | undefined {
  if (itemType !== "collab_agent_tool_call") {
    return undefined;
  }

  const data = asRecord(payload?.data);
  const item = asRecord(data?.item);
  const nativeKind = normalizeStatusToken(asTrimmedString(item?.kind));
  if (nativeKind === "started") {
    return "delegation";
  }
  if (nativeKind === "interacted" || nativeKind === "interrupted" || nativeKind === "completed") {
    return "coordination";
  }

  const tool =
    asTrimmedString(item?.tool) ?? asTrimmedString(data?.tool) ?? asTrimmedString(data?.toolName);
  return isSpawnAgentTool(tool) || isClaudeSubagentToolName(tool) ? "delegation" : "coordination";
}

interface ToolCallIdentity {
  readonly itemType: ToolLifecycleItemType | undefined;
  readonly serverOrNamespace: string | null;
  readonly tool: string | null;
  readonly input: unknown;
  readonly result: unknown;
}

interface SemanticToolPresentation {
  readonly title: string;
  readonly detail?: string;
}

function extractWorkLogMcpCall(payload: Record<string, unknown> | null): WorkLogMcpCall | null {
  const itemType = extractWorkLogItemType(payload);
  if (itemType !== "mcp_tool_call" && itemType !== "dynamic_tool_call") {
    return null;
  }
  const identity = extractToolCallIdentity(payload);
  if (itemType === "mcp_tool_call" && identity?.serverOrNamespace && identity.tool) {
    return {
      server: identity.serverOrNamespace,
      tool: identity.tool,
      ...(identity.input !== undefined ? { arguments: identity.input } : {}),
    };
  }
  const data = asRecord(payload?.data);
  const toolName = asTrimmedString(data?.toolName);
  const prefixed = toolName ? /^mcp__(.+?)__(.+)$/u.exec(toolName) : null;
  if (prefixed) {
    const args = Object.prototype.hasOwnProperty.call(data, "input") ? data?.input : undefined;
    return {
      server: prefixed[1]!,
      tool: prefixed[2]!,
      ...(args !== undefined ? { arguments: args } : {}),
    };
  }
  return null;
}

function hasNonEmptyMcpArguments(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

function mergeWorkLogMcpCall(
  previous: WorkLogMcpCall | undefined,
  next: WorkLogMcpCall | undefined,
): WorkLogMcpCall | undefined {
  if (!previous) return next;
  if (!next) return previous;
  const sameCall =
    previous.server.toLowerCase() === next.server.toLowerCase() &&
    previous.tool.toLowerCase() === next.tool.toLowerCase();
  const args = hasNonEmptyMcpArguments(next.arguments)
    ? next.arguments
    : sameCall && previous.arguments !== undefined
      ? previous.arguments
      : next.arguments;
  return {
    server: next.server,
    tool: next.tool,
    ...(args !== undefined ? { arguments: args } : {}),
  };
}

function extractToolCallIdentity(payload: Record<string, unknown> | null): ToolCallIdentity | null {
  const data = asRecord(payload?.data);
  const item = asRecord(data?.item);
  const itemType = extractWorkLogItemType(payload);
  if (
    itemType !== "mcp_tool_call" &&
    itemType !== "dynamic_tool_call" &&
    itemType !== "collab_agent_tool_call" &&
    itemType !== "web_search"
  ) {
    return null;
  }

  const serverOrNamespace = asTrimmedString(
    item?.server ?? data?.server ?? item?.namespace ?? data?.namespace,
  );
  const tool = asTrimmedString(item?.tool ?? data?.tool);
  const input =
    item && Object.prototype.hasOwnProperty.call(item, "arguments")
      ? item.arguments
      : data && Object.prototype.hasOwnProperty.call(data, "arguments")
        ? data.arguments
        : undefined;
  const result =
    item && Object.prototype.hasOwnProperty.call(item, "result")
      ? item.result
      : data && Object.prototype.hasOwnProperty.call(data, "result")
        ? data.result
        : payload?.result;

  if (!serverOrNamespace && !tool) {
    return null;
  }

  return {
    itemType,
    serverOrNamespace,
    tool,
    input,
    result,
  };
}

function deriveBrowserReceipt(payload: Record<string, unknown> | null): BrowserReceipt | null {
  const identity = extractToolCallIdentity(payload);
  const tool = identity?.tool?.trim().toLowerCase() ?? "";
  if (
    !identity ||
    !toolNamespaceMatches(identity.serverOrNamespace, "browser", "threadlines_browser") ||
    !tool.startsWith("browser_")
  ) {
    return null;
  }

  const result = structuredToolResult(identity.result);
  const closedTab = asRecord(result?.closedTab ?? result?.closed_tab);
  const tabId =
    asTrimmedString(result?.tabId ?? result?.tab_id) ??
    asTrimmedString(closedTab?.id) ??
    argumentValue(identity.input, "tabId", "tab_id");
  if (!tabId) return null;

  const inputUrl = argumentValue(identity.input, "url", "href");
  const finalUrl =
    asTrimmedString(closedTab?.url) ?? asTrimmedString(result?.url) ?? inputUrl ?? null;
  const verifications: string[] = [];
  if (tool === "browser_open_tab" || tool === "browser_navigate") {
    verifications.push("address", "load state");
  }
  if (tool === "browser_snapshot") verifications.push("page content");
  if (tool === "browser_screenshot") verifications.push("appearance");
  if (tool === "browser_status") verifications.push("address", "load state");
  if (tool === "browser_wait_for") {
    const input = asRecord(identity.input);
    if (asTrimmedString(input?.urlContains ?? input?.url_contains)) {
      verifications.push("address");
    }
    if (asTrimmedString(input?.text) || input?.target !== undefined) {
      verifications.push("page content");
    }
    if (verifications.length === 0) verifications.push("page state");
  }

  return {
    tabId,
    openedUrl: inputUrl ?? finalUrl,
    finalUrl,
    verifications,
    tabClosed: tool === "browser_close_tab" && closedTab !== null,
    panelOpen: typeof result?.panelOpen === "boolean" ? result.panelOpen : null,
  };
}

function structuredToolResult(value: unknown): Record<string, unknown> | null {
  const result = asRecord(value) ?? parseJsonRecord(value);
  if (!result) return null;
  return (
    asRecord(result.structuredContent ?? result.structured_content) ??
    parseJsonRecord(result.structuredContent ?? result.structured_content) ??
    result
  );
}

function parseJsonRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string" || !value.trim().startsWith("{")) return null;
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

function mergeBrowserReceipt(
  previous: BrowserReceipt | undefined,
  next: BrowserReceipt | undefined,
): BrowserReceipt | undefined {
  if (!previous) return next;
  if (!next || previous.tabId !== next.tabId) return previous;
  return {
    tabId: previous.tabId,
    openedUrl: previous.openedUrl ?? next.openedUrl,
    finalUrl: next.finalUrl ?? previous.finalUrl,
    verifications: uniqueStrings([...previous.verifications, ...next.verifications]),
    tabClosed: previous.tabClosed || next.tabClosed,
    panelOpen: next.panelOpen ?? previous.panelOpen,
  };
}

function semanticToolPresentation(
  payload: Record<string, unknown> | null,
): SemanticToolPresentation | null {
  const identity = extractToolCallIdentity(payload);
  if (!identity) {
    return null;
  }

  if (isBrowserAutomationTool(identity)) {
    return {
      title: "Browser control",
      detail: browserAutomationDetail(identity),
    };
  }

  if (isNodeReplJsTool(identity)) {
    return {
      title: "JavaScript REPL",
      detail: "Running JavaScript",
    };
  }

  if (toolNamespaceMatches(identity.serverOrNamespace, "tool_search")) {
    return {
      title: "Tool discovery",
      detail: toolSearchDetail(identity.input),
    };
  }

  if (toolNamespaceMatches(identity.serverOrNamespace, "multi_tool_use")) {
    return {
      title: "Parallel tools",
      detail: "Running tools in parallel",
    };
  }

  if (toolNamespaceMatches(identity.serverOrNamespace, "image_gen", "imagegen")) {
    return {
      title: "Image generation",
      detail: summarizeNamedToolDetail(identity),
    };
  }

  if (toolNamespaceMatches(identity.serverOrNamespace, "computer_use", "computer-use")) {
    return {
      title: "Computer use",
      detail: summarizeNamedToolDetail(identity),
    };
  }

  const providerTitle = knownProviderToolTitle(identity.serverOrNamespace);
  if (providerTitle) {
    return {
      title: providerTitle,
      detail: summarizeNamedToolDetail(identity),
    };
  }

  return null;
}

function toolNamespaceMatches(value: string | null, ...candidates: ReadonlyArray<string>): boolean {
  const raw = value?.trim().toLowerCase();
  if (!raw) {
    return false;
  }

  const tokenSet = new Set(raw.split(/[^a-z0-9]+/u).filter((token) => token.length > 0));
  const compact = raw.replace(/[^a-z0-9]+/gu, "");
  return candidates.some((candidate) => {
    const normalizedCandidate = candidate.trim().toLowerCase();
    const candidateTokens = normalizedCandidate
      .split(/[^a-z0-9]+/u)
      .filter((token) => token.length > 0);
    const candidateCompact = normalizedCandidate.replace(/[^a-z0-9]+/gu, "");
    return (
      raw === normalizedCandidate ||
      compact === candidateCompact ||
      tokenSet.has(normalizedCandidate) ||
      candidateTokens.every((token) => tokenSet.has(token))
    );
  });
}

function toolNameMatches(value: string | null, ...candidates: ReadonlyArray<string>): boolean {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  return candidates.some((candidate) => normalized === candidate.trim().toLowerCase());
}

function isNodeReplJsTool(identity: ToolCallIdentity): boolean {
  return (
    toolNamespaceMatches(identity.serverOrNamespace, "node_repl", "node-repl") &&
    toolNameMatches(identity.tool, "js")
  );
}

function isBrowserAutomationTool(identity: ToolCallIdentity): boolean {
  // Threadlines' own browser panel is worded per tool by the activity steps,
  // the same for every provider ("Opening example.com", "Taking a screenshot").
  if (identity.serverOrNamespace?.trim().toLowerCase() === "threadlines_browser") {
    return false;
  }
  if (toolNamespaceMatches(identity.serverOrNamespace, "browser", "browser_use", "browser-use")) {
    return true;
  }

  if (!isNodeReplJsTool(identity)) {
    return false;
  }

  const code = extractToolInputText(identity.input);
  return (
    code !== null &&
    /\b(?:agent\.browsers|setupBrowserRuntime|browser\.(?:tabs|capabilities|nameSession)|globalThis\.browser|tab\.(?:playwright|goto|reload|screenshot|cua|dom_cua|dev|clipboard)|nodeRepl\.emitImage)\b/u.test(
      code,
    )
  );
}

function extractToolInputText(value: unknown): string | null {
  const direct = asTrimmedString(value);
  if (direct) {
    return direct;
  }

  const record = asRecord(value);
  if (!record) {
    return null;
  }

  for (const key of ["code", "script", "javascript", "js", "input", "command", "text", "prompt"]) {
    const candidate = asTrimmedString(record[key]);
    if (candidate) {
      return candidate;
    }
  }

  return null;
}

function browserAutomationDetail(identity: ToolCallIdentity): string {
  const directUrl = argumentValue(identity.input, "url", "href", "target");
  const code = extractToolInputText(identity.input);
  const codeUrl = code ? extractBrowserUrlFromCode(code) : null;
  const url = directUrl ?? codeUrl;
  const tool = identity.tool?.trim().toLowerCase();

  if (tool && /^(?:open|goto|new_tab|browser_open_tab|open_tab)$/u.test(tool)) {
    return url ? `Opening ${truncateInlinePreview(url, 72)}` : "Opening browser page";
  }
  if (tool && /^(?:browser_navigate|navigate)$/u.test(tool)) {
    return url ? `Navigating to ${truncateInlinePreview(url, 72)}` : "Navigating browser page";
  }
  if (tool && /^(?:browser_close_tab|close_tab)$/u.test(tool)) {
    const tabId = argumentValue(identity.input, "tabId", "tab_id");
    return tabId ? `Closed browser tab ${truncateInlinePreview(tabId, 32)}` : "Closed browser tab";
  }
  if (tool && /^(?:browser_select_tab|select_tab)$/u.test(tool)) {
    const tabId = argumentValue(identity.input, "tabId", "tab_id");
    return tabId
      ? `Selected browser tab ${truncateInlinePreview(tabId, 32)}`
      : "Selected browser tab";
  }
  if (tool && /^(?:browser_tabs|tabs)$/u.test(tool)) {
    return "Listed browser tabs";
  }
  if (tool && /^(?:browser_snapshot|snapshot)$/u.test(tool)) {
    return "Verified browser page";
  }
  if (tool && /^(?:browser_wait_for|wait_for)$/u.test(tool)) {
    return "Waited for browser page";
  }
  if (tool && /^(?:browser_)?screenshot$/u.test(tool)) {
    return "Captured browser screenshot";
  }
  if (
    tool &&
    /^(?:browser_)?(?:click|type|press|scroll|move|drag|evaluate|resize|set_appearance)$/u.test(
      tool,
    )
  ) {
    return "Interacted with browser page";
  }

  if (code && /\.goto\(/u.test(code) && url) {
    return `Opening ${truncateInlinePreview(url, 72)}`;
  }
  if (code && /\b(?:domSnapshot|get_visible_dom|evaluate|dev\.logs)\b/u.test(code)) {
    return "Inspecting page";
  }
  if (code && /\b(?:screenshot|emitImage)\b/u.test(code)) {
    return "Capturing browser screenshot";
  }
  if (
    code &&
    /\b(?:click|dblclick|fill|type|press|selectOption|setChecked|check|uncheck)\b/u.test(code)
  ) {
    return "Interacting with page";
  }
  if (code && /\breload\(/u.test(code)) {
    return "Reloading page";
  }
  if (code && /\bsetupBrowserRuntime\b/u.test(code)) {
    return "Connecting to browser";
  }

  return "Running browser automation";
}

function extractBrowserUrlFromCode(value: string): string | null {
  const match = /\.(?:goto|open)\(\s*["'`]([^"'`]+)["'`]/u.exec(value);
  return match?.[1]?.trim() || null;
}

function argumentValue(value: unknown, ...keys: ReadonlyArray<string>): string | null {
  const record = asRecord(value);
  if (!record) {
    return null;
  }

  for (const key of keys) {
    const candidate = asTrimmedString(record[key]);
    if (candidate) {
      return candidate;
    }
  }

  return null;
}

function toolSearchDetail(input: unknown): string {
  const query = argumentValue(input, "query", "q");
  return query
    ? `Searching tools: ${truncateInlinePreview(query, 72)}`
    : "Searching available tools";
}

function knownProviderToolTitle(serverOrNamespace: string | null): string | null {
  if (toolNamespaceMatches(serverOrNamespace, "supabase")) return "Supabase";
  if (toolNamespaceMatches(serverOrNamespace, "github")) return "GitHub";
  if (toolNamespaceMatches(serverOrNamespace, "vercel")) return "Vercel";
  if (toolNamespaceMatches(serverOrNamespace, "alpaca")) return "Market data";
  return null;
}

function mcpServerDisplayName(serverName: string): string {
  const known = knownProviderToolTitle(serverName);
  if (known) return known;
  let lastSegment = serverName;
  const segments = serverName.split(":");
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index]?.trim();
    if (segment) {
      lastSegment = segment;
      break;
    }
  }
  const pretty = prettifyToolAction(lastSegment) ?? serverName;
  return pretty.charAt(0).toUpperCase() + pretty.slice(1);
}

function summarizeNamedToolDetail(identity: ToolCallIdentity): string {
  const tool = prettifyToolAction(identity.tool) ?? "Running tool";
  const argumentSummary = summarizeToolArguments(identity.input);
  return argumentSummary ? `${tool}: ${argumentSummary}` : tool;
}

function prettifyToolAction(value: string | null): string | null {
  const normalized = value?.replace(/[_-]+/gu, " ").replace(/\s+/gu, " ").trim();
  return normalized && normalized.length > 0 ? normalized : null;
}

function normalizeInlinePreview(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncateInlinePreview(value: string, maxLength = 84): string {
  if (value.length <= maxLength) {
    return value;
  }
  return `${value.slice(0, maxLength - 1).trimEnd()}…`;
}

function normalizePreviewForComparison(value: string | null | undefined): string | null {
  const normalized = asTrimmedString(value);
  if (!normalized) {
    return null;
  }
  return normalizeCompactToolLabel(normalizeInlinePreview(normalized)).toLowerCase();
}

function summarizeToolTextOutput(value: string): string | null {
  const lines = value
    .split(/\r?\n/u)
    .map((line) => normalizeInlinePreview(line))
    .filter((line) => line.length > 0);
  const firstLine = lines.find((line) => line !== "```");
  if (firstLine) {
    return truncateInlinePreview(firstLine);
  }
  if (lines.length > 1) {
    return `${lines.length.toLocaleString()} lines`;
  }
  return null;
}

function summarizeToolRawOutput(payload: Record<string, unknown> | null): string | null {
  const data = asRecord(payload?.data);
  const rawOutput = asRecord(data?.rawOutput);
  if (!rawOutput) {
    return null;
  }

  const totalFiles = asNumber(rawOutput.totalFiles);
  if (totalFiles !== null) {
    const suffix = rawOutput.truncated === true ? "+" : "";
    return `${totalFiles.toLocaleString()} file${totalFiles === 1 ? "" : "s"}${suffix}`;
  }

  const content = asTrimmedString(rawOutput.content);
  if (content) {
    return summarizeToolTextOutput(content);
  }

  const stdout = asTrimmedString(rawOutput.stdout);
  if (stdout) {
    return summarizeToolTextOutput(stdout);
  }

  return null;
}

function formatOutputByteCount(byteCount: number): string {
  if (byteCount < 1_024) {
    return `${byteCount.toLocaleString()} B`;
  }
  if (byteCount < 1_024 * 1_024) {
    return `${(byteCount / 1_024).toLocaleString(undefined, {
      maximumFractionDigits: 1,
    })} KB`;
  }
  return `${(byteCount / (1_024 * 1_024)).toLocaleString(undefined, {
    maximumFractionDigits: 1,
  })} MB`;
}

function summarizeStreamingToolOutput(payload: Record<string, unknown> | null): string | null {
  const streamKind = asTrimmedString(payload?.streamKind);
  if (streamKind !== "command_output" && streamKind !== "file_change_output") {
    return null;
  }

  const lineCount = asNumber(payload?.lineCount);
  const byteCount = asNumber(payload?.byteCount);
  const truncated = payload?.truncated === true;
  if (lineCount !== null && lineCount > 0) {
    const suffix = truncated ? "+" : "";
    return `${lineCount.toLocaleString()} output line${lineCount === 1 ? "" : "s"}${suffix}`;
  }
  if (byteCount !== null && byteCount > 0) {
    const suffix = truncated ? "+" : "";
    return `${formatOutputByteCount(byteCount)} output${suffix}`;
  }
  return "Output streaming";
}

function formatToolName(serverOrNamespace: unknown, tool: unknown): string | null {
  const toolName = asTrimmedString(tool);
  if (!toolName) {
    return null;
  }
  const prefix = asTrimmedString(serverOrNamespace);
  return prefix && !toolName.toLowerCase().startsWith(`${prefix.toLowerCase()}.`)
    ? `${prefix}.${toolName}`
    : toolName;
}

function summarizeToolArguments(value: unknown): string | null {
  const direct = asTrimmedString(value);
  if (direct) {
    return truncateInlinePreview(normalizeInlinePreview(direct));
  }

  const record = asRecord(value);
  if (!record) {
    return null;
  }

  const summaryParts: string[] = [];
  for (const key of [
    // The agent a room tool talks to, which its step names.
    "agent",
    "url",
    "uri",
    "path",
    "filePath",
    "query",
    "q",
    "pattern",
    "selector",
    "ref_id",
    "id",
    "text",
    "prompt",
    "description",
  ]) {
    const summaryValue = asTrimmedString(record[key]);
    if (!summaryValue) {
      continue;
    }
    summaryParts.push(`${key}=${truncateInlinePreview(normalizeInlinePreview(summaryValue), 48)}`);
    if (summaryParts.length >= 2) {
      break;
    }
  }

  return summaryParts.length > 0 ? summaryParts.join(" ") : null;
}

function summarizeToolRequest(payload: Record<string, unknown> | null): string | null {
  const data = asRecord(payload?.data);
  const item = asRecord(data?.item);
  const itemType = extractWorkLogItemType(payload);
  if (
    itemType !== "mcp_tool_call" &&
    itemType !== "dynamic_tool_call" &&
    itemType !== "collab_agent_tool_call" &&
    itemType !== "web_search"
  ) {
    return null;
  }

  const toolName = formatToolName(
    item?.server ?? data?.server ?? item?.namespace ?? data?.namespace,
    item?.tool ?? data?.tool,
  );
  if (!toolName) {
    return null;
  }

  const argumentSummary = summarizeToolArguments(item?.arguments ?? data?.arguments);
  return argumentSummary ? `${toolName}: ${argumentSummary}` : toolName;
}

function isCommandToolDetail(payload: Record<string, unknown> | null, heading: string): boolean {
  const data = asRecord(payload?.data);
  const kind = asTrimmedString(data?.kind)?.toLowerCase();
  const title = asTrimmedString(payload?.title ?? heading)?.toLowerCase();
  return (
    extractWorkLogItemType(payload) === "command_execution" ||
    kind === "execute" ||
    title === "terminal" ||
    title === "ran command"
  );
}

function extractToolDetail(
  payload: Record<string, unknown> | null,
  heading: string,
): string | null {
  const streamingOutputSummary = summarizeStreamingToolOutput(payload);
  if (streamingOutputSummary) {
    return streamingOutputSummary;
  }

  const semanticDetail = semanticToolPresentation(payload)?.detail;
  const normalizedHeading = normalizePreviewForComparison(heading);
  const normalizedSemanticDetail = normalizePreviewForComparison(semanticDetail);
  if (semanticDetail && normalizedSemanticDetail !== normalizedHeading) {
    return semanticDetail;
  }

  const rawDetail = asTrimmedString(payload?.detail);
  const detail = rawDetail ? stripTrailingExitCode(rawDetail).output : null;
  const normalizedDetail = normalizePreviewForComparison(detail);

  if (detail && normalizedHeading !== normalizedDetail) {
    return detail;
  }

  if (isCommandToolDetail(payload, heading)) {
    return null;
  }

  const toolRequestSummary = summarizeToolRequest(payload);
  if (toolRequestSummary) {
    const normalizedToolRequestSummary = normalizePreviewForComparison(toolRequestSummary);
    if (normalizedToolRequestSummary !== normalizedHeading) {
      return toolRequestSummary;
    }
  }

  const rawOutputSummary = summarizeToolRawOutput(payload);
  if (rawOutputSummary) {
    const normalizedRawOutputSummary = normalizePreviewForComparison(rawOutputSummary);
    if (normalizedRawOutputSummary !== normalizedHeading) {
      return rawOutputSummary;
    }
  }

  return null;
}

/** Claude bash failures lead with a literal "Exit code N" line; lift it into
 *  the structured field so output previews start at the actual error text. */
function liftLeadingExitCode(output: string): {
  output: string | null;
  exitCode?: number | undefined;
} {
  const match = /^exit code (?<code>\d+)[ \t]*(?:\r?\n)?/iu.exec(output);
  if (!match?.groups) {
    return { output };
  }
  const exitCode = Number.parseInt(match.groups.code ?? "", 10);
  const rest = output.slice(match[0].length).trim();
  return {
    output: rest.length > 0 ? rest : null,
    ...(Number.isInteger(exitCode) ? { exitCode } : {}),
  };
}

function stripTrailingExitCode(value: string): {
  output: string | null;
  exitCode?: number | undefined;
} {
  const trimmed = value.trim();
  const match = /^(?<output>[\s\S]*?)(?:\s*<exited with exit code (?<code>\d+)>)\s*$/i.exec(
    trimmed,
  );
  if (!match?.groups) {
    return {
      output: trimmed.length > 0 ? trimmed : null,
    };
  }
  const exitCode = Number.parseInt(match.groups.code ?? "", 10);
  const normalizedOutput = match.groups.output?.trim() ?? "";
  return {
    output: normalizedOutput.length > 0 ? normalizedOutput : null,
    ...(Number.isInteger(exitCode) ? { exitCode } : {}),
  };
}

function extractWorkLogItemType(
  payload: Record<string, unknown> | null,
): WorkLogEntry["itemType"] | undefined {
  if (typeof payload?.itemType === "string" && isToolLifecycleItemType(payload.itemType)) {
    return payload.itemType;
  }
  return undefined;
}

function extractWorkLogRequestKind(
  payload: Record<string, unknown> | null,
): WorkLogEntry["requestKind"] | undefined {
  return readApprovalRequestKind(payload) ?? undefined;
}

function pushChangedFile(target: string[], seen: Set<string>, value: unknown) {
  const normalized = asTrimmedString(value);
  if (!normalized || seen.has(normalized)) {
    return;
  }
  seen.add(normalized);
  target.push(normalized);
}

/** Plenty for one step, while a payload that lists a whole folder stays cheap. */
const MAX_CHANGED_FILES = 200;

function collectChangedFiles(value: unknown, target: string[], seen: Set<string>, depth: number) {
  if (depth > 4 || target.length >= MAX_CHANGED_FILES) {
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectChangedFiles(entry, target, seen, depth + 1);
      if (target.length >= MAX_CHANGED_FILES) {
        return;
      }
    }
    return;
  }

  const record = asRecord(value);
  if (!record) {
    return;
  }

  pushChangedFile(target, seen, record.path);
  pushChangedFile(target, seen, record.filePath);
  // Claude Code tool inputs use snake_case path keys.
  pushChangedFile(target, seen, record.file_path);
  pushChangedFile(target, seen, record.notebook_path);
  pushChangedFile(target, seen, record.relativePath);
  pushChangedFile(target, seen, record.filename);
  pushChangedFile(target, seen, record.newPath);
  pushChangedFile(target, seen, record.oldPath);

  for (const nestedKey of [
    "item",
    "result",
    "input",
    "data",
    "changes",
    "files",
    "edits",
    "patch",
    "patches",
    "operations",
  ]) {
    if (!(nestedKey in record)) {
      continue;
    }
    collectChangedFiles(record[nestedKey], target, seen, depth + 1);
    if (target.length >= MAX_CHANGED_FILES) {
      return;
    }
  }
}

function extractChangedFiles(payload: Record<string, unknown> | null): string[] {
  const changedFiles: string[] = [];
  const seen = new Set<string>();
  collectChangedFiles(asRecord(payload?.data), changedFiles, seen, 0);
  return withoutRepeatedFiles(changedFiles);
}

/**
 * One file named two ways counts once: OpenCode's call holds the full path and
 * its result the path within the project.
 */
function withoutRepeatedFiles(paths: string[]): string[] {
  const isFull = (path: string) => path.startsWith("/") || isWindowsAbsolutePath(path);
  const full = paths.filter(isFull);
  if (full.length === 0 || full.length === paths.length) return paths;
  // Each full path stands for one short one, the longest that fits:
  // "/shop/src/cart.js" is "src/cart.js", so a "cart.js" beside it is another file.
  const longestFirst = paths
    .filter((path) => !isFull(path))
    .toSorted((left, right) => right.length - left.length);
  const repeated = new Set(
    full.map((path) => {
      const whole = path.replaceAll("\\", "/");
      return longestFirst.find((short) =>
        whole.endsWith(`/${short.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "")}`),
      );
    }),
  );
  return paths.filter((path) => !repeated.has(path));
}

function changedFileStatKind(value: unknown): FileChangeStat["kind"] {
  // Claude emits a plain string; Codex wraps it as `{ type: "add" | ... }`.
  const kind = typeof value === "string" ? value : asRecord(value)?.type;
  return kind === "add" || kind === "update" || kind === "delete" ? kind : undefined;
}

function changedFileStatFromRecord(value: unknown): FileChangeStat | null {
  const record = asRecord(value);
  if (!record) {
    return null;
  }
  const path =
    asTrimmedString(record.path) ??
    asTrimmedString(record.filePath) ??
    asTrimmedString(record.file_path);
  if (!path) {
    return null;
  }
  const kind = changedFileStatKind(record.kind);

  if (
    typeof record.additions === "number" &&
    Number.isFinite(record.additions) &&
    typeof record.deletions === "number" &&
    Number.isFinite(record.deletions)
  ) {
    return { path, kind, additions: record.additions, deletions: record.deletions };
  }

  const diff = typeof record.diff === "string" ? record.diff : undefined;
  if (diff !== undefined) {
    return { path, kind, ...countUnifiedDiffStats(diff) };
  }

  return null;
}

/** Reads provider-reported per-file diff stats from a tool payload:
 *  `data.changes` (Claude file tools, Codex patch updates) or
 *  `data.item.changes` (Codex item lifecycle). */
function extractChangedFileStats(payload: Record<string, unknown> | null): FileChangeStat[] {
  const data = asRecord(payload?.data);
  const changes = data?.changes ?? asRecord(data?.item)?.changes;
  if (!Array.isArray(changes)) {
    return [];
  }

  const stats: FileChangeStat[] = [];
  const seenPaths = new Set<string>();
  for (const change of changes) {
    const stat = changedFileStatFromRecord(change);
    if (!stat || seenPaths.has(stat.path)) {
      continue;
    }
    seenPaths.add(stat.path);
    stats.push(stat);
    if (stats.length >= MAX_CHANGED_FILES) {
      break;
    }
  }
  return stats;
}

function mergeChangedFileStats(
  previous: ReadonlyArray<FileChangeStat> | undefined,
  next: ReadonlyArray<FileChangeStat> | undefined,
): FileChangeStat[] {
  const byPath = new Map<string, FileChangeStat>();
  for (const stat of [...(previous ?? []), ...(next ?? [])]) {
    byPath.set(stat.path, stat);
  }
  return [...byPath.values()];
}

/** A page's timeline id: one page as one turn left it. */
export const agentPageEntryId = (page: Pick<OrchestrationAgentPage, "pageId" | "turnId">) =>
  `page:${page.pageId}:${page.turnId}`;

export function deriveTimelineEntries(
  messages: ChatMessage[],
  proposedPlans: ProposedPlan[],
  workEntries: WorkLogEntry[],
  subagentResults: SubagentResultEntry[] = [],
  forkContexts: ForkContextEntry[] = [],
  subagentLiveEntries: SubagentLiveEntry[] = [],
  pages: ReadonlyArray<OrchestrationAgentPage> = [],
  commandRequests: ReadonlyArray<OrchestrationCommandRequest> = [],
  workflowRuns: ReadonlyArray<OrchestrationWorkflowRun> = [],
  movedInEntries: ReadonlyArray<MovedInEntry> = [],
): TimelineEntry[] {
  const suppressedAssistantEchoIds = findSubagentResultEchoMessageIds(messages, subagentResults);
  // A workflow run shows as its card, where the call that launched it was:
  // the call's own step would only repeat it.
  const runsByToolCall = new Map(
    workflowRuns.flatMap((run) => (run.toolCallId ? [[run.toolCallId, run] as const] : [])),
  );
  const workflowRunRows: TimelineEntry[] = workflowRuns.map((run) => {
    const launch = run.toolCallId
      ? workEntries.find((entry) => entry.toolCallId === run.toolCallId)
      : undefined;
    const eventSequence = launch?.eventSequence ?? run.eventSequence;
    return {
      id: `workflow-run:${run.taskId}`,
      kind: "workflow-run",
      createdAt: launch?.createdAt ?? run.startedAt,
      ...(eventSequence !== undefined ? { eventSequence } : {}),
      run,
    };
  });
  const isWorkflowEcho = (entry: WorkLogEntry) =>
    entry.toolCallId !== undefined && runsByToolCall.has(entry.toolCallId);
  const messageRows: TimelineEntry[] = messages
    .filter((message) => !suppressedAssistantEchoIds.has(message.id))
    .map((message) => ({
      id: message.id,
      kind: "message",
      createdAt: message.createdAt,
      ...(message.eventSequence !== undefined ? { eventSequence: message.eventSequence } : {}),
      message,
    }));
  const proposedPlanRows: TimelineEntry[] = proposedPlans.map((proposedPlan) => ({
    id: proposedPlan.id,
    kind: "proposed-plan",
    createdAt: proposedPlan.createdAt,
    ...(proposedPlan.eventSequence !== undefined
      ? { eventSequence: proposedPlan.eventSequence }
      : {}),
    proposedPlan,
  }));
  const workRows: TimelineEntry[] = workEntries
    .filter((entry) => runsByToolCall.size === 0 || !isWorkflowEcho(entry))
    .map((entry) => ({
      id: entry.id,
      kind: "work",
      createdAt: entry.createdAt,
      ...(entry.eventSequence !== undefined ? { eventSequence: entry.eventSequence } : {}),
      entry,
    }));
  // A tool that ships an app shows it as a card right under the step that
  // ran it: the same place in the transcript, after the step.
  const mcpAppRows: TimelineEntry[] = workEntries.flatMap((entry) =>
    entry.mcpApp && entry.toolCallId
      ? [
          {
            id: `mcp-app:${entry.toolCallId}`,
            kind: "mcp-app" as const,
            createdAt: entry.createdAt,
            ...(entry.eventSequence !== undefined ? { eventSequence: entry.eventSequence } : {}),
            app: { toolCallId: entry.toolCallId, ref: entry.mcpApp, turnId: entry.turnId ?? null },
          },
        ]
      : [],
  );
  const subagentResultRows: TimelineEntry[] = subagentResults.map((result) => ({
    id: result.id,
    kind: "subagent-result",
    createdAt: result.createdAt,
    ...(result.eventSequence !== undefined ? { eventSequence: result.eventSequence } : {}),
    result,
  }));
  const subagentLiveRows: TimelineEntry[] = subagentLiveEntries.map((live) => ({
    id: live.id,
    kind: "subagent-live",
    createdAt: live.createdAt,
    ...(live.eventSequence !== undefined ? { eventSequence: live.eventSequence } : {}),
    live,
  }));
  const forkContextRows: TimelineEntry[] = forkContexts.map((forkContext) => ({
    id: forkContext.id,
    kind: "fork-context",
    createdAt: forkContext.createdAt,
    ...(forkContext.eventSequence !== undefined
      ? { eventSequence: forkContext.eventSequence }
      : {}),
    forkContext,
  }));
  // Where a moved thread's imported history ends, after it.
  const movedInRows: TimelineEntry[] = movedInEntries.map((movedIn) => ({
    id: movedIn.id,
    kind: "moved-in",
    createdAt: movedIn.createdAt,
    ...(movedIn.eventSequence !== undefined ? { eventSequence: movedIn.eventSequence } : {}),
    movedIn,
  }));
  // A page stands where its turn first showed it; later versions in the same
  // turn replace it there (agentPages.ts).
  const pageRows: TimelineEntry[] = pages.map((page) => ({
    id: agentPageEntryId(page),
    kind: "page",
    createdAt: page.createdAt,
    ...(page.placementSequence !== undefined ? { eventSequence: page.placementSequence } : {}),
    page,
  }));
  // A command card stands where its agent asked.
  const commandRequestRows: TimelineEntry[] = commandRequests.map((request) => ({
    id: `command-request:${request.requestId}`,
    kind: "command-request",
    createdAt: request.createdAt,
    ...(request.eventSequence !== undefined ? { eventSequence: request.eventSequence } : {}),
    request,
  }));
  const entries = [
    ...forkContextRows,
    ...movedInRows,
    ...messageRows,
    ...proposedPlanRows,
    ...workRows,
    ...mcpAppRows,
    ...pageRows,
    ...workflowRunRows,
    ...commandRequestRows,
    ...subagentLiveRows,
    ...subagentResultRows,
  ].toSorted((a, b) => {
    const timeDelta = compareTranscriptPosition(a, b);
    if (timeDelta !== 0) {
      return timeDelta;
    }
    const rank = (entry: TimelineEntry) => (entry.kind === "fork-context" ? 0 : 1);
    return rank(a) - rank(b);
  });
  return workEntries.some(isExitWarning) ? withoutRestartExitWarnings(entries) : entries;
}

/** Claude Code's own warning, on coming back, that it exited with code still running. */
function isExitWarning(entry: WorkLogEntry): boolean {
  return (
    entry.activityKind === "runtime.warning" &&
    entry.detail?.includes("Lost: Claude Code exited before this finished") === true
  );
}

/**
 * The timeline without the warnings Claude Code gives on coming back from a
 * Threadlines restart: the restart's own line says it already. One that no
 * restart explains stays.
 */
function withoutRestartExitWarnings(entries: ReadonlyArray<TimelineEntry>): TimelineEntry[] {
  let asked: ChatMessage | undefined;
  let afterRestart = false;
  let restartTurnSeen = false;
  const turnsSeen = new Set<TurnId>();
  return entries.filter((entry) => {
    if (
      entry.kind === "message" &&
      entry.message.role === "user" &&
      // Another agent or thread writing in between changes nothing.
      entry.message.fromAgent === undefined &&
      entry.message.fromThread === undefined
    ) {
      // The user's message that a restart's own gave way to comes after it too.
      afterRestart =
        entry.message.trigger === "serverRestart" ||
        (asked?.trigger === "serverRestart" && asked.notSent === true);
      asked = entry.message;
      restartTurnSeen = false;
    }
    const turnId =
      entry.kind === "work"
        ? entry.entry.turnId
        : entry.kind === "message"
          ? entry.message.turnId
          : null;
    if (turnId && !turnsSeen.has(turnId)) {
      turnsSeen.add(turnId);
      // The first turn since is the restart's. What a later one says is its own.
      if (restartTurnSeen) afterRestart = false;
      restartTurnSeen = true;
    }
    return !(afterRestart && entry.kind === "work" && isExitWarning(entry.entry));
  });
}

function findSubagentResultEchoMessageIds(
  messages: ReadonlyArray<ChatMessage>,
  subagentResults: ReadonlyArray<SubagentResultEntry>,
): Set<MessageId> {
  const subagentBodiesByTurnId = new Map<TurnId, Set<string>>();
  for (const result of subagentResults) {
    const body = normalizeExactSubagentEchoText(result.body);
    if (!result.turnId || body === null) {
      continue;
    }
    const bodies = subagentBodiesByTurnId.get(result.turnId) ?? new Set<string>();
    bodies.add(body);
    subagentBodiesByTurnId.set(result.turnId, bodies);
  }

  const suppressed = new Set<MessageId>();
  for (const message of messages) {
    if (message.role !== "assistant" || !message.turnId) {
      continue;
    }
    const body = normalizeExactSubagentEchoText(message.text);
    if (body === null) {
      continue;
    }
    if (subagentBodiesByTurnId.get(message.turnId)?.has(body)) {
      suppressed.add(message.id);
    }
  }
  return suppressed;
}

function normalizeExactSubagentEchoText(value: string): string | null {
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : null;
}

export function inferCheckpointTurnCountByTurnId(
  summaries: TurnDiffSummary[],
): Record<TurnId, number> {
  const sorted = [...summaries].toSorted((a, b) => a.completedAt.localeCompare(b.completedAt));
  const result: Record<TurnId, number> = {};
  for (let index = 0; index < sorted.length; index += 1) {
    const summary = sorted[index];
    if (!summary) continue;
    result[summary.turnId] = index + 1;
  }
  return result;
}

/**
 * The turn count each of the user's messages reverts to: the turns before the
 * one it started, for a message whose turn left a checkpoint. Only a message
 * that starts a turn offers a revert. What agents wrote never does (an invite,
 * its review, another thread's request or answer), and neither does a message
 * that joined a turn already running (the user's steer, an answer to the
 * agent's question, a reply or report steered in): it has no checkpoint of its
 * own, and it must not hide the one of the message that started its turn.
 * Nor does history a move brought (`imported`): its turns were another
 * computer's.
 */
export function deriveRevertTurnCountByUserMessageId(input: {
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly turnDiffSummaryByAssistantMessageId: ReadonlyMap<MessageId, TurnDiffSummary>;
  readonly inferredCheckpointTurnCountByTurnId: Readonly<Record<TurnId, number>>;
}): Map<MessageId, number> {
  const byUserMessageId = new Map<MessageId, number>();
  const { timelineEntries } = input;
  for (let index = 0; index < timelineEntries.length; index += 1) {
    const entry = timelineEntries[index];
    if (
      !entry ||
      entry.kind !== "message" ||
      entry.message.role !== "user" ||
      entry.message.imported === true ||
      isAgentOrigin(entry.message) ||
      isTurnAside(entry.message)
    ) {
      continue;
    }

    for (let nextIndex = index + 1; nextIndex < timelineEntries.length; nextIndex += 1) {
      const nextEntry = timelineEntries[nextIndex];
      if (!nextEntry || nextEntry.kind !== "message" || isTurnAside(nextEntry.message)) {
        continue;
      }
      // Anything else the user or an agent sent starts the next turn.
      if (nextEntry.message.role === "user") {
        break;
      }
      const summary = input.turnDiffSummaryByAssistantMessageId.get(nextEntry.message.id);
      if (!summary) {
        continue;
      }
      const turnCount =
        summary.checkpointTurnCount ?? input.inferredCheckpointTurnCountByTurnId[summary.turnId];
      if (typeof turnCount !== "number") {
        break;
      }
      byUserMessageId.set(entry.message.id, Math.max(0, turnCount - 1));
      break;
    }
  }
  return byUserMessageId;
}

export function derivePhase(session: ThreadSession | null): SessionPhase {
  if (!session || session.status === "closed") return "disconnected";
  if (session.status === "connecting") return "connecting";
  if (session.status === "running") return "running";
  return "ready";
}
