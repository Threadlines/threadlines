/**
 * OpenCodeAdapter — `ProviderAdapterShape` for OpenCode 2 (HTTP `/api` + SSE).
 *
 * One OpenCode server per provider instance serves every thread (see
 * `OpenCodeServerManager`); a thread is one OpenCode session in its realpath'd
 * directory. Requests go over HTTP; everything the agent does arrives on the
 * server's single event stream and is routed here by session id.
 *
 * How OpenCode's model maps onto Threadlines turns:
 *
 * - A turn starts with a prompt whose id we choose: `msg_tl_<message id>`. The
 *   turn id *is* that prompt id, so a fork or rollback boundary needs no
 *   lookup, and a resent message is deduplicated by OpenCode.
 * - OpenCode runs prompts in *executions*. A turn ends on the execution's end,
 *   unless input we steered into it is still undelivered: OpenCode then starts
 *   another execution to deliver it, and the turn spans both.
 * - An execution nobody asked for (a background subagent or shell reporting
 *   back) becomes a provider-started turn, the way Claude's do.
 * - Subagents are child sessions. Their events carry the child's session id as
 *   `providerRefs.providerThreadId`, so ingestion files them under the agent.
 *
 * The stream drops whatever happens while it is disconnected, so every
 * reconnect re-reads what the adapter was tracking: running turns, pending
 * approvals and pending questions.
 *
 * @module provider/Layers/OpenCodeAdapter
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import {
  ApprovalRequestId,
  type CanonicalItemType,
  type CanonicalRequestType,
  type ChatAttachment,
  EventId,
  type OpenCodeSettings,
  type ProviderApprovalDecision,
  type ProviderExternalThreadCandidate,
  type ProviderExternalThreadSnapshot,
  type ProviderExternalThreadTranscriptMessage,
  type ProviderFailureCategory,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderSession,
  type ProviderSubagentTranscriptEntry,
  type ProviderUserInputAnswers,
  RuntimeItemId,
  RuntimeRequestId,
  RuntimeTaskId,
  type RuntimeMode,
  type RuntimeUsageLimit,
  type ServerProviderSlashCommand,
  type ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { withFailureCategory } from "../providerFailureCategory.ts";
import { nonEmptyTrimmed } from "../providerSnapshot.ts";
import {
  MANAGED_WORKTREE_INSTRUCTION,
  renderThreadContextSeed,
  withContextSeedPreamble,
} from "@threadlines/shared/contextSeed";
import { getModelSelectionStringOptionValue } from "@threadlines/shared/model";
import { truncate } from "@threadlines/shared/String";
import { randomUUIDv4 } from "@threadlines/shared/uuid";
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
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { nextEventId } from "../../eventIds.ts";
import { mergeTurnAttachments } from "../contextAttachments.ts";
import {
  OPENCODE_SUGGESTION_PROMPT,
  OPENCODE_SUGGESTION_TIMEOUT_MS,
  openCodeSuggestionFromGenerate,
} from "./OpenCodePromptSuggestions.ts";
import { buildFileAttachmentNote, isLargeTextAttachment } from "../fileAttachmentPrompt.ts";
import { ServerConfig } from "../../config.ts";
import {
  TokenUsageTelemetry,
  tokenTotalsFromDisjointInput,
} from "../../telemetry/TokenUsageTelemetry.ts";
import {
  mcpEndpointUrl,
  mcpCommandsEndpointUrl,
  mcpComputerEndpointUrl,
  mcpDeviceEndpointUrl,
  mcpPagesEndpointUrl,
  mcpRoomEndpointUrl,
} from "../../mcp/McpHttpServer.ts";
import { buildAgentPageInstructions } from "../../mcp/pageTools.ts";
import { buildCommandRequestInstructions } from "../../mcp/commandTools.ts";
import { buildComputerInstructions } from "../computerInstructions.ts";
import { agentDeviceGuardLookup } from "../agentDeviceGuardLookup.ts";
import { agentGitGuardLookup } from "../agentGitGuardLookup.ts";
import { buildDeviceInstructions } from "../deviceInstructions.ts";
import { buildGuideInstructions } from "../../mcp/guideTools.ts";
import { ROOM_MCP_SERVER_NAME, roomEndpointGrant } from "../../mcp/roomToolAccess.ts";
import { buildScheduleInstructions } from "../../mcp/scheduleTools.ts";
import { ensurePageAssetsDir } from "../../pages/PageStore.ts";
import { mcpSessionRegistry } from "../../mcp/McpSessionRegistry.ts";
import { confirmOpenCodePeerSend } from "../../mcp/openCodePeerMessages.ts";
import { isLinkedWorktreeCheckout } from "../../vcs/CheckoutPresence.ts";
import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
  steerRejectedError,
} from "../Errors.ts";
import { FILE_LINK_INSTRUCTIONS } from "../fileLinkInstructions.ts";
import { type CommandRelease, releasesCommand } from "../leftRunningCommands.ts";
import { PROGRESS_NOTE_INSTRUCTIONS } from "../progressNoteInstructions.ts";
import {
  OPENCODE_FREE_LIMIT_MESSAGE,
  type OpenCodeClient,
  OpenCodeError,
  type OpenCodeModelRef,
  openCodeErrorDetail,
  openCodeErrorStatus,
  openCodeErrorTag,
  openCodeModelSlug,
  parseOpenCodeModelSlug,
  OPENCODE_FIRST_REQUEST_TIMEOUT_MS,
  runOpenCode,
} from "../opencode/OpenCodeClient.ts";
import type {
  OpenCodeEvent,
  OpenCodeEventOf,
  OpenCodeForm,
  OpenCodeJob,
  OpenCodePermissionRequest,
  OpenCodeTokens,
} from "../opencode/OpenCodeEvents.ts";
import { openCodeEventSessionId } from "../opencode/OpenCodeEvents.ts";
import { openCodeContextCategories } from "../opencode/OpenCodeContext.ts";
import {
  isOpenCodeQuestionForm,
  openCodeFormAnswer,
  openCodeFormQuestions,
} from "../opencode/OpenCodeQuestions.ts";
import {
  parseReadOnlyShellCommand,
  resolveReadOnlyShellPaths,
} from "../opencode/OpenCodeReadOnlyShell.ts";
import { parseReadOnlyPowerShellCommand } from "../opencode/OpenCodeReadOnlyPowerShell.ts";
import {
  isOpenCodeRule,
  type OpenCodeRule,
  openCodeBrowserServerName,
  openCodeRoomServerName,
  openCodeRuleEffect,
  openCodeCommandsServerName,
  openCodeComputerServerName,
  openCodeDeviceServerName,
  openCodePagesServerName,
  openCodeRulesWithGrant,
  openCodeSessionRules,
  openCodeThreadToolKey,
  type OpenCodeGrant,
} from "../opencode/OpenCodeRules.ts";
import type {
  OpenCodeServerManagerShape,
  OpenCodeServerSignal,
} from "../opencode/OpenCodeServerManager.ts";
import {
  identifyOpenCodeTool,
  type OpenCodeToolIdentity,
  openCodeCommandOutput,
  openCodeSubagentReport,
  openCodeMcpAppCall,
  openCodeMcpAppResult,
  openCodeMcpIdentity,
  openCodeShellEnd,
  openCodeToolData,
  openCodeToolDetail,
  openCodeToolOutputText,
} from "../opencode/OpenCodeToolItems.ts";
import { modelRetryMessage } from "../modelConnection.ts";
import { buildPreviewPanelInstructions } from "../previewPanelInstructions.ts";
import { parseSessionKey } from "@threadlines/shared/threadParticipants";
import type { OpenCodeAdapterShape } from "../Services/OpenCodeAdapter.ts";
import type { EventNdjsonLogger } from "./EventNdjsonLogger.ts";

const PROVIDER = ProviderDriverKind.make("opencode");
const isProviderAdapterValidationError = Schema.is(ProviderAdapterValidationError);
const RESUME_SCHEMA_VERSION = 1;
const BUILD_AGENT = "build";
const PLAN_AGENT = "plan";
/** How long a stop may take before the adapter checks whether OpenCode is still running. */
const STOP_SETTLE_TIMEOUT = Duration.seconds(10);
/** Maximum repeated stop checks before leaving an unresponsive turn open. */
const STOP_SETTLE_MAX_CHECKS = 6;
/** After a Stop: how often to look for subagents still running, and how many times to ask again. */
const CHILD_STOP_CHECK_INTERVAL = Duration.seconds(1);
const CHILD_STOP_MAX_CHECKS = 5;
/** One call's limit there, so a subagent that hangs never holds up the agent's own stop. */
const CHILD_STOP_CALL_TIMEOUT = Duration.seconds(2);
/** Asking OpenCode whether stopped work ended: each call's limit, and how often to ask again. */
const OPENCODE_CONFIRM_CALL_TIMEOUT = Duration.seconds(5);
const OPENCODE_CONFIRM_RETRY = Duration.millis(500);
const OPENCODE_CONFIRM_ATTEMPTS = 10;
/** How long a turn waits for the execution OpenCode starts to deliver steered input. */
const HELD_END_GRACE = Duration.seconds(5);
/** Maximum repeated inbox polls while waiting for a steered prompt to start executing. */
const HELD_END_MAX_CHECKS = 12;
/** Lists (models, agents) are empty for a moment in a directory the server has not loaded yet. */
const CATALOG_RETRY_DEADLINE = Duration.seconds(5);
/**
 * The same wait for the agent list. A session cannot start without it, and a
 * slow computer's first start takes longer than the other lists are worth.
 */
const AGENTS_RETRY_DEADLINE = Duration.seconds(30);
/** How long a live shell output poll may wait before returning `pending`. */
const COMMAND_OUTPUT_TIMEOUT_MS = 5_000;
/** How long a step's end waits to hear what fills the context (normally under 0.2 s). */
const CONTEXT_BREAKDOWN_TIMEOUT = Duration.seconds(2);
/** How many subagents a walk below a thread finds before it stops. */
const MAX_WALKED_SUBAGENTS = 200;
const OPENCODE_PLAN_FILE_PATTERN = /(?:^|[\\/])\.opencode[\\/]plans[\\/][^\\/]+\.md$/iu;
const DECLINE_MESSAGE =
  "The user declined this action. Do not try it again; continue without it or ask the user how to proceed.";
const QUESTION_DISMISSED_MESSAGE =
  "The user dismissed the question without answering. Continue without the answer.";
const UNSUPPORTED_FORM_MESSAGE =
  "This kind of form cannot be shown in Threadlines. Continue without it, or ask in plain text.";

export interface OpenCodeAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: OpenCodeSettings;
  readonly manager: OpenCodeServerManagerShape;
  readonly nativeEventLogger?: EventNdjsonLogger | undefined;
  /** Per-session slash commands, for the provider snapshot (`sessionCommands`). */
  readonly onSessionCommands?: (
    sessionKey: string,
    commands: ReadonlyArray<ServerProviderSlashCommand> | undefined,
  ) => Effect.Effect<void>;
  /** Fired when OpenCode reports a catalog, config, skill, command, or credential change. */
  readonly onCatalogChanged?: Effect.Effect<void>;
  /** Current plan usage limit when a rate-limit or quota failure does not name a reset time. */
  readonly readUsageLimit?: Effect.Effect<RuntimeUsageLimit | undefined>;
  /**
   * Optional next-message prompt suggestion gate (gray composer hint, taken
   * with Tab). Runs `session.generate` asynchronously after completed
   * user-facing turns and cancels whenever a new turn, interrupt, rollback, or
   * session stop begins.
   */
  readonly promptSuggestions?: {
    readonly shouldSuggest: (modelSlug: string | undefined) => Effect.Effect<boolean>;
  };
  /** What our own OpenCode server is started with. Default: this process's. */
  readonly environment?: NodeJS.ProcessEnv;
  /** Test seam: the system commands run on. Default: this one. */
  readonly platform?: NodeJS.Platform;
}

type Terminal =
  | { readonly kind: "succeeded" }
  | {
      readonly kind: "failed";
      readonly message: string | undefined;
      readonly type: string | undefined;
    }
  | { readonly kind: "interrupted"; readonly reason: string | undefined };

interface ActiveTurn {
  readonly turnId: TurnId;
  readonly origin: "user" | "provider";
  /** True when this turn ran on OpenCode's `plan` agent. */
  readonly plan: boolean;
  /** True when the turn's reply finishes back to the user and qualifies for a next-message suggestion. */
  readonly suggestNextMessage: boolean;
  readonly suggestionReady?: Effect.Effect<boolean> | undefined;
  /** The prompt that opened a user turn; also its fork and rollback boundary. */
  readonly promptId: string | undefined;
  /** Prompts and steers of ours OpenCode has not delivered yet. */
  readonly undelivered: Set<string>;
  /** When the turn began (epoch ms); history after it belongs to the turn. */
  readonly startedAt: number;
  /** Last non-empty assistant text block completed during this turn. */
  finalText: string;
  /** Plan markdown file under `.opencode/plans/` written during this plan turn, if any. */
  planFilePath: string | undefined;
  executionStarted: boolean;
  stopRequested: boolean;
  heldEnd: Terminal | undefined;
  holdToken: number;
  heldEndFiber: Fiber.Fiber<void> | undefined;
  stopCheckFiber: Fiber.Fiber<void> | undefined;
  readonly done: Deferred.Deferred<void>;
}

interface ChildAgent {
  readonly sessionId: string;
  readonly parentSessionId: string;
  /** The turn whose call (re)started it; a reused child moves to the new turn. */
  turnId: TurnId | undefined;
  readonly agent: string | undefined;
  readonly title: string | undefined;
  callId: string | undefined;
  background: boolean;
  status: "running" | "completed" | "failed" | "interrupted";
  /** Its run ended before the call that started it was known. */
  endedUnlinked?: boolean;
  lastText: string;
  model?: OpenCodeModelRef | undefined;
}

interface ToolCall {
  readonly callId: string;
  readonly sessionId: string;
  readonly name: string;
  readonly identity: OpenCodeToolIdentity;
  readonly turnId: TurnId | undefined;
  input: unknown;
  /** Only the root's live start/called events can identify a staged message. History is for display. */
  livePeerCall?: { input?: unknown };
  done: boolean;
}

interface Block {
  readonly itemId: string;
  readonly kind: "text" | "reasoning";
  readonly sessionId: string;
  readonly turnId: TurnId | undefined;
  text: string;
  done: boolean;
}

interface PendingApproval {
  readonly permission: OpenCodePermissionRequest;
  readonly requestType: CanonicalRequestType;
  readonly turnId: TurnId | undefined;
}

interface PendingQuestion {
  readonly form: OpenCodeForm;
  readonly turnId: TurnId | undefined;
}

type SessionSignalItem =
  | { readonly _tag: "Event"; readonly event: OpenCodeEvent }
  | { readonly _tag: "ChildSpawned"; readonly event: OpenCodeEventOf<"session.created"> }
  | { readonly _tag: "ShellExited"; readonly event: OpenCodeEventOf<"shell.exited"> }
  | {
      readonly _tag: "Resync";
      readonly activeSessions: Effect.Effect<Option.Option<Record<string, unknown>>>;
      readonly snapshotTurn: ActiveTurn | undefined;
    }
  | {
      readonly _tag: "ShowApprovalCard";
      readonly permission: OpenCodePermissionRequest;
    }
  | {
      readonly _tag: "FinishTurn";
      readonly turn: ActiveTurn;
      readonly terminal: Terminal;
    }
  | {
      readonly _tag: "FinishHeldTurn";
      readonly turn: ActiveTurn;
      readonly holdToken: number;
      readonly terminal: Terminal;
    }
  | {
      readonly _tag: "ServerGone";
      readonly failure: string | undefined;
    };

interface OpenCodeRender {
  readonly taskType: "image" | "video";
  readonly description: string;
}

/** The render a job is, or undefined for jobs tracked another way (shells, subagents). */
function openCodeRender(job: OpenCodeJob): OpenCodeRender | undefined {
  if (job.kind !== "image" && job.kind !== "video") return undefined;
  const prompt = job.title?.replace(/\s+/gu, " ").trim();
  return {
    taskType: job.kind,
    description: prompt
      ? `${job.kind === "image" ? "Image" : "Video"}: ${truncate(prompt, 120)}`
      : `Generating ${job.kind}`,
  };
}

function openCodeJobEnd(status: string): "completed" | "failed" | "stopped" {
  return status === "completed" ? "completed" : status === "cancelled" ? "stopped" : "failed";
}

interface SessionContext {
  readonly threadId: ThreadId;
  session: ProviderSession;
  readonly rootSessionId: string;
  readonly directory: string;
  readonly external: boolean;
  readonly generation: number;
  readonly client: OpenCodeClient;
  readonly scope: Scope.Closeable;
  /** Per-session FIFO queue so one thread's HTTP work never blocks another thread's SSE stream. */
  readonly eventQueue: Queue.Queue<SessionSignalItem>;
  readonly toolKey: string;
  roomCredentialGeneration?: number;
  /** Whether Threadlines' local loopback MCP servers are attached for this session. */
  localToolServers: boolean;
  /** The room endpoint is attached: every room tool, or the app guide alone (roomEndpointGrant). */
  readonly roomEndpoint: boolean;
  /** With the room tools: agents may change scheduled tasks; its instructions say so. */
  readonly scheduleTools: boolean;
  /** The page tools' image folder, when the session has them. */
  readonly agentPageAssetsDir: string | undefined;
  /** The session has `ask_user_to_run`. */
  readonly commandRequests: boolean;
  /** The session has the device tools. */
  readonly deviceTools: boolean;
  /** The session has native Mac computer-use and real Chrome tools. */
  readonly computerTools: boolean;
  /** The project's brief (ProviderSessionStartInput.projectInstructions), last in the instructions entry. */
  readonly projectInstructions: string | undefined;
  readonly runtimeMode: RuntimeMode;
  agent: string;
  /** False while a switch of agent is under way, or failed: the next turn makes it again. */
  agentSettled: boolean;
  /** Preferred non-plan primary agent for this session (kept when resuming a custom agent). */
  defaultAgent: string;
  model: OpenCodeModelRef | undefined;
  contextLimit: number | undefined;
  /** Whether to ask OpenCode what fills the context: until it can't say. */
  contextBreakdown: boolean;
  pendingSeed: string | undefined;
  activeTurn: ActiveTurn | undefined;
  /**
   * Executions to discard rather than show as the agent's turn: the empty
   * one a revert clear starts, and the wake a stopped subagent's report
   * would cause.
   */
  silenceNextWake: boolean;
  /**
   * Started fresh from outside work (`quietResume`): until Threadlines sends
   * this runtime a turn, nothing the previous runtime left queued in the
   * native session (a report, a shell's exit) may wake it.
   */
  quietUntilTurn: boolean;
  silencedExecution: boolean;
  /** Reports from subagents the user stopped, withdrawn before they wake the agent. */
  readonly withdrawnReports: Set<string>;
  readonly turns: Array<{ readonly id: TurnId; readonly promptId: string | undefined }>;
  /** Rules known to be on each owned OpenCode session (root and children). */
  readonly rules: Map<string, ReadonlyArray<OpenCodeRule>>;
  /** What the user allowed on each for the session, put back whenever its rules are built again. */
  readonly grants: Map<string, ReadonlyArray<OpenCodeGrant>>;
  /** One build of a session's rules at a time, so none writes over a newer one. */
  readonly rulesLocks: Map<string, Semaphore.Semaphore>;
  /** Subagents given their rules, or stopped because those could not reach them. */
  readonly supervisedChildren: Set<string>;
  readonly children: Map<string, ChildAgent>;
  /** Subagents the user's Stop ended, until the agent puts one to work again. */
  readonly stoppedChildren: Set<string>;
  /** Makes sure they did end; see `confirmChildrenStopped`. */
  childStopFiber: Fiber.Fiber<void> | undefined;
  readonly tools: Map<string, ToolCall>;
  readonly blocks: Map<string, Block>;
  readonly approvals: Map<ApprovalRequestId, PendingApproval>;
  readonly approvalIds: Map<string, ApprovalRequestId>;
  /** Approvals answered without the user, currently in flight (permissionId -> sessionId). */
  readonly inFlightAutoApprovals: Map<string, string>;
  readonly questions: Map<ApprovalRequestId, PendingQuestion>;
  readonly questionIds: Map<string, ApprovalRequestId>;
  /** Unsupported form cancellations currently in flight (formId -> sessionId). */
  readonly inFlightFormCancels: Map<string, string>;
  readonly backgroundShells: Map<
    string,
    {
      readonly callId: string;
      readonly sessionId: string;
      readonly description?: string;
      /** When it went to the background (epoch ms). */
      readonly sinceMs: number;
    }
  >;
  /** Images and videos OpenCode is making in the background, by job id. */
  readonly renderJobs: Map<string, OpenCodeRender>;
  /** Renders that ended: an update still queued from before must not bring one back. */
  readonly endedRenders: Set<string>;
  /** Background shells the user moved past (`releaseBackgroundCommands`); kept alive, not awaited. */
  readonly releasedBackgroundShells: Set<string>;
  /** Diff previews from approval requests, by tool call: `write` reports none when it succeeds. */
  readonly approvalPreviews: Map<string, unknown>;
  readonly shellCalls: Map<string, string>;
  activeCompaction:
    | {
        readonly itemId: RuntimeItemId;
        readonly turnId: TurnId | undefined;
        readonly trigger: string;
      }
    | undefined;
  readonly turnStartLock: Semaphore.Semaphore;
  /** Held while a steer is sent, so Stop withdraws it rather than racing it. */
  readonly steerLock: Semaphore.Semaphore;
  /** Currently executing reconnect resync fiber, interrupted immediately on `ServerGone`. */
  activeResyncFiber: Fiber.Fiber<void, never> | undefined;
  /** Number of queued/running `Resync` items accounted in `resyncsInFlightByGeneration`. */
  pendingResyncCount: number;
  /** Set when `ServerGone` is observed so queued resyncs skip dead-server HTTP calls. */
  serverGone: boolean;
  stopped: boolean;
  /** Whether prompt suggestions are allowed for this session (not suppressed at startSession). */
  readonly promptSuggestionsSupported: boolean;
  /** In-flight prompt suggestion fiber for the last completed turn. */
  suggestionFiber: Fiber.Fiber<void, never> | undefined;
  /** Completed turn that owns `suggestionFiber`, if one is running. */
  suggestionTurnId: TurnId | undefined;
  /** Incremented on every turn start, interrupt, rollback, or stop so stale suggestions drop. */
  suggestionGeneration: number;
  /** Resolved when `stopContext` runs so callers awaiting queue settlement never hang. */
  readonly stoppedDeferred: Deferred.Deferred<void>;
}

interface AgentInfo {
  readonly id: string;
  readonly mode: string | undefined;
  readonly rules: ReadonlyArray<OpenCodeRule>;
}

interface ModelInfo {
  readonly ref: { readonly providerID: string; readonly id: string };
  readonly contextLimit: number | undefined;
}

/** Whether a shell, named by its path or just its name, is PowerShell, old or new. */
const isPowerShell = (shell: string): boolean =>
  /^(?:.*[\\/])?(?:powershell|pwsh)(?:\.exe)?$/i.test(shell);

const SHELL_CALL_FIELDS = new Set(["command", "workdir", "timeout", "description"]);

/**
 * What the agent passed to the shell call an ask comes from. The ask itself
 * lists only the parts OpenCode's rules match on, which leaves out things that
 * change what runs (`cd`, `|`, `export PATH=...`).
 */
function openCodeShellInput(
  ctx: SessionContext,
  permission: OpenCodePermissionRequest,
): Record<string, unknown> | undefined {
  const callId = permission.source?.id;
  const tool = callId === undefined ? undefined : ctx.tools.get(callId);
  if (!tool || tool.done || tool.name !== "shell" || tool.sessionId !== permission.sessionID) {
    return undefined;
  }
  return isRecord(tool.input) ? tool.input : undefined;
}

/**
 * The exact command a shell ask is for, to judge it. Undefined when the call
 * isn't known, or says something this doesn't understand.
 */
function openCodeShellCall(
  ctx: SessionContext,
  permission: OpenCodePermissionRequest,
): { readonly command: string; readonly workdir: string | undefined } | undefined {
  if (permission.action !== "shell") return undefined;
  const input = openCodeShellInput(ctx, permission);
  if (!input || !Object.keys(input).every((field) => SHELL_CALL_FIELDS.has(field))) {
    return undefined;
  }
  const { command, workdir } = input;
  if (typeof command !== "string") return undefined;
  if (workdir !== undefined && typeof workdir !== "string") return undefined;
  return { command, workdir };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLoopbackServerUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/gu, "").toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

function resolveProjectPlanFilePath(
  directory: string,
  rawPath: string,
): { readonly absolute: string; readonly relative: string } | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed || !OPENCODE_PLAN_FILE_PATTERN.test(trimmed)) return undefined;
  const plansDir = NodePath.resolve(directory, ".opencode", "plans");
  const absolute = NodePath.resolve(directory, trimmed);
  const rel = NodePath.relative(plansDir, absolute);
  if (
    rel.length === 0 ||
    rel.startsWith("..") ||
    NodePath.isAbsolute(rel) ||
    /[\\/]/u.test(rel) ||
    !/\.md$/iu.test(rel)
  ) {
    return undefined;
  }
  return { absolute, relative: `.opencode/plans/${rel}` };
}

function extractPlanFilePath(
  directory: string,
  toolInput: unknown,
  metadata: unknown,
): string | undefined {
  if (isRecord(metadata) && Array.isArray(metadata.files)) {
    for (const file of metadata.files) {
      if (!isRecord(file)) continue;
      for (const key of ["filePath", "path", "file"] as const) {
        const candidate = file[key];
        if (typeof candidate === "string") {
          const resolved = resolveProjectPlanFilePath(directory, candidate);
          if (resolved) return resolved.relative;
        }
      }
    }
  }
  if (isRecord(toolInput)) {
    for (const key of ["filePath", "path", "file"] as const) {
      const candidate = toolInput[key];
      if (typeof candidate === "string") {
        const resolved = resolveProjectPlanFilePath(directory, candidate);
        if (resolved) return resolved.relative;
      }
    }
  }
  return undefined;
}

function isOpenCodeSessionNotFound(error: OpenCodeError): boolean {
  return openCodeErrorStatus(error) === 404 || openCodeErrorTag(error) === "SessionNotFoundError";
}

/** The prompt id for a Threadlines message: stable, so a resend is the same prompt. */
export function openCodePromptId(messageId: string | undefined, fallback: string): string {
  const raw = (messageId ?? fallback).replace(/[^A-Za-z0-9_-]/gu, "");
  return `msg_tl_${raw.length > 0 ? raw : fallback.replace(/[^A-Za-z0-9]/gu, "")}`;
}

const OPENCODE_EXTERNAL_THREAD_PAGE_SIZE = 30;
const OPENCODE_EXTERNAL_THREAD_PAGE_SIZE_MAX = 100;
const OPENCODE_EXTERNAL_THREAD_PREVIEW_CHARS = 200;

function normalizeCwdForComparison(value: string): string {
  const normalized = value.trim().replaceAll("\\", "/").replace(/\/+$/u, "") || "/";
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isoFromOpenCodeTimestamp(value: unknown, fallback: string): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return fallback;
}

function parseOpenCodeTimestampMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function isOpenCodeSessionActive(
  info: Record<string, unknown>,
  activeMap: Record<string, unknown> | undefined,
): boolean {
  const sessionId = typeof info.id === "string" ? info.id : undefined;
  if (activeMap && sessionId) {
    return Boolean(activeMap[sessionId]);
  }
  if (!isRecord(info.time)) return false;
  const busyMs = parseOpenCodeTimestampMs(info.time.busy);
  if (busyMs === undefined) return false;
  const idleMs = parseOpenCodeTimestampMs(info.time.idle);
  return idleMs === undefined || busyMs > idleMs;
}

function openCodeExternalUserText(message: Record<string, unknown>): string {
  if (typeof message.text === "string" && message.text.trim().length > 0) {
    return message.text;
  }
  if (Array.isArray(message.content)) {
    return message.content
      .filter(isRecord)
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => String(part.text))
      .join("\n");
  }
  return "";
}

function mapOpenCodeExternalThreadMessages(
  listed: ReadonlyArray<Record<string, unknown>>,
  fallbackCreatedAt: string,
): ProviderExternalThreadTranscriptMessage[] {
  const messages: ProviderExternalThreadTranscriptMessage[] = [];
  let currentTurnId: string | undefined;
  for (const [index, message] of listed.entries()) {
    const id =
      typeof message.id === "string" && message.id.trim().length > 0
        ? message.id.trim()
        : `opencode-msg-${index}`;
    const createdAt = isoFromOpenCodeTimestamp(
      isRecord(message.time) ? message.time.created : undefined,
      fallbackCreatedAt,
    );
    if (message.type === "user") {
      currentTurnId = id;
      const text = openCodeExternalUserText(message);
      if (text.trim().length > 0) {
        messages.push({
          providerItemId: id,
          providerTurnId: currentTurnId,
          role: "user",
          text,
          createdAt,
        });
      }
      continue;
    }
    if (message.type !== "assistant" || !Array.isArray(message.content)) continue;
    const text = message.content
      .filter(isRecord)
      .filter((part) => part.type === "text" && typeof part.text === "string")
      .map((part) => String(part.text))
      .join("\n");
    if (text.trim().length > 0) {
      messages.push({
        providerItemId: id,
        providerTurnId: currentTurnId ?? id,
        role: "assistant",
        text,
        createdAt,
      });
    }
  }
  return messages;
}

function openCodeExternalThreadPreview(
  messages: ReadonlyArray<ProviderExternalThreadTranscriptMessage>,
): string {
  const firstUser = messages.find((message) => message.role === "user");
  const source = firstUser?.text ?? messages[0]?.text ?? "";
  return source.trim().slice(0, OPENCODE_EXTERNAL_THREAD_PREVIEW_CHARS);
}

function openCodeExternalThreadCandidate(input: {
  readonly instanceId: ProviderInstanceId;
  readonly info: Record<string, unknown>;
  readonly sessionId: string;
  readonly cwd: string;
  readonly cliVersion: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly preview: string;
  readonly active: boolean;
  readonly canImport: boolean;
  readonly unavailableReason?: string | undefined;
}): ProviderExternalThreadCandidate {
  const title =
    typeof input.info.title === "string" && input.info.title.trim().length > 0
      ? input.info.title.trim()
      : null;
  return {
    providerInstanceId: input.instanceId,
    providerThreadId: input.sessionId,
    sessionId: input.sessionId,
    source: "cli",
    name: title,
    preview: input.preview,
    cwd: input.cwd,
    cliVersion: input.cliVersion,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
    status: input.active ? "active" : "idle",
    canImport: input.canImport,
    ...(input.unavailableReason ? { unavailableReason: input.unavailableReason } : {}),
  };
}

