import {
  EventId,
  MessageId,
  ProviderDriverKind,
  ThreadId,
  TurnId,
  type OrchestrationAwaitedBackgroundTask,
  type OrchestrationThreadActivity,
  type OrchestrationSubagent,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveActiveModelFallbackState,
  deriveActiveStatusLabel,
  deriveThreadComputerName,
  describeLaunchingAgent,
  deriveActiveWorkStartedAt,
  deriveActivePlanState,
  approvalDeclineDecision,
  derivePendingApprovals,
  derivePendingUserInputs,
  deriveRevertTurnCountByUserMessageId,
  isBlockingUserInput,
  deriveSubagentActivityState,
  deriveSubagentLiveEntries,
  deriveSubagentProgressState,
  deriveSubagentResultEntries,
  deriveThreadSubagentHistory,
  deriveForkContextEntries,
  deriveMovedInEntries,
  deriveTimelineEntries,
  deriveTurnDispatchedModelSelections,
  deriveWorkLogEntries,
  findLatestProposedPlan,
  findSidebarProposedPlan,
  hasActionableProposedPlan,
  describedAwaitedTasks,
  formatAwaitedTasks,
  formatBackgroundWaitWord,
  isLatestTurnSettled,
  isWholeBase64,
  formatSubagentListName,
} from "./session-logic";
import type { ChatMessage } from "./types";

function makeActivity(overrides: {
  id?: string;
  createdAt?: string;
  kind?: string;
  summary?: string;
  tone?: OrchestrationThreadActivity["tone"];
  payload?: Record<string, unknown>;
  turnId?: string;
  sequence?: number;
  eventSequence?: number;
}): OrchestrationThreadActivity {
  const payload = overrides.payload ?? {};
  return {
    id: EventId.make(overrides.id ?? crypto.randomUUID()),
    createdAt: overrides.createdAt ?? "2026-02-23T00:00:00.000Z",
    kind: overrides.kind ?? "tool.started",
    summary: overrides.summary ?? "Tool call",
    tone: overrides.tone ?? "tool",
    payload,
    turnId: overrides.turnId ? TurnId.make(overrides.turnId) : null,
    ...(overrides.sequence !== undefined ? { sequence: overrides.sequence } : {}),
    ...(overrides.eventSequence !== undefined ? { eventSequence: overrides.eventSequence } : {}),
  };
}

describe("deriveTurnDispatchedModelSelections", () => {
  const opus = { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [] };
  const astra = {
    instanceId: "codex",
    model: "gpt-6-astra",
    options: [{ id: "reasoningEffort", value: "medium" }],
  };
  let second = 0;
  const at = () => `2026-09-29T12:00:${String((second += 1)).padStart(2, "0")}.000Z`;
  const sent = (modelSelection?: object) =>
    makeActivity({
      createdAt: at(),
      kind: "provider.turn.preparing",
      tone: "info",
      payload: { phase: "preparing", ...(modelSelection ? { modelSelection } : {}) },
    });
  const step = (turnId: string) => makeActivity({ createdAt: at(), turnId });

  it("gives each turn the model it was sent with, even after a switch", () => {
    const { byTurn, latest } = deriveTurnDispatchedModelSelections([
      // A turn whose send fell out of the activity window.
      step("turn-0"),
      sent(opus),
      step("turn-1"),
      sent(astra),
      // Late steps of earlier turns must not take the new send.
      step("turn-1"),
      step("turn-0"),
      step("turn-2"),
      // Another agent's send in a room, or a side answer's, is not the
      // thread's own agent's.
      { ...sent(opus), participantId: "agent-astra" as never },
      { ...sent(opus), sideTurnId: "side-1" as never },
      step("turn-2"),
      // A send that recorded nothing ran on the thread's model: the last sent.
      sent(),
      step("turn-3"),
    ]);
    expect(Object.fromEntries([...byTurn].map(([turnId, value]) => [turnId, value.model]))).toEqual(
      { "turn-1": "claude-opus-5-5", "turn-2": "gpt-6-astra", "turn-3": "gpt-6-astra" },
    );
    expect(byTurn.get(TurnId.make("turn-2"))?.options).toEqual(astra.options);
    expect(latest?.model).toBe("gpt-6-astra");
  });
});

describe("deriveActiveModelFallbackState", () => {
  it("returns the latest model fallback for the running turn", () => {
    const fallback = deriveActiveModelFallbackState(
      [
        makeActivity({
          id: "model-fallback",
          createdAt: "2026-02-23T00:00:03.000Z",
          kind: "provider.model.rerouted",
          summary: "Using fallback model: claude-opus-4-8",
          tone: "info",
          turnId: "turn-1",
          payload: {
            fromModel: "claude-fable-5",
            toModel: "claude-opus-4-8",
            reason: "fallback:unavailable",
            detail: "Claude is using claude-opus-4-8 because claude-fable-5 was unavailable.",
          },
        }),
      ],
      {
        turnId: TurnId.make("turn-1"),
        state: "running",
        requestedAt: "2026-02-23T00:00:01.000Z",
        startedAt: "2026-02-23T00:00:02.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
    );

    expect(fallback).toEqual({
      requestedModel: "claude-fable-5",
      activeModel: "claude-opus-4-8",
      reason: "fallback:unavailable",
      detail: "Claude is using claude-opus-4-8 because claude-fable-5 was unavailable.",
      createdAt: "2026-02-23T00:00:03.000Z",
      turnId: "turn-1",
    });
  });

  it("does not keep showing fallback state after the turn completes", () => {
    const fallback = deriveActiveModelFallbackState(
      [
        makeActivity({
          kind: "provider.model.rerouted",
          summary: "Using fallback model: claude-opus-4-8",
          tone: "info",
          turnId: "turn-1",
          payload: {
            fromModel: "claude-fable-5",
            toModel: "claude-opus-4-8",
          },
        }),
      ],
      {
        turnId: TurnId.make("turn-1"),
        state: "completed",
        requestedAt: "2026-02-23T00:00:01.000Z",
        startedAt: "2026-02-23T00:00:02.000Z",
        completedAt: "2026-02-23T00:00:04.000Z",
        assistantMessageId: MessageId.make("assistant-1"),
      },
    );

    expect(fallback).toBeNull();
  });
});

describe("deriveWorkLogEntries model fallback metadata", () => {
  it("carries model fallback details on reroute work entries", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "model-fallback",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "provider.model.rerouted",
        summary: "Using fallback model: claude-opus-4-8",
        tone: "info",
        turnId: "turn-1",
        payload: {
          fromModel: "claude-fable-5",
          toModel: "claude-opus-4-8",
          reason: "fallback:unavailable",
          detail: "Claude is using claude-opus-4-8 because claude-fable-5 was unavailable.",
        },
      }),
    ]);

    expect(entry?.modelFallback).toEqual({
      requestedModel: "claude-fable-5",
      activeModel: "claude-opus-4-8",
      reason: "fallback:unavailable",
      detail: "Claude is using claude-opus-4-8 because claude-fable-5 was unavailable.",
      createdAt: "2026-02-23T00:00:03.000Z",
      turnId: "turn-1",
    });
  });
});

describe("deriveWorkLogEntries subagent operations", () => {
  it("distinguishes real delegation from empty coordination polls", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "native-agent-started",
        createdAt: "2026-07-13T18:38:47.000Z",
        kind: "tool.completed",
        summary: "Subagent task",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          title: "Subagent task",
          data: {
            item: {
              type: "subAgentActivity",
              agentThreadId: "agent-1",
              agentPath: "/root/reviewer",
              kind: "started",
              tool: "spawnAgent",
              status: "inProgress",
              receiverThreadIds: ["agent-1"],
              agentsStates: { "agent-1": { status: "running", message: null } },
            },
          },
        },
      }),
      makeActivity({
        id: "empty-wait",
        createdAt: "2026-07-13T18:38:48.000Z",
        kind: "tool.completed",
        summary: "Subagent task",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          title: "Subagent task",
          data: {
            item: {
              id: "call-wait",
              type: "collabAgentToolCall",
              tool: "wait",
              status: "completed",
              receiverThreadIds: [],
              agentsStates: {},
            },
          },
        },
      }),
    ]);

    expect(entries).toEqual([
      expect.objectContaining({ id: "native-agent-started", subagentOperation: "delegation" }),
      expect.objectContaining({ id: "empty-wait", subagentOperation: "coordination" }),
    ]);
  });
});

describe("formatSubagentListName", () => {
  it.each([
    [
      "Review the last commit on this branch (run `git show HEAD`). It is a feature.\nReport bugs.",
      "Review the last commit on this branch",
    ],
    // The job, however short, rather than the longer rule after it.
    ["Fix tests.\nDo not edit production files.", "Fix tests"],
    ["# Task\n\nContext:\nGoal: fix the login button. Then stop.", "Goal: fix the login button"],
    [
      "Review one commit on branch feat/faster-startup-for-everyone of a desktop chat app\nReport bugs.",
      "Review one commit on branch feat/faster-startup-for-everyone of a desktop chat…",
    ],
    // How an older Codex run was launched is not its job.
    ["codex exec -m gpt-5.6-sol < /tmp/prompt.txt", "Codex"],
    [
      'cat > /tmp/p.txt <<EOF\nReview it.\nEOF\ntimeout 900 codex exec "$(cat /tmp/p.txt)"',
      "Codex",
    ],
    ["Check what codex exec reports", "Check what codex exec reports"],
  ])("names an agent asked %j", (objective, name) => {
    expect(formatSubagentListName({ label: "Codex", role: "codex", objective })).toBe(name);
  });
});

describe("deriveThreadSubagentHistory", () => {
  /** The shape Codex actually projects: the spawn arrives as a `subAgentActivity`
   *  item with no model or effort on it, and the polls that follow report them as
   *  `null`. The turn's own dispatch activity is the only record of what the
   *  child inherited.
   *
   *  Both lifecycle rows are copied from a real projected thread.
   *  `provider.turn.preparing` is projected before the provider hands back a
   *  turn id, so it is stored **unscoped** — that missing `turnId` is the whole
   *  reason the child's model has to be resolved by stream position rather than
   *  by a turn key. `provider.turn.started` is the first row to carry the id,
   *  and for Codex it states no model of its own. */
  const codexSpawnActivities = (options: { readonly spawnModel?: string } = {}) => [
    makeActivity({
      id: "turn-preparing",
      createdAt: "2026-08-11T22:33:20.729Z",
      kind: "provider.turn.preparing",
      summary: "Preparing provider turn",
      tone: "thinking",
      payload: {
        phase: "preparing",
        detail: "Preparing context and provider session before handing off to the provider",
        modelSelection: {
          instanceId: "codex",
          model: "gpt-5.6-sol",
          options: [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "default" },
          ],
        },
      },
    }),
    makeActivity({
      id: "turn-started",
      createdAt: "2026-08-11T22:33:26.437Z",
      kind: "provider.turn.started",
      summary: "Waiting for model response",
      tone: "thinking",
      turnId: "turn-1",
      payload: {
        phase: "waiting-for-model",
        provider: "codex",
        detail: "Provider accepted the turn and is preparing a response",
      },
    }),
    makeActivity({
      id: "codex-spawn",
      createdAt: "2026-08-11T19:34:59.000Z",
      kind: "tool.completed",
      summary: "Subagent task",
      turnId: "turn-1",
      payload: {
        itemType: "collab_agent_tool_call",
        toolCallId: "call_spawn",
        status: "completed",
        data: {
          item: {
            id: "call_spawn",
            type: "subAgentActivity",
            tool: "spawnAgent",
            kind: "started",
            status: "inProgress",
            agentThreadId: "codex-child-1",
            agentPath: "/root/web_tsx_count",
            receiverThreadIds: ["codex-child-1"],
            agentsStates: { "codex-child-1": { status: "running", message: null } },
            ...(options.spawnModel === undefined ? {} : { model: options.spawnModel }),
          },
        },
      },
    }),
    makeActivity({
      id: "codex-wait",
      createdAt: "2026-08-11T19:36:41.000Z",
      kind: "tool.completed",
      summary: "Subagent task",
      turnId: "turn-1",
      payload: {
        itemType: "collab_agent_tool_call",
        toolCallId: "call_wait",
        status: "completed",
        data: {
          item: {
            id: "call_wait",
            type: "collabAgentToolCall",
            tool: "wait",
            status: "completed",
            model: null,
            prompt: null,
            reasoningEffort: null,
            receiverThreadIds: ["codex-child-1"],
            agentsStates: {
              "codex-child-1": { status: "completed", message: "50 .tsx files." },
            },
          },
        },
      },
    }),
  ];

  /** Codex v2 clones the parent thread's config into a spawned child and never
   *  states the child's model or effort anywhere on the wire (verified against
   *  codex-rs: spawn only overrides the cloned config when the orchestrator
   *  passes explicit args, and `thread/settings/updated` fires on change only).
   *  The parent turn's dispatched selection is therefore the truthful default,
   *  not a mislabel. */
  it("labels a native Codex child with its parent turn's dispatched settings", () => {
    const history = deriveThreadSubagentHistory(codexSpawnActivities());

    expect(history).toHaveLength(1);
    expect(history[0]?.item).toMatchObject({
      agentThreadId: "codex-child-1",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      status: "completed",
    });
    expect(history[0]?.resultBody).toBe("50 .tsx files.");
  });

  it("derives every active-chat subagent view from the shared activity state", () => {
    const activities = codexSpawnActivities();
    const latestTurnId = TurnId.make("turn-1");
    const state = deriveSubagentActivityState({
      activities,
      latestTurnId,
      latestTurnSettled: false,
    });

    expect(state).toEqual({
      progress: deriveSubagentProgressState({
        activities,
        latestTurnId,
        latestTurnSettled: false,
      }),
      history: deriveThreadSubagentHistory(activities),
      resultEntries: deriveSubagentResultEntries(activities),
      liveEntries: deriveSubagentLiveEntries(activities),
    });
  });

  it("keeps durable child identity and explicit spawn settings after lifecycle rows age out", () => {
    const durable: OrchestrationSubagent = {
      id: "codex-child-1",
      agentThreadId: "codex-child-1",
      parentAgentThreadId: "codex-parent-1",
      spawnCallId: "call_spawn",
      transcriptAgentId: "codex-child-1",
      turnId: TurnId.make("turn-1"),
      agentPath: "/root/metadata_audit",
      parentAgentPath: "/root",
      treeDepth: 0,
      nickname: "Beauvoir",
      role: "metadata audit",
      objective: "Trace the spawn metadata path",
      status: "completed",
      requestedModel: "gpt-5.5",
      resolvedModel: null,
      reasoningEffort: "medium",
      modelProvenance: "explicit",
      reasoningEffortProvenance: "explicit",
      resultBody: "Found the capped projection.",
      resultCreatedAt: "2026-08-13T20:41:00.000Z",
      resultEventSequence: 20,
      createdAt: "2026-08-13T20:35:56.000Z",
      updatedAt: "2026-08-13T20:41:00.000Z",
    };

    const history = deriveThreadSubagentHistory([], [durable]);

    expect(history).toEqual([
      {
        item: expect.objectContaining({
          agentThreadId: "codex-child-1",
          nickname: "Beauvoir",
          role: "metadata audit",
          model: "gpt-5.5",
          reasoningEffort: "medium",
          status: "completed",
        }),
        resultBody: "Found the capped projection.",
      },
    ]);

    const retainedResultActivity = makeActivity({
      id: "reused-result-activity",
      kind: "subagent.result",
      turnId: "turn-1",
      eventSequence: 4,
      createdAt: durable.resultCreatedAt!,
      payload: {
        itemType: "collab_agent_tool_call",
        status: "completed",
        data: {
          item: {
            type: "collabAgentToolCall",
            tool: "wait",
            status: "completed",
            receiverThreadIds: [durable.agentThreadId],
            agentsStates: {
              "codex-child-1": { status: "completed", message: durable.resultBody },
            },
          },
        },
      },
    });
    for (const activities of [[], [retainedResultActivity]]) {
      const timeline = deriveTimelineEntries(
        [
          {
            id: MessageId.make("before-result"),
            role: "user",
            text: "Find the issue.",
            createdAt: "2026-08-13T20:45:00.000Z",
            eventSequence: 10,
            streaming: false,
          },
          {
            id: MessageId.make("after-result"),
            role: "assistant",
            text: "The fix is ready.",
            createdAt: "2026-08-13T20:35:00.000Z",
            eventSequence: 30,
            streaming: false,
          },
        ],
        [],
        [],
        deriveSubagentResultEntries(activities, [durable]),
      );
      expect(timeline.map((entry) => entry.id)).toEqual([
        "before-result",
        "subagent-result:turn-1:codex-child-1",
        "after-result",
      ]);
    }
  });

  it("keeps a model stated on the spawn over the turn's dispatched selection", () => {
    const history = deriveThreadSubagentHistory(
      codexSpawnActivities({ spawnModel: "gpt-5.5-codex" }),
    );

    expect(history[0]?.item.model).toBe("gpt-5.5-codex");
    expect(history[0]?.item.reasoningEffort).toBe("high");
  });

  /** The durable roster seeds a record for every agent before the lifecycle
   *  rows are folded, so the collab spawn is never the record's first sighting.
   *  A spawn that stated no model still means "the parent turn's settings" —
   *  the roster seed must not swallow that inheritance. */
  it("inherits the turn's dispatched settings for a roster-seeded collab spawn", () => {
    const durable: OrchestrationSubagent = {
      id: "codex-child-1",
      agentThreadId: "codex-child-1",
      parentAgentThreadId: null,
      spawnCallId: "call_spawn",
      transcriptAgentId: "codex-child-1",
      turnId: TurnId.make("turn-1"),
      agentPath: "/root/web_tsx_count",
      parentAgentPath: "/root",
      treeDepth: 0,
      nickname: null,
      role: null,
      objective: null,
      status: "running",
      requestedModel: null,
      resolvedModel: null,
      reasoningEffort: null,
      modelProvenance: null,
      reasoningEffortProvenance: null,
      resultBody: null,
      resultCreatedAt: null,
      createdAt: "2026-08-11T19:34:59.000Z",
      updatedAt: "2026-08-11T19:34:59.000Z",
    };
    const [turnPreparing, turnStarted, spawn, wait] = codexSpawnActivities();
    const collabSpawn = structuredClone(spawn!) as NonNullable<typeof spawn>;
    const collabItem = (
      (collabSpawn.payload as { data: { item: Record<string, unknown> } }).data as {
        item: Record<string, unknown>;
      }
    ).item;
    // The same spawn shaped as a collab tool call rather than a native item:
    // this omission means "parent settings", not "unknown".
    collabItem.type = "collabAgentToolCall";

    const history = deriveThreadSubagentHistory(
      [turnPreparing!, turnStarted!, collabSpawn!, wait!],
      [durable],
    );

    expect(history).toHaveLength(1);
    expect(history[0]?.item).toMatchObject({
      agentThreadId: "codex-child-1",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
    });
  });

  /** Claude's `provider.turn.started` does state a model, so the unscoped
   *  dispatch row has to act as a floor rather than be skipped: the effort only
   *  ever appears in the dispatch, and the provider's model still has to win. */
  it("keeps the dispatched effort when the provider restates only the model", () => {
    const history = deriveThreadSubagentHistory([
      makeActivity({
        id: "turn-preparing",
        createdAt: "2026-08-11T22:32:55.014Z",
        kind: "provider.turn.preparing",
        summary: "Preparing provider turn",
        tone: "thinking",
        payload: {
          phase: "preparing",
          detail: "Preparing context and provider session before handing off to the provider",
          modelSelection: {
            instanceId: "claudeAgent",
            model: "claude-opus-5",
            options: [{ id: "effort", value: "high" }],
          },
        },
      }),
      makeActivity({
        id: "turn-started",
        createdAt: "2026-08-11T22:32:56.000Z",
        kind: "provider.turn.started",
        summary: "Waiting for model response",
        tone: "thinking",
        turnId: "turn-1",
        payload: {
          phase: "waiting-for-model",
          provider: "claudeAgent",
          model: "claude-opus-5",
          detail: "Provider accepted the turn and is preparing a response",
        },
      }),
      makeActivity({
        id: "claude-spawn",
        createdAt: "2026-08-11T22:33:16.371Z",
        kind: "tool.completed",
        summary: "Subagent task",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          toolCallId: "toolu_01VwZafiwoEJ3zFMCF3GLKWX",
          status: "completed",
          data: {
            item: {
              id: "toolu_01VwZafiwoEJ3zFMCF3GLKWX",
              type: "collabAgentToolCall",
              tool: "Task",
              status: "completed",
              agentRole: "general-purpose",
              receiverThreadIds: ["toolu_01VwZafiwoEJ3zFMCF3GLKWX"],
              agentsStates: {
                toolu_01VwZafiwoEJ3zFMCF3GLKWX: { status: "completed", message: "31 files." },
              },
            },
          },
        },
      }),
    ]);

    expect(history[0]?.item).toMatchObject({
      model: "claude-opus-5",
      reasoningEffort: "high",
    });
  });
});

it("keeps pending approvals and questions in request order after a clock rollback", () => {
  for (const { kind, derive } of [
    { kind: "approval.requested", derive: derivePendingApprovals },
    { kind: "user-input.requested", derive: derivePendingUserInputs },
  ]) {
    const payload = {
      requestKind: "command",
      questions: [
        {
          id: "approach",
          header: "Approach",
          question: "Which approach?",
          options: [{ label: "a", description: "Option A" }],
        },
      ],
    };
    const activities = [
      makeActivity({
        kind,
        eventSequence: 10,
        createdAt: "2026-02-23T00:00:10.000Z",
        payload: { ...payload, requestId: "first" },
      }),
      makeActivity({
        kind,
        eventSequence: 20,
        createdAt: "2026-02-23T00:00:01.000Z",
        payload: { ...payload, requestId: "second" },
      }),
    ];
    expect(derive(activities).map((request) => request.requestId)).toEqual(["first", "second"]);
  }
});

describe("approvalDeclineDecision", () => {
  it("says no where it can, and stops an agent that can only be stopped", () => {
    expect(approvalDeclineDecision({})).toBe("decline");
    expect(approvalDeclineDecision({ availableDecisions: ["accept", "decline", "cancel"] })).toBe(
      "decline",
    );
    // An ACP agent that offered only "allow" options.
    expect(approvalDeclineDecision({ availableDecisions: ["cancel", "accept"] })).toBe("cancel");
    expect(approvalDeclineDecision({ availableDecisions: ["accept"] })).toBeNull();
  });
});

describe("derivePendingApprovals", () => {
  it("carries a workflow's plan so the approval can show what will run", () => {
    const [approval] = derivePendingApprovals([
      makeActivity({
        kind: "approval.requested",
        tone: "approval",
        payload: {
          requestId: "req-workflow",
          requestKind: "command",
          toolName: "Workflow",
          workflowPreview: {
            name: "review-changes",
            phases: [{ title: "Review", detail: "One agent per file" }, { title: "" }, "Verify"],
            script: "export const meta = {}",
          },
        },
      }),
    ]);
    expect(approval?.workflow).toEqual({
      name: "review-changes",
      phases: [{ title: "Review", detail: "One agent per file" }],
      script: "export const meta = {}",
    });
  });

  it("carries command allowedDomains onto the pending approval", () => {
    const [approval] = derivePendingApprovals([
      makeActivity({
        kind: "approval.requested",
        tone: "approval",
        payload: {
          requestId: "req-domains",
          requestKind: "command",
          toolName: "Bash",
          detail: "./run-checks",
          allowedDomains: [" registry.npmjs.org ", "", "*.pythonhosted.org", 123],
        },
      }),
    ]);
    expect(approval?.allowedDomains).toEqual(["registry.npmjs.org", "*.pythonhosted.org"]);
  });

  it("tracks open approvals and removes resolved ones", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "approval-open",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "approval.requested",
        summary: "Command approval requested",
        tone: "approval",
        payload: {
          requestId: "req-1",
          requestKind: "command",
          toolName: "Bash",
          detail: "bun run lint",
        },
      }),
      makeActivity({
        id: "approval-close",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "approval.resolved",
        summary: "Approval resolved",
        tone: "info",
        payload: { requestId: "req-2" },
      }),
      makeActivity({
        id: "approval-closed-request",
        createdAt: "2026-02-23T00:00:01.500Z",
        kind: "approval.requested",
        summary: "File-change approval requested",
        tone: "approval",
        payload: { requestId: "req-2", requestKind: "file-change" },
      }),
    ];

    expect(derivePendingApprovals(activities)).toEqual([
      {
        requestId: "req-1",
        requestKind: "command",
        createdAt: "2026-02-23T00:00:01.000Z",
        toolName: "Bash",
        detail: "bun run lint",
      },
    ]);
  });

  it("maps canonical requestType payloads into pending approvals", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "approval-open-request-type",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "approval.requested",
        summary: "Command approval requested",
        tone: "approval",
        payload: {
          requestId: "req-request-type",
          requestType: "command_execution_approval",
          detail: "pwd",
        },
      }),
    ];

    expect(derivePendingApprovals(activities)).toEqual([
      {
        requestId: "req-request-type",
        requestKind: "command",
        createdAt: "2026-02-23T00:00:01.000Z",
        detail: "pwd",
      },
    ]);
  });

  it("keeps a terminal-input approval and the answers the provider accepts", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "approval-open-terminal-input",
        createdAt: "2026-09-29T00:00:01.000Z",
        kind: "approval.requested",
        summary: "Terminal input approval requested",
        tone: "approval",
        payload: {
          requestId: "req-terminal-input",
          requestType: "terminal_input_approval",
          detail: '"npm test\\n"',
          availableDecisions: ["accept", "cancel", "applyNetworkPolicyAmendment"],
        },
      }),
    ];

    expect(derivePendingApprovals(activities)).toEqual([
      {
        requestId: "req-terminal-input",
        requestKind: "terminal-input",
        createdAt: "2026-09-29T00:00:01.000Z",
        detail: '"npm test\\n"',
        availableDecisions: ["accept", "cancel"],
      },
    ]);
  });

  it("keeps Codex permission approvals with environment identity", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "approval-open-permissions",
        createdAt: "2026-06-04T00:00:01.000Z",
        kind: "approval.requested",
        summary: "Permissions approval requested",
        tone: "approval",
        payload: {
          requestId: "req-permissions",
          requestType: "permissions_approval",
          environmentId: "env-remote",
          detail: "Requesting network access",
        },
      }),
    ];

    expect(derivePendingApprovals(activities)).toEqual([
      {
        requestId: "req-permissions",
        requestKind: "permissions",
        createdAt: "2026-06-04T00:00:01.000Z",
        environmentId: "env-remote",
        detail: "Requesting network access",
      },
    ]);
  });

  it("clears stale pending approvals when provider reports unknown pending request", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "approval-open-stale",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "approval.requested",
        summary: "Command approval requested",
        tone: "approval",
        payload: {
          requestId: "req-stale-1",
          requestKind: "command",
        },
      }),
      makeActivity({
        id: "approval-failed-stale",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "provider.approval.respond.failed",
        summary: "Provider approval response failed",
        tone: "error",
        payload: {
          requestId: "req-stale-1",
          detail: "Unknown pending Codex approval request: req-stale-1",
        },
      }),
    ];

    expect(derivePendingApprovals(activities)).toEqual([]);
  });

  it("clears stale pending approvals when the backend marks them stale after restart", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "approval-open-stale-restart",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "approval.requested",
        summary: "Command approval requested",
        tone: "approval",
        payload: {
          requestId: "req-stale-restart-1",
          requestKind: "command",
        },
      }),
      makeActivity({
        id: "approval-failed-stale-restart",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "provider.approval.respond.failed",
        summary: "Provider approval response failed",
        tone: "error",
        payload: {
          requestId: "req-stale-restart-1",
          detail:
            "Stale pending approval request: req-stale-restart-1. Provider callback state does not survive app restarts or recovered sessions. Restart the turn to continue.",
        },
      }),
    ];

    expect(derivePendingApprovals(activities)).toEqual([]);
  });

  it("clears pending approvals once a response fails because no provider session is bound", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "approval-open-no-session",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "approval.requested",
        summary: "Command approval requested",
        tone: "approval",
        payload: {
          requestId: "req-no-session-1",
          requestKind: "command",
        },
      }),
      makeActivity({
        id: "approval-failed-no-session",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "provider.approval.respond.failed",
        summary: "Provider approval response failed",
        tone: "error",
        payload: {
          requestId: "req-no-session-1",
          detail: "No active provider session is bound to this thread.",
        },
      }),
    ];

    expect(derivePendingApprovals(activities)).toEqual([]);
  });
});

