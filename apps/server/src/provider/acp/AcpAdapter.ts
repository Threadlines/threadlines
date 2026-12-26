/**
 * AcpAdapter — generic `ProviderAdapterShape` for any ACP agent.
 *
 * One ACP child process per thread. Session setup, prompt streaming, mode
 * selection, permission requests and cancellation are protocol-level and
 * identical across agents; a descriptor contributes the spawn command, the
 * model-option mapping and optional vendor extension handlers.
 *
 * @module provider/acp/AcpAdapter
 */
import { computerStandbyKey } from "../../computerUse/platform.ts";
import {
  ApprovalRequestId,
  EventId,
  type McpElicitation,
  type ProviderApprovalDecision,
  type ProviderFailureCategory,
  type ProviderInteractionMode,
  type ProviderOptionSelection,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderUserInputAnswers,
  ProviderInstanceId,
  RuntimeItemId,
  RuntimeRequestId,
  type RuntimeMode,
  type RuntimeThreadGoalSnapshot,
  type ThreadId,
  TurnId,
  type UsageTokenTotals,
  type ServerProviderSlashCommand,
} from "@threadlines/contracts";
import { mcpElicitationPrompt, mcpElicitationResponse } from "../mcpElicitation.ts";
import { withFailureCategory } from "../providerFailureCategory.ts";
import { makeAgentProcessLedger } from "../agentProcessLedger.ts";
import { holdLaunchGate, type LaunchGate } from "../managedRuntime/LaunchGate.ts";
import { makeStandbyRegistry } from "../standbyWarmUp.ts";
import {
  PROJECT_BRIEF_CLEARED_NOTE,
  projectBriefHash as hashProjectBrief,
  type ProjectBriefPreface,
  projectBriefPreface,
  readProjectBriefHash,
} from "../projectBriefPreface.ts";
import {
  isProviderPlanGateMessage,
  isProviderPlanGateReply,
} from "@threadlines/shared/providerPlan";
import {
  MANAGED_WORKTREE_INSTRUCTION,
  renderThreadContextSeed,
  withContextSeedPreamble,
} from "@threadlines/shared/contextSeed";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import { parseSessionKey } from "@threadlines/shared/threadParticipants";
import { countTextReplacementStats } from "@threadlines/shared/textReplacementStats";
import { randomUUIDv4 } from "@threadlines/shared/uuid";
import { sameSlashCommands, slashCommandAtStart } from "@threadlines/shared/slashCommands";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { ChildProcessSpawner } from "effect/process";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/schema";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { mergeTurnAttachments } from "../contextAttachments.ts";
import { ServerConfig } from "../../config.ts";
import {
  TokenUsageTelemetry,
  type TokenUsageConsentSnapshot,
} from "../../telemetry/TokenUsageTelemetry.ts";
import type { UsageLedgerEntry } from "../../usage/usageLedger.ts";
import {
  BROWSER_MCP_SERVER_NAME,
  mcpEndpointUrl,
  mcpCommandsEndpointUrl,
  mcpComputerEndpointUrl,
  mcpDeviceEndpointUrl,
  mcpPagesEndpointUrl,
  mcpRoomEndpointUrl,
} from "../../mcp/McpHttpServer.ts";
import { buildAgentPageInstructions, PAGES_MCP_SERVER_NAME } from "../../mcp/pageTools.ts";
import {
  buildCommandRequestInstructions,
  COMMANDS_MCP_SERVER_NAME,
} from "../../mcp/commandTools.ts";
import { COMPUTER_MCP_SERVER_NAME } from "../../mcp/computerTools.ts";
import { DEVICE_MCP_SERVER_NAME } from "../../mcp/deviceTools.ts";
import {
  DEFERRED_TOOL_CALL_NAME,
  DEFERRED_TOOL_HELP_NAME,
} from "../../mcp/deferredToolDispatch.ts";
import { buildGuideInstructions } from "../../mcp/guideTools.ts";
import { mcpElicitationBroker, mcpElicitationEndpointUrl } from "../../mcp/McpElicitationBroker.ts";
import { attachElicitationBridgeToStdioServer } from "./acpMcpElicitationProxy.ts";
import { type McpCredential, mcpSessionRegistry } from "../../mcp/McpSessionRegistry.ts";
import {
  ROOM_MCP_SERVER_NAME,
  roomEndpointGrant,
  roomSideKindOf,
} from "../../mcp/roomToolAccess.ts";
import { buildScheduleInstructions } from "../../mcp/scheduleTools.ts";
import { makeSuggestionPageReader } from "../promptSuggestionPages.ts";
import { ensurePageAssetsDir } from "../../pages/PageStore.ts";
import { withoutProjectNoteWriteInstruction } from "../../projectContext/projectNotesAccess.ts";
import { isLinkedWorktreeCheckout } from "../../vcs/CheckoutPresence.ts";
import { buildComputerInstructions } from "../computerInstructions.ts";
import { agentGitGuardLookup } from "../agentGitGuardLookup.ts";
import { buildDeviceInstructions } from "../deviceInstructions.ts";
import { FILE_LINK_INSTRUCTIONS } from "../fileLinkInstructions.ts";
import { PROGRESS_NOTE_INSTRUCTIONS } from "../progressNoteInstructions.ts";
import {
  buildPreviewPanelInstructions,
  type PreviewPanelProvider,
} from "../previewPanelInstructions.ts";
import { sessionEnvironment } from "../sessionEnvironment.ts";
import { driverAnswersOnTheSide } from "../sideAnswerDrivers.ts";
import {
  type ProviderAdapterError,
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
  steerRejectedError,
} from "../Errors.ts";
import { buildFileAttachmentNote } from "../fileAttachmentPrompt.ts";
import {
  inspectPromptSuggestion,
  PROMPT_SUGGESTION_MAX_CHARS_PER_MESSAGE,
  PROMPT_SUGGESTION_MAX_MESSAGES,
  type PromptSuggestionMessage,
} from "../promptSuggestions.ts";
import { type EventNdjsonLogger, makeEventNdjsonLogger } from "../Layers/EventNdjsonLogger.ts";
import type { ProviderAdapterShape } from "../Services/ProviderAdapter.ts";
import {
  acpAvailableDecisions,
  acpPermissionOptionId,
  isAcpAuthRequiredError,
  isAcpOverloadedError,
  isAcpQuotaExceededError,
  mapAcpToAdapterError,
} from "./AcpAdapterSupport.ts";
import { acpSessionApprovalGrantKey, isAcpSessionApprovalGranted } from "./AcpSessionApprovals.ts";
import {
  makeAcpAssistantItemEvent,
  makeAcpContentDeltaEvent,
  makeAcpPlanUpdatedEvent,
  makeAcpRequestOpenedEvent,
  makeAcpRequestResolvedEvent,
  makeAcpToolCallEvent,
} from "./AcpCoreRuntimeEvents.ts";
import { makeAcpNativeLoggers } from "./AcpNativeLogging.ts";
import type {
  AcpExtensionContext,
  AcpPermissionRequestMetadata,
  AcpPromptOutcomeWatch,
  AcpPromptFailure,
  AcpPromptPlanMode,
  AcpProviderDescriptor,
  AcpProviderSettings,
  AcpSubagents,
  AcpTurnOutcome,
} from "./AcpProviderDescriptor.ts";
import { type AcpAttachmentBudget, acpAttachmentContent } from "./AcpPromptAttachments.ts";
import { type AcpSubagentRoster, makeAcpSubagentRoster } from "./AcpSubagentRoster.ts";
import {
  applyAcpModelSelection,
  defaultResolveAcpModelId,
  makeAcpProviderRuntime,
} from "./AcpProviderRuntime.ts";
import { selectConfigOptionCurrentValue } from "./AcpProviderModels.ts";
import {
  type AcpPermissionRequest,
  type AcpToolCallReport,
  type AcpPlanUpdate,
  type AcpSessionMode,
  type AcpSessionModeState,
  type AcpToolCallState,
  acpTurnUsageTotals,
  addPromptUsage,
  describePermissionRequest,
  findModelConfigOption,
  mergeToolCallState,
  toolCallSubstance,
  parsePermissionRequest,
} from "./AcpRuntimeModel.ts";
import { THREADLINES_ACP_CLIENT_INFO } from "./acpClientInfo.ts";
import {
  type AcpPromptOutcomeRead,
  type AcpTurnCommand,
  type AcpTurnEnd,
  type AcpTurnEvent,
  type AcpTurnMachineState,
  type AcpTurnTimer,
  initialTurnMachineState,
  stepTurnMachine,
  workPending,
} from "./AcpTurnMachine.ts";
import { type AcpSessionRuntimeOptions, type AcpSessionRuntimeShape } from "./AcpSessionRuntime.ts";
import { windowsPathFromUrlPathname } from "./acpWindowsPaths.ts";

const encodeUnknownJsonStringExit = Schema.encodeUnknownExit(Schema.fromJsonString(Schema.Unknown));

const ACP_RESUME_VERSION = 1 as const;
/** A session's command list reaches the clients at most this often. */
const ACP_SESSION_COMMANDS_INTERVAL_MS = 5_000;
/**
 * How long a cancelled prompt may take to return. Past it the turn settles
 * as cancelled here and the process is recycled; the next turn resumes the
 * conversation in a fresh one.
 */
const ACP_CANCEL_DEADLINE = Duration.seconds(15);
/** How long a steer waits to be written to the agent before failing so Stop is never blocked. */
const ACP_STEER_DELIVERY_TIMEOUT = Duration.seconds(15);
/** How long Stop waits for a message already on its way into the turn. */
const ACP_STEER_WRITE_GRACE = Duration.seconds(1);
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
/** How long a revert lets the agent stop its work before its session ends. */
const ACP_REVERT_WIND_DOWN = Duration.seconds(3);
/**
 * An agent's own turn (see `agentTurns`) that has gone this long without
 * output is closed here, in case its end notice never comes. Long: a command
 * running inside the turn reports nothing until it changes or ends.
 */
const ACP_AGENT_TURN_QUIET_LIMIT = Duration.minutes(15);
const ACP_AGENT_TURN_QUIET_CHECK = Duration.seconds(30);
/**
 * A held turn ends this long after the agent's last word once nothing holds
 * it: another wake can follow straight after a reply.
 */
const ACP_HELD_TURN_SETTLE = Duration.seconds(2);
/** A reply the agent started by itself whose closing `usage_update` never comes ends after this. */
const ACP_HELD_REPLY_QUIET_LIMIT = Duration.minutes(2);
/** How long reading a prompt's real outcome (`turnMachine.outcome`) may take. */
const ACP_OUTCOME_CHECK_TIMEOUT = Duration.seconds(10);
/**
 * How long noting where the agent's records stand may hold a prompt back
 * (`turnMachine.outcome.watch`): past it the prompt goes with no baseline,
 * and its outcome is its own answer. The one sender waits on it.
 */
const ACP_OUTCOME_WATCH_TIMEOUT = Duration.seconds(2);
/**
 * How long after a cancel its notice is still expected (and dropped). An
 * agent that never sends one must not cost a real reply in those words later.
 */
const ACP_NOTICE_EXPIRY = Duration.seconds(30);
/** How often a stop that waits on subagents reads their records again. */
const ACP_STOP_CHECK_INTERVAL = Duration.seconds(1);
/**
 * How long stopping a machine session waits for its event reader to get
 * through what is already queued (answers, their usage, the turn's end).
 * The reader never waits on I/O, so this is only a guard against a bug.
 */
const ACP_STOP_DRAIN_LIMIT = Duration.seconds(5);
/**
 * The most turns a resume cursor remembers the agent's prompt positions for
 * (see `conversationHistory`); a revert further back trims Threadlines' turn
 * list only.
 */
const ACP_HISTORY_CURSOR_LIMIT = 200;

/**
 * Added ahead of current project instructions in session-level system prompt
 * append when resuming a legacy conversation whose Turn 1 user message still
 * contains an earlier project brief/notes preface with a different hash.
 */
export const PROJECT_BRIEF_SUPERSEDED_NOTE =
  "Ignore any project brief or project notes given in earlier user messages of this conversation; the current project instructions below supersede them.";

/**
 * Standing instructions appended through an ACP agent's session-level system
 * prompt extension (`AcpProviderDescriptor.systemPromptAppend`), keeping the
 * shared Threadlines prefix first and the project's brief last.
 */
export function buildAcpSystemPromptAppend(input: {
  readonly lockdown: boolean;
  readonly previewPanelProvider?: PreviewPanelProvider;
  readonly mcpToolPrefix?: (serverName: string) => string;
  readonly browserAttached: boolean;
  readonly pageAssetsDir?: string;
  readonly commandRequests: boolean;
  readonly deviceTools: boolean;
  readonly computerTools?: boolean;
  readonly scheduleTools: boolean;
  readonly guide: boolean;
  /** True when the room endpoint only exposes `app_guide` (no deferred room tools). */
  readonly roomGuideOnly?: boolean;
  /** True when deferred room and pages tools live behind per-endpoint `tool_help` and `tool_call`. */
  readonly compactDeferredTools?: boolean;
  readonly managedWorktree: boolean;
  readonly projectInstructions?: string;
  /** Hash of a project brief/notes preface sitting in Turn 1 of a resumed legacy session. */
  readonly legacyProjectBriefHash?: string;
}): string {
  const prefixFor = (serverName: string) =>
    input.mcpToolPrefix ? input.mcpToolPrefix(serverName) : `mcp__${serverName}__`;
  const compactDeferredTools = input.compactDeferredTools === true;
  const compactRoomTools = compactDeferredTools && input.roomGuideOnly !== true;
  const hasProjectInstructions =
    input.projectInstructions !== undefined && input.projectInstructions.length > 0;
  const projectInstructionsSection: ReadonlyArray<string> =
    input.legacyProjectBriefHash === undefined
      ? hasProjectInstructions
        ? [input.projectInstructions]
        : []
      : !hasProjectInstructions
        ? [PROJECT_BRIEF_CLEARED_NOTE]
        : hashProjectBrief(input.projectInstructions) === input.legacyProjectBriefHash
          ? [input.projectInstructions]
          : [`${PROJECT_BRIEF_SUPERSEDED_NOTE}\n\n${input.projectInstructions}`];
  const roomPrefix = prefixFor(ROOM_MCP_SERVER_NAME);
  const compactRoomDispatchSection: ReadonlyArray<string> =
    compactRoomTools && (input.guide || input.scheduleTools)
      ? [
          `<threadlines_room_tools>\nOn-demand Threadlines workspace tools (project notes such as \`project_note_read\` and \`project_note_write\`, child threads${input.scheduleTools ? ", schedules" : ""}, settings changes, and room coordination) are available through \`${roomPrefix}${DEFERRED_TOOL_HELP_NAME}\` and \`${roomPrefix}${DEFERRED_TOOL_CALL_NAME}\`. Call \`${roomPrefix}${DEFERRED_TOOL_HELP_NAME}\` with the tool name before \`${roomPrefix}${DEFERRED_TOOL_CALL_NAME}\`.\n</threadlines_room_tools>`,
        ]
      : [];
  const parts = input.lockdown
    ? [FILE_LINK_INSTRUCTIONS]
    : [
        ...(input.browserAttached && input.previewPanelProvider !== undefined
          ? [
              buildPreviewPanelInstructions(
                input.previewPanelProvider,
                prefixFor(BROWSER_MCP_SERVER_NAME),
              ),
            ]
          : []),
        ...(input.pageAssetsDir !== undefined
          ? [
              buildAgentPageInstructions({
                assetsDir: input.pageAssetsDir,
                toolPrefix: prefixFor(PAGES_MCP_SERVER_NAME),
                ...(compactDeferredTools ? { compactDeferredTools: true } : {}),
              }),
            ]
          : []),
        ...(input.commandRequests
          ? [
              buildCommandRequestInstructions({
                toolPrefix: prefixFor(COMMANDS_MCP_SERVER_NAME),
              }),
            ]
          : []),
        ...(input.deviceTools ? [buildDeviceInstructions(prefixFor(DEVICE_MCP_SERVER_NAME))] : []),
        ...(input.computerTools
          ? [buildComputerInstructions(prefixFor(COMPUTER_MCP_SERVER_NAME))]
          : []),
        ...(input.scheduleTools
          ? [
              buildScheduleInstructions({
                toolPrefix: roomPrefix,
                ...(compactRoomTools ? { compactDeferredTools: true } : {}),
              }),
            ]
          : []),
        ...(input.guide
          ? [
              buildGuideInstructions({
                toolPrefix: roomPrefix,
                ...(compactRoomTools ? { compactDeferredTools: true } : {}),
              }),
            ]
          : []),
        ...compactRoomDispatchSection,
        PROGRESS_NOTE_INSTRUCTIONS,
        FILE_LINK_INSTRUCTIONS,
        ...(input.managedWorktree ? [MANAGED_WORKTREE_INSTRUCTION] : []),
        ...projectInstructionsSection,
      ];
  return parts.filter((part) => part.length > 0).join("\n\n");
}
function isPlainJsonObject(value: unknown): value is Readonly<Record<string, Schema.Json>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeSessionMeta(
  base: Readonly<Record<string, Schema.Json>> | undefined,
  extra: Readonly<Record<string, Schema.Json>> | undefined,
): Readonly<Record<string, Schema.Json>> | undefined {
  if (base === undefined) return extra;
  if (extra === undefined) return base;
  const merged: Record<string, Schema.Json> = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const existing = merged[key];
    merged[key] =
      isPlainJsonObject(existing) && isPlainJsonObject(value)
        ? (mergeSessionMeta(existing, value) as Schema.Json)
        : value;
  }
  return merged;
}

function initialCompactDeferredMcpTools<Settings extends AcpProviderSettings>(
  descriptor: AcpProviderDescriptor<Settings>,
  lockdown: "side-answer" | "side-review" | undefined,
): boolean {
  if (lockdown !== undefined) return false;
  return (
    descriptor.compactDeferredMcpTools === true ||
    typeof descriptor.compactDeferredMcpTools === "function"
  );
}

function resolveCompactDeferredMcpTools<Settings extends AcpProviderSettings>(
  descriptor: AcpProviderDescriptor<Settings>,
  initializeResult: EffectAcpSchema.InitializeResponse,
  lockdown: "side-answer" | "side-review" | undefined,
): boolean {
  if (lockdown !== undefined) return false;
  if (typeof descriptor.compactDeferredMcpTools === "function") {
    return descriptor.compactDeferredMcpTools(initializeResult);
  }
  return descriptor.compactDeferredMcpTools === true;
}

/** How long asking the agent where a prompt landed may take before it goes unanswered. */
const ACP_HISTORY_POSITION_TIMEOUT = Duration.seconds(5);
const ACP_PLAN_MODE_ALIASES = ["plan", "architect"];
const ACP_IMPLEMENT_MODE_ALIASES = ["code", "agent", "default", "chat", "implement"];
const ACP_APPROVAL_MODE_ALIASES = ["ask"];

export type AcpAdapterShape = ProviderAdapterShape<ProviderAdapterError>;

export interface AcpAdapterOptions<Settings extends AcpProviderSettings> {
  readonly environment?: NodeJS.ProcessEnv;
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
  /** Selections are honored when `modelSelection.instanceId` matches this value. */
  readonly instanceId?: ProviderInstanceId;
  /** Public registry id for community agents, for anonymous token telemetry only. */
  readonly communityAgentId?: string | undefined;
  /**
   * Optional per-session settings resolver. Production binds settings to the
   * instance scope (the hydration layer rebuilds the adapter on config
   * change); tests that swap `binaryPath` mid-suite pass a live resolver.
   */
  readonly resolveSettings?: Effect.Effect<Settings>;
  /**
   * Writes down a finished turn's usage for the Usage page (the usage
   * ledger), for agents that keep no usage of their own on disk. Never fails.
   */
  readonly recordTurnUsage?: (entry: UsageLedgerEntry) => Effect.Effect<void>;
  readonly onQuotaStatus?: (snapshot: EffectAcpSchema.QuotaStatusResponse) => Effect.Effect<void>;
  /**
   * For `agentCommands` descriptors: a session's own command list changed
   * (`undefined`: the session ended). The driver puts it on the provider
   * status (`ServerProvider.sessionCommands`). Never fails.
   */
  readonly onSessionCommands?: (
    sessionKey: ThreadId,
    commands: ReadonlyArray<ServerProviderSlashCommand> | undefined,
  ) => Effect.Effect<void>;
  /** The skills the provider status lists, by name: a typed `/name` runs one. */
  readonly skillNames?: Effect.Effect<ReadonlySet<string>>;
  /** Native-only providers can turn off ACP updates without a fallback sampler. */
  readonly nativeSuggestionsEnabled?: Effect.Effect<boolean>;
  /**
   * Optional next-message prompt suggestion sampler (gray composer hint, taken
   * with Tab). Run asynchronously after completed user-originated turns, never
   * in side/lockdown sessions, and cancelled whenever a new turn or stop begins.
   */
  readonly promptSuggestions?: {
    /**
     * Whether native ACP `prompt_suggestions_update` notifications are enabled
     * for this provider (e.g. Antigravity's settings switch). Defaults to true
     * when omitted.
     */
    readonly nativeEnabled?: Effect.Effect<boolean>;
    readonly shouldSuggest: (model: string | undefined) => Effect.Effect<boolean>;
    readonly hasEmptyComposer?: (threadId: ThreadId, turnId: TurnId) => boolean;
    readonly sample: (input: {
      readonly retryIf: Effect.Effect<boolean>;
      readonly cwd: string;
      readonly model: string | undefined;
      readonly messages: ReadonlyArray<PromptSuggestionMessage>;
    }) => Effect.Effect<string | undefined>;
    /** Closes any warm suggestion process owned by this provider instance. */
    readonly close?: Effect.Effect<void>;
  };
  /**
   * Optional gate held by every running session and standby process of this
   * adapter. Closing it stops new sessions and standby warm-ups while an
   * instance-level auth or workspace switch runs.
   */
  readonly launchGate?: LaunchGate;
  /** Tests only: holds the turn machine's driver up at its seams (`AcpTurnMachineSeam`). */
  readonly turnMachineSeams?: (seam: AcpTurnMachineSeam) => Effect.Effect<void>;
}

interface PendingApproval {
  readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
  readonly kind: string | "unknown";
  /** Re-checks if a client-side session grant added by another approval covers this pending card. */
  readonly grantIfCovered?: () => Effect.Effect<void>;
}

interface PendingUserInput {
  readonly answers: Deferred.Deferred<ProviderUserInputAnswers>;
  readonly elicitation?: McpElicitation;
}

/**
 * Threadlines MCP servers pre-approved in Supervised mode, matching Claude and
 * Codex (`ClaudeAdapter.ts` `allowedTools`, `codexAppServerArgs.ts`
 * `default_tools_approval_mode="approve"`). `threadlines_browser` stays out so
 * browser actions still ask for approval in Supervised mode.
 */
const PREAPPROVED_THREADLINES_MCP_SERVERS: ReadonlySet<string> = new Set([
  ROOM_MCP_SERVER_NAME,
  PAGES_MCP_SERVER_NAME,
  COMMANDS_MCP_SERVER_NAME,
  DEVICE_MCP_SERVER_NAME,
  COMPUTER_MCP_SERVER_NAME,
]);

interface AcpSessionContext {
  readonly threadId: ThreadId;
  /** Done once a stop has closed the session's process scope (`whenStopped`). */
  readonly closed: Deferred.Deferred<void>;
  /** Extensions generation when this runtime started (`noteExtensionsChanged`). */
  readonly extensionsGeneration: number;
  session: ProviderSession;
  /** A room's side runtime: read-only, every request declined, its mode never changed. */
  readonly lockdown: "side-answer" | "side-review" | undefined;
  readonly scope: Scope.Closeable;
  readonly acp: AcpSessionRuntimeShape;
  notificationFiber: Fiber.Fiber<void, never> | undefined;
  /** The in-flight `session/prompt`; ACP runs one prompt per session at a time. */
  promptFiber: Fiber.Fiber<void, never> | undefined;
  readonly pendingApprovals: Map<ApprovalRequestId, PendingApproval>;
  readonly pendingUserInputs: Map<ApprovalRequestId, PendingUserInput>;
  readonly turns: Array<{ id: TurnId; items: Array<unknown> }>;
  /** This session's turns in order, for the agent's own rewind and fork. */
  history: Array<AcpHistoryEntry>;
  lastPlanFingerprint: string | undefined;
  activeTurnId: TurnId | undefined;
  /** Head of the current turn's assistant text, kept for plan-gate detection. */
  activeTurnText: string;
  /** Tail of the current turn's assistant text, kept for prompt suggestions. */
  activeTurnReplyTail: string;
  /** Tail of the current turn's assistant text, kept for goal completion/cancel markers. */
  activeTurnGoalTail: string;
  /** Provider-owned goal state for descriptors with `threadGoals`. */
  goal: RuntimeThreadGoalSnapshot | null;
  /** Pending waiter resolved when an extension reports a goal update or clear. */
  goalWaiter: Deferred.Deferred<RuntimeThreadGoalSnapshot | null> | undefined;
  /** Cumulative tokens observed across turns while a goal is active. */
  goalTokensTotal: number;
  /** True while running a short silent goal control prompt (`/goal pause`, `/goal clear`). */
  suppressControlTurnOutput: boolean;
  /** Captured text emitted during a suppressed control prompt. */
  activeControlReplyText: string;
  /** Rolling recent user and assistant messages, for isolated prompt suggestions. */
  readonly recentMessages: Array<PromptSuggestionMessage & { readonly turnId?: TurnId }>;
  /** Whether prompt suggestions are allowed for this session (not lockdown and not suppressed). */
  readonly promptSuggestionsAllowed: boolean;
  /** Whether the currently running turn qualifies for a follow-up prompt suggestion. */
  activeTurnSuggestNextMessage: boolean;
  /**
   * Suggestion eligibility carried forward from the session's last user-facing
   * turn to agent-started wake-up continuations. Cleared on plan/automated turns,
   * explicit interrupts, rollbacks, and silent goal control prompts.
   */
  continuationSuggestion:
    | {
        readonly ready?: Effect.Effect<boolean> | undefined;
      }
    | undefined;
  /** Native ACP `prompt_suggestions_update` buffered while a turn is still active. */
  pendingNativeSuggestion:
    | {
        readonly turnId: TurnId;
        readonly generation: number;
        readonly suggestion: string | null;
        readonly rawPayload: unknown;
      }
    | undefined;
  /** Last completed user-facing turn eligible for async native or fallback prompt suggestions. */
  lastSuggestionTarget:
    | {
        readonly turnId: TurnId;
        readonly generation: number;
        readonly model: string | undefined;
        readonly ready: Effect.Effect<boolean>;
        emittedSuggestion: boolean;
        nativeReceived: boolean;
      }
    | undefined;
  /** In-flight prompt suggestion fiber for the last completed turn. */
  suggestionFiber: Fiber.Fiber<void, never> | undefined;
  /** Incremented on every turn start, interrupt, or stop so stale suggestions drop. */
  suggestionGeneration: number;
  /** Last provider status this turn (fx rate-limit retries etc.), for failure detail. */
  lastProviderStatus: string | undefined;
  /** Last context fill reported, so repeated identical `usage_update`s stay quiet. */
  lastContextUsageKey: string | undefined;
  /** True once this ACP session has emitted a live compaction update. */
  observedCompaction: boolean;
  /** In-flight ACP compactions, keyed by ACP `compactionId`. */
  readonly activeCompactions: Map<
    string,
    {
      readonly itemId: RuntimeItemId;
      readonly turnId: TurnId | undefined;
    }
  >;
  /** All seen ACP compaction identities (bounded), so post-completion patches update in place. */
  readonly compactionRecords: Map<
    string,
    {
      readonly itemId: RuntimeItemId;
      readonly turnId: TurnId | undefined;
    }
  >;
  /** The agent's session id, as its usage is recorded under. */
  readonly acpSessionId: string;
  /** Attached Threadlines MCP servers pre-approved without asking (room, pages, commands, device). */
  readonly preapprovedMcpServers: ReadonlySet<string>;
  /** Client-side session approval grants remembered in memory (`descriptor.clientSessionApprovals`). */
  readonly sessionApprovalGrants: Set<string>;
  /** Interaction mode of the active prompt (`plan` disables client-side session approval auto-grants). */
  activeInteractionMode: ProviderInteractionMode | undefined;
  /** True between a speculative early start and the first user sendTurn; suppresses auto-approvals. */
  awaitingFirstTurn: boolean;
  /** Model options from `startSession` deferred until the first user turn (`deferEarlyStartConfig`). */
  deferredStartModelOptions: ReadonlyArray<ProviderOptionSelection> | undefined;
  /** Last default turn mode sent via `descriptor.sessionModeForTurn` (skips repeat no-op RPCs). */
  lastDefaultTurnModeId: string | undefined;
  /** What the agent's `initialize` answer says it reads in a prompt. */
  readonly promptCapabilities: EffectAcpSchema.PromptCapabilities | null | undefined;
  /** The agent's full `initialize` response (used for version-gated prompt behavior). */
  readonly initializeResult: EffectAcpSchema.InitializeResponse;
  /** The subagents this session's tool calls launched (`subagents`), as the thread shows them. */
  readonly subagentRoster: AcpSubagentRoster | undefined;
  /**
   * The session's running cost at the last turn boundary, when it is known
   * exactly: zero for a session opened here, or a report between turns. A turn
   * that ends without a report leaves it unknown, since later totals include
   * a turn whose cost was estimated instead.
   */
  costBaselineUsd: number | undefined;
  /** The running cost the agent last reported. */
  latestCostUsd: number | undefined;
  /** A prompt is open whose cost isn't settled yet; reports outside one mark the boundary. */
  costTurnOpen: boolean;
  /** The agent reported its running cost during the open turn. */
  costReportedThisTurn: boolean;
  /** The thought being streamed; closes when reply text, a tool call, or the turn end arrives. */
  activeReasoning: { readonly itemId: string; readonly turnId: TurnId; text: string } | undefined;
  /** The session cwd and its real path: agents report real paths (macOS `/private/tmp`). */
  readonly cwdRoots: ReadonlyArray<string>;
  /** Folders besides the checkout a review can read. */
  readonly reviewReadRoots: ReadonlyArray<string>;
  /** Canonical working directory resolved at session start, preserved on cursor refreshes. */
  readonly canonicalCwd: string;
  /** The plan the agent wrote this turn (prompt-command plan mode). */
  planMarkdown: string | undefined;
  /** Earlier conversation for an agent that starts without it, sent with the first turn. */
  pendingContextPreamble: string | undefined;
  /** The project's brief for the next turn, and the hash the conversation then holds (projectBriefPreface). */
  projectBrief: ProjectBriefPreface;
  /** The brief's hash this conversation holds, kept in the resume cursor. */
  projectBriefHash: string | undefined;
  /**
   * The turn whose prompt last carried the brief, and the hash held before
   * it: a prompt the agent refused, or one a revert removed, queues it again.
   */
  projectBriefCarrier:
    | {
        readonly turnId: TurnId;
        readonly preface: ProjectBriefPreface;
        readonly hashBefore: string | undefined;
      }
    | undefined;
  /** Held while a turn starts, so concurrent sends queue instead of racing. */
  readonly turnStartLock: Semaphore.Semaphore;
  /** The active turn is one the agent started itself; settled when it ends. */
  agentTurn:
    | {
        readonly turnId: TurnId;
        readonly ended: Deferred.Deferred<void>;
        suggestNextMessage: boolean;
        suggestionReady?: Effect.Effect<boolean> | undefined;
        readonly suggestionGeneration: number;
      }
    | undefined;
  /** When the agent's own turn last produced anything (ms since epoch). */
  agentTurnLastActivityMs: number;
  /**
   * The agent's own turn as far as the reader has read: begun (its id chosen
   * then, `after` the prompt open at that point) and not yet ended, though the
   * event fiber may not have opened it.
   */
  agentTurnAhead:
    | { readonly turnId: TurnId; readonly after: AcpSessionContext["openPrompt"] }
    | undefined;
  /**
   * The agent's own turn starts (by id) and ends the reader has read and the
   * event fiber has not reached yet, oldest first: output just ahead of a
   * start notice opens that turn.
   */
  readonly queuedAgentTurns: Array<TurnId | "end">;
  /** The turn each running tool call started in, for updates that land after it. */
  readonly toolCallTurns: Map<string, TurnId>;
  /** How the agent said the running prompt ended, from its own notice. */
  promptOutcome: AcpTurnOutcome | undefined;
  /**
   * The prompt whose turn is open. `drained` once the reader is past its
   * last output (the agent began a turn of its own after it), `closed` once
   * its turn has closed.
   */
  openPrompt:
    | {
        readonly turnId: TurnId;
        readonly drained: Deferred.Deferred<void>;
        readonly closed: Deferred.Deferred<void>;
        suggestNextMessage: boolean;
        suggestionReady?: Effect.Effect<boolean> | undefined;
        /** The messages sent into this turn as prompts of their own (`descriptor.steerByPrompt`). */
        readonly steers?: AcpPromptSteers;
      }
    | undefined;
  /** The newest position the agent has listed, so a later prompt is placed after it. */
  newestPosition: number | undefined;
  /** The turn machine and what its commands need (`descriptor.turnMachine`). */
  readonly machine: AcpMachineSession | undefined;
  stopped: boolean;
}

interface AcpPromptSteers {
  /** Set once the prompt they steer is written: none may reach the agent ahead of it. */
  readonly promptSent: Deferred.Deferred<void>;
  /** Sent and not settled, oldest first. */
  readonly waiting: Array<{
    readonly content: ReadonlyArray<EffectAcpSchema.ContentBlock>;
    readonly answer: Deferred.Deferred<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
    readonly resent: boolean;
  }>;
  /** False once the turn is settling: a later message waits for the next one. */
  open: boolean;
  /** Stop was pressed: nothing more is sent. */
  stopped: boolean;
  /** Held while one is on its way out, so Stop's cancel never gets ahead of it. */
  readonly writing: Semaphore.Semaphore;
  /** What the replies so far used, for a turn that fails after one of them. */
  usage: EffectAcpSchema.Usage | null | undefined;
}

type AcpTurnCompletedPayload = Extract<ProviderRuntimeEvent, { type: "turn.completed" }>["payload"];

/** A failed turn's completion, from how the agent's own words say it failed. */
function failedTurnPayload(
  failure: AcpPromptFailure,
  stopReason: string | null,
): AcpTurnCompletedPayload {
  return {
    state: "failed",
    stopReason,
    errorMessage: failure.errorMessage,
    ...withFailureCategory(failure.failureCategory),
    ...(failure.usageLimit !== undefined ? { usageLimit: failure.usageLimit } : {}),
  };
}

type AcpMachineEvent = AcpTurnEvent<AcpTurnCompletedPayload>;
type AcpMachineCommand = AcpTurnCommand<AcpTurnCompletedPayload>;

/** What a send or a steer hears back from the turn machine. */
type AcpMachineReply =
  | { readonly accepted: TurnId }
  | { readonly rejected: "no-active-turn" | "turn-finishing" };

/** A prompt a send or a steer asked for, until the machine sends it. */
interface AcpMachinePrompt {
  readonly parts: ReadonlyArray<EffectAcpSchema.ContentBlock>;
  /** A send's: the mode and model its turn applies before the prompt goes out. */
  readonly configure: Effect.Effect<void, ProviderAdapterError> | undefined;
  readonly model: string | undefined;
  readonly resolvedModel: string | undefined;
  /** The context preamble this prompt carries; back to the session if it never goes out. */
  readonly preamble: string | undefined;
  /** A send's or a steer's: hears whether its prompt was written to the agent (`reportDelivery`). */
  readonly delivered: Deferred.Deferred<boolean> | undefined;
}

/** A prompt the machine sent, with what its answer is read against. */
interface AcpMachinePromptSent extends AcpMachinePrompt {
  readonly turnId: TurnId;
  /** Its place in the turn: 1 for the turn's first, then each steer's. */
  readonly index: number;
  /** Live telemetry consent snapshot taken when this prompt was dispatched. */
  readonly consentSnapshot: TokenUsageConsentSnapshot;
  /** Set by the prompt's fiber before it reports the prompt sent, or answered. */
  watch: AcpPromptOutcomeWatch | undefined;
  exit: Exit.Exit<EffectAcpSchema.PromptResponse, unknown> | undefined;
}

/**
 * A session on the turn machine: the machine's state, which only the event
 * reader steps, and the data its commands carry out (the prompts sends and
 * steers asked for, the turns' models, the armed timers).
 */
interface AcpMachineSession {
  state: AcpTurnMachineState<AcpTurnCompletedPayload>;
  /** Sends and steers waiting on the machine, by id. */
  readonly callers: Map<
    string,
    {
      readonly prompt: AcpMachinePrompt;
      readonly messageId?: string;
      readonly userMessageText?: string;
      readonly suggestNextMessage?: boolean;
      readonly suggestionReady?: Effect.Effect<boolean> | undefined;
      readonly planMode: AcpPromptPlanMode | undefined;
      readonly reply: Deferred.Deferred<AcpMachineReply>;
    }
  >;
  readonly prompts: Map<number, AcpMachinePromptSent>;
  /** Outcome watch kept past prompt deletion so a held turn can re-check after a wake-up reply. */
  readonly watches: Map<
    number,
    {
      readonly watch: AcpPromptOutcomeWatch | undefined;
      readonly stopReason: EffectAcpSchema.StopReason;
      readonly fallback: AcpTurnCompletedPayload;
    }
  >;
  readonly turns: Map<
    string,
    {
      readonly model: string | undefined;
      readonly resolvedModel: string | undefined;
      readonly planMode: AcpPromptPlanMode | undefined;
      /** Set when the turn's opening prompt failed before being written to the agent. */
      setupFailed?: Cause.Cause<unknown>;
      suggestNextMessage: boolean;
      suggestionReady?: Effect.Effect<boolean> | undefined;
      readonly suggestionGeneration: number;
    }
  >;
  readonly timers: Map<AcpTurnTimer, Fiber.Fiber<void, never>>;
  /** When the agent last did anything: quiet timers count from here. */
  lastActivityMs: number;
  /**
   * The prompts the machine sent, in its order: one sender takes them, so
   * each (its turn's mode and model setup first) reaches the agent after
   * every prompt the machine sent before it.
   */
  readonly outbox: Queue.Queue<number>;
  /** Interrupted on session stop before draining `sessionStopping` so no late write slips through. */
  senderFiber?: Fiber.Fiber<void, never>;
}

/**
 * Where a test can hold the turn machine's driver up to force an ordering
 * (`AcpAdapterOptions.turnMachineSeams`). Each runs where it says and may
 * wait; nothing in production sets one.
 */
export type AcpTurnMachineSeam =
  /** On the event reader: a step's state is committed, its commands not yet run. */
  | {
      readonly point: "stepCommitted";
      readonly event: AcpTurnEvent<unknown>["type"];
      readonly commands: ReadonlyArray<AcpTurnCommand<unknown>["type"]>;
      /** Prompt records the driver still holds as the step begins. */
      readonly promptsHeld: number;
    }
  /** On the prompt sender: before a prompt's mode and model setup returns. */
  | { readonly point: "promptSetup"; readonly prompt: number }
  /** On the wire reader: a prompt's answer is read, not yet queued for the event reader. */
  | { readonly point: "answerRead"; readonly prompt: number }
  /** Off the reader: during a prompt's outcome check. */
  | { readonly point: "outcomeRead"; readonly prompt: number }
  /** Stopping a session: everything is settled, its process scope not yet closed. */
  | { readonly point: "processTeardown" }
  /** Off the reader: the child records are read, the reading not yet posted. */
  | { readonly point: "childrenRead"; readonly generation: number };

