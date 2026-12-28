/**
 * CodexAdapterLive - Scoped live implementation for the Codex provider adapter.
 *
 * Wraps the typed Codex session runtime behind the `CodexAdapter` service
 * contract and maps runtime failures into the shared `ProviderAdapterError`
 * algebra.
 *
 * @module CodexAdapterLive
 */
import { computerStandbyKey } from "../../computerUse/platform.ts";
import {
  type ChatAttachment,
  type CanonicalItemType,
  type CanonicalRequestType,
  type CodexSettings,
  EventId,
  UserInputRequestedPayload,
  ProviderDriverKind,
  type ProviderEvent,
  type ProviderFailureCategory,
  type RuntimeUsageLimit,
  type ProviderExternalThreadCandidate,
  type ProviderExternalThreadSnapshot,
  type ProviderExternalThreadTranscriptMessage,
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  type ProviderTurnResend,
  type McpAppToolResult,
  type RuntimeMcpAppCall,
  SubagentMetadataUpdatedPayload,
  type ProviderRequestKind,
  type ProviderRealtimeAudioChunk,
  type ProviderSubagentTranscriptEntry,
  type ProviderSubagentTranscriptResult,
  type RuntimeThreadGoalSnapshot,
  type ThreadTokenUsageSnapshot,
  type ThreadUsageEstimate,
  type ProviderUserInputAnswers,
  RuntimeItemId,
  RuntimeRequestId,
  RuntimeTaskId,
  ProviderApprovalDecision,
  ThreadId,
  TurnId,
  type ProviderSteerTurnInput,
} from "@threadlines/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as EffectCodexSchema from "effect-codex-app-server/schema";

import { getModelSelectionStringOptionValue, normalizeModelSlug } from "@threadlines/shared/model";
import { renderThreadContextSeed, withContextSeedPreamble } from "@threadlines/shared/contextSeed";
import { isRootAgentPath } from "@threadlines/shared/subagentPath";
import { isMcpAppResourceUri, mcpToolUiFromMeta } from "@threadlines/shared/mcpApps";
import { resolveCodexAppServerServiceTier } from "../../codexServiceTier.ts";

import {
  ProviderAdapterRequestError,
  ProviderAdapterProcessError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
  ProviderAdapterValidationError,
  type ProviderAdapterError,
} from "../Errors.ts";
import { type CodexAdapterShape } from "../Services/CodexAdapter.ts";
import { addProviderAuthHint, isProviderAuthErrorMessage } from "../providerAuthHints.ts";
import { isAgentOutputEvent } from "../turnLatency.ts";
import {
  CODEX_SUGGESTION_PROMPT,
  inspectCodexSuggestionFromSample,
} from "./CodexPromptSuggestions.ts";
import { httpStatusFailureCategory, withFailureCategory } from "../providerFailureCategory.ts";
import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { buildFileAttachmentNote } from "../fileAttachmentPrompt.ts";
import { ServerConfig } from "../../config.ts";
import {
  TokenUsageTelemetry,
  tokenTotalsFromInclusiveInput,
} from "../../telemetry/TokenUsageTelemetry.ts";
import {
  CODEX_THREAD_SOURCE,
  CodexResumeCursorSchema,
  CodexSessionRuntimeThreadIdMissingError,
  makeCodexSessionRuntime,
  withCodexStartupSpan,
  type CodexGoalSettings,
  type CodexSessionRuntimeError,
  type CodexSessionRuntimeOptions,
  type CodexSessionRuntimeShape,
  type CodexStoredThread,
} from "./CodexSessionRuntime.ts";
import {
  borrowCodexSignIn,
  codexSignInHome,
  prepareCodexSideAnswerHome,
} from "../codexSideAnswerHome.ts";
import { removeSideRuntimeHome, sweepStaleSideRuntimeHomes } from "../sideRuntimeHome.ts";
import {
  exportCodexNativeSession,
  importCodexNativeSession,
} from "../Drivers/CodexNativeSession.ts";
import { type EventNdjsonLogger, makeEventNdjsonLogger } from "./EventNdjsonLogger.ts";
import { initializeCodexAppServerClient, makeCodexAppServerClient } from "./CodexProvider.ts";
import { holdLaunchGate, type LaunchGate } from "../managedRuntime/LaunchGate.ts";
import { makeAgentProcessLedger } from "../agentProcessLedger.ts";
import { sessionEnvironment } from "../sessionEnvironment.ts";
import { makeStandbyRegistry } from "../standbyWarmUp.ts";
import { mcpRoomEndpointUrl } from "../../mcp/McpHttpServer.ts";
import { roomSideKindOf, roomToolsFor } from "../../mcp/roomToolAccess.ts";

const isProviderAdapterValidationError = Schema.is(ProviderAdapterValidationError);
const isCodexAppServerProcessExitedError = Schema.is(CodexErrors.CodexAppServerProcessExitedError);
const isCodexAppServerTransportError = Schema.is(CodexErrors.CodexAppServerTransportError);
const isCodexSessionRuntimeThreadIdMissingError = Schema.is(
  CodexSessionRuntimeThreadIdMissingError,
);
const isCodexResumeCursorSchema = Schema.is(CodexResumeCursorSchema);

const PROVIDER = ProviderDriverKind.make("codex");
const CODEX_SUBAGENT_TRANSCRIPT_DEFAULT_LIMIT = 200;
const CODEX_SUBAGENT_TRANSCRIPT_TEXT_MAX_CHARS = 4_000;
const CODEX_SUBAGENT_TRANSCRIPT_OUTPUT_MAX_CHARS = 2_000;
const CODEX_SUBAGENT_TRANSCRIPT_TOOL_SUMMARY_MAX_CHARS = 1_000;
const CODEX_SUBAGENT_MAX_ANCESTRY_DEPTH = 32;
const CODEX_EXTERNAL_THREAD_PAGE_SIZE = 20;
const CODEX_EXTERNAL_THREAD_PAGE_SIZE_MAX = 50;
/**
 * Notifications that are one piece of a reasoning item, which its
 * `item/completed` carries whole. Reply, plan and output pieces are kept: an
 * item cut off mid-stream, or a command whose completed item drops its output,
 * has no whole copy.
 */
const CODEX_STREAM_FRAGMENT_METHODS: ReadonlySet<string> = new Set([
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
]);
const CODEX_EXTERNAL_THREAD_SOURCE_KINDS = [
  "cli",
  "vscode",
  "exec",
  "appServer",
  "unknown",
] as const;

type CodexStoredThreadItem = CodexStoredThread["turns"][number]["items"][number];
type CodexPaginatedThreadItem = EffectCodexSchema.V2ThreadItemsListResponse["data"][number]["item"];
type CodexListedThread = EffectCodexSchema.V2ThreadListResponse["data"][number];

function isoFromEpochSeconds(value: number): string {
  return new Date(value * 1_000).toISOString();
}

function normalizeCwdForComparison(value: string): string {
  const normalized = value.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function codexListedThreadSource(
  thread: CodexListedThread,
): ProviderExternalThreadCandidate["source"] {
  return typeof thread.source === "string" ? thread.source : "unknown";
}

function codexExternalThreadCandidate(input: {
  readonly instanceId: ProviderInstanceId;
  readonly thread: CodexListedThread;
  readonly canImport: boolean;
  readonly unavailableReason?: string | undefined;
}): ProviderExternalThreadCandidate {
  return {
    providerInstanceId: input.instanceId,
    providerThreadId: input.thread.id,
    sessionId: input.thread.sessionId,
    source: codexListedThreadSource(input.thread),
    name: input.thread.name?.trim() || null,
    preview: input.thread.preview,
    cwd: input.thread.cwd,
    cliVersion: input.thread.cliVersion,
    createdAt: isoFromEpochSeconds(input.thread.createdAt),
    updatedAt: isoFromEpochSeconds(input.thread.recencyAt ?? input.thread.updatedAt),
    status: input.thread.status.type,
    canImport: input.canImport,
    ...(input.unavailableReason ? { unavailableReason: input.unavailableReason } : {}),
  };
}

function codexUserInputText(
  content: Extract<CodexStoredThreadItem, { readonly type: "userMessage" }>,
): string {
  return content.content
    .map((part) => {
      switch (part.type) {
        case "text":
          return part.text;
        case "image":
          if ("imageRef" in part) return "[image]";
          return `[Image attachment: ${"url" in part ? part.url : part.fileId}]`;
        case "localImage":
          return `[Image attachment: ${part.path}]`;
        case "audio":
          return `[Audio attachment: ${"url" in part ? part.url : part.fileId}]`;
        case "localAudio":
          return `[Audio attachment: ${part.path}]`;
        case "skill":
          return `$${part.name}`;
        case "mention":
          return `@${part.name}`;
      }
    })
    .filter((part) => part.trim().length > 0)
    .join("\n");
}

function mapCodexExternalThreadMessages(
  thread: CodexStoredThread,
): ProviderExternalThreadTranscriptMessage[] {
  const messages: ProviderExternalThreadTranscriptMessage[] = [];
  for (const [turnIndex, turn] of thread.turns.entries()) {
    const turnStartedAt = turn.startedAt ?? thread.createdAt + turnIndex;
    for (const [itemIndex, item] of turn.items.entries()) {
      const createdAt = new Date(turnStartedAt * 1_000 + itemIndex).toISOString();
      if (item.type === "userMessage") {
        const text = codexUserInputText(item);
        if (text.trim().length > 0) {
          messages.push({
            providerItemId: item.id,
            providerTurnId: turn.id,
            role: "user",
            text,
            createdAt,
          });
        }
      } else if (item.type === "agentMessage" || item.type === "plan") {
        if (item.text.trim().length > 0) {
          messages.push({
            providerItemId: item.id,
            providerTurnId: turn.id,
            role: "assistant",
            text: item.text,
            createdAt,
          });
        }
      }
    }
  }
  return messages;
}

function externalThreadUnavailableReason(cause: unknown): string {
  const message = cause instanceof Error ? cause.message : String(cause);
  return message.toLowerCase().includes("paginated threads")
    ? "This session uses Codex's paginated history format, which Threadlines cannot import yet."
    : "Codex could not read this session's stored conversation.";
}

function capCodexTranscriptText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  return trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
}

function codexJsonPreview(value: unknown, maxChars: number): string {
  if (value === undefined || value === null) {
    return "";
  }
  try {
    const serialized = JSON.stringify(value, null, 2);
    return capCodexTranscriptText(serialized ?? String(value), maxChars);
  } catch {
    return capCodexTranscriptText(String(value), maxChars);
  }
}

function codexToolEntry(input: {
  readonly name: string;
  readonly summary?: string | undefined;
  readonly outputPreview?: string | undefined;
}): ProviderSubagentTranscriptEntry {
  const summary = capCodexTranscriptText(
    input.summary ?? "",
    CODEX_SUBAGENT_TRANSCRIPT_TOOL_SUMMARY_MAX_CHARS,
  );
  const outputPreview = capCodexTranscriptText(
    input.outputPreview ?? "",
    CODEX_SUBAGENT_TRANSCRIPT_OUTPUT_MAX_CHARS,
  );
  return {
    role: "assistant",
    text: "",
    toolUses: [{ name: input.name, summary }],
    ...(outputPreview.length > 0 ? { outputPreview } : {}),
  };
}

function codexMcpOutputPreview(
  result: Extract<CodexStoredThreadItem, { readonly type: "mcpToolCall" }>["result"],
): string {
  if (!result) {
    return "";
  }
  const text = result.content.flatMap((part) => {
    if (typeof part === "string") {
      return [part];
    }
    if (part && typeof part === "object" && "text" in part) {
      const candidate = (part as { readonly text?: unknown }).text;
      return typeof candidate === "string" ? [candidate] : [];
    }
    return [];
  });
  if (text.length > 0) {
    return text.join("\n");
  }
  return codexJsonPreview(result.structuredContent, CODEX_SUBAGENT_TRANSCRIPT_OUTPUT_MAX_CHARS);
}

function mapCodexStoredItem(
  item: CodexStoredThreadItem,
): ProviderSubagentTranscriptEntry | undefined {
  switch (item.type) {
    case "userMessage": {
      const text = item.content
        .map((content) => {
          switch (content.type) {
            case "text":
              return content.text;
            case "image":
              return "[image]";
            case "localImage":
              return `[local image: ${content.path}]`;
            case "audio":
              return "[audio]";
            case "localAudio":
              return `[local audio: ${content.path}]`;
            case "skill":
              return `[$${content.name} skill]`;
            case "mention":
              return `[@${content.name}]`;
          }
        })
        .join("\n");
      return {
        role: "user",
        text: capCodexTranscriptText(text, CODEX_SUBAGENT_TRANSCRIPT_TEXT_MAX_CHARS),
        toolUses: [],
      };
    }
    case "hookPrompt": {
      const text = item.fragments.map((fragment) => fragment.text).join("\n");
      return text.trim().length > 0
        ? {
            role: "system",
            text: capCodexTranscriptText(text, CODEX_SUBAGENT_TRANSCRIPT_TEXT_MAX_CHARS),
            toolUses: [],
          }
        : undefined;
    }
    case "agentMessage":
      return {
        role: "assistant",
        text: capCodexTranscriptText(item.text, CODEX_SUBAGENT_TRANSCRIPT_TEXT_MAX_CHARS),
        toolUses: [],
      };
    case "plan":
      return {
        role: "assistant",
        text: capCodexTranscriptText(item.text, CODEX_SUBAGENT_TRANSCRIPT_TEXT_MAX_CHARS),
        toolUses: [],
      };
    case "reasoning": {
      const text = item.summary?.join("\n") ?? "";
      return text.trim().length > 0
        ? {
            role: "thinking",
            text: capCodexTranscriptText(text, CODEX_SUBAGENT_TRANSCRIPT_TEXT_MAX_CHARS),
            toolUses: [],
          }
        : undefined;
    }
    case "commandExecution":
      return codexToolEntry({
        name: "shell_command",
        summary: item.command,
        ...(item.aggregatedOutput ? { outputPreview: item.aggregatedOutput } : {}),
      });
    case "fileChange":
      return codexToolEntry({
        name: "apply_patch",
        summary: item.changes.map((change) => `${change.kind} ${change.path}`).join(", "),
      });
    case "mcpToolCall":
      return codexToolEntry({
        name: `${item.server}.${item.tool}`,
        summary: codexJsonPreview(item.arguments, CODEX_SUBAGENT_TRANSCRIPT_TOOL_SUMMARY_MAX_CHARS),
        outputPreview: item.error?.message ?? codexMcpOutputPreview(item.result),
      });
    case "dynamicToolCall":
      return codexToolEntry({
        name: item.namespace ? `${item.namespace}.${item.tool}` : item.tool,
        summary: codexJsonPreview(item.arguments, CODEX_SUBAGENT_TRANSCRIPT_TOOL_SUMMARY_MAX_CHARS),
        outputPreview: (item.contentItems ?? [])
          .map((content) => {
            switch (content.type) {
              case "inputText":
                return content.text;
              case "inputImage":
                return `[image: ${content.imageUrl}]`;
              case "inputAudio":
                return `[audio: ${content.audioUrl}]`;
            }
          })
          .join("\n"),
      });
    case "collabAgentToolCall":
      return codexToolEntry({
        name: item.tool,
        summary: item.prompt ?? item.receiverThreadIds.join(", "),
      });
    case "subAgentActivity":
      return codexToolEntry({
        name: "subagent",
        summary: `${item.kind}: ${item.agentPath}`,
      });
    case "webSearch":
      return codexToolEntry({ name: "web_search", summary: item.query });
    case "imageView":
      return codexToolEntry({ name: "view_image", summary: item.path });
    case "sleep":
      return codexToolEntry({ name: "sleep", summary: `${item.durationMs} ms` });
    case "imageGeneration":
      // Codex 0.164+ can store the picture as an attachment (`fileId`) and send
      // no inline `result`; the saved file path is then the useful preview.
      return codexToolEntry({
        name: "image_generation",
        summary: item.revisedPrompt ?? item.status,
        outputPreview: ("result" in item ? item.result : undefined) || item.savedPath || undefined,
      });
    case "enteredReviewMode":
      return { role: "system", text: item.review, toolUses: [] };
    case "exitedReviewMode":
      return { role: "system", text: item.review, toolUses: [] };
    case "contextCompaction":
      return { role: "system", text: "Context compacted", toolUses: [] };
  }
}

export function mapCodexSubagentTranscript(
  thread: CodexStoredThread,
  options?: {
    readonly limit?: number;
    readonly offset?: number;
    readonly fromEnd?: boolean;
  },
): ProviderSubagentTranscriptResult {
  // Codex stamps a time per turn rather than per item, and a forked child's
  // first turn is a synthetic replay of the history it inherited (`turn.id` is
  // literally "rollout-2"), which carries no times at all. Its entries are the
  // agent's opening words, so leaving them blank reads as the transcript's
  // timestamps being shifted a row. The thread's own creation time is the
  // honest stand-in: it is a required field, and it lands a second or two
  // before the replayed turn's real records.
  const threadStartedAt = Number.isFinite(thread.createdAt)
    ? isoFromEpochSeconds(thread.createdAt)
    : undefined;
  // Codex spawns a subagent by forking its parent, so the child inherits the
  // parent's conversation and replays it at the head of its own history. None
  // of it is the child's work: the replayed user message is what the operator
  // typed to the main thread, which the panel then labelled as the instruction
  // this agent was given, and the replayed assistant message is the main
  // thread's own reply attributed to the child.
  //
  // The inheritance arrives in two shapes, and only one of them is timeless: an
  // older block Codex ids `rollout-N` with no times at all, and the parent turn
  // that was live at the moment of the fork, which carries an ordinary id and a
  // real `startedAt` -- from *before* this thread existed. What separates them
  // from the child's own work is therefore not the ids or the missing times but
  // the clock: a turn that started before the child was created cannot be the
  // child's. Measured against two real forks, own work begins one and two
  // seconds after `createdAt`, so the comparison is strict rather than fuzzy.
  const forkedThreadCreatedAt = Number.isFinite(thread.createdAt) ? thread.createdAt : null;
  const firstOwnTurnIndex =
    thread.forkedFromId && forkedThreadCreatedAt !== null
      ? thread.turns.findIndex(
          (turn) =>
            turn.startedAt !== undefined &&
            turn.startedAt !== null &&
            turn.startedAt >= forkedThreadCreatedAt,
        )
      : 0;
  // No turn of the child's own leaves nothing to tell the inheritance from, so
  // the thread keeps every turn rather than losing its only content.
  const ownTurns = firstOwnTurnIndex > 0 ? thread.turns.slice(firstOwnTurnIndex) : thread.turns;
  const entries = ownTurns.flatMap((turn) =>
    turn.items.flatMap((item) => {
      const entry = mapCodexStoredItem(item);
      if (entry === undefined) {
        return [];
      }
      const at =
        turn.startedAt !== undefined && turn.startedAt !== null
          ? isoFromEpochSeconds(turn.startedAt)
          : threadStartedAt;
      return [{ ...entry, ...(at === undefined ? {} : { at }) }];
    }),
  );
  const limit =
    options?.limit !== undefined && options.limit > 0
      ? options.limit
      : CODEX_SUBAGENT_TRANSCRIPT_DEFAULT_LIMIT;
  const offset = options?.fromEnd
    ? Math.max(0, entries.length - limit)
    : Math.min(options?.offset ?? 0, entries.length);
  const page = entries.slice(offset, offset + limit);
  return {
    entries: page,
    truncated: offset > 0 || offset + page.length < entries.length,
    agent: { id: thread.id, directInput: mapCodexSubagentDirectInput(thread) },
    offset,
    totalEntries: entries.length,
  };
}

function readCodexThreadSpawnMetadata(
  thread: CodexStoredThread,
):
  | { readonly parentThreadId: string; readonly depth: number; readonly agentRole?: string }
  | undefined {
  const source = thread.source;
  if (typeof source !== "object" || !("subAgent" in source)) {
    return undefined;
  }
  const subAgent = source.subAgent;
  if (typeof subAgent !== "object" || !("thread_spawn" in subAgent)) {
    return undefined;
  }
  const spawn = subAgent.thread_spawn;
  return {
    parentThreadId: spawn.parent_thread_id,
    depth: spawn.depth,
    ...(spawn.agent_role?.trim() ? { agentRole: spawn.agent_role } : {}),
  };
}

function mapCodexSubagentDirectInput(thread: CodexStoredThread) {
  return thread.canAcceptDirectInput === true
    ? ("available" as const)
    : thread.canAcceptDirectInput === false
      ? ("parentOnly" as const)
      : ("unknown" as const);
}

function mapCodexSubagentIdentity(thread: CodexStoredThread) {
  const spawn = readCodexThreadSpawnMetadata(thread);
  const agentType = thread.agentRole?.trim() || spawn?.agentRole;
  const description = thread.preview?.trim() ?? "";
  return {
    id: thread.id,
    ...(agentType ? { agentType } : {}),
    ...(description ? { description } : {}),
    ...(spawn ? { spawnDepth: spawn.depth } : {}),
    directInput: mapCodexSubagentDirectInput(thread),
  };
}

function mapCodexPaginatedTranscriptEntries(
  items: ReadonlyArray<CodexPaginatedThreadItem>,
): ReadonlyArray<ProviderSubagentTranscriptEntry> {
  return items.flatMap((item) => {
    const mapped = mapCodexStoredItem(item);
    return mapped === undefined ? [] : [{ ...mapped, id: item.id }];
  });
}

/** Prefer the canonical parentThreadId, with the source metadata retained by
 * older app-server versions as a compatibility fallback. */
export function readCodexSubagentParentThreadId(thread: CodexStoredThread): string | undefined {
  if (thread.parentThreadId?.trim()) {
    return thread.parentThreadId;
  }
  return readCodexThreadSpawnMetadata(thread)?.parentThreadId;
}

function providerErrorClass(message: string): "authentication_error" | "provider_error" {
  return isProviderAuthErrorMessage(message) ? "authentication_error" : "provider_error";
}

/** Codex's connection failures, which may carry the upstream HTTP status. */
const CODEX_CONNECTION_ERROR_CODES = [
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
  "responseTooManyFailedAttempts",
] as const;

/**
 * The failure category Codex's `codexErrorInfo` names. Only codes listed here
 * count: the protocol also allows arbitrary strings and objects, which leave
 * the category unset.
 */
export function codexFailureCategory(info: unknown): ProviderFailureCategory | undefined {
  if (typeof info === "string") {
    switch (info) {
      case "contextWindowExceeded":
        return "context_length";
      case "sessionBudgetExceeded":
        return "execution_limit";
      case "usageLimitExceeded":
      case "apiKeySpendLimitExceeded":
      case "projectSpendLimitExceeded":
      case "organizationSpendLimitExceeded":
      case "gatewaySpendLimitExceeded":
      case "rateLimitExceeded":
        return "rate_limit";
      case "serverOverloaded":
      case "flexUnavailable":
      // Capacity the account's policy allows is used up; Codex retries it
      // like an overload and says to try again later.
      case "policyCapacityUnavailable":
        return "overloaded";
      case "modelNotFound":
        return "model_unavailable";
      case "internalServerError":
        return "server_error";
      case "unauthorized":
        return "auth";
      case "badRequest":
        return "validation";
      case "cyberPolicy":
      case "misalignmentPolicyViolation":
        return "refusal";
      case "tooManyDenials":
      case "sandboxError":
        return "permission";
      default:
        return undefined;
    }
  }
  if (typeof info !== "object" || info === null) return undefined;
  if ("activeTurnNotSteerable" in info) return "validation";
  const connectionCode = CODEX_CONNECTION_ERROR_CODES.find((code) => code in info);
  if (connectionCode === undefined) return undefined;
  const detail: unknown = (info as Record<string, unknown>)[connectionCode];
  const status =
    typeof detail === "object" && detail !== null && "httpStatusCode" in detail
      ? detail.httpStatusCode
      : undefined;
  return httpStatusFailureCategory(typeof status === "number" ? status : undefined) ?? "network";
}