describe("derivePendingUserInputs", () => {
  it("keeps free-text questions and tool forms visible", () => {
    const question = {
      id: "details",
      header: "Details",
      question: "What should change?",
      options: [],
      multiSelect: false,
    };
    const elicitation = {
      mode: "url",
      serverName: "tool",
      message: "Connect your account",
      url: "https://example.com/connect",
    };
    const pending = derivePendingUserInputs([
      makeActivity({
        id: "text-prompt",
        kind: "user-input.requested",
        summary: "Question",
        tone: "info",
        createdAt: "2026-09-18T00:00:00Z",
        payload: { requestId: "text", questions: [question] },
      }),
      makeActivity({
        id: "tool-prompt",
        kind: "user-input.requested",
        summary: "Connect",
        tone: "info",
        createdAt: "2026-09-18T00:00:01Z",
        payload: { requestId: "tool", questions: [], elicitation },
      }),
    ]);
    expect(pending).toEqual([
      expect.objectContaining({ requestId: "text", questions: [question] }),
      expect.objectContaining({ requestId: "tool", questions: [], elicitation }),
    ]);
  });
  it("prioritizes blocking questions while keeping each group oldest first", () => {
    const question = {
      id: "approach",
      header: "Approach",
      question: "Which approach?",
      options: [{ label: "a", description: "Option A" }],
      multiSelect: false,
    };
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "user-input-passing",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "user-input.requested",
        summary: "User input requested",
        tone: "info",
        payload: { requestId: "req-passing", questions: [question], isBlocking: false },
      }),
      makeActivity({
        id: "user-input-blocking",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "user-input.requested",
        summary: "User input requested",
        tone: "info",
        payload: { requestId: "req-blocking", questions: [question] },
      }),
      makeActivity({
        id: "user-input-passing-later",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "user-input.requested",
        summary: "User input requested",
        tone: "info",
        payload: { requestId: "req-passing-later", questions: [question], isBlocking: false },
      }),
      makeActivity({
        id: "user-input-blocking-later",
        createdAt: "2026-02-23T00:00:04.000Z",
        kind: "user-input.requested",
        summary: "User input requested",
        tone: "info",
        payload: { requestId: "req-blocking-later", questions: [question], isBlocking: true },
      }),
    ];

    const pending = derivePendingUserInputs(activities);
    expect(pending.map((input) => [input.requestId, input.isBlocking])).toEqual([
      ["req-blocking", undefined],
      ["req-blocking-later", true],
      ["req-passing", false],
      ["req-passing-later", false],
    ]);
    expect(pending.map(isBlockingUserInput)).toEqual([true, true, false, false]);
  });

  it("tracks open structured prompts and removes resolved ones", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "user-input-open",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "user-input.requested",
        summary: "User input requested",
        tone: "info",
        payload: {
          requestId: "req-user-input-1",
          questions: [
            {
              id: "sandbox_mode",
              header: "Sandbox",
              question: "Which mode should be used?",
              options: [
                {
                  label: "workspace-write",
                  description: "Allow workspace writes only",
                },
              ],
              multiSelect: true,
            },
          ],
        },
      }),
      makeActivity({
        id: "user-input-resolved",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "user-input.resolved",
        summary: "User input submitted",
        tone: "info",
        payload: {
          requestId: "req-user-input-2",
          answers: {
            sandbox_mode: "workspace-write",
          },
        },
      }),
      makeActivity({
        id: "user-input-open-2",
        createdAt: "2026-02-23T00:00:01.500Z",
        kind: "user-input.requested",
        summary: "User input requested",
        tone: "info",
        payload: {
          requestId: "req-user-input-2",
          questions: [
            {
              id: "approval",
              header: "Approval",
              question: "Continue?",
              options: [
                {
                  label: "yes",
                  description: "Continue execution",
                },
              ],
              multiSelect: false,
            },
          ],
        },
      }),
    ];

    expect(derivePendingUserInputs(activities)).toEqual([
      {
        requestId: "req-user-input-1",
        createdAt: "2026-02-23T00:00:01.000Z",
        questions: [
          {
            id: "sandbox_mode",
            header: "Sandbox",
            question: "Which mode should be used?",
            options: [
              {
                label: "workspace-write",
                description: "Allow workspace writes only",
              },
            ],
            multiSelect: true,
          },
        ],
      },
    ]);
  });

  it("clears stale pending user-input prompts when the provider reports an orphaned request", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "user-input-open-stale",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "user-input.requested",
        summary: "User input requested",
        tone: "info",
        payload: {
          requestId: "req-user-input-stale-1",
          questions: [
            {
              id: "sandbox_mode",
              header: "Sandbox",
              question: "Which mode should be used?",
              options: [
                {
                  label: "workspace-write",
                  description: "Allow workspace writes only",
                },
              ],
              multiSelect: false,
            },
          ],
        },
      }),
      makeActivity({
        id: "user-input-failed-stale",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "provider.user-input.respond.failed",
        summary: "Provider user input response failed",
        tone: "error",
        payload: {
          requestId: "req-user-input-stale-1",
          detail: "Unknown pending Codex user input request: req-user-input-stale-1",
        },
      }),
    ];

    expect(derivePendingUserInputs(activities)).toEqual([]);
  });

  it("clears pending user-input prompts once a response fails because no provider session is bound", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "user-input-open-no-session",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "user-input.requested",
        summary: "User input requested",
        tone: "info",
        payload: {
          requestId: "req-user-input-no-session-1",
          questions: [
            {
              id: "notification_level",
              header: "Alerts",
              question: "Which notification level should be used?",
              options: [
                {
                  label: "Important only",
                  description: "Failures and approvals",
                },
              ],
              multiSelect: false,
            },
          ],
        },
      }),
      makeActivity({
        id: "user-input-failed-no-session",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "provider.user-input.respond.failed",
        summary: "Provider user input response failed",
        tone: "error",
        payload: {
          requestId: "req-user-input-no-session-1",
          detail: "No active provider session is bound to this thread.",
        },
      }),
    ];

    expect(derivePendingUserInputs(activities)).toEqual([]);
  });

  it("clears pending user-input prompts expired by the server after a session stop", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "user-input-open-expired",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "user-input.requested",
        summary: "User input requested",
        tone: "info",
        payload: {
          requestId: "req-user-input-expired-1",
          questions: [
            {
              id: "notification_level",
              header: "Alerts",
              question: "Which notification level should be used?",
              options: [
                {
                  label: "Important only",
                  description: "Failures and approvals",
                },
              ],
              multiSelect: false,
            },
          ],
        },
      }),
      makeActivity({
        id: "user-input-expired",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "user-input.resolved",
        summary: "User input request expired",
        tone: "info",
        payload: {
          requestId: "req-user-input-expired-1",
          reason: "session-stopped",
          detail: "The provider session stopped before the request was answered.",
        },
      }),
    ];

    expect(derivePendingUserInputs(activities)).toEqual([]);
  });
});

describe("deriveActivePlanState", () => {
  it("returns the latest plan update for the active turn", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "plan-old",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "turn.plan.updated",
        summary: "Plan updated",
        tone: "info",
        turnId: "turn-1",
        payload: {
          explanation: "Initial plan",
          plan: [{ step: "Inspect code", status: "pending" }],
        },
      }),
      makeActivity({
        id: "plan-latest",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "turn.plan.updated",
        summary: "Plan updated",
        tone: "info",
        turnId: "turn-1",
        payload: {
          explanation: "Refined plan",
          plan: [{ step: "Implement Codex user input", status: "inProgress" }],
        },
      }),
    ];

    expect(deriveActivePlanState(activities, TurnId.make("turn-1"))).toEqual({
      createdAt: "2026-02-23T00:00:02.000Z",
      // The refined plan shares no step with the first, so it is a new plan.
      startedAt: "2026-02-23T00:00:02.000Z",
      turnId: "turn-1",
      explanation: "Refined plan",
      steps: [
        {
          step: "Implement Codex user input",
          status: "inProgress",
          startedAt: "2026-02-23T00:00:02.000Z",
          completedAt: null,
        },
      ],
    });
  });

  it("falls back to the most recent plan from a previous turn", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "plan-from-turn-1",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "turn.plan.updated",
        summary: "Plan updated",
        tone: "info",
        turnId: "turn-1",
        payload: {
          plan: [{ step: "Write tests", status: "completed" }],
        },
      }),
    ];

    // Current turn is turn-2, which has no plan activity — should fall back to turn-1's plan
    const result = deriveActivePlanState(activities, TurnId.make("turn-2"));
    expect(result).toEqual({
      createdAt: "2026-02-23T00:00:01.000Z",
      startedAt: "2026-02-23T00:00:01.000Z",
      turnId: "turn-1",
      steps: [
        {
          step: "Write tests",
          status: "completed",
          startedAt: null,
          completedAt: "2026-02-23T00:00:01.000Z",
        },
      ],
    });
  });

  function planUpdate(
    second: number,
    turnId: string,
    plan: ReadonlyArray<{ step: string; status: string }>,
  ): OrchestrationThreadActivity {
    return makeActivity({
      id: `plan-${second}`,
      createdAt: `2026-02-23T00:00:${String(second).padStart(2, "0")}.000Z`,
      kind: "turn.plan.updated",
      tone: "info",
      turnId,
      payload: { plan },
    });
  }

  it("times each step from the updates that moved it", () => {
    const plan = deriveActivePlanState(
      [
        planUpdate(0, "turn-1", [
          { step: "Read", status: "inProgress" },
          { step: "Build", status: "pending" },
          { step: "Ship", status: "pending" },
        ]),
        planUpdate(5, "turn-1", [
          { step: "Read", status: "completed" },
          { step: "Build", status: "inProgress" },
          { step: "Ship", status: "pending" },
        ]),
        planUpdate(9, "turn-1", [
          { step: "Read", status: "completed" },
          { step: "Build", status: "completed" },
          { step: "Ship", status: "completed" },
        ]),
      ],
      TurnId.make("turn-1"),
    );

    expect(plan?.startedAt).toBe("2026-02-23T00:00:00.000Z");
    expect(plan?.steps.map(({ startedAt, completedAt }) => [startedAt, completedAt])).toEqual([
      ["2026-02-23T00:00:00.000Z", "2026-02-23T00:00:05.000Z"],
      ["2026-02-23T00:00:05.000Z", "2026-02-23T00:00:09.000Z"],
      // Ticked done without ever showing in progress: no honest duration.
      [null, "2026-02-23T00:00:09.000Z"],
    ]);
  });

  it("starts over after the plan is cleared, and never hands a twin step's time to another", () => {
    const afterClear = deriveActivePlanState(
      [
        planUpdate(0, "turn-1", [{ step: "Build", status: "inProgress" }]),
        planUpdate(5, "turn-1", []),
        planUpdate(9, "turn-1", [{ step: "Build", status: "inProgress" }]),
      ],
      TurnId.make("turn-1"),
    );
    expect(afterClear?.startedAt).toBe("2026-02-23T00:00:09.000Z");
    expect(afterClear?.steps[0]?.startedAt).toBe("2026-02-23T00:00:09.000Z");

    // A step dropped and later put back starts over too.
    const readded = deriveActivePlanState(
      [
        planUpdate(0, "turn-1", [
          { step: "Test", status: "inProgress" },
          { step: "Build", status: "pending" },
        ]),
        planUpdate(5, "turn-1", [{ step: "Build", status: "inProgress" }]),
        planUpdate(9, "turn-1", [
          { step: "Test", status: "completed" },
          { step: "Build", status: "inProgress" },
        ]),
      ],
      TurnId.make("turn-1"),
    );
    expect(readded?.steps[0]).toMatchObject({
      startedAt: null,
      completedAt: "2026-02-23T00:00:09.000Z",
    });

    const twins = deriveActivePlanState(
      [
        planUpdate(0, "turn-1", [
          { step: "Test", status: "inProgress" },
          { step: "Test", status: "pending" },
        ]),
        planUpdate(5, "turn-1", [
          { step: "Test", status: "completed" },
          { step: "Test", status: "pending" },
        ]),
        // The finished twin is dropped and the other one ticked straight to done.
        planUpdate(9, "turn-1", [{ step: "Test", status: "completed" }]),
      ],
      TurnId.make("turn-1"),
    );
    expect(twins?.steps[0]).toMatchObject({
      startedAt: null,
      completedAt: "2026-02-23T00:00:09.000Z",
    });
  });

  it("restarts the clocks when a later turn picks the plan up", () => {
    const plan = deriveActivePlanState(
      [
        planUpdate(0, "turn-1", [
          { step: "Read", status: "inProgress" },
          { step: "Build", status: "pending" },
        ]),
        planUpdate(40, "turn-2", [
          { step: "Read", status: "inProgress" },
          { step: "Build", status: "pending" },
        ]),
        planUpdate(45, "turn-2", [
          { step: "Read", status: "completed" },
          { step: "Build", status: "inProgress" },
        ]),
      ],
      TurnId.make("turn-2"),
    );

    expect(plan?.startedAt).toBe("2026-02-23T00:00:40.000Z");
    expect(plan?.steps[0]).toMatchObject({
      startedAt: "2026-02-23T00:00:40.000Z",
      completedAt: "2026-02-23T00:00:45.000Z",
    });
  });
});

describe("findLatestProposedPlan", () => {
  it("selects the later plan when its timestamp moves backward", () => {
    const plans = [10, 11].map((eventSequence) => ({
      id: `plan-${eventSequence}`,
      eventSequence,
      turnId: TurnId.make("turn-1"),
      planMarkdown: `Plan ${eventSequence}`,
      implementedAt: null,
      implementationThreadId: null,
      dismissedAt: null,
      createdAt: "2026-02-23T00:00:00.000Z",
      updatedAt: eventSequence === 10 ? "2026-02-23T00:10:00.000Z" : "2026-02-23T00:05:00.000Z",
    }));
    expect(findLatestProposedPlan(plans, "turn-1")?.id).toBe("plan-11");
    expect(findLatestProposedPlan(plans, null)?.id).toBe("plan-11");
  });

  it("prefers the latest proposed plan for the active turn", () => {
    expect(
      findLatestProposedPlan(
        [
          {
            id: "plan:thread-1:turn:turn-1",
            turnId: TurnId.make("turn-1"),
            planMarkdown: "# Older",
            implementedAt: null,
            implementationThreadId: null,
            dismissedAt: null,
            createdAt: "2026-02-23T00:00:01.000Z",
            updatedAt: "2026-02-23T00:00:01.000Z",
          },
          {
            id: "plan:thread-1:turn:turn-1",
            turnId: TurnId.make("turn-1"),
            planMarkdown: "# Latest",
            implementedAt: null,
            implementationThreadId: null,
            dismissedAt: null,
            createdAt: "2026-02-23T00:00:01.000Z",
            updatedAt: "2026-02-23T00:00:02.000Z",
          },
          {
            id: "plan:thread-1:turn:turn-2",
            turnId: TurnId.make("turn-2"),
            planMarkdown: "# Different turn",
            implementedAt: null,
            implementationThreadId: null,
            dismissedAt: null,
            createdAt: "2026-02-23T00:00:03.000Z",
            updatedAt: "2026-02-23T00:00:03.000Z",
          },
        ],
        TurnId.make("turn-1"),
      ),
    ).toEqual({
      id: "plan:thread-1:turn:turn-1",
      turnId: "turn-1",
      planMarkdown: "# Latest",
      implementedAt: null,
      implementationThreadId: null,
      dismissedAt: null,
      createdAt: "2026-02-23T00:00:01.000Z",
      updatedAt: "2026-02-23T00:00:02.000Z",
    });
  });

  it("falls back to the most recently updated proposed plan", () => {
    const latestPlan = findLatestProposedPlan(
      [
        {
          id: "plan:thread-1:turn:turn-1",
          turnId: TurnId.make("turn-1"),
          planMarkdown: "# First",
          implementedAt: null,
          implementationThreadId: null,
          dismissedAt: null,
          createdAt: "2026-02-23T00:00:01.000Z",
          updatedAt: "2026-02-23T00:00:01.000Z",
        },
        {
          id: "plan:thread-1:turn:turn-2",
          turnId: TurnId.make("turn-2"),
          planMarkdown: "# Latest",
          implementedAt: null,
          implementationThreadId: null,
          dismissedAt: null,
          createdAt: "2026-02-23T00:00:02.000Z",
          updatedAt: "2026-02-23T00:00:03.000Z",
        },
      ],
      null,
    );

    expect(latestPlan?.planMarkdown).toBe("# Latest");
  });
});

describe("hasActionableProposedPlan", () => {
  it("returns true for an unimplemented proposed plan", () => {
    expect(
      hasActionableProposedPlan({
        id: "plan-1",
        turnId: TurnId.make("turn-1"),
        planMarkdown: "# Plan",
        implementedAt: null,
        implementationThreadId: null,
        dismissedAt: null,
        createdAt: "2026-02-23T00:00:00.000Z",
        updatedAt: "2026-02-23T00:00:01.000Z",
      }),
    ).toBe(true);
  });

  it("returns false for a proposed plan already implemented elsewhere", () => {
    expect(
      hasActionableProposedPlan({
        id: "plan-1",
        turnId: TurnId.make("turn-1"),
        planMarkdown: "# Plan",
        implementedAt: "2026-02-23T00:00:02.000Z",
        implementationThreadId: ThreadId.make("thread-implement"),
        dismissedAt: null,
        createdAt: "2026-02-23T00:00:00.000Z",
        updatedAt: "2026-02-23T00:00:02.000Z",
      }),
    ).toBe(false);
  });

  it("returns false for a dismissed proposed plan", () => {
    expect(
      hasActionableProposedPlan({
        id: "plan-1",
        turnId: TurnId.make("turn-1"),
        planMarkdown: "# Plan",
        implementedAt: null,
        implementationThreadId: null,
        dismissedAt: "2026-02-23T00:00:02.000Z",
        createdAt: "2026-02-23T00:00:00.000Z",
        updatedAt: "2026-02-23T00:00:02.000Z",
      }),
    ).toBe(false);
  });
});

describe("findSidebarProposedPlan", () => {
  it("prefers the running turn source proposed plan when available on the same thread", () => {
    expect(
      findSidebarProposedPlan({
        threads: [
          {
            id: ThreadId.make("thread-1"),
            proposedPlans: [
              {
                id: "plan-1",
                turnId: TurnId.make("turn-plan"),
                planMarkdown: "# Source plan",
                implementedAt: "2026-02-23T00:00:03.000Z",
                implementationThreadId: ThreadId.make("thread-2"),
                dismissedAt: null,
                createdAt: "2026-02-23T00:00:01.000Z",
                updatedAt: "2026-02-23T00:00:02.000Z",
              },
            ],
          },
          {
            id: ThreadId.make("thread-2"),
            proposedPlans: [
              {
                id: "plan-2",
                turnId: TurnId.make("turn-other"),
                planMarkdown: "# Latest elsewhere",
                implementedAt: null,
                implementationThreadId: null,
                dismissedAt: null,
                createdAt: "2026-02-23T00:00:04.000Z",
                updatedAt: "2026-02-23T00:00:05.000Z",
              },
            ],
          },
        ],
        latestTurn: {
          turnId: TurnId.make("turn-implementation"),
          sourceProposedPlan: {
            threadId: ThreadId.make("thread-1"),
            planId: "plan-1",
          },
        },
        latestTurnSettled: false,
        threadId: ThreadId.make("thread-1"),
      }),
    ).toEqual({
      id: "plan-1",
      turnId: "turn-plan",
      planMarkdown: "# Source plan",
      implementedAt: "2026-02-23T00:00:03.000Z",
      implementationThreadId: "thread-2",
      dismissedAt: null,
      createdAt: "2026-02-23T00:00:01.000Z",
      updatedAt: "2026-02-23T00:00:02.000Z",
    });
  });

  it("falls back to the latest proposed plan once the turn is settled", () => {
    expect(
      findSidebarProposedPlan({
        threads: [
          {
            id: ThreadId.make("thread-1"),
            proposedPlans: [
              {
                id: "plan-1",
                turnId: TurnId.make("turn-plan"),
                planMarkdown: "# Older",
                implementedAt: null,
                implementationThreadId: null,
                dismissedAt: null,
                createdAt: "2026-02-23T00:00:01.000Z",
                updatedAt: "2026-02-23T00:00:02.000Z",
              },
              {
                id: "plan-2",
                turnId: TurnId.make("turn-latest"),
                planMarkdown: "# Latest",
                implementedAt: null,
                implementationThreadId: null,
                dismissedAt: null,
                createdAt: "2026-02-23T00:00:03.000Z",
                updatedAt: "2026-02-23T00:00:04.000Z",
              },
            ],
          },
        ],
        latestTurn: {
          turnId: TurnId.make("turn-implementation"),
          sourceProposedPlan: {
            threadId: ThreadId.make("thread-1"),
            planId: "plan-1",
          },
        },
        latestTurnSettled: true,
        threadId: ThreadId.make("thread-1"),
      })?.planMarkdown,
    ).toBe("# Latest");
  });
});

describe("isWholeBase64", () => {
  it("answers exactly as the whole-string base64 pattern does", () => {
    const pattern = /^[A-Za-z0-9+/]+={0,2}$/u;
    const samples = [
      "",
      "=",
      "==",
      "A",
      "A=",
      "A==",
      "A===",
      "=A",
      "A=A",
      "AB=C=",
      "AB+/09az",
      "AB-_",
      "AB\n",
      "AB=\n",
      " AB",
      "AB é",
      "AB😀",
      "...uLW518pMPMrvYRRZoMTJG",
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
    ];
    for (const sample of samples) {
      expect(isWholeBase64(sample), JSON.stringify(sample)).toBe(pattern.test(sample));
    }
  });
});

