/**
 * CursorSdkAdapter — native `ProviderAdapterShape` backed by `@cursor/sdk`
 * running inside the instance's shared long-lived managed Node worker.
 *
 * Highlights:
 * - Zero CLI binary dependency: all turns, resumes, steers, compactions, and
 *   rollbacks run through the instance's warm `CursorSdkWorkerClient`.
 * - Strict cursor versioning: legacy `cursor-agent acp` resume cursors are
 *   never passed to `Agent.resume`; they fail under `resumePolicy: "required"`
 *   or fall back with `resumeFailed: true` so `ProviderService` marks
 *   `historyOwed` and carries the conversation recap forward automatically.
 * - Workspace executor pre-warming: `warmUpStandby` pre-warms the shared
 *   workspace executor (`prewarmLocalWorkspace`) with stable `hostMcpBridgeUrls`
 *   while per-session Bearer MCP credentials ride on `SendOptions.mcpServers`,
 *   yielding sub-millisecond executor hits for every new thread in a warmed repo.
 *
 * @module provider/Layers/CursorSdkAdapter
 */
// @effect-diagnostics nodeBuiltinImport:off - reads image attachments as base64 for SDK prompt blocks
import * as NodeFS from "node:fs/promises";
import * as NodePath from "node:path";

import {
  ApprovalRequestId,
  type CanonicalRequestType,
  type ChatAttachment,
  type McpElicitation,
  type UserInputResolvedPayload,
  type ProviderApprovalDecision,
  type RequestOpenedPayload,
  RuntimeRequestId,
  type CursorSettings,
  ProviderDriverKind,
  type ProviderFailureCategory,
  type ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderSession,
  RuntimeItemId,
  type RuntimeMode,
  RuntimeTaskId,
  type RuntimeUsageLimit,
  type ThreadId,
  TurnId,
} from "@threadlines/contracts";
import {
  MANAGED_WORKTREE_INSTRUCTION,
  renderThreadContextSeed,
  withContextSeedPreamble,
} from "@threadlines/shared/contextSeed";
import {
  PENDING_REQUEST_EXPIRED_REASON,
  PENDING_REQUEST_INTERRUPTED_REASON,
} from "@threadlines/shared/pendingRequests";
import { parseSessionKey } from "@threadlines/shared/threadParticipants";
import { usageResetTimeMs } from "@threadlines/shared/usageLimits";
import { randomUUIDv4 } from "@threadlines/shared/uuid";
import { measurePathBytes } from "../../storage/measurePathBytes.ts";
import { type UsageLedgerEntry } from "../../usage/usageLedger.ts";
import { cursorSdkTokenUsageToTotals, totalTokens } from "../../usage/usageTranscripts.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  isPlainFile,
  resolveAttachmentPath,
  stagedAttachmentPathKey,
} from "../../attachmentStore.ts";
import { ServerConfig } from "../../config.ts";
import { nextEventId } from "../../eventIds.ts";
import { TokenUsageTelemetry } from "../../telemetry/TokenUsageTelemetry.ts";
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
  COMMANDS_MCP_SERVER_NAME,
} from "../../mcp/commandTools.ts";
import { COMPUTER_MCP_SERVER_NAME } from "../../mcp/computerTools.ts";
import { DEVICE_MCP_SERVER_NAME } from "../../mcp/deviceTools.ts";
import { buildGuideInstructions } from "../../mcp/guideTools.ts";
import { mcpSessionRegistry } from "../../mcp/McpSessionRegistry.ts";
import { buildAgentPageInstructions, PAGES_MCP_SERVER_NAME } from "../../mcp/pageTools.ts";
import { ROOM_MCP_SERVER_NAME, roomEndpointGrant } from "../../mcp/roomToolAccess.ts";
import { buildScheduleInstructions } from "../../mcp/scheduleTools.ts";
import { ensurePageAssetsDir } from "../../pages/PageStore.ts";
import { isLinkedWorktreeCheckout } from "../../vcs/CheckoutPresence.ts";
import { buildComputerInstructions } from "../computerInstructions.ts";
import { buildDeviceInstructions } from "../deviceInstructions.ts";
import {
  type ProviderAdapterError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
  steerRejectedError,
} from "../Errors.ts";
import { buildFileAttachmentNote } from "../fileAttachmentPrompt.ts";
import { FILE_LINK_INSTRUCTIONS } from "../fileLinkInstructions.ts";
import { PROGRESS_NOTE_INSTRUCTIONS } from "../progressNoteInstructions.ts";
import { buildPreviewPanelInstructions } from "../previewPanelInstructions.ts";
import { withFailureCategory } from "../providerFailureCategory.ts";
import type {
  ProviderAdapterCapabilities,
  ProviderAdapterShape,
} from "../Services/ProviderAdapter.ts";
import {
  type CursorSdkTurnRunEntry,
  isLegacyNonSdkResumeCursor,
  makeCursorSdkResumeCursor,
  parseCursorSdkResumeCursor,
} from "../cursorSdk/CursorSdkCursor.ts";
import { mcpElicitationPrompt, mcpElicitationResponse } from "../mcpElicitation.ts";
import {
  type CursorAutoRules,
  cursorAutoRulesNotice,
  readCursorAutoRules,
} from "../cursorSdk/CursorSdkAutoRules.ts";
import { resolveCursorSdkModelSelection } from "../cursorSdk/CursorSdkModels.ts";
import { cursorSdkInstancePaths } from "../cursorSdk/CursorSdkPaths.ts";
import type {
  CursorSdkAgentUsage,
  CursorSdkImageInput,
  CursorSdkMcpElicitationResponse,
  CursorSdkMcpServerConfig,
  CursorSdkModelListItem,
  CursorSdkTokenUsage,
  CursorSdkToolApprovalDecision,
  CursorSdkToolApprovalRequest,
  CursorSdkUsageCost,
  CursorSdkWireError,
  CursorSdkWorkerEvent,
} from "../cursorSdk/CursorSdkProtocol.ts";
import {
  buildCursorSdkToolData,
  type CursorSdkToolIdentity,
  extractCursorSdkPlanMarkdown,
  extractCursorSdkTodos,
  identifyCursorSdkToolCall,
  isCursorSdkToolCallError,
} from "../cursorSdk/CursorSdkToolItems.ts";
import {
  cursorSdkReadsProjectAutoRules,
  cursorSdkSupportsToolApprovals,
} from "../cursorSdk/CursorSdkRuntime.ts";
import type {
  CursorSdkWorkerClientShape,
  CursorSdkWorkerError,
} from "../cursorSdk/CursorSdkWorkerClient.ts";
import type { EventNdjsonLogger } from "./EventNdjsonLogger.ts";

const PROVIDER = ProviderDriverKind.make("cursor");
const START_TIMEOUT = Duration.seconds(60);
const SEND_TIMEOUT = Duration.seconds(60);
const CONTROL_TIMEOUT = Duration.seconds(30);
/** How long a stopped start may hold up what comes after it. Shorter than the timeouts above. */
const STOPPED_START_WAIT = Duration.seconds(15);
const PREWARM_TIMEOUT = Duration.seconds(25);
const AGENT_USAGE_TIMEOUT = Duration.seconds(4);
const MAX_IMAGE_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export interface CursorSdkAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: CursorSettings;
  readonly worker: CursorSdkWorkerClientShape;
  readonly sdkVersion?: () => string | undefined;
  readonly catalog: () => ReadonlyArray<CursorSdkModelListItem>;
  readonly recordTurnUsage?: ((entry: UsageLedgerEntry) => Effect.Effect<void>) | undefined;
  readonly nativeEventLogger?: EventNdjsonLogger | undefined;
}

interface ToolTracker {
  readonly itemId: RuntimeItemId;
  readonly callId: string;
  readonly identity: CursorSdkToolIdentity;
  streamedOutput: string;
  taskId?: RuntimeTaskId;
  completed: boolean;
}

interface ActiveRunState {
  readonly turnId: TurnId;
  readonly runId: string;
  readonly modelSlug: string;
  readonly isPlanMode: boolean;
  readonly isCompaction: boolean;
  readonly done: Deferred.Deferred<void>;
  /** The one-time context this run's message carried. */
  readonly carried: { readonly instructions: boolean; readonly seed: string | undefined };
  /** Whether Grok has reported anything, so it has the message. */
  sawUpdate: boolean;
  assistantItemId: RuntimeItemId | undefined;
  reasoningItemId: RuntimeItemId | undefined;
  autoCompactionItemId: RuntimeItemId | undefined;
  /** The open message's text, and the open thinking step's. */
  assistantText: string;
  reasoningText: string;
  /** Whether this run has written any text: its result then repeats it. */
  wroteText: boolean;
  stopRequested: boolean;
  endedTurnsUsage: CursorSdkTokenUsage | undefined;
  readonly openTurnModelCalls: Array<CursorSdkTokenUsage>;
  sdkMessageUsage: CursorSdkTokenUsage | undefined;
  usageRecorded: boolean;
  readonly tools: Map<string, ToolTracker>;
}

type RunEvent = Extract<CursorSdkWorkerEvent, { readonly runId: string }>;

interface PendingUserInput {
  readonly elicitation: McpElicitation;
  readonly turnId: TurnId;
  responding: boolean;
}

interface PendingApproval {
  readonly approvalId: string;
  readonly requestType: CanonicalRequestType;
  readonly turnId: TurnId;
  readonly itemId?: RuntimeItemId;
  responding?: ProviderApprovalDecision;
}

interface BackgroundCommand {
  readonly toolCallId: string | undefined;
  readonly description: string;
}

