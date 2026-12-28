import { peerDestinationPreview } from "@threadlines/shared/peerDestination";
import { restorePluginMentions } from "~/composerMentionPath";
import {
  type EnvironmentId,
  type MessageId,
  type OrchestrationAwaitedBackgroundTask,
  type OrchestrationRevertPlan,
  ProjectId,
  type ModelSelection,
  type OrchestrationAgentPage,
  type OrchestrationCommandRequest,
  type OrchestrationQueuedFollowUp,
  type OrchestrationWorkflowRun,
  type OrchestrationThreadActivity,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ScopedThreadRef,
  type ServerProvider,
  type ThreadBootstrapCreateThread,
  type ThreadGoalStatus,
  type ThreadId,
  type ThreadParticipantId,
  type ThreadStartBootstrap,
  type TurnId,
} from "@threadlines/contracts";
import { backgroundOutputFileFromText } from "@threadlines/shared/backgroundRunOutput";
import {
  isProviderAuthErrorMessage,
  providerAuthReconnectCommand,
  providerCanSignIn,
  serverProviderCanSignIn,
} from "@threadlines/shared/providerAuth";
import {
  buildTemporaryWorktreeBranchName,
  isTemporaryWorktreeBranch,
} from "@threadlines/shared/git";
import { isEmptiedMessage } from "@threadlines/shared/removedPictures";
import { isAgentOrigin } from "@threadlines/shared/roomAgentRequests";
import {
  isSteerableThreadMessage,
  isUserQueuedFollowUp,
} from "@threadlines/shared/queuedFollowUps";
import { isTurnAside } from "@threadlines/shared/transcriptRevert";
import { isFilesystemPathWithin } from "@threadlines/shared/path";
import { sameProviderOptionSelections } from "@threadlines/shared/model";
import { normalizeTerminalActivityCommand } from "@threadlines/shared/terminalCommandTracker";
import { turnSinceSwitch } from "@threadlines/shared/usageBackupSelection";
import type { DesktopCapturedScreenshot } from "@threadlines/contracts";
import { getModelPickerProviderAvailability } from "./chat/modelPickerEmptyState";
import { isProviderUsageLimitErrorMessage } from "./ProviderRateLimitResetCredit";
import { formatProviderDriverKindLabel } from "../providerModels";
import {
  type ChatMessage,
  type ProposedPlan,
  type SessionPhase,
  type Thread,
  type ThreadSession,
  type TurnDiffSummary,
} from "../types";
import { type ComposerAttachment, type DraftThreadState } from "../composerDraftStore";
import * as Schema from "effect/Schema";
import { selectThreadByRef, waitForAppState } from "../store";
import {
  filterTerminalContextsWithText,
  stripInlineTerminalContextPlaceholders,
  type TerminalContextDraft,
} from "../lib/terminalContext";
import type { TranscriptHighlightContextDraft } from "../lib/transcriptHighlightContext";
import type { DraftThreadEnvMode } from "../composerDraftStore";
import { ownAgentSession } from "../rooms";
import { hasActiveContextCompactionActivity } from "../lib/contextCompactionActivities";
import { keyedMemo, threadMemo } from "../lib/derivationMemo";
import {
  deriveForkContextEntries,
  deriveMovedInEntries,
  deriveRevertTurnCountByUserMessageId,
  deriveSubagentActivityState,
  deriveTimelineEntries,
  deriveWorkLogEntries,
  type ForkContextEntry,
  type MovedInEntry,
  type SubagentLiveEntry,
  type SubagentProgressItem,
  type SubagentResultEntry,
  type ThreadSubagentHistoryEntry,
  type TimelineEntry,
  type WorkLogEntry,
} from "../session-logic";
import { withoutRepeatedQuestions, withQuestionReplies } from "../questionReply";
import { deriveSideAnswers, isSideActivity, isSideMessage } from "./chat/sideAnswers";

export const LAST_INVOKED_SCRIPT_BY_PROJECT_KEY = "threadlines:last-invoked-script-by-project";
export const LEGACY_LAST_INVOKED_SCRIPT_BY_PROJECT_KEYS = [
  "t3code:last-invoked-script-by-project",
] as const;
export const MAX_HIDDEN_MOUNTED_TERMINAL_THREADS = 10;
export const DEFAULT_SCROLL_END_TOLERANCE_PX = 24;

export const LastInvokedScriptByProjectSchema = Schema.Record(ProjectId, Schema.String);

/** How many times an agent refused an answer to this approval. */
export function countApprovalAnswerFailures(
  activities: ReadonlyArray<Pick<OrchestrationThreadActivity, "kind" | "payload">>,
  requestId: string,
): number {
  return activities.filter(
    (activity) =>
      activity.kind === "provider.approval.respond.failed" &&
      (activity.payload as { readonly requestId?: unknown } | null)?.requestId === requestId,
  ).length;
}

export function scrollMetricsDistanceFromEnd(input: {
  readonly scrollOffset: number;
  readonly viewportLength: number;
  readonly contentLength: number;
  readonly contentInsetEnd?: number | null;
}): number {
  const scrollOffset = Number.isFinite(input.scrollOffset) ? input.scrollOffset : 0;
  const viewportLength = Number.isFinite(input.viewportLength) ? input.viewportLength : 0;
  const contentLength = Number.isFinite(input.contentLength) ? input.contentLength : 0;
  const contentInsetEnd =
    input.contentInsetEnd !== null &&
    input.contentInsetEnd !== undefined &&
    Number.isFinite(input.contentInsetEnd)
      ? input.contentInsetEnd
      : 0;

  if (viewportLength <= 0 || contentLength <= 0) {
    return 0;
  }

  return Math.max(0, contentLength - scrollOffset - viewportLength - contentInsetEnd);
}

export function isScrollMetricsAtEnd(input: {
  readonly scrollOffset: number;
  readonly viewportLength: number;
  readonly contentLength: number;
  readonly contentInsetEnd?: number | null;
  readonly tolerancePx?: number;
}): boolean {
  const tolerancePx =
    input.tolerancePx !== undefined && Number.isFinite(input.tolerancePx)
      ? Math.max(0, input.tolerancePx)
      : DEFAULT_SCROLL_END_TOLERANCE_PX;

  return scrollMetricsDistanceFromEnd(input) <= tolerancePx;
}

/**
 * Notices the reader scrolling up while the list follows its end, from scroll
 * positions alone. A wheel or touch over an embedded frame (an agent page)
 * scrolls the list without any of the list's own input listeners hearing it,
 * so following would otherwise pull the list back down on the next layout
 * change. Following only ever moves toward the end and streaming never lowers
 * the offset, so neither trips this. The browser lowers the offset itself when
 * the content gets shorter (a fold closing) or the list gets taller (a send
 * emptying the message box, a phone keyboard closing), so those are ignored.
 */
export function createUpwardScrollDetector() {
  let last: {
    readonly scrollOffset: number;
    readonly viewportLength: number;
    readonly contentLength: number;
  } | null = null;
  let climbed = 0;
  return {
    /** True when this report is the reader leaving the end. */
    observe(metrics: {
      readonly scrollOffset: number;
      readonly viewportLength: number;
      readonly contentLength: number;
    }): boolean {
      const previous = last;
      last = {
        scrollOffset: metrics.scrollOffset,
        viewportLength: metrics.viewportLength,
        contentLength: metrics.contentLength,
      };
      if (
        previous === null ||
        metrics.contentLength < previous.contentLength ||
        metrics.viewportLength > previous.viewportLength
      ) {
        climbed = 0;
        return false;
      }
      const moved = metrics.scrollOffset - previous.scrollOffset;
      if (moved >= 0) {
        climbed = 0;
        return false;
      }
      // Slow scrolls can move under a pixel per report; they add up.
      climbed -= moved;
      // Measured from where the end last was: a row that landed since moved the
      // end away, not the reader.
      if (
        climbed <= 1 ||
        isScrollMetricsAtEnd({
          ...metrics,
          viewportLength: previous.viewportLength,
          contentLength: previous.contentLength,
        })
      ) {
        return false;
      }
      climbed = 0;
      return true;
    },
  };
}

// Collapsing the composer questions panel shrinks the composer, which grows the
// timeline viewport and can flip the at-end signal right back — an expand/collapse
// oscillation. Hysteresis breaks the loop: only collapse once the user is farther
// from the bottom than the height the collapse frees (so the reveal can never flip
// at-end back on or clamp the scroll position), and only re-expand once they
// actually reach the bottom. In between, hold the current state.
// Fallback threshold when the panel cannot be measured.
export const TIMELINE_SCROLLED_FAR_FROM_END_PX = 320;

export function deriveTimelineScrolledFarFromEnd(input: {
  readonly current: boolean;
  readonly isAtEnd: boolean;
  readonly distanceFromEnd: number | null;
  readonly farThresholdPx?: number;
}): boolean {
  const farThresholdPx =
    input.farThresholdPx !== undefined && Number.isFinite(input.farThresholdPx)
      ? Math.max(DEFAULT_SCROLL_END_TOLERANCE_PX, input.farThresholdPx)
      : TIMELINE_SCROLLED_FAR_FROM_END_PX;

  if (input.isAtEnd) {
    return false;
  }
  if (input.distanceFromEnd === null) {
    return input.current;
  }
  if (input.distanceFromEnd >= farThresholdPx) {
    return true;
  }
  if (input.distanceFromEnd <= DEFAULT_SCROLL_END_TOLERANCE_PX) {
    return false;
  }
  return input.current;
}

export function buildLocalDraftThread(
  threadId: ThreadId,
  draftThread: DraftThreadState,
  modelSelection: ModelSelection,
  error: string | null,
): Thread {
  return {
    id: threadId,
    environmentId: draftThread.environmentId,
    codexThreadId: null,
    projectId: draftThread.projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: draftThread.runtimeMode,
    interactionMode: draftThread.interactionMode,
    session: null,
    messages: [],
    error,
    createdAt: draftThread.createdAt,
    archivedAt: null,
    pinnedAt: null,
    doneOverride: null,
    lastSeenAt: null,
    latestTurn: null,
    branch: draftThread.branch,
    worktreePath: draftThread.worktreePath,
    ...(draftThread.existingWorktree === true && draftThread.worktreePath !== null
      ? { worktreeOrigin: { kind: "existing" as const } }
      : {}),
    effectiveCwd: null,
    goal: null,
    turnDiffSummaries: [],
    activities: [],
    subagents: [],
    proposedPlans: [],
    // Agents added before the first message make the draft a room already,
    // so it picks who a message goes to like any room.
    ...(draftThread.room
      ? {
          participants: draftThread.room.agents.map((agent) => ({
            ...agent,
            joinedAt: draftThread.createdAt,
            leftAt: null,
          })),
          ...(draftThread.room.agentRole !== undefined
            ? { agentRole: draftThread.room.agentRole }
            : {}),
        }
      : {}),
  };
}

export function mergeLocalDraftThreadWithServerThread(
  localDraftThread: Thread | undefined,
  serverThread: Thread | undefined,
): Thread | undefined {
  if (!localDraftThread || !serverThread) {
    return localDraftThread;
  }
  if (
    localDraftThread.id !== serverThread.id ||
    localDraftThread.environmentId !== serverThread.environmentId
  ) {
    return localDraftThread;
  }

  return {
    ...localDraftThread,
    codexThreadId: serverThread.codexThreadId,
    title: serverThread.title,
    modelSelection: serverThread.modelSelection,
    runtimeMode: serverThread.runtimeMode,
    interactionMode: serverThread.interactionMode,
    session: serverThread.session,
    messages: serverThread.messages,
    proposedPlans: serverThread.proposedPlans,
    error: serverThread.error,
    createdAt: serverThread.createdAt,
    archivedAt: serverThread.archivedAt,
    pinnedAt: serverThread.pinnedAt,
    pullRequestAutoFix: serverThread.pullRequestAutoFix ?? false,
    doneOverride: serverThread.doneOverride,
    lastSeenAt: serverThread.lastSeenAt,
    updatedAt: serverThread.updatedAt,
    latestTurn: serverThread.latestTurn,
    pendingSourceProposedPlan: serverThread.pendingSourceProposedPlan,
    branch: serverThread.branch,
    worktreePath: serverThread.worktreePath,
    diffStatBaselineTurnCount: serverThread.diffStatBaselineTurnCount ?? 0,
    turnDiffSummaries: serverThread.turnDiffSummaries,
    activities: serverThread.activities,
    subagents: serverThread.subagents ?? [],
    // Once the thread exists, its room is the server's.
    participants: serverThread.participants ?? [],
    agentRole: serverThread.agentRole,
    ...(serverThread.sideTurns !== undefined ? { sideTurns: serverThread.sideTurns } : {}),
    ...(serverThread.agentRequests !== undefined
      ? { agentRequests: serverThread.agentRequests }
      : {}),
  };
}

export function shouldWriteThreadErrorToCurrentServerThread(input: {
  serverThread:
    | {
        environmentId: EnvironmentId;
        id: ThreadId;
      }
    | null
    | undefined;
  routeThreadRef: ScopedThreadRef;
  targetThreadId: ThreadId;
}): boolean {
  return Boolean(
    input.serverThread &&
    input.targetThreadId === input.routeThreadRef.threadId &&
    input.serverThread.environmentId === input.routeThreadRef.environmentId &&
    input.serverThread.id === input.targetThreadId,
  );
}

export function reconcileMountedTerminalThreadIds(input: {
  currentThreadIds: ReadonlyArray<string>;
  openThreadIds: ReadonlyArray<string>;
  activeThreadId: string | null;
  activeThreadTerminalOpen: boolean;
  maxHiddenThreadCount?: number;
}): string[] {
  const openThreadIdSet = new Set(input.openThreadIds);
  const hiddenThreadIds = input.currentThreadIds.filter(
    (threadId) => threadId !== input.activeThreadId && openThreadIdSet.has(threadId),
  );
  const maxHiddenThreadCount = Math.max(
    0,
    input.maxHiddenThreadCount ?? MAX_HIDDEN_MOUNTED_TERMINAL_THREADS,
  );
  const nextThreadIds =
    hiddenThreadIds.length > maxHiddenThreadCount
      ? hiddenThreadIds.slice(-maxHiddenThreadCount)
      : hiddenThreadIds;

  if (
    input.activeThreadId &&
    input.activeThreadTerminalOpen &&
    !nextThreadIds.includes(input.activeThreadId)
  ) {
    nextThreadIds.push(input.activeThreadId);
  }

  return nextThreadIds;
}

/**
 * Whether stopping a tab's shell asks first: something runs in it, or a
 * command was just entered and the server hasn't yet seen it start or end.
 */
export function shouldConfirmTerminalKill(input: {
  runningTerminalIds: ReadonlyArray<string>;
  terminalId: string;
  commandPending?: boolean;
  sessionExited: boolean;
}): boolean {
  if (input.sessionExited) {
    return false;
  }
  return input.commandPending === true || input.runningTerminalIds.includes(input.terminalId);
}

export interface ProviderBackgroundRunState {
  id: string;
  source: "provider";
  providerKind?: "task" | "command";
  label: string;
  command: string | null;
  detail: string | null;
  statusLabel: string;
  urls: ReadonlyArray<string>;
  pids: ReadonlyArray<number>;
  commandHints: ReadonlyArray<string>;
  /** When the task began: the tool call that launched it when that is known
   *  (a command moved to the background started before its task did), else
   *  the task's own start. Null for a task the provider only counted. */
  startedAt: string | null;
  /** The file Claude writes a background command's output to, read off the
   *  launching tool call's reply. */
  outputFile: string | null;
  /** False when the provider said a task runs but not what it is. */
  described: boolean;
  /** The provider task this run is, when its driver can stop that one task
   *  (`task.started` said `stoppable`). Stop then goes through the agent. */
  providerTaskId?: string | undefined;
}