describe("deriveWorkLogEntries", () => {
  it("shows safety buffering only while its matching turn is active", () => {
    const visible = makeActivity({
      id: "safety-buffering-visible",
      kind: "provider.model.safety-buffering",
      summary: "Additional safety checks",
      tone: "thinking",
      turnId: "turn-1",
      payload: {
        detail: "This request requires additional safety checks, which can take extra time.",
        showBufferingUi: true,
        status: "inProgress",
      },
    });
    const hidden = makeActivity({
      id: "safety-buffering-hidden",
      kind: "provider.model.safety-buffering",
      summary: "Additional safety checks",
      tone: "thinking",
      turnId: "turn-1",
      payload: {
        detail: "This request requires additional safety checks, which can take extra time.",
        showBufferingUi: false,
      },
    });

    expect(deriveWorkLogEntries([visible], TurnId.make("turn-1"))).toEqual([
      expect.objectContaining({
        id: "safety-buffering-visible",
        label: "Additional safety checks",
        tone: "thinking",
        executionState: "running",
      }),
    ]);
    expect(deriveWorkLogEntries([hidden], TurnId.make("turn-1"))).toEqual([]);
    expect(deriveWorkLogEntries([visible], TurnId.make("turn-2"))).toEqual([]);
    expect(deriveWorkLogEntries([visible], null)).toEqual([]);
  });

  it("omits tool started entries and keeps completed entries", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-complete",
        createdAt: "2026-02-23T00:00:03.000Z",
        summary: "Tool call complete",
        kind: "tool.completed",
      }),
      makeActivity({
        id: "tool-start",
        createdAt: "2026-02-23T00:00:02.000Z",
        summary: "Tool call",
        kind: "tool.started",
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["tool-start"]);
    expect(entries[0]).toMatchObject({
      createdAt: "2026-02-23T00:00:02.000Z",
      completedAt: "2026-02-23T00:00:03.000Z",
    });
  });

  it("marks subagent task rows and leaves background command tasks unmarked", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "agent-spawn",
        createdAt: "2026-02-23T00:00:00.000Z",
        kind: "tool.started",
        summary: "Subagent task started",
        tone: "tool",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "inProgress",
          title: "Subagent task",
          toolCallId: "toolu_agent_spawn",
          data: { toolName: "Task", input: { subagent_type: "general-purpose" } },
        },
      }),
      makeActivity({
        id: "agent-progress",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "task.progress",
        summary: "Task progress",
        tone: "thinking",
        payload: {
          taskId: "task-agent-1",
          detail: "Running List source structure of server and web apps",
          toolUseId: "toolu_agent_spawn",
          subagentType: "general-purpose",
        },
      }),
      makeActivity({
        id: "agent-complete",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "task.completed",
        summary: "Task completed",
        tone: "info",
        // task.completed omits subagentType; membership comes from the
        // taskId seen with one earlier.
        payload: {
          taskId: "task-agent-1",
          status: "completed",
          detail: "Running Inspect contracts",
          toolUseId: "toolu_agent_spawn",
        },
      }),
      makeActivity({
        id: "command-progress",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "task.progress",
        summary: "Task progress",
        tone: "thinking",
        payload: {
          taskId: "task-bash-1",
          detail: "Running npm run build",
          toolUseId: "toolu_bash_bg",
        },
      }),
      makeActivity({
        id: "plain-tool",
        createdAt: "2026-02-23T00:00:04.000Z",
        kind: "tool.started",
        summary: "Read file",
        tone: "tool",
      }),
    ]);

    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    // The spawn row learns which agents it launched, for on-demand
    // transcript fetches.
    expect(byId.get("agent-spawn")?.spawnedAgentIds).toEqual(["task-agent-1"]);
    expect(byId.get("agent-progress")?.subagentTask).toEqual({
      subagentType: "general-purpose",
      toolUseId: "toolu_agent_spawn",
    });
    expect(byId.get("agent-complete")?.subagentTask).toEqual({
      subagentType: null,
      toolUseId: "toolu_agent_spawn",
    });
    expect(byId.get("command-progress")?.subagentTask).toBeUndefined();
    expect(byId.get("plain-tool")?.subagentTask).toBeUndefined();
  });

  it("omits passive MCP auth startup failures from the work log", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "mcp-startup-failed",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "mcp.status.updated",
        summary: "MCP startup failed",
        tone: "warning",
        payload: {
          status: {
            name: "supabase",
            status: "failed",
            error: "The supabase MCP server is not logged in. Run `codex mcp login supabase`.",
          },
        },
      }),
    ]);

    expect(entries).toEqual([]);
  });

  it("omits provider-aware Claude MCP auth startup failures from the work log", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "claude-mcp-startup-failed",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "mcp.status.updated",
        summary: "MCP startup failed",
        tone: "warning",
        payload: {
          provider: "claudeAgent",
          providerInstanceId: "claude-work",
          status: {
            name: "supabase",
            status: "Needs authentication",
            error: "The supabase MCP server needs authentication.",
          },
        },
      }),
    ]);

    expect(entries).toEqual([]);
  });

  it("shows a hook only when it fails", () => {
    const hook = (id: string, outcome: "success" | "error") => [
      makeActivity({
        id: `${id}-started`,
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "hook.started",
        summary: "SessionStart hook started",
        tone: "tool",
        payload: { hookId: id, hookName: "SessionStart:startup", hookEvent: "SessionStart" },
      }),
      makeActivity({
        id: `${id}-progress`,
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "hook.progress",
        summary: "Hook output",
        tone: "warning",
        payload: { hookId: id, status: "inProgress", stderr: "warming up" },
      }),
      makeActivity({
        id: `${id}-completed`,
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "hook.completed",
        summary: outcome === "success" ? "SessionStart hook completed" : "SessionStart hook failed",
        tone: outcome === "success" ? "tool" : "error",
        payload: {
          hookId: id,
          hookEvent: "SessionStart",
          outcome,
          status: outcome === "success" ? "completed" : "failed",
          ...(outcome === "error" ? { detail: "node: command not found" } : {}),
        },
      }),
    ];

    expect(deriveWorkLogEntries(hook("hook-ok", "success"))).toEqual([]);
    expect(deriveWorkLogEntries(hook("hook-bad", "error"))).toEqual([
      expect.objectContaining({
        id: "hook-bad-completed",
        label: "SessionStart hook failed",
        tone: "error",
        detail: "node: command not found",
      }),
    ]);
  });

  it("omits task.started but shows task.progress and task.completed", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "task-start",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "task.started",
        summary: "default task started",
        tone: "info",
      }),
      makeActivity({
        id: "task-progress",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "task.progress",
        summary: "Updating files",
        tone: "info",
      }),
      makeActivity({
        id: "task-complete",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "task.completed",
        summary: "Task completed",
        tone: "info",
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["task-progress", "task-complete"]);
  });

  it("shows provider lifecycle rows in work activity", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "provider-preparing",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "provider.turn.preparing",
        summary: "Preparing provider turn",
        tone: "info",
        payload: {
          phase: "preparing",
          detail: "Preparing context and provider session before handing off to the provider",
        },
      }),
      makeActivity({
        id: "provider-started",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "provider.turn.started",
        summary: "Waiting for model response",
        tone: "thinking",
        payload: {
          phase: "waiting-for-model",
          detail: "Provider accepted the turn and is preparing a response",
        },
        turnId: "turn-1",
      }),
    ]);

    expect(entries).toMatchObject([
      {
        id: "provider-preparing",
        label: "Preparing provider turn",
        detail: "Preparing context and provider session before handing off to the provider",
        providerLifecyclePhase: "preparing",
        tone: "info",
      },
      {
        id: "provider-started",
        label: "Waiting for model response",
        detail: "Provider accepted the turn and is preparing a response",
        providerLifecyclePhase: "waiting-for-model",
        tone: "thinking",
        turnId: "turn-1",
      },
    ]);
    expect(entries[1]?.executionState).toBeUndefined();
  });

  it("uses payload summary as label for task entries when available", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "task-progress-with-summary",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "task.progress",
        summary: "Reasoning update",
        tone: "info",
        payload: { summary: "Searching for API endpoints" },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries[0]?.label).toBe("Searching for API endpoints");
  });

  it("shows thinking progress entries from provider reasoning summaries", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "thinking-progress",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "thinking.progress",
        summary: "Thinking",
        tone: "thinking",
        payload: { summary: "Checking the event projection path" },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries[0]?.label).toBe("Checking the event projection path");
    expect(entries[0]?.tone).toBe("thinking");
  });

  it("marks reasoning lifecycle activity as active thinking work", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "thinking-started",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "thinking.progress",
        summary: "Thinking",
        tone: "thinking",
        payload: {
          status: "inProgress",
          detail: "Working through the next step",
          redacted: true,
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries[0]?.label).toBe("Thinking");
    expect(entries[0]?.detail).toBe("Working through the next step");
    expect(entries[0]?.tone).toBe("thinking");
    expect(entries[0]?.executionState).toBe("running");
  });

  it("adds inferred review context to generic thinking after a command", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-completed",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.completed",
        summary: "Ran command",
        tone: "tool",
        payload: {
          itemType: "command_execution",
          toolCallId: "cmd-1",
          title: "Ran command",
          detail: "bun lint",
        },
      }),
      makeActivity({
        id: "thinking-started",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "thinking.progress",
        summary: "Thinking",
        tone: "thinking",
        payload: {
          status: "inProgress",
          detail: "Working through the next step",
          redacted: true,
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries[1]?.label).toBe("Thinking");
    expect(entries[1]?.detail).toBe("Reviewing command output");
  });

  it("does not infer command review context from a previous turn", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "previous-command",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.completed",
        summary: "Ran command",
        tone: "tool",
        payload: {
          itemType: "command_execution",
          toolCallId: "cmd-1",
          title: "Ran command",
          detail: "bun lint",
        },
        turnId: "turn-1",
      }),
      makeActivity({
        id: "provider-started",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "provider.turn.started",
        summary: "Waiting for model response",
        tone: "thinking",
        payload: {
          phase: "waiting-for-model",
          detail: "Provider accepted the turn and is preparing a response",
        },
        turnId: "turn-2",
      }),
      makeActivity({
        id: "thinking-started",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "thinking.progress",
        summary: "Thinking",
        tone: "thinking",
        payload: {
          status: "inProgress",
          detail: "Working through the next step",
          redacted: true,
        },
        turnId: "turn-2",
      }),
    ]);

    const thinkingEntry = entries.find((entry) => entry.id === "thinking-started");
    expect(thinkingEntry?.detail).toBe("Working through the next step");
  });

  it("collapses reasoning lifecycle rows and hides completed redacted thinking", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "thinking-started",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "thinking.progress",
        summary: "Thinking",
        tone: "thinking",
        payload: {
          status: "inProgress",
          sourceItemType: "reasoning",
          detail: "Working through the next step",
          redacted: true,
        },
      }),
      makeActivity({
        id: "thinking-completed",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "thinking.progress",
        summary: "Thinking",
        tone: "thinking",
        payload: {
          status: "completed",
          sourceItemType: "reasoning",
          detail: "Working through the next step",
          redacted: true,
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(0);
  });

  it("keeps provider reasoning summary rows after completion", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "thinking-started",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "thinking.progress",
        summary: "Thinking",
        tone: "thinking",
        payload: {
          status: "inProgress",
          reasoningItemId: "reasoning-1",
          detail: "Working through the next step",
          redacted: true,
        },
      }),
      makeActivity({
        id: "thinking-completed",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "thinking.progress",
        summary: "Thinking",
        tone: "thinking",
        payload: {
          status: "completed",
          reasoningItemId: "reasoning-1",
          detail: "Checking the event projection path",
          summary: "Checking the event projection path",
          redacted: false,
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.label).toBe("Checking the event projection path");
    expect(entries[0]?.executionState).toBe("completed");
  });

  it("collapses live command output updates into the active tool row", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-start",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.started",
        summary: "Ran command started",
        payload: {
          itemType: "command_execution",
          toolCallId: "cmd-1",
          title: "Ran command",
          detail: "bun lint",
        },
      }),
      makeActivity({
        id: "tool-output",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.output.updated",
        summary: "Command output",
        payload: {
          itemType: "command_execution",
          toolCallId: "cmd-1",
          status: "inProgress",
          title: "Command output",
          detail: "linting files",
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.id).toBe("tool-start");
    expect(entries[0]?.detail).toBe("linting files");
    expect(entries[0]?.executionState).toBe("running");
  });

  it("does not treat streamed command output as the command preview", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-output",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.output.updated",
        summary: "Command output",
        payload: {
          itemType: "command_execution",
          toolCallId: "cmd-1",
          status: "inProgress",
          title: "Command output",
          detail: "231: delta: string,\n232: ): BufferedActivityStream {",
          byteCount: 96,
          lineCount: 2,
          truncated: false,
          streamKind: "command_output",
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.command).toBeUndefined();
    expect(entries[0]?.detail).toBe("2 output lines");
    expect(entries[0]?.executionState).toBe("running");
  });

  it("does not keep unpaired command output marked as running", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-output-unpaired",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.output.updated",
        summary: "Command output",
        payload: {
          itemType: "command_execution",
          status: "inProgress",
          title: "Command output",
          detail: '"name":"threadlines-transition","description":"Threadlines fork separation"',
          byteCount: 128,
          lineCount: 1,
          truncated: false,
          streamKind: "command_output",
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.command).toBeUndefined();
    expect(entries[0]?.detail).toBe("1 output line");
    expect(entries[0]?.executionState).toBeUndefined();
  });

  it("uses payload detail as label for task.completed and preserves error tone", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "task-completed-failed",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "task.completed",
        summary: "Task failed",
        tone: "error",
        payload: { detail: "Failed to deploy changes" },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries[0]?.label).toBe("Failed to deploy changes");
    expect(entries[0]?.tone).toBe("error");
  });

  it("keeps activities from previous turns in the work log", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({ id: "turn-1", turnId: "turn-1", summary: "Tool call", kind: "tool.started" }),
      makeActivity({
        id: "turn-2",
        turnId: "turn-2",
        summary: "Tool call complete",
        kind: "tool.completed",
      }),
      makeActivity({ id: "no-turn", summary: "Checkpoint captured", tone: "info" }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["turn-1", "turn-2"]);
  });

  it("excludes fork context activities from the generic work log", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "fork-context",
        kind: "thread.fork.context",
        summary: "Fork context carried over",
        tone: "info",
      }),
    ]);

    expect(entries).toEqual([]);
  });

  it("keeps generated image previews from previous turns", () => {
    const imageBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "old-command",
        createdAt: "2026-02-23T00:00:01.000Z",
        turnId: "turn-1",
        summary: "Ran command",
        kind: "tool.completed",
      }),
      makeActivity({
        id: "old-image",
        createdAt: "2026-02-23T00:00:02.000Z",
        turnId: "turn-1",
        summary: "Image view",
        kind: "tool.completed",
        payload: {
          itemType: "image_view",
          title: "Image view",
          data: {
            item: {
              id: "ig_old",
              result: imageBase64,
              savedPath: "C:\\Users\\wilfr\\.codex\\generated_images\\logo.png",
              type: "imageGeneration",
            },
          },
        },
      }),
      makeActivity({
        id: "new-command",
        createdAt: "2026-02-23T00:00:03.000Z",
        turnId: "turn-2",
        summary: "Ran command",
        kind: "tool.completed",
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["old-command", "old-image", "new-command"]);
    expect(entries[1]?.images?.[0]).toMatchObject({
      id: "ig_old",
      name: "logo.png",
      previewUrl: `data:image/png;base64,${imageBase64}`,
    });
  });

  it("retains command output tail and exit code on the command row", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-start",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.started",
        summary: "Command run started",
        payload: {
          itemType: "command_execution",
          toolCallId: "cmd-1",
          title: "Command run",
          detail: "rm does-not-exist.ts",
        },
      }),
      makeActivity({
        id: "tool-output",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.output.updated",
        summary: "Command output",
        payload: {
          itemType: "command_execution",
          toolCallId: "cmd-1",
          status: "inProgress",
          title: "Command output",
          detail:
            "rm: cannot remove 'does-not-exist.ts': No such file or directory\n<exited with exit code 1>",
          byteCount: 64,
          lineCount: 2,
          truncated: false,
          streamKind: "command_output",
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.outputPreview).toBe(
      "rm: cannot remove 'does-not-exist.ts': No such file or directory",
    );
    expect(entries[0]?.exitCode).toBe(1);
  });

  it("keeps Claude's own label and full command for a shell call", () => {
    const fullCommand =
      "cd /c/repo && gh pr view 292 --json number,headRefName,state,mergeStateStatus,autoMergeRequest";
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "bash-done",
        kind: "tool.completed",
        summary: "Command run",
        payload: {
          itemType: "command_execution",
          toolCallId: "toolu_1",
          title: "Command run",
          detail: "cd /c/repo && gh pr view 292 --json number,head...",
          data: {
            toolName: "Bash",
            input: { command: fullCommand, description: "Check both PRs' branches on GitHub" },
          },
        },
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.command).toBe(fullCommand);
    expect(entries[0]?.description).toBe("Check both PRs' branches on GitHub");
  });

  it("folds a command's background task completion into the command", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "bash-output",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.output.updated",
        summary: "Command output",
        payload: {
          itemType: "command_execution",
          toolCallId: "toolu_1",
          status: "inProgress",
          title: "Command output",
          detail:
            "Command running in background with ID: b1. Output is being written to: C:/tmp/b1.output",
          streamKind: "command_output",
        },
      }),
      makeActivity({
        id: "bash-done",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.completed",
        summary: "Command run",
        payload: {
          itemType: "command_execution",
          toolCallId: "toolu_1",
          title: "Command run",
          detail: "pnpm test",
          data: { toolName: "Bash", input: { command: "pnpm test", description: "Run tests" } },
        },
      }),
      makeActivity({
        id: "task-started",
        createdAt: "2026-02-23T00:00:01.500Z",
        kind: "task.started",
        summary: "local_bash task started",
        tone: "info",
        payload: {
          taskId: "b1",
          taskType: "local_bash",
          detail: "Run tests",
          toolUseId: "toolu_1",
        },
      }),
      makeActivity({
        id: "task-done",
        createdAt: "2026-02-23T00:00:40.000Z",
        kind: "task.completed",
        summary: "Task failed",
        tone: "error",
        payload: { taskId: "b1", status: "failed", detail: "Run tests", toolUseId: "toolu_1" },
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      command: "pnpm test",
      executionState: "failed",
      completedAt: "2026-02-23T00:00:40.000Z",
    });
  });

  it("leaves a background command without a result until its task ends", () => {
    const activitiesFor = (reply: string, taskStatus?: string, call?: object) => [
      makeActivity({
        id: "bash-output",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.output.updated",
        summary: "Command output",
        payload: {
          itemType: "command_execution",
          toolCallId: "toolu_1",
          status: "inProgress",
          title: "Command output",
          detail: reply,
          streamKind: "command_output",
        },
      }),
      makeActivity({
        id: "bash-done",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.completed",
        summary: "Command run",
        payload: {
          itemType: "command_execution",
          toolCallId: "toolu_1",
          title: "Command run",
          detail: "pnpm test",
          data: {
            toolName: "Bash",
            input: { command: "pnpm test", description: "Run tests" },
            ...(call ?? { result: { type: "tool_result", content: reply } }),
          },
        },
      }),
      ...(taskStatus
        ? [
            makeActivity({
              id: "task-done",
              createdAt: "2026-02-23T00:00:40.000Z",
              kind: "task.completed",
              summary: "Task ended",
              payload: { taskId: "b1", status: taskStatus, toolUseId: "toolu_1" },
            }),
          ]
        : []),
    ];
    const states = (activities: ReadonlyArray<OrchestrationThreadActivity>) =>
      deriveWorkLogEntries(activities).map((entry) => [entry.executionState, entry.unfinished]);
    const entryAfter = (reply: string, taskStatus?: string) =>
      states(activitiesFor(reply, taskStatus));

    for (const reply of [
      "Command running in background with ID: b1. Output is being written to: /tmp/b1.output",
      "Command was manually backgrounded by user with ID: b1. Output is being written to: /tmp/b1",
      "Command did not complete within its 60s timeout and was moved to the background (ID: b1).",
    ]) {
      expect(entryAfter(reply)).toEqual([["completed", "running"]]);
      expect(entryAfter(reply, "completed")).toEqual([["completed", undefined]]);
      expect(entryAfter(reply, "failed")).toEqual([["failed", undefined]]);
      expect(entryAfter(reply, "stopped")).toEqual([["completed", "stopped"]]);
      // What it printed before its timeout ran out comes first.
      expect(entryAfter(`${"line\n".repeat(2_000)}${reply}`)).toEqual([["completed", "running"]]);
      // A thread moved to another computer has no output of its own.
      const moved = activitiesFor(reply).filter(({ kind }) => kind !== "tool.output.updated");
      expect(states(moved)).toEqual([["completed", "running"]]);
    }
    // OpenCode's notice comes first, with long advice to the agent after it.
    const notice = `Command moved to the background (shell ID: sh_1).\nPID: 7\n${"advice ".repeat(200)}`;
    const openCode = (reply: string, taskStatus?: string) =>
      activitiesFor(reply, taskStatus, { item: { command: "pnpm test", backgrounded: true } });
    expect(entryAfter(notice)).toEqual([["completed", "running"]]);
    // A thread that was moved, or a version that words its notice another way.
    expect(states(openCode("Still going."))).toEqual([["completed", "running"]]);
    expect(states(openCode(notice, "completed"))).toEqual([["completed", undefined]]);
    expect(states(openCode(notice, "failed"))).toEqual([["failed", undefined]]);
    expect(states(openCode(notice, "stopped"))).toEqual([["completed", "stopped"]]);
    // Its own output, about something else.
    for (const output of [
      "ok: tells when a command was moved to the background",
      "Command queue was moved to the background\nTests  3 passed (3)",
    ]) {
      expect(entryAfter(output)).toEqual([["completed", undefined]]);
    }
  });

  it("keeps a foreground command's own result when its task disagrees", () => {
    // The build worked and the final `grep -c` counted nothing, which fails
    // the task but not the command.
    const command = "npm run build && ls dist/assets | grep -ci art-lab";
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "bash-started",
        createdAt: "2026-02-23T00:00:04.000Z",
        kind: "tool.started",
        summary: "Command run started",
        payload: {
          itemType: "command_execution",
          toolCallId: "toolu_2",
          status: "inProgress",
          title: "Command run",
          detail: "Bash",
        },
      }),
      makeActivity({
        id: "task-started",
        createdAt: "2026-02-23T00:00:05.000Z",
        kind: "task.started",
        summary: "local_bash task started",
        tone: "info",
        payload: { taskId: "b2", taskType: "local_bash", detail: "Build", toolUseId: "toolu_2" },
      }),
      makeActivity({
        id: "task-done",
        createdAt: "2026-02-23T00:00:30.000Z",
        kind: "task.completed",
        summary: "Task failed",
        tone: "error",
        payload: { taskId: "b2", status: "failed", detail: "Build", toolUseId: "toolu_2" },
      }),
      makeActivity({
        id: "bash-output",
        createdAt: "2026-02-23T00:00:30.100Z",
        kind: "tool.output.updated",
        summary: "Command output",
        payload: {
          itemType: "command_execution",
          toolCallId: "toolu_2",
          status: "inProgress",
          title: "Command output",
          detail: "dist/assets/index.js 173.66 kB\n0",
          streamKind: "command_output",
        },
      }),
      makeActivity({
        id: "bash-done",
        createdAt: "2026-02-23T00:00:30.100Z",
        kind: "tool.completed",
        summary: "Command run",
        payload: {
          itemType: "command_execution",
          toolCallId: "toolu_2",
          status: "completed",
          title: "Command run",
          detail: command,
          data: { toolName: "Bash", input: { command, description: "Build" } },
        },
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ command, executionState: "completed" });
  });

  it("lifts the leading exit-code line out of Claude bash failure output", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-output",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.output.updated",
        summary: "Command output",
        payload: {
          itemType: "command_execution",
          toolCallId: "cmd-1",
          status: "inProgress",
          title: "Command output",
          detail: "Exit code 127\n/usr/bin/bash: line 1: Remove-Item: command not found",
          byteCount: 64,
          lineCount: 2,
          truncated: false,
          streamKind: "command_output",
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.outputPreview).toBe("/usr/bin/bash: line 1: Remove-Item: command not found");
    expect(entries[0]?.exitCode).toBe(127);
  });

  it("omits account telemetry entries", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "rate-limits",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "account.rate-limits.updated",
        summary: "Rate limits updated",
        tone: "info",
      }),
      makeActivity({
        id: "account",
        createdAt: "2026-02-23T00:00:01.500Z",
        kind: "account.updated",
        summary: "Account updated",
        tone: "info",
      }),
      makeActivity({
        id: "tool-complete",
        createdAt: "2026-02-23T00:00:02.000Z",
        summary: "Ran command",
        tone: "tool",
        kind: "tool.completed",
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["tool-complete"]);
  });

  it("omits checkpoint captured info entries", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "checkpoint",
        createdAt: "2026-02-23T00:00:01.000Z",
        summary: "Checkpoint captured",
        tone: "info",
      }),
      makeActivity({
        id: "tool-complete",
        createdAt: "2026-02-23T00:00:02.000Z",
        summary: "Ran command",
        tone: "tool",
        kind: "tool.completed",
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["tool-complete"]);
  });

  it("omits ExitPlanMode lifecycle entries once the plan card is shown", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "exit-plan-updated",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          detail: 'ExitPlanMode: {"allowedPrompts":[{"tool":"Bash","prompt":"run tests"}]}',
        },
      }),
      makeActivity({
        id: "exit-plan-completed",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Tool call",
        payload: {
          detail: "ExitPlanMode: {}",
        },
      }),
      makeActivity({
        id: "real-work-log",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          detail: "Bash: bun test",
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["real-work-log"]);
  });

  it("omits TodoWrite lifecycle entries covered by the plan progress UI", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "todo-write",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.completed",
        summary: "Update todos",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Update todos",
          detail: "1/3 · Wire stats into rows",
          data: { toolName: "TodoWrite", input: { todos: [] } },
        },
      }),
      makeActivity({
        id: "real-work-log",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          detail: "bun test",
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["real-work-log"]);
  });

  it("omits task tracker tool entries covered by the plan progress UI", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "task-create",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.completed",
        summary: "Update tasks",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Update tasks",
          detail: "Add task: Wire stats into rows",
          data: { toolName: "TaskCreate", input: { subject: "Wire stats into rows" } },
        },
      }),
      makeActivity({
        id: "task-update",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Update tasks",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Update tasks",
          detail: "Task #1 completed",
          data: { toolName: "TaskUpdate", input: { taskId: "1", status: "completed" } },
        },
      }),
      makeActivity({
        id: "task-list",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "tool.completed",
        summary: "Tasks",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tasks",
          detail: "Task list",
          data: { toolName: "TaskList", input: {} },
        },
      }),
      makeActivity({
        id: "real-work-log",
        createdAt: "2026-02-23T00:00:04.000Z",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          detail: "bun test",
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["real-work-log"]);
  });

  it("collects Claude snake_case file paths and provider diff stats", () => {
    const filePath = "C:\\Users\\Will\\Desktop\\Projects\\badcode\\apps\\web\\src\\store.ts";
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "claude-edit",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.completed",
        summary: "File change",
        payload: {
          itemType: "file_change",
          toolCallId: "toolu_1",
          title: "File change",
          detail: "apps/web/src/store.ts",
          data: {
            toolName: "Edit",
            input: {
              file_path: filePath,
              old_string: "a",
              new_string: "b",
            },
            changes: [{ path: filePath, kind: "update", additions: 8, deletions: 1 }],
          },
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.changedFiles).toEqual([filePath]);
    expect(entries[0]?.changedFileStats).toEqual([
      { path: filePath, kind: "update", additions: 8, deletions: 1 },
    ]);
  });

  it("derives diff stats from Codex unified diff payloads", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "codex-patch",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "File change",
        payload: {
          itemType: "file_change",
          toolCallId: "item-1",
          title: "File change",
          data: {
            changes: [
              {
                path: "apps/web/src/store.ts",
                kind: { type: "update" },
                diff: [
                  "--- a/apps/web/src/store.ts",
                  "+++ b/apps/web/src/store.ts",
                  "@@ -1,3 +1,4 @@",
                  " context",
                  "-old line",
                  "+new line",
                  "+added line",
                ].join("\n"),
              },
            ],
          },
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.changedFileStats).toEqual([
      { path: "apps/web/src/store.ts", kind: "update", additions: 2, deletions: 1 },
    ]);
  });

  it("does not treat read-only tool path arguments as changed files", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "claude-grep",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.completed",
        summary: "Search",
        payload: {
          itemType: "dynamic_tool_call",
          toolCallId: "toolu_2",
          title: "Search",
          detail: "formatActionHeading in apps/web/src",
          data: {
            toolName: "Grep",
            input: {
              pattern: "formatActionHeading",
              path: "C:\\Users\\Will\\Desktop\\Projects\\badcode\\apps\\web\\src",
            },
          },
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.changedFiles).toBeUndefined();
  });

  it("shows a resend after a stale sign-in as one plain line", () => {
    const message =
      "Restarted Codex and sent your message again: its sign-in in this chat had gone stale.";
    const [entry] = deriveWorkLogEntries(
      [
        makeActivity({
          id: "sign-in-resend",
          kind: "runtime.warning",
          summary: "Runtime warning",
          tone: "info",
          payload: { message, warningKind: "sign-in-resend", provider: "codex" },
        }),
      ],
      undefined,
    );
    expect(entry?.label).toBe(message);
    expect(entry?.detail).toBeUndefined();
  });

  it("shows a key hidden from the agent's output as its line with the advice under it", () => {
    const message = "Hid STRIPE_SECRET_KEY in the agent's output";
    const [entry] = deriveWorkLogEntries(
      [
        makeActivity({
          id: "secret-hidden",
          kind: "runtime.warning",
          summary: "Runtime warning",
          tone: "warning",
          payload: {
            message,
            warningKind: "secret-hidden",
            detail: "The agent may have seen it. Replace the key if that matters.",
          },
        }),
      ],
      undefined,
    );
    expect(entry?.label).toBe(message);
    expect(entry?.detail).toBe("The agent may have seen it. Replace the key if that matters.");
  });

  it("collapses repeated api-retry warnings into one updating row", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "retry-1",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "runtime.warning",
        summary: "Runtime warning",
        tone: "warning",
        turnId: "turn-1",
        payload: {
          message: "Claude API rate limited, retrying in 4s (attempt 1/10)",
          warningKind: "api-retry",
        },
      }),
      makeActivity({
        id: "tool-between",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Ran command",
        turnId: "turn-1",
        payload: {
          itemType: "command_execution",
          detail: "bun test",
        },
      }),
      makeActivity({
        id: "retry-2",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "runtime.warning",
        summary: "Runtime warning",
        tone: "warning",
        turnId: "turn-1",
        payload: {
          message: "Claude API rate limited, retrying in 8s (attempt 2/10)",
          warningKind: "api-retry",
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    const warningEntries = entries.filter((entry) => entry.tone === "warning");
    expect(warningEntries).toHaveLength(1);
    expect(warningEntries[0]?.label).toBe("Claude API rate limited, retrying in 8s (attempt 2/10)");
  });

  it("drops connection retries once the provider answers again in that turn", () => {
    const retry = (id: string, createdAt: string, attempt: number) =>
      makeActivity({
        id,
        createdAt,
        kind: "runtime.warning",
        summary: "Runtime warning",
        tone: "warning",
        turnId: "turn-1",
        payload: {
          message: `Claude API connection issue, retrying in 2s (attempt ${attempt}/10)`,
          warningKind: "api-retry",
        },
      });
    const entries = deriveWorkLogEntries([
      retry("retry-1", "2026-02-23T00:00:01.000Z", 1),
      retry("retry-2", "2026-02-23T00:00:03.000Z", 2),
      makeActivity({
        id: "usage",
        createdAt: "2026-02-23T00:00:09.000Z",
        kind: "context-window.updated",
        summary: "Context window updated",
        tone: "info",
        turnId: "turn-1",
      }),
    ]);

    expect(entries.filter((entry) => entry.tone === "warning")).toEqual([]);
  });

  it("hides the Claude SDK's own diagnostics", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "diagnostic",
        kind: "runtime.error",
        summary: "Runtime error",
        tone: "error",
        turnId: "turn-1",
        payload: {
          message: "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null",
        },
      }),
    ]);

    expect(entries).toEqual([]);
  });

  it("attaches a provider auth reconnect action to authentication runtime errors", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "claude-auth-error",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "runtime.error",
        summary: "Authentication required",
        tone: "error",
        turnId: "turn-1",
        payload: {
          provider: "claudeAgent",
          class: "authentication_error",
          message: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
        },
      }),
    ]);

    expect(entry?.authReconnect).toEqual({
      provider: "claudeAgent",
      command: "claude auth login",
      message: "Failed to authenticate. API Error: 401 Invalid authentication credentials",
    });
  });

  it("attaches a provider auth reconnect action to Claude slash-login runtime errors", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "claude-slash-login-error",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "runtime.error",
        summary: "Runtime error",
        tone: "error",
        turnId: "turn-1",
        payload: {
          provider: "claudeAgent",
          class: "provider_error",
          message: "Not logged in • Please run /login",
        },
      }),
    ]);

    expect(entry?.authReconnect).toEqual({
      provider: "claudeAgent",
      command: "claude auth login",
      message: "Not logged in • Please run /login",
    });
  });

  it("attaches a Codex auth reconnect action to unauthenticated runtime errors", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "codex-auth-error",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "runtime.error",
        summary: "Runtime error",
        tone: "error",
        turnId: "turn-1",
        payload: {
          provider: "codex",
          class: "provider_error",
          message: "Not logged in Run `codex login` in a terminal, then retry.",
        },
      }),
    ]);

    expect(entry?.authReconnect).toEqual({
      provider: "codex",
      command: "codex login",
      message: "Not logged in Run `codex login` in a terminal, then retry.",
    });
  });

  it("renders tagged Codex stream retries as provider transport status", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "codex-retry",
        kind: "runtime.warning",
        summary: "Runtime warning",
        tone: "warning",
        turnId: "turn-1",
        payload: {
          message: "Reconnecting... 1/5",
          provider: "codex",
          warningKind: "api-retry",
          detail: {
            error: {
              message: "Reconnecting... 1/5",
              additionalDetails:
                "stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)",
            },
            willRetry: true,
          },
        },
      }),
    ]);

    expect(entry).toMatchObject({
      id: "codex-retry",
      label: "Codex stream reconnecting 1/5",
      detail: "Network error while connecting to the Codex responses endpoint.",
      tone: "warning",
    });
  });

  it("renders Codex transport fallback warnings as recovery status", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "codex-fallback",
        kind: "runtime.warning",
        summary: "Runtime warning",
        tone: "warning",
        payload: {
          message:
            "Falling back from WebSockets to HTTPS transport. stream disconnected before completion: IO error: received fatal alert: BadRecordMac",
        },
      }),
    ]);

    expect(entry).toMatchObject({
      id: "codex-fallback",
      label: "Codex switched to HTTPS transport",
      detail:
        "After repeated stream disconnects, Codex continued the turn over HTTPS. Last error: TLS stream error (BadRecordMac) interrupted the provider connection.",
      tone: "warning",
    });
  });

  it("keeps unrelated runtime warnings as separate rows", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "warning-1",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "runtime.warning",
        summary: "Runtime warning",
        tone: "warning",
        turnId: "turn-1",
        payload: { message: "Claude denied tool 'Bash'." },
      }),
      makeActivity({
        id: "warning-2",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "runtime.warning",
        summary: "Runtime warning",
        tone: "warning",
        turnId: "turn-1",
        payload: { message: "Claude denied tool 'WebFetch'." },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.label).toBe("Runtime warning");
  });

  it("orders work log by activity sequence when present", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "second",
        createdAt: "2026-02-23T00:00:03.000Z",
        sequence: 2,
        summary: "Tool call complete",
        kind: "tool.completed",
      }),
      makeActivity({
        id: "first",
        createdAt: "2026-02-23T00:00:04.000Z",
        sequence: 1,
        summary: "Tool call complete",
        kind: "tool.completed",
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries.map((entry) => entry.id)).toEqual(["first", "second"]);
  });

  it("extracts command text for command tool activities", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "command-tool",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          data: {
            item: {
              command: ["bun", "run", "lint"],
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.command).toBe("bun run lint");
  });

  it("unwraps PowerShell command wrappers for displayed command text", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "command-tool-windows-wrapper",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          data: {
            item: {
              command: "\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -Command 'bun run lint'",
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.command).toBe("bun run lint");
    expect(entry?.rawCommand).toBe(
      "\"C:\\Program Files\\PowerShell\\7\\pwsh.exe\" -Command 'bun run lint'",
    );
  });

  it("unwraps PowerShell command wrappers from argv-style command payloads", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "command-tool-windows-wrapper-argv",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          data: {
            item: {
              command: ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "-Command", "rg -n foo ."],
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.command).toBe("rg -n foo .");
    expect(entry?.rawCommand).toBe(
      '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "rg -n foo ."',
    );
  });

  it("reads a quoted command the way the shell does", () => {
    const shown = (command: string | string[]) =>
      deriveWorkLogEntries([
        makeActivity({
          kind: "tool.completed",
          summary: "Ran command",
          payload: { itemType: "command_execution", data: { item: { command } } },
        }),
      ])[0]?.command;

    // Codex switches between both quotes inside one word.
    expect(shown(`/bin/zsh -lc 'cat a.ts; rg -n '"'foo|bar' src; cat "'$F'`)).toBe(
      `cat a.ts; rg -n 'foo|bar' src; cat $F`,
    );
    expect(shown(String.raw`/bin/zsh -lc "rg \"a\\.b\" \$DIR; printf 'x\n'"`)).toBe(
      String.raw`rg "a\.b" $DIR; printf 'x\n'`,
    );
    expect(shown("/bin/zsh -lc 'echo '\\\n'npm test'")).toBe("echo npm test");
    // A shortened command never closes its quote.
    expect(shown(`/bin/zsh -lc 'cat a.ts; rg '"'foo...`)).toBe("cat a.ts; rg 'foo...");
    expect(shown("bash -c 'echo $0' name")).toBe("'echo $0' name");
    expect(shown(["bash", "-lc", String.raw`printf 'a\\b'`])).toBe(String.raw`printf 'a\\b'`);
  });

  it("extracts command text from command detail when structured command metadata is missing", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "command-tool-windows-detail-fallback",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          detail:
            '"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoLogo -NoProfile -Command \'rg -n -F "new Date()" .\' <exited with exit code 0>',
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.command).toBe('rg -n -F "new Date()" .');
    expect(entry?.rawCommand).toBe(
      `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoLogo -NoProfile -Command 'rg -n -F "new Date()" .'`,
    );
  });

  it("does not unwrap shell commands when no wrapper flag is present", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "command-tool-shell-script",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          data: {
            item: {
              command: "bash script.sh",
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.command).toBe("bash script.sh");
    expect(entry?.rawCommand).toBeUndefined();
  });

  it("keeps compact Codex tool metadata used for icons and labels", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-with-metadata",
        kind: "tool.completed",
        summary: "bash",
        payload: {
          itemType: "command_execution",
          title: "bash",
          status: "completed",
          detail: '{ "dev": "vite dev --port 3000" } <exited with exit code 0>',
          data: {
            item: {
              command: ["bun", "run", "dev"],
              result: {
                content: '{ "dev": "vite dev --port 3000" } <exited with exit code 0>',
                exitCode: 0,
              },
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry).toMatchObject({
      command: "bun run dev",
      detail: '{ "dev": "vite dev --port 3000" }',
      itemType: "command_execution",
      toolTitle: "bash",
    });
  });

  it("extracts generated image previews from Codex image lifecycle payloads", () => {
    const imageBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "image-generation-complete",
        kind: "tool.completed",
        summary: "Image view",
        payload: {
          itemType: "image_view",
          title: "Image view",
          data: {
            item: {
              id: "ig_123",
              result: imageBase64,
              savedPath: "C:\\Users\\wilfr\\.codex\\generated_images\\logo.png",
              status: "completed",
              type: "imageGeneration",
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry).toMatchObject({
      itemType: "image_view",
      images: [
        {
          id: "ig_123",
          name: "logo.png",
          previewUrl: `data:image/png;base64,${imageBase64}`,
        },
      ],
    });
  });

  it("keeps thumbnails for image generation tools even when projected as dynamic calls", () => {
    const imageBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "dynamic-image-generation-complete",
        kind: "tool.completed",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "image_gen",
          data: {
            item: {
              id: "ig_456",
              result: imageBase64,
              savedPath: "C:\\Users\\wilfr\\.codex\\generated_images\\badge.png",
              tool: "image_gen",
              type: "imageGeneration",
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry).toMatchObject({
      itemType: "dynamic_tool_call",
      images: [
        {
          id: "ig_456",
          name: "badge.png",
          previewUrl: `data:image/png;base64,${imageBase64}`,
        },
      ],
    });
  });

  it("carries the file path when a viewed image has no inline bytes", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "codex-view-image",
        kind: "tool.completed",
        summary: "C:\\Users\\wilfr\\AppData\\Local\\Temp\\shot.png",
        payload: {
          itemType: "image_view",
          title: "Image view",
          data: {
            item: {
              id: "iv_789",
              path: "C:\\Users\\wilfr\\AppData\\Local\\Temp\\shot.png",
              type: "imageView",
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry).toMatchObject({
      itemType: "image_view",
      images: [
        {
          id: "iv_789",
          name: "shot.png",
          path: "C:\\Users\\wilfr\\AppData\\Local\\Temp\\shot.png",
        },
      ],
    });
    expect(entry?.images?.[0]?.previewUrl).toBeUndefined();
  });

  it("falls back to the file path when a stored image block was trimmed", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "claude-read-trimmed",
        kind: "tool.completed",
        summary: "Read icon.png",
        payload: {
          itemType: "image_view",
          title: "Read icon.png",
          data: {
            toolName: "Read",
            input: { file_path: "C:\\Users\\wilfr\\AppData\\Local\\Temp\\icon.png" },
            result: {
              type: "tool_result",
              tool_use_id: "toolu_read",
              content: [
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/png",
                    data: "...uLW518pMPMrvYRRZoMTJG",
                  },
                },
              ],
            },
            item: { id: "toolu_read" },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.images).toEqual([
      {
        id: "toolu_read",
        name: "icon.png",
        path: "C:\\Users\\wilfr\\AppData\\Local\\Temp\\icon.png",
      },
    ]);
  });

  it("previews the image blocks a screenshot tool returned inline", () => {
    const screenshotBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "mcp-screenshot",
        kind: "tool.completed",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "browser_screenshot",
          data: {
            toolName: "browser_screenshot",
            input: {},
            result: {
              type: "tool_result",
              tool_use_id: "toolu_shot",
              content: [
                { type: "text", text: "Captured the page." },
                {
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: screenshotBase64 },
                },
              ],
            },
            item: { id: "toolu_shot" },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.images).toEqual([
      {
        id: "toolu_shot",
        name: "toolu_shot.png",
        previewUrl: `data:image/png;base64,${screenshotBase64}`,
      },
    ]);
  });

  it("reads each payload's own image bytes when a step's payload is replaced", () => {
    const screenshot = (data: string) =>
      makeActivity({
        id: "mcp-screenshot",
        kind: "tool.completed",
        payload: {
          itemType: "dynamic_tool_call",
          title: "browser_screenshot",
          data: {
            toolName: "browser_screenshot",
            result: {
              type: "tool_result",
              content: [
                { type: "image", source: { type: "base64", media_type: "image/png", data } },
              ],
            },
            item: { id: "toolu_shot" },
          },
        },
      });
    const before = screenshot("iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB");
    const after = screenshot("iVBORw0KGgoAAAANSUhEUgAAAAIAAAAC");
    const previewOf = (activity: OrchestrationThreadActivity) =>
      deriveWorkLogEntries([activity])[0]?.images?.[0]?.previewUrl;

    expect(previewOf(before)).toBe("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB");
    expect(previewOf(after)).toBe("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAAC");
    expect(previewOf(before)).toBe("data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB");
  });

  it("extracts changed file paths for file-change tool activities", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "file-tool",
        kind: "tool.completed",
        summary: "File change",
        turnId: "turn-file-change",
        payload: {
          itemType: "file_change",
          data: {
            item: {
              changes: [
                { path: "apps/web/src/components/ChatView.tsx" },
                { filename: "apps/web/src/session-logic.ts" },
              ],
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.changedFiles).toEqual([
      "apps/web/src/components/ChatView.tsx",
      "apps/web/src/session-logic.ts",
    ]);
    expect(entry?.turnId).toBe(TurnId.make("turn-file-change"));
  });

  it("counts every file one step changed", () => {
    const paths = Array.from({ length: 40 }, (_, index) => `src/file-${index}.ts`);
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "wide-edit",
        kind: "tool.completed",
        summary: "File change",
        payload: {
          itemType: "file_change",
          data: { item: { changes: paths.map((path) => ({ path })) } },
        },
      }),
    ]);
    expect(entry?.changedFiles).toEqual(paths);
  });

  it("drops duplicated tool detail when it only repeats the title", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "read-file-generic",
        kind: "tool.completed",
        summary: "Read File",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Read File",
          detail: "Read File",
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry?.toolTitle).toBe("Read File");
    expect(entry?.detail).toBeUndefined();
  });

  it("keeps safe, distinct search results and page visits from saved Codex activity", () => {
    const row = (item: Record<string, unknown>) =>
      deriveWorkLogEntries([
        makeActivity({
          kind: "tool.completed",
          summary: "Web search",
          payload: { itemType: "web_search", title: "Web search", data: { item } },
        }),
      ])[0];
    expect(
      row({
        type: "webSearch",
        query: "releases",
        results: [
          { title: "Releases", url: "https://example.org" },
          { url: "https://example.org/" },
          { url: "javascript:alert(1)" },
          { url: "https://user:pass@example.org" },
          { url: "https://[" },
          null,
          { truncated: true },
        ],
      }),
    ).toMatchObject({
      detail: "releases",
      webLinks: [{ title: "Releases", url: "https://example.org/" }],
    });
    for (const type of ["open_page", "openPage", "findInPage", "find_in_page"]) {
      expect(
        row({ type: "web_search_call", action: { type, url: "https://example.org/doc" } })
          ?.webLinks,
      ).toEqual([{ url: "https://example.org/doc", viewed: true }]);
    }
    expect(row({ type: "webSearch", query: "nothing" })?.webLinks).toBeUndefined();
  });

  it("uses grep raw output summaries instead of repeating the generic tool label", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "grep-update",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "grep",
        payload: {
          itemType: "web_search",
          title: "grep",
          detail: "grep",
          data: {
            toolCallId: "tool-grep-1",
            kind: "search",
            rawInput: {},
          },
        },
      }),
      makeActivity({
        id: "grep-complete",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "grep",
        payload: {
          itemType: "web_search",
          title: "grep",
          detail: "grep",
          data: {
            toolCallId: "tool-grep-1",
            kind: "search",
            rawOutput: {
              totalFiles: 19,
              truncated: false,
            },
          },
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "grep-update",
      toolTitle: "grep",
      detail: "19 files",
      itemType: "web_search",
    });
  });

  it("uses completed read-file output previews and still collapses the same tool call", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "read-update",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "Read File",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Read File",
          detail: "Read File",
          data: {
            toolCallId: "tool-read-1",
            kind: "read",
            rawInput: {},
          },
        },
      }),
      makeActivity({
        id: "read-complete",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Read File",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Read File",
          detail: "Read File",
          data: {
            toolCallId: "tool-read-1",
            kind: "read",
            rawOutput: {
              content:
                'import * as Effect from "effect/Effect"\nimport * as Layer from "effect/Layer"\n',
            },
          },
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "read-update",
      toolTitle: "Read File",
      detail: 'import * as Effect from "effect/Effect"',
      itemType: "dynamic_tool_call",
    });
  });

  it("does not use command stdout as the detail when Cursor omits the command input", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "cursor-command-complete",
        createdAt: "2026-04-16T22:40:42.221Z",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          title: "Ran command",
          data: {
            toolCallId: "toolu_vrtx_01WypXgRM8PPygBtrVAZwzy5",
            kind: "execute",
            rawInput: {},
            rawOutput: {
              exitCode: 0,
              stdout: "total 960\napps\npackages\n",
              stderr: "",
            },
          },
        },
      }),
    ];

    const [entry] = deriveWorkLogEntries(activities);
    expect(entry).toMatchObject({
      id: "cursor-command-complete",
      label: "Ran command",
      itemType: "command_execution",
      toolTitle: "Ran command",
    });
    expect(entry?.detail).toBeUndefined();
    expect(entry?.command).toBeUndefined();
  });

  it("marks command tool updates as running and completed commands as terminal", () => {
    const runningEntries = deriveWorkLogEntries([
      makeActivity({
        id: "command-started",
        kind: "tool.started",
        summary: "Ran command started",
        payload: {
          itemType: "command_execution",
          toolCallId: "command-1",
          title: "Ran command",
          detail: "bun test",
        },
      }),
    ]);

    expect(runningEntries[0]).toMatchObject({
      id: "command-started",
      label: "Ran command started",
      toolTitle: "Ran command",
      executionState: "running",
    });

    const completedEntries = deriveWorkLogEntries([
      makeActivity({
        id: "command-started",
        kind: "tool.started",
        summary: "Ran command started",
        payload: {
          itemType: "command_execution",
          toolCallId: "command-1",
          title: "Ran command",
          detail: "bun test",
        },
      }),
      makeActivity({
        id: "command-running",
        kind: "tool.updated",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          toolCallId: "command-1",
          title: "Ran command",
          data: {
            kind: "execute",
          },
        },
      }),
      makeActivity({
        id: "command-completed",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          toolCallId: "command-1",
          title: "Ran command",
          data: {
            kind: "execute",
          },
        },
      }),
    ]);

    expect(completedEntries).toHaveLength(1);
    expect(completedEntries[0]).toMatchObject({
      id: "command-started",
      label: "Ran command",
      executionState: "completed",
    });
  });

  it("collapses command lifecycle events without tool call ids and preserves the command text", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "command-started",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.started",
        summary: "Ran command started",
        payload: {
          itemType: "command_execution",
          title: "Ran command",
          status: "inProgress",
          data: {
            item: {
              command: "bun run test src/session-logic.test.ts",
            },
          },
        },
      }),
      makeActivity({
        id: "command-completed",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          title: "Ran command",
          data: {
            item: {
              command: "bun run test src/session-logic.test.ts",
            },
          },
        },
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "command-started",
      command: "bun run test src/session-logic.test.ts",
      executionState: "completed",
    });
  });

  it("collapses interleaved parallel command lifecycles by tool call id", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "command-a-started",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.started",
        summary: "Ran command started",
        payload: {
          itemType: "command_execution",
          toolCallId: "command-a",
          title: "Ran command",
          data: {
            item: {
              command: "bun lint",
            },
          },
        },
      }),
      makeActivity({
        id: "command-b-started",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.started",
        summary: "Ran command started",
        payload: {
          itemType: "command_execution",
          toolCallId: "command-b",
          title: "Ran command",
          data: {
            item: {
              command: "bun typecheck",
            },
          },
        },
      }),
      makeActivity({
        id: "command-b-completed",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          toolCallId: "command-b",
          title: "Ran command",
          data: {
            item: {
              command: "bun typecheck",
            },
          },
        },
      }),
      makeActivity({
        id: "command-a-completed",
        createdAt: "2026-02-23T00:00:04.000Z",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          toolCallId: "command-a",
          title: "Ran command",
          data: {
            item: {
              command: "bun lint",
            },
          },
        },
      }),
    ]);

    expect(entries).toHaveLength(2);
    expect(entries).toMatchObject([
      {
        id: "command-a-started",
        command: "bun lint",
        executionState: "completed",
      },
      {
        id: "command-b-started",
        command: "bun typecheck",
        executionState: "completed",
      },
    ]);
  });

  it("shows running browser-style tool lifecycle rows with compact tool input", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "browser-started",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.started",
        summary: "Tool call started",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          status: "inProgress",
          data: {
            item: {
              namespace: "browser",
              tool: "open",
              arguments: {
                url: "http://localhost:3000",
              },
            },
          },
        },
      }),
      makeActivity({
        id: "browser-completed",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          data: {
            item: {
              namespace: "browser",
              tool: "open",
              arguments: {
                url: "http://localhost:3000",
              },
            },
          },
        },
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "browser-started",
      toolTitle: "Browser control",
      detail: "Opening http://localhost:3000",
      executionState: "completed",
    });
  });

  it("keeps what an MCP call answered, from Codex's item, Claude's tool_result or an ACP agent's output", () => {
    const answer = { outcome: "started", threads: [{ threadId: "thread-a", title: "A" }] };
    const [codex, claude, acp] = deriveWorkLogEntries([
      makeActivity({
        id: "codex-start",
        sequence: 1,
        kind: "tool.completed",
        payload: {
          itemType: "mcp_tool_call",
          title: "MCP tool call",
          detail: "threadlines_room.thread_start",
          data: {
            item: {
              type: "mcpToolCall",
              server: "threadlines_room",
              tool: "thread_start",
              result: { content: [], structuredContent: answer },
            },
          },
        },
      }),
      makeActivity({
        id: "claude-start",
        sequence: 2,
        kind: "tool.completed",
        payload: {
          itemType: "mcp_tool_call",
          title: "MCP tool call",
          detail: "threadlines_room · thread_start",
          data: {
            toolName: "mcp__threadlines_room__thread_start",
            result: {
              type: "tool_result",
              tool_use_id: "toolu_start",
              content: [{ type: "text", text: JSON.stringify(answer) }],
            },
          },
        },
      }),
      makeActivity({
        id: "acp-start",
        sequence: 3,
        kind: "tool.completed",
        payload: {
          itemType: "dynamic_tool_call",
          title: "mcp__threadlines_room__thread_start",
          data: {
            toolCallId: "call-1",
            kind: "other",
            content: [{ type: "content", content: { type: "text", text: JSON.stringify(answer) } }],
          },
        },
      }),
    ]);

    expect(JSON.parse(codex!.toolResult!)).toEqual(answer);
    expect(JSON.parse(claude!.toolResult!)).toEqual(answer);
    expect(JSON.parse(acp!.toolResult!)).toEqual(answer);
  });

  it("keeps final command output and tool errors without a result", () => {
    const [cmd, tool] = deriveWorkLogEntries([
      makeActivity({
        id: "cmd",
        sequence: 1,
        kind: "tool.completed",
        payload: {
          itemType: "command_execution",
          title: "Ran command",
          data: {
            item: {
              command: "vp install",
              aggregatedOutput: "error: Package not found in workspace",
            },
          },
        },
      }),
      makeActivity({
        id: "tool",
        sequence: 2,
        kind: "tool.completed",
        payload: {
          itemType: "mcp_tool_call",
          title: "MCP tool call",
          data: { item: { error: { message: "HTTP 403" } } },
        },
      }),
    ]);
    expect(cmd?.outputPreview).toBe("error: Package not found in workspace");
    expect(tool?.toolResult).toBe("HTTP 403");
  });

  it("keeps a long Claude call to one step, without its stored still-running pings", () => {
    const call = {
      itemType: "mcp_tool_call",
      toolCallId: "toolu_review",
      title: "MCP tool call",
      detail: "threadlines_room · room_review: agent=GPT-6-Astra",
    };
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "review-start",
        sequence: 1,
        kind: "tool.updated",
        payload: { ...call, status: "inProgress" },
      }),
      ...[1, 2].map((n) =>
        makeActivity({
          id: `review-ping-${n}`,
          sequence: 1 + n,
          kind: "tool.progress",
          summary: "mcp__threadlines_room__room_review",
          payload: {
            itemType: "mcp_tool_call",
            toolCallId: `toolu_review-heartbeat-${n}`,
            status: "inProgress",
            title: "mcp__threadlines_room__room_review",
            elapsedSeconds: 30 * n,
          },
        }),
      ),
      makeActivity({
        id: "review-done",
        sequence: 4,
        kind: "tool.completed",
        payload: { ...call, status: "completed" },
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ toolCallId: "toolu_review", executionState: "completed" });
  });

  it("collapses Threadlines browser work into a durable verification receipt", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "browser-open-tab",
        sequence: 1,
        kind: "tool.completed",
        summary: "MCP tool call",
        payload: {
          itemType: "mcp_tool_call",
          title: "MCP tool call",
          data: {
            item: {
              server: "browser",
              tool: "browser_open_tab",
              arguments: {
                url: "https://docs.example.com/manual",
                background: true,
              },
              result: {
                structuredContent: {
                  tabId: "tab-agent-1",
                  url: "https://docs.example.com/manual",
                  title: "Manual",
                },
              },
            },
          },
        },
      }),
      makeActivity({
        id: "browser-wait",
        sequence: 2,
        kind: "tool.completed",
        summary: "MCP tool call",
        payload: {
          itemType: "mcp_tool_call",
          title: "MCP tool call",
          data: {
            item: {
              server: "browser",
              tool: "browser_wait_for",
              arguments: { tabId: "tab-agent-1", text: "AFP-100" },
              result: {
                structuredContent: {
                  tabId: "tab-agent-1",
                  url: "https://docs.example.com/manual#verified",
                  title: "Manual",
                },
              },
            },
          },
        },
      }),
      makeActivity({
        id: "browser-close-tab",
        sequence: 3,
        kind: "tool.completed",
        summary: "MCP tool call",
        payload: {
          itemType: "mcp_tool_call",
          title: "MCP tool call",
          data: {
            item: {
              server: "browser",
              tool: "browser_close_tab",
              arguments: {
                tabId: "tab-agent-1",
              },
              result: {
                structuredContent: {
                  tabs: [],
                  panelOpen: false,
                  closedTab: {
                    id: "tab-agent-1",
                    url: "https://docs.example.com/manual#verified",
                    title: "Manual",
                  },
                },
              },
            },
          },
        },
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      toolTitle: "Browser receipt",
      detail:
        "Opened https://docs.example.com/manual · Final https://docs.example.com/manual#verified · Verified address, load state, and page content · Closed tab and browser",
      executionState: "completed",
    });
  });

  it("labels Browser skill activity that is routed through node_repl.js", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "browser-node-started",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.started",
        summary: "MCP tool call started",
        payload: {
          itemType: "mcp_tool_call",
          title: "MCP tool call",
          status: "inProgress",
          data: {
            item: {
              server: "node_repl",
              tool: "js",
              arguments: {
                code: [
                  "const { setupBrowserRuntime } = await import('browser-client.mjs');",
                  "await setupBrowserRuntime({ globals: globalThis });",
                  "globalThis.browser = await agent.browsers.get('iab');",
                  "await tab.playwright.domSnapshot();",
                ].join("\n"),
              },
            },
          },
        },
      }),
      makeActivity({
        id: "browser-node-completed",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "MCP tool call",
        payload: {
          itemType: "mcp_tool_call",
          title: "MCP tool call",
          data: {
            item: {
              server: "node_repl",
              tool: "js",
              arguments: {
                code: "await tab.playwright.domSnapshot();",
              },
            },
          },
        },
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "browser-node-started",
      toolTitle: "Browser control",
      detail: "Inspecting page",
      executionState: "completed",
    });
  });

  it("labels non-browser node_repl.js calls as JavaScript REPL activity", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "node-repl-started",
        kind: "tool.started",
        summary: "MCP tool call started",
        payload: {
          itemType: "mcp_tool_call",
          title: "MCP tool call",
          status: "inProgress",
          data: {
            item: {
              server: "node_repl",
              tool: "js",
              arguments: {
                code: "console.log(process.version);",
              },
            },
          },
        },
      }),
    ]);

    expect(entry).toMatchObject({
      id: "node-repl-started",
      toolTitle: "JavaScript REPL",
      detail: "Running JavaScript",
      executionState: "running",
    });
  });

  it("uses app-oriented labels for known MCP-backed providers", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "supabase-started",
        kind: "tool.started",
        summary: "MCP tool call started",
        payload: {
          itemType: "mcp_tool_call",
          title: "MCP tool call",
          status: "inProgress",
          data: {
            item: {
              server: "plugin:supabase:supabase",
              tool: "execute_sql",
              arguments: {
                query: "select 1",
              },
            },
          },
        },
      }),
    ]);

    expect(entry).toMatchObject({
      id: "supabase-started",
      toolTitle: "Supabase",
      detail: "execute sql: query=select 1",
      executionState: "running",
    });
  });

  it("surfaces runtime warning messages as warning work-log details", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "runtime-warning",
        kind: "runtime.warning",
        summary: "Runtime warning",
        tone: "info",
        payload: {
          message: "Reconnecting... 5/5",
          detail: {
            error: {
              message: "Reconnecting... 5/5",
              additionalDetails:
                "stream disconnected before completion: websocket closed by server before response.completed",
            },
            willRetry: true,
          },
        },
      }),
    ]);

    expect(entry).toMatchObject({
      id: "runtime-warning",
      label: "Runtime warning",
      detail:
        "Reconnecting... 5/5 - stream disconnected before completion: websocket closed by server before response.completed",
      tone: "warning",
    });
  });

  it("replaces approved guardian warnings while preserving denied warnings", () => {
    const pairedWarning = makeActivity({
      id: "guardian-warning",
      createdAt: "2026-08-28T12:00:00.000Z",
      sequence: 1,
      kind: "runtime.warning",
      summary: "Runtime warning",
      tone: "warning",
      payload: {
        message: "Automatic approval review completed.",
        warningKind: "guardian",
      },
    });

    const approved = deriveWorkLogEntries([
      pairedWarning,
      makeActivity({
        id: "approval-review-approved",
        createdAt: "2026-08-28T12:00:00.001Z",
        sequence: 2,
        kind: "task.completed",
        summary: "Auto-approved command",
        tone: "info",
        payload: {
          taskId: "review-approved",
          status: "completed",
          taskType: "approval-review",
          summary: "Auto-approved command",
          detail: "The requested check is read-only.",
          approvalReview: { status: "approved" },
        },
      }),
    ]);

    expect(approved).toHaveLength(1);
    expect(approved[0]).toMatchObject({
      id: "approval-review-approved",
      label: "Auto-approved command",
      detail: "The requested check is read-only.",
      tone: "info",
    });

    const denied = deriveWorkLogEntries([
      pairedWarning,
      makeActivity({
        id: "approval-review-denied",
        createdAt: "2026-08-28T12:00:00.001Z",
        sequence: 2,
        kind: "task.completed",
        summary: "Auto-review denied command",
        tone: "warning",
        payload: {
          taskId: "review-denied",
          status: "failed",
          taskType: "approval-review",
          summary: "Auto-review denied command",
          detail: "The command exceeded the authorized scope.",
          approvalReview: { status: "denied" },
        },
      }),
    ]);

    expect(denied).toHaveLength(2);
    expect(denied[0]).toMatchObject({
      id: "guardian-warning",
      tone: "warning",
    });
    expect(denied[1]).toMatchObject({
      id: "approval-review-denied",
      label: "Auto-review denied command",
      detail: "The command exceeded the authorized scope.",
      tone: "warning",
    });
  });

  it("keeps standalone guardian warnings visible", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "guardian-circuit-breaker",
        kind: "runtime.warning",
        summary: "Runtime warning",
        tone: "warning",
        payload: {
          message: "Automatic approval review rejected too many requests; interrupting the turn.",
          warningKind: "guardian",
        },
      }),
    ]);

    expect(entry).toMatchObject({
      id: "guardian-circuit-breaker",
      tone: "warning",
      detail: "Automatic approval review rejected too many requests; interrupting the turn.",
    });
  });

  it("marks failed command executions distinctly", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "command-failed",
        kind: "tool.completed",
        summary: "Ran command",
        tone: "error",
        payload: {
          itemType: "command_execution",
          title: "Ran command",
          data: {
            toolCallId: "command-1",
            kind: "execute",
          },
        },
      }),
    ]);

    expect(entry).toMatchObject({
      id: "command-failed",
      label: "Ran command",
      executionState: "failed",
    });
  });

  it("takes Codex's own verdict on a command saved as completed", () => {
    // Before the Codex adapter passed the item's status through, a typecheck
    // that exited 2 was saved as completed and read as passed.
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "codex-typecheck",
        kind: "tool.completed",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          toolCallId: "exec-1",
          status: "completed",
          title: "Ran command",
          detail: "pnpm exec tsc --noEmit",
          data: {
            item: {
              type: "commandExecution",
              command: "pnpm exec tsc --noEmit",
              status: "failed",
              exitCode: 2,
            },
          },
        },
      }),
    ]);

    expect(entry).toMatchObject({ executionState: "failed", exitCode: 2 });
  });

  it("keeps a failed command on one row when its output arrives after it failed", () => {
    // Claude settles a failed call on an update, then sends its output and
    // completion. Those used to start a second row, so every failure showed
    // twice: once bare and once with its error.
    const row = (id: string, sequence: number, kind: string, payload: Record<string, unknown>) =>
      makeActivity({
        id,
        sequence,
        kind,
        summary: "Command run",
        turnId: "turn-1",
        payload: { itemType: "command_execution", toolCallId: "toolu_7", ...payload },
      });
    const entries = deriveWorkLogEntries([
      row("started", 1, "tool.started", { status: "inProgress", detail: "Bash" }),
      row("failed", 2, "tool.updated", { status: "failed", detail: "node shot.mjs" }),
      row("output", 3, "tool.output.updated", {
        status: "inProgress",
        detail: "Exit code 1\nTypeError: Cannot read properties of null",
        streamKind: "command_output",
      }),
      row("done", 4, "tool.completed", { status: "failed", detail: "node shot.mjs" }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      executionState: "failed",
      exitCode: 1,
      outputPreview: "TypeError: Cannot read properties of null",
    });
  });

  it("reads a step something turned down as blocked, not failed", () => {
    let sequence = 0;
    const command = (id: string, reply: string, status = "failed") => [
      makeActivity({
        id: `${id}-started`,
        sequence: ++sequence,
        kind: "tool.started",
        summary: "Command run started",
        turnId: "turn-1",
        payload: { itemType: "command_execution", toolCallId: id, status: "inProgress" },
      }),
      makeActivity({
        id: `${id}-output`,
        sequence: ++sequence,
        kind: "tool.output.updated",
        summary: "Command output",
        turnId: "turn-1",
        payload: {
          itemType: "command_execution",
          toolCallId: id,
          status: "inProgress",
          detail: reply,
          streamKind: "command_output",
        },
      }),
      makeActivity({
        id: `${id}-done`,
        sequence: ++sequence,
        kind: "tool.completed",
        summary: "Command run",
        turnId: "turn-1",
        payload: { itemType: "command_execution", toolCallId: id, status, detail: `run ${id}` },
      }),
    ];
    const entries = deriveWorkLogEntries([
      // Auto mode reports its denial as a warning naming the step; the long
      // reply is cut to its tail, so the warning is what says it was blocked.
      makeActivity({
        id: "denial",
        sequence: 0,
        kind: "runtime.warning",
        summary: "Runtime warning",
        tone: "warning",
        turnId: "turn-1",
        payload: {
          message: "Claude denied tool 'Bash': [Merge Without Review].",
          detail: {
            subtype: "permission_denied",
            tool_use_id: "auto",
            decision_reason_type: "classifier",
            decision_reason: "[Merge Without Review]",
          },
        },
      }),
      ...command("auto", "...then STOP and explain to the user what you were trying to do."),
      ...command("guard", "<tool_use_error>Blocked: sleep 240 followed by: ls</tool_use_error>"),
      ...command(
        "user",
        "The user doesn't want to proceed with this tool use. The tool use was rejected.",
      ),
      ...command("codex", "", "declined"),
      ...command("broken", "Exit code 1\nError: ENOENT: no such file or directory"),
    ]);

    expect(entries.map((entry) => [entry.toolCallId, entry.executionState, entry.blocked])).toEqual(
      [
        ["auto", "failed", { by: "auto-mode", reason: "Merge Without Review" }],
        ["guard", "failed", { by: "other" }],
        ["user", "failed", { by: "user" }],
        ["codex", "failed", { by: "other" }],
        ["broken", "failed", undefined],
      ],
    );
  });

  it("collapses legacy completed tool rows that are missing tool metadata", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "legacy-read-update",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "Read File",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Read File",
          detail: "Read File",
          data: {
            toolCallId: "tool-read-legacy",
            kind: "read",
            rawInput: {},
          },
        },
      }),
      makeActivity({
        id: "legacy-read-complete",
        eventSequence: 20,
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Read File",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Read File",
          detail: "Read File",
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "legacy-read-update",
      eventSequence: undefined,
      toolTitle: "Read File",
      itemType: "dynamic_tool_call",
    });
    expect(entries[0]?.detail).toBeUndefined();
  });

  it("collapses repeated lifecycle updates for the same tool call into one entry", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-update-1",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
      makeActivity({
        id: "tool-update-2",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
          data: {
            item: {
              command: ["sed", "-n", "1,40p", "/tmp/app.ts"],
            },
          },
        },
      }),
      makeActivity({
        id: "tool-complete",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "tool.completed",
        summary: "Tool call completed",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "tool-update-1",
      createdAt: "2026-02-23T00:00:01.000Z",
      label: "Tool call completed",
      detail: 'Read: {"file_path":"/tmp/app.ts"}',
      command: "sed -n 1,40p /tmp/app.ts",
      itemType: "dynamic_tool_call",
      toolTitle: "Tool call",
    });
  });

  it("keeps separate tool entries when an identical call starts after the prior one completed", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "tool-1-update",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
      makeActivity({
        id: "tool-1-complete",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Tool call completed",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
      makeActivity({
        id: "tool-2-update",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
      makeActivity({
        id: "tool-2-complete",
        createdAt: "2026-02-23T00:00:04.000Z",
        kind: "tool.completed",
        summary: "Tool call completed",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);

    expect(entries.map((entry) => entry.id)).toEqual(["tool-1-update", "tool-2-update"]);
  });

  it("collapses same-timestamp lifecycle rows even when completed sorts before updated by id", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "z-update-earlier",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
      makeActivity({
        id: "a-complete-same-timestamp",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
      makeActivity({
        id: "z-update-same-timestamp",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.updated",
        summary: "Tool call",
        payload: {
          itemType: "dynamic_tool_call",
          title: "Tool call",
          detail: 'Read: {"file_path":"/tmp/app.ts"}',
        },
      }),
    ];

    const entries = deriveWorkLogEntries(activities);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.id).toBe("z-update-earlier");
  });
});

describe("deriveTimelineEntries", () => {
  it("leaves out Claude Code's own warning about a restart, and keeps one no restart explains", () => {
    const lost = (id: string, eventSequence: number, turnId?: string) =>
      makeActivity({
        id,
        ...(turnId !== undefined ? { turnId } : {}),
        eventSequence,
        kind: "runtime.warning",
        summary: "Runtime warning",
        tone: "info",
        payload: {
          message:
            "Code that Claude ran failed with this error: Lost: Claude Code exited before this finished",
          provider: "claudeAgent",
          warningKind: "claude-informational",
        },
      });
    const asked = (id: string, eventSequence: number, extra: Partial<ChatMessage> = {}) => ({
      id: MessageId.make(id),
      role: "user" as const,
      text: id,
      createdAt: "2026-02-23T00:00:00.000Z",
      streaming: false,
      eventSequence,
      ...extra,
    });
    const restart = { trigger: "serverRestart" as const };
    const entries = deriveTimelineEntries(
      [
        asked("own", 1),
        asked("restart", 3, restart),
        asked("room-agent", 3.5, { fromAgent: { participantId: null } }),
        asked("hand-off", 4.2, { fromAgent: { participantId: null } }),
        asked("later", 5),
        asked("restart-overtaken", 7, { ...restart, notSent: true }),
        asked("wrote-first", 8),
      ],
      [],
      deriveWorkLogEntries([
        lost("w2", 2, "before"),
        lost("w4", 4, "restarted"),
        // Nobody wrote since, but this turn is not the one the restart started.
        lost("w4-later", 4.5, "handed-off"),
        lost("w6", 6, "later"),
        lost("w9", 9, "wrote-first"),
      ]),
    );
    expect(entries.map((entry) => entry.id)).toEqual([
      "own",
      "w2",
      "restart",
      "room-agent",
      "hand-off",
      "w4-later",
      "later",
      "w6",
      "restart-overtaken",
      "wrote-first",
    ]);
  });

  it("shows a workflow as its run, where the call that launched it was", () => {
    const work = deriveWorkLogEntries([
      makeActivity({
        id: "workflow-call",
        eventSequence: 2,
        kind: "tool.completed",
        payload: {
          itemType: "dynamic_tool_call",
          data: { toolCallId: "call-wf", toolName: "Workflow" },
        },
      }),
      makeActivity({
        id: "workflow-started",
        eventSequence: 3,
        kind: "task.started",
        payload: { taskId: "task-wf", taskType: "local_workflow" },
      }),
      makeActivity({
        id: "workflow-progress",
        eventSequence: 4,
        kind: "task.progress",
        payload: { taskId: "task-wf", summary: "Running" },
      }),
      makeActivity({
        id: "workflow-done",
        eventSequence: 6,
        kind: "task.completed",
        payload: { taskId: "task-wf", taskType: "local_workflow", status: "completed" },
      }),
    ]);
    const entries = deriveTimelineEntries(
      [
        {
          id: MessageId.make("ask"),
          role: "user",
          text: "Review this",
          createdAt: "2026-02-23T00:00:00.000Z",
          streaming: false,
          eventSequence: 1,
        },
        {
          id: MessageId.make("reply"),
          role: "assistant",
          text: "Started it",
          createdAt: "2026-02-23T00:00:00.000Z",
          streaming: false,
          eventSequence: 5,
        },
      ],
      [],
      work,
      [],
      [],
      [],
      [],
      [],
      [
        {
          taskId: "task-wf",
          runId: null,
          turnId: null,
          toolCallId: "call-wf",
          owner: { participantId: null },
          name: "review-changes",
          description: null,
          status: "completed",
          statusReason: null,
          hiddenScript: false,
          startedAt: "2026-02-23T00:00:00.000Z",
          endedAt: "2026-02-23T00:01:00.000Z",
          totalTokens: 0,
          totalToolCalls: 0,
          transcriptDir: null,
          scriptPath: null,
          summary: null,
          phases: [],
          agents: [],
          updatedAt: "2026-02-23T00:01:00.000Z",
        },
      ],
    );
    expect(entries.map((entry) => entry.kind)).toEqual(["message", "workflow-run", "message"]);
  });

  it("shows an MCP tool's app as a card right under the step that ran it", () => {
    const work = deriveWorkLogEntries([
      makeActivity({
        id: "app-call-started",
        eventSequence: 2,
        kind: "tool.started",
        summary: "MCP tool call",
        tone: "tool",
        payload: { itemType: "mcp_tool_call", toolCallId: "call-app", status: "inProgress" },
      }),
      makeActivity({
        id: "app-call-done",
        eventSequence: 3,
        kind: "tool.completed",
        summary: "MCP tool call",
        tone: "tool",
        payload: {
          itemType: "mcp_tool_call",
          toolCallId: "call-app",
          status: "completed",
          mcpApp: {
            server: "probe-apps",
            tool: "show_counter",
            resourceUri: "ui://probe-apps/counter.html",
          },
        },
      }),
    ]);
    const entries = deriveTimelineEntries(
      [
        {
          id: MessageId.make("ask"),
          role: "user",
          text: "Count",
          createdAt: "2026-02-23T00:00:00.000Z",
          streaming: false,
          eventSequence: 1,
        },
        {
          id: MessageId.make("reply"),
          role: "assistant",
          text: "Here it is",
          createdAt: "2026-02-23T00:00:00.000Z",
          streaming: false,
          eventSequence: 4,
        },
      ],
      [],
      work,
    );
    expect(entries.map((entry) => entry.kind)).toEqual(["message", "work", "mcp-app", "message"]);
    expect(entries[2]).toMatchObject({
      kind: "mcp-app",
      app: { toolCallId: "call-app", ref: { tool: "show_counter" } },
    });
  });

  it("keeps messages, plans, and collapsed tools in event order when the clock moves backward", () => {
    const before = "2026-02-23T00:10:00.000Z";
    const after = "2026-02-23T00:05:00.000Z";
    const work = deriveWorkLogEntries([
      makeActivity({
        id: "tool-start",
        eventSequence: 11,
        sequence: 9,
        createdAt: before,
        kind: "tool.started",
        payload: {
          itemType: "command_execution",
          data: { toolCallId: "command-1", kind: "execute" },
        },
      }),
      makeActivity({
        id: "tool-end",
        eventSequence: 14,
        sequence: 1,
        createdAt: after,
        kind: "tool.completed",
        payload: {
          itemType: "command_execution",
          data: { toolCallId: "command-1", kind: "execute" },
        },
      }),
    ]);
    const entries = deriveTimelineEntries(
      [
        {
          id: MessageId.make("first"),
          role: "user",
          text: "Start",
          createdAt: before,
          streaming: false,
          eventSequence: 10,
        },
        {
          id: MessageId.make("reply"),
          role: "assistant",
          text: "Done",
          createdAt: after,
          streaming: false,
          eventSequence: 13,
        },
        {
          id: MessageId.make("follow-up"),
          role: "user",
          text: "Continue",
          createdAt: after,
          streaming: false,
          eventSequence: 15,
        },
      ],
      [
        {
          id: "plan",
          turnId: null,
          planMarkdown: "Plan",
          implementedAt: null,
          implementationThreadId: null,
          dismissedAt: null,
          createdAt: after,
          updatedAt: after,
          eventSequence: 12,
        },
      ],
      work,
    );

    expect(work).toHaveLength(1);
    expect(work[0]).toMatchObject({
      id: "tool-start",
      eventSequence: 11,
      executionState: "completed",
    });
    expect(entries.map((entry) => entry.eventSequence)).toEqual([10, 11, 12, 13, 15]);
    expect(entries.map((entry) => entry.createdAt)).toEqual([before, before, after, after, after]);
  });

  it("includes proposed plans alongside messages and work entries in chronological order", () => {
    const entries = deriveTimelineEntries(
      [
        {
          id: MessageId.make("message-1"),
          role: "assistant",
          text: "hello",
          createdAt: "2026-02-23T00:00:01.000Z",
          streaming: false,
        },
      ],
      [
        {
          id: "plan:thread-1:turn:turn-1",
          turnId: TurnId.make("turn-1"),
          planMarkdown: "# Ship it",
          implementedAt: null,
          implementationThreadId: null,
          dismissedAt: null,
          createdAt: "2026-02-23T00:00:02.000Z",
          updatedAt: "2026-02-23T00:00:02.000Z",
        },
      ],
      [
        {
          id: "work-1",
          createdAt: "2026-02-23T00:00:03.000Z",
          label: "Ran tests",
          tone: "tool",
        },
      ],
    );

    expect(entries.map((entry) => entry.kind)).toEqual(["message", "proposed-plan", "work"]);
    expect(entries[1]).toMatchObject({
      kind: "proposed-plan",
      proposedPlan: {
        planMarkdown: "# Ship it",
        implementedAt: null,
        implementationThreadId: null,
        dismissedAt: null,
      },
    });
  });

  it("orders fork context before the first visible fork message at the same timestamp", () => {
    const [forkContext] = deriveForkContextEntries([
      makeActivity({
        id: "fork-context",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "thread.fork.context",
        summary: "Fork context carried over",
        tone: "info",
        payload: {
          sourceThreadId: "thread-source",
          sourceThreadTitle: "Source thread",
          sourceMessageId: "message-source",
          sourceMessageRole: "assistant",
          sourceMessageText: "Finished setup.",
          sourceMessageCreatedAt: "2026-02-23T00:00:00.000Z",
          workspaceMode: "current",
          includedMessageCount: 2,
          includedToolSummaryCount: 1,
          includedAttachmentCount: 0,
          omittedAttachmentCount: 0,
          contextText: "Carried context",
          attachments: [],
          modelSelection: {
            instanceId: "codex",
            model: "gpt-5.4",
          },
          createdAt: "2026-02-23T00:00:01.000Z",
        },
      }),
    ]);

    const entries = deriveTimelineEntries(
      [
        {
          id: MessageId.make("message-fork"),
          role: "user",
          text: "Continue from here.",
          createdAt: "2026-02-23T00:00:01.000Z",
          streaming: false,
        },
      ],
      [],
      [],
      [],
      forkContext ? [forkContext] : [],
    );

    expect(entries.map((entry) => entry.kind)).toEqual(["fork-context", "message"]);
  });

  it("attaches the seed outcome to fork context entries", () => {
    const forkContextActivity = makeActivity({
      id: "fork-context",
      createdAt: "2026-02-23T00:00:01.000Z",
      kind: "thread.fork.context",
      summary: "Fork context carried over",
      tone: "info",
      payload: {
        sourceThreadId: "thread-source",
        sourceThreadTitle: "Source thread",
        sourceMessageId: "message-source",
        sourceMessageRole: "assistant",
        sourceMessageText: "Finished setup.",
        sourceMessageCreatedAt: "2026-02-23T00:00:00.000Z",
        workspaceMode: "current",
        includedMessageCount: 2,
        includedToolSummaryCount: 1,
        includedAttachmentCount: 0,
        omittedAttachmentCount: 0,
        contextText: "Carried context",
        attachments: [],
        modelSelection: {
          instanceId: "codex",
          model: "gpt-5.4",
        },
        createdAt: "2026-02-23T00:00:01.000Z",
      },
    });

    const [withoutOutcome] = deriveForkContextEntries([forkContextActivity]);
    expect(withoutOutcome?.seedMode).toBeUndefined();

    const [withOutcome] = deriveForkContextEntries([
      forkContextActivity,
      makeActivity({
        id: "fork-seed-outcome",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "thread.fork.seed-outcome",
        summary: "Forked with full provider history",
        tone: "info",
        payload: {
          seedMode: "provider-native",
          sourceProviderThreadId: "codex-source-thread",
          lastTurnId: "codex-turn-3",
        },
      }),
    ]);
    expect(withOutcome?.seedMode).toBe("provider-native");
  });

  it("suppresses assistant messages that exactly echo same-turn subagent results", () => {
    const entries = deriveTimelineEntries(
      [
        {
          id: MessageId.make("assistant-subagent-echo"),
          role: "assistant",
          text: "Subagent render check: hello from a background helper.",
          createdAt: "2026-02-23T00:00:03.000Z",
          streaming: false,
          turnId: TurnId.make("turn-1"),
        },
        {
          id: MessageId.make("assistant-summary"),
          role: "assistant",
          text: "The subagent responded, so I am closing it now.",
          createdAt: "2026-02-23T00:00:04.000Z",
          streaming: false,
          turnId: TurnId.make("turn-1"),
        },
        {
          id: MessageId.make("assistant-other-turn"),
          role: "assistant",
          text: "Subagent render check: hello from a background helper.",
          createdAt: "2026-02-23T00:00:05.000Z",
          streaming: false,
          turnId: TurnId.make("turn-2"),
        },
      ],
      [],
      [],
      [
        {
          id: "subagent-result:turn-1:agent-1",
          createdAt: "2026-02-23T00:00:06.000Z",
          turnId: TurnId.make("turn-1"),
          agentThreadId: "agent-1",
          label: "Subagent",
          role: null,
          objective: "Render check",
          status: "completed",
          body: "Subagent render check: hello from a background helper.",
          model: null,
          reasoningEffort: null,
        },
      ],
    );

    expect(entries.map((entry) => entry.id)).toEqual([
      "assistant-summary",
      "assistant-other-turn",
      "subagent-result:turn-1:agent-1",
    ]);
  });
});

describe("deriveRevertTurnCountByUserMessageId", () => {
  const messageEntry = (
    id: string,
    role: "user" | "assistant",
    turnId: string | null,
    extra: Record<string, unknown> = {},
  ) => ({
    id: `${id}-entry`,
    kind: "message" as const,
    createdAt: "2026-01-01T00:00:00.000Z",
    message: {
      id: MessageId.make(id),
      role,
      text: id,
      turnId: turnId === null ? null : TurnId.make(turnId),
      createdAt: "2026-01-01T00:00:00.000Z",
      streaming: false,
      ...extra,
    },
  });
  const summary = (turnId: string, checkpointTurnCount: number) => ({
    turnId: TurnId.make(turnId),
    completedAt: "2026-01-01T00:00:00.000Z",
    files: [],
    checkpointTurnCount,
  });

  it("offers the revert on the message that started the turn, not on one sent while it ran", () => {
    const reverts = deriveRevertTurnCountByUserMessageId({
      timelineEntries: [
        messageEntry("prompt-1", "user", null),
        messageEntry("answer-1", "assistant", "turn-1"),
        messageEntry("prompt-2", "user", null),
        // Typed while turn 2 ran, so it carries that turn's id.
        messageEntry("steer", "user", "turn-2"),
        messageEntry("answer-2", "assistant", "turn-2"),
      ],
      turnDiffSummaryByAssistantMessageId: new Map([
        [MessageId.make("answer-1"), summary("turn-1", 1)],
        [MessageId.make("answer-2"), summary("turn-2", 2)],
      ]),
      inferredCheckpointTurnCountByTurnId: {},
    });
    expect([...reverts]).toEqual([
      ["prompt-1", 0],
      ["prompt-2", 1],
    ]);
  });

  it("offers no revert on history a move brought, even when this computer's turn follows it", () => {
    const reverts = deriveRevertTurnCountByUserMessageId({
      timelineEntries: [
        messageEntry("imported-prompt", "user", null, { imported: true }),
        messageEntry("imported-answer", "assistant", "turn-there", { imported: true }),
        // Never answered there: the agent here picked it up on its own.
        messageEntry("imported-unanswered", "user", null, { imported: true }),
        messageEntry("answer-here", "assistant", "turn-1"),
        messageEntry("prompt-here", "user", null),
        messageEntry("answer-here-2", "assistant", "turn-2"),
      ],
      turnDiffSummaryByAssistantMessageId: new Map([
        [MessageId.make("answer-here"), summary("turn-1", 1)],
        [MessageId.make("answer-here-2"), summary("turn-2", 2)],
      ]),
      inferredCheckpointTurnCountByTurnId: {},
    });
    expect([...reverts]).toEqual([["prompt-here", 1]]);
  });
});

describe("a thread that moved here from another computer", () => {
  it("draws the boundary after the history it brought, and never as a step", () => {
    const movedIn = makeActivity({
      id: "moved-in",
      createdAt: "2026-02-23T00:05:00.000Z",
      kind: "thread.moved-in",
      summary: "Moved here from Mac mini",
      tone: "info",
      eventSequence: 3,
      payload: {
        fromEnvironmentId: "environment-mac-mini",
        fromLabel: "Mac mini",
        fromThreadId: "thread-there",
        movedAt: "2026-02-23T00:04:00.000Z",
      },
    });
    const entries = deriveMovedInEntries([movedIn]);
    expect(entries).toEqual([
      expect.objectContaining({
        fromLabel: "Mac mini",
        movedAt: "2026-02-23T00:04:00.000Z",
        agentGot: "summary",
        brought: [],
        left: [],
      }),
    ]);
    expect(deriveWorkLogEntries([movedIn])).toEqual([]);

    // What came along, and what didn't, in the server's words.
    const withState = {
      ...movedIn,
      payload: {
        ...(movedIn.payload as Record<string, unknown>),
        brought: ["its goal", "2 queued messages", " "],
        left: ["Auto-fix is off here: this computer already has a branch named `fix-login`."],
      },
    };
    expect(deriveMovedInEntries([withState])).toEqual([
      expect.objectContaining({
        brought: ["its goal", "2 queued messages"],
        left: ["Auto-fix is off here: this computer already has a branch named `fix-login`."],
      }),
    ]);

    // Moved with its agent's own session, which then couldn't be resumed here.
    const carried = {
      ...movedIn,
      payload: { ...(movedIn.payload as Record<string, unknown>), nativeSession: "carried" },
    };
    const fellBack = makeActivity({
      id: "fell-back",
      createdAt: "2026-02-23T00:06:00.000Z",
      kind: "thread.native-session-fell-back",
      summary: "Couldn't resume the agent's session here, so it got a summary instead.",
      tone: "info",
      payload: { reason: "resume_failed" },
    });
    expect(
      deriveMovedInEntries([carried, fellBack]).map((entry) => [entry.id, entry.agentGot]),
    ).toEqual([
      ["moved-in", "memory"],
      ["fell-back", "fell_back"],
    ]);
    expect(deriveWorkLogEntries([carried, fellBack])).toEqual([]);

    const message = (id: string, eventSequence: number, createdAt: string) => ({
      id: MessageId.make(id),
      role: "user" as const,
      text: id,
      createdAt,
      eventSequence,
      streaming: false,
    });
    const timeline = deriveTimelineEntries(
      [
        message("imported-1", 1, "2026-02-20T00:00:00.000Z"),
        message("imported-2", 2, "2026-02-21T00:00:00.000Z"),
        message("here-1", 4, "2026-02-23T00:06:00.000Z"),
      ],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      entries,
    );
    expect(timeline.map((entry) => entry.id)).toEqual([
      "imported-1",
      "imported-2",
      "moved-in",
      "here-1",
    ]);
  });

  it("tells a dropped move as a failed step that says why", () => {
    const [entry] = deriveWorkLogEntries([
      makeActivity({
        id: "move-failed",
        kind: "thread.move-failed",
        summary: "Couldn't move to Mac mini",
        tone: "error",
        payload: {
          targetLabel: "Mac mini",
          reason: "Mac mini has no project for this repository.",
        },
      }),
    ]);
    expect(entry).toMatchObject({
      label: "Couldn't move to Mac mini",
      tone: "error",
      detail: "Mac mini has no project for this repository.",
    });
  });
});

describe("deriveWorkLogEntries context window handling", () => {
  it("excludes context window updates from the work log", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "context-1",
        turnId: "turn-1",
        kind: "context-window.updated",
        summary: "Context window updated",
        tone: "info",
      }),
      makeActivity({
        id: "tool-1",
        turnId: "turn-1",
        kind: "tool.completed",
        summary: "Ran command",
        tone: "tool",
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.label).toBe("Ran command");
  });

  it("keeps context compaction activities as normal work log entries", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "compaction-1",
        turnId: "turn-1",
        kind: "context-compaction",
        summary: "Context compacted",
        tone: "info",
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.label).toBe("Context compacted");
  });

  it("marks in-progress context compaction as running work", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "compaction-1",
        turnId: "turn-1",
        kind: "context-compaction",
        summary: "Compacting context...",
        tone: "info",
        payload: {
          status: "inProgress",
        },
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.label).toBe("Compacting context...");
    expect(entries[0]?.executionState).toBe("running");
  });

  it("hides superseded manual context compaction placeholders", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "manual-placeholder",
        createdAt: "2026-06-19T20:14:01.000Z",
        kind: "context-compaction",
        summary: "Compacting context...",
        tone: "info",
        payload: {
          status: "inProgress",
          state: "waiting",
          detail: { trigger: "manual" },
        },
      }),
      makeActivity({
        id: "provider-context-compaction",
        createdAt: "2026-06-19T20:14:39.000Z",
        turnId: "turn-1",
        kind: "context-compaction",
        summary: "Context compacted",
        tone: "info",
        payload: {
          status: "completed",
          sourceItemType: "context_compaction",
        },
      }),
    ]);

    expect(entries).toHaveLength(1);
    expect(entries[0]?.id).toBe("provider-context-compaction");
    expect(entries[0]?.label).toBe("Context compacted");
  });

  it("formats trigger, token drop, and error details on context compaction entries", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "compaction-auto",
        createdAt: "2026-06-19T20:14:01.000Z",
        turnId: "turn-1",
        kind: "context-compaction",
        summary: "Context compacted",
        tone: "info",
        payload: {
          status: "completed",
          trigger: "auto",
          preTokens: 184_000,
          postTokens: 18_200,
        },
      }),
      makeActivity({
        id: "compaction-idle",
        createdAt: "2026-06-19T20:14:02.000Z",
        kind: "context-compaction",
        summary: "Context compacted",
        tone: "info",
        payload: {
          status: "completed",
          trigger: "idle",
          preTokens: 240_000,
          postTokens: 14_000,
        },
      }),
      makeActivity({
        id: "compaction-manual-pre-only",
        createdAt: "2026-06-19T20:14:03.000Z",
        kind: "context-compaction",
        summary: "Context compacted",
        tone: "info",
        payload: {
          status: "completed",
          trigger: "manual",
          preTokens: 190_000,
        },
      }),
      makeActivity({
        id: "compaction-failed",
        createdAt: "2026-06-19T20:14:04.000Z",
        turnId: "turn-2",
        kind: "context-compaction",
        summary: "Context compaction failed",
        tone: "warning",
        payload: {
          status: "failed",
          trigger: "auto",
          error: "Rate limit exceeded while summarizing",
        },
      }),
      makeActivity({
        id: "compaction-in-progress",
        createdAt: "2026-06-19T20:14:05.000Z",
        turnId: "turn-3",
        kind: "context-compaction",
        summary: "Compacting context...",
        tone: "info",
        payload: {
          status: "inProgress",
          detail: "status:compacting",
        },
      }),
    ]);

    expect(
      entries.map((entry) => ({ id: entry.id, detail: entry.detail, tone: entry.tone })),
    ).toEqual([
      { id: "compaction-auto", detail: "Auto · 184k to 18.2k tokens", tone: "info" },
      { id: "compaction-idle", detail: "Idle · 240k to 14k tokens", tone: "info" },
      { id: "compaction-manual-pre-only", detail: "Manual · from 190k tokens", tone: "info" },
      {
        id: "compaction-failed",
        detail: "Auto · Rate limit exceeded while summarizing",
        tone: "warning",
      },
      { id: "compaction-in-progress", detail: undefined, tone: "info" },
    ]);
  });
});

