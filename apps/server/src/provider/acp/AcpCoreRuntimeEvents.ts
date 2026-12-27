import {
  type RuntimeEventRawSource,
  RuntimeItemId,
  type CanonicalRequestType,
  type EventId,
  type ProviderApprovalDecision,
  type ProviderApprovalDecisionWarnings,
  type ProviderDriverKind,
  type ProviderRuntimeEvent,
  type RuntimeRequestId,
  type ThreadId,
  type ToolLifecycleItemType,
  type TurnId,
} from "@threadlines/contracts";

import {
  COMPACT_DISPATCH_MCP_SERVERS,
  COMPACT_DISPATCH_TOOL_CALL,
  COMPACT_DISPATCH_TOOL_HELP,
} from "@threadlines/shared/threadlinesMcpTools";

import type { AcpPermissionRequest, AcpPlanUpdate, AcpToolCallState } from "./AcpRuntimeModel.ts";

type AcpAdapterRawSource = Extract<
  RuntimeEventRawSource,
  "acp.jsonrpc" | `acp.${string}.extension`
>;

interface AcpEventStamp {
  readonly eventId: EventId;
  readonly createdAt: string;
}

type AcpCanonicalRequestType = Extract<
  CanonicalRequestType,
  "exec_command_approval" | "file_read_approval" | "file_change_approval" | "dynamic_tool_call"
>;

/**
 * Every kind gets a type the approval panel renders. Anything that isn't a
 * shell command or a file access (MCP tools arrive as `other`) is a tool
 * call, as it is for Claude; an `unknown` request never shows its panel and
 * the turn waits forever.
 */
function canonicalRequestTypeFromAcpKind(kind: string | "unknown"): AcpCanonicalRequestType {
  switch (kind) {
    case "execute":
      return "exec_command_approval";
    case "read":
      return "file_read_approval";
    case "edit":
    case "delete":
    case "move":
      return "file_change_approval";
    default:
      return "dynamic_tool_call";
  }
}

/**
 * Names a tool-call approval in the panel heading. Normalized MCP calls carry
 * their server and tool in `data`, so they become `mcp__<server>__<tool>`
 * (unwrapping compact `tool_call` dispatchers to the real target tool). Other
 * agents title calls `<label>: <detail>` (Cursor:
 * `threadlines_browser-browser_open_tab: browser_open_tab`), so the label
 * before the colon is the tool.
 */
function acpApprovalToolName(permissionRequest: AcpPermissionRequest): string | undefined {
  const toolCall = permissionRequest.toolCall;
  if (
    toolCall?.itemType === "mcp_tool_call" &&
    typeof toolCall.data.server === "string" &&
    typeof toolCall.data.tool === "string" &&
    toolCall.data.server.trim().length > 0 &&
    toolCall.data.tool.trim().length > 0
  ) {
    const server = toolCall.data.server.trim();
    let tool = toolCall.data.tool.trim();
    if (
      COMPACT_DISPATCH_MCP_SERVERS.has(server) &&
      tool.toLowerCase() === COMPACT_DISPATCH_TOOL_CALL &&
      toolCall.data.arguments !== null &&
      typeof toolCall.data.arguments === "object" &&
      !Array.isArray(toolCall.data.arguments)
    ) {
      const inner = (toolCall.data.arguments as Record<string, unknown>).tool;
      if (
        typeof inner === "string" &&
        inner.trim().length > 0 &&
        inner.trim().toLowerCase() !== COMPACT_DISPATCH_TOOL_CALL &&
        inner.trim().toLowerCase() !== COMPACT_DISPATCH_TOOL_HELP
      ) {
        tool = inner.trim();
      }
    }
    return `mcp__${server}__${tool}`;
  }
  const title = toolCall?.title?.trim();
  if (!title) {
    return undefined;
  }
  return title.split(": ")[0]?.trim() || title;
}

function canonicalItemTypeFromAcpToolKind(kind: string | undefined): ToolLifecycleItemType {
  switch (kind) {
    case "execute":
      return "command_execution";
    case "edit":
    case "delete":
    case "move":
      return "file_change";
    case "search":
    case "fetch":
      return "web_search";
    default:
      return "dynamic_tool_call";
  }
}

function runtimeItemStatusFromAcpToolStatus(
  status: AcpToolCallState["status"],
): "inProgress" | "completed" | "failed" | undefined {
  switch (status) {
    case "pending":
    case "inProgress":
      return "inProgress";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    default:
      return undefined;
  }
}

