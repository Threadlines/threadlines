/**
 * ClaudeAdapterLive - Scoped live implementation for the Claude Agent provider adapter.
 *
 * Wraps `@anthropic-ai/claude-agent-sdk` query sessions behind the generic
 * provider adapter contract and emits canonical runtime events.
 *
 * @module ClaudeAdapterLive
 */
import {
  type CanUseTool,
  type HookCallback,
  type McpHttpServerConfig,
  prewarm,
  type ClaimOptions,
  type Query,
  query,
  type Options as ClaudeQueryOptions,
  type PermissionMode,
  type PermissionDecisionClassification,
  type PermissionResult,
  type PermissionUpdate,
  type SDKAPIRetryMessage,
  type SDKAssistantMessageError,
  type SDKControlGetContextUsageResponse,
  type SDKMessage,
  type SDKRateLimitInfo,
  type RewindFilesResult,
  type SDKPermissionDenial,
  type SDKResultMessage,
  type SDKTaskNotificationMessage,
  type SettingSource,
  type ElicitationRequest,
  type ElicitationResult,
  type SDKUserMessage,
  type ModelUsage,
  USAGE_LIMIT_ERROR_PREFIXES,
} from "@anthropic-ai/claude-agent-sdk";
import { CLAUDE_SYNTHETIC_MODEL } from "@threadlines/shared/claudeSubagentActivity";
import { parseCliArgs } from "@threadlines/shared/cliArgs";
import { parseBooleanEnvFlag } from "@threadlines/shared/envFlag";
import { effectiveRuntimeMode } from "@threadlines/shared/runtimeMode";
import { usageResetTimeMs } from "@threadlines/shared/usageLimits";
import { compareSemverVersions, parseSemver } from "@threadlines/shared/semver";
import { humanizeWorkflowName, parseWorkflowScriptMeta } from "@threadlines/shared/workflowScript";
import {
  type AgentText,
  ApprovalRequestId,
  type ChatAttachment,
  type CanonicalItemType,
  type CanonicalRequestType,
  type ClaudeSettings,
  type ClaudeWorkflowSize,
  MessageId,
  type ModelCapabilities,
  type ModelSelection,
  type OrchestrationBackgroundTaskKind,
  type ProviderApprovalDecision,
  ProviderDriverKind,
  type ProviderFailureCategory,
  type RuntimeUsageLimit,
  ProviderInstanceId,
  type ProviderInteractionMode,
  ProviderItemId,
  LEGACY_RUNTIME_MODES,
  RUNTIME_MODES,
  type ProviderRuntimeEvent,
  type WorkflowRunUpdate,
  type ProviderRuntimeTurnStatus,
  type ProviderSendTurnInput,
  type ProviderSession,
  type ProviderSteerTurnInput,
  type ProviderSubagentTranscriptEntry,
  type ProviderSubagentTranscriptResult,
  type ThreadTokenUsageSnapshot,
  type McpElicitation,
  type ProviderUserInputAnswers,
  type UserInputRequestedPayload,
  type RuntimeSessionExitKind,
  type ServerProviderModel,
  type SubagentMetadataUpdatedPayload,
  type RuntimeCheckBack,
  type RuntimeContentStreamKind,
  type TurnTrigger,
  type RuntimeMcpAppCall,
  type McpAppToolResult,
  RuntimeItemId,
  type RuntimeMode,
  RuntimeRequestId,
  RuntimeTaskId,
  ThreadId,
  TurnId,
  type UserInputQuestion,
  type UserInputUnanswered,
  type UserInputUnansweredReason,
  type UsageTokenTotals,
} from "@threadlines/contracts";
import {
  getProviderOptionCurrentValue,
  getProviderOptionDescriptors,
} from "@threadlines/shared/model";
import {
  TokenUsageTelemetry,
  type TokenUsageTelemetryShape,
  tokenTotalsFromDisjointInput,
} from "../../telemetry/TokenUsageTelemetry.ts";
import { findAgentTexts } from "@threadlines/shared/agentTexts";
import {
  MANAGED_WORKTREE_INSTRUCTION,
  renderThreadContextSeed,
  seedAgentTexts,
  withContextSeedPreamble,
} from "@threadlines/shared/contextSeed";
import {
  classifySpawnFailure,
  isLinkedWorktreeCheckout,
  missingWorkingDirectoryDetail,
  resolveEditedCheckout,
  resolveFollowedSessionCwd,
} from "../../vcs/CheckoutPresence.ts";
import {
  isClaudeCommandTaskType,
  makeThreadlinesClaudeMcpServer,
  MARK_LONG_RUNNING_TOOL_ID,
  type MarkLongRunningOutcome,
  THREADLINES_CLAUDE_MCP_SERVER_NAME,
} from "../claudeLongRunningTool.ts";
import { CLAUDE_PREVIEW_PANEL_INSTRUCTIONS } from "../previewPanelInstructions.ts";
import { nextEventId } from "../../eventIds.ts";
import { nonEmptyTrimmed } from "../providerSnapshot.ts";
import { makeAgentProcessLedger, realProcessProbe } from "../agentProcessLedger.ts";
import { httpStatusFailureCategory, withFailureCategory } from "../providerFailureCategory.ts";
import {
  buildAgentPageInstructions,
  CLAUDE_ARTIFACT_ENVIRONMENT,
  CLAUDE_ARTIFACT_INSTRUCTIONS,
  CLAUDE_ARTIFACT_OFF_ENVIRONMENT,
  CLAUDE_ARTIFACT_TOOL_NAME,
  CLAUDE_ARTIFACT_TOOL_NAMES,
  CLAUDE_ARTIFACTS_OFF_REASON,
  CLAUDE_PAGE_TOOL_IDS,
  PAGES_MCP_SERVER_NAME,
} from "../../mcp/pageTools.ts";
import { PAGE_ASSETS_DIR_NAME, ensurePageAssetsDir } from "../../pages/PageStore.ts";
import { FILE_LINK_INSTRUCTIONS } from "../fileLinkInstructions.ts";
import { type CommandRelease, releasesCommand } from "../leftRunningCommands.ts";
import { PROGRESS_NOTE_INSTRUCTIONS } from "../progressNoteInstructions.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import { areFilesystemPathsEqual, isFilesystemPathWithin } from "@threadlines/shared/path";
import { randomUUIDv4 } from "@threadlines/shared/uuid";
import { findPastedRanges, withoutPastedRanges } from "@threadlines/shared/pastedText";
import { containsWorkflowKeyword } from "@threadlines/shared/workflowRuns";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { makeStandbyRegistry } from "../standbyWarmUp.ts";
import * as Stream from "effect/Stream";

import { countStructuredPatchStats, type FileChangeStat } from "@threadlines/shared/diffStats";

import { parseSessionKey } from "@threadlines/shared/threadParticipants";
import { withUsualCommandLookup } from "@threadlines/shared/windowsCommandLookup";
import {
  isPlainFile,
  resolveAttachmentPath,
  stagedAttachmentPathKey,
} from "../../attachmentStore.ts";
import { buildFileAttachmentNote, isLargeTextAttachment } from "../fileAttachmentPrompt.ts";
import { ServerConfig } from "../../config.ts";
import {
  BROWSER_MCP_SERVER_NAME,
  mcpCommandsEndpointUrl,
  mcpComputerEndpointUrl,
  mcpDeviceEndpointUrl,
  mcpEndpointUrl,
  mcpPagesEndpointUrl,
  mcpRoomEndpointUrl,
} from "../../mcp/McpHttpServer.ts";
import {
  buildCommandRequestInstructions,
  CLAUDE_COMMAND_TOOL_IDS,
  COMMANDS_MCP_SERVER_NAME,
} from "../../mcp/commandTools.ts";
import { CLAUDE_DEVICE_TOOL_IDS, DEVICE_MCP_SERVER_NAME } from "../../mcp/deviceTools.ts";
import { claudeComputerToolIds, COMPUTER_MCP_SERVER_NAME } from "../../mcp/computerTools.ts";
import {
  computerStandbyKey,
  providerUnixComputerTools,
  providerWindowsTools,
} from "../../computerUse/platform.ts";
import { buildComputerInstructions } from "../computerInstructions.ts";
import { buildDeviceInstructions } from "../deviceInstructions.ts";
import { mcpSessionRegistry, type McpCredential } from "../../mcp/McpSessionRegistry.ts";
import { outsideWorkLookup } from "../outsideWorkLookup.ts";
import { agentDeviceGuardLookup } from "../agentDeviceGuardLookup.ts";
import { agentGitGuardLookup } from "../agentGitGuardLookup.ts";
import { ROOM_TOOL_CALL_TIMEOUT } from "../../mcp/roomToolTimeouts.ts";
import { buildGuideInstructions } from "../../mcp/guideTools.ts";
import {
  claudeRoomToolId,
  ROOM_MCP_SERVER_NAME,
  roomEndpointGrant,
  roomSideKindOf,
  type RoomToolName,
  roomToolsFor,
} from "../../mcp/roomToolAccess.ts";
import { buildScheduleInstructions } from "../../mcp/scheduleTools.ts";
import { THEME_FIND_VSCODE_TOOL_NAME } from "../../mcp/themeTools.ts";
import { buildOnDemandToolInstructions } from "../../mcp/toolLoading.ts";
import {
  applyClaudeGoalRecord,
  CLAUDE_GOAL_CLEAR_ARGS,
  CLAUDE_GOALS_UPDATE_DETAIL,
  type ClaudeGoalRecord,
  type ClaudeGoalState,
  claudeGoalCommandReply,
  claudeGoalCommandText,
  claudeGoalMaxConditionChars,
  claudeGoalSetReplyText,
  claudeGoalSnapshot,
  isClaudeGoalClearReply,
  isClaudeGoalClearWord,
  isClaudeGoalCommandResult,
  sameClaudeGoalState,
  supportsClaudeGoals,
} from "../Drivers/ClaudeGoals.ts";
import {
  claudeCheckBackTrigger,
  claudeCheckBacksAfterScheduleTool,
  claudeCheckBacksFromSessionCrons,
  isClaudeCheckBackTool,
  makeClaudeCheckBackState,
  recordClaudeScheduleTool,
  type ClaudeCheckBackState,
  type ClaudeSessionCron,
} from "../Drivers/ClaudeCheckBacks.ts";
import { sameCheckBacks } from "@threadlines/shared/checkBacks";
import {
  CLAUDE_MCP_TOOLS_STALE_MS,
  claudeMcpCallResult,
  claudeMcpToolApps,
  claudeMcpToolName,
  claudeMcpToolResult,
  makeClaudeMcpAppState,
  type ClaudeMcpAppState,
} from "../Drivers/ClaudeMcpApps.ts";
import {
  CLAUDE_MOVED_BASH_MAX_RUNTIME_MS,
  claudeSdkExecutable,
  makeClaudeEnvironment,
  resolveClaudeForegroundBashMaxTimeoutMs,
} from "../Drivers/ClaudeHome.ts";
import { mcpElicitationPrompt, mcpElicitationResponse } from "../mcpElicitation.ts";
import {
  ensureClaudeSessionTranscript,
  locateClaudeSessionTranscript,
  readClaudeTranscriptGoalRecords,
  readClaudeTranscriptResumeFacts,
  resolveClaudeConfigDir,
} from "../Drivers/ClaudeSessionTranscripts.ts";
import {
  exportClaudeNativeSession,
  importClaudeNativeSession,
} from "../Drivers/ClaudeNativeSession.ts";
import {
  ClaudeWorkflowFileError,
  claudeWorkflowAgentTranscriptPath,
  readClaudeWorkflowRunFile,
  resolveClaudeWorkflowApprovalScript,
  saveClaudeWorkflowCommand,
} from "../Drivers/ClaudeWorkflowFiles.ts";
import {
  locateClaudeSubagentTranscript,
  readClaudeSubagentTranscriptEntries,
} from "../Drivers/ClaudeSubagentTranscripts.ts";
import {
  codexExecAgentId,
  codexExecSessionsRoot,
  findCodexExecRollout,
  locateCodexExecRolloutBySessionId,
  mapCodexExecRolloutTranscript,
  matchCodexExecCommand,
  parseCodexExecAgentId,
  readCodexExecFinalMessage,
  readCodexExecPrompt,
  readCodexExecRolloutLines,
  readCodexExecTurnContext,
  type CodexExecInvocation,
} from "../Drivers/CodexExecRollouts.ts";
import {
  ClaudeWorkflowRunTracker,
  claudeWorkflowFinalOutput,
  claudeWorkflowLaunch,
  claudeWorkflowSnapshot,
} from "../Drivers/ClaudeWorkflowRuns.ts";
import { noConnectionRetryMessage } from "../modelConnection.ts";
import { addProviderAuthHint, isProviderAuthErrorMessage } from "../providerAuthHints.ts";
import { readEnvVar } from "../ProviderInstanceEnvironment.ts";
import {
  type ClaudeLaunchTarget,
  claudeModelSupportsAutoRuntimeMode,
  getClaudeModelCapabilities,
  isClaudeUltracodeEffort,
  normalizeClaudeCliEffort,
  resolveClaudeApiModelId,
} from "./ClaudeProvider.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
  type ProviderAdapterError,
  steerRejectedError,
} from "../Errors.ts";
import { type ClaudeAdapterShape } from "../Services/ClaudeAdapter.ts";
import {
  estimateFileChangeStatFromInput,
  estimatePartialFileChangeStat,
  supportsPartialFileChangeStat,
} from "./claudePartialToolInput.ts";
import { isClaudeOverageCovering } from "./ClaudeUsage.ts";
import { type EventNdjsonLogger, makeEventNdjsonLogger } from "./EventNdjsonLogger.ts";
const encodeUnknownJsonStringExit = Schema.encodeUnknownExit(Schema.fromJsonString(Schema.Unknown));

const PROVIDER = ProviderDriverKind.make("claudeAgent");
const COMPACT_CONTEXT_COMMAND = "/compact";
const MAX_CLAUDE_FALLBACK_MODELS = 3;
const CLAUDE_SKIP_PROMPT_HISTORY_ENV = "CLAUDE_CODE_SKIP_PROMPT_HISTORY";
const CLAUDE_FORCE_SESSION_PERSISTENCE_ENV = "CLAUDE_CODE_FORCE_SESSION_PERSISTENCE";
const CLAUDE_SESSION_PERSISTENCE_WARNING_KIND = "session-persistence";
const CLAUDE_CODE_MODE_REFUSED_WARNING_KIND = "code-mode-refused";
type ClaudeToolResultStreamKind = Extract<
  RuntimeContentStreamKind,
  "command_output" | "file_change_output"
>;
type ClaudeSdkEffort = NonNullable<ClaudeQueryOptions["effort"]>;

function isEnabledEnvironmentFlag(value: string | undefined): boolean {
  switch (value?.trim().toLowerCase()) {
    case "1":
    case "true":
    case "yes":
    case "on":
      return true;
    default:
      return false;
  }
}

function claudeSessionPersistenceEnvironmentWarning(
  environment: NodeJS.ProcessEnv,
): string | undefined {
  if (
    !isEnabledEnvironmentFlag(environment[CLAUDE_SKIP_PROMPT_HISTORY_ENV]) ||
    isEnabledEnvironmentFlag(environment[CLAUDE_FORCE_SESSION_PERSISTENCE_ENV])
  ) {
    return undefined;
  }
  return (
    `Claude session persistence is disabled by ${CLAUDE_SKIP_PROMPT_HISTORY_ENV}. ` +
    "Threadlines will retain its activity history, but Claude cannot resume the saved model context. " +
    `Unset ${CLAUDE_SKIP_PROMPT_HISTORY_ENV} or set ${CLAUDE_FORCE_SESSION_PERSISTENCE_ENV}=1, then restart Threadlines.`
  );
}

function isClaudeSessionPersistenceWarning(message: string): boolean {
  return /transcript|session persistence|saved for resume|--resume will not find/i.test(message);
}

function isClaudeDisabledSessionPersistenceWarning(message: string): boolean {
  return /session persistence.*(?:disabled|off)|--resume will not find|keep future transcripts/i.test(
    message,
  );
}

function encodeJsonStringForDiagnostics(input: unknown): string | undefined {
  const result = encodeUnknownJsonStringExit(input);
  return Exit.isSuccess(result) ? result.value : undefined;
}

// Every mode names its permission mode. Since SDK 0.3.286 an omitted one is
// left to the CLI, which applies the user's or project's `defaultMode` (or auto
// mode on third-party providers), so "ask before changes" would stop asking.
const CLAUDE_PERMISSION_MODES: Record<RuntimeMode, PermissionMode> = {
  "approval-required": "default",
  "auto-accept-edits": "acceptEdits",
  auto: "auto",
  "full-access": "bypassPermissions",
};

/**
 * Claude's permission mode for a thread's access level on a model. Auto needs a
 * classifier-capable model (Opus 4.6+/Sonnet 4.6+); on others it runs at the
 * next safer level (`effectiveRuntimeMode`, what the composer shows), so edits
 * keep flowing and everything else falls back to in-app approval prompts.
 */
export function claudePermissionModeFor(
  runtimeMode: RuntimeMode,
  modelMetadata: Pick<ServerProviderModel, "supportedRuntimeModes"> | undefined,
  model: string | undefined,
): PermissionMode {
  const supported = modelMetadata
    ? (modelMetadata.supportedRuntimeModes ?? RUNTIME_MODES)
    : claudeModelSupportsAutoRuntimeMode(model)
      ? RUNTIME_MODES
      : LEGACY_RUNTIME_MODES;
  return CLAUDE_PERMISSION_MODES[effectiveRuntimeMode(runtimeMode, supported)];
}

function resolveClaudeFallbackModelOption(
  fallbackModel: ReadonlyArray<string>,
  primaryModels: ReadonlyArray<string | undefined>,
): string | undefined {
  const skippedPrimaryModels = new Set(
    primaryModels
      .map((model) => model?.trim())
      .filter((model): model is string => model !== undefined && model.length > 0),
  );
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const candidate of fallbackModel) {
    const trimmed = candidate.trim();
    if (trimmed.length === 0 || seen.has(trimmed) || skippedPrimaryModels.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    normalized.push(trimmed);
    if (normalized.length >= MAX_CLAUDE_FALLBACK_MODELS) {
      break;
    }
  }
  return normalized.length > 0 ? normalized.join(",") : undefined;
}

function splitClaudeFallbackModelOption(value: string | undefined): ReadonlyArray<string> {
  if (!value) {
    return [];
  }
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

type PromptQueueItem =
  | {
      readonly type: "message";
      readonly message: SDKUserMessage;
      /** Completed when the SDK takes the message off the queue. */
      readonly taken?: Deferred.Deferred<void>;
    }
  | {
      readonly type: "terminate";
    };

interface ClaudeResumeState {
  readonly threadId?: ThreadId;
  readonly resume?: string;
  readonly resumeSessionAt?: string;
  readonly turnCount?: number;
  /** The conversation started in Code Mode, so it must resume in it. */
  readonly codeMode?: boolean;
}

interface ClaudeTurnState {
  readonly turnId: TurnId;
  readonly startedAt: string;
  readonly items: Array<unknown>;
  readonly assistantTextBlocks: Map<number, AssistantTextBlockState>;
  readonly assistantTextBlockOrder: Array<AssistantTextBlockState>;
  /** Thinking blocks still streaming, by content block index. */
  readonly thinkingBlocks: Map<number, ThinkingBlockState>;
  /** Index of the reply's newest content block, while that is a readable thinking block. */
  newestThinkingBlockIndex?: number | undefined;
  /** A finished block that is a progress note if a tool call comes next (see `isPossibleNote`). */
  heldNote?: { readonly itemId: string; readonly blockIndex: number; readonly text: string };
  readonly capturedProposedPlanKeys: Set<string>;
  nextSyntheticAssistantBlockIndex: number;
  thinkingTokensEstimate?: number;
  /** Last time an inline mid-turn assistant message read `getContextUsage`. */
  lastAssistantContextUsageReadAtMs?: number | undefined;
  /** The service's error text, while the turn's newest message is the note
   *  the CLI writes in place of a reply when an API request fails. */
  apiErrorText?: string | undefined;
  /** What kind of API error that note reports, alongside `apiErrorText`. */
  apiErrorKind?: SDKAssistantMessageError | undefined;
  /** The plan usage limit Claude refused this turn on, from its rate-limit report. */
  usageLimitRejection?: SDKRateLimitInfo | undefined;
  /** Shared team spend-pool rejection (`limitScope: "group_pool"`), kept separate from resetting plan windows. */
  groupPoolRejection?: SDKRateLimitInfo | undefined;
  /** True when a rate-limit report confirmed extra usage (overage) covers this turn, suppressing personal plan-window text fallbacks. */
  overageCovered?: boolean | undefined;
}

/** A thinking block as a reasoning item. With summaries on, Claude streams a
 *  readable summary of its thinking; a block can still arrive empty, and then
 *  its start and stop alone say Claude is thinking. */
interface ThinkingBlockState {
  readonly itemId: string;
  /** Maybe a note to the user, not reasoning (see `isPossibleNote`). */
  readonly possibleNote: boolean;
  summary: string;
}

/** What the API writes in a progress note's place when the reply was cut short. */
const INTERRUPTED_PROGRESS_NOTE = "This part of the response was interrupted before it finished.";

interface AssistantTextBlockState {
  readonly itemId: string;
  readonly blockIndex: number;
  emittedTextDelta: boolean;
  fallbackText: string;
  streamClosed: boolean;
  completionEmitted: boolean;
}

interface PendingApproval {
  readonly requestType: CanonicalRequestType;
  readonly detail?: string;
  readonly suggestions?: ReadonlyArray<PermissionUpdate>;
  readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
}

/** The user's response to a question: answers, and which went unanswered and how. */
interface ClaudeUserInputResponse {
  readonly answers: ProviderUserInputAnswers;
  readonly unanswered?: UserInputUnanswered | undefined;
  /** See ProviderRespondToUserInputInput.pastes. */
  readonly pastes?: ReadonlyArray<string> | undefined;
  /** See ProviderRespondToUserInputInput.answeredBy. */
  readonly answeredBy?: string | undefined;
}

interface PendingUserInput {
  readonly questions: ReadonlyArray<UserInputQuestion>;
  readonly answers: Deferred.Deferred<ClaudeUserInputResponse>;
  /** Set when a tool server asked: its answer is checked before it is taken. */
  readonly elicitation?: McpElicitation;
}

interface PartialJsonScanState {
  readonly startedObject: boolean;
  readonly braceDepth: number;
  readonly inString: boolean;
  readonly escaped: boolean;
  readonly complete: boolean;
  readonly invalid: boolean;
}

const INITIAL_PARTIAL_JSON_SCAN: PartialJsonScanState = {
  startedObject: false,
  braceDepth: 0,
  inString: false,
  escaped: false,
  complete: false,
  invalid: false,
};

function advancePartialJsonScan(
  previous: PartialJsonScanState | undefined,
  chunk: string,
): PartialJsonScanState {
  const base = previous ?? INITIAL_PARTIAL_JSON_SCAN;
  if (base.invalid || chunk.length === 0) return base;
  let { startedObject, braceDepth, inString, escaped, complete } = base;
  let invalid: boolean = base.invalid;
  for (let index = 0; index < chunk.length; index += 1) {
    const code = chunk.charCodeAt(index);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (code === 92) {
        escaped = true;
      } else if (code === 34) {
        inString = false;
      }
      continue;
    }
    if (!startedObject) {
      if (code === 32 || code === 9 || code === 10 || code === 13) continue;
      if (code === 123) {
        startedObject = true;
        braceDepth = 1;
        complete = false;
      } else {
        invalid = true;
        break;
      }
      continue;
    }
    if (complete) {
      if (code === 32 || code === 9 || code === 10 || code === 13) continue;
      complete = false;
      invalid = true;
      break;
    }
    if (code === 34) {
      inString = true;
    } else if (code === 123) {
      braceDepth += 1;
    } else if (code === 125) {
      braceDepth -= 1;
      if (braceDepth === 0) {
        complete = true;
      } else if (braceDepth < 0) {
        invalid = true;
        break;
      }
    }
  }
  return { startedObject, braceDepth, inString, escaped, complete, invalid };
}

interface ToolInFlight {
  readonly itemId: string;
  readonly itemType: CanonicalItemType;
  readonly toolName: string;
  readonly title: string;
  readonly detail?: string;
  readonly input: Record<string, unknown>;
  readonly partialInputJson: string;
  readonly partialInputScan?: PartialJsonScanState;
  readonly lastEmittedInputFingerprint?: string;
  /** Throttle marker for streamed file-change estimates: when the partial
   *  buffer was last checked (monotonic ns) and the last emitted +/- counts, so
   *  unchanged counts, sub-interval deltas, and large pre-path buffers are all
   *  throttled even across wall-clock adjustments. */
  readonly partialStatsEmit?: {
    readonly checkedAtNs: bigint;
    readonly additions?: number;
    readonly deletions?: number;
  };
}

/** A background `codex exec` run promoted to a subagent row, from the moment
 *  its task starts until its rollout is found and its task settles. */
interface CodexExecRun {
  readonly taskId: string;
  readonly toolUseId: string;
  readonly startedAtMs: number;
  readonly cwd: string;
  rolloutPath: string | null;
  /** Whether its row says what the run was asked to do. A run launched with
   *  no description learns it from the rollout. */
  hasObjective: boolean;
  settled: boolean;
}

type ClaudeTaskStatus = "pending" | "running" | "completed" | "failed" | "killed" | "paused";

interface ClaudeTaskSnapshot {
  readonly description?: string;
  readonly status?: ClaudeTaskStatus;
  /** tool_use_id of the call that started the task (from task_started), so
   *  every task.completed emitter can link back to the originating tool. First
   *  writer wins: a resumed background agent reports its later runs under the
   *  call that revived it, and the spawn is what owns the agent's row. */
  readonly toolUseId?: string;
  /** Subagent type of agent tasks (from task_started), replayed on progress
   *  events that omit it so consumers can keep classifying the task. */
  readonly subagentType?: string;
  /** SDK task type (e.g. "local_agent", "local_bash"), so notification
   *  handling can tell agent tasks from background commands. */
  readonly taskType?: string;
  /** Spawn tool call of the subagent this task ran inside, when it was
   *  started by a tool_use issued in an agent's own conversation rather than
   *  by the main model. Learned at task_started and replayed on later task
   *  events, which do not restate the originating tool. */
  readonly ownerAgentToolUseId?: string;
  /** Housekeeping the SDK does not count as user work (task_started.ambient).
   *  Remembered so the completion edge stays out of the pending count too. */
  readonly ambient?: boolean;
}

/** One entry of a background_tasks_changed snapshot, as forwarded. */
interface ClaudeBackgroundTask {
  readonly taskId: RuntimeTaskId;
  readonly taskType?: string;
  readonly description?: string;
  readonly ambient?: boolean;
}

type ClaudeStructuredAgentToolResult =
  | {
      readonly status: "async_launched";
      readonly agentId: string;
      readonly description?: string;
      readonly raw: Record<string, unknown>;
    }
  | {
      readonly status: "remote_launched";
      readonly remoteTaskId: string;
      readonly description?: string;
      readonly raw: Record<string, unknown>;
    }
  | {
      readonly status: "completed";
      readonly agentId: string;
      readonly resultText?: string;
      readonly raw: Record<string, unknown>;
    };

/** A `/goal` command waiting for the CLI's answer. */
interface ClaudeGoalCommand extends ClaudeGoalCommandRequest {
  readonly reply: Deferred.Deferred<ClaudeGoalCommandOutcome>;
}

interface ClaudeGoalCommandRequest {
  readonly kind: "set" | "clear";
  /** What follows `/goal`; the CLI's answer names it again. */
  readonly args: string;
  /** When it went in; a goal record newer than this already reflects it. */
  readonly sentAtMs: number;
}

interface ClaudeGoalCommandOutcome {
  readonly accepted: boolean;
  /** The CLI's answer, or why there was none. */
  readonly text: string;
}

interface ClaudeGoalTranscriptCursor {
  readonly sessionId: string;
  readonly transcriptPath: string;
  offset: bigint;
}

interface ClaudeSessionContext {
  session: ProviderSession;
  readonly promptQueue: Queue.Queue<PromptQueueItem>;
  readonly query: ClaudeQueryRuntime;
  /**
   * The Claude Code process the SDK started, as it reported it, with its
   * exit: completed once the process is seen gone after a stop. Undefined
   * when the SDK didn't say (a test double, or an SDK that dropped the hook).
   */
  readonly cli: { readonly pid: number; readonly exited: Deferred.Deferred<void> } | undefined;
  streamFiber: Fiber.Fiber<void, Error> | undefined;
  readonly startedAt: string;
  // The access level's permission mode on the current model; plan turns
  // switch away from it and back.
  basePermissionMode: PermissionMode | undefined;
  // Interaction mode of the most recent turn. canUseTool consults it so plan
  // turns never inherit the auto-allow of permissive runtime modes.
  currentInteractionMode: ProviderInteractionMode | undefined;
  // True only when the query booted directly in plan mode and has not run a
  // turn yet (so the CLI could not have exited plan mode on plan acceptance).
  planModeFresh: boolean;
  currentApiModelId: string | undefined;
  modelEpoch: number;
  currentFlagSettings: ClaudeFlagSettingsSnapshot;
  /** Plugins or skills changed from Settings since this session last loaded them. The CLI only
   *  reads them at launch, so the next turn reloads them first. */
  extensionsStale?: boolean;
  /** External MCP servers should be checked once for reconnect before the next turn after
   *  Settings changed extensions (kept separate from `extensionsStale` so a failed plugin or
   *  skill reload does not re-arm MCP reconnects on every subsequent turn). */
  mcpReconnectStale?: boolean;
  readonly currentFallbackModelIds: ReadonlyArray<string>;
  resumeSessionId: string | undefined;
  /**
   * The conversation runs in Code Mode (experimental). Decided when it
   * starts and kept in the resume cursor so turning off the new-thread switch
   * never downgrades an active Code Mode chat. Cleared if Claude Code opens
   * the session without Code Mode.
   */
  codeMode: boolean;
  /** True once Claude Code's `system:init` frame has arrived for this process. */
  initObserved: boolean;
  /**
   * Claude Code reported `code_mode_refusal` on a resumed session before
   * `system:init`. If `init` arrives next (2.1.339+ moving the session to
   * ordinary tools for good), `codeMode` clears; if the CLI refuses startup
   * instead (older CLIs or transient failures), `codeMode` stays set.
   */
  codeModeRefusedBeforeInit: boolean;
  readonly pendingApprovals: Map<ApprovalRequestId, PendingApproval>;
  readonly pendingUserInputs: Map<ApprovalRequestId, PendingUserInput>;
  readonly turns: Array<{
    id: TurnId;
    items: Array<unknown>;
    assistantUuid?: string;
  }>;
  readonly inFlightTools: Map<number, ToolInFlight>;
  /** Subagent launches (collab-agent tool calls), keyed by tool_use_id. Kept
   *  for the session lifetime so a later task notification (background agents
   *  settle between turns and may notify more than once) can re-emit the
   *  originating tool item with the agent's real final message. */
  readonly collabAgentToolsByItemId: Map<string, ToolInFlight>;
  /** Final background-agent results already replayed onto their originating
   *  tool item. The SDK can surface the same completion through both a
   *  structured tool_use_result and a legacy task-notification message. */
  readonly completedCollabAgentItemIds: Set<string>;
  /** Where this session's messages staged attachments for Claude to read, by
   *  stagedAttachmentPathKey; reading one needs no approval. A resumed session
   *  starts empty, so an older attachment read again asks first. */
  readonly stagedAttachmentPaths: Set<string>;
  /** Structured final results already applied. Kept separately so a richer
   *  structured result can supersede an earlier legacy notification once. */
  readonly structuredCompletedCollabAgentItemIds: Set<string>;
  /** Background agents the model can revive with `SendMessage`, keyed by the
   *  agent id the launch result handed it (a separate SDK identity from the
   *  task id). The value names the spawn tool item that owns the agent's row,
   *  so a resume re-opens that row instead of inventing one. Kept for the
   *  session lifetime, like the launch records it points at. */
  readonly backgroundAgentSpawnsByAgentId: Map<string, string>;
  /** Nested Agent spawn ids (tool_use blocks issued inside a subagent's own
   *  conversation) mapped to the top-level collab tool item that owns the
   *  popover. Depth-2+ subagent messages carry the nested spawn id as
   *  parent_tool_use_id (Claude Code 2.1.219+); without this map they match
   *  no known tool and their text would be dropped. Bounded FIFO. */
  readonly subagentSpawnAncestry: Map<string, string>;
  /** Every tool_use id observed inside a subagent's forwarded conversation,
   *  mapped to the top-level collab tool item that owns the agent. The task
   *  stream reports a task's originating tool_use id but not whose
   *  conversation issued it, so this map is what tells an agent's background
   *  task (e.g. a test run it kicked off) from the main model's. Bounded
   *  FIFO. */
  readonly subagentToolUseOwners: Map<string, string>;
  /** Per-file +/- counts captured by the PostToolUse hook, keyed by tool_use_id.
   *  Consumed when the matching tool_result is emitted. */
  readonly fileChangeStatsByToolUseId: Map<string, FileChangeStat>;
  readonly tasks: Map<string, ClaudeTaskSnapshot>;
  /** Times Claude set itself to come back (see ClaudeCheckBacks.ts). */
  readonly checkBacks: ClaudeCheckBackState;
  /** Which of the session's MCP tools ship an app (see ClaudeMcpApps.ts). */
  readonly mcpApps: ClaudeMcpAppState;
  /** What started the turn Claude is about to begin by itself, learned from
   *  the prompt it submitted before the turn's first output. */
  pendingTurnTrigger: TurnTrigger | undefined;
  /** Shell commands of in-flight Bash tool calls, keyed by tool_use id. A
   *  `task_started` names the tool that launched it but not what it runs, so
   *  the command has to be remembered from the tool call itself. Bounded FIFO. */
  readonly bashCommandsByToolUseId: Map<string, string>;
  /** Foreground Bash/PowerShell calls (`run_in_background !== true`) tracked by
   *  tool_use_id with their runtime budget (`limitMs`). The countdown starts
   *  when `task_started` arrives (after any approval wait) so permission waits
   *  never eat into command runtime. A command that moves to the background
   *  starts a new, longer one, so a hung command never inherits the 24-day
   *  ceiling. */
  readonly foregroundBashToolUseIds: Map<string, { readonly limitMs: number }>;
  /** Running countdowns for foreground-originated `local_bash` tasks, keyed by task_id. */
  readonly foregroundBashDeadlines: Map<
    string,
    { readonly fiber: Fiber.Fiber<void, never>; readonly movedToBackground: boolean }
  >;
  /** Background `codex exec` runs promoted to subagent rows, keyed by task id. */
  readonly codexExecRuns: Map<string, CodexExecRun>;
  /** Rollout files already attributed to a run in this session, so two
   *  concurrent `codex exec` calls never settle onto the same file. */
  readonly claimedCodexExecRolloutPaths: Set<string>;
  /** Task ids whose lifecycle start edge was already emitted in this Claude
   *  process. Kept separate from task metadata so reordered progress cannot
   *  suppress the real start edge. */
  readonly startedTaskIds: Set<string>;
  /** Whether this Claude process has demonstrated support for authoritative
   *  background-task snapshots. Older user-configured binaries retain the
   *  legacy edge-counting fallback until this becomes true. */
  backgroundTaskSnapshotObserved: boolean;
  /** The latest background-task snapshot, kept so a change in which tasks
   *  the agent waits on can be republished without a membership change. */
  backgroundTasks: ReadonlyArray<ClaudeBackgroundTask>;
  /** Background commands the agent is not waiting on: ones it marked as
   *  long-running, and ones the user moved past (releaseBackgroundCommands).
   *  Pruned to the live set on every snapshot. */
  readonly unawaitedBackgroundTaskIds: Set<string>;
  /** When each live background task was first reported (epoch ms). */
  readonly backgroundTaskSinceMs: Map<string, number>;
  /** Mirror of the SDK task tracker (TaskCreate/TaskUpdate/TaskList), keyed
   *  by task id once the create result reveals it. Session-scoped because the
   *  tracker list persists across turns. */
  readonly planTracker: Map<string, PlanTrackerTask>;
  /** The session's workflow runs: what was last reported of each, so only
   *  changes go out. See ClaudeWorkflowRuns.ts. */
  readonly workflowRuns: ClaudeWorkflowRunTracker;
  /** Append-only messages sent whose own empty result has not come back yet.
   *  The CLI answers each with a zero-turn result that ends nothing. */
  pendingAppendOnlyResults: number;
  /** Set once Claude Code said why it refused to start; it exits right after,
   *  and that exit must not be reported as a second, vaguer failure. */
  startFailure: ClaudeStartFailure | undefined;
  /** Whether this session began a conversation rather than resuming one: only
   *  such a session, refused at start, is known to hold nothing to restore. */
  readonly startedFresh: boolean;
  /** Last cumulative `modelUsage` totals recorded for token telemetry, keyed by model key. */
  readonly lastResultModelUsage: Map<string, UsageTokenTotals>;
  /** True after a result carrying `modelUsage` has seeded the cumulative baseline on this session. */
  hasSeededModelUsageBaseline: boolean;
  /**
   * Deduplicated subagent/sidechain assistant message usage observed on a resumed/forked
   * session before `modelUsage` seeds its baseline (because `result.usage` is main-loop-only).
   */
  readonly firstResumedTurnSubagentUsage: Map<
    string,
    { readonly model: string; readonly totals: UsageTokenTotals }
  >;
  /** The session's goal as Claude recorded it (see ClaudeGoals.ts); null
   *  when it has none. */
  goal: ClaudeGoalState | null;
  /** Whether this session's goal is the thread's. A side answer's fork
   *  carries the thread's goal history but must never report on it. */
  readonly goalsTracked: boolean;
  /** The `/goal` command sent and not answered yet. */
  goalCommand: ClaudeGoalCommand | undefined;
  /** Commands whose wait ran out before Claude answered: their answers may
   *  still come, and must not be mistaken for a turn's output. */
  lateGoalCommands: Array<ClaudeGoalCommandRequest>;
  /** One transcript read at a time, so the watch and a turn end never fold
   *  the same records twice or move the cursor back. */
  readonly goalReadLock: Semaphore.Semaphore;
  /** Zero-turn results still to come for `/goal` replies kept out of the
   *  thread. */
  goalCommandResultsToSkip: number;
  /** The transcript goal records are read from, and how far it has been read. */
  goalTranscript: ClaudeGoalTranscriptCursor | undefined;
  /** Until when goal records may land with no goal or command in play: after
   *  the model proposes a goal, or after a resume found Claude mid-line. */
  goalWatchUntilMs: number;
  /** Whether the transcript watch is running; see `ensureGoalWatch`. */
  goalWatching: boolean;
  lastEmittedPlanTrackerFingerprint: string | undefined;
  /** Where this session last said it works (`session.cwd.changed`), so an
   *  edit only reports a move when it lands somewhere else. Undefined until
   *  the first report, which means the configured checkout. */
  reportedCwd: string | undefined;
  turnState: ClaudeTurnState | undefined;
  /** Active compaction attempt in flight, if any. */
  activeCompaction:
    | {
        readonly itemId: RuntimeItemId;
        readonly turnId: TurnId | undefined;
        readonly startedOutsideTurn: boolean;
        readonly trigger: "manual" | "auto" | "idle";
        succeeded?: boolean;
      }
    | undefined;
  /** Settled when a queued manual `/compact` finishes so `sendTurn` cannot race its result. */
  pendingManualCompaction:
    | {
        readonly done: Deferred.Deferred<void>;
        observedActivity: boolean;
      }
    | undefined;
  lastKnownContextWindow: number | undefined;
  lastKnownContextWindowModelEpoch: number | undefined;
  lastKnownTokenUsage: ThreadTokenUsageSnapshot | undefined;
  lastEmittedTokenUsage: ThreadTokenUsageSnapshot | undefined;
  lastAssistantUuid: string | undefined;
  // Claude can send more replies on its own before we submit another turn.
  suggestNextMessage: boolean;
  lastCompletedTurnId: TurnId | undefined;
  lastThreadStartedId: string | undefined;
  /** The CLI's version, from its init message; unknown until the first turn. */
  cliVersion: string | undefined;
  /** The CLI's version read before spawning the subprocess, if known. */
  readonly launchVersion: string | undefined;
  /** The protocol capabilities the CLI listed in its init message. */
  cliCapabilities: ReadonlySet<string>;
  // Rendered cross-driver handoff preamble, injected ahead of the first user
  // turn and cleared once consumed. Set only when a session starts from a
  // context seed (no native resume).
  pendingContextSeedText: string | undefined;
  sessionPersistenceDisabledWarningEmitted: boolean;
  /** Claude said it couldn't save some of this conversation, for now or for good. */
  persistenceWarned: boolean;
  stopped: boolean;
  /** This runtime's MCP credential (McpSessionRegistry), revoked when it stops. */
  readonly mcpCredentialGeneration: number | undefined;
}

interface ClaudeQueryRuntime extends AsyncIterable<SDKMessage> {
  /** `cancelQueued` is honored by the SDK at runtime but missing from its
   *  typings; CLIs without the `interrupt_cancel_queued_v1` capability
   *  ignore it. */
  readonly interrupt: (options?: { readonly cancelQueued?: boolean }) => Promise<unknown>;
  readonly setModel: (model?: string) => Promise<void>;
  readonly setPermissionMode: (mode: PermissionMode) => Promise<void>;
  readonly setMaxThinkingTokens: (maxThinkingTokens: number | null) => Promise<void>;
  /** Optional: absent on user-configured CLI builds that predate the
   *  apply_flag_settings control request. */
  readonly applyFlagSettings?: (settings: {
    readonly effortLevel?: ClaudeSdkEffort | null;
    readonly alwaysThinkingEnabled?: boolean | null;
    readonly fastMode?: boolean | null;
    readonly ultracode?: boolean | null;
    readonly workflowSizeGuideline?: ClaudeWorkflowSizeGuideline | null;
    readonly attribution?: { readonly commit: string; readonly pr: string } | null;
    readonly env?: Readonly<Record<string, string>> | null;
  }) => Promise<void>;
  readonly getContextUsage?: (opts?: {
    readonly detail?: "summary" | "full";
  }) => Promise<SDKControlGetContextUsageResponse>;
  /** Optional: absent on CLIs that predate in-session plugin and skill reloads. */
  readonly reloadPlugins?: () => Promise<unknown>;
  readonly reloadSkills?: () => Promise<unknown>;
  readonly rewindFiles?: (
    userMessageId: string,
    options?: { readonly dryRun?: boolean },
  ) => Promise<RewindFilesResult>;
  /** Stops one task (an agent, a command, a workflow); the CLI answers with a
   *  `stopped` task notification. Optional: absent on CLIs that predate the
   *  stop_task control request. */
  readonly stopTask?: (taskId: string) => Promise<void>;
  /** Moves the foreground Bash commands and subagents a turn is waiting on
   *  to the background, as Ctrl+B does: their tool calls return at once and
   *  the turn goes on. Optional: absent on CLIs that predate it. */
  readonly backgroundTasks?: (toolUseId?: string) => Promise<boolean>;
  /** The end of a shell task's output (the last 8 KiB), running or ended.
   *  Optional: absent on CLIs that predate the get_task_output request. */
  readonly getTaskOutput?: (taskId: string) => Promise<{
    readonly task_id?: string;
    readonly output: string;
    readonly total_bytes: number;
    readonly truncated: boolean;
  }>;
  /** The session's MCP servers and their tools; each tool's `_meta` holds
   *  its MCP Apps keys on CLIs that pass them on. */
  readonly mcpServerStatus?: () => Promise<unknown>;
  /** Reconnects one configured MCP server in-session (e.g. after OAuth login
   *  completed in Settings). Optional: absent on older CLIs. */
  readonly reconnectMcpServer?: (serverName: string) => Promise<void>;
  /** One `ui://` resource from a server (MCP Apps). Optional: absent on
   *  CLIs that predate the mcp_read_resource request. */
  readonly readMcpResource?: (
    serverName: string,
    uri: string,
  ) => Promise<{ readonly contents?: ReadonlyArray<unknown> }>;
  /** The SDK's raw control request, which `mcp_call` (a tool call with no
   *  model turn) has no method of its own for yet. `result_not_for_model`
   *  asks for the tool's own content blocks instead of what a model turn
   *  would be handed; CLIs without `mcp_call_result_not_for_model_v1`
   *  ignore it. */
  readonly request?: (request: {
    readonly subtype: "mcp_call";
    readonly tool: string;
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly result_not_for_model?: boolean;
  }) => Promise<unknown>;
  readonly close: () => void;
}

interface ClaudeSpare {
  readonly claim: (input: {
    prompt: AsyncIterable<SDKUserMessage>;
    options: ClaimOptions;
  }) => ClaudeQueryRuntime | Query;
  readonly claimed: Promise<{ sessionId: string }>;
  readonly exited: Promise<void>;
  readonly close: () => void;
}

export interface ClaudeAdapterLiveOptions {
  readonly prewarmQuery?: (input: {
    options: ClaudeQueryOptions & { onProcessSpawned: (pid: number) => void };
  }) => Promise<ClaudeSpare>;
  readonly standbyInvalidations?: Stream.Stream<unknown>;
  readonly instanceId?: ProviderInstanceId;
  readonly environment?: NodeJS.ProcessEnv;
  readonly createQuery?: (input: {
    readonly prompt: AsyncIterable<SDKUserMessage>;
    readonly options: ClaudeQueryOptions;
  }) => ClaudeQueryRuntime;
  readonly resolveModelMetadata?: (
    model: string,
  ) => Effect.Effect<
    Pick<ServerProviderModel, "capabilities" | "supportedRuntimeModes"> | undefined
  >;
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
  /**
   * Invoked whenever the SDK reports changed rate-limit info mid-turn, or a
   * refused request brings its own. The driver folds these into the instance's
   * provider snapshot so account usage updates live instead of waiting for the
   * next probe.
   */
  readonly onAccountRateLimitsUpdated?: (report: ClaudeRateLimitReport) => Effect.Effect<void>;
  /**
   * The usage limit this instance's account is stopped on, from the driver's
   * usage reading, for a limit Claude reported without its reset time.
   */
  readonly readUsageLimit?: Effect.Effect<RuntimeUsageLimit | undefined>;
  /**
   * Reports authoritative chat-auth edges from live turns. Provider discovery
   * only proves that a credential is configured; an assistant response
   * verifies it, while an authentication error invalidates the cached ready
   * state.
   */
  readonly onChatAuthStateChanged?: (status: "verified" | "unauthenticated") => Effect.Effect<void>;
  /**
   * Fires when a turn dies with an error the auth patterns cannot classify
   * (the SDK's diagnostics for a stream that ended with no stop reason look
   * nothing like a 401 even when an expired credential caused them). The
   * driver answers by re-probing the instance so an auth-shaped death flips
   * the snapshot in seconds instead of after the next scheduled probe.
   */
  readonly onUnclassifiedRuntimeError?: () => Effect.Effect<void>;
  /**
   * Whether Claude may publish artifacts right now, asked before each use of
   * its Artifact tools in a session that started with them on. Lets turning
   * the setting off stop a running session's next upload. Absent: as started.
   */
  readonly artifactsAllowed?: Effect.Effect<boolean>;
  /**
   * How many agents Claude aims for in a workflow (Settings › Threads). Read
   * when a session starts and before each turn, so a change applies from the
   * next message without a restart. Absent: Claude's own default.
   */
  readonly workflowSize?: Effect.Effect<ClaudeWorkflowSize>;
  /**
   * The installed CLI's version, as the provider's last check found it. A
   * cold session's first send goes before the CLI reports its own; the
   * device note (ProviderSendTurnInput.deviceNote) goes on its own only to a
   * version known to take it, so it asks this until then.
   */
  readonly installedCliVersion?: Effect.Effect<string | undefined>;
  /**
   * Asks the Claude Code a session is about to start for its version: the
   * executable, folder and environment handed to the SDK. What the session
   * asks of the CLI at start (claudeGuardFailure) holds for its whole life,
   * so it may not trust a provider check that predates an update or a
   * downgrade, or that looked `claude` up another way.
   */
  readonly readLaunchVersion?: (launch: ClaudeLaunchTarget) => Effect.Effect<string | undefined>;
  /**
   * Whether Claude suggests the user's next message (Settings › Providers ›
   * Suggestions). Read when a session starts and before each turn, so a change
   * applies from the next message without a restart. Absent or undefined: leave
   * Claude's own environment and settings untouched.
   */
  readonly promptSuggestions?: Effect.Effect<boolean | undefined>;
}

/**
 * What Claude's Artifact tool reports for a publish: the local file it
 * uploaded and the claude.ai link it now lives at. The tool's other actions
 * (list, read, assets) answer in other shapes and yield undefined.
 */
export function publishedArtifactFromToolResult(
  toolInput: Record<string, unknown>,
  structuredResult: unknown,
):
  | { readonly path: string; readonly url: string; readonly title?: string; readonly icon?: string }
  | undefined {
  const action = toolInput["action"];
  if (action !== undefined && action !== "publish") {
    return undefined;
  }
  if (
    !structuredResult ||
    typeof structuredResult !== "object" ||
    Array.isArray(structuredResult)
  ) {
    return undefined;
  }
  const raw = structuredResult as Record<string, unknown>;
  const path = nonEmptyString(raw.path);
  const url = nonEmptyString(raw.url);
  if (path === undefined || url === undefined) {
    return undefined;
  }
  const title = nonEmptyString(raw.title);
  const icon = nonEmptyString(raw.icon);
  return {
    path,
    url,
    ...(title !== undefined ? { title } : {}),
    ...(icon !== undefined ? { icon } : {}),
  };
}

/**
 * Directory a successful EnterWorktree call moved the session into.
 * Entering an existing worktree passes it as the `path` input; created
 * worktrees are parsed from the result sentence ("Created worktree at
 * <path> on branch <name>"). Undefined when unrecognized — the next
 * session init reports the effective cwd and self-corrects.
 */
export function parseEnterWorktreeCwd(
  input: Record<string, unknown>,
  resultText: string,
): string | undefined {
  const explicitPath = input["path"];
  if (typeof explicitPath === "string" && explicitPath.trim().length > 0) {
    return explicitPath.trim();
  }
  const created = /Created worktree at (.+?) on branch /.exec(resultText);
  const parsed = created?.[1]?.trim();
  return parsed && parsed.length > 0 ? parsed : undefined;
}

/** Built-in tools a side answer may use: reading and searching, nothing else. */
export const SIDE_ANSWER_CLAUDE_TOOLS: ReadonlyArray<string> = [
  "Read",
  "Grep",
  "Glob",
  "WebFetch",
  "WebSearch",
];

/** Allows exactly `allowedTools` by name and denies every other tool, known or not. */
const sideAnswerToolGuard =
  (allowedTools: ReadonlyArray<string>): HookCallback =>
  async (hookInput) => {
    const toolName = (hookInput as { readonly tool_name?: unknown }).tool_name;
    const allowed = typeof toolName === "string" && allowedTools.includes(toolName);
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: allowed ? "allow" : "deny",
        permissionDecisionReason: allowed
          ? "Reading is allowed in a side answer."
          : "A side answer is read-only: it cannot change files, run commands, or ask anyone.",
      },
    };
  };

/** How long Claude waits on one room tool call; see roomToolTimeouts.ts. */
export const CLAUDE_ROOM_TOOL_TIMEOUT_MS = Duration.toMillis(ROOM_TOOL_CALL_TIMEOUT);

/** The room tools' server entry, with this runtime's credential. */
export const claudeRoomMcpServer = (input: {
  readonly port: number;
  readonly credential: string;
}): McpHttpServerConfig => ({
  type: "http",
  url: mcpRoomEndpointUrl(input.port),
  headers: { Authorization: `Bearer ${input.credential}` },
  timeout: CLAUDE_ROOM_TOOL_TIMEOUT_MS,
  // Listed in the prompt, not deferred behind tool search: an agent that
  // cannot see `room_ask` does not know it can ask anyone. The tools a thread
  // rarely calls opt out one by one (toolLoading.ts).
  alwaysLoad: true,
});

/**
 * What Threadlines adds to Claude Code's own system prompt for a thread's
 * session. It is sent with every request, so agentContextBudget.test.ts pins
 * its size. Nothing in it may differ from one thread to the next (a path with
 * the thread's id, a time): Claude Code caches the prompt, and a prompt that
 * differs is written again in full, with everything after it, for each thread.
 */
export function buildClaudeSystemPromptAppend(input: {
  /** This thread's page assets folder, when agent pages are on. */
  readonly pageAssetsDir: string | undefined;
  readonly artifacts: boolean;
  readonly commandRequests: boolean;
  /** The device tools (ProviderSessionStartInput.deviceTools). */
  readonly deviceTools: boolean;
  /** Native Mac computer-use and real Chrome tools (ProviderSessionStartInput.computerTools). */
  readonly computerTools?: boolean;
  /** The room endpoint's tools this session may call, when it is attached. */
  readonly room:
    | { readonly tools: ReadonlyArray<RoomToolName>; readonly schedules: boolean }
    | undefined;
  /** A side answer: it gets none of the app's own guidance. */
  readonly lockdown: boolean;
  readonly managedWorktree: boolean;
}): string {
  const roomPrefix = `mcp__${ROOM_MCP_SERVER_NAME}__`;
  const computerInstructions = input.computerTools ? buildComputerInstructions() : "";
  const computerCapabilities =
    input.computerTools === true
      ? process.platform === "win32"
        ? {
            browser: providerWindowsTools().browser,
            nativeApps: providerWindowsTools().inspection,
          }
        : providerUnixComputerTools()
      : undefined;
  return [
    CLAUDE_PREVIEW_PANEL_INSTRUCTIONS,
    ...(input.pageAssetsDir !== undefined
      ? [
          buildAgentPageInstructions({
            assetsDir: input.pageAssetsDir,
            // Claude Code lists the folder itself (additionalDirectories),
            // after the prompt. Its path holds the thread's id.
            assetsDirListedAs: `this thread's page assets folder, the one of your additional working directories whose path contains \`${PAGE_ASSETS_DIR_NAME}\``,
          }),
        ]
      : []),
    ...(input.artifacts ? [CLAUDE_ARTIFACT_INSTRUCTIONS] : []),
    ...(input.commandRequests ? [buildCommandRequestInstructions({})] : []),
    ...(input.deviceTools ? [buildDeviceInstructions()] : []),
    ...(computerInstructions.length > 0 ? [computerInstructions] : []),
    ...(input.room?.schedules === true
      ? [buildScheduleInstructions({ toolPrefix: roomPrefix, claude: true })]
      : []),
    ...(input.room !== undefined && !input.lockdown
      ? [buildGuideInstructions({ toolPrefix: roomPrefix })]
      : []),
    // What the tools left out of the prompt are for (toolLoading.ts).
    ...(input.lockdown
      ? []
      : [
          buildOnDemandToolInstructions({
            browserPrefix: `mcp__${BROWSER_MCP_SERVER_NAME}__`,
            ...(input.computerTools
              ? {
                  computerPrefix: `mcp__${COMPUTER_MCP_SERVER_NAME}__`,
                  computerCapabilities,
                }
              : {}),
            ...(input.room !== undefined
              ? {
                  roomPrefix,
                  // When agent threads are off (`schedules` is false), McpRoomServer
                  // hides `thread_*` from tools/list, so omit them from ToolSearch hints.
                  roomTools: input.room.schedules
                    ? input.room.tools
                    : input.room.tools.filter((tool) => !tool.startsWith("thread_")),
                }
              : {}),
            ...(input.pageAssetsDir !== undefined
              ? {
                  vsCodeThemeTool: `mcp__${PAGES_MCP_SERVER_NAME}__${THEME_FIND_VSCODE_TOOL_NAME}`,
                }
              : {}),
          }),
        ]),
    ...(input.lockdown ? [] : [PROGRESS_NOTE_INSTRUCTIONS]),
    FILE_LINK_INSTRUCTIONS,
    ...(input.managedWorktree ? [MANAGED_WORKTREE_INSTRUCTION] : []),
  ].join("\n\n");
}

/**
 * The project's brief goes after Threadlines' own text (docs/design/
 * project-brief-notes.md): the part every thread shares stays first, so
 * Claude Code's cache of it is reused, and agentContextBudget.test.ts keeps
 * measuring only that part.
 */
export const withClaudeProjectInstructions = (
  append: string,
  projectInstructions: string | undefined,
): string =>
  projectInstructions === undefined || projectInstructions.length === 0
    ? append
    : `${append}\n\n${projectInstructions}`;

/** A locked-down side runtime's room endpoint and the room tools it may call. */
export interface ClaudeSideRoomTools {
  readonly server: McpHttpServerConfig;
  /** Claude tool ids (`mcp__threadlines_room__room_diff`). */
  readonly toolIds: ReadonlyArray<string>;
}

/**
 * A room's side answer (ProviderSessionStartInput.lockdown): built from an
 * allowlist of the normal query's options (where it runs, which model, how to
 * reach the CLI), never from the normal query minus a few. The user's launch
 * args are dropped: one like `--plugin-dir` loads hooks that run whatever the
 * model may do.
 *
 * Its settings, hooks, plugins and MCP servers never load: no setting sources,
 * and a strict MCP config naming at most the room endpoint, which also keeps
 * the account's claude.ai connectors out. Its only built-in tools read, plus
 * the room read tools its kind allows; a hook denies every other tool by
 * name, known or not, and nothing prompts. Auto-memory is off: it neither
 * reads nor writes the user's memory. It forks the answering agent's
 * conversation under a fresh id (a review never does) and writes no
 * transcript of its own, so the original is never touched and nothing is
 * left to clean up.
 */
export function lockDownClaudeQueryOptions(
  base: ClaudeQueryOptions,
  fork: { readonly resume: string | undefined; readonly forkSessionId: string | undefined },
  room?: ClaudeSideRoomTools,
  projectInstructions?: string,
): ClaudeQueryOptions {
  // A settings file path would load that file; only the inline flags pass.
  const inline = typeof base.settings === "object" ? base.settings : undefined;
  const alwaysThinkingEnabled = inline?.alwaysThinkingEnabled;
  const fastMode = inline?.fastMode;
  const settings = {
    ...(alwaysThinkingEnabled !== undefined ? { alwaysThinkingEnabled } : {}),
    ...(fastMode !== undefined ? { fastMode } : {}),
    autoMemoryEnabled: false,
  };
  const allowedTools = [...SIDE_ANSWER_CLAUDE_TOOLS, ...(room?.toolIds ?? [])];
  const brief = projectInstructions?.trim();
  return {
    ...(base.cwd !== undefined ? { cwd: base.cwd } : {}),
    ...(base.additionalDirectories !== undefined
      ? { additionalDirectories: base.additionalDirectories }
      : {}),
    ...(base.model !== undefined ? { model: base.model } : {}),
    ...(base.fallbackModel !== undefined ? { fallbackModel: base.fallbackModel } : {}),
    ...(base.effort !== undefined ? { effort: base.effort } : {}),
    ...(base.pathToClaudeCodeExecutable !== undefined
      ? { pathToClaudeCodeExecutable: base.pathToClaudeCodeExecutable }
      : {}),
    // The setting and the switch both: the switch wins over any setting.
    // Disable Claude Code's silent-turn progress reminder: side answers return
    // one reply instead of narrating mid-turn updates to a waiting user.
    env: {
      ...withUsualCommandLookup(base.env ?? process.env),
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      CLAUDE_CODE_SILENT_TURN_REMINDER: "0",
    },
    settings,
    ...(base.settingsDelivery !== undefined ? { settingsDelivery: base.settingsDelivery } : {}),
    extraArgs: { "thinking-display": "summarized" },
    includePartialMessages: true,
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      append: withClaudeProjectInstructions(FILE_LINK_INSTRUCTIONS, brief),
    },
    mcpServers: room !== undefined ? { [ROOM_MCP_SERVER_NAME]: room.server } : {},
    ...(base.mcpServersDelivery !== undefined
      ? { mcpServersDelivery: base.mcpServersDelivery }
      : {}),
    strictMcpConfig: true,
    settingSources: [],
    tools: [...SIDE_ANSWER_CLAUDE_TOOLS],
    ...(room !== undefined ? { allowedTools: [...room.toolIds] } : {}),
    permissionMode: "default",
    promptSuggestions: false,
    enableFileCheckpointing: false,
    persistSession: false,
    ...(fork.resume !== undefined ? { resume: fork.resume, forkSession: true } : {}),
    ...(fork.forkSessionId !== undefined ? { sessionId: fork.forkSessionId } : {}),
    canUseTool: async (toolName) => ({
      behavior: "deny",
      message: `A side answer is read-only (${toolName}).`,
    }),
    // The same Claude Code runs it, so its guard fails closed exactly when the
    // session's own guards do (claudeGuardFailure).
    hooks: {
      PreToolUse: [
        {
          hooks: [sideAnswerToolGuard(allowedTools)],
          ...(base.hooks?.PreToolUse?.some((matcher) => matcher.onFailure === "block")
            ? { onFailure: "block" as const }
            : {}),
        },
      ],
    },
  };
}

/** A Read of, or a Grep in, a file this session's messages staged for
 *  Claude, still the plain file it was (not since swapped for a link). */
function readsStagedAttachment(
  toolName: string,
  toolInput: Record<string, unknown>,
  stagedAttachmentPaths: ReadonlySet<string>,
): boolean {
  const filePath =
    toolName === "Read" ? toolInput.file_path : toolName === "Grep" ? toolInput.path : undefined;
  return (
    typeof filePath === "string" &&
    filePath.length > 0 &&
    stagedAttachmentPaths.has(stagedAttachmentPathKey(filePath)) &&
    isPlainFile(filePath)
  );
}

/** Notes where a message's attachments are staged (see readsStagedAttachment). */
function rememberStagedAttachments(
  stagedAttachmentPaths: Set<string>,
  attachments: ReadonlyArray<ChatAttachment> | undefined,
  attachmentsDir: string,
): void {
  for (const attachment of attachments ?? []) {
    const stagedPath = resolveAttachmentPath({ attachmentsDir, attachment });
    if (stagedPath) stagedAttachmentPaths.add(stagedAttachmentPathKey(stagedPath));
  }
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isSyntheticClaudeThreadId(value: string): boolean {
  return value.startsWith("claude-thread-");
}

function hasDurableClaudeSessionId(message: SDKMessage): boolean {
  if (message.type !== "system") {
    return true;
  }

  return (
    message.subtype !== "hook_started" &&
    message.subtype !== "hook_progress" &&
    message.subtype !== "hook_response"
  );
}

function toMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message.length > 0) {
    return cause.message;
  }
  return fallback;
}

function toProcessError(
  cause: unknown,
  fallback: string,
  threadId: ThreadId,
): ProviderAdapterProcessError {
  return new ProviderAdapterProcessError({
    provider: PROVIDER,
    threadId,
    detail: toMessage(cause, fallback),
    cause,
  });
}

function normalizeClaudeStreamMessages(
  cause: Cause.Cause<{ readonly message: string }>,
): ReadonlyArray<string> {
  const errors = Cause.prettyErrors(cause)
    .map((error) => error.message.trim())
    .filter((message) => message.length > 0);
  if (errors.length > 0) {
    return errors;
  }

  const squashed = toMessage(Cause.squash(cause), "").trim();
  return squashed.length > 0 ? [squashed] : [];
}

function getEffectiveClaudeAgentEffort(effort: string | null | undefined): ClaudeSdkEffort | null {
  const normalized = normalizeClaudeCliEffort(effort);
  return normalized ? (normalized as ClaudeSdkEffort) : null;
}

/** Session option knobs that map to the SDK's flag-settings layer. Derived
 *  from the model selection and the Settings choices at session start and
 *  re-derived per turn so changes apply in-session via `applyFlagSettings`
 *  instead of a restart. */
interface ClaudeFlagSettingsSnapshot {
  readonly effortLevel: ClaudeSdkEffort | null;
  readonly alwaysThinkingEnabled: boolean | null;
  readonly fastMode: boolean;
  readonly ultracode: boolean;
  /** Whether the model's Claude Code takes a workflow size: the ones with
   *  the Ultracode switch. */
  readonly workflowSizeSupported: boolean;
  /** Null: Claude's own default (and a size set in its settings files) stands. */
  readonly workflowSizeGuideline: ClaudeWorkflowSizeGuideline | null;
  /** Whether this session is allowed to emit next-message suggestions at all. */
  readonly promptSuggestionsSupported: boolean;
  /** Settings override for `CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION`, or inherit. */
  readonly promptSuggestions: ClaudePromptSuggestionsMode;
  /** Whether Agent Git rules disable Claude's built-in commit and PR attribution. */
  readonly disableAttribution: boolean;
}

type ClaudeWorkflowSizeGuideline = Exclude<ClaudeWorkflowSize, "default">;
type ClaudePromptSuggestionsMode = "on" | "off" | "inherit";

/** What Settings chooses for every Claude session. */
interface ClaudeSettingsChoices {
  readonly workflowSize: ClaudeWorkflowSize;
  readonly promptSuggestions: ClaudePromptSuggestionsMode;
  readonly disableAttribution: boolean;
}

/**
 * Controls Claude's next-message suggestions through the flag layer's `env`,
 * which a running session takes without a restart. `"true"` keeps suggestions
 * on until a usage limit is reached; `"false"` turns them off.
 */
const CLAUDE_PROMPT_SUGGESTION_ENV = "CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION";

/** The Settings choices as Claude takes them; the size only where it takes one. */
function withSettingsChoices(
  snapshot: ClaudeFlagSettingsSnapshot,
  choices: ClaudeSettingsChoices,
): ClaudeFlagSettingsSnapshot {
  return {
    ...snapshot,
    workflowSizeGuideline:
      snapshot.workflowSizeSupported && choices.workflowSize !== "default"
        ? choices.workflowSize
        : null,
    promptSuggestions: snapshot.promptSuggestionsSupported ? choices.promptSuggestions : "inherit",
    disableAttribution: choices.disableAttribution,
  };
}

/**
 * Claude Code Mode (experimental). `claude -p` and the Agent SDK read it only
 * from the flag settings layer's `env` (the SDK's `settings` option), never
 * from the process environment.
 */
const CLAUDE_CODE_MODE_ENV = "CLAUDE_CODE_EXPERIMENTAL_CODE_MODE";

/**
 * A flag-layer `env` value with Code Mode kept on. Each `applyFlagSettings`
 * call replaces the whole `env` block, so a Code Mode session sends the
 * switch with every change; clearing the block (`null`) leaves only it.
 */
function withCodeModeEnv(
  codeMode: boolean,
  env: Readonly<Record<string, string>> | null,
): Readonly<Record<string, string>> | null {
  return codeMode ? { ...env, [CLAUDE_CODE_MODE_ENV]: "1" } : env;
}

/**
 * The flag layer's `env` values to send, in order, when the suggestions choice
 * changed; none when it did not. `"on"` sets `"true"`, `"off"` sets `"false"`,
 * and `"inherit"` restores the session's starting value before clearing the key
 * so Claude's settings files take over again.
 */
function suggestionsEnvSteps(
  current: ClaudeFlagSettingsSnapshot,
  desired: ClaudeFlagSettingsSnapshot,
  sessionEnvironment: NodeJS.ProcessEnv,
): ReadonlyArray<Readonly<Record<string, string>> | null> {
  if (desired.promptSuggestions === current.promptSuggestions) {
    return [];
  }
  if (desired.promptSuggestions === "on") {
    return [{ [CLAUDE_PROMPT_SUGGESTION_ENV]: "true" }];
  }
  if (desired.promptSuggestions === "off") {
    return [{ [CLAUDE_PROMPT_SUGGESTION_ENV]: "false" }];
  }
  return [
    { [CLAUDE_PROMPT_SUGGESTION_ENV]: sessionEnvironment[CLAUDE_PROMPT_SUGGESTION_ENV] ?? "" },
    null,
  ];
}

function deriveClaudeFlagSettings(
  modelSelection: ModelSelection | undefined,
  capabilities: ModelCapabilities,
  choices: ClaudeSettingsChoices,
  promptSuggestionsSupported: boolean,
): ClaudeFlagSettingsSnapshot {
  // Resolving every option together lets a selection saved with the old
  // "ultracode" effort level land as Extra High plus the Ultracode switch.
  const descriptors = getProviderOptionDescriptors({
    caps: capabilities,
    selections: modelSelection?.options,
  });
  const currentValue = (id: string) =>
    getProviderOptionCurrentValue(descriptors.find((descriptor) => descriptor.id === id));
  const effortValue = currentValue("effort");
  const effort = typeof effortValue === "string" ? effortValue : null;
  const thinking = currentValue("thinking");
  return withSettingsChoices(
    {
      effortLevel: getEffectiveClaudeAgentEffort(effort),
      alwaysThinkingEnabled: typeof thinking === "boolean" ? thinking : null,
      fastMode: currentValue("fastMode") === true,
      ultracode: isClaudeUltracodeEffort(effort) || currentValue("ultracode") === true,
      workflowSizeSupported: descriptors.some((descriptor) => descriptor.id === "ultracode"),
      workflowSizeGuideline: null,
      promptSuggestionsSupported,
      promptSuggestions: "inherit",
      disableAttribution: false,
    },
    choices,
  );
}

function claudeFlagSettingsEqual(
  left: ClaudeFlagSettingsSnapshot,
  right: ClaudeFlagSettingsSnapshot,
): boolean {
  return (
    left.effortLevel === right.effortLevel &&
    left.alwaysThinkingEnabled === right.alwaysThinkingEnabled &&
    left.fastMode === right.fastMode &&
    left.ultracode === right.ultracode &&
    left.workflowSizeSupported === right.workflowSizeSupported &&
    left.workflowSizeGuideline === right.workflowSizeGuideline &&
    left.promptSuggestionsSupported === right.promptSuggestionsSupported &&
    left.promptSuggestions === right.promptSuggestions &&
    left.disableAttribution === right.disableAttribution
  );
}

function isClaudeInterruptedMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return (
    normalized.includes("all fibers interrupted without error") ||
    normalized.includes("request was aborted") ||
    normalized.includes("interrupted by user")
  );
}

function isClaudeInterruptedCause(cause: Cause.Cause<{ readonly message: string }>): boolean {
  return (
    Cause.hasInterruptsOnly(cause) ||
    normalizeClaudeStreamMessages(cause).some(isClaudeInterruptedMessage)
  );
}

function messageFromClaudeStreamCause(
  cause: Cause.Cause<{ readonly message: string }>,
  fallback: string,
): string {
  return normalizeClaudeStreamMessages(cause)[0] ?? fallback;
}

/**
 * A SIGTERM exit (code 143) is always an intentional stop — app quit during
 * an update, session reaping, or an operator kill — never a Claude crash.
 * During app shutdown the child can die before this adapter's finalizer marks
 * the session stopped, so the stream reports it as a process failure; treat
 * it as an interruption instead of persisting a scary provider error.
 */
function isClaudeSigtermExitCause(cause: Cause.Cause<{ readonly message: string }>): boolean {
  return normalizeClaudeStreamMessages(cause).some(
    (message) => /exited with code 143\b/i.test(message) || /\bSIGTERM\b/.test(message),
  );
}

function interruptionMessageFromClaudeCause(
  cause: Cause.Cause<{ readonly message: string }>,
): string {
  const message = messageFromClaudeStreamCause(cause, "Claude runtime interrupted.");
  return isClaudeInterruptedMessage(message) ? "Claude runtime interrupted." : message;
}

function resultErrorsText(result: SDKResultMessage): string {
  return "errors" in result && Array.isArray(result.errors)
    ? result.errors.join(" ").toLowerCase()
    : "";
}

/**
 * Current CLIs mark a stopped turn with an aborted `terminal_reason` and
 * report it as a failed `error_during_execution` whose only error is an
 * `[ede_diagnostic]` line. Older CLIs have no `terminal_reason` and are
 * recognized by their abort error text instead.
 */
function isInterruptedResult(result: SDKResultMessage): boolean {
  if (
    result.terminal_reason === "aborted_streaming" ||
    result.terminal_reason === "aborted_tools"
  ) {
    return true;
  }

  const errors = resultErrorsText(result);
  if (errors.includes("interrupt")) {
    return true;
  }

  return (
    result.subtype === "error_during_execution" &&
    result.is_error === false &&
    (errors.includes("request was aborted") ||
      errors.includes("interrupted by user") ||
      errors.includes("aborted"))
  );
}

/** An API error can carry a whole response body; its start says what happened. */
const API_ERROR_TEXT_MAX_CHARS = 2_000;

function boundedApiErrorText(text: string | undefined): string | undefined {
  const trimmed = text?.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length > API_ERROR_TEXT_MAX_CHARS
    ? `${trimmed.slice(0, API_ERROR_TEXT_MAX_CHARS - 1)}…`
    : trimmed;
}

/**
 * The actions auto mode refused because its safety check could not run (an
 * outage, or a session where the check never runs). None was judged unsafe.
 */
export function claudeAutoModeUncheckedDenials(
  result: SDKResultMessage,
): ReadonlyArray<SDKPermissionDenial> {
  return Array.isArray(result.permission_denials)
    ? result.permission_denials.filter((denial) => denial.auto_mode_unchecked !== undefined)
    : [];
}

/**
 * Whether Claude's service ended the turn with an API error (a refused
 * request, a usage limit, an overloaded service). The CLI reports that as a
 * `success` result with `is_error` set and the error text as its `result`,
 * right after an assistant message that carries the same text. Since 2.1.337
 * it also sets `is_error` when auto mode skipped actions it could not check;
 * that result holds Claude's reply, and the turn itself finished.
 */
function isApiErrorResult(result: SDKResultMessage, apiErrorSeen = false): boolean {
  if (result.subtype !== "success" || result.is_error !== true) {
    return false;
  }
  // Skipped actions alone leave Claude's reply in the result. A service error
  // or a five-hour stop in the same turn still fails it.
  return (
    apiErrorSeen ||
    typeof result.api_error_status === "number" ||
    result.terminal_reason === "five_hour_line_reached" ||
    claudeAutoModeUncheckedDenials(result).length === 0
  );
}

/**
 * The note shown when auto mode skipped actions it could not check, or
 * undefined when it skipped none.
 */
export function claudeAutoModeUncheckedNotice(result: SDKResultMessage): string | undefined {
  const denials = claudeAutoModeUncheckedDenials(result);
  if (denials.length === 0) {
    return undefined;
  }
  const skipped = (matches: (reason: string | undefined) => boolean) => {
    const tools = [
      ...new Set(
        denials
          .filter((denial) => matches(denial.auto_mode_unchecked))
          .map((denial) => denial.tool_name.trim() || "a tool"),
      ),
    ];
    return tools.length <= 1 ? tools[0] : `${tools.slice(0, -1).join(", ")} and ${tools.at(-1)}`;
  };
  const noVerdict = skipped((reason) => reason === "no_verdict");
  const noCheck = skipped((reason) => reason === "no_check_in_session");
  const nobodyToAsk = skipped((reason) => reason === "nobody_to_ask");
  // Claude Code may add reasons. Those still get a plain note.
  const other = skipped(
    (reason) =>
      reason !== "no_verdict" && reason !== "no_check_in_session" && reason !== "nobody_to_ask",
  );
  return [
    noVerdict !== undefined &&
      `Auto mode's safety check didn't answer, so Claude skipped ${noVerdict}. Send the message again to retry.`,
    noCheck !== undefined &&
      `Auto mode's safety check doesn't run in this session, so Claude skipped ${noCheck}.`,
    nobodyToAsk !== undefined &&
      `Claude skipped ${nobodyToAsk} because it needed approval and had no one to ask.`,
    other !== undefined && `Auto mode couldn't check ${other}, so Claude skipped it.`,
    "Nothing was judged unsafe.",
  ]
    .filter((sentence): sentence is string => typeof sentence === "string")
    .join(" ");
}

/**
 * Whether an assistant message is the note the CLI writes in place of a reply
 * when an API request fails. It says what kind of error in `error`; CLIs that
 * also flag the note itself use `is_api_error_message`. Its text is the
 * service's error, not something Claude said.
 */
function isApiErrorAssistantMessage(message: SDKMessage): boolean {
  if (message.type !== "assistant") {
    return false;
  }
  return (
    typeof message.error === "string" ||
    (message as { readonly is_api_error_message?: unknown }).is_api_error_message === true
  );
}

/**
 * The first error worth showing a user. `[ede_diagnostic]` lines are CLI
 * bookkeeping that Claude's own clients strip before display. A turn the
 * service ended with an API error shows the service's own words, taken from
 * the result or, failing that, from the note that came before it.
 */
function resultDisplayError(
  result: SDKResultMessage,
  apiErrorText: string | undefined,
): string | undefined {
  if (result.subtype === "success") {
    if (!isApiErrorResult(result, apiErrorText !== undefined)) {
      return undefined;
    }
    return (
      boundedApiErrorText(result.result) ??
      apiErrorText ??
      (typeof result.api_error_status === "number"
        ? `Claude's service ended the turn with an error (HTTP ${result.api_error_status}).`
        : "Claude's service ended the turn with an error.")
    );
  }
  return result.errors.find((error) => !error.startsWith("[ede_diagnostic]"));
}

/**
 * Asks Claude Code to write a refused start as a result before it exits.
 * Without it most refusals reach us only as "exited with code 1"; a CLI too
 * old to know the variable ignores it.
 */
const CLAUDE_STARTUP_FAILURE_RESULTS_ENVIRONMENT = { CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1" };

/** The CLI's start-failure text is written for a terminal and can run long. */
const MAX_CLAUDE_START_FAILURE_TEXT = 1_200;

/** Refused starts kept for the next start to recognize; far more than can be waiting at once. */
const MAX_REMEMBERED_UNSTARTED_SESSIONS = 256;

export interface ClaudeStartFailure {
  /** Claude Code's reason code, such as `config_file_invalid`. New ones arrive as text. */
  readonly reason: string;
  /** Claude Code's own words: what is wrong and how to fix it. */
  readonly message: string;
}

/**
 * Why Claude Code refused to start, read from the result it writes before it
 * exits. Undefined for every result that ends a turn Claude ran.
 */
export function claudeStartFailure(result: SDKResultMessage): ClaudeStartFailure | undefined {
  if (result.subtype === "success" || result.startup_failure_reason === undefined) {
    return undefined;
  }
  const text = result.errors
    .map((error) => error.trim())
    .filter((error) => error !== "" && !error.startsWith("[ede_diagnostic]"))
    .join("\n");
  return {
    reason: result.startup_failure_reason,
    message:
      text === ""
        ? "Claude Code could not start."
        : text.length > MAX_CLAUDE_START_FAILURE_TEXT
          ? `${text.slice(0, MAX_CLAUDE_START_FAILURE_TEXT - 1)}…`
          : text,
  };
}

/** A task notice closing what an earlier process left unfinished. */
function closedAtResume(message: SDKTaskNotificationMessage): {
  readonly closedAtResume?: { readonly taskType: string | undefined };
} {
  return message.reason === "unfinished_at_resume"
    ? { closedAtResume: { taskType: nonEmptyString(message.task_type) } }
    : {};
}

/**
 * The refused starts whose fix is signing in again. For `org_signin_ended`
 * Claude Code has already removed the ended sign-in; the fix is a new
 * `claude auth login`, never a logout (that would delete the person's own
 * login and saved MCP sign-ins).
 */
export function claudeStartFailureCategory(reason: string): ProviderFailureCategory | undefined {
  return reason === "gateway_signin_required" ||
    reason === "org_config_refused" ||
    reason === "org_signin_ended"
    ? "auth"
    : undefined;
}

/**
 * Whether a result is the empty one Claude Code writes for a queued subagent
 * report or task notice that was answered by another's model call (reports
 * that wait together share one call since 2.1.321). Nothing ran for it, so
 * it ends no turn: the shared call's own result does. Such a result names
 * what queued it in `origin`; a person's message and Threadlines' own sends
 * never match.
 */
export function isClaudeSharedCallResult(result: SDKResultMessage): boolean {
  return (
    result.subtype === "success" &&
    !result.is_error &&
    result.num_turns === 0 &&
    result.result === "" &&
    result.origin !== undefined &&
    result.origin.kind !== "human"
  );
}

/** Claude's word on the account's limits, from a stream event or a refused request's error note. */
export type ClaudeRateLimitReport = SDKRateLimitInfo & {
  /** The model whose own weekly limit refused the request ("Fable"). Only the error note names it. */
  readonly limitModel?: string | undefined;
};

/**
 * Whether a rate-limit report refuses the plan's ordinary usage for one of its
 * windows (the 5-hour session, a weekly one): rejected, not a shared group
 * spend pool, and not carried on by extra usage the account pays for. Spent
 * extra usage and pooled team caps have no personal plan window to reset.
 */
export function isBlockingClaudeRateLimit(info: SDKRateLimitInfo): boolean {
  return (
    info.status === "rejected" &&
    info.rateLimitType !== undefined &&
    info.rateLimitType !== "overage" &&
    info.limitScope !== "group_pool" &&
    !isClaudeOverageCovering(info)
  );
}

function isClaudeGroupPoolRejection(info: SDKRateLimitInfo): boolean {
  return info.status === "rejected" && info.limitScope === "group_pool";
}

function applyClaudeTurnRateLimitInfo(turnState: ClaudeTurnState, info: SDKRateLimitInfo): void {
  if (isClaudeGroupPoolRejection(info)) {
    turnState.groupPoolRejection = info;
    turnState.usageLimitRejection = undefined;
    turnState.overageCovered = false;
    return;
  }
  if (isBlockingClaudeRateLimit(info)) {
    turnState.usageLimitRejection = info;
    turnState.groupPoolRejection = undefined;
    turnState.overageCovered = false;
    return;
  }
  if (isClaudeOverageCovering(info)) {
    turnState.usageLimitRejection = undefined;
    turnState.groupPoolRejection = undefined;
    turnState.overageCovered = true;
    return;
  }
  if (info.status !== "rejected") {
    turnState.usageLimitRejection = undefined;
    turnState.groupPoolRejection = undefined;
    turnState.overageCovered = false;
  }
}

function withClaudeGroupPoolNote(
  errorMessage: string | undefined,
  groupPoolRejection: SDKRateLimitInfo | undefined,
): string | undefined {
  if (groupPoolRejection === undefined) return errorMessage;
  if (!errorMessage) {
    return "Your team's shared Claude spend pool has been reached.";
  }
  if (/\b(group|team)\b.{0,30}\b(pool|budget|limit|cap|spend)\b/i.test(errorMessage)) {
    return errorMessage;
  }
  return `${errorMessage} (This came from your team's shared spend pool, not your personal limit.)`;
}

/**
 * The rate-limit report the CLI attaches to a refused request's error note.
 * The SDK doesn't declare it, so it is read defensively.
 */
function apiErrorRateLimitInfo(message: SDKMessage): ClaudeRateLimitReport | undefined {
  const params = (message as { readonly api_error_params?: unknown }).api_error_params;
  if (typeof params !== "object" || params === null) return undefined;
  const { rate_limit_info: info, limit_model: limitModel } = params as {
    readonly rate_limit_info?: unknown;
    readonly limit_model?: unknown;
  };
  if (typeof info !== "object" || info === null) return undefined;
  const status = (info as { readonly status?: unknown }).status;
  if (status !== "allowed" && status !== "allowed_warning" && status !== "rejected") {
    return undefined;
  }
  return {
    ...(info as SDKRateLimitInfo),
    ...(typeof limitModel === "string" ? { limitModel } : {}),
  };
}

/**
 * The CLI's usage-limit messages for a plan window that resets ("You've hit
 * your session limit · resets 2:20pm"). Its other usage messages (an org out
 * of funds, a seat without credits, a $0 group limit) don't reset by
 * themselves, so they stay ordinary failures.
 */
const CLAUDE_PLAN_LIMIT_PREFIXES = USAGE_LIMIT_ERROR_PREFIXES.filter(
  (prefix) => prefix === "You've hit your" || prefix === "You've reached your",
);

function isClaudeUsageLimitMessage(text: string | undefined): boolean {
  if (text === undefined) return false;
  const trimmed = text.trim();
  return CLAUDE_PLAN_LIMIT_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/** The limit a report or message names: the 5-hour session or a weekly one. */
function claudeUsageLimitWindow(
  rateLimitType: SDKRateLimitInfo["rateLimitType"],
  text: string | undefined,
): RuntimeUsageLimit["window"] {
  if (rateLimitType === "five_hour") return "session";
  if (rateLimitType !== undefined && rateLimitType.startsWith("seven_day")) return "weekly";
  const lower = text?.toLowerCase() ?? "";
  if (lower.includes("session limit")) return "session";
  if (lower.includes("weekly limit")) return "weekly";
  return undefined;
}

/** The failure category of Claude's API error kinds; `unknown` names none. */
function claudeApiErrorCategory(
  kind: SDKAssistantMessageError | undefined,
): ProviderFailureCategory | undefined {
  switch (kind) {
    case "authentication_failed":
    case "oauth_org_not_allowed":
    case "account_on_hold":
    case "verification_required":
    case "cloud_credential_error":
      return "auth";
    case "billing_error":
    case "rate_limit":
      return "rate_limit";
    case "overloaded":
      return "overloaded";
    case "invalid_request":
      return "validation";
    case "model_not_found":
      return "model_unavailable";
    case "server_error":
      return "server_error";
    case "max_output_tokens":
      return "execution_limit";
    default:
      return undefined;
  }
}

/**
 * Why a Claude turn failed, from the structured parts of its end: the kind of
 * API error the CLI noted, the result's terminal reason and subtype, then the
 * HTTP status of the request that failed.
 */
export function claudeFailureCategory(
  result: SDKResultMessage | undefined,
  apiErrorKind: SDKAssistantMessageError | undefined,
): ProviderFailureCategory | undefined {
  const fromApiError = claudeApiErrorCategory(apiErrorKind);
  if (fromApiError) return fromApiError;
  if (!result) return undefined;
  switch (result.terminal_reason) {
    case "five_hour_line_reached":
      return "rate_limit";
    case "prompt_too_long":
      return "context_length";
    case "max_turns":
    case "budget_exhausted":
    case "structured_output_retry_exhausted":
      return "execution_limit";
    case "image_error":
      return "validation";
    default:
      break;
  }
  if (
    result.subtype === "error_max_turns" ||
    result.subtype === "error_max_budget_usd" ||
    result.subtype === "error_max_structured_output_retries"
  ) {
    return "execution_limit";
  }
  return result.subtype === "success"
    ? httpStatusFailureCategory(result.api_error_status)
    : undefined;
}

function asRuntimeItemId(value: string): RuntimeItemId {
  return RuntimeItemId.make(value);
}

function maxClaudeContextWindowFromModelUsage(
  modelUsage: Record<string, ModelUsage> | undefined,
): number | undefined {
  if (!modelUsage) return undefined;

  let maxContextWindow: number | undefined;
  for (const value of Object.values(modelUsage)) {
    const contextWindow = value.contextWindow;
    maxContextWindow = Math.max(maxContextWindow ?? 0, contextWindow);
  }

  return maxContextWindow;
}

interface ClaudeUsageTotals {
  readonly totalProcessedTokens: number;
  readonly inputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly outputTokens?: number;
  readonly toolUses?: number;
  readonly durationMs?: number;
}

type ClaudeContextUsageReadResult =
  | {
      readonly ok: true;
      readonly value: SDKControlGetContextUsageResponse;
    }
  | {
      readonly ok: false;
      readonly cause: unknown;
    };

function asPositiveFiniteInteger(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.round(value);
}

function readClaudeUsageTotals(value: unknown): ClaudeUsageTotals | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const usage = value as Record<string, unknown>;
  const rawInputTokens =
    typeof usage.input_tokens === "number" && Number.isFinite(usage.input_tokens)
      ? usage.input_tokens
      : 0;
  const cacheCreationInputTokens =
    typeof usage.cache_creation_input_tokens === "number" &&
    Number.isFinite(usage.cache_creation_input_tokens)
      ? usage.cache_creation_input_tokens
      : 0;
  const cachedInputTokens =
    typeof usage.cache_read_input_tokens === "number" &&
    Number.isFinite(usage.cache_read_input_tokens)
      ? usage.cache_read_input_tokens
      : 0;
  const inputTokens = rawInputTokens + cacheCreationInputTokens + cachedInputTokens;
  const outputTokens =
    typeof usage.output_tokens === "number" && Number.isFinite(usage.output_tokens)
      ? usage.output_tokens
      : 0;
  const derivedTotalProcessedTokens = inputTokens + outputTokens;
  const totalProcessedTokens =
    (typeof usage.total_tokens === "number" && Number.isFinite(usage.total_tokens)
      ? usage.total_tokens
      : undefined) ?? (derivedTotalProcessedTokens > 0 ? derivedTotalProcessedTokens : undefined);
  if (totalProcessedTokens === undefined || totalProcessedTokens <= 0) {
    return undefined;
  }

  return {
    totalProcessedTokens: Math.round(totalProcessedTokens),
    ...(inputTokens > 0 ? { inputTokens: Math.round(inputTokens) } : {}),
    ...(cachedInputTokens > 0 ? { cachedInputTokens: Math.round(cachedInputTokens) } : {}),
    ...(outputTokens > 0 ? { outputTokens: Math.round(outputTokens) } : {}),
    ...(typeof usage.tool_uses === "number" && Number.isFinite(usage.tool_uses)
      ? { toolUses: Math.round(usage.tool_uses) }
      : {}),
    ...(typeof usage.duration_ms === "number" && Number.isFinite(usage.duration_ms)
      ? { durationMs: Math.round(usage.duration_ms) }
      : {}),
  };
}

function readClaudeTurnUsageTotals(value: unknown): UsageTokenTotals | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const usage = value as Record<string, unknown>;
  return tokenTotalsFromDisjointInput({
    uncachedInputTokens: usage.input_tokens,
    cachedInputTokens: usage.cache_read_input_tokens,
    cacheCreationTokens: usage.cache_creation_input_tokens,
    outputTokens: usage.output_tokens,
    reasoningTokens: 0,
  });
}

function readClaudeModelUsageEntries(
  modelUsage: Record<string, ModelUsage> | undefined,
): ReadonlyArray<{
  readonly key: string;
  readonly model: string;
  readonly totals: UsageTokenTotals;
}> {
  if (!modelUsage) return [];
  const entries: Array<{
    readonly key: string;
    readonly model: string;
    readonly totals: UsageTokenTotals;
  }> = [];
  for (const [key, raw] of Object.entries(modelUsage)) {
    if (!raw || typeof raw !== "object") continue;
    const record = raw as Record<string, unknown>;
    const hasNumericCounts =
      (typeof record.inputTokens === "number" && Number.isFinite(record.inputTokens)) ||
      (typeof record.cacheReadInputTokens === "number" &&
        Number.isFinite(record.cacheReadInputTokens)) ||
      (typeof record.cacheCreationInputTokens === "number" &&
        Number.isFinite(record.cacheCreationInputTokens)) ||
      (typeof record.outputTokens === "number" && Number.isFinite(record.outputTokens));
    if (!hasNumericCounts) continue;
    const normalized = tokenTotalsFromDisjointInput({
      uncachedInputTokens: record.inputTokens,
      cachedInputTokens: record.cacheReadInputTokens,
      cacheCreationTokens: record.cacheCreationInputTokens,
      outputTokens: record.outputTokens,
      reasoningTokens: record.thinkingTokens,
    });
    const canonicalModel =
      typeof record.canonicalModel === "string" && record.canonicalModel.trim().length > 0
        ? record.canonicalModel.trim()
        : key;
    entries.push({
      key,
      model: canonicalModel,
      totals: normalized ?? {
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
      },
    });
  }
  return entries;
}

function trackResumedSubagentMessageUsage(
  context: ClaudeSessionContext,
  message: Extract<SDKMessage, { readonly type: "assistant" }>,
): void {
  if (context.startedFresh || context.hasSeededModelUsageBaseline) return;
  const rawMessage = message.message as {
    readonly id?: unknown;
    readonly model?: unknown;
    readonly usage?: unknown;
  };
  const totals = readClaudeTurnUsageTotals(rawMessage?.usage);
  if (totals === null) return;
  const dedupeId =
    typeof rawMessage?.id === "string" && rawMessage.id.trim().length > 0
      ? rawMessage.id.trim()
      : String(message.uuid);
  const model =
    typeof rawMessage?.model === "string" && rawMessage.model.trim().length > 0
      ? rawMessage.model.trim()
      : (context.session.model ?? context.currentApiModelId ?? "claude");
  const prev = context.firstResumedTurnSubagentUsage.get(dedupeId);
  const merged: UsageTokenTotals = prev
    ? {
        uncachedInputTokens: Math.max(prev.totals.uncachedInputTokens, totals.uncachedInputTokens),
        cachedInputTokens: Math.max(prev.totals.cachedInputTokens, totals.cachedInputTokens),
        cacheCreationTokens: Math.max(prev.totals.cacheCreationTokens, totals.cacheCreationTokens),
        outputTokens: Math.max(prev.totals.outputTokens, totals.outputTokens),
        reasoningTokens: Math.max(prev.totals.reasoningTokens, totals.reasoningTokens),
      }
    : totals;
  context.firstResumedTurnSubagentUsage.set(dedupeId, { model, totals: merged });
}

function flushResumedSubagentMessageUsage(
  tokenTelemetry: TokenUsageTelemetryShape,
  context: ClaudeSessionContext,
): void {
  if (context.firstResumedTurnSubagentUsage.size === 0) return;
  for (const entry of context.firstResumedTurnSubagentUsage.values()) {
    tokenTelemetry.record({
      provider: PROVIDER,
      model: entry.model,
      totals: entry.totals,
    });
  }
  context.firstResumedTurnSubagentUsage.clear();
}

function advanceFallbackClaudeModelUsageBaseline(
  lastResultModelUsage: Map<string, UsageTokenTotals>,
  fallbackModel: string | undefined,
  turnUsageTotals: UsageTokenTotals,
): void {
  if (lastResultModelUsage.size === 0) return;
  const targetKey =
    fallbackModel !== undefined && lastResultModelUsage.has(fallbackModel)
      ? fallbackModel
      : lastResultModelUsage.size === 1
        ? lastResultModelUsage.keys().next().value
        : undefined;
  if (targetKey === undefined) return;
  const prev = lastResultModelUsage.get(targetKey);
  if (prev === undefined) return;
  lastResultModelUsage.set(targetKey, {
    uncachedInputTokens: prev.uncachedInputTokens + turnUsageTotals.uncachedInputTokens,
    cachedInputTokens: prev.cachedInputTokens + turnUsageTotals.cachedInputTokens,
    cacheCreationTokens: prev.cacheCreationTokens + turnUsageTotals.cacheCreationTokens,
    outputTokens: prev.outputTokens + turnUsageTotals.outputTokens,
    reasoningTokens: prev.reasoningTokens + turnUsageTotals.reasoningTokens,
  });
}

function recordClaudeResultTokenUsage(
  tokenTelemetry: TokenUsageTelemetryShape,
  context: ClaudeSessionContext,
  result: SDKResultMessage,
): void {
  const modelEntries = readClaudeModelUsageEntries(result.modelUsage);
  const turnUsageTotals = readClaudeTurnUsageTotals(result.usage);
  const fallbackModel = context.session.model ?? context.currentApiModelId;
  if (modelEntries.length > 0) {
    if (!context.hasSeededModelUsageBaseline && !context.startedFresh) {
      // On a resumed or forked session, the first result's `modelUsage` already
      // carries totals from earlier turns in the transcript. Seed the baseline
      // from it, record per-turn `result.usage` for the main loop, and flush
      // any subagent/sidechain assistant usage observed during this first turn.
      for (const entry of modelEntries) {
        context.lastResultModelUsage.set(entry.key, entry.totals);
      }
      context.hasSeededModelUsageBaseline = true;
      if (turnUsageTotals !== null) {
        tokenTelemetry.record({
          provider: PROVIDER,
          model: fallbackModel,
          totals: turnUsageTotals,
        });
      }
      flushResumedSubagentMessageUsage(tokenTelemetry, context);
      return;
    }
    context.firstResumedTurnSubagentUsage.clear();
    const seenKeys = new Set<string>();
    for (const entry of modelEntries) {
      seenKeys.add(entry.key);
      const prev = context.lastResultModelUsage.get(entry.key);
      const reset =
        prev !== undefined &&
        (entry.totals.uncachedInputTokens < prev.uncachedInputTokens ||
          entry.totals.cachedInputTokens < prev.cachedInputTokens ||
          entry.totals.cacheCreationTokens < prev.cacheCreationTokens ||
          entry.totals.outputTokens < prev.outputTokens);
      const delta =
        prev === undefined || reset
          ? entry.totals
          : tokenTotalsFromDisjointInput({
              uncachedInputTokens: entry.totals.uncachedInputTokens - prev.uncachedInputTokens,
              cachedInputTokens: entry.totals.cachedInputTokens - prev.cachedInputTokens,
              cacheCreationTokens: entry.totals.cacheCreationTokens - prev.cacheCreationTokens,
              outputTokens: entry.totals.outputTokens - prev.outputTokens,
              reasoningTokens: Math.max(0, entry.totals.reasoningTokens - prev.reasoningTokens),
            });
      context.lastResultModelUsage.set(entry.key, entry.totals);
      if (delta !== null) {
        tokenTelemetry.record({
          provider: PROVIDER,
          model: entry.model,
          totals: delta,
        });
      }
    }
    // If `/clear` removed a model from `modelUsage`, drop its stale baseline.
    for (const key of context.lastResultModelUsage.keys()) {
      if (!seenKeys.has(key)) {
        context.lastResultModelUsage.delete(key);
      }
    }
    context.hasSeededModelUsageBaseline = true;
    return;
  }

  // No `modelUsage` on this result: record per-turn `result.usage`, keep
  // `hasSeededModelUsageBaseline` unchanged (so a later `modelUsage` on a
  // resumed session still seeds instead of counting old transcript history),
  // and advance any existing cumulative baseline so the next `modelUsage` delta
  // does not double-count this fallback turn.
  if (turnUsageTotals !== null) {
    tokenTelemetry.record({
      provider: PROVIDER,
      model: fallbackModel,
      totals: turnUsageTotals,
    });
    advanceFallbackClaudeModelUsageBaseline(
      context.lastResultModelUsage,
      fallbackModel,
      turnUsageTotals,
    );
  }
  if (!context.startedFresh && !context.hasSeededModelUsageBaseline) {
    flushResumedSubagentMessageUsage(tokenTelemetry, context);
  }
}

/**
 * What a context row is. Claude Code says so in `kind`; older versions leave it
 * out, so their rows are told apart by name. They mark deferred rows with
 * `isDeferred`, but have also been seen tagging the name ("MCP tools (deferred)").
 */
function claudeContextCategoryKind(
  category: SDKControlGetContextUsageResponse["categories"][number],
): "used" | "free" | "buffer" | "deferred" {
  const name = category.name.trim().toLowerCase();
  if (category.isDeferred === true || name.endsWith("(deferred)")) return "deferred";
  const kind: string | undefined = category.kind;
  if (kind === "used" || kind === "free" || kind === "buffer" || kind === "deferred") return kind;
  if (name === "free space") return "free";
  return name === "autocompact buffer" || name === "compact buffer" ? "buffer" : "used";
}

/** Keeps the SDK's category order so snapshot equality stays a cheap
 *  element-wise compare; the client sorts for display and colors by name. */
function normalizeClaudeContextCategories(
  value: SDKControlGetContextUsageResponse["categories"] | undefined,
): ThreadTokenUsageSnapshot["contextCategories"] {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const categories = value.flatMap((category) => {
    const name = typeof category?.name === "string" ? category.name.trim() : "";
    const tokens = asPositiveFiniteInteger(category?.tokens);
    if (name.length === 0 || tokens === undefined) {
      return [];
    }
    const kind = claudeContextCategoryKind(category);
    // The client works out free space from the window and the other rows, so the
    // SDK's own free row would count it twice. Deferred categories (tool schemas not yet loaded) are excluded from the
    // SDK's own used-token total, so listing them would make the breakdown sum
    // past the reported usage.
    if (kind === "free" || kind === "deferred") {
      return [];
    }
    return [
      {
        name,
        tokens,
        ...(category.id ? { id: category.id } : {}),
        ...(kind === "buffer" ? { reserved: true } : {}),
      },
    ];
  });

  return categories.length > 0 ? categories : undefined;
}

function normalizeClaudeContextUsage(
  value: SDKControlGetContextUsageResponse | undefined,
): ThreadTokenUsageSnapshot | undefined {
  if (!value) {
    return undefined;
  }

  const usedTokens = asPositiveFiniteInteger(value.totalTokens);
  if (usedTokens === undefined) {
    return undefined;
  }

  const maxTokens =
    asPositiveFiniteInteger(value.maxTokens) ?? asPositiveFiniteInteger(value.rawMaxTokens);
  const contextCategories = normalizeClaudeContextCategories(value.categories);
  // A fully initialized Claude session always reports at least a system-prompt
  // and messages category. A response without any is a partially started
  // process (e.g. queried during session resume) whose token estimate would
  // replace the last known rich snapshot with a bare one — treat it as
  // unavailable and let the caller fall back instead.
  if (contextCategories === undefined) {
    return undefined;
  }

  return {
    usedTokens,
    lastUsedTokens: usedTokens,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    contextCategories,
    compactsAutomatically: value.isAutoCompactEnabled,
  };
}

/** Scalar keys only: `contextCategories` is an array, so it needs the
 *  element-wise comparison below instead of an identity check. */
const THREAD_TOKEN_USAGE_SNAPSHOT_KEYS = [
  "usedTokens",
  "totalProcessedTokens",
  "maxTokens",
  "inputTokens",
  "cachedInputTokens",
  "outputTokens",
  "reasoningOutputTokens",
  "lastUsedTokens",
  "lastInputTokens",
  "lastCachedInputTokens",
  "lastOutputTokens",
  "lastReasoningOutputTokens",
  "toolUses",
  "durationMs",
  "compactsAutomatically",
] as const satisfies ReadonlyArray<keyof ThreadTokenUsageSnapshot>;

function areClaudeContextCategoriesEqual(
  left: ThreadTokenUsageSnapshot["contextCategories"],
  right: ThreadTokenUsageSnapshot["contextCategories"],
): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  if (left.length !== right.length) {
    return false;
  }
  return left.every((category, index) => {
    const other = right[index];
    return other !== undefined && category.name === other.name && category.tokens === other.tokens;
  });
}

function areThreadTokenUsageSnapshotsEqual(
  left: ThreadTokenUsageSnapshot | undefined,
  right: ThreadTokenUsageSnapshot | undefined,
): boolean {
  if (!left || !right) {
    return false;
  }
  return (
    THREAD_TOKEN_USAGE_SNAPSHOT_KEYS.every((key) => left[key] === right[key]) &&
    areClaudeContextCategoriesEqual(left.contextCategories, right.contextCategories)
  );
}

function normalizeClaudeCompactBoundaryUsage(
  value: SDKMessage,
  lastKnownUsage: ThreadTokenUsageSnapshot | undefined,
  lastKnownContextWindow: number | undefined,
): ThreadTokenUsageSnapshot | undefined {
  if (sdkMessageSubtype(value) !== "compact_boundary") {
    return undefined;
  }

  const metadata =
    value && typeof value === "object"
      ? (value as { readonly compact_metadata?: unknown }).compact_metadata
      : undefined;
  if (!metadata || typeof metadata !== "object") {
    return undefined;
  }

  const postTokens = asPositiveFiniteInteger(
    (metadata as { readonly post_tokens?: unknown }).post_tokens,
  );
  if (postTokens === undefined) {
    return undefined;
  }

  const maxTokens = lastKnownUsage?.maxTokens ?? lastKnownContextWindow;
  return {
    usedTokens: postTokens,
    lastUsedTokens: postTokens,
    ...(maxTokens !== undefined && Number.isFinite(maxTokens) && maxTokens > 0
      ? { maxTokens: Math.round(maxTokens) }
      : {}),
    ...(lastKnownUsage?.compactsAutomatically !== undefined
      ? { compactsAutomatically: lastKnownUsage.compactsAutomatically }
      : {}),
  };
}

function mergeClaudeProcessedUsageTotals(
  usage: ThreadTokenUsageSnapshot,
  totals: ClaudeUsageTotals | undefined,
): ThreadTokenUsageSnapshot {
  if (!totals) {
    return usage;
  }

  return {
    ...usage,
    ...(totals.totalProcessedTokens > usage.usedTokens
      ? { totalProcessedTokens: totals.totalProcessedTokens }
      : {}),
    ...(totals.inputTokens !== undefined ? { inputTokens: totals.inputTokens } : {}),
    ...(totals.cachedInputTokens !== undefined
      ? { cachedInputTokens: totals.cachedInputTokens }
      : {}),
    ...(totals.outputTokens !== undefined ? { outputTokens: totals.outputTokens } : {}),
    ...(totals.inputTokens !== undefined ? { lastInputTokens: totals.inputTokens } : {}),
    ...(totals.cachedInputTokens !== undefined
      ? { lastCachedInputTokens: totals.cachedInputTokens }
      : {}),
    ...(totals.outputTokens !== undefined ? { lastOutputTokens: totals.outputTokens } : {}),
    ...(totals.toolUses !== undefined ? { toolUses: totals.toolUses } : {}),
    ...(totals.durationMs !== undefined ? { durationMs: totals.durationMs } : {}),
  };
}

function normalizeClaudeThinkingTokens(value: unknown): number | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const estimatedTokens = record.estimated_tokens;
  if (typeof estimatedTokens !== "number" || !Number.isFinite(estimatedTokens)) {
    return undefined;
  }

  return Math.max(0, Math.round(estimatedTokens));
}

function applyClaudeThinkingTokenUsage(
  usage: ThreadTokenUsageSnapshot | undefined,
  turnState: ClaudeTurnState | undefined,
): ThreadTokenUsageSnapshot | undefined {
  if (!usage || turnState?.thinkingTokensEstimate === undefined) {
    return usage;
  }

  const reasoningOutputTokens = Math.max(
    usage.reasoningOutputTokens ?? 0,
    turnState.thinkingTokensEstimate,
  );
  if (reasoningOutputTokens <= 0) {
    return usage;
  }

  return {
    ...usage,
    reasoningOutputTokens,
    lastReasoningOutputTokens: Math.max(
      usage.lastReasoningOutputTokens ?? 0,
      reasoningOutputTokens,
    ),
  };
}

function asCanonicalTurnId(value: TurnId): TurnId {
  return value;
}

function asRuntimeRequestId(value: ApprovalRequestId): RuntimeRequestId {
  return RuntimeRequestId.make(value);
}

function readClaudeResumeState(resumeCursor: unknown): ClaudeResumeState | undefined {
  if (!resumeCursor || typeof resumeCursor !== "object") {
    return undefined;
  }
  const cursor = resumeCursor as {
    threadId?: unknown;
    resume?: unknown;
    sessionId?: unknown;
    resumeSessionAt?: unknown;
    turnCount?: unknown;
    codeMode?: unknown;
  };

  const threadIdCandidate = typeof cursor.threadId === "string" ? cursor.threadId : undefined;
  const threadId =
    threadIdCandidate && !isSyntheticClaudeThreadId(threadIdCandidate)
      ? ThreadId.make(threadIdCandidate)
      : undefined;
  const resumeCandidate =
    typeof cursor.resume === "string"
      ? cursor.resume
      : typeof cursor.sessionId === "string"
        ? cursor.sessionId
        : undefined;
  const resume = resumeCandidate && isUuid(resumeCandidate) ? resumeCandidate : undefined;
  const resumeSessionAt =
    typeof cursor.resumeSessionAt === "string" ? cursor.resumeSessionAt : undefined;
  const turnCountValue = typeof cursor.turnCount === "number" ? cursor.turnCount : undefined;

  return {
    ...(threadId ? { threadId } : {}),
    ...(resume ? { resume } : {}),
    ...(resumeSessionAt ? { resumeSessionAt } : {}),
    ...(turnCountValue !== undefined && Number.isInteger(turnCountValue) && turnCountValue >= 0
      ? { turnCount: turnCountValue }
      : {}),
    ...(cursor.codeMode === true ? { codeMode: true } : {}),
  };
}

function classifyToolItemType(toolName: string): CanonicalItemType {
  const normalized = toolName.toLowerCase();
  // MCP tools first: an MCP tool named e.g. `mcp__fs__write_file` must not
  // fall into the file-change keyword bucket below.
  if (normalized.startsWith("mcp__") || normalized.includes("mcp")) {
    return "mcp_tool_call";
  }
  // TodoWrite is a planning surface, not a workspace file change, despite
  // the "write" in its name.
  if (isTodoTool(normalized)) {
    return "dynamic_tool_call";
  }
  // Task tracker tools are a planning surface too; "TaskCreate" must not
  // fall into the file-change "create" keyword bucket below.
  if (taskTrackerToolKind(normalized) !== undefined) {
    return "dynamic_tool_call";
  }
  // Check-back tools schedule Claude's own return; "CronCreate" and
  // "CronDelete" must not fall into the "create"/"delete" keywords either.
  if (isClaudeCheckBackTool(toolName)) {
    return "dynamic_tool_call";
  }
  if (normalized.includes("agent")) {
    return "collab_agent_tool_call";
  }
  if (
    normalized === "task" ||
    normalized === "agent" ||
    normalized.includes("subagent") ||
    normalized.includes("sub-agent")
  ) {
    return "collab_agent_tool_call";
  }
  if (
    normalized.includes("bash") ||
    normalized.includes("command") ||
    normalized.includes("shell") ||
    normalized.includes("terminal")
  ) {
    return "command_execution";
  }
  if (
    normalized.includes("edit") ||
    normalized.includes("write") ||
    normalized.includes("file") ||
    normalized.includes("patch") ||
    normalized.includes("replace") ||
    normalized.includes("create") ||
    normalized.includes("delete")
  ) {
    return "file_change";
  }
  if (normalized.includes("websearch") || normalized.includes("web search")) {
    return "web_search";
  }
  if (normalized.includes("image")) {
    return "image_view";
  }
  return "dynamic_tool_call";
}

function isReadOnlyToolName(toolName: string): boolean {
  const normalized = toolName.toLowerCase();
  return (
    normalized === "read" ||
    normalized.includes("read file") ||
    normalized.includes("view") ||
    normalized.includes("grep") ||
    normalized.includes("glob") ||
    normalized.includes("search")
  );
}

function classifyRequestType(toolName: string): CanonicalRequestType {
  if (isReadOnlyToolName(toolName)) {
    return "file_read_approval";
  }
  const itemType = classifyToolItemType(toolName);
  return itemType === "command_execution"
    ? "command_execution_approval"
    : itemType === "file_change"
      ? "file_change_approval"
      : "dynamic_tool_call";
}

function isTodoTool(toolName: string): boolean {
  return toolName.toLowerCase().includes("todowrite");
}

type PlanStep = {
  step: string;
  status: "pending" | "inProgress" | "completed";
};

function extractPlanStepsFromTodoInput(input: Record<string, unknown>): PlanStep[] | null {
  // TodoWrite format: { todos: [{ content, status, activeForm? }] }
  const todos = input.todos;
  if (!Array.isArray(todos) || todos.length === 0) {
    return null;
  }
  return todos
    .filter((t): t is Record<string, unknown> => t !== null && typeof t === "object")
    .map((todo) => ({
      step:
        typeof todo.content === "string" && todo.content.trim().length > 0
          ? todo.content.trim()
          : "Task",
      status:
        todo.status === "completed"
          ? "completed"
          : todo.status === "in_progress"
            ? "inProgress"
            : "pending",
    }));
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** When the model mis-closes the subject parameter of a task tool call
 *  (`</subject>` instead of `</parameter>`), Claude Code's lenient tool-call
 *  parser folds the following parameters into the subject string, so the whole
 *  description lands in the plan step. Cut a stray closing tag that is followed
 *  by another parameter or by the end of the string. */
const LEAKED_PARAMETER_TAIL_PATTERN = /<\/[\w-]+>\s*(?:<parameter\b[\s\S]*)?$/;

function taskSubject(value: unknown): string | undefined {
  const subject = nonEmptyString(value);
  return subject ? nonEmptyString(subject.replace(LEAKED_PARAMETER_TAIL_PATTERN, "")) : undefined;
}

type PlanTrackerTask = {
  readonly subject: string;
  readonly status: "pending" | "inProgress" | "completed";
};

type TaskTrackerToolKind = "create" | "update" | "get" | "list";

/** Newer Claude Code builds track plans with the incremental task tools
 *  (TaskCreate/TaskUpdate/TaskGet/TaskList) instead of TodoWrite; both must
 *  drive the same plan UI. */
function taskTrackerToolKind(toolName: string): TaskTrackerToolKind | undefined {
  switch (toolName.toLowerCase()) {
    case "taskcreate":
      return "create";
    case "taskupdate":
      return "update";
    case "taskget":
      return "get";
    case "tasklist":
      return "list";
    default:
      return undefined;
  }
}

function planTrackerStatus(value: unknown): PlanTrackerTask["status"] | undefined {
  switch (value) {
    case "pending":
      return "pending";
    case "in_progress":
      return "inProgress";
    case "completed":
      return "completed";
    default:
      return undefined;
  }
}

function planStepsFromPlanTracker(planTracker: ReadonlyMap<string, PlanTrackerTask>): PlanStep[] {
  return [...planTracker.values()].map((task) => ({
    step: task.subject,
    status: task.status,
  }));
}

/** TaskCreate inputs carry no task id; the id only arrives in the tool
 *  result, so fresh tasks are keyed provisionally by tool_use id until the
 *  result rebinds them. */
const PROVISIONAL_PLAN_TASK_KEY_PREFIX = "toolUse:";

function applyPlanTrackerToolInput(
  planTracker: Map<string, PlanTrackerTask>,
  kind: TaskTrackerToolKind,
  toolUseId: string,
  input: Record<string, unknown>,
): boolean {
  if (kind === "create") {
    const key = `${PROVISIONAL_PLAN_TASK_KEY_PREFIX}${toolUseId}`;
    const subject = taskSubject(input.subject) ?? "Task";
    const existing = planTracker.get(key);
    if (existing?.subject === subject) {
      return false;
    }
    planTracker.set(key, { subject, status: existing?.status ?? "pending" });
    return true;
  }
  if (kind !== "update") {
    return false;
  }
  const taskId = nonEmptyString(input.taskId);
  if (!taskId) {
    return false;
  }
  if (input.status === "deleted") {
    return planTracker.delete(taskId);
  }
  const status = planTrackerStatus(input.status);
  const subject = taskSubject(input.subject);
  const existing = planTracker.get(taskId);
  if (!existing) {
    // Updates can reference tasks created before this process attached
    // (resumed session); render a placeholder so progress still shows until
    // a TaskList result resyncs the real subjects.
    planTracker.set(taskId, {
      subject: subject ?? `Task #${taskId}`,
      status: status ?? "pending",
    });
    return true;
  }
  const next = { subject: subject ?? existing.subject, status: status ?? existing.status };
  if (next.subject === existing.subject && next.status === existing.status) {
    return false;
  }
  planTracker.set(taskId, next);
  return true;
}

const TASK_CREATE_RESULT_PATTERN = /^Task #(\S+) created successfully(?::\s*(.*))?$/;
const TASK_LIST_RESULT_LINE_PATTERN = /^#(\S+) \[(pending|in_progress|completed)\] (.+)$/;

function applyPlanTrackerToolResult(
  planTracker: Map<string, PlanTrackerTask>,
  kind: TaskTrackerToolKind,
  toolUseId: string,
  result: { readonly text: string; readonly isError: boolean },
): boolean {
  if (kind === "create") {
    const provisionalKey = `${PROVISIONAL_PLAN_TASK_KEY_PREFIX}${toolUseId}`;
    if (result.isError) {
      return planTracker.delete(provisionalKey);
    }
    const match = TASK_CREATE_RESULT_PATTERN.exec(result.text.trim().split("\n")[0] ?? "");
    const taskId = match?.[1];
    if (!taskId) {
      return false;
    }
    const provisional = planTracker.get(provisionalKey);
    if (!provisional) {
      // Input was never observed (e.g. replayed history): insert from the result.
      if (planTracker.has(taskId)) {
        return false;
      }
      planTracker.set(taskId, {
        subject: taskSubject(match?.[2]) ?? `Task #${taskId}`,
        status: "pending",
      });
      return true;
    }
    // Re-key provisional → real id, preserving creation order. The rendered
    // plan is unchanged, so no emission is needed.
    const rebuilt = [...planTracker.entries()].map(
      ([key, task]) => [key === provisionalKey ? taskId : key, task] as const,
    );
    planTracker.clear();
    for (const [key, task] of rebuilt) {
      planTracker.set(key, task);
    }
    return false;
  }
  if (kind !== "list" || result.isError) {
    return false;
  }
  const parsed: Array<readonly [string, PlanTrackerTask]> = [];
  for (const line of result.text.split("\n")) {
    const match = TASK_LIST_RESULT_LINE_PATTERN.exec(line.trim());
    if (!match) {
      continue;
    }
    parsed.push([
      match[1] as string,
      {
        subject: taskSubject(match[3]) ?? `Task #${match[1]}`,
        status: planTrackerStatus(match[2]) ?? "pending",
      },
    ]);
  }
  if (parsed.length === 0) {
    return false;
  }
  // TaskList output is the authoritative snapshot: resync the local mirror.
  planTracker.clear();
  for (const [key, task] of parsed) {
    planTracker.set(key, task);
  }
  return true;
}

function normalizeClaudeTaskStatus(value: unknown): ClaudeTaskStatus | undefined {
  switch (value) {
    case "pending":
    case "running":
    case "completed":
    case "failed":
    case "killed":
    case "paused":
      return value;
    default:
      return undefined;
  }
}

/**
 * The Stop the CLI expects us to offer for a task (perTaskStopAffordance),
 * stated on every task edge so a long-lived task keeps it after its start
 * leaves the recent activity window. Housekeeping tasks get none.
 */
function stoppableTaskFlag(
  context: { readonly query: { readonly stopTask?: unknown } },
  ambient: boolean | undefined,
): { readonly stoppable?: true } {
  return ambient !== true && context.query.stopTask !== undefined ? { stoppable: true } : {};
}

function launchingToolUse(toolUseId: string | undefined): { readonly toolUseId?: string } {
  return toolUseId !== undefined && toolUseId.trim().length > 0 ? { toolUseId } : {};
}

function completedTaskStatusFromClaudeStatus(
  status: ClaudeTaskStatus | undefined,
): "completed" | "failed" | "stopped" | undefined {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "killed":
      return "stopped";
    default:
      return undefined;
  }
}

function isClaudeAgentTaskType(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "local_agent" || normalized === "remote_agent";
}

/** What a background task is, for saying what the thread waits on. A `codex
 *  exec` run is a shell command to the SDK but another agent to the user; an
 *  agent team's teammate is an agent too. */
function claudeBackgroundTaskKind(
  taskType: string | undefined,
  isCodexExecRun: boolean,
): OrchestrationBackgroundTaskKind {
  const normalized = taskType?.trim().toLowerCase();
  if (isCodexExecRun || isClaudeAgentTaskType(taskType) || normalized === "in_process_teammate") {
    return "agent";
  }
  if (normalized === "local_workflow") return "workflow";
  if (isClaudeCommandTaskType(taskType)) return "command";
  return "other";
}

function describeClaudeTaskStatus(status: ClaudeTaskStatus | undefined): string {
  switch (status) {
    case "pending":
      return "Task pending";
    case "paused":
      return "Task paused";
    case "running":
      return "Task running";
    case "completed":
      return "Task completed";
    case "failed":
      return "Task failed";
    case "killed":
      return "Task stopped";
    default:
      return "Task updated";
  }
}

/** Strips the workspace root from absolute paths so activity rows read
 *  `apps/web/src/...` instead of `C:\Users\...`. Comparison is
 *  case-insensitive to cover Windows paths. */
function relativizePathForDisplay(value: string, cwd: string | undefined): string {
  if (!cwd) {
    return value;
  }
  const normalizedValue = value.replaceAll("\\", "/");
  const normalizedCwd = cwd.replaceAll("\\", "/").replace(/\/+$/, "");
  if (
    normalizedCwd.length > 0 &&
    normalizedValue.toLowerCase().startsWith(`${normalizedCwd.toLowerCase()}/`)
  ) {
    return normalizedValue.slice(normalizedCwd.length + 1);
  }
  return value;
}

function isMcpToolName(toolName: string): boolean {
  return toolName.toLowerCase().startsWith("mcp__");
}

/** `mcp__linear__create_issue` → `linear · create_issue`. */
function formatMcpToolDisplayName(toolName: string): string {
  const segments = toolName.split("__").filter((segment) => segment.length > 0);
  if (segments.length >= 3 && segments[0]?.toLowerCase() === "mcp") {
    return `${segments[1]} · ${segments.slice(2).join("__")}`;
  }
  return toolName;
}

function summarizeTodoInput(input: Record<string, unknown>): string | undefined {
  const steps = extractPlanStepsFromTodoInput(input);
  if (!steps || steps.length === 0) {
    return undefined;
  }
  const active = steps.find((step) => step.status === "inProgress");
  const completed = steps.filter((step) => step.status === "completed").length;
  const progress = `${completed}/${steps.length}`;
  return active ? `${progress} · ${active.step}` : `${progress} done`;
}

/** Compact `key=value` preview for tools without a dedicated summary. */
function summarizeGenericToolArguments(input: Record<string, unknown>): string | undefined {
  const parts: string[] = [];
  for (const key of [
    // The agent a room tool talks to, which the conversation names.
    "agent",
    "url",
    "uri",
    "path",
    "file_path",
    "filePath",
    "query",
    "pattern",
    "command",
    "skill",
    "name",
    "id",
    "task_id",
    "shell_id",
    "description",
    "prompt",
    "text",
  ]) {
    const value = input[key];
    if (typeof value !== "string" || value.trim().length === 0) {
      continue;
    }
    const compact = value.trim().replace(/\s+/gu, " ");
    parts.push(`${key}=${compact.length > 64 ? `${compact.slice(0, 63)}…` : compact}`);
    if (parts.length >= 2) {
      break;
    }
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function summarizeToolRequest(
  toolName: string,
  input: Record<string, unknown>,
  options?: {
    readonly cwd?: string | undefined;
    /** For an approval, where a cut command could hide what it does. */
    readonly wholeCommand?: boolean;
  },
): string {
  const cwd = options?.cwd;
  const text = nonEmptyString;
  const displayPath = (value: unknown): string | undefined => {
    const trimmed = text(value);
    return trimmed ? relativizePathForDisplay(trimmed, cwd) : undefined;
  };

  const itemType = classifyToolItemType(toolName);
  const command = text(input.command ?? input.cmd);
  if (command && itemType === "command_execution") {
    return options?.wholeCommand ? command : command.slice(0, 400);
  }

  switch (toolName.toLowerCase()) {
    case "read":
    case "edit":
    case "write": {
      const path = displayPath(input.file_path ?? input.filePath ?? input.path);
      if (path) {
        return path;
      }
      break;
    }
    case "workflow": {
      // Named from the script's own header, never by printing the script.
      const meta = typeof input.script === "string" ? parseWorkflowScriptMeta(input.script) : null;
      const name = meta?.name ?? text(input.name);
      if (name) {
        return `Workflow: ${humanizeWorkflowName(name)}`;
      }
      const scriptPath = displayPath(input.scriptPath);
      return scriptPath ? `Workflow: ${scriptPath}` : "Workflow";
    }
    case "notebookedit": {
      const path = displayPath(input.notebook_path);
      if (path) {
        return path;
      }
      break;
    }
    case "glob":
    case "grep": {
      const pattern = text(input.pattern);
      const scope = displayPath(input.path) ?? text(input.glob);
      if (pattern) {
        return scope ? `${pattern} in ${scope}` : pattern;
      }
      break;
    }
    case "webfetch": {
      const url = text(input.url);
      if (url) {
        return url;
      }
      break;
    }
    case "websearch":
    case "toolsearch": {
      const query = text(input.query);
      if (query) {
        return query;
      }
      break;
    }
    case "skill": {
      const skill = text(input.skill);
      const args = text(input.args);
      if (skill) {
        return args ? `${skill}: ${args.slice(0, 200)}` : skill;
      }
      break;
    }
    case "todowrite": {
      const todoSummary = summarizeTodoInput(input);
      if (todoSummary) {
        return todoSummary;
      }
      break;
    }
    case "taskcreate": {
      const subject = taskSubject(input.subject);
      if (subject) {
        return `Add task: ${subject.slice(0, 200)}`;
      }
      break;
    }
    case "taskupdate": {
      const taskId = text(input.taskId);
      if (taskId) {
        if (input.status === "deleted") {
          return `Task #${taskId} removed`;
        }
        const status = planTrackerStatus(input.status);
        if (status === "completed") {
          return `Task #${taskId} completed`;
        }
        if (status === "inProgress") {
          return `Task #${taskId} started`;
        }
        const subject = taskSubject(input.subject);
        if (subject) {
          return `Task #${taskId}: ${subject.slice(0, 200)}`;
        }
        return `Task #${taskId} updated`;
      }
      break;
    }
    case "taskget": {
      const taskId = text(input.taskId);
      if (taskId) {
        return `Task #${taskId}`;
      }
      break;
    }
    case "tasklist":
      return "Task list";
    case "askuserquestion": {
      const questions = Array.isArray(input.questions) ? input.questions : [];
      const first = questions[0];
      const question =
        first && typeof first === "object"
          ? text((first as Record<string, unknown>).question)
          : undefined;
      if (question) {
        return question.slice(0, 200);
      }
      break;
    }
    case "exitplanmode":
      // The `ExitPlanMode:` prefix is load-bearing: the web client filters
      // these rows out of the work log by matching it.
      return "ExitPlanMode: plan proposed";
    default:
      break;
  }

  // For agent/subagent tools, prefer human-readable description or prompt over raw JSON
  if (itemType === "collab_agent_tool_call") {
    const description =
      typeof input.description === "string" ? input.description.trim() : undefined;
    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : undefined;
    const subagentType =
      typeof input.subagent_type === "string" ? input.subagent_type.trim() : undefined;
    const label = description || (prompt ? prompt.slice(0, 200) : undefined);
    if (label) {
      return subagentType ? `${subagentType}: ${label}` : label;
    }
  }

  if (isMcpToolName(toolName)) {
    const displayName = formatMcpToolDisplayName(toolName);
    const argumentSummary = summarizeGenericToolArguments(input);
    return argumentSummary ? `${displayName}: ${argumentSummary}` : displayName;
  }

  const argumentSummary = summarizeGenericToolArguments(input);
  if (argumentSummary) {
    return `${toolName}: ${argumentSummary}`;
  }

  if (Object.keys(input).length === 0) {
    return toolName;
  }

  const serialized = encodeJsonStringForDiagnostics(input) ?? "[unserializable input]";
  if (serialized.length <= 200) {
    return `${toolName}: ${serialized}`;
  }
  return `${toolName}: ${serialized.slice(0, 197)}...`;
}

function titleForTool(itemType: CanonicalItemType): string {
  switch (itemType) {
    case "command_execution":
      return "Command run";
    case "file_change":
      return "File change";
    case "mcp_tool_call":
      return "MCP tool call";
    case "collab_agent_tool_call":
      return "Subagent task";
    case "web_search":
      return "Web search";
    case "image_view":
      return "Image view";
    case "dynamic_tool_call":
      return "Tool call";
    default:
      return "Item";
  }
}

/** Friendly titles for Claude Code's built-in tools; the generic item-type
 *  title is only a fallback. The web client keys row headings off these
 *  (e.g. "Read file" renders as "Read <basename>"). */
function titleForToolName(toolName: string, itemType: CanonicalItemType): string {
  switch (toolName.toLowerCase()) {
    case "read":
      return "Read file";
    case "glob":
    case "grep":
      return "Search";
    case "toolsearch":
      return "Tool search";
    case "webfetch":
      return "Web fetch";
    case "todowrite":
      return "Update todos";
    case "taskcreate":
    case "taskupdate":
      return "Update tasks";
    case "taskget":
    case "tasklist":
      return "Tasks";
    case "skill":
      return "Skill";
    case "artifact":
    case "artifactcomments":
    case "artifactdata":
      return "Artifact";
    case "askuserquestion":
      return "Question";
    case "workflow":
      return "Workflow";
    case "enterplanmode":
    case "exitplanmode":
      return "Plan";
    default:
      return titleForTool(itemType);
  }
}

/** Renders an SDK `api_retry` system message as a short status line, e.g.
 *  "Claude API rate limited, retrying in 4s (attempt 2/10)". */
function describeApiRetry(message: SDKAPIRetryMessage): string {
  const { error_status: status, usage_limit: limit } = message;
  const seconds = Math.max(1, Math.round(message.retry_delay_ms / 1000));
  const delay = Number.isFinite(seconds) ? ` in ${Duration.format(Duration.seconds(seconds))}` : "";
  const attempts =
    Number.isFinite(message.attempt) && Number.isFinite(message.max_retries)
      ? ` (attempt ${message.attempt}/${message.max_retries})`
      : "";
  if (limit) {
    const name =
      limit.rate_limit_type
        ?.replace(/^five_hour/, "5-hour")
        .replace(/^seven_day/, "weekly")
        .replace("_opus", " Opus")
        .replace("_sonnet", " Sonnet")
        .replaceAll("_", " ") || "usage";
    const reset = new Date(limit.resets_at * 1000);
    const when = Number.isFinite(reset.getTime()) ? ` It resets at ${reset.toUTCString()}.` : "";
    return `Claude reached its ${name} limit.${when} Claude will retry${delay}${attempts}.`;
  }
  if (typeof status !== "number") return noConnectionRetryMessage("Claude", `${delay}${attempts}`);
  const reason =
    status === 429
      ? "Claude API rate limited"
      : status === 529
        ? "Claude API overloaded"
        : `Claude API error ${status}`;
  return `${reason}, retrying${delay}${attempts}`;
}

/**
 * Derives per-file +/- counts from a PostToolUse hook payload for the
 * built-in file tools. `structuredPatch` is the exact diff of the single
 * edit; `gitDiff` (working-tree relative) is only a fallback.
 */
function fileChangeStatFromHookInput(hookInput: unknown): FileChangeStat | null {
  if (!hookInput || typeof hookInput !== "object") {
    return null;
  }
  const record = hookInput as Record<string, unknown>;
  if (record.hook_event_name !== "PostToolUse") {
    return null;
  }
  const response =
    record.tool_response && typeof record.tool_response === "object"
      ? (record.tool_response as Record<string, unknown>)
      : null;
  if (!response) {
    return null;
  }
  const toolInput =
    record.tool_input && typeof record.tool_input === "object"
      ? (record.tool_input as Record<string, unknown>)
      : {};

  const pathCandidates = [
    response.filePath,
    response.notebook_path,
    toolInput.file_path,
    toolInput.notebook_path,
  ];
  const path = pathCandidates.find(
    (candidate): candidate is string => typeof candidate === "string" && candidate.length > 0,
  );
  if (!path) {
    return null;
  }

  const kind: FileChangeStat["kind"] =
    response.type === "create" || response.originalFile === null ? "add" : "update";

  const patchStats = countStructuredPatchStats(response.structuredPatch);
  if (patchStats) {
    return { path, kind, ...patchStats };
  }

  const gitDiff =
    response.gitDiff && typeof response.gitDiff === "object"
      ? (response.gitDiff as Record<string, unknown>)
      : null;
  if (
    gitDiff &&
    typeof gitDiff.additions === "number" &&
    Number.isFinite(gitDiff.additions) &&
    typeof gitDiff.deletions === "number" &&
    Number.isFinite(gitDiff.deletions)
  ) {
    return {
      path,
      kind: gitDiff.status === "added" ? "add" : "update",
      additions: gitDiff.additions,
      deletions: gitDiff.deletions,
    };
  }

  return null;
}

/** `shouldQuery: false` (append without a turn) is known from 2.1.226 on. */
const MINIMUM_CLAUDE_APPEND_ONLY_VERSION = "2.1.226";

/** How long a `/goal` command waits for the CLI's answer. Sent with
 *  priority "now", it is answered within moments even mid-turn. */
const CLAUDE_GOAL_REPLY_TIMEOUT = Duration.seconds(30);
/** How far past its limit a foreground command may run before Threadlines moves
 *  it to the background. Claude Code does that itself at the limit, except for a
 *  Code Mode command that names no timeout; this leaves it time to. */
const CLAUDE_FOREGROUND_BASH_GRACE_MS = 30_000;
/** How long that move may take before the command counts as stuck and is
 *  stopped. Long, since a late move would find its command killed. */
const CLAUDE_FOREGROUND_BASH_MOVE_TIMEOUT = Duration.seconds(30);
/** How often the transcript is read for goal records while a goal is live. */
const CLAUDE_GOAL_WATCH_INTERVAL = Duration.millis(1_500);
/** How long after the model proposes a goal its record may still land. */
const CLAUDE_GOAL_PROPOSAL_WATCH_MS = 60_000;
/** How long a stopped session's Claude Code process is watched for its exit, and how often. */
const CLI_EXIT_WATCH_MS = 15_000;
const CLI_EXIT_POLL_MS = 100;
/** How long "steer now" waits for the SDK to take the steer before it moves
 *  running work to the background anyway. */
const CLAUDE_STEER_TAKEN_TIMEOUT = Duration.seconds(2);
/** How long a read of a running command's output may take; a slower one
 *  answers "nothing yet" and the client asks again. */
const CLAUDE_COMMAND_OUTPUT_READ_TIMEOUT = Duration.seconds(3);
/** How long reading the session's MCP tools may hold up a finished MCP tool
 *  call's step; a slower read leaves that step without its app. */
const CLAUDE_MCP_TOOLS_READ_TIMEOUT = Duration.millis(1500);
const CLAUDE_EXTENSION_RELOAD_TIMEOUT = Duration.seconds(5);
const CLAUDE_MCP_RECONNECT_TIMEOUT = Duration.seconds(3);

const THREADLINES_INTERNAL_MCP_SERVER_NAMES: ReadonlySet<string> = new Set([
  THREADLINES_CLAUDE_MCP_SERVER_NAME,
  BROWSER_MCP_SERVER_NAME,
  ROOM_MCP_SERVER_NAME,
  PAGES_MCP_SERVER_NAME,
  COMMANDS_MCP_SERVER_NAME,
  DEVICE_MCP_SERVER_NAME,
  COMPUTER_MCP_SERVER_NAME,
]);

/** Names of external MCP servers currently needing auth or in a failed state. */
function claudeReconnectableMcpServerNames(status: unknown): ReadonlyArray<string> {
  if (!Array.isArray(status)) return [];
  const names: Array<string> = [];
  for (const entry of status) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as { readonly name?: unknown; readonly status?: unknown };
    if (
      typeof record.name === "string" &&
      record.name.length > 0 &&
      !THREADLINES_INTERNAL_MCP_SERVER_NAMES.has(record.name) &&
      (record.status === "needs-auth" || record.status === "failed")
    ) {
      names.push(record.name);
    }
  }
  return names;
}

function describeClaudeSessionWritesLost(message: {
  readonly error_code?: unknown;
  readonly lost?: unknown;
}): string {
  const reason =
    message.error_code === "ENOSPC"
      ? "the disk is full"
      : message.error_code === "EDQUOT"
        ? "the disk quota is exceeded"
        : typeof message.error_code === "string" && message.error_code.trim().length > 0
          ? `a disk write failed (${message.error_code.trim()})`
          : "a disk write failed";
  const lostList = Array.isArray(message.lost)
    ? message.lost.filter((entry): entry is string => typeof entry === "string")
    : [];
  const lostTranscript = lostList.includes("transcript");
  const lostConfig = lostList.includes("global_config");
  const what =
    lostTranscript && lostConfig
      ? "the session transcript or its configuration"
      : lostConfig
        ? "its configuration"
        : "the session transcript";
  const suffix =
    lostTranscript || !lostConfig ? " Resuming this chat later may miss recent messages." : "";
  return `Claude could not save ${what} because ${reason}.${suffix}`;
}

function describeClaudeModelRefusalNoFallback(message: {
  readonly original_model?: unknown;
  readonly api_refusal_category?: unknown;
  readonly api_refusal_explanation?: unknown;
  readonly content?: unknown;
}): string {
  const explanation = nonEmptyString(message.api_refusal_explanation);
  if (explanation) return explanation;
  const content = nonEmptyString(message.content);
  if (content) return content;
  const model = nonEmptyString(message.original_model);
  const category = nonEmptyString(message.api_refusal_category);
  const qualifier = [model, category]
    .filter((part): part is string => part !== undefined)
    .join(", ");
  return qualifier
    ? `Claude refused this request without a fallback model (${qualifier}).`
    : "Claude refused this request without a fallback model.";
}
/** How long reading an app's view, or a tool call an app makes, may take. */
const CLAUDE_MCP_APP_REQUEST_TIMEOUT = Duration.seconds(30);
/** The tool the model sets a goal of its own with. */
const CLAUDE_PROPOSE_GOAL_TOOL_NAME = "ProposeGoal";

/** Claude's tools that make its own later turns: refused while outside work marks the agent. */
const CLAUDE_SELF_SCHEDULING_TOOL_MATCHER = `CronCreate|ScheduleWakeup|${CLAUDE_PROPOSE_GOAL_TOOL_NAME}`;
/** Claude's shell execution tools checked against live Agent Git rules. */
const CLAUDE_AGENT_GIT_SHELL_TOOL_MATCHER = "Bash|PowerShell";
const CLAUDE_COMMAND_ALLOWED_DOMAINS_TOOLS = new Set(["bash", "powershell", "monitor"]);

/**
 * Extra outbound hosts a sandboxed command asked to reach for this run alone
 * (Claude Code 2.1.340+ `allowed_domains` on `Bash`, `PowerShell`, or
 * `Monitor`). Ignores tools like `WebSearch` where `allowed_domains` filters
 * search results instead of opening sandbox network access.
 */
export function claudeCommandAllowedDomains(
  toolName: string,
  toolInput: Record<string, unknown>,
): ReadonlyArray<string> | undefined {
  const normalizedTool = toolName.trim().toLowerCase();
  if (!CLAUDE_COMMAND_ALLOWED_DOMAINS_TOOLS.has(normalizedTool)) {
    return undefined;
  }
  if (
    normalizedTool === "monitor" &&
    nonEmptyString(toolInput.command ?? toolInput.cmd) === undefined
  ) {
    return undefined;
  }
  const raw = toolInput.allowed_domains;
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const seen = new Set<string>();
  const domains: Array<string> = [];
  for (const entry of raw) {
    const trimmed = nonEmptyString(entry);
    if (trimmed === undefined || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    domains.push(trimmed);
  }
  return domains.length > 0 ? domains : undefined;
}
const CLAUDE_OUTSIDE_WORK_SCHEDULE_REASON =
  "An outside agent's work ran in this session, so you can't set check-backs or goals here until it starts fresh. The outside agent can check back itself.";
/** Unanswered goal commands remembered past their wait. */
const MAX_LATE_GOAL_COMMANDS = 8;
/** How long an unanswered goal command keeps the transcript watch alive. */
const CLAUDE_LATE_GOAL_COMMAND_TTL_MS = 2 * 60_000;

function supportsClaudeAppendOnly(cliVersion: string | undefined): boolean {
  return (
    cliVersion === undefined ||
    compareSemverVersions(cliVersion, MINIMUM_CLAUDE_APPEND_ONLY_VERSION) >= 0
  );
}

/** The CLI capability that lets an answer say how a question went unanswered. */
const ASK_USER_QUESTION_UNANSWERED_CAPABILITY = "ask_user_question_unanswered_v1";

/**
 * Older CLIs reject annotations. On newer ones, replied_in_chat tells Claude
 * to wait for another user message. Threadlines already sent that text in answers.
 */
function claudeUnansweredAnnotations(input: {
  readonly unanswered: UserInputUnanswered | undefined;
  readonly questionIds: ReadonlyArray<string>;
  readonly capabilities: ReadonlySet<string>;
}): Record<string, { readonly unanswered: UserInputUnansweredReason }> | undefined {
  if (
    input.unanswered === undefined ||
    !input.capabilities.has(ASK_USER_QUESTION_UNANSWERED_CAPABILITY)
  ) {
    return undefined;
  }
  const entries = input.questionIds.flatMap((id) => {
    const reason = input.unanswered?.[id];
    return reason === undefined || reason === "replied_in_chat"
      ? []
      : [[id, { unanswered: reason }] as const];
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/** The oldest Claude Code that honours `onFailure` on hook matchers. */
const MINIMUM_CLAUDE_HOOK_ON_FAILURE_VERSION = "2.1.317";
/** The first Claude Code that reads CLAUDE_CODE_EXPERIMENTAL_CODE_MODE from `--settings`. */
const MINIMUM_CLAUDE_CODE_MODE_VERSION = "2.1.323";

/** The first Claude Code that can fork or resume a Code Mode conversation with Code Mode off. */
const MINIMUM_CLAUDE_CODE_MODE_ORDINARY_FALLBACK_VERSION = "2.1.339";

const CLAUDE_THIRD_PARTY_PROVIDER_ENV_NAMES = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

function isDefaultAnthropicBaseUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === "https:" &&
      parsed.hostname.toLowerCase() === "api.anthropic.com" &&
      parsed.port === "" &&
      (parsed.pathname === "" || parsed.pathname === "/") &&
      parsed.search === "" &&
      parsed.hash === "" &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

function hasCustomClaudeApiRoute(environment: NodeJS.ProcessEnv): boolean {
  const baseUrl = readEnvVar(environment, "ANTHROPIC_BASE_URL")?.trim();
  if (baseUrl !== undefined && baseUrl.length > 0 && !isDefaultAnthropicBaseUrl(baseUrl)) {
    return true;
  }
  return CLAUDE_THIRD_PARTY_PROVIDER_ENV_NAMES.some(
    (name) => parseBooleanEnvFlag(readEnvVar(environment, name)?.toLowerCase()) === true,
  );
}

/**
 * Whether this Claude Code can open a Code Mode conversation without Code Mode
 * (for a read-only room side answer). Older CLIs always refuse; 2.1.339+ moves
 * first-party sessions to ordinary tools cleanly, while gateway/proxy and
 * third-party routes still refuse.
 */
function claudeCanForkCodeModeWithoutCodeMode(
  cliVersion: string | undefined,
  environment: NodeJS.ProcessEnv,
): boolean {
  return (
    !hasCustomClaudeApiRoute(environment) &&
    cliVersion !== undefined &&
    parseSemver(cliVersion) !== null &&
    compareSemverVersions(cliVersion, MINIMUM_CLAUDE_CODE_MODE_ORDINARY_FALLBACK_VERSION) >= 0
  );
}

/** The oldest Claude Code that reads MCP servers from the initialize request over stdin. */
const MINIMUM_CLAUDE_MCP_SERVERS_DELIVERY_INITIALIZE_VERSION = "2.1.326";
const MINIMUM_CLAUDE_SETTINGS_DELIVERY_INITIALIZE_VERSION = "2.1.327";
const MINIMUM_CLAUDE_ALLOW_ACCOUNT_SWITCH_VERSION = "2.1.341";

/** The oldest Claude Code that takes `config` as a permission answer's classification. */
const MINIMUM_CLAUDE_CONFIG_CLASSIFICATION_VERSION = "2.1.336";

/**
 * Says who gave a permission answer: a person (`user_*`) or Threadlines on
 * its own (`config`: full access, a staged attachment, plan capture, the
 * artifacts switch). Claude Code then stops reading an automatic allow as a
 * sign that someone is watching. Sent only to a Claude Code known to take
 * it; older and unknown versions get the answer as before and infer it.
 */
export function withClaudeDecisionClassification(
  result: PermissionResult,
  classification: PermissionDecisionClassification,
  cliVersion: string | undefined,
): PermissionResult {
  return cliVersion !== undefined &&
    parseSemver(cliVersion) !== null &&
    compareSemverVersions(cliVersion, MINIMUM_CLAUDE_CONFIG_CLASSIFICATION_VERSION) >= 0
    ? { ...result, decisionClassification: classification }
    : result;
}

/**
 * How a guard hook (a PreToolUse hook that denies a tool) ends when it fails.
 * A guard whose own lookup fails would otherwise let the tool run: a side
 * answer could write, Claude's Artifact tool could publish with artifacts
 * switched off. So it blocks, but only on a Claude Code known to honour that:
 * the SDK refuses to start a session that asks for it on an older one. Unlike
 * the checks above, an unknown version is not taken to be current; it keeps
 * the old behaviour, where the tool runs.
 */
function claudeGuardFailure(cliVersion: string | undefined): { readonly onFailure?: "block" } {
  return cliVersion !== undefined &&
    compareSemverVersions(cliVersion, MINIMUM_CLAUDE_HOOK_ON_FAILURE_VERSION) >= 0
    ? { onFailure: "block" }
    : {};
}

/**
 * How Threadlines' HTTP MCP servers (carrying per-thread bearer tokens) reach
 * Claude Code. `"initialize"` sends them over stdin instead of `--mcp-config`
 * on argv, keeping bearer tokens out of the process command line. SDK 0.3.335
 * defaults to `"initialize"`, which fails at startup on Claude Code older than
 * 2.1.326, so older and unknown versions stay on `"argv"`.
 */
function claudeMcpServersDelivery(
  cliVersion: string | undefined,
  extraArgs?: Readonly<Record<string, string | null>>,
): "initialize" | "argv" {
  // SDK 0.3.335 always falls back to --mcp-config when --sdk-url is present,
  // because that transport cannot read initialize at launch.
  const hasSdkUrl =
    extraArgs !== undefined &&
    (extraArgs["sdk-url"] !== undefined ||
      Object.keys(extraArgs).some((key) => key.startsWith("sdk-url=")));
  return !hasSdkUrl &&
    cliVersion !== undefined &&
    compareSemverVersions(cliVersion, MINIMUM_CLAUDE_MCP_SERVERS_DELIVERY_INITIALIZE_VERSION) >= 0
    ? "initialize"
    : "argv";
}

/** These launch modes cannot read or confirm inline settings over stdin. */
function claudeSettingsDelivery(
  cliVersion: string | undefined,
  extraArgs: Readonly<Record<string, string | null>>,
): "initialize" | "argv" {
  if (
    cliVersion === undefined ||
    parseSemver(cliVersion) === null ||
    compareSemverVersions(cliVersion, MINIMUM_CLAUDE_SETTINGS_DELIVERY_INITIALIZE_VERSION) < 0 ||
    extraArgs["sdk-url"] !== undefined ||
    extraArgs.settings !== undefined ||
    extraArgs.bg !== undefined ||
    (extraArgs.worktree !== undefined && extraArgs.tmux !== undefined)
  ) {
    return "argv";
  }
  return "initialize";
}

/** A finished workflow's output file holds every agent's final entry and the
 *  run's result; past this size the agents' last progress frames stand. */
const WORKFLOW_OUTPUT_MAX_BYTES = 16 * 1024 * 1024;

const SUPPORTED_CLAUDE_IMAGE_MIME_TYPES = new Set([
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
]);
const CLAUDE_SETTING_SOURCES = [
  "user",
  "project",
  "local",
] as const satisfies ReadonlyArray<SettingSource>;

function buildPromptText(
  input: Pick<ProviderSendTurnInput | ProviderSteerTurnInput, "input">,
): string {
  return input.input?.trim() ?? "";
}

function buildUserMessage(input: {
  readonly sdkContent: Array<Record<string, unknown>>;
  readonly userMessageId?: MessageId;
  /** The person typed it: see ProviderTypedInput. */
  readonly typedByUser?: boolean;
  /** Recorded without starting a turn; the CLI joins it to the next message. */
  readonly appendOnly?: boolean;
  /** Parts of the text the sender brought in: see ProviderSendTurnInput.pastes. */
  readonly pastes?: ReadonlyArray<string>;
}): SDKUserMessage {
  const uuid = input.userMessageId && isUuid(input.userMessageId) ? input.userMessageId : undefined;
  return {
    type: "user",
    session_id: "",
    parent_tool_use_id: null,
    ...(uuid ? { uuid } : {}),
    ...(input.typedByUser ? { origin: { kind: "human" } } : {}),
    ...(input.appendOnly ? { shouldQuery: false } : {}),
    // The CLI puts these between tags that say they are not the sender's
    // words, and its auto mode takes no approval from what is inside. A CLI
    // that does not know the field sends the text as it stands.
    ...(input.pastes !== undefined && input.pastes.length > 0
      ? { inline_pastes: [...input.pastes] }
      : {}),
    message: {
      role: "user",
      content: input.sdkContent as unknown as SDKUserMessage["message"]["content"],
    },
  } as SDKUserMessage;
}

function buildClaudeImageContentBlock(input: {
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}): Record<string, unknown> {
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: input.mimeType,
      data: Buffer.from(input.bytes).toString("base64"),
    },
  };
}

/** Claude reads PDFs natively as base64 document blocks and text-shaped
 *  files (plain text, markdown, CSV, code) as text document sources; both
 *  were verified end-to-end through the agent SDK streaming input path. */
function buildClaudeDocumentContentBlock(input: {
  readonly kind: "pdf" | "text";
  readonly name: string;
  readonly bytes: Uint8Array;
}): Record<string, unknown> {
  return {
    type: "document",
    title: input.name,
    source:
      input.kind === "pdf"
        ? {
            type: "base64",
            media_type: "application/pdf",
            data: Buffer.from(input.bytes).toString("base64"),
          }
        : {
            type: "text",
            media_type: "text/plain",
            data: Buffer.from(input.bytes).toString("utf8"),
          },
  };
}

/** The first CLI that honors `client_composed` on a message. */
const MINIMUM_CLAUDE_CLIENT_COMPOSED_VERSION = "2.1.248";
/** Invisible, and not whitespace, so the CLI's trim leaves it in front. */
const CLAUDE_COMMAND_GUARD = "\u2060";

/**
 * Words the user did not type (an agent's message, a report, context the
 * server leads with) reach Claude as written. Claude runs a message that
 * starts with "/<name>" as that command: "/compact …" compacted the whole
 * conversation and never reached the model (verified on 2.1.301). Setting
 * `client_composed` stops that, but also drops the context the CLI attaches
 * at the start of that turn, so it is set only where a command could be read.
 * A CLI too old for the field gets an invisible character in front instead.
 * An unknown version is taken to be current, as the other checks here do.
 */
function deliverAsWritten(message: SDKUserMessage, cliVersion: string | undefined): SDKUserMessage {
  if (message.origin?.kind === "human") {
    return message;
  }
  // The CLI reads a command from the last block, which holds the text.
  const content = message.message.content;
  const lastBlock = Array.isArray(content) ? content.at(-1) : undefined;
  const text =
    typeof content === "string" ? content : lastBlock?.type === "text" ? lastBlock.text : "";
  if (!/^\s*\/\S/.test(text)) {
    return message;
  }
  if (
    cliVersion === undefined ||
    compareSemverVersions(cliVersion, MINIMUM_CLAUDE_CLIENT_COMPOSED_VERSION) >= 0
  ) {
    return { ...message, client_composed: true };
  }
  const guarded = `${CLAUDE_COMMAND_GUARD}${text}`;
  return {
    ...message,
    message: {
      ...message.message,
      content: Array.isArray(content)
        ? [...content.slice(0, -1), { ...lastBlock, text: guarded }]
        : guarded,
    },
  } as SDKUserMessage;
}

function isAppendOnlyUserMessage(message: SDKUserMessage): boolean {
  return (message as { readonly shouldQuery?: boolean }).shouldQuery === false;
}

type ClaudeUserMessagesInput = Pick<
  ProviderSendTurnInput | ProviderSteerTurnInput,
  "messageId" | "input" | "attachments" | "typed" | "pastes" | "agentTexts"
> &
  Pick<ProviderSendTurnInput, "deviceNote">;

interface ClaudeUserMessagesDependencies {
  readonly fileSystem: FileSystem.FileSystem;
  readonly attachmentsDir: string;
  readonly method?: "turn/start" | "turn/steer";
  readonly seedPreamble?: string | undefined;
  /** The CLI, when known. One older than append-only messages gets the
   *  single message it always got whenever context leads the user's words. */
  readonly cliVersion?: string | undefined;
  /** The CLI's version as far as anything knows it (its own report, else the
   *  installed one). Only the device note waits for it to be known. */
  readonly knownCliVersion?: string | undefined;
}

/**
 * Whether a typed message can carry the user's mark (a human origin): not when
 * they brought in all of it, nor when only what they brought in says
 * "ultracode", which the CLI would act on inside a marked paste too.
 */
function hasOwnWords(text: string, pastes: ReadonlyArray<string>): boolean {
  const own = withoutPastedRanges(text, findPastedRanges(text, pastes));
  return own.trim().length > 0 && (containsWorkflowKeyword(own) || !containsWorkflowKeyword(text));
}

/**
 * `answer` with the parts the user brought in between the CLI's own paste
 * tags. An answer to a question has no field for them, and auto mode reads
 * every answer as the user's words.
 */
function withPastesTagged(answer: string, pastes: ReadonlyArray<string>, id: string): string {
  const tag = `pasted_content id="${id}"`;
  let tagged = "";
  let from = 0;
  for (const range of findPastedRanges(answer, pastes)) {
    tagged += `${answer.slice(from, range.start)}\n<${tag}>\n${answer.slice(range.start, range.end)}\n</${tag}>\n`;
    from = range.end;
  }
  return tagged + answer.slice(from);
}

/**
 * The tag Claude Code puts around a message from an agent working beside this
 * one. Auto mode's check has a rule for it: another agent's output, never the
 * user's request or approval, whatever it says about either.
 */
const AGENT_TEXT_TAG = "teammate-message";

/**
 * `text` with the parts other agents wrote (ProviderSendTurnInput.agentTexts)
 * between their tags, and `tagRest` applied to what stands around them.
 */
function withAgentTextsTagged(
  text: string,
  agentTexts: ReadonlyArray<AgentText> = [],
  tagRest: (part: string) => string = (part) => part,
): string {
  const ranges = findAgentTexts(text, agentTexts);
  let tagged = "";
  let from = 0;
  for (const range of ranges) {
    tagged +=
      tagRest(text.slice(from, range.start)) +
      agentTextTagged(range.from, text.slice(range.start, range.end));
    from = range.end;
  }
  tagged += tagRest(text.slice(from));
  // Claude Code reads a message that opens with the tag, and reaches a running
  // turn, out under its own system role, above the user.
  return ranges[0]?.start === 0 ? `This message is from another agent.\n\n${tagged}` : tagged;
}

function agentTextTagged(from: string, text: string): string {
  const name = from.replaceAll('"', "'").replace(/[<>]/gu, "").replace(/\s+/gu, " ").trim();
  // Nothing in there can close the tag and go on as somebody else.
  const inside = text.replaceAll(new RegExp(`<(?=/?${AGENT_TEXT_TAG})`, "giu"), "<\\");
  return `<${AGENT_TEXT_TAG} teammate_id="${name}">\n${inside}\n</${AGENT_TEXT_TAG}>`;
}

/**
 * The SDK messages one turn or steer is sent as. Usually one. When the user
 * typed the message (`input.typed`), Claude is told so with a human origin,
 * which is what lets its "ultracode" keyword and other user-only behavior see
 * it; context the server put in front of the user's words (a room catch-up,
 * a handoff seed) then goes first, on its own unmarked message that only
 * appends to the transcript, so nobody else's words ever carry the user's
 * authority. Words the user did not type go as written (`deliverAsWritten`).
 * The device note (ProviderSendTurnInput.deviceNote) goes with that context;
 * when it could only go by taking the mark off the user's words, it is left
 * out instead.
 */
const buildUserMessagesEffect = (
  input: ClaudeUserMessagesInput,
  dependencies: ClaudeUserMessagesDependencies,
) =>
  composeUserMessagesEffect(input, dependencies).pipe(
    Effect.map((messages) =>
      messages.map((message) => deliverAsWritten(message, dependencies.cliVersion)),
    ),
  );

const composeUserMessagesEffect = Effect.fn("composeUserMessagesEffect")(function* (
  turn: ClaudeUserMessagesInput,
  dependencies: ClaudeUserMessagesDependencies,
) {
  // Sent in one piece with what other agents wrote, the user's words keep
  // whatever they quote of it.
  const input =
    turn.typed !== undefined && turn.agentTexts !== undefined
      ? { ...turn, agentTexts: [...turn.agentTexts, { text: turn.typed.text }] }
      : turn;
  const typed =
    input.typed !== undefined && hasOwnWords(input.typed.text, input.pastes ?? [])
      ? input.typed
      : undefined;
  const leadingContext =
    (dependencies.seedPreamble?.trim().length ?? 0) > 0 || (typed?.context?.trim().length ?? 0) > 0;
  const appendOnlySupported = supportsClaudeAppendOnly(dependencies.cliVersion);
  // The device note goes on its own only to a CLI known to take it.
  const deviceNoteApart =
    input.deviceNote !== undefined &&
    dependencies.knownCliVersion !== undefined &&
    supportsClaudeAppendOnly(dependencies.knownCliVersion) &&
    appendOnlySupported &&
    dependencies.method !== "turn/steer"
      ? input.deviceNote
      : undefined;
  const withDeviceNoteInText = (whole: ClaudeUserMessagesInput) =>
    whole.deviceNote !== undefined
      ? { ...whole, input: withContextSeedPreamble(whole.deviceNote, whole.input) }
      : whole;
  if (typed === undefined) {
    // No words marked as the user's: a note that can't go apart leads them.
    if (deviceNoteApart === undefined) {
      return [yield* buildUserMessageEffect(withDeviceNoteInText(input), dependencies)];
    }
    return [
      buildUserMessage({ sdkContent: [{ type: "text", text: deviceNoteApart }], appendOnly: true }),
      yield* buildUserMessageEffect(input, dependencies),
    ];
  }
  // A steer keeps its context and words together: how the CLI treats an
  // append-only message in the middle of a running turn is unverified.
  if (leadingContext && (!appendOnlySupported || dependencies.method === "turn/steer")) {
    // The words already lose their mark to the context: the note costs nothing.
    return [yield* buildUserMessageEffect(withDeviceNoteInText(input), dependencies)];
  }
  // Otherwise a note that can't go apart is left out: the words keep their mark.
  const context = [
    dependencies.seedPreamble,
    deviceNoteApart,
    typed.context !== undefined ? withAgentTextsTagged(typed.context, turn.agentTexts) : undefined,
  ]
    .filter((part): part is string => part !== undefined && part.trim().length > 0)
    .join("\n\n");
  const typedMessage = yield* buildUserMessageEffect(
    { ...input, input: typed.text, agentTexts: undefined },
    { ...dependencies, seedPreamble: undefined, typedByUser: true },
  );
  if (context.length === 0) {
    return [typedMessage];
  }
  return [
    buildUserMessage({ sdkContent: [{ type: "text", text: context }], appendOnly: true }),
    typedMessage,
  ];
});

const buildUserMessageEffect = Effect.fn("buildUserMessageEffect")(function* (
  input: Pick<
    ProviderSendTurnInput | ProviderSteerTurnInput,
    "messageId" | "input" | "attachments" | "pastes" | "agentTexts"
  >,
  dependencies: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly attachmentsDir: string;
    readonly method?: "turn/start" | "turn/steer";
    readonly seedPreamble?: string | undefined;
    readonly typedByUser?: boolean;
  },
) {
  const method = dependencies.method ?? "turn/start";
  const plainText = buildPromptText(input);
  const pastes = input.pastes ?? [];
  // Told of pastes, the CLI breaks every tag already in the text, an agent's
  // too: beside one, the paste tags are written here.
  const pasteTagId =
    pastes.length > 0 &&
    (dependencies.seedPreamble?.includes(`<${AGENT_TEXT_TAG} `) === true ||
      findAgentTexts(plainText, input.agentTexts ?? []).length > 0)
      ? (yield* randomUUIDv4).slice(0, 8)
      : undefined;
  const promptText = withAgentTextsTagged(
    plainText,
    input.agentTexts,
    pasteTagId === undefined ? undefined : (part) => withPastesTagged(part, pastes, pasteTagId),
  );
  // Cross-driver handoff: lead the first turn with the rendered seed.
  const text = dependencies.seedPreamble
    ? withContextSeedPreamble(dependencies.seedPreamble, promptText)
    : promptText;

  const attachmentBlocks = yield* Effect.forEach(
    input.attachments ?? [],
    (attachment) => {
      const attachmentPath = resolveAttachmentPath({
        attachmentsDir: dependencies.attachmentsDir,
        attachment,
      });
      if (!attachmentPath) {
        return Effect.fail(
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method,
            detail: `Invalid attachment id '${attachment.id}'.`,
          }),
        );
      }

      // Claude takes four picture formats, PDFs and text natively. Anything
      // else (an SVG or HEIC picture, a Word document, a text file too big to
      // go inline) it opens from disk.
      const documentKind =
        attachment.type === "file" &&
        attachment.kind !== "other" &&
        !isLargeTextAttachment(attachment)
          ? attachment.kind
          : null;
      const takenNatively =
        attachment.type === "image"
          ? SUPPORTED_CLAUDE_IMAGE_MIME_TYPES.has(attachment.mimeType)
          : documentKind !== null;
      if (!takenNatively) {
        return Effect.succeed<Record<string, unknown>>({
          type: "text",
          text: buildFileAttachmentNote(attachment, attachmentPath),
        });
      }

      return dependencies.fileSystem.readFile(attachmentPath).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterRequestError({
              provider: PROVIDER,
              method,
              detail: toMessage(cause, "Failed to read attachment file."),
              cause,
            }),
        ),
        Effect.map((bytes) =>
          documentKind === null
            ? buildClaudeImageContentBlock({
                mimeType: attachment.mimeType,
                bytes,
              })
            : buildClaudeDocumentContentBlock({
                kind: documentKind,
                name: attachment.name,
                bytes,
              }),
        ),
      );
    },
    { concurrency: 4 },
  );

  return buildUserMessage({
    // The text goes last: with anything after it, the CLI neither runs a
    // slash command nor marks the parts the sender brought in.
    sdkContent: [...attachmentBlocks, ...(text.length > 0 ? [{ type: "text", text }] : [])],
    ...(input.pastes !== undefined && pasteTagId === undefined ? { pastes: input.pastes } : {}),
    ...(input.messageId !== undefined ? { userMessageId: input.messageId } : {}),
    ...(dependencies.typedByUser ? { typedByUser: true } : {}),
  });
});

function buildSlashCommandUserMessage(command: string): SDKUserMessage {
  return buildUserMessage({
    sdkContent: [{ type: "text", text: command }],
  });
}

function turnStatusFromResult(
  result: SDKResultMessage,
  apiErrorSeen = false,
): ProviderRuntimeTurnStatus {
  if (result.subtype === "success" && !isApiErrorResult(result, apiErrorSeen)) {
    return "completed";
  }

  const errors = resultErrorsText(result);
  if (isInterruptedResult(result)) {
    return "interrupted";
  }
  if (errors.includes("cancel")) {
    return "cancelled";
  }
  return "failed";
}

function nativeProviderRefs(
  _context: ClaudeSessionContext,
  options?: {
    readonly providerItemId?: string | undefined;
  },
): NonNullable<ProviderRuntimeEvent["providerRefs"]> {
  if (options?.providerItemId) {
    return {
      providerItemId: ProviderItemId.make(options.providerItemId),
    };
  }
  return {};
}

function firstNonEmptyString(...values: ReadonlyArray<unknown>): string | undefined {
  for (const value of values) {
    const normalized = nonEmptyString(value);
    if (normalized) {
      return normalized;
    }
  }
  return undefined;
}

function describeClaudeModelFallbackReason(
  message: Record<string, unknown>,
  fallback: string,
): string {
  const trigger = firstNonEmptyString(message.trigger, message.reason, message.cause);
  if (trigger) {
    return trigger.startsWith("fallback:") ? trigger : `fallback:${trigger}`;
  }
  return fallback;
}

function extractClaudeModelFallback(
  context: ClaudeSessionContext,
  message: SDKMessage,
  fallbackReason: string,
):
  | {
      readonly fromModel: string;
      readonly toModel: string;
      readonly reason: string;
    }
  | undefined {
  const record = message as unknown as Record<string, unknown>;
  const fromModel = firstNonEmptyString(
    record.original_model,
    record.originalModel,
    record.primary_model,
    record.primaryModel,
    record.requested_model,
    record.requestedModel,
    record.from_model,
    record.fromModel,
    context.currentApiModelId,
    context.session.model,
  );
  const toModel = firstNonEmptyString(
    record.fallback_model,
    record.fallbackModel,
    record.effective_model,
    record.effectiveModel,
    record.actual_model,
    record.actualModel,
    record.to_model,
    record.toModel,
    context.currentFallbackModelIds[0],
  );
  if (!fromModel || !toModel || fromModel === toModel) {
    return undefined;
  }
  return {
    fromModel,
    toModel,
    reason: describeClaudeModelFallbackReason(record, fallbackReason),
  };
}

function extractAssistantTextBlocks(message: SDKMessage): Array<string> {
  if (message.type !== "assistant") {
    return [];
  }

  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) {
    return [];
  }

  const fragments: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    const candidate = block as { type?: unknown; text?: unknown };
    if (
      candidate.type === "text" &&
      typeof candidate.text === "string" &&
      candidate.text.length > 0
    ) {
      fragments.push(candidate.text);
    }
  }

  return fragments;
}

function extractContentBlockText(block: unknown): string {
  if (!block || typeof block !== "object") {
    return "";
  }

  const candidate = block as { type?: unknown; text?: unknown };
  return candidate.type === "text" && typeof candidate.text === "string" ? candidate.text : "";
}

/** Latest live message cap per subagent; long messages truncate rather than
 *  growing runtime-event payloads unboundedly. */
const SUBAGENT_LIVE_TEXT_MAX_CHARS = 4_000;

const SUBAGENT_TRANSCRIPT_DEFAULT_LIMIT = 200;
/** Cap on the agent's own words per record; long output truncates rather than
 *  growing transcript pages unboundedly. */
const SUBAGENT_TRANSCRIPT_TEXT_MAX_CHARS = 4_000;
/** Cap on text sent *to* the agent: its spawn prompt and any follow-up
 *  message. A spawn prompt routinely runs past 10k characters and is the one
 *  record a reader opens the transcript to read whole, so it keeps far more. */
const SUBAGENT_TRANSCRIPT_INPUT_TEXT_MAX_CHARS = 32_000;
const SUBAGENT_TRANSCRIPT_OUTPUT_PREVIEW_MAX_CHARS = 2_000;
/** Agent ids come from the client and end up in a filesystem path; anything
 *  outside this shape is rejected before it can traverse. */
const SUBAGENT_AGENT_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Tools whose successful call writes the file their input names. */
const CLAUDE_FILE_EDIT_TOOLS: ReadonlySet<string> = new Set([
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
]);
/** Spawn-ancestry entries kept per session; oldest evict first. Sized well
 *  past any real session's subagent count while bounding a runaway. */
const SUBAGENT_SPAWN_ANCESTRY_MAX_ENTRIES = 1_024;
/** Inner tool_use ids per session worth remembering for task ownership. A
 *  long-running agent fleet can issue thousands of tools; the map only has to
 *  outlive the window between a tool_use and its task_started. */
const SUBAGENT_TOOL_USE_OWNERS_MAX_ENTRIES = 8_192;

/** The tool the model uses to resume a background agent, addressing it by the
 *  agent id its launch result reported. */
const SEND_MESSAGE_TOOL_NAME = "SendMessage";

/** Role recorded on a promoted `codex exec` row. The agents panel renders the
 *  role as the row's name, so this is what the row reads as. */
const CODEX_EXEC_SUBAGENT_ROLE = "codex";
/** A promoted `codex exec` run is a Codex agent this Claude session launched,
 *  so its row is filed under Codex rather than under the session's provider. */
const CODEX_EXEC_SUBAGENT_PROVIDER = ProviderDriverKind.make("codex");
/** Shell commands remembered per session for task correlation; oldest evict
 *  first. A turn issues a handful of Bash calls, so this is generous. */
const CODEX_EXEC_COMMAND_MAX_ENTRIES = 32;
/** Gaps between rollout lookups, i.e. 1s/3s/7s/15s/30s after the task starts.
 *  Codex writes `session_meta` on startup, so the first attempt usually wins;
 *  the tail covers a cold binary or a loaded machine. */
const CODEX_EXEC_ROLLOUT_POLL_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;
/** How far before the task's start a rollout may have been last written and
 *  still be this run's. Covers clock skew between the task edge and the file. */
const CODEX_EXEC_ROLLOUT_START_SLACK_MS = 10_000;

/**
 * Runs a `codex exec` promotion step for effect, swallowing every outcome.
 *
 * Promotion is a presentation nicety layered onto ordinary task handling: a
 * missing rollout directory, an unreadable file or an unexpected record shape
 * must leave the task stream exactly as it was, with the run shown the old way.
 */
function guardCodexExecFailure<A, E, R>(
  label: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<void, never, R> {
  return effect.pipe(
    Effect.asVoid,
    Effect.catchCause((cause) => Effect.logDebug(label, { cause })),
  );
}

/** Remembers a Bash-shaped tool call's command line so a later `task_started`
 *  that names only the tool_use id can tell what was launched. */
function rememberShellCommand(context: ClaudeSessionContext, tool: ToolInFlight): void {
  const command = tool.input.command;
  if (typeof command !== "string" || command.trim().length === 0) {
    return;
  }
  context.bashCommandsByToolUseId.set(tool.itemId, command);
  while (context.bashCommandsByToolUseId.size > CODEX_EXEC_COMMAND_MAX_ENTRIES) {
    const oldest = context.bashCommandsByToolUseId.keys().next();
    if (oldest.done) {
      return;
    }
    context.bashCommandsByToolUseId.delete(oldest.value);
  }
}

function capTranscriptText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
}

/** Records the tool_use blocks found in a forwarded subagent message: Agent
 *  spawns feed the ancestry map so the nested agent's own forwarded messages
 *  (keyed by the spawn's tool_use id) resolve to the top-level collab tool
 *  item — chaining transitively, a depth-3 spawn recorded from a depth-2
 *  message maps to the same top-level item — and every tool_use id feeds the
 *  owners map so background tasks those tools start are attributed to the
 *  agent instead of the main model. */
function recordSubagentSpawns(
  context: ClaudeSessionContext,
  content: unknown,
  topLevelItemId: string,
): void {
  if (!Array.isArray(content)) {
    return;
  }
  for (const block of content) {
    if (typeof block !== "object" || block === null) {
      continue;
    }
    const { type, name, id } = block as { type?: unknown; name?: unknown; id?: unknown };
    if (type !== "tool_use" || typeof name !== "string" || typeof id !== "string") {
      continue;
    }
    if (context.subagentToolUseOwners.size >= SUBAGENT_TOOL_USE_OWNERS_MAX_ENTRIES) {
      const oldest = context.subagentToolUseOwners.keys().next().value;
      if (oldest !== undefined) {
        context.subagentToolUseOwners.delete(oldest);
      }
    }
    context.subagentToolUseOwners.set(id, topLevelItemId);
    if (classifyToolItemType(name) !== "collab_agent_tool_call") {
      continue;
    }
    if (context.subagentSpawnAncestry.size >= SUBAGENT_SPAWN_ANCESTRY_MAX_ENTRIES) {
      const oldest = context.subagentSpawnAncestry.keys().next().value;
      if (oldest !== undefined) {
        context.subagentSpawnAncestry.delete(oldest);
      }
    }
    context.subagentSpawnAncestry.set(id, topLevelItemId);
  }
}

/** The file-editing tool calls in a forwarded subagent message, each with the
 *  +/- stat estimated from its (already complete) input. A subagent's tool
 *  results never reach the main stream, so without these the turn's diff
 *  evidence and the agent's own work log see nothing until the git checkpoint
 *  at turn end. The exact PostToolUse stat replaces the estimate on the same
 *  item id moments later. */
function subagentFileChangeToolUses(
  content: unknown,
): Array<{ readonly toolUseId: string; readonly toolName: string; readonly stat: FileChangeStat }> {
  if (!Array.isArray(content)) {
    return [];
  }
  const edits: Array<{ toolUseId: string; toolName: string; stat: FileChangeStat }> = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) {
      continue;
    }
    const { type, name, id, input } = block as {
      type?: unknown;
      name?: unknown;
      id?: unknown;
      input?: unknown;
    };
    if (type !== "tool_use" || typeof name !== "string" || typeof id !== "string") {
      continue;
    }
    if (classifyToolItemType(name) !== "file_change") {
      continue;
    }
    const estimate = estimateFileChangeStatFromInput(name, input);
    if (!estimate) {
      continue;
    }
    edits.push({ toolUseId: id, toolName: name, stat: estimate.stat });
  }
  return edits;
}

/** Minimal `input` preview for a file-change item: the edited path under the
 *  key the tool names it by, which is all the changed-file subject needs. */
function fileChangeToolInputPreview(toolName: string, path: string): Record<string, string> {
  return toolName === "NotebookEdit" ? { notebook_path: path } : { file_path: path };
}

/** The spawn's `subagent_type`, used to label the agent a forwarded edit
 *  belongs to. Foreground spawns are still in flight while their agent works;
 *  background ones are found through the launch record. */
function subagentLabelForItemId(context: ClaudeSessionContext, itemId: string): string | undefined {
  const tool =
    context.collabAgentToolsByItemId.get(itemId) ??
    Array.from(context.inFlightTools.values()).find((inFlight) => inFlight.itemId === itemId);
  return nonEmptyString(tool?.input.subagent_type);
}

/** Maps complete Claude subagent JSONL records into renderable entries, and
 *  reports the model the records were produced by. A spawn that overrides no
 *  model leaves the parent's choice implicit everywhere else, so the agent's
 *  own records are the only place its model is stated. */
export function mapClaudeSubagentTranscriptRecords(
  lines: Iterable<string>,
  options?: { readonly cwd?: string | undefined },
): {
  readonly entries: ProviderSubagentTranscriptEntry[];
  readonly model?: string;
} {
  let model: string | undefined;
  const entries = mapClaudeSubagentTranscriptLines(lines, {
    ...options,
    onModel: (value) => {
      model = value;
    },
  });
  return { entries, ...(model ? { model } : {}) };
}

/** Maps complete Claude subagent JSONL records into renderable entries. The
 *  cwd only affects how tool arguments are summarized for display. */
export function mapClaudeSubagentTranscriptLines(
  lines: Iterable<string>,
  options?: {
    readonly cwd?: string | undefined;
    readonly onModel?: (model: string) => void;
  },
): ProviderSubagentTranscriptEntry[] {
  const entries: Array<ProviderSubagentTranscriptEntry> = [];
  const push = (entry: ProviderSubagentTranscriptEntry): void => {
    entries.push(entry);
  };

  for (const line of lines) {
    const record = line.trim();
    if (record.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(record);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") {
      continue;
    }
    const { type, message, timestamp } = parsed as {
      type?: unknown;
      message?: unknown;
      timestamp?: unknown;
    };
    if (type !== "user" && type !== "assistant") {
      continue;
    }
    const at =
      typeof timestamp === "string" && timestamp.trim().length > 0 ? timestamp.trim() : undefined;
    const recordModel = nonEmptyString((message as { model?: unknown } | undefined)?.model);
    if (recordModel) {
      options?.onModel?.(recordModel);
    }
    const content = (message as { content?: unknown } | undefined)?.content;
    const textMaxChars =
      type === "user"
        ? SUBAGENT_TRANSCRIPT_INPUT_TEXT_MAX_CHARS
        : SUBAGENT_TRANSCRIPT_TEXT_MAX_CHARS;

    if (typeof content === "string") {
      const text = capTranscriptText(content, textMaxChars);
      if (text.length > 0) {
        push({ role: type, text, ...(at ? { at } : {}), toolUses: [] });
      }
      continue;
    }
    if (!Array.isArray(content)) {
      continue;
    }

    const texts: string[] = [];
    const toolUses: Array<{ name: string; summary: string; description?: string }> = [];
    const resultPreviews: string[] = [];
    let resultIsError = false;
    for (const block of content) {
      if (!block || typeof block !== "object") {
        continue;
      }
      const blockRecord = block as {
        type?: unknown;
        text?: unknown;
        thinking?: unknown;
        name?: unknown;
        input?: unknown;
        content?: unknown;
        is_error?: unknown;
      };
      if (blockRecord.type === "thinking" && typeof blockRecord.thinking === "string") {
        const thinkingText = capTranscriptText(
          blockRecord.thinking,
          SUBAGENT_TRANSCRIPT_TEXT_MAX_CHARS,
        );
        if (thinkingText.length > 0) {
          push({ role: "thinking", text: thinkingText, ...(at ? { at } : {}), toolUses: [] });
        }
        continue;
      }
      if (blockRecord.type === "text" && typeof blockRecord.text === "string") {
        texts.push(blockRecord.text);
        continue;
      }
      if (blockRecord.type === "tool_use" && typeof blockRecord.name === "string") {
        const input =
          blockRecord.input && typeof blockRecord.input === "object"
            ? (blockRecord.input as Record<string, unknown>)
            : {};
        // The agent's own label for a shell call, which the timeline shows in
        // place of the raw command.
        const description = nonEmptyString(input.description);
        toolUses.push({
          name: blockRecord.name,
          // The same preview the main timeline shows for a tool call, so a
          // subagent's steps read the way the parent thread's steps do.
          summary: summarizeToolRequest(
            blockRecord.name,
            input,
            options?.cwd ? { cwd: options.cwd } : undefined,
          ),
          ...(description ? { description: description.slice(0, 200) } : {}),
        });
        continue;
      }
      if (blockRecord.type === "tool_result") {
        if (blockRecord.is_error === true) {
          resultIsError = true;
        }
        const preview = capTranscriptText(
          extractTextContent(blockRecord.content),
          SUBAGENT_TRANSCRIPT_OUTPUT_PREVIEW_MAX_CHARS,
        );
        if (preview.length > 0) {
          resultPreviews.push(preview);
        }
      }
    }

    const text = capTranscriptText(texts.join("\n"), textMaxChars);
    const outputPreview = capTranscriptText(
      resultPreviews.join("\n"),
      SUBAGENT_TRANSCRIPT_OUTPUT_PREVIEW_MAX_CHARS,
    );
    if (text.length > 0 || toolUses.length > 0 || outputPreview.length > 0) {
      push({
        role: type,
        text,
        ...(at ? { at } : {}),
        toolUses,
        ...(outputPreview.length > 0 ? { outputPreview } : {}),
        ...(resultIsError ? { outputIsError: true } : {}),
      });
    }
  }

  return entries;
}

/** Applies absolute pagination to a retained suffix of mapped transcript entries. */
export function pageClaudeSubagentTranscriptEntries(
  entries: ReadonlyArray<ProviderSubagentTranscriptEntry>,
  options?: {
    readonly limit?: number;
    readonly offset?: number;
    readonly fromEnd?: boolean;
  },
  droppedEntries = 0,
): ProviderSubagentTranscriptResult {
  const limit =
    options?.limit !== undefined && options.limit > 0
      ? options.limit
      : SUBAGENT_TRANSCRIPT_DEFAULT_LIMIT;
  const totalEntries = droppedEntries + entries.length;
  const requestedOffset = options?.offset ?? 0;
  const offset = options?.fromEnd
    ? Math.max(droppedEntries, totalEntries - limit)
    : requestedOffset < droppedEntries
      ? droppedEntries
      : Math.min(requestedOffset, totalEntries);
  const page = entries.slice(offset - droppedEntries, offset - droppedEntries + limit);
  return {
    entries: page,
    truncated:
      requestedOffset < droppedEntries || offset > 0 || offset + page.length < totalEntries,
    offset,
    totalEntries,
  };
}

/**
 * Maps a subagent transcript JSONL (Claude Code's on-disk
 * `subagents/agent-<id>.jsonl`) into renderable entries: thinking becomes its
 * own muted entry, assistant text and tool calls stay together, and tool
 * results surface as capped output previews.
 */
export function mapClaudeSubagentTranscript(
  jsonl: string,
  options?: {
    readonly limit?: number;
    readonly offset?: number;
    readonly fromEnd?: boolean;
  },
): ProviderSubagentTranscriptResult {
  return pageClaudeSubagentTranscriptEntries(
    mapClaudeSubagentTranscriptLines(jsonl.split("\n")),
    options,
  );
}

/** Non-null `parent_tool_use_id` marks a message forwarded from inside a
 *  subagent (`forwardSubagentText`); absent or null means main conversation. */
function readParentToolUseId(message: SDKMessage): string | undefined {
  const parent = (message as { parent_tool_use_id?: unknown }).parent_tool_use_id;
  return typeof parent === "string" && parent.length > 0 ? parent : undefined;
}

function extractTextContent(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => extractTextContent(entry)).join("");
  }

  if (!value || typeof value !== "object") {
    return "";
  }

  const record = value as {
    text?: unknown;
    content?: unknown;
  };

  if (typeof record.text === "string") {
    return record.text;
  }

  return extractTextContent(record.content);
}

function extractExitPlanModePlan(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const record = value as {
    plan?: unknown;
  };
  return typeof record.plan === "string" && record.plan.trim().length > 0
    ? record.plan.trim()
    : undefined;
}

function exitPlanCaptureKey(input: {
  readonly toolUseId?: string | undefined;
  readonly planMarkdown: string;
}): string {
  return input.toolUseId && input.toolUseId.length > 0
    ? `tool:${input.toolUseId}`
    : `plan:${input.planMarkdown}`;
}

function tryParseJsonRecord(value: string): Record<string, unknown> | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function toolInputFingerprint(input: Record<string, unknown>): string | undefined {
  return encodeJsonStringForDiagnostics(input);
}

function toolResultStreamKind(itemType: CanonicalItemType): ClaudeToolResultStreamKind | undefined {
  switch (itemType) {
    case "command_execution":
      return "command_output";
    case "file_change":
      return "file_change_output";
    default:
      return undefined;
  }
}

function toolResultBlocksFromUserMessage(message: SDKMessage): Array<{
  readonly toolUseId: string;
  readonly block: Record<string, unknown>;
  readonly text: string;
  readonly isError: boolean;
}> {
  if (message.type !== "user") {
    return [];
  }

  const content = (message.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) {
    return [];
  }

  const blocks: Array<{
    readonly toolUseId: string;
    readonly block: Record<string, unknown>;
    readonly text: string;
    readonly isError: boolean;
  }> = [];

  for (const entry of content) {
    if (!entry || typeof entry !== "object") {
      continue;
    }

    const block = entry as Record<string, unknown>;
    if (block.type !== "tool_result") {
      continue;
    }

    const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : undefined;
    if (!toolUseId) {
      continue;
    }

    blocks.push({
      toolUseId,
      block,
      text: extractTextContent(block.content),
      isError: block.is_error === true,
    });
  }

  return blocks;
}

/** The SDK exposes Agent/Task results twice: a model-facing tool_result block
 *  and this structured, tool-specific value. Prefer the structured value for
 *  identity and final output; its shape is versioned with the installed SDK
 *  and avoids parsing human-readable launch acknowledgements. */
function structuredAgentToolResultFromUserMessage(
  message: SDKMessage,
): ClaudeStructuredAgentToolResult | undefined {
  if (message.type !== "user") {
    return undefined;
  }

  const value = (message as SDKUserMessage).tool_use_result;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }

  const raw = value as Record<string, unknown>;
  const status = nonEmptyString(raw.status);
  if (status === "async_launched") {
    const agentId = nonEmptyString(raw.agentId);
    if (
      !agentId ||
      !nonEmptyString(raw.description) ||
      !nonEmptyString(raw.prompt) ||
      !nonEmptyString(raw.outputFile)
    ) {
      return undefined;
    }
    const description = nonEmptyString(raw.description);
    return {
      status,
      agentId,
      ...(description ? { description } : {}),
      raw,
    };
  }
  if (status === "remote_launched") {
    const remoteTaskId = nonEmptyString(raw.taskId);
    if (
      !remoteTaskId ||
      !nonEmptyString(raw.description) ||
      !nonEmptyString(raw.prompt) ||
      !nonEmptyString(raw.sessionUrl) ||
      !nonEmptyString(raw.outputFile)
    ) {
      return undefined;
    }
    const description = nonEmptyString(raw.description);
    return {
      status,
      remoteTaskId,
      ...(description ? { description } : {}),
      raw,
    };
  }
  if (status !== "completed") {
    return undefined;
  }

  const agentId = nonEmptyString(raw.agentId);
  if (
    !agentId ||
    !Array.isArray(raw.content) ||
    !nonEmptyString(raw.prompt) ||
    !raw.usage ||
    typeof raw.usage !== "object" ||
    Array.isArray(raw.usage) ||
    typeof raw.totalToolUseCount !== "number" ||
    typeof raw.totalDurationMs !== "number" ||
    typeof raw.totalTokens !== "number"
  ) {
    return undefined;
  }
  const resultText = extractTextContent(raw.content).trim();
  return {
    status,
    agentId,
    ...(resultText ? { resultText } : {}),
    raw,
  };
}

function toolResultBlockWithStructuredAgentOutput(
  toolResult: ReturnType<typeof toolResultBlocksFromUserMessage>[number],
  structuredResult: ClaudeStructuredAgentToolResult | undefined,
): Record<string, unknown> {
  if (structuredResult?.status !== "completed") {
    return toolResult.block;
  }
  const structuredContent = structuredResult.raw.content;
  if (!Array.isArray(structuredContent)) {
    return toolResult.block;
  }
  return {
    ...toolResult.block,
    content: structuredContent,
  };
}

interface ClaudeTaskNotification {
  readonly taskId: string;
  readonly toolUseId?: string;
  readonly status: "completed" | "failed" | "stopped";
  readonly summary?: string;
  readonly result?: string;
}

const TASK_NOTIFICATION_BLOCK_PATTERN = /<task-notification>([\s\S]*?)<\/task-notification>/gu;

/** Tag contents are XML-escaped by the harness; `&amp;` must decode last. */
function decodeTaskNotificationText(value: string): string {
  return value
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;/gu, "'")
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, "&");
}

function taskNotificationTagValue(block: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "u").exec(block);
  const value = match?.[1];
  if (value === undefined) {
    return undefined;
  }
  const decoded = decodeTaskNotificationText(value).trim();
  return decoded.length > 0 ? decoded : undefined;
}

/** Background tasks settle between turns via synthetic `<task-notification>`
 *  user messages. For subagents these carry the agent's full final message in
 *  `<result>` — the only place it surfaces, since the Task tool_result was just
 *  a launch acknowledgment. */
function taskNotificationsFromUserMessage(message: SDKMessage): ClaudeTaskNotification[] {
  if (message.type !== "user") {
    return [];
  }

  const content = (message.message as { content?: unknown } | undefined)?.content;
  const textParts: string[] = [];
  if (typeof content === "string") {
    textParts.push(content);
  } else if (Array.isArray(content)) {
    for (const entry of content) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const block = entry as { type?: unknown; text?: unknown };
      if (block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      }
    }
  }

  const notifications: ClaudeTaskNotification[] = [];
  for (const part of textParts) {
    if (!part.includes("<task-notification>")) {
      continue;
    }
    for (const match of part.matchAll(TASK_NOTIFICATION_BLOCK_PATTERN)) {
      const block = match[1] ?? "";
      const taskId = taskNotificationTagValue(block, "task-id");
      const status = taskNotificationTagValue(block, "status");
      if (!taskId || (status !== "completed" && status !== "failed" && status !== "stopped")) {
        continue;
      }
      const toolUseId = taskNotificationTagValue(block, "tool-use-id");
      const summary = taskNotificationTagValue(block, "summary");
      const result = taskNotificationTagValue(block, "result");
      notifications.push({
        taskId,
        status,
        ...(toolUseId ? { toolUseId } : {}),
        ...(summary ? { summary } : {}),
        ...(result ? { result } : {}),
      });
    }
  }
  return notifications;
}

/** Last-resort discriminator when no in-memory task state survived a restart:
 *  the harness summarizes agent notifications as `Agent "<description>" ...`
 *  while background commands summarize as `Background command ...`. */
function isAgentTaskNotificationSummary(summary: string | undefined): boolean {
  return summary !== undefined && /^agent\b/iu.test(summary);
}

function toSessionError(
  threadId: ThreadId,
  cause: unknown,
): ProviderAdapterSessionNotFoundError | ProviderAdapterSessionClosedError | undefined {
  const normalized = toMessage(cause, "").toLowerCase();
  if (normalized.includes("unknown session") || normalized.includes("not found")) {
    return new ProviderAdapterSessionNotFoundError({
      provider: PROVIDER,
      threadId,
      cause,
    });
  }
  if (normalized.includes("closed")) {
    return new ProviderAdapterSessionClosedError({
      provider: PROVIDER,
      threadId,
      cause,
    });
  }
  return undefined;
}

function toRequestError(threadId: ThreadId, method: string, cause: unknown): ProviderAdapterError {
  const sessionError = toSessionError(threadId, cause);
  if (sessionError) {
    return sessionError;
  }
  return new ProviderAdapterRequestError({
    provider: PROVIDER,
    method,
    detail: toMessage(cause, `${method} failed`),
    cause,
  });
}

function sdkMessageType(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as { type?: unknown };
  return typeof record.type === "string" ? record.type : undefined;
}

function sdkMessageSubtype(value: unknown): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as { subtype?: unknown };
  return typeof record.subtype === "string" ? record.subtype : undefined;
}

/**
 * Emitted by Claude Code CLIs around queued slash-command execution but not
 * declared in the SDK typings (absent as of 0.3.206). Observed states:
 * started, completed, cancelled, discarded.
 */
interface SDKCommandLifecycleMessage {
  readonly type: "command_lifecycle";
  readonly command_uuid?: string;
  readonly state?: string;
  readonly uuid?: string;
  readonly session_id?: string;
}

function isSdkCommandLifecycleMessage(value: unknown): value is SDKCommandLifecycleMessage {
  return sdkMessageType(value) === "command_lifecycle";
}

function sdkNativeMethod(message: SDKMessage): string {
  const subtype = sdkMessageSubtype(message);
  if (subtype) {
    return `claude/${message.type}/${subtype}`;
  }

  if (message.type === "stream_event") {
    const streamType = sdkMessageType(message.event);
    if (streamType) {
      const deltaType =
        streamType === "content_block_delta"
          ? sdkMessageType((message.event as { delta?: unknown }).delta)
          : undefined;
      if (deltaType) {
        return `claude/${message.type}/${streamType}/${deltaType}`;
      }
      return `claude/${message.type}/${streamType}`;
    }
  }

  return `claude/${message.type}`;
}

/**
 * Native methods that are one piece of a block's thinking, tool input or
 * signature, or a thinking-token tick. The assistant message that ends the
 * block carries them whole; a block cut off before it loses only those. Reply
 * text pieces are kept, since a reply cut off mid-stream has no whole copy.
 */
const SDK_STREAM_FRAGMENT_METHODS: ReadonlySet<string> = new Set([
  "claude/stream_event/content_block_delta/thinking_delta",
  "claude/stream_event/content_block_delta/input_json_delta",
  "claude/stream_event/content_block_delta/signature_delta",
  "claude/system/thinking_tokens",
]);

function sdkNativeItemId(message: SDKMessage): string | undefined {
  if (message.type === "assistant") {
    const maybeId = (message.message as { id?: unknown }).id;
    if (typeof maybeId === "string") {
      return maybeId;
    }
    return undefined;
  }

  if (message.type === "user") {
    return toolResultBlocksFromUserMessage(message)[0]?.toolUseId;
  }

  if (message.type === "stream_event") {
    const event = message.event as {
      type?: unknown;
      content_block?: { id?: unknown };
    };
    if (event.type === "content_block_start" && typeof event.content_block?.id === "string") {
      return event.content_block.id;
    }
  }

  return undefined;
}

export const makeClaudeAdapter = Effect.fn("makeClaudeAdapter")(function* (
  claudeSettings: ClaudeSettings,
  options?: ClaudeAdapterLiveOptions,
) {
  const boundInstanceId = options?.instanceId ?? ProviderInstanceId.make("claudeAgent");
  const currentSettingsChoices = (sessionKey?: ThreadId) =>
    Effect.all({
      workflowSize: options?.workflowSize ?? Effect.succeed<ClaudeWorkflowSize>("default"),
      promptSuggestions: (options?.promptSuggestions ?? Effect.succeed(undefined)).pipe(
        Effect.map((value): ClaudePromptSuggestionsMode =>
          value === true ? "on" : value === false ? "off" : "inherit",
        ),
      ),
      disableAttribution:
        sessionKey !== undefined
          ? agentGitGuardLookup.isAttributionBlocked(sessionKey)
          : Effect.succeed(false),
    });
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig;
  const tokenTelemetry = yield* Effect.serviceOption(TokenUsageTelemetry);
  const foregroundBashMaxTimeoutMs = resolveClaudeForegroundBashMaxTimeoutMs(options?.environment);
  // A user who allows longer foreground commands gets at least that long here.
  const movedBashMaxRuntimeMs = Math.max(
    CLAUDE_MOVED_BASH_MAX_RUNTIME_MS,
    foregroundBashMaxTimeoutMs,
  );
  const claudeEnvironment = yield* makeClaudeEnvironment(claudeSettings, options?.environment).pipe(
    Effect.provideService(Path.Path, path),
  );
  const nativeEventLogger =
    options?.nativeEventLogger ??
    (options?.nativeEventLogPath !== undefined
      ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
          stream: "native",
        })
      : undefined);

  const createQuery =
    options?.createQuery ??
    ((input: {
      readonly prompt: AsyncIterable<SDKUserMessage>;
      readonly options: ClaudeQueryOptions;
    }) =>
      query({
        prompt: input.prompt,
        options: input.options,
      }) as ClaudeQueryRuntime);
  const resolveModelMetadata =
    options?.resolveModelMetadata ??
    (() =>
      Effect.succeed<
        Pick<ServerProviderModel, "capabilities" | "supportedRuntimeModes"> | undefined
      >(undefined));

  const sessions = new Map<ThreadId, ClaudeSessionContext>();
  /** Each Claude Code process it started, until proven gone (confirmThreadStopped). */
  const processes = yield* makeAgentProcessLedger();
  /** Session keys whose process the SDK never reported: their stop can't be proven. */
  const unreportedProcesses = new Set<ThreadId>();
  const adapterScope = yield* Effect.scope;
  /**
   * Waits (bounded) for a stopped session's Claude Code process to go: the
   * SDK ends it on timers of its own (SIGTERM after 2 s, SIGKILL 5 s later)
   * and gives no exit to await, so its pid is watched, only after the stop.
   */
  const watchCliExit = (cli: NonNullable<ClaudeSessionContext["cli"]>) =>
    Effect.gen(function* () {
      for (let waited = 0; waited < CLI_EXIT_WATCH_MS; waited += CLI_EXIT_POLL_MS) {
        if (!realProcessProbe.exists(cli.pid)) {
          yield* Deferred.succeed(cli.exited, undefined);
          return;
        }
        yield* Effect.sleep(Duration.millis(CLI_EXIT_POLL_MS));
      }
    }).pipe(Effect.forkIn(adapterScope), Effect.asVoid);
  /**
   * Sessions Claude Code refused to start, by id. A thread keeps the id of
   * its session for the next start to resume, and one that never began left
   * no transcript: that start begins fresh without warning of lost context.
   * Kept in memory only; after a restart the warning shows as it always did.
   */
  const sessionsNeverBegan = new Set<string>();
  const rememberSessionNeverBegan = (sessionId: string) => {
    if (sessionsNeverBegan.size >= MAX_REMEMBERED_UNSTARTED_SESSIONS) {
      sessionsNeverBegan.clear();
    }
    sessionsNeverBegan.add(sessionId);
  };
  /**
   * The refused start each thread was last told about with no turn open, in
   * Claude Code's words. A send right after starts Claude again and is refused
   * the same way: its turn fails with those words without a second copy of
   * the error. Forgotten once Claude starts for the thread.
   */
  const startFailuresTold = new Map<ThreadId, string>();
  const runtimeEventQueue = yield* Queue.unbounded<ProviderRuntimeEvent>();

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const makeEventStamp = () => Effect.all({ eventId: nextEventId, createdAt: nowIso });

  const offerRuntimeEvent = (event: ProviderRuntimeEvent): Effect.Effect<void> =>
    Queue.offer(runtimeEventQueue, event).pipe(Effect.asVoid);

  const rememberClaudeContextUsage = (
    context: ClaudeSessionContext,
    usage: ThreadTokenUsageSnapshot,
    modelEpoch: number,
  ): void => {
    context.lastKnownTokenUsage = usage;
    if (usage.maxTokens !== undefined) {
      context.lastKnownContextWindow = usage.maxTokens;
      context.lastKnownContextWindowModelEpoch = modelEpoch;
    }
  };

  const CLAUDE_CONTEXT_USAGE_TIMEOUT = Duration.seconds(2);
  const CLAUDE_ASSISTANT_CONTEXT_USAGE_THROTTLE_MS = 5_000;

  const readCurrentClaudeContextUsage = Effect.fn("readCurrentClaudeContextUsage")(function* (
    context: ClaudeSessionContext,
    options?: {
      readonly failureLogLevel?: "debug" | "warning";
    },
  ) {
    if (!context.query.getContextUsage) {
      return undefined;
    }

    const queryWithContextUsage = context.query as ClaudeQueryRuntime & {
      readonly getContextUsage: (opts?: {
        readonly detail?: "summary" | "full";
      }) => Promise<SDKControlGetContextUsageResponse>;
    };

    const timedResult = yield* Effect.promise(async (): Promise<ClaudeContextUsageReadResult> => {
      try {
        return {
          ok: true,
          // `summary` answers from the last response's usage and local
          // estimates instead of making per-category token-count API calls.
          value: await queryWithContextUsage.getContextUsage({ detail: "summary" }),
        };
      } catch (cause) {
        return {
          ok: false,
          cause,
        };
      }
    }).pipe(Effect.timeoutOption(CLAUDE_CONTEXT_USAGE_TIMEOUT));

    if (Option.isNone(timedResult)) {
      const detail = {
        threadId: context.session.threadId,
        timeoutMs: Duration.toMillis(CLAUDE_CONTEXT_USAGE_TIMEOUT),
      };
      yield* options?.failureLogLevel === "debug"
        ? Effect.logDebug("claude.context-usage.timed-out", detail)
        : Effect.logWarning("claude.context-usage.timed-out", detail);
      return undefined;
    }

    const currentContextUsage = yield* timedResult.value.ok
      ? Effect.succeed(timedResult.value.value)
      : (() => {
          const detail = {
            threadId: context.session.threadId,
            cause: timedResult.value.cause,
          };
          return options?.failureLogLevel === "debug"
            ? Effect.logDebug("claude.context-usage.failed", detail).pipe(Effect.as(undefined))
            : Effect.logWarning("claude.context-usage.failed", detail).pipe(Effect.as(undefined));
        })();

    return normalizeClaudeContextUsage(currentContextUsage);
  });

  const buildClaudeContextUsageSnapshot = Effect.fn("buildClaudeContextUsageSnapshot")(function* (
    context: ClaudeSessionContext,
    options?: {
      readonly accumulatedTotals?: ClaudeUsageTotals;
      readonly allowLastKnownFallback?: boolean;
      readonly applyThinkingTokens?: boolean;
      readonly fallbackUsage?: ThreadTokenUsageSnapshot;
      readonly failureLogLevel?: "debug" | "warning";
      readonly preferFallbackUsage?: boolean;
    },
  ) {
    const readOptions = options?.failureLogLevel
      ? { failureLogLevel: options.failureLogLevel }
      : undefined;
    const capturedModelEpoch = context.modelEpoch;
    // Skip the live RPC when the caller explicitly prefers a fallback snapshot
    // that already carries both context-window fields for the active model epoch.
    const canUseFallbackWithoutRead =
      options?.preferFallbackUsage === true &&
      options.fallbackUsage !== undefined &&
      options.fallbackUsage.maxTokens !== undefined &&
      options.fallbackUsage.compactsAutomatically !== undefined &&
      context.lastKnownContextWindowModelEpoch === capturedModelEpoch;
    const currentContextSnapshot = canUseFallbackWithoutRead
      ? undefined
      : yield* readCurrentClaudeContextUsage(context, readOptions);
    if (!canUseFallbackWithoutRead && context.modelEpoch !== capturedModelEpoch) {
      return undefined;
    }
    const freshUsage =
      options?.preferFallbackUsage === true
        ? (options.fallbackUsage ?? currentContextSnapshot)
        : (currentContextSnapshot ?? options?.fallbackUsage);

    const lastGoodUsage =
      freshUsage ??
      (options?.allowLastKnownFallback === true ? context.lastKnownTokenUsage : undefined);
    if (!lastGoodUsage) {
      return undefined;
    }

    const maxTokens =
      currentContextSnapshot?.maxTokens ??
      lastGoodUsage.maxTokens ??
      context.lastKnownContextWindow;
    const compactsAutomatically =
      lastGoodUsage.compactsAutomatically ?? currentContextSnapshot?.compactsAutomatically;
    const usageWithContextWindow = {
      ...lastGoodUsage,
      ...(typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
        ? { maxTokens }
        : {}),
      ...(compactsAutomatically !== undefined ? { compactsAutomatically } : {}),
    };
    if (freshUsage) {
      rememberClaudeContextUsage(context, usageWithContextWindow, capturedModelEpoch);
    }
    const withProcessedTotals = mergeClaudeProcessedUsageTotals(
      usageWithContextWindow,
      options?.accumulatedTotals,
    );

    return options?.applyThinkingTokens === false
      ? withProcessedTotals
      : applyClaudeThinkingTokenUsage(withProcessedTotals, context.turnState);
  });

  const emitClaudeContextUsageSnapshot = Effect.fn("emitClaudeContextUsageSnapshot")(function* (
    context: ClaudeSessionContext,
    usage: ThreadTokenUsageSnapshot | undefined,
    options?: {
      readonly turnId?: TurnId;
    },
  ) {
    if (!usage) {
      return;
    }
    if (areThreadTokenUsageSnapshotsEqual(context.lastEmittedTokenUsage, usage)) {
      return;
    }
    context.lastEmittedTokenUsage = usage;

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "thread.token-usage.updated",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(options?.turnId ? { turnId: options.turnId } : {}),
      payload: {
        usage,
      },
      providerRefs: options?.turnId ? nativeProviderRefs(context) : {},
    });
  });

  const logNativeSdkMessage = Effect.fnUntraced(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (!nativeEventLogger) {
      return;
    }

    const method = sdkNativeMethod(message);
    const streamFragment = SDK_STREAM_FRAGMENT_METHODS.has(method);
    if (streamFragment && nativeEventLogger.keepsStreamFragments === false) {
      return;
    }

    const observedAt = yield* nowIso;
    const itemId = sdkNativeItemId(message);

    yield* nativeEventLogger.write(
      {
        observedAt,
        event: {
          id:
            "uuid" in message && typeof message.uuid === "string"
              ? message.uuid
              : yield* randomUUIDv4,
          kind: "notification",
          provider: PROVIDER,
          createdAt: observedAt,
          method,
          ...(typeof message.session_id === "string"
            ? { providerThreadId: message.session_id }
            : {}),
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          ...(itemId ? { itemId: ProviderItemId.make(itemId) } : {}),
          payload: message,
        },
      },
      context.session.threadId,
      { streamFragment },
    );
  });

  const snapshotThread = Effect.fn("snapshotThread")(function* (context: ClaudeSessionContext) {
    const threadId = context.session.threadId;
    if (!threadId) {
      return yield* new ProviderAdapterValidationError({
        provider: PROVIDER,
        operation: "readThread",
        issue: "Session thread id is not initialized yet.",
      });
    }
    return {
      threadId,
      turns: context.turns.map((turn) => ({
        id: turn.id,
        items: [...turn.items],
      })),
    };
  });

  const updateResumeCursor = Effect.fnUntraced(function* (context: ClaudeSessionContext) {
    const threadId = context.session.threadId;
    if (!threadId) return;

    const resumeCursor = {
      threadId,
      ...(context.resumeSessionId ? { resume: context.resumeSessionId } : {}),
      ...(context.lastAssistantUuid ? { resumeSessionAt: context.lastAssistantUuid } : {}),
      turnCount: context.turns.length,
      ...(context.codeMode ? { codeMode: true } : {}),
    };

    context.session = {
      ...context.session,
      resumeCursor,
      // The live session names its Claude conversation too, so a room agent
      // handed the slot back while its runtime is still alive can restore it.
      ...(context.resumeSessionId ? { providerThreadId: context.resumeSessionId } : {}),
      updatedAt: yield* nowIso,
    };
  });

  const ensureAssistantTextBlock = Effect.fnUntraced(function* (
    context: ClaudeSessionContext,
    blockIndex: number,
    options?: {
      readonly fallbackText?: string;
      readonly streamClosed?: boolean;
    },
  ) {
    const turnState = context.turnState;
    if (!turnState) {
      return undefined;
    }

    const existing = turnState.assistantTextBlocks.get(blockIndex);
    if (existing && !existing.completionEmitted) {
      if (existing.fallbackText.length === 0 && options?.fallbackText) {
        existing.fallbackText = options.fallbackText;
      }
      if (options?.streamClosed) {
        existing.streamClosed = true;
      }
      return { blockIndex, block: existing };
    }

    const block: AssistantTextBlockState = {
      itemId: yield* randomUUIDv4,
      blockIndex,
      emittedTextDelta: false,
      fallbackText: options?.fallbackText ?? "",
      streamClosed: options?.streamClosed ?? false,
      completionEmitted: false,
    };
    turnState.assistantTextBlocks.set(blockIndex, block);
    turnState.assistantTextBlockOrder.push(block);
    return { blockIndex, block };
  });

  const createSyntheticAssistantTextBlock = Effect.fn("createSyntheticAssistantTextBlock")(
    function* (context: ClaudeSessionContext, fallbackText: string) {
      const turnState = context.turnState;
      if (!turnState) {
        return undefined;
      }

      const blockIndex = turnState.nextSyntheticAssistantBlockIndex;
      turnState.nextSyntheticAssistantBlockIndex -= 1;
      return yield* ensureAssistantTextBlock(context, blockIndex, {
        fallbackText,
        streamClosed: true,
      });
    },
  );

  const completeAssistantTextBlock = Effect.fn("completeAssistantTextBlock")(function* (
    context: ClaudeSessionContext,
    block: AssistantTextBlockState,
    options?: {
      readonly force?: boolean;
      readonly rawMethod?: string;
      readonly rawPayload?: unknown;
    },
  ) {
    const turnState = context.turnState;
    if (!turnState || block.completionEmitted) {
      return;
    }

    if (!options?.force && !block.streamClosed) {
      return;
    }

    if (!block.emittedTextDelta && block.fallbackText.length > 0) {
      const deltaStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "content.delta",
        eventId: deltaStamp.eventId,
        provider: PROVIDER,
        createdAt: deltaStamp.createdAt,
        threadId: context.session.threadId,
        turnId: turnState.turnId,
        itemId: asRuntimeItemId(block.itemId),
        payload: {
          streamKind: "assistant_text",
          delta: block.fallbackText,
        },
        providerRefs: nativeProviderRefs(context),
        ...(options?.rawMethod || options?.rawPayload
          ? {
              raw: {
                source: "claude.sdk.message" as const,
                ...(options.rawMethod ? { method: options.rawMethod } : {}),
                payload: options?.rawPayload,
              },
            }
          : {}),
      });
    }

    block.completionEmitted = true;
    if (turnState.assistantTextBlocks.get(block.blockIndex) === block) {
      turnState.assistantTextBlocks.delete(block.blockIndex);
    }

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "item.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      itemId: asRuntimeItemId(block.itemId),
      threadId: context.session.threadId,
      turnId: turnState.turnId,
      payload: {
        itemType: "assistant_message",
        status: "completed",
        title: "Assistant message",
        ...(block.fallbackText.length > 0 ? { detail: block.fallbackText } : {}),
      },
      providerRefs: nativeProviderRefs(context),
      ...(options?.rawMethod || options?.rawPayload
        ? {
            raw: {
              source: "claude.sdk.message" as const,
              ...(options.rawMethod ? { method: options.rawMethod } : {}),
              payload: options?.rawPayload,
            },
          }
        : {}),
    });
  });

  /**
   * Whether the thinking block starting at `blockIndex` may be a progress note.
   * Since Opus 5.5 and Fable 5.1, Claude's longer notes to the user between
   * tool calls arrive as a thinking block of their own, right after the
   * reasoning block and before the tool call. Nothing on the block says so,
   * only its place does. Half of that place is known when it starts, so it is
   * held until the next block settles it (`settleHeldNote`).
   */
  const isPossibleNote = (turnState: ClaudeTurnState, blockIndex: number) =>
    turnState.newestThinkingBlockIndex === blockIndex - 1;

  const startReasoningItem = Effect.fnUntraced(function* (
    context: ClaudeSessionContext,
    turnState: ClaudeTurnState,
    itemId: string,
    raw: { readonly method: string; readonly payload: unknown },
  ) {
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "item.started",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      turnId: turnState.turnId,
      itemId: asRuntimeItemId(itemId),
      payload: {
        itemType: "reasoning",
        status: "inProgress",
        title: "Thinking",
      },
      providerRefs: nativeProviderRefs(context),
      raw: { source: "claude.sdk.message", ...raw },
    });
  });

  /** The whole summary rides on the completion, including the tail the
   *  throttled activity stream has not shown yet. */
  const completeReasoningItem = Effect.fnUntraced(function* (
    context: ClaudeSessionContext,
    turnState: ClaudeTurnState,
    itemId: string,
    summary: string,
    raw: { readonly method: string; readonly payload: unknown },
  ) {
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "item.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      turnId: turnState.turnId,
      itemId: asRuntimeItemId(itemId),
      payload: {
        itemType: "reasoning",
        status: "completed",
        title: "Thinking",
        ...(summary.length > 0 ? { data: { summary } } : {}),
      },
      providerRefs: nativeProviderRefs(context),
      raw: { source: "claude.sdk.message", ...raw },
    });
  });

  /** Opens a thinking block's reasoning item, once per block. From here until
   *  the block stops, the working row says "Thinking", whether or not any
   *  summary text ever arrives. A possible note opens no item: it arrives
   *  whole and is held when it stops. */
  const ensureThinkingBlock = Effect.fnUntraced(function* (
    context: ClaudeSessionContext,
    blockIndex: number,
    rawPayload: unknown,
  ) {
    const turnState = context.turnState;
    if (!turnState) {
      return undefined;
    }
    const existing = turnState.thinkingBlocks.get(blockIndex);
    if (existing) {
      return existing;
    }
    const block: ThinkingBlockState = {
      itemId: yield* randomUUIDv4,
      possibleNote: isPossibleNote(turnState, blockIndex),
      summary: "",
    };
    turnState.thinkingBlocks.set(blockIndex, block);
    if (!block.possibleNote) {
      yield* startReasoningItem(context, turnState, block.itemId, {
        method: "claude/stream_event/content_block_start",
        payload: rawPayload,
      });
    }
    return block;
  });

  /** Closes a thinking block's reasoning item, or holds what may be a note. */
  const completeThinkingBlock = Effect.fn("completeThinkingBlock")(function* (
    context: ClaudeSessionContext,
    blockIndex: number,
    raw: { readonly method: string; readonly payload: unknown },
  ) {
    const turnState = context.turnState;
    const block = turnState?.thinkingBlocks.get(blockIndex);
    if (!turnState || !block) {
      return;
    }
    turnState.thinkingBlocks.delete(blockIndex);
    const summary = block.summary.trim();
    if (!block.possibleNote) {
      yield* completeReasoningItem(context, turnState, block.itemId, summary, raw);
    } else if (summary.length > 0 && summary !== INTERRUPTED_PROGRESS_NOTE) {
      turnState.heldNote = { itemId: block.itemId, blockIndex, text: summary };
    }
  });

  /**
   * Shows a held block for what it turned out to be: before a tool call, a
   * message, as Claude's shorter notes, which arrive as text, already are;
   * before anything else, thinking like any other.
   */
  const settleHeldNote = Effect.fnUntraced(function* (
    context: ClaudeSessionContext,
    toolCallFollows: boolean,
    raw: { readonly method: string; readonly payload: unknown },
  ) {
    const turnState = context.turnState;
    const held = turnState?.heldNote;
    if (!turnState || !held) {
      return;
    }
    delete turnState.heldNote;
    if (!toolCallFollows) {
      yield* startReasoningItem(context, turnState, held.itemId, raw);
      yield* completeReasoningItem(context, turnState, held.itemId, held.text, raw);
      return;
    }
    // Kept out of the turn's text blocks: those are matched by position to
    // the text in Claude's finished message, where a note is not text.
    yield* completeAssistantTextBlock(
      context,
      {
        itemId: held.itemId,
        blockIndex: held.blockIndex,
        emittedTextDelta: false,
        fallbackText: held.text,
        streamClosed: true,
        completionEmitted: false,
      },
      { rawMethod: raw.method, rawPayload: raw.payload },
    );
  });

  const backfillAssistantTextBlocksFromSnapshot = Effect.fn(
    "backfillAssistantTextBlocksFromSnapshot",
  )(function* (context: ClaudeSessionContext, message: SDKMessage) {
    const turnState = context.turnState;
    if (!turnState) {
      return;
    }

    const snapshotTextBlocks = extractAssistantTextBlocks(message);
    if (snapshotTextBlocks.length === 0) {
      return;
    }

    const orderedBlocks = turnState.assistantTextBlockOrder.map((block) => ({
      blockIndex: block.blockIndex,
      block,
    }));

    for (const [position, text] of snapshotTextBlocks.entries()) {
      const existingEntry = orderedBlocks[position];
      const entry =
        existingEntry ??
        (yield* createSyntheticAssistantTextBlock(context, text).pipe(
          Effect.map((created) => {
            if (!created) {
              return undefined;
            }
            orderedBlocks.push(created);
            return created;
          }),
        ));
      if (!entry) {
        continue;
      }

      if (entry.block.fallbackText.length === 0) {
        entry.block.fallbackText = text;
      }

      if (entry.block.streamClosed && !entry.block.completionEmitted) {
        yield* completeAssistantTextBlock(context, entry.block, {
          rawMethod: "claude/assistant",
          rawPayload: message,
        });
      }
    }
  });

  const ensureThreadId = Effect.fnUntraced(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (typeof message.session_id !== "string" || message.session_id.length === 0) {
      return;
    }
    if (!hasDurableClaudeSessionId(message)) {
      return;
    }
    const nextThreadId = message.session_id;
    if (context.resumeSessionId === nextThreadId && context.lastThreadStartedId === nextThreadId) {
      return;
    }
    context.resumeSessionId = message.session_id;
    yield* updateResumeCursor(context);

    if (context.lastThreadStartedId !== nextThreadId) {
      context.lastThreadStartedId = nextThreadId;
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "thread.started",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        payload: {
          providerThreadId: nextThreadId,
        },
        providerRefs: {},
        raw: {
          source: "claude.sdk.message",
          method: "claude/thread/started",
          payload: {
            session_id: message.session_id,
          },
        },
      });
    }
  });

  const emitRuntimeError = Effect.fn("emitRuntimeError")(function* (
    context: ClaudeSessionContext,
    message: string,
    cause?: unknown,
    failureCategory?: ProviderFailureCategory,
    signInNeeded = false,
  ) {
    if (cause !== undefined) {
      void cause;
    }
    const providerMessage = addProviderAuthHint(PROVIDER, message);
    // A refused start whose reason says "sign in again" is one, even when
    // Claude Code's words match none of the usual auth phrases. A turn's
    // "auth" category alone is not (a 403 is no lost sign-in).
    const isAuthenticationError = signInNeeded || isProviderAuthErrorMessage(providerMessage);
    if (isAuthenticationError && options?.onChatAuthStateChanged) {
      yield* options
        .onChatAuthStateChanged("unauthenticated")
        .pipe(Effect.ignoreCause({ log: true }));
    }
    if (!isAuthenticationError && options?.onUnclassifiedRuntimeError) {
      yield* options.onUnclassifiedRuntimeError().pipe(Effect.ignoreCause({ log: true }));
    }
    const turnState = context.turnState;
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "runtime.error",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(turnState ? { turnId: asCanonicalTurnId(turnState.turnId) } : {}),
      payload: {
        message: providerMessage,
        class: isAuthenticationError ? "authentication_error" : "provider_error",
        ...withFailureCategory(failureCategory),
        ...(cause !== undefined ? { detail: cause } : {}),
      },
      providerRefs: nativeProviderRefs(context),
    });
  });

  const emitRuntimeWarning = Effect.fn("emitRuntimeWarning")(function* (
    context: ClaudeSessionContext,
    message: string,
    detail?: unknown,
    options?: { readonly warningKind?: string },
  ) {
    const turnState = context.turnState;
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "runtime.warning",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(turnState ? { turnId: asCanonicalTurnId(turnState.turnId) } : {}),
      payload: {
        message,
        ...(detail !== undefined ? { detail } : {}),
        ...(options?.warningKind !== undefined ? { warningKind: options.warningKind } : {}),
      },
      providerRefs: nativeProviderRefs(context),
    });
  });

  const emitProposedPlanCompleted = Effect.fn("emitProposedPlanCompleted")(function* (
    context: ClaudeSessionContext,
    input: {
      readonly planMarkdown: string;
      readonly toolUseId?: string | undefined;
      readonly rawSource: "claude.sdk.message" | "claude.sdk.permission";
      readonly rawMethod: string;
      readonly rawPayload: unknown;
    },
  ) {
    const turnState = context.turnState;
    const planMarkdown = input.planMarkdown.trim();
    if (!turnState || planMarkdown.length === 0) {
      return;
    }

    const captureKey = exitPlanCaptureKey({
      toolUseId: input.toolUseId,
      planMarkdown,
    });
    if (turnState.capturedProposedPlanKeys.has(captureKey)) {
      return;
    }
    turnState.capturedProposedPlanKeys.add(captureKey);

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "turn.proposed.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      turnId: turnState.turnId,
      payload: {
        planMarkdown,
      },
      providerRefs: nativeProviderRefs(context, {
        providerItemId: input.toolUseId,
      }),
      raw: {
        source: input.rawSource,
        method: input.rawMethod,
        payload: input.rawPayload,
      },
    });
  });

  /** Hands Claude's word on the account's limits to the driver. A failure there never ends the turn. */
  const reportAccountRateLimits = (report: ClaudeRateLimitReport) =>
    options?.onAccountRateLimitsUpdated
      ? options.onAccountRateLimitsUpdated(report).pipe(Effect.ignoreCause({ log: true }))
      : Effect.void;

  /**
   * The plan usage limit a failed turn stopped on, on Claude's own word: its
   * rate-limit report refused the turn, or its error is one of the CLI's
   * usage-limit messages. A brief rate limit or a spend cap says neither.
   */
  const claudeTurnUsageLimit = Effect.fn("claudeTurnUsageLimit")(function* (
    rejection: SDKRateLimitInfo | undefined,
    errorMessage: string | undefined,
    rejectionContext?: {
      readonly groupPoolRejection?: SDKRateLimitInfo | undefined;
      readonly overageCovered?: boolean | undefined;
    },
  ) {
    if (
      rejectionContext?.groupPoolRejection !== undefined ||
      rejectionContext?.overageCovered === true
    ) {
      return undefined;
    }
    if (rejection === undefined && !isClaudeUsageLimitMessage(errorMessage)) {
      return undefined;
    }
    const window = claudeUsageLimitWindow(rejection?.rateLimitType, errorMessage);
    const resetsAtMs = usageResetTimeMs(rejection?.resetsAt);
    if (resetsAtMs !== undefined) {
      return {
        ...(window ? { window } : {}),
        resetsAt: new Date(resetsAtMs).toISOString(),
      } satisfies RuntimeUsageLimit;
    }
    const reading = options?.readUsageLimit ? yield* options.readUsageLimit : undefined;
    const resolvedWindow = window ?? reading?.window;
    return {
      ...(resolvedWindow ? { window: resolvedWindow } : {}),
      ...(reading?.resetsAt ? { resetsAt: reading.resetsAt } : {}),
    } satisfies RuntimeUsageLimit;
  });

  const resolvePendingManualCompaction = Effect.fn("resolvePendingManualCompaction")(function* (
    context: ClaudeSessionContext,
  ) {
    const pending = context.pendingManualCompaction;
    if (pending === undefined) {
      return;
    }
    context.pendingManualCompaction = undefined;
    yield* Deferred.succeed(pending.done, undefined);
  });

  const restoreIdleSessionReady = Effect.fn("restoreIdleSessionReady")(function* (
    context: ClaudeSessionContext,
  ) {
    if (
      context.stopped ||
      context.session.status === "closed" ||
      context.turnState !== undefined ||
      context.activeCompaction !== undefined ||
      context.pendingManualCompaction !== undefined
    ) {
      return;
    }
    if (context.session.status === "running") {
      context.session = {
        ...context.session,
        status: "ready",
        activeTurnId: undefined,
        updatedAt: yield* nowIso,
      };
    }
  });

  const settleActiveCompaction = Effect.fn("settleActiveCompaction")(function* (
    context: ClaudeSessionContext,
    input: {
      readonly status: "completed" | "failed";
      readonly createIfMissing?: boolean;
      readonly trigger?: "manual" | "auto" | "idle";
      readonly preTokens?: number;
      readonly postTokens?: number;
      readonly durationMs?: number;
      readonly error?: string;
      readonly raw?: ProviderRuntimeEvent["raw"];
    },
  ) {
    const active = context.activeCompaction;
    if (active === undefined && input.createIfMissing !== true) {
      return;
    }
    context.activeCompaction = undefined;
    const itemId = active?.itemId ?? asRuntimeItemId(yield* randomUUIDv4);
    const turnId = active !== undefined ? active.turnId : context.turnState?.turnId;
    const trigger =
      input.trigger ??
      active?.trigger ??
      (context.pendingManualCompaction !== undefined
        ? "manual"
        : turnId === undefined
          ? "idle"
          : "auto");
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "item.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(turnId !== undefined ? { turnId: asCanonicalTurnId(turnId) } : {}),
      itemId,
      payload: {
        itemType: "context_compaction",
        status: input.status,
        ...(input.status === "failed" ? { title: "Context compaction failed" } : {}),
        ...(input.status === "failed" && input.error ? { detail: input.error } : {}),
        data: {
          trigger,
          ...(input.preTokens !== undefined ? { preTokens: input.preTokens } : {}),
          ...(input.postTokens !== undefined ? { postTokens: input.postTokens } : {}),
          ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
          ...(input.status === "failed" && input.error ? { error: input.error } : {}),
        },
      },
      providerRefs: nativeProviderRefs(context, { providerItemId: itemId }),
      ...(input.raw ? { raw: input.raw } : {}),
    });
  });

  const completeTurn = Effect.fn("completeTurn")(function* (
    context: ClaudeSessionContext,
    status: ProviderRuntimeTurnStatus,
    errorMessage?: string,
    result?: SDKResultMessage,
    failureCategory?: ProviderFailureCategory,
  ) {
    const turnState = context.turnState;
    // A context message's own result always comes before its turn's; one
    // still owed now never came, and must not swallow a later turn's end.
    context.pendingAppendOnlyResults = 0;
    const resultContextWindow = maxClaudeContextWindowFromModelUsage(result?.modelUsage);
    const baseErrorMessage =
      status === "failed" && errorMessage
        ? addProviderAuthHint(PROVIDER, errorMessage)
        : errorMessage;
    const providerErrorMessage =
      status === "failed"
        ? withClaudeGroupPoolNote(baseErrorMessage, turnState?.groupPoolRejection)
        : baseErrorMessage;
    if (resultContextWindow !== undefined) {
      context.lastKnownContextWindow = resultContextWindow;
      context.lastKnownContextWindowModelEpoch = context.modelEpoch;
    }
    const usageLimit =
      status === "failed" && turnState
        ? yield* claudeTurnUsageLimit(turnState.usageLimitRejection, errorMessage, {
            groupPoolRejection: turnState.groupPoolRejection,
            overageCovered: turnState.overageCovered,
          })
        : undefined;

    // Claude result usage is accumulated processed-token metadata, not the
    // current context window size. The snapshot builder queries context usage
    // first, then merges these totals only as extra metadata.
    const accumulatedTotals = readClaudeUsageTotals(result?.usage);
    if (Option.isSome(tokenTelemetry) && result !== undefined) {
      recordClaudeResultTokenUsage(tokenTelemetry.value, context, result);
    }
    const usageSnapshot = yield* buildClaudeContextUsageSnapshot(context, {
      ...(accumulatedTotals ? { accumulatedTotals } : {}),
      allowLastKnownFallback: true,
      failureLogLevel: "warning",
    });
    if (!turnState) {
      context.lastCompletedTurnId = undefined;
      if (context.activeCompaction !== undefined) {
        const alreadySucceeded = context.activeCompaction.succeeded === true;
        yield* settleActiveCompaction(context, {
          status: alreadySucceeded ? "completed" : "failed",
          ...(!alreadySucceeded && providerErrorMessage ? { error: providerErrorMessage } : {}),
        });
      }
      yield* emitClaudeContextUsageSnapshot(context, usageSnapshot);

      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "turn.completed",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        payload: {
          state: status,
          ...(result?.stop_reason !== undefined ? { stopReason: result.stop_reason } : {}),
          ...(result?.usage ? { usage: result.usage } : {}),
          ...(result?.modelUsage ? { modelUsage: result.modelUsage } : {}),
          ...(typeof result?.total_cost_usd === "number"
            ? { totalCostUsd: result.total_cost_usd }
            : {}),
          ...(providerErrorMessage ? { errorMessage: providerErrorMessage } : {}),
          ...withFailureCategory(failureCategory),
        },
        providerRefs: {},
      });
      if (!context.stopped && context.session.status !== "closed") {
        context.session = {
          ...context.session,
          status: "ready",
          activeTurnId: undefined,
          updatedAt: yield* nowIso,
          ...(status === "failed" && providerErrorMessage
            ? { lastError: providerErrorMessage }
            : {}),
        };
      }
      yield* resolvePendingManualCompaction(context);
      return;
    }

    if (context.activeCompaction !== undefined) {
      const alreadySucceeded = context.activeCompaction.succeeded === true;
      yield* settleActiveCompaction(context, {
        status: alreadySucceeded ? "completed" : "failed",
        ...(!alreadySucceeded
          ? { error: providerErrorMessage ?? "Context compaction interrupted before completing." }
          : {}),
      });
    }

    for (const [index, tool] of context.inFlightTools.entries()) {
      const toolStamp = yield* makeEventStamp();
      const fileChangeStat = context.fileChangeStatsByToolUseId.get(tool.itemId);
      yield* offerRuntimeEvent({
        type: "item.completed",
        eventId: toolStamp.eventId,
        provider: PROVIDER,
        createdAt: toolStamp.createdAt,
        threadId: context.session.threadId,
        turnId: turnState.turnId,
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: status === "completed" ? "completed" : "failed",
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: {
            toolName: tool.toolName,
            input: tool.input,
            ...(fileChangeStat ? { changes: [fileChangeStat] } : {}),
          },
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: tool.itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/result",
          payload: result ?? { status },
        },
      });
      context.inFlightTools.delete(index);
    }
    // Clear any remaining stale entries (e.g. from interrupted content blocks)
    context.inFlightTools.clear();
    context.fileChangeStatsByToolUseId.clear();

    // An interrupted turn can end mid-thought; the thought itself did not fail.
    for (const blockIndex of turnState.thinkingBlocks.keys()) {
      yield* completeThinkingBlock(context, blockIndex, {
        method: "claude/result",
        payload: result ?? { status },
      });
    }
    yield* settleHeldNote(context, false, {
      method: "claude/result",
      payload: result ?? { status },
    });

    for (const block of turnState.assistantTextBlockOrder) {
      yield* completeAssistantTextBlock(context, block, {
        force: true,
        rawMethod: "claude/result",
        rawPayload: result ?? { status },
      });
    }

    context.turns.push({
      id: turnState.turnId,
      items: [...turnState.items],
      ...(context.lastAssistantUuid ? { assistantUuid: context.lastAssistantUuid } : {}),
    });
    context.lastCompletedTurnId =
      status === "completed" && context.suggestNextMessage ? turnState.turnId : undefined;

    yield* emitClaudeContextUsageSnapshot(context, usageSnapshot, { turnId: turnState.turnId });

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "turn.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      turnId: turnState.turnId,
      payload: {
        state: status,
        ...(result?.stop_reason !== undefined ? { stopReason: result.stop_reason } : {}),
        ...(result?.usage ? { usage: result.usage } : {}),
        ...(result?.modelUsage ? { modelUsage: result.modelUsage } : {}),
        ...(typeof result?.total_cost_usd === "number"
          ? { totalCostUsd: result.total_cost_usd }
          : {}),
        ...(providerErrorMessage ? { errorMessage: providerErrorMessage } : {}),
        ...withFailureCategory(failureCategory),
        ...(usageLimit ? { usageLimit } : {}),
      },
      providerRefs: nativeProviderRefs(context),
    });

    const updatedAt = yield* nowIso;
    context.turnState = undefined;
    context.session = {
      ...context.session,
      status: "ready",
      activeTurnId: undefined,
      updatedAt,
      ...(status === "failed" && providerErrorMessage ? { lastError: providerErrorMessage } : {}),
    };
    yield* updateResumeCursor(context);
  });

  // Streamed file-change estimates re-check and re-emit at most twice a second
  // per tool; between checks the counts keep accumulating in the in-flight state.
  const PARTIAL_FILE_CHANGE_EMIT_INTERVAL_NS = 500_000_000n;
  // Below this buffer size, a missing path usually means the leading path field
  // is still streaming (e.g. `{"file_path":"/repo/...`), so let its closing
  // quote emit right away. Once the buffer grows past this without a path (e.g.
  // `content` or `old_string` arrived before `file_path`), throttle null checks
  // on the same 500 ms cadence.
  const PARTIAL_FILE_CHANGE_NULL_THROTTLE_MIN_BYTES = 1_024;

  /**
   * Surface a live `item.updated` for a file-change tool whose input JSON is
   * still streaming: the target path plus estimated +/- counts derived from
   * the partial buffer. The estimate rides the same `data.changes` shape as
   * the exact PostToolUse stat, which replaces it at completion.
   */
  const emitPartialFileChangeProgress = Effect.fnUntraced(function* (
    context: ClaudeSessionContext,
    blockIndex: number,
    tool: ToolInFlight,
    message: SDKMessage,
  ) {
    const previousEmit = tool.partialStatsEmit;
    const nowNs = yield* Clock.monotonicTimeNanos;
    if (previousEmit && nowNs - previousEmit.checkedAtNs < PARTIAL_FILE_CHANGE_EMIT_INTERVAL_NS) {
      return;
    }
    const estimate = estimatePartialFileChangeStat(tool.toolName, tool.partialInputJson);
    if (!estimate) {
      if (tool.partialInputJson.length >= PARTIAL_FILE_CHANGE_NULL_THROTTLE_MIN_BYTES) {
        context.inFlightTools.set(blockIndex, {
          ...tool,
          partialStatsEmit: {
            ...previousEmit,
            checkedAtNs: nowNs,
          },
        });
      }
      return;
    }
    if (
      previousEmit &&
      previousEmit.additions === estimate.stat.additions &&
      previousEmit.deletions === estimate.stat.deletions
    ) {
      context.inFlightTools.set(blockIndex, {
        ...tool,
        partialStatsEmit: {
          checkedAtNs: nowNs,
          additions: previousEmit.additions,
          deletions: previousEmit.deletions,
        },
      });
      return;
    }

    const detail =
      summarizeToolRequest(tool.toolName, estimate.input, { cwd: context.session.cwd }) ||
      tool.detail;
    context.inFlightTools.set(blockIndex, {
      ...tool,
      ...(detail ? { detail } : {}),
      partialStatsEmit: {
        checkedAtNs: nowNs,
        additions: estimate.stat.additions,
        deletions: estimate.stat.deletions,
      },
    });

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "item.updated",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState
        ? {
            turnId: asCanonicalTurnId(context.turnState.turnId),
          }
        : {}),
      itemId: asRuntimeItemId(tool.itemId),
      payload: {
        itemType: tool.itemType,
        status: "inProgress",
        title: tool.title,
        ...(detail ? { detail } : {}),
        data: {
          toolName: tool.toolName,
          input: estimate.input,
          changes: [estimate.stat],
        },
      },
      providerRefs: nativeProviderRefs(context, {
        providerItemId: tool.itemId,
      }),
      raw: {
        source: "claude.sdk.message",
        method: "claude/stream_event/content_block_delta/input_json_delta",
        payload: message,
      },
    });
  });

  /**
   * Opens a turn for model output that arrives while none is active. Claude
   * starts turns of its own: a message sent while it was writing its final
   * answer runs as a new turn once that answer ends, and a background agent
   * finishing wakes it too. Opening the turn on the first streamed event,
   * rather than on the first whole message, keeps the thread from reading as
   * finished while Claude thinks, and lets that output stream live.
   */
  /** The session's check-backs, whole, plus ones that ended with it. */
  const emitCheckBacksUpdated = Effect.fnUntraced(function* (
    context: ClaudeSessionContext,
    checkBacks: ReadonlyArray<RuntimeCheckBack>,
    ended?: ReadonlyArray<RuntimeCheckBack>,
  ) {
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "session.check-backs.updated",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      payload: {
        checkBacks,
        ...(ended && ended.length > 0 ? { ended } : {}),
        ...(context.checkBacks.reported ? {} : { partial: true }),
      },
      providerRefs: nativeProviderRefs(context),
    });
  });

  const ensureSyntheticTurn = Effect.fnUntraced(function* (context: ClaudeSessionContext) {
    if (context.turnState) {
      return;
    }
    context.lastCompletedTurnId = undefined;
    const trigger = context.pendingTurnTrigger;
    context.pendingTurnTrigger = undefined;
    const turnId = TurnId.make(yield* randomUUIDv4);
    const startedAt = yield* nowIso;
    context.turnState = {
      turnId,
      startedAt,
      items: [],
      assistantTextBlocks: new Map(),
      assistantTextBlockOrder: [],
      thinkingBlocks: new Map(),
      capturedProposedPlanKeys: new Set(),
      nextSyntheticAssistantBlockIndex: -1,
    };
    context.session = {
      ...context.session,
      status: "running",
      activeTurnId: turnId,
      updatedAt: startedAt,
    };
    const turnStartedStamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "turn.started",
      eventId: turnStartedStamp.eventId,
      provider: PROVIDER,
      createdAt: turnStartedStamp.createdAt,
      threadId: context.session.threadId,
      turnId,
      payload: trigger ? { trigger } : {},
      providerRefs: {
        ...nativeProviderRefs(context),
        providerTurnId: turnId,
      },
      raw: {
        source: "claude.sdk.message",
        method: "claude/synthetic-turn-start",
        payload: {},
      },
    });
  });

  const handleStreamEvent = Effect.fnUntraced(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "stream_event") {
      return;
    }

    yield* ensureSyntheticTurn(context);

    const { event } = message;

    // A new reply has begun, so an API error Claude noted earlier did not end
    // the turn: if the stream now ends, that error is not why. Only a new
    // reply counts, never a late event of the request that failed.
    if (
      context.turnState &&
      message.parent_tool_use_id === null &&
      event.type === "message_start"
    ) {
      context.turnState.apiErrorText = undefined;
      context.turnState.apiErrorKind = undefined;
      context.turnState.newestThinkingBlockIndex = undefined;
      // A note still open belongs to a reply Claude gave up on.
      for (const [index, block] of context.turnState.thinkingBlocks) {
        if (block.possibleNote) context.turnState.thinkingBlocks.delete(index);
      }
      yield* settleHeldNote(context, false, {
        method: "claude/stream_event/message_start",
        payload: message,
      });
    }

    if (event.type === "content_block_delta") {
      if (event.delta.type === "thinking_delta" && context.turnState) {
        // A delta whose block start was never seen still opens the block.
        const block = yield* ensureThinkingBlock(context, event.index, message);
        const summary = typeof event.delta.thinking === "string" ? event.delta.thinking : "";
        if (!block || summary.length === 0) {
          return;
        }
        block.summary += summary;
        if (block.possibleNote) {
          return;
        }
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "content.delta",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          turnId: context.turnState.turnId,
          itemId: asRuntimeItemId(block.itemId),
          // Claude never returns its raw chain of thought. Thinking text is
          // the summary the API writes of it, readable like Codex's.
          payload: {
            streamKind: "reasoning_summary_text",
            delta: summary,
          },
          providerRefs: nativeProviderRefs(context),
          raw: {
            source: "claude.sdk.message",
            method: "claude/stream_event/content_block_delta",
            payload: message,
          },
        });
        return;
      }

      if (event.delta.type === "text_delta" && context.turnState) {
        const deltaText = event.delta.text;
        if (deltaText.length === 0) {
          return;
        }
        const assistantBlockEntry = yield* ensureAssistantTextBlock(context, event.index);
        if (assistantBlockEntry?.block) {
          assistantBlockEntry.block.emittedTextDelta = true;
        }
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "content.delta",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          turnId: context.turnState.turnId,
          ...(assistantBlockEntry?.block
            ? {
                itemId: asRuntimeItemId(assistantBlockEntry.block.itemId),
              }
            : {}),
          payload: {
            streamKind: "assistant_text",
            delta: deltaText,
          },
          providerRefs: nativeProviderRefs(context),
          raw: {
            source: "claude.sdk.message",
            method: "claude/stream_event/content_block_delta",
            payload: message,
          },
        });
        return;
      }

      if (event.delta.type === "input_json_delta") {
        const tool = context.inFlightTools.get(event.index);
        if (
          !tool ||
          typeof event.delta.partial_json !== "string" ||
          event.delta.partial_json.length === 0
        ) {
          return;
        }

        const wasComplete =
          tool.partialInputScan?.complete === true && !tool.partialInputScan.invalid;
        const partialInputScan = advancePartialJsonScan(
          tool.partialInputScan,
          event.delta.partial_json,
        );
        if (wasComplete && partialInputScan.complete && !partialInputScan.invalid) {
          return;
        }

        const partialInputJson = tool.partialInputJson + event.delta.partial_json;
        const parsedInput =
          partialInputScan.complete && !partialInputScan.invalid
            ? tryParseJsonRecord(partialInputJson)
            : undefined;
        const detail = parsedInput
          ? summarizeToolRequest(tool.toolName, parsedInput, { cwd: context.session.cwd })
          : tool.detail;
        let nextTool: ToolInFlight = {
          ...tool,
          partialInputJson: parsedInput ? "" : partialInputJson,
          partialInputScan,
          ...(parsedInput ? { input: parsedInput } : {}),
          ...(detail ? { detail } : {}),
        };

        const hasParsedInputKeys = parsedInput !== undefined && Object.keys(parsedInput).length > 0;
        const nextFingerprint =
          hasParsedInputKeys && tool.lastEmittedInputFingerprint !== undefined
            ? toolInputFingerprint(parsedInput)
            : undefined;
        context.inFlightTools.set(event.index, nextTool);
        if (parsedInput) {
          rememberShellCommand(context, nextTool);
        }

        if (
          !parsedInput ||
          !hasParsedInputKeys ||
          (tool.lastEmittedInputFingerprint !== undefined &&
            tool.lastEmittedInputFingerprint === nextFingerprint)
        ) {
          // Input JSON still streaming: file-change tools get a live
          // path + estimated +/- update instead of total silence.
          if (
            !parsedInput &&
            !wasComplete &&
            nextTool.itemType === "file_change" &&
            supportsPartialFileChangeStat(nextTool.toolName)
          ) {
            yield* emitPartialFileChangeProgress(context, event.index, nextTool, message);
          }
          return;
        }

        if (nextFingerprint !== undefined) {
          nextTool = {
            ...nextTool,
            lastEmittedInputFingerprint: nextFingerprint,
          };
          context.inFlightTools.set(event.index, nextTool);
        }

        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "item.updated",
          eventId: stamp.eventId,
          provider: PROVIDER,
          createdAt: stamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState
            ? {
                turnId: asCanonicalTurnId(context.turnState.turnId),
              }
            : {}),
          itemId: asRuntimeItemId(nextTool.itemId),
          payload: {
            itemType: nextTool.itemType,
            status: "inProgress",
            title: nextTool.title,
            ...(nextTool.detail ? { detail: nextTool.detail } : {}),
            data: {
              toolName: nextTool.toolName,
              input: nextTool.input,
            },
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: nextTool.itemId,
          }),
          raw: {
            source: "claude.sdk.message",
            method: "claude/stream_event/content_block_delta/input_json_delta",
            payload: message,
          },
        });

        // Emit plan update when TodoWrite input is parsed
        if (parsedInput && isTodoTool(nextTool.toolName)) {
          const planSteps = extractPlanStepsFromTodoInput(parsedInput);
          if (planSteps && planSteps.length > 0) {
            const planStamp = yield* makeEventStamp();
            yield* offerRuntimeEvent({
              type: "turn.plan.updated",
              eventId: planStamp.eventId,
              provider: PROVIDER,
              createdAt: planStamp.createdAt,
              threadId: context.session.threadId,
              ...(context.turnState
                ? {
                    turnId: asCanonicalTurnId(context.turnState.turnId),
                  }
                : {}),
              payload: {
                plan: planSteps,
              },
              providerRefs: nativeProviderRefs(context),
            });
          }
        }

        // The newer SDK task tracker drives the same plan UI: mirror
        // TaskCreate/TaskUpdate inputs into the session task list.
        if (parsedInput) {
          const trackerKind = taskTrackerToolKind(nextTool.toolName);
          if (
            trackerKind &&
            applyPlanTrackerToolInput(
              context.planTracker,
              trackerKind,
              nextTool.itemId,
              parsedInput,
            )
          ) {
            yield* emitPlanTrackerUpdated(context);
          }
        }
      }
      return;
    }

    if (event.type === "content_block_start") {
      const { index, content_block: block } = event;
      const isToolCall =
        block.type === "tool_use" ||
        block.type === "server_tool_use" ||
        block.type === "mcp_tool_use";
      yield* settleHeldNote(context, isToolCall, {
        method: "claude/stream_event/content_block_start",
        payload: message,
      });
      if (block.type === "thinking" || block.type === "redacted_thinking") {
        // A block still open at this index belongs to a message the SDK
        // abandoned: a retried request starts over at index 0.
        yield* completeThinkingBlock(context, index, {
          method: "claude/stream_event/content_block_start",
          payload: message,
        });
        yield* ensureThinkingBlock(context, index, message);
        if (context.turnState) {
          context.turnState.newestThinkingBlockIndex =
            block.type === "thinking" ? index : undefined;
        }
        return;
      }
      if (context.turnState) {
        context.turnState.newestThinkingBlockIndex = undefined;
      }
      if (block.type === "text") {
        yield* ensureAssistantTextBlock(context, index, {
          fallbackText: extractContentBlockText(block),
        });
        return;
      }
      if (!isToolCall) {
        return;
      }

      const toolName = block.name;
      const itemType = classifyToolItemType(toolName);
      const toolInput =
        typeof block.input === "object" && block.input !== null
          ? (block.input as Record<string, unknown>)
          : {};
      const itemId = block.id;
      const detail = summarizeToolRequest(toolName, toolInput, { cwd: context.session.cwd });
      const inputFingerprint =
        Object.keys(toolInput).length > 0 ? toolInputFingerprint(toolInput) : undefined;

      const tool: ToolInFlight = {
        itemId,
        itemType,
        toolName,
        title: titleForToolName(toolName, itemType),
        detail,
        input: toolInput,
        partialInputJson: "",
        ...(inputFingerprint ? { lastEmittedInputFingerprint: inputFingerprint } : {}),
      };
      context.inFlightTools.set(index, tool);
      rememberShellCommand(context, tool);

      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "item.started",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: "inProgress",
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: {
            toolName: tool.toolName,
            input: toolInput,
          },
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: tool.itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/stream_event/content_block_start",
          payload: message,
        },
      });

      // Task tracker calls that arrive with their full input up front (no
      // streaming deltas) must still drive the plan UI.
      if (Object.keys(toolInput).length > 0) {
        const trackerKind = taskTrackerToolKind(toolName);
        if (
          trackerKind &&
          applyPlanTrackerToolInput(context.planTracker, trackerKind, itemId, toolInput)
        ) {
          yield* emitPlanTrackerUpdated(context);
        }
      }
      return;
    }

    if (event.type === "content_block_stop") {
      const { index } = event;
      if (context.turnState?.thinkingBlocks.has(index)) {
        yield* completeThinkingBlock(context, index, {
          method: "claude/stream_event/content_block_stop",
          payload: message,
        });
        return;
      }
      const assistantBlock = context.turnState?.assistantTextBlocks.get(index);
      if (assistantBlock) {
        assistantBlock.streamClosed = true;
        yield* completeAssistantTextBlock(context, assistantBlock, {
          rawMethod: "claude/stream_event/content_block_stop",
          rawPayload: message,
        });
        return;
      }
      const tool = context.inFlightTools.get(index);
      if (!tool) {
        return;
      }
      if (tool.partialInputJson.length > 0) {
        context.inFlightTools.set(index, {
          ...tool,
          partialInputJson: "",
        });
      }
    }
  });

  /** Emits the current task-tracker mirror as a `turn.plan.updated` event so
   *  TaskCreate/TaskUpdate drive the plan UI exactly like TodoWrite lists. */
  const emitPlanTrackerUpdated = Effect.fn("emitPlanTrackerUpdated")(function* (
    context: ClaudeSessionContext,
  ) {
    const planSteps = planStepsFromPlanTracker(context.planTracker);
    const fingerprint = encodeJsonStringForDiagnostics(planSteps) ?? "";
    if (fingerprint === context.lastEmittedPlanTrackerFingerprint) {
      return;
    }
    context.lastEmittedPlanTrackerFingerprint = fingerprint;
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "turn.plan.updated",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState
        ? {
            turnId: asCanonicalTurnId(context.turnState.turnId),
          }
        : {}),
      payload: {
        plan: planSteps,
      },
      providerRefs: nativeProviderRefs(context),
    });
  });

  const clearForegroundBashDeadline = Effect.fn("clearForegroundBashDeadline")(function* (
    context: ClaudeSessionContext,
    taskId: string,
    toolUseId?: string,
  ) {
    const deadline = context.foregroundBashDeadlines.get(taskId);
    if (deadline !== undefined) {
      context.foregroundBashDeadlines.delete(taskId);
      yield* Fiber.interrupt(deadline.fiber);
    }
    if (toolUseId !== undefined) {
      context.foregroundBashToolUseIds.delete(toolUseId);
    }
  });

  /**
   * Tells the agent that Threadlines stopped its command. Claude Code's own
   * notice blames the user or the app and says to leave the command off, and it
   * waits for the next message, so an agent that ended its turn to wait for the
   * command would never hear of it. This note starts a turn when none is
   * running. That turn opens here, not at the reply's first words: a message the
   * user sends in between joins it, where a turn of its own would be ended by
   * the note's reply.
   */
  const noteStoppedCommand = Effect.fn("noteStoppedCommand")(function* (
    context: ClaudeSessionContext,
    command: {
      readonly taskId: string;
      readonly description: string | undefined;
      readonly ranByAgent: boolean;
      readonly reason: string;
    },
  ) {
    const who = command.ranByAgent ? "a command one of your agents ran" : "a command you ran";
    const text = [
      "This is an automatic note from Threadlines, not the user.",
      `Threadlines stopped ${who}${command.description ? `, "${command.description}"` : ""} (task ${command.taskId}), because ${command.reason}.`,
      "The user did not stop it, so it may run again.",
      "If its result is still needed, find out why it took so long first, then start it with run_in_background: true and a timeout that covers it.",
      // Only the main conversation can be written to from outside.
      ...(command.ranByAgent
        ? ["The agent that ran it may think the user stopped it. If it is still working, tell it."]
        : []),
    ].join(" ");
    if (context.pendingManualCompaction === undefined && context.activeCompaction === undefined) {
      yield* ensureSyntheticTurn(context);
    }
    yield* Queue.offer(context.promptQueue, {
      type: "message",
      message: buildUserMessage({ sdkContent: [{ type: "text", text }] }),
    });
  });

  /** Moves one command to the background, where it keeps running. False when
   *  Claude Code can't, or doesn't answer in time. */
  const moveCommandToBackground = (context: ClaudeSessionContext, toolUseId: string) => {
    const backgroundTasks = context.query.backgroundTasks?.bind(context.query);
    return backgroundTasks === undefined
      ? Effect.succeed(false)
      : Effect.tryPromise(() => backgroundTasks(toolUseId)).pipe(
          Effect.timeout(CLAUDE_FOREGROUND_BASH_MOVE_TIMEOUT),
          Effect.orElseSucceed(() => false),
        );
  };

  /**
   * Starts the countdown for a command the agent ran in the foreground. At its
   * end the command moves to the background and gets the longer limit there; one
   * that can't be moved, or runs past the longer limit, is stopped.
   */
  const scheduleForegroundBashDeadline = Effect.fn("scheduleForegroundBashDeadline")(function* (
    context: ClaudeSessionContext,
    taskId: string,
    toolUseId: string,
    movedToBackground: boolean,
  ): Effect.fn.Return<void> {
    const foregroundLimitMs = context.foregroundBashToolUseIds.get(toolUseId)?.limitMs;
    const running = context.foregroundBashDeadlines.get(taskId);
    // Neither: the agent asked for a background command, which keeps its own timeout.
    if (foregroundLimitMs === undefined && running === undefined) {
      return;
    }
    if (context.stopped || context.unawaitedBackgroundTaskIds.has(taskId)) {
      return;
    }
    if (running !== undefined) {
      if (!movedToBackground || running.movedToBackground) {
        return;
      }
      context.foregroundBashDeadlines.delete(taskId);
      yield* Fiber.interrupt(running.fiber);
    }
    const limitMs = movedToBackground
      ? movedBashMaxRuntimeMs
      : (foregroundLimitMs ?? foregroundBashMaxTimeoutMs);
    const graceMs = movedToBackground ? 0 : CLAUDE_FOREGROUND_BASH_GRACE_MS;
    const fiber = yield* Effect.sleep(Duration.millis(limitMs + graceMs)).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          if (!movedToBackground && (yield* moveCommandToBackground(context, toolUseId))) {
            // Claude Code's own report of the move ends this countdown and starts
            // the longer one. When the answer comes first, it starts here, also
            // for a call that later ones pushed out of the bounded map.
            context.foregroundBashDeadlines.delete(taskId);
            context.foregroundBashToolUseIds.set(toolUseId, { limitMs });
            yield* scheduleForegroundBashDeadline(context, taskId, toolUseId, true);
            return;
          }
          // Both, so a move reported after this can't start another countdown.
          context.foregroundBashDeadlines.delete(taskId);
          context.foregroundBashToolUseIds.delete(toolUseId);
          const ended = () =>
            completedTaskStatusFromClaudeStatus(context.tasks.get(taskId)?.status);
          const stopTask = context.query.stopTask;
          if (
            context.stopped ||
            context.unawaitedBackgroundTaskIds.has(taskId) ||
            ended() !== undefined ||
            stopTask === undefined
          ) {
            return;
          }
          const stopped = yield* Effect.tryPromise(() => stopTask.call(context.query, taskId)).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          // While the stop was on its way the session closed, or the command
          // finished by itself: nothing to report.
          const outcome = ended();
          if (context.stopped || outcome === "completed" || outcome === "failed") {
            return;
          }
          const minutes = Math.max(1, Math.round(limitMs / 60_000));
          const reason = movedToBackground
            ? `it was still running ${minutes} minutes after it moved to the background`
            : `it ran past its ${minutes}-minute limit`;
          const task = context.tasks.get(taskId);
          const description = task?.description?.slice(0, 120);
          const name = description ? `"${description}"` : "a command";
          if (!stopped) {
            yield* emitRuntimeWarning(
              context,
              `Threadlines couldn't stop ${name}, and ${reason}. Cancel the turn or stop it from the running tasks.`,
            );
            return;
          }
          yield* emitRuntimeWarning(
            context,
            `Threadlines stopped ${name} because ${reason}. The agent was told and can run it again.`,
          );
          yield* noteStoppedCommand(context, {
            taskId,
            description,
            ranByAgent: task?.ownerAgentToolUseId !== undefined,
            reason,
          });
        }),
      ),
      Effect.ignore,
      Effect.forkIn(adapterScope),
    );
    context.foregroundBashDeadlines.set(taskId, { fiber, movedToBackground });
  });

  const emitTaskStartedOnce = Effect.fn("emitTaskStartedOnce")(function* (
    context: ClaudeSessionContext,
    task: {
      readonly taskId: string;
      readonly description?: string;
      readonly toolUseId?: string;
      readonly subagentType?: string;
      readonly taskType?: string;
      readonly ownerAgentToolUseId?: string;
      readonly isBackgrounded?: boolean;
      readonly spawnDepth?: number;
      readonly ambient?: boolean;
    },
    message: SDKMessage,
  ) {
    const previous = context.tasks.get(task.taskId);
    // A settled task that starts again under a different call is the same
    // task running again: the model revived a background agent with
    // `SendMessage`, and the SDK reports the new run under the resuming call.
    // A process that only ever saw the agent's "no completion record" notice
    // after a restart has nothing else to go on, so the start edge itself
    // re-opens the run; the completion that follows pairs with this start.
    // The SDK also replays a finished task's start under its original call
    // alongside legacy result fallbacks; that is a duplicate, not a run.
    if (completedTaskStatusFromClaudeStatus(previous?.status) !== undefined) {
      if (task.toolUseId === undefined || task.toolUseId === previous?.toolUseId) {
        return false;
      }
      context.startedTaskIds.delete(task.taskId);
    }
    context.tasks.set(task.taskId, {
      ...previous,
      ...(task.description ? { description: task.description } : {}),
      ...(task.toolUseId && !previous?.toolUseId ? { toolUseId: task.toolUseId } : {}),
      ...(task.subagentType ? { subagentType: task.subagentType } : {}),
      ...(task.taskType ? { taskType: task.taskType } : {}),
      ...(task.ownerAgentToolUseId ? { ownerAgentToolUseId: task.ownerAgentToolUseId } : {}),
      ...(task.ambient === true ? { ambient: true } : {}),
      status: "running",
    });
    if (context.startedTaskIds.has(task.taskId)) {
      return false;
    }
    context.startedTaskIds.add(task.taskId);

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "task.started",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      payload: {
        taskId: RuntimeTaskId.make(task.taskId),
        ...(task.description ? { description: task.description } : {}),
        ...(task.taskType ? { taskType: task.taskType } : {}),
        ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
        ...(task.subagentType ? { subagentType: task.subagentType } : {}),
        ...(task.ownerAgentToolUseId ? { ownerAgentToolUseId: task.ownerAgentToolUseId } : {}),
        ...(task.isBackgrounded !== undefined ? { isBackgrounded: task.isBackgrounded } : {}),
        ...(task.spawnDepth !== undefined ? { spawnDepth: task.spawnDepth } : {}),
        ...(task.ambient === true ? { ambient: true } : {}),
        // Ambient housekeeping never counts as pending background work.
        ...(context.backgroundTaskSnapshotObserved || task.ambient === true
          ? { pendingCountManagedBySnapshot: true }
          : {}),
        ...stoppableTaskFlag(context, task.ambient),
      },
      providerRefs: nativeProviderRefs(context),
      raw: {
        source: "claude.sdk.message",
        method: sdkNativeMethod(message),
        payload: message,
      },
    });
    // A `codex exec` launched into the background is a second agent, not a
    // shell command; promoting it here gives it the same row every other
    // subagent gets. Never allowed to disturb the task stream above.
    yield* guardCodexExecFailure(
      "claude.codex-exec.promote-failed",
      promoteCodexExecTask(context, task),
    );
    return true;
  });

  const emitTaskCompletedOnce = Effect.fn("emitTaskCompletedOnce")(function* (
    context: ClaudeSessionContext,
    task: {
      readonly taskId: string;
      readonly status: "completed" | "failed" | "stopped";
      readonly summary?: string;
      readonly toolUseId?: string;
      readonly usage?: unknown;
      /**
       * Set when Claude Code closes a task an earlier process started (it
       * found no end for it at resume): its type comes from the notice, and
       * the thread's count of running tasks, reset when that process went
       * away, never counted it.
       */
      readonly closedAtResume?: { readonly taskType: string | undefined };
    },
    message: SDKMessage,
  ) {
    const previous = context.tasks.get(task.taskId);
    if (completedTaskStatusFromClaudeStatus(previous?.status) !== undefined) {
      return false;
    }
    yield* clearForegroundBashDeadline(context, task.taskId, task.toolUseId ?? previous?.toolUseId);

    context.tasks.set(task.taskId, {
      ...previous,
      status:
        task.status === "completed" ? "completed" : task.status === "failed" ? "failed" : "killed",
    });
    const ownerAgentToolUseId = previous?.ownerAgentToolUseId;
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "task.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      payload: {
        taskId: RuntimeTaskId.make(task.taskId),
        status: task.status,
        ...(task.summary ? { summary: task.summary } : {}),
        ...(previous?.taskType
          ? { taskType: previous.taskType }
          : task.closedAtResume?.taskType
            ? { taskType: task.closedAtResume.taskType }
            : {}),
        ...(task.usage !== undefined ? { usage: task.usage } : {}),
        ...(task.toolUseId ? { toolUseId: task.toolUseId } : {}),
        ...(ownerAgentToolUseId ? { ownerAgentToolUseId } : {}),
        ...(context.backgroundTaskSnapshotObserved ||
        previous?.ambient === true ||
        (task.closedAtResume !== undefined && previous === undefined)
          ? { pendingCountManagedBySnapshot: true }
          : {}),
      },
      providerRefs: nativeProviderRefs(context),
      raw: {
        source: "claude.sdk.message",
        method: sdkNativeMethod(message),
        payload: message,
      },
    });
    // Settles alongside the single task completion, so a promoted row leaves
    // "running" exactly when the task does — including when its rollout was
    // never found and the row has nothing else to settle on.
    yield* guardCodexExecFailure(
      "claude.codex-exec.settle-failed",
      settleCodexExecRun(context, { taskId: task.taskId, status: task.status }),
    );
    return true;
  });

  const emitSubagentMetadata = (
    context: ClaudeSessionContext,
    payload: SubagentMetadataUpdatedPayload,
  ) =>
    Effect.gen(function* () {
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "subagent.metadata.updated",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        payload,
        providerRefs: nativeProviderRefs(context),
      });
    });

  /** The run's prompt, for a row that does not yet say what it was asked. */
  const takeCodexExecPrompt = (
    run: CodexExecRun,
    lines: ReadonlyArray<string>,
  ): { readonly objective?: string } => {
    const objective = run.hasObjective ? null : readCodexExecPrompt(lines);
    if (objective === null) {
      return {};
    }
    run.hasObjective = true;
    return { objective };
  };

  /**
   * Attribute a started `codex exec` run to the rollout file it is writing and
   * report what that file says about the run.
   *
   * Leaves the run without a rollout while the file has not appeared yet, which
   * is the normal state for the first second or two of a run.
   */
  const resolveCodexExecRollout = Effect.fn("resolveCodexExecRollout")(function* (
    context: ClaudeSessionContext,
    run: CodexExecRun,
  ) {
    const match = yield* findCodexExecRollout({
      sessionsRoot: codexExecSessionsRoot(claudeEnvironment, path),
      cwd: run.cwd,
      notBeforeMs: run.startedAtMs - CODEX_EXEC_ROLLOUT_START_SLACK_MS,
      claimedPaths: context.claimedCodexExecRolloutPaths,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catch(() => Effect.succeed(null)),
    );
    if (!match) {
      return;
    }
    context.claimedCodexExecRolloutPaths.add(match.rolloutPath);
    run.rolloutPath = match.rolloutPath;

    const lines = yield* readCodexExecRolloutLines(match.rolloutPath).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );
    const turnContext = readCodexExecTurnContext(lines);
    const agentId = codexExecAgentId(match.sessionId);
    // States no status: the run may have settled while its file was read, and
    // "running" here would bring its row back to life for good.
    yield* emitSubagentMetadata(context, {
      callId: run.toolUseId,
      agentThreadId: agentId,
      transcriptAgentId: agentId,
      agentProvider: CODEX_EXEC_SUBAGENT_PROVIDER,
      ...takeCodexExecPrompt(run, lines),
      ...(turnContext?.model
        ? {
            model: turnContext.model,
            resolvedModel: turnContext.model,
            modelSource: "provider" as const,
          }
        : {}),
      ...(turnContext?.reasoningEffort
        ? {
            reasoningEffort: turnContext.reasoningEffort,
            reasoningEffortSource: "provider" as const,
          }
        : {}),
    });
  });

  /** Backs off until the rollout has appeared and, for a run with no
   *  description, holds the prompt. Forked as a child of the session's stream
   *  fiber, so it dies when the session does. */
  const pollCodexExecRollout = Effect.fn("pollCodexExecRollout")(function* (
    context: ClaudeSessionContext,
    run: CodexExecRun,
  ) {
    for (const delay of CODEX_EXEC_ROLLOUT_POLL_DELAYS_MS) {
      yield* Effect.sleep(Duration.millis(delay));
      if (run.settled || context.stopped) {
        return;
      }
      if (run.rolloutPath === null) {
        yield* resolveCodexExecRollout(context, run);
      } else {
        const prompt = takeCodexExecPrompt(
          run,
          yield* readCodexExecRolloutLines(run.rolloutPath).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          ),
        );
        if (prompt.objective) {
          yield* emitSubagentMetadata(context, { callId: run.toolUseId, ...prompt });
        }
      }
      if (run.rolloutPath !== null && run.hasObjective) {
        return;
      }
    }
  });

  /**
   * Promote a background `codex exec` command into a subagent row.
   *
   * The row is emitted before anything is known beyond the command line, so it
   * appears the moment the task starts; the rollout poll fills in the model,
   * the effort and the transcript id as soon as codex has written them.
   */
  const startCodexExecRun = Effect.fn("startCodexExecRun")(function* (
    context: ClaudeSessionContext,
    input: {
      readonly taskId: string;
      readonly toolUseId: string;
      readonly description?: string;
      readonly invocation: CodexExecInvocation;
    },
  ) {
    const cwd = context.session.cwd;
    if (!cwd || context.codexExecRuns.has(input.taskId)) {
      return;
    }
    // With no description of its own, the SDK describes a task by its command
    // line, which says how the run was launched rather than what it is for.
    const description =
      input.description && matchCodexExecCommand(input.description) === null
        ? input.description
        : undefined;
    const objective = description ?? input.invocation.prompt;
    const run: CodexExecRun = {
      taskId: input.taskId,
      toolUseId: input.toolUseId,
      startedAtMs: Date.now(),
      cwd,
      rolloutPath: null,
      hasObjective: objective !== undefined,
      settled: false,
    };
    context.codexExecRuns.set(input.taskId, run);
    // The task list usually reaches the snapshot before the task is known to
    // be codex, so it may have gone out as a command, even one released by the
    // user moving on. An agent is always awaited: republish it as one.
    context.unawaitedBackgroundTaskIds.delete(input.taskId);
    if (context.backgroundTasks.some((task) => task.taskId === input.taskId)) {
      yield* publishBackgroundTasks(context);
    }

    const { model, reasoningEffort } = input.invocation;
    yield* emitSubagentMetadata(context, {
      callId: input.toolUseId,
      status: "running",
      agentRole: CODEX_EXEC_SUBAGENT_ROLE,
      agentProvider: CODEX_EXEC_SUBAGENT_PROVIDER,
      ...(objective ? { objective } : {}),
      ...(model ? { model, modelSource: "explicit" as const } : {}),
      ...(reasoningEffort ? { reasoningEffort, reasoningEffortSource: "explicit" as const } : {}),
    });
    yield* Effect.forkChild(pollCodexExecRollout(context, run));
  });

  /** Settles a promoted run's row when its task ends, with codex's own last
   *  message as the result when the rollout can be read. */
  const settleCodexExecRun = Effect.fn("settleCodexExecRun")(function* (
    context: ClaudeSessionContext,
    input: {
      readonly taskId: string;
      readonly status: "completed" | "failed" | "stopped";
    },
  ) {
    const run = context.codexExecRuns.get(input.taskId);
    if (!run || run.settled) {
      return;
    }
    run.settled = true;
    context.codexExecRuns.delete(input.taskId);
    // Codex writes its final message before the shell exits, so the file that
    // never showed up during the poll is usually there by now.
    if (run.rolloutPath === null) {
      yield* resolveCodexExecRollout(context, run);
    }
    const lines =
      run.rolloutPath === null
        ? []
        : yield* readCodexExecRolloutLines(run.rolloutPath).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          );
    const resultBody = readCodexExecFinalMessage(lines);
    const createdAt = yield* nowIso;
    yield* emitSubagentMetadata(context, {
      callId: run.toolUseId,
      status:
        input.status === "failed"
          ? "failed"
          : input.status === "stopped"
            ? "interrupted"
            : "completed",
      ...takeCodexExecPrompt(run, lines),
      ...(resultBody ? { resultBody, resultCreatedAt: createdAt } : {}),
    });
  });

  /**
   * Whether a started background task is a `codex exec` run, and if so, the
   * row it should be promoted to.
   *
   * Every failure here degrades to today's behavior — a plain background run
   * row — rather than disturbing task handling, which is why the whole path is
   * guarded rather than allowed to fail the message.
   */
  const promoteCodexExecTask = Effect.fn("promoteCodexExecTask")(function* (
    context: ClaudeSessionContext,
    task: {
      readonly taskId: string;
      readonly description?: string;
      readonly toolUseId?: string;
      readonly subagentType?: string;
      readonly taskType?: string;
    },
  ) {
    if (task.taskType !== "local_bash" || task.subagentType !== undefined || !task.toolUseId) {
      return;
    }
    const command = context.bashCommandsByToolUseId.get(task.toolUseId);
    const invocation = command ? matchCodexExecCommand(command) : null;
    if (!invocation) {
      return;
    }
    yield* startCodexExecRun(context, {
      taskId: task.taskId,
      toolUseId: task.toolUseId,
      ...(task.description ? { description: task.description } : {}),
      invocation,
    });
  });

  // A background subagent's Task tool_result is only a launch acknowledgment;
  // the agent's real final message arrives later inside a <task-notification>
  // user message. Replay it as a completion of the originating tool item so
  // consumers see the agent's actual output attached to the original call.
  // The in-memory launch record does not survive session restarts, so a
  // notification without one still completes a synthesized collab-agent item
  // keyed by the notification's tool_use_id — dropping it would silently lose
  // the agent's only output.
  const emitCollabAgentNotificationResult = Effect.fn("emitCollabAgentNotificationResult")(
    function* (
      context: ClaudeSessionContext,
      notification: ClaudeTaskNotification,
      message: SDKMessage,
    ) {
      if (!notification.toolUseId) {
        return;
      }
      const knownTask = context.tasks.get(notification.taskId);
      // A resumed agent notifies under the call that revived it; its row and
      // its result belong to the spawn item, which the task snapshot still
      // names.
      const spawnToolUseId = knownTask?.toolUseId ?? notification.toolUseId;
      const tool =
        context.collabAgentToolsByItemId.get(notification.toolUseId) ??
        context.collabAgentToolsByItemId.get(spawnToolUseId);
      // Background commands notify through the same channel; only agent tasks
      // get their notification replayed as a collab-agent completion.
      const isAgentTask =
        tool !== undefined ||
        isClaudeAgentTaskType(knownTask?.taskType) ||
        knownTask?.subagentType !== undefined ||
        isAgentTaskNotificationSummary(notification.summary);
      const itemId = tool?.itemId ?? spawnToolUseId;
      if (!isAgentTask || context.completedCollabAgentItemIds.has(itemId)) {
        return;
      }
      context.completedCollabAgentItemIds.add(itemId);
      const detail = tool?.detail ?? notification.summary;

      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "item.completed",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        itemId: asRuntimeItemId(itemId),
        payload: {
          itemType: tool?.itemType ?? "collab_agent_tool_call",
          status: notification.status === "completed" ? "completed" : "failed",
          title: tool?.title ?? "Subagent task",
          ...(detail ? { detail } : {}),
          data: {
            toolName: tool?.toolName ?? "Agent",
            input: tool?.input ?? {},
            ...(notification.result
              ? {
                  result: {
                    type: "tool_result",
                    tool_use_id: itemId,
                    content: [{ type: "text", text: notification.result }],
                  },
                }
              : {}),
            taskNotification: {
              taskId: notification.taskId,
              status: notification.status,
              ...(notification.summary ? { summary: notification.summary } : {}),
            },
          },
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/user",
          payload: message,
        },
      });
    },
  );

  const emitCollabAgentStructuredResult = Effect.fn("emitCollabAgentStructuredResult")(function* (
    context: ClaudeSessionContext,
    tool: ToolInFlight,
    toolResult: ReturnType<typeof toolResultBlocksFromUserMessage>[number],
    structuredResult: Extract<ClaudeStructuredAgentToolResult, { status: "completed" }>,
    message: SDKMessage,
  ) {
    if (context.structuredCompletedCollabAgentItemIds.has(tool.itemId)) {
      return;
    }
    context.structuredCompletedCollabAgentItemIds.add(tool.itemId);
    context.completedCollabAgentItemIds.add(tool.itemId);

    const linkedTaskEntry = Array.from(context.tasks.entries()).find(
      ([, task]) => task.toolUseId === tool.itemId,
    );
    const taskId = linkedTaskEntry?.[0];
    const task = linkedTaskEntry?.[1];
    if (task && taskId && completedTaskStatusFromClaudeStatus(task.status) === undefined) {
      yield* emitTaskCompletedOnce(
        context,
        {
          taskId,
          status: "completed",
          ...(structuredResult.resultText ? { summary: structuredResult.resultText } : {}),
          toolUseId: tool.itemId,
        },
        message,
      );
    }

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "item.completed",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      itemId: asRuntimeItemId(tool.itemId),
      payload: {
        itemType: "collab_agent_tool_call",
        status: "completed",
        title: tool.title,
        ...(tool.detail ? { detail: tool.detail } : {}),
        data: {
          toolName: tool.toolName,
          input: tool.input,
          result: toolResultBlockWithStructuredAgentOutput(toolResult, structuredResult),
          structuredResult: structuredResult.raw,
          taskNotification: {
            ...(taskId ? { taskId } : {}),
            status: "completed",
          },
        },
      },
      providerRefs: nativeProviderRefs(context, {
        providerItemId: tool.itemId,
      }),
      raw: {
        source: "claude.sdk.message",
        method: "claude/user",
        payload: message,
      },
    });
  });

  /**
   * Re-opens a background agent the model revived by sending it a message.
   *
   * Everything about the agent's previous run is settled by the time the
   * `SendMessage` goes out: its roster row reads completed, its task is
   * terminal, and both the result replay and the live-text forwarder stop at
   * item ids they have already finished. Clearing that bookkeeping lets the run
   * the model just started report as its own — the SDK repeats `task_started`
   * under the same task id, which settles the row again when it ends.
   *
   * Does nothing when the target is not a background agent this session
   * launched. A teammate name, a cross-session address or a cloud task must
   * never invent a row for an agent this thread cannot show.
   */
  const reviveResumedSubagent = Effect.fn("reviveResumedSubagent")(function* (
    context: ClaudeSessionContext,
    agentId: string,
  ) {
    const itemId = context.backgroundAgentSpawnsByAgentId.get(agentId);
    if (!itemId) {
      return;
    }
    context.completedCollabAgentItemIds.delete(itemId);
    context.structuredCompletedCollabAgentItemIds.delete(itemId);

    const settled = Array.from(context.tasks.entries()).find(
      ([, task]) =>
        task.toolUseId === itemId && completedTaskStatusFromClaudeStatus(task.status) !== undefined,
    );
    if (settled) {
      const [taskId, task] = settled;
      context.tasks.set(taskId, { ...task, status: "running" });
      // The start edge the SDK repeats for the new run is what pairs with its
      // completion, so the pending background count rises before it falls.
      context.startedTaskIds.delete(taskId);
    }

    const tool = context.collabAgentToolsByItemId.get(itemId);
    const role = nonEmptyString(tool?.input.subagent_type);
    const objective = nonEmptyString(tool?.input.description);
    yield* emitSubagentMetadata(context, {
      callId: itemId,
      agentThreadId: itemId,
      status: "running",
      ...(role ? { agentRole: role } : {}),
      ...(objective ? { objective } : {}),
    });
  });

  /**
   * The checkout an edit by the session's own agent shows it working in, when
   * that is not where it last reported working. A helper's edits never get
   * here: subagent messages are routed to the helper's item before the main
   * handlers, so an isolated subagent's worktree never moves the thread.
   */
  const editedCheckoutMove = Effect.fn("editedCheckoutMove")(function* (
    context: ClaudeSessionContext,
    tool: ToolInFlight,
  ) {
    const configuredCwd = context.session.cwd;
    if (!CLAUDE_FILE_EDIT_TOOLS.has(tool.toolName) || configuredCwd === undefined) {
      return undefined;
    }
    const filePath = tool.input.file_path ?? tool.input.notebook_path;
    if (typeof filePath !== "string" || !path.isAbsolute(filePath)) {
      return undefined;
    }
    const checkout = yield* resolveEditedCheckout({ filePath, configuredCwd }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    return checkout === undefined ||
      areFilesystemPathsEqual(checkout, context.reportedCwd ?? configuredCwd)
      ? undefined
      : checkout;
  });

  /**
   * The session's MCP tools and their apps (ClaudeMcpApps.ts). Read again
   * when never read, when `force`d, or when `toolName` is missing from a read
   * older than CLAUDE_MCP_TOOLS_STALE_MS (a server may still have been
   * connecting). Undefined when the CLI cannot say, or did not in time.
   */
  const readClaudeMcpTools = (
    context: ClaudeSessionContext,
    options: { readonly toolName?: string; readonly force?: boolean },
  ) =>
    Effect.gen(function* () {
      const state = context.mcpApps;
      const mcpServerStatus = context.query.mcpServerStatus;
      if (mcpServerStatus === undefined) return undefined;
      const missing = options.toolName !== undefined && !state.tools.has(options.toolName);
      const stale = Date.now() - state.readAtMs > CLAUDE_MCP_TOOLS_STALE_MS;
      if (!options.force && state.readAtMs > 0 && !(missing && stale)) return state.tools;
      const read = yield* Effect.tryPromise(() => mcpServerStatus.call(context.query)).pipe(
        Effect.timeoutOption(CLAUDE_MCP_TOOLS_READ_TIMEOUT),
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isNone(read)) return undefined;
      state.tools = claudeMcpToolApps(read.value);
      state.readAtMs = Date.now();
      return state.tools;
    });

  /** A finished MCP tool call whose tool ships an app, as the step's
   *  `mcpApp`; undefined for any other call. Its
   *  structured content and `_meta` are only in `tool_use_result`. */
  const claudeMcpAppCall = (
    context: ClaudeSessionContext,
    tool: ToolInFlight,
    toolResult: { readonly block: Record<string, unknown>; readonly isError: boolean },
    toolUseResult: unknown,
  ) =>
    Effect.gen(function* () {
      const tools = yield* readClaudeMcpTools(context, { toolName: tool.toolName });
      const app = tools?.get(tool.toolName);
      const resourceUri = app?.ui?.resourceUri;
      if (!app || !resourceUri) return undefined;
      const structured =
        toolUseResult !== null && typeof toolUseResult === "object"
          ? (toolUseResult as { readonly structuredContent?: unknown; readonly _meta?: unknown })
          : undefined;
      return {
        server: app.server,
        tool: app.tool,
        resourceUri,
        arguments: tool.input,
        result: claudeMcpToolResult({
          content: toolResult.block.content,
          structuredContent: structured?.structuredContent,
          isError: toolResult.isError,
          meta: structured?._meta,
        }),
      } satisfies RuntimeMcpAppCall;
    });

  const handleUserMessage = Effect.fn("handleUserMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "user") {
      return;
    }

    const toolResults = toolResultBlocksFromUserMessage(message);
    // SDKUserMessage.tool_use_result describes the matching Agent/Task output
    // but does not carry its tool_use_id. Current SDK messages contain one
    // tool_result when this field is present; do not guess if that changes.
    const structuredAgentResult =
      toolResults.length === 1 ? structuredAgentToolResultFromUserMessage(message) : undefined;
    // A background launch is the only place the SDK states the agent id the
    // model addresses later with `SendMessage`. Remember which spawn owns it.
    const launchedToolResult = toolResults[0];
    if (structuredAgentResult?.status === "async_launched" && launchedToolResult) {
      context.backgroundAgentSpawnsByAgentId.set(
        structuredAgentResult.agentId,
        launchedToolResult.toolUseId,
      );
    }
    for (const toolResult of toolResults) {
      const toolEntry = Array.from(context.inFlightTools.entries()).find(
        ([, tool]) => tool.itemId === toolResult.toolUseId,
      );
      if (!toolEntry) {
        const completedTool = context.collabAgentToolsByItemId.get(toolResult.toolUseId);
        if (completedTool && structuredAgentResult?.status === "completed") {
          yield* emitCollabAgentStructuredResult(
            context,
            completedTool,
            toolResult,
            structuredAgentResult,
            message,
          );
        } else if (structuredAgentResult?.status === "completed") {
          // A resumed CLI process can deliver the structured final result after
          // the in-memory launch record was lost. Preserve the result on a
          // stable synthesized item instead of silently dropping it.
          yield* emitCollabAgentStructuredResult(
            context,
            {
              itemId: toolResult.toolUseId,
              itemType: "collab_agent_tool_call",
              toolName: "Agent",
              title: "Subagent task",
              input: {},
              partialInputJson: "",
            },
            toolResult,
            structuredAgentResult,
            message,
          );
        }
        continue;
      }

      const [index, tool] = toolEntry;
      // A check-back's exact time, reason and job id are only in the
      // scheduling tool's own result (one tool_result per such message). The
      // change is published at once: Stop must see it if the turn never
      // reaches Claude's own report at its end.
      if (
        (tool.toolName === "ScheduleWakeup" ||
          tool.toolName === "CronCreate" ||
          tool.toolName === "CronDelete") &&
        toolResults.length === 1 &&
        !toolResult.isError
      ) {
        const call = {
          toolName: tool.toolName,
          input: tool.input,
          result: (message as { readonly tool_use_result?: unknown }).tool_use_result,
        };
        recordClaudeScheduleTool(context.checkBacks, call);
        const checkBacks = claudeCheckBacksAfterScheduleTool(
          context.checkBacks,
          call,
          Date.now(),
          nonEmptyString(claudeEnvironment.TZ),
        );
        if (checkBacks !== undefined) yield* emitCheckBacksUpdated(context, checkBacks);
      }
      if (tool.itemType === "collab_agent_tool_call") {
        // Background agents settle after this tool_result; keep the launch so
        // a later task notification can complete the item with the real result.
        context.collabAgentToolsByItemId.set(tool.itemId, tool);
        if (structuredAgentResult?.status === "completed") {
          context.structuredCompletedCollabAgentItemIds.add(tool.itemId);
          context.completedCollabAgentItemIds.add(tool.itemId);
        }
      }
      const itemStatus = toolResult.isError ? "failed" : "completed";
      // A tool that ships an app shows it under its step. Its structured
      // content is only in `tool_use_result` (one tool_result per message).
      const mcpApp =
        tool.itemType === "mcp_tool_call" && isMcpToolName(tool.toolName)
          ? yield* claudeMcpAppCall(
              context,
              tool,
              toolResult,
              toolResults.length === 1
                ? (message as { readonly tool_use_result?: unknown }).tool_use_result
                : undefined,
            )
          : undefined;
      const fileChangeStat = context.fileChangeStatsByToolUseId.get(toolResult.toolUseId);
      context.fileChangeStatsByToolUseId.delete(toolResult.toolUseId);
      const toolData = {
        toolName: tool.toolName,
        input: tool.input,
        result: toolResultBlockWithStructuredAgentOutput(
          toolResult,
          tool.itemType === "collab_agent_tool_call" ? structuredAgentResult : undefined,
        ),
        ...(tool.itemType === "collab_agent_tool_call" && structuredAgentResult
          ? { structuredResult: structuredAgentResult.raw }
          : {}),
        ...(fileChangeStat ? { changes: [fileChangeStat] } : {}),
      };

      // Tool results settle the call immediately below via `item.completed`
      // with the same `toolData`; emitting an extra `item.updated` first would
      // store every tool result (including base64 images) twice.
      const streamKind = toolResultStreamKind(tool.itemType);
      if (streamKind && toolResult.text.length > 0 && context.turnState) {
        const deltaStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "content.delta",
          eventId: deltaStamp.eventId,
          provider: PROVIDER,
          createdAt: deltaStamp.createdAt,
          threadId: context.session.threadId,
          turnId: context.turnState.turnId,
          itemId: asRuntimeItemId(tool.itemId),
          payload: {
            streamKind,
            delta: toolResult.text,
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: tool.itemId,
          }),
          raw: {
            source: "claude.sdk.message",
            method: "claude/user",
            payload: message,
          },
        });
      }

      const completedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "item.completed",
        eventId: completedStamp.eventId,
        provider: PROVIDER,
        createdAt: completedStamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        itemId: asRuntimeItemId(tool.itemId),
        payload: {
          itemType: tool.itemType,
          status: itemStatus,
          title: tool.title,
          ...(tool.detail ? { detail: tool.detail } : {}),
          data: toolData,
          ...(mcpApp ? { mcpApp } : {}),
        },
        providerRefs: nativeProviderRefs(context, {
          providerItemId: tool.itemId,
        }),
        raw: {
          source: "claude.sdk.message",
          method: "claude/user",
          payload: message,
        },
      });

      // A launched workflow's result is the only place its run id and the
      // folders of its script and transcripts are named.
      if (tool.toolName === "Workflow" && toolResults.length === 1) {
        const launch = claudeWorkflowLaunch((message as SDKUserMessage).tool_use_result);
        if (launch) {
          const known = context.tasks.get(launch.taskId);
          context.tasks.set(launch.taskId, {
            ...known,
            taskType: known?.taskType ?? "local_workflow",
            toolUseId: known?.toolUseId ?? tool.itemId,
          });
          yield* emitWorkflowRunUpdate(
            context,
            context.workflowRuns.launched(launch, tool.itemId),
            message,
          );
        }
      }

      // TaskCreate results reveal the assigned task id; TaskList results are
      // an authoritative snapshot. Both keep the plan mirror in sync.
      const trackerKind = taskTrackerToolKind(tool.toolName);
      if (
        trackerKind &&
        applyPlanTrackerToolResult(context.planTracker, trackerKind, tool.itemId, toolResult)
      ) {
        yield* emitPlanTrackerUpdated(context);
      }

      // EnterWorktree/ExitWorktree move the session's working directory
      // mid-turn; report it immediately instead of waiting for the next
      // session init. A parse miss is safe — the next init self-corrects.
      // An edit is the evidence for the same move made by hand (`cd` and
      // absolute paths), which nothing else reports; it counts only when it
      // lands in a different checkout than the one last reported.
      if (!toolResult.isError) {
        const movedCwd =
          tool.toolName === "EnterWorktree"
            ? parseEnterWorktreeCwd(tool.input, toolResult.text)
            : tool.toolName === "ExitWorktree"
              ? context.session.cwd
              : yield* editedCheckoutMove(context, tool);
        if (movedCwd !== undefined && movedCwd.length > 0) {
          context.reportedCwd = movedCwd;
          const cwdStamp = yield* makeEventStamp();
          yield* offerRuntimeEvent({
            type: "session.cwd.changed",
            eventId: cwdStamp.eventId,
            provider: PROVIDER,
            createdAt: cwdStamp.createdAt,
            threadId: context.session.threadId,
            ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
            payload: {
              cwd: movedCwd,
              reason:
                tool.toolName === "EnterWorktree"
                  ? "worktree-entered"
                  : tool.toolName === "ExitWorktree"
                    ? "worktree-exited"
                    : "file-edited",
            },
            providerRefs: nativeProviderRefs(context),
            raw: {
              source: "claude.sdk.message",
              method: "claude/user",
              payload: message,
            },
          });
        }
      }

      context.inFlightTools.delete(index);
    }

    // Prefer structured Agent/Task output when both representations are
    // present on the same SDK message; the XML notification remains a
    // backward-compatible fallback for older Claude processes.
    for (const notification of taskNotificationsFromUserMessage(message)) {
      yield* emitCollabAgentNotificationResult(context, notification, message);
    }
  });

  // Goals: `/goal` commands in, transcript records out (see ClaudeGoals.ts).

  const emitGoalState = Effect.fn("emitGoalState")(function* (
    context: ClaudeSessionContext,
    goal: ClaudeGoalState | null,
  ) {
    if (!context.goalsTracked) {
      return;
    }
    const stamp = yield* makeEventStamp();
    const base = {
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      providerRefs: nativeProviderRefs(context),
    };
    yield* offerRuntimeEvent(
      goal === null
        ? { ...base, type: "goal.cleared", payload: {} }
        : {
            ...base,
            type: "goal.updated",
            payload: { goal: claudeGoalSnapshot(goal, Date.now()) },
          },
    );
  });

  const applyGoalRecords = Effect.fn("applyGoalRecords")(function* (
    context: ClaudeSessionContext,
    records: ReadonlyArray<ClaudeGoalRecord>,
  ) {
    if (records.length === 0) {
      return;
    }
    const now = yield* nowIso;
    const next = records.reduce<ClaudeGoalState | null>(
      (goal, goalRecord) => applyClaudeGoalRecord(goal, goalRecord, now),
      context.goal,
    );
    if (sameClaudeGoalState(context.goal, next)) {
      return;
    }
    context.goal = next;
    yield* emitGoalState(context, next);
  });

  /** Drop timed-out goal commands that never received a reply within their TTL. */
  const pruneLateGoalCommands = (context: ClaudeSessionContext, nowMs: number): void => {
    if (context.lateGoalCommands.length === 0) return;
    const cutoff = nowMs - CLAUDE_LATE_GOAL_COMMAND_TTL_MS;
    if (context.lateGoalCommands.some((entry) => entry.sentAtMs < cutoff)) {
      context.lateGoalCommands = context.lateGoalCommands.filter(
        (entry) => entry.sentAtMs >= cutoff,
      );
    }
  };

  /** Whether the transcript may hold goal news Threadlines has not read. */
  const goalInPlay = (context: ClaudeSessionContext): boolean => {
    const nowMs = Date.now();
    pruneLateGoalCommands(context, nowMs);
    return (
      context.goalsTracked &&
      !context.stopped &&
      (context.goal?.status === "active" ||
        context.goalCommand !== undefined ||
        context.lateGoalCommands.length > 0 ||
        nowMs < context.goalWatchUntilMs)
    );
  };

  /** Fold the goal records Claude appended since the last read. */
  const readGoalTranscript = (context: ClaudeSessionContext) =>
    context.goalsTracked
      ? context.goalReadLock.withPermit(readGoalTranscriptUnlocked(context))
      : Effect.void;

  const readGoalTranscriptUnlocked = Effect.fn("readGoalTranscript")(function* (
    context: ClaudeSessionContext,
  ) {
    const sessionId = context.resumeSessionId;
    const cwd = context.session.cwd;
    if (sessionId === undefined || !cwd) {
      return;
    }
    if (context.goalTranscript?.sessionId !== sessionId) {
      // A new or forked session: its transcript, once Claude has written it.
      const transcriptPath = yield* locateClaudeSessionTranscript({
        environment: claudeEnvironment,
        cwd,
        sessionId,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed(() => undefined),
      );
      if (transcriptPath === undefined) {
        return;
      }
      context.goalTranscript = { sessionId, transcriptPath, offset: 0n };
    }
    const cursor = context.goalTranscript;
    const read = yield* readClaudeTranscriptGoalRecords({
      transcriptPath: cursor.transcriptPath,
      offset: cursor.offset,
    }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
    if (read === undefined) {
      // Moved or gone: look for it again next time.
      context.goalTranscript = undefined;
      return;
    }
    cursor.offset = read.nextOffset;
    yield* applyGoalRecords(context, read.records);
  });

  /**
   * Read the transcript every moment while a goal is live, so its checks show
   * as they happen and its end shows when it comes. Claude writes the
   * transcript on its own schedule, so reading only at turn ends could miss a
   * record by a beat. The watch ends itself once nothing is in play.
   */
  const ensureGoalWatch = Effect.fn("ensureGoalWatch")(function* (context: ClaudeSessionContext) {
    if (context.goalWatching || !goalInPlay(context)) {
      return;
    }
    context.goalWatching = true;
    const watch = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(CLAUDE_GOAL_WATCH_INTERVAL);
        if (!goalInPlay(context)) {
          return;
        }
        yield* readGoalTranscript(context);
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          context.goalWatching = false;
        }),
      ),
      Effect.ignoreCause({ log: true }),
    );
    yield* Effect.forkDetach(watch);
  });

  /**
   * Send a `/goal` command and wait for the CLI's answer. A command sent while
   * a turn runs would wait for that turn to end, and a turn working toward a
   * goal ends only when the goal is met, so it goes with priority "now": the
   * running turn ends where it is and the command runs at once.
   */
  const queueGoalCommand = Effect.fn("queueGoalCommand")(function* (
    context: ClaudeSessionContext,
    command: { readonly kind: "set" | "clear"; readonly args: string },
    goalContext?: string,
  ) {
    const reply = yield* Deferred.make<ClaudeGoalCommandOutcome>();
    const request: ClaudeGoalCommandRequest = { ...command, sentAtMs: Date.now() };
    context.goalCommand = { ...request, reply };
    const messages: Array<SDKUserMessage> = [];
    // A goal can be the first thing a thread handed over from another agent
    // asks for; the handoff's context goes in ahead of it, as it would ahead
    // of a message. So does what the goal's work should read first (a lead
    // chat's role), unless a turn is running: that turn already heard it.
    const seed = context.pendingContextSeedText;
    const leading =
      command.kind === "set" && supportsClaudeAppendOnly(context.cliVersion)
        ? [seed, context.turnState ? undefined : goalContext]
            .filter((part): part is string => part !== undefined && part.trim().length > 0)
            .join("\n\n")
        : "";
    if (leading.length > 0) {
      messages.push(
        deliverAsWritten(
          buildUserMessage({ sdkContent: [{ type: "text", text: leading }], appendOnly: true }),
          context.cliVersion,
        ),
      );
      context.pendingContextSeedText = undefined;
      context.pendingAppendOnlyResults += 1;
    }
    const goalMessage = buildUserMessage({
      sdkContent: [{ type: "text", text: claudeGoalCommandText(command.args) }],
      typedByUser: true,
    });
    messages.push(
      context.turnState
        ? ({ ...goalMessage, priority: "now" } satisfies SDKUserMessage)
        : goalMessage,
    );
    yield* Queue.offerAll(
      context.promptQueue,
      messages.map((message) => ({ type: "message" as const, message })),
    ).pipe(
      Effect.mapError((cause) => toRequestError(context.session.threadId, "thread/goal", cause)),
    );
    return { reply, request };
  });

  const sendGoalCommand = Effect.fn("sendGoalCommand")(function* (
    context: ClaudeSessionContext,
    command: { readonly kind: "set" | "clear"; readonly args: string },
    goalContext?: string,
  ) {
    const { reply, request } = yield* queueGoalCommand(context, command, goalContext);
    yield* ensureGoalWatch(context);
    const outcome = yield* Deferred.await(reply).pipe(
      Effect.timeoutOption(CLAUDE_GOAL_REPLY_TIMEOUT),
    );
    if (Option.isNone(outcome)) {
      if (context.goalCommand?.reply === reply) {
        context.goalCommand = undefined;
        context.lateGoalCommands = [...context.lateGoalCommands, request].slice(
          -MAX_LATE_GOAL_COMMANDS,
        );
      }
      return { accepted: false, text: "Claude did not answer the goal command.", request };
    }
    return { ...outcome.value, request };
  });

  /**
   * Take a goal Claude confirmed as the session's goal, unless the transcript
   * already reported it since the command went in (its checks or verdict are
   * newer news than the confirmation).
   */
  const adoptConfirmedGoal = Effect.fn("adoptConfirmedGoal")(function* (
    context: ClaudeSessionContext,
    request: ClaudeGoalCommandRequest,
  ) {
    const current = context.goal;
    if (
      current !== null &&
      current.objective === request.args &&
      Date.parse(current.setAt) >= request.sentAtMs
    ) {
      return current;
    }
    const setAt = yield* nowIso;
    const goal: ClaudeGoalState = {
      objective: request.args,
      status: "active",
      setAt,
      updatedAt: setAt,
      checks: 0,
    };
    context.goal = goal;
    return goal;
  });

  /**
   * The CLI's answer to a `/goal` command. Returns true when the answer stays
   * out of the thread: a clear, or a goal Claude would not set (the failure
   * says why). "Goal set: …" opens the turn that works toward the goal and
   * shows as its first line. Answers to commands Threadlines did not send
   * show as they are.
   */
  const handleGoalCommandReply = Effect.fn("handleGoalCommandReply")(function* (
    context: ClaudeSessionContext,
    reply: { readonly args: string; readonly text: string },
  ) {
    const nowMs = Date.now();
    pruneLateGoalCommands(context, nowMs);
    const pending = context.goalCommand;
    let kind: "set" | "clear";
    if (pending !== undefined && reply.args === pending.args) {
      context.goalCommand = undefined;
      kind = pending.kind;
      const accepted =
        kind === "clear"
          ? isClaudeGoalClearReply(reply.text)
          : reply.text === claudeGoalSetReplyText(pending.args);
      yield* Deferred.succeed(pending.reply, { accepted, text: reply.text });
    } else {
      // An answer that came after its wait ran out. Whoever asked was told it
      // failed, but the change happened: report it here.
      const late = context.lateGoalCommands.find((entry) => entry.args === reply.args);
      if (late === undefined) {
        // A `/goal` command Threadlines did not send (for example sent with
        // attachments or directly in a turn): show the answer in the thread as
        // it is, and keep goal state and transcript watching in sync.
        if (context.goalsTracked) {
          if (reply.args.length > 0 && reply.text === claudeGoalSetReplyText(reply.args)) {
            const before = context.goal;
            const goal = yield* adoptConfirmedGoal(context, {
              kind: "set",
              args: reply.args,
              sentAtMs: nowMs,
            });
            if (goal !== before) {
              yield* emitGoalState(context, goal);
            }
          } else if (isClaudeGoalClearReply(reply.text) && context.goal !== null) {
            context.goal = null;
            yield* emitGoalState(context, null);
          }
          context.goalWatchUntilMs = Math.max(
            context.goalWatchUntilMs,
            nowMs + CLAUDE_GOAL_PROPOSAL_WATCH_MS,
          );
          yield* ensureGoalWatch(context);
        }
        return false;
      }
      kind = late.kind;
      context.lateGoalCommands = context.lateGoalCommands.filter((entry) => entry !== late);
      if (kind === "clear" && isClaudeGoalClearReply(reply.text) && context.goal !== null) {
        context.goal = null;
        yield* emitGoalState(context, null);
      } else if (kind === "set" && reply.text === claudeGoalSetReplyText(reply.args)) {
        const before = context.goal;
        const goal = yield* adoptConfirmedGoal(context, late);
        if (goal !== before) {
          yield* emitGoalState(context, goal);
        }
        yield* ensureGoalWatch(context);
      }
    }
    if (kind === "set" && reply.text === claudeGoalSetReplyText(reply.args)) {
      return false;
    }
    context.goalCommandResultsToSkip += 1;
    return true;
  });

  const setThreadGoal: NonNullable<ClaudeAdapterShape["setThreadGoal"]> = Effect.fn(
    "setThreadGoal",
  )(function* (input) {
    const context = yield* requireSession(input.threadId);
    const refuse = (detail: string) =>
      new ProviderAdapterRequestError({ provider: PROVIDER, method: "thread/goal/set", detail });
    if (!context.goalsTracked) {
      return yield* refuse("A side answer has no goal of its own.");
    }
    const objective = input.objective?.trim() ?? "";
    if ((input.status !== undefined && input.status !== "active") || objective.length === 0) {
      return yield* refuse("Claude goals can't be paused or resumed.");
    }
    if (input.tokenBudget !== undefined && input.tokenBudget !== null) {
      return yield* refuse("Claude goals don't take a token budget.");
    }
    // A goal is often a thread's first work, sent before the CLI names its version.
    const maxObjectiveChars = claudeGoalMaxConditionChars(
      context.cliVersion ??
        context.launchVersion ??
        (options?.installedCliVersion !== undefined
          ? yield* options.installedCliVersion
          : undefined),
    );
    if (objective.length > maxObjectiveChars) {
      return yield* refuse(
        `Claude goals can be at most ${maxObjectiveChars.toLocaleString("en-US")} characters. Shorten the goal.`,
      );
    }
    if (isClaudeGoalClearWord(objective)) {
      return yield* refuse(`Claude reads "${objective}" as clearing the goal, not as a goal.`);
    }
    if (context.sessionPersistenceDisabledWarningEmitted) {
      return yield* refuse(
        "Claude goals need saved session history, which is turned off for this session.",
      );
    }
    if (!supportsClaudeGoals(context.cliVersion)) {
      return yield* refuse(CLAUDE_GOALS_UPDATE_DETAIL);
    }
    if (context.goalCommand !== undefined) {
      return yield* refuse("Claude is still answering the last goal change.");
    }
    yield* applyTurnSettings(context, {
      suggestNextMessage: false,
      threadId: input.threadId,
      modelSelection: input.modelSelection,
    });
    context.suggestNextMessage = false;
    context.lastCompletedTurnId = undefined;
    const outcome = yield* sendGoalCommand(
      context,
      { kind: "set", args: objective },
      input.context,
    );
    if (!outcome.accepted) {
      return yield* refuse(outcome.text.length > 0 ? outcome.text : "Claude did not set the goal.");
    }
    // Known from the answer; the transcript's own record follows.
    const goal = yield* adoptConfirmedGoal(context, outcome.request);
    yield* ensureGoalWatch(context);
    return claudeGoalSnapshot(goal, Date.now());
  });

  const getThreadGoal: NonNullable<ClaudeAdapterShape["getThreadGoal"]> = (threadId) =>
    requireSession(threadId).pipe(
      Effect.map((context) =>
        context.goal === null ? null : claudeGoalSnapshot(context.goal, Date.now()),
      ),
    );

  const clearThreadGoal: NonNullable<ClaudeAdapterShape["clearThreadGoal"]> = Effect.fn(
    "clearThreadGoal",
  )(function* (threadId) {
    const context = yield* requireSession(threadId);
    const busy = !supportsClaudeGoals(context.cliVersion)
      ? CLAUDE_GOALS_UPDATE_DETAIL
      : context.goalCommand !== undefined
        ? "Claude is still answering the last goal change."
        : undefined;
    if (busy !== undefined) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "thread/goal/clear",
        detail: busy,
      });
    }
    const outcome = yield* sendGoalCommand(context, {
      kind: "clear",
      args: CLAUDE_GOAL_CLEAR_ARGS,
    });
    if (!outcome.accepted) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "thread/goal/clear",
        detail: outcome.text,
      });
    }
    context.goal = null;
  });

  const handleAssistantMessage = Effect.fn("handleAssistantMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "assistant") {
      return;
    }
    // A reply proves the sign-in works. The service's error in place of one
    // proves nothing either way; the result that follows settles the turn.
    const isApiError = isApiErrorAssistantMessage(message);
    if (!isApiError && options?.onChatAuthStateChanged) {
      yield* options.onChatAuthStateChanged("verified").pipe(Effect.ignoreCause({ log: true }));
    }

    yield* ensureSyntheticTurn(context);

    const content = message.message?.content;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== "object") {
          continue;
        }
        const toolUse = block as {
          type?: unknown;
          id?: unknown;
          name?: unknown;
          input?: unknown;
        };
        if (toolUse.type !== "tool_use") {
          continue;
        }
        // The model can set a goal itself; its record lands in the transcript.
        if (toolUse.name === CLAUDE_PROPOSE_GOAL_TOOL_NAME && context.goalsTracked) {
          context.goalWatchUntilMs = Date.now() + CLAUDE_GOAL_PROPOSAL_WATCH_MS;
          yield* ensureGoalWatch(context);
          continue;
        }
        // Resuming a background agent is a plain tool call, not a spawn: the
        // agent it addresses already has a row, which its previous run settled.
        if (toolUse.name === SEND_MESSAGE_TOOL_NAME) {
          const target = nonEmptyString(
            (toolUse.input as { readonly to?: unknown } | undefined)?.to,
          );
          if (target) {
            yield* reviveResumedSubagent(context, target);
          }
          continue;
        }
        if (toolUse.name !== "ExitPlanMode") {
          continue;
        }
        const planMarkdown = extractExitPlanModePlan(toolUse.input);
        if (!planMarkdown) {
          continue;
        }
        yield* emitProposedPlanCompleted(context, {
          planMarkdown,
          toolUseId: typeof toolUse.id === "string" ? toolUse.id : undefined,
          rawSource: "claude.sdk.message",
          rawMethod: "claude/assistant",
          rawPayload: message,
        });
      }
    }

    if (context.turnState) {
      if (isApiError) {
        // Kept out of the transcript: it would read as Claude's answer. If the
        // turn ends here, the result reports it as the turn's error.
        context.turnState.apiErrorText = boundedApiErrorText(
          extractAssistantTextBlocks(message).join("\n"),
        );
        context.turnState.apiErrorKind = message.error;
        const rejection = apiErrorRateLimitInfo(message);
        if (rejection !== undefined) {
          applyClaudeTurnRateLimitInfo(context.turnState, rejection);
        }
      } else {
        // Claude carried on, so an earlier API error (or usage limit) did not end the turn.
        context.turnState.apiErrorText = undefined;
        context.turnState.apiErrorKind = undefined;
        context.turnState.usageLimitRejection = undefined;
        context.turnState.groupPoolRejection = undefined;
        context.turnState.overageCovered = false;
        yield* backfillAssistantTextBlocksFromSnapshot(context, message);
      }
    }

    context.lastAssistantUuid = message.uuid;
    yield* updateResumeCursor(context);

    const originatingTurnState = context.turnState;
    const nowMs = yield* Clock.currentTimeMillis;
    const lastReadAtMs = originatingTurnState?.lastAssistantContextUsageReadAtMs;
    if (
      lastReadAtMs === undefined ||
      nowMs - lastReadAtMs >= CLAUDE_ASSISTANT_CONTEXT_USAGE_THROTTLE_MS
    ) {
      const usageSnapshot = yield* buildClaudeContextUsageSnapshot(context, {
        failureLogLevel: "debug",
      });
      if (context.turnState !== originatingTurnState) {
        return;
      }
      if (originatingTurnState) {
        originatingTurnState.lastAssistantContextUsageReadAtMs = yield* Clock.currentTimeMillis;
      }
      yield* emitClaudeContextUsageSnapshot(
        context,
        usageSnapshot,
        originatingTurnState ? { turnId: originatingTurnState.turnId } : undefined,
      );
    }
  });

  /**
   * Fails the open turn on a refused start, in Claude Code's words. The error
   * itself is left out when the thread was just told the same thing with no
   * turn open (the start a send retries).
   */
  const failTurnOnStartFailure = Effect.fn("failTurnOnStartFailure")(function* (
    context: ClaudeSessionContext,
    failure: ClaudeStartFailure,
    result?: SDKResultMessage,
  ) {
    const threadId = context.session.threadId;
    const failureCategory = claudeStartFailureCategory(failure.reason);
    const alreadyTold = startFailuresTold.get(threadId) === failure.message;
    startFailuresTold.delete(threadId);
    if (!alreadyTold) {
      yield* emitRuntimeError(
        context,
        failure.message,
        undefined,
        failureCategory,
        failureCategory === "auth",
      );
    }
    yield* completeTurn(context, "failed", failure.message, result, failureCategory);
  });

  /**
   * Claude Code refused to start and is about to exit. With a turn open, the
   * refusal is how that turn ends. With none (a session started ahead of its
   * message, or restarted for a setting), the thread is told once, here.
   */
  const handleStartFailure = Effect.fn("handleStartFailure")(function* (
    context: ClaudeSessionContext,
    failure: ClaudeStartFailure,
    result: SDKResultMessage,
  ) {
    context.startFailure = failure;
    if (context.startedFresh && context.resumeSessionId !== undefined) {
      rememberSessionNeverBegan(context.resumeSessionId);
    }
    yield* Effect.logWarning("claude.session.start-refused", {
      threadId: context.session.threadId,
      reason: failure.reason,
      message: failure.message,
    });
    if (context.turnState) {
      yield* failTurnOnStartFailure(context, failure, result);
      return;
    }
    yield* emitRuntimeError(
      context,
      failure.message,
      undefined,
      claudeStartFailureCategory(failure.reason),
      claudeStartFailureCategory(failure.reason) === "auth",
    );
    startFailuresTold.set(context.session.threadId, failure.message);
  });

  const handleResultMessage = Effect.fn("handleResultMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "result") {
      return;
    }
    // A `/goal` answer kept out of the thread ends with a result of its own.
    if (context.goalCommandResultsToSkip > 0 && isClaudeGoalCommandResult(message)) {
      context.goalCommandResultsToSkip -= 1;
      return;
    }
    // Before the append-only count below, which would take it for one of
    // its own and then end the user's turn on the real one.
    if (isClaudeSharedCallResult(message)) {
      return;
    }
    const startFailure = claudeStartFailure(message);
    if (startFailure) {
      yield* handleStartFailure(context, startFailure, message);
      return;
    }
    // A context message sent ahead of the user's words (shouldQuery: false)
    // gets a result of its own, with no turn in it; the turn is still to come.
    if (context.pendingAppendOnlyResults > 0 && message.num_turns === 0 && !message.is_error) {
      context.pendingAppendOnlyResults -= 1;
      return;
    }

    const status = turnStatusFromResult(message, context.turnState?.apiErrorText !== undefined);
    const errorMessage = resultDisplayError(message, context.turnState?.apiErrorText);

    const failureCategory =
      status === "failed"
        ? claudeFailureCategory(message, context.turnState?.apiErrorKind)
        : undefined;
    if (status === "failed") {
      yield* emitRuntimeError(
        context,
        errorMessage ?? "Claude turn failed.",
        undefined,
        failureCategory,
      );
    }
    const autoModeUncheckedNotice = claudeAutoModeUncheckedNotice(message);
    if (autoModeUncheckedNotice !== undefined) {
      // Without each call's input: a skipped Write carries a whole file.
      yield* emitRuntimeWarning(context, autoModeUncheckedNotice, {
        permission_denials: claudeAutoModeUncheckedDenials(message).map((denial) => ({
          tool_name: denial.tool_name,
          tool_use_id: denial.tool_use_id,
          auto_mode_unchecked: denial.auto_mode_unchecked,
        })),
      });
    }
    // Newer than the SDK types: Claude can close a conversation, and later
    // messages to it go nowhere.
    if ((message.terminal_reason as string | undefined) === "conversation_ended") {
      yield* emitRuntimeWarning(
        context,
        "Claude ended this conversation. Start a new thread to continue.",
      );
    }

    yield* completeTurn(context, status, errorMessage, message, failureCategory);
    // A goal's verdict lands as the turn ends; read it now rather than at the
    // watch's next beat.
    if (goalInPlay(context)) {
      yield* readGoalTranscript(context);
    }

    if (status === "failed" && isProviderAuthErrorMessage(errorMessage)) {
      yield* stopSessionInternal(context, {
        emitExitEvent: true,
        exitKind: "error",
        exitReason: "Authentication failed",
        interruptStreamFiber: false,
        recoverable: true,
      });
    }
  });

  const handlePromptSuggestionMessage = Effect.fn("handlePromptSuggestionMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "prompt_suggestion") {
      return;
    }

    const suggestion = nonEmptyString(message.suggestion);
    const turnId = context.lastCompletedTurnId;
    context.lastCompletedTurnId = undefined;
    if (!suggestion || !turnId || !context.currentFlagSettings.promptSuggestionsSupported) {
      return;
    }
    const livePromptSuggestions = options?.promptSuggestions
      ? yield* options.promptSuggestions
      : undefined;
    if (livePromptSuggestions === false) {
      return;
    }

    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "turn.prompt-suggestion.updated",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      turnId,
      payload: {
        suggestion,
      },
      providerRefs: nativeProviderRefs(context),
      raw: {
        source: "claude.sdk.message",
        method: sdkNativeMethod(message),
        messageType: message.type,
        payload: message,
      },
    });
  });

  /**
   * Forwards the session's live background tasks, marking the ones the agent
   * is not waiting on and what each one is. Called on every snapshot from the
   * SDK, and again when either changes between snapshots.
   */
  const publishBackgroundTasks = Effect.fn("publishBackgroundTasks")(function* (
    context: ClaudeSessionContext,
    raw?: ProviderRuntimeEvent["raw"],
  ) {
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "task.snapshot.updated",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      providerRefs: nativeProviderRefs(context),
      ...(raw ? { raw } : {}),
      payload: {
        tasks: context.backgroundTasks.map((task) => {
          const workflow = context.workflowRuns.awaitedProgress(task.taskId);
          return {
            ...task,
            kind: claudeBackgroundTaskKind(task.taskType, context.codexExecRuns.has(task.taskId)),
            ...(context.unawaitedBackgroundTaskIds.has(task.taskId) ? { awaited: false } : {}),
            ...stoppableTaskFlag(context, task.ambient),
            ...launchingToolUse(context.tasks.get(task.taskId)?.toolUseId),
            ...(workflow ? { workflow } : {}),
          };
        }),
      },
    });
  });

  /**
   * A workflow task's notification. The end it reports may already have been
   * settled by a terminal `task_updated`; the notification still carries what
   * that patch lacks (the closing summary and the output file with every
   * agent's final entry), so it is applied either way. Only the task's
   * completion edge stays single.
   */
  const settleWorkflowFromNotification = Effect.fn("settleWorkflowFromNotification")(function* (
    context: ClaudeSessionContext,
    message: SDKTaskNotificationMessage,
  ) {
    const taskId = message.task_id;
    const previous = context.tasks.get(taskId);
    const toolUseId = previous?.toolUseId ?? nonEmptyString(message.tool_use_id);
    yield* emitTaskCompletedOnce(
      context,
      {
        taskId,
        status: message.status,
        ...(message.summary ? { summary: message.summary } : {}),
        ...(message.usage ? { usage: message.usage } : {}),
        ...(toolUseId ? { toolUseId } : {}),
        ...closedAtResume(message),
      },
      message,
    );
    const nowMs = Date.now();
    const summary = nonEmptyString(message.summary);
    const statusReason = nonEmptyString(message.reason);
    if (context.workflowRuns.isEnded(taskId)) {
      yield* emitWorkflowRunUpdate(
        context,
        summary || statusReason
          ? {
              taskId,
              ...(summary ? { summary } : {}),
              ...(statusReason ? { statusReason } : {}),
            }
          : undefined,
        message,
      );
    } else {
      yield* emitWorkflowRunUpdate(
        context,
        context.workflowRuns.ended({
          taskId,
          status: message.status,
          ...(message.reason === "unfinished_at_resume" ? { closesEarlierRun: true } : {}),
          endedAt: yield* nowIso,
          nowMs,
          ...(summary ? { summary } : {}),
          ...(statusReason ? { statusReason } : {}),
          ...(message.usage?.total_tokens !== undefined
            ? { totalTokens: message.usage.total_tokens }
            : {}),
          ...(message.usage?.tool_uses !== undefined
            ? { totalToolCalls: message.usage.tool_uses }
            : {}),
        }),
        message,
      );
    }
    const outputFile = nonEmptyString(message.output_file);
    if (!outputFile) {
      return;
    }
    const output = yield* readWorkflowOutputFile(outputFile);
    if (output) {
      yield* emitWorkflowRunUpdate(
        context,
        context.workflowRuns.finalOutput(taskId, output, nowMs),
        message,
      );
    }
  });

  /** A finished workflow's output file (written by the CLI itself, at the
   *  path its own notification names). Bounded; unreadable means skipped. */
  const readWorkflowOutputFile = (outputFile: string) =>
    Effect.gen(function* () {
      const info = yield* fileSystem.stat(outputFile);
      if (info.type !== "File" || Number(info.size) > WORKFLOW_OUTPUT_MAX_BYTES) {
        return undefined;
      }
      const text = yield* fileSystem.readFileString(outputFile);
      return claudeWorkflowFinalOutput(text);
    }).pipe(Effect.catch(() => Effect.succeed(undefined)));

  /**
   * Reports what changed in a workflow run, then re-sends the background-task
   * snapshot when the thread list's view of the run moved (an agent ended, a
   * phase began), so the sidebar follows without a snapshot from the SDK.
   */
  const emitWorkflowRunUpdate = Effect.fn("emitWorkflowRunUpdate")(function* (
    context: ClaudeSessionContext,
    update: WorkflowRunUpdate | undefined,
    message: SDKMessage | undefined,
  ) {
    if (update === undefined) {
      return;
    }
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "task.workflow.updated",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      providerRefs: nativeProviderRefs(context),
      ...(message
        ? {
            raw: {
              source: "claude.sdk.message" as const,
              method: sdkNativeMethod(message),
              messageType: message.type,
              payload: message,
            },
          }
        : {}),
      payload: update,
    });
    if (
      context.workflowRuns.takeAwaitedChange(update.taskId) &&
      context.backgroundTasks.some((task) => task.taskId === update.taskId)
    ) {
      yield* publishBackgroundTasks(context);
    }
  });

  /**
   * The user moved the thread on while background commands were still
   * running. One that has run for long (a dev server the agent did not mark)
   * is running on purpose, and the thread stops reading as waiting on it. A
   * newer one (a test run) still wakes the agent when it ends, so the thread
   * keeps waiting on it. Agents are exempt: they always report back.
   */
  const releaseBackgroundCommands = Effect.fn("releaseBackgroundCommands")(function* (
    context: ClaudeSessionContext,
    release: CommandRelease,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    let released = false;
    for (const task of context.backgroundTasks) {
      if (
        !isClaudeCommandTaskType(task.taskType) ||
        context.codexExecRuns.has(task.taskId) ||
        context.unawaitedBackgroundTaskIds.has(task.taskId)
      ) {
        continue;
      }
      // Whatever it is, the user saw it running and went on: Threadlines no
      // longer stops it for running long.
      yield* clearForegroundBashDeadline(
        context,
        task.taskId,
        context.tasks.get(task.taskId)?.toolUseId,
      );
      if (releasesCommand(release, context.backgroundTaskSinceMs.get(task.taskId), nowMs)) {
        context.unawaitedBackgroundTaskIds.add(task.taskId);
        released = true;
      }
    }
    if (released) {
      yield* publishBackgroundTasks(context);
    }
  });

  /** The model's `mark_long_running` call: see claudeLongRunningTool.ts. */
  const markBackgroundTaskLongRunning = Effect.fn("markBackgroundTaskLongRunning")(function* (
    context: ClaudeSessionContext,
    taskId: string,
  ) {
    const task = context.backgroundTasks.find((entry) => entry.taskId === taskId);
    if (!task) {
      return { kind: "unknown-task" } satisfies MarkLongRunningOutcome;
    }
    if (!isClaudeCommandTaskType(task.taskType) || context.codexExecRuns.has(taskId)) {
      return { kind: "not-a-command" } satisfies MarkLongRunningOutcome;
    }
    yield* clearForegroundBashDeadline(context, taskId, context.tasks.get(taskId)?.toolUseId);
    if (!context.unawaitedBackgroundTaskIds.has(taskId)) {
      context.unawaitedBackgroundTaskIds.add(taskId);
      yield* publishBackgroundTasks(context);
    }
    return {
      kind: "marked",
      ...(task.description ? { description: task.description } : {}),
    } satisfies MarkLongRunningOutcome;
  });

  const handleSystemMessage = Effect.fn("handleSystemMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    if (message.type !== "system") {
      return;
    }

    const stamp = yield* makeEventStamp();
    const base = {
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      providerRefs: nativeProviderRefs(context),
      raw: {
        source: "claude.sdk.message" as const,
        method: sdkNativeMethod(message),
        messageType: `${message.type}:${message.subtype}`,
        payload: message,
      },
    };

    if (sdkMessageSubtype(message) === "model_fallback") {
      const fallback = extractClaudeModelFallback(context, message, "fallback:model-unavailable");
      if (fallback) {
        yield* offerRuntimeEvent({
          ...base,
          type: "model.rerouted",
          payload: fallback,
        });
      } else {
        yield* emitRuntimeWarning(
          context,
          "Claude is using a fallback model, but did not report the model names.",
          message,
          { warningKind: "model-fallback" },
        );
      }
      return;
    }

    switch (message.subtype) {
      case "init": {
        // Claude started: a refusal the thread was told about is behind it.
        context.initObserved = true;
        startFailuresTold.delete(context.session.threadId);
        const cliVersion = nonEmptyString(
          (message as { readonly claude_code_version?: unknown }).claude_code_version,
        );
        if (cliVersion) {
          context.cliVersion = cliVersion;
        }
        // On Claude Code 2.1.339+, a resumed Code Mode session whose model or
        // setup no longer supports Code Mode can emit `code_mode_refusal` and
        // still open in ordinary tools for good; clear the cursor flag once
        // init confirms the session opened.
        if (context.codeMode && context.codeModeRefusedBeforeInit) {
          context.codeModeRefusedBeforeInit = false;
          context.codeMode = false;
          yield* updateResumeCursor(context);
        }
        // A Claude Code too old for Code Mode ignores the flag and says
        // nothing, so say it here, once, and record the chat as ordinary.
        if (
          context.codeMode &&
          context.startedFresh &&
          cliVersion !== undefined &&
          parseSemver(cliVersion) !== null &&
          compareSemverVersions(cliVersion, MINIMUM_CLAUDE_CODE_MODE_VERSION) < 0
        ) {
          context.codeMode = false;
          yield* updateResumeCursor(context);
          yield* emitRuntimeWarning(
            context,
            `Claude Code ${cliVersion} can't run Code Mode, so this chat goes on without it. Update Claude Code to ${MINIMUM_CLAUDE_CODE_MODE_VERSION} or newer for Code Mode in new chats.`,
            message,
            { warningKind: CLAUDE_CODE_MODE_REFUSED_WARNING_KIND },
          );
        }
        const capabilities = (message as { readonly capabilities?: unknown }).capabilities;
        if (Array.isArray(capabilities)) {
          context.cliCapabilities = new Set(
            capabilities.filter((entry): entry is string => typeof entry === "string"),
          );
        }
        yield* offerRuntimeEvent({
          ...base,
          type: "session.configured",
          payload: {
            config: message as Record<string, unknown>,
          },
        });
        // Init reports where the session actually runs. Resumed sessions
        // keep a mid-session worktree switch (EnterWorktree) across turns,
        // so this diverges from the thread's configured checkout; ingestion
        // compares and records the divergence on the thread. Init also
        // reports wherever the Bash tool last `cd`'d, so only a move into a
        // worktree is followed; a subfolder stays on the configured checkout.
        const initCwd = (message as { cwd?: unknown }).cwd;
        if (typeof initCwd === "string" && initCwd.trim().length > 0) {
          const followedCwd = yield* resolveFollowedSessionCwd({
            observedCwd: initCwd,
            configuredCwd: context.session.cwd,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          );
          context.reportedCwd = followedCwd;
          yield* offerRuntimeEvent({
            ...base,
            type: "session.cwd.changed",
            payload: { cwd: followedCwd, reason: "session-init" },
          });
        }
        return;
      }
      case "status": {
        if (message.status === "compacting") {
          if (context.pendingManualCompaction !== undefined) {
            context.pendingManualCompaction.observedActivity = true;
          }
          if (context.activeCompaction === undefined) {
            const itemId = asRuntimeItemId(yield* randomUUIDv4);
            const trigger =
              context.pendingManualCompaction !== undefined
                ? "manual"
                : context.turnState === undefined
                  ? "idle"
                  : "auto";
            context.activeCompaction = {
              itemId,
              turnId: context.turnState?.turnId,
              startedOutsideTurn: context.turnState === undefined,
              trigger,
            };
            const itemStamp = yield* makeEventStamp();
            yield* offerRuntimeEvent({
              ...base,
              eventId: itemStamp.eventId,
              createdAt: itemStamp.createdAt,
              type: "item.started",
              itemId,
              payload: {
                itemType: "context_compaction",
                status: "inProgress",
                data: { trigger },
              },
              providerRefs: nativeProviderRefs(context, { providerItemId: itemId }),
            });
          }
          if (
            context.turnState === undefined &&
            !context.stopped &&
            context.session.status !== "closed"
          ) {
            context.session = {
              ...context.session,
              status: "running",
              updatedAt: yield* nowIso,
            };
          }
          yield* offerRuntimeEvent({
            ...base,
            type: "session.state.changed",
            payload: {
              state: "waiting",
              reason: "status:compacting",
              detail: { ...message, projectedByItem: true },
            },
          });
          return;
        }
        const compactResult = (message as { readonly compact_result?: unknown }).compact_result;
        const compactError = nonEmptyString(
          (message as { readonly compact_error?: unknown }).compact_error,
        );
        if (compactResult === "success") {
          if (context.pendingManualCompaction !== undefined) {
            context.pendingManualCompaction.observedActivity = true;
          }
          if (context.activeCompaction !== undefined) {
            context.activeCompaction.succeeded = true;
          }
        } else if (
          compactResult === "failed" ||
          (message.status === null && context.activeCompaction !== undefined)
        ) {
          if (context.pendingManualCompaction !== undefined) {
            context.pendingManualCompaction.observedActivity = true;
          }
          yield* settleActiveCompaction(context, {
            status: "failed",
            createIfMissing: compactResult === "failed",
            ...(compactError ? { error: compactError } : {}),
            raw: base.raw,
          });
        }
        if (context.turnState !== undefined) {
          yield* offerRuntimeEvent({
            ...base,
            type: "session.state.changed",
            payload: {
              state: "running",
              reason: `status:${message.status ?? "active"}`,
              detail: message,
            },
          });
        } else if (
          context.pendingManualCompaction === undefined &&
          context.activeCompaction === undefined
        ) {
          yield* restoreIdleSessionReady(context);
          yield* offerRuntimeEvent({
            ...base,
            type: "session.state.changed",
            payload: {
              state: "ready",
              reason: `status:${message.status ?? "idle"}`,
              detail: message,
            },
          });
        }
        return;
      }
      case "compact_boundary": {
        if (context.pendingManualCompaction !== undefined) {
          context.pendingManualCompaction.observedActivity = true;
        }
        const hadSucceededStatus = context.activeCompaction?.succeeded === true;
        const metadata =
          message && typeof message === "object" && "compact_metadata" in message
            ? (message.compact_metadata as {
                readonly trigger?: unknown;
                readonly pre_tokens?: unknown;
                readonly post_tokens?: unknown;
                readonly duration_ms?: unknown;
              })
            : undefined;
        const preTokens = asPositiveFiniteInteger(metadata?.pre_tokens);
        const postTokens = asPositiveFiniteInteger(metadata?.post_tokens);
        const durationMs =
          typeof metadata?.duration_ms === "number" &&
          Number.isFinite(metadata.duration_ms) &&
          metadata.duration_ms >= 0
            ? Math.round(metadata.duration_ms)
            : undefined;
        const trigger: "manual" | "auto" | "idle" =
          metadata?.trigger === "manual"
            ? "manual"
            : context.activeCompaction?.trigger === "idle" ||
                (context.turnState === undefined && context.pendingManualCompaction === undefined)
              ? "idle"
              : "auto";
        yield* settleActiveCompaction(context, {
          status: "completed",
          createIfMissing: true,
          trigger,
          ...(preTokens !== undefined ? { preTokens } : {}),
          ...(postTokens !== undefined ? { postTokens } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
          raw: base.raw,
        });
        if (
          hadSucceededStatus &&
          context.turnState === undefined &&
          context.pendingManualCompaction === undefined &&
          !context.stopped
        ) {
          yield* restoreIdleSessionReady(context);
          yield* offerRuntimeEvent({
            ...base,
            type: "session.state.changed",
            payload: {
              state: "ready",
              reason: "status:compacted",
              detail: message,
            },
          });
        }
        {
          const originatingTurnState = context.turnState;
          const fallbackUsage = normalizeClaudeCompactBoundaryUsage(
            message,
            context.lastKnownTokenUsage,
            context.lastKnownContextWindow,
          );
          const usageSnapshot = yield* buildClaudeContextUsageSnapshot(context, {
            ...(fallbackUsage ? { fallbackUsage } : {}),
            failureLogLevel: "debug",
            preferFallbackUsage: true,
          });
          if (context.turnState !== originatingTurnState) {
            return;
          }
          yield* emitClaudeContextUsageSnapshot(
            context,
            usageSnapshot,
            originatingTurnState ? { turnId: originatingTurnState.turnId } : undefined,
          );
        }
        return;
      }
      case "hook_started":
        yield* offerRuntimeEvent({
          ...base,
          type: "hook.started",
          payload: {
            hookId: message.hook_id,
            hookName: message.hook_name,
            hookEvent: message.hook_event,
          },
        });
        return;
      case "hook_progress":
        yield* offerRuntimeEvent({
          ...base,
          type: "hook.progress",
          payload: {
            hookId: message.hook_id,
            output: message.output,
            stdout: message.stdout,
            stderr: message.stderr,
          },
        });
        return;
      case "hook_response": {
        const hookEvent = nonEmptyString(message.hook_event);
        yield* offerRuntimeEvent({
          ...base,
          type: "hook.completed",
          payload: {
            hookId: message.hook_id,
            ...(hookEvent ? { hookEvent } : {}),
            outcome: message.outcome,
            output: message.output,
            stdout: message.stdout,
            stderr: message.stderr,
            ...(typeof message.exit_code === "number" ? { exitCode: message.exit_code } : {}),
          },
        });
        return;
      }
      case "background_tasks_changed": {
        // This is a level signal with replace semantics. Forward the complete
        // set so orchestration can set the pending count absolutely; do not
        // infer terminal outcomes for disappeared ids because the snapshot
        // intentionally carries no completion status or tool correlation.
        context.backgroundTaskSnapshotObserved = true;
        const tasksById = new Map<string, ClaudeBackgroundTask>();
        for (const task of message.tasks) {
          const description = nonEmptyString(task.description);
          const taskType = nonEmptyString(task.task_type);
          tasksById.set(task.task_id, {
            taskId: RuntimeTaskId.make(task.task_id),
            ...(description ? { description } : {}),
            ...(taskType ? { taskType } : {}),
            ...(task.ambient === true ? { ambient: true } : {}),
          });
        }
        context.backgroundTasks = Array.from(tasksById.values());
        const seenAtMs = yield* Clock.currentTimeMillis;
        for (const taskId of tasksById.keys()) {
          if (!context.backgroundTaskSinceMs.has(taskId)) {
            context.backgroundTaskSinceMs.set(taskId, seenAtMs);
          }
        }
        for (const taskId of context.backgroundTaskSinceMs.keys()) {
          if (!tasksById.has(taskId)) {
            context.backgroundTaskSinceMs.delete(taskId);
          }
        }
        for (const taskId of context.unawaitedBackgroundTaskIds) {
          if (!tasksById.has(taskId)) {
            context.unawaitedBackgroundTaskIds.delete(taskId);
          }
        }
        yield* publishBackgroundTasks(context, base.raw);
        return;
      }
      case "task_started": {
        const description = nonEmptyString(message.description);
        const toolUseId = nonEmptyString(message.tool_use_id);
        const subagentType = nonEmptyString(message.subagent_type);
        const taskType = nonEmptyString(message.task_type);
        const ownerAgentToolUseId = toolUseId
          ? context.subagentToolUseOwners.get(toolUseId)
          : undefined;
        const isBackgrounded =
          typeof message.is_backgrounded === "boolean" ? message.is_backgrounded : undefined;
        const spawnDepth =
          typeof message.spawn_depth === "number" && Number.isInteger(message.spawn_depth)
            ? Math.max(0, message.spawn_depth)
            : undefined;
        const ambient = message.ambient === true;
        const firstSighting = !context.tasks.has(message.task_id);
        yield* emitTaskStartedOnce(
          context,
          {
            taskId: message.task_id,
            ...(description ? { description } : {}),
            ...(toolUseId ? { toolUseId } : {}),
            ...(subagentType ? { subagentType } : {}),
            ...(taskType ? { taskType } : {}),
            ...(ownerAgentToolUseId ? { ownerAgentToolUseId } : {}),
            ...(isBackgrounded !== undefined ? { isBackgrounded } : {}),
            ...(spawnDepth !== undefined ? { spawnDepth } : {}),
            ...(ambient ? { ambient } : {}),
          },
          message,
        );
        // The SDK states an agent's nesting depth only here; the spawn call
        // is what the roster row is keyed by until the agent id is known. A
        // task starting again (a resumed agent) restates the flags under the
        // call that resumed it, which owns no row.
        if (firstSighting && spawnDepth !== undefined && toolUseId) {
          yield* emitSubagentMetadata(context, {
            callId: toolUseId,
            treeDepth: spawnDepth,
            ...(isBackgrounded !== undefined ? { isBackgrounded } : {}),
          });
        }
        if (taskType === "local_bash" && toolUseId !== undefined) {
          yield* scheduleForegroundBashDeadline(
            context,
            message.task_id,
            toolUseId,
            isBackgrounded === true,
          );
        }
        if (taskType === "local_workflow") {
          const workflowName = nonEmptyString(
            (message as typeof message & { readonly workflow_name?: unknown }).workflow_name,
          );
          yield* emitWorkflowRunUpdate(
            context,
            context.workflowRuns.started({
              taskId: message.task_id,
              startedAt: yield* nowIso,
              ...(toolUseId ? { toolCallId: toolUseId } : {}),
              ...(workflowName ? { name: workflowName } : {}),
              ...(description ? { description } : {}),
            }),
            message,
          );
        }
        return;
      }
      case "task_progress": {
        const description = nonEmptyString(message.description);
        const previous = context.tasks.get(message.task_id);
        if (completedTaskStatusFromClaudeStatus(previous?.status) !== undefined) {
          return;
        }
        // A workflow's progress is its run, not a task row: its frames name
        // whichever agent moved last, which says nothing about the run.
        const workflowProgress = (
          message as typeof message & { readonly workflow_progress?: unknown }
        ).workflow_progress;
        if (previous?.taskType === "local_workflow" || workflowProgress !== undefined) {
          context.tasks.set(message.task_id, {
            ...previous,
            taskType: previous?.taskType ?? "local_workflow",
            status: "running",
          });
          yield* emitWorkflowRunUpdate(
            context,
            context.workflowRuns.progress({
              taskId: message.task_id,
              snapshot: claudeWorkflowSnapshot(workflowProgress),
              totalTokens: message.usage?.total_tokens,
              totalToolCalls: message.usage?.tool_uses,
              nowMs: Date.now(),
            }),
            message,
          );
          return;
        }
        const toolUseId = previous?.toolUseId ?? nonEmptyString(message.tool_use_id);
        const subagentType = nonEmptyString(message.subagent_type) ?? previous?.subagentType;
        const ownerAgentToolUseId =
          (toolUseId ? context.subagentToolUseOwners.get(toolUseId) : undefined) ??
          previous?.ownerAgentToolUseId;
        context.tasks.set(message.task_id, {
          ...previous,
          ...(description ? { description } : {}),
          ...(toolUseId ? { toolUseId } : {}),
          ...(subagentType ? { subagentType } : {}),
          ...(ownerAgentToolUseId ? { ownerAgentToolUseId } : {}),
          status: "running",
        });
        yield* offerRuntimeEvent({
          ...base,
          type: "task.progress",
          payload: {
            taskId: RuntimeTaskId.make(message.task_id),
            description: message.description,
            ...(message.summary ? { summary: message.summary } : {}),
            ...(message.usage ? { usage: message.usage } : {}),
            ...(message.last_tool_name ? { lastToolName: message.last_tool_name } : {}),
            ...(toolUseId ? { toolUseId } : {}),
            ...(subagentType ? { subagentType } : {}),
            ...(ownerAgentToolUseId ? { ownerAgentToolUseId } : {}),
            ...stoppableTaskFlag(context, previous?.ambient),
          },
        });
        return;
      }
      case "task_updated": {
        const patch =
          message.patch && typeof message.patch === "object"
            ? (message.patch as Record<string, unknown>)
            : {};
        const status = normalizeClaudeTaskStatus(patch.status);
        const previous = context.tasks.get(message.task_id);
        // The SDK reports a finished background task twice: a terminal
        // task_updated patch and a task_notification. Whichever arrives first
        // settles the task; later task messages for it are dropped so consumers
        // see at most one task.completed per task (the session's pending
        // background task count decrements once per completion event).
        if (completedTaskStatusFromClaudeStatus(previous?.status) !== undefined) {
          return;
        }
        const description = nonEmptyString(patch.description) ?? previous?.description;
        const error = nonEmptyString(patch.error);
        const completedStatus = completedTaskStatusFromClaudeStatus(status);
        const isWorkflow = previous?.taskType === "local_workflow";
        if (completedStatus) {
          const summary = error ?? description;
          const settled = yield* emitTaskCompletedOnce(
            context,
            {
              taskId: message.task_id,
              status: completedStatus,
              ...(summary ? { summary } : {}),
              ...(previous?.toolUseId ? { toolUseId: previous.toolUseId } : {}),
            },
            message,
          );
          if (settled && isWorkflow) {
            yield* emitWorkflowRunUpdate(
              context,
              context.workflowRuns.ended({
                taskId: message.task_id,
                status: completedStatus,
                endedAt: yield* nowIso,
                ...(error ? { summary: error } : {}),
                nowMs: Date.now(),
              }),
              message,
            );
          }
          return;
        }
        if (isWorkflow) {
          return;
        }

        context.tasks.set(message.task_id, {
          ...previous,
          ...(description ? { description } : {}),
          ...(status ? { status } : {}),
        });
        // A foreground agent moved to the background (Ctrl+B, or the model
        // backgrounding it): the roster row should say so from now on. A
        // shell command the harness moved to the background reports the same
        // flag and has no row to update.
        if (
          patch.is_backgrounded === true &&
          previous?.taskType === "local_bash" &&
          previous.toolUseId !== undefined
        ) {
          yield* scheduleForegroundBashDeadline(context, message.task_id, previous.toolUseId, true);
        }
        if (
          patch.is_backgrounded === true &&
          previous?.toolUseId &&
          (isClaudeAgentTaskType(previous.taskType) ||
            previous.subagentType !== undefined ||
            context.codexExecRuns.has(message.task_id))
        ) {
          yield* emitSubagentMetadata(context, {
            callId: previous.toolUseId,
            isBackgrounded: true,
          });
        }

        yield* offerRuntimeEvent({
          ...base,
          type: "task.progress",
          payload: {
            taskId: RuntimeTaskId.make(message.task_id),
            description: description ?? describeClaudeTaskStatus(status),
            ...(error ? { summary: error } : {}),
            ...(previous?.ownerAgentToolUseId
              ? { ownerAgentToolUseId: previous.ownerAgentToolUseId }
              : {}),
            ...stoppableTaskFlag(context, previous?.ambient),
          },
        });
        return;
      }
      case "task_notification": {
        const previous = context.tasks.get(message.task_id);
        // A workflow an earlier process started and never closed: this
        // process sent no task_started for it, so the notice names its type.
        const closesEarlierWorkflow =
          message.reason === "unfinished_at_resume" && message.task_type === "local_workflow";
        if (
          previous?.taskType === "local_workflow" ||
          context.workflowRuns.has(message.task_id) ||
          closesEarlierWorkflow
        ) {
          yield* settleWorkflowFromNotification(context, message);
          return;
        }
        // Dropped when a terminal task_updated patch already settled the task —
        // see the task_updated handler for the single-completion invariant.
        if (completedTaskStatusFromClaudeStatus(previous?.status) !== undefined) {
          return;
        }
        const toolUseId = previous?.toolUseId ?? nonEmptyString(message.tool_use_id);
        yield* emitTaskCompletedOnce(
          context,
          {
            taskId: message.task_id,
            status: message.status,
            ...(message.summary ? { summary: message.summary } : {}),
            ...(message.usage ? { usage: message.usage } : {}),
            ...(toolUseId ? { toolUseId } : {}),
            ...closedAtResume(message),
          },
          message,
        );
        return;
      }
      case "files_persisted":
        yield* offerRuntimeEvent({
          ...base,
          type: "files.persisted",
          payload: {
            files: Array.isArray(message.files)
              ? message.files.map((file: { filename: string; file_id: string }) => ({
                  filename: file.filename,
                  fileId: file.file_id,
                }))
              : [],
            ...(Array.isArray(message.failed)
              ? {
                  failed: message.failed.map((entry: { filename: string; error: string }) => ({
                    filename: entry.filename,
                    error: entry.error,
                  })),
                }
              : {}),
          },
        });
        return;
      case "permission_denied": {
        const denied = message as typeof message & {
          readonly tool_name?: unknown;
          readonly decision_reason?: unknown;
        };
        const toolName =
          typeof denied.tool_name === "string" && denied.tool_name.trim().length > 0
            ? denied.tool_name.trim()
            : "unknown";
        const reason =
          typeof denied.decision_reason === "string" && denied.decision_reason.trim().length > 0
            ? `: ${denied.decision_reason.trim()}`
            : "";
        yield* emitRuntimeWarning(context, `Claude denied tool '${toolName}'${reason}.`, message);
        return;
      }
      case "mirror_error": {
        const mirrorError = message as typeof message & { readonly error?: unknown };
        const detail =
          typeof mirrorError.error === "string" && mirrorError.error.trim().length > 0
            ? mirrorError.error.trim()
            : "unknown mirror error";
        yield* emitRuntimeError(context, `Claude workspace mirror error: ${detail}`, message);
        return;
      }
      case "informational": {
        const content = nonEmptyString(message.content);
        if (!content || message.level !== "warning") {
          yield* Effect.logDebug("claude.sdk.informational", {
            threadId: context.session.threadId,
            level: message.level,
            content: message.content,
          });
          return;
        }
        const isPersistenceWarning = isClaudeSessionPersistenceWarning(content);
        if (
          isPersistenceWarning &&
          isClaudeDisabledSessionPersistenceWarning(content) &&
          context.sessionPersistenceDisabledWarningEmitted
        ) {
          yield* Effect.logInfo("claude.session-persistence.warning-duplicate", {
            threadId: context.session.threadId,
            content,
          });
          return;
        }
        if (isPersistenceWarning) context.persistenceWarned = true;
        if (isClaudeDisabledSessionPersistenceWarning(content)) {
          context.sessionPersistenceDisabledWarningEmitted = true;
        }
        yield* emitRuntimeWarning(context, content, message, {
          warningKind: isPersistenceWarning
            ? CLAUDE_SESSION_PERSISTENCE_WARNING_KIND
            : "claude-informational",
        });
        return;
      }
      case "api_retry": {
        // A usage limit can leave even the first retry waiting for hours.
        if (message.attempt <= 1 && !message.usage_limit) {
          yield* Effect.logInfo("claude.api-retry.first-attempt", {
            threadId: context.session.threadId,
            message,
          });
          return;
        }
        yield* emitRuntimeWarning(context, describeApiRetry(message), message, {
          warningKind: "api-retry",
        });
        return;
      }
      case "model_refusal_fallback": {
        const fallback = extractClaudeModelFallback(context, message, "fallback:refusal");
        if (fallback) {
          yield* offerRuntimeEvent({
            ...base,
            type: "model.rerouted",
            payload: fallback,
          });
        } else {
          yield* emitRuntimeWarning(
            context,
            "Claude substituted a fallback response after a refusal.",
            message,
            { warningKind: "model-fallback" },
          );
        }
        return;
      }
      case "model_refusal_no_fallback": {
        yield* emitRuntimeWarning(context, describeClaudeModelRefusalNoFallback(message), message, {
          warningKind: "model-refusal",
        });
        return;
      }
      case "session_writes_lost": {
        yield* emitRuntimeWarning(context, describeClaudeSessionWritesLost(message), message, {
          warningKind: CLAUDE_SESSION_PERSISTENCE_WARNING_KIND,
        });
        return;
      }
      case "notification": {
        // Claude Code says why a session asked to start in Code Mode started
        // without it (an unsupported model, say). A new conversation is then an
        // ordinary one and resumes that way. A resumed Code Mode conversation
        // keeps the flag until `system:init` arrives: older CLIs and transient
        // failures refuse startup after this notice, whereas 2.1.339+ can open
        // the session in ordinary tools for good.
        const refusal = (message as { readonly code_mode_refusal?: unknown }).code_mode_refusal;
        if (typeof refusal !== "string" || !context.codeMode) {
          return;
        }
        if (context.startedFresh || context.initObserved) {
          context.codeMode = false;
          context.codeModeRefusedBeforeInit = false;
          yield* updateResumeCursor(context);
        } else {
          context.codeModeRefusedBeforeInit = true;
        }
        yield* emitRuntimeWarning(context, message.text, message, {
          warningKind: CLAUDE_CODE_MODE_REFUSED_WARNING_KIND,
        });
        return;
      }
      case "session_state_changed": {
        if (message.state !== "idle") {
          if (context.pendingManualCompaction !== undefined) {
            context.pendingManualCompaction.observedActivity = true;
          }
          return;
        }
        if (context.turnState === undefined) {
          // A trailing `idle` from the previous turn can arrive after `/compact`
          // is queued but before Claude starts processing it; ignore it so
          // `sendTurn` cannot slip ahead of the pending `/compact` result.
          if (
            context.pendingManualCompaction !== undefined &&
            !context.pendingManualCompaction.observedActivity
          ) {
            return;
          }
          if (context.activeCompaction !== undefined) {
            const alreadySucceeded = context.activeCompaction.succeeded === true;
            yield* settleActiveCompaction(context, {
              status: alreadySucceeded ? "completed" : "failed",
              ...(!alreadySucceeded
                ? { error: "Context compaction ended before completing." }
                : {}),
              raw: base.raw,
            });
          }
          if (!context.stopped && context.session.status === "running") {
            context.session = {
              ...context.session,
              status: "ready",
              updatedAt: yield* nowIso,
            };
            yield* offerRuntimeEvent({
              ...base,
              type: "session.state.changed",
              payload: {
                state: "ready",
                reason: "session_state_changed:idle",
                detail: message,
              },
            });
          }
          yield* resolvePendingManualCompaction(context);
        }
        return;
      }
      // SDK bookkeeping with no user-facing activity. Other notifications and
      // elicitations surface through the approval/user-input flows instead.
      case "commands_changed":
      case "elicitation_complete":
      case "local_command_output":
      case "memory_recall":
      case "plugin_install":
        return;
      default:
        // Exhaustive today; newer CLIs may add subtypes we don't know yet.
        // Diagnostics for developers, not a user-visible runtime warning.
        yield* Effect.logDebug("claude.sdk.system-message.unhandled", {
          threadId: context.session.threadId,
          subtype: (message as { subtype?: string }).subtype ?? "unknown",
          message,
        });
        return;
    }
  });

  const handleSdkTelemetryMessage = Effect.fn("handleSdkTelemetryMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage | SDKCommandLifecycleMessage,
  ) {
    if (message.type === "command_lifecycle") {
      // Slash-command bookkeeping; the raw payload is already captured by
      // logNativeSdkMessage and there is no user-facing activity to project.
      yield* Effect.logDebug("claude.sdk.command-lifecycle", {
        threadId: context.session.threadId,
        state: message.state,
        commandUuid: message.command_uuid,
      });
      return;
    }

    const stamp = yield* makeEventStamp();
    const base = {
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      providerRefs: nativeProviderRefs(context),
      raw: {
        source: "claude.sdk.message" as const,
        method: sdkNativeMethod(message),
        messageType: message.type,
        payload: message,
      },
    };

    if (message.type === "tool_progress") {
      // Claude Code pings every 30 s while a long call runs, under the call's
      // id plus `-heartbeat-N`. The call's own step already shows it running,
      // so a ping would only add a second step that never finishes.
      if (message.heartbeat === true || /-heartbeat-\d+$/u.test(message.tool_use_id)) {
        return;
      }
      yield* offerRuntimeEvent({
        ...base,
        type: "tool.progress",
        payload: {
          toolUseId: message.tool_use_id,
          toolName: message.tool_name,
          elapsedSeconds: message.elapsed_time_seconds,
          ...(message.task_id ? { summary: `task:${message.task_id}` } : {}),
        },
      });
      return;
    }

    if (message.type === "tool_use_summary") {
      yield* offerRuntimeEvent({
        ...base,
        type: "tool.summary",
        payload: {
          summary: message.summary,
          ...(message.preceding_tool_use_ids.length > 0
            ? {
                precedingToolUseIds: message.preceding_tool_use_ids,
              }
            : {}),
        },
      });
      return;
    }

    if (message.type === "auth_status") {
      yield* offerRuntimeEvent({
        ...base,
        type: "auth.status",
        payload: {
          isAuthenticating: message.isAuthenticating,
          output: message.output,
          ...(message.error ? { error: message.error } : {}),
        },
      });
      return;
    }

    if (message.type === "rate_limit_event") {
      if (context.turnState) {
        // A later report that lets usage through means the limit passed.
        applyClaudeTurnRateLimitInfo(context.turnState, message.rate_limit_info);
      }
      yield* offerRuntimeEvent({
        ...base,
        type: "account.rate-limits.updated",
        payload: {
          rateLimits: message,
        },
      });
      yield* reportAccountRateLimits(message.rate_limit_info);
      return;
    }
  });

  /** Publishes one of a subagent's file edits as its own `file_change` item,
   *  tagged with the collab tool item that owns the agent. The tag is what
   *  keeps the row out of the main transcript (the timeline drops entries
   *  carrying `sourceAgentThreadId`) while the turn's live diff evidence and
   *  the agent's own work log both pick it up. The item id is the subagent's
   *  tool_use id, so the estimate emitted when the edit is requested and the
   *  exact stat emitted when it completes are the same item, not two edits. */
  const emitSubagentFileChange = Effect.fn("emitSubagentFileChange")(function* (
    context: ClaudeSessionContext,
    input: {
      readonly ownerItemId: string;
      readonly toolUseId: string;
      readonly toolName: string;
      readonly stat: FileChangeStat;
      readonly status: "inProgress" | "completed";
      readonly raw?: ProviderRuntimeEvent["raw"];
    },
  ) {
    const stamp = yield* makeEventStamp();
    const toolInput = fileChangeToolInputPreview(input.toolName, input.stat.path);
    const detail = summarizeToolRequest(input.toolName, toolInput, { cwd: context.session.cwd });
    const label = subagentLabelForItemId(context, input.ownerItemId);
    yield* offerRuntimeEvent({
      type: input.status === "completed" ? "item.completed" : "item.updated",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
      itemId: asRuntimeItemId(input.toolUseId),
      payload: {
        itemType: "file_change",
        status: input.status,
        title: titleForTool("file_change"),
        ...(detail ? { detail } : {}),
        data: {
          toolName: input.toolName,
          input: toolInput,
          changes: [input.stat],
          sourceAgentThreadId: input.ownerItemId,
          ...(label ? { sourceAgentLabel: label } : {}),
        },
      },
      providerRefs: nativeProviderRefs(context, {
        providerItemId: input.toolUseId,
      }),
      ...(input.raw ? { raw: input.raw } : {}),
    });
  });

  /** Messages forwarded from inside a subagent (`forwardSubagentText`).
   *  Complete assistant envelopes stream into the spawning collab tool item
   *  as live progress text; parent-attributed stream deltas and the
   *  subagent's internal user/tool-result messages are dropped — per-message
   *  granularity keeps event volume bounded under parallel subagents.
   *  Nested subagents (depth 2+) are attributed to the top-level tool item
   *  through the spawn ancestry recorded from their parent's messages. */
  const handleSubagentForwardedMessage = Effect.fn("handleSubagentForwardedMessage")(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
    parentToolUseId: string,
  ) {
    if (message.type !== "assistant") {
      return;
    }
    const topLevelItemId = context.subagentSpawnAncestry.get(parentToolUseId) ?? parentToolUseId;
    // A foreground agent's Task tool is still in flight while its messages
    // stream (`collabAgentToolsByItemId` is only populated once the
    // tool_result lands); background agents are found through the launch
    // record kept for the session lifetime.
    const tool =
      Array.from(context.inFlightTools.values()).find(
        (inFlight) => inFlight.itemId === topLevelItemId,
      ) ?? context.collabAgentToolsByItemId.get(topLevelItemId);
    if (
      tool === undefined ||
      tool.itemType !== "collab_agent_tool_call" ||
      context.completedCollabAgentItemIds.has(topLevelItemId) ||
      context.structuredCompletedCollabAgentItemIds.has(topLevelItemId)
    ) {
      return;
    }
    // Register any Agent spawns this subagent issues, so messages from the
    // nested agent (keyed by the spawn's tool_use id) route here too. Runs
    // before the empty-text return: a spawn-only message carries no text.
    recordSubagentSpawns(context, (message.message as { content?: unknown }).content, tool.itemId);
    // File edits the agent just requested, estimated from their input. Also
    // runs before the empty-text return: a tool-only message carries no text.
    for (const edit of subagentFileChangeToolUses(
      (message.message as { content?: unknown }).content,
    )) {
      // The PostToolUse hook races this message and can win, in which case it
      // could not tell whose edit it was yet. Its exact stat is waiting here,
      // and is consumed rather than left for a tool_result a subagent's edit
      // never produces.
      const applied = context.fileChangeStatsByToolUseId.get(edit.toolUseId);
      context.fileChangeStatsByToolUseId.delete(edit.toolUseId);
      yield* emitSubagentFileChange(context, {
        ownerItemId: tool.itemId,
        toolUseId: edit.toolUseId,
        toolName: edit.toolName,
        stat: applied ?? edit.stat,
        status: applied ? "completed" : "inProgress",
        raw: {
          source: "claude.sdk.message",
          method: "claude/assistant/subagent-file-change",
          payload: message,
        },
      });
    }
    const text = extractTextContent((message.message as { content?: unknown }).content)
      .trim()
      .slice(0, SUBAGENT_LIVE_TEXT_MAX_CHARS);
    if (text.length === 0) {
      return;
    }
    // A spawn names its model as an alias, or not at all when the agent
    // inherits. The agent's own messages state the resolved id, which is the
    // only place the exact model appears while it runs. A message the CLI
    // wrote itself (an API error, say) names a placeholder instead.
    const messageModel = nonEmptyString((message.message as { model?: unknown }).model);
    const subagentModel = messageModel === CLAUDE_SYNTHETIC_MODEL ? undefined : messageModel;
    const stamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "item.updated",
      eventId: stamp.eventId,
      provider: PROVIDER,
      createdAt: stamp.createdAt,
      threadId: context.session.threadId,
      ...(context.turnState
        ? {
            turnId: asCanonicalTurnId(context.turnState.turnId),
          }
        : {}),
      itemId: asRuntimeItemId(tool.itemId),
      payload: {
        itemType: tool.itemType,
        status: "inProgress",
        title: tool.title,
        ...(tool.detail ? { detail: tool.detail } : {}),
        data: {
          toolName: tool.toolName,
          input: tool.input,
          subagentLiveText: text,
          subagentLiveTextAt: stamp.createdAt,
          ...(subagentModel ? { subagentModel } : {}),
        },
      },
      providerRefs: nativeProviderRefs(context, {
        providerItemId: tool.itemId,
      }),
      raw: {
        source: "claude.sdk.message",
        method: "claude/assistant/subagent-forwarded",
        payload: message,
      },
    });
  });

  const handleSdkMessage = Effect.fnUntraced(function* (
    context: ClaudeSessionContext,
    message: SDKMessage,
  ) {
    yield* logNativeSdkMessage(context, message);
    yield* ensureThreadId(context, message);

    const goalReply = claudeGoalCommandReply(message);
    if (goalReply !== undefined && (yield* handleGoalCommandReply(context, goalReply))) {
      return;
    }

    // Some refusals, a subagent's too, come with no rate_limit_event, and only the note names the model.
    const refusal = message.type === "assistant" ? apiErrorRateLimitInfo(message) : undefined;
    if (refusal !== undefined) yield* reportAccountRateLimits(refusal);

    // Forwarded subagent conversation (`forwardSubagentText`) must never
    // reach the main-transcript handlers below. Scoped to the conversation
    // message types: tool_progress also carries parent_tool_use_id but keeps
    // its existing telemetry routing.
    if (
      message.type === "assistant" ||
      message.type === "user" ||
      message.type === "stream_event"
    ) {
      const parentToolUseId = readParentToolUseId(message);
      if (parentToolUseId !== undefined) {
        if (message.type === "assistant") {
          trackResumedSubagentMessageUsage(context, message);
          yield* handleSubagentForwardedMessage(context, message, parentToolUseId);
        }
        return;
      }
    }

    switch (message.type) {
      case "stream_event":
        yield* handleStreamEvent(context, message);
        return;
      case "user":
        yield* handleUserMessage(context, message);
        return;
      case "assistant":
        yield* handleAssistantMessage(context, message);
        return;
      case "result":
        yield* handleResultMessage(context, message);
        return;
      case "prompt_suggestion":
        yield* handlePromptSuggestionMessage(context, message);
        return;
      case "system":
        if (sdkMessageSubtype(message) === "thinking_tokens") {
          const thinkingTokensEstimate = normalizeClaudeThinkingTokens(message);
          if (thinkingTokensEstimate !== undefined && context.turnState) {
            context.turnState.thinkingTokensEstimate = Math.max(
              context.turnState.thinkingTokensEstimate ?? 0,
              thinkingTokensEstimate,
            );
          }
          return;
        }
        yield* handleSystemMessage(context, message);
        return;
      case "tool_progress":
      case "tool_use_summary":
      case "auth_status":
      case "rate_limit_event":
        yield* handleSdkTelemetryMessage(context, message);
        return;
      default:
        if (isSdkCommandLifecycleMessage(message)) {
          yield* handleSdkTelemetryMessage(context, message);
          return;
        }
        // The CLI regularly ships message types ahead of the SDK typings;
        // they are diagnostics for developers, not something to surface as a
        // user-visible runtime warning.
        yield* Effect.logDebug("claude.sdk.message.unhandled", {
          threadId: context.session.threadId,
          messageType: sdkMessageType(message) ?? "unknown",
          message,
        });
        return;
    }
  });

  /**
   * Replaces a process failure's detail when the session's working directory
   * turned out to be gone.
   *
   * The SDK reports a spawn that failed because its `cwd` does not exist as a
   * missing Claude binary — the errno is the same, and it only checks its own
   * executable. Left alone, a deleted worktree reads as a broken install and
   * sends the user to reinstall a CLI that is sitting right where it should be.
   * A directory that is confirmed gone outranks whatever the SDK guessed.
   */
  const withMissingCheckoutDetail = (
    error: ProviderAdapterProcessError,
    cwd: string | undefined,
  ): Effect.Effect<ProviderAdapterProcessError> =>
    classifySpawnFailure({ cwd, error: error.cause ?? error, errorHidesErrno: true }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.map((classification) =>
        classification === "missing-working-directory" && cwd !== undefined
          ? new ProviderAdapterProcessError({
              provider: PROVIDER,
              threadId: error.threadId,
              detail: missingWorkingDirectoryDetail(cwd),
              ...(error.cause !== undefined ? { cause: error.cause } : {}),
            })
          : error,
      ),
    );

  const runSdkStream = (
    context: ClaudeSessionContext,
  ): Effect.Effect<void, ProviderAdapterProcessError> =>
    Stream.fromAsyncIterable(context.query, (cause) =>
      toProcessError(cause, "Claude runtime stream failed.", context.session.threadId),
    ).pipe(
      Stream.takeWhile(() => !context.stopped),
      Stream.runForEach((message) => handleSdkMessage(context, message)),
      Effect.catch((error) =>
        withMissingCheckoutDetail(error, context.session.cwd).pipe(Effect.flatMap(Effect.fail)),
      ),
    );

  const handleStreamExit = Effect.fn("handleStreamExit")(function* (
    context: ClaudeSessionContext,
    exit: Exit.Exit<void, ProviderAdapterProcessError>,
  ) {
    if (context.stopped) {
      return;
    }

    if (context.startFailure !== undefined) {
      // Claude Code already said why it would not start. Its exit adds only
      // "exited with code 1", so it is not reported again.
      const failure = context.startFailure;
      if (context.turnState) {
        yield* failTurnOnStartFailure(context, failure);
      }
      // Whoever asked about the goal hears why, not just that it stopped.
      const goalCommand = context.goalCommand;
      if (goalCommand !== undefined) {
        context.goalCommand = undefined;
        yield* Deferred.succeed(goalCommand.reply, { accepted: false, text: failure.message });
      }
      yield* stopSessionInternal(context, {
        emitExitEvent: true,
        exitKind: "error",
        exitReason: failure.message,
        recoverable: true,
      });
      return;
    }

    if (Exit.isFailure(exit)) {
      if (isClaudeInterruptedCause(exit.cause)) {
        if (context.turnState) {
          yield* completeTurn(
            context,
            "interrupted",
            interruptionMessageFromClaudeCause(exit.cause),
          );
        }
      } else if (isClaudeSigtermExitCause(exit.cause)) {
        if (context.turnState) {
          yield* completeTurn(context, "interrupted", "Claude session was stopped.");
        }
      } else {
        const message = messageFromClaudeStreamCause(exit.cause, "Claude runtime stream failed.");
        yield* emitRuntimeError(context, message, Cause.pretty(exit.cause));
        yield* completeTurn(context, "failed", message);
      }
    } else if (context.turnState) {
      // The stream can end on the service's error before the result that
      // reports it. The error is why the turn ended, so it must not be lost.
      const apiErrorText = context.turnState.apiErrorText;
      if (apiErrorText) {
        const failureCategory = claudeFailureCategory(undefined, context.turnState.apiErrorKind);
        yield* emitRuntimeError(context, apiErrorText, undefined, failureCategory);
        yield* completeTurn(context, "failed", apiErrorText, undefined, failureCategory);
      } else {
        yield* completeTurn(context, "interrupted", "Claude runtime stream ended.");
      }
    }

    yield* stopSessionInternal(context, {
      emitExitEvent: true,
    });
  });

  const stopSessionInternal = Effect.fn("stopSessionInternal")(function* (
    context: ClaudeSessionContext,
    options?: {
      readonly emitExitEvent?: boolean;
      readonly exitKind?: RuntimeSessionExitKind;
      readonly exitReason?: string;
      readonly interruptStreamFiber?: boolean;
      readonly recoverable?: boolean;
    },
  ) {
    if (context.stopped) return;

    context.stopped = true;
    for (const { fiber } of context.foregroundBashDeadlines.values()) {
      yield* Fiber.interrupt(fiber);
    }
    context.foregroundBashDeadlines.clear();
    context.foregroundBashToolUseIds.clear();
    // First, so nothing this runtime left running can use its tools again.
    if (context.mcpCredentialGeneration !== undefined) {
      yield* mcpSessionRegistry.revoke(context.session.threadId, context.mcpCredentialGeneration);
    }

    for (const [requestId, pending] of context.pendingApprovals) {
      yield* Deferred.succeed(pending.decision, "cancel");
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "request.resolved",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
        requestId: asRuntimeRequestId(requestId),
        payload: {
          requestType: pending.requestType,
          decision: "cancel",
        },
        providerRefs: nativeProviderRefs(context),
      });
    }
    context.pendingApprovals.clear();

    // Questions still open get no answer: their askers see the session gone.
    for (const pending of context.pendingUserInputs.values()) {
      yield* Deferred.succeed(pending.answers, { answers: {} });
    }
    context.pendingUserInputs.clear();

    const goalCommand = context.goalCommand;
    context.goalCommand = undefined;
    context.lateGoalCommands = [];
    if (goalCommand !== undefined) {
      yield* Deferred.succeed(goalCommand.reply, {
        accepted: false,
        text: "The Claude session stopped before it answered.",
      });
    }

    if (context.turnState) {
      yield* completeTurn(context, "interrupted", "Session stopped.");
    } else if (context.activeCompaction !== undefined) {
      yield* settleActiveCompaction(context, {
        status: "failed",
        error: "Session stopped during context compaction.",
      });
    }
    yield* resolvePendingManualCompaction(context);

    // Workflows live inside the CLI process this closes: none outlives it.
    const workflowEndedAt = yield* nowIso;
    for (const taskId of context.workflowRuns.liveTaskIds()) {
      yield* emitWorkflowRunUpdate(
        context,
        context.workflowRuns.ended({
          taskId,
          status: "stopped",
          endedAt: workflowEndedAt,
          statusReason: "session-ended",
          nowMs: Date.now(),
        }),
        undefined,
      );
    }

    // Check-backs fire inside the CLI process this closes: only durable ones,
    // saved to the project, outlive it.
    if (context.checkBacks.current.length > 0) {
      const ended = context.checkBacks.current.filter((checkBack) => !checkBack.durable);
      const kept = context.checkBacks.current.filter((checkBack) => checkBack.durable);
      context.checkBacks.current = [];
      yield* emitCheckBacksUpdated(context, kept, ended);
    }

    yield* Queue.shutdown(context.promptQueue);

    const streamFiber = context.streamFiber;
    context.streamFiber = undefined;
    if (
      options?.interruptStreamFiber !== false &&
      streamFiber &&
      streamFiber.pollUnsafe() === undefined
    ) {
      yield* Fiber.interrupt(streamFiber);
    }

    yield* Effect.try({
      try: () => context.query.close(),
      catch: (cause) =>
        new ProviderAdapterProcessError({
          provider: PROVIDER,
          threadId: context.session.threadId,
          detail: toMessage(cause, "Failed to close Claude runtime query."),
          cause,
        }),
    }).pipe(
      Effect.catch((cause) =>
        emitRuntimeError(context, "Failed to close Claude runtime query.", cause),
      ),
    );
    if (context.cli !== undefined) yield* watchCliExit(context.cli);

    const updatedAt = yield* nowIso;
    context.session = {
      ...context.session,
      status: "closed",
      activeTurnId: undefined,
      updatedAt,
    };

    if (options?.emitExitEvent !== false) {
      const stamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.exited",
        eventId: stamp.eventId,
        provider: PROVIDER,
        createdAt: stamp.createdAt,
        threadId: context.session.threadId,
        payload: {
          reason: options?.exitReason ?? "Session stopped",
          ...(options?.recoverable !== undefined ? { recoverable: options.recoverable } : {}),
          exitKind: options?.exitKind ?? "graceful",
        },
        providerRefs: {},
      });
    }

    sessions.delete(context.session.threadId);
  });

  const requireSession = (
    threadId: ThreadId,
  ): Effect.Effect<ClaudeSessionContext, ProviderAdapterError> => {
    const context = sessions.get(threadId);
    if (!context) {
      return Effect.fail(
        new ProviderAdapterSessionNotFoundError({
          provider: PROVIDER,
          threadId,
        }),
      );
    }
    if (context.stopped || context.session.status === "closed") {
      return Effect.fail(
        new ProviderAdapterSessionClosedError({
          provider: PROVIDER,
          threadId,
        }),
      );
    }
    return Effect.succeed(context);
  };

  type StartInput = Parameters<ClaudeAdapterShape["startSession"]>[0];
  const prewarmQuery: ClaudeAdapterLiveOptions["prewarmQuery"] =
    options?.prewarmQuery ?? (options?.createQuery ? undefined : (params) => prewarm(params));
  const makeCallbackState = Effect.gen(function* () {
    return {
      pendingApprovals: new Map<ApprovalRequestId, PendingApproval>(),
      pendingUserInputs: new Map<ApprovalRequestId, PendingUserInput>(),
      inFlightTools: new Map<number, ToolInFlight>(),
      fileChangeStatsByToolUseId: new Map<string, FileChangeStat>(),
      contextRef: yield* Ref.make<ClaudeSessionContext | undefined>(undefined),
    };
  });
  interface Parked {
    readonly spare: ClaudeSpare;
    readonly credential: McpCredential;
    readonly callbacks: Effect.Success<typeof makeCallbackState>;
    readonly cli: ClaudeSessionContext["cli"];
    readonly launchKey: string;
    adopted: boolean;
  }
  const standbys = yield* makeStandbyRegistry<Parked>();
  const starting = new Set<ThreadId>();
  // The SDK's exit promise proves when even a spare without a PID is gone.
  const unreportedSpares = new Map<number, ThreadId>();
  let generation = 0;
  let prewarmUnsupported = false;
  const invalidateStandbys = Effect.suspend(() => {
    generation++;
    prewarmUnsupported = false;
    return standbys.closeAll;
  });
  if (options?.standbyInvalidations) {
    yield* Stream.runForEach(options.standbyInvalidations, () => invalidateStandbys).pipe(
      Effect.forkScoped,
    );
  }

  // Hooks close over the access mode and cwd. MCP grants are immutable
  // from the first tools/list, even while the process is parked.
  const standbyKey = (input: StartInput) =>
    JSON.stringify([
      generation,
      input.cwd,
      input.runtimeMode,
      input.modelSelection,
      input.roomTools === true,
      input.guideTools === true,
      input.scheduleTools === true,
      input.scheduledRunTools === true,
      input.agentPages === true,
      input.artifacts === true,
      input.commandRequests === true,
      input.deviceTools === true,
      computerStandbyKey(input.computerTools === true),
      input.codeMode === true,
      input.promptSuggestions !== false,
      input.worktreeEnvironment ?? {},
    ]);

  // Parking follows the same launch path as a cold query up to the point
  // where the SDK binds a conversation. Only Send can replace a session.
  type LaunchClaude = (
    input: StartInput,
    parking?: {
      scope: Scope.Closeable;
      prewarm: NonNullable<ClaudeAdapterLiveOptions["prewarmQuery"]>;
    },
  ) => Effect.Effect<ProviderSession | Parked | undefined, ProviderAdapterError, Scope.Scope>;
  const launch: LaunchClaude = Effect.fn("ClaudeAdapter.launchQueryOrStandby")(
    function* (input, parking) {
      if (input.provider !== undefined && input.provider !== PROVIDER) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startSession",
          issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
        });
      }

      // A room's side answer (see ProviderSessionStartInput.lockdown) forks
      // the answering agent's conversation, or starts fresh without one. It
      // never resumes a session of its own. An independent review always
      // starts fresh.
      const sideKind = roomSideKindOf(input.lockdown);
      const lockdown = sideKind !== undefined;
      const requestedResumeState = lockdown
        ? sideKind === "ask" &&
          input.forkFrom !== undefined &&
          isUuid(input.forkFrom.providerThreadId)
          ? { resume: input.forkFrom.providerThreadId }
          : undefined
        : readClaudeResumeState(input.resumeCursor);
      // Validate the parsed session ID before replacing a live conversation.
      if (
        !lockdown &&
        input.resumePolicy === "required" &&
        requestedResumeState?.resume === undefined
      ) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startSession",
          issue: "Cannot resume this Claude conversation without a valid session ID.",
        });
      }

      const existingContext = sessions.get(input.threadId);
      if (parking && (existingContext || lockdown)) return;
      if (existingContext) {
        // Replacing a live session tears down its Claude process, and any
        // background tasks (subagents, backgrounded commands) run inside that
        // process — a silent replace kills them mid-flight. Refuse while work
        // is pending; callers must stop the session explicitly to discard it.
        // A dead process never blocks here: stream-end cleanup deletes the
        // context from the session map before this check can see it.
        const runningTaskIds = existingContext.stopped
          ? []
          : Array.from(existingContext.tasks.entries())
              .filter(([, task]) => completedTaskStatusFromClaudeStatus(task.status) === undefined)
              .map(([taskId]) => taskId);
        if (runningTaskIds.length > 0) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: `Refusing to replace the live Claude session for thread '${input.threadId}' while ${runningTaskIds.length} background task(s) are still running. Stop the session first to discard them.`,
          });
        }
        yield* Effect.logWarning("claude.session.replacing", {
          threadId: input.threadId,
          existingSessionStatus: existingContext.session.status,
          reason: "startSession called with existing active session",
        });
        yield* stopSessionInternal(existingContext, {
          emitExitEvent: false,
        }).pipe(
          // Replacement cleanup is best-effort: never block the new session on
          // either typed failures or unexpected defects from tearing down the old one.
          Effect.catchCause((cause) =>
            Effect.logWarning("claude.session.replace.stop-failed", {
              threadId: input.threadId,
              cause,
            }),
          ),
        );
      }

      const startedAt = yield* nowIso;
      const threadId = input.threadId;
      const isCodeModeSideFork =
        requestedResumeState?.resume !== undefined &&
        lockdown &&
        (readClaudeResumeState(input.forkFrom?.sourceResumeCursor)?.codeMode === true ||
          // The saved binding can still name the conversation Claude replaced
          // (a resume moved out of its worktree), so ask the live session too.
          [...sessions.values()].some(
            (session) =>
              session.codeMode && session.resumeSessionId === requestedResumeState.resume,
          ));
      const modelSelection =
        input.modelSelection?.instanceId === boundInstanceId ? input.modelSelection : undefined;
      const roomGrant = roomEndpointGrant(input, sideKind);
      const agentPages = input.agentPages === true && !lockdown;
      const artifacts = input.artifacts === true && agentPages;
      const sdkEnvironment = {
        ...withUsualCommandLookup(claudeEnvironment),
        ...input.worktreeEnvironment,
        ...(artifacts ? CLAUDE_ARTIFACT_ENVIRONMENT : CLAUDE_ARTIFACT_OFF_ENVIRONMENT),
        ...CLAUDE_STARTUP_FAILURE_RESULTS_ENVIRONMENT,
      };
      const claudeBinaryPath = yield* Effect.try({
        try: () => claudeSdkExecutable(claudeSettings.binaryPath, claudeEnvironment),
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId,
            detail: toMessage(cause, "Claude was not found on PATH."),
            cause,
          }),
      });
      // Claude Code before 2.1.339 refuses to reopen a Code Mode conversation
      // without Code Mode, and 2.1.339+ still refuses over a custom gateway or
      // third-party provider. A side answer's locked-down tools leave Code Mode
      // out, so fail fast there and let the reactor start fresh with the room's
      // recent messages. On first-party 2.1.339+, the fork moves to ordinary
      // read-only tools cleanly.
      const prefetchedLaunchVersion =
        isCodeModeSideFork && options?.readLaunchVersion !== undefined
          ? yield* options.readLaunchVersion({
              executable: claudeBinaryPath,
              cwd: input.cwd,
              environment: sdkEnvironment,
            })
          : undefined;
      if (
        isCodeModeSideFork &&
        !claudeCanForkCodeModeWithoutCodeMode(prefetchedLaunchVersion, sdkEnvironment)
      ) {
        return yield* new ProviderAdapterProcessError({
          provider: PROVIDER,
          threadId,
          detail: `Claude conversation ${requestedResumeState.resume} runs in Code Mode, which a side answer can't continue.`,
        });
      }
      // Kick off independent pre-spawn lookups before transcript verification so
      // transcript relocation/reading overlaps with model metadata, worktree
      // detection, page assets setup, and launch-version probing.
      const preSpawnFiber = yield* Effect.forkChild(
        Effect.all(
          {
            modelMetadata: modelSelection
              ? resolveModelMetadata(modelSelection.model)
              : Effect.succeed(undefined),
            settingsChoices: currentSettingsChoices(threadId),
            runsInManagedWorktree: input.cwd
              ? isLinkedWorktreeCheckout(input.cwd).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                )
              : Effect.succeed(false),
            pageAssets: agentPages
              ? ensurePageAssetsDir(parseSessionKey(threadId).threadId).pipe(
                  Effect.map((dir): string | undefined => dir),
                  Effect.orElseSucceed(() => undefined),
                )
              : Effect.succeed<string | undefined>(undefined),
            launchVersion: isCodeModeSideFork
              ? Effect.succeed(prefetchedLaunchVersion)
              : options?.readLaunchVersion !== undefined
                ? options.readLaunchVersion({
                    executable: claudeBinaryPath,
                    cwd: input.cwd,
                    environment: sdkEnvironment,
                  })
                : Effect.succeed(undefined),
          },
          { concurrency: "unbounded" },
        ),
      );

      // Claude Code scopes transcript lookup to the cwd-derived project
      // directory, so resuming after the session's original cwd disappeared
      // (e.g. a cleaned-up worktree) fails every retry even though the
      // transcript still exists. Relocate the transcript when it lives under
      // another project directory; start fresh when it is gone entirely.
      let resumeState = requestedResumeState;
      let resumeTranscriptPath: string | undefined;
      // The conversation asked for couldn't be reopened, so this session
      // starts without it (ProviderSession.resumeFailed).
      let resumeFailed = false;
      if (requestedResumeState?.resume !== undefined) {
        const transcriptResolution = yield* ensureClaudeSessionTranscript({
          environment: claudeEnvironment,
          cwd: input.cwd ?? process.cwd(),
          sessionId: requestedResumeState.resume,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          // Verification is best-effort: on filesystem errors keep the
          // native resume as-is rather than blocking session start.
          Effect.catch((cause) =>
            Effect.logWarning("claude.resume.transcript-check-failed", {
              threadId,
              sessionId: requestedResumeState.resume,
              cause,
            }).pipe(Effect.as(undefined)),
          ),
        );
        if (
          transcriptResolution?.outcome === "present" ||
          transcriptResolution?.outcome === "relocated"
        ) {
          resumeTranscriptPath = transcriptResolution.transcriptPath;
        }
        if (transcriptResolution?.outcome === "relocated") {
          yield* Effect.logInfo("claude.resume.transcript-relocated", {
            threadId,
            sessionId: requestedResumeState.resume,
            sourcePath: transcriptResolution.sourcePath,
            transcriptPath: transcriptResolution.transcriptPath,
          });
        } else if (transcriptResolution?.outcome === "missing" && lockdown) {
          // A side answer must not quietly answer without the history it was
          // meant to fork: failing lets the reactor start it fresh, told
          // the room's recent messages instead.
          return yield* new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId,
            detail: `Claude conversation ${requestedResumeState.resume} was not found to answer from.`,
          });
        } else if (
          transcriptResolution?.outcome === "missing" &&
          input.resumePolicy === "required"
        ) {
          // This conversation or none (an early start, say): starting fresh
          // is left to an ordinary start, which tells the thread.
          return yield* new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId,
            detail: `Claude conversation ${requestedResumeState.resume} was not found to resume.`,
          });
        } else if (
          transcriptResolution?.outcome === "missing" &&
          sessionsNeverBegan.delete(requestedResumeState.resume)
        ) {
          // Claude refused to start that session, so it holds nothing to
          // restore and a fresh start loses nothing worth a warning.
          resumeState = undefined;
        } else if (transcriptResolution?.outcome === "missing") {
          yield* Effect.logWarning("claude.resume.transcript-missing", {
            threadId,
            sessionId: requestedResumeState.resume,
            cwd: input.cwd ?? process.cwd(),
            reason: "starting a fresh session because no project directory holds the transcript",
          });
          resumeState = undefined;
          resumeFailed = true;
          // Degraded resume must be visible to the user, not just the server
          // log: the fresh session has none of the thread's earlier context.
          const fallbackStamp = yield* makeEventStamp();
          yield* offerRuntimeEvent({
            type: "runtime.warning",
            eventId: fallbackStamp.eventId,
            provider: PROVIDER,
            createdAt: fallbackStamp.createdAt,
            threadId,
            payload: {
              message:
                "Could not restore this thread's previous Claude session (its transcript is missing). Starting fresh — earlier context from this thread is not available to the model.",
              warningKind: "resume-fallback",
            },
            providerRefs: {},
          });
        }
      }

      const existingResumeSessionId = resumeState?.resume;
      // Code Mode belongs to the conversation: a new one takes the setting, a
      // resumed one keeps the mode it started in, since Claude Code refuses to
      // reopen a Code Mode conversation without it. A side answer never uses
      // it (its tool limits leave it out).
      const codeMode = lockdown
        ? false
        : existingResumeSessionId !== undefined
          ? resumeState?.codeMode === true
          : input.codeMode === true;
      // A side answer's fork gets an id of its own up front, so it is never
      // confused with the conversation it copies.
      const newSessionId =
        !parking && (existingResumeSessionId === undefined || lockdown)
          ? yield* randomUUIDv4
          : undefined;
      let sessionId = lockdown ? newSessionId : (existingResumeSessionId ?? newSessionId);

      // A plain resume re-enters the last worktree the transcript records,
      // whatever cwd it is launched from, so a thread the user moved out of
      // that worktree snaps straight back into it. A forked resume keeps the
      // conversation but not the worktree: fork whenever the recorded
      // worktree is not the checkout this session is being started in. The
      // fork's new session id is adopted like any other reported id.
      const resumeFacts =
        resumeTranscriptPath !== undefined
          ? yield* readClaudeTranscriptResumeFacts(resumeTranscriptPath).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
            )
          : undefined;
      const resumeWorktreePath = input.cwd !== undefined ? resumeFacts?.worktreePath : undefined;
      const forkResumeOutOfWorktree =
        typeof resumeWorktreePath === "string" &&
        input.cwd !== undefined &&
        !isFilesystemPathWithin(input.cwd, resumeWorktreePath);
      if (forkResumeOutOfWorktree) {
        yield* Effect.logInfo("claude.resume.forked-out-of-worktree", {
          threadId,
          sessionId: existingResumeSessionId,
          recordedWorktree: resumeWorktreePath,
          cwd: input.cwd,
        });
      }

      const runtimeContext = yield* Effect.context<never>();
      const runFork = Effect.runForkWith(runtimeContext);
      const runPromise = Effect.runPromiseWith(runtimeContext);

      const promptQueue = yield* Queue.unbounded<PromptQueueItem>();
      const promptItems = Stream.fromQueue(promptQueue).pipe(
        Stream.filter((item) => item.type === "message"),
        Stream.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Stream.empty : Stream.failCause(cause),
        ),
        Stream.toAsyncIterable,
      );
      // The SDK asks for its next message only once it has sent the last one
      // on to the CLI, so that ask is when a message counts as taken.
      const prompt: AsyncIterable<SDKUserMessage> = {
        [Symbol.asyncIterator]() {
          const items = promptItems[Symbol.asyncIterator]();
          let handedOver: Deferred.Deferred<void> | undefined;
          return {
            next: async () => {
              if (handedOver !== undefined) {
                runFork(Deferred.succeed(handedOver, undefined));
                handedOver = undefined;
              }
              const next = await items.next();
              if (next.done) {
                return next;
              }
              handedOver = next.value.taken;
              return { done: false, value: next.value.message };
            },
            return: async (value?: unknown) => {
              await items.return?.(value);
              return { done: true, value: undefined };
            },
          };
        },
      };

      let takenScope: Scope.Closeable | undefined;
      yield* Effect.addFinalizer(() =>
        takenScope ? Scope.close(takenScope, Exit.void) : Effect.void,
      );
      const parked = parking
        ? undefined
        : !lockdown && input.cwd && input.resumeCursor === undefined && input.forkFrom === undefined
          ? (yield* standbys.take(threadId, standbyKey(input), undefined, (scope) => {
              takenScope = scope;
            }))?.value
          : yield* standbys.discard(threadId).pipe(Effect.as(undefined));
      const callbacks = parked?.callbacks ?? (yield* makeCallbackState);
      const {
        pendingApprovals,
        pendingUserInputs,
        inFlightTools,
        fileChangeStatsByToolUseId,
        contextRef,
      } = callbacks;

      // Capture exact per-edit diff stats from the file tools' structured
      // output; the hook resolves before the SDK streams the matching
      // tool_result, so the stats are ready when the item events go out.
      // A subagent's edits are the exception: their tool_result never reaches
      // the main stream, so the hook publishes them itself, replacing the
      // estimate emitted when the edit was requested.
      const applyFileChangeStats = Effect.fn("applyFileChangeStats")(function* (
        hookInput: unknown,
        toolUseId: string,
        stat: FileChangeStat,
      ) {
        const context = yield* Ref.get(contextRef);
        const ownerItemId = context?.subagentToolUseOwners.get(toolUseId);
        if (!context || !ownerItemId) {
          fileChangeStatsByToolUseId.set(toolUseId, stat);
          return;
        }
        const toolName = nonEmptyString((hookInput as { tool_name?: unknown }).tool_name) ?? "Edit";
        yield* emitSubagentFileChange(context, {
          ownerItemId,
          toolUseId,
          toolName,
          stat,
          status: "completed",
        });
      });

      const recordFileChangeStats: HookCallback = (hookInput, toolUseID) => {
        const stat = fileChangeStatFromHookInput(hookInput);
        const toolUseId =
          typeof (hookInput as { tool_use_id?: unknown }).tool_use_id === "string"
            ? ((hookInput as { tool_use_id: string }).tool_use_id ?? toolUseID)
            : toolUseID;
        if (!stat || !toolUseId) {
          return Promise.resolve({});
        }
        return runPromise(
          applyFileChangeStats(hookInput, toolUseId, stat).pipe(
            Effect.catchCause((cause) =>
              Effect.logDebug("claude.hook.file-change-stats", { cause }),
            ),
            Effect.as({}),
          ),
        );
      };

      // Claude reports its whole check-back list as each turn stops; a CLI
      // without the field reports none.
      const reportCheckBacks: HookCallback = (hookInput) =>
        runPromise(
          Effect.gen(function* () {
            const context = yield* Ref.get(contextRef);
            const sessionCrons = (hookInput as { session_crons?: unknown }).session_crons;
            if (!context || context.stopped || !Array.isArray(sessionCrons)) return {};
            const firstReport = !context.checkBacks.reported;
            context.checkBacks.reported = true;
            const checkBacks = claudeCheckBacksFromSessionCrons(
              context.checkBacks,
              sessionCrons.flatMap((cron) => {
                const entry = cron as Partial<ClaudeSessionCron>;
                return typeof entry.id === "string" &&
                  typeof entry.schedule === "string" &&
                  typeof entry.prompt === "string"
                  ? [
                      {
                        id: entry.id,
                        schedule: entry.schedule,
                        recurring: entry.recurring === true,
                        prompt: entry.prompt,
                      },
                    ]
                  : [];
              }),
              Date.now(),
              nonEmptyString(claudeEnvironment.TZ),
            );
            // The first report is whole: after a partial list it is sent even
            // when it reads the same, to settle the saved jobs that list kept.
            if (
              (firstReport && context.checkBacks.current.length > 0) ||
              !sameCheckBacks(context.checkBacks.current, checkBacks)
            ) {
              context.checkBacks.current = checkBacks;
              yield* emitCheckBacksUpdated(context, checkBacks);
            }
            return {};
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logDebug("claude.hook.check-backs", { cause }).pipe(Effect.as({})),
            ),
          ),
        );

      // Claude submits a fired check-back's prompt before the turn it starts
      // streams anything. Only a prompt with no Threadlines turn around it
      // can be one.
      const noticeCheckBackFire: HookCallback = (hookInput) =>
        runPromise(
          Effect.gen(function* () {
            const context = yield* Ref.get(contextRef);
            const prompt = (hookInput as { prompt?: unknown }).prompt;
            if (!context || context.turnState || typeof prompt !== "string") return {};
            context.pendingTurnTrigger = claudeCheckBackTrigger(
              context.checkBacks,
              prompt,
              nonEmptyString((hookInput as { source?: unknown }).source),
              Date.now(),
            );
            return {};
          }),
        );

      // Outside work leaves nothing that runs after its mark clears
      // (docs/design/assistants.md, step 3): while this agent is marked, it
      // can't set itself a check-back or a goal. Asked live, so it holds
      // whichever way the outside text arrived (a turn, a steer, an answer).
      const outsideWorkGuard: HookCallback = () =>
        runPromise(outsideWorkLookup.isMarked(input.threadId)).then((marked) =>
          marked
            ? {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse" as const,
                  permissionDecision: "deny" as const,
                  permissionDecisionReason: CLAUDE_OUTSIDE_WORK_SCHEDULE_REASON,
                },
              }
            : {},
        );

      const makeShellCommandGuard =
        (deviceToolsAttached: boolean): HookCallback =>
        (hookInput) => {
          const record = hookInput as {
            readonly tool_name?: unknown;
            readonly tool_input?: unknown;
            readonly tool_use_id?: unknown;
          };
          const toolInput =
            record.tool_input &&
            typeof record.tool_input === "object" &&
            !Array.isArray(record.tool_input)
              ? (record.tool_input as Record<string, unknown>)
              : undefined;
          const command = typeof toolInput?.command === "string" ? toolInput.command : undefined;
          if (command === undefined || command.trim().length === 0) {
            return Promise.resolve({});
          }
          const isBackground = toolInput?.run_in_background === true;
          const requestedTimeout =
            typeof toolInput?.timeout === "number" && Number.isFinite(toolInput.timeout)
              ? toolInput.timeout
              : undefined;
          const toolUseId =
            typeof record.tool_use_id === "string" && record.tool_use_id.length > 0
              ? record.tool_use_id
              : undefined;
          const dialect = record.tool_name === "PowerShell" ? "powershell" : "posix";
          return runPromise(
            Effect.gen(function* () {
              const gitVerdict = yield* agentGitGuardLookup.checkCommand({
                sessionKey: input.threadId,
                command,
                dialect,
              });
              if (!gitVerdict.allowed) {
                return gitVerdict.reason;
              }
              if (deviceToolsAttached) {
                const deviceVerdict = yield* agentDeviceGuardLookup.checkCommand({
                  sessionKey: input.threadId,
                  command,
                  dialect,
                  deviceToolsAttached: true,
                  deviceOpenToolName: `mcp__${DEVICE_MCP_SERVER_NAME}__device_open`,
                  provider: "claude",
                });
                if (!deviceVerdict.allowed) {
                  return deviceVerdict.reason;
                }
              }
              if (!isBackground && toolUseId !== undefined) {
                const context = yield* Ref.get(contextRef);
                if (context && !context.stopped) {
                  if (context.foregroundBashToolUseIds.size >= 128) {
                    const oldest = context.foregroundBashToolUseIds.keys().next().value;
                    if (oldest !== undefined) {
                      context.foregroundBashToolUseIds.delete(oldest);
                    }
                  }
                  const effectiveLimitMs =
                    requestedTimeout !== undefined && requestedTimeout > 0
                      ? Math.min(requestedTimeout, foregroundBashMaxTimeoutMs)
                      : foregroundBashMaxTimeoutMs;
                  context.foregroundBashToolUseIds.set(toolUseId, {
                    limitMs: effectiveLimitMs,
                  });
                }
              }
              return undefined;
            }),
          ).then((reason) => {
            if (reason !== undefined) {
              return {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse" as const,
                  permissionDecision: "deny" as const,
                  permissionDecisionReason: reason,
                },
              };
            }
            // Claude is told it may wait up to 24 days, the ceiling background
            // commands need. A longer wait than ours is shortened: the command
            // still runs, and moves to the background when the wait is over. No
            // permissionDecision, since "allow" would skip the user's approval.
            return !isBackground &&
              requestedTimeout !== undefined &&
              requestedTimeout > foregroundBashMaxTimeoutMs
              ? {
                  hookSpecificOutput: {
                    hookEventName: "PreToolUse" as const,
                    updatedInput: { ...toolInput, timeout: foregroundBashMaxTimeoutMs },
                  },
                }
              : {};
          });
        };

      // A session that started with artifacts on keeps the tool for its
      // whole life; this is what makes turning the setting off take effect
      // on its next publish rather than on the next session.
      const artifactsAllowedNow = options?.artifactsAllowed ?? Effect.succeed(true);
      const artifactSwitchGuard: HookCallback = () =>
        runPromise(artifactsAllowedNow).then((allowed) =>
          allowed
            ? {}
            : {
                hookSpecificOutput: {
                  hookEventName: "PreToolUse" as const,
                  permissionDecision: "deny" as const,
                  permissionDecisionReason: CLAUDE_ARTIFACTS_OFF_REASON,
                },
              },
        );

      // Claude's own Artifact tool put a page on claude.ai. Report it, so the
      // chat shows the local copy with its link. A hook
      // rather than the tool result in the stream: it names its tool, and it
      // sees a subagent's publish too, which the stream keeps to itself.
      const reportPublishedArtifact: HookCallback = (hookInput) => {
        const record = hookInput as {
          readonly hook_event_name?: unknown;
          readonly tool_name?: unknown;
          readonly tool_input?: unknown;
          readonly tool_response?: unknown;
          readonly tool_use_id?: unknown;
        };
        const toolInput = record.tool_input;
        const published =
          record.hook_event_name === "PostToolUse" && record.tool_name === CLAUDE_ARTIFACT_TOOL_NAME
            ? publishedArtifactFromToolResult(
                toolInput && typeof toolInput === "object" && !Array.isArray(toolInput)
                  ? (toolInput as Record<string, unknown>)
                  : {},
                record.tool_response,
              )
            : undefined;
        if (published === undefined) {
          return Promise.resolve({});
        }
        return runPromise(
          Effect.gen(function* () {
            const context = yield* Ref.get(contextRef);
            if (!context) {
              return {};
            }
            const stamp = yield* makeEventStamp();
            const toolUseId = nonEmptyString(record.tool_use_id);
            yield* offerRuntimeEvent({
              type: "page.published",
              eventId: stamp.eventId,
              provider: PROVIDER,
              createdAt: stamp.createdAt,
              threadId: context.session.threadId,
              ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
              payload: published,
              providerRefs: nativeProviderRefs(
                context,
                toolUseId !== undefined ? { providerItemId: toolUseId } : undefined,
              ),
            });
            return {};
          }),
        );
      };

      /**
       * Put a question to the user and wait for the answer. The question is
       * registered before `user-input.requested` goes out, and settles exactly
       * once: on the answer, on the SDK giving up on it (also before it got
       * this far), or on the session stopping, each followed by one
       * `user-input.resolved`. Both events name the turn it was asked in.
       */
      const askUser = Effect.fn("askUser")(function* (
        context: ClaudeSessionContext,
        request: {
          readonly payload: UserInputRequestedPayload;
          readonly signal: AbortSignal;
          readonly providerItemId?: string | undefined;
          readonly rawMethod: string;
          readonly rawPayload: unknown;
        },
      ) {
        const noAnswer = {} as ProviderUserInputAnswers;
        if (request.signal.aborted) {
          return { answers: noAnswer, aborted: true };
        }
        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
        const answers = yield* Deferred.make<ClaudeUserInputResponse>();
        const turnRef = context.turnState
          ? { turnId: asCanonicalTurnId(context.turnState.turnId) }
          : {};
        const providerRefs = nativeProviderRefs(context, {
          providerItemId: request.providerItemId,
        });
        let aborted = false;
        const onAbort = () => {
          if (!pendingUserInputs.has(requestId)) {
            return;
          }
          aborted = true;
          pendingUserInputs.delete(requestId);
          runFork(Deferred.succeed(answers, { answers: noAnswer }));
        };
        pendingUserInputs.set(requestId, {
          questions: request.payload.questions,
          answers,
          ...(request.payload.elicitation ? { elicitation: request.payload.elicitation } : {}),
        });
        request.signal.addEventListener("abort", onAbort, { once: true });
        if (request.signal.aborted) {
          // Given up on while this was being set up.
          onAbort();
          return { answers: noAnswer, aborted: true };
        }

        const requestedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "user-input.requested",
          eventId: requestedStamp.eventId,
          provider: PROVIDER,
          createdAt: requestedStamp.createdAt,
          threadId: context.session.threadId,
          ...turnRef,
          requestId: asRuntimeRequestId(requestId),
          payload: request.payload,
          providerRefs,
          // Both arrive as the CLI's control requests, as permission asks do.
          raw: {
            source: "claude.sdk.permission",
            method: request.rawMethod,
            payload: request.rawPayload,
          },
        });

        const response = yield* Deferred.await(answers).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              pendingUserInputs.delete(requestId);
              request.signal.removeEventListener("abort", onAbort);
            }),
          ),
        );

        const answered = response.answers;
        const resolvedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "user-input.resolved",
          eventId: resolvedStamp.eventId,
          provider: PROVIDER,
          createdAt: resolvedStamp.createdAt,
          threadId: context.session.threadId,
          ...turnRef,
          requestId: asRuntimeRequestId(requestId),
          payload: { answers: answered },
          providerRefs,
          raw: {
            source: "claude.sdk.permission",
            method: `${request.rawMethod}/resolved`,
            payload: { answers: answered },
          },
        });
        // A session that stopped answered nothing.
        return { ...response, aborted: aborted || context.stopped };
      });

      /**
       * A tool server asking the user to fill in a form or open a sign-in link
       * (MCP elicitation). Without this the SDK declines every one of them on
       * the user's behalf.
       */
      const handleElicitation = Effect.fn("handleElicitation")(function* (
        request: ElicitationRequest,
        signal: AbortSignal,
      ) {
        const context = yield* Ref.get(contextRef);
        // A side answer only reads; nobody is there to answer for it.
        if (!context || lockdown) {
          return { action: "decline" } satisfies ElicitationResult;
        }
        const title = request.title?.trim();
        const elicitation = mcpElicitationPrompt({
          serverName: request.displayName?.trim() || request.serverName,
          message:
            title && title !== request.message.trim()
              ? `${title}\n\n${request.message}`
              : request.message,
          mode: request.mode ?? null,
          url: request.url ?? null,
          requestedSchema: request.requestedSchema,
        });
        if (!elicitation) {
          yield* emitRuntimeWarning(
            context,
            `${request.serverName} asked for input Threadlines can't show, so it was cancelled.`,
            request,
            { warningKind: "mcp-elicitation-unsupported" },
          );
          return { action: "cancel" } satisfies ElicitationResult;
        }
        const { answers, aborted } = yield* askUser(context, {
          payload: { questions: [], isBlocking: true, elicitation },
          signal,
          rawMethod: "onElicitation",
          rawPayload: request,
        });
        if (aborted) {
          return { action: "cancel" } satisfies ElicitationResult;
        }
        // Checked when it was given (respondToUserInput); a bad one cancels.
        const response = yield* Effect.try(() => mcpElicitationResponse(elicitation, answers)).pipe(
          Effect.orElseSucceed(() => ({ action: "cancel" as const, content: null })),
        );
        return (
          response.content === null
            ? { action: response.action }
            : { action: response.action, content: response.content }
        ) as ElicitationResult;
      });

      /**
       * Handle AskUserQuestion tool calls by emitting a `user-input.requested`
       * runtime event and waiting for the user to respond via `respondToUserInput`.
       */
      const handleAskUserQuestion = Effect.fn("handleAskUserQuestion")(function* (
        context: ClaudeSessionContext,
        toolInput: Record<string, unknown>,
        callbackOptions: {
          readonly signal: AbortSignal;
          readonly toolUseID?: string;
        },
      ) {
        // Parse questions from the SDK's AskUserQuestion input.
        // `id` MUST equal the full question text — Claude SDK >= 2.1.121 looks
        // up answers by question text in `mapToolResultToToolResultBlockParam`,
        // so the key the UI uses to keep its draft answer must match the SDK's
        // expected lookup key. See https://github.com/pingdotgg/t3code/issues/2388
        const rawQuestions = Array.isArray(toolInput.questions) ? toolInput.questions : [];
        const questions: Array<UserInputQuestion> = rawQuestions.map(
          (q: Record<string, unknown>, idx: number) => ({
            id: typeof q.question === "string" && q.question.length > 0 ? q.question : `q-${idx}`,
            header: typeof q.header === "string" ? q.header : `Question ${idx + 1}`,
            question: typeof q.question === "string" ? q.question : "",
            options: Array.isArray(q.options)
              ? q.options.map((opt: Record<string, unknown>) => ({
                  label: typeof opt.label === "string" ? opt.label : "",
                  description: typeof opt.description === "string" ? opt.description : "",
                }))
              : [],
            multiSelect: typeof q.multiSelect === "boolean" ? q.multiSelect : false,
          }),
        );

        // Claude reads any text as an answer, so a question can be skipped,
        // closed, or answered in the chat instead.
        const { answers, unanswered, pastes, answeredBy, aborted } = yield* askUser(context, {
          payload: { questions, canLeaveUnanswered: true },
          signal: callbackOptions.signal,
          providerItemId: callbackOptions.toolUseID,
          rawMethod: "canUseTool/AskUserQuestion",
          rawPayload: { toolName: "AskUserQuestion", input: toolInput },
        });

        if (aborted) {
          return {
            behavior: "deny",
            message: "User cancelled tool execution.",
          } satisfies PermissionResult;
        }

        // AskUserQuestion expects comma-separated labels keyed by question text.
        // Keep the picks separate in Threadlines' resolved event and in MCP forms.
        const sdkAnswers = { ...answers };
        for (const { id, multiSelect } of questions) {
          const answer = answers[id];
          if (
            multiSelect &&
            Array.isArray(answer) &&
            answer.every((item) => typeof item === "string")
          ) {
            sdkAnswers[id] = answer.join(", ");
          } else if (
            typeof answer === "string" &&
            pastes !== undefined &&
            unanswered?.[id] === "replied_in_chat"
          ) {
            // A new id each time, so nothing in there can close the tag.
            const tagId = (yield* randomUUIDv4).slice(0, 8);
            sdkAnswers[id] = withPastesTagged(answer, pastes, tagId);
          }
          // Auto mode reads every answer as the user's word. Left alone: one
          // that only says the question was skipped or closed.
          const given = sdkAnswers[id];
          const isAnswer = unanswered?.[id] === undefined || unanswered[id] === "replied_in_chat";
          if (answeredBy !== undefined && isAnswer && typeof given === "string") {
            sdkAnswers[id] = agentTextTagged(answeredBy, given);
          }
        }
        const annotations = claudeUnansweredAnnotations({
          unanswered,
          questionIds: questions.map((question) => question.id),
          capabilities: context.cliCapabilities,
        });
        return {
          behavior: "allow",
          updatedInput: {
            questions: toolInput.questions,
            answers: sdkAnswers,
            ...(annotations !== undefined ? { annotations } : {}),
          },
        } satisfies PermissionResult;
      });

      const canUseToolEffect = Effect.fn("canUseTool")(function* (
        toolName: Parameters<CanUseTool>[0],
        toolInput: Parameters<CanUseTool>[1],
        callbackOptions: Parameters<CanUseTool>[2],
      ) {
        const context = yield* Ref.get(contextRef);
        if (!context) {
          return {
            behavior: "deny",
            message: "Claude session context is unavailable.",
          } satisfies PermissionResult;
        }

        // Handle AskUserQuestion: surface clarifying questions to the
        // user via the user-input runtime event channel, regardless of
        // runtime mode (plan mode relies on this heavily).
        if (toolName === "AskUserQuestion") {
          return yield* handleAskUserQuestion(context, toolInput, callbackOptions);
        }

        if (toolName === "ExitPlanMode") {
          const planMarkdown = extractExitPlanModePlan(toolInput);
          if (planMarkdown) {
            yield* emitProposedPlanCompleted(context, {
              planMarkdown,
              toolUseId: callbackOptions.toolUseID,
              rawSource: "claude.sdk.permission",
              rawMethod: "canUseTool/ExitPlanMode",
              rawPayload: {
                toolName,
                input: toolInput,
              },
            });
          }

          return withClaudeDecisionClassification(
            {
              behavior: "deny",
              message:
                "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
            },
            "config",
            context.cliVersion,
          );
        }

        // Auto mode's safety check didn't run for this call (SDK 0.3.339+):
        // always show it to a person and never offer a persistent rule, since
        // Claude Code covers only this call and drops updatedPermissions.
        const autoModeUnchecked = callbackOptions.autoModeUnchecked === true;

        // Attachments are staged outside the project for Claude to read (a
        // large text file, a Word document): reading one this session's
        // messages pointed it to is what they asked, so it needs no approval.
        if (
          !autoModeUnchecked &&
          readsStagedAttachment(toolName, toolInput, context.stagedAttachmentPaths)
        ) {
          return withClaudeDecisionClassification(
            { behavior: "allow", updatedInput: toolInput },
            "config",
            context.cliVersion,
          );
        }

        // Plan turns route write tools here regardless of allow rules; never
        // inherit full-access auto-allow while planning, so a plan turn cannot
        // silently edit files. In "auto" mode the SDK classifier handles
        // approvals upstream and only fallback prompts reach this callback,
        // so those fall through to the in-app approval flow below.
        const runtimeMode = input.runtimeMode ?? "full-access";
        if (
          !autoModeUnchecked &&
          runtimeMode === "full-access" &&
          context.currentInteractionMode !== "plan"
        ) {
          return withClaudeDecisionClassification(
            { behavior: "allow", updatedInput: toolInput },
            "config",
            context.cliVersion,
          );
        }

        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
        const requestType = classifyRequestType(toolName);
        const detail = summarizeToolRequest(toolName, toolInput, {
          cwd: input.cwd,
          wholeCommand: true,
        });
        // A workflow launched from a file or by name: the approval shows the
        // plan from that script. One passed inline is already in the input.
        const workflowScript =
          toolName === "Workflow" && typeof toolInput.script !== "string"
            ? yield* Effect.promise(() =>
                resolveClaudeWorkflowApprovalScript({
                  configDir: resolveClaudeConfigDir(claudeEnvironment, path),
                  cwd: input.cwd,
                  toolInput,
                }).catch(() => undefined),
              )
            : undefined;
        const decisionDeferred = yield* Deferred.make<ProviderApprovalDecision>();
        // A rule from "Always allow" would grant more than this one ask, or
        // Claude Code would drop it (autoModeUnchecked): neither the answer nor
        // the rule is offered.
        const offersAlwaysAllow =
          callbackOptions.suppressAlwaysAllowRule !== true && !autoModeUnchecked;
        const pendingApproval: PendingApproval = {
          requestType,
          detail,
          decision: decisionDeferred,
          ...(callbackOptions.suggestions && offersAlwaysAllow
            ? { suggestions: callbackOptions.suggestions }
            : {}),
        };
        // Claude's own words about the ask, shown with it.
        const title = nonEmptyTrimmed(callbackOptions.title);
        const reason =
          nonEmptyTrimmed(callbackOptions.decisionReason) ??
          (autoModeUnchecked
            ? "Auto mode's safety check couldn't run for this action."
            : undefined);
        const description = nonEmptyTrimmed(callbackOptions.description);
        const blockedPath = nonEmptyTrimmed(callbackOptions.blockedPath);
        const allowedDomains = claudeCommandAllowedDomains(toolName, toolInput);

        const requestedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "request.opened",
          eventId: requestedStamp.eventId,
          provider: PROVIDER,
          createdAt: requestedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: {
            requestType,
            detail,
            ...(offersAlwaysAllow
              ? {}
              : { availableDecisions: ["accept", "decline", "cancel"] as const }),
            ...(title ? { title } : {}),
            ...(reason ? { reason } : {}),
            ...(description ? { description } : {}),
            ...(blockedPath ? { blockedPath } : {}),
            ...(allowedDomains ? { allowedDomains: [...allowedDomains] } : {}),
            ...(callbackOptions.defaultToNo === true ? { defaultToNo: true } : {}),
            args: {
              toolName,
              input: toolInput,
              ...(callbackOptions.toolUseID ? { toolUseId: callbackOptions.toolUseID } : {}),
              ...(workflowScript !== undefined ? { workflowScript } : {}),
            },
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: callbackOptions.toolUseID,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/request",
            payload: {
              toolName,
              input: toolInput,
            },
          },
        });

        pendingApprovals.set(requestId, pendingApproval);

        const onAbort = () => {
          if (!pendingApprovals.has(requestId)) {
            return;
          }
          pendingApprovals.delete(requestId);
          runFork(Deferred.succeed(decisionDeferred, "cancel"));
        };

        callbackOptions.signal.addEventListener("abort", onAbort, {
          once: true,
        });

        const decision = yield* Deferred.await(decisionDeferred);
        pendingApprovals.delete(requestId);

        const resolvedStamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "request.resolved",
          eventId: resolvedStamp.eventId,
          provider: PROVIDER,
          createdAt: resolvedStamp.createdAt,
          threadId: context.session.threadId,
          ...(context.turnState ? { turnId: asCanonicalTurnId(context.turnState.turnId) } : {}),
          requestId: asRuntimeRequestId(requestId),
          payload: {
            requestType,
            decision,
          },
          providerRefs: nativeProviderRefs(context, {
            providerItemId: callbackOptions.toolUseID,
          }),
          raw: {
            source: "claude.sdk.permission",
            method: "canUseTool/decision",
            payload: {
              decision,
            },
          },
        });

        if (decision === "accept" || decision === "acceptForSession") {
          return withClaudeDecisionClassification(
            {
              behavior: "allow",
              updatedInput: toolInput,
              ...(decision === "acceptForSession" && pendingApproval.suggestions
                ? {
                    updatedPermissions: [...pendingApproval.suggestions],
                  }
                : {}),
            },
            decision === "acceptForSession" && offersAlwaysAllow
              ? "user_permanent"
              : "user_temporary",
            context.cliVersion,
          );
        }

        // A cancel can be the turn stopping rather than a person's answer, so
        // Claude Code is left to infer it.
        return decision === "cancel"
          ? ({
              behavior: "deny",
              message: "User cancelled tool execution.",
            } satisfies PermissionResult)
          : withClaudeDecisionClassification(
              { behavior: "deny", message: "User declined tool execution." },
              "user_reject",
              context.cliVersion,
            );
      });

      const canUseTool: CanUseTool = (toolName, toolInput, callbackOptions) =>
        runPromise(
          canUseToolEffect(toolName, toolInput, callbackOptions).pipe(
            // The switch guard ran before the approval prompt. Asked again
            // after it, so an approval given once artifacts are off uploads
            // nothing.
            Effect.flatMap((result) =>
              result.behavior === "allow" &&
              (CLAUDE_ARTIFACT_TOOL_NAMES as ReadonlyArray<string>).includes(toolName)
                ? Effect.all([artifactsAllowedNow, Ref.get(contextRef)]).pipe(
                    Effect.map(([allowed, context]): PermissionResult =>
                      allowed
                        ? result
                        : withClaudeDecisionClassification(
                            { behavior: "deny", message: CLAUDE_ARTIFACTS_OFF_REASON },
                            "config",
                            context?.cliVersion,
                          ),
                    ),
                  )
                : Effect.succeed<PermissionResult>(result),
            ),
          ),
        );

      const extraArgs = {
        // Claude hides its thinking unless asked, which leaves the working row
        // with nothing to say for minutes. Display only: whether Claude thinks
        // at all stays with the model and the thinking toggle. The user's own
        // launch args still win.
        "thinking-display": "summarized",
        ...parseCliArgs(claudeSettings.launchArgs).flags,
      };
      const { modelMetadata, settingsChoices, runsInManagedWorktree, pageAssets, launchVersion } =
        yield* Fiber.join(preSpawnFiber);
      const modelCapabilities =
        modelMetadata?.capabilities ?? getClaudeModelCapabilities(modelSelection?.model);
      const apiModelId = modelSelection
        ? resolveClaudeApiModelId(modelSelection, modelCapabilities)
        : undefined;
      const fallbackModel = resolveClaudeFallbackModelOption(claudeSettings.fallbackModel, [
        modelSelection?.model,
        apiModelId,
      ]);
      const fallbackModelIds = splitClaudeFallbackModelOption(fallbackModel);
      const promptSuggestionsSupported = input.promptSuggestions !== false && !lockdown;
      const initialSettingsChoices: ClaudeSettingsChoices =
        input.interactionMode === "plan" || input.initialSuggestNextMessage === false
          ? { ...settingsChoices, promptSuggestions: "off" }
          : settingsChoices;
      const flagSettings = deriveClaudeFlagSettings(
        modelSelection,
        modelCapabilities,
        initialSettingsChoices,
        promptSuggestionsSupported,
      );
      const effectiveEffort = flagSettings.effortLevel;
      const permissionMode = claudePermissionModeFor(
        input.runtimeMode,
        modelMetadata,
        modelSelection?.model,
      );
      const initialPermissionMode: PermissionMode =
        input.interactionMode === "plan" ? "plan" : permissionMode;
      const autoModeClamped = input.runtimeMode === "auto" && permissionMode !== "auto";
      const settings = {
        ...(flagSettings.alwaysThinkingEnabled !== null
          ? { alwaysThinkingEnabled: flagSettings.alwaysThinkingEnabled }
          : {}),
        ...(flagSettings.fastMode ? { fastMode: true } : {}),
        ...(flagSettings.ultracode ? { ultracode: true } : {}),
        ...(flagSettings.workflowSizeGuideline !== null
          ? { workflowSizeGuideline: flagSettings.workflowSizeGuideline }
          : {}),
        ...(flagSettings.disableAttribution ? { attribution: { commit: "", pr: "" } } : {}),
        ...(flagSettings.promptSuggestions !== "inherit" || codeMode
          ? {
              env: {
                ...(flagSettings.promptSuggestions !== "inherit"
                  ? {
                      [CLAUDE_PROMPT_SUGGESTION_ENV]:
                        flagSettings.promptSuggestions === "on" ? "true" : "false",
                    }
                  : {}),
                ...(codeMode ? { [CLAUDE_CODE_MODE_ENV]: "1" } : {}),
              },
            }
          : {}),
        // Staged attachments sit outside the project. A user who blocks reads
        // outside the working directories would have Claude refuse them before
        // canUseTool sees the ask; the exemption only lifts that block, and
        // canUseTool still decides each read.
        permissions: { blockReadsExemptPaths: [serverConfig.attachmentsDir] },
      };
      // The browser the user has open, offered as tools. Over HTTP rather than
      // as an in-process server so Claude and Codex reach the same endpoint,
      // and with a credential that names the thread, because the tools take no
      // thread argument and must not. In a room the same credential reaches
      // the room tools. A side answer never gets the browser, and gets a
      // credential only for the room's read tools. It dies with the runtime,
      // and is minted only once nothing is left to wait on before the query
      // starts, so a start that is cancelled cannot strand it.
      const guardFailure = claudeGuardFailure(launchVersion);
      const mcpServersDelivery = claudeMcpServersDelivery(launchVersion, extraArgs);
      // `ask_user_to_run`: a command card the user runs from the chat.
      const commandRequests = input.commandRequests === true && !lockdown;
      // The device tools: simulators and emulators on this computer.
      const deviceTools = input.deviceTools === true && !lockdown;
      // Native Mac computer-use and real Chrome control tools.
      const computerTools = input.computerTools === true && !lockdown;
      let parkedProcess: Parked | undefined;
      let pendingSpare: ClaudeSpare | undefined;
      const abortController = parking ? new AbortController() : undefined;
      const mintCredential = mcpSessionRegistry.credentialFor({
        sessionKey: threadId,
        browser: !lockdown,
        room: roomGrant.attach,
        pages: agentPages,
        commands: commandRequests,
        device: deviceTools,
        computer: computerTools,
        sideKind,
        scheduledRun: input.scheduledRunTools === true,
        guideOnly: roomGrant.guideOnly,
      });
      const credential =
        parked?.credential ??
        (parking && abortController
          ? yield* Effect.acquireRelease(mintCredential, (grant) =>
              Effect.gen(function* () {
                if (parkedProcess?.adopted) return;
                yield* mcpSessionRegistry.revoke(threadId, grant.generation);
                if (pendingSpare) pendingSpare.close();
                else abortController.abort();
              }),
            ).pipe(Effect.provideService(Scope.Scope, parking.scope))
          : !lockdown || roomGrant.attach
            ? yield* mintCredential
            : undefined);
      const revokeCredential =
        credential !== undefined
          ? mcpSessionRegistry.revoke(threadId, credential.generation)
          : Effect.void;
      const roomServer =
        credential !== undefined && roomGrant.attach
          ? claudeRoomMcpServer({ port: serverConfig.port, credential: credential.token })
          : undefined;
      const normalQueryOptions: ClaudeQueryOptions = {
        ...(input.cwd ? { cwd: input.cwd } : {}),
        mcpServers: {
          [BROWSER_MCP_SERVER_NAME]: {
            type: "http",
            url: mcpEndpointUrl(serverConfig.port),
            headers: { Authorization: `Bearer ${credential?.token ?? ""}` },
            // In the prompt rather than deferred behind tool search. Deferred,
            // the model sees eighteen tool names and none of the sentences in
            // browserTools.ts, and reaches for whichever browser has a blurb in
            // context instead. So the tools a browser task starts with stay in
            // the prompt, and the rest opt out one by one (toolLoading.ts): all
            // eighteen were about 5.7k tokens on every request. The SDK waits
            // for the server before the first turn; it is this process, so the
            // wait is nothing.
            alwaysLoad: true,
          },
          [THREADLINES_CLAUDE_MCP_SERVER_NAME]: makeThreadlinesClaudeMcpServer((taskId) =>
            runPromise(
              Effect.gen(function* () {
                const context = yield* Ref.get(contextRef);
                return context
                  ? yield* markBackgroundTaskLongRunning(context, taskId)
                  : ({ kind: "unknown-task" } satisfies MarkLongRunningOutcome);
              }),
            ),
          ),
          ...(roomServer !== undefined ? { [ROOM_MCP_SERVER_NAME]: roomServer } : {}),
          ...(credential !== undefined && agentPages
            ? {
                [PAGES_MCP_SERVER_NAME]: {
                  type: "http" as const,
                  url: mcpPagesEndpointUrl(serverConfig.port),
                  headers: { Authorization: `Bearer ${credential.token}` },
                  // Listed in the prompt, like the browser tools: a model that
                  // cannot see show_page writes an HTML file instead. The
                  // theme tools opt out (toolLoading.ts).
                  alwaysLoad: true,
                },
              }
            : {}),
          ...(credential !== undefined && commandRequests
            ? {
                [COMMANDS_MCP_SERVER_NAME]: {
                  type: "http" as const,
                  url: mcpCommandsEndpointUrl(serverConfig.port),
                  headers: { Authorization: `Bearer ${credential.token}` },
                  // In the prompt too: deferred, the model tells the user to
                  // copy the command into a terminal instead.
                  alwaysLoad: true,
                },
              }
            : {}),
          ...(credential !== undefined && deviceTools
            ? {
                [DEVICE_MCP_SERVER_NAME]: {
                  type: "http" as const,
                  url: mcpDeviceEndpointUrl(serverConfig.port),
                  headers: { Authorization: `Bearer ${credential.token}` },
                  // Like the others: Claude Code waits for the server before
                  // the first turn, and each tool's own mark decides whether
                  // it is in the prompt (toolLoading.ts).
                  alwaysLoad: true,
                },
              }
            : {}),
          ...(credential !== undefined && computerTools
            ? {
                [COMPUTER_MCP_SERVER_NAME]: {
                  type: "http" as const,
                  url: mcpComputerEndpointUrl(serverConfig.port),
                  headers: { Authorization: `Bearer ${credential.token}` },
                  alwaysLoad: true,
                },
              }
            : {}),
        },
        mcpServersDelivery,
        settingsDelivery: claudeSettingsDelivery(launchVersion, extraArgs),
        ...(apiModelId ? { model: apiModelId } : {}),
        pathToClaudeCodeExecutable: claudeBinaryPath,
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          append: withClaudeProjectInstructions(
            buildClaudeSystemPromptAppend({
              pageAssetsDir: agentPages ? pageAssets : undefined,
              artifacts,
              commandRequests: credential !== undefined && commandRequests,
              deviceTools: credential !== undefined && deviceTools,
              computerTools: credential !== undefined && computerTools,
              room:
                roomServer !== undefined
                  ? {
                      tools: roomToolsFor(undefined, {
                        scheduledRun: input.scheduledRunTools === true,
                        guideOnly: roomGrant.guideOnly,
                      }),
                      schedules: input.scheduleTools === true,
                    }
                  : undefined,
              lockdown,
              managedWorktree: runsInManagedWorktree,
            }),
            lockdown ? undefined : input.projectInstructions,
          ),
        },
        settingSources: [...CLAUDE_SETTING_SOURCES],
        // SDK 0.3.233 dropped the todo/task tools from the default tool
        // surface on newer models; the plan timeline reads them, so keep
        // them enabled explicitly. Marking a command as long-running changes
        // only what the thread shows, so it never asks for approval. Nor do
        // the room tools: the decider says who may make a request, and a
        // prompt would put a question to the user mid-way through a turn.
        allowedTools: [
          "TodoWrite",
          "TaskCreate",
          "TaskGet",
          "TaskUpdate",
          "TaskList",
          MARK_LONG_RUNNING_TOOL_ID,
          // A scheduled run's thread also has scheduled_run_finish.
          ...(roomServer !== undefined
            ? roomToolsFor(undefined, {
                scheduledRun: input.scheduledRunTools === true,
                guideOnly: roomGrant.guideOnly,
              }).map(claudeRoomToolId)
            : []),
          // A page shows only in the caller's own thread; nothing to approve.
          ...(credential !== undefined && agentPages ? CLAUDE_PAGE_TOOL_IDS : []),
          // Asking the user to run a command only shows a card; they decide.
          ...(credential !== undefined && commandRequests ? CLAUDE_COMMAND_TOOL_IDS : []),
          // The user turned on "Agents can use devices"; driving one goes
          // through the agent-device command, which asks like any command.
          ...(credential !== undefined && deviceTools ? CLAUDE_DEVICE_TOOL_IDS : []),
          // Threadlines enforces its own trusted per-app and Chrome tab-picker
          // approval cards inside ComputerControlService.
          ...(credential !== undefined && computerTools ? claudeComputerToolIds() : []),
        ],
        ...(effectiveEffort
          ? {
              effort: effectiveEffort,
            }
          : {}),
        permissionMode: initialPermissionMode,
        ...(permissionMode === "bypassPermissions"
          ? { allowDangerouslySkipPermissions: true }
          : {}),
        ...(fallbackModel ? { fallbackModel } : {}),
        ...(Object.keys(settings).length > 0 ? { settings } : {}),
        ...(existingResumeSessionId ? { resume: existingResumeSessionId } : {}),
        ...(existingResumeSessionId && forkResumeOutOfWorktree ? { forkSession: true } : {}),
        ...(newSessionId ? { sessionId: newSessionId } : {}),
        includePartialMessages: true,
        enableFileCheckpointing: true,
        promptSuggestions: promptSuggestionsSupported,
        persistSession: true,
        // Subagent conversations arrive as messages tagged with
        // parent_tool_use_id; routing keeps them out of the main transcript
        // and streams them into the collab tool item instead. Travels via the
        // control-protocol initConfig, so older CLIs just ignore it.
        forwardSubagentText: true,
        // Periodic one-line progress summaries for running subagents, reusing
        // each subagent's prompt cache. Travels via initConfig so older CLIs
        // ignore it; `task_progress.summary` is already projected to task rows.
        agentProgressSummaries: true,
        // Stop ends the current turn only; background agents and workflows
        // keep running and are stopped one at a time from their rows (the
        // agents panel, the runs list), through `stopBackgroundTask`.
        // Without this the CLI fails closed and an interrupt kills them all.
        perTaskStopAffordance: true,
        // Where auto mode's safety check isn't available (a gateway or router
        // that drops it, or once the built-in client check ends), ask the user
        // via `canUseTool` instead of refusing every checked action. Set only
        // for `auto` sessions, never for `full-access` (whose callback
        // auto-allows) or locked-down side answers. Using `input.runtimeMode`
        // rather than `permissionMode` also covers starting on a legacy model
        // (clamped to `acceptEdits`) and switching to a newer model mid-session.
        ...(input.runtimeMode === "auto" ? { askWhenAutoModeCannotCheck: true } : {}),
        canUseTool,
        onElicitation: (request, { signal }) => runPromise(handleElicitation(request, signal)),
        hooks: {
          PostToolUse: [
            {
              matcher: "Edit|Write|MultiEdit|NotebookEdit",
              hooks: [recordFileChangeStats],
            },
            { matcher: CLAUDE_ARTIFACT_TOOL_NAME, hooks: [reportPublishedArtifact] },
          ],
          Stop: [{ hooks: [reportCheckBacks] }],
          UserPromptSubmit: [{ hooks: [noticeCheckBackFire] }],
          PreToolUse: [
            {
              matcher: CLAUDE_SELF_SCHEDULING_TOOL_MATCHER,
              hooks: [outsideWorkGuard],
              ...guardFailure,
            },
            {
              matcher: CLAUDE_AGENT_GIT_SHELL_TOOL_MATCHER,
              hooks: [makeShellCommandGuard(credential !== undefined && deviceTools)],
              ...guardFailure,
            },
            ...(artifacts
              ? [
                  {
                    matcher: CLAUDE_ARTIFACT_TOOL_NAMES.join("|"),
                    hooks: [artifactSwitchGuard],
                    ...guardFailure,
                  },
                ]
              : []),
          ],
        },
        // Account folders share transcripts. Only a native resume needs the
        // selected login to continue another account's session. Older CLIs
        // ignore this variable but would reject --allow-account-switch.
        env: existingResumeSessionId
          ? { ...sdkEnvironment, CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "1" }
          : sdkEnvironment,
        ...(input.cwd || pageAssets !== undefined
          ? {
              additionalDirectories: [
                ...(input.cwd ? [input.cwd] : []),
                ...(pageAssets !== undefined ? [pageAssets] : []),
              ],
            }
          : {}),
        extraArgs,
      };
      const queryOptions: ClaudeQueryOptions = lockdown
        ? lockDownClaudeQueryOptions(
            normalQueryOptions,
            {
              resume: existingResumeSessionId,
              forkSessionId: newSessionId,
            },
            roomServer !== undefined
              ? {
                  server: roomServer,
                  toolIds: roomToolsFor(sideKind, {
                    scheduledRun: input.scheduledRunTools === true,
                  }).map(claudeRoomToolId),
                }
              : undefined,
            input.projectInstructions,
          )
        : normalQueryOptions;
      // Side answers rebuild extraArgs, so apply the resume flag to the final query.
      if (
        existingResumeSessionId &&
        launchVersion !== undefined &&
        parseSemver(launchVersion) !== null &&
        compareSemverVersions(launchVersion, MINIMUM_CLAUDE_ALLOW_ACCOUNT_SWITCH_VERSION) >= 0 &&
        queryOptions.extraArgs?.["allow-account-switch"] === undefined
      ) {
        queryOptions.extraArgs = { ...queryOptions.extraArgs, "allow-account-switch": null };
      }

      yield* Effect.annotateCurrentSpan({
        "provider.kind": PROVIDER,
        "provider.thread_id": threadId,
        "provider.runtime_mode": input.runtimeMode,
        "claude.resume.source":
          existingResumeSessionId !== undefined ? "resume-session" : "generated-session",
        "claude.resume.thread_id": resumeState?.threadId ?? "",
        "claude.resume.session_id": existingResumeSessionId ?? "",
        "claude.resume.session_at": resumeState?.resumeSessionAt ?? "",
        "claude.resume.turn_count": resumeState?.turnCount ?? -1,
        "claude.query.cwd": input.cwd ?? "",
        "claude.query.model": apiModelId ?? "",
        "claude.query.fallback_model": fallbackModel ?? "",
        "claude.query.effort": effectiveEffort ?? "",
        "claude.query.permission_mode": permissionMode,
        "claude.query.auto_mode_clamped": autoModeClamped,
        "claude.query.ask_when_auto_mode_cannot_check":
          queryOptions.askWhenAutoModeCannotCheck === true,
        "claude.query.allow_dangerously_skip_permissions": permissionMode === "bypassPermissions",
        "claude.query.resume": existingResumeSessionId ?? "",
        "claude.query.session_id": newSessionId ?? "",
        "claude.query.include_partial_messages": true,
        "claude.query.enable_file_checkpointing": true,
        "claude.query.prompt_suggestions": queryOptions.promptSuggestions === true,
        "claude.query.settings_delivery": queryOptions.settingsDelivery ?? "argv",
        "claude.query.mcp_servers_delivery": queryOptions.mcpServersDelivery ?? "argv",
        "claude.query.additional_directories": input.cwd ? [input.cwd] : [],
        "claude.query.setting_sources": [...CLAUDE_SETTING_SOURCES],
        "claude.query.settings_json": encodeJsonStringForDiagnostics(settings) ?? "",
        "claude.query.extra_args_json":
          encodeJsonStringForDiagnostics(queryOptions.extraArgs) ?? "",
        "claude.query.path_to_executable": claudeBinaryPath,
      });

      // The SDK says which process it started (an option its types leave
      // out), so a stop can be proven.
      let reportedPid: number | undefined;
      const reportingOptions: ClaudeQueryOptions & {
        readonly onProcessSpawned: (pid: number) => void;
      } = {
        ...queryOptions,
        onProcessSpawned: (pid) => {
          reportedPid = pid;
        },
      };
      const coldQuery = Effect.try({
        try: () =>
          createQuery({
            prompt,
            options: reportingOptions,
          }),
        catch: (cause) =>
          new ProviderAdapterProcessError({
            provider: PROVIDER,
            threadId,
            detail: toMessage(cause, "Failed to start Claude runtime session."),
            cause,
          }),
      }).pipe(
        Effect.catch((error) =>
          withMissingCheckoutDetail(error, input.cwd).pipe(Effect.flatMap(Effect.fail)),
        ),
        // No runtime came of it, failed or cancelled: its credential goes too.
        Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : revokeCredential)),
      );

      const launchKey = JSON.stringify([
        generation,
        claudeBinaryPath,
        launchVersion,
        effectiveEffort,
        fallbackModel,
        permissionMode,
        settingsChoices,
        claudeEnvironment.PATH,
      ]);
      if (parking && abortController) {
        if (!credential || abortController.signal.aborted) return;
        // The SDK chooses a private parking directory. In particular, do
        // not pass the project, transcript id or project instructions here.
        const {
          cwd: _cwd,
          sessionId: _session,
          model: _model,
          permissionMode: _mode,
          additionalDirectories: _dirs,
          settings: _settings,
          systemPrompt: _system,
          maxThinkingTokens: _thinking,
          ...host
        } = queryOptions;
        const exited = yield* Deferred.make<void>();
        const launchGeneration = generation;
        const spare = yield* Effect.tryPromise(async () => {
          unreportedSpares.set(credential.generation, threadId);
          const forget = () => unreportedSpares.delete(credential.generation);
          let result: ClaudeSpare;
          try {
            result = await parking.prewarm({
              options: {
                ...host,
                abortController,
                systemPrompt: { type: "preset", preset: "claude_code" },
                onProcessSpawned: (pid) => {
                  reportedPid = pid;
                  forget();
                  runFork(
                    processes.track(threadId, {
                      pid,
                      ownGroup: false,
                      exited: Deferred.await(exited),
                    }),
                  );
                },
              },
            });
          } catch (error) {
            if (
              generation === launchGeneration &&
              error instanceof Error &&
              /(?:unknown|unrecognized|unsupported) (?:option|argument).*--await-claim/i.test(
                error.message,
              )
            ) {
              prewarmUnsupported = true;
            }
            forget();
            if (reportedPid !== undefined) runFork(watchCliExit({ pid: reportedPid, exited }));
            throw error;
          }
          pendingSpare = result;
          void result.claimed.catch(() => {});
          void result.exited.then(() => {
            forget();
            runFork(Deferred.succeed(exited, undefined));
            if (!parkedProcess?.adopted) runFork(Scope.close(parking.scope, Exit.void));
          });
          if (abortController.signal.aborted) result.close();
          return result;
        }).pipe(Effect.option);
        if (Option.isNone(spare)) return;
        parkedProcess = {
          spare: spare.value,
          credential,
          callbacks,
          launchKey,
          adopted: false,
          cli: reportedPid === undefined ? undefined : { pid: reportedPid, exited },
        };
        return parkedProcess;
      }
      let queryRuntime: ClaudeQueryRuntime;
      if (parked) {
        if (
          parked.launchKey !== launchKey ||
          !input.cwd ||
          !(yield* mcpSessionRegistry.isLive(threadId, parked.credential.generation))
        )
          return;
        const cwd = input.cwd;
        // A refused claim can already be waiting for its first message.
        yield* Effect.addFinalizer(() =>
          parked.adopted ? Effect.void : Queue.shutdown(promptQueue),
        );
        // No user input enters the queue until startSession returns. If
        // a parked CLI stops responding, release it and start cold.
        const claim = yield* Effect.tryPromise(async () => {
          const runtime = parked.spare.claim({
            prompt,
            options: {
              cwd,
              permissionMode: initialPermissionMode,
              settings,
              ...(apiModelId ? { model: apiModelId } : {}),
              ...(queryOptions.maxThinkingTokens !== undefined
                ? { maxThinkingTokens: queryOptions.maxThinkingTokens }
                : {}),
              ...(queryOptions.additionalDirectories
                ? { additionalDirectories: queryOptions.additionalDirectories }
                : {}),
              ...(typeof queryOptions.systemPrompt === "object" &&
              "append" in queryOptions.systemPrompt &&
              queryOptions.systemPrompt.append
                ? { appendSystemPrompt: queryOptions.systemPrompt.append }
                : {}),
            },
          });
          try {
            const info = await parked.spare.claimed;
            return { runtime, sessionId: info.sessionId };
          } catch (cause) {
            // Only this refusal runs the prompt. Retrying would send twice.
            if (!(cause instanceof Error && cause.message.startsWith("option_not_applied")))
              throw cause;
            const info = "claim" in cause ? cause.claim : undefined;
            // Ask once more. It can hold an old list of the account's models,
            // so a second refusal starts cold, before any input is handed over.
            if (apiModelId) await (runtime as ClaudeQueryRuntime).setModel(apiModelId);
            return {
              runtime,
              sessionId:
                info &&
                typeof info === "object" &&
                "sessionId" in info &&
                typeof info.sessionId === "string"
                  ? info.sessionId
                  : undefined,
            };
          }
        }).pipe(Effect.timeout("10 seconds"), Effect.option);
        if (Option.isNone(claim)) return;
        queryRuntime = claim.value.runtime as ClaudeQueryRuntime;
        sessionId = claim.value.sessionId;
      } else {
        queryRuntime = yield* coldQuery;
      }

      const session: ProviderSession = {
        threadId,
        provider: PROVIDER,
        providerInstanceId: boundInstanceId,
        standbyAdopted: parked !== undefined,
        // Requested, it is always attached: Claude takes HTTP MCP servers.
        ...(input.roomTools === true ? { roomTools: true } : {}),
        status: "ready",
        runtimeMode: input.runtimeMode,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(modelSelection?.model ? { model: modelSelection.model } : {}),
        ...(threadId ? { threadId } : {}),
        resumeCursor: {
          ...(threadId ? { threadId } : {}),
          ...(sessionId ? { resume: sessionId } : {}),
          ...(resumeState?.resumeSessionAt ? { resumeSessionAt: resumeState.resumeSessionAt } : {}),
          turnCount: resumeState?.turnCount ?? 0,
          ...(codeMode ? { codeMode: true } : {}),
        },
        ...(resumeFailed ? { resumeFailed: true } : {}),
        createdAt: startedAt,
        updatedAt: startedAt,
      };

      const cli =
        parked?.cli ??
        (reportedPid === undefined
          ? undefined
          : { pid: reportedPid, exited: yield* Deferred.make<void>() });
      if (cli === undefined) {
        if (!parked) unreportedProcesses.add(threadId);
      } else {
        unreportedProcesses.delete(threadId);
        if (!parked)
          yield* processes.track(threadId, {
            pid: cli.pid,
            exited: Deferred.await(cli.exited),
            // The SDK spawns it in this server's own process group.
            ownGroup: false,
          });
      }
      const context: ClaudeSessionContext = {
        session,
        promptQueue,
        query: queryRuntime,
        cli,
        streamFiber: undefined,
        startedAt,
        basePermissionMode: permissionMode,
        currentInteractionMode: input.interactionMode === "plan" ? "plan" : undefined,
        planModeFresh: input.interactionMode === "plan",
        currentApiModelId: apiModelId,
        modelEpoch: 0,
        currentFlagSettings: flagSettings,
        currentFallbackModelIds: fallbackModelIds,
        resumeSessionId: sessionId,
        codeMode,
        initObserved: false,
        codeModeRefusedBeforeInit: false,
        pendingApprovals,
        pendingUserInputs,
        turns: [],
        inFlightTools,
        collabAgentToolsByItemId: new Map(),
        completedCollabAgentItemIds: new Set(),
        structuredCompletedCollabAgentItemIds: new Set(),
        stagedAttachmentPaths: new Set(),
        backgroundAgentSpawnsByAgentId: new Map(),
        subagentSpawnAncestry: new Map(),
        subagentToolUseOwners: new Map(),
        fileChangeStatsByToolUseId,
        tasks: new Map(),
        checkBacks: makeClaudeCheckBackState(),
        mcpApps: makeClaudeMcpAppState(),
        pendingTurnTrigger: undefined,
        bashCommandsByToolUseId: new Map(),
        foregroundBashToolUseIds: new Map(),
        foregroundBashDeadlines: new Map(),
        codexExecRuns: new Map(),
        claimedCodexExecRolloutPaths: new Set(),
        startedTaskIds: new Set(),
        backgroundTaskSnapshotObserved: false,
        backgroundTasks: [],
        unawaitedBackgroundTaskIds: new Set(),
        backgroundTaskSinceMs: new Map(),
        planTracker: new Map(),
        workflowRuns: new ClaudeWorkflowRunTracker(),
        pendingAppendOnlyResults: 0,
        startFailure: undefined,
        startedFresh: existingResumeSessionId === undefined,
        lastResultModelUsage: new Map(),
        hasSeededModelUsageBaseline: false,
        firstResumedTurnSubagentUsage: new Map(),
        goal: null,
        goalsTracked: !lockdown,
        goalCommand: undefined,
        lateGoalCommands: [],
        goalReadLock: yield* Semaphore.make(1),
        goalCommandResultsToSkip: 0,
        goalTranscript: undefined,
        goalWatchUntilMs: 0,
        goalWatching: false,
        lastEmittedPlanTrackerFingerprint: undefined,
        reportedCwd: undefined,
        turnState: undefined,
        activeCompaction: undefined,
        pendingManualCompaction: undefined,
        lastKnownContextWindow: undefined,
        lastKnownContextWindowModelEpoch: undefined,
        lastKnownTokenUsage: undefined,
        lastEmittedTokenUsage: undefined,
        lastAssistantUuid: resumeState?.resumeSessionAt,
        suggestNextMessage: false,
        lastCompletedTurnId: undefined,
        lastThreadStartedId: undefined,
        cliVersion: undefined,
        launchVersion,
        cliCapabilities: new Set(),
        // Render the cross-driver handoff seed once at start; consumed on the
        // first turn. Only honored when there is no native resume to defer to
        // (including when a requested resume fell back to a fresh start).
        pendingContextSeedText:
          input.contextSeed !== undefined && resumeState === undefined
            ? withAgentTextsTagged(
                renderThreadContextSeed(input.contextSeed),
                seedAgentTexts(input.contextSeed.entries),
              )
            : undefined,
        sessionPersistenceDisabledWarningEmitted: false,
        persistenceWarned: false,
        stopped: false,
        mcpCredentialGeneration: credential?.generation,
      };
      yield* Ref.set(contextRef, context);
      if (parked) parked.adopted = true;
      sessions.set(threadId, context);

      // The goal the conversation carries: Claude re-arms it on resume.
      if (lockdown) {
        // A side answer forks the conversation, armed goal and all, and a goal
        // would keep the answer going until it is met. Disarm it in the fork,
        // ahead of the question, whatever the transcript said a moment ago:
        // the thread may have set one since. The thread keeps its goal.
        if (resumeState !== undefined && supportsClaudeGoals(resumeFacts?.cliVersion)) {
          yield* queueGoalCommand(context, { kind: "clear", args: CLAUDE_GOAL_CLEAR_ARGS });
        }
      } else if (
        resumeFacts !== undefined &&
        resumeTranscriptPath !== undefined &&
        existingResumeSessionId !== undefined
      ) {
        context.goalTranscript = {
          sessionId: existingResumeSessionId,
          transcriptPath: resumeTranscriptPath,
          offset: resumeFacts.size,
        };
        const restoredAt = yield* nowIso;
        const restoredGoal = resumeFacts.goalRecords.reduce<ClaudeGoalState | null>(
          (goal, goalRecord) => applyClaudeGoalRecord(goal, goalRecord, restoredAt),
          null,
        );
        if (restoredGoal !== null) {
          context.goal = restoredGoal;
          yield* emitGoalState(context, restoredGoal);
        } else if (resumeFacts.goalRecords.length > 0) {
          // The transcript explicitly cleared an earlier goal; emit clear so a
          // stale projected goal from before an unclean shutdown is removed.
          yield* emitGoalState(context, null);
        }
        if (resumeFacts.endsMidLine) {
          // Whatever Claude was writing may be goal news; read it once it lands.
          context.goalWatchUntilMs = Date.now() + CLAUDE_GOAL_PROPOSAL_WATCH_MS;
        }
        yield* ensureGoalWatch(context);
      }

      const sessionPersistenceWarning =
        claudeSessionPersistenceEnvironmentWarning(claudeEnvironment);
      if (sessionPersistenceWarning !== undefined) {
        context.sessionPersistenceDisabledWarningEmitted = true;
        yield* emitRuntimeWarning(context, sessionPersistenceWarning, undefined, {
          warningKind: CLAUDE_SESSION_PERSISTENCE_WARNING_KIND,
        });
      }

      const sessionStartedStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.started",
        eventId: sessionStartedStamp.eventId,
        provider: PROVIDER,
        createdAt: sessionStartedStamp.createdAt,
        threadId,
        // Reflect the effective resume: when the transcript is gone and the
        // session fell back to a fresh start, don't claim a resume happened.
        payload:
          resumeState !== undefined && input.resumeCursor !== undefined
            ? { resume: input.resumeCursor }
            : {},
        providerRefs: {},
      });

      const configuredStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.configured",
        eventId: configuredStamp.eventId,
        provider: PROVIDER,
        createdAt: configuredStamp.createdAt,
        threadId,
        payload: {
          config: {
            ...(apiModelId ? { model: apiModelId } : {}),
            ...(fallbackModel ? { fallbackModel } : {}),
            ...(input.cwd ? { cwd: input.cwd } : {}),
            ...(effectiveEffort ? { effort: effectiveEffort } : {}),
            permissionMode,
            ...(flagSettings.fastMode ? { fastMode: true } : {}),
            fileCheckpointing: true,
            promptSuggestions:
              queryOptions.promptSuggestions === true && flagSettings.promptSuggestions !== "off",
          },
        },
        providerRefs: {},
      });

      const readyStamp = yield* makeEventStamp();
      yield* offerRuntimeEvent({
        type: "session.state.changed",
        eventId: readyStamp.eventId,
        provider: PROVIDER,
        createdAt: readyStamp.createdAt,
        threadId,
        payload: {
          state: "ready",
        },
        providerRefs: {},
      });

      let streamFiber: Fiber.Fiber<void, never>;
      streamFiber = runFork(
        Effect.exit(runSdkStream(context)).pipe(
          Effect.flatMap((exit) => {
            if (context.stopped) {
              return Effect.void;
            }
            if (context.streamFiber === streamFiber) {
              context.streamFiber = undefined;
            }
            return handleStreamExit(context, exit);
          }),
        ),
      );
      context.streamFiber = streamFiber;
      streamFiber.addObserver(() => {
        if (context.streamFiber === streamFiber) {
          context.streamFiber = undefined;
        }
      });

      return session;
    },
  );

  const startSession: ClaudeAdapterShape["startSession"] = Effect.fn("startSession")(function* (
    input,
  ) {
    yield* Effect.acquireRelease(
      Effect.sync(() => starting.add(input.threadId)),
      () => Effect.sync(() => starting.delete(input.threadId)),
    );
    const result = yield* launch(input).pipe(Effect.scoped);
    if (result && !("spare" in result)) return result;
    // A rejected claim has released its callbacks, process and credential.
    // Rebuild the SDK server and prompt queue before starting cold.
    const cold = yield* launch(input).pipe(Effect.scoped);
    if (!cold || "spare" in cold)
      return yield* new ProviderAdapterProcessError({
        provider: PROVIDER,
        threadId: input.threadId,
        detail: "Claude could not start a session.",
      });
    return cold;
  }, Effect.scoped);

  /**
   * Fast Mode spends usage credits, so no message goes in on it once the user
   * has turned it off: this fails where Claude Code can't be told so. It holds
   * from Claude's next request on, also in the middle of a turn.
   */
  const turnFastModeOff = Effect.fn("turnFastModeOff")(function* (
    context: ClaudeSessionContext,
    threadId: ThreadId,
  ) {
    const applyFlagSettings = context.query.applyFlagSettings?.bind(context.query);
    yield* Effect.tryPromise({
      try: async () => {
        if (applyFlagSettings === undefined) {
          throw new Error("this Claude Code cannot change options in a running chat");
        }
        await applyFlagSettings({ fastMode: false });
      },
      catch: (cause) =>
        toSessionError(threadId, cause) ??
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "turn/applyFlagSettings",
          detail:
            "Claude Code didn't turn Fast Mode off, so nothing was sent. Retry, or start a new chat.",
          cause,
        }),
    });
    context.currentFlagSettings = { ...context.currentFlagSettings, fastMode: false };
  });

  /**
   * Bring the running CLI in line with the model and options the next turn
   * should use, before its message goes in: the model, option changes, and
   * plugins or skills changed from Settings. A goal's work is such a turn too.
   */
  const applyTurnSettings = Effect.fn("applyTurnSettings")(function* (
    context: ClaudeSessionContext,
    input: {
      readonly suggestNextMessage: boolean;
      readonly threadId: ThreadId;
      readonly modelSelection: ModelSelection | undefined;
    },
  ) {
    const modelSelection =
      input.modelSelection !== undefined && input.modelSelection.instanceId === boundInstanceId
        ? input.modelSelection
        : undefined;
    const modelMetadata = modelSelection
      ? yield* resolveModelMetadata(modelSelection.model)
      : undefined;
    const modelCapabilities =
      modelMetadata?.capabilities ?? getClaudeModelCapabilities(modelSelection?.model);

    if (modelSelection?.model) {
      const apiModelId = resolveClaudeApiModelId(modelSelection, modelCapabilities);
      if (context.currentApiModelId !== apiModelId) {
        yield* Effect.tryPromise({
          try: () => context.query.setModel(apiModelId),
          catch: (cause) => toRequestError(input.threadId, "turn/setModel", cause),
        }).pipe(
          // This process keeps the list of models it started with, so it would
          // refuse every retry. The next send starts another.
          Effect.tapError(() =>
            Effect.sync(() => {
              // Another process couldn't reopen a conversation this one can't save.
              if (context.persistenceWarned) return;
              context.session = { ...context.session, refusedModel: modelSelection.model };
            }),
          ),
        );
        if (context.session.refusedModel === modelSelection.model) {
          const { refusedModel: _refusedModel, ...acceptedSession } = context.session;
          context.session = acceptedSession;
        }
        context.currentApiModelId = apiModelId;
        context.modelEpoch += 1;
        // Switching API models (e.g. 1M -> 200k) invalidates the remembered
        // context window so a compaction before the next assistant turn probes
        // the new model's limit instead of reusing the previous model's max.
        context.lastKnownContextWindow = undefined;
        context.lastKnownContextWindowModelEpoch = undefined;
        if (context.lastKnownTokenUsage?.maxTokens !== undefined) {
          const { maxTokens: _staleMaxTokens, ...restUsage } = context.lastKnownTokenUsage;
          context.lastKnownTokenUsage = restUsage;
        }
      }
      context.session = {
        ...context.session,
        model: modelSelection.model,
      };
      // An Auto thread runs at Auto-accept edits on a model without Auto, so
      // the permission mode follows a switch between such models.
      const permissionMode = claudePermissionModeFor(
        context.session.runtimeMode,
        modelMetadata,
        modelSelection.model,
      );
      if (permissionMode !== context.basePermissionMode) {
        // In plan mode the switch back to the base mode applies it.
        if (context.currentInteractionMode !== "plan") {
          yield* Effect.tryPromise({
            try: () => context.query.setPermissionMode(permissionMode),
            catch: (cause) => toRequestError(input.threadId, "turn/setPermissionMode", cause),
          });
        }
        context.basePermissionMode = permissionMode;
      }
    }

    // Apply option changes (effort, thinking, fast mode, ultracode, and the
    // Settings choices) to the running query instead of restarting the
    // session. Best-effort: a failed apply must not block the user's turn,
    // and an un-updated snapshot means the next turn retries. Turning Fast
    // Mode off is the one exception, below.
    {
      const settings = yield* currentSettingsChoices(input.threadId);
      const choices: ClaudeSettingsChoices = input.suggestNextMessage
        ? settings
        : { ...settings, promptSuggestions: "off" };
      const desiredFlagSettings =
        modelSelection !== undefined
          ? deriveClaudeFlagSettings(
              modelSelection,
              modelCapabilities,
              choices,
              context.currentFlagSettings.promptSuggestionsSupported,
            )
          : withSettingsChoices(context.currentFlagSettings, choices);
      if (!claudeFlagSettingsEqual(desiredFlagSettings, context.currentFlagSettings)) {
        const [suggestionsEnv, ...laterSuggestionsEnvs] = suggestionsEnvSteps(
          context.currentFlagSettings,
          desiredFlagSettings,
          claudeEnvironment,
        );
        const attributionChanged =
          desiredFlagSettings.disableAttribution !== context.currentFlagSettings.disableAttribution;
        const applyFlagSettings = context.query.applyFlagSettings?.bind(context.query);
        if (applyFlagSettings === undefined) {
          yield* Effect.logWarning("claude adapter cannot apply option changes in-session", {
            threadId: input.threadId,
            desiredFlagSettings,
          });
        } else {
          yield* Effect.tryPromise({
            try: async () => {
              await applyFlagSettings({
                effortLevel: desiredFlagSettings.effortLevel,
                alwaysThinkingEnabled: desiredFlagSettings.alwaysThinkingEnabled,
                // Never null: that brings back what the session started with,
                // so a chat started with Fast Mode on would stay on it.
                fastMode: desiredFlagSettings.fastMode,
                ultracode: desiredFlagSettings.ultracode ? true : null,
                // Null clears an earlier choice; leaving the key out would keep it.
                workflowSizeGuideline: desiredFlagSettings.workflowSizeGuideline,
                ...(attributionChanged
                  ? {
                      attribution: desiredFlagSettings.disableAttribution
                        ? { commit: "", pr: "" }
                        : null,
                    }
                  : {}),
                ...(suggestionsEnv !== undefined
                  ? { env: withCodeModeEnv(context.codeMode, suggestionsEnv) }
                  : {}),
              });
              // In force from here on, whatever the steps below come to.
              context.currentFlagSettings = {
                ...desiredFlagSettings,
                promptSuggestions: context.currentFlagSettings.promptSuggestions,
              };
              for (const env of laterSuggestionsEnvs) {
                await applyFlagSettings({ env: withCodeModeEnv(context.codeMode, env) });
              }
            },
            catch: (cause) => toRequestError(input.threadId, "turn/applyFlagSettings", cause),
          }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                context.currentFlagSettings = desiredFlagSettings;
              }),
            ),
            Effect.catch((error: { readonly message: string }) =>
              Effect.logWarning("claude adapter failed to apply option changes in-session", {
                threadId: input.threadId,
                desiredFlagSettings,
                error: error.message,
              }),
            ),
          );
        }
        // Claude Code refuses a whole call over one option in it, so Fast Mode
        // is tried again alone.
        if (context.currentFlagSettings.fastMode && !desiredFlagSettings.fastMode) {
          yield* turnFastModeOff(context, input.threadId);
        }
      }
    }

    // Plugin and skill changes from Settings reach a running CLI only through a reload. It runs
    // here, before the next message, rather than when they changed: a reload changes the tool
    // list, which costs the conversation its prompt cache once, and a session nobody writes to
    // again should not pay for that. Best-effort, like the option changes above.
    if (context.extensionsStale) {
      // Cleared before reloading so a change noted mid-reload marks the session again; a failed
      // reload marks it again too, so the next turn retries.
      context.extensionsStale = false;
      context.mcpApps.readAtMs = 0;
      const reloads = [
        context.query.reloadPlugins?.bind(context.query),
        context.query.reloadSkills?.bind(context.query),
      ].filter((reload) => reload !== undefined);
      for (const reload of reloads) {
        yield* Effect.tryPromise({
          try: () => reload(),
          catch: (cause) => toRequestError(input.threadId, "turn/reloadExtensions", cause),
        }).pipe(
          Effect.timeoutOrElse({
            duration: CLAUDE_EXTENSION_RELOAD_TIMEOUT,
            orElse: () =>
              Effect.fail(
                toRequestError(input.threadId, "turn/reloadExtensions", "timed out reloading"),
              ),
          }),
          Effect.catch((error: { readonly message: string }) =>
            Effect.sync(() => {
              context.extensionsStale = true;
            }).pipe(
              Effect.andThen(
                Effect.logWarning("claude adapter failed to reload plugins and skills in-session", {
                  threadId: input.threadId,
                  error: error.message,
                }),
              ),
            ),
          ),
        );
      }
    }
    if (context.mcpReconnectStale) {
      context.mcpReconnectStale = false;
      context.mcpApps.readAtMs = 0;
      // Reconnect any external MCP server currently waiting on auth or failed (for example,
      // after `claude mcp login` completed in Settings). Best-effort and bounded so an
      // unrelated offline MCP server never blocks or retries across turns, even if a plugin
      // or skill reload failed above.
      const mcpServerStatus = context.query.mcpServerStatus?.bind(context.query);
      const reconnectMcpServer = context.query.reconnectMcpServer?.bind(context.query);
      if (mcpServerStatus !== undefined && reconnectMcpServer !== undefined) {
        const status = yield* Effect.tryPromise(() => mcpServerStatus()).pipe(
          Effect.timeoutOption(CLAUDE_MCP_TOOLS_READ_TIMEOUT),
          Effect.orElseSucceed(() => Option.none()),
        );
        const toReconnect = Option.isSome(status)
          ? claudeReconnectableMcpServerNames(status.value)
          : [];
        if (toReconnect.length > 0) {
          yield* Effect.forEach(
            toReconnect,
            (serverName) =>
              Effect.tryPromise(() => reconnectMcpServer(serverName)).pipe(
                Effect.timeoutOption(CLAUDE_MCP_RECONNECT_TIMEOUT),
                Effect.catch((cause) =>
                  Effect.logDebug("claude adapter failed to reconnect MCP server in-session", {
                    threadId: input.threadId,
                    serverName,
                    error: toMessage(cause, "MCP server reconnect failed"),
                  }),
                ),
              ),
            { concurrency: 4, discard: true },
          );
          context.mcpApps.readAtMs = 0;
        }
      }
    }

    return modelSelection;
  });

  const sendTurn: ClaudeAdapterShape["sendTurn"] = Effect.fn("sendTurn")(function* (input) {
    let context = yield* requireSession(input.threadId);
    if (context.pendingManualCompaction !== undefined) {
      yield* Deferred.await(context.pendingManualCompaction.done);
      context = yield* requireSession(input.threadId);
    }

    if (context.turnState) {
      // Auto-close a stale synthetic turn (from background agent responses
      // between user prompts) to prevent blocking the user's next turn.
      yield* completeTurn(context, "completed");
    }

    const suggestNextMessage =
      input.suggestNextMessage === true && input.interactionMode !== "plan";
    const modelSelection = yield* applyTurnSettings(context, {
      suggestNextMessage,
      threadId: input.threadId,
      modelSelection: input.modelSelection,
    });

    // Apply interaction mode by switching the SDK's permission mode.
    // "plan" maps directly to the SDK's "plan" permission mode;
    // "default" restores the session's original permission mode.
    // When interactionMode is absent we leave the current mode unchanged.
    // Plan turns always re-assert plan mode: the CLI exits plan mode on its
    // own when a plan is accepted, so our tracked mode may be stale. The
    // default branch only needs a round-trip when we previously entered plan.
    if (input.interactionMode === "plan") {
      if (!context.planModeFresh) {
        yield* Effect.tryPromise({
          try: () => context.query.setPermissionMode("plan"),
          catch: (cause) => toRequestError(input.threadId, "turn/setPermissionMode", cause),
        });
      }
      context.planModeFresh = false;
      context.currentInteractionMode = "plan";
    } else if (input.interactionMode === "default") {
      context.planModeFresh = false;
      if (context.currentInteractionMode === "plan") {
        yield* Effect.tryPromise({
          try: () => context.query.setPermissionMode(context.basePermissionMode ?? "default"),
          catch: (cause) => toRequestError(input.threadId, "turn/setPermissionMode", cause),
        });
      }
      context.currentInteractionMode = "default";
    } else {
      context.planModeFresh = false;
    }

    const turnId = TurnId.make(yield* randomUUIDv4);
    context.suggestNextMessage = suggestNextMessage;
    const turnState: ClaudeTurnState = {
      turnId,
      startedAt: yield* nowIso,
      items: [],
      assistantTextBlocks: new Map(),
      assistantTextBlockOrder: [],
      thinkingBlocks: new Map(),
      capturedProposedPlanKeys: new Set(),
      nextSyntheticAssistantBlockIndex: -1,
    };

    const updatedAt = yield* nowIso;
    context.turnState = turnState;
    context.lastCompletedTurnId = undefined;
    context.session = {
      ...context.session,
      status: "running",
      activeTurnId: turnId,
      updatedAt,
    };

    const turnStartedStamp = yield* makeEventStamp();
    yield* offerRuntimeEvent({
      type: "turn.started",
      eventId: turnStartedStamp.eventId,
      provider: PROVIDER,
      createdAt: turnStartedStamp.createdAt,
      threadId: context.session.threadId,
      turnId,
      payload: modelSelection?.model ? { model: modelSelection.model } : {},
      providerRefs: {},
    });
    yield* releaseBackgroundCommands(context, "left-running");

    const seedPreamble = context.pendingContextSeedText;
    const knownCliVersion =
      context.cliVersion ??
      context.launchVersion ??
      (input.deviceNote !== undefined && options?.installedCliVersion !== undefined
        ? yield* options.installedCliVersion
        : undefined);
    const messages = yield* buildUserMessagesEffect(input, {
      fileSystem,
      attachmentsDir: serverConfig.attachmentsDir,
      cliVersion: context.cliVersion,
      knownCliVersion,
      ...(seedPreamble !== undefined ? { seedPreamble } : {}),
    });
    rememberStagedAttachments(
      context.stagedAttachmentPaths,
      input.attachments,
      serverConfig.attachmentsDir,
    );
    // Consume the handoff seed once; subsequent turns continue natively.
    context.pendingContextSeedText = undefined;
    context.pendingAppendOnlyResults += messages.filter(isAppendOnlyUserMessage).length;

    yield* Queue.offerAll(
      context.promptQueue,
      messages.map((message) => ({ type: "message" as const, message })),
    ).pipe(Effect.mapError((cause) => toRequestError(input.threadId, "turn/start", cause)));

    return {
      threadId: context.session.threadId,
      turnId,
      ...(context.session.resumeCursor !== undefined
        ? { resumeCursor: context.session.resumeCursor }
        : {}),
    };
  });

  /**
   * Move what the running turn is waiting on to the background, once the SDK
   * has sent the steer just queued on to the CLI: asked first, the command
   * returns and Claude may answer before the steer is there to read. Best
   * effort; a CLI without the control, or with background tasks turned off,
   * just waits.
   */
  const moveForegroundWorkToBackground = Effect.fn("moveForegroundWorkToBackground")(function* (
    context: ClaudeSessionContext,
    steerTaken: Deferred.Deferred<void>,
  ) {
    const backgroundTasks = context.query.backgroundTasks?.bind(context.query);
    if (backgroundTasks === undefined) {
      return;
    }
    yield* Deferred.await(steerTaken).pipe(Effect.timeoutOption(CLAUDE_STEER_TAKEN_TIMEOUT));
    yield* Effect.tryPromise(() => backgroundTasks()).pipe(
      Effect.catch((cause) =>
        Effect.logDebug("claude.steer.background-tasks-failed", {
          threadId: context.session.threadId,
          cause,
        }),
      ),
    );
  });

  const steerTurn: NonNullable<ClaudeAdapterShape["steerTurn"]> = Effect.fn("steerTurn")(function* (
    input: ProviderSteerTurnInput,
  ) {
    const context = yield* requireSession(input.threadId);
    const activeTurn = context.turnState;
    if (!activeTurn) {
      return yield* steerRejectedError(PROVIDER, "Claude", "no-active-turn");
    }
    if (activeTurn.turnId !== input.expectedTurnId) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "turn/steer",
        detail: `Expected active turn '${input.expectedTurnId}' but Claude is running '${activeTurn.turnId}'.`,
      });
    }
    if (input.fastModeOff === true && context.currentFlagSettings.fastMode) {
      yield* turnFastModeOff(context, input.threadId);
      // The turn ended while Claude Code answered: the message waits for the next.
      if (context.turnState?.turnId !== activeTurn.turnId) {
        return yield* steerRejectedError(PROVIDER, "Claude", "no-active-turn");
      }
    }

    const messages = yield* buildUserMessagesEffect(input, {
      fileSystem,
      attachmentsDir: serverConfig.attachmentsDir,
      method: "turn/steer",
      cliVersion: context.cliVersion,
    });
    rememberStagedAttachments(
      context.stagedAttachmentPaths,
      input.attachments,
      serverConfig.attachmentsDir,
    );

    const taken = yield* Deferred.make<void>();
    yield* Queue.offerAll(
      context.promptQueue,
      messages.map((message, index) => ({
        type: "message" as const,
        message,
        ...(index === messages.length - 1 ? { taken } : {}),
      })),
    ).pipe(Effect.mapError((cause) => toRequestError(input.threadId, "turn/steer", cause)));

    context.session = {
      ...context.session,
      status: "running",
      activeTurnId: activeTurn.turnId,
      updatedAt: yield* nowIso,
    };

    // The user's "steer now": a plain steer waits for whatever command or
    // subagent is running, which can be minutes. Moving those to the
    // background ends the wait; they keep running and report when done.
    // Only the user's own words do this; an agent's reply steered in waits.
    // It runs on its own: the steer is delivered either way.
    if (input.typed !== undefined) {
      yield* Effect.forkDetach(moveForegroundWorkToBackground(context, taken));
    }

    return {
      threadId: context.session.threadId,
      turnId: activeTurn.turnId,
      ...(context.session.resumeCursor !== undefined
        ? { resumeCursor: context.session.resumeCursor }
        : {}),
    };
  });

  // Stop means stop everything: follow-ups steered into the running turn wait
  // in the CLI's queue, and a plain interrupt would start them as a new turn
  // right after the stopped one. Given a turn id, only that turn is stopped:
  // a caller aiming at one turn (an idle room agent that woke itself up) must
  // not hit a turn the user asked for since.
  const interruptTurn: ClaudeAdapterShape["interruptTurn"] = Effect.fn("interruptTurn")(
    function* (threadId, turnId) {
      const context = yield* requireSession(threadId);
      if (turnId !== undefined && context.turnState?.turnId !== turnId) {
        return;
      }
      yield* Effect.tryPromise({
        try: () => context.query.interrupt({ cancelQueued: true }),
        catch: (cause) => toRequestError(threadId, "turn/interrupt", cause),
      });
    },
  );

  // One task, by the SDK task id the UI was given on `task.started`. Its end
  // comes back from the CLI as a `stopped` notification and settles the row,
  // the wait and the counts the usual way, so nothing is settled here.
  const stopBackgroundTask: NonNullable<ClaudeAdapterShape["stopBackgroundTask"]> = Effect.fn(
    "stopBackgroundTask",
  )(function* (threadId, taskId) {
    const context = yield* requireSession(threadId);
    const task = context.tasks.get(taskId);
    const running =
      context.backgroundTasks.some((entry) => entry.taskId === taskId) ||
      (task !== undefined && completedTaskStatusFromClaudeStatus(task.status) === undefined);
    if (!running || context.query.stopTask === undefined) {
      return false;
    }
    yield* Effect.tryPromise({
      try: () => context.query.stopTask!(taskId),
      catch: (cause) => toRequestError(threadId, "task/stop", cause),
    });
    return true;
  });

  const releaseBackgroundCommandsForThread: NonNullable<
    ClaudeAdapterShape["releaseBackgroundCommands"]
  > = Effect.fn("releaseBackgroundCommandsForThread")(function* (threadId) {
    const context = yield* requireSession(threadId);
    yield* releaseBackgroundCommands(context, "all");
  });

  // Marks every live session; each reloads before its next turn (see sendTurn).
  const noteExtensionsChanged: NonNullable<ClaudeAdapterShape["noteExtensionsChanged"]> = () =>
    Effect.sync(() => {
      for (const context of sessions.values()) {
        context.extensionsStale = true;
        context.mcpReconnectStale = true;
      }
    }).pipe(Effect.andThen(invalidateStandbys));

  const compactContext: NonNullable<ClaudeAdapterShape["compactContext"]> = Effect.fn(
    "compactContext",
  )(function* (threadId) {
    const context = yield* requireSession(threadId);
    if (
      context.turnState ||
      context.pendingManualCompaction !== undefined ||
      context.activeCompaction !== undefined
    ) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "thread/compact",
        detail: "Cannot compact Claude context while a turn or compaction is running.",
      });
    }

    const pending = yield* Deferred.make<void>();
    context.pendingManualCompaction = { done: pending, observedActivity: false };
    context.session = {
      ...context.session,
      status: "running",
      updatedAt: yield* nowIso,
    };

    yield* Queue.offer(context.promptQueue, {
      type: "message",
      message: buildSlashCommandUserMessage(COMPACT_CONTEXT_COMMAND),
    }).pipe(
      Effect.tapError(() =>
        Effect.gen(function* () {
          yield* resolvePendingManualCompaction(context);
          yield* restoreIdleSessionReady(context);
        }),
      ),
      Effect.mapError((cause) => toRequestError(threadId, "thread/compact", cause)),
    );
  });

  const readThread: ClaudeAdapterShape["readThread"] = Effect.fn("readThread")(
    function* (threadId) {
      const context = yield* requireSession(threadId);
      return yield* snapshotThread(context);
    },
  );

  const readCodexExecTranscript = Effect.fn("readCodexExecTranscript")(function* (
    sessionId: string,
    input: {
      readonly limit?: number | undefined;
      readonly offset?: number | undefined;
      readonly fromEnd?: boolean | undefined;
    },
    requestError: (detail: string) => ProviderAdapterRequestError,
  ): Effect.fn.Return<ProviderSubagentTranscriptResult, ProviderAdapterRequestError> {
    const rolloutPath = yield* locateCodexExecRolloutBySessionId({
      sessionsRoot: codexExecSessionsRoot(claudeEnvironment, path),
      sessionId,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.catch(() => Effect.succeed(null)),
    );
    if (rolloutPath === null) {
      return yield* requestError("No transcript found for this codex run yet.");
    }
    const transcript = mapCodexExecRolloutTranscript(
      yield* readCodexExecRolloutLines(rolloutPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      ),
    );
    const description = transcript.prompt ?? transcript.cwd;
    return {
      ...pageClaudeSubagentTranscriptEntries(transcript.entries, {
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
        ...(input.fromEnd !== undefined ? { fromEnd: input.fromEnd } : {}),
      }),
      agent: {
        id: codexExecAgentId(sessionId),
        agentType: CODEX_EXEC_SUBAGENT_ROLE,
        ...(description ? { description } : {}),
        ...(transcript.model ? { model: transcript.model } : {}),
      },
    };
  });

  /**
   * What a Bash command running in the session has printed. Claude registers
   * a command as a shell task a few seconds after it starts (`task_started`
   * names the tool call); until then a command still in flight is pending.
   */
  const readCommandOutput: NonNullable<ClaudeAdapterShape["readCommandOutput"]> = Effect.fn(
    "readCommandOutput",
  )(function* (threadId, toolCallId) {
    const context = sessions.get(threadId);
    if (!context || context.stopped) return { status: "unavailable" } as const;
    const getTaskOutput = context.query.getTaskOutput;
    if (getTaskOutput === undefined) return { status: "unavailable" } as const;
    const task = Array.from(context.tasks.entries()).find(
      ([, candidate]) => candidate.toolUseId === toolCallId && candidate.taskType === "local_bash",
    );
    if (task === undefined) {
      const inFlight = Array.from(context.inFlightTools.values()).some(
        (tool) => tool.itemId === toolCallId,
      );
      return { status: inFlight ? "pending" : "unavailable" } as const;
    }
    const [taskId, snapshot] = task;
    if (completedTaskStatusFromClaudeStatus(snapshot.status) !== undefined) {
      return { status: "unavailable" } as const;
    }
    const read = yield* Effect.tryPromise(() => getTaskOutput.call(context.query, taskId)).pipe(
      Effect.timeoutOption(CLAUDE_COMMAND_OUTPUT_READ_TIMEOUT),
      Effect.orElseSucceed(() => Option.none()),
    );
    if (Option.isNone(read)) return { status: "pending" } as const;
    // Another client can reuse our request ID in a shared session.
    if (read.value.task_id !== undefined && read.value.task_id !== taskId) {
      return { status: "pending" } as const;
    }
    const { output, total_bytes: totalBytes } = read.value;
    return {
      status: "running",
      output,
      totalBytes: Number.isSafeInteger(totalBytes) && totalBytes > 0 ? totalBytes : 0,
    } as const;
  });

  /** A live session's MCP Apps request, or an error naming why not. */
  const mcpAppRequestError = (method: string, detail: string) =>
    new ProviderAdapterRequestError({ provider: PROVIDER, method, detail });

  const readMcpResource: NonNullable<ClaudeAdapterShape["readMcpResource"]> = Effect.fn(
    "readMcpResource",
  )(function* (threadId, input) {
    const context = yield* requireSession(threadId);
    const read = context.query.readMcpResource;
    if (read === undefined) {
      return yield* mcpAppRequestError(
        "readMcpResource",
        "This Claude Code version cannot read MCP app views.",
      );
    }
    const result = yield* Effect.tryPromise({
      try: () => read.call(context.query, input.server, input.uri),
      catch: (cause) => mcpAppRequestError("readMcpResource", toMessage(cause, "Read failed.")),
    }).pipe(
      Effect.timeoutOrElse({
        duration: CLAUDE_MCP_APP_REQUEST_TIMEOUT,
        orElse: () => Effect.fail(mcpAppRequestError("readMcpResource", "Timed out.")),
      }),
    );
    return (result.contents ?? []).flatMap((entry) => {
      if (entry === null || typeof entry !== "object") return [];
      const content = entry as Record<string, unknown>;
      if (typeof content.uri !== "string") return [];
      return [
        {
          uri: content.uri,
          ...(typeof content.mimeType === "string" ? { mimeType: content.mimeType } : {}),
          ...(typeof content.text === "string" ? { text: content.text } : {}),
          ...(typeof content.blob === "string" ? { blob: content.blob } : {}),
          ...(content._meta !== undefined ? { _meta: content._meta } : {}),
        },
      ];
    });
  });

  const callMcpTool: NonNullable<ClaudeAdapterShape["callMcpTool"]> = Effect.fn("callMcpTool")(
    function* (threadId, input) {
      const context = yield* requireSession(threadId);
      const request = context.query.request;
      if (request === undefined) {
        return yield* mcpAppRequestError(
          "callMcpTool",
          "This Claude Code version cannot run an MCP app's tool calls.",
        );
      }
      const response = yield* Effect.tryPromise({
        try: () =>
          request.call(context.query, {
            subtype: "mcp_call",
            tool: claudeMcpToolName(input.server, input.tool),
            arguments: input.arguments,
            // The result goes to the app's view, not to Claude.
            result_not_for_model: true,
          }),
        catch: (cause) => mcpAppRequestError("callMcpTool", toMessage(cause, "Tool call failed.")),
      }).pipe(
        Effect.timeoutOrElse({
          duration: CLAUDE_MCP_APP_REQUEST_TIMEOUT,
          orElse: () => Effect.fail(mcpAppRequestError("callMcpTool", "Timed out.")),
        }),
      );
      return claudeMcpCallResult(response) satisfies McpAppToolResult;
    },
  );

  const readMcpToolUi: NonNullable<ClaudeAdapterShape["readMcpToolUi"]> = Effect.fn(
    "readMcpToolUi",
  )(function* (threadId, input) {
    const context = yield* requireSession(threadId);
    const tools = yield* readClaudeMcpTools(context, { force: true });
    if (tools === undefined) return undefined;
    const tool = tools.get(claudeMcpToolName(input.server, input.tool));
    // A tool the status names without app metadata declares none; one the
    // status does not name at all is unknown.
    return tool === undefined ? undefined : tool.ui;
  });

  const readSubagentTranscript: NonNullable<ClaudeAdapterShape["readSubagentTranscript"]> =
    Effect.fn("readSubagentTranscript")(function* (threadId, input) {
      const requestError = (detail: string) =>
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "readSubagentTranscript",
          detail,
        });
      // A promoted `codex exec` run's transcript is the rollout codex wrote,
      // not a Claude subagent file. It resolves from the id alone, so it keeps
      // working across a server restart, when nothing remembers the run.
      const codexExecSessionId = parseCodexExecAgentId(input.agentId);
      if (codexExecSessionId !== null) {
        return yield* readCodexExecTranscript(codexExecSessionId, input, requestError);
      }
      if (!SUBAGENT_AGENT_ID_PATTERN.test(input.agentId)) {
        return yield* requestError(`Invalid subagent id '${input.agentId}'.`);
      }
      const context = yield* requireSession(threadId);
      const sessionId = context.resumeSessionId;
      if (!sessionId) {
        return yield* requestError("The Claude session has not reported a session id yet.");
      }
      const cwd = context.session.cwd;
      if (!cwd) {
        return yield* requestError("The Claude session has no working directory.");
      }
      const mapTranscriptError = (cause: PlatformError.PlatformError) =>
        requestError(`Failed to read the subagent transcript: ${cause.message}`);
      const location = yield* locateClaudeSubagentTranscript({
        environment: claudeEnvironment,
        cwd,
        sessionId,
        agentId: input.agentId,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.mapError(mapTranscriptError),
      );
      if (!location) {
        return yield* requestError("No transcript found for this subagent yet.");
      }
      const transcript = yield* readClaudeSubagentTranscriptEntries({
        transcriptPath: location.transcriptPath,
        mapLines: (lines) => mapClaudeSubagentTranscriptRecords(lines, { cwd }),
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.mapError(mapTranscriptError),
      );
      const result = pageClaudeSubagentTranscriptEntries(
        transcript.entries,
        {
          ...(input.limit !== undefined ? { limit: input.limit } : {}),
          ...(input.offset !== undefined ? { offset: input.offset } : {}),
          ...(input.fromEnd !== undefined ? { fromEnd: input.fromEnd } : {}),
        },
        transcript.droppedEntries,
      );
      const meta = location.meta;
      return {
        ...result,
        agent: {
          id: location.agentId,
          ...(meta?.agentType ? { agentType: meta.agentType } : {}),
          ...(meta?.description ? { description: meta.description } : {}),
          // The spawn's declared model reads better than the resolved id, but
          // an agent that inherited its model only states one in its records.
          ...((meta?.model ?? transcript.model) ? { model: meta?.model ?? transcript.model! } : {}),
          ...(meta?.spawnDepth !== undefined ? { spawnDepth: meta.spawnDepth } : {}),
        },
      };
    });

  /** Workflow runs' files: see ProviderAdapter.workflowRuns and ClaudeWorkflowFiles.ts. */
  const workflowRunsFiles: NonNullable<ClaudeAdapterShape["workflowRuns"]> = (() => {
    const failure = (method: string, cause: unknown) =>
      new ProviderAdapterRequestError({
        provider: PROVIDER,
        method,
        detail:
          cause instanceof ClaudeWorkflowFileError
            ? cause.message
            : toMessage(cause, "The workflow's files could not be read."),
        cause,
      });
    const configDir = () => resolveClaudeConfigDir(claudeEnvironment, path);
    return {
      readRunFile: (input) =>
        Effect.tryPromise({
          try: () =>
            readClaudeWorkflowRunFile({ configDir: configDir(), run: input.run, file: input.file }),
          catch: (cause) => failure("workflow/readRunFile", cause),
        }),
      readAgentTranscript: (input) =>
        Effect.gen(function* () {
          const transcriptPath = yield* Effect.tryPromise({
            try: () =>
              claudeWorkflowAgentTranscriptPath({
                configDir: configDir(),
                run: input.run,
                agentId: input.agentId,
              }),
            catch: (cause) => failure("workflow/readAgentTranscript", cause),
          });
          if (transcriptPath === undefined) {
            return yield* failure(
              "workflow/readAgentTranscript",
              new ClaudeWorkflowFileError("No transcript found for this agent yet."),
            );
          }
          const transcript = yield* readClaudeSubagentTranscriptEntries({
            transcriptPath,
            mapLines: (lines) => mapClaudeSubagentTranscriptRecords(lines, { cwd: input.cwd }),
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.mapError((cause) => failure("workflow/readAgentTranscript", cause)),
          );
          const page = pageClaudeSubagentTranscriptEntries(
            transcript.entries,
            {
              ...(input.limit !== undefined ? { limit: input.limit } : {}),
              ...(input.offset !== undefined ? { offset: input.offset } : {}),
              ...(input.fromEnd !== undefined ? { fromEnd: input.fromEnd } : {}),
            },
            transcript.droppedEntries,
          );
          const agent = input.run.agents.find((entry) => entry.agentId === input.agentId);
          const model = agent?.model ?? transcript.model;
          return {
            ...page,
            agent: {
              id: input.agentId,
              agentType: "workflow-subagent",
              ...(agent ? { description: agent.label } : {}),
              ...(model ? { model } : {}),
              directInput: "unsupported" as const,
            },
          };
        }),
      saveCommand: (input) =>
        Effect.tryPromise({
          try: () =>
            saveClaudeWorkflowCommand({
              configDir: configDir(),
              run: input.run,
              location: input.location,
              cwd: input.cwd,
              overwrite: input.overwrite,
              dryRun: input.dryRun,
            }),
          catch: (cause) => failure("workflow/saveCommand", cause),
        }),
    };
  })();

  const rewindFilesForRollback = Effect.fn("rewindFilesForRollback")(function* (
    context: ClaudeSessionContext,
    targetUserMessageId: MessageId | undefined,
  ) {
    const userMessageId =
      targetUserMessageId !== undefined && isUuid(targetUserMessageId)
        ? targetUserMessageId
        : undefined;
    const rewindFiles = context.query.rewindFiles;
    if (userMessageId === undefined || rewindFiles === undefined) {
      return;
    }

    const result = yield* Effect.promise(
      async (): Promise<
        | {
            readonly ok: true;
            readonly value: RewindFilesResult;
          }
        | {
            readonly ok: false;
            readonly cause: unknown;
          }
      > => {
        try {
          return {
            ok: true,
            value: await rewindFiles(userMessageId),
          };
        } catch (cause) {
          return {
            ok: false,
            cause,
          };
        }
      },
    );

    if (!result.ok) {
      yield* Effect.logWarning("claude.rewind-files.failed", {
        threadId: context.session.threadId,
        userMessageId,
        cause: result.cause,
      });
      return;
    }

    // A real rewind includes failed backups in skippedLinks. Never add the counts.
    const { skippedForFailedBackup = 0, skippedLinks = 0 } = result.value;
    if (skippedForFailedBackup > 0 || skippedLinks > 0) {
      yield* emitRuntimeWarning(
        context,
        "Claude could not restore all files. Check your changes before continuing.",
        { userMessageId, skippedForFailedBackup, skippedLinks },
        { warningKind: "partial-rewind" },
      );
    }
    if (!result.value.canRewind) {
      yield* Effect.logWarning("claude.rewind-files.unavailable", {
        threadId: context.session.threadId,
        userMessageId,
        error: result.value.error ?? "Claude file checkpoint rewind was unavailable.",
      });
    }
  });

  const rollbackThread: ClaudeAdapterShape["rollbackThread"] = Effect.fn("rollbackThread")(
    function* (threadId, numTurns, options) {
      const context = yield* requireSession(threadId);
      yield* rewindFilesForRollback(context, options?.targetUserMessageId);
      const nextLength = Math.max(0, context.turns.length - numTurns);
      context.turns.splice(nextLength);
      context.lastAssistantUuid = context.turns.at(-1)?.assistantUuid;
      yield* updateResumeCursor(context);
      return yield* snapshotThread(context);
    },
  );

  const respondToRequest: ClaudeAdapterShape["respondToRequest"] = Effect.fn("respondToRequest")(
    function* (threadId, requestId, decision) {
      const context = yield* requireSession(threadId);
      const pending = context.pendingApprovals.get(requestId);
      if (!pending) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "item/requestApproval/decision",
          detail: `Unknown pending approval request: ${requestId}`,
        });
      }

      context.pendingApprovals.delete(requestId);
      yield* Deferred.succeed(pending.decision, decision);
    },
  );

  const respondToUserInput: ClaudeAdapterShape["respondToUserInput"] = Effect.fn(
    "respondToUserInput",
  )(function* (threadId, requestId, answers, unanswered, pastes, answeredBy) {
    const context = yield* requireSession(threadId);
    const pending = context.pendingUserInputs.get(requestId);
    if (!pending) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "item/tool/respondToUserInput",
        detail: `Unknown pending user-input request: ${requestId}`,
      });
    }

    if (pending.elicitation !== undefined) {
      const elicitation = pending.elicitation;
      // A form the server would reject stays open for the user to fix.
      yield* Effect.try({
        try: () => mcpElicitationResponse(elicitation, answers),
        catch: (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "mcp/elicitation/respond",
            detail: cause instanceof Error ? cause.message : "Invalid form response.",
          }),
      });
    }

    context.pendingUserInputs.delete(requestId);
    yield* Deferred.succeed(pending.answers, {
      answers,
      ...(unanswered !== undefined ? { unanswered } : {}),
      ...(pastes !== undefined ? { pastes } : {}),
      ...(answeredBy !== undefined ? { answeredBy } : {}),
    });
  });

  const stopSession: ClaudeAdapterShape["stopSession"] = Effect.fn("stopSession")(
    function* (threadId) {
      yield* standbys.discard(threadId, { awaitInterrupt: true });
      const context = yield* requireSession(threadId);
      yield* stopSessionInternal(context, {
        emitExitEvent: true,
      });
    },
  );

  const listSessions: ClaudeAdapterShape["listSessions"] = () =>
    Effect.sync(() =>
      Array.from(sessions.values(), (context) => {
        const persistenceFlag = context.sessionPersistenceDisabledWarningEmitted
          ? { sessionPersistenceDisabled: true as const }
          : {};
        // Only snapshots say what is alive; edge counting can drift.
        if (!context.backgroundTaskSnapshotObserved) {
          return { ...context.session, ...persistenceFlag };
        }
        return {
          ...context.session,
          ...persistenceFlag,
          pendingBackgroundTaskCount: context.backgroundTasks.filter(
            (task) => task.ambient !== true,
          ).length,
        };
      }),
    );

  const hasSession: ClaudeAdapterShape["hasSession"] = (threadId) =>
    Effect.sync(() => {
      const context = sessions.get(threadId);
      return context !== undefined && !context.stopped;
    });

  const stopAll: ClaudeAdapterShape["stopAll"] = () =>
    Effect.gen(function* () {
      yield* invalidateStandbys;
      const exits = yield* Effect.forEach(
        Array.from(sessions.values()),
        (context) =>
          Effect.exit(
            stopSessionInternal(context, {
              emitExitEvent: true,
            }),
          ),
        { concurrency: "unbounded" },
      );
      const firstFailure = exits.find(Exit.isFailure);
      if (firstFailure) {
        return yield* Effect.failCause(firstFailure.cause);
      }
    });

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() =>
      Effect.forEach(
        Array.from(sessions.values()),
        (context) =>
          Effect.exit(
            stopSessionInternal(context, {
              emitExitEvent: false,
            }),
          ),
        { concurrency: "unbounded", discard: true },
      ),
    ).pipe(Effect.tap(() => Queue.shutdown(runtimeEventQueue))),
  );

  const warmUpStandby: NonNullable<ClaudeAdapterShape["warmUpStandby"]> = (input) =>
    Effect.suspend(() => {
      if (
        !prewarmQuery ||
        prewarmUnsupported ||
        !input.cwd?.trim() ||
        input.poolOnly ||
        input.lockdown ||
        // Claude Code refuses Code Mode in a prewarmed process, and the new
        // conversation then stays on ordinary tools for good. Start it cold.
        input.codeMode === true ||
        input.resumeCursor !== undefined ||
        input.forkFrom ||
        sessions.has(input.threadId) ||
        starting.has(input.threadId)
      )
        return Effect.void;
      return standbys.warmUp(input.threadId, standbyKey(input), (scope) =>
        Effect.gen(function* () {
          const parked = yield* launch(input, { scope, prewarm: prewarmQuery }).pipe(Effect.scoped);
          if (!parked || !("spare" in parked)) return yield* Effect.fail("prewarm unavailable");
          return parked;
        }),
      );
    });

  return {
    provider: PROVIDER,
    // With the server's other context, apart from the user's words (composeUserMessagesEffect).
    sendsDeviceNote: true,
    capabilities: {
      sessionModelSwitch: "in-session",
      manualContextCompaction: "supported",
      activeTurnSteering: "supported",
      threadGoals: "supported",
      threadGoalPause: "unsupported",
      // `/goal` takes only the condition.
      threadGoalBudget: "unsupported",
      checkBacks: "supported",
      // Typing can resume a saved conversation. A fresh thread stays
      // parked until Send so it cannot run SessionStart hooks early.
      earlySessionStart: "resume-only",
    },
    startSession,
    warmUpStandby,
    discardStandby: (key, opts) => (key === "pool" ? Effect.void : standbys.discard(key, opts)),
    sendTurn,
    steerTurn,
    setThreadGoal,
    getThreadGoal,
    clearThreadGoal,
    interruptTurn,
    releaseBackgroundCommands: releaseBackgroundCommandsForThread,
    stopBackgroundTask,
    workflowRuns: workflowRunsFiles,
    noteExtensionsChanged,
    compactContext,
    readThread,
    readSubagentTranscript,
    readCommandOutput,
    readMcpResource,
    callMcpTool,
    readMcpToolUi,
    rollbackThread,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    stopAll,
    exportNativeSession: ({ resumeCursor }) =>
      exportClaudeNativeSession({
        configDir: resolveClaudeConfigDir(claudeEnvironment, path),
        resumeCursor,
      }),
    importNativeSession: (input) =>
      importClaudeNativeSession({
        ...input,
        configDir: resolveClaudeConfigDir(claudeEnvironment, path),
      }),
    noteBeforeStop: processes.beforeStop,
    listProcesses: processes.owners,
    confirmThreadStopped: (threadId) =>
      [...unreportedProcesses, ...unreportedSpares.values()].some(
        (key) => parseSessionKey(key).threadId === threadId,
      )
        ? Effect.succeed({
            confirmed: false,
            reason: "Claude Code didn't report which process it started",
          } as const)
        : processes.confirm(threadId),
    get streamEvents() {
      return Stream.fromQueue(runtimeEventQueue);
    },
  } satisfies ClaudeAdapterShape;
});
