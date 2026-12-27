import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  EventId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProviderItemId,
  PositiveInt,
  RuntimeItemId,
  RuntimeRequestId,
  RuntimeTaskId,
  ThreadId,
  SideTurnId,
  ThreadParticipantId,
  TrimmedNonEmptyString,
  TurnId,
} from "./baseSchemas.ts";
import { ProviderInstanceId, ProviderDriverKind } from "./providerInstance.ts";
import {
  OrchestrationBackgroundTaskKind,
  OrchestrationSubagentStatus,
  ProviderApprovalDecision,
} from "./orchestration.ts";
import { RuntimeMcpAppCall } from "./mcpApps.ts";
import { AwaitedWorkflowProgress, WorkflowRunUpdate } from "./workflow.ts";

const TrimmedNonEmptyStringSchema = TrimmedNonEmptyString;
const UnknownRecordSchema = Schema.Record(Schema.String, Schema.Unknown);

const RuntimeEventRawSource = Schema.Union([
  Schema.Literal("codex.app-server.notification"),
  Schema.Literal("codex.app-server.request"),
  Schema.Literal("codex.eventmsg"),
  Schema.Literal("claude.sdk.message"),
  Schema.Literal("claude.sdk.permission"),
  Schema.Literal("codex.sdk.thread-event"),
  Schema.Literal("opencode.sdk.event"),
  Schema.Literal("muse.msp.notification"),
  Schema.Literal("muse.msp.request"),
  Schema.Literal("pi.rpc.event"),
  Schema.Literal("pi.rpc.extension_ui"),
  Schema.Literal("cursor.sdk.event"),
  Schema.Literal("acp.jsonrpc"),
  Schema.TemplateLiteral(["acp.", Schema.String, ".extension"]),
]);
export type RuntimeEventRawSource = typeof RuntimeEventRawSource.Type;

export const RuntimeEventRaw = Schema.Struct({
  source: RuntimeEventRawSource,
  method: Schema.optional(TrimmedNonEmptyStringSchema),
  messageType: Schema.optional(TrimmedNonEmptyStringSchema),
  payload: Schema.Unknown,
});
export type RuntimeEventRaw = typeof RuntimeEventRaw.Type;

const ProviderRequestId = TrimmedNonEmptyStringSchema;
export type ProviderRequestId = typeof ProviderRequestId.Type;

const ProviderRefs = Schema.Struct({
  providerThreadId: Schema.optional(TrimmedNonEmptyStringSchema),
  providerTurnId: Schema.optional(TrimmedNonEmptyStringSchema),
  providerItemId: Schema.optional(ProviderItemId),
  providerRequestId: Schema.optional(ProviderRequestId),
});
export type ProviderRefs = typeof ProviderRefs.Type;

const RuntimeSessionState = Schema.Literals([
  "starting",
  "ready",
  "running",
  "waiting",
  "stopped",
  "error",
]);
export type RuntimeSessionState = typeof RuntimeSessionState.Type;

const RuntimeThreadState = Schema.Literals([
  "active",
  "idle",
  "archived",
  "closed",
  "compacted",
  "deleted",
  "error",
]);
export type RuntimeThreadState = typeof RuntimeThreadState.Type;

const RuntimeTurnState = Schema.Literals(["completed", "failed", "interrupted", "cancelled"]);
export type RuntimeTurnState = typeof RuntimeTurnState.Type;

const RuntimePlanStepStatus = Schema.Literals(["pending", "inProgress", "completed"]);
export type RuntimePlanStepStatus = typeof RuntimePlanStepStatus.Type;

const RuntimeItemStatus = Schema.Literals(["inProgress", "completed", "failed", "declined"]);
export type RuntimeItemStatus = typeof RuntimeItemStatus.Type;

const RuntimeContentStreamKind = Schema.Literals([
  "assistant_text",
  "reasoning_text",
  "reasoning_summary_text",
  "plan_text",
  "command_output",
  "file_change_output",
  "unknown",
]);
export type RuntimeContentStreamKind = typeof RuntimeContentStreamKind.Type;

const RuntimeSessionExitKind = Schema.Literals(["graceful", "error"]);
export type RuntimeSessionExitKind = typeof RuntimeSessionExitKind.Type;

const RuntimeErrorClass = Schema.Literals([
  "authentication_error",
  "provider_error",
  "transport_error",
  "permission_error",
  "validation_error",
  "unknown",
]);
export type RuntimeErrorClass = typeof RuntimeErrorClass.Type;

/**
 * Why a turn or a runtime failed, read by the driver from the agent's own
 * structured error code (Codex's `codexErrorInfo`, Claude's API error kind,
 * OpenCode's error type), never guessed from the message. Unset when the
 * agent gave no code, or one the driver does not know.
 *
 * - `rate_limit`: a usage limit, quota, rate limit or exhausted credits.
 * - `execution_limit`: the run hit a cap on its own size or cost (output
 *   tokens, turns, a token or dollar budget).
 * - `server_error`: the service failed internally (not overloaded).
 */
export const ProviderFailureCategory = Schema.Literals([
  "auth",
  "rate_limit",
  "context_length",
  "execution_limit",
  "overloaded",
  "server_error",
  "model_unavailable",
  "network",
  "permission",
  "validation",
  "refusal",
]);
export type ProviderFailureCategory = typeof ProviderFailureCategory.Type;

export const TOOL_LIFECYCLE_ITEM_TYPES = [
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "dynamic_tool_call",
  "collab_agent_tool_call",
  "web_search",
  "image_view",
] as const;

export const ToolLifecycleItemType = Schema.Literals(TOOL_LIFECYCLE_ITEM_TYPES);
export type ToolLifecycleItemType = typeof ToolLifecycleItemType.Type;

export function isToolLifecycleItemType(value: string): value is ToolLifecycleItemType {
  return TOOL_LIFECYCLE_ITEM_TYPES.includes(value as ToolLifecycleItemType);
}

export const CanonicalItemType = Schema.Literals([
  "user_message",
  "assistant_message",
  "reasoning",
  "plan",
  ...TOOL_LIFECYCLE_ITEM_TYPES,
  "review_entered",
  "review_exited",
  "context_compaction",
  "error",
  "unknown",
]);
export type CanonicalItemType = typeof CanonicalItemType.Type;

export const CanonicalRequestType = Schema.Literals([
  "command_execution_approval",
  "terminal_input_approval",
  "file_read_approval",
  "file_change_approval",
  "apply_patch_approval",
  "exec_command_approval",
  "tool_user_input",
  "mcp_elicitation",
  "permissions_approval",
  "dynamic_tool_call",
  "auth_tokens_refresh",
  "attestation_generate",
  "unknown",
]);
export type CanonicalRequestType = typeof CanonicalRequestType.Type;

const ProviderRuntimeEventType = Schema.Literals([
  "session.started",
  "session.configured",
  "session.state.changed",
  "session.cwd.changed",
  "page.published",
  "session.exited",
  "thread.started",
  "thread.state.changed",
  "thread.metadata.updated",
  "subagent.metadata.updated",
  "thread.token-usage.updated",
  "goal.updated",
  "goal.cleared",
  "session.check-backs.updated",
  "thread.realtime.started",
  "thread.realtime.item-added",
  "thread.realtime.audio.delta",
  "thread.realtime.transcript.done",
  "thread.realtime.sdp",
  "thread.realtime.error",
  "thread.realtime.closed",
  "turn.started",
  "turn.completed",
  "turn.aborted",
  "turn.status.updated",
  "turn.plan.updated",
  "turn.proposed.delta",
  "turn.proposed.completed",
  "turn.prompt-suggestion.updated",
  "turn.diff.updated",
  "item.started",
  "item.updated",
  "item.completed",
  "content.delta",
  "request.opened",
  "request.resolved",
  "user-input.requested",
  "user-input.resolved",
  "task.started",
  "task.snapshot.updated",
  "task.progress",
  "task.completed",
  "task.workflow.updated",
  "hook.started",
  "hook.progress",
  "hook.completed",
  "tool.progress",
  "tool.summary",
  "auth.status",
  "account.updated",
  "account.rate-limits.updated",
  "mcp.status.updated",
  "mcp.oauth.completed",
  "model.rerouted",
  "model.safety-buffering.updated",
  "config.warning",
  "deprecation.notice",
  "files.persisted",
  "runtime.warning",
  "runtime.error",
]);
export type ProviderRuntimeEventType = typeof ProviderRuntimeEventType.Type;

