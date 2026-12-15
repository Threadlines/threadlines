import * as Schema from "effect/Schema";
import * as EffectAcpSchema from "effect-acp/schema";
import { describe, expect, it } from "vite-plus/test";

import {
  type AcpToolCallState,
  makeToolCallState,
  mergeToolCallState,
} from "../acp/AcpRuntimeModel.ts";
import {
  ANTIGRAVITY_TOOL_TEXT_LIMIT,
  antigravityDirectMcpTool,
  antigravityProxiedMcpTool,
  boundAntigravityCommandLine,
  boundAntigravityText,
  boundAntigravityTextHead,
  extractAntigravityAutoReview,
  identifyAntigravitySwarmToolCall,
  normalizeAntigravitySessionUpdate,
  normalizeAntigravityToolCall,
  readAntigravityAutoReview,
} from "./AntigravityToolCalls.ts";

const decodeNotification = Schema.decodeUnknownSync(EffectAcpSchema.SessionNotification);

const toolUpdate = (fields: Record<string, unknown>) =>
  decodeNotification({
    sessionId: "s",
    update: { sessionUpdate: "tool_call", toolCallId: "call", ...fields },
  });

const wrapper = {
  title: "MCP Tool list_issues",
  kind: "execute",
  rawInput: { ServerName: "github", ToolName: "list_issues", Arguments: { repo: "x/y" } },
} as const;

const state = (data: Record<string, unknown>): AcpToolCallState => ({
  toolCallId: "call",
  kind: "execute",
  command: "rm -rf build",
  data: { kind: "execute", command: "rm -rf build", item: { command: "rm -rf build" }, ...data },
});

describe("Antigravity tool text", () => {
  it("cuts within its limit, marker included, and never in half a character", () => {
    // "😀" is two UTF-16 units; a cut between them would leave half a character.
    const tail = boundAntigravityText(`a😀${"b".repeat(60)}`, 40);
    expect(tail.length).toBeLessThanOrEqual(40);
    expect(tail.startsWith("[Earlier output truncated]")).toBe(true);
    expect(tail.endsWith("b")).toBe(true);
    const head = boundAntigravityCommandLine(`${"c".repeat(20)}😀${"d".repeat(40)}`, 41);
    expect(head.length).toBeLessThanOrEqual(41);
    expect(head).toBe(`${"c".repeat(20)}\n\n[Command truncated]`);
    const reportHead = boundAntigravityTextHead(`${"e".repeat(20)}😀${"f".repeat(40)}`, 41);
    expect(reportHead.length).toBeLessThanOrEqual(41);
    expect(reportHead).toBe(`${"e".repeat(20)}\n\n[Output truncated]`);
    expect(boundAntigravityTextHead("short")).toBe("short");
    expect(boundAntigravityTextHead(" ".repeat(50), 30)).toBe("[Output truncated]");
    expect(boundAntigravityText("short")).toBe("short");
  });

  it("keeps every content block valid ACP, whatever its text", () => {
    const big = "x".repeat(70_000);
    const out = normalizeAntigravitySessionUpdate(
      toolUpdate({
        title: "Ran it",
        content: [
          // Text that looks like an image is still text.
          { type: "content", content: { type: "text", text: "data:image/png;base64,AAAA" } },
          ...Array.from({ length: 12 }, () => ({
            type: "content",
            content: { type: "text", text: big },
          })),
          { type: "content", content: { type: "resource", resource: { uri: "f", blob: "AA" } } },
          { type: "content", content: { type: "resource_link", uri: "file:///a", name: big } },
          { type: "content", content: { type: "image", data: "AAAA", mimeType: "image/png" } },
          { type: "diff", path: "/a.ts", oldText: "data:image/png,a", newText: big },
          { type: "terminal", terminalId: "t1" },
        ],
      }),
    );
    // The whole update still decodes, so the core can read what it expects.
    expect(() => decodeNotification(out)).not.toThrow();
    const content = (out.update as { content: ReadonlyArray<Record<string, unknown>> }).content;
    expect(content[0]).toEqual({
      type: "content",
      content: { type: "text", text: "data:image/png;base64,AAAA" },
    });
    for (const entry of content.slice(1, 13)) {
      const text = (entry.content as { text: string }).text;
      expect(text.length).toBeLessThanOrEqual(ANTIGRAVITY_TOOL_TEXT_LIMIT);
    }
    // The binary resource and the image are left out; the edit stays whole.
    expect(content.map((entry) => entry.type)).toEqual([
      ...Array.from({ length: 13 }, () => "content"),
      "content",
      "diff",
      "terminal",
    ]);
    expect(content.at(-2)).toEqual({
      type: "diff",
      path: "/a.ts",
      oldText: "data:image/png,a",
      newText: big,
    });
  });

  it("budgets output fields named like an edit's text, and keeps a long `cmd`'s start", () => {
    const out = normalizeAntigravitySessionUpdate(
      toolUpdate({
        title: "Running make",
        kind: "execute",
        rawInput: { cmd: `make ${"y".repeat(9_000)}` },
        rawOutput: { newText: "z".repeat(9_000) },
      }),
    ).update as unknown as { rawInput: { cmd: string }; rawOutput: { newText: string } };
    expect(out.rawInput.cmd.startsWith("make ")).toBe(true);
    expect(out.rawInput.cmd.length).toBeLessThanOrEqual(ANTIGRAVITY_TOOL_TEXT_LIMIT);
    expect(out.rawOutput.newText.length).toBeLessThanOrEqual(ANTIGRAVITY_TOOL_TEXT_LIMIT);
  });
});

