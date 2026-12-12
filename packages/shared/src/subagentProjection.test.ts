import { describe, expect, it } from "vite-plus/test";
import {
  EventId,
  ProviderDriverKind,
  TurnId,
  type OrchestrationThreadActivity,
} from "@threadlines/contracts";

import {
  activityMayAffectSubagents,
  keepKnownSubagentProviders,
  projectSubagentActivity,
} from "./subagentProjection.ts";

const TURN_ID = TurnId.make("11111111-1111-4111-8111-111111111111");
const RESUME_TURN_ID = TurnId.make("22222222-2222-4222-8222-222222222222");
const SPAWN_TOOL_USE_ID = "toolu_01GSFNVFM8ppotb3KXjK3ASy";

function activity(input: {
  id: string;
  kind: string;
  payload: unknown;
  turnId?: TurnId | null;
  createdAt?: string;
}): OrchestrationThreadActivity {
  return {
    id: EventId.make(input.id),
    tone: "tool",
    kind: input.kind,
    summary: "Subagent task",
    payload: input.payload,
    turnId: input.turnId ?? null,
    createdAt: input.createdAt ?? "2026-08-15T00:00:00.000Z",
  };
}

/** The shape ClaudeAdapter projects for an Agent/Task tool call: itemType +
 *  toolName/input under data, no nested `data.item`. */
function claudeSpawnActivity(input: {
  id: string;
  kind: string;
  status: string;
  turnId?: TurnId | null;
  data?: Record<string, unknown>;
  createdAt?: string;
}): OrchestrationThreadActivity {
  return activity({
    id: input.id,
    kind: input.kind,
    turnId: input.turnId ?? null,
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    payload: {
      itemType: "collab_agent_tool_call",
      toolCallId: SPAWN_TOOL_USE_ID,
      status: input.status,
      title: "Subagent task",
      detail: "claude: Fix missing-worktree bug trio",
      data: {
        toolName: "Agent",
        input: {
          description: "Fix missing-worktree bug trio",
          subagent_type: "claude",
          model: "opus",
        },
        ...input.data,
      },
    },
  });
}

/** The completion the adapter synthesizes from a `<task-notification>` for an
 *  agent it holds no spawn for: keyed by the call it knows the agent by, with
 *  the notification's task id and the agent's final text under `data`. */
function notificationReceipt(input: {
  id: string;
  toolCallId: string;
  taskId: string;
  text: string;
  createdAt?: string;
}): OrchestrationThreadActivity {
  return activity({
    id: input.id,
    kind: "tool.completed",
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    payload: {
      itemType: "collab_agent_tool_call",
      toolCallId: input.toolCallId,
      status: "completed",
      title: "Subagent task",
      detail: 'Agent "Fix missing-worktree bug trio" finished',
      data: {
        toolName: "Agent",
        input: {},
        result: {
          type: "tool_result",
          tool_use_id: input.toolCallId,
          content: [{ type: "text", text: input.text }],
        },
        taskNotification: { taskId: input.taskId, status: "completed" },
      },
    },
  });
}

