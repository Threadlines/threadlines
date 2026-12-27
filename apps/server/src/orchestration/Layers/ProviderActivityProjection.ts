import {
  ApprovalRequestId,
  EventId,
  isToolLifecycleItemType,
  TurnId,
  type McpAppRef,
  type OrchestrationThreadActivity,
  type ProviderRuntimeEvent,
  type ThreadTokenUsageSnapshot,
} from "@threadlines/contracts";
import { parseWorkflowScriptMeta } from "@threadlines/shared/workflowScript";
import { approvalRequestKindFromRequestType } from "@threadlines/shared/pendingRequests";

import {
  compactActivityPayloadData,
  compactStoredToolActivityPayload,
  compactToolActivityData,
  truncateBlock,
} from "../../persistence/activityPayloadCompaction.ts";

export { compactStoredToolActivityPayload };

type ContentDeltaEvent = Extract<ProviderRuntimeEvent, { type: "content.delta" }>;
type ContentStreamKind = ContentDeltaEvent["payload"]["streamKind"];

export interface ProviderActivityStreamSnapshot {
  readonly activityId: EventId;
  readonly streamKind: ContentStreamKind;
  readonly text: string;
  readonly byteCount: number;
  readonly lineCount: number;
  readonly truncated: boolean;
  readonly redacted?: boolean;
}

function toTurnId(value: TurnId | string | undefined): TurnId | undefined {
  return value === undefined ? undefined : TurnId.make(String(value));
}

function toApprovalRequestId(value: string | undefined): ApprovalRequestId | undefined {
  return value === undefined ? undefined : ApprovalRequestId.make(value);
}

// What an approval would run, and what the agent says about it (folders, hosts
// it grants): kept nearly whole so nothing in it is cut from view.
const APPROVAL_DETAIL_LIMIT = 4000;
const APPROVAL_NOTE_LIMIT = 4000;
// Every valid DNS host or IP:port fits well under 300 chars; keep every
// distinct host in the list so approving never hides a destination behind a cap.
const APPROVAL_ALLOWED_DOMAIN_CHAR_LIMIT = 300;

function projectApprovalAllowedDomains(
  allowedDomains: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> | undefined {
  if (!Array.isArray(allowedDomains) || allowedDomains.length === 0) {
    return undefined;
  }
  const seen = new Set<string>();
  const normalized: Array<string> = [];
  for (const entry of allowedDomains) {
    const trimmed = entry.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    normalized.push(truncateDetail(trimmed, APPROVAL_ALLOWED_DOMAIN_CHAR_LIMIT));
  }
  return normalized.length > 0 ? normalized : undefined;
}

// Claude approvals carry the SDK tool name in `args.toolName`; Codex approvals
// don't name a tool, so this returns undefined for them.
function approvalToolName(args: unknown): string | undefined {
  if (!args || typeof args !== "object") {
    return undefined;
  }
  const toolName = (args as Record<string, unknown>).toolName;
  return typeof toolName === "string" && toolName.trim().length > 0 ? toolName.trim() : undefined;
}

/** Longest script an approval keeps for "View script". */
const WORKFLOW_APPROVAL_SCRIPT_LIMIT = 64 * 1024;

/**
 * What a workflow approval shows: the plan from the script's own header (its
 * name, description and phases), and the script itself. Read from the call's
 * input, or from the script the driver resolved for a file or a saved name.
 */
function workflowApprovalPreview(args: unknown): Record<string, unknown> | undefined {
  if (approvalToolName(args) !== "Workflow" || !args || typeof args !== "object") {
    return undefined;
  }
  const record = args as Record<string, unknown>;
  const input =
    record.input && typeof record.input === "object"
      ? (record.input as Record<string, unknown>)
      : {};
  const script =
    typeof input.script === "string"
      ? input.script
      : typeof record.workflowScript === "string"
        ? record.workflowScript
        : undefined;
  const meta = script !== undefined ? parseWorkflowScriptMeta(script) : null;
  const savedName = typeof input.name === "string" ? input.name.trim() : "";
  const name = meta?.name ?? (savedName.length > 0 ? savedName : undefined);
  return {
    ...(name ? { name } : {}),
    ...(meta?.description ? { description: meta.description } : {}),
    phases: meta?.phases ?? [],
    ...(script !== undefined ? { script: script.slice(0, WORKFLOW_APPROVAL_SCRIPT_LIMIT) } : {}),
  };
}

/** Both ends of a very long command: the end can change what the start does. */
function clipApprovalDetail(value: string): string {
  if (value.length <= APPROVAL_DETAIL_LIMIT) return value;
  const kept = APPROVAL_DETAIL_LIMIT - 100;
  const start = value.slice(0, kept / 2).replace(/[\uD800-\uDBFF]$/u, "");
  const end = value.slice(-kept / 2).replace(/^[\uDC00-\uDFFF]/u, "");
  return `${start}\n\n... ${value.length - start.length - end.length} characters left out here ...\n\n${end}`;
}

function truncateDetail(value: string, limit = 180): string {
  return value.length > limit ? `${value.slice(0, limit - 3)}...` : value;
}

function isFallbackModelRerouteReason(reason: string): boolean {
  return reason.toLowerCase().includes("fallback");
}

function describeModelRerouteDetail(input: {
  readonly fromModel: string;
  readonly toModel: string;
  readonly reason: string;
}): string {
  if (input.reason === "fallback:refusal") {
    return `Claude retried with ${input.toModel} after ${input.fromModel} refused the request.`;
  }
  if (isFallbackModelRerouteReason(input.reason)) {
    return `Claude is using ${input.toModel} because ${input.fromModel} was unavailable.`;
  }
  return input.reason;
}

function buildContextWindowActivityPayload(
  event: ProviderRuntimeEvent,
): ThreadTokenUsageSnapshot | undefined {
  if (event.type !== "thread.token-usage.updated" || event.payload.usage.usedTokens <= 0) {
    return undefined;
  }
  return event.payload.usage;
}

export interface CompactionActivityMetadata {
  readonly trigger?: "auto" | "manual" | "idle";
  readonly preTokens?: number;
  readonly postTokens?: number;
  readonly durationMs?: number;
  readonly error?: string;
}

function asCompactionRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function normalizeCompactionTrigger(value: unknown): "auto" | "manual" | "idle" | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "manual" || normalized === "auto" || normalized === "idle") {
    return normalized;
  }
  if (normalized === "overflow" || normalized === "threshold" || normalized === "automatic") {
    return "auto";
  }
  return undefined;
}

function normalizeCompactionPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

function normalizeCompactionNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

function normalizeCompactionError(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === "context compaction failed") {
    return undefined;
  }
  return truncateDetail(trimmed);
}

function extractCompactionMetadata(input: {
  readonly status: "inProgress" | "completed" | "failed";
  readonly data?: unknown;
  readonly detail?: unknown;
  readonly title?: string | undefined;
  readonly preserve?: CompactionActivityMetadata | undefined;
}): CompactionActivityMetadata {
  const dataRecord = asCompactionRecord(input.data);
  const detailRecord = asCompactionRecord(input.detail);
  const compactMetadata =
    asCompactionRecord(detailRecord?.compact_metadata) ??
    asCompactionRecord(dataRecord?.compact_metadata);
  const trigger =
    normalizeCompactionTrigger(dataRecord?.trigger) ??
    normalizeCompactionTrigger(compactMetadata?.trigger) ??
    normalizeCompactionTrigger(detailRecord?.trigger) ??
    input.preserve?.trigger;
  const preTokens =
    normalizeCompactionPositiveInt(dataRecord?.preTokens) ??
    normalizeCompactionPositiveInt(dataRecord?.tokensBefore) ??
    normalizeCompactionPositiveInt(compactMetadata?.pre_tokens) ??
    normalizeCompactionPositiveInt(detailRecord?.preTokens) ??
    input.preserve?.preTokens;
  const postTokens =
    normalizeCompactionPositiveInt(dataRecord?.postTokens) ??
    normalizeCompactionPositiveInt(dataRecord?.estimatedTokensAfter) ??
    normalizeCompactionPositiveInt(compactMetadata?.post_tokens) ??
    normalizeCompactionPositiveInt(detailRecord?.postTokens) ??
    input.preserve?.postTokens;
  const durationMs =
    normalizeCompactionNonNegativeInt(dataRecord?.durationMs) ??
    normalizeCompactionNonNegativeInt(compactMetadata?.duration_ms) ??
    normalizeCompactionNonNegativeInt(detailRecord?.durationMs) ??
    input.preserve?.durationMs;
  const error =
    input.status === "failed"
      ? (normalizeCompactionError(dataRecord?.error) ??
        normalizeCompactionError(dataRecord?.errorMessage) ??
        normalizeCompactionError(detailRecord?.compact_error) ??
        normalizeCompactionError(detailRecord?.error) ??
        normalizeCompactionError(typeof input.detail === "string" ? input.detail : undefined) ??
        normalizeCompactionError(input.title) ??
        input.preserve?.error)
      : undefined;
  return {
    ...(trigger !== undefined ? { trigger } : {}),
    ...(preTokens !== undefined ? { preTokens } : {}),
    ...(postTokens !== undefined ? { postTokens } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

function contextCompactionActivityId(
  event: ProviderRuntimeEvent,
  override?: EventId | undefined,
): EventId {
  if (override !== undefined) {
    return override;
  }
  const participantScope = event.participantId ?? "primary";
  const scopeKey = event.itemId ?? event.turnId ?? "session";
  return EventId.make(
    `activity:context-compaction:${event.threadId}:${participantScope}:${scopeKey}`,
  );
}

function compactingSessionStatusReason(event: ProviderRuntimeEvent): string | undefined {
  if (event.type !== "session.state.changed" || event.payload.state !== "waiting") {
    return undefined;
  }
  const reason = event.payload.reason?.trim().toLowerCase();
  if (reason === "status:compacting" || reason === "compacting") {
    return event.payload.reason;
  }
  const detail = event.payload.detail;
  if (detail && typeof detail === "object") {
    const status = (detail as Record<string, unknown>).status;
    if (typeof status === "string" && status.trim().toLowerCase() === "compacting") {
      return `status:${status}`;
    }
  }
  return undefined;
}

function isManualSyntheticCompactingStatusEvent(event: ProviderRuntimeEvent): boolean {
  if (event.type !== "session.state.changed") {
    return false;
  }
  const detail = event.payload.detail;
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) {
    return false;
  }
  const trigger = (detail as Record<string, unknown>).trigger;
  return typeof trigger === "string" && trigger.trim().toLowerCase() === "manual";
}

function isItemProjectedCompactingStatusEvent(event: ProviderRuntimeEvent): boolean {
  if (event.type !== "session.state.changed") {
    return false;
  }
  const detail = asCompactionRecord(event.payload.detail);
  return detail?.projectedByItem === true;
}

function contextCompactionStatusFromItemEvent(
  event: Extract<
    ProviderRuntimeEvent,
    { type: "item.started" | "item.completed" | "item.updated" }
  >,
): "inProgress" | "completed" | "failed" {
  if (event.type === "item.completed") {
    return event.payload.status === "failed" || event.payload.status === "declined"
      ? "failed"
      : "completed";
  }
  if (event.payload.status === "completed") {
    return "completed";
  }
  if (event.payload.status === "failed" || event.payload.status === "declined") {
    return "failed";
  }
  return "inProgress";
}

function contextCompactionSummary(status: "inProgress" | "completed" | "failed"): string {
  switch (status) {
    case "completed":
      return "Context compacted";
    case "failed":
      return "Context compaction failed";
    case "inProgress":
      return "Compacting context...";
  }
}

function contextCompactionTone(
  status: "inProgress" | "completed" | "failed",
): OrchestrationThreadActivity["tone"] {
  return status === "failed" ? "warning" : "info";
}

function projectContextCompactionActivity(
  event: ProviderRuntimeEvent,
  input: {
    readonly status: "inProgress" | "completed" | "failed";
    readonly detail?: unknown;
    readonly data?: unknown;
    readonly title?: string | undefined;
    readonly sourceItemType?: string;
    readonly state?: string;
    readonly activityIdOverride?: EventId | undefined;
    readonly preserveMetadata?: CompactionActivityMetadata | undefined;
  },
): ReadonlyArray<OrchestrationThreadActivity> {
  const metadata = extractCompactionMetadata({
    status: input.status,
    data: input.data,
    detail: input.detail,
    title: input.title,
    preserve: input.preserveMetadata,
  });
  const rawDetail = input.detail ?? input.data;
  return [
    baseActivity(event, {
      id: contextCompactionActivityId(event, input.activityIdOverride),
      tone: contextCompactionTone(input.status),
      kind: "context-compaction",
      summary: contextCompactionSummary(input.status),
      payload: {
        status: input.status,
        ...(input.state !== undefined ? { state: input.state } : {}),
        ...(input.sourceItemType !== undefined ? { sourceItemType: input.sourceItemType } : {}),
        ...metadata,
        ...(rawDetail !== undefined ? { detail: compactActivityPayloadData(rawDetail) } : {}),
      },
    }),
  ];
}

function maybeSequence(event: ProviderRuntimeEvent): { sequence: number } | Record<string, never> {
  const eventWithSequence = event as ProviderRuntimeEvent & { sessionSequence?: number };
  return eventWithSequence.sessionSequence !== undefined
    ? { sequence: eventWithSequence.sessionSequence }
    : {};
}

function baseActivity(
  event: ProviderRuntimeEvent,
  input: Omit<OrchestrationThreadActivity, "createdAt" | "turnId" | "sequence"> & {
    readonly createdAt?: OrchestrationThreadActivity["createdAt"];
    readonly turnId?: OrchestrationThreadActivity["turnId"];
  },
): OrchestrationThreadActivity {
  return {
    ...input,
    createdAt: input.createdAt ?? event.createdAt,
    turnId: input.turnId === undefined ? (toTurnId(event.turnId) ?? null) : input.turnId,
    ...maybeSequence(event),
  };
}

/**
 * The session that reported a child agent: its provider, and the instance of
 * it when known. Every activity the subagent roster is built from carries
 * this, because the roster only reads activity payloads and an agent tool call
 * does not otherwise say whose session made it. A launcher that runs another
 * provider's agent names that one itself (`agentProvider`); the two are kept
 * apart.
 */
export function subagentSessionProviderStamp(
  event: Pick<ProviderRuntimeEvent, "provider" | "providerInstanceId">,
): {
  readonly sessionProvider: ProviderRuntimeEvent["provider"];
  readonly sessionProviderInstanceId?: NonNullable<ProviderRuntimeEvent["providerInstanceId"]>;
} {
  return {
    sessionProvider: event.provider,
    ...(event.providerInstanceId === undefined
      ? {}
      : { sessionProviderInstanceId: event.providerInstanceId }),
  };
}

/** The stamp for a tool activity: only an agent tool call builds the roster. */
function subagentSessionProvider(
  event: Extract<
    ProviderRuntimeEvent,
    { type: "item.started" | "item.updated" | "item.completed" }
  >,
): ReturnType<typeof subagentSessionProviderStamp> | Record<never, never> {
  return event.payload.itemType === "collab_agent_tool_call"
    ? subagentSessionProviderStamp(event)
    : {};
}

function compactUnknownDetail(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? truncateDetail(trimmed) : undefined;
  }
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const key of ["message", "summary", "detail", "error", "status", "name"]) {
    const candidate = record[key];
    if (typeof candidate !== "string") {
      continue;
    }
    const trimmed = candidate.trim();
    if (trimmed.length > 0) {
      return truncateDetail(trimmed);
    }
  }
  return undefined;
}