export interface CodexAdapterLiveOptions {
  readonly instanceId?: ProviderInstanceId;
  readonly environment?: NodeJS.ProcessEnv;
  readonly makeRuntime?: (
    options: CodexSessionRuntimeOptions,
  ) => Effect.Effect<
    CodexSessionRuntimeShape,
    CodexSessionRuntimeError,
    ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
  >;
  readonly makeAppServerClient?: (input: {
    readonly binaryPath: string;
    readonly homePath?: string;
    readonly cwd: string;
    readonly environment?: NodeJS.ProcessEnv;
  }) => Effect.Effect<
    CodexClient.CodexAppServerClientShape,
    CodexErrors.CodexAppServerError,
    Scope.Scope
  >;
  readonly nativeEventLogPath?: string;
  readonly nativeEventLogger?: EventNdjsonLogger;
  readonly publishRealtimeAudio?: (
    threadId: ThreadId,
    audio: ProviderRealtimeAudioChunk,
  ) => Effect.Effect<void>;
  readonly releaseRealtimeAudio?: (threadId: ThreadId) => Effect.Effect<void>;
  /**
   * Invoked whenever the app-server pushes a rolling rate-limit update. The
   * driver folds these into the instance's provider snapshot so account
   * usage updates live instead of waiting for the next probe.
   */
  readonly onAccountRateLimitsUpdated?: (
    rateLimits: EffectCodexSchema.V2AccountRateLimitsUpdatedNotification["rateLimits"],
  ) => Effect.Effect<void>;
  /**
   * Invoked after a live non-lockdown session reports `skills/changed` (or
   * `noteExtensionsChanged` fires with an open session) and `skills/list`
   * returns updated metadata.
   */
  readonly onSkillsUpdated?: (
    response: EffectCodexSchema.V2SkillsListResponse,
    cwd: string,
  ) => Effect.Effect<void>;
  /**
   * Invoked when a live non-lockdown session reports `app/list/updated`, so
   * cached Codex app inventory entries for this instance can be invalidated.
   */
  readonly onAppListUpdated?: () => Effect.Effect<void>;
  /**
   * Invoked when `noteExtensionsChanged` runs, so instance-level extension
   * caches (such as Codex's app directory cache) are invalidated right away.
   */
  readonly onExtensionsChanged?: () => Effect.Effect<void>;
  /** Debounce window for coalescing bursts of `skills/changed` notifications. */
  readonly skillsChangedDebounce?: Duration.Input;
  /**
   * The usage limit this instance's account is stopped on, from the driver's
   * merged usage reading: Codex's usage-limit error doesn't carry its reset.
   */
  readonly readUsageLimit?: Effect.Effect<RuntimeUsageLimit | undefined>;
  /**
   * Held by every session while it runs. A workspace switch closes it: no
   * session starts, and the running ones are stopped and waited out, so none
   * keeps the old workspace's sign-in.
   */
  readonly launchGate?: LaunchGate;
  /**
   * Codex suggests the user's next message after a turn they started
   * (CodexPromptSuggestions), when the driver says it may now (its setting,
   * the account's usage), asking for the reasoning `effortFor` names for the
   * turn's model.
   */
  readonly promptSuggestions?: {
    readonly shouldSuggest: Effect.Effect<boolean>;
    readonly effortFor: (model: string | undefined) => Effect.Effect<string | undefined>;
  };
}

/** A session's suggestions: the turns to suggest after, and the one being made. */
interface CodexSuggestionState {
  readonly allowed: boolean;
  /** Turns whose reply waits for a person, with the model each runs on, until they end. */
  readonly awaiting: Map<
    TurnId,
    {
      readonly model: string | undefined;
      readonly fallbackModel?: string | undefined;
      readonly ready: Effect.Effect<boolean>;
    }
  >;
  /**
   * The last few turns that ended before `sendTurn` had their id to mark
   * them (a turn quicker than its own start reply), so it still can.
   */
  readonly endedUnmarked: Map<TurnId, { readonly completed: boolean; readonly eventId: EventId }>;
  making: Fiber.Fiber<void, never> | undefined;
}

/** How many unmarked endings a session keeps for a `sendTurn` still on its way back. */
const ENDED_UNMARKED_KEPT = 8;

/** Per-session cache of Codex's latest context snapshot and server-estimated thread spend. */
interface CodexThreadUsageState {
  generation: number;
  providerThreadId: string | undefined;
  latestSnapshot: ThreadTokenUsageSnapshot | undefined;
  latestThreadUsage: ThreadUsageEstimate | undefined;
  reading: Fiber.Fiber<void, never> | undefined;
}

const CODEX_THREAD_USAGE_READ_TIMEOUT = Duration.seconds(5);

// Codex chooses a decoder by extension. WebM and Ogg can also carry video.
function isCodexAudioFile(attachment: ChatAttachment): boolean {
  if (attachment.type !== "file" || attachment.kind !== "other") return false;
  const mime = attachment.mimeType.toLowerCase();
  return mime.startsWith("audio/")
    ? /\.(wav|mp3|m4a|webm|ogg)$/iu.test(attachment.name)
    : mime === "application/octet-stream" && /\.(wav|mp3|m4a)$/iu.test(attachment.name);
}

interface CodexAdapterSessionContext {
  readonly threadId: ThreadId;
  readonly scope: Scope.Closeable;
  readonly runtime: CodexSessionRuntimeShape;
  readonly eventFiber: Fiber.Fiber<void, never>;
  // Rendered cross-driver handoff preamble, prepended to the first turn's input
  // and cleared once consumed. Set only when a session starts from a context
  // seed (no native resume).
  pendingContextSeedText: string | undefined;
  stopped: boolean;
  /** A room's side answer: never asked to act for the user's own Codex. */
  readonly lockdown: boolean;
  /** Last extension generation applied on this live app-server process. */
  extensionsGeneration: number;
  readonly turnProgress: CodexTurnProgress;
  readonly suggestions: CodexSuggestionState;
  readonly threadUsage: CodexThreadUsageState;
}

/** What this runtime's turns have done so far, for `resendTurn`. */
interface CodexTurnProgress {
  /** The turn `sendTurn` last started, with its leave to be sent again. */
  sent?: { readonly turnId: TurnId; readonly resend?: ProviderTurnResend };
  /** Turns the agent has answered in, or someone has steered into. */
  readonly workedTurnIds: Set<TurnId>;
  /** Turns observed on this live session (started, sent, or completed) for late token attribution. */
  readonly observedTurnIds: Set<TurnId>;
  /** Model associated with each turn (including reroutes), so late usage matches its turn's model. */
  readonly modelByTurnId: Map<TurnId, string>;
  /** Most recently requested or reported model for this session's turns. */
  activeModel?: string | undefined;
}

function mapCodexRuntimeError(
  threadId: ThreadId,
  method: string,
  error: CodexSessionRuntimeError,
): ProviderAdapterError {
  if (isCodexAppServerProcessExitedError(error) || isCodexAppServerTransportError(error)) {
    return new ProviderAdapterSessionClosedError({
      provider: PROVIDER,
      threadId,
      cause: error,
    });
  }

  if (isCodexSessionRuntimeThreadIdMissingError(error)) {
    return new ProviderAdapterSessionNotFoundError({
      provider: PROVIDER,
      threadId,
      cause: error,
    });
  }

  return new ProviderAdapterRequestError({
    provider: PROVIDER,
    method,
    detail: error.message,
    cause: error,
  });
}

type CodexLifecycleItem =
  | EffectCodexSchema.V2ItemStartedNotification["item"]
  | EffectCodexSchema.V2ItemCompletedNotification["item"];

type CodexSubAgentActivityItem = Extract<CodexLifecycleItem, { readonly type: "subAgentActivity" }>;

type CodexToolUserInputQuestion =
  | EffectCodexSchema.ServerRequest__ToolRequestUserInputQuestion
  | EffectCodexSchema.ToolRequestUserInputParams__ToolRequestUserInputQuestion;

const ApprovalDecisionPayload = Schema.Struct({
  decision: ProviderApprovalDecision,
});

const payloadPredicateCache = new WeakMap<object, (input: unknown) => boolean>();

function readPayload<A>(
  schema: Schema.Schema<A>,
  payload: ProviderEvent["payload"],
): A | undefined {
  let isPayload = payloadPredicateCache.get(schema);
  if (isPayload === undefined) {
    isPayload = Schema.is(schema);
    payloadPredicateCache.set(schema, isPayload);
  }
  return isPayload(payload) ? (payload as A) : undefined;
}

