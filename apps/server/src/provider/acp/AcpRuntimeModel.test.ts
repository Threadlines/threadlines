import { describe, expect, it } from "vite-plus/test";

import type * as EffectAcpSchema from "effect-acp/schema";

import {
  extractModelConfigId,
  mergeCompactionState,
  mergeToolCallState,
  parsePermissionRequest,
  parseSessionModeState,
  parseSessionUpdateEvent,
} from "./AcpRuntimeModel.ts";

describe("AcpRuntimeModel", () => {
  it("distinguishes a cleared title from an omitted one and preserves opaque cursors", () => {
    const events = (update: EffectAcpSchema.SessionUpdate) =>
      parseSessionUpdateEvent({ sessionId: "s", update }).events;
    expect(events({ sessionUpdate: "session_info_update" })).toEqual([]);
    expect(events({ sessionUpdate: "session_info_update", title: null })).toEqual([
      { _tag: "SessionTitle", title: null },
    ]);
    const cursor = { sessionUpdate: "cursor_update", cursorId: " c ", capabilities: null } as const;
    expect(events(cursor)).toEqual([{ _tag: "CursorUpdated", cursor }]);
    expect(events({ sessionUpdate: "session_rewound", cursorId: " c " })).toEqual([
      { _tag: "SessionRewound", cursorId: " c " },
    ]);
  });
  it("parses session mode state from typed ACP session setup responses", () => {
    const modeState = parseSessionModeState({
      sessionId: "session-1",
      modes: {
        currentModeId: " code ",
        availableModes: [
          { id: " ask ", name: " Ask ", description: " Request approval " },
          { id: " code ", name: " Code " },
        ],
      },
      configOptions: [],
    } satisfies EffectAcpSchema.NewSessionResponse);

    expect(modeState).toEqual({
      currentModeId: "code",
      availableModes: [
        { id: "ask", name: "Ask", description: "Request approval" },
        { id: "code", name: "Code" },
      ],
    });
  });

  it("surfaces fx's model recovery status from session_info_update metadata", () => {
    const parsed = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "session_info_update",
        title: " Updated title ",
        _meta: {
          fx: {
            modelResponseRecovery: {
              state: "active",
              cause: "rate_limited",
              attempt: 2,
              message: "⚠ Rate limited · retrying (attempt 2/10)",
            },
          },
        },
      },
    } as unknown as EffectAcpSchema.SessionNotification);

    expect(parsed.events).toEqual([
      { _tag: "SessionTitle", title: "Updated title" },
      { _tag: "SessionStatus", message: "⚠ Rate limited · retrying (attempt 2/10)" },
    ]);
  });

  it("reads agent_thought_chunk as reasoning text", () => {
    const parsed = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Checking the workspace." },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    expect(parsed.events).toMatchObject([
      { _tag: "ReasoningDelta", text: "Checking the workspace." },
    ]);
  });

  it("reads the agent's command list as typed names, each once", () => {
    const { events } = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "goal", description: " Work toward a goal ", input: { hint: "objective" } },
          { name: "/compact", description: "" },
          { name: "goal", description: "A second goal" },
          { name: "two words", description: "Not typeable" },
        ],
      },
    });
    expect(events).toEqual([
      {
        _tag: "AvailableCommandsUpdated",
        commands: [
          { name: "goal", description: "Work toward a goal", input: { hint: "objective" } },
          { name: "compact" },
        ],
      },
    ]);
  });

  it("reads context window fill from usage_update", () => {
    const parsed = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: { sessionUpdate: "usage_update", used: 48_210, size: 262_144 },
    } satisfies EffectAcpSchema.SessionNotification);
    expect(parsed.events).toEqual([
      { _tag: "ContextUsage", usedTokens: 48_210, maxTokens: 262_144 },
    ]);

    // An agent that does not know its window size still reports the fill.
    const unsized = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: { sessionUpdate: "usage_update", used: 900, size: 0 },
    } satisfies EffectAcpSchema.SessionNotification);
    expect(unsized.events).toEqual([{ _tag: "ContextUsage", usedTokens: 900 }]);
  });

  it("skips a provider picker filed under the model category (fx)", () => {
    const modelConfigId = extractModelConfigId({
      sessionId: "session-1",
      configOptions: [
        {
          id: "provider",
          name: "Provider",
          category: "model",
          type: "select",
          currentValue: "gateway",
          options: [{ value: "gateway", name: "Vercel AI Gateway" }],
        },
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "moonshotai/kimi-k3",
          options: [{ value: "moonshotai/kimi-k3", name: "moonshotai/kimi-k3" }],
        },
      ],
    } satisfies EffectAcpSchema.NewSessionResponse);

    expect(modelConfigId).toBe("model");
  });

  it("projects typed ACP tool call updates into runtime events", () => {
    const created = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tool-1",
        title: "Terminal",
        kind: "execute",
        status: "pending",
        rawInput: {
          executable: "bun",
          args: ["run", "typecheck"],
        },
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Running checks",
            },
          },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(created.events).toEqual([
      {
        _tag: "ToolCallUpdated",
        toolCall: {
          toolCallId: "tool-1",
          kind: "execute",
          title: "Ran command",
          status: "pending",
          command: "bun run typecheck",
          detail: "bun run typecheck",
          data: {
            toolCallId: "tool-1",
            kind: "execute",
            command: "bun run typecheck",
            rawInput: {
              executable: "bun",
              args: ["run", "typecheck"],
            },
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: "Running checks",
                },
              },
            ],
            item: { command: "bun run typecheck" },
          },
        },
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-1",
            title: "Terminal",
            kind: "execute",
            status: "pending",
            rawInput: {
              executable: "bun",
              args: ["run", "typecheck"],
            },
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: "Running checks",
                },
              },
            ],
          },
        },
      },
    ]);

    const updated = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-1",
        status: "completed",
        rawOutput: { exitCode: 0 },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(updated.events).toHaveLength(1);
    expect(updated.events[0]?._tag).toBe("ToolCallUpdated");
    const createdEvent = created.events[0];
    const updatedEvent = updated.events[0];
    if (createdEvent?._tag === "ToolCallUpdated" && updatedEvent?._tag === "ToolCallUpdated") {
      expect(mergeToolCallState(createdEvent.toolCall, updatedEvent.toolCall)).toMatchObject({
        toolCallId: "tool-1",
        status: "completed",
        title: "Ran command",
        detail: "bun run typecheck",
        command: "bun run typecheck",
      });
    }
  });

  it("keeps a call's name through an update that carries only its result", () => {
    const toolCallOf = (update: EffectAcpSchema.SessionNotification["update"]) => {
      const event = parseSessionUpdateEvent({ sessionId: "session-1", update }).events[0];
      if (event?._tag !== "ToolCallUpdated") throw new Error("expected a tool call");
      return event.toolCall;
    };
    const started = toolCallOf({
      sessionUpdate: "tool_call",
      toolCallId: "tool-2",
      title: "mcp__threadlines_room__schedule_create",
      status: "in_progress",
    });
    const result = [
      {
        type: "content" as const,
        content: { type: "text" as const, text: '{"outcome":"asked_user"}' },
      },
    ];
    // With only its result, or its kind repeated too.
    for (const update of [
      { status: "completed" as const, content: result },
      { status: "completed" as const, kind: "other" as const, content: result },
    ]) {
      const finished = toolCallOf({
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-2",
        ...update,
      });
      expect(mergeToolCallState(started, finished).title).toBe(
        "mcp__threadlines_room__schedule_create",
      );
    }
  });

  it("trims padded current mode updates before emitting a mode change", () => {
    const result = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: " code ",
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(result.modeId).toBe("code");
    expect(result.events).toEqual([
      {
        _tag: "ModeChanged",
        modeId: "code",
      },
    ]);
  });

  it("projects typed ACP plan and content updates", () => {
    const planResult = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "plan",
        entries: [
          { content: " Inspect state ", priority: "high", status: "completed" },
          { content: "", priority: "medium", status: "in_progress" },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(planResult.events).toEqual([
      {
        _tag: "PlanUpdated",
        payload: {
          plan: [
            { step: "Inspect state", status: "completed" },
            { step: "Step 2", status: "inProgress" },
          ],
        },
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "plan",
            entries: [
              { content: " Inspect state ", priority: "high", status: "completed" },
              { content: "", priority: "medium", status: "in_progress" },
            ],
          },
        },
      },
    ]);

    const contentResult = parseSessionUpdateEvent({
      sessionId: "session-1",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "hello from acp",
        },
      },
    } satisfies EffectAcpSchema.SessionNotification);

    expect(contentResult.events).toEqual([
      {
        _tag: "ContentDelta",
        text: "hello from acp",
        rawPayload: {
          sessionId: "session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "hello from acp",
            },
          },
        },
      },
    ]);
  });

  it("keeps permission request parsing compatible with loose extension payloads", () => {
    const request = parsePermissionRequest({
      sessionId: "session-1",
      options: [
        {
          optionId: "allow-once",
          name: "Allow once",
          kind: "allow_once",
        },
      ],
      toolCall: {
        toolCallId: "tool-1",
        title: "`cat package.json`",
        kind: "execute",
        status: "pending",
        content: [
          {
            type: "content",
            content: {
              type: "text",
              text: "Not in allowlist",
            },
          },
        ],
      },
    });

    expect(request).toMatchObject({
      kind: "execute",
      detail: "cat package.json",
      toolCall: {
        toolCallId: "tool-1",
        kind: "execute",
        status: "pending",
        command: "cat package.json",
      },
    });
  });
  it("reads a shell call's command, cwd, output and exit code in Antigravity's spellings", () => {
    const update = (payload: Record<string, unknown>) =>
      parseSessionUpdateEvent({
        sessionId: "s",
        update: { sessionUpdate: "tool_call_update", toolCallId: "c1", ...payload },
      } as EffectAcpSchema.SessionNotification).events[0];
    const started = update({
      kind: "execute",
      status: "in_progress",
      rawInput: { command_line: "ls -1", working_dir: "/work" },
    });
    const finished = update({
      status: "completed",
      rawOutput: { commandLine: "ls -1", exitCode: 0, combinedOutput: "README.md\r\n" },
    });
    if (started?._tag !== "ToolCallUpdated" || finished?._tag !== "ToolCallUpdated") {
      throw new Error("expected tool call updates");
    }
    expect(started.toolCall.command).toBe("ls -1");
    expect(mergeToolCallState(started.toolCall, finished.toolCall).data.item).toEqual({
      command: "ls -1",
      cwd: "/work",
      aggregatedOutput: "README.md\r\n",
      exitCode: 0,
    });
  });

  it("parses prompt_suggestions_update for text, resource_link, unsupported blocks, and empty withdrawals", () => {
    const parseSuggestions = (suggestions: ReadonlyArray<EffectAcpSchema.PromptSuggestion>) =>
      parseSessionUpdateEvent({
        sessionId: "s",
        update: {
          sessionUpdate: "prompt_suggestions_update",
          suggestions,
        },
      }).events;

    expect(
      parseSuggestions([
        { prompt: [{ type: "text", text: '  "Run the test suite"  ' }] },
        { prompt: [{ type: "text", text: "Commit the changes" }] },
      ]),
    ).toEqual([
      expect.objectContaining({
        _tag: "PromptSuggestionsUpdated",
        suggestion: "Run the test suite",
      }),
    ]);

    expect(
      parseSuggestions([
        {
          prompt: [
            { type: "text", text: "Review " },
            {
              type: "resource_link",
              name: "src/app.ts",
              uri: "file:///repo/src/app.ts",
            },
          ],
        },
      ]),
    ).toEqual([
      expect.objectContaining({
        _tag: "PromptSuggestionsUpdated",
        suggestion: "Review src/app.ts",
      }),
    ]);

    expect(
      parseSuggestions([
        {
          prompt: [
            { type: "text", text: "Compare" },
            {
              type: "resource_link",
              name: "README.md",
              uri: "file:///repo/README.md",
            },
            { type: "text", text: "with the guide" },
          ],
        },
      ]),
    ).toEqual([
      expect.objectContaining({
        _tag: "PromptSuggestionsUpdated",
        suggestion: "Compare README.md with the guide",
      }),
    ]);

    expect(
      parseSuggestions([
        {
          prompt: [
            { type: "text", text: "Inspect" },
            {
              type: "resource_link",
              name: ".env",
              uri: "file:///repo/.env",
            },
            { type: "text", text: ", then run tests" },
          ],
        },
      ]),
    ).toEqual([
      expect.objectContaining({
        _tag: "PromptSuggestionsUpdated",
        suggestion: "Inspect .env, then run tests",
      }),
    ]);

    // Skips entries with unadvertised block types or link-only prompts to use the next valid entry.
    expect(
      parseSuggestions([
        {
          prompt: [
            { type: "text", text: "Inspect this screenshot" },
            { type: "image", mimeType: "image/png", data: "AAAA" },
          ],
        },
        {
          prompt: [{ type: "resource_link", name: "README.md", uri: "file:///repo/README.md" }],
        },
        { prompt: [{ type: "text", text: "Check the lint output" }] },
      ]),
    ).toEqual([
      expect.objectContaining({
        _tag: "PromptSuggestionsUpdated",
        suggestion: "Check the lint output",
      }),
    ]);

    // Empty suggestions list is an explicit withdrawal.
    expect(parseSuggestions([])).toEqual([
      expect.objectContaining({
        _tag: "PromptSuggestionsUpdated",
        suggestion: null,
        explicitWithdrawal: true,
      }),
    ]);

    // Non-empty list whose candidates are all unusable is NOT an explicit withdrawal
    // and preserves the first filter reason for tracing.
    expect(
      parseSuggestions([
        { prompt: [{ type: "text", text: "Thanks!" }] },
        { prompt: [{ type: "image", mimeType: "image/png", data: "AAAA" }] },
      ]),
    ).toEqual([
      expect.objectContaining({
        _tag: "PromptSuggestionsUpdated",
        suggestion: null,
        explicitWithdrawal: false,
        filterReason: "evaluative-filler",
      }),
    ]);
    expect(
      parseSuggestions([{ prompt: [{ type: "image", mimeType: "image/png", data: "AAAA" }] }]),
    ).toEqual([
      expect.objectContaining({
        _tag: "PromptSuggestionsUpdated",
        suggestion: null,
        explicitWithdrawal: false,
        filterReason: "unsupported-block",
      }),
    ]);
  });

  it("parses and merges ACP compaction_update and compaction_summary_chunk events", () => {
    // Summary chunk arriving before compaction_update starts an in_progress state.
    const chunkFirst = parseSessionUpdateEvent({
      sessionId: "s",
      update: {
        sessionUpdate: "compaction_summary_chunk",
        compactionId: "cmp-1",
        content: { type: "text", text: "Kept design decisions. " },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    expect(chunkFirst.events).toHaveLength(1);
    const firstEvent = chunkFirst.events[0];
    expect(firstEvent?._tag).toBe("CompactionUpdated");
    if (firstEvent?._tag !== "CompactionUpdated") return;

    const s1 = mergeCompactionState(undefined, firstEvent.compaction, firstEvent.patch);
    expect(s1).toEqual({
      compactionId: "cmp-1",
      status: "inProgress",
      summary: "Kept design decisions. ",
    });

    const chunkSecond = parseSessionUpdateEvent({
      sessionId: "s",
      update: {
        sessionUpdate: "compaction_summary_chunk",
        compactionId: "cmp-1",
        content: { type: "text", text: "Dropped verbose tool logs." },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const secondEvent = chunkSecond.events[0];
    if (secondEvent?._tag !== "CompactionUpdated") return;
    const s2 = mergeCompactionState(s1, secondEvent.compaction, secondEvent.patch);
    expect(s2.summary).toBe("Kept design decisions. Dropped verbose tool logs.");

    const completed = parseSessionUpdateEvent({
      sessionId: "s",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "cmp-1",
        status: "completed",
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const completedEvent = completed.events[0];
    if (completedEvent?._tag !== "CompactionUpdated") return;
    const s3 = mergeCompactionState(s2, completedEvent.compaction, completedEvent.patch);
    expect(s3).toEqual({
      compactionId: "cmp-1",
      status: "completed",
      summary: "Kept design decisions. Dropped verbose tool logs.",
    });

    // Terminal failure preserves trimmed error and bounds oversized summaries.
    const hugeChunk = parseSessionUpdateEvent({
      sessionId: "s",
      update: {
        sessionUpdate: "compaction_summary_chunk",
        compactionId: "cmp-2",
        content: { type: "text", text: "a".repeat(5_000) },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const hugeEvent = hugeChunk.events[0];
    if (hugeEvent?._tag !== "CompactionUpdated") return;
    const bounded = mergeCompactionState(undefined, hugeEvent.compaction, hugeEvent.patch);
    expect(bounded.summary?.length).toBeLessThanOrEqual(4_000);

    const failed = parseSessionUpdateEvent({
      sessionId: "s",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "cmp-2",
        status: "failed",
        error: "  Upstream summarizer unavailable  ",
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const failedEvent = failed.events[0];
    if (failedEvent?._tag !== "CompactionUpdated") return;
    const failedState = mergeCompactionState(bounded, failedEvent.compaction, failedEvent.patch);
    expect(failedState.status).toBe("failed");
    expect(failedState.error).toBe("Upstream summarizer unavailable");

    // In-progress replacement summary preserves trailing whitespace for subsequent chunks.
    const replaceInProgress = parseSessionUpdateEvent({
      sessionId: "s",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "cmp-3",
        status: "in_progress",
        summary: [{ type: "text", text: "First " }],
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const r1Event = replaceInProgress.events[0];
    if (r1Event?._tag !== "CompactionUpdated") return;
    const r1 = mergeCompactionState(undefined, r1Event.compaction, r1Event.patch);
    const r2Chunk = parseSessionUpdateEvent({
      sessionId: "s",
      update: {
        sessionUpdate: "compaction_summary_chunk",
        compactionId: "cmp-3",
        content: { type: "text", text: "second" },
      },
    } satisfies EffectAcpSchema.SessionNotification);
    const r2Event = r2Chunk.events[0];
    if (r2Event?._tag !== "CompactionUpdated") return;
    const r2 = mergeCompactionState(r1, r2Event.compaction, r2Event.patch);
    expect(r2.summary).toBe("First second");
  });
});