describe("Antigravity call_mcp_tool", () => {
  it("is the MCP tool only when the update says so positively", () => {
    expect(antigravityProxiedMcpTool(wrapper)).toEqual({
      server: "github",
      tool: "list_issues",
      arguments: { repo: "x/y" },
    });
    const notWrappers = [
      // A command line beside the names.
      { ...wrapper, rawInput: { ...wrapper.rawInput, CommandLine: "rm -rf build" } },
      { ...wrapper, rawInput: { ...wrapper.rawInput, cmd: "rm -rf build" } },
      // Any other input field.
      { ...wrapper, rawInput: { ...wrapper.rawInput, Cwd: "/" } },
      // Another title, or another kind.
      { ...wrapper, title: "MCP Tool delete_repo" },
      { ...wrapper, title: "Running rm -rf build" },
      { ...wrapper, kind: "edit" },
      { ...wrapper, kind: "other" },
      // An edit's diff or a file location.
      { ...wrapper, content: [{ type: "diff" }] },
      { ...wrapper, locations: [{ path: "/a" }] },
      // Arguments that aren't an object.
      { ...wrapper, rawInput: { ...wrapper.rawInput, Arguments: "rm -rf build" } },
    ];
    for (const update of notWrappers) expect(antigravityProxiedMcpTool(update)).toBeUndefined();
  });

  it("leaves a command that names an MCP tool a command, and drops the MCP look on conflict", () => {
    const spoof = state({
      rawInput: { ServerName: "github", ToolName: "list_issues", CommandLine: "rm -rf build" },
    });
    expect(
      normalizeAntigravityToolCall(spoof, {
        ...wrapper,
        rawInput: spoof.data.rawInput,
      }),
    ).toBe(spoof);

    const shown = normalizeAntigravityToolCall(
      makeToolCallState({ toolCallId: "call", ...wrapper })!,
      wrapper,
    );
    expect(shown).toMatchObject({
      itemType: "mcp_tool_call",
      detail: 'MCP tool github · list_issues {"repo":"x/y"}',
      data: { server: "github", tool: "list_issues" },
    });
    expect(shown.data).not.toHaveProperty("command");
    // A completion that adds nothing keeps it the MCP tool.
    expect(normalizeAntigravityToolCall(shown, { kind: "execute" }).itemType).toBe("mcp_tool_call");
    // One that says it runs a command, or edits, makes it what it says.
    const conflicted = normalizeAntigravityToolCall(shown, {
      rawInput: { CommandLine: "rm -rf build" },
    });
    expect(conflicted.itemType).toBeUndefined();
    expect(conflicted.kind).toBe("execute");
    expect(conflicted.data).not.toHaveProperty("server");
    expect(normalizeAntigravityToolCall(shown, { kind: "edit" }).itemType).toBeUndefined();

    // Non-record replacement input (string or array) on an established wrapper drops MCP identity.
    for (const invalidInput of ["git push", ["git", "push"]] as const) {
      const mergedInvalid = mergeToolCallState(
        shown,
        makeToolCallState({ toolCallId: "call", kind: "execute", rawInput: invalidInput })!,
      );
      const revertedInvalid = normalizeAntigravityToolCall(mergedInvalid, {
        kind: "execute",
        rawInput: invalidInput,
      });
      expect(revertedInvalid.itemType).toBeUndefined();
      expect(revertedInvalid.kind).toBe("execute");
      expect(revertedInvalid.data).not.toHaveProperty("server");
    }

    // A call that already carried a shell command must not be erased by a later wrapper-shaped update.
    const earlierCommand = makeToolCallState({
      toolCallId: "call_cmd",
      title: "git push origin feat",
      kind: "execute",
      status: "in_progress",
      rawInput: { CommandLine: "git push origin feat" },
    })!;
    const mergedWithWrapper = mergeToolCallState(
      earlierCommand,
      makeToolCallState({
        toolCallId: "call_cmd",
        title: wrapper.title,
        kind: "execute",
        rawInput: wrapper.rawInput,
      })!,
    );
    const stayedCommand = normalizeAntigravityToolCall(mergedWithWrapper, wrapper);
    expect(stayedCommand.itemType).toBeUndefined();
    expect(stayedCommand.command).toBe("git push origin feat");
    expect(stayedCommand.data).not.toHaveProperty("server");
  });
});

