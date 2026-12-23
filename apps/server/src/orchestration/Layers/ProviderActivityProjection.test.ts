import {
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderRuntimeEvent,
  RuntimeItemId,
  RuntimeRequestId,
  RuntimeTaskId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import {
  MAX_THREAD_ACTIVITY_PAYLOAD_AGENT_RESULT_TEXT_LENGTH,
  MAX_THREAD_ACTIVITY_PAYLOAD_TEXT_LENGTH,
} from "@threadlines/shared/threadLimits";
import { storedToolPictures } from "@threadlines/shared/chatMedia";
import { describe, expect, it } from "vite-plus/test";

import {
  compactStoredToolActivityPayload,
  projectRuntimeEventToActivities,
} from "./ProviderActivityProjection.ts";

function mcpStatusEvent(
  status: unknown,
  options: { readonly providerInstanceId?: string | undefined } = {},
): ProviderRuntimeEvent {
  return {
    type: "mcp.status.updated",
    eventId: EventId.make("evt-mcp-status"),
    provider: ProviderDriverKind.make("codex"),
    ...(options.providerInstanceId
      ? { providerInstanceId: ProviderInstanceId.make(options.providerInstanceId) }
      : {}),
    threadId: ThreadId.make("thread-1"),
    createdAt: "2026-06-01T12:00:00.000Z",
    payload: {
      status,
    },
  } satisfies ProviderRuntimeEvent;
}

describe("ProviderActivityProjection", () => {
  it("keeps the close reason on an interrupted approval", () => {
    const [activity] = projectRuntimeEventToActivities({
      type: "request.resolved",
      eventId: EventId.make("evt-approval"),
      requestId: RuntimeRequestId.make("approval"),
      provider: ProviderDriverKind.make("cursor"),
      threadId: ThreadId.make("thread-1"),
      createdAt: "2026-08-13T20:00:00.000Z",
      payload: { requestType: "file_read_approval", reason: "turn-interrupted" },
    });
    expect(activity).toMatchObject({
      kind: "approval.resolved",
      payload: { requestId: "approval", reason: "turn-interrupted" },
    });
  });

  it("keeps one row for a call's progress, holding its last message", () => {
    const progress = (eventId: string, itemId: string) =>
      projectRuntimeEventToActivities({
        type: "tool.progress",
        eventId: EventId.make(eventId),
        itemId: RuntimeItemId.make(itemId),
        provider: ProviderDriverKind.make("codex"),
        threadId: ThreadId.make("thread-1"),
        createdAt: "2026-12-23T00:00:00.000Z",
        payload: { toolUseId: itemId, summary: eventId },
      } satisfies ProviderRuntimeEvent)[0]!;
    const first = progress("Scanning 1 of 10", "call-1");
    const second = progress("Scanning 2 of 10", "call-1");
    expect(second.id).toBe(first.id);
    expect(second.payload).toMatchObject({ toolCallId: "call-1", detail: "Scanning 2 of 10" });
    expect(progress("Scanning 1 of 10", "call-2").id).not.toBe(first.id);
  });

  it("projects provider-authored subagent metadata for durable roster updates", () => {
    const activities = projectRuntimeEventToActivities({
      type: "subagent.metadata.updated",
      eventId: EventId.make("evt-subagent-metadata"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-1"),
      createdAt: "2026-08-13T20:00:00.000Z",
      payload: {
        callId: "call-spawn-1",
        agentThreadId: "provider-child-thread",
        agentPath: "/root/inspect_runtime",
        taskName: "inspect_runtime",
        objective: "inspect_runtime",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
        modelSource: "provider",
        reasoningEffortSource: "provider",
      },
    } satisfies ProviderRuntimeEvent);

    expect(activities).toEqual([
      expect.objectContaining({
        id: "evt-subagent-metadata",
        kind: "subagent.metadata",
        tone: "info",
        summary: "Subagent metadata updated",
        payload: {
          callId: "call-spawn-1",
          agentThreadId: "provider-child-thread",
          agentPath: "/root/inspect_runtime",
          taskName: "inspect_runtime",
          objective: "inspect_runtime",
          model: "gpt-5.6-sol",
          reasoningEffort: "high",
          modelSource: "provider",
          reasoningEffortSource: "provider",
          // The roster files the agent under the session that reported it.
          sessionProvider: "codex",
        },
      }),
    ]);
  });

  it("names the session's provider on agent tool calls and on no other tool", () => {
    const toolStarted = (itemType: "collab_agent_tool_call" | "command_execution") =>
      projectRuntimeEventToActivities({
        type: "item.started",
        eventId: EventId.make(`evt-${itemType}`),
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: ProviderInstanceId.make("claude-work"),
        threadId: ThreadId.make("thread-1"),
        createdAt: "2026-08-13T20:00:00.000Z",
        payload: { itemType, title: "Tool" },
      } satisfies ProviderRuntimeEvent)[0]?.payload;

    // The instance too: it is what tells one account or community agent from another.
    expect(toolStarted("collab_agent_tool_call")).toMatchObject({
      sessionProvider: "claudeAgent",
      sessionProviderInstanceId: "claude-work",
    });
    expect(toolStarted("command_execution")).not.toHaveProperty("sessionProvider");
  });

  it("projects model fallback reroutes with explicit fallback wording", () => {
    const activities = projectRuntimeEventToActivities({
      type: "model.rerouted",
      eventId: EventId.make("evt-model-fallback"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        fromModel: "claude-fable-5",
        toModel: "claude-opus-4-8",
        reason: "fallback:unavailable",
      },
    } satisfies ProviderRuntimeEvent);

    expect(activities).toEqual([
      expect.objectContaining({
        kind: "provider.model.rerouted",
        summary: "Using fallback model: claude-opus-4-8",
        payload: {
          fromModel: "claude-fable-5",
          toModel: "claude-opus-4-8",
          reason: "fallback:unavailable",
          detail: "Claude is using claude-opus-4-8 because claude-fable-5 was unavailable.",
        },
      }),
    ]);
  });

  it("uses one transient activity for safety-buffering show and hide updates", () => {
    const base = {
      type: "model.safety-buffering.updated" as const,
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      createdAt: "2026-07-09T00:00:00.000Z" as const,
      providerRefs: { providerThreadId: "provider-child-thread-1" },
      payload: {
        model: "gpt-5.6-sol",
        useCases: ["cyber"],
        reasons: ["additional-review"],
        fasterModel: null,
      },
    };
    const visible = projectRuntimeEventToActivities({
      ...base,
      eventId: EventId.make("evt-safety-buffering-visible"),
      payload: { ...base.payload, showBufferingUi: true },
    } satisfies ProviderRuntimeEvent);
    const hidden = projectRuntimeEventToActivities({
      ...base,
      eventId: EventId.make("evt-safety-buffering-hidden"),
      payload: { ...base.payload, showBufferingUi: false },
    } satisfies ProviderRuntimeEvent);

    expect(visible).toEqual([
      expect.objectContaining({
        id: "activity:model-safety-buffering:thread-1:turn-1:provider-child-thread-1",
        kind: "provider.model.safety-buffering",
        tone: "thinking",
        summary: "Additional safety checks",
        payload: {
          detail: "This request requires additional safety checks, which can take extra time.",
          model: "gpt-5.6-sol",
          useCases: ["cyber"],
          reasons: ["additional-review"],
          showBufferingUi: true,
          fasterModel: null,
          status: "inProgress",
        },
      }),
    ]);
    expect(hidden).toEqual([
      expect.objectContaining({
        id: visible[0]?.id,
        summary: "Additional safety checks",
        payload: expect.not.objectContaining({ status: expect.anything() }),
      }),
    ]);
  });

  it("projects provider prompt suggestions for composer reuse", () => {
    const activities = projectRuntimeEventToActivities({
      type: "turn.prompt-suggestion.updated",
      eventId: EventId.make("evt-prompt-suggestion"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        suggestion: "Add regression tests for this edge case.",
      },
    } satisfies ProviderRuntimeEvent);

    expect(activities).toEqual([
      expect.objectContaining({
        kind: "prompt-suggestion.updated",
        summary: "Prompt suggestion",
        payload: {
          suggestion: "Add regression tests for this edge case.",
          provider: "claudeAgent",
        },
      }),
    ]);

    const withdrawn = projectRuntimeEventToActivities({
      type: "turn.prompt-suggestion.updated",
      eventId: EventId.make("evt-prompt-suggestion-withdraw"),
      provider: ProviderDriverKind.make("antigravity"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      createdAt: "2026-06-01T12:00:01.000Z",
      payload: {
        suggestion: null,
      },
    } satisfies ProviderRuntimeEvent);

    expect(withdrawn).toEqual([
      expect.objectContaining({
        kind: "prompt-suggestion.updated",
        summary: "Prompt suggestion",
        payload: {
          suggestion: null,
          provider: "antigravity",
        },
      }),
    ]);
  });

  it("keeps provider metadata on runtime warnings", () => {
    const activities = projectRuntimeEventToActivities({
      type: "runtime.warning",
      eventId: EventId.make("evt-runtime-warning"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        message: "Reconnecting... 2/5",
        warningKind: "api-retry",
      },
    } satisfies ProviderRuntimeEvent);

    expect(activities).toEqual([
      expect.objectContaining({
        kind: "runtime.warning",
        summary: "Runtime warning",
        payload: {
          message: "Reconnecting... 2/5",
          provider: "codex",
          warningKind: "api-retry",
        },
      }),
    ]);
  });

  it("names the hook that failed", () => {
    const activities = projectRuntimeEventToActivities({
      type: "hook.completed",
      eventId: EventId.make("evt-hook-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        hookId: "hook-1",
        hookEvent: "sessionStart",
        outcome: "error",
        stderr: "node: command not found",
      },
    } satisfies ProviderRuntimeEvent);

    expect(activities).toEqual([
      expect.objectContaining({
        kind: "hook.completed",
        tone: "error",
        summary: "SessionStart hook failed",
      }),
    ]);
  });

  it("suppresses routine MCP startup status updates", () => {
    for (const status of ["starting", "ready", "connected", "cancelled"]) {
      expect(
        projectRuntimeEventToActivities(
          mcpStatusEvent({
            name: "github",
            status,
          }),
        ),
      ).toEqual([]);
    }

    expect(projectRuntimeEventToActivities(mcpStatusEvent("ready"))).toEqual([]);
    expect(projectRuntimeEventToActivities(mcpStatusEvent("cancelled"))).toEqual([]);
  });

  it("keeps MCP startup failures visible", () => {
    const activities = projectRuntimeEventToActivities(
      mcpStatusEvent({
        name: "github",
        status: "failed",
        error: "OAuth token expired",
      }),
    );

    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({
      tone: "warning",
      kind: "mcp.status.updated",
      summary: "MCP startup failed",
      payload: {
        detail: "OAuth token expired",
        provider: "codex",
        status: {
          name: "github",
          status: "failed",
          error: "OAuth token expired",
        },
      },
    });
  });

  it("preserves provider instance metadata on MCP startup failures", () => {
    const activities = projectRuntimeEventToActivities(
      mcpStatusEvent(
        {
          name: "github",
          status: "failed",
          error: "OAuth token expired",
        },
        { providerInstanceId: "codex-work" },
      ),
    );

    expect(activities[0]).toMatchObject({
      payload: {
        provider: "codex",
        providerInstanceId: "codex-work",
      },
    });
  });

  it("keeps cancelled MCP startup updates visible when an error is present", () => {
    const activities = projectRuntimeEventToActivities(
      mcpStatusEvent({
        name: "github",
        status: "cancelled",
        error: "OAuth token expired",
      }),
    );

    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({
      tone: "warning",
      kind: "mcp.status.updated",
      summary: "MCP startup cancelled",
      payload: {
        detail: "OAuth token expired",
        status: {
          name: "github",
          status: "cancelled",
          error: "OAuth token expired",
        },
      },
    });
  });

  it("does not project synthetic manual compacting status as a separate activity", () => {
    const activities = projectRuntimeEventToActivities({
      type: "session.state.changed",
      eventId: EventId.make("evt-manual-compact-dispatched"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        state: "waiting",
        reason: "status:compacting",
        detail: {
          trigger: "manual",
        },
      },
    } satisfies ProviderRuntimeEvent);

    expect(activities).toEqual([]);
  });

  it("still projects provider compacting status as a context compaction activity", () => {
    const activities = projectRuntimeEventToActivities({
      type: "session.state.changed",
      eventId: EventId.make("evt-provider-compacting"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        state: "waiting",
        reason: "status:compacting",
        detail: {
          status: "compacting",
        },
      },
    } satisfies ProviderRuntimeEvent);

    expect(activities).toHaveLength(1);
    expect(activities[0]).toMatchObject({
      kind: "context-compaction",
      summary: "Compacting context...",
      payload: {
        status: "inProgress",
        state: "waiting",
      },
    });
  });

  it("skips projecting session.state.changed compacting when already projected by an item", () => {
    const activities = projectRuntimeEventToActivities({
      type: "session.state.changed",
      eventId: EventId.make("evt-provider-compacting-item-backed"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        state: "waiting",
        reason: "status:compacting",
        detail: {
          status: "compacting",
          projectedByItem: true,
        },
      },
    } satisfies ProviderRuntimeEvent);

    expect(activities).toEqual([]);
  });

  it("scopes compaction activity IDs by participant and itemId and preserves structured metadata", () => {
    const agentA = ThreadParticipantId.make("11111111-1111-4111-8111-111111111111");
    const agentB = ThreadParticipantId.make("22222222-2222-4222-8222-222222222222");

    const [first] = projectRuntimeEventToActivities({
      type: "item.completed",
      eventId: EventId.make("evt-compact-1"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-1"),
      participantId: agentA,
      turnId: TurnId.make("turn-1"),
      itemId: RuntimeItemId.make("compaction-uuid-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        itemType: "context_compaction",
        status: "completed",
        data: {
          trigger: "auto",
          preTokens: 184_000,
          postTokens: 18_200,
          durationMs: 2_400,
        },
      },
    } satisfies ProviderRuntimeEvent);

    const [second] = projectRuntimeEventToActivities({
      type: "item.completed",
      eventId: EventId.make("evt-compact-2"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-1"),
      participantId: agentA,
      turnId: TurnId.make("turn-1"),
      itemId: RuntimeItemId.make("compaction-uuid-2"),
      createdAt: "2026-06-01T12:00:05.000Z",
      payload: {
        itemType: "context_compaction",
        status: "failed",
        detail: "Context compaction failed",
        data: {
          trigger: "idle",
          error: "Rate limit exceeded",
        },
      },
    } satisfies ProviderRuntimeEvent);

    const [otherParticipant] = projectRuntimeEventToActivities({
      type: "item.completed",
      eventId: EventId.make("evt-compact-3"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-1"),
      participantId: agentB,
      turnId: TurnId.make("turn-1"),
      itemId: RuntimeItemId.make("compaction-uuid-1"),
      createdAt: "2026-06-01T12:00:06.000Z",
      payload: {
        itemType: "context_compaction",
        status: "completed",
        data: {
          trigger: "manual",
        },
      },
    } satisfies ProviderRuntimeEvent);

    expect(first?.id).not.toBe(second?.id);
    expect(first?.id).not.toBe(otherParticipant?.id);
    expect(first?.payload).toMatchObject({
      status: "completed",
      trigger: "auto",
      preTokens: 184_000,
      postTokens: 18_200,
      durationMs: 2_400,
    });
    expect(second?.tone).toBe("warning");
    expect(second?.payload).toMatchObject({
      status: "failed",
      trigger: "idle",
      error: "Rate limit exceeded",
    });
  });

  it("compacts large tool lifecycle payload data before projection", () => {
    const largeOutput = Array.from({ length: 1_000 }, (_, index) => `line ${index}`).join("\n");
    const activities = projectRuntimeEventToActivities({
      type: "item.completed",
      eventId: EventId.make("evt-tool-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        itemType: "command_execution",
        title: "Ran command",
        data: {
          item: {
            command: "rg something",
            status: "completed",
            aggregatedOutput: largeOutput,
          },
        },
      },
    } satisfies ProviderRuntimeEvent);

    const payload = activities[0]?.payload as
      | { data?: { item?: { command?: string; status?: string; aggregatedOutput?: string } } }
      | undefined;
    const item = payload?.data?.item;

    expect(item?.command).toBe("rg something");
    expect(item?.status).toBe("completed");
    expect(item?.aggregatedOutput).toEqual(expect.stringContaining("line 999"));
    expect(item?.aggregatedOutput?.startsWith("...")).toBe(true);
    expect(item?.aggregatedOutput?.length).toBeLessThanOrEqual(1_200);
  });

  it("caps output-like keys to 1,200 chars while keeping non-output text up to the general cap", () => {
    const mediumText = "x".repeat(2_000);
    const activities = projectRuntimeEventToActivities({
      type: "item.completed",
      eventId: EventId.make("evt-output-vs-text"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        itemType: "command_execution",
        title: "Ran command",
        data: {
          item: {
            command: mediumText,
            stdout: mediumText,
            note: mediumText,
          },
        },
      },
    } satisfies ProviderRuntimeEvent);

    const item = (
      activities[0]?.payload as {
        data?: { item?: { command?: string; stdout?: string; note?: string } };
      }
    )?.data?.item;

    expect(item?.stdout?.length).toBeLessThanOrEqual(1_200);
    expect(item?.stdout?.startsWith("...")).toBe(true);
    expect(item?.command).toBe(mediumText);
    expect(item?.note).toBe(mediumText);
  });

  it("keeps the start of a long command line", () => {
    const command = `node build.mjs ${"--flag ".repeat(MAX_THREAD_ACTIVITY_PAYLOAD_TEXT_LENGTH)}`;
    const activities = projectRuntimeEventToActivities({
      type: "item.completed",
      eventId: EventId.make("evt-long-command"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        itemType: "command_execution",
        title: "Ran command",
        data: { item: { command, status: "completed" } },
      },
    } satisfies ProviderRuntimeEvent);

    const item = (activities[0]?.payload as { data?: { item?: { command?: string } } })?.data?.item;
    expect(item?.command?.startsWith("node build.mjs --flag")).toBe(true);
    expect(item?.command?.endsWith("...")).toBe(true);
    expect(item?.command?.length).toBeLessThanOrEqual(MAX_THREAD_ACTIVITY_PAYLOAD_TEXT_LENGTH);
  });

  it("preserves completed tool lifecycle status for flat provider payloads", () => {
    const activities = projectRuntimeEventToActivities({
      type: "item.completed",
      eventId: EventId.make("evt-claude-agent-completed"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      itemId: RuntimeItemId.make("tool-agent-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        itemType: "collab_agent_tool_call",
        status: "completed",
        title: "Subagent task",
        data: {
          toolName: "Agent",
          result: { type: "tool_result", content: "done" },
        },
      },
    } satisfies ProviderRuntimeEvent);

    expect(activities[0]?.payload).toMatchObject({
      itemType: "collab_agent_tool_call",
      toolCallId: "tool-agent-1",
      status: "completed",
    });
  });

  it("preserves image generation result payloads for inline previews", () => {
    const imageResult = `iVBORw0KGgo${"A".repeat(MAX_THREAD_ACTIVITY_PAYLOAD_TEXT_LENGTH + 128)}`;
    const activities = projectRuntimeEventToActivities({
      type: "item.completed",
      eventId: EventId.make("evt-image-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        itemType: "image_view",
        title: "Image view",
        data: {
          item: {
            id: "ig_123",
            result: imageResult,
            type: "imageGeneration",
          },
        },
      },
    } satisfies ProviderRuntimeEvent);

    const payload = activities[0]?.payload as { data?: { item?: { result?: string } } } | undefined;

    expect(payload?.data?.item?.result).toBe(imageResult);
    expect(payload?.data?.item?.result?.startsWith("...")).toBe(false);
  });

  it("preserves base64 image blocks on Claude tool results", () => {
    const imageData = `iVBORw0KGgo${"A".repeat(MAX_THREAD_ACTIVITY_PAYLOAD_TEXT_LENGTH + 128)}`;
    const activities = projectRuntimeEventToActivities({
      type: "item.completed",
      eventId: EventId.make("evt-read-image-completed"),
      provider: ProviderDriverKind.make("claude"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        itemType: "image_view",
        title: "Read screenshot.png",
        data: {
          toolName: "Read",
          input: { file_path: "C:\\shots\\screenshot.png" },
          result: {
            type: "tool_result",
            tool_use_id: "tool-read-1",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: imageData },
              },
            ],
          },
        },
      },
    } satisfies ProviderRuntimeEvent);

    const payload = activities[0]?.payload as
      | { data?: { result?: { content?: Array<{ source?: { data?: string } }> } } }
      | undefined;

    expect(payload?.data?.result?.content?.[0]?.source?.data).toBe(imageData);
  });

  it("still compacts non-image result payload strings", () => {
    const largeResult = Array.from({ length: 1_000 }, (_, index) => `line ${index}`).join("\n");
    const activities = projectRuntimeEventToActivities({
      type: "item.completed",
      eventId: EventId.make("evt-dynamic-tool-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        itemType: "dynamic_tool_call",
        title: "Tool call",
        data: {
          item: {
            id: "tool_123",
            result: largeResult,
            type: "toolResult",
          },
        },
      },
    } satisfies ProviderRuntimeEvent);

    const payload = activities[0]?.payload as { data?: { item?: { result?: string } } } | undefined;
    const result = payload?.data?.item?.result;

    expect(result).toEqual(expect.stringContaining("line 999"));
    expect(result?.startsWith("...")).toBe(true);
    expect(result?.length).toBeLessThanOrEqual(MAX_THREAD_ACTIVITY_PAYLOAD_TEXT_LENGTH);
  });

  it("preserves long collab agent results up to the agent result cap", () => {
    const agentResult = Array.from({ length: 400 }, (_, index) => `finding ${index}`).join("\n");
    expect(agentResult.length).toBeGreaterThan(MAX_THREAD_ACTIVITY_PAYLOAD_TEXT_LENGTH);
    expect(agentResult.length).toBeLessThanOrEqual(
      MAX_THREAD_ACTIVITY_PAYLOAD_AGENT_RESULT_TEXT_LENGTH,
    );
    const activities = projectRuntimeEventToActivities({
      type: "item.completed",
      eventId: EventId.make("evt-collab-agent-completed"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      itemId: RuntimeItemId.make("tool-agent-long"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        itemType: "collab_agent_tool_call",
        status: "completed",
        title: "Subagent task",
        data: {
          toolName: "Agent",
          result: {
            type: "tool_result",
            tool_use_id: "tool-agent-long",
            content: [{ type: "text", text: agentResult }],
          },
          taskNotification: {
            taskId: "task-agent-long",
            status: "completed",
          },
        },
      },
    } satisfies ProviderRuntimeEvent);

    const payload = activities[0]?.payload as
      | { data?: { result?: { content?: Array<{ text?: string }> } } }
      | undefined;

    expect(payload?.data?.result?.content?.[0]?.text).toBe(agentResult);
  });

  it("projects task lifecycle linkage fields for background agents", () => {
    const started = projectRuntimeEventToActivities({
      type: "task.started",
      eventId: EventId.make("evt-task-started-agent"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        taskId: RuntimeTaskId.make("task-bg-agent"),
        description: "Inventory features",
        taskType: "local_agent",
        toolUseId: "tool-task-bg-1",
        subagentType: "Explore",
      },
    } satisfies ProviderRuntimeEvent);

    expect(started[0]?.payload).toMatchObject({
      taskId: "task-bg-agent",
      taskType: "local_agent",
      toolUseId: "tool-task-bg-1",
      subagentType: "Explore",
    });

    const progress = projectRuntimeEventToActivities({
      type: "task.progress",
      eventId: EventId.make("evt-task-progress-agent"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-1"),
      createdAt: "2026-06-01T12:00:05.000Z",
      payload: {
        taskId: RuntimeTaskId.make("task-bg-agent"),
        description: "Reading contracts",
        toolUseId: "tool-task-bg-1",
        subagentType: "Explore",
      },
    } satisfies ProviderRuntimeEvent);

    expect(progress[0]?.payload).toMatchObject({
      taskId: "task-bg-agent",
      toolUseId: "tool-task-bg-1",
      subagentType: "Explore",
    });
  });

  it("links task completions to their originating tool call", () => {
    const activities = projectRuntimeEventToActivities({
      type: "task.completed",
      eventId: EventId.make("evt-task-completed"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-1"),
      createdAt: "2026-06-01T12:00:00.000Z",
      payload: {
        taskId: RuntimeTaskId.make("task-bg-agent"),
        status: "completed",
        summary: 'Agent "Inventory features" finished',
        toolUseId: "tool-task-bg-1",
      },
    } satisfies ProviderRuntimeEvent);

    expect(activities).toEqual([
      expect.objectContaining({
        kind: "task.completed",
        payload: {
          taskId: "task-bg-agent",
          status: "completed",
          detail: 'Agent "Inventory features" finished',
          toolUseId: "tool-task-bg-1",
        },
      }),
    ]);
  });

  it("projects structured approval-review outcomes with their real tone", () => {
    const [activity] = projectRuntimeEventToActivities({
      type: "task.completed",
      eventId: EventId.make("evt-approval-review-denied"),
      provider: ProviderDriverKind.make("codex"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      createdAt: "2026-08-28T12:00:00.000Z",
      payload: {
        taskId: RuntimeTaskId.make("review-1"),
        status: "failed",
        taskType: "approval-review",
        summary: "Auto-review denied command",
        approvalReview: {
          status: "denied",
          rationale: "The command exceeded the authorized scope.",
          riskLevel: "high",
          userAuthorization: "low",
        },
      },
    } satisfies ProviderRuntimeEvent);

    expect(activity).toMatchObject({
      kind: "task.completed",
      tone: "warning",
      summary: "Auto-review denied command",
      payload: {
        taskId: "review-1",
        status: "failed",
        taskType: "approval-review",
        summary: "Auto-review denied command",
        detail: "The command exceeded the authorized scope.",
        approvalReview: {
          status: "denied",
          rationale: "The command exceeded the authorized scope.",
          riskLevel: "high",
          userAuthorization: "low",
        },
      },
    });
  });

  it("projects all distinct command allowedDomains separately from truncated command detail", () => {
    const longCommand = `./run-checks ${"a".repeat(800)}`;
    const hosts = Array.from({ length: 103 }, (_, index) => `host-${index}.example.com`);
    const [activity] = projectRuntimeEventToActivities({
      type: "request.opened",
      eventId: EventId.make("evt-request-allowed-domains"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      requestId: RuntimeRequestId.make("req-domains-1"),
      createdAt: "2026-12-08T20:00:00.000Z",
      payload: {
        requestType: "command_execution_approval",
        detail: longCommand,
        allowedDomains: [" host-0.example.com ", ...hosts],
        args: {
          toolName: "Bash",
          input: { command: longCommand, allowed_domains: hosts },
        },
      },
    } satisfies ProviderRuntimeEvent);

    const payload = activity?.payload as {
      detail?: string;
      allowedDomains?: string[];
    };
    expect(payload.detail?.length).toBeLessThanOrEqual(600);
    expect(payload.allowedDomains).toHaveLength(103);
    expect(payload.allowedDomains?.[0]).toBe("host-0.example.com");
    expect(payload.allowedDomains?.[102]).toBe("host-102.example.com");
  });

  it("caps file-edit old_string and new_string to 1,200 chars while preserving inline image data URLs", () => {
    const bigText = "line\n".repeat(1_000);
    const dataUrl = `data:image/png;base64,iVBORw0KGgo${"A".repeat(MAX_THREAD_ACTIVITY_PAYLOAD_TEXT_LENGTH + 500)}`;
    const [activity] = projectRuntimeEventToActivities({
      type: "item.completed",
      eventId: EventId.make("evt-edit-and-data-url"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: ThreadId.make("thread-1"),
      turnId: TurnId.make("turn-1"),
      createdAt: "2026-12-13T00:00:00.000Z",
      payload: {
        itemType: "file_change",
        title: "Edit file",
        data: {
          input: {
            file_path: "src/app.ts",
            old_string: bigText,
            new_string: bigText,
          },
          previewUrl: dataUrl,
        },
      },
    } satisfies ProviderRuntimeEvent);

    const data = (
      activity?.payload as {
        data?: { input?: { old_string?: string; new_string?: string }; previewUrl?: string };
      }
    )?.data;
    expect(data?.input?.old_string?.length).toBeLessThanOrEqual(1_200);
    expect(data?.input?.new_string?.length).toBeLessThanOrEqual(1_200);
    expect(data?.previewUrl).toBe(dataUrl);
  });

  it("compactStoredToolActivityPayload preserves checkpoint file lists, diff stats, and inline images", () => {
    const hundredFiles = Array.from({ length: 100 }, (_, i) => ({
      path: `src/file-${i}.ts`,
      additions: 1,
      deletions: 0,
    }));
    const checkpointPayload = JSON.stringify({
      itemType: "file_change",
      status: "completed",
      title: "File change",
      data: { files: hundredFiles },
    });
    expect(
      compactStoredToolActivityPayload(checkpointPayload, {
        activityId: "checkpoint-files:t-1:turn-1:1",
      }),
    ).toBeNull();
    // Even without the checkpoint-files prefix, top-level file_change data.files stays intact.
    const withoutPrefix = compactStoredToolActivityPayload(checkpointPayload);
    expect(withoutPrefix).toBeNull();

    // file_change with a long unified diff and no precomputed stats preserves exact line counts.
    const longDiff = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,40 +1,60 @@",
      ...Array.from({ length: 40 }, (_, i) => `-old line ${i} ${"x".repeat(25)}`),
      ...Array.from({ length: 60 }, (_, i) => `+new line ${i} ${"y".repeat(25)}`),
    ].join("\n");
    const fileChangePayload = JSON.stringify({
      itemType: "file_change",
      status: "completed",
      data: {
        changes: [{ path: "src/a.ts", kind: { type: "update" }, diff: longDiff }],
      },
    });
    const compactedFileChange = compactStoredToolActivityPayload(fileChangePayload);
    expect(compactedFileChange).not.toBeNull();
    const parsedFileChange = JSON.parse(compactedFileChange!) as {
      data: { changes: Array<{ additions?: number; deletions?: number; diff?: string }> };
    };
    expect(parsedFileChange.data.changes[0]?.additions).toBe(60);
    expect(parsedFileChange.data.changes[0]?.deletions).toBe(40);
    expect(parsedFileChange.data.changes[0]?.diff?.length).toBeLessThanOrEqual(1_200);

    // Inline base64 screenshot stays intact and is not shrunk when nothing else is oversized.
    const screenshotPayload = JSON.stringify({
      itemType: "mcp_tool_call",
      status: "completed",
      data: {
        result: {
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: "image/png",
                data: `iVBORw0KGgo${"A".repeat(6_000)}`,
              },
            },
          ],
        },
      },
    });
    expect(compactStoredToolActivityPayload(screenshotPayload)).toBeNull();

    // A reference to a picture's file outlives the shortening around it.
    const ref = {
      type: "stored",
      id: "pic-thread-a-11111111-1111-4111-8111-111111111111",
      media_type: "image/png",
      size: 20_000,
    };
    const shortened = compactStoredToolActivityPayload(
      JSON.stringify({
        itemType: "mcp_tool_call",
        data: {
          result: {
            content: [
              { type: "text", text: "x".repeat(50_000) },
              { type: "image", source: ref },
            ],
          },
        },
      }),
    );
    expect(storedToolPictures(JSON.parse(shortened!))).toEqual([ref]);
  });

  it("live file_change ingestion preserves unified diff stats and full file lists across started, updated, and completed", () => {
    const hundredFiles = Array.from({ length: 100 }, (_, i) => ({
      path: `src/file-${i}.ts`,
      additions: 1,
      deletions: 0,
    }));
    const longDiff = [
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,40 +1,60 @@",
      ...Array.from({ length: 40 }, (_, i) => `-old line ${i} ${"x".repeat(25)}`),
      ...Array.from({ length: 60 }, (_, i) => `+new line ${i} ${"y".repeat(25)}`),
    ].join("\n");

    for (const eventType of ["item.started", "item.updated", "item.completed"] as const) {
      const [activity] = projectRuntimeEventToActivities({
        type: eventType,
        eventId: EventId.make(`evt-fc-${eventType}`),
        provider: ProviderDriverKind.make("codex"),
        threadId: ThreadId.make("thread-1"),
        createdAt: "2026-03-09T10:00:00.000Z",
        turnId: TurnId.make("turn-1"),
        itemId: RuntimeItemId.make("fc-1"),
        payload: {
          itemType: "file_change",
          status: eventType === "item.completed" ? "completed" : "inProgress",
          title: "File change",
          data: {
            files: hundredFiles,
            changes: [{ path: "src/a.ts", kind: { type: "update" }, diff: longDiff }],
          },
        },
      } satisfies ProviderRuntimeEvent);

      const data = (
        activity?.payload as {
          data?: {
            files?: Array<{ path: string }>;
            changes?: Array<{ additions?: number; deletions?: number; diff?: string }>;
          };
        }
      )?.data;
      expect(data?.files?.length).toBe(100);
      expect(data?.changes?.[0]?.additions).toBe(60);
      expect(data?.changes?.[0]?.deletions).toBe(40);
      expect(data?.changes?.[0]?.diff?.length).toBeLessThanOrEqual(1_200);
    }
  });
});