const SessionStartedType = Schema.Literal("session.started");
const SessionConfiguredType = Schema.Literal("session.configured");
const SessionStateChangedType = Schema.Literal("session.state.changed");
const SessionCwdChangedType = Schema.Literal("session.cwd.changed");
const PagePublishedType = Schema.Literal("page.published");
const SessionExitedType = Schema.Literal("session.exited");
const ThreadStartedType = Schema.Literal("thread.started");
const ThreadStateChangedType = Schema.Literal("thread.state.changed");
const ThreadMetadataUpdatedType = Schema.Literal("thread.metadata.updated");
const SubagentMetadataUpdatedType = Schema.Literal("subagent.metadata.updated");
const ThreadTokenUsageUpdatedType = Schema.Literal("thread.token-usage.updated");
const GoalUpdatedType = Schema.Literal("goal.updated");
const GoalClearedType = Schema.Literal("goal.cleared");
const SessionCheckBacksUpdatedType = Schema.Literal("session.check-backs.updated");
const ThreadRealtimeStartedType = Schema.Literal("thread.realtime.started");
const ThreadRealtimeItemAddedType = Schema.Literal("thread.realtime.item-added");
const ThreadRealtimeAudioDeltaType = Schema.Literal("thread.realtime.audio.delta");
const ThreadRealtimeTranscriptDoneType = Schema.Literal("thread.realtime.transcript.done");
const ThreadRealtimeSdpType = Schema.Literal("thread.realtime.sdp");
const ThreadRealtimeErrorType = Schema.Literal("thread.realtime.error");
const ThreadRealtimeClosedType = Schema.Literal("thread.realtime.closed");
const TurnStartedType = Schema.Literal("turn.started");
const TurnCompletedType = Schema.Literal("turn.completed");
const TurnAbortedType = Schema.Literal("turn.aborted");
const TurnStatusUpdatedType = Schema.Literal("turn.status.updated");
const TurnPlanUpdatedType = Schema.Literal("turn.plan.updated");
const TurnProposedDeltaType = Schema.Literal("turn.proposed.delta");
const TurnProposedCompletedType = Schema.Literal("turn.proposed.completed");
const TurnPromptSuggestionUpdatedType = Schema.Literal("turn.prompt-suggestion.updated");
const TurnDiffUpdatedType = Schema.Literal("turn.diff.updated");
const ItemStartedType = Schema.Literal("item.started");
const ItemUpdatedType = Schema.Literal("item.updated");
const ItemCompletedType = Schema.Literal("item.completed");
const ContentDeltaType = Schema.Literal("content.delta");
const RequestOpenedType = Schema.Literal("request.opened");
const RequestResolvedType = Schema.Literal("request.resolved");
const UserInputRequestedType = Schema.Literal("user-input.requested");
const UserInputResolvedType = Schema.Literal("user-input.resolved");
const TaskStartedType = Schema.Literal("task.started");
const TaskSnapshotUpdatedType = Schema.Literal("task.snapshot.updated");
const TaskProgressType = Schema.Literal("task.progress");
const TaskCompletedType = Schema.Literal("task.completed");
const TaskWorkflowUpdatedType = Schema.Literal("task.workflow.updated");
const HookStartedType = Schema.Literal("hook.started");
const HookProgressType = Schema.Literal("hook.progress");
const HookCompletedType = Schema.Literal("hook.completed");
const ToolProgressType = Schema.Literal("tool.progress");
const ToolSummaryType = Schema.Literal("tool.summary");
const AuthStatusType = Schema.Literal("auth.status");
const AccountUpdatedType = Schema.Literal("account.updated");
const AccountRateLimitsUpdatedType = Schema.Literal("account.rate-limits.updated");
const McpStatusUpdatedType = Schema.Literal("mcp.status.updated");
const McpOauthCompletedType = Schema.Literal("mcp.oauth.completed");
const ModelReroutedType = Schema.Literal("model.rerouted");
const ModelSafetyBufferingUpdatedType = Schema.Literal("model.safety-buffering.updated");
const ConfigWarningType = Schema.Literal("config.warning");
const DeprecationNoticeType = Schema.Literal("deprecation.notice");
const FilesPersistedType = Schema.Literal("files.persisted");
const RuntimeWarningType = Schema.Literal("runtime.warning");
const RuntimeErrorType = Schema.Literal("runtime.error");

const ProviderRuntimeEventBase = Schema.Struct({
  eventId: EventId,
  provider: ProviderDriverKind,
  // Optional during the driver/instance migration. See providerInstance.ts
  // for the routing-key-vs-driver-id distinction. Once every emitter
  // populates it (post-slice-4), routing flips to instance-id-only.
  providerInstanceId: Schema.optional(ProviderInstanceId),
  threadId: ThreadId,
  /**
   * In a room, the agent whose session emitted this event. ProviderService
   * sets it while mapping the agent's session key back to `threadId`;
   * adapters never do. Absent means the thread's own agent.
   */
  participantId: Schema.optional(ThreadParticipantId),
  /**
   * Set when the event came from a side-answer runtime (see SideTurnId).
   * ProviderService stamps it from the session key; adapters never do.
   */
  sideTurnId: Schema.optional(SideTurnId),
  createdAt: IsoDateTime,
  turnId: Schema.optional(TurnId),
  itemId: Schema.optional(RuntimeItemId),
  requestId: Schema.optional(RuntimeRequestId),
  providerRefs: Schema.optional(ProviderRefs),
  raw: Schema.optional(RuntimeEventRaw),
});
export type ProviderRuntimeEventBase = typeof ProviderRuntimeEventBase.Type;

const SessionStartedPayload = Schema.Struct({
  message: Schema.optional(TrimmedNonEmptyStringSchema),
  resume: Schema.optional(Schema.Unknown),
});
export type SessionStartedPayload = typeof SessionStartedPayload.Type;

const SessionConfiguredPayload = Schema.Struct({
  config: UnknownRecordSchema,
});
export type SessionConfiguredPayload = typeof SessionConfiguredPayload.Type;

const SessionStateChangedPayload = Schema.Struct({
  state: RuntimeSessionState,
  reason: Schema.optional(TrimmedNonEmptyStringSchema),
  detail: Schema.optional(Schema.Unknown),
});
export type SessionStateChangedPayload = typeof SessionStateChangedPayload.Type;

/**
 * The provider session's working directory no longer matches the checkout
 * the thread was configured with — e.g. the agent created and entered a git
 * worktree mid-session, or edited files in another worktree of the same
 * repository. `cwd` is the session's current absolute directory.
 */
const SessionCwdChangedPayload = Schema.Struct({
  cwd: TrimmedNonEmptyStringSchema,
  reason: Schema.optional(
    Schema.Literals(["worktree-entered", "worktree-exited", "session-init", "file-edited"]),
  ),
});
export type SessionCwdChangedPayload = typeof SessionCwdChangedPayload.Type;

/**
 * The provider's own publishing tool put a local page file online (Claude
 * Code's Artifact tool). `path` is the file it published, as the provider
 * names it, and `url` where the page now lives. Threadlines shows the local
 * copy in the turn, with the link.
 */