export function parseOpenCodeResumeCursor(
  raw: unknown,
): { readonly sessionId: string } | undefined {
  if (!isRecord(raw) || raw.schemaVersion !== RESUME_SCHEMA_VERSION) return undefined;
  return typeof raw.sessionId === "string" && raw.sessionId.startsWith("ses_")
    ? { sessionId: raw.sessionId }
    : undefined;
}

function terminalFromEvent(event: OpenCodeEvent): Terminal | undefined {
  switch (event.type) {
    case "session.execution.succeeded":
      return { kind: "succeeded" };
    case "session.execution.failed":
      return { kind: "failed", message: event.data.error?.message, type: event.data.error?.type };
    case "session.execution.interrupted":
      return { kind: "interrupted", reason: event.data.reason };
    default:
      return undefined;
  }
}

function requestTypeForAction(action: string): CanonicalRequestType {
  switch (action) {
    case "shell":
      return "exec_command_approval";
    case "edit":
      return "file_change_approval";
    case "read":
      return "file_read_approval";
    // Whatever asked may read or write there; OpenCode doesn't say which.
    case "external_directory":
      return "permissions_approval";
    default:
      return "dynamic_tool_call";
  }
}

function usedContextTokens(tokens: OpenCodeTokens): number {
  return Math.max(
    0,
    Math.round(
      tokens.input + (tokens.cache?.read ?? 0) + (tokens.cache?.write ?? 0) + tokens.output,
    ),
  );
}

/** What a request cost. OpenCode leaves reasoning out of `output`; it is spent, but not kept in context. */
function spentTokens(tokens: OpenCodeTokens): number {
  return usedContextTokens(tokens) + Math.max(0, Math.round(tokens.reasoning ?? 0));
}

/**
 * The failure category OpenCode's error type names (the `type` of its
 * structured error, as in 2.0's `provider.rate-limit`). Types not listed leave
 * it unset.
 */
export function openCodeFailureCategory(
  type: string | undefined,
): ProviderFailureCategory | undefined {
  switch (type) {
    case "provider.rate-limit":
    case "provider.quota":
    case "provider.free-limit":
      return "rate_limit";
    case "provider.auth":
      return "auth";
    case "provider.content-filter":
      return "refusal";
    case "provider.transport":
    case "provider.timeout":
      return "network";
    case "provider.internal":
      return "server_error";
    case "provider.invalid-request":
    case "provider.unsupported-operation":
      return "validation";
    case "provider.no-route":
      return "model_unavailable";
    case "permission.rejected":
      return "permission";
    default:
      return undefined;
  }
}

function failureMessage(terminal: Extract<Terminal, { kind: "failed" }>): string {
  // OpenCode's own words send the user to its paid plan and are too long for a row.
  if (terminal.type === "provider.free-limit") return OPENCODE_FREE_LIMIT_MESSAGE;
  const message = terminal.message?.trim() || "OpenCode reported the run failed.";
  return terminal.type === "provider.auth"
    ? `${message} Sign in to a model provider with \`opencode auth login\`.`
    : message;
}