describe("isLatestTurnSettled", () => {
  const latestTurn = {
    turnId: TurnId.make("turn-1"),
    startedAt: "2026-02-27T21:10:00.000Z",
    completedAt: "2026-02-27T21:10:06.000Z",
  } as const;

  it("returns false while any turn is running to avoid stale latest-turn banners", () => {
    expect(
      isLatestTurnSettled(latestTurn, {
        orchestrationStatus: "running",
        activeTurnId: TurnId.make("turn-2"),
      }),
    ).toBe(false);
  });

  it("returns true once the session is no longer running that turn", () => {
    expect(
      isLatestTurnSettled(latestTurn, {
        orchestrationStatus: "ready",
        activeTurnId: undefined,
      }),
    ).toBe(true);
  });

  it("returns false when turn timestamps are incomplete", () => {
    expect(
      isLatestTurnSettled(
        {
          turnId: TurnId.make("turn-1"),
          startedAt: null,
          completedAt: "2026-02-27T21:10:06.000Z",
        },
        null,
      ),
    ).toBe(false);
  });
});

describe("background wait wording", () => {
  const session = (
    awaitedBackgroundTasks: ReadonlyArray<OrchestrationAwaitedBackgroundTask>,
    awaitedBackgroundTaskCount = awaitedBackgroundTasks.length,
  ) => ({ awaitedBackgroundTaskCount, awaitedBackgroundTasks });

  it("names agents in the row and every kind in a sentence, agents first", () => {
    const tasks = describedAwaitedTasks(
      session([
        { kind: "command", description: "Watch CI" },
        { kind: "agent", description: "Review the diff" },
        { kind: "agent", description: "Research the fix" },
      ]),
    );
    expect(tasks?.map((task) => task.kind)).toEqual(["agent", "agent", "command"]);
    expect(formatBackgroundWaitWord(tasks)).toBe("2 agents");
    expect(formatAwaitedTasks(tasks ?? [])).toBe("2 agents and 1 command");
    expect(formatAwaitedTasks([{ kind: "workflow" }, { kind: "command" }, { kind: "other" }])).toBe(
      "1 workflow, 1 command and 1 task",
    );
  });

  it("keeps a plain wait for commands and for waits the server did not describe", () => {
    expect(formatBackgroundWaitWord(describedAwaitedTasks(session([{ kind: "command" }])))).toBe(
      "waiting",
    );
    // An older server, or a provider that only counts: the list does not
    // account for every awaited task, so it describes nothing.
    expect(describedAwaitedTasks(session([], 2))).toBeNull();
    expect(describedAwaitedTasks(session([{ kind: "agent" }], 2))).toBeNull();
    expect(formatBackgroundWaitWord(null)).toBe("waiting");
  });
});

