import {
  ApprovalRequestId,
  ChildRequestBatchId,
  ChildRequestId,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  EventId,
  MessageId,
  OutsideAgentConnectionId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  ThreadMoveId,
  ThreadMoveRequestId,
  ThreadParticipantId,
  TurnId,
  VerificationRunId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationMessage,
  type OrchestrationQueuedFollowUp,
  type OrchestrationReadModel,
  type OrchestrationSession,
  type OrchestrationThread,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { getClaudeModelCapabilities } from "../provider/Layers/ClaudeProvider.ts";
import { childDeliveryForTurnEnd, isHeldByContinueAtReset } from "./childThreadDelivery.ts";
import { decideOrchestrationCommand } from "./decider.ts";
import { projectEvent } from "./projector.ts";
import { turnMessageOrigin } from "./turnOrigin.ts";
import {
  type LastAttempt,
  unusedBackup,
  UsageRouting,
  type UsageRoutingSnapshot,
  type UsageRoutingState,
} from "./usageRouting.ts";
import { choiceActivityId } from "./userInput.ts";

const now = "2026-01-01T00:00:00.000Z";
const threadId = ThreadId.make("thread-retry");

const failedSession: OrchestrationSession = {
  threadId,
  status: "error",
  providerName: "claudeAgent",
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  providerSessionId: "provider-session-1",
  providerThreadId: "provider-thread-1",
  runtimeMode: "full-access",
  activeTurnId: null,
  lastError: "API Error: Unable to connect to API (ECONNRESET)",
  updatedAt: "2026-01-01T00:00:04.000Z",
};

function makeThread(overrides: Partial<OrchestrationThread> = {}): OrchestrationThread {
  return {
    id: threadId,
    projectId: ProjectId.make("project-retry"),
    title: "Retry",
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-fable-5",
    },
    runtimeMode: "full-access",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
    effectiveCwd: null,
    goal: null,
    latestTurn: {
      turnId: TurnId.make("turn-failed"),
      state: "error",
      requestedAt: "2026-01-01T00:00:01.000Z",
      startedAt: "2026-01-01T00:00:02.000Z",
      completedAt: "2026-01-01T00:00:03.000Z",
      assistantMessageId: null,
    },
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    pinnedAt: null,
    pullRequestAutoFix: false,
    pullRequestAutoMerge: null,
    linkedPullRequests: [],
    agentRequests: EMPTY_AGENT_REQUEST_STATE,
    parentThreadId: null,
    parentTurnId: null,
    attachedToParent: false,
    parentAttachmentEpoch: 0,
    handedBackAt: null,
    handedBackTurnId: null,
    archivedWithParentAt: null,
    childRequests: EMPTY_CHILD_REQUEST_STATE,
    participants: [],
    doneOverride: null,
    lastSeenAt: null,
    deletedAt: null,
    messages: [
      {
        id: MessageId.make("message-user-1"),
        role: "user",
        text: "first ask",
        turnId: null,
        streaming: false,
        createdAt: "2026-01-01T00:00:01.000Z",
        updatedAt: "2026-01-01T00:00:01.000Z",
      },
      {
        id: MessageId.make("message-assistant-1"),
        role: "assistant",
        text: "first answer",
        turnId: TurnId.make("turn-earlier"),
        streaming: false,
        createdAt: "2026-01-01T00:00:02.000Z",
        updatedAt: "2026-01-01T00:00:02.000Z",
      },
      {
        id: MessageId.make("message-user-2"),
        role: "user",
        text: "ask that failed",
        skills: [
          {
            name: "review",
            path: "/tmp/project/.codex/skills/review/SKILL.md",
          },
        ],
        turnId: null,
        streaming: false,
        createdAt: "2026-01-01T00:00:03.000Z",
        updatedAt: "2026-01-01T00:00:03.000Z",
      },
    ],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    diffStatBaselineTurnCount: 0,
    session: failedSession,
    ...overrides,
  };
}

function makeReadModel(thread: OrchestrationThread): OrchestrationReadModel {
  return {
    snapshotSequence: 1,
    updatedAt: now,
    projects: [
      {
        id: thread.projectId,
        kind: "workspace",
        title: "Retry",
        workspaceRoot: "/tmp/project",
        defaultModelSelection: null,
        scripts: [],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    ],
    threads: [thread],
  };
}

const retryCommand: Extract<OrchestrationCommand, { type: "thread.turn.retry" }> = {
  type: "thread.turn.retry",
  commandId: CommandId.make("cmd-turn-retry"),
  threadId,
  createdAt: "2026-01-01T00:00:05.000Z",
};

describe("decider turn retry", () => {
  it("retries the turn's own message, and with it what the user added that the agent never got to", async () => {
    const thread = makeThread();
    const added = (id: string, second: string) => ({
      id: MessageId.make(id),
      role: "user" as const,
      text: id,
      turnId: TurnId.make("turn-failed"),
      streaming: false,
      createdAt: `2026-01-01T00:00:03.${second}Z`,
      updatedAt: `2026-01-01T00:00:03.${second}Z`,
    });
    const decided = await Effect.runPromise(
      decideOrchestrationCommand({
        command: retryCommand,
        readModel: makeReadModel({
          ...thread,
          messages: [
            ...thread.messages,
            {
              id: MessageId.make("message-invite"),
              role: "user",
              text: "Check the retry math.",
              fromAgent: { participantId: null },
              requestKind: "invite",
              turnId: null,
              streaming: false,
              createdAt: "2026-01-01T00:00:03.500Z",
              updatedAt: "2026-01-01T00:00:03.500Z",
            },
            // The user steered these into the turn before it failed; the agent
            // wrote on after the first only.
            added("message-steer-answered", "600"),
            {
              ...added("message-assistant-2", "650"),
              role: "assistant" as const,
            },
            {
              ...added("message-steer", "700"),
              skills: Array.from({ length: 33 }, (_, index) => ({
                name: `skill-${index}`,
                path: `/skills/${index}`,
              })),
            },
            // More than one message to an agent can hold.
            { ...added("message-too-long", "750"), text: "x".repeat(120_000) },
            { ...added("message-report", "800"), fromAgent: { participantId: null } },
          ],
        }),
      }),
    );
    const events = Array.isArray(decided) ? decided : [decided];
    expect(
      events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({
      messageId: MessageId.make("message-user-2"),
      followUpMessageIds: [MessageId.make("message-steer")],
      skills: expect.objectContaining({ length: 32 }),
    });
  });

  it("re-requests the last user message without appending a new one", async () => {
    const decided = await Effect.runPromise(
      decideOrchestrationCommand({
        command: retryCommand,
        readModel: makeReadModel(makeThread()),
      }),
    );
    const events = Array.isArray(decided) ? decided : [decided];

    expect(events).toHaveLength(2);
    expect(events.map((event) => event.type)).toEqual([
      "thread.session-set",
      "thread.turn-start-requested",
    ]);
    expect(events[0]).toMatchObject({
      payload: {
        threadId,
        session: {
          status: "starting",
          providerName: "claudeAgent",
          providerSessionId: "provider-session-1",
          activeTurnId: null,
          lastError: "API Error: Unable to connect to API (ECONNRESET)",
        },
      },
    });
    expect(events[1]).toMatchObject({
      causationEventId: events[0]?.eventId,
      payload: {
        threadId,
        messageId: MessageId.make("message-user-2"),
        providerMessageId: expect.any(String),
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        skills: [
          {
            name: "review",
            path: "/tmp/project/.codex/skills/review/SKILL.md",
          },
        ],
      },
    });
    if (events[1]?.type !== "thread.turn-start-requested") {
      throw new Error("Expected retry turn start event.");
    }
    expect(events[1].payload.providerMessageId).not.toBe(events[1].payload.messageId);
  });

  it("resends the named message when its failure was never shown, unless Stop came since", async () => {
    const thread = makeThread();
    const quiet = {
      ...thread,
      session: { ...failedSession, status: "stopped" as const, lastError: null },
      // An agent's reply waiting to go out is also the newest user-role message.
      messages: [
        ...thread.messages,
        {
          id: MessageId.make("message-agent-reply"),
          role: "user" as const,
          text: "Here is what I found.",
          fromAgent: { participantId: null },
          turnId: null,
          streaming: false,
          createdAt: "2026-01-01T00:00:04.000Z",
          updatedAt: "2026-01-01T00:00:04.000Z",
        },
      ],
    };
    const resend = {
      type: "thread.turn.resend" as const,
      commandId: CommandId.make("cmd-turn-resend"),
      threadId,
      messageId: MessageId.make("message-user-2"),
      createdAt: "2026-01-01T00:00:05.000Z",
    };
    const decided = await Effect.runPromise(
      decideOrchestrationCommand({ command: resend, readModel: makeReadModel(quiet) }),
    );
    const events = Array.isArray(decided) ? decided : [decided];
    expect(
      events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({ messageId: MessageId.make("message-user-2") });
    expect(events[0]).toMatchObject({
      payload: { session: { status: "starting", lastError: null } },
    });

    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: { ...resend, chainEpoch: quiet.agentRequests.chainEpoch + 1 },
          readModel: makeReadModel(quiet),
        }),
      ),
    ).rejects.toThrow("was stopped");
    // Retry, with no failure or stop on the session, still has nothing to do.
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({ command: retryCommand, readModel: makeReadModel(quiet) }),
      ),
    ).rejects.toThrow("no failed or stopped turn to retry");
  });

  it("emits events the projector can apply", async () => {
    const readModel = makeReadModel(makeThread());
    const decided = await Effect.runPromise(
      decideOrchestrationCommand({
        command: retryCommand,
        readModel,
      }),
    );
    const events = Array.isArray(decided) ? decided : [decided];

    let projected = readModel;
    let sequence = readModel.snapshotSequence;
    for (const event of events) {
      sequence += 1;
      projected = await Effect.runPromise(projectEvent(projected, { ...event, sequence }));
    }

    const thread = projected.threads.find((entry) => entry.id === threadId);
    expect(thread?.session).toMatchObject({
      status: "starting",
      activeTurnId: null,
      lastError: "API Error: Unable to connect to API (ECONNRESET)",
    });
    // Retry must not append a duplicate user bubble.
    expect(thread?.messages).toHaveLength(3);
  });

  it("rejects retrying while a turn is in flight", async () => {
    const runningThread = makeThread({
      session: {
        ...failedSession,
        status: "running",
        activeTurnId: TurnId.make("turn-active"),
      },
    });

    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: retryCommand,
          readModel: makeReadModel(runningThread),
        }),
      ),
    ).rejects.toThrow("already has a turn in flight");
  });

  it("rejects retrying when the session has no error or stopped turn", async () => {
    const settledThread = makeThread({
      session: {
        ...failedSession,
        status: "ready",
        lastError: null,
      },
    });

    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: retryCommand,
          readModel: makeReadModel(settledThread),
        }),
      ),
    ).rejects.toThrow("has no failed or stopped turn to retry");

    // Reverting to a completed turn leaves no stopped turn to retry, even if
    // the session status itself stayed interrupted.
    const revertedToCompleted = makeThread({
      latestTurn: {
        turnId: TurnId.make("turn-earlier"),
        state: "completed",
        requestedAt: "2026-01-01T00:00:01.000Z",
        startedAt: "2026-01-01T00:00:01.000Z",
        completedAt: "2026-01-01T00:00:02.000Z",
        assistantMessageId: MessageId.make("message-assistant-1"),
      },
      session: {
        ...failedSession,
        status: "interrupted",
        lastError: null,
      },
    });
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: retryCommand,
          readModel: makeReadModel(revertedToCompleted),
        }),
      ),
    ).rejects.toThrow("has no failed or stopped turn to retry");
  });

  it("retries a stopped turn without a session error and ignores cancelled queued messages", async () => {
    for (const status of ["interrupted", "ready", "stopped"] as const) {
      const stoppedThread = makeThread({
        latestTurn: {
          turnId: TurnId.make("turn-stopped"),
          state: "interrupted",
          requestedAt: "2026-01-01T00:00:03.000Z",
          startedAt: "2026-01-01T00:00:03.000Z",
          completedAt: "2026-01-01T00:00:04.000Z",
          assistantMessageId: null,
        },
        session: {
          ...failedSession,
          status,
          lastError: null,
          stopRequestedTurnId: TurnId.make("turn-stopped"),
        },
        messages: [
          ...makeThread().messages,
          // A queued child report cancelled when the user pressed Stop never ran.
          {
            id: MessageId.make("message-cancelled-report"),
            role: "user",
            text: "Child report cancelled on stop",
            fromThread: {
              threadId: ThreadId.make("thread-child"),
              requestId: ChildRequestId.make("request-cancelled"),
              kind: "report",
            },
            requestOutcome: "cancelled",
            turnId: null,
            streaming: false,
            createdAt: "2026-01-01T00:00:03.500Z",
            updatedAt: "2026-01-01T00:00:04.000Z",
          },
        ],
      });

      const decided = await Effect.runPromise(
        decideOrchestrationCommand({
          command: retryCommand,
          readModel: makeReadModel(stoppedThread),
        }),
      );
      const events = Array.isArray(decided) ? decided : [decided];
      expect(events.map((event) => event.type)).toEqual([
        "thread.session-set",
        "thread.turn-start-requested",
      ]);
      expect(events[0]).toMatchObject({
        payload: {
          session: {
            status: "starting",
            activeTurnId: null,
            lastError: null,
          },
        },
      });
      if (events[0]?.type === "thread.session-set") {
        expect(events[0].payload.session.stopRequestedTurnId).toBeUndefined();
      }
      expect(events[1]).toMatchObject({
        payload: {
          messageId: MessageId.make("message-user-2"),
          providerMessageId: expect.any(String),
        },
      });
    }

    // A first turn stopped before turn.started created latestTurn is also retryable.
    const interruptedBeforeTurn = makeThread({
      latestTurn: null,
      session: {
        ...failedSession,
        status: "interrupted",
        lastError: null,
      },
    });
    const decided = await Effect.runPromise(
      decideOrchestrationCommand({
        command: retryCommand,
        readModel: makeReadModel(interruptedBeforeTurn),
      }),
    );
    const events = Array.isArray(decided) ? decided : [decided];
    expect(
      events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({ messageId: MessageId.make("message-user-2") });
  });

  it("rejects retrying a stopped provider-initiated turn or a stopped agent hand-off", async () => {
    const providerStopped = makeThread({
      latestTurn: {
        turnId: TurnId.make("turn-checkback"),
        state: "interrupted",
        providerInitiated: true,
        requestedAt: "2026-01-01T00:05:00.000Z",
        startedAt: "2026-01-01T00:05:00.000Z",
        completedAt: "2026-01-01T00:05:05.000Z",
        assistantMessageId: null,
      },
      session: {
        ...failedSession,
        status: "ready",
        lastError: null,
      },
    });
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: retryCommand,
          readModel: makeReadModel(providerStopped),
        }),
      ),
    ).rejects.toThrow("has no failed or stopped turn to retry");

    const stoppedHandOff = makeThread({
      latestTurn: {
        turnId: TurnId.make("turn-handoff"),
        state: "interrupted",
        requestedAt: "2026-01-01T00:05:00.000Z",
        startedAt: "2026-01-01T00:05:00.000Z",
        completedAt: "2026-01-01T00:05:05.000Z",
        assistantMessageId: null,
      },
      session: {
        ...failedSession,
        status: "ready",
        lastError: null,
      },
      messages: [
        ...makeThread().messages,
        {
          id: MessageId.make("message-handoff"),
          role: "user",
          text: "Review the patch.",
          fromAgent: { participantId: null },
          requestKind: "hand_off",
          requestOutcome: "stopped",
          turnId: null,
          streaming: false,
          createdAt: "2026-01-01T00:04:00.000Z",
          updatedAt: "2026-01-01T00:05:05.000Z",
        },
      ],
    });
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: retryCommand,
          readModel: makeReadModel(stoppedHandOff),
        }),
      ),
    ).rejects.toThrow("Only your own message can be retried after stopping a turn.");
  });

  it("keeps a closed error closed until the session fails again", async () => {
    const run = async (readModel: OrchestrationReadModel, command: OrchestrationCommand) => {
      const decided = await Effect.runPromise(decideOrchestrationCommand({ command, readModel }));
      const events = Array.isArray(decided) ? decided : [decided];
      let projected = readModel;
      for (const event of events) {
        projected = await Effect.runPromise(
          projectEvent(projected, { ...event, sequence: projected.snapshotSequence + 1 }),
        );
      }
      return { events, session: projected.threads[0]?.session ?? null, readModel: projected };
    };
    const dismiss = (lastError: string, lastErrorAt: string | null, createdAt: string) =>
      ({
        type: "thread.error.dismiss",
        commandId: CommandId.make(`cmd-dismiss-${createdAt}`),
        threadId,
        lastError,
        lastErrorAt,
        createdAt,
      }) as const;
    const setSession = (session: OrchestrationSession) =>
      ({
        type: "thread.session.set",
        commandId: CommandId.make(`cmd-session-${session.status}-${session.updatedAt}`),
        threadId,
        session,
        createdAt: session.updatedAt,
      }) as const;
    const failure = failedSession.lastError ?? "";

    // A close aimed at an error the user never saw does nothing.
    const stale = await run(
      makeReadModel(makeThread()),
      dismiss("an older error", null, "2026-01-01T00:00:04.500Z"),
    );
    expect(stale.events).toEqual([]);

    const closed = await run(
      makeReadModel(makeThread()),
      dismiss(failure, null, "2026-01-01T00:00:04.500Z"),
    );
    expect(closed.session?.lastErrorDismissedAt).toBe("2026-01-01T00:00:04.500Z");

    // The session stopping, and the retry starting, carry the same failure.
    const stopped = await run(
      closed.readModel,
      setSession({ ...failedSession, status: "stopped", updatedAt: "2026-01-01T00:00:05.000Z" }),
    );
    expect(stopped.session?.lastErrorDismissedAt).toBe("2026-01-01T00:00:04.500Z");
    const retried = await run(stopped.readModel, {
      ...retryCommand,
      createdAt: "2026-01-01T00:00:06.000Z",
    });
    expect(retried.session).toMatchObject({
      status: "starting",
      lastError: failure,
      lastErrorDismissedAt: "2026-01-01T00:00:04.500Z",
    });

    // Stopping the retry before it starts is not a new failure.
    const stoppedWhileStarting = await run(
      retried.readModel,
      setSession({ ...failedSession, status: "stopped", updatedAt: "2026-01-01T00:00:06.500Z" }),
    );
    expect(stoppedWhileStarting.session?.lastErrorDismissedAt).toBe("2026-01-01T00:00:04.500Z");
    const retriedAgain = await run(stoppedWhileStarting.readModel, {
      ...retryCommand,
      createdAt: "2026-01-01T00:00:06.700Z",
    });

    // The retry failing to start the same way is a new failure, so it shows,
    // even though a start failure leaves the session `ready`: its writer says so.
    const failedAgain = await run(
      retriedAgain.readModel,
      setSession({
        ...failedSession,
        status: "ready",
        lastErrorAt: "2026-01-01T00:00:07.000Z",
        updatedAt: "2026-01-01T00:00:07.000Z",
      }),
    );
    expect(failedAgain.session).toMatchObject({
      lastError: failure,
      lastErrorAt: "2026-01-01T00:00:07.000Z",
    });
    expect(failedAgain.session?.lastErrorDismissedAt).toBeUndefined();

    // A close sent for the first failure, landing after the second, leaves
    // the second showing.
    const late = await run(
      failedAgain.readModel,
      dismiss(failure, null, "2026-01-01T00:00:07.500Z"),
    );
    expect(late.events).toEqual([]);
  });

  it("rejects retrying a thread without user messages", async () => {
    const emptyThread = makeThread({ messages: [] });

    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: retryCommand,
          readModel: makeReadModel(emptyThread),
        }),
      ),
    ).rejects.toThrow("has no user message to retry");
  });
});

const primary = ProviderInstanceId.make("claudeAgent");
const alternate = ProviderInstanceId.make("alternate");
const refuseSwitch = (target: ThreadId, messageId: MessageId) =>
  ({
    type: "thread.continue-at-reset.skip",
    commandId: CommandId.make("refuse-switch"),
    threadId: target,
    messageId,
    restoreReset: { chainEpoch: 0, detail: "The account was no longer eligible." },
    createdAt: "2026-01-01T00:00:15.000Z",
  }) as const;