export function makeAcpRequestOpenedEvent(input: {
  readonly stamp: AcpEventStamp;
  readonly provider: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly turnId: TurnId | undefined;
  readonly requestId: RuntimeRequestId;
  readonly permissionRequest: AcpPermissionRequest;
  readonly detail: string;
  readonly args: object;
  readonly availableDecisions?: ReadonlyArray<ProviderApprovalDecision>;
  readonly decisionWarnings?: ProviderApprovalDecisionWarnings;
  readonly reason?: string;
  readonly defaultToNo?: boolean;
  readonly source: AcpAdapterRawSource;
  readonly method: string;
  readonly rawPayload: unknown;
}): ProviderRuntimeEvent {
  const requestType = canonicalRequestTypeFromAcpKind(input.permissionRequest.kind);
  const toolName =
    requestType === "dynamic_tool_call" ? acpApprovalToolName(input.permissionRequest) : undefined;
  const reason = input.reason?.trim() || undefined;
  const toolCallId = input.permissionRequest.toolCall?.toolCallId;
  return {
    type: "request.opened",
    ...input.stamp,
    provider: input.provider,
    threadId: input.threadId,
    turnId: input.turnId,
    ...(toolCallId ? { itemId: RuntimeItemId.make(toolCallId) } : {}),
    requestId: input.requestId,
    payload: {
      requestType,
      detail: input.detail,
      ...(input.availableDecisions ? { availableDecisions: input.availableDecisions } : {}),
      ...(input.decisionWarnings ? { decisionWarnings: input.decisionWarnings } : {}),
      ...(reason ? { reason } : {}),
      ...(input.defaultToNo === true ? { defaultToNo: true } : {}),
      args: toolName ? { ...input.args, toolName } : input.args,
    },
    raw: {
      source: input.source,
      method: input.method,
      payload: input.rawPayload,
    },
  };
}

export function makeAcpRequestResolvedEvent(input: {
  readonly stamp: AcpEventStamp;
  readonly provider: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly turnId: TurnId | undefined;
  readonly requestId: RuntimeRequestId;
  readonly permissionRequest: AcpPermissionRequest;
  /** Absent for a card withdrawn unanswered (asked again in other words). */
  readonly decision?: ProviderApprovalDecision;
}): ProviderRuntimeEvent {
  return {
    type: "request.resolved",
    ...input.stamp,
    provider: input.provider,
    threadId: input.threadId,
    turnId: input.turnId,
    requestId: input.requestId,
    payload: {
      requestType: canonicalRequestTypeFromAcpKind(input.permissionRequest.kind),
      ...(input.decision !== undefined ? { decision: input.decision } : {}),
    },
  };
}

export function makeAcpPlanUpdatedEvent(input: {
  readonly stamp: AcpEventStamp;
  readonly provider: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly turnId: TurnId | undefined;
  readonly payload: AcpPlanUpdate;
  readonly source: AcpAdapterRawSource;
  readonly method: string;
  readonly rawPayload: unknown;
}): ProviderRuntimeEvent {
  return {
    type: "turn.plan.updated",
    ...input.stamp,
    provider: input.provider,
    threadId: input.threadId,
    turnId: input.turnId,
    payload: input.payload,
    raw: {
      source: input.source,
      method: input.method,
      payload: input.rawPayload,
    },
  };
}

export function makeAcpToolCallEvent(input: {
  readonly stamp: AcpEventStamp;
  readonly provider: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly turnId: TurnId | undefined;
  readonly toolCall: AcpToolCallState;
  readonly rawPayload: unknown;
}): ProviderRuntimeEvent {
  const runtimeStatus = runtimeItemStatusFromAcpToolStatus(input.toolCall.status);
  return {
    type:
      input.toolCall.status === "completed" || input.toolCall.status === "failed"
        ? "item.completed"
        : "item.updated",
    ...input.stamp,
    provider: input.provider,
    threadId: input.threadId,
    turnId: input.turnId,
    itemId: RuntimeItemId.make(input.toolCall.toolCallId),
    payload: {
      itemType: input.toolCall.itemType ?? canonicalItemTypeFromAcpToolKind(input.toolCall.kind),
      ...(runtimeStatus ? { status: runtimeStatus } : {}),
      ...(input.toolCall.title ? { title: input.toolCall.title } : {}),
      ...(input.toolCall.detail ? { detail: input.toolCall.detail } : {}),
      ...(Object.keys(input.toolCall.data).length > 0 ? { data: input.toolCall.data } : {}),
    },
    raw: {
      source: "acp.jsonrpc",
      method: "session/update",
      payload: input.rawPayload,
    },
  };
}

export function makeAcpAssistantItemEvent(input: {
  readonly stamp: AcpEventStamp;
  readonly provider: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly turnId: TurnId | undefined;
  readonly itemId: string;
  readonly lifecycle: "item.started" | "item.completed";
}): ProviderRuntimeEvent {
  return {
    type: input.lifecycle,
    ...input.stamp,
    provider: input.provider,
    threadId: input.threadId,
    turnId: input.turnId,
    itemId: RuntimeItemId.make(input.itemId),
    payload: {
      itemType: "assistant_message",
      status: input.lifecycle === "item.completed" ? "completed" : "inProgress",
    },
  };
}

export function makeAcpContentDeltaEvent(input: {
  readonly stamp: AcpEventStamp;
  readonly provider: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly turnId: TurnId | undefined;
  readonly itemId?: string;
  readonly text: string;
  readonly rawPayload: unknown;
}): ProviderRuntimeEvent {
  return {
    type: "content.delta",
    ...input.stamp,
    provider: input.provider,
    threadId: input.threadId,
    turnId: input.turnId,
    ...(input.itemId ? { itemId: RuntimeItemId.make(input.itemId) } : {}),
    payload: {
      streamKind: "assistant_text",
      delta: input.text,
    },
    raw: {
      source: "acp.jsonrpc",
      method: "session/update",
      payload: input.rawPayload,
    },
  };
}