describe("deriveActiveWorkStartedAt", () => {
  const latestTurn = {
    turnId: TurnId.make("turn-1"),
    startedAt: "2026-02-27T21:10:00.000Z",
    completedAt: "2026-02-27T21:10:06.000Z",
  } as const;

  it("prefers the in-flight turn start when the latest turn is not settled", () => {
    expect(
      deriveActiveWorkStartedAt(
        latestTurn,
        {
          orchestrationStatus: "running",
          activeTurnId: TurnId.make("turn-1"),
        },
        "2026-02-27T21:11:00.000Z",
      ),
    ).toBe("2026-02-27T21:10:00.000Z");
  });

  it("uses the new send start while the session is running a different turn", () => {
    expect(
      deriveActiveWorkStartedAt(
        latestTurn,
        {
          orchestrationStatus: "running",
          activeTurnId: TurnId.make("turn-2"),
        },
        "2026-02-27T21:11:00.000Z",
      ),
    ).toBe("2026-02-27T21:11:00.000Z");
  });

  it("falls back to sendStartedAt once the latest turn is settled", () => {
    expect(
      deriveActiveWorkStartedAt(
        latestTurn,
        {
          orchestrationStatus: "ready",
          activeTurnId: undefined,
        },
        "2026-02-27T21:11:00.000Z",
      ),
    ).toBe("2026-02-27T21:11:00.000Z");
  });

  it("keeps the session startup timestamp after the local send state clears", () => {
    expect(
      deriveActiveWorkStartedAt(
        latestTurn,
        {
          orchestrationStatus: "starting",
          activeTurnId: undefined,
          updatedAt: "2026-02-27T21:11:00.000Z",
        },
        null,
      ),
    ).toBe("2026-02-27T21:11:00.000Z");
  });

  it("uses sendStartedAt for a fresh send after the prior turn completed", () => {
    expect(
      deriveActiveWorkStartedAt(
        {
          turnId: TurnId.make("turn-1"),
          startedAt: "2026-02-27T21:10:00.000Z",
          completedAt: "2026-02-27T21:10:06.000Z",
        },
        null,
        "2026-02-27T21:11:00.000Z",
      ),
    ).toBe("2026-02-27T21:11:00.000Z");
  });
});