/** What a run row says about a task the provider counted but never named. */
const UNDESCRIBED_TASK_DETAIL = "The agent started this but didn't say what it is.";

export interface BackgroundRunDetectionSeeds {
  urls: ReadonlyArray<string>;
  pids: ReadonlyArray<number>;
  commandHints: ReadonlyArray<string>;
}

export interface ProviderBackgroundRunsResult {
  /** Provider-tracked background runs that are safe to render in the header. */
  runs: ProviderBackgroundRunState[];
  /**
   * Runs that are already shown as subagent rows, keyed by the tool call that
   * launched them. They are kept out of `runs` so the same work is never
   * listed twice, but the agents panel still needs them: the subagent row has
   * no stop handle of its own, and this is where the command hints and PIDs
   * that resolve one live.
   */
  promotedSubagentRuns: ReadonlyMap<string, ProviderBackgroundRunState>;
  /**
   * Running subagent tasks the provider can stop one at a time: task id to
   * the tool call that launched it, when known. The agents panel finds an
   * agent's row by either (Claude's roster records the task id once linked).
   */
  stoppableSubagentTasks: ReadonlyMap<string, string | null>;
  /**
   * URLs, PIDs, and command hints used to seed server-side process detection.
   * Includes unconfirmed prose mentions: those feed detection so a real
   * listener gets promoted to a stoppable `detected` run, but they are never
   * rendered as runs on their own.
   */
  detectionSeeds: BackgroundRunDetectionSeeds;
}

export interface DetectedBackgroundRunState {
  urls: ReadonlyArray<string>;
  pids?: ReadonlyArray<number> | undefined;
  command?: string | null | undefined;
}