describe("projectSubagentActivity", () => {
  it("creates a roster row from a Claude Agent tool call", () => {
    const roster = projectSubagentActivity(
      [],
      claudeSpawnActivity({
        id: "a1",
        kind: "tool.started",
        status: "inProgress",
        turnId: TURN_ID,
      }),
    );

    expect(roster).toHaveLength(1);
    const agent = roster[0];
    expect(agent?.id).toBe(SPAWN_TOOL_USE_ID);
    expect(agent?.spawnCallId).toBe(SPAWN_TOOL_USE_ID);
    expect(agent?.turnId).toBe(TURN_ID);
    expect(agent?.role).toBe("claude");
    expect(agent?.objective).toBe("Fix missing-worktree bug trio");
    expect(agent?.requestedModel).toBe("opus");
    expect(agent?.status).toBe("running");
  });

  it("records whether the provider runs the agent in the background, and a later move", () => {
    const spawned = projectSubagentActivity(
      [],
      claudeSpawnActivity({
        id: "a1",
        kind: "tool.started",
        status: "inProgress",
        turnId: TURN_ID,
      }),
    );
    // Unknown until the provider says: the flag stays absent, not false.
    expect(spawned[0]?.isBackgrounded).toBeUndefined();

    const foreground = projectSubagentActivity(
      spawned,
      activity({
        id: "m1",
        kind: "subagent.metadata",
        payload: { callId: SPAWN_TOOL_USE_ID, treeDepth: 1, isBackgrounded: false },
      }),
    );
    expect(foreground[0]?.isBackgrounded).toBe(false);
    expect(foreground[0]?.treeDepth).toBe(1);

    const moved = projectSubagentActivity(
      foreground,
      activity({
        id: "m2",
        kind: "subagent.metadata",
        payload: { callId: SPAWN_TOOL_USE_ID, isBackgrounded: true },
      }),
    );
    expect(moved[0]?.isBackgrounded).toBe(true);
    expect(moved[0]?.treeDepth).toBe(1);
  });

  it("keeps the spawn turn when later live-text updates arrive without a turn", () => {
    const spawned = projectSubagentActivity(
      [],
      claudeSpawnActivity({
        id: "a1",
        kind: "tool.started",
        status: "inProgress",
        turnId: TURN_ID,
      }),
    );
    const updated = projectSubagentActivity(
      spawned,
      claudeSpawnActivity({
        id: "a2",
        kind: "tool.updated",
        status: "inProgress",
        turnId: null,
        data: { subagentLiveText: "Now writing the shared server-side module." },
        createdAt: "2026-08-15T00:01:00.000Z",
      }),
    );

    expect(updated).toHaveLength(1);
    expect(updated[0]?.turnId).toBe(TURN_ID);
    expect(updated[0]?.status).toBe("running");
  });

  it("treats a background launch acknowledgment as still running", () => {
    const roster = projectSubagentActivity(
      [],
      claudeSpawnActivity({
        id: "a1",
        kind: "tool.completed",
        status: "completed",
        turnId: TURN_ID,
        data: {
          result: `Async agent launched successfully. agentId: agent-a46aeb71`,
        },
      }),
    );

    expect(roster).toHaveLength(1);
    expect(roster[0]?.status).toBe("running");
    expect(roster[0]?.resultBody).toBeNull();
  });

  it("settles a known agent from task.completed and ignores unknown tasks", () => {
    const spawned = projectSubagentActivity(
      [],
      claudeSpawnActivity({
        id: "a1",
        kind: "tool.started",
        status: "inProgress",
        turnId: TURN_ID,
      }),
    );

    const settled = projectSubagentActivity(
      spawned,
      activity({
        id: "a2",
        kind: "task.completed",
        payload: { taskId: "a46aeb71b8e19f84b", status: "completed", toolUseId: SPAWN_TOOL_USE_ID },
        createdAt: "2026-08-15T00:05:00.000Z",
      }),
    );
    expect(settled).toHaveLength(1);
    expect(settled[0]?.status).toBe("completed");
    // Claude names the agent's transcript after its task id; the completion is
    // the last chance to learn the link.
    expect(settled[0]?.transcriptAgentId).toBe("a46aeb71b8e19f84b");

    // A background bash task's completion links to no roster row and must not
    // invent one.
    const unchanged = projectSubagentActivity(
      settled,
      activity({
        id: "a3",
        kind: "task.completed",
        payload: { taskId: "bash-1", status: "completed", toolUseId: "toolu_bash" },
      }),
    );
    expect(unchanged).toHaveLength(1);
  });

  it("links the transcript task id from task progress without inventing rows", () => {
    const spawned = projectSubagentActivity(
      [],
      claudeSpawnActivity({
        id: "a1",
        kind: "tool.started",
        status: "inProgress",
        turnId: TURN_ID,
      }),
    );

    const linked = projectSubagentActivity(
      spawned,
      activity({
        id: "a2",
        kind: "task.progress",
        payload: {
          taskId: "a46aeb71b8e19f84b",
          detail: "Running List provider dirs",
          toolUseId: SPAWN_TOOL_USE_ID,
          subagentType: "claude",
        },
      }),
    );
    expect(linked).toHaveLength(1);
    expect(linked[0]?.transcriptAgentId).toBe("a46aeb71b8e19f84b");
    expect(linked[0]?.status).toBe("running");

    // A background bash task's progress names no known agent and must not
    // create one.
    const unchanged = projectSubagentActivity(
      linked,
      activity({
        id: "a3",
        kind: "task.progress",
        payload: { taskId: "bash-1", detail: "Running dev server", toolUseId: "toolu_bash" },
      }),
    );
    expect(unchanged).toHaveLength(1);
  });

  it("re-opens a settled agent whose task starts again under the resuming call", () => {
    const spawned = projectSubagentActivity(
      [],
      claudeSpawnActivity({
        id: "a1",
        kind: "tool.started",
        status: "inProgress",
        turnId: TURN_ID,
      }),
    );
    const settled = projectSubagentActivity(
      spawned,
      activity({
        id: "a2",
        kind: "task.completed",
        payload: { taskId: "a34bb18edee269135", status: "completed", toolUseId: SPAWN_TOOL_USE_ID },
        createdAt: "2026-08-15T00:05:00.000Z",
      }),
    );
    expect(settled[0]?.status).toBe("completed");

    // Progress from the run that just ended, delivered late or a second time,
    // is not a new run.
    const replayed = projectSubagentActivity(
      settled,
      activity({
        id: "a2-progress",
        kind: "task.progress",
        turnId: RESUME_TURN_ID,
        createdAt: "2026-08-15T00:04:00.000Z",
        payload: { taskId: "a34bb18edee269135", toolUseId: SPAWN_TOOL_USE_ID },
      }),
    );
    expect(replayed).toBe(settled);

    // The model sent the agent another message: same task, but reported under
    // the call that resumed it and inside the turn that sent it.
    const resumed = projectSubagentActivity(
      settled,
      activity({
        id: "a3",
        kind: "task.started",
        turnId: RESUME_TURN_ID,
        createdAt: "2026-08-15T00:10:00.000Z",
        payload: {
          taskId: "a34bb18edee269135",
          toolUseId: "toolu_01WaB14B6ivDH4qPhA5QhpDx",
          taskType: "local_agent",
          subagentType: "claude",
          description: "Fix missing-worktree bug trio",
        },
      }),
    );
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.status).toBe("running");
    expect(resumed[0]?.turnId).toBe(RESUME_TURN_ID);
    expect(resumed[0]?.spawnCallId).toBe(SPAWN_TOOL_USE_ID);

    // A background command starting under an unknown tool call is not an agent
    // and gets no row of its own.
    const unchanged = projectSubagentActivity(
      resumed,
      activity({
        id: "a4",
        kind: "task.started",
        payload: { taskId: "bash-1", toolUseId: "toolu_bash", taskType: "local_bash" },
      }),
    );
    expect(unchanged).toHaveLength(1);

    const finished = projectSubagentActivity(
      resumed,
      activity({
        id: "a5",
        kind: "task.completed",
        createdAt: "2026-08-15T00:20:00.000Z",
        payload: {
          taskId: "a34bb18edee269135",
          status: "completed",
          toolUseId: "toolu_01WaB14B6ivDH4qPhA5QhpDx",
        },
      }),
    );
    expect(finished).toHaveLength(1);
    expect(finished[0]?.status).toBe("completed");
  });

  it("keeps a settled agent settled, and still resumable, when its last message lands late", () => {
    const taskId = "a12bbf4fee5d91d9c";
    const lateMessage = (id: string, createdAt: string) =>
      claudeSpawnActivity({
        id,
        kind: "tool.updated",
        status: "inProgress",
        createdAt,
        data: { subagentLiveText: "You've hit your weekly limit", subagentModel: "<synthetic>" },
      });
    let roster = projectSubagentActivity(
      [],
      claudeSpawnActivity({
        id: "a1",
        kind: "tool.started",
        status: "inProgress",
        turnId: TURN_ID,
      }),
    );
    for (const next of [
      activity({
        id: "a2",
        kind: "task.started",
        createdAt: "2026-08-15T00:00:01.000Z",
        payload: { taskId, toolUseId: SPAWN_TOOL_USE_ID, taskType: "local_agent" },
      }),
      lateMessage("a3", "2026-08-15T00:05:00.000Z"),
      activity({
        id: "a4",
        kind: "task.completed",
        createdAt: "2026-08-15T00:05:00.010Z",
        payload: { taskId, status: "failed", toolUseId: SPAWN_TOOL_USE_ID },
      }),
      // The CLI forwards the agent's last message again after the task failed.
      lateMessage("a5", "2026-08-15T00:05:10.000Z"),
    ]) {
      roster = projectSubagentActivity(roster, next);
    }
    expect(roster[0]?.status).toBe("failed");
    expect(roster[0]?.transcriptAgentId).toBe(taskId);
    // The CLI wrote that message itself; its placeholder is no model.
    expect(roster[0]?.resolvedModel).toBeNull();

    // Resumed under another call, the task id is all that names the agent.
    const resumed = projectSubagentActivity(
      roster,
      activity({
        id: "a6",
        kind: "task.started",
        turnId: RESUME_TURN_ID,
        createdAt: "2026-08-15T00:10:00.000Z",
        payload: { taskId, toolUseId: "toolu_01PNYsWHdC5EomunSJNzszXS", taskType: "local_agent" },
      }),
    );
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.status).toBe("running");
    expect(resumed[0]?.turnId).toBe(RESUME_TURN_ID);
  });

  it("projects a failed Claude agent as failed, not running", () => {
    const roster = projectSubagentActivity(
      [],
      claudeSpawnActivity({
        id: "a1",
        kind: "tool.completed",
        status: "failed",
        turnId: TURN_ID,
      }),
    );

    expect(roster).toHaveLength(1);
    expect(roster[0]?.status).toBe("failed");
  });

  it("settles from a restart-synthesized completion that carries only the task id", () => {
    const spawned = projectSubagentActivity(
      [],
      claudeSpawnActivity({
        id: "a1",
        kind: "tool.started",
        status: "inProgress",
        turnId: TURN_ID,
      }),
    );
    const linked = projectSubagentActivity(
      spawned,
      activity({
        id: "a2",
        kind: "task.progress",
        payload: {
          taskId: "a46aeb71b8e19f84b",
          detail: "Running tests",
          toolUseId: SPAWN_TOOL_USE_ID,
          subagentType: "claude",
        },
      }),
    );

    const settled = projectSubagentActivity(
      linked,
      activity({
        id: "a3",
        kind: "task.completed",
        payload: { taskId: "a46aeb71b8e19f84b", status: "stopped" },
        createdAt: "2026-08-15T00:06:00.000Z",
      }),
    );
    expect(settled).toHaveLength(1);
    expect(settled[0]?.status).toBe("interrupted");
  });

  it("coalesces a pending spawn with an id-keyed row instead of duplicating", () => {
    const codexItem = (item: Record<string, unknown>): OrchestrationThreadActivity =>
      activity({
        id: `codex-${String(item.id)}-${String(item.status)}`,
        kind: "tool.updated",
        turnId: TURN_ID,
        payload: { itemType: "collab_agent_tool_call", data: { item } },
      });

    // Spawn starts before the provider names the agent: a pending placeholder.
    const pending = projectSubagentActivity(
      [],
      codexItem({ id: "call-1", tool: "spawnAgent", status: "inProgress", prompt: "Review" }),
    );
    expect(pending).toHaveLength(1);
    expect(pending[0]?.id).toBe("pending:call-1");

    // A parent waiting for multiple ids proves none of these agents started.
    const emptyWait = projectSubagentActivity(
      pending,
      codexItem({
        id: "call-poll",
        tool: "wait",
        status: "inProgress",
        receiverThreadIds: ["agent-x", "unrelated"],
        agentsStates: {},
      }),
    );
    expect(emptyWait).toBe(pending);

    // An actual state for one of the ids can arrive before spawn completion.
    const revealed = projectSubagentActivity(
      emptyWait,
      codexItem({
        id: "call-2",
        tool: "wait",
        status: "inProgress",
        receiverThreadIds: ["agent-x", "unrelated"],
        agentsStates: { "agent-x": { status: "pendingInit" } },
      }),
    );
    expect(revealed).toHaveLength(2);
    expect(revealed.find((row) => row.id === "agent-x")?.status).toBe("starting");

    // The spawn completion carries both keys. The two rows are the same agent;
    // leaving both behind would violate the roster table's unique constraints.
    const settled = projectSubagentActivity(
      revealed,
      codexItem({
        id: "call-1",
        tool: "spawnAgent",
        status: "completed",
        agentThreadId: "agent-x",
      }),
    );
    expect(settled).toHaveLength(1);
    expect(settled[0]?.agentThreadId).toBe("agent-x");
    expect(settled[0]?.spawnCallId).toBe("call-1");
    expect(settled[0]?.objective).toBe("Review");
  });

  it("ignores a flag-only metadata patch that names no known agent", () => {
    const spawned = projectSubagentActivity(
      [],
      claudeSpawnActivity({
        id: "a1",
        kind: "tool.started",
        status: "inProgress",
        turnId: TURN_ID,
      }),
    );

    // A shell command the harness moved to the background reports the same
    // flag under its own tool call. It is not an agent and gets no row.
    const afterCommand = projectSubagentActivity(
      spawned,
      activity({
        id: "a2",
        kind: "subagent.metadata",
        payload: { callId: "toolu_bash_background", isBackgrounded: true },
      }),
    );
    expect(afterCommand).toHaveLength(1);

    // A resumed agent restates its depth and background flags under the call
    // that resumed it. Still one agent, and nothing to key a second row by.
    const afterResumeFlags = projectSubagentActivity(
      afterCommand,
      activity({
        id: "a3",
        kind: "subagent.metadata",
        turnId: RESUME_TURN_ID,
        payload: { callId: "toolu_01SendMessageResume", treeDepth: 1, isBackgrounded: true },
      }),
    );
    expect(afterResumeFlags).toHaveLength(1);

    // The same flags addressed to the spawn still land on its row.
    const flagged = projectSubagentActivity(
      afterResumeFlags,
      activity({
        id: "a4",
        kind: "subagent.metadata",
        payload: { callId: SPAWN_TOOL_USE_ID, isBackgrounded: true },
      }),
    );
    expect(flagged).toHaveLength(1);
    expect(flagged[0]?.isBackgrounded).toBe(true);
    expect(flagged[0]?.status).toBe("running");
  });

  it("files a resumed agent's replayed report on its row by task id", () => {
    const spawned = projectSubagentActivity(
      [],
      claudeSpawnActivity({
        id: "a1",
        kind: "tool.started",
        status: "inProgress",
        turnId: TURN_ID,
      }),
    );
    const linked = projectSubagentActivity(
      spawned,
      activity({
        id: "a2",
        kind: "task.started",
        turnId: TURN_ID,
        payload: {
          taskId: "a53e9dad4acb0ffce",
          toolUseId: SPAWN_TOOL_USE_ID,
          taskType: "local_agent",
          subagentType: "claude",
        },
      }),
    );

    // After a restart the adapter holds no spawn for the agent and files its
    // final report as a completion of the call that resumed it.
    const reported = projectSubagentActivity(
      linked,
      notificationReceipt({
        id: "a3",
        toolCallId: "toolu_01SendMessageResume",
        taskId: "a53e9dad4acb0ffce",
        text: "## Report\n\nStep 4a done.",
        createdAt: "2026-08-15T00:10:00.000Z",
      }),
    );
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({
      spawnCallId: SPAWN_TOOL_USE_ID,
      status: "completed",
      resultBody: "## Report\n\nStep 4a done.",
      objective: "Fix missing-worktree bug trio",
    });

    // A report naming no known agent stands for itself: the output is kept.
    const orphan = projectSubagentActivity(
      reported,
      notificationReceipt({
        id: "a4",
        toolCallId: "toolu_01Unknown",
        taskId: "unknown-task",
        text: "Lost agent output.",
        createdAt: "2026-08-15T00:20:00.000Z",
      }),
    );
    expect(orphan).toHaveLength(2);
    expect(orphan[1]?.resultBody).toBe("Lost agent output.");
  });

  it("keeps each child's actual state through streamed results and parent wait polls", () => {
    const wait = (status: string, agentsStates: Record<string, { status: string }>) =>
      activity({
        id: `wait-${status}`,
        kind: Object.keys(agentsStates).length ? "subagent.result" : "tool.completed",
        turnId: TURN_ID,
        payload: {
          itemType: "collab_agent_tool_call",
          data: {
            item: {
              tool: "wait",
              status,
              receiverThreadIds: ["working", "question", "done"],
              agentsStates,
            },
          },
        },
      });
    const streamed = projectSubagentActivity(
      [],
      wait("inProgress", {
        working: { status: "running" },
        question: { status: "waiting" },
        done: { status: "completed" },
      }),
    );
    const expected = ["running", "waiting", "completed"];
    expect(streamed.map((agent) => agent.status)).toEqual(expected);
    for (const status of ["inProgress", "completed", "failed", "interrupted"]) {
      const polled = projectSubagentActivity(streamed, {
        ...wait(status, {}),
        turnId: RESUME_TURN_ID,
      });
      expect(polled).toBe(streamed);
      expect(projectSubagentActivity([], wait(status, {}))).toEqual([]);
    }
    const updated = projectSubagentActivity(
      streamed,
      wait("completed", {
        working: { status: "pendingInit" },
        question: { status: "notFound" },
        done: { status: "shutdown" },
      }),
    );
    expect(updated.map((agent) => agent.status)).toEqual(["starting", "failed", "completed"]);
  });

  it("keeps a completed Codex agent settled after a message and reopens on a real child turn", () => {
    const completed = projectSubagentActivity(
      [],
      activity({
        id: "child-result",
        kind: "subagent.result",
        turnId: TURN_ID,
        payload: {
          itemType: "collab_agent_tool_call",
          data: {
            item: {
              tool: "wait",
              receiverThreadIds: ["child"],
              agentsStates: { child: { status: "completed", message: "Review complete." } },
            },
          },
        },
      }),
    );
    const messaged = projectSubagentActivity(
      completed,
      activity({
        id: "child-message",
        kind: "tool.completed",
        turnId: RESUME_TURN_ID,
        payload: {
          itemType: "collab_agent_tool_call",
          data: {
            item: {
              type: "subAgentActivity",
              kind: "interacted",
              agentThreadId: "child",
              tool: "sendInput",
              status: "inProgress",
              agentsStates: { child: { status: "running" } },
            },
          },
        },
      }),
    );
    expect(messaged).toEqual(completed);
    const resumed = projectSubagentActivity(
      messaged,
      activity({
        id: "child-turn-started",
        kind: "subagent.metadata",
        turnId: RESUME_TURN_ID,
        payload: { agentThreadId: "child", status: "running" },
      }),
    );
    expect(resumed).toMatchObject([{ status: "running", turnId: RESUME_TURN_ID }]);
    const settled = projectSubagentActivity(
      resumed,
      activity({
        id: "child-turn-completed",
        kind: "subagent.metadata",
        turnId: RESUME_TURN_ID,
        payload: { agentThreadId: "child", status: "completed" },
      }),
    );
    expect(settled).toMatchObject([{ status: "completed", resultBody: "Review complete." }]);
  });

  it("still folds Codex-shaped collab items", () => {
    const roster = projectSubagentActivity(
      [],
      activity({
        id: "a1",
        kind: "tool.updated",
        turnId: TURN_ID,
        payload: {
          itemType: "collab_agent_tool_call",
          data: {
            item: {
              id: "call-1",
              tool: "spawnAgent",
              status: "inProgress",
              prompt: "Review the diff",
              agentThreadId: "agent-codex-1",
              receiverThreadIds: ["agent-codex-1"],
            },
          },
        },
      }),
    );

    expect(roster).toHaveLength(1);
    expect(roster[0]?.agentThreadId).toBe("agent-codex-1");
    expect(roster[0]?.spawnCallId).toBe("call-1");
  });

  it("records the session that reported an agent, and its instance", () => {
    const spawn = claudeSpawnActivity({
      id: "p1",
      kind: "tool.started",
      status: "inProgress",
      turnId: TURN_ID,
    });
    const roster = projectSubagentActivity([], {
      ...spawn,
      payload: {
        ...(spawn.payload as object),
        sessionProvider: "claudeAgent",
        sessionProviderInstanceId: "claude-work",
      },
    });

    expect(roster[0]).toMatchObject({
      sessionProvider: "claudeAgent",
      sessionProviderInstanceId: "claude-work",
    });
    expect(roster[0] && "agentProvider" in roster[0]).toBe(false);
  });

  it("keeps the provider a launcher named apart from the session that reports the agent", () => {
    // A Claude session launching `codex exec`: Claude reports the row, Codex runs it.
    let roster = projectSubagentActivity(
      [],
      activity({
        id: "x1",
        kind: "subagent.metadata",
        turnId: TURN_ID,
        payload: {
          callId: "toolu_codex_exec",
          status: "running",
          agentRole: "codex",
          agentProvider: "codex",
          sessionProvider: "claudeAgent",
        },
      }),
    );
    roster = projectSubagentActivity(
      roster,
      activity({
        id: "x2",
        kind: "subagent.metadata",
        payload: {
          callId: "toolu_codex_exec",
          status: "completed",
          sessionProvider: "claudeAgent",
        },
        createdAt: "2026-08-15T00:01:00.000Z",
      }),
    );

    expect(roster).toHaveLength(1);
    expect(roster[0]).toMatchObject({
      status: "completed",
      agentProvider: "codex",
      sessionProvider: "claudeAgent",
    });
  });

  it("keeps a named provider when two rows for one agent are merged", () => {
    // The call is first seen as the session's own; the agent id row names
    // Codex; a later report links the two without naming a provider.
    let roster = projectSubagentActivity(
      [],
      activity({
        id: "d1",
        kind: "subagent.metadata",
        payload: { callId: "call-1", status: "running", sessionProvider: "claudeAgent" },
      }),
    );
    roster = projectSubagentActivity(
      roster,
      activity({
        id: "d2",
        kind: "subagent.metadata",
        payload: {
          agentThreadId: "agent-1",
          status: "running",
          agentProvider: "codex",
          sessionProvider: "claudeAgent",
        },
        createdAt: "2026-08-15T00:00:01.000Z",
      }),
    );
    expect(roster).toHaveLength(2);
    roster = projectSubagentActivity(
      roster,
      activity({
        id: "d3",
        kind: "subagent.metadata",
        payload: { callId: "call-1", agentThreadId: "agent-1", status: "running" },
        createdAt: "2026-08-15T00:00:02.000Z",
      }),
    );

    expect(roster).toHaveLength(1);
    expect(roster[0]).toMatchObject({ agentProvider: "codex", sessionProvider: "claudeAgent" });
  });
});