describe("subagent.metadata promoted-run lifecycle", () => {
  /** The three metadata activities a promoted `codex exec` run actually
   *  projects, copied from a live thread: spawn (callId only), the id link
   *  once the rollout is claimed, and completion with the final message. */
  const spawnMetadata = makeActivity({
    id: "meta-1",
    kind: "subagent.metadata",
    summary: "Subagent metadata",
    tone: "info",
    turnId: "76441666-8b1e-471f-973f-9a4df8c68929",
    createdAt: "2026-08-16T22:44:40.796Z",
    payload: {
      callId: "toolu_01VFJG1vAyYoJLjP3U38mFfk",
      status: "running",
      agentRole: "codex",
      objective: "Run sol second-opinion review of sanitizer commit",
      reasoningEffort: "medium",
      reasoningEffortSource: "explicit",
    },
  });
  const linkMetadata = makeActivity({
    id: "meta-2",
    kind: "subagent.metadata",
    summary: "Subagent metadata",
    tone: "info",
    createdAt: "2026-08-16T22:44:45.000Z",
    payload: {
      callId: "toolu_01VFJG1vAyYoJLjP3U38mFfk",
      agentThreadId: "codex-exec:01a00cbf",
      transcriptAgentId: "codex-exec:01a00cbf",
      status: "running",
    },
  });
  const completionMetadata = makeActivity({
    id: "meta-3",
    kind: "subagent.metadata",
    summary: "Subagent metadata",
    tone: "info",
    createdAt: "2026-08-16T22:45:20.385Z",
    payload: {
      callId: "toolu_01VFJG1vAyYoJLjP3U38mFfk",
      status: "completed",
      resultBody: "**Verdict:** Partially sound.",
    },
  });

  it("shows a promoted run while it is still pending an id", () => {
    const history = deriveThreadSubagentHistory([spawnMetadata]);
    expect(history).toHaveLength(1);
    expect(history[0]?.item.role).toBe("codex");
    expect(history[0]?.item.status).toBe("running");
    expect(history[0]?.item.objective).toBe("Run sol second-opinion review of sanitizer commit");
    expect(history[0]?.item.reasoningEffort).toBe("medium");
  });

  it("keeps the provider a launcher named apart from the session reporting the agent", () => {
    // Live: Claude's session reports the run and names Codex as its provider.
    // The reports that follow name only the session.
    const reportedBy = (activity: typeof spawnMetadata, agentProvider?: string) => ({
      ...activity,
      payload: {
        ...(activity.payload as object),
        ...(agentProvider ? { agentProvider } : {}),
        sessionProvider: "claudeAgent",
        sessionProviderInstanceId: "claude-work",
      },
    });
    const [launched] = deriveThreadSubagentHistory([
      reportedBy(spawnMetadata, "codex"),
      reportedBy(linkMetadata),
      reportedBy(completionMetadata),
    ]);
    expect(launched?.item).toMatchObject({
      agentProvider: "codex",
      sessionProvider: "claudeAgent",
      sessionProviderInstanceId: "claude-work",
    });

    // The provider is named only once the agent id is known: the placeholder
    // record the call started as must not wipe it when it takes over.
    const [linkedLate] = deriveThreadSubagentHistory([
      reportedBy(
        {
          ...linkMetadata,
          payload: { agentThreadId: "codex-exec:01a00cbf", status: "running" },
        },
        "codex",
      ),
      reportedBy({ ...spawnMetadata, createdAt: "2026-08-16T22:44:46.000Z" }),
      reportedBy({ ...linkMetadata, createdAt: "2026-08-16T22:44:47.000Z" }),
    ]);
    expect(linkedLate?.item.agentProvider).toBe("codex");
  });

  it("links a roster placeholder to its agent id after the spawn left the window", () => {
    // The roster still holds the run under its spawn call; the spawn activity
    // itself is gone. The link must take that row over, not add a second one.
    const state = deriveSubagentProgressState({
      activities: [linkMetadata],
      latestTurnId: TurnId.make("76441666-8b1e-471f-973f-9a4df8c68929"),
      latestTurnSettled: false,
      subagents: [
        {
          id: "pending:toolu_01VFJG1vAyYoJLjP3U38mFfk",
          agentThreadId: null,
          parentAgentThreadId: null,
          spawnCallId: "toolu_01VFJG1vAyYoJLjP3U38mFfk",
          transcriptAgentId: null,
          turnId: TurnId.make("76441666-8b1e-471f-973f-9a4df8c68929"),
          agentPath: null,
          parentAgentPath: null,
          treeDepth: 0,
          agentProvider: ProviderDriverKind.make("codex"),
          sessionProvider: ProviderDriverKind.make("claudeAgent"),
          nickname: null,
          role: "codex",
          objective: "Run sol second-opinion review of sanitizer commit",
          status: "running",
          requestedModel: null,
          resolvedModel: null,
          reasoningEffort: "medium",
          modelProvenance: null,
          reasoningEffortProvenance: "explicit",
          resultBody: null,
          resultCreatedAt: null,
          createdAt: "2026-08-16T22:44:40.796Z",
          updatedAt: "2026-08-16T22:44:40.796Z",
        },
      ],
    });

    expect(state?.items).toHaveLength(1);
    expect(state?.items[0]).toMatchObject({
      agentThreadId: "codex-exec:01a00cbf",
      agentProvider: "codex",
      sessionProvider: "claudeAgent",
    });
  });

  it("migrates the pending record onto the agent id and settles with the result", () => {
    const history = deriveThreadSubagentHistory([spawnMetadata, linkMetadata, completionMetadata]);
    expect(history).toHaveLength(1);
    const entry = history[0];
    expect(entry?.item.agentThreadId).toBe("codex-exec:01a00cbf");
    expect(entry?.item.status).toBe("completed");
    expect(entry?.item.role).toBe("codex");
    expect(entry?.resultBody).toBe("**Verdict:** Partially sound.");
  });

  it("settles a roster-seeded promoted run from call-id-only lifecycle updates", () => {
    const state = deriveSubagentProgressState({
      activities: [spawnMetadata, linkMetadata, completionMetadata],
      latestTurnId: TurnId.make("76441666-8b1e-471f-973f-9a4df8c68929"),
      latestTurnSettled: false,
      subagents: [
        {
          id: "codex-exec:01a00cbf",
          agentThreadId: "codex-exec:01a00cbf",
          parentAgentThreadId: null,
          spawnCallId: "toolu_01VFJG1vAyYoJLjP3U38mFfk",
          transcriptAgentId: "codex-exec:01a00cbf",
          turnId: TurnId.make("76441666-8b1e-471f-973f-9a4df8c68929"),
          agentPath: null,
          parentAgentPath: null,
          treeDepth: 0,
          nickname: null,
          role: "codex",
          objective: "Run sol second-opinion review of sanitizer commit",
          status: "completed",
          requestedModel: null,
          resolvedModel: "gpt-5.5",
          reasoningEffort: "medium",
          modelProvenance: null,
          reasoningEffortProvenance: "provider",
          resultBody: "**Verdict:** Partially sound.",
          resultCreatedAt: "2026-08-16T22:45:20.385Z",
          createdAt: "2026-08-16T22:44:40.796Z",
          updatedAt: "2026-08-16T22:45:20.385Z",
        },
      ],
    });
    expect(state?.items).toHaveLength(1);
    expect(state?.items[0]?.agentThreadId).toBe("codex-exec:01a00cbf");
    expect(state?.items[0]?.status).toBe("completed");
  });
});

describe("subagent task stream across a provider restart", () => {
  it("does not show a background command as an agent when the harness moves it to the background", () => {
    const activities = [
      makeActivity({
        id: "bash-started",
        kind: "task.started",
        tone: "info",
        turnId: "turn-1",
        createdAt: "2026-09-02T15:16:43.720Z",
        payload: {
          taskId: "bidsyv2wg",
          taskType: "local_bash",
          toolUseId: "toolu_bash",
          detail: "List the failing server test files",
        },
      }),
      // The long-running command hit its foreground limit; the SDK restates it
      // as backgrounded under the command's own tool call.
      makeActivity({
        id: "bash-backgrounded",
        kind: "subagent.metadata",
        tone: "info",
        turnId: "turn-1",
        createdAt: "2026-09-02T15:26:40.735Z",
        payload: { callId: "toolu_bash", isBackgrounded: true },
      }),
      makeActivity({
        id: "bash-completed",
        kind: "task.completed",
        tone: "info",
        createdAt: "2026-09-02T15:32:25.755Z",
        payload: { taskId: "bidsyv2wg", toolUseId: "toolu_bash", status: "completed" },
      }),
    ];

    expect(deriveThreadSubagentHistory(activities)).toEqual([]);
    expect(
      deriveSubagentProgressState({
        activities,
        latestTurnId: TurnId.make("turn-2"),
        latestTurnSettled: false,
      }),
    ).toBeNull();
  });

  it("keeps one row for an agent the model resumes after a provider restart", () => {
    // The roster as the server holds it once the resume has landed: the
    // spawn owns the row, the task id is the transcript link.
    const durable: OrchestrationSubagent = {
      id: "toolu_spawn",
      agentThreadId: "toolu_spawn",
      parentAgentThreadId: null,
      spawnCallId: "toolu_spawn",
      transcriptAgentId: "a53e9dad4acb0ffce",
      turnId: TurnId.make("turn-resume"),
      agentPath: null,
      parentAgentPath: null,
      treeDepth: 0,
      isBackgrounded: true,
      nickname: null,
      role: "general-purpose",
      objective: "Build step 4a server",
      status: "running",
      requestedModel: "opus",
      resolvedModel: "claude-opus-5",
      reasoningEffort: null,
      modelProvenance: "explicit",
      reasoningEffortProvenance: null,
      resultBody: null,
      resultCreatedAt: null,
      createdAt: "2026-09-02T05:05:13.409Z",
      updatedAt: "2026-09-02T19:58:31.950Z",
    };
    const activities = [
      // The reaper replaced the provider process: the roster sweep closed the row.
      makeActivity({
        id: "sweep",
        kind: "subagent.metadata",
        tone: "info",
        turnId: "turn-before",
        createdAt: "2026-09-02T15:39:31.835Z",
        payload: { agentThreadId: "toolu_spawn", callId: "toolu_spawn", status: "interrupted" },
      }),
      // The fresh process knows the lost agent by its task id alone.
      makeActivity({
        id: "lost",
        kind: "task.completed",
        tone: "info",
        createdAt: "2026-09-02T19:57:13.220Z",
        payload: {
          taskId: "a53e9dad4acb0ffce",
          status: "stopped",
          detail: "No completion record was found for background agent",
        },
      }),
      // SendMessage resumed it: the same task, reported under the resuming
      // call, which also restates the spawn flags.
      makeActivity({
        id: "resume-flags",
        kind: "subagent.metadata",
        tone: "info",
        turnId: "turn-resume",
        createdAt: "2026-09-02T19:58:31.948Z",
        payload: { callId: "toolu_send_message", treeDepth: 1, isBackgrounded: true },
      }),
      makeActivity({
        id: "resume-start",
        kind: "task.started",
        tone: "info",
        turnId: "turn-resume",
        createdAt: "2026-09-02T19:58:31.950Z",
        payload: {
          taskId: "a53e9dad4acb0ffce",
          toolUseId: "toolu_send_message",
          taskType: "local_agent",
          subagentType: "general-purpose",
          detail: "Build step 4a server",
        },
      }),
      makeActivity({
        id: "resume-progress",
        kind: "task.progress",
        tone: "info",
        createdAt: "2026-09-02T20:01:00.000Z",
        payload: {
          taskId: "a53e9dad4acb0ffce",
          toolUseId: "toolu_send_message",
          subagentType: "general-purpose",
          detail: "Reading logic test conventions",
          usage: { total_tokens: 231_000, tool_uses: 40 },
        },
      }),
    ];

    const state = deriveSubagentProgressState({
      activities,
      subagents: [durable],
      latestTurnId: TurnId.make("turn-resume"),
      latestTurnSettled: true,
    });
    expect(state?.items).toHaveLength(1);
    expect(state?.items[0]).toMatchObject({
      agentThreadId: "toolu_spawn",
      status: "running",
      turnId: "turn-resume",
      model: "claude-opus-5",
      telemetry: expect.objectContaining({
        step: "Reading logic test conventions",
        totalTokens: 231_000,
      }),
    });
    expect(deriveThreadSubagentHistory(activities, [durable])).toHaveLength(1);

    // The run ends. The adapter holds no spawn for the agent, so it files the
    // final report as a completion of the resuming call, task id attached.
    const finished = deriveThreadSubagentHistory(
      [
        ...activities,
        makeActivity({
          id: "resume-done",
          kind: "task.completed",
          tone: "info",
          createdAt: "2026-09-02T20:10:00.000Z",
          payload: {
            taskId: "a53e9dad4acb0ffce",
            toolUseId: "toolu_send_message",
            status: "completed",
          },
        }),
        makeActivity({
          id: "resume-report",
          kind: "tool.completed",
          createdAt: "2026-09-02T20:10:00.500Z",
          payload: {
            itemType: "collab_agent_tool_call",
            toolCallId: "toolu_send_message",
            status: "completed",
            title: "Subagent task",
            detail: 'Agent "Build step 4a server" finished',
            data: {
              toolName: "Agent",
              input: {},
              result: {
                type: "tool_result",
                tool_use_id: "toolu_send_message",
                content: [{ type: "text", text: "## Report\n\nStep 4a done." }],
              },
              taskNotification: { taskId: "a53e9dad4acb0ffce", status: "completed" },
            },
          },
        }),
      ],
      [durable],
    );
    expect(finished).toHaveLength(1);
    expect(finished[0]?.item).toMatchObject({
      agentThreadId: "toolu_spawn",
      status: "completed",
      objective: "Build step 4a server",
    });
    expect(finished[0]?.resultBody).toBe("## Report\n\nStep 4a done.");
  });

  it("keeps a failed agent failed when its last message lands after the failure", () => {
    const lateMessage = (id: string, createdAt: string) =>
      makeActivity({
        id,
        kind: "tool.updated",
        createdAt,
        payload: {
          itemType: "collab_agent_tool_call",
          toolCallId: "toolu_spawn",
          status: "inProgress",
          title: "Subagent task",
          data: {
            toolName: "Agent",
            input: { description: "Build PR 5", subagent_type: "general-purpose" },
            subagentLiveText: "You've hit your weekly limit",
          },
        },
      });
    const activities = [
      makeActivity({
        id: "spawn",
        kind: "tool.started",
        turnId: "turn-1",
        createdAt: "2026-10-21T19:18:30.000Z",
        payload: {
          itemType: "collab_agent_tool_call",
          toolCallId: "toolu_spawn",
          status: "inProgress",
          title: "Subagent task",
          data: {
            toolName: "Agent",
            input: { description: "Build PR 5", subagent_type: "general-purpose" },
          },
        },
      }),
      makeActivity({
        id: "start",
        kind: "task.started",
        tone: "info",
        turnId: "turn-1",
        createdAt: "2026-10-21T19:18:55.000Z",
        payload: { taskId: "a12bbf4fee5d91d9c", toolUseId: "toolu_spawn", taskType: "local_agent" },
      }),
      lateMessage("message", "2026-10-21T19:36:55.852Z"),
      makeActivity({
        id: "failed",
        kind: "task.completed",
        tone: "info",
        createdAt: "2026-10-21T19:36:55.859Z",
        payload: { taskId: "a12bbf4fee5d91d9c", toolUseId: "toolu_spawn", status: "failed" },
      }),
      // The CLI forwards the agent's last message again after the task failed.
      lateMessage("message-again", "2026-10-21T19:37:07.346Z"),
    ];

    const history = deriveThreadSubagentHistory(activities);
    expect(history).toHaveLength(1);
    expect(history[0]?.item.status).toBe("failed");
  });
});