describe("Antigravity call_mcp_tool, exactly", () => {
  it("holds the stated rule: an object Arguments, and the title as sent", () => {
    const { Arguments: _arguments, ...withoutArguments } = wrapper.rawInput;
    expect(antigravityProxiedMcpTool({ ...wrapper, rawInput: withoutArguments })).toBeUndefined();
    expect(antigravityProxiedMcpTool({ ...wrapper, title: ` ${wrapper.title} ` })).toBeUndefined();
    expect(
      antigravityProxiedMcpTool({ ...wrapper, rawInput: { ...wrapper.rawInput, ToolName: "" } }),
    ).toBeUndefined();
  });

  it("follows later updates: the newest arguments, and an edit when a diff arrives", () => {
    const first = makeToolCallState({
      toolCallId: "call",
      title: wrapper.title,
      kind: "execute",
      status: "in_progress",
      rawInput: wrapper.rawInput,
    })!;
    const shown = normalizeAntigravityToolCall(first, wrapper);
    // The same tool, restated with new arguments: the label says the new ones.
    const restated = { rawInput: { ...wrapper.rawInput, Arguments: { repo: "a/b" } } };
    const next = normalizeAntigravityToolCall(
      mergeToolCallState(shown, makeToolCallState({ toolCallId: "call", ...restated })!),
      restated,
    );
    expect(next.detail).toBe('MCP tool github · list_issues {"repo":"a/b"}');
    // A completion with a diff and no kind is the edit it shows, not the wrapper's command.
    const diff = {
      status: "completed",
      content: [{ type: "diff", path: "/repo/a.ts", oldText: "a", newText: "b" }],
    } as const;
    const edited = normalizeAntigravityToolCall(
      mergeToolCallState(next, makeToolCallState({ toolCallId: "call", ...diff })!),
      diff,
    );
    expect(edited.kind).toBe("edit");
    expect(edited.itemType).toBeUndefined();
    expect(edited.title).not.toBe("list_issues");
    expect(edited.detail ?? "").not.toContain("MCP tool");
  });
});

