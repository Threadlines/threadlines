import {
  CommandId,
  DEFAULT_PROJECT_KIND,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationProposedPlan,
  type OrchestrationReadModel,
  type OrchestrationThread,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { decideOrchestrationCommand } from "./decider.ts";

const now = "2026-01-01T00:00:00.000Z";

function makeProposedPlan(
  overrides?: Partial<OrchestrationProposedPlan>,
): OrchestrationProposedPlan {
  return {
    id: "plan-1",
    turnId: TurnId.make("turn-plan"),
    planMarkdown: "# Ship it\n\n- step 1",
    implementedAt: null,
    implementationThreadId: null,
    dismissedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeReadModel(proposedPlan: OrchestrationProposedPlan): OrchestrationReadModel {
  return {
    snapshotSequence: 1,
    updatedAt: now,
    projects: [],
    threads: [
      {
        id: ThreadId.make("thread-plan"),
        projectId: ProjectId.make("project-plan"),
        title: "Plan Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        effectiveCwd: null,
        goal: null,
        latestTurn: null,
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
        messages: [],
        proposedPlans: [proposedPlan],
        activities: [],
        checkpoints: [],
        diffStatBaselineTurnCount: 0,
        session: null,
      },
    ],
  };
}

function dismissCommand(
  planId: string,
): Extract<OrchestrationCommand, { type: "thread.proposed-plan.dismiss" }> {
  return {
    type: "thread.proposed-plan.dismiss",
    commandId: CommandId.make("cmd-plan-dismiss"),
    threadId: ThreadId.make("thread-plan"),
    planId,
    createdAt: "2026-01-01T00:00:10.000Z",
  };
}

describe("decider proposed-plan dismissal", () => {
  it("marks an actionable plan dismissed while preserving its content", async () => {
    const decided = await Effect.runPromise(
      decideOrchestrationCommand({
        command: dismissCommand("plan-1"),
        readModel: makeReadModel(makeProposedPlan()),
      }),
    );
    const event = Array.isArray(decided) ? decided[0] : decided;

    expect(event).toMatchObject({
      type: "thread.proposed-plan-upserted",
      payload: {
        threadId: ThreadId.make("thread-plan"),
        proposedPlan: {
          id: "plan-1",
          planMarkdown: "# Ship it\n\n- step 1",
          implementedAt: null,
          dismissedAt: "2026-01-01T00:00:10.000Z",
          updatedAt: "2026-01-01T00:00:10.000Z",
        },
      },
    });
  });

  it("keeps the original dismissal timestamp when dismissed twice", async () => {
    const decided = await Effect.runPromise(
      decideOrchestrationCommand({
        command: dismissCommand("plan-1"),
        readModel: makeReadModel(makeProposedPlan({ dismissedAt: "2026-01-01T00:00:05.000Z" })),
      }),
    );
    const event = Array.isArray(decided) ? decided[0] : decided;

    expect(event).toMatchObject({
      type: "thread.proposed-plan-upserted",
      payload: {
        proposedPlan: {
          dismissedAt: "2026-01-01T00:00:05.000Z",
        },
      },
    });
  });

  it("rejects dismissing an already implemented plan", async () => {
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: dismissCommand("plan-1"),
          readModel: makeReadModel(
            makeProposedPlan({
              implementedAt: "2026-01-01T00:00:05.000Z",
              implementationThreadId: ThreadId.make("thread-impl"),
            }),
          ),
        }),
      ),
    ).rejects.toThrow("already implemented");
  });

  it("rejects dismissing a plan that does not exist", async () => {
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: dismissCommand("plan-missing"),
          readModel: makeReadModel(makeProposedPlan()),
        }),
      ),
    ).rejects.toThrow("does not exist");
  });
});

