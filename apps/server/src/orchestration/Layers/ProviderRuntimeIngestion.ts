import { REQUESTER_QUESTION } from "@threadlines/shared/threadActivityRetention";
import { answerHeadline, liveSideTurn } from "@threadlines/shared/sideTurns";
import { SecretScrubber } from "../../secrets/SecretScrubber.ts";
import {
  type HeldText,
  SECRET_HIDDEN_DETAIL,
  SECRET_HIDDEN_WARNING_KIND,
} from "../../secrets/secretScrubberCore.ts";
import {
  type OrchestrationCommand,
  type OrchestrationSessionUsageLimit,
  CHECKPOINT_FILES_ACTIVITY_ID_PREFIX,
  type AssistantDeliveryMode,
  CommandId,
  EventId,
  MessageId,
  type OrchestrationCheckpointFile,
  type OrchestrationEvent,
  type OrchestrationSession,
  type OrchestrationThreadActivity,
  type OrchestrationMessage,
  CheckpointRef,
  ThreadId,
  type ThreadParticipantId,
  type SideTurnId,
  type OrchestrationSideTurnOutcome,
  TurnId,
  type TurnTrigger,
  type TurnStartedBy,
  type OrchestrationCheckpointSummary,
  type OrchestrationProposedPlan,
  type OrchestrationThread,
  type ProviderRuntimeEvent,
} from "@threadlines/contracts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { countUnifiedDiffStats, type DiffLineStats } from "@threadlines/shared/diffStats";
import { makeKeyedSequentialWorker } from "@threadlines/shared/KeyedSequentialWorker";
import { markCheckBacksDormant, sameCheckBacks } from "@threadlines/shared/checkBacks";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import { ASSISTANT_STREAM_FLUSH_INTERVAL_MS } from "@threadlines/shared/threadLimits";
import {
  participantSessionKey,
  sessionSlotParticipantId,
} from "@threadlines/shared/threadParticipants";
import { turnAdmission } from "../turnAdmission.ts";

import { metricAttributes, providerFirstOutputDuration } from "../../observability/Metrics.ts";
import { withPlainConnectionFailure } from "../../provider/modelConnection.ts";
import { isAgentOutputEvent } from "../../provider/turnLatency.ts";
import {
  possibleGoalMarkerStart,
  withoutTrailingGoalMarker,
} from "../../provider/ManagedThreadGoals.ts";
import {
  isAttachmentBootstrapPromptEcho,
  repeatsAttachmentPrompt,
} from "../../provider/promptSuggestions.ts";
import {
  checkpointFileFromParsedDiff,
  parseTurnDiffFilesFromUnifiedDiff,
} from "../../checkpointing/Diffs.ts";
import { resolveThreadProviderCwd } from "../generalChats.ts";
import { withoutLaunchMark } from "../sessionLaunches.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import { agentGitGuardLookup } from "../../provider/agentGitGuardLookup.ts";
import { isCarriedSessionRejection } from "../../provider/nativeSession.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { checkoutEndsTurnsWithCheckpoints, turnEndStateFromRuntime } from "../turnEnd.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionThreadIngestionContext,
} from "../Services/ProjectionSnapshotQuery.ts";
import {
  ProviderRuntimeIngestionService,
  type ProviderRuntimeIngestionShape,
} from "../Services/ProviderRuntimeIngestion.ts";
import { makeSingleUseCommandId } from "../singleUseCommandId.ts";
import { toOrchestrationThreadGoal } from "../threadGoalLifecycle.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { AgentPages } from "../../pages/AgentPages.ts";
import { McpApps } from "../../mcpApps/McpApps.ts";
import {
  projectRuntimeEventToActivities,
  subagentSessionProviderStamp,
  type CompactionActivityMetadata,
  type ProviderActivityStreamSnapshot,
} from "./ProviderActivityProjection.ts";
import { questionRecipient } from "../requesterQuestions.ts";
import { handOffReplyText } from "../agentRequestDecisions.ts";
import { readThreadState, readThreadSubagents } from "../threadState.ts";
import {
  childDeliveryForEndedTurn,
  lastAnswerOfTurn,
  staleOwedReports,
} from "../childThreadDelivery.ts";
import { verifyProjectScripts } from "@threadlines/shared/projectScripts";
import { hasTerminalVerificationForTurn } from "@threadlines/shared/threadVerification";
import { RemoteRequestTurnEnds } from "../Services/RemoteRequestTurnEnds.ts";
import { ScheduledRunTurnEnds } from "../Services/ScheduledRunTurnEnds.ts";
import { RealtimeVoiceDevices } from "../Services/RealtimeVoiceDevices.ts";
import {
  splitStreamingAssistantMarkdownFlush,
  STREAMING_MARKDOWN_START,
  streamingMarkdownStateAfter,
  type StreamingMarkdownState,
} from "../streamingMarkdownFlush.ts";
import {
  BackgroundWakeGrace,
  carriedBackgroundTasks,
  endsAwaitedWork,
  NO_BACKGROUND_TASKS,
  sameAwaitedBackgroundTasks,
  type SessionBackgroundTasks,
  toAwaitedBackgroundTask,
} from "../sessionBackgroundTasks.ts";

const providerTurnKey = (threadId: ThreadId, turnId: TurnId) => `${threadId}:${turnId}`;
const providerCommandId = (event: ProviderRuntimeEvent, tag: string): CommandId =>
  makeSingleUseCommandId(event.eventId, tag);

interface AssistantSegmentState {
  baseKey: string;
  nextSegmentIndex: number;
  activeMessageId: MessageId | null;
}

const TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY = 10_000;
const TURN_MESSAGE_IDS_BY_TURN_TTL = Duration.minutes(120);
const BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_CACHE_CAPACITY = 20_000;
const BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_TTL = Duration.minutes(120);
const BUFFERED_SUBAGENT_RESULT_TEXT_BY_KEY_CACHE_CAPACITY = 10_000;
const BUFFERED_SUBAGENT_RESULT_TEXT_BY_KEY_TTL = Duration.minutes(120);
const BUFFERED_PROPOSED_PLAN_BY_ID_CACHE_CAPACITY = 10_000;
const BUFFERED_PROPOSED_PLAN_BY_ID_TTL = Duration.minutes(120);
const BUFFERED_ACTIVITY_STREAM_BY_KEY_CACHE_CAPACITY = 20_000;
const BUFFERED_ACTIVITY_STREAM_BY_KEY_TTL = Duration.minutes(120);
const STREAMING_ASSISTANT_DELTA_FLUSH_INTERVAL = Duration.millis(
  ASSISTANT_STREAM_FLUSH_INTERVAL_MS,
);

const SUBAGENT_RESULT_ACTIVITY_FLUSH_INTERVAL = Duration.millis(100);
const ACTIVITY_STREAM_MIN_EMIT_INTERVAL_MS = 250;
type ContentDeltaStreamKind = Extract<
  ProviderRuntimeEvent,
  { type: "content.delta" }
>["payload"]["streamKind"];
type ActivityStreamDeltaKind = Extract<
  ContentDeltaStreamKind,
  "reasoning_summary_text" | "reasoning_text" | "command_output" | "file_change_output"
>;
const ACTIVITY_STREAM_EMIT_BYTE_THRESHOLDS = {
  reasoning_summary_text: 128,
  reasoning_text: 4096,
  command_output: 2048,
  file_change_output: 2048,
} as const satisfies Record<ActivityStreamDeltaKind, number>;
const ACTIVITY_STREAM_EMIT_LINE_THRESHOLDS = {
  reasoning_summary_text: 2,
  reasoning_text: 32,
  command_output: 8,
  file_change_output: 8,
} as const satisfies Record<ActivityStreamDeltaKind, number>;
/** Emit any new command output at least every 30s so low-volume heartbeat lines
 *  still refresh the UI's last-output timestamp and avoid false stall nudges. */
const ACTIVITY_STREAM_COMMAND_OUTPUT_HEARTBEAT_MS = 30_000;
const MAX_BUFFERED_ASSISTANT_CHARS = 24_000;
const MAX_BUFFERED_SUBAGENT_RESULT_CHARS = 120_000;
const MAX_BUFFERED_ACTIVITY_STREAM_CHARS = 4_000;
const STRICT_PROVIDER_LIFECYCLE_GUARD =
  (process.env.THREADLINES_STRICT_PROVIDER_LIFECYCLE_GUARD ??
    process.env.T3CODE_STRICT_PROVIDER_LIFECYCLE_GUARD) !== "0";

interface BufferedActivityStream {
  readonly text: string;
  readonly byteCount: number;
  readonly lineCount: number;
  readonly truncated: boolean;
  /** A tail held back because it could start a watched key (SecretScrubber.holdPiece). */
  readonly held?: HeldText | undefined;
}

interface PendingStreamingAssistantMessage {
  readonly event: ProviderRuntimeEvent;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly turnId?: TurnId;
  readonly createdAt: string;
}

interface PendingSubagentResultActivity {
  readonly event: ProviderRuntimeEvent;
  readonly threadId: ThreadId;
  readonly parentProviderThreadId?: string | undefined;
  readonly childProviderThreadId: string;
  readonly body: string;
  readonly createdAt: string;
}

interface EmittedActivityStreamCursor {
  readonly byteCount: number;
  readonly lineCount: number;
  readonly truncated: boolean;
  readonly emittedAtMs: number;
  readonly emittedWallMs: number;
}

interface PendingActivityStreamFlush {
  readonly streamKey: string;
  readonly activityRowKey: string;
  readonly event: Extract<ProviderRuntimeEvent, { readonly type: "content.delta" }>;
  readonly streamKind: ActivityStreamDeltaKind;
  readonly threadId: ThreadId;
  readonly flushAfterWallMs: number;
  readonly childProviderThreadId?: string | undefined;
}

type TurnStartRequestedDomainEvent = Extract<
  OrchestrationEvent,
  { type: "thread.turn-start-requested" }
>;
const domainCommandId = (event: TurnStartRequestedDomainEvent, tag: string): CommandId =>
  CommandId.make(`provider:${event.eventId}:${tag}`);

/** Tasks that ended while the thread still reads as waiting on them: see
 *  BackgroundWakeGrace. */
interface HeldBackgroundTasks {
  readonly event: ProviderRuntimeEvent;
  readonly tasks: SessionBackgroundTasks;
  /** The hold its timer settles; a later hold has another. */
  readonly holdId: number;
}

type RuntimeIngestionInput =
  | {
      source: "runtime";
      event: ProviderRuntimeEvent;
    }
  | {
      source: "domain";
      event: TurnStartRequestedDomainEvent;
    }
  | {
      source: "background-stop";
      threadId: ThreadId;
    }
  | {
      source: "background-settle";
      threadId: ThreadId;
      holdId: number;
    }
  | {
      source: "background-discard";
      threadId: ThreadId;
    }
  | {
      source: "flush";
      threadId: ThreadId;
    }
  | {
      source: "subagent-result-flush";
      threadId: ThreadId;
    }
  | {
      source: "activity-stream-flush";
      threadId: ThreadId;
      force?: boolean | undefined;
      done?: Deferred.Deferred<void> | undefined;
    }
  | {
      source: "side-turn-flush";
      threadId: ThreadId;
      sideTurnId: SideTurnId;
      done: Deferred.Deferred<void>;
    };

function toTurnId(value: TurnId | string | undefined): TurnId | undefined {
  return value === undefined ? undefined : TurnId.make(String(value));
}

function sameId(left: string | null | undefined, right: string | null | undefined): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return false;
  }
  return left === right;
}

function runtimeEventMatchesThreadSession(
  event: ProviderRuntimeEvent,
  session: OrchestrationThread["session"] | null | undefined,
): boolean {
  if (!session || session.providerName === null) {
    return true;
  }
  const launchingInstanceId =
    session.startup?.phase === "launching" ? session.startup.providerInstanceId : undefined;
  if (
    launchingInstanceId !== undefined &&
    event.providerInstanceId !== undefined &&
    !sameId(launchingInstanceId, event.providerInstanceId)
  ) {
    return false;
  }
  if (session.providerInstanceId !== undefined && event.providerInstanceId !== undefined) {
    return sameId(session.providerInstanceId, event.providerInstanceId);
  }
  if (session.providerInstanceId !== undefined && event.providerInstanceId === undefined) {
    return event.provider === session.providerName;
  }
  return true;
}

function hasAssistantMessageForTurn(
  messages: ReadonlyArray<OrchestrationMessage>,
  turnId: TurnId,
  options?: { readonly streamingOnly?: boolean },
): boolean {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) {
      continue;
    }
    if (message.role !== "assistant" || message.turnId !== turnId) {
      continue;
    }
    if (options?.streamingOnly === true && !message.streaming) {
      continue;
    }
    return true;
  }
  return false;
}

function findMessageById(
  messages: ReadonlyArray<OrchestrationMessage>,
  messageId: MessageId,
): OrchestrationMessage | undefined {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message?.id === messageId) {
      return message;
    }
  }
  return undefined;
}

function findProposedPlanById(
  proposedPlans: ReadonlyArray<
    Pick<
      OrchestrationProposedPlan,
      "id" | "createdAt" | "implementedAt" | "implementationThreadId" | "dismissedAt"
    >
  >,
  planId: string,
):
  | Pick<
      OrchestrationProposedPlan,
      "id" | "createdAt" | "implementedAt" | "implementationThreadId" | "dismissedAt"
    >
  | undefined {
  for (let index = 0; index < proposedPlans.length; index += 1) {
    const proposedPlan = proposedPlans[index];
    if (proposedPlan?.id === planId) {
      return proposedPlan;
    }
  }
  return undefined;
}

function hasCheckpointForTurn(
  checkpoints: ReadonlyArray<OrchestrationCheckpointSummary>,
  turnId: TurnId,
): boolean {
  for (let index = 0; index < checkpoints.length; index += 1) {
    if (checkpoints[index]?.turnId === turnId) {
      return true;
    }
  }
  return false;
}

/** Extracts per-file diff stats from a file-change item's changes, which sit
 * on `data.changes` (Claude) or `data.item.changes` (Codex item lifecycle).
 * Counts come from the entry's own numbers when it carries them and from its
 * unified `diff` body otherwise; an entry with neither is dropped. */
function checkpointFilesFromItemChanges(data: unknown): OrchestrationCheckpointFile[] {
  if (typeof data !== "object" || data === null) {
    return [];
  }
  const record = data as { readonly changes?: unknown; readonly item?: unknown };
  const item = typeof record.item === "object" && record.item !== null ? record.item : undefined;
  const changes = Array.isArray(record.changes)
    ? record.changes
    : (item as { readonly changes?: unknown } | undefined)?.changes;
  if (!Array.isArray(changes)) {
    return [];
  }
  const files: OrchestrationCheckpointFile[] = [];
  for (const entry of changes) {
    if (typeof entry !== "object" || entry === null) {
      continue;
    }
    const candidate = entry as {
      readonly path?: unknown;
      readonly kind?: unknown;
      readonly diff?: unknown;
      readonly additions?: unknown;
      readonly deletions?: unknown;
    };
    if (typeof candidate.path !== "string" || candidate.path.trim().length === 0) {
      continue;
    }
    const counts = checkpointFileCounts(candidate);
    if (!counts) {
      continue;
    }
    files.push({
      path: candidate.path,
      kind: checkpointFileKind(candidate.kind),
      additions: counts.additions,
      deletions: counts.deletions,
    });
  }
  return files;
}

function checkpointFileCounts(candidate: {
  readonly diff?: unknown;
  readonly additions?: unknown;
  readonly deletions?: unknown;
}): DiffLineStats | undefined {
  if (
    typeof candidate.additions === "number" &&
    Number.isInteger(candidate.additions) &&
    candidate.additions >= 0 &&
    typeof candidate.deletions === "number" &&
    Number.isInteger(candidate.deletions) &&
    candidate.deletions >= 0
  ) {
    return { additions: candidate.additions, deletions: candidate.deletions };
  }
  return typeof candidate.diff === "string" && candidate.diff.length > 0
    ? countUnifiedDiffStats(candidate.diff)
    : undefined;
}

/** Codex states the kind as `{ type: "add" | "delete" | "update" }`, Claude as
 * a bare string; anything else is an ordinary modification. */
function checkpointFileKind(kind: unknown): string {
  const value =
    typeof kind === "string"
      ? kind
      : typeof kind === "object" && kind !== null
        ? (kind as { readonly type?: unknown }).type
        : undefined;
  return value === "add" || value === "delete" ? value : "modified";
}

/** Claude reports per-tool-call patch stats rather than a cumulative turn
 * diff, so the turn summary is the per-path sum across every tool call seen
 * so far. Sorted by path so repeated merges stay comparable. */
function mergeTurnFileChangeEvidence(
  evidence: ReadonlyMap<string, ReadonlyArray<OrchestrationCheckpointFile>>,
): OrchestrationCheckpointFile[] {
  const byPath = new Map<string, { kind: string; additions: number; deletions: number }>();
  for (const files of evidence.values()) {
    for (const file of files) {
      const existing = byPath.get(file.path);
      if (!existing) {
        byPath.set(file.path, {
          kind: file.kind,
          additions: file.additions,
          deletions: file.deletions,
        });
        continue;
      }
      existing.additions += file.additions;
      existing.deletions += file.deletions;
      // A path created this turn stays "add" through later edits; a later
      // delete wins outright.
      existing.kind =
        file.kind === "delete" ? "delete" : existing.kind === "add" ? "add" : file.kind;
    }
  }
  return Array.from(byPath.entries(), ([path, entry]) => ({
    path,
    kind: entry.kind,
    additions: entry.additions,
    deletions: entry.deletions,
  })).toSorted((left, right) => left.path.localeCompare(right.path));
}

/** Unions a turn's cumulative provider diff with its per-item evidence. The
 * cumulative diff is git truth for every path it names, so it wins outright
 * there; per-item evidence only supplies paths the cumulative diff has not
 * caught up with yet (a child agent's edits between two emissions). */
function unionTurnDiffFiles(
  wholesale: ReadonlyArray<OrchestrationCheckpointFile>,
  itemEvidence: ReadonlyArray<OrchestrationCheckpointFile>,
): OrchestrationCheckpointFile[] {
  if (wholesale.length === 0) {
    return [...itemEvidence];
  }
  const byPath = new Map(itemEvidence.map((file) => [file.path, file] as const));
  for (const file of wholesale) {
    byPath.set(file.path, file);
  }
  return Array.from(byPath.values()).toSorted((left, right) => left.path.localeCompare(right.path));
}

function checkpointFilesEqual(
  left: ReadonlyArray<OrchestrationCheckpointFile>,
  right: ReadonlyArray<OrchestrationCheckpointFile>,
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (
      !a ||
      !b ||
      a.path !== b.path ||
      a.kind !== b.kind ||
      a.additions !== b.additions ||
      a.deletions !== b.deletions
    ) {
      return false;
    }
  }
  return true;
}

function turnScopedRuntimeEventMatchesThread(
  thread: Pick<OrchestrationThread, "latestTurn" | "session">,
  turnId: TurnId,
): boolean {
  const activeTurnId = thread.session?.activeTurnId ?? null;
  if (activeTurnId !== null) {
    return sameId(activeTurnId, turnId);
  }

  const latestTurnId = thread.latestTurn?.turnId ?? null;
  if (latestTurnId !== null) {
    return sameId(latestTurnId, turnId);
  }

  return true;
}

function maxCheckpointTurnCount(
  checkpoints: ReadonlyArray<OrchestrationCheckpointSummary>,
): number {
  let maxTurnCount = 0;
  for (let index = 0; index < checkpoints.length; index += 1) {
    const checkpoint = checkpoints[index];
    if (checkpoint && checkpoint.checkpointTurnCount > maxTurnCount) {
      maxTurnCount = checkpoint.checkpointTurnCount;
    }
  }
  return maxTurnCount;
}

type SnapshotTask = Extract<
  ProviderRuntimeEvent,
  { readonly type: "task.snapshot.updated" }
>["payload"]["tasks"][number];

/** The tasks of a provider snapshot that count, one per id. Ambient
 *  housekeeping (e.g. live-update watchers) is not work the user is waiting
 *  on, so it never holds the thread in "Background". */
const pendingSnapshotTasks = (tasks: ReadonlyArray<SnapshotTask>): ReadonlyArray<SnapshotTask> => [
  ...new Map(
    tasks.filter((task) => task.ambient !== true).map((task) => [task.taskId, task] as const),
  ).values(),
];

const leftRunningTasksOf = (pendingTasks: ReadonlyArray<SnapshotTask>) =>
  pendingTasks.filter((task) => task.awaited === false).map(toAwaitedBackgroundTask);

/**
 * Whether a session update would leave `current` as it is apart from its
 * time: every field the update sets already holds the same value there.
 */
function sessionUpdateChangesNothing(
  current: OrchestrationSession | null | undefined,
  next: Partial<OrchestrationSession>,
): boolean {
  if (current === null || current === undefined) {
    return false;
  }
  return Object.entries(next).every(([key, value]) => {
    if (key === "updatedAt") {
      return true;
    }
    if (key === "participantId") {
      return (current.participantId ?? null) === (value ?? null);
    }
    const held: unknown = current[key as keyof OrchestrationSession];
    return (
      held === value ||
      (typeof held === "object" &&
        held !== null &&
        typeof value === "object" &&
        value !== null &&
        JSON.stringify(held) === JSON.stringify(value))
    );
  });
}

function checkpointFileChangeActivity(input: {
  readonly threadId: ThreadId;
  readonly turnId: TurnId;
  readonly checkpointTurnCount: number;
  readonly files: ReadonlyArray<OrchestrationCheckpointFile>;
  readonly createdAt: string;
}): OrchestrationThreadActivity | null {
  if (input.files.length === 0) {
    return null;
  }

  return {
    id: EventId.make(
      `${CHECKPOINT_FILES_ACTIVITY_ID_PREFIX}${input.threadId}:${input.turnId}:${input.checkpointTurnCount}`,
    ),
    tone: "tool",
    kind: "tool.completed",
    summary: "Changed files",
    payload: {
      itemType: "file_change",
      status: "completed",
      title: "File change",
      data: {
        files: input.files.map((file) => ({ ...file })),
      },
    },
    turnId: input.turnId,
    createdAt: input.createdAt,
  };
}

function parseCheckpointFilesFromUnifiedDiff(diff: string): OrchestrationCheckpointFile[] {
  return parseTurnDiffFilesFromUnifiedDiff(diff).map(checkpointFileFromParsedDiff);
}

function normalizeProposedPlanMarkdown(planMarkdown: string | undefined): string | undefined {
  const trimmed = planMarkdown?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed;
}

function hasRenderableAssistantText(text: string | undefined): boolean {
  return (text?.trim().length ?? 0) > 0;
}

/**
 * Whether text has a word in it, not only markdown punctuation. A reply's
 * first words skip the flush interval only then: a lone `**` or `- ` sent
 * ahead of the word it formats would show as raw characters.
 */
function hasAssistantWords(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}

/** Providers whose file-change items carry exact per-edit stats and no turn diff. */
const PER_ITEM_DIFF_EVIDENCE_PROVIDERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "opencode",
  // Exact old/new text on every finished edit (ACP `diff` content).
  "antigravity",
  "grok",
  // Exact line counts from the stored patch or `patchSummary`; none otherwise.
  "muse",
  // Exact counts from an edit's patch and a new file's text; an overwrite
  // reports its path alone.
  "pi",
]);

function providerThreadIdFromEvent(event: ProviderRuntimeEvent): string | undefined {
  const providerThreadId = event.providerRefs?.providerThreadId?.trim();
  return providerThreadId && providerThreadId.length > 0 ? providerThreadId : undefined;
}

function childProviderThreadIdForEvent(
  event: ProviderRuntimeEvent,
  thread: Pick<OrchestrationThread, "session" | "subagents">,
): string | undefined {
  const providerThreadId = providerThreadIdFromEvent(event);
  const parentProviderThreadId = thread.session?.providerThreadId?.trim();
  if (!providerThreadId) {
    return undefined;
  }
  if (parentProviderThreadId) {
    return providerThreadId === parentProviderThreadId ? undefined : providerThreadId;
  }

  // Older projections may be missing the parent identity. In that case only
  // classify an exact provider id already recorded in the durable child roster.
  const isKnownChild = (thread.subagents ?? []).some(
    (subagent) =>
      subagent.agentThreadId === providerThreadId ||
      subagent.transcriptAgentId === providerThreadId,
  );
  return isKnownChild ? providerThreadId : undefined;
}

