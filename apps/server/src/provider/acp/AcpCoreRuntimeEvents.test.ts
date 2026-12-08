import { ProviderDriverKind, RuntimeRequestId, TurnId } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  makeAcpAssistantItemEvent,
  makeAcpContentDeltaEvent,
  makeAcpPlanUpdatedEvent,
  makeAcpRequestOpenedEvent,
  makeAcpRequestResolvedEvent,
  makeAcpToolCallEvent,
} from "./AcpCoreRuntimeEvents.ts";

describe("AcpCoreRuntimeEvents", () => {
  it("maps ACP permission requests to canonical runtime events", () => {
    const stamp = { eventId: "event-1" as never, createdAt: "2026-03-27T00:00:00.000Z" };
    const turnId = TurnId.make("turn-1");
    const permissionRequest = {
      kind: "execute" as const,
      detail: "cat package.json",
      toolCall: {
        toolCallId: "tool-1",
        kind: "execute",
        status: "pending" as const,
        command: "cat package.json",
        detail: "cat package.json",
        data: { toolCallId: "tool-1", kind: "execute" },
      },
    };

    expect(
      makeAcpRequestOpenedEvent({
        stamp,
        provider: ProviderDriverKind.make("cursor"),
        threadId: "thread-1" as never,
        turnId,
        requestId: RuntimeRequestId.make("request-1"),
        permissionRequest,
        detail: "cat package.json",
        args: { command: ["cat", "package.json"] },
        source: "acp.jsonrpc",
        method: "session/request_permission",
        rawPayload: { sessionId: "session-1" },
      }),
    ).toMatchObject({
      type: "request.opened",
      payload: {
        requestType: "exec_command_approval",
        detail: "cat package.json",
      },
    });

    expect(
      makeAcpRequestResolvedEvent({
        stamp,
        provider: ProviderDriverKind.make("cursor"),
        threadId: "thread-1" as never,
        turnId,
        requestId: RuntimeRequestId.make("request-1"),
        permissionRequest,
        decision: "accept",
      }),
    ).toMatchObject({
      type: "request.resolved",
      payload: {
        requestType: "exec_command_approval",
        decision: "accept",
      },
    });
  });

  it("gives MCP tool permission requests a type the approval panel shows", () => {
    const title = "threadlines_browser-browser_open_tab: browser_open_tab";
    const args = { sessionId: "session-1", toolCall: { kind: "other", title } };

    expect(
      makeAcpRequestOpenedEvent({
        stamp: { eventId: "event-1" as never, createdAt: "2026-09-25T00:00:00.000Z" },
        provider: ProviderDriverKind.make("cursor"),
        threadId: "thread-1" as never,
        turnId: TurnId.make("turn-1"),
        requestId: RuntimeRequestId.make("request-1"),
        permissionRequest: {
          kind: "other",
          detail: title,
          toolCall: { toolCallId: "tool-1", kind: "other", status: "pending", title, data: {} },
        },
        detail: title,
        args,
        source: "acp.jsonrpc",
        method: "session/request_permission",
        rawPayload: args,
      }),
    ).toMatchObject({
      type: "request.opened",
      payload: {
        requestType: "dynamic_tool_call",
        detail: title,
        args: { ...args, toolName: "threadlines_browser-browser_open_tab" },
      },
    });
  });

  it("names normalized MCP approvals by server and tool, unwrapping compact tool_call", () => {
    const args = { sessionId: "session-1" };
    const event = makeAcpRequestOpenedEvent({
      stamp: { eventId: "event-1" as never, createdAt: "2026-09-25T00:00:00.000Z" },
      provider: ProviderDriverKind.make("antigravity"),
      threadId: "thread-1" as never,
      turnId: TurnId.make("turn-1"),
      requestId: RuntimeRequestId.make("request-1"),
      permissionRequest: {
        kind: "other",
        detail: 'MCP tool threadlines_room · tool_call {"tool":"schedule_create"}',
        toolCall: {
          toolCallId: "tool-1",
          kind: "other",
          itemType: "mcp_tool_call",
          status: "pending",
          title: "tool_call",
          data: {
            server: "threadlines_room",
            tool: "tool_call",
            arguments: { tool: "schedule_create", arguments: { name: "Morning check" } },
          },
        },
      },
      detail: 'MCP tool threadlines_room · tool_call {"tool":"schedule_create"}',
      args,
      source: "acp.jsonrpc",
      method: "session/request_permission",
      rawPayload: args,
    });
    expect(event).toMatchObject({
      type: "request.opened",
      payload: {
        requestType: "dynamic_tool_call",
        args: { ...args, toolName: "mcp__threadlines_room__schedule_create" },
      },
    });
  });

  it("forwards trimmed escalation reason and defaultToNo on request.opened", () => {
    const base = {
      stamp: { eventId: "event-1" as never, createdAt: "2026-09-25T00:00:00.000Z" },
      provider: ProviderDriverKind.make("antigravity"),
      threadId: "thread-1" as never,
      turnId: TurnId.make("turn-1"),
      requestId: RuntimeRequestId.make("request-1"),
      permissionRequest: {
        kind: "execute",
        detail: "rm -rf build",
      },
      detail: "rm -rf build",
      args: { sessionId: "session-1" },
      source: "acp.jsonrpc" as const,
      method: "session/request_permission",
      rawPayload: { sessionId: "session-1" },
    };

    const escalated = makeAcpRequestOpenedEvent({
      ...base,
      reason: "  Required by a force_ask hook: block-rm.  ",
      defaultToNo: true,
    });
    expect(escalated).toMatchObject({
      type: "request.opened",
      payload: {
        requestType: "exec_command_approval",
        reason: "Required by a force_ask hook: block-rm.",
        defaultToNo: true,
      },
    });

    const plain = makeAcpRequestOpenedEvent({
      ...base,
      reason: "   ",
      defaultToNo: false,
    });
    expect(plain.type).toBe("request.opened");
    if (plain.type === "request.opened") {
      expect(plain.payload.reason).toBeUndefined();
      expect(plain.payload.defaultToNo).toBeUndefined();
    }
  });

  it("maps ACP core plan, tool-call, and content updates", () => {
    const stamp = { eventId: "event-1" as never, createdAt: "2026-03-27T00:00:00.000Z" };
    const turnId = TurnId.make("turn-1");

    expect(
      makeAcpPlanUpdatedEvent({
        stamp,
        provider: ProviderDriverKind.make("cursor"),
        threadId: "thread-1" as never,
        turnId,
        payload: {
          plan: [{ step: "Inspect state", status: "inProgress" }],
        },
        source: "acp.cursor.extension",
        method: "cursor/update_todos",
        rawPayload: { todos: [] },
      }),
    ).toMatchObject({
      type: "turn.plan.updated",
      raw: {
        method: "cursor/update_todos",
      },
    });

    expect(
      makeAcpToolCallEvent({
        stamp,
        provider: ProviderDriverKind.make("cursor"),
        threadId: "thread-1" as never,
        turnId,
        toolCall: {
          toolCallId: "tool-1",
          kind: "execute",
          status: "completed",
          title: "Terminal",
          detail: "bun run test",
          data: { command: "bun run test" },
        },
        rawPayload: { sessionId: "session-1" },
      }),
    ).toMatchObject({
      type: "item.completed",
      payload: {
        itemType: "command_execution",
        status: "completed",
      },
    });

    expect(
      makeAcpContentDeltaEvent({
        stamp,
        provider: ProviderDriverKind.make("cursor"),
        threadId: "thread-1" as never,
        turnId,
        itemId: "assistant:session-1:segment:0",
        text: "hello",
        rawPayload: { sessionId: "session-1" },
      }),
    ).toMatchObject({
      type: "content.delta",
      itemId: "assistant:session-1:segment:0",
      payload: {
        delta: "hello",
      },
    });

    expect(
      makeAcpAssistantItemEvent({
        stamp,
        provider: ProviderDriverKind.make("cursor"),
        threadId: "thread-1" as never,
        turnId,
        itemId: "assistant:session-1:segment:0",
        lifecycle: "item.started",
      }),
    ).toMatchObject({
      type: "item.started",
      itemId: "assistant:session-1:segment:0",
      payload: {
        itemType: "assistant_message",
        status: "inProgress",
      },
    });
  });
});