function readMcpStartupStatus(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value.trim().toLowerCase();
  }
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const status = (value as Record<string, unknown>).status;
  return typeof status === "string" ? status.trim().toLowerCase() : undefined;
}

function hasMcpStartupError(value: unknown): boolean {
  if (!value || typeof value !== "object") {
    return false;
  }
  const error = (value as Record<string, unknown>).error;
  return typeof error === "string" && error.trim().length > 0;
}

function shouldProjectMcpStatusUpdate(value: unknown): boolean {
  const status = readMcpStartupStatus(value);
  if (
    status === "starting" ||
    status === "ready" ||
    status === "connected" ||
    status === "cancelled"
  ) {
    return hasMcpStartupError(value);
  }
  return true;
}

function mcpStatusTone(value: unknown): OrchestrationThreadActivity["tone"] {
  const status = readMcpStartupStatus(value);
  return status === "failed" || status === "cancelled" || hasMcpStartupError(value)
    ? "warning"
    : "info";
}

function mcpStatusSummary(value: unknown): string {
  switch (readMcpStartupStatus(value)) {
    case "failed":
      return "MCP startup failed";
    case "cancelled":
      return "MCP startup cancelled";
    default:
      return "MCP status updated";
  }
}

/** A reasoning summary's whole text: a string, the parts of an array as
 *  paragraphs, or the text field of a summary object. */
function reasoningSummaryText(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const text = value
      .map(reasoningSummaryText)
      .filter((part): part is string => part !== undefined)
      .join("\n\n");
    return text.length > 0 ? text : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return compactUnknownDetail(value);
}

/** Where providers put a reasoning item's readable summary: on the event
 *  data, or on the item it carries. Untruncated; callers size it. */
function extractReasoningSummaryFromUnknown(value: unknown): string | undefined {
  if (typeof value === "string") {
    return reasoningSummaryText(value);
  }
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  // `content` can hold raw reasoning as an array of parts; only a plain
  // summary string stands in for it.
  const direct = reasoningSummaryText(record.summary) ?? compactUnknownDetail(record.content);
  if (direct) {
    return direct;
  }

  const item = record.item;
  return item && typeof item === "object"
    ? reasoningSummaryText((item as Record<string, unknown>).summary)
    : undefined;
}