const PagePublishedPayload = Schema.Struct({
  path: TrimmedNonEmptyStringSchema,
  url: TrimmedNonEmptyStringSchema,
  title: Schema.optional(TrimmedNonEmptyStringSchema),
  icon: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type PagePublishedPayload = typeof PagePublishedPayload.Type;

/**
 * Leave for a driver to have a turn's message sent again by itself, given with
 * a turn only when a person sent the message and it went with nothing beyond
 * their words: a resend carries no one-time context. `chainEpoch` is the Stop
 * count the turn was asked under, so Stop still wins.
 */
export const ProviderTurnResend = Schema.Struct({
  messageId: MessageId,
  chainEpoch: Schema.optional(NonNegativeInt),
});
export type ProviderTurnResend = typeof ProviderTurnResend.Type;

const SessionExitedPayload = Schema.Struct({
  reason: Schema.optional(TrimmedNonEmptyStringSchema),
  recoverable: Schema.optional(Schema.Boolean),
  exitKind: Schema.optional(RuntimeSessionExitKind),
  /**
   * The runtime ended on a failure a fresh one may not hit, before the turn it
   * was running did anything, so the server sends the turn's message again on
   * a new runtime (ProviderTurnResend). The driver asks this once, and reports
   * the failure as usual if it comes back. `error` is what the thread shows if
   * it can't be sent.
   */
  resendTurn: Schema.optional(
    Schema.Struct({ ...ProviderTurnResend.fields, error: TrimmedNonEmptyStringSchema }),
  ),
  /**
   * The agent can't go on with this conversation (a model refused its saved
   * thinking, say): the server forgets it, so the next start opens a new
   * one seeded with the thread's history. Names the session by its start
   * time (ProviderSession.createdAt): only a binding that still holds that
   * session forgets, so a late exit never touches its replacement.
   */
  conversationLost: Schema.optional(Schema.Struct({ sessionCreatedAt: IsoDateTime })),
});
export type SessionExitedPayload = typeof SessionExitedPayload.Type;

const ThreadStartedPayload = Schema.Struct({
  providerThreadId: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type ThreadStartedPayload = typeof ThreadStartedPayload.Type;

const ThreadStateChangedPayload = Schema.Struct({
  state: RuntimeThreadState,
  detail: Schema.optional(Schema.Unknown),
});
export type ThreadStateChangedPayload = typeof ThreadStateChangedPayload.Type;

const ThreadMetadataUpdatedPayload = Schema.Struct({
  name: Schema.optional(TrimmedNonEmptyStringSchema),
  metadata: Schema.optional(UnknownRecordSchema),
});
export type ThreadMetadataUpdatedPayload = typeof ThreadMetadataUpdatedPayload.Type;

export const SubagentMetadataProvenance = Schema.Literals(["explicit", "provider"]);
export type SubagentMetadataProvenance = typeof SubagentMetadataProvenance.Type;

export const SubagentMetadataUpdatedPayload = Schema.Struct({
  callId: Schema.optional(TrimmedNonEmptyStringSchema),
  agentThreadId: Schema.optional(TrimmedNonEmptyStringSchema),
  parentAgentThreadId: Schema.optional(TrimmedNonEmptyStringSchema),
  /** Provider id the transcript route addresses this agent by, when it differs
   *  from `agentThreadId`. */
  transcriptAgentId: Schema.optional(TrimmedNonEmptyStringSchema),
  agentPath: Schema.optional(TrimmedNonEmptyStringSchema),
  /** Nesting depth (1 = spawned by the main agent), for providers that report
   *  it directly instead of through an agent path. */
  treeDepth: Schema.optional(NonNegativeInt),
  /** See OrchestrationSubagent.isBackgrounded. */
  isBackgrounded: Schema.optional(Schema.Boolean),
  agentNickname: Schema.optional(TrimmedNonEmptyStringSchema),
  agentRole: Schema.optional(TrimmedNonEmptyStringSchema),
  /** The provider that runs this agent, when it is not the one reporting it:
   *  a Claude session that launches `codex exec` reports a Codex agent. Absent
   *  means the reporting provider runs it. See
   *  OrchestrationSubagent.agentProvider. */
  agentProvider: Schema.optional(ProviderDriverKind),
  taskName: Schema.optional(TrimmedNonEmptyStringSchema),
  objective: Schema.optional(TrimmedNonEmptyStringSchema),
  /** Lifecycle state, for providers whose subagents have no separate activity
   *  stream to infer it from. Absent leaves the projected status untouched. */
  status: Schema.optional(OrchestrationSubagentStatus),
  model: Schema.optional(TrimmedNonEmptyStringSchema),
  /** The model the provider actually ran, when it is known separately from the
   *  requested one. */
  resolvedModel: Schema.optional(TrimmedNonEmptyStringSchema),
  reasoningEffort: Schema.optional(TrimmedNonEmptyStringSchema),
  modelSource: Schema.optional(SubagentMetadataProvenance),
  reasoningEffortSource: Schema.optional(SubagentMetadataProvenance),
  /** The agent's final report, when the provider can recover one. */
  resultBody: Schema.optional(Schema.String),
  resultCreatedAt: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type SubagentMetadataUpdatedPayload = typeof SubagentMetadataUpdatedPayload.Type;

/** One model/effort/speed slice of a provider's per-thread usage estimate. */
export const ThreadUsageBreakdownGroup = Schema.Struct({
  model: Schema.optional(TrimmedNonEmptyStringSchema),
  reasoningEffort: Schema.optional(TrimmedNonEmptyStringSchema),
  speed: Schema.optional(TrimmedNonEmptyStringSchema),
  estimatedUsageCreditsMicros: NonNegativeInt,
  inputTokens: Schema.optional(NonNegativeInt),
  cachedInputTokens: Schema.optional(NonNegativeInt),
  netNewInputTokens: Schema.optional(NonNegativeInt),
  outputTokens: Schema.optional(NonNegativeInt),
  totalTokens: Schema.optional(NonNegativeInt),
});
export type ThreadUsageBreakdownGroup = typeof ThreadUsageBreakdownGroup.Type;

/** Provider-estimated cumulative credits and USD for one thread (Codex `account/usage/read`). */
export const ThreadUsageEstimate = Schema.Struct({
  estimatedUsageCreditsMicros: NonNegativeInt,
  estimatedUsageUsdMicros: Schema.optional(NonNegativeInt),
  nativeUsageUsdMicros: Schema.optional(NonNegativeInt),
  groups: Schema.Array(ThreadUsageBreakdownGroup),
});
export type ThreadUsageEstimate = typeof ThreadUsageEstimate.Type;

export const ThreadTokenUsageSnapshot = Schema.Struct({
  usedTokens: NonNegativeInt,
  totalProcessedTokens: Schema.optional(NonNegativeInt),
  maxTokens: Schema.optional(PositiveInt),
  inputTokens: Schema.optional(NonNegativeInt),
  cachedInputTokens: Schema.optional(NonNegativeInt),
  outputTokens: Schema.optional(NonNegativeInt),
  reasoningOutputTokens: Schema.optional(NonNegativeInt),
  lastUsedTokens: Schema.optional(NonNegativeInt),
  lastInputTokens: Schema.optional(NonNegativeInt),
  lastCachedInputTokens: Schema.optional(NonNegativeInt),
  lastOutputTokens: Schema.optional(NonNegativeInt),
  lastReasoningOutputTokens: Schema.optional(NonNegativeInt),
  toolUses: Schema.optional(NonNegativeInt),
  durationMs: Schema.optional(NonNegativeInt),
  compactsAutomatically: Schema.optional(Schema.Boolean),
  /** Provider-reported breakdown of what currently fills the context window,
   *  in the provider's own order. Absent when the provider has no breakdown. */
  contextCategories: Schema.optional(
    Schema.Array(
      Schema.Struct({
        name: TrimmedNonEmptyStringSchema,
        tokens: NonNegativeInt,
        /** The provider's stable key for the row, where its name can change. */
        id: Schema.optional(TrimmedNonEmptyStringSchema),
        /** Space held back for compaction: empty, but not free. */
        reserved: Schema.optional(Schema.Boolean),
      }),
    ),
  ),
  /** Provider-estimated cumulative usage for this thread (credits and USD). */
  threadUsage: Schema.optional(ThreadUsageEstimate),
});
export type ThreadTokenUsageSnapshot = typeof ThreadTokenUsageSnapshot.Type;

const ThreadTokenUsageUpdatedPayload = Schema.Struct({
  usage: ThreadTokenUsageSnapshot,
});
export type ThreadTokenUsageUpdatedPayload = typeof ThreadTokenUsageUpdatedPayload.Type;

/** Provider-normalized long-horizon goal snapshot (Codex and Claude goal
 *  mode). Status literals mirror the Codex app-server ThreadGoal values
 *  verbatim; Claude goals use active, complete (met) and blocked (judged
 *  impossible). */
export const RuntimeThreadGoalSnapshot = Schema.Struct({
  objective: TrimmedNonEmptyStringSchema,
  status: Schema.Literals([
    "active",
    "paused",
    "blocked",
    "usageLimited",
    "budgetLimited",
    "complete",
  ]),
  tokenBudget: Schema.optional(Schema.NullOr(NonNegativeInt)),
  tokensUsed: NonNegativeInt,
  timeUsedSeconds: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /** Claude: times its evaluator has checked the goal. */
  checks: Schema.optional(NonNegativeInt),
  /** Claude: the evaluator's latest reason (not met yet, or why it is done). */
  lastCheck: Schema.optional(TrimmedNonEmptyStringSchema),
  /**
   * Claude: with `complete`, a limit in the goal's own text ended it before it
   * was met. A field, not a status: older peers can't read a new status.
   */
  endedByLimit: Schema.optional(Schema.Literal(true)),
});
export type RuntimeThreadGoalSnapshot = typeof RuntimeThreadGoalSnapshot.Type;

const GoalUpdatedPayload = Schema.Struct({
  goal: RuntimeThreadGoalSnapshot,
});
export type GoalUpdatedPayload = typeof GoalUpdatedPayload.Type;

const GoalClearedPayload = Schema.Struct({});
export type GoalClearedPayload = typeof GoalClearedPayload.Type;

/** A time the agent set itself to come back (see OrchestrationCheckBack;
 *  the agent is the event's own). */
export const RuntimeCheckBack = Schema.Struct({
  id: TrimmedNonEmptyStringSchema,
  scheduledFor: IsoDateTime,
  exact: Schema.Boolean,
  recurring: Schema.Boolean,
  schedule: Schema.optional(TrimmedNonEmptyStringSchema),
  description: Schema.optional(TrimmedNonEmptyStringSchema),
  /** See OrchestrationCheckBack.prompt. */
  prompt: Schema.optional(TrimmedNonEmptyStringSchema),
  /** See OrchestrationCheckBack.cron. */
  cron: Schema.optional(TrimmedNonEmptyStringSchema),
  durable: Schema.Boolean,
});
export type RuntimeCheckBack = typeof RuntimeCheckBack.Type;

/**
 * The session's pending check-backs, whole (an authoritative level signal).
 * `ended`: ones that will not fire because the runtime stopped while they
 * were pending. `partial`: the runtime hasn't reported its own list yet, so
 * jobs saved to the project that it restored may be missing; ones already
 * listed as saved are kept.
 */
const SessionCheckBacksUpdatedPayload = Schema.Struct({
  checkBacks: Schema.Array(RuntimeCheckBack),
  ended: Schema.optional(Schema.Array(RuntimeCheckBack)),
  partial: Schema.optional(Schema.Boolean),
});
export type SessionCheckBacksUpdatedPayload = typeof SessionCheckBacksUpdatedPayload.Type;

const ThreadRealtimeStartedPayload = Schema.Struct({
  realtimeSessionId: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type ThreadRealtimeStartedPayload = typeof ThreadRealtimeStartedPayload.Type;

const ThreadRealtimeItemAddedPayload = Schema.Struct({
  item: Schema.Unknown,
});
export type ThreadRealtimeItemAddedPayload = typeof ThreadRealtimeItemAddedPayload.Type;

const ThreadRealtimeAudioDeltaPayload = Schema.Struct({
  audio: Schema.Struct({
    data: Schema.String,
    sampleRate: NonNegativeInt,
    numChannels: NonNegativeInt,
    samplesPerChannel: Schema.optional(NonNegativeInt),
    itemId: Schema.optional(TrimmedNonEmptyStringSchema),
  }),
});
export type ThreadRealtimeAudioDeltaPayload = typeof ThreadRealtimeAudioDeltaPayload.Type;

const ThreadRealtimeTranscriptDonePayload = Schema.Struct({
  role: TrimmedNonEmptyStringSchema,
  text: Schema.String,
});
export type ThreadRealtimeTranscriptDonePayload = typeof ThreadRealtimeTranscriptDonePayload.Type;

const ThreadRealtimeSdpPayload = Schema.Struct({
  sdp: TrimmedNonEmptyStringSchema,
});
export type ThreadRealtimeSdpPayload = typeof ThreadRealtimeSdpPayload.Type;

const ThreadRealtimeErrorPayload = Schema.Struct({
  message: TrimmedNonEmptyStringSchema,
});
export type ThreadRealtimeErrorPayload = typeof ThreadRealtimeErrorPayload.Type;

const ThreadRealtimeClosedPayload = Schema.Struct({
  reason: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type ThreadRealtimeClosedPayload = typeof ThreadRealtimeClosedPayload.Type;

/** What started a turn the provider began by itself, when it said. */
export const TurnTrigger = Schema.Struct({
  /** A check-back the agent had set fired. */
  kind: Schema.Literal("check-back"),
  checkBackId: Schema.optional(TrimmedNonEmptyStringSchema),
  scheduledFor: Schema.optional(IsoDateTime),
  recurring: Schema.optional(Schema.Boolean),
});
export type TurnTrigger = typeof TurnTrigger.Type;

const TurnStartedPayload = Schema.Struct({
  model: Schema.optional(TrimmedNonEmptyStringSchema),
  effort: Schema.optional(TrimmedNonEmptyStringSchema),
  trigger: Schema.optional(TurnTrigger),
});
export type TurnStartedPayload = typeof TurnStartedPayload.Type;

/**
 * A failed turn's error is the user's plan usage limit, not a brief rate limit:
 * the driver only says so on the agent's own word (its limit event or its
 * usage-limit message). `resetsAt` when the agent or its usage reading named
 * one; `window` as in OrchestrationUsageLimitWindow; `free` as in
 * OrchestrationSessionUsageLimit.
 */
export const RuntimeUsageLimit = Schema.Struct({
  window: Schema.optional(Schema.Literals(["session", "weekly"])),
  resetsAt: Schema.optional(IsoDateTime),
  free: Schema.optional(Schema.Literal(true)),
});
export type RuntimeUsageLimit = typeof RuntimeUsageLimit.Type;

const TurnCompletedPayload = Schema.Struct({
  state: RuntimeTurnState,
  stopReason: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
  usage: Schema.optional(Schema.Unknown),
  modelUsage: Schema.optional(UnknownRecordSchema),
  totalCostUsd: Schema.optional(Schema.Number),
  errorMessage: Schema.optional(TrimmedNonEmptyStringSchema),
  failureCategory: Schema.optional(ProviderFailureCategory),
  usageLimit: Schema.optional(RuntimeUsageLimit),
});
export type TurnCompletedPayload = typeof TurnCompletedPayload.Type;

const TurnAbortedPayload = Schema.Struct({
  reason: TrimmedNonEmptyStringSchema,
});
export type TurnAbortedPayload = typeof TurnAbortedPayload.Type;

const RuntimePlanStep = Schema.Struct({
  step: TrimmedNonEmptyStringSchema,
  status: RuntimePlanStepStatus,
});
export type RuntimePlanStep = typeof RuntimePlanStep.Type;

/** Transient provider-side turn status ("Rate limited · retrying"); each event replaces the last. */
const TurnStatusUpdatedPayload = Schema.Struct({
  statusMessage: TrimmedNonEmptyStringSchema,
});
export type TurnStatusUpdatedPayload = typeof TurnStatusUpdatedPayload.Type;

const TurnPlanUpdatedPayload = Schema.Struct({
  explanation: Schema.optional(Schema.NullOr(TrimmedNonEmptyStringSchema)),
  plan: Schema.Array(RuntimePlanStep),
});
export type TurnPlanUpdatedPayload = typeof TurnPlanUpdatedPayload.Type;

const TurnProposedDeltaPayload = Schema.Struct({
  delta: Schema.String,
});
export type TurnProposedDeltaPayload = typeof TurnProposedDeltaPayload.Type;

const TurnProposedCompletedPayload = Schema.Struct({
  planMarkdown: TrimmedNonEmptyStringSchema,
});
export type TurnProposedCompletedPayload = typeof TurnProposedCompletedPayload.Type;

const TurnPromptSuggestionUpdatedPayload = Schema.Struct({
  /** Non-empty suggested next user prompt, or `null` to withdraw an earlier suggestion for the turn. */
  suggestion: Schema.Union([TrimmedNonEmptyStringSchema, Schema.Null]),
});
export type TurnPromptSuggestionUpdatedPayload = typeof TurnPromptSuggestionUpdatedPayload.Type;

const TurnDiffUpdatedPayload = Schema.Struct({
  unifiedDiff: Schema.String,
});
export type TurnDiffUpdatedPayload = typeof TurnDiffUpdatedPayload.Type;

export const ItemLifecyclePayload = Schema.Struct({
  itemType: CanonicalItemType,
  status: Schema.optional(RuntimeItemStatus),
  title: Schema.optional(TrimmedNonEmptyStringSchema),
  detail: Schema.optional(TrimmedNonEmptyStringSchema),
  data: Schema.optional(Schema.Unknown),
  /** On a completed MCP tool call whose tool declares an app (mcpApps.ts). */
  mcpApp: Schema.optional(RuntimeMcpAppCall),
});
export type ItemLifecyclePayload = typeof ItemLifecyclePayload.Type;

const ContentDeltaPayload = Schema.Struct({
  streamKind: RuntimeContentStreamKind,
  delta: Schema.String,
  contentIndex: Schema.optional(Schema.Int),
  summaryIndex: Schema.optional(Schema.Int),
});
export type ContentDeltaPayload = typeof ContentDeltaPayload.Type;

export const ProviderApprovalDecisionWarnings = Schema.Struct({
  accept: Schema.optional(TrimmedNonEmptyStringSchema),
  acceptForSession: Schema.optional(TrimmedNonEmptyStringSchema),
  decline: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type ProviderApprovalDecisionWarnings = typeof ProviderApprovalDecisionWarnings.Type;

const RequestOpenedPayload = Schema.Struct({
  requestType: CanonicalRequestType,
  environmentId: Schema.optional(TrimmedNonEmptyStringSchema),
  detail: Schema.optional(TrimmedNonEmptyStringSchema),
  /** The answers the provider accepts for this approval. Absent: all of them. */
  availableDecisions: Schema.optional(Schema.Array(ProviderApprovalDecision)),
  /** A risk the provider attached to an answer (Antigravity's "allow always"). */
  decisionWarnings: Schema.optional(ProviderApprovalDecisionWarnings),
  /** The agent's own sentence for the request ("Claude wants to read notes.txt"). */
  title: Schema.optional(TrimmedNonEmptyStringSchema),
  /** Why the agent asks rather than going ahead. */
  reason: Schema.optional(TrimmedNonEmptyStringSchema),
  /** What approving allows, in the agent's words. */
  description: Schema.optional(TrimmedNonEmptyStringSchema),
  /** The file or folder that made the agent ask, when one did. */
  blockedPath: Schema.optional(TrimmedNonEmptyStringSchema),
  /**
   * Extra hosts a sandboxed command asked to reach for this run alone
   * (Claude Code's `allowed_domains` on `Bash`, `PowerShell`, or `Monitor`).
   */
  allowedDomains: Schema.optional(Schema.Array(TrimmedNonEmptyStringSchema)),
  /** The agent asks that this one not be approved by habit: Approve is not the highlighted answer. */
  defaultToNo: Schema.optional(Schema.Boolean),
  args: Schema.optional(Schema.Unknown),
});
export type RequestOpenedPayload = typeof RequestOpenedPayload.Type;

const RequestResolvedPayload = Schema.Struct({
  reason: Schema.optional(TrimmedNonEmptyStringSchema),
  requestType: CanonicalRequestType,
  decision: Schema.optional(TrimmedNonEmptyStringSchema),
  resolution: Schema.optional(Schema.Unknown),
});
export type RequestResolvedPayload = typeof RequestResolvedPayload.Type;

const UserInputQuestionOption = Schema.Struct({
  label: TrimmedNonEmptyStringSchema,
  description: TrimmedNonEmptyStringSchema,
});
export type UserInputQuestionOption = typeof UserInputQuestionOption.Type;

export const UserInputQuestion = Schema.Struct({
  id: TrimmedNonEmptyStringSchema,
  header: TrimmedNonEmptyStringSchema,
  question: TrimmedNonEmptyStringSchema,
  options: Schema.Array(UserInputQuestionOption),
  multiSelect: Schema.optional(Schema.Boolean).pipe(
    Schema.withConstructorDefault(Effect.succeed(false)),
  ),
});
export type UserInputQuestion = typeof UserInputQuestion.Type;

export const McpElicitationField = Schema.Struct({
  name: Schema.String,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  type: Schema.Literals(["string", "number", "integer", "boolean", "array"]),
  required: Schema.Boolean,
  options: Schema.optional(
    Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String })),
  ),
  defaultValue: Schema.optional(
    Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Array(Schema.String)]),
  ),
  minimum: Schema.optional(Schema.Number),
  maximum: Schema.optional(Schema.Number),
  minLength: Schema.optional(Schema.Number),
  maxLength: Schema.optional(Schema.Number),
  minItems: Schema.optional(Schema.Number),
  maxItems: Schema.optional(Schema.Number),
  format: Schema.optional(Schema.Literals(["email", "uri", "date", "date-time"])),
});
export type McpElicitationField = typeof McpElicitationField.Type;

export const McpElicitation = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("form"),
    serverName: Schema.String,
    message: Schema.String,
    fields: Schema.Array(McpElicitationField),
  }),
  Schema.Struct({
    mode: Schema.Literal("url"),
    serverName: Schema.String,
    message: Schema.String,
    url: Schema.String,
  }),
]);
export type McpElicitation = typeof McpElicitation.Type;

export const UserInputRequestedPayload = Schema.Struct({
  questions: Schema.Array(UserInputQuestion),
  elicitation: Schema.optional(McpElicitation),
  /** False when the agent keeps working while the question is open (Codex
   *  0.150+ non-blocking `request_user_input`). Absent means blocking. */
  isBlocking: Schema.optional(Schema.Boolean),
  /** Async message questions receive a user message instead of an RPC response. */
  responseMode: Schema.optional(Schema.Literal("message")),
  /**
   * The agent reads any text as an answer and can be told a question went
   * unanswered (skipped, closed, or answered in the chat instead), so the card
   * offers Skip, Close and Reply in chat. Absent: each question needs one of
   * its own answers, as a yes/no confirmation or a choice matched against the
   * options does.
   */
  canLeaveUnanswered: Schema.optional(Schema.Boolean),
});
export type UserInputRequestedPayload = typeof UserInputRequestedPayload.Type;

const UserInputResolvedPayload = Schema.Struct({
  answers: UnknownRecordSchema,
  reason: Schema.optional(TrimmedNonEmptyStringSchema),
  /** The agent outside Threadlines that gave the answers, when the user did not. */
  answeredBy: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type UserInputResolvedPayload = typeof UserInputResolvedPayload.Type;

const TaskStartedPayload = Schema.Struct({
  taskId: RuntimeTaskId,
  description: Schema.optional(TrimmedNonEmptyStringSchema),
  taskType: Schema.optional(TrimmedNonEmptyStringSchema),
  /** Tool call that started the task (e.g. a background subagent's Task tool
   *  use), so consumers can link the task to the originating tool item. */
  toolUseId: Schema.optional(TrimmedNonEmptyStringSchema),
  /** Subagent type for agent tasks (e.g. "Explore"), when the provider
   *  reports one. */
  subagentType: Schema.optional(TrimmedNonEmptyStringSchema),
  /** Authoritative live-task snapshots own this provider's pending count, so
   *  this edge enriches lifecycle UI without incrementing it. */
  pendingCountManagedBySnapshot: Schema.optional(Schema.Boolean),
  /** Spawn tool call of the agent this task ran INSIDE, when the task was
   *  started by a subagent rather than the main model (e.g. a background test
   *  run the agent kicked off). Lets consumers attribute the task's rows to
   *  the agent instead of narrating them as the conversation's own work. */
  ownerAgentToolUseId: Schema.optional(TrimmedNonEmptyStringSchema),
  /** The task runs in the background (its spawning tool call returned at
   *  once) rather than blocking the turn. */
  isBackgrounded: Schema.optional(Schema.Boolean),
  /** Nesting depth of a spawned agent task: 1 for a top-level spawn, N+1
   *  when spawned from inside a depth-N agent. */
  spawnDepth: Schema.optional(NonNegativeInt),
  /** Housekeeping the provider does not count as user work (e.g. live-update
   *  watchers). Never counts toward pending background work. */
  ambient: Schema.optional(Schema.Boolean),
  /** The driver can stop this task on its own, without ending the session
   *  (`thread.background-task.stop`). Absent means it can't. */
  stoppable: Schema.optional(Schema.Boolean),
});
export type TaskStartedPayload = typeof TaskStartedPayload.Type;

const TaskSnapshotUpdatedPayload = Schema.Struct({
  /** Authoritative replace-all set of background tasks currently alive in
   *  the provider process. */
  tasks: Schema.Array(
    Schema.Struct({
      taskId: RuntimeTaskId,
      taskType: Schema.optional(TrimmedNonEmptyStringSchema),
      description: Schema.optional(TrimmedNonEmptyStringSchema),
      /** See TaskStartedPayload.ambient. Ambient tasks stay in the snapshot
       *  for task panels but do not count as pending background work. */
      ambient: Schema.optional(Schema.Boolean),
      /** False when the agent is not waiting for the task to finish: a
       *  process meant to keep running (a dev server, a watcher). It still
       *  counts as pending background work, which keeps its runtime alive,
       *  but the thread does not read as waiting on it. Absent means awaited. */
      awaited: Schema.optional(Schema.Boolean),
      /** What the task is, for saying what the thread waits on. Absent reads
       *  as "other". */
      kind: Schema.optional(OrchestrationBackgroundTaskKind),
      /** A workflow run's progress. The driver re-sends the snapshot when it
       *  changes (an agent finished, a phase began), not on every step. */
      workflow: Schema.optional(AwaitedWorkflowProgress),
      /** See TaskStartedPayload.stoppable. */
      stoppable: Schema.optional(Schema.Boolean),
      /** See TaskStartedPayload.toolUseId. */
      toolUseId: Schema.optional(TrimmedNonEmptyStringSchema),
    }),
  ),
});
export type TaskSnapshotUpdatedPayload = typeof TaskSnapshotUpdatedPayload.Type;

const TaskProgressPayload = Schema.Struct({
  taskId: RuntimeTaskId,
  description: TrimmedNonEmptyStringSchema,
  summary: Schema.optional(TrimmedNonEmptyStringSchema),
  usage: Schema.optional(Schema.Unknown),
  lastToolName: Schema.optional(TrimmedNonEmptyStringSchema),
  toolUseId: Schema.optional(TrimmedNonEmptyStringSchema),
  subagentType: Schema.optional(TrimmedNonEmptyStringSchema),
  /** See TaskStartedPayload.ownerAgentToolUseId. */
  ownerAgentToolUseId: Schema.optional(TrimmedNonEmptyStringSchema),
  /** See TaskStartedPayload.stoppable. Restated here because a long-lived
   *  task's start can leave the thread's recent activity window. */
  stoppable: Schema.optional(Schema.Boolean),
});
export type TaskProgressPayload = typeof TaskProgressPayload.Type;

const TaskApprovalReviewStatus = Schema.Literals([
  "inProgress",
  "approved",
  "denied",
  "timedOut",
  "aborted",
]);

const TaskApprovalReviewResult = Schema.Struct({
  status: TaskApprovalReviewStatus,
  rationale: Schema.optional(TrimmedNonEmptyStringSchema),
  riskLevel: Schema.optional(Schema.Literals(["low", "medium", "high", "critical"])),
  userAuthorization: Schema.optional(Schema.Literals(["unknown", "low", "medium", "high"])),
});

const TaskCompletedPayload = Schema.Struct({
  taskId: RuntimeTaskId,
  status: Schema.Literals(["completed", "failed", "stopped"]),
  summary: Schema.optional(TrimmedNonEmptyStringSchema),
  taskType: Schema.optional(TrimmedNonEmptyStringSchema),
  /** Structured outcome for Codex approval-review tasks. Consumers use this
   *  instead of parsing the provider's human-readable guardian warning. */
  approvalReview: Schema.optional(TaskApprovalReviewResult),
  usage: Schema.optional(Schema.Unknown),
  /** Tool call that started the task (e.g. a background subagent's Task tool
   *  use), so consumers can settle the originating tool's UI state. */
  toolUseId: Schema.optional(TrimmedNonEmptyStringSchema),
  /** Authoritative live-task snapshots own this provider's pending count, so
   *  this edge enriches lifecycle UI without decrementing it. */
  pendingCountManagedBySnapshot: Schema.optional(Schema.Boolean),
  /** See TaskStartedPayload.ownerAgentToolUseId. */
  ownerAgentToolUseId: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type TaskCompletedPayload = typeof TaskCompletedPayload.Type;

/** A background task that is a workflow run: what changed in it. See WorkflowRunUpdate. */
const TaskWorkflowUpdatedPayload = WorkflowRunUpdate;
export type TaskWorkflowUpdatedPayload = typeof TaskWorkflowUpdatedPayload.Type;

const HookStartedPayload = Schema.Struct({
  hookId: TrimmedNonEmptyStringSchema,
  hookName: TrimmedNonEmptyStringSchema,
  hookEvent: TrimmedNonEmptyStringSchema,
});
export type HookStartedPayload = typeof HookStartedPayload.Type;

const HookProgressPayload = Schema.Struct({
  hookId: TrimmedNonEmptyStringSchema,
  output: Schema.optional(Schema.String),
  stdout: Schema.optional(Schema.String),
  stderr: Schema.optional(Schema.String),
});
export type HookProgressPayload = typeof HookProgressPayload.Type;

const HookCompletedPayload = Schema.Struct({
  hookId: TrimmedNonEmptyStringSchema,
  /** The hook's trigger (SessionStart, PreToolUse...), so a failure can say which hook failed. */
  hookEvent: Schema.optional(TrimmedNonEmptyStringSchema),
  outcome: Schema.Literals(["success", "error", "cancelled"]),
  output: Schema.optional(Schema.String),
  stdout: Schema.optional(Schema.String),
  stderr: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Int),
});
export type HookCompletedPayload = typeof HookCompletedPayload.Type;

const ToolProgressPayload = Schema.Struct({
  toolUseId: Schema.optional(TrimmedNonEmptyStringSchema),
  toolName: Schema.optional(TrimmedNonEmptyStringSchema),
  summary: Schema.optional(TrimmedNonEmptyStringSchema),
  elapsedSeconds: Schema.optional(Schema.Number),
});
export type ToolProgressPayload = typeof ToolProgressPayload.Type;

const ToolSummaryPayload = Schema.Struct({
  summary: TrimmedNonEmptyStringSchema,
  precedingToolUseIds: Schema.optional(Schema.Array(TrimmedNonEmptyStringSchema)),
});
export type ToolSummaryPayload = typeof ToolSummaryPayload.Type;

const AuthStatusPayload = Schema.Struct({
  isAuthenticating: Schema.optional(Schema.Boolean),
  output: Schema.optional(Schema.Array(Schema.String)),
  error: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type AuthStatusPayload = typeof AuthStatusPayload.Type;

const AccountUpdatedPayload = Schema.Struct({
  account: Schema.Unknown,
});
export type AccountUpdatedPayload = typeof AccountUpdatedPayload.Type;

const AccountRateLimitsUpdatedPayload = Schema.Struct({
  rateLimits: Schema.Unknown,
});
export type AccountRateLimitsUpdatedPayload = typeof AccountRateLimitsUpdatedPayload.Type;

const McpStatusUpdatedPayload = Schema.Struct({
  status: Schema.Unknown,
});
export type McpStatusUpdatedPayload = typeof McpStatusUpdatedPayload.Type;

const McpOauthCompletedPayload = Schema.Struct({
  success: Schema.Boolean,
  name: Schema.optional(TrimmedNonEmptyStringSchema),
  error: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type McpOauthCompletedPayload = typeof McpOauthCompletedPayload.Type;

const ModelReroutedPayload = Schema.Struct({
  fromModel: TrimmedNonEmptyStringSchema,
  toModel: TrimmedNonEmptyStringSchema,
  reason: TrimmedNonEmptyStringSchema,
});
export type ModelReroutedPayload = typeof ModelReroutedPayload.Type;

const ModelSafetyBufferingUpdatedPayload = Schema.Struct({
  model: TrimmedNonEmptyStringSchema,
  useCases: Schema.Array(TrimmedNonEmptyStringSchema),
  reasons: Schema.Array(TrimmedNonEmptyStringSchema),
  showBufferingUi: Schema.Boolean,
  fasterModel: Schema.NullOr(TrimmedNonEmptyStringSchema),
});
export type ModelSafetyBufferingUpdatedPayload = typeof ModelSafetyBufferingUpdatedPayload.Type;

const ConfigWarningPayload = Schema.Struct({
  summary: TrimmedNonEmptyStringSchema,
  details: Schema.optional(TrimmedNonEmptyStringSchema),
  path: Schema.optional(TrimmedNonEmptyStringSchema),
  range: Schema.optional(Schema.Unknown),
});
export type ConfigWarningPayload = typeof ConfigWarningPayload.Type;

const DeprecationNoticePayload = Schema.Struct({
  summary: TrimmedNonEmptyStringSchema,
  details: Schema.optional(TrimmedNonEmptyStringSchema),
});
export type DeprecationNoticePayload = typeof DeprecationNoticePayload.Type;

const FilesPersistedPayload = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      filename: TrimmedNonEmptyStringSchema,
      fileId: TrimmedNonEmptyStringSchema,
    }),
  ),
  failed: Schema.optional(
    Schema.Array(
      Schema.Struct({
        filename: TrimmedNonEmptyStringSchema,
        error: TrimmedNonEmptyStringSchema,
      }),
    ),
  ),
});
export type FilesPersistedPayload = typeof FilesPersistedPayload.Type;

const RuntimeWarningPayload = Schema.Struct({
  message: TrimmedNonEmptyStringSchema,
  detail: Schema.optional(Schema.Unknown),
  /** Stable machine-readable category (e.g. "api-retry") so clients can
   *  group or collapse recurring warnings without parsing the message. */
  warningKind: Schema.optional(Schema.String),
});
export type RuntimeWarningPayload = typeof RuntimeWarningPayload.Type;

const RuntimeErrorPayload = Schema.Struct({
  message: TrimmedNonEmptyStringSchema,
  class: Schema.optional(RuntimeErrorClass),
  failureCategory: Schema.optional(ProviderFailureCategory),
  detail: Schema.optional(Schema.Unknown),
});
export type RuntimeErrorPayload = typeof RuntimeErrorPayload.Type;

const ProviderRuntimeSessionStartedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: SessionStartedType,
  payload: SessionStartedPayload,
});
export type ProviderRuntimeSessionStartedEvent = typeof ProviderRuntimeSessionStartedEvent.Type;

const ProviderRuntimeSessionConfiguredEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: SessionConfiguredType,
  payload: SessionConfiguredPayload,
});
export type ProviderRuntimeSessionConfiguredEvent =
  typeof ProviderRuntimeSessionConfiguredEvent.Type;

const ProviderRuntimeSessionStateChangedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: SessionStateChangedType,
  payload: SessionStateChangedPayload,
});
export type ProviderRuntimeSessionStateChangedEvent =
  typeof ProviderRuntimeSessionStateChangedEvent.Type;

const ProviderRuntimeSessionCwdChangedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: SessionCwdChangedType,
  payload: SessionCwdChangedPayload,
});
export type ProviderRuntimeSessionCwdChangedEvent =
  typeof ProviderRuntimeSessionCwdChangedEvent.Type;

const ProviderRuntimePagePublishedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: PagePublishedType,
  payload: PagePublishedPayload,
});
export type ProviderRuntimePagePublishedEvent = typeof ProviderRuntimePagePublishedEvent.Type;

const ProviderRuntimeSessionExitedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: SessionExitedType,
  payload: SessionExitedPayload,
});
export type ProviderRuntimeSessionExitedEvent = typeof ProviderRuntimeSessionExitedEvent.Type;

const ProviderRuntimeThreadStartedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadStartedType,
  payload: ThreadStartedPayload,
});
export type ProviderRuntimeThreadStartedEvent = typeof ProviderRuntimeThreadStartedEvent.Type;

const ProviderRuntimeThreadStateChangedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadStateChangedType,
  payload: ThreadStateChangedPayload,
});
export type ProviderRuntimeThreadStateChangedEvent =
  typeof ProviderRuntimeThreadStateChangedEvent.Type;

const ProviderRuntimeThreadMetadataUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadMetadataUpdatedType,
  payload: ThreadMetadataUpdatedPayload,
});
export type ProviderRuntimeThreadMetadataUpdatedEvent =
  typeof ProviderRuntimeThreadMetadataUpdatedEvent.Type;

const ProviderRuntimeSubagentMetadataUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: SubagentMetadataUpdatedType,
  payload: SubagentMetadataUpdatedPayload,
});
export type ProviderRuntimeSubagentMetadataUpdatedEvent =
  typeof ProviderRuntimeSubagentMetadataUpdatedEvent.Type;

const ProviderRuntimeThreadTokenUsageUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadTokenUsageUpdatedType,
  payload: ThreadTokenUsageUpdatedPayload,
});
export type ProviderRuntimeThreadTokenUsageUpdatedEvent =
  typeof ProviderRuntimeThreadTokenUsageUpdatedEvent.Type;

const ProviderRuntimeGoalUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: GoalUpdatedType,
  payload: GoalUpdatedPayload,
});
export type ProviderRuntimeGoalUpdatedEvent = typeof ProviderRuntimeGoalUpdatedEvent.Type;

const ProviderRuntimeSessionCheckBacksUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: SessionCheckBacksUpdatedType,
  payload: SessionCheckBacksUpdatedPayload,
});
export type ProviderRuntimeSessionCheckBacksUpdatedEvent =
  typeof ProviderRuntimeSessionCheckBacksUpdatedEvent.Type;

const ProviderRuntimeGoalClearedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: GoalClearedType,
  payload: GoalClearedPayload,
});
export type ProviderRuntimeGoalClearedEvent = typeof ProviderRuntimeGoalClearedEvent.Type;

const ProviderRuntimeThreadRealtimeStartedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadRealtimeStartedType,
  payload: ThreadRealtimeStartedPayload,
});
export type ProviderRuntimeThreadRealtimeStartedEvent =
  typeof ProviderRuntimeThreadRealtimeStartedEvent.Type;

const ProviderRuntimeThreadRealtimeItemAddedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadRealtimeItemAddedType,
  payload: ThreadRealtimeItemAddedPayload,
});
export type ProviderRuntimeThreadRealtimeItemAddedEvent =
  typeof ProviderRuntimeThreadRealtimeItemAddedEvent.Type;

const ProviderRuntimeThreadRealtimeAudioDeltaEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadRealtimeAudioDeltaType,
  payload: ThreadRealtimeAudioDeltaPayload,
});
export type ProviderRuntimeThreadRealtimeAudioDeltaEvent =
  typeof ProviderRuntimeThreadRealtimeAudioDeltaEvent.Type;

const ProviderRuntimeThreadRealtimeTranscriptDoneEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadRealtimeTranscriptDoneType,
  payload: ThreadRealtimeTranscriptDonePayload,
});
export type ProviderRuntimeThreadRealtimeTranscriptDoneEvent =
  typeof ProviderRuntimeThreadRealtimeTranscriptDoneEvent.Type;

const ProviderRuntimeThreadRealtimeSdpEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadRealtimeSdpType,
  payload: ThreadRealtimeSdpPayload,
});
export type ProviderRuntimeThreadRealtimeSdpEvent =
  typeof ProviderRuntimeThreadRealtimeSdpEvent.Type;

const ProviderRuntimeThreadRealtimeErrorEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadRealtimeErrorType,
  payload: ThreadRealtimeErrorPayload,
});
export type ProviderRuntimeThreadRealtimeErrorEvent =
  typeof ProviderRuntimeThreadRealtimeErrorEvent.Type;

const ProviderRuntimeThreadRealtimeClosedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ThreadRealtimeClosedType,
  payload: ThreadRealtimeClosedPayload,
});
export type ProviderRuntimeThreadRealtimeClosedEvent =
  typeof ProviderRuntimeThreadRealtimeClosedEvent.Type;

const ProviderRuntimeTurnStartedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnStartedType,
  payload: TurnStartedPayload,
});
export type ProviderRuntimeTurnStartedEvent = typeof ProviderRuntimeTurnStartedEvent.Type;

const ProviderRuntimeTurnCompletedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnCompletedType,
  payload: TurnCompletedPayload,
});
export type ProviderRuntimeTurnCompletedEvent = typeof ProviderRuntimeTurnCompletedEvent.Type;

const ProviderRuntimeTurnAbortedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnAbortedType,
  payload: TurnAbortedPayload,
});
export type ProviderRuntimeTurnAbortedEvent = typeof ProviderRuntimeTurnAbortedEvent.Type;

const ProviderRuntimeTurnStatusUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnStatusUpdatedType,
  payload: TurnStatusUpdatedPayload,
});
export type ProviderRuntimeTurnStatusUpdatedEvent =
  typeof ProviderRuntimeTurnStatusUpdatedEvent.Type;

const ProviderRuntimeTurnPlanUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnPlanUpdatedType,
  payload: TurnPlanUpdatedPayload,
});
export type ProviderRuntimeTurnPlanUpdatedEvent = typeof ProviderRuntimeTurnPlanUpdatedEvent.Type;

const ProviderRuntimeTurnProposedDeltaEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnProposedDeltaType,
  payload: TurnProposedDeltaPayload,
});
export type ProviderRuntimeTurnProposedDeltaEvent =
  typeof ProviderRuntimeTurnProposedDeltaEvent.Type;

const ProviderRuntimeTurnProposedCompletedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnProposedCompletedType,
  payload: TurnProposedCompletedPayload,
});
export type ProviderRuntimeTurnProposedCompletedEvent =
  typeof ProviderRuntimeTurnProposedCompletedEvent.Type;

const ProviderRuntimeTurnPromptSuggestionUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnPromptSuggestionUpdatedType,
  payload: TurnPromptSuggestionUpdatedPayload,
});
export type ProviderRuntimeTurnPromptSuggestionUpdatedEvent =
  typeof ProviderRuntimeTurnPromptSuggestionUpdatedEvent.Type;

const ProviderRuntimeTurnDiffUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TurnDiffUpdatedType,
  payload: TurnDiffUpdatedPayload,
});
export type ProviderRuntimeTurnDiffUpdatedEvent = typeof ProviderRuntimeTurnDiffUpdatedEvent.Type;

const ProviderRuntimeItemStartedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ItemStartedType,
  payload: ItemLifecyclePayload,
});
export type ProviderRuntimeItemStartedEvent = typeof ProviderRuntimeItemStartedEvent.Type;

const ProviderRuntimeItemUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ItemUpdatedType,
  payload: ItemLifecyclePayload,
});
export type ProviderRuntimeItemUpdatedEvent = typeof ProviderRuntimeItemUpdatedEvent.Type;

const ProviderRuntimeItemCompletedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ItemCompletedType,
  payload: ItemLifecyclePayload,
});
export type ProviderRuntimeItemCompletedEvent = typeof ProviderRuntimeItemCompletedEvent.Type;

const ProviderRuntimeContentDeltaEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ContentDeltaType,
  payload: ContentDeltaPayload,
});
export type ProviderRuntimeContentDeltaEvent = typeof ProviderRuntimeContentDeltaEvent.Type;

const ProviderRuntimeRequestOpenedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: RequestOpenedType,
  payload: RequestOpenedPayload,
});
export type ProviderRuntimeRequestOpenedEvent = typeof ProviderRuntimeRequestOpenedEvent.Type;

const ProviderRuntimeRequestResolvedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: RequestResolvedType,
  payload: RequestResolvedPayload,
});
export type ProviderRuntimeRequestResolvedEvent = typeof ProviderRuntimeRequestResolvedEvent.Type;

const ProviderRuntimeUserInputRequestedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: UserInputRequestedType,
  payload: UserInputRequestedPayload,
});
export type ProviderRuntimeUserInputRequestedEvent =
  typeof ProviderRuntimeUserInputRequestedEvent.Type;

const ProviderRuntimeUserInputResolvedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: UserInputResolvedType,
  payload: UserInputResolvedPayload,
});
export type ProviderRuntimeUserInputResolvedEvent =
  typeof ProviderRuntimeUserInputResolvedEvent.Type;

const ProviderRuntimeTaskStartedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TaskStartedType,
  payload: TaskStartedPayload,
});
export type ProviderRuntimeTaskStartedEvent = typeof ProviderRuntimeTaskStartedEvent.Type;

const ProviderRuntimeTaskSnapshotUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TaskSnapshotUpdatedType,
  payload: TaskSnapshotUpdatedPayload,
});
export type ProviderRuntimeTaskSnapshotUpdatedEvent =
  typeof ProviderRuntimeTaskSnapshotUpdatedEvent.Type;

const ProviderRuntimeTaskProgressEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TaskProgressType,
  payload: TaskProgressPayload,
});
export type ProviderRuntimeTaskProgressEvent = typeof ProviderRuntimeTaskProgressEvent.Type;

const ProviderRuntimeTaskCompletedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TaskCompletedType,
  payload: TaskCompletedPayload,
});
export type ProviderRuntimeTaskCompletedEvent = typeof ProviderRuntimeTaskCompletedEvent.Type;

const ProviderRuntimeTaskWorkflowUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: TaskWorkflowUpdatedType,
  payload: TaskWorkflowUpdatedPayload,
});
export type ProviderRuntimeTaskWorkflowUpdatedEvent =
  typeof ProviderRuntimeTaskWorkflowUpdatedEvent.Type;

const ProviderRuntimeHookStartedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: HookStartedType,
  payload: HookStartedPayload,
});
export type ProviderRuntimeHookStartedEvent = typeof ProviderRuntimeHookStartedEvent.Type;

const ProviderRuntimeHookProgressEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: HookProgressType,
  payload: HookProgressPayload,
});
export type ProviderRuntimeHookProgressEvent = typeof ProviderRuntimeHookProgressEvent.Type;

const ProviderRuntimeHookCompletedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: HookCompletedType,
  payload: HookCompletedPayload,
});
export type ProviderRuntimeHookCompletedEvent = typeof ProviderRuntimeHookCompletedEvent.Type;

const ProviderRuntimeToolProgressEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ToolProgressType,
  payload: ToolProgressPayload,
});
export type ProviderRuntimeToolProgressEvent = typeof ProviderRuntimeToolProgressEvent.Type;

const ProviderRuntimeToolSummaryEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ToolSummaryType,
  payload: ToolSummaryPayload,
});
export type ProviderRuntimeToolSummaryEvent = typeof ProviderRuntimeToolSummaryEvent.Type;

const ProviderRuntimeAuthStatusEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: AuthStatusType,
  payload: AuthStatusPayload,
});
export type ProviderRuntimeAuthStatusEvent = typeof ProviderRuntimeAuthStatusEvent.Type;

const ProviderRuntimeAccountUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: AccountUpdatedType,
  payload: AccountUpdatedPayload,
});
export type ProviderRuntimeAccountUpdatedEvent = typeof ProviderRuntimeAccountUpdatedEvent.Type;

const ProviderRuntimeAccountRateLimitsUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: AccountRateLimitsUpdatedType,
  payload: AccountRateLimitsUpdatedPayload,
});
export type ProviderRuntimeAccountRateLimitsUpdatedEvent =
  typeof ProviderRuntimeAccountRateLimitsUpdatedEvent.Type;

const ProviderRuntimeMcpStatusUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: McpStatusUpdatedType,
  payload: McpStatusUpdatedPayload,
});
export type ProviderRuntimeMcpStatusUpdatedEvent = typeof ProviderRuntimeMcpStatusUpdatedEvent.Type;

const ProviderRuntimeMcpOauthCompletedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: McpOauthCompletedType,
  payload: McpOauthCompletedPayload,
});
export type ProviderRuntimeMcpOauthCompletedEvent =
  typeof ProviderRuntimeMcpOauthCompletedEvent.Type;

const ProviderRuntimeModelReroutedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ModelReroutedType,
  payload: ModelReroutedPayload,
});
export type ProviderRuntimeModelReroutedEvent = typeof ProviderRuntimeModelReroutedEvent.Type;

const ProviderRuntimeModelSafetyBufferingUpdatedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ModelSafetyBufferingUpdatedType,
  turnId: TurnId,
  payload: ModelSafetyBufferingUpdatedPayload,
});
export type ProviderRuntimeModelSafetyBufferingUpdatedEvent =
  typeof ProviderRuntimeModelSafetyBufferingUpdatedEvent.Type;

const ProviderRuntimeConfigWarningEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: ConfigWarningType,
  payload: ConfigWarningPayload,
});
export type ProviderRuntimeConfigWarningEvent = typeof ProviderRuntimeConfigWarningEvent.Type;

const ProviderRuntimeDeprecationNoticeEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: DeprecationNoticeType,
  payload: DeprecationNoticePayload,
});
export type ProviderRuntimeDeprecationNoticeEvent =
  typeof ProviderRuntimeDeprecationNoticeEvent.Type;

const ProviderRuntimeFilesPersistedEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: FilesPersistedType,
  payload: FilesPersistedPayload,
});
export type ProviderRuntimeFilesPersistedEvent = typeof ProviderRuntimeFilesPersistedEvent.Type;

const ProviderRuntimeWarningEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: RuntimeWarningType,
  payload: RuntimeWarningPayload,
});
export type ProviderRuntimeWarningEvent = typeof ProviderRuntimeWarningEvent.Type;

const ProviderRuntimeErrorEvent = Schema.Struct({
  ...ProviderRuntimeEventBase.fields,
  type: RuntimeErrorType,
  payload: RuntimeErrorPayload,
});
export type ProviderRuntimeErrorEvent = typeof ProviderRuntimeErrorEvent.Type;

export const ProviderRuntimeEventV2 = Schema.Union([
  ProviderRuntimeSessionStartedEvent,
  ProviderRuntimeSessionConfiguredEvent,
  ProviderRuntimeSessionStateChangedEvent,
  ProviderRuntimeSessionCwdChangedEvent,
  ProviderRuntimePagePublishedEvent,
  ProviderRuntimeSessionExitedEvent,
  ProviderRuntimeThreadStartedEvent,
  ProviderRuntimeThreadStateChangedEvent,
  ProviderRuntimeThreadMetadataUpdatedEvent,
  ProviderRuntimeSubagentMetadataUpdatedEvent,
  ProviderRuntimeThreadTokenUsageUpdatedEvent,
  ProviderRuntimeGoalUpdatedEvent,
  ProviderRuntimeGoalClearedEvent,
  ProviderRuntimeSessionCheckBacksUpdatedEvent,
  ProviderRuntimeThreadRealtimeStartedEvent,
  ProviderRuntimeThreadRealtimeItemAddedEvent,
  ProviderRuntimeThreadRealtimeAudioDeltaEvent,
  ProviderRuntimeThreadRealtimeTranscriptDoneEvent,
  ProviderRuntimeThreadRealtimeSdpEvent,
  ProviderRuntimeThreadRealtimeErrorEvent,
  ProviderRuntimeThreadRealtimeClosedEvent,
  ProviderRuntimeTurnStartedEvent,
  ProviderRuntimeTurnCompletedEvent,
  ProviderRuntimeTurnAbortedEvent,
  ProviderRuntimeTurnStatusUpdatedEvent,
  ProviderRuntimeTurnPlanUpdatedEvent,
  ProviderRuntimeTurnProposedDeltaEvent,
  ProviderRuntimeTurnProposedCompletedEvent,
  ProviderRuntimeTurnPromptSuggestionUpdatedEvent,
  ProviderRuntimeTurnDiffUpdatedEvent,
  ProviderRuntimeItemStartedEvent,
  ProviderRuntimeItemUpdatedEvent,
  ProviderRuntimeItemCompletedEvent,
  ProviderRuntimeContentDeltaEvent,
  ProviderRuntimeRequestOpenedEvent,
  ProviderRuntimeRequestResolvedEvent,
  ProviderRuntimeUserInputRequestedEvent,
  ProviderRuntimeUserInputResolvedEvent,
  ProviderRuntimeTaskStartedEvent,
  ProviderRuntimeTaskSnapshotUpdatedEvent,
  ProviderRuntimeTaskProgressEvent,
  ProviderRuntimeTaskCompletedEvent,
  ProviderRuntimeTaskWorkflowUpdatedEvent,
  ProviderRuntimeHookStartedEvent,
  ProviderRuntimeHookProgressEvent,
  ProviderRuntimeHookCompletedEvent,
  ProviderRuntimeToolProgressEvent,
  ProviderRuntimeToolSummaryEvent,
  ProviderRuntimeAuthStatusEvent,
  ProviderRuntimeAccountUpdatedEvent,
  ProviderRuntimeAccountRateLimitsUpdatedEvent,
  ProviderRuntimeMcpStatusUpdatedEvent,
  ProviderRuntimeMcpOauthCompletedEvent,
  ProviderRuntimeModelReroutedEvent,
  ProviderRuntimeModelSafetyBufferingUpdatedEvent,
  ProviderRuntimeConfigWarningEvent,
  ProviderRuntimeDeprecationNoticeEvent,
  ProviderRuntimeFilesPersistedEvent,
  ProviderRuntimeWarningEvent,
  ProviderRuntimeErrorEvent,
]);
export type ProviderRuntimeEventV2 = typeof ProviderRuntimeEventV2.Type;

export const ProviderRuntimeEvent = ProviderRuntimeEventV2;
export type ProviderRuntimeEvent = ProviderRuntimeEventV2;

// Compatibility aliases for call sites still importing legacy names.
const ProviderRuntimeMessageDeltaEvent = ProviderRuntimeContentDeltaEvent;
export type ProviderRuntimeMessageDeltaEvent = ProviderRuntimeContentDeltaEvent;
const ProviderRuntimeMessageCompletedEvent = ProviderRuntimeItemCompletedEvent;
export type ProviderRuntimeMessageCompletedEvent = ProviderRuntimeItemCompletedEvent;
const ProviderRuntimeToolStartedEvent = ProviderRuntimeItemStartedEvent;
export type ProviderRuntimeToolStartedEvent = ProviderRuntimeItemStartedEvent;
const ProviderRuntimeToolCompletedEvent = ProviderRuntimeItemCompletedEvent;
export type ProviderRuntimeToolCompletedEvent = ProviderRuntimeItemCompletedEvent;
const ProviderRuntimeApprovalRequestedEvent = ProviderRuntimeRequestOpenedEvent;
export type ProviderRuntimeApprovalRequestedEvent = ProviderRuntimeRequestOpenedEvent;
const ProviderRuntimeApprovalResolvedEvent = ProviderRuntimeRequestResolvedEvent;
export type ProviderRuntimeApprovalResolvedEvent = ProviderRuntimeRequestResolvedEvent;

// Legacy helper aliases retained for adapters/tests.
const ProviderRuntimeToolKind = Schema.Literals(["command", "file-read", "file-change", "other"]);
export type ProviderRuntimeToolKind = typeof ProviderRuntimeToolKind.Type;

export const ProviderRuntimeTurnStatus = RuntimeTurnState;
export type ProviderRuntimeTurnStatus = RuntimeTurnState;