/** A turn's end payload as the machine reads it. */
function turnPayloadState(payload: AcpTurnCompletedPayload): "completed" | "failed" | "cancelled" {
  return payload.state === "completed" || payload.state === "failed" ? payload.state : "cancelled";
}

/** No tokens: a usage line that carries only a cost. */
const EMPTY_USAGE_TOTALS: UsageTokenTotals = {
  uncachedInputTokens: 0,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
};

/** Plan-gate replies are one short sentence; more text than this is content. */
const PLAN_GATE_SCAN_MAX_CHARS = 500;

function encodeJsonStringForDiagnostics(input: unknown): string | undefined {
  const result = encodeUnknownJsonStringExit(input);
  return Exit.isSuccess(result) ? result.value : undefined;
}

function settlePendingApprovalsAsCancelled(
  pendingApprovals: ReadonlyMap<ApprovalRequestId, PendingApproval>,
): Effect.Effect<void> {
  return Effect.forEach(
    Array.from(pendingApprovals.values()),
    (pending) => Deferred.succeed(pending.decision, "cancel").pipe(Effect.ignore),
    { discard: true },
  );
}

function settlePendingUserInputsAsEmptyAnswers(
  pendingUserInputs: ReadonlyMap<ApprovalRequestId, PendingUserInput>,
): Effect.Effect<void> {
  return Effect.forEach(
    Array.from(pendingUserInputs.values()),
    (pending) => Deferred.succeed(pending.answers, {}).pipe(Effect.ignore),
    { discard: true },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type AcpRawRequest = (
  method: string,
  payload: unknown,
) => Effect.Effect<unknown, EffectAcpErrors.AcpError>;

/**
 * One Threadlines turn on a session, and where its prompt sits in the
 * agent's own history once the agent has said (see `conversationHistory`).
 */
interface AcpHistoryEntry {
  readonly turnId: string;
  /** The user message the turn sent. */
  readonly messageId?: string;
  /** A turn the agent started itself: it sent no prompt, so it has no position. */
  readonly agentTurn?: true;
  position?: number;
}

function parseHistoryEntry(raw: unknown): AcpHistoryEntry | undefined {
  if (!isRecord(raw) || typeof raw.turnId !== "string" || !raw.turnId) return undefined;
  return {
    turnId: raw.turnId,
    ...(typeof raw.messageId === "string" && raw.messageId ? { messageId: raw.messageId } : {}),
    ...(raw.agentTurn === true ? { agentTurn: true as const } : {}),
    ...(typeof raw.position === "number" && Number.isInteger(raw.position) && raw.position >= 0
      ? { position: raw.position }
      : {}),
  };
}

export function parseAcpResumeCursor(raw: unknown):
  | {
      sessionId: string;
      history: ReadonlyArray<AcpHistoryEntry>;
      newestPosition: number | undefined;
      projectBriefHash: string | undefined;
      cwd: string | undefined;
    }
  | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.schemaVersion !== ACP_RESUME_VERSION) return undefined;
  if (typeof raw.sessionId !== "string" || !raw.sessionId.trim()) return undefined;
  const history = Array.isArray(raw.history)
    ? raw.history.flatMap((entry) => parseHistoryEntry(entry) ?? [])
    : [];
  const newest = raw.newestPosition;
  const cwd = typeof raw.cwd === "string" && raw.cwd.trim().length > 0 ? raw.cwd.trim() : undefined;
  return {
    sessionId: raw.sessionId.trim(),
    history,
    newestPosition:
      typeof newest === "number" && Number.isInteger(newest) && newest >= 0 ? newest : undefined,
    projectBriefHash: readProjectBriefHash(raw),
    cwd,
  };
}

function makeAcpResumeCursor(
  sessionId: string,
  history: ReadonlyArray<AcpHistoryEntry>,
  newestPosition: number | undefined,
  projectBriefHash: string | undefined,
  cwd?: string,
) {
  const normalizedCwd = cwd?.trim();
  return {
    schemaVersion: ACP_RESUME_VERSION,
    sessionId,
    ...(history.length > 0
      ? { history: history.slice(-ACP_HISTORY_CURSOR_LIMIT).map((entry) => ({ ...entry })) }
      : {}),
    ...(newestPosition !== undefined ? { newestPosition } : {}),
    ...(projectBriefHash !== undefined ? { projectBriefHash } : {}),
    ...(normalizedCwd ? { cwd: normalizedCwd } : {}),
  };
}

/**
 * Where a fork's copy of the source conversation is rewound to, by the
 * boundary the fork asks for: before a turn (its prompt and what came after
 * go), or through one (the next prompt after it and what follows go).
 * `undefined` keeps the whole copy; `"unknown"` when the source's positions
 * don't cover the boundary, and the fork can't be made exactly.
 */
function forkRewindPosition(
  history: ReadonlyArray<AcpHistoryEntry> | undefined,
  boundary: {
    readonly beforeTurnId?: string | undefined;
    readonly lastTurnId?: string | undefined;
  },
): number | undefined | "unknown" {
  if (boundary.beforeTurnId === undefined && boundary.lastTurnId === undefined) return undefined;
  if (history === undefined) return "unknown";
  if (boundary.beforeTurnId !== undefined) {
    return history.find((entry) => entry.turnId === boundary.beforeTurnId)?.position ?? "unknown";
  }
  const index = history.findIndex((entry) => entry.turnId === boundary.lastTurnId);
  if (index < 0) return "unknown";
  const next = history[index + 1];
  if (next === undefined) return undefined;
  // The agent's own turn right after it has no prompt to rewind to: the copy
  // would keep it, beyond the fork's boundary.
  if (next.agentTurn === true) return "unknown";
  return next.position ?? "unknown";
}