describe("deriveSubagentProgressState", () => {
  it("keeps parent waits separate from a child's explicit request for input", () => {
    const wait = (status: string, agentsStates: Record<string, { status: string }>) =>
      makeActivity({
        id: `wait-${status}`,
        kind: "tool.started",
        createdAt: "2026-02-23T00:00:01.000Z",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          data: {
            item: {
              id: `call-${status}`,
              type: "collabAgentToolCall",
              tool: "wait",
              status,
              receiverThreadIds: ["working", "question"],
              agentsStates,
            },
          },
        },
      });
    const progress = wait("inProgress", {
      working: { status: "running" },
      question: { status: "waiting" },
    });
    for (const status of ["inProgress", "completed", "failed", "interrupted"]) {
      const empty = deriveSubagentProgressState({
        activities: [wait(status, {})],
        latestTurnId: TurnId.make("turn-1"),
        latestTurnSettled: false,
      });
      expect(empty?.items ?? []).toEqual([]);
      const state = deriveSubagentProgressState({
        activities: [progress, wait(status, {})],
        latestTurnId: TurnId.make("turn-1"),
        latestTurnSettled: false,
      });
      expect(state?.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "working", status: "running" }),
          expect.objectContaining({ id: "question", status: "waiting" }),
        ]),
      );
    }
  });

  it("tracks spawned agents through pending, running, and completed states", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "spawn-started",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.started",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "inProgress",
          data: {
            item: {
              id: "call-spawn",
              type: "collabAgentToolCall",
              tool: "spawnAgent",
              status: "inProgress",
              prompt: "Read-only task. Inspect timeline rendering",
              receiverThreadIds: [],
              agentsStates: {},
              model: "gpt-5.5",
              reasoningEffort: "medium",
            },
          },
        },
      }),
      makeActivity({
        id: "spawn-completed",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              id: "call-spawn",
              type: "collabAgentToolCall",
              tool: "spawnAgent",
              status: "completed",
              prompt: "Read-only task. Inspect timeline rendering",
              receiverThreadIds: ["agent-1"],
              agentNickname: "Heisenberg",
              agentsStates: {
                "agent-1": { status: "pendingInit", message: null },
              },
              model: "gpt-5.5",
              reasoningEffort: "medium",
            },
          },
        },
      }),
      makeActivity({
        id: "wait-started",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "tool.started",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "inProgress",
          data: {
            item: {
              id: "call-wait",
              type: "collabAgentToolCall",
              tool: "wait",
              status: "inProgress",
              receiverThreadIds: ["agent-1"],
              agentsStates: {
                "agent-1": { status: "running", message: null },
              },
            },
          },
        },
      }),
      makeActivity({
        id: "close-completed",
        createdAt: "2026-02-23T00:00:04.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              id: "call-close",
              type: "collabAgentToolCall",
              tool: "closeAgent",
              status: "completed",
              receiverThreadIds: ["agent-1"],
              agentsStates: {
                "agent-1": { status: "completed", message: "Done" },
              },
            },
          },
        },
      }),
    ];

    const activeState = deriveSubagentProgressState({
      activities: activities.slice(0, 3),
      latestTurnId: TurnId.make("turn-1"),
      latestTurnSettled: false,
    });
    expect(activeState).toMatchObject({
      activeCount: 1,
      completedCount: 0,
      totalCount: 1,
      summary: "1 subagent active",
      badge: { label: "1", tone: "active", pulse: true },
    });
    expect(activeState?.items[0]).toMatchObject({
      id: "agent-1",
      agentThreadId: "agent-1",
      nickname: "Heisenberg",
      label: "Subagent",
      objective: "Inspect timeline rendering",
      status: "running",
      model: "gpt-5.5",
      reasoningEffort: "medium",
    });

    const completedState = deriveSubagentProgressState({
      activities,
      latestTurnId: TurnId.make("turn-1"),
      latestTurnSettled: false,
    });
    expect(completedState).toMatchObject({
      activeCount: 0,
      completedCount: 1,
      failedCount: 0,
      totalCount: 1,
      summary: "1 subagent finished",
      badge: { label: "1", tone: "complete", pulse: false },
      items: [expect.objectContaining({ status: "completed", statusLabel: "Done" })],
    });

    expect(
      deriveSubagentProgressState({
        activities,
        latestTurnId: TurnId.make("turn-1"),
        latestTurnSettled: true,
      }),
    ).toBeNull();
  });

  it("reports the model and effort a Claude spawn asked for, plus its task counters", () => {
    const spawn = makeActivity({
      id: "claude-model-spawn",
      createdAt: "2026-02-23T00:00:01.000Z",
      kind: "tool.started",
      turnId: "turn-1",
      payload: {
        itemType: "collab_agent_tool_call",
        status: "inProgress",
        title: "Subagent task",
        toolCallId: "toolu_model",
        data: {
          toolName: "Task",
          input: {
            description: "Survey the repo",
            subagent_type: "Explore",
            model: "opus",
            effort: "high",
          },
        },
      },
    });
    const progress = makeActivity({
      id: "claude-model-progress",
      createdAt: "2026-02-23T00:00:04.000Z",
      kind: "task.progress",
      turnId: "turn-1",
      payload: {
        taskId: "a720e480",
        toolUseId: "toolu_model",
        subagentType: "Explore",
        detail: "Running Show recent commits",
        lastToolName: "Bash",
        usage: { total_tokens: 18_204, tool_uses: 8, duration_ms: 30_120 },
      },
    });

    const state = deriveSubagentProgressState({
      activities: [spawn, progress],
      latestTurnId: TurnId.make("turn-1"),
      latestTurnSettled: false,
    });

    expect(state?.items[0]).toMatchObject({
      model: "opus",
      reasoningEffort: "high",
      // The provider's task id addresses the transcript; the record is keyed by
      // the spawning tool call.
      transcriptAgentId: "a720e480",
      telemetry: {
        step: "Running Show recent commits",
        totalTokens: 18_204,
        toolUses: 8,
        durationMs: 30_120,
      },
    });
  });

  it("sums a Codex child's own edits into its telemetry", () => {
    const spawn = makeActivity({
      id: "codex-edit-spawn",
      createdAt: "2026-02-23T00:00:01.000Z",
      kind: "tool.completed",
      turnId: "turn-1",
      payload: {
        itemType: "collab_agent_tool_call",
        status: "completed",
        data: {
          item: {
            id: "call-spawn",
            type: "collabAgentToolCall",
            tool: "spawnAgent",
            status: "completed",
            prompt: "editor: Rename the helper",
            receiverThreadIds: ["agent-1"],
            agentsStates: { "agent-1": { status: "running", message: null } },
          },
        },
      },
    });
    const edit = (id: string, path: string, additions: number, deletions: number) =>
      makeActivity({
        id,
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        summary: "File change",
        payload: {
          itemType: "file_change",
          status: "completed",
          toolCallId: id,
          sourceAgentThreadId: "agent-1",
          data: { toolName: "Edit", changes: [{ path, kind: "update", additions, deletions }] },
        },
      });

    const state = deriveSubagentProgressState({
      activities: [
        spawn,
        edit("child-edit-1", "src/a.ts", 12, 3),
        edit("child-edit-2", "src/b.ts", 4, 1),
      ],
      latestTurnId: TurnId.make("turn-1"),
      latestTurnSettled: false,
    });

    expect(state?.items[0]).toMatchObject({
      id: "agent-1",
      telemetry: { additions: 16, deletions: 4 },
    });
  });

  it("keeps a Claude agent's task counters and its edit totals on the same telemetry", () => {
    const spawn = makeActivity({
      id: "claude-edit-spawn",
      createdAt: "2026-02-23T00:00:01.000Z",
      kind: "tool.started",
      turnId: "turn-1",
      payload: {
        itemType: "collab_agent_tool_call",
        status: "inProgress",
        title: "Subagent task",
        toolCallId: "toolu_edit",
        data: { toolName: "Task", input: { description: "Rename it", subagent_type: "Explore" } },
      },
    });
    const progress = makeActivity({
      id: "claude-edit-progress",
      createdAt: "2026-02-23T00:00:02.000Z",
      kind: "task.progress",
      turnId: "turn-1",
      payload: {
        taskId: "b91f",
        toolUseId: "toolu_edit",
        subagentType: "Explore",
        detail: "Editing src/helper.ts",
        usage: { total_tokens: 4_200, tool_uses: 3, duration_ms: 9_000 },
      },
    });
    // The agent's edit reaches the parent as a forwarded item, never as task
    // usage, so it only counts if both feeds land on the same record. Claude
    // states the owning agent inside `data`, which is the only free-form part
    // of a runtime item payload.
    const edit = makeActivity({
      id: "claude-edit-file-change",
      createdAt: "2026-02-23T00:00:03.000Z",
      kind: "tool.completed",
      turnId: "turn-1",
      summary: "File change",
      payload: {
        itemType: "file_change",
        status: "completed",
        toolCallId: "sub-edit-1",
        data: {
          toolName: "Edit",
          changes: [{ path: "src/helper.ts", kind: "update", additions: 7, deletions: 2 }],
          sourceAgentThreadId: "toolu_edit",
          sourceAgentLabel: "Explore",
        },
      },
    });

    const state = deriveSubagentProgressState({
      activities: [spawn, progress, edit],
      latestTurnId: TurnId.make("turn-1"),
      latestTurnSettled: false,
    });

    expect(state?.items[0]?.telemetry).toMatchObject({
      step: "Editing src/helper.ts",
      totalTokens: 4_200,
      toolUses: 3,
      additions: 7,
      deletions: 2,
    });
    // The same attribution is what keeps the edit out of the conversation's
    // own work rows.
    expect(deriveWorkLogEntries([edit])[0]).toMatchObject({
      sourceAgentThreadId: "toolu_edit",
    });
  });

  it("streams live subagent text and clears it once the result lands", () => {
    const taskInput = {
      description: "Audit the SQL changes",
      prompt: "Audit the SQL changes",
      subagent_type: "code-reviewer",
    };
    const spawn = makeActivity({
      id: "claude-live-spawn",
      createdAt: "2026-02-23T00:00:01.000Z",
      kind: "tool.started",
      turnId: "turn-1",
      payload: {
        itemType: "collab_agent_tool_call",
        status: "inProgress",
        title: "Subagent task",
        toolCallId: "tool-agent-live",
        data: { toolName: "Task", input: taskInput },
      },
    });
    const liveUpdate = makeActivity({
      id: "claude-live-update",
      createdAt: "2026-02-23T00:00:02.000Z",
      kind: "tool.updated",
      turnId: "turn-1",
      payload: {
        itemType: "collab_agent_tool_call",
        status: "inProgress",
        title: "Subagent task",
        toolCallId: "tool-agent-live",
        data: {
          toolName: "Task",
          input: taskInput,
          subagentLiveText: "Scanning migrations now.",
          subagentLiveTextAt: "2026-02-23T00:00:02.000Z",
        },
      },
    });
    const statusOnlyUpdate = makeActivity({
      id: "claude-live-status",
      createdAt: "2026-02-23T00:00:03.000Z",
      kind: "tool.updated",
      turnId: "turn-1",
      payload: {
        itemType: "collab_agent_tool_call",
        status: "inProgress",
        title: "Subagent task",
        toolCallId: "tool-agent-live",
        data: { toolName: "Task", input: taskInput },
      },
    });
    const completion = makeActivity({
      id: "claude-live-complete",
      createdAt: "2026-02-23T00:00:04.000Z",
      kind: "tool.completed",
      turnId: "turn-1",
      payload: {
        itemType: "collab_agent_tool_call",
        status: "completed",
        title: "Subagent task",
        toolCallId: "tool-agent-live",
        data: {
          toolName: "Task",
          input: taskInput,
          result: {
            type: "tool_result",
            tool_use_id: "tool-agent-live",
            content: [{ type: "text", text: "Migrations look correct." }],
          },
        },
      },
    });

    const running = deriveSubagentProgressState({
      activities: [spawn, liveUpdate, statusOnlyUpdate],
      latestTurnId: TurnId.make("turn-1"),
      latestTurnSettled: false,
    });
    // Live text survives later status-only merges until the result lands.
    expect(running?.items[0]).toMatchObject({
      status: "running",
      liveBody: "Scanning migrations now.",
    });
    expect(deriveSubagentLiveEntries([spawn, liveUpdate, statusOnlyUpdate])).toEqual([
      expect.objectContaining({
        id: "subagent-live:turn-1:tool-agent-live",
        createdAt: "2026-02-23T00:00:02.000Z",
        agentThreadId: "tool-agent-live",
        body: "Scanning migrations now.",
      }),
    ]);

    const completed = deriveSubagentProgressState({
      activities: [spawn, liveUpdate, statusOnlyUpdate, completion],
      latestTurnId: TurnId.make("turn-1"),
      latestTurnSettled: false,
    });
    expect(completed?.items[0]).toMatchObject({
      status: "completed",
      liveBody: null,
    });
    expect(deriveSubagentLiveEntries([spawn, liveUpdate, statusOnlyUpdate, completion])).toEqual(
      [],
    );
  });

  it("attributes forwarded Codex child activities to a subagent lane", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "child-command",
        kind: "tool.started",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          sourceAgentThreadId: "agent-codex-1",
          sourceAgentLabel: "Runtime trace",
          data: { command: "rg providerThreadId" },
        },
      }),
    ]);

    expect(entries).toEqual([
      expect.objectContaining({
        subagentTask: {
          subagentType: "Runtime trace",
          toolUseId: "agent-codex-1",
        },
      }),
    ]);
  });

  it("keeps failed subagents visible after the turn settles", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "spawn-completed",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              id: "call-spawn",
              type: "collabAgentToolCall",
              tool: "spawnAgent",
              status: "completed",
              prompt: "reviewer: Inspect timeline rendering",
              receiverThreadIds: ["agent-1"],
              agentsStates: {
                "agent-1": { status: "running", message: null },
              },
            },
          },
        },
      }),
      makeActivity({
        id: "wait-completed",
        createdAt: "2026-02-23T00:00:04.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              id: "call-wait",
              type: "collabAgentToolCall",
              tool: "wait",
              status: "completed",
              receiverThreadIds: ["agent-1"],
              agentsStates: {
                "agent-1": { status: "errored", message: "Subagent failed." },
              },
            },
          },
        },
      }),
    ];

    expect(
      deriveSubagentProgressState({
        activities,
        latestTurnId: TurnId.make("turn-1"),
        latestTurnSettled: true,
      }),
    ).toMatchObject({
      activeCount: 0,
      failedCount: 1,
      totalCount: 1,
      summary: "1 subagent needs attention",
      badge: { label: "1", tone: "warning", pulse: false },
      items: [expect.objectContaining({ status: "failed", statusLabel: "Error" })],
    });
  });

  it("tracks in-progress Claude Agent tool calls as subagents", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "claude-agent-started",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.started",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "inProgress",
          title: "Subagent task",
          detail: "code-reviewer: Inspect timeline rendering",
          toolCallId: "tool-agent-1",
          data: {
            toolName: "Agent",
            input: {
              description: "Inspect timeline rendering",
              prompt: "Audit the subagent row rendering.",
              subagent_type: "code-reviewer",
            },
          },
        },
      }),
    ];

    expect(
      deriveSubagentProgressState({
        activities,
        latestTurnId: TurnId.make("turn-1"),
        latestTurnSettled: false,
      }),
    ).toMatchObject({
      activeCount: 1,
      completedCount: 0,
      totalCount: 1,
      summary: "1 subagent active",
      items: [
        expect.objectContaining({
          id: "tool-agent-1",
          agentThreadId: "tool-agent-1",
          label: "Code reviewer subagent",
          role: "code-reviewer",
          objective: "Inspect timeline rendering",
          status: "running",
          statusLabel: "Running",
        }),
      ],
    });
  });

  it("tracks native Codex subagent activity by agent identity", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "native-agent-started",
        createdAt: "2026-07-13T18:38:47.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              type: "subAgentActivity",
              agentThreadId: "agent-native-1",
              agentPath: "/root/implementation_review",
              kind: "started",
              tool: "spawnAgent",
              status: "inProgress",
              receiverThreadIds: ["agent-native-1"],
              agentsStates: {
                "agent-native-1": { status: "running", message: null },
              },
            },
          },
        },
      }),
      makeActivity({
        id: "empty-wait-poll",
        createdAt: "2026-07-13T18:38:48.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              id: "call-wait",
              type: "collabAgentToolCall",
              tool: "wait",
              status: "completed",
              receiverThreadIds: [],
              agentsStates: {},
            },
          },
        },
      }),
      makeActivity({
        id: "native-agent-interacted",
        createdAt: "2026-07-13T18:38:49.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              type: "subAgentActivity",
              agentThreadId: "agent-native-1",
              agentPath: "/root/implementation_review",
              kind: "interacted",
              tool: "sendInput",
              status: "inProgress",
              receiverThreadIds: ["agent-native-1"],
              agentsStates: {
                "agent-native-1": { status: "running", message: null },
              },
            },
          },
        },
      }),
      makeActivity({
        id: "native-agent-command",
        createdAt: "2026-07-13T18:38:49.500Z",
        kind: "tool.started",
        turnId: "turn-1",
        summary: "Ran command",
        payload: {
          itemType: "command_execution",
          status: "inProgress",
          title: "Ran command",
          sourceAgentThreadId: "agent-native-1",
          data: { command: "rg implementation_review" },
        },
      }),
      makeActivity({
        id: "synthetic-native-agent-result",
        createdAt: "2026-07-13T18:38:50.000Z",
        kind: "subagent.result",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              id: "subagent-response:agent-native-1",
              type: "collabAgentToolCall",
              tool: "wait",
              status: "completed",
              receiverThreadIds: ["agent-native-1"],
              agentsStates: {
                "agent-native-1": { status: "completed", message: "Review complete." },
              },
            },
          },
        },
      }),
    ];

    const runningState = deriveSubagentProgressState({
      activities: activities.slice(0, 4),
      latestTurnId: TurnId.make("turn-1"),
      latestTurnSettled: false,
    });
    expect(runningState).toMatchObject({
      activeCount: 1,
      completedCount: 0,
      totalCount: 1,
      items: [
        expect.objectContaining({
          id: "agent-native-1",
          agentThreadId: "agent-native-1",
          agentPath: "/root/implementation_review",
          parentAgentPath: null,
          treeDepth: 0,
          role: "implementation_review",
          label: "Implementation review subagent",
          status: "running",
          telemetry: expect.objectContaining({ step: "Running command" }),
        }),
      ],
    });

    expect(
      deriveSubagentProgressState({
        activities: activities.slice(0, 4),
        latestTurnId: TurnId.make("turn-2"),
        latestTurnSettled: false,
      }),
    ).toMatchObject({
      activeCount: 1,
      items: [expect.objectContaining({ id: "agent-native-1", status: "running" })],
    });

    const completedState = deriveSubagentProgressState({
      activities,
      latestTurnId: TurnId.make("turn-1"),
      latestTurnSettled: false,
    });
    expect(completedState).toMatchObject({
      activeCount: 0,
      completedCount: 1,
      totalCount: 1,
      summary: "1 subagent finished",
      items: [expect.objectContaining({ id: "agent-native-1", status: "completed" })],
    });

    expect(
      deriveSubagentProgressState({
        activities,
        latestTurnId: TurnId.make("turn-1"),
        latestTurnSettled: true,
      }),
    ).toBeNull();
    expect(
      deriveSubagentProgressState({
        activities,
        latestTurnId: TurnId.make("turn-2"),
        latestTurnSettled: false,
      }),
    ).toBeNull();
  });

  it("keeps a finished Codex agent idle after a message until its child turn starts", () => {
    const activities = [
      makeActivity({
        id: "child-result",
        createdAt: "2026-09-05T06:38:52.000Z",
        kind: "subagent.result",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              id: "subagent-response:agent-child",
              type: "collabAgentToolCall",
              tool: "wait",
              status: "completed",
              receiverThreadIds: ["agent-child"],
              agentsStates: {
                "agent-child": { status: "completed", message: "Review complete." },
              },
            },
          },
        },
      }),
      // Saved activities from older servers claim that any interaction starts
      // work, including a send_message delivered after the child's final reply.
      makeActivity({
        id: "child-message",
        createdAt: "2026-09-05T06:40:10.000Z",
        kind: "tool.completed",
        turnId: "turn-2",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              id: "message-call",
              type: "subAgentActivity",
              kind: "interacted",
              agentThreadId: "agent-child",
              agentPath: "/root/review",
              tool: "sendInput",
              status: "inProgress",
              receiverThreadIds: ["agent-child"],
              agentsStates: { "agent-child": { status: "running" } },
            },
          },
        },
      }),
    ];
    const settled = deriveSubagentActivityState({
      activities,
      latestTurnId: TurnId.make("turn-2"),
      latestTurnSettled: true,
    });

    expect(settled.progress).toBeNull();
    expect(settled.history).toMatchObject([
      { item: { status: "completed", turnId: "turn-1" }, resultBody: "Review complete." },
    ]);
    expect(settled.resultEntries).toMatchObject([{ body: "Review complete." }]);
    expect(settled.liveEntries).toEqual([]);

    const resumed = deriveSubagentActivityState({
      activities: [
        ...activities,
        makeActivity({
          id: "child-turn-started",
          createdAt: "2026-09-05T06:41:00.000Z",
          kind: "subagent.metadata",
          turnId: "turn-2",
          payload: { agentThreadId: "agent-child", status: "running" },
        }),
      ],
      latestTurnId: TurnId.make("turn-2"),
      latestTurnSettled: true,
    });

    expect(resumed.progress).toMatchObject({
      activeCount: 1,
      items: [{ agentThreadId: "agent-child", status: "running" }],
    });
    expect(resumed.history).toHaveLength(1);
  });

  it("shows an agent whose end was never reported as stopped once its session stopped", () => {
    const orphan: OrchestrationSubagent = {
      id: "toolu_orphan",
      agentThreadId: "toolu_orphan",
      parentAgentThreadId: null,
      spawnCallId: "toolu_orphan",
      transcriptAgentId: "a-orphan",
      turnId: TurnId.make("turn-1"),
      agentPath: null,
      parentAgentPath: null,
      treeDepth: 0,
      nickname: null,
      role: "general-purpose",
      objective: "Inventory features",
      status: "running",
      requestedModel: null,
      resolvedModel: null,
      reasoningEffort: null,
      modelProvenance: null,
      reasoningEffortProvenance: null,
      resultBody: null,
      resultCreatedAt: null,
      createdAt: "2026-07-01T22:40:00.000Z",
      updatedAt: "2026-07-01T22:43:58.653Z",
    };
    const input = {
      activities: [],
      subagents: [orphan],
      latestTurnId: TurnId.make("turn-1"),
      latestTurnSettled: true,
    };

    expect(deriveSubagentActivityState(input).progress).toMatchObject({ activeCount: 1 });
    const stopped = deriveSubagentActivityState({ ...input, sessionStopped: true });
    expect(stopped.progress).toMatchObject({ activeCount: 0, stoppedCount: 1 });
    expect(stopped.history).toMatchObject([
      { item: { status: "interrupted", statusLabel: "Stopped" } },
    ]);
  });

  it("does not expose root conversation interactions as running subagents", () => {
    const childStarted = makeActivity({
      id: "native-child-started",
      createdAt: "2026-07-24T19:58:41.647Z",
      kind: "tool.completed",
      turnId: "turn-1",
      payload: {
        itemType: "collab_agent_tool_call",
        status: "completed",
        data: {
          item: {
            type: "subAgentActivity",
            agentThreadId: "agent-child",
            agentPath: "/root/commentary_before_actions",
            kind: "started",
            tool: "spawnAgent",
            status: "inProgress",
            receiverThreadIds: ["agent-child"],
            agentsStates: {
              "agent-child": { status: "running", message: null },
            },
          },
        },
      },
    });
    const rootInteracted = makeActivity({
      id: "native-root-interacted",
      createdAt: "2026-07-24T19:58:46.319Z",
      kind: "tool.completed",
      turnId: "turn-1",
      payload: {
        itemType: "collab_agent_tool_call",
        status: "completed",
        data: {
          item: {
            type: "subAgentActivity",
            agentThreadId: "agent-root",
            agentPath: "/root",
            kind: "interacted",
            tool: "sendInput",
            status: "inProgress",
            receiverThreadIds: ["agent-root"],
            agentsStates: {
              "agent-root": { status: "running", message: null },
            },
          },
        },
      },
    });
    const childCompleted = makeActivity({
      id: "native-child-result",
      createdAt: "2026-07-24T19:59:02.833Z",
      kind: "subagent.result",
      turnId: "turn-1",
      payload: {
        itemType: "collab_agent_tool_call",
        status: "completed",
        data: {
          item: {
            id: "subagent-response:agent-child",
            type: "collabAgentToolCall",
            tool: "wait",
            status: "completed",
            receiverThreadIds: ["agent-child"],
            agentsStates: {
              "agent-child": { status: "completed", message: "Completed child result." },
            },
          },
        },
      },
    });

    expect(
      deriveSubagentProgressState({
        activities: [childStarted, rootInteracted],
        latestTurnId: TurnId.make("turn-1"),
        latestTurnSettled: false,
      })?.items,
    ).toEqual([
      expect.objectContaining({
        agentThreadId: "agent-child",
        agentPath: "/root/commentary_before_actions",
        status: "running",
      }),
    ]);

    expect(
      deriveSubagentProgressState({
        activities: [childStarted, rootInteracted, childCompleted],
        latestTurnId: TurnId.make("turn-1"),
        latestTurnSettled: true,
      }),
    ).toBeNull();
  });

  it("derives a stable hierarchy from native Codex agent paths", () => {
    const spawnActivity = (input: {
      id: string;
      agentThreadId: string;
      agentPath: string;
      createdAt: string;
    }): OrchestrationThreadActivity =>
      makeActivity({
        id: input.id,
        createdAt: input.createdAt,
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              type: "subAgentActivity",
              kind: "started",
              agentThreadId: input.agentThreadId,
              agentPath: input.agentPath,
              tool: "spawnAgent",
              status: "inProgress",
              receiverThreadIds: [input.agentThreadId],
              agentsStates: {
                [input.agentThreadId]: { status: "running", message: null },
              },
            },
          },
        },
      });

    const state = deriveSubagentProgressState({
      activities: [
        spawnActivity({
          id: "spawn-research",
          agentThreadId: "agent-research",
          agentPath: "/root/research",
          createdAt: "2026-07-13T18:38:47.000Z",
        }),
        spawnActivity({
          id: "spawn-database",
          agentThreadId: "agent-database",
          agentPath: "/root/research/database",
          createdAt: "2026-07-13T18:38:48.000Z",
        }),
      ],
      latestTurnId: TurnId.make("turn-1"),
      latestTurnSettled: false,
    });

    expect(state?.items).toMatchObject([
      {
        id: "agent-research",
        agentPath: "/root/research",
        parentAgentPath: null,
        treeDepth: 0,
      },
      {
        id: "agent-database",
        agentPath: "/root/research/database",
        parentAgentPath: "/root/research",
        treeDepth: 1,
      },
    ]);
  });
});