function recordFromUnknown(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Codex's phase for a completed assistant message: `commentary` is progress
 *  narration, `partial_answer` (0.163+) is answer text that more output or
 *  tools may follow, and `final_answer` is the turn's last word. */
type AssistantMessagePhase = "commentary" | "partial_answer" | "final_answer";

function assistantMessagePhaseFromEvent(
  event: ProviderRuntimeEvent,
): AssistantMessagePhase | undefined {
  if (event.type !== "item.completed" || event.payload.itemType !== "assistant_message") {
    return undefined;
  }

  const data = recordFromUnknown(event.payload.data);
  const item = recordFromUnknown(data?.item);
  const phase = item?.phase ?? data?.phase;
  return phase === "commentary" || phase === "partial_answer" || phase === "final_answer"
    ? phase
    : undefined;
}

function withSourceAgentThreadId(
  activity: OrchestrationThreadActivity,
  sourceAgentThreadId: string,
): OrchestrationThreadActivity {
  const payload = recordFromUnknown(activity.payload);
  return {
    ...activity,
    payload: {
      ...(payload ?? { data: activity.payload }),
      sourceAgentThreadId,
    },
  };
}

function appendSubagentResultText(existing: string | undefined, delta: string): string {
  const nextText = `${existing ?? ""}${delta}`;
  if (nextText.length <= MAX_BUFFERED_SUBAGENT_RESULT_CHARS) {
    return nextText;
  }

  const prefix = "[earlier subagent output truncated]\n\n";
  return `${prefix}${nextText.slice(nextText.length - MAX_BUFFERED_SUBAGENT_RESULT_CHARS + prefix.length)}`;
}

function subagentResultTextKey(input: {
  readonly event: ProviderRuntimeEvent;
  readonly childProviderThreadId: string;
}): string {
  return [
    input.event.threadId,
    input.event.turnId ?? "no-turn",
    input.childProviderThreadId,
    input.event.itemId ?? "no-item",
  ].join(":");
}

/** One child's answer across its messages in a turn, unlike the per-item key
 *  above. */
function subagentAnswerTextKey(input: {
  readonly event: ProviderRuntimeEvent;
  readonly childProviderThreadId: string;
}): string {
  return [input.event.threadId, input.event.turnId ?? "no-turn", input.childProviderThreadId].join(
    ":",
  );
}

/** A child's earlier partial answers followed by its next message's text. */
function joinSubagentAnswerText(earlier: string, next: string): string {
  if (!hasRenderableAssistantText(earlier)) return next;
  if (!hasRenderableAssistantText(next)) return earlier;
  return appendSubagentResultText(`${earlier.trimEnd()}\n\n`, next.trimStart());
}

function subagentResultActivityId(input: {
  readonly event: ProviderRuntimeEvent;
  readonly childProviderThreadId: string;
}): EventId {
  return EventId.make(
    [
      "activity",
      "subagent-result",
      input.event.threadId,
      input.event.turnId ?? "no-turn",
      input.childProviderThreadId,
      input.event.itemId ?? "no-item",
    ].join(":"),
  );
}

function subagentResultToolCallId(input: {
  readonly event: ProviderRuntimeEvent;
  readonly childProviderThreadId: string;
}): string {
  return [
    "subagent-response",
    input.event.turnId ?? "no-turn",
    input.childProviderThreadId,
    input.event.itemId ?? "no-item",
  ].join(":");
}

function subagentResultActivity(input: {
  readonly event: ProviderRuntimeEvent;
  readonly childProviderThreadId: string;
  readonly parentProviderThreadId?: string | undefined;
  readonly body: string;
  readonly status: "inProgress" | "completed";
  readonly createdAt: string;
}): OrchestrationThreadActivity | undefined {
  if (!hasRenderableAssistantText(input.body)) {
    return undefined;
  }

  const turnId = toTurnId(input.event.turnId);
  return {
    id: subagentResultActivityId(input),
    tone: "info",
    kind: "subagent.result",
    summary:
      input.status === "completed" ? "Subagent response ready" : "Subagent response streaming",
    payload: {
      itemType: "collab_agent_tool_call",
      // Built here rather than by the activity projection, so it carries the
      // roster's session stamp itself: a child first seen through its own
      // output would otherwise be filed under no provider.
      ...subagentSessionProviderStamp(input.event),
      status: input.status,
      sourceAgentThreadId: input.childProviderThreadId,
      data: {
        ...(input.status === "inProgress"
          ? {
              subagentLiveText: input.body,
              subagentLiveTextAt: input.createdAt,
            }
          : {}),
        item: {
          id: subagentResultToolCallId(input),
          type: "collabAgentToolCall",
          tool: "wait",
          status: input.status,
          receiverThreadIds: [input.childProviderThreadId],
          ...(input.parentProviderThreadId ? { senderThreadId: input.parentProviderThreadId } : {}),
          agentsStates: {
            [input.childProviderThreadId]: {
              status: input.status === "completed" ? "completed" : "running",
              ...(input.status === "completed" ? { message: input.body } : {}),
            },
          },
        },
      },
    },
    turnId: turnId ?? null,
    createdAt: input.createdAt,
  };
}

function proposedPlanIdForTurn(threadId: ThreadId, turnId: TurnId): string {
  return `plan:${threadId}:turn:${turnId}`;
}

function proposedPlanIdFromEvent(event: ProviderRuntimeEvent, threadId: ThreadId): string {
  const turnId = toTurnId(event.turnId);
  if (turnId) {
    return proposedPlanIdForTurn(threadId, turnId);
  }
  if (event.itemId) {
    return `plan:${threadId}:item:${event.itemId}`;
  }
  return `plan:${threadId}:event:${event.eventId}`;
}

function assistantSegmentBaseKeyFromEvent(event: ProviderRuntimeEvent): string {
  return String(event.itemId ?? event.turnId ?? event.eventId);
}

function assistantSegmentMessageId(baseKey: string, segmentIndex: number): MessageId {
  return MessageId.make(
    segmentIndex === 0 ? `assistant:${baseKey}` : `assistant:${baseKey}:segment:${segmentIndex}`,
  );
}

function activityStreamBaseKey(event: ProviderRuntimeEvent): string {
  const lane =
    event.sideTurnId !== undefined ? `side:${event.sideTurnId}` : (event.turnId ?? "thread");
  if (event.type !== "content.delta") {
    return `${event.threadId}:${lane}:${event.itemId ?? event.eventId}`;
  }

  const streamIndex = event.payload.summaryIndex ?? event.payload.contentIndex ?? 0;
  return [
    event.threadId,
    lane,
    event.itemId ?? event.eventId,
    event.payload.streamKind,
    streamIndex,
  ].join(":");
}

function activityStreamId(event: ProviderRuntimeEvent): EventId {
  return EventId.make(`activity:${activityStreamBaseKey(event)}`);
}

/**
 * Identifies the projected activity row written by an activity stream delta.
 * Reasoning summary parts (`summaryIndex` 0, 1, ...) all update one shared
 * `activity:reasoning:<threadId>:<itemId>` row, so a newer summary part
 * supersedes any deferred update from an earlier part of the same item.
 */
function activityStreamRowKey(
  event: Extract<ProviderRuntimeEvent, { readonly type: "content.delta" }>,
): string {
  if (event.payload.streamKind === "reasoning_summary_text" && event.itemId !== undefined) {
    const lane =
      event.sideTurnId !== undefined ? `side:${event.sideTurnId}` : (event.turnId ?? "thread");
    return `${event.threadId}:${lane}:${event.itemId}:reasoning_summary_text`;
  }
  return activityStreamBaseKey(event);
}

function appendActivityStreamText(
  previous: BufferedActivityStream | undefined,
  delta: string,
): BufferedActivityStream {
  const nextFullText = `${previous?.text ?? ""}${delta}`;
  const truncated =
    (previous?.truncated ?? false) || nextFullText.length > MAX_BUFFERED_ACTIVITY_STREAM_CHARS;
  const text = truncated
    ? nextFullText.slice(nextFullText.length - MAX_BUFFERED_ACTIVITY_STREAM_CHARS)
    : nextFullText;
  const byteCount = (previous?.byteCount ?? 0) + Buffer.byteLength(delta, "utf8");
  const lineCount = (previous?.lineCount ?? 0) + (delta.match(/\r\n|\r|\n/gu)?.length ?? 0);
  return {
    text,
    byteCount,
    lineCount,
    truncated,
  };
}

function shouldEmitActivityStreamSnapshot(input: {
  readonly streamKind: ActivityStreamDeltaKind;
  readonly lastEmitted: EmittedActivityStreamCursor | undefined;
  readonly next: BufferedActivityStream;
  readonly nowMs: number;
}): boolean {
  if (!input.lastEmitted) {
    return input.next.byteCount > 0 || input.next.lineCount > 0 || input.next.truncated;
  }
  if (input.next.truncated !== input.lastEmitted.truncated) {
    return true;
  }

  const byteDelta = input.next.byteCount - input.lastEmitted.byteCount;
  const lineDelta = input.next.lineCount - input.lastEmitted.lineCount;
  if (
    input.streamKind === "command_output" &&
    (byteDelta > 0 || lineDelta > 0) &&
    input.nowMs - input.lastEmitted.emittedAtMs >= ACTIVITY_STREAM_COMMAND_OUTPUT_HEARTBEAT_MS
  ) {
    return true;
  }
  return (
    byteDelta >= ACTIVITY_STREAM_EMIT_BYTE_THRESHOLDS[input.streamKind] ||
    lineDelta >= ACTIVITY_STREAM_EMIT_LINE_THRESHOLDS[input.streamKind]
  );
}

function emittedActivityStreamCursor(
  stream: BufferedActivityStream,
  emittedAtMs: number,
  emittedWallMs: number,
): EmittedActivityStreamCursor {
  return {
    byteCount: stream.byteCount,
    lineCount: stream.lineCount,
    truncated: stream.truncated,
    emittedAtMs,
    emittedWallMs,
  };
}

function isActivityStreamDeltaKind(
  streamKind: ContentDeltaStreamKind,
): streamKind is ActivityStreamDeltaKind {
  return (
    streamKind === "reasoning_summary_text" ||
    streamKind === "reasoning_text" ||
    streamKind === "command_output" ||
    streamKind === "file_change_output"
  );
}

function normalizeRuntimeTurnState(
  value: string | undefined,
): "completed" | "failed" | "interrupted" | "cancelled" {
  switch (value) {
    case "failed":
    case "interrupted":
    case "cancelled":
    case "completed":
      return value;
    default:
      return "completed";
  }
}

function orchestrationSessionStatusFromRuntimeState(
  state: "starting" | "running" | "waiting" | "ready" | "interrupted" | "stopped" | "error",
): "starting" | "running" | "ready" | "interrupted" | "stopped" | "error" {
  switch (state) {
    case "starting":
      return "starting";
    case "running":
    case "waiting":
      return "running";
    case "ready":
      return "ready";
    case "interrupted":
      return "interrupted";
    case "stopped":
      return "stopped";
    case "error":
      return "error";
  }
}

const make = Effect.gen(function* () {
  const orchestrationEngine = yield* OrchestrationEngineService;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  // Hiding a printed key: the
  // provider hook hides whole values in each event; text ingestion appends
  // piece by piece is held here, per buffer, so a key split across pieces is
  // hidden where the pieces are joined. Whole snapshots get a whole-value check.
  const secretScrubber = yield* SecretScrubber;
  /**
   * What each assistant message held back (a tail that could start a watched
   * key), by thread and message: provider item ids, and so message ids, can
   * repeat across threads. After a message completes its released tail stays,
   * so a piece that reopens it can't complete the key; the oldest entries go
   * past a cap.
   */
  type HeldAssistantTextEntry = {
    readonly threadId: ThreadId;
    readonly messageId: MessageId;
    readonly state: HeldText;
    readonly sideTurnId: SideTurnId | undefined;
    readonly participantId: ThreadParticipantId | null;
  };
  const heldAssistantText = new Map<string, HeldAssistantTextEntry>();
  const HELD_ASSISTANT_TEXT_CAP = 2_000;

  /**
   * Side answers that have written text, with the provider item that wrote
   * last. The answer is one message: an agent that writes, reads a file and
   * writes again gets a paragraph break between the two, not glued words.
   */
  type SideAnswerText = {
    readonly itemId: string | undefined;
    /** The part it wrote last, as the agent wrote it. */
    readonly part: string;
    /** Whether another part came before that one. */
    readonly laterPart: boolean;
    /** The message as stored so far, with watched keys hidden. */
    readonly stored: string;
  };
  const sideAnswersWithText = new Map<SideTurnId, SideAnswerText>();
  const SIDE_ANSWER_PART_BREAK = "\n\n";
  const heldKey = (
    threadId: ThreadId,
    messageId: MessageId,
    sideTurnId: SideTurnId | undefined,
    participantId: ThreadParticipantId | null,
  ) => `${threadId}\u0000${sideTurnId ?? ""}\u0000${participantId ?? ""}\u0000${messageId}`;
  const setHeldAssistantText = (key: string, entry: HeldAssistantTextEntry | undefined) => {
    heldAssistantText.delete(key);
    if (entry === undefined) return;
    heldAssistantText.set(key, entry);
    if (heldAssistantText.size > HELD_ASSISTANT_TEXT_CAP) {
      const oldest = heldAssistantText.keys().next().value;
      if (oldest !== undefined) heldAssistantText.delete(oldest);
    }
  };
  /** Commands and thinking streams holding a tail, by stream key: their last piece, for the release. */
  const heldActivityStreams = new Map<
    string,
    Extract<ProviderRuntimeEvent, { type: "content.delta" }>
  >();

  const providerService = yield* ProviderService;
  const projectionTurnRepository = yield* ProjectionTurnRepository;
  // Computer links, when this server has them: see RemoteRequestTurnEnds.
  const remoteRequestTurnEnds = yield* Effect.serviceOption(RemoteRequestTurnEnds);
  // Scheduled tasks, when this server has them: see ScheduledRunTurnEnds.
  const scheduledRunTurnEnds = yield* Effect.serviceOption(ScheduledRunTurnEnds);
  const realtimeVoiceDevices = yield* Effect.serviceOption(RealtimeVoiceDevices);
  const serverSettingsService = yield* ServerSettingsService;
  const agentPages = yield* AgentPages;
  const mcpApps = yield* McpApps;
  const path = yield* Path.Path;

  const turnMessageIdsByTurnKey = yield* Cache.make<string, Set<MessageId>>({
    capacity: TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY,
    timeToLive: TURN_MESSAGE_IDS_BY_TURN_TTL,
    lookup: () => Effect.succeed(new Set<MessageId>()),
  });

  const bufferedAssistantTextByMessageId = yield* Cache.make<MessageId, string>({
    capacity: BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_CACHE_CAPACITY,
    timeToLive: BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_TTL,
    lookup: () => Effect.succeed(""),
  });
  const bufferedSubagentResultTextByKey = yield* Cache.make<string, string>({
    capacity: BUFFERED_SUBAGENT_RESULT_TEXT_BY_KEY_CACHE_CAPACITY,
    timeToLive: BUFFERED_SUBAGENT_RESULT_TEXT_BY_KEY_TTL,
    lookup: () => Effect.succeed(""),
  });
  /** A child's `partial_answer` text so far this turn, by subagentAnswerTextKey.
   *  It is answer text rather than commentary, so the child's terminal result
   *  carries it ahead of the final message's own text. */
  const subagentAnswerTextByKey = yield* Cache.make<string, string>({
    capacity: BUFFERED_SUBAGENT_RESULT_TEXT_BY_KEY_CACHE_CAPACITY,
    timeToLive: BUFFERED_SUBAGENT_RESULT_TEXT_BY_KEY_TTL,
    lookup: () => Effect.succeed(""),
  });
  const emittedSubagentResultActivityKeys = yield* Cache.make<string, true>({
    capacity: BUFFERED_SUBAGENT_RESULT_TEXT_BY_KEY_CACHE_CAPACITY,
    timeToLive: BUFFERED_SUBAGENT_RESULT_TEXT_BY_KEY_TTL,
    lookup: () =>
      Effect.die(
        new Error("subagent result activity keys should only be read after they are emitted"),
      ),
  });
  const settledSubagentResultActivityKeys = yield* Cache.make<string, true>({
    capacity: BUFFERED_SUBAGENT_RESULT_TEXT_BY_KEY_CACHE_CAPACITY,
    timeToLive: BUFFERED_SUBAGENT_RESULT_TEXT_BY_KEY_TTL,
    lookup: () =>
      Effect.die(new Error("settled subagent result keys should only be read after completion")),
  });
  const pendingStreamingAssistantMessages = yield* Ref.make(
    new Map<MessageId, PendingStreamingAssistantMessage>(),
  );
  const streamingFlushQueued = yield* Ref.make(false);
  const streamingFlushRequests = yield* Queue.unbounded<void>();
  // Streaming replies that have sent text already; the rest of each waits for
  // the flush interval, while a new one's first words go out at once.
  const streamedAssistantMessageIds = yield* Cache.make<MessageId, true>({
    capacity: BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_CACHE_CAPACITY,
    timeToLive: BUFFERED_MESSAGE_TEXT_BY_MESSAGE_ID_TTL,
    lookup: () => Effect.die(new Error("streamed assistant message ids are only read with has")),
  });
  const pendingSubagentResultActivitiesByKey = yield* Ref.make(
    new Map<string, PendingSubagentResultActivity>(),
  );
  const subagentResultFlushQueued = yield* Ref.make(false);
  const subagentResultFlushRequests = yield* Queue.unbounded<void>();
  const pendingActivityStreamFlushesByKey = yield* Ref.make(
    new Map<string, PendingActivityStreamFlush>(),
  );
  const activityStreamFlushQueued = yield* Ref.make(false);
  const activityStreamFlushRequests = yield* Queue.unbounded<void>();
  // Secondary per-thread key indexes so turn/session teardown and subagent
  // sealing only visit keys for that thread instead of scanning Cache.keys().
  const turnMessageKeysByThread = new Map<ThreadId, Set<string>>();
  const assistantSegmentKeysByThread = new Map<ThreadId, Set<string>>();
  const proposedPlanKeysByThread = new Map<ThreadId, Set<string>>();
  const turnFileChangeEvidenceKeysByThread = new Map<ThreadId, Set<string>>();
  const turnWholesaleDiffKeysByThread = new Map<ThreadId, Set<string>>();
  const bufferedSubagentResultKeysByThread = new Map<ThreadId, Set<string>>();
  const subagentAnswerKeysByThread = new Map<ThreadId, Set<string>>();
  const emittedSubagentResultKeysByThread = new Map<ThreadId, Set<string>>();
  const settledSubagentResultKeysByThread = new Map<ThreadId, Set<string>>();
  const trackThreadKey = (index: Map<ThreadId, Set<string>>, threadId: ThreadId, key: string) => {
    let keys = index.get(threadId);
    if (!keys) {
      keys = new Set<string>();
      index.set(threadId, keys);
    }
    keys.add(key);
  };
  const untrackThreadKey = (index: Map<ThreadId, Set<string>>, threadId: ThreadId, key: string) => {
    const keys = index.get(threadId);
    if (!keys) return;
    keys.delete(key);
    if (keys.size === 0) {
      index.delete(threadId);
    }
  };
  const getMatchingThreadKeys = (
    index: Map<ThreadId, Set<string>>,
    threadId: ThreadId,
    prefix?: string,
  ): ReadonlyArray<string> => {
    const keys = index.get(threadId);
    if (!keys || keys.size === 0) return [];
    if (prefix === undefined) return Array.from(keys);
    const matched: Array<string> = [];
    for (const key of keys) {
      if (key.startsWith(prefix)) {
        matched.push(key);
      }
    }
    return matched;
  };
  const realtimeAssistantMessageIds = yield* Ref.make(new Map<ThreadId, MessageId>());
  // When a provider last reported a session state that matched the stored one,
  // for threads whose last reports were not stored (see the session update
  // below). The stored session's own time is older then, and an idle signal
  // must be compared with the latest report, not the latest stored one.
  const unstoredSessionReportAt = yield* Ref.make(new Map<ThreadId, string>());
  // What each streaming reply's sent batches left open (see streamingMarkdownFlush.ts).
  const streamingMarkdownStateByMessageId = yield* Ref.make(
    new Map<MessageId, StreamingMarkdownState>(),
  );

  const assistantSegmentStateByTurnKey = yield* Cache.make<string, AssistantSegmentState>({
    capacity: TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY,
    timeToLive: TURN_MESSAGE_IDS_BY_TURN_TTL,
    lookup: () =>
      Effect.die(
        new Error("assistant segment state should be read through getOption before initialization"),
      ),
  });

  const bufferedProposedPlanById = yield* Cache.make<string, { text: string; createdAt: string }>({
    capacity: BUFFERED_PROPOSED_PLAN_BY_ID_CACHE_CAPACITY,
    timeToLive: BUFFERED_PROPOSED_PLAN_BY_ID_TTL,
    lookup: () => Effect.succeed({ text: "", createdAt: "" }),
  });

  const bufferedActivityStreamByKey = yield* Cache.make<string, BufferedActivityStream>({
    capacity: BUFFERED_ACTIVITY_STREAM_BY_KEY_CACHE_CAPACITY,
    timeToLive: BUFFERED_ACTIVITY_STREAM_BY_KEY_TTL,
    lookup: () =>
      Effect.succeed({
        text: "",
        byteCount: 0,
        lineCount: 0,
        truncated: false,
      }),
  });
  const emittedActivityStreamCursorByKey = yield* Cache.make<string, EmittedActivityStreamCursor>({
    capacity: BUFFERED_ACTIVITY_STREAM_BY_KEY_CACHE_CAPACITY,
    timeToLive: BUFFERED_ACTIVITY_STREAM_BY_KEY_TTL,
    lookup: () =>
      Effect.succeed({
        byteCount: 0,
        lineCount: 0,
        truncated: false,
        emittedAtMs: 0,
        emittedWallMs: 0,
      }),
  });

  const resolveThreadDetail = Effect.fn("resolveThreadDetail")(function* (threadId: ThreadId) {
    return yield* projectionSnapshotQuery
      .getThreadDetailById(threadId, { messages: "recent", offThread: true })
      .pipe(Effect.map(Option.getOrUndefined));
  });

  /** The thread as it stands, without its history. */
  const resolveThreadState = Effect.fn("resolveThreadState")(function* (threadId: ThreadId) {
    return yield* readThreadState(projectionSnapshotQuery, threadId).pipe(
      Effect.map(Option.getOrUndefined),
    );
  });

  /**
   * Who an event is from, on a thread whose session doesn't name its
   * conversation yet (childProviderThreadIdForEvent). Every event asks until
   * it does, streamed text included, so this never reads the chat.
   */
  const resolveAttribution = Effect.fn("resolveAttribution")(function* (
    thread: Pick<OrchestrationThread, "id" | "session">,
  ) {
    const [latest, subagents] = yield* Effect.all([
      resolveThreadState(thread.id),
      readThreadSubagents(projectionSnapshotQuery, thread.id),
    ]);
    return { session: (latest ?? thread).session, subagents };
  });

  const resolveThreadShell = Effect.fn("resolveThreadShell")(function* (threadId: ThreadId) {
    // Provider events do not use sidebar line totals. Avoid expanding every turn's file list.
    return yield* projectionSnapshotQuery
      .getThreadShellById(threadId, { includeDiffStat: false })
      .pipe(Effect.map(Option.getOrUndefined));
  });

  const MAX_THREAD_INGESTION_CONTEXT_CACHE_SIZE = 512;
  const threadIngestionContextCache = new Map<ThreadId, ProjectionThreadIngestionContext>();
  const threadIngestionContextGeneration = new Map<ThreadId, number>();
  const invalidateThreadIngestionContext = (threadId: ThreadId): void => {
    threadIngestionContextCache.delete(threadId);
    threadIngestionContextGeneration.set(
      threadId,
      (threadIngestionContextGeneration.get(threadId) ?? 0) + 1,
    );
    if (threadIngestionContextGeneration.size > MAX_THREAD_INGESTION_CONTEXT_CACHE_SIZE * 2) {
      for (const key of threadIngestionContextGeneration.keys()) {
        if (!threadIngestionContextCache.has(key)) {
          threadIngestionContextGeneration.delete(key);
        }
        if (threadIngestionContextGeneration.size <= MAX_THREAD_INGESTION_CONTEXT_CACHE_SIZE) {
          break;
        }
      }
    }
  };

  const resolveThreadIngestionContext = Effect.fnUntraced(function* (
    threadId: ThreadId,
    options?: { readonly refresh?: boolean },
  ) {
    if (options?.refresh !== true) {
      const cached = threadIngestionContextCache.get(threadId);
      if (cached !== undefined) {
        return { thread: cached, fromCache: true } as const;
      }
    }
    const generationBefore = threadIngestionContextGeneration.get(threadId) ?? 0;
    const fetched = yield* projectionSnapshotQuery
      .getThreadIngestionContext(threadId)
      .pipe(Effect.map(Option.getOrUndefined));
    // Only populate the cache if no concurrent domain/runtime invalidation
    // landed while the SQLite read was in flight.
    if (fetched !== undefined) {
      if ((threadIngestionContextGeneration.get(threadId) ?? 0) === generationBefore) {
        threadIngestionContextCache.delete(threadId);
        threadIngestionContextCache.set(threadId, fetched);
        while (threadIngestionContextCache.size > MAX_THREAD_INGESTION_CONTEXT_CACHE_SIZE) {
          const oldest = threadIngestionContextCache.keys().next().value;
          if (oldest === undefined) break;
          threadIngestionContextCache.delete(oldest);
        }
      }
    } else {
      threadIngestionContextCache.delete(threadId);
    }
    return { thread: fetched, fromCache: false } as const;
  });

  // Per-turn accumulation of provider-reported file-change stats for adapters
  // that emit per-tool-call evidence (Claude) instead of cumulative turn diffs
  // (Codex). Keyed by thread:turn, then by provider item id so a re-delivered
  // item update replaces its own contribution instead of double-counting.
  const turnFileChangeEvidenceByTurnKey = yield* Cache.make<
    string,
    ReadonlyMap<string, ReadonlyArray<OrchestrationCheckpointFile>>
  >({
    capacity: TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY,
    timeToLive: TURN_MESSAGE_IDS_BY_TURN_TTL,
    lookup: () => Effect.succeed(new Map()),
  });

  // A turn's cumulative provider diff (Codex `turn.diff.updated`), kept beside
  // the per-item evidence so the two can be unioned. Codex reports the whole
  // workspace against the turn baseline, so it eventually covers child-agent
  // edits too — per-item evidence only fills the gap between emissions.
  const turnWholesaleDiffByTurnKey = yield* Cache.make<
    string,
    ReadonlyArray<OrchestrationCheckpointFile>
  >({
    capacity: TURN_MESSAGE_IDS_BY_TURN_CACHE_CAPACITY,
    timeToLive: TURN_MESSAGE_IDS_BY_TURN_TTL,
    lookup: () => Effect.succeed([]),
  });

  const readTurnFileChangeEvidence = (turnKey: string) =>
    Cache.getOption(turnFileChangeEvidenceByTurnKey, turnKey).pipe(
      Effect.map(
        Option.getOrElse(() => new Map<string, ReadonlyArray<OrchestrationCheckpointFile>>()),
      ),
    );

  const readTurnWholesaleDiff = (turnKey: string) =>
    Cache.getOption(turnWholesaleDiffByTurnKey, turnKey).pipe(
      Effect.map(Option.getOrElse((): ReadonlyArray<OrchestrationCheckpointFile> => [])),
    );

  const accumulateTurnFileChangeEvidence = (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly itemId: string;
    readonly files: ReadonlyArray<OrchestrationCheckpointFile>;
  }) =>
    Effect.gen(function* () {
      const turnKey = providerTurnKey(input.threadId, input.turnId);
      const next = new Map(yield* readTurnFileChangeEvidence(turnKey));
      next.set(input.itemId, input.files);
      trackThreadKey(turnFileChangeEvidenceKeysByThread, input.threadId, turnKey);
      yield* Cache.set(turnFileChangeEvidenceByTurnKey, turnKey, next);
      return unionTurnDiffFiles(
        yield* readTurnWholesaleDiff(turnKey),
        mergeTurnFileChangeEvidence(next),
      );
    });

  const recordWholesaleTurnDiff = (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly files: ReadonlyArray<OrchestrationCheckpointFile>;
  }) =>
    Effect.gen(function* () {
      const turnKey = providerTurnKey(input.threadId, input.turnId);
      trackThreadKey(turnWholesaleDiffKeysByThread, input.threadId, turnKey);
      yield* Cache.set(turnWholesaleDiffByTurnKey, turnKey, input.files);
      return unionTurnDiffFiles(
        input.files,
        mergeTurnFileChangeEvidence(yield* readTurnFileChangeEvidence(turnKey)),
      );
    });

  // Shared checkpoint-summary sync for provider-reported turn file evidence
  // (Codex cumulative turn diffs, Claude per-tool-call stats). First evidence
  // for a turn creates the placeholder checkpoint; later evidence refreshes
  // the stored file summary while the turn is still active. That stored
  // summary is what the sidebar rollup, the turn-changes card, shared-checkout
  // attribution at capture time, and selective revert all consume — freezing
  // it on the first snapshot under- or mis-attributes the whole turn.
  const syncProviderTurnDiffSummary = Effect.fn("syncProviderTurnDiffSummary")(function* (input: {
    readonly event: ProviderRuntimeEvent;
    readonly thread: {
      readonly id: ThreadId;
      readonly session?: { readonly activeTurnId?: TurnId | null } | null;
      readonly scheduledAttention?: { readonly turnId: TurnId | null } | null | undefined;
    };
    readonly turnId: TurnId;
    readonly files: ReadonlyArray<OrchestrationCheckpointFile>;
    readonly now: string;
  }) {
    const recordChanges = (checkpointTurnCount: number) => {
      const activity = checkpointFileChangeActivity({
        threadId: input.thread.id,
        turnId: input.turnId,
        checkpointTurnCount,
        files: input.files,
        createdAt: input.now,
      });
      if (!activity) return Effect.void;
      return orchestrationEngine
        .dispatch({
          type: "thread.activity.append",
          commandId: providerCommandId(input.event, "thread-turn-diff-file-change-activity"),
          threadId: input.thread.id,
          activity,
          createdAt: activity.createdAt,
        })
        .pipe(Effect.asVoid);
    };
    const checkpointContext = yield* projectionSnapshotQuery
      .getThreadCheckpointContext(input.thread.id)
      .pipe(Effect.map(Option.getOrUndefined));
    if (!checkpointContext || !checkoutEndsTurnsWithCheckpoints(checkpointContext)) {
      // A provider can report a diff without a file tool. Keep that evidence
      // for this check even when there will be no Git checkpoint to inspect.
      if (
        input.event.type === "turn.diff.updated" &&
        input.thread.scheduledAttention?.turnId === input.turnId
      ) {
        yield* recordChanges(0);
      }
      return;
    }

    if (hasCheckpointForTurn(checkpointContext.checkpoints, input.turnId)) {
      // Refresh instead of re-dispatching a placeholder: a duplicate
      // placeholder would fight the reactor's real capture and destabilize
      // checkpointTurnCount. Gated on the turn still being the session's
      // active turn — after completion the git-derived capture is
      // authoritative and a late notification must not clobber it.
      const activeSessionTurnId = input.thread.session?.activeTurnId ?? null;
      if (activeSessionTurnId === null || !sameId(activeSessionTurnId, input.turnId)) {
        return;
      }
      const existing = checkpointContext.checkpoints.find(
        (checkpoint) => checkpoint.turnId === input.turnId,
      );
      if (!existing || checkpointFilesEqual(existing.files, input.files)) {
        return;
      }
      yield* orchestrationEngine.dispatch({
        type: "thread.turn.diff.summary.update",
        commandId: providerCommandId(input.event, "thread-turn-diff-summary-update"),
        threadId: input.thread.id,
        turnId: input.turnId,
        files: input.files,
        createdAt: input.now,
      });
      return;
    }

    const assistantMessageId = MessageId.make(
      `assistant:${input.event.itemId ?? input.event.turnId ?? input.event.eventId}`,
    );
    const checkpointTurnCount = maxCheckpointTurnCount(checkpointContext.checkpoints) + 1;
    yield* orchestrationEngine.dispatch({
      type: "thread.turn.diff.complete",
      commandId: providerCommandId(input.event, "thread-turn-diff-complete"),
      threadId: input.thread.id,
      turnId: input.turnId,
      completedAt: input.now,
      checkpointRef: CheckpointRef.make(`provider-diff:${input.event.eventId}`),
      status: "missing",
      files: input.files,
      assistantMessageId,
      checkpointTurnCount,
      completesTurn: false,
      createdAt: input.now,
    });
    yield* recordChanges(checkpointTurnCount);
  });

  const rememberAssistantMessageId = (threadId: ThreadId, turnId: TurnId, messageId: MessageId) => {
    const turnKey = providerTurnKey(threadId, turnId);
    trackThreadKey(turnMessageKeysByThread, threadId, turnKey);
    return Cache.getOption(turnMessageIdsByTurnKey, turnKey).pipe(
      Effect.flatMap((existingIds) =>
        Cache.set(
          turnMessageIdsByTurnKey,
          turnKey,
          Option.match(existingIds, {
            onNone: () => new Set([messageId]),
            onSome: (ids) => {
              const nextIds = new Set(ids);
              nextIds.add(messageId);
              return nextIds;
            },
          }),
        ),
      ),
    );
  };

  const forgetAssistantMessageId = (threadId: ThreadId, turnId: TurnId, messageId: MessageId) => {
    const turnKey = providerTurnKey(threadId, turnId);
    return Cache.getOption(turnMessageIdsByTurnKey, turnKey).pipe(
      Effect.flatMap((existingIds) =>
        Option.match(existingIds, {
          onNone: () => Effect.void,
          onSome: (ids) => {
            const nextIds = new Set(ids);
            nextIds.delete(messageId);
            if (nextIds.size === 0) {
              untrackThreadKey(turnMessageKeysByThread, threadId, turnKey);
              return Cache.invalidate(turnMessageIdsByTurnKey, turnKey);
            }
            return Cache.set(turnMessageIdsByTurnKey, turnKey, nextIds);
          },
        }),
      ),
    );
  };

  const getAssistantMessageIdsForTurn = (threadId: ThreadId, turnId: TurnId) =>
    Cache.getOption(turnMessageIdsByTurnKey, providerTurnKey(threadId, turnId)).pipe(
      Effect.map((existingIds) =>
        Option.getOrElse(existingIds, (): Set<MessageId> => new Set<MessageId>()),
      ),
    );

  const clearAssistantMessageIdsForTurn = (threadId: ThreadId, turnId: TurnId) => {
    const turnKey = providerTurnKey(threadId, turnId);
    untrackThreadKey(turnMessageKeysByThread, threadId, turnKey);
    return Cache.invalidate(turnMessageIdsByTurnKey, turnKey);
  };

  const getAssistantSegmentStateForTurn = (threadId: ThreadId, turnId: TurnId) =>
    Cache.getOption(assistantSegmentStateByTurnKey, providerTurnKey(threadId, turnId));

  const setAssistantSegmentStateForTurn = (
    threadId: ThreadId,
    turnId: TurnId,
    state: AssistantSegmentState,
  ) => {
    const turnKey = providerTurnKey(threadId, turnId);
    trackThreadKey(assistantSegmentKeysByThread, threadId, turnKey);
    return Cache.set(assistantSegmentStateByTurnKey, turnKey, state);
  };

  const clearAssistantSegmentStateForTurn = (threadId: ThreadId, turnId: TurnId) => {
    const turnKey = providerTurnKey(threadId, turnId);
    untrackThreadKey(assistantSegmentKeysByThread, threadId, turnKey);
    return Cache.invalidate(assistantSegmentStateByTurnKey, turnKey);
  };

  const getActiveAssistantMessageIdForTurn = (threadId: ThreadId, turnId: TurnId) =>
    getAssistantSegmentStateForTurn(threadId, turnId).pipe(
      Effect.map((state) =>
        Option.flatMap(state, (entry) =>
          entry.activeMessageId ? Option.some(entry.activeMessageId) : Option.none(),
        ),
      ),
    );

  const startAssistantSegmentForTurn = (input: {
    threadId: ThreadId;
    turnId: TurnId;
    baseKey: string;
  }) =>
    getAssistantSegmentStateForTurn(input.threadId, input.turnId).pipe(
      Effect.flatMap((existingState) =>
        Effect.gen(function* () {
          const nextState = Option.match(existingState, {
            onNone: () => ({
              baseKey: input.baseKey,
              nextSegmentIndex: 1,
              activeMessageId: assistantSegmentMessageId(input.baseKey, 0),
            }),
            onSome: (state) => {
              const segmentIndex = state.baseKey === input.baseKey ? state.nextSegmentIndex : 0;
              const messageId = assistantSegmentMessageId(input.baseKey, segmentIndex);
              return {
                baseKey: input.baseKey,
                nextSegmentIndex: state.baseKey === input.baseKey ? state.nextSegmentIndex + 1 : 1,
                activeMessageId: messageId,
              } satisfies AssistantSegmentState;
            },
          });
          yield* setAssistantSegmentStateForTurn(input.threadId, input.turnId, nextState);
          return nextState.activeMessageId!;
        }),
      ),
    );

  const getOrCreateAssistantMessageId = (input: {
    threadId: ThreadId;
    event: ProviderRuntimeEvent;
    turnId?: TurnId;
  }) =>
    Effect.gen(function* () {
      if (!input.turnId) {
        return assistantSegmentMessageId(assistantSegmentBaseKeyFromEvent(input.event), 0);
      }

      const activeMessageId = yield* getActiveAssistantMessageIdForTurn(
        input.threadId,
        input.turnId,
      );
      if (Option.isSome(activeMessageId)) {
        return activeMessageId.value;
      }

      return yield* startAssistantSegmentForTurn({
        threadId: input.threadId,
        turnId: input.turnId,
        baseKey: assistantSegmentBaseKeyFromEvent(input.event),
      });
    });

  const appendBufferedAssistantText = (messageId: MessageId, delta: string) =>
    Cache.getOption(bufferedAssistantTextByMessageId, messageId).pipe(
      Effect.flatMap((existingText) =>
        Effect.gen(function* () {
          const nextText = Option.match(existingText, {
            onNone: () => delta,
            onSome: (text) => `${text}${delta}`,
          });
          if (nextText.length <= MAX_BUFFERED_ASSISTANT_CHARS) {
            yield* Cache.set(bufferedAssistantTextByMessageId, messageId, nextText);
            return "";
          }

          // Safety valve: flush full buffered text as an assistant delta to cap
          // memory. A goal marker that may end the reply still waits.
          const markerStart = possibleGoalMarkerStart(nextText) ?? 0;
          if (markerStart === 0) {
            yield* Cache.invalidate(bufferedAssistantTextByMessageId, messageId);
            return nextText;
          }
          yield* Cache.set(
            bufferedAssistantTextByMessageId,
            messageId,
            nextText.slice(markerStart),
          );
          return nextText.slice(0, markerStart);
        }),
      ),
    );

  const takeBufferedAssistantText = (messageId: MessageId) =>
    Cache.getOption(bufferedAssistantTextByMessageId, messageId).pipe(
      Effect.flatMap((existingText) =>
        Cache.invalidate(bufferedAssistantTextByMessageId, messageId).pipe(
          Effect.as(Option.getOrElse(existingText, () => "")),
        ),
      ),
    );

  const peekBufferedAssistantText = (messageId: MessageId) =>
    Cache.getOption(bufferedAssistantTextByMessageId, messageId).pipe(
      Effect.map((existingText) => Option.getOrElse(existingText, () => "")),
    );

  const replaceBufferedAssistantText = (messageId: MessageId, text: string) =>
    text.length > 0
      ? Cache.set(bufferedAssistantTextByMessageId, messageId, text)
      : Cache.invalidate(bufferedAssistantTextByMessageId, messageId);

  const clearBufferedAssistantText = (messageId: MessageId) =>
    Cache.invalidate(bufferedAssistantTextByMessageId, messageId);

  const appendBufferedSubagentResultText = (threadId: ThreadId, key: string, delta: string) =>
    Cache.getOption(bufferedSubagentResultTextByKey, key).pipe(
      Effect.flatMap((existingText) => {
        const nextText = appendSubagentResultText(Option.getOrUndefined(existingText), delta);
        trackThreadKey(bufferedSubagentResultKeysByThread, threadId, key);
        return Cache.set(bufferedSubagentResultTextByKey, key, nextText).pipe(Effect.as(nextText));
      }),
    );

  const takeBufferedSubagentResultText = (threadId: ThreadId, key: string) =>
    Cache.getOption(bufferedSubagentResultTextByKey, key).pipe(
      Effect.flatMap((existingText) => {
        untrackThreadKey(bufferedSubagentResultKeysByThread, threadId, key);
        return Cache.invalidate(bufferedSubagentResultTextByKey, key).pipe(
          Effect.as(Option.getOrElse(existingText, () => "")),
        );
      }),
    );

  /** The body a child's completed message publishes. A partial answer joins
   *  the child's answer so far and stays non-terminal; the terminal message
   *  takes every earlier partial answer; commentary stands alone. */
  const subagentAnswerBody = (input: {
    readonly threadId: ThreadId;
    readonly key: string;
    readonly phase: AssistantMessagePhase | undefined;
    readonly body: string;
  }) =>
    Effect.gen(function* () {
      if (input.phase === "commentary") {
        return input.body;
      }
      const earlier = yield* Cache.getOption(subagentAnswerTextByKey, input.key);
      const answer = joinSubagentAnswerText(
        Option.getOrElse(earlier, () => ""),
        input.body,
      );
      if (input.phase === "partial_answer") {
        trackThreadKey(subagentAnswerKeysByThread, input.threadId, input.key);
        yield* Cache.set(subagentAnswerTextByKey, input.key, answer);
      } else {
        untrackThreadKey(subagentAnswerKeysByThread, input.threadId, input.key);
        yield* Cache.invalidate(subagentAnswerTextByKey, input.key);
      }
      return answer;
    });

  /**
   * A row in the thread saying a watched key was hidden, once per name per
   * turn (shared with the provider hook's notices). None for a side answer.
   */
  const noticeHiddenSecrets = (
    event: ProviderRuntimeEvent,
    threadId: ThreadId,
    names: ReadonlyArray<string>,
  ) =>
    names.length === 0 || event.sideTurnId !== undefined
      ? Effect.void
      : Effect.forEach(
          secretScrubber.takeNotices(threadId, event.turnId, names),
          (name) =>
            orchestrationEngine
              .dispatch({
                type: "thread.activity.append",
                commandId: providerCommandId(event, `secret-hidden:${name}`),
                threadId,
                activity: {
                  id: EventId.make(`secret-hidden:${event.eventId}:${name}`),
                  tone: "warning",
                  kind: "runtime.warning",
                  summary: "Runtime warning",
                  payload: {
                    message: secretScrubber.noticeLine(name),
                    provider: event.provider,
                    detail: SECRET_HIDDEN_DETAIL,
                    warningKind: SECRET_HIDDEN_WARNING_KIND,
                  },
                  turnId: toTurnId(event.turnId) ?? null,
                  createdAt: event.createdAt,
                },
                createdAt: event.createdAt,
              })
              .pipe(
                Effect.asVoid,
                Effect.catch(() => Effect.void),
              ),
          { discard: true },
        );

  /** Hides whole watched values in an activity before it is stored. */
  const scrubActivity = (event: ProviderRuntimeEvent, activity: OrchestrationThreadActivity) => {
    const summary = secretScrubber.scrubText(activity.summary);
    const payload = secretScrubber.scrubDeep(activity.payload);
    const hidden =
      summary.names.length > 0 || payload !== activity.payload
        ? [...summary.names, ...secretScrubber.contains(activity.payload)]
        : [];
    return {
      activity:
        summary.text === activity.summary && payload === activity.payload
          ? activity
          : { ...activity, summary: summary.text, payload },
      names: [...new Set(hidden)],
      event,
    };
  };

  /**
   * Sends one piece of an assistant message's text. The piece is joined with
   * what the message held back, whole watched values in it are hidden, and a
   * tail that could start one is held back again until the next piece or the
   * message completes (releaseHeldAssistantText). A piece held whole sends
   * nothing.
   */
  const dispatchAssistantDelta = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    messageId: MessageId;
    delta: string;
    turnId?: TurnId;
    createdAt: string;
    commandTag: string;
  }) =>
    Effect.gen(function* () {
      const participantId = input.event.participantId ?? null;
      const key = heldKey(input.threadId, input.messageId, input.event.sideTurnId, participantId);
      const previous = heldAssistantText.get(key);
      const held = secretScrubber.holdPiece(previous?.state, input.delta);
      setHeldAssistantText(
        key,
        held.state === undefined
          ? undefined
          : {
              threadId: input.threadId,
              messageId: input.messageId,
              state: held.state,
              sideTurnId: input.event.sideTurnId,
              participantId,
            },
      );
      yield* noticeHiddenSecrets(input.event, input.threadId, held.names);
      if (held.out.length === 0) return;
      yield* sendAssistantDelta({ ...input, delta: held.out });
    });

  /** What a message held back, sent as its last piece just before it completes. True when there was any. */
  const releaseHeldAssistantText = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    messageId: MessageId;
    turnId?: TurnId;
    createdAt: string;
    commandTag: string;
  }) =>
    Effect.gen(function* () {
      const participantId = input.event.participantId ?? null;
      const key = heldKey(input.threadId, input.messageId, input.event.sideTurnId, participantId);
      const entry = heldAssistantText.get(key);
      const released = secretScrubber.afterRelease(entry?.state);
      // Released into this message; what it held stays as already-sent text.
      setHeldAssistantText(
        key,
        released === undefined
          ? undefined
          : {
              threadId: input.threadId,
              messageId: input.messageId,
              state: released,
              sideTurnId: input.event.sideTurnId,
              participantId,
            },
      );
      if (entry === undefined || entry.state.held.length === 0) return false;
      yield* sendAssistantDelta({
        ...input,
        delta: entry.state.held,
        commandTag: `${input.commandTag}-held`,
      });
      return true;
    });

  const sendAssistantDelta = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    messageId: MessageId;
    delta: string;
    turnId?: TurnId;
    createdAt: string;
    commandTag: string;
  }) => {
    const { sideTurnId } = input.event;
    const sideAnswer = sideTurnId === undefined ? undefined : sideAnswersWithText.get(sideTurnId);
    if (sideTurnId !== undefined && sideAnswer !== undefined) {
      sideAnswersWithText.set(sideTurnId, {
        ...sideAnswer,
        stored: `${sideAnswer.stored}${input.delta}`,
      });
    }
    const dispatch = orchestrationEngine.dispatch({
      type: "thread.message.assistant.delta",
      commandId: providerCommandId(input.event, input.commandTag),
      threadId: input.threadId,
      messageId: input.messageId,
      participantId: input.event.participantId ?? null,
      ...(input.event.sideTurnId !== undefined ? { sideTurnId: input.event.sideTurnId } : {}),
      delta: input.delta,
      ...(input.turnId ? { turnId: input.turnId } : {}),
      createdAt: input.createdAt,
    });
    // A side answer that has settled refuses late words (it may have been
    // stopped, timed out or cut off by a restart); what was still buffered
    // for it goes too.
    return input.event.sideTurnId === undefined
      ? dispatch
      : dispatch.pipe(
          Effect.asVoid,
          Effect.catch(() =>
            clearAssistantMessageState(
              input.threadId,
              input.messageId,
              input.event.sideTurnId,
              input.event.participantId ?? null,
            ),
          ),
        );
  };

  const dispatchSubagentResultActivity = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    parentProviderThreadId?: string | undefined;
    childProviderThreadId: string;
    body: string;
    status: "inProgress" | "completed";
    createdAt: string;
  }) => {
    const activity = subagentResultActivity({
      event: input.event,
      childProviderThreadId: input.childProviderThreadId,
      parentProviderThreadId: input.parentProviderThreadId,
      // The child's answer so far, joined from its pieces: one whole-value check.
      body: secretScrubber.scrubText(input.body).text,
      status: input.status,
      createdAt: input.createdAt,
    });
    if (!activity) {
      return Effect.void;
    }

    return orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: providerCommandId(
        input.event,
        input.status === "completed" ? "subagent-result-complete" : "subagent-result-update",
      ),
      threadId: input.threadId,
      activity,
      createdAt: activity.createdAt,
    });
  };

  const queuePendingSubagentResultActivity = (key: string, input: PendingSubagentResultActivity) =>
    Ref.update(pendingSubagentResultActivitiesByKey, (pending) => {
      const next = new Map(pending);
      next.set(key, input);
      return next;
    });

  const pendingSubagentResultActivities = (
    matches: (key: string, input: PendingSubagentResultActivity) => boolean = () => true,
  ) =>
    Ref.get(pendingSubagentResultActivitiesByKey).pipe(
      Effect.map((pending) => [...pending].filter(([key, input]) => matches(key, input))),
    );

  const clearPendingSubagentResultActivity = (key: string) =>
    Ref.update(pendingSubagentResultActivitiesByKey, (pending) => {
      if (!pending.has(key)) {
        return pending;
      }
      const next = new Map(pending);
      next.delete(key);
      return next;
    });

  const requestSubagentResultFlushIfNeeded = Effect.gen(function* () {
    const pending = yield* Ref.get(pendingSubagentResultActivitiesByKey);
    if (pending.size === 0) {
      return;
    }
    const shouldRequestFlush = yield* Ref.modify(subagentResultFlushQueued, (queued) =>
      queued ? ([false, true] as const) : ([true, true] as const),
    );
    if (shouldRequestFlush) {
      yield* Queue.offer(subagentResultFlushRequests, undefined);
    }
  });

  const flushPendingSubagentResultActivities = (
    matches?: (key: string, input: PendingSubagentResultActivity) => boolean,
  ) =>
    Effect.gen(function* () {
      const pending = yield* pendingSubagentResultActivities(matches);
      yield* Effect.forEach(
        pending,
        ([key, input]) =>
          dispatchSubagentResultActivity({
            ...input,
            status: "inProgress",
          }).pipe(Effect.andThen(clearPendingSubagentResultActivity(key))),
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
    });

  const flushTimedSubagentResultActivities = (threadId: ThreadId) =>
    flushPendingSubagentResultActivities((_key, pending) => pending.threadId === threadId);

  const queueSubagentResultActivity = (key: string, input: PendingSubagentResultActivity) =>
    Effect.gen(function* () {
      if (!hasRenderableAssistantText(input.body)) {
        return;
      }
      const alreadyEmitted = yield* Cache.getOption(emittedSubagentResultActivityKeys, key);
      if (Option.isNone(alreadyEmitted)) {
        yield* dispatchSubagentResultActivity({
          ...input,
          status: "inProgress",
        });
        trackThreadKey(emittedSubagentResultKeysByThread, input.threadId, key);
        yield* Cache.set(emittedSubagentResultActivityKeys, key, true);
        return;
      }
      yield* queuePendingSubagentResultActivity(key, input);
      yield* requestSubagentResultFlushIfNeeded;
    });

  /** Turn completion seals every known result item against late text deltas,
   * but retains its buffer so an out-of-order item.completed can still publish
   * the full terminal body. */
  const sealSubagentResultState = (threadId: ThreadId, prefix: string) =>
    Effect.gen(function* () {
      const keys = new Set<string>();
      yield* Ref.update(pendingSubagentResultActivitiesByKey, (pending) => {
        const next = new Map(pending);
        for (const key of next.keys()) {
          if (key.startsWith(prefix)) {
            keys.add(key);
            next.delete(key);
          }
        }
        return next;
      });
      for (const key of getMatchingThreadKeys(
        bufferedSubagentResultKeysByThread,
        threadId,
        prefix,
      )) {
        keys.add(key);
      }
      for (const key of getMatchingThreadKeys(
        emittedSubagentResultKeysByThread,
        threadId,
        prefix,
      )) {
        keys.add(key);
      }
      yield* Effect.forEach(
        keys,
        (key) => {
          trackThreadKey(settledSubagentResultKeysByThread, threadId, key);
          untrackThreadKey(emittedSubagentResultKeysByThread, threadId, key);
          return Cache.set(settledSubagentResultActivityKeys, key, true).pipe(
            Effect.andThen(Cache.invalidate(emittedSubagentResultActivityKeys, key)),
          );
        },
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
    });

  const clearSettledSubagentResultState = (threadId: ThreadId, prefix: string) =>
    Effect.gen(function* () {
      const keys = getMatchingThreadKeys(settledSubagentResultKeysByThread, threadId, prefix);
      yield* Effect.forEach(
        keys,
        (key) => {
          untrackThreadKey(settledSubagentResultKeysByThread, threadId, key);
          return Cache.invalidate(settledSubagentResultActivityKeys, key);
        },
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
    });

  const clearSubagentResultState = (threadId: ThreadId, prefix: string) =>
    Effect.gen(function* () {
      yield* Ref.update(pendingSubagentResultActivitiesByKey, (pending) => {
        const next = new Map(pending);
        for (const key of next.keys()) {
          if (key.startsWith(prefix)) {
            next.delete(key);
          }
        }
        return next;
      });

      const bufferedKeys = getMatchingThreadKeys(
        bufferedSubagentResultKeysByThread,
        threadId,
        prefix,
      );
      const answerKeys = getMatchingThreadKeys(subagentAnswerKeysByThread, threadId, prefix);
      const emittedKeys = getMatchingThreadKeys(
        emittedSubagentResultKeysByThread,
        threadId,
        prefix,
      );
      yield* Effect.forEach(
        bufferedKeys,
        (key) => {
          untrackThreadKey(bufferedSubagentResultKeysByThread, threadId, key);
          return Cache.invalidate(bufferedSubagentResultTextByKey, key);
        },
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
      yield* Effect.forEach(
        answerKeys,
        (key) => {
          untrackThreadKey(subagentAnswerKeysByThread, threadId, key);
          return Cache.invalidate(subagentAnswerTextByKey, key);
        },
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
      yield* Effect.forEach(
        emittedKeys,
        (key) => {
          untrackThreadKey(emittedSubagentResultKeysByThread, threadId, key);
          return Cache.invalidate(emittedSubagentResultActivityKeys, key);
        },
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
    });

  const requestStreamingFlushIfNeeded = Ref.modify(streamingFlushQueued, (queued) =>
    queued ? ([false, true] as const) : ([true, true] as const),
  ).pipe(
    Effect.flatMap((shouldRequest) =>
      shouldRequest
        ? Queue.offer(streamingFlushRequests, undefined).pipe(Effect.asVoid)
        : Effect.void,
    ),
  );

  const queuePendingStreamingAssistantMessage = (input: PendingStreamingAssistantMessage) =>
    Ref.update(pendingStreamingAssistantMessages, (pending) => {
      const next = new Map(pending);
      next.set(input.messageId, input);
      return next;
    }).pipe(Effect.andThen(requestStreamingFlushIfNeeded));

  const takePendingStreamingAssistantMessages = (threadId: ThreadId) =>
    Ref.modify(pendingStreamingAssistantMessages, (pending) => {
      const taken: Array<PendingStreamingAssistantMessage> = [];
      let next: Map<MessageId, PendingStreamingAssistantMessage> | undefined;
      for (const [messageId, entry] of pending) {
        if (entry.threadId !== threadId) continue;
        taken.push(entry);
        next ??= new Map(pending);
        next.delete(messageId);
      }
      return [taken, next ?? pending] as const;
    });

  const clearPendingStreamingAssistantMessage = (messageId: MessageId) =>
    Ref.update(pendingStreamingAssistantMessages, (pending) => {
      if (!pending.has(messageId)) {
        return pending;
      }
      const next = new Map(pending);
      next.delete(messageId);
      return next;
    });

  const getStreamingMarkdownState = (messageId: MessageId) =>
    Ref.get(streamingMarkdownStateByMessageId).pipe(
      Effect.map((states) => states.get(messageId) ?? STREAMING_MARKDOWN_START),
    );

  /** Records that `sentText` went out for `messageId`, after what `state` describes. */
  const recordStreamingMarkdownSent = (
    messageId: MessageId,
    state: StreamingMarkdownState,
    sentText: string,
  ) =>
    Ref.update(streamingMarkdownStateByMessageId, (states) => {
      const next = new Map(states);
      next.set(messageId, streamingMarkdownStateAfter(sentText, state));
      return next;
    });

  const clearStreamingMarkdownState = (messageId: MessageId) =>
    Ref.update(streamingMarkdownStateByMessageId, (states) => {
      if (!states.has(messageId)) {
        return states;
      }
      const next = new Map(states);
      next.delete(messageId);
      return next;
    });

  const flushPendingStreamingAssistantMessage = (
    input: PendingStreamingAssistantMessage,
    options?: { readonly onlyWithWords?: boolean },
  ) =>
    Effect.gen(function* () {
      const bufferedText = yield* peekBufferedAssistantText(input.messageId);
      const markdownState = yield* getStreamingMarkdownState(input.messageId);
      const { readyText, pendingText } = splitStreamingAssistantMarkdownFlush(
        bufferedText,
        markdownState,
      );
      if (
        !hasRenderableAssistantText(readyText) ||
        (options?.onlyWithWords === true && !hasAssistantWords(readyText))
      ) {
        return false;
      }

      yield* replaceBufferedAssistantText(input.messageId, pendingText);
      yield* recordStreamingMarkdownSent(input.messageId, markdownState, readyText);
      yield* dispatchAssistantDelta({
        ...input,
        delta: readyText,
        commandTag: "assistant-delta-stream-batch",
      });
      yield* Cache.set(streamedAssistantMessageIds, input.messageId, true);
      return true;
    });

  const flushPendingStreamingAssistantMessages = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const pendingMessages = yield* takePendingStreamingAssistantMessages(threadId);
      if (pendingMessages.length === 0) {
        return 0;
      }

      let flushedCount = 0;
      yield* Effect.forEach(
        pendingMessages,
        (pending) =>
          flushPendingStreamingAssistantMessage(pending).pipe(
            Effect.tap((flushed) =>
              flushed
                ? Effect.sync(() => {
                    flushedCount += 1;
                  })
                : Effect.void,
            ),
          ),
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
      return flushedCount;
    });

  const queueStreamingAssistantDelta = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    messageId: MessageId;
    delta: string;
    turnId?: TurnId;
    createdAt: string;
  }) =>
    Effect.gen(function* () {
      const spillChunk = yield* appendBufferedAssistantText(input.messageId, input.delta);
      if (spillChunk.length > 0) {
        yield* clearPendingStreamingAssistantMessage(input.messageId);
        yield* recordStreamingMarkdownSent(
          input.messageId,
          yield* getStreamingMarkdownState(input.messageId),
          spillChunk,
        );
        yield* dispatchAssistantDelta({
          ...input,
          delta: spillChunk,
          commandTag: "assistant-delta-stream-spill",
        });
        yield* Cache.set(streamedAssistantMessageIds, input.messageId, true);
        return;
      }

      // A reply's first words go out as soon as they render, so a slower flush
      // interval never delays them; what is held back waits for the next tick.
      if (
        !(yield* Cache.has(streamedAssistantMessageIds, input.messageId)) &&
        (yield* flushPendingStreamingAssistantMessage(input, { onlyWithWords: true }))
      ) {
        return;
      }

      yield* queuePendingStreamingAssistantMessage(input);
    });

  const appendBufferedProposedPlan = (
    threadId: ThreadId,
    planId: string,
    delta: string,
    createdAt: string,
  ) =>
    Cache.getOption(bufferedProposedPlanById, planId).pipe(
      Effect.flatMap((existingEntry) => {
        const existing = Option.getOrUndefined(existingEntry);
        trackThreadKey(proposedPlanKeysByThread, threadId, planId);
        return Cache.set(bufferedProposedPlanById, planId, {
          text: `${existing?.text ?? ""}${delta}`,
          createdAt:
            existing?.createdAt && existing.createdAt.length > 0 ? existing.createdAt : createdAt,
        });
      }),
    );

  const takeBufferedProposedPlan = (threadId: ThreadId, planId: string) =>
    Cache.getOption(bufferedProposedPlanById, planId).pipe(
      Effect.flatMap((existingEntry) => {
        untrackThreadKey(proposedPlanKeysByThread, threadId, planId);
        return Cache.invalidate(bufferedProposedPlanById, planId).pipe(
          Effect.as(Option.getOrUndefined(existingEntry)),
        );
      }),
    );

  const clearBufferedProposedPlan = (threadId: ThreadId, planId: string) => {
    untrackThreadKey(proposedPlanKeysByThread, threadId, planId);
    return Cache.invalidate(bufferedProposedPlanById, planId);
  };

  const queuePendingActivityStreamFlush = (key: string, input: PendingActivityStreamFlush) =>
    Ref.update(pendingActivityStreamFlushesByKey, (pending) => {
      const next = new Map(pending);
      for (const [existingKey, existing] of pending) {
        if (existingKey !== key && existing.activityRowKey === input.activityRowKey) {
          next.delete(existingKey);
        }
      }
      next.set(key, input);
      return next;
    });

  const clearPendingActivityStreamFlush = (key: string, expected?: PendingActivityStreamFlush) =>
    Ref.update(pendingActivityStreamFlushesByKey, (pending) => {
      const current = pending.get(key);
      if (current === undefined || (expected !== undefined && current !== expected)) {
        return pending;
      }
      const next = new Map(pending);
      next.delete(key);
      return next;
    });

  const clearPendingActivityStreamsMatching = (
    matches: (key: string, input: PendingActivityStreamFlush) => boolean,
  ) =>
    Ref.update(pendingActivityStreamFlushesByKey, (pending) => {
      let changed = false;
      const next = new Map(pending);
      for (const [key, entry] of pending) {
        if (matches(key, entry)) {
          next.delete(key);
          changed = true;
        }
      }
      return changed ? next : pending;
    });

  const requestActivityStreamFlushIfNeeded = Effect.gen(function* () {
    const pending = yield* Ref.get(pendingActivityStreamFlushesByKey);
    if (pending.size === 0) {
      return;
    }
    const shouldRequestFlush = yield* Ref.modify(activityStreamFlushQueued, (queued) =>
      queued ? ([false, true] as const) : ([true, true] as const),
    );
    if (shouldRequestFlush) {
      yield* Queue.offer(activityStreamFlushRequests, undefined);
    }
  });

  const dispatchPendingActivityStream = (pending: PendingActivityStreamFlush) =>
    Effect.gen(function* () {
      const current = yield* Cache.getOption(bufferedActivityStreamByKey, pending.streamKey).pipe(
        Effect.map(Option.getOrUndefined),
      );
      if (current === undefined) {
        return;
      }
      const lastEmitted = yield* Cache.getOption(
        emittedActivityStreamCursorByKey,
        pending.streamKey,
      ).pipe(Effect.map(Option.getOrUndefined));
      if (
        lastEmitted !== undefined &&
        lastEmitted.byteCount === current.byteCount &&
        lastEmitted.lineCount === current.lineCount &&
        lastEmitted.truncated === current.truncated
      ) {
        return;
      }

      const eventTimeMs = Date.parse(pending.event.createdAt);
      const nowMs = Number.isFinite(eventTimeMs) ? eventTimeMs : Date.now();
      const wallNowMs = yield* Clock.currentTimeMillis;
      yield* Cache.set(
        emittedActivityStreamCursorByKey,
        pending.streamKey,
        emittedActivityStreamCursor(current, nowMs, wallNowMs),
      );

      const snapshot: ProviderActivityStreamSnapshot = {
        activityId: activityStreamId(pending.event),
        streamKind: pending.streamKind,
        text: current.text,
        byteCount: current.byteCount,
        lineCount: current.lineCount,
        truncated: current.truncated,
        ...(pending.streamKind === "reasoning_text" ? { redacted: true } : {}),
      };
      const projected = projectRuntimeEventToActivities(pending.event, { stream: snapshot });
      const attributed = pending.childProviderThreadId
        ? projected.map((activity) =>
            withSourceAgentThreadId(activity, pending.childProviderThreadId!),
          )
        : projected;
      const scrubbed = attributed.map((activity) => scrubActivity(pending.event, activity));
      yield* noticeHiddenSecrets(
        pending.event,
        pending.threadId,
        scrubbed.flatMap((entry) => entry.names),
      );
      const activities = scrubbed.map((entry) => entry.activity);

      if (pending.event.sideTurnId !== undefined) {
        const sideTurnId = pending.event.sideTurnId;
        yield* Effect.forEach(activities, (activity, index) =>
          orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: providerCommandId(
              pending.event,
              index === 0
                ? "side-answer-activity-stream-flush"
                : `side-answer-activity-stream-flush-${index}`,
            ),
            threadId: pending.threadId,
            activity: {
              ...activity,
              turnId: null,
              sideTurnId,
              participantId: pending.event.participantId ?? null,
            },
            createdAt: activity.createdAt,
          }),
        ).pipe(
          Effect.asVoid,
          // Refused once the answer has settled.
          Effect.catch(() => Effect.void),
        );
        return;
      }

      yield* Effect.forEach(activities, (activity, index) =>
        orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId: providerCommandId(
            pending.event,
            index === 0 ? "thread-activity-stream-flush" : `thread-activity-stream-flush-${index}`,
          ),
          threadId: pending.threadId,
          activity:
            pending.event.participantId != null && activity.participantId === undefined
              ? { ...activity, participantId: pending.event.participantId }
              : activity,
          createdAt: activity.createdAt,
        }),
      ).pipe(Effect.asVoid);
    });

  const flushPendingActivityStreams = (
    matches: (key: string, input: PendingActivityStreamFlush) => boolean = () => true,
  ) =>
    Effect.gen(function* () {
      const pending = yield* Ref.get(pendingActivityStreamFlushesByKey).pipe(
        Effect.map((entries) => [...entries].filter(([key, input]) => matches(key, input))),
      );
      yield* Effect.forEach(
        pending,
        ([key, input]) =>
          dispatchPendingActivityStream(input).pipe(
            Effect.ensuring(clearPendingActivityStreamFlush(key, input)),
          ),
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
    });

  const flushTimedActivityStreams = (threadId: ThreadId, force = false) =>
    force
      ? flushPendingActivityStreams((_key, pending) => pending.threadId === threadId)
      : Clock.currentTimeMillis.pipe(
          Effect.flatMap((wallNowMs) =>
            flushPendingActivityStreams(
              (_key, pending) =>
                pending.threadId === threadId && pending.flushAfterWallMs <= wallNowMs,
            ),
          ),
        );

  const appendBufferedActivityStream = (
    event: ProviderRuntimeEvent,
    storedOn: ThreadId,
    options?: {
      /** The item ended: what the stream held goes into its buffer, and a snapshot is taken. */
      readonly release?: boolean | undefined;
      readonly childProviderThreadId?: string | undefined;
    },
  ): Effect.Effect<ProviderActivityStreamSnapshot | undefined> =>
    Effect.gen(function* () {
      if (event.type !== "content.delta") {
        return undefined;
      }
      const streamKind = event.payload.streamKind;
      if (!isActivityStreamDeltaKind(streamKind)) {
        return undefined;
      }
      const release = options?.release === true;

      const streamKey = activityStreamBaseKey(event);
      const previous = yield* Cache.getOption(bufferedActivityStreamByKey, streamKey).pipe(
        Effect.map(Option.getOrUndefined),
      );
      // Held before the buffer: its window can cut a key's front, and a
      // snapshot of it is dispatched whole.
      const held = release
        ? { out: previous?.held?.held ?? "", state: undefined, names: [] }
        : secretScrubber.holdPiece(previous?.held, event.payload.delta);
      yield* noticeHiddenSecrets(event, storedOn, held.names);
      if (held.state !== undefined && held.state.held.length > 0) {
        heldActivityStreams.set(streamKey, event);
      } else {
        heldActivityStreams.delete(streamKey);
      }
      const next = { ...appendActivityStreamText(previous, held.out), held: held.state };
      yield* Cache.set(bufferedActivityStreamByKey, streamKey, next);
      const lastEmitted = yield* Cache.getOption(emittedActivityStreamCursorByKey, streamKey).pipe(
        Effect.map(Option.getOrUndefined),
      );
      const eventTimeMs = Date.parse(event.createdAt);
      const nowMs = Number.isFinite(eventTimeMs) ? eventTimeMs : Date.now();
      if (
        !(release && held.out.length > 0) &&
        !shouldEmitActivityStreamSnapshot({
          streamKind,
          lastEmitted,
          next,
          nowMs,
        })
      ) {
        return undefined;
      }

      const wallNowMs = yield* Clock.currentTimeMillis;
      const rowKey = activityStreamRowKey(event);
      if (
        !release &&
        lastEmitted !== undefined &&
        wallNowMs - lastEmitted.emittedWallMs < ACTIVITY_STREAM_MIN_EMIT_INTERVAL_MS
      ) {
        yield* queuePendingActivityStreamFlush(streamKey, {
          streamKey,
          activityRowKey: rowKey,
          event,
          streamKind,
          threadId: storedOn,
          flushAfterWallMs: lastEmitted.emittedWallMs + ACTIVITY_STREAM_MIN_EMIT_INTERVAL_MS,
          ...(options?.childProviderThreadId !== undefined
            ? { childProviderThreadId: options.childProviderThreadId }
            : {}),
        });
        yield* requestActivityStreamFlushIfNeeded;
        return undefined;
      }

      yield* clearPendingActivityStreamsMatching(
        (key, pending) => key === streamKey || pending.activityRowKey === rowKey,
      );
      yield* Cache.set(
        emittedActivityStreamCursorByKey,
        streamKey,
        emittedActivityStreamCursor(next, nowMs, wallNowMs),
      );
      return {
        activityId: activityStreamId(event),
        streamKind,
        text: next.text,
        byteCount: next.byteCount,
        lineCount: next.lineCount,
        truncated: next.truncated,
        ...(streamKind === "reasoning_text" ? { redacted: true } : {}),
      } satisfies ProviderActivityStreamSnapshot;
    });

  const LAST_COMPACTION_SCOPE_CAP = 1_000;
  const lastCompactionByScope = new Map<
    string,
    { readonly activityId: EventId; readonly metadata: CompactionActivityMetadata }
  >();
  const compactionScopeKey = (
    storedOn: ThreadId,
    participantId: ThreadParticipantId | null | undefined,
    turnId: TurnId | string | undefined,
  ) => `${storedOn}\u0000${participantId ?? ""}\u0000${turnId ?? "session"}`;
  const readProjectedCompactionMetadata = (payload: unknown): CompactionActivityMetadata => {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return {};
    }
    const record = payload as Record<string, unknown>;
    return {
      ...(record.trigger === "auto" || record.trigger === "manual" || record.trigger === "idle"
        ? { trigger: record.trigger }
        : {}),
      ...(typeof record.preTokens === "number" ? { preTokens: record.preTokens } : {}),
      ...(typeof record.postTokens === "number" ? { postTokens: record.postTokens } : {}),
      ...(typeof record.durationMs === "number" ? { durationMs: record.durationMs } : {}),
      ...(typeof record.error === "string" ? { error: record.error } : {}),
    };
  };
  const rememberCompactionActivity = (key: string, activity: OrchestrationThreadActivity): void => {
    if (lastCompactionByScope.has(key)) {
      lastCompactionByScope.delete(key);
    } else if (lastCompactionByScope.size >= LAST_COMPACTION_SCOPE_CAP) {
      const oldest = lastCompactionByScope.keys().next().value;
      if (oldest !== undefined) {
        lastCompactionByScope.delete(oldest);
      }
    }
    lastCompactionByScope.set(key, {
      activityId: activity.id,
      metadata: readProjectedCompactionMetadata(activity.payload),
    });
  };

  const projectRuntimeActivities = (
    event: ProviderRuntimeEvent,
    thread: Pick<OrchestrationThread, "session" | "subagents">,
    /** The thread the activities are stored on, for the notice. */
    storedOn: ThreadId,
  ) =>
    Effect.gen(function* () {
      const childProviderThreadId = childProviderThreadIdForEvent(event, thread);
      // An item that ends takes its streams' held tails into their output first.
      const released: OrchestrationThreadActivity[] = [];
      if (event.type === "item.completed" && event.itemId !== undefined) {
        // A copy: the release below deletes from the map.
        for (const [streamKey, last] of Array.from(heldActivityStreams)) {
          if (
            last.threadId !== event.threadId ||
            last.itemId !== event.itemId ||
            last.sideTurnId !== event.sideTurnId
          ) {
            continue;
          }
          heldActivityStreams.delete(streamKey);
          const tail = {
            ...last,
            eventId: EventId.make(`${last.eventId}:held-tail`),
            payload: { ...last.payload, delta: "" },
          };
          const snapshot = yield* appendBufferedActivityStream(tail, storedOn, {
            release: true,
            childProviderThreadId,
          });
          released.push(...projectRuntimeEventToActivities(tail, { stream: snapshot }));
        }
      }
      const stream = yield* appendBufferedActivityStream(event, storedOn, {
        childProviderThreadId,
      });
      const scopeKey = compactionScopeKey(storedOn, event.participantId, event.turnId);
      const priorCompaction =
        event.type === "thread.state.changed" &&
        event.payload.state === "compacted" &&
        event.itemId === undefined
          ? lastCompactionByScope.get(scopeKey)
          : undefined;
      const projected = [
        ...released,
        ...projectRuntimeEventToActivities(event, {
          stream,
          ...(priorCompaction !== undefined
            ? {
                compactionActivityId: priorCompaction.activityId,
                preserveCompactionMetadata: priorCompaction.metadata,
              }
            : {}),
        }),
      ];
      for (const activity of projected) {
        if (activity.kind === "context-compaction") {
          rememberCompactionActivity(scopeKey, activity);
        }
      }
      if (
        event.type === "item.updated" &&
        event.itemId !== undefined &&
        projected.some((activity) => activity.kind === "thinking.progress")
      ) {
        const lane =
          event.sideTurnId !== undefined ? `side:${event.sideTurnId}` : (event.turnId ?? "thread");
        const rowKey = `${event.threadId}:${lane}:${event.itemId}:reasoning_summary_text`;
        yield* clearPendingActivityStreamsMatching(
          (_key, pending) => pending.activityRowKey === rowKey,
        );
      }
      if (event.type === "turn.completed" || event.type === "turn.aborted") {
        lastCompactionByScope.delete(scopeKey);
      } else if (event.type === "session.exited") {
        const prefix = `${storedOn}\u0000${event.participantId ?? ""}\u0000`;
        for (const key of Array.from(lastCompactionByScope.keys())) {
          if (key.startsWith(prefix)) {
            lastCompactionByScope.delete(key);
          }
        }
      }
      const activities = childProviderThreadId
        ? projected.map((activity) => withSourceAgentThreadId(activity, childProviderThreadId))
        : projected;
      // Activities are stored whole; text joined into them (a list's lines,
      // a stream's window) gets one more whole-value check.
      const scrubbed = activities.map((activity) => scrubActivity(event, activity));
      yield* noticeHiddenSecrets(
        event,
        storedOn,
        scrubbed.flatMap((entry) => entry.names),
      );
      return scrubbed.map((entry) => entry.activity);
    });

  const clearAssistantMessageState = (
    threadId: ThreadId,
    messageId: MessageId,
    sideTurnId: SideTurnId | undefined,
    participantId: ThreadParticipantId | null,
  ) =>
    Effect.sync(() => {
      // Nothing held is sent from here; what was held counts as sent text, so
      // a piece that reopens the message still can't complete a key.
      const key = heldKey(threadId, messageId, sideTurnId, participantId);
      const entry = heldAssistantText.get(key);
      const released = secretScrubber.afterRelease(entry?.state);
      setHeldAssistantText(
        key,
        entry === undefined || released === undefined ? undefined : { ...entry, state: released },
      );
    }).pipe(
      Effect.andThen(clearPendingStreamingAssistantMessage(messageId)),
      Effect.andThen(clearStreamingMarkdownState(messageId)),
      Effect.andThen(clearBufferedAssistantText(messageId)),
      Effect.andThen(Cache.invalidate(streamedAssistantMessageIds, messageId)),
    );

  const flushBufferedAssistantMessage = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    messageId: MessageId;
    turnId?: TurnId;
    createdAt: string;
    commandTag: string;
  }) =>
    Effect.gen(function* () {
      const { atWordStart } = yield* getStreamingMarkdownState(input.messageId);
      const bufferedText = withoutTrailingGoalMarker(
        yield* takeBufferedAssistantText(input.messageId),
        atWordStart,
      );
      if (!hasRenderableAssistantText(bufferedText)) {
        return false;
      }

      yield* dispatchAssistantDelta({
        ...input,
        delta: bufferedText,
      });
      return true;
    });

  const flushBufferedAssistantMessagesForTurn = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    turnId: TurnId;
    createdAt: string;
    commandTag: string;
  }) =>
    Effect.gen(function* () {
      const assistantMessageIds = yield* getAssistantMessageIdsForTurn(
        input.threadId,
        input.turnId,
      );
      const flushedMessageIds = new Set<MessageId>();
      yield* Effect.forEach(
        assistantMessageIds,
        (messageId) =>
          flushBufferedAssistantMessage({
            event: input.event,
            threadId: input.threadId,
            messageId,
            turnId: input.turnId,
            createdAt: input.createdAt,
            commandTag: input.commandTag,
          }).pipe(
            Effect.tap((flushed) =>
              flushed ? Effect.sync(() => flushedMessageIds.add(messageId)) : Effect.void,
            ),
          ),
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
      return flushedMessageIds;
    });

  const finalizeAssistantMessage = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    messageId: MessageId;
    turnId?: TurnId;
    createdAt: string;
    commandTag: string;
    finalDeltaCommandTag: string;
    fallbackText?: string;
    hasProjectedMessage?: boolean;
    completesTurn?: boolean;
  }) =>
    Effect.gen(function* () {
      const bufferedText = yield* takeBufferedAssistantText(input.messageId);
      const usesFallback =
        bufferedText.length === 0 && (input.fallbackText?.trim().length ?? 0) > 0;
      const { atWordStart } = yield* getStreamingMarkdownState(input.messageId);
      const text = usesFallback
        ? withoutTrailingGoalMarker(input.fallbackText!)
        : withoutTrailingGoalMarker(bufferedText, atWordStart);
      // The fallback is the message's whole text: what the message held of
      // earlier pieces is in it already, so it is not sent twice.
      if (usesFallback) {
        heldAssistantText.delete(
          heldKey(
            input.threadId,
            input.messageId,
            input.event.sideTurnId,
            input.event.participantId ?? null,
          ),
        );
      }
      const hasRenderableText = hasRenderableAssistantText(text);

      if (hasRenderableText) {
        yield* dispatchAssistantDelta({
          event: input.event,
          threadId: input.threadId,
          messageId: input.messageId,
          delta: text,
          ...(input.turnId ? { turnId: input.turnId } : {}),
          createdAt: input.createdAt,
          commandTag: input.finalDeltaCommandTag,
        });
      }

      const releasedHeld = yield* releaseHeldAssistantText({
        event: input.event,
        threadId: input.threadId,
        messageId: input.messageId,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        createdAt: input.createdAt,
        commandTag: input.finalDeltaCommandTag,
      });

      if (input.hasProjectedMessage || hasRenderableText || releasedHeld) {
        yield* orchestrationEngine.dispatch({
          type: "thread.message.assistant.complete",
          commandId: providerCommandId(input.event, input.commandTag),
          threadId: input.threadId,
          messageId: input.messageId,
          participantId: input.event.participantId ?? null,
          ...(input.turnId ? { turnId: input.turnId } : {}),
          completesTurn: input.completesTurn ?? false,
          createdAt: input.createdAt,
        });
      }
      yield* clearAssistantMessageState(
        input.threadId,
        input.messageId,
        input.event.sideTurnId,
        input.event.participantId ?? null,
      );
    });

  const finalizeActiveAssistantSegmentForTurn = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    turnId: TurnId;
    createdAt: string;
    commandTag: string;
    finalDeltaCommandTag: string;
    hasProjectedMessage: boolean;
    flushedMessageIds?: ReadonlySet<MessageId>;
  }) =>
    Effect.gen(function* () {
      const activeMessageId = yield* getActiveAssistantMessageIdForTurn(
        input.threadId,
        input.turnId,
      );
      if (Option.isNone(activeMessageId)) {
        return;
      }

      yield* finalizeAssistantMessage({
        event: input.event,
        threadId: input.threadId,
        messageId: activeMessageId.value,
        turnId: input.turnId,
        createdAt: input.createdAt,
        commandTag: input.commandTag,
        finalDeltaCommandTag: input.finalDeltaCommandTag,
        hasProjectedMessage:
          input.hasProjectedMessage ||
          (input.flushedMessageIds?.has(activeMessageId.value) ?? false),
      });
      yield* forgetAssistantMessageId(input.threadId, input.turnId, activeMessageId.value);

      const state = yield* getAssistantSegmentStateForTurn(input.threadId, input.turnId);
      if (Option.isSome(state)) {
        yield* setAssistantSegmentStateForTurn(input.threadId, input.turnId, {
          ...state.value,
          activeMessageId: null,
        });
      }
    });

  const upsertProposedPlan = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    threadProposedPlans: ReadonlyArray<{
      id: string;
      createdAt: string;
      implementedAt: string | null;
      implementationThreadId: ThreadId | null;
      dismissedAt: string | null;
    }>;
    planId: string;
    turnId?: TurnId;
    planMarkdown: string | undefined;
    createdAt: string;
    updatedAt: string;
  }) =>
    Effect.gen(function* () {
      // The plan is joined from pieces and stored whole: one whole-value check.
      const scrubbedPlan =
        input.planMarkdown === undefined ? undefined : secretScrubber.scrubText(input.planMarkdown);
      if (scrubbedPlan !== undefined) {
        yield* noticeHiddenSecrets(input.event, input.threadId, scrubbedPlan.names);
      }
      const planMarkdown = normalizeProposedPlanMarkdown(scrubbedPlan?.text);
      if (!planMarkdown) {
        return;
      }

      const existingPlan = findProposedPlanById(input.threadProposedPlans, input.planId);
      yield* orchestrationEngine.dispatch({
        type: "thread.proposed-plan.upsert",
        commandId: providerCommandId(input.event, "proposed-plan-upsert"),
        threadId: input.threadId,
        proposedPlan: {
          id: input.planId,
          turnId: input.turnId ?? null,
          planMarkdown,
          implementedAt: existingPlan?.implementedAt ?? null,
          implementationThreadId: existingPlan?.implementationThreadId ?? null,
          dismissedAt: existingPlan?.dismissedAt ?? null,
          createdAt: existingPlan?.createdAt ?? input.createdAt,
          updatedAt: input.updatedAt,
        },
        createdAt: input.updatedAt,
      });
    });

  const finalizeBufferedProposedPlan = (input: {
    event: ProviderRuntimeEvent;
    threadId: ThreadId;
    threadProposedPlans: ReadonlyArray<{
      id: string;
      createdAt: string;
      implementedAt: string | null;
      implementationThreadId: ThreadId | null;
      dismissedAt: string | null;
    }>;
    planId: string;
    turnId?: TurnId;
    fallbackMarkdown?: string;
    updatedAt: string;
  }) =>
    Effect.gen(function* () {
      const bufferedPlan = yield* takeBufferedProposedPlan(input.threadId, input.planId);
      const bufferedMarkdown = normalizeProposedPlanMarkdown(bufferedPlan?.text);
      const fallbackMarkdown = normalizeProposedPlanMarkdown(input.fallbackMarkdown);
      const planMarkdown = bufferedMarkdown ?? fallbackMarkdown;
      if (!planMarkdown) {
        return;
      }

      yield* upsertProposedPlan({
        event: input.event,
        threadId: input.threadId,
        threadProposedPlans: input.threadProposedPlans,
        planId: input.planId,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        planMarkdown,
        createdAt:
          bufferedPlan?.createdAt && bufferedPlan.createdAt.length > 0
            ? bufferedPlan.createdAt
            : input.updatedAt,
        updatedAt: input.updatedAt,
      });
      yield* clearBufferedProposedPlan(input.threadId, input.planId);
    });

  const clearTurnStateForSession = (
    threadId: ThreadId,
    participantId: ThreadParticipantId | null,
  ) =>
    Effect.gen(function* () {
      const fileChangeEvidenceKeys = getMatchingThreadKeys(
        turnFileChangeEvidenceKeysByThread,
        threadId,
      );
      turnFileChangeEvidenceKeysByThread.delete(threadId);
      yield* Effect.forEach(
        fileChangeEvidenceKeys,
        (key) => Cache.invalidate(turnFileChangeEvidenceByTurnKey, key),
        { concurrency: 1 },
      ).pipe(Effect.asVoid);

      const wholesaleDiffKeys = getMatchingThreadKeys(turnWholesaleDiffKeysByThread, threadId);
      turnWholesaleDiffKeysByThread.delete(threadId);
      yield* Effect.forEach(
        wholesaleDiffKeys,
        (key) => Cache.invalidate(turnWholesaleDiffByTurnKey, key),
        { concurrency: 1 },
      ).pipe(Effect.asVoid);

      const turnKeys = getMatchingThreadKeys(turnMessageKeysByThread, threadId);
      turnMessageKeysByThread.delete(threadId);
      yield* Effect.forEach(
        turnKeys,
        (key) =>
          Effect.gen(function* () {
            const messageIds = yield* Cache.getOption(turnMessageIdsByTurnKey, key);
            if (Option.isSome(messageIds)) {
              yield* Effect.forEach(
                messageIds.value,
                (messageId) =>
                  clearAssistantMessageState(threadId, messageId, undefined, participantId),
                { concurrency: 1 },
              ).pipe(Effect.asVoid);
            }

            yield* Cache.invalidate(turnMessageIdsByTurnKey, key);
          }),
        { concurrency: 1 },
      ).pipe(Effect.asVoid);

      const assistantSegmentKeys = getMatchingThreadKeys(assistantSegmentKeysByThread, threadId);
      assistantSegmentKeysByThread.delete(threadId);
      yield* Effect.forEach(
        assistantSegmentKeys,
        (key) => Cache.invalidate(assistantSegmentStateByTurnKey, key),
        { concurrency: 1 },
      ).pipe(Effect.asVoid);

      const proposedPlanKeys = getMatchingThreadKeys(proposedPlanKeysByThread, threadId);
      proposedPlanKeysByThread.delete(threadId);
      yield* Effect.forEach(
        proposedPlanKeys,
        (key) => Cache.invalidate(bufferedProposedPlanById, key),
        { concurrency: 1 },
      ).pipe(Effect.asVoid);
    });

  // ---------------------------------------------------------------------------
  // Side answers: a room agent answering read-only in its own runtime while
  // another agent holds the thread. Its events
  // carry `sideTurnId`. They become the answer message and its steps, in the
  // side answer's own lane, and never touch the session, the latest turn,
  // checkpoints, diffs, or background task counts.
  // ---------------------------------------------------------------------------

  /** The one answer message a side answer writes. */
  const sideAnswerMessageId = (sideTurnId: SideTurnId) =>
    MessageId.make(`side-answer:${sideTurnId}`);

  /**
   * What a finished side answer came to (OrchestrationMessage.headline), from
   * its last part: the ones before it say what the agent was about to do.
   * Taken only from words the stored text ends with, since those are what is
   * safe to show: a saved key that runs across two parts is hidden once they
   * are joined, and one hidden earlier may have left the scrubber's list by
   * now. Empty when there is no such line.
   */
  const sideAnswerHeadline = (answer: SideAnswerText) => {
    const part = secretScrubber.scrubText(answer.part).text.trimEnd();
    const ending = answer.laterPart ? `${SIDE_ANSWER_PART_BREAK}${part}` : part;
    if (!answer.stored.trimEnd().endsWith(ending)) return "";
    // Leaving out Markdown marks can join up a key they stood in.
    const headline = answerHeadline(part);
    return secretScrubber.scrubText(headline).names.length === 0 ? headline : "";
  };

  const sideTurnOutcome = (
    event: ProviderRuntimeEvent,
  ): { readonly outcome: OrchestrationSideTurnOutcome; readonly error?: string } | undefined => {
    switch (event.type) {
      case "turn.completed":
        return event.payload.state === "completed"
          ? { outcome: "completed" }
          : event.payload.state === "failed"
            ? {
                outcome: "failed",
                ...(event.payload.errorMessage !== undefined
                  ? { error: event.payload.errorMessage }
                  : {}),
              }
            : { outcome: "interrupted" };
      case "turn.aborted":
      case "session.exited":
        return { outcome: "interrupted" };
      case "runtime.error":
        return { outcome: "failed", error: event.payload.message };
      default:
        return undefined;
    }
  };

  const processSideTurnEvent = Effect.fnUntraced(function* (
    event: ProviderRuntimeEvent & { readonly sideTurnId: SideTurnId },
    thread: Pick<OrchestrationThread, "id" | "sideTurn" | "sideTurns" | "session" | "subagents">,
  ) {
    const { sideTurnId } = event;
    // Only a side answer in progress. One already settled is final: its
    // late output is dropped, never written over the answer.
    if (liveSideTurn(thread, sideTurnId) === undefined) {
      sideAnswersWithText.delete(sideTurnId);
      yield* clearPendingActivityStreamsMatching(
        (_key, pending) =>
          pending.threadId === thread.id && pending.event.sideTurnId === sideTurnId,
      );
      yield* clearAssistantMessageState(
        thread.id,
        sideAnswerMessageId(sideTurnId),
        sideTurnId,
        event.participantId ?? null,
      );
      return;
    }
    const messageId = sideAnswerMessageId(sideTurnId);
    const now = event.createdAt;

    if (event.type === "content.delta" && event.payload.streamKind === "assistant_text") {
      if (event.payload.delta.length === 0) {
        return;
      }
      const written = sideAnswersWithText.get(sideTurnId);
      const startsNewItem =
        event.itemId !== undefined &&
        written?.itemId !== undefined &&
        event.itemId !== written.itemId;
      sideAnswersWithText.set(sideTurnId, {
        itemId: event.itemId ?? written?.itemId,
        part: startsNewItem ? event.payload.delta : `${written?.part ?? ""}${event.payload.delta}`,
        laterPart: startsNewItem || written?.laterPart === true,
        stored: written?.stored ?? "",
      });
      yield* queueStreamingAssistantDelta({
        event,
        threadId: thread.id,
        messageId,
        delta: startsNewItem
          ? `${SIDE_ANSWER_PART_BREAK}${event.payload.delta}`
          : event.payload.delta,
        createdAt: now,
      });
      return;
    }

    if (
      event.type === "item.started" ||
      event.type === "item.updated" ||
      event.type === "item.completed" ||
      event.type === "content.delta"
    ) {
      if (event.type === "item.completed" && event.itemId !== undefined) {
        yield* flushPendingActivityStreams(
          (streamKey, pending) =>
            pending.threadId === thread.id &&
            pending.event.itemId === event.itemId &&
            pending.event.sideTurnId === sideTurnId &&
            !heldActivityStreams.has(streamKey),
        );
      }
      const activities = yield* projectRuntimeActivities(event, thread, thread.id);
      yield* Effect.forEach(activities, (activity, index) =>
        orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId: providerCommandId(
            event,
            index === 0 ? "side-answer-activity-append" : `side-answer-activity-append-${index}`,
          ),
          threadId: thread.id,
          activity: {
            ...activity,
            turnId: null,
            sideTurnId,
            participantId: event.participantId ?? null,
          },
          createdAt: activity.createdAt,
        }),
      ).pipe(
        Effect.asVoid,
        // Refused once the answer has settled.
        Effect.catch(() => Effect.void),
      );
      return;
    }

    const settled = sideTurnOutcome(event);
    if (settled === undefined) {
      return;
    }
    yield* flushPendingActivityStreams(
      (_key, pending) => pending.threadId === thread.id && pending.event.sideTurnId === sideTurnId,
    );
    // The answer is final before the side answer settles, so anyone reading
    // the settled answer reads all of it.
    const hadText = sideAnswersWithText.has(sideTurnId);
    if (hadText) {
      yield* flushBufferedAssistantMessage({
        event,
        threadId: thread.id,
        messageId,
        createdAt: now,
        commandTag: "side-answer-flush",
      });
      yield* releaseHeldAssistantText({
        event,
        threadId: thread.id,
        messageId,
        createdAt: now,
        commandTag: "side-answer-flush",
      });
      yield* clearAssistantMessageState(
        thread.id,
        messageId,
        sideTurnId,
        event.participantId ?? null,
      );
      const written = sideAnswersWithText.get(sideTurnId);
      sideAnswersWithText.delete(sideTurnId);
      yield* (
        orchestrationEngine
          .dispatch({
            type: "thread.message.assistant.complete",
            commandId: providerCommandId(event, "side-answer-complete"),
            threadId: thread.id,
            messageId,
            participantId: event.participantId ?? null,
            sideTurnId,
            completesTurn: false,
            ...(settled.outcome === "completed" && written !== undefined
              ? { headline: sideAnswerHeadline(written) }
              : {}),
            createdAt: now,
          })
          // Settled meanwhile (stopped or timed out): the settle closed it.
          .pipe(Effect.catch(() => Effect.void))
      );
    }
    yield* orchestrationEngine
      .dispatch({
        type: "thread.side-turn.settle",
        commandId: providerCommandId(event, "side-answer-settle"),
        threadId: thread.id,
        sideTurnId,
        outcome: settled.outcome,
        ...(hadText ? { answerMessageId: messageId } : {}),
        ...(settled.error !== undefined && settled.error.trim().length > 0
          ? { error: settled.error.trim().slice(0, 500) }
          : {}),
        createdAt: now,
      })
      .pipe(Effect.catch(() => Effect.void));
  });

  /**
   * Room tools: the agent a hand-off went to finished the turn it was handed,
   * and that turn's words were just flushed. The request is the one whose
   * message started this exact turn (the turn's pending message), never just
   * "a hand-off to this agent". Its reply is the turn's last saved answer,
   * read back from the thread, and goes to the agent that handed off in one
   * decider step that also settles the request. A turn that failed or was
   * interrupted settles it as failed, with no reply. Never on the session
   * going idle, which comes before buffered text is final.
   */
  const routeHandOffReply = Effect.fn("routeHandOffReply")(function* (input: {
    readonly threadId: ThreadId;
    readonly participantId: ThreadParticipantId | null;
    readonly turnId: TurnId;
    readonly completed: boolean;
    readonly createdAt: string;
    readonly preloadedDetail?: OrchestrationThread | null;
  }) {
    if (
      input.preloadedDetail !== undefined &&
      (input.preloadedDetail === null ||
        !input.preloadedDetail.agentRequests.open.some(
          (entry) =>
            entry.kind === "hand_off" &&
            entry.status === "running" &&
            (entry.to.participantId ?? null) === input.participantId,
        ))
    ) {
      return;
    }
    const detail = yield* resolveThreadDetail(input.threadId);
    if (detail === undefined || detail === null) {
      return;
    }
    const handOffs = detail.agentRequests.open.filter(
      (entry) =>
        entry.kind === "hand_off" &&
        entry.status === "running" &&
        (entry.to.participantId ?? null) === input.participantId,
    );
    if (handOffs.length === 0) {
      return;
    }
    const turn = yield* projectionTurnRepository
      .getByTurnId({ threadId: input.threadId, turnId: input.turnId })
      .pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
    const request = handOffs.find(
      (entry) => entry.requestMessageId === (turn?.pendingMessageId ?? null),
    );
    if (request === undefined) {
      return;
    }
    yield* orchestrationEngine
      .dispatch({
        type: "thread.agent-request.settle",
        commandId: CommandId.make(`server:hand-off-settle:${request.requestId}`),
        threadId: input.threadId,
        requestId: request.requestId,
        outcome: input.completed ? "answered" : "failed",
        ...(input.completed
          ? {
              reply: {
                messageId: MessageId.make(`hand-off-reply:${request.requestId}`),
                text: handOffReplyText(lastAnswerOfTurn(detail, input.turnId)),
              },
            }
          : { error: "The agent's turn did not finish." }),
        createdAt: input.createdAt,
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logInfo("provider runtime ingestion could not settle a hand-off", {
            threadId: input.threadId,
            requestId: request.requestId,
            detail: String(error),
          }),
        ),
      );
  });

  /**
   * A moved thread's carried agent session ended a turn.
   * One that succeeded proves the session: its conversation is no
   * longer owed (`resumed`). One that failed because the session's contents
   * can't be used on this account or version (isCarriedSessionRejection)
   * falls back once: the session is dropped and its cursor forgotten first,
   * and only then is the fall-back recorded, naming the message that started
   * the turn for the reactor to send again on a seeded session. A drop that
   * fails records nothing: the session stays carried, and its next refused
   * turn tries again. Any other failure is an ordinary failed turn.
   */
  const settleCarriedSession = Effect.fn("settleCarriedSession")(function* (input: {
    readonly thread: OrchestrationThread;
    /** The room agent whose session it was; null: the thread's own agent. */
    readonly participantId: ThreadParticipantId | null;
    readonly event: ProviderRuntimeEvent;
    readonly turnId: TurnId;
    readonly outcome: "completed" | "failed" | "interrupted";
    readonly error: string | undefined;
    readonly now: string;
  }) {
    const rejected =
      input.outcome === "failed" &&
      input.error !== undefined &&
      isCarriedSessionRejection(input.error);
    if (input.outcome !== "completed" && !rejected) return;
    const endedTurn = yield* projectionTurnRepository
      .getByTurnId({ threadId: input.thread.id, turnId: input.turnId })
      .pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
    // The message that started this turn. Only that one goes again; a turn
    // whose message isn't known (one the provider started) or that the user
    // already stopped sends nothing again, and the line tells the user to.
    const startedBy = endedTurn?.pendingMessageId ?? undefined;
    const stoppedByUser =
      input.thread.agentRequests.hold || input.thread.session?.stopRequestedTurnId === input.turnId;
    const resendMessageId = stoppedByUser ? undefined : startedBy;
    if (rejected) {
      // Off the ingestion queue: ending the session waits for its process,
      // whose last events come through here.
      yield* providerService
        .dropResumeCursor(participantSessionKey(input.thread.id, input.participantId))
        .pipe(
          Effect.andThen(
            orchestrationEngine.dispatch({
              type: "thread.native-session.fall-back",
              commandId: providerCommandId(input.event, "native-session-fall-back"),
              threadId: input.thread.id,
              reason: "turn_failed",
              ...(resendMessageId !== undefined
                ? { resendMessageId, chainEpoch: input.thread.agentRequests.chainEpoch }
                : {}),
              ...(input.participantId !== null ? { participantId: input.participantId } : {}),
              createdAt: input.now,
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("a carried session's refused turn couldn't fall back yet", {
              threadId: input.thread.id,
              cause: Cause.pretty(cause),
            }),
          ),
          Effect.forkDetach,
        );
      return;
    }
    // The message whose send the session proved itself on, for a revert that takes it away.
    const messageId =
      startedBy ??
      input.thread.messages.findLast(
        (message) =>
          message.role === "user" &&
          message.imported !== true &&
          (message.participantId ?? null) === input.participantId,
      )?.id;
    if (messageId === undefined) return;
    yield* orchestrationEngine.dispatch({
      type: "thread.history-seed.delivered",
      commandId: providerCommandId(input.event, "native-session-resumed"),
      threadId: input.thread.id,
      messageId,
      nativeSession: "resumed",
      ...(input.participantId !== null ? { participantId: input.participantId } : {}),
      createdAt: input.now,
    });
  });

  /**
   * Child threads: a child's turn ended and its words were just flushed (or
   * its runtime exited with the turn). If that turn answers a request its
   * parent's agent made (the request's message started it), the answer goes
   * back in one decider step that settles the request, writes the report into
   * the parent and queues it for the agent that asked; with background work
   * still owed, the answer waits for it. If the turn owed its parent a report
   * (docs/design/agent-autonomy-no-limits.md, rule 2), that report is settled
   * the same way. Never on the session going idle, which comes before
   * buffered text is final.
   */
  const routeChildReport = Effect.fn("routeChildReport")(function* (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly outcome: "completed" | "failed" | "interrupted";
    readonly error: string | undefined;
    readonly createdAt: string;
    readonly preloadedDetail?: OrchestrationThread | null;
  }) {
    if (
      input.preloadedDetail !== undefined &&
      (input.preloadedDetail === null ||
        ((input.preloadedDetail.remoteOrigin ?? null) === null &&
          input.preloadedDetail.parentThreadId === null))
    ) {
      return;
    }
    const child = yield* resolveThreadDetail(input.threadId);
    if (child === undefined || child === null) {
      return;
    }
    const childProject =
      input.outcome === "completed" &&
      child.verification?.paused !== true &&
      child.interactionMode !== "plan" &&
      !hasTerminalVerificationForTurn(child.verification, input.turnId)
        ? yield* projectionSnapshotQuery.getProjectShellById(child.projectId).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;
    const holdForVerification =
      input.outcome === "completed" &&
      childProject?.kind === "workspace" &&
      verifyProjectScripts(childProject.scripts).length > 0 &&
      child.verification?.paused !== true &&
      child.interactionMode !== "plan" &&
      !hasTerminalVerificationForTurn(child.verification, input.turnId);
    // A thread a linked computer's agent started here answers through the
    // link ledger, by the same rules.
    if ((child.remoteOrigin ?? null) !== null) {
      if (Option.isSome(remoteRequestTurnEnds)) {
        const turn = yield* projectionTurnRepository
          .getByTurnId({ threadId: input.threadId, turnId: input.turnId })
          .pipe(
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          );
        yield* remoteRequestTurnEnds.value.onTurnEnd({
          child,
          end: { turnId: input.turnId, outcome: input.outcome, error: input.error },
          pendingMessageId: turn?.pendingMessageId ?? null,
          holdForVerification,
          createdAt: input.createdAt,
        });
      }
      return;
    }
    if (child.parentThreadId === null) {
      return;
    }
    const parent = yield* resolveThreadState(child.parentThreadId);
    // Requests to a child on a linked computer are RemoteChildReactor's.
    const owned =
      parent === undefined || parent === null
        ? []
        : parent.childRequests.open.filter(
            (request) => request.childThreadId === child.id && request.remote === undefined,
          );
    if (owned.length === 0 && (child.childRequests.owedReports ?? []).length === 0) {
      return;
    }
    const turn = yield* projectionTurnRepository
      .getByTurnId({ threadId: input.threadId, turnId: input.turnId })
      .pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
    const delivery = childDeliveryForEndedTurn({
      owned,
      child,
      end: { turnId: input.turnId, outcome: input.outcome, error: input.error },
      pendingMessageId: turn?.pendingMessageId ?? null,
      awaitedBackgroundTaskCount: child.session?.awaitedBackgroundTaskCount ?? 0,
      holdForVerification,
    });
    if (delivery === null) {
      return;
    }
    yield* orchestrationEngine
      .dispatch(
        delivery.type === "thread.child-report.settle"
          ? { ...delivery, threadId: child.id, createdAt: input.createdAt }
          : { ...delivery, threadId: child.parentThreadId, createdAt: input.createdAt },
      )
      .pipe(
        Effect.catch((error) =>
          Effect.logInfo("provider runtime ingestion could not deliver a child thread's answer", {
            threadId: input.threadId,
            turnId: input.turnId,
            detail: String(error),
          }),
        ),
      );
  });

  /**
   * Child threads: a turn is starting in `threadId`, and this handler has
   * already taken every earlier turn's end, so a report the thread still owes
   * for an earlier turn will never be settled by one (a lost turn end). It is
   * settled now, as a turn that ended without being stopped (docs/design/
   * agent-autonomy-no-limits.md, rule 3). The starting turn's own entry is
   * kept, and so is the entry of a message still waiting to start (its turn
   * claims it when it starts). Only this handler sweeps: a writer outside it
   * could run ahead of a turn end it hasn't taken yet.
   */
  const sweepOwedReports = Effect.fn("sweepOwedReports")(function* (input: {
    readonly threadId: ThreadId;
    readonly turnId: TurnId;
    readonly pendingMessageId: MessageId | null;
    readonly createdAt: string;
  }) {
    const child = yield* resolveThreadState(input.threadId);
    if (child === undefined) return;
    if ((child.childRequests.owedReports ?? []).length === 0) return;
    const stale = staleOwedReports(child, {
      turnId: input.turnId,
      messageIds: input.pendingMessageId === null ? [] : [input.pendingMessageId],
    });
    for (const delivery of stale) {
      yield* orchestrationEngine
        .dispatch({ ...delivery, threadId: child.id, createdAt: input.createdAt })
        .pipe(
          Effect.catch((error) =>
            Effect.logInfo("provider runtime ingestion could not settle a child's lost report", {
              threadId: input.threadId,
              detail: String(error),
            }),
          ),
        );
    }
  });

  /**
   * A workflow run's update, recorded as the driver reported it with who runs
   * it: the agent and the provider session it lives in, so Stop and transcript
   * reads reach that owner even after another agent or provider takes the
   * thread. Only the first update's owner and turn count (applyWorkflowRunPatch).
   */
  const recordWorkflowRunUpdate = (
    event: Extract<ProviderRuntimeEvent, { readonly type: "task.workflow.updated" }>,
    /** Undefined for an archived thread, whose runs still settle. */
    thread: Effect.Success<ReturnType<typeof resolveThreadShell>>,
  ) =>
    Effect.gen(function* () {
      const participantId = event.participantId ?? null;
      // The thread's session names the run's conversation only while it is
      // the runtime that sent the update: after the slot or the provider
      // moved on, its conversation belongs to someone else.
      const providerThreadId =
        thread !== undefined &&
        participantId === sessionSlotParticipantId(thread.session) &&
        runtimeEventMatchesThreadSession(event, thread.session)
          ? (thread.session?.providerThreadId ?? undefined)
          : undefined;
      yield* orchestrationEngine.dispatch({
        type: "thread.workflow-run.record",
        commandId: providerCommandId(event, "workflow-run-record"),
        threadId: thread?.id ?? event.threadId,
        patch: {
          ...event.payload,
          turnId: toTurnId(event.turnId) ?? null,
          owner: {
            participantId,
            ...(event.providerInstanceId !== undefined
              ? { providerInstanceId: event.providerInstanceId }
              : {}),
            ...(providerThreadId ? { providerThreadId } : {}),
          },
        },
        createdAt: event.createdAt,
      });
    });

  /** What started a turn the provider began by itself, if it said. Some
   *  runtimes send `turn.started` with no payload at all. */
  const turnTriggerOf = (event: Extract<ProviderRuntimeEvent, { readonly type: "turn.started" }>) =>
    (event.payload as { readonly trigger?: TurnTrigger } | undefined)?.trigger;

  /** A note in the chat about one of an agent's check-backs. */
  const appendCheckBackActivity = (input: {
    readonly event: ProviderRuntimeEvent;
    readonly threadId: ThreadId;
    readonly kind: "check-back.fired" | "check-back.skipped" | "check-back.ended";
    readonly summary: string;
    readonly tag: string;
    readonly payload: Record<string, unknown>;
    readonly turnId: TurnId | null;
  }) =>
    orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: providerCommandId(input.event, input.tag),
      threadId: input.threadId,
      activity: {
        id: EventId.make(`${input.event.eventId}:${input.tag}`),
        tone: "info",
        kind: input.kind,
        summary: input.summary,
        payload: input.payload,
        turnId: input.turnId,
        participantId: input.event.participantId ?? null,
        createdAt: input.event.createdAt,
      },
      createdAt: input.event.createdAt,
    });

  /**
   * A finished MCP call whose tool ships an app: the call is kept for its
   * card before the step that names it is appended. A side
   * answer's call is kept for its agent's own session, never as that
   * session's, so the card asks before any of the app's calls run.
   */
  const recordMcpAppCall = (event: ProviderRuntimeEvent, threadId: ThreadId) =>
    event.type === "item.completed" && event.payload.mcpApp && event.itemId
      ? mcpApps.recordCall({
          threadId,
          toolCallId: event.itemId,
          participantId: event.participantId ?? null,
          providerInstanceId: event.providerInstanceId ?? null,
          call: event.payload.mcpApp,
          fromSideAnswer: event.sideTurnId !== undefined,
          createdAt: event.createdAt,
        })
      : Effect.void;

  /**
   * An agent's check-backs, as its runtime reported them. They belong to the
   * agent rather than the session slot: one that handed the room on still
   * has them, so they are recorded whoever holds the slot. Ones that ended
   * with the runtime get a note, so a promise to come back never just
   * disappears.
   */
  const recordCheckBacks = (
    event: Extract<ProviderRuntimeEvent, { readonly type: "session.check-backs.updated" }>,
    thread: NonNullable<Effect.Success<ReturnType<typeof resolveThreadShell>>>,
  ) =>
    Effect.gen(function* () {
      const participantId = event.participantId ?? null;
      const current = (thread.checkBacks ?? []).filter(
        (checkBack) => checkBack.participantId === participantId,
      );
      const reported = event.payload.checkBacks.map((checkBack) => ({
        ...checkBack,
        participantId,
      }));
      // A runtime that hasn't reported its own list yet may not know the jobs
      // saved to the project it restored: the ones listed stay.
      const next = event.payload.partial
        ? [
            ...reported,
            ...current
              .filter(
                (listed) =>
                  listed.durable && !reported.some((checkBack) => checkBack.id === listed.id),
              )
              .map(({ dormant: _dormant, ...listed }) => listed),
          ].toSorted((left, right) => left.scheduledFor.localeCompare(right.scheduledFor))
        : reported;
      if (!sameCheckBacks(current, next)) {
        yield* orchestrationEngine.dispatch({
          type: "thread.check-backs.set",
          commandId: providerCommandId(event, "check-backs-set"),
          threadId: thread.id,
          participantId,
          checkBacks: next,
          createdAt: event.createdAt,
        });
      }
      // A check-back set by the turn the user just stopped, reported after
      // Stop read the list: it ends as Stop's own would have.
      const session = thread.session;
      const added = next.some((checkBack) => !current.some((listed) => listed.id === checkBack.id));
      if (
        added &&
        session !== null &&
        (session.stopRequestedTurnId ?? null) !== null &&
        sessionSlotParticipantId(session) === participantId
      ) {
        yield* orchestrationEngine
          .dispatch({
            type: "thread.check-back.cancel",
            commandId: providerCommandId(event, "check-back-cancel-after-stop"),
            threadId: thread.id,
            participantId,
            stopBackgroundWork: true,
            createdAt: event.createdAt,
          })
          .pipe(Effect.ignoreCause({ log: true }));
      }
      // A move's stop ends them on purpose: it carries them.
      const movingTo = (thread.pendingMove ?? thread.move ?? null)?.target.label;
      for (const [index, ended] of (event.payload.ended ?? []).entries()) {
        yield* appendCheckBackActivity({
          event,
          threadId: thread.id,
          kind: "check-back.ended",
          summary:
            movingTo !== undefined
              ? `Check-back ended: this thread is moving to ${movingTo}`
              : "Check-back cancelled",
          tag: `check-back-ended-${index}`,
          payload: {
            scheduledFor: ended.scheduledFor,
            recurring: ended.recurring,
            ...(ended.description ? { description: ended.description } : {}),
          },
          turnId: null,
        });
      }
    });

  const dispatchRuntimeSessionSet = (
    command: Omit<
      Extract<OrchestrationCommand, { type: "thread.session.set" }>,
      "type" | "requireCurrentSession"
    >,
  ) =>
    orchestrationEngine
      .dispatch({
        ...command,
        type: "thread.session.set",
        requireCurrentSession: true,
      })
      .pipe(
        Effect.as(true),
        Effect.catchTag("OrchestrationCommandInvariantError", (error) =>
          Effect.logDebug("provider runtime ingestion skipped stale session update", {
            commandId: command.commandId,
            threadId: command.threadId,
            providerName: command.session.providerName,
            providerInstanceId: command.session.providerInstanceId,
            detail: error.detail,
          }).pipe(Effect.as(false)),
        ),
      );

  /** Records what a room agent without the session slot has left running. The
   *  decider refuses it when nothing changed, or that agent holds the slot. */
  const recordOtherAgentTasks = (
    event: ProviderRuntimeEvent,
    threadId: ThreadId,
    tasks: SessionBackgroundTasks["leftRunningTasks"],
  ) =>
    orchestrationEngine
      .dispatch({
        type: "thread.other-agent-tasks.set",
        commandId: providerCommandId(event, "other-agent-tasks-set"),
        threadId,
        participantId: event.participantId ?? null,
        tasks,
        createdAt: event.createdAt,
      })
      .pipe(
        Effect.asVoid,
        Effect.catchTag("OrchestrationCommandInvariantError", (error) =>
          Effect.logDebug("provider runtime ingestion skipped a room agent's task update", {
            threadId,
            participantId: event.participantId ?? null,
            detail: error.detail,
          }),
        ),
      );

  const backgroundWakeGrace = yield* BackgroundWakeGrace;
  const heldBackgroundTasks = new Map<ThreadId, HeldBackgroundTasks>();
  let nextBackgroundHoldId = 0;
  const backgroundSettleRequests = yield* Queue.unbounded<{
    readonly threadId: ThreadId;
    readonly holdId: number;
  }>();
  /** Threads the user stopped since their last turn: nothing wakes their agent,
   *  so the end of the work it waited on shows at once. */
  const backgroundStoppedByUser = new Set<ThreadId>();

  /** The background tasks a session has by now, the held ones left out. */
  const latestBackgroundTasks = (session: OrchestrationSession, event: ProviderRuntimeEvent) => {
    const held = heldBackgroundTasks.get(session.threadId);
    return held !== undefined &&
      (held.event.participantId ?? null) === (event.participantId ?? null)
      ? held.tasks
      : carriedBackgroundTasks(session);
  };

  const storeSessionBackgroundTasks = (input: {
    readonly event: ProviderRuntimeEvent;
    readonly session: OrchestrationSession;
    readonly next: SessionBackgroundTasks;
    readonly at: string;
  }) => {
    const stored = carriedBackgroundTasks(input.session);
    // Compared as a list, not a count: one agent finishing as a command
    // starts changes what the thread waits on without changing how much.
    if (
      input.next.pendingBackgroundTaskCount === stored.pendingBackgroundTaskCount &&
      input.next.awaitedBackgroundTaskCount === stored.awaitedBackgroundTaskCount &&
      sameAwaitedBackgroundTasks(
        input.next.awaitedBackgroundTasks,
        stored.awaitedBackgroundTasks,
      ) &&
      sameAwaitedBackgroundTasks(input.next.leftRunningTasks, stored.leftRunningTasks)
    ) {
      return Effect.void;
    }
    return dispatchRuntimeSessionSet({
      commandId: providerCommandId(input.event, "background-tasks-session-set"),
      threadId: input.session.threadId,
      session: {
        ...withoutLaunchMark(input.session),
        participantId: input.event.participantId ?? null,
        ...input.next,
        updatedAt: input.at,
      },
      createdAt: input.at,
    }).pipe(
      Effect.flatMap((applied) =>
        // Refused when another agent took the slot in the meantime.
        applied
          ? Effect.void
          : recordOtherAgentTasks(input.event, input.session.threadId, input.next.leftRunningTasks),
      ),
    );
  };

  /** Records a session's background tasks, holding back the end of the last
   *  one its agent waited on until the agent wakes or the grace runs out. */
  const updateSessionBackgroundTasks = (input: {
    readonly event: ProviderRuntimeEvent;
    readonly session: OrchestrationSession;
    readonly next: SessionBackgroundTasks;
    readonly at: string;
  }) =>
    Effect.gen(function* () {
      const { event, session, next } = input;
      const held = heldBackgroundTasks.get(session.threadId);
      if (
        backgroundStoppedByUser.has(session.threadId) ||
        !endsAwaitedWork(session, carriedBackgroundTasks(session), next)
      ) {
        heldBackgroundTasks.delete(session.threadId);
        yield* storeSessionBackgroundTasks(input);
        return;
      }
      // Another update during a hold keeps the hold's own end.
      const holdId = held?.holdId ?? ++nextBackgroundHoldId;
      heldBackgroundTasks.set(session.threadId, { event, tasks: next, holdId });
      if (held === undefined) {
        yield* Queue.offer(backgroundSettleRequests, { threadId: session.threadId, holdId });
      }
    });

  /** The agent did not wake in time, or the user stopped it: the tasks a hold
   *  kept back are gone from the thread too. */
  const settleHeldBackgroundTasks = Effect.fnUntraced(function* (
    threadId: ThreadId,
    holdId?: number,
  ) {
    const held = heldBackgroundTasks.get(threadId);
    if (held === undefined || (holdId !== undefined && held.holdId !== holdId)) {
      return;
    }
    heldBackgroundTasks.delete(threadId);
    const { thread } = yield* resolveThreadIngestionContext(threadId, { refresh: true });
    const session = thread?.session ?? null;
    if (
      session === null ||
      (held.event.participantId ?? null) !== sessionSlotParticipantId(session) ||
      !runtimeEventMatchesThreadSession(held.event, session)
    ) {
      return;
    }
    yield* storeSessionBackgroundTasks({
      event: held.event,
      session,
      next: held.tasks,
      at: DateTime.formatIso(yield* DateTime.now),
    });
  });

  const processContentDeltaEvent = Effect.fnUntraced(function* (
    event: Extract<ProviderRuntimeEvent, { readonly type: "content.delta" }>,
  ) {
    let resolved = yield* resolveThreadIngestionContext(event.threadId);
    let thread = resolved.thread;
    if (!thread) return;
    const needsFreshContext = (candidate: ProjectionThreadIngestionContext) => {
      if (event.sideTurnId !== undefined) {
        return !candidate.sideTurns.some((st) => st.sideTurnId === event.sideTurnId);
      }
      if ((event.participantId ?? null) !== sessionSlotParticipantId(candidate.session)) {
        return true;
      }
      if (
        STRICT_PROVIDER_LIFECYCLE_GUARD &&
        !runtimeEventMatchesThreadSession(event, candidate.session)
      ) {
        return true;
      }
      if (
        providerThreadIdFromEvent(event) !== undefined &&
        !candidate.session?.providerThreadId?.trim()
      ) {
        return true;
      }
      return false;
    };
    if (resolved.fromCache && needsFreshContext(thread)) {
      resolved = yield* resolveThreadIngestionContext(event.threadId, { refresh: true });
      thread = resolved.thread;
      if (!thread) return;
    }
    if (event.sideTurnId !== undefined) {
      yield* processSideTurnEvent({ ...event, sideTurnId: event.sideTurnId }, thread);
      return;
    }
    if ((event.participantId ?? null) !== sessionSlotParticipantId(thread.session)) {
      yield* Effect.logDebug("provider runtime ingestion ignored an idle room agent's event", {
        eventId: event.eventId,
        eventType: event.type,
        threadId: thread.id,
        participantId: event.participantId ?? null,
      });
      return;
    }
    if (
      STRICT_PROVIDER_LIFECYCLE_GUARD &&
      !runtimeEventMatchesThreadSession(event, thread.session)
    ) {
      yield* Effect.logDebug("provider runtime ingestion ignored stale provider event", {
        eventId: event.eventId,
        eventType: event.type,
        eventProvider: event.provider,
        eventProviderInstanceId: event.providerInstanceId,
        threadId: thread.id,
        sessionProvider: thread.session?.providerName,
        sessionProviderInstanceId: thread.session?.providerInstanceId,
      });
      return;
    }

    const attributionThread =
      providerThreadIdFromEvent(event) !== undefined && !thread.session?.providerThreadId?.trim()
        ? yield* resolveAttribution(thread)
        : thread;
    const now = event.createdAt;

    if (event.payload.streamKind === "assistant_text" && event.payload.delta.length > 0) {
      const assistantDelta = event.payload.delta;
      const childProviderThreadId = childProviderThreadIdForEvent(event, attributionThread);
      if (childProviderThreadId) {
        const bufferKey = subagentResultTextKey({ event, childProviderThreadId });
        const settled = yield* Cache.getOption(settledSubagentResultActivityKeys, bufferKey);
        if (Option.isNone(settled)) {
          const body = yield* appendBufferedSubagentResultText(
            thread.id,
            bufferKey,
            assistantDelta,
          );
          yield* queueSubagentResultActivity(bufferKey, {
            event,
            threadId: thread.id,
            parentProviderThreadId: thread.session?.providerThreadId ?? undefined,
            childProviderThreadId,
            body,
            createdAt: now,
          });
        }
      } else {
        const turnId = toTurnId(event.turnId);
        const assistantMessageId =
          event.raw?.method === "thread/realtime/transcript/delta"
            ? yield* Ref.modify(realtimeAssistantMessageIds, (current) => {
                const existing = current.get(thread.id);
                if (existing) {
                  return [existing, current] as const;
                }
                const created = MessageId.make(`assistant:realtime:${thread.id}:${event.eventId}`);
                const next = new Map(current);
                next.set(thread.id, created);
                return [created, next] as const;
              })
            : yield* getOrCreateAssistantMessageId({
                threadId: thread.id,
                event,
                ...(turnId ? { turnId } : {}),
              });
        if (turnId) {
          yield* rememberAssistantMessageId(thread.id, turnId, assistantMessageId);
        }

        const assistantDeliveryMode: AssistantDeliveryMode = yield* Effect.map(
          serverSettingsService.readStored,
          (settings) => (settings.enableAssistantStreaming ? "streaming" : "buffered"),
        );
        if (assistantDeliveryMode === "buffered") {
          const spillChunk = yield* appendBufferedAssistantText(assistantMessageId, assistantDelta);
          if (spillChunk.length > 0) {
            yield* dispatchAssistantDelta({
              event,
              threadId: thread.id,
              messageId: assistantMessageId,
              delta: spillChunk,
              ...(turnId ? { turnId } : {}),
              createdAt: now,
              commandTag: "assistant-delta-buffer-spill",
            });
          }
        } else {
          yield* queueStreamingAssistantDelta({
            event,
            threadId: thread.id,
            messageId: assistantMessageId,
            delta: assistantDelta,
            ...(turnId ? { turnId } : {}),
            createdAt: now,
          });
        }
      }
      return;
    }

    if (event.payload.streamKind === "assistant_text") {
      return;
    }

    const activities = yield* projectRuntimeActivities(event, attributionThread, thread.id);
    yield* Effect.forEach(activities, (activity) =>
      orchestrationEngine.dispatch({
        type: "thread.activity.append",
        commandId: providerCommandId(event, "thread-activity-append"),
        threadId: thread.id,
        activity:
          event.participantId != null && activity.participantId === undefined
            ? { ...activity, participantId: event.participantId }
            : activity,
        createdAt: activity.createdAt,
      }),
    ).pipe(Effect.asVoid);
  });

  const processRuntimeEvent = (event: ProviderRuntimeEvent) =>
    Effect.gen(function* () {
      // Realtime audio/item traffic is intentionally in-memory only. Keep this
      // guard ahead of every projection lookup or orchestration dispatch so a
      // future generic branch cannot accidentally persist high-rate PCM.
      if (
        event.type === "thread.realtime.audio.delta" ||
        event.type === "thread.realtime.item-added"
      ) {
        return;
      }
      // High-frequency streaming deltas only need the active thread's session
      // guards and live side-turns, avoiding full shell hydration and diff-stat
      // rollups on every chunk.
      if (event.type === "content.delta") {
        yield* processContentDeltaEvent(event);
        return;
      }
      // Non-delta runtime events can mutate session/side-turn projection state;
      // drop any cached delta context for this thread so the next delta reads fresh state.
      invalidateThreadIngestionContext(event.threadId);
      const thread = yield* resolveThreadShell(event.threadId);
      // A workflow run keeps running in the runtime that started it after its
      // agent hands the thread on, or the thread moves to another provider,
      // so its updates are recorded before the slot and session checks below,
      // which would drop them as an idle agent's or a stale session's. An
      // archived thread (no active shell) still gets them: archiving stops
      // its runtimes, and the runs must say so when it comes back.
      if (event.type === "task.workflow.updated") {
        yield* recordWorkflowRunUpdate(event, thread).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("provider runtime ingestion could not record a workflow run", {
              threadId: event.threadId,
              cause: Cause.pretty(cause),
            }),
          ),
        );
        return;
      }
      // A runtime that ended can no longer fire any check-back still listed
      // for its agent (saved jobs stay listed as dormant; session-only ones
      // drop). Handle before the slot, active-session, and archive guards so
      // non-slot room agents, switched providers, and archived threads never
      // leave saved check-backs looking live.
      if (event.type === "session.exited" && event.sideTurnId === undefined) {
        const exitThread =
          thread ??
          Option.getOrUndefined(
            yield* readThreadState(projectionSnapshotQuery, event.threadId, {
              includeArchived: true,
            }).pipe(Effect.orElseSucceed(() => Option.none())),
          );
        if (exitThread !== undefined) {
          const participantId = event.participantId ?? null;
          // What it left running ended with it, whoever holds the thread now.
          if (
            exitThread.session?.otherAgentsLeftRunningTasks?.some(
              (task) => task.participantId === participantId,
            )
          ) {
            yield* recordOtherAgentTasks(event, exitThread.id, []);
          }
          const current = (exitThread.checkBacks ?? []).filter(
            (checkBack) => checkBack.participantId === participantId,
          );
          if (current.length > 0) {
            const dormant = markCheckBacksDormant(exitThread.checkBacks ?? [], participantId);
            if (!sameCheckBacks(current, dormant)) {
              yield* orchestrationEngine
                .dispatch({
                  type: "thread.check-backs.set",
                  commandId: providerCommandId(event, "check-backs-dormant"),
                  threadId: exitThread.id,
                  participantId,
                  checkBacks: dormant,
                  createdAt: event.createdAt,
                })
                .pipe(Effect.asVoid, Effect.ignoreCause({ log: true }));
            }
          }
        }
      }
      if (!thread) return;
      if (event.sideTurnId !== undefined) {
        yield* recordMcpAppCall(event, thread.id);
        yield* processSideTurnEvent({ ...event, sideTurnId: event.sideTurnId }, thread);
        return;
      }
      if (event.type === "session.check-backs.updated") {
        yield* recordCheckBacks(event, thread);
        return;
      }
      if (event.type === "turn.prompt-suggestion.updated") {
        const suggestionText =
          typeof event.payload.suggestion === "string" ? event.payload.suggestion : null;
        if (suggestionText !== null && isAttachmentBootstrapPromptEcho(suggestionText)) {
          yield* Effect.logDebug(
            "provider runtime ingestion ignored attachment-placeholder prompt suggestion",
            {
              eventId: event.eventId,
              threadId: thread.id,
              turnId: event.turnId,
            },
          );
          return;
        }
        const eventParticipantId = event.participantId ?? null;
        const participantSelection =
          eventParticipantId === null
            ? thread.modelSelection
            : thread.participants.find(
                (entry) => entry.id === eventParticipantId && entry.leftAt === null,
              )?.modelSelection;
        if (participantSelection === undefined) {
          yield* Effect.logDebug(
            "provider runtime ingestion ignored a departed room agent's event",
            {
              eventId: event.eventId,
              eventType: event.type,
              threadId: thread.id,
              participantId: eventParticipantId,
            },
          );
          return;
        }
        const holdsSlot = eventParticipantId === sessionSlotParticipantId(thread.session);
        const turnId = toTurnId(event.turnId);
        let projectedTurn:
          | Effect.Success<ReturnType<typeof projectionTurnRepository.getByTurnId>>
          | undefined;
        let detail: Effect.Success<ReturnType<typeof resolveThreadDetail>> | undefined;
        if (holdsSlot) {
          if (
            STRICT_PROVIDER_LIFECYCLE_GUARD &&
            !runtimeEventMatchesThreadSession(event, thread.session)
          ) {
            yield* Effect.logDebug("provider runtime ingestion ignored stale provider event", {
              eventId: event.eventId,
              eventType: event.type,
              eventProvider: event.provider,
              eventProviderInstanceId: event.providerInstanceId,
              threadId: thread.id,
              sessionProvider: thread.session?.providerName,
              sessionProviderInstanceId: thread.session?.providerInstanceId,
            });
            return;
          }
        } else {
          // A room agent's background prompt suggestion can finish after
          // another agent takes the session slot. Keep it only for an active
          // participant's own completed turn on its current provider instance.
          const matchesInstance =
            !STRICT_PROVIDER_LIFECYCLE_GUARD ||
            event.providerInstanceId === undefined ||
            sameId(event.providerInstanceId, participantSelection.instanceId);
          projectedTurn =
            turnId !== undefined && matchesInstance
              ? yield* projectionTurnRepository
                  .getByTurnId({ threadId: thread.id, turnId })
                  .pipe(Effect.orElseSucceed(() => Option.none()))
              : Option.none();
          detail =
            Option.isSome(projectedTurn) && projectedTurn.value.state === "completed"
              ? yield* resolveThreadDetail(thread.id)
              : undefined;
          const turnOwnerMessage =
            detail !== undefined && Option.isSome(projectedTurn)
              ? ((projectedTurn.value.assistantMessageId !== null
                  ? findMessageById(detail.messages, projectedTurn.value.assistantMessageId)
                  : undefined) ??
                (projectedTurn.value.pendingMessageId !== null
                  ? findMessageById(detail.messages, projectedTurn.value.pendingMessageId)
                  : undefined) ??
                detail.messages.find(
                  (message) =>
                    message.role === "assistant" &&
                    message.sideTurnId === undefined &&
                    message.turnId === turnId,
                ))
              : undefined;
          const ownsTurn =
            turnOwnerMessage !== undefined &&
            (turnOwnerMessage.participantId ?? null) === eventParticipantId;
          if (!matchesInstance || !ownsTurn) {
            yield* Effect.logDebug(
              "provider runtime ingestion ignored an idle room agent's event",
              {
                eventId: event.eventId,
                eventType: event.type,
                threadId: thread.id,
                participantId: eventParticipantId,
              },
            );
            return;
          }
        }
        if (suggestionText !== null && turnId !== undefined) {
          if (projectedTurn === undefined) {
            projectedTurn = yield* projectionTurnRepository
              .getByTurnId({ threadId: thread.id, turnId })
              .pipe(Effect.orElseSucceed(() => Option.none()));
          }
          if (detail === undefined) {
            detail = yield* resolveThreadDetail(thread.id);
          }
          const boundMessageId = Option.isSome(projectedTurn)
            ? projectedTurn.value.pendingMessageId
            : null;
          const canUsePendingTurnStart =
            boundMessageId === null &&
            holdsSlot &&
            thread.latestTurn?.turnId === turnId &&
            (Option.isNone(projectedTurn) || projectedTurn.value.providerInitiated !== true);
          const pendingMessageId =
            boundMessageId ??
            (canUsePendingTurnStart
              ? Option.getOrNull(
                  yield* projectionTurnRepository
                    .getPendingTurnStartByThreadId({ threadId: thread.id })
                    .pipe(
                      Effect.map(Option.map((pending) => pending.messageId)),
                      Effect.orElseSucceed(() => Option.none()),
                    ),
                )
              : null);
          const turnUserMessages =
            detail === undefined
              ? []
              : detail.messages.filter(
                  (message) =>
                    message.role === "user" &&
                    message.sideTurnId === undefined &&
                    ((pendingMessageId !== null && message.id === pendingMessageId) ||
                      message.turnId === turnId),
                );
          if (repeatsAttachmentPrompt(turnUserMessages, suggestionText)) {
            yield* Effect.logDebug(
              "provider runtime ingestion ignored attachment-echo prompt suggestion",
              {
                eventId: event.eventId,
                threadId: thread.id,
                turnId,
              },
            );
            return;
          }
        }
        // Only compare against the slot session's providerThreadId when this
        // agent holds the slot; another agent's session would misattribute it
        // as a subagent.
        const attribution = holdsSlot
          ? providerThreadIdFromEvent(event) !== undefined &&
            !thread.session?.providerThreadId?.trim()
            ? (detail ?? (yield* resolveAttribution(thread)))
            : thread
          : { session: null, subagents: [] };
        const activities = yield* projectRuntimeActivities(event, attribution, thread.id);
        yield* Effect.forEach(activities, (activity) =>
          orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: providerCommandId(event, "thread-activity-append"),
            threadId: thread.id,
            activity:
              event.participantId != null && activity.participantId === undefined
                ? { ...activity, participantId: event.participantId }
                : activity,
            createdAt: activity.createdAt,
          }),
        ).pipe(Effect.asVoid);
        return;
      }
      // A thread moving or moved to another computer is frozen here: its
      // runtime was stopped at the freeze, and a turn one starts by itself
      // anyway is refused and stopped.
      if (
        (thread.move ?? null) !== null &&
        event.type === "turn.started" &&
        event.turnId !== undefined
      ) {
        const key = participantSessionKey(thread.id, event.participantId ?? null);
        yield* turnAdmission.decide(key, event.turnId, "rejected");
        yield* providerService
          .interruptTurn({ threadId: key, turnId: event.turnId })
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach);
        return;
      }
      // In a room, only the agent holding the session slot is working; an
      // idle agent's runtime (starting up, being reaped, finishing stray
      // background work) must not overwrite the working agent's state.
      // Exception: the agent that owns the thread's goal may still report
      // goal updates or clears after another agent takes the slot.
      const eventParticipantId = event.participantId ?? null;
      // As they stood before this event settled any.
      let loadedSubagents: NonNullable<OrchestrationThread["subagents"]> | undefined;
      const settleLiveSubagents = Effect.fn("settleLiveSubagents")(function* (options: {
        readonly commandTag: string;
        readonly summary: string;
        readonly status: "completed" | "interrupted";
        readonly belongsToLifecycle: (
          subagent: NonNullable<OrchestrationThread["subagents"]>[number],
        ) => boolean;
      }) {
        loadedSubagents ??= yield* readThreadSubagents(projectionSnapshotQuery, thread.id);
        const liveSubagents = loadedSubagents.filter(
          (subagent) =>
            (subagent.status === "starting" ||
              subagent.status === "running" ||
              subagent.status === "waiting") &&
            (subagent.agentThreadId !== null || subagent.spawnCallId !== null) &&
            options.belongsToLifecycle(subagent),
        );
        for (const [index, subagent] of liveSubagents.entries()) {
          yield* orchestrationEngine.dispatch({
            type: "thread.activity.append",
            commandId: providerCommandId(event, `${options.commandTag}-${index}`),
            threadId: thread.id,
            activity: {
              id: EventId.make(`${event.eventId}:${options.commandTag}:${index}`),
              tone: "info",
              kind: "subagent.metadata",
              summary: options.summary,
              payload: {
                ...(subagent.agentThreadId ? { agentThreadId: subagent.agentThreadId } : {}),
                ...(subagent.spawnCallId ? { callId: subagent.spawnCallId } : {}),
                status: options.status,
              },
              turnId: subagent.turnId,
              createdAt: event.createdAt,
            },
            createdAt: event.createdAt,
          });
        }
      });

      const completedTurnState =
        event.type === "turn.completed" ? normalizeRuntimeTurnState(event.payload.state) : null;
      const turnWasInterrupted =
        event.type === "turn.aborted" ||
        completedTurnState === "interrupted" ||
        completedTurnState === "cancelled";
      // An interrupted turn takes every agent of the turn down with it. A
      // turn that ended on its own can only have outlived a foreground
      // agent by losing its stop event, because a foreground spawn blocks
      // the turn until it returns. Background agents (spawned in the
      // background, or moved there mid-run) legitimately keep working after
      // the turn that spawned them, and Codex never says which is which, so
      // only agents the provider marked foreground are settled here.
      const settleSubagentsOfTurn = (turnId: TurnId) =>
        settleLiveSubagents(
          turnWasInterrupted
            ? {
                commandTag: "subagent-turn-aborted",
                summary: "Subagent interrupted with its parent turn",
                status: "interrupted",
                belongsToLifecycle: (subagent) => sameId(subagent.turnId, turnId),
              }
            : {
                commandTag: "subagent-turn-settled",
                summary: "Subagent settled with its parent turn",
                status: completedTurnState === "completed" ? "completed" : "interrupted",
                belongsToLifecycle: (subagent) =>
                  subagent.isBackgrounded === false && sameId(subagent.turnId, turnId),
              },
        );
      // The session can go to another agent or login before a turn's end is
      // read. That session is no longer this event's to change, but the turn
      // and the agents it was waiting for still end.
      const endTurnOfReplacedSession = Effect.fn("endTurnOfReplacedSession")(function* () {
        const turnId = toTurnId(event.turnId);
        if ((event.type !== "turn.completed" && event.type !== "turn.aborted") || !turnId) return;
        const stored = yield* projectionTurnRepository.getByTurnId({ threadId: thread.id, turnId });
        if (Option.isNone(stored)) return;
        yield* flushPendingActivityStreams(
          (_key, pending) =>
            pending.threadId === thread.id &&
            pending.event.sideTurnId === undefined &&
            sameId(pending.event.turnId, turnId),
        );
        yield* flushPendingSubagentResultActivities(
          (_key, pending) => pending.threadId === thread.id && sameId(pending.event.turnId, turnId),
        );
        yield* settleSubagentsOfTurn(turnId);
        yield* sealSubagentResultState(thread.id, `${thread.id}:${turnId}:`);
        if (stored.value.state !== "running") return;
        const state =
          event.type === "turn.completed"
            ? turnEndStateFromRuntime(event.payload.state)
            : "interrupted";
        // In a git checkout the checkpoint reactor ends the others.
        if (
          state !== "interrupted" &&
          checkoutEndsTurnsWithCheckpoints(
            yield* projectionSnapshotQuery
              .getThreadCheckpointContext(thread.id)
              .pipe(Effect.map(Option.getOrUndefined)),
          )
        ) {
          return;
        }
        yield* orchestrationEngine.dispatch({
          type: "thread.turn.complete",
          commandId: providerCommandId(event, "turn-complete-replaced-session"),
          threadId: thread.id,
          turnId,
          state,
          completedAt: event.createdAt,
          createdAt: event.createdAt,
        });
      });
      const isGoalOwnerUpdate =
        (event.type === "goal.updated" || event.type === "goal.cleared") &&
        thread.goal !== null &&
        thread.goal.participantId !== undefined &&
        thread.goal.participantId === eventParticipantId &&
        (thread.goal.providerInstanceId === undefined ||
          event.providerInstanceId === undefined ||
          thread.goal.providerInstanceId === event.providerInstanceId);
      if (!isGoalOwnerUpdate && eventParticipantId !== sessionSlotParticipantId(thread.session)) {
        // A room agent that began compacting before another agent took the slot
        // must still be allowed to settle its own compaction activity, without
        // touching the active slot holder's session state.
        if (event.type === "item.completed" && event.payload.itemType === "context_compaction") {
          const settledActivities = yield* projectRuntimeActivities(event, thread, thread.id);
          yield* Effect.forEach(settledActivities, (activity) =>
            orchestrationEngine.dispatch({
              type: "thread.activity.append",
              commandId: providerCommandId(event, "thread-activity-append"),
              threadId: thread.id,
              activity:
                event.participantId != null && activity.participantId === undefined
                  ? { ...activity, participantId: event.participantId }
                  : activity,
              createdAt: activity.createdAt,
            }),
          ).pipe(Effect.asVoid);
          return;
        }
        // Commands it left running outlive its turn, so the thread keeps
        // showing them. A runtime that just started has none.
        if (event.type === "task.snapshot.updated" || event.type === "session.started") {
          yield* recordOtherAgentTasks(
            event,
            thread.id,
            event.type === "session.started"
              ? []
              : leftRunningTasksOf(pendingSnapshotTasks(event.payload.tasks)),
          );
          return;
        }
        yield* Effect.logDebug("provider runtime ingestion ignored an idle room agent's event", {
          eventId: event.eventId,
          eventType: event.type,
          threadId: thread.id,
          participantId: event.participantId ?? null,
        });
        yield* endTurnOfReplacedSession();
        // An idle agent starting a turn by itself means background work it
        // left running (a dev server that exited) woke it up. It would work
        // unseen beside the agent at work, so stop it; the report stays in
        // its own transcript for the next time it is addressed.
        if (event.type === "turn.started" && event.turnId !== undefined) {
          yield* turnAdmission.decide(
            participantSessionKey(thread.id, event.participantId ?? null),
            event.turnId,
            "rejected",
          );
          // A check-back that fires while another agent holds the room is
          // stopped like any self-started turn; the chat says it was skipped.
          const trigger = turnTriggerOf(event);
          if (trigger?.kind === "check-back") {
            yield* appendCheckBackActivity({
              event,
              threadId: thread.id,
              kind: "check-back.skipped",
              summary: "Check-back skipped",
              tag: "check-back-skipped",
              payload: {
                ...(trigger.scheduledFor ? { scheduledFor: trigger.scheduledFor } : {}),
                ...(trigger.recurring !== undefined ? { recurring: trigger.recurring } : {}),
              },
              turnId: null,
            });
          }
          const agentId = event.participantId ?? null;
          const agentKey = participantSessionKey(thread.id, agentId);
          const wakeTurnId = event.turnId;
          yield* Effect.gen(function* () {
            // Checked again right before: by now the agent may have been
            // handed the thread back and started the turn it was asked for.
            const latest = yield* resolveThreadShell(thread.id);
            if (latest && agentId === sessionSlotParticipantId(latest.session)) {
              return;
            }
            const runtime = (yield* providerService.listSessions()).find(
              (session) => session.threadId === agentKey,
            );
            if (runtime?.activeTurnId !== wakeTurnId) {
              return;
            }
            yield* Effect.logInfo("provider runtime ingestion stopped an idle room agent's turn", {
              threadId: thread.id,
              participantId: agentId,
              turnId: wakeTurnId,
            });
            // The adapter checks the turn again as it stops it.
            yield* providerService.interruptTurn({ threadId: agentKey, turnId: wakeTurnId });
          }).pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach);
        }
        return;
      }
      if (event.type === "turn.started" && event.turnId !== undefined) {
        yield* turnAdmission.decide(
          participantSessionKey(thread.id, event.participantId ?? null),
          event.turnId,
          "main",
        );
        // Nobody typed this turn: a check-back the agent set fired. The chat
        // marks it where a message would start a turn.
        const trigger = turnTriggerOf(event);
        if (trigger?.kind === "check-back") {
          yield* appendCheckBackActivity({
            event,
            threadId: thread.id,
            kind: "check-back.fired",
            summary: "Checked back",
            tag: "check-back-fired",
            payload: {
              ...(trigger.scheduledFor ? { scheduledFor: trigger.scheduledFor } : {}),
              ...(trigger.recurring !== undefined ? { recurring: trigger.recurring } : {}),
            },
            turnId: toTurnId(event.turnId) ?? null,
          });
        }
      }
      if (
        !isGoalOwnerUpdate &&
        STRICT_PROVIDER_LIFECYCLE_GUARD &&
        !runtimeEventMatchesThreadSession(event, thread.session)
      ) {
        yield* Effect.logDebug("provider runtime ingestion ignored stale provider event", {
          eventId: event.eventId,
          eventType: event.type,
          eventProvider: event.provider,
          eventProviderInstanceId: event.providerInstanceId,
          threadId: thread.id,
          sessionProvider: thread.session?.providerName,
          sessionProviderInstanceId: thread.session?.providerInstanceId,
        });
        yield* endTurnOfReplacedSession();
        return;
      }

      if (event.type === "session.cwd.changed") {
        // The session's working directory moved (or a fresh session reported
        // where it actually runs). Persist only divergence from the thread's
        // configured checkout — observing the configured cwd clears the
        // field, so worktree exits and plain restarts self-correct.
        const project = Option.getOrUndefined(
          yield* projectionSnapshotQuery.getProjectShellById(thread.projectId),
        );
        const configuredCwd = resolveThreadProviderCwd({
          thread: {
            id: thread.id,
            projectId: thread.projectId,
            worktreePath: thread.worktreePath,
          },
          project,
          path,
        });
        const normalizeCwd = (value: string) => value.replace(/[/\\]+$/, "");
        const observedCwd = normalizeCwd(event.payload.cwd);
        const effectiveCwd =
          configuredCwd !== undefined && areFilesystemPathsEqual(configuredCwd, observedCwd)
            ? null
            : observedCwd;
        if ((thread.effectiveCwd ?? null) !== effectiveCwd) {
          yield* orchestrationEngine.dispatch({
            type: "thread.effective-cwd.set",
            commandId: providerCommandId(event, "effective-cwd"),
            threadId: thread.id,
            effectiveCwd,
            createdAt: event.createdAt,
          });
        }
        return;
      }

      if (event.type === "page.published") {
        // The provider's own tool put a page online (a Claude artifact); the
        // chat shows the local copy in the turn that published it. A publish
        // between turns (a background agent finishing late) shows with the
        // latest turn, the nearest place the reader will look. Reading and
        // measuring the page takes a moment, so it runs beside this queue
        // rather than holding every thread's events behind it.
        const pageTurnId = event.turnId ?? thread.latestTurn?.turnId;
        if (pageTurnId === undefined) {
          return;
        }
        yield* agentPages
          .adopt({
            threadId: thread.id,
            turnId: pageTurnId,
            participantId: event.participantId ?? null,
            path: event.payload.path,
            shareUrl: event.payload.url,
            title: event.payload.title,
            icon: event.payload.icon,
          })
          .pipe(
            Effect.tap((result) =>
              result.outcome === "shown"
                ? Effect.void
                : Effect.logInfo("provider runtime ingestion did not show a published page", {
                    threadId: thread.id,
                    turnId: pageTurnId,
                    outcome: result.outcome,
                    detail: result.detail,
                  }),
            ),
            Effect.ignoreCause({ log: true }),
            Effect.forkDetach,
          );
        return;
      }

      if (event.type === "goal.updated") {
        // In a room, do not let a different agent overwrite an unfinished goal
        // owned by another participant.
        if (
          thread.goal !== null &&
          thread.goal.status !== "complete" &&
          thread.goal.participantId !== undefined &&
          thread.goal.participantId !== eventParticipantId
        ) {
          return;
        }
        yield* orchestrationEngine.dispatch({
          type: "thread.goal.state.set",
          commandId: providerCommandId(event, "goal-updated"),
          threadId: thread.id,
          goal: toOrchestrationThreadGoal(thread.id, event.payload.goal, {
            participantId: eventParticipantId,
            providerInstanceId: event.providerInstanceId,
            provider: event.provider,
          }),
          createdAt: event.createdAt,
        });
        if (event.payload.goal.status === "active") {
          agentGitGuardLookup.clearPendingGoal(
            participantSessionKey(thread.id, eventParticipantId),
          );
        }
        return;
      }

      if (event.type === "goal.cleared") {
        if (thread.goal === null) {
          return;
        }
        // Do not let another room agent or provider instance erase a goal it does not own.
        if (
          (thread.goal.participantId !== undefined &&
            thread.goal.participantId !== (event.participantId ?? null)) ||
          (thread.goal.providerInstanceId !== undefined &&
            event.providerInstanceId !== undefined &&
            thread.goal.providerInstanceId !== event.providerInstanceId)
        ) {
          return;
        }
        yield* orchestrationEngine.dispatch({
          type: "thread.goal.state.set",
          commandId: providerCommandId(event, "goal-cleared"),
          threadId: thread.id,
          goal: null,
          createdAt: event.createdAt,
        });
        return;
      }

      let loadedThreadDetail: OrchestrationThread | null | undefined;
      const getLoadedThreadDetail = () =>
        Effect.gen(function* () {
          if (loadedThreadDetail !== undefined) {
            return loadedThreadDetail;
          }
          loadedThreadDetail = (yield* resolveThreadDetail(thread.id)) ?? null;
          return loadedThreadDetail;
        });
      const attributionThread =
        providerThreadIdFromEvent(event) !== undefined && !thread.session?.providerThreadId?.trim()
          ? yield* resolveAttribution(thread)
          : thread;

      const now = event.createdAt;
      const eventTurnId = toTurnId(event.turnId);
      const activeTurnId = thread.session?.activeTurnId ?? null;

      // A provider process that just started or exited tracks none of the
      // roster's live agents: in-process children died with the previous
      // process, and background runs lost the in-memory records that would
      // settle their rows (a completion for an unknown run is dropped). No
      // future event will ever report on them, so settle them as interrupted.
      // An agent that does report again re-opens its row through the normal
      // fold, since later lifecycle activities win over this one.
      if (event.type === "session.started" || event.type === "session.exited") {
        yield* flushPendingActivityStreams(
          (_key, pending) =>
            pending.threadId === thread.id && pending.event.sideTurnId === undefined,
        );
        yield* flushPendingSubagentResultActivities(
          (_key, pending) => pending.threadId === thread.id,
        );
        yield* settleLiveSubagents({
          commandTag: "subagent-orphan",
          summary: "Subagent no longer tracked by the provider session",
          status: "interrupted",
          belongsToLifecycle: () => true,
        });
        if (event.type === "session.started") {
          yield* clearSubagentResultState(thread.id, `${thread.id}:`);
          yield* clearSettledSubagentResultState(thread.id, `${thread.id}:`);
        } else {
          yield* sealSubagentResultState(thread.id, `${thread.id}:`);
        }
      }

      if (
        event.type === "thread.realtime.started" ||
        event.type === "thread.realtime.error" ||
        event.type === "thread.realtime.closed"
      ) {
        yield* orchestrationEngine.dispatch({
          type: "thread.realtime.state.set",
          commandId: providerCommandId(event, "realtime-state"),
          threadId: thread.id,
          active: event.type === "thread.realtime.started",
          createdAt: now,
        });
        if (event.type === "thread.realtime.error" || event.type === "thread.realtime.closed") {
          // A session that ends between a transcript delta and its `done`
          // would otherwise leave the streaming message open and leak its id
          // into the next realtime session on this thread.
          const staleMessageId = yield* Ref.modify(realtimeAssistantMessageIds, (current) => {
            const existing = current.get(thread.id);
            if (!existing) {
              return [undefined, current] as const;
            }
            const next = new Map(current);
            next.delete(thread.id);
            return [existing, next] as const;
          });
          if (staleMessageId) {
            const detailedThread = yield* getLoadedThreadDetail();
            const existingAssistantMessage = findMessageById(
              detailedThread?.messages ?? [],
              staleMessageId,
            );
            yield* finalizeAssistantMessage({
              event,
              threadId: thread.id,
              messageId: staleMessageId,
              createdAt: now,
              commandTag: "realtime-assistant-abort",
              finalDeltaCommandTag: "realtime-assistant-delta-abort",
              hasProjectedMessage: existingAssistantMessage !== undefined,
            });
          }
        }
      }

      // A turn that starts now is recorded as the provider's, provisionally:
      // this handler can't tell a message's turn from one the provider
      // started (a check-back, a goal, background work that finished), so it
      // never names a message. The reactor, which sent the message, names it
      // with the turn's id once the provider took it, and that corrects this
      // ("Restart and turn binding", rule B).
      const turnStartFields = (nextActiveTurnId: TurnId | null) =>
        event.type !== "turn.started" ||
        nextActiveTurnId === null ||
        (activeTurnId !== null && sameId(activeTurnId, nextActiveTurnId))
          ? {}
          : { turnStartedBy: { provider: true } satisfies TurnStartedBy };
      const conflictsWithActiveTurn =
        activeTurnId !== null && eventTurnId !== undefined && !sameId(activeTurnId, eventTurnId);
      const missingTurnForActiveTurn = activeTurnId !== null && eventTurnId === undefined;

      // Publishing ready can release a queued turn. Read the history needed
      // to finish the previous reply first, but report a read failure only
      // after updating the session, as when the read ran after that update.
      const endingTurn = event.type === "turn.completed" || event.type === "turn.aborted";
      const historyError = endingTurn
        ? yield* getLoadedThreadDetail().pipe(
            Effect.match({ onFailure: (error) => error, onSuccess: () => undefined }),
          )
        : undefined;
      // The next turn can also be pending or running before this event is read at all. Then only the
      // stored turn tells the previous one's end from one reported for the turn now starting.
      const storedTurn =
        endingTurn && eventTurnId !== undefined && !sameId(activeTurnId, eventTurnId)
          ? yield* projectionTurnRepository
              .getByTurnId({ threadId: thread.id, turnId: eventTurnId })
              .pipe(
                Effect.map(Option.getOrUndefined),
                Effect.orElseSucceed(() => undefined),
              )
          : undefined;
      const pendingStart =
        storedTurn !== undefined
          ? yield* projectionTurnRepository
              .getPendingTurnStartByThreadId({ threadId: thread.id })
              .pipe(
                Effect.map(Option.getOrUndefined),
                Effect.orElseSucceed(() => undefined),
              )
          : undefined;
      // A rejected steer can release the queue while the worker reads. The
      // previous turn must not mark a replacement turn ready. Read last, so a
      // start accepted since the pending one was read shows as running.
      const current = endingTurn ? yield* resolveThreadState(thread.id) : thread;
      const currentTurnId = current?.session?.activeTurnId ?? null;
      // A start is pending until its turn gets its message. So a stored turn that has one, a retry's
      // same one too, or that the provider started, came before it.
      const endsBeforePendingStart =
        current?.session?.status === "starting" &&
        pendingStart !== undefined &&
        storedTurn !== undefined &&
        (storedTurn.pendingMessageId !== null || storedTurn.providerInitiated === true);
      const shouldApplyThreadLifecycle = (() => {
        // Stop and rejected steering can clear the turn without replacing it.
        // Still settle its subagents, activities and failure in that case.
        if (
          endingTurn &&
          (current === undefined ||
            (currentTurnId !== null &&
              currentTurnId !== activeTurnId &&
              !sameId(currentTurnId, eventTurnId)) ||
            (current.session?.status === "starting" && thread.session?.status !== "starting") ||
            endsBeforePendingStart)
        ) {
          return false;
        }
        if (!STRICT_PROVIDER_LIFECYCLE_GUARD) {
          return true;
        }
        switch (event.type) {
          case "session.exited":
            return true;
          case "session.started":
          case "thread.started":
            return true;
          case "turn.started":
            return !conflictsWithActiveTurn;
          case "turn.completed":
          case "turn.aborted":
            if (conflictsWithActiveTurn || missingTurnForActiveTurn) {
              return false;
            }
            // Only the active turn may close the lifecycle state.
            if (activeTurnId !== null && eventTurnId !== undefined) {
              return sameId(activeTurnId, eventTurnId);
            }
            // If no active turn is tracked, accept completion scoped to this thread.
            return true;
          default:
            return true;
        }
      })();

      // A replacement owns the session. Stop or a rejected steer may already
      // have cleared the old id, so identify its buffers and agents from
      // the latest turn at the start of the read. Stop also records the end.
      // Once the replacement is the latest, the stored turn says whose end this is.
      const ownsPreviousTurn =
        endingTurn &&
        current !== undefined &&
        (sameId(activeTurnId ?? thread.latestTurn?.turnId, eventTurnId) ||
          storedTurn !== undefined);
      const shouldCleanUpTurn = shouldApplyThreadLifecycle || ownsPreviousTurn;
      if (endingTurn && shouldCleanUpTurn) {
        yield* flushPendingActivityStreams(
          (_key, pending) =>
            pending.threadId === thread.id &&
            pending.event.sideTurnId === undefined &&
            (eventTurnId === undefined || sameId(pending.event.turnId, eventTurnId)),
        );
      }
      if (endingTurn && shouldCleanUpTurn && eventTurnId !== undefined) {
        yield* flushPendingSubagentResultActivities(
          (_key, pending) =>
            pending.threadId === thread.id && sameId(pending.event.turnId, eventTurnId),
        );
        yield* settleSubagentsOfTurn(eventTurnId);
      }

      if (
        event.type === "session.started" ||
        event.type === "session.state.changed" ||
        event.type === "session.exited" ||
        event.type === "thread.started" ||
        event.type === "turn.started" ||
        event.type === "turn.completed" ||
        event.type === "turn.aborted"
      ) {
        const runtimeSessionKey = participantSessionKey(thread.id, eventParticipantId);
        if (event.type === "session.exited") {
          agentGitGuardLookup.clearSessionState(runtimeSessionKey);
        } else if (endingTurn && shouldCleanUpTurn) {
          const hasLiveBackgroundSubagents =
            !turnWasInterrupted &&
            eventTurnId !== undefined &&
            (loadedSubagents ?? []).some(
              (subagent) =>
                (subagent.status === "starting" ||
                  subagent.status === "running" ||
                  subagent.status === "waiting") &&
                subagent.isBackgrounded !== false &&
                sameId(subagent.turnId, eventTurnId),
            );
          if (!hasLiveBackgroundSubagents) {
            agentGitGuardLookup.clearActiveTurnByTurnId(runtimeSessionKey, eventTurnId);
          }
        }
        const nextActiveTurnId =
          event.type === "turn.started"
            ? (eventTurnId ?? null)
            : event.type === "turn.completed" ||
                event.type === "turn.aborted" ||
                event.type === "session.exited"
              ? null
              : activeTurnId;
        const runtimeStatus = (() => {
          switch (event.type) {
            case "session.state.changed":
              return orchestrationSessionStatusFromRuntimeState(event.payload.state);
            case "turn.started":
              return "running";
            case "session.exited":
              return "stopped";
            case "turn.aborted":
              return "interrupted";
            case "turn.completed":
              return normalizeRuntimeTurnState(event.payload.state) === "failed"
                ? "error"
                : "ready";
            case "session.started":
            case "thread.started":
              // Provider thread/session start notifications can arrive during an
              // active turn; preserve turn-running state in that case.
              return activeTurnId !== null ? "running" : "ready";
          }
        })();
        const canPreservePendingTurnStartup =
          thread.session?.status === "starting" &&
          nextActiveTurnId === null &&
          runtimeStatus === "ready" &&
          (event.type === "session.started" ||
            event.type === "thread.started" ||
            event.type === "session.state.changed");
        const shouldPreservePendingTurnStartup = canPreservePendingTurnStartup
          ? Option.isSome(
              yield* projectionTurnRepository.getPendingTurnStartByThreadId({
                threadId: thread.id,
              }),
            )
          : false;
        const status = shouldPreservePendingTurnStartup ? "starting" : runtimeStatus;
        const sessionUpdatedAt = shouldPreservePendingTurnStartup
          ? (thread.session?.updatedAt ?? now)
          : now;
        // A turn that starts, or a runtime that reports ready (even while a
        // turn start is still pending), leaves the last failure behind. The
        // reactor clears it too, but this event may have read the thread
        // before that landed, and carrying the old error here would put it
        // back for the whole turn.
        const lastError =
          event.type === "session.state.changed" && event.payload.state === "error"
            ? (event.payload.reason ?? thread.session?.lastError ?? "Provider session error")
            : event.type === "turn.completed" &&
                normalizeRuntimeTurnState(event.payload.state) === "failed"
              ? (event.payload.errorMessage ?? thread.session?.lastError ?? "Turn failed")
              : event.type === "turn.started" ||
                  runtimeStatus === "ready" ||
                  status === "interrupted"
                ? null
                : (thread.session?.lastError ?? null);

        // A turn the user's plan usage limit stopped: the decider keeps the
        // limit with the failure and arms "Continue at reset" by the setting.
        const failedUsageLimit =
          event.type === "turn.completed" &&
          normalizeRuntimeTurnState(event.payload.state) === "failed"
            ? event.payload.usageLimit
            : undefined;
        const usageLimitFields: {
          readonly usageLimit?: OrchestrationSessionUsageLimit;
          readonly continueAfterUsageLimits?: boolean;
        } =
          failedUsageLimit === undefined
            ? {}
            : {
                usageLimit: {
                  window: failedUsageLimit.window ?? "other",
                  resetsAt: failedUsageLimit.resetsAt ?? null,
                  ...(failedUsageLimit.free ? { free: true as const } : {}),
                },
                continueAfterUsageLimits: yield* serverSettingsService.readStored.pipe(
                  Effect.map((settings) => settings.continueAfterUsageLimits),
                  Effect.orElseSucceed(() => false),
                ),
              };

        if (shouldApplyThreadLifecycle) {
          if (
            event.type === "turn.started" &&
            eventTurnId !== undefined &&
            (thread.parentThreadId !== null || (thread.remoteOrigin ?? null) !== null)
          ) {
            // Read only so the sweep leaves a pending message's owed report alone.
            const pendingTurnStart = yield* projectionTurnRepository
              .getPendingTurnStartByThreadId({ threadId: thread.id })
              .pipe(Effect.orElseSucceed(() => Option.none()));
            yield* sweepOwedReports({
              threadId: thread.id,
              turnId: eventTurnId,
              pendingMessageId: Option.isSome(pendingTurnStart)
                ? pendingTurnStart.value.messageId
                : null,
              createdAt: now,
            });
          }

          // Held tasks stay held only while the thread sits idle: a turn that
          // starts is the wake-up they were held for.
          const endsHold =
            event.type === "session.started" ||
            event.type === "session.exited" ||
            status !== "ready" ||
            nextActiveTurnId !== null;
          const backgroundTasks =
            event.type === "session.started" || event.type === "session.exited"
              ? NO_BACKGROUND_TASKS
              : endsHold && thread.session !== null
                ? latestBackgroundTasks(thread.session, event)
                : carriedBackgroundTasks(thread.session);
          if (endsHold) {
            heldBackgroundTasks.delete(thread.id);
          }
          if (event.type === "turn.started") {
            backgroundStoppedByUser.delete(thread.id);
          }

          const session = {
            threadId: thread.id,
            participantId: event.participantId ?? null,
            status,
            providerName: event.provider,
            ...(event.providerInstanceId !== undefined
              ? { providerInstanceId: event.providerInstanceId }
              : {}),
            providerSessionId: thread.session?.providerSessionId ?? null,
            providerThreadId:
              event.type === "thread.started"
                ? (event.payload?.providerThreadId ?? thread.session?.providerThreadId ?? null)
                : (thread.session?.providerThreadId ?? null),
            runtimeMode: thread.session?.runtimeMode ?? "full-access",
            checkoutCwd: thread.session?.checkoutCwd ?? null,
            activeTurnId: nextActiveTurnId,
            ...backgroundTasks,
            lastError,
            updatedAt: sessionUpdatedAt,
          };
          // A provider repeats its state while a turn runs (Claude reports each
          // request it makes, several a second), and an update that changes
          // nothing but the time would still be stored, sent to every client
          // and read by every reactor.
          // An error is always stored: its time says whether the user has seen it.
          if (
            status !== "error" &&
            failedUsageLimit === undefined &&
            sessionUpdateChangesNothing(thread.session, session)
          ) {
            yield* Ref.update(unstoredSessionReportAt, (reports) =>
              new Map(reports).set(thread.id, sessionUpdatedAt),
            );
          } else {
            const applied = yield* dispatchRuntimeSessionSet({
              commandId: providerCommandId(event, "thread-session-set"),
              threadId: thread.id,
              session,
              ...usageLimitFields,
              ...turnStartFields(nextActiveTurnId),
              createdAt: now,
            });
            if (applied) {
              yield* Ref.update(unstoredSessionReportAt, (reports) => {
                if (!reports.has(thread.id)) return reports;
                const next = new Map(reports);
                next.delete(thread.id);
                return next;
              });
            } else if (event.type === "session.exited") {
              // Another agent took the slot just before, and what this one
              // left running was listed with it as it ended.
              yield* recordOtherAgentTasks(event, thread.id, []);
            }
          }
        }
      }

      // Codex also publishes an authoritative thread-level idle signal. If a
      // turn/completed notification is lost under load, use a fresh idle
      // observation to settle the matching projected session instead of
      // leaving the UI's working timer running forever.
      const latestSessionReportAt = (session: { readonly updatedAt: string }) =>
        Ref.get(unstoredSessionReportAt).pipe(
          Effect.map((reports) => {
            const unstored = reports.get(thread.id);
            return unstored !== undefined && unstored > session.updatedAt
              ? unstored
              : session.updatedAt;
          }),
        );
      if (
        event.type === "thread.state.changed" &&
        event.payload.state === "idle" &&
        thread.session?.status === "running" &&
        thread.session.activeTurnId !== null &&
        event.createdAt >= (yield* latestSessionReportAt(thread.session))
      ) {
        yield* dispatchRuntimeSessionSet({
          commandId: providerCommandId(event, "thread-idle-session-set"),
          threadId: thread.id,
          session: {
            ...withoutLaunchMark(thread.session),
            participantId: event.participantId ?? null,
            status: "ready",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          createdAt: now,
        });
      }

      // A provider snapshot is an authoritative level signal. Apply it as an
      // absolute count so missed or reordered task edges cannot wedge the
      // session in a stale background-work state.
      if (event.type === "task.snapshot.updated" && thread.session != null) {
        const pendingTasks = pendingSnapshotTasks(event.payload.tasks);
        // A task meant to keep running (a dev server) still holds the runtime
        // open, but the thread is not waiting on it.
        const nextAwaitedTasks = pendingTasks
          .filter((task) => task.awaited !== false)
          .map(toAwaitedBackgroundTask);
        yield* updateSessionBackgroundTasks({
          event,
          session: thread.session,
          next: {
            pendingBackgroundTaskCount: pendingTasks.length,
            awaitedBackgroundTaskCount: nextAwaitedTasks.length,
            awaitedBackgroundTasks: nextAwaitedTasks,
            leftRunningTasks: leftRunningTasksOf(pendingTasks),
          },
          at: now,
        });
      }

      // Track provider task edges when no authoritative snapshot owns the
      // count. Edge events still project lifecycle details in either mode.
      if (
        (event.type === "task.started" || event.type === "task.completed") &&
        thread.session != null &&
        event.payload.pendingCountManagedBySnapshot !== true
      ) {
        const currentPendingCount = latestBackgroundTasks(
          thread.session,
          event,
        ).pendingBackgroundTaskCount;
        if (event.type === "task.completed" && currentPendingCount === 0) {
          // Clamping hides drift: an unmatched completion here means some other
          // still-running task already lost its decrement, so make it loud.
          yield* Effect.logWarning(
            "provider runtime ingestion saw task.completed with no pending background tasks",
            {
              eventId: event.eventId,
              threadId: thread.id,
              taskId: event.payload.taskId,
            },
          );
        }
        const nextPendingCount =
          event.type === "task.started"
            ? currentPendingCount + 1
            : Math.max(0, currentPendingCount - 1);
        if (nextPendingCount !== currentPendingCount) {
          yield* updateSessionBackgroundTasks({
            event,
            session: thread.session,
            next: {
              pendingBackgroundTaskCount: nextPendingCount,
              // Edges carry no intent, so every task is awaited, and no list:
              // with nothing describing them, the wait stays unspecific.
              awaitedBackgroundTaskCount: nextPendingCount,
              awaitedBackgroundTasks: [],
              leftRunningTasks: [],
            },
            at: now,
          });
        }
      }

      const proposedPlanDelta =
        event.type === "turn.proposed.delta" ? event.payload.delta : undefined;

      // A non-blocking question does not pause the agent, so its streaming
      // text must not be cut into a settled message here.
      const pauseForUserTurnId =
        event.type === "request.opened" ||
        (event.type === "user-input.requested" && event.payload.isBlocking !== false)
          ? toTurnId(event.turnId)
          : undefined;
      if (pauseForUserTurnId) {
        const detailedThread = yield* getLoadedThreadDetail();
        const flushedMessageIds = yield* flushBufferedAssistantMessagesForTurn({
          event,
          threadId: thread.id,
          turnId: pauseForUserTurnId,
          createdAt: now,
          commandTag:
            event.type === "request.opened"
              ? "assistant-delta-flush-on-request-opened"
              : "assistant-delta-flush-on-user-input-requested",
        });
        yield* finalizeActiveAssistantSegmentForTurn({
          event,
          threadId: thread.id,
          turnId: pauseForUserTurnId,
          createdAt: now,
          commandTag:
            event.type === "request.opened"
              ? "assistant-complete-on-request-opened"
              : "assistant-complete-on-user-input-requested",
          finalDeltaCommandTag:
            event.type === "request.opened"
              ? "assistant-delta-finalize-on-request-opened"
              : "assistant-delta-finalize-on-user-input-requested",
          hasProjectedMessage:
            detailedThread !== null &&
            hasAssistantMessageForTurn(detailedThread.messages, pauseForUserTurnId, {
              streamingOnly: true,
            }),
          flushedMessageIds,
        });
      }

      if (proposedPlanDelta && proposedPlanDelta.length > 0) {
        const planId = proposedPlanIdFromEvent(event, thread.id);
        yield* appendBufferedProposedPlan(thread.id, planId, proposedPlanDelta, now);
      }

      const assistantCompletion =
        event.type === "item.completed" &&
        (event.payload.itemType === "assistant_message" ||
          event.payload.itemType === "review_exited")
          ? {
              messageId: MessageId.make(
                `assistant:${event.itemId ?? event.turnId ?? event.eventId}`,
              ),
              fallbackText: event.payload.detail,
            }
          : undefined;
      const proposedPlanCompletion =
        event.type === "turn.proposed.completed"
          ? {
              planId: proposedPlanIdFromEvent(event, thread.id),
              turnId: toTurnId(event.turnId),
              planMarkdown: event.payload.planMarkdown,
            }
          : undefined;

      if (assistantCompletion) {
        const childProviderThreadId = childProviderThreadIdForEvent(event, attributionThread);
        if (childProviderThreadId) {
          const bufferKey = subagentResultTextKey({ event, childProviderThreadId });
          yield* clearPendingSubagentResultActivity(bufferKey);
          untrackThreadKey(emittedSubagentResultKeysByThread, thread.id, bufferKey);
          yield* Cache.invalidate(emittedSubagentResultActivityKeys, bufferKey);
          const bufferedText = yield* takeBufferedSubagentResultText(thread.id, bufferKey);
          const messageText =
            bufferedText.length > 0
              ? bufferedText
              : (assistantCompletion.fallbackText?.trim().length ?? 0) > 0
                ? assistantCompletion.fallbackText!
                : "";
          // Codex completes each assistant-message item, including interim
          // commentary and partial answers. Only an explicit final answer is
          // terminal. Missing phase keeps the legacy completion behavior for
          // older models that do not emit message phases.
          const phase = assistantMessagePhaseFromEvent(event);
          const body = yield* subagentAnswerBody({
            threadId: thread.id,
            key: subagentAnswerTextKey({ event, childProviderThreadId }),
            phase,
            body: messageText,
          });
          yield* dispatchSubagentResultActivity({
            event,
            threadId: thread.id,
            parentProviderThreadId: thread.session?.providerThreadId ?? undefined,
            childProviderThreadId,
            body,
            status:
              phase === "commentary" || phase === "partial_answer" ? "inProgress" : "completed",
            createdAt: now,
          });
          trackThreadKey(settledSubagentResultKeysByThread, thread.id, bufferKey);
          yield* Cache.set(settledSubagentResultActivityKeys, bufferKey, true);
        } else {
          // Every agent message that finishes lands here, many a turn while
          // an agent works, so this reads the one message and asks one
          // question of the turn instead of loading the thread's history.
          const turnId = toTurnId(event.turnId);
          const activeAssistantMessageId = turnId
            ? yield* getActiveAssistantMessageIdForTurn(thread.id, turnId)
            : Option.none<MessageId>();
          const assistantMessageId = Option.getOrElse(
            activeAssistantMessageId,
            () => assistantCompletion.messageId,
          );
          const existingAssistantMessage = Option.getOrUndefined(
            yield* projectionSnapshotQuery.getThreadMessage({
              threadId: thread.id,
              messageId: assistantMessageId,
            }),
          );
          const shouldApplyFallbackCompletionText =
            !existingAssistantMessage || existingAssistantMessage.text.length === 0;

          const shouldSkipRedundantCompletion =
            Option.isNone(activeAssistantMessageId) &&
            turnId !== undefined &&
            (assistantCompletion.fallbackText?.trim().length ?? 0) === 0 &&
            (yield* projectionSnapshotQuery.hasAssistantMessageForTurn({
              threadId: thread.id,
              turnId,
            }));

          if (!shouldSkipRedundantCompletion) {
            if (turnId && Option.isNone(activeAssistantMessageId)) {
              yield* rememberAssistantMessageId(thread.id, turnId, assistantMessageId);
            }

            yield* finalizeAssistantMessage({
              event,
              threadId: thread.id,
              messageId: assistantMessageId,
              ...(turnId ? { turnId } : {}),
              createdAt: now,
              commandTag: "assistant-complete",
              finalDeltaCommandTag: "assistant-delta-finalize",
              hasProjectedMessage: existingAssistantMessage !== undefined,
              ...(assistantCompletion.fallbackText !== undefined &&
              shouldApplyFallbackCompletionText
                ? { fallbackText: assistantCompletion.fallbackText }
                : {}),
            });

            if (turnId) {
              yield* forgetAssistantMessageId(thread.id, turnId, assistantMessageId);
            }
          }

          if (turnId) {
            yield* clearAssistantSegmentStateForTurn(thread.id, turnId);
          }
        }
      }

      if (
        event.type === "thread.realtime.transcript.done" &&
        event.payload.role === "user" &&
        event.payload.text.trim().length > 0
      ) {
        // Spoken user input never goes through `thread.turn.start`, so record
        // it explicitly or voice conversations project with no user side,
        // with the device that spoke it.
        const sentFrom = Option.isSome(realtimeVoiceDevices)
          ? yield* realtimeVoiceDevices.value.takeSpeaker(thread.id)
          : undefined;
        yield* orchestrationEngine.dispatch({
          type: "thread.message.user.record",
          commandId: providerCommandId(event, "realtime-user-transcript"),
          threadId: thread.id,
          messageId: MessageId.make(`user:realtime:${thread.id}:${event.eventId}`),
          text: event.payload.text,
          ...(sentFrom !== undefined ? { sentFrom } : {}),
          createdAt: now,
        });
      }

      if (event.type === "thread.realtime.transcript.done" && event.payload.role === "assistant") {
        const assistantMessageId = yield* Ref.modify(realtimeAssistantMessageIds, (current) => {
          const existing = current.get(thread.id);
          const next = new Map(current);
          next.delete(thread.id);
          return [
            existing ?? MessageId.make(`assistant:realtime:${thread.id}:${event.eventId}`),
            next,
          ] as const;
        });
        const detailedThread = yield* getLoadedThreadDetail();
        const existingAssistantMessage = findMessageById(
          detailedThread?.messages ?? [],
          assistantMessageId,
        );
        yield* finalizeAssistantMessage({
          event,
          threadId: thread.id,
          messageId: assistantMessageId,
          createdAt: now,
          commandTag: "realtime-assistant-complete",
          finalDeltaCommandTag: "realtime-assistant-delta-finalize",
          hasProjectedMessage: existingAssistantMessage !== undefined,
          ...(existingAssistantMessage === undefined || existingAssistantMessage.text.length === 0
            ? { fallbackText: event.payload.text }
            : {}),
        });
      }

      if (proposedPlanCompletion) {
        const detailedThread = yield* getLoadedThreadDetail();
        yield* finalizeBufferedProposedPlan({
          event,
          threadId: thread.id,
          threadProposedPlans: detailedThread?.proposedPlans ?? [],
          planId: proposedPlanCompletion.planId,
          ...(proposedPlanCompletion.turnId ? { turnId: proposedPlanCompletion.turnId } : {}),
          fallbackMarkdown: proposedPlanCompletion.planMarkdown,
          updatedAt: now,
        });
      }

      if (event.type === "turn.completed" || event.type === "turn.aborted") {
        if (historyError !== undefined) return yield* Effect.fail(historyError);
        const detailedThread = yield* getLoadedThreadDetail();
        const messages = detailedThread?.messages ?? [];
        const proposedPlans = detailedThread?.proposedPlans ?? [];
        const turnId = toTurnId(event.turnId);
        if (turnId) {
          // Stop may have ended the previous turn even if a new one is now
          // the latest. Only in that race, check the previous row by id.
          const replaced = !shouldApplyThreadLifecycle && ownsPreviousTurn;
          const previousTurn = replaced
            ? yield* projectionTurnRepository.getByTurnId({ threadId: thread.id, turnId })
            : Option.none();
          const previousStillRunning =
            Option.isSome(previousTurn) && previousTurn.value.state === "running";
          const shouldRecordTurnEnd = shouldApplyThreadLifecycle || previousStillRunning;
          // An abort normally ends through the session update. A replacement
          // rules that out, and an abort gets no final checkpoint either.
          const endState =
            event.type === "turn.completed"
              ? turnEndStateFromRuntime(event.payload.state)
              : previousStillRunning
                ? "interrupted"
                : null;
          // A turn ends with its final checkpoint, but a checkout without git
          // gets none, and a stopped turn's can't say it was stopped. Those end
          // here, below, once everything the turn said has been recorded: no
          // other reactor can promise that order.
          const endsWithoutCheckpoint =
            event.type === "turn.completed" &&
            shouldRecordTurnEnd &&
            !checkoutEndsTurnsWithCheckpoints(
              yield* projectionSnapshotQuery
                .getThreadCheckpointContext(thread.id)
                .pipe(Effect.map(Option.getOrUndefined)),
            );
          const assistantMessageIds = yield* getAssistantMessageIdsForTurn(thread.id, turnId);
          const stopped =
            endState === "interrupted" &&
            (shouldRecordTurnEnd || (!replaced && assistantMessageIds.size > 0));
          yield* Effect.forEach(
            assistantMessageIds,
            (assistantMessageId) =>
              finalizeAssistantMessage({
                event,
                threadId: thread.id,
                messageId: assistantMessageId,
                turnId,
                createdAt: now,
                commandTag: "assistant-complete-finalize",
                finalDeltaCommandTag: "assistant-delta-finalize-fallback",
                hasProjectedMessage: findMessageById(messages, assistantMessageId) !== undefined,
                // The turn end below carries the turn's own state; with a
                // checkpoint, a failed turn waits for the capture's "error"
                // rather than settling here as completed.
                completesTurn: endState === "completed" && !endsWithoutCheckpoint,
              }),
            { concurrency: 1 },
          ).pipe(Effect.asVoid);
          yield* clearAssistantMessageIdsForTurn(thread.id, turnId);
          yield* clearAssistantSegmentStateForTurn(thread.id, turnId);
          // The words are final now, so a hand-off's reply can go back.
          yield* routeHandOffReply({
            threadId: thread.id,
            participantId: event.participantId ?? null,
            turnId,
            completed:
              event.type === "turn.completed" &&
              normalizeRuntimeTurnState(event.payload.state) === "completed",
            createdAt: now,
            preloadedDetail: detailedThread,
          });
          // And a child thread's answer to its parent.
          const endedState =
            event.type === "turn.completed"
              ? normalizeRuntimeTurnState(event.payload.state)
              : "interrupted";
          const turnOutcome =
            endedState === "completed"
              ? ("completed" as const)
              : endedState === "failed"
                ? ("failed" as const)
                : ("interrupted" as const);
          const turnError =
            event.type === "turn.completed" && endedState === "failed"
              ? (event.payload.errorMessage ?? thread.session?.lastError ?? undefined)
              : undefined;
          yield* routeChildReport({
            threadId: thread.id,
            turnId,
            outcome: turnOutcome,
            error: turnError,
            createdAt: now,
            preloadedDetail: detailedThread,
          });
          // A moved thread's carried session proves itself by its first turn,
          // and so does each room agent's
          // own (Part 3f, (i)).
          const endedAgent = event.participantId ?? null;
          const endedAgentSession =
            endedAgent === null
              ? detailedThread?.nativeSession
              : detailedThread?.participants.find((entry) => entry.id === endedAgent)
                  ?.nativeSession;
          if (
            detailedThread !== undefined &&
            detailedThread !== null &&
            endedAgentSession === "carried" &&
            event.threadId === thread.id
          ) {
            yield* settleCarriedSession({
              thread: detailedThread,
              participantId: endedAgent,
              event,
              turnId,
              outcome: turnOutcome,
              error: turnError,
              now,
            }).pipe(Effect.ignoreCause({ log: true }));
          }

          yield* finalizeBufferedProposedPlan({
            event,
            threadId: thread.id,
            threadProposedPlans: proposedPlans,
            planId: proposedPlanIdForTurn(thread.id, turnId),
            turnId,
            updatedAt: now,
          });
          if (shouldCleanUpTurn) {
            yield* sealSubagentResultState(thread.id, `${thread.id}:${turnId}:`);
          }
          // And a scheduled task's run that this turn's message started.
          if (Option.isSome(scheduledRunTurnEnds)) {
            const endedTurn = yield* projectionTurnRepository
              .getByTurnId({ threadId: thread.id, turnId })
              .pipe(
                Effect.map(Option.getOrUndefined),
                Effect.orElseSucceed(() => undefined),
              );
            yield* scheduledRunTurnEnds.value.onTurnEnd({
              threadId: thread.id,
              turnId,
              outcome: turnOutcome,
              error: turnError,
              pendingMessageId: endedTurn?.pendingMessageId ?? null,
            });
          }
          if (endState !== null && (endsWithoutCheckpoint || stopped)) {
            yield* orchestrationEngine.dispatch({
              type: "thread.turn.complete",
              commandId: providerCommandId(event, "turn-complete-without-checkpoint"),
              threadId: thread.id,
              turnId,
              state: endState,
              completedAt: now,
              createdAt: now,
            });
          }
        }
      }

      if (event.type === "session.exited" && event.sideTurnId === undefined) {
        // Held tails go into their messages before the session's state is cleared.
        const exitParticipantId = event.participantId ?? null;
        // A copy: a release re-inserts its entry, which a live iteration would visit again.
        for (const entry of Array.from(heldAssistantText.values())) {
          // Side answers run in separate runtimes and flush on their own exit;
          // a main session exiting must not flush another lane or agent's held tail.
          if (
            entry.threadId !== thread.id ||
            entry.sideTurnId !== undefined ||
            entry.participantId !== exitParticipantId
          ) {
            continue;
          }
          yield* releaseHeldAssistantText({
            event,
            threadId: thread.id,
            messageId: entry.messageId,
            createdAt: now,
            commandTag: "session-exit",
          });
        }
        yield* clearTurnStateForSession(thread.id, exitParticipantId);
        // A runtime that exits mid-turn takes the turn with it, and may never
        // end it: its end goes to the child's parent here, before the next
        // event can start a new session (docs/design/agent-autonomy-no-limits.md,
        // rule 6). A turn whose message is sent again on a new runtime goes on.
        if (
          activeTurnId !== null &&
          shouldApplyThreadLifecycle &&
          event.payload.resendTurn === undefined &&
          (thread.parentThreadId !== null || (thread.remoteOrigin ?? null) !== null)
        ) {
          yield* routeChildReport({
            threadId: thread.id,
            turnId: activeTurnId,
            outcome: "interrupted",
            error: event.payload.reason ?? "its session exited",
            createdAt: now,
          });
        }
      }

      if (event.type === "session.exited" && event.payload.resendTurn !== undefined) {
        const { error, messageId, chainEpoch } = event.payload.resendTurn;
        yield* orchestrationEngine
          .dispatch({
            type: "thread.turn.resend",
            commandId: providerCommandId(event, "turn-resend"),
            threadId: thread.id,
            messageId,
            ...(chainEpoch !== undefined ? { chainEpoch } : {}),
            createdAt: now,
          })
          .pipe(
            // Nothing else will tell the user their message didn't go, unless
            // a turn of theirs has already taken over.
            Effect.catch((cause) =>
              Effect.gen(function* () {
                yield* Effect.logInfo("provider runtime ingestion could not resend a turn", {
                  threadId: thread.id,
                  detail: String(cause),
                });
                const latest = (yield* resolveThreadShell(thread.id))?.session;
                if (
                  !latest ||
                  latest.status === "running" ||
                  latest.status === "starting" ||
                  (event.participantId ?? null) !== sessionSlotParticipantId(latest) ||
                  !runtimeEventMatchesThreadSession(event, latest)
                ) {
                  return;
                }
                yield* dispatchRuntimeSessionSet({
                  commandId: providerCommandId(event, "turn-resend-refused"),
                  threadId: thread.id,
                  session: {
                    ...withoutLaunchMark(latest),
                    participantId: event.participantId ?? null,
                    lastError: error,
                    updatedAt: now,
                  },
                  createdAt: now,
                });
              }),
            ),
          );
      }

      if (event.type === "runtime.error") {
        const runtimeErrorMessage = event.payload.message;

        const shouldApplyRuntimeError = !STRICT_PROVIDER_LIFECYCLE_GUARD
          ? true
          : activeTurnId === null || eventTurnId === undefined || sameId(activeTurnId, eventTurnId);

        if (shouldApplyRuntimeError) {
          yield* dispatchRuntimeSessionSet({
            commandId: providerCommandId(event, "runtime-error-session-set"),
            threadId: thread.id,
            session: {
              threadId: thread.id,
              participantId: event.participantId ?? null,
              status: "error",
              providerName: event.provider,
              ...(event.providerInstanceId !== undefined
                ? { providerInstanceId: event.providerInstanceId }
                : {}),
              // An error doesn't end the conversation: forks and resumes still need it.
              providerSessionId: thread.session?.providerSessionId ?? null,
              providerThreadId: thread.session?.providerThreadId ?? null,
              runtimeMode: thread.session?.runtimeMode ?? "full-access",
              checkoutCwd: thread.session?.checkoutCwd ?? null,
              activeTurnId: eventTurnId ?? null,
              ...carriedBackgroundTasks(thread.session),
              lastError: runtimeErrorMessage,
              updatedAt: now,
            },
            createdAt: now,
          });
        }
      }

      if (event.type === "thread.metadata.updated" && event.payload.name) {
        yield* orchestrationEngine.dispatch({
          type: "thread.meta.update",
          commandId: providerCommandId(event, "thread-meta-update"),
          threadId: thread.id,
          title: event.payload.name,
        });
      }

      if (event.type === "turn.diff.updated") {
        const turnId = toTurnId(event.turnId);
        if (
          turnId &&
          STRICT_PROVIDER_LIFECYCLE_GUARD &&
          !turnScopedRuntimeEventMatchesThread(thread, turnId)
        ) {
          yield* Effect.logDebug("provider runtime ingestion ignored stale turn diff event", {
            eventId: event.eventId,
            eventType: event.type,
            threadId: thread.id,
            eventTurnId: turnId,
            activeTurnId,
            latestTurnId: thread.latestTurn?.turnId ?? null,
          });
          return;
        }
        if (turnId) {
          const files = yield* recordWholesaleTurnDiff({
            threadId: thread.id,
            turnId,
            files: parseCheckpointFilesFromUnifiedDiff(event.payload.unifiedDiff),
          });
          yield* syncProviderTurnDiffSummary({ event, thread, turnId, files, now });
        }
      }

      // Claude and OpenCode have no cumulative turn-diff notification; their
      // per-tool-call file-change stats are the provider evidence the turn
      // summary (and shared-checkout attribution at capture time) relies on.
      // Codex reports one, but only for the parent conversation, so a child
      // agent's edits stay invisible between emissions unless its items count
      // too.
      if (
        (event.type === "item.updated" || event.type === "item.completed") &&
        event.payload.itemType === "file_change" &&
        (PER_ITEM_DIFF_EVIDENCE_PROVIDERS.has(event.provider) ||
          childProviderThreadIdForEvent(event, attributionThread) !== undefined)
      ) {
        const turnId = toTurnId(event.turnId);
        const itemFiles = checkpointFilesFromItemChanges(event.payload.data);
        if (
          turnId &&
          event.itemId &&
          itemFiles.length > 0 &&
          (!STRICT_PROVIDER_LIFECYCLE_GUARD || turnScopedRuntimeEventMatchesThread(thread, turnId))
        ) {
          const files = yield* accumulateTurnFileChangeEvidence({
            threadId: thread.id,
            turnId,
            itemId: event.itemId,
            files: itemFiles,
          });
          yield* syncProviderTurnDiffSummary({ event, thread, turnId, files, now });
        }
      }

      yield* recordMcpAppCall(event, thread.id);

      if (event.type === "item.completed" && event.itemId !== undefined) {
        yield* flushPendingActivityStreams(
          (streamKey, pending) =>
            pending.threadId === thread.id &&
            pending.event.itemId === event.itemId &&
            pending.event.sideTurnId === undefined &&
            !heldActivityStreams.has(streamKey),
        );
      }

      const activities = yield* projectRuntimeActivities(event, attributionThread, thread.id);
      // A message question needs no RPC response. Keep it out of the person's
      // inbox only when this exact turn has a reply path to the agent that asked.
      let recipient: ReturnType<typeof questionRecipient>;
      if (
        event.type === "user-input.requested" &&
        event.payload.isBlocking === false &&
        event.payload.responseMode === "message" &&
        event.payload.elicitation === undefined &&
        event.turnId &&
        event.sideTurnId === undefined
      ) {
        const turn = yield* projectionTurnRepository
          .getByTurnId({ threadId: thread.id, turnId: TurnId.make(event.turnId) })
          .pipe(
            Effect.map(Option.getOrUndefined),
            Effect.orElseSucceed(() => undefined),
          );
        if (turn?.pendingMessageId) {
          const detail = yield* getLoadedThreadDetail();
          if (detail) {
            const startId = turn.pendingMessageId;
            // A long turn can push the message that started it out of the recent ones.
            const start = detail.messages.some((message) => message.id === startId)
              ? undefined
              : yield* projectionSnapshotQuery
                  .getThreadMessage({ threadId: thread.id, messageId: startId })
                  .pipe(
                    Effect.map(Option.getOrUndefined),
                    Effect.orElseSucceed(() => undefined),
                  );
            recipient = questionRecipient(
              start === undefined ? detail : { ...detail, messages: [start, ...detail.messages] },
              startId,
              TurnId.make(event.turnId),
              event.participantId ?? null,
            );
          }
        }
      }
      const routed = recipient
        ? activities.map((activity) =>
            activity.kind === "user-input.requested"
              ? {
                  ...activity,
                  kind: REQUESTER_QUESTION,
                  payload: {
                    ...(typeof activity.payload === "object" ? activity.payload : {}),
                    ...recipient,
                  },
                  summary: "Question for the requesting agent",
                }
              : activity,
          )
        : activities;
      yield* Effect.forEach(routed, (activity, index) =>
        orchestrationEngine.dispatch({
          type: "thread.activity.append",
          commandId: providerCommandId(
            event,
            index === 0 ? "thread-activity-append" : `thread-activity-append-${index}`,
          ),
          threadId: thread.id,
          // In a room, an added agent's activity names it, so what it reports
          // (its context window, say) is told apart from the thread's own
          // agent's, which name nobody.
          activity:
            event.participantId != null && activity.participantId === undefined
              ? { ...activity, participantId: event.participantId }
              : activity,
          createdAt: activity.createdAt,
        }),
      ).pipe(Effect.asVoid);
    }).pipe(Effect.asVoid);

  const processDomainEvent = (event: TurnStartRequestedDomainEvent) =>
    orchestrationEngine.dispatch({
      type: "thread.activity.append",
      commandId: domainCommandId(event, "thread-turn-preparing-activity"),
      threadId: event.payload.threadId,
      activity: {
        id: EventId.make(`activity:${event.eventId}:provider-turn-preparing`),
        tone: "info",
        kind: "provider.turn.preparing",
        summary: "Preparing provider turn",
        payload: {
          phase: "preparing",
          detail: "Preparing context and provider session before handing off to the provider",
          ...(event.payload.modelSelection !== undefined
            ? { modelSelection: event.payload.modelSelection }
            : {}),
          // A Retry sends the same message again, so apps can tell which message moved accounts.
          // Only the chat's own agent: another agent's model says nothing about the chat's.
          ...(event.payload.participantId == null ? { messageId: event.payload.messageId } : {}),
        },
        turnId: null,
        createdAt: event.payload.createdAt,
      },
      createdAt: event.payload.createdAt,
    });

  // Time from a turn starting until its first streamed output event, using
  // the provider-stamped event timestamps so queueing delays don't skew it.
  const turnStartTimestamps = new Map<string, number>();
  const trackFirstOutputLatency = (event: ProviderRuntimeEvent): Effect.Effect<void> => {
    if (event.type === "turn.started") {
      if (event.turnId !== undefined) {
        const startedAtMs = Date.parse(event.createdAt);
        if (!Number.isNaN(startedAtMs)) {
          turnStartTimestamps.set(`${event.threadId}:${event.turnId}`, startedAtMs);
        }
      }
      return Effect.void;
    }
    if (event.type === "turn.completed" || event.type === "turn.aborted") {
      if (event.turnId !== undefined) {
        turnStartTimestamps.delete(`${event.threadId}:${event.turnId}`);
      }
      return Effect.void;
    }
    if (event.type === "session.exited") {
      for (const key of turnStartTimestamps.keys()) {
        if (key.startsWith(`${event.threadId}:`)) {
          turnStartTimestamps.delete(key);
        }
      }
      return Effect.void;
    }
    if (event.turnId === undefined || !isAgentOutputEvent(event)) {
      return Effect.void;
    }
    const key = `${event.threadId}:${event.turnId}`;
    const startedAtMs = turnStartTimestamps.get(key);
    if (startedAtMs === undefined) {
      return Effect.void;
    }
    turnStartTimestamps.delete(key);
    const firstOutputAtMs = Date.parse(event.createdAt);
    if (Number.isNaN(firstOutputAtMs)) {
      return Effect.void;
    }
    return Metric.update(
      Metric.withAttributes(
        providerFirstOutputDuration,
        metricAttributes({ provider: event.provider }),
      ),
      Duration.millis(Math.max(0, firstOutputAtMs - startedAtMs)),
    );
  };

  const processInput = (input: RuntimeIngestionInput) => {
    switch (input.source) {
      case "runtime":
        return processRuntimeEvent(input.event);
      case "domain":
        return processDomainEvent(input.event);
      case "background-stop":
        backgroundStoppedByUser.add(input.threadId);
        return settleHeldBackgroundTasks(input.threadId);
      case "background-settle":
        return settleHeldBackgroundTasks(input.threadId, input.holdId);
      case "background-discard":
        return Effect.sync(() => heldBackgroundTasks.delete(input.threadId)).pipe(Effect.asVoid);
      case "flush":
        return flushPendingStreamingAssistantMessages(input.threadId).pipe(Effect.asVoid);
      case "subagent-result-flush":
        return flushTimedSubagentResultActivities(input.threadId);
      case "activity-stream-flush":
        return flushTimedActivityStreams(input.threadId, input.force === true);
      case "side-turn-flush":
        return flushPendingActivityStreams(
          (_key, pending) =>
            pending.threadId === input.threadId && pending.event.sideTurnId === input.sideTurnId,
        );
    }
  };

  const processInputSafely = (input: RuntimeIngestionInput) => {
    const doneSignal =
      input.source === "activity-stream-flush" || input.source === "side-turn-flush"
        ? input.done
        : undefined;
    const effect = processInput(input).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.interrupt;
        }
        return Effect.logWarning("provider runtime ingestion failed to process event", {
          source: input.source,
          ...(input.source === "runtime" || input.source === "domain"
            ? { eventId: input.event.eventId, eventType: input.event.type }
            : {
                eventId: input.source === "flush" ? "streaming-assistant-flush" : input.source,
                eventType: "flush",
              }),
          cause: Cause.pretty(cause),
        });
      }),
    );
    return doneSignal !== undefined
      ? effect.pipe(Effect.ensuring(Deferred.succeed(doneSignal, undefined)))
      : effect;
  };

  // Per-thread sequential worker: preserves strict ordering within a thread
  // while letting independent threads stream without blocking one another.
  const worker = yield* makeKeyedSequentialWorker<ThreadId, RuntimeIngestionInput, never, never>(
    (_threadId, input) => processInputSafely(input),
  );

  const enqueuePendingSubagentResultFlushes = Ref.get(pendingSubagentResultActivitiesByKey).pipe(
    Effect.flatMap((pending) => {
      if (pending.size === 0) {
        return Effect.void;
      }
      const threadIds = new Set<ThreadId>();
      for (const entry of pending.values()) {
        threadIds.add(entry.threadId);
      }
      return Effect.forEach(
        threadIds,
        (threadId) => worker.enqueue(threadId, { source: "subagent-result-flush", threadId }),
        { discard: true },
      );
    }),
  );

  const enqueuePendingActivityStreamFlushes = Ref.get(pendingActivityStreamFlushesByKey).pipe(
    Effect.flatMap((pending) => {
      if (pending.size === 0) {
        return Effect.void;
      }
      const threadIds = new Set<ThreadId>();
      for (const entry of pending.values()) {
        threadIds.add(entry.threadId);
      }
      return Effect.forEach(
        threadIds,
        (threadId) =>
          worker.enqueue(threadId, { source: "activity-stream-flush", threadId, force: true }),
        { discard: true },
      );
    }),
  );

  const flushSideTurn: NonNullable<ProviderRuntimeIngestionShape["flushSideTurn"]> = (
    threadId,
    sideTurnId,
  ) =>
    Effect.gen(function* () {
      const done = yield* Deferred.make<void>();
      yield* worker.enqueue(threadId, {
        source: "side-turn-flush",
        threadId,
        sideTurnId,
        done,
      });
      yield* Deferred.await(done);
    });

  const start: ProviderRuntimeIngestionShape["start"] = () =>
    Effect.gen(function* () {
      yield* Effect.forkScoped(
        Stream.runForEach(providerService.streamEvents, (event) =>
          trackFirstOutputLatency(event).pipe(
            Effect.andThen(
              worker.enqueue(event.threadId, {
                source: "runtime",
                event: withPlainConnectionFailure(event),
              }),
            ),
          ),
        ),
      );
      yield* Effect.forkScoped(
        Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) => {
          if (
            event.type !== "thread.message-sent" &&
            event.type !== "thread.activity-appended" &&
            "threadId" in event.payload
          ) {
            invalidateThreadIngestionContext(event.payload.threadId);
          }
          if (event.type === "thread.turn-interrupt-requested") {
            const { threadId } = event.payload;
            return worker.enqueue(threadId, { source: "background-stop", threadId });
          }
          // Archiving stops the agent and its commands. A hold settled after
          // the thread is reopened would show those commands as running again.
          if (event.type === "thread.archived") {
            const { threadId } = event.payload;
            return worker.enqueue(threadId, { source: "background-discard", threadId });
          }
          if (event.type !== "thread.turn-start-requested") {
            return Effect.void;
          }
          return worker.enqueue(event.payload.threadId, { source: "domain", event });
        }),
      );
      yield* Effect.forkScoped(
        Queue.take(backgroundSettleRequests).pipe(
          Effect.flatMap(({ threadId, holdId }) =>
            Effect.sleep(backgroundWakeGrace).pipe(
              Effect.andThen(
                worker.enqueue(threadId, { source: "background-settle", threadId, holdId }),
              ),
              Effect.forkChild,
            ),
          ),
          Effect.forever,
        ),
      );
      yield* Effect.forkScoped(
        Queue.take(streamingFlushRequests).pipe(
          Effect.andThen(Effect.sleep(STREAMING_ASSISTANT_DELTA_FLUSH_INTERVAL)),
          Effect.andThen(Ref.set(streamingFlushQueued, false)),
          Effect.andThen(
            Ref.get(pendingStreamingAssistantMessages).pipe(
              Effect.flatMap((pending) => {
                if (pending.size === 0) {
                  return Effect.void;
                }
                const threadIds = new Set<ThreadId>();
                for (const entry of pending.values()) {
                  threadIds.add(entry.threadId);
                }
                return Effect.forEach(
                  threadIds,
                  (threadId) => worker.enqueue(threadId, { source: "flush", threadId }),
                  { discard: true },
                );
              }),
            ),
          ),
          Effect.forever,
        ),
      );
      yield* Effect.forkScoped(
        Queue.take(subagentResultFlushRequests).pipe(
          Effect.andThen(Effect.sleep(SUBAGENT_RESULT_ACTIVITY_FLUSH_INTERVAL)),
          Effect.andThen(Ref.set(subagentResultFlushQueued, false)),
          Effect.andThen(enqueuePendingSubagentResultFlushes),
          Effect.forever,
        ),
      );
      yield* Effect.forkScoped(
        Queue.take(activityStreamFlushRequests).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const pending = yield* Ref.get(pendingActivityStreamFlushesByKey);
              if (pending.size === 0) {
                yield* Ref.set(activityStreamFlushQueued, false);
                yield* requestActivityStreamFlushIfNeeded;
                return;
              }
              const wallNowMs = yield* Clock.currentTimeMillis;
              let nextDueWallMs = Number.POSITIVE_INFINITY;
              for (const entry of pending.values()) {
                if (entry.flushAfterWallMs < nextDueWallMs) {
                  nextDueWallMs = entry.flushAfterWallMs;
                }
              }
              const waitMs = Math.max(0, nextDueWallMs - wallNowMs);
              if (waitMs > 0) {
                yield* Effect.sleep(Duration.millis(waitMs));
              }
              yield* Ref.set(activityStreamFlushQueued, false);
              const afterSleepNowMs = yield* Clock.currentTimeMillis;
              const latestPending = yield* Ref.get(pendingActivityStreamFlushesByKey);
              const dueThreadIds = new Set<ThreadId>();
              for (const entry of latestPending.values()) {
                if (entry.flushAfterWallMs <= afterSleepNowMs) {
                  dueThreadIds.add(entry.threadId);
                }
              }
              if (dueThreadIds.size > 0) {
                const doneSignals: Array<Deferred.Deferred<void>> = [];
                for (const threadId of dueThreadIds) {
                  const done = yield* Deferred.make<void>();
                  doneSignals.push(done);
                  yield* worker.enqueue(threadId, {
                    source: "activity-stream-flush",
                    threadId,
                    done,
                  });
                }
                yield* Effect.forEach(doneSignals, Deferred.await, { discard: true });
              }
              yield* requestActivityStreamFlushIfNeeded;
            }),
          ),
          Effect.forever,
        ),
      );
    });

  return {
    start,
    drain: worker.drain.pipe(
      Effect.andThen(enqueuePendingSubagentResultFlushes),
      Effect.andThen(enqueuePendingActivityStreamFlushes),
      Effect.andThen(worker.drain),
    ),
    flushSideTurn,
  } satisfies ProviderRuntimeIngestionShape;
});

export const ProviderRuntimeIngestionLive = Layer.effect(
  ProviderRuntimeIngestionService,
  make,
).pipe(Layer.provide(ProjectionTurnRepositoryLive));