function stripOuterCommandQuotes(command: string): string {
  const trimmed = command.trim();
  if (trimmed.length < 2) {
    return trimmed;
  }
  const quote = trimmed[0];
  if ((quote === `"` || quote === "'") && trimmed.endsWith(quote)) {
    return trimmed.slice(1, -1).replace(/\\"/g, `"`).replace(/\\'/g, "'").trim();
  }
  return trimmed;
}

function unwrapShellLauncherCommand(command: string): string | null {
  const normalized =
    normalizeTerminalActivityCommand(command) ?? command.replace(/\s+/g, " ").trim();
  const shellLaunchMatch =
    /^(?:powershell|pwsh)\s+[\s\S]*?-(?:command|c)\s+([\s\S]+)$/i.exec(normalized) ??
    /^(?:cmd)\s+\/c\s+([\s\S]+)$/i.exec(normalized) ??
    /^(?:bash|sh|zsh)\s+-c\s+([\s\S]+)$/i.exec(normalized);
  const inner = shellLaunchMatch?.[1] ? stripOuterCommandQuotes(shellLaunchMatch[1]) : null;
  return inner && inner.length > 0
    ? (normalizeTerminalActivityCommand(inner) ?? inner.replace(/\s+/g, " ").trim())
    : null;
}

/**
 * Agent harnesses wrap background shell commands as
 * `source …/shell-snapshots/….sh … && eval '<command>'`. The eval payload is
 * the command the harness reported for the tracked task, so unwrapping it
 * lets detected processes dedupe against their tracked runs.
 */
function unwrapShellSnapshotEvalCommand(command: string): string | null {
  if (!command.includes("shell-snapshots")) {
    return null;
  }
  const match = /\beval\s+'([\s\S]+)$/.exec(command);
  if (!match?.[1]) {
    return null;
  }
  const payload = match[1]
    // POSIX single-quote escape sequences back to literal quotes.
    .replaceAll(`'"'"'`, "'")
    .replaceAll(`'\\''`, "'")
    // Closing quote of the eval argument (absent when truncated with "…").
    .replace(/'\s*$/, "")
    .trim();
  return payload.length > 0 ? payload : null;
}

function normalizeBackgroundRunCommand(command: string | null | undefined): string | null {
  if (!command) {
    return null;
  }
  // Unwrap snapshot preambles on the raw text: normalization truncates to a
  // fixed length, and a long snapshot path would swallow the eval payload.
  const snapshotPayload = unwrapShellSnapshotEvalCommand(command.replace(/\s+/g, " ").trim());
  const source = snapshotPayload ?? command;
  const normalized = normalizeTerminalActivityCommand(source) ?? source.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) {
    return null;
  }
  return unwrapShellLauncherCommand(normalized) ?? normalized;
}

function commandFingerprint(command: string | null | undefined): string | null {
  const normalized = normalizeBackgroundRunCommand(command);
  return normalized ? normalized.toLowerCase() : null;
}

function stripInlineCommandArgument(value: string): string {
  const trimmed = value.trim().replace(/\\"/g, `"`).replace(/\\'/g, "'");
  if (trimmed.length === 0) {
    return "";
  }

  const quote = trimmed[0];
  if (quote !== `"` && quote !== "'") {
    const whitespaceMatch = /\s/.exec(trimmed);
    return whitespaceMatch ? trimmed.slice(0, whitespaceMatch.index) : trimmed;
  }

  let escaped = false;
  let output = "";
  for (let index = 1; index < trimmed.length; index += 1) {
    const char = trimmed[index];
    if (escaped) {
      output += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === quote) {
      return output.trim();
    }
    output += char;
  }
  return output.trim();
}

function nodeInlineScriptBody(command: string): string | null {
  const match = /^node\s+(?:--eval|-e)\s+([\s\S]+)$/i.exec(command);
  if (!match?.[1]) {
    return null;
  }
  const script = stripInlineCommandArgument(match[1]);
  return script.length > 0 ? script : null;
}

function formatInlineScriptDuration(milliseconds: number): string | null {
  if (!Number.isFinite(milliseconds) || milliseconds < 1_000 || milliseconds > 86_400_000) {
    return null;
  }
  const seconds = Math.round(milliseconds / 1_000);
  if (Math.abs(milliseconds - seconds * 1_000) > 50) {
    return null;
  }
  if (seconds >= 60 && seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `${minutes}-minute`;
  }
  return `${seconds}-second`;
}

function extractSetTimeoutDuration(script: string): string | null {
  const match = /\bsetTimeout\s*\([\s\S]+,\s*(\d{3,})\s*\)/i.exec(script);
  const milliseconds = match?.[1] ? Number.parseInt(match[1], 10) : Number.NaN;
  return formatInlineScriptDuration(milliseconds);
}

function nodeInlineScriptIntentLabel(command: string): string | null {
  const script = nodeInlineScriptBody(command);
  if (!script) {
    return null;
  }

  const duration = extractSetTimeoutDuration(script);
  if (!duration) {
    return null;
  }

  const hasInterval = /\bsetInterval\s*\(/i.test(script);
  const hasConsoleLog = /\bconsole\.log\s*\(/i.test(script);
  const incrementsCounter = /(?:\+\+\s*[$A-Z_a-z][$\w]*|[$A-Z_a-z][$\w]*\s*\+\+)/.test(script);
  if (hasInterval && hasConsoleLog && incrementsCounter) {
    return `${duration} Node counter`;
  }
  if (hasInterval && hasConsoleLog) {
    return `${duration} Node log loop`;
  }
  return `${duration} Node timer`;
}

export function backgroundRunCommandsMatch(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  const leftFingerprint = commandFingerprint(left);
  const rightFingerprint = commandFingerprint(right);
  if (!leftFingerprint || !rightFingerprint) {
    return false;
  }
  if (leftFingerprint === rightFingerprint) {
    return true;
  }

  const leftPrefix = leftFingerprint.endsWith("...")
    ? leftFingerprint.slice(0, -3).trimEnd()
    : leftFingerprint;
  const rightPrefix = rightFingerprint.endsWith("...")
    ? rightFingerprint.slice(0, -3).trimEnd()
    : rightFingerprint;
  if (leftPrefix.length < 48 || rightPrefix.length < 48) {
    return false;
  }
  return leftPrefix.startsWith(rightPrefix) || rightPrefix.startsWith(leftPrefix);
}

export function backgroundRunIntentLabelFromCommand(
  command: string | null | undefined,
): string | null {
  const normalized = normalizeBackgroundRunCommand(command);
  if (!normalized) {
    return null;
  }

  const lower = normalized.toLowerCase();
  if (/^node\s+-e(?:\s|$)/.test(lower)) {
    return nodeInlineScriptIntentLabel(normalized) ?? "Node inline script";
  }
  if (/^node\s+--eval(?:\s|$)/.test(lower)) {
    return nodeInlineScriptIntentLabel(normalized) ?? "Node inline script";
  }
  if (/^(?:python|python3|py)\s+-c(?:\s|$)/.test(lower)) {
    return "Python inline script";
  }
  if (/^ruby\s+-e(?:\s|$)/.test(lower)) {
    return "Ruby inline script";
  }
  if (/^deno\s+eval(?:\s|$)/.test(lower)) {
    return "Deno inline script";
  }

  const scriptMatch = /^(npm|pnpm|yarn|bun|vp)\s+(run\s+)?([@.\w:/-]+)/i.exec(normalized);
  if (scriptMatch?.[1] && scriptMatch[3]) {
    const runner = scriptMatch[1];
    const run = scriptMatch[2] ?? "";
    const script = scriptMatch[3];
    return `${runner} ${run}${script}`.trim();
  }

  if (/\bvite\b/i.test(normalized) && /\bdev\b/i.test(normalized)) {
    return "Vite dev server";
  }

  if (normalized.length <= 54) {
    return normalized;
  }

  const executable = normalized.split(/\s+/, 1)[0];
  return executable ? `${executable} command` : null;
}

/**
 * The provider-tracked run a detected process stands in for: the same
 * process, else the same page, else the same command. The detected row
 * replaces it in the list, so it carries that run's name and output file
 * forward. The surest match wins: two runs can share a command (two dev
 * servers) but never a process.
 */
export function matchDetectedProviderRun(input: {
  readonly command: string | null | undefined;
  readonly urls?: ReadonlyArray<string> | undefined;
  readonly pid?: number | null | undefined;
  readonly providerBackgroundRuns: ReadonlyArray<ProviderBackgroundRunState>;
}): ProviderBackgroundRunState | null {
  const { pid, providerBackgroundRuns: runs } = input;
  const urls = input.urls ?? [];
  return (
    (pid != null ? runs.find((run) => run.pids.includes(pid)) : undefined) ??
    runs.find((run) => urls.some((url) => run.urls.includes(url))) ??
    runs.find(
      (run) =>
        backgroundRunCommandsMatch(run.command, input.command) ||
        run.commandHints.some((hint) => backgroundRunCommandsMatch(hint, input.command)),
    ) ??
    null
  );
}

export function deriveDetectedBackgroundRunLabel(input: {
  readonly command: string | null | undefined;
  readonly port: number | null;
  readonly urls?: ReadonlyArray<string> | undefined;
  readonly pid?: number | null | undefined;
  readonly providerBackgroundRuns: ReadonlyArray<ProviderBackgroundRunState>;
}): string {
  const matchedProviderRun = matchDetectedProviderRun(input);
  if (matchedProviderRun) {
    return matchedProviderRun.label;
  }

  const commandLabel = backgroundRunIntentLabelFromCommand(input.command);
  if (commandLabel) {
    return commandLabel;
  }

  return input.port === null ? "Agent background process" : "Local preview";
}

export function filterUnresolvedProviderBackgroundRuns<
  T extends ProviderBackgroundRunState,
>(input: {
  providerBackgroundRuns: ReadonlyArray<T>;
  detectedBackgroundRuns: ReadonlyArray<DetectedBackgroundRunState>;
}): T[] {
  const detectedUrlSet = new Set(input.detectedBackgroundRuns.flatMap((run) => run.urls));
  const detectedPidSet = new Set(input.detectedBackgroundRuns.flatMap((run) => run.pids ?? []));
  const detectedCommandSet = new Set(
    input.detectedBackgroundRuns
      .map((run) => commandFingerprint(run.command))
      .filter((command): command is string => command !== null),
  );
  const detectedCommands = input.detectedBackgroundRuns
    .map((run) => run.command)
    .filter((command): command is string => Boolean(command));
  return input.providerBackgroundRuns.filter((run) => {
    if (run.urls.length > 0) {
      return !run.urls.every((url) => detectedUrlSet.has(url));
    }
    if (run.pids.length > 0) {
      return !run.pids.every((pid) => detectedPidSet.has(pid));
    }
    const runCommand = commandFingerprint(run.command);
    if (runCommand && detectedCommandSet.has(runCommand)) {
      return false;
    }
    if (run.commandHints.some((hint) => detectedCommandSet.has(commandFingerprint(hint) ?? ""))) {
      return false;
    }
    if (
      detectedCommands.some(
        (detectedCommand) =>
          backgroundRunCommandsMatch(run.command, detectedCommand) ||
          run.commandHints.some((hint) => backgroundRunCommandsMatch(hint, detectedCommand)),
      )
    ) {
      return false;
    }
    return true;
  });
}

function asBackgroundRunRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function asBackgroundRunString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function rawCommandFromBackgroundPayload(payload: Record<string, unknown>): string | null {
  const command =
    asBackgroundRunString(payload.command) ??
    asBackgroundRunString(payload.cmd) ??
    asBackgroundRunString(payload.shellCommand) ??
    asBackgroundRunString(payload.commandLine);
  if (command) {
    return command;
  }

  const toolInput = asBackgroundRunRecord(payload.toolInput);
  return toolInput
    ? (asBackgroundRunString(toolInput.command) ??
        asBackgroundRunString(toolInput.cmd) ??
        asBackgroundRunString(toolInput.shellCommand) ??
        asBackgroundRunString(toolInput.commandLine))
    : null;
}

function addCommandHintVariants(hints: string[], command: string | null): void {
  if (!command) {
    return;
  }
  if (!hints.includes(command)) {
    hints.push(command);
  }
  const normalized = normalizeTerminalActivityCommand(command);
  if (normalized && !hints.includes(normalized)) {
    hints.push(normalized);
  }
}

function commandHintsFromToolActivity(activity: OrchestrationThreadActivity): string[] {
  if (
    activity.kind !== "tool.started" &&
    activity.kind !== "tool.updated" &&
    activity.kind !== "tool.completed"
  ) {
    return [];
  }

  const payload = asBackgroundRunRecord(activity.payload);
  const data = asBackgroundRunRecord(payload?.data);
  const item = asBackgroundRunRecord(data?.item);
  const input =
    asBackgroundRunRecord(data?.input) ??
    asBackgroundRunRecord(item?.input) ??
    asBackgroundRunRecord(item?.arguments) ??
    asBackgroundRunRecord(data?.arguments);
  const itemType =
    asBackgroundRunString(payload?.itemType) ?? asBackgroundRunString(data?.itemType);
  const title = asBackgroundRunString(payload?.title ?? data?.title);
  const toolName = asBackgroundRunString(data?.toolName ?? item?.toolName ?? item?.tool);
  const isCommandActivity =
    itemType === "command_execution" ||
    title?.toLowerCase() === "ran command" ||
    toolName?.toLowerCase() === "bash";
  if (!isCommandActivity) {
    return [];
  }

  const hints: string[] = [];
  addCommandHintVariants(hints, input ? rawCommandFromBackgroundPayload(input) : null);
  addCommandHintVariants(hints, item ? rawCommandFromBackgroundPayload(item) : null);
  addCommandHintVariants(hints, data ? rawCommandFromBackgroundPayload(data) : null);
  addCommandHintVariants(hints, payload ? rawCommandFromBackgroundPayload(payload) : null);
  if (itemType === "command_execution") {
    addCommandHintVariants(hints, asBackgroundRunString(payload?.detail));
  }
  return hints.slice(0, 4);
}

function normalizedToolActivityStatus(
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown> | null,
): "running" | "completed" | "failed" | null {
  const data = asBackgroundRunRecord(payload?.data);
  const item = asBackgroundRunRecord(data?.item);
  const status =
    asBackgroundRunString(payload?.status) ??
    asBackgroundRunString(data?.status) ??
    asBackgroundRunString(item?.status);
  const normalized = status?.toLowerCase().replace(/[_\s-]+/g, "");
  if (normalized) {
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
  }
  if (activity.kind === "tool.completed") {
    return activity.tone === "error" ? "failed" : "completed";
  }
  if (activity.kind === "tool.started" || activity.kind === "tool.updated") {
    return "running";
  }
  return null;
}

function commandToolActivityKey(
  activity: OrchestrationThreadActivity,
  payload: Record<string, unknown> | null,
  command: string | null,
): string | null {
  const data = asBackgroundRunRecord(payload?.data);
  const item = asBackgroundRunRecord(data?.item);
  const explicitKey =
    asBackgroundRunString(payload?.toolCallId) ??
    asBackgroundRunString(data?.toolCallId) ??
    asBackgroundRunString(payload?.itemId) ??
    asBackgroundRunString(data?.itemId) ??
    asBackgroundRunString(item?.id) ??
    asBackgroundRunString(data?.id);
  if (explicitKey) {
    return explicitKey;
  }

  const commandKey = commandFingerprint(command);
  if (activity.turnId !== null && commandKey) {
    return `${activity.turnId}:${commandKey}`;
  }
  return null;
}

function providerCommandRunFromToolActivity(
  activity: OrchestrationThreadActivity,
): { key: string; run: ProviderBackgroundRunState | null } | null {
  if (
    activity.kind !== "tool.started" &&
    activity.kind !== "tool.updated" &&
    activity.kind !== "tool.completed"
  ) {
    return null;
  }

  const payload = asBackgroundRunRecord(activity.payload);
  const data = asBackgroundRunRecord(payload?.data);
  const item = asBackgroundRunRecord(data?.item);
  const itemType =
    asBackgroundRunString(payload?.itemType) ?? asBackgroundRunString(data?.itemType);
  const title = asBackgroundRunString(payload?.title ?? data?.title);
  const toolName = asBackgroundRunString(data?.toolName ?? item?.toolName ?? item?.tool);
  const commandHints = commandHintsFromToolActivity(activity);
  const isCommandActivity =
    itemType === "command_execution" ||
    title?.toLowerCase() === "ran command" ||
    toolName?.toLowerCase() === "bash" ||
    commandHints.length > 0;
  if (!isCommandActivity) {
    return null;
  }

  const commandHint = commandHints[0] ?? null;
  const command = commandHint
    ? (normalizeTerminalActivityCommand(commandHint) ?? commandHint)
    : null;
  const key = commandToolActivityKey(activity, payload, command);
  if (!key) {
    return null;
  }

  const status = normalizedToolActivityStatus(activity, payload);
  if (status === "completed" || status === "failed") {
    return { key, run: null };
  }
  if (!command) {
    return null;
  }

  const detailText =
    title && title.toLowerCase() !== "ran command"
      ? title
      : (asBackgroundRunString(payload?.summary ?? data?.summary) ?? "Command tool");

  return {
    key,
    run: {
      id: `provider:command:${key}`,
      source: "provider",
      providerKind: "command",
      label: backgroundRunIntentLabelFromCommand(command) ?? "Agent command",
      command,
      detail: detailText,
      statusLabel: "Running",
      urls: [
        ...new Set([
          ...extractLocalPreviewUrls(command),
          ...extractLocalPreviewUrls(asBackgroundRunString(payload?.detail)),
        ]),
      ],
      pids: [],
      commandHints,
      startedAt: activity.createdAt,
      outputFile: null,
      described: true,
    },
  };
}

interface BackgroundTaskActivityScope {
  readonly turnIds: ReadonlySet<string>;
  readonly minSequence: number | null;
  readonly maxSequence: number | null;
}

function activityMatchesBackgroundTaskScope(
  activity: OrchestrationThreadActivity,
  scope: BackgroundTaskActivityScope,
): boolean {
  if (scope.turnIds.size > 0) {
    return activity.turnId !== null && scope.turnIds.has(String(activity.turnId));
  }
  if (activity.sequence === undefined || scope.minSequence === null || scope.maxSequence === null) {
    return false;
  }
  return activity.sequence >= scope.minSequence - 8 && activity.sequence <= scope.maxSequence + 8;
}

function collectCommandActivityHints(input: {
  activities: ReadonlyArray<OrchestrationThreadActivity>;
  scope: BackgroundTaskActivityScope;
}): string[] {
  const hints: string[] = [];
  for (const activity of input.activities.toSorted(compareActivitiesByOrder).toReversed()) {
    if (!activityMatchesBackgroundTaskScope(activity, input.scope)) {
      continue;
    }
    for (const hint of commandHintsFromToolActivity(activity)) {
      if (!hints.includes(hint)) {
        hints.push(hint);
      }
      if (hints.length >= 8) {
        return hints;
      }
    }
  }
  return hints;
}

function humanizeTaskType(taskType: string | null): string | null {
  if (!taskType) {
    return null;
  }
  return taskType
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join(" ");
}

function extractLocalPreviewUrls(text: string | null): string[] {
  if (!text) {
    return [];
  }
  const matches = text.match(
    /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?[^\s`<>)\]}]*/gi,
  );
  if (!matches) {
    return [];
  }
  return [...new Set(matches.map((url) => url.replace(/[.,;:]+$/, "")))];
}

function extractBackgroundCommandHints(text: string | null): string[] {
  if (!text) {
    return [];
  }
  const normalized = text.trim().replace(/\s+/g, " ");
  if (normalized.length === 0) {
    return [];
  }
  const hasBackgroundCommandSignal =
    /\bStart-Process\b/i.test(text) ||
    /\bTHREADLINES_PORT_OFFSET\b/i.test(text) ||
    /\bthreadlines-activity-preview-\d+\b/i.test(text) ||
    /\bscripts[\\/]+dev-runner\.ts\b/i.test(text) ||
    /\b(?:node|bun|npm|pnpm|yarn|vp)\b.{0,120}\bdev\b/i.test(text);
  if (!hasBackgroundCommandSignal) {
    return [];
  }
  return [normalized.length <= 600 ? normalized : normalized.slice(0, 600)];
}

function extractBackgroundPidHints(text: string | null): number[] {
  if (!text) {
    return [];
  }
  if (!/\b(?:background|running|started|active|live|process|pid|stop)\b/i.test(text)) {
    return [];
  }

  const pids = new Set<number>();
  const patterns = [/\bPID\s*[:=]?\s*(\d{1,10})\b/gi, /\bProcessId\s*[:=]?\s*(\d{1,10})\b/gi];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const pidText = match[1];
      const pid = pidText ? Number.parseInt(pidText, 10) : Number.NaN;
      // pid 1 is init/launchd; prose discussing orphaned processes mentions
      // it constantly and it can never be an agent background run.
      if (Number.isInteger(pid) && pid > 1) {
        pids.add(pid);
      }
    }
  }
  return [...pids].slice(0, 8);
}

function collectBackgroundCommandHintsFromPayload(value: unknown, limit = 8): string[] {
  const hints: string[] = [];
  const visit = (next: unknown, depth: number) => {
    if (hints.length >= limit || depth > 4) {
      return;
    }
    if (typeof next === "string") {
      for (const hint of extractBackgroundCommandHints(next)) {
        if (!hints.includes(hint)) {
          hints.push(hint);
        }
        if (hints.length >= limit) return;
      }
      return;
    }
    if (Array.isArray(next)) {
      for (const item of next) {
        visit(item, depth + 1);
        if (hints.length >= limit) return;
      }
      return;
    }
    if (next && typeof next === "object") {
      for (const item of Object.values(next as Record<string, unknown>)) {
        visit(item, depth + 1);
        if (hints.length >= limit) return;
      }
    }
  };
  visit(value, 0);
  return hints;
}

function collectBackgroundPidHintsFromPayload(value: unknown, limit = 8): number[] {
  const pids: number[] = [];
  const visit = (next: unknown, depth: number) => {
    if (pids.length >= limit || depth > 4) {
      return;
    }
    if (typeof next === "string") {
      for (const pid of extractBackgroundPidHints(next)) {
        if (!pids.includes(pid)) {
          pids.push(pid);
        }
        if (pids.length >= limit) return;
      }
      return;
    }
    if (Array.isArray(next)) {
      for (const item of next) {
        visit(item, depth + 1);
        if (pids.length >= limit) return;
      }
      return;
    }
    if (next && typeof next === "object") {
      for (const item of Object.values(next as Record<string, unknown>)) {
        visit(item, depth + 1);
        if (pids.length >= limit) return;
      }
    }
  };
  visit(value, 0);
  return pids;
}

function compareActivitiesByOrder(
  left: OrchestrationThreadActivity,
  right: OrchestrationThreadActivity,
): number {
  if (left.sequence !== undefined && right.sequence !== undefined) {
    return left.sequence - right.sequence;
  }
  const createdAtComparison = left.createdAt.localeCompare(right.createdAt);
  return createdAtComparison === 0 ? left.id.localeCompare(right.id) : createdAtComparison;
}

interface ActivityBackgroundRunsCore {
  readonly baseSnapshot: ProviderBackgroundRunsResult;
  readonly knownUrls: ReadonlySet<string>;
  readonly knownPids: ReadonlySet<number>;
  readonly baseCommandHints: ReadonlyArray<string>;
}

function deriveActivityBackgroundRunsCore(input: {
  activities: ReadonlyArray<OrchestrationThreadActivity>;
  pendingBackgroundTaskCount: number;
  activeSubagentCount?: number | undefined;
  activeCommandTurnId?: TurnId | null | undefined;
  subagentSpawnCallIds?: ReadonlySet<string> | undefined;
  awaitedTasks?: ReadonlyArray<OrchestrationAwaitedBackgroundTask> | undefined;
  workflowRuns?: ReadonlyArray<Pick<OrchestrationWorkflowRun, "taskId" | "status">> | undefined;
}): ActivityBackgroundRunsCore {
  const activeRunsByTaskId = new Map<string, ProviderBackgroundRunState>();
  const activeCommandDetectionRunsByKey = new Map<string, ProviderBackgroundRunState>();
  const suppressedSubagentTaskIds = new Set<string>();
  const promotedToolUseIdByTaskId = new Map<string, string>();
  const activeTaskScopesByTaskId = new Map<
    string,
    {
      turnIds: Set<string>;
      minSequence: number | null;
      maxSequence: number | null;
    }
  >();

  const toolCallStartedAtById = new Map<string, string>();
  const outputFileByToolCallId = new Map<string, string>();
  const toolUseIdByTaskId = new Map<string, string>();
  const stoppableTaskIds = new Set<string>();
  // A workflow with a run card shows its progress and its own Stop there, so
  // its task gets no row. One without a card (its driver never reported the
  // run) keeps the row and the row's Stop.
  const cardedWorkflowTaskIds = new Set(
    (input.workflowRuns ?? []).flatMap((run) => (run.status === "running" ? [run.taskId] : [])),
  );
  // The carded tasks this session counts as pending. A room keeps every
  // agent's runs, but the count is only the session holder's.
  const countedCardedTaskIds = new Set<string>();
  // Commands and workflows, by the type their start named or the kind the
  // session lists: progress events omit both, and must not turn one into an
  // agent by its wording.
  const definitelyNotAgentTaskIds = new Set<string>(
    (input.awaitedTasks ?? []).flatMap((task) =>
      task.taskId !== undefined && (task.kind === "command" || task.kind === "workflow")
        ? [task.taskId]
        : [],
    ),
  );

  for (const activity of [...input.activities].toSorted(compareActivitiesByOrder)) {
    const payload = asBackgroundRunRecord(activity.payload);
    const toolCallId = activity.kind.startsWith("tool.")
      ? (asBackgroundRunString(payload?.toolCallId) ??
        asBackgroundRunString(asBackgroundRunRecord(payload?.data)?.toolCallId))
      : null;
    if (toolCallId) {
      if (!toolCallStartedAtById.has(toolCallId)) {
        toolCallStartedAtById.set(toolCallId, activity.createdAt);
      }
      const outputFile =
        backgroundOutputFileFromText(asBackgroundRunString(payload?.detail)) ??
        backgroundOutputFileFromText(
          asBackgroundRunString(asBackgroundRunRecord(payload?.data)?.result),
        );
      if (outputFile) {
        outputFileByToolCallId.set(toolCallId, outputFile);
      }
    }
    const commandActivityRun =
      input.activeCommandTurnId !== null &&
      input.activeCommandTurnId !== undefined &&
      activity.turnId === input.activeCommandTurnId
        ? providerCommandRunFromToolActivity(activity)
        : null;
    if (commandActivityRun) {
      if (commandActivityRun.run) {
        activeCommandDetectionRunsByKey.set(commandActivityRun.key, commandActivityRun.run);
      } else {
        activeCommandDetectionRunsByKey.delete(commandActivityRun.key);
      }
    }

    const taskId = asBackgroundRunString(payload?.taskId);
    if (!payload || !taskId) {
      continue;
    }

    if (activity.kind === "task.completed") {
      activeRunsByTaskId.delete(taskId);
      suppressedSubagentTaskIds.delete(taskId);
      promotedToolUseIdByTaskId.delete(taskId);
      activeTaskScopesByTaskId.delete(taskId);
      stoppableTaskIds.delete(taskId);
      countedCardedTaskIds.delete(taskId);
      continue;
    }

    if (activity.kind !== "task.started" && activity.kind !== "task.progress") {
      continue;
    }
    // Codex checking whether a command is safe to approve: a step of the
    // turn, not something left running.
    if (asBackgroundRunString(payload.taskType) === "approval-review") {
      continue;
    }
    if (cardedWorkflowTaskIds.has(taskId)) {
      countedCardedTaskIds.add(taskId);
      continue;
    }
    if (payload.stoppable === true) {
      stoppableTaskIds.add(taskId);
    }
    if (isDefinitelyNotAgentTaskType(asBackgroundRunString(payload.taskType))) {
      definitelyNotAgentTaskIds.add(taskId);
    }

    // Suppression is sticky per task: progress activities carry less context
    // than the task.started that classified it (no taskType), so re-evaluating
    // them would resurface an already-classified subagent task as a run.
    if (suppressedSubagentTaskIds.has(taskId)) {
      continue;
    }
    const taskScope = activeTaskScopesByTaskId.get(taskId) ?? {
      turnIds: new Set<string>(),
      minSequence: null,
      maxSequence: null,
    };
    if (activity.turnId !== null) {
      taskScope.turnIds.add(String(activity.turnId));
    }
    if (activity.sequence !== undefined) {
      taskScope.minSequence =
        taskScope.minSequence === null
          ? activity.sequence
          : Math.min(taskScope.minSequence, activity.sequence);
      taskScope.maxSequence =
        taskScope.maxSequence === null
          ? activity.sequence
          : Math.max(taskScope.maxSequence, activity.sequence);
    }
    activeTaskScopesByTaskId.set(taskId, taskScope);

    // A task launched by a tool call the thread already tracks as a subagent
    // is that agent's own work. Sticky per task, because a progress activity
    // may omit the tool_use id the start edge carried.
    const promotedToolUseId = asBackgroundRunString(payload?.toolUseId);
    if (promotedToolUseId && input.subagentSpawnCallIds?.has(promotedToolUseId)) {
      promotedToolUseIdByTaskId.set(taskId, promotedToolUseId);
    }
    if (promotedToolUseId && !toolUseIdByTaskId.has(taskId)) {
      toolUseIdByTaskId.set(taskId, promotedToolUseId);
    }

    const previous = activeRunsByTaskId.get(taskId);
    const description = asBackgroundRunString(payload?.description);
    const detail =
      asBackgroundRunString(payload?.detail) ??
      asBackgroundRunString(payload?.summary) ??
      previous?.detail ??
      null;
    const taskType = asBackgroundRunString(payload?.taskType);
    const rawCommand = rawCommandFromBackgroundPayload(payload);
    const command = rawCommand
      ? (normalizeTerminalActivityCommand(rawCommand) ?? rawCommand)
      : (previous?.command ?? null);
    const commandHintsFromPayload: string[] = [];
    if (rawCommand) {
      commandHintsFromPayload.push(rawCommand);
    }
    if (command && command !== rawCommand) {
      commandHintsFromPayload.push(command);
    }
    const urls = [...new Set([...(previous?.urls ?? []), ...extractLocalPreviewUrls(detail)])];
    const commandHints = [
      ...new Set([
        ...(previous?.commandHints ?? []),
        ...commandHintsFromPayload,
        ...extractBackgroundCommandHints(activity.summary),
        ...extractBackgroundCommandHints(detail),
        ...collectBackgroundCommandHintsFromPayload(payload),
      ]),
    ].slice(0, 8);
    const pids = [
      ...new Set([
        ...(previous?.pids ?? []),
        ...extractBackgroundPidHints(activity.summary),
        ...extractBackgroundPidHints(detail),
        ...collectBackgroundPidHintsFromPayload(payload),
      ]),
    ].slice(0, 8);
    if (
      !definitelyNotAgentTaskIds.has(taskId) &&
      isSubagentProviderTask({
        payload,
        activitySummary: activity.summary,
        urls,
        pids,
        commandHints,
        activeSubagentCount: input.activeSubagentCount ?? 0,
      })
    ) {
      activeRunsByTaskId.delete(taskId);
      suppressedSubagentTaskIds.add(taskId);
      activeTaskScopesByTaskId.delete(taskId);
      continue;
    }

    const describedLabel =
      description ??
      detail ??
      (taskType ? `${humanizeTaskType(taskType) ?? taskType} task` : null) ??
      (previous?.described ? previous.label : null);

    activeRunsByTaskId.set(taskId, {
      id: `provider:${taskId}`,
      source: "provider",
      providerKind: "task",
      label: describedLabel ?? "Background task",
      command,
      detail: taskType
        ? `${humanizeTaskType(taskType) ?? taskType} task`
        : describedLabel
          ? (previous?.detail ?? "Provider-managed")
          : UNDESCRIBED_TASK_DETAIL,
      statusLabel: "Running",
      urls,
      pids,
      commandHints,
      startedAt: previous?.startedAt ?? activity.createdAt,
      outputFile: null,
      described: describedLabel !== null,
      ...(stoppableTaskIds.has(taskId) ? { providerTaskId: taskId } : {}),
    });
  }

  // A task launched by a tool call started when that call did, and Claude's
  // reply to the call names the file the output goes to.
  for (const [taskId, run] of activeRunsByTaskId) {
    const toolUseId = toolUseIdByTaskId.get(taskId);
    if (!toolUseId) continue;
    const toolStartedAt = toolCallStartedAtById.get(toolUseId);
    activeRunsByTaskId.set(taskId, {
      ...run,
      startedAt:
        toolStartedAt && (!run.startedAt || Date.parse(toolStartedAt) < Date.parse(run.startedAt))
          ? toolStartedAt
          : run.startedAt,
      outputFile: outputFileByToolCallId.get(toolUseId) ?? null,
    });
  }

  const activeTaskScopes = [...activeTaskScopesByTaskId.values()];
  const commandActivityHints =
    activeRunsByTaskId.size === 1
      ? collectCommandActivityHints({
          activities: input.activities,
          scope: {
            turnIds: new Set(activeTaskScopes.flatMap((scope) => [...scope.turnIds])),
            minSequence:
              activeTaskScopes
                .map((scope) => scope.minSequence)
                .filter((sequence): sequence is number => sequence !== null)
                .toSorted((left, right) => left - right)[0] ?? null,
            maxSequence:
              activeTaskScopes
                .map((scope) => scope.maxSequence)
                .filter((sequence): sequence is number => sequence !== null)
                .toSorted((left, right) => right - left)[0] ?? null,
          },
        })
      : [];

  let runs = [...activeRunsByTaskId.values()];
  const singleRun = runs.length === 1 ? runs[0] : undefined;
  if (singleRun && !singleRun.command && commandActivityHints.length > 0) {
    runs = [
      {
        ...singleRun,
        command: commandActivityHints[0] ?? null,
        commandHints: [...new Set([...singleRun.commandHints, ...commandActivityHints])].slice(
          0,
          8,
        ),
      },
    ];
  }
  // Split out the runs the agents panel is already showing as subagent rows.
  // They stay in the detection seeds below — the subagent row's stop arm goes
  // through the same pid/command resolution a run row's does.
  const promotedSubagentRuns = new Map<string, ProviderBackgroundRunState>();
  const promotedRunIdsByToolUseId = new Map(
    [...promotedToolUseIdByTaskId].map(([taskId, toolUseId]) => [`provider:${taskId}`, toolUseId]),
  );
  const taskBackedRuns = runs.filter((run) => {
    const toolUseId = promotedRunIdsByToolUseId.get(run.id);
    if (toolUseId === undefined) {
      return true;
    }
    promotedSubagentRuns.set(toolUseId, run);
    return false;
  });
  const commandDetectionRuns = [...activeCommandDetectionRunsByKey.values()].filter(
    (commandRun) =>
      !taskBackedRuns.some(
        (taskRun) =>
          backgroundRunCommandsMatch(taskRun.command, commandRun.command) ||
          taskRun.commandHints.some((hint) => backgroundRunCommandsMatch(hint, commandRun.command)),
      ),
  );
  runs = taskBackedRuns;
  const stoppableSubagentTasks = new Map<string, string | null>();
  for (const taskId of suppressedSubagentTaskIds) {
    if (stoppableTaskIds.has(taskId)) {
      stoppableSubagentTasks.set(taskId, toolUseIdByTaskId.get(taskId) ?? null);
    }
  }
  // What the session still lists but the recent activities no longer show.
  const promotedTaskIds = new Set(promotedToolUseIdByTaskId.keys());
  for (const task of input.awaitedTasks ?? []) {
    const taskId = task.taskId;
    if (taskId !== undefined && cardedWorkflowTaskIds.has(taskId)) {
      countedCardedTaskIds.add(taskId);
      continue;
    }
    if (
      taskId === undefined ||
      activeRunsByTaskId.has(taskId) ||
      suppressedSubagentTaskIds.has(taskId) ||
      promotedTaskIds.has(taskId)
    ) {
      continue;
    }
    if (task.kind === "agent") {
      if (task.stoppable === true) stoppableSubagentTasks.set(taskId, task.toolUseId ?? null);
      continue;
    }
    runs.push({
      id: `provider:${taskId}`,
      source: "provider",
      providerKind: "task",
      label: task.description ?? "Background task",
      command: null,
      detail: task.description ? "Provider-managed" : UNDESCRIBED_TASK_DETAIL,
      statusLabel: "Running",
      urls: [],
      pids: [],
      commandHints: [],
      startedAt: null,
      outputFile: null,
      described: task.description !== undefined,
      ...(task.stoppable === true ? { providerTaskId: taskId } : {}),
    });
  }
  const hiddenSubagentTaskCount = Math.max(
    suppressedSubagentTaskIds.size + promotedSubagentRuns.size,
    input.activeSubagentCount ?? 0,
  );
  const missingProviderCount = Math.max(
    0,
    input.pendingBackgroundTaskCount -
      runs.length -
      hiddenSubagentTaskCount -
      countedCardedTaskIds.size,
  );
  for (let index = 0; index < missingProviderCount; index += 1) {
    runs.push({
      id: `provider:unknown:${index + 1}`,
      source: "provider",
      providerKind: "task",
      label: missingProviderCount === 1 ? "Background task" : `Background task ${index + 1}`,
      command: null,
      detail: UNDESCRIBED_TASK_DETAIL,
      statusLabel: "Tracked",
      urls: [],
      pids: [],
      commandHints: [],
      startedAt: null,
      outputFile: null,
      described: false,
    });
  }

  const seededRuns = [...runs, ...promotedSubagentRuns.values()];
  const knownUrls = new Set([
    ...seededRuns.flatMap((run) => run.urls),
    ...commandDetectionRuns.flatMap((run) => run.urls),
  ]);
  const knownPids = new Set([
    ...seededRuns.flatMap((run) => run.pids),
    ...commandDetectionRuns.flatMap((run) => run.pids),
  ]);
  const baseCommandHints = [
    ...new Set([
      ...seededRuns.flatMap((run) => run.commandHints),
      ...commandDetectionRuns.flatMap((run) => run.commandHints),
      ...(seededRuns.length > 0 ? commandActivityHints : []),
    ]),
  ];
  const baseSnapshot: ProviderBackgroundRunsResult = {
    runs,
    promotedSubagentRuns,
    stoppableSubagentTasks,
    detectionSeeds: {
      urls: [...knownUrls],
      pids: [...knownPids],
      commandHints: baseCommandHints,
    },
  };
  return { baseSnapshot, knownUrls, knownPids, baseCommandHints };
}

// A streamed reply replaces one message. Keep the result of scanning each
// unchanged message so a chat with no preview only scans the new text.
const mentionsBackgroundRun = keyedMemo(
  (message: ChatMessage) =>
    (/\b(localhost|127\.0\.0\.1|\[::1\])\b/i.test(message.text) &&
      /\b(started|running|preview|server|localhost)\b/i.test(message.text)) ||
    extractBackgroundPidHints(message.text).length > 0,
);

function applyMessageBackgroundRunSeeds(
  core: ActivityBackgroundRunsCore,
  messages: ReadonlyArray<ChatMessage>,
): ProviderBackgroundRunsResult {
  // Mine the latest assistant message for localhost URLs and PIDs the provider
  // runs did not already surface. These only seed server-side detection: a
  // confirmed listener is promoted to a stoppable `detected` run elsewhere. We
  // deliberately never render the mention itself, because an unverified
  // localhost reference in prose is not a live background process.
  let previewMessage: ChatMessage | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "assistant" && mentionsBackgroundRun(message)) {
      previewMessage = message;
      break;
    }
  }
  if (!previewMessage) {
    return core.baseSnapshot;
  }
  const mentionedUrls = extractLocalPreviewUrls(previewMessage.text).filter(
    (url) => !core.knownUrls.has(url),
  );
  const mentionedPids = extractBackgroundPidHints(previewMessage.text).filter(
    (pid) => !core.knownPids.has(pid),
  );
  if (mentionedUrls.length === 0 && mentionedPids.length === 0) {
    return core.baseSnapshot;
  }
  const mentionedCommandHints = extractBackgroundCommandHints(previewMessage.text);
  return {
    runs: core.baseSnapshot.runs,
    promotedSubagentRuns: core.baseSnapshot.promotedSubagentRuns,
    stoppableSubagentTasks: core.baseSnapshot.stoppableSubagentTasks,
    detectionSeeds: {
      urls: [...new Set([...core.knownUrls, ...mentionedUrls])],
      pids: [...new Set([...core.knownPids, ...mentionedPids])],
      commandHints: [...new Set([...core.baseCommandHints, ...mentionedCommandHints])],
    },
  };
}

export function deriveProviderBackgroundRuns(input: {
  activities: ReadonlyArray<OrchestrationThreadActivity>;
  messages: ReadonlyArray<ChatMessage>;
  pendingBackgroundTaskCount: number;
  activeSubagentCount?: number | undefined;
  activeCommandTurnId?: TurnId | null | undefined;
  /** Tool calls the thread already tracks as subagents, live or in history. A
   *  task launched by one of these is that agent, not a separate run. */
  subagentSpawnCallIds?: ReadonlySet<string> | undefined;
  /** The session's list of tasks the agent waits on. It outlives the recent
   *  activity window, so a quiet task whose start fell out keeps its row and
   *  its Stop. */
  awaitedTasks?: ReadonlyArray<OrchestrationAwaitedBackgroundTask> | undefined;
  /** The thread's workflow runs; a running one's task is shown by its card. */
  workflowRuns?: ReadonlyArray<Pick<OrchestrationWorkflowRun, "taskId" | "status">> | undefined;
}): ProviderBackgroundRunsResult {
  return applyMessageBackgroundRunSeeds(deriveActivityBackgroundRunsCore(input), input.messages);
}

/** Claude's task types for a command and a workflow, and OpenCode's renders: never an agent. */
const NOT_AGENT_TASK_TYPES = ["local_bash", "local_workflow", "image", "video"];
function isDefinitelyNotAgentTaskType(taskType: string | null): boolean {
  return taskType !== null && NOT_AGENT_TASK_TYPES.includes(taskType.toLowerCase());
}

function isSubagentProviderTask(input: {
  payload: Record<string, unknown>;
  activitySummary: string;
  urls: ReadonlyArray<string>;
  pids: ReadonlyArray<number>;
  commandHints: ReadonlyArray<string>;
  activeSubagentCount: number;
}): boolean {
  const taskType = asBackgroundRunString(input.payload.taskType);
  // Claude tags agent tasks explicitly (task_type "local_agent" or
  // "remote_agent", plus the subagent type when set); both are definitive and
  // independent of the heuristics below, which lose track once the spawn turn
  // is no longer the latest turn.
  if (taskType && ["local_agent", "remote_agent"].includes(taskType.toLowerCase())) {
    return true;
  }
  // Its commands and workflows are just as definitive the other way, and the
  // guess below would hide them whenever an agent happens to be running.
  if (isDefinitelyNotAgentTaskType(taskType)) {
    return false;
  }
  if (asBackgroundRunString(input.payload.subagentType) !== null) {
    return true;
  }
  const text = [
    taskType,
    asBackgroundRunString(input.payload.description),
    asBackgroundRunString(input.payload.detail),
    asBackgroundRunString(input.payload.summary),
    asBackgroundRunString(input.payload.lastToolName),
    input.activitySummary,
  ]
    .filter((part): part is string => part !== null)
    .join(" ")
    .toLowerCase();

  if (/\bsub[-\s]?agent\b/u.test(text) || /\bteammate\b/u.test(text)) {
    return true;
  }

  const normalizedTaskType = taskType?.toLowerCase() ?? "";
  const explicitBackgroundTask =
    /\bbackground\b/u.test(normalizedTaskType) ||
    /\bpreview\b/u.test(normalizedTaskType) ||
    /\bserver\b/u.test(normalizedTaskType) ||
    /\bcommand\b/u.test(normalizedTaskType);
  if (explicitBackgroundTask || input.pids.length > 0) {
    return false;
  }

  return (
    input.activeSubagentCount > 0 &&
    input.urls.length === 0 &&
    input.commandHints.length === 0 &&
    normalizedTaskType.length > 0
  );
}

export {
  collectUserMessageBlobPreviewUrls,
  revokeBlobPreviewUrl,
  revokeUserMessagePreviewUrls,
} from "../optimisticThreadMessages";

export interface PullRequestDialogState {
  initialReference: string | null;
  key: number;
  /** The thread the checkout lands in, named up front so a worktree's setup
   *  script runs in the draft the user is taken to. */
  threadId: ThreadId;
}

// Chromium labels WebM files picked from disk as video even for audio-only recordings.
async function isAudioOnlyWebm(file: File): Promise<boolean> {
  const video = document.createElement("video");
  const url = URL.createObjectURL(file);
  try {
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 2000);
      const finish = (audioOnly: boolean) => {
        clearTimeout(timer);
        resolve(audioOnly);
      };
      video.addEventListener(
        "loadedmetadata",
        () => finish(video.videoWidth === 0 && video.videoHeight === 0),
        { once: true },
      );
      video.addEventListener("error", () => finish(false), { once: true });
      video.preload = "metadata";
      video.src = url;
    });
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

export async function readComposerAttachment(attachment: ComposerAttachment) {
  const { type, file, name, sizeBytes } = attachment;
  const audioWebm =
    type === "file" &&
    /\.webm$/iu.test(name) &&
    (attachment.mimeType === "video/webm" || attachment.mimeType === "application/octet-stream") &&
    (await isAudioOnlyWebm(file));
  const mimeType = audioWebm ? "audio/webm" : attachment.mimeType;
  const dataUrl = await readFileAsDataUrl(audioWebm ? file.slice(0, file.size, mimeType) : file);
  return { type, name, mimeType, sizeBytes, dataUrl };
}

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
        return;
      }
      reject(new Error("Could not read image data."));
    });
    reader.addEventListener("error", () => {
      reject(reader.error ?? new Error("Failed to read image."));
    });
    reader.readAsDataURL(file);
  });
}

/**
 * Takes the shape rather than the contract type: the browser preview captures
 * screenshots too, and it has no business inventing a `source` for an enum that
 * describes OS capture tools and that nothing here reads. `DesktopCapturedScreenshot`
 * still satisfies this.
 */
export function desktopCapturedScreenshotToFile(
  screenshot: Pick<DesktopCapturedScreenshot, "dataUrl" | "name" | "mimeType"> &
    Partial<DesktopCapturedScreenshot>,
): File | null {
  const commaIndex = screenshot.dataUrl.indexOf(",");
  if (commaIndex < 0) {
    return null;
  }

  const header = screenshot.dataUrl.slice(0, commaIndex).toLowerCase();
  if (!header.startsWith("data:image/png;") || !header.includes(";base64")) {
    return null;
  }

  try {
    const binary = atob(screenshot.dataUrl.slice(commaIndex + 1));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new File([bytes], screenshot.name || "screenshot.png", {
      type: screenshot.mimeType,
      lastModified: Date.parse(screenshot.capturedAt ?? "") || Date.now(),
    });
  } catch {
    return null;
  }
}

/** A new worktree needs a repository with a commit to start from. */
export function resolveSendEnvMode(input: {
  requestedEnvMode: DraftThreadEnvMode;
  isGitRepo: boolean;
  hasNoCommits: boolean;
}): DraftThreadEnvMode {
  return input.isGitRepo && !input.hasNoCommits ? input.requestedEnvMode : "local";
}

/**
 * Whether a thread's first work (a send, or a goal set on it) has to cut a
 * new worktree first: it asked for one and has none yet.
 */
export function firstWorkNeedsWorktree(input: {
  readonly isFirstWork: boolean;
  readonly envMode: DraftThreadEnvMode;
  readonly worktreePath: string | null;
}): boolean {
  return input.isFirstWork && input.envMode === "worktree" && !input.worktreePath;
}

/**
 * Whether a goal change saves the message box's pick on the thread first, so
 * the goal's work runs on it. Only a change that starts work does. An existing
 * goal takes a new model, effort or speed, but never another account: that
 * would hand the thread over and end the goal.
 */
export function goalSavesModelPick(input: {
  readonly hasGoal: boolean;
  readonly status: ThreadGoalStatus | undefined;
  readonly pickedInstanceId: ProviderInstanceId;
  /** The account the thread's own agent runs the existing goal on. */
  readonly goalInstanceId: ProviderInstanceId;
}): boolean {
  return (
    !input.hasGoal || (input.status === "active" && input.pickedInstanceId === input.goalInstanceId)
  );
}

/**
 * What a thread's first work (a send, or a goal set on it) takes to the
 * server: the thread to make while it is still a draft, and the worktree to
 * cut when it goes into a new one, with its setup script. The server makes
 * them before the work starts, so an agent never starts in the project folder
 * on a thread meant for a worktree. Undefined when there is nothing to make.
 */
/**
 * The guest marker for a thread made in `thread`'s worktree
 * (ThreadWorktreeOrigin `existing`): a draft pointed at a worktree made
 * outside Threadlines, or a thread that continues where a guest works. Empty
 * for a computer that predates worktree pickup, which would refuse it.
 */
export function existingWorktreeCreateFields(input: {
  readonly thread: Pick<Thread, "worktreePath" | "worktreeOrigin">;
  readonly supported: boolean;
}): { readonly worktreeOrigin?: { readonly kind: "existing" } } {
  return input.supported &&
    input.thread.worktreePath !== null &&
    (input.thread.worktreeOrigin ?? null) !== null
    ? { worktreeOrigin: { kind: "existing" } }
    : {};
}

export function buildThreadStartBootstrap(input: {
  readonly createThread: ThreadBootstrapCreateThread | null;
  readonly worktree: { readonly projectCwd: string; readonly baseBranch: string } | null;
}): ThreadStartBootstrap | undefined {
  if (input.createThread === null && input.worktree === null) {
    return undefined;
  }
  return {
    ...(input.createThread !== null ? { createThread: input.createThread } : {}),
    ...(input.worktree !== null
      ? {
          prepareWorktree: {
            projectCwd: input.worktree.projectCwd,
            baseBranch: input.worktree.baseBranch,
            branch: buildTemporaryWorktreeBranchName(),
          },
          runSetupScript: true,
        }
      : {}),
  };
}

export function cloneComposerAttachmentForRetry(
  attachment: ComposerAttachment,
): ComposerAttachment {
  if (
    attachment.type !== "image" ||
    typeof URL === "undefined" ||
    !attachment.previewUrl.startsWith("blob:")
  ) {
    return attachment;
  }
  try {
    return {
      ...attachment,
      previewUrl: URL.createObjectURL(attachment.file),
    };
  } catch {
    return attachment;
  }
}

export function deriveComposerSendState(options: {
  prompt: string;
  attachmentCount: number;
  terminalContexts: ReadonlyArray<TerminalContextDraft>;
  transcriptHighlightContexts?: ReadonlyArray<TranscriptHighlightContextDraft> | undefined;
  fileSelectionContextCount?: number | undefined;
  pickedElementContextCount?: number | undefined;
  drawingContextCount?: number | undefined;
}): {
  trimmedPrompt: string;
  sendableTerminalContexts: TerminalContextDraft[];
  sendableTranscriptHighlightContexts: ReadonlyArray<TranscriptHighlightContextDraft>;
  expiredTerminalContextCount: number;
  hasSendableContent: boolean;
} {
  const trimmedPrompt = stripInlineTerminalContextPlaceholders(options.prompt).trim();
  const sendableTerminalContexts = filterTerminalContextsWithText(options.terminalContexts);
  const sendableTranscriptHighlightContexts = options.transcriptHighlightContexts ?? [];
  const expiredTerminalContextCount =
    options.terminalContexts.length - sendableTerminalContexts.length;
  return {
    trimmedPrompt,
    sendableTerminalContexts,
    sendableTranscriptHighlightContexts,
    expiredTerminalContextCount,
    // Every kind of attached context counts: a picked element or a drawing is
    // a complete message by itself -- the annotation says where, the note says
    // what -- and demanding words on top of it makes people type "see above".
    hasSendableContent:
      peerDestinationPreview(trimmedPrompt, "").trim().length > 0 ||
      options.attachmentCount > 0 ||
      sendableTerminalContexts.length > 0 ||
      sendableTranscriptHighlightContexts.length > 0 ||
      (options.fileSelectionContextCount ?? 0) > 0 ||
      (options.pickedElementContextCount ?? 0) > 0 ||
      (options.drawingContextCount ?? 0) > 0,
  };
}

/**
 * A failed turn that signing in again would fix. `command` is the provider's
 * terminal sign-in, for the in-chat card that runs it; null when Threadlines
 * signs the provider in itself (Pi's guided sign-in, Antigravity's and Grok's
 * browser one, a community agent's) and only the composer's Sign in applies.
 */
export interface ProviderAuthReconnectPrompt {
  readonly provider: ProviderDriverKind;
  readonly command: string | null;
  readonly message: string;
}

export interface ProviderSendPreflightPrompt {
  readonly reason: "notInstalled" | "notAuthenticated";
  readonly provider: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly providerLabel: string;
  /** Whether Threadlines can run this provider's sign-in itself. */
  readonly canSignIn: boolean;
}

/**
 * Decides whether a send should be interrupted before it is dispatched.
 *
 * A signed-out CLI still accepts the turn and then burns half a minute of
 * reconnect attempts before surfacing a raw `401`, so when the snapshot we
 * already hold says the selected instance cannot serve the turn, we say so up
 * front. Provider snapshots go stale, so the hold is never final: the caller
 * offers a recheck that re-probes the provider and, on a clean answer, sends
 * the held turn through this same gate. An `available` verdict (which includes
 * an auth state we cannot judge) never interrupts anything.
 */
export function deriveProviderSendPreflight(input: {
  readonly instanceId: ProviderInstanceId | null | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
}): ProviderSendPreflightPrompt | null {
  const instanceId = input.instanceId;
  if (!instanceId) {
    return null;
  }

  const provider = input.providers.find((candidate) => candidate.instanceId === instanceId);
  if (!provider) {
    return null;
  }

  // Not checked yet: the placeholder can say "not installed" of an agent that
  // is (Codex), and holding the message would claim that. The send finds out.
  if (provider.statusReason === "provider_probe_pending") {
    return null;
  }

  const availability = getModelPickerProviderAvailability(provider);
  // A CLI that cannot start already has the composer's status notice, which
  // leads to the reinstall; holding the message would add nothing to do here.
  if (availability === "available" || availability === "cannotStart") {
    return null;
  }

  return {
    reason: availability,
    provider: provider.driver,
    instanceId: provider.instanceId,
    providerLabel: provider.displayName?.trim() || formatProviderDriverKindLabel(provider.driver),
    canSignIn: serverProviderCanSignIn(provider),
  };
}

type SwitchedThread = Pick<Thread, "messages" | "modelSelection" | "queuedFollowUps">;

/** Whether a message is a user message that had its turn, not one still waiting or cancelled before it. */
function hadItsTurn(thread: SwitchedThread) {
  const queued = new Set((thread.queuedFollowUps ?? []).map(({ messageId }) => messageId));
  return (message: ChatMessage) =>
    message.role === "user" &&
    message.requestOutcome !== "cancelled" &&
    !isTurnAside(message) &&
    !queued.has(message.id);
}

/** The latest message, once the chat has left the account which that message moved it to. */
function calledOffSwitch(thread: SwitchedThread): ChatMessage | undefined {
  // Another agent's message and a request still without an account carry no stamp of the chat's own agent.
  const counts = hadItsTurn(thread);
  const latest = thread.messages.findLast(
    (message) => message.imported !== true && message.agentModels?.primary && counts(message),
  );
  const stamp = latest?.agentModels?.primary;
  // Stop and Cancel give back the pick it left. A Retry can also go to that provider's other account.
  return stamp?.automaticSwitchFrom &&
    stamp.modelSelection.instanceId !== thread.modelSelection.instanceId
    ? latest
    : undefined;
}

/** `calledOffSwitch` for a move to a backup, which starts a session of its own. */
function calledOffMove(thread: SwitchedThread): ChatMessage | undefined {
  const message = calledOffSwitch(thread);
  return message?.agentModels?.primary?.automaticSwitchFromModel ? message : undefined;
}

/** The chat's own session, unless a move to a backup that was called off left it there unused. */
export function settledSession(
  thread: (SwitchedThread & Pick<Thread, "session" | "latestTurn">) | null | undefined,
): ThreadSession | null {
  const session = ownAgentSession(thread);
  const stamp = thread && calledOffMove(thread)?.agentModels?.primary;
  // A turn since the move means the backup took the message, so its session holds the chat.
  const unused =
    stamp &&
    session?.providerInstanceId === stamp.modelSelection.instanceId &&
    !turnSinceSwitch(stamp, thread.latestTurn);
  return unused ? null : session;
}

/** What a chat's draft last followed. */
export interface FollowedSwitches {
  readonly latestId: MessageId | undefined;
  /** The switch the chat had left again by then. */
  readonly calledOffId: MessageId | undefined;
}

/** A local Retry can move the same message again without changing its switch stamp. */
export interface PendingRetry {
  readonly messageId: MessageId;
  /** Follow successive accounts only while the last selection we saw or wrote is intact. */
  draft: ModelSelection;
  implicit?: boolean;
  progress: RetryProgress;
}

interface RetryProgress {
  readonly turnId: TurnId | undefined;
  readonly session: Thread["session"];
  /** First sight of the next session, until its active turn catches up. */
  readonly startupAt?: string | undefined;
  /** A confirmed failure can get its timestamp after the next account appears. */
  readonly confirmedThrough?: string | undefined;
  /** Startup still shows an earlier error, but its turn hasn't arrived yet. */
  readonly awaitingFailedTurn?: boolean | undefined;
  /** A usage limit can announce a switch before its failed turn arrives. */
  readonly pendingSwitch?: "waitingForTurn" | "turnSeen" | undefined;
}

/** Keep the last attempt separate from the one starting on the next account. */
function retryProgress(
  { latestTurn: turn, session }: Pick<Thread, "session" | "latestTurn">,
  prior: RetryProgress,
  pendingSwitch: boolean,
): RetryProgress | undefined {
  const previous = prior.session;
  if (previous && session && Date.parse(session.updatedAt) < Date.parse(previous.updatedAt)) {
    return prior;
  }

  const status = session?.orchestrationStatus;
  const starting = status === "starting" || status === "running";
  // Another account can start before the chat reports the switch. Its startup
  // has a new clock, but the previous failure may still be on its way.
  const progress: RetryProgress =
    starting &&
    prior.startupAt &&
    previous?.providerInstanceId &&
    session?.providerInstanceId &&
    previous.providerInstanceId !== session.providerInstanceId
      ? {
          ...prior,
          startupAt: undefined,
          confirmedThrough:
            prior.pendingSwitch === "turnSeen" ? prior.startupAt : prior.confirmedThrough,
          pendingSwitch: prior.pendingSwitch === "turnSeen" ? undefined : prior.pendingSwitch,
        }
      : prior;
  const settled = turn && turn.turnId !== progress.turnId && turn.state !== "running";
  if (pendingSwitch) {
    // The next account can hit its own limit before we see its turn running.
    const newLimit =
      progress.startupAt &&
      session?.lastErrorAt &&
      Date.parse(session.lastErrorAt) > Date.parse(progress.startupAt);
    // Replaying the same notice must not erase the start of the next attempt.
    if (!settled && progress.pendingSwitch === "turnSeen" && !newLimit) {
      return { ...progress, session };
    }
    return {
      session,
      turnId: settled ? turn.turnId : progress.turnId,
      pendingSwitch: settled ? "turnSeen" : "waitingForTurn",
    };
  }

  const ended = status === "error" || status === "interrupted" || status === "stopped";
  // A second Stop or untimed failure can look just like the first if we missed startup.
  // Replaying the original session leaves its timestamp unchanged.
  const newEnd =
    ended &&
    (status !== previous?.orchestrationStatus ||
      (session &&
        previous &&
        (status !== "error" || session.lastError?.trim()) &&
        session.lastErrorAt == null &&
        session.lastErrorDismissedAt == null &&
        Date.parse(session.updatedAt) > Date.parse(previous.updatedAt)));
  // A snapshot can skip the limit notice and show the next startup alongside
  // the previous failure. Its error can still be visible in the new session.
  // The session may already be running while the view still shows the previous turn.
  const startupAt = starting ? (progress.startupAt ?? session?.updatedAt) : undefined;
  const startupTime = status === "starting" && startupAt ? Date.parse(startupAt) : NaN;
  const errorAt = session?.lastErrorAt;
  const earlierError = errorAt != null && Date.parse(errorAt) < startupTime;
  const newError = errorAt
    ? errorAt !== previous?.lastErrorAt && !earlierError
    : session?.lastError?.trim() &&
      (previous?.lastErrorAt != null || session.lastError !== previous?.lastError);
  const cancelled = progress.pendingSwitch && session?.lastError && !starting;
  if (newEnd || newError || cancelled) return undefined;

  // Consume at most one failure per switch and never a result from the active turn.
  if (settled) {
    if (!starting || turn.state !== "error" || progress.pendingSwitch === "turnSeen") {
      return undefined;
    }
    const activeId = session?.activeTurnId;
    if (turn.turnId === activeId) return undefined;
    const beforeStartup = turn.completedAt && Date.parse(turn.completedAt) <= startupTime;
    if (!progress.pendingSwitch && !activeId && !beforeStartup) return undefined;
    return { session, turnId: turn.turnId, startupAt, pendingSwitch: "turnSeen" };
  }
  const active = turn && turn.state === "running" && turn.turnId === session?.activeTurnId;
  // The turn visible at the click cannot confirm a later error.
  const alreadySeen =
    progress.confirmedThrough &&
    errorAt &&
    Date.parse(errorAt) <= Date.parse(progress.confirmedThrough);
  return {
    ...progress,
    session,
    startupAt: active ? undefined : startupAt,
    awaitingFailedTurn:
      earlierError &&
      !progress.pendingSwitch &&
      !alreadySeen &&
      (errorAt !== previous?.lastErrorAt || progress.awaitingFailedTurn),
    pendingSwitch: starting && !active ? progress.pendingSwitch : undefined,
  };
}

/** Did the held switch actually run a turn before Retry ended? */
function ranAfterSwitch(
  {
    latestTurn: turn,
    session,
    modelSelection,
  }: Pick<Thread, "latestTurn" | "session" | "modelSelection">,
  progress: RetryProgress,
): boolean {
  if (!turn || turn.turnId === progress.turnId) return false;
  if (turn.state === "completed") return true;
  if (!turn.startedAt || session?.providerInstanceId !== modelSelection.instanceId) return false;
  if (session.activeTurnId != null) return session.activeTurnId === turn.turnId;

  // Stop can clear the active ID before we see the turn running. A turn
  // that began before the held error could still belong to the old account.
  const errorAt = progress.session?.lastErrorAt;
  return (
    turn.state !== "running" && errorAt != null && Date.parse(turn.startedAt) > Date.parse(errorAt)
  );
}

/** Where the draft goes for what the chat did since `before`, or undefined when that is nothing. */
export function followAutomaticSwitches(
  thread: SwitchedThread & Pick<Thread, "session" | "latestTurn">,
  draft: ModelSelection | null,
  before: FollowedSwitches | undefined,
  retry?: PendingRetry,
  pendingSwitch = false,
):
  | {
      readonly follows: FollowedSwitches;
      readonly moved: ModelSelection | undefined;
      readonly progress?: RetryProgress | undefined;
    }
  | undefined {
  const calledOff = calledOffSwitch(thread);
  const counts = hadItsTurn(thread);
  const latestId = thread.messages.findLast(
    (message) => message.notSent !== true && message !== calledOff && counts(message),
  )?.id;
  const calledOffId = calledOff?.id;
  if (retry && retry.messageId === (calledOffId ?? latestId)) {
    const progress = retryProgress(thread, retry.progress, pendingSwitch);
    const pick = thread.modelSelection;
    // Hold an account change until the delayed failure is confirmed or startup succeeds.
    if (
      pick.instanceId === retry.draft.instanceId ||
      progress?.awaitingFailedTurn ||
      (retry.progress.awaitingFailedTurn && !progress && !ranAfterSwitch(thread, retry.progress))
    ) {
      return { follows: { latestId, calledOffId }, moved: undefined, progress };
    }
    // Compare actual drafts. The send can add defaults or drop unsupported options.
    const unchanged = retry.implicit
      ? draft === null
      : draft?.instanceId === retry.draft.instanceId &&
        draft.model === retry.draft.model &&
        sameProviderOptionSelections(draft.options, retry.draft.options);
    return {
      follows: { latestId, calledOffId },
      moved: unchanged ? pick : undefined,
      progress: unchanged ? progress : undefined,
    };
  }
  if (before && before.latestId === latestId && before.calledOffId === calledOffId) {
    return undefined;
  }
  // To the draft, a called-off switch was never sent, and it gives back the pick the chat has now.
  const stamp = calledOff?.agentModels?.primary;
  const settle = (message: ChatMessage): ChatMessage =>
    message === calledOff && stamp
      ? {
          ...message,
          notSent: true,
          agentModels: { primary: { ...stamp, automaticSwitchFromModel: thread.modelSelection } },
        }
      : message;
  const messages = thread.messages.filter(counts).map(settle);
  // On a first view too: a draft saved before Stop can still name the backup it had followed.
  const newlyCalledOff = calledOffId !== before?.calledOffId ? calledOffId : undefined;
  return {
    follows: { latestId, calledOffId },
    // A draft on the pick the chat has now already followed it there.
    moved:
      calledOff && draft?.instanceId === thread.modelSelection.instanceId
        ? undefined
        : automaticSwitchForDraft(messages, draft, newlyCalledOff ?? before?.latestId),
  };
}

/** The model a draft follows to when automatic switches, one after another, left its account. */
export function automaticSwitchForDraft(
  messages: Thread["messages"],
  draft: ModelSelection | null,
  /** The latest message when the draft last followed. A pick made since then stays. */
  followedId?: MessageId,
): ModelSelection | undefined {
  // Messages that moved here with the chat name accounts of the computer it left.
  const sent = messages.filter(
    (message) => message.role === "user" && message.notSent !== true && message.imported !== true,
  );
  const latest = sent.at(-1)?.agentModels?.primary?.modelSelection;
  if (!draft || latest?.instanceId === draft.instanceId) return undefined;
  // A cancelled switch gives the draft back the pick it left, to go on from there. A draft
  // on another model than the switch chose was picked by hand, so it stays.
  const undone = messages.find((message) => message.id === followedId && message.notSent === true)
    ?.agentModels?.primary;
  const returned =
    undone?.automaticSwitchFrom &&
    undone.modelSelection.instanceId === draft.instanceId &&
    undone.modelSelection.model === draft.model
      ? (undone.automaticSwitchFromModel ?? {
          ...undone.modelSelection,
          instanceId: undone.automaticSwitchFrom,
        })
      : undefined;
  if (!latest) return returned;
  const left = returned?.instanceId ?? draft.instanceId;
  // A message the user sent without a switch settles where the thread stood. One Threadlines
  // sent after a restart or a reset only carries on from the last move.
  const settled = sent.findLastIndex(
    (message) =>
      message.id === followedId ||
      (message.agentModels?.primary?.automaticSwitchFrom === undefined &&
        message.trigger !== "serverRestart" &&
        message.trigger !== "usageLimitReset"),
  );
  const moves = sent.slice(settled + 1).map((message) => message.agentModels?.primary);
  // Between accounts only the newest message counts, so an earlier pick by hand stays.
  const counted = moves.some((move) => move?.automaticSwitchFromModel) ? moves : moves.slice(-1);
  return counted.some((move) => move?.automaticSwitchFrom === left) ? latest : returned;
}

export function shouldShowThreadErrorNotice(input: {
  readonly threadError: string | null | undefined;
  readonly hasInlineProviderAuthError: boolean;
  /** The sign-in prompt is for this very error (the agent marked it a sign-in failure). */
  readonly signInPromptMessage?: string | null | undefined;
}): boolean {
  const threadError = input.threadError?.trim();
  if (!threadError) {
    return false;
  }

  return !(
    input.hasInlineProviderAuthError &&
    (isProviderAuthErrorMessage(threadError) || input.signInPromptMessage?.trim() === threadError)
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function authMessageFromActivity(activity: OrchestrationThreadActivity): string | null {
  if (activity.kind !== "runtime.error") {
    return null;
  }

  const payload = asRecord(activity.payload);
  const message = asString(payload?.message);
  const errorClass = asString(payload?.class);
  if (errorClass === "authentication_error") {
    return message ?? activity.summary;
  }
  return isProviderAuthErrorMessage(message) ? message : null;
}

/**
 * Whether the error the thread shows is one signing in fixes, as the agent
 * itself said: the newest runtime error whose message is the thread's error,
 * marked as a sign-in failure or given another failure category. Undefined when
 * no runtime error says (none is that error, or it's a bare provider error), and
 * the wording decides. So a 403 an agent filed under permission doesn't ask to
 * sign in even when it mentions credentials.
 */
function shownErrorNeedsSignIn(
  threadError: string | undefined,
  activities: ReadonlyArray<OrchestrationThreadActivity> | null | undefined,
): boolean | undefined {
  if (!threadError) {
    return undefined;
  }
  const list = activities ?? [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const activity = list[index];
    if (!activity || activity.kind !== "runtime.error") {
      continue;
    }
    const payload = asRecord(activity.payload);
    if (asString(payload?.message)?.trim() !== threadError) {
      continue;
    }
    const category = asString(payload?.failureCategory);
    if (asString(payload?.class) === "authentication_error" || category === "auth") {
      return true;
    }
    return category === null ? undefined : false;
  }
  return undefined;
}

export function deriveProviderAuthReconnectPrompt(input: {
  readonly provider: ProviderDriverKind | null | undefined;
  /** The thread's provider instance as its server reports it: whether Threadlines can sign it in. */
  readonly providerStatus?: Pick<ServerProvider, "driver" | "community"> | null | undefined;
  readonly threadError?: string | null | undefined;
  readonly activities?: ReadonlyArray<OrchestrationThreadActivity> | null | undefined;
}): ProviderAuthReconnectPrompt | null {
  const provider = input.provider ?? null;
  if (!provider) {
    return null;
  }

  const command = providerAuthReconnectCommand(provider) ?? null;
  const canSignIn = input.providerStatus
    ? serverProviderCanSignIn(input.providerStatus)
    : providerCanSignIn(provider);
  if (!command && !canSignIn) {
    return null;
  }

  const threadError = input.threadError?.trim();
  const shownNeedsSignIn = shownErrorNeedsSignIn(threadError, input.activities);
  if (threadError && shownNeedsSignIn !== undefined) {
    return shownNeedsSignIn ? { provider, command, message: threadError } : null;
  }
  if (threadError && isProviderAuthErrorMessage(threadError)) {
    return {
      provider,
      command,
      message: threadError,
    };
  }

  const activities = input.activities ?? [];
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    const activity = activities[index];
    if (!activity) {
      continue;
    }
    const authMessage = authMessageFromActivity(activity);
    if (authMessage) {
      return {
        provider,
        command,
        message: authMessage,
      };
    }
    // The newest runtime error is the failure the thread is showing. When it
    // is not a sign-in problem, an older one that was must not make it one.
    if (threadError && activity.kind === "runtime.error") {
      return null;
    }
  }

  return null;
}

/**
 * The message a failed or stopped turn's Retry sits on: the turn's own first
 * message, which is the one the server sends again (`thread.turn.retry`).
 * Never one beside the turn (a side question, an invite, a message steered in
 * while the turn ran), never one still waiting in the queue or cancelled from
 * it, and never one an agent wrote or one that was never sent.
 */
export function deriveFailedTurnRetryMessageId(input: {
  readonly messages: ReadonlyArray<
    Pick<
      ChatMessage,
      | "id"
      | "role"
      | "turnId"
      | "sideTurnId"
      | "requestKind"
      | "requestOutcome"
      | "fromAgent"
      | "fromThread"
      | "fromOutside"
      | "notSent"
    > &
      Partial<Pick<ChatMessage, "text" | "attachments" | "removedPictures">>
  >;
  readonly queuedMessageIds?: ReadonlySet<MessageId> | ReadonlyArray<MessageId> | null | undefined;
  readonly sessionLastError: string | null | undefined;
  readonly latestTurnState?: NonNullable<Thread["latestTurn"]>["state"] | null | undefined;
  readonly latestTurnProviderInitiated?: boolean | undefined;
  readonly orchestrationStatus?: ThreadSession["orchestrationStatus"] | null | undefined;
  readonly hasSession?: boolean | undefined;
  readonly sessionParticipantId?: ThreadSession["participantId"] | null | undefined;
  readonly participants?: Thread["participants"] | undefined;
}): MessageId | null {
  if (input.hasSession === false) {
    return null;
  }
  const hasSessionError = Boolean(input.sessionLastError?.trim());
  const isStoppedTurn =
    (input.latestTurnState === "interrupted" && input.latestTurnProviderInitiated !== true) ||
    (input.latestTurnState === null && input.orchestrationStatus === "interrupted");
  if (!hasSessionError && !isStoppedTurn) {
    return null;
  }
  if (
    input.sessionParticipantId != null &&
    input.participants !== undefined &&
    !input.participants.some(
      (participant) => participant.id === input.sessionParticipantId && participant.leftAt === null,
    )
  ) {
    return null;
  }
  const queuedIds =
    input.queuedMessageIds instanceof Set
      ? input.queuedMessageIds
      : input.queuedMessageIds
        ? new Set(input.queuedMessageIds)
        : null;
  const lastTurnMessage = input.messages.findLast(
    (message) =>
      message.role === "user" &&
      !isTurnAside(message) &&
      message.requestOutcome !== "cancelled" &&
      !(queuedIds?.has(message.id) ?? false),
  );
  if (
    !lastTurnMessage ||
    isAgentOrigin(lastTurnMessage) ||
    lastTurnMessage.notSent === true ||
    isEmptiedMessage(lastTurnMessage)
  ) {
    return null;
  }
  return lastTurnMessage.id;
}

export function shouldOfferFailedTurnRetry(input: {
  readonly isServerThread: boolean;
  readonly failedMessageId: MessageId | null;
  readonly orchestrationStatus: ThreadSession["orchestrationStatus"] | null | undefined;
}): boolean {
  return (
    input.isServerThread &&
    input.failedMessageId !== null &&
    input.orchestrationStatus !== "starting" &&
    input.orchestrationStatus !== "running"
  );
}

/** Error classes where re-running the same turn would reproduce the failure;
 *  those surfaces get their own affordances (auth reconnect, usage reset). */
const NON_RETRYABLE_RUNTIME_ERROR_CLASSES: ReadonlySet<string> = new Set([
  "authentication_error",
  "permission_error",
  "validation_error",
]);

export function isRetryableThreadError(input: {
  readonly threadError: string | null | undefined;
  readonly activities?: ReadonlyArray<OrchestrationThreadActivity> | null | undefined;
}): boolean {
  const threadError = input.threadError?.trim();
  if (!threadError) {
    return false;
  }
  if (isProviderUsageLimitErrorMessage(threadError)) {
    return false;
  }
  const shownNeedsSignIn = shownErrorNeedsSignIn(threadError, input.activities);
  if (shownNeedsSignIn === true) {
    return false;
  }
  if (shownNeedsSignIn === undefined && isProviderAuthErrorMessage(threadError)) {
    return false;
  }

  const activities = input.activities ?? [];
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    const activity = activities[index];
    if (!activity || activity.kind !== "runtime.error") {
      continue;
    }
    const errorClass = asString(asRecord(activity.payload)?.class);
    return errorClass === null || !NON_RETRYABLE_RUNTIME_ERROR_CLASSES.has(errorClass);
  }

  // No runtime.error activity (e.g. the provider process failed to start):
  // transient by default, so keep the manual retry available.
  return true;
}

export function buildExpiredTerminalContextToastCopy(
  expiredTerminalContextCount: number,
  variant: "omitted" | "empty",
): { title: string; description: string } {
  const count = Math.max(1, Math.floor(expiredTerminalContextCount));
  const noun = count === 1 ? "Expired terminal context" : "Expired terminal contexts";
  if (variant === "empty") {
    return {
      title: `${noun} won't be sent`,
      description: "Remove it or re-add it to include terminal output.",
    };
  }
  return {
    title: `${noun} omitted from message`,
    description: "Re-add it if you want that terminal output included.",
  };
}

/**
 * New worktrees this device made, by scoped thread key, with when it asked:
 * their setup script's terminal comes forward if the script fails. Kept
 * outside ChatView: a first send's thread arrives together with its first
 * turn, which promotes the draft and mounts a new ChatView before the script
 * has started.
 */
const setupTerminalRevealsByThreadKey = new Map<string, string>();

export function requestSetupTerminalReveal(threadKey: string, since: string): void {
  setupTerminalRevealsByThreadKey.set(threadKey, since);
}

/**
 * The terminal to bring forward for a reveal this device asked for: the one
 * whose setup script failed. Null while the script runs, and for good once it
 * worked, was skipped, never started, or was stopped (its tab was closed). A
 * script whose end the server can't report (an unsupported shell, an older
 * server) comes forward when it starts, since a failure would go unseen.
 */
export function settleSetupTerminalReveal(
  threadKey: string,
  activities: ReadonlyArray<{
    readonly kind: string;
    readonly createdAt: string;
    readonly payload: unknown;
  }>,
): string | null {
  const since = setupTerminalRevealsByThreadKey.get(threadKey);
  if (since === undefined) return null;
  const settled = activities.findLast(
    (activity) =>
      (activity.kind === "setup-script.started" ||
        activity.kind === "setup-script.finished" ||
        activity.kind === "setup-script.skipped" ||
        activity.kind === "setup-script.failed") &&
      activity.createdAt >= since,
  );
  if (settled === undefined) return null;
  const payload = (settled.payload ?? {}) as {
    readonly terminalId?: unknown;
    readonly tracked?: unknown;
    readonly exitCode?: unknown;
  };
  const started = settled.kind === "setup-script.started";
  if (started && payload.tracked === true) return null;
  setupTerminalRevealsByThreadKey.delete(threadKey);
  const failed = settled.kind === "setup-script.failed" && typeof payload.exitCode === "number";
  return (started || failed) && typeof payload.terminalId === "string" ? payload.terminalId : null;
}

export function threadHasStarted(thread: Thread | null | undefined): boolean {
  return Boolean(
    thread && (thread.latestTurn !== null || thread.messages.length > 0 || thread.session !== null),
  );
}

export function threadHasPromotableServerActivity(thread: Thread | null | undefined): boolean {
  if (!thread) {
    return false;
  }
  if (thread.latestTurn !== null || thread.activities.length > 0) {
    return true;
  }
  if (thread.proposedPlans.length > 0 || thread.turnDiffSummaries.length > 0) {
    return true;
  }
  if (thread.error) {
    return true;
  }
  return (
    thread.session?.status === "error" ||
    thread.session?.orchestrationStatus === "error" ||
    thread.session?.orchestrationStatus === "interrupted"
  );
}

// Callers resolve provider instance ids to driver kinds before invoking this
// helper, so custom instances like `codex_personal` lock as `codex`.
export function deriveLockedProvider(input: {
  thread: Thread | null | undefined;
  selectedProvider: ProviderDriverKind | null;
  threadProvider: ProviderDriverKind | null;
}): ProviderDriverKind | null {
  if (!threadHasStarted(input.thread)) {
    return null;
  }
  // Locks follow the thread's own agent, not another room agent in the slot.
  const sessionProvider = settledSession(input.thread)?.provider ?? null;
  if (sessionProvider) {
    return sessionProvider;
  }
  return input.threadProvider ?? input.selectedProvider ?? null;
}

export type ModelSwitchClassification = "apply" | "confirm-handoff";

/**
 * Decide what should happen when the user picks `pickedDriverKind` for a thread
 * currently bound to `boundProvider`.
 *
 * - `confirm-handoff`: the picked instance can't resume this thread natively,
 *   because it is another driver or the same driver in a different *known*
 *   continuation group (an account with its own history). The server hands off
 *   by rehydrating it from a transcript recap (not the outgoing model's full
 *   internal state), so the UI confirms the context loss first.
 * - `apply`: a plain model swap between instances that share resume state, or
 *   the thread has no binding yet.
 */
export function classifyModelSwitch(input: {
  boundProvider: ProviderDriverKind | null;
  pickedDriverKind: ProviderDriverKind | null;
  boundContinuationGroupKey: string | null;
  pickedContinuationGroupKey: string | null;
  /**
   * The thread's instance no longer exists (an account was removed). Any
   * other instance can only pick the thread up from a recap.
   */
  boundInstanceMissing?: boolean;
}): ModelSwitchClassification {
  if (input.boundProvider === null || input.pickedDriverKind === null) {
    return "apply";
  }
  if (input.pickedDriverKind !== input.boundProvider || input.boundInstanceMissing === true) {
    return "confirm-handoff";
  }
  if (
    input.boundContinuationGroupKey !== null &&
    input.pickedContinuationGroupKey !== null &&
    input.boundContinuationGroupKey !== input.pickedContinuationGroupKey
  ) {
    return "confirm-handoff";
  }
  return "apply";
}

/**
 * Copy for the dialog that confirms a handoff (see `classifyModelSwitch`).
 * Labels are the instance names the model picker shows. A switch to another
 * account of the same agent only loses the shared history; a switch to another
 * agent also loses the outgoing agent's reasoning.
 */
export function buildModelHandoffConfirmCopy(input: {
  readonly fromLabel: string;
  readonly toLabel: string;
  readonly sameAgent: boolean;
}): { title: string; description: string; confirmLabel: string } {
  return {
    title: `Switch to ${input.toLabel}?`,
    description: input.sameAgent
      ? "It doesn't share this chat's history, so it picks up from a recap of the conversation."
      : `This chat is running on ${input.fromLabel}. ${input.toLabel} picks up from a recap of the conversation and your working tree, but not ${input.fromLabel}'s full reasoning.`,
    confirmLabel: `Switch to ${input.toLabel}`,
  };
}

export async function waitForStartedServerThread(
  threadRef: ScopedThreadRef,
  timeoutMs = 1_000,
): Promise<boolean> {
  return await waitForAppState(
    (state) => threadHasStarted(selectThreadByRef(state, threadRef)),
    timeoutMs,
  );
}

export interface LocalDispatchSnapshot {
  startedAt: string;
  /** The branch a new worktree is being cut from for this send, if one is. */
  worktreeBase: string | null;
  latestTurnTurnId: TurnId | null;
  latestTurnRequestedAt: string | null;
  latestTurnStartedAt: string | null;
  latestTurnCompletedAt: string | null;
  sessionOrchestrationStatus: ThreadSession["orchestrationStatus"] | null;
  sessionUpdatedAt: string | null;
}

export function createLocalDispatchSnapshot(
  activeThread: Thread | undefined,
  options?: { worktreeBase?: string | null },
): LocalDispatchSnapshot {
  const latestTurn = activeThread?.latestTurn ?? null;
  const session = activeThread?.session ?? null;
  return {
    startedAt: new Date().toISOString(),
    worktreeBase: options?.worktreeBase ?? null,
    latestTurnTurnId: latestTurn?.turnId ?? null,
    latestTurnRequestedAt: latestTurn?.requestedAt ?? null,
    latestTurnStartedAt: latestTurn?.startedAt ?? null,
    latestTurnCompletedAt: latestTurn?.completedAt ?? null,
    sessionOrchestrationStatus: session?.orchestrationStatus ?? null,
    sessionUpdatedAt: session?.updatedAt ?? null,
  };
}

export function hasServerAcknowledgedLocalDispatch(input: {
  localDispatch: LocalDispatchSnapshot | null;
  phase: SessionPhase;
  latestTurn: Thread["latestTurn"] | null;
  session: Thread["session"] | null;
  hasPendingApproval: boolean;
  hasPendingUserInput: boolean;
  threadError: string | null | undefined;
}): boolean {
  if (!input.localDispatch) {
    return false;
  }
  if (input.hasPendingApproval || input.hasPendingUserInput || Boolean(input.threadError)) {
    return true;
  }

  const latestTurn = input.latestTurn ?? null;
  const session = input.session ?? null;
  const latestTurnChanged =
    input.localDispatch.latestTurnTurnId !== (latestTurn?.turnId ?? null) ||
    input.localDispatch.latestTurnRequestedAt !== (latestTurn?.requestedAt ?? null) ||
    input.localDispatch.latestTurnStartedAt !== (latestTurn?.startedAt ?? null) ||
    input.localDispatch.latestTurnCompletedAt !== (latestTurn?.completedAt ?? null);

  if (input.phase === "running") {
    if (!latestTurnChanged) {
      return false;
    }
    if (latestTurn?.startedAt === null || latestTurn === null) {
      return false;
    }
    if (
      session?.activeTurnId !== undefined &&
      session.activeTurnId !== null &&
      latestTurn?.turnId !== session.activeTurnId
    ) {
      return false;
    }
    return true;
  }

  return (
    latestTurnChanged ||
    input.localDispatch.sessionOrchestrationStatus !== (session?.orchestrationStatus ?? null) ||
    input.localDispatch.sessionUpdatedAt !== (session?.updatedAt ?? null)
  );
}

export type SteeringHandoffStatus = "queued" | "read";

export interface SteeringHandoffState {
  readonly id: string;
  readonly threadKey: string;
  readonly createdAt: string;
  readonly status: SteeringHandoffStatus;
  /**
   * When a queued message was sent now as a steer, this holds the exact queued
   * object from before unqueueing so reconciliation waits for that entry to
   * leave (or be replaced by a requeue) before treating a queued entry as a
   * server requeue.
   */
  readonly queuedEntryBeforeSend?: unknown;
}

export type QueuedFollowUpSendNowMode = "steer" | "send";

/**
 * How a queued message can be sent immediately, or null when it must wait:
 * - `"steer"` when the agent it is for is running a turn with an active turn id
 * - `"send"` when nothing is running and nothing blocks starting its turn
 */
export function resolveQueuedFollowUpSendNowMode(input: {
  readonly followUp: Pick<
    OrchestrationQueuedFollowUp,
    | "messageId"
    | "fromAgent"
    | "fromThread"
    | "fromOutside"
    | "afterMove"
    | "scheduledTaskId"
    | "participantId"
  >;
  readonly supported: boolean;
  /** The server also takes a message another thread's agent queued. */
  readonly threadMessagesSupported: boolean;
  readonly blocked: boolean;
  readonly sessionStatus: ThreadSession["orchestrationStatus"] | null | undefined;
  readonly activeTurnId: TurnId | null | undefined;
  readonly sessionParticipantId: ThreadParticipantId | null | undefined;
  readonly isWorking: boolean;
  readonly waitingOnBackgroundTasks: boolean;
  readonly voiceActive: boolean;
  readonly sideAnswerBlocksFollowUpAgent: boolean;
}): QueuedFollowUpSendNowMode | null {
  if (!input.supported || input.blocked) return null;
  if (
    !isUserQueuedFollowUp(input.followUp) &&
    !(input.threadMessagesSupported && isSteerableThreadMessage(input.followUp))
  ) {
    return null;
  }
  const followUpAgentId = input.followUp.participantId ?? null;
  const holderAgentId = input.sessionParticipantId ?? null;
  if (input.sessionStatus === "running" && input.activeTurnId != null) {
    return followUpAgentId === holderAgentId ? "steer" : null;
  }
  if (input.isWorking || input.sessionStatus === "running" || input.sessionStatus === "starting") {
    return null;
  }
  if (input.sideAnswerBlocksFollowUpAgent) {
    return null;
  }
  if ((input.waitingOnBackgroundTasks || input.voiceActive) && followUpAgentId !== holderAgentId) {
    return null;
  }
  return "send";
}

export const THREAD_DETAIL_STALL_PROBE_INTERVAL_MS = 5_000;
export const THREAD_DETAIL_STALL_REFRESH_THRESHOLD_MS = 10_000;
export const THREAD_DETAIL_STALL_REFRESH_COOLDOWN_MS = 30_000;

export function shouldRefreshThreadDetailAfterEventLoopStall(input: {
  readonly eventLoopDelayMs: number;
  readonly elapsedSinceRefreshMs: number;
  readonly isDocumentVisible: boolean;
}): boolean {
  return (
    input.isDocumentVisible &&
    input.eventLoopDelayMs >= THREAD_DETAIL_STALL_REFRESH_THRESHOLD_MS &&
    input.elapsedSinceRefreshMs >= THREAD_DETAIL_STALL_REFRESH_COOLDOWN_MS
  );
}

export function reconcileSteeringHandoffStatuses<T extends SteeringHandoffState>(input: {
  readonly messagesById: Record<string, T>;
  readonly activeThreadKey: string | null | undefined;
  readonly latestTurn: Pick<NonNullable<Thread["latestTurn"]>, "requestedAt"> | null | undefined;
  readonly serverMessageIds: ReadonlySet<string>;
  readonly failedMessageIds: ReadonlySet<string>;
  /** Steers the server queued instead: the queue list shows them from here. */
  readonly queuedMessageIds: ReadonlySet<string>;
  /** Current queued objects by messageId, to distinguish an unqueued-pending steer from a requeue. */
  readonly queuedEntriesById?: ReadonlyMap<string, unknown> | undefined;
}): Record<string, T> {
  const { activeThreadKey } = input;
  if (!activeThreadKey) {
    return input.messagesById;
  }

  let changed = false;
  const next = { ...input.messagesById };
  for (const [id, message] of Object.entries(input.messagesById)) {
    if (message.threadKey !== activeThreadKey || message.status !== "queued") {
      continue;
    }
    if (input.failedMessageIds.has(message.id)) {
      delete next[id];
      changed = true;
      continue;
    }
    const isQueued = input.queuedMessageIds.has(message.id);
    const waitingForInitialUnqueue =
      isQueued &&
      message.queuedEntryBeforeSend !== undefined &&
      input.queuedEntriesById?.get(message.id) === message.queuedEntryBeforeSend;
    if (isQueued && !waitingForInitialUnqueue) {
      delete next[id];
      changed = true;
      continue;
    }
    const hasAcceptedTurn = input.latestTurn?.requestedAt === message.createdAt;
    const hasVisibleServerMessage = input.serverMessageIds.has(message.id);
    if (hasAcceptedTurn || hasVisibleServerMessage) {
      next[id] = { ...message, status: "read", queuedEntryBeforeSend: undefined };
      changed = true;
      continue;
    }
    if (!isQueued && message.queuedEntryBeforeSend !== undefined) {
      next[id] = { ...message, queuedEntryBeforeSend: undefined };
      changed = true;
    }
  }

  return changed ? next : input.messagesById;
}
/**
 * The composer text after queued messages come back into it: what was already
 * typed first, then each message, a blank line apart.
 */
export function appendRestoredFollowUpText(
  currentPrompt: string,
  texts: ReadonlyArray<string>,
): string {
  return [currentPrompt.trimEnd(), ...texts.map((text) => restorePluginMentions(text.trim()))]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

const MAX_REVERT_CONFIRM_LIST_ITEMS = 6;

export interface RevertConfirmView {
  readonly title: string;
  /** One-line answer to "what happens to my files", shown as the description. */
  readonly summary: string;
  /** Paths that will revert (capped); overflow is counted separately. */
  readonly revertPaths: ReadonlyArray<string>;
  readonly revertPathOverflowCount: number;
  /** Label above the conflict list, when there are conflicts. */
  readonly conflictsLabel: string | null;
  /** Conflicting paths listed with human-readable reasons (capped). */
  readonly conflicts: ReadonlyArray<{ readonly path: string; readonly reason: string }>;
  readonly conflictOverflowCount: number;
  /** Trailing caveats: preserved-work, session, discard, and undo notes. */
  readonly notes: ReadonlyArray<string>;
}

export function revertConflictReasonLabel(
  reason: OrchestrationRevertPlan["conflicts"][number]["reason"],
): string {
  switch (reason) {
    case "changed-after-thread":
      return "changed after this thread's last edit";
    case "interleaved":
      return "interleaved with another session's edits";
    case "unsupported":
      return "content cannot be merged safely";
  }
}

const DISCARD_NOTE = "This will discard newer messages and turn diffs in this thread.";
const UNDO_NOTE = "This action cannot be undone.";

/**
 * Builds the revert confirmation dialog content from a dry-run plan. Falls
 * back to mode-generic copy when the plan could not be fetched so the revert
 * is never blocked on the preview.
 */
export function buildRevertConfirmView(input: {
  readonly turnCount: number;
  /** Messages come before the one reverted to: turns from before the folder had Git are in no count. */
  readonly keepsEarlierMessages: boolean;
  readonly isWorktreeThread: boolean;
  readonly plan: OrchestrationRevertPlan | null;
}): RevertConfirmView {
  const title =
    input.turnCount === 0
      ? input.keepsEarlierMessages
        ? "Revert this thread to before this message?"
        : "Revert this thread back to its start?"
      : `Revert this thread to checkpoint ${input.turnCount}?`;
  const fileCount = (count: number): string => `${count} file${count === 1 ? "" : "s"}`;
  const empty = {
    revertPaths: [],
    revertPathOverflowCount: 0,
    conflictsLabel: null,
    conflicts: [],
    conflictOverflowCount: 0,
  };

  if (input.plan === null) {
    return {
      title,
      summary: DISCARD_NOTE,
      ...empty,
      notes: [
        // Local (shared-checkout) threads take the selective revert path,
        // which only touches files attributed to this thread.
        ...(input.isWorktreeThread
          ? []
          : ["Files changed by other threads or sessions are preserved."]),
        UNDO_NOTE,
      ],
    };
  }

  if (input.plan.mode === "workspace") {
    return {
      title,
      summary: "This thread owns its worktree, so the entire checkout will be restored.",
      ...empty,
      notes: [DISCARD_NOTE, UNDO_NOTE],
    };
  }

  const revertPaths = input.plan.revertPaths.slice(0, MAX_REVERT_CONFIRM_LIST_ITEMS);
  const conflicts = input.plan.conflicts
    .slice(0, MAX_REVERT_CONFIRM_LIST_ITEMS)
    .map((conflict) => ({
      path: conflict.path,
      reason: revertConflictReasonLabel(conflict.reason),
    }));

  return {
    title,
    summary:
      input.plan.revertFileCount > 0
        ? `${fileCount(input.plan.revertFileCount)} from this thread will be reverted:`
        : "No file changes need to be reverted.",
    revertPaths,
    revertPathOverflowCount: Math.max(0, input.plan.revertFileCount - revertPaths.length),
    conflictsLabel:
      input.plan.conflictCount > 0
        ? `${fileCount(input.plan.conflictCount)} with conflicting edits will be left untouched:`
        : null,
    conflicts,
    conflictOverflowCount: Math.max(0, input.plan.conflictCount - conflicts.length),
    notes: [
      "Changes from other threads, sessions, and manual edits are preserved.",
      ...(input.plan.hasProviderSession
        ? []
        : [
            "No active provider session: the provider's conversation memory cannot be rolled back until the session resumes.",
          ]),
      DISCARD_NOTE,
      UNDO_NOTE,
    ],
  };
}

/** Uncommitted work in the thread's checkout, as the header's change count shows it. */
export interface WorkingTreeChanges {
  readonly insertions: number;
  readonly deletions: number;
  readonly fileCount: number;
}

/**
 * The working tree's uncommitted changes for the header, or null when there is
 * nothing to report. Keyed off the status's own changed flag rather than the
 * line counts: a binary edit or an empty new file changes the tree without
 * adding a line. An unloaded or non-repo status must not read as "no changes".
 */
export function resolveWorkingTreeChanges(
  status: {
    readonly isRepo: boolean;
    readonly hasWorkingTreeChanges: boolean;
    readonly workingTree: {
      readonly files: ReadonlyArray<unknown>;
      readonly insertions: number;
      readonly deletions: number;
    };
  } | null,
): WorkingTreeChanges | null {
  if (status === null || !status.isRepo || !status.hasWorkingTreeChanges) {
    return null;
  }
  const { files, insertions, deletions } = status.workingTree;
  return { insertions, deletions, fileCount: files.length };
}

/**
 * Commits the branch is behind its upstream, surfaced on a closed source
 * control toggle as a pull-available hint, or null when there is nothing to
 * pull. An unloaded or non-repo status must not read as "up to date".
 */
export function resolveRemoteBehindCount(
  status: { readonly isRepo: boolean; readonly behindCount: number } | null,
): number | null {
  if (status === null || !status.isRepo) {
    return null;
  }
  return status.behindCount > 0 ? status.behindCount : null;
}

/**
 * The branch a thread should record after its own worktree moved. Only a
 * thread that owns a worktree follows the checkout, and only while the status
 * being read is that worktree's: a shared checkout's ref says nothing about
 * any one thread in it, and a status read from elsewhere says nothing about
 * this one. Temporary worktree branches are the server's to rename, so those
 * are left alone on both sides; a guest in another thread's worktree
 * (ThreadWorktreeOrigin) is never renamed for, so it follows that thread's
 * rename off a temporary name. Null when there is nothing to record.
 */
export function resolveThreadBranchToRecord(input: {
  readonly thread: Pick<Thread, "branch" | "worktreePath" | "worktreeOrigin"> | undefined;
  readonly cwd: string | null;
  readonly checkoutRef: string | null;
}): string | null {
  const { thread, cwd, checkoutRef } = input;
  if (!thread || thread.worktreePath === null || cwd === null || checkoutRef === null) {
    return null;
  }
  if (!isFilesystemPathWithin(cwd, thread.worktreePath)) return null;
  if (checkoutRef === thread.branch) return null;
  if (isTemporaryWorktreeBranch(checkoutRef)) return null;
  if (
    thread.branch !== null &&
    isTemporaryWorktreeBranch(thread.branch) &&
    (thread.worktreeOrigin ?? null) === null
  ) {
    return null;
  }
  return checkoutRef;
}

// ---------------------------------------------------------------------------
// A chat's derivations, remembered per thread
//
// The chat derives its steps, timeline and side answers from the thread's
// store arrays. Its own memos keep only the latest thread, so switching back
// to a chat would derive everything again; these keep each recent thread's
// last result (threadMemo), reused only while every input is the same value.
// Each takes the thread's key and then exactly the inputs the chat's memo
// used, and gives the same result the plain derivation would.
// ---------------------------------------------------------------------------

/** The thread's own activities: a side answer's steps belong to its block alone. */
export const deriveOwnThreadActivities = threadMemo(
  (activities: OrchestrationThreadActivity[]): OrchestrationThreadActivity[] =>
    activities.some(isSideActivity)
      ? activities.filter((activity) => !isSideActivity(activity))
      : activities,
);

export const deriveThreadWorkLogEntries = threadMemo(
  (activities: ReadonlyArray<OrchestrationThreadActivity>, activeTurnId: TurnId | null) =>
    deriveWorkLogEntries(activities, activeTurnId),
);

export const deriveThreadForkContextEntries = threadMemo(
  (activities: ReadonlyArray<OrchestrationThreadActivity>) => deriveForkContextEntries(activities),
);

export const deriveThreadMovedInEntries = threadMemo(
  (activities: ReadonlyArray<OrchestrationThreadActivity>) => deriveMovedInEntries(activities),
);

export const deriveThreadSubagentActivityState = threadMemo(
  (
    activities: ReadonlyArray<OrchestrationThreadActivity>,
    subagents: Thread["subagents"],
    latestTurnId: TurnId | null,
    latestTurnSettled: boolean,
    sessionStopped: boolean,
  ) =>
    deriveSubagentActivityState({
      activities,
      subagents: subagents ?? [],
      latestTurnId,
      latestTurnSettled,
      sessionStopped,
    }),
);

export const deriveThreadSideAnswers = threadMemo(
  (
    messages: ReadonlyArray<ChatMessage>,
    activities: ReadonlyArray<OrchestrationThreadActivity>,
    sideTurns: Thread["sideTurns"],
  ) => deriveSideAnswers({ messages, activities, sideTurns }),
);

/**
 * The conversation's rows: messages (side questions aside, the user's answers
 * to questions included), plans, steps, pages, command cards, agents and where
 * a moved thread's history ends.
 */
export const deriveThreadTimelineEntries = threadMemo(
  (
    messages: ChatMessage[],
    proposedPlans: ProposedPlan[],
    workEntries: WorkLogEntry[],
    subagentResults: SubagentResultEntry[],
    forkContexts: ForkContextEntry[],
    subagentLiveEntries: SubagentLiveEntry[],
    pages: ReadonlyArray<OrchestrationAgentPage>,
    commandRequests: ReadonlyArray<OrchestrationCommandRequest>,
    workflowRuns: ReadonlyArray<OrchestrationWorkflowRun>,
    movedInEntries: ReadonlyArray<MovedInEntry>,
  ) => {
    const shownMessages = withQuestionReplies(
      messages.filter((message) => !isSideMessage(message)),
      workEntries,
    );
    return deriveTimelineEntries(
      shownMessages,
      proposedPlans,
      withoutRepeatedQuestions(workEntries, shownMessages),
      subagentResults,
      forkContexts,
      subagentLiveEntries,
      pages,
      commandRequests,
      workflowRuns,
      movedInEntries,
    );
  },
);

/** Whether a context compaction is under way (it holds the Compact control). */
export const deriveThreadContextCompactionInProgress = threadMemo(
  (
    activities: ReadonlyArray<OrchestrationThreadActivity>,
    participantId: ThreadParticipantId | null,
    sessionStatus: string | null,
    activeTurnId: TurnId | null,
  ) =>
    hasActiveContextCompactionActivity(activities, {
      participantId,
      sessionStatus,
      activeTurnId,
    }),
);

/** Each assistant message's turn diff, when the diff names that message in the same turn. */
export const deriveTurnDiffSummaryByAssistantMessageId = threadMemo(
  (messages: ReadonlyArray<ChatMessage>, turnDiffSummaries: ReadonlyArray<TurnDiffSummary>) => {
    const byMessageId = new Map<MessageId, TurnDiffSummary>();
    const assistantTurnIdByMessageId = new Map<MessageId, TurnId | null | undefined>();
    for (const message of messages) {
      if (message.role === "assistant") {
        assistantTurnIdByMessageId.set(message.id, message.turnId);
      }
    }
    for (const summary of turnDiffSummaries) {
      if (!summary.assistantMessageId) continue;
      if (assistantTurnIdByMessageId.get(summary.assistantMessageId) !== summary.turnId) continue;
      byMessageId.set(summary.assistantMessageId, summary);
    }
    return byMessageId;
  },
);

/**
 * How many turns reverting to each user message takes back. None in a room,
 * even once its added agents left: rewinding one agent cannot take back what
 * the others already read (the server refuses it too). None either while
 * agent requests are in flight, whose answers would land on a rewound chat.
 */
export const deriveThreadRevertTurnCountByUserMessageId = threadMemo(
  (
    timelineEntries: ReadonlyArray<TimelineEntry>,
    turnDiffSummaryByAssistantMessageId: ReadonlyMap<MessageId, TurnDiffSummary>,
    inferredCheckpointTurnCountByTurnId: Readonly<Record<TurnId, number>>,
    revertBlocked: boolean,
  ) =>
    revertBlocked
      ? new Map<MessageId, number>()
      : deriveRevertTurnCountByUserMessageId({
          timelineEntries,
          turnDiffSummaryByAssistantMessageId,
          inferredCheckpointTurnCountByTurnId,
        }),
);

/** Tool calls the thread already tracks as agents, live or in its history. */
export const deriveSubagentSpawnCallIds = threadMemo(
  (
    history: ReadonlyArray<ThreadSubagentHistoryEntry>,
    liveItems: ReadonlyArray<SubagentProgressItem> | undefined,
  ): ReadonlySet<string> => {
    const ids = new Set<string>();
    for (const item of liveItems ?? []) {
      if (item.spawnCallId) ids.add(item.spawnCallId);
    }
    for (const entry of history) {
      if (entry.item.spawnCallId) ids.add(entry.item.spawnCallId);
    }
    return ids;
  },
);

const deriveThreadActivityBackgroundRunsCore = threadMemo(
  (
    activities: ReadonlyArray<OrchestrationThreadActivity>,
    pendingBackgroundTaskCount: number,
    activeSubagentCount: number,
    activeCommandTurnId: TurnId | null,
    subagentSpawnCallIds: ReadonlySet<string>,
    awaitedTasks: ReadonlyArray<OrchestrationAwaitedBackgroundTask> | undefined,
    workflowRuns: ReadonlyArray<OrchestrationWorkflowRun> | undefined,
  ) =>
    deriveActivityBackgroundRunsCore({
      activities,
      pendingBackgroundTaskCount,
      activeSubagentCount,
      activeCommandTurnId,
      subagentSpawnCallIds,
      awaitedTasks,
      workflowRuns,
    }),
);

const deriveThreadMessageBackgroundRunSeeds = threadMemo(
  (core: ActivityBackgroundRunsCore, messages: ReadonlyArray<ChatMessage>) =>
    applyMessageBackgroundRunSeeds(core, messages),
);

export function deriveThreadProviderBackgroundRuns(
  threadKey: string,
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  messages: ReadonlyArray<ChatMessage>,
  pendingBackgroundTaskCount: number,
  activeSubagentCount: number,
  activeCommandTurnId: TurnId | null,
  subagentSpawnCallIds: ReadonlySet<string>,
  awaitedTasks: ReadonlyArray<OrchestrationAwaitedBackgroundTask> | undefined,
  workflowRuns: ReadonlyArray<OrchestrationWorkflowRun> | undefined,
): ProviderBackgroundRunsResult {
  const core = deriveThreadActivityBackgroundRunsCore(
    threadKey,
    activities,
    pendingBackgroundTaskCount,
    activeSubagentCount,
    activeCommandTurnId,
    subagentSpawnCallIds,
    awaitedTasks,
    workflowRuns,
  );
  return deriveThreadMessageBackgroundRunSeeds(threadKey, core, messages);
}