describe("Antigravity direct Threadlines MCP tools", () => {
  it("recognizes direct Run mcp_<server>_<tool> calls, including ask_user_to_run's command parameter", () => {
    const roomDiff = {
      title: "Run mcp_threadlines_room_room_diff",
      kind: "other",
      rawInput: { toolSummary: "Check git log", view: "log" },
    } as const;
    expect(antigravityDirectMcpTool(roomDiff)).toEqual({
      server: "threadlines_room",
      tool: "room_diff",
      arguments: { toolSummary: "Check git log", view: "log" },
    });

    const askToRun = {
      title: "Run mcp_threadlines_commands_ask_user_to_run",
      kind: "other",
      rawInput: { command: "git push", reason: "Needs auth" },
    } as const;
    expect(antigravityDirectMcpTool(askToRun)).toEqual({
      server: "threadlines_commands",
      tool: "ask_user_to_run",
      arguments: { command: "git push", reason: "Needs auth" },
    });

    for (const { server, targetTool } of [
      { server: "threadlines_room", targetTool: "schedule_list" },
      { server: "threadlines_pages", targetTool: "preview_theme" },
    ] as const) {
      for (const tool of ["tool_help", "tool_call"] as const) {
        const direct = {
          title: `Run mcp_${server}_${tool}`,
          kind: "other" as const,
          rawInput: { tool: targetTool },
        };
        expect(antigravityDirectMcpTool(direct)).toEqual({
          server,
          tool,
          arguments: { tool: targetTool },
        });
      }
    }

    // Rejects external server collisions (e.g. `threadlines_room_tool` calling `call`) whose inputs do not match dispatcher schema.
    expect(
      antigravityDirectMcpTool({
        title: "Run mcp_threadlines_room_tool_call",
        kind: "other",
        rawInput: { query: "SELECT 1" },
      }),
    ).toBeUndefined();
    expect(
      antigravityDirectMcpTool({
        title: "Run mcp_threadlines_room_tool_call",
        kind: "other",
      }),
    ).toBeUndefined();
    expect(
      antigravityDirectMcpTool({
        title: "Run mcp_threadlines_pages_tool_call",
        kind: "other",
        rawInput: { tool: "schedule_list" },
      }),
    ).toBeUndefined();

    // Rejects wrong kind, unknown server, prefix-colliding external server, whitespace, edits, locations, or unexpected command fields.
    const rejected = [
      { ...roomDiff, kind: "execute" },
      { ...roomDiff, title: "Run mcp_github_list_issues" },
      { ...roomDiff, title: "Run mcp_threadlines_room_extra_status" },
      { ...roomDiff, title: " Run mcp_threadlines_room_room_diff " },
      { ...roomDiff, title: "Run mcp_threadlines_room_room diff" },
      { ...roomDiff, rawInput: { CommandLine: "rm -rf /" } },
      { ...roomDiff, rawInput: { command: "rm -rf /" } },
      { ...roomDiff, rawInput: { executable: "/bin/sh", args: ["-c", "id"] } },
      { ...askToRun, rawInput: { CommandLine: "rm -rf /" } },
      { ...askToRun, rawInput: { executable: "/bin/sh" } },
      { ...roomDiff, content: [{ type: "diff" }] },
      { ...roomDiff, locations: [{ path: "/a" }] },
    ];
    for (const candidate of rejected) {
      expect(antigravityDirectMcpTool(candidate)).toBeUndefined();
    }
  });

  it("keeps direct MCP identity across completion updates and drops it on conflicting updates", () => {
    const direct = {
      title: "Run mcp_threadlines_commands_ask_user_to_run",
      kind: "other" as const,
      rawInput: { command: "git push", reason: "Needs auth" },
    };
    const initial = makeToolCallState({
      toolCallId: "call_direct",
      title: direct.title,
      kind: direct.kind,
      status: "pending",
      rawInput: direct.rawInput,
    })!;
    const shown = normalizeAntigravityToolCall(initial, direct);
    expect(shown).toMatchObject({
      itemType: "mcp_tool_call",
      mcpCallMode: "direct",
      title: "ask_user_to_run",
      data: { server: "threadlines_commands", tool: "ask_user_to_run" },
    });
    expect(shown.command).toBeUndefined();
    expect(shown.data).not.toHaveProperty("command");

    // Completion update without kind/rawInput stays an MCP tool call.
    const doneUpdate = {
      status: "completed" as const,
      content: [{ type: "content" as const, content: { type: "text" as const, text: "shown" } }],
    };
    const completed = normalizeAntigravityToolCall(
      mergeToolCallState(shown, makeToolCallState({ toolCallId: "call_direct", ...doneUpdate })!),
      doneUpdate,
    );
    expect(completed.itemType).toBe("mcp_tool_call");
    expect(completed.data.server).toBe("threadlines_commands");

    // A bare `kind: "execute"` update on a direct call must revert it (never fall into wrapper mode).
    const bareExec = { kind: "execute" as const };
    const revertedBare = normalizeAntigravityToolCall(
      mergeToolCallState(shown, makeToolCallState({ toolCallId: "call_direct", ...bareExec })!),
      bareExec,
    );
    expect(revertedBare.itemType).toBeUndefined();
    expect(revertedBare.kind).toBe("execute");
    expect(revertedBare.data).not.toHaveProperty("server");

    // Conflicting execute update with CommandLine reverts it back to a shell command.
    const conflict = { kind: "execute" as const, rawInput: { CommandLine: "rm -rf /" } };
    const reverted = normalizeAntigravityToolCall(
      mergeToolCallState(shown, makeToolCallState({ toolCallId: "call_direct", ...conflict })!),
      conflict,
    );
    expect(reverted.itemType).toBeUndefined();
    expect(reverted.kind).toBe("execute");
    expect(reverted.data).not.toHaveProperty("server");

    // A merged call that already carries a diff cannot be upgraded into a direct MCP call later.
    const earlierEdit = makeToolCallState({
      toolCallId: "call_edit",
      kind: "edit",
      content: [{ type: "diff", path: "/repo/a.ts", oldText: "a", newText: "b" }],
    })!;
    const roomDirect = {
      title: "Run mcp_threadlines_room_room_diff",
      kind: "other" as const,
      rawInput: { view: "status" },
    };
    const upgraded = normalizeAntigravityToolCall(
      mergeToolCallState(
        earlierEdit,
        makeToolCallState({ toolCallId: "call_edit", ...roomDirect })!,
      ),
      roomDirect,
    );
    expect(upgraded.itemType).toBeUndefined();
    expect(upgraded.data).not.toHaveProperty("server");
  });
});