/** One activity per reasoning item. Its start, its streamed summary, and its
 *  completion update the same row in place, so a thought is one entry from
 *  first word to last and costs one row of the thread's activity window. */
function reasoningActivityId(event: ProviderRuntimeEvent): EventId {
  return event.itemId
    ? EventId.make(`activity:reasoning:${event.threadId}:${event.itemId}`)
    : event.eventId;
}

function projectReasoningLifecycleActivity(
  event: Extract<
    ProviderRuntimeEvent,
    { type: "item.started" | "item.completed" | "item.updated" }
  >,
): ReadonlyArray<OrchestrationThreadActivity> {
  const status =
    event.type === "item.completed"
      ? "completed"
      : event.payload.status === "completed"
        ? "completed"
        : event.payload.status === "failed" || event.payload.status === "declined"
          ? "failed"
          : "inProgress";
  const summary = extractReasoningSummaryFromUnknown(event.payload.data);
  // A mid-item update with nothing to say (Codex opening its next summary
  // part) would only wipe the words already streamed onto the item's row.
  if (event.type === "item.updated" && status === "inProgress" && !summary) {
    return [];
  }
  return [
    baseActivity(event, {
      id: reasoningActivityId(event),
      tone: status === "failed" ? "warning" : "thinking",
      kind: "thinking.progress",
      summary: "Thinking",
      payload: {
        status,
        sourceItemType: event.payload.itemType,
        ...(event.itemId ? { reasoningItemId: event.itemId } : {}),
        ...(summary
          ? { detail: truncateBlock(summary), summary: truncateDetail(summary) }
          : { detail: "Working through the next step" }),
        redacted: !summary,
      },
    }),
  ];
}

function projectContentDeltaActivity(
  event: ContentDeltaEvent,
  stream: ProviderActivityStreamSnapshot | undefined,
): ReadonlyArray<OrchestrationThreadActivity> {
  if (!stream) {
    return [];
  }

  if (stream.streamKind === "reasoning_summary_text") {
    const detail = stream.text.trim();
    return [
      baseActivity(event, {
        // A summary that names its item lands on the item's own row, which
        // is still running while words arrive.
        id: event.itemId ? reasoningActivityId(event) : stream.activityId,
        tone: "thinking",
        kind: "thinking.progress",
        summary: "Thinking",
        payload: {
          streamKind: stream.streamKind,
          ...(event.itemId
            ? { status: "inProgress", sourceItemType: "reasoning", reasoningItemId: event.itemId }
            : {}),
          // The head titles the thought; the detail keeps the newest text,
          // which is what the working row shows while the thought runs.
          ...(detail.length > 0 ? { detail: truncateBlock(detail) } : {}),
          ...(detail.length > 0 ? { summary: truncateDetail(detail) } : {}),
          byteCount: stream.byteCount,
          lineCount: stream.lineCount,
          truncated: stream.truncated,
          redacted: false,
        },
      }),
    ];
  }

  if (stream.streamKind === "reasoning_text") {
    return [
      baseActivity(event, {
        id: stream.activityId,
        tone: "thinking",
        kind: "thinking.progress",
        summary: "Thinking",
        payload: {
          streamKind: stream.streamKind,
          detail: "Working through the next step",
          byteCount: stream.byteCount,
          lineCount: stream.lineCount,
          truncated: stream.truncated,
          redacted: true,
        },
      }),
    ];
  }

  if (stream.streamKind === "command_output" || stream.streamKind === "file_change_output") {
    const isCommandOutput = stream.streamKind === "command_output";
    const detail = stream.text.trim();
    return [
      baseActivity(event, {
        id: stream.activityId,
        tone: "tool",
        kind: "tool.output.updated",
        summary: isCommandOutput ? "Command output" : "File-change output",
        payload: {
          itemType: isCommandOutput ? "command_execution" : "file_change",
          ...(event.itemId ? { toolCallId: event.itemId } : {}),
          status: "inProgress",
          title: isCommandOutput ? "Command output" : "File-change output",
          ...(detail.length > 0 ? { detail: truncateBlock(detail) } : {}),
          byteCount: stream.byteCount,
          lineCount: stream.lineCount,
          truncated: stream.truncated,
          streamKind: stream.streamKind,
        },
      }),
    ];
  }

  return [];
}