it("lets a replayed report name the session of an agent recorded without one", () => {
  // An agent recorded before sessions were tracked, linked to its task id.
  let roster = projectSubagentActivity(
    [],
    claudeSpawnActivity({ id: "s1", kind: "tool.started", status: "inProgress" }),
  );
  roster = projectSubagentActivity(
    roster,
    activity({
      id: "s2",
      kind: "task.progress",
      payload: { taskId: "task-legacy", toolUseId: SPAWN_TOOL_USE_ID },
    }),
  );
  const receipt = notificationReceipt({
    id: "s3",
    toolCallId: "toolu_resume_call",
    taskId: "task-legacy",
    text: "Done.",
  });
  roster = projectSubagentActivity(roster, {
    ...receipt,
    payload: { ...(receipt.payload as object), sessionProvider: "claudeAgent" },
  });

  expect(roster).toHaveLength(1);
  expect(roster[0]?.sessionProvider).toBe("claudeAgent");
});

describe("keepKnownSubagentProviders", () => {
  it("fills what a rebuild could not recover and leaves what it did", () => {
    const spawn = claudeSpawnActivity({ id: "k1", kind: "tool.started", status: "inProgress" });
    // Activities recorded before providers were tracked say nothing about them.
    const [rebuilt] = projectSubagentActivity([], spawn);
    const [recovered] = projectSubagentActivity([], {
      ...spawn,
      payload: { ...(spawn.payload as object), sessionProvider: "claudeAgent" },
    });
    if (!rebuilt || !recovered) throw new Error("expected a roster row");
    const known = { ...rebuilt, agentProvider: ProviderDriverKind.make("codex") };

    expect(keepKnownSubagentProviders([rebuilt], [known])[0]?.agentProvider).toBe("codex");
    expect(keepKnownSubagentProviders([recovered], [known])[0]).toMatchObject({
      agentProvider: "codex",
      sessionProvider: "claudeAgent",
    });
    // A row the rebuild no longer has is not brought back.
    expect(keepKnownSubagentProviders([], [known])).toEqual([]);
  });

  it("finds an agent whose rebuilt row is back to its spawn-call placeholder", () => {
    // Stored: the linked row. Rebuilt after a revert that dropped the link:
    // the same spawn call, keyed by its placeholder id again.
    const [placeholder] = projectSubagentActivity(
      [],
      activity({
        id: "r1",
        kind: "subagent.metadata",
        payload: { callId: "call-1", status: "running" },
      }),
    );
    if (!placeholder) throw new Error("expected a roster row");
    const stored = {
      ...placeholder,
      id: "codex-exec:8f0e",
      agentThreadId: "codex-exec:8f0e",
      agentProvider: ProviderDriverKind.make("codex"),
    };

    expect(placeholder.id).toBe("pending:call-1");
    expect(keepKnownSubagentProviders([placeholder], [stored])[0]?.agentProvider).toBe("codex");
  });
});