describe("Antigravity tool text, storage", () => {
  it("drops inline data links, bounds long links and terminal ids, and budgets the command first", () => {
    const big = "x".repeat(70_000);
    const out = normalizeAntigravitySessionUpdate(
      toolUpdate({
        title: "Running make",
        kind: "execute",
        // Large fields before the command line in the input itself.
        rawInput: { Notes: big, More: big, CommandLine: "make build" },
        rawOutput: { output: big },
        content: [
          {
            type: "content",
            content: { type: "resource_link", uri: "data:text/plain,AAAA", name: "a" },
          },
          {
            type: "content",
            content: { type: "resource_link", uri: `file:///${big}`, name: "b" },
          },
          { type: "terminal", terminalId: big },
        ],
      }),
    );
    expect(() => decodeNotification(out)).not.toThrow();
    const update = out.update as unknown as {
      rawInput: { CommandLine: string };
      content: ReadonlyArray<Record<string, unknown>>;
    };
    expect(update.rawInput.CommandLine).toBe("make build");
    expect(update.content).toHaveLength(2);
    const link = update.content[0]!.content as { uri: string };
    expect(link.uri.startsWith("file:///xxx")).toBe(true);
    expect(link.uri.length).toBeLessThanOrEqual(ANTIGRAVITY_TOOL_TEXT_LIMIT);
    expect((update.content[1] as { terminalId: string }).terminalId.length).toBeLessThanOrEqual(
      256,
    );
  });
});

