import {
  CommandId,
  CommandRequestId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type OrchestrationThread,
  OutsideAgentConnectionId,
  ProjectId,
  ProviderInstanceId,
  SideTurnId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { describe, expect, it } from "vite-plus/test";

import { decideOrchestrationCommand } from "./decider.ts";
import { projectEvent } from "./projector.ts";

const now = "2026-10-25T10:00:00.000Z";
const at = (seconds: number) => new Date(Date.parse(now) + seconds * 1000).toISOString();
const projectId = ProjectId.make("project-1");
const THREAD = ThreadId.make("new-thread");
const START = CommandId.make("client-first-send");
const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" };
const WORKTREE = { branch: "threadlines/1a2b3c4d", worktreePath: "/repo-worktrees/1a2b3c4d" };

const emptyModel: OrchestrationReadModel = {
  snapshotSequence: 0,
  updatedAt: now,
  projects: [
    {
      id: projectId,
      kind: "workspace",
      title: "threadlines",
      workspaceRoot: "/repo",
      defaultModelSelection: null,
      scripts: [],
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    },
  ],
  threads: [],
};

type Planned = Omit<OrchestrationEvent, "sequence">;

/** Decide a command, project its events, and hand back both. */
async function run(current: OrchestrationReadModel, command: OrchestrationCommand) {
  const decided = await Effect.runPromise(
    decideOrchestrationCommand({ command, readModel: current }),
  );
  const events = (Array.isArray(decided) ? decided : [decided]) as ReadonlyArray<Planned>;
  let next = current;
  let sequence = current.snapshotSequence;
  for (const event of events) {
    sequence += 1;
    next = await Effect.runPromise(
      projectEvent(next, { ...event, sequence } as OrchestrationEvent),
    );
  }
  return { events, model: { ...next, snapshotSequence: sequence } };
}

/** The decider's refusal, in its words. */
async function refusal(current: OrchestrationReadModel, command: OrchestrationCommand) {
  const exit = await Effect.runPromiseExit(
    decideOrchestrationCommand({ command, readModel: current }),
  );
  if (!Exit.isFailure(exit)) throw new Error("expected a refusal");
  return (Cause.squash(exit.cause) as { detail: string }).detail;
}

const firstTurn = (
  overrides: Partial<Extract<OrchestrationCommand, { type: "thread.turn.start" }>> = {},
): Extract<OrchestrationCommand, { type: "thread.turn.start" }> => ({
  type: "thread.turn.start",
  commandId: START,
  threadId: THREAD,
  message: { messageId: MessageId.make("first"), role: "user", text: "Ship it", attachments: [] },
  modelSelection: model,
  runtimeMode: "full-access",
  interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
  createdAt: at(5),
  ...overrides,
});

const createThread = {
  projectId,
  title: "Ship it",
  modelSelection: model,
  runtimeMode: "full-access" as const,
  interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
  ...WORKTREE,
  createdAt: at(1),
};

const setupClaim = {
  id: EventId.make("setup-claim"),
  tone: "info" as const,
  kind: "setup-script.requested",
  summary: "Starting setup script",
  payload: { worktreePath: WORKTREE.worktreePath },
  turnId: null,
  createdAt: at(4),
};

describe("decider thread.turn.start from a reply prompt", () => {
  const answer = {
    id: MessageId.make("answer"),
    role: "assistant" as const,
    turnId: TurnId.make("previous"),
    text: "The checks passed.",
    streaming: false,
    createdAt: at(3),
    updatedAt: at(4),
  };
  const completed = {
    turnId: answer.turnId,
    state: "completed" as const,
    assistantMessageId: answer.id,
    requestedAt: at(2),
    startedAt: at(2),
    completedAt: at(4),
  };
  const typed = firstTurn({
    message: {
      messageId: MessageId.make("follow-up"),
      role: "user",
      text: "Show my plan",
      attachments: [],
    },
  });
  const promptReply = {
    messageId: answer.id,
    runtimeMode: createThread.runtimeMode,
    interactionMode: createThread.interactionMode,
    modelSelection: model,
  };
  const prompt = { ...typed, promptReply };
  const newerId = MessageId.make("newer");
  const ready = {
    threadId: THREAD,
    status: "ready" as const,
    providerName: "codex",
    runtimeMode: createThread.runtimeMode,
    activeTurnId: null,
    lastError: null,
    updatedAt: at(4),
  };
  const participantId = ThreadParticipantId.make("other-agent");
  const agentModel = { instanceId: model.instanceId, model: "gpt-5.6-sol" };
  const room = {
    participants: [
      {
        id: participantId,
        handle: "Sol",
        modelSelection: agentModel,
        joinedAt: at(1),
        leftAt: null,
      },
    ],
    messages: [{ ...answer, participantId }],
    session: { ...ready, participantId },
  };
  const request = (kind: "approval.requested" | "user-input.requested") => ({
    id: EventId.make(kind),
    kind,
    tone: "info" as const,
    summary: "Waiting for the user",
    payload: { requestId: "request" },
    turnId: answer.turnId,
    createdAt: at(4),
  });

  async function chat(changes: Partial<OrchestrationThread> = {}): Promise<OrchestrationReadModel> {
    const created = await run(emptyModel, {
      ...createThread,
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId: THREAD,
    });
    return {
      ...created.model,
      threads: [
        { ...created.model.threads[0]!, messages: [answer], latestTurn: completed, ...changes },
      ],
    };
  }

  it("starts one user turn for the current completed reply", async () => {
    const started = await run(await chat(), prompt);
    expect(started.model.threads[0]!.messages.map((message) => message.id)).toEqual([
      answer.id,
      typed.message.messageId,
    ]);
    expect(
      started.events.filter((event) => event.type === "thread.turn-start-requested"),
    ).toHaveLength(1);
    // A second device generates its own command and message IDs. The original
    // answer is already stale before the provider has even started streaming.
    expect(
      await refusal(started.model, {
        ...prompt,
        commandId: CommandId.make("other-click"),
        message: { ...prompt.message, messageId: newerId },
      }),
    ).toMatch(/changed.*prompt/);
  });

  it("matches an older model alias without accepting a changed option", async () => {
    const stored = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6" };
    const canonical = { ...stored, model: "gpt-5.6-sol", options: [] };
    const selected = {
      ...prompt,
      modelSelection: canonical,
      promptReply: { ...promptReply, modelSelection: canonical },
    };
    const before = await chat({ modelSelection: stored });
    const accepted = await run(before, selected);
    expect(accepted.model.threads[0]?.messages.at(-1)?.text).toBe("Show my plan");
    const changed = await chat({
      modelSelection: { ...stored, options: [{ id: "effort", value: "high" }] },
    });
    await expect(run(changed, selected)).rejects.toThrow(/settings changed/);
  });

  it("only sends the lookup actually offered in a custom block", async () => {
    const text = "Done.\n\n```threadlines-prompts\nWhat's left?\nUpdate the report\n```";
    const stamped = {
      ...answer,
      text,
      agentModels: { primary: { modelSelection: model, nameIndex: 1 } },
    };
    const current = await chat({ messages: [stamped] });
    const withText = (label: string) => ({
      ...prompt,
      message: { ...prompt.message, text: label },
    });
    const started = await run(current, withText("What's left?"));
    expect(started.model.threads[0]!.messages.at(-1)?.text).toBe("What's left?");
    expect(
      await refusal(current, {
        ...withText("What's left?"),
        modelSelection: { ...model, instanceId: ProviderInstanceId.make("other") },
      }),
    ).toMatch(/changed.*prompt/);
    expect(
      await refusal(await chat({ messages: [{ ...answer, text }] }), withText("What's left?")),
    ).toMatch(/changed.*prompt/);
    for (const label of ["Show my plan", "Update the report", "What's left?\nAlso publish it"]) {
      expect(await refusal(current, withText(label))).toMatch(/changed.*prompt/);
    }
  });

  it("requires a linked pull request for its status shortcut", async () => {
    const check = { ...prompt, message: { ...prompt.message, text: "Check PR status" } };
    const current = await chat({
      linkedPullRequests: [
        { number: 2, url: "https://example.test/repo/pull/2", autoFix: false, autoMerge: null },
      ],
    });
    const started = await run(current, check);
    expect(started.model.threads[0]!.messages.at(-1)?.text).toBe("Check PR status");
    expect(await refusal(await chat(), check)).toMatch(/changed.*prompt/);
  });

  it("refuses to repurpose an existing message or a plan or account action", async () => {
    const current = await chat();
    for (const change of [
      { message: { ...prompt.message, messageId: answer.id } },
      { sourceProposedPlan: { threadId: THREAD, planId: "plan" } },
      { trigger: "accountSwitch" as const },
    ]) {
      expect(await refusal(current, { ...prompt, ...change })).toMatch(/changed.*prompt/);
    }
  });

  it("addresses the follow-up to the active room agent that wrote the reply", async () => {
    const started = await run(await chat(room), {
      ...prompt,
      promptReply: { ...promptReply, modelSelection: agentModel },
      participantId,
      modelSelection: agentModel,
    });
    expect(started.model.threads[0]!.messages.at(-1)).toMatchObject({
      role: "user",
      participantId,
    });
    expect(
      started.events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({ participantId, modelSelection: agentModel });
  });

  it("applies one click's settings in the same decision and rejects the losing device's changes", async () => {
    const proposed = { ...model, model: "changed-model" };
    const started = await run(await chat(), {
      ...prompt,
      runtimeMode: "approval-required",
      interactionMode: "plan",
      modelSelection: proposed,
    });
    const expected = {
      runtimeMode: "approval-required",
      interactionMode: "plan",
      modelSelection: proposed,
    };
    expect(started.model.threads[0]).toMatchObject(expected);
    expect(
      started.events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject(expected);
    expect(
      await refusal(started.model, {
        ...prompt,
        commandId: CommandId.make("stale-escalation"),
        message: { ...prompt.message, messageId: newerId },
      }),
    ).toMatch(/changed.*prompt/);
    expect(started.model.threads[0]).toMatchObject(expected);
  });

  const review = {
    ...request("approval.requested"),
    kind: "thread.action-requested",
    payload: {
      action: "archive",
      targetThreadId: THREAD,
      targetTitle: "Ship it",
      projectTitle: "threadlines",
      children: [],
      guard: "current",
    },
  };

  it.each([
    ["access changed", { runtimeMode: "approval-required" }],
    ["the primary model changed", { modelSelection: { ...model, model: "another-model" } }],
    ["the mode changed", { interactionMode: "plan" }],
    ["the chat was archived", { archivedAt: at(4) }],
    ["the answer is blank", { messages: [{ ...answer, text: "   " }] }],
    ["voice is active", { voiceActive: true }],
    ["a thread action awaits review", { activities: [review] }],
    [
      "a thread action awaits review without a checkpoint",
      { activities: [review], latestTurn: { ...completed, assistantMessageId: null } },
    ],
    ["the answer is still streaming", { messages: [{ ...answer, streaming: true }] }],
    ["the last message is not an answer", { messages: [{ ...answer, role: "user" }] }],
    [
      "the answer is a side reply",
      { messages: [{ ...answer, sideTurnId: SideTurnId.make("side") }] },
    ],
    ["another room agent wrote the answer", room],
    ["an approval is open", { activities: [request("approval.requested")] }],
    ["a question is open", { activities: [request("user-input.requested")] }],
    [
      "a command card is waiting for the user",
      {
        commandRequests: [
          {
            requestId: CommandRequestId.make("command"),
            turnId: answer.turnId,
            participantId: null,
            command: "git status",
            reason: "Check the workspace",
            dialect: "posix",
            dismissedAt: null,
            createdAt: at(3),
            updatedAt: at(4),
          },
        ],
      },
    ],
    [
      "a follow-up is already queued",
      {
        queuedFollowUps: [
          {
            messageId: newerId,
            text: "Check again",
            attachments: [],
            runtimeMode: typed.runtimeMode,
            interactionMode: typed.interactionMode,
            createdAt: at(4),
          },
        ],
      },
    ],
    ["the session is starting", { session: { ...ready, status: "starting" } }],
    [
      "the agent is awaiting work",
      { session: { ...ready, pendingBackgroundTaskCount: 1, awaitedBackgroundTaskCount: 1 } },
    ],
    [
      "a plan awaits implementation",
      {
        proposedPlans: [
          {
            id: "plan",
            turnId: answer.turnId,
            planMarkdown: "# Ship it",
            implementedAt: null,
            implementationThreadId: null,
            dismissedAt: null,
            createdAt: at(3),
            updatedAt: at(4),
          },
        ],
      },
    ],
    [
      "a newer reply replaced the one clicked",
      {
        messages: [{ ...answer, id: newerId }],
        latestTurn: { ...completed, assistantMessageId: newerId },
      },
    ],
    [
      "a new message arrived after the reply",
      { messages: [answer, { ...answer, id: newerId, role: "user", turnId: null }] },
    ],
    [
      "the reply belongs to an older turn",
      { latestTurn: { ...completed, turnId: TurnId.make("other") } },
    ],
    ["the turn is running", { latestTurn: { ...completed, state: "running", completedAt: null } }],
  ] satisfies [string, Partial<OrchestrationThread>][])(
    "refuses before recording a message when %s",
    async (_, changes) => {
      expect(await refusal(await chat(changes), prompt)).toMatch(/changed.*prompt/);
    },
  );

  it("allows the same words typed normally without a reply to match", async () => {
    const started = await run(await chat({ messages: [], latestTurn: null }), typed);
    expect(started.model.threads[0]!.messages.map((message) => message.text)).toEqual([
      "Show my plan",
    ]);
  });
});

describe("decider thread.start", () => {
  it("makes the thread in its worktree, starts its first turn and claims its setup script in one decision", async () => {
    const started = await run(emptyModel, {
      type: "thread.start",
      commandId: START,
      threadId: THREAD,
      create: createThread,
      setupScriptClaim: setupClaim,
      first: firstTurn(),
    });

    const types = started.events.map((event) => event.type);
    expect(types[0]).toBe("thread.created");
    // The setup rows sit with the agent's first reply, after the user's message.
    expect(types.indexOf("thread.activity-appended")).toBeGreaterThan(
      types.indexOf("thread.turn-start-requested"),
    );
    expect(started.events.every((event) => event.commandId === START)).toBe(true);
    const thread = started.model.threads.find((entry) => entry.id === THREAD);
    expect(thread?.worktreePath).toBe(WORKTREE.worktreePath);
    expect(thread?.branch).toBe(WORKTREE.branch);
    expect(thread?.messages.map((message) => message.text)).toEqual(["Ship it"]);
    expect(thread?.activities.map((activity) => activity.kind)).toContain("setup-script.requested");
  });

  it("makes a thread whose first work is a goal in its worktree, in one decision", async () => {
    const started = await run(emptyModel, {
      type: "thread.start",
      commandId: START,
      threadId: THREAD,
      create: createThread,
      setupScriptClaim: setupClaim,
      first: {
        type: "thread.goal.set",
        commandId: START,
        threadId: THREAD,
        objective: "Get the flaky test green",
        createdAt: at(5),
      },
    });

    expect(started.events.map((event) => event.type)).toEqual([
      "thread.created",
      "thread.goal-set-requested",
      "thread.activity-appended",
    ]);
    const thread = started.model.threads.find((entry) => entry.id === THREAD);
    expect(thread?.worktreePath).toBe(WORKTREE.worktreePath);
    expect(thread?.messages).toEqual([]);
  });

  it("refuses the whole start when any step is refused, so no thread is made", async () => {
    // An outside agent whose ceiling is below the thread's access.
    const connection = OutsideAgentConnectionId.make("connection-1");
    expect(
      await refusal(emptyModel, {
        type: "thread.start",
        commandId: START,
        threadId: THREAD,
        create: { ...createThread, outsideOrigin: { connectionId: connection, name: "Codex" } },
        first: firstTurn({
          fromOutside: {
            connectionId: connection,
            name: "Codex",
            access: "start",
            maxRuntimeMode: "approval-required",
          },
        }),
      }),
    ).toMatch(/above what Codex may use/);
    // A start whose turn is not its own.
    expect(
      await refusal(emptyModel, {
        type: "thread.start",
        commandId: START,
        threadId: THREAD,
        create: createThread,
        first: firstTurn({ commandId: CommandId.make("someone-else") }),
      }),
    ).toMatch(/its own first work/);
    // A thread that already exists is never created again.
    const existing = await run(emptyModel, {
      ...createThread,
      type: "thread.create",
      commandId: CommandId.make("goal-flow-create"),
      threadId: THREAD,
      branch: null,
      worktreePath: null,
    });
    expect(
      await refusal(existing.model, {
        type: "thread.start",
        commandId: START,
        threadId: THREAD,
        create: createThread,
        first: firstTurn(),
      }),
    ).toMatch(/already exists/);
    // First work that asks for a worktree never runs without it, in the
    // project folder, when it reaches the decider by another way.
    const worktreeSetup = {
      prepareWorktree: { projectCwd: "/repo", baseBranch: "main" },
      runSetupScript: true,
    };
    expect(await refusal(existing.model, { ...firstTurn(), bootstrap: worktreeSetup })).toMatch(
      /needs the app's connection/,
    );
    expect(
      await refusal(existing.model, {
        type: "thread.goal.set",
        commandId: START,
        threadId: THREAD,
        objective: "Get the flaky test green",
        bootstrap: worktreeSetup,
        createdAt: at(5),
      }),
    ).toMatch(/needs the app's connection/);
  });

  it("gives a thread made without a message its worktree with its first turn, unless it already started", async () => {
    const existing = await run(emptyModel, {
      ...createThread,
      type: "thread.create",
      commandId: CommandId.make("goal-flow-create"),
      threadId: THREAD,
      branch: null,
      worktreePath: null,
    });
    const started = await run(existing.model, {
      type: "thread.start",
      commandId: START,
      threadId: THREAD,
      checkout: WORKTREE,
      first: firstTurn(),
    });
    const types = started.events.map((event) => event.type);
    expect(types.indexOf("thread.meta-updated")).toBeLessThan(
      types.indexOf("thread.turn-start-requested"),
    );
    expect(started.model.threads.find((entry) => entry.id === THREAD)?.worktreePath).toBe(
      WORKTREE.worktreePath,
    );

    // Another window's message got there first: the start is refused rather
    // than moving that work's thread under it.
    const sentElsewhere = await run(existing.model, {
      ...firstTurn({
        commandId: CommandId.make("other-window"),
        message: { messageId: MessageId.make("other"), role: "user", text: "hi", attachments: [] },
      }),
    });
    expect(
      await refusal(sentElsewhere.model, {
        type: "thread.start",
        commandId: START,
        threadId: THREAD,
        checkout: WORKTREE,
        first: firstTurn(),
      }),
    ).toBe("This thread already started.");
  });

  it("preserves the outgoing retired Grok instance in starting session when session is null so handoff carries recap", async () => {
    const grokInstance = ProviderInstanceId.make("grok");
    const grokBuildInstance = ProviderInstanceId.make("cursor");
    const created = await run(emptyModel, {
      ...createThread,
      type: "thread.create",
      commandId: CommandId.make("create-grok-thread"),
      threadId: THREAD,
      modelSelection: { instanceId: grokInstance, model: "grok-4" },
      branch: null,
      worktreePath: null,
    });
    const historicalThread = created.model.threads.find((entry) => entry.id === THREAD)!;
    const historicalModel: OrchestrationReadModel = {
      ...created.model,
      threads: created.model.threads.map((entry) =>
        entry.id === THREAD
          ? {
              ...historicalThread,
              session: null,
              messages: [
                {
                  id: MessageId.make("old-user"),
                  role: "user",
                  text: "Old Grok question",
                  turnId: null,
                  streaming: false,
                  createdAt: at(2),
                  updatedAt: at(2),
                },
                {
                  id: MessageId.make("old-assistant"),
                  role: "assistant",
                  text: "Old Grok answer",
                  turnId: null,
                  streaming: false,
                  createdAt: at(3),
                  updatedAt: at(3),
                },
              ],
            }
          : entry,
      ),
    };

    const handedOff = await run(
      historicalModel,
      firstTurn({
        commandId: CommandId.make("handoff-to-grok-build"),
        modelSelection: { instanceId: grokBuildInstance, model: "auto" },
      }),
    );

    const sessionSetEvent = handedOff.events.find(
      (event) => event.type === "thread.session-set",
    ) as Extract<OrchestrationEvent, { type: "thread.session-set" }> | undefined;
    expect(sessionSetEvent).toBeDefined();
    expect(sessionSetEvent?.payload.session.providerInstanceId).toBe(grokInstance);
    const turnStartEvent = handedOff.events.find(
      (event) => event.type === "thread.turn-start-requested",
    ) as Extract<OrchestrationEvent, { type: "thread.turn-start-requested" }> | undefined;
    expect(turnStartEvent?.payload.modelSelection).toEqual({
      instanceId: grokBuildInstance,
      model: "auto",
    });
  });
});