interface SessionState {
  readonly threadId: ThreadId;
  readonly scope: Scope.Closeable;
  readonly lifecycle: Semaphore.Semaphore;
  readonly usageFetchLock: Semaphore.Semaphore;
  readonly directory: string;
  readonly runtimeMode: RuntimeMode;
  readonly autoReview: boolean;
  readonly sandboxEnabled: boolean;
  readonly toolApprovalEnabled: boolean;
  readonly pendingUserInputs: Map<ApprovalRequestId, PendingUserInput>;
  readonly pendingApprovals: Map<ApprovalRequestId, PendingApproval>;
  readonly approvalIdToRequestId: Map<string, ApprovalRequestId>;
  // Like Claude, a new session asks before reading attachments from older sessions.
  readonly stagedAttachmentPaths: Set<string>;
  readonly stagedPathsByRun: Map<string, ReadonlyArray<string>>;
  readonly mcpToken: string;
  readonly roomEndpoint: boolean;
  readonly agentPageAssetsDir: string | undefined;
  readonly commandRequests: boolean;
  readonly deviceTools: boolean;
  readonly computerTools: boolean;
  readonly instructionsPrefix: string;
  readonly hostMcpBridgeUrls: ReadonlyArray<string>;
  agentId: string;
  planMode: boolean;
  session: ProviderSession;
  turns: Array<CursorSdkTurnRunEntry>;
  readonly seenUsageRunIds: Set<string>;
  usageCostBaselineValid: boolean;
  startedRunCount: number;
  readonly initialContextSeed: string | undefined;
  pendingContextSeed: string | undefined;
  instructionsDelivered: boolean;
  hasCompletedAnySend: boolean;
  activeRun: ActiveRunState | undefined;
  /** The turn whose message is on its way to Grok, so a stop can still catch it. */
  startingTurn: { stopRequested: boolean } | undefined;
  /** Commands Grok left running, which outlive their turn. */
  readonly backgroundCommands: Map<string, BackgroundCommand>;
  /** Whether the SDK this session runs on follows a project's own Smart Auto rules. */
  readonly followsProjectAutoRules: boolean;
  /** Fingerprint of the project rules this chat last mentioned. */
  mentionedAutoRules: string | undefined;
  readonly pendingRunEvents: Array<RunEvent>;
  attachingRun: boolean;
  stopped: boolean;
  closing: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function runtimeModeToSdkFlags(mode: RuntimeMode, sdkVersion: string | undefined) {
  const toolApprovalEnabled = mode !== "full-access" && cursorSdkSupportsToolApprovals(sdkVersion);
  const autoReview = mode === "auto" || (mode !== "full-access" && !toolApprovalEnabled);
  return {
    autoReview,
    sandboxEnabled: autoReview && process.platform !== "win32",
    toolApprovalEnabled,
  };
}

function approvalPayload(request: CursorSdkToolApprovalRequest): RequestOpenedPayload {
  const common = {
    availableDecisions: ["accept", "decline", "cancel"] as const,
    ...(request.reason?.trim() ? { reason: request.reason.trim() } : {}),
  };
  const { kind } = request;
  switch (kind) {
    case "shell": {
      const { command, workingDirectory } = request;
      return {
        ...common,
        requestType: "command_execution_approval",
        detail: command.trim() || "Run command",
        args: { kind, command, cwd: workingDirectory, workingDirectory },
      };
    }
    case "write": {
      const { path, isNewFile, diff } = request;
      return {
        ...common,
        requestType: "file_change_approval",
        detail: (isNewFile ? "Create " : "Edit ") + path,
        args: { kind, path, isNewFile, diff },
      };
    }
    case "delete":
      return {
        ...common,
        requestType: "file_change_approval",
        detail: "Delete " + request.path,
        args: { kind, path: request.path },
      };
    case "read":
      return {
        ...common,
        requestType: "file_read_approval",
        detail: request.path,
        blockedPath: request.path,
        args: { kind, path: request.path },
      };
    case "mcp": {
      const toolName = request.serverName + "/" + request.toolName;
      return {
        ...common,
        requestType: "dynamic_tool_call",
        detail: toolName,
        args: {
          kind,
          serverName: request.serverName,
          toolName,
          tool: request.toolName,
          input: request.args,
        },
      };
    }
    case "unknown":
      return {
        ...common,
        requestType: "permissions_approval",
        defaultToNo: true,
        detail: "Allow Grok Build to use " + String(request.original.kind) + "?",
        args: request.original,
      };
  }
}

function approvalDecision(decision: ProviderApprovalDecision): CursorSdkToolApprovalDecision {
  switch (decision) {
    case "accept":
    case "acceptForSession":
      return { kind: "approved" };
    case "decline":
      return { kind: "rejected", reason: "Rejected by user." };
    case "cancel":
      return { kind: "rejected", reason: "Cancelled by user.", interrupt: true };
  }
}

export function classifyWireErrorCategory(
  error: CursorSdkWireError | undefined,
): ProviderFailureCategory | undefined {
  if (!error) return undefined;
  const name = error.name.toLowerCase();
  const code = error.code?.toLowerCase() ?? "";
  if (name.includes("authentication") || error.status === 401) return "auth";
  if (name.includes("ratelimit") || error.status === 429) return "rate_limit";
  if (name.includes("runlimitreached") || code === "run_limit_reached") return "execution_limit";
  if (name.includes("network") || error.status === 503 || error.status === 504) return "network";
  if (
    name.includes("configuration") ||
    name.includes("invalidlocalmodel") ||
    error.status === 400 ||
    error.status === 404
  ) {
    return "validation";
  }
  if (error.status !== undefined && error.status >= 500) return "server_error";
  return undefined;
}

const PLAN_USAGE_LIMIT_ERROR_CODES: ReadonlySet<string> = new Set([
  "free_user_usage_limit",
  "pro_user_usage_limit",
  "free_user_rate_limit_exceeded",
  "pro_user_rate_limit_exceeded",
  "usage_pricing_required",
  "usage_pricing_required_changeable",
  "usage_limit",
  "usage_limit_exceeded",
  "plan_limit",
  "quota_exceeded",
  "spend_limit_reached",
]);

const RPM_THROTTLE_ERROR_CODES: ReadonlySet<string> = new Set([
  "rate_limited",
  "api_key_rate_limit",
  "too_many_requests",
  "rpm_limit_exceeded",
  "tpm_limit_exceeded",
]);

const PLAN_USAGE_LIMIT_MESSAGE_PATTERN =
  /\b(?:usage|monthly|weekly|plan|spend(?:ing)?|included)\s+limit\b|\bout of (?:usage|credits|allowance)\b/iu;

const RPM_THROTTLE_MESSAGE_PATTERN =
  /\b(?:(?:requests?|tokens?)\s+per\s+(?:second|minute|hour)|per\s+(?:second|minute|hour)|rpm|tpm|too\s+many\s+requests|concurrent\s+requests?|requests?\s+rate)\b/iu;

/**
 * True only when the error explicitly signals plan/usage allowance exhaustion,
 * never for a brief RPM/concurrency 429 throttle (`RATE_LIMITED`,
 * `API_KEY_RATE_LIMIT`, "Too many requests").
 */
export function isCursorSdkPlanUsageLimitError(error: CursorSdkWireError | undefined): boolean {
  if (!error) return false;
  const code = error.code?.trim().toLowerCase() ?? "";
  if (code.length > 0) {
    if (PLAN_USAGE_LIMIT_ERROR_CODES.has(code)) {
      return true;
    }
    if (RPM_THROTTLE_ERROR_CODES.has(code)) {
      return false;
    }
  }
  if (classifyWireErrorCategory(error) !== "rate_limit") {
    return false;
  }
  if (RPM_THROTTLE_MESSAGE_PATTERN.test(error.message)) {
    return false;
  }
  return PLAN_USAGE_LIMIT_MESSAGE_PATTERN.test(error.message);
}

/**
 * Builds `RuntimeUsageLimit` for a failed turn when Cursor explicitly signaled
 * plan usage limit exhaustion. Uses `X-RateLimit-Reset` (`rateLimit.reset`)
 * when in the future, falling back to `retryAfterMs`.
 */
export function cursorSdkUsageLimitFromError(
  error: CursorSdkWireError | undefined,
  nowMs: number,
): RuntimeUsageLimit | undefined {
  if (!isCursorSdkPlanUsageLimitError(error)) return undefined;
  const resetMs = usageResetTimeMs(error?.rateLimit?.reset);
  const futureResetMs = resetMs !== undefined && resetMs > nowMs ? resetMs : undefined;
  const retryAfterResetMs =
    futureResetMs === undefined &&
    typeof error?.retryAfterMs === "number" &&
    Number.isFinite(error.retryAfterMs) &&
    error.retryAfterMs > 0
      ? nowMs + error.retryAfterMs
      : undefined;
  const effectiveResetMs = futureResetMs ?? retryAfterResetMs;
  return effectiveResetMs !== undefined
    ? { resetsAt: new Date(effectiveResetMs).toISOString() }
    : {};
}

export function sumCursorSdkTokenUsage(
  entries: ReadonlyArray<CursorSdkTokenUsage | undefined>,
): CursorSdkTokenUsage | undefined {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let sawAny = false;
  let sawReasoning = false;
  for (const entry of entries) {
    if (!entry) continue;
    sawAny = true;
    inputTokens += Math.max(0, entry.inputTokens);
    outputTokens += Math.max(0, entry.outputTokens);
    cacheReadTokens += Math.max(0, entry.cacheReadTokens);
    cacheWriteTokens += Math.max(0, entry.cacheWriteTokens);
    if (entry.reasoningTokens !== undefined) {
      sawReasoning = true;
      reasoningTokens += Math.max(0, entry.reasoningTokens);
    }
  }
  if (!sawAny) return undefined;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens: inputTokens + outputTokens,
    ...(sawReasoning ? { reasoningTokens } : {}),
  };
}

function usageCostToUsd(cost: CursorSdkUsageCost | undefined): number | null {
  if (!cost) return null;
  if (
    typeof cost.chargedCents === "number" &&
    Number.isFinite(cost.chargedCents) &&
    cost.chargedCents > 0
  ) {
    return cost.chargedCents / 100;
  }
  if (
    typeof cost.rawCostCents === "number" &&
    Number.isFinite(cost.rawCostCents) &&
    cost.rawCostCents > 0
  ) {
    return cost.rawCostCents / 100;
  }
  if (
    (typeof cost.chargedCents === "number" &&
      Number.isFinite(cost.chargedCents) &&
      cost.chargedCents === 0) ||
    (typeof cost.rawCostCents === "number" &&
      Number.isFinite(cost.rawCostCents) &&
      cost.rawCostCents === 0)
  ) {
    return 0;
  }
  return null;
}

/**
 * Extracts a single turn's USD cost (and server token usage) from
 * `agent.getUsage()` without ever misattributing multi-turn deltas. Prefers
 * exact `runUsageRef` matching; falls back to diffing `runs` only when the
 * session baseline is unbroken and exactly one unseen run appeared.
 */
export function extractTurnCostUsdFromAgentUsage(input: {
  readonly agentUsage: CursorSdkAgentUsage;
  readonly seenUsageRunIds: ReadonlySet<string>;
  readonly baselineValid: boolean;
}): {
  readonly costUsd: number | null;
  readonly usage?: CursorSdkTokenUsage | undefined;
  readonly matched: boolean;
  readonly nextSeenRunIds: ReadonlyArray<string>;
} {
  const runs = input.agentUsage.runs;
  const nextSeenRunIds = runs.map((entry) => entry.runId).filter((id) => id.length > 0);
  if (input.agentUsage.runUsageRef) {
    const exact = runs.find((entry) => entry.runId === input.agentUsage.runUsageRef);
    if (exact) {
      return {
        costUsd: usageCostToUsd(exact.cost),
        ...(exact.usage ? { usage: exact.usage } : {}),
        matched: true,
        nextSeenRunIds,
      };
    }
    return { costUsd: null, matched: false, nextSeenRunIds };
  }
  if (!input.baselineValid) {
    return { costUsd: null, matched: false, nextSeenRunIds };
  }
  const unseen = runs.filter(
    (entry) => entry.runId.length > 0 && !input.seenUsageRunIds.has(entry.runId),
  );
  if (unseen.length === 1) {
    const only = unseen[0]!;
    return {
      costUsd: usageCostToUsd(only.cost),
      ...(only.usage ? { usage: only.usage } : {}),
      matched: true,
      nextSeenRunIds,
    };
  }
  return { costUsd: null, matched: false, nextSeenRunIds };
}

function toAdapterRequestError(method: string) {
  return (error: CursorSdkWorkerError): ProviderAdapterRequestError =>
    new ProviderAdapterRequestError({
      provider: PROVIDER,
      method,
      detail: error.message,
      ...(error.code !== undefined ? { code: error.code } : {}),
      cause: error,
    });
}

function parseTokenUsageRecord(raw: unknown): CursorSdkTokenUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const inputTokens = typeof raw.inputTokens === "number" ? raw.inputTokens : undefined;
  const outputTokens = typeof raw.outputTokens === "number" ? raw.outputTokens : undefined;
  const cacheReadTokens = typeof raw.cacheReadTokens === "number" ? raw.cacheReadTokens : 0;
  const cacheWriteTokens = typeof raw.cacheWriteTokens === "number" ? raw.cacheWriteTokens : 0;
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const totalTokens =
    typeof raw.totalTokens === "number" ? raw.totalTokens : inputTokens + outputTokens;
  const reasoningTokens = typeof raw.reasoningTokens === "number" ? raw.reasoningTokens : undefined;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };
}