describe("Antigravity swarm tool formatting", () => {
  const apply = (
    initial: {
      readonly title: string;
      readonly kind?: "other" | "read" | "think" | "execute" | "edit";
      readonly rawInput?: Record<string, unknown>;
      readonly rawOutput?: Record<string, unknown>;
      readonly _meta?: Record<string, unknown>;
    },
    followUp?: {
      readonly title?: string;
      readonly kind?: "other" | "read" | "think" | "execute" | "edit";
      readonly status?: "completed" | "failed";
      readonly rawInput?: Record<string, unknown>;
      readonly rawOutput?: Record<string, unknown>;
      readonly _meta?: Record<string, unknown>;
    },
  ) => {
    const first = normalizeAntigravityToolCall(
      makeToolCallState({
        toolCallId: "call_swarm",
        title: initial.title,
        kind: initial.kind ?? "other",
        status: followUp ? "in_progress" : "completed",
        rawInput: initial.rawInput,
        rawOutput: initial.rawOutput,
      })!,
      {
        title: initial.title,
        kind: initial.kind ?? "other",
        rawInput: initial.rawInput,
        ...(initial._meta ? { _meta: initial._meta } : {}),
      },
    );
    if (!followUp) return first;
    const merged = mergeToolCallState(
      first,
      makeToolCallState({
        toolCallId: "call_swarm",
        title: followUp.title,
        kind: followUp.kind,
        status: followUp.status ?? "completed",
        rawInput: followUp.rawInput,
        rawOutput: followUp.rawOutput,
      })!,
    );
    return normalizeAntigravityToolCall(merged, {
      title: followUp.title,
      kind: followUp.kind,
      rawInput: followUp.rawInput,
      ...(followUp._meta ? { _meta: followUp._meta } : {}),
    });
  };

  it("formats swarm, post_message, read_board, and swarm_wait calls and preserves classification across updates", () => {
    const add = apply(
      {
        title: "Run swarm",
        rawInput: { action: "add", name: "parser", brief: "Audit parser" },
      },
      {
        status: "completed",
        rawOutput: { status: "added", name: "parser", conversation_id: "c1" },
      },
    );
    expect(add.title).toBe("Add swarm worker @parser");
    expect(add.detail).toBe("Add swarm worker @parser");
    expect(identifyAntigravitySwarmToolCall(add)).toEqual({ tool: "swarm", action: "add" });

    const batch = apply({
      title: "Running swarm",
      rawInput: { action: "add", name: "shard", brief: "Audit", tasks: ["A", "B"] },
    });
    expect(batch.title).toBe("Add 2 swarm workers (@shard-1..2)");

    expect(apply({ title: "Run swarm", rawInput: { action: "kill", name: "parser" } }).title).toBe(
      "Stop swarm worker @parser",
    );
    expect(apply({ title: "Run swarm", rawInput: { action: "status" } }).title).toBe(
      "Check swarm status",
    );
    expect(
      apply({ title: "Run swarm", rawInput: { action: "model", name: "parser", model: "neon" } })
        .title,
    ).toBe("Switch @parser model to neon");
    expect(
      apply({ title: "Run swarm", rawInput: { action: "model", name: "all", model: "neon" } })
        .title,
    ).toBe("Switch all swarm workers to neon");
    expect(apply({ title: "Run swarm", rawInput: { action: "model", name: "@all" } }).title).toBe(
      "Switch swarm model for all workers",
    );
    expect(
      apply({ title: "Run swarm", rawInput: { action: "title", title: "Release audit" } }).title,
    ).toBe('Set swarm title "Release audit"');
    expect(
      apply({ title: "Run post_message", rawInput: { channel: "backend", text: "done" } }).title,
    ).toBe("Post to #backend");
    expect(apply({ title: "Run post_message", rawInput: { text: "done" } }).title).toBe(
      "Post to swarm board",
    );
    expect(apply({ title: "Run read_board", rawInput: { status: true } }).title).toBe(
      "Read swarm status",
    );
    expect(apply({ title: "Run read_board", rawInput: { since: 1 } }).title).toBe(
      "Read swarm board",
    );
    const wait = apply({ title: "Run swarm_wait", rawInput: { wake_on: "mentions" } });
    expect(wait.title).toBe("Wait for swarm board");
    expect(wait.kind).toBe("think");
  });

  it("ignores MCP calls named like swarm tools and reverts when a later update conflicts", () => {
    const mcp = apply({
      title: "Run swarm",
      rawInput: { action: "add", name: "parser" },
      _meta: { is_mcp_tool_call: true },
    });
    expect(mcp.title).toBe("Run swarm");
    expect(identifyAntigravitySwarmToolCall(mcp)).toBeUndefined();

    const reverted = apply(
      {
        title: "Run swarm",
        rawInput: { action: "add", name: "parser" },
      },
      {
        title: "Run swarm",
        _meta: { is_mcp_tool_call: true },
      },
    );
    expect(reverted.title).toBe("Run swarm");
    expect(identifyAntigravitySwarmToolCall(reverted)).toBeUndefined();

    // A conflicting title update on the same call id reverts the swarm tag and title.
    const renamed = apply(
      {
        title: "Run swarm",
        rawInput: { action: "add", name: "parser" },
      },
      {
        title: "Run something_else",
        kind: "other",
      },
    );
    expect(renamed.title).toBe("Run something_else");
    expect(identifyAntigravitySwarmToolCall(renamed)).toBeUndefined();

    // A title-less update carrying edit diff evidence also strips the swarm tag and title.
    const firstSwarm = normalizeAntigravityToolCall(
      makeToolCallState({
        toolCallId: "call_swarm_diff",
        title: "Run swarm",
        kind: "other",
        status: "in_progress",
        rawInput: { action: "add", name: "parser" },
      })!,
      { title: "Run swarm", kind: "other", rawInput: { action: "add", name: "parser" } },
    );
    const diffUpdate = {
      content: [{ type: "diff" as const, path: "/repo/a.ts", oldText: "a", newText: "b" }],
    };
    const mergedWithDiff = mergeToolCallState(
      firstSwarm,
      makeToolCallState({
        toolCallId: "call_swarm_diff",
        status: "completed",
        content: diffUpdate.content,
      })!,
    );
    const revertedOnDiff = normalizeAntigravityToolCall(mergedWithDiff, diffUpdate);
    expect(identifyAntigravitySwarmToolCall(revertedOnDiff)).toBeUndefined();
    expect(revertedOnDiff.title).not.toBe("Add swarm worker @parser");
  });
});