describe("deriveSubagentResultEntries", () => {
  it("extracts final subagent messages from close-agent states", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "spawn-completed",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              id: "call-spawn",
              type: "collabAgentToolCall",
              tool: "spawnAgent",
              status: "completed",
              prompt: "reviewer: Inspect timeline rendering",
              receiverThreadIds: ["agent-1"],
              agentNickname: "Heisenberg",
              agentsStates: {
                "agent-1": { status: "pendingInit", message: null },
              },
              model: "gpt-5.5",
              reasoningEffort: "high",
            },
          },
        },
      }),
      makeActivity({
        id: "close-completed",
        createdAt: "2026-02-23T00:00:04.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              id: "call-close",
              type: "collabAgentToolCall",
              tool: "closeAgent",
              status: "completed",
              receiverThreadIds: ["agent-1"],
              agentsStates: {
                "agent-1": {
                  status: "completed",
                  message: "**Finding:** timeline rows can render subagent output.",
                },
              },
            },
          },
        },
      }),
    ];

    expect(deriveSubagentResultEntries(activities)).toEqual([
      {
        id: "subagent-result:turn-1:agent-1",
        createdAt: "2026-02-23T00:00:04.000Z",
        turnId: "turn-1",
        agentThreadId: "agent-1",
        label: "Reviewer subagent",
        nickname: "Heisenberg",
        role: "reviewer",
        objective: "Inspect timeline rendering",
        status: "completed",
        agentProvider: null,
        sessionProvider: null,
        sessionProviderInstanceId: null,
        body: "**Finding:** timeline rows can render subagent output.",
        model: "gpt-5.5",
        reasoningEffort: "high",
      },
    ]);
  });

  it("uses subagent nicknames that first appear on terminal close-agent states", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "spawn-completed",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              id: "call-spawn",
              type: "collabAgentToolCall",
              tool: "spawnAgent",
              status: "completed",
              prompt: "For this render check, output one sentence.",
              receiverThreadIds: ["agent-1"],
              agentsStates: {
                "agent-1": { status: "running", message: null },
              },
            },
          },
        },
      }),
      makeActivity({
        id: "close-completed",
        createdAt: "2026-02-23T00:00:04.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              id: "call-close",
              type: "collabAgentToolCall",
              tool: "closeAgent",
              status: "completed",
              receiverThreadIds: ["agent-1"],
              agentNickname: "Euclid",
              agentsStates: {
                "agent-1": {
                  status: "completed",
                  message: "Willy: hello from a background helper.",
                },
              },
            },
          },
        },
      }),
    ];

    expect(deriveSubagentResultEntries(activities)).toEqual([
      expect.objectContaining({
        agentThreadId: "agent-1",
        label: "Subagent",
        nickname: "Euclid",
        body: "Willy: hello from a background helper.",
      }),
    ]);
  });

  it("extracts final Claude Agent tool results into styled subagent result entries", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "claude-agent-started",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.started",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "inProgress",
          title: "Subagent task",
          detail: "code-reviewer: Inspect timeline rendering",
          toolCallId: "tool-agent-1",
          data: {
            toolName: "Agent",
            input: {
              description: "Inspect timeline rendering",
              prompt: "Audit the subagent row rendering.",
              subagent_type: "code-reviewer",
            },
          },
        },
      }),
      makeActivity({
        id: "claude-agent-completed",
        createdAt: "2026-02-23T00:00:04.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          title: "Subagent task",
          detail: "code-reviewer: Inspect timeline rendering",
          toolCallId: "tool-agent-1",
          data: {
            toolName: "Agent",
            input: {
              description: "Inspect timeline rendering",
              prompt: "Audit the subagent row rendering.",
              subagent_type: "code-reviewer",
            },
            result: {
              type: "tool_result",
              tool_use_id: "tool-agent-1",
              content: [
                {
                  type: "text",
                  text: "**Finding:** Claude subagent output is visible.",
                },
              ],
            },
          },
        },
      }),
    ];

    expect(deriveSubagentResultEntries(activities)).toEqual([
      {
        id: "subagent-result:turn-1:tool-agent-1",
        createdAt: "2026-02-23T00:00:04.000Z",
        turnId: "turn-1",
        agentThreadId: "tool-agent-1",
        label: "Code reviewer subagent",
        role: "code-reviewer",
        objective: "Inspect timeline rendering",
        status: "completed",
        agentProvider: null,
        sessionProvider: null,
        sessionProviderInstanceId: null,
        body: "**Finding:** Claude subagent output is visible.",
        model: null,
        reasoningEffort: null,
      },
    ]);
  });

  it("strips Claude Agent continuation metadata from styled subagent output", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "claude-agent-completed",
        createdAt: "2026-02-23T00:00:04.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          title: "Subagent task",
          detail: "general-purpose: Output sample sentences to chat",
          toolCallId: "tool-agent-1",
          data: {
            toolName: "Agent",
            input: {
              description: "Output sample sentences to chat",
              subagent_type: "general-purpose",
            },
            result: {
              type: "tool_result",
              tool_use_id: "tool-agent-1",
              content: [
                {
                  type: "text",
                  text: [
                    "Hello again. This is the useful subagent output.",
                    "",
                    "agentId: a69ec8d2ea0d135cc (use SendMessage with to: 'a69ec8d2ea0d135cc', summary: '<5-10 word recap>' to continue this agent) <usage>subagent_tokens: 9870 tool_uses: 0 duration_ms: 2430</usage>",
                  ].join("\n"),
                },
              ],
            },
          },
        },
      }),
    ];

    expect(deriveSubagentResultEntries(activities)).toEqual([
      expect.objectContaining({
        body: "Hello again. This is the useful subagent output.",
      }),
    ]);
  });

  it("keeps background Claude subagents running on launch acknowledgments", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "claude-bg-agent-started",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.started",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "inProgress",
          title: "Subagent task",
          toolCallId: "tool-agent-bg",
          data: {
            toolName: "Task",
            input: {
              description: "Inventory Threadlines features",
              prompt: "Catalog every feature thoroughly.",
              subagent_type: "Explore",
              run_in_background: true,
            },
          },
        },
      }),
      makeActivity({
        id: "claude-bg-agent-launch-ack",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          title: "Subagent task",
          toolCallId: "tool-agent-bg",
          data: {
            toolName: "Task",
            input: {
              description: "Inventory Threadlines features",
              subagent_type: "Explore",
              run_in_background: true,
            },
            result: {
              type: "tool_result",
              tool_use_id: "tool-agent-bg",
              content: [
                {
                  type: "text",
                  text:
                    "Async agent launched successfully. agentId: agent-bg-1 (internal ID - do " +
                    "not mention to user. Use SendMessage with to: 'agent-bg-1', summary: " +
                    "'<5-10 word recap>' to continue this agent.) The agent is working in the " +
                    "background. You will be notified automatically when it completes.",
                },
              ],
            },
          },
        },
      }),
    ];

    expect(deriveSubagentResultEntries(activities)).toEqual([]);

    const progress = deriveSubagentProgressState({
      activities,
      latestTurnId: TurnId.make("turn-1"),
    });
    expect(progress?.items).toEqual([
      expect.objectContaining({
        agentThreadId: "tool-agent-bg",
        role: "Explore",
        status: "running",
      }),
    ]);
  });

  it("trusts Claude's structured async launch status over acknowledgment prose", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "claude-structured-bg-agent-launch",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          title: "Subagent task",
          toolCallId: "tool-structured-agent-bg",
          data: {
            toolName: "Agent",
            input: {
              description: "Review snapshot handling",
              subagent_type: "code-reviewer",
              run_in_background: true,
            },
            result: {
              type: "tool_result",
              tool_use_id: "tool-structured-agent-bg",
              content: [{ type: "text", text: "Background work accepted." }],
            },
            structuredResult: {
              status: "async_launched",
              agentId: "agent-structured-1",
              description: "Review snapshot handling",
              prompt: "Review the implementation.",
              outputFile: "C:/tmp/agent-structured-1.output",
            },
          },
        },
      }),
    ];

    expect(deriveSubagentResultEntries(activities)).toEqual([]);
    expect(
      deriveSubagentProgressState({ activities, latestTurnId: TurnId.make("turn-1") })?.items,
    ).toEqual([
      expect.objectContaining({
        agentThreadId: "tool-structured-agent-bg",
        role: "code-reviewer",
        status: "running",
      }),
    ]);
  });

  it("keeps a live background agent visible after a new turn starts", () => {
    const spawnActivities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "claude-bg-agent-launch-ack",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          title: "Subagent task",
          toolCallId: "tool-agent-bg",
          data: {
            toolName: "Task",
            input: {
              description: "Inventory Threadlines features",
              subagent_type: "Explore",
              run_in_background: true,
            },
            result: {
              type: "tool_result",
              tool_use_id: "tool-agent-bg",
              content: [
                {
                  type: "text",
                  text: "Async agent launched successfully. agentId: agent-bg-1 (internal ID - do not mention to user. Use SendMessage with to: 'agent-bg-1', summary: '<recap>' to continue this agent.) The agent is working in the background.",
                },
              ],
            },
          },
        },
      }),
      makeActivity({
        id: "claude-bg-agent-task-progress",
        createdAt: "2026-02-23T00:00:20.000Z",
        kind: "task.progress",
        turnId: "turn-2",
        payload: {
          taskId: "task-bg-agent",
          detail: "Reading contracts",
          toolUseId: "tool-agent-bg",
          subagentType: "Explore",
        },
      }),
    ];

    // Without the linked task the spawn from turn-1 would fall out of scope.
    const progress = deriveSubagentProgressState({
      activities: spawnActivities,
      latestTurnId: TurnId.make("turn-2"),
    });
    expect(progress?.items).toEqual([
      expect.objectContaining({
        agentThreadId: "tool-agent-bg",
        role: "Explore",
        status: "running",
      }),
    ]);

    const settledActivities = [
      ...spawnActivities,
      makeActivity({
        id: "claude-bg-agent-task-completed",
        createdAt: "2026-02-23T00:00:30.000Z",
        kind: "task.completed",
        payload: {
          taskId: "task-bg-agent",
          status: "completed",
          toolUseId: "tool-agent-bg",
        },
      }),
    ];

    expect(
      deriveSubagentProgressState({
        activities: settledActivities,
        latestTurnId: TurnId.make("turn-2"),
      }),
    ).toBeNull();
  });

  it("settles a background agent when its completion arrives without a toolUseId", () => {
    // A session restart makes the SDK synthesize the completion itself
    // ("no completion record found..."): status "stopped", taskId only. The
    // agent must settle through the taskId link instead of running forever.
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "claude-bg-agent-launch-ack",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          title: "Subagent task",
          toolCallId: "tool-agent-bg",
          data: {
            toolName: "Task",
            input: {
              description: "Inventory Threadlines features",
              subagent_type: "Explore",
              run_in_background: true,
            },
            result: {
              type: "tool_result",
              tool_use_id: "tool-agent-bg",
              content: [
                {
                  type: "text",
                  text: "Async agent launched successfully. agentId: agent-bg-1 (internal ID - do not mention to user. Use SendMessage with to: 'agent-bg-1', summary: '<recap>' to continue this agent.) The agent is working in the background.",
                },
              ],
            },
          },
        },
      }),
      makeActivity({
        id: "claude-bg-agent-task-progress",
        createdAt: "2026-02-23T00:00:20.000Z",
        kind: "task.progress",
        turnId: "turn-2",
        payload: {
          taskId: "task-bg-agent",
          detail: "Reading contracts",
          toolUseId: "tool-agent-bg",
          subagentType: "Explore",
        },
      }),
      makeActivity({
        id: "claude-bg-agent-task-stopped",
        createdAt: "2026-02-23T00:00:30.000Z",
        kind: "task.completed",
        payload: {
          taskId: "task-bg-agent",
          status: "stopped",
          detail:
            'No completion record was found for background agent "Inventory Threadlines features" from the previous session.',
        },
      }),
    ];

    // Spawn turn still the latest: the record settles as interrupted instead
    // of pulsing "Running" forever.
    const progress = deriveSubagentProgressState({
      activities,
      latestTurnId: TurnId.make("turn-1"),
      latestTurnSettled: true,
    });
    expect(progress?.items).toEqual([
      expect.objectContaining({
        agentThreadId: "tool-agent-bg",
        status: "interrupted",
        statusLabel: "Stopped",
      }),
    ]);
    expect(progress?.activeCount).toBe(0);
    expect(progress?.failedCount).toBe(0);
    expect(progress?.stoppedCount).toBe(1);
    expect(progress?.summary).toBe("1 subagent stopped");
    expect(progress?.badge).toMatchObject({ tone: "idle", pulse: false });

    // A newer turn on top: the settled task no longer pins the old spawn into
    // view, same as a completion that carries its toolUseId.
    expect(
      deriveSubagentProgressState({
        activities,
        latestTurnId: TurnId.make("turn-2"),
        latestTurnSettled: true,
      }),
    ).toBeNull();
  });

  it("replays background subagent completion notifications into styled results", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "claude-bg-agent-launch-ack",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          title: "Subagent task",
          toolCallId: "tool-agent-bg",
          data: {
            toolName: "Task",
            input: {
              description: "Inventory Threadlines features",
              subagent_type: "Explore",
              run_in_background: true,
            },
            result: {
              type: "tool_result",
              tool_use_id: "tool-agent-bg",
              content: [
                {
                  type: "text",
                  text: "Async agent launched successfully. agentId: agent-bg-1 (internal ID - do not mention to user. Use SendMessage with to: 'agent-bg-1', summary: '<recap>' to continue this agent.) The agent is working in the background.",
                },
              ],
            },
          },
        },
      }),
      // Background agents settle between prompts; the replay lands without a
      // turn id and must still update the record spawned in turn-1.
      makeActivity({
        id: "claude-bg-agent-notification-replay",
        createdAt: "2026-02-23T00:00:09.000Z",
        kind: "tool.completed",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          title: "Subagent task",
          toolCallId: "tool-agent-bg",
          data: {
            toolName: "Task",
            input: {
              description: "Inventory Threadlines features",
              subagent_type: "Explore",
            },
            result: {
              type: "tool_result",
              tool_use_id: "tool-agent-bg",
              content: [
                {
                  type: "text",
                  text: "## Feature Inventory\n\nSessions & orchestration all verified.",
                },
              ],
            },
            taskNotification: {
              taskId: "task-bg-agent",
              status: "completed",
              summary: 'Agent "Inventory Threadlines features" finished',
            },
          },
        },
      }),
    ];

    expect(deriveSubagentResultEntries(activities)).toEqual([
      {
        id: "subagent-result:turn-1:tool-agent-bg",
        createdAt: "2026-02-23T00:00:09.000Z",
        turnId: TurnId.make("turn-1"),
        agentThreadId: "tool-agent-bg",
        label: "Explore subagent",
        role: "Explore",
        objective: "Inventory Threadlines features",
        status: "completed",
        agentProvider: null,
        sessionProvider: null,
        sessionProviderInstanceId: null,
        body: "## Feature Inventory\n\nSessions & orchestration all verified.",
        model: null,
        reasoningEffort: null,
      },
    ]);
  });

  it("lets a structured Claude result supersede an earlier legacy replay", () => {
    const completion = (
      id: string,
      createdAt: string,
      body: string,
      structured: boolean,
    ): OrchestrationThreadActivity =>
      makeActivity({
        id,
        createdAt,
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          title: "Subagent task",
          toolCallId: "tool-agent-race",
          data: {
            toolName: "Agent",
            input: {
              description: "Review snapshot ordering",
              subagent_type: "code-reviewer",
            },
            result: {
              type: "tool_result",
              tool_use_id: "tool-agent-race",
              content: [{ type: "text", text: body }],
            },
            ...(structured
              ? {
                  structuredResult: {
                    status: "completed",
                    agentId: "agent-race",
                  },
                }
              : {}),
            taskNotification: {
              taskId: "task-agent-race",
              status: "completed",
            },
          },
        },
      });

    const activities = [
      completion("claude-agent-legacy", "2026-02-23T00:00:08.000Z", "Legacy result.", false),
      completion(
        "claude-agent-structured",
        "2026-02-23T00:00:09.000Z",
        "Structured final report.",
        true,
      ),
    ];

    expect(deriveSubagentResultEntries(activities)).toEqual([
      expect.objectContaining({
        agentThreadId: "tool-agent-race",
        body: "Structured final report.",
      }),
    ]);
  });

  it("settles background subagent status from linked task completions", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "claude-bg-agent-launch-ack",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          title: "Subagent task",
          toolCallId: "tool-agent-bg",
          data: {
            toolName: "Task",
            input: {
              description: "Inventory Threadlines features",
              subagent_type: "Explore",
              run_in_background: true,
            },
            result: {
              type: "tool_result",
              tool_use_id: "tool-agent-bg",
              content: [
                {
                  type: "text",
                  text: "Async agent launched successfully. agentId: agent-bg-1 (internal ID - do not mention to user. Use SendMessage with to: 'agent-bg-1', summary: '<recap>' to continue this agent.) The agent is working in the background.",
                },
              ],
            },
          },
        },
      }),
      makeActivity({
        id: "claude-bg-agent-task-completed",
        createdAt: "2026-02-23T00:00:09.000Z",
        kind: "task.completed",
        tone: "info",
        summary: "Task completed",
        payload: {
          taskId: "task-bg-agent",
          status: "completed",
          detail: 'Agent "Inventory Threadlines features" finished',
          toolUseId: "tool-agent-bg",
        },
      }),
    ];

    const runningProgress = deriveSubagentProgressState({
      activities: activities.slice(0, 1),
      latestTurnId: TurnId.make("turn-1"),
    });
    expect(runningProgress?.items).toEqual([
      expect.objectContaining({ agentThreadId: "tool-agent-bg", status: "running" }),
    ]);

    // The linked task completion settles the agent, clearing the progress UI.
    expect(
      deriveSubagentProgressState({ activities, latestTurnId: TurnId.make("turn-1") }),
    ).toBeNull();

    // Status-only settle: the task summary is not the agent's message.
    expect(deriveSubagentResultEntries(activities)).toEqual([]);
  });

  it("omits notification replay tool activities from the work log", () => {
    const entries = deriveWorkLogEntries([
      makeActivity({
        id: "claude-bg-agent-notification-replay",
        createdAt: "2026-02-23T00:00:09.000Z",
        kind: "tool.completed",
        summary: "Subagent task",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          title: "Subagent task",
          toolCallId: "tool-agent-bg",
          data: {
            toolName: "Task",
            result: {
              type: "tool_result",
              tool_use_id: "tool-agent-bg",
              content: [{ type: "text", text: "## Feature Inventory" }],
            },
            taskNotification: {
              taskId: "task-bg-agent",
              status: "completed",
            },
          },
        },
      }),
      makeActivity({
        id: "regular-tool-completed",
        createdAt: "2026-02-23T00:00:10.000Z",
        kind: "tool.completed",
        summary: "Read file",
        payload: {
          itemType: "dynamic_tool_call",
          status: "completed",
          title: "Read file",
          toolCallId: "tool-read-1",
          data: { toolName: "Read" },
        },
      }),
    ]);

    expect(entries.map((entry) => entry.id)).toEqual(["regular-tool-completed"]);
  });

  it("extracts synthetic child-thread subagent results without duplicating work-log rows", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "spawn-completed",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              id: "call-spawn",
              type: "collabAgentToolCall",
              tool: "spawnAgent",
              status: "completed",
              prompt: "reviewer: Inspect timeline rendering",
              receiverThreadIds: ["agent-1"],
              agentsStates: {
                "agent-1": { status: "running", message: null },
              },
            },
          },
        },
      }),
      makeActivity({
        id: "synthetic-subagent-result",
        createdAt: "2026-02-23T00:00:04.000Z",
        kind: "subagent.result",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              id: "subagent-response:agent-1",
              type: "collabAgentToolCall",
              tool: "wait",
              status: "completed",
              receiverThreadIds: ["agent-1"],
              agentsStates: {
                "agent-1": {
                  status: "completed",
                  message: "**Finding:** streamed child output is styled.",
                },
              },
            },
          },
        },
      }),
    ];

    expect(deriveSubagentResultEntries(activities)).toEqual([
      expect.objectContaining({
        id: "subagent-result:turn-1:agent-1",
        label: "Reviewer subagent",
        body: "**Finding:** streamed child output is styled.",
      }),
    ]);
    expect(deriveWorkLogEntries([activities[1]!])).toEqual([]);
  });

  it("waits for terminal subagent state before exposing result markdown", () => {
    const activities: OrchestrationThreadActivity[] = [
      makeActivity({
        id: "spawn-completed",
        createdAt: "2026-02-23T00:00:01.000Z",
        kind: "tool.completed",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "completed",
          data: {
            item: {
              id: "call-spawn",
              type: "collabAgentToolCall",
              tool: "spawnAgent",
              status: "completed",
              prompt: "reviewer: Inspect timeline rendering",
              receiverThreadIds: ["agent-1"],
              agentsStates: {
                "agent-1": { status: "pendingInit", message: null },
              },
            },
          },
        },
      }),
      makeActivity({
        id: "wait-started",
        createdAt: "2026-02-23T00:00:02.000Z",
        kind: "tool.started",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "inProgress",
          data: {
            item: {
              id: "call-wait",
              type: "collabAgentToolCall",
              tool: "wait",
              status: "inProgress",
              receiverThreadIds: ["agent-1"],
              agentsStates: {
                "agent-1": {
                  status: "running",
                  message: "**Partial",
                },
              },
            },
          },
        },
      }),
      makeActivity({
        id: "close-started",
        createdAt: "2026-02-23T00:00:03.000Z",
        kind: "tool.started",
        turnId: "turn-1",
        payload: {
          itemType: "collab_agent_tool_call",
          status: "inProgress",
          data: {
            item: {
              id: "call-close",
              type: "collabAgentToolCall",
              tool: "closeAgent",
              status: "inProgress",
              receiverThreadIds: ["agent-1"],
              agentsStates: {
                "agent-1": {
                  status: "running",
                  message: "**Finding:** still streaming",
                },
              },
            },
          },
        },
      }),
    ];

    expect(deriveSubagentResultEntries(activities)).toEqual([]);

    expect(
      deriveSubagentResultEntries([
        ...activities,
        makeActivity({
          id: "close-completed",
          createdAt: "2026-02-23T00:00:04.000Z",
          kind: "tool.completed",
          turnId: "turn-1",
          payload: {
            itemType: "collab_agent_tool_call",
            status: "completed",
            data: {
              item: {
                id: "call-close",
                type: "collabAgentToolCall",
                tool: "closeAgent",
                status: "completed",
                receiverThreadIds: ["agent-1"],
                agentsStates: {
                  "agent-1": {
                    status: "completed",
                    message: "**Finding:** final styled subagent output.",
                  },
                },
              },
            },
          },
        }),
      ]),
    ).toEqual([
      expect.objectContaining({
        id: "subagent-result:turn-1:agent-1",
        createdAt: "2026-02-23T00:00:04.000Z",
        body: "**Finding:** final styled subagent output.",
      }),
    ]);
  });
});

describe("deriveActiveStatusLabel", () => {
  it("keeps running turn footer text generic while activity rows carry details", () => {
    expect(
      deriveActiveStatusLabel({
        phase: "running",
        latestTurnId: TurnId.make("turn-1"),
        workLogEntries: [
          {
            id: "thinking",
            createdAt: "2026-02-23T00:00:02.000Z",
            label: "Checking event projection",
            tone: "thinking",
            turnId: TurnId.make("turn-1"),
          },
        ],
      }),
    ).toBe("Working");
  });

  it("reads thinking from the main agent's newest row, not a spawned agent's", () => {
    const mainThinking = {
      id: "main-thinking",
      createdAt: "2026-02-23T00:00:01.000Z",
      label: "Thinking",
      tone: "thinking" as const,
      turnId: TurnId.make("turn-1"),
      redactedThinking: true,
      executionState: "running" as const,
    };
    const childThinking = {
      ...mainThinking,
      id: "child-thinking",
      createdAt: "2026-02-23T00:00:02.000Z",
      sourceAgentThreadId: "agent-1",
    };
    const mainCommand = {
      id: "main-command",
      createdAt: "2026-02-23T00:00:03.000Z",
      label: "Ran command",
      tone: "tool" as const,
      turnId: TurnId.make("turn-1"),
    };
    const childCommand = { ...mainCommand, id: "child-command", sourceAgentThreadId: "agent-1" };
    const base = { phase: "running" as const, latestTurnId: TurnId.make("turn-1") };

    // A child's thinking after the parent's tool work stays "Working"...
    expect(
      deriveActiveStatusLabel({
        ...base,
        workLogEntries: [mainCommand, childThinking],
      }),
    ).toBe("Working");
    // ...and the parent's own thinking holds through the child's later rows.
    expect(
      deriveActiveStatusLabel({
        ...base,
        workLogEntries: [mainThinking, childThinking, childCommand],
      }),
    ).toBe("Thinking");
  });

  it("keeps the generic live footer as working when no visible activity is available", () => {
    expect(
      deriveActiveStatusLabel({
        phase: "running",
        latestTurnId: TurnId.make("turn-1"),
        workLogEntries: [],
      }),
    ).toBe("Working");
  });

  it("shows connecting while the first local draft turn is being sent", () => {
    expect(
      deriveActiveStatusLabel({
        phase: "disconnected",
        workLogEntries: [],
        isSendBusy: true,
      }),
    ).toBe("Connecting");
  });

  it("keeps sending for an existing ready thread dispatch", () => {
    expect(
      deriveActiveStatusLabel({
        phase: "ready",
        workLogEntries: [],
        isSendBusy: true,
      }),
    ).toBe("Sending");
  });

  it("shows turn preparation after the server acknowledges a new turn", () => {
    expect(
      deriveActiveStatusLabel({
        phase: "connecting",
        workLogEntries: [],
        isSessionStarting: true,
      }),
    ).toBe("Preparing turn");
  });

  it("names the agent while its program starts, with its computer when worth naming", () => {
    const starting = (launchingAgent: string | null) =>
      deriveActiveStatusLabel({
        phase: "connecting",
        workLogEntries: [],
        isSessionStarting: true,
        launchingAgent,
      });
    expect(starting(describeLaunchingAgent({ agentName: "Codex", computerName: null }))).toBe(
      "Starting Codex",
    );
    expect(starting(describeLaunchingAgent({ agentName: "Codex", computerName: "Mac mini" }))).toBe(
      "Starting Codex on Mac mini",
    );
    // An instance that is gone has no name to give.
    expect(starting(describeLaunchingAgent({ agentName: null, computerName: null }))).toBe(
      "Starting the agent",
    );
    // A warm turn's session starts too, but nothing is launching.
    expect(starting(null)).toBe("Preparing turn");
  });

  it("names the thread's computer only when it is another of several connected ones", () => {
    const name = (input: {
      readonly threadEnvironmentId: string;
      readonly primaryEnvironmentId: string | null;
      readonly connectedEnvironmentIds: ReadonlyArray<string>;
    }) => deriveThreadComputerName({ ...input, computerLabel: " Mac mini " });

    expect(
      name({
        threadEnvironmentId: "mac",
        primaryEnvironmentId: "laptop",
        connectedEnvironmentIds: ["mac"],
      }),
    ).toBe("Mac mini");
    // The thread is on this device's own computer.
    expect(
      name({
        threadEnvironmentId: "laptop",
        primaryEnvironmentId: "laptop",
        connectedEnvironmentIds: ["mac"],
      }),
    ).toBeNull();
    // The only computer the app is connected to (a phone linked to one Mac).
    expect(
      name({
        threadEnvironmentId: "mac",
        primaryEnvironmentId: null,
        connectedEnvironmentIds: ["mac"],
      }),
    ).toBeNull();
    expect(
      name({
        threadEnvironmentId: "mac",
        primaryEnvironmentId: null,
        connectedEnvironmentIds: ["mac", "studio"],
      }),
    ).toBe("Mac mini");
  });

  it("prioritizes pending approvals over generic running state", () => {
    expect(
      deriveActiveStatusLabel({
        phase: "running",
        workLogEntries: [],
        pendingApprovalCount: 1,
      }),
    ).toBe("Waiting for approval");
  });

  it("names private reasoning on the label while it is the newest activity", () => {
    const privateThinking = {
      id: "thinking",
      createdAt: "2026-02-23T00:00:02.000Z",
      label: "Thinking",
      tone: "thinking" as const,
      executionState: "running" as const,
      redactedThinking: true,
    };
    expect(
      deriveActiveStatusLabel({
        phase: "running",
        workLogEntries: [privateThinking],
      }),
    ).toBe("Thinking");
    // A later entry means the model has moved on: back to the generic label.
    expect(
      deriveActiveStatusLabel({
        phase: "running",
        workLogEntries: [
          privateThinking,
          {
            id: "command",
            createdAt: "2026-02-23T00:00:03.000Z",
            label: "Ran command",
            tone: "tool" as const,
            executionState: "running" as const,
          },
        ],
      }),
    ).toBe("Working");
  });
});