function trimText(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

const FATAL_CODEX_STDERR_SNIPPETS = ["failed to connect to websocket"];

function isFatalCodexProcessStderrMessage(message: string): boolean {
  const normalized = message.toLowerCase();
  return FATAL_CODEX_STDERR_SNIPPETS.some((snippet) => normalized.includes(snippet));
}

function optionalNonNegativeInt(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function normalizeCodexThreadUsageEstimate(
  threadUsage: EffectCodexSchema.V2GetAccountTokenUsageResponse__ThreadUsage | null | undefined,
): ThreadUsageEstimate | undefined {
  if (!threadUsage) return undefined;
  const estimatedUsageCreditsMicros = optionalNonNegativeInt(
    threadUsage.estimatedUsageCreditsMicros,
  );
  if (estimatedUsageCreditsMicros === undefined) return undefined;
  const estimatedUsageUsdMicros = optionalNonNegativeInt(threadUsage.estimatedUsageUsdMicros);
  const nativeUsageUsdMicros = optionalNonNegativeInt(threadUsage.nativeUsageUsdMicros);
  const groups = (threadUsage.groups ?? []).flatMap((group) => {
    const groupCredits = optionalNonNegativeInt(group.estimatedUsageCreditsMicros);
    if (groupCredits === undefined) return [];
    const model = trimText(group.model);
    const reasoningEffort = trimText(group.reasoningEffort);
    const speed = trimText(group.speed);
    const inputTokens = optionalNonNegativeInt(group.inputTokens);
    const cachedInputTokens = optionalNonNegativeInt(group.cachedInputTokens);
    const netNewInputTokens = optionalNonNegativeInt(group.netNewInputTokens);
    const outputTokens = optionalNonNegativeInt(group.outputTokens);
    const totalTokens = optionalNonNegativeInt(group.totalTokens);
    return [
      {
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(speed ? { speed } : {}),
        estimatedUsageCreditsMicros: groupCredits,
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
        ...(netNewInputTokens !== undefined ? { netNewInputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
      },
    ];
  });
  if (
    estimatedUsageCreditsMicros === 0 &&
    estimatedUsageUsdMicros === undefined &&
    nativeUsageUsdMicros === undefined &&
    groups.length === 0
  ) {
    return undefined;
  }
  return {
    estimatedUsageCreditsMicros,
    ...(estimatedUsageUsdMicros !== undefined ? { estimatedUsageUsdMicros } : {}),
    ...(nativeUsageUsdMicros !== undefined ? { nativeUsageUsdMicros } : {}),
    groups,
  };
}

function normalizeCodexTokenUsage(
  usage: EffectCodexSchema.V2ThreadTokenUsageUpdatedNotification["tokenUsage"],
): ThreadTokenUsageSnapshot | undefined {
  const totalProcessedTokens = usage.total.totalTokens;
  const usedTokens = usage.last.totalTokens;
  if (usedTokens === undefined || usedTokens <= 0) {
    return undefined;
  }

  const maxTokens = usage.modelContextWindow ?? undefined;
  // Cumulative fields come from `total` (session-wide, matching the Claude
  // adapter's semantics); the `last*` fields stay on the latest turn. usedTokens
  // remains `last.totalTokens` because that is the current context size.
  const inputTokens = usage.total.inputTokens;
  const cachedInputTokens = usage.total.cachedInputTokens;
  const outputTokens = usage.total.outputTokens;
  const reasoningOutputTokens = usage.total.reasoningOutputTokens;
  const lastInputTokens = usage.last.inputTokens;
  const lastCachedInputTokens = usage.last.cachedInputTokens;
  const lastOutputTokens = usage.last.outputTokens;
  const lastReasoningOutputTokens = usage.last.reasoningOutputTokens;

  return {
    usedTokens,
    ...(totalProcessedTokens !== undefined && totalProcessedTokens > usedTokens
      ? { totalProcessedTokens }
      : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    ...(usedTokens !== undefined ? { lastUsedTokens: usedTokens } : {}),
    ...(lastInputTokens !== undefined ? { lastInputTokens } : {}),
    ...(lastCachedInputTokens !== undefined ? { lastCachedInputTokens } : {}),
    ...(lastOutputTokens !== undefined ? { lastOutputTokens } : {}),
    ...(lastReasoningOutputTokens !== undefined ? { lastReasoningOutputTokens } : {}),
    compactsAutomatically: true,
  };
}

interface CodexCumulativeTokenTotals {
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheWriteInputTokens: number;
  readonly outputTokens: number;
  readonly reasoningOutputTokens: number;
  readonly totalTokens: number;
}

function readCodexCumulativeTotals(
  raw: EffectCodexSchema.V2ThreadTokenUsageUpdatedNotification["tokenUsage"]["total"],
): CodexCumulativeTokenTotals {
  const inputTokens = Math.max(0, Math.round(raw.inputTokens ?? 0));
  const cachedInputTokens = Math.max(0, Math.round(raw.cachedInputTokens ?? 0));
  const cacheWriteInputTokens = Math.max(0, Math.round(raw.cacheWriteInputTokens ?? 0));
  const outputTokens = Math.max(0, Math.round(raw.outputTokens ?? 0));
  const reasoningOutputTokens = Math.max(0, Math.round(raw.reasoningOutputTokens ?? 0));
  const totalTokens = Math.max(
    inputTokens + outputTokens,
    Math.round(raw.totalTokens ?? inputTokens + outputTokens),
  );
  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
}

function maxCodexCumulativeTotals(
  a: CodexCumulativeTokenTotals,
  b: CodexCumulativeTokenTotals,
): CodexCumulativeTokenTotals {
  return {
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    cachedInputTokens: Math.max(a.cachedInputTokens, b.cachedInputTokens),
    cacheWriteInputTokens: Math.max(a.cacheWriteInputTokens, b.cacheWriteInputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
    reasoningOutputTokens: Math.max(a.reasoningOutputTokens, b.reasoningOutputTokens),
    totalTokens: Math.max(a.totalTokens, b.totalTokens),
  };
}

function extractCodexTokenUsageDelta(
  lastByThread: Map<string, CodexCumulativeTokenTotals>,
  key: string,
  usage: EffectCodexSchema.V2ThreadTokenUsageUpdatedNotification["tokenUsage"],
  allowLocalAccounting: boolean,
) {
  const currentTotal = readCodexCumulativeTotals(usage.total);
  const prev = lastByThread.get(key);

  if (!allowLocalAccounting) {
    // Replayed or unknown-turn notifications before/outside any live turn only
    // advance the monotonic high-water baseline so an out-of-order replay never
    // counts historical spend or rewinds the baseline backward.
    lastByThread.set(key, prev ? maxCodexCumulativeTotals(prev, currentTotal) : currentTotal);
    return null;
  }

  lastByThread.set(key, currentTotal);

  const lastDelta = tokenTotalsFromInclusiveInput({
    inputTokens: usage.last.inputTokens,
    cachedInputTokens: usage.last.cachedInputTokens,
    cacheCreationTokens: usage.last.cacheWriteInputTokens,
    outputTokens: usage.last.outputTokens,
    reasoningTokens: usage.last.reasoningOutputTokens,
  });

  if (prev === undefined) {
    return lastDelta;
  }

  const totalReset =
    currentTotal.totalTokens < prev.totalTokens ||
    currentTotal.inputTokens < prev.inputTokens ||
    currentTotal.outputTokens < prev.outputTokens;
  if (totalReset) {
    return lastDelta;
  }

  const dInput = currentTotal.inputTokens - prev.inputTokens;
  const dCached = Math.max(0, currentTotal.cachedInputTokens - prev.cachedInputTokens);
  const dCacheWrite = Math.max(0, currentTotal.cacheWriteInputTokens - prev.cacheWriteInputTokens);
  const dOutput = currentTotal.outputTokens - prev.outputTokens;
  const dReasoning = Math.max(0, currentTotal.reasoningOutputTokens - prev.reasoningOutputTokens);
  if (dInput === 0 && dCached === 0 && dCacheWrite === 0 && dOutput === 0 && dReasoning === 0) {
    return null;
  }
  const clampedCached = Math.min(dInput, dCached);
  const clampedCacheWrite = Math.min(Math.max(0, dInput - clampedCached), dCacheWrite);
  return tokenTotalsFromInclusiveInput({
    inputTokens: dInput,
    cachedInputTokens: clampedCached,
    cacheCreationTokens: clampedCacheWrite,
    outputTokens: dOutput,
    reasoningTokens: dReasoning,
  });
}

const MAX_CODEX_TURN_MODELS = 50;
function rememberCodexTurnModel(map: Map<TurnId, string>, turnId: TurnId, model: string): void {
  map.delete(turnId);
  map.set(turnId, model);
  if (map.size > MAX_CODEX_TURN_MODELS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
    }
  }
}

/** Codex stamps goal timestamps as int64 epoch values without documenting the
 *  unit. Disambiguate on magnitude: values >= 1e12 can only be milliseconds
 *  (as seconds they'd be past year 33000), smaller values only seconds. */
function codexEpochToIso(value: number): string {
  const millis = value > 1_000_000_000_000 ? value : value * 1000;
  return new Date(millis).toISOString();
}

function normalizeCodexThreadGoal(
  goal: EffectCodexSchema.V2ThreadGoalUpdatedNotification["goal"],
): RuntimeThreadGoalSnapshot {
  return {
    objective: goal.objective,
    status: goal.status,
    ...(goal.tokenBudget !== undefined ? { tokenBudget: goal.tokenBudget } : {}),
    tokensUsed: goal.tokensUsed,
    timeUsedSeconds: goal.timeUsedSeconds,
    createdAt: codexEpochToIso(goal.createdAt),
    updatedAt: codexEpochToIso(goal.updatedAt),
  };
}

function toTurnStatus(
  value: EffectCodexSchema.V2TurnCompletedNotification["turn"]["status"] | "cancelled",
): "completed" | "failed" | "cancelled" | "interrupted" {
  switch (value) {
    case "completed":
    case "failed":
    case "cancelled":
    case "interrupted":
      return value;
    default:
      return "completed";
  }
}

function normalizeItemType(raw: string | undefined | null): string {
  const type = trimText(raw);
  if (!type) return "item";
  return type
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[._/-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function toCanonicalItemType(raw: string | undefined | null): CanonicalItemType {
  const type = normalizeItemType(raw);
  if (type.includes("user")) return "user_message";
  if (type.includes("agent message") || type.includes("assistant")) return "assistant_message";
  if (type.includes("reasoning") || type.includes("thought")) return "reasoning";
  if (type.includes("plan") || type.includes("todo")) return "plan";
  if (type.includes("command")) return "command_execution";
  if (type.includes("file change") || type.includes("patch") || type.includes("edit"))
    return "file_change";
  if (type.includes("mcp")) return "mcp_tool_call";
  if (type === "sleep" || type.includes("dynamic tool")) return "dynamic_tool_call";
  if (type.includes("sub agent activity")) return "collab_agent_tool_call";
  if (type.includes("collab")) return "collab_agent_tool_call";
  if (type.includes("web search")) return "web_search";
  if (type.includes("image")) return "image_view";
  if (type.includes("entered review") || type.includes("review entered")) {
    return "review_entered";
  }
  if (type.includes("exited review") || type.includes("review exited")) {
    return "review_exited";
  }
  if (type.includes("compact")) return "context_compaction";
  if (type.includes("error")) return "error";
  return "unknown";
}

function canonicalSubAgentActivityItem(item: CodexSubAgentActivityItem): Record<string, unknown> {
  // A message to an idle agent also emits "interacted". Only the child's
  // turn lifecycle can tell us whether that interaction started more work.
  if (item.kind === "interacted") return item;
  // "completed" (Codex 0.150+) and "interrupted" both end the agent; only the
  // first is a clean finish.
  const running = item.kind === "started";
  return {
    ...item,
    // Codex 0.163+ reports the model and effort it resolved when it created
    // the agent. On a collab item `model` otherwise means the one the launcher
    // asked for, so name where these came from.
    ...(trimText(item.model) ? { modelSource: "provider" } : {}),
    ...(item.reasoningEffort ? { reasoningEffortSource: "provider" } : {}),
    // Keep the native fields above while exposing the stable collab-agent
    // fields consumed by projections shared across providers.
    tool: item.kind === "started" ? "spawnAgent" : "closeAgent",
    status: running ? "inProgress" : "completed",
    receiverThreadIds: [item.agentThreadId],
    agentsStates: {
      [item.agentThreadId]: {
        status: running ? "running" : item.kind === "interrupted" ? "interrupted" : "completed",
      },
    },
  };
}

function canonicalItemLifecycleData(
  payload:
    | EffectCodexSchema.V2ItemStartedNotification
    | EffectCodexSchema.V2ItemCompletedNotification,
  item: CodexLifecycleItem,
): unknown {
  if (item.type !== "subAgentActivity") {
    return payload;
  }

  return {
    ...payload,
    item: canonicalSubAgentActivityItem(item),
  };
}

function itemTitle(itemType: CanonicalItemType): string | undefined {
  switch (itemType) {
    case "assistant_message":
      return "Assistant message";
    case "user_message":
      return "User message";
    case "reasoning":
      return "Reasoning";
    case "plan":
      return "Plan";
    case "command_execution":
      return "Ran command";
    case "file_change":
      return "File change";
    case "mcp_tool_call":
      return "MCP tool call";
    case "dynamic_tool_call":
      return "Tool call";
    case "collab_agent_tool_call":
      return "Subagent task";
    case "web_search":
      return "Web search";
    case "image_view":
      return "Image view";
    case "review_entered":
      return "Review started";
    case "review_exited":
      return "Review completed";
    case "error":
      return "Error";
    default:
      return undefined;
  }
}

/** How a finished item ended, in Codex's own words: a command that exited
 *  non-zero or a tool call that errored is failed, and a step the user turned
 *  down is declined. Anything else that finished is completed; an agent spawn
 *  call can finish while its agent still runs, so "inProgress" is not kept. */
function completedItemStatus(item: CodexLifecycleItem): "completed" | "failed" | "declined" {
  if (!("status" in item)) {
    return "completed";
  }
  return item.status === "failed" || item.status === "declined" ? item.status : "completed";
}

function itemDetail(item: CodexLifecycleItem): string | undefined {
  if (item.type === "sleep") return `sleep ${item.durationMs} ms`;
  if (item.type === "webSearch") return trimText(item.query);
  const candidates = [
    "command" in item ? item.command : undefined,
    "title" in item ? item.title : undefined,
    "summary" in item ? item.summary : undefined,
    "text" in item ? item.text : undefined,
    "review" in item ? item.review : undefined,
    "path" in item ? item.path : undefined,
    "prompt" in item ? item.prompt : undefined,
  ];
  for (const candidate of candidates) {
    const trimmed = typeof candidate === "string" ? trimText(candidate) : undefined;
    if (!trimmed) continue;
    return trimmed;
  }
  return undefined;
}

function basenameFromPath(path: string | undefined | null): string | undefined {
  const trimmed = trimText(path);
  if (!trimmed) {
    return undefined;
  }
  const parts = trimmed.split(/[\\/]/u);
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (part) {
      return part;
    }
  }
  return trimmed;
}

function hookOutputText(
  entries: ReadonlyArray<{ readonly kind: string; readonly text: string }> | undefined,
): string | undefined {
  const text = entries
    ?.map((entry) => trimText(entry.text))
    .filter((entry): entry is string => entry !== undefined)
    .join("\n");
  return trimText(text);
}

function hookOutcomeFromStatus(status: string | undefined): "success" | "error" | "cancelled" {
  switch (status) {
    case "completed":
      return "success";
    case "stopped":
      return "cancelled";
    default:
      return "error";
  }
}

function firstStringField(value: unknown, fields: ReadonlyArray<string>): string | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const field of fields) {
    const trimmed = trimText(typeof record[field] === "string" ? record[field] : undefined);
    if (trimmed) {
      return trimmed;
    }
  }
  return undefined;
}

function summarizeReviewAction(action: unknown): string | undefined {
  return firstStringField(action, ["type", "kind", "name", "command", "tool"]);
}

type ApprovalReviewStatus =
  EffectCodexSchema.V2ItemGuardianApprovalReviewCompletedNotification["review"]["status"];

function approvalReviewTaskStatus(
  status: ApprovalReviewStatus,
): "completed" | "failed" | "stopped" {
  if (status === "approved") {
    return "completed";
  }
  if (status === "aborted") {
    return "stopped";
  }
  return "failed";
}

function approvalReviewSummary(status: ApprovalReviewStatus, action: string | undefined): string {
  const target = action ? ` ${action}` : " request";
  switch (status) {
    case "approved":
      return `Auto-approved${target}`;
    case "denied":
      return `Auto-review denied${target}`;
    case "timedOut":
      return `Auto-review timed out for${target}`;
    case "aborted":
      return `Auto-review stopped for${target}`;
    case "inProgress":
      return `Auto-review ended without a decision for${target}`;
  }
}

function summarizePatchChanges(
  changes: ReadonlyArray<{ readonly kind: unknown; readonly path: string }>,
): string {
  if (changes.length === 0) {
    return "Patch updated";
  }
  const [first] = changes;
  const suffix = changes.length > 1 ? ` +${changes.length - 1} more` : "";
  return `${String(first?.kind ?? "updated")} ${first?.path ?? "file"}${suffix}`;
}

function rawResponseItemId(item: unknown): string | undefined {
  if (!item || typeof item !== "object") {
    return undefined;
  }
  const record = item as Record<string, unknown>;
  for (const key of ["id", "call_id"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return undefined;
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function parseJsonRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  try {
    return recordValue(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function rawSpawnAgentMetadata(
  item: unknown,
): (SubagentMetadataUpdatedPayload & { readonly callId: string }) | undefined {
  const record = recordValue(item);
  if (!record || record.type !== "function_call" || record.name !== "spawn_agent") {
    return undefined;
  }
  const callId = firstStringField(record, ["call_id", "id"]);
  const args = parseJsonRecord(record.arguments);
  if (!callId || !args) {
    return undefined;
  }

  const taskName = firstStringField(args, ["task_name"]);
  const model = firstStringField(args, ["model"]);
  const reasoningEffort = firstStringField(args, ["reasoning_effort"]);
  return {
    callId,
    ...(taskName ? { taskName } : {}),
    ...(taskName ? { objective: taskName } : {}),
    ...(model ? { model, modelSource: "explicit" } : {}),
    ...(reasoningEffort ? { reasoningEffort, reasoningEffortSource: "explicit" } : {}),
  };
}

function childThreadMetadata(
  thread: EffectCodexSchema.V2ThreadStartedNotification["thread"],
  payload: unknown,
): SubagentMetadataUpdatedPayload | undefined {
  const subagentMarker = recordValue(recordValue(payload)?.subagentMetadata);
  if (firstStringField(subagentMarker, ["agentThreadId"]) !== thread.id) {
    return undefined;
  }
  const threadRecord = thread as typeof thread & Record<string, unknown>;
  const source = recordValue(threadRecord.source);
  const subAgent = recordValue(source?.subAgent);
  const threadSpawn = recordValue(subAgent?.thread_spawn);
  const parentAgentThreadId =
    trimText(thread.parentThreadId) ?? firstStringField(threadSpawn, ["parent_thread_id"]);
  if (!parentAgentThreadId && !threadSpawn) {
    return undefined;
  }
  const agentPath = firstStringField(threadSpawn, ["agent_path"]);
  const agentNickname =
    trimText(thread.agentNickname) ?? firstStringField(threadSpawn, ["agent_nickname"]);
  const agentRole = trimText(thread.agentRole) ?? firstStringField(threadSpawn, ["agent_role"]);
  return {
    agentThreadId: thread.id,
    ...(parentAgentThreadId ? { parentAgentThreadId } : {}),
    ...(agentPath ? { agentPath } : {}),
    ...(agentNickname ? { agentNickname } : {}),
    ...(agentRole ? { agentRole } : {}),
  };
}

function childSettingsMetadata(payload: unknown): SubagentMetadataUpdatedPayload | undefined {
  const record = recordValue(payload);
  const marker = recordValue(record?.subagentMetadata);
  const threadSettings = recordValue(record?.threadSettings);
  const agentThreadId = firstStringField(marker, ["agentThreadId"]);
  if (!marker || !threadSettings || !agentThreadId) {
    return undefined;
  }
  const model = firstStringField(threadSettings, ["model"]);
  const reasoningEffort = firstStringField(threadSettings, ["effort"]);
  const parentAgentThreadId = firstStringField(marker, ["parentAgentThreadId"]);
  const agentPath = firstStringField(marker, ["agentPath"]);
  const agentNickname = firstStringField(marker, ["agentNickname"]);
  const agentRole = firstStringField(marker, ["agentRole"]);
  return {
    agentThreadId,
    ...(parentAgentThreadId ? { parentAgentThreadId } : {}),
    ...(agentPath ? { agentPath } : {}),
    ...(agentNickname ? { agentNickname } : {}),
    ...(agentRole ? { agentRole } : {}),
    ...(model ? { model, modelSource: "provider" } : {}),
    ...(reasoningEffort ? { reasoningEffort, reasoningEffortSource: "provider" } : {}),
  };
}

function rawSearchDetail(
  item: EffectCodexSchema.V2RawResponseItemCompletedNotification["item"],
): string | undefined {
  if (item.type === "tool_search_call") {
    return trimText(item.execution);
  }
  if (item.type === "tool_search_output") {
    return trimText(item.execution);
  }
  if (item.type !== "web_search_call") {
    return undefined;
  }

  const action = item.action;
  if (!action) {
    return undefined;
  }
  switch (action.type) {
    case "search":
      return trimText(action.query) ?? trimText(action.queries?.join(", "));
    case "open_page":
      return trimText(action.url);
    case "find_in_page":
      return trimText(action.pattern) ?? trimText(action.url);
    case "other":
      return undefined;
  }
}

function rawResponseItemStatus(
  status: string | null | undefined,
): "inProgress" | "completed" | "failed" | "declined" | undefined {
  const normalized = trimText(status)
    ?.toLowerCase()
    .replace(/[_\s-]+/g, "");
  if (!normalized) {
    return "completed";
  }
  if (normalized === "failed" || normalized === "failure" || normalized === "error") {
    return "failed";
  }
  if (normalized === "declined") {
    return "declined";
  }
  if (normalized === "inprogress" || normalized === "running" || normalized === "pending") {
    return "inProgress";
  }
  return "completed";
}

function decodeBase64Text(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  return Buffer.from(value, "base64").toString("utf8");
}

function toRequestTypeFromMethod(method: string): CanonicalRequestType {
  switch (method) {
    case "item/commandExecution/requestApproval":
      return "command_execution_approval";
    case "item/fileRead/requestApproval":
      return "file_read_approval";
    case "item/fileChange/requestApproval":
      return "file_change_approval";
    case "applyPatchApproval":
      return "apply_patch_approval";
    case "execCommandApproval":
      return "exec_command_approval";
    case "item/tool/requestUserInput":
      return "tool_user_input";
    case "mcpServer/elicitation/request":
      return "mcp_elicitation";
    case "item/permissions/requestApproval":
      return "permissions_approval";
    case "item/tool/call":
      return "dynamic_tool_call";
    case "account/chatgptAuthTokens/refresh":
      return "auth_tokens_refresh";
    case "attestation/generate":
      return "attestation_generate";
    default:
      return "unknown";
  }
}

function toRequestTypeFromKind(kind: ProviderRequestKind | undefined): CanonicalRequestType {
  switch (kind) {
    case "command":
      return "command_execution_approval";
    case "terminal-input":
      return "terminal_input_approval";
    case "file-read":
      return "file_read_approval";
    case "file-change":
      return "file_change_approval";
    case "permissions":
      return "permissions_approval";
    default:
      return "unknown";
  }
}

/** Splits a POSIX shell-quoted command line into its words, or undefined
 *  when a quote is left open. */
function splitShellWords(command: string): string[] | undefined {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  let index = 0;
  while (index < command.length) {
    const char = command[index]!;
    if (char === "'") {
      const end = command.indexOf("'", index + 1);
      if (end < 0) return undefined;
      word += command.slice(index + 1, end);
      inWord = true;
      index = end + 1;
    } else if (char === '"') {
      inWord = true;
      index += 1;
      while (index < command.length && command[index] !== '"') {
        const next = command[index + 1];
        if (command[index] === "\\" && next !== undefined && '$`"\\\n'.includes(next)) {
          word += next;
          index += 2;
        } else {
          word += command[index];
          index += 1;
        }
      }
      if (index >= command.length) return undefined;
      index += 1;
    } else if (char === "\\") {
      word += command[index + 1] ?? "";
      inWord = true;
      index += 2;
    } else if (char === " " || char === "\t" || char === "\n") {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
      index += 1;
    } else {
      word += char;
      inWord = true;
      index += 1;
    }
  }
  if (inWord) words.push(word);
  return words;
}

/** Codex asks to type into a running terminal with the shell-quoted command
 *  `write_stdin --session-id <id> <input>`. Returns the input quoted and
 *  escaped, as Codex's own approval prompt shows it, so a bare Enter or
 *  Ctrl-C stays visible. */
export function describeCodexTerminalInput(command: string): string | undefined {
  const words = splitShellWords(command);
  const input = words?.[0] === "write_stdin" && words.length >= 4 ? words.at(-1) : undefined;
  return input === undefined ? undefined : JSON.stringify(input);
}

const PROVIDER_APPROVAL_DECISIONS: ReadonlySet<string> = new Set<ProviderApprovalDecision>([
  "accept",
  "acceptForSession",
  "decline",
  "cancel",
]);

/** The answers Codex offers that Threadlines can send. Amendment decisions
 *  (exec-policy and network rules) have no control here, so they drop out. */
function supportedApprovalDecisions(
  decisions: ReadonlyArray<unknown> | null | undefined,
): ReadonlyArray<ProviderApprovalDecision> | undefined {
  const supported = decisions?.filter(
    (decision): decision is ProviderApprovalDecision =>
      typeof decision === "string" && PROVIDER_APPROVAL_DECISIONS.has(decision),
  );
  return supported !== undefined && supported.length > 0 ? supported : undefined;
}

function readPayloadEnvironmentId(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") {
    return undefined;
  }
  const value = (payload as Record<string, unknown>).environmentId;
  return typeof value === "string" ? trimText(value) : undefined;
}

function describePermissionsRequest(
  permissions:
    | EffectCodexSchema.PermissionsRequestApprovalParams__RequestPermissionProfile
    | undefined,
): string | undefined {
  if (!permissions) {
    return undefined;
  }
  const parts: string[] = [];
  if (permissions.network?.enabled === true) {
    parts.push("network access");
  }
  const fileSystem = permissions.fileSystem;
  const readCount = fileSystem?.read?.length ?? 0;
  const writeCount = fileSystem?.write?.length ?? 0;
  const entriesCount = fileSystem?.entries?.length ?? 0;
  if (writeCount > 0 || entriesCount > 0) {
    parts.push("filesystem access");
  } else if (readCount > 0) {
    parts.push("filesystem read access");
  }
  return parts.length > 0 ? `Requesting ${parts.join(", ")}` : undefined;
}

function toCanonicalUserInputAnswers(
  answers: EffectCodexSchema.ToolRequestUserInputResponse["answers"],
): ProviderUserInputAnswers {
  return Object.fromEntries(
    Object.entries(answers).map(([questionId, value]) => {
      const normalizedAnswers = value.answers.length === 1 ? value.answers[0]! : [...value.answers];
      return [questionId, normalizedAnswers] as const;
    }),
  );
}

function toUserInputQuestions(questions: ReadonlyArray<CodexToolUserInputQuestion>) {
  const parsedQuestions = questions
    .map((question) => {
      const options =
        question.options
          ?.map((option) => {
            const label = trimText(option.label);
            const description = trimText(option.description);
            if (!label || !description) {
              return undefined;
            }
            return { label, description };
          })
          .filter((option) => option !== undefined) ?? [];

      const id = trimText(question.id);
      const header = trimText(question.header);
      const prompt = trimText(question.question);
      if (!id || !header || !prompt) {
        return undefined;
      }
      return {
        id,
        header,
        question: prompt,
        options,
        multiSelect: false,
      };
    })
    .filter((question) => question !== undefined);

  return parsedQuestions.length > 0 ? parsedQuestions : undefined;
}

function toThreadState(
  status: EffectCodexSchema.V2ThreadStatusChangedNotification["status"],
): "active" | "idle" | "archived" | "closed" | "compacted" | "error" {
  switch (status.type) {
    case "idle":
      return "idle";
    case "systemError":
      return "error";
    default:
      return "active";
  }
}

function contentStreamKindFromMethod(
  method: string,
):
  | "assistant_text"
  | "reasoning_text"
  | "reasoning_summary_text"
  | "plan_text"
  | "command_output"
  | "file_change_output" {
  switch (method) {
    case "item/agentMessage/delta":
      return "assistant_text";
    case "item/reasoning/textDelta":
      return "reasoning_text";
    case "item/reasoning/summaryTextDelta":
      return "reasoning_summary_text";
    case "item/commandExecution/outputDelta":
      return "command_output";
    case "item/fileChange/outputDelta":
      return "file_change_output";
    default:
      return "assistant_text";
  }
}

function asRuntimeItemId(itemId: ProviderEvent["itemId"] & string): RuntimeItemId {
  return RuntimeItemId.make(itemId);
}

function asRuntimeRequestId(requestId: string): RuntimeRequestId {
  return RuntimeRequestId.make(requestId);
}

function eventRawSource(event: ProviderEvent): NonNullable<ProviderRuntimeEvent["raw"]>["source"] {
  return event.kind === "request" ? "codex.app-server.request" : "codex.app-server.notification";
}

function providerRefsFromEvent(
  event: ProviderEvent,
): ProviderRuntimeEvent["providerRefs"] | undefined {
  const refs: Record<string, string> = {};
  if (event.providerThreadId) refs.providerThreadId = event.providerThreadId;
  if (event.turnId) refs.providerTurnId = event.turnId;
  if (event.itemId) refs.providerItemId = event.itemId;
  if (event.requestId) refs.providerRequestId = event.requestId;

  return Object.keys(refs).length > 0 ? (refs as ProviderRuntimeEvent["providerRefs"]) : undefined;
}

function isoFromEpochMillis(
  value: number | undefined,
): ProviderRuntimeEvent["createdAt"] | undefined {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Option.match(DateTime.make(value), {
    onNone: () => undefined,
    onSome: DateTime.formatIso,
  });
}

function lifecycleCreatedAt(event: ProviderEvent): ProviderRuntimeEvent["createdAt"] | undefined {
  if (event.method === "item/started") {
    const started = readPayload(EffectCodexSchema.V2ItemStartedNotification, event.payload);
    return started ? isoFromEpochMillis(started.startedAtMs) : undefined;
  }
  if (event.method === "item/completed") {
    const completed = readPayload(EffectCodexSchema.V2ItemCompletedNotification, event.payload);
    return completed ? isoFromEpochMillis(completed.completedAtMs) : undefined;
  }
  return undefined;
}

function runtimeEventBase(
  event: ProviderEvent,
  canonicalThreadId: ThreadId,
  createdAtOverride?: ProviderRuntimeEvent["createdAt"],
): Omit<ProviderRuntimeEvent, "type" | "payload"> {
  const refs = providerRefsFromEvent(event);
  return {
    eventId: event.id,
    provider: event.provider,
    threadId: canonicalThreadId,
    createdAt: createdAtOverride ?? lifecycleCreatedAt(event) ?? event.createdAt,
    ...(event.turnId ? { turnId: event.turnId } : {}),
    ...(event.itemId ? { itemId: asRuntimeItemId(event.itemId) } : {}),
    ...(event.requestId ? { requestId: asRuntimeRequestId(event.requestId) } : {}),
    ...(refs ? { providerRefs: refs } : {}),
    raw: {
      source: eventRawSource(event),
      method: event.method,
      payload: event.payload ?? {},
    },
  };
}

/**
 * A finished MCP tool call whose tool ships an app, as the
 * step's `mcpApp`. Codex names the app on the call itself. A call that failed
 * with no result gives its view the error as an error result.
 */
function codexMcpAppCall(
  item: EffectCodexSchema.V2ItemCompletedNotification["item"],
): RuntimeMcpAppCall | undefined {
  if (item.type !== "mcpToolCall") return undefined;
  const resourceUri = item.mcpAppResourceUri ?? item.mcpAppUi?.resourceUri;
  if (!isMcpAppResourceUri(resourceUri) || item.status === "inProgress") return undefined;
  const server = item.server.trim();
  const tool = item.tool.trim();
  if (server.length === 0 || tool.length === 0) return undefined;
  const args = item.arguments;
  const result: McpAppToolResult | null = item.result
    ? {
        content: item.result.content,
        ...(isJsonObject(item.result.structuredContent)
          ? { structuredContent: item.result.structuredContent }
          : {}),
        ...(isJsonObject(item.result._meta) ? { _meta: item.result._meta } : {}),
        ...(item.status === "failed" ? { isError: true } : {}),
      }
    : item.error
      ? { content: [{ type: "text", text: item.error.message }], isError: true }
      : null;
  return {
    server,
    tool,
    resourceUri,
    ...(isJsonObject(args) ? { arguments: args } : {}),
    result,
  };
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function mapItemLifecycle(
  event: ProviderEvent,
  canonicalThreadId: ThreadId,
  lifecycle: "item.started" | "item.updated" | "item.completed",
  parsedPayload?:
    | EffectCodexSchema.V2ItemStartedNotification
    | EffectCodexSchema.V2ItemCompletedNotification,
  createdAtOverride?: ProviderRuntimeEvent["createdAt"],
): ProviderRuntimeEvent | undefined {
  const payload =
    parsedPayload ??
    (lifecycle === "item.completed"
      ? readPayload(EffectCodexSchema.V2ItemCompletedNotification, event.payload)
      : lifecycle === "item.started"
        ? readPayload(EffectCodexSchema.V2ItemStartedNotification, event.payload)
        : (readPayload(EffectCodexSchema.V2ItemStartedNotification, event.payload) ??
          readPayload(EffectCodexSchema.V2ItemCompletedNotification, event.payload)));
  const item = payload?.item;
  if (!item) {
    return undefined;
  }
  if (item.type === "subAgentActivity" && isRootAgentPath(item.agentPath)) {
    return undefined;
  }
  const itemType = toCanonicalItemType(item.type);
  if (itemType === "unknown" && lifecycle !== "item.updated") {
    return undefined;
  }

  const detail = itemDetail(item);
  const status =
    lifecycle === "item.started"
      ? "inProgress"
      : lifecycle === "item.completed"
        ? completedItemStatus(item)
        : undefined;
  const mcpApp = lifecycle === "item.completed" ? codexMcpAppCall(item) : undefined;

  return {
    ...runtimeEventBase(event, canonicalThreadId, createdAtOverride),
    type: lifecycle,
    payload: {
      itemType,
      ...(status ? { status } : {}),
      ...(itemTitle(itemType) ? { title: itemTitle(itemType) } : {}),
      ...(detail ? { detail } : {}),
      data: canonicalItemLifecycleData(payload, item),
      ...(mcpApp ? { mcpApp } : {}),
    },
  };
}

function mapNativeSubagentMetadata(
  event: ProviderEvent,
  canonicalThreadId: ThreadId,
  parsedPayload?:
    | EffectCodexSchema.V2ItemStartedNotification
    | EffectCodexSchema.V2ItemCompletedNotification,
  createdAtOverride?: ProviderRuntimeEvent["createdAt"],
): ProviderRuntimeEvent | undefined {
  const payload =
    parsedPayload ??
    (event.method === "item/completed"
      ? readPayload(EffectCodexSchema.V2ItemCompletedNotification, event.payload)
      : readPayload(EffectCodexSchema.V2ItemStartedNotification, event.payload));
  const item = payload?.item;
  if (!item || item.type !== "subAgentActivity" || isRootAgentPath(item.agentPath)) {
    return undefined;
  }
  const itemRecord = item as typeof item & Record<string, unknown>;
  const parentAgentThreadId = firstStringField(itemRecord, ["parentAgentThreadId"]);
  const agentNickname = firstStringField(itemRecord, ["agentNickname"]);
  const agentRole = firstStringField(itemRecord, ["agentRole"]);
  // Resolved by Codex when it created the agent (0.163+), not requested.
  const model = trimText(item.model);
  const reasoningEffort = trimText(item.reasoningEffort);
  const metadata: SubagentMetadataUpdatedPayload = {
    ...(item.kind === "started" ? { callId: item.id } : {}),
    agentThreadId: item.agentThreadId,
    agentPath: item.agentPath,
    ...(parentAgentThreadId ? { parentAgentThreadId } : {}),
    ...(agentNickname ? { agentNickname } : {}),
    ...(agentRole ? { agentRole } : {}),
    ...(model ? { model, modelSource: "provider" } : {}),
    ...(reasoningEffort ? { reasoningEffort, reasoningEffortSource: "provider" } : {}),
  };
  return {
    ...runtimeEventBase(event, canonicalThreadId, createdAtOverride),
    eventId: EventId.make(`${event.id}:subagent-metadata`),
    type: "subagent.metadata.updated",
    payload: metadata,
  };
}

/**
 * The text of a plain Codex config or runtime warning, or undefined for any
 * other event. Codex reports a config problem once as `configWarning` when the
 * app server starts, then again as a `warning` for every thread it opens,
 * subagents included, so one stale setting would otherwise show once per
 * agent. A session keeps the texts it has shown and drops repeats.
 */
function plainWarningText(event: ProviderEvent): string | undefined {
  if (event.method === "configWarning") {
    return trimText(
      readPayload(EffectCodexSchema.V2ConfigWarningNotification, event.payload)?.summary,
    );
  }
  if (event.method === "warning") {
    return trimText(readPayload(EffectCodexSchema.V2WarningNotification, event.payload)?.message);
  }
  return undefined;
}

const resumeModelWarning =
  /^This session was recorded with model `([^`]+)` but is resuming with `([^`]+)`\. Consider switching back to `\1` as it may affect Codex performance\.$/;

export function mapToRuntimeEvents(
  event: ProviderEvent,
  canonicalThreadId: ThreadId,
): ReadonlyArray<ProviderRuntimeEvent> {
  if (event.kind === "error") {
    if (!event.message) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "runtime.error",
        payload: {
          message: addProviderAuthHint(PROVIDER, event.message),
          class: providerErrorClass(event.message),
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
    ];
  }

  if (event.kind === "request") {
    if (event.method === "mcpServer/elicitation/request") {
      const payload = readPayload(UserInputRequestedPayload, event.payload);
      return payload
        ? [{ ...runtimeEventBase(event, canonicalThreadId), type: "user-input.requested", payload }]
        : [];
    }
    if (event.method === "item/tool/requestUserInput") {
      const payload =
        readPayload(EffectCodexSchema.ServerRequest__ToolRequestUserInputParams, event.payload) ??
        readPayload(EffectCodexSchema.ToolRequestUserInputParams, event.payload);
      const questions = payload ? toUserInputQuestions(payload.questions) : undefined;
      if (!questions) {
        return [];
      }
      return [
        {
          ...runtimeEventBase(event, canonicalThreadId),
          type: "user-input.requested",
          payload: {
            questions,
            ...(payload && "isBlocking" in payload && typeof payload.isBlocking === "boolean"
              ? { isBlocking: payload.isBlocking }
              : {}),
            // Codex reads any text as an answer.
            canLeaveUnanswered: true,
          },
        },
      ];
    }

    const commandApproval =
      event.method === "item/commandExecution/requestApproval"
        ? readPayload(
            EffectCodexSchema.ServerRequest__CommandExecutionRequestApprovalParams,
            event.payload,
          )
        : undefined;
    const detail = (() => {
      switch (event.method) {
        case "item/commandExecution/requestApproval": {
          const terminalInput =
            commandApproval?.kind === "writeStdin" && commandApproval.command
              ? describeCodexTerminalInput(commandApproval.command)
              : undefined;
          return terminalInput ?? commandApproval?.command ?? commandApproval?.reason ?? undefined;
        }
        case "item/fileChange/requestApproval": {
          const payload = readPayload(
            EffectCodexSchema.ServerRequest__FileChangeRequestApprovalParams,
            event.payload,
          );
          return payload?.reason ?? undefined;
        }
        case "item/permissions/requestApproval": {
          const payload = readPayload(
            EffectCodexSchema.PermissionsRequestApprovalParams,
            event.payload,
          );
          return describePermissionsRequest(payload?.permissions) ?? payload?.reason ?? undefined;
        }
        case "applyPatchApproval": {
          const payload = readPayload(
            EffectCodexSchema.ServerRequest__ApplyPatchApprovalParams,
            event.payload,
          );
          return payload?.reason ?? undefined;
        }
        case "execCommandApproval": {
          const payload = readPayload(
            EffectCodexSchema.ServerRequest__ExecCommandApprovalParams,
            event.payload,
          );
          return payload?.command.join(" ") || payload?.reason || undefined;
        }
        case "item/tool/call": {
          const payload = readPayload(
            EffectCodexSchema.ServerRequest__DynamicToolCallParams,
            event.payload,
          );
          return payload?.tool ?? undefined;
        }
        default:
          return undefined;
      }
    })();
    const environmentId = readPayloadEnvironmentId(event.payload);
    const availableDecisions = supportedApprovalDecisions(commandApproval?.availableDecisions);
    // Why Codex asks ("needs network access", the model's justification), kept
    // apart from what is asked whenever the request shows something else.
    const reason = (() => {
      const stated = trimText(
        event.method === "item/commandExecution/requestApproval"
          ? (commandApproval?.reason ?? undefined)
          : event.method === "item/permissions/requestApproval"
            ? (readPayload(EffectCodexSchema.PermissionsRequestApprovalParams, event.payload)
                ?.reason ?? undefined)
            : event.method === "execCommandApproval"
              ? (readPayload(
                  EffectCodexSchema.ServerRequest__ExecCommandApprovalParams,
                  event.payload,
                )?.reason ?? undefined)
              : undefined,
      );
      return stated !== undefined && stated !== detail ? stated : undefined;
    })();

    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "request.opened",
        payload: {
          requestType:
            event.requestKind === "terminal-input"
              ? "terminal_input_approval"
              : toRequestTypeFromMethod(event.method),
          ...(environmentId ? { environmentId } : {}),
          ...(detail ? { detail } : {}),
          ...(reason ? { reason } : {}),
          ...(availableDecisions ? { availableDecisions } : {}),
          ...(event.payload !== undefined ? { args: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "item/requestApproval/decision" && event.requestId) {
    const payload = readPayload(ApprovalDecisionPayload, event.payload);
    const requestType =
      event.requestKind !== undefined
        ? toRequestTypeFromKind(event.requestKind)
        : toRequestTypeFromMethod(event.method);
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "request.resolved",
        payload: {
          requestType,
          ...(payload ? { decision: payload.decision } : {}),
          ...(event.payload !== undefined ? { resolution: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "session/connecting") {
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "session.state.changed",
        payload: {
          state: "starting",
          ...(event.message ? { reason: event.message } : {}),
        },
      },
    ];
  }

  if (event.method === "session/ready") {
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "session.state.changed",
        payload: {
          state: "ready",
          ...(event.message ? { reason: event.message } : {}),
        },
      },
    ];
  }

  if (event.method === "session/started") {
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "session.started",
        payload: {
          ...(event.message ? { message: event.message } : {}),
          ...(event.payload !== undefined ? { resume: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "session/exited" || event.method === "session/closed") {
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "session.exited",
        payload: {
          ...(event.message ? { reason: event.message } : {}),
          ...(event.method === "session/closed" ? { exitKind: "graceful" } : {}),
        },
      },
    ];
  }

  if (event.method === "thread/started") {
    const payload = readPayload(EffectCodexSchema.V2ThreadStartedNotification, event.payload);
    if (!payload) {
      return [];
    }
    const metadata = childThreadMetadata(payload.thread, event.payload);
    if (metadata) {
      return [
        {
          ...runtimeEventBase(event, canonicalThreadId),
          type: "subagent.metadata.updated",
          payload: metadata,
        },
      ];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "thread.started",
        payload: {
          providerThreadId: payload.thread.id,
        },
      },
    ];
  }

  if (event.method === "subagent/status/changed") {
    const metadata = readPayload(SubagentMetadataUpdatedPayload, event.payload);
    return metadata
      ? [
          {
            ...runtimeEventBase(event, canonicalThreadId),
            type: "subagent.metadata.updated",
            payload: metadata,
          },
        ]
      : [];
  }

  if (event.method === "thread/settings/updated") {
    const metadata = childSettingsMetadata(event.payload);
    if (!metadata) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "subagent.metadata.updated",
        payload: metadata,
      },
    ];
  }

  if (
    event.method === "thread/status/changed" ||
    event.method === "thread/archived" ||
    event.method === "thread/deleted" ||
    event.method === "thread/unarchived" ||
    event.method === "thread/closed" ||
    event.method === "thread/compacted"
  ) {
    const payload =
      event.method === "thread/status/changed"
        ? readPayload(EffectCodexSchema.V2ThreadStatusChangedNotification, event.payload)
        : undefined;
    return [
      {
        type: "thread.state.changed",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          state:
            event.method === "thread/archived"
              ? "archived"
              : event.method === "thread/deleted"
                ? "deleted"
                : event.method === "thread/closed"
                  ? "closed"
                  : event.method === "thread/compacted"
                    ? "compacted"
                    : payload
                      ? toThreadState(payload.status)
                      : "active",
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "thread/name/updated") {
    const payload = readPayload(EffectCodexSchema.V2ThreadNameUpdatedNotification, event.payload);
    return [
      {
        type: "thread.metadata.updated",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          ...(trimText(payload?.threadName) ? { name: trimText(payload?.threadName) } : {}),
          ...(payload
            ? {
                metadata: {
                  threadId: payload.threadId,
                  ...(payload.threadName !== undefined && payload.threadName !== null
                    ? { threadName: payload.threadName }
                    : {}),
                },
              }
            : {}),
        },
      },
    ];
  }

  if (event.method === "thread/tokenUsage/updated") {
    const payload = readPayload(
      EffectCodexSchema.V2ThreadTokenUsageUpdatedNotification,
      event.payload,
    );
    const normalizedUsage = payload ? normalizeCodexTokenUsage(payload.tokenUsage) : undefined;
    if (!normalizedUsage) {
      return [];
    }
    return [
      {
        type: "thread.token-usage.updated",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          usage: normalizedUsage,
        },
      },
    ];
  }

  if (event.method === "thread/goal/updated") {
    const payload = readPayload(EffectCodexSchema.V2ThreadGoalUpdatedNotification, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        type: "goal.updated",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          goal: normalizeCodexThreadGoal(payload.goal),
        },
      },
    ];
  }

  if (event.method === "thread/goal/cleared") {
    return [
      {
        type: "goal.cleared",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {},
      },
    ];
  }

  if (event.method === "turn/started") {
    const turnId = event.turnId;
    if (!turnId) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        turnId,
        type: "turn.started",
        payload: {},
      },
    ];
  }

  if (event.method === "turn/completed") {
    const payload = readPayload(EffectCodexSchema.V2TurnCompletedNotification, event.payload);
    if (!payload) {
      return [];
    }
    const errorMessage = trimText(payload.turn.error?.message);
    const hintedErrorMessage = errorMessage
      ? addProviderAuthHint(PROVIDER, errorMessage)
      : undefined;
    const state = toTurnStatus(payload.turn.status);
    // An interrupted turn can carry an error too; only a failed one is named.
    const failureCategory =
      state === "failed" ? codexFailureCategory(payload.turn.error?.codexErrorInfo) : undefined;
    // The plan's usage limit, as opposed to a brief rate limit. Its reset time
    // isn't in the error; the adapter fills it in from the account's usage.
    const usageLimit =
      state === "failed" && payload.turn.error?.codexErrorInfo === "usageLimitExceeded";
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "turn.completed",
        payload: {
          state,
          ...(hintedErrorMessage ? { errorMessage: hintedErrorMessage } : {}),
          ...withFailureCategory(failureCategory),
          ...(usageLimit ? { usageLimit: {} } : {}),
        },
      },
    ];
  }

  if (event.method === "turn/aborted") {
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "turn.aborted",
        payload: {
          reason: event.message ?? "Turn aborted",
        },
      },
    ];
  }

  if (event.method === "turn/plan/updated") {
    const payload = readPayload(EffectCodexSchema.V2TurnPlanUpdatedNotification, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "turn.plan.updated",
        payload: {
          ...(trimText(payload.explanation) ? { explanation: trimText(payload.explanation) } : {}),
          plan: payload.plan.map((step) => ({
            step: trimText(step.step) ?? "step",
            status:
              step.status === "completed" || step.status === "inProgress" ? step.status : "pending",
          })),
        },
      },
    ];
  }

  if (event.method === "turn/diff/updated") {
    const payload = readPayload(EffectCodexSchema.V2TurnDiffUpdatedNotification, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "turn.diff.updated",
        payload: {
          unifiedDiff: payload.diff,
        },
      },
    ];
  }

  if (event.method === "hook/started") {
    const payload = readPayload(EffectCodexSchema.V2HookStartedNotification, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        ...(payload.turnId ? { turnId: TurnId.make(payload.turnId) } : {}),
        type: "hook.started",
        payload: {
          hookId: payload.run.id,
          hookName: basenameFromPath(payload.run.sourcePath) ?? payload.run.eventName,
          hookEvent: payload.run.eventName,
        },
      },
    ];
  }

  if (event.method === "hook/completed") {
    const payload = readPayload(EffectCodexSchema.V2HookCompletedNotification, event.payload);
    if (!payload) {
      return [];
    }
    const output = hookOutputText(payload.run.entries);
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        ...(payload.turnId ? { turnId: TurnId.make(payload.turnId) } : {}),
        type: "hook.completed",
        payload: {
          hookId: payload.run.id,
          hookEvent: payload.run.eventName,
          outcome: hookOutcomeFromStatus(payload.run.status),
          ...(output ? { output } : {}),
          ...(payload.run.statusMessage ? { stderr: payload.run.statusMessage } : {}),
        },
      },
    ];
  }

  if (event.method === "item/autoApprovalReview/started") {
    const payload = readPayload(
      EffectCodexSchema.V2ItemGuardianApprovalReviewStartedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    const action = summarizeReviewAction(payload.action);
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        turnId: TurnId.make(payload.turnId),
        ...(payload.targetItemId ? { itemId: RuntimeItemId.make(payload.targetItemId) } : {}),
        type: "task.started",
        payload: {
          taskId: RuntimeTaskId.make(payload.reviewId),
          taskType: "approval-review",
          // Part of the turn, not background work the thread waits on.
          pendingCountManagedBySnapshot: true,
          description: action ? `Reviewing ${action}` : "Reviewing approval request",
        },
      },
    ];
  }

  if (event.method === "item/autoApprovalReview/completed") {
    const payload = readPayload(
      EffectCodexSchema.V2ItemGuardianApprovalReviewCompletedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    const action = summarizeReviewAction(payload.action);
    const rationale = trimText(payload.review.rationale ?? undefined);
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        turnId: TurnId.make(payload.turnId),
        ...(payload.targetItemId ? { itemId: RuntimeItemId.make(payload.targetItemId) } : {}),
        type: "task.completed",
        payload: {
          taskId: RuntimeTaskId.make(payload.reviewId),
          status: approvalReviewTaskStatus(payload.review.status),
          taskType: "approval-review",
          pendingCountManagedBySnapshot: true,
          summary: approvalReviewSummary(payload.review.status, action),
          approvalReview: {
            status: payload.review.status,
            ...(rationale ? { rationale } : {}),
            ...(payload.review.riskLevel ? { riskLevel: payload.review.riskLevel } : {}),
            ...(payload.review.userAuthorization
              ? { userAuthorization: payload.review.userAuthorization }
              : {}),
          },
        },
      },
    ];
  }

  if (event.method === "item/started") {
    const payload = readPayload(EffectCodexSchema.V2ItemStartedNotification, event.payload);
    if (!payload) {
      return [];
    }
    if (
      payload.item.type === "agentMessage" &&
      payload.item.delivery === "async" &&
      payload.item.questions?.length
    ) {
      // Questions are projected once the complete structured message arrives.
      return [];
    }
    const createdAt = isoFromEpochMillis(payload.startedAtMs) ?? event.createdAt;
    const started = mapItemLifecycle(event, canonicalThreadId, "item.started", payload, createdAt);
    if (!started) {
      return [];
    }
    const metadata = mapNativeSubagentMetadata(event, canonicalThreadId, payload, createdAt);
    return metadata ? [started, metadata] : [started];
  }

  if (event.method === "item/completed") {
    const payload = readPayload(EffectCodexSchema.V2ItemCompletedNotification, event.payload);
    const item = payload?.item;
    if (!payload || !item) {
      return [];
    }
    const createdAt = isoFromEpochMillis(payload.completedAtMs) ?? event.createdAt;
    if (item.type === "agentMessage" && item.delivery === "async" && item.questions?.length) {
      const questionCount = item.questions.length;
      const questions = item.questions.flatMap((question, index) => {
        const title = question.title.trim();
        if (!title) return [];
        return [
          {
            id: `question-${index + 1}`,
            header: questionCount > 1 ? `Question ${index + 1}` : "Question",
            question: title,
            options: (question.options ?? [])
              .filter((label) => label.trim().length > 0)
              .map((label) => ({ label: label.trim(), description: label.trim() })),
            multiSelect: false,
          },
        ];
      });
      if (questions.length > 0) {
        return [
          {
            ...runtimeEventBase(event, canonicalThreadId, createdAt),
            eventId: EventId.make(`codex-question:${canonicalThreadId}:${item.id}`),
            requestId: RuntimeRequestId.make(`codex-question:${canonicalThreadId}:${item.id}`),
            type: "user-input.requested",
            payload: {
              questions,
              isBlocking: false,
              responseMode: "message",
              canLeaveUnanswered: true,
            },
          },
        ];
      }
    }
    const itemType = toCanonicalItemType(item.type);
    if (itemType === "plan") {
      const detail = itemDetail(item);
      if (!detail) {
        return [];
      }
      return [
        {
          ...runtimeEventBase(event, canonicalThreadId, createdAt),
          type: "turn.proposed.completed",
          payload: {
            planMarkdown: detail,
          },
        },
      ];
    }
    const completed = mapItemLifecycle(
      event,
      canonicalThreadId,
      "item.completed",
      payload,
      createdAt,
    );
    if (!completed) {
      return [];
    }
    const metadata = mapNativeSubagentMetadata(event, canonicalThreadId, payload, createdAt);
    return metadata ? [completed, metadata] : [completed];
  }

  if (
    event.method === "item/reasoning/summaryPartAdded" ||
    event.method === "item/commandExecution/terminalInteraction"
  ) {
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "item.updated",
        payload: {
          itemType:
            event.method === "item/reasoning/summaryPartAdded" ? "reasoning" : "command_execution",
          ...(event.payload !== undefined ? { data: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "item/fileChange/patchUpdated") {
    const payload = readPayload(
      EffectCodexSchema.V2FileChangePatchUpdatedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        turnId: TurnId.make(payload.turnId),
        itemId: RuntimeItemId.make(payload.itemId),
        type: "item.updated",
        payload: {
          itemType: "file_change",
          status: "inProgress",
          title: "File change",
          detail: summarizePatchChanges(payload.changes),
          data: {
            changes: payload.changes,
          },
        },
      },
    ];
  }

  if (event.method === "item/plan/delta") {
    const payload = readPayload(EffectCodexSchema.V2PlanDeltaNotification, event.payload);
    const delta = event.textDelta ?? payload?.delta;
    if (!delta || delta.length === 0) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "turn.proposed.delta",
        payload: {
          delta,
        },
      },
    ];
  }

  if (event.method === "item/agentMessage/delta") {
    const payload = readPayload(EffectCodexSchema.V2AgentMessageDeltaNotification, event.payload);
    const delta = event.textDelta ?? payload?.delta;
    if (!delta || delta.length === 0) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "content.delta",
        payload: {
          streamKind: contentStreamKindFromMethod(event.method),
          delta,
        },
      },
    ];
  }

  if (event.method === "item/commandExecution/outputDelta") {
    const payload = readPayload(
      EffectCodexSchema.V2CommandExecutionOutputDeltaNotification,
      event.payload,
    );
    const delta = event.textDelta ?? payload?.delta;
    if (!delta || delta.length === 0) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "content.delta",
        payload: {
          streamKind: "command_output",
          delta,
        },
      },
    ];
  }

  if (event.method === "command/exec/outputDelta") {
    const payload = readPayload(
      EffectCodexSchema.V2CommandExecOutputDeltaNotification,
      event.payload,
    );
    const delta = decodeBase64Text(payload?.deltaBase64);
    if (!payload || !delta || delta.length === 0) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        itemId: RuntimeItemId.make(payload.processId),
        type: "content.delta",
        payload: {
          streamKind: "command_output",
          delta,
        },
      },
    ];
  }

  if (event.method === "process/outputDelta") {
    const payload = readPayload(EffectCodexSchema.V2ProcessOutputDeltaNotification, event.payload);
    const delta = decodeBase64Text(payload?.deltaBase64);
    if (!payload || !delta || delta.length === 0) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        itemId: RuntimeItemId.make(payload.processHandle),
        type: "content.delta",
        payload: {
          streamKind: "command_output",
          delta,
        },
      },
    ];
  }

  if (event.method === "item/fileChange/outputDelta") {
    const payload = readPayload(
      EffectCodexSchema.V2FileChangeOutputDeltaNotification,
      event.payload,
    );
    const delta = event.textDelta ?? payload?.delta;
    if (!delta || delta.length === 0) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "content.delta",
        payload: {
          streamKind: "file_change_output",
          delta,
        },
      },
    ];
  }

  if (event.method === "rawResponseItem/completed") {
    const payload = readPayload(
      EffectCodexSchema.V2RawResponseItemCompletedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }

    const item = payload.item;
    const spawnMetadata = rawSpawnAgentMetadata(item);
    if (spawnMetadata) {
      // spawn_agent arguments may contain the delegated prompt. The semantic
      // event deliberately keeps only the safe metadata parsed above.
      const { raw: _unsafeRaw, ...safeBase } = runtimeEventBase(event, canonicalThreadId);
      return [
        {
          ...safeBase,
          turnId: TurnId.make(payload.turnId),
          itemId: RuntimeItemId.make(spawnMetadata.callId),
          type: "subagent.metadata.updated",
          payload: spawnMetadata,
        },
      ];
    }
    if (
      item.type !== "tool_search_call" &&
      item.type !== "tool_search_output" &&
      item.type !== "web_search_call"
    ) {
      return [];
    }

    const itemId = rawResponseItemId(item) ?? event.itemId ?? `${payload.turnId}:raw-search`;
    const status =
      "status" in item && typeof item.status === "string"
        ? rawResponseItemStatus(item.status)
        : "completed";
    const detail = rawSearchDetail(item);

    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        turnId: TurnId.make(payload.turnId),
        itemId: RuntimeItemId.make(itemId),
        type: "item.completed",
        payload: {
          itemType: "web_search",
          status,
          title: "Web search",
          ...(detail ? { detail } : {}),
          data: event.payload,
        },
      },
    ];
  }

  if (event.method === "item/reasoning/summaryTextDelta") {
    const payload = readPayload(
      EffectCodexSchema.V2ReasoningSummaryTextDeltaNotification,
      event.payload,
    );
    const delta = event.textDelta ?? payload?.delta;
    if (!delta || delta.length === 0) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "content.delta",
        payload: {
          streamKind: "reasoning_summary_text",
          delta,
          ...(payload ? { summaryIndex: payload.summaryIndex } : {}),
        },
      },
    ];
  }

  if (event.method === "item/reasoning/textDelta") {
    const payload = readPayload(EffectCodexSchema.V2ReasoningTextDeltaNotification, event.payload);
    const delta = event.textDelta ?? payload?.delta;
    if (!delta || delta.length === 0) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "content.delta",
        payload: {
          streamKind: "reasoning_text",
          delta,
          ...(payload ? { contentIndex: payload.contentIndex } : {}),
        },
      },
    ];
  }

  if (event.method === "item/mcpToolCall/progress") {
    const payload = readPayload(EffectCodexSchema.V2McpToolCallProgressNotification, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        turnId: TurnId.make(payload.turnId),
        itemId: RuntimeItemId.make(payload.itemId),
        type: "tool.progress",
        payload: {
          toolUseId: payload.itemId,
          summary: payload.message,
        },
      },
    ];
  }

  if (event.method === "serverRequest/resolved") {
    const payload = readPayload(
      EffectCodexSchema.V2ServerRequestResolvedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    const requestType = toRequestTypeFromKind(event.requestKind);
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "request.resolved",
        payload: {
          requestType,
          ...(event.payload !== undefined ? { resolution: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "item/tool/requestUserInput/resolved") {
    const reason = firstStringField(event.payload, ["reason"]) ?? "provider-resolved";
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "user-input.resolved",
        payload: { answers: {}, reason },
      },
    ];
  }

  if (event.method === "item/tool/requestUserInput/answered") {
    const payload = readPayload(EffectCodexSchema.ToolRequestUserInputResponse, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "user-input.resolved",
        payload: {
          answers: toCanonicalUserInputAnswers(payload.answers),
        },
      },
    ];
  }

  if (event.method === "mcpServer/elicitation/answered") {
    return [
      {
        ...runtimeEventBase(event, canonicalThreadId),
        type: "user-input.resolved",
        payload: { answers: recordValue(recordValue(event.payload)?.answers) ?? {} },
      },
    ];
  }

  if (event.method === "model/rerouted") {
    const payload = readPayload(EffectCodexSchema.V2ModelReroutedNotification, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        type: "model.rerouted",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          fromModel: payload.fromModel,
          toModel: payload.toModel,
          reason: payload.reason,
        },
      },
    ];
  }

  if (event.method === "model/safetyBuffering/updated") {
    const payload = readPayload(
      EffectCodexSchema.V2ModelSafetyBufferingUpdatedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        type: "model.safety-buffering.updated",
        ...runtimeEventBase(event, canonicalThreadId),
        turnId: event.turnId ?? TurnId.make(payload.turnId),
        payload: {
          model: payload.model,
          useCases: payload.useCases,
          reasons: payload.reasons,
          showBufferingUi: payload.showBufferingUi,
          fasterModel: payload.fasterModel ?? null,
        },
      },
    ];
  }

  if (event.method === "model/verification") {
    const payload = readPayload(EffectCodexSchema.V2ModelVerificationNotification, event.payload);
    if (!payload || payload.verifications.length === 0) {
      return [];
    }
    return [
      {
        type: "config.warning",
        ...runtimeEventBase(event, canonicalThreadId),
        turnId: TurnId.make(payload.turnId),
        payload: {
          summary: "Model verification required",
          details: payload.verifications.join(", "),
        },
      },
    ];
  }

  if (event.method === "deprecationNotice") {
    const payload = readPayload(EffectCodexSchema.V2DeprecationNoticeNotification, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        type: "deprecation.notice",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          summary: payload.summary,
          ...(trimText(payload.details) ? { details: trimText(payload.details) } : {}),
        },
      },
    ];
  }

  if (event.method === "configWarning") {
    const payload = readPayload(EffectCodexSchema.V2ConfigWarningNotification, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        type: "config.warning",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          summary: payload.summary,
          ...(trimText(payload.details) ? { details: trimText(payload.details) } : {}),
          ...(trimText(payload.path) ? { path: trimText(payload.path) } : {}),
          ...(payload.range !== undefined && payload.range !== null
            ? { range: payload.range }
            : {}),
        },
      },
    ];
  }

  if (event.method === "account/updated") {
    if (!readPayload(EffectCodexSchema.V2AccountUpdatedNotification, event.payload)) {
      return [];
    }
    return [
      {
        type: "account.updated",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          account: event.payload ?? {},
        },
      },
    ];
  }

  if (event.method === "account/rateLimits/updated") {
    if (!readPayload(EffectCodexSchema.V2AccountRateLimitsUpdatedNotification, event.payload)) {
      return [];
    }
    return [
      {
        type: "account.rate-limits.updated",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          rateLimits: event.payload ?? {},
        },
      },
    ];
  }

  if (event.method === "account/login/completed") {
    const payload = readPayload(
      EffectCodexSchema.V2AccountLoginCompletedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        type: "auth.status",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          isAuthenticating: false,
          ...(payload.error ? { error: payload.error } : {}),
          output: [payload.success ? "Login completed" : "Login failed"],
        },
      },
    ];
  }

  if (event.method === "mcpServer/oauthLogin/completed") {
    const payload = readPayload(
      EffectCodexSchema.V2McpServerOauthLoginCompletedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        type: "mcp.oauth.completed",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          success: payload.success,
          name: payload.name,
          ...(trimText(payload.error) ? { error: trimText(payload.error) } : {}),
        },
      },
    ];
  }

  if (event.method === "mcpServer/startupStatus/updated") {
    const payload = readPayload(
      EffectCodexSchema.V2McpServerStatusUpdatedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        type: "mcp.status.updated",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          status: {
            name: payload.name,
            status: payload.status,
            ...(trimText(payload.error) ? { error: trimText(payload.error) } : {}),
          },
        },
      },
    ];
  }

  if (event.method === "thread/realtime/started") {
    const payload = readPayload(
      EffectCodexSchema.V2ThreadRealtimeStartedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        type: "thread.realtime.started",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          realtimeSessionId: payload.realtimeSessionId ?? undefined,
        },
      },
    ];
  }

  if (event.method === "thread/realtime/itemAdded") {
    const payload = readPayload(
      EffectCodexSchema.V2ThreadRealtimeItemAddedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        type: "thread.realtime.item-added",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          item: payload.item,
        },
      },
    ];
  }

  if (event.method === "thread/realtime/outputAudio/delta") {
    const payload = readPayload(
      EffectCodexSchema.V2ThreadRealtimeOutputAudioDeltaNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        type: "thread.realtime.audio.delta",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          audio: {
            data: payload.audio.data,
            sampleRate: payload.audio.sampleRate,
            numChannels: payload.audio.numChannels,
            ...(payload.audio.samplesPerChannel !== undefined &&
            payload.audio.samplesPerChannel !== null
              ? { samplesPerChannel: payload.audio.samplesPerChannel }
              : {}),
            ...(payload.audio.itemId !== undefined && payload.audio.itemId !== null
              ? { itemId: payload.audio.itemId }
              : {}),
          },
        },
      },
    ];
  }

  if (event.method === "thread/realtime/error") {
    const payload = readPayload(EffectCodexSchema.V2ThreadRealtimeErrorNotification, event.payload);
    const message = payload?.message ?? event.message ?? "Realtime error";
    return [
      {
        type: "thread.realtime.error",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          message: addProviderAuthHint(PROVIDER, message),
        },
      },
    ];
  }

  if (event.method === "thread/realtime/transcript/delta") {
    const payload = readPayload(
      EffectCodexSchema.V2ThreadRealtimeTranscriptDeltaNotification,
      event.payload,
    );
    if (!payload || payload.delta.length === 0) {
      return [];
    }
    return [
      {
        type: "content.delta",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          streamKind: payload.role === "assistant" ? "assistant_text" : "unknown",
          delta: payload.delta,
        },
      },
    ];
  }

  if (event.method === "thread/realtime/transcript/done") {
    const payload = readPayload(
      EffectCodexSchema.V2ThreadRealtimeTranscriptDoneNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    return [
      {
        type: "thread.realtime.transcript.done",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          role: payload.role,
          text: payload.text,
        },
      },
    ];
  }

  if (event.method === "thread/realtime/sdp") {
    const payload = readPayload(EffectCodexSchema.V2ThreadRealtimeSdpNotification, event.payload);
    if (!payload) {
      return [];
    }
    return [
      {
        type: "thread.realtime.sdp",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          sdp: payload.sdp,
        },
      },
    ];
  }

  if (event.method === "thread/realtime/closed") {
    const payload = readPayload(
      EffectCodexSchema.V2ThreadRealtimeClosedNotification,
      event.payload,
    );
    return [
      {
        type: "thread.realtime.closed",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          reason: payload?.reason ?? event.message,
        },
      },
    ];
  }

  if (event.method === "warning") {
    const payload = readPayload(EffectCodexSchema.V2WarningNotification, event.payload);
    const message = payload?.message ?? event.message ?? "Provider warning";
    return [
      {
        type: "runtime.warning",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          message,
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "guardianWarning") {
    const payload = readPayload(EffectCodexSchema.V2GuardianWarningNotification, event.payload);
    const message = payload?.message ?? event.message ?? "Guardian warning";
    return [
      {
        type: "runtime.warning",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          message,
          warningKind: "guardian",
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "error") {
    const payload = readPayload(EffectCodexSchema.V2ErrorNotification, event.payload);
    const message = payload?.error.message ?? event.message ?? "Provider runtime error";
    const codedCategory = codexFailureCategory(payload?.error.codexErrorInfo);
    // Codex's own code names a sign-in failure whatever its wording (a 401 can
    // carry the service's message); the wording catches errors without one.
    // Either way the session is stopped below, so the next turn starts a
    // fresh app server that reads the sign-in on disk: a running one keeps a
    // renewal that failed, even after the user signs in again elsewhere.
    const errorClass =
      codedCategory === "auth" ? "authentication_error" : providerErrorClass(message);
    // An expired credential cannot heal by retrying: reporting each retry as
    // a warning kept the sign-in surface away until the app-server exhausted
    // its whole reconnect schedule (20-30s of visible noise). An auth-shaped
    // error is terminal on the first attempt.
    const willRetry = payload?.willRetry === true && errorClass !== "authentication_error";
    const failureCategory = willRetry ? undefined : codedCategory;
    return [
      {
        type: willRetry ? "runtime.warning" : "runtime.error",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          message: addProviderAuthHint(PROVIDER, message),
          ...(!willRetry ? { class: errorClass } : {}),
          ...withFailureCategory(failureCategory),
          ...(willRetry ? { warningKind: "api-retry" } : {}),
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "process/stderr") {
    const message = event.message ?? "Codex process stderr";
    const isFatal = isFatalCodexProcessStderrMessage(message);
    return [
      isFatal
        ? {
            type: "runtime.error",
            ...runtimeEventBase(event, canonicalThreadId),
            payload: {
              message: addProviderAuthHint(PROVIDER, message),
              class: providerErrorClass(message),
              ...(event.payload !== undefined ? { detail: event.payload } : {}),
            },
          }
        : {
            type: "runtime.warning",
            ...runtimeEventBase(event, canonicalThreadId),
            payload: {
              message,
              ...(event.payload !== undefined ? { detail: event.payload } : {}),
            },
          },
    ];
  }

  if (event.method === "windows/worldWritableWarning") {
    if (!readPayload(EffectCodexSchema.V2WindowsWorldWritableWarningNotification, event.payload)) {
      return [];
    }
    return [
      {
        type: "runtime.warning",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          message: event.message ?? "Windows world-writable warning",
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
    ];
  }

  if (event.method === "windowsSandbox/setupCompleted") {
    const payload = readPayload(
      EffectCodexSchema.V2WindowsSandboxSetupCompletedNotification,
      event.payload,
    );
    if (!payload) {
      return [];
    }
    const successMessage = event.message ?? "Windows sandbox setup completed";
    const failureMessage = event.message ?? "Windows sandbox setup failed";

    return [
      {
        type: "session.state.changed",
        ...runtimeEventBase(event, canonicalThreadId),
        payload: {
          state: payload.success === false ? "error" : "ready",
          reason: payload.success === false ? failureMessage : successMessage,
          ...(event.payload !== undefined ? { detail: event.payload } : {}),
        },
      },
      ...(payload.success === false
        ? [
            {
              type: "runtime.warning" as const,
              ...runtimeEventBase(event, canonicalThreadId),
              payload: {
                message: failureMessage,
                ...(event.payload !== undefined ? { detail: event.payload } : {}),
              },
            },
          ]
        : []),
    ];
  }

  return [];
}

function authenticationRuntimeError(events: ReadonlyArray<ProviderRuntimeEvent>) {
  return events.find(
    (event): event is Extract<ProviderRuntimeEvent, { type: "runtime.error" }> =>
      event.type === "runtime.error" && event.payload.class === "authentication_error",
  );
}

function makeAuthenticationSessionExitedEvent(
  event: ProviderEvent,
  resendTurn?: ProviderTurnResend & { readonly error: string },
): ProviderRuntimeEvent {
  return {
    ...runtimeEventBase(event, event.threadId),
    eventId: EventId.make(`${event.id}:auth-session-exited`),
    type: "session.exited",
    payload: {
      reason: "Authentication failed",
      recoverable: true,
      exitKind: "error",
      ...(resendTurn !== undefined ? { resendTurn } : {}),
    },
  };
}

/** Ends the turn as failed, so the chat says why it stopped and offers Retry. */
function makeProcessDiedTurnEvent(event: ProviderEvent, turnId: TurnId): ProviderRuntimeEvent {
  return {
    ...runtimeEventBase(event, event.threadId),
    eventId: EventId.make(`${event.id}:turn-failed`),
    turnId,
    type: "turn.completed",
    payload: {
      state: "failed",
      errorMessage: "Codex stopped before it finished. Try again to restart it.",
    },
  };
}

/** The chat's note in place of the sign-in error when the message goes again. */
function makeSignInResendWarning(event: ProviderEvent): ProviderRuntimeEvent {
  return {
    ...runtimeEventBase(event, event.threadId),
    type: "runtime.warning",
    payload: {
      message:
        "Restarted Codex and sent your message again: its sign-in in this chat had gone stale.",
      warningKind: "sign-in-resend",
    },
  };
}

/**
 * Build a Codex provider adapter bound to a specific `CodexSettings` payload.
 *
 * The adapter is a captured closure over `codexConfig` — the `binaryPath` and
 * `homePath` are read from that payload, not from `ServerSettingsService`.
 * This is what makes multi-instance routing possible: each `ProviderInstance`
 * in the registry owns its own closure with its own config, so two Codex
 * instances with different `homePath`s cannot step on each other.
 */
export const makeCodexAdapter = Effect.fn("makeCodexAdapter")(function* (
  codexConfig: CodexSettings,
  options?: CodexAdapterLiveOptions,
) {
  const boundInstanceId = options?.instanceId ?? ProviderInstanceId.make("codex");
  const fileSystem = yield* FileSystem.FileSystem;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverConfig = yield* Effect.service(ServerConfig);
  const tokenTelemetry = yield* Effect.serviceOption(TokenUsageTelemetry);
  const nativeEventLogger =
    options?.nativeEventLogger ??
    (options?.nativeEventLogPath !== undefined
      ? yield* makeEventNdjsonLogger(options.nativeEventLogPath, {
          stream: "native",
        })
      : undefined);
  const managedNativeEventLogger =
    options?.nativeEventLogger === undefined ? nativeEventLogger : undefined;
  const adapterScope = yield* Effect.scope;
  const runtimeEventQueue = yield* Queue.unbounded<ProviderRuntimeEvent>();
  const sessions = new Map<ThreadId, CodexAdapterSessionContext>();
  const standbyRuntimes = yield* makeStandbyRegistry<{
    readonly runtime: CodexSessionRuntimeShape;
  }>();
  // The registry reports a miss for both an empty slot and a mismatch.
  // Keep this observation tied to the warm-up scope and never emit its contents.
  const standbyLaunches = new Map<ThreadId, { scope: Scope.Closeable; fingerprint: string }>();
  /** Monotonic counter bumped when MCP servers or plugins change from Settings. */
  let extensionsGeneration = 0;

  const codexStandbyFingerprint = (input: {
    readonly cwd: string;
    readonly runtimeMode: CodexSessionRuntimeOptions["runtimeMode"];
    readonly extensionsGeneration: number;
    readonly roomTools: boolean;
    readonly guideTools: boolean;
    readonly scheduledRunTools: boolean;
    readonly scheduleTools: boolean;
    readonly agentPages: boolean;
    readonly commandRequests: boolean;
    readonly deviceTools: boolean;
    readonly computerTools: boolean;
    readonly worktreeEnvironment: Readonly<Record<string, string>> | undefined;
  }) =>
    fileSystem.realPath(input.cwd).pipe(
      Effect.orElseSucceed(() => input.cwd),
      Effect.map((realCwd) =>
        JSON.stringify({
          realCwd,
          worktreeEnvironment: input.worktreeEnvironment ?? {},
          runtimeMode: input.runtimeMode,
          extensionsGeneration: input.extensionsGeneration,
          binaryPath: codexConfig.binaryPath,
          homePath: codexConfig.homePath ?? "",
          serverPort: serverConfig.port,
          roomTools: input.roomTools,
          guideTools: input.guideTools,
          scheduledRunTools: input.scheduledRunTools,
          scheduleTools: input.scheduleTools,
          agentPages: input.agentPages,
          commandRequests: input.commandRequests,
          deviceTools: input.deviceTools,
          computerTools: computerStandbyKey(input.computerTools),
          hasRealtimeAudio: options?.publishRealtimeAudio !== undefined,
        }),
      ),
    );
  let adapterClosed = false;
  let startingNonLockdownSessions = 0;
  let skillsRefreshPending = false;
  let skillsRefreshDeadlineMs = 0;
  let skillsRefreshPreferredThreadId: ThreadId | undefined;
  let skillsRefreshFiber: Fiber.Fiber<void, never> | undefined;
  const skillsRefreshDebounceMs = Duration.toMillis(
    Duration.fromInputUnsafe(options?.skillsChangedDebounce ?? Duration.millis(250)),
  );
  const pickActiveNonLockdownSession = (preferredThreadId: ThreadId | undefined) => {
    if (preferredThreadId !== undefined) {
      const preferred = sessions.get(preferredThreadId);
      if (preferred && !preferred.stopped && !preferred.lockdown) {
        return preferred;
      }
    }
    for (const candidate of sessions.values()) {
      if (!candidate.stopped && !candidate.lockdown) {
        return candidate;
      }
    }
    return undefined;
  };
  const scheduleSkillsRefresh = (
    preferredThreadId: ThreadId | undefined,
    requireActiveSession = false,
  ) =>
    Effect.gen(function* () {
      const onSkillsUpdated = options?.onSkillsUpdated;
      if (!onSkillsUpdated || adapterClosed) return;
      if (preferredThreadId !== undefined) {
        skillsRefreshPreferredThreadId = preferredThreadId;
      }
      if (
        requireActiveSession &&
        pickActiveNonLockdownSession(skillsRefreshPreferredThreadId) === undefined
      ) {
        return;
      }
      skillsRefreshPending = true;
      skillsRefreshDeadlineMs = (yield* Clock.currentTimeMillis) + skillsRefreshDebounceMs;
      if (skillsRefreshFiber !== undefined) return;
      skillsRefreshFiber = yield* Effect.gen(function* () {
        while (skillsRefreshPending && !adapterClosed) {
          const remainingMs = skillsRefreshDeadlineMs - (yield* Clock.currentTimeMillis);
          if (remainingMs > 0) {
            yield* Effect.sleep(Duration.millis(remainingMs));
            continue;
          }
          if (adapterClosed) return;
          const target = pickActiveNonLockdownSession(skillsRefreshPreferredThreadId);
          if (!target) {
            // If a non-lockdown session is still finishing `runtime.start()`,
            // leave `skillsRefreshPending` set so session registration retries it.
            if (startingNonLockdownSessions === 0) {
              skillsRefreshPending = false;
            }
            return;
          }
          skillsRefreshPending = false;
          const cwd = process.cwd();
          const response = yield* target.runtime
            .listSkills({ cwds: [cwd], forceReload: true })
            .pipe(Effect.option);
          if (Option.isSome(response) && !adapterClosed) {
            yield* onSkillsUpdated(response.value, cwd).pipe(Effect.ignoreCause({ log: true }));
          }
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            skillsRefreshFiber = undefined;
          }),
        ),
        Effect.forkIn(adapterScope),
      );
    });
  /** Each app-server it started, until proven gone (confirmThreadStopped). */
  const processes = yield* makeAgentProcessLedger();
  /**
   * Threads whose message went again after a sign-in failure, until their
   * agent answers: a fresh app server that fails too means the sign-in itself
   * is bad, so the user is told rather than sent around again.
   */
  const signInResends = new Set<ThreadId>();
  let sweptSideAnswerHomes = false;

  /**
   * Ask the user's own Codex to renew its login the normal way, through a
   * Codex session of theirs already running here: the one working if there
   * is one (it may be renewing right now, and its auth manager serializes
   * the two), else any. With none running, a regular app server on their
   * home does, as the provider status check runs one. Either rewrites their
   * `auth.json` itself; renewals for one home are coalesced by
   * `borrowCodexSignIn`. Codex sessions each own an auth manager, so two
   * working at once can still renew side by side, as they already do.
   */
  const renewCodexSignIn = (cwd: string) =>
    Effect.gen(function* () {
      const owners = [...sessions.values()].filter(
        (context) => !context.stopped && !context.lockdown,
      );
      let owner = owners[0];
      for (const candidate of owners) {
        if ((yield* candidate.runtime.getSession).status === "running") {
          owner = candidate;
          break;
        }
      }
      if (owner !== undefined) {
        return yield* owner.runtime.renewSignIn;
      }
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* makeCodexAppServerClient({
            binaryPath: codexConfig.binaryPath,
            ...(codexConfig.homePath ? { homePath: codexConfig.homePath } : {}),
            cwd,
            ...(options?.environment ? { environment: options.environment } : {}),
          });
          yield* initializeCodexAppServerClient(client);
          yield* client.request("account/read", { refreshToken: true });
        }),
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
        Effect.timeout("30 seconds"),
      );
    });

  const startSession: CodexAdapterShape["startSession"] = (input) =>
    Effect.scoped(
      Effect.gen(function* () {
        if (input.provider !== undefined && input.provider !== PROVIDER) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: `Expected provider '${PROVIDER}' but received '${input.provider}'.`,
          });
        }

        const sideKind = roomSideKindOf(input.lockdown);
        const resumeCursor = isCodexResumeCursorSchema(input.resumeCursor)
          ? input.resumeCursor
          : undefined;
        // Without a native ID the runtime would start fresh. Reject this
        // before stopping a live session when the caller requires a resume.
        if (
          sideKind === undefined &&
          input.resumePolicy === "required" &&
          (resumeCursor === undefined || resumeCursor.threadId.trim().length === 0)
        ) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "startSession",
            issue: "Cannot resume this Codex conversation without a valid thread ID.",
          });
        }

        const existing = sessions.get(input.threadId);
        if (existing && !existing.stopped) {
          yield* Effect.suspend(() => stopSessionInternal(existing));
        }
        const startedExtensionsGeneration = extensionsGeneration;

        const serviceTier = resolveCodexAppServerServiceTier(input.modelSelection, {
          instanceId: boundInstanceId,
        });
        // A room's side answer runs in a home of its own, continuing a copy of
        // the answering agent's conversation; see codexSideAnswerHome.ts. An
        // independent review never continues one: it starts fresh.
        const sideForkFrom = sideKind === "ask" ? input.forkFrom : undefined;
        const sideAnswer =
          sideKind !== undefined
            ? yield* Effect.gen(function* () {
                if (!sweptSideAnswerHomes) {
                  sweptSideAnswerHomes = true;
                  yield* sweepStaleSideRuntimeHomes.pipe(Effect.forkDetach);
                }
                const environment = options?.environment ?? process.env;
                const signInHome = codexSignInHome(codexConfig.homePath, environment);
                const cwd = input.cwd ?? process.cwd();
                const signIn = (request: { readonly rejectedAccessToken?: string }) =>
                  borrowCodexSignIn({
                    signInHome,
                    environment,
                    renewOwner: renewCodexSignIn(cwd),
                    ...request,
                  });
                const home = yield* prepareCodexSideAnswerHome({
                  signInHome,
                  kind: sideKind,
                  ...(sideForkFrom !== undefined
                    ? { sourceProviderThreadId: sideForkFrom.providerThreadId }
                    : {}),
                  ...(input.roomTools === true
                    ? {
                        room: {
                          url: mcpRoomEndpointUrl(serverConfig.port),
                          tools: roomToolsFor(sideKind),
                        },
                      }
                    : {}),
                });
                return { kind: sideKind, signIn, home };
              }).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapterProcessError({
                      provider: PROVIDER,
                      threadId: input.threadId,
                      detail: cause.message,
                      cause,
                    }),
                ),
              )
            : undefined;
        const runtimeInput: CodexSessionRuntimeOptions = {
          threadId: input.threadId,
          providerInstanceId: boundInstanceId,
          serverPort: serverConfig.port,
          cwd: input.cwd ?? process.cwd(),
          binaryPath: codexConfig.binaryPath,
          ...sessionEnvironment(options?.environment, input.worktreeEnvironment),
          ...(sideAnswer !== undefined
            ? {
                homePath: sideAnswer.home.homePath,
                lockdown: {
                  kind: sideAnswer.kind,
                  signIn: sideAnswer.signIn,
                  ...(sideAnswer.home.rolloutPath !== undefined && sideForkFrom !== undefined
                    ? {
                        rolloutPath: sideAnswer.home.rolloutPath,
                        sourceProviderThreadId: sideForkFrom.providerThreadId,
                      }
                    : {}),
                },
              }
            : {
                ...(codexConfig.homePath ? { homePath: codexConfig.homePath } : {}),
                ...(resumeCursor !== undefined ? { resumeCursor } : {}),
                ...(input.forkFrom !== undefined ? { forkFrom: input.forkFrom } : {}),
              }),
          ...(input.resumePolicy === "required" ? { resumeRequired: true } : {}),
          ...(input.roomTools === true ? { roomTools: true } : {}),
          ...(input.guideTools === true && sideAnswer === undefined ? { guideTools: true } : {}),
          ...(input.roomTools === true && input.scheduledRunTools === true
            ? { scheduledRunTools: true }
            : {}),
          ...(input.roomTools === true && input.scheduleTools === true
            ? { scheduleTools: true }
            : {}),
          ...(input.agentPages === true && sideAnswer === undefined ? { agentPages: true } : {}),
          ...(input.projectInstructions !== undefined
            ? { projectInstructions: input.projectInstructions }
            : {}),
          ...(input.commandRequests === true && sideAnswer === undefined
            ? { commandRequests: true }
            : {}),
          ...(input.deviceTools === true && sideAnswer === undefined ? { deviceTools: true } : {}),
          ...(input.computerTools === true && sideAnswer === undefined
            ? { computerTools: true }
            : {}),
          runtimeMode: input.runtimeMode,
          ...(input.modelSelection?.instanceId === boundInstanceId
            ? { model: input.modelSelection.model }
            : {}),
          ...(serviceTier !== undefined ? { serviceTier } : {}),
          ...(options?.publishRealtimeAudio
            ? {
                onRealtimeAudio: (audio: ProviderRealtimeAudioChunk) =>
                  options.publishRealtimeAudio!(input.threadId, audio),
              }
            : {}),
        };
        // Register the cleanup finalizer before adopting a standby so
        // interruption between `take` and session registration never strands a
        // standby process or holds `launchGate` open.
        let ownedScope: Scope.Closeable | undefined;
        let sessionScopeTransferred = false;
        yield* Effect.addFinalizer(() =>
          sessionScopeTransferred
            ? Effect.void
            : (ownedScope !== undefined ? Scope.close(ownedScope, Exit.void) : Effect.void).pipe(
                // A side answer that never started leaves no home behind.
                Effect.andThen(
                  sideAnswer !== undefined
                    ? removeSideRuntimeHome(sideAnswer.home.homePath)
                    : Effect.void,
                ),
              ),
        );
        const standbyFingerprint =
          sideAnswer === undefined
            ? yield* codexStandbyFingerprint({
                cwd: runtimeInput.cwd,
                runtimeMode: runtimeInput.runtimeMode,
                extensionsGeneration: startedExtensionsGeneration,
                roomTools: runtimeInput.roomTools === true,
                guideTools: runtimeInput.guideTools === true,
                scheduledRunTools: runtimeInput.scheduledRunTools === true,
                scheduleTools: runtimeInput.scheduleTools === true,
                agentPages: runtimeInput.agentPages === true,
                commandRequests: runtimeInput.commandRequests === true,
                deviceTools: runtimeInput.deviceTools === true,
                computerTools: runtimeInput.computerTools === true,
                worktreeEnvironment: input.worktreeEnvironment,
              })
            : undefined;
        const standbyLaunch = standbyLaunches.get(input.threadId);
        const rawAdoptedStandby =
          standbyFingerprint !== undefined
            ? yield* standbyRuntimes.take(
                input.threadId,
                standbyFingerprint,
                undefined,
                (scope) => {
                  if (standbyLaunches.get(input.threadId)?.scope === scope) {
                    standbyLaunches.delete(input.threadId);
                  }
                  ownedScope = scope;
                },
              )
            : yield* standbyRuntimes.discard(input.threadId).pipe(Effect.as(undefined));
        const adoptedStandby =
          rawAdoptedStandby !== undefined &&
          !(rawAdoptedStandby.value.runtime.hasExited
            ? yield* rawAdoptedStandby.value.runtime.hasExited
            : false)
            ? rawAdoptedStandby
            : rawAdoptedStandby !== undefined
              ? yield* rawAdoptedStandby.value.runtime.close.pipe(
                  Effect.andThen(Scope.close(rawAdoptedStandby.scope, Exit.void)),
                  Effect.ignore,
                  Effect.tap(() =>
                    Effect.sync(() => {
                      ownedScope = undefined;
                    }),
                  ),
                  Effect.as(undefined),
                )
              : undefined;

        const decision = adoptedStandby
          ? { "codex.standby_decision": "adopted" }
          : sideAnswer !== undefined
            ? { "codex.standby_decision": "ineligible", "codex.standby_reason": "side_answer" }
            : rawAdoptedStandby !== undefined
              ? {
                  "codex.standby_decision": "miss_mismatch",
                  "codex.standby_reason": "process_exited",
                }
              : standbyLaunch !== undefined && standbyLaunch.fingerprint !== standbyFingerprint
                ? {
                    "codex.standby_decision": "miss_mismatch",
                    "codex.standby_reason": "launch_options",
                  }
                : { "codex.standby_decision": "miss_empty" };
        yield* Effect.annotateCurrentSpan(decision);

        const sessionScope = adoptedStandby
          ? adoptedStandby.scope
          : yield* Scope.make("sequential").pipe(
              Effect.tap((scope) =>
                Effect.sync(() => {
                  ownedScope = scope;
                }),
              ),
            );
        // Held for the session's life (its scope), checked and taken in one
        // step, so a workspace switch can stop every session and wait them out.
        if (!adoptedStandby && options?.launchGate) {
          yield* holdLaunchGate(
            options.launchGate,
            () =>
              new ProviderAdapterProcessError({
                provider: PROVIDER,
                threadId: input.threadId,
                detail: "Codex is switching workspace. Try again when that's done.",
              }),
          ).pipe(Effect.provideService(Scope.Scope, sessionScope));
        }
        const createRuntime = options?.makeRuntime ?? makeCodexSessionRuntime;
        const runtime = adoptedStandby
          ? adoptedStandby.value.runtime
          : yield* createRuntime(runtimeInput).pipe(
              Effect.provideService(Scope.Scope, sessionScope),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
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

        if (!adoptedStandby && runtime.process !== undefined) {
          yield* processes.track(input.threadId, runtime.process);
        }

        const requestedModel = normalizeModelSlug(runtimeInput.model);
        const turnProgress: CodexTurnProgress = {
          workedTurnIds: new Set(),
          observedTurnIds: new Set(),
          modelByTurnId: new Map(),
          activeModel: requestedModel ?? undefined,
        };
        const lastCodexTotalsByThread = new Map<string, CodexCumulativeTokenTotals>();
        const childModelByProviderThread = new Map<string, string>();
        const suggestions: CodexSuggestionState = {
          allowed: input.promptSuggestions !== false && !input.lockdown,
          awaiting: new Map(),
          endedUnmarked: new Map(),
          making: undefined,
        };
        const threadUsage: CodexThreadUsageState = {
          generation: 0,
          providerThreadId: undefined,
          latestSnapshot: undefined,
          latestThreadUsage: undefined,
          reading: undefined,
        };
        let resendingTurn = false;
        const shownWarnings = new Set<string>();
        // Codex sends the HTTPS warning without a turn id. Keep it with the
        // running turn until we know whether the switch worked.
        let runningTurn:
          | {
              id: TurnId;
              providerThreadId: string | undefined;
              fallback?: ProviderEvent;
            }
          | undefined;

        // The session context owns and explicitly interrupts this fiber. It
        // must not inherit the short-lived caller that happens to start the
        // session, otherwise provider events stop as soon as startup returns.
        const eventFiber = yield* Stream.runForEach(runtime.events, (event) =>
          Effect.gen(function* () {
            // Its turn is going again on a new runtime: a late end of this
            // one would read as that turn failing.
            if (resendingTurn) {
              return;
            }
            if (event.method === "thread/realtime/outputAudio/delta") {
              const payload = readPayload(
                EffectCodexSchema.V2ThreadRealtimeOutputAudioDeltaNotification,
                event.payload,
              );
              if (payload && options?.publishRealtimeAudio) {
                yield* options.publishRealtimeAudio(event.threadId, {
                  data: payload.audio.data,
                  sampleRate: payload.audio.sampleRate,
                  numChannels: payload.audio.numChannels,
                  ...(payload.audio.samplesPerChannel !== undefined &&
                  payload.audio.samplesPerChannel !== null
                    ? { samplesPerChannel: payload.audio.samplesPerChannel }
                    : {}),
                  ...(payload.audio.itemId !== undefined && payload.audio.itemId !== null
                    ? { itemId: payload.audio.itemId }
                    : {}),
                });
              }
              return;
            }
            if (
              (event.method === "thread/realtime/closed" ||
                event.method === "thread/realtime/error") &&
              options?.releaseRealtimeAudio
            ) {
              yield* options.releaseRealtimeAudio(event.threadId);
            }
            yield* writeNativeEvent(event);
            if (event.method === "subagent/tokenUsage/updated") {
              if (Option.isSome(tokenTelemetry)) {
                const payload = readPayload(
                  EffectCodexSchema.V2ThreadTokenUsageUpdatedNotification,
                  event.payload,
                );
                if (payload) {
                  const childThreadKey =
                    payload.threadId ?? event.providerThreadId ?? "__subagent__";
                  const isLocalChildTurn =
                    runningTurn !== undefined ||
                    (event.turnId !== undefined && turnProgress.observedTurnIds.has(event.turnId));
                  const delta = extractCodexTokenUsageDelta(
                    lastCodexTotalsByThread,
                    childThreadKey,
                    payload.tokenUsage,
                    isLocalChildTurn,
                  );
                  if (delta !== null) {
                    tokenTelemetry.value.record({
                      provider: PROVIDER,
                      model:
                        childModelByProviderThread.get(childThreadKey) ??
                        turnProgress.activeModel ??
                        requestedModel,
                      totals: delta,
                    });
                  }
                }
              }
              return;
            }
            if (event.method === "skills/changed") {
              if (sideAnswer === undefined) {
                yield* scheduleSkillsRefresh(input.threadId);
              }
              return;
            }
            if (event.method === "app/list/updated") {
              if (sideAnswer === undefined && options?.onAppListUpdated) {
                yield* options.onAppListUpdated().pipe(Effect.ignoreCause({ log: true }));
              }
              return;
            }
            const warningText = plainWarningText(event);
            if (
              event.method === "warning" &&
              runningTurn !== undefined &&
              (event.turnId === undefined || event.turnId === runningTurn.id) &&
              warningText?.startsWith("Falling back from WebSockets to HTTPS transport.")
            ) {
              const source =
                firstStringField(event.payload, ["threadId"]) ?? event.providerThreadId;
              if (source === undefined || source === runningTurn.providerThreadId) {
                runningTurn.fallback ??= { ...event, turnId: runningTurn.id };
                return;
              }
            }
            if (warningText !== undefined) {
              if (
                event.method === "warning" &&
                resumeModelWarning.exec(warningText)?.[2] === requestedModel
              ) {
                return;
              }
              if (shownWarnings.has(warningText)) {
                return;
              }
              shownWarnings.add(warningText);
            }
            if (event.providerThreadId !== undefined) {
              if (
                threadUsage.providerThreadId !== undefined &&
                threadUsage.providerThreadId !== event.providerThreadId
              ) {
                yield* invalidateThreadUsage(threadUsage);
              }
              threadUsage.providerThreadId = event.providerThreadId;
            }
            if (event.method === "thread/tokenUsage/updated" && Option.isSome(tokenTelemetry)) {
              const payload = readPayload(
                EffectCodexSchema.V2ThreadTokenUsageUpdatedNotification,
                event.payload,
              );
              if (payload) {
                const threadKey = payload.threadId ?? event.providerThreadId ?? "__main__";
                const payloadTurnId =
                  typeof payload.turnId === "string" && payload.turnId.length > 0
                    ? TurnId.make(payload.turnId)
                    : undefined;
                const effectiveTurnId = payloadTurnId ?? event.turnId;
                const isLocalMainTurn =
                  effectiveTurnId !== undefined
                    ? turnProgress.observedTurnIds.has(effectiveTurnId) ||
                      effectiveTurnId === runningTurn?.id
                    : runningTurn !== undefined;
                const delta = extractCodexTokenUsageDelta(
                  lastCodexTotalsByThread,
                  threadKey,
                  payload.tokenUsage,
                  isLocalMainTurn,
                );
                if (delta !== null) {
                  const turnModel =
                    effectiveTurnId !== undefined
                      ? turnProgress.modelByTurnId.get(effectiveTurnId)
                      : undefined;
                  tokenTelemetry.value.record({
                    provider: PROVIDER,
                    model: turnModel ?? turnProgress.activeModel ?? requestedModel,
                    totals: delta,
                  });
                }
              }
            }
            // Codex died in the middle of its turn. No turn/completed is coming.
            const diedMidTurn =
              event.method === "session/exited" && runningTurn !== undefined
                ? [makeProcessDiedTurnEvent(event, runningTurn.id)]
                : [];
            if (diedMidTurn.length > 0) {
              yield* Effect.logWarning("Codex stopped in the middle of a turn", {
                threadId: event.threadId,
                reason: event.message,
              });
            }
            const mappedEvents = (yield* withUsageLimitReset([
              ...diedMidTurn,
              ...mapToRuntimeEvents(event, event.threadId),
            ])).map((runtimeEvent) => {
              if (runtimeEvent.type !== "thread.token-usage.updated") {
                return runtimeEvent;
              }
              const usage =
                threadUsage.latestThreadUsage !== undefined &&
                runtimeEvent.payload.usage.threadUsage === undefined
                  ? { ...runtimeEvent.payload.usage, threadUsage: threadUsage.latestThreadUsage }
                  : runtimeEvent.payload.usage;
              threadUsage.latestSnapshot = usage;
              return usage === runtimeEvent.payload.usage
                ? runtimeEvent
                : { ...runtimeEvent, payload: { usage } };
            });
            if (event.turnId !== undefined && mappedEvents.some(isAgentOutputEvent)) {
              turnProgress.workedTurnIds.add(event.turnId);
              signInResends.delete(input.threadId);
            }
            // A running app server keeps a sign-in renewal that failed, while
            // a fresh one reads what is on disk now. So a message Codex has
            // done nothing with yet goes again on a new one, once, and the
            // user only hears about it if that fails too.
            const signInError = authenticationRuntimeError(mappedEvents);
            const resend =
              signInError !== undefined &&
              event.turnId !== undefined &&
              turnProgress.sent?.turnId === event.turnId &&
              !turnProgress.workedTurnIds.has(event.turnId) &&
              !signInResends.has(input.threadId)
                ? turnProgress.sent.resend
                : undefined;
            const runtimeEvents =
              resend !== undefined ? [makeSignInResendWarning(event)] : mappedEvents;
            if (runtimeEvents.length === 0) {
              yield* Effect.logDebug("ignoring unhandled Codex provider event", {
                method: event.method,
                threadId: event.threadId,
                turnId: event.turnId,
                itemId: event.itemId,
              });
              return;
            }
            for (const current of runtimeEvents) {
              if (
                current.type === "subagent.metadata.updated" &&
                current.payload.agentThreadId !== undefined
              ) {
                const subagentModel = current.payload.resolvedModel ?? current.payload.model;
                if (subagentModel !== undefined) {
                  childModelByProviderThread.set(current.payload.agentThreadId, subagentModel);
                }
              }
              if (
                (current.type === "turn.started" ||
                  current.type === "turn.completed" ||
                  current.type === "turn.aborted") &&
                current.turnId !== undefined
              ) {
                turnProgress.observedTurnIds.add(current.turnId);
              }
              if (current.type === "turn.started" && current.payload.model !== undefined) {
                const startedModel = normalizeModelSlug(current.payload.model) ?? undefined;
                turnProgress.activeModel = startedModel;
                if (current.turnId !== undefined && startedModel !== undefined) {
                  rememberCodexTurnModel(turnProgress.modelByTurnId, current.turnId, startedModel);
                }
              }
              if (current.type === "model.rerouted") {
                const reroutedModel = normalizeModelSlug(current.payload.toModel) ?? undefined;
                if (reroutedModel !== undefined) {
                  turnProgress.activeModel = reroutedModel;
                  const targetTurnId = current.turnId ?? runningTurn?.id;
                  if (targetTurnId !== undefined) {
                    rememberCodexTurnModel(turnProgress.modelByTurnId, targetTurnId, reroutedModel);
                  }
                }
              }
              const startsTurn =
                current.type === "turn.started" && current.turnId !== runningTurn?.id;
              const endsTurn =
                ((current.type === "turn.completed" || current.type === "turn.aborted") &&
                  (current.turnId === undefined || current.turnId === runningTurn?.id)) ||
                (current.type === "runtime.error" &&
                  current.turnId !== undefined &&
                  current.turnId === runningTurn?.id);
              if (!startsTurn && !endsTurn && current.type !== "session.exited") continue;
              const succeeded =
                current.type === "turn.completed" &&
                current.payload.state === "completed" &&
                current.turnId === runningTurn?.id;
              if (runningTurn?.fallback && !succeeded) {
                yield* Queue.offerAll(
                  runtimeEventQueue,
                  mapToRuntimeEvents(runningTurn.fallback, event.threadId),
                );
              }
              runningTurn =
                startsTurn && current.turnId
                  ? { id: current.turnId, providerThreadId: event.providerThreadId }
                  : undefined;
            }
            yield* Queue.offerAll(runtimeEventQueue, runtimeEvents);
            if (sideAnswer === undefined && runtime.readThreadUsage !== undefined) {
              const completedEvent = runtimeEvents.find(
                (
                  runtimeEvent,
                ): runtimeEvent is Extract<ProviderRuntimeEvent, { type: "turn.completed" }> =>
                  runtimeEvent.type === "turn.completed",
              );
              if (
                completedEvent !== undefined &&
                (completedEvent.payload.state === "completed" ||
                  (threadUsage.latestSnapshot !== undefined &&
                    threadUsage.latestSnapshot.usedTokens > 0))
              ) {
                yield* refreshThreadUsage({
                  threadId: input.threadId,
                  runtime,
                  scope: sessionScope,
                  state: threadUsage,
                  completedEventId: completedEvent.eventId,
                  ...(completedEvent.turnId !== undefined ? { turnId: completedEvent.turnId } : {}),
                });
              }
            }
            yield* followTurnsForSuggestions({
              threadId: input.threadId,
              runtime,
              scope: sessionScope,
              suggestions,
              runtimeEvents,
            });
            // A dead child (crash or graceful close outside stopSession) must
            // not linger in the session map: hasSession/listSessions would
            // keep routing turns to it instead of letting the next turn start
            // a fresh session from the resume cursor.
            if (runtimeEvents.some((runtimeEvent) => runtimeEvent.type === "session.exited")) {
              const session = sessions.get(event.threadId);
              if (session && !session.stopped) {
                yield* stopSessionInternal(session, {
                  interruptEventFiber: false,
                });
              }
            }
            if (
              options?.onAccountRateLimitsUpdated &&
              event.method === "account/rateLimits/updated"
            ) {
              const rateLimitsPayload = readPayload(
                EffectCodexSchema.V2AccountRateLimitsUpdatedNotification,
                event.payload,
              );
              if (rateLimitsPayload) {
                yield* options
                  .onAccountRateLimitsUpdated(rateLimitsPayload.rateLimits)
                  .pipe(Effect.ignoreCause({ log: true }));
              }
            }
            if (signInError !== undefined) {
              if (resend !== undefined) {
                resendingTurn = true;
                signInResends.add(input.threadId);
              }
              // Gone before the exit is reported: the resend must not find
              // this runtime still routable.
              const session = sessions.get(event.threadId);
              if (session && !session.stopped) {
                yield* stopSessionInternal(session, {
                  interruptEventFiber: false,
                });
              }
              yield* Queue.offer(
                runtimeEventQueue,
                makeAuthenticationSessionExitedEvent(
                  event,
                  resend !== undefined
                    ? { ...resend, error: signInError.payload.message }
                    : undefined,
                ),
              );
            }
          }),
        ).pipe(Effect.forkDetach);

        const isNonLockdownStart = sideAnswer === undefined;
        if (isNonLockdownStart) {
          startingNonLockdownSessions += 1;
        }
        const started = yield* Effect.gen(function* () {
          const startedResult = yield* (
            adoptedStandby
              ? runtime.start({
                  cwd: runtimeInput.cwd,
                  model: runtimeInput.model,
                  serviceTier: runtimeInput.serviceTier,
                  projectInstructions: runtimeInput.projectInstructions,
                  resumeCursor: runtimeInput.resumeCursor,
                  resumeRequired: runtimeInput.resumeRequired,
                  forkFrom: runtimeInput.forkFrom,
                })
              : runtime.start()
          ).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapterProcessError({
                  provider: PROVIDER,
                  threadId: input.threadId,
                  detail: cause.message,
                  cause,
                }),
            ),
            Effect.onError(() =>
              runtime.close.pipe(
                Effect.andThen(Effect.ignore(Scope.close(sessionScope, Exit.void))),
                Effect.andThen(Fiber.interrupt(eventFiber)),
                Effect.ignore,
              ),
            ),
          );

          sessions.set(input.threadId, {
            threadId: input.threadId,
            scope: sessionScope,
            runtime,
            eventFiber,
            // Render the cross-driver handoff seed once at start; consumed on the
            // first turn. Only honored when there is no native resume cursor.
            pendingContextSeedText:
              input.contextSeed !== undefined && resumeCursor === undefined
                ? renderThreadContextSeed(input.contextSeed)
                : undefined,
            stopped: false,
            lockdown: input.lockdown !== undefined,
            extensionsGeneration: startedExtensionsGeneration,
            turnProgress,
            suggestions,
            threadUsage,
          });
          sessionScopeTransferred = true;
          return startedResult;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (isNonLockdownStart) {
                startingNonLockdownSessions = Math.max(0, startingNonLockdownSessions - 1);
                if (
                  startingNonLockdownSessions === 0 &&
                  pickActiveNonLockdownSession(undefined) === undefined
                ) {
                  skillsRefreshPending = false;
                }
              }
            }),
          ),
        );
        if (isNonLockdownStart && skillsRefreshPending) {
          yield* scheduleSkillsRefresh(input.threadId);
        }

        return { ...started, standbyAdopted: adoptedStandby !== undefined };
      }),
    ).pipe(withCodexStartupSpan("CodexAdapter.startSession"));

  const resolveAttachment = Effect.fn("resolveAttachment")(function* (
    method: "turn/start" | "turn/steer",
    attachment: ChatAttachment,
    supportsAudio: boolean,
  ) {
    const attachmentPath = resolveAttachmentPath({
      attachmentsDir: serverConfig.attachmentsDir,
      attachment,
    });
    if (!attachmentPath) {
      return yield* new ProviderAdapterRequestError({
        provider: PROVIDER,
        method,
        detail: `Invalid attachment id '${attachment.id}'.`,
      });
    }
    if (attachment.type === "file") {
      const stagedFileExists = yield* fileSystem
        .exists(attachmentPath)
        .pipe(Effect.catch(() => Effect.succeed(false)));
      if (!stagedFileExists) {
        return yield* new ProviderAdapterRequestError({
          provider: PROVIDER,
          method,
          detail: `Attachment file '${attachment.name}' is missing.`,
        });
      }
      if (supportsAudio && isCodexAudioFile(attachment)) {
        return { type: "localAudio" as const, path: attachmentPath };
      }
      return {
        type: "text" as const,
        text: buildFileAttachmentNote(attachment, attachmentPath),
      };
    }
    const bytes = yield* fileSystem.readFile(attachmentPath).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method,
            detail: `Failed to read attachment file: ${cause.message}.`,
            cause,
          }),
      ),
    );
    return {
      type: "image" as const,
      url: `data:${attachment.mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
    };
  });

  const resolveAttachments = Effect.fn("resolveAttachments")(function* (
    session: CodexAdapterSessionContext,
    method: "turn/start" | "turn/steer",
    attachments: ReadonlyArray<ChatAttachment>,
    model?: string,
  ) {
    const supportsAudio =
      attachments.some(isCodexAudioFile) && (yield* session.runtime.supportsAudio(model));
    return yield* Effect.forEach(
      attachments,
      (attachment) => resolveAttachment(method, attachment, supportsAudio),
      { concurrency: method === "turn/start" ? 4 : 1 },
    );
  });

  // Reload MCP servers in-session when Settings changed them after this
  // app-server started. Best-effort: on failure, keep the old generation so
  // the next request retries without blocking this turn.
  const reloadMcpServersIfStale = (session: CodexAdapterSessionContext) =>
    Effect.gen(function* () {
      if (session.lockdown || session.extensionsGeneration === extensionsGeneration) {
        return;
      }
      const targetGeneration = extensionsGeneration;
      yield* session.runtime.reloadMcpServers.pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            session.extensionsGeneration = targetGeneration;
          }),
        ),
        Effect.catch((error) =>
          Effect.logWarning("codex adapter failed to reload MCP servers in-session", {
            threadId: session.threadId,
            error: error.message,
          }),
        ),
      );
    });

  const sendTurn: CodexAdapterShape["sendTurn"] = Effect.fn("sendTurn")(function* (input) {
    const session = yield* requireSession(input.threadId);
    const model =
      input.modelSelection?.instanceId === boundInstanceId ? input.modelSelection.model : undefined;
    const codexAttachments = yield* resolveAttachments(
      session,
      "turn/start",
      input.attachments ?? [],
      model,
    );
    yield* reloadMcpServersIfStale(session);
    // The last turn's suggestion is moot once another message goes.
    yield* dropSuggestion(session.suggestions);
    // Cross-driver handoff: lead the first turn with the rendered seed, then
    // continue natively on subsequent turns.
    const pendingContextSeedText = session.pendingContextSeedText;
    const seededInput =
      pendingContextSeedText !== undefined
        ? withContextSeedPreamble(pendingContextSeedText, input.input)
        : input.input;
    const reasoningEffort =
      input.modelSelection?.instanceId === boundInstanceId
        ? getModelSelectionStringOptionValue(input.modelSelection, "reasoningEffort")
        : undefined;
    const serviceTier = resolveCodexAppServerServiceTier(input.modelSelection, {
      instanceId: boundInstanceId,
    });
    const turn = yield* session.runtime
      .sendTurn({
        ...(input.messageId !== undefined ? { clientUserMessageId: input.messageId } : {}),
        ...(seededInput !== undefined ? { input: seededInput } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(reasoningEffort
          ? {
              effort: reasoningEffort as EffectCodexSchema.V2TurnStartParams__ReasoningEffort,
            }
          : {}),
        ...(serviceTier !== undefined ? { serviceTier } : {}),
        ...(input.interactionMode !== undefined ? { interactionMode: input.interactionMode } : {}),
        ...(input.skills !== undefined
          ? {
              skills: input.skills.map((skill) => ({
                type: "skill" as const,
                name: skill.name,
                path: skill.path,
              })),
            }
          : {}),
        ...(codexAttachments.length > 0 ? { attachments: codexAttachments } : {}),
      })
      .pipe(Effect.mapError((cause) => mapCodexRuntimeError(input.threadId, "turn/start", cause)));
    // A cross-driver handoff's seed goes once, with this turn: no resend for it.
    session.turnProgress.observedTurnIds.add(turn.turnId);
    if (model !== undefined) {
      const normalized = normalizeModelSlug(model) ?? undefined;
      session.turnProgress.activeModel = normalized;
      if (normalized !== undefined) {
        rememberCodexTurnModel(session.turnProgress.modelByTurnId, turn.turnId, normalized);
      }
    } else if (session.turnProgress.activeModel !== undefined) {
      rememberCodexTurnModel(
        session.turnProgress.modelByTurnId,
        turn.turnId,
        session.turnProgress.activeModel,
      );
    }
    session.turnProgress.sent = {
      turnId: turn.turnId,
      ...(input.resend !== undefined && pendingContextSeedText === undefined
        ? { resend: input.resend }
        : {}),
    };
    if (pendingContextSeedText !== undefined) {
      session.pendingContextSeedText = undefined;
    }
    if (input.suggestNextMessage === true && input.interactionMode !== "plan") {
      yield* suggestAfterTurn(session, {
        turnId: turn.turnId,
        model,
        ready: input.suggestionReady ?? Effect.succeed(true),
      });
    }
    return turn;
  });

  const steerTurn: NonNullable<CodexAdapterShape["steerTurn"]> = Effect.fn("steerTurn")(function* (
    input: ProviderSteerTurnInput,
  ) {
    const session = yield* requireSession(input.threadId);
    const codexAttachments = yield* resolveAttachments(
      session,
      "turn/steer",
      input.attachments ?? [],
    );
    // A resend wouldn't carry what is steered in.
    session.turnProgress.workedTurnIds.add(input.expectedTurnId);
    return yield* session.runtime
      .steerTurn({
        expectedTurnId: input.expectedTurnId,
        ...(input.messageId !== undefined ? { clientUserMessageId: input.messageId } : {}),
        ...(input.input !== undefined ? { input: input.input } : {}),
        ...(input.skills !== undefined
          ? {
              skills: input.skills.map((skill) => ({
                type: "skill" as const,
                name: skill.name,
                path: skill.path,
              })),
            }
          : {}),
        ...(codexAttachments.length > 0 ? { attachments: codexAttachments } : {}),
      })
      .pipe(Effect.mapError((cause) => mapCodexRuntimeError(input.threadId, "turn/steer", cause)));
  });

  const startReview: NonNullable<CodexAdapterShape["startReview"]> = Effect.fn("startReview")(
    function* (input) {
      const session = yield* requireSession(input.threadId);
      yield* reloadMcpServersIfStale(session);
      const reviewTurn = yield* session.runtime
        .startReview({
          target: input.target,
          ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
        })
        .pipe(
          Effect.mapError((cause) => mapCodexRuntimeError(input.threadId, "review/start", cause)),
        );
      if (reviewTurn.turnId !== null) {
        session.turnProgress.observedTurnIds.add(reviewTurn.turnId);
        if (session.turnProgress.activeModel !== undefined) {
          rememberCodexTurnModel(
            session.turnProgress.modelByTurnId,
            reviewTurn.turnId,
            session.turnProgress.activeModel,
          );
        }
        if (input.suggestionReady !== undefined) {
          yield* suggestAfterTurn(session, {
            turnId: reviewTurn.turnId,
            model: input.modelSelection?.model,
            ready: input.suggestionReady,
          });
        }
      }
      return reviewTurn;
    },
  );

  const requireSession = Effect.fn("requireSession")(function* (threadId: ThreadId) {
    const session = sessions.get(threadId);
    if (!session || session.stopped) {
      return yield* new ProviderAdapterSessionNotFoundError({
        provider: PROVIDER,
        threadId,
      });
    }
    return session;
  });

  const interruptTurn: CodexAdapterShape["interruptTurn"] = (threadId, turnId) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.interruptTurn(turnId)),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "turn/interrupt", cause),
      ),
    );

  const realtimeStart: NonNullable<CodexAdapterShape["realtimeStart"]> = (threadId, options) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) =>
        session.runtime.realtimeStart(
          options?.outputModality !== undefined
            ? { outputModality: options.outputModality }
            : undefined,
        ),
      ),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/realtime/start", cause),
      ),
    );

  const realtimeStop: NonNullable<CodexAdapterShape["realtimeStop"]> = (threadId) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.realtimeStop),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/realtime/stop", cause),
      ),
    );

  const realtimeAppendAudio: NonNullable<CodexAdapterShape["realtimeAppendAudio"]> = (input) =>
    requireSession(input.threadId).pipe(
      Effect.flatMap((session) => session.runtime.realtimeAppendAudio(input.audio)),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(input.threadId, "thread/realtime/appendAudio", cause),
      ),
    );

  const realtimeListVoices: NonNullable<CodexAdapterShape["realtimeListVoices"]> = (threadId) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.realtimeListVoices),
      Effect.map((voices) => ({ voices })),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/realtime/listVoices", cause),
      ),
    );

  const compactContext: NonNullable<CodexAdapterShape["compactContext"]> = (threadId) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.compactContext),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/compact/start", cause),
      ),
    );

  const mapMcpAppError =
    (threadId: ThreadId, method: string) =>
    (cause: ProviderAdapterSessionNotFoundError | CodexSessionRuntimeError) =>
      cause._tag === "ProviderAdapterSessionNotFoundError"
        ? cause
        : mapCodexRuntimeError(threadId, method, cause);

  const readMcpResource: NonNullable<CodexAdapterShape["readMcpResource"]> = (threadId, input) =>
    requireSession(threadId).pipe(
      Effect.tap(reloadMcpServersIfStale),
      Effect.flatMap((session) => session.runtime.readMcpResource(input)),
      Effect.map((response) =>
        response.contents.map((content) => ({
          uri: content.uri,
          ...(content.mimeType ? { mimeType: content.mimeType } : {}),
          ...("text" in content && typeof content.text === "string" ? { text: content.text } : {}),
          ...("blob" in content && typeof content.blob === "string" ? { blob: content.blob } : {}),
          ...(content._meta !== undefined ? { _meta: content._meta } : {}),
        })),
      ),
      Effect.mapError(mapMcpAppError(threadId, "mcpServer/resource/read")),
    );

  const callMcpTool: NonNullable<CodexAdapterShape["callMcpTool"]> = (threadId, input) =>
    requireSession(threadId).pipe(
      Effect.tap(reloadMcpServersIfStale),
      Effect.flatMap((session) =>
        session.runtime.callMcpTool({
          server: input.server,
          tool: input.tool,
          // Arguments arrive as JSON from the card's view, over RPC.
          arguments: input.arguments as EffectCodexSchema.V2McpServerToolCallParams["arguments"],
        }),
      ),
      Effect.map((response): McpAppToolResult => ({
        content: response.content,
        ...(isJsonObject(response.structuredContent)
          ? { structuredContent: response.structuredContent }
          : {}),
        ...(response.isError ? { isError: true } : {}),
        ...(isJsonObject(response._meta) ? { _meta: response._meta } : {}),
      })),
      Effect.mapError(mapMcpAppError(threadId, "mcpServer/tool/call")),
    );

  const readMcpToolUi: NonNullable<CodexAdapterShape["readMcpToolUi"]> = (threadId, input) =>
    requireSession(threadId).pipe(
      Effect.tap(reloadMcpServersIfStale),
      Effect.flatMap((session) => session.runtime.listMcpServerTools(input.server)),
      Effect.map((response) => {
        const server = response.data.find((entry) => entry.name === input.server);
        const tool = server
          ? Object.values(server.tools).find((candidate) => candidate.name === input.tool)
          : undefined;
        // A tool the server lists without app metadata declares none; one it
        // does not list at all is unknown.
        return tool === undefined ? undefined : mcpToolUiFromMeta(tool._meta);
      }),
      Effect.mapError(mapMcpAppError(threadId, "mcpServerStatus/list")),
    );

  /** The model settings a goal's own turns need. A pause or a budget change starts none. */
  const goalSettings = (
    input: Parameters<NonNullable<CodexAdapterShape["setThreadGoal"]>>[0],
  ): CodexGoalSettings | undefined => {
    const startsWork =
      input.status === "active" || (input.status === undefined && input.objective !== undefined);
    const selection = input.modelSelection;
    if (!startsWork || selection?.instanceId !== boundInstanceId) return undefined;
    const effort = getModelSelectionStringOptionValue(selection, "reasoningEffort");
    const serviceTier = resolveCodexAppServerServiceTier(selection, {
      instanceId: boundInstanceId,
    });
    return {
      model: selection.model,
      ...(effort ? { effort: effort as EffectCodexSchema.V2TurnStartParams__ReasoningEffort } : {}),
      ...(serviceTier !== undefined ? { serviceTier } : {}),
    };
  };

  const setThreadGoal: NonNullable<CodexAdapterShape["setThreadGoal"]> = (input) =>
    requireSession(input.threadId).pipe(
      Effect.flatMap((session) => {
        const settings = goalSettings(input);
        return session.runtime
          .setGoal({
            origin: input.origin,
            ...(input.objective !== undefined ? { objective: input.objective } : {}),
            ...(input.status !== undefined ? { status: input.status } : {}),
            ...(input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget } : {}),
            ...(settings !== undefined ? { settings } : {}),
            ...(input.context !== undefined ? { context: input.context } : {}),
          })
          .pipe(
            // The runtime knows whether Codex took the model. Usage is counted against it.
            Effect.tap(() =>
              settings === undefined
                ? Effect.void
                : session.runtime.getSession.pipe(
                    Effect.map(({ model }) => {
                      session.turnProgress.activeModel = normalizeModelSlug(model) ?? undefined;
                    }),
                  ),
            ),
          );
      }),
      Effect.map(normalizeCodexThreadGoal),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(input.threadId, "thread/goal/set", cause),
      ),
    );

  const getThreadGoal: NonNullable<CodexAdapterShape["getThreadGoal"]> = (threadId) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.getGoal),
      Effect.map((goal) => (goal === null ? null : normalizeCodexThreadGoal(goal))),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/goal/get", cause),
      ),
    );

  const clearThreadGoal: NonNullable<CodexAdapterShape["clearThreadGoal"]> = (threadId) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.clearGoal),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/goal/clear", cause),
      ),
    );

  const readThread: CodexAdapterShape["readThread"] = (threadId) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.readThread),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/read", cause),
      ),
      Effect.map((snapshot) => ({
        threadId,
        turns: snapshot.turns,
      })),
    );

  /** Resolves a stored provider thread the session may act on: one whose
   *  ancestry reaches this session's root within the supported nesting depth.
   *  Returns the thread's metadata; anything else is a request error. */
  const authorizeSubagentThread = Effect.fn("authorizeSubagentThread")(function* (
    context: CodexAdapterSessionContext,
    threadId: ThreadId,
    agentId: string,
    options: {
      readonly requestError: (detail: string, code?: string) => ProviderAdapterRequestError;
      readonly parentThreadDetail: string;
    },
  ) {
    const { requestError } = options;
    const rootThreadId = yield* context.runtime.readProviderThreadId.pipe(
      Effect.mapError((cause) => mapCodexRuntimeError(threadId, "thread/read", cause)),
    );
    if (agentId === rootThreadId) {
      return yield* requestError(options.parentThreadDetail, "subagent_input_invalid_target");
    }

    const readStoredThreadMetadata = (providerThreadId: string) =>
      context.runtime
        .readStoredThreadMetadata(providerThreadId)
        .pipe(Effect.mapError((cause) => mapCodexRuntimeError(threadId, "thread/read", cause)));
    const candidate = yield* readStoredThreadMetadata(agentId);
    const visited = new Set<string>([candidate.id]);
    let current = candidate;

    for (let depth = 0; depth < CODEX_SUBAGENT_MAX_ANCESTRY_DEPTH; depth += 1) {
      const parentThreadId = readCodexSubagentParentThreadId(current);
      if (parentThreadId === rootThreadId) {
        return candidate;
      }
      if (!parentThreadId || visited.has(parentThreadId)) {
        return yield* requestError(
          `Codex thread '${agentId}' is not a subagent of this conversation.`,
          "subagent_input_invalid_target",
        );
      }
      visited.add(parentThreadId);
      current = yield* readStoredThreadMetadata(parentThreadId);
    }

    return yield* requestError(
      `Codex thread '${agentId}' exceeded the supported subagent nesting depth.`,
      "subagent_input_invalid_target",
    );
  });

  const sendSubagentInput: NonNullable<CodexAdapterShape["sendSubagentInput"]> = Effect.fn(
    "sendSubagentInput",
  )(function* (threadId, input) {
    const requestError = (detail: string, code?: string) =>
      new ProviderAdapterRequestError({
        provider: PROVIDER,
        method: "sendSubagentInput",
        detail,
        ...(code ? { code } : {}),
      });
    const context = yield* requireSession(threadId);
    yield* reloadMcpServersIfStale(context);
    const candidate = yield* authorizeSubagentThread(context, threadId, input.agentId, {
      requestError,
      parentThreadDetail: "Send to the parent thread through the composer instead.",
    });
    if (candidate.canAcceptDirectInput === false) {
      return yield* requestError(
        "This agent only accepts messages from its parent.",
        "subagent_input_parent_only",
      );
    }
    const response = yield* context.runtime
      .startStoredThreadTurn(candidate.id, input.text)
      .pipe(Effect.mapError((cause) => mapCodexRuntimeError(threadId, "turn/start", cause)));
    return { turnId: response.turn.id };
  });

  const readSubagentTranscript: NonNullable<CodexAdapterShape["readSubagentTranscript"]> =
    Effect.fn("readSubagentTranscript")(function* (threadId, input) {
      const requestError = (detail: string, _code?: string) =>
        new ProviderAdapterRequestError({
          provider: PROVIDER,
          method: "readSubagentTranscript",
          detail,
        });
      const context = yield* requireSession(threadId);
      const candidate = yield* authorizeSubagentThread(context, threadId, input.agentId, {
        requestError,
        parentThreadDetail: "The requested transcript belongs to the parent thread.",
      });

      // Legacy threads expose their stored turns through `thread/read`. The
      // cursor API only exists for Codex's explicit paginated history mode;
      // treating every newest-page read as paginated makes active legacy
      // subagents look empty (or fail with method-not-found on older CLIs).
      if (candidate.historyMode === "paginated" && (input.fromEnd || input.cursor !== undefined)) {
        const limit =
          input.limit !== undefined && input.limit > 0
            ? input.limit
            : CODEX_SUBAGENT_TRANSCRIPT_DEFAULT_LIMIT;
        const descendingEntries: ProviderSubagentTranscriptEntry[] = [];
        let cursor = input.cursor;
        let nextCursor: string | undefined;

        for (
          let pageNumber = 0;
          pageNumber < 32 && descendingEntries.length < limit;
          pageNumber += 1
        ) {
          const page = yield* context.runtime
            .readStoredThreadItems({
              threadId: candidate.id,
              deferImages: true,
              sortDirection: "desc",
              limit: limit - descendingEntries.length,
              ...(cursor !== undefined ? { cursor } : {}),
            })
            .pipe(
              Effect.mapError((cause) =>
                mapCodexRuntimeError(threadId, "thread/items/list", cause),
              ),
            );
          descendingEntries.push(
            ...mapCodexPaginatedTranscriptEntries(page.data.map((entry) => entry.item)),
          );
          nextCursor = page.nextCursor?.trim() || undefined;
          if (nextCursor === undefined || nextCursor === cursor) {
            break;
          }
          cursor = nextCursor;
        }

        return {
          entries: descendingEntries.toReversed(),
          truncated: nextCursor !== undefined,
          agent: mapCodexSubagentIdentity(candidate),
          ...(nextCursor !== undefined ? { nextCursor } : {}),
        };
      }

      const storedCandidate = yield* context.runtime
        .readStoredThread(candidate.id)
        .pipe(Effect.mapError((cause) => mapCodexRuntimeError(threadId, "thread/read", cause)));
      return mapCodexSubagentTranscript(
        storedCandidate,
        input.limit !== undefined || input.offset !== undefined || input.fromEnd
          ? {
              ...(input.limit !== undefined ? { limit: input.limit } : {}),
              ...(input.offset !== undefined ? { offset: input.offset } : {}),
              ...(input.fromEnd ? { fromEnd: true } : {}),
            }
          : undefined,
      );
    });

  const openExternalThreadClient = (cwd: string) => {
    const createClient = options?.makeAppServerClient ?? makeCodexAppServerClient;
    return createClient({
      binaryPath: codexConfig.binaryPath,
      ...(codexConfig.homePath ? { homePath: codexConfig.homePath } : {}),
      cwd,
      ...(options?.environment ? { environment: options.environment } : {}),
    }).pipe(Effect.tap(initializeCodexAppServerClient));
  };

  const listExternalThreads: NonNullable<CodexAdapterShape["listExternalThreads"]> = (input) =>
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* openExternalThreadClient(input.cwd);
        const page = yield* client.request("thread/list", {
          cwd: input.cwd,
          limit: Math.min(
            CODEX_EXTERNAL_THREAD_PAGE_SIZE_MAX,
            Math.max(1, input.limit ?? CODEX_EXTERNAL_THREAD_PAGE_SIZE),
          ),
          ...(input.cursor ? { cursor: input.cursor } : {}),
          ...(input.searchTerm ? { searchTerm: input.searchTerm } : {}),
          sortKey: "recency_at",
          sortDirection: "desc",
          sourceKinds: [...CODEX_EXTERNAL_THREAD_SOURCE_KINDS],
          useStateDbOnly: true,
        });
        const rootThreads = page.data.filter(
          (thread) =>
            !thread.parentThreadId &&
            typeof thread.source === "string" &&
            thread.threadSource !== CODEX_THREAD_SOURCE,
        );
        const data = yield* Effect.forEach(
          rootThreads,
          (thread) =>
            client.request("thread/read", { threadId: thread.id, includeTurns: true }).pipe(
              Effect.map((response) => {
                const messages = mapCodexExternalThreadMessages(response.thread);
                const active = thread.status.type === "active";
                return codexExternalThreadCandidate({
                  instanceId: boundInstanceId,
                  thread,
                  canImport: messages.length > 0 && !active,
                  ...(active
                    ? {
                        unavailableReason:
                          "Wait for this Codex session's active run to finish before importing it.",
                      }
                    : messages.length === 0
                      ? {
                          unavailableReason:
                            "No user or assistant messages are stored for this session.",
                        }
                      : {}),
                });
              }),
              Effect.catch((cause) =>
                Effect.succeed(
                  codexExternalThreadCandidate({
                    instanceId: boundInstanceId,
                    thread,
                    canImport: false,
                    unavailableReason: externalThreadUnavailableReason(cause),
                  }),
                ),
              ),
            ),
          { concurrency: 4 },
        );
        return {
          data,
          ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
        };
      }),
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
      Effect.mapError(
        (cause) =>
          new ProviderAdapterRequestError({
            provider: PROVIDER,
            method: "thread/list",
            detail: cause.message,
            cause,
          }),
      ),
    );

  const readExternalThread: NonNullable<CodexAdapterShape["readExternalThread"]> = (input) =>
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* openExternalThreadClient(input.expectedCwd);
        const response = yield* client.request("thread/read", {
          threadId: input.providerThreadId,
          includeTurns: true,
        });
        const thread = response.thread;
        if (thread.threadSource === CODEX_THREAD_SOURCE) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "readExternalThread",
            issue: "This Codex conversation is already managed by Threadlines.",
          });
        }
        if (thread.parentThreadId || typeof thread.source !== "string") {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "readExternalThread",
            issue: "Subagent conversations cannot be imported as root Threadlines threads.",
          });
        }
        if (thread.status.type === "active") {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "readExternalThread",
            issue: "Wait for this Codex session's active run to finish before importing it.",
          });
        }
        if (
          normalizeCwdForComparison(thread.cwd) !== normalizeCwdForComparison(input.expectedCwd)
        ) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "readExternalThread",
            issue: "The Codex session belongs to a different project directory.",
          });
        }
        const messages = mapCodexExternalThreadMessages(thread);
        if (messages.length === 0) {
          return yield* new ProviderAdapterValidationError({
            provider: PROVIDER,
            operation: "readExternalThread",
            issue: "The Codex session has no user or assistant messages to import.",
          });
        }
        const candidate = codexExternalThreadCandidate({
          instanceId: boundInstanceId,
          thread,
          canImport: true,
        });
        return { candidate, messages } satisfies ProviderExternalThreadSnapshot;
      }),
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
      Effect.mapError((cause) =>
        isProviderAdapterValidationError(cause)
          ? cause
          : new ProviderAdapterRequestError({
              provider: PROVIDER,
              method: "thread/read",
              detail: cause.message,
              cause,
            }),
      ),
    );

  const rollbackThread: CodexAdapterShape["rollbackThread"] = (threadId, numTurns) => {
    if (!Number.isInteger(numTurns) || numTurns < 1) {
      return Effect.fail(
        new ProviderAdapterValidationError({
          provider: PROVIDER,
          operation: "rollbackThread",
          issue: "numTurns must be an integer >= 1.",
        }),
      );
    }

    return requireSession(threadId).pipe(
      Effect.tap((session) => invalidateThreadUsage(session.threadUsage)),
      Effect.flatMap((session) =>
        session.runtime
          .rollbackThread(numTurns)
          .pipe(Effect.tap(() => invalidateThreadUsage(session.threadUsage))),
      ),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/rollback", cause),
      ),
      Effect.map((snapshot) => ({
        threadId,
        turns: snapshot.turns,
      })),
    );
  };

  const deleteThread: NonNullable<CodexAdapterShape["deleteThread"]> = (threadId) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) =>
        session.runtime.deleteThread.pipe(Effect.ensuring(stopSessionInternal(session))),
      ),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "thread/delete", cause),
      ),
    );

  const respondToRequest: CodexAdapterShape["respondToRequest"] = (threadId, requestId, decision) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.respondToRequest(requestId, decision)),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "item/requestApproval/decision", cause),
      ),
    );

  const respondToUserInput: CodexAdapterShape["respondToUserInput"] = (
    threadId,
    requestId,
    answers,
  ) =>
    requireSession(threadId).pipe(
      Effect.flatMap((session) => session.runtime.respondToUserInput(requestId, answers)),
      Effect.mapError((cause) =>
        cause._tag === "ProviderAdapterSessionNotFoundError"
          ? cause
          : mapCodexRuntimeError(threadId, "item/tool/requestUserInput", cause),
      ),
    );

  /** A usage-limit failure gets the reset time the account's usage reading names. */
  const withUsageLimitReset = Effect.fnUntraced(function* (
    events: ReadonlyArray<ProviderRuntimeEvent>,
  ) {
    if (!options?.readUsageLimit) return events;
    const needsReset = events.some(
      (event) =>
        event.type === "turn.completed" &&
        event.payload.usageLimit !== undefined &&
        event.payload.usageLimit.resetsAt === undefined,
    );
    if (!needsReset) return events;
    const reading = yield* options.readUsageLimit.pipe(Effect.orElseSucceed(() => undefined));
    if (reading === undefined) return events;
    return events.map((event) =>
      event.type === "turn.completed" && event.payload.usageLimit !== undefined
        ? { ...event, payload: { ...event.payload, usageLimit: reading } }
        : event,
    );
  });

  /** Stops the suggestion a session is making: its turn is no longer the latest. */
  const dropSuggestion = (suggestions: CodexSuggestionState) =>
    Effect.suspend(() => {
      const making = suggestions.making;
      suggestions.making = undefined;
      return making ? Fiber.interrupt(making).pipe(Effect.asVoid) : Effect.void;
    });

  /**
   * One sample of what the person would type next after `turnId`, published
   * as that turn's prompt suggestion. A sample that fails, comes back empty
   * or reads like no message leaves none; so does a suggestion the setting or
   * the account's usage stopped while it was made.
   */
  const makeSuggestion = (input: {
    readonly promptSuggestions: NonNullable<CodexAdapterLiveOptions["promptSuggestions"]>;
    readonly threadId: ThreadId;
    readonly runtime: CodexSessionRuntimeShape;
    readonly turnId: TurnId;
    readonly model: string | undefined;
    readonly fallbackModel?: string | undefined;
    readonly ready: Effect.Effect<boolean>;
    readonly completedEventId: EventId;
  }) =>
    Effect.gen(function* () {
      const { promptSuggestions } = input;
      if (!(yield* promptSuggestions.shouldSuggest) || !(yield* input.ready)) return;
      const effort = yield* promptSuggestions.effortFor(input.model);
      const consentSnapshot = Option.isSome(tokenTelemetry)
        ? tokenTelemetry.value.captureConsent()
        : null;
      const sample = yield* input.runtime.sampleThread({
        expectedTurnId: input.turnId,
        prompt: CODEX_SUGGESTION_PROMPT,
        ...(effort !== undefined ? { effort } : {}),
        disableMcp: true,
      });
      const inspected = inspectCodexSuggestionFromSample(sample.text);
      const suggestion = inspected.accepted ? inspected.suggestion : undefined;
      // Samples write no transcript, so their usage is only here.
      if (Option.isSome(tokenTelemetry)) {
        const sampleTotals = tokenTotalsFromInclusiveInput({
          inputTokens: sample.inputTokens,
          cachedInputTokens: sample.cachedInputTokens,
          outputTokens: sample.outputTokens,
        });
        if (sampleTotals !== null) {
          tokenTelemetry.value.record(
            {
              provider: PROVIDER,
              model: input.model ?? input.fallbackModel,
              totals: sampleTotals,
            },
            consentSnapshot,
          );
        }
      }
      yield* Effect.annotateCurrentSpan({
        "codex.suggestion.kept": inspected.accepted,
        ...(!inspected.accepted ? { "codex.suggestion.filter_reason": inspected.reason } : {}),
        "codex.suggestion.input_tokens": sample.inputTokens ?? -1,
        "codex.suggestion.cached_input_tokens": sample.cachedInputTokens ?? -1,
        "codex.suggestion.output_tokens": sample.outputTokens ?? -1,
      });
      if (suggestion === undefined || !(yield* promptSuggestions.shouldSuggest)) return;
      yield* Queue.offer(runtimeEventQueue, {
        type: "turn.prompt-suggestion.updated",
        eventId: EventId.make(`${input.completedEventId}:prompt-suggestion`),
        provider: PROVIDER,
        createdAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
        threadId: input.threadId,
        turnId: input.turnId,
        payload: { suggestion },
      });
    }).pipe(
      Effect.withSpan("CodexAdapter.suggestNextMessage"),
      // Codex refuses a sample once the thread moved on, or times it out.
      Effect.catch((cause) =>
        Effect.logDebug("Codex made no suggestion", { threadId: input.threadId, cause }),
      ),
    );

  /** Starts the suggestion after `turnId`, in place of any still being made. */
  const startSuggestion = Effect.fnUntraced(function* (input: {
    readonly promptSuggestions: NonNullable<CodexAdapterLiveOptions["promptSuggestions"]>;
    readonly threadId: ThreadId;
    readonly runtime: CodexSessionRuntimeShape;
    readonly scope: Scope.Scope;
    readonly suggestions: CodexSuggestionState;
    readonly turnId: TurnId;
    readonly model: string | undefined;
    readonly fallbackModel?: string | undefined;
    readonly ready: Effect.Effect<boolean>;
    readonly completedEventId: EventId;
  }) {
    yield* dropSuggestion(input.suggestions);
    input.suggestions.making = yield* makeSuggestion(input).pipe(Effect.forkIn(input.scope));
  });

  /** Asks for a suggestion once `turnId` completes, or now when it already has. */
  const suggestAfterTurn = Effect.fnUntraced(function* (
    session: CodexAdapterSessionContext,
    turn: {
      readonly turnId: TurnId;
      readonly model: string | undefined;
      readonly ready: Effect.Effect<boolean>;
    },
  ) {
    const promptSuggestions = options?.promptSuggestions;
    const { suggestions } = session;
    if (!promptSuggestions || !suggestions.allowed) return;
    // A turn quicker than its own start reply has ended already.
    const ended = suggestions.endedUnmarked.get(turn.turnId);
    suggestions.endedUnmarked.delete(turn.turnId);
    const fallbackModel = session.turnProgress.activeModel;
    const request = {
      model: turn.model,
      ...(fallbackModel !== undefined ? { fallbackModel } : {}),
      ready: turn.ready,
    };
    if (ended === undefined) {
      suggestions.awaiting.set(turn.turnId, request);
    } else if (ended.completed) {
      yield* startSuggestion({
        ...request,
        promptSuggestions,
        threadId: session.threadId,
        runtime: session.runtime,
        scope: session.scope,
        suggestions,
        turnId: turn.turnId,
        completedEventId: ended.eventId,
      });
    }
  });

  /**
   * Follows a session's turns for its suggestions: a turn that starts ends
   * the one being made, and an awaited turn that completes starts the next,
   * in the session's scope.
   */
  const followTurnsForSuggestions = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly runtime: CodexSessionRuntimeShape;
    readonly scope: Scope.Scope;
    readonly suggestions: CodexSuggestionState;
    readonly runtimeEvents: ReadonlyArray<ProviderRuntimeEvent>;
  }) {
    const promptSuggestions = options?.promptSuggestions;
    if (!promptSuggestions || !input.suggestions.allowed) return;
    const { suggestions } = input;
    for (const event of input.runtimeEvents) {
      if (event.type === "turn.started") {
        yield* dropSuggestion(suggestions);
        continue;
      }
      if (event.type !== "turn.completed" || event.turnId === undefined) continue;
      const completed = event.payload.state === "completed";
      const awaited = suggestions.awaiting.get(event.turnId);
      if (awaited === undefined) {
        suggestions.endedUnmarked.set(event.turnId, { completed, eventId: event.eventId });
        for (const turnId of suggestions.endedUnmarked.keys()) {
          if (suggestions.endedUnmarked.size <= ENDED_UNMARKED_KEPT) break;
          suggestions.endedUnmarked.delete(turnId);
        }
        continue;
      }
      suggestions.awaiting.delete(event.turnId);
      if (!completed) continue;
      yield* startSuggestion({
        promptSuggestions,
        threadId: input.threadId,
        runtime: input.runtime,
        scope: input.scope,
        suggestions,
        turnId: event.turnId,
        model: awaited.model,
        ...(awaited.fallbackModel !== undefined ? { fallbackModel: awaited.fallbackModel } : {}),
        ready: awaited.ready,
        completedEventId: event.eventId,
      });
    }
  });

  const writeNativeEvent = Effect.fnUntraced(function* (event: ProviderEvent) {
    if (!nativeEventLogger) {
      return;
    }
    yield* nativeEventLogger
      .write(event, event.threadId, {
        streamFragment: CODEX_STREAM_FRAGMENT_METHODS.has(event.method),
      })
      .pipe(Effect.withTracerEnabled(false));
  });

  const invalidateThreadUsage = (state: CodexThreadUsageState) =>
    Effect.gen(function* () {
      state.generation += 1;
      state.providerThreadId = undefined;
      state.latestSnapshot = undefined;
      state.latestThreadUsage = undefined;
      const running = state.reading;
      state.reading = undefined;
      if (running !== undefined) {
        yield* Fiber.interrupt(running).pipe(Effect.asVoid);
      }
    });

  /**
   * Fetches Codex's server-estimated per-thread usage off the serial event
   * consumer after a turn completes, discarding replies superseded by a
   * rollback, thread replacement, or session stop.
   */
  const refreshThreadUsage = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly runtime: CodexSessionRuntimeShape;
    readonly scope: Scope.Scope;
    readonly state: CodexThreadUsageState;
    readonly completedEventId: EventId;
    readonly turnId?: TurnId;
  }) {
    const readThreadUsage = input.runtime.readThreadUsage;
    if (readThreadUsage === undefined) return;
    if (input.state.reading !== undefined) {
      yield* Fiber.interrupt(input.state.reading).pipe(Effect.asVoid);
      input.state.reading = undefined;
    }
    const generation = input.state.generation;
    const fiber = yield* Effect.gen(function* () {
      const result = yield* readThreadUsage().pipe(
        Effect.timeoutOption(CODEX_THREAD_USAGE_READ_TIMEOUT),
      );
      if (Option.isNone(result)) return;
      if (input.state.generation !== generation) return;
      const liveSession = sessions.get(input.threadId);
      if (!liveSession || liveSession.stopped || liveSession.threadUsage !== input.state) {
        return;
      }
      const { providerThreadId, response } = result.value;
      const rawThreadUsage = response.threadUsage;
      if (!rawThreadUsage || rawThreadUsage.threadId !== providerThreadId) {
        return;
      }
      if (
        input.state.providerThreadId !== undefined &&
        input.state.providerThreadId !== providerThreadId
      ) {
        return;
      }
      const normalized = normalizeCodexThreadUsageEstimate(rawThreadUsage);
      if (normalized === undefined) return;
      input.state.providerThreadId = providerThreadId;
      input.state.latestThreadUsage = normalized;
      const baseUsage = input.state.latestSnapshot;
      if (!baseUsage || baseUsage.usedTokens <= 0) return;
      const enrichedUsage: ThreadTokenUsageSnapshot = {
        ...baseUsage,
        threadUsage: normalized,
      };
      input.state.latestSnapshot = enrichedUsage;
      yield* Queue.offer(runtimeEventQueue, {
        type: "thread.token-usage.updated",
        eventId: EventId.make(`${input.completedEventId}:thread-usage`),
        provider: PROVIDER,
        createdAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
        threadId: input.threadId,
        ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
        providerRefs: { providerThreadId },
        payload: { usage: enrichedUsage },
      });
    }).pipe(
      Effect.catch((cause) =>
        Effect.logDebug("Codex thread usage read skipped", {
          threadId: input.threadId,
          cause,
        }),
      ),
      Effect.forkIn(input.scope),
    );
    input.state.reading = fiber;
  });

  const stopSessionInternal = Effect.fn("stopSessionInternal")(function* (
    session: CodexAdapterSessionContext,
    options?: { readonly interruptEventFiber?: boolean },
  ) {
    if (session.stopped) {
      return;
    }
    session.stopped = true;
    yield* invalidateThreadUsage(session.threadUsage);
    sessions.delete(session.threadId);
    yield* session.runtime.close.pipe(Effect.ignore);
    yield* Effect.ignore(Scope.close(session.scope, Exit.void));
    if (options?.interruptEventFiber !== false) {
      yield* Fiber.interrupt(session.eventFiber).pipe(Effect.ignore);
    }
  });

  const stopSession: CodexAdapterShape["stopSession"] = (threadId) =>
    Effect.gen(function* () {
      yield* standbyRuntimes.discard(threadId);
      const session = sessions.get(threadId);
      if (!session) {
        return;
      }
      yield* stopSessionInternal(session);
    });

  const listSessions: CodexAdapterShape["listSessions"] = () =>
    Effect.forEach(
      Array.from(sessions.values()).filter((session) => !session.stopped),
      (session) => session.runtime.getSession,
      { concurrency: 1 },
    );

  const hasSession: CodexAdapterShape["hasSession"] = (threadId) =>
    Effect.succeed(Boolean(sessions.get(threadId) && !sessions.get(threadId)?.stopped));

  const stopAll: CodexAdapterShape["stopAll"] = () =>
    Effect.gen(function* () {
      yield* standbyRuntimes.closeAll;
      const exits = yield* Effect.forEach(
        Array.from(sessions.values()),
        (session) => Effect.exit(stopSessionInternal(session)),
        { concurrency: "unbounded" },
      );
      const firstFailure = exits.find(Exit.isFailure);
      if (firstFailure) {
        return yield* Effect.failCause(firstFailure.cause);
      }
    });

  const noteExtensionsChanged: NonNullable<CodexAdapterShape["noteExtensionsChanged"]> = () =>
    Effect.gen(function* () {
      extensionsGeneration += 1;
      yield* standbyRuntimes.closeAll;
      if (options?.onExtensionsChanged) {
        yield* options.onExtensionsChanged().pipe(Effect.ignoreCause({ log: true }));
      }
      yield* scheduleSkillsRefresh(undefined, true);
    });

  yield* Effect.acquireRelease(Effect.void, () =>
    Effect.gen(function* () {
      adapterClosed = true;
      skillsRefreshPending = false;
      const pendingSkillsRefresh = skillsRefreshFiber;
      skillsRefreshFiber = undefined;
      if (pendingSkillsRefresh !== undefined) {
        yield* Fiber.interrupt(pendingSkillsRefresh).pipe(Effect.ignore);
      }
    }).pipe(
      Effect.andThen(stopAll()),
      Effect.andThen(Queue.shutdown(runtimeEventQueue)),
      Effect.andThen(managedNativeEventLogger?.close() ?? Effect.void),
      Effect.ignore,
    ),
  );

  /**
   * Initialize the app server for a draft or an idle thread. Only a claimed
   * server opens or resumes a rollout and creates the page assets folder.
   */
  const warmUpStandby: NonNullable<CodexAdapterShape["warmUpStandby"]> = (input) =>
    Effect.gen(function* () {
      if (
        adapterClosed ||
        // Every regular app-server inherits this thread's browser MCP token
        // at spawn. A scheduled new thread cannot borrow that process.
        input.poolOnly === true ||
        input.lockdown !== undefined ||
        input.forkFrom !== undefined ||
        !input.cwd?.trim() ||
        sessions.has(input.threadId)
      ) {
        return;
      }
      const cwd = input.cwd.trim();
      const startedExtensionsGeneration = extensionsGeneration;
      const roomTools = input.roomTools === true;
      const guideTools = input.guideTools === true;
      const scheduledRunTools = roomTools && input.scheduledRunTools === true;
      const scheduleTools = roomTools && input.scheduleTools === true;
      const agentPages = input.agentPages === true;
      const commandRequests = input.commandRequests === true;
      const deviceTools = input.deviceTools === true;
      const computerTools = input.computerTools === true;
      const fingerprint = yield* codexStandbyFingerprint({
        cwd,
        runtimeMode: input.runtimeMode,
        extensionsGeneration: startedExtensionsGeneration,
        roomTools,
        guideTools,
        scheduledRunTools,
        scheduleTools,
        agentPages,
        commandRequests,
        deviceTools,
        computerTools,
        worktreeEnvironment: input.worktreeEnvironment,
      });
      const standbyRuntimeInput: CodexSessionRuntimeOptions = {
        threadId: input.threadId,
        providerInstanceId: boundInstanceId,
        serverPort: serverConfig.port,
        cwd,
        binaryPath: codexConfig.binaryPath,
        ...sessionEnvironment(options?.environment, input.worktreeEnvironment),
        ...(codexConfig.homePath ? { homePath: codexConfig.homePath } : {}),
        ...(roomTools ? { roomTools: true } : {}),
        ...(guideTools ? { guideTools: true } : {}),
        ...(scheduledRunTools ? { scheduledRunTools: true } : {}),
        ...(scheduleTools ? { scheduleTools: true } : {}),
        ...(agentPages ? { agentPages: true } : {}),
        ...(commandRequests ? { commandRequests: true } : {}),
        ...(deviceTools ? { deviceTools: true } : {}),
        ...(computerTools ? { computerTools: true } : {}),
        runtimeMode: input.runtimeMode,
        ...(options?.publishRealtimeAudio
          ? {
              onRealtimeAudio: (audio: ProviderRealtimeAudioChunk) =>
                options.publishRealtimeAudio!(input.threadId, audio),
            }
          : {}),
      };
      const createRuntime = options?.makeRuntime ?? makeCodexSessionRuntime;
      yield* standbyRuntimes.warmUp(input.threadId, fingerprint, (standbyScope) =>
        Effect.gen(function* () {
          standbyLaunches.set(input.threadId, { scope: standbyScope, fingerprint });
          yield* Scope.addFinalizer(
            standbyScope,
            Effect.sync(() => {
              if (standbyLaunches.get(input.threadId)?.scope === standbyScope) {
                standbyLaunches.delete(input.threadId);
              }
            }),
          );
          if (options?.launchGate) {
            yield* holdLaunchGate(
              options.launchGate,
              () =>
                new ProviderAdapterProcessError({
                  provider: PROVIDER,
                  threadId: input.threadId,
                  detail: "Codex is switching workspace. Try again when that's done.",
                }),
            ).pipe(Effect.provideService(Scope.Scope, standbyScope));
          }
          const runtime = yield* createRuntime(standbyRuntimeInput).pipe(
            Effect.provideService(Scope.Scope, standbyScope),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          );
          if (runtime.initializeOnly === undefined) {
            yield* runtime.close.pipe(Effect.ignore);
            return yield* Effect.fail("standby-initialize-unsupported" as const);
          }
          if (runtime.process !== undefined) {
            yield* processes.track(input.threadId, runtime.process);
          }
          yield* runtime.initializeOnly();
          return { runtime };
        }),
      );
    }).pipe(Effect.ignoreCause({ log: false }));

  return {
    provider: PROVIDER,
    capabilities: {
      sessionModelSwitch: "in-session",
      manualContextCompaction: "supported",
      activeTurnSteering: "supported",
      reviewStart: "supported",
      threadGoals: "supported",
      nativeThreadFork: "supported",
      realtimeVoice: "supported",
      earlySessionStart: "supported",
    },
    startSession,
    warmUpStandby,
    discardStandby: (key, options) =>
      key === "pool"
        ? options?.awaitInterrupt === true
          ? standbyRuntimes.discardAllPoolsAwaiting
          : standbyRuntimes.discardAllPools
        : standbyRuntimes.discard(key, options),
    listExternalThreads,
    readExternalThread,
    sendTurn,
    steerTurn,
    startReview,
    interruptTurn,
    realtimeStart,
    realtimeStop,
    realtimeAppendAudio,
    realtimeListVoices,
    compactContext,
    readMcpResource,
    callMcpTool,
    readMcpToolUi,
    setThreadGoal,
    getThreadGoal,
    clearThreadGoal,
    readThread,
    readSubagentTranscript,
    sendSubagentInput,
    rollbackThread,
    deleteThread,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    stopAll,
    noteExtensionsChanged,
    // The home this instance's own sessions live in, found as its runtime finds it.
    exportNativeSession: ({ resumeCursor }) =>
      exportCodexNativeSession({
        home: codexSignInHome(codexConfig.homePath, options?.environment ?? process.env),
        resumeCursor,
      }),
    importNativeSession: (input) =>
      importCodexNativeSession({
        ...input,
        home: codexSignInHome(codexConfig.homePath, options?.environment ?? process.env),
      }),
    noteBeforeStop: processes.beforeStop,
    confirmThreadStopped: processes.confirm,
    listProcesses: processes.owners,
    get streamEvents() {
      return Stream.fromQueue(runtimeEventQueue);
    },
  } satisfies CodexAdapterShape;
});

// NOTE: the old `CodexAdapterLive` / `makeCodexAdapterLive` singleton Layer
// exports have been removed as part of the per-instance-driver refactor.
// `makeCodexAdapter(codexConfig, options?)` is now invoked directly by
// `CodexDriver.create()` for each configured instance; downstream consumers
// (server bootstrap, integration harness, this module's tests) will be
// migrated to the registry in a follow-up pass.