const routing = (used = 89, hours = 13): UsageRoutingSnapshot => {
  const nowMs = Date.parse(now);
  return {
    nowMs,
    accounts: [
      { instanceId: primary },
      { instanceId: alternate, capPercent: 90, modelCaps: { Fable: 90 } },
    ],
    backups: [],
    providers: [primary, alternate].map((instanceId) => {
      const usedPercent = instanceId === primary ? 40 : used;
      const weekly = {
        usedPercent,
        remainingPercent: 100 - usedPercent,
        windowDurationMins: 10_080,
        resetsAt: nowMs + (instanceId === primary ? 140 : hours) * 3_600_000,
      };
      return {
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        continuation: { groupKey: "shared" },
        enabled: true,
        installed: true,
        status: "ready",
        version: null,
        checkedAt: now,
        auth: { status: "authenticated", email: instanceId + "@example.invalid" },
        accountUsage: {
          source: "claude-oauth-usage",
          checkedAt: now,
          primaryLimitId: "claude",
          limits: [
            { limitId: "claude", secondary: weekly, scoped: [{ ...weekly, scopeLabel: "Fable" }] },
          ],
        },
        models: [
          { slug: "claude-fable-5", name: "Claude Fable 5", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
      };
    }),
  };
};

const offersFast = (snapshot: UsageRoutingSnapshot): UsageRoutingSnapshot => ({
  ...snapshot,
  providers: snapshot.providers.map((provider) => ({
    ...provider,
    models: provider.models.map((entry) => ({
      ...entry,
      capabilities: {
        optionDescriptors: [{ id: "fastMode", label: "Fast Mode", type: "boolean" }],
      },
    })),
  })),
});

/** `routing` with an included Codex login at 40% of its week, which is also the listed backup. */
const pooled = (capPercent: number): UsageRoutingSnapshot => {
  const snapshot = routing();
  const login = snapshot.providers[0]!;
  const { secondary } = login.accountUsage!.limits[0]!;
  const instanceId = ProviderInstanceId.make("codex");
  return {
    ...snapshot,
    accounts: [...snapshot.accounts, { instanceId, capPercent }],
    backups: [{ instanceId, model: "gpt-5.5" }],
    providers: [
      ...snapshot.providers,
      {
        ...login,
        accountUsage: {
          source: "codex-rate-limits",
          checkedAt: now,
          limits: [secondary ? { secondary } : {}],
        },
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        continuation: { groupKey: "codex-home" },
        auth: { status: "authenticated", email: "codex@example.invalid" },
        models: [{ slug: "gpt-5.5", name: "GPT-5.5", isCustom: false, capabilities: null }],
      },
    ],
  };
};

const decideWithUsage = (
  readModel: OrchestrationReadModel,
  command: OrchestrationCommand,
  snapshot: UsageRoutingState,
  lastAttempt?: LastAttempt,
) =>
  Effect.runPromise(
    decideOrchestrationCommand({ command, readModel, lastAttempt }).pipe(
      Effect.provideService(UsageRouting, Effect.succeed(snapshot)),
    ),
  );

describe("decider continue at reset", () => {
  const run = async (
    readModel: OrchestrationReadModel,
    command: OrchestrationCommand,
    snapshot: UsageRoutingState = null,
    lastAttempt?: LastAttempt,
  ) => {
    const decided = await decideWithUsage(readModel, command, snapshot, lastAttempt);
    const events = Array.isArray(decided) ? decided : [decided];
    let projected = readModel;
    for (const event of events) {
      projected = await Effect.runPromise(
        projectEvent(projected, { ...event, sequence: projected.snapshotSequence + 1 }),
      );
    }
    return { events, session: projected.threads[0]?.session ?? null, readModel: projected };
  };
  const limitText = "You've hit your session limit · resets 2:20pm (America/New_York)";
  const resetsAt = "2026-01-01T05:00:00.000Z";
  // A usage limit landing on the thread's failed turn, as ingestion records it.
  const limitHit = (settingOn: boolean, at = "2026-01-01T00:00:04.000Z") =>
    ({
      type: "thread.session.set",
      commandId: CommandId.make(`cmd-limit-${at}`),
      threadId,
      session: { ...failedSession, lastError: limitText, updatedAt: at },
      usageLimit: { window: "session", resetsAt },
      continueAfterUsageLimits: settingOn,
      createdAt: at,
    }) as const;
  const typed = (thread: OrchestrationThread): OrchestrationThread => ({
    ...thread,
    session: null,
    messages: thread.messages.map((message) =>
      message.role === "user" ? { ...message, composer: "typed" as const } : message,
    ),
  });
  const fire = (lastErrorAt: string, createdAt: string) =>
    ({
      type: "thread.continue-at-reset.fire",
      commandId: CommandId.make(`cmd-fire-${createdAt}`),
      threadId,
      lastErrorAt,
      messageId: MessageId.make(`message-continue-${createdAt}`),
      createdAt,
    }) as const;

  const send = {
    type: "thread.turn.start",
    commandId: CommandId.make("send-on-pool"),
    threadId,
    message: {
      messageId: MessageId.make("message-pool"),
      role: "user",
      text: "Finish the test",
      attachments: [],
    },
    composer: "typed",
    runtimeMode: "full-access",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    createdAt: now,
  } as const;

  const { composer: _composer, ...untyped } = send;
  const duplicateLogin = (listed = alternate, snapshot = routing()): UsageRoutingSnapshot => {
    return {
      ...snapshot,
      accounts: [{ instanceId: listed, capPercent: 40 }],
      providers: snapshot.providers.map((provider) => ({
        ...provider,
        auth: snapshot.providers[0]!.auth,
      })),
    };
  };
  const readyPlan = {
    id: "plan-1",
    turnId: null,
    planMarkdown: "Fix the test",
    implementedAt: null,
    implementationThreadId: null,
    dismissedAt: null,
    createdAt: now,
    updatedAt: now,
  };

  it.each([
    { by: "a typed message", command: send },
    {
      by: "Implement",
      command: { ...untyped, sourceProposedPlan: { threadId, planId: readyPlan.id } },
    },
  ])("remembers when $by picked the new login directly", async ({ command }) => {
    const thread = { ...typed(makeThread()), proposedPlans: [readyPlan] };
    const selection = { ...thread.modelSelection, instanceId: alternate };
    const { events } = await run(
      makeReadModel(thread),
      { ...command, modelSelection: selection },
      routing(),
    );

    expect(
      events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({
      modelSelection: selection,
      usageBinding: {
        sourceInstanceId: primary,
        accountPick: "send",
        pickedInstanceId: alternate,
      },
    });
  });

  it.each([
    { by: "a typed message", command: send, pick: { pickedInstanceId: alternate } },
    { by: "a button", command: untyped, pick: {} },
  ])("checks for a user pick on $by while the chat is busy", async ({ command, pick }) => {
    const thread = makeThread({ session: { ...failedSession, pendingBackgroundTaskCount: 1 } });
    const modelSelection = { ...thread.modelSelection, instanceId: alternate };

    const { events } = await run(makeReadModel(thread), { ...command, modelSelection }, routing());

    const start = events.find((event) => event.type === "thread.turn-start-requested")?.payload;
    expect(start?.modelSelection).toEqual(thread.modelSelection);
    expect(start?.usageBinding).toEqual({
      sourceInstanceId: primary,
      fingerprint: expect.any(String),
      ...pick,
    });
  });

  it("retries on the model the message box shows, on the same account", async () => {
    const thread = makeThread();
    const sent = thread.modelSelection;
    const picked = {
      ...sent,
      model: "claude-opus-5",
      options: [{ id: "effort", value: "high" }],
    };
    const retryOn = async (
      retryModel: typeof sent,
      snapshot: UsageRoutingState = null,
      lastAttempt?: LastAttempt,
    ) => {
      const { events, readModel } = await run(
        makeReadModel(thread),
        { ...retryCommand, retryModel },
        snapshot,
        lastAttempt,
      );
      const start = events.find((event) => event.type === "thread.turn-start-requested");
      return { asked: start?.payload, after: readModel.threads[0]! };
    };

    const { asked, after } = await retryOn(picked);
    expect(asked).toMatchObject({ messageId: "message-user-2", modelSelection: picked });
    // The next message goes to it too, as after any send.
    expect(after.modelSelection).toEqual(picked);
    expect(after.sentModels?.primary).toEqual(picked);

    // Nothing was picked, or it is on another account.
    for (const shown of [sent, { ...picked, instanceId: alternate }]) {
      const unchanged = await retryOn(shown);
      expect(unchanged.asked).not.toHaveProperty("modelSelection");
      expect(unchanged.after.modelSelection).toEqual(sent);
    }

    // An account picked for the last Retry stays.
    const snapshot = routing();
    const providers = snapshot.providers.map((provider) => ({
      ...provider,
      models: [...provider.models, { ...provider.models[0]!, slug: picked.model }],
    }));
    const plain = { ...sent, model: picked.model };
    const again = await retryOn(
      plain,
      { ...snapshot, accounts: [], providers },
      {
        instanceId: primary,
        sourceInstanceId: primary,
        accountPick: "retry",
        pickedInstanceId: null,
        retrySwitch: true,
        ran: true,
      },
    );
    expect(again.asked).toMatchObject({
      modelSelection: plain,
      usageBinding: { accountPick: "retry" },
    });
  });

  describe("retry on an account chosen after a failure or Stop", () => {
    const lastErrorAt = failedSession.updatedAt;
    const thread = makeThread({ session: { ...failedSession, lastErrorAt } });
    const retry = {
      ...retryCommand,
      retryAccount: { instanceId: alternate, lastErrorAt, model: thread.modelSelection.model },
    };

    it.each([
      ["both accounts included", routing(20, 150)],
      ["automatic switching off", { ...routing(), accounts: [] }],
    ] as const)("keeps the message and uses the chosen account with %s", async (_, snapshot) => {
      const { events, readModel } = await run(makeReadModel(thread), retry, snapshot);

      const selection = { ...thread.modelSelection, instanceId: alternate };
      expect(
        events.find((event) => event.type === "thread.turn-start-requested")?.payload,
      ).toMatchObject({
        messageId: thread.messages.at(-1)!.id,
        modelSelection: selection,
        requireSharedHistory: true,
        usageBinding: { sourceInstanceId: primary, accountPick: "retry" },
      });
      expect(readModel.threads[0]?.sentModels?.primary).toEqual(selection);
      expect(readModel.threads[0]?.modelSelection).toEqual(selection);
    });

    const stoppedMessageId = thread.messages.at(-1)!.id;
    const stoppedThread = makeThread({
      latestTurn: { ...thread.latestTurn!, state: "interrupted" },
      session: { ...failedSession, status: "interrupted", lastError: null },
    });
    const retryAfterStop = (messageId: MessageId) => ({
      ...retryCommand,
      retryAccount: {
        instanceId: alternate,
        model: thread.modelSelection.model,
        stoppedMessageId: messageId,
      },
    });

    it.each([
      ["a stopped turn", stoppedThread],
      ["a Stop before the first turn", { ...stoppedThread, latestTurn: null }],
      // The provider can report an error while it stops.
      ["a Stop that left an error", { ...stoppedThread, session: thread.session }],
    ])("uses the account chosen after %s", async (_, stopped) => {
      const { events } = await run(
        makeReadModel(stopped),
        retryAfterStop(stoppedMessageId),
        routing(),
      );

      expect(
        events.find((event) => event.type === "thread.turn-start-requested")?.payload,
      ).toMatchObject({
        messageId: stoppedMessageId,
        modelSelection: { ...thread.modelSelection, instanceId: alternate },
        requireSharedHistory: true,
        usageBinding: { sourceInstanceId: primary, accountPick: "retry" },
      });
    });

    it("refuses an account chosen for a message stopped earlier", async () => {
      const earlier = thread.messages[0]!.id;

      const result = run(makeReadModel(stoppedThread), retryAfterStop(earlier), routing());

      await expect(result).rejects.toThrow("retry on that account");
    });

    it("can pick the bound login again after the other account failed to start", async () => {
      const attempted = { ...thread.modelSelection, instanceId: alternate };
      const before = makeReadModel({
        ...thread,
        modelSelection: attempted,
        sentModels: { primary: attempted },
        session: { ...failedSession, providerInstanceId: primary, lastErrorAt },
      });
      const { readModel } = await run(
        before,
        {
          ...retry,
          retryAccount: { ...retry.retryAccount, instanceId: primary },
        },
        routing(),
      );
      expect(readModel.threads[0]?.sentModels?.primary).toEqual(thread.modelSelection);
    });

    it("honors a pick of the bound account after an automatic retry changed the session", async () => {
      const picked = { ...thread.modelSelection, instanceId: alternate };
      const before = makeReadModel({
        ...thread,
        sentModels: { primary: picked },
        session: { ...failedSession, providerInstanceId: alternate, lastErrorAt },
      });
      const { readModel } = await run(before, retry, routing(15, 155));
      expect(readModel.threads[0]?.modelSelection).toEqual(picked);
    });

    it("allows another pick after a backup and its peer both took the message", async () => {
      const left = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const before = makeReadModel({
        ...thread,
        sentModels: { primary: thread.modelSelection },
        messages: [
          {
            ...thread.messages.at(-1)!,
            agentModels: {
              primary: {
                nameIndex: 1,
                modelSelection: { ...thread.modelSelection, instanceId: alternate },
                automaticSwitchFrom: left.instanceId,
                automaticSwitchFromModel: left,
              },
            },
          },
        ],
      });
      const { readModel } = await run(before, retry, routing());
      expect(readModel.threads[0]?.sentModels?.primary?.instanceId).toBe(alternate);
    });

    it("refuses a cloud billing login even outside automatic switching", async () => {
      const providers = routing().providers.map((provider) => ({
        ...provider,
        driver: ProviderDriverKind.make("codex"),
        auth: { ...provider.auth, type: provider.instanceId === alternate ? "gcp" : "chatgpt" },
      }));
      await expect(
        run(makeReadModel(thread), retry, { ...routing(), accounts: [], providers }),
      ).rejects.toThrow("bill per use");
    });

    it.each([
      { sentTo: primary, picked: alternate },
      // This one never started, so the session is still on the account picked now.
      { sentTo: alternate, picked: primary },
    ])("refuses to take Fast Mode from $sentTo to $picked", async ({ sentTo, picked }) => {
      const options = [{ id: "fastMode", value: true }];
      const fast = { ...thread.modelSelection, instanceId: sentTo, options };
      const before = makeReadModel({
        ...thread,
        modelSelection: fast,
        sentModels: { primary: fast },
        session: { ...failedSession, providerInstanceId: primary, lastErrorAt },
      });
      const command = { ...retry, retryAccount: { ...retry.retryAccount, instanceId: picked } };

      await expect(run(before, command, routing())).rejects.toThrow("Fast Mode");
    });

    it("refreshes stale usage before retrying a capped login", async () => {
      const asked: string[] = [];
      const snapshot = {
        ...routing(),
        nowMs: Date.parse(now) + 3_600_000,
        onStaleUsage: Effect.sync(() => void asked.push("reading")),
      };

      await expect(run(makeReadModel(thread), retry, snapshot)).rejects.toThrow(
        "fresh usage reading",
      );
      expect(asked).toEqual(["reading"]);
    });

    it.each([
      ["a stale failure", { ...failedSession, lastErrorAt: now }, routing()],
      [
        "a busy thread",
        { ...failedSession, lastErrorAt, pendingBackgroundTaskCount: 1 },
        routing(),
      ],
      ["a capped target", thread.session, routing(90)],
      [
        "a separate history",
        thread.session,
        {
          ...routing(),
          providers: routing().providers.map((provider) => ({
            ...provider,
            continuation: { groupKey: provider.instanceId },
          })),
        },
      ],
    ] as const)("refuses %s instead of retrying elsewhere", async (_, session, snapshot) => {
      const result = run(makeReadModel({ ...thread, session }), retry, snapshot);

      await expect(result).rejects.toThrow("retry on that account");
    });
  });

  describe("retry of an automatic Fable move that never got a turn", () => {
    const original = makeThread().modelSelection;
    const moved = { ...original, instanceId: alternate };
    const before = (bound: ProviderInstanceId, sent: ModelSelection = moved, saved = sent) =>
      makeReadModel(
        makeThread({
          modelSelection: saved,
          sentModels: { primary: sent },
          session: { ...failedSession, providerInstanceId: bound },
        }),
      );
    const last: LastAttempt = {
      instanceId: alternate,
      sourceInstanceId: primary,
      accountPick: null,
      pickedInstanceId: null,
      retrySwitch: false,
      ran: false,
    };
    /** The alternate resets first, with or without its weekly Fable reading. */
    const fable = (week: boolean, primaryUsed = 40): UsageRoutingSnapshot => {
      const snapshot = routing(20);
      return {
        ...snapshot,
        // Without a cap of its own, a missing reading only rules out an automatic move.
        accounts: [{ instanceId: primary }, { instanceId: alternate }],
        providers: snapshot.providers.map((provider) => {
          const [limit] = provider.accountUsage!.limits;
          const { scoped, secondary, ...rest } = limit!;
          const used = provider.instanceId === primary ? primaryUsed : secondary!.usedPercent!;
          const weekly = { ...secondary!, usedPercent: used, remainingPercent: 100 - used };
          return {
            ...provider,
            accountUsage: {
              ...provider.accountUsage!,
              limits: [{ ...rest, secondary: weekly, ...(week ? { scoped: scoped! } : {}) }],
            },
          };
        }),
      };
    };
    const startOf = (events: Awaited<ReturnType<typeof run>>["events"]) =>
      events.find((event) => event.type === "thread.turn-start-requested")?.payload;

    it.each([
      { after: "a failed move before binding", bound: primary, sent: moved, attempt: last },
      { after: "a failed move after binding", bound: alternate, sent: moved, attempt: last },
      {
        after: "a failed return to the original account",
        bound: alternate,
        sent: original,
        attempt: { ...last, instanceId: primary, retrySwitch: true },
      },
    ])("rechecks the automatic account at dispatch after $after", async (row) => {
      const { bound, sent, attempt } = row;
      const { events } = await run(before(bound, sent), retryCommand, fable(true), attempt);

      const start = startOf(events);
      expect(start).toMatchObject({
        modelSelection: moved,
        requireSharedHistory: true,
        usageBinding: { sourceInstanceId: primary },
      });
      expect(start).not.toHaveProperty("usageBinding.accountPick");
    });

    it.each([primary, alternate])(
      "goes back without proof of its own while the session is on %s",
      async (bound) => {
        const { events, readModel } = await run(before(bound), retryCommand, fable(false), last);

        expect(startOf(events)).toMatchObject({
          modelSelection: original,
          usageBinding: { sourceInstanceId: primary },
        });
        expect(readModel.threads[0]?.modelSelection).toEqual(original);
      },
    );

    const third = ProviderInstanceId.make("third");
    /** Adds a third account that resets with the alternate, with or without its Fable reading. */
    const withThird = (snapshot: UsageRoutingSnapshot, week = true): UsageRoutingSnapshot => ({
      ...snapshot,
      accounts: [...snapshot.accounts, { instanceId: third }],
      providers: [
        ...snapshot.providers,
        {
          ...fable(week).providers[1]!,
          instanceId: third,
          auth: { status: "authenticated", email: "third@example.invalid" },
        },
      ],
    });

    it.each([
      {
        to: "their pick",
        week: false,
        backups: [],
        instanceId: primary,
        kept: { accountPick: "send" },
      },
      { to: "a new move", week: true, backups: [], instanceId: alternate, kept: {} },
      {
        to: "their pick once the other account is only a backup",
        week: true,
        backups: [{ instanceId: alternate, model: "claude-opus-4-8" }],
        instanceId: primary,
        kept: { accountPick: "send" },
      },
    ])("decides from the user's pick and keeps it on $to", async (row) => {
      const { week, backups, instanceId, kept } = row;
      const snapshot = withThird(fable(week), false);
      const accounts = snapshot.accounts.filter(
        (account) => !backups.some((backup) => backup.instanceId === account.instanceId),
      );
      const { events } = await run(
        before(alternate),
        retryCommand,
        { ...snapshot, accounts, backups },
        { ...last, sourceInstanceId: third, pickedInstanceId: primary },
      );

      const start = startOf(events);
      expect(start).toMatchObject({ modelSelection: { instanceId } });
      expect(start?.usageBinding).toEqual({
        sourceInstanceId: third,
        pickedInstanceId: primary,
        fingerprint: expect.any(String),
        ...kept,
      });
    });

    /** Leaves the account the message last went to over its cap. */
    const withoutRoom = (snapshot: UsageRoutingSnapshot): UsageRoutingSnapshot => ({
      ...snapshot,
      accounts: snapshot.accounts.map((account) =>
        account.instanceId === alternate ? { ...account, capPercent: 10 } : account,
      ),
    });

    it.each([
      { next: "that pick", week: false, to: alternate, kept: { accountPick: "send" } },
      { next: "another account", week: true, to: primary, kept: {} },
    ])("checks $next from the user's pick once its session is up", async ({ week, to, kept }) => {
      const snapshot = withThird(fable(week));
      const { events } = await run(
        before(alternate),
        retryCommand,
        {
          ...(week ? withoutRoom(snapshot) : snapshot),
          // The account the chat was on is only a backup now, so switching can't choose it.
          accounts: (week ? withoutRoom(snapshot) : snapshot).accounts.slice(0, 2),
          backups: [{ instanceId: third, model: "claude-opus-4-8" }],
        },
        { ...last, sourceInstanceId: third, accountPick: "send", pickedInstanceId: alternate },
      );

      const start = startOf(events);
      expect(start).toMatchObject({ modelSelection: { instanceId: to } });
      expect(start?.usageBinding).toEqual({
        sourceInstanceId: alternate,
        pickedInstanceId: alternate,
        fingerprint: expect.any(String),
        ...kept,
      });
    });

    it.each([
      { failed: "that pick", sent: moved, accountPick: "send" },
      { failed: "another account", sent: original, accountPick: null },
    ] as const)("keeps the pick saved and asks for proof after $failed failed", async (row) => {
      const { events, readModel } = await run(
        // An earlier automatic move left its session up.
        before(primary, row.sent, moved),
        retryCommand,
        withoutRoom(withThird(fable(true), false)),
        {
          ...last,
          instanceId: row.sent.instanceId,
          sourceInstanceId: third,
          accountPick: row.accountPick,
          pickedInstanceId: alternate,
        },
      );

      const start = startOf(events);
      expect(start).toMatchObject({
        modelSelection: original,
        usageBinding: { sourceInstanceId: third, pickedInstanceId: alternate },
      });
      expect(start).not.toHaveProperty("usageBinding.accountPick");
      expect(readModel.threads[0]?.modelSelection).toEqual(moved);
    });

    it("keeps the pick saved when Retry also changes the model", async () => {
      const model = `${original.model}-next`;
      const snapshot = withoutRoom(withThird(fable(true), false));
      const { events, readModel } = await run(
        before(third, original, moved),
        { ...retryCommand, retryModel: { ...original, model } },
        {
          ...snapshot,
          providers: snapshot.providers.map((provider) => ({
            ...provider,
            models: [...provider.models, { ...provider.models[0]!, slug: model }],
          })),
        },
        { ...last, instanceId: primary, sourceInstanceId: third, pickedInstanceId: alternate },
      );

      expect(startOf(events)).toMatchObject({
        modelSelection: { ...original, model },
        usageBinding: { pickedInstanceId: alternate },
      });
      expect(readModel.threads[0]?.modelSelection).toEqual({ ...moved, model });
    });

    it.each([
      { after: "its first attempt", accountPick: null },
      { after: "a retry that stayed on the saved account", accountPick: "send" },
    ] as const)("names no pick the user didn't make after $after", async ({ accountPick }) => {
      const { events } = await run(
        before(primary),
        retryCommand,
        withoutRoom(withThird(fable(true))),
        { ...last, sourceInstanceId: alternate, accountPick },
      );

      const start = startOf(events);
      expect(start).toMatchObject({ modelSelection: { instanceId: third } });
      expect(start).not.toHaveProperty("usageBinding.pickedInstanceId");
    });

    /** Gives one account a history of its own. */
    const apart = (snapshot: UsageRoutingSnapshot, instanceId: string): UsageRoutingSnapshot => ({
      ...snapshot,
      providers: snapshot.providers.map((provider) =>
        provider.instanceId === instanceId
          ? { ...provider, continuation: { groupKey: "separate" } }
          : provider,
      ),
    });

    it("stays with the chat's history when the user's pick no longer shares it", async () => {
      const { events } = await run(
        before(alternate),
        retryCommand,
        apart(fable(true), primary),
        // The chat's own account is off the list by now.
        { ...last, sourceInstanceId: third, pickedInstanceId: primary },
      );

      expect(startOf(events)).toMatchObject({ modelSelection: moved });
    });

    it.each([
      { where: "on the list", off: null, reason: "same history" },
      { where: "off the list", off: alternate, reason: "retry on that account" },
    ])("refuses the user's failed pick $where once its history is separate", async (row) => {
      const { accounts, ...snapshot } = apart(fable(true), alternate);
      const listed = accounts.filter(({ instanceId }) => instanceId !== row.off);
      const result = run(
        before(primary),
        retryCommand,
        { ...snapshot, accounts: listed },
        { ...last, accountPick: "send", pickedInstanceId: alternate },
      );

      await expect(result).rejects.toThrow(row.reason);
    });

    it.each(["deleted", "off the list", "on a separate history"] as const)(
      "goes back to the account the move left once the user's pick is %s",
      async (change) => {
        const snapshot = withThird(fable(false), false);
        const left = (login: { readonly instanceId: ProviderInstanceId }) =>
          login.instanceId !== third;
        const now = {
          deleted: { ...snapshot, providers: snapshot.providers.filter(left) },
          "off the list": { ...snapshot, accounts: snapshot.accounts.filter(left) },
          "on a separate history": apart(snapshot, third),
        }[change];
        const { events } = await run(before(alternate), retryCommand, now, {
          ...last,
          pickedInstanceId: third,
        });

        const start = startOf(events);
        expect(start).toMatchObject({
          modelSelection: original,
          usageBinding: { sourceInstanceId: primary },
        });
        expect(start).not.toHaveProperty("usageBinding.accountPick");
        expect(start).not.toHaveProperty("usageBinding.pickedInstanceId");
      },
    );

    const failedPick = { ...last, accountPick: "send", pickedInstanceId: alternate } as const;
    const fast = { ...moved, options: [{ id: "fastMode", value: true }] };

    it.each([
      { up: "the chat's own account up", session: primary, selection: moved },
      { up: "another account up", session: third, selection: moved },
      { up: "Fast Mode on", session: primary, selection: fast },
    ])(
      "names the user's failed pick again once it is off the list, with $up",
      async ({ session, selection }) => {
        const { accounts, ...snapshot } = offersFast(withThird(fable(true)));
        const { events } = await run(
          before(session, selection),
          retryCommand,
          {
            ...snapshot,
            accounts: accounts.filter(({ instanceId }) => instanceId !== alternate),
          },
          failedPick,
        );

        expect(startOf(events)).toMatchObject({
          modelSelection: selection,
          requireSharedHistory: true,
          // The mark of a pick keeps later retries on it.
          usageBinding: { sourceInstanceId: session, accountPick: "retry" },
        });
      },
    );

    describe("with switching off", () => {
      it.each([
        { chat: "is still on another account", session: primary, saved: moved },
        { chat: "is saved with another account", session: alternate, saved: original },
      ])("names the account the user sent to when the chat $chat", async ({ session, saved }) => {
        const { events } = await run(before(session, moved, saved), retryCommand);

        expect(startOf(events)).toMatchObject({ modelSelection: moved });
      });

      it("doesn't go back to an account that switching chose", async () => {
        const { events } = await run(before(primary), retryCommand, null, last);

        expect(startOf(events)).not.toHaveProperty("modelSelection");
      });
    });

    it("never takes Fast Mode back to the account a send without a known pick left", async () => {
      const { events } = await run(
        before(primary, fast),
        retryCommand,
        offersFast(fable(true)),
        last,
      );

      expect(startOf(events)).toMatchObject({
        modelSelection: fast,
        usageBinding: { accountPick: "send" },
      });
    });

    it("leaves a pick the user took off the list alone while its session is up", async () => {
      const { events } = await run(
        before(alternate),
        retryCommand,
        { ...fable(false), accounts: [{ instanceId: primary }] },
        failedPick,
      );

      expect(startOf(events)).not.toHaveProperty("modelSelection");
    });

    describe("while the chat has background work", () => {
      const working = (bound: ProviderInstanceId, sent?: ModelSelection) => {
        const model = before(bound, sent);
        const [thread] = model.threads;
        const session = { ...thread!.session!, pendingBackgroundTaskCount: 1 };
        return { ...model, threads: [{ ...thread!, session }] };
      };

      it.each([
        { failed: "the user's pick", sent: moved, attempt: failedPick, saved: moved },
        {
          failed: "an account that switching chose",
          sent: { ...original, instanceId: third },
          attempt: { ...last, instanceId: third, pickedInstanceId: alternate },
          saved: original,
        },
      ])("stays on its own account after $failed failed", async (row) => {
        const { events, readModel } = await run(
          working(primary, row.sent),
          retryCommand,
          withThird(fable(true)),
          row.attempt,
        );

        expect(readModel.threads[0]?.modelSelection).toEqual(row.saved);
        const start = startOf(events);
        expect(start).toMatchObject({
          modelSelection: { instanceId: primary },
          usageBinding: { sourceInstanceId: primary, pickedInstanceId: alternate },
        });
        expect(start).not.toHaveProperty("usageBinding.accountPick");
      });

      it.each([
        { where: "an account that switching chose", bound: third, attempt: failedPick },
        { where: "its own account without a known pick", bound: primary, attempt: last },
        {
          where: "its own account with the failed pick's Fast Mode",
          bound: primary,
          attempt: failedPick,
          sent: fast,
        },
      ])("won't stay on $where", async ({ bound, attempt, sent }) => {
        const snapshot = offersFast(withThird(fable(true)));
        const result = run(working(bound, sent), retryCommand, snapshot, attempt);

        await expect(result).rejects.toThrow("finish any pending work");
      });
    });

    it.each([
      { pick: "a known pick", pickedInstanceId: primary },
      { pick: "no known pick", pickedInstanceId: null },
    ])("saves a third account when only that one has proof, with $pick", async (row) => {
      const { events, readModel } = await run(
        before(alternate),
        retryCommand,
        withThird(fable(false)),
        { ...last, pickedInstanceId: row.pickedInstanceId },
      );

      expect(startOf(events)).toMatchObject({
        modelSelection: { instanceId: third },
        usageBinding: { sourceInstanceId: primary },
      });
      expect(readModel.threads[0]?.modelSelection.instanceId).toBe(third);
    });

    it("leaves a move on another model where it was when its usage is stale", async () => {
      const opus = "claude-opus-4-8";
      const snapshot = fable(false);
      const model = before(alternate);
      const thread = model.threads[0]!;
      const onOpus = { ...moved, model: opus };
      const { events } = await run(
        {
          ...model,
          threads: [{ ...thread, modelSelection: onOpus, sentModels: { primary: onOpus } }],
        },
        retryCommand,
        {
          ...snapshot,
          nowMs: snapshot.nowMs + 3_600_000,
          providers: snapshot.providers.map((provider) => ({
            ...provider,
            models: [{ slug: opus, name: "Claude Opus 4.8", isCustom: false, capabilities: null }],
          })),
        },
        last,
      );

      expect(startOf(events)).toMatchObject({ modelSelection: onOpus });
    });

    it("needs no proof for an account the user picked, after its start failed", async () => {
      const model = before(primary);
      const thread = model.threads[0]!;
      const agentModels = {
        primary: { nameIndex: 1, modelSelection: moved, automaticSwitchFrom: primary },
      };
      const messages = thread.messages.map((message) => ({ ...message, agentModels }));
      const { events } = await run(
        { ...model, threads: [{ ...thread, messages }] },
        retryCommand,
        fable(false),
        { ...last, accountPick: "send", pickedInstanceId: alternate },
      );

      expect(startOf(events)).toMatchObject({
        modelSelection: moved,
        usageBinding: { sourceInstanceId: primary, accountPick: "send" },
      });
    });

    it("refuses when the original account is out and the move has no proof", async () => {
      await expect(run(before(alternate), retryCommand, fable(false, 100), last)).rejects.toThrow(
        "weekly Fable allowance",
      );
    });

    it("keeps the account once a turn ran on it", async () => {
      const ran = { ...last, ran: true };
      const { events } = await run(before(alternate), retryCommand, fable(false), ran);

      expect(startOf(events)).toMatchObject({ modelSelection: moved });
    });
  });

  describe("manual room account switch", () => {
    const participantId = ThreadParticipantId.make("11111111-2222-4333-8444-555555555555");
    const original = makeThread().modelSelection;
    const modelSelection = { ...original, instanceId: alternate };
    const before = makeReadModel(
      makeThread({
        participants: [
          {
            id: participantId,
            handle: "Fable 2",
            modelSelection: original,
            joinedAt: now,
            leftAt: null,
          },
        ],
        session: {
          ...failedSession,
          participantId,
          lastError: limitText,
          lastErrorAt: now,
          lastErrorUsageLimit: { window: "session", resetsAt },
        },
      }),
    );
    const { composer: _composer, ...start } = send;
    const choice = { ...start, participantId, modelSelection, trigger: "accountSwitch" } as const;

    const room = before.threads[0]!;
    const agent = room.participants[0]!;
    it.each([
      { change: "another agent took over", session: failedSession },
      { change: "the agent resumed", session: { ...room.session!, status: "running" as const } },
      {
        change: "the notice was dismissed",
        session: { ...room.session!, lastErrorDismissedAt: now },
      },
      { change: "work is pending", session: { ...room.session!, awaitedBackgroundTaskCount: 1 } },
      {
        change: "a background server is still running",
        session: { ...room.session!, pendingBackgroundTaskCount: 1, awaitedBackgroundTaskCount: 0 },
      },
      {
        change: "the model changed",
        participants: [{ ...agent, modelSelection: { ...original, model: "claude-opus-4-8" } }],
      },
      {
        change: "the effort changed",
        participants: [
          { ...agent, modelSelection: { ...original, options: [{ id: "effort", value: "high" }] } },
        ],
      },
      {
        change: "the account changed",
        participants: [
          {
            ...agent,
            modelSelection: { ...original, instanceId: ProviderInstanceId.make("other") },
          },
        ],
      },
    ])("rejects a stale click after $change", async ({ change: _change, ...update }) => {
      const newer = makeReadModel({ ...room, ...update });

      await expect(run(newer, choice)).rejects.toThrow("usage limit");
    });

    it("requires an explicit backup instead of reusing the last sent account", async () => {
      const missing = { ...start, participantId, trigger: "accountSwitch" } as const;

      await expect(run(before, missing, routing())).rejects.toThrow("Choose a backup account");
    });

    it("refuses a newly capped backup even when another account is available", async () => {
      await expect(run(before, choice, routing(90))).rejects.toThrow("usage cap");
    });

    it.each([
      { kind: "missing", snapshot: null },
      { kind: "unreadable", snapshot: { blocked: [original.instanceId] } },
    ])("requires a fresh history check when routing is $kind", async ({ snapshot }) => {
      await expect(run(before, choice, snapshot)).rejects.toThrow("Couldn't check the accounts");
    });

    it.each([
      { kind: "manual", accounts: [] },
      { kind: "enrolled", accounts: routing().accounts },
    ])(
      "refuses a $kind backup moved to another history before saving the choice",
      async ({ accounts }) => {
        const snapshot = routing();
        const providers = [
          snapshot.providers[0]!,
          { ...snapshot.providers[1]!, continuation: { groupKey: "separate" } },
        ];

        await expect(run(before, choice, { ...snapshot, accounts, providers })).rejects.toThrow(
          "no longer share",
        );
      },
    );

    it("checks a manually chosen backup even when a goal rules out automatic switching", async () => {
      const goal: OrchestrationThread["goal"] = {
        threadId,
        participantId,
        objective: "Finish the tests",
        status: "usageLimited",
        tokenBudget: null,
        tokensUsed: 10,
        timeUsedSeconds: 2,
        createdAt: now,
        updatedAt: now,
      };
      const limited = makeReadModel({ ...room, goal });

      await expect(run(limited, choice, routing(90))).rejects.toThrow("usage cap");
    });

    it("binds the backup on the message without saving it before startup", async () => {
      const { events, readModel } = await run(before, choice, routing());

      const payload = events.find((event) => event.type === "thread.turn-start-requested")?.payload;
      expect(payload).toMatchObject({
        participantId,
        usageBinding: { sourceInstanceId: alternate },
      });
      expect(payload).not.toHaveProperty("requireSharedHistory");
      expect(payload).not.toHaveProperty("modelSelection");
      expect(
        readModel.threads[0]?.messages.at(-1)?.agentModels?.[participantId]?.modelSelection,
      ).toEqual(modelSelection);
      expect(readModel.threads[0]?.participants[0]?.modelSelection).toEqual(original);
      expect(readModel.threads[0]?.participants[0]?.pendingUsageSwitch).toBe(alternate);
      expect(readModel.threads[0]?.modelSelection).toEqual(original);
    });

    it.each(["account", "effort", "turn", "starting message"])(
      "preserves a newer %s when the room backup acknowledges a turn late",
      async (change) => {
        const started = (await run(before, choice, routing())).readModel.threads[0]!;
        const turnId = TurnId.make("accepted");
        const current = {
          ...original,
          instanceId: change === "account" ? ProviderInstanceId.make("other") : original.instanceId,
          options: [{ id: "effort", value: "high" }],
        };
        const session = {
          ...started.session!,
          providerInstanceId: alternate,
          activeTurnId: change === "turn" ? TurnId.make("newer") : null,
        };
        const { readModel } = await run(
          makeReadModel({
            ...started,
            session,
            ...(change === "starting message"
              ? {
                  latestTurn: { ...room.latestTurn!, turnId, state: "completed" as const },
                  messages: [
                    ...started.messages,
                    { ...started.messages.at(-1)!, id: MessageId.make("newer"), text: "Next" },
                  ],
                }
              : {}),
            participants: [{ ...started.participants[0]!, modelSelection: current }],
          }),
          {
            type: "thread.session.set",
            commandId: CommandId.make("accepted"),
            threadId,
            session: { ...session, status: "running", activeTurnId: turnId },
            turnStartedBy: { messageId: choice.message.messageId, turnId },
            roomSwitchFrom: original.instanceId,
            createdAt: now,
          },
        );
        expect(readModel.threads[0]?.participants[0]?.modelSelection).toEqual(
          change === "effort" ? { ...current, instanceId: alternate } : current,
        );
      },
    );

    it("leaves ordinary room messages out of automatic switching", async () => {
      const message = { ...send, participantId, modelSelection: original };
      const { events } = await run(before, message, routing());

      const payload = events.find((event) => event.type === "thread.turn-start-requested")?.payload;
      expect(payload).toMatchObject({ participantId, modelSelection: original });
      expect(payload).not.toHaveProperty("usageBinding");
    });
  });

  it("picks 13 hours before 5 days 20 hours on a send, preserving thread, model and user message", async () => {
    const before = makeReadModel(typed(makeThread()));
    const picked = await run(before, send, routing());
    expect(picked.events).toContainEqual(
      expect.objectContaining({
        type: "thread.turn-start-requested",
        payload: expect.objectContaining({
          threadId,
          messageId: send.message.messageId,
          requireSharedHistory: true,
          modelSelection: { ...makeThread().modelSelection, instanceId: alternate },
          runtimeMode: send.runtimeMode,
          interactionMode: send.interactionMode,
        }),
      }),
    );
    expect(picked.readModel.threads[0]?.messages.at(-1)?.text).toBe(send.message.text);
    expect(picked.readModel.threads[0]?.messages.at(-1)?.trigger).toBeUndefined();
    expect(picked.readModel.threads[0]?.modelSelection.instanceId).toBe(alternate);
    expect(
      picked.readModel.threads[0]?.messages.at(-1)?.agentModels?.primary?.automaticSwitchFrom,
    ).toBe(primary);
    const blocked = await run(before, send, routing(90));
    expect(Object.values(blocked.readModel.threads[0]?.sentModels ?? {})).toEqual([
      makeThread().modelSelection,
    ]);
    const atFive = await run(before, send, routing(90, 5));
    expect(atFive.readModel.threads[0]?.sentModels).toEqual(
      picked.readModel.threads[0]?.sentModels,
    );
    // First sends without a composer stamp are also routed.
    const { composer: _composer, ...first } = send;
    const firstSend = await run(
      makeReadModel(typed(makeThread({ messages: [] }))),
      first,
      routing(),
    );
    expect(Object.values(firstSend.readModel.threads[0]?.sentModels ?? {})).toEqual([
      { ...makeThread().modelSelection, instanceId: alternate },
    ]);
    expect(
      firstSend.readModel.threads[0]?.messages.at(-1)?.agentModels?.primary?.automaticSwitchFrom,
    ).toBeUndefined();
  });

  describe("a listed backup on another provider", () => {
    const codex = ProviderInstanceId.make("codex");
    const original = makeThread().modelSelection;
    const backup = { instanceId: codex, model: "gpt-5.5" };
    const cap = { instanceId: primary, capPercent: 40 };
    /** Codex has room and reports no usage. `used` decides whether the second Claude login has. */
    const withBackup = (used = 90): UsageRoutingSnapshot => {
      const snapshot = routing(used);
      const { accountUsage: _usage, ...login } = snapshot.providers[0]!;
      return {
        ...snapshot,
        accounts: [cap, snapshot.accounts[1]!],
        backups: [backup],
        providers: [
          ...snapshot.providers,
          {
            ...login,
            instanceId: codex,
            driver: ProviderDriverKind.make("codex"),
            continuation: { groupKey: "codex-home" },
            auth: { status: "authenticated", email: "codex@example.invalid" },
            models: [{ slug: "gpt-5.5", name: "GPT-5.5", isCustom: false, capabilities: null }],
          },
        ],
      };
    };
    const startOf = (events: ReadonlyArray<{ type: string; payload: unknown }>) =>
      events.find((event) => event.type === "thread.turn-start-requested")?.payload;
    const existing = makeReadModel(typed(makeThread()));
    /** Every reading is an hour old, and every window still has its reset ahead. */
    const aged = (snapshot: UsageRoutingSnapshot): UsageRoutingSnapshot => ({
      ...snapshot,
      nowMs: snapshot.nowMs + 3_600_000,
    });
    /** The chat's own login is only a backup. */
    const onlyBackups = (snapshot = withBackup()): UsageRoutingSnapshot => ({
      ...snapshot,
      accounts: [],
      backups: [original, backup],
    });
    /** The other Claude login is still starting, so what it has left is unknown. */
    const starting = (snapshot = withBackup()): UsageRoutingSnapshot => ({
      ...snapshot,
      providers: snapshot.providers.map((provider) =>
        provider.instanceId === alternate
          ? { ...provider, status: "warning", statusReason: "provider_probe_pending" }
          : provider,
      ),
    });
    const goal = (
      status: "active" | "paused" | "blocked" | "complete",
    ): OrchestrationThread["goal"] => ({
      threadId,
      objective: "Finish the tests",
      status,
      tokenBudget: null,
      tokensUsed: 10,
      timeUsedSeconds: 2,
      createdAt: now,
      updatedAt: now,
    });

    it("takes a send once every account of the chat's provider is at its cap", async () => {
      const { events, readModel } = await run(existing, send, withBackup());

      expect(startOf(events)).toMatchObject({
        modelSelection: backup,
        usageBinding: { sourceInstanceId: primary, handoff: true },
      });
      expect(startOf(events)).not.toHaveProperty("requireSharedHistory");
      expect(readModel.threads[0]?.messages.at(-1)?.agentModels?.primary).toMatchObject({
        modelSelection: backup,
        automaticSwitchFrom: primary,
        automaticSwitchFromModel: original,
      });
    });

    it("waits while another account of the chat's provider has room", async () => {
      const { events } = await run(existing, send, withBackup(89));

      expect(startOf(events)).toMatchObject({
        modelSelection: { ...original, instanceId: alternate },
        requireSharedHistory: true,
      });
    });

    const opencode = { instanceId: ProviderInstanceId.make("opencode"), model: "big-pickle" };
    const unlisted = { ...original, instanceId: ProviderInstanceId.make("claude-unlisted") };
    const waiting = (
      id: string,
      modelSelection: ModelSelection,
      from: Partial<OrchestrationQueuedFollowUp> = {},
    ): OrchestrationQueuedFollowUp => ({
      messageId: MessageId.make(id),
      text: "and then this",
      attachments: [],
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: now,
      ...from,
    });
    const queueOf = (readModel: OrchestrationReadModel) =>
      readModel.threads[0]?.queuedFollowUps?.map(({ messageId, modelSelection }) => ({
        messageId,
        modelSelection,
      }));

    // Each row waits behind the message that moves the chat to the backup.
    it.each([
      { waits: "for the account it leaves", picked: original, goesTo: backup },
      {
        waits: "for another included account with the same history",
        picked: { ...original, instanceId: alternate },
        goesTo: backup,
      },
      {
        waits: "for an account that isn't included",
        picked: unlisted,
        goesTo: unlisted,
      },
      { waits: "for another provider", picked: opencode, goesTo: opencode },
      {
        waits: "from a scheduled run",
        picked: original,
        from: { scheduledTaskId: ScheduledTaskId.make("nightly") },
        goesTo: original,
      },
    ])("moves the chat with a message waiting $waits", async ({ picked, from, goesTo }) => {
      const queued = makeReadModel(
        typed(
          makeThread({
            queuedFollowUps: [waiting("first", original), waiting("second", picked, from)],
          }),
        ),
      );
      const snapshot = withBackup();
      const providers = [
        ...snapshot.providers,
        { ...snapshot.providers[1]!, instanceId: unlisted.instanceId },
      ];

      const { readModel } = await run(
        queued,
        {
          type: "thread.follow-up.send-queued",
          commandId: CommandId.make("drain-first"),
          threadId,
          messageId: MessageId.make("first"),
          createdAt: "2026-01-01T00:00:08.000Z",
        },
        { ...snapshot, providers },
      );

      expect(queueOf(readModel)).toEqual([{ messageId: "second", modelSelection: goesTo }]);
    });

    it("marks a waiting message as redirected, so a paused queue stays paused", async () => {
      const queued = makeReadModel(
        typed(makeThread({ queuedFollowUps: [waiting("waiting", original)] })),
      );

      const { events } = await run(queued, send, withBackup());

      expect(events.filter(({ type }) => type === "thread.follow-up-queued")).toMatchObject([
        { payload: { redirected: true, followUp: { messageId: "waiting" } } },
      ]);
    });

    const picture = {
      type: "image",
      id: "picture",
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 256,
    } as const;
    /** The backup, on a model that says it takes no pictures. */
    const wordsOnly: UsageRoutingSnapshot = {
      ...withBackup(),
      providers: withBackup().providers.map((provider) =>
        provider.instanceId === codex
          ? {
              ...provider,
              models: provider.models.map((model) => ({
                ...model,
                capabilities: { inputModalities: ["text"] },
              })),
            }
          : provider,
      ),
    };
    const waitingPicture = waiting("waiting", original, { attachments: [picture] });
    /** As a steer that missed its turn waits. */
    const { modelSelection: _own, ...waitingWithoutPick } = waitingPicture;

    describe("whose model takes no pictures", () => {
      const { messages } = makeThread();
      const withPicture = messages.map((message) =>
        message.role === "user" ? { ...message, attachments: [picture] } : message,
      );
      /** The chat, whose latest message is the user's first one with `change`. */
      const chatWith = (
        earlier: typeof messages,
        ...changes: readonly Partial<OrchestrationThread["messages"][number]>[]
      ) =>
        makeReadModel(
          typed(
            makeThread({
              messages: [
                ...earlier,
                ...changes.map((change, index) => ({
                  ...messages[0]!,
                  id: MessageId.make(`later-${index}`),
                  ...change,
                })),
              ],
            }),
          ),
        );
      const holding = (queued: OrchestrationQueuedFollowUp) =>
        makeReadModel(typed(makeThread({ queuedFollowUps: [queued] })));

      it("takes no send with a picture", async () => {
        const message = { ...send.message, attachments: [picture] };

        const sent = run(existing, { ...send, message }, wordsOnly);

        await expect(sent).rejects.toMatchObject({ refusal: "usage_routing" });
      });

      it.each([
        { waits: "for the account the chat leaves", queued: waitingPicture },
        { waits: "with no pick of its own", queued: waitingWithoutPick },
      ])("takes no send while a picture waits $waits", async ({ queued }) => {
        const sent = run(holding(queued), send, wordsOnly);

        await expect(sent).rejects.toMatchObject({ refusal: "usage_routing" });
      });

      it("takes a send while a picture waits for another provider", async () => {
        const { events } = await run(
          holding({ ...waitingPicture, modelSelection: opencode }),
          send,
          wordsOnly,
        );

        expect(startOf(events)).toMatchObject({ modelSelection: backup });
      });

      it("takes new words after a picture", async () => {
        const { events } = await run(chatWith(withPicture), send, wordsOnly);

        expect(startOf(events)).toMatchObject({ modelSelection: backup });
      });

      it.each([
        { came: "with the message", chat: chatWith(withPicture) },
        {
          came: "into its turn",
          chat: chatWith(messages, {
            turnId: TurnId.make("turn-failed"),
            attachments: [picture],
          }),
        },
        {
          came: "before a continue",
          chat: chatWith(withPicture, { trigger: "usageLimitReset" }),
        },
      ])("takes no message at the limit when a picture came $came", async ({ chat }) => {
        const { session } = await run(chat, limitHit(false), wordsOnly);

        expect(session?.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
      });

      const report = {
        fromThread: {
          threadId: ThreadId.make("child"),
          requestId: ChildRequestId.make("request"),
          kind: "report" as const,
        },
      };
      /** A turn Threadlines starts by itself. */
      const { composer: _composer, ...unasked } = send;

      it("takes no continue of a picture's turn while a child thread's report waits", async () => {
        const [chat] = chatWith(withPicture, report).threads;
        const queuedFollowUps = [waiting("later-0", original, report)];

        const continued = run(
          makeReadModel({ ...chat!, queuedFollowUps }),
          { ...unasked, trigger: "serverRestart" },
          wordsOnly,
        );

        await expect(continued).rejects.toMatchObject({ refusal: "usage_routing" });
      });

      const failedCheck = {
        runId: VerificationRunId.make("check"),
        turnId: null,
        rootTurnId: null,
        scriptId: "test",
        scriptName: "Test",
        command: "npm test",
        trigger: "auto" as const,
        status: "failed" as const,
        attempt: 0,
        maxRetries: 1,
        startedAt: now,
        willRetry: true,
        retryMessageId: send.message.messageId,
      };

      it.each([
        { turn: "a check's retry", start: { trigger: "verificationRetry" as const } },
        {
          turn: "another thread's request",
          start: { fromThread: { ...report.fromThread, kind: "request" as const } },
        },
      ])("takes $turn, though an earlier message had a picture", async ({ start }) => {
        const [thread] = chatWith(withPicture).threads;
        const chat = makeReadModel({
          ...thread!,
          verification: { paused: false, runs: [failedCheck] },
        });

        const { events } = await run(chat, { ...unasked, ...start }, wordsOnly);

        expect(startOf(events)).toMatchObject({ modelSelection: backup });
      });
    });

    it("gives waiting messages their account back when the user cancels the move", async () => {
      const queued = makeReadModel(
        typed(
          makeThread({
            queuedFollowUps: [waiting("same", original), waiting("other", opencode)],
          }),
        ),
      );
      const limited = await run(queued, limitHit(true));
      const { lastErrorAt } = fire(limited.session!.lastErrorAt!, now);
      const due = fire(lastErrorAt, "2026-01-01T05:01:00.000Z");
      const preparing = await run(limited.readModel, due, withBackup());

      const cancelled = await run(preparing.readModel, {
        type: "thread.continue-at-reset.set",
        commandId: CommandId.make("cancel-with-queue"),
        threadId,
        enabled: false,
        lastErrorAt,
        createdAt: "2026-01-01T05:01:01.000Z",
      });

      expect([queueOf(preparing.readModel), queueOf(cancelled.readModel)]).toEqual([
        [
          { messageId: "same", modelSelection: backup },
          { messageId: "other", modelSelection: opencode },
        ],
        [
          { messageId: "same", modelSelection: original },
          { messageId: "other", modelSelection: opencode },
        ],
      ]);
    });

    it("starts a new chat on the backup and records the pick it left", async () => {
      const empty = makeReadModel(typed(makeThread({ messages: [] })));

      const { readModel } = await run(empty, send, withBackup());

      expect(readModel.threads[0]?.messages.at(-1)?.agentModels?.primary).toMatchObject({
        modelSelection: backup,
        automaticSwitchFromModel: original,
      });
    });

    it("continues a turn a limit stopped", async () => {
      const armed = await run(existing, limitHit(false), withBackup());

      const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
      const { events, readModel } = await run(armed.readModel, attempt, withBackup());

      expect(startOf(events)).toMatchObject({
        modelSelection: backup,
        usageBinding: { sourceInstanceId: primary, handoff: true },
      });
      expect(startOf(events)).not.toHaveProperty("requireSharedHistory");
      expect(readModel.threads[0]?.messages.at(-1)).toMatchObject({
        trigger: "accountSwitch",
        text: "Continue where you left off.",
        agentModels: { primary: { automaticSwitchFromModel: original } },
      });
    });

    it("asks for a retry while an old reading could hide room", async () => {
      const sent = run(existing, send, aged(withBackup(50)));

      await expect(sent).rejects.toThrow("fresh usage reading");
    });

    it("asks for a retry while another account of the chat's provider is still starting", async () => {
      const sent = run(existing, send, starting());

      await expect(sent).rejects.toThrow("Retry in a moment");
    });

    it.each([
      { hidden: "an old reading", snapshot: aged(withBackup(50)) },
      { hidden: "an account that is still starting", snapshot: starting() },
    ])("goes on after a limit without waiting for $hidden", async ({ snapshot }) => {
      const armed = await run(existing, limitHit(false), snapshot);

      const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
      const { events } = await run(armed.readModel, attempt, snapshot);

      expect(startOf(events)).toMatchObject({ modelSelection: backup });
    });

    it("leaves a send alone when the chat's spent login is only a backup", async () => {
      const snapshot = onlyBackups();
      const [spent, ...others] = snapshot.providers;
      const refused = { ...spent!.accountUsage!, ordinaryUsageAllowed: false };

      const { events } = await run(existing, send, {
        ...snapshot,
        providers: [{ ...spent!, accountUsage: refused }, ...others],
      });

      expect(startOf(events)).not.toHaveProperty("usageBinding");
    });

    it("moves a chat off a backup to an included account that shares its history", async () => {
      const snapshot = { ...onlyBackups(withBackup(50)), accounts: [{ instanceId: alternate }] };
      const armed = await run(existing, limitHit(false), snapshot);

      const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
      const { events } = await run(armed.readModel, attempt, snapshot);

      expect(startOf(events)).toMatchObject({
        modelSelection: { ...original, instanceId: alternate },
        requireSharedHistory: true,
      });
      expect(startOf(events)).not.toHaveProperty("usageBinding.handoff");
    });

    /** A chat whose first message records the login it went to. */
    const stamped = makeReadModel(
      makeThread({
        messages: typed(makeThread()).messages.map((message) => ({
          ...message,
          agentModels: { primary: { modelSelection: original, nameIndex: 1 } },
        })),
      }),
    );

    /** The same chat, whose messages came with it from another computer. */
    const movedHere = makeReadModel({
      ...makeThread(),
      session: null,
      messages: makeThread().messages.map((message) => ({
        ...message,
        imported: true as const,
        sentFrom: { kind: "computer" as const, place: "here" as const },
      })),
    });

    it.each([
      ["a chat", stamped],
      ["a chat that moved here", movedHere],
    ])("never gives %s a second entry for a login its chain used", async (_name, chat) => {
      const twin = ProviderInstanceId.make("claude-twin");
      const { providers, ...rest } = routing(50);
      const snapshot: UsageRoutingSnapshot = {
        ...rest,
        accounts: [{ instanceId: alternate }, { instanceId: twin }],
        backups: [original],
        providers: [...providers, { ...providers[0]!, instanceId: twin }],
      };
      const armed = await run(chat, limitHit(false), snapshot);
      const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
      const moved = await run(armed.readModel, attempt, snapshot);
      const again = limitHit(false, "2026-01-01T00:00:08.000Z");

      const { session } = await run(
        moved.readModel,
        { ...again, session: { ...again.session, providerInstanceId: alternate } },
        snapshot,
      );

      expect(session?.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
    });

    // Where the session sat when the app closed. A switch still starting leaves it on the old account.
    it.each([
      ["the account it moved to", alternate],
      ["the account it left", primary],
    ])(
      "continues on the backup after a restart on %s, when only a used login has room",
      async (_where, providerInstanceId) => {
        const armed = await run(stamped, limitHit(false), routing());
        const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
        const switched = await run(armed.readModel, attempt, routing());
        const thread = switched.readModel.threads[0]!;
        const cut = makeReadModel({
          ...thread,
          session: { ...thread.session!, status: "interrupted", providerInstanceId },
        });

        const { events } = await run(cut, restart, {
          ...withBackup(90),
          accounts: routing().accounts,
        });

        expect(startOf(events)).toMatchObject({ modelSelection: backup });
      },
    );

    describe("a chat whose session is on another account than its pick", () => {
      const elsewhere = makeReadModel({
        ...typed(makeThread()),
        session: {
          ...failedSession,
          status: "ready",
          lastError: null,
          providerInstanceId: alternate,
        },
      });

      const signedOut = {
        ...withBackup(),
        providers: withBackup().providers.map((provider) =>
          provider.instanceId === alternate
            ? { ...provider, auth: { ...provider.auth, status: "unauthenticated" as const } }
            : provider,
        ),
      };

      it.each([
        ["at its cap", withBackup()],
        ["signed out", signedOut],
      ])("records the pick as the account a send left, with the other %s", async (_name, usage) => {
        const { readModel } = await run(elsewhere, { ...send, modelSelection: original }, usage);

        expect(readModel.threads[0]?.messages.at(-1)?.agentModels?.primary).toMatchObject({
          modelSelection: backup,
          automaticSwitchFrom: primary,
          automaticSwitchFromModel: original,
        });
      });

      it("refuses a send while the session's account is still starting", async () => {
        const sent = run(elsewhere, { ...send, modelSelection: original }, starting());

        await expect(sent).rejects.toThrow("still starting");
      });

      it("refuses a send while the session's account isn't listed", async () => {
        const sent = run(
          elsewhere,
          { ...send, modelSelection: original },
          { ...withBackup(), accounts: [cap] },
        );

        await expect(sent).rejects.toThrow("usage cap");
      });
    });

    describe("the pick the composer saves after a send", () => {
      const save = {
        type: "thread.meta.update",
        commandId: CommandId.make("save-pick"),
        threadId,
        modelSelection: original,
      } as const;
      const sentWith = send.message.messageId;
      const onAnotherModel = makeReadModel(
        typed(makeThread({ modelSelection: { ...original, model: "claude-opus-4-6" } })),
      );

      it.each([
        ["keeps the backup the send moved to", withBackup(), { ...save, sentWith }, backup],
        [
          "saves the pick when the send only changed accounts",
          withBackup(89),
          { ...save, sentWith },
          original,
        ],
        ["saves a pick made apart from a send", withBackup(), save, original],
      ])("%s", async (_name, snapshot, command, expected) => {
        const sent = await run(onAnotherModel, { ...send, modelSelection: original }, snapshot);

        const { readModel } = await run(sent.readModel, command);

        expect(readModel.threads[0]?.modelSelection).toEqual(expected);
      });

      /** A send that waits behind an automatic switch still starting. */
      const waitBehindSwitch = async (
        modelSelection: ModelSelection,
        snapshot: UsageRoutingSnapshot,
      ) => {
        const armed = await run(existing, limitHit(true), snapshot);
        const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
        const moving = await run(armed.readModel, attempt, snapshot);
        return run(moving.readModel, { ...send, modelSelection });
      };
      /** The waiting send goes out as its own turn, in place of the switch. */
      const goesOut = {
        type: "thread.follow-up.send-queued",
        commandId: CommandId.make("send-waiting"),
        threadId,
        messageId: sentWith,
        createdAt: "2026-01-01T00:00:06.000Z",
      } as const;
      const withRoomAgain = { ...withBackup(), accounts: routing().accounts };

      const onAnotherBackupModel = { ...backup, model: "gpt-5.4" };

      it.each([
        ["keeps the backup over the account it left", original, backup],
        ["saves another provider", opencode, opencode],
        ["saves another model on the backup", onAnotherBackupModel, onAnotherBackupModel],
      ])("%s when the send waits behind the switch", async (_name, picked, expected) => {
        const waiting = await waitBehindSwitch(picked, withBackup());

        const { readModel } = await run(waiting.readModel, {
          ...save,
          modelSelection: picked,
          sentWith,
        });

        expect(readModel.threads[0]?.modelSelection).toEqual(expected);
      });

      it("saves the account the switch left once the waiting send goes out on it", async () => {
        const waiting = await waitBehindSwitch(original, withBackup());
        const saved = await run(waiting.readModel, { ...save, sentWith });

        const { readModel } = await run(saved.readModel, goesOut, withRoomAgain);

        expect(readModel.threads[0]?.modelSelection).toEqual(original);
      });

      it("leaves a later pick alone when the switch only changed accounts", async () => {
        const waiting = await waitBehindSwitch(original, withBackup(89));
        const saved = await run(waiting.readModel, { ...save, modelSelection: opencode });

        const { readModel } = await run(saved.readModel, goesOut, withRoomAgain);

        expect(readModel.threads[0]?.modelSelection).toEqual(opencode);
      });
    });

    it("never goes back to a login this chain already used once a wait is due", async () => {
      const armed = await run(stamped, limitHit(false), onlyBackups());
      const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
      const moved = await run(armed.readModel, attempt, onlyBackups());
      const again = limitHit(true, "2026-01-01T00:00:08.000Z");
      const waiting = await run(moved.readModel, {
        ...again,
        session: { ...again.session, providerName: "codex", providerInstanceId: codex },
      });

      const due = fire(waiting.session!.lastErrorAt!, "2026-01-01T05:01:00.000Z");
      const { events } = await run(waiting.readModel, due, {
        ...pooled(40),
        backups: [original, backup],
        accounts: [{ instanceId: codex, capPercent: 40 }],
      });

      expect(events.map((event) => event.type)).toEqual(["thread.continue-at-reset-set"]);
    });

    it.each(["paused", "blocked"] as const)(
      "keeps a send with a %s goal on the chat's own provider",
      async (status) => {
        const withGoal = makeReadModel(typed(makeThread({ goal: goal(status) })));

        await expect(run(withGoal, send, withBackup())).rejects.toThrow("usage cap");
      },
    );

    it.each([
      { status: "paused", pendingSwitch: undefined },
      { status: "complete", pendingSwitch: "only" },
    ] as const)("answers a limit on a chat with a $status goal", async (scenario) => {
      const withGoal = makeReadModel(typed(makeThread({ goal: goal(scenario.status) })));

      const { session } = await run(withGoal, limitHit(false), withBackup());

      expect(session?.lastErrorUsageLimit?.pendingSwitch).toBe(scenario.pendingSwitch);
    });

    it("takes a wait whose reset passed while the caps still hold", async () => {
      const waiting = await run(existing, limitHit(true));

      const due = fire(waiting.session!.lastErrorAt!, "2026-01-01T05:01:00.000Z");
      const { events } = await run(waiting.readModel, due, withBackup());

      expect(startOf(events)).toMatchObject({
        modelSelection: backup,
        usageBinding: { handoff: true },
      });
    });

    it("gives the chat back its whole pick when the user cancels the move", async () => {
      const armed = await run(existing, limitHit(true), withBackup());
      const { lastErrorAt } = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
      const attempt = fire(lastErrorAt, "2026-01-01T00:00:05.000Z");
      const preparing = await run(armed.readModel, attempt, withBackup());

      const cancelled = await run(preparing.readModel, {
        type: "thread.continue-at-reset.set",
        commandId: CommandId.make("cancel-handoff"),
        threadId,
        enabled: false,
        lastErrorAt,
        createdAt: "2026-01-01T00:00:06.000Z",
      });

      expect(cancelled.readModel.threads[0]?.modelSelection).toEqual(original);
      expect(cancelled.readModel.threads[0]?.sentModels?.primary).toEqual(original);
    });

    describe("a move the backup has not taken up", () => {
      const stops = ["thread.turn.interrupt", "thread.session.stop"] as const;
      const stop = (type: (typeof stops)[number]) =>
        ({
          type,
          commandId: CommandId.make("stop-move"),
          threadId,
          createdAt: "2026-01-01T00:00:07.000Z",
        }) as const;
      const computerMove = (mode: "stop-now" | "when-done") =>
        ({
          type: "thread.move.queue",
          commandId: CommandId.make("move-computer"),
          threadId,
          requestId: ThreadMoveRequestId.make("move-computer"),
          target: { environmentId: EnvironmentId.make("laptop"), label: "Laptop" },
          agent: original,
          mode,
          requestedBy: { kind: "user" },
          createdAt: "2026-01-01T00:00:07.000Z",
        }) as const;
      const movedBySend = { ...send, createdAt: "2026-01-01T00:00:05.000Z" };
      const sendMoves = (thread: Partial<OrchestrationThread> = {}) =>
        run(makeReadModel(typed(makeThread(thread))), movedBySend, withBackup());
      const limitMoves = async () => {
        const armed = await run(existing, limitHit(true), withBackup());
        const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
        return run(armed.readModel, attempt, withBackup());
      };
      /** The backup's session is up. By default the message has not reached it. */
      const started = (
        { readModel }: { readonly readModel: OrchestrationReadModel },
        session: Partial<OrchestrationSession> = {},
        thread: Partial<OrchestrationThread> = {},
      ) => {
        const moved = readModel.threads[0]!;
        return makeReadModel({
          ...moved,
          ...thread,
          session: {
            ...moved.session!,
            providerName: "codex",
            providerInstanceId: codex,
            ...session,
          },
        });
      };
      const taken = {
        ...makeThread().latestTurn!,
        turnId: TurnId.make("turn-on-backup"),
        requestedAt: "2026-01-01T00:00:06.000Z",
      };

      it.each(stops)("ends on %s, after a send, and keeps the message to retry", async (type) => {
        const moved = started(await sendMoves({ queuedFollowUps: [waiting("next", original)] }));

        const { readModel } = await run(moved, stop(type));

        const thread = readModel.threads[0]!;
        expect([thread.modelSelection, thread.sentModels?.primary]).toEqual([original, original]);
        expect(queueOf(readModel)).toEqual([{ messageId: "next", modelSelection: original }]);
        expect(thread.agentRequests.chainEpoch).toBe(
          moved.threads[0]!.agentRequests.chainEpoch + 1,
        );
        expect(thread.messages.at(-1)?.notSent).toBeUndefined();
      });

      it("ends when the user stops it to move the chat to another computer", async () => {
        const moved = started(await sendMoves());

        const { readModel } = await run(moved, computerMove("stop-now"));

        expect(readModel.threads[0]?.modelSelection).toEqual(original);
      });

      it.each([
        {
          state: "is answering",
          session: { status: "running", activeTurnId: taken.turnId },
          thread: { latestTurn: taken },
        },
        {
          state: "has answered",
          session: { status: "ready" },
          thread: { latestTurn: taken },
        },
        {
          // The message carries the phone's time, and the turn this computer's.
          state: "has answered a phone whose clock runs ahead",
          session: { status: "ready" },
          thread: { latestTurn: { ...taken, requestedAt: "2026-01-01T00:00:04.000Z" } },
          reply: makeThread().messages[1]!,
        },
      ] as const)("is over once the backup $state, so Stop leaves the chat there", async (row) => {
        const sent = await sendMoves();
        const messages = [...sent.readModel.threads[0]!.messages, row.reply ?? []].flat();
        const answered = started(sent, row.session, { ...row.thread, messages });

        const { readModel } = await run(answered, stop("thread.turn.interrupt"));

        expect(readModel.threads[0]?.modelSelection).toEqual(backup);
      });

      const [asked, answer] = makeThread().messages;
      it.each<{
        readonly move: string;
        readonly sentAt?: string;
        readonly later?: OrchestrationThread["messages"];
      }>([
        {
          // The turn before it left no text to tell it by.
          move: "sent by a phone whose clock runs behind",
          sentAt: "2025-12-31T23:59:00.000Z",
        },
        {
          // A parent's request shows in the chat before its turn.
          move: "whose message came in while the first account was answering",
          later: [
            {
              ...answer!,
              id: MessageId.make("answer-to-the-message-before"),
              agentModels: { primary: { modelSelection: original, nameIndex: 1 } },
            },
          ],
        },
        {
          move: "followed by a cancelled request",
          later: [
            { ...asked!, id: MessageId.make("cancelled-request"), requestOutcome: "cancelled" },
          ],
        },
      ])("ends on Stop for a move $move", async ({ sentAt, later = [] }) => {
        const sent = await run(
          existing,
          { ...movedBySend, createdAt: sentAt ?? movedBySend.createdAt },
          withBackup(),
        );
        const messages = [...sent.readModel.threads[0]!.messages, ...later];

        const { readModel } = await run(
          started(sent, {}, { messages }),
          stop("thread.turn.interrupt"),
        );

        expect(readModel.threads[0]?.modelSelection).toEqual(original);
      });

      it("can go to the backup again when the message it gave back hits a limit", async () => {
        const stopped = await run(started(await sendMoves()), stop("thread.turn.interrupt"));

        const { session } = await run(
          stopped.readModel,
          limitHit(true, "2026-01-01T00:00:09.000Z"),
          withBackup(),
        );

        expect(session?.lastErrorUsageLimit).toMatchObject({ pendingSwitch: "orReset" });
      });

      const retry = { ...retryCommand, createdAt: "2026-01-01T00:00:08.000Z" };
      const refusedStart = {
        status: "ready",
        lastError: "This account is no longer eligible. Check Usage or choose another account.",
      } as const;
      /** The backup as Retry finds it, after `change`. */
      const changedBackup = (change: Partial<UsageRoutingSnapshot["providers"][number]>) => ({
        ...withBackup(),
        providers: withBackup().providers.map((provider) =>
          provider.instanceId === codex ? { ...provider, ...change } : provider,
        ),
      });
      const backupUsing = (usedPercent: number) =>
        changedBackup({
          accountUsage: {
            source: "codex-rate-limits",
            checkedAt: now,
            limits: [
              {
                secondary: {
                  windowDurationMins: 10_080,
                  usedPercent,
                  remainingPercent: 100 - usedPercent,
                  resetsAt: Date.parse(now) + 86_400_000,
                },
              },
            ],
          },
        });

      it("goes on when the user presses Retry", async () => {
        const failed = started(await sendMoves(), refusedStart);

        const { events } = await run(failed, retry, withBackup());

        expect(startOf(events)).toMatchObject({
          messageId: movedBySend.message.messageId,
          modelSelection: backup,
          usageBinding: { sourceInstanceId: primary, handoff: true },
        });
      });

      // Each row: what became of the backup before the message reached it.
      const lostBackups: ReadonlyArray<{
        readonly change: string;
        readonly snapshot: UsageRoutingState;
      }> = [
        { change: "is off the list", snapshot: { ...withBackup(), backups: [] } },
        {
          change: "bills per use",
          snapshot: changedBackup({ auth: { status: "authenticated", type: "apiKey" } }),
        },
        { change: "is out of usage", snapshot: backupUsing(100) },
        { change: "went with the whole setting", snapshot: null },
        { change: "can't be checked", snapshot: { blocked: null } },
      ];
      it.each(lostBackups)("refuses Retry once the backup $change", async ({ snapshot }) => {
        const failed = started(await sendMoves(), refusedStart);

        await expect(run(failed, retry, snapshot)).rejects.toThrow("backup");
      });

      it("asks for a fresh reading when Retry finds a capped backup's reading old", async () => {
        const failed = started(await sendMoves(), refusedStart);
        const asked: string[] = [];
        const snapshot = {
          ...aged(backupUsing(20)),
          accounts: [...withBackup().accounts, { instanceId: codex, capPercent: 90 }],
          onStaleUsage: Effect.sync(() => void asked.push("reading")),
        };

        const retried = run(failed, retry, snapshot);

        await expect(retried).rejects.toThrow("retry in a moment");
        expect(asked).toEqual(["reading"]);
      });

      it("is over once the backup took the message, so Retry stays there unchecked", async () => {
        const failed = started(
          await sendMoves(),
          { status: "error", lastError: "Overloaded" },
          { latestTurn: taken },
        );

        const { events } = await run(failed, retry, withBackup());

        expect(startOf(events)).toMatchObject({ messageId: movedBySend.message.messageId });
        expect(startOf(events)).not.toHaveProperty("usageBinding");
      });

      /** The backup opened a turn, then refused the prompt it was for. */
      const refusedPrompt = async () => {
        const failed = started(
          await sendMoves(),
          { status: "error", lastError: "OpenCode did not accept the message" },
          { latestTurn: { ...taken, state: "error" } },
        );
        const { readModel } = await run(failed, {
          type: "thread.session.set",
          commandId: CommandId.make("prompt-refused"),
          threadId,
          session: failed.threads[0]!.session!,
          refusedMove: { messageId: movedBySend.message.messageId, turnId: taken.turnId },
          keepCurrentSession: true,
          createdAt: "2026-01-01T00:00:07.000Z",
        });
        return readModel;
      };

      it("refuses Retry after a refused prompt once the backup is off the list", async () => {
        const failed = await refusedPrompt();

        await expect(run(failed, retry, { ...withBackup(), backups: [] })).rejects.toThrow(
          "backup",
        );
      });

      it("goes on with the move when the user retries a refused prompt", async () => {
        const failed = await refusedPrompt();

        const { events } = await run(failed, retry, withBackup());

        expect(startOf(events)).toMatchObject({
          modelSelection: backup,
          usageBinding: { sourceInstanceId: primary, handoff: true },
        });
      });

      /** The user's next message, picked for the account the chat left. */
      const next = {
        ...send,
        commandId: CommandId.make("send-next"),
        message: { ...send.message, messageId: MessageId.make("message-next") },
        modelSelection: original,
        createdAt: "2026-01-01T00:00:08.000Z",
      };

      it("checks a fresh pick against the original account after stopping an unused backup", async () => {
        const moved = started(await sendMoves());
        const stopped = await run(moved, stop("thread.session.stop"));
        // Stop calls off the move. The session settles separately.
        const ready = started(stopped, { status: "ready" });
        const { events } = await run(
          ready,
          {
            ...next,
            modelSelection: backup,
            handoffFrom: {
              instanceId: original.instanceId,
              turnId: stopped.readModel.threads[0]!.latestTurn?.turnId ?? null,
            },
          },
          { ...pooled(90), backups: [] },
        );

        expect(startOf(events)).toMatchObject({
          modelSelection: backup,
          usageBinding: { sourceInstanceId: codex },
        });
      });

      it("waits for a fresh reading for a message sent after the move failed", async () => {
        const failed = started(await sendMoves(), refusedStart);

        const sent = run(failed, next, aged(withBackup(50)));

        await expect(sent).rejects.toThrow("fresh usage reading");
      });

      /** The next message as the message box sends it once it shows the backup, with its defaults. */
      const nextOnBackup = {
        ...next,
        modelSelection: { ...backup, options: [{ id: "reasoningEffort", value: "medium" }] },
      };
      const effort = {
        id: "reasoningEffort",
        label: "Reasoning",
        type: "select" as const,
        options: [{ id: "medium", label: "Medium", isDefault: true }],
      };
      const model = withBackup().providers.at(-1)!.models[0]!;
      const backupWithEffort = changedBackup({
        models: [{ ...model, capabilities: { optionDescriptors: [effort] } }],
      });

      it("refuses a new message still set to the backup once it is off the list", async () => {
        const failed = started(await sendMoves(), refusedStart);

        await expect(run(failed, nextOnBackup, { ...withBackup(), backups: [] })).rejects.toThrow(
          "backup",
        );
      });

      it("goes on with a new message still set to the backup", async () => {
        const failed = started(await sendMoves(), refusedStart);

        const { events, readModel } = await run(failed, nextOnBackup, backupWithEffort);

        expect(startOf(events)).toMatchObject({
          messageId: next.message.messageId,
          modelSelection: nextOnBackup.modelSelection,
          usageBinding: { sourceInstanceId: primary, handoff: true },
        });
        expect(readModel.threads[0]?.messages.at(-1)?.agentModels?.primary).toMatchObject({
          automaticSwitchFrom: primary,
          automaticSwitchFromModel: original,
        });
      });

      it("goes on with new words after a picture its model no longer takes", async () => {
        const message = { ...movedBySend.message, attachments: [picture] };
        const moved = await run(existing, { ...movedBySend, message }, withBackup());

        const sent = await run(
          started(moved, refusedStart),
          { ...next, modelSelection: backup },
          wordsOnly,
        );

        expect(startOf(sent.events)).toMatchObject({ modelSelection: backup });
      });

      it.each([
        { pick: "another model there", session: refusedStart, thread: {}, model: "gpt-5.4" },
        {
          pick: "the backup once it has the chat",
          session: { status: "ready" } as const,
          thread: { latestTurn: taken },
          model: backup.model,
        },
        {
          // A goal binds the chat to its account without a message of its own.
          pick: "the backup after a goal ran on a third account",
          session: { status: "ready", providerInstanceId: alternate } as const,
          thread: { latestTurn: taken },
          model: backup.model,
        },
      ])("leaves $pick to the user", async (row) => {
        const chat = started(await sendMoves(), row.session, row.thread);
        const picked = { ...next, modelSelection: { ...backup, model: row.model } };

        const { events } = await run(chat, picked, { ...withBackup(), backups: [] });

        expect(startOf(events)).toMatchObject({ modelSelection: picked.modelSelection });
        expect(startOf(events)).not.toHaveProperty("usageBinding");
      });

      const { modelSelection: _pick, ...nextWithoutPick } = next;
      it.each([
        { sends: "Retry", command: retry },
        { sends: "a message with no pick of its own", command: nextWithoutPick },
      ])("checks the backup again for $sends after a goal ran elsewhere", async ({ command }) => {
        const chat = started(
          await sendMoves(),
          { status: "error", lastError: "Overloaded", providerInstanceId: alternate },
          { latestTurn: taken },
        );

        const sent = run(chat, command, { ...withBackup(), backups: [] });

        await expect(sent).rejects.toThrow("This backup can no longer take the message");
      });

      /** The backup's session coming up, as it does before a prompt goes out. */
      const backupUp = (session: OrchestrationSession) =>
        ({
          type: "thread.session.set",
          commandId: CommandId.make("backup-up"),
          threadId,
          session: { ...session, providerName: "codex", providerInstanceId: codex },
          createdAt: "2026-01-01T00:00:08.000Z",
        }) as const;

      it("checks the backup again for Retry when its start failed after a goal elsewhere", async () => {
        const elsewhere = started(
          await sendMoves(),
          { status: "error", lastError: "Overloaded", providerInstanceId: alternate },
          { latestTurn: taken },
        );
        const { readModel } = await run(elsewhere, backupUp(elsewhere.threads[0]!.session!));

        const retried = run(readModel, retry, { ...withBackup(), backups: [] });

        await expect(retried).rejects.toThrow("This backup can no longer take the message");
      });

      const pickedLater = {
        id: MessageId.make("picked-later"),
        agentModels: { primary: { modelSelection: backup, nameIndex: 1 } },
      };
      // Each row: the chat before the backup's session comes up, and the message whose move is
      // still unfinished then.
      it.each([
        {
          start: "for the message that moved the chat",
          session: { providerInstanceId: primary },
          thread: {},
          later: [],
          unfinished: send.message.messageId,
        },
        {
          start: "once the first account finished work of its own",
          session: { providerInstanceId: primary },
          thread: { latestTurn: taken },
          later: [],
          unfinished: send.message.messageId,
        },
        {
          start: "after a goal ran on a third account",
          session: { providerInstanceId: alternate },
          thread: { latestTurn: taken },
          later: [],
          unfinished: send.message.messageId,
        },
        {
          start: "for a later pick, never having been up",
          session: { providerInstanceId: primary },
          thread: {},
          later: [pickedLater],
          unfinished: send.message.messageId,
        },
        {
          start: "for a later pick, after a turn on the first account",
          session: { providerInstanceId: primary },
          thread: { latestTurn: taken },
          later: [pickedLater],
          unfinished: undefined,
        },
        {
          start: "again, once it has the chat",
          session: {},
          thread: { latestTurn: taken },
          later: [],
          unfinished: undefined,
        },
      ])("knows whether a move is unfinished when the backup starts $start", async (row) => {
        const chat = started(await sendMoves(), row.session, row.thread).threads[0]!;
        const later = row.later.map((message) => ({ ...chat.messages.at(-1)!, ...message }));
        const before = makeReadModel({ ...chat, messages: [...chat.messages, ...later] });

        const { readModel } = await run(before, backupUp(chat.session!));

        expect(unusedBackup(readModel.threads[0]!)?.message.id).toBe(row.unfinished);
      });

      it("leaves the chat's pick alone on Stop after a goal ran elsewhere", async () => {
        const chat = started(
          await sendMoves(),
          { status: "ready", providerInstanceId: alternate },
          { latestTurn: taken },
        );

        const { readModel } = await run(chat, stop("thread.turn.interrupt"));

        expect(readModel.threads[0]?.modelSelection).toEqual(backup);
      });

      /** An account that shares the backup's history and has room, while the backup is full. */
      const sister = { ...backup, instanceId: ProviderInstanceId.make("codex-sister") };
      const full = backupUsing(100);
      const withSister = {
        ...full,
        accounts: [...full.accounts, { instanceId: codex }, { instanceId: sister.instanceId }],
        providers: [
          ...full.providers,
          {
            ...withBackup().providers.at(-1)!,
            instanceId: sister.instanceId,
            auth: { status: "authenticated" as const, email: "sister@example.invalid" },
          },
        ],
      };
      const nextOnSister = { ...next, modelSelection: sister };

      it("starts afresh on an account the user picks that shares the backup's history", async () => {
        const failed = started(await sendMoves(), refusedStart);

        const { events } = await run(failed, nextOnSister, withSister);

        expect(startOf(events)).toMatchObject({ modelSelection: sister });
        // The backup's session holds nothing of the chat to share.
        expect(startOf(events)).not.toHaveProperty("requireSharedHistory");
      });

      it("starts afresh there again on Retry when that account couldn't start", async () => {
        const failed = started(await sendMoves(), refusedStart);
        const failedAgain = started(await run(failed, nextOnSister, withSister), refusedStart);

        const { events } = await run(failedAgain, retry, withSister);

        expect(startOf(events)).toMatchObject({ modelSelection: sister });
        expect(startOf(events)).not.toHaveProperty("requireSharedHistory");
      });

      /** A message the user leaves for later while the chat works. */
      const queuedOnBackup = {
        type: "thread.follow-up.submit",
        commandId: CommandId.make("queue-next"),
        threadId,
        turnId: taken.turnId,
        message: next.message,
        delivery: "queue",
        modelSelection: backup,
        createdAt: next.createdAt,
      } as const;
      const sendOvertaking = {
        type: "thread.follow-up.send-queued",
        commandId: CommandId.make("send-overtaking"),
        threadId,
        messageId: next.message.messageId,
        createdAt: "2026-01-01T00:00:09.000Z",
      } as const;

      it("keeps the pick the chat left for a message queued while the box shows the backup", async () => {
        const starting = started(await limitMoves());

        const { readModel } = await run(starting, nextOnBackup);

        expect(readModel.threads[0]?.queuedFollowUps).toMatchObject([
          { modelSelection: nextOnBackup.modelSelection, automaticSwitchFromModel: original },
        ]);
      });

      it.each([
        {
          message: "a scheduled run",
          change: { scheduledTaskId: ScheduledTaskId.make("nightly") },
        },
        {
          message: "a message for another of its models",
          change: { modelSelection: { ...backup, model: "gpt-5.5-mini" } },
        },
      ])("keeps the pick of $message that waits for the backup", async ({ change }) => {
        const starting = started(await limitMoves());

        const { readModel } = await run(starting, { ...queuedOnBackup, ...change });

        const [queued] = readModel.threads[0]?.queuedFollowUps ?? [];
        expect(queued).toMatchObject({ modelSelection: backup, ...change });
        expect(queued).not.toHaveProperty("automaticSwitchFromModel");
      });

      it("takes a message for the backup as the user's own pick after a goal ran elsewhere", async () => {
        const elsewhere = started(
          await sendMoves(),
          { status: "running", activeTurnId: taken.turnId, providerInstanceId: alternate },
          { latestTurn: taken, modelSelection: sibling },
        );

        const { readModel } = await run(elsewhere, queuedOnBackup);

        const [queued] = readModel.threads[0]?.queuedFollowUps ?? [];
        expect(queued?.modelSelection).toEqual(backup);
        expect(queued).not.toHaveProperty("automaticSwitchFromModel");
      });

      it("gives way to a message sent before the backup's turn starts", async () => {
        const behind = await run(started(await limitMoves()), next);

        const { events, readModel } = await run(behind.readModel, sendOvertaking, withBackup());

        expect(startOf(events)).toMatchObject({
          messageId: next.message.messageId,
          modelSelection: backup,
          usageBinding: { sourceInstanceId: primary, handoff: true },
        });
        expect(readModel.threads[0]?.messages.at(-1)?.agentModels?.primary).toMatchObject({
          automaticSwitchFromModel: original,
        });
      });

      const sibling = { ...original, instanceId: alternate };
      it.each([
        { other: "has room", snapshot: withBackup(50), goesTo: sibling },
        { other: "has an old reading", snapshot: aged(withBackup(50)), goesTo: backup },
        { other: "is still starting", snapshot: starting(withBackup(50)), goesTo: backup },
      ])("sends that message on when the provider's other account $other", async (row) => {
        const behind = await run(started(await limitMoves()), next);

        const { events, readModel } = await run(behind.readModel, sendOvertaking, row.snapshot);

        expect(startOf(events)).toMatchObject({ modelSelection: row.goesTo });
        expect(readModel.threads[0]?.modelSelection).toEqual(row.goesTo);
      });

      const guest = {
        id: ThreadParticipantId.make("11111111-2222-4333-8444-555555555555"),
        handle: "Fable 2",
        modelSelection: original,
        joinedAt: now,
        leftAt: null,
      };
      /** The moved chat once its backup answered and an added agent on the first account took over. */
      const guestTookOver = (
        moved: { readonly readModel: OrchestrationReadModel },
        session: Partial<OrchestrationSession>,
      ) => {
        const answer = {
          ...makeThread().messages[0]!,
          id: MessageId.make("answer"),
          role: "assistant" as const,
        };
        const guestSession = { providerInstanceId: primary, participantId: guest.id, ...session };
        return started(moved, guestSession, {
          latestTurn: taken,
          participants: [guest],
          messages: [...moved.readModel.threads[0]!.messages, answer],
        });
      };

      const addAgent = {
        type: "thread.participant.add",
        commandId: CommandId.make("add-agent"),
        threadId,
        participant: { id: guest.id, handle: guest.handle, modelSelection: original },
        createdAt: "2026-01-01T00:00:08.000Z",
      } as const;
      const onThird = { ...original, instanceId: alternate };

      // Each row: what the chat did after the move, and the account it is on once an agent joins.
      it.each([
        {
          chat: "the move failed",
          session: refusedStart,
          thread: {},
          staysOn: original,
        },
        {
          chat: "a goal ran on a third account",
          session: { status: "ready", providerInstanceId: alternate } as const,
          thread: { latestTurn: taken, modelSelection: onThird },
          staysOn: onThird,
        },
        {
          chat: "the backup answered",
          session: { status: "ready" } as const,
          thread: { latestTurn: taken },
          staysOn: backup,
        },
      ])("puts the chat on the right account for a room after $chat", async (row) => {
        const chat = started(await sendMoves(), row.session, row.thread);

        const { readModel } = await run(chat, addAgent);

        const thread = readModel.threads[0]!;
        expect(thread.participants).toHaveLength(1);
        expect([thread.modelSelection, thread.sentModels?.primary]).toEqual([
          row.staysOn,
          row.staysOn,
        ]);
      });

      it("adds no agent while the backup starts", async () => {
        const starts = started(await sendMoves());

        await expect(run(starts, addAgent)).rejects.toThrow("Wait for it to start, or press Stop");
      });

      const setGoal = {
        type: "thread.goal.set",
        commandId: CommandId.make("set-goal"),
        threadId,
        objective: "Finish the tests",
        status: "active",
        createdAt: "2026-01-01T00:00:08.000Z",
      } as const;

      it("checks the backup again for a new goal after a failed move", async () => {
        const failed = started(await sendMoves(), refusedStart);

        const goalSet = run(failed, setGoal, { ...withBackup(), backups: [] });

        await expect(goalSet).rejects.toThrow("This backup can no longer take the message");
      });

      const refusedGoal = async () =>
        started(await sendMoves(), refusedStart, { goal: goal("paused") });

      it.each([
        { chat: "is still set to the backup", modelSelection: backup },
        { chat: "is set to another account by then", modelSelection: original },
      ])("checks the backup again when a goal it holds resumes and the chat $chat", async (row) => {
        const { objective: _, ...resumeGoal } = setGoal;
        const chat = started(
          await sendMoves(),
          { ...refusedStart, providerInstanceId: codex },
          { goal: goal("paused"), modelSelection: row.modelSelection },
        );

        const resumed = run(chat, resumeGoal, { ...withBackup(), backups: [] });

        await expect(resumed).rejects.toThrow("This backup can no longer take the message");
      });

      // Each row: the goal once the wait it was paused for ends.
      it.each([
        {
          outcome: "resumes a goal after a wait while its backup is listed",
          snapshot: withBackup(),
          waitPause: "resuming",
          asked: ["thread.goal-state-set", "thread.goal-set-requested"],
        },
        {
          outcome: "leaves a goal paused after a wait once its backup is off the list",
          snapshot: { ...withBackup(), backups: [] },
          waitPause: undefined,
          asked: ["thread.goal-state-set"],
        },
      ])("$outcome", async ({ snapshot, waitPause, asked }) => {
        const waited = started(await sendMoves(), refusedStart, {
          goal: { ...goal("paused")!, waitPause: "paused" },
        });

        const { events, readModel } = await run(
          waited,
          {
            type: "thread.goal.wait.sync",
            commandId: CommandId.make("wait-ends"),
            threadId,
            scheduleAnswerWaiting: false,
            createdAt: "2026-01-01T00:00:09.000Z",
          },
          snapshot,
        );

        expect(events.map(({ type }) => type)).toEqual(asked);
        expect(readModel.threads[0]?.goal?.waitPause).toBe(waitPause);
      });

      it("edits a paused goal without the backup", async () => {
        const { status: _, ...editGoal } = setGoal;

        const { events } = await run(await refusedGoal(), editGoal, {
          ...withBackup(),
          backups: [],
        });

        expect(events.at(-1)).toMatchObject({ type: "thread.goal-set-requested" });
      });

      // Each row: a goal the check of an unfinished move has no say in.
      it.each([
        {
          goalOn: "a backup that still has room",
          thread: {},
          snapshot: withBackup(),
        },
        {
          goalOn: "an account picked since the move",
          thread: { modelSelection: onThird },
          snapshot: { ...withBackup(), backups: [] },
        },
        {
          goalOn: "a backup that took the chat",
          thread: { latestTurn: taken },
          snapshot: { ...withBackup(), backups: [] },
        },
      ])("sets a goal on $goalOn", async ({ thread, snapshot }) => {
        const chat = started(await sendMoves(), refusedStart, thread);

        const { events } = await run(chat, setGoal, snapshot);

        expect(events.at(-1)).toMatchObject({ type: "thread.goal-set-requested" });
      });

      it("leaves the chat on the backup on Stop while an added agent starts", async () => {
        const chat = guestTookOver(await sendMoves(), { status: "starting" });

        const { readModel } = await run(chat, stop("thread.turn.interrupt"));

        expect(readModel.threads[0]?.modelSelection).toEqual(backup);
      });

      describe("with a message waiting", () => {
        const sendWaiting = { ...sendOvertaking, messageId: MessageId.make("waiting") };
        const moveTakes = (picked: ModelSelection) =>
          sendMoves({ queuedFollowUps: [waiting("waiting", picked)] });
        const onSibling = {
          status: "ready",
          providerInstanceId: alternate,
          lastError: null,
        } as const;

        const onBackup = async () =>
          started(await moveTakes(original), { status: "ready" }, { latestTurn: taken });

        // Each row: what the chat did after the move took the message along and failed.
        it.each([
          {
            chat: "went on with a message to another account",
            after: async () => {
              const failed = started(await moveTakes(original), refusedStart);
              const sent = await run(failed, { ...next, modelSelection: sibling }, withBackup(50));
              return started(sent, onSibling, { latestTurn: taken });
            },
            goesTo: sibling,
          },
          {
            chat: "ran a goal on another account",
            after: async () => started(await moveTakes(original), onSibling, { latestTurn: taken }),
            goesTo: sibling,
          },
          {
            chat: "is between turns of a goal on another account",
            after: async () =>
              started(await moveTakes(original), onSibling, {
                latestTurn: taken,
                goal: goal("active"),
              }),
            goesTo: original,
          },
        ])("sends it from the user's own pick once the chat $chat", async ({ after, goesTo }) => {
          const { events } = await run(await after(), sendWaiting, withBackup(50));

          expect(startOf(events)).toMatchObject({ modelSelection: goesTo });
        });

        it.each([
          { chat: "is on the backup", after: onBackup, snapshot: withBackup(50), goesTo: backup },
          {
            chat: "is on the backup, while an added agent holds the session",
            after: async () =>
              guestTookOver(await moveTakes(original), { status: "ready", lastError: null }),
            snapshot: withBackup(50),
            goesTo: backup,
          },
          {
            chat: "went on to another account with the backup's history",
            after: async () => {
              const sent = await run(await onBackup(), nextOnSister, withSister);
              const session = { status: "ready", providerInstanceId: sister.instanceId } as const;
              return started(sent, session, {
                latestTurn: { ...taken, turnId: TurnId.make("turn-on-sister") },
              });
            },
            snapshot: withSister,
            goesTo: sister,
          },
        ])("keeps it with the chat that $chat", async ({ after, snapshot, goesTo }) => {
          const { events } = await run(await after(), sendWaiting, snapshot);

          expect(startOf(events)).toMatchObject({ modelSelection: goesTo });
        });

        it("doesn't take the backup's Fast Mode along to another account", async () => {
          const chat = (await onBackup()).threads[0]!;
          const fastMode = { id: "fastMode", value: true };
          const effort = { id: "effort", value: "high" };
          const queued = chat.queuedFollowUps!.map((entry) => ({
            ...entry,
            modelSelection: { ...backup, options: [effort, fastMode] },
          }));
          const onSister = started(
            { readModel: makeReadModel({ ...chat, queuedFollowUps: queued }) },
            { status: "ready", providerInstanceId: sister.instanceId },
            { latestTurn: { ...taken, turnId: TurnId.make("turn-on-sister") } },
          );
          const driver = ProviderDriverKind.make("claudeAgent");
          const capabilities = {
            optionDescriptors: [
              {
                id: "effort",
                label: "Effort",
                type: "select" as const,
                options: [{ id: "high", label: "High" }],
              },
              { id: "fastMode", label: "Fast Mode", type: "boolean" as const },
            ],
          };
          const providers = withSister.providers.map((login) => ({
            ...login,
            driver,
            models: login.models.map((model) => ({ ...model, capabilities })),
          }));

          const { events } = await run(onSister, sendWaiting, { ...withSister, providers });

          expect(startOf(events)).toHaveProperty("modelSelection", {
            ...sister,
            options: [effort],
          });
        });

        it("checks the backup before it goes on with the failed move", async () => {
          const failed = started(await moveTakes(original), refusedStart);

          const sent = run(failed, sendWaiting, { ...withBackup(), backups: [] });

          await expect(sent).rejects.toThrow("This backup can no longer take the message");
        });

        it("gives it back the user's whole pick when an added agent ends the move", async () => {
          const picked = { ...sibling, model: "claude-haiku-4-5" };
          const failed = started(await moveTakes(picked), refusedStart);

          const { readModel } = await run(failed, addAgent);

          expect(queueOf(readModel)).toEqual([{ messageId: "waiting", modelSelection: picked }]);
        });

        it("leaves it on the backup when the user picked that by hand", async () => {
          const chat = started(await moveTakes(backup), onSibling, { latestTurn: taken });

          const { events } = await run(chat, sendWaiting, { ...withBackup(), backups: [] });

          expect(startOf(events)).toMatchObject({ modelSelection: backup });
          expect(startOf(events)).not.toHaveProperty("usageBinding");
        });

        it("sends it now under the user's own pick while another account answers", async () => {
          const chat = started(
            await moveTakes(original),
            { ...onSibling, status: "running", activeTurnId: taken.turnId },
            { latestTurn: taken },
          );

          const { events } = await run(chat, { ...sendWaiting, type: "thread.follow-up.send-now" });

          expect(events.at(-1)).toMatchObject({
            type: "thread.follow-up-submitted",
            payload: { modelSelection: original },
          });
        });

        it("keeps the user's own pick when it is sent now into the backup's turn", async () => {
          const chat = started(
            await moveTakes(original),
            { status: "running", activeTurnId: taken.turnId },
            { latestTurn: taken },
          );

          const { events } = await run(chat, { ...sendWaiting, type: "thread.follow-up.send-now" });

          expect(events.at(-1)).toMatchObject({
            type: "thread.follow-up-submitted",
            payload: { modelSelection: backup, automaticSwitchFromModel: original },
          });
        });

        it.each([
          { account: "the chat's account", picked: { ...original, model: "claude-haiku-4-5" } },
          {
            account: "another account of its provider",
            picked: { ...sibling, model: "claude-haiku-4-5" },
          },
          { account: "the backup, picked by hand", picked: backup },
        ])("gives it back the user's whole pick on Stop, when that is $account", async (row) => {
          const moved = started(await moveTakes(row.picked));

          const { readModel } = await run(moved, stop("thread.turn.interrupt"));

          expect(queueOf(readModel)).toEqual([
            { messageId: "waiting", modelSelection: row.picked },
          ]);
        });
      });

      const report = {
        ...nextWithoutPick,
        modelSelection: backup,
        fromThread: {
          threadId: ThreadId.make("child"),
          requestId: ChildRequestId.make("request"),
          kind: "report" as const,
        },
      };
      const outside = {
        ...nextWithoutPick,
        fromOutside: {
          connectionId: OutsideAgentConnectionId.make("connection"),
          name: "Outside agent",
          access: "work" as const,
          maxRuntimeMode: "full-access" as const,
        },
      };
      const agentMessages = [
        { sender: "a child thread", command: report },
        { sender: "an agent outside Threadlines", command: outside },
      ];
      /** The failed move's chat, once another thread's report was recorded there. */
      const reportedTo = async () => {
        const moved = await sendMoves();
        const recorded = {
          ...makeThread().messages[0]!,
          id: report.message.messageId,
          fromThread: report.fromThread,
          agentModels: { primary: { modelSelection: backup, nameIndex: 1 } },
        };
        const messages = [...moved.readModel.threads[0]!.messages, recorded];
        return started(moved, refusedStart, { messages });
      };

      it.each(agentMessages)(
        "checks the backup before a message from $sender goes there",
        async ({ command }) => {
          const failed = started(await sendMoves(), refusedStart);

          const sent = run(failed, command, { ...withBackup(), backups: [] });

          await expect(sent).rejects.toMatchObject({ refusal: "usage_routing" });
        },
      );

      it.each(agentMessages)("goes on with a message from $sender", async ({ command }) => {
        const failed = started(await sendMoves(), refusedStart);

        const { events } = await run(failed, command, withBackup());

        expect(startOf(events)).toMatchObject({
          modelSelection: backup,
          usageBinding: { sourceInstanceId: primary, handoff: true },
        });
      });

      it("checks the backup for a report while a move to another computer waits", async () => {
        const reported = waiting("report", backup, {
          fromThread: { ...report.fromThread, deliveryEpoch: 0, neverMade: true },
        });
        const failed = started(await sendMoves(), refusedStart);
        const leaving = await run(failed, computerMove("when-done"), withBackup());
        const withReport = makeReadModel({
          ...leaving.readModel.threads[0]!,
          queuedFollowUps: [reported],
        });
        const goesOut = { ...sendOvertaking, messageId: reported.messageId };

        const sent = run(withReport, goesOut, { ...withBackup(), backups: [] });

        await expect(sent).rejects.toMatchObject({ refusal: "usage_routing" });
      });

      it("gives the chat back its account when a scheduled run starts after the move failed", async () => {
        const moved = await sendMoves({ queuedFollowUps: [waiting("next", original)] });
        const failed = started(moved, refusedStart);
        const nightly = {
          ...nextWithoutPick,
          modelSelection: sibling,
          scheduledTaskId: ScheduledTaskId.make("nightly"),
        };

        const { readModel } = await run(failed, nightly, withBackup());

        const thread = readModel.threads[0]!;
        expect([thread.modelSelection, thread.sentModels?.primary]).toEqual([original, sibling]);
        expect(queueOf(readModel)).toEqual([{ messageId: "next", modelSelection: original }]);
      });

      it("gives the chat back its account when a waiting message goes out on another one", async () => {
        const moved = await sendMoves({ queuedFollowUps: [waiting("own-pick", opencode)] });
        const failed = started(moved, refusedStart);
        const sendNow = { ...sendOvertaking, messageId: MessageId.make("own-pick") };

        const { readModel } = await run(failed, sendNow, withBackup());

        const thread = readModel.threads[0]!;
        expect([thread.modelSelection, thread.sentModels?.primary]).toEqual([original, opencode]);
      });

      it.each([
        { fast: "the account it left", left: true, onBackup: false },
        { fast: "the backup", left: false, onBackup: true },
      ])(
        "gives the chat back its account without Fast Mode, when $fast had it on",
        async ({ left, onBackup }) => {
          const withFast = (selection: ModelSelection, value: boolean) => ({
            ...selection,
            options: [{ id: "fastMode", value }],
          });
          const failed = started(await sendMoves(), refusedStart, {
            modelSelection: withFast(backup, onBackup),
            queuedFollowUps: [waiting("own-pick", withFast(opencode, false))],
          });
          const thread = failed.threads[0]!;
          const chat = makeReadModel({
            ...thread,
            messages: thread.messages.map((message) => {
              const primaryStamp = message.agentModels?.primary;
              return primaryStamp?.automaticSwitchFromModel === undefined
                ? message
                : {
                    ...message,
                    agentModels: {
                      primary: {
                        ...primaryStamp,
                        automaticSwitchFromModel: withFast(original, left),
                      },
                    },
                  };
            }),
          });
          const sendNow = { ...sendOvertaking, messageId: MessageId.make("own-pick") };

          const { readModel } = await run(chat, sendNow, withBackup());

          expect(readModel.threads[0]?.modelSelection).toEqual(withFast(original, false));
        },
      );

      it("sends a message that waited for the backup only once when it goes elsewhere", async () => {
        const moved = await sendMoves({ queuedFollowUps: [waiting("next", original)] });
        // A goal ran on a third account, so the message goes back to its own pick.
        const chat = started(
          moved,
          { status: "ready", providerInstanceId: alternate, lastError: null },
          { latestTurn: taken, modelSelection: sibling },
        );
        const sendNow = { ...sendOvertaking, messageId: MessageId.make("next") };

        const { events, readModel } = await run(chat, sendNow, withBackup(50));

        expect(startOf(events)).toMatchObject({ modelSelection: sibling });
        expect(queueOf(readModel)).toEqual([]);
      });

      it("leaves a message picked for the backup by hand after a goal ran elsewhere", async () => {
        const queuedFollowUps = [waiting("own-pick", opencode), waiting("by-hand", backup)];
        const chat = started(
          await sendMoves(),
          { status: "ready", providerInstanceId: alternate, lastError: null },
          { latestTurn: taken, modelSelection: sibling, queuedFollowUps },
        );
        const sendNow = { ...sendOvertaking, messageId: MessageId.make("own-pick") };

        const { readModel } = await run(chat, sendNow, withBackup());

        expect(queueOf(readModel)).toEqual([{ messageId: "by-hand", modelSelection: backup }]);
      });

      it("gives the chat back its account when a revert removes the message that moved it", async () => {
        const failed = started(
          await sendMoves({ queuedFollowUps: [waiting("next", original)] }),
          refusedStart,
        );

        const { readModel } = await run(failed, {
          type: "thread.revert.complete",
          commandId: CommandId.make("reverted"),
          threadId,
          turnCount: 1,
          createdAt: "2026-01-01T00:00:09.000Z",
        });

        const thread = readModel.threads[0]!;
        expect([thread.modelSelection, thread.sentModels?.primary]).toEqual([original, original]);
        expect(queueOf(readModel)).toEqual([{ messageId: "next", modelSelection: original }]);
      });

      it("checks the backup again on Retry when a report couldn't start there either", async () => {
        const failed = started(await run(await reportedTo(), report, withBackup()), refusedStart);

        const retried = run(failed, retry, { ...withBackup(), backups: [] });

        await expect(retried).rejects.toThrow("This backup can no longer take the message");
      });

      it("checks the backup after an outside agent's message couldn't start there", async () => {
        const failed = started(await sendMoves(), refusedStart);
        const failedAgain = started(await run(failed, outside, withBackup()), refusedStart);
        const chat = failedAgain.threads[0]!;
        const unsent = makeReadModel({
          ...chat,
          messages: chat.messages.map((message) =>
            message === chat.messages.at(-1) ? { ...message, notSent: true } : message,
          ),
        });
        const toBackup = { ...next, modelSelection: backup };

        const sent = run(unsent, toBackup, { ...withBackup(), backups: [] });

        await expect(sent).rejects.toThrow("This backup can no longer take the message");
      });

      it("keeps an outside agent's message on the account a goal took the chat to", async () => {
        const chat = started(
          await sendMoves(),
          { status: "ready", providerInstanceId: alternate, lastError: null },
          { latestTurn: taken, modelSelection: sibling },
        );

        const { events, readModel } = await run(chat, outside, withBackup(50));

        expect(startOf(events)).not.toHaveProperty("usageBinding");
        expect(readModel.threads[0]?.modelSelection).toEqual(sibling);
      });

      it("retries a parent's later request without the older move's check", async () => {
        const moved = await sendMoves();
        const request = {
          ...makeThread().messages[0]!,
          id: MessageId.make("request"),
          fromThread: { ...report.fromThread, kind: "request" as const },
          agentModels: { primary: { modelSelection: backup, nameIndex: 1 } },
        };
        const messages = [...moved.readModel.threads[0]!.messages, request];
        const failed = started(
          moved,
          { status: "error", lastError: "Overloaded", providerInstanceId: sister.instanceId },
          { latestTurn: taken, messages },
        );

        const { events } = await run(failed, retry, { ...withBackup(), backups: [] });

        expect(startOf(events)).toMatchObject({ messageId: "request" });
      });

      it("ends on Stop while a report starts the backup", async () => {
        const starts = started(await run(await reportedTo(), report, withBackup()));

        const { readModel } = await run(starts, stop("thread.turn.interrupt"));

        expect(readModel.threads[0]?.modelSelection).toEqual(original);
      });

      const third = { ...original, instanceId: ProviderInstanceId.make("third") };
      const fourth = { ...original, instanceId: ProviderInstanceId.make("fourth") };
      /** Two more included logins, which share their history only with each other. */
      const withOthers = (
        thirdUsed: number,
        fourthUsed: number,
        change: Partial<UsageRoutingSnapshot> = {},
      ): UsageRoutingSnapshot => {
        const snapshot = { ...withBackup(), ...change };
        const login = ({ instanceId }: ModelSelection, used: number) => ({
          ...routing(used).providers[1]!,
          instanceId,
          continuation: { groupKey: "others" },
          auth: { status: "authenticated" as const, email: instanceId + "@example.invalid" },
        });
        return {
          ...snapshot,
          accounts: [
            ...snapshot.accounts,
            { instanceId: third.instanceId },
            { instanceId: fourth.instanceId },
          ],
          providers: [...snapshot.providers, login(third, thirdUsed), login(fourth, fourthUsed)],
        };
      };
      /** A chat on the backup, which is full, with a message an earlier move took along. */
      const carried = waiting("waiting", backup, { automaticSwitchFromModel: original });
      const onFullBackup = makeReadModel(
        typed(
          makeThread({
            modelSelection: backup,
            sentModels: { primary: backup },
            queuedFollowUps: [carried],
          }),
        ),
      );
      const thirdNext = withOthers(10, 100, {
        ...full,
        accounts: [...full.accounts, { instanceId: codex }],
        backups: [backup, third],
      });

      it("keeps the user's own pick for a waiting message through a second backup", async () => {
        const { readModel } = await run(onFullBackup, movedBySend, thirdNext);

        expect(readModel.threads[0]?.queuedFollowUps).toEqual([
          { ...carried, modelSelection: third },
        ]);
      });

      it("gives that message back the user's own pick when the user stops the second move", async () => {
        const moved = await run(onFullBackup, movedBySend, thirdNext);

        const { readModel } = await run(
          started(moved, { providerInstanceId: third.instanceId }),
          stop("thread.turn.interrupt"),
        );

        expect(readModel.threads[0]?.queuedFollowUps).toEqual([waiting("waiting", original)]);
      });

      const nextOnThird = { ...next, modelSelection: third };

      it.each([
        { backupIs: "is up", session: {} },
        {
          backupIs: "couldn't start",
          session: { providerName: "claudeAgent", providerInstanceId: primary },
        },
      ])(
        "keeps a message for an unrelated account waiting for room when the backup $backupIs",
        async ({ session }) => {
          const behind = await run(started(await limitMoves(), session), nextOnThird);

          const sent = run(behind.readModel, sendOvertaking, withOthers(100, 10));

          await expect(sent).rejects.toMatchObject({ refusal: "usage_routing" });
        },
      );

      it("sends that message on once its account has room, with no backup listed any more", async () => {
        const behind = await run(started(await limitMoves()), nextOnThird);
        const pool = [...withBackup().accounts, { instanceId: codex }];
        const snapshot = withOthers(10, 100, { accounts: pool, backups: [] });

        const { events } = await run(behind.readModel, sendOvertaking, snapshot);

        expect(startOf(events)).toMatchObject({ modelSelection: third });
      });

      it("gives the chat that message's pick, though calling the move off had undone it", async () => {
        const behind = await run(started(await limitMoves()), nextOnThird);
        const calledOff = await run(behind.readModel, {
          type: "thread.continue-at-reset.skip",
          commandId: CommandId.make("call-off-move"),
          threadId,
          messageId: MessageId.make("message-continue-2026-01-01T00:00:05.000Z"),
          createdAt: "2026-01-01T00:00:08.500Z",
        });

        const { readModel } = await run(calledOff.readModel, sendOvertaking, withOthers(10, 100));

        expect(readModel.threads[0]?.modelSelection).toEqual(third);
      });

      const cancel = {
        type: "thread.continue-at-reset.set",
        commandId: CommandId.make("cancel-move"),
        threadId,
        enabled: false,
        lastErrorAt: "2026-01-01T00:00:04.000Z",
        createdAt: "2026-01-01T00:00:07.000Z",
      } as const;
      const roomAgain = { ...withBackup(), accounts: routing(10).accounts };
      it.each([
        {
          after: "Stop, with no room left",
          end: stop("thread.turn.interrupt"),
          snapshot: withBackup(),
          goesTo: backup,
        },
        {
          after: "Stop, once the account it left has room",
          end: stop("thread.turn.interrupt"),
          snapshot: roomAgain,
          goesTo: original,
        },
        {
          after: "Cancel, once the account it left has room",
          end: cancel,
          snapshot: roomAgain,
          goesTo: original,
        },
      ])("sends the next message where it can go after $after", async (row) => {
        const ended = await run(started(await limitMoves()), row.end);
        const settled = started(ended, { status: "ready" });
        // Without a pick of its own, the message follows the chat's.
        const { modelSelection: _pick, ...unpicked } = next;

        const { events } = await run(settled, unpicked, row.snapshot);

        expect(startOf(events)).toMatchObject({ modelSelection: row.goesTo });
      });
    });

    it("never waits to reopen the conversation a failed move may have closed", async () => {
      const armed = await run(existing, limitHit(true), withBackup());
      const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
      const preparing = await run(armed.readModel, attempt, withBackup());

      const refusal = refuseSwitch(threadId, attempt.messageId);

      await expect(run(preparing.readModel, refusal)).rejects.toThrow("cannot return");
    });

    it.each([
      { when: "before", at: "2026-01-01T00:00:15.000Z" },
      { when: "after", at: "2026-01-01T06:00:00.000Z" },
    ])("tries the backup again after a restart $when the old reset", async ({ at }) => {
      const armed = await run(existing, limitHit(true), withBackup());
      const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
      const preparing = await run(armed.readModel, attempt, withBackup());
      // The new provider was already bound, so the old conversation is closed.
      const bound = makeReadModel({
        ...preparing.readModel.threads[0]!,
        session: { ...preparing.session!, providerInstanceId: codex },
      });
      const { restoreReset, ...skip } = refuseSwitch(threadId, attempt.messageId);
      const rearmed = await run(bound, {
        ...skip,
        createdAt: at,
        restoreReset: { ...restoreReset, rearmSwitch: "only" },
      });

      const again = fire(rearmed.session!.lastErrorAt!, "2026-01-01T06:00:05.000Z");
      const { events } = await run(rearmed.readModel, again, withBackup());

      expect(rearmed.readModel.threads[0]?.modelSelection).toEqual(original);
      expect(startOf(events)).toMatchObject({
        modelSelection: backup,
        usageBinding: { sourceInstanceId: primary, handoff: true },
      });
    });

    it.each<{ readonly backups: string; readonly atReset: UsageRoutingState }>([
      {
        backups: "are still listed",
        atReset: { ...withBackup(), accounts: routing().accounts },
      },
      { backups: "went with the whole setting", atReset: null },
    ])(
      "continues at the reset after a restart cut off a move no backup could finish, when backups $backups",
      async ({ atReset }) => {
        const armed = await run(existing, limitHit(true), withBackup());
        const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
        const preparing = await run(armed.readModel, attempt, withBackup());
        const bound = makeReadModel({
          ...preparing.readModel.threads[0]!,
          session: { ...preparing.session!, providerInstanceId: codex },
        });
        const { restoreReset, ...skip } = refuseSwitch(threadId, attempt.messageId);
        const rearmed = await run(bound, {
          ...skip,
          restoreReset: { ...restoreReset, rearmSwitch: "only" },
        });
        const lastErrorAt = rearmed.session!.lastErrorAt!;
        const noRoom = { ...withBackup(), backups: [] };
        const ended = await run(
          rearmed.readModel,
          fire(lastErrorAt, "2026-01-01T00:00:20.000Z"),
          noRoom,
        );
        const waiting = await run(
          ended.readModel,
          {
            type: "thread.continue-at-reset.set",
            commandId: CommandId.make("wait-for-reset"),
            threadId,
            lastErrorAt,
            enabled: true,
            createdAt: "2026-01-01T00:00:25.000Z",
          },
          noRoom,
        );

        const due = fire(lastErrorAt, "2026-01-01T07:00:00.000Z");
        const { events } = await run(waiting.readModel, due, atReset);

        expect(startOf(events)).toMatchObject({ modelSelection: original });
        // The backup's session holds nothing of the chat, so this starts from a recap.
        expect(startOf(events)).not.toHaveProperty("requireSharedHistory");
      },
    );

    it("leaves a chat with background work where it is", async () => {
      const working = makeReadModel(
        makeThread({ session: { ...failedSession, awaitedBackgroundTaskCount: 1 } }),
      );

      await expect(run(working, send, withBackup())).rejects.toThrow("cannot change accounts yet");
    });

    it("never takes a Retry the user pressed", async () => {
      const failed = makeReadModel(makeThread());
      const retry = {
        type: "thread.turn.retry",
        commandId: CommandId.make("retry-at-cap"),
        threadId,
        createdAt: now,
      } as const;

      await expect(run(failed, retry, withBackup())).rejects.toThrow("usage cap");
    });

    it("leaves a scheduled run on its own account", async () => {
      const { events } = await run(
        existing,
        { ...send, scheduledTaskId: ScheduledTaskId.make("nightly") },
        withBackup(),
      );

      expect(startOf(events)).not.toHaveProperty("usageBinding");
    });
  });

  describe("a pick on another provider", () => {
    const pick = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
    const onClaude = makeReadModel(makeThread({ session: failedSession }));
    const startOf = (events: Awaited<ReturnType<typeof run>>["events"]) =>
      events.find((event) => event.type === "thread.turn-start-requested")?.payload;

    it("goes to exactly that account, as the user's own handoff", async () => {
      const { events } = await run(onClaude, { ...send, modelSelection: pick }, pooled(90));

      const start = events.find((event) => event.type === "thread.turn-start-requested")?.payload;
      expect(start).toMatchObject({
        modelSelection: pick,
        usageBinding: { sourceInstanceId: pick.instanceId },
      });
      expect(start).not.toHaveProperty("requireSharedHistory");
      expect(start).not.toHaveProperty("usageBinding.handoff");
    });

    it.each(["thread.turn.retry", "thread.turn.resend"] as const)(
      "goes to the same account on %s after a move there failed to start",
      async (type) => {
        // The session keeps its old login until the new provider has started.
        const failed = makeReadModel(
          makeThread({ session: failedSession, sentModels: { primary: pick } }),
        );
        const again = { ...retryCommand, type, messageId: MessageId.make("message-user-2") };

        const { events } = await run(failed, again, pooled(90));

        expect(
          events.find((event) => event.type === "thread.turn-start-requested")?.payload,
        ).toMatchObject({ modelSelection: pick });
      },
    );

    it("refuses a draft selection alone when no backup is listed", async () => {
      const unlisted = { ...pooled(90), backups: [] };

      const sent = run(onClaude, { ...send, modelSelection: pick }, unlisted);

      await expect(sent).rejects.toThrow(/same history.*pick the new provider again/);
    });

    const handoffFrom = { instanceId: primary, turnId: TurnId.make("turn-failed") };
    const picked = { ...send, modelSelection: pick, handoffFrom };

    // A second Codex account would win the normal weekly reset comparison.
    const withoutBackups = (capPercent: number): UsageRoutingSnapshot => {
      const snapshot = pooled(capPercent);
      const other = ProviderInstanceId.make("earlier");
      const codex = snapshot.providers.at(-1)!;
      return {
        ...snapshot,
        backups: [],
        accounts: [...snapshot.accounts, { instanceId: other }],
        providers: [
          ...snapshot.providers,
          {
            ...codex,
            instanceId: other,
            auth: { status: "authenticated", email: "earlier@example.invalid" },
            accountUsage: {
              ...codex.accountUsage!,
              limits: [
                {
                  secondary: {
                    ...codex.accountUsage!.limits[0]!.secondary!,
                    resetsAt: snapshot.nowMs + 86_400_000,
                  },
                },
              ],
            },
          },
        ],
      };
    };

    // Keep the target enrolled while the current login sits outside automatic switching.
    const fromOutsidePool = (snapshot: UsageRoutingSnapshot): UsageRoutingSnapshot => ({
      ...snapshot,
      backups: [],
      accounts: snapshot.accounts.filter(({ instanceId }) => instanceId !== primary),
    });
    const earlierReset = withoutBackups(90);
    const busy = makeReadModel(
      makeThread({ session: { ...failedSession, awaitedBackgroundTaskCount: 1 } }),
    );
    const stale = { ...picked, handoffFrom: { ...handoffFrom, turnId: null } };

    it("honors a direct provider pick with automatic backups off", async () => {
      const { events, readModel } = await run(onClaude, picked, earlierReset);

      const start = startOf(events);
      expect(start).toMatchObject({
        modelSelection: pick,
        usageBinding: { sourceInstanceId: pick.instanceId, manualHandoffFrom: primary },
      });
      expect(start).not.toHaveProperty("requireSharedHistory");
      expect(start).not.toHaveProperty("usageBinding.handoff");
      const message = events.find((event) => event.type === "thread.message-sent")?.payload;
      expect(message).toMatchObject({ text: send.message.text, composer: "typed" });
      expect(message).not.toHaveProperty("trigger");
      expect(message).not.toHaveProperty("agentModels.primary.automaticSwitchFrom");
      expect(readModel.threads[0]?.sentModels?.primary).toEqual(pick);
    });

    it.each([
      { when: "switching is off", routing: null },
      { when: "the pick is a backup", routing: pooled(90) },
      {
        when: "another backup is listed",
        routing: { ...pooled(90), backups: [{ instanceId: alternate, model: "claude-opus-4-8" }] },
      },
      {
        when: "the current login is outside the pool and the pick wins",
        routing: fromOutsidePool(pooled(90)),
      },
    ])("preserves a manual pick with background work when $when", async ({ routing }) => {
      const { events } = await run(busy, picked, routing);

      expect(startOf(events)).toMatchObject({ modelSelection: pick });
    });

    // Without a backup, a chat outside the pool could already move to the top pick.
    it.each([
      { reason: "pending work", before: busy, command: picked, error: "pending work" },
      { reason: "a new turn", before: onClaude, command: stale, error: "Pick the provider again" },
    ])(
      "blocks the move from outside the pool for $reason when another login resets first",
      async ({ before, command, error }) => {
        const sent = run(before, command, fromOutsidePool(earlierReset));

        await expect(sent).rejects.toThrow(error);
      },
    );

    const openPlan = {
      interactionMode: "plan" as const,
      proposedPlans: [{ ...readyPlan, turnId: handoffFrom.turnId }],
    };
    it("allows typed feedback on an open plan to use the chosen account", async () => {
      const review = makeReadModel(makeThread(openPlan));

      const { events } = await run(review, { ...picked, interactionMode: "plan" }, earlierReset);

      expect(startOf(events)).toMatchObject({ modelSelection: pick });
    });

    it("keeps an existing manual route if the turn finished after the pick", async () => {
      const { events } = await run(onClaude, stale);

      expect(startOf(events)).toMatchObject({ modelSelection: pick });
    });

    const active = makeReadModel(
      makeThread({
        session: { ...failedSession, awaitedBackgroundTaskCount: 1 },
        goal: {
          threadId,
          objective: "Finish the tests",
          status: "active",
          tokenBudget: null,
          tokensUsed: 10,
          timeUsedSeconds: 2,
          createdAt: now,
          updatedAt: now,
        },
      }),
    );
    it.each([
      { switching: "off", routing: null },
      { switching: "on", routing: earlierReset },
    ])("keeps a manual pick with an active goal and switching $switching", async ({ routing }) => {
      const { events } = await run(active, picked, routing);

      expect(startOf(events)).toMatchObject({ modelSelection: pick });
    });

    it("checks the chosen account's cap even with an active goal", async () => {
      await expect(run(active, picked, withoutBackups(40))).rejects.toThrow("usage cap");
    });

    it("rejects a typed send on a duplicate login even when a goal keeps the account fixed", async () => {
      await expect(run(active, send, duplicateLogin())).rejects.toThrow("same login");
    });

    // The pick was recorded but Claude still owns the session until Codex starts.
    const failedPick = makeThread({ sentModels: { primary: pick } });
    const failed = makeReadModel(failedPick);
    const messageId = failedPick.messages.at(-1)!.id;
    const repeats = [
      { ...retryCommand, messageId },
      { ...retryCommand, type: "thread.turn.resend", messageId },
    ] as const;
    const undelivered: LastAttempt = {
      instanceId: pick.instanceId,
      sourceInstanceId: pick.instanceId,
      accountPick: null,
      manualHandoffFrom: primary,
      pickedInstanceId: null,
      retrySwitch: false,
      ran: false,
    };
    it("retries undelivered plan feedback on the chosen account", async () => {
      const review = makeReadModel({ ...failedPick, ...openPlan });

      const { events } = await run(review, retryCommand, earlierReset, undelivered);

      expect(startOf(events)).toMatchObject({ modelSelection: pick });
    });

    it.each(repeats)("keeps the handoff account on $type after a failed start", async (again) => {
      const { events } = await run(failed, again, earlierReset, undelivered);

      const start = startOf(events);
      expect(start).toMatchObject({
        messageId,
        modelSelection: pick,
        usageBinding: { sourceInstanceId: pick.instanceId, manualHandoffFrom: primary },
      });
      expect(start).not.toHaveProperty("requireSharedHistory");
      expect(start).not.toHaveProperty("usageBinding.handoff");
    });

    it.each(repeats)("refuses $type if the handoff account reached its cap", async (again) => {
      const retried = run(failed, again, withoutBackups(40), undelivered);

      await expect(retried).rejects.toThrow("usage cap");
    });

    it("still checks an undelivered handoff if an agent joined before Retry", async () => {
      const room = makeReadModel({
        ...failedPick,
        participants: [
          {
            id: ThreadParticipantId.make("11111111-2222-4333-8444-555555555555"),
            handle: "Other",
            modelSelection: failedPick.modelSelection,
            joinedAt: now,
            leftAt: null,
          },
        ],
      });
      await expect(run(room, repeats[0], withoutBackups(40), undelivered)).rejects.toThrow(
        "usage cap",
      );
    });

    it.each(repeats)("keeps the handoff account on $type with switching off", async (again) => {
      const { events } = await run(failed, again, null, undelivered);

      expect(startOf(events)).toMatchObject({ modelSelection: pick });
    });

    // What Retry sends once the user picks a second account beside the one that failed.
    const onSecond = {
      ...send,
      modelSelection: { ...pick, instanceId: ProviderInstanceId.make("earlier") },
      trigger: "accountSwitch",
    } as const;
    it("goes on with a second account picked after the first failed to start", async () => {
      const { events } = await run(failed, onSecond, earlierReset);

      // Naming the account the chat is leaving lets Retry repeat this if it doesn't start either.
      const { modelSelection } = onSecond;
      expect(startOf(events)).toMatchObject({
        modelSelection,
        usageBinding: { sourceInstanceId: modelSelection.instanceId, manualHandoffFrom: primary },
      });
    });

    it("refuses that second account at its cap", async () => {
      const capped = {
        ...earlierReset,
        accounts: earlierReset.accounts.map((account) =>
          account.instanceId === onSecond.modelSelection.instanceId
            ? { ...account, capPercent: 40 }
            : account,
        ),
      };

      await expect(run(failed, onSecond, capped)).rejects.toThrow("usage cap");
    });

    it("does not reuse a direct handoff after a turn started", async () => {
      await expect(
        run(failed, retryCommand, withoutBackups(90), { ...undelivered, ran: true }),
      ).rejects.toThrow("same history");
    });

    it("refuses a capped direct pick even when a different login has room", async () => {
      await expect(run(onClaude, picked, withoutBackups(40))).rejects.toThrow("usage cap");
    });

    it("refuses a direct pick if the selected account was switched off", async () => {
      const snapshot = withoutBackups(90);
      const disabled = {
        ...snapshot,
        providers: snapshot.providers.map((entry) =>
          entry.instanceId === pick.instanceId ? { ...entry, enabled: false } : entry,
        ),
      };

      await expect(run(onClaude, picked, disabled)).rejects.toThrow("No compatible account");
    });

    it.each([
      { action: "Fix", command: untyped },
      {
        action: "Implement",
        command: { ...untyped, sourceProposedPlan: { threadId, planId: readyPlan.id } },
      },
    ])("keeps generated $action prompts outside the direct handoff", async ({ command }) => {
      const thread = makeReadModel(
        makeThread({
          session: failedSession,
          proposedPlans: [{ ...readyPlan, turnId: handoffFrom.turnId }],
        }),
      );

      await expect(
        run(thread, { ...command, modelSelection: pick }, withoutBackups(90)),
      ).rejects.toThrow("same history");
    });

    it("requires a composer message for a direct pick", async () => {
      await expect(
        run(onClaude, { ...untyped, modelSelection: pick, handoffFrom }, withoutBackups(90)),
      ).rejects.toThrow("Pick the provider again");
    });

    it("refuses a provider pick while background work is running", async () => {
      await expect(run(busy, picked, earlierReset)).rejects.toThrow("pending work");
    });

    it("never steers a provider pick into an automatic continuation that started meanwhile", async () => {
      const thread = makeThread();
      const continuing = makeReadModel(
        makeThread({
          session: { ...failedSession, status: "starting" },
          messages: [{ ...thread.messages.at(-1)!, trigger: "usageLimitReset" }],
        }),
      );

      await expect(run(continuing, picked, withoutBackups(90))).rejects.toThrow("still working");
    });

    it.each([
      { changed: "account", from: { ...handoffFrom, instanceId: alternate } },
      { changed: "turn", from: { ...handoffFrom, turnId: TurnId.make("earlier-turn") } },
    ])("refuses a provider pick after the $changed changed", async ({ from }) => {
      const sent = run(onClaude, { ...picked, handoffFrom: from }, withoutBackups(90));

      await expect(sent).rejects.toThrow("Pick the provider again");
    });

    it("is refused when that account is at its cap", async () => {
      const capped = run(onClaude, { ...send, modelSelection: pick }, pooled(40));

      await expect(capped).rejects.toThrow("usage cap");
    });
  });

  it("refuses an enrolled send with no eligible account while leaving a manual send unchanged", async () => {
    const before = makeReadModel(typed(makeThread()));
    await expect(run(before, send, { ...routing(), providers: [] })).rejects.toThrow(
      "No compatible account",
    );
    expect((await run(before, send)).session?.status).toBe("starting");
  });

  it("holds a Fast Mode send to another account while the thread is busy", async () => {
    const session = { ...failedSession, providerInstanceId: primary };
    const picked = {
      ...makeThread().modelSelection,
      instanceId: alternate,
      options: [{ id: "fastMode", value: true }],
    };
    const command = { ...send, modelSelection: picked };
    const snapshot = offersFast(routing(20));
    const busy = makeReadModel(
      makeThread({ session: { ...session, pendingBackgroundTaskCount: 1 } }),
    );

    // Fast Mode spends credits, so it never goes to the account the user moved away from.
    await expect(run(busy, command, snapshot)).rejects.toThrow("cannot change accounts yet");
    const { events } = await run(makeReadModel(makeThread({ session })), command, snapshot);
    expect(
      events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({ modelSelection: picked });
  });

  it("stays on the bound account instead of switching when a stale draft matches a busy thread", async () => {
    const before = makeReadModel(
      makeThread({
        session: {
          ...failedSession,
          providerInstanceId: alternate,
          pendingBackgroundTaskCount: 1,
        },
      }),
    );
    // Draft still points at primary while the thread is already bound to alternate.
    // Staying on alternate is not a switch and must succeed despite background work.
    const stayed = await run(
      before,
      { ...send, modelSelection: makeThread().modelSelection },
      routing(89),
    );
    expect(stayed.events).toContainEqual(
      expect.objectContaining({
        type: "thread.turn-start-requested",
        payload: expect.objectContaining({
          modelSelection: { ...makeThread().modelSelection, instanceId: alternate },
        }),
      }),
    );
    // When alternate hits its cap and the thread is idle, returning to primary requires shared history.
    const idle = makeReadModel(
      makeThread({
        session: { ...failedSession, providerInstanceId: alternate },
      }),
    );
    const returned = await run(
      idle,
      { ...send, modelSelection: makeThread().modelSelection },
      routing(90),
    );
    expect(returned.events).toContainEqual(
      expect.objectContaining({
        type: "thread.turn-start-requested",
        payload: expect.objectContaining({
          modelSelection: makeThread().modelSelection,
          requireSharedHistory: true,
        }),
      }),
    );
  });

  it("validates an explicit fork on its chosen account without silently changing history", async () => {
    const thread = makeThread();
    const before = makeReadModel(thread);
    const message = thread.messages[0]!;
    const modelSelection = { ...thread.modelSelection, instanceId: alternate };
    const fork = {
      ...send,
      type: "thread.fork",
      threadId: ThreadId.make("fork"),
      sourceThreadId: threadId,
      sourceMessageId: message.id,
      modelSelection,
      workspaceMode: "current",
      includeAttachments: true,
      projectId: thread.projectId,
      title: "Fork",
      branch: null,
      worktreePath: null,
      providerContext: "first ask",
      providerAttachments: [],
      forkContext: {
        sourceThreadId: threadId,
        sourceThreadTitle: thread.title,
        sourceMessageId: message.id,
        sourceMessageRole: message.role,
        sourceMessageText: message.text,
        sourceMessageCreatedAt: now,
        workspaceMode: "current",
        includedMessageCount: 1,
        includedToolSummaryCount: 0,
        includedAttachmentCount: 0,
        omittedAttachmentCount: 0,
        contextText: "first ask",
        attachments: [],
        modelSelection,
        createdAt: now,
      },
    } as const;
    await expect(run(before, fork, routing(90))).rejects.toThrow("usage cap");
    await expect(run(before, fork, duplicateLogin(primary))).rejects.toThrow("same login");
    const accepted = await run(before, fork, routing(90, 5));
    expect(
      accepted.readModel.threads.find((thread) => thread.id === fork.threadId)?.messages[0]
        ?.agentModels?.primary?.modelSelection,
    ).toEqual(modelSelection);
    expect(
      accepted.events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({ usageBinding: { sourceInstanceId: alternate }, modelSelection });
  });

  describe("the original agent's usage limit notice", () => {
    const thread = makeThread({
      session: {
        ...failedSession,
        lastError: limitText,
        lastErrorAt: now,
        lastErrorUsageLimit: { window: "session", resetsAt },
      },
    });
    const chosen = { ...thread.modelSelection, instanceId: alternate };
    const choice = {
      ...untyped,
      trigger: "accountSwitch",
      modelSelection: chosen,
      limitSwitchFrom: thread.modelSelection.instanceId,
    } as const;
    const followUp = {
      type: "thread.meta.update",
      commandId: CommandId.make("save-switch"),
      threadId,
      modelSelection: chosen,
      sentWith: choice.message.messageId,
    } as const;
    const snapshot = routing();
    const source = snapshot.providers[0]!;
    const target = snapshot.providers[1]!;

    it.each([
      { account: "inside", accounts: snapshot.accounts },
      { account: "outside", accounts: [{ instanceId: primary }] },
    ])("saves a manual switch $account the pool with the start", async ({ accounts }) => {
      // The client disconnects before it can send a separate settings update.
      const { readModel, events } = await run(makeReadModel(thread), choice, {
        ...snapshot,
        accounts,
      });

      expect(readModel.threads[0]?.modelSelection).toEqual(chosen);
      expect(readModel.threads[0]?.sentModels?.primary).toEqual(chosen);
      expect(
        events.find((event) => event.type === "thread.turn-start-requested")?.payload,
      ).toMatchObject({ modelSelection: chosen });
    });

    it("saves the original account's sibling after Stop left the session on a backup", async () => {
      const stopped = makeReadModel({
        ...thread,
        session: { ...thread.session!, providerInstanceId: ProviderInstanceId.make("backup") },
      });
      const switched = await run(stopped, choice, { ...snapshot, accounts: [] });
      expect(switched.readModel.threads[0]?.modelSelection).toEqual(chosen);
    });

    it("accepts the follow-up when the start had no provider list to check", async () => {
      const switched = await run(makeReadModel(thread), choice, { blocked: [primary] });
      const saved = await run(switched.readModel, followUp);
      expect(saved.readModel.threads[0]?.modelSelection).toEqual(chosen);
    });

    // The same model name doesn't prove that the destination can reopen the conversation.
    it.each([
      {
        reason: "another provider",
        providers: [source, { ...target, driver: ProviderDriverKind.make("codex") }],
      },
      {
        reason: "separate history",
        providers: [source, { ...target, continuation: { groupKey: "other" } }],
      },
      { reason: "a missing account", providers: [source] },
    ])("leaves the saved pick alone for $reason", async ({ providers }) => {
      const { readModel } = await run(makeReadModel(thread), choice, {
        ...snapshot,
        accounts: [],
        providers,
      });

      expect(readModel.threads[0]?.modelSelection).toEqual(thread.modelSelection);
      expect(readModel.threads[0]?.sentModels?.primary).toEqual(chosen);
      const saved = await run(readModel, followUp);
      expect(saved.readModel.threads[0]?.modelSelection).toEqual(thread.modelSelection);
    });

    it("ignores a late save if the user has already switched back", async () => {
      const switched = await run(makeReadModel(thread), choice, snapshot);
      const back = await run(switched.readModel, {
        type: "thread.meta.update",
        commandId: CommandId.make("back"),
        threadId,
        modelSelection: thread.modelSelection,
      });
      const saved = await run(back.readModel, followUp);
      expect(saved.readModel.threads[0]?.modelSelection).toEqual(thread.modelSelection);
    });

    it("uses the saved choice for a child report after the switched account fails to start", async () => {
      const switched = await run(makeReadModel(thread), choice, snapshot);
      const failed = await run(switched.readModel, {
        type: "thread.session.set",
        commandId: CommandId.make("start-failed"),
        threadId,
        session: failedSession,
        createdAt: failedSession.updatedAt,
      });
      const { readModel } = await run(failed.readModel, {
        ...untyped,
        commandId: CommandId.make("deliver-report"),
        message: { ...send.message, messageId: MessageId.make("child-report") },
        fromThread: {
          threadId: ThreadId.make("child"),
          requestId: ChildRequestId.make("request"),
          kind: "report",
        },
      });

      expect(readModel.threads[0]?.messages.at(-1)?.agentModels?.primary?.modelSelection).toEqual(
        chosen,
      );
      expect(readModel.threads[0]?.modelSelection).toEqual(chosen);
    });

    it.each([
      {
        change: "effort",
        newer: { ...thread.modelSelection, options: [{ id: "effort", value: "high" }] },
      },
      {
        change: "account",
        newer: { ...thread.modelSelection, instanceId: ProviderInstanceId.make("third") },
      },
    ])("keeps a newer $change when an old notice sends the switch", async ({ newer }) => {
      const { readModel } = await run(
        makeReadModel({
          ...thread,
          modelSelection: newer,
          session: { ...thread.session!, providerInstanceId: newer.instanceId },
        }),
        choice,
        { ...snapshot, providers: [{ ...source, instanceId: newer.instanceId }, target] },
      );

      expect(readModel.threads[0]?.modelSelection).toEqual(newer);
      // The web client also saves after the reply for servers that need it.
      const saved = await run(readModel, followUp);
      expect(saved.readModel.threads[0]?.modelSelection).toEqual(newer);
    });

    it("refuses a switch when the chosen account has reached its cap", async () => {
      await expect(run(makeReadModel(thread), choice, routing(90))).rejects.toThrow("usage cap");
    });
  });

  it("keeps implicit replies, retries and reset sends on a manually chosen account outside the pool", async () => {
    const current = typed(makeThread());
    const chosen = { ...current.modelSelection, instanceId: alternate };
    const pool = { ...routing(), accounts: [{ instanceId: primary, capPercent: 40 }] };
    const switched = await run(
      makeReadModel(current),
      {
        ...send,
        trigger: "accountSwitch",
        modelSelection: chosen,
      },
      pool,
    );
    const manual = switched.readModel.threads[0]!;
    expect(manual.modelSelection.instanceId).toBe(primary);
    expect(manual.sentModels?.primary).toEqual(chosen);
    const before = makeReadModel({
      ...manual,
      session: { ...failedSession, providerInstanceId: alternate },
    });
    const { composer: _composer, ...implicit } = send;
    const result = await run(
      before,
      {
        ...implicit,
        message: { ...implicit.message, messageId: MessageId.make("question-answer:one") },
        answering: ApprovalRequestId.make("one"),
        sentFrom: { kind: "computer" as const },
      },
      pool,
    );
    const retry = await run(before, retryCommand, pool);
    const hit = limitHit(true, "2026-01-01T00:00:06.000Z");
    const waiting = await run(
      before,
      {
        ...hit,
        session: { ...hit.session, providerInstanceId: alternate },
      },
      pool,
    );
    expect(waiting.session?.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
    const reset = await run(
      waiting.readModel,
      fire(hit.createdAt, "2026-01-01T05:01:00.000Z"),
      pool,
    );
    const invalid = { blocked: [primary] };
    const invalidReply = await run(
      before,
      {
        ...implicit,
        message: { ...implicit.message, messageId: MessageId.make("manual-after-invalid") },
      },
      invalid,
    );
    const invalidReset = await run(
      waiting.readModel,
      fire(hit.createdAt, "2026-01-01T05:01:00.000Z"),
      invalid,
    );
    for (const { events } of [result, retry, reset, invalidReply, invalidReset]) {
      const payload = events.find((event) => event.type === "thread.turn-start-requested")?.payload;
      expect(payload).toMatchObject({ modelSelection: chosen });
      expect(payload).not.toHaveProperty("usageBinding");
      expect(payload).not.toHaveProperty("requireSharedHistory");
    }
  });

  it("rejects Retry of a typed message on a known duplicate before requesting a turn", async () => {
    const failed = makeReadModel({ ...typed(makeThread()), session: failedSession });
    await expect(run(failed, retryCommand, duplicateLogin())).rejects.toThrow("same login");
  });

  it("refreshes a stale reading when it refuses a same-login preset", async () => {
    const asked: string[] = [];
    const snapshot = {
      ...duplicateLogin(),
      nowMs: Date.parse(now) + 3_600_000,
      onStaleUsage: Effect.sync(() => void asked.push("reading")),
    };

    await expect(run(makeReadModel(typed(makeThread())), send, snapshot)).rejects.toThrow(
      "fresh usage reading",
    );
    expect(asked).toEqual(["reading"]);
  });

  it.each([
    { when: "below the cap", snapshot: routing(39) },
    { when: "after the cap lifts", snapshot: routing(40, 4) },
  ])("keeps a same-login preset usable $when", async ({ snapshot }) => {
    const thread = typed(makeThread());
    const pool = duplicateLogin(alternate, snapshot);
    const { events } = await run(
      makeReadModel(thread),
      { ...send, modelSelection: thread.modelSelection },
      pool,
    );
    expect(
      events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({
      modelSelection: thread.modelSelection,
    });
  });

  it.each([primary, alternate])("ignores the cached identity while %s is starting", async (id) => {
    const pool = duplicateLogin();
    const providers = pool.providers.map((provider) =>
      provider.instanceId === id
        ? { ...provider, statusReason: "provider_probe_pending" as const }
        : provider,
    );
    const { events } = await run(makeReadModel(typed(makeThread())), send, { ...pool, providers });

    expect(events.some((event) => event.type === "thread.turn-start-requested")).toBe(true);
  });

  it("does not postpone an existing reset wait indefinitely for an unlisted duplicate", async () => {
    const pool = duplicateLogin();
    const hit = limitHit(true);
    const waiting = await run(makeReadModel(typed(makeThread())), hit, pool);
    const reset = await run(
      waiting.readModel,
      fire(hit.createdAt, "2026-01-01T05:01:00.000Z"),
      pool,
    );
    expect(reset.events.some((event) => event.type === "thread.turn-start-requested")).toBe(true);
    expect(
      reset.readModel.threads[0]?.messages.at(-1)?.agentModels?.primary?.modelSelection.instanceId,
    ).toBe(primary);
  });

  it("lets a reply move with the question it answers, keeping unrelated prompts open", async () => {
    const question = (id: string) => ({
      id: EventId.make(id),
      kind: "user-input.requested",
      tone: "info" as const,
      summary: "Which approach?",
      payload: { requestId: id, responseMode: "message", isBlocking: false, questions: [] },
      turnId: null,
      createdAt: now,
    });
    const before = makeReadModel({ ...typed(makeThread()), activities: [question("one")] });
    const { composer: _composer, ...first } = send;
    const reply = {
      ...first,
      message: { ...first.message, messageId: MessageId.make("question-answer:one") },
      answering: ApprovalRequestId.make("one"),
      sentFrom: { kind: "computer" as const },
    };
    for (const command of [reply, send]) {
      const result = await run(before, command, routing());
      expect(
        result.events.find((event) => event.type === "thread.turn-start-requested")?.payload,
      ).toMatchObject({ requireSharedHistory: true, modelSelection: { instanceId: alternate } });
    }
    const unrelated = makeReadModel({
      ...typed(makeThread()),
      activities: [question("one"), question("two")],
    });
    // When the bound account is still eligible, a busy thread stays on it rather than blocking.
    const stayed = await run(unrelated, reply, routing());
    expect(
      stayed.events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({ modelSelection: { instanceId: primary } });
    // When the bound account is capped and a switch is required, busy prompts still refuse.
    const primaryCapped = {
      ...routing(),
      accounts: [{ instanceId: primary, capPercent: 30 }, ...routing().accounts.slice(1)],
    };
    await expect(run(unrelated, reply, primaryCapped)).rejects.toThrow("pending work");
    // A choice stays open on ordinary messages. Only its own answer can move it.
    const choice = makeReadModel({
      ...typed(makeThread()),
      activities: [{ ...question("one"), id: choiceActivityId("one") }],
    });
    await expect(run(choice, send, primaryCapped)).rejects.toThrow("pending work");
    await expect(
      run(choice, { ...reply, answering: ApprovalRequestId.make("other") }, primaryCapped),
    ).rejects.toThrow("pending work");
    const moved = await run(choice, reply, primaryCapped);
    expect(
      moved.events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({ requireSharedHistory: true, modelSelection: { instanceId: alternate } });
    const blocking = makeReadModel({
      ...typed(makeThread()),
      activities: [
        {
          ...question("one"),
          payload: { requestId: "one", questions: [], isBlocking: true },
        },
      ],
    });
    await expect(run(blocking, reply, primaryCapped)).rejects.toThrow("pending work");
    await expect(run(blocking, send, primaryCapped)).rejects.toThrow("pending work");
  });

  it("routes Implement on its own open plan and continues the user's implementation after a limit", async () => {
    const thread = makeThread();
    const plan = {
      id: "plan-to-build",
      turnId: thread.latestTurn!.turnId,
      planMarkdown: "Build this",
      implementedAt: null,
      implementationThreadId: null,
      dismissedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    const before = makeReadModel({ ...thread, session: null, proposedPlans: [plan] });
    const { composer: _composer, ...first } = send;
    const implement = {
      ...first,
      sourceProposedPlan: { threadId, planId: plan.id },
      sentFrom: { kind: "computer" as const },
    };
    // Chatting while a plan is open stays on primary when eligible, and refuses only if primary is capped.
    const chatStayed = await run(before, send, routing());
    expect(
      chatStayed.events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({ modelSelection: { instanceId: primary } });
    const primaryCapped = {
      ...routing(),
      accounts: [{ instanceId: primary, capPercent: 30 }, ...routing().accounts.slice(1)],
    };
    await expect(run(before, send, primaryCapped)).rejects.toThrow("pending work");
    const picked = await run(before, implement, routing());
    expect(
      picked.events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({
      usageBinding: { sourceInstanceId: primary },
      modelSelection: { instanceId: alternate },
    });
    const started = picked.readModel.threads[0]!;
    expect(started.messages.at(-1)?.composer).toBeUndefined();
    const afterStart = makeReadModel({
      ...started,
      proposedPlans: [{ ...plan, implementedAt: now }],
    });
    const hit = limitHit(false);
    const stopped = await run(
      afterStart,
      {
        ...hit,
        session: { ...hit.session, providerInstanceId: alternate },
      },
      routing(),
    );
    expect(stopped.session?.lastErrorUsageLimit?.pendingSwitch).toBe("only");
  });

  it.each(["starting", "running"] as const)(
    "does not send past a cap on a second direct start while %s",
    async (status) => {
      const before = makeReadModel({
        ...typed(makeThread()),
        session: { ...failedSession, providerInstanceId: alternate, status },
      });
      const direct = {
        ...send,
        modelSelection: { ...makeThread().modelSelection, instanceId: alternate },
      };
      await expect(run(before, direct, routing(90))).rejects.toThrow("still working");
      await expect(run(before, direct, routing(89))).rejects.toThrow("still working");
      // The feature remains opt-in. Explicit starts outside the pool keep their original handling.
      expect(
        (await run(before, direct)).events.some(
          (event) => event.type === "thread.turn-start-requested",
        ),
      ).toBe(true);
    },
  );

  it("rechecks a queued send overtaking a switch while the old session still says starting", async () => {
    const armed = await run(makeReadModel(typed(makeThread())), limitHit(false), routing());
    const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
    const starting = await run(armed.readModel, attempt, routing());
    const queued = await run(
      starting.readModel,
      {
        ...send,
        modelSelection: makeThread().modelSelection,
        createdAt: "2026-01-01T00:00:06.000Z",
      },
      routing(),
    );
    const skipped = await run(queued.readModel, {
      type: "thread.continue-at-reset.skip",
      commandId: CommandId.make("skip-switch"),
      threadId,
      messageId: attempt.messageId,
      createdAt: "2026-01-01T00:00:07.000Z",
    });
    const drain = {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("drain-switch"),
      threadId,
      messageId: send.message.messageId,
      createdAt: "2026-01-01T00:00:08.000Z",
    } as const;
    const sent = await run(skipped.readModel, drain, routing());
    expect(
      sent.events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({
      usageBinding: { sourceInstanceId: primary },
      requireSharedHistory: true,
      modelSelection: { instanceId: alternate },
    });
    await expect(run(skipped.readModel, drain, { ...routing(), providers: [] })).rejects.toThrow(
      "No compatible account",
    );
  });

  it("allows Retry and Resend of a same-thread plan implementation to switch off a capped account", async () => {
    const planTurnId = TurnId.make("turn-1");
    const planId = "plan-implementing";
    const baseThread = makeThread();
    const readModel = makeReadModel({
      ...baseThread,
      latestTurn: {
        turnId: planTurnId,
        state: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        assistantMessageId: MessageId.make("message-assistant-1"),
      },
      proposedPlans: [
        {
          id: planId,
          turnId: planTurnId,
          planMarkdown: "# Implement on alternate account",
          implementedAt: null,
          implementationThreadId: null,
          dismissedAt: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    const sourcePlan = { threadId, planId };
    const cappedPrimary: UsageRoutingSnapshot = {
      ...routing(20),
      accounts: [
        { instanceId: primary, capPercent: 30, modelCaps: { Fable: 30 } },
        { instanceId: alternate, capPercent: 90, modelCaps: { Fable: 90 } },
      ],
    };

    for (const type of ["thread.turn.retry", "thread.turn.resend"] as const) {
      const command = {
        ...retryCommand,
        type,
        messageId: MessageId.make("message-user-2"),
      };
      // Without the recovered source plan, the waiting plan blocks switching off the capped account.
      await expect(decideWithUsage(readModel, command, cappedPrimary)).rejects.toThrow(
        "finish any pending work",
      );
      // With the recovered source plan, retrying/resending its own implementation is allowed to switch.
      const decided = await Effect.runPromise(
        decideOrchestrationCommand({
          command,
          readModel,
          retrySourceProposedPlan: sourcePlan,
        }).pipe(Effect.provideService(UsageRouting, Effect.succeed(cappedPrimary))),
      );
      const events = Array.isArray(decided) ? decided : [decided];
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "thread.turn-start-requested",
          payload: expect.objectContaining({
            modelSelection: { ...baseThread.modelSelection, instanceId: alternate },
            sourceProposedPlan: sourcePlan,
          }),
        }),
      );
    }
  });

  it.each(["thread.turn.retry", "thread.turn.resend"] as const)(
    "does not return to the account used by %s after the next account hits a limit",
    async (type) => {
      const previous = typed(makeThread());
      const messageId = MessageId.make("message-user-2");
      const before = makeReadModel({
        ...previous,
        session: failedSession,
        messages: previous.messages.map((message) =>
          message.id === messageId
            ? {
                ...message,
                agentModels: { primary: { modelSelection: previous.modelSelection, nameIndex: 1 } },
              }
            : message,
        ),
      });
      const pool = routing();
      const third = ProviderInstanceId.make("third");
      const snapshot = {
        ...pool,
        accounts: [
          { instanceId: primary, capPercent: 40 },
          ...pool.accounts.slice(1),
          { instanceId: third },
        ],
        providers: [
          ...pool.providers,
          {
            ...pool.providers[0]!,
            instanceId: third,
            auth: { status: "authenticated" as const, email: "third@example.invalid" },
          },
        ],
      };
      const retry = await run(before, { ...retryCommand, type, messageId }, snapshot);
      const retried = retry.readModel.threads[0]!;
      expect(retried.sentModels?.primary?.instanceId).toBe(alternate);
      expect(retried.messages.at(-1)?.agentModels?.primary?.modelSelection.instanceId).toBe(
        primary,
      );
      const hitOn = (providerInstanceId: ProviderInstanceId, at: string) => {
        const hit = limitHit(false, at);
        return { ...hit, session: { ...hit.session, providerInstanceId } };
      };
      const hit = await run(
        retry.readModel,
        hitOn(alternate, "2026-01-01T00:00:06.000Z"),
        snapshot,
      );
      expect(hit.session?.lastErrorUsageLimit?.pendingSwitch).toBe("only");
      const switched = await run(
        hit.readModel,
        fire(hit.session!.lastErrorAt!, "2026-01-01T00:00:07.000Z"),
        snapshot,
      );
      expect(switched.readModel.threads[0]?.sentModels?.primary?.instanceId).toBe(third);
      expect(
        switched.readModel.threads[0]?.messages.at(-1)?.agentModels?.primary?.automaticSwitchFrom,
      ).toBe(alternate);
      // The cache still shows room on the retry account. It failed in this chain.
      const stopped = await run(
        switched.readModel,
        hitOn(third, "2026-01-01T00:00:08.000Z"),
        snapshot,
      );
      expect(stopped.session?.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
      expect(stopped.session?.continueAtReset).toBeUndefined();
    },
  );

  it("never retries a capped account merely because a short session reset", async () => {
    const snapshot = {
      ...routing(90),
      accounts: [{ instanceId: primary, capPercent: 40 }, ...routing().accounts.slice(1)],
    };
    const armed = await run(makeReadModel(typed(makeThread())), limitHit(true), snapshot);
    expect(armed.session?.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
    const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T05:01:00.000Z");
    const refused = await run(armed.readModel, attempt, snapshot);
    expect(refused.session?.continueAtReset).toEqual({ resetsAt, at: "2026-01-01T05:06:00.000Z" });
    expect(refused.events.some((event) => event.type === "thread.turn-start-requested")).toBe(
      false,
    );
    const otherOpened = await run(armed.readModel, attempt, routing(90, 5));
    expect(otherOpened.events).toContainEqual(
      expect.objectContaining({
        type: "thread.turn-start-requested",
        payload: expect.objectContaining({
          modelSelection: { ...makeThread().modelSelection, instanceId: alternate },
          requireSharedHistory: true,
        }),
      }),
    );
  });

  it("rechecks the alternate at dispatch and does not opt the user into a later retry", async () => {
    for (const fallback of [false, true]) {
      const armed = await run(makeReadModel(typed(makeThread())), limitHit(fallback), routing());
      expect(armed.session?.continueAtReset).toBeUndefined();
      expect(armed.session?.lastErrorUsageLimit?.pendingSwitch).toBe(fallback ? "orReset" : "only");
      const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
      const expired = await run(armed.readModel, attempt, routing(90));
      expect(expired.session?.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
      expect(expired.session?.continueAtReset).toEqual(
        fallback ? { resetsAt, at: "2026-01-01T05:01:00.000Z" } : undefined,
      );
      expect(expired.events.some((event) => event.type === "thread.turn-start-requested")).toBe(
        false,
      );
      const disabled = await run(armed.readModel, attempt, null);
      expect(disabled.session?.continueAtReset).toEqual(expired.session?.continueAtReset);
    }
  });

  it("continues once on the other account and ignores superseded failures", async () => {
    const before = makeReadModel(typed(makeThread()));
    const armed = await run(before, limitHit(false), routing());
    const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
    const switched = await run(armed.readModel, attempt, routing());
    const message = switched.readModel.threads[0]!.messages.at(-1)!;
    expect(message).toMatchObject({
      trigger: "accountSwitch",
      agentModels: { primary: { automaticSwitchFrom: primary } },
      text: "Continue where you left off.",
    });
    expect(turnMessageOrigin({ message })).toBe("automatic");
    expect(switched.events).toContainEqual(
      expect.objectContaining({
        type: "thread.turn-start-requested",
        payload: expect.objectContaining({
          requireSharedHistory: true,
          modelSelection: { ...makeThread().modelSelection, instanceId: alternate },
        }),
      }),
    );
    await expect(run(switched.readModel, attempt, routing())).rejects.toThrow("no longer waiting");
    const superseded = await run(armed.readModel, send, routing());
    await expect(run(superseded.readModel, attempt, routing())).rejects.toThrow(
      "no longer waiting",
    );
    const stopped = await run(armed.readModel, {
      type: "thread.continue-at-reset.set",
      commandId: CommandId.make("cancel-switch"),
      threadId,
      enabled: false,
      lastErrorAt: attempt.lastErrorAt,
      createdAt: attempt.createdAt,
    });
    await expect(run(stopped.readModel, attempt, routing())).rejects.toThrow("no longer waiting");
  });

  it("switches to an account a moved message names, which only the other computer used", async () => {
    const thread = makeThread();
    const moved = makeReadModel({
      ...thread,
      session: null,
      messages: thread.messages.map((message) => ({
        ...message,
        imported: true as const,
        sentFrom: { kind: "computer" as const, place: "here" as const },
        agentModels: {
          primary: {
            modelSelection: { ...thread.modelSelection, instanceId: alternate },
            nameIndex: 1,
          },
        },
      })),
    });
    const armed = await run(moved, limitHit(false), routing());
    const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
    const switched = await run(armed.readModel, attempt, routing());
    expect(switched.readModel.threads[0]?.modelSelection.instanceId).toBe(alternate);
  });

  it("blocks unreadable caps only on accounts that may be affected", async () => {
    const before = makeReadModel(typed(makeThread()));
    for (const blocked of [null, [primary]]) {
      await expect(run(before, send, { blocked })).rejects.toThrow("Couldn't check account limits");
      await expect(run(makeReadModel(makeThread()), retryCommand, { blocked })).rejects.toThrow(
        "Couldn't check account limits",
      );
    }
    expect((await run(before, send, { blocked: [alternate] })).session?.status).toBe("starting");
  });

  it("keeps a reset wait cancellable through stale capped readings or unreadable caps", async () => {
    const armed = await run(makeReadModel(typed(makeThread())), limitHit(true));
    const at = "2026-01-01T05:01:00.000Z";
    const staleCapped: UsageRoutingSnapshot = {
      ...routing(),
      nowMs: Date.parse(at),
      accounts: [{ instanceId: primary, capPercent: 90 }, ...routing().accounts.slice(1)],
    };
    for (const snapshot of [staleCapped, { blocked: [primary] }]) {
      const deferred = await run(armed.readModel, fire(armed.session!.lastErrorAt!, at), snapshot);
      expect(deferred.session?.continueAtReset).toEqual({
        resetsAt,
        at: "2026-01-01T05:06:00.000Z",
      });
      expect(deferred.events.map((event) => event.type)).toEqual(["thread.continue-at-reset-set"]);
      const next = fire(armed.session!.lastErrorAt!, deferred.session!.continueAtReset!.at);
      const resumed = await run(deferred.readModel, next, routing(90));
      expect(resumed.session?.status).toBe("starting");
      expect(resumed.session?.continueAtReset).toBeUndefined();
      const cancelled = await run(deferred.readModel, {
        type: "thread.continue-at-reset.set",
        commandId: CommandId.make("cancel-after-waking"),
        threadId,
        lastErrorAt: next.lastErrorAt,
        enabled: false,
        createdAt: "2026-01-01T05:02:00.000Z",
      });
      await expect(run(cancelled.readModel, next, routing())).rejects.toThrow("no longer waiting");
    }
    // An uncapped account does not stall on a stale reading after its reset passes.
    const uncappedResumed = await run(armed.readModel, fire(armed.session!.lastErrorAt!, at), {
      ...routing(),
      nowMs: Date.parse(at),
    });
    expect(uncappedResumed.session?.status).toBe("starting");
    expect(uncappedResumed.session?.continueAtReset).toBeUndefined();
  });

  it("cancels a preparing automatic switch cleanly and rejects cancel once running", async () => {
    const armed = await run(makeReadModel(typed(makeThread())), limitHit(true), routing());
    const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
    const preparing = await run(armed.readModel, attempt, routing());
    expect(preparing.readModel.threads[0]?.modelSelection.instanceId).toBe(alternate);
    const cancelled = await run(preparing.readModel, {
      type: "thread.continue-at-reset.set",
      commandId: CommandId.make("cancel-preparing-switch"),
      threadId,
      enabled: false,
      lastErrorAt: attempt.lastErrorAt,
      createdAt: "2026-01-01T00:00:06.000Z",
    });
    const afterCancel = cancelled.readModel.threads[0]!;
    expect(afterCancel.agentRequests.chainEpoch).toBe(
      preparing.readModel.threads[0]!.agentRequests.chainEpoch + 1,
    );
    expect(afterCancel.messages.at(-1)).toMatchObject({ id: attempt.messageId, notSent: true });
    expect(afterCancel.modelSelection.instanceId).toBe(primary);
    expect(afterCancel.session?.status).toBe("ready");
    expect(cancelled.events.some((event) => event.type === "thread.session-stop-requested")).toBe(
      true,
    );
    // Once the provider accepted the turn, cancel must not report false success.
    const running = makeReadModel({
      ...preparing.readModel.threads[0]!,
      session: { ...preparing.session!, status: "running", activeTurnId: TurnId.make("live-turn") },
    });
    await expect(
      run(running, {
        type: "thread.continue-at-reset.set",
        commandId: CommandId.make("cancel-running-switch"),
        threadId,
        enabled: false,
        lastErrorAt: attempt.lastErrorAt,
        createdAt: "2026-01-01T00:00:07.000Z",
      }),
    ).rejects.toThrow("already working again");
  });

  it("re-arms a cut-off preparing switch on restart even after alternate bound, without excluding the untried target", async () => {
    for (const continueAfterUsageLimits of [false, true]) {
      const armed = await run(
        makeReadModel(typed(makeThread())),
        limitHit(continueAfterUsageLimits),
        routing(),
      );
      const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
      const preparing = await run(armed.readModel, attempt, routing());
      // Simulate replacement session B having already bound while still starting (preserving limit stamps).
      const afterBind = makeReadModel({
        ...preparing.readModel.threads[0]!,
        session: { ...preparing.session!, providerInstanceId: alternate },
      });
      const rearmed = await run(afterBind, {
        type: "thread.continue-at-reset.skip",
        commandId: CommandId.make(`restart-rearm-${continueAfterUsageLimits}`),
        threadId,
        messageId: attempt.messageId,
        restoreReset: {
          chainEpoch: afterBind.threads[0]!.agentRequests.chainEpoch,
          detail: "Server restarted before the switch started.",
          rearmSwitch: continueAfterUsageLimits ? "orReset" : "only",
        },
        createdAt: "2026-01-01T00:00:08.000Z",
      });
      expect(rearmed.readModel.threads[0]?.messages.at(-1)?.notSent).toBe(true);
      expect(rearmed.readModel.threads[0]?.modelSelection.instanceId).toBe(primary);
      expect(rearmed.session?.lastErrorUsageLimit?.pendingSwitch).toBe(
        continueAfterUsageLimits ? "orReset" : "only",
      );
      // Even though session.providerInstanceId is already alternate, nextUsageAccount
      // must pick alternate on the re-armed switch instead of falling back to waiting.
      const retried = await run(
        rearmed.readModel,
        fire(rearmed.session!.lastErrorAt!, "2026-01-01T00:00:09.000Z"),
        routing(),
      );
      expect(
        retried.events.find((event) => event.type === "thread.turn-start-requested")?.payload,
      ).toMatchObject({ modelSelection: { instanceId: alternate } });
    }
  });

  it.each([
    { hours: 13, reset: false },
    { hours: 150, reset: true },
  ])(
    "remembers spent accounts through restart when the active account resets in $hours hours",
    async ({ hours, reset }) => {
      const began = await run(
        makeReadModel(typed(makeThread({ messages: [] }))),
        send,
        routing(90),
      );
      const first = limitHit(reset);
      const armed = await run(began.readModel, first, routing());
      const switched = await run(
        armed.readModel,
        fire(first.createdAt, "2026-01-01T00:00:05.000Z"),
        routing(),
      );
      const thread = switched.readModel.threads[0]!;
      expect(thread.sentModels?.primary?.instanceId).toBe(alternate);
      const interrupted = makeReadModel({
        ...thread,
        session: { ...thread.session!, status: "interrupted", providerInstanceId: alternate },
      });
      // The source still looks usable in the snapshot despite the provider's refusal.
      const resumed = await run(
        interrupted,
        {
          type: "thread.restart.continue",
          commandId: CommandId.make("restart-switch"),
          threadId,
          turnId: TurnId.make("cut"),
          participantId: null,
          waitingOnUser: false,
          continueAfterRestart: true,
          messageId: MessageId.make("resume-switch"),
          activityId: EventId.make("resume-note"),
          createdAt: "2026-01-01T00:00:07.000Z",
        },
        routing(89, hours),
      );
      const current = resumed.readModel.threads[0]!;
      expect(current.messages.at(-1)?.trigger).toBe("serverRestart");
      expect(current.sentModels?.primary?.instanceId).toBe(alternate);
      const hit = limitHit(false, "2026-01-01T00:00:10.000Z");
      const ended = await run(
        resumed.readModel,
        { ...hit, session: { ...hit.session, providerInstanceId: alternate } },
        routing(),
      );
      expect(ended.session?.lastErrorUsageLimit).toEqual(hit.usageLimit);
      expect(ended.session?.continueAtReset).toEqual(
        reset ? { resetsAt, at: "2026-01-01T05:01:00.000Z" } : undefined,
      );
    },
  );

  const restart = {
    type: "thread.restart.continue",
    commandId: CommandId.make("restart-attempt"),
    threadId,
    turnId: TurnId.make("cut"),
    participantId: null,
    waitingOnUser: false,
    continueAfterRestart: true,
    messageId: MessageId.make("restart-message"),
    activityId: EventId.make("restart-note"),
    createdAt: now,
  } as const;

  it("leaves a scheduled run a restart continued to the user at a usage limit", async () => {
    const cutRun = (message: Partial<OrchestrationMessage>) => {
      const thread = typed(makeThread());
      return makeReadModel({
        ...thread,
        messages: thread.messages.map(({ composer: _composer, ...entry }) => ({
          ...entry,
          ...message,
        })),
        session: { ...failedSession, status: "interrupted" },
      });
    };
    const endsAtLimit = async (before: OrchestrationReadModel, scheduled: boolean) => {
      const resumed = await run(before, {
        ...restart,
        ...(scheduled ? { scheduledTaskId: ScheduledTaskId.make("task") } : {}),
      });
      expect(resumed.readModel.threads[0]?.messages.at(-1)?.trigger).toBe("serverRestart");
      return run(resumed.readModel, limitHit(true, "2026-01-01T00:00:10.000Z"));
    };
    expect((await endsAtLimit(cutRun({}), true)).session?.continueAtReset).toBeUndefined();
    // Another thread's message waits in the queue, already written.
    const [behind] = cutRun({}).threads;
    const waiting = {
      ...behind!.messages.at(-1)!,
      id: MessageId.make("waiting"),
      fromThread: {
        kind: "report" as const,
        threadId: ThreadId.make("child"),
        title: "Child",
        requestId: ChildRequestId.make("child-request"),
      },
    };
    const withQueue = makeReadModel({
      ...behind!,
      messages: [...behind!.messages, waiting],
      queuedFollowUps: [
        {
          messageId: waiting.id,
          text: waiting.text,
          attachments: [],
          fromThread: waiting.fromThread,
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: now,
        },
      ],
    });
    expect((await endsAtLimit(withQueue, true)).session?.continueAtReset).toBeUndefined();
    // The user's own turn, for comparison.
    const own = await endsAtLimit(cutRun({ composer: "typed" }), false);
    expect(own.session?.continueAtReset).toBeDefined();
  });

  it("continues a scheduled run on its task's model, not the thread's", async () => {
    const thread = makeThread();
    const taskModel = { ...thread.modelSelection, instanceId: alternate };
    const resumed = await run(
      makeReadModel({
        ...thread,
        sentModels: { primary: taskModel },
        session: { ...failedSession, status: "interrupted" },
      }),
      { ...restart, scheduledTaskId: ScheduledTaskId.make("task") },
    );
    expect(
      resumed.events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({ modelSelection: taskModel });
  });

  it.each([
    { then: "its agent got ready", named: null },
    { then: "its turn got a name", named: TurnId.make("late-turn") },
  ])(
    "never continues a scheduled run stopped while it was starting, after $then",
    async ({ named }) => {
      const thread = makeThread();
      const stopped = await run(
        makeReadModel({
          ...thread,
          messages: thread.messages.map(({ composer: _composer, ...entry }) => entry),
          latestTurn: null,
          session: { ...failedSession, status: "starting", lastError: null },
        }),
        {
          type: "thread.turn.interrupt",
          commandId: CommandId.make("stop-starting-run"),
          threadId,
          createdAt: now,
        },
      );
      let { readModel } = stopped;
      for (const activeTurnId of named === null ? [null] : [null, named]) {
        ({ readModel } = await run(readModel, {
          type: "thread.session.set",
          commandId: CommandId.make(`starting-run-${activeTurnId ?? "ready"}`),
          threadId,
          session: {
            ...failedSession,
            status: activeTurnId === null ? "starting" : "running",
            activeTurnId,
            lastError: null,
          },
          createdAt: now,
        }));
      }
      const left = readModel.threads[0]!;
      const resumed = await run(
        makeReadModel({ ...left, session: { ...left.session!, status: "interrupted" } }),
        {
          ...restart,
          turnId: named,
          scheduledTaskId: ScheduledTaskId.make("task"),
          chainEpoch: left.agentRequests.chainEpoch,
        },
      );
      expect(resumed.events.map((event) => event.type)).toEqual(["thread.activity-appended"]);
    },
  );

  it.each(["thread.turn.interrupt", "thread.session.stop"] as const)(
    "%s invalidates a switched restart even after its session is ready",
    async (type) => {
      const before = makeReadModel({
        ...typed(makeThread()),
        session: { ...failedSession, status: "interrupted" },
      });
      const resumed = await run(before, restart, routing());
      const thread = resumed.readModel.threads[0]!;
      expect(thread.messages.at(-1)).toMatchObject({
        trigger: "serverRestart",
        agentModels: { primary: { automaticSwitchFrom: primary } },
      });
      const ready = makeReadModel({
        ...thread,
        session: { ...thread.session!, status: "ready", providerInstanceId: alternate },
      });
      const stopped = await run(ready, {
        type,
        commandId: CommandId.make("stop-restart"),
        threadId,
        createdAt: "2026-01-01T00:00:10.000Z",
      });
      expect(stopped.readModel.threads[0]?.agentRequests.chainEpoch).toBe(
        thread.agentRequests.chainEpoch + 1,
      );
      expect(stopped.session?.continueAtReset).toBeUndefined();
    },
  );

  it("shows the restart interruption when cap checks still refuse the continue", async () => {
    const before = makeReadModel({
      ...typed(makeThread()),
      session: { ...failedSession, status: "interrupted" },
    });
    const refused = await run(before, restart, { ...routing(), providers: [] });
    expect(refused.events).toMatchObject([
      {
        type: "thread.activity-appended",
        payload: {
          activity: {
            kind: "provider.session.restart-interrupted",
            payload: { detail: expect.stringContaining("No compatible account") },
          },
        },
      },
    ]);
  });

  it("honors Stop and session stop before a pending switch fires", async () => {
    for (const type of ["thread.turn.interrupt", "thread.session.stop"] as const) {
      const armed = await run(makeReadModel(typed(makeThread())), limitHit(true), routing());
      expect(armed.session?.lastErrorUsageLimit?.pendingSwitch).toBe("orReset");
      const stopped = await run(armed.readModel, {
        type,
        threadId,
        commandId: CommandId.make("stop-switch"),
        createdAt: "2026-01-01T00:00:05.000Z",
      });
      expect(stopped.session?.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
      expect(stopped.session?.continueAtReset).toBeUndefined();
      await expect(
        run(
          stopped.readModel,
          fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:06.000Z"),
          routing(),
        ),
      ).rejects.toThrow("no longer waiting");
    }
  });

  it("carries Fable 5.2 Max and Ultracode through a switch and waits at the end of the chain", async () => {
    const slug = "claude-fable-5-2";
    const modelSelection = {
      instanceId: primary,
      model: slug,
      options: [
        { id: "effort", value: "max" },
        { id: "ultracode", value: true },
      ],
    };
    const snapshot = {
      ...routing(),
      providers: routing().providers.map((provider) => ({
        ...provider,
        models: [{ ...provider.models[0]!, slug, capabilities: getClaudeModelCapabilities(slug) }],
      })),
    };
    const armed = await run(
      makeReadModel(typed(makeThread({ modelSelection }))),
      limitHit(true),
      snapshot,
    );
    const switched = await run(
      armed.readModel,
      fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z"),
      snapshot,
    );
    expect(switched.readModel.threads[0]!.messages.at(-1)!.agentModels?.primary).toMatchObject({
      automaticSwitchFrom: primary,
      resetAfterSwitch: resetsAt,
      modelSelection: { ...modelSelection, instanceId: alternate },
    });
    const hit = limitHit(true, "2026-01-01T00:00:10.000Z");
    const ended = await run(
      switched.readModel,
      { ...hit, session: { ...hit.session, providerInstanceId: alternate } },
      snapshot,
    );
    expect(ended.session?.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
    expect(ended.session?.continueAtReset).toEqual({ resetsAt, at: "2026-01-01T05:01:00.000Z" });
  });

  it("keeps an explicit thread reset armed across an account change even with the global setting off", async () => {
    const first = limitHit(false);
    const limited = await run(makeReadModel(typed(makeThread())), first);
    const waiting = await run(limited.readModel, {
      type: "thread.continue-at-reset.set",
      commandId: CommandId.make("retry-once"),
      threadId,
      enabled: true,
      lastErrorAt: first.createdAt,
      createdAt: "2026-01-01T00:00:05.000Z",
    });
    const switched = await run(
      waiting.readModel,
      fire(first.createdAt, "2026-01-01T05:01:00.000Z"),
      routing(),
    );
    expect(switched.readModel.threads[0]?.messages.at(-1)?.trigger).toBe("accountSwitch");
    const hit = limitHit(false, "2026-01-01T05:02:00.000Z");
    const next = "2026-01-01T10:00:00.000Z";
    const ended = await run(
      switched.readModel,
      {
        ...hit,
        usageLimit: { ...hit.usageLimit, resetsAt: next },
        session: { ...hit.session, providerInstanceId: alternate },
      },
      routing(),
    );
    expect(ended.session?.continueAtReset).toEqual({
      resetsAt: next,
      at: "2026-01-01T10:01:00.000Z",
    });
  });

  it("restores only a consented, still-current switch before dispatch", async () => {
    const before = makeReadModel(typed(makeThread()));
    const first = limitHit(true);
    const armed = await run(before, first, routing());
    const attempt = fire(first.createdAt, "2026-01-01T00:00:05.000Z");
    const switched = await run(armed.readModel, attempt, routing());
    const refuse = refuseSwitch(threadId, attempt.messageId);
    const restored = await run(switched.readModel, refuse);
    const messages = restored.readModel.threads[0]!.messages;
    expect(messages.at(-1)).toMatchObject({ id: attempt.messageId, notSent: true });
    expect(restored.readModel.threads[0]!.sentModels?.primary).toEqual(makeThread().modelSelection);
    expect(restored.session).toMatchObject({
      status: "ready",
      lastError: refuse.restoreReset.detail,
      lastErrorAt: refuse.createdAt,
      continueAtReset: { resetsAt, at: "2026-01-01T05:01:00.000Z" },
    });
    expect(restored.session?.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
    expect(restored.events.some((event) => event.type === "thread.turn-start-requested")).toBe(
      false,
    );
    await expect(run(restored.readModel, refuse)).rejects.toThrow();
    const noConsent = await run(before, limitHit(false), routing());
    const only = await run(noConsent.readModel, attempt, routing());
    await expect(run(only.readModel, refuse)).rejects.toThrow("cannot return");
    for (const type of ["thread.turn.interrupt", "thread.session.stop"] as const) {
      const stopped = await run(switched.readModel, {
        type,
        threadId,
        commandId: CommandId.make("stop-preparation"),
        createdAt: "2026-01-01T00:00:12.000Z",
      });
      await expect(run(stopped.readModel, refuse)).rejects.toThrow("cannot return");
    }
    const superseded = await run(switched.readModel, {
      ...send,
      createdAt: "2026-01-01T00:00:12.000Z",
    });
    expect(superseded.readModel.threads[0]?.queuedFollowUps).toMatchObject([
      { messageId: send.message.messageId, overtakes: attempt.messageId },
    ]);
    await expect(run(superseded.readModel, refuse)).rejects.toThrow("cannot return");
    const running = makeReadModel({
      ...switched.readModel.threads[0]!,
      session: { ...switched.session!, status: "running", activeTurnId: TurnId.make("accepted") },
    });
    await expect(run(running, refuse)).rejects.toThrow("cannot return");
    await expect(run(switched.readModel, { ...refuse, createdAt: resetsAt })).rejects.toThrow(
      "cannot return",
    );
  });

  it("requires shared history to return after preparing the other account but refusing the send", async () => {
    const armed = await run(makeReadModel(typed(makeThread())), limitHit(true), routing());
    const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
    const switched = await run(armed.readModel, attempt, routing());
    const prepared = makeReadModel({
      ...switched.readModel.threads[0]!,
      session: {
        ...switched.session!,
        status: "ready",
        providerInstanceId: alternate,
        lastError: null,
      },
    });
    const refusal = refuseSwitch(threadId, attempt.messageId);
    const restored = await run(prepared, refusal);
    expect(restored.session?.providerInstanceId).toBe(alternate);
    expect(restored.session?.lastErrorUsageLimit?.retryInstanceId).toBe(primary);
    const retry = fire(refusal.createdAt, "2026-01-01T05:01:00.000Z");
    const resumed = await run(restored.readModel, retry, routing(90));
    expect(resumed.session?.lastErrorUsageLimit?.retryInstanceId).toBeUndefined();
    expect(
      resumed.events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({
      modelSelection: makeThread().modelSelection,
      requireSharedHistory: true,
      usageBinding: { sourceInstanceId: alternate },
    });
    expect(resumed.readModel.threads[0]?.messages.at(-1)?.trigger).toBe("usageLimitReset");
    // The alternate can become eligible again, but its unsent attempt
    // never established conversation history for the resumed turn.
    const sameRuntime = await run(restored.readModel, retry, routing());
    expect(
      sameRuntime.events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({
      modelSelection: { ...makeThread().modelSelection, instanceId: alternate },
      requireSharedHistory: true,
      usageBinding: { sourceInstanceId: primary },
    });
    expect(sameRuntime.readModel.threads[0]?.messages.at(-1)).toMatchObject({
      trigger: "accountSwitch",
      agentModels: { primary: { automaticSwitchFrom: primary } },
    });
    for (const snapshot of [
      null,
      { ...routing(90), accounts: [{ instanceId: primary }] },
      { blocked: [alternate] },
    ]) {
      const waiting = await run(restored.readModel, retry, snapshot);
      expect(waiting.session?.lastErrorUsageLimit?.retryInstanceId).toBe(primary);
      expect(waiting.session?.continueAtReset?.at).toBe("2026-01-01T05:06:00.000Z");
      expect(waiting.events.map((event) => event.type)).toEqual(["thread.continue-at-reset-set"]);
    }
  });

  it("returns to a login that is only a backup once its limit has reset", async () => {
    const lists = {
      accounts: [{ instanceId: alternate, capPercent: 90 }],
      backups: [makeThread().modelSelection],
    };
    const before = makeReadModel(typed(makeThread()));
    const armed = await run(before, limitHit(true), { ...routing(), ...lists });
    const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
    const switched = await run(armed.readModel, attempt, { ...routing(), ...lists });
    const prepared = makeReadModel({
      ...switched.readModel.threads[0]!,
      session: {
        ...switched.session!,
        status: "ready",
        providerInstanceId: alternate,
        lastError: null,
      },
    });
    const refusal = refuseSwitch(threadId, attempt.messageId);
    const restored = await run(prepared, refusal);

    const due = fire(refusal.createdAt, "2026-01-01T05:01:00.000Z");
    const { events } = await run(restored.readModel, due, { ...routing(90), ...lists });

    expect(
      events.find((event) => event.type === "thread.turn-start-requested")?.payload,
    ).toMatchObject({
      modelSelection: makeThread().modelSelection,
      requireSharedHistory: true,
      usageBinding: { sourceInstanceId: alternate, accountPick: "return" },
    });
  });

  it("move commands cancel both pending and preparing automatic switches", async () => {
    const common = {
      threadId,
      commandId: CommandId.make("move-with-switch"),
      target: { environmentId: EnvironmentId.make("another"), label: "Another computer" },
      agent: makeThread().modelSelection,
      createdAt: "2026-01-01T00:00:06.000Z",
    };
    for (const type of ["thread.move.queue", "thread.move.start"] as const) {
      const armed = await run(makeReadModel(typed(makeThread())), limitHit(true), routing());
      const moved = await run(
        armed.readModel,
        type === "thread.move.queue"
          ? {
              ...common,
              type,
              requestId: ThreadMoveRequestId.make("move-request"),
              mode: "when-done",
              requestedBy: { kind: "user" },
            }
          : { ...common, type, transferId: ThreadMoveId.make("move-start") },
      );
      expect(moved.session?.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
      expect(moved.session?.continueAtReset).toBeUndefined();
    }
    // Stop-and-move while a switch is preparing bumps chainEpoch and marks the message notSent.
    const armed = await run(makeReadModel(typed(makeThread())), limitHit(true), routing());
    const attempt = fire(armed.session!.lastErrorAt!, "2026-01-01T00:00:05.000Z");
    const preparing = await run(armed.readModel, attempt, routing());
    const stopNow = await run(preparing.readModel, {
      ...common,
      type: "thread.move.queue",
      requestId: ThreadMoveRequestId.make("move-stop-now"),
      mode: "stop-now",
      requestedBy: { kind: "user" },
    });
    expect(stopNow.readModel.threads[0]?.agentRequests.chainEpoch).toBe(
      preparing.readModel.threads[0]!.agentRequests.chainEpoch + 1,
    );
    expect(stopNow.readModel.threads[0]?.messages.at(-1)).toMatchObject({
      id: attempt.messageId,
      notSent: true,
    });
    // Switching a queued when-done move to stop-now also cancels a preparing switch.
    const queuedWhenDone = await run(preparing.readModel, {
      ...common,
      type: "thread.move.queue",
      requestId: ThreadMoveRequestId.make("move-when-done"),
      mode: "when-done",
      requestedBy: { kind: "user" },
    });
    const escalated = await run(queuedWhenDone.readModel, {
      type: "thread.move.set-mode",
      commandId: CommandId.make("move-escalate"),
      threadId,
      requestId: ThreadMoveRequestId.make("move-when-done"),
      mode: "stop-now",
      createdAt: "2026-01-01T00:00:07.000Z",
    });
    expect(escalated.readModel.threads[0]?.agentRequests.chainEpoch).toBe(
      queuedWhenDone.readModel.threads[0]!.agentRequests.chainEpoch + 1,
    );
    expect(escalated.readModel.threads[0]?.messages.at(-1)?.notSent).toBe(true);
  });

  it("never accepts a switch marker from a provider or rearms a cancelled failure", async () => {
    const before = makeReadModel(typed(makeThread()));
    const hit = limitHit(false);
    const reported = {
      ...hit.usageLimit,
      pendingSwitch: "orReset" as const,
      retryInstanceId: alternate,
    };
    const repeated = {
      ...hit,
      session: { ...hit.session, lastErrorUsageLimit: reported },
      usageLimit: reported,
    };
    const off = await run(before, repeated);
    expect(off.session?.lastErrorUsageLimit).toEqual(hit.usageLimit);
    const waiting = await run(before, hit, routing());
    const again = await run(waiting.readModel, repeated);
    expect(again.session?.lastErrorUsageLimit?.pendingSwitch).toBe("only");
    const cancelled = await run(again.readModel, {
      type: "thread.continue-at-reset.set",
      commandId: CommandId.make("cancel-before-another-reading"),
      threadId,
      lastErrorAt: hit.createdAt,
      enabled: false,
      createdAt: "2026-01-01T00:00:05.000Z",
    });
    const later = await run(cancelled.readModel, repeated, routing());
    expect(later.session?.lastErrorUsageLimit).toEqual(hit.usageLimit);
    expect(later.session?.continueAtReset).toBeUndefined();
  });

  it("clears the switch when the user explicitly chooses a reset or archives the thread", async () => {
    const hit = limitHit(false);
    const waiting = await run(makeReadModel(typed(makeThread())), hit, routing());
    const chosen = await run(waiting.readModel, {
      type: "thread.continue-at-reset.set",
      commandId: CommandId.make("switch-to-reset"),
      threadId,
      lastErrorAt: hit.createdAt,
      enabled: true,
      createdAt: "2026-01-01T00:00:05.000Z",
    });
    expect(chosen.session?.lastErrorUsageLimit).toEqual(hit.usageLimit);
    expect(chosen.session?.continueAtReset).toEqual({ resetsAt, at: "2026-01-01T05:01:00.000Z" });
    const archived = await run(waiting.readModel, {
      type: "thread.archive",
      commandId: CommandId.make("archive-before-switch"),
      threadId,
    });
    expect(archived.session?.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
    await expect(
      run(archived.readModel, fire(hit.createdAt, "2026-01-01T00:00:06.000Z"), routing()),
    ).rejects.toThrow("no longer waiting");
  });

  it("leaves an unknown reset, a stopped turn, and a busy session alone", async () => {
    const hit = limitHit(false);
    const before = makeReadModel(typed(makeThread()));
    const unknown = await run(
      before,
      { ...hit, usageLimit: { window: "weekly", resetsAt: null } },
      routing(),
    );
    expect(unknown.session?.continueAtReset).toBeUndefined();
    expect(unknown.session?.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
    const stopped = await run(
      makeReadModel({
        ...typed(makeThread()),
        session: {
          ...failedSession,
          status: "running",
          activeTurnId: TurnId.make("interrupted"),
          stopRequestedTurnId: TurnId.make("interrupted"),
        },
      }),
      hit,
      routing(),
    );
    expect(stopped.session?.continueAtReset).toBeUndefined();
    expect(stopped.session?.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
    const approval = {
      id: EventId.make("open-approval"),
      kind: "approval.requested",
      tone: "approval" as const,
      summary: "Needs you",
      payload: { requestId: "open" },
      turnId: null,
      createdAt: now,
    };
    const busy = await run(
      makeReadModel({ ...typed(makeThread()), activities: [approval] }),
      hit,
      routing(),
    );
    expect(busy.session?.continueAtReset).toBeUndefined();
    expect(busy.session?.lastErrorUsageLimit).toEqual(hit.usageLimit);
  });

  describe("a switch background work holds back", () => {
    const stoppedWorking = (settingOn: boolean, snapshot = routing()) => {
      const hit = limitHit(settingOn);
      return run(
        makeReadModel(typed(makeThread())),
        { ...hit, session: { ...hit.session, pendingBackgroundTaskCount: 2 } },
        snapshot,
      );
    };
    // As ingestion records a task that ended: the same failure, with fewer tasks left.
    const tasksLeft = (
      stopped: Awaited<ReturnType<typeof run>>,
      count: number,
      at = "2026-01-01T00:01:00.000Z",
    ) =>
      run(stopped.readModel, {
        type: "thread.session.set",
        commandId: CommandId.make(`tasks-left-${count}`),
        threadId,
        session: { ...stopped.session!, pendingBackgroundTaskCount: count, updatedAt: at },
        createdAt: at,
      });

    it.each([
      { settingOn: false, wait: undefined, mode: "only" },
      { settingOn: true, wait: { resetsAt, at: "2026-01-01T05:01:00.000Z" }, mode: "orReset" },
    ])("goes ahead when that work ends, with the setting $settingOn", async (expected) => {
      const stopped = await stoppedWorking(expected.settingOn);
      expect(stopped.session?.continueAtReset).toEqual(expected.wait);
      const oneLeft = await tasksLeft(stopped, 1);
      expect(oneLeft.session?.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
      expect(oneLeft.session?.continueAtReset).toEqual(expected.wait);

      const ended = await tasksLeft(oneLeft, 0);
      expect(ended.session?.lastErrorUsageLimit).toEqual({
        window: "session",
        resetsAt,
        pendingSwitch: expected.mode,
      });
      expect(ended.session?.continueAtReset).toBeUndefined();
      const switched = await run(
        ended.readModel,
        fire(ended.session!.lastErrorAt!, "2026-01-01T00:01:01.000Z"),
        routing(),
      );
      expect(
        switched.events.find((event) => event.type === "thread.turn-start-requested")?.payload,
      ).toMatchObject({ modelSelection: { instanceId: alternate } });
    });

    const chosen = { threadId, createdAt: "2026-01-01T00:00:30.000Z" };
    const failure = { lastErrorAt: "2026-01-01T00:00:04.000Z" };
    it.each<{ name: string; settingOn: boolean; command: OrchestrationCommand; waits?: true }>([
      {
        name: "Continue at reset turned on",
        settingOn: false,
        command: {
          ...chosen,
          ...failure,
          type: "thread.continue-at-reset.set",
          commandId: CommandId.make("choose-reset"),
          enabled: true,
        },
        waits: true,
      },
      {
        name: "Continue at reset turned off",
        settingOn: true,
        command: {
          ...chosen,
          ...failure,
          type: "thread.continue-at-reset.set",
          commandId: CommandId.make("cancel-reset"),
          enabled: false,
        },
      },
      {
        name: "the notice closed",
        settingOn: false,
        command: {
          ...chosen,
          ...failure,
          type: "thread.error.dismiss",
          commandId: CommandId.make("close-notice"),
          lastError: limitText,
        },
      },
      {
        name: "Stop",
        settingOn: false,
        command: {
          ...chosen,
          type: "thread.turn.interrupt",
          commandId: CommandId.make("stop-work"),
        },
      },
      {
        name: "the session stopped",
        settingOn: false,
        command: {
          ...chosen,
          type: "thread.session.stop",
          commandId: CommandId.make("stop-session"),
        },
      },
      {
        name: "the thread archived",
        settingOn: false,
        command: {
          type: "thread.archive",
          commandId: CommandId.make("archive-held"),
          threadId,
        },
      },
    ])("stays off after $name", async ({ settingOn, command, waits }) => {
      const stopped = await stoppedWorking(settingOn);
      const left = await run(stopped.readModel, command, routing());
      const ended = await tasksLeft(left, 0);
      expect(ended.session?.lastErrorUsageLimit).toEqual({ window: "session", resetsAt });
      expect(ended.session?.continueAtReset != null).toBe(waits === true);
    });

    it.each([{ settingOn: false }, { settingOn: true }])(
      "stays off after a queued move taken back, with the setting $settingOn",
      async ({ settingOn }) => {
        const stopped = await stoppedWorking(settingOn);
        const requestId = ThreadMoveRequestId.make("held-move");
        const queued = await run(stopped.readModel, {
          ...chosen,
          type: "thread.move.queue",
          commandId: CommandId.make("queue-held-move"),
          requestId,
          target: { environmentId: EnvironmentId.make("another"), label: "Another computer" },
          agent: makeThread().modelSelection,
          mode: "when-done",
          requestedBy: { kind: "user" },
        });
        const waiting = await run(queued.readModel, {
          ...chosen,
          type: "thread.move.unqueue",
          commandId: CommandId.make("take-back-held-move"),
          requestId,
        });
        const ended = await tasksLeft(waiting, 0);
        expect(ended.session?.lastErrorUsageLimit).toEqual({ window: "session", resetsAt });
        expect(ended.session?.continueAtReset).toEqual(stopped.session?.continueAtReset);
      },
    );

    it("leaves the thread stopped when no account had room, or its own limit reset first", async () => {
      const full = await tasksLeft(await stoppedWorking(false, routing(90)), 0);
      expect(full.session?.lastErrorUsageLimit).toEqual({ window: "session", resetsAt });
      const late = await tasksLeft(await stoppedWorking(false), 0, "2026-01-01T05:00:00.000Z");
      expect(late.session?.lastErrorUsageLimit).toEqual({ window: "session", resetsAt });
      expect(late.session?.continueAtReset).toBeUndefined();
    });
  });

  it("waits for a limit the user's own turn hit only when the setting is on", async () => {
    const off = await run(makeReadModel(typed(makeThread())), limitHit(false));
    expect(off.session?.lastErrorUsageLimit).toEqual({ window: "session", resetsAt });
    expect(off.session?.continueAtReset).toBeUndefined();

    const on = await run(makeReadModel(typed(makeThread())), limitHit(true));
    expect(on.session?.continueAtReset).toEqual({ resetsAt, at: "2026-01-01T05:01:00.000Z" });

    // A question card's answer comes from the user's device, without a composer.
    const answered = typed(makeThread());
    const card = await run(
      makeReadModel({
        ...answered,
        messages: answered.messages.map(({ composer: _composer, ...message }) => ({
          ...message,
          sentFrom: { kind: "phone" as const },
        })),
      }),
      limitHit(true),
    );
    expect(card.session?.continueAtReset).toEqual({ resetsAt, at: "2026-01-01T05:01:00.000Z" });

    // A turn another thread's agent asked for doesn't belong to the user.
    const requested = await run(makeReadModel(makeThread({ session: null })), limitHit(true));
    expect(requested.session?.continueAtReset).toBeUndefined();
  });

  it("continues with a new message at reset, unless the user sent one first", async () => {
    const armed = await run(makeReadModel(typed(makeThread())), limitHit(true));
    const lastErrorAt = armed.session?.lastErrorAt ?? "";

    const continued = await run(armed.readModel, fire(lastErrorAt, "2026-01-01T05:01:30.000Z"));
    expect(continued.session?.continueAtReset).toBeUndefined();
    expect(continued.session?.status).toBe("starting");
    const sent = continued.readModel.threads[0]?.messages.at(-1);
    expect(sent).toMatchObject({
      role: "user",
      text: "Continue where you left off.",
      trigger: "usageLimitReset",
    });
    expect(continued.events.map((event) => event.type)).toContain("thread.turn-start-requested");

    // The user's own message lands first: the wait is over and the fire refused.
    const userSent = await run(armed.readModel, {
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-user-send"),
      threadId,
      message: {
        messageId: MessageId.make("message-user-3"),
        role: "user",
        text: "keep going",
        attachments: [],
      },
      runtimeMode: "full-access",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: "2026-01-01T05:01:00.000Z",
    });
    expect(userSent.session?.continueAtReset).toBeUndefined();
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: fire(lastErrorAt, "2026-01-01T05:01:30.000Z"),
          readModel: userSent.readModel,
        }),
      ),
    ).rejects.toThrow("no longer waiting");
  });

  it("continues before the wait's time only for a limit that reset early", async () => {
    const armed = await run(makeReadModel(typed(makeThread())), limitHit(true));
    const lastErrorAt = armed.session?.lastErrorAt ?? "";
    const beforeReset = fire(lastErrorAt, "2026-01-01T03:00:00.000Z");
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({ command: beforeReset, readModel: armed.readModel }),
      ),
    ).rejects.toThrow("no longer waiting");

    const continued = await run(armed.readModel, { ...beforeReset, resetEarly: true });
    expect(continued.session?.continueAtReset).toBeUndefined();
    expect(continued.session?.status).toBe("starting");
    expect(continued.readModel.threads[0]?.messages.at(-1)).toMatchObject({
      text: "Continue where you left off.",
      trigger: "usageLimitReset",
    });
  });

  it("lets the user's message overtake a continue on its way, never both", async () => {
    const armed = await run(makeReadModel(typed(makeThread())), limitHit(true));
    const continued = await run(
      armed.readModel,
      fire(armed.session?.lastErrorAt ?? "", "2026-01-01T05:01:30.000Z"),
    );
    const continueId = MessageId.make("message-continue-2026-01-01T05:01:30.000Z");
    const userSend = (createdAt: string) =>
      ({
        type: "thread.turn.start",
        commandId: CommandId.make(`cmd-user-${createdAt}`),
        threadId,
        message: {
          messageId: MessageId.make(`message-user-${createdAt}`),
          role: "user",
          text: "actually, stop and fix the tests",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        composer: "typed",
        createdAt,
      }) as const;

    // Still starting: the user's message waits, marked to overtake it; no second start.
    const starting = await run(continued.readModel, userSend("2026-01-01T05:01:31.000Z"));
    expect(starting.events.map((event) => event.type)).not.toContain("thread.turn-start-requested");
    const queued = starting.readModel.threads[0]?.queuedFollowUps ?? [];
    expect(queued).toMatchObject([{ overtakes: continueId }]);

    // The continue never reached the agent: it is marked not sent.
    const skipped = await run(starting.readModel, {
      type: "thread.continue-at-reset.skip",
      commandId: CommandId.make("cmd-skip"),
      threadId,
      messageId: continueId,
      createdAt: "2026-01-01T05:01:32.000Z",
    });
    expect(skipped.readModel.threads[0]?.messages.find((m) => m.id === continueId)).toMatchObject({
      notSent: true,
    });

    // It did reach the agent and its turn runs: the queued message is steered in.
    const steered = await run(starting.readModel, {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("cmd-steer-overtaking"),
      threadId,
      messageId: MessageId.make("message-user-2026-01-01T05:01:31.000Z"),
      steerIntoTurnId: TurnId.make("turn-continue"),
      createdAt: "2026-01-01T05:01:33.000Z",
    });
    expect(
      steered.events.find((event) => event.type === "thread.follow-up-submitted")?.payload,
    ).toMatchObject({
      turnId: TurnId.make("turn-continue"),
      text: "actually, stop and fix the tests",
    });

    // Sent while the continue's turn already runs: a steer into that turn.
    const running = {
      ...continued.readModel,
      threads: continued.readModel.threads.map((thread) => ({
        ...thread,
        session:
          thread.session === null
            ? null
            : {
                ...thread.session,
                status: "running" as const,
                activeTurnId: TurnId.make("turn-continue"),
              },
      })),
    };
    const late = await run(running, userSend("2026-01-01T05:01:40.000Z"));
    expect(late.events.map((event) => event.type)).toContain("thread.follow-up-submitted");
    expect(late.events.map((event) => event.type)).not.toContain("thread.turn-start-requested");
  });

  it("steers an overtaking message with the pick and modes it waits under", async () => {
    const armed = await run(makeReadModel(typed(makeThread())), limitHit(true));
    const continued = await run(
      armed.readModel,
      fire(armed.session?.lastErrorAt ?? "", "2026-01-01T05:01:30.000Z"),
    );
    const waitsUnder = {
      modelSelection: { instanceId: ProviderInstanceId.make("codex_other"), model: "gpt-6-astra" },
      runtimeMode: "approval-required",
      interactionMode: "plan",
    } as const;
    const messageId = MessageId.make("overtaking");
    const waiting = await run(continued.readModel, {
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-overtaking"),
      threadId,
      message: { messageId, role: "user", text: "fix the tests", attachments: [] },
      ...waitsUnder,
      composer: "typed",
      createdAt: "2026-01-01T05:01:31.000Z",
    });

    const { events } = await run(waiting.readModel, {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("cmd-steer-picked"),
      threadId,
      messageId,
      steerIntoTurnId: TurnId.make("turn-continue"),
      createdAt: "2026-01-01T05:01:33.000Z",
    });

    // One that misses the turn is queued again from this event alone.
    expect(
      events.find((event) => event.type === "thread.follow-up-submitted")?.payload,
    ).toMatchObject(waitsUnder);
  });

  it("keeps a continued thread going after its next limit, without the setting", async () => {
    const armed = await run(makeReadModel(typed(makeThread())), limitHit(true));
    const continued = await run(
      armed.readModel,
      fire(armed.session?.lastErrorAt ?? "", "2026-01-01T05:01:30.000Z"),
    );
    const again = await run(continued.readModel, {
      ...limitHit(false, "2026-01-01T05:30:00.000Z"),
      usageLimit: { window: "weekly", resetsAt: "2026-01-03T00:00:00.000Z" },
    });
    expect(again.session?.continueAtReset).toEqual({
      resetsAt: "2026-01-03T00:00:00.000Z",
      at: "2026-01-03T00:01:00.000Z",
    });
  });

  it("turned on after the reset passed, continues at the next check; archiving ends the wait", async () => {
    const hit = await run(makeReadModel(typed(makeThread())), limitHit(false));
    const lastErrorAt = hit.session?.lastErrorAt ?? "";
    const late = await run(hit.readModel, {
      type: "thread.continue-at-reset.set",
      commandId: CommandId.make("cmd-switch-on"),
      threadId,
      lastErrorAt,
      enabled: true,
      createdAt: "2026-01-01T06:00:00.000Z",
    });
    expect(late.session?.continueAtReset).toEqual({ resetsAt, at: "2026-01-01T06:00:00.000Z" });

    const archived = await run(late.readModel, {
      type: "thread.archive",
      commandId: CommandId.make("cmd-archive"),
      threadId,
    });
    expect(archived.session?.continueAtReset).toBeUndefined();
  });
});

describe("a usage limit pauses a thread an agent started", () => {
  const parentId = ThreadId.make("thread-parent");
  const childId = ThreadId.make("thread-child");
  const requestId = ChildRequestId.make("request-1");
  const askId = MessageId.make("message-ask");
  const turnId = TurnId.make("turn-child-1");
  const limitText = "You've hit your session limit";
  const resetsAt = "2026-01-01T05:00:00.000Z";
  const running: OrchestrationSession = {
    ...failedSession,
    threadId: childId,
    status: "running",
    activeTurnId: turnId,
    lastError: null,
  };

  function model(
    overrides: {
      readonly requestStatus?: "queued" | "running" | "awaiting_background";
      readonly typed?: boolean;
      readonly answeringTurnId?: TurnId;
    } = {},
  ): OrchestrationReadModel {
    const parent = makeThread({
      id: parentId,
      title: "Parent",
      session: null,
      messages: [],
      latestTurn: null,
      childRequests: {
        ...EMPTY_CHILD_REQUEST_STATE,
        open: [
          {
            requestId,
            batchId: ChildRequestBatchId.make("batch-1"),
            kind: "send",
            from: { participantId: null },
            callerTurnId: TurnId.make("parent-turn"),
            deliveryEpoch: 0,
            status: overrides.requestStatus ?? "running",
            childThreadId: childId,
            childMessageId: askId,
            ...(overrides.answeringTurnId ? { answeringTurnId: overrides.answeringTurnId } : {}),
            ...(overrides.requestStatus === "awaiting_background"
              ? { candidateTurnId: turnId }
              : {}),
            createdAt: now,
          },
        ],
      },
    });
    const child = makeThread({
      id: childId,
      title: "Child",
      parentThreadId: parentId,
      attachedToParent: true,
      session: running,
      latestTurn: {
        turnId,
        state: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        assistantMessageId: null,
      },
      messages: [
        {
          id: askId,
          role: "user",
          text: "Write the changelog.",
          ...(overrides.typed
            ? { composer: "typed" as const }
            : { fromThread: { threadId: parentId, requestId, kind: "request" as const } }),
          turnId: null,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    return { ...makeReadModel(parent), threads: [parent, child] };
  }

  const run = async (
    readModel: OrchestrationReadModel,
    command: OrchestrationCommand,
    snapshot: UsageRoutingSnapshot | null = null,
  ) => {
    const decided = await decideWithUsage(readModel, command, snapshot);
    const events = Array.isArray(decided) ? decided : [decided];
    let projected = readModel;
    for (const event of events) {
      projected = await Effect.runPromise(
        projectEvent(projected, { ...event, sequence: projected.snapshotSequence + 1 }),
      );
      projected = { ...projected, snapshotSequence: projected.snapshotSequence + 1 };
    }
    return { events, readModel: projected };
  };
  const threadIn = (readModel: OrchestrationReadModel, id: ThreadId) =>
    readModel.threads.find((entry) => entry.id === id)!;
  const openRequests = (readModel: OrchestrationReadModel) =>
    threadIn(readModel, parentId).childRequests.open;
  const limitHit = (settingOn: boolean, at = "2026-01-01T00:00:04.000Z") =>
    ({
      type: "thread.session.set",
      commandId: CommandId.make(`cmd-limit-${at}`),
      threadId: childId,
      session: {
        ...running,
        status: "error",
        activeTurnId: null,
        lastError: limitText,
        updatedAt: at,
      },
      usageLimit: { window: "session", resetsAt },
      continueAfterUsageLimits: settingOn,
      createdAt: at,
    }) as const;
  const turnEnded = (readModel: OrchestrationReadModel, pendingMessageId: MessageId) =>
    childDeliveryForTurnEnd({
      owned: openRequests(readModel),
      child: threadIn(readModel, childId),
      end: { turnId, outcome: "failed", error: limitText },
      pendingMessageId,
      awaitedBackgroundTaskCount: 0,
    });

  it("remembers all attempts when a queued child request needs three accounts", async () => {
    const before = model({ requestStatus: "queued" });
    const queued = {
      ...before,
      threads: before.threads.map((child) =>
        child.id !== childId
          ? child
          : {
              ...child,
              session: null,
              latestTurn: null,
              queuedFollowUps: [
                {
                  messageId: askId,
                  text: child.messages[0]!.text,
                  attachments: [],
                  fromThread: { kind: "request" as const, requestId, threadId: parentId },
                  runtimeMode: child.runtimeMode,
                  interactionMode: child.interactionMode,
                  createdAt: now,
                },
              ],
            },
      ),
    };
    const drained = await run(
      queued,
      {
        type: "thread.follow-up.send-queued",
        commandId: CommandId.make("child-drain"),
        threadId: childId,
        messageId: askId,
        createdAt: now,
      },
      routing(90),
    );
    const pool = routing();
    const third = ProviderInstanceId.make("third");
    const snapshot = {
      ...pool,
      accounts: [...pool.accounts, { instanceId: third }],
      providers: [
        ...pool.providers,
        {
          ...pool.providers[0]!,
          instanceId: third,
          auth: { status: "authenticated" as const, email: "third@example.invalid" },
        },
      ],
    };
    let current = drained.readModel;
    for (const [index, id] of [primary, alternate, third].entries()) {
      const child = threadIn(current, childId);
      const hit = limitHit(false, "2026-01-01T00:00:" + (10 + index * 2) + ".000Z");
      const stopped = await run(
        current,
        {
          ...hit,
          session: { ...hit.session, providerInstanceId: id },
        },
        snapshot,
      );
      const session = threadIn(stopped.readModel, childId).session!;
      if (id === alternate) {
        // With background work left the parent's request fails now, so no later switch may run it.
        const working = await run(
          current,
          {
            ...hit,
            session: { ...hit.session, providerInstanceId: id, pendingBackgroundTaskCount: 1 },
          },
          snapshot,
        );
        const left = threadIn(working.readModel, childId).session;
        expect(left?.lastErrorUsageLimit?.switchAfterWork).toBeUndefined();
      }
      if (id === third) {
        expect(session.continueAtReset).toBeUndefined();
        expect(session.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
        break;
      }
      expect(session.lastErrorUsageLimit?.pendingSwitch).toBe("only");
      const fired = await run(
        stopped.readModel,
        {
          type: "thread.continue-at-reset.fire",
          threadId: childId,
          commandId: CommandId.make("child-switch-" + index),
          messageId: MessageId.make("child-continue-" + index),
          lastErrorAt: session.lastErrorAt!,
          createdAt: "2026-01-01T00:00:" + (11 + index * 2) + ".000Z",
        },
        snapshot,
      );
      current = fired.readModel;
      expect(openRequests(current)).toHaveLength(1);
      expect(
        threadIn(current, childId).messages.at(-1)?.agentModels?.primary?.modelSelection.instanceId,
      ).toBe(id === primary ? alternate : third);
      expect(child.messages.at(-1)?.agentModels?.primary?.modelSelection.instanceId).toBe(id);
    }
  });

  it("automatically switches an attached helper without settling or duplicating the parent's request", async () => {
    const armed = await run(model({ answeringTurnId: turnId }), limitHit(false), routing());
    const session = threadIn(armed.readModel, childId).session!;
    expect(session.lastErrorUsageLimit?.pendingSwitch).toBe("only");
    expect(turnEnded(armed.readModel, askId)).toBeNull();
    const messageId = MessageId.make("automatic-continue");
    const fired = await run(
      armed.readModel,
      {
        type: "thread.continue-at-reset.fire",
        commandId: CommandId.make("automatic"),
        threadId: childId,
        lastErrorAt: session.lastErrorAt!,
        messageId,
        createdAt: "2026-01-01T00:00:10.000Z",
      },
      routing(),
    );
    expect(openRequests(fired.readModel)).toMatchObject([
      { requestId, status: "running", childMessageId: messageId },
    ]);
    const child = threadIn(fired.readModel, childId);
    expect(child.messages.at(-1)?.trigger).toBe("accountSwitch");
    expect(child.messages.at(-1)?.agentModels?.primary?.automaticSwitchFrom).toBe(primary);
    expect(child.childRequests.owedReports ?? []).toHaveLength(0);
    // The failed turn's final delivery may run after the sweeper fired
    // but before the replacement turn has acquired its own provider ID.
    expect(turnEnded(fired.readModel, askId)).toBeNull();
    expect(openRequests(fired.readModel)[0]?.answeringTurnId).toBeUndefined();
    expect(
      childDeliveryForTurnEnd({
        owned: openRequests(fired.readModel),
        child,
        end: { turnId: TurnId.make("new"), outcome: "completed" },
        pendingMessageId: messageId,
        awaitedBackgroundTaskCount: 0,
      }),
    ).toMatchObject({ type: "thread.child-request.settle", outcome: "answered" });
  });

  it("consumes a rejected switch even when an older child thread is still being set up", async () => {
    for (const fallback of [false, true]) {
      const armed = await run(model({ typed: true }), limitHit(fallback), routing());
      const before = armed.readModel;
      const parent = threadIn(before, parentId);
      const child = threadIn(before, childId);
      const starting = {
        ...openRequests(before)[0]!,
        kind: "start" as const,
        status: "starting" as const,
      };
      const current = {
        ...before,
        threads: [
          { ...parent, childRequests: { ...parent.childRequests, open: [starting] } },
          child,
        ],
      };
      expect(child.session?.lastErrorUsageLimit?.pendingSwitch).toBe(fallback ? "orReset" : "only");
      const settled = await run(
        current,
        {
          type: "thread.continue-at-reset.fire",
          commandId: CommandId.make("rejected-switch"),
          threadId: childId,
          lastErrorAt: child.session!.lastErrorAt!,
          messageId: MessageId.make("rejected"),
          createdAt: "2026-01-01T00:00:10.000Z",
        },
        routing(),
      );
      const session = threadIn(settled.readModel, childId).session!;
      expect(session.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
      expect(session.continueAtReset).toEqual(
        fallback ? { resetsAt, at: "2026-01-01T05:01:00.000Z" } : undefined,
      );
      expect(settled.events.map((event) => event.type)).toEqual(["thread.continue-at-reset-set"]);
    }
  });

  it("keeps the parent's request held during the fallback after an unsent switch", async () => {
    const armed = await run(model({ answeringTurnId: turnId }), limitHit(true), routing());
    const attempt = {
      type: "thread.continue-at-reset.fire",
      commandId: CommandId.make("try-child-switch"),
      threadId: childId,
      lastErrorAt: threadIn(armed.readModel, childId).session!.lastErrorAt!,
      messageId: MessageId.make("replacement"),
      createdAt: "2026-01-01T00:00:10.000Z",
    } as const;
    const switched = await run(armed.readModel, attempt, routing());
    const refusal = refuseSwitch(childId, attempt.messageId);
    const waiting = await run(switched.readModel, refusal);
    expect(openRequests(waiting.readModel)).toHaveLength(1);
    expect(
      isHeldByContinueAtReset(
        threadIn(waiting.readModel, childId),
        openRequests(waiting.readModel)[0]!,
      ),
    ).toBe(true);
    const next = {
      ...attempt,
      commandId: CommandId.make("resume-child"),
      messageId: MessageId.make("resumed"),
      lastErrorAt: refusal.createdAt,
      createdAt: "2026-01-01T05:01:00.000Z",
    };
    const resumed = await run(waiting.readModel, next, routing(90));
    expect(openRequests(resumed.readModel)).toMatchObject([
      { requestId, childMessageId: next.messageId, status: "running" },
    ]);
    expect(threadIn(resumed.readModel, childId).messages.at(-1)?.trigger).toBe("usageLimitReset");
  });

  it("holds the request through the wait and answers it with the continue", async () => {
    const off = await run(model(), limitHit(false));
    expect(threadIn(off.readModel, childId).session?.continueAtReset).toBeUndefined();
    expect(turnEnded(off.readModel, askId)?.type).toBe("thread.child-request.settle");

    const armed = await run(model(), limitHit(true));
    expect(threadIn(armed.readModel, childId).session?.continueAtReset).toBeDefined();
    // The failed turn's end does not settle it: it waits for the continue.
    expect(turnEnded(armed.readModel, askId)).toBeNull();

    const lastErrorAt = threadIn(armed.readModel, childId).session?.lastErrorAt ?? "";
    const continueId = MessageId.make("message-continue");
    const fired = await run(armed.readModel, {
      type: "thread.continue-at-reset.fire",
      commandId: CommandId.make("cmd-fire"),
      threadId: childId,
      lastErrorAt,
      messageId: continueId,
      createdAt: "2026-01-01T05:01:30.000Z",
    });
    expect(openRequests(fired.readModel)).toMatchObject([
      { requestId, status: "running", childMessageId: continueId },
    ]);
    // The continue's turn answers it through the normal path.
    const answered = childDeliveryForTurnEnd({
      owned: openRequests(fired.readModel),
      child: threadIn(fired.readModel, childId),
      end: { turnId: TurnId.make("turn-continue"), outcome: "completed" },
      pendingMessageId: continueId,
      awaitedBackgroundTaskCount: 0,
    });
    expect(answered).toMatchObject({ type: "thread.child-request.settle", outcome: "answered" });
  });

  it("never arms for a turn the user stopped, whoever started it", async () => {
    for (const typed of [false, true]) {
      const stopped = await run(model({ typed }), {
        type: "thread.turn.interrupt",
        commandId: CommandId.make(`cmd-stop-${typed}`),
        threadId: childId,
        createdAt: "2026-01-01T00:00:03.000Z",
      });
      expect(threadIn(stopped.readModel, childId).session?.stopRequestedTurnId).toBe(turnId);
      const limited = await run(stopped.readModel, limitHit(true));
      expect(threadIn(limited.readModel, childId).session?.continueAtReset).toBeUndefined();
    }
  });

  it("settles the held request when Stop or the user's own turn ends the wait", async () => {
    const armed = (await run(model(), limitHit(true))).readModel;
    const stopped = await run(armed, {
      type: "thread.session.stop",
      commandId: CommandId.make("cmd-session-stop"),
      threadId: childId,
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    expect(threadIn(stopped.readModel, childId).session?.continueAtReset).toBeUndefined();
    expect(openRequests(stopped.readModel)).toEqual([]);
    expect(
      stopped.events.some(
        (event) =>
          event.type === "thread.child-request-settled" &&
          (event.payload as { outcome?: string }).outcome === "stopped",
      ),
    ).toBe(true);

    const userWrote = await run(armed, {
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-user-turn"),
      threadId: childId,
      message: {
        messageId: MessageId.make("message-user-own"),
        role: "user",
        text: "Do something else.",
        attachments: [],
      },
      runtimeMode: "full-access",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: "2026-01-01T00:01:00.000Z",
    });
    expect(openRequests(userWrote.readModel)).toEqual([]);
    expect(
      userWrote.events.some(
        (event) =>
          event.type === "thread.child-request-settled" &&
          (event.payload as { outcome?: string }).outcome === "failed",
      ),
    ).toBe(true);
  });

  it("fails the request when its continue is overtaken and never runs", async () => {
    const armed = (await run(model(), limitHit(true))).readModel;
    const lastErrorAt = threadIn(armed, childId).session?.lastErrorAt ?? "";
    const continueId = MessageId.make("message-continue");
    const fired = (
      await run(armed, {
        type: "thread.continue-at-reset.fire",
        commandId: CommandId.make("cmd-fire"),
        threadId: childId,
        lastErrorAt,
        messageId: continueId,
        createdAt: "2026-01-01T05:01:30.000Z",
      })
    ).readModel;
    const skipped = await run(fired, {
      type: "thread.continue-at-reset.skip",
      commandId: CommandId.make("cmd-skip"),
      threadId: childId,
      messageId: continueId,
      createdAt: "2026-01-01T05:01:31.000Z",
    });
    expect(openRequests(skipped.readModel)).toEqual([]);
  });

  it("arms for a report heard in a top-level thread, never for a goal the limit paused", async () => {
    const reporting = makeThread({
      session: { ...failedSession, status: "running", activeTurnId: turnId, lastError: null },
      messages: [
        {
          id: MessageId.make("message-report"),
          role: "user",
          text: "The changelog is written.",
          fromThread: { threadId: childId, requestId, kind: "report" },
          turnId: null,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    const reported = await run(makeReadModel(reporting), {
      ...limitHit(true),
      threadId,
      session: { ...limitHit(true).session, threadId },
    });
    expect(threadIn(reported.readModel, threadId).session?.continueAtReset).toBeDefined();
    // With the setting off too: no request waits on it, so it can switch once its work ends.
    const working = { ...limitHit(false).session, threadId, pendingBackgroundTaskCount: 1 };
    const held = await run(
      makeReadModel(reporting),
      { ...limitHit(false), threadId, session: working },
      routing(),
    );
    expect(threadIn(held.readModel, threadId).session?.lastErrorUsageLimit?.switchAfterWork).toBe(
      true,
    );

    const goalPaused = model();
    const onGoal = {
      ...goalPaused,
      threads: goalPaused.threads.map((entry) =>
        entry.id === childId
          ? {
              ...entry,
              goal: {
                objective: "Ship it",
                status: "usageLimited" as const,
                createdAt: now,
                updatedAt: now,
              } as never,
            }
          : entry,
      ),
    };
    const limited = await run(onGoal, limitHit(true));
    expect(threadIn(limited.readModel, childId).session?.continueAtReset).toBeUndefined();
  });

  it("keeps the hold past a later message queued in the child, and settles it when that runs", async () => {
    const armed = (await run(model(), limitHit(true))).readModel;
    // The parent asks again while the child waits: its message is written when queued.
    const secondId = MessageId.make("message-ask-2");
    const queued: OrchestrationReadModel = {
      ...armed,
      threads: armed.threads.map((entry) =>
        entry.id === parentId
          ? {
              ...entry,
              childRequests: {
                ...entry.childRequests,
                open: [
                  ...entry.childRequests.open,
                  {
                    ...entry.childRequests.open[0]!,
                    requestId: ChildRequestId.make("request-2"),
                    status: "queued" as const,
                    childMessageId: secondId,
                  },
                ],
              },
            }
          : entry.id === childId
            ? {
                ...entry,
                messages: [
                  ...entry.messages,
                  {
                    id: secondId,
                    role: "user" as const,
                    text: "Also the release notes.",
                    fromThread: {
                      threadId: parentId,
                      requestId: ChildRequestId.make("request-2"),
                      kind: "request" as const,
                    },
                    turnId: null,
                    streaming: false,
                    createdAt: now,
                    updatedAt: now,
                  },
                ],
                queuedFollowUps: [
                  {
                    messageId: secondId,
                    text: "Also the release notes.",
                    attachments: [],
                    fromThread: {
                      threadId: parentId,
                      requestId: ChildRequestId.make("request-2"),
                      kind: "request" as const,
                    },
                    runtimeMode: "full-access" as const,
                    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                    createdAt: now,
                  },
                ],
              }
            : entry,
      ),
    };
    expect(isHeldByContinueAtReset(threadIn(queued, childId), openRequests(queued)[0]!)).toBe(true);
    const sent = await run(queued, {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("cmd-send-second"),
      threadId: childId,
      messageId: secondId,
      createdAt: "2026-01-01T00:02:00.000Z",
    });
    expect(openRequests(sent.readModel).some((entry) => entry.requestId === requestId)).toBe(false);
  });

  it("fails the held request when the wait ends by resuming a Codex goal", async () => {
    const armed = (await run(model(), limitHit(true))).readModel;
    const onGoal = {
      ...armed,
      threads: armed.threads.map((entry) =>
        entry.id === childId
          ? ({
              ...entry,
              goal: {
                objective: "Ship it",
                status: "usageLimited",
                createdAt: now,
                updatedAt: now,
              },
            } as never)
          : entry,
      ),
    };
    const lastErrorAt = threadIn(onGoal, childId).session?.lastErrorAt ?? "";
    const fired = await run(onGoal, {
      type: "thread.continue-at-reset.fire",
      commandId: CommandId.make("cmd-fire-goal"),
      threadId: childId,
      lastErrorAt,
      messageId: MessageId.make("message-continue-goal"),
      createdAt: "2026-01-01T05:01:30.000Z",
    });
    expect(openRequests(fired.readModel)).toEqual([]);
  });

  it("fails the parent's request at once when background work holds the switch back", async () => {
    const hit = limitHit(false);
    const failed = await run(
      model({ answeringTurnId: turnId }),
      { ...hit, session: { ...hit.session, pendingBackgroundTaskCount: 1 } },
      routing(),
    );
    const session = threadIn(failed.readModel, childId).session;
    expect(session?.lastErrorUsageLimit).toEqual(hit.usageLimit);
    expect(turnEnded(failed.readModel, askId)).not.toBeNull();
  });

  it("keeps the parent's request open when the setting holds the switch for that work", async () => {
    const hit = limitHit(true);
    const working = { ...hit.session, pendingBackgroundTaskCount: 1 };
    const held = await run(
      model({ answeringTurnId: turnId }),
      { ...hit, session: working },
      routing(),
    );
    const session = threadIn(held.readModel, childId).session;
    expect(session?.lastErrorUsageLimit?.switchAfterWork).toBe(true);
    expect(turnEnded(held.readModel, askId)).toBeNull();

    const ended = await run(held.readModel, {
      ...hit,
      commandId: CommandId.make("held-work-ended"),
      session: { ...session!, pendingBackgroundTaskCount: 0 },
    });
    expect(threadIn(ended.readModel, childId).session?.lastErrorUsageLimit?.pendingSwitch).toBe(
      "orReset",
    );
    expect(openRequests(ended.readModel)).toHaveLength(1);
  });

  it("arms nothing for a request waiting on background work, which no later turn answers", async () => {
    const armed = await run(model({ requestStatus: "awaiting_background" }), limitHit(true));
    expect(threadIn(armed.readModel, childId).session?.continueAtReset).toBeUndefined();
    expect(turnEnded(armed.readModel, null as unknown as MessageId)).toBeNull();
    // The follow-up's start settled the waiting request with its answer so
    // far (rule 4), so its failure answers nothing.
    expect(
      childDeliveryForTurnEnd({
        owned: openRequests(armed.readModel),
        child: threadIn(armed.readModel, childId),
        end: { turnId: TurnId.make("turn-follow-up"), outcome: "failed", error: limitText },
        pendingMessageId: null,
        awaitedBackgroundTaskCount: 0,
      }),
    ).toBeNull();
  });
});