export function projectRuntimeEventToActivities(
  event: ProviderRuntimeEvent,
  options?: {
    readonly stream?: ProviderActivityStreamSnapshot | undefined;
    readonly compactionActivityId?: EventId | undefined;
    readonly preserveCompactionMetadata?: CompactionActivityMetadata | undefined;
  },
): ReadonlyArray<OrchestrationThreadActivity> {
  switch (event.type) {
    case "subagent.metadata.updated":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "info",
          kind: "subagent.metadata",
          summary: "Subagent metadata updated",
          payload: { ...event.payload, ...subagentSessionProviderStamp(event) },
        }),
      ];

    case "turn.started":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "thinking",
          kind: "provider.turn.started",
          summary: "Waiting for model response",
          payload: {
            phase: "waiting-for-model",
            provider: event.provider,
            ...(event.payload?.model ? { model: event.payload.model } : {}),
            ...(event.payload?.effort ? { effort: event.payload.effort } : {}),
            detail: "Provider accepted the turn and is preparing a response",
          },
        }),
      ];

    case "turn.status.updated":
      // Lifecycle entry: renders no row of its own — the working anchor shows
      // the latest one, so retry storms replace instead of stacking.
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "thinking",
          kind: "provider.turn.status",
          summary: event.payload.statusMessage,
          payload: {
            phase: "provider-status",
            provider: event.provider,
            statusMessage: event.payload.statusMessage,
          },
        }),
      ];

    case "content.delta":
      return projectContentDeltaActivity(event, options?.stream);

    case "request.opened": {
      if (event.payload.requestType === "tool_user_input") {
        return [];
      }
      const requestKind = approvalRequestKindFromRequestType(event.payload.requestType);
      const toolName = approvalToolName(event.payload.args);
      const workflowPreview = workflowApprovalPreview(event.payload.args);
      const toolCallId = event.itemId ?? event.providerRefs?.providerItemId;
      const allowedDomains = projectApprovalAllowedDomains(event.payload.allowedDomains);
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "approval",
          kind: "approval.requested",
          summary:
            requestKind === "command"
              ? "Command approval requested"
              : requestKind === "file-read"
                ? "File-read approval requested"
                : requestKind === "file-change"
                  ? "File-change approval requested"
                  : requestKind === "permissions"
                    ? "Permissions approval requested"
                    : requestKind === "terminal-input"
                      ? "Terminal input approval requested"
                      : "Approval requested",
          payload: {
            requestId: toApprovalRequestId(event.requestId),
            // The step it is about, whose time leaves out the wait.
            ...(toolCallId ? { toolCallId } : {}),
            ...(requestKind ? { requestKind } : {}),
            requestType: event.payload.requestType,
            ...(event.payload.environmentId ? { environmentId: event.payload.environmentId } : {}),
            ...(toolName ? { toolName } : {}),
            ...(event.payload.availableDecisions
              ? { availableDecisions: event.payload.availableDecisions }
              : {}),
            ...(event.payload.decisionWarnings
              ? { decisionWarnings: event.payload.decisionWarnings }
              : {}),
            ...(workflowPreview ? { workflowPreview } : {}),
            // The approval panel shows this as the thing being approved, so
            // keep more of it than a one-line activity detail.
            ...(event.payload.detail ? { detail: clipApprovalDetail(event.payload.detail) } : {}),
            // The agent's own words about the request, shown with it.
            ...(event.payload.title
              ? { title: truncateDetail(event.payload.title, APPROVAL_NOTE_LIMIT) }
              : {}),
            ...(event.payload.reason
              ? { reason: truncateDetail(event.payload.reason, APPROVAL_NOTE_LIMIT) }
              : {}),
            ...(event.payload.description
              ? { description: truncateDetail(event.payload.description, APPROVAL_NOTE_LIMIT) }
              : {}),
            ...(event.payload.blockedPath
              ? { blockedPath: truncateDetail(event.payload.blockedPath, APPROVAL_NOTE_LIMIT) }
              : {}),
            ...(allowedDomains ? { allowedDomains } : {}),
            ...(event.payload.defaultToNo === true ? { defaultToNo: true } : {}),
          },
        }),
      ];
    }

    case "request.resolved": {
      if (event.payload.requestType === "tool_user_input") {
        return [];
      }
      const requestKind = approvalRequestKindFromRequestType(event.payload.requestType);
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "approval",
          kind: "approval.resolved",
          summary: "Approval resolved",
          payload: {
            requestId: toApprovalRequestId(event.requestId),
            ...(requestKind ? { requestKind } : {}),
            requestType: event.payload.requestType,
            ...(event.payload.decision ? { decision: event.payload.decision } : {}),
            ...(event.payload.reason ? { reason: event.payload.reason } : {}),
          },
        }),
      ];
    }

    case "runtime.error": {
      const isAuthenticationError = event.payload.class === "authentication_error";
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "error",
          kind: "runtime.error",
          summary: isAuthenticationError ? "Authentication required" : "Runtime error",
          payload: {
            message: truncateDetail(event.payload.message),
            ...(event.payload.class ? { class: event.payload.class } : {}),
            provider: event.provider,
          },
        }),
      ];
    }

    case "runtime.warning":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "warning",
          kind: "runtime.warning",
          summary: "Runtime warning",
          payload: {
            message: truncateDetail(event.payload.message),
            provider: event.provider,
            ...(event.payload.detail !== undefined ? { detail: event.payload.detail } : {}),
            ...(event.payload.warningKind !== undefined
              ? { warningKind: event.payload.warningKind }
              : {}),
          },
        }),
      ];

    case "turn.plan.updated":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "info",
          kind: "turn.plan.updated",
          summary: "Plan updated",
          payload: {
            plan: event.payload.plan,
            ...(event.payload.explanation !== undefined
              ? { explanation: event.payload.explanation }
              : {}),
          },
        }),
      ];

    case "turn.prompt-suggestion.updated":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "info",
          kind: "prompt-suggestion.updated",
          summary: "Prompt suggestion",
          // The provider lets the composer show a suggestion only while the
          // next message goes to the same kind of agent that made it.
          payload: {
            suggestion: event.payload.suggestion,
            provider: event.provider,
          },
        }),
      ];

    case "user-input.requested":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "info",
          kind: "user-input.requested",
          summary: "User input requested",
          payload: {
            ...(event.requestId ? { requestId: event.requestId } : {}),
            questions: event.payload.questions,
            ...(event.payload.elicitation ? { elicitation: event.payload.elicitation } : {}),
            ...(event.payload.isBlocking !== undefined
              ? { isBlocking: event.payload.isBlocking }
              : {}),
            ...(event.payload.responseMode ? { responseMode: event.payload.responseMode } : {}),
            ...(event.payload.canLeaveUnanswered === true ? { canLeaveUnanswered: true } : {}),
          },
        }),
      ];

    case "user-input.resolved":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "info",
          kind: "user-input.resolved",
          summary: event.payload.reason ? "Question closed" : "User input submitted",
          payload: {
            ...(event.requestId ? { requestId: event.requestId } : {}),
            answers: event.payload.answers,
            ...(event.payload.reason ? { reason: event.payload.reason } : {}),
            ...(event.payload.answeredBy ? { answeredBy: event.payload.answeredBy } : {}),
          },
        }),
      ];

    case "task.started":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "info",
          kind: "task.started",
          summary:
            event.payload.taskType === "plan"
              ? "Plan task started"
              : event.payload.taskType
                ? `${event.payload.taskType} task started`
                : "Task started",
          payload: {
            taskId: event.payload.taskId,
            ...(event.payload.taskType ? { taskType: event.payload.taskType } : {}),
            ...(event.payload.description
              ? { detail: truncateDetail(event.payload.description) }
              : {}),
            ...(event.payload.toolUseId ? { toolUseId: event.payload.toolUseId } : {}),
            ...(event.payload.subagentType ? { subagentType: event.payload.subagentType } : {}),
            ...(event.payload.ownerAgentToolUseId
              ? { ownerAgentToolUseId: event.payload.ownerAgentToolUseId }
              : {}),
            ...(event.payload.stoppable === true ? { stoppable: true } : {}),
          },
        }),
      ];

    case "task.snapshot.updated":
      // This is a level signal used to reconcile session state. Individual
      // task edge events remain the user-visible activity stream.
      return [];

    case "task.progress":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "thinking",
          kind: "task.progress",
          summary: "Reasoning update",
          payload: {
            taskId: event.payload.taskId,
            detail: truncateDetail(event.payload.summary ?? event.payload.description),
            ...(event.payload.summary ? { summary: truncateDetail(event.payload.summary) } : {}),
            ...(event.payload.lastToolName ? { lastToolName: event.payload.lastToolName } : {}),
            ...(event.payload.usage !== undefined ? { usage: event.payload.usage } : {}),
            ...(event.payload.toolUseId ? { toolUseId: event.payload.toolUseId } : {}),
            ...(event.payload.subagentType ? { subagentType: event.payload.subagentType } : {}),
            ...(event.payload.ownerAgentToolUseId
              ? { ownerAgentToolUseId: event.payload.ownerAgentToolUseId }
              : {}),
            ...(event.payload.stoppable === true ? { stoppable: true } : {}),
          },
        }),
      ];

    case "task.completed": {
      const approvalReview =
        event.payload.taskType === "approval-review" ? event.payload.approvalReview : undefined;
      return [
        baseActivity(event, {
          id: event.eventId,
          tone:
            approvalReview && approvalReview.status !== "approved"
              ? "warning"
              : event.payload.status === "failed"
                ? "error"
                : "info",
          kind: "task.completed",
          summary: approvalReview
            ? (event.payload.summary ?? "Approval review completed")
            : event.payload.status === "failed"
              ? "Task failed"
              : event.payload.status === "stopped"
                ? "Task stopped"
                : "Task completed",
          payload: {
            taskId: event.payload.taskId,
            status: event.payload.status,
            ...(event.payload.taskType ? { taskType: event.payload.taskType } : {}),
            ...(approvalReview ? { approvalReview } : {}),
            ...(approvalReview && event.payload.summary
              ? { summary: truncateDetail(event.payload.summary) }
              : {}),
            ...(approvalReview?.rationale
              ? { detail: truncateDetail(approvalReview.rationale) }
              : event.payload.summary
                ? { detail: truncateDetail(event.payload.summary) }
                : {}),
            ...(event.payload.usage !== undefined ? { usage: event.payload.usage } : {}),
            ...(event.payload.toolUseId ? { toolUseId: event.payload.toolUseId } : {}),
            ...(event.payload.ownerAgentToolUseId
              ? { ownerAgentToolUseId: event.payload.ownerAgentToolUseId }
              : {}),
          },
        }),
      ];
    }

    case "hook.started":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "tool",
          kind: "hook.started",
          summary: `${event.payload.hookEvent} hook started`,
          payload: {
            hookId: event.payload.hookId,
            hookName: event.payload.hookName,
            hookEvent: event.payload.hookEvent,
            status: "inProgress",
          },
        }),
      ];

    case "hook.progress": {
      const detail = event.payload.output ?? event.payload.stdout ?? event.payload.stderr;
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: event.payload.stderr ? "warning" : "tool",
          kind: "hook.progress",
          summary: "Hook output",
          payload: {
            hookId: event.payload.hookId,
            status: "inProgress",
            ...(detail ? { detail: truncateBlock(detail) } : {}),
            ...(event.payload.stdout ? { stdout: truncateBlock(event.payload.stdout) } : {}),
            ...(event.payload.stderr ? { stderr: truncateBlock(event.payload.stderr) } : {}),
          },
        }),
      ];
    }

    case "hook.completed": {
      const detail = event.payload.output ?? event.payload.stdout ?? event.payload.stderr;
      // Codex names events in camelCase ("sessionStart"); hook configs and
      // Claude use "SessionStart".
      const hook = event.payload.hookEvent
        ? `${event.payload.hookEvent.charAt(0).toUpperCase()}${event.payload.hookEvent.slice(1)} hook`
        : "Hook";
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: event.payload.outcome === "error" ? "error" : "tool",
          kind: "hook.completed",
          summary:
            event.payload.outcome === "success"
              ? `${hook} completed`
              : event.payload.outcome === "cancelled"
                ? `${hook} cancelled`
                : `${hook} failed`,
          payload: {
            hookId: event.payload.hookId,
            ...(event.payload.hookEvent ? { hookEvent: event.payload.hookEvent } : {}),
            outcome: event.payload.outcome,
            status: event.payload.outcome === "success" ? "completed" : "failed",
            ...(detail ? { detail: truncateBlock(detail) } : {}),
            ...(event.payload.stdout ? { stdout: truncateBlock(event.payload.stdout) } : {}),
            ...(event.payload.stderr ? { stderr: truncateBlock(event.payload.stderr) } : {}),
            ...(event.payload.exitCode !== undefined ? { exitCode: event.payload.exitCode } : {}),
          },
        }),
      ];
    }

    case "tool.progress": {
      const callId = event.itemId ?? event.payload.toolUseId;
      return [
        baseActivity(event, {
          // One row per call: a chatty tool replaces its last message.
          id: callId
            ? EventId.make(`activity:tool-progress:${event.threadId}:${callId}`)
            : event.eventId,
          tone: "tool",
          kind: "tool.progress",
          summary: event.payload.toolName ?? "Tool progress",
          payload: {
            itemType: "mcp_tool_call",
            ...(callId ? { toolCallId: callId } : {}),
            status: "inProgress",
            ...(event.payload.toolName ? { title: event.payload.toolName } : {}),
            ...(event.payload.summary ? { detail: truncateDetail(event.payload.summary) } : {}),
            ...(event.payload.elapsedSeconds !== undefined
              ? { elapsedSeconds: event.payload.elapsedSeconds }
              : {}),
          },
        }),
      ];
    }

    case "tool.summary":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "info",
          kind: "tool.summary",
          summary: "Tool summary",
          payload: {
            detail: truncateDetail(event.payload.summary),
            ...(event.payload.precedingToolUseIds
              ? { precedingToolUseIds: event.payload.precedingToolUseIds }
              : {}),
          },
        }),
      ];

    case "session.state.changed": {
      const reason = compactingSessionStatusReason(event);
      if (
        !reason ||
        isManualSyntheticCompactingStatusEvent(event) ||
        isItemProjectedCompactingStatusEvent(event)
      ) {
        return [];
      }

      return projectContextCompactionActivity(event, {
        status: "inProgress",
        detail: event.payload.detail ?? reason,
        state: event.payload.state,
        activityIdOverride: options?.compactionActivityId,
        preserveMetadata: options?.preserveCompactionMetadata,
      });
    }

    case "thread.state.changed": {
      if (event.payload.state !== "compacted") {
        return [];
      }

      return projectContextCompactionActivity(event, {
        status: "completed",
        state: event.payload.state,
        ...(event.payload.detail !== undefined ? { detail: event.payload.detail } : {}),
        activityIdOverride: options?.compactionActivityId,
        preserveMetadata: options?.preserveCompactionMetadata,
      });
    }

    case "thread.token-usage.updated": {
      const payload = buildContextWindowActivityPayload(event);
      if (!payload) {
        return [];
      }

      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "info",
          kind: "context-window.updated",
          summary: "Context window updated",
          payload,
        }),
      ];
    }

    case "item.updated": {
      if (event.payload.itemType === "reasoning") {
        return projectReasoningLifecycleActivity(event);
      }
      if (event.payload.itemType === "context_compaction") {
        return projectContextCompactionActivity(event, {
          status: contextCompactionStatusFromItemEvent(event),
          sourceItemType: event.payload.itemType,
          ...(event.payload.detail !== undefined ? { detail: event.payload.detail } : {}),
          ...(event.payload.data !== undefined ? { data: event.payload.data } : {}),
          ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
          activityIdOverride: options?.compactionActivityId,
          preserveMetadata: options?.preserveCompactionMetadata,
        });
      }
      if (!isToolLifecycleItemType(event.payload.itemType)) {
        return [];
      }
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "tool",
          kind: "tool.updated",
          summary: event.payload.title ?? "Tool updated",
          payload: {
            itemType: event.payload.itemType,
            ...subagentSessionProvider(event),
            ...(event.itemId ? { toolCallId: event.itemId } : {}),
            ...(event.payload.status ? { status: event.payload.status } : {}),
            ...(event.payload.title ? { title: event.payload.title } : {}),
            ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
            ...(event.payload.data !== undefined
              ? { data: compactToolActivityData(event.payload.data, event.payload.itemType) }
              : {}),
          },
        }),
      ];
    }

    case "item.completed": {
      if (event.payload.itemType === "reasoning") {
        return projectReasoningLifecycleActivity(event);
      }
      if (event.payload.itemType === "context_compaction") {
        return projectContextCompactionActivity(event, {
          status: contextCompactionStatusFromItemEvent(event),
          sourceItemType: event.payload.itemType,
          ...(event.payload.detail !== undefined ? { detail: event.payload.detail } : {}),
          ...(event.payload.data !== undefined ? { data: event.payload.data } : {}),
          ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
          activityIdOverride: options?.compactionActivityId,
          preserveMetadata: options?.preserveCompactionMetadata,
        });
      }
      if (!isToolLifecycleItemType(event.payload.itemType)) {
        return [];
      }
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "tool",
          kind: "tool.completed",
          summary: event.payload.title ?? "Tool",
          payload: {
            itemType: event.payload.itemType,
            ...subagentSessionProvider(event),
            ...(event.itemId ? { toolCallId: event.itemId } : {}),
            ...(event.payload.status ? { status: event.payload.status } : {}),
            ...(event.payload.title ? { title: event.payload.title } : {}),
            ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
            ...(event.payload.data !== undefined
              ? {
                  data: compactToolActivityData(event.payload.data, event.payload.itemType),
                }
              : {}),
            // The app the call's tool ships; its card loads the rest by the
            // call's id.
            ...(event.payload.mcpApp && event.itemId
              ? {
                  mcpApp: {
                    server: event.payload.mcpApp.server,
                    tool: event.payload.mcpApp.tool,
                    resourceUri: event.payload.mcpApp.resourceUri,
                  } satisfies McpAppRef,
                }
              : {}),
          },
        }),
      ];
    }

    case "item.started": {
      if (event.payload.itemType === "reasoning") {
        return projectReasoningLifecycleActivity(event);
      }
      if (event.payload.itemType === "context_compaction") {
        return projectContextCompactionActivity(event, {
          status: contextCompactionStatusFromItemEvent(event),
          sourceItemType: event.payload.itemType,
          ...(event.payload.detail !== undefined ? { detail: event.payload.detail } : {}),
          ...(event.payload.data !== undefined ? { data: event.payload.data } : {}),
          ...(event.payload.title !== undefined ? { title: event.payload.title } : {}),
          activityIdOverride: options?.compactionActivityId,
          preserveMetadata: options?.preserveCompactionMetadata,
        });
      }
      if (!isToolLifecycleItemType(event.payload.itemType)) {
        return [];
      }
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "tool",
          kind: "tool.started",
          summary: `${event.payload.title ?? "Tool"} started`,
          payload: {
            itemType: event.payload.itemType,
            ...subagentSessionProvider(event),
            ...(event.itemId ? { toolCallId: event.itemId } : {}),
            ...(event.payload.status ? { status: event.payload.status } : {}),
            ...(event.payload.title ? { title: event.payload.title } : {}),
            ...(event.payload.detail ? { detail: truncateDetail(event.payload.detail) } : {}),
            ...(event.payload.data !== undefined
              ? { data: compactToolActivityData(event.payload.data, event.payload.itemType) }
              : {}),
          },
        }),
      ];
    }

    case "model.rerouted":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "info",
          kind: "provider.model.rerouted",
          summary: isFallbackModelRerouteReason(event.payload.reason)
            ? `Using fallback model: ${event.payload.toModel}`
            : `Model switched to ${event.payload.toModel}`,
          payload: {
            fromModel: event.payload.fromModel,
            toModel: event.payload.toModel,
            reason: event.payload.reason,
            detail: describeModelRerouteDetail(event.payload),
          },
        }),
      ];

    case "model.safety-buffering.updated": {
      const providerThreadId = event.providerRefs?.providerThreadId ?? "primary";
      return [
        baseActivity(event, {
          id: EventId.make(
            `activity:model-safety-buffering:${event.threadId}:${event.turnId}:${providerThreadId}`,
          ),
          tone: "thinking",
          kind: "provider.model.safety-buffering",
          summary: "Additional safety checks",
          payload: {
            detail: "This request requires additional safety checks, which can take extra time.",
            model: event.payload.model,
            useCases: event.payload.useCases,
            reasons: event.payload.reasons,
            showBufferingUi: event.payload.showBufferingUi,
            fasterModel: event.payload.fasterModel,
            ...(event.payload.showBufferingUi ? { status: "inProgress" } : {}),
          },
        }),
      ];
    }

    case "config.warning":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "warning",
          kind: "provider.config.warning",
          summary: event.payload.summary,
          // The row already shows the summary; a detail line repeating it
          // would print the same warning twice.
          payload: {
            ...(event.payload.details && event.payload.details !== event.payload.summary
              ? { detail: event.payload.details }
              : {}),
            ...(event.payload.path ? { path: event.payload.path } : {}),
            ...(event.payload.range !== undefined ? { range: event.payload.range } : {}),
          },
        }),
      ];

    case "deprecation.notice":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "warning",
          kind: "provider.deprecation.notice",
          summary: event.payload.summary,
          payload: {
            detail: event.payload.details ?? event.payload.summary,
          },
        }),
      ];

    case "auth.status":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: event.payload.error ? "warning" : "info",
          kind: "auth.status",
          summary: event.payload.error
            ? "Authentication issue"
            : event.payload.isAuthenticating
              ? "Authenticating"
              : "Authentication updated",
          payload: {
            ...(event.payload.error ? { detail: event.payload.error } : {}),
            ...(event.payload.output && event.payload.output.length > 0
              ? { output: truncateBlock(event.payload.output.join("\n")) }
              : {}),
            ...(event.payload.isAuthenticating !== undefined
              ? { isAuthenticating: event.payload.isAuthenticating }
              : {}),
          },
        }),
      ];

    case "account.updated":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "info",
          kind: "account.updated",
          summary: "Account updated",
          payload: {
            account: event.payload.account,
          },
        }),
      ];

    case "account.rate-limits.updated":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "info",
          kind: "account.rate-limits.updated",
          summary: "Rate limits updated",
          payload: {
            rateLimits: event.payload.rateLimits,
            ...(compactUnknownDetail(event.payload.rateLimits)
              ? { detail: compactUnknownDetail(event.payload.rateLimits) }
              : {}),
          },
        }),
      ];

    case "mcp.status.updated":
      if (!shouldProjectMcpStatusUpdate(event.payload.status)) {
        return [];
      }
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: mcpStatusTone(event.payload.status),
          kind: "mcp.status.updated",
          summary: mcpStatusSummary(event.payload.status),
          payload: {
            provider: event.provider,
            ...(event.providerInstanceId ? { providerInstanceId: event.providerInstanceId } : {}),
            status: event.payload.status,
            ...(compactUnknownDetail(event.payload.status)
              ? { detail: compactUnknownDetail(event.payload.status) }
              : {}),
          },
        }),
      ];

    case "mcp.oauth.completed":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: event.payload.success ? "info" : "warning",
          kind: "mcp.oauth.completed",
          summary: event.payload.success
            ? "MCP authentication completed"
            : "MCP authentication failed",
          payload: {
            success: event.payload.success,
            ...(event.payload.name ? { name: event.payload.name } : {}),
            ...(event.payload.error ? { detail: event.payload.error } : {}),
          },
        }),
      ];

    case "files.persisted": {
      const failedCount = event.payload.failed?.length ?? 0;
      const fileCount = event.payload.files.length;
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: failedCount > 0 ? "warning" : "info",
          kind: "files.persisted",
          summary:
            failedCount > 0
              ? `${failedCount.toLocaleString()} file upload failed`
              : `${fileCount.toLocaleString()} file${fileCount === 1 ? "" : "s"} uploaded`,
          payload: {
            files: event.payload.files,
            ...(event.payload.failed ? { failed: event.payload.failed } : {}),
          },
        }),
      ];
    }

    case "thread.realtime.started":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "info",
          kind: "realtime.started",
          summary: "Realtime session started",
          payload: event.payload.realtimeSessionId
            ? { realtimeSessionId: event.payload.realtimeSessionId }
            : {},
        }),
      ];

    case "thread.realtime.error":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "error",
          kind: "realtime.error",
          summary: "Realtime error",
          payload: {
            message: event.payload.message,
          },
        }),
      ];

    case "thread.realtime.closed":
      return [
        baseActivity(event, {
          id: event.eventId,
          tone: "info",
          kind: "realtime.closed",
          summary: "Realtime session closed",
          payload: event.payload.reason ? { detail: event.payload.reason } : {},
        }),
      ];

    default:
      return [];
  }
}