function normalizeModeSearchText(mode: AcpSessionMode): string {
  return [mode.id, mode.name, mode.description]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join(" ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function findModeByAliases(
  modes: ReadonlyArray<AcpSessionMode>,
  aliases: ReadonlyArray<string>,
): AcpSessionMode | undefined {
  const normalizedAliases = aliases.map((alias) => alias.toLowerCase());
  for (const alias of normalizedAliases) {
    const exact = modes.find(
      (mode) => mode.id.toLowerCase() === alias || mode.name.toLowerCase() === alias,
    );
    if (exact) {
      return exact;
    }
  }
  for (const alias of normalizedAliases) {
    const partial = modes.find((mode) => normalizeModeSearchText(mode).includes(alias));
    if (partial) {
      return partial;
    }
  }
  return undefined;
}

function isPlanMode(mode: AcpSessionMode): boolean {
  return findModeByAliases([mode], ACP_PLAN_MODE_ALIASES) !== undefined;
}

/**
 * Picks the ACP session mode for the requested interaction/runtime mode.
 * Exported for tests; agents name their modes differently, so matching is
 * alias-based with a "first non-plan mode" fallback.
 */
export function resolveRequestedAcpModeId(input: {
  readonly interactionMode: ProviderInteractionMode | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly modeState: AcpSessionModeState | undefined;
}): string | undefined {
  const modeState = input.modeState;
  if (!modeState) {
    return undefined;
  }

  if (input.interactionMode === "plan") {
    return findModeByAliases(modeState.availableModes, ACP_PLAN_MODE_ALIASES)?.id;
  }

  if (input.runtimeMode === "approval-required") {
    return (
      findModeByAliases(modeState.availableModes, ACP_APPROVAL_MODE_ALIASES)?.id ??
      findModeByAliases(modeState.availableModes, ACP_IMPLEMENT_MODE_ALIASES)?.id ??
      modeState.availableModes.find((mode) => !isPlanMode(mode))?.id ??
      modeState.currentModeId
    );
  }

  return (
    findModeByAliases(modeState.availableModes, ACP_IMPLEMENT_MODE_ALIASES)?.id ??
    findModeByAliases(modeState.availableModes, ACP_APPROVAL_MODE_ALIASES)?.id ??
    modeState.availableModes.find((mode) => !isPlanMode(mode))?.id ??
    modeState.currentModeId
  );
}

/**
 * File-change evidence from a finished edit's ACP `diff` content: exact
 * per-file +/- for paths inside the session's workspace. Only an edit that
 * completed counts; a denied or failed one changed nothing. A relative path
 * is the agent's, so it resolves against the session cwd (`cwdRoots[0]`).
 * On Windows a path given as a file URL's pathname (`/C:/...`) is read as
 * the native path it names.
 */
export function acpDiffFileChanges(
  toolCall: AcpToolCallState,
  cwdRoots: ReadonlyArray<string>,
  pathApi: Pick<Path.Path, "relative" | "isAbsolute" | "resolve" | "sep">,
): ReadonlyArray<{
  readonly path: string;
  readonly kind: "add" | "update" | "delete";
  readonly additions: number;
  readonly deletions: number;
}> {
  if (toolCall.status !== "completed") return [];
  if (toolCall.kind !== "edit" && toolCall.kind !== "delete" && toolCall.kind !== "move") return [];
  const content = toolCall.data.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((entry: unknown) => {
    if (!isRecord(entry) || entry.type !== "diff") return [];
    const { path: reportedPath, oldText, newText } = entry;
    if (typeof reportedPath !== "string" || typeof newText !== "string") return [];
    const filePath = pathApi.sep === "\\" ? windowsPathFromUrlPathname(reportedPath) : reportedPath;
    const sessionCwd = cwdRoots[0];
    const absolute =
      pathApi.isAbsolute(filePath) || sessionCwd === undefined
        ? filePath
        : pathApi.resolve(sessionCwd, filePath);
    const relative = relativeToAnyRoot(absolute, cwdRoots, pathApi);
    if (relative === undefined) return [];
    const before = typeof oldText === "string" ? oldText : undefined;
    const stats = countTextReplacementStats(before, newText);
    const kind =
      toolCall.kind === "delete" && newText.length === 0
        ? "delete"
        : before === undefined
          ? "add"
          : "update";
    return [{ path: relative, kind, ...stats }];
  });
}

function relativeToAnyRoot(
  filePath: string,
  roots: ReadonlyArray<string>,
  pathApi: Pick<Path.Path, "relative" | "isAbsolute" | "sep">,
): string | undefined {
  for (const root of roots) {
    const relative = pathApi.relative(root, filePath);
    if (relative.length > 0 && !relative.startsWith("..") && !pathApi.isAbsolute(relative)) {
      return relative.split(pathApi.sep).join("/");
    }
  }
  return undefined;
}

/**
 * A failure category as reported, except a refusal that came with a provider
 * status: an exhausted rate-limit retry also ends as a bare refusal, and the
 * status, part of the message, tells them apart.
 */
function reportedFailureCategory(
  category: ProviderFailureCategory | undefined,
  providerStatus: string | undefined,
): ProviderFailureCategory | undefined {
  return category === "refusal" && providerStatus ? undefined : category;
}

/** An ACP sign-in-required error, as thrown or as the cause of the adapter's wrapper. */
function isAuthRequiredFailure(error: unknown): boolean {
  const wrapped =
    typeof error === "object" && error !== null && "cause" in error ? error.cause : undefined;
  return isAcpAuthRequiredError(error) || isAcpAuthRequiredError(wrapped);
}

/** An ACP quota-exceeded error (`-32003`), as thrown or as the cause of the adapter's wrapper. */
function isQuotaExceededFailure(error: unknown): boolean {
  const wrapped =
    typeof error === "object" && error !== null && "cause" in error ? error.cause : undefined;
  return isAcpQuotaExceededError(error) || isAcpQuotaExceededError(wrapped);
}

/** An ACP overloaded error (`-32004`), as thrown or as the cause of the adapter's wrapper. */
function isOverloadedFailure(error: unknown): boolean {
  const wrapped =
    typeof error === "object" && error !== null && "cause" in error ? error.cause : undefined;
  return isAcpOverloadedError(error) || isAcpOverloadedError(wrapped);
}

export function makeAcpAdapter<Settings extends AcpProviderSettings>(
  descriptor: AcpProviderDescriptor<Settings>,
  settings: Settings,
  options?: AcpAdapterOptions<Settings>,
) {
  const PROVIDER = descriptor.driverKind;
  const resolveModelId = descriptor.resolveModelId ?? defaultResolveAcpModelId;
  const extensionSource = descriptor.extensions?.source;

  return Effect.gen(function* () {
    const boundInstanceId = options?.instanceId ?? ProviderInstanceId.make(PROVIDER);
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const serverConfig = yield* Effect.service(ServerConfig);
    const readSuggestionPages = yield* makeSuggestionPageReader(serverConfig.pagesDir);
    const tokenTelemetry = yield* Effect.serviceOption(TokenUsageTelemetry);
    const nativeEventLogger =
      options?.nativeEventLogger ??
      (options?.nativeEventLogPath !== undefined
        ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, { stream: "native" })
        : undefined);
    const managedNativeEventLogger =
      options?.nativeEventLogger === undefined ? nativeEventLogger : undefined;

    const sessions = new Map<ThreadId, AcpSessionContext>();
    /** Monotonic counter bumped when MCP servers, plugins, or skills change from Settings. */
    let extensionsGeneration = 0;
    /** Whether this agent's `initialize` response advertised standard ACP `sessionCapabilities.fork`. */
    let supportsStandardFork: boolean | undefined = undefined;
    /** Each agent process it started, until proven gone (confirmThreadStopped). */
    const processes = yield* makeAgentProcessLedger();
    const configuredStandbyPoolScope =
      descriptor.standbyWarmUp === true
        ? descriptor.resolveSessionMcpServers !== undefined
          ? ("thread" as const)
          : (descriptor.standbyPoolScope ?? ("thread" as const))
        : undefined;
    /**
     * Standby ACP runtimes (spawned + initialized before `session/new`, zero
     * session files created on disk). Thread-scoped descriptors bind each
     * standby to one thread and launch fingerprint; `"cwd"` and `"process"`
     * descriptors pool at most one clean warm process per provider instance.
     */
    const standbyRuntimes = yield* makeStandbyRegistry<
      | {
          readonly pooled: false;
          readonly acp: AcpSessionRuntimeShape;
          readonly credential: { readonly token: string; readonly generation: number } | undefined;
          readonly revisedCheckRef: { current: (toolCallId: string) => boolean };
          readonly pageAssetsRef: { current: string | undefined };
        }
      | {
          readonly pooled: true;
          readonly acp: AcpSessionRuntimeShape;
        }
    >(
      configuredStandbyPoolScope === "process" || configuredStandbyPoolScope === "cwd"
        ? { maxEntries: 1 }
        : undefined,
    );
    let poolWarmedByThreadId: ThreadId | undefined;
    const isRelativeBinaryPath = (command: string): boolean => {
      const trimmed = command.trim();
      return trimmed.length > 0 && !path.isAbsolute(trimmed) && /[\\/]/u.test(trimmed);
    };
    const resolveStandbyPoolInfo = (params: {
      readonly effectiveSettings: Settings;
      readonly runtimeMode: RuntimeMode;
      readonly cwd: string | undefined;
      readonly realCwd: string | undefined;
      readonly extensionsGeneration: number;
      readonly advertisePromptSuggestions: boolean;
    }): { readonly poolKey: string; readonly spawnCwd: string } | undefined => {
      if (configuredStandbyPoolScope !== "process" && configuredStandbyPoolScope !== "cwd") {
        return undefined;
      }
      const probeCwd = params.cwd ?? serverConfig.cwd;
      const planned = descriptor.spawn(params.effectiveSettings, probeCwd, options?.environment, {
        runtimeMode: params.runtimeMode,
      });
      const isEffectSpawn = Effect.isEffect(planned);
      const binaryToCheck = isEffectSpawn ? params.effectiveSettings.binaryPath : planned.command;
      const effectiveScope =
        configuredStandbyPoolScope === "process" && isRelativeBinaryPath(binaryToCheck)
          ? ("cwd" as const)
          : configuredStandbyPoolScope;
      if (effectiveScope === "cwd" && params.cwd === undefined) {
        return undefined;
      }
      // Process-pooled standbys stay transferable across worktrees and must not
      // hold an OS directory handle on an ephemeral standby checkout.
      const spawnCwd = effectiveScope === "cwd" ? params.cwd! : serverConfig.cwd;
      const keyCwd = effectiveScope === "cwd" ? (params.realCwd ?? spawnCwd) : undefined;
      const poolKey = JSON.stringify({
        scope: effectiveScope,
        ...(isEffectSpawn
          ? { runtimeMode: params.runtimeMode }
          : { command: planned.command, args: planned.args }),
        ...(keyCwd !== undefined ? { cwd: keyCwd } : {}),
        settings: params.effectiveSettings,
        extensionsGeneration: params.extensionsGeneration,
        advertisePromptSuggestions: params.advertisePromptSuggestions,
      });
      return { poolKey, spawnCwd };
    };
    const makeResolveSessionSetup =
      (setup: {
        readonly threadId: ThreadId;
        readonly credential: McpCredential | undefined;
        readonly lockdown: "side-answer" | "side-review" | undefined;
        readonly cwd: string;
        readonly realCwd: string;
        readonly sessionCwd: string;
        readonly getPageAssets: () =>
          | { readonly pageAssets: string; readonly sessionPageAssetsDir: string }
          | undefined;
        readonly roomGrant: { readonly attach: boolean; readonly guideOnly: boolean };
        readonly roomToolsRequested: boolean;
        readonly scheduleTools: boolean;
        readonly runsInManagedWorktree: boolean;
        readonly projectInstructions: string | undefined;
        readonly projectInstructionsWithoutNoteTools: string | undefined;
        readonly legacyProjectBriefHash: string | undefined;
        readonly preloadedMcpServerNames: ReadonlySet<string>;
      }): NonNullable<AcpSessionRuntimeOptions["resolveSessionSetup"]> =>
      ({ initializeResult, attachedMcpServerNames, supportsAdditionalDirectories }) =>
        Effect.gen(function* () {
          const compactDeferredTools = resolveCompactDeferredMcpTools(
            descriptor,
            initializeResult,
            setup.lockdown,
          );
          if (setup.credential !== undefined && setup.lockdown === undefined) {
            yield* mcpSessionRegistry.setCompactDeferredTools(
              setup.threadId,
              setup.credential.generation,
              compactDeferredTools,
            );
          }
          const resolvedPageAssets = setup.getPageAssets();
          const pageAssets = resolvedPageAssets?.pageAssets;
          const sessionPageAssetsDir = resolvedPageAssets?.sessionPageAssetsDir;
          const browserAttached =
            setup.lockdown === undefined &&
            setup.credential !== undefined &&
            attachedMcpServerNames.has(BROWSER_MCP_SERVER_NAME);
          const pagesAttached =
            setup.lockdown === undefined &&
            setup.credential !== undefined &&
            attachedMcpServerNames.has(PAGES_MCP_SERVER_NAME);
          const commandsAttached =
            setup.lockdown === undefined &&
            setup.credential !== undefined &&
            attachedMcpServerNames.has(COMMANDS_MCP_SERVER_NAME);
          const deviceAttached =
            setup.lockdown === undefined &&
            setup.credential !== undefined &&
            attachedMcpServerNames.has(DEVICE_MCP_SERVER_NAME);
          const computerAttached =
            setup.lockdown === undefined &&
            setup.credential !== undefined &&
            attachedMcpServerNames.has(COMPUTER_MCP_SERVER_NAME);
          const roomAttached =
            setup.credential !== undefined && attachedMcpServerNames.has(ROOM_MCP_SERVER_NAME);
          const additionalDirectories =
            supportsAdditionalDirectories &&
            pagesAttached &&
            pageAssets !== undefined &&
            sessionPageAssetsDir !== undefined &&
            !areFilesystemPathsEqual(pageAssets, setup.cwd) &&
            !areFilesystemPathsEqual(pageAssets, setup.realCwd) &&
            !areFilesystemPathsEqual(sessionPageAssetsDir, setup.sessionCwd)
              ? [sessionPageAssetsDir]
              : undefined;
          const attachedEagerMcpServerNames =
            setup.lockdown === undefined
              ? [...setup.preloadedMcpServerNames]
                  .filter((name) => attachedMcpServerNames.has(name))
                  .toSorted()
              : [];
          const eagerMcpMeta =
            attachedEagerMcpServerNames.length > 0
              ? descriptor.buildEagerMcpSessionMeta?.(initializeResult, attachedEagerMcpServerNames)
              : undefined;
          const systemPromptAppend = descriptor.systemPromptAppend;
          const systemPromptMeta =
            systemPromptAppend === undefined
              ? undefined
              : systemPromptAppend.buildSessionMeta(
                  initializeResult,
                  buildAcpSystemPromptAppend({
                    lockdown: setup.lockdown !== undefined,
                    ...(systemPromptAppend.previewPanelProvider !== undefined
                      ? { previewPanelProvider: systemPromptAppend.previewPanelProvider }
                      : {}),
                    ...(systemPromptAppend.mcpToolPrefix !== undefined
                      ? { mcpToolPrefix: systemPromptAppend.mcpToolPrefix }
                      : {}),
                    browserAttached,
                    ...(pagesAttached && sessionPageAssetsDir !== undefined
                      ? { pageAssetsDir: sessionPageAssetsDir }
                      : {}),
                    commandRequests: commandsAttached,
                    deviceTools: deviceAttached,
                    computerTools: computerAttached,
                    scheduleTools:
                      setup.lockdown === undefined &&
                      roomAttached &&
                      setup.roomToolsRequested &&
                      setup.scheduleTools,
                    guide: setup.lockdown === undefined && roomAttached,
                    ...(setup.roomGrant.guideOnly ? { roomGuideOnly: true } : {}),
                    ...(compactDeferredTools ? { compactDeferredTools: true } : {}),
                    managedWorktree: setup.runsInManagedWorktree,
                    ...(setup.lockdown === undefined
                      ? (() => {
                          const sessionProjectInstructions = roomAttached
                            ? setup.projectInstructions
                            : (setup.projectInstructionsWithoutNoteTools ??
                              withoutProjectNoteWriteInstruction(setup.projectInstructions));
                          return sessionProjectInstructions !== undefined
                            ? { projectInstructions: sessionProjectInstructions }
                            : {};
                        })()
                      : {}),
                    ...(setup.legacyProjectBriefHash !== undefined
                      ? { legacyProjectBriefHash: setup.legacyProjectBriefHash }
                      : {}),
                  }),
                );
          const meta = mergeSessionMeta(systemPromptMeta, eagerMcpMeta);
          return {
            ...(meta !== undefined ? { meta } : {}),
            ...(additionalDirectories ? { additionalDirectories } : {}),
            systemPromptApplied: systemPromptMeta !== undefined,
          };
        });

    /**
     * Each agent session's turn history by its id, kept after the session
     * stops: a fork of it finds its boundary here.
     */
    const historyBySession = new Map<
      string,
      {
        readonly history: ReadonlyArray<AcpHistoryEntry>;
        readonly newest: number | undefined;
        readonly cwd: string;
      }
    >();
    const adapterScope = yield* Scope.Scope;
    /**
     * Sessions the agent can no longer continue, as this adapter marked them
     * (`markSessionLost`). ProviderService forgets each in the thread's
     * binding when the session's exit says so (`conversationLost`); until it
     * has, a start asked to resume one opens a new conversation here anyway,
     * so a message sent right after the exit can't reopen it.
     */
    const lostSessions = new Set<string>();
    const threadLocksRef = yield* SynchronizedRef.make(new Map<string, Semaphore.Semaphore>());
    const runtimeEventPubSub = yield* PubSub.unbounded<ProviderRuntimeEvent>();

    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
    const nextEventId = Effect.map(randomUUIDv4, (id) => EventId.make(id));
    const makeEventStamp = () => Effect.all({ eventId: nextEventId, createdAt: nowIso });

    const offerRuntimeEvent = (event: ProviderRuntimeEvent) =>
      PubSub.publish(runtimeEventPubSub, event).pipe(
        // The subagent view follows the session's turns and usage updates.
        Effect.andThen(
          Effect.suspend(
            () => sessions.get(event.threadId)?.subagentRoster?.observe(event) ?? Effect.void,
          ),
        ),
      );

    /** The prompt that carried the brief is gone: the conversation holds what it held before. */
    const requeueProjectBrief = (ctx: AcpSessionContext) => {
      const carrier = ctx.projectBriefCarrier;
      if (carrier === undefined) return;
      ctx.projectBriefCarrier = undefined;
      ctx.projectBriefHash = carrier.hashBefore;
      ctx.projectBrief = carrier.preface;
      recordHistory(ctx);
    };

    /** Saves the session's turn history in its resume cursor, and for forks of it. */
    const recordHistory = (ctx: AcpSessionContext) => {
      const sessionId = parseAcpResumeCursor(ctx.session.resumeCursor)?.sessionId;
      if (sessionId === undefined) return;
      ctx.session = {
        ...ctx.session,
        resumeCursor: makeAcpResumeCursor(
          sessionId,
          ctx.history,
          ctx.newestPosition,
          ctx.projectBriefHash,
          ctx.canonicalCwd,
        ),
      };
      historyBySession.set(sessionId, {
        history: ctx.history.map((entry) => ({ ...entry })),
        newest: ctx.newestPosition,
        cwd: ctx.canonicalCwd,
      });
    };

    const trimHistory = (ctx: AcpSessionContext, index: number) => {
      const removed = new Set(ctx.history.splice(index).map((entry) => entry.turnId));
      for (let i = ctx.turns.length - 1; i >= 0; i--) {
        if (removed.has(ctx.turns[i]!.id)) ctx.turns.splice(i, 1);
      }
      ctx.recentMessages.length = 0;
      ctx.newestPosition = ctx.history.at(-1)?.position;
      if (ctx.projectBriefCarrier && removed.has(ctx.projectBriefCarrier.turnId))
        requeueProjectBrief(ctx);
      recordHistory(ctx);
    };

    /**
     * Asks the agent where the prompt this turn sent sits in its history,
     * once the turn has ended, for a later revert or fork to rewind to.
     */
    const recordPromptPosition = (
      ctx: AcpSessionContext,
      turnId: TurnId,
      promptText: string,
      newestBefore: number | undefined,
    ) =>
      Effect.gen(function* () {
        const history = descriptor.conversationHistory;
        const sessionId = parseAcpResumeCursor(ctx.session.resumeCursor)?.sessionId;
        const index = ctx.history.findIndex((candidate) => candidate.turnId === turnId);
        const entry = ctx.history[index];
        if (history === undefined || sessionId === undefined || entry === undefined) return;
        // Everything the agent had listed before this prompt went out is
        // older than it: an earlier turn's prompt, or what was steered in.
        const earlier = ctx.history
          .slice(0, index)
          .flatMap((candidate) => (candidate.position === undefined ? [] : [candidate.position]));
        if (newestBefore !== undefined) earlier.push(newestBefore);
        const placed = yield* history
          .promptPosition({
            acp: ctx.acp,
            sessionId,
            promptText,
            after: earlier.length > 0 ? Math.max(...earlier) : undefined,
          })
          .pipe(
            Effect.timeoutOption(ACP_HISTORY_POSITION_TIMEOUT),
            Effect.map(Option.getOrUndefined),
            Effect.catch((cause) =>
              Effect.logWarning("acp.history.position-unavailable", {
                provider: PROVIDER,
                threadId: ctx.threadId,
                cause: cause.message,
              }).pipe(Effect.as(undefined)),
            ),
          );
        if (placed === undefined || ctx.history[index] !== entry) return;
        if (placed.newest !== undefined) {
          ctx.newestPosition = Math.max(ctx.newestPosition ?? placed.newest, placed.newest);
        }
        if (placed.position !== undefined) entry.position = placed.position;
        recordHistory(ctx);
      });

    const getThreadSemaphore = (threadId: string) =>
      SynchronizedRef.modifyEffect(threadLocksRef, (current) => {
        const existing: Option.Option<Semaphore.Semaphore> = Option.fromNullishOr(
          current.get(threadId),
        );
        return Option.match(existing, {
          onNone: () =>
            Semaphore.make(1).pipe(
              Effect.map((semaphore) => {
                const next = new Map(current);
                next.set(threadId, semaphore);
                return [semaphore, next] as const;
              }),
            ),
          onSome: (semaphore) => Effect.succeed([semaphore, current] as const),
        });
      });

    const withThreadLock = <A, E, R>(threadId: string, effect: Effect.Effect<A, E, R>) =>
      Effect.flatMap(getThreadSemaphore(threadId), (semaphore) => semaphore.withPermit(effect));

    const logNative = (
      threadId: ThreadId,
      method: string,
      payload: unknown,
      logOptions?: { readonly streamFragment?: boolean },
    ) => {
      if (
        !nativeEventLogger ||
        (logOptions?.streamFragment === true && nativeEventLogger.keepsStreamFragments === false)
      ) {
        return Effect.void;
      }
      return Effect.gen(function* () {
        const observedAt = yield* nowIso;
        yield* nativeEventLogger.write(
          {
            observedAt,
            event: {
              id: yield* randomUUIDv4,
              kind: "notification",
              provider: PROVIDER,
              createdAt: observedAt,
              method,
              threadId,
              payload,
            },
          },
          threadId,
          logOptions,
        );
      });
    };

    /**
     * ACP streams reasoning as `agent_thought_chunk`s. A run of them becomes
     * one "Thinking" reasoning item, the same shape Claude's thinking blocks
     * take: started on the first chunk, the text streamed as a readable
     * summary, and the whole thought carried on completion.
     */
    const appendReasoning = (ctx: AcpSessionContext, text: string, rawPayload: unknown) =>
      Effect.gen(function* () {
        const turnId = ctx.activeTurnId;
        if (!turnId) {
          return;
        }
        if (!ctx.activeReasoning) {
          ctx.activeReasoning = { itemId: `reasoning:${yield* randomUUIDv4}`, turnId, text: "" };
          yield* offerRuntimeEvent({
            type: "item.started",
            ...(yield* makeEventStamp()),
            provider: PROVIDER,
            threadId: ctx.threadId,
            turnId,
            itemId: RuntimeItemId.make(ctx.activeReasoning.itemId),
            payload: { itemType: "reasoning", status: "inProgress", title: "Thinking" },
          });
        }
        ctx.activeReasoning.text += text;
        yield* offerRuntimeEvent({
          type: "content.delta",
          ...(yield* makeEventStamp()),
          provider: PROVIDER,
          threadId: ctx.threadId,
          turnId,
          itemId: RuntimeItemId.make(ctx.activeReasoning.itemId),
          payload: { streamKind: "reasoning_summary_text", delta: text },
          raw: { source: "acp.jsonrpc", method: "session/update", payload: rawPayload },
        });
      });

    const closeReasoning = (ctx: AcpSessionContext) =>
      Effect.gen(function* () {
        const reasoning = ctx.activeReasoning;
        if (!reasoning) {
          return;
        }
        ctx.activeReasoning = undefined;
        const summary = reasoning.text.trim();
        yield* offerRuntimeEvent({
          type: "item.completed",
          ...(yield* makeEventStamp()),
          provider: PROVIDER,
          threadId: ctx.threadId,
          turnId: reasoning.turnId,
          itemId: RuntimeItemId.make(reasoning.itemId),
          payload: {
            itemType: "reasoning",
            status: "completed",
            title: "Thinking",
            ...(summary.length > 0 ? { data: { summary } } : {}),
          },
        });
      });

    const emitPlanUpdate = (
      ctx: AcpSessionContext,
      payload: AcpPlanUpdate,
      rawPayload: unknown,
      source: "acp.jsonrpc" | `acp.${string}.extension`,
      method: string,
    ) =>
      Effect.gen(function* () {
        const fingerprint = `${ctx.activeTurnId ?? "no-turn"}:${encodeJsonStringForDiagnostics(payload) ?? "[unserializable payload]"}`;
        if (ctx.lastPlanFingerprint === fingerprint) {
          return;
        }
        ctx.lastPlanFingerprint = fingerprint;
        yield* offerRuntimeEvent(
          makeAcpPlanUpdatedEvent({
            stamp: yield* makeEventStamp(),
            provider: PROVIDER,
            threadId: ctx.threadId,
            turnId: ctx.activeTurnId,
            payload,
            source,
            method,
            rawPayload,
          }),
        );
      });

    /**
     * Strips inline base64 payloads from image/audio blocks before retaining
     * completed turns in memory, so multi-MB attachments are garbage-collected
     * once the prompt finishes.
     */
    function compactPromptPartsForHistory(
      parts: ReadonlyArray<EffectAcpSchema.ContentBlock>,
    ): ReadonlyArray<EffectAcpSchema.ContentBlock> {
      let changed = false;
      const compacted = parts.map((part) => {
        if ((part.type === "image" || part.type === "audio") && part.data.length > 0) {
          changed = true;
          return { ...part, data: "" };
        }
        return part;
      });
      return changed ? compacted : parts;
    }

    /** Clears what a turn accumulates, for a turn starting now. */
    const resetTurnState = (ctx: AcpSessionContext) => {
      ctx.lastPlanFingerprint = undefined;
      ctx.activeTurnText = "";
      ctx.activeTurnReplyTail = "";
      ctx.activeTurnGoalTail = "";
      ctx.activeTurnSuggestNextMessage = false;
      ctx.pendingNativeSuggestion = undefined;
      ctx.lastProviderStatus = undefined;
      ctx.planMarkdown = undefined;
      ctx.promptOutcome = undefined;
      ctx.costTurnOpen = true;
      ctx.costReportedThisTurn = false;
    };

    const isNativePromptSuggestionsEnabled =
      options?.nativeSuggestionsEnabled ??
      options?.promptSuggestions?.nativeEnabled ??
      Effect.succeed(true);

    const pushRecentMessage = (
      ctx: AcpSessionContext,
      role: PromptSuggestionMessage["role"],
      rawText: string,
      turnId?: TurnId,
    ) => {
      const trimmed = rawText.trim();
      if (trimmed.length === 0 && turnId === undefined) return;
      const text =
        trimmed.length <= PROMPT_SUGGESTION_MAX_CHARS_PER_MESSAGE
          ? trimmed
          : trimmed.slice(trimmed.length - PROMPT_SUGGESTION_MAX_CHARS_PER_MESSAGE);
      ctx.recentMessages.push({ role, text, ...(turnId !== undefined ? { turnId } : {}) });
      // Keep possible page-only turns separately counted until we can check publication.
      // An empty reply without a page must not evict one of the eight actual messages.
      const sameKind = (message: PromptSuggestionMessage) =>
        Boolean(message.text) === Boolean(text);
      if (ctx.recentMessages.filter(sameKind).length > PROMPT_SUGGESTION_MAX_MESSAGES) {
        ctx.recentMessages.splice(ctx.recentMessages.findIndex(sameKind), 1);
      }
    };

    /** Cancels only the fallback sampler fiber while keeping the completed turn's suggestion target intact. */
    const cancelFallbackSuggestion = (ctx: AcpSessionContext) =>
      Effect.suspend(() => {
        const fiber = ctx.suggestionFiber;
        ctx.suggestionFiber = undefined;
        return fiber ? Fiber.interrupt(fiber).pipe(Effect.asVoid) : Effect.void;
      });

    /** Cancels any in-flight suggestion for this session because the thread moved on. */
    const dropSuggestion = (
      ctx: AcpSessionContext,
      dropOptions?: { readonly withdrawEmitted?: boolean },
    ) =>
      Effect.gen(function* () {
        const previousTarget = ctx.lastSuggestionTarget;
        ctx.suggestionGeneration += 1;
        ctx.pendingNativeSuggestion = undefined;
        ctx.lastSuggestionTarget = undefined;
        const fiber = ctx.suggestionFiber;
        ctx.suggestionFiber = undefined;
        if (fiber) {
          yield* Fiber.interrupt(fiber).pipe(Effect.asVoid);
        }
        if (
          dropOptions?.withdrawEmitted === true &&
          !ctx.stopped &&
          previousTarget?.emittedSuggestion === true
        ) {
          previousTarget.emittedSuggestion = false;
          yield* offerRuntimeEvent({
            type: "turn.prompt-suggestion.updated",
            ...(yield* makeEventStamp()),
            provider: PROVIDER,
            threadId: ctx.threadId,
            turnId: previousTarget.turnId,
            payload: { suggestion: null },
          });
        }
      });

    /** Samples the user's likely next message in the background after a completed user turn. */
    const startFallbackSuggestion = (
      ctx: AcpSessionContext,
      promptSuggestions: NonNullable<AcpAdapterOptions<Settings>["promptSuggestions"]>,
      target: NonNullable<AcpSessionContext["lastSuggestionTarget"]>,
      completedEventId: EventId,
    ) =>
      Effect.gen(function* () {
        yield* cancelFallbackSuggestion(ctx);
        if (ctx.stopped || ctx.lockdown !== undefined || ctx.recentMessages.length === 0) return;
        const generation = target.generation;
        const messages = [...ctx.recentMessages];
        const current = () =>
          !ctx.stopped &&
          ctx.suggestionGeneration === generation &&
          ctx.lastSuggestionTarget === target &&
          !target.nativeReceived;
        const threadId = parseSessionKey(ctx.threadId).threadId;
        const empty = () => promptSuggestions.hasEmptyComposer?.(threadId, target.turnId) === true;
        const record = (outcome: string) =>
          Effect.annotateCurrentSpan("suggestion.outcome", outcome);
        const fiber = yield* Effect.gen(function* () {
          yield* Effect.annotateCurrentSpan("suggestion.provider", PROVIDER);
          // Give asynchronous ACP updates a chance to replace the extra request.
          if (ctx.promptSuggestionsAllowed) yield* Effect.sleep(Duration.millis(100));
          if (!(yield* promptSuggestions.shouldSuggest(target.model)))
            return yield* record("provider-ineligible");
          if (!(yield* target.ready)) return yield* record("thread-ineligible");
          if (!current()) return yield* record("superseded");
          const pages = yield* readSuggestionPages(
            ctx.threadId,
            messages.flatMap((message) => (message.turnId ? [message.turnId] : [])),
          );
          if (!current()) return yield* record("superseded");
          // A turn may have several seeded assistant segments. Annotate only its last one.
          const transcript = messages
            .map(({ role, text, turnId }, index) => {
              const shown =
                turnId && !messages.slice(index + 1).some((next) => next.turnId === turnId)
                  ? pages.get(turnId)
                  : undefined;
              return {
                role,
                text: shown
                  ? [text, shown]
                      .filter(Boolean)
                      .join("\n")
                      .slice(-PROMPT_SUGGESTION_MAX_CHARS_PER_MESSAGE)
                  : text,
              };
            })
            .filter((message) => message.text.length > 0)
            .slice(-PROMPT_SUGGESTION_MAX_MESSAGES);
          let retrying = false;
          const sampled = yield* promptSuggestions.sample({
            cwd: ctx.session.cwd ?? ctx.cwdRoots[0] ?? process.cwd(),
            model: target.model,
            messages: transcript,
            retryIf: Effect.gen(function* () {
              retrying = true;
              return current() && empty() && (yield* target.ready) && current() && empty();
            }),
          });
          if (sampled === undefined) return yield* record("no-result");
          const inspected = inspectPromptSuggestion(sampled);
          if (!inspected.accepted) {
            yield* Effect.annotateCurrentSpan("suggestion.filter_reason", inspected.reason);
            return yield* record("filtered");
          }
          const suggestion = inspected.suggestion;
          if (!(yield* promptSuggestions.shouldSuggest(target.model)))
            return yield* record("provider-ineligible");
          if (retrying && (!(yield* target.ready) || !empty()))
            return yield* record("retry-ineligible");
          if (!current()) return yield* record("superseded");
          target.emittedSuggestion = true;
          yield* offerRuntimeEvent({
            type: "turn.prompt-suggestion.updated",
            eventId: EventId.make(`${completedEventId}:prompt-suggestion`),
            provider: PROVIDER,
            createdAt: yield* nowIso,
            threadId: ctx.threadId,
            turnId: target.turnId,
            payload: { suggestion },
          });
          yield* record("emitted");
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.interrupt : record("error"),
          ),
          Effect.withSpan("AcpAdapter.suggestNextMessage"),
          Effect.forkIn(ctx.scope),
        );
        ctx.suggestionFiber = fiber;
      });

    /**
     * Completes prompt suggestion handling once a user-facing turn finishes:
     * publishes any native `prompt_suggestions_update` buffered during the turn,
     * registers the turn for async native updates, and falls back to the
     * isolated sampler only when no native update has arrived for this turn.
     */
    const completeTurnSuggestions = (
      ctx: AcpSessionContext,
      input: {
        readonly turnId: TurnId;
        readonly model: string | undefined;
        readonly completedEventId: EventId;
        readonly suggestNextMessage: boolean;
        readonly suggestionReady?: Effect.Effect<boolean> | undefined;
        readonly turnSuggestionGeneration: number;
      },
    ) =>
      Effect.gen(function* () {
        if (
          ctx.stopped ||
          ctx.lockdown !== undefined ||
          (!ctx.promptSuggestionsAllowed && options?.promptSuggestions === undefined) ||
          !input.suggestNextMessage ||
          ctx.suggestionGeneration !== input.turnSuggestionGeneration
        ) {
          ctx.pendingNativeSuggestion = undefined;
          return;
        }
        const buffered = ctx.pendingNativeSuggestion;
        ctx.pendingNativeSuggestion = undefined;
        const target: NonNullable<AcpSessionContext["lastSuggestionTarget"]> = {
          turnId: input.turnId,
          generation: input.turnSuggestionGeneration,
          model: input.model,
          ready: input.suggestionReady ?? Effect.succeed(true),
          emittedSuggestion: false,
          nativeReceived: false,
        };
        ctx.lastSuggestionTarget = target;
        if (
          buffered !== undefined &&
          buffered.turnId === input.turnId &&
          buffered.generation === input.turnSuggestionGeneration
        ) {
          target.nativeReceived = true;
          if (
            buffered.suggestion !== null &&
            (yield* isNativePromptSuggestionsEnabled) &&
            (yield* target.ready)
          ) {
            if (
              ctx.stopped ||
              ctx.lastSuggestionTarget !== target ||
              ctx.suggestionGeneration !== input.turnSuggestionGeneration
            ) {
              return;
            }
            target.emittedSuggestion = true;
            yield* offerRuntimeEvent({
              type: "turn.prompt-suggestion.updated",
              ...(yield* makeEventStamp()),
              provider: PROVIDER,
              threadId: ctx.threadId,
              turnId: input.turnId,
              payload: { suggestion: buffered.suggestion },
              raw: {
                source: "acp.jsonrpc",
                method: "session/update",
                payload: buffered.rawPayload,
              },
            });
          }
          return;
        }
        const promptSuggestions = options?.promptSuggestions;
        if (promptSuggestions !== undefined) {
          yield* startFallbackSuggestion(ctx, promptSuggestions, target, input.completedEventId);
        }
      });

    /**
     * Writes down what a finished prompt spent: the tokens on its result and
     * the change in the session's running cost across it, when the cost is
     * known at both ends. Settles the cost boundary for the next turn either
     * way. A prompt the cancel deadline cut off records nothing: it returned
     * no tokens, and the session is gone.
     */
    const settleTurnUsage = (
      ctx: AcpSessionContext,
      turnId: TurnId,
      model: string | undefined,
      totals: UsageTokenTotals | null,
    ) =>
      Effect.gen(function* () {
        const costUsd =
          ctx.costReportedThisTurn &&
          ctx.costBaselineUsd !== undefined &&
          ctx.latestCostUsd !== undefined
            ? Math.max(0, ctx.latestCostUsd - ctx.costBaselineUsd)
            : null;
        ctx.costBaselineUsd = ctx.costReportedThisTurn ? ctx.latestCostUsd : undefined;
        // Settled: a report from here on (one landing while this line is
        // written included) is the next turn's starting point.
        ctx.costTurnOpen = false;
        if (ctx.goal !== null && totals !== null) {
          const turnTokens =
            totals.uncachedInputTokens +
            totals.cachedInputTokens +
            totals.cacheCreationTokens +
            totals.outputTokens +
            totals.reasoningTokens;
          if (turnTokens > 0) {
            ctx.goalTokensTotal += turnTokens;
          }
        }
        const record = options?.recordTurnUsage;
        if (!record || (totals === null && costUsd === null)) return;
        yield* record({
          atMs: yield* Clock.currentTimeMillis,
          sessionId: ctx.acpSessionId,
          turnId,
          model: model ?? ctx.session.model ?? "default",
          totals: totals ?? {
            uncachedInputTokens: 0,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          costUsd,
          cwd: ctx.canonicalCwd,
        });
      });

    /**
     * Opens a turn the agent started itself (`agentTurns`): its wake-up
     * after background work, opened on the extension's notice (in order with
     * the updates, `beginAgentTurnInOrder`) or on the first output that
     * arrives while no turn runs, the way Claude's synthetic turns open.
     */
    const openAgentTurn = (
      ctx: AcpSessionContext,
      raw: { method: string; payload: unknown },
      turnId: TurnId = TurnId.make(crypto.randomUUID()),
    ) =>
      Effect.gen(function* () {
        if (ctx.stopped || ctx.activeTurnId !== undefined) return;
        yield* dropSuggestion(ctx);
        const inherited = ctx.continuationSuggestion;
        const suggestNextMessage = inherited !== undefined;
        ctx.activeTurnId = turnId;
        ctx.agentTurn = {
          turnId,
          ended: yield* Deferred.make<void>(),
          suggestNextMessage,
          suggestionReady: inherited?.ready,
          suggestionGeneration: ctx.suggestionGeneration,
        };
        ctx.agentTurnLastActivityMs = Date.now();
        ctx.history.push({ turnId, agentTurn: true });
        recordHistory(ctx);
        resetTurnState(ctx);
        ctx.activeTurnSuggestNextMessage = suggestNextMessage;
        ctx.session = { ...ctx.session, activeTurnId: turnId, updatedAt: yield* nowIso };
        yield* offerRuntimeEvent({
          type: "turn.started",
          ...(yield* makeEventStamp()),
          provider: PROVIDER,
          threadId: ctx.threadId,
          turnId,
          payload: {},
          raw: {
            source: extensionSource ?? "acp.jsonrpc",
            method: raw.method,
            payload: raw.payload,
          },
        });
        yield* watchAgentTurnQuiet(ctx, turnId).pipe(Effect.forkIn(ctx.scope));
      });

    /**
     * The extension's notice that the agent began a turn of its own, reached
     * in order. `after` is the prompt that was open when the notice arrived:
     * if its turn is still open it has had all its output by now, so it may
     * close without waiting for the reader, and the agent's turn opens once
     * it has. Its answer is due; one that never comes is a stuck prompt, which
     * Stop recycles.
     */
    const beginAgentTurnInOrder = (
      ctx: AcpSessionContext,
      raw: { method: string; payload: unknown },
      after: AcpSessionContext["openPrompt"],
      turnId: TurnId,
    ) =>
      Effect.gen(function* () {
        ctx.queuedAgentTurns.shift();
        if (after !== undefined && ctx.openPrompt === after) {
          yield* Deferred.succeed(after.drained, undefined);
          yield* Deferred.await(after.closed);
        }
        // Opened already by the output just ahead of this notice, or opens now.
        yield* openAgentTurn(ctx, raw, turnId);
        // Not opened (a turn already runs): requests go to the running one.
        if (ctx.agentTurn?.turnId !== turnId && ctx.agentTurnAhead?.turnId === turnId) {
          ctx.agentTurnAhead = undefined;
        }
      });

    /**
     * Closes the agent's own turn. Reached in order (the extension's end
     * notice), everything before it is out and the runtime ended the reply at
     * the boundary. From anywhere else (a sent message, a long quiet) the
     * reply is ended and the queue flushed first.
     */
    const closeAgentTurn = (
      ctx: AcpSessionContext,
      outcome: AcpTurnOutcome,
      reached: "in-order" | "out-of-order" = "out-of-order",
    ) =>
      Effect.gen(function* () {
        const agentTurn = ctx.agentTurn;
        if (agentTurn === undefined) return;
        if (reached === "out-of-order") {
          // Its reply ends with it: the next turn's text is a message of its own.
          yield* ctx.acp.closeAssistantSegment;
          yield* ctx.acp.flushEvents();
          if (ctx.agentTurn !== agentTurn) return;
        }
        yield* closeReasoning(ctx);
        yield* settleActiveCompactions(ctx, {
          match: (_id, compaction) => compaction.turnId === agentTurn.turnId,
          reason: "Turn ended before context compaction completed.",
        });
        ctx.agentTurn = undefined;
        if (ctx.agentTurnAhead?.turnId === agentTurn.turnId) ctx.agentTurnAhead = undefined;
        if (ctx.activeTurnId === agentTurn.turnId) ctx.activeTurnId = undefined;
        ctx.session = { ...ctx.session, activeTurnId: undefined, updatedAt: yield* nowIso };
        pushRecentMessage(ctx, "assistant", ctx.activeTurnReplyTail, agentTurn.turnId);
        const stamp = yield* makeEventStamp();
        yield* offerRuntimeEvent({
          type: "turn.completed",
          ...stamp,
          provider: PROVIDER,
          threadId: ctx.threadId,
          turnId: agentTurn.turnId,
          payload: {
            state: outcome.state,
            stopReason: outcome.stopReason ?? null,
            ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
            ...(outcome.state === "failed"
              ? withFailureCategory(
                  reportedFailureCategory(outcome.failureCategory, ctx.lastProviderStatus),
                )
              : {}),
          },
        });
        if (outcome.state === "completed") {
          yield* completeTurnSuggestions(ctx, {
            turnId: agentTurn.turnId,
            model: ctx.session.model,
            completedEventId: stamp.eventId,
            suggestNextMessage: agentTurn.suggestNextMessage,
            suggestionReady: agentTurn.suggestionReady,
            turnSuggestionGeneration: agentTurn.suggestionGeneration,
          });
        } else {
          ctx.pendingNativeSuggestion = undefined;
        }
        yield* Deferred.succeed(agentTurn.ended, undefined);
      });

    /**
     * Closes an agent turn whose end notice never came, after a long quiet.
     * One waiting on the user's approval or answer isn't quiet: it stays open.
     */
    const watchAgentTurnQuiet = (ctx: AcpSessionContext, turnId: TurnId) =>
      Effect.gen(function* () {
        while (ctx.agentTurn?.turnId === turnId) {
          yield* Effect.sleep(ACP_AGENT_TURN_QUIET_CHECK);
          if (ctx.agentTurn?.turnId !== turnId) return;
          if (ctx.pendingApprovals.size > 0 || ctx.pendingUserInputs.size > 0) {
            ctx.agentTurnLastActivityMs = Date.now();
            continue;
          }
          if (
            Date.now() - ctx.agentTurnLastActivityMs >=
            Duration.toMillis(ACP_AGENT_TURN_QUIET_LIMIT)
          ) {
            yield* closeAgentTurn(ctx, { state: "completed" });
            return;
          }
        }
      });

    /**
     * A permission request as the descriptor describes its tool call
     * (`normalizeToolCall`): an MCP call the agent runs through a command
     * shows the server, tool and arguments it runs, under the same kind.
     */
    /**
     * What an open approval is for once a later update about its call arrived
     * (`latest`, the call as the session now shows it), or `undefined` when
     * that hasn't changed. The request keeps its kind, as on first asking.
     */
    const reaskedPermissionRequest = (
      params: EffectAcpSchema.RequestPermissionRequest,
      current: AcpPermissionRequest,
      latest: AcpToolCallState,
    ): AcpPermissionRequest | undefined => {
      const merged =
        current.toolCall === undefined ? latest : mergeToolCallState(current.toolCall, latest);
      // The session's own classification of the call is the newest word on it.
      const toolCall: AcpToolCallState =
        latest.itemType !== undefined ? { ...merged, itemType: latest.itemType } : merged;
      const described = describePermissionRequest(params, toolCall);
      const detail = toolCall.itemType !== undefined ? toolCall.detail : described.detail;
      const next: AcpPermissionRequest = {
        kind: current.kind,
        ...(detail !== undefined ? { detail } : {}),
        toolCall,
      };
      // Tied to what it would authorize, not only to how it reads.
      const same =
        next.detail === current.detail &&
        next.toolCall?.title === current.toolCall?.title &&
        toolCallSubstance(next.toolCall) === toolCallSubstance(current.toolCall);
      return same ? undefined : next;
    };

    const normalizedPermissionRequest = (
      request: AcpPermissionRequest,
      report: EffectAcpSchema.RequestPermissionRequest["toolCall"],
    ): AcpPermissionRequest => {
      const normalize = descriptor.normalizeToolCall;
      if (normalize === undefined || request.toolCall === undefined) return request;
      const toolCall = normalize(request.toolCall, report as AcpToolCallReport);
      // The request keeps its kind, so it is asked and answered as before; a
      // call the descriptor retyped shows its own detail (what really runs).
      const detail = toolCall.itemType !== undefined ? toolCall.detail : request.detail;
      return {
        kind: request.kind,
        ...(detail !== undefined ? { detail } : {}),
        toolCall,
      };
    };

    /**
     * The turn an update belongs to: for a tool call that started in an
     * earlier turn (a background shell), that turn; else the active one;
     * else, for an agent that starts its own turns, a new agent turn.
     */
    const turnForOutput = (ctx: AcpSessionContext, toolCallId?: string) =>
      Effect.gen(function* () {
        if (ctx.agentTurn !== undefined) ctx.agentTurnLastActivityMs = Date.now();
        const earlier = toolCallId === undefined ? undefined : ctx.toolCallTurns.get(toolCallId);
        // On the turn machine, output is an event: it opens a reply, or the
        // agent's own turn when none runs. A late update for an earlier
        // turn's tool opens nothing.
        const machine = ctx.machine;
        if (machine !== undefined) {
          if (earlier === undefined || machine.state.turn !== undefined) {
            const turn = machine.state.turn;
            if (
              options?.turnMachineSeams === undefined &&
              turn !== undefined &&
              !machine.state.ended &&
              (turn.phase.tag === "prompting" ||
                (machine.state.replyOpen &&
                  (turn.phase.tag !== "waiting" || turn.phase.recheck === true)))
            ) {
              yield* noteActivity(machine);
            } else {
              yield* applyTurnEvent(ctx, {
                type: "agentOutput",
                newTurnId: crypto.randomUUID(),
              });
            }
          } else {
            yield* noteActivity(machine);
          }
          return earlier ?? ctx.activeTurnId;
        }
        if (earlier !== undefined) return earlier;
        if (ctx.activeTurnId !== undefined) return ctx.activeTurnId;
        if (!descriptor.agentTurns) return undefined;
        // Output just ahead of a start notice is that turn's.
        const next = ctx.queuedAgentTurns[0];
        yield* openAgentTurn(
          ctx,
          { method: "session/update", payload: {} },
          next === "end" ? undefined : next,
        );
        return ctx.activeTurnId;
      });

    const requireSession = (
      threadId: ThreadId,
    ): Effect.Effect<AcpSessionContext, ProviderAdapterSessionNotFoundError> => {
      const ctx = sessions.get(threadId);
      if (!ctx || ctx.stopped) {
        return Effect.fail(
          new ProviderAdapterSessionNotFoundError({ provider: PROVIDER, threadId }),
        );
      }
      return Effect.succeed(ctx);
    };

    /**
     * What each session last advertised, for `agentCommands` descriptors:
     * every name (a typed `/name` is its command, hidden ones included) and
     * the list the composer shows, reported through `onSessionCommands` no
     * more than once per `ACP_SESSION_COMMANDS_INTERVAL` and never unchanged.
     */
    const sessionCommandState = new WeakMap<
      AcpSessionContext,
      {
        names: ReadonlySet<string>;
        reported: ReadonlyArray<ServerProviderSlashCommand> | undefined;
        reportedAtMs: number;
        pending: ReadonlyArray<ServerProviderSlashCommand> | undefined;
      }
    >();

    const noteSessionCommands = (
      ctx: AcpSessionContext,
      commands: ReadonlyArray<ServerProviderSlashCommand>,
    ) =>
      Effect.gen(function* () {
        const hidden = descriptor.agentCommands?.hidden;
        const shown = commands.filter((command) => !hidden?.has(command.name));
        const report = options?.onSessionCommands;
        let state = sessionCommandState.get(ctx);
        if (state === undefined) {
          state = { names: new Set(), reported: undefined, reportedAtMs: 0, pending: undefined };
          sessionCommandState.set(ctx, state);
          // The list goes with the session.
          if (report !== undefined) {
            yield* Scope.addFinalizer(ctx.scope, report(ctx.threadId, undefined));
          }
        }
        state.names = new Set(commands.map((command) => command.name));
        if (report === undefined) return;
        const current = state.pending ?? state.reported;
        if (current !== undefined && sameSlashCommands(current, shown)) return;
        const waitMs = state.reportedAtMs + ACP_SESSION_COMMANDS_INTERVAL_MS - Date.now();
        if (waitMs <= 0 && state.pending === undefined) {
          state.reported = shown;
          state.reportedAtMs = Date.now();
          yield* report(ctx.threadId, shown);
          return;
        }
        // Too soon after the last report: the newest list goes when the
        // interval is up, and lists in between are never sent.
        const scheduled = state.pending !== undefined;
        state.pending = shown;
        if (scheduled) return;
        const flushing = state;
        yield* Effect.sleep(Math.max(0, waitMs)).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const next = flushing.pending;
              flushing.pending = undefined;
              if (next === undefined) return Effect.void;
              if (flushing.reported !== undefined && sameSlashCommands(flushing.reported, next)) {
                return Effect.void;
              }
              flushing.reported = next;
              flushing.reportedAtMs = Date.now();
              return report(ctx.threadId, next);
            }),
          ),
          Effect.forkIn(ctx.scope),
        );
      });

    /**
     * Whether a typed `/name` runs one of the agent's own commands: one this
     * session advertised, or a skill the status lists.
     */
    const isAgentCommand = (ctx: AcpSessionContext, name: string) =>
      Effect.gen(function* () {
        if (sessionCommandState.get(ctx)?.names.has(name) === true) return true;
        const skills = options?.skillNames;
        return skills === undefined ? false : (yield* skills).has(name);
      });

    const settleActiveCompactions = (
      ctx: AcpSessionContext,
      input: {
        readonly match?: (
          compactionId: string,
          compaction: {
            readonly itemId: RuntimeItemId;
            readonly turnId: TurnId | undefined;
          },
        ) => boolean;
        readonly reason: string;
      },
    ) =>
      Effect.gen(function* () {
        for (const [compactionId, compaction] of Array.from(ctx.activeCompactions.entries())) {
          if (input.match !== undefined && !input.match(compactionId, compaction)) {
            continue;
          }
          ctx.activeCompactions.delete(compactionId);
          yield* offerRuntimeEvent({
            type: "item.completed",
            ...(yield* makeEventStamp()),
            provider: PROVIDER,
            threadId: ctx.threadId,
            ...(compaction.turnId !== undefined ? { turnId: compaction.turnId } : {}),
            itemId: compaction.itemId,
            payload: {
              itemType: "context_compaction",
              status: "failed",
              title: "Context compaction failed",
              detail: input.reason,
              data: {
                trigger: "auto",
                error: input.reason,
              },
            },
          });
        }
      });

    const stopSessionInternal = (
      ctx: AcpSessionContext,
      exitKind: "graceful" | "error" = "graceful",
      exit?: { readonly conversationLost?: { readonly sessionCreatedAt: string } },
    ) =>
      Effect.gen(function* () {
        if (ctx.stopped) return;
        ctx.stopped = true;
        yield* Effect.gen(function* () {
          yield* dropSuggestion(ctx);
          yield* settlePendingApprovalsAsCancelled(ctx.pendingApprovals);
          yield* settlePendingUserInputsAsEmptyAnswers(ctx.pendingUserInputs);
          yield* settleActiveCompactions(ctx, {
            reason: "Session stopped during context compaction.",
          });
          // The agent's process takes its subagents with it.
          if (ctx.subagentRoster !== undefined) yield* ctx.subagentRoster.end;
          if (ctx.promptFiber) {
            yield* Fiber.interrupt(ctx.promptFiber);
          }
          // On the turn machine the stop is an event: the reader gets to it
          // after everything already queued (an answer and its usage, a turn's
          // end), and only then is it stopped.
          const machine = ctx.machine;
          if (machine?.senderFiber !== undefined) {
            yield* Fiber.interrupt(machine.senderFiber);
          }
          const drained =
            machine === undefined || ctx.notificationFiber === undefined
              ? false
              : yield* Effect.gen(function* () {
                  const done = yield* Deferred.make<void>();
                  yield* ctx.acp.inOrder(
                    applyTurnEvent(ctx, { type: "sessionStopping" }).pipe(
                      Effect.andThen(Deferred.succeed(done, undefined)),
                      Effect.asVoid,
                    ),
                  );
                  return Option.isSome(
                    yield* Deferred.await(done).pipe(Effect.timeoutOption(ACP_STOP_DRAIN_LIMIT)),
                  );
                });
          if (ctx.notificationFiber) {
            yield* Fiber.interrupt(ctx.notificationFiber);
          }
          if (machine !== undefined) {
            // A reader that never got there: the stop is stepped here instead.
            if (!drained) yield* applyTurnEvent(ctx, { type: "sessionStopping" });
            for (const [id, caller] of machine.callers) {
              machine.callers.delete(id);
              yield* Deferred.succeed(caller.reply, { rejected: "no-active-turn" });
              if (caller.prompt.delivered !== undefined) {
                yield* Deferred.succeed(caller.prompt.delivered, false);
              }
            }
            // Nothing more goes out: a prompt not yet written never will be.
            for (const sent of machine.prompts.values()) {
              if (sent.delivered !== undefined) yield* Deferred.succeed(sent.delivered, false);
            }
          }

          yield* seam({ point: "processTeardown" });
          yield* Effect.ignore(Scope.close(ctx.scope, Exit.void));
          sessions.delete(ctx.threadId);
          yield* Deferred.succeed(ctx.closed, undefined);
          yield* offerRuntimeEvent({
            type: "session.exited",
            ...(yield* makeEventStamp()),
            provider: PROVIDER,
            threadId: ctx.threadId,
            payload: { exitKind, ...exit },
          });
        }).pipe(
          // Once `ctx.stopped` is set, interrupting teardown (for example cancelling a
          // workspace switch) must still close the scope so the child process and any
          // LaunchGate hold are never stranded.
          Effect.ensuring(
            Effect.gen(function* () {
              yield* Effect.ignore(Scope.close(ctx.scope, Exit.void));
              sessions.delete(ctx.threadId);
              yield* Deferred.succeed(ctx.closed, undefined);
            }),
          ),
        );
      });

    /**
     * Tells the descriptor when the agent answered `auth_required`, given the
     * ACP error or the adapter error that wraps it. Never fails or dies: a
     * turn must complete whatever the hook does.
     */
    const notifyAuthRequired = (error: unknown): Effect.Effect<void> => {
      const onAuthRequired = descriptor.onAuthRequired;
      if (!onAuthRequired || !isAuthRequiredFailure(error)) return Effect.void;
      return Effect.suspend(() => onAuthRequired(settings)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("ACP onAuthRequired hook failed", {
            provider: PROVIDER,
            cause: Cause.pretty(cause),
          }),
        ),
      );
    };

    const applyRequestedSessionConfiguration = (input: {
      readonly runtime: AcpSessionRuntimeShape;
      readonly threadId: ThreadId;
      readonly runtimeMode: RuntimeMode;
      readonly interactionMode: ProviderInteractionMode | undefined;
      /** A side runtime keeps the mode it started in: its lockdown. */
      readonly lockedDown: boolean;
      readonly modelSelection:
        | {
            readonly model: string;
            readonly options?: ReadonlyArray<ProviderOptionSelection> | null | undefined;
          }
        | undefined;
      readonly onModelOptionsReady?: (
        configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
      ) => void;
    }): Effect.Effect<void, ProviderAdapterError> =>
      Effect.gen(function* () {
        if (input.modelSelection) {
          yield* applyAcpModelSelection({
            descriptor,
            runtime: input.runtime,
            model: input.modelSelection.model,
            selections: input.modelSelection.options,
            mapError: ({ cause }) =>
              mapAcpToAdapterError(PROVIDER, input.threadId, "session/set_config_option", cause),
            ...(input.onModelOptionsReady !== undefined
              ? { onModelOptionsReady: input.onModelOptionsReady }
              : {}),
          });
        }

        // Native controls: the agent's mode is the user's to pick (an option),
        // never inferred from the runtime mode.
        if (descriptor.sessionControls === "native" || input.lockedDown) {
          return;
        }
        const modeState = yield* input.runtime.getModeState;
        const mappedModeId = descriptor.agentModeFor?.({
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          availableModeIds: modeState?.availableModes.map((mode) => mode.id) ?? [],
        });
        const requestedModeId =
          mappedModeId !== undefined &&
          modeState?.availableModes.some((mode) => mode.id === mappedModeId)
            ? mappedModeId
            : resolveRequestedAcpModeId({
                interactionMode: input.interactionMode,
                runtimeMode: input.runtimeMode,
                modeState,
              });
        if (!requestedModeId) {
          return;
        }
        yield* input.runtime
          .setMode(requestedModeId)
          .pipe(
            Effect.mapError((cause) =>
              mapAcpToAdapterError(PROVIDER, input.threadId, "session/set_mode", cause),
            ),
          );
        // An agent can also answer `auth_required` to a model or option change.
      }).pipe(Effect.tapError(notifyAuthRequired));

    const startSession: AcpAdapterShape["startSession"] = (input) =>
      withThreadLock(
        input.threadId,
        Effect.gen(function* () {
          if (input.provider !== undefined && input.provider !== PROVIDER) {
            return yield* new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "startSession",
              issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
            });
          }
          // A side answer must be read-only for certain. Only an agent whose
          // descriptor can lock it down here runs one, and always fresh: its
          // locked-down process can't reach the conversation it would fork.
          const lockdown = input.lockdown;
          const sideRuntime = lockdown === undefined ? undefined : descriptor.sideRuntime;
          if (
            lockdown !== undefined &&
            (sideRuntime === undefined ||
              (!driverAnswersOnTheSide(descriptor.driverKind) &&
                !(lockdown === "side-review" && descriptor.supportsReview?.(settings))))
          ) {
            return yield* new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "startSession",
              issue: "This provider cannot answer on the side while another agent works.",
            });
          }
          if (lockdown !== undefined && input.forkFrom !== undefined) {
            return yield* new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "startSession",
              issue:
                "A side answer from this provider starts fresh; it can't fork the conversation.",
            });
          }
          if (!input.cwd?.trim()) {
            return yield* new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "startSession",
              issue: "cwd is required and must be non-empty.",
            });
          }

          const cwd = path.resolve(input.cwd.trim());
          const realCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
          const boundModelSelection =
            input.modelSelection?.instanceId === boundInstanceId ? input.modelSelection : undefined;
          const existing = sessions.get(input.threadId);
          if (existing && !existing.stopped) {
            yield* stopSessionInternal(existing);
          }
          const startedExtensionsGeneration = extensionsGeneration;

          const pendingApprovals = new Map<ApprovalRequestId, PendingApproval>();
          /**
           * The approvals waiting on the user, by the tool call they ask
           * about: an update that changes what one is for asks it again.
           */
          const openApprovals = new Map<
            string,
            { readonly reask: (latest: AcpToolCallState) => Effect.Effect<void> }
          >();
          /** Tool call ids with a permission request currently in flight (before openApprovals is populated). */
          const pendingPermissionToolCalls = new Map<string, number>();
          const pendingUserInputs = new Map<ApprovalRequestId, PendingUserInput>();
          let ctx!: AcpSessionContext;

          const sameCheckoutCwd = (candidateCwd: string | undefined) =>
            Effect.gen(function* () {
              if (candidateCwd === undefined) return true;
              const resolvedCandidate = path.resolve(candidateCwd);
              const realCandidate = yield* fileSystem
                .realPath(resolvedCandidate)
                .pipe(Effect.orElseSucceed(() => resolvedCandidate));
              return areFilesystemPathsEqual(realCandidate, realCwd);
            });
          const resumed = parseAcpResumeCursor(input.resumeCursor);
          // A session the agent can no longer continue is not reopened: the
          // thread starts a new one with its history, as after a failed resume.
          const lostSession =
            resumed !== undefined && lostSessions.has(resumed.sessionId)
              ? resumed.sessionId
              : undefined;
          const recordedResumeCwd =
            resumed === undefined
              ? undefined
              : (resumed.cwd ??
                input.resumeCursorCwd ??
                (existing !== undefined && existing.acpSessionId === resumed.sessionId
                  ? existing.canonicalCwd
                  : undefined) ??
                (historyBySession.get(resumed.sessionId)?.cwd || undefined));
          const resumeCwdMismatch =
            descriptor.resumeRequiresSameCwd === true &&
            lostSession === undefined &&
            resumed !== undefined &&
            recordedResumeCwd !== undefined &&
            !(yield* sameCheckoutCwd(recordedResumeCwd));
          const resumeSessionId =
            lostSession === undefined && !resumeCwdMismatch ? resumed?.sessionId : undefined;
          if (resumeCwdMismatch && input.resumePolicy !== "required") {
            yield* Effect.logInfo("acp.resume.fresh-session-for-cwd-change", {
              provider: PROVIDER,
              threadId: input.threadId,
              previousSessionId: resumed.sessionId,
              previousCwd: recordedResumeCwd,
              cwd,
            });
          }
          if (input.resumePolicy === "required" && resumeSessionId === undefined) {
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "session/start",
              detail: resumeCwdMismatch
                ? `${descriptor.presentation.displayName} cannot resume that saved session in a different working directory.`
                : `${descriptor.presentation.displayName} cannot resume that saved session.`,
            });
          }
          // A native fork opens on the agent's copy of the source conversation,
          // up to the boundary. One it can't make exactly (a boundary it can't
          // place, or one before the first prompt) fails here, and the caller
          // seeds the thread from its transcript instead.
          const conversationHistory = descriptor.conversationHistory;
          let forkSession:
            | ((request: AcpRawRequest) => Effect.Effect<string, EffectAcpErrors.AcpError>)
            | undefined;
          let standardForkSession: { readonly sessionId: string } | undefined;
          let standardForkBoundaryCheck:
            | {
                readonly sourceSessionId: string;
                readonly forkFrom: NonNullable<(typeof input)["forkFrom"]>;
                readonly fallbackSource:
                  | { readonly history: ReadonlyArray<AcpHistoryEntry> }
                  | undefined;
              }
            | undefined;
          const validateStandardForkSource = (
            check: NonNullable<typeof standardForkBoundaryCheck>,
            failureIssue: string,
          ) =>
            Effect.gen(function* () {
              if (lostSessions.has(check.sourceSessionId)) {
                return yield* new ProviderAdapterValidationError({
                  provider: PROVIDER,
                  operation: "startSession",
                  issue: "This conversation can no longer be forked.",
                });
              }
              const latestSource =
                historyBySession.get(check.sourceSessionId) ?? check.fallbackSource;
              const rewindTo = forkRewindPosition(latestSource?.history, check.forkFrom);
              if (rewindTo !== undefined) {
                return yield* new ProviderAdapterValidationError({
                  provider: PROVIDER,
                  operation: "startSession",
                  issue: failureIssue,
                });
              }
              const sourceRunning = Array.from(sessions.values()).some(
                (candidate) =>
                  !candidate.stopped &&
                  candidate.acpSessionId === check.sourceSessionId &&
                  (candidate.activeTurnId !== undefined ||
                    (candidate.machine !== undefined && workPending(candidate.machine.state))),
              );
              if (sourceRunning) {
                return yield* new ProviderAdapterValidationError({
                  provider: PROVIDER,
                  operation: "startSession",
                  issue: "Cannot fork while the source conversation is still running.",
                });
              }
            });
          let forkNewest: number | undefined;
          if (input.forkFrom !== undefined) {
            const sourceSessionId = input.forkFrom.providerThreadId;
            if (lostSessions.has(sourceSessionId)) {
              return yield* new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "startSession",
                issue: "This conversation can no longer be forked.",
              });
            }
            const persistedSource =
              input.forkFrom.sourceResumeCursor !== undefined
                ? parseAcpResumeCursor(input.forkFrom.sourceResumeCursor)
                : undefined;
            const matchedPersistedSource =
              persistedSource !== undefined && persistedSource.sessionId === sourceSessionId
                ? persistedSource
                : undefined;
            const source =
              historyBySession.get(sourceSessionId) ??
              (matchedPersistedSource !== undefined
                ? {
                    history: matchedPersistedSource.history,
                    newest: matchedPersistedSource.newestPosition,
                    cwd: matchedPersistedSource.cwd ?? "",
                  }
                : undefined);
            const liveSourceCwd = Array.from(sessions.values()).find(
              (candidate) => candidate.acpSessionId === sourceSessionId,
            )?.canonicalCwd;
            const forkSourceCwd =
              (source?.cwd || undefined) ??
              matchedPersistedSource?.cwd ??
              input.forkSourceCwd ??
              liveSourceCwd;
            if (
              descriptor.resumeRequiresSameCwd === true &&
              forkSourceCwd !== undefined &&
              !(yield* sameCheckoutCwd(forkSourceCwd))
            ) {
              return yield* new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "startSession",
                issue: `${descriptor.presentation.displayName} can only fork a session within its own working directory.`,
              });
            }
            if (conversationHistory !== undefined) {
              const rewindTo = forkRewindPosition(source?.history, input.forkFrom);
              if (rewindTo === "unknown" || rewindTo === 0) {
                return yield* new ProviderAdapterValidationError({
                  provider: PROVIDER,
                  operation: "startSession",
                  issue: "This conversation can't be forked at that turn.",
                });
              }
              const throughPosition = rewindTo === undefined ? undefined : rewindTo - 1;
              forkSession = (request) =>
                conversationHistory.fork({
                  request,
                  sessionId: sourceSessionId,
                  sourceCwd: source?.cwd || cwd,
                  cwd,
                  throughPosition,
                });
              // The copy lists the source's prompts, up to the boundary.
              forkNewest = throughPosition ?? source?.newest;
            } else {
              if (supportsStandardFork === false) {
                return yield* new ProviderAdapterValidationError({
                  provider: PROVIDER,
                  operation: "startSession",
                  issue: `${descriptor.presentation.displayName} does not support native session forking.`,
                });
              }
              // Standard ACP `session/fork` (without a per-turn cursor) copies the
              // whole source session. Only allow it when the boundary matches the
              // end of the source session and no turn is running on it.
              standardForkBoundaryCheck = {
                sourceSessionId,
                forkFrom: input.forkFrom,
                fallbackSource: source,
              };
              yield* validateStandardForkSource(
                standardForkBoundaryCheck,
                "This conversation can't be forked at that turn.",
              );
              standardForkSession = { sessionId: sourceSessionId };
            }
          }
          const isFork = forkSession !== undefined || standardForkSession !== undefined;
          const acpNativeLoggers = makeAcpNativeLoggers({
            nativeEventLogger,
            provider: PROVIDER,
            threadId: input.threadId,
          });
          const effectiveSettings = options?.resolveSettings
            ? yield* options.resolveSettings
            : settings;
          // The browser the user has open, offered as tools: the same HTTP
          // endpoint Codex and Claude use, with a credential naming the thread
          // because the tools take no thread argument. In a room, the room
          // tools too, on the same credential. Neither when the agent cannot
          // reach this machine's loopback (fx under WSL). The credential dies
          // with the session's scope.
          const reachesHost = descriptor.reachesHostLoopback?.(process.platform) !== false;
          const roomToolsRequested = input.roomTools === true;
          // The room endpoint, with every room tool its kind allows or the app
          // guide alone (roomEndpointGrant). A side runtime gets only the
          // room's read tools: no browser, pages, commands or schedules.
          const sideKind = roomSideKindOf(lockdown);
          const roomGrant = roomEndpointGrant(input, sideKind);
          // The page tools ride the same credential. Agents that advertise a
          // session system-prompt extension and `additionalDirectories` receive
          // Threadlines' instructions and the thread's page assets folder at
          // session start; others rely on tool descriptions and misplaced-image errors.
          const agentPagesRequested = input.agentPages === true && lockdown === undefined;
          // `ask_user_to_run` likewise: its description carries the rules.
          const commandRequestsRequested = input.commandRequests === true && lockdown === undefined;
          // The device tools likewise.
          const deviceToolsRequested = input.deviceTools === true && lockdown === undefined;
          // Native Mac computer-use and real Chrome tools likewise.
          const computerToolsRequested = input.computerTools === true && lockdown === undefined;
          // Run user MCP server resolution, worktree detection, and page-asset
          // folder setup in parallel before checking for a thread-scoped standby
          // or minting credentials and spawning.
          const { rawPreloadedUserMcpServers, runsInManagedWorktree, pageAssets } =
            yield* Effect.all(
              {
                rawPreloadedUserMcpServers:
                  lockdown === undefined && descriptor.resolveSessionMcpServers !== undefined
                    ? descriptor.resolveSessionMcpServers({
                        settings: effectiveSettings,
                        cwd,
                        environment: options?.environment,
                      })
                    : Effect.succeed<ReadonlyArray<EffectAcpSchema.McpServer>>([]),
                runsInManagedWorktree:
                  lockdown === undefined
                    ? isLinkedWorktreeCheckout(cwd).pipe(
                        Effect.provideService(FileSystem.FileSystem, fileSystem),
                      )
                    : Effect.succeed(false),
                pageAssets: agentPagesRequested
                  ? ensurePageAssetsDir(parseSessionKey(input.threadId).threadId).pipe(
                      Effect.map((dir): string | undefined => dir),
                      Effect.orElseSucceed(() => undefined),
                    )
                  : Effect.succeed<string | undefined>(undefined),
              },
              { concurrency: "unbounded" },
            );
          const reservedBaseMcpNames = new Set<string>([
            BROWSER_MCP_SERVER_NAME.toLowerCase(),
            ROOM_MCP_SERVER_NAME.toLowerCase(),
            PAGES_MCP_SERVER_NAME.toLowerCase(),
            COMMANDS_MCP_SERVER_NAME.toLowerCase(),
            DEVICE_MCP_SERVER_NAME.toLowerCase(),
            COMPUTER_MCP_SERVER_NAME.toLowerCase(),
          ]);
          const preloadedUserMcpServers = rawPreloadedUserMcpServers.filter((server) => {
            const lower = server.name.trim().toLowerCase();
            if (!lower || reservedBaseMcpNames.has(lower)) return false;
            reservedBaseMcpNames.add(lower);
            return true;
          });
          const preloadedMcpServerNames = new Set(
            preloadedUserMcpServers.map((server) => server.name),
          );
          const promptSuggestionsAllowed =
            lockdown === undefined && input.promptSuggestions !== false;
          const advertisePromptSuggestions =
            promptSuggestionsAllowed && (yield* isNativePromptSuggestionsEnabled);
          const poolInfo =
            lockdown === undefined
              ? resolveStandbyPoolInfo({
                  effectiveSettings,
                  runtimeMode: input.runtimeMode,
                  cwd,
                  realCwd,
                  extensionsGeneration: startedExtensionsGeneration,
                  advertisePromptSuggestions,
                })
              : undefined;
          const standbyFingerprint =
            poolInfo === undefined && descriptor.standbyWarmUp === true && lockdown === undefined
              ? JSON.stringify({
                  cwd,
                  runtimeMode: input.runtimeMode,
                  extensionsGeneration: startedExtensionsGeneration,
                  settings: effectiveSettings,
                  advertisePromptSuggestions,
                  roomToolsRequested,
                  roomAttach: roomGrant.attach,
                  roomGuideOnly: roomGrant.guideOnly,
                  scheduledRunTools: input.scheduledRunTools === true,
                  scheduleTools: input.scheduleTools === true,
                  agentPagesRequested,
                  commandRequestsRequested,
                  deviceToolsRequested,
                  computerToolsRequested: computerStandbyKey(computerToolsRequested),
                  projectInstructions: input.projectInstructions ?? "",
                  runsInManagedWorktree,
                  preloadedMcp: [...preloadedUserMcpServers].sort((a, b) =>
                    a.name.localeCompare(b.name),
                  ),
                })
              : undefined;
          // Register the cleanup finalizer before adopting a standby so
          // interruption between `take` and session registration never strands
          // an adopted standby process.
          let ownedScope: Scope.Closeable | undefined;
          let sessionScopeTransferred = false;
          yield* Effect.addFinalizer(() =>
            sessionScopeTransferred || ownedScope === undefined
              ? Effect.void
              : Scope.close(ownedScope, Exit.void),
          );
          const rawAdoptedStandby =
            standbyFingerprint !== undefined || poolInfo !== undefined
              ? yield* standbyRuntimes.take(
                  input.threadId,
                  standbyFingerprint ?? "",
                  poolInfo?.poolKey,
                  (scope) => {
                    ownedScope = scope;
                    if (poolInfo !== undefined) {
                      poolWarmedByThreadId = undefined;
                    }
                  },
                )
              : yield* standbyRuntimes.discard(input.threadId).pipe(Effect.as(undefined));
          const adoptedStandby =
            rawAdoptedStandby !== undefined &&
            !(rawAdoptedStandby.value.acp.hasExited
              ? yield* rawAdoptedStandby.value.acp.hasExited
              : false)
              ? rawAdoptedStandby
              : rawAdoptedStandby !== undefined
                ? yield* Scope.close(rawAdoptedStandby.scope, Exit.void).pipe(
                    Effect.ignore,
                    Effect.tap(() =>
                      Effect.sync(() => {
                        ownedScope = undefined;
                      }),
                    ),
                    Effect.as(undefined),
                  )
                : undefined;

          const sessionScope = adoptedStandby
            ? adoptedStandby.scope
            : yield* Effect.uninterruptible(
                Scope.make("sequential").pipe(
                  Effect.tap((scope) =>
                    Effect.sync(() => {
                      ownedScope = scope;
                    }),
                  ),
                ),
              );
          if (options?.launchGate !== undefined) {
            const gateClosedError = () =>
              new ProviderAdapterProcessError({
                provider: PROVIDER,
                threadId: input.threadId,
                detail: `${descriptor.presentation.displayName} is busy updating its sign-in or workspace. Try again in a moment.`,
              });
            if (adoptedStandby !== undefined) {
              // The adopted standby's scope already holds the gate; reject if the
              // gate closed before adoption completed (the finalizer above releases it).
              if (options.launchGate.busy) {
                return yield* gateClosedError();
              }
            } else {
              yield* holdLaunchGate(options.launchGate, gateClosedError).pipe(
                Effect.provideService(Scope.Scope, sessionScope),
              );
            }
          }
          const adoptedThreadStandby =
            adoptedStandby !== undefined && !adoptedStandby.value.pooled
              ? adoptedStandby.value
              : undefined;

          const credential = adoptedThreadStandby
            ? adoptedThreadStandby.credential
            : reachesHost && (lockdown === undefined || roomGrant.attach)
              ? yield* mcpSessionRegistry.credentialFor({
                  sessionKey: input.threadId,
                  browser: lockdown === undefined,
                  room: roomGrant.attach,
                  pages: agentPagesRequested,
                  commands: commandRequestsRequested,
                  device: deviceToolsRequested,
                  computer: computerToolsRequested,
                  ...(sideKind !== undefined ? { sideKind } : {}),
                  scheduledRun: lockdown === undefined && input.scheduledRunTools === true,
                  guideOnly: roomGrant.guideOnly,
                  ...(initialCompactDeferredMcpTools(descriptor, lockdown)
                    ? { compactDeferredTools: true }
                    : {}),
                })
              : undefined;
          if (!adoptedThreadStandby && credential !== undefined) {
            yield* Scope.addFinalizer(
              sessionScope,
              mcpSessionRegistry.revoke(input.threadId, credential.generation),
            );
          }
          const authorization = [
            { name: "Authorization", value: `Bearer ${credential?.token ?? ""}` },
          ];
          const mcpElicitationBridge =
            credential !== undefined && lockdown === undefined
              ? {
                  url: mcpElicitationEndpointUrl(serverConfig.port),
                  authorization: `Bearer ${credential.token}`,
                }
              : undefined;
          const mcpServers: Array<EffectAcpSchema.McpServer> =
            credential === undefined
              ? []
              : [
                  ...(lockdown === undefined
                    ? [
                        {
                          type: "http" as const,
                          name: BROWSER_MCP_SERVER_NAME,
                          url: mcpEndpointUrl(serverConfig.port),
                          headers: authorization,
                        },
                      ]
                    : []),
                  ...(roomGrant.attach
                    ? [
                        {
                          type: "http" as const,
                          name: ROOM_MCP_SERVER_NAME,
                          url: mcpRoomEndpointUrl(serverConfig.port),
                          headers: authorization,
                        },
                      ]
                    : []),
                  ...(agentPagesRequested
                    ? [
                        {
                          type: "http" as const,
                          name: PAGES_MCP_SERVER_NAME,
                          url: mcpPagesEndpointUrl(serverConfig.port),
                          headers: authorization,
                        },
                      ]
                    : []),
                  ...(commandRequestsRequested
                    ? [
                        {
                          type: "http" as const,
                          name: COMMANDS_MCP_SERVER_NAME,
                          url: mcpCommandsEndpointUrl(serverConfig.port),
                          headers: authorization,
                        },
                      ]
                    : []),
                  ...(deviceToolsRequested
                    ? [
                        {
                          type: "http" as const,
                          name: DEVICE_MCP_SERVER_NAME,
                          url: mcpDeviceEndpointUrl(serverConfig.port),
                          headers: authorization,
                        },
                      ]
                    : []),
                  ...(computerToolsRequested
                    ? [
                        {
                          type: "http" as const,
                          name: COMPUTER_MCP_SERVER_NAME,
                          url: mcpComputerEndpointUrl(serverConfig.port),
                          headers: authorization,
                        },
                      ]
                    : []),
                ];
          const bridgedPreloadedUserMcpServers =
            mcpElicitationBridge !== undefined
              ? preloadedUserMcpServers.map((server) =>
                  attachElicitationBridgeToStdioServer(server, mcpElicitationBridge),
                )
              : preloadedUserMcpServers;
          const sessionMcpServers: ReadonlyArray<EffectAcpSchema.McpServer> =
            bridgedPreloadedUserMcpServers.length > 0
              ? [...mcpServers, ...bridgedPreloadedUserMcpServers]
              : mcpServers;

          // A side runtime's process is the descriptor's locked-down one; what
          // it sets up (a throwaway home) goes with the session's scope.
          const side =
            sideRuntime === undefined || lockdown === undefined
              ? undefined
              : yield* sideRuntime({
                  settings: effectiveSettings,
                  cwd,
                  readRoots: input.reviewReadRoots ?? [],
                  environment: options?.environment ?? process.env,
                  kind: lockdown === "side-review" ? "review" : "ask",
                  childProcessSpawner,
                }).pipe(
                  Effect.provideService(Scope.Scope, sessionScope),
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapterProcessError({
                        provider: PROVIDER,
                        threadId: input.threadId,
                        detail: cause.message,
                        cause,
                      }),
                  ),
                );
          const sessionCwd =
            side?.sessionCwd ??
            (descriptor.resolveSessionCwd ? descriptor.resolveSessionCwd(cwd) : cwd);
          const sessionPageAssetsDir =
            pageAssets !== undefined
              ? descriptor.resolveSessionCwd
                ? descriptor.resolveSessionCwd(pageAssets)
                : pageAssets
              : undefined;
          const runtimeDescriptor =
            side === undefined ? descriptor : { ...descriptor, spawn: () => side.spawn };
          if (adoptedThreadStandby) {
            adoptedThreadStandby.revisedCheckRef.current = (toolCallId) =>
              openApprovals.has(toolCallId) || pendingPermissionToolCalls.has(toolCallId);
            adoptedThreadStandby.pageAssetsRef.current = pageAssets;
          }
          const onInitialized =
            lockdown === undefined
              ? (initializeResult: EffectAcpSchema.InitializeResponse) => {
                  supportsStandardFork =
                    initializeResult.agentCapabilities?.sessionCapabilities?.fork !== undefined &&
                    initializeResult.agentCapabilities?.sessionCapabilities?.fork !== null;
                }
              : undefined;
          const resolveSessionSetup = makeResolveSessionSetup({
            threadId: input.threadId,
            credential,
            lockdown,
            cwd,
            realCwd,
            sessionCwd,
            getPageAssets: () =>
              pageAssets !== undefined && sessionPageAssetsDir !== undefined
                ? { pageAssets, sessionPageAssetsDir }
                : undefined,
            roomGrant,
            roomToolsRequested,
            scheduleTools: input.scheduleTools === true,
            runsInManagedWorktree,
            projectInstructions: input.projectInstructions,
            projectInstructionsWithoutNoteTools: input.projectInstructionsWithoutNoteTools,
            legacyProjectBriefHash:
              resumeSessionId !== undefined && !isFork ? resumed?.projectBriefHash : undefined,
            preloadedMcpServerNames,
          });
          const acp = adoptedStandby
            ? adoptedStandby.value.acp
            : yield* makeAcpProviderRuntime(runtimeDescriptor, {
                settings: effectiveSettings,
                ...sessionEnvironment(options?.environment, input.worktreeEnvironment),
                childProcessSpawner,
                cwd: side?.sessionCwd ?? cwd,
                ...(standardForkSession !== undefined
                  ? { standardForkSession }
                  : forkSession !== undefined
                    ? { forkSession }
                    : resumeSessionId
                      ? {
                          resumeSessionId,
                          ...(input.resumePolicy !== undefined
                            ? { resumePolicy: input.resumePolicy }
                            : {}),
                        }
                      : {}),
                ...(onInitialized !== undefined ? { onInitialized } : {}),
                clientInfo: THREADLINES_ACP_CLIENT_INFO,
                mcpServers: sessionMcpServers,
                ...(preloadedMcpServerNames.size > 0 ? { preloadedMcpServerNames } : {}),
                ...(mcpElicitationBridge !== undefined ? { mcpElicitationBridge } : {}),
                ...(lockdown === undefined ? { advertiseCompaction: true } : {}),
                ...(advertisePromptSuggestions ? { advertisePromptSuggestions: true } : {}),
                resolveSessionSetup,
                runtimeMode: input.runtimeMode,
                ...(descriptor.agentTurns || descriptor.turnMachine
                  ? { liveOutsidePrompt: true }
                  : {}),
                ...(descriptor.turnMachine ? { trackSilentToolCalls: true } : {}),
                // An open approval must hear of an update that changes only what it would authorize.
                reportRevisedToolCalls: (toolCallId) =>
                  openApprovals.has(toolCallId) || pendingPermissionToolCalls.has(toolCallId),
                ...acpNativeLoggers,
              }).pipe(
                Effect.provideService(Scope.Scope, sessionScope),
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapterProcessError({
                      provider: PROVIDER,
                      threadId: input.threadId,
                      detail: cause.message,
                      cause,
                    }),
                ),
              );
          if (!adoptedThreadStandby && acp.process !== undefined) {
            yield* processes.track(input.threadId, acp.process);
          }

          /**
           * Shows a request from the agent in order with the output before it,
           * naming the turn running there, and resolves with that turn once
           * shown. While the reader waits on a prompt's answer to open a turn
           * the agent began, it shows at once under that turn instead: the
           * agent may hold the answer back until this request is answered.
           * A queued show can't end up behind a hand-off for an agent that
           * announces each turn before its requests and answers a prompt when
           * it finishes, as Grok (the one agent with turns of its own) does.
           */
          const showRequest = (show: (turnId: TurnId | undefined) => Effect.Effect<void>) =>
            Effect.gen(function* () {
              const shown = yield* Deferred.make<TurnId | undefined>();
              const showAs = (turnId: TurnId | undefined) =>
                show(turnId).pipe(Effect.andThen(Deferred.succeed(shown, turnId)), Effect.asVoid);
              const context = ctx;
              const ahead = context?.agentTurnAhead;
              if (context === undefined) {
                yield* showAs(undefined);
              } else if (ahead?.after !== undefined && context.openPrompt === ahead.after) {
                yield* showAs(ahead.turnId);
              } else {
                yield* acp.inOrder(
                  Effect.gen(function* () {
                    // On the turn machine a request is an event: with no
                    // turn running (a wake asks for a permission) it opens
                    // one of the agent's own, and no quiet limit runs while
                    // it waits on the user.
                    if (context.machine !== undefined) {
                      yield* applyTurnEvent(context, {
                        type: "requestOpened",
                        newTurnId: crypto.randomUUID(),
                      });
                    }
                    yield* showAs(context.activeTurnId);
                  }),
                );
              }
              return shown;
            });

          // A side runtime never reaches the user: its questions go unanswered
          // at once (no answers reads as declined), and nothing is shown.
          const requestUserInput = (request: {
            readonly method: string;
            readonly payload: unknown;
            readonly questions: Parameters<AcpExtensionContext["requestUserInput"]>[0]["questions"];
            readonly elicitation?: McpElicitation;
          }): Effect.Effect<ProviderUserInputAnswers> =>
            Effect.gen(function* () {
              if (lockdown !== undefined) {
                yield* logNative(input.threadId, `${request.method} (declined: side answer)`, {});
                return {};
              }
              const requestId = ApprovalRequestId.make(crypto.randomUUID());
              const runtimeRequestId = RuntimeRequestId.make(requestId);
              const answers = yield* Deferred.make<ProviderUserInputAnswers>();
              let shownEmitted = false;
              let shownTurnId: TurnId | undefined;
              let interrupted = false;
              pendingUserInputs.set(requestId, {
                answers,
                ...(request.elicitation ? { elicitation: request.elicitation } : {}),
              });
              const shown = yield* showRequest((turnId) =>
                Effect.gen(function* () {
                  if (interrupted) return;
                  shownEmitted = true;
                  shownTurnId = turnId;
                  yield* offerRuntimeEvent({
                    type: "user-input.requested",
                    ...(yield* makeEventStamp()),
                    provider: PROVIDER,
                    threadId: input.threadId,
                    turnId,
                    requestId: runtimeRequestId,
                    payload: {
                      questions: request.questions,
                      ...(request.elicitation ? { elicitation: request.elicitation } : {}),
                    },
                    ...(extensionSource
                      ? {
                          raw: {
                            source: extensionSource,
                            method: request.method,
                            payload: request.payload,
                          },
                        }
                      : {}),
                  });
                }),
              );
              const resolved = yield* Deferred.await(answers).pipe(
                Effect.onInterrupt(() => {
                  interrupted = true;
                  return shownEmitted
                    ? Effect.gen(function* () {
                        yield* offerRuntimeEvent({
                          type: "user-input.resolved",
                          ...(yield* makeEventStamp()),
                          provider: PROVIDER,
                          threadId: input.threadId,
                          turnId: shownTurnId,
                          requestId: runtimeRequestId,
                          payload: { answers: {} },
                        });
                      })
                    : Effect.void;
                }),
                Effect.ensuring(
                  Effect.suspend(() => {
                    pendingUserInputs.delete(requestId);
                    return closeMachineRequest(ctx);
                  }),
                ),
              );
              const turnId = yield* Deferred.await(shown);
              yield* offerRuntimeEvent({
                type: "user-input.resolved",
                ...(yield* makeEventStamp()),
                provider: PROVIDER,
                threadId: input.threadId,
                turnId,
                requestId: runtimeRequestId,
                payload: { answers: resolved },
              });
              return resolved;
            });

          if (credential !== undefined && lockdown === undefined) {
            yield* mcpElicitationBroker.register(
              input.threadId,
              credential.generation,
              (brokerRequest) =>
                Effect.gen(function* () {
                  yield* logNative(input.threadId, "mcp/elicitation/create", brokerRequest);
                  const elicitation = mcpElicitationPrompt({
                    serverName: brokerRequest.serverName,
                    message: brokerRequest.message,
                    ...(brokerRequest.mode !== undefined ? { mode: brokerRequest.mode } : {}),
                    ...(brokerRequest.url !== undefined ? { url: brokerRequest.url } : {}),
                    ...(brokerRequest.requestedSchema !== undefined
                      ? { requestedSchema: brokerRequest.requestedSchema }
                      : {}),
                  });
                  if (!elicitation) {
                    return { action: "decline" as const };
                  }
                  const answers = yield* requestUserInput({
                    method: "elicitation/create",
                    payload: brokerRequest,
                    questions: [],
                    elicitation,
                  });
                  const response = yield* Effect.try(() =>
                    mcpElicitationResponse(elicitation, answers),
                  ).pipe(
                    Effect.orElseSucceed(() => ({ action: "cancel" as const, content: null })),
                  );
                  if (response.action !== "accept") {
                    return { action: response.action };
                  }
                  return {
                    action: "accept" as const,
                    ...(response.content !== null ? { content: response.content } : {}),
                  };
                }),
            );
            yield* Scope.addFinalizer(
              sessionScope,
              mcpElicitationBroker.unregister(input.threadId, credential.generation),
            );
          }

          const extensionContext: AcpExtensionContext = {
            threadId: input.threadId,
            acp,
            sessionId: () => parseAcpResumeCursor(ctx?.session.resumeCursor)?.sessionId,
            activeTurnId: () => ctx?.activeTurnId,
            logNative: (method, payload) => logNative(input.threadId, method, payload),
            requestUserInput,
            // What the extension emits names the running turn, so it goes
            // through the reader, in order with the updates and the turns the
            // agent starts and ends around it.
            emitProposedPlan: (request) =>
              acp.inOrder(
                Effect.gen(function* () {
                  yield* offerRuntimeEvent({
                    type: "turn.proposed.completed",
                    ...(yield* makeEventStamp()),
                    provider: PROVIDER,
                    threadId: input.threadId,
                    turnId: ctx?.activeTurnId,
                    payload: { planMarkdown: request.planMarkdown },
                    ...(extensionSource
                      ? {
                          raw: {
                            source: extensionSource,
                            method: request.method,
                            payload: request.payload,
                          },
                        }
                      : {}),
                  });
                }),
              ),
            emitPlanUpdate: (request) =>
              ctx && extensionSource
                ? acp.inOrder(
                    emitPlanUpdate(
                      ctx,
                      request.plan,
                      request.payload,
                      extensionSource,
                      request.method,
                    ),
                  )
                : Effect.void,
            emitRuntimeEvent: (request) =>
              acp.inOrder(
                Effect.gen(function* () {
                  const turnId = request.event.turnId ?? ctx?.activeTurnId;
                  const event = {
                    ...request.event,
                    ...(turnId ? { turnId } : {}),
                    ...(yield* makeEventStamp()),
                    provider: PROVIDER,
                    threadId: input.threadId,
                    ...(extensionSource
                      ? {
                          raw: {
                            source: extensionSource,
                            method: request.method,
                            payload: request.payload,
                          },
                        }
                      : {}),
                  } as ProviderRuntimeEvent;
                  yield* offerRuntimeEvent(event);
                }),
              ),
            // Both run on the reader, where the notice falls: the turn's id is
            // chosen here, so a request read after the start names it at once.
            beginAgentTurn: (request) => {
              if (!ctx || ctx.suppressControlTurnOutput) return Effect.void;
              const turnId = TurnId.make(crypto.randomUUID());
              const after = ctx.openPrompt;
              ctx.agentTurnAhead = { turnId, after };
              ctx.queuedAgentTurns.push(turnId);
              return acp.markAgentTurnBoundary.pipe(
                Effect.andThen(acp.inOrder(beginAgentTurnInOrder(ctx, request, after, turnId))),
              );
            },
            endAgentTurn: (request) => {
              const context = ctx;
              if (!context || context.suppressControlTurnOutput) return Effect.void;
              context.agentTurnAhead = undefined;
              context.queuedAgentTurns.push("end");
              return acp.markAgentTurnBoundary.pipe(
                Effect.andThen(
                  acp.inOrder(
                    Effect.suspend(() => {
                      context.queuedAgentTurns.shift();
                      return closeAgentTurn(context, request.outcome, "in-order");
                    }),
                  ),
                ),
              );
            },
            reportPromptOutcome: (outcome) =>
              Effect.sync(() => {
                if (ctx && ctx.activeTurnId !== undefined && ctx.agentTurn === undefined) {
                  ctx.promptOutcome = outcome;
                }
              }),
            currentGoal: () => ctx?.goal ?? null,
            reportGoalUpdated: (request) =>
              acp.inOrder(
                Effect.gen(function* () {
                  if (!ctx) return;
                  const previous = ctx.goal;
                  const goal: RuntimeThreadGoalSnapshot =
                    previous !== null && previous.objective === request.goal.objective
                      ? { ...request.goal, createdAt: previous.createdAt }
                      : request.goal;
                  ctx.goal = goal;
                  if (ctx.goalWaiter !== undefined) {
                    const waiter = ctx.goalWaiter;
                    ctx.goalWaiter = undefined;
                    yield* Deferred.succeed(waiter, goal);
                  }
                  yield* offerRuntimeEvent({
                    type: "goal.updated",
                    ...(yield* makeEventStamp()),
                    provider: PROVIDER,
                    threadId: input.threadId,
                    payload: { goal },
                    ...(extensionSource
                      ? {
                          raw: {
                            source: extensionSource,
                            method: request.method,
                            payload: request.payload,
                          },
                        }
                      : {}),
                  });
                }),
              ),
            reportGoalCleared: (request) =>
              acp.inOrder(
                Effect.gen(function* () {
                  if (!ctx) return;
                  const hadGoal = ctx.goal !== null;
                  ctx.goal = null;
                  ctx.goalTokensTotal = 0;
                  if (ctx.goalWaiter !== undefined) {
                    const waiter = ctx.goalWaiter;
                    ctx.goalWaiter = undefined;
                    yield* Deferred.succeed(waiter, null);
                  }
                  if (!hadGoal) return;
                  yield* offerRuntimeEvent({
                    type: "goal.cleared",
                    ...(yield* makeEventStamp()),
                    provider: PROVIDER,
                    threadId: input.threadId,
                    payload: {},
                    ...(extensionSource
                      ? {
                          raw: {
                            source: extensionSource,
                            method: request.method,
                            payload: request.payload,
                          },
                        }
                      : {}),
                  });
                }),
              ),
          };

          const ElicitationCreatePayload = Schema.Struct({
            sessionId: Schema.optionalKey(Schema.String),
            mode: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
            message: Schema.String,
            requestedSchema: Schema.optionalKey(
              Schema.Union([
                Schema.Struct({
                  type: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
                  title: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
                  description: Schema.optionalKey(Schema.Union([Schema.String, Schema.Null])),
                  properties: Schema.optionalKey(
                    Schema.Union([Schema.Record(Schema.String, Schema.Unknown), Schema.Null]),
                  ),
                  required: Schema.optionalKey(
                    Schema.Union([Schema.Array(Schema.String), Schema.Null]),
                  ),
                }),
                Schema.Null,
              ]),
            ),
          });

          const handleFormElicitation = (
            method: string,
            params: {
              readonly sessionId?: string;
              readonly mode?: string | null;
              readonly message: string;
              readonly requestedSchema?: {
                readonly type?: string | null;
                readonly title?: string | null;
                readonly description?: string | null;
                readonly properties?: Readonly<Record<string, unknown>> | null;
                readonly required?: ReadonlyArray<string> | null;
              } | null;
            },
          ): Effect.Effect<
            | {
                readonly action: "accept";
                readonly content: Readonly<
                  Record<string, string | number | boolean | ReadonlyArray<string>>
                >;
              }
            | { readonly action: "decline" | "cancel" }
          > =>
            Effect.gen(function* () {
              yield* logNative(input.threadId, method, params);
              if (
                side !== undefined ||
                (params.mode !== undefined && params.mode !== null && params.mode !== "form")
              ) {
                return { action: "decline" as const };
              }
              const classified = descriptor.classifyElicitationForm?.(params);
              if (classified) {
                const answers = yield* requestUserInput({
                  method,
                  payload: params,
                  questions: classified.questions,
                });
                const message = classified.messageForAnswers?.(answers);
                if (message !== undefined && !(yield* sendAnswerInWords(ctx, message))) {
                  yield* offerRuntimeEvent({
                    type: "runtime.warning",
                    ...(yield* makeEventStamp()),
                    provider: PROVIDER,
                    threadId: input.threadId,
                    ...(ctx?.activeTurnId !== undefined ? { turnId: ctx.activeTurnId } : {}),
                    payload: {
                      message:
                        classified.questions.length === 1
                          ? `${descriptor.presentation.displayName} did not get your answer. Send it as a message.`
                          : `${descriptor.presentation.displayName} did not get your answers. Send them as a message.`,
                    },
                  });
                  return { action: "cancel" as const };
                }
                return classified.responseForAnswers(answers);
              }
              const elicitation = mcpElicitationPrompt({
                serverName: descriptor.presentation.displayName,
                message: params.message,
                mode: "form",
                requestedSchema: params.requestedSchema,
              });
              if (!elicitation) {
                return { action: "decline" as const };
              }
              const answers = yield* requestUserInput({
                method,
                payload: params,
                questions: [],
                elicitation,
              });
              const response = yield* Effect.try(() =>
                mcpElicitationResponse(elicitation, answers),
              ).pipe(Effect.orElseSucceed(() => ({ action: "cancel" as const, content: null })));
              if (response.action !== "accept") {
                return { action: response.action };
              }
              const content =
                typeof response.content === "object" &&
                response.content !== null &&
                !Array.isArray(response.content)
                  ? (response.content as Readonly<
                      Record<string, string | number | boolean | ReadonlyArray<string>>
                    >)
                  : {};
              return { action: "accept" as const, content };
            });

          const started = yield* Effect.gen(function* () {
            yield* acp.handleElicitation((params) => {
              if (
                (params.mode !== undefined && params.mode !== null && params.mode !== "form") ||
                typeof params.message !== "string"
              ) {
                return Effect.succeed({ action: "decline" as const });
              }
              const rawSchema =
                "requestedSchema" in params &&
                typeof params.requestedSchema === "object" &&
                params.requestedSchema !== null
                  ? (params.requestedSchema as {
                      readonly type?: string | null;
                      readonly title?: string | null;
                      readonly description?: string | null;
                      readonly properties?: Readonly<Record<string, unknown>> | null;
                      readonly required?: ReadonlyArray<string> | null;
                    })
                  : null;
              return handleFormElicitation("elicitation/create", {
                ...("sessionId" in params && typeof params.sessionId === "string"
                  ? { sessionId: params.sessionId }
                  : {}),
                ...(params.mode !== undefined ? { mode: params.mode } : {}),
                message: params.message,
                ...(rawSchema !== null ? { requestedSchema: rawSchema } : {}),
              });
            });
            // Legacy ACP v0.11 `session/elicitation` uses a nested `{ action }` wrapper.
            yield* acp.handleExtRequest("session/elicitation", ElicitationCreatePayload, (params) =>
              params.mode === "form"
                ? handleFormElicitation("session/elicitation", params).pipe(
                    Effect.map((action) => ({ action })),
                  )
                : Effect.succeed({ action: { action: "decline" as const } }),
            );
            if (descriptor.extensions) {
              yield* descriptor.extensions.register(extensionContext);
            }
            yield* acp.handleRequestPermission((params) => {
              // Capture speculative-start status synchronously when the request
              // arrives so a concurrent Send cannot retroactively auto-approve
              // an unsolicited request received before the first prompt.
              const receivedBeforeFirstTurn =
                ctx !== undefined ? ctx.awaitingFirstTurn : input.speculativeEarlyStart === true;
              const permissionToolCallId = params.toolCall.toolCallId;
              pendingPermissionToolCalls.set(
                permissionToolCallId,
                (pendingPermissionToolCalls.get(permissionToolCallId) ?? 0) + 1,
              );
              return Effect.gen(function* () {
                yield* logNative(input.threadId, "session/request_permission", params);
                // Never persist a side session grant or answer a question on the user's behalf.
                if (side !== undefined) {
                  const allowed =
                    side.approvals !== "decline" &&
                    !descriptor.classifyPermissionRequest?.(params) &&
                    (yield* side.approvals(params.toolCall));
                  const kind = allowed ? "allow_once" : "reject_once";
                  const once = params.options.find(
                    (option) => option.kind === kind && option.optionId.trim() !== "",
                  );
                  return once === undefined
                    ? { outcome: { outcome: "cancelled" as const } }
                    : { outcome: { outcome: "selected" as const, optionId: once.optionId } };
                }
                const selected = (optionId: string | undefined) =>
                  optionId === undefined
                    ? { outcome: { outcome: "cancelled" as const } }
                    : { outcome: { outcome: "selected" as const, optionId } };
                // A question in permission clothing goes to the user, whatever
                // the runtime mode: auto-approving would answer for them.
                const question = descriptor.classifyPermissionRequest?.(params);
                if (question) {
                  const answers = yield* requestUserInput({
                    method: "session/request_permission",
                    payload: params,
                    questions: question.questions,
                  });
                  return selected(question.optionIdForAnswers(answers));
                }
                // A request may restate only part of the call: it is read on
                // top of what the session's updates already said about it.
                const known = yield* acp.getToolCall(params.toolCall.toolCallId);
                const permissionRequest = normalizedPermissionRequest(
                  parsePermissionRequest(params, known),
                  params.toolCall,
                );
                const initialPermissionMetadata = descriptor.permissionRequestMetadata?.(
                  params,
                  permissionRequest.toolCall,
                  { source: "request" },
                );
                let latchedDefaultToNo = initialPermissionMetadata?.defaultToNo === true;
                let latchedSuppressSessionApproval =
                  initialPermissionMetadata?.suppressSessionApproval === true;
                let latchedSuppressImplicitAutoApproval =
                  initialPermissionMetadata?.suppressImplicitAutoApproval === true;
                const permissionMetadataFor = (
                  toolCall: AcpToolCallState | undefined,
                  source: "request" | "update",
                ): AcpPermissionRequestMetadata | undefined => {
                  const latest = descriptor.permissionRequestMetadata?.(params, toolCall, {
                    source,
                  });
                  if (latest?.defaultToNo === true) latchedDefaultToNo = true;
                  if (latest?.suppressSessionApproval === true) {
                    latchedSuppressSessionApproval = true;
                  }
                  if (latest?.suppressImplicitAutoApproval === true) {
                    latchedSuppressImplicitAutoApproval = true;
                  }
                  const reason = latest?.reason ?? initialPermissionMetadata?.reason;
                  if (
                    reason === undefined &&
                    !latchedDefaultToNo &&
                    !latchedSuppressSessionApproval &&
                    !latchedSuppressImplicitAutoApproval
                  ) {
                    return undefined;
                  }
                  return {
                    ...(reason !== undefined ? { reason } : {}),
                    ...(latchedDefaultToNo ? { defaultToNo: true } : {}),
                    ...(latchedSuppressSessionApproval ? { suppressSessionApproval: true } : {}),
                    ...(latchedSuppressImplicitAutoApproval
                      ? { suppressImplicitAutoApproval: true }
                      : {}),
                  };
                };
                const ownSession =
                  ctx !== undefined && String(params.sessionId) === ctx.acpSessionId;
                const planFileWrite =
                  permissionRequest.toolCall !== undefined &&
                  descriptor.planMode?.isPlanFile(
                    permissionRequest.toolCall,
                    // Only this session's own plan: a request from another
                    // session (a subagent's) never writes it unasked.
                    ownSession ? ctx.acpSessionId : undefined,
                    "approval",
                  ) === true;
                // Threadlines' own room, page, command, and device tools follow
                // the same pre-approval rule as Claude and Codex (never
                // browser or third-party MCP servers, and only when normalized
                // positively as `mcp_tool_call` with no command/edit evidence).
                const preapprovedThreadlinesMcpCall =
                  ownSession &&
                  permissionRequest.toolCall !== undefined &&
                  permissionRequest.toolCall.itemType === "mcp_tool_call" &&
                  typeof permissionRequest.toolCall.data.server === "string" &&
                  ctx.preapprovedMcpServers.has(permissionRequest.toolCall.data.server);
                // Options whose "always" outlives the session are never ours to pick.
                const offered = descriptor.isLastingPermissionOption
                  ? params.options.filter(
                      (option) => !descriptor.isLastingPermissionOption!(option),
                    )
                  : params.options;
                // Require an explicit allow_once option (never a synthetic fallback
                // for an empty options list) and no agent-native allow_always.
                const hasExplicitAllowOnce = offered.some(
                  (option) => option.kind === "allow_once" && option.optionId.trim().length > 0,
                );
                const offeredFor = (metadata: AcpPermissionRequestMetadata | undefined) =>
                  metadata?.suppressSessionApproval === true
                    ? offered.filter((option) => option.kind !== "allow_always")
                    : offered;
                const clientSessionApprovalEligibleFor = (
                  metadata: AcpPermissionRequestMetadata | undefined,
                ) =>
                  descriptor.clientSessionApprovals === true &&
                  ownSession &&
                  ctx.activeInteractionMode !== "plan" &&
                  metadata?.suppressSessionApproval !== true &&
                  !offered.some((option) => option.kind === "allow_always") &&
                  hasExplicitAllowOnce;
                const clientSessionApprovalEligible =
                  clientSessionApprovalEligibleFor(initialPermissionMetadata);
                const sessionGranted =
                  clientSessionApprovalEligible &&
                  isAcpSessionApprovalGranted(
                    permissionRequest,
                    ctx.sessionApprovalGrants,
                    ctx.cwdRoots,
                  );
                // Enforce active Agent Git rules before full-access or session
                // grants auto-approve a command, and re-check if a pending card
                // is revised. Normalized MCP tool calls (such as Antigravity's
                // `call_mcp_tool` wrapper, which arrives with `kind: "execute"`
                // and no shell command) are not shell commands and must not fail
                // closed as uninspectable.
                const evaluateAgentGitCommandPermission = (request: AcpPermissionRequest) =>
                  Effect.gen(function* () {
                    const isNormalizedMcpToolCall =
                      request.toolCall?.itemType === "mcp_tool_call" &&
                      request.toolCall.command === undefined;
                    const isCommandPermission =
                      !isNormalizedMcpToolCall &&
                      (request.kind === "execute" ||
                        request.kind === "command" ||
                        request.toolCall?.kind === "execute" ||
                        request.toolCall?.kind === "command" ||
                        request.toolCall?.itemType === "command_execution" ||
                        request.toolCall?.command !== undefined);
                    if (!isCommandPermission) {
                      return "not-command" as const;
                    }
                    const rawCommand = request.toolCall?.command?.trim();
                    const commandTruncated =
                      rawCommand !== undefined &&
                      (rawCommand.includes("\n\n[Command truncated]") ||
                        rawCommand.includes("[Earlier output truncated]\n\n"));
                    if (rawCommand && !commandTruncated) {
                      const verdict = yield* agentGitGuardLookup.checkCommand({
                        sessionKey: input.threadId,
                        command: rawCommand,
                      });
                      return verdict.allowed ? ("allowed" as const) : ("declined" as const);
                    }
                    const restricted = yield* agentGitGuardLookup.hasAnyRestriction(input.threadId);
                    return restricted ? ("uninspectable" as const) : ("allowed" as const);
                  });
                const initialGitGuard = yield* evaluateAgentGitCommandPermission(permissionRequest);
                if (initialGitGuard === "declined") {
                  return selected(acpPermissionOptionId("decline", offered));
                }
                const uninspectableRestrictedCommand = initialGitGuard === "uninspectable";
                // Full access answers each request once: an "always" option
                // would leave a standing rule behind in the agent's own store.
                // A request with no "once" to give goes to the user instead.
                // Any request received while a speculative early session was
                // waiting for the first dispatched prompt is never auto-approved.
                if (
                  !receivedBeforeFirstTurn &&
                  !uninspectableRestrictedCommand &&
                  (input.runtimeMode === "full-access" ||
                    (!latchedSuppressImplicitAutoApproval &&
                      (planFileWrite || preapprovedThreadlinesMcpCall)) ||
                    sessionGranted)
                ) {
                  const once = acpPermissionOptionId("accept", offered);
                  if (once !== undefined) {
                    if (planFileWrite && permissionRequest.toolCall && ctx) {
                      const planMarkdown = descriptor.planMode?.planMarkdown(
                        permissionRequest.toolCall,
                      );
                      if (planMarkdown !== undefined) ctx.planMarkdown = planMarkdown;
                    }
                    return selected(once);
                  }
                }
                const decision = yield* Deferred.make<ProviderApprovalDecision>();
                // The card the user can answer now: asked again under a new
                // id when what it is for changes, so the old one can't be.
                const card = {
                  requestId: ApprovalRequestId.make(crypto.randomUUID()),
                  permissionRequest,
                  updatedFromToolCall: false,
                  opened: false,
                  // The agent withdrew the request: no card may open for it.
                  interrupted: false,
                };
                const cardMetadataSource = () =>
                  card.updatedFromToolCall ? ("update" as const) : ("request" as const);
                const grantIfCovered =
                  clientSessionApprovalEligible && ctx !== undefined
                    ? () =>
                        Effect.gen(function* () {
                          const expectedRequestId = card.requestId;
                          const expectedRequest = card.permissionRequest;
                          const currentMetadata = permissionMetadataFor(
                            expectedRequest.toolCall,
                            cardMetadataSource(),
                          );
                          if (
                            !clientSessionApprovalEligibleFor(currentMetadata) ||
                            ctx.activeInteractionMode === "plan" ||
                            !isAcpSessionApprovalGranted(
                              expectedRequest,
                              ctx.sessionApprovalGrants,
                              ctx.cwdRoots,
                            )
                          ) {
                            return;
                          }
                          const currentGitGuard =
                            yield* evaluateAgentGitCommandPermission(expectedRequest);
                          if (
                            card.requestId !== expectedRequestId ||
                            card.permissionRequest !== expectedRequest
                          ) {
                            return;
                          }
                          if (currentGitGuard === "declined") {
                            yield* Deferred.succeed(decision, "decline");
                            return;
                          }
                          if (currentGitGuard === "uninspectable") {
                            return;
                          }
                          yield* Deferred.succeed(decision, "accept");
                        })
                    : undefined;
                pendingApprovals.set(card.requestId, {
                  decision,
                  kind: permissionRequest.kind,
                  ...(grantIfCovered ? { grantIfCovered } : {}),
                });
                const warningFor = (
                  kind: EffectAcpSchema.PermissionOption["kind"],
                  options: ReadonlyArray<EffectAcpSchema.PermissionOption>,
                ) => {
                  const option = options.find((candidate) => candidate.kind === kind);
                  return option ? descriptor.permissionOptionWarning?.(option) : undefined;
                };
                const decisionsForCard = (
                  metadata: AcpPermissionRequestMetadata | undefined,
                  effectiveOffered: ReadonlyArray<EffectAcpSchema.PermissionOption>,
                ) => {
                  const suppressed = metadata?.suppressSessionApproval === true;
                  const baseDecisions =
                    suppressed && offered.length > 0 && effectiveOffered.length === 0
                      ? (["cancel"] as const)
                      : suppressed && offered.length === 0
                        ? (["cancel", "decline", "accept"] as const)
                        : acpAvailableDecisions(effectiveOffered);
                  if (
                    !baseDecisions ||
                    !clientSessionApprovalEligibleFor(metadata) ||
                    baseDecisions.includes("acceptForSession") ||
                    acpSessionApprovalGrantKey(card.permissionRequest, ctx.cwdRoots) === undefined
                  ) {
                    return baseDecisions;
                  }
                  return [
                    ...baseDecisions.filter((candidate) => candidate !== "accept"),
                    "acceptForSession" as const,
                    ...(baseDecisions.includes("accept") ? (["accept"] as const) : []),
                  ];
                };
                const openCard = (turnId: TurnId | undefined) =>
                  Effect.gen(function* () {
                    const cardMetadata = permissionMetadataFor(
                      card.permissionRequest.toolCall,
                      cardMetadataSource(),
                    );
                    const effectiveOffered = offeredFor(cardMetadata);
                    const availableDecisions = decisionsForCard(cardMetadata, effectiveOffered);
                    const acceptForSessionWarning = warningFor("allow_always", effectiveOffered);
                    const acceptWarning = warningFor("allow_once", effectiveOffered);
                    // A synthesized session grant authorizes the same `allow_once`
                    // option, so it must carry any warning attached to `allow_once`.
                    const effectiveSessionWarning =
                      acceptForSessionWarning ??
                      (clientSessionApprovalEligibleFor(cardMetadata) &&
                      availableDecisions?.includes("acceptForSession")
                        ? acceptWarning
                        : undefined);
                    const decisionWarnings =
                      effectiveSessionWarning || acceptWarning
                        ? {
                            ...(acceptWarning ? { accept: acceptWarning } : {}),
                            ...(effectiveSessionWarning
                              ? { acceptForSession: effectiveSessionWarning }
                              : {}),
                          }
                        : undefined;
                    if (card.interrupted) return;
                    card.opened = true;
                    yield* offerRuntimeEvent(
                      makeAcpRequestOpenedEvent({
                        stamp: yield* makeEventStamp(),
                        provider: PROVIDER,
                        threadId: input.threadId,
                        turnId,
                        requestId: RuntimeRequestId.make(card.requestId),
                        permissionRequest: card.permissionRequest,
                        detail:
                          card.permissionRequest.detail ??
                          encodeJsonStringForDiagnostics(params)?.slice(0, 2000) ??
                          "[unserializable params]",
                        args: params,
                        ...(availableDecisions ? { availableDecisions } : {}),
                        ...(decisionWarnings ? { decisionWarnings } : {}),
                        ...(cardMetadata?.reason ? { reason: cardMetadata.reason } : {}),
                        ...(cardMetadata?.defaultToNo === true ? { defaultToNo: true } : {}),
                        source: "acp.jsonrpc",
                        method: "session/request_permission",
                        rawPayload: params,
                      }),
                    );
                  });
                const shown = yield* showRequest(openCard);
                const toolCallId = params.toolCall.toolCallId;
                const openApproval = {
                  reask: (latest: AcpToolCallState) =>
                    Effect.gen(function* () {
                      if (yield* Deferred.isDone(decision)) return;
                      const next = reaskedPermissionRequest(params, card.permissionRequest, latest);
                      if (next === undefined) return;
                      // Latch escalated safety flags and invalidate any visible
                      // card before yielding to async Git policy checks so a
                      // click on the superseded card cannot authorize `next`.
                      const nextMetadata = permissionMetadataFor(next.toolCall, "update");
                      const wasShown = yield* Deferred.isDone(shown);
                      const withdrawn = card.requestId;
                      const withdrawnPermissionRequest = card.permissionRequest;
                      if (wasShown) {
                        pendingApprovals.delete(withdrawn);
                      }
                      card.permissionRequest = next;
                      card.updatedFromToolCall = true;
                      const nextGitGuard = yield* evaluateAgentGitCommandPermission(next);
                      if (yield* Deferred.isDone(decision)) return;
                      if (nextGitGuard === "declined") {
                        yield* Deferred.succeed(decision, "decline");
                        return;
                      }
                      const nextPreapprovedMcpCall =
                        ownSession &&
                        next.toolCall !== undefined &&
                        next.toolCall.itemType === "mcp_tool_call" &&
                        typeof next.toolCall.data.server === "string" &&
                        ctx.preapprovedMcpServers.has(next.toolCall.data.server);
                      const nextPlanFileWrite =
                        next.toolCall !== undefined &&
                        descriptor.planMode?.isPlanFile(
                          next.toolCall,
                          ownSession ? ctx.acpSessionId : undefined,
                          "approval",
                        ) === true;
                      const nextSessionGranted =
                        clientSessionApprovalEligibleFor(nextMetadata) &&
                        isAcpSessionApprovalGranted(next, ctx.sessionApprovalGrants, ctx.cwdRoots);
                      if (
                        !receivedBeforeFirstTurn &&
                        nextGitGuard !== "uninspectable" &&
                        (input.runtimeMode === "full-access" ||
                          (!latchedSuppressImplicitAutoApproval &&
                            (nextPlanFileWrite || nextPreapprovedMcpCall)) ||
                          nextSessionGranted) &&
                        acpPermissionOptionId("accept", offeredFor(nextMetadata)) !== undefined
                      ) {
                        yield* Deferred.succeed(decision, "accept");
                        return;
                      }
                      if (!wasShown) {
                        // Not on screen before we updated `card.permissionRequest`:
                        // `openCard` renders `next` directly.
                        return;
                      }
                      const turnId = yield* Deferred.await(shown);
                      yield* offerRuntimeEvent(
                        makeAcpRequestResolvedEvent({
                          stamp: yield* makeEventStamp(),
                          provider: PROVIDER,
                          threadId: input.threadId,
                          turnId,
                          requestId: RuntimeRequestId.make(withdrawn),
                          permissionRequest: withdrawnPermissionRequest,
                        }),
                      );
                      if (card.interrupted) return;
                      card.opened = false;
                      card.requestId = ApprovalRequestId.make(crypto.randomUUID());
                      pendingApprovals.set(card.requestId, {
                        decision,
                        kind: next.kind,
                        ...(grantIfCovered ? { grantIfCovered } : {}),
                      });
                      yield* openCard(turnId);
                    }),
                };
                openApprovals.set(toolCallId, openApproval);
                // Gone however the wait ends (an interrupted handler included),
                // or the quiet watch would hold the agent's turn open forever.
                const resolved = yield* Deferred.await(decision).pipe(
                  Effect.onInterrupt(() =>
                    Effect.gen(function* () {
                      card.interrupted = true;
                      const { opened, requestId, permissionRequest: asked } = card;
                      // Settled too, so a card being asked again stops there.
                      yield* Deferred.succeed(decision, "cancel");
                      if (!opened) return;
                      yield* offerRuntimeEvent(
                        makeAcpRequestResolvedEvent({
                          stamp: yield* makeEventStamp(),
                          provider: PROVIDER,
                          threadId: input.threadId,
                          turnId: yield* Deferred.await(shown),
                          requestId: RuntimeRequestId.make(requestId),
                          permissionRequest: asked,
                        }),
                      );
                    }),
                  ),
                  Effect.ensuring(
                    Effect.suspend(() => {
                      pendingApprovals.delete(card.requestId);
                      if (openApprovals.get(toolCallId) === openApproval) {
                        openApprovals.delete(toolCallId);
                      }
                      return closeMachineRequest(ctx);
                    }),
                  ),
                );
                const resolvedMetadata = permissionMetadataFor(
                  card.permissionRequest.toolCall,
                  cardMetadataSource(),
                );
                const resolvedOffered = offeredFor(resolvedMetadata);
                const suppressSession = resolvedMetadata?.suppressSessionApproval === true;
                const resolvedGitGuard = yield* evaluateAgentGitCommandPermission(
                  card.permissionRequest,
                );
                const blockedByAgentGit =
                  resolvedGitGuard === "declined" &&
                  (resolved === "accept" || resolved === "acceptForSession");
                if (
                  !blockedByAgentGit &&
                  resolvedGitGuard !== "uninspectable" &&
                  resolved === "acceptForSession" &&
                  clientSessionApprovalEligibleFor(resolvedMetadata) &&
                  ctx.activeInteractionMode !== "plan"
                ) {
                  const grantKey = acpSessionApprovalGrantKey(card.permissionRequest, ctx.cwdRoots);
                  if (grantKey !== undefined) {
                    ctx.sessionApprovalGrants.add(grantKey);
                    for (const [otherId, other] of pendingApprovals) {
                      if (otherId !== card.requestId && other.grantIfCovered) {
                        yield* other.grantIfCovered();
                      }
                    }
                  }
                }
                const effectiveDecision: ProviderApprovalDecision = blockedByAgentGit
                  ? "decline"
                  : suppressSession && resolved === "acceptForSession"
                    ? "accept"
                    : resolved;
                const selectedOptionId =
                  effectiveDecision === "cancel" ||
                  (suppressSession && offered.length > 0 && resolvedOffered.length === 0)
                    ? undefined
                    : acpPermissionOptionId(effectiveDecision, resolvedOffered);
                if (
                  selectedOptionId !== undefined &&
                  (effectiveDecision === "accept" || effectiveDecision === "acceptForSession") &&
                  card.permissionRequest.toolCall !== undefined &&
                  descriptor.planMode?.isPlanFile(
                    card.permissionRequest.toolCall,
                    ownSession ? ctx.acpSessionId : undefined,
                    "approval",
                  ) === true &&
                  ctx
                ) {
                  const planMarkdown = descriptor.planMode?.planMarkdown(
                    card.permissionRequest.toolCall,
                  );
                  if (planMarkdown !== undefined) ctx.planMarkdown = planMarkdown;
                }
                const turnId = yield* Deferred.await(shown);
                yield* offerRuntimeEvent(
                  makeAcpRequestResolvedEvent({
                    stamp: yield* makeEventStamp(),
                    provider: PROVIDER,
                    threadId: input.threadId,
                    turnId,
                    requestId: RuntimeRequestId.make(card.requestId),
                    permissionRequest: card.permissionRequest,
                    decision: blockedByAgentGit ? "decline" : resolved,
                  }),
                );
                return effectiveDecision === "cancel"
                  ? { outcome: { outcome: "cancelled" as const } }
                  : selected(selectedOptionId);
              }).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    const remaining =
                      (pendingPermissionToolCalls.get(permissionToolCallId) ?? 1) - 1;
                    if (remaining <= 0) {
                      pendingPermissionToolCalls.delete(permissionToolCallId);
                    } else {
                      pendingPermissionToolCalls.set(permissionToolCallId, remaining);
                    }
                  }),
                ),
              );
            });
            const startedSession =
              adoptedStandby !== undefined
                ? yield* acp.start({
                    ...(adoptedStandby.value.pooled
                      ? {
                          cwd: sessionCwd,
                          mcpServers: sessionMcpServers,
                          ...acpNativeLoggers,
                          reportRevisedToolCalls: (toolCallId) =>
                            openApprovals.has(toolCallId) ||
                            pendingPermissionToolCalls.has(toolCallId),
                        }
                      : {}),
                    resolveSessionSetup,
                    ...(standardForkSession !== undefined
                      ? { standardForkSession }
                      : forkSession !== undefined
                        ? { forkSession }
                        : resumeSessionId !== undefined
                          ? {
                              resumeSessionId,
                              ...(input.resumePolicy !== undefined
                                ? { resumePolicy: input.resumePolicy }
                                : {}),
                            }
                          : {}),
                    ...(onInitialized !== undefined ? { onInitialized } : {}),
                  })
                : yield* acp.start();
            // Up, but not trusted yet: the descriptor checks the agent really
            // came up locked down before anything is sent to it.
            if (side !== undefined) yield* side.verifyStarted;
            return startedSession;
          }).pipe(
            Effect.tapError(notifyAuthRequired),
            Effect.mapError((error) =>
              mapAcpToAdapterError(PROVIDER, input.threadId, "session/start", error),
            ),
          );

          // Re-verify the source session after `session/fork` completes: if a new
          // turn started or landed on the source while the child was initializing,
          // the whole-session copy may include turns past the requested boundary.
          if (standardForkBoundaryCheck !== undefined) {
            yield* validateStandardForkSource(
              standardForkBoundaryCheck,
              "The source conversation changed while forking.",
            );
          }

          // Capture the session's pre-reasoning options: start with the initial
          // setup options, and if `setModel` switches to another model on this
          // session, take the post-switch options right before any reasoning
          // level write so catalog caching sees the selected model's fresh
          // options without recording this thread's chosen reasoning level.
          const initialSessionConfigOptions = yield* acp.getConfigOptions;
          let catalogConfigOptions = initialSessionConfigOptions;
          const initialModelValue = selectConfigOptionCurrentValue(
            findModelConfigOption(initialSessionConfigOptions),
          );

          const deferEarlyStartConfig =
            input.speculativeEarlyStart === true && descriptor.deferEarlyStartConfig === true;
          if (!deferEarlyStartConfig) {
            yield* applyRequestedSessionConfiguration({
              runtime: acp,
              threadId: input.threadId,
              runtimeMode: input.runtimeMode,
              interactionMode: input.interactionMode,
              lockedDown: lockdown !== undefined,
              modelSelection: boundModelSelection,
              onModelOptionsReady: (refreshed) => {
                catalogConfigOptions = refreshed;
              },
            });
          }

          const resumeFailure =
            started.resumeFailure ??
            (lostSession !== undefined
              ? `${descriptor.presentation.displayName} can no longer continue its earlier conversation.`
              : undefined);
          // A resumed conversation keeps the turn history its cursor carried.
          const keepsHistory =
            resumed !== undefined &&
            !resumeCwdMismatch &&
            started.sessionId === resumed.sessionId &&
            resumeFailure === undefined;
          const history = keepsHistory ? resumed.history.map((entry) => ({ ...entry })) : [];
          const resumedNewestPosition = keepsHistory ? resumed.newestPosition : forkNewest;
          const attachedMcpServers = new Set(started.attachedMcpServerNames);
          const roomEndpointAttached =
            credential !== undefined && attachedMcpServers.has(ROOM_MCP_SERVER_NAME);
          const preapprovedMcpServers = new Set(
            credential === undefined
              ? []
              : started.attachedMcpServerNames.filter((name) =>
                  PREAPPROVED_THREADLINES_MCP_SERVERS.has(name),
                ),
          );
          // When `systemPromptApplied` is true, the current project brief (and
          // any cleared/superseding note for a legacy resumed session whose
          // Turn 1 still holds an earlier brief) was already sent in
          // session-level system instructions, so Turn 1 carries no preface
          // (even before a slash command) and the legacy hash is preserved on
          // the cursor for future resumes or downgrades. Otherwise fall back to
          // the first-turn preface whenever the brief changed. Side answers
          // never get it. Without the room/app MCP server, leave out
          // `project_note_write`.
          const projectBriefHash = keepsHistory ? resumed.projectBriefHash : undefined;
          const effectiveProjectInstructions = roomEndpointAttached
            ? input.projectInstructions
            : (input.projectInstructionsWithoutNoteTools ??
              withoutProjectNoteWriteInstruction(input.projectInstructions));
          const projectBrief: ProjectBriefPreface =
            lockdown !== undefined || started.systemPromptApplied === true
              ? { text: undefined, hash: projectBriefHash }
              : projectBriefPreface({
                  projectInstructions: effectiveProjectInstructions,
                  sentHash: projectBriefHash,
                });
          const now = yield* nowIso;
          // Reflects whether `ROOM_MCP_SERVER_NAME` was actually passed in
          // `session/new` / `session/resume` (over HTTP or via stdio fallback).
          const roomToolsAttached = roomEndpointAttached;
          const resolvedSessionModel = boundModelSelection
            ? resolveModelId(boundModelSelection.model, {
                selections: boundModelSelection.options,
                configOptions: yield* acp.getConfigOptions,
              })
            : undefined;
          const initialModeState = yield* acp.getModeState;
          const initialDefaultTurnModeId =
            descriptor.sessionModeForTurn !== undefined &&
            initialModeState?.currentModeId === "default"
              ? "default"
              : undefined;
          const session: ProviderSession = {
            provider: PROVIDER,
            providerInstanceId: boundInstanceId,
            status: "ready",
            runtimeMode: input.runtimeMode,
            cwd,
            model: resolvedSessionModel,
            threadId: input.threadId,
            providerThreadId: started.sessionId,
            resumeCursor: makeAcpResumeCursor(
              started.sessionId,
              history,
              resumedNewestPosition,
              projectBriefHash,
              realCwd,
            ),
            ...(roomToolsRequested
              ? { roomTools: roomToolsAttached }
              : roomGrant.attach && !roomToolsAttached
                ? { roomTools: false }
                : {}),
            ...(resumeFailure !== undefined || resumeCwdMismatch ? { resumeFailed: true } : {}),
            createdAt: now,
            updatedAt: now,
          };

          ctx = {
            threadId: input.threadId,
            extensionsGeneration: startedExtensionsGeneration,
            session,
            lockdown,
            scope: sessionScope,
            acp,
            notificationFiber: undefined,
            promptFiber: undefined,
            pendingApprovals,
            pendingUserInputs,
            turns: [],
            history,
            lastPlanFingerprint: undefined,
            activeTurnId: undefined,
            activeTurnText: "",
            activeTurnReplyTail: "",
            activeTurnGoalTail: "",
            goal: null,
            goalWaiter: undefined,
            goalTokensTotal: 0,
            suppressControlTurnOutput: false,
            activeControlReplyText: "",
            recentMessages: (input.contextSeed?.entries ?? [])
              .flatMap((entry): AcpSessionContext["recentMessages"] => {
                if (
                  entry.kind !== "message" ||
                  (entry.role !== "user" && entry.role !== "assistant")
                ) {
                  return [];
                }
                const text = entry.text.trim();
                if (text.length === 0) return [];
                return [
                  {
                    role: entry.role,
                    ...(entry.role === "assistant" && entry.turnId ? { turnId: entry.turnId } : {}),
                    text:
                      text.length <= PROMPT_SUGGESTION_MAX_CHARS_PER_MESSAGE
                        ? text
                        : text.slice(text.length - PROMPT_SUGGESTION_MAX_CHARS_PER_MESSAGE),
                  },
                ];
              })
              .slice(-PROMPT_SUGGESTION_MAX_MESSAGES),
            promptSuggestionsAllowed,
            activeTurnSuggestNextMessage: false,
            continuationSuggestion: undefined,
            pendingNativeSuggestion: undefined,
            lastSuggestionTarget: undefined,
            suggestionFiber: undefined,
            suggestionGeneration: 0,
            lastProviderStatus: undefined,
            lastContextUsageKey: undefined,
            observedCompaction: false,
            activeCompactions: new Map(),
            compactionRecords: new Map(),
            acpSessionId: started.sessionId,
            preapprovedMcpServers,
            sessionApprovalGrants: new Set(),
            activeInteractionMode: undefined,
            awaitingFirstTurn: input.speculativeEarlyStart === true,
            deferredStartModelOptions: deferEarlyStartConfig
              ? boundModelSelection?.options
              : undefined,
            lastDefaultTurnModeId: initialDefaultTurnModeId,
            promptCapabilities: started.initializeResult.agentCapabilities?.promptCapabilities,
            initializeResult: started.initializeResult,
            subagentRoster:
              descriptor.subagents === undefined
                ? undefined
                : makeAcpSubagentRoster({
                    subagents: descriptor.subagents,
                    sessionId: started.sessionId,
                    emit: (event, turnId) =>
                      Effect.gen(function* () {
                        yield* offerRuntimeEvent({
                          ...event,
                          ...(yield* makeEventStamp()),
                          provider: PROVIDER,
                          threadId: input.threadId,
                          ...(turnId ? { turnId } : {}),
                        } as ProviderRuntimeEvent);
                      }),
                    fork: (effect) => effect.pipe(Effect.forkIn(sessionScope), Effect.asVoid),
                  }),
            // A session reopened from elsewhere has spent an unknown amount.
            costBaselineUsd:
              (resumeSessionId !== undefined || isFork) && resumeFailure === undefined
                ? undefined
                : 0,
            latestCostUsd: undefined,
            costTurnOpen: false,
            costReportedThisTurn: false,
            activeReasoning: undefined,
            cwdRoots: realCwd === cwd ? [cwd] : [cwd, realCwd],
            reviewReadRoots: side?.readRoots ?? [],
            canonicalCwd: realCwd,
            planMarkdown: undefined,
            // A switch from another agent starts without the history: the
            // thread hands it over. (A failed resume is seeded by the reactor.)
            pendingContextPreamble:
              input.contextSeed !== undefined && resumeSessionId === undefined && !isFork
                ? renderThreadContextSeed(input.contextSeed)
                : undefined,
            projectBrief,
            projectBriefHash,
            projectBriefCarrier: undefined,
            turnStartLock: yield* Semaphore.make(1),
            agentTurn: undefined,
            agentTurnLastActivityMs: 0,
            agentTurnAhead: undefined,
            queuedAgentTurns: [],
            toolCallTurns: new Map(),
            promptOutcome: undefined,
            openPrompt: undefined,
            newestPosition: resumedNewestPosition,
            machine:
              descriptor.turnMachine === undefined
                ? undefined
                : {
                    state: initialTurnMachineState(),
                    callers: new Map(),
                    prompts: new Map(),
                    watches: new Map(),
                    turns: new Map(),
                    timers: new Map(),
                    lastActivityMs: yield* Clock.currentTimeMillis,
                    outbox: yield* Queue.unbounded<number>(),
                  },
            stopped: false,
            closed: yield* Deferred.make<void>(),
          };

          let receivedQuotaUpdate = false;
          const notificationFiber = yield* Stream.runDrain(
            Stream.mapEffect(acp.getEvents(), (event) =>
              Effect.gen(function* () {
                if (
                  ctx.suppressControlTurnOutput &&
                  event._tag !== "QuotaStatus" &&
                  event._tag !== "SessionTitle" &&
                  event._tag !== "EventStreamBarrier" &&
                  event._tag !== "InOrder" &&
                  event._tag !== "PromptSent" &&
                  event._tag !== "PromptAnswered" &&
                  event._tag !== "AvailableCommandsUpdated" &&
                  event._tag !== "SessionCost" &&
                  event._tag !== "ModeChanged"
                ) {
                  if (event._tag === "ContentDelta" && ctx.activeControlReplyText.length < 4_096) {
                    ctx.activeControlReplyText += event.text;
                  }
                  return;
                }
                switch (event._tag) {
                  case "EventStreamBarrier": {
                    yield* Deferred.succeed(event.acknowledge, undefined);
                    // Past a prompt's last update, what follows belongs to a
                    // later turn: it waits until the prompt's turn has closed.
                    if (event.holdUntil !== undefined) yield* Deferred.await(event.holdUntil);
                    return;
                  }
                  case "InOrder":
                    yield* event.run;
                    return;
                  case "PromptSent":
                    // Written to the agent (`promptInOrder`): what it carries is delivered.
                    yield* applyTurnEvent(ctx, { type: "promptDispatched", prompt: event.key });
                    return;
                  case "PromptAnswered": {
                    // In its place among the updates (`promptInOrder`).
                    const sent = ctx.machine?.prompts.get(event.key);
                    if (sent !== undefined) sent.exit = event.answer;
                    yield* answerMachinePrompt(ctx, event.key);
                    return;
                  }
                  case "QuotaStatus":
                    receivedQuotaUpdate = true;
                    if (options?.onQuotaStatus) yield* options.onQuotaStatus(event.snapshot);
                    return;
                  case "SessionTitle":
                    yield* offerRuntimeEvent({
                      type: "thread.metadata.updated",
                      ...(yield* makeEventStamp()),
                      provider: PROVIDER,
                      threadId: ctx.threadId,
                      payload: { metadata: { title: event.title } },
                    });
                    return;
                  case "CompactionUpdated": {
                    ctx.observedCompaction = true;
                    const { compaction } = event;
                    const existingRecord = ctx.compactionRecords.get(compaction.compactionId);
                    const wasActive = ctx.activeCompactions.has(compaction.compactionId);
                    const isTerminal =
                      compaction.status === "completed" ||
                      compaction.status === "failed" ||
                      compaction.status === "cancelled";
                    const failed = compaction.status !== "completed";
                    const error = failed
                      ? compaction.error ||
                        (compaction.status === "cancelled"
                          ? "Context compaction cancelled."
                          : undefined)
                      : undefined;
                    const data = {
                      trigger: "auto",
                      ...(compaction.summary !== undefined ? { summary: compaction.summary } : {}),
                      ...(error !== undefined ? { error } : {}),
                    };
                    if (existingRecord === undefined) {
                      const itemId = RuntimeItemId.make(`acp-compaction:${yield* randomUUIDv4}`);
                      const turnId = ctx.activeTurnId;
                      const record = {
                        itemId,
                        turnId,
                      };
                      ctx.compactionRecords.set(compaction.compactionId, record);
                      if (ctx.compactionRecords.size > 200) {
                        for (const candidateId of ctx.compactionRecords.keys()) {
                          if (
                            candidateId !== compaction.compactionId &&
                            !ctx.activeCompactions.has(candidateId)
                          ) {
                            ctx.compactionRecords.delete(candidateId);
                            if (ctx.compactionRecords.size <= 200) {
                              break;
                            }
                          }
                        }
                      }
                      if (isTerminal) {
                        yield* offerRuntimeEvent({
                          type: "item.completed",
                          ...(yield* makeEventStamp()),
                          provider: PROVIDER,
                          threadId: ctx.threadId,
                          ...(turnId !== undefined ? { turnId } : {}),
                          itemId,
                          payload: {
                            itemType: "context_compaction",
                            status: failed ? "failed" : "completed",
                            ...(failed ? { title: "Context compaction failed" } : {}),
                            ...(error !== undefined ? { detail: error } : {}),
                            data,
                          },
                          raw: {
                            source: "acp.jsonrpc",
                            method: "session/update",
                            payload: event.rawPayload,
                          },
                        });
                        return;
                      }
                      ctx.activeCompactions.set(compaction.compactionId, record);
                      if (turnId === undefined && !ctx.stopped && ctx.session.status !== "closed") {
                        ctx.session = {
                          ...ctx.session,
                          updatedAt: yield* nowIso,
                        };
                        yield* offerRuntimeEvent({
                          type: "session.state.changed",
                          ...(yield* makeEventStamp()),
                          provider: PROVIDER,
                          threadId: ctx.threadId,
                          payload: {
                            state: "waiting",
                            reason: "status:compacting",
                            detail: { trigger: "auto", projectedByItem: true },
                          },
                        });
                      }
                      yield* offerRuntimeEvent({
                        type: "item.started",
                        ...(yield* makeEventStamp()),
                        provider: PROVIDER,
                        threadId: ctx.threadId,
                        ...(turnId !== undefined ? { turnId } : {}),
                        itemId,
                        payload: {
                          itemType: "context_compaction",
                          status: "inProgress",
                          data,
                        },
                        raw: {
                          source: "acp.jsonrpc",
                          method: "session/update",
                          payload: event.rawPayload,
                        },
                      });
                      return;
                    }
                    if (!isTerminal) {
                      if (!wasActive) {
                        ctx.activeCompactions.set(compaction.compactionId, existingRecord);
                        if (
                          existingRecord.turnId === undefined &&
                          ctx.activeTurnId === undefined &&
                          !ctx.stopped &&
                          ctx.session.status !== "closed"
                        ) {
                          ctx.session = {
                            ...ctx.session,
                            updatedAt: yield* nowIso,
                          };
                          yield* offerRuntimeEvent({
                            type: "session.state.changed",
                            ...(yield* makeEventStamp()),
                            provider: PROVIDER,
                            threadId: ctx.threadId,
                            payload: {
                              state: "waiting",
                              reason: "status:compacting",
                              detail: { trigger: "auto", projectedByItem: true },
                            },
                          });
                        }
                      }
                      yield* offerRuntimeEvent({
                        type: "item.updated",
                        ...(yield* makeEventStamp()),
                        provider: PROVIDER,
                        threadId: ctx.threadId,
                        ...(existingRecord.turnId !== undefined
                          ? { turnId: existingRecord.turnId }
                          : {}),
                        itemId: existingRecord.itemId,
                        payload: {
                          itemType: "context_compaction",
                          status: "inProgress",
                          data,
                        },
                        raw: {
                          source: "acp.jsonrpc",
                          method: "session/update",
                          payload: event.rawPayload,
                        },
                      });
                      return;
                    }
                    ctx.activeCompactions.delete(compaction.compactionId);
                    yield* offerRuntimeEvent({
                      type: "item.completed",
                      ...(yield* makeEventStamp()),
                      provider: PROVIDER,
                      threadId: ctx.threadId,
                      ...(existingRecord.turnId !== undefined
                        ? { turnId: existingRecord.turnId }
                        : {}),
                      itemId: existingRecord.itemId,
                      payload: {
                        itemType: "context_compaction",
                        status: failed ? "failed" : "completed",
                        ...(failed ? { title: "Context compaction failed" } : {}),
                        ...(error !== undefined ? { detail: error } : {}),
                        data,
                      },
                      raw: {
                        source: "acp.jsonrpc",
                        method: "session/update",
                        payload: event.rawPayload,
                      },
                    });
                    if (
                      wasActive &&
                      ctx.activeTurnId === undefined &&
                      ctx.activeCompactions.size === 0 &&
                      !ctx.stopped &&
                      ctx.session.status !== "closed"
                    ) {
                      ctx.session = {
                        ...ctx.session,
                        updatedAt: yield* nowIso,
                      };
                      yield* offerRuntimeEvent({
                        type: "session.state.changed",
                        ...(yield* makeEventStamp()),
                        provider: PROVIDER,
                        threadId: ctx.threadId,
                        payload: {
                          state: "ready",
                          reason: failed ? "status:compact_failed" : "status:compacted",
                        },
                      });
                    }
                    return;
                  }
                  case "SessionStatus":
                    if (event.message === ctx.lastProviderStatus) {
                      return;
                    }
                    ctx.lastProviderStatus = event.message;
                    // Narrate provider-side recovery (rate-limit retries) on
                    // the live turn so it doesn't read as a hang.
                    if (ctx.activeTurnId) {
                      yield* offerRuntimeEvent({
                        type: "turn.status.updated",
                        ...(yield* makeEventStamp()),
                        provider: PROVIDER,
                        threadId: ctx.threadId,
                        turnId: ctx.activeTurnId,
                        payload: { statusMessage: event.message },
                      });
                    }
                    return;
                  case "ContextUsage": {
                    // The update that closes each model call: a reply the
                    // agent started by itself ends with it.
                    yield* applyTurnEvent(ctx, { type: "replyEnded" });
                    // Drives the composer's context meter, same event Codex
                    // and Claude send. Not gated on a prompt: the fill after a
                    // resumed session's replay is still the right reading.
                    const compactsAutomatically =
                      descriptor.compactsAutomatically === true || ctx.observedCompaction;
                    const usageKey = `${event.usedTokens}/${event.maxTokens ?? ""}/${compactsAutomatically ? "auto" : ""}`;
                    if (usageKey === ctx.lastContextUsageKey) {
                      return;
                    }
                    ctx.lastContextUsageKey = usageKey;
                    yield* offerRuntimeEvent({
                      type: "thread.token-usage.updated",
                      ...(yield* makeEventStamp()),
                      provider: PROVIDER,
                      threadId: ctx.threadId,
                      ...(ctx.activeTurnId ? { turnId: ctx.activeTurnId } : {}),
                      payload: {
                        usage: {
                          usedTokens: event.usedTokens,
                          ...(event.maxTokens !== undefined ? { maxTokens: event.maxTokens } : {}),
                          ...(compactsAutomatically ? { compactsAutomatically: true } : {}),
                        },
                      },
                    });
                    return;
                  }
                  case "AvailableCommandsUpdated": {
                    // The composer's `/` list for this session; a side
                    // runtime answers no messages of its own, so it lists none.
                    if (descriptor.agentCommands === undefined || ctx.lockdown !== undefined) {
                      return;
                    }
                    yield* noteSessionCommands(ctx, event.commands);
                    return;
                  }
                  case "PromptSuggestionsUpdated": {
                    if (ctx.stopped || !ctx.promptSuggestionsAllowed) {
                      return;
                    }
                    // A non-empty update whose candidates were all locally
                    // unsupported or rejected is not an explicit withdrawal:
                    // record the filter rule, clear any buffered suggestion
                    // from earlier in the turn, and leave fallback free to run.
                    if (event.suggestion === null && !event.explicitWithdrawal) {
                      yield* Effect.annotateCurrentSpan({
                        "suggestion.provider": PROVIDER,
                        "suggestion.source": "native",
                        "suggestion.outcome": "filtered",
                        ...(event.filterReason !== undefined
                          ? { "suggestion.filter_reason": event.filterReason }
                          : {}),
                      }).pipe(Effect.withSpan("AcpAdapter.nativePromptSuggestionFiltered"));
                      if (ctx.activeTurnId !== undefined) {
                        ctx.pendingNativeSuggestion = undefined;
                      }
                      return;
                    }
                    const generationBefore = ctx.suggestionGeneration;
                    // Withdrawals (`null`) always proceed even while the
                    // setting is off, so turning the switch back on later does
                    // not resurface a suggestion the agent already withdrew.
                    if (event.suggestion !== null && !(yield* isNativePromptSuggestionsEnabled)) {
                      return;
                    }
                    if (ctx.stopped || ctx.suggestionGeneration !== generationBefore) {
                      return;
                    }
                    if (ctx.activeTurnId !== undefined) {
                      if (!ctx.activeTurnSuggestNextMessage) {
                        return;
                      }
                      ctx.pendingNativeSuggestion = {
                        turnId: ctx.activeTurnId,
                        generation: generationBefore,
                        suggestion: event.suggestion,
                        rawPayload: event.rawPayload,
                      };
                      return;
                    }
                    const target = ctx.lastSuggestionTarget;
                    if (!target || target.generation !== generationBefore) {
                      return;
                    }
                    target.nativeReceived = true;
                    yield* cancelFallbackSuggestion(ctx);
                    if (
                      ctx.stopped ||
                      ctx.lastSuggestionTarget !== target ||
                      ctx.suggestionGeneration !== generationBefore
                    ) {
                      return;
                    }
                    if (event.suggestion === null) {
                      if (!target.emittedSuggestion) {
                        return;
                      }
                      target.emittedSuggestion = false;
                      yield* offerRuntimeEvent({
                        type: "turn.prompt-suggestion.updated",
                        ...(yield* makeEventStamp()),
                        provider: PROVIDER,
                        threadId: ctx.threadId,
                        turnId: target.turnId,
                        payload: { suggestion: null },
                        raw: {
                          source: "acp.jsonrpc",
                          method: "session/update",
                          payload: event.rawPayload,
                        },
                      });
                      return;
                    }
                    if (!(yield* target.ready)) {
                      return;
                    }
                    if (
                      ctx.stopped ||
                      ctx.lastSuggestionTarget !== target ||
                      ctx.suggestionGeneration !== generationBefore
                    ) {
                      return;
                    }
                    target.emittedSuggestion = true;
                    yield* offerRuntimeEvent({
                      type: "turn.prompt-suggestion.updated",
                      ...(yield* makeEventStamp()),
                      provider: PROVIDER,
                      threadId: ctx.threadId,
                      turnId: target.turnId,
                      payload: { suggestion: event.suggestion },
                      raw: {
                        source: "acp.jsonrpc",
                        method: "session/update",
                        payload: event.rawPayload,
                      },
                    });
                    return;
                  }
                  case "SessionCost":
                    ctx.latestCostUsd = event.totalUsd;
                    // A report between turns marks the boundary exactly.
                    if (ctx.costTurnOpen) ctx.costReportedThisTurn = true;
                    else ctx.costBaselineUsd = event.totalUsd;
                    return;
                  case "ModeChanged":
                    return;
                  case "ToolCallRevised": {
                    // Changed only in what it would do: an approval open for it is asked again.
                    const openApproval = openApprovals.get(event.toolCall.toolCallId);
                    if (openApproval !== undefined) yield* openApproval.reask(event.toolCall);
                    return;
                  }
                  case "ToolCallTracked":
                    // Work whose updates show nothing new still counts (a
                    // timer's "Running schedule" stays as it started).
                    if (ctx.machine !== undefined) {
                      yield* noteActivity(ctx.machine);
                      yield* trackMachineWork(ctx, event.toolCall);
                    }
                    // A launch approved earlier completes with nothing new to show.
                    if (ctx.subagentRoster !== undefined) {
                      yield* ctx.subagentRoster.noteToolCall(
                        event.toolCall,
                        ctx.toolCallTurns.get(event.toolCall.toolCallId) ?? ctx.activeTurnId,
                      );
                    }
                    return;
                  case "CancellationNotice": {
                    // The notice a cancel owed is dropped; any other is output.
                    const commands =
                      ctx.machine === undefined
                        ? []
                        : yield* applyTurnEvent(ctx, {
                            type: "cancellationNotice",
                            newTurnId: crypto.randomUUID(),
                          });
                    if (commands.some((command) => command.type === "dropNotice")) return;
                    if (ctx.machine === undefined) yield* turnForOutput(ctx);
                    yield* closeReasoning(ctx);
                    const segment = yield* acp.openAssistantSegmentNow;
                    const turnId = ctx.activeTurnId;
                    if (segment.opened) {
                      yield* offerRuntimeEvent(
                        makeAcpAssistantItemEvent({
                          stamp: yield* makeEventStamp(),
                          provider: PROVIDER,
                          threadId: ctx.threadId,
                          turnId,
                          itemId: segment.itemId,
                          lifecycle: "item.started",
                        }),
                      );
                    }
                    yield* offerRuntimeEvent(
                      makeAcpContentDeltaEvent({
                        stamp: yield* makeEventStamp(),
                        provider: PROVIDER,
                        threadId: ctx.threadId,
                        turnId,
                        itemId: segment.itemId,
                        text: event.text,
                        rawPayload: event.rawPayload,
                      }),
                    );
                    return;
                  }
                  case "ReasoningDelta":
                    yield* logNative(ctx.threadId, "session/update", event.rawPayload, {
                      streamFragment: true,
                    });
                    yield* turnForOutput(ctx);
                    yield* appendReasoning(ctx, event.text, event.rawPayload);
                    return;
                  case "AssistantItemStarted":
                  case "AssistantItemCompleted": {
                    yield* closeReasoning(ctx);
                    const turnId =
                      event._tag === "AssistantItemStarted"
                        ? yield* turnForOutput(ctx)
                        : ctx.activeTurnId;
                    yield* offerRuntimeEvent(
                      makeAcpAssistantItemEvent({
                        stamp: yield* makeEventStamp(),
                        provider: PROVIDER,
                        threadId: ctx.threadId,
                        turnId,
                        itemId: event.itemId,
                        lifecycle:
                          event._tag === "AssistantItemStarted" ? "item.started" : "item.completed",
                      }),
                    );
                    return;
                  }
                  case "PlanUpdated":
                    yield* turnForOutput(ctx);
                    yield* closeReasoning(ctx);
                    yield* logNative(ctx.threadId, "session/update", event.rawPayload);
                    yield* emitPlanUpdate(
                      ctx,
                      event.payload,
                      event.rawPayload,
                      "acp.jsonrpc",
                      "session/update",
                    );
                    return;
                  case "ToolCallUpdated": {
                    yield* closeReasoning(ctx);
                    yield* logNative(ctx.threadId, "session/update", event.rawPayload);
                    // The plan card stands for the agent's plan-file writes.
                    const isPlanWrite =
                      descriptor.planMode?.isPlanFile(
                        event.toolCall,
                        ctx.acpSessionId,
                        "display",
                      ) === true;
                    if (isPlanWrite) {
                      if (event.toolCall.status === "completed") {
                        const planMarkdown = descriptor.planMode?.planMarkdown(event.toolCall);
                        if (planMarkdown !== undefined) ctx.planMarkdown = planMarkdown;
                      }
                      // An initial update without a diff may already have opened a tool item.
                      // Let its completion close the same item in the timeline.
                      if (!ctx.toolCallTurns.has(event.toolCall.toolCallId)) return;
                    }
                    // The plan is never one of the thread's changed files, even
                    // when the agent's profile sits inside the workspace.
                    const changes =
                      descriptor.diffEvidence && !isPlanWrite
                        ? acpDiffFileChanges(event.toolCall, ctx.cwdRoots, path)
                        : [];
                    const toolCallId = event.toolCall.toolCallId;
                    const turnId = yield* turnForOutput(ctx, toolCallId);
                    if (ctx.machine !== undefined) yield* trackMachineWork(ctx, event.toolCall);
                    if (ctx.subagentRoster !== undefined) {
                      yield* ctx.subagentRoster.noteToolCall(event.toolCall, turnId);
                    }
                    // An approval still open for this call is asked again if
                    // what it is for has changed.
                    const openApproval = openApprovals.get(toolCallId);
                    if (openApproval !== undefined) yield* openApproval.reask(event.toolCall);
                    if (
                      event.toolCall.status === "completed" ||
                      event.toolCall.status === "failed"
                    ) {
                      ctx.toolCallTurns.delete(toolCallId);
                    } else if (turnId !== undefined) {
                      ctx.toolCallTurns.set(toolCallId, turnId);
                    }
                    yield* offerRuntimeEvent(
                      makeAcpToolCallEvent({
                        stamp: yield* makeEventStamp(),
                        provider: PROVIDER,
                        threadId: ctx.threadId,
                        turnId,
                        toolCall:
                          changes.length > 0
                            ? { ...event.toolCall, data: { ...event.toolCall.data, changes } }
                            : event.toolCall,
                        rawPayload: event.rawPayload,
                      }),
                    );
                    return;
                  }
                  case "ContentDelta":
                    yield* turnForOutput(ctx);
                    yield* closeReasoning(ctx);
                    if (ctx.activeTurnText.length < PLAN_GATE_SCAN_MAX_CHARS) {
                      ctx.activeTurnText += event.text;
                    }
                    if (descriptor.threadGoals?.observeTurn !== undefined) {
                      const nextGoalTail = ctx.activeTurnGoalTail + event.text;
                      ctx.activeTurnGoalTail =
                        nextGoalTail.length > 8_192
                          ? nextGoalTail.slice(nextGoalTail.length - 4_096)
                          : nextGoalTail;
                    }
                    if (options?.promptSuggestions !== undefined) {
                      const nextTail = ctx.activeTurnReplyTail + event.text;
                      ctx.activeTurnReplyTail =
                        nextTail.length > PROMPT_SUGGESTION_MAX_CHARS_PER_MESSAGE * 2
                          ? nextTail.slice(
                              nextTail.length - PROMPT_SUGGESTION_MAX_CHARS_PER_MESSAGE,
                            )
                          : nextTail;
                    }
                    yield* logNative(ctx.threadId, "session/update", event.rawPayload, {
                      streamFragment: true,
                    });
                    yield* offerRuntimeEvent(
                      makeAcpContentDeltaEvent({
                        stamp: yield* makeEventStamp(),
                        provider: PROVIDER,
                        threadId: ctx.threadId,
                        turnId: ctx.activeTurnId,
                        ...(event.itemId ? { itemId: event.itemId } : {}),
                        text: event.text,
                        rawPayload: event.rawPayload,
                      }),
                    );
                    return;
                }
              }),
            ),
            // Tied to the session, not to whichever fiber called startSession:
            // a child fork dies with its caller, which in the server is a
            // short-lived command fiber — and with it every later delta.
          ).pipe(Effect.forkIn(sessionScope));

          ctx.notificationFiber = notificationFiber;
          const publishQuota = options?.onQuotaStatus;
          if (publishQuota && started.initializeResult.agentCapabilities?.quota != null) {
            yield* acp.quotaStatus.pipe(
              Effect.flatMap((snapshot) =>
                snapshot && !receivedQuotaUpdate ? publishQuota(snapshot) : Effect.void,
              ),
              Effect.timeoutOption("3 seconds"),
              Effect.ignore,
              Effect.forkIn(sessionScope),
            );
          }
          if (ctx.machine !== undefined) {
            ctx.machine.senderFiber = yield* runPromptSender(ctx, ctx.machine).pipe(
              Effect.forkIn(sessionScope),
            );
          }
          sessions.set(input.threadId, ctx);
          // A turn the machine holds open waits on no request the exit would
          // fail: the machine hears of the exit itself.
          if (ctx.machine !== undefined && acp.process !== undefined) {
            const session = ctx;
            yield* acp.process.exited.pipe(
              Effect.andThen(
                Effect.suspend(() =>
                  session.stopped ? Effect.void : postTurnEvent(session, { type: "processExited" }),
                ),
              ),
              Effect.forkIn(sessionScope),
            );
          }
          sessionScopeTransferred = true;
          recordHistory(ctx);

          yield* offerRuntimeEvent({
            type: "session.started",
            ...(yield* makeEventStamp()),
            provider: PROVIDER,
            threadId: input.threadId,
            payload: { resume: started.initializeResult },
          });
          yield* offerRuntimeEvent({
            type: "session.state.changed",
            ...(yield* makeEventStamp()),
            provider: PROVIDER,
            threadId: input.threadId,
            payload: {
              state: "ready",
              reason: `${descriptor.presentation.displayName} ACP session ready`,
            },
          });
          yield* offerRuntimeEvent({
            type: "thread.started",
            ...(yield* makeEventStamp()),
            provider: PROVIDER,
            threadId: input.threadId,
            payload: { providerThreadId: started.sessionId },
          });
          if (resumeFailure !== undefined) {
            yield* offerRuntimeEvent({
              type: "runtime.warning",
              ...(yield* makeEventStamp()),
              provider: PROVIDER,
              threadId: input.threadId,
              payload: {
                message: `${descriptor.presentation.displayName} could not reopen its earlier conversation, so it starts a new one with this thread's history.`,
                detail: resumeFailure,
                warningKind: "resume-failed",
              },
            });
          }
          if (lockdown === undefined && descriptor.onSessionConfigOptions) {
            const onSessionConfigOptions = descriptor.onSessionConfigOptions;
            const reopenedExistingSession =
              (resumeSessionId !== undefined || isFork) && resumeFailure === undefined;
            const catalogModelValue = selectConfigOptionCurrentValue(
              findModelConfigOption(catalogConfigOptions),
            );
            const switchedModel =
              initialModelValue !== undefined &&
              catalogModelValue !== undefined &&
              catalogModelValue !== initialModelValue;
            yield* onSessionConfigOptions(effectiveSettings, catalogConfigOptions, {
              preserveDefaults: reopenedExistingSession,
              preserveDefaultModel: reopenedExistingSession || switchedModel,
            }).pipe(Effect.ignore, Effect.forkIn(sessionScope));
          }

          return session;
        }).pipe(Effect.scoped),
      );

    /**
     * A message as ACP content: its text, then each attachment. By default an
     * image's bytes, or a note naming a file the agent reads from disk (see
     * buildFileAttachmentNote); an agent that reads more natively says how
     * (`attachmentDelivery`, see AcpPromptAttachments).
     */
    const promptContent = (
      ctx: AcpSessionContext,
      text: string | undefined,
      attachments: Parameters<AcpAdapterShape["sendTurn"]>[0]["attachments"],
      method: string,
    ) =>
      Effect.gen(function* () {
        const parts: Array<EffectAcpSchema.ContentBlock> = [];
        if (text !== undefined) parts.push({ type: "text", text });
        const resolvedAttachments = yield* Effect.forEach(
          attachments ?? [],
          (attachment) => {
            const attachmentPath = resolveAttachmentPath({
              attachmentsDir: serverConfig.attachmentsDir,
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
            return Effect.succeed({
              attachment,
              attachmentPath,
              delivery: descriptor.attachmentDelivery?.(
                attachment,
                ctx.promptCapabilities,
                ctx.initializeResult,
              ),
            });
          },
          { concurrency: "unbounded" },
        );
        // When no custom attachmentDelivery budget applies, read image files in
        // parallel while preserving attachment order.
        const hasBudgetedDelivery = resolvedAttachments.some((item) => item.delivery !== undefined);
        if (!hasBudgetedDelivery) {
          const blocks = yield* Effect.forEach(
            resolvedAttachments,
            ({ attachment, attachmentPath }) => {
              if (attachment.type === "file") {
                return Effect.succeed<EffectAcpSchema.ContentBlock>({
                  type: "text",
                  text: buildFileAttachmentNote(attachment, attachmentPath),
                });
              }
              return fileSystem.readFile(attachmentPath).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapterRequestError({
                      provider: PROVIDER,
                      method,
                      detail: cause.message,
                      cause,
                    }),
                ),
                Effect.map((bytes): EffectAcpSchema.ContentBlock => ({
                  type: "image",
                  data: Buffer.from(bytes).toString("base64"),
                  mimeType: attachment.mimeType,
                })),
              );
            },
            { concurrency: 4 },
          );
          parts.push(...blocks);
          return parts;
        }
        const budget: AcpAttachmentBudget = { inlineBytes: 0, textBytes: 0 };
        for (const { attachment, attachmentPath, delivery } of resolvedAttachments) {
          if (delivery !== undefined) {
            const blocks = yield* acpAttachmentContent({
              attachment,
              path: attachmentPath,
              delivery,
              budget,
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapterRequestError({
                    provider: PROVIDER,
                    method,
                    detail: cause.message,
                    cause,
                  }),
              ),
            );
            parts.push(...blocks);
            continue;
          }
          if (attachment.type === "file") {
            parts.push({ type: "text", text: buildFileAttachmentNote(attachment, attachmentPath) });
            continue;
          }
          const bytes = yield* fileSystem.readFile(attachmentPath).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method,
                  detail: cause.message,
                  cause,
                }),
            ),
          );
          parts.push({
            type: "image",
            data: Buffer.from(bytes).toString("base64"),
            mimeType: attachment.mimeType,
          });
        }
        return parts;
      });

    /**
     * A prompt's answer as its turn ends with it. Multi-provider harnesses
     * advertise their whole catalog and reject a plan-gated model as a
     * one-line "reply": that is the failure it is, so the chat can offer the
     * upgrade page. A refusal that produced no text would render as a
     * silently empty turn: it says so instead (`refused` is fx's dialect).
     */
    const answeredTurnPayload = (
      stopReason: EffectAcpSchema.StopReason | null | undefined,
      activeTurnText: string,
      providerStatus: string | undefined,
    ): AcpTurnCompletedPayload => {
      const turnText = activeTurnText.trim();
      if (stopReason !== "cancelled" && isProviderPlanGateReply(turnText)) {
        return { state: "failed", stopReason: "plan_gated", errorMessage: turnText };
      }
      if ((stopReason === "refusal" || stopReason === "refused") && turnText.length === 0) {
        return {
          state: "failed",
          stopReason: stopReason ?? null,
          ...withFailureCategory(reportedFailureCategory("refusal", providerStatus)),
          // A rate-limit retry that ran out also surfaces as a bare refusal;
          // the provider's own status tells them apart.
          errorMessage: providerStatus
            ? `${descriptor.presentation.displayName} returned no output. Provider status: ${providerStatus}`
            : `${descriptor.presentation.displayName} reported the model refused this request and returned no output.`,
        };
      }
      return {
        state: stopReason === "cancelled" ? "cancelled" : "completed",
        stopReason: stopReason ?? null,
      };
    };

    /** A prompt that failed, in the agent's own words where it gave them. */
    const promptFailurePayload = (
      ctx: AcpSessionContext,
      failure: unknown,
    ): AcpTurnCompletedPayload => {
      const reportedOutcome = ctx.promptOutcome?.state === "failed" ? ctx.promptOutcome : undefined;
      const reportedFailure = reportedOutcome?.errorMessage;
      const failureCategory =
        reportedFailureCategory(reportedOutcome?.failureCategory, ctx.lastProviderStatus) ??
        (isAuthRequiredFailure(failure)
          ? ("auth" as const)
          : isQuotaExceededFailure(failure)
            ? ("rate_limit" as const)
            : isOverloadedFailure(failure)
              ? ("overloaded" as const)
              : undefined);
      const detail = reportedFailure
        ? reportedFailure
        : failure instanceof Error
          ? mapAcpToAdapterError(
              PROVIDER,
              ctx.threadId,
              "session/prompt",
              failure as EffectAcpErrors.AcpError,
            ).message
          : String(failure);
      return {
        state: "failed",
        stopReason: isProviderPlanGateMessage(detail) ? "plan_gated" : null,
        errorMessage: ctx.lastProviderStatus
          ? `${detail} Provider status: ${ctx.lastProviderStatus}`
          : detail,
        ...withFailureCategory(failureCategory),
      };
    };

    /** A prompt's reported tokens, read the agent's way (`turnUsageTotals`). */
    const usageTotalsOf = descriptor.turnUsageTotals ?? acpTurnUsageTotals;

    // ── The turn machine (`descriptor.turnMachine`) ─────────────────────
    //
    // An agent on the turn machine has one owner for its turn's state: the
    // pure reducer in AcpTurnMachine.ts, stepped on the session's event
    // reader in order with the agent's updates. Every other source (a send,
    // a steer, Stop, a prompt's answer, a timer, the process exiting) posts
    // an event there; the commands it returns run here, in order.

    const machineOptions = descriptor.turnMachine;

    /** How the machine's quiet timers last; defaults live in module constants. */
    const quietLimit = (timer: Exclude<AcpTurnTimer, "cancelDeadline" | "noticeExpiry">) =>
      timer === "settle"
        ? (machineOptions?.settleLimit ?? ACP_HELD_TURN_SETTLE)
        : timer === "replyQuiet"
          ? (machineOptions?.replyQuietLimit ?? ACP_HELD_REPLY_QUIET_LIMIT)
          : (machineOptions?.silentLimit ?? ACP_AGENT_TURN_QUIET_LIMIT);

    /** Events that are the agent doing something: each restarts the quiet timers. */
    const isAgentActivity = (event: AcpMachineEvent) =>
      event.type !== "send" &&
      event.type !== "childrenAtWork" &&
      event.type !== "subagentsReopened" &&
      event.type !== "steer" &&
      event.type !== "stopRequested" &&
      event.type !== "timerFired" &&
      event.type !== "processExited" &&
      event.type !== "sessionStopping" &&
      event.type !== "outcomeRead" &&
      event.type !== "promptDispatched";

    /** The driver's seams, for tests (`AcpAdapterOptions.turnMachineSeams`). */
    const seam = (point: AcpTurnMachineSeam) =>
      options?.turnMachineSeams === undefined ? Effect.void : options.turnMachineSeams(point);

    /** The agent did something: quiet timers count from now. */
    const noteActivity = (machine: AcpMachineSession) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        machine.lastActivityMs = now;
      });

    /**
     * Steps the machine with one event, on the event reader, and runs its
     * commands. One step is one unit: nothing interrupts it between the
     * commit and its last command (a session stop is an event the reader
     * gets to after it).
     */
    const applyTurnEvent = (
      ctx: AcpSessionContext,
      event: AcpMachineEvent,
    ): Effect.Effect<ReadonlyArray<AcpMachineCommand>> =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const machine = ctx.machine;
          if (machine === undefined) return [];
          if (isAgentActivity(event)) yield* noteActivity(machine);
          const step = stepTurnMachine(machine.state, event);
          machine.state = step.state;
          yield* seam({
            point: "stepCommitted",
            event: event.type,
            commands: step.commands.map((command) => command.type),
            promptsHeld: machine.prompts.size,
          });
          for (const command of step.commands) yield* runTurnCommand(ctx, machine, command);
          return step.commands;
        }),
      );

    /**
     * A prompt's answer, stepped: the step reads its usage and starts its
     * outcome check (which keeps what it needs), and nothing reads its
     * record after, so it goes. Its parts can be large (inline attachments).
     * A late answer to a prompt a steer replaced goes the same way.
     */
    const answerMachinePrompt = (ctx: AcpSessionContext, prompt: number) =>
      applyTurnEvent(ctx, { type: "promptAnswered", prompt }).pipe(
        Effect.ensuring(Effect.sync(() => void ctx.machine?.prompts.delete(prompt))),
        Effect.asVoid,
      );

    /** A request the agent made was answered (or given up on): quiet limits may run again. */
    const closeMachineRequest = (ctx: AcpSessionContext | undefined) =>
      ctx?.machine === undefined ? Effect.void : postTurnEvent(ctx, { type: "requestClosed" });

    /** Posts an event to the machine from outside the reader, in order with the updates. */
    const postTurnEvent = (ctx: AcpSessionContext, event: AcpMachineEvent) =>
      ctx.acp.inOrder(applyTurnEvent(ctx, event).pipe(Effect.asVoid));

    /** The machine's events for a tool call that goes on after its prompt. */
    const trackMachineWork = (ctx: AcpSessionContext, toolCall: AcpToolCallState) =>
      Effect.gen(function* () {
        const work = machineOptions?.workAfterPrompt(toolCall);
        const id = toolCall.toolCallId;
        // Taken for work before, and now shown to be something else (an MCP
        // call the agent ran through a command): it holds nothing.
        if (work === undefined) {
          const machine = ctx.machine;
          if (machine?.state.running.some(([running]) => running === id) === true) {
            yield* applyTurnEvent(ctx, { type: "workDropped", id });
          }
          return;
        }
        const ended = toolCall.status === "completed" || toolCall.status === "failed";
        if (work.kind === "subagents") {
          if (toolCall.status === "completed") {
            yield* applyTurnEvent(ctx, { type: "subagentsLaunched", id, count: work.count });
          }
          return;
        }
        yield* applyTurnEvent(
          ctx,
          ended ? { type: "workEnded", id } : { type: "workStarted", id, kind: work.kind },
        );
      });

    /**
     * Arms one of the machine's timers. A quiet timer fires once its limit
     * has passed since the later of its arming and the agent's last
     * activity: activity while it waits moves the end, not the whole wait.
     */
    const armTurnTimer = (
      ctx: AcpSessionContext,
      machine: AcpMachineSession,
      timer: AcpTurnTimer,
      generation: number,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        const armedAt = yield* Clock.currentTimeMillis;
        const quiet =
          timer !== "cancelDeadline" && timer !== "noticeExpiry" && timer !== "stopCheck";
        const limit =
          timer === "cancelDeadline"
            ? (machineOptions?.cancelDeadline ?? ACP_CANCEL_DEADLINE)
            : timer === "noticeExpiry"
              ? ACP_NOTICE_EXPIRY
              : timer === "stopCheck"
                ? (machineOptions?.stopCheckInterval ?? ACP_STOP_CHECK_INTERVAL)
                : quietLimit(timer);
        const limitMs = Duration.toMillis(limit);
        const wait = (ms: number): Effect.Effect<void> =>
          Effect.sleep(Duration.millis(ms)).pipe(
            Effect.andThen(
              ctx.acp.inOrder(
                Effect.gen(function* () {
                  const armed = machine.state.timers.find(([name]) => name === timer);
                  if (armed?.[1] !== generation) return;
                  const since = quiet ? Math.max(armedAt, machine.lastActivityMs) : armedAt;
                  const left = since + limitMs - (yield* Clock.currentTimeMillis);
                  if (left > 0) {
                    const fiber = yield* wait(left).pipe(Effect.forkIn(ctx.scope));
                    machine.timers.set(timer, fiber);
                    return;
                  }
                  yield* applyTurnEvent(ctx, { type: "timerFired", timer, generation });
                }),
              ),
            ),
          );
        machine.timers.set(timer, yield* wait(limitMs).pipe(Effect.forkIn(ctx.scope)));
      });

    /**
     * The session's one prompt sender: takes the machine's prompts in the
     * order it sent them, and sends each (its turn's mode and model setup
     * first) only after the one before it is on the wire, so a steer never
     * reaches the agent ahead of the prompt it steers. A prompt's answer
     * reaches the machine as the reader reads it (`PromptAnswered`); one that
     * never went out answers with why.
     */
    const runPromptSender = (ctx: AcpSessionContext, machine: AcpMachineSession) =>
      Effect.forever(
        Queue.take(machine.outbox).pipe(
          Effect.flatMap((prompt) => sendMachinePrompt(ctx, machine, prompt)),
        ),
      );

    /** Sends one prompt for the sender: returns once it is on the wire (or failed to go). */
    const sendMachinePrompt = (
      ctx: AcpSessionContext,
      machine: AcpMachineSession,
      prompt: number,
    ) =>
      Effect.gen(function* () {
        const sent = machine.prompts.get(prompt);
        if (sent === undefined || ctx.stopped) return;
        const turnData = machine.turns.get(sent.turnId);
        // If the turn's opening prompt failed before reaching the agent, a
        // steer queued behind it must never go out alone under the old mode.
        if (sent.index > 1 && turnData?.setupFailed !== undefined) {
          const setupFailure = turnData.setupFailed;
          yield* ctx.acp.inOrder(
            Effect.suspend(() => {
              sent.exit = Exit.failCause(setupFailure);
              return answerMachinePrompt(ctx, prompt);
            }).pipe(Effect.asVoid),
          );
          return;
        }
        const exit = yield* Effect.exit(
          Effect.gen(function* () {
            if (sent.configure !== undefined) yield* sent.configure;
            yield* seam({ point: "promptSetup", prompt });
            if (ctx.stopped) return;
            // Where the agent's records stand as this prompt goes out.
            sent.watch =
              machineOptions?.outcome === undefined
                ? undefined
                : yield* machineOptions.outcome
                    .watch(ctx.acpSessionId, sent.resolvedModel ?? sent.model)
                    .pipe(
                      // A stalled file system must not hold every prompt behind this one.
                      Effect.timeoutOption(
                        machineOptions?.outcomeWatchTimeout ?? ACP_OUTCOME_WATCH_TIMEOUT,
                      ),
                      Effect.map(Option.getOrUndefined),
                      Effect.catchCause((cause) =>
                        Effect.logWarning("acp.prompt-outcome.watch-failed", {
                          provider: PROVIDER,
                          cause: Cause.pretty(cause),
                        }).pipe(Effect.as(undefined)),
                      ),
                    );
            if (ctx.stopped) return;
            ctx.awaitingFirstTurn = false;
            const promptMeta = descriptor.promptMeta?.(sent.turnId);
            yield* ctx.acp.promptInOrder(
              prompt,
              {
                prompt: [...sent.parts],
                ...(promptMeta ? { _meta: { ...promptMeta } } : {}),
              },
              seam({ point: "answerRead", prompt }),
            );
          }),
        );
        // A stopping session ends the turn itself.
        if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return;
        if (sent.index === 1 && turnData !== undefined) {
          turnData.setupFailed = exit.cause;
        }
        yield* ctx.acp.inOrder(
          Effect.suspend(() => {
            sent.exit = Exit.failCause(exit.cause);
            return answerMachinePrompt(ctx, prompt);
          }).pipe(Effect.asVoid),
        );
      });

    /**
     * How a machine prompt's answer reads: the payload its turn ends with,
     * after the agent's own records had their say (`outcome`). `seen` is what
     * the reader had when the answer arrived.
     */
    const readMachineOutcome = (
      ctx: AcpSessionContext,
      sent: AcpMachinePromptSent,
      seen: {
        readonly turnText: string;
        readonly providerStatus: string | undefined;
      },
    ): Effect.Effect<AcpPromptOutcomeRead<AcpTurnCompletedPayload>> =>
      Effect.gen(function* () {
        const exit = sent.exit;
        const check = (answer: Parameters<AcpPromptOutcomeWatch["check"]>[0]) =>
          sent.watch === undefined
            ? Effect.succeed(undefined)
            : sent.watch.check(answer).pipe(
                // A check that hangs (a network read) must not hold the turn.
                Effect.timeoutOption(ACP_OUTCOME_CHECK_TIMEOUT),
                Effect.map(Option.getOrUndefined),
                Effect.catchCause((cause) =>
                  Effect.logWarning("acp.prompt-outcome.check-failed", {
                    provider: PROVIDER,
                    cause: Cause.pretty(cause),
                  }).pipe(Effect.as(undefined)),
                ),
              );
        if (exit !== undefined && Exit.isSuccess(exit)) {
          const result = exit.value;
          if (ctx.history.some((entry) => entry.turnId === sent.turnId))
            ctx.turns.push({
              id: sent.turnId,
              items: [{ prompt: compactPromptPartsForHistory(sent.parts), result }],
            });
          ctx.session = {
            ...ctx.session,
            updatedAt: yield* nowIso,
            ...(sent.resolvedModel !== undefined ? { model: sent.resolvedModel } : {}),
          };
          const hidden =
            result.stopReason === "cancelled" ? undefined : yield* check({ response: result });
          const payload = hidden
            ? failedTurnPayload(hidden, result.stopReason ?? null)
            : answeredTurnPayload(result.stopReason, seen.turnText, seen.providerStatus);
          return {
            state: turnPayloadState(payload),
            answer: payload,
            sessionLost: hidden?.sessionLost === true,
          };
        }
        // The agent may never have taken the prompt: the brief goes again.
        if (ctx.projectBriefCarrier?.turnId === sent.turnId) requeueProjectBrief(ctx);
        const failure = exit === undefined ? undefined : Cause.squash(exit.cause);
        yield* notifyAuthRequired(failure);
        const reported = yield* check({ error: failure });
        const payload = reported
          ? failedTurnPayload(reported, null)
          : promptFailurePayload(ctx, failure);
        return { state: "failed", answer: payload, sessionLost: reported?.sessionLost === true };
      });

    /** Carries out one of the machine's commands. Runs on the event reader: nothing here waits long. */
    const runTurnCommand = (
      ctx: AcpSessionContext,
      machine: AcpMachineSession,
      command: AcpMachineCommand,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        switch (command.type) {
          case "startTurn": {
            const turnId = TurnId.make(command.turnId);
            const caller =
              command.sendId === undefined ? undefined : machine.callers.get(command.sendId);
            yield* dropSuggestion(ctx);
            ctx.activeTurnId = turnId;
            resetTurnState(ctx);
            const suggestNextMessage =
              caller !== undefined
                ? caller.suggestNextMessage === true
                : ctx.continuationSuggestion !== undefined;
            const suggestionReady =
              caller !== undefined ? caller.suggestionReady : ctx.continuationSuggestion?.ready;
            if (caller !== undefined) {
              ctx.continuationSuggestion = suggestNextMessage
                ? { ready: caller.suggestionReady }
                : undefined;
            }
            ctx.activeTurnSuggestNextMessage = suggestNextMessage;
            if (caller?.userMessageText) {
              pushRecentMessage(ctx, "user", caller.userMessageText);
            }
            ctx.history.push(
              caller?.messageId !== undefined
                ? { turnId, messageId: caller.messageId }
                : caller !== undefined
                  ? { turnId }
                  : { turnId, agentTurn: true },
            );
            recordHistory(ctx);
            ctx.session = { ...ctx.session, activeTurnId: turnId, updatedAt: yield* nowIso };
            machine.turns.set(command.turnId, {
              model: caller?.prompt.model ?? ctx.session.model,
              resolvedModel: caller?.prompt.resolvedModel ?? resolveModelId(ctx.session.model),
              planMode: caller?.planMode,
              suggestNextMessage,
              suggestionReady,
              suggestionGeneration: ctx.suggestionGeneration,
            });
            yield* offerRuntimeEvent({
              type: "turn.started",
              ...(yield* makeEventStamp()),
              provider: PROVIDER,
              threadId: ctx.threadId,
              turnId,
              payload: caller !== undefined ? { model: caller.prompt.resolvedModel } : {},
              ...(caller === undefined
                ? { raw: { source: "acp.jsonrpc" as const, method: "session/update", payload: {} } }
                : {}),
            });
            return;
          }
          case "sendPrompt": {
            const callerId =
              "sendId" in command.source ? command.source.sendId : command.source.steerId;
            const caller = machine.callers.get(callerId);
            const turn = machine.turns.get(command.turnId);
            if (caller === undefined) return;
            const turnPrompts = machine.state.turn?.prompts ?? [];
            const sent: AcpMachinePromptSent = {
              ...caller.prompt,
              turnId: TurnId.make(command.turnId),
              // Its place in the turn: a steer's prompt has a usage line of its own.
              index: turnPrompts.indexOf(command.prompt) + 1,
              consentSnapshot: Option.isSome(tokenTelemetry)
                ? tokenTelemetry.value.captureConsent()
                : null,
              model: caller.prompt.model ?? turn?.model,
              resolvedModel: caller.prompt.resolvedModel ?? turn?.resolvedModel,
              watch: undefined,
              exit: undefined,
            };
            machine.prompts.set(command.prompt, sent);
            yield* Queue.offer(machine.outbox, command.prompt);
            return;
          }
          case "reportDelivery": {
            const sent = machine.prompts.get(command.prompt);
            if (sent === undefined) return;
            if (!command.delivered) {
              // Never written: the context it carried waits for the next message.
              if (sent.preamble !== undefined && ctx.pendingContextPreamble === undefined) {
                ctx.pendingContextPreamble = sent.preamble;
              }
              if (ctx.projectBriefCarrier?.turnId === sent.turnId) requeueProjectBrief(ctx);
            }
            if (sent.delivered !== undefined) {
              yield* Deferred.succeed(sent.delivered, command.delivered);
            }
            return;
          }
          case "acceptSend":
          case "acceptSteer":
          case "rejectSend":
          case "rejectSteer": {
            const callerId = "sendId" in command ? command.sendId : command.steerId;
            const caller = machine.callers.get(callerId);
            machine.callers.delete(callerId);
            if (caller === undefined) return;
            if (command.type === "acceptSteer") {
              ctx.pendingNativeSuggestion = undefined;
              if (caller.userMessageText) {
                pushRecentMessage(ctx, "user", caller.userMessageText);
              }
              if (caller.suggestNextMessage === true) {
                ctx.activeTurnSuggestNextMessage = true;
                ctx.continuationSuggestion = { ready: caller.suggestionReady };
                const turn = machine.turns.get(command.turnId);
                if (turn !== undefined) {
                  turn.suggestNextMessage = true;
                  turn.suggestionReady = caller.suggestionReady;
                }
              }
            }
            yield* Deferred.succeed(
              caller.reply,
              command.type === "acceptSend" || command.type === "acceptSteer"
                ? { accepted: TurnId.make(command.turnId) }
                : { rejected: command.type === "rejectSteer" ? command.reason : "no-active-turn" },
            );
            return;
          }
          case "readOutcome": {
            const sent = machine.prompts.get(command.prompt);
            const seen = { turnText: ctx.activeTurnText, providerStatus: ctx.lastProviderStatus };
            const parkedToCheck =
              descriptor.subagents !== undefined && ctx.subagentRoster !== undefined
                ? ctx.subagentRoster
                    .parkedLaunchIds()
                    .filter((id) => !machine.state.held.some(([heldId]) => heldId === id))
                : [];
            if (sent !== undefined) {
              const retainedWatch = sent.watch;
              const retainedStopReason =
                sent.exit !== undefined && Exit.isSuccess(sent.exit)
                  ? sent.exit.value.stopReason
                  : undefined;
              yield* seam({ point: "outcomeRead", prompt: command.prompt }).pipe(
                Effect.andThen(readMachineOutcome(ctx, sent, seen)),
                Effect.flatMap((outcome) =>
                  Effect.gen(function* () {
                    if (
                      outcome.state === "completed" &&
                      parkedToCheck.length > 0 &&
                      descriptor.subagents !== undefined
                    ) {
                      const reading = yield* descriptor.subagents
                        .states({ sessionId: ctx.acpSessionId, launchCallIds: parkedToCheck })
                        .pipe(
                          Effect.timeoutOption(ACP_OUTCOME_CHECK_TIMEOUT),
                          Effect.map(Option.getOrUndefined),
                        );
                      if (reading !== undefined) {
                        for (const id of parkedToCheck) {
                          const state = reading.byLaunch.get(id);
                          const runningCount =
                            state?.runningCount ?? (state?.state === "working" ? 1 : 0);
                          if (runningCount > 0) {
                            yield* postTurnEvent(ctx, {
                              type: "subagentsReopened",
                              id,
                              count: state?.matchedCount ?? runningCount,
                            });
                          }
                        }
                      }
                    }
                    if (retainedStopReason !== undefined && outcome.state === "completed") {
                      machine.watches.set(command.prompt, {
                        watch: retainedWatch,
                        stopReason: retainedStopReason,
                        fallback: outcome.answer,
                      });
                    }
                    yield* postTurnEvent(ctx, {
                      type: "outcomeRead",
                      prompt: command.prompt,
                      outcome,
                    });
                  }),
                ),
                Effect.forkIn(ctx.scope),
              );
              return;
            }
            // Post-settle re-check: the prompt's payload is already freed, so
            // re-run its watch against the session log for any error written
            // during a wake-up reply.
            const retained = machine.watches.get(command.prompt);
            machine.watches.delete(command.prompt);
            yield* seam({ point: "outcomeRead", prompt: command.prompt }).pipe(
              Effect.andThen(
                retained?.watch === undefined
                  ? Effect.succeed<AcpPromptFailure | undefined>(undefined)
                  : retained.watch.check({ response: { stopReason: retained.stopReason } }).pipe(
                      Effect.timeoutOption(ACP_OUTCOME_CHECK_TIMEOUT),
                      Effect.map(Option.getOrUndefined),
                      Effect.catchCause((cause) =>
                        Effect.logWarning("acp.prompt-outcome.recheck-failed", {
                          provider: PROVIDER,
                          cause: Cause.pretty(cause),
                        }).pipe(Effect.as(undefined)),
                      ),
                    ),
              ),
              Effect.flatMap((hidden) => {
                const outcome: AcpPromptOutcomeRead<AcpTurnCompletedPayload> =
                  hidden !== undefined
                    ? {
                        state: "failed",
                        answer: failedTurnPayload(hidden, retained?.stopReason ?? null),
                        sessionLost: hidden.sessionLost === true,
                      }
                    : {
                        state: "completed",
                        answer: retained?.fallback ?? { state: "completed", stopReason: null },
                        sessionLost: false,
                      };
                return postTurnEvent(ctx, { type: "outcomeRead", prompt: command.prompt, outcome });
              }),
              Effect.forkIn(ctx.scope),
            );
            return;
          }
          case "readChildren": {
            // The agent's own records, off the reader and bounded. A launch
            // counts only for the child its own call id started, so records
            // from before a resume, or of another launch, prove nothing; one
            // the records don't tie to a single child is left out, and the
            // protocol count stands for it.
            const states = descriptor.subagents?.states;
            if (states === undefined) return;
            const { generation, launches } = command;
            yield* states({
              sessionId: ctx.acpSessionId,
              launchCallIds: launches.map(([id]) => id),
            }).pipe(
              Effect.timeoutOption(ACP_OUTCOME_CHECK_TIMEOUT),
              Effect.map(Option.getOrUndefined),
              Effect.tap(() => seam({ point: "childrenRead", generation })),
              Effect.flatMap((reading) => {
                if (reading === undefined) return Effect.void;
                const covered = launches.flatMap(([id, count]) => {
                  const child = reading.byLaunch.get(id);
                  if (child === undefined) return [];
                  if (count === 1) return [[id, child.state === "working" ? 1 : 0] as const];
                  if (child.runningCount === undefined || child.matchedCount === undefined) {
                    return [];
                  }
                  const unaccounted = Math.max(0, count - child.matchedCount);
                  return [[id, child.runningCount + unaccounted] as const];
                });
                return postTurnEvent(ctx, {
                  type: "childrenAtWork",
                  generation,
                  launches: covered,
                });
              }),
              Effect.forkIn(ctx.scope),
            );
            return;
          }
          case "recordUsage": {
            const sent = machine.prompts.get(command.prompt);
            if (sent === undefined) return;
            const exit = sent.exit;
            const totals =
              exit !== undefined && Exit.isSuccess(exit) ? usageTotalsOf(exit.value.usage) : null;
            yield* recordMachinePromptUsage(ctx, sent, totals);
            return;
          }
          case "sendCancel":
            yield* ctx.acp.cancel.pipe(Effect.ignore, Effect.forkIn(ctx.scope));
            return;
          case "endTurn":
            yield* endMachineTurn(ctx, machine, command.turnId, command.end);
            return;
          case "armTimer": {
            const previous = machine.timers.get(command.timer);
            if (previous !== undefined) yield* Fiber.interrupt(previous);
            yield* armTurnTimer(ctx, machine, command.timer, command.generation);
            return;
          }
          case "disarmTimer": {
            const fiber = machine.timers.get(command.timer);
            machine.timers.delete(command.timer);
            if (fiber !== undefined) yield* Fiber.interrupt(fiber);
            return;
          }
          case "recycleAgent":
            // Stopped first, so nothing the agent does lands after the turn's end.
            yield* offerRuntimeEvent({
              type: "runtime.warning",
              ...(yield* makeEventStamp()),
              provider: PROVIDER,
              threadId: ctx.threadId,
              ...(ctx.activeTurnId !== undefined ? { turnId: ctx.activeTurnId } : {}),
              payload: {
                message: `${descriptor.presentation.displayName} did not stop in time, so it was restarted. The next message picks the conversation up again.`,
                warningKind: "cancel-timeout",
              },
            });
            yield* stopFromMachine(ctx, "graceful");
            return;
          case "stopSession":
            // A lost conversation: ProviderService forgets it in the thread's
            // binding, if the binding still names this one.
            yield* stopFromMachine(
              ctx,
              command.reason === "exited" ? "error" : "graceful",
              command.reason === "sessionLost"
                ? { conversationLost: { sessionCreatedAt: ctx.session.createdAt } }
                : undefined,
            );
            return;
          case "markSessionLost":
            // Before the session ends: a start racing ProviderService's forget opens anew.
            lostSessions.add(ctx.acpSessionId);
            return;
          case "dropNotice":
            return;
        }
      });

    /** Stops the session from a machine command, off the reader (stopping interrupts it). */
    const stopFromMachine = (
      ctx: AcpSessionContext,
      exitKind: "graceful" | "error",
      exit?: { readonly conversationLost?: { readonly sessionCreatedAt: string } },
    ) =>
      withThreadLock(
        ctx.threadId,
        Effect.suspend(() =>
          sessions.get(ctx.threadId) === ctx
            ? stopSessionInternal(ctx, exitKind, exit)
            : Effect.void,
        ),
      ).pipe(Effect.forkIn(adapterScope), Effect.asVoid);

    /**
     * Writes one answered prompt's tokens, and the session's reported cost
     * since the last line, so neither waits for the turn's end (a hold, a stop
     * or a restart would lose it). A steered prompt has an id of its own.
     */
    const recordMachinePromptUsage = (
      ctx: AcpSessionContext,
      sent: AcpMachinePromptSent,
      totals: UsageTokenTotals | null,
    ) =>
      Effect.gen(function* () {
        const costUsd = takeReportedCost(ctx);
        if (Option.isSome(tokenTelemetry) && totals !== null) {
          tokenTelemetry.value.record(
            {
              provider: PROVIDER,
              ...(options?.communityAgentId !== undefined
                ? { communityAgentId: options.communityAgentId }
                : {}),
              model: sent.resolvedModel ?? ctx.session.model,
              totals,
            },
            sent.consentSnapshot,
          );
        }
        const record = options?.recordTurnUsage;
        if (!record || (totals === null && costUsd === null)) return;
        yield* record({
          atMs: yield* Clock.currentTimeMillis,
          sessionId: ctx.acpSessionId,
          turnId: sent.index <= 1 ? sent.turnId : `${sent.turnId}:${sent.index}`,
          model: sent.resolvedModel ?? ctx.session.model ?? "default",
          totals: totals ?? EMPTY_USAGE_TOTALS,
          costUsd,
          cwd: ctx.canonicalCwd,
        }).pipe(Effect.forkIn(adapterScope));
      });

    /**
     * The session's running cost spent since the last line written, when it
     * is known exactly; the baseline moves to where it now stands.
     */
    const takeReportedCost = (ctx: AcpSessionContext): number | null => {
      if (!ctx.costReportedThisTurn) return null;
      const costUsd =
        ctx.costBaselineUsd !== undefined && ctx.latestCostUsd !== undefined
          ? Math.max(0, ctx.latestCostUsd - ctx.costBaselineUsd)
          : null;
      ctx.costBaselineUsd = ctx.latestCostUsd;
      ctx.costReportedThisTurn = false;
      return costUsd;
    };

    /** The turn's one terminal event, after its reply and thought close in place. */
    const endMachineTurn = (
      ctx: AcpSessionContext,
      machine: AcpMachineSession,
      turnId: string,
      end: AcpTurnEnd<AcpTurnCompletedPayload>,
    ) =>
      Effect.gen(function* () {
        const id = TurnId.make(turnId);
        const data = machine.turns.get(turnId);
        machine.turns.delete(turnId);
        machine.watches.clear();
        const closedItem = yield* ctx.acp.closeAssistantSegmentNow;
        if (closedItem !== undefined) {
          yield* offerRuntimeEvent(
            makeAcpAssistantItemEvent({
              stamp: yield* makeEventStamp(),
              provider: PROVIDER,
              threadId: ctx.threadId,
              turnId: id,
              itemId: closedItem,
              lifecycle: "item.completed",
            }),
          );
        }
        yield* closeReasoning(ctx);
        const planMarkdown = data?.planMode ? ctx.planMarkdown?.trim() : undefined;
        if (planMarkdown && end.kind === "answered" && end.outcome.state === "completed") {
          yield* offerRuntimeEvent({
            type: "turn.proposed.completed",
            ...(yield* makeEventStamp()),
            provider: PROVIDER,
            threadId: ctx.threadId,
            turnId: id,
            payload: { planMarkdown },
          });
        }
        if (ctx.activeTurnId === id) {
          ctx.activeTurnId = undefined;
          ctx.session = { ...ctx.session, activeTurnId: undefined, updatedAt: yield* nowIso };
        }
        const stamp = yield* makeEventStamp();
        const completedPayload: AcpTurnCompletedPayload | undefined =
          end.kind === "aborted"
            ? undefined
            : end.kind === "answered"
              ? end.outcome.answer
              : end.kind === "agentDone"
                ? { state: "completed", stopReason: null }
                : end.kind === "stopped"
                  ? { state: "cancelled", stopReason: "cancelled" }
                  : {
                      state: "failed",
                      stopReason: null,
                      errorMessage: `${descriptor.presentation.displayName} stopped before its work finished.`,
                    };
        pushRecentMessage(ctx, "assistant", ctx.activeTurnReplyTail, id);
        yield* applyObservedGoal(ctx, "assistant", ctx.activeTurnGoalTail);
        yield* settleActiveCompactions(ctx, {
          match: (_id, compaction) => compaction.turnId === id,
          reason: "Turn ended before context compaction completed.",
        });
        if (completedPayload === undefined) {
          yield* offerRuntimeEvent({
            type: "turn.aborted",
            ...stamp,
            provider: PROVIDER,
            threadId: ctx.threadId,
            turnId: id,
            payload: { reason: "The session stopped." },
          });
        } else {
          yield* offerRuntimeEvent({
            type: "turn.completed",
            ...stamp,
            provider: PROVIDER,
            threadId: ctx.threadId,
            turnId: id,
            payload: completedPayload,
          });
          if (completedPayload.state === "completed") {
            yield* completeTurnSuggestions(ctx, {
              turnId: id,
              model: data?.model,
              completedEventId: stamp.eventId,
              suggestNextMessage: data?.suggestNextMessage === true,
              suggestionReady: data?.suggestionReady,
              turnSuggestionGeneration: data?.suggestionGeneration ?? -1,
            });
          } else {
            ctx.pendingNativeSuggestion = undefined;
          }
        }
        // Cost reported after the turn's last prompt answered (its own replies).
        const costUsd = takeReportedCost(ctx);
        ctx.costTurnOpen = false;
        const record = options?.recordTurnUsage;
        if (record && costUsd !== null && costUsd > 0) {
          yield* record({
            atMs: yield* Clock.currentTimeMillis,
            sessionId: ctx.acpSessionId,
            turnId: `${turnId}:after`,
            model: data?.resolvedModel ?? ctx.session.model ?? "default",
            totals: EMPTY_USAGE_TOTALS,
            costUsd,
            cwd: ctx.canonicalCwd,
          }).pipe(Effect.forkIn(adapterScope));
        }
      });

    /** A message for a machine agent: prepared here, started by the machine when its turn comes. */
    const sendTurnByMachine = (
      ctx: AcpSessionContext,
      machine: AcpMachineSession,
      input: Parameters<AcpAdapterShape["sendTurn"]>[0],
      turnOptions?: { readonly forceAgentCommand?: boolean },
    ) =>
      Effect.gen(function* () {
        yield* dropSuggestion(ctx);
        const turnId = TurnId.make(crypto.randomUUID());
        const prepared = yield* prepareTurnPrompt(ctx, input, turnOptions);
        carryPromptPreface(ctx, turnId, prepared);
        const reply = yield* Deferred.make<AcpMachineReply>();
        const delivered = yield* Deferred.make<boolean>();
        const sendId = `send:${turnId}`;
        /** A send that never went out leaves the context it took for the next. */
        const keepContext = () => {
          if (prepared.contextPreamble !== undefined && ctx.pendingContextPreamble === undefined) {
            ctx.pendingContextPreamble = prepared.contextPreamble;
          }
          if (ctx.projectBriefCarrier?.turnId === turnId) requeueProjectBrief(ctx);
        };
        const userMessageText = (input.typed?.text ?? input.input ?? "").trim();
        if (turnOptions?.forceAgentCommand !== true && userMessageText.length > 0) {
          yield* applyObservedGoal(ctx, "user", userMessageText);
        }
        machine.callers.set(sendId, {
          prompt: {
            parts: prepared.promptParts,
            configure: prepared.configure,
            model: prepared.model,
            resolvedModel: prepared.resolvedModel,
            preamble: prepared.contextPreamble,
            delivered,
          },
          ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
          ...(userMessageText.length > 0 ? { userMessageText } : {}),
          suggestNextMessage: input.suggestNextMessage === true && input.interactionMode !== "plan",
          suggestionReady: input.suggestionReady,
          planMode: prepared.planMode,
          reply,
        });
        if (ctx.stopped) {
          machine.callers.delete(sendId);
          keepContext();
          return yield* new ProviderAdapterSessionNotFoundError({
            provider: PROVIDER,
            threadId: input.threadId,
          });
        }
        yield* postTurnEvent(ctx, { type: "send", sendId, turnId });
        const answer = yield* Deferred.await(reply);
        if ("rejected" in answer) {
          keepContext();
          return yield* new ProviderAdapterSessionNotFoundError({
            provider: PROVIDER,
            threadId: input.threadId,
          });
        }
        // Returns once the prompt was written, or its setup failed first:
        // only a written prompt delivered the message and the context in
        // front of it (`undelivered`). A stop settles this too.
        const written = yield* Deferred.await(delivered);
        return {
          threadId: input.threadId,
          turnId,
          resumeCursor: ctx.session.resumeCursor,
          // A typed agent command left the thread's history and brief owed.
          ...(prepared.contextDeferred ? { contextDeferred: true as const } : {}),
          ...(written ? {} : { undelivered: true as const }),
        };
      });

    /** A message sent mid-turn to a machine agent: another prompt of the running turn. */
    const steerTurnByMachine: NonNullable<AcpAdapterShape["steerTurn"]> = (input) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(input.threadId);
        const machine = ctx.machine;
        if (machine === undefined) {
          return yield* steerRejectedError(
            PROVIDER,
            descriptor.presentation.displayName,
            "no-active-turn",
          );
        }
        const text = input.input?.trim() ?? "";
        const userMessageText = (input.typed?.text ?? input.input ?? "").trim();
        // Only for the user's own words, and never after a slash command,
        // which would take the note as part of what it was given.
        const steerNote =
          input.typed !== undefined && slashCommandAtStart(input.typed.text.trim()) === undefined
            ? descriptor.turnMachine?.steerNote
            : undefined;
        const parts = yield* promptContent(
          ctx,
          [text, steerNote].filter(Boolean).join("\n\n") || undefined,
          input.attachments,
          "turn/steer",
        );
        const reply = yield* Deferred.make<AcpMachineReply>();
        const delivered = yield* Deferred.make<boolean>();
        const steerId = `steer:${crypto.randomUUID()}`;
        machine.callers.set(steerId, {
          prompt: {
            parts,
            configure: undefined,
            model: undefined,
            resolvedModel: undefined,
            preamble: undefined,
            delivered,
          },
          ...(userMessageText.length > 0 ? { userMessageText } : {}),
          ...(input.suggestNextMessage === true ? { suggestNextMessage: true } : {}),
          ...(input.suggestionReady !== undefined
            ? { suggestionReady: input.suggestionReady }
            : {}),
          planMode: undefined,
          reply,
        });
        if (ctx.stopped) {
          machine.callers.delete(steerId);
          return yield* steerRejectedError(
            PROVIDER,
            descriptor.presentation.displayName,
            "no-active-turn",
          );
        }
        yield* postTurnEvent(ctx, {
          type: "steer",
          steerId,
          expectedTurnId: input.expectedTurnId,
        });
        const answer = yield* Deferred.await(reply);
        if ("rejected" in answer) {
          return yield* steerRejectedError(
            PROVIDER,
            descriptor.presentation.displayName,
            answer.rejected,
          );
        }
        // Returns once the prompt was written to the agent: if the process
        // exited or the session stopped first, the steer never reached it.
        // Bounded so a stalled stdin pipe cannot block Stop behind this call.
        const written = yield* Deferred.await(delivered).pipe(
          Effect.timeoutOption(ACP_STEER_DELIVERY_TIMEOUT),
        );
        if (Option.isNone(written)) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "turn/steer",
            detail: `${descriptor.presentation.displayName} did not accept this message in time.`,
          });
        }
        if (!written.value) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "turn/steer",
            detail: `${descriptor.presentation.displayName} stopped before this message could be sent.`,
          });
        }
        return {
          threadId: input.threadId,
          turnId: answer.accepted,
          resumeCursor: ctx.session.resumeCursor,
        };
      });

    /**
     * A message's prompt as the agent gets it: the thread's history and the
     * project's brief in front when owed, plan mode's prefix, the attachments.
     */
    const prepareTurnPrompt = (
      ctx: AcpSessionContext,
      input: Parameters<AcpAdapterShape["sendTurn"]>[0],
      turnOptions?: { readonly forceAgentCommand?: boolean },
    ) =>
      Effect.gen(function* () {
        const turnModelSelection =
          input.modelSelection?.instanceId === boundInstanceId ? input.modelSelection : undefined;
        const model = turnModelSelection?.model ?? ctx.session.model;
        const effectiveModelOptions =
          turnModelSelection !== undefined
            ? turnModelSelection.options
            : ctx.deferredStartModelOptions;
        const resolvedModel = resolveModelId(model, {
          selections: effectiveModelOptions,
          configOptions: yield* ctx.acp.getConfigOptions,
        });

        // The agent runs a command (or a skill) only when the message starts
        // with it. A message is one only when the person's own typed text,
        // trimmed (never the context in front of it, never plain text or an
        // agent's words), starts with `/` and a name the session advertised
        // or a skill the status lists. It then goes alone, as typed: no plan prefix, and
        // the context the server put in front of it, the earlier conversation
        // and the project brief wait for the next message (`contextDeferred`
        // tells the server its debts stay).
        const typed = input.typed;
        const typedCommand =
          descriptor.agentCommands !== undefined && typed !== undefined
            ? slashCommandAtStart(typed.text.trim())
            : undefined;
        const sendsAgentCommand =
          turnOptions?.forceAgentCommand === true ||
          (typedCommand !== undefined && (yield* isAgentCommand(ctx, typedCommand)));
        const userText =
          sendsAgentCommand && typed ? typed.text.trim() : (input.input?.trim() ?? "");
        const contextDeferred =
          sendsAgentCommand &&
          (typed?.context !== undefined ||
            ctx.pendingContextPreamble !== undefined ||
            (input.contextAttachments !== undefined && input.contextAttachments.length > 0));
        // Prompt-command plan mode (Antigravity's `/plan`) is a text prefix.
        const lockedDown = ctx.lockdown !== undefined;
        const planMode =
          input.interactionMode === "plan" && !lockedDown && !sendsAgentCommand
            ? descriptor.planMode
            : undefined;
        const contextPreamble = sendsAgentCommand ? undefined : ctx.pendingContextPreamble;
        const projectBrief: ProjectBriefPreface = sendsAgentCommand
          ? { text: undefined, hash: ctx.projectBrief.hash }
          : ctx.projectBrief;
        const contextText =
          contextPreamble !== undefined
            ? withContextSeedPreamble(contextPreamble, userText)
            : userText;
        // The project's brief leads, as a paragraph of its own.
        const seededText =
          projectBrief.text !== undefined
            ? contextText.length > 0
              ? `${projectBrief.text}\n\n${contextText}`
              : projectBrief.text
            : contextText;
        const turnAttachments = sendsAgentCommand
          ? input.attachments
          : mergeTurnAttachments(input.attachments, input.contextAttachments);
        const promptParts = yield* promptContent(
          ctx,
          ctx.lockdown === "side-review" && descriptor.supportsReview
            ? `${seededText}\n\nThe project is read-only at ${JSON.stringify(ctx.cwdRoots[0])}.${ctx.reviewReadRoots.length > 0 ? ` You can also read ${ctx.reviewReadRoots.map((root) => JSON.stringify(root)).join(" and ")}.` : ""} No other folder can be opened: if the request needs a file from one, say which and review the rest. The current directory is temporary. Use only read_file with absolute paths and room_diff. Search the code with room_diff's grep view. Review the changes yourself without shell commands or subagents.`
            : seededText.length > 0 || planMode
              ? planMode
                ? `${planMode.promptPrefix}${seededText}`
                : seededText
              : undefined,
          turnAttachments,
          "session/prompt",
        );
        if (promptParts.length === 0) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "sendTurn",
            issue: "Turn requires non-empty text or attachments.",
          });
        }
        // The mode and model the message asks for, set before its prompt goes out.
        const configure = Effect.gen(function* () {
          ctx.activeInteractionMode = input.interactionMode;
          yield* applyRequestedSessionConfiguration({
            runtime: ctx.acp,
            threadId: input.threadId,
            runtimeMode: ctx.session.runtimeMode,
            interactionMode: input.interactionMode,
            lockedDown,
            modelSelection:
              model === undefined ? undefined : { model, options: effectiveModelOptions },
          });
          ctx.deferredStartModelOptions = undefined;
          const turnModeId = lockedDown
            ? undefined
            : descriptor.sessionModeForTurn?.(input.interactionMode);
          const sessionId = parseAcpResumeCursor(ctx.session.resumeCursor)?.sessionId;
          if (turnModeId !== undefined && sessionId !== undefined) {
            if (turnModeId !== "default" || ctx.lastDefaultTurnModeId !== turnModeId) {
              ctx.lastDefaultTurnModeId = undefined;
              yield* ctx.acp
                .request("session/set_mode", { sessionId, modeId: turnModeId })
                .pipe(
                  Effect.mapError((cause) =>
                    mapAcpToAdapterError(PROVIDER, input.threadId, "session/set_mode", cause),
                  ),
                );
              if (turnModeId === "default") {
                ctx.lastDefaultTurnModeId = turnModeId;
              }
            }
          }
        });
        return {
          model,
          resolvedModel,
          planMode,
          contextPreamble,
          projectBrief,
          promptParts,
          configure,
          contextDeferred,
        };
      });

    /** The turn carries the history and brief its prompt led with: they are not owed again. */
    const carryPromptPreface = (
      ctx: AcpSessionContext,
      turnId: TurnId,
      prepared: Effect.Success<ReturnType<typeof prepareTurnPrompt>>,
    ) => {
      if (prepared.contextPreamble !== undefined) ctx.pendingContextPreamble = undefined;
      const projectBrief = prepared.projectBrief;
      if (projectBrief.text !== undefined) {
        ctx.projectBriefCarrier = {
          turnId,
          preface: projectBrief,
          hashBefore: ctx.projectBriefHash,
        };
        ctx.projectBrief = { text: undefined, hash: projectBrief.hash };
        ctx.projectBriefHash = projectBrief.hash;
      }
    };

    // The turn id is returned as soon as `session/prompt` is dispatched —
    // orchestration marks the turn accepted from that result, so it must
    // land before the streamed items and the completion, exactly as the
    // native drivers behave. The prompt itself runs in the session scope.
    const sendTurn: AcpAdapterShape["sendTurn"] = (input) =>
      Effect.flatMap(requireSession(input.threadId), (ctx) =>
        ctx.machine !== undefined
          ? sendTurnByMachine(ctx, ctx.machine, input)
          : // One turn start at a time per session: two sends racing here would
            // both see no prompt in flight and run their prompts interleaved.
            ctx.turnStartLock.withPermit(startTurn(ctx, input)),
      );

    const applyObservedGoal = (ctx: AcpSessionContext, role: "user" | "assistant", text: string) =>
      Effect.gen(function* () {
        const observe = descriptor.threadGoals?.observeTurn;
        if (!observe || ctx.lockdown !== undefined) return;
        const next = observe({
          role,
          text,
          current: ctx.goal,
          tokensUsed: ctx.goalTokensTotal,
          now: yield* nowIso,
        });
        if (next === undefined) return;
        if (next === null) {
          if (ctx.goal === null) return;
          ctx.goal = null;
          ctx.goalTokensTotal = 0;
          yield* offerRuntimeEvent({
            type: "goal.cleared",
            ...(yield* makeEventStamp()),
            provider: PROVIDER,
            threadId: ctx.threadId,
            payload: {},
          });
          return;
        }
        ctx.goal = next;
        yield* offerRuntimeEvent({
          type: "goal.updated",
          ...(yield* makeEventStamp()),
          provider: PROVIDER,
          threadId: ctx.threadId,
          payload: { goal: next },
        });
      });

    /**
     * Sends a message into the running turn as another prompt
     * (`descriptor.steerByPrompt`), and returns once it is written. False
     * when the turn takes no more, and a failure when the agent went away
     * before it took the message; the turn then settles without it.
     */
    const sendSteerPrompt = (
      ctx: AcpSessionContext,
      steers: AcpPromptSteers | undefined,
      content: ReadonlyArray<EffectAcpSchema.ContentBlock>,
      resent = false,
    ): Effect.Effect<boolean, EffectAcpErrors.AcpError> =>
      Effect.gen(function* () {
        const steerByPrompt = descriptor.steerByPrompt;
        if (steerByPrompt === undefined || steers === undefined) return false;
        const answer = yield* Deferred.make<
          EffectAcpSchema.PromptResponse,
          EffectAcpErrors.AcpError
        >();
        const sent = yield* Deferred.make<void>();
        yield* Deferred.await(steers.promptSent);
        return yield* steers.writing.withPermit(
          Effect.gen(function* () {
            if (!steers.open || steers.stopped) return false;
            const steer = { content, answer, resent };
            steers.waiting.push(steer);
            yield* ctx.acp
              .prompt(
                { prompt: [...content], _meta: { ...steerByPrompt.meta } },
                Deferred.succeed(sent, undefined).pipe(Effect.asVoid),
              )
              .pipe(
                Effect.onExit((exit) => Deferred.done(answer, exit)),
                Effect.ignoreCause({ log: false }),
                Effect.forkIn(ctx.scope),
              );
            const early = yield* Effect.raceFirst(
              Deferred.await(sent),
              Effect.exit(Deferred.await(answer)),
            );
            if (early === undefined || (yield* Deferred.isDone(sent))) return true;
            // Answered before it counts as written: only the agent's own
            // answer says that it took the message.
            if (Exit.isSuccess(early) || isAcpRequestError(Cause.squash(early.cause))) return true;
            const at = steers.waiting.indexOf(steer);
            if (at !== -1) steers.waiting.splice(at, 1);
            return yield* Effect.failCause(early.cause);
          }),
        );
      });

    /**
     * Tells the agent an answer its question form can't carry, ahead of the
     * form's reply. False when the running turn did not take it.
     */
    const sendAnswerInWords = (ctx: AcpSessionContext | undefined, text: string) =>
      Effect.gen(function* () {
        const steerByPrompt = descriptor.steerByPrompt;
        if (ctx === undefined || steerByPrompt === undefined) return false;
        if (!steerByPrompt.supported(yield* ctx.acp.getInitializeResult)) return false;
        const taken = yield* sendSteerPrompt(ctx, ctx.openPrompt?.steers, [
          { type: "text", text },
        ]).pipe(
          Effect.orElseSucceed(() => false),
          Effect.timeoutOption(ACP_STEER_DELIVERY_TIMEOUT),
        );
        return Option.getOrElse(taken, () => false);
      });

    /**
     * A turn's prompt with the messages sent into it: answered once each of
     * them is, also after one failed, so nothing the agent still says lands
     * outside the turn. One the turn never took goes again, and one that
     * started a turn of the agent's own keeps this turn open until that ends.
     */
    const promptWithSteers = (
      ctx: AcpSessionContext,
      steers: AcpPromptSteers,
      payload: Parameters<AcpSessionRuntimeShape["prompt"]>[0],
    ) =>
      Effect.gen(function* () {
        const steerByPrompt = descriptor.steerByPrompt!;
        type Answer = Exit.Exit<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
        const turn: {
          failed?: Cause.Cause<EffectAcpErrors.AcpError>;
          result?: EffectAcpSchema.PromptResponse;
        } = {};
        const settle = (answer: Answer) => {
          if (Exit.isFailure(answer)) {
            turn.failed ??= answer.cause;
            return;
          }
          steers.usage = addPromptUsage(steers.usage, answer.value.usage);
          turn.result = { ...answer.value, ...(steers.usage ? { usage: steers.usage } : {}) };
        };
        settle(
          yield* Effect.exit(
            ctx.acp.prompt(
              payload,
              Deferred.succeed(steers.promptSent, undefined).pipe(Effect.asVoid),
            ),
          ),
        );
        // A prompt that failed unwritten still lets go of the ones behind it.
        if (turn.failed) yield* Deferred.succeed(steers.promptSent, undefined);
        while (true) {
          const steer = steers.waiting.shift();
          if (steer === undefined) {
            // In the same step as the check above, so none slips in between.
            steers.open = false;
            return turn.failed ? yield* Effect.failCause(turn.failed) : turn.result!;
          }
          const answer = yield* Effect.exit(Deferred.await(steer.answer));
          if (Exit.isSuccess(answer)) {
            if (!steerByPrompt.joinedTurn(answer.value)) settle(answer);
            continue;
          }
          const error = Cause.findErrorOption(answer.cause);
          if (steer.resent || Option.isNone(error) || !steerByPrompt.undelivered(error.value)) {
            settle(answer);
            continue;
          }
          if (turn.failed || turn.result?.stopReason === "cancelled") continue;
          // Not sent when Stop was pressed.
          const again = yield* Effect.exit(sendSteerPrompt(ctx, steers, steer.content, true));
          if (Exit.isFailure(again)) settle(Exit.failCause(again.cause));
        }
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            steers.open = false;
            return Deferred.succeed(steers.promptSent, undefined);
          }),
        ),
      );

    const startTurn = (
      ctx: AcpSessionContext,
      input: Parameters<AcpAdapterShape["sendTurn"]>[0],
      turnOptions?: { readonly forceAgentCommand?: boolean },
    ) =>
      Effect.gen(function* () {
        yield* dropSuggestion(ctx);
        const hadPromptInFlight = ctx.promptFiber !== undefined;
        if (ctx.promptFiber) {
          // ACP serializes prompts per session; a turn sent while one is in
          // flight starts after it, never interleaved with it.
          yield* Fiber.await(ctx.promptFiber);
        }
        // Only flush the reader when a prior prompt was running or the agent
        // can begin turns on its own; otherwise there is no open turn to settle.
        if (hadPromptInFlight || descriptor.agentTurns === true || ctx.agentTurn !== undefined) {
          yield* ctx.acp.flushEvents();
        }
        if (ctx.stopped) {
          return yield* new ProviderAdapterSessionNotFoundError({
            provider: PROVIDER,
            threadId: input.threadId,
          });
        }
        // A message sent while the agent runs a turn of its own ends that
        // turn here; the agent takes the message after it, as Claude does.
        if (ctx.agentTurn !== undefined) {
          yield* closeAgentTurn(ctx, { state: "completed" });
        }
        const turnId = TurnId.make(crypto.randomUUID());
        const prepared = yield* prepareTurnPrompt(ctx, input, turnOptions);
        const { planMode, model, resolvedModel, promptParts } = prepared;
        yield* prepared.configure;
        yield* dropSuggestion(ctx);
        const turnSuggestionGeneration = ctx.suggestionGeneration;
        const suggestNextMessage =
          input.suggestNextMessage === true && input.interactionMode !== "plan";
        ctx.activeTurnId = turnId;
        const prompt = {
          turnId,
          drained: yield* Deferred.make<void>(),
          closed: yield* Deferred.make<void>(),
          suggestNextMessage,
          suggestionReady: input.suggestionReady,
          ...(descriptor.steerByPrompt !== undefined
            ? {
                steers: {
                  promptSent: yield* Deferred.make<void>(),
                  waiting: [],
                  open: true,
                  stopped: false,
                  writing: yield* Semaphore.make(1),
                  usage: undefined,
                } satisfies AcpPromptSteers,
              }
            : {}),
        };
        ctx.openPrompt = prompt;
        resetTurnState(ctx);
        ctx.activeTurnSuggestNextMessage = suggestNextMessage;
        ctx.continuationSuggestion = suggestNextMessage
          ? { ready: input.suggestionReady }
          : undefined;
        const userMessageText = (input.typed?.text ?? input.input ?? "").trim();
        if (userMessageText.length > 0) {
          pushRecentMessage(ctx, "user", userMessageText);
          if (turnOptions?.forceAgentCommand !== true) {
            yield* applyObservedGoal(ctx, "user", userMessageText);
          }
        }
        carryPromptPreface(ctx, turnId, prepared);
        ctx.session = { ...ctx.session, activeTurnId: turnId, updatedAt: yield* nowIso };
        ctx.history.push({
          turnId,
          ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
        });
        recordHistory(ctx);
        const promptText = promptParts
          .flatMap((part) => (part.type === "text" ? [part.text] : []))
          .join("\n");
        const newestBefore = ctx.newestPosition;

        yield* offerRuntimeEvent({
          type: "turn.started",
          ...(yield* makeEventStamp()),
          provider: PROVIDER,
          threadId: input.threadId,
          turnId,
          payload: { model: resolvedModel },
        });

        const runPrompt = Effect.gen(function* () {
          ctx.awaitingFirstTurn = false;
          const consentSnapshot = Option.isSome(tokenTelemetry)
            ? tokenTelemetry.value.captureConsent()
            : null;
          const promptMeta = descriptor.promptMeta?.(turnId);
          const promptPayload = {
            prompt: promptParts,
            ...(promptMeta ? { _meta: { ...promptMeta } } : {}),
          };
          const exit = yield* Effect.exit(
            prompt.steers === undefined
              ? ctx.acp.prompt(promptPayload)
              : promptWithSteers(ctx, prompt.steers, promptPayload),
          );
          // Deltas travel through the notification fiber; make sure every one
          // queued before the prompt returned is out before the turn closes.
          // The reader may be past them already, held at a turn the agent
          // began after them (`beginAgentTurnInOrder`).
          yield* Effect.raceFirst(
            ctx.acp.flushEvents(prompt.closed),
            Deferred.await(prompt.drained),
          );
          // A turn that ends mid-thought (or on one) still settles its row.
          yield* closeReasoning(ctx);
          // Where the prompt landed, known before the turn reads as ended,
          // so a revert or a stop right after it keeps it.
          if (Exit.isSuccess(exit) || !Cause.hasInterruptsOnly(exit.cause)) {
            yield* recordPromptPosition(ctx, turnId, promptText, newestBefore);
          }
          if (Exit.isSuccess(exit)) {
            const result = exit.value;
            if (ctx.history.some((entry) => entry.turnId === turnId))
              ctx.turns.push({
                id: turnId,
                items: [{ prompt: compactPromptPartsForHistory(promptParts), result }],
              });
            const planMarkdown = planMode ? ctx.planMarkdown?.trim() : undefined;
            if (planMarkdown && result.stopReason !== "cancelled") {
              yield* offerRuntimeEvent({
                type: "turn.proposed.completed",
                ...(yield* makeEventStamp()),
                provider: PROVIDER,
                threadId: input.threadId,
                turnId,
                payload: { planMarkdown },
              });
            }
            ctx.session = {
              ...ctx.session,
              updatedAt: yield* nowIso,
              ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
            };
            pushRecentMessage(ctx, "assistant", ctx.activeTurnReplyTail, turnId);
            const completedStamp = yield* makeEventStamp();
            const completedPayload = answeredTurnPayload(
              result.stopReason,
              ctx.activeTurnText,
              ctx.lastProviderStatus,
            );
            if (ctx.activeTurnId === turnId) {
              ctx.activeTurnId = undefined;
              ctx.session = { ...ctx.session, activeTurnId: undefined, updatedAt: yield* nowIso };
            }
            yield* settleActiveCompactions(ctx, {
              match: (_id, compaction) => compaction.turnId === turnId,
              reason: "Turn ended before context compaction completed.",
            });
            const usageTotals = usageTotalsOf(result.usage);
            if (Option.isSome(tokenTelemetry) && usageTotals !== null) {
              tokenTelemetry.value.record(
                {
                  provider: PROVIDER,
                  ...(options?.communityAgentId !== undefined
                    ? { communityAgentId: options.communityAgentId }
                    : {}),
                  model: resolvedModel ?? ctx.session.model,
                  totals: usageTotals,
                },
                consentSnapshot,
              );
            }
            yield* offerRuntimeEvent({
              type: "turn.completed",
              ...completedStamp,
              provider: PROVIDER,
              threadId: input.threadId,
              turnId,
              payload: completedPayload,
            });
            if (completedPayload.state === "completed") {
              yield* completeTurnSuggestions(ctx, {
                turnId,
                model,
                completedEventId: completedStamp.eventId,
                suggestNextMessage: prompt.suggestNextMessage,
                suggestionReady: prompt.suggestionReady,
                turnSuggestionGeneration,
              });
            } else {
              ctx.pendingNativeSuggestion = undefined;
            }
            yield* settleTurnUsage(ctx, turnId, resolvedModel, usageTotals);
            yield* applyObservedGoal(ctx, "assistant", ctx.activeTurnGoalTail);
            return;
          }
          if (Cause.hasInterruptsOnly(exit.cause)) {
            return;
          }
          // The agent may never have taken the prompt: the brief goes again.
          if (ctx.projectBriefCarrier?.turnId === turnId) requeueProjectBrief(ctx);
          const failure = Cause.squash(exit.cause);
          yield* notifyAuthRequired(failure);
          yield* settleActiveCompactions(ctx, {
            match: (_id, compaction) => compaction.turnId === turnId,
            reason: "Turn failed before context compaction completed.",
          });
          yield* offerRuntimeEvent({
            type: "turn.completed",
            ...(yield* makeEventStamp()),
            provider: PROVIDER,
            threadId: input.threadId,
            turnId,
            payload: promptFailurePayload(ctx, failure),
          });
          // The prompt has no result, so no tokens, unless an earlier reply of
          // this turn had one; a running cost the agent reported still counts.
          yield* settleTurnUsage(ctx, turnId, resolvedModel, usageTotalsOf(prompt.steers?.usage));
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              if (ctx.activeTurnId === turnId) {
                ctx.activeTurnId = undefined;
                ctx.activeTurnSuggestNextMessage = false;
                ctx.pendingNativeSuggestion = undefined;
                ctx.session = { ...ctx.session, activeTurnId: undefined, updatedAt: yield* nowIso };
              }
              if (ctx.openPrompt === prompt) ctx.openPrompt = undefined;
              yield* Deferred.succeed(prompt.closed, undefined);
            }),
          ),
        );
        ctx.promptFiber = yield* Effect.forkIn(runPrompt, ctx.scope);

        return {
          threadId: input.threadId,
          turnId,
          resumeCursor: ctx.session.resumeCursor,
          // A typed agent command left the thread's history and brief owed.
          ...(prepared.contextDeferred ? { contextDeferred: true as const } : {}),
        };
      });

    /**
     * A prompt that outlived `ACP_CANCEL_DEADLINE` after `session/cancel`:
     * the process is stopped and reaped first, so nothing it does lands after
     * the turn is reported cancelled.
     */
    const recycleStuckTurn = (ctx: AcpSessionContext, turnId: TurnId) =>
      withThreadLock(
        ctx.threadId,
        Effect.gen(function* () {
          if (sessions.get(ctx.threadId) !== ctx || ctx.activeTurnId !== turnId) return;
          yield* stopSessionInternal(ctx);
          yield* offerRuntimeEvent({
            type: "runtime.warning",
            ...(yield* makeEventStamp()),
            provider: PROVIDER,
            threadId: ctx.threadId,
            turnId,
            payload: {
              message: `${descriptor.presentation.displayName} did not stop in time, so it was restarted. The next message picks the conversation up again.`,
              warningKind: "cancel-timeout",
            },
          });
          yield* offerRuntimeEvent({
            type: "turn.completed",
            ...(yield* makeEventStamp()),
            provider: PROVIDER,
            threadId: ctx.threadId,
            turnId,
            payload: { state: "cancelled", stopReason: "cancelled" },
          });
        }),
      );

    const interruptTurn: AcpAdapterShape["interruptTurn"] = (threadId) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        ctx.continuationSuggestion = undefined;
        yield* dropSuggestion(ctx);
        const turnId = ctx.activeTurnId;
        const promptFiber = ctx.promptFiber;
        yield* settlePendingApprovalsAsCancelled(ctx.pendingApprovals);
        yield* settlePendingUserInputsAsEmptyAnswers(ctx.pendingUserInputs);
        // The turn machine sends the cancel, arms the deadline and ends the turn.
        if (ctx.machine !== undefined) {
          yield* postTurnEvent(ctx, { type: "stopRequested" });
          return;
        }
        const steers = ctx.openPrompt?.steers;
        if (steers !== undefined) {
          steers.stopped = true;
          // One already on its way goes first: behind the cancel, the agent
          // would take it for new work.
          yield* steers.writing
            .withPermit(Effect.void)
            .pipe(Effect.timeoutOption(ACP_STEER_WRITE_GRACE));
        }
        yield* Effect.ignore(
          ctx.acp.cancel.pipe(
            Effect.mapError((error) =>
              mapAcpToAdapterError(PROVIDER, threadId, "session/cancel", error),
            ),
          ),
        );
        // The agent's own turn has no prompt to wait on; its end notice
        // settles it, and the same deadline applies.
        const agentTurn = ctx.agentTurn?.turnId === turnId ? ctx.agentTurn : undefined;
        const settled =
          agentTurn !== undefined
            ? Deferred.await(agentTurn.ended)
            : promptFiber !== undefined
              ? Fiber.await(promptFiber).pipe(Effect.asVoid)
              : undefined;
        if (turnId !== undefined && settled !== undefined) {
          yield* settled.pipe(
            Effect.timeoutOption(machineOptions?.cancelDeadline ?? ACP_CANCEL_DEADLINE),
            Effect.flatMap((outcome) =>
              Option.isSome(outcome) ? Effect.void : recycleStuckTurn(ctx, turnId),
            ),
            Effect.forkIn(adapterScope),
          );
        }
      });

    /**
     * A message sent mid-turn, added to the running turn: by the agent's own
     * steer (`descriptor.steer`), or as another prompt (`steerByPrompt`,
     * `turnMachine`).
     */
    const steerTurn: AcpAdapterShape["steerTurn"] =
      descriptor.steer || descriptor.steerByPrompt
        ? (input) =>
            Effect.gen(function* () {
              const ctx = yield* requireSession(input.threadId);
              const turnId = ctx.activeTurnId;
              const sessionId = parseAcpResumeCursor(ctx.session.resumeCursor)?.sessionId;
              if (turnId === undefined) {
                return yield* steerRejectedError(
                  PROVIDER,
                  descriptor.presentation.displayName,
                  "no-active-turn",
                );
              }
              if (turnId !== input.expectedTurnId || !sessionId) {
                return yield* new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: "turn/steer",
                  detail: `Expected active turn '${input.expectedTurnId}' but ${descriptor.presentation.displayName} is running '${turnId}'.`,
                });
              }
              const text = input.input?.trim() ?? "";
              const userMessageText = (input.typed?.text ?? input.input ?? "").trim();
              const content = yield* promptContent(
                ctx,
                text.length > 0 ? text : undefined,
                input.attachments,
                "turn/steer",
              );
              // The text of every block: a file travels as a note naming its path.
              const steerText = content
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join("\n\n");
              ctx.pendingNativeSuggestion = undefined;
              if (descriptor.steerByPrompt) {
                const steerByPrompt = descriptor.steerByPrompt;
                // Only words can join a running turn; the rest waits for the next one.
                const taken =
                  steerByPrompt.supported(yield* ctx.acp.getInitializeResult) &&
                  content.every((block) => block.type === "text") &&
                  !steerByPrompt.waitsForTurn(steerText) &&
                  !steerByPrompt.waitsForTurn(userMessageText)
                    ? yield* sendSteerPrompt(ctx, ctx.openPrompt?.steers, content).pipe(
                        Effect.mapError((cause) =>
                          mapAcpToAdapterError(PROVIDER, input.threadId, "turn/steer", cause),
                        ),
                        Effect.timeoutOption(ACP_STEER_DELIVERY_TIMEOUT),
                      )
                    : Option.some(false);
                if (Option.isNone(taken)) {
                  return yield* new ProviderAdapterRequestError({
                    provider: PROVIDER,
                    method: "turn/steer",
                    detail: `${descriptor.presentation.displayName} did not accept this message in time.`,
                  });
                }
                if (!taken.value) {
                  return yield* steerRejectedError(
                    PROVIDER,
                    descriptor.presentation.displayName,
                    "turn-finishing",
                  );
                }
              } else {
                yield* descriptor.steer!({
                  acp: ctx.acp,
                  sessionId,
                  text: steerText,
                  content,
                }).pipe(
                  Effect.mapError((cause) =>
                    mapAcpToAdapterError(PROVIDER, input.threadId, "turn/steer", cause),
                  ),
                );
              }
              if (userMessageText.length > 0) {
                pushRecentMessage(ctx, "user", userMessageText);
              }
              if (input.suggestNextMessage === true) {
                ctx.activeTurnSuggestNextMessage = true;
                ctx.continuationSuggestion = { ready: input.suggestionReady };
                if (ctx.openPrompt?.turnId === turnId) {
                  ctx.openPrompt.suggestNextMessage = true;
                  ctx.openPrompt.suggestionReady = input.suggestionReady;
                }
                if (ctx.agentTurn?.turnId === turnId) {
                  ctx.agentTurn.suggestNextMessage = true;
                  ctx.agentTurn.suggestionReady = input.suggestionReady;
                }
              }
              return { threadId: input.threadId, turnId, resumeCursor: ctx.session.resumeCursor };
            })
        : descriptor.turnMachine?.steer === true
          ? steerTurnByMachine
          : undefined;

    const respondToRequest: AcpAdapterShape["respondToRequest"] = (threadId, requestId, decision) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const pending = ctx.pendingApprovals.get(requestId);
        if (!pending) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "session/request_permission",
            detail: `Unknown pending approval request: ${requestId}`,
          });
        }
        yield* Deferred.succeed(pending.decision, decision);
      });

    const respondToUserInput: AcpAdapterShape["respondToUserInput"] = (
      threadId,
      requestId,
      answers,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const pending = ctx.pendingUserInputs.get(requestId);
        if (!pending) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "user-input",
            detail: `Unknown pending user-input request: ${requestId}`,
          });
        }
        if (pending.elicitation !== undefined) {
          const elicitation = pending.elicitation;
          yield* Effect.try({
            try: () => mcpElicitationResponse(elicitation, answers),
            catch: (cause) =>
              new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "elicitation/create",
                detail: cause instanceof Error ? cause.message : String(cause),
                cause,
              }),
          });
        }
        yield* Deferred.succeed(pending.answers, answers);
      });

    const readThread: AcpAdapterShape["readThread"] = (threadId) =>
      Effect.map(requireSession(threadId), (ctx) => ({ threadId, turns: ctx.turns }));

    /**
     * Trims the turn list, and with `conversationHistory` rewinds the agent
     * to the first reverted message's prompt, so it forgets the reverted
     * turns. Without a known position for that prompt (a turn before this
     * cursor's history, or a prompt the agent couldn't place) the agent
     * keeps them, and the result says so. With `rollbackByNewSession` the
     * session ends instead (`forgetByNewSession`).
     */
    const rollbackThread: AcpAdapterShape["rollbackThread"] = (threadId, numTurns, options) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        if (!Number.isInteger(numTurns) || numTurns < 1) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "rollbackThread",
            issue: "numTurns must be an integer >= 1.",
          });
        }
        ctx.continuationSuggestion = undefined;
        yield* dropSuggestion(ctx);
        const conversationHistory = descriptor.conversationHistory;
        ctx.turns.splice(Math.max(0, ctx.turns.length - numTurns));
        if (conversationHistory === undefined && descriptor.rollbackByNewSession === true) {
          yield* withThreadLock(
            threadId,
            Effect.suspend(() =>
              sessions.get(threadId) === ctx ? forgetByNewSession(ctx) : Effect.void,
            ),
          );
          return { threadId, turns: ctx.turns, conversationRolledBack: true };
        }
        // The last turn's prompt position may still be on its way.
        if (ctx.activeTurnId === undefined && ctx.promptFiber !== undefined) {
          yield* Fiber.await(ctx.promptFiber).pipe(
            Effect.timeoutOption(ACP_HISTORY_POSITION_TIMEOUT),
          );
        }
        const target = options?.targetUserMessageId;
        const sessionId = parseAcpResumeCursor(ctx.session.resumeCursor)?.sessionId;
        const index =
          target === undefined ? -1 : ctx.history.findIndex((entry) => entry.messageId === target);
        const position = index < 0 ? undefined : ctx.history[index]?.position;
        if (
          conversationHistory === undefined ||
          sessionId === undefined ||
          position === undefined ||
          ctx.activeTurnId !== undefined
        ) {
          return { threadId, turns: ctx.turns, conversationRolledBack: false };
        }
        const rewound = yield* conversationHistory
          .rewind({ acp: ctx.acp, sessionId, position })
          .pipe(
            Effect.as(true),
            Effect.catch((cause) =>
              Effect.logWarning("acp.history.rewind-failed", {
                provider: PROVIDER,
                threadId,
                position,
                cause: cause.message,
              }).pipe(Effect.as(false)),
            ),
          );
        if (rewound) {
          trimHistory(ctx, index);
          ctx.newestPosition = position > 0 ? position - 1 : undefined;
          recordHistory(ctx);
        }
        return { threadId, turns: ctx.turns, conversationRolledBack: rewound };
      });

    /**
     * For an agent that can't rewind (`rollbackByNewSession`): the session
     * ends. ProviderService then forgets its conversation in the thread's
     * binding, so the next message starts a new one seeded with the turns
     * kept. Work still going is stopped first as Stop does (a cancel ends the
     * agent's commands and subagents, Antigravity 1.5.10), and the agent gets
     * a moment to wind it down before its process ends.
     */
    const forgetByNewSession = (ctx: AcpSessionContext) =>
      Effect.gen(function* () {
        // On the turn machine, Stop is its own path: it cancels the running
        // turn and the work it left, and ends the turn once.
        const machine = ctx.machine;
        const working = () =>
          ctx.activeTurnId !== undefined ||
          (machine !== undefined &&
            (workPending(machine.state) || machine.state.stopping !== undefined));
        if (working()) {
          yield* interruptTurn(ctx.threadId).pipe(Effect.ignore);
          yield* Effect.gen(function* () {
            while (working()) yield* Effect.sleep("50 millis");
          }).pipe(Effect.timeoutOption(ACP_REVERT_WIND_DOWN));
        }
        const rolledBackSessionId = parseAcpResumeCursor(ctx.session.resumeCursor)?.sessionId;
        if (rolledBackSessionId !== undefined) {
          historyBySession.delete(rolledBackSessionId);
          lostSessions.add(rolledBackSessionId);
        }
        yield* stopSessionInternal(ctx);
      });

    const stopSession: AcpAdapterShape["stopSession"] = (threadId) =>
      withThreadLock(
        threadId,
        standbyRuntimes.discard(threadId).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              if (poolWarmedByThreadId !== threadId) return Effect.void;
              poolWarmedByThreadId = undefined;
              return standbyRuntimes.discardAllPools;
            }),
          ),
          Effect.andThen(requireSession(threadId)),
          Effect.flatMap((ctx) => stopSessionInternal(ctx)),
        ),
      );

    /**
     * A turn in flight counts as running, waiting on the user's answer or
     * approval included: that's what keeps the idle reaper from stopping it
     * (and closing the prompt) while the user is away.
     */
    const listSessions: AcpAdapterShape["listSessions"] = () =>
      Effect.sync(() =>
        Array.from(sessions.values(), (c) => {
          const pendingBackgroundTaskCount =
            (c.subagentRoster?.liveBackgroundCount() ?? 0) + (c.machine?.state.running.length ?? 0);
          const status =
            (c.activeTurnId !== undefined || c.activeCompactions.size > 0) &&
            c.session.status === "ready"
              ? ("running" as const)
              : c.session.status;
          const extensionsStale =
            c.lockdown === undefined && c.extensionsGeneration !== extensionsGeneration;
          return {
            ...c.session,
            status,
            ...(pendingBackgroundTaskCount > 0 ? { pendingBackgroundTaskCount } : {}),
            ...(extensionsStale ? { extensionsStale: true } : {}),
          };
        }),
      );

    const noteExtensionsChanged: NonNullable<AcpAdapterShape["noteExtensionsChanged"]> = () =>
      Effect.sync(() => {
        extensionsGeneration += 1;
      }).pipe(
        Effect.andThen(standbyRuntimes.closeAll),
        Effect.andThen(
          options?.promptSuggestions?.close
            ? options.promptSuggestions.close.pipe(Effect.ignore)
            : Effect.void,
        ),
      );

    /** `ProviderAdapterShape.whenStopped`: the stopping session stays in `sessions` until its scope closed. */
    const whenStopped = (threadId: ThreadId): Effect.Effect<void> =>
      Effect.suspend(() => {
        const ctx = sessions.get(threadId);
        return ctx === undefined ? Effect.void : Deferred.await(ctx.closed);
      });

    const hasSession: AcpAdapterShape["hasSession"] = (threadId) =>
      Effect.sync(() => {
        const c = sessions.get(threadId);
        return c !== undefined && !c.stopped;
      });

    // A snapshot per run: stopping a session removes it from the map.
    // Collect exits so one failing stop never interrupts sibling teardowns.
    const stopAll: AcpAdapterShape["stopAll"] = () =>
      Effect.gen(function* () {
        yield* standbyRuntimes.closeAll;
        if (options?.promptSuggestions?.close !== undefined) {
          yield* options.promptSuggestions.close.pipe(Effect.ignore);
        }
        const exits = yield* Effect.forEach(
          Array.from(sessions.values()),
          (ctx) => Effect.exit(stopSessionInternal(ctx)),
          { concurrency: "unbounded" },
        );
        if (options?.promptSuggestions?.close !== undefined) {
          yield* options.promptSuggestions.close.pipe(Effect.ignore);
        }
        const firstFailure = exits.find(Exit.isFailure);
        if (firstFailure) {
          return yield* Effect.failCause(firstFailure.cause);
        }
      });

    /**
     * A launched subagent's steps, read from the agent's own records
     * (`subagents`), by its launching call's id. The newest page by default,
     * like other agents' transcripts.
     */
    const readSubagentTranscript = (subagents: AcpSubagents) =>
      ((threadId, input) =>
        Effect.gen(function* () {
          const ctx = yield* requireSession(threadId);
          const read = yield* subagents.transcript({
            sessionId: ctx.acpSessionId,
            launchCallId: input.agentId,
          });
          if (read === undefined) {
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "readSubagentTranscript",
              detail: subagents.unrecordedMessage,
            });
          }
          const total = read.entries.length;
          const limit = input.limit !== undefined && input.limit > 0 ? input.limit : total;
          const offset = input.fromEnd
            ? Math.max(0, total - limit)
            : Math.min(input.offset ?? 0, total);
          const role = read.launch.role.trim();
          const model = read.launch.model?.trim();
          return {
            entries: read.entries.slice(offset, offset + limit),
            truncated: read.truncated || offset > 0 || offset + limit < total,
            offset,
            totalEntries: total,
            agent: {
              id: read.childId,
              ...(role ? { agentType: role, description: role } : {}),
              ...(model ? { model } : {}),
              spawnDepth: 1,
              directInput: "unsupported" as const,
            },
          };
        })) satisfies NonNullable<AcpAdapterShape["readSubagentTranscript"]>;

    const swarmHandlers = (swarm: NonNullable<AcpProviderDescriptor<Settings>["swarm"]>) => {
      const resolveSwarmSession = (threadId: ThreadId, resumeCursor?: unknown) => {
        const live = sessions.get(threadId);
        if (live !== undefined) {
          return {
            sessionId: live.acpSessionId,
            sessionLive: true,
            swarmId: `${threadId}::${live.acpSessionId}`,
          };
        }
        const parsed = parseAcpResumeCursor(resumeCursor);
        if (parsed === undefined) return undefined;
        return {
          sessionId: parsed.sessionId,
          sessionLive: false,
          swarmId: `${threadId}::${parsed.sessionId}`,
        };
      };
      return {
        readState: (input) => {
          const resolved = resolveSwarmSession(input.threadId, input.resumeCursor);
          if (resolved === undefined) return Effect.succeed(undefined);
          if (input.swarmId !== undefined && input.swarmId !== resolved.swarmId) {
            return Effect.succeed(undefined);
          }
          return swarm.readState({
            sessionId: resolved.sessionId,
            swarmId: resolved.swarmId,
            sessionLive: resolved.sessionLive,
            ...(input.postLimit !== undefined ? { postLimit: input.postLimit } : {}),
            ...(input.aroundSeq !== undefined ? { aroundSeq: input.aroundSeq } : {}),
            ...(input.scrubText !== undefined ? { scrubText: input.scrubText } : {}),
          });
        },
        readMemberTranscript: (input) =>
          Effect.gen(function* () {
            const resolved = resolveSwarmSession(input.threadId, input.resumeCursor);
            if (resolved === undefined || resolved.swarmId !== input.swarmId) {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "swarm.readMemberTranscript",
                detail: "That swarm is not on this thread.",
              });
            }
            const read = yield* swarm.readMemberTranscript({
              sessionId: resolved.sessionId,
              memberId: input.memberId,
            });
            if (read === undefined) {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "swarm.readMemberTranscript",
                detail: "This swarm member's transcript could not be read.",
              });
            }
            const total = read.entries.length;
            const limit = input.limit !== undefined && input.limit > 0 ? input.limit : total;
            const offset = input.fromEnd
              ? Math.max(0, total - limit)
              : Math.min(input.offset ?? 0, total);
            const role = read.launch.role.trim();
            const model = read.launch.model?.trim();
            return {
              entries: read.entries.slice(offset, offset + limit),
              truncated: read.truncated || offset > 0 || offset + limit < total,
              offset,
              totalEntries: total,
              agent: {
                id: read.childId,
                ...(role ? { agentType: role, description: role } : {}),
                ...(model ? { model } : {}),
                spawnDepth: 1,
                directInput: "unsupported" as const,
              },
            };
          }),
      } satisfies NonNullable<AcpAdapterShape["swarm"]>;
    };

    const threadGoalsConfig = descriptor.threadGoals;

    const cancelActiveTurnForGoalControl = (ctx: AcpSessionContext) =>
      Effect.gen(function* () {
        if (ctx.activeTurnId === undefined && ctx.promptFiber === undefined) {
          return;
        }
        yield* interruptTurn(ctx.threadId).pipe(Effect.ignoreCause({ log: true }));
        if (ctx.promptFiber !== undefined) {
          yield* Fiber.await(ctx.promptFiber).pipe(
            Effect.timeoutOption(Duration.seconds(5)),
            Effect.asVoid,
          );
        }
        yield* ctx.acp.flushEvents().pipe(Effect.ignore);
      });

    const runSilentGoalControlPrompt = (ctx: AcpSessionContext, promptText: string) =>
      ctx.turnStartLock.withPermit(
        Effect.gen(function* () {
          if (ctx.pendingApprovals.size > 0 || ctx.pendingUserInputs.size > 0) {
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "session/prompt",
              detail:
                "Cannot run a goal control command while waiting for pending approval or user input.",
            });
          }
          if (ctx.promptFiber !== undefined) {
            const awaited = yield* Fiber.await(ctx.promptFiber).pipe(
              Effect.timeoutOption(Duration.seconds(5)),
            );
            if (Option.isNone(awaited)) {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "session/prompt",
                detail: "Cannot run a goal control command while an active turn is still running.",
              });
            }
          }
          ctx.continuationSuggestion = undefined;
          yield* dropSuggestion(ctx, { withdrawEmitted: true });
          ctx.suppressControlTurnOutput = true;
          ctx.activeControlReplyText = "";
          return yield* Effect.gen(function* () {
            yield* ctx.acp
              .prompt({
                prompt: [{ type: "text", text: promptText }],
              })
              .pipe(
                Effect.mapError((cause) =>
                  mapAcpToAdapterError(PROVIDER, ctx.threadId, "session/prompt", cause),
                ),
              );
            yield* ctx.acp.closeAssistantSegment.pipe(Effect.ignore);
            yield* ctx.acp.flushEvents().pipe(Effect.ignore);
            return ctx.activeControlReplyText.trim();
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                ctx.suppressControlTurnOutput = false;
              }),
            ),
          );
        }),
      );

    const getThreadGoal: AcpAdapterShape["getThreadGoal"] = threadGoalsConfig
      ? (threadId) => Effect.map(requireSession(threadId), (ctx) => ctx.goal)
      : undefined;

    const setThreadGoal: AcpAdapterShape["setThreadGoal"] = threadGoalsConfig
      ? (input) =>
          Effect.gen(function* () {
            const ctx = yield* requireSession(input.threadId);
            if (ctx.lockdown !== undefined) {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "goal/set",
                detail: "Side answers and reviews cannot set thread goals.",
              });
            }
            const action = threadGoalsConfig.setGoal({ input, current: ctx.goal });
            if ("error" in action) {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "goal/set",
                detail: action.error,
              });
            }
            if (action.cancelRunning) {
              yield* cancelActiveTurnForGoalControl(ctx);
            }
            if (action.prePrompt !== undefined) {
              const preReply = yield* runSilentGoalControlPrompt(ctx, action.prePrompt);
              const preError = threadGoalsConfig.validateClearReply?.(preReply);
              if (preError !== undefined) {
                return yield* new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: "goal/set",
                  detail: preError,
                });
              }
            }
            const waiter = threadGoalsConfig.awaitsExtensionConfirmation
              ? yield* Deferred.make<RuntimeThreadGoalSnapshot | null>()
              : undefined;
            if (waiter !== undefined) {
              ctx.goalWaiter = waiter;
            }
            const clearWaiter = Effect.sync(() => {
              if (waiter !== undefined && ctx.goalWaiter === waiter) {
                ctx.goalWaiter = undefined;
              }
            });
            return yield* Effect.gen(function* () {
              if (action.startsWorkTurn) {
                const turnInput: Parameters<AcpAdapterShape["sendTurn"]>[0] = {
                  threadId: input.threadId,
                  input: action.prompt,
                  attachments: [],
                  ...(input.modelSelection !== undefined
                    ? { modelSelection: input.modelSelection }
                    : {}),
                };
                if (ctx.machine !== undefined) {
                  yield* sendTurnByMachine(ctx, ctx.machine, turnInput, {
                    forceAgentCommand: true,
                  });
                } else {
                  yield* ctx.turnStartLock.withPermit(
                    startTurn(ctx, turnInput, { forceAgentCommand: true }),
                  );
                }
                if (waiter !== undefined) {
                  const confirmed = yield* Deferred.await(waiter).pipe(
                    Effect.timeoutOption(Duration.seconds(5)),
                  );
                  if (Option.isSome(confirmed) && confirmed.value !== null) {
                    return confirmed.value;
                  }
                }
              } else {
                const reply = yield* runSilentGoalControlPrompt(ctx, action.prompt);
                if (waiter !== undefined) {
                  const confirmed = yield* Deferred.await(waiter).pipe(
                    Effect.timeoutOption(Duration.seconds(3)),
                  );
                  if (Option.isSome(confirmed)) {
                    if (confirmed.value !== null) {
                      return confirmed.value;
                    }
                    return yield* new ProviderAdapterRequestError({
                      provider: PROVIDER,
                      method: "goal/set",
                      detail: `${descriptor.presentation.displayName} cleared the goal instead of updating it.`,
                    });
                  }
                }
                const controlError = threadGoalsConfig.validateControlReply?.({ input, reply });
                if (controlError !== undefined) {
                  return yield* new ProviderAdapterRequestError({
                    provider: PROVIDER,
                    method: "goal/set",
                    detail: controlError,
                  });
                }
              }
              const now = yield* nowIso;
              const fallback = action.fallbackGoal?.(now) ?? ctx.goal;
              if (fallback === null) {
                return yield* new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: "goal/set",
                  detail: `${descriptor.presentation.displayName} did not report a goal state.`,
                });
              }
              ctx.goal = fallback;
              if (input.objective !== undefined) {
                ctx.goalTokensTotal = 0;
              }
              return fallback;
            }).pipe(Effect.ensuring(clearWaiter));
          })
      : undefined;

    const clearThreadGoal: AcpAdapterShape["clearThreadGoal"] = threadGoalsConfig
      ? (threadId) =>
          Effect.gen(function* () {
            const ctx = yield* requireSession(threadId);
            if (ctx.lockdown !== undefined) {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "goal/clear",
                detail: "Side answers and reviews cannot clear thread goals.",
              });
            }
            const action = threadGoalsConfig.clearGoal({ current: ctx.goal });
            if (action === null) {
              ctx.goal = null;
              ctx.goalTokensTotal = 0;
              return;
            }
            if ("error" in action) {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "goal/clear",
                detail: action.error,
              });
            }
            if (action.cancelRunning) {
              yield* cancelActiveTurnForGoalControl(ctx);
            }
            const reply = yield* runSilentGoalControlPrompt(ctx, action.prompt);
            const clearError = threadGoalsConfig.validateClearReply?.(reply);
            if (clearError !== undefined) {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "goal/clear",
                detail: clearError,
              });
            }
            ctx.goal = null;
            ctx.goalTokensTotal = 0;
          })
      : undefined;

    yield* Effect.addFinalizer(() =>
      Effect.forEach(
        Array.from(sessions.values()),
        (ctx) => Effect.exit(stopSessionInternal(ctx)),
        { concurrency: "unbounded", discard: true },
      ).pipe(
        Effect.tap(() => PubSub.shutdown(runtimeEventPubSub)),
        Effect.tap(() => managedNativeEventLogger?.close() ?? Effect.void),
      ),
    );

    /**
     * Standby warm-up for ACP drivers that opt in (`descriptor.standbyWarmUp`):
     * spawns the child process and finishes `initialize` (+ `authenticate`)
     * BEFORE `session/new` so no provider conversation is created on disk if
     * the draft is abandoned. Descriptors with `standbyPoolScope: "process"` or
     * `"cwd"` pool one clean, credential-free process that any matching thread
     * (fresh, resumed, or forked) can adopt.
     */
    const warmUpStandby: NonNullable<AcpAdapterShape["warmUpStandby"]> = (input) =>
      Effect.gen(function* () {
        if (descriptor.standbyWarmUp !== true) return;
        if (options?.launchGate?.busy) return;
        if (input.lockdown !== undefined) return;
        if (input.poolOnly !== true && sessions.has(input.threadId)) return;
        const rawCwd = input.cwd?.trim();
        const cwd = rawCwd ? path.resolve(rawCwd) : undefined;
        const realCwd =
          cwd !== undefined
            ? yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd))
            : undefined;
        const startedExtensionsGeneration = extensionsGeneration;
        const effectiveSettings = options?.resolveSettings
          ? yield* options.resolveSettings
          : settings;
        const advertisePromptSuggestions =
          input.promptSuggestions !== false && (yield* isNativePromptSuggestionsEnabled);
        const poolInfo = resolveStandbyPoolInfo({
          effectiveSettings,
          runtimeMode: input.runtimeMode,
          cwd,
          realCwd,
          extensionsGeneration: startedExtensionsGeneration,
          advertisePromptSuggestions,
        });
        if (poolInfo !== undefined) {
          poolWarmedByThreadId = input.poolOnly === true ? undefined : input.threadId;
          yield* standbyRuntimes.warmUpPool(poolInfo.poolKey, (standbyScope) =>
            Effect.gen(function* () {
              if (options?.launchGate !== undefined) {
                yield* holdLaunchGate(
                  options.launchGate,
                  () =>
                    new ProviderAdapterProcessError({
                      provider: PROVIDER,
                      threadId: input.threadId,
                      detail: `${descriptor.presentation.displayName} is busy updating its sign-in or workspace.`,
                    }),
                ).pipe(Effect.provideService(Scope.Scope, standbyScope));
              }
              const acp = yield* makeAcpProviderRuntime(descriptor, {
                settings: effectiveSettings,
                ...(options?.environment ? { environment: options.environment } : {}),
                childProcessSpawner,
                cwd: poolInfo.spawnCwd,
                lazyAuthenticate: false,
                clientInfo: THREADLINES_ACP_CLIENT_INFO,
                advertiseCompaction: true,
                ...(advertisePromptSuggestions ? { advertisePromptSuggestions: true } : {}),
                runtimeMode: input.runtimeMode,
                ...(descriptor.agentTurns || descriptor.turnMachine
                  ? { liveOutsidePrompt: true }
                  : {}),
                ...(descriptor.turnMachine ? { trackSilentToolCalls: true } : {}),
                ...(nativeEventLogger
                  ? { protocolLogging: { logIncoming: true, logOutgoing: true } }
                  : {}),
              }).pipe(Effect.provideService(Scope.Scope, standbyScope));
              yield* acp.initializeOnly();
              return { pooled: true as const, acp };
            }),
          );
          return;
        }
        if (input.poolOnly === true || cwd === undefined || realCwd === undefined) {
          return;
        }
        const reachesHost = descriptor.reachesHostLoopback?.(process.platform) !== false;
        const roomToolsRequested = input.roomTools === true;
        const roomGrant = roomEndpointGrant(input, undefined);
        const agentPagesRequested = input.agentPages === true;
        const commandRequestsRequested = input.commandRequests === true;
        const deviceToolsRequested = input.deviceTools === true;
        const computerToolsRequested = input.computerTools === true;
        const { rawPreloadedUserMcpServers, runsInManagedWorktree } = yield* Effect.all(
          {
            rawPreloadedUserMcpServers:
              descriptor.resolveSessionMcpServers !== undefined
                ? descriptor.resolveSessionMcpServers({
                    settings: effectiveSettings,
                    cwd,
                    environment: options?.environment,
                  })
                : Effect.succeed<ReadonlyArray<EffectAcpSchema.McpServer>>([]),
            runsInManagedWorktree: isLinkedWorktreeCheckout(cwd).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
            ),
          },
          { concurrency: "unbounded" },
        );
        const reservedBaseMcpNames = new Set<string>([
          BROWSER_MCP_SERVER_NAME.toLowerCase(),
          ROOM_MCP_SERVER_NAME.toLowerCase(),
          PAGES_MCP_SERVER_NAME.toLowerCase(),
          COMMANDS_MCP_SERVER_NAME.toLowerCase(),
          DEVICE_MCP_SERVER_NAME.toLowerCase(),
          COMPUTER_MCP_SERVER_NAME.toLowerCase(),
        ]);
        const preloadedUserMcpServers = rawPreloadedUserMcpServers.filter((server) => {
          const lower = server.name.trim().toLowerCase();
          if (!lower || reservedBaseMcpNames.has(lower)) return false;
          reservedBaseMcpNames.add(lower);
          return true;
        });
        const preloadedMcpServerNames = new Set(
          preloadedUserMcpServers.map((server) => server.name),
        );
        const fingerprint = JSON.stringify({
          cwd,
          runtimeMode: input.runtimeMode,
          extensionsGeneration: startedExtensionsGeneration,
          settings: effectiveSettings,
          advertisePromptSuggestions,
          roomToolsRequested,
          roomAttach: roomGrant.attach,
          roomGuideOnly: roomGrant.guideOnly,
          scheduledRunTools: input.scheduledRunTools === true,
          scheduleTools: input.scheduleTools === true,
          agentPagesRequested,
          commandRequestsRequested,
          deviceToolsRequested,
          computerToolsRequested: computerStandbyKey(computerToolsRequested),
          projectInstructions: input.projectInstructions ?? "",
          runsInManagedWorktree,
          preloadedMcp: [...preloadedUserMcpServers].sort((a, b) => a.name.localeCompare(b.name)),
        });
        const sessionCwd = descriptor.resolveSessionCwd ? descriptor.resolveSessionCwd(cwd) : cwd;
        const acpNativeLoggers = makeAcpNativeLoggers({
          nativeEventLogger,
          provider: PROVIDER,
          threadId: input.threadId,
        });
        yield* standbyRuntimes.warmUp(input.threadId, fingerprint, (standbyScope) =>
          Effect.gen(function* () {
            if (options?.launchGate !== undefined) {
              yield* holdLaunchGate(
                options.launchGate,
                () =>
                  new ProviderAdapterProcessError({
                    provider: PROVIDER,
                    threadId: input.threadId,
                    detail: `${descriptor.presentation.displayName} is busy updating its sign-in or workspace.`,
                  }),
              ).pipe(Effect.provideService(Scope.Scope, standbyScope));
            }
            const credential = reachesHost
              ? yield* mcpSessionRegistry.credentialFor({
                  sessionKey: input.threadId,
                  browser: true,
                  room: roomGrant.attach,
                  pages: agentPagesRequested,
                  commands: commandRequestsRequested,
                  device: deviceToolsRequested,
                  computer: computerToolsRequested,
                  scheduledRun: input.scheduledRunTools === true,
                  guideOnly: roomGrant.guideOnly,
                  ...(initialCompactDeferredMcpTools(descriptor, undefined)
                    ? { compactDeferredTools: true }
                    : {}),
                })
              : undefined;
            if (credential !== undefined) {
              yield* Scope.addFinalizer(
                standbyScope,
                mcpSessionRegistry.revoke(input.threadId, credential.generation),
              );
            }
            const authorization = [
              { name: "Authorization", value: `Bearer ${credential?.token ?? ""}` },
            ];
            const mcpElicitationBridge =
              credential !== undefined
                ? {
                    url: mcpElicitationEndpointUrl(serverConfig.port),
                    authorization: `Bearer ${credential.token}`,
                  }
                : undefined;
            const mcpServers: Array<EffectAcpSchema.McpServer> =
              credential === undefined
                ? []
                : [
                    {
                      type: "http" as const,
                      name: BROWSER_MCP_SERVER_NAME,
                      url: mcpEndpointUrl(serverConfig.port),
                      headers: authorization,
                    },
                    ...(roomGrant.attach
                      ? [
                          {
                            type: "http" as const,
                            name: ROOM_MCP_SERVER_NAME,
                            url: mcpRoomEndpointUrl(serverConfig.port),
                            headers: authorization,
                          },
                        ]
                      : []),
                    ...(agentPagesRequested
                      ? [
                          {
                            type: "http" as const,
                            name: PAGES_MCP_SERVER_NAME,
                            url: mcpPagesEndpointUrl(serverConfig.port),
                            headers: authorization,
                          },
                        ]
                      : []),
                    ...(commandRequestsRequested
                      ? [
                          {
                            type: "http" as const,
                            name: COMMANDS_MCP_SERVER_NAME,
                            url: mcpCommandsEndpointUrl(serverConfig.port),
                            headers: authorization,
                          },
                        ]
                      : []),
                    ...(deviceToolsRequested
                      ? [
                          {
                            type: "http" as const,
                            name: DEVICE_MCP_SERVER_NAME,
                            url: mcpDeviceEndpointUrl(serverConfig.port),
                            headers: authorization,
                          },
                        ]
                      : []),
                    ...(computerToolsRequested
                      ? [
                          {
                            type: "http" as const,
                            name: COMPUTER_MCP_SERVER_NAME,
                            url: mcpComputerEndpointUrl(serverConfig.port),
                            headers: authorization,
                          },
                        ]
                      : []),
                  ];
            const bridgedPreloadedUserMcpServers =
              mcpElicitationBridge !== undefined
                ? preloadedUserMcpServers.map((server) =>
                    attachElicitationBridgeToStdioServer(server, mcpElicitationBridge),
                  )
                : preloadedUserMcpServers;
            const sessionMcpServers: ReadonlyArray<EffectAcpSchema.McpServer> =
              bridgedPreloadedUserMcpServers.length > 0
                ? [...mcpServers, ...bridgedPreloadedUserMcpServers]
                : mcpServers;
            const revisedCheckRef = { current: (_toolCallId: string) => false };
            const pageAssetsRef = { current: undefined as string | undefined };
            const acp = yield* makeAcpProviderRuntime(descriptor, {
              settings: effectiveSettings,
              ...sessionEnvironment(options?.environment, input.worktreeEnvironment),
              childProcessSpawner,
              cwd,
              // Standby runs in the background while typing, so authenticate
              // eagerly to warm auth/TLS state before `session/new` runs on Send.
              lazyAuthenticate: false,
              onInitialized: (initializeResult) => {
                supportsStandardFork =
                  initializeResult.agentCapabilities?.sessionCapabilities?.fork !== undefined &&
                  initializeResult.agentCapabilities?.sessionCapabilities?.fork !== null;
              },
              clientInfo: THREADLINES_ACP_CLIENT_INFO,
              mcpServers: sessionMcpServers,
              ...(preloadedMcpServerNames.size > 0 ? { preloadedMcpServerNames } : {}),
              ...(mcpElicitationBridge !== undefined ? { mcpElicitationBridge } : {}),
              advertiseCompaction: true,
              ...(advertisePromptSuggestions ? { advertisePromptSuggestions: true } : {}),
              resolveSessionSetup: makeResolveSessionSetup({
                threadId: input.threadId,
                credential,
                lockdown: undefined,
                cwd,
                realCwd,
                sessionCwd,
                getPageAssets: () => {
                  const pageAssets = pageAssetsRef.current;
                  if (pageAssets === undefined) return undefined;
                  const sessionPageAssetsDir = descriptor.resolveSessionCwd
                    ? descriptor.resolveSessionCwd(pageAssets)
                    : pageAssets;
                  return { pageAssets, sessionPageAssetsDir };
                },
                roomGrant,
                roomToolsRequested,
                scheduleTools: input.scheduleTools === true,
                runsInManagedWorktree,
                projectInstructions: input.projectInstructions,
                projectInstructionsWithoutNoteTools: input.projectInstructionsWithoutNoteTools,
                legacyProjectBriefHash: undefined,
                preloadedMcpServerNames,
              }),
              runtimeMode: input.runtimeMode,
              ...(descriptor.agentTurns || descriptor.turnMachine
                ? { liveOutsidePrompt: true }
                : {}),
              ...(descriptor.turnMachine ? { trackSilentToolCalls: true } : {}),
              reportRevisedToolCalls: (toolCallId) => revisedCheckRef.current(toolCallId),
              ...acpNativeLoggers,
            }).pipe(Effect.provideService(Scope.Scope, standbyScope));
            if (acp.process !== undefined) {
              yield* processes.track(input.threadId, acp.process);
            }
            yield* acp.initializeOnly();
            return { pooled: false as const, acp, credential, revisedCheckRef, pageAssetsRef };
          }),
        );
      }).pipe(Effect.ignoreCause({ log: false }));

    const discardStandby: NonNullable<AcpAdapterShape["discardStandby"]> = (key, options) =>
      key === "pool"
        ? Effect.sync(() => {
            poolWarmedByThreadId = undefined;
          }).pipe(
            Effect.andThen(
              options?.awaitInterrupt === true
                ? standbyRuntimes.discardAllPoolsAwaiting
                : standbyRuntimes.discardAllPools,
            ),
          )
        : standbyRuntimes.discard(key, options);

    const releaseCwdCache: NonNullable<AcpAdapterShape["releaseCwdCache"]> = (cwd) =>
      Effect.gen(function* () {
        const trimmed = cwd.trim();
        if (!trimmed) return;
        const resolved = path.resolve(trimmed);
        const real = yield* fileSystem
          .realPath(resolved)
          .pipe(Effect.orElseSucceed(() => resolved));
        const targets = new Set(
          [trimmed, resolved, real].map((value) =>
            process.platform === "win32" ? value.toLowerCase() : value,
          ),
        );
        yield* standbyRuntimes.discardPoolsMatching(
          (poolKey) => {
            try {
              const parsed = JSON.parse(poolKey) as { readonly cwd?: unknown };
              if (typeof parsed.cwd !== "string" || parsed.cwd.length === 0) return false;
              const candidate =
                process.platform === "win32" ? parsed.cwd.toLowerCase() : parsed.cwd;
              return targets.has(candidate);
            } catch {
              return false;
            }
          },
          { awaitInterrupt: true },
        );
      }).pipe(Effect.ignoreCause({ log: false }));

    return {
      provider: PROVIDER,
      capabilities: {
        sessionModelSwitch: "in-session",
        conversationRollback: descriptor.rollbackByNewSession ? "new-session" : "none",
        ...(descriptor.earlySessionStart
          ? { earlySessionStart: descriptor.earlySessionStart }
          : {}),
        ...(descriptor.steer || descriptor.steerByPrompt || descriptor.turnMachine?.steer === true
          ? { activeTurnSteering: "supported" as const }
          : {}),
        get nativeThreadFork(): "supported" | "unsupported" {
          return descriptor.conversationHistory !== undefined || supportsStandardFork !== false
            ? "supported"
            : "unsupported";
        },
        ...(threadGoalsConfig
          ? {
              threadGoals: "supported" as const,
              threadGoalPause: threadGoalsConfig.capabilities.pause
                ? ("supported" as const)
                : ("unsupported" as const),
              threadGoalBudget: threadGoalsConfig.capabilities.tokenBudget
                ? ("supported" as const)
                : ("unsupported" as const),
            }
          : {}),
      },
      startSession,
      ...(descriptor.standbyWarmUp === true
        ? {
            warmUpStandby,
            discardStandby,
            releaseCwdCache,
            ...(configuredStandbyPoolScope !== undefined
              ? { standbyPoolScope: configuredStandbyPoolScope }
              : {}),
          }
        : {}),
      defersContextAttachments: true,
      sendTurn,
      ...(steerTurn ? { steerTurn } : {}),
      interruptTurn,
      readThread,
      rollbackThread,
      respondToRequest,
      respondToUserInput,
      ...(setThreadGoal ? { setThreadGoal } : {}),
      ...(getThreadGoal ? { getThreadGoal } : {}),
      ...(clearThreadGoal ? { clearThreadGoal } : {}),
      stopSession,
      listSessions,
      hasSession,
      whenStopped,
      stopAll,
      noteExtensionsChanged,
      noteBeforeStop: processes.beforeStop,
      confirmThreadStopped: processes.confirm,
      listProcesses: processes.owners,
      ...(descriptor.subagents
        ? { readSubagentTranscript: readSubagentTranscript(descriptor.subagents) }
        : {}),
      ...(descriptor.swarm ? { swarm: swarmHandlers(descriptor.swarm) } : {}),
      ...(descriptor.deleteStoredSession
        ? {
            deleteStoredSession: ({
              resumeCursor,
              protectedCursors,
            }: {
              readonly resumeCursor: unknown;
              readonly protectedCursors: ReadonlyArray<unknown>;
            }) => {
              const parsed = parseAcpResumeCursor(resumeCursor);
              if (parsed === undefined) return Effect.void;
              const protectedIds = new Set<string>();
              for (const cursor of protectedCursors) {
                const other = parseAcpResumeCursor(cursor);
                if (other !== undefined) protectedIds.add(other.sessionId);
              }
              return descriptor.deleteStoredSession!(parsed.sessionId, protectedIds);
            },
          }
        : {}),
      ...(descriptor.measureStoredSession
        ? {
            measureStoredSession: ({
              resumeCursor,
              protectedCursors,
            }: {
              readonly resumeCursor: unknown;
              readonly protectedCursors: ReadonlyArray<unknown>;
            }) => {
              const parsed = parseAcpResumeCursor(resumeCursor);
              if (parsed === undefined) return Effect.succeed([]);
              const protectedIds = new Set<string>();
              for (const cursor of protectedCursors) {
                const other = parseAcpResumeCursor(cursor);
                if (other !== undefined) protectedIds.add(other.sessionId);
              }
              return descriptor.measureStoredSession!(parsed.sessionId, protectedIds);
            },
          }
        : {}),
      streamEvents: Stream.fromPubSub(runtimeEventPubSub),
    } satisfies AcpAdapterShape;
  });
}