function makeProjectAndThreadsReadModel(
  threads: ReadonlyArray<OrchestrationThread>,
): OrchestrationReadModel {
  return {
    snapshotSequence: 1,
    updatedAt: now,
    projects: [
      {
        id: ProjectId.make("project-plan"),
        kind: DEFAULT_PROJECT_KIND,
        title: "Plan Project",
        workspaceRoot: "/tmp/project-plan",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        scripts: [],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    ],
    threads: [...threads],
  };
}

function makeThread(
  overrides: Partial<OrchestrationThread> & { readonly id: ThreadId },
): OrchestrationThread {
  const base = makeReadModel(makeProposedPlan()).threads[0]!;
  return {
    ...base,
    proposedPlans: [],
    ...overrides,
  };
}

describe("decider source proposed plan acceptance", () => {
  it("marks a cross-thread source plan implemented atomically with a named turn acceptance", async () => {
    const sourceThreadId = ThreadId.make("thread-plan");
    const targetThreadId = ThreadId.make("thread-impl");
    const acceptedAt = "2026-01-01T00:00:15.000Z";
    const readModel = makeProjectAndThreadsReadModel([
      makeThread({ id: sourceThreadId, proposedPlans: [makeProposedPlan()] }),
      makeThread({
        id: targetThreadId,
        session: {
          threadId: targetThreadId,
          status: "starting",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: now,
        },
      }),
    ]);

    const decided = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.session.set",
          commandId: CommandId.make("cmd-accept-plan"),
          threadId: targetThreadId,
          session: {
            threadId: targetThreadId,
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: TurnId.make("turn-impl-1"),
            lastError: null,
            updatedAt: acceptedAt,
          },
          turnStartedBy: {
            messageId: MessageId.make("msg-impl-1"),
            turnId: TurnId.make("turn-impl-1"),
          },
          sourceProposedPlan: {
            threadId: sourceThreadId,
            planId: "plan-1",
          },
          createdAt: acceptedAt,
        },
        readModel,
      }),
    );

    const events = Array.isArray(decided) ? decided : [decided];
    expect(events.map((event) => event.type)).toEqual([
      "thread.proposed-plan-upserted",
      "thread.session-set",
    ]);
    expect(events[0]).toMatchObject({
      aggregateId: sourceThreadId,
      type: "thread.proposed-plan-upserted",
      payload: {
        threadId: sourceThreadId,
        proposedPlan: {
          id: "plan-1",
          implementedAt: acceptedAt,
          implementationThreadId: targetThreadId,
          updatedAt: acceptedAt,
        },
      },
    });
  });

  it("marks the source plan implemented even on the keepCurrentSession / already-moved-on path", async () => {
    const sourceThreadId = ThreadId.make("thread-plan");
    const acceptedAt = "2026-01-01T00:00:20.000Z";
    const readModel = makeProjectAndThreadsReadModel([
      makeThread({
        id: sourceThreadId,
        proposedPlans: [makeProposedPlan()],
        session: {
          threadId: sourceThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:18.000Z",
        },
        latestTurn: {
          turnId: TurnId.make("turn-fast"),
          state: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: "2026-01-01T00:00:18.000Z",
          assistantMessageId: null,
        },
      }),
    ]);

    const decided = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.session.set",
          commandId: CommandId.make("cmd-accept-fast-plan"),
          threadId: sourceThreadId,
          session: readModel.threads[0]!.session!,
          keepCurrentSession: true,
          turnStartedBy: {
            messageId: MessageId.make("msg-fast"),
            turnId: TurnId.make("turn-fast"),
          },
          sourceProposedPlan: {
            threadId: sourceThreadId,
            planId: "plan-1",
          },
          createdAt: acceptedAt,
        },
        readModel,
      }),
    );

    const events = Array.isArray(decided) ? decided : [decided];
    expect(events.map((event) => event.type)).toEqual([
      "thread.proposed-plan-upserted",
      "thread.session-set",
    ]);
    expect(events[0]).toMatchObject({
      type: "thread.proposed-plan-upserted",
      payload: {
        threadId: sourceThreadId,
        proposedPlan: {
          id: "plan-1",
          implementedAt: acceptedAt,
          implementationThreadId: sourceThreadId,
        },
      },
    });
  });

  it("ignores provider-initiated starts, already-implemented plans, dismissed plans, and missing plans without failing session binding", async () => {
    const sourceThreadId = ThreadId.make("thread-plan");
    const makeSessionCommand = (
      commandId: string,
      turnStartedBy:
        | { readonly provider: true }
        | { readonly messageId: MessageId; readonly turnId: TurnId },
      planId: string,
    ): Extract<OrchestrationCommand, { type: "thread.session.set" }> => ({
      type: "thread.session.set",
      commandId: CommandId.make(commandId),
      threadId: sourceThreadId,
      session: {
        threadId: sourceThreadId,
        status: "running",
        providerName: "codex",
        runtimeMode: "approval-required",
        activeTurnId: TurnId.make("turn-impl"),
        lastError: null,
        updatedAt: "2026-01-01T00:00:25.000Z",
      },
      turnStartedBy,
      sourceProposedPlan: { threadId: sourceThreadId, planId },
      createdAt: "2026-01-01T00:00:25.000Z",
    });

    const cases: ReadonlyArray<{
      readonly name: string;
      readonly plans: ReadonlyArray<OrchestrationProposedPlan>;
      readonly turnStartedBy:
        | { readonly provider: true }
        | { readonly messageId: MessageId; readonly turnId: TurnId };
      readonly planId: string;
    }> = [
      {
        name: "provider-initiated start",
        plans: [makeProposedPlan()],
        turnStartedBy: { provider: true },
        planId: "plan-1",
      },
      {
        name: "already implemented plan",
        plans: [
          makeProposedPlan({
            implementedAt: "2026-01-01T00:00:05.000Z",
            implementationThreadId: ThreadId.make("thread-earlier"),
          }),
        ],
        turnStartedBy: {
          messageId: MessageId.make("msg-dup"),
          turnId: TurnId.make("turn-impl"),
        },
        planId: "plan-1",
      },
      {
        name: "dismissed plan",
        plans: [makeProposedPlan({ dismissedAt: "2026-01-01T00:00:05.000Z" })],
        turnStartedBy: {
          messageId: MessageId.make("msg-dismissed"),
          turnId: TurnId.make("turn-impl"),
        },
        planId: "plan-1",
      },
      {
        name: "missing plan",
        plans: [],
        turnStartedBy: {
          messageId: MessageId.make("msg-missing"),
          turnId: TurnId.make("turn-impl"),
        },
        planId: "plan-missing",
      },
    ];

    for (const testCase of cases) {
      const readModel = makeProjectAndThreadsReadModel([
        makeThread({ id: sourceThreadId, proposedPlans: [...testCase.plans] }),
      ]);
      const decided = await Effect.runPromise(
        decideOrchestrationCommand({
          command: makeSessionCommand(
            `cmd-${testCase.name}`,
            testCase.turnStartedBy,
            testCase.planId,
          ),
          readModel,
        }),
      );
      const events = Array.isArray(decided) ? decided : [decided];
      expect(
        events.map((event) => event.type),
        testCase.name,
      ).toEqual(["thread.session-set"]);
    }
  });

  it("carries retrySourceProposedPlan onto thread.turn-start-requested for retry and resend", async () => {
    const threadId = ThreadId.make("thread-impl");
    const sourceThreadId = ThreadId.make("thread-plan");
    const messageId = MessageId.make("msg-impl");
    const readModel = makeProjectAndThreadsReadModel([
      makeThread({
        id: threadId,
        messages: [
          {
            id: messageId,
            role: "user",
            text: "Implement the plan",
            turnId: null,
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        ],
        session: {
          threadId,
          status: "error",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: "Provider start failed",
          updatedAt: now,
        },
      }),
    ]);

    for (const type of ["thread.turn.retry", "thread.turn.resend"] as const) {
      const decided = await Effect.runPromise(
        decideOrchestrationCommand({
          command:
            type === "thread.turn.resend"
              ? {
                  type,
                  commandId: CommandId.make(`cmd-${type}`),
                  threadId,
                  messageId,
                  createdAt: "2026-01-01T00:00:30.000Z",
                }
              : {
                  type,
                  commandId: CommandId.make(`cmd-${type}`),
                  threadId,
                  createdAt: "2026-01-01T00:00:30.000Z",
                },
          readModel,
          retrySourceProposedPlan: {
            threadId: sourceThreadId,
            planId: "plan-1",
          },
        }),
      );
      const events = Array.isArray(decided) ? decided : [decided];
      const startEvent = events.find((event) => event.type === "thread.turn-start-requested");
      expect(
        startEvent?.type === "thread.turn-start-requested" && startEvent.payload.sourceProposedPlan,
      ).toEqual({
        threadId: sourceThreadId,
        planId: "plan-1",
      });
    }
  });

  it("preserves existing implemented and dismissed markers on a late thread.proposed-plan.upsert", async () => {
    const sourceThreadId = ThreadId.make("thread-plan");
    const implementedAt = "2026-01-01T00:00:15.000Z";
    const implementationThreadId = ThreadId.make("thread-impl");

    const implementedModel = makeProjectAndThreadsReadModel([
      makeThread({
        id: sourceThreadId,
        proposedPlans: [
          makeProposedPlan({
            implementedAt,
            implementationThreadId,
          }),
        ],
      }),
    ]);

    const lateUpsertImplemented = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.proposed-plan.upsert",
          commandId: CommandId.make("cmd-late-plan-upsert-impl"),
          threadId: sourceThreadId,
          proposedPlan: makeProposedPlan({
            planMarkdown: "# Ship it (revised)",
            implementedAt: null,
            implementationThreadId: null,
            dismissedAt: null,
            updatedAt: "2026-01-01T00:00:20.000Z",
          }),
          createdAt: "2026-01-01T00:00:20.000Z",
        },
        readModel: implementedModel,
      }),
    );
    const implementedEvent = Array.isArray(lateUpsertImplemented)
      ? lateUpsertImplemented[0]
      : lateUpsertImplemented;
    expect(implementedEvent).toMatchObject({
      type: "thread.proposed-plan-upserted",
      payload: {
        proposedPlan: {
          id: "plan-1",
          planMarkdown: "# Ship it (revised)",
          implementedAt,
          implementationThreadId,
          dismissedAt: null,
        },
      },
    });

    const dismissedAt = "2026-01-01T00:00:16.000Z";
    const dismissedModel = makeProjectAndThreadsReadModel([
      makeThread({
        id: sourceThreadId,
        proposedPlans: [makeProposedPlan({ dismissedAt })],
      }),
    ]);

    const lateUpsertDismissed = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.proposed-plan.upsert",
          commandId: CommandId.make("cmd-late-plan-upsert-dismiss"),
          threadId: sourceThreadId,
          proposedPlan: makeProposedPlan({
            implementedAt: null,
            implementationThreadId: null,
            dismissedAt: null,
            updatedAt: "2026-01-01T00:00:21.000Z",
          }),
          createdAt: "2026-01-01T00:00:21.000Z",
        },
        readModel: dismissedModel,
      }),
    );
    const dismissedEvent = Array.isArray(lateUpsertDismissed)
      ? lateUpsertDismissed[0]
      : lateUpsertDismissed;
    expect(dismissedEvent).toMatchObject({
      type: "thread.proposed-plan-upserted",
      payload: {
        proposedPlan: {
          id: "plan-1",
          implementedAt: null,
          implementationThreadId: null,
          dismissedAt,
        },
      },
    });
  });
});