export const makeCursorSdkAdapter = Effect.fn("makeCursorSdkAdapter")(function* (
  options: CursorSdkAdapterOptions,
): Effect.fn.Return<
  ProviderAdapterShape<ProviderAdapterError>,
  never,
  ServerConfig | FileSystem.FileSystem | Scope.Scope
> {
  const serverConfig = yield* ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const parentScope = yield* Scope.Scope;
  const tokenTelemetry = yield* Effect.serviceOption(TokenUsageTelemetry);
  const runtimeEventPubSub = yield* Effect.acquireRelease(
    PubSub.unbounded<ProviderRuntimeEvent>(),
    PubSub.shutdown,
  );
  const sessions = new Map<ThreadId, SessionState>();
  const instancePaths = cursorSdkInstancePaths(serverConfig.stateDir, String(options.instanceId));

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const stableHostMcpBridgeUrls = (): ReadonlyArray<string> => [
    mcpEndpointUrl(serverConfig.port),
    mcpRoomEndpointUrl(serverConfig.port),
    mcpPagesEndpointUrl(serverConfig.port),
    mcpCommandsEndpointUrl(serverConfig.port),
    mcpDeviceEndpointUrl(serverConfig.port),
    mcpComputerEndpointUrl(serverConfig.port),
  ];

  const buildSessionMcpServers = (
    ctx: SessionState,
  ): Readonly<Record<string, CursorSdkMcpServerConfig>> => {
    const authHeader = { Authorization: `Bearer ${ctx.mcpToken}` };
    const servers: Record<string, CursorSdkMcpServerConfig> = {
      [BROWSER_MCP_SERVER_NAME]: {
        type: "http",
        url: mcpEndpointUrl(serverConfig.port),
        headers: authHeader,
      },
    };
    if (ctx.roomEndpoint) {
      servers[ROOM_MCP_SERVER_NAME] = {
        type: "http",
        url: mcpRoomEndpointUrl(serverConfig.port),
        headers: authHeader,
      };
    }
    if (ctx.agentPageAssetsDir !== undefined) {
      servers[PAGES_MCP_SERVER_NAME] = {
        type: "http",
        url: mcpPagesEndpointUrl(serverConfig.port),
        headers: authHeader,
      };
    }
    if (ctx.commandRequests) {
      servers[COMMANDS_MCP_SERVER_NAME] = {
        type: "http",
        url: mcpCommandsEndpointUrl(serverConfig.port),
        headers: authHeader,
      };
    }
    if (ctx.deviceTools) {
      servers[DEVICE_MCP_SERVER_NAME] = {
        type: "http",
        url: mcpDeviceEndpointUrl(serverConfig.port),
        headers: authHeader,
      };
    }
    if (ctx.computerTools) {
      servers[COMPUTER_MCP_SERVER_NAME] = {
        type: "http",
        url: mcpComputerEndpointUrl(serverConfig.port),
        headers: authHeader,
      };
    }
    return servers;
  };

  const emit = (event: ProviderRuntimeEvent) => PubSub.publish(runtimeEventPubSub, event);

  const eventBase = (ctx: SessionState, turnId: TurnId | undefined) =>
    Effect.gen(function* () {
      const id = yield* nextEventId;
      const createdAt = yield* nowIso;
      return {
        eventId: id,
        provider: PROVIDER,
        threadId: ctx.threadId,
        createdAt,
        ...(turnId !== undefined ? { turnId } : {}),
        providerRefs: {
          providerThreadId: ctx.agentId,
        },
      };
    });

  const resumeCursorFor = (ctx: SessionState) =>
    makeCursorSdkResumeCursor({
      agentId: ctx.agentId,
      stateRoot: instancePaths.sessionsDir,
      turns: ctx.turns,
      autoRules: ctx.mentionedAutoRules,
    });

  /** Ends the read grants of runs whose messages are no longer in the conversation. */
  const dropStagedPaths = (ctx: SessionState, runIds: ReadonlyArray<string>) => {
    for (const runId of runIds) ctx.stagedPathsByRun.delete(runId);
    ctx.stagedAttachmentPaths.clear();
    for (const paths of ctx.stagedPathsByRun.values()) {
      for (const path of paths) ctx.stagedAttachmentPaths.add(path);
    }
  };

  /** Every command still running, as one level signal. */
  const publishBackgroundCommands = (ctx: SessionState) =>
    Effect.gen(function* () {
      yield* emit({
        type: "task.snapshot.updated",
        ...(yield* eventBase(ctx, ctx.activeRun?.turnId)),
        payload: {
          tasks: [...ctx.backgroundCommands].map(([taskId, command]) => ({
            taskId: RuntimeTaskId.make(taskId),
            taskType: "local_bash",
            kind: "command" as const,
            description: command.description,
            stoppable: true,
            // Grok never wakes for a command that ends, so nothing waits on one.
            awaited: false,
            ...(command.toolCallId !== undefined ? { toolUseId: command.toolCallId } : {}),
          })),
        },
      });
    });

  const startBackgroundCommand = (
    ctx: SessionState,
    event: Extract<CursorSdkWorkerEvent, { readonly type: "background.started" }>,
  ) =>
    Effect.gen(function* () {
      const description = event.title?.trim() || event.command.trim();
      ctx.backgroundCommands.set(event.taskId, { toolCallId: event.toolCallId, description });
      yield* emit({
        type: "task.started",
        ...(yield* eventBase(ctx, ctx.activeRun?.turnId)),
        payload: {
          taskId: RuntimeTaskId.make(event.taskId),
          taskType: "local_bash",
          ...(event.toolCallId !== undefined ? { toolUseId: event.toolCallId } : {}),
          isBackgrounded: true,
          pendingCountManagedBySnapshot: true,
          description,
          stoppable: true,
        },
      });
      yield* publishBackgroundCommands(ctx);
    });

  const endBackgroundCommands = (
    ctx: SessionState,
    taskIds: ReadonlyArray<string>,
    status: "completed" | "failed" | "stopped",
  ) =>
    Effect.gen(function* () {
      let ended = false;
      for (const taskId of taskIds) {
        const command = ctx.backgroundCommands.get(taskId);
        if (!command) continue;
        ctx.backgroundCommands.delete(taskId);
        ended = true;
        yield* emit({
          type: "task.completed",
          ...(yield* eventBase(ctx, ctx.activeRun?.turnId)),
          payload: {
            taskId: RuntimeTaskId.make(taskId),
            taskType: "local_bash",
            ...(command.toolCallId !== undefined ? { toolUseId: command.toolCallId } : {}),
            pendingCountManagedBySnapshot: true,
            status,
          },
        });
      }
      if (ended) yield* publishBackgroundCommands(ctx);
    });

  const endAllBackgroundCommands = (ctx: SessionState) =>
    endBackgroundCommands(ctx, [...ctx.backgroundCommands.keys()], "stopped");

  const resolveApproval = (
    ctx: SessionState,
    requestId: ApprovalRequestId,
    outcome: {
      readonly decision?: ProviderApprovalDecision;
      readonly reason?: string;
    },
  ) =>
    Effect.gen(function* () {
      const pending = ctx.pendingApprovals.get(requestId);
      if (!pending) return;
      ctx.pendingApprovals.delete(requestId);
      ctx.approvalIdToRequestId.delete(pending.approvalId);
      yield* emit({
        type: "request.resolved",
        ...(yield* eventBase(ctx, pending.turnId)),
        requestId: RuntimeRequestId.make(requestId),
        ...(pending.itemId ? { itemId: pending.itemId } : {}),
        payload: { requestType: pending.requestType, ...outcome },
      });
    });

  const resolveUserInput = (
    ctx: SessionState,
    requestId: ApprovalRequestId,
    payload: UserInputResolvedPayload,
  ) =>
    Effect.gen(function* () {
      const pending = ctx.pendingUserInputs.get(requestId);
      if (!pending) return;
      ctx.pendingUserInputs.delete(requestId);
      yield* emit({
        type: "user-input.resolved",
        ...(yield* eventBase(ctx, pending.turnId)),
        requestId: RuntimeRequestId.make(requestId),
        payload,
      });
    });

  const closeUserInputs = (ctx: SessionState, reason: string) =>
    Effect.forEach(
      [...ctx.pendingUserInputs.keys()],
      (id) => resolveUserInput(ctx, id, { answers: {}, reason }),
      {
        discard: true,
      },
    );

  const sendElicitation = (
    ctx: SessionState,
    elicitationRequestId: string,
    response: CursorSdkMcpElicitationResponse,
  ) =>
    options.worker
      .request(
        "agent.elicitation.respond",
        {
          sessionKey: String(ctx.threadId),
          elicitationRequestId,
          response,
        },
        { timeout: CONTROL_TIMEOUT },
      )
      .pipe(Effect.mapError(toAdapterRequestError("agent.elicitation.respond")));

  const openElicitation = (
    ctx: SessionState,
    run: ActiveRunState,
    event: Extract<RunEvent, { type: "run.elicitation_request" }>,
  ) =>
    Effect.gen(function* () {
      const requestId = ApprovalRequestId.make(event.elicitationRequestId);
      if (ctx.pendingUserInputs.has(requestId)) return;
      const elicitation = mcpElicitationPrompt(event.request);
      const base = yield* eventBase(ctx, run.turnId);
      if (ctx.stopped || run.stopRequested || ctx.activeRun !== run || !elicitation) {
        yield* sendElicitation(ctx, requestId, { action: elicitation ? "cancel" : "decline" });
        return;
      }
      ctx.pendingUserInputs.set(requestId, { elicitation, turnId: run.turnId, responding: false });
      yield* emit({
        type: "user-input.requested",
        ...base,
        requestId: RuntimeRequestId.make(requestId),
        payload: { questions: [], isBlocking: true, elicitation },
      });
    });

  const closePendingRequests = (ctx: SessionState, reason: string) =>
    Effect.gen(function* () {
      yield* closeUserInputs(ctx, reason);
      yield* Effect.forEach(
        [...ctx.pendingApprovals.keys()],
        (id) => resolveApproval(ctx, id, { reason }),
        {
          discard: true,
        },
      );
    });

  const sendApproval = (
    ctx: SessionState,
    approvalId: string,
    decision: CursorSdkToolApprovalDecision,
  ) =>
    options.worker
      .request(
        "agent.approval.respond",
        {
          sessionKey: String(ctx.threadId),
          approvalId,
          decision,
        },
        { timeout: CONTROL_TIMEOUT },
      )
      .pipe(Effect.mapError(toAdapterRequestError("agent.approval.respond")));

  const rejectApproval = (ctx: SessionState, approvalId: string) =>
    sendApproval(ctx, approvalId, { kind: "rejected", reason: "Approval unavailable." }).pipe(
      Effect.ignore,
    );

  const openApproval = (
    ctx: SessionState,
    run: ActiveRunState,
    event: Extract<RunEvent, { type: "run.approval_request" }>,
  ) =>
    Effect.gen(function* () {
      const { approvalId, request } = event;
      if (ctx.approvalIdToRequestId.has(approvalId)) return;
      if (ctx.stopped || run.stopRequested) return yield* rejectApproval(ctx, approvalId);
      // Only attached Threadlines servers enforce their own grants. A familiar
      // name on an unattached server still needs the user's approval.
      if (
        (request.kind === "mcp" &&
          Object.hasOwn(buildSessionMcpServers(ctx), request.serverName)) ||
        (request.kind === "read" &&
          NodePath.isAbsolute(request.path) &&
          !request.path.split(/[\\/]/u).includes("..") &&
          ctx.stagedAttachmentPaths.has(stagedAttachmentPathKey(request.path)) &&
          isPlainFile(request.path))
      ) {
        const sent = yield* sendApproval(ctx, approvalId, { kind: "approved" }).pipe(Effect.result);
        if (sent._tag === "Success") return;
        // If delivery failed, leave the user a card they can retry.
      }
      const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
      const payload = approvalPayload(request);
      const tracker = request.toolCallId ? run.tools.get(request.toolCallId) : undefined;
      const item = tracker && !tracker.completed ? { itemId: tracker.itemId } : {};
      const base = yield* eventBase(ctx, run.turnId);
      if (ctx.stopped || run.stopRequested || ctx.activeRun !== run) {
        return yield* rejectApproval(ctx, approvalId);
      }
      ctx.pendingApprovals.set(requestId, {
        approvalId,
        requestType: payload.requestType,
        turnId: run.turnId,
        ...item,
      });
      ctx.approvalIdToRequestId.set(approvalId, requestId);
      yield* emit({
        type: "request.opened",
        ...base,
        ...item,
        requestId: RuntimeRequestId.make(requestId),
        payload,
      });
    });

  const logNativeEvent = (
    threadId: ThreadId,
    method: string,
    payload: unknown,
    streamFragment: boolean,
  ) => {
    const logger = options.nativeEventLogger;
    if (!logger || (streamFragment && logger.keepsStreamFragments === false)) {
      return Effect.void;
    }
    return Effect.flatMap(nowIso, (observedAt) =>
      logger.write(
        {
          observedAt,
          event: { provider: PROVIDER, method, payload },
        },
        threadId,
        { streamFragment },
      ),
    ).pipe(Effect.ignore);
  };

  const closeReasoning = (ctx: SessionState, run: ActiveRunState) =>
    Effect.gen(function* () {
      if (!run.reasoningItemId) return;
      const itemId = run.reasoningItemId;
      const summary = run.reasoningText.trim();
      run.reasoningItemId = undefined;
      run.reasoningText = "";
      yield* emit({
        type: "item.completed",
        ...(yield* eventBase(ctx, run.turnId)),
        itemId,
        payload: {
          itemType: "reasoning",
          status: "completed",
          title: "Thinking",
          ...(summary ? { data: { summary } } : {}),
        },
      });
    });

  /** Ends the open message, so the text after the next step starts its own. */
  const closeMessage = (ctx: SessionState, run: ActiveRunState) =>
    Effect.gen(function* () {
      if (!run.assistantItemId) return;
      const itemId = run.assistantItemId;
      const text = run.assistantText;
      run.assistantItemId = undefined;
      run.assistantText = "";
      yield* emit({
        type: "item.completed",
        ...(yield* eventBase(ctx, run.turnId)),
        itemId,
        payload: { itemType: "assistant_message", status: "completed", data: { text } },
      });
    });

  const closeAssistantItems = (ctx: SessionState, run: ActiveRunState) =>
    closeReasoning(ctx, run).pipe(Effect.andThen(closeMessage(ctx, run)));

  const resolveObservedRunUsage = (
    run: ActiveRunState,
    completedUsage?: CursorSdkTokenUsage,
  ): CursorSdkTokenUsage | undefined =>
    completedUsage ??
    sumCursorSdkTokenUsage([run.endedTurnsUsage, ...run.openTurnModelCalls]) ??
    run.sdkMessageUsage;

  const finalizeRunUsage = (
    ctx: SessionState,
    run: ActiveRunState,
    input: {
      readonly completedUsage?: CursorSdkTokenUsage | undefined;
      readonly resolvedModel?: string | undefined;
      readonly fetchServerCost: boolean;
    },
  ): Effect.Effect<void> => {
    const recordTurnUsage = options.recordTurnUsage;
    const telemetry = Option.getOrUndefined(tokenTelemetry);
    if (run.usageRecorded || (!recordTurnUsage && telemetry === undefined)) return Effect.void;
    run.usageRecorded = true;
    const consentSnapshot = telemetry?.captureConsent() ?? null;

    const observed = resolveObservedRunUsage(run, input.completedUsage);
    const localTotals = observed ? cursorSdkTokenUsageToTotals(observed) : undefined;
    const hasLocalTokens = localTotals !== undefined && totalTokens(localTotals) > 0;

    if (!input.fetchServerCost || (!recordTurnUsage && hasLocalTokens)) {
      if (!input.fetchServerCost) {
        ctx.usageCostBaselineValid = false;
      }
      if (!hasLocalTokens) return Effect.void;
      const sessionId = ctx.agentId;
      const turnId = run.runId;
      const model = input.resolvedModel?.trim() || run.modelSlug || "default";
      telemetry?.record({ provider: PROVIDER, model, totals: localTotals }, consentSnapshot);
      if (!recordTurnUsage) return Effect.void;
      return Effect.gen(function* () {
        const atMs = yield* Clock.currentTimeMillis;
        yield* recordTurnUsage({
          atMs,
          sessionId,
          turnId,
          model,
          totals: localTotals,
          costUsd: null,
          cwd: ctx.directory,
        }).pipe(Effect.ignore);
      });
    }

    const sessionId = ctx.agentId;
    const turnId = run.runId;
    const model = input.resolvedModel?.trim() || run.modelSlug || "default";
    const sessionKey = String(ctx.threadId);
    const startedCountSnapshot = ctx.startedRunCount;

    return Effect.gen(function* () {
      const atMs = yield* Clock.currentTimeMillis;
      let ledgerWritten = false;
      const writeOnce = (
        totals: ReturnType<typeof cursorSdkTokenUsageToTotals>,
        costUsd: number | null,
      ) =>
        Effect.suspend(() => {
          if (ledgerWritten) return Effect.void;
          ledgerWritten = true;
          telemetry?.record({ provider: PROVIDER, model, totals }, consentSnapshot);
          if (!recordTurnUsage) return Effect.void;
          return recordTurnUsage({
            atMs,
            sessionId,
            turnId,
            model,
            totals,
            costUsd,
            cwd: ctx.directory,
          }).pipe(Effect.uninterruptible, Effect.ignore);
        });

      yield* ctx.usageFetchLock
        .withPermit(
          Effect.gen(function* () {
            const usageResult = yield* options.worker
              .request(
                "agent.usage",
                { sessionKey, agentId: sessionId, runId: turnId },
                { timeout: AGENT_USAGE_TIMEOUT },
              )
              .pipe(Effect.result);

            let costUsd: number | null = null;
            let effectiveTotals = hasLocalTokens ? localTotals : undefined;
            if (usageResult._tag === "Success") {
              // If another turn has already started while this lookup was in flight,
              // never let the single-unseen-run fallback steal the later turn's cost.
              const canUseBaselineFallback =
                ctx.usageCostBaselineValid && ctx.startedRunCount === startedCountSnapshot;
              const extracted = extractTurnCostUsdFromAgentUsage({
                agentUsage: usageResult.success,
                seenUsageRunIds: ctx.seenUsageRunIds,
                baselineValid: canUseBaselineFallback,
              });
              for (const runId of extracted.nextSeenRunIds) {
                ctx.seenUsageRunIds.add(runId);
              }
              if (!extracted.matched) {
                ctx.usageCostBaselineValid = false;
              }
              costUsd = extracted.costUsd;
              if (!effectiveTotals && extracted.matched && extracted.usage) {
                const serverTotals = cursorSdkTokenUsageToTotals(extracted.usage);
                if (totalTokens(serverTotals) > 0) {
                  effectiveTotals = serverTotals;
                }
              }
            } else {
              ctx.usageCostBaselineValid = false;
            }

            if (effectiveTotals && totalTokens(effectiveTotals) > 0) {
              yield* writeOnce(effectiveTotals, costUsd);
            } else {
              ctx.usageCostBaselineValid = false;
            }
          }),
        )
        .pipe(
          Effect.onInterrupt(() => (hasLocalTokens ? writeOnce(localTotals, null) : Effect.void)),
          Effect.forkIn(parentScope),
        );
    });
  };

  const emitTokenUsage = (ctx: SessionState, turnId: TurnId, usage: CursorSdkTokenUsage) =>
    Effect.gen(function* () {
      const usedTokens = Math.max(0, Math.round(usage.inputTokens));
      const totalProcessedTokens = Math.max(
        usedTokens,
        Math.round(usage.totalTokens ?? usage.inputTokens + usage.outputTokens),
      );
      yield* emit({
        type: "thread.token-usage.updated",
        ...(yield* eventBase(ctx, turnId)),
        payload: {
          usage: {
            usedTokens,
            totalProcessedTokens,
            inputTokens: Math.max(0, Math.round(usage.inputTokens)),
            cachedInputTokens: Math.max(0, Math.round(usage.cacheReadTokens)),
            outputTokens: Math.max(0, Math.round(usage.outputTokens)),
            ...(usage.reasoningTokens !== undefined
              ? { reasoningOutputTokens: Math.max(0, Math.round(usage.reasoningTokens)) }
              : {}),
            lastUsedTokens: usedTokens,
            lastInputTokens: Math.max(0, Math.round(usage.inputTokens)),
            lastCachedInputTokens: Math.max(0, Math.round(usage.cacheReadTokens)),
            lastOutputTokens: Math.max(0, Math.round(usage.outputTokens)),
            ...(usage.reasoningTokens !== undefined
              ? { lastReasoningOutputTokens: Math.max(0, Math.round(usage.reasoningTokens)) }
              : {}),
            compactsAutomatically: true,
          },
        },
      });
    });

  const handleDeltaUpdate = (
    ctx: SessionState,
    run: ActiveRunState,
    update: Readonly<Record<string, unknown>>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const updateType = typeof update.type === "string" ? update.type : "";
      const isFragment =
        updateType === "text-delta" ||
        updateType === "thinking-delta" ||
        updateType === "shell-tool-call-delta" ||
        updateType === "partial-tool-call";
      yield* logNativeEvent(ctx.threadId, `delta:${updateType}`, update, isFragment);

      switch (updateType) {
        case "text-delta": {
          const delta = typeof update.text === "string" ? update.text : "";
          if (!delta) return;
          if (!run.assistantItemId) {
            // Blank lines between steps are not a message.
            if (!delta.trim()) return;
            const itemId = RuntimeItemId.make(yield* randomUUIDv4);
            run.assistantItemId = itemId;
            run.wroteText = true;
            yield* emit({
              type: "item.started",
              ...(yield* eventBase(ctx, run.turnId)),
              itemId,
              payload: { itemType: "assistant_message", status: "inProgress" },
            });
          }
          run.assistantText += delta;
          yield* emit({
            type: "content.delta",
            ...(yield* eventBase(ctx, run.turnId)),
            itemId: run.assistantItemId,
            payload: { streamKind: "assistant_text", delta },
          });
          return;
        }

        case "thinking-delta": {
          const delta = typeof update.text === "string" ? update.text : "";
          if (!delta) return;
          if (!run.reasoningItemId) {
            const itemId = RuntimeItemId.make(yield* randomUUIDv4);
            run.reasoningItemId = itemId;
            yield* emit({
              type: "item.started",
              ...(yield* eventBase(ctx, run.turnId)),
              itemId,
              payload: { itemType: "reasoning", status: "inProgress", title: "Thinking" },
            });
          }
          run.reasoningText += delta;
          yield* emit({
            type: "content.delta",
            ...(yield* eventBase(ctx, run.turnId)),
            itemId: run.reasoningItemId,
            payload: { streamKind: "reasoning_text", delta },
          });
          return;
        }

        case "thinking-completed": {
          yield* closeReasoning(ctx, run);
          return;
        }

        case "tool-call-started":
        case "partial-tool-call": {
          const callId = typeof update.callId === "string" ? update.callId : "";
          const toolCall = update.toolCall;
          if (!callId || !toolCall) return;
          const identity = identifyCursorSdkToolCall(toolCall);
          const existing = run.tools.get(callId);
          const data = buildCursorSdkToolData({
            identity,
            toolCall,
            directory: ctx.directory,
          });
          if (!existing) {
            const itemId = RuntimeItemId.make(callId);
            const tracker: ToolTracker = {
              itemId,
              callId,
              identity,
              streamedOutput: "",
              completed: false,
            };
            run.tools.set(callId, tracker);
            yield* closeMessage(ctx, run);
            yield* emit({
              type: "item.started",
              ...(yield* eventBase(ctx, run.turnId)),
              itemId,
              payload: {
                itemType: identity.itemType,
                status: "inProgress",
                title: identity.title,
                ...(identity.detail ? { detail: identity.detail } : {}),
                data,
              },
            });
            if (identity.sdkType === "task") {
              const taskId = RuntimeTaskId.make(callId);
              tracker.taskId = taskId;
              const subagentType =
                typeof data.subagentType === "string" ? data.subagentType : undefined;
              const description =
                typeof data.description === "string" ? data.description : identity.detail;
              yield* emit({
                type: "task.started",
                ...(yield* eventBase(ctx, run.turnId)),
                payload: {
                  taskId,
                  taskType: "subagent",
                  toolUseId: callId,
                  // A subagent runs inside the turn: it is never work the
                  // thread waits on once the turn is over.
                  pendingCountManagedBySnapshot: true,
                  ...(description ? { description } : {}),
                  ...(subagentType ? { subagentType } : {}),
                },
              });
            }
          } else if (updateType === "partial-tool-call" && !existing.completed) {
            yield* emit({
              type: "item.updated",
              ...(yield* eventBase(ctx, run.turnId)),
              itemId: existing.itemId,
              payload: {
                itemType: identity.itemType,
                status: "inProgress",
                title: identity.title,
                ...(identity.detail ? { detail: identity.detail } : {}),
                data,
              },
            });
          }
          return;
        }

        case "shell-tool-call-delta": {
          const callId = typeof update.callId === "string" ? update.callId : "";
          const content = typeof update.content === "string" ? update.content : "";
          if (!callId || !content) return;
          const tracker = run.tools.get(callId);
          if (!tracker) return;
          tracker.streamedOutput += content;
          yield* emit({
            type: "content.delta",
            ...(yield* eventBase(ctx, run.turnId)),
            itemId: tracker.itemId,
            payload: { streamKind: "command_output", delta: content },
          });
          return;
        }

        case "tool-call-delta": {
          const callId = typeof update.callId === "string" ? update.callId : "";
          const tracker = run.tools.get(callId);
          const taskUpdate = isRecord(update.taskUpdate) ? update.taskUpdate : undefined;
          if (!tracker?.taskId || !taskUpdate) return;
          if (taskUpdate.type === "tool-call-started" && isRecord(taskUpdate.toolCall)) {
            const nestedIdentity = identifyCursorSdkToolCall(taskUpdate.toolCall);
            yield* emit({
              type: "task.progress",
              ...(yield* eventBase(ctx, run.turnId)),
              payload: {
                taskId: tracker.taskId,
                toolUseId: callId,
                description: nestedIdentity.detail
                  ? `${nestedIdentity.title}: ${nestedIdentity.detail}`
                  : nestedIdentity.title,
                lastToolName: nestedIdentity.title,
              },
            });
          }
          return;
        }

        case "tool-call-completed": {
          const callId = typeof update.callId === "string" ? update.callId : "";
          const toolCall = update.toolCall;
          if (!callId || !toolCall) return;
          const identity = identifyCursorSdkToolCall(toolCall);
          const tracker = run.tools.get(callId);
          const itemId = tracker?.itemId ?? RuntimeItemId.make(callId);
          const failed = isCursorSdkToolCallError(toolCall);
          const data = buildCursorSdkToolData({
            identity,
            toolCall,
            directory: ctx.directory,
            ...(tracker?.streamedOutput ? { streamedOutput: tracker.streamedOutput } : {}),
          });
          if (tracker) tracker.completed = true;

          // Surface `updateTodos` and `createPlan` directly into Threadlines' plan surfaces.
          const todos = extractCursorSdkTodos(toolCall);
          if (todos && todos.length > 0) {
            yield* emit({
              type: "turn.plan.updated",
              ...(yield* eventBase(ctx, run.turnId)),
              payload: { plan: [...todos] },
            });
          }
          const planMarkdown = extractCursorSdkPlanMarkdown(toolCall);
          if (planMarkdown) {
            yield* emit({
              type: "turn.proposed.completed",
              ...(yield* eventBase(ctx, run.turnId)),
              payload: { planMarkdown },
            });
          }

          yield* emit({
            type: "item.completed",
            ...(yield* eventBase(ctx, run.turnId)),
            itemId,
            payload: {
              itemType: identity.itemType,
              status: failed ? "failed" : "completed",
              title: identity.title,
              ...(identity.detail ? { detail: identity.detail } : {}),
              data,
            },
          });

          if (tracker?.taskId) {
            yield* emit({
              type: "task.completed",
              ...(yield* eventBase(ctx, run.turnId)),
              payload: {
                taskId: tracker.taskId,
                taskType: "subagent",
                toolUseId: callId,
                pendingCountManagedBySnapshot: true,
                status: failed ? "failed" : "completed",
              },
            });
          }
          return;
        }

        case "model-call-completed": {
          const usage = parseTokenUsageRecord(update.usage);
          if (usage) {
            run.openTurnModelCalls.push(usage);
            yield* emitTokenUsage(ctx, run.turnId, usage);
          }
          return;
        }

        case "turn-ended": {
          const usage = parseTokenUsageRecord(update.usage);
          const turnTotal = usage ?? sumCursorSdkTokenUsage(run.openTurnModelCalls);
          if (turnTotal) {
            run.endedTurnsUsage = sumCursorSdkTokenUsage([run.endedTurnsUsage, turnTotal]);
          }
          run.openTurnModelCalls.length = 0;
          if (usage) {
            yield* emitTokenUsage(ctx, run.turnId, usage);
          }
          return;
        }

        case "summary-started": {
          if (!run.isCompaction && run.autoCompactionItemId === undefined) {
            const compactionItemId = RuntimeItemId.make(`cursor-compaction:${yield* randomUUIDv4}`);
            run.autoCompactionItemId = compactionItemId;
            yield* emit({
              type: "item.started",
              ...(yield* eventBase(ctx, run.turnId)),
              itemId: compactionItemId,
              payload: {
                itemType: "context_compaction",
                status: "inProgress",
                data: { trigger: "auto" },
              },
            });
          }
          yield* emit({
            type: "turn.status.updated",
            ...(yield* eventBase(ctx, run.turnId)),
            payload: { statusMessage: "Compacting conversation context…" },
          });
          return;
        }

        case "summary-completed": {
          if (!run.isCompaction) {
            const compactionItemId =
              run.autoCompactionItemId ??
              RuntimeItemId.make(`cursor-compaction:${yield* randomUUIDv4}`);
            run.autoCompactionItemId = undefined;
            yield* emit({
              type: "item.completed",
              ...(yield* eventBase(ctx, run.turnId)),
              itemId: compactionItemId,
              payload: {
                itemType: "context_compaction",
                status: "completed",
                data: { trigger: "auto" },
              },
            });
          }
          return;
        }

        default:
          return;
      }
    });

  /** Ends the subagents a run left open, so none reads as running after it. */
  const closeOpenTasks = (
    ctx: SessionState,
    run: ActiveRunState,
    status: "completed" | "stopped",
  ) =>
    Effect.gen(function* () {
      for (const tracker of run.tools.values()) {
        if (tracker.taskId === undefined || tracker.completed) continue;
        tracker.completed = true;
        yield* emit({
          type: "task.completed",
          ...(yield* eventBase(ctx, run.turnId)),
          payload: {
            taskId: tracker.taskId,
            taskType: "subagent",
            toolUseId: tracker.callId,
            pendingCountManagedBySnapshot: true,
            status,
          },
        });
      }
    });

  const handleRunCompleted = (
    ctx: SessionState,
    event: Extract<CursorSdkWorkerEvent, { readonly type: "run.completed" }>,
  ) =>
    Effect.gen(function* () {
      const run = ctx.activeRun;
      if (!run || run.runId !== event.runId) return;
      ctx.activeRun = undefined;

      const wasInterrupted = run.stopRequested || event.status === "cancelled";
      const failed = !wasInterrupted && event.status === "error";
      yield* closePendingRequests(
        ctx,
        wasInterrupted ? PENDING_REQUEST_INTERRUPTED_REASON : PENDING_REQUEST_EXPIRED_REASON,
      );
      yield* closeOpenTasks(ctx, run, wasInterrupted || failed ? "stopped" : "completed");

      if (wasInterrupted && !run.sawUpdate && !run.isCompaction) {
        // Stopped before Grok took the message in: its conversation has neither the message nor
        // the context in front of it, so the next message carries that context again.
        ctx.turns = ctx.turns.map((entry) =>
          entry.runId === run.runId ? { ...entry, runId: "" } : entry,
        );
        if (run.carried.instructions) ctx.instructionsDelivered = false;
        ctx.pendingContextSeed ??= run.carried.seed;
        dropStagedPaths(ctx, [run.runId]);
      }

      if (run.isCompaction) {
        const compactionItemId = run.assistantItemId ?? RuntimeItemId.make(yield* randomUUIDv4);
        const compactionError =
          failed || wasInterrupted
            ? event.error?.message?.trim() ||
              (wasInterrupted ? "Context compaction cancelled." : undefined)
            : undefined;
        yield* emit({
          type: "item.completed",
          ...(yield* eventBase(ctx, run.turnId)),
          itemId: compactionItemId,
          payload: {
            itemType: "context_compaction",
            status: failed || wasInterrupted ? "failed" : "completed",
            title: failed || wasInterrupted ? "Context compaction failed" : "Context compacted",
            ...(compactionError
              ? { detail: compactionError }
              : event.result?.trim()
                ? { detail: event.result.trim() }
                : {}),
            data: {
              trigger: "manual",
              ...(compactionError ? { error: compactionError } : {}),
            },
          },
        });
      } else {
        if (run.autoCompactionItemId !== undefined) {
          const openCompactionItemId = run.autoCompactionItemId;
          run.autoCompactionItemId = undefined;
          const compactionError =
            event.error?.message?.trim() || "Turn ended before context compaction completed.";
          yield* emit({
            type: "item.completed",
            ...(yield* eventBase(ctx, run.turnId)),
            itemId: openCompactionItemId,
            payload: {
              itemType: "context_compaction",
              status: "failed",
              title: "Context compaction failed",
              detail: compactionError,
              data: {
                trigger: "auto",
                error: compactionError,
              },
            },
          });
        }
        // If the SDK returned final text that wasn't already streamed via text-delta, emit it now.
        if (
          event.status === "finished" &&
          event.result &&
          event.result.trim().length > 0 &&
          !run.wroteText
        ) {
          const itemId = RuntimeItemId.make(yield* randomUUIDv4);
          run.assistantItemId = itemId;
          run.assistantText = event.result;
          yield* emit({
            type: "item.started",
            ...(yield* eventBase(ctx, run.turnId)),
            itemId,
            payload: { itemType: "assistant_message", status: "inProgress" },
          });
          yield* emit({
            type: "content.delta",
            ...(yield* eventBase(ctx, run.turnId)),
            itemId,
            payload: { streamKind: "assistant_text", delta: event.result },
          });
        }
        yield* closeAssistantItems(ctx, run);
      }

      if (event.usage) {
        yield* emitTokenUsage(ctx, run.turnId, event.usage);
      }

      yield* finalizeRunUsage(ctx, run, {
        completedUsage: event.usage,
        resolvedModel: event.modelId,
        fetchServerCost: !ctx.closing,
      });

      ctx.session = {
        ...ctx.session,
        status: "ready",
        activeTurnId: undefined,
        resumeCursor: resumeCursorFor(ctx),
        updatedAt: yield* nowIso,
      };

      const failureCategory = failed ? classifyWireErrorCategory(event.error) : undefined;
      const usageLimit = failed
        ? cursorSdkUsageLimitFromError(event.error, yield* Clock.currentTimeMillis)
        : undefined;
      const errorMessage = failed
        ? event.error?.message?.trim() || "Grok Build run failed."
        : undefined;

      yield* emit({
        type: "turn.completed",
        ...(yield* eventBase(ctx, run.turnId)),
        payload: {
          state: wasInterrupted ? "interrupted" : failed ? "failed" : "completed",
          ...(event.usage ? { usage: event.usage } : {}),
          ...(errorMessage ? { errorMessage } : {}),
          ...withFailureCategory(failureCategory),
          ...(usageLimit ? { usageLimit } : {}),
        },
      });
      yield* Deferred.succeed(run.done, undefined);
    });

  const dispatchRunEvent = (ctx: SessionState, event: RunEvent) =>
    Effect.gen(function* () {
      if (ctx.stopped && !ctx.closing) return;
      const run = ctx.activeRun;
      if (!run || run.runId !== event.runId) return;
      if (event.type === "run.elicitation_request") {
        yield* openElicitation(ctx, run, event);
        return;
      }
      if (event.type === "run.elicitation_aborted") {
        yield* resolveUserInput(ctx, ApprovalRequestId.make(event.elicitationRequestId), {
          answers: {},
          reason: PENDING_REQUEST_INTERRUPTED_REASON,
        });
        return;
      }
      if (event.type === "run.approval_request") {
        yield* openApproval(ctx, run, event).pipe(
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              yield* Effect.logWarning("Could not open a Grok Build approval", { cause });
              yield* rejectApproval(ctx, event.approvalId);
            }),
          ),
        );
        return;
      }
      if (event.type === "run.approval_aborted") {
        const id = ctx.approvalIdToRequestId.get(event.approvalId);
        if (id) yield* resolveApproval(ctx, id, { reason: PENDING_REQUEST_INTERRUPTED_REASON });
        return;
      }
      if (event.type === "run.delta") {
        run.sawUpdate = true;
        yield* handleDeltaUpdate(ctx, run, event.update);
        return;
      }
      if (event.type === "run.sdk_message") {
        if (event.message.type === "usage") {
          const usage = parseTokenUsageRecord(event.message.usage);
          if (usage) {
            run.sdkMessageUsage = usage;
            yield* emitTokenUsage(ctx, run.turnId, usage);
          }
        }
        return;
      }
      yield* handleRunCompleted(ctx, event);
    });

  const attachRun = (ctx: SessionState, run: ActiveRunState, emitStart: Effect.Effect<unknown>) =>
    Effect.gen(function* () {
      ctx.attachingRun = true;
      ctx.startedRunCount += 1;
      ctx.activeRun = run;
      yield* emitStart;
      // A response to an automatic approval can produce more events while
      // this fiber drains the queue. Keep them behind the earlier events.
      while (ctx.pendingRunEvents.length > 0) {
        const queued = ctx.pendingRunEvents.splice(0);
        for (const event of queued) yield* dispatchRunEvent(ctx, event);
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          ctx.attachingRun = false;
        }),
      ),
      Effect.uninterruptible,
    );

  // Subscribe to all events from the shared worker and dispatch by sessionKey.
  const workerSub = yield* options.worker.subscribeEvents;
  yield* Stream.fromSubscription(workerSub).pipe(
    Stream.runForEach((event) =>
      Effect.gen(function* () {
        if (event.type === "worker.exited") {
          for (const ctx of Array.from(sessions.values())) {
            ctx.stopped = true;
            yield* closePendingRequests(ctx, PENDING_REQUEST_EXPIRED_REASON);
            const run = ctx.activeRun;
            if (run) {
              ctx.activeRun = undefined;
              const wasInterrupted = run.stopRequested;
              yield* finalizeRunUsage(ctx, run, { fetchServerCost: false });
              yield* closeAssistantItems(ctx, run);
              yield* closeOpenTasks(ctx, run, "stopped");
              yield* emit({
                type: "turn.completed",
                ...(yield* eventBase(ctx, run.turnId)),
                payload: wasInterrupted
                  ? { state: "interrupted" }
                  : {
                      state: "failed",
                      errorMessage: event.detail,
                    },
              });
              yield* Deferred.succeed(run.done, undefined);
            }
            yield* endAllBackgroundCommands(ctx);
            sessions.delete(ctx.threadId);
            yield* emit({
              type: "session.exited",
              ...(yield* eventBase(ctx, undefined)),
              payload: event.planned
                ? { exitKind: "graceful" }
                : { exitKind: "error", reason: event.detail },
            });
            yield* Scope.close(ctx.scope, Exit.void).pipe(Effect.ignore);
          }
          return;
        }

        if (event.type === "auth.login.url") return;

        const ctx = sessions.get(event.sessionKey as ThreadId);
        if (!ctx || (ctx.stopped && !ctx.closing)) return;

        if (event.type === "background.started") {
          yield* startBackgroundCommand(ctx, event);
          return;
        }
        if (event.type === "background.ended") {
          yield* endBackgroundCommands(ctx, [event.taskId], event.status);
          return;
        }

        if (event.type === "run.connection_state") {
          if (ctx.closing) return;
          const statusMessage =
            event.state === "reconnecting"
              ? `Connection interrupted · reconnecting (attempt ${event.attempt ?? 1})…`
              : "Reconnected";
          yield* emit({
            type: "turn.status.updated",
            ...(yield* eventBase(ctx, ctx.activeRun?.turnId)),
            payload: { statusMessage },
          });
          return;
        }

        if (!ctx.activeRun || ctx.attachingRun) {
          // Never drop a waiting approval or a terminal event behind a burst of deltas.
          if (
            !ctx.closing &&
            (ctx.pendingRunEvents.length < 512 ||
              (event.type !== "run.delta" && event.type !== "run.sdk_message"))
          ) {
            ctx.pendingRunEvents.push(event);
          }
          return;
        }
        yield* dispatchRunEvent(ctx, event);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("CursorSdkAdapter event handler failed", { cause }),
        ),
      ),
    ),
    Effect.forkScoped,
  );

  const requireSession = (
    threadId: ThreadId,
  ): Effect.Effect<SessionState, ProviderAdapterSessionNotFoundError> => {
    const ctx = sessions.get(threadId);
    return ctx && !ctx.stopped
      ? Effect.succeed(ctx)
      : Effect.fail(new ProviderAdapterSessionNotFoundError({ provider: PROVIDER, threadId }));
  };

  const stopSessionContext = (ctx: SessionState, reason: string | undefined) =>
    Effect.gen(function* () {
      if (ctx.stopped) return;
      ctx.stopped = true;
      ctx.closing = true;

      const activeRun = ctx.activeRun;
      if (activeRun) {
        activeRun.stopRequested = true;
      }

      yield* closePendingRequests(ctx, PENDING_REQUEST_EXPIRED_REASON);

      // Clean up unused speculative early agents from the local JSONL store so
      // abandoned drafts leave zero session files on disk. Keep `ctx` in
      // `sessions` while `agent.close` cancels the run so final usage frames
      // emitted during cancellation still land on `activeRun`. Run finalization
      // and `Scope.close` in `ensuring` so interrupting `agent.close` can never
      // leak the session's worker lease or MCP credential.
      const deleteFromStore = !ctx.hasCompletedAnySend && ctx.turns.length === 0;
      const closeInWorker = Effect.gen(function* () {
        if (yield* options.worker.isRunning) {
          yield* options.worker
            .request(
              "agent.close",
              { sessionKey: String(ctx.threadId), deleteFromStore },
              { timeout: CONTROL_TIMEOUT },
            )
            .pipe(Effect.ignore);
        } else if (deleteFromStore) {
          const agentDir = NodePath.join(
            instancePaths.sessionsDir,
            encodeURIComponent(ctx.agentId),
          );
          yield* Effect.tryPromise(() =>
            NodeFS.rm(agentDir, { recursive: true, force: true }),
          ).pipe(Effect.ignore);
        }
      });

      yield* closeInWorker.pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            ctx.closing = false;
            sessions.delete(ctx.threadId);

            if (activeRun && ctx.activeRun === activeRun) {
              ctx.activeRun = undefined;
              yield* finalizeRunUsage(ctx, activeRun, { fetchServerCost: false });
              yield* closeAssistantItems(ctx, activeRun);
              yield* closeOpenTasks(ctx, activeRun, "stopped");
              yield* emit({
                type: "turn.completed",
                ...(yield* eventBase(ctx, activeRun.turnId)),
                payload: { state: "interrupted" },
              });
              yield* Deferred.succeed(activeRun.done, undefined);
            }
            yield* endAllBackgroundCommands(ctx);

            yield* emit({
              type: "session.exited",
              ...(yield* eventBase(ctx, undefined)),
              payload: reason ? { exitKind: "error", reason } : { exitKind: "graceful" },
            });
            yield* Scope.close(ctx.scope, Exit.void).pipe(Effect.ignore);
          }),
        ),
      );
    });

  yield* Scope.addFinalizer(
    parentScope,
    Effect.suspend(() =>
      Effect.forEach(Array.from(sessions.values()), (ctx) => stopSessionContext(ctx, undefined), {
        discard: true,
      }),
    ),
  );

  const encodeAttachmentsForSdk = (
    attachments: ReadonlyArray<ChatAttachment> | undefined,
  ): Effect.Effect<{
    readonly images: ReadonlyArray<CursorSdkImageInput>;
    readonly fileNotes: ReadonlyArray<string>;
    readonly stagedPaths: ReadonlyArray<string>;
  }> =>
    Effect.gen(function* () {
      if (!attachments || attachments.length === 0) {
        return { images: [], fileNotes: [], stagedPaths: [] };
      }
      const images: Array<CursorSdkImageInput> = [];
      const fileNotes: Array<string> = [];
      const stagedPaths: Array<string> = [];

      for (const attachment of attachments) {
        const attachmentPath = resolveAttachmentPath({
          attachmentsDir: serverConfig.attachmentsDir,
          attachment,
        });
        if (!attachmentPath) continue;
        stagedPaths.push(stagedAttachmentPathKey(attachmentPath));

        if (attachment.type === "image") {
          const bytes = yield* Effect.tryPromise(() => NodeFS.readFile(attachmentPath)).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          if (bytes && bytes.byteLength <= MAX_IMAGE_ATTACHMENT_BYTES) {
            images.push({
              data: bytes.toString("base64"),
              mimeType: attachment.mimeType || "image/png",
            });
            continue;
          }
        }
        fileNotes.push(buildFileAttachmentNote(attachment, attachmentPath));
      }

      return { images, fileNotes, stagedPaths };
    });

  const buildInstructionsPrefix = (input: {
    readonly agentPageAssetsDir: string | undefined;
    readonly commandRequests: boolean;
    readonly deviceTools: boolean;
    readonly computerTools: boolean;
    readonly scheduleTools: boolean;
    readonly roomEndpoint: boolean;
    readonly managedWorktree: boolean;
    readonly projectInstructions: string | undefined;
  }): string => {
    const sections = [
      buildPreviewPanelInstructions("cursor", `mcp__${BROWSER_MCP_SERVER_NAME}__`),
      ...(input.agentPageAssetsDir !== undefined
        ? [buildAgentPageInstructions({ assetsDir: input.agentPageAssetsDir })]
        : []),
      ...(input.commandRequests
        ? [buildCommandRequestInstructions({ toolPrefix: `mcp__${COMMANDS_MCP_SERVER_NAME}__` })]
        : []),
      ...(input.deviceTools ? [buildDeviceInstructions(`mcp__${DEVICE_MCP_SERVER_NAME}__`)] : []),
      ...(input.computerTools
        ? [buildComputerInstructions(`mcp__${COMPUTER_MCP_SERVER_NAME}__`)]
        : []),
      ...(input.scheduleTools
        ? [buildScheduleInstructions({ toolPrefix: `mcp__${ROOM_MCP_SERVER_NAME}__` })]
        : []),
      ...(input.roomEndpoint
        ? [buildGuideInstructions({ toolPrefix: `mcp__${ROOM_MCP_SERVER_NAME}__` })]
        : []),
      PROGRESS_NOTE_INSTRUCTIONS,
      FILE_LINK_INSTRUCTIONS,
      ...(input.managedWorktree ? [MANAGED_WORKTREE_INSTRUCTION] : []),
      ...(input.projectInstructions?.trim() ? [input.projectInstructions.trim()] : []),
    ];
    return sections.filter((section) => section.trim().length > 0).join("\n\n");
  };

  const capabilities: ProviderAdapterCapabilities = {
    sessionModelSwitch: "in-session",
    manualContextCompaction: "supported",
    activeTurnSteering: "supported",
    managedThreadGoals: true,
    conversationRollback: "native",
    earlySessionStart: "supported",
  };

  const releaseCwdCache: NonNullable<
    ProviderAdapterShape<ProviderAdapterError>["releaseCwdCache"]
  > = (cwd) =>
    Effect.gen(function* () {
      const trimmed = cwd.trim();
      if (!trimmed) return;
      if (!(yield* options.worker.isRunning)) return;
      const real = yield* fileSystem.realPath(trimmed).pipe(Effect.orElseSucceed(() => trimmed));
      const targets = real === trimmed ? [real] : [real, trimmed];
      yield* Effect.forEach(
        targets,
        (target) =>
          options.worker
            .request("workspace.release", { cwd: target }, { timeout: PREWARM_TIMEOUT })
            .pipe(Effect.ignore),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.ignoreCause({ log: false }));

  const warmUpStandby: NonNullable<ProviderAdapterShape<ProviderAdapterError>["warmUpStandby"]> = (
    input,
  ) =>
    Effect.gen(function* () {
      if (!options.settings.enabled) return;
      const flags = runtimeModeToSdkFlags(input.runtimeMode ?? "auto", options.sdkVersion?.());
      const bridgeUrls = stableHostMcpBridgeUrls();
      if (!input.cwd?.trim()) {
        // Provider-level hint (`poolOnly: true` without cwd): just ensure the worker is booted.
        yield* options.worker.request("ping", {}, { timeout: PREWARM_TIMEOUT }).pipe(Effect.ignore);
        return;
      }
      const directory = yield* fileSystem
        .realPath(input.cwd.trim())
        .pipe(Effect.orElseSucceed(() => input.cwd!.trim()));
      yield* options.worker
        .request(
          "workspace.prewarm",
          {
            cwd: directory,
            autoReview: flags.autoReview,
            sandboxEnabled: flags.sandboxEnabled,
            hostMcpBridgeUrls: bridgeUrls,
          },
          { timeout: PREWARM_TIMEOUT },
        )
        .pipe(Effect.ignore);
    });

  const startSession: ProviderAdapterShape<ProviderAdapterError>["startSession"] = (input) =>
    Effect.gen(function* () {
      if (input.provider !== undefined && input.provider !== PROVIDER) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startSession",
          issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
        });
      }
      if (input.lockdown !== undefined) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startSession",
          issue: "Side answers are not enabled for Cursor SDK sessions yet.",
        });
      }
      if (!input.cwd?.trim()) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startSession",
          issue: "cwd is required and must be non-empty.",
        });
      }
      if (!options.settings.enabled) {
        return yield* new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "startSession",
          issue: "Cursor is disabled in Settings.",
        });
      }

      // Never run a speculative early start on an un-migrated legacy ACP cursor:
      // wait for a real Send so `resumeFailed -> historyOwed` runs cleanly with the turn.
      const legacyNonSdkCursor = isLegacyNonSdkResumeCursor(input.resumeCursor);
      if (input.speculativeEarlyStart === true && legacyNonSdkCursor) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "session/start",
          detail: "Skipping early session start for legacy non-SDK resume cursor.",
        });
      }
      if (input.resumePolicy === "required" && legacyNonSdkCursor) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "session/start",
          detail: "Cannot resume a legacy Cursor Agent ACP session with the Cursor SDK.",
        });
      }

      const existing = sessions.get(input.threadId);
      if (existing) {
        yield* existing.lifecycle.withPermit(stopSessionContext(existing, undefined));
      }

      const directory = yield* fileSystem.realPath(input.cwd.trim()).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterValidationError({
              provider: PROVIDER,
              operation: "startSession",
              issue: `Working directory not found: ${input.cwd}`,
              cause,
            }),
        ),
      );

      const scope = yield* Scope.make("sequential");
      const lifecycle = yield* Semaphore.make(1);
      const usageFetchLock = yield* Semaphore.make(1);

      return yield* Effect.gen(function* () {
        // Hold a worker lease for the entire session so the shared worker
        // never idles out between turns or while a run is streaming.
        yield* options.worker.lease.pipe(Effect.provideService(Scope.Scope, scope));
        const roomTools = input.roomTools === true;
        const roomGrant = roomEndpointGrant(input, undefined);
        const commandRequests = input.commandRequests === true;
        const deviceTools = input.deviceTools === true;
        const computerTools = input.computerTools === true;
        const [agentPageAssetsDir, managedWorktree] = yield* Effect.all(
          [
            input.agentPages === true
              ? ensurePageAssetsDir(parseSessionKey(input.threadId).threadId).pipe(
                  Effect.map((dir): string | undefined => dir),
                  Effect.orElseSucceed(() => undefined),
                )
              : Effect.succeed<string | undefined>(undefined),
            isLinkedWorktreeCheckout(directory).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
            ),
          ],
          { concurrency: "unbounded" },
        );

        const credential = yield* mcpSessionRegistry.credentialFor({
          sessionKey: input.threadId,
          browser: true,
          room: roomGrant.attach,
          pages: agentPageAssetsDir !== undefined,
          commands: commandRequests,
          device: deviceTools,
          computer: computerTools,
          scheduledRun: input.scheduledRunTools === true,
          guideOnly: roomGrant.guideOnly,
        });
        yield* Scope.addFinalizer(
          scope,
          mcpSessionRegistry.revoke(input.threadId, credential.generation),
        );

        const model = resolveCursorSdkModelSelection(input.modelSelection, options.catalog());
        const runtimeMode = input.runtimeMode;
        const flags = runtimeModeToSdkFlags(runtimeMode, options.sdkVersion?.());
        const planMode = input.interactionMode === "plan";
        const hostMcpBridgeUrls = stableHostMcpBridgeUrls();

        const parsedCursor = parseCursorSdkResumeCursor(input.resumeCursor);
        let agentId: string;
        let resumed = false;
        let resumeFailed = legacyNonSdkCursor;
        let turns: Array<CursorSdkTurnRunEntry> = [];
        const mentionedAutoRules = parsedCursor?.autoRules;
        let loadedSdkVersion: string | undefined;

        if (parsedCursor && parsedCursor.stateRoot === instancePaths.sessionsDir) {
          const resumeResult = yield* options.worker
            .request(
              "agent.resume",
              {
                sessionKey: String(input.threadId),
                agentId: parsedCursor.agentId,
                cwd: directory,
                model,
                mode: planMode ? "plan" : "agent",
                ...flags,
                hostMcpBridgeUrls,
              },
              { timeout: START_TIMEOUT },
            )
            .pipe(Effect.mapError(toAdapterRequestError("agent.resume")));

          if (resumeResult.resumed && resumeResult.agentId) {
            agentId = resumeResult.agentId;
            loadedSdkVersion = resumeResult.sdkVersion;
            resumed = true;
            turns = [...(parsedCursor.turns ?? [])];
          } else {
            if (input.resumePolicy === "required") {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "session/start",
                detail: `Saved Cursor SDK session '${parsedCursor.agentId}' was not found on disk.`,
              });
            }
            resumeFailed = true;
            const created = yield* options.worker
              .request(
                "agent.create",
                {
                  sessionKey: String(input.threadId),
                  cwd: directory,
                  model,
                  mode: planMode ? "plan" : "agent",
                  ...flags,
                  hostMcpBridgeUrls,
                },
                { timeout: START_TIMEOUT },
              )
              .pipe(Effect.mapError(toAdapterRequestError("agent.create")));
            agentId = created.agentId;
            loadedSdkVersion = created.sdkVersion;
          }
        } else {
          if (parsedCursor && parsedCursor.stateRoot !== instancePaths.sessionsDir) {
            if (input.resumePolicy === "required") {
              return yield* new ProviderAdapterRequestError({
                provider: PROVIDER,
                method: "session/start",
                detail: "Saved Cursor SDK session belongs to a different instance store.",
              });
            }
            resumeFailed = true;
          }
          const created = yield* options.worker
            .request(
              "agent.create",
              {
                sessionKey: String(input.threadId),
                cwd: directory,
                model,
                mode: planMode ? "plan" : "agent",
                ...flags,
                hostMcpBridgeUrls,
              },
              { timeout: START_TIMEOUT },
            )
            .pipe(Effect.mapError(toAdapterRequestError("agent.create")));
          agentId = created.agentId;
          loadedSdkVersion = created.sdkVersion;
        }

        const now = yield* nowIso;
        const resumeCursor = makeCursorSdkResumeCursor({
          agentId,
          stateRoot: instancePaths.sessionsDir,
          turns,
          autoRules: mentionedAutoRules,
        });
        const session: ProviderSession = {
          provider: PROVIDER,
          providerInstanceId: options.instanceId,
          status: "ready",
          runtimeMode,
          cwd: directory,
          model: model.id,
          threadId: input.threadId,
          providerThreadId: agentId,
          resumeCursor,
          ...(roomTools ? { roomTools: true } : {}),
          ...(resumed ? { resumed: true } : {}),
          ...(resumeFailed ? { resumeFailed: true } : {}),
          createdAt: now,
          updatedAt: now,
        };

        const instructionsPrefix = buildInstructionsPrefix({
          agentPageAssetsDir,
          commandRequests,
          deviceTools,
          computerTools,
          scheduleTools: roomTools && input.scheduleTools === true,
          roomEndpoint: roomGrant.attach,
          managedWorktree,
          projectInstructions: input.projectInstructions,
        });

        const initialContextSeed = input.contextSeed
          ? renderThreadContextSeed(input.contextSeed)
          : undefined;

        const ctx: SessionState = {
          threadId: input.threadId,
          scope,
          lifecycle,
          usageFetchLock,
          directory,
          runtimeMode,
          ...flags,
          mcpToken: credential.token,
          roomEndpoint: roomGrant.attach,
          agentPageAssetsDir,
          commandRequests,
          deviceTools,
          computerTools,
          instructionsPrefix,
          hostMcpBridgeUrls,
          agentId,
          planMode,
          session,
          turns,
          seenUsageRunIds: new Set(),
          usageCostBaselineValid: !resumed,
          startedRunCount: 0,
          initialContextSeed,
          pendingContextSeed: initialContextSeed,
          instructionsDelivered: resumed && turns.some((entry) => entry.runId !== ""),
          hasCompletedAnySend: resumed,
          activeRun: undefined,
          startingTurn: undefined,
          backgroundCommands: new Map(),
          followsProjectAutoRules:
            flags.autoReview &&
            cursorSdkReadsProjectAutoRules(loadedSdkVersion ?? options.sdkVersion?.()),
          mentionedAutoRules,
          pendingRunEvents: [],
          attachingRun: false,
          pendingUserInputs: new Map(),
          pendingApprovals: new Map(),
          approvalIdToRequestId: new Map(),
          stagedAttachmentPaths: new Set(),
          stagedPathsByRun: new Map(),
          stopped: false,
          closing: false,
        };

        sessions.set(input.threadId, ctx);
        yield* emit({
          type: "session.started",
          ...(yield* eventBase(ctx, undefined)),
          payload: { resume: resumeCursor },
        });
        yield* emit({
          type: "thread.started",
          ...(yield* eventBase(ctx, undefined)),
          payload: { providerThreadId: agentId },
        });

        return session;
      }).pipe(Effect.onError(() => Scope.close(scope, Exit.void).pipe(Effect.ignore)));
    });

  const cancelInWorker = (ctx: SessionState) =>
    options.worker.request(
      "agent.cancel",
      { sessionKey: String(ctx.threadId) },
      { timeout: CONTROL_TIMEOUT },
    );

  const sendTurn: ProviderAdapterShape<ProviderAdapterError>["sendTurn"] = (input) =>
    Effect.gen(function* () {
      const ctx = yield* requireSession(input.threadId);
      return yield* ctx.lifecycle.withPermit(
        Effect.gen(function* () {
          if (ctx.stopped) {
            return yield* new ProviderAdapterSessionNotFoundError({
              provider: PROVIDER,
              threadId: input.threadId,
            });
          }
          if (ctx.activeRun) {
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "turn/send",
              detail: "A turn is already active on this session.",
            });
          }
          const starting = { stopRequested: false };
          ctx.startingTurn = starting;

          const { images, fileNotes, stagedPaths } = yield* encodeAttachmentsForSdk(
            input.attachments,
          );
          const promptParts: Array<string> = [];
          const sendingInstructions =
            !ctx.instructionsDelivered && ctx.instructionsPrefix.length > 0;
          const sendingSeed = ctx.pendingContextSeed;
          if (sendingInstructions) {
            promptParts.push(
              `<threadlines_instructions>\n${ctx.instructionsPrefix}\n</threadlines_instructions>`,
            );
          }
          if (sendingSeed) {
            promptParts.push(withContextSeedPreamble(sendingSeed, ""));
          }
          if (input.input?.trim()) {
            promptParts.push(input.input);
          }
          if (fileNotes.length > 0) {
            promptParts.push(fileNotes.join("\n\n"));
          }
          const text = promptParts.join("\n\n").trim() || "Continue.";

          const model = input.modelSelection
            ? resolveCursorSdkModelSelection(input.modelSelection, options.catalog())
            : undefined;
          const nextPlanMode =
            input.interactionMode !== undefined ? input.interactionMode === "plan" : ctx.planMode;
          ctx.planMode = nextPlanMode;

          const turnId = TurnId.make(yield* randomUUIDv4);
          const done = yield* Deferred.make<void>();
          const modelSlug = model?.id ?? ctx.session.model ?? "default";

          const autoRules: CursorAutoRules | undefined = ctx.followsProjectAutoRules
            ? yield* readCursorAutoRules(ctx.directory)
            : undefined;

          const sendResult = starting.stopRequested
            ? undefined
            : yield* options.worker
                .request(
                  "agent.send",
                  {
                    sessionKey: String(ctx.threadId),
                    text,
                    ...(images.length > 0 ? { images } : {}),
                    ...(model ? { model } : {}),
                    mode: nextPlanMode ? "plan" : "agent",
                    mcpServers: buildSessionMcpServers(ctx),
                  },
                  { timeout: SEND_TIMEOUT },
                )
                .pipe(
                  // We gave up on this start, but the worker has not: Grok would answer unseen.
                  Effect.tapError((error) =>
                    error.code === "timeout" ? Effect.ignore(cancelInWorker(ctx)) : Effect.void,
                  ),
                  Effect.catchIf(
                    () => starting.stopRequested && !ctx.stopped,
                    () => Effect.succeed(undefined),
                  ),
                  Effect.mapError(toAdapterRequestError("agent.send")),
                );

          if (sendResult === undefined) {
            // Stopped before it became a run. The turn still counts, or a later rewind would
            // land one turn off, and the next message carries whatever this one was to deliver.
            ctx.turns.push({
              turnId: String(turnId),
              runId: "",
              ...(input.messageId !== undefined ? { userMessageId: String(input.messageId) } : {}),
            });
            const resumeCursor = resumeCursorFor(ctx);
            ctx.session = { ...ctx.session, resumeCursor, updatedAt: yield* nowIso };
            yield* emit({
              type: "turn.started",
              ...(yield* eventBase(ctx, turnId)),
              payload: { model: modelSlug },
            });
            yield* emit({
              type: "turn.completed",
              ...(yield* eventBase(ctx, turnId)),
              payload: { state: "interrupted" },
            });
            return { threadId: ctx.threadId, turnId, resumeCursor, undelivered: true as const };
          }

          // Mark instructions and context seed delivered ONLY after agent.send accepted them.
          if (sendingInstructions) ctx.instructionsDelivered = true;
          if (sendingSeed !== undefined) ctx.pendingContextSeed = undefined;
          if (stagedPaths.length > 0) {
            ctx.stagedPathsByRun.set(sendResult.runId, stagedPaths);
            for (const path of stagedPaths) ctx.stagedAttachmentPaths.add(path);
          }
          ctx.hasCompletedAnySend = true;
          ctx.turns.push({
            turnId: String(turnId),
            runId: sendResult.runId,
            ...(input.messageId !== undefined ? { userMessageId: String(input.messageId) } : {}),
          });

          const activeRun: ActiveRunState = {
            turnId,
            runId: sendResult.runId,
            modelSlug,
            isPlanMode: nextPlanMode,
            isCompaction: false,
            done,
            carried: { instructions: sendingInstructions, seed: sendingSeed },
            sawUpdate: false,
            assistantItemId: undefined,
            reasoningItemId: undefined,
            autoCompactionItemId: undefined,
            assistantText: "",
            reasoningText: "",
            wroteText: false,
            stopRequested: false,
            endedTurnsUsage: undefined,
            openTurnModelCalls: [],
            sdkMessageUsage: undefined,
            usageRecorded: false,
            tools: new Map(),
          };

          const autoRulesChanged =
            ctx.followsProjectAutoRules && autoRules?.fingerprint !== ctx.mentionedAutoRules;
          if (autoRulesChanged) ctx.mentionedAutoRules = autoRules?.fingerprint;
          const resumeCursor = resumeCursorFor(ctx);
          yield* attachRun(
            ctx,
            activeRun,
            Effect.gen(function* () {
              ctx.session = {
                ...ctx.session,
                status: "running",
                model: modelSlug,
                activeTurnId: turnId,
                resumeCursor,
                updatedAt: yield* nowIso,
              };

              yield* emit({
                type: "turn.started",
                ...(yield* eventBase(ctx, turnId)),
                payload: { model: modelSlug },
              });
              if (autoRules && autoRulesChanged) {
                yield* emit({
                  type: "runtime.warning",
                  ...(yield* eventBase(ctx, turnId)),
                  payload: {
                    message: cursorAutoRulesNotice(autoRules),
                    warningKind: "project-auto-rules",
                  },
                });
              }
            }),
          );
          if (starting.stopRequested) {
            // The stop crossed this message on its way to the worker, so ask again. Until the run
            // ends, nobody knows whether Grok took in the message and the context in front of it.
            activeRun.stopRequested = true;
            yield* Effect.ignore(cancelInWorker(ctx));
            yield* Deferred.await(done).pipe(Effect.timeoutOption(STOPPED_START_WAIT));
            if (ctx.activeRun !== activeRun && !activeRun.sawUpdate) {
              return {
                threadId: ctx.threadId,
                turnId,
                resumeCursor: resumeCursorFor(ctx),
                undelivered: true as const,
              };
            }
          }

          return {
            threadId: ctx.threadId,
            turnId,
            resumeCursor,
          };
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              ctx.startingTurn = undefined;
            }),
          ),
        ),
      );
    });

  const steerTurn: NonNullable<ProviderAdapterShape<ProviderAdapterError>["steerTurn"]> = (input) =>
    Effect.gen(function* () {
      const ctx = yield* requireSession(input.threadId);
      const activeRun = ctx.activeRun;
      if (!activeRun) {
        return yield* steerRejectedError(PROVIDER, "Grok Build", "no-active-turn");
      }
      const text = input.input?.trim() ?? "";
      if (!text) {
        return yield* steerRejectedError(PROVIDER, "Grok Build", "no-active-turn");
      }
      const result = yield* options.worker
        .request(
          "agent.steer",
          { sessionKey: String(ctx.threadId), text },
          { timeout: CONTROL_TIMEOUT },
        )
        .pipe(Effect.mapError(toAdapterRequestError("agent.steer")));

      if (result.outcome === "revert_to_followup") {
        return yield* steerRejectedError(PROVIDER, "Grok Build", "turn-finishing");
      }

      return {
        threadId: ctx.threadId,
        turnId: activeRun.turnId,
      };
    });

  const interruptTurn: ProviderAdapterShape<ProviderAdapterError>["interruptTurn"] = (threadId) =>
    Effect.gen(function* () {
      const ctx = yield* requireSession(threadId);
      const activeRun = ctx.activeRun;
      if (!activeRun) {
        if (!ctx.startingTurn) return;
        ctx.startingTurn.stopRequested = true;
        // Whatever this reaches, `sendTurn` sees the mark and settles the turn as stopped.
        yield* Effect.ignore(cancelInWorker(ctx));
        return;
      }
      activeRun.stopRequested = true;
      yield* cancelInWorker(ctx).pipe(Effect.mapError(toAdapterRequestError("agent.cancel")));
      if (ctx.activeRun === activeRun)
        yield* closeUserInputs(ctx, PENDING_REQUEST_INTERRUPTED_REASON);
    });

  const compactContext: NonNullable<
    ProviderAdapterShape<ProviderAdapterError>["compactContext"]
  > = (threadId) =>
    Effect.gen(function* () {
      const ctx = yield* requireSession(threadId);
      yield* ctx.lifecycle.withPermit(
        Effect.gen(function* () {
          if (ctx.activeRun) {
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "agent.summarize",
              detail: "Cannot compact context while a turn is running.",
            });
          }
          const turnId = TurnId.make(yield* randomUUIDv4);
          const done = yield* Deferred.make<void>();
          const result = yield* options.worker
            .request(
              "agent.summarize",
              {
                sessionKey: String(ctx.threadId),
                startWaitMs: Duration.toMillis(STOPPED_START_WAIT),
              },
              { timeout: SEND_TIMEOUT },
            )
            .pipe(Effect.mapError(toAdapterRequestError("agent.summarize")));
          const compactionItemId = RuntimeItemId.make(yield* randomUUIDv4);
          const activeRun: ActiveRunState = {
            turnId,
            runId: result.runId,
            modelSlug: ctx.session.model ?? "default",
            isPlanMode: false,
            isCompaction: true,
            done,
            carried: { instructions: false, seed: undefined },
            sawUpdate: false,
            assistantItemId: compactionItemId,
            reasoningItemId: undefined,
            autoCompactionItemId: undefined,
            assistantText: "",
            reasoningText: "",
            wroteText: false,
            stopRequested: false,
            endedTurnsUsage: undefined,
            openTurnModelCalls: [],
            sdkMessageUsage: undefined,
            usageRecorded: false,
            tools: new Map(),
          };
          yield* attachRun(
            ctx,
            activeRun,
            Effect.gen(function* () {
              yield* emit({
                type: "turn.started",
                ...(yield* eventBase(ctx, turnId)),
                payload: {},
              });
              yield* emit({
                type: "item.started",
                ...(yield* eventBase(ctx, turnId)),
                itemId: compactionItemId,
                payload: {
                  itemType: "context_compaction",
                  status: "inProgress",
                  title: "Compacting context",
                  data: { trigger: "manual" },
                },
              });
            }),
          );
          yield* Deferred.await(done).pipe(Effect.timeoutOption(Duration.minutes(2)));
        }),
      );
    });

  const rollbackThread: ProviderAdapterShape<ProviderAdapterError>["rollbackThread"] = (
    threadId,
    numTurns,
    rollbackOptions,
  ) =>
    Effect.gen(function* () {
      const ctx = yield* requireSession(threadId);
      return yield* ctx.lifecycle.withPermit(
        Effect.gen(function* () {
          if (numTurns <= 0) {
            return {
              threadId,
              turns: ctx.turns.map((entry) => ({ id: TurnId.make(entry.turnId), items: [] })),
            };
          }

          let targetIndex = -1;
          if (rollbackOptions?.targetUserMessageId !== undefined) {
            const targetMsg = String(rollbackOptions.targetUserMessageId);
            targetIndex = ctx.turns.findIndex((entry) => entry.userMessageId === targetMsg);
          }
          if (targetIndex < 0 && ctx.turns.length >= numTurns) {
            targetIndex = ctx.turns.length - numTurns;
          }

          const targetEntry = targetIndex >= 0 ? ctx.turns[targetIndex] : undefined;
          if (!targetEntry) {
            return {
              threadId,
              turns: ctx.turns.map((entry) => ({ id: TurnId.make(entry.turnId), items: [] })),
              conversationRolledBack: false,
            };
          }

          // A turn stopped before it reached Grok left nothing to rewind, so go to the next that did.
          const firstRun = ctx.turns.slice(targetIndex).find((entry) => entry.runId !== "");
          const rewindResult = firstRun
            ? yield* options.worker
                .request(
                  "agent.rewind",
                  {
                    sessionKey: String(ctx.threadId),
                    agentId: ctx.agentId,
                    targetRunId: firstRun.runId,
                    startWaitMs: Duration.toMillis(STOPPED_START_WAIT),
                  },
                  { timeout: CONTROL_TIMEOUT },
                )
                .pipe(Effect.mapError(toAdapterRequestError("agent.rewind")))
            : { rolledBack: true, clearedAll: false };

          if (!rewindResult.rolledBack) {
            return {
              threadId,
              turns: ctx.turns.map((entry) => ({ id: TurnId.make(entry.turnId), items: [] })),
              conversationRolledBack: false,
            };
          }

          dropStagedPaths(
            ctx,
            ctx.turns.splice(targetIndex).map((turn) => turn.runId),
          );
          if (rewindResult.clearedAll) {
            ctx.instructionsDelivered = false;
            ctx.hasCompletedAnySend = false;
            ctx.pendingContextSeed = ctx.initialContextSeed;
          }
          if (firstRun) {
            // Re-resume the agent handle inside the worker so the next send sees the rewound checkpoint.
            const model = resolveCursorSdkModelSelection(
              ctx.session.model ? { model: ctx.session.model } : undefined,
              options.catalog(),
            );
            yield* options.worker
              .request(
                "agent.resume",
                {
                  sessionKey: String(ctx.threadId),
                  agentId: ctx.agentId,
                  cwd: ctx.directory,
                  model,
                  mode: ctx.planMode ? "plan" : "agent",
                  autoReview: ctx.autoReview,
                  sandboxEnabled: ctx.sandboxEnabled,
                  toolApprovalEnabled: ctx.toolApprovalEnabled,
                  hostMcpBridgeUrls: ctx.hostMcpBridgeUrls,
                },
                { timeout: START_TIMEOUT },
              )
              .pipe(Effect.mapError(toAdapterRequestError("agent.resume")));
          }

          const resumeCursor = resumeCursorFor(ctx);
          ctx.session = {
            ...ctx.session,
            resumeCursor,
            updatedAt: yield* nowIso,
          };

          return {
            threadId,
            turns: ctx.turns.map((entry) => ({ id: TurnId.make(entry.turnId), items: [] })),
            conversationRolledBack: true,
          };
        }),
      );
    });

  const readThread: ProviderAdapterShape<ProviderAdapterError>["readThread"] = (threadId) =>
    Effect.map(requireSession(threadId), (ctx) => ({
      threadId,
      turns: ctx.turns.map((entry) => ({ id: TurnId.make(entry.turnId), items: [] })),
    }));

  const stopSession: ProviderAdapterShape<ProviderAdapterError>["stopSession"] = (threadId) =>
    Effect.gen(function* () {
      const ctx = sessions.get(threadId);
      if (!ctx) return;
      yield* ctx.lifecycle.withPermit(stopSessionContext(ctx, undefined));
    });

  const stopAll: ProviderAdapterShape<ProviderAdapterError>["stopAll"] = () =>
    Effect.forEach(
      [...sessions.values()],
      (ctx) => ctx.lifecycle.withPermit(stopSessionContext(ctx, undefined)),
      {
        discard: true,
      },
    );

  const respondToRequest: ProviderAdapterShape<ProviderAdapterError>["respondToRequest"] = (
    threadId,
    requestId,
    decision,
  ) =>
    Effect.gen(function* () {
      const ctx = sessions.get(threadId);
      const pending = ctx?.pendingApprovals.get(requestId);
      const stale = new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "request/respond",
        detail: "Unknown pending approval request: " + requestId,
      });
      if (!ctx || ctx.stopped || !pending) return yield* stale;
      if (pending.responding) {
        // The first attempt may still fail. Keep the card available for a retry.
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "request/respond",
          detail: "An answer to this approval request is already being sent.",
        });
      }
      pending.responding = decision;
      const result = yield* sendApproval(ctx, pending.approvalId, approvalDecision(decision)).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isFailure(exit)) delete pending.responding;
          }),
        ),
      );
      if (!result.resolved) {
        yield* resolveApproval(ctx, requestId, { reason: PENDING_REQUEST_EXPIRED_REASON });
        return yield* stale;
      }
      if (decision === "cancel" && ctx.activeRun?.turnId === pending.turnId)
        ctx.activeRun.stopRequested = true;
      yield* resolveApproval(ctx, requestId, { decision });
    });

  const respondToUserInput: ProviderAdapterShape<ProviderAdapterError>["respondToUserInput"] = (
    threadId,
    requestId,
    answers,
  ) =>
    Effect.gen(function* () {
      const ctx = sessions.get(threadId);
      const pending = ctx?.pendingUserInputs.get(requestId);
      const error = (detail: string) =>
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "userInput/respond",
          detail,
        });
      const stale = error("Unknown pending user-input request: " + requestId);
      if (!ctx || ctx.stopped || !pending) return yield* stale;
      if (pending.responding)
        return yield* error("An answer to this user-input request is already being sent.");
      let response: CursorSdkMcpElicitationResponse;
      try {
        const { action } = mcpElicitationResponse(pending.elicitation, answers);
        response = { action };
      } catch (cause) {
        return yield* error(cause instanceof Error ? cause.message : String(cause));
      }
      pending.responding = true;
      const result = yield* sendElicitation(ctx, requestId, response).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isFailure(exit)) pending.responding = false;
          }),
        ),
      );
      if (!result.resolved) {
        yield* resolveUserInput(ctx, requestId, {
          answers: {},
          reason: PENDING_REQUEST_EXPIRED_REASON,
        });
        return yield* stale;
      }
      yield* resolveUserInput(ctx, requestId, { answers });
    });

  const deleteStoredSession: NonNullable<
    ProviderAdapterShape<ProviderAdapterError>["deleteStoredSession"]
  > = ({ resumeCursor, protectedCursors }) =>
    Effect.gen(function* () {
      const parsed = parseCursorSdkResumeCursor(resumeCursor);
      if (!parsed || parsed.stateRoot !== instancePaths.sessionsDir) return;
      const protectedIds = new Set<string>();
      for (const cursor of protectedCursors) {
        const p = parseCursorSdkResumeCursor(cursor);
        if (p) protectedIds.add(p.agentId);
      }
      if (protectedIds.has(parsed.agentId)) return;
      for (const ctx of sessions.values()) {
        if (!ctx.stopped && ctx.agentId === parsed.agentId) return;
      }
      const agentDir = NodePath.join(instancePaths.sessionsDir, encodeURIComponent(parsed.agentId));
      yield* Effect.tryPromise(() => NodeFS.rm(agentDir, { recursive: true, force: true })).pipe(
        Effect.ignore,
      );
    });

  const measureStoredSession: NonNullable<
    ProviderAdapterShape<ProviderAdapterError>["measureStoredSession"]
  > = ({ resumeCursor, protectedCursors }) =>
    Effect.gen(function* () {
      const parsed = parseCursorSdkResumeCursor(resumeCursor);
      if (!parsed || parsed.stateRoot !== instancePaths.sessionsDir) return [];
      const protectedIds = new Set<string>();
      for (const cursor of protectedCursors) {
        const p = parseCursorSdkResumeCursor(cursor);
        if (p) protectedIds.add(p.agentId);
      }
      if (protectedIds.has(parsed.agentId)) return [];
      for (const ctx of sessions.values()) {
        if (!ctx.stopped && ctx.agentId === parsed.agentId) return [];
      }
      const agentDir = NodePath.join(instancePaths.sessionsDir, encodeURIComponent(parsed.agentId));
      const measured = yield* Effect.promise(() => measurePathBytes(agentDir));
      return measured.exists ? [{ path: agentDir, bytes: measured.bytes }] : [];
    });

  const stopBackgroundTask: NonNullable<
    ProviderAdapterShape<ProviderAdapterError>["stopBackgroundTask"]
  > = (threadId, taskId) =>
    Effect.gen(function* () {
      const ctx = sessions.get(threadId);
      if (!ctx?.backgroundCommands.has(taskId)) return false;
      const { stopping } = yield* options.worker
        .request(
          "agent.background.stop",
          { sessionKey: String(ctx.threadId), taskId },
          { timeout: CONTROL_TIMEOUT },
        )
        .pipe(Effect.mapError(toAdapterRequestError("agent.background.stop")));
      // Already over in the worker, so no end is coming to close its row.
      if (!stopping) yield* endBackgroundCommands(ctx, [taskId], "stopped");
      return true;
    });

  const listProcesses: NonNullable<
    ProviderAdapterShape<ProviderAdapterError>["listProcesses"]
  > = () =>
    options.worker.pid.pipe(
      Effect.map((pid) => (pid !== undefined ? [{ kind: "shared" as const, pid }] : [])),
    );

  return {
    provider: PROVIDER,
    capabilities,
    startSession,
    warmUpStandby,
    releaseCwdCache,
    standbyPoolScope: "cwd",
    sendTurn,
    steerTurn,
    interruptTurn,
    compactContext,
    respondToRequest,
    respondToUserInput,
    stopSession,
    deleteStoredSession,
    measureStoredSession,
    listProcesses,
    stopBackgroundTask,
    listSessions: () =>
      Effect.sync(() =>
        [...sessions.values()].map((ctx) =>
          ctx.backgroundCommands.size > 0
            ? { ...ctx.session, pendingBackgroundTaskCount: ctx.backgroundCommands.size }
            : ctx.session,
        ),
      ),
    hasSession: (threadId) =>
      Effect.sync(() => {
        const ctx = sessions.get(threadId);
        return ctx !== undefined && !ctx.stopped;
      }),
    readThread,
    rollbackThread,
    stopAll,
    get streamEvents() {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
  };
});