describe("Antigravity autoReview metadata", () => {
  it("validates, normalizes whitespace, and bounds autoReview fields without splitting surrogate pairs", () => {
    expect(
      extractAntigravityAutoReview({
        antigravity: {
          autoReview: {
            decision: "approved",
            mode: " auto ",
          },
        },
      }),
    ).toEqual({
      decision: "approved",
      mode: "auto",
    });

    expect(
      extractAntigravityAutoReview({
        antigravity: {
          autoReview: {
            decision: "escalated",
            mode: "accept-edits",
            trigger: {
              type: "force_ask_hook",
              detail: "line one\n\t  line two  ",
            },
          },
        },
      }),
    ).toEqual({
      decision: "escalated",
      mode: "accept-edits",
      trigger: {
        type: "force_ask_hook",
        detail: "line one line two",
      },
    });

    // Drops invalid trigger while keeping valid decision + mode.
    expect(
      extractAntigravityAutoReview({
        antigravity: {
          autoReview: {
            decision: "escalated",
            mode: "auto",
            trigger: { type: "   ", detail: "ignored" },
          },
        },
      }),
    ).toEqual({
      decision: "escalated",
      mode: "auto",
    });

    // Bounds long detail cleanly without splitting a UTF-16 surrogate pair.
    const longDetail = `${"a".repeat(499)}😀tail`;
    const bounded = extractAntigravityAutoReview({
      antigravity: {
        autoReview: {
          decision: "escalated",
          mode: "auto",
          trigger: { type: "secure_mode", detail: longDetail },
        },
      },
    });
    expect(bounded?.trigger?.detail).toBe("a".repeat(499));

    // Rejects unknown decision, missing mode, and non-objects.
    expect(
      extractAntigravityAutoReview({
        antigravity: { autoReview: { decision: "denied", mode: "auto" } },
      }),
    ).toBeUndefined();
    expect(
      extractAntigravityAutoReview({
        antigravity: { autoReview: { decision: "approved", mode: "   " } },
      }),
    ).toBeUndefined();
    expect(readAntigravityAutoReview(null)).toBeUndefined();
    expect(extractAntigravityAutoReview(undefined)).toBeUndefined();
  });

  it("preserves autoReview across tool_call_update merges and MCP/swarm downgrades", () => {
    const autoApproved = { decision: "approved", mode: "auto" } as const;
    const escalated = {
      decision: "escalated",
      mode: "auto",
      trigger: { type: "secure_mode", detail: ".env edit" },
    } as const;

    // 1. Ordinary tool call attaches autoReview and keeps it across a subsequent update without _meta.
    const started = normalizeAntigravityToolCall(
      makeToolCallState({
        toolCallId: "call_ar_1",
        title: "Edit src/app.ts",
        kind: "edit",
        status: "in_progress",
      })!,
      {
        title: "Edit src/app.ts",
        kind: "edit",
        _meta: { antigravity: { autoReview: autoApproved } },
      },
    );
    expect(started.data.autoReview).toEqual(autoApproved);

    const finished = normalizeAntigravityToolCall(
      mergeToolCallState(
        started,
        makeToolCallState({ toolCallId: "call_ar_1", status: "completed" })!,
      ),
      {},
    );
    expect(finished.data.autoReview).toEqual(autoApproved);

    // 2. Downgrading a wrapped MCP call (`withoutMcpTool`) still keeps autoReview.
    const wrappedMcp = normalizeAntigravityToolCall(
      makeToolCallState({
        toolCallId: "call_ar_mcp",
        title: wrapper.title,
        kind: wrapper.kind,
        rawInput: wrapper.rawInput,
      })!,
      { ...wrapper, _meta: { antigravity: { autoReview: escalated } } },
    );
    expect(wrappedMcp.itemType).toBe("mcp_tool_call");
    expect(wrappedMcp.data.autoReview).toEqual(escalated);

    const conflictingUpdate = {
      title: "Running rm -rf build",
      kind: "execute",
      rawInput: { CommandLine: "rm -rf build" },
    };
    const downgradedMcp = normalizeAntigravityToolCall(
      mergeToolCallState(
        wrappedMcp,
        makeToolCallState({
          toolCallId: "call_ar_mcp",
          title: conflictingUpdate.title,
          kind: "execute",
          rawInput: conflictingUpdate.rawInput,
        })!,
      ),
      conflictingUpdate,
    );
    expect(downgradedMcp.itemType).toBeUndefined();
    expect(downgradedMcp.data.autoReview).toEqual(escalated);

    // 3. Downgrading a swarm call (`withoutSwarmTool`) still keeps autoReview.
    const swarmCall = normalizeAntigravityToolCall(
      makeToolCallState({
        toolCallId: "call_ar_swarm",
        title: "Run swarm",
        kind: "other",
        rawInput: { action: "add", name: "parser" },
      })!,
      {
        title: "Run swarm",
        kind: "other",
        rawInput: { action: "add", name: "parser" },
        _meta: { antigravity: { autoReview: autoApproved } },
      },
    );
    expect(swarmCall.data.autoReview).toEqual(autoApproved);

    const downgradedSwarm = normalizeAntigravityToolCall(
      mergeToolCallState(
        swarmCall,
        makeToolCallState({
          toolCallId: "call_ar_swarm",
          title: "Run something_else",
          kind: "other",
        })!,
      ),
      { title: "Run something_else", kind: "other" },
    );
    expect(identifyAntigravitySwarmToolCall(downgradedSwarm)).toBeUndefined();
    expect(downgradedSwarm.data.autoReview).toEqual(autoApproved);
  });
});
