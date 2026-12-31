import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  OutsideAgentConnectionId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationQueuedFollowUp,
  type OrchestrationReadModel,
  type OrchestrationThreadActivity,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { commandOutputMessageId } from "@threadlines/shared/commandRuns";
import { questionAnswerMessageId } from "@threadlines/shared/queuedFollowUps";
import { secretAnswerMessageId } from "@threadlines/shared/secretRequests";
import { describe, expect, it } from "vite-plus/test";

import { decideOrchestrationCommand } from "./decider.ts";

const now = "2026-01-01T00:00:00.000Z";

const readModelAfterProviderDelivery: OrchestrationReadModel = {
  snapshotSequence: 1,
  updatedAt: now,
  projects: [],
  threads: [
    {
      id: ThreadId.make("thread-follow-up"),
      projectId: ProjectId.make("project-follow-up"),
      title: "Follow Up",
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
      latestTurn: {
        turnId: TurnId.make("turn-follow-up"),
        state: "completed",
        requestedAt: "2026-01-01T00:00:01.000Z",
        startedAt: "2026-01-01T00:00:02.000Z",
        completedAt: "2026-01-01T00:00:03.000Z",
        assistantMessageId: MessageId.make("assistant-follow-up"),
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
      messages: [],
      proposedPlans: [],
      activities: [],
      checkpoints: [],
      diffStatBaselineTurnCount: 0,
      session: {
        threadId: ThreadId.make("thread-follow-up"),
        status: "ready",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        runtimeMode: "approval-required",
        activeTurnId: null,
        lastError: null,
        updatedAt: "2026-01-01T00:00:04.000Z",
      },
    },
  ],
};

describe("decider follow-up flows", () => {
  it("records accepted follow-ups after the active provider session settles", async () => {
    const command: Extract<OrchestrationCommand, { type: "thread.follow-up.accept" }> = {
      type: "thread.follow-up.accept",
      commandId: CommandId.make("cmd-follow-up-accept"),
      threadId: ThreadId.make("thread-follow-up"),
      turnId: TurnId.make("turn-follow-up"),
      message: {
        messageId: MessageId.make("message-follow-up"),
        role: "user",
        text: "steer the turn",
        attachments: [],
      },
      createdAt: "2026-01-01T00:00:05.000Z",
    };

    const decided = await Effect.runPromise(
      decideOrchestrationCommand({
        command,
        readModel: readModelAfterProviderDelivery,
      }),
    );
    const event = Array.isArray(decided) ? decided[0] : decided;

    expect(event).toMatchObject({
      type: "thread.follow-up-accepted",
      payload: {
        threadId: ThreadId.make("thread-follow-up"),
        turnId: TurnId.make("turn-follow-up"),
        messageId: MessageId.make("message-follow-up"),
        role: "user",
        text: "steer the turn",
      },
    });
  });

  it("queues a steer whose turn already ended instead of refusing it", async () => {
    const decided = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.follow-up.submit",
          commandId: CommandId.make("cmd-late-steer"),
          threadId: ThreadId.make("thread-follow-up"),
          turnId: TurnId.make("turn-follow-up"),
          message: {
            messageId: MessageId.make("message-late-steer"),
            role: "user",
            text: "one more thing",
            attachments: [],
          },
          createdAt: "2026-01-01T00:00:05.000Z",
        },
        readModel: readModelAfterProviderDelivery,
      }),
    );

    expect(decided).toMatchObject({
      type: "thread.follow-up-queued",
      payload: {
        followUp: {
          messageId: MessageId.make("message-late-steer"),
          text: "one more thing",
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        },
      },
    });
  });

  it("sends a queued message as a turn and takes it out of the queue in one step", async () => {
    const [thread] = readModelAfterProviderDelivery.threads;
    const readModel: OrchestrationReadModel = {
      ...readModelAfterProviderDelivery,
      threads: [
        {
          ...thread!,
          queuedFollowUps: [
            {
              messageId: MessageId.make("message-queued"),
              text: "now plan the next step",
              attachments: [],
              runtimeMode: "approval-required",
              interactionMode: "plan",
              createdAt: "2026-01-01T00:00:02.500Z",
            },
          ],
        },
      ],
    };

    const decided = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.follow-up.send-queued",
          commandId: CommandId.make("cmd-send-queued"),
          threadId: ThreadId.make("thread-follow-up"),
          messageId: MessageId.make("message-queued"),
          createdAt: "2026-01-01T00:00:05.000Z",
        },
        readModel,
      }),
    );
    const events = Array.isArray(decided) ? decided : [decided];

    expect(events.map((event) => event.type)).toEqual([
      "thread.follow-up-unqueued",
      "thread.interaction-mode-set",
      "thread.message-sent",
      "thread.session-set",
      "thread.turn-start-requested",
    ]);
    expect(events[2]).toMatchObject({
      payload: {
        messageId: MessageId.make("message-queued"),
        createdAt: "2026-01-01T00:00:05.000Z",
      },
    });
    expect(events[4]).toMatchObject({ payload: { interactionMode: "plan" } });

    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.follow-up.send-queued",
            commandId: CommandId.make("cmd-send-queued-again"),
            threadId: ThreadId.make("thread-follow-up"),
            messageId: MessageId.make("message-queued"),
            createdAt: "2026-01-01T00:00:06.000Z",
          },
          readModel: readModelAfterProviderDelivery,
        }),
      ),
    ).rejects.toThrow(/not queued/);
  });

  it("keeps a lowered chat lowered unless the waiting message's app may raise it", async () => {
    const [base] = readModelAfterProviderDelivery.threads;
    const messageId = MessageId.make("message-queued-at-full");
    const accessAfter = async (sent: Partial<OrchestrationQueuedFollowUp>) => {
      const decided = await Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.follow-up.send-queued",
            commandId: CommandId.make("cmd-send-queued-at-full"),
            threadId: ThreadId.make("thread-follow-up"),
            messageId,
            createdAt: "2026-01-01T00:00:05.000Z",
          },
          readModel: {
            ...readModelAfterProviderDelivery,
            threads: [
              {
                ...base!,
                runtimeMode: "approval-required",
                session: { ...base!.session!, status: "ready", activeTurnId: null },
                queuedFollowUps: [
                  {
                    messageId,
                    text: "carry on",
                    attachments: [],
                    ...sent,
                    runtimeMode: "full-access",
                    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                    createdAt: "2026-01-01T00:00:02.500Z",
                  },
                ],
              },
            ],
          },
        }),
      );
      return (Array.isArray(decided) ? decided : [decided]).flatMap((event) =>
        event.type === "thread.turn-start-requested" || event.type === "thread.runtime-mode-set"
          ? [(event.payload as { runtimeMode?: unknown }).runtimeMode]
          : [],
      );
    };

    const lowered = ["approval-required"];
    expect(await accessAfter({ mayRaiseAccess: false })).toEqual(lowered);
    // A move brought it from another computer.
    expect(await accessAfter({ imported: true })).toEqual(lowered);
    // The desktop app's own keeps the access it was queued with, and so does an
    // older app's, which doesn't say what device it is on.
    const kept = ["full-access", "full-access"];
    expect(await accessAfter({ sentFrom: { kind: "computer", place: "here" } })).toEqual(kept);
    expect(await accessAfter({})).toEqual(kept);
  });

  describe("a message sent with Fast Mode off in a chat that has it on", () => {
    const [base] = readModelAfterProviderDelivery.threads;
    const threadId = ThreadId.make("thread-follow-up");
    const reviewerId = ThreadParticipantId.make("agent-reviewer");
    const turnId = TurnId.make("turn-running");
    const createdAt = "2026-01-01T00:00:05.000Z";
    const messageId = MessageId.make("message-fast");
    const pick = (fastMode: boolean, effort = "high"): ModelSelection => ({
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-opus",
      options: [
        { id: "effort", value: effort },
        { id: "fastMode", value: fastMode },
      ],
    });
    const chat = (
      patch: Partial<NonNullable<typeof base>>,
      agent: ThreadParticipantId | null = null,
    ): OrchestrationReadModel => ({
      ...readModelAfterProviderDelivery,
      threads: [
        {
          ...base!,
          modelSelection: pick(true),
          sentModels: { [agent ?? "primary"]: pick(true) },
          session: {
            ...base!.session!,
            status: "running",
            activeTurnId: turnId,
            participantId: agent,
          },
          ...patch,
        },
      ],
    });
    const queued = (patch: Partial<OrchestrationQueuedFollowUp> = {}) => ({
      messageId,
      text: "keep going",
      attachments: [],
      composer: "typed" as const,
      modelSelection: pick(false, "low"),
      runtimeMode: "approval-required" as const,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt,
      ...patch,
    });
    const steer = (modelSelection?: ModelSelection): OrchestrationCommand => ({
      type: "thread.follow-up.submit",
      commandId: CommandId.make("cmd-fast-steer"),
      threadId,
      turnId,
      message: { messageId, role: "user", text: "keep going", attachments: [] },
      composer: "typed",
      ...(modelSelection ? { modelSelection } : {}),
      createdAt,
    });
    const fromQueue = (type: "thread.follow-up.send-now" | "thread.follow-up.send-queued") =>
      ({
        type,
        commandId: CommandId.make("cmd-fast-queued"),
        threadId,
        messageId,
        createdAt,
      }) satisfies OrchestrationCommand;
    /** The settings the command saves: the chat's, a room agent's, and what its work runs with. */
    const saves = async (command: OrchestrationCommand, readModel: OrchestrationReadModel) => {
      const decided = await Effect.runPromise(decideOrchestrationCommand({ command, readModel }));
      return (Array.isArray(decided) ? decided : [decided]).flatMap((event) =>
        event.type === "thread.meta-updated" ||
        event.type === "thread.participant-updated" ||
        event.type === "thread.sent-model-recorded"
          ? [[event.type, (event.payload as { modelSelection?: unknown }).modelSelection]]
          : [],
      );
    };
    const idle = { session: { ...base!.session!, status: "ready" as const, activeTurnId: null } };

    // Another agent's report runs on what the chat saved, so Fast Mode would come back
    // and spend usage credits. Only Fast Mode changes: the rest waits for a normal send.
    it("saves it off for the turns that come after a steer", async () => {
      const both = [
        ["thread.meta-updated", pick(false)],
        ["thread.sent-model-recorded", pick(false)],
      ];
      expect(await saves(steer(pick(false, "low")), chat({}))).toEqual(both);
      expect(
        await saves(fromQueue("thread.follow-up.send-now"), chat({ queuedFollowUps: [queued()] })),
      ).toEqual(both);
      const reviewer = {
        id: reviewerId,
        handle: "reviewer",
        modelSelection: pick(true),
        joinedAt: now,
        leftAt: null,
      };
      expect(
        await saves(steer(pick(false)), chat({ participants: [reviewer] }, reviewerId)),
      ).toEqual([
        ["thread.participant-updated", pick(false)],
        ["thread.sent-model-recorded", pick(false)],
      ]);
    });

    it("saves it off when the message waited for a turn of its own", async () => {
      expect(
        await saves(
          fromQueue("thread.follow-up.send-queued"),
          chat({ ...idle, queuedFollowUps: [queued()] }),
        ),
      ).toEqual([["thread.meta-updated", pick(false)]]);
    });

    it("leaves the setting alone when the user didn't turn it off", async () => {
      expect(await saves(steer(pick(true)), chat({}))).toEqual([]);
      // Command output, for one, goes in without a pick.
      expect(await saves(steer(), chat({}))).toEqual([]);
      // A scheduled task runs on its own model, not the chat's.
      const scheduled = queued({ scheduledTaskId: ScheduledTaskId.make("task-fast") });
      expect(
        await saves(
          fromQueue("thread.follow-up.send-queued"),
          chat({ ...idle, queuedFollowUps: [scheduled] }),
        ),
      ).toEqual([]);
    });
  });

  describe("thread.follow-up.send-now", () => {
    const [base] = readModelAfterProviderDelivery.threads;
    const withThread = (patch: Partial<NonNullable<typeof base>>): OrchestrationReadModel => ({
      ...readModelAfterProviderDelivery,
      threads: [{ ...base!, ...patch }],
    });
    const userQueued = {
      messageId: MessageId.make("message-queued-user"),
      text: "switch to SQLite instead",
      attachments: [],
      composer: "typed" as const,
      runtimeMode: "approval-required" as const,
      interactionMode: "plan" as const,
      createdAt: "2026-01-01T00:00:02.500Z",
    };

    it("steers a queued user message into the running turn of its agent atomically", async () => {
      const turnId = TurnId.make("turn-running");
      const readModel = withThread({
        session: { ...base!.session!, status: "running", activeTurnId: turnId },
        queuedFollowUps: [userQueued],
      });

      const decided = await Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.follow-up.send-now",
            commandId: CommandId.make("cmd-send-now-steer"),
            threadId: ThreadId.make("thread-follow-up"),
            messageId: userQueued.messageId,
            createdAt: "2026-01-01T00:00:05.000Z",
          },
          readModel,
        }),
      );
      const events = Array.isArray(decided) ? decided : [decided];

      expect(events.map((event) => event.type)).toEqual([
        "thread.follow-up-unqueued",
        "thread.follow-up-submitted",
      ]);
      expect(events[0]).toMatchObject({
        type: "thread.follow-up-unqueued",
        payload: { messageId: userQueued.messageId, reason: "sent" },
      });
      expect(events[1]).toMatchObject({
        type: "thread.follow-up-submitted",
        payload: {
          turnId,
          messageId: userQueued.messageId,
          text: userQueued.text,
          composer: "typed",
          fromQueue: true,
          runtimeMode: "approval-required",
          interactionMode: "plan",
          createdAt: "2026-01-01T00:00:05.000Z",
        },
      });
    });

    it("starts a paused queued user message as a new turn when nothing is running", async () => {
      const readModel = withThread({
        queuedFollowUps: [userQueued],
      });

      const decided = await Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.follow-up.send-now",
            commandId: CommandId.make("cmd-send-now-idle"),
            threadId: ThreadId.make("thread-follow-up"),
            messageId: userQueued.messageId,
            createdAt: "2026-01-01T00:00:05.000Z",
          },
          readModel,
        }),
      );
      const events = Array.isArray(decided) ? decided : [decided];

      expect(events.map((event) => event.type)).toEqual([
        "thread.follow-up-unqueued",
        "thread.interaction-mode-set",
        "thread.message-sent",
        "thread.session-set",
        "thread.turn-start-requested",
      ]);
      expect(events[4]).toMatchObject({ payload: { interactionMode: "plan" } });
    });

    it("refuses steering while starting, for another room agent, for non-user entries, or when missing", async () => {
      const reviewerId = ThreadParticipantId.make("agent-reviewer");
      const runSendNow = (readModel: OrchestrationReadModel, messageId: MessageId) =>
        Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.send-now",
              commandId: CommandId.make(`cmd-send-now-${messageId}`),
              threadId: ThreadId.make("thread-follow-up"),
              messageId,
              createdAt: "2026-01-01T00:00:05.000Z",
            },
            readModel,
          }),
        );

      await expect(
        runSendNow(
          withThread({
            session: { ...base!.session!, status: "starting", activeTurnId: null },
            queuedFollowUps: [userQueued],
          }),
          userQueued.messageId,
        ),
      ).rejects.toThrow(/Wait for the current turn to start/);

      await expect(
        runSendNow(
          withThread({
            session: {
              ...base!.session!,
              status: "running",
              activeTurnId: TurnId.make("turn-running"),
            },
            queuedFollowUps: [{ ...userQueued, participantId: reviewerId }],
          }),
          userQueued.messageId,
        ),
      ).rejects.toThrow(/another agent/);

      await expect(
        runSendNow(
          withThread({
            queuedFollowUps: [
              {
                ...userQueued,
                messageId: MessageId.make("msg-outside"),
                fromOutside: {
                  connectionId: OutsideAgentConnectionId.make("conn-1"),
                  name: "Grok Bot",
                },
              },
            ],
          }),
          MessageId.make("msg-outside"),
        ),
      ).rejects.toThrow(/waits for a turn of its own/);

      await expect(
        runSendNow(
          withThread({
            queuedFollowUps: [
              {
                ...userQueued,
                messageId: MessageId.make("msg-scheduled"),
                scheduledTaskId: ScheduledTaskId.make("task-1"),
              },
            ],
          }),
          MessageId.make("msg-scheduled"),
        ),
      ).rejects.toThrow(/waits for a turn of its own/);

      await expect(
        runSendNow(
          withThread({
            queuedFollowUps: [
              { ...userQueued, messageId: MessageId.make("msg-after-move"), afterMove: true },
            ],
          }),
          MessageId.make("msg-after-move"),
        ),
      ).rejects.toThrow(/waits for a turn of its own/);

      for (const systemMessageId of [
        commandOutputMessageId("run-1"),
        secretAnswerMessageId("secret-1"),
        questionAnswerMessageId("question-1"),
      ]) {
        await expect(
          runSendNow(
            withThread({
              queuedFollowUps: [{ ...userQueued, messageId: systemMessageId }],
            }),
            systemMessageId,
          ),
        ).rejects.toThrow(/waits for a turn of its own/);
      }

      await expect(
        runSendNow(
          withThread({
            queuedFollowUps: [userQueued],
            activities: [
              {
                id: EventId.make("approval-open"),
                eventSequence: 1,
                tone: "approval",
                kind: "approval.requested",
                summary: "Approval requested",
                payload: { requestId: "req-approval-1" },
                turnId: TurnId.make("turn-follow-up"),
                createdAt: now,
              },
            ],
          }),
          userQueued.messageId,
        ),
      ).rejects.toThrow(/pending approval/);

      await expect(
        runSendNow(
          withThread({
            queuedFollowUps: [userQueued],
            activities: [
              {
                id: EventId.make("question-blocking"),
                eventSequence: 1,
                tone: "info",
                kind: "user-input.requested",
                summary: "Question requested",
                payload: { requestId: "req-question-1", isBlocking: true },
                turnId: TurnId.make("turn-follow-up"),
                createdAt: now,
              },
            ],
          }),
          userQueued.messageId,
        ),
      ).rejects.toThrow(/pending question/);

      await expect(
        runSendNow(withThread({ queuedFollowUps: [] }), userQueued.messageId),
      ).rejects.toThrow(/not queued/);
    });

    it("refuses guarded send-queued while another turn is already starting or running", async () => {
      const startingModel = withThread({
        session: { ...base!.session!, status: "starting", activeTurnId: null },
        queuedFollowUps: [userQueued],
      });
      await expect(
        Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.send-queued",
              commandId: CommandId.make("cmd-double-drain"),
              threadId: ThreadId.make("thread-follow-up"),
              messageId: userQueued.messageId,
              ifIdle: true,
              createdAt: "2026-01-01T00:00:05.000Z",
            },
            readModel: startingModel,
          }),
        ),
      ).rejects.toThrow(/already running/);
    });
  });

  describe("an outside agent's message for a thread at work", () => {
    const connectionId = OutsideAgentConnectionId.make("connection-grok");
    const origin = {
      connectionId,
      name: "Grok Bot",
      access: "start" as const,
      maxRuntimeMode: "auto-accept-edits" as const,
    };
    const [base] = readModelAfterProviderDelivery.threads;
    const withThread = (patch: Partial<NonNullable<typeof base>>): OrchestrationReadModel => ({
      ...readModelAfterProviderDelivery,
      threads: [{ ...base!, outsideOrigin: { connectionId, name: "Grok Bot" }, ...patch }],
    });
    const working = withThread({
      session: { ...base!.session!, status: "running", activeTurnId: TurnId.make("turn-running") },
    });
    const queued = {
      messageId: MessageId.make("message-outside"),
      text: "also update the changelog",
      attachments: [],
      fromOutside: { connectionId, name: "Grok Bot" },
      runtimeMode: "approval-required" as const,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: "2026-01-01T00:00:04.500Z",
    };
    const submit = (messageId: string) =>
      decideOrchestrationCommand({
        command: {
          type: "thread.follow-up.submit",
          commandId: CommandId.make(`cmd-${messageId}`),
          threadId: ThreadId.make("thread-follow-up"),
          turnId: TurnId.make("turn-running"),
          message: {
            messageId: MessageId.make(messageId),
            role: "user",
            text: "also update the changelog",
            attachments: [],
          },
          delivery: "queue",
          fromOutside: origin,
          createdAt: "2026-01-01T00:00:05.000Z",
        },
        readModel: working,
      });
    const sendQueued = (readModel: OrchestrationReadModel, outsideOrigin?: typeof origin) =>
      Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.follow-up.send-queued",
            commandId: CommandId.make("cmd-send-outside"),
            threadId: ThreadId.make("thread-follow-up"),
            messageId: queued.messageId,
            ...(outsideOrigin !== undefined ? { outsideOrigin } : {}),
            createdAt: "2026-01-01T00:00:06.000Z",
          },
          readModel,
        }),
      ).then((decided) => (Array.isArray(decided) ? decided : [decided]));

    it("queues it behind the running turn, one per connection, never as the user's", async () => {
      const decided = await Effect.runPromise(submit("message-outside"));
      const events = Array.isArray(decided) ? decided : [decided];
      expect(events.map((event) => event.type)).toEqual(["thread.follow-up-queued"]);
      expect(events[0]).toMatchObject({
        payload: { followUp: { messageId: "message-outside", fromOutside: { connectionId } } },
      });
      await expect(
        Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.submit",
              commandId: CommandId.make("cmd-second"),
              threadId: ThreadId.make("thread-follow-up"),
              turnId: TurnId.make("turn-running"),
              message: {
                messageId: MessageId.make("message-second"),
                role: "user",
                text: "and the docs",
                attachments: [],
              },
              delivery: "queue",
              fromOutside: origin,
              createdAt: "2026-01-01T00:00:05.500Z",
            },
            readModel: withThread({ ...working.threads[0]!, queuedFollowUps: [queued] }),
          }),
        ),
      ).rejects.toThrow(/still queued/);
      // Nothing to wait behind: it sends instead.
      await expect(
        Effect.runPromise(
          decideOrchestrationCommand({
            command: {
              type: "thread.follow-up.submit",
              commandId: CommandId.make("cmd-idle"),
              threadId: ThreadId.make("thread-follow-up"),
              turnId: TurnId.make("turn-follow-up"),
              message: {
                messageId: MessageId.make("message-idle"),
                role: "user",
                text: "x",
                attachments: [],
              },
              delivery: "queue",
              fromOutside: origin,
              createdAt: "2026-01-01T00:00:05.500Z",
            },
            readModel: withThread({}),
          }),
        ),
      ).rejects.toThrow(/isn't working anymore/);
    });

    it("sends it under the grant read at send time, or takes it back", async () => {
      const idle = withThread({ queuedFollowUps: [queued] });
      const sent = await sendQueued(idle, origin);
      expect(sent.map((event) => event.type)).toContain("thread.turn-start-requested");
      expect(sent[0]).toMatchObject({
        type: "thread.follow-up-unqueued",
        payload: { reason: "sent" },
      });
      expect(sent.find((event) => event.type === "thread.message-sent")).toMatchObject({
        payload: { messageId: queued.messageId, fromOutside: { connectionId } },
      });

      // No grant read (removed), and a thread raised above the ceiling since.
      for (const taken of [
        await sendQueued(idle),
        await sendQueued(
          withThread({ queuedFollowUps: [queued], runtimeMode: "full-access" }),
          origin,
        ),
      ]) {
        expect(taken).toEqual([
          expect.objectContaining({
            type: "thread.follow-up-unqueued",
            payload: expect.objectContaining({ reason: "cancelled" }),
          }),
        ]);
      }
    });
  });

  describe("questions answered with a message", () => {
    const question = (
      requestId: string,
      eventSequence: number,
      extra: { readonly payload?: object; readonly participantId?: ThreadParticipantId },
    ): OrchestrationThreadActivity => ({
      id: EventId.make(`activity-${requestId}`),
      eventSequence,
      tone: "info",
      kind: "user-input.requested",
      summary: "User input requested",
      payload: {
        requestId,
        questions: [
          {
            id: "question-1",
            header: "Question",
            question: "Postgres or SQLite?",
            options: [],
            multiSelect: false,
          },
        ],
        isBlocking: false,
        ...extra.payload,
      },
      turnId: TurnId.make("turn-follow-up"),
      ...(extra.participantId !== undefined ? { participantId: extra.participantId } : {}),
      createdAt: "2026-01-01T00:00:02.500Z",
    });
    const [thread] = readModelAfterProviderDelivery.threads;
    // The turn is over with three questions open: one its own agent asked to
    // be answered with a message, one answered through the provider, and one
    // another agent in the room asked.
    const readModel: OrchestrationReadModel = {
      ...readModelAfterProviderDelivery,
      threads: [
        {
          ...thread!,
          proposedPlans: [
            {
              id: "plan-waiting",
              turnId: TurnId.make("turn-follow-up"),
              planMarkdown: "# Plan",
              implementedAt: null,
              implementationThreadId: null,
              dismissedAt: null,
              createdAt: now,
              updatedAt: now,
            },
          ],
          activities: [
            question("async-own", 1, { payload: { responseMode: "message" } }),
            question("provider-answered", 2, {}),
            question("async-other-agent", 3, {
              payload: { responseMode: "message" },
              participantId: ThreadParticipantId.make("agent-b"),
            }),
          ],
          queuedFollowUps: [
            {
              messageId: MessageId.make("message-queued-earlier"),
              text: "and the docs",
              attachments: [],
              composer: "typed",
              runtimeMode: "approval-required",
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              createdAt: "2026-01-01T00:00:02.000Z",
            },
          ],
        },
      ],
    };
    const decide = async (command: OrchestrationCommand) => {
      const decided = await Effect.runPromise(decideOrchestrationCommand({ command, readModel }));
      return (Array.isArray(decided) ? decided : [decided]).flatMap((event) =>
        event.type === "thread.activity-appended" &&
        event.payload.activity.kind === "user-input.resolved"
          ? [event.payload.activity.payload]
          : [],
      );
    };
    const typed = (messageId: string) => ({
      messageId: MessageId.make(messageId),
      role: "user" as const,
      text: "Postgres, and keep going",
      attachments: [],
    });

    it("a message the user types closes its agent's open ones", async () => {
      const closing = { requestId: "async-own", reason: "user-message" };
      expect(
        await decide({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-typed-turn"),
          threadId: ThreadId.make("thread-follow-up"),
          message: typed("message-typed-turn"),
          composer: "typed",
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-01-01T00:00:05.000Z",
        }),
      ).toEqual([closing]);
      // Typed with a plan waiting, which the turn implements.
      expect(
        await decide({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-typed-plan-turn"),
          threadId: ThreadId.make("thread-follow-up"),
          message: typed("message-typed-plan-turn"),
          composer: "typed",
          sourceProposedPlan: {
            threadId: ThreadId.make("thread-follow-up"),
            planId: "plan-waiting",
          },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-01-01T00:00:05.000Z",
        }),
      ).toEqual([closing]);
      // Typed while the agent works: queued or steered, the same.
      expect(
        await decide({
          type: "thread.follow-up.submit",
          commandId: CommandId.make("cmd-typed-follow-up"),
          threadId: ThreadId.make("thread-follow-up"),
          turnId: TurnId.make("turn-follow-up"),
          message: typed("message-typed-follow-up"),
          composer: "typed",
          createdAt: "2026-01-01T00:00:05.000Z",
        }),
      ).toEqual([closing]);
    });

    it("a message the user did not just type leaves them open", async () => {
      // Words the user did not write (an agent's, the server's automation).
      expect(
        await decide({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-untyped-turn"),
          threadId: ThreadId.make("thread-follow-up"),
          message: typed("message-untyped-turn"),
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          createdAt: "2026-01-01T00:00:05.000Z",
        }),
      ).toEqual([]);
      // A steer that missed its turn, queued again after the question came.
      expect(
        await decide({
          type: "thread.follow-up.submit",
          commandId: CommandId.make("cmd-requeued"),
          threadId: ThreadId.make("thread-follow-up"),
          turnId: TurnId.make("turn-follow-up"),
          message: typed("message-requeued"),
          delivery: "queue",
          composer: "typed",
          requeued: true,
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      ).toEqual([]);
      // A message queued before the question, sent once the turn is over.
      expect(
        await decide({
          type: "thread.follow-up.send-queued",
          commandId: CommandId.make("cmd-send-queued-earlier"),
          threadId: ThreadId.make("thread-follow-up"),
          messageId: MessageId.make("message-queued-earlier"),
          createdAt: "2026-01-01T00:00:05.000Z",
        }),
      ).toEqual([]);
    });
  });
});