export function makeOpenCodeAdapter(options: OpenCodeAdapterOptions) {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const serverConfig = yield* ServerConfig;
    const adapterScope = yield* Scope.Scope;
    const tokenTelemetry = yield* Effect.serviceOption(TokenUsageTelemetry);
    const { manager, nativeEventLogger, platform = process.platform } = options;

    const recordOpenCodeTokens = (
      ctx: SessionContext,
      sessionId: string,
      tokens: OpenCodeTokens,
      explicitModel?: string,
      consentSnapshot?: number | null,
    ) => {
      if (Option.isNone(tokenTelemetry)) return;
      const reasoning =
        typeof tokens.reasoning === "number" &&
        Number.isFinite(tokens.reasoning) &&
        tokens.reasoning > 0
          ? Math.round(tokens.reasoning)
          : 0;
      const output =
        typeof tokens.output === "number" && Number.isFinite(tokens.output) && tokens.output > 0
          ? Math.round(tokens.output)
          : 0;
      const totals = tokenTotalsFromDisjointInput({
        uncachedInputTokens: tokens.input,
        cachedInputTokens: tokens.cache?.read,
        cacheCreationTokens: tokens.cache?.write,
        // OpenCode reports output exclusive of reasoning; Threadlines' contract folds reasoning into output.
        outputTokens: output + reasoning,
        reasoningTokens: reasoning,
      });
      if (totals === null) return;
      const childModel =
        sessionId !== ctx.rootSessionId ? ctx.children.get(sessionId)?.model : undefined;
      const modelRef = childModel ?? ctx.model;
      const model = explicitModel ?? (modelRef ? openCodeModelSlug(modelRef) : ctx.session.model);
      tokenTelemetry.value.record(
        {
          provider: PROVIDER,
          model,
          totals,
        },
        consentSnapshot,
      );
    };
    const boundInstanceId = options.instanceId;

    const runtimeEvents = yield* PubSub.unbounded<ProviderRuntimeEvent>();
    const sessions = new Map<ThreadId, SessionContext>();
    /**
     * Work a stop interrupted, by session key, until OpenCode confirms it
     * ended (confirmThreadStopped). One OpenCode server runs every thread's
     * agent, so the server's own word is the proof: its process stays up.
     */
    const stoppedWork = new Map<
      ThreadId,
      {
        readonly generation: number;
        readonly client: OpenCodeClient;
        readonly directory: string;
        readonly sessionIds: ReadonlyArray<string>;
        readonly shellIds: ReadonlyArray<string>;
        readonly renderIds: ReadonlyArray<string>;
      }
    >();
    /**
     * Session keys this process ran. One it never ran may still have work on
     * the server from before a restart, whose stop evidence died with the
     * process: confirmThreadStopped asks the server about it instead.
     */
    const ranHere = new Set<ThreadId>();
    /** Every OpenCode session we own, root or child, to the thread it belongs to. */
    const owners = new Map<string, SessionContext>();
    /** Which session registered each Threadlines tool server, so a stale stop never removes a newer one. */
    const toolServerOwners = new Map<string, SessionContext>();
    const agentCache = new Map<
      string,
      { readonly generation: number; readonly value: ReadonlyArray<AgentInfo> }
    >();
    const modelCache = new Map<
      string,
      { readonly generation: number; readonly value: ReadonlyArray<ModelInfo> }
    >();
    const MCP_SERVER_CACHE_TTL_MS = 30_000;
    let mcpCacheVersion = 0;
    let commandCacheVersion = 0;
    let agentCacheVersion = 0;
    const mcpServerCache = new Map<
      string,
      {
        readonly generation: number;
        readonly version: number;
        readonly loadedAtMs: number;
        readonly value: ReadonlyArray<string>;
      }
    >();
    const commandCache = new Map<
      string,
      {
        readonly generation: number;
        readonly version: number;
        readonly commands: ReadonlyArray<ServerProviderSlashCommand>;
        readonly names: ReadonlySet<string>;
      }
    >();

    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
    const stamp = Effect.all({
      eventId: nextEventId,
      createdAt: nowIso,
    });
    const emit = (event: ProviderRuntimeEvent) =>
      PubSub.publish(runtimeEvents, event).pipe(Effect.asVoid);

    /** The base of every event: child sessions are named so ingestion files them under the agent. */
    const eventBase = (ctx: SessionContext, sessionId: string, turnId: TurnId | undefined) =>
      Effect.map(stamp, (s) => ({
        ...s,
        provider: PROVIDER,
        threadId: ctx.threadId,
        ...(turnId ? { turnId } : {}),
        ...(sessionId !== ctx.rootSessionId
          ? { providerRefs: { providerThreadId: sessionId } }
          : {}),
      }));

    const OPENCODE_STREAM_FRAGMENT_EVENT_TYPES = new Set<string>([
      "session.text.delta",
      "session.reasoning.delta",
    ]);

    const logNative = (ctx: SessionContext, event: OpenCodeEvent) => {
      const streamFragment = OPENCODE_STREAM_FRAGMENT_EVENT_TYPES.has(event.type);
      if (
        !nativeEventLogger ||
        (streamFragment && nativeEventLogger.keepsStreamFragments === false)
      ) {
        return Effect.void;
      }
      return Effect.flatMap(nowIso, (observedAt) =>
        nativeEventLogger.write(
          { observedAt, event: { provider: PROVIDER, method: event.type, payload: event } },
          ctx.threadId,
          { streamFragment },
        ),
      ).pipe(Effect.ignore);
    };

    const toRequestError = (method: string) => (error: OpenCodeError) =>
      new ProviderAdapterRequestError({
        provider: PROVIDER,
        method,
        detail: error.detail,
        cause: error,
      });

    const requireSession = (
      threadId: ThreadId,
    ): Effect.Effect<SessionContext, ProviderAdapterSessionNotFoundError> => {
      const ctx = sessions.get(threadId);
      return ctx && !ctx.stopped
        ? Effect.succeed(ctx)
        : Effect.fail(new ProviderAdapterSessionNotFoundError({ provider: PROVIDER, threadId }));
    };

    // ── Catalogs ─────────────────────────────────────────────────────────

    /** Model and agent lists are empty until a new directory finishes loading. */
    const loadNonEmpty = <A>(
      load: Effect.Effect<ReadonlyArray<A>, OpenCodeError>,
      deadline: Duration.Duration = CATALOG_RETRY_DEADLINE,
    ) =>
      load.pipe(
        Effect.flatMap((items) =>
          items.length > 0 ? Effect.succeed(items) : Effect.fail("empty" as const),
        ),
        Effect.retry({
          while: (error) => error === "empty",
          schedule: Schedule.exponential(Duration.millis(25), 1.6).pipe(
            Schedule.modifyDelay(({ duration }) =>
              Effect.succeed(Duration.min(duration, Duration.millis(250))),
            ),
          ),
        }),
        Effect.timeoutOption(deadline),
        Effect.map((found) => (found._tag === "Some" ? found.value : [])),
        Effect.catch((error) => (error === "empty" ? Effect.succeed([]) : Effect.fail(error))),
      );

    const loadAgents = (client: OpenCodeClient, directory: string, generation: number) =>
      Effect.gen(function* () {
        const cached = agentCache.get(directory);
        if (cached && cached.generation === generation && cached.value.length > 0) {
          return cached.value;
        }
        const version = agentCacheVersion;
        const agents = yield* loadNonEmpty(
          runOpenCode(
            "agent.list",
            (signal) => client.agent.list({ location: { directory } }, { signal }),
            // The deadline below is the limit, for one slow answer as for many empty ones.
            { timeoutMs: null },
          ).pipe(
            Effect.map((result) =>
              (result.data ?? []).map((agent): AgentInfo => ({
                id: agent.id,
                mode: agent.mode,
                rules: (agent.permissions ?? []).filter(isOpenCodeRule),
              })),
            ),
          ),
          AGENTS_RETRY_DEADLINE,
        );
        if (
          agents.length > 0 &&
          version === agentCacheVersion &&
          (agentCache.get(directory)?.generation ?? -1) <= generation
        ) {
          agentCache.set(directory, { generation, value: agents });
        }
        return agents;
      });

    const loadModels = (client: OpenCodeClient, directory: string, generation: number) =>
      Effect.gen(function* () {
        const cached = modelCache.get(directory);
        if (cached && cached.generation === generation && cached.value.length > 0) {
          return cached.value;
        }
        const models = yield* loadNonEmpty(
          runOpenCode("model.list", (signal) =>
            client.model.list({ location: { directory } }, { signal }),
          ).pipe(
            Effect.map((result) =>
              (result.data ?? [])
                .filter((model) => model.type === undefined || model.type === "chat")
                .map((model): ModelInfo => ({
                  ref: { providerID: model.providerID, id: model.id },
                  contextLimit: model.limit?.input ?? model.limit?.context,
                })),
            ),
          ),
        );
        if (models.length > 0 && (modelCache.get(directory)?.generation ?? -1) <= generation) {
          modelCache.set(directory, { generation, value: models });
        }
        return models;
      });

    const loadMcpServers = (client: OpenCodeClient, directory: string, generation: number) =>
      Effect.suspend(() => {
        const version = mcpCacheVersion;
        return runOpenCode("mcp.list", (signal) =>
          client.mcp.list({ location: { directory } }, { signal }),
        ).pipe(
          Effect.map((result) => (result.data ?? []).map((server) => server.name)),
          Effect.tap((names) =>
            Effect.sync(() => {
              const existing = mcpServerCache.get(directory);
              if (
                version === mcpCacheVersion &&
                (existing?.generation ?? -1) <= generation &&
                (existing?.version ?? -1) <= version
              ) {
                mcpServerCache.set(directory, {
                  generation,
                  version,
                  loadedAtMs: Date.now(),
                  value: names,
                });
              }
            }),
          ),
          Effect.orElseSucceed(() => mcpServerCache.get(directory)?.value ?? []),
        );
      });

    /** The project's slash commands (`/init`, `/review`, the user's own). */
    const loadCommands = (client: OpenCodeClient, directory: string, generation: number) =>
      Effect.gen(function* () {
        const version = commandCacheVersion;
        const cached = commandCache.get(directory);
        if (cached && cached.generation === generation && cached.version === version) {
          return { commands: cached.commands, names: cached.names, version };
        }
        const commands = yield* runOpenCode("command.list", (signal) =>
          client.command.list({ location: { directory } }, { signal }),
        ).pipe(
          Effect.map((result) =>
            (result.data ?? []).flatMap((command): ReadonlyArray<ServerProviderSlashCommand> => {
              const name = nonEmptyTrimmed(command.name);
              if (!name) return [];
              const description = nonEmptyTrimmed(command.description);
              return [{ name, ...(description ? { description } : {}) }];
            }),
          ),
          Effect.orElseSucceed(() => [] as ReadonlyArray<ServerProviderSlashCommand>),
        );
        const names = new Set(commands.map((command) => command.name));
        const existing = commandCache.get(directory);
        if (
          version === commandCacheVersion &&
          commands.length > 0 &&
          (existing?.generation ?? -1) <= generation &&
          (existing?.version ?? -1) <= version
        ) {
          commandCache.set(directory, { generation, version, commands, names });
        }
        return { commands, names, version };
      });

    const publishSessionCommands = (ctx: SessionContext) =>
      options.onSessionCommands
        ? loadCommands(ctx.client, ctx.directory, ctx.generation).pipe(
            Effect.flatMap(({ commands, version }) =>
              ctx.stopped || version !== commandCacheVersion
                ? Effect.void
                : options.onSessionCommands!(ctx.threadId, commands),
            ),
            Effect.ignore,
          )
        : Effect.void;

    const cachedContextLimit = (
      directory: string,
      generation: number,
      model: OpenCodeModelRef | undefined,
    ): { readonly hit: true; readonly value: number | undefined } | { readonly hit: false } => {
      if (!model) return { hit: true, value: undefined };
      const cached = modelCache.get(directory);
      if (!cached || cached.generation !== generation || cached.value.length === 0) {
        return { hit: false };
      }
      const found = cached.value.find(
        (candidate) =>
          candidate.ref.providerID === model.providerID && candidate.ref.id === model.id,
      );
      return { hit: true, value: found?.contextLimit };
    };

    const contextLimitFor = (ctx: SessionContext, model: OpenCodeModelRef | undefined) =>
      Effect.gen(function* () {
        if (!model) return undefined;
        const models = yield* loadModels(ctx.client, ctx.directory, ctx.generation).pipe(
          Effect.orElseSucceed(() => []),
        );
        return models.find(
          (candidate) =>
            candidate.ref.providerID === model.providerID && candidate.ref.id === model.id,
        )?.contextLimit;
      });

    const rulesFor = (ctx: SessionContext, agentId: string) =>
      Effect.gen(function* () {
        const agents = yield* loadAgents(ctx.client, ctx.directory, ctx.generation);
        if (agents.length === 0) {
          return yield* new OpenCodeError({
            operation: "agent.list",
            detail: "OpenCode hasn't finished starting. Try again in a moment.",
          });
        }
        return openCodeSessionRules({
          runtimeMode: ctx.runtimeMode,
          agentRules: agents.find((agent) => agent.id === agentId)?.rules ?? [],
          toolKey: ctx.toolKey,
          browserTools: ctx.localToolServers,
          roomTools: ctx.localToolServers && ctx.roomEndpoint,
          agentPages: ctx.localToolServers && ctx.agentPageAssetsDir !== undefined,
          commandRequests: ctx.localToolServers && ctx.commandRequests,
          deviceTools: ctx.localToolServers && ctx.deviceTools,
          computerTools: ctx.localToolServers && ctx.computerTools,
          // None of the commands PowerShell runs without a question is git.
          runsGitUnasked: platform !== "win32" && !ctx.external,
        });
      });

    /**
     * Puts a session's rules in place, with what the user allowed on it. They
     * start from its agent's rules as they are now, so a deny the user adds
     * while it runs holds for what they allowed before as well.
     */
    const installRules = (ctx: SessionContext, sessionId: string, grant?: OpenCodeGrant) =>
      Effect.suspend(() => {
        const lock = ctx.rulesLocks.get(sessionId) ?? Semaphore.makeUnsafe(1);
        ctx.rulesLocks.set(sessionId, lock);
        return lock.withPermit(
          Effect.gen(function* () {
            const agent =
              sessionId === ctx.rootSessionId ? ctx.agent : ctx.children.get(sessionId)?.agent;
            const base = yield* rulesFor(ctx, agent ?? BUILD_AGENT);
            // The native session may already belong to a newer runtime.
            if (ctx.stopped) return;
            const grants = [...(ctx.grants.get(sessionId) ?? []), ...(grant ? [grant] : [])];
            const rules = grants.reduce(
              (current, allowed) => openCodeRulesWithGrant(current, allowed),
              base,
            );
            if (JSON.stringify(rules) !== JSON.stringify(ctx.rules.get(sessionId))) {
              // Unknown until OpenCode answers: a failed update may have arrived.
              ctx.rules.delete(sessionId);
              yield* runOpenCode(
                "session.update",
                (signal) =>
                  ctx.client.session.update(
                    { sessionID: sessionId, permissions: rules },
                    { signal },
                  ),
                { timeoutMs: OPENCODE_FIRST_REQUEST_TIMEOUT_MS },
              );
              ctx.rules.set(sessionId, rules);
            }
            if (grant) ctx.grants.set(sessionId, grants);
          }).pipe(Effect.tapError(() => Effect.sync(() => ctx.rules.delete(sessionId)))),
        );
      });

    // ── Runtime events ───────────────────────────────────────────────────

    const turnIdFor = (ctx: SessionContext, sessionId: string): TurnId | undefined =>
      sessionId === ctx.rootSessionId
        ? ctx.activeTurn?.turnId
        : (ctx.children.get(sessionId)?.turnId ?? ctx.activeTurn?.turnId);

    const closeBlocks = (ctx: SessionContext, sessionId: string) =>
      Effect.forEach(
        [...ctx.blocks.values()].filter((block) => block.sessionId === sessionId && !block.done),
        (block) => completeBlock(ctx, block),
        { discard: true },
      );

    const startBlock = (
      ctx: SessionContext,
      sessionId: string,
      kind: Block["kind"],
      assistantMessageId: string,
      ordinal: number,
    ) =>
      Effect.gen(function* () {
        const key = `${sessionId}:${assistantMessageId}:${kind}:${ordinal}`;
        const existing = ctx.blocks.get(key);
        if (existing) return existing;
        const block: Block = {
          itemId: `${assistantMessageId}:${kind}:${ordinal}`,
          kind,
          sessionId,
          turnId: turnIdFor(ctx, sessionId),
          text: "",
          done: false,
        };
        ctx.blocks.set(key, block);
        yield* emit({
          type: "item.started",
          ...(yield* eventBase(ctx, sessionId, block.turnId)),
          itemId: RuntimeItemId.make(block.itemId),
          payload:
            kind === "text"
              ? { itemType: "assistant_message", status: "inProgress" }
              : { itemType: "reasoning", status: "inProgress", title: "Thinking" },
        });
        return block;
      });

    const appendBlock = (ctx: SessionContext, block: Block, delta: string) =>
      Effect.gen(function* () {
        if (delta.length === 0 || block.done) return;
        block.text += delta;
        yield* emit({
          type: "content.delta",
          ...(yield* eventBase(ctx, block.sessionId, block.turnId)),
          itemId: RuntimeItemId.make(block.itemId),
          payload: {
            streamKind: block.kind === "text" ? "assistant_text" : "reasoning_summary_text",
            delta,
          },
        });
      });

    const completeBlock = (ctx: SessionContext, block: Block, finalText?: string) =>
      Effect.gen(function* () {
        if (block.done) return;
        // The end event carries the whole text; deltas missed while the
        // stream was down are made up here.
        if (finalText !== undefined && finalText.startsWith(block.text)) {
          yield* appendBlock(ctx, block, finalText.slice(block.text.length));
        }
        block.done = true;
        if (block.kind === "text") {
          const trimmed = block.text.trim();
          if (block.sessionId === ctx.rootSessionId) {
            if (trimmed && ctx.activeTurn && block.turnId === ctx.activeTurn.turnId) {
              ctx.activeTurn.finalText = trimmed;
            }
          } else {
            const child = ctx.children.get(block.sessionId);
            if (child && trimmed) child.lastText = trimmed;
          }
        }
        const summary = block.text.trim();
        block.text = "";
        yield* emit({
          type: "item.completed",
          ...(yield* eventBase(ctx, block.sessionId, block.turnId)),
          itemId: RuntimeItemId.make(block.itemId),
          payload:
            block.kind === "text"
              ? {
                  itemType: "assistant_message",
                  status: "completed",
                  ...(summary ? { detail: summary.slice(0, 4_000) } : {}),
                }
              : {
                  itemType: "reasoning",
                  status: "completed",
                  title: "Thinking",
                  ...(summary ? { data: { summary } } : {}),
                },
        });
      });

    const toolStarted = (ctx: SessionContext, sessionId: string, callId: string, name: string) =>
      Effect.gen(function* () {
        if (ctx.tools.has(callId)) return ctx.tools.get(callId)!;
        const identity = identifyOpenCodeTool(name, mcpServerCache.get(ctx.directory)?.value ?? []);
        const tool: ToolCall = {
          callId,
          sessionId,
          name,
          identity,
          turnId: turnIdFor(ctx, sessionId),
          input: undefined,
          done: false,
        };
        ctx.tools.set(callId, tool);
        yield* emit({
          type: "item.started",
          ...(yield* eventBase(ctx, sessionId, tool.turnId)),
          itemId: RuntimeItemId.make(callId),
          payload: {
            itemType: identity.itemType,
            status: "inProgress",
            title: identity.title,
            data:
              identity.kind === "subagent"
                ? subagentItemData(ctx, tool, "inProgress")
                : openCodeToolData({
                    name,
                    identity,
                    directory: ctx.directory,
                    toolInput: undefined,
                  }),
          },
        });
        return tool;
      });

    /** Codex's collab item shape, which the Agents panel builds its rows from. */
    const subagentItemData = (
      ctx: SessionContext,
      tool: ToolCall,
      status: "inProgress" | "completed" | "failed",
      result?: string,
    ) => {
      const child = [...ctx.children.values()].find(
        (candidate) => candidate.callId === tool.callId,
      );
      const input = isRecord(tool.input) ? tool.input : {};
      return {
        toolName: tool.name,
        ...(tool.input !== undefined ? { input: tool.input } : {}),
        item: {
          id: tool.callId,
          type: "collabAgentToolCall",
          tool: "spawnAgent",
          status,
          senderThreadId: tool.sessionId,
          receiverThreadIds: child ? [child.sessionId] : [],
          ...(typeof input.prompt === "string" ? { prompt: input.prompt } : {}),
          ...(typeof input.agent === "string" ? { agentRole: input.agent } : {}),
          ...(typeof input.model === "string" ? { model: input.model } : {}),
          agentsStates: child
            ? {
                [child.sessionId]: { status: child.status, ...(result ? { message: result } : {}) },
              }
            : {},
        },
      };
    };

    const toolUpdated = (ctx: SessionContext, tool: ToolCall) =>
      Effect.gen(function* () {
        const detail = openCodeToolDetail(tool.identity, tool.input);
        yield* emit({
          type: "item.updated",
          ...(yield* eventBase(ctx, tool.sessionId, tool.turnId)),
          itemId: RuntimeItemId.make(tool.callId),
          payload: {
            itemType: tool.identity.itemType,
            status: "inProgress",
            title: tool.identity.title,
            ...(detail ? { detail } : {}),
            data:
              tool.identity.kind === "subagent"
                ? subagentItemData(ctx, tool, "inProgress")
                : openCodeToolData({
                    name: tool.name,
                    identity: tool.identity,
                    directory: ctx.directory,
                    toolInput: tool.input,
                  }),
          },
        });
      });

    const toolFinished = (
      ctx: SessionContext,
      tool: ToolCall,
      outcome: {
        readonly failed: boolean;
        readonly declined?: boolean;
        readonly content?: ReadonlyArray<unknown>;
        readonly metadata?: unknown;
        readonly error?: string;
      },
    ) =>
      Effect.gen(function* () {
        if (tool.done) return;
        tool.done = true;
        delete tool.livePeerCall;
        // OpenCode calls a command that ran a success, however it exited.
        const failed =
          outcome.failed ||
          (tool.identity.kind === "shell" &&
            isRecord(outcome.metadata) &&
            typeof outcome.metadata.exit === "number" &&
            outcome.metadata.exit !== 0);
        if (
          !failed &&
          tool.sessionId === ctx.rootSessionId &&
          tool.identity.kind === "edit" &&
          ctx.activeTurn?.plan &&
          tool.turnId === ctx.activeTurn.turnId
        ) {
          const planPath = extractPlanFilePath(ctx.directory, tool.input, outcome.metadata);
          if (planPath) ctx.activeTurn.planFilePath = planPath;
        }
        const base = yield* eventBase(ctx, tool.sessionId, tool.turnId);
        if (tool.identity.kind === "shell") {
          const output = openCodeCommandOutput(outcome.content) || outcome.error || "";
          if (output) {
            yield* emit({
              type: "content.delta",
              ...base,
              itemId: RuntimeItemId.make(tool.callId),
              payload: { streamKind: "command_output", delta: output },
            });
          }
        }
        const mcpApp = failed
          ? undefined
          : openCodeMcpAppCall(tool.name, tool.input, outcome.metadata);
        const identity = mcpApp ? openCodeMcpIdentity(mcpApp) : tool.identity;
        const detail = openCodeToolDetail(identity, tool.input);
        // A subagent that works on in the background answers its call at once,
        // with instructions for the model. Its report comes when it ends.
        const report =
          isRecord(outcome.metadata) && outcome.metadata.status === "running"
            ? undefined
            : openCodeSubagentReport(openCodeToolOutputText(outcome.content));
        yield* emit({
          type: "item.completed",
          ...(yield* eventBase(ctx, tool.sessionId, tool.turnId)),
          itemId: RuntimeItemId.make(tool.callId),
          payload: {
            itemType: identity.itemType,
            ...(mcpApp ? { mcpApp } : {}),
            status: outcome.declined ? "declined" : failed ? "failed" : "completed",
            title: identity.title,
            ...(detail ? { detail } : {}),
            data:
              tool.identity.kind === "subagent"
                ? subagentItemData(ctx, tool, failed ? "failed" : "completed", report)
                : {
                    ...openCodeToolData({
                      name: tool.name,
                      identity,
                      directory: ctx.directory,
                      toolInput: tool.input,
                      metadata: outcome.metadata,
                      ...(outcome.content !== undefined ? { content: outcome.content } : {}),
                      failed,
                      final: true,
                    }),
                    ...(tool.sessionId !== ctx.rootSessionId
                      ? { sourceAgentThreadId: tool.sessionId }
                      : {}),
                    ...(outcome.error ? { error: outcome.error } : {}),
                  },
          },
        });
        ctx.approvalPreviews.delete(tool.callId);
        if (tool.identity.kind !== "subagent" && tool.identity.kind !== "shell") {
          tool.input = undefined;
        }
      });

    const closeTools = (ctx: SessionContext, sessionId: string, failed: boolean) =>
      Effect.forEach(
        [...ctx.tools.values()].filter((tool) => tool.sessionId === sessionId && !tool.done),
        (tool) => toolFinished(ctx, tool, { failed }),
        { discard: true },
      );

    // ── Approvals and questions ──────────────────────────────────────────

    const resolveApproval = (
      ctx: SessionContext,
      requestId: ApprovalRequestId,
      decision: ProviderApprovalDecision,
    ) =>
      Effect.gen(function* () {
        const pending = ctx.approvals.get(requestId);
        if (!pending) return;
        ctx.approvals.delete(requestId);
        ctx.approvalIds.delete(pending.permission.id);
        yield* emit({
          type: "request.resolved",
          ...(yield* eventBase(ctx, pending.permission.sessionID, pending.turnId)),
          requestId: RuntimeRequestId.make(requestId),
          payload: { requestType: pending.requestType, decision },
        });
      });

    const resolveQuestion = (
      ctx: SessionContext,
      requestId: ApprovalRequestId,
      answers: ProviderUserInputAnswers,
    ) =>
      Effect.gen(function* () {
        const pending = ctx.questions.get(requestId);
        if (!pending) return;
        ctx.questions.delete(requestId);
        ctx.questionIds.delete(pending.form.id);
        yield* emit({
          type: "user-input.resolved",
          ...(yield* eventBase(ctx, pending.form.sessionID, pending.turnId)),
          requestId: RuntimeRequestId.make(requestId),
          payload: { answers },
        });
      });

    /** OpenCode drops a session's pending requests silently when its execution ends. */
    const dropPendingRequests = (ctx: SessionContext, sessionId: string | undefined) =>
      Effect.gen(function* () {
        if (sessionId === undefined) {
          ctx.inFlightAutoApprovals.clear();
          ctx.inFlightFormCancels.clear();
        } else {
          for (const [permissionId, ownerSessionId] of ctx.inFlightAutoApprovals) {
            if (ownerSessionId === sessionId) ctx.inFlightAutoApprovals.delete(permissionId);
          }
          for (const [formId, ownerSessionId] of ctx.inFlightFormCancels) {
            if (ownerSessionId === sessionId) ctx.inFlightFormCancels.delete(formId);
          }
        }
        // Resolving deletes from these maps; walk a copy.
        for (const [requestId, pending] of Array.from(ctx.approvals)) {
          if (sessionId === undefined || pending.permission.sessionID === sessionId) {
            yield* resolveApproval(ctx, requestId, "cancel");
          }
        }
        for (const [requestId, pending] of Array.from(ctx.questions)) {
          if (sessionId === undefined || pending.form.sessionID === sessionId) {
            yield* resolveQuestion(ctx, requestId, {});
          }
        }
      });

    const replyPermission = (
      ctx: SessionContext,
      permission: OpenCodePermissionRequest,
      decision: "once" | "reject",
      message?: string,
    ) =>
      runOpenCode("permission.reply", (signal) =>
        ctx.client.permission.reply(
          {
            sessionID: permission.sessionID,
            requestID: permission.id,
            decision,
            ...(message ? { message } : {}),
          },
          { signal },
        ),
      );

    const showApprovalCard = (ctx: SessionContext, permission: OpenCodePermissionRequest) =>
      Effect.gen(function* () {
        if (ctx.stopped || ctx.approvalIds.has(permission.id)) return;
        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
        const requestType = requestTypeForAction(permission.action);
        const turnId = turnIdFor(ctx, permission.sessionID);
        ctx.approvals.set(requestId, { permission, requestType, turnId });
        ctx.approvalIds.set(permission.id, requestId);
        const resources = permission.resources.join("\n").trim();
        const shell = openCodeShellInput(ctx, permission);
        const command = typeof shell?.command === "string" ? shell.command.trim() : "";
        const isShell = permission.action === "shell";
        const isOutsideFolder = permission.action === "external_directory";
        const detail =
          isShell && command
            ? command
            : // OpenCode asks for every folder when it can't tell which a command needs.
              isOutsideFolder && resources === "*"
              ? "Any folder"
              : resources;
        const workdir =
          typeof shell?.workdir === "string"
            ? NodePath.resolve(ctx.directory, shell.workdir)
            : ctx.directory;
        const notes = [
          ...(workdir !== ctx.directory ? [`Runs in ${workdir}`] : []),
          // Wider than the command shown (`npm *` for `npm test`).
          ...(isShell && permission.save?.length
            ? [`"Always allow this session" covers ${permission.save.join(", ")}`]
            : []),
        ];
        yield* emit({
          type: "request.opened",
          ...(yield* eventBase(ctx, permission.sessionID, turnId)),
          ...(permission.source?.id ? { itemId: RuntimeItemId.make(permission.source.id) } : {}),
          requestId: RuntimeRequestId.make(requestId),
          payload: {
            requestType,
            ...(detail ? { detail } : {}),
            ...(isOutsideFolder ? { title: "Wants to use a folder outside the project" } : {}),
            ...(isOutsideFolder && command ? { reason: `Needed to run ${command}` } : {}),
            ...(notes.length > 0 ? { description: notes.join(". ") } : {}),
            args: {
              action: permission.action,
              resources: permission.resources,
              ...(requestType === "dynamic_tool_call" ? { toolName: permission.action } : {}),
              ...(isShell ? { command: detail } : {}),
            },
          },
          raw: { source: "opencode.sdk.event", method: "permission.asked", payload: permission },
        });
      });

    /**
     * Whether OpenCode on Windows runs commands in PowerShell, and not in Git
     * Bash or cmd, which read the same words another way. It takes the shell its
     * config names, then the one in SHELL, then the first it finds, and skips one
     * that isn't there. So all of these have to be PowerShell.
     */
    const runsPowerShell = (ctx: SessionContext) =>
      Effect.all(
        [
          runOpenCode("config.shells", (signal) => ctx.client.config.shells({ signal })),
          runOpenCode("config.get", (signal) =>
            ctx.client.config.get({ location: { directory: ctx.directory } }, { signal }),
          ),
        ],
        { concurrency: 2 },
      ).pipe(
        Effect.map(([shells, configs]) => {
          const found = shells[0]?.path;
          const named = [
            ...configs.map((config) =>
              config.type === "document" ? config.info.shell : undefined,
            ),
            // Windows ignores the case of a variable's name.
            ...Object.entries(options.environment ?? process.env)
              .filter(([name]) => name.toUpperCase() === "SHELL")
              .map(([, shell]) => shell),
          ].filter((shell) => shell !== undefined && shell !== "");
          return found !== undefined && [found, ...named].every((shell) => isPowerShell(shell!));
        }),
        Effect.timeout(Duration.seconds(2)),
        Effect.orElseSucceed(() => false),
      );

    /**
     * Auto-accept edits: whether a shell ask is for a command that only looks
     * around the project, which needs no click. The user's own OpenCode rules
     * still count: a command, search or file they want to be asked about asks.
     */
    const onlyLooksAround = (ctx: SessionContext, permission: OpenCodePermissionRequest) =>
      Effect.gen(function* () {
        if (ctx.runtimeMode !== "auto-accept-edits" && ctx.runtimeMode !== "auto") return false;
        // The files of a server elsewhere can't be checked from here.
        if (ctx.external) return false;
        const call = openCodeShellCall(ctx, permission);
        const command =
          call &&
          (platform === "win32"
            ? parseReadOnlyPowerShellCommand(call.command)
            : parseReadOnlyShellCommand(call.command));
        if (!command) return false;
        if (platform === "win32" && !(yield* runsPowerShell(ctx))) return false;

        const agentId =
          permission.sessionID === ctx.rootSessionId
            ? ctx.agent
            : ctx.children.get(permission.sessionID)?.agent;
        const agents = yield* loadAgents(ctx.client, ctx.directory, ctx.generation).pipe(
          Effect.timeout(Duration.seconds(2)),
          Effect.orElseSucceed((): ReadonlyArray<AgentInfo> => []),
        );
        const rules = agents.find((agent) => agent.id === agentId)?.rules;
        if (!rules || permission.resources.length === 0) return false;
        const allows = (action: string, resource: string) =>
          openCodeRuleEffect(rules, action, resource) === "allow";
        if (!permission.resources.every((resource) => allows("shell", resource))) return false;
        if (!command.searches.every((text) => allows("grep", text))) return false;
        // The user's own options for ripgrep or grep could reach other files or run a program.
        const environment = options.environment ?? process.env;
        if (command.optionVariables.some((name) => environment[name])) return false;

        // An agent that may change git's config could have git run anything. In a
        // worktree, .git is a file that says where that config is. A session
        // whose rules are being replaced has none here, and may.
        const gitConfigEditable = Array.from(ctx.rulesLocks.keys()).some((sessionId) => {
          const sessionRules = ctx.rules.get(sessionId);
          return (
            sessionRules === undefined ||
            [".git", ".git/config", ".git/config.worktree"].some(
              (path) => openCodeRuleEffect(sessionRules, "edit", path) === "allow",
            )
          );
        });
        if (command.usesGit && gitConfigEditable) return false;

        const paths = yield* Effect.promise(() =>
          resolveReadOnlyShellPaths({
            root: ctx.directory,
            cwd: NodePath.resolve(ctx.directory, call.workdir ?? "."),
            folder: command.folder,
            words: command.paths,
            usesGit: command.usesGit,
          }),
        );
        return (
          paths !== null &&
          command.reads.every((word) => paths.get(word)?.every((path) => allows("read", path)))
        );
      });

    const openApproval = (ctx: SessionContext, permission: OpenCodePermissionRequest) =>
      Effect.gen(function* () {
        if (ctx.approvalIds.has(permission.id) || ctx.inFlightAutoApprovals.has(permission.id)) {
          return;
        }
        const callId = permission.source?.id;
        if (callId && isRecord(permission.metadata) && Array.isArray(permission.metadata.files)) {
          ctx.approvalPreviews.set(callId, permission.metadata);
        }
        let uninspectableRestrictedShell = false;
        if (permission.action === "shell") {
          const command = permission.resources.join("\n").trim();
          if (command.length > 0) {
            const gitVerdict = yield* agentGitGuardLookup.checkCommand({
              sessionKey: ctx.threadId,
              command,
            });
            const deviceVerdict =
              gitVerdict.allowed && ctx.localToolServers && ctx.deviceTools
                ? yield* agentDeviceGuardLookup.checkCommand({
                    sessionKey: ctx.threadId,
                    command,
                    deviceToolsAttached: true,
                    deviceOpenToolName: `${openCodeDeviceServerName(ctx.toolKey)}_device_open`,
                    provider: "opencode",
                    recordRedirect: false,
                    toolDirectory: ctx.directory,
                  })
                : undefined;
            const rejectReason = !gitVerdict.allowed
              ? gitVerdict.reason
              : deviceVerdict && !deviceVerdict.allowed
                ? deviceVerdict.reason
                : undefined;
            if (rejectReason !== undefined) {
              ctx.inFlightAutoApprovals.set(permission.id, permission.sessionID);
              yield* replyPermission(ctx, permission, "reject", rejectReason).pipe(
                Effect.retry({ times: 2 }),
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (deviceVerdict && !deviceVerdict.allowed) {
                      agentDeviceGuardLookup.recordRedirect({
                        kind: deviceVerdict.kind,
                        provider: "opencode",
                      });
                    }
                  }),
                ),
                Effect.catch((error) =>
                  Effect.logWarning("OpenCode shell guard reject failed", { error }),
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    ctx.inFlightAutoApprovals.delete(permission.id);
                  }),
                ),
                Effect.forkIn(ctx.scope, { startImmediately: true }),
              );
              return;
            }
          } else {
            uninspectableRestrictedShell = yield* agentGitGuardLookup.hasAnyRestriction(
              ctx.threadId,
            );
          }
        }
        // Full access approves whatever OpenCode would ask; the user's own
        // denies never reach here, so they still hold. Fork the HTTP reply off
        // the session's event loop so streaming deltas don't stall behind it.
        if (
          !uninspectableRestrictedShell &&
          (ctx.runtimeMode === "full-access" || (yield* onlyLooksAround(ctx, permission)))
        ) {
          ctx.inFlightAutoApprovals.set(permission.id, permission.sessionID);
          yield* replyPermission(ctx, permission, "once").pipe(
            Effect.retry({ times: 1 }),
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("OpenCode auto-approval failed; asking the user", { error }).pipe(
                Effect.as(false),
              ),
            ),
            Effect.flatMap((approved) => {
              // On success, clear the in-flight entry right away. On failure,
              // keep it until `ShowApprovalCard` executes on `ctx.eventQueue` so
              // an earlier `permission.replied` or turn end cancels the fallback.
              if (approved) {
                ctx.inFlightAutoApprovals.delete(permission.id);
                return Effect.void;
              }
              if (!ctx.inFlightAutoApprovals.has(permission.id) || ctx.stopped) {
                return Effect.void;
              }
              return Queue.offer(ctx.eventQueue, {
                _tag: "ShowApprovalCard",
                permission,
              }).pipe(Effect.asVoid);
            }),
            Effect.forkIn(ctx.scope, { startImmediately: true }),
          );
          return;
        }
        yield* showApprovalCard(ctx, permission);
      });

    const openQuestion = (ctx: SessionContext, form: OpenCodeForm) =>
      Effect.gen(function* () {
        if (ctx.questionIds.has(form.id) || ctx.inFlightFormCancels.has(form.id)) return;
        if (!isOpenCodeQuestionForm(form)) {
          ctx.inFlightFormCancels.set(form.id, form.sessionID);
          yield* runOpenCode("form.cancel", (signal) =>
            ctx.client.session.form.cancel(
              { sessionID: form.sessionID, formID: form.id, message: UNSUPPORTED_FORM_MESSAGE },
              { signal },
            ),
          ).pipe(
            Effect.retry({ times: 1 }),
            // A form nobody can answer or dismiss would hold the run forever.
            // Skip interrupting if the form already resolved or the turn ended.
            Effect.catch(() =>
              ctx.stopped || !ctx.inFlightFormCancels.has(form.id)
                ? Effect.void
                : runOpenCode("session.interrupt", (signal) =>
                    ctx.client.session.interrupt({ sessionID: form.sessionID }, { signal }),
                  ).pipe(Effect.ignore),
            ),
            Effect.ensuring(Effect.sync(() => ctx.inFlightFormCancels.delete(form.id))),
            Effect.forkIn(ctx.scope, { startImmediately: true }),
          );
          return;
        }
        const requestId = ApprovalRequestId.make(yield* randomUUIDv4);
        const turnId = turnIdFor(ctx, form.sessionID);
        ctx.questions.set(requestId, { form, turnId });
        ctx.questionIds.set(form.id, requestId);
        yield* emit({
          type: "user-input.requested",
          ...(yield* eventBase(ctx, form.sessionID, turnId)),
          requestId: RuntimeRequestId.make(requestId),
          payload: { questions: openCodeFormQuestions(form) },
          raw: { source: "opencode.sdk.event", method: "form.created", payload: form },
        });
      });

    // ── Background tasks ────────────────────────────────────────────────

    const publishBackgroundTasks = (ctx: SessionContext) =>
      Effect.gen(function* () {
        const shellTasks = [...ctx.backgroundShells.entries()].map(([shellId, shell]) => ({
          taskId: RuntimeTaskId.make(shellId),
          taskType: "local_bash",
          kind: "command" as const,
          toolUseId: shell.callId,
          stoppable: true,
          ...(shell.description ? { description: shell.description } : {}),
          ...(ctx.releasedBackgroundShells.has(shellId) ? { awaited: false } : {}),
        }));
        const agentTasks = [...ctx.children.values()]
          .filter((child) => child.background && child.status === "running")
          .map((child) => ({
            taskId: RuntimeTaskId.make(child.sessionId),
            taskType: "local_agent",
            kind: "agent" as const,
            stoppable: true,
            ...(child.callId ? { toolUseId: child.callId } : {}),
            ...(child.title ? { description: child.title } : {}),
          }));
        const renderTasks = [...ctx.renderJobs].map(([jobId, render]) => ({
          taskId: RuntimeTaskId.make(jobId),
          taskType: render.taskType,
          kind: "other" as const,
          stoppable: true,
          description: render.description,
        }));
        yield* emit({
          type: "task.snapshot.updated",
          ...(yield* eventBase(ctx, ctx.rootSessionId, ctx.activeTurn?.turnId)),
          payload: {
            tasks: [...shellTasks, ...agentTasks, ...renderTasks],
          },
        });
      });

    /** The user moved on: shells left running on purpose are not awaited. */
    const releaseBackgroundShells = (ctx: SessionContext, release: CommandRelease) =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        let released = false;
        for (const [shellId, shell] of ctx.backgroundShells) {
          if (
            !ctx.releasedBackgroundShells.has(shellId) &&
            releasesCommand(release, shell.sinceMs, nowMs)
          ) {
            ctx.releasedBackgroundShells.add(shellId);
            released = true;
          }
        }
        if (released) {
          yield* publishBackgroundTasks(ctx);
        }
      });

    /** Ends a render's task, once. */
    const renderEnded = (
      ctx: SessionContext,
      jobId: string,
      status: "completed" | "failed" | "stopped",
    ) =>
      Effect.gen(function* () {
        const render = ctx.renderJobs.get(jobId);
        ctx.endedRenders.add(jobId);
        if (!render) return;
        ctx.renderJobs.delete(jobId);
        yield* emit({
          type: "task.completed",
          ...(yield* eventBase(ctx, ctx.rootSessionId, undefined)),
          payload: {
            taskId: RuntimeTaskId.make(jobId),
            taskType: render.taskType,
            pendingCountManagedBySnapshot: true,
            status,
          },
        } as ProviderRuntimeEvent);
        yield* publishBackgroundTasks(ctx);
      });

    const jobUpdated = (ctx: SessionContext, job: OpenCodeJob) =>
      Effect.gen(function* () {
        const render = openCodeRender(job);
        if (!render) return;
        if (job.status !== "running") {
          yield* renderEnded(ctx, job.id, openCodeJobEnd(job.status));
          return;
        }
        if (ctx.renderJobs.has(job.id) || ctx.endedRenders.has(job.id)) return;
        ctx.renderJobs.set(job.id, render);
        yield* emit({
          type: "task.started",
          ...(yield* eventBase(ctx, ctx.rootSessionId, ctx.activeTurn?.turnId)),
          payload: {
            taskId: RuntimeTaskId.make(job.id),
            taskType: render.taskType,
            description: render.description,
            isBackgrounded: true,
            pendingCountManagedBySnapshot: true,
            stoppable: true,
          },
        } as ProviderRuntimeEvent);
        yield* publishBackgroundTasks(ctx);
      });

    // ── Turns ────────────────────────────────────────────────────────────

    /** Cancels any in-flight `session.generate` suggestion because the thread moved on. */
    const dropSuggestion = (ctx: SessionContext) =>
      Effect.suspend(() => {
        ctx.suggestionGeneration += 1;
        ctx.suggestionTurnId = undefined;
        const fiber = ctx.suggestionFiber;
        ctx.suggestionFiber = undefined;
        return fiber ? Fiber.interrupt(fiber).pipe(Effect.asVoid) : Effect.void;
      });

    /**
     * Generates the user's likely next message in the background using
     * OpenCode's `session.generate` endpoint, which reuses the live session's
     * cached prompt prefix without mutating conversation history.
     */
    const startSuggestion = (
      ctx: SessionContext,
      promptSuggestions: NonNullable<OpenCodeAdapterOptions["promptSuggestions"]>,
      input: {
        readonly turnId: TurnId;
        readonly model: string | undefined;
        readonly ready: Effect.Effect<boolean>;
        readonly completedEventId: EventId;
      },
    ) =>
      Effect.gen(function* () {
        yield* dropSuggestion(ctx);
        if (
          ctx.stopped ||
          !ctx.promptSuggestionsSupported ||
          ctx.activeTurn !== undefined ||
          typeof ctx.client.session?.generate !== "function"
        ) {
          return;
        }
        const generation = ctx.suggestionGeneration;
        ctx.suggestionTurnId = input.turnId;
        const fiber = yield* Effect.gen(function* () {
          if (!(yield* promptSuggestions.shouldSuggest(input.model)) || !(yield* input.ready))
            return;
          if (
            ctx.stopped ||
            ctx.suggestionGeneration !== generation ||
            ctx.activeTurn !== undefined
          ) {
            return;
          }
          const suggestionConsent = Option.isSome(tokenTelemetry)
            ? tokenTelemetry.value.captureConsent()
            : null;
          const generated = yield* runOpenCode(
            "session.generate",
            (signal) =>
              ctx.client.session.generate(
                { sessionID: ctx.rootSessionId, prompt: OPENCODE_SUGGESTION_PROMPT },
                { signal },
              ),
            { timeoutMs: OPENCODE_SUGGESTION_TIMEOUT_MS },
          );
          if (generated?.tokens) {
            recordOpenCodeTokens(
              ctx,
              ctx.rootSessionId,
              generated.tokens,
              input.model,
              suggestionConsent,
            );
          }
          const suggestion = openCodeSuggestionFromGenerate(generated?.text);
          yield* Effect.annotateCurrentSpan({
            "opencode.suggestion.kept": suggestion !== undefined,
            "opencode.suggestion.input_tokens": generated?.tokens?.input ?? -1,
            "opencode.suggestion.cached_input_tokens": generated?.tokens?.cache?.read ?? -1,
            "opencode.suggestion.cache_write_tokens": generated?.tokens?.cache?.write ?? -1,
            "opencode.suggestion.output_tokens": generated?.tokens?.output ?? -1,
            "opencode.suggestion.reasoning_tokens": generated?.tokens?.reasoning ?? -1,
            "opencode.suggestion.cost_usd": generated?.cost ?? -1,
          });
          if (
            suggestion === undefined ||
            ctx.stopped ||
            ctx.suggestionGeneration !== generation ||
            ctx.activeTurn !== undefined ||
            !(yield* promptSuggestions.shouldSuggest(input.model))
          ) {
            return;
          }
          if (
            ctx.stopped ||
            ctx.suggestionGeneration !== generation ||
            ctx.activeTurn !== undefined
          ) {
            return;
          }
          yield* emit({
            type: "turn.prompt-suggestion.updated",
            eventId: EventId.make(`${input.completedEventId}:prompt-suggestion`),
            provider: PROVIDER,
            createdAt: yield* nowIso,
            threadId: ctx.threadId,
            turnId: input.turnId,
            payload: { suggestion },
          });
        }).pipe(
          Effect.withSpan("OpenCodeAdapter.suggestNextMessage"),
          Effect.catchCause((cause) =>
            Effect.logDebug("OpenCode made no prompt suggestion", {
              threadId: ctx.threadId,
              cause,
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (ctx.suggestionGeneration === generation) {
                ctx.suggestionTurnId = undefined;
                ctx.suggestionFiber = undefined;
              }
            }),
          ),
          Effect.forkIn(ctx.scope),
        );
        if (ctx.suggestionGeneration === generation) {
          ctx.suggestionFiber = fiber;
        }
      });

    const finishTurn = (ctx: SessionContext, turn: ActiveTurn, terminal: Terminal) =>
      Effect.gen(function* () {
        if (ctx.activeTurn !== turn) return;
        const heldFiber = turn.heldEndFiber;
        turn.heldEndFiber = undefined;
        if (heldFiber) yield* Fiber.interrupt(heldFiber);
        const stopFiber = turn.stopCheckFiber;
        turn.stopCheckFiber = undefined;
        if (stopFiber) yield* Fiber.interrupt(stopFiber);
        yield* closeBlocks(ctx, ctx.rootSessionId);
        yield* closeTools(ctx, ctx.rootSessionId, terminal.kind !== "succeeded");
        yield* dropPendingRequests(ctx, ctx.rootSessionId);
        // Retain the just-finished turn's tombstones so queued stream frames
        // arriving after a reconnect resync still deduplicate and attach
        // background shells, while capping older finished turns' tombstones.
        const MAX_RETAINED_DONE_BLOCKS = 256;
        const MAX_RETAINED_DONE_TOOLS = 256;
        const evictableBlocks: Array<string> = [];
        for (const [key, block] of ctx.blocks) {
          if (block.sessionId === ctx.rootSessionId && block.done && block.turnId !== turn.turnId) {
            evictableBlocks.push(key);
          }
        }
        const blocksToDrop = evictableBlocks.length - MAX_RETAINED_DONE_BLOCKS;
        for (let index = 0; index < blocksToDrop; index += 1) {
          ctx.blocks.delete(evictableBlocks[index]!);
        }
        const activeShellCallIds = new Set(
          [...ctx.backgroundShells.values()].map((shell) => shell.callId),
        );
        const evictableTools: Array<string> = [];
        for (const [callId, tool] of ctx.tools) {
          if (tool.sessionId === ctx.rootSessionId && tool.done) {
            ctx.approvalPreviews.delete(callId);
            if (
              tool.turnId !== turn.turnId &&
              tool.identity.kind !== "subagent" &&
              !activeShellCallIds.has(callId)
            ) {
              evictableTools.push(callId);
            }
          }
        }
        const toolsToDrop = evictableTools.length - MAX_RETAINED_DONE_TOOLS;
        if (toolsToDrop > 0) {
          const prunedCallIds = new Set<string>();
          for (let index = 0; index < toolsToDrop; index += 1) {
            const callId = evictableTools[index]!;
            ctx.tools.delete(callId);
            prunedCallIds.add(callId);
          }
          for (const [shellId, callId] of ctx.shellCalls) {
            if (prunedCallIds.has(callId) && !ctx.backgroundShells.has(shellId)) {
              ctx.shellCalls.delete(shellId);
            }
          }
        }
        // Perform any async lookups (plan file read, usage limit lookup) while
        // `ctx.activeTurn` still holds `turn`, so a concurrent `sendTurn` waits
        // on `turn.done` and can never start a new turn before terminal events
        // and `runtime.error` are emitted in order.
        const stopped =
          turn.stopRequested || (terminal.kind === "interrupted" && terminal.reason === "user");
        const failureCategory =
          terminal.kind === "failed" ? openCodeFailureCategory(terminal.type) : undefined;
        const failedErrorMessage =
          terminal.kind === "failed"
            ? failureMessage(terminal)
            : terminal.kind === "interrupted" && !stopped && terminal.reason !== "superseded"
              ? terminal.reason === "inactivity"
                ? "OpenCode stopped the run after an hour without activity."
                : "OpenCode stopped the run before it finished."
              : undefined;

        let planMarkdown = "";
        if (turn.plan && terminal.kind === "succeeded") {
          const resolvedPlan = turn.planFilePath
            ? resolveProjectPlanFilePath(ctx.directory, turn.planFilePath)
            : undefined;
          let planFromFile = "";
          if (resolvedPlan) {
            if (typeof ctx.client.file?.read === "function") {
              planFromFile = yield* runOpenCode(
                "file.read",
                (signal) =>
                  ctx.client.file.read(
                    { location: { directory: ctx.directory }, path: resolvedPlan.relative },
                    { signal },
                  ),
                { timeoutMs: COMMAND_OUTPUT_TIMEOUT_MS },
              ).pipe(
                Effect.map((bytes) => new TextDecoder().decode(bytes).trim()),
                Effect.orElseSucceed(() => ""),
              );
            }
            if (!planFromFile && !ctx.external) {
              planFromFile = yield* fileSystem.readFileString(resolvedPlan.absolute).pipe(
                Effect.map((content) => content.trim()),
                Effect.orElseSucceed(() => ""),
              );
            }
          }
          planMarkdown = planFromFile || turn.finalText.trim();
        }
        const usageLimit: RuntimeUsageLimit | undefined =
          terminal.kind === "failed" && terminal.type === "provider.free-limit"
            ? { free: true }
            : failureCategory === "rate_limit" && options.readUsageLimit
              ? yield* options.readUsageLimit.pipe(Effect.orElseSucceed(() => undefined))
              : undefined;

        if (ctx.stopped || ctx.activeTurn !== turn) return;
        ctx.activeTurn = undefined;
        ctx.turns.push({ id: turn.turnId, promptId: turn.promptId });
        const { activeTurnId: _active, ...session } = ctx.session;
        ctx.session = { ...session, status: "ready", updatedAt: yield* nowIso };
        if (planMarkdown.length > 0) {
          yield* emit({
            type: "turn.proposed.completed",
            ...(yield* eventBase(ctx, ctx.rootSessionId, turn.turnId)),
            payload: { planMarkdown },
          });
        }
        const completedBase = yield* eventBase(ctx, ctx.rootSessionId, turn.turnId);
        yield* emit({
          type: "turn.completed",
          ...completedBase,
          payload:
            terminal.kind === "succeeded"
              ? { state: "completed" }
              : terminal.kind === "failed"
                ? {
                    state: "failed",
                    errorMessage: failedErrorMessage!,
                    ...withFailureCategory(failureCategory),
                    ...(usageLimit ? { usageLimit } : {}),
                  }
                : stopped || terminal.reason === "superseded"
                  ? { state: "interrupted", stopReason: terminal.reason ?? "user" }
                  : {
                      state: "failed",
                      stopReason: terminal.reason ?? null,
                      errorMessage: failedErrorMessage!,
                    },
        });
        if (failedErrorMessage !== undefined) {
          yield* emit({
            type: "runtime.error",
            ...(yield* eventBase(ctx, ctx.rootSessionId, undefined)),
            payload: {
              message: failedErrorMessage,
              class: failureCategory === "auth" ? "authentication_error" : "provider_error",
              ...withFailureCategory(failureCategory),
            },
          });
        }
        if (
          terminal.kind === "succeeded" &&
          turn.suggestNextMessage &&
          !turn.plan &&
          ctx.promptSuggestionsSupported &&
          options.promptSuggestions !== undefined
        ) {
          yield* startSuggestion(ctx, options.promptSuggestions, {
            turnId: turn.turnId,
            model: ctx.model ? openCodeModelSlug(ctx.model) : undefined,
            ready: turn.suggestionReady ?? Effect.succeed(true),
            completedEventId: completedBase.eventId,
          });
        }
        yield* Deferred.succeed(turn.done, undefined);
      });

    const beginTurn = (
      ctx: SessionContext,
      input: {
        readonly turnId: TurnId;
        readonly origin: ActiveTurn["origin"];
        readonly promptId?: string;
        readonly plan?: boolean;
        readonly suggestNextMessage?: boolean;
        readonly suggestionReady?: Effect.Effect<boolean> | undefined;
      },
    ) =>
      Effect.gen(function* () {
        yield* dropSuggestion(ctx);
        if (input.origin === "user") ctx.quietUntilTurn = false;
        const turn: ActiveTurn = {
          turnId: input.turnId,
          origin: input.origin,
          plan: input.plan ?? false,
          suggestNextMessage: input.suggestNextMessage === true,
          suggestionReady: input.suggestionReady,
          promptId: input.promptId,
          undelivered: new Set(input.promptId ? [input.promptId] : []),
          startedAt: Date.now(),
          finalText: "",
          planFilePath: undefined,
          executionStarted: false,
          stopRequested: false,
          heldEnd: undefined,
          holdToken: 0,
          heldEndFiber: undefined,
          stopCheckFiber: undefined,
          done: yield* Deferred.make<void>(),
        };
        ctx.activeTurn = turn;
        ctx.session = {
          ...ctx.session,
          status: "running",
          activeTurnId: turn.turnId,
          updatedAt: yield* nowIso,
        };
        yield* emit({
          type: "turn.started",
          ...(yield* eventBase(ctx, ctx.rootSessionId, turn.turnId)),
          payload: ctx.model ? { model: openCodeModelSlug(ctx.model) } : {},
        });
        return turn;
      });

    /**
     * Steered input OpenCode has not delivered yet makes it start another
     * execution; the turn stays open for it. If none comes, the turn ends
     * with the execution that did. Settlement runs on `ctx.eventQueue` so it
     * never races with live SSE handlers.
     */
    const holdTurnEnd = (ctx: SessionContext, turn: ActiveTurn, terminal: Terminal) =>
      Effect.gen(function* () {
        if (turn.heldEndFiber) {
          const previous = turn.heldEndFiber;
          turn.heldEndFiber = undefined;
          yield* Fiber.interrupt(previous);
        }
        turn.heldEnd = terminal;
        turn.holdToken += 1;
        const holdToken = turn.holdToken;
        turn.heldEndFiber = yield* Effect.gen(function* () {
          for (let attempt = 0; attempt < HELD_END_MAX_CHECKS; attempt += 1) {
            yield* Effect.sleep(HELD_END_GRACE);
            if (
              ctx.stopped ||
              ctx.activeTurn !== turn ||
              turn.holdToken !== holdToken ||
              !turn.heldEnd
            ) {
              return;
            }
            const inbox = yield* runOpenCode("session.inbox.list", (signal) =>
              ctx.client.session.inbox.list({ sessionID: ctx.rootSessionId }, { signal }),
            ).pipe(Effect.option);
            if (
              ctx.stopped ||
              ctx.activeTurn !== turn ||
              turn.holdToken !== holdToken ||
              !turn.heldEnd
            ) {
              return;
            }
            // A failed inbox check proves nothing: keep the turn held and retry
            // so a queued steer is not split into a separate turn.
            if (Option.isNone(inbox)) continue;
            const stillQueued = inbox.value.some((item) => turn.undelivered.has(item.id));
            if (!stillQueued) {
              yield* Queue.offer(ctx.eventQueue, {
                _tag: "FinishHeldTurn",
                turn,
                holdToken,
                terminal,
              });
              return;
            }
          }
        }).pipe(Effect.forkIn(ctx.scope));
      });

    const handleExecutionStarted = (ctx: SessionContext) =>
      Effect.gen(function* () {
        const turn = ctx.activeTurn;
        if (turn) {
          turn.executionStarted = true;
          if (turn.heldEnd) {
            turn.heldEnd = undefined;
            turn.holdToken += 1;
            const heldFiber = turn.heldEndFiber;
            turn.heldEndFiber = undefined;
            if (heldFiber) yield* Fiber.interrupt(heldFiber);
          }
          return;
        }
        if (ctx.silenceNextWake || ctx.quietUntilTurn || ctx.withdrawnReports.size > 0) {
          ctx.silenceNextWake = false;
          ctx.silencedExecution = true;
          yield* runOpenCode("session.interrupt", (signal) =>
            ctx.client.session.interrupt({ sessionID: ctx.rootSessionId }, { signal }),
          ).pipe(Effect.ignore, Effect.forkIn(ctx.scope, { startImmediately: true }));
          return;
        }
        // OpenCode woke the agent up by itself: a background subagent or
        // shell reported back. It is the agent's turn, as Claude's are.
        const wake = yield* beginTurn(ctx, {
          turnId: TurnId.make(`wake_${(yield* randomUUIDv4).replaceAll("-", "")}`),
          origin: "provider",
        });
        wake.executionStarted = true;
      });

    const handleExecutionEnded = (ctx: SessionContext, terminal: Terminal) =>
      Effect.gen(function* () {
        const turn = ctx.activeTurn;
        if (!turn) {
          ctx.silencedExecution = false;
          return;
        }
        if (!turn.stopRequested && terminal.kind !== "interrupted" && turn.undelivered.size > 0) {
          yield* holdTurnEnd(ctx, turn, terminal);
          return;
        }
        yield* finishTurn(ctx, turn, terminal);
      });

    // ── Subagents ────────────────────────────────────────────────────────

    const emitSubagentMetadata = (
      ctx: SessionContext,
      child: ChildAgent,
      payload: Record<string, unknown>,
    ) =>
      Effect.gen(function* () {
        yield* emit({
          type: "subagent.metadata.updated",
          ...(yield* eventBase(ctx, child.sessionId, child.turnId)),
          payload: {
            agentThreadId: child.sessionId,
            transcriptAgentId: child.sessionId,
            ...(child.parentSessionId !== ctx.rootSessionId
              ? { parentAgentThreadId: child.parentSessionId }
              : {}),
            ...payload,
          },
        } as ProviderRuntimeEvent);
      });

    /**
     * OpenCode creates a subagent's session without its parent's rules, so it
     * would neither ask for approval nor be kept to this thread's tools. Its
     * own agent's rules are layered the same way as the root's. OpenCode
     * starts the child at once, so this races its first step; the model's
     * first reply almost always loses. A child the rules could not reach is
     * stopped rather than left unsupervised. A child from before a restart
     * gets them when it works again: an older build may have left it others.
     */
    const superviseChild = (ctx: SessionContext, { sessionId }: { readonly sessionId: string }) =>
      Effect.gen(function* () {
        if (ctx.supervisedChildren.has(sessionId)) return;
        ctx.supervisedChildren.add(sessionId);
        yield* installRules(ctx, sessionId).pipe(
          Effect.catch((error) =>
            ctx.stopped
              ? Effect.void
              : Effect.logWarning("Could not apply rules to an OpenCode subagent; stopping it", {
                  error,
                }).pipe(
                  Effect.andThen(
                    runOpenCode("session.interrupt", (signal) =>
                      ctx.client.session.interrupt({ sessionID: sessionId }, { signal }),
                    ).pipe(Effect.ignore),
                  ),
                ),
          ),
          Effect.forkIn(ctx.scope, { startImmediately: true }),
        );
      });

    const childSpawned = (ctx: SessionContext, event: OpenCodeEventOf<"session.created">) =>
      Effect.gen(function* () {
        const sessionId = event.data.sessionID;
        if (ctx.children.has(sessionId)) return;
        const child: ChildAgent = {
          sessionId,
          parentSessionId: event.data.parentID!,
          turnId: ctx.activeTurn?.turnId,
          agent: event.data.agent,
          title: event.data.title,
          callId: undefined,
          background: false,
          status: "running",
          lastText: "",
        };
        ctx.children.set(sessionId, child);
        owners.set(sessionId, ctx);
        yield* superviseChild(ctx, child);
        yield* emitSubagentMetadata(ctx, child, {
          status: "running",
          ...(event.data.title ? { taskName: event.data.title } : {}),
          ...(event.data.agent ? { agentRole: event.data.agent } : {}),
          ...(event.data.model
            ? { model: openCodeModelSlug(event.data.model), modelSource: "provider" }
            : {}),
        });
      });

    /** Lists a child working in the background among the thread's background tasks. */
    const backgroundAgentStarted = (ctx: SessionContext, child: ChildAgent, description?: string) =>
      Effect.gen(function* () {
        if (!child.background || child.status !== "running" || !child.callId) return;
        const label = description ?? child.title;
        yield* emit({
          type: "task.started",
          ...(yield* eventBase(ctx, ctx.rootSessionId, child.turnId)),
          payload: {
            taskId: RuntimeTaskId.make(child.sessionId),
            taskType: "local_agent",
            toolUseId: child.callId,
            isBackgrounded: true,
            pendingCountManagedBySnapshot: true,
            ...(child.agent ? { subagentType: child.agent } : {}),
            ...(label ? { description: label } : {}),
            stoppable: true,
          },
        } as ProviderRuntimeEvent);
        yield* publishBackgroundTasks(ctx);
      });

    /** The parent's `subagent` call names the child once it has one. */
    const linkChild = (ctx: SessionContext, tool: ToolCall, childSessionId: string) =>
      Effect.gen(function* () {
        const child = ctx.children.get(childSessionId);
        if (!child || child.callId === tool.callId) return;
        const input = isRecord(tool.input) ? tool.input : {};
        // A `subagent` call may continue an existing child: it now works for
        // this call's turn, and the user has not stopped it. The call that
        // started it can also be read late, after a Stop, which still holds.
        const continued = child.callId !== undefined || child.turnId !== tool.turnId;
        child.callId = tool.callId;
        child.turnId = tool.turnId;
        yield* superviseChild(ctx, child);
        // A quick child can end before the first word of the call it belongs to.
        const ended = child.endedUnlinked === true;
        child.endedUnlinked = false;
        // A follow-up to a child still working in the background joins that run.
        child.background =
          input.background === true || (child.background && child.status === "running");
        if (!ended) child.status = "running";
        if (continued) ctx.stoppedChildren.delete(child.sessionId);
        yield* emitSubagentMetadata(ctx, child, {
          callId: tool.callId,
          status: child.status,
          ...(ended && child.lastText ? { resultBody: child.lastText } : {}),
          isBackgrounded: child.background,
          ...(typeof input.description === "string" ? { taskName: input.description } : {}),
          ...(typeof input.prompt === "string" ? { objective: input.prompt } : {}),
          ...(typeof input.model === "string"
            ? { model: input.model, modelSource: "explicit" }
            : {}),
        });
        yield* toolUpdated(ctx, tool);
        yield* backgroundAgentStarted(
          ctx,
          child,
          typeof input.description === "string" ? input.description : undefined,
        );
      });

    /**
     * A `subagent` call that succeeds with status "running" left its child
     * working in the background. Current OpenCode always does this and has no
     * `background` input. Progress cannot tell: OpenCode 2.0 reports "running"
     * there for a child its call waits for too.
     */
    const childBackgrounded = (ctx: SessionContext, tool: ToolCall, metadata: unknown) =>
      Effect.gen(function* () {
        if (tool.identity.kind !== "subagent" || !isRecord(metadata)) return;
        if (metadata.status !== "running" || typeof metadata.sessionID !== "string") return;
        yield* linkChild(ctx, tool, metadata.sessionID);
        const child = ctx.children.get(metadata.sessionID);
        if (!child || child.callId !== tool.callId || child.background) return;
        child.background = true;
        // A quick child can end before its call returns: its row is finished.
        if (child.status !== "running") return;
        yield* emitSubagentMetadata(ctx, child, {
          callId: tool.callId,
          status: child.status,
          isBackgrounded: true,
        });
        const input = isRecord(tool.input) ? tool.input : {};
        yield* backgroundAgentStarted(
          ctx,
          child,
          typeof input.description === "string" ? input.description : undefined,
        );
      });

    // One end per run, claimed before anything waits: the child's own end, a
    // resync and a Stop can each report it, and the first one is the end.
    // Every report still clears what the child left open, since a request
    // can arrive after a Stop already ended the run.
    const childEnded = (ctx: SessionContext, child: ChildAgent, terminal: Terminal) =>
      Effect.gen(function* () {
        const status: ChildAgent["status"] =
          terminal.kind === "succeeded"
            ? "completed"
            : terminal.kind === "failed"
              ? "failed"
              : "interrupted";
        const ending = child.status === "running";
        if (ending) {
          child.status = status;
          child.endedUnlinked = child.callId === undefined;
        }
        yield* closeBlocks(ctx, child.sessionId);
        yield* closeTools(ctx, child.sessionId, terminal.kind !== "succeeded");
        yield* dropPendingRequests(ctx, child.sessionId);
        if (!ending) return;
        yield* emitSubagentMetadata(ctx, child, {
          status,
          ...(child.lastText ? { resultBody: child.lastText } : {}),
        });
        if (child.background && child.callId) {
          yield* emit({
            type: "task.completed",
            ...(yield* eventBase(ctx, ctx.rootSessionId, child.turnId)),
            payload: {
              taskId: RuntimeTaskId.make(child.sessionId),
              taskType: "local_agent",
              toolUseId: child.callId,
              pendingCountManagedBySnapshot: true,
              status:
                status === "completed" ? "completed" : status === "failed" ? "failed" : "stopped",
            },
          } as ProviderRuntimeEvent);
          yield* publishBackgroundTasks(ctx);
        }
      });

    /**
     * Reports the context in use and what fills it. The turn's later events
     * wait for this one: a goal's budget counts each reading before the turn
     * ends.
     */
    const emitTokenUsage = (ctx: SessionContext, tokens: OpenCodeTokens) =>
      Effect.gen(function* () {
        const used = usedContextTokens(tokens);
        if (used <= 0) return;
        const context = ctx.contextBreakdown
          ? yield* runOpenCode("session.contextUsage", (signal) =>
              ctx.client.experimental.session.contextUsage(
                { sessionID: ctx.rootSessionId, topItems: 1 },
                { signal },
              ),
            ).pipe(Effect.timeout(CONTEXT_BREAKDOWN_TIMEOUT), Effect.option)
          : Option.none();
        // An older OpenCode has no breakdown to give, and a slow one would hold up every step.
        if (Option.isNone(context)) ctx.contextBreakdown = false;
        const contextCategories = Option.isSome(context)
          ? openCodeContextCategories(context.value, used)
          : undefined;
        const maxTokens =
          ctx.contextLimit || (Option.isSome(context) ? context.value.window.limit : 0);
        yield* emit({
          type: "thread.token-usage.updated",
          ...(yield* eventBase(ctx, ctx.rootSessionId, ctx.activeTurn?.turnId)),
          payload: {
            usage: {
              usedTokens: used,
              lastUsedTokens: spentTokens(tokens),
              lastInputTokens: Math.round(tokens.input),
              lastCachedInputTokens: Math.round(tokens.cache?.read ?? 0),
              lastOutputTokens: Math.round(tokens.output),
              ...(tokens.reasoning
                ? { lastReasoningOutputTokens: Math.round(tokens.reasoning) }
                : {}),
              ...(maxTokens > 0 ? { maxTokens } : {}),
              compactsAutomatically: true,
              ...(contextCategories ? { contextCategories } : {}),
            },
          },
        });
      });

    /**
     * Reports what a subagent's request cost, for a goal's budget. It names the
     * turn that started the subagent, through any subagents in between. The
     * context in use is the root's, so this reading leaves it out (zero).
     */
    const emitChildSpend = (ctx: SessionContext, sessionId: string, tokens: OpenCodeTokens) =>
      Effect.gen(function* () {
        const spent = spentTokens(tokens);
        let child = ctx.children.get(sessionId);
        if (!child || spent <= 0) return;
        const seen = new Set<string>();
        for (
          let parent = ctx.children.get(child.parentSessionId);
          parent && !seen.has(parent.sessionId);
          parent = ctx.children.get(parent.parentSessionId)
        ) {
          seen.add(parent.sessionId);
          child = parent;
        }
        yield* emit({
          type: "thread.token-usage.updated",
          ...(yield* eventBase(ctx, sessionId, child.turnId)),
          payload: { usage: { usedTokens: 0, lastUsedTokens: spent } },
        });
      });

    // ── Event routing ────────────────────────────────────────────────────

    const handleEvent = (ctx: SessionContext, event: OpenCodeEvent): Effect.Effect<void> =>
      Effect.gen(function* () {
        const sessionId = openCodeEventSessionId(event);
        const isRoot = sessionId === ctx.rootSessionId;
        yield* logNative(ctx, event);
        // Output of a run we are discarding never reaches the thread.
        if (
          isRoot &&
          ctx.silencedExecution &&
          !ctx.activeTurn &&
          !event.type.startsWith("session.execution.") &&
          !event.type.startsWith("session.inbox.")
        ) {
          return;
        }
        switch (event.type) {
          case "session.created":
            return;
          case "session.deleted":
            if (isRoot) {
              // Run outside `ctx.scope` so closing `ctx.scope` does not
              // interrupt the fiber before `runtime.error` and `session.exited`.
              yield* stopContext(ctx, "OpenCode deleted the session.").pipe(
                Effect.forkIn(adapterScope, { startImmediately: true }),
              );
            }
            return;
          case "session.inbox.delivered":
          case "session.inbox.cancelled": {
            ctx.withdrawnReports.delete(event.data.inboxID);
            const turn = ctx.activeTurn;
            if (!isRoot || !turn) return;
            turn.undelivered.delete(event.data.inboxID);
            if (
              turn.heldEnd &&
              turn.undelivered.size === 0 &&
              event.type === "session.inbox.cancelled"
            ) {
              yield* finishTurn(ctx, turn, turn.heldEnd);
            }
            return;
          }
          case "session.inbox.enqueued": {
            // A stopped subagent still reports back, and the report would
            // wake the agent the user just stopped. Withdraw it.
            const payload = isRecord(event.data.item.payload) ? event.data.item.payload : {};
            const metadata = isRecord(payload.metadata) ? payload.metadata : {};
            const childId = typeof metadata.childID === "string" ? metadata.childID : undefined;
            if (isRoot && childId && ctx.stoppedChildren.has(childId)) {
              ctx.withdrawnReports.add(event.data.inboxID);
              yield* runOpenCode("session.inbox.cancel", (signal) =>
                ctx.client.session.inbox.cancel(
                  { sessionID: ctx.rootSessionId, inboxID: event.data.inboxID },
                  { signal },
                ),
              ).pipe(Effect.ignore, Effect.forkIn(ctx.scope, { startImmediately: true }));
            }
            return;
          }
          case "session.execution.started":
            if (isRoot) {
              yield* handleExecutionStarted(ctx);
            } else {
              const child = ctx.children.get(event.data.sessionID);
              if (child && child.status !== "running") {
                yield* superviseChild(ctx, child);
                child.status = "running";
                child.endedUnlinked = false;
                yield* emitSubagentMetadata(ctx, child, { status: "running" });
                // Work it left running reported back, so it is busy again.
                yield* backgroundAgentStarted(ctx, child);
              }
            }
            return;
          case "session.execution.succeeded":
          case "session.execution.failed":
          case "session.execution.interrupted": {
            const terminal = terminalFromEvent(event)!;
            if (isRoot) {
              yield* handleExecutionEnded(ctx, terminal);
            } else {
              const child = ctx.children.get(event.data.sessionID);
              if (child) yield* childEnded(ctx, child, terminal);
            }
            return;
          }
          case "session.step.started":
            if (isRoot && event.data.model) {
              const model = event.data.model;
              if (
                !ctx.model ||
                ctx.model.id !== model.id ||
                ctx.model.providerID !== model.providerID
              ) {
                const nextModel: OpenCodeModelRef = {
                  providerID: model.providerID,
                  id: model.id,
                  ...(model.variant ? { variant: model.variant } : {}),
                };
                ctx.model = nextModel;
                const cached = cachedContextLimit(ctx.directory, ctx.generation, nextModel);
                if (cached.hit) {
                  ctx.contextLimit = cached.value;
                } else {
                  yield* contextLimitFor(ctx, nextModel).pipe(
                    Effect.tap((limit) =>
                      Effect.sync(() => {
                        if (
                          !ctx.stopped &&
                          ctx.model?.providerID === nextModel.providerID &&
                          ctx.model?.id === nextModel.id
                        ) {
                          ctx.contextLimit = limit;
                        }
                      }),
                    ),
                    Effect.ignore,
                    Effect.forkIn(ctx.scope, { startImmediately: true }),
                  );
                }
              }
            } else if (!isRoot && sessionId !== undefined && event.data.model) {
              const child = ctx.children.get(sessionId);
              if (child) {
                child.model = {
                  providerID: event.data.model.providerID,
                  id: event.data.model.id,
                  ...(event.data.model.variant ? { variant: event.data.model.variant } : {}),
                };
              }
            }
            return;
          case "session.step.ended":
          case "session.step.failed": {
            const tokens = event.data.tokens;
            if (!tokens) return;
            if (sessionId !== undefined) {
              recordOpenCodeTokens(ctx, sessionId, tokens);
              if (!isRoot) yield* emitChildSpend(ctx, sessionId, tokens);
            }
            if (!isRoot) return;
            yield* emitTokenUsage(ctx, tokens);
            return;
          }
          case "session.text.started":
          case "session.reasoning.started":
            yield* startBlock(
              ctx,
              event.data.sessionID,
              event.type === "session.text.started" ? "text" : "reasoning",
              event.data.assistantMessageID,
              event.data.ordinal,
            );
            return;
          case "session.text.delta":
          case "session.reasoning.delta": {
            const block = yield* startBlock(
              ctx,
              event.data.sessionID,
              event.type === "session.text.delta" ? "text" : "reasoning",
              event.data.assistantMessageID,
              event.data.ordinal,
            );
            yield* appendBlock(ctx, block, event.data.delta);
            return;
          }
          case "session.text.ended":
          case "session.reasoning.ended": {
            const block = yield* startBlock(
              ctx,
              event.data.sessionID,
              event.type === "session.text.ended" ? "text" : "reasoning",
              event.data.assistantMessageID,
              event.data.ordinal,
            );
            yield* completeBlock(ctx, block, event.data.text);
            return;
          }
          case "session.tool.input.started": {
            const tool = yield* toolStarted(
              ctx,
              event.data.sessionID,
              event.data.id,
              event.data.name,
            );
            if (
              isRoot &&
              tool.sessionId === ctx.rootSessionId &&
              tool.name === event.data.name &&
              tool.name === `${openCodeRoomServerName(ctx.toolKey)}_thread_peer_send` &&
              !tool.done
            ) {
              tool.livePeerCall ??= {};
            }
            return;
          }
          case "session.tool.called": {
            const tool = ctx.tools.get(event.data.id);
            if (!tool || tool.sessionId !== event.data.sessionID || tool.done) return;
            tool.input = event.data.input;
            if (isRoot && tool.livePeerCall) tool.livePeerCall.input = event.data.input;
            yield* toolUpdated(ctx, tool);
            return;
          }
          case "session.tool.progress": {
            const tool = ctx.tools.get(event.data.id);
            if (!tool) return;
            const metadata = isRecord(event.data.metadata) ? event.data.metadata : {};
            if (tool.identity.kind === "subagent" && typeof metadata.sessionID === "string") {
              yield* linkChild(ctx, tool, metadata.sessionID);
            }
            if (tool.identity.kind === "shell" && typeof metadata.shellID === "string") {
              ctx.shellCalls.set(metadata.shellID, tool.callId);
            }
            return;
          }
          case "session.tool.success": {
            const tool = ctx.tools.get(event.data.id);
            if (!tool || tool.sessionId !== event.data.sessionID || tool.done) return;
            if (
              tool.identity.mcp?.server === ROOM_MCP_SERVER_NAME &&
              tool.identity.mcp.tool === "thread_peer_send"
            ) {
              const roomServer = openCodeRoomServerName(ctx.toolKey);
              const result =
                isRoot &&
                tool.name === `${roomServer}_thread_peer_send` &&
                toolServerOwners.get(roomServer) === ctx &&
                ctx.roomCredentialGeneration !== undefined &&
                !ctx.stopped &&
                tool.turnId !== undefined &&
                tool.turnId === ctx.activeTurn?.turnId
                  ? yield* confirmOpenCodePeerSend(
                      ctx.threadId,
                      ctx.roomCredentialGeneration,
                      tool.turnId,
                      tool.livePeerCall?.input,
                      event.data.content,
                    )
                  : {
                      outcome: "refused",
                      detail: "Only this session's active agent can confirm its own peer send.",
                    };
              yield* toolFinished(ctx, tool, {
                failed: ["refused", "not_allowed", "failed", "off"].includes(result.outcome),
                content: [{ type: "text", text: JSON.stringify(result) }],
              });
              return;
            }
            const metadata = isRecord(event.data.metadata) ? event.data.metadata : {};
            // A shell moved to the background reports success right away and
            // keeps running; it is a background task until its shell exits.
            if (tool.identity.kind === "shell" && metadata.status === "running") {
              const shellId =
                typeof metadata.shellID === "string"
                  ? metadata.shellID
                  : [...ctx.shellCalls].find(([, callId]) => callId === tool.callId)?.[0];
              if (shellId) {
                const description = openCodeToolDetail(tool.identity, tool.input);
                ctx.shellCalls.set(shellId, tool.callId);
                ctx.backgroundShells.set(shellId, {
                  callId: tool.callId,
                  sessionId: tool.sessionId,
                  sinceMs: yield* Clock.currentTimeMillis,
                  ...(description ? { description } : {}),
                });
                yield* emit({
                  type: "task.started",
                  ...(yield* eventBase(ctx, ctx.rootSessionId, tool.turnId)),
                  payload: {
                    taskId: RuntimeTaskId.make(shellId),
                    taskType: "local_bash",
                    toolUseId: tool.callId,
                    isBackgrounded: true,
                    pendingCountManagedBySnapshot: true,
                    stoppable: true,
                    ...(description ? { description } : {}),
                  },
                } as ProviderRuntimeEvent);
                yield* publishBackgroundTasks(ctx);
              }
            }
            yield* childBackgrounded(ctx, tool, metadata);
            const preview = ctx.approvalPreviews.get(tool.callId);
            ctx.approvalPreviews.delete(tool.callId);
            yield* toolFinished(ctx, tool, {
              failed: false,
              ...(event.data.content ? { content: event.data.content } : {}),
              metadata:
                tool.identity.kind === "edit" &&
                !(isRecord(event.data.metadata) && Array.isArray(event.data.metadata.files)) &&
                preview !== undefined
                  ? preview
                  : event.data.metadata,
            });
            return;
          }
          case "session.tool.failed": {
            const tool = ctx.tools.get(event.data.id);
            if (!tool || tool.sessionId !== event.data.sessionID || tool.done) return;
            ctx.approvalPreviews.delete(tool.callId);
            const type = event.data.error?.type;
            yield* toolFinished(ctx, tool, {
              failed: true,
              declined: type === "permission.rejected",
              ...(event.data.content ? { content: event.data.content } : {}),
              metadata: event.data.metadata,
              ...(event.data.error?.message ? { error: event.data.error.message } : {}),
            });
            return;
          }
          case "session.retry.scheduled": {
            if (!ctx.activeTurn) return;
            yield* emit({
              type: "runtime.warning",
              ...(yield* eventBase(ctx, ctx.rootSessionId, ctx.activeTurn.turnId)),
              payload: {
                message: modelRetryMessage({
                  agent: "OpenCode",
                  attempt: event.data.attempt,
                  reason: event.data.error?.message,
                }),
                warningKind: "api-retry",
              },
            } as ProviderRuntimeEvent);
            return;
          }
          case "session.compaction.started": {
            if (!isRoot) return;
            const trigger = event.data.reason ?? "auto";
            const itemId = RuntimeItemId.make(
              `compaction:${ctx.rootSessionId}:${yield* randomUUIDv4}`,
            );
            ctx.activeCompaction = {
              itemId,
              turnId: ctx.activeTurn?.turnId,
              trigger,
            };
            if (!ctx.activeTurn && !ctx.stopped && ctx.session.status !== "closed") {
              ctx.session = { ...ctx.session, status: "running", updatedAt: yield* nowIso };
              yield* emit({
                type: "session.state.changed",
                ...(yield* eventBase(ctx, ctx.rootSessionId, undefined)),
                payload: {
                  state: "waiting",
                  reason: "status:compacting",
                  detail: { trigger, projectedByItem: true },
                },
              });
            }
            yield* emit({
              type: "item.started",
              ...(yield* eventBase(ctx, ctx.rootSessionId, ctx.activeTurn?.turnId)),
              itemId,
              payload: {
                itemType: "context_compaction" satisfies CanonicalItemType,
                status: "inProgress",
                data: { trigger },
              },
            });
            return;
          }
          case "session.compaction.ended":
          case "session.compaction.failed": {
            const failed = event.type === "session.compaction.failed";
            if (!failed && sessionId !== undefined && event.data.tokens) {
              recordOpenCodeTokens(ctx, sessionId, event.data.tokens);
              if (!isRoot) yield* emitChildSpend(ctx, sessionId, event.data.tokens);
            }
            if (!isRoot) return;
            const active = ctx.activeCompaction;
            ctx.activeCompaction = undefined;
            const turnId = active !== undefined ? active.turnId : ctx.activeTurn?.turnId;
            const itemId =
              active?.itemId ??
              RuntimeItemId.make(`compaction:${ctx.rootSessionId}:${yield* randomUUIDv4}`);
            const trigger = event.data.reason ?? active?.trigger ?? "auto";
            const error =
              failed && event.type === "session.compaction.failed"
                ? event.data.error?.message?.trim() || event.data.error?.type?.trim() || undefined
                : undefined;
            const postTokens =
              !failed && event.data.tokens ? usedContextTokens(event.data.tokens) : 0;
            yield* emit({
              type: "item.completed",
              ...(yield* eventBase(ctx, ctx.rootSessionId, turnId)),
              itemId,
              payload: {
                itemType: "context_compaction",
                status: failed ? "failed" : "completed",
                ...(failed ? { title: "Context compaction failed" } : {}),
                ...(error ? { detail: error } : {}),
                data: {
                  trigger,
                  ...(postTokens > 0 ? { postTokens } : {}),
                  ...(error ? { error } : {}),
                },
              },
            });
            if (!failed && event.data.tokens) {
              yield* emitTokenUsage(ctx, event.data.tokens);
            }
            if (!ctx.activeTurn && !ctx.stopped) {
              if (ctx.session.status === "running") {
                ctx.session = { ...ctx.session, status: "ready", updatedAt: yield* nowIso };
              }
              yield* emit({
                type: "session.state.changed",
                ...(yield* eventBase(ctx, ctx.rootSessionId, undefined)),
                payload: {
                  state: "ready",
                  reason: failed ? "status:compact_failed" : "status:compacted",
                },
              });
            }
            return;
          }
          case "permission.asked":
            yield* openApproval(ctx, event.data);
            return;
          case "permission.replied": {
            ctx.inFlightAutoApprovals.delete(event.data.requestID);
            const requestId = ctx.approvalIds.get(event.data.requestID);
            if (requestId) {
              yield* resolveApproval(
                ctx,
                requestId,
                event.data.reply === "reject" ? "decline" : "accept",
              );
            }
            return;
          }
          case "form.created":
            yield* openQuestion(ctx, event.data.form);
            return;
          case "form.replied":
          case "form.cancelled": {
            ctx.inFlightFormCancels.delete(event.data.id);
            const requestId = ctx.questionIds.get(event.data.id);
            if (requestId) yield* resolveQuestion(ctx, requestId, {});
            return;
          }
          case "experimental.job.updated":
            yield* jobUpdated(ctx, event.data.info);
            return;
          case "shell.created":
          case "shell.exited":
          case "session.usage.updated":
          case "session.revert.staged":
          case "session.revert.committed":
          case "session.revert.cleared":
          case "server.connected":
          case "agent.updated":
          case "command.updated":
          case "config.updated":
          case "credential.updated":
          case "credential.switched":
          case "mcp.status.changed":
          case "model.updated":
          case "provider.updated":
          case "skill.updated":
            return;
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("OpenCode event handling failed", { type: event.type, cause }),
        ),
      );

    const handleShellExitedForContext = (
      ctx: SessionContext,
      event: OpenCodeEventOf<"shell.exited">,
    ) =>
      Effect.gen(function* () {
        const shell = ctx.backgroundShells.get(event.data.id);
        if (!shell) return;
        ctx.backgroundShells.delete(event.data.id);
        ctx.releasedBackgroundShells.delete(event.data.id);
        ctx.shellCalls.delete(event.data.id);
        yield* emit({
          type: "task.completed",
          ...(yield* eventBase(ctx, ctx.rootSessionId, undefined)),
          payload: {
            taskId: RuntimeTaskId.make(event.data.id),
            taskType: "local_bash",
            toolUseId: shell.callId,
            pendingCountManagedBySnapshot: true,
            status: openCodeShellEnd(event.data),
          },
        } as ProviderRuntimeEvent);
        yield* publishBackgroundTasks(ctx);
      });

    /** A session's messages created at or after `since` (epoch ms), oldest first, every page. */
    const listMessagesSince = (client: OpenCodeClient, sessionId: string, since: number) =>
      Effect.gen(function* () {
        const newestFirst: Array<Record<string, unknown>> = [];
        let cursor: string | undefined;
        for (let page = 0; page < 50; page += 1) {
          const result = yield* runOpenCode("message.list", (signal) =>
            client.message.list(
              cursor
                ? { sessionID: sessionId, limit: 100, cursor }
                : { sessionID: sessionId, limit: 100, order: "desc" },
              { signal },
            ),
          );
          const messages = (result.data as ReadonlyArray<unknown>).filter(isRecord);
          let reachedOlder = false;
          for (const message of messages) {
            if (isRecord(message.time) && Number(message.time.created) < since) {
              reachedOlder = true;
              break;
            }
            newestFirst.push(message);
          }
          const next = result.cursor?.next;
          if (reachedOlder || !next || messages.length === 0) break;
          cursor = next;
        }
        return newestFirst.toReversed();
      });

    /**
     * Replays one session's history since `since` into blocks and tool items.
     * A message still being written keeps its blocks open: its remaining
     * deltas, and its end, are still on their way.
     */
    const backfillHistory = (ctx: SessionContext, sessionId: string, since: number) =>
      Effect.gen(function* () {
        const messages = yield* listMessagesSince(ctx.client, sessionId, since);
        for (const message of messages) {
          if (message.type !== "assistant" || typeof message.id !== "string") continue;
          const finished = isRecord(message.time) && typeof message.time.completed === "number";
          const ordinals = { text: 0, reasoning: 0 };
          for (const part of Array.isArray(message.content)
            ? message.content.filter(isRecord)
            : []) {
            if (
              (part.type === "text" || part.type === "reasoning") &&
              typeof part.text === "string"
            ) {
              const kind = part.type;
              const block = yield* startBlock(ctx, sessionId, kind, message.id, ordinals[kind]++);
              if (finished) {
                yield* completeBlock(ctx, block, part.text);
              } else if (part.text.startsWith(block.text)) {
                yield* appendBlock(ctx, block, part.text.slice(block.text.length));
              }
              continue;
            }
            if (
              part.type !== "tool" ||
              typeof part.id !== "string" ||
              typeof part.name !== "string"
            )
              continue;
            const state = isRecord(part.state) ? part.state : {};
            const tool = yield* toolStarted(ctx, sessionId, part.id, part.name);
            const hadInput = tool.input !== undefined;
            if (
              !tool.done &&
              !hadInput &&
              state.input !== undefined &&
              typeof state.input !== "string"
            ) {
              tool.input = state.input;
            }
            // A finished call is already linked; again would restart its child's row.
            if (
              !tool.done &&
              tool.identity.kind === "subagent" &&
              isRecord(state.metadata) &&
              typeof state.metadata.sessionID === "string"
            ) {
              yield* linkChild(ctx, tool, state.metadata.sessionID);
            }
            if (state.status === "completed" || state.status === "error") {
              if (!tool.done && state.status === "completed") {
                yield* childBackgrounded(ctx, tool, state.metadata);
              }
              if (
                state.status === "completed" &&
                tool.identity.kind === "shell" &&
                isRecord(state.metadata) &&
                state.metadata.status === "running" &&
                typeof state.metadata.shellID === "string"
              ) {
                const shellId = state.metadata.shellID;
                ctx.shellCalls.set(shellId, tool.callId);
                if (!ctx.backgroundShells.has(shellId)) {
                  const description = openCodeToolDetail(tool.identity, tool.input);
                  ctx.backgroundShells.set(shellId, {
                    callId: tool.callId,
                    sessionId: tool.sessionId,
                    sinceMs: yield* Clock.currentTimeMillis,
                    ...(description ? { description } : {}),
                  });
                  yield* emit({
                    type: "task.started",
                    ...(yield* eventBase(ctx, ctx.rootSessionId, tool.turnId)),
                    payload: {
                      taskId: RuntimeTaskId.make(shellId),
                      taskType: "local_bash",
                      toolUseId: tool.callId,
                      isBackgrounded: true,
                      pendingCountManagedBySnapshot: true,
                      stoppable: true,
                      ...(description ? { description } : {}),
                    },
                  } as ProviderRuntimeEvent);
                  yield* publishBackgroundTasks(ctx);
                }
              }
              const errorType =
                isRecord(state.error) && typeof state.error.type === "string"
                  ? state.error.type
                  : undefined;
              yield* toolFinished(ctx, tool, {
                failed: state.status === "error",
                declined: errorType === "permission.rejected",
                ...(Array.isArray(state.content) ? { content: state.content } : {}),
                metadata: state.metadata,
                ...(isRecord(state.error) && typeof state.error.message === "string"
                  ? { error: state.error.message }
                  : {}),
              });
            } else if (!tool.done && !hadInput && tool.input !== undefined) {
              yield* toolUpdated(ctx, tool);
            }
          }
        }
        return messages;
      });

    /**
     * Visits the subagents below `roots`, a level at a time, because a
     * subagent can start its own. `visit` says whether to look below the one
     * it got. It ends at the bound.
     */
    const walkSubagents = (
      client: OpenCodeClient,
      roots: ReadonlyArray<string>,
      visit: (
        child: { readonly id: string; readonly title?: string; readonly agent?: string },
        parentId: string,
      ) => Effect.Effect<boolean>,
    ) =>
      Effect.gen(function* () {
        const seen = new Set(roots);
        let level = [...seen];
        let visited = 0;
        while (level.length > 0 && visited < MAX_WALKED_SUBAGENTS) {
          const families = yield* Effect.forEach(
            level,
            (parentID) =>
              runOpenCode("session.list", (signal) =>
                client.session.list({ parentID, limit: 100 }, { signal }),
              ).pipe(
                Effect.map((result) => ({ parentID, children: result.data ?? [] })),
                Effect.orElseSucceed(() => ({ parentID, children: [] })),
              ),
            { concurrency: 8 },
          );
          level = [];
          for (const { parentID, children } of families) {
            for (const child of children) {
              if (seen.has(child.id)) continue;
              seen.add(child.id);
              if (visited >= MAX_WALKED_SUBAGENTS) return;
              if (!(yield* visit(child, parentID))) continue;
              visited += 1;
              level.push(child.id);
            }
          }
        }
      });

    /** How a session's last run ended, from its newest idle marker. */
    const lastOutcome = (client: OpenCodeClient, sessionId: string) =>
      runOpenCode("message.list", (signal) =>
        client.message.list({ sessionID: sessionId, limit: 20, order: "desc" }, { signal }),
      ).pipe(
        Effect.map((result) => {
          const idle = (result.data as ReadonlyArray<unknown>).find(
            (message): message is { readonly type: "idle"; readonly outcome: string } =>
              isRecord(message) && message.type === "idle",
          );
          return idle?.outcome;
        }),
        Effect.orElseSucceed(() => undefined),
      );

    /**
     * After a reconnect: whatever happened while the stream was down has to
     * be read back, or a turn runs forever, output goes missing and an
     * approval is never shown. Nothing here ends a turn on a guess: if the
     * server's view cannot be read, the turn stays open.
     */
    const MAX_PENDING_UNMATCHED_EVENTS = 512;
    const resyncsInFlightByGeneration = new Map<number, number>();
    const pendingUnmatchedByGeneration = new Map<number, Array<OpenCodeEvent>>();
    const goneGenerations = new Set<number>();

    const dispatchRoutedEvent = (
      generation: number,
      event: OpenCodeEvent,
    ): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (event.type === "session.created" && event.data.parentID) {
          const parent = owners.get(event.data.parentID);
          if (parent && parent.generation === generation && !parent.stopped) {
            // Claim ownership eagerly so child or grandchild frames arriving
            // immediately behind `session.created` enqueue in strict order.
            if (!owners.has(event.data.sessionID)) {
              owners.set(event.data.sessionID, parent);
            }
            yield* Queue.offer(parent.eventQueue, { _tag: "ChildSpawned", event });
            return true;
          }
          return false;
        }
        const sessionId = openCodeEventSessionId(event);
        const ctx = sessionId ? owners.get(sessionId) : undefined;
        if (ctx && ctx.generation === generation && !ctx.stopped) {
          yield* Queue.offer(ctx.eventQueue, { _tag: "Event", event });
          return true;
        }
        return false;
      });

    const completeGenerationResync = (generation: number, count = 1) =>
      Effect.gen(function* () {
        if (count <= 0) return;
        const remaining = (resyncsInFlightByGeneration.get(generation) ?? 0) - count;
        if (remaining <= 0) {
          resyncsInFlightByGeneration.delete(generation);
        } else {
          resyncsInFlightByGeneration.set(generation, remaining);
        }
        const buffered = pendingUnmatchedByGeneration.get(generation);
        if (!buffered || buffered.length === 0) {
          if (remaining <= 0) pendingUnmatchedByGeneration.delete(generation);
          return;
        }
        const stillUnmatched: Array<OpenCodeEvent> = [];
        for (const event of buffered) {
          const routed = yield* dispatchRoutedEvent(generation, event);
          if (!routed && remaining > 0) {
            stillUnmatched.push(event);
          }
        }
        if (remaining <= 0 || stillUnmatched.length === 0) {
          pendingUnmatchedByGeneration.delete(generation);
        } else {
          pendingUnmatchedByGeneration.set(generation, stillUnmatched);
        }
      });

    const resync = (
      ctx: SessionContext,
      activeSessions: Effect.Effect<Option.Option<Record<string, unknown>>>,
      snapshotTurn: ActiveTurn | undefined,
    ) =>
      Effect.gen(function* () {
        if (ctx.stopped || ctx.serverGone) return;
        // Use the turn that was active when `StreamOpened` fired (before
        // `session.active` ran) so a new turn started after the snapshot is
        // never judged idle and failed against stale snapshot state.
        const turn = snapshotTurn;
        const active = yield* activeSessions;
        if (ctx.stopped || ctx.serverGone || Option.isNone(active)) return;
        const running = active.value;

        const hasActiveChild = Array.from(ctx.children.values()).some(
          (child) => child.status === "running" || child.sessionId in running,
        );
        // Idle sessions with no active turn, running execution, running child,
        // running background shell or render, or open ask cannot have missed anything
        // while the stream was down.
        if (
          !turn &&
          !(ctx.rootSessionId in running) &&
          !hasActiveChild &&
          ctx.backgroundShells.size === 0 &&
          ctx.renderJobs.size === 0 &&
          ctx.approvals.size === 0 &&
          ctx.questions.size === 0
        ) {
          return;
        }

        // Subagents (including nested grandchildren) spawned while we were away.
        const parentsToScan: Array<string> = [
          ctx.rootSessionId,
          ...Array.from(ctx.children.values())
            .filter((child) => child.status === "running" || child.sessionId in running)
            .map((child) => child.sessionId),
        ];
        yield* walkSubagents(ctx.client, parentsToScan, (child, parentId) =>
          Effect.gen(function* () {
            if (ctx.stopped || ctx.serverGone || ctx.children.has(child.id)) return false;
            yield* childSpawned(ctx, {
              type: "session.created",
              data: {
                sessionID: child.id,
                parentID: parentId,
                ...(child.title ? { title: child.title } : {}),
                ...(child.agent ? { agent: child.agent } : {}),
              },
            });
            return true;
          }),
        );
        if (ctx.stopped || ctx.serverGone) return;

        const since = turn?.startedAt ?? Date.now();
        // Skip historical completed children when polling pending asks/history.
        const sessionsToCheck = [
          ctx.rootSessionId,
          ...Array.from(ctx.children.values())
            .filter((child) => child.status === "running" || child.sessionId in running)
            .map((child) => child.sessionId),
        ];
        let rootBackfilledMessages: ReadonlyArray<Record<string, unknown>> | undefined;
        for (const sessionId of sessionsToCheck) {
          if (ctx.stopped || ctx.serverGone) return;
          const [backfilled, permissions, forms] = yield* Effect.all(
            [
              turn && ctx.activeTurn === turn
                ? backfillHistory(ctx, sessionId, since).pipe(Effect.option)
                : Effect.succeed(Option.none<ReadonlyArray<Record<string, unknown>>>()),
              runOpenCode("permission.list", (signal) =>
                ctx.client.permission.list({ sessionID: sessionId }, { signal }),
              ).pipe(Effect.orElseSucceed(() => [])),
              runOpenCode("form.list", (signal) =>
                ctx.client.session.form.list({ sessionID: sessionId }, { signal }),
              ).pipe(Effect.orElseSucceed(() => [])),
            ],
            { concurrency: "unbounded" },
          );
          if (ctx.stopped || ctx.serverGone) return;
          if (sessionId === ctx.rootSessionId && Option.isSome(backfilled)) {
            rootBackfilledMessages = backfilled.value;
          }
          for (const permission of permissions) {
            if (Array.isArray(permission.resources)) {
              yield* openApproval(ctx, permission as unknown as OpenCodePermissionRequest);
            }
          }
          for (const form of forms) {
            if (Array.isArray((form as { fields?: unknown }).fields)) {
              yield* openQuestion(ctx, form as unknown as OpenCodeForm);
            }
          }
        }
        const endedChildren = Array.from(ctx.children.values()).filter(
          (child) => child.status === "running" && !(child.sessionId in running),
        );
        if (endedChildren.length > 0) {
          const outcomes = yield* Effect.forEach(
            endedChildren,
            (child) => lastOutcome(ctx.client, child.sessionId),
            { concurrency: "unbounded" },
          );
          if (ctx.stopped || ctx.serverGone) return;
          for (const [index, child] of endedChildren.entries()) {
            const outcome = outcomes[index];
            yield* childEnded(
              ctx,
              child,
              outcome === "succeeded"
                ? { kind: "succeeded" }
                : outcome === "failed"
                  ? { kind: "failed", message: undefined, type: undefined }
                  : { kind: "interrupted", reason: undefined },
            );
          }
        }

        // Reconcile background shells that may have exited while the stream was down.
        const trackedShells = Array.from(ctx.backgroundShells.entries());
        if (trackedShells.length > 0) {
          const shellStatuses = yield* Effect.forEach(
            trackedShells,
            ([shellId]) =>
              runOpenCode("shell.get", (signal) =>
                ctx.client.shell.get(
                  { id: shellId, location: { directory: ctx.directory } },
                  { signal },
                ),
              ).pipe(
                Effect.map((found) =>
                  found.data?.status === "running"
                    ? ("running" as const)
                    : openCodeShellEnd(found.data ?? {}),
                ),
                Effect.catch((error) =>
                  Effect.succeed(
                    openCodeErrorStatus(error) === 404 ||
                      openCodeErrorTag(error) === "ShellNotFoundError"
                      ? ("stopped" as const)
                      : ("unknown" as const),
                  ),
                ),
              ),
            { concurrency: "unbounded" },
          );
          if (ctx.stopped || ctx.serverGone) return;
          let shellsChanged = false;
          for (const [index, [shellId, shell]] of trackedShells.entries()) {
            const status = shellStatuses[index];
            if (status === "running" || status === "unknown") continue;
            if (!ctx.backgroundShells.delete(shellId)) continue;
            ctx.releasedBackgroundShells.delete(shellId);
            ctx.shellCalls.delete(shellId);
            shellsChanged = true;
            yield* emit({
              type: "task.completed",
              ...(yield* eventBase(ctx, ctx.rootSessionId, undefined)),
              payload: {
                taskId: RuntimeTaskId.make(shellId),
                taskType: "local_bash",
                toolUseId: shell.callId,
                pendingCountManagedBySnapshot: true,
                status,
              },
            } as ProviderRuntimeEvent);
          }
          if (shellsChanged) {
            yield* publishBackgroundTasks(ctx);
          }
        }

        // Renders that began or ended meanwhile. An older OpenCode has none to list.
        const jobs = yield* runOpenCode("job.list", (signal) =>
          ctx.client.experimental.job.list(
            { sessionID: ctx.rootSessionId, descendants: true },
            { signal },
          ),
        ).pipe(Effect.option);
        if (ctx.stopped || ctx.serverGone) return;
        if (Option.isSome(jobs)) {
          // OpenCode forgets a job a while after it ends.
          const listed = new Set(jobs.value.map((job) => job.id));
          for (const jobId of [...ctx.renderJobs.keys()]) {
            if (!listed.has(jobId)) yield* renderEnded(ctx, jobId, "completed");
          }
          for (const job of jobs.value) yield* jobUpdated(ctx, job);
        }

        if (
          ctx.stopped ||
          ctx.serverGone ||
          !turn ||
          ctx.activeTurn !== turn ||
          ctx.rootSessionId in running
        ) {
          return;
        }
        // The run ended while we were not listening. Its idle marker, written
        // after the turn began, says how; none means it was lost. Reuse the
        // messages already fetched by `backfillHistory` when available.
        let recentMessages: ReadonlyArray<unknown> | undefined;
        if (rootBackfilledMessages !== undefined) {
          recentMessages = rootBackfilledMessages.toReversed();
        } else {
          const recent = yield* runOpenCode("message.list", (signal) =>
            ctx.client.message.list(
              { sessionID: ctx.rootSessionId, limit: 50, order: "desc" },
              { signal },
            ),
          ).pipe(Effect.option);
          if (Option.isNone(recent) || ctx.activeTurn !== turn || ctx.stopped || ctx.serverGone) {
            return;
          }
          recentMessages = recent.value.data as ReadonlyArray<unknown>;
        }
        const idle = recentMessages.find(
          (message): message is { readonly type: "idle"; readonly outcome: string } =>
            isRecord(message) &&
            message.type === "idle" &&
            isRecord(message.time) &&
            Number(message.time.created) >= turn.startedAt,
        );
        const terminal: Terminal =
          idle?.outcome === "succeeded"
            ? { kind: "succeeded" }
            : idle?.outcome === "failed"
              ? { kind: "failed", message: undefined, type: undefined }
              : turn.stopRequested || idle?.outcome === "interrupted"
                ? { kind: "interrupted", reason: "user" }
                : {
                    kind: "failed",
                    message: "The connection to OpenCode dropped and the end of this run was lost.",
                    type: undefined,
                  };
        // Steered input still queued starts another execution for this turn,
        // exactly as when the stream was up.
        if (!turn.stopRequested && terminal.kind !== "interrupted" && turn.undelivered.size > 0) {
          yield* holdTurnEnd(ctx, turn, terminal);
          return;
        }
        yield* finishTurn(ctx, turn, terminal);
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("OpenCode resync failed", { cause })));

    const processSessionItem = (
      ctx: SessionContext,
      item: SessionSignalItem,
    ): Effect.Effect<void> =>
      Effect.suspend(() => {
        if (ctx.stopped) return Effect.void;
        switch (item._tag) {
          case "Event":
            return handleEvent(ctx, item.event);
          case "ChildSpawned":
            return childSpawned(ctx, item.event);
          case "ShellExited":
            return handleShellExitedForContext(ctx, item.event);
          case "Resync":
            return Effect.gen(function* () {
              if (ctx.serverGone) return;
              const fiber = yield* resync(ctx, item.activeSessions, item.snapshotTurn).pipe(
                Effect.forkIn(ctx.scope, { startImmediately: true }),
              );
              ctx.activeResyncFiber = fiber;
              yield* Fiber.await(fiber).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    if (ctx.activeResyncFiber === fiber) ctx.activeResyncFiber = undefined;
                  }),
                ),
              );
            }).pipe(
              Effect.ensuring(
                Effect.suspend(() => {
                  if (ctx.pendingResyncCount <= 0) return Effect.void;
                  ctx.pendingResyncCount -= 1;
                  return completeGenerationResync(ctx.generation, 1);
                }),
              ),
            );
          case "ShowApprovalCard": {
            const stillPending = ctx.inFlightAutoApprovals.delete(item.permission.id);
            if (!stillPending) return Effect.void;
            return showApprovalCard(ctx, item.permission);
          }
          case "FinishTurn":
            return finishTurn(ctx, item.turn, item.terminal);
          case "FinishHeldTurn": {
            if (
              ctx.activeTurn !== item.turn ||
              item.turn.holdToken !== item.holdToken ||
              !item.turn.heldEnd
            ) {
              return Effect.void;
            }
            item.turn.undelivered.clear();
            item.turn.heldEndFiber = undefined;
            return finishTurn(ctx, item.turn, item.terminal);
          }
          case "ServerGone":
            return stopContext(ctx, item.failure).pipe(
              Effect.forkIn(adapterScope, { startImmediately: true }),
              Effect.asVoid,
            );
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("OpenCode session event handling failed", {
            threadId: ctx.threadId,
            tag: item._tag,
            cause,
          }),
        ),
      );

    const handleSignal = (signal: OpenCodeServerSignal) =>
      Effect.gen(function* () {
        switch (signal._tag) {
          case "StreamOpened": {
            const matching = Array.from(sessions.values()).filter(
              (ctx) => ctx.generation === signal.generation && !ctx.stopped && !ctx.serverGone,
            );
            if (matching.length === 0) return;
            // Fetch `session.active` once per reconnect and share it across all
            // matching sessions, while enqueueing `Resync` onto each thread's
            // queue immediately so it stays strictly ordered before later SSE frames.
            const activeDeferred = yield* Deferred.make<Option.Option<Record<string, unknown>>>();
            const client = matching[0]!.client;
            yield* runOpenCode("session.active", (abortSignal) =>
              client.session.active({ signal: abortSignal }),
            ).pipe(
              Effect.option,
              Effect.catchCause(() => Effect.succeed(Option.none<Record<string, unknown>>())),
              Effect.flatMap((result) => Deferred.succeed(activeDeferred, result)),
              Effect.forkIn(adapterScope, { startImmediately: true }),
            );
            const activeSessions = Deferred.await(activeDeferred);
            resyncsInFlightByGeneration.set(
              signal.generation,
              (resyncsInFlightByGeneration.get(signal.generation) ?? 0) + matching.length,
            );
            for (const ctx of matching) {
              ctx.pendingResyncCount += 1;
              yield* Queue.offer(ctx.eventQueue, {
                _tag: "Resync",
                activeSessions,
                snapshotTurn: ctx.activeTurn,
              });
            }
            return;
          }
          case "Malformed":
            return;
          case "ServerGone": {
            const failure = signal.unexpected ? signal.detail : undefined;
            goneGenerations.add(signal.generation);
            if (goneGenerations.size > 64) {
              const oldest = goneGenerations.values().next().value;
              if (oldest !== undefined) goneGenerations.delete(oldest);
            }
            resyncsInFlightByGeneration.delete(signal.generation);
            pendingUnmatchedByGeneration.delete(signal.generation);
            // Cancel any in-flight reconnect HTTP work immediately, then queue
            // `ServerGone` behind already-queued SSE frames so final deltas and
            // `session.execution.succeeded` settle cleanly before teardown.
            for (const ctx of Array.from(sessions.values())) {
              if (ctx.generation !== signal.generation || ctx.stopped) continue;
              ctx.serverGone = true;
              const activeResync = ctx.activeResyncFiber;
              if (activeResync !== undefined) {
                yield* Fiber.interrupt(activeResync);
              }
              yield* Queue.offer(ctx.eventQueue, { _tag: "ServerGone", failure });
            }
            for (const [threadId, work] of stoppedWork) {
              if (work.generation === signal.generation) {
                stoppedWork.delete(threadId);
                // Clear `ranHere` too so confirmThreadStopped falls back to
                // asking the server (an external server may keep shells running).
                ranHere.delete(threadId);
              }
            }
            for (const [dir, entry] of agentCache) {
              if (entry.generation <= signal.generation) agentCache.delete(dir);
            }
            for (const [dir, entry] of modelCache) {
              if (entry.generation <= signal.generation) modelCache.delete(dir);
            }
            for (const [dir, entry] of mcpServerCache) {
              if (entry.generation <= signal.generation) mcpServerCache.delete(dir);
            }
            for (const [dir, entry] of commandCache) {
              if (entry.generation <= signal.generation) commandCache.delete(dir);
            }
            mcpCacheVersion += 1;
            commandCacheVersion += 1;
            return;
          }
          case "Event": {
            const event = signal.event;
            const invalidateDirectoryOrAll = <V>(
              cache: Map<string, V>,
              directory: string | undefined,
            ) => {
              if (directory) cache.delete(directory);
              else cache.clear();
            };
            const notifyCatalogChanged = () =>
              options.onCatalogChanged
                ? options.onCatalogChanged.pipe(
                    Effect.ignore,
                    Effect.forkIn(adapterScope),
                    Effect.asVoid,
                  )
                : Effect.void;
            const refreshActiveSessionCommands = (directory: string | undefined) => {
              const matching = Array.from(sessions.values()).filter(
                (ctx) =>
                  ctx.generation === signal.generation &&
                  !ctx.stopped &&
                  (directory === undefined || ctx.directory === directory),
              );
              if (matching.length === 0 || !options.onSessionCommands) return Effect.void;
              return Effect.forEach(matching, (ctx) => publishSessionCommands(ctx), {
                concurrency: "unbounded",
                discard: true,
              }).pipe(Effect.forkIn(adapterScope), Effect.asVoid);
            };
            const refreshActiveSessionRules = (directory: string | undefined) =>
              Effect.forEach(
                Array.from(sessions.values()).filter(
                  (ctx) =>
                    ctx.generation === signal.generation &&
                    !ctx.stopped &&
                    (directory === undefined || ctx.directory === directory),
                ),
                (ctx) =>
                  Effect.forEach(
                    Array.from(ctx.rulesLocks.keys()),
                    (sessionId) =>
                      installRules(ctx, sessionId).pipe(
                        Effect.retry({ times: 3, schedule: Schedule.exponential("250 millis") }),
                        Effect.catch((error) =>
                          Effect.logWarning("Could not refresh an OpenCode session's rules", {
                            error,
                          }),
                        ),
                      ),
                    { discard: true },
                  ).pipe(Effect.forkIn(ctx.scope)),
                { discard: true },
              );
            const reloadActiveMcpServers = (directory: string | undefined) => {
              const dirsToReload = new Map<string, SessionContext>();
              for (const ctx of sessions.values()) {
                if (
                  ctx.generation === signal.generation &&
                  !ctx.stopped &&
                  (directory === undefined || ctx.directory === directory) &&
                  !dirsToReload.has(ctx.directory)
                ) {
                  dirsToReload.set(ctx.directory, ctx);
                }
              }
              if (dirsToReload.size === 0) return Effect.void;
              return Effect.forEach(
                Array.from(dirsToReload.values()),
                (ctx) => loadMcpServers(ctx.client, ctx.directory, ctx.generation),
                { concurrency: "unbounded", discard: true },
              ).pipe(Effect.forkIn(adapterScope), Effect.asVoid);
            };
            switch (event.type) {
              case "agent.updated":
                agentCacheVersion += 1;
                invalidateDirectoryOrAll(agentCache, event.location?.directory);
                yield* refreshActiveSessionRules(event.location?.directory);
                return;
              case "model.updated":
              case "models-dev.refreshed":
                invalidateDirectoryOrAll(modelCache, event.location?.directory);
                yield* notifyCatalogChanged();
                return;
              case "command.updated":
                commandCacheVersion += 1;
                invalidateDirectoryOrAll(commandCache, event.location?.directory);
                yield* refreshActiveSessionCommands(event.location?.directory);
                yield* notifyCatalogChanged();
                return;
              case "mcp.status.changed": {
                const directory = event.location?.directory;
                mcpCacheVersion += 1;
                invalidateDirectoryOrAll(mcpServerCache, directory);
                yield* reloadActiveMcpServers(directory);
                return;
              }
              case "provider.updated":
              case "credential.updated":
              case "credential.switched":
                invalidateDirectoryOrAll(modelCache, event.location?.directory);
                yield* notifyCatalogChanged();
                return;
              case "skill.updated":
                yield* notifyCatalogChanged();
                return;
              case "plugin.updated":
              case "config.updated": {
                const directory = event.location?.directory;
                mcpCacheVersion += 1;
                commandCacheVersion += 1;
                agentCacheVersion += 1;
                invalidateDirectoryOrAll(agentCache, directory);
                invalidateDirectoryOrAll(modelCache, directory);
                invalidateDirectoryOrAll(commandCache, directory);
                invalidateDirectoryOrAll(mcpServerCache, directory);
                yield* refreshActiveSessionCommands(directory);
                yield* reloadActiveMcpServers(directory);
                yield* notifyCatalogChanged();
                return;
              }
              default:
                break;
            }
            if (event.type === "shell.exited") {
              for (const ctx of sessions.values()) {
                if (ctx.generation === signal.generation && !ctx.stopped) {
                  yield* Queue.offer(ctx.eventQueue, { _tag: "ShellExited", event });
                }
              }
              return;
            }
            const routed = yield* dispatchRoutedEvent(signal.generation, event);
            if (!routed && (resyncsInFlightByGeneration.get(signal.generation) ?? 0) > 0) {
              let buffer = pendingUnmatchedByGeneration.get(signal.generation);
              if (!buffer) {
                buffer = [];
                pendingUnmatchedByGeneration.set(signal.generation, buffer);
              }
              if (buffer.length < MAX_PENDING_UNMATCHED_EVENTS) {
                buffer.push(event);
              }
            }
            return;
          }
        }
      });

    yield* manager.signals.pipe(Stream.runForEach(handleSignal), Effect.forkIn(adapterScope));

    // ── Session lifecycle ────────────────────────────────────────────────

    /**
     * Ends a context: pending requests settle, its tool servers and
     * credential go, and the thread hears `session.exited`. `failure` is set
     * when the session ended on its own (server died, session deleted).
     */
    const stopContext = (ctx: SessionContext, failure: string | undefined) =>
      Effect.gen(function* () {
        if (ctx.stopped) return;
        ctx.stopped = true;
        yield* dropSuggestion(ctx);
        yield* Deferred.succeed(ctx.stoppedDeferred, undefined);
        const leftoverResyncs = ctx.pendingResyncCount;
        ctx.pendingResyncCount = 0;
        if (leftoverResyncs > 0) {
          yield* completeGenerationResync(ctx.generation, leftoverResyncs);
        }
        sessions.delete(ctx.threadId);
        if (options.onSessionCommands) {
          yield* options.onSessionCommands(ctx.threadId, undefined).pipe(Effect.ignore);
        }
        for (const [sessionId, owner] of owners) {
          if (owner === ctx) owners.delete(sessionId);
        }
        yield* dropPendingRequests(ctx, undefined);
        const activeCompaction = ctx.activeCompaction;
        if (activeCompaction !== undefined) {
          ctx.activeCompaction = undefined;
          yield* emit({
            type: "item.completed",
            ...(yield* eventBase(ctx, ctx.rootSessionId, activeCompaction.turnId)),
            itemId: activeCompaction.itemId,
            payload: {
              itemType: "context_compaction",
              status: "failed",
              title: "Context compaction failed",
              detail: failure ?? "Session stopped during context compaction.",
              data: {
                trigger: activeCompaction.trigger,
                error: failure ?? "Session stopped during context compaction.",
              },
            },
          });
        }
        const turn = ctx.activeTurn;
        if (turn) {
          ctx.activeTurn = undefined;
          yield* emit({
            type: "turn.completed",
            ...(yield* eventBase(ctx, ctx.rootSessionId, turn.turnId)),
            payload: failure
              ? { state: "failed", errorMessage: failure }
              : { state: "interrupted", stopReason: "session-stopped" },
          });
          yield* Deferred.succeed(turn.done, undefined);
        }
        yield* Scope.close(ctx.scope, Exit.void);
        if (failure) {
          yield* emit({
            type: "runtime.error",
            ...(yield* eventBase(ctx, ctx.rootSessionId, undefined)),
            payload: { message: failure, class: "provider_error" },
          });
        }
        yield* emit({
          type: "session.exited",
          ...(yield* eventBase(ctx, ctx.rootSessionId, undefined)),
          payload: failure ? { exitKind: "error", reason: failure } : { exitKind: "graceful" },
        } as ProviderRuntimeEvent);
      });

    /** Registers this thread's tool servers in the session's directory. */
    const registerToolServers = (ctx: SessionContext, credential: { readonly token: string }) =>
      Effect.gen(function* () {
        const headers = { Authorization: `Bearer ${credential.token}` };
        const servers = [
          { name: openCodeBrowserServerName(ctx.toolKey), url: mcpEndpointUrl(serverConfig.port) },
          ...(ctx.roomEndpoint
            ? [
                {
                  name: openCodeRoomServerName(ctx.toolKey),
                  url: mcpRoomEndpointUrl(serverConfig.port),
                },
              ]
            : []),
          ...(ctx.agentPageAssetsDir !== undefined
            ? [
                {
                  name: openCodePagesServerName(ctx.toolKey),
                  url: mcpPagesEndpointUrl(serverConfig.port),
                },
              ]
            : []),
          ...(ctx.commandRequests
            ? [
                {
                  name: openCodeCommandsServerName(ctx.toolKey),
                  url: mcpCommandsEndpointUrl(serverConfig.port),
                },
              ]
            : []),
          ...(ctx.deviceTools
            ? [
                {
                  name: openCodeDeviceServerName(ctx.toolKey),
                  url: mcpDeviceEndpointUrl(serverConfig.port),
                },
              ]
            : []),
          ...(ctx.computerTools
            ? [
                {
                  name: openCodeComputerServerName(ctx.toolKey),
                  url: mcpComputerEndpointUrl(serverConfig.port),
                },
              ]
            : []),
        ];
        yield* Effect.forEach(
          servers,
          (server) =>
            Effect.gen(function* () {
              // Claim ownership and install the removal finalizer before the
              // RPC starts so a sibling failure or interruption never leaves an
              // accepted registration stranded on OpenCode.
              toolServerOwners.set(server.name, ctx);
              yield* Scope.addFinalizer(
                ctx.scope,
                Effect.suspend(() =>
                  toolServerOwners.get(server.name) === ctx
                    ? runOpenCode("mcp.remove", (signal) =>
                        ctx.client.experimental.mcp.remove(
                          { server: server.name, location: { directory: ctx.directory } },
                          { signal },
                        ),
                      ).pipe(
                        Effect.ignore,
                        Effect.ensuring(
                          Effect.sync(() => {
                            toolServerOwners.delete(server.name);
                            const cached = mcpServerCache.get(ctx.directory);
                            if (cached && cached.generation === ctx.generation) {
                              mcpServerCache.set(ctx.directory, {
                                ...cached,
                                value: cached.value.filter((name) => name !== server.name),
                              });
                            }
                          }),
                        ),
                      )
                    : Effect.void,
                ),
              );
              yield* runOpenCode(
                "mcp.add",
                (signal) =>
                  ctx.client.experimental.mcp.add(
                    {
                      server: server.name,
                      location: { directory: ctx.directory },
                      config: {
                        type: "remote",
                        url: server.url,
                        headers,
                        oauth: false,
                        codemode: false,
                      },
                    },
                    { signal },
                  ),
                { timeoutMs: OPENCODE_FIRST_REQUEST_TIMEOUT_MS },
              );
            }),
          { concurrency: "unbounded", discard: true },
        );
        const existingMcp = mcpServerCache.get(ctx.directory);
        if (
          existingMcp &&
          existingMcp.generation === ctx.generation &&
          Date.now() - existingMcp.loadedAtMs < MCP_SERVER_CACHE_TTL_MS
        ) {
          mcpServerCache.set(ctx.directory, {
            ...existingMcp,
            value: [...new Set([...existingMcp.value, ...servers.map((server) => server.name)])],
          });
        } else {
          yield* loadMcpServers(ctx.client, ctx.directory, ctx.generation);
        }
      });

    const instructionsFor = (ctx: SessionContext, managedWorktree: boolean) =>
      [
        ...(ctx.localToolServers
          ? [
              buildPreviewPanelInstructions(
                "opencode",
                `${openCodeBrowserServerName(ctx.toolKey)}_`,
              ),
              ...(ctx.agentPageAssetsDir !== undefined
                ? [
                    buildAgentPageInstructions({
                      assetsDir: ctx.agentPageAssetsDir,
                      toolPrefix: `${openCodePagesServerName(ctx.toolKey)}_`,
                    }),
                  ]
                : []),
              ...(ctx.commandRequests
                ? [
                    buildCommandRequestInstructions({
                      toolPrefix: `${openCodeCommandsServerName(ctx.toolKey)}_`,
                    }),
                  ]
                : []),
              ...(ctx.deviceTools
                ? [buildDeviceInstructions(`${openCodeDeviceServerName(ctx.toolKey)}_`)]
                : []),
              ...(ctx.computerTools
                ? [buildComputerInstructions(`${openCodeComputerServerName(ctx.toolKey)}_`)]
                : []),
              ...(ctx.scheduleTools
                ? [
                    buildScheduleInstructions({
                      toolPrefix: `${openCodeRoomServerName(ctx.toolKey)}_`,
                    }),
                  ]
                : []),
              ...(ctx.roomEndpoint
                ? [
                    buildGuideInstructions({
                      toolPrefix: `${openCodeRoomServerName(ctx.toolKey)}_`,
                    }),
                  ]
                : []),
            ]
          : []),
        PROGRESS_NOTE_INSTRUCTIONS,
        FILE_LINK_INSTRUCTIONS,
        ...(managedWorktree ? [MANAGED_WORKTREE_INSTRUCTION] : []),
        ...(ctx.projectInstructions !== undefined ? [ctx.projectInstructions] : []),
      ].join("\n\n");

    const resolveModel = (
      selection: { readonly model: string; readonly options?: unknown } | undefined,
    ): OpenCodeModelRef | undefined => {
      if (!selection) return undefined;
      const ref = parseOpenCodeModelSlug(selection.model);
      if (!ref) return undefined;
      const variant = getModelSelectionStringOptionValue(selection as never, "variant");
      return { ...ref, ...(variant ? { variant } : {}) };
    };

    /** A session's whole history, oldest first, a page at a time. */
    const listAllMessages = (client: OpenCodeClient, sessionId: string) =>
      Effect.gen(function* () {
        const messages: Array<Record<string, unknown>> = [];
        let cursor: string | undefined;
        // A generous cap: forks and transcripts never need more.
        for (let page = 0; page < 50; page += 1) {
          const result = yield* runOpenCode("message.list", (signal) =>
            client.message.list(
              cursor
                ? { sessionID: sessionId, limit: 200, cursor }
                : { sessionID: sessionId, limit: 200, order: "asc" },
              { signal },
            ),
          );
          messages.push(...(result.data as ReadonlyArray<unknown>).filter(isRecord));
          const next = result.cursor?.next;
          if (!next || (result.data as ReadonlyArray<unknown>).length === 0) break;
          cursor = next;
        }
        return messages;
      });

    /**
     * A fork boundary from Threadlines turn ids, which are our prompt ids.
     * "Through this turn" ends at the turn's idle marker: steered messages
     * inside the turn are user messages too, so the next user message is not
     * necessarily the next turn.
     */
    const forkBoundary = (
      client: OpenCodeClient,
      sourceSessionId: string,
      input: {
        readonly beforeTurnId?: string | undefined;
        readonly lastTurnId?: string | undefined;
      },
    ) =>
      Effect.gen(function* () {
        if (input.beforeTurnId) {
          if (!input.beforeTurnId.startsWith("msg_")) return { unsupported: true as const };
          return { before: input.beforeTurnId };
        }
        if (!input.lastTurnId) return {};
        if (!input.lastTurnId.startsWith("msg_")) return { unsupported: true as const };
        // Scan newest-first so forks near the end of long sessions read one
        // page instead of walking the whole history from message #1.
        const newestFirst: Array<Record<string, unknown>> = [];
        let cursor: string | undefined;
        let foundStart = false;
        for (let page = 0; page < 500; page += 1) {
          const result = yield* runOpenCode("message.list", (signal) =>
            client.message.list(
              cursor
                ? { sessionID: sourceSessionId, limit: 200, cursor }
                : { sessionID: sourceSessionId, limit: 200, order: "desc" },
              { signal },
            ),
          );
          const batch = (result.data as ReadonlyArray<unknown>).filter(isRecord);
          newestFirst.push(...batch);
          if (batch.some((message) => message.id === input.lastTurnId)) {
            foundStart = true;
            break;
          }
          const next = result.cursor?.next;
          if (!next || batch.length === 0) break;
          cursor = next;
        }
        if (!foundStart) return { unsupported: true as const };
        const messages = newestFirst.toReversed();
        const start = messages.findIndex((message) => message.id === input.lastTurnId);
        if (start < 0) return { unsupported: true as const };
        const idle = messages.findIndex(
          (message, index) => index > start && message.type === "idle",
        );
        if (idle < 0) return {};
        const next = messages.find(
          (message, index) =>
            index > idle && message.type === "user" && typeof message.id === "string",
        );
        return next ? { before: String(next.id) } : {};
      });

    const startSession: OpenCodeAdapterShape["startSession"] = (input) =>
      Effect.gen(function* () {
        if (input.provider !== undefined && input.provider !== PROVIDER) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
          });
        }
        // OpenCode loads the user's plugins and MCP servers whatever we ask,
        // so a read-only side answer cannot be promised.
        if (input.lockdown !== undefined) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: "OpenCode cannot answer on the side while another agent works.",
          });
        }
        if (!input.cwd?.trim()) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: "cwd is required and must be non-empty.",
          });
        }
        const existing = sessions.get(input.threadId);
        if (existing) yield* stopContext(existing, undefined);

        // OpenCode compares paths as strings; a symlinked directory (macOS
        // /tmp) silently breaks its snapshots, so diffs and reverts. For an
        // external server the path may only exist on that remote host.
        const rawCwd = input.cwd.trim();
        const externalConfigured = options.settings.serverUrl.trim().length > 0;
        const directory = externalConfigured
          ? yield* fileSystem.realPath(rawCwd).pipe(Effect.orElseSucceed(() => rawCwd))
          : yield* fileSystem.realPath(rawCwd).pipe(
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
        return yield* Effect.gen(function* () {
          yield* manager.lease.pipe(Effect.provideService(Scope.Scope, scope));
          const roomTools = input.roomTools === true;
          const roomGrant = roomEndpointGrant(input, undefined);
          // Overlap local filesystem prep with starting/connecting to OpenCode
          // and waiting for its event stream.
          const { active, agentPageAssetsDir, managedWorktree } = yield* Effect.all(
            {
              active: manager.server.pipe(
                Effect.mapError(
                  (error) =>
                    new ProviderAdapterProcessError({
                      provider: PROVIDER,
                      threadId: input.threadId,
                      detail: error.detail,
                      cause: error,
                    }),
                ),
              ),
              // The page tools, with their image folder (OpenCode refuses side runtimes).
              agentPageAssetsDir:
                input.agentPages === true
                  ? ensurePageAssetsDir(parseSessionKey(input.threadId).threadId).pipe(
                      Effect.map((dir): string | undefined => dir),
                      Effect.orElseSucceed(() => undefined),
                    )
                  : Effect.succeed<string | undefined>(undefined),
              managedWorktree: isLinkedWorktreeCheckout(directory).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
              ),
            },
            { concurrency: "unbounded" },
          );
          const client = active.server.client;
          const boundSelection =
            input.modelSelection?.instanceId === boundInstanceId ? input.modelSelection : undefined;
          const model = resolveModel(boundSelection);

          const hasResumeCursor = input.resumeCursor !== undefined && input.resumeCursor !== null;
          const resumeId = parseOpenCodeResumeCursor(input.resumeCursor)?.sessionId;
          let rootSessionId: string | undefined;
          let resumed = false;
          let resumeFailed = false;
          let initialSessionInfo:
            | {
                readonly agent?: string | undefined;
                readonly model?:
                  | {
                      readonly providerID: string;
                      readonly id: string;
                      readonly variant?: string | undefined;
                    }
                  | undefined;
              }
            | undefined;
          if (input.resumePolicy === "required" && !resumeId) {
            return yield* new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "session.get",
              detail: "OpenCode cannot resume that saved session.",
            });
          }
          if (hasResumeCursor && !resumeId) {
            resumeFailed = true;
          } else if (resumeId) {
            const found = yield* runOpenCode(
              "session.get",
              (signal) => client.session.get({ sessionID: resumeId }, { signal }),
              { timeoutMs: OPENCODE_FIRST_REQUEST_TIMEOUT_MS },
            ).pipe(Effect.result);
            if (found._tag === "Success") {
              // Speculative/required resume (typing warm-up or external import)
              // must never move an existing OpenCode conversation to another
              // directory: abandoning the draft would leave the native session
              // pointed at the wrong folder.
              if (
                input.resumePolicy === "required" &&
                found.success.location?.directory !== directory
              ) {
                return yield* new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: "session.get",
                  detail: `OpenCode session ${resumeId} belongs to a different directory.`,
                });
              }
              rootSessionId = found.success.id;
              initialSessionInfo = found.success;
              resumed = true;
              // A checkout switch resumes the same conversation somewhere
              // else; OpenCode keeps working wherever the session is.
              if (found.success.location?.directory !== directory) {
                yield* runOpenCode("session.move", (signal) =>
                  client.session.move({ sessionID: rootSessionId!, directory }, { signal }),
                ).pipe(Effect.mapError(toRequestError("session.move")));
              }
            } else if (isOpenCodeSessionNotFound(found.failure)) {
              if (input.resumePolicy === "required") {
                return yield* new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: "session.get",
                  detail: `OpenCode no longer has session ${resumeId}.`,
                });
              }
              resumeFailed = true;
            } else {
              // Preserve the saved session cursor on transient or server errors
              // instead of silently replacing the conversation with a blank one.
              return yield* toRequestError("session.get")(found.failure);
            }
          }
          if (!rootSessionId && input.forkFrom) {
            // A fork keeps its source's directory, and OpenCode would keep
            // editing there; a fork into another checkout starts fresh from
            // the transcript instead (the caller falls back to the seed).
            const source = yield* runOpenCode(
              "session.get",
              (signal) =>
                client.session.get({ sessionID: input.forkFrom!.providerThreadId }, { signal }),
              { timeoutMs: OPENCODE_FIRST_REQUEST_TIMEOUT_MS },
            ).pipe(Effect.mapError(toRequestError("session.get")));
            if (source.location?.directory !== directory) {
              return yield* new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "startSession",
                issue: "OpenCode can only fork a session within its own directory.",
              });
            }
            const boundary = yield* forkBoundary(
              client,
              input.forkFrom.providerThreadId,
              input.forkFrom,
            ).pipe(Effect.mapError(toRequestError("session.fork")));
            if ("unsupported" in boundary) {
              return yield* new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "startSession",
                issue: "That turn cannot be a fork point in OpenCode.",
              });
            }
            const forked = yield* runOpenCode("session.fork", (signal) =>
              client.session.fork(
                { sessionID: input.forkFrom!.providerThreadId, ...boundary },
                { signal },
              ),
            ).pipe(Effect.mapError(toRequestError("session.fork")));
            rootSessionId = forked.id;
            initialSessionInfo = forked;
          }
          const initialAgent = input.interactionMode === "plan" ? PLAN_AGENT : BUILD_AGENT;
          if (!rootSessionId) {
            const created = yield* runOpenCode(
              "session.create",
              (signal) =>
                client.session.create(
                  {
                    location: { directory },
                    agent: initialAgent,
                    ...(model ? { model } : {}),
                  },
                  { signal },
                ),
              { timeoutMs: OPENCODE_FIRST_REQUEST_TIMEOUT_MS },
            ).pipe(Effect.mapError(toRequestError("session.create")));
            rootSessionId = created.id;
            initialSessionInfo = created;
          }

          const canAttachLocalToolServers =
            !active.server.external || isLoopbackServerUrl(active.server.url);
          const ctx: SessionContext = {
            threadId: input.threadId,
            session: {
              provider: PROVIDER,
              providerInstanceId: boundInstanceId,
              status: "ready",
              runtimeMode: input.runtimeMode,
              cwd: directory,
              ...(model ? { model: openCodeModelSlug(model) } : {}),
              threadId: input.threadId,
              resumeCursor: { schemaVersion: RESUME_SCHEMA_VERSION, sessionId: rootSessionId },
              providerThreadId: rootSessionId,
              ...(roomTools
                ? { roomTools: canAttachLocalToolServers }
                : roomGrant.attach && !canAttachLocalToolServers
                  ? { roomTools: false }
                  : {}),
              ...(resumeFailed ? { resumeFailed: true } : {}),
              createdAt: yield* nowIso,
              updatedAt: yield* nowIso,
            },
            rootSessionId,
            directory,
            external: active.server.external,
            generation: active.generation,
            client,
            scope,
            eventQueue: yield* Queue.unbounded<SessionSignalItem>(),
            toolKey: openCodeThreadToolKey(input.threadId),
            localToolServers: canAttachLocalToolServers,
            roomEndpoint: roomGrant.attach,
            scheduleTools: roomTools && input.scheduleTools === true,
            agentPageAssetsDir,
            commandRequests: input.commandRequests === true,
            deviceTools: input.deviceTools === true,
            computerTools: input.computerTools === true,
            projectInstructions: input.projectInstructions,
            runtimeMode: input.runtimeMode,
            agent: initialAgent,
            agentSettled: true,
            defaultAgent: BUILD_AGENT,
            model,
            contextLimit: undefined,
            pendingSeed:
              !resumed && input.contextSeed !== undefined && input.forkFrom === undefined
                ? renderThreadContextSeed(input.contextSeed)
                : undefined,
            activeTurn: undefined,
            silenceNextWake: false,
            quietUntilTurn: input.quietResume === true,
            silencedExecution: false,
            contextBreakdown: true,
            withdrawnReports: new Set(),
            turns: [],
            rules: new Map(),
            grants: new Map(),
            rulesLocks: new Map(),
            supervisedChildren: new Set(),
            children: new Map(),
            stoppedChildren: new Set(),
            childStopFiber: undefined,
            tools: new Map(),
            blocks: new Map(),
            approvals: new Map(),
            approvalIds: new Map(),
            inFlightAutoApprovals: new Map(),
            questions: new Map(),
            questionIds: new Map(),
            inFlightFormCancels: new Map(),
            backgroundShells: new Map(),
            renderJobs: new Map(),
            endedRenders: new Set(),
            releasedBackgroundShells: new Set(),
            approvalPreviews: new Map(),
            shellCalls: new Map(),
            activeCompaction: undefined,
            turnStartLock: yield* Semaphore.make(1),
            steerLock: yield* Semaphore.make(1),
            activeResyncFiber: undefined,
            pendingResyncCount: 0,
            serverGone: false,
            stopped: false,
            promptSuggestionsSupported: input.promptSuggestions !== false,
            suggestionFiber: undefined,
            suggestionTurnId: undefined,
            suggestionGeneration: 0,
            stoppedDeferred: yield* Deferred.make<void>(),
          };

          if (resumed || input.forkFrom) {
            const info =
              initialSessionInfo ??
              Option.getOrUndefined(
                yield* runOpenCode("session.get", (signal) =>
                  client.session.get({ sessionID: rootSessionId! }, { signal }),
                ).pipe(Effect.option),
              );
            if (info) {
              ctx.agent = info.agent ?? BUILD_AGENT;
              if (info.agent && info.agent !== PLAN_AGENT) {
                ctx.defaultAgent = info.agent;
              }
              if (!model && info.model) {
                ctx.model = {
                  providerID: info.model.providerID,
                  id: info.model.id,
                  ...(info.model.variant ? { variant: info.model.variant } : {}),
                };
              }
            }
          }

          let localToolWarning: string | undefined;
          let credential: { readonly token: string; readonly generation: number } | undefined;
          if (canAttachLocalToolServers) {
            // The browser panel (and, in a room, the room tools), on a
            // credential that names this thread and dies with this context.
            credential = yield* mcpSessionRegistry.credentialFor({
              sessionKey: input.threadId,
              browser: true,
              room: roomGrant.attach,
              pages: agentPageAssetsDir !== undefined,
              commands: input.commandRequests === true,
              device: input.deviceTools === true,
              computer: input.computerTools === true,
              scheduledRun: input.scheduledRunTools === true,
              guideOnly: roomGrant.guideOnly,
              // OpenCode registers tool servers per folder: every session in
              // `directory` can call these, so a limit on one limits all.
              toolDirectory: directory,
            });
            ctx.roomCredentialGeneration = credential.generation;
            yield* Scope.addFinalizer(
              scope,
              mcpSessionRegistry.revoke(input.threadId, credential.generation),
            );
          } else {
            localToolWarning =
              "Threadlines' local tools (browser, room, pages, commands, devices) are not attached because this OpenCode server is remote.";
          }

          // For an external loopback server (e.g. a container that cannot reach
          // host loopback), register tools first so a refusal degrades cleanly
          // instead of failing session startup or advertising missing tools.
          if (active.server.external && credential !== undefined) {
            const attached = yield* registerToolServers(ctx, credential).pipe(
              Effect.as(true),
              Effect.catch((error) =>
                Effect.logWarning(
                  "Could not register Threadlines tool servers on external OpenCode server",
                  { error },
                ).pipe(Effect.as(false)),
              ),
            );
            if (!attached) {
              ctx.localToolServers = false;
              if (roomTools || roomGrant.attach) {
                ctx.session = { ...ctx.session, roomTools: false };
              }
              localToolWarning =
                "Threadlines could not attach its local tools to the configured OpenCode server; continuing without them.";
            }
          }

          // Run independent post-create setup in parallel while keeping
          // session-mutating RPCs (`interrupt` -> `update` -> `switchModel`)
          // serialized so OpenCode never races updates to the same session.
          const sessionSetup = Effect.gen(function* () {
            // The native session outlives the runtime: end anything it was
            // still running for the one before (outside work's fresh start).
            // A start that can't is no fresh start: it fails, and the agent
            // stays marked.
            if (ctx.quietUntilTurn && resumed) {
              yield* runOpenCode("session.interrupt", (signal) =>
                ctx.client.session.interrupt({ sessionID: ctx.rootSessionId }, { signal }),
              ).pipe(Effect.mapError(toRequestError("session.interrupt")));
            }
            yield* installRules(ctx, ctx.rootSessionId).pipe(
              Effect.mapError(toRequestError("session.update")),
            );
            const initialModelMatches =
              model !== undefined &&
              initialSessionInfo?.model !== undefined &&
              initialSessionInfo.model.providerID === model.providerID &&
              initialSessionInfo.model.id === model.id &&
              (initialSessionInfo.model.variant ?? undefined) === (model.variant ?? undefined);
            if ((resumed || input.forkFrom) && model && !initialModelMatches) {
              yield* runOpenCode("session.switchModel", (signal) =>
                client.session.switchModel({ sessionID: rootSessionId!, model }, { signal }),
              ).pipe(Effect.mapError(toRequestError("session.switchModel")));
            }
          });
          // Wait for the server's event stream in parallel with post-create
          // setup so SSE subscription does not delay `session.create`, while
          // aborting immediately if the server exits before ready. Display-only
          // metadata (`contextLimitFor` and `publishSessionCommands`) runs in
          // the background so cold-directory HTTP catalogs never block the
          // first turn; `/command` dispatch awaits `loadCommands` on demand.
          const waitForStreamReady = Effect.raceFirst(
            active.streamReady.pipe(
              Effect.timeout(Duration.seconds(15)),
              Effect.ignore,
              Effect.as("ready" as const),
            ),
            active.server.exited.pipe(Effect.as("exited" as const)),
          ).pipe(
            Effect.flatMap((outcome) =>
              outcome === "exited" || goneGenerations.has(active.generation)
                ? Effect.fail(
                    new ProviderAdapterProcessError({
                      provider: PROVIDER,
                      threadId: input.threadId,
                      detail: "OpenCode server exited before the session finished starting.",
                    }),
                  )
                : Effect.void,
            ),
          );
          const resumedChildren: Array<ChildAgent> = [];
          yield* Effect.all(
            [
              waitForStreamReady,
              !active.server.external && credential !== undefined
                ? registerToolServers(ctx, credential).pipe(
                    Effect.mapError(toRequestError("mcp.add")),
                  )
                : Effect.void,
              sessionSetup,
              runOpenCode(
                "instructions.put",
                (signal) =>
                  client.experimental.session.instructions.entry.put(
                    {
                      sessionID: rootSessionId!,
                      key: "threadlines",
                      value: instructionsFor(ctx, managedWorktree),
                    },
                    { signal },
                  ),
                { timeoutMs: OPENCODE_FIRST_REQUEST_TIMEOUT_MS },
              ).pipe(Effect.mapError(toRequestError("instructions.put"))),
              // Subagents from before a restart, and theirs: known again, so
              // their transcripts open and their reports route to this thread.
              resumed
                ? walkSubagents(client, [rootSessionId!], (child, parentId) =>
                    Effect.sync(() => {
                      resumedChildren.push({
                        sessionId: child.id,
                        parentSessionId: parentId,
                        turnId: undefined,
                        agent: child.agent,
                        title: child.title,
                        callId: undefined,
                        background: false,
                        status: "completed",
                        lastText: "",
                      });
                      return true;
                    }),
                  )
                : Effect.void,
            ],
            { concurrency: "unbounded" },
          );
          if (goneGenerations.has(active.generation)) {
            return yield* new ProviderAdapterProcessError({
              provider: PROVIDER,
              threadId: input.threadId,
              detail: "OpenCode server exited before the session finished starting.",
            });
          }
          const initialModel = ctx.model;
          const cachedLimit = cachedContextLimit(directory, active.generation, initialModel);
          if (cachedLimit.hit) {
            ctx.contextLimit = cachedLimit.value;
          } else if (initialModel !== undefined) {
            yield* contextLimitFor(ctx, initialModel).pipe(
              Effect.tap((limit) =>
                Effect.sync(() => {
                  if (
                    !ctx.stopped &&
                    ctx.model?.providerID === initialModel.providerID &&
                    ctx.model?.id === initialModel.id &&
                    ctx.model?.variant === initialModel.variant
                  ) {
                    ctx.contextLimit = limit;
                  }
                }),
              ),
              Effect.ignore,
              Effect.forkIn(scope),
            );
          }
          if (ctx.model && !ctx.session.model) {
            ctx.session = { ...ctx.session, model: openCodeModelSlug(ctx.model) };
          }

          for (const child of resumedChildren) {
            ctx.children.set(child.sessionId, child);
            owners.set(child.sessionId, ctx);
          }

          sessions.set(input.threadId, ctx);
          ranHere.add(input.threadId);
          owners.set(rootSessionId, ctx);
          if (options.onSessionCommands) {
            yield* publishSessionCommands(ctx).pipe(Effect.forkIn(scope));
          }
          yield* Queue.take(ctx.eventQueue).pipe(
            Effect.flatMap((item) => processSessionItem(ctx, item)),
            Effect.forever,
            Effect.forkIn(scope, { startImmediately: true }),
          );

          yield* emit({
            type: "session.started",
            ...(yield* eventBase(ctx, rootSessionId, undefined)),
            payload: {},
          });
          yield* emit({
            type: "session.state.changed",
            ...(yield* eventBase(ctx, rootSessionId, undefined)),
            payload: { state: "ready", reason: "OpenCode session ready" },
          });
          yield* emit({
            type: "thread.started",
            ...(yield* eventBase(ctx, rootSessionId, undefined)),
            payload: { providerThreadId: rootSessionId },
          });
          if (localToolWarning !== undefined) {
            yield* emit({
              type: "runtime.warning",
              ...(yield* eventBase(ctx, rootSessionId, undefined)),
              payload: { message: localToolWarning },
            } as ProviderRuntimeEvent);
          }
          return ctx.session;
        }).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
      });

    /**
     * Text and attachments as an OpenCode prompt. Pictures, PDFs and text
     * travel inline (text as plain text, the one text type every model
     * provider takes); any other file, and text too big to go inline, is a
     * note naming its staged path, which the agent opens with its own tools.
     */
    const promptContent = (
      threadId: ThreadId,
      input: {
        readonly input?: string | undefined;
        readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
      },
    ) =>
      Effect.gen(function* () {
        const resolvedAttachments = yield* Effect.forEach(
          input.attachments ?? [],
          (attachment) =>
            Effect.gen(function* () {
              const path = resolveAttachmentPath({
                attachmentsDir: serverConfig.attachmentsDir,
                attachment,
              });
              if (!path) {
                return yield* new ProviderAdapterRequestError({
                  provider: PROVIDER,
                  method: "session.prompt",
                  detail: `Invalid attachment id '${attachment.id}'.`,
                });
              }
              if (
                (attachment.type === "file" && attachment.kind === "other") ||
                isLargeTextAttachment(attachment)
              ) {
                return { kind: "note" as const, text: buildFileAttachmentNote(attachment, path) };
              }
              const bytes = yield* fileSystem.readFile(path).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapterRequestError({
                      provider: PROVIDER,
                      method: "session.prompt",
                      detail: cause.message,
                      cause,
                    }),
                ),
              );
              const mimeType =
                attachment.type === "file" && attachment.kind === "text"
                  ? "text/plain"
                  : attachment.mimeType;
              return {
                kind: "file" as const,
                file: {
                  uri: `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
                  name: attachment.name,
                },
              };
            }),
          { concurrency: 8 },
        );
        const files: Array<{ uri: string; name?: string }> = [];
        const notes: Array<string> = [];
        for (const entry of resolvedAttachments) {
          if (entry.kind === "note") notes.push(entry.text);
          else files.push(entry.file);
        }
        const text = [input.input?.trim() ?? "", ...notes].filter(Boolean).join("\n\n");
        if (!text && files.length === 0) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "sendTurn",
            issue: `Turn for ${threadId} requires text or attachments.`,
          });
        }
        return { text, files, notes };
      });

    const resolveDefaultAgent = (ctx: SessionContext) =>
      Effect.gen(function* () {
        const agents = yield* loadAgents(ctx.client, ctx.directory, ctx.generation).pipe(
          Effect.orElseSucceed(() => []),
        );
        if (agents.length === 0) return ctx.defaultAgent;
        if (agents.some((candidate) => candidate.id === ctx.defaultAgent)) return ctx.defaultAgent;
        if (agents.some((candidate) => candidate.id === BUILD_AGENT)) return BUILD_AGENT;
        return (
          agents.find((candidate) => candidate.mode === "primary" && candidate.id !== PLAN_AGENT)
            ?.id ??
          agents.find((candidate) => candidate.id !== PLAN_AGENT)?.id ??
          ctx.defaultAgent
        );
      });

    const switchAgent = (ctx: SessionContext, agent: string) =>
      Effect.gen(function* () {
        if (ctx.agentSettled && ctx.agent === agent && ctx.rules.has(ctx.rootSessionId)) return;
        const agents = yield* loadAgents(ctx.client, ctx.directory, ctx.generation).pipe(
          Effect.orElseSucceed(() => []),
        );
        // OpenCode accepts an unknown agent and then fails every run.
        if (agents.length > 0 && !agents.some((candidate) => candidate.id === agent)) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "sendTurn",
            issue: `OpenCode has no '${agent}' agent in this project.`,
          });
        }
        ctx.agentSettled = false;
        yield* runOpenCode("session.switchAgent", (signal) =>
          ctx.client.session.switchAgent({ sessionID: ctx.rootSessionId, agent }, { signal }),
        ).pipe(Effect.mapError(toRequestError("session.switchAgent")));
        ctx.agent = agent;
        yield* installRules(ctx, ctx.rootSessionId).pipe(
          Effect.mapError(toRequestError("session.update")),
        );
        ctx.agentSettled = true;
      });

    const finishTurnSerialized = (ctx: SessionContext, turn: ActiveTurn, terminal: Terminal) =>
      Effect.suspend(() => {
        if (ctx.stopped) return Effect.void;
        return Queue.offer(ctx.eventQueue, { _tag: "FinishTurn", turn, terminal }).pipe(
          Effect.andThen(
            Effect.raceFirst(Deferred.await(turn.done), Deferred.await(ctx.stoppedDeferred)),
          ),
        );
      });

    const sendTurn: OpenCodeAdapterShape["sendTurn"] = (input) =>
      Effect.flatMap(requireSession(input.threadId), (ctx) =>
        ctx.turnStartLock.withPermit(
          Effect.gen(function* () {
            // One turn at a time: a send while the agent works (its own wake,
            // say) starts once that turn ends.
            if (ctx.activeTurn) yield* Deferred.await(ctx.activeTurn.done);
            if (ctx.stopped) {
              return yield* new ProviderAdapterSessionNotFoundError({
                provider: PROVIDER,
                threadId: input.threadId,
              });
            }
            yield* dropSuggestion(ctx);
            yield* releaseBackgroundShells(ctx, "left-running");
            const targetAgent =
              input.interactionMode === "plan" ? PLAN_AGENT : yield* resolveDefaultAgent(ctx);
            yield* switchAgent(ctx, targetAgent);
            const selection =
              input.modelSelection?.instanceId === boundInstanceId
                ? input.modelSelection
                : undefined;
            const model = resolveModel(selection);
            if (
              model &&
              (model.providerID !== ctx.model?.providerID ||
                model.id !== ctx.model?.id ||
                model.variant !== ctx.model?.variant)
            ) {
              yield* runOpenCode("session.switchModel", (signal) =>
                ctx.client.session.switchModel({ sessionID: ctx.rootSessionId, model }, { signal }),
              ).pipe(Effect.mapError(toRequestError("session.switchModel")));
              ctx.model = model;
              ctx.session = { ...ctx.session, model: openCodeModelSlug(model) };
              // Context limit is display metadata only; fetch it in the
              // background instead of delaying the user's prompt.
              yield* contextLimitFor(ctx, model).pipe(
                Effect.tap((limit) =>
                  Effect.sync(() => {
                    if (
                      ctx.model?.providerID === model.providerID &&
                      ctx.model?.id === model.id &&
                      ctx.model?.variant === model.variant
                    ) {
                      ctx.contextLimit = limit;
                    }
                  }),
                ),
                Effect.ignore,
                Effect.forkIn(ctx.scope),
              );
            }

            const skills = (input.skills ?? []).map((skill) => ({ id: skill.name }));
            // `/name args` runs one of the project's commands. OpenCode gives
            // a command no prompt id, so its turn has no fork or rollback point.
            // Check `typed.text` when present so server-prepended context does
            // not hide a typed command; if it runs, context (and any carried
            // contextAttachments) stays deferred.
            const commandSource =
              input.typed !== undefined ? input.typed.text.trim() : (input.input?.trim() ?? "");
            const command = /^\/(\S+)(?:\s+([\s\S]*))?$/u.exec(commandSource);
            const commands = command
              ? yield* loadCommands(ctx.client, ctx.directory, ctx.generation)
              : undefined;
            if (ctx.stopped) {
              return yield* new ProviderAdapterSessionNotFoundError({
                provider: PROVIDER,
                threadId: input.threadId,
              });
            }
            const runsCommand = Boolean(command && commands?.names.has(command[1]!));
            const mergedAttachments = runsCommand
              ? input.attachments
              : mergeTurnAttachments(input.attachments, input.contextAttachments);
            const content = yield* promptContent(input.threadId, {
              ...input,
              ...(mergedAttachments !== undefined ? { attachments: mergedAttachments } : {}),
            });
            if (runsCommand && command) {
              const contextDeferred =
                input.typed?.context !== undefined ||
                ctx.pendingSeed !== undefined ||
                (input.contextAttachments !== undefined && input.contextAttachments.length > 0);
              const commandText = [command[2]?.trim() ?? "", ...content.notes]
                .filter(Boolean)
                .join("\n\n");
              const turn = yield* beginTurn(ctx, {
                turnId: TurnId.make(`cmd_${(yield* randomUUIDv4).replaceAll("-", "")}`),
                origin: "user",
                plan: ctx.agent === PLAN_AGENT,
                suggestNextMessage: input.suggestNextMessage === true,
                suggestionReady: input.suggestionReady,
              });
              const sent = yield* runOpenCode("session.command", (signal) =>
                ctx.client.session.command(
                  {
                    sessionID: ctx.rootSessionId,
                    name: command[1]!,
                    text: commandText,
                    ...(content.files.length > 0 ? { files: content.files } : {}),
                    ...(skills.length > 0 ? { skills } : {}),
                    delivery: "steer",
                  },
                  { signal },
                ),
              ).pipe(Effect.exit);
              if (Exit.isFailure(sent)) {
                yield* finishTurnSerialized(ctx, turn, {
                  kind: "failed",
                  message: `OpenCode could not run /${command[1]}: ${openCodeErrorDetail(Cause.squash(sent.cause))}`,
                  type: undefined,
                });
                return {
                  threadId: input.threadId,
                  turnId: turn.turnId,
                  resumeCursor: ctx.session.resumeCursor,
                  undelivered: true as const,
                };
              }
              return {
                threadId: input.threadId,
                turnId: turn.turnId,
                resumeCursor: ctx.session.resumeCursor,
                ...(contextDeferred ? { contextDeferred: true as const } : {}),
              };
            }

            const promptId = openCodePromptId(input.messageId, yield* randomUUIDv4);
            const turn = yield* beginTurn(ctx, {
              turnId: TurnId.make(promptId),
              origin: "user",
              promptId,
              plan: ctx.agent === PLAN_AGENT,
              suggestNextMessage: input.suggestNextMessage === true,
              suggestionReady: input.suggestionReady,
            });
            const text = ctx.pendingSeed
              ? withContextSeedPreamble(ctx.pendingSeed, content.text)
              : content.text;
            const sent = yield* runOpenCode("session.prompt", (signal) =>
              ctx.client.session.prompt(
                {
                  sessionID: ctx.rootSessionId,
                  id: promptId,
                  text,
                  ...(content.files.length > 0 ? { files: content.files } : {}),
                  ...(skills.length > 0 ? { skills } : {}),
                  delivery: "steer",
                },
                { signal },
              ),
            ).pipe(Effect.exit);
            if (Exit.isFailure(sent)) {
              yield* finishTurnSerialized(ctx, turn, {
                kind: "failed",
                message: `OpenCode did not accept the message: ${openCodeErrorDetail(Cause.squash(sent.cause))}`,
                type: undefined,
              });
              return {
                threadId: input.threadId,
                turnId: turn.turnId,
                resumeCursor: ctx.session.resumeCursor,
                undelivered: true as const,
              };
            }
            ctx.pendingSeed = undefined;
            return {
              threadId: input.threadId,
              turnId: turn.turnId,
              resumeCursor: ctx.session.resumeCursor,
            };
          }),
        ),
      );

    const steerTurn: NonNullable<OpenCodeAdapterShape["steerTurn"]> = (input) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(input.threadId);
        const turn = ctx.activeTurn;
        if (!turn || turn.turnId !== input.expectedTurnId) {
          return yield* steerRejectedError(PROVIDER, "OpenCode", "no-active-turn");
        }
        if (turn.stopRequested) {
          return yield* steerRejectedError(PROVIDER, "OpenCode", "turn-finishing");
        }
        const content = yield* promptContent(input.threadId, input);
        const skills = (input.skills ?? []).map((skill) => ({ id: skill.name }));
        const promptId = openCodePromptId(input.messageId, yield* randomUUIDv4);
        return yield* ctx.steerLock.withPermit(
          Effect.gen(function* () {
            // The turn may have ended or been stopped while the attachments
            // were read; a steer must never start work after either.
            if (ctx.activeTurn !== turn) {
              return yield* steerRejectedError(PROVIDER, "OpenCode", "no-active-turn");
            }
            if (turn.stopRequested) {
              return yield* steerRejectedError(PROVIDER, "OpenCode", "turn-finishing");
            }
            turn.undelivered.add(promptId);
            yield* runOpenCode("session.prompt", (signal) =>
              ctx.client.session.prompt(
                {
                  sessionID: ctx.rootSessionId,
                  id: promptId,
                  text: content.text,
                  ...(content.files.length > 0 ? { files: content.files } : {}),
                  ...(skills.length > 0 ? { skills } : {}),
                  delivery: "steer",
                },
                { signal },
              ),
            ).pipe(
              Effect.tapError(() => Effect.sync(() => turn.undelivered.delete(promptId))),
              Effect.mapError(toRequestError("session.prompt")),
            );
            return {
              threadId: input.threadId,
              turnId: turn.turnId,
              resumeCursor: ctx.session.resumeCursor,
            };
          }),
        );
      });

    const interruptChild = (ctx: SessionContext, child: ChildAgent) =>
      runOpenCode("session.interrupt", (signal) =>
        ctx.client.session.interrupt({ sessionID: child.sessionId }, { signal }),
      ).pipe(Effect.timeout(CHILD_STOP_CALL_TIMEOUT), Effect.ignore);

    /**
     * Stopping a subagent can fail, and one in the background outlives the
     * agent's own stop. Until each has ended, asks again, then tells the user
     * which are left. They stay listed, each with its own Stop.
     */
    const confirmChildrenStopped = (
      ctx: SessionContext,
      turnId: TurnId | undefined,
      asked: ReadonlySet<string>,
    ) =>
      Effect.gen(function* () {
        if (ctx.childStopFiber) yield* Fiber.interrupt(ctx.childStopFiber);
        // One that ended is done with, even if a later turn puts it to work again.
        const waiting = new Set(asked);
        const unfinished = () => {
          const left: ChildAgent[] = [];
          for (const sessionId of waiting) {
            const child = ctx.children.get(sessionId);
            if (child?.status === "running" && ctx.stoppedChildren.has(sessionId)) left.push(child);
            else waiting.delete(sessionId);
          }
          return left;
        };
        ctx.childStopFiber = yield* Effect.gen(function* () {
          for (let check = 1; check <= CHILD_STOP_MAX_CHECKS; check += 1) {
            yield* Effect.sleep(CHILD_STOP_CHECK_INTERVAL);
            if (ctx.stopped || unfinished().length === 0) return;
            const active = yield* runOpenCode("session.active", (signal) =>
              ctx.client.session.active({ signal }),
            ).pipe(Effect.timeout(CHILD_STOP_CALL_TIMEOUT), Effect.option);
            if (ctx.stopped) return;
            const left = unfinished();
            if (Option.isSome(active)) {
              // Nothing of it runs, so no event is coming to end its row.
              for (const child of left) {
                if (child.sessionId in active.value) continue;
                yield* childEnded(ctx, child, { kind: "interrupted", reason: "user" });
              }
            }
            if (check < CHILD_STOP_MAX_CHECKS) {
              yield* Effect.forEach(unfinished(), (child) => interruptChild(ctx, child), {
                concurrency: "unbounded",
                discard: true,
              });
            }
          }
          const left = unfinished();
          if (ctx.stopped || left.length === 0) return;
          const names = left
            .map((child) => child.title?.trim() || child.agent?.trim() || "Unnamed")
            .join(", ");
          yield* emit({
            type: "runtime.warning",
            ...(yield* eventBase(ctx, ctx.rootSessionId, turnId)),
            payload: {
              message:
                left.length === 1
                  ? `A subagent may still be running after Stop: ${names}`
                  : `${left.length} subagents may still be running after Stop: ${names}`,
            },
          } as ProviderRuntimeEvent);
        }).pipe(Effect.forkIn(ctx.scope));
      });

    /**
     * Stop means everything stops: input steered in but not yet read is
     * withdrawn, running subagents are interrupted (OpenCode stops only
     * foreground ones with their parent), and the reports they would send back
     * do not wake the agent again. If OpenCode is still running after the
     * grace period, the turn stays open rather than claiming it stopped.
     */
    const interruptTurn: OpenCodeAdapterShape["interruptTurn"] = (threadId, turnId) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const turn = ctx.activeTurn;
        // A stop that arrives late, for a turn that already ended, must not
        // stop the next one, though it still cancels any in-flight suggestion
        // owned by that exact turn.
        if (turnId !== undefined && turn?.turnId !== turnId) {
          if (ctx.suggestionTurnId === turnId) {
            yield* dropSuggestion(ctx);
          }
          return;
        }
        yield* dropSuggestion(ctx);
        if (turn) turn.stopRequested = true;
        yield* ctx.steerLock.withPermit(
          Effect.forEach(
            turn ? [...turn.undelivered] : [],
            (inboxId) =>
              runOpenCode("session.inbox.cancel", (signal) =>
                ctx.client.session.inbox.cancel(
                  { sessionID: ctx.rootSessionId, inboxID: inboxId },
                  { signal },
                ),
              ).pipe(Effect.ignore),
            { concurrency: "unbounded", discard: true },
          ),
        );
        // Withdrawing the last queued steer can end a held turn, and a send
        // waiting on it then starts the next one: that one is not ours to stop.
        if (turn && ctx.activeTurn !== turn) return;
        // Loop until no newly started running children remain so a child
        // registered while earlier interrupts were in flight is also stopped.
        // One an earlier Stop could not end is asked again.
        const asked = new Set<string>();
        for (;;) {
          const runningChildren = [...ctx.children.values()].filter(
            (child) => child.status === "running" && !asked.has(child.sessionId),
          );
          if (runningChildren.length === 0) break;
          for (const child of runningChildren) {
            asked.add(child.sessionId);
            ctx.stoppedChildren.add(child.sessionId);
          }
          yield* Effect.forEach(runningChildren, (child) => interruptChild(ctx, child), {
            concurrency: "unbounded",
            discard: true,
          });
        }
        if (asked.size > 0) yield* confirmChildrenStopped(ctx, turn?.turnId, asked);
        yield* dropPendingRequests(ctx, undefined);
        const result = yield* runOpenCode("session.interrupt", (signal) =>
          ctx.client.session.interrupt({ sessionID: ctx.rootSessionId, resume: false }, { signal }),
        ).pipe(Effect.mapError(toRequestError("session.interrupt")));
        if (!turn || ctx.activeTurn !== turn) return;
        if (!result.interrupted) {
          // Nothing was running: the prompt was still queued, or the end
          // event is on its way. Either way the turn is over; serialize through
          // the session queue so any final SSE deltas land first.
          yield* finishTurnSerialized(ctx, turn, { kind: "interrupted", reason: "user" });
          return;
        }
        if (turn.stopCheckFiber) {
          const previous = turn.stopCheckFiber;
          turn.stopCheckFiber = undefined;
          yield* Fiber.interrupt(previous);
        }
        turn.stopCheckFiber = yield* Effect.gen(function* () {
          for (let attempt = 1; attempt <= STOP_SETTLE_MAX_CHECKS + 1; attempt += 1) {
            yield* Effect.sleep(STOP_SETTLE_TIMEOUT);
            if (ctx.stopped || ctx.activeTurn !== turn) return;
            const active = yield* runOpenCode("session.active", (signal) =>
              ctx.client.session.active({ signal }),
            ).pipe(Effect.option);
            // The turn may have ended (and the next begun) while we asked.
            if (ctx.stopped || ctx.activeTurn !== turn) return;
            // Only OpenCode saying it is idle ends the turn; a failed check
            // proves nothing, so the turn stays open and the stop is repeated.
            if (active._tag === "Some" && !(ctx.rootSessionId in active.value)) {
              turn.stopCheckFiber = undefined;
              yield* Queue.offer(ctx.eventQueue, {
                _tag: "FinishTurn",
                turn,
                terminal: { kind: "interrupted", reason: "user" },
              });
              return;
            }
            if (attempt > STOP_SETTLE_MAX_CHECKS) return;
            if (attempt === 1) {
              yield* emit({
                type: "runtime.warning",
                ...(yield* eventBase(ctx, ctx.rootSessionId, turn.turnId)),
                payload: { message: "OpenCode has not stopped yet; asking it again." },
              } as ProviderRuntimeEvent);
            }
            yield* runOpenCode("session.interrupt", (signal) =>
              ctx.client.session.interrupt(
                { sessionID: ctx.rootSessionId, resume: false },
                { signal },
              ),
            ).pipe(Effect.ignore);
          }
        }).pipe(Effect.forkIn(ctx.scope));
      });

    const respondToRequest: OpenCodeAdapterShape["respondToRequest"] = (
      threadId,
      requestId,
      decision,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const pending = ctx.approvals.get(requestId);
        if (!pending) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "permission.reply",
            detail: `Unknown pending approval request: ${requestId}`,
          });
        }
        const { permission } = pending;
        switch (decision) {
          case "cancel":
            yield* interruptTurn(threadId);
            return;
          case "decline":
            // A reject with a message lets the model carry on; without one
            // OpenCode ends the whole run.
            yield* replyPermission(ctx, permission, "reject", DECLINE_MESSAGE).pipe(
              Effect.mapError(toRequestError("permission.reply")),
            );
            break;
          case "acceptForSession": {
            // OpenCode's own "always" is saved for the whole project; this
            // grant lives on this session only.
            yield* installRules(ctx, permission.sessionID, permission).pipe(
              Effect.mapError(toRequestError("session.update")),
            );
            yield* replyPermission(ctx, permission, "once").pipe(
              Effect.mapError(toRequestError("permission.reply")),
            );
            break;
          }
          case "accept":
            yield* replyPermission(ctx, permission, "once").pipe(
              Effect.mapError(toRequestError("permission.reply")),
            );
            break;
        }
        yield* resolveApproval(ctx, requestId, decision);
      });

    const respondToUserInput: OpenCodeAdapterShape["respondToUserInput"] = (
      threadId,
      requestId,
      answers,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const pending = ctx.questions.get(requestId);
        if (!pending) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "form.reply",
            detail: `Unknown pending user-input request: ${requestId}`,
          });
        }
        const { form } = pending;
        const answer = openCodeFormAnswer(form, answers);
        const cancel = (message: string) =>
          runOpenCode("form.cancel", (signal) =>
            ctx.client.session.form.cancel(
              { sessionID: form.sessionID, formID: form.id, message },
              { signal },
            ),
          );
        if (!answer) {
          yield* cancel(QUESTION_DISMISSED_MESSAGE).pipe(
            Effect.mapError(toRequestError("form.cancel")),
          );
        } else {
          yield* runOpenCode("form.reply", (signal) =>
            ctx.client.session.form.reply(
              { sessionID: form.sessionID, formID: form.id, answer },
              { signal },
            ),
          ).pipe(
            // An answer the form refuses (free text where it wants a choice)
            // still reaches the model, as the dismissal note.
            Effect.catch((error) =>
              openCodeErrorTag(error) === "FormInvalidAnswerError"
                ? cancel(`The user answered: ${JSON.stringify(answer)}`)
                : Effect.fail(error),
            ),
            Effect.mapError(toRequestError("form.reply")),
          );
        }
        yield* resolveQuestion(ctx, requestId, answers);
      });

    const appRequest = <A>(method: string, request: (signal: AbortSignal) => Promise<A>) =>
      runOpenCode(method, request, { timeoutMs: null }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(30),
          orElse: () => Effect.fail(new OpenCodeError({ operation: method, detail: "Timed out." })),
        }),
        Effect.mapError(toRequestError(method)),
      );

    const readMcpResource: NonNullable<OpenCodeAdapterShape["readMcpResource"]> = (
      threadId,
      input,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        return yield* appRequest("mcp.app.resource", async (signal) => {
          const { data } = await ctx.client.experimental.mcp.app.resource(
            {
              sessionID: ctx.rootSessionId,
              location: { directory: ctx.directory },
              server: input.server,
              uri: input.uri,
            },
            { signal },
          );
          if (
            !Array.isArray(data?.contents) ||
            !data.contents.every(
              (part) =>
                isRecord(part) &&
                typeof part.uri === "string" &&
                (part.mimeType === undefined || typeof part.mimeType === "string") &&
                (part.type === "text"
                  ? typeof part.text === "string"
                  : part.type === "blob" && typeof part.blob === "string"),
            )
          )
            throw new Error("Invalid MCP resource response.");
          return data.contents;
        });
      });

    const callMcpTool: NonNullable<OpenCodeAdapterShape["callMcpTool"]> = (threadId, input) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        return yield* appRequest("mcp.app.call", async (signal) => {
          const { data } = await ctx.client.experimental.mcp.app.call(
            {
              sessionID: ctx.rootSessionId,
              location: { directory: ctx.directory },
              server: input.server,
              name: input.tool,
              arguments: input.arguments,
            },
            { signal },
          );
          if (!Array.isArray(data?.content)) throw new Error("Invalid MCP tool response.");
          return openCodeMcpAppResult(data);
        });
      });

    const compactContext: NonNullable<OpenCodeAdapterShape["compactContext"]> = (threadId) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const markedRunning = !ctx.activeTurn && !ctx.stopped && ctx.session.status !== "closed";
        if (markedRunning) {
          ctx.session = { ...ctx.session, status: "running", updatedAt: yield* nowIso };
        }
        yield* runOpenCode(
          "session.compact",
          (signal) => ctx.client.session.compact({ sessionID: ctx.rootSessionId }, { signal }),
          { timeoutMs: null },
        ).pipe(
          Effect.tapError(() =>
            Effect.gen(function* () {
              if (
                markedRunning &&
                !ctx.activeTurn &&
                ctx.activeCompaction === undefined &&
                !ctx.stopped &&
                ctx.session.status === "running"
              ) {
                ctx.session = { ...ctx.session, status: "ready", updatedAt: yield* nowIso };
              }
            }),
          ),
          Effect.mapError(toRequestError("session.compact")),
        );
        if (
          !ctx.activeTurn &&
          ctx.activeCompaction === undefined &&
          !ctx.stopped &&
          ctx.session.status === "running"
        ) {
          ctx.session = { ...ctx.session, status: "ready", updatedAt: yield* nowIso };
          yield* emit({
            type: "session.state.changed",
            ...(yield* eventBase(ctx, ctx.rootSessionId, undefined)),
            payload: { state: "ready", reason: "status:compacted" },
          });
        }
      });

    /**
     * Rolls OpenCode's history back to before a turn's prompt. Our checkpoints
     * own the files, so only history is reverted (`files: false`). A stage
     * left behind would be committed by OpenCode on the next prompt, so a
     * failed commit clears it again.
     */
    const rollbackThread: OpenCodeAdapterShape["rollbackThread"] = (
      threadId,
      numTurns,
      rollbackOptions,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        if (!Number.isInteger(numTurns) || numTurns < 1) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "rollbackThread",
            issue: "numTurns must be an integer >= 1.",
          });
        }
        if (ctx.activeTurn) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "rollbackThread",
            issue: "Stop the running turn before rolling back.",
          });
        }
        if (
          [...ctx.children.values()].some((child) => child.status === "running" && child.background)
        ) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "rollbackThread",
            issue:
              "A background agent is still running and would report into the rolled-back history.",
          });
        }
        const target =
          rollbackOptions?.targetUserMessageId !== undefined
            ? openCodePromptId(rollbackOptions.targetUserMessageId, "")
            : ctx.turns[ctx.turns.length - numTurns]?.promptId;
        const exists = target
          ? yield* runOpenCode("message.get", (signal) =>
              ctx.client.session.message.get(
                { sessionID: ctx.rootSessionId, messageID: target },
                { signal },
              ),
            ).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            )
          : false;
        if (!target || !exists) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "revert.stage",
            detail: "OpenCode has no message to roll back to for that turn.",
          });
        }
        yield* dropSuggestion(ctx);
        yield* runOpenCode("revert.stage", (signal) =>
          ctx.client.session.revert.stage(
            { sessionID: ctx.rootSessionId, messageID: target, files: false },
            { signal },
          ),
        ).pipe(Effect.mapError(toRequestError("revert.stage")));
        yield* runOpenCode("revert.commit", (signal) =>
          ctx.client.session.revert.commit({ sessionID: ctx.rootSessionId }, { signal }),
        ).pipe(
          Effect.tapError(() =>
            Effect.gen(function* () {
              // Clearing wakes the session with an empty run; it is not a turn.
              ctx.silenceNextWake = true;
              yield* runOpenCode("revert.clear", (signal) =>
                ctx.client.session.revert.clear({ sessionID: ctx.rootSessionId }, { signal }),
              ).pipe(Effect.ignore);
            }),
          ),
          Effect.mapError(toRequestError("revert.commit")),
        );
        const index = ctx.turns.findIndex((turn) => turn.promptId === target);
        ctx.turns.splice(index >= 0 ? index : Math.max(0, ctx.turns.length - numTurns));
        return { threadId, turns: ctx.turns.map((turn) => ({ id: turn.id, items: [] })) };
      });

    const readSubagentTranscript: NonNullable<OpenCodeAdapterShape["readSubagentTranscript"]> = (
      threadId,
      input,
    ) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const child = ctx.children.get(input.agentId);
        if (!child) {
          return yield* new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "readSubagentTranscript",
            detail: `Agent ${input.agentId} does not belong to this thread.`,
          });
        }
        const listed = yield* listAllMessages(ctx.client, child.sessionId).pipe(
          Effect.mapError(toRequestError("message.list")),
        );
        const entries: Array<ProviderSubagentTranscriptEntry> = [];
        for (const message of listed) {
          if (!isRecord(message)) continue;
          const at =
            isRecord(message.time) && typeof message.time.created === "number"
              ? new Date(message.time.created).toISOString()
              : undefined;
          if (message.type === "user" && typeof message.text === "string") {
            entries.push({
              id: String(message.id),
              role: "user",
              text: message.text,
              toolUses: [],
              ...(at ? { at } : {}),
            });
            continue;
          }
          if (message.type !== "assistant" || !Array.isArray(message.content)) continue;
          const parts = message.content.filter(isRecord);
          const thinking = parts.filter(
            (part) => part.type === "reasoning" && typeof part.text === "string",
          );
          if (thinking.length > 0) {
            entries.push({
              role: "thinking",
              text: thinking.map((part) => String(part.text)).join("\n"),
              toolUses: [],
              ...(at ? { at } : {}),
            });
          }
          const tools = parts.filter(
            (part) => part.type === "tool" && typeof part.name === "string",
          );
          const outputs = tools.flatMap((part) =>
            isRecord(part.state) && Array.isArray(part.state.content)
              ? [openCodeToolOutputText(part.state.content)]
              : [],
          );
          entries.push({
            id: String(message.id),
            role: "assistant",
            text: parts
              .filter((part) => part.type === "text" && typeof part.text === "string")
              .map((part) => String(part.text))
              .join("\n"),
            toolUses: tools.map((part) => {
              const identity = identifyOpenCodeTool(
                String(part.name),
                mcpServerCache.get(ctx.directory)?.value ?? [],
              );
              const toolInput = isRecord(part.state) ? part.state.input : undefined;
              return {
                name: String(part.name),
                summary: openCodeToolDetail(identity, toolInput) ?? String(part.name),
              };
            }),
            ...(outputs.some(Boolean)
              ? { outputPreview: outputs.filter(Boolean).join("\n").slice(0, 2_000) }
              : {}),
            ...(tools.some((part) => isRecord(part.state) && part.state.status === "error")
              ? { outputIsError: true }
              : {}),
            ...(at ? { at } : {}),
          });
        }
        const total = entries.length;
        const limit = input.limit && input.limit > 0 ? input.limit : total;
        const offset = input.fromEnd
          ? Math.max(0, total - limit)
          : Math.min(input.offset ?? 0, total);
        return {
          entries: entries.slice(offset, offset + limit),
          truncated: offset + limit < total || offset > 0,
          offset,
          totalEntries: total,
          agent: {
            id: child.sessionId,
            ...(child.agent ? { agentType: child.agent } : {}),
            ...(child.title ? { description: child.title } : {}),
            directInput: "parentOnly",
          },
        };
      });

    const deleteThread: NonNullable<OpenCodeAdapterShape["deleteThread"]> = (threadId) =>
      Effect.gen(function* () {
        const ctx = yield* requireSession(threadId);
        const client = ctx.client;
        const sessionId = ctx.rootSessionId;
        yield* stopContext(ctx, undefined);
        yield* runOpenCode("session.remove", (signal) =>
          client.session.remove({ sessionID: sessionId }, { signal }),
        ).pipe(Effect.mapError(toRequestError("session.remove")));
      });

    /** `quiet`: without a message to the agent, which nobody would be listening to. */
    const cancelRender = (ctx: SessionContext, jobId: string, quiet = true) =>
      runOpenCode("job.cancel", (signal) =>
        ctx.client.experimental.job.cancel({ id: jobId, quiet }, { signal }),
      );

    const stopSessionContext = (ctx: SessionContext, options?: { readonly warn: boolean }) =>
      Effect.gen(function* () {
        // Release OpenCode's claim on running executions, so the user's own
        // OpenCode service never resumes them later, and stop background work
        // nobody would be listening to: it would wake an agent no one sees.
        const running = [
          ...(ctx.activeTurn ? [ctx.rootSessionId] : []),
          ...[...ctx.children.values()]
            .filter((child) => child.status === "running")
            .map((child) => child.sessionId),
        ];
        const renderIds = [...ctx.renderJobs.keys()];
        if (running.length > 0 || ctx.backgroundShells.size > 0 || renderIds.length > 0) {
          const prev = stoppedWork.get(ctx.threadId);
          const sameGen = prev !== undefined && prev.generation === ctx.generation;
          stoppedWork.set(ctx.threadId, {
            generation: ctx.generation,
            client: ctx.client,
            directory: ctx.directory,
            sessionIds: sameGen ? [...new Set([...prev.sessionIds, ...running])] : running,
            shellIds: sameGen
              ? [...new Set([...prev.shellIds, ...ctx.backgroundShells.keys()])]
              : [...ctx.backgroundShells.keys()],
            renderIds: sameGen ? [...new Set([...prev.renderIds, ...renderIds])] : renderIds,
          });
        }
        const interrupted = yield* Effect.forEach(
          running,
          (sessionId) =>
            runOpenCode("session.interrupt", (signal) =>
              ctx.client.session.interrupt({ sessionID: sessionId }, { signal }),
            ).pipe(
              Effect.as(true),
              Effect.catch((error) => Effect.succeed(openCodeErrorStatus(error) === 404)),
            ),
          { concurrency: "unbounded" },
        );
        // OpenCode's server outlives this session, and so does work it never heard to stop.
        if (options?.warn === true && interrupted.includes(false)) {
          yield* emit({
            type: "runtime.warning",
            ...(yield* eventBase(ctx, ctx.rootSessionId, ctx.activeTurn?.turnId)),
            payload: {
              message:
                "OpenCode didn't confirm that this chat's work stopped. It may still be running.",
            },
          } as ProviderRuntimeEvent);
        }
        yield* Effect.forEach(
          [...ctx.backgroundShells.keys()],
          (shellId) =>
            runOpenCode("shell.remove", (signal) =>
              ctx.client.shell.remove(
                { id: shellId, location: { directory: ctx.directory } },
                { signal },
              ),
            ).pipe(Effect.ignore),
          { discard: true, concurrency: "unbounded" },
        );
        yield* Effect.forEach(renderIds, (jobId) => cancelRender(ctx, jobId).pipe(Effect.ignore), {
          discard: true,
          concurrency: "unbounded",
        });
        yield* stopContext(ctx, undefined);
      });

    const stopSession: OpenCodeAdapterShape["stopSession"] = (threadId) =>
      Effect.gen(function* () {
        const ctx = sessions.get(threadId);
        if (!ctx) return;
        yield* stopSessionContext(ctx, { warn: true });
      });

    // One background task: a shell left running (its id is the shell's), a
    // render (its id is the job's) or a subagent working on in the background
    // (its id is the child session's).
    // The agent itself is not stopped, so a report the stop causes still
    // reaches it, as it would for any task that ended.
    const stopBackgroundTask: NonNullable<OpenCodeAdapterShape["stopBackgroundTask"]> = (
      threadId,
      taskId,
    ) =>
      Effect.gen(function* () {
        const ctx = sessions.get(threadId);
        if (!ctx) return false;
        const shell = ctx.backgroundShells.get(taskId);
        if (shell) {
          const location = { directory: ctx.directory };
          const status = yield* runOpenCode("shell.remove", (signal) =>
            ctx.client.shell.remove({ id: taskId, location }, { signal }),
          ).pipe(
            Effect.as<"completed" | "failed" | "stopped">("stopped"),
            // A shell whose exit never reached us (a dropped stream) can't be
            // removed: it is already over, and saying so ends its row.
            Effect.catch((error) =>
              runOpenCode("shell.get", (signal) =>
                ctx.client.shell.get({ id: taskId, location }, { signal }),
              ).pipe(
                Effect.map((found) =>
                  found.data.status === "running" ? null : openCodeShellEnd(found.data),
                ),
                Effect.catch((lookup) =>
                  Effect.succeed(
                    openCodeErrorTag(lookup) === "ShellNotFoundError" ? ("stopped" as const) : null,
                  ),
                ),
                Effect.flatMap((ended) =>
                  ended === null
                    ? Effect.fail(toRequestError("shell.remove")(error))
                    : Effect.succeed(ended),
                ),
              ),
            ),
          );
          // Nothing promises a shell.exited after a removal: whichever of the
          // two takes the shell out of the map first ends the task, once.
          if (ctx.backgroundShells.delete(taskId)) {
            ctx.releasedBackgroundShells.delete(taskId);
            ctx.shellCalls.delete(taskId);
            yield* emit({
              type: "task.completed",
              ...(yield* eventBase(ctx, ctx.rootSessionId, undefined)),
              payload: {
                taskId: RuntimeTaskId.make(taskId),
                taskType: "local_bash",
                toolUseId: shell.callId,
                pendingCountManagedBySnapshot: true,
                status,
              },
            } as ProviderRuntimeEvent);
            yield* publishBackgroundTasks(ctx);
          }
          return true;
        }
        if (ctx.renderJobs.has(taskId)) {
          yield* cancelRender(ctx, taskId, false).pipe(
            // Already over, and its end never reached us: saying so ends its row.
            Effect.catchIf(
              (error) => openCodeErrorStatus(error) === 404,
              () => Effect.void,
            ),
            Effect.mapError(toRequestError("job.cancel")),
          );
          yield* renderEnded(ctx, taskId, "stopped");
          return true;
        }
        const child = ctx.children.get(taskId);
        if (!child || !child.background || child.status !== "running") return false;
        const invocation = child.callId;
        const result = yield* runOpenCode("session.interrupt", (signal) =>
          ctx.client.session.interrupt({ sessionID: child.sessionId }, { signal }),
        ).pipe(Effect.mapError(toRequestError("session.interrupt")));
        // Nothing was executing, so no interrupted event will end it. Not when
        // a later call took the child over meanwhile: that run is not stopped.
        if (!result.interrupted && child.callId === invocation) {
          yield* childEnded(ctx, child, { kind: "interrupted", reason: "user" });
        }
        return true;
      });

    const stopAll: OpenCodeAdapterShape["stopAll"] = () =>
      Effect.gen(function* () {
        const exits = yield* Effect.forEach(
          Array.from(sessions.values()),
          (ctx) => Effect.exit(stopSessionContext(ctx)),
          { concurrency: "unbounded" },
        );
        const firstFailure = exits.find(Exit.isFailure);
        if (firstFailure) {
          return yield* Effect.failCause(firstFailure.cause);
        }
      });

    /** What OpenCode still runs of the work a stop interrupted: problems, in words. */
    const workLeft = (work: NonNullable<ReturnType<typeof stoppedWork.get>>) =>
      Effect.gen(function* () {
        const active = yield* runOpenCode("session.active", (signal) =>
          work.client.session.active({ signal }),
        ).pipe(Effect.timeout(OPENCODE_CONFIRM_CALL_TIMEOUT));
        const runningShells = yield* Effect.forEach(
          work.shellIds,
          (id) =>
            runOpenCode("shell.get", (signal) =>
              work.client.shell.get({ id, location: { directory: work.directory } }, { signal }),
            ).pipe(
              Effect.map((shell) => (shell.data.status === "running" ? [id] : [])),
              // Removed: gone.
              Effect.catchIf(
                (error) => openCodeErrorStatus(error) === 404,
                () => Effect.succeed([]),
              ),
              Effect.timeout(OPENCODE_CONFIRM_CALL_TIMEOUT),
            ),
          { concurrency: "unbounded" },
        ).pipe(Effect.map((ids) => ids.flat()));
        const runningRenders =
          work.renderIds.length === 0
            ? []
            : (yield* runOpenCode("job.list", (signal) =>
                work.client.experimental.job.list({ status: "running" }, { signal }),
              ).pipe(Effect.timeout(OPENCODE_CONFIRM_CALL_TIMEOUT))).filter((job) =>
                work.renderIds.includes(job.id),
              );
        const busy = work.sessionIds.filter((id) => Object.hasOwn(active, id));
        return [
          ...(busy.length > 0 ? ["OpenCode still runs its work"] : []),
          ...(runningShells.length > 0
            ? [
                `OpenCode still runs ${runningShells.length} shell${runningShells.length === 1 ? "" : "s"} it started`,
              ]
            : []),
          ...(runningRenders.length > 0 ? ["OpenCode is still making an image or video"] : []),
        ];
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed([`OpenCode's server didn't answer (${openCodeErrorDetail(error)})`]),
        ),
      );

    /**
     * Asks OpenCode whether the work a thread's stops interrupted has ended,
     * waiting a little for interrupts still settling. A thread that was idle
     * when it stopped left nothing to ask about.
     */
    /**
     * What OpenCode may still run for a session this process never ran (a
     * restart lost what its stop knew): its root session and their children,
     * and any shell running in its folder. Problems, in words.
     */
    const workLeftOnServer = (rootSessionId: string, directory: string | undefined) =>
      manager
        .withServer(({ server }) =>
          Effect.gen(function* () {
            const client = server.client;
            const call = <A>(method: string, run: (signal: AbortSignal) => Promise<A>) =>
              runOpenCode(method, run).pipe(Effect.timeout(OPENCODE_CONFIRM_CALL_TIMEOUT));
            const sessionIds = [rootSessionId];
            for (let index = 0; index < sessionIds.length && sessionIds.length < 200; index++) {
              const parentID = sessionIds[index]!;
              const children = yield* call("session.list", (signal) =>
                client.session.list({ parentID, limit: 100 }, { signal }),
              );
              sessionIds.push(...(children.data ?? []).map((child) => child.id));
            }
            const active = yield* call("session.active", (signal) =>
              client.session.active({ signal }),
            );
            const problems: string[] = [];
            if (sessionIds.some((id) => Object.hasOwn(active, id))) {
              problems.push("OpenCode still runs its work");
            }
            if (directory === undefined) {
              problems.push("its folder isn't known, so OpenCode's shells there can't be checked");
            } else {
              const shells = yield* call("shell.list", (signal) =>
                client.shell.list({ location: { directory } }, { signal }),
              );
              const running = shells.data.filter((shell) => shell.status === "running").length;
              if (running > 0) {
                problems.push(
                  `OpenCode still runs ${running} shell${running === 1 ? "" : "s"} in its folder`,
                );
              }
            }
            return problems;
          }),
        )
        .pipe(
          Effect.catch((error) =>
            Effect.succeed([`OpenCode's server didn't answer (${openCodeErrorDetail(error)})`]),
          ),
        );

    const confirmThreadStopped: NonNullable<OpenCodeAdapterShape["confirmThreadStopped"]> = (
      threadId,
      known,
    ) =>
      Effect.gen(function* () {
        const keys = [...stoppedWork.keys()].filter(
          (key) => parseSessionKey(key).threadId === threadId,
        );
        const problems: string[] = [];
        // Never confirmed on evidence a restart emptied: ask the server.
        for (const hint of known) {
          if (ranHere.has(hint.sessionKey) || stoppedWork.has(hint.sessionKey)) continue;
          const rootSessionId = parseOpenCodeResumeCursor(hint.resumeCursor)?.sessionId;
          if (rootSessionId === undefined) continue;
          problems.push(...(yield* workLeftOnServer(rootSessionId, hint.cwd)));
        }
        for (const key of keys) {
          const work = stoppedWork.get(key);
          if (work === undefined) continue;
          let left = yield* workLeft(work);
          for (let attempt = 1; left.length > 0 && attempt < OPENCODE_CONFIRM_ATTEMPTS; attempt++) {
            yield* Effect.sleep(OPENCODE_CONFIRM_RETRY);
            left = yield* workLeft(work);
          }
          if (left.length === 0) stoppedWork.delete(key);
          problems.push(...left);
        }
        return problems.length === 0
          ? ({ confirmed: true } as const)
          : ({ confirmed: false, reason: problems.join("; ") } as const);
      });

    const releaseBackgroundCommands: NonNullable<
      OpenCodeAdapterShape["releaseBackgroundCommands"]
    > = (threadId) =>
      Effect.flatMap(requireSession(threadId), (ctx) => releaseBackgroundShells(ctx, "all"));

    const readCommandOutput: NonNullable<OpenCodeAdapterShape["readCommandOutput"]> = (
      threadId,
      toolCallId,
    ) =>
      Effect.gen(function* () {
        const ctx = sessions.get(threadId);
        if (!ctx || ctx.stopped) return { status: "unavailable" } as const;
        const tool = ctx.tools.get(toolCallId);
        let shellId: string | undefined;
        for (const [id, shell] of ctx.backgroundShells) {
          if (shell.callId === toolCallId) {
            shellId = id;
            break;
          }
        }
        if (shellId === undefined && tool && !tool.done && tool.identity.kind === "shell") {
          for (const [id, callId] of ctx.shellCalls) {
            if (callId === toolCallId) {
              shellId = id;
              break;
            }
          }
        }
        if (shellId === undefined) {
          return {
            status:
              tool && !tool.done && tool.identity.kind === "shell" ? "pending" : "unavailable",
          } as const;
        }
        if (typeof ctx.client.shell?.output !== "function") {
          return { status: "unavailable" } as const;
        }
        const result = yield* runOpenCode(
          "shell.output",
          (signal) =>
            ctx.client.shell.output(
              { id: shellId, location: { directory: ctx.directory } },
              { signal },
            ),
          { timeoutMs: COMMAND_OUTPUT_TIMEOUT_MS },
        ).pipe(Effect.result);
        if (result._tag === "Failure") {
          const status = openCodeErrorStatus(result.failure);
          const tag = openCodeErrorTag(result.failure);
          return {
            status: status === 404 || tag === "ShellNotFoundError" ? "unavailable" : "pending",
          } as const;
        }
        const data = result.success.data;
        const output = typeof data?.output === "string" ? data.output : "";
        const totalBytes =
          typeof data?.size === "number" && Number.isSafeInteger(data.size) && data.size >= 0
            ? data.size
            : Buffer.byteLength(output, "utf8");
        return { status: "running", output, totalBytes } as const;
      });

    const resolveCwdForComparison = (rawPath: string) =>
      fileSystem.realPath(rawPath.trim()).pipe(
        Effect.orElseSucceed(() => rawPath.trim()),
        Effect.map(normalizeCwdForComparison),
      );

    const listExternalThreads: NonNullable<OpenCodeAdapterShape["listExternalThreads"]> = (input) =>
      Effect.gen(function* () {
        const rawCwd = input.cwd.trim();
        const directory = yield* fileSystem
          .realPath(rawCwd)
          .pipe(Effect.orElseSucceed(() => rawCwd));
        const expectedDirectory = normalizeCwdForComparison(directory);
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const limit = Math.min(
          OPENCODE_EXTERNAL_THREAD_PAGE_SIZE_MAX,
          Math.max(1, input.limit ?? OPENCODE_EXTERNAL_THREAD_PAGE_SIZE),
        );

        return yield* manager.withServer((active) =>
          Effect.gen(function* () {
            const client = active.server.client;
            const cliVersion = nonEmptyTrimmed(active.server.version) ?? "opencode";
            const [page, activeMap] = yield* Effect.all(
              [
                runOpenCode("session.list", (signal) =>
                  client.session.list(
                    {
                      directory,
                      parentID: null,
                      archived: false,
                      order: "desc",
                      limit,
                      ...(input.cursor ? { cursor: input.cursor } : {}),
                      ...(input.searchTerm ? { search: input.searchTerm } : {}),
                    },
                    { signal },
                  ),
                ),
                runOpenCode("session.active", (signal) => client.session.active({ signal })).pipe(
                  Effect.map((result) => (isRecord(result) ? result : undefined)),
                  Effect.orElseSucceed(() => undefined),
                ),
              ],
              { concurrency: "unbounded" },
            );

            const liveRootIds = new Set(Array.from(sessions.values(), (ctx) => ctx.rootSessionId));
            const rawItems = Array.isArray(page.data) ? page.data.filter(isRecord) : [];
            const candidates: Array<{
              readonly info: Record<string, unknown>;
              readonly sessionId: string;
              readonly sessionCwd: string;
            }> = [];
            for (const info of rawItems) {
              const sessionId =
                typeof info.id === "string" && info.id.trim().length > 0 ? info.id.trim() : null;
              if (!sessionId) continue;
              if (typeof info.parentID === "string" && info.parentID.trim().length > 0) continue;
              if (isRecord(info.time) && info.time.archived !== undefined) continue;
              if (liveRootIds.has(sessionId)) continue;
              const rawLocationDir =
                isRecord(info.location) && typeof info.location.directory === "string"
                  ? info.location.directory.trim()
                  : "";
              if (rawLocationDir) {
                const normalizedLocationDir = yield* resolveCwdForComparison(rawLocationDir);
                if (normalizedLocationDir !== expectedDirectory) continue;
              }
              candidates.push({
                info,
                sessionId,
                sessionCwd: rawLocationDir || directory,
              });
            }

            const data = yield* Effect.forEach(
              candidates,
              ({ info, sessionId, sessionCwd }) =>
                Effect.gen(function* () {
                  const createdAt = isoFromOpenCodeTimestamp(
                    isRecord(info.time) ? info.time.created : undefined,
                    nowIso,
                  );
                  const updatedAt = isoFromOpenCodeTimestamp(
                    isRecord(info.time) ? info.time.updated : undefined,
                    createdAt,
                  );
                  const sessionActive = isOpenCodeSessionActive(info, activeMap);
                  let previewMessages: ProviderExternalThreadTranscriptMessage[] = [];
                  let listFailed = false;
                  let messageCursor: string | undefined;
                  // Page until the first displayable message or end of history so
                  // leading system/tool-only records never hide a real conversation.
                  while (true) {
                    const listedResult = yield* runOpenCode("message.list", (signal) =>
                      client.message.list(
                        messageCursor
                          ? { sessionID: sessionId, limit: 50, cursor: messageCursor }
                          : { sessionID: sessionId, limit: 50, order: "asc" },
                        { signal },
                      ),
                    ).pipe(Effect.result);
                    if (listedResult._tag === "Failure") {
                      listFailed = true;
                      break;
                    }
                    const pageData = Array.isArray(listedResult.success.data)
                      ? listedResult.success.data.filter(isRecord)
                      : [];
                    previewMessages = mapOpenCodeExternalThreadMessages(pageData, createdAt);
                    if (previewMessages.length > 0) break;
                    const nextPageCursor = nonEmptyTrimmed(
                      listedResult.success.cursor?.next ?? undefined,
                    );
                    if (!nextPageCursor || pageData.length === 0) break;
                    messageCursor = nextPageCursor;
                  }
                  if (listFailed) {
                    return openCodeExternalThreadCandidate({
                      instanceId: boundInstanceId,
                      info,
                      sessionId,
                      cwd: sessionCwd,
                      cliVersion,
                      createdAt,
                      updatedAt,
                      preview: "",
                      active: sessionActive,
                      canImport: false,
                      unavailableReason:
                        "OpenCode could not read this session's stored conversation.",
                    });
                  }
                  const canImport = !sessionActive && previewMessages.length > 0;
                  return openCodeExternalThreadCandidate({
                    instanceId: boundInstanceId,
                    info,
                    sessionId,
                    cwd: sessionCwd,
                    cliVersion,
                    createdAt,
                    updatedAt,
                    preview: openCodeExternalThreadPreview(previewMessages),
                    active: sessionActive,
                    canImport,
                    ...(sessionActive
                      ? {
                          unavailableReason:
                            "Wait for this OpenCode session's active run to finish before importing it.",
                        }
                      : previewMessages.length === 0
                        ? {
                            unavailableReason:
                              "No user or assistant messages are stored for this session.",
                          }
                        : {}),
                  });
                }),
              { concurrency: 4 },
            );

            const nextCursor = nonEmptyTrimmed(page.cursor?.next ?? undefined);
            return {
              data,
              ...(nextCursor ? { nextCursor } : {}),
            };
          }),
        );
      }).pipe(Effect.mapError(toRequestError("session.list")));

    const readExternalThread: NonNullable<OpenCodeAdapterShape["readExternalThread"]> = (input) =>
      Effect.gen(function* () {
        const expectedDirectory = yield* resolveCwdForComparison(input.expectedCwd);
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const alreadyManaged = Array.from(sessions.values()).some(
          (ctx) => ctx.rootSessionId === input.providerThreadId,
        );
        if (alreadyManaged) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "readExternalThread",
            issue: "This OpenCode session is already managed by Threadlines.",
          });
        }

        return yield* manager.withServer((active) =>
          Effect.gen(function* () {
            const client = active.server.client;
            const cliVersion = nonEmptyTrimmed(active.server.version) ?? "opencode";
            const [rawInfo, activeMap] = yield* Effect.all(
              [
                runOpenCode("session.get", (signal) =>
                  client.session.get({ sessionID: input.providerThreadId }, { signal }),
                ),
                runOpenCode("session.active", (signal) => client.session.active({ signal })).pipe(
                  Effect.map((result) => (isRecord(result) ? result : undefined)),
                  Effect.orElseSucceed(() => undefined),
                ),
              ],
              { concurrency: "unbounded" },
            );
            const info: Record<string, unknown> = isRecord(rawInfo) ? rawInfo : {};
            const sessionId =
              typeof info.id === "string" && info.id.trim().length > 0
                ? info.id.trim()
                : input.providerThreadId;
            if (typeof info.parentID === "string" && info.parentID.trim().length > 0) {
              return yield* new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "readExternalThread",
                issue: "Subagent conversations cannot be imported as root Threadlines threads.",
              });
            }
            if (isRecord(info.time) && info.time.archived !== undefined) {
              return yield* new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "readExternalThread",
                issue: "Archived OpenCode sessions cannot be imported.",
              });
            }
            if (isOpenCodeSessionActive(info, activeMap)) {
              return yield* new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "readExternalThread",
                issue: "Wait for this OpenCode session's active run to finish before importing it.",
              });
            }
            const rawLocationDir =
              isRecord(info.location) && typeof info.location.directory === "string"
                ? info.location.directory.trim()
                : "";
            const normalizedLocationDir = rawLocationDir
              ? yield* resolveCwdForComparison(rawLocationDir)
              : undefined;
            if (!normalizedLocationDir || normalizedLocationDir !== expectedDirectory) {
              return yield* new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "readExternalThread",
                issue: "The OpenCode session belongs to a different project directory.",
              });
            }

            const createdAt = isoFromOpenCodeTimestamp(
              isRecord(info.time) ? info.time.created : undefined,
              nowIso,
            );
            const updatedAt = isoFromOpenCodeTimestamp(
              isRecord(info.time) ? info.time.updated : undefined,
              createdAt,
            );
            const listed: Array<Record<string, unknown>> = [];
            let messageCursor: string | undefined;
            const MAX_IMPORT_PAGES = 500;
            let truncated = false;
            for (let pageIndex = 0; pageIndex < MAX_IMPORT_PAGES; pageIndex += 1) {
              const pageResult = yield* runOpenCode("message.list", (signal) =>
                client.message.list(
                  messageCursor
                    ? { sessionID: sessionId, limit: 200, cursor: messageCursor }
                    : { sessionID: sessionId, limit: 200, order: "asc" },
                  { signal },
                ),
              );
              const pageRecords = Array.isArray(pageResult.data)
                ? pageResult.data.filter(isRecord)
                : [];
              listed.push(...pageRecords);
              const nextCursor = nonEmptyTrimmed(pageResult.cursor?.next ?? undefined);
              if (!nextCursor || pageRecords.length === 0) {
                break;
              }
              if (pageIndex === MAX_IMPORT_PAGES - 1) {
                truncated = true;
                break;
              }
              messageCursor = nextCursor;
            }
            if (truncated) {
              return yield* new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "readExternalThread",
                issue: "This OpenCode session is too large to import completely.",
              });
            }
            const messages = mapOpenCodeExternalThreadMessages(listed, createdAt);
            if (messages.length === 0) {
              return yield* new ProviderAdapterValidationError({
                provider: PROVIDER,
                operation: "readExternalThread",
                issue: "The OpenCode session has no user or assistant messages to import.",
              });
            }

            const candidate = openCodeExternalThreadCandidate({
              instanceId: boundInstanceId,
              info,
              sessionId,
              cwd: rawLocationDir,
              cliVersion,
              createdAt,
              updatedAt,
              preview: openCodeExternalThreadPreview(messages),
              active: false,
              canImport: true,
            });
            return {
              candidate,
              messages,
              driver: PROVIDER,
              resumeCursor: {
                schemaVersion: RESUME_SCHEMA_VERSION,
                sessionId,
              },
            } satisfies ProviderExternalThreadSnapshot;
          }),
        );
      }).pipe(
        Effect.mapError((cause) =>
          isProviderAdapterValidationError(cause) ? cause : toRequestError("session.get")(cause),
        ),
      );

    const noteExtensionsChanged: NonNullable<OpenCodeAdapterShape["noteExtensionsChanged"]> = () =>
      Effect.gen(function* () {
        mcpCacheVersion += 1;
        commandCacheVersion += 1;
        agentCacheVersion += 1;
        agentCache.clear();
        modelCache.clear();
        commandCache.clear();
        mcpServerCache.clear();
        const server = yield* manager.running;
        if (!server) return;
        if (typeof server.client.location?.reload === "function") {
          yield* runOpenCode("location.reload", (signal) =>
            server.client.location.reload({ signal }),
          ).pipe(Effect.ignore);
        }
        const activeSessions = Array.from(sessions.values()).filter((ctx) => !ctx.stopped);
        const dirsToReload = new Map<string, SessionContext>();
        for (const ctx of activeSessions) {
          if (!dirsToReload.has(ctx.directory)) dirsToReload.set(ctx.directory, ctx);
        }
        yield* Effect.all(
          [
            Effect.forEach(activeSessions, (ctx) => publishSessionCommands(ctx), {
              concurrency: "unbounded",
              discard: true,
            }),
            Effect.forEach(
              Array.from(dirsToReload.values()),
              (ctx) => loadMcpServers(ctx.client, ctx.directory, ctx.generation),
              { concurrency: "unbounded", discard: true },
            ),
          ],
          { concurrency: "unbounded", discard: true },
        );
      });

    yield* Effect.addFinalizer(() =>
      stopAll().pipe(Effect.ignore, Effect.andThen(PubSub.shutdown(runtimeEvents))),
    );

    /**
     * Zero-session-artifact standby warm-up: boots the shared OpenCode server
     * (and SSE stream) and preloads agent/model/command catalogs for `cwd`
     * without calling `session.create`.
     */
    const warmUpStandby: NonNullable<OpenCodeAdapterShape["warmUpStandby"]> = (input) =>
      Effect.gen(function* () {
        const rawCwd = input.cwd?.trim();
        yield* manager.withServer((active) =>
          Effect.gen(function* () {
            if (!rawCwd) return;
            const directory = yield* fileSystem
              .realPath(rawCwd)
              .pipe(Effect.orElseSucceed(() => rawCwd));
            yield* Effect.all(
              [
                loadAgents(active.server.client, directory, active.generation).pipe(Effect.ignore),
                loadModels(active.server.client, directory, active.generation).pipe(Effect.ignore),
                loadCommands(active.server.client, directory, active.generation).pipe(
                  Effect.ignore,
                ),
              ],
              { concurrency: "unbounded", discard: true },
            );
          }),
        );
      }).pipe(Effect.ignoreCause({ log: false }));

    const releaseCwdCache: NonNullable<OpenCodeAdapterShape["releaseCwdCache"]> = (cwd) =>
      Effect.gen(function* () {
        const trimmed = cwd.trim();
        if (!trimmed) return;
        const real = yield* fileSystem.realPath(trimmed).pipe(Effect.orElseSucceed(() => trimmed));
        for (const dir of real === trimmed ? [real] : [real, trimmed]) {
          agentCache.delete(dir);
          modelCache.delete(dir);
          commandCache.delete(dir);
        }
      }).pipe(Effect.ignoreCause({ log: false }));

    return {
      provider: PROVIDER,
      capabilities: {
        sessionModelSwitch: "in-session",
        manualContextCompaction: "supported",
        activeTurnSteering: "supported",
        nativeThreadFork: "supported",
        sessionOutlivesRuntime: true,
        threadGoalBudget: "supported",
        earlySessionStart: "resume-only",
      },
      startSession,
      warmUpStandby,
      releaseCwdCache,
      defersContextAttachments: true,
      sendTurn,
      steerTurn,
      interruptTurn,
      compactContext,
      readMcpResource,
      callMcpTool,
      releaseBackgroundCommands,
      noteExtensionsChanged,
      respondToRequest,
      respondToUserInput,
      stopSession,
      stopBackgroundTask,
      listSessions: () =>
        Effect.sync(() =>
          [...sessions.values()].map((ctx) => ({
            ...ctx.session,
            pendingBackgroundTaskCount:
              ctx.backgroundShells.size +
              ctx.renderJobs.size +
              [...ctx.children.values()].filter(
                (child) => child.background && child.status === "running",
              ).length,
          })),
        ),
      hasSession: (threadId) => Effect.sync(() => sessions.has(threadId)),
      readThread: (threadId) =>
        Effect.map(requireSession(threadId), (ctx) => ({
          threadId,
          turns: ctx.turns.map((turn) => ({ id: turn.id, items: [] })),
        })),
      rollbackThread,
      deleteThread,
      readSubagentTranscript,
      readCommandOutput,
      listExternalThreads,
      readExternalThread,
      stopAll,
      confirmThreadStopped,
      // One server runs every thread's agent, so its work can't be split.
      listProcesses: () =>
        manager.running.pipe(
          Effect.map((server) =>
            server?.pid ? [{ kind: "shared" as const, pid: server.pid }] : [],
          ),
        ),
      streamEvents: Stream.fromPubSub(runtimeEvents),
    } satisfies OpenCodeAdapterShape;
  });
}