it("keeps result and live event positions through metadata updates", () => {
  let roster = projectSubagentActivity([], {
    ...activity({
      id: "live-order",
      kind: "tool.updated",
      payload: {
        itemType: "collab_agent_tool_call",
        data: {
          subagentLiveText: "Reading files",
          item: {
            id: "spawn-order",
            tool: "spawnAgent",
            status: "inProgress",
            agentThreadId: "agent-order",
          },
        },
      },
    }),
    eventSequence: 10,
  });
  for (const [eventSequence, payload] of [
    [20, { agentThreadId: "agent-order", status: "completed", resultBody: "Done" }],
    [30, { agentThreadId: "agent-order", resultBody: "Done", role: "Reviewer" }],
    [40, { agentThreadId: "agent-order", isBackgrounded: true }],
  ] as const) {
    roster = projectSubagentActivity(roster, {
      ...activity({
        id: `metadata-${eventSequence}`,
        kind: "subagent.metadata",
        payload,
        createdAt: "2026-08-14T23:00:00.000Z",
      }),
      eventSequence,
    });
  }
  expect(roster[0]).toMatchObject({
    resultBody: "Done",
    resultEventSequence: 20,
    liveEventSequence: 10,
    role: "Reviewer",
    isBackgrounded: true,
  });
});

it("matches every activity kind or payload that can change the subagent roster", () => {
  expect(activityMayAffectSubagents({ kind: "task.started", payload: {} })).toBe(true);
  expect(activityMayAffectSubagents({ kind: "task.progress", payload: {} })).toBe(true);
  expect(activityMayAffectSubagents({ kind: "task.completed", payload: {} })).toBe(true);
  expect(activityMayAffectSubagents({ kind: "subagent.metadata", payload: {} })).toBe(true);
  expect(
    activityMayAffectSubagents({
      kind: "tool.updated",
      payload: { itemType: "collab_agent_tool_call" },
    }),
  ).toBe(true);
  expect(
    activityMayAffectSubagents({
      kind: "tool.updated",
      payload: { itemType: "command_execution" },
    }),
  ).toBe(false);
  expect(activityMayAffectSubagents({ kind: "reasoning.delta", payload: null })).toBe(false);
});
