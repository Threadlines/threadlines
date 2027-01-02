// @effect-diagnostics nodeBuiltinImport:off
import {
  layer as SecretScrubberLive,
  makeSecretScrubber,
  SecretScrubber,
  type SecretScrubberShape,
} from "../../secrets/SecretScrubber.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  OrchestrationReadModel,
  ProviderDriverKind,
  ProviderRuntimeEvent,
  ProviderSession,
  ProviderInstanceId,
  RoomAgentRequestId,
  RuntimeItemId,
} from "@threadlines/contracts";
import {
  ApprovalRequestId,
  ChildRequestBatchId,
  ChildRequestId,
  CheckpointRef,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderItemId,
  ScheduledTaskId,
  type ServerSettings,
  SideTurnId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import { ATTACHMENT_ONLY_PROVIDER_PROMPT } from "@threadlines/shared/fileAttachments";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { toPersistenceSqlError } from "../../persistence/Errors.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import { RepositoryIdentityResolverLive } from "../../project/Layers/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { ProviderRuntimeIngestionLive } from "./ProviderRuntimeIngestion.ts";
import { BackgroundWakeGrace } from "../sessionBackgroundTasks.ts";
import { RealtimeVoiceDevicesLive } from "./RealtimeVoiceDevices.ts";
import { RealtimeVoiceDevices } from "../Services/RealtimeVoiceDevices.ts";

import { buildRoomCatchUp } from "../roomCatchUp.ts";
import { childDeliveryForTurnEnd } from "../childThreadDelivery.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { type AdoptPageInput, AgentPages } from "../../pages/AgentPages.ts";
import * as McpApps from "../../mcpApps/McpApps.ts";
import { McpAppCallRepositoryLive } from "../../persistence/Layers/McpAppCalls.ts";
import { McpAppCallRepository } from "../../persistence/Services/McpAppCalls.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";

function makeTestServerSettingsLayer(overrides: Partial<ServerSettings> = {}) {
  return ServerSettingsService.layerTest(overrides);
}

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asItemId = (value: string): ProviderItemId => ProviderItemId.make(value);
const asEventId = (value: string): EventId => EventId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asThreadId = (value: string): ThreadId => ThreadId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);

type LegacyProviderRuntimeEvent = {
  readonly type: string;
  readonly eventId: EventId;
  readonly provider: ProviderRuntimeEvent["provider"];
  readonly createdAt: string;
  readonly threadId: ThreadId;
  readonly turnId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly payload?: unknown | undefined;
  readonly [key: string]: unknown;
};

type LegacyTurnCompletedEvent = LegacyProviderRuntimeEvent & {
  readonly type: "turn.completed";
  readonly payload?: undefined;
  readonly status: "completed" | "failed" | "interrupted" | "cancelled";
  readonly errorMessage?: string | undefined;
};

function isLegacyTurnCompletedEvent(
  event: LegacyProviderRuntimeEvent,
): event is LegacyTurnCompletedEvent {
  return (
    event.type === "turn.completed" &&
    event.payload === undefined &&
    typeof event.status === "string"
  );
}

function createProviderServiceHarness() {
  const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
  const runtimeSessions: ProviderSession[] = [];
  const interruptedThreadIds: ThreadId[] = [];
  /** Carried sessions dropped; while `dropFails.on`, a drop fails. */
  const droppedCursors: ThreadId[] = [];
  const dropFails = { on: false };

  const unsupported = () => Effect.die(new Error("Unsupported provider call in test")) as never;
  const service: ProviderServiceShape = {
    startSession: () => unsupported(),
    startEarlySession: () => Effect.succeed("unsupported" as const),
    adoptEarlySession: () => Effect.succeed(undefined),
    isEarlySession: () => Effect.succeed(false),
    earlyStartInFlight: () => Effect.succeed(undefined),
    abandonEarlySession: () => Effect.void,
    listExternalThreads: () => unsupported(),
    readExternalThread: () => unsupported(),
    sendTurn: () => unsupported(),
    steerTurn: () => unsupported(),
    startReview: () => unsupported(),
    interruptTurn: ({ threadId }) =>
      Effect.sync(() => {
        interruptedThreadIds.push(threadId);
      }),
    realtimeStart: () => unsupported(),
    realtimeStop: () => unsupported(),
    realtimeAppendAudio: () => unsupported(),
    realtimeListVoices: () => unsupported(),
    releaseBackgroundCommands: () => Effect.void,
    stopBackgroundTask: () => Effect.succeed(false),
    readWorkflowRunFile: () => Effect.die("unused"),
    readWorkflowAgentTranscript: () => Effect.die("unused"),
    saveWorkflowCommand: () => Effect.die("unused"),
    noteExtensionsChanged: () => Effect.void,
    readConversation: () => Effect.succeed(null),
    compactContext: () => unsupported(),
    setThreadGoal: () => unsupported(),
    pauseThreadGoalForStop: () => unsupported(),
    getThreadGoal: () => Effect.succeed(null),
    clearThreadGoal: () => unsupported(),
    respondToRequest: () => unsupported(),
    respondToUserInput: () => unsupported(),
    stopSession: () => unsupported(),
    listSessions: () => Effect.succeed([...runtimeSessions]),
    quiesceThread: () => Effect.succeed({ confirmed: true } as const),
    exportNativeSession: () => Effect.succeed(null),
    importNativeSession: () => Effect.succeed({ refused: "not in this test" }),
    adoptNativeSession: () => Effect.void,
    forgetNativeSession: () => Effect.void,
    dropResumeCursor: (threadId) =>
      dropFails.on
        ? Effect.die(new Error("the session would not stop"))
        : Effect.sync(() => void droppedCursors.push(threadId)),
    noteHistoryDelivered: () => Effect.void,
    getCapabilities: () => Effect.succeed({ sessionModelSwitch: "in-session" }),
    getInstanceInfo: (instanceId) => {
      const driverKind = ProviderDriverKind.make(String(instanceId));
      return Effect.succeed({
        instanceId,
        driverKind,
        displayName: undefined,
        enabled: true,
        continuationIdentity: {
          driverKind,
          continuationKey: `${driverKind}:instance:${instanceId}`,
        },
      });
    },
    rollbackConversation: () => unsupported(),
    readSubagentTranscript: () => unsupported(),
    readSwarmState: () => Effect.succeed({ swarms: [] }),
    readSwarmMemberTranscript: () => unsupported(),
    readCommandOutput: () => unsupported(),
    agentSession: () => Effect.succeed(null),
    sendSubagentInput: () => unsupported(),
    deleteThread: () => unsupported(),
    listAgentProcesses: Effect.succeed([]),
    get streamEvents() {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
  };

  const setSession = (session: ProviderSession): void => {
    const existingIndex = runtimeSessions.findIndex((entry) => entry.threadId === session.threadId);
    if (existingIndex >= 0) {
      runtimeSessions[existingIndex] = session;
      return;
    }
    runtimeSessions.push(session);
  };

  const normalizeLegacyEvent = (event: LegacyProviderRuntimeEvent): ProviderRuntimeEvent => {
    if (isLegacyTurnCompletedEvent(event)) {
      const normalized: Extract<ProviderRuntimeEvent, { type: "turn.completed" }> = {
        ...(event as Omit<Extract<ProviderRuntimeEvent, { type: "turn.completed" }>, "payload">),
        payload: {
          state: event.status,
          ...(typeof event.errorMessage === "string" ? { errorMessage: event.errorMessage } : {}),
        },
      };
      return normalized;
    }

    return event as ProviderRuntimeEvent;
  };

  const emit = (event: LegacyProviderRuntimeEvent): void => {
    Effect.runSync(PubSub.publish(runtimeEventPubSub, normalizeLegacyEvent(event)));
  };

  return {
    service,
    emit,
    setSession,
    interruptedThreadIds,
    droppedCursors,
    dropFails,
  };
}

type ProviderRuntimeTestReadModel = OrchestrationReadModel;
type ProviderRuntimeTestThread = ProviderRuntimeTestReadModel["threads"][number];
type ProviderRuntimeTestMessage = ProviderRuntimeTestThread["messages"][number];
type ProviderRuntimeTestProposedPlan = ProviderRuntimeTestThread["proposedPlans"][number];
type ProviderRuntimeTestActivity = ProviderRuntimeTestThread["activities"][number];
type ProviderRuntimeTestCheckpoint = ProviderRuntimeTestThread["checkpoints"][number];

async function waitForThread(
  readModel: () => Promise<ProviderRuntimeTestReadModel>,
  predicate: (thread: ProviderRuntimeTestThread) => boolean,
  timeoutMs = 10_000,
  threadId: ThreadId = asThreadId("thread-1"),
) {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  const poll = async (): Promise<ProviderRuntimeTestThread> => {
    const snapshot = await readModel();
    const thread = snapshot.threads.find((entry) => entry.id === threadId);
    if (thread && predicate(thread)) {
      return thread;
    }
    if ((await Effect.runPromise(Clock.currentTimeMillis)) >= deadline) {
      throw new Error("Timed out waiting for thread state");
    }
    await Effect.runPromise(Effect.sleep("10 millis"));
    return poll();
  };
  return poll();
}

describe("ProviderRuntimeIngestion", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    | OrchestrationEngineService
    | ProviderRuntimeIngestionService
    | ProjectionSnapshotQuery
    | McpAppCallRepository
    | RealtimeVoiceDevices,
    unknown
  > | null = null;
  let scope: Scope.Closeable | null = null;
  const tempDirs: string[] = [];

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    if (scope) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    scope = null;
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function createHarness(options?: {
    serverSettings?: Partial<ServerSettings>;
    /** False: the project's folder has no git (a general chat's, say). */
    git?: boolean;
    /** Watched keys (SecretScrubber). Absent: none. */
    secretScrubber?: SecretScrubberShape;
    /** How long a thread waits for its agent to wake (BackgroundWakeGrace). */
    wakeGrace?: Duration.Duration;
  }) {
    const workspaceRoot = makeTempDir("t3-provider-project-");
    if (options?.git ?? true) {
      fs.mkdirSync(path.join(workspaceRoot, ".git"));
    }
    const provider = createProviderServiceHarness();
    const adoptedPages: Array<AdoptPageInput> = [];
    const orchestrationLayer = OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
      Layer.provide(OrchestrationEventStoreLive),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(RepositoryIdentityResolverLive),
      Layer.provide(SqlitePersistenceMemory),
    );
    const projectionSnapshotLayer = OrchestrationProjectionSnapshotQueryLive.pipe(
      Layer.provide(RepositoryIdentityResolverLive),
      Layer.provide(SqlitePersistenceMemory),
    );
    const layer = ProviderRuntimeIngestionLive.pipe(
      Layer.provide(Layer.succeed(BackgroundWakeGrace, options?.wakeGrace ?? Duration.millis(20))),
      Layer.provide(
        options?.secretScrubber === undefined
          ? SecretScrubberLive
          : Layer.succeed(SecretScrubber, options.secretScrubber),
      ),
      Layer.provideMerge(
        Layer.mock(AgentPages)({
          adopt: (input) =>
            Effect.sync(() => {
              adoptedPages.push(input);
              return { outcome: "shown" as const, pageId: "page", version: 1, message: "" };
            }),
          assetsDirOf: () => null,
        }),
      ),
      Layer.provideMerge(McpApps.layer.pipe(Layer.provideMerge(McpAppCallRepositoryLive))),
      Layer.provideMerge(RealtimeVoiceDevicesLive),
      Layer.provideMerge(orchestrationLayer),
      Layer.provideMerge(projectionSnapshotLayer),
      Layer.provideMerge(SqlitePersistenceMemory),
      Layer.provideMerge(Layer.succeed(ProviderService, provider.service)),
      Layer.provideMerge(makeTestServerSettingsLayer(options?.serverSettings)),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
      Layer.provideMerge(NodeServices.layer),
    );
    runtime = ManagedRuntime.make(layer);
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
    const ingestion = await runtime.runPromise(Effect.service(ProviderRuntimeIngestionService));
    const mcpAppCalls = await runtime.runPromise(Effect.service(McpAppCallRepository));
    const voiceDevices = await runtime.runPromise(Effect.service(RealtimeVoiceDevices));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(ingestion.start().pipe(Scope.provide(scope)));
    const drain = () => Effect.runPromise(ingestion.drain);

    const createdAt = "2026-01-01T00:00:00.000Z";
    await Effect.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-provider-project-create"),
        projectId: asProjectId("project-1"),
        title: "Provider Project",
        workspaceRoot,
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create"),
        threadId: ThreadId.make("thread-1"),
        projectId: asProjectId("project-1"),
        title: "Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-seed"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    provider.setSession({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: ThreadId.make("thread-1"),
      createdAt,
      updatedAt: createdAt,
    });

    return {
      engine,
      snapshotQuery,
      workspaceRoot,
      readModel: () => Effect.runPromise(snapshotQuery.getSnapshot()),
      emit: provider.emit,
      setProviderSession: provider.setSession,
      interruptedThreadIds: provider.interruptedThreadIds,
      droppedCursors: provider.droppedCursors,
      dropFails: provider.dropFails,
      adoptedPages,
      mcpAppCalls,
      voiceDevices,
      drain,
      flushSideTurn: (threadId: ThreadId, sideTurnId: SideTurnId) =>
        Effect.runPromise(ingestion.flushSideTurn!(threadId, sideTurnId)),
    };
  }

  describe("hiding a key split across pieces, in what is stored", () => {
    const KEY = "sk_test_51HvQq2abc";
    const now = "2026-01-01T00:00:00.000Z";

    it("holds a streamed reply's tail per message and releases it as the message completes", async () => {
      const secretScrubber = makeSecretScrubber();
      secretScrubber.watch("STRIPE_SECRET_KEY", KEY);
      const harness = await createHarness({
        serverSettings: { enableAssistantStreaming: true },
        secretScrubber,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-start-secret"),
          threadId: ThreadId.make("thread-1"),
          message: {
            messageId: asMessageId("message-secret"),
            role: "user",
            text: "print it",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );
      await harness.drain();
      const emit = (id: string, event: Record<string, unknown>) =>
        harness.emit({
          eventId: asEventId(id),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-secret"),
          ...event,
        } as never);
      emit("evt-secret-started", { type: "turn.started" });
      await waitForThread(
        harness.readModel,
        (thread) => thread.session?.activeTurnId === "turn-secret",
      );
      for (const [index, piece] of [
        "Your key is s",
        "k_test_5",
        "1HvQq2abc. Done with the tests",
      ].entries()) {
        emit(`evt-secret-delta-${index}`, {
          type: "content.delta",
          itemId: asItemId("item-secret"),
          payload: { streamKind: "assistant_text", delta: piece },
        });
      }
      emit("evt-secret-completed", {
        type: "item.completed",
        itemId: asItemId("item-secret"),
        payload: { itemType: "assistant_message", status: "completed" },
      });
      const thread = await waitForThread(harness.readModel, (entry) =>
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-secret" && !message.streaming,
        ),
      );
      const message = thread.messages.find(
        (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-secret",
      );
      expect(message?.text).toBe("Your key is [STRIPE_SECRET_KEY hidden]. Done with the tests");
      expect(JSON.stringify(thread)).not.toContain(KEY);
      expect(
        thread.activities.some(
          (activity) =>
            (activity.payload as { warningKind?: string } | null)?.warningKind === "secret-hidden",
        ),
      ).toBe(true);
    });

    /** A harness watching `abcd1234`, with a running turn on thread-1. */
    async function watchingHarness(streaming = true) {
      const secretScrubber = makeSecretScrubber();
      secretScrubber.watch("TOKEN", "abcd1234");
      const harness = await createHarness({
        serverSettings: { enableAssistantStreaming: streaming },
        secretScrubber,
      });
      const emit = (id: string, event: Record<string, unknown>) =>
        harness.emit({
          eventId: asEventId(id),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-held"),
          ...event,
        } as never);
      return { harness, emit };
    }
    const messageText = (
      thread: { messages: ReadonlyArray<ProviderRuntimeTestMessage> },
      id: string,
    ) => thread.messages.find((entry) => entry.id === id)?.text;

    it("sends a completed reply's only text once, when the completion repeats it", async () => {
      const { harness, emit } = await watchingHarness();
      emit("evt-held-only-delta", {
        type: "content.delta",
        itemId: asItemId("item-held-only"),
        payload: { streamKind: "assistant_text", delta: "abc" },
      });
      emit("evt-held-only-done", {
        type: "item.completed",
        itemId: asItemId("item-held-only"),
        payload: { itemType: "assistant_message", status: "completed", detail: "abc" },
      });
      const thread = await waitForThread(harness.readModel, (entry) =>
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-held-only" && !message.streaming,
        ),
      );
      expect(messageText(thread, "assistant:item-held-only")).toBe("abc");
    });

    it("puts a reply's held tail into its message when the session ends", async () => {
      const { harness, emit } = await watchingHarness();
      emit("evt-exit-delta", {
        type: "content.delta",
        itemId: asItemId("item-exit"),
        payload: { streamKind: "assistant_text", delta: "Result: abc" },
      });
      emit("evt-exit", { type: "session.exited", payload: { exitKind: "graceful" } });
      const thread = await waitForThread(harness.readModel, (entry) =>
        entry.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-exit" && message.text === "Result: abc",
        ),
      );
      expect(messageText(thread, "assistant:item-exit")).toBe("Result: abc");
    });

    it("puts a command's held tail into its output when the command ends", async () => {
      const { harness, emit } = await watchingHarness();
      emit("evt-output-tail", {
        type: "content.delta",
        itemId: asItemId("item-output-tail"),
        payload: { streamKind: "command_output", delta: "Result: abc" },
      });
      emit("evt-output-tail-done", {
        type: "item.completed",
        itemId: asItemId("item-output-tail"),
        payload: { itemType: "command_execution", status: "completed" },
      });
      const thread = await waitForThread(harness.readModel, (entry) =>
        entry.activities.some((activity) =>
          JSON.stringify(activity.payload).includes("Result: abc"),
        ),
      );
      expect(JSON.stringify(thread)).toContain("Result: abc");
    });

    it.each([
      ["while it is watched", 0],
      ["once newer keys have pushed it off the list", 200],
    ])("hides a key a side answer only makes whole by joining two items, %s", async (_, newer) => {
      const secretScrubber = makeSecretScrubber();
      const pem = "ab12\n\ncd34";
      secretScrubber.watch("PEM_KEY", pem);
      const harness = await createHarness({ secretScrubber });
      const threadId = asThreadId("thread-1");
      const sideTurnId = SideTurnId.make("0d9e8f7a-6b5c-4d3e-8f1a-2b3c4d5e6f71");
      const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2e");
      const dispatch = (command: Parameters<typeof harness.engine.dispatch>[0]) =>
        Effect.runPromise(harness.engine.dispatch(command));
      // A side answer needs a room with another agent at work.
      await dispatch({
        type: "thread.participant.add",
        commandId: CommandId.make("cmd-secret-side-add-astra"),
        threadId,
        participant: {
          id: astraId,
          handle: "GPT-6 Astra",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
        },
        createdAt: now,
      });
      await dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-secret-side-astra-working"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          participantId: astraId,
          activeTurnId: asTurnId("turn-astra-secret"),
          updatedAt: now,
          lastError: null,
        },
        createdAt: now,
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.side-turn.start",
          commandId: CommandId.make("cmd-secret-side-ask"),
          threadId,
          sideTurnId,
          participantId: null,
          message: { messageId: asMessageId("secret-side-question"), role: "user", text: "why?" },
          createdAt: now,
        }),
      );
      const sideEvent = (id: string, event: Record<string, unknown>) =>
        harness.emit({
          eventId: asEventId(id),
          provider: ProviderDriverKind.make("claudeAgent"),
          threadId,
          createdAt: now,
          turnId: asTurnId("turn-secret-side"),
          sideTurnId,
          ...event,
        } as never);
      sideEvent("evt-secret-side-1", {
        type: "content.delta",
        itemId: "msg-1",
        payload: { streamKind: "assistant_text", delta: "Key: ab12" },
      });
      sideEvent("evt-secret-side-2", {
        type: "content.delta",
        itemId: "msg-2",
        payload: { streamKind: "assistant_text", delta: "cd34 is it." },
      });
      await harness.drain();
      await waitForThread(harness.readModel, (thread) =>
        thread.messages.some((message) => message.text === "Key: [PEM_KEY hidden] is it."),
      );
      for (let index = 0; index < newer; index += 1) {
        secretScrubber.watch(`NEWER_KEY_${index}`, `newer-key-value-${index}-${"x".repeat(12)}`);
      }
      sideEvent("evt-secret-side-done", {
        type: "turn.completed",
        payload: { state: "completed" },
      });
      await harness.drain();
      const settled = await waitForThread(
        harness.readModel,
        (thread) => (thread.sideTurn ?? null) === null,
      );
      const answer = settled.messages.find((message) => message.id === `side-answer:${sideTurnId}`);
      expect(answer?.text).toBe("Key: [PEM_KEY hidden] is it.");
      // Its last part alone ("cd34 is it.") would show half the key.
      expect(answer?.headline).toBe("");
      expect(JSON.stringify(settled)).not.toContain("cd34");
      expect(JSON.stringify(settled)).not.toContain("ab12\\n\\ncd34");
    });

    it("does not flush or misattribute a live side answer when the main session exits", async () => {
      const secretScrubber = makeSecretScrubber();
      secretScrubber.watch("TOKEN", "abcd1234");
      const harness = await createHarness({ secretScrubber });
      const threadId = asThreadId("thread-1");
      const sideTurnId = SideTurnId.make("0d9e8f7a-6b5c-4d3e-8f1a-2b3c4d5e6f72");
      const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2f");
      const dispatch = (command: Parameters<typeof harness.engine.dispatch>[0]) =>
        Effect.runPromise(harness.engine.dispatch(command));

      await dispatch({
        type: "thread.participant.add",
        commandId: CommandId.make("cmd-main-exit-add-astra"),
        threadId,
        participant: {
          id: astraId,
          handle: "GPT-6 Astra",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
        },
        createdAt: now,
      });
      await dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-main-exit-astra-working"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          participantId: astraId,
          activeTurnId: asTurnId("turn-astra-main"),
          updatedAt: now,
          lastError: null,
        },
        createdAt: now,
      });
      await dispatch({
        type: "thread.side-turn.start",
        commandId: CommandId.make("cmd-main-exit-side-ask"),
        threadId,
        sideTurnId,
        participantId: null,
        message: {
          messageId: asMessageId("main-exit-side-question"),
          role: "user",
          text: "status?",
        },
        createdAt: now,
      });
      // Give the primary agent a live check-back too so we can also verify the
      // side runtime's later exit does not mark the main session's check-back dormant.
      await dispatch({
        type: "thread.check-backs.set",
        commandId: CommandId.make("cmd-main-exit-checkback"),
        threadId,
        participantId: null,
        checkBacks: [
          {
            id: "cb-main-1",
            participantId: null,
            scheduledFor: now,
            exact: false,
            recurring: false,
            description: "check build",
            durable: true,
          },
        ],
        createdAt: now,
      });

      const sideEvent = (id: string, event: Record<string, unknown>) =>
        harness.emit({
          eventId: asEventId(id),
          provider: ProviderDriverKind.make("claudeAgent"),
          threadId,
          createdAt: now,
          turnId: asTurnId("turn-side-isolated"),
          sideTurnId,
          ...event,
        } as never);

      // First piece of the side answer is held whole in `heldAssistantText`.
      sideEvent("evt-side-held-1", {
        type: "content.delta",
        itemId: "side-item-1",
        payload: { streamKind: "assistant_text", delta: "abc" },
      });
      await harness.drain();

      // Main session (Astra) exits while the side answer is still live.
      harness.emit({
        eventId: asEventId("evt-main-session-exited"),
        provider: ProviderDriverKind.make("codex"),
        threadId,
        participantId: astraId,
        turnId: asTurnId("turn-astra-main"),
        createdAt: now,
        type: "session.exited",
        payload: { exitKind: "graceful" },
      } as never);
      await harness.drain();

      const midThread = (await harness.readModel()).threads.find((t) => t.id === threadId);
      const prematureAnswer = midThread?.messages.find(
        (message) => message.id === `side-answer:${sideTurnId}`,
      );
      expect(prematureAnswer).toBeUndefined();

      // Side answer finishes with the second half of the watched key, then its side runtime exits.
      sideEvent("evt-side-held-2", {
        type: "content.delta",
        itemId: "side-item-1",
        payload: { streamKind: "assistant_text", delta: "d1234 done." },
      });
      sideEvent("evt-side-done", {
        type: "turn.completed",
        payload: { state: "completed" },
      });
      sideEvent("evt-side-runtime-exited", {
        type: "session.exited",
        payload: { exitKind: "graceful" },
      });
      await harness.drain();

      const settled = await waitForThread(
        harness.readModel,
        (thread) => (thread.sideTurn ?? null) === null,
      );
      const answer = settled.messages.find((message) => message.id === `side-answer:${sideTurnId}`);
      expect(answer).toBeDefined();
      expect(answer?.sideTurnId).toBe(sideTurnId);
      expect(answer?.participantId ?? null).toBeNull();
      expect(answer?.text).toBe("[TOKEN hidden] done.");
      expect(answer?.headline).toBe("[TOKEN hidden] done.");
      expect(JSON.stringify(settled)).not.toContain("abcd1234");
      expect(settled.checkBacks?.find((cb) => cb.id === "cb-main-1")?.dormant).toBeUndefined();
    });

    it("holds command output before its buffer, so no snapshot holds the key", async () => {
      const secretScrubber = makeSecretScrubber();
      secretScrubber.watch("STRIPE_SECRET_KEY", KEY);
      const harness = await createHarness({ secretScrubber });
      const emit = (id: string, event: Record<string, unknown>) =>
        harness.emit({
          eventId: asEventId(id),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-secret-output"),
          ...event,
        } as never);
      const pieces = [
        `env\n${"x".repeat(500)}\nSTRIPE=sk_te`,
        "st_51HvQq2abc\n",
        `${"y".repeat(2100)}\n`,
      ];
      pieces.forEach((piece, index) =>
        emit(`evt-secret-output-${index}`, {
          type: "content.delta",
          itemId: asItemId("item-secret-output"),
          payload: { streamKind: "command_output", delta: piece },
        }),
      );
      await harness.drain();
      const thread = await waitForThread(harness.readModel, (entry) =>
        entry.activities.some((activity) => JSON.stringify(activity).includes("yyyy")),
      );
      expect(JSON.stringify(thread)).not.toContain(KEY);
      expect(
        thread.activities.some(
          (activity) =>
            (activity.payload as { warningKind?: string } | null)?.warningKind === "secret-hidden",
        ),
      ).toBe(true);
    });
  });

  it("hides a watched key that only joining makes whole, in whatever it stores", async () => {
    const secretScrubber = makeSecretScrubber();
    expect(secretScrubber.watch("PEM_KEY", "ab12\ncd34-ef")).toBe(true);
    const harness = await createHarness({ secretScrubber });

    harness.emit({
      type: "auth.status",
      eventId: asEventId("evt-auth-joined"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      payload: { isAuthenticating: true, output: ["ab12", "cd34-ef"] },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.kind === "auth.status"),
    );
    const stored = JSON.stringify(thread);
    expect(stored).not.toContain("ab12\ncd34-ef");
    expect(stored).not.toContain("ab12\\ncd34-ef");
    expect(stored).toContain("[PEM_KEY hidden]");
  });

  it("drops realtime audio deltas before any orchestration event is persisted", async () => {
    const harness = await createHarness();
    const before = await harness.readModel();

    harness.emit({
      type: "thread.realtime.audio.delta",
      eventId: asEventId("evt-realtime-audio-dropped"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      payload: {
        audio: {
          data: "AAEC",
          sampleRate: 24_000,
          numChannels: 1,
          samplesPerChannel: 2,
        },
      },
    });
    await Effect.runPromise(Effect.yieldNow);
    await harness.drain();

    const after = await harness.readModel();
    expect(after.snapshotSequence).toBe(before.snapshotSequence);
    expect(after.threads[0]).toEqual(before.threads[0]);
  });

  it("records finished user realtime transcripts as user messages", async () => {
    const harness = await createHarness();
    // The phone speaks first; the computer takes over before the phone's
    // words come back as a transcript (the WebSocket route notes each as
    // their audio arrives).
    const phone = { kind: "phone" as const, name: "iPhone", os: "iOS" };
    const computer = { kind: "computer" as const, os: "macOS" };
    await Effect.runPromise(harness.voiceDevices.noteSpeaker(asThreadId("thread-1"), phone));
    await Effect.runPromise(harness.voiceDevices.noteSpeaker(asThreadId("thread-1"), computer));

    harness.emit({
      type: "thread.realtime.transcript.done",
      eventId: asEventId("evt-realtime-user-done"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      payload: {
        role: "user",
        text: "What does the failing test cover?",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.role === "user" && message.text === "What does the failing test cover?",
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.role === "user",
    );
    expect(message?.id).toBe("user:realtime:thread-1:evt-realtime-user-done");
    expect(message?.sentFrom).toEqual(phone);

    harness.emit({
      type: "thread.realtime.transcript.done",
      eventId: asEventId("evt-realtime-user-done-2"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: { role: "user", text: "Run it again from here." },
    });
    const after = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) => message.text === "Run it again from here.",
      ),
    );
    expect(
      after.messages.find(
        (entry: ProviderRuntimeTestMessage) => entry.text === "Run it again from here.",
      )?.sentFrom,
    ).toEqual(computer);
  });

  it("turns a side answer into its own answer message, and leaves the working turn alone", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
    const sideTurnId = SideTurnId.make("0d9e8f7a-6b5c-4d3e-8f1a-2b3c4d5e6f70");
    const dispatch = (command: Parameters<typeof harness.engine.dispatch>[0]) =>
      Effect.runPromise(harness.engine.dispatch(command));
    await dispatch({
      type: "thread.participant.add",
      commandId: CommandId.make("cmd-side-add-astra"),
      threadId,
      participant: {
        id: astraId,
        handle: "GPT-6 Astra",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
      },
      createdAt: now,
    });
    await dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-side-astra-working"),
      threadId,
      session: {
        threadId,
        status: "running",
        providerName: "codex",
        runtimeMode: "approval-required",
        participantId: astraId,
        activeTurnId: asTurnId("turn-astra"),
        updatedAt: now,
        lastError: null,
      },
      createdAt: now,
    });
    // While astra works, the user asks the thread's own agent on the side.
    await dispatch({
      type: "thread.side-turn.start",
      commandId: CommandId.make("cmd-side-ask"),
      threadId,
      sideTurnId,
      participantId: null,
      message: { messageId: asMessageId("side-question"), role: "user", text: "why?" },
      createdAt: now,
    });
    const sideEvent = (id: string, event: Record<string, unknown>) =>
      harness.emit({
        eventId: asEventId(id),
        provider: ProviderDriverKind.make("claudeAgent"),
        threadId,
        createdAt: now,
        turnId: asTurnId("turn-side"),
        sideTurnId,
        ...event,
      } as never);
    sideEvent("evt-side-1", {
      type: "content.delta",
      itemId: "msg-1",
      payload: { streamKind: "assistant_text", delta: "Because the retry " },
    });
    sideEvent("evt-side-2", {
      type: "content.delta",
      itemId: "msg-1",
      payload: { streamKind: "assistant_text", delta: "cap is off by one." },
    });
    // It read a file in between, then wrote again: a new paragraph.
    sideEvent("evt-side-3", {
      type: "content.delta",
      itemId: "msg-2",
      payload: { streamKind: "assistant_text", delta: "It came in with the April change." },
    });
    sideEvent("evt-side-done", { type: "turn.completed", payload: { state: "completed" } });
    await harness.drain();

    const settled = await waitForThread(
      harness.readModel,
      (thread) => (thread.sideTurn ?? null) === null,
    );
    const answer = settled.messages.find((message) => message.id === `side-answer:${sideTurnId}`);
    expect(answer).toMatchObject({
      role: "assistant",
      text: "Because the retry cap is off by one.\n\nIt came in with the April change.",
      // What it came to is what it wrote last, after the file it read.
      headline: "It came in with the April change.",
      sideTurnId,
      turnId: null,
      streaming: false,
    });
    expect(answer?.participantId ?? null).toBeNull();
    // Astra's working turn is untouched.
    expect(settled.session).toMatchObject({
      status: "running",
      participantId: astraId,
      activeTurnId: "turn-astra",
    });

    // Anything the side runtime says after it settled is dropped.
    sideEvent("evt-side-late", {
      type: "content.delta",
      payload: { streamKind: "assistant_text", delta: " And more." },
    });
    await harness.drain();
    const after = (await harness.readModel()).threads.find((thread) => thread.id === threadId);
    expect(
      after?.messages.find((message) => message.id === `side-answer:${sideTurnId}`)?.text,
    ).toBe("Because the retry cap is off by one.\n\nIt came in with the April change.");
  });

  const fileQuestion = {
    isBlocking: false,
    responseMode: "message" as const,
    canLeaveUnanswered: true,
    questions: [
      {
        id: "part",
        header: "Question",
        question: "Could you resend part 1?",
        options: [{ label: "Send patch", description: "Send patch" }],
      },
    ],
  };

  it.each(["report", "detached", "person", "steer", "blocking"] as const)(
    "routes a Fleet question by the turn's sender (%s)",
    async (source) => {
      const harness = await createHarness();
      const createdAt = "2026-01-01T00:00:00.000Z";
      const threadId = asThreadId("windows");
      const requestId = ChildRequestId.make("test-on-windows");
      const messageId = asMessageId("test-request");
      const turnId = asTurnId("test-turn");
      const parent = asThreadId("parent");
      const environmentId = EnvironmentId.make("mac");
      const dispatch = (command: Parameters<typeof harness.engine.dispatch>[0]) =>
        Effect.runPromise(harness.engine.dispatch(command));
      await dispatch({
        type: "thread.create",
        commandId: CommandId.make("windows-create"),
        threadId,
        projectId: asProjectId("project-1"),
        title: "Windows",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
        remoteOrigin: {
          linkDeviceId: "link",
          environmentId,
          environmentLabel: "Mac",
          threadId: parent,
          threadTitle: "Parent",
        },
      });
      harness.setProviderSession({
        provider: ProviderDriverKind.make("codex"),
        status: "ready",
        runtimeMode: "approval-required",
        threadId,
        createdAt,
        updatedAt: createdAt,
      });
      await dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("test-request-start"),
        threadId,
        message: { messageId, role: "user", text: "Test this patch.", attachments: [] },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
        ...(source === "person"
          ? {}
          : {
              fromThread: {
                threadId: parent,
                requestId,
                kind: "request" as const,
                environmentId,
                ...(source === "detached" ? { noReport: true as const } : {}),
              },
            }),
      });
      await dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("bind-test-turn"),
        threadId,
        turnStartedBy: { messageId },
        createdAt,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          updatedAt: createdAt,
          lastError: null,
        },
      });
      if (source === "steer") {
        await dispatch({
          type: "thread.follow-up.accept",
          commandId: CommandId.make("accepted-steer"),
          threadId,
          turnId,
          message: {
            messageId: asMessageId("steering"),
            role: "user",
            text: "Ask me.",
            attachments: [],
          },
          composer: "plain",
          createdAt,
        });
      }
      harness.emit({
        type: "user-input.requested",
        eventId: asEventId("ask-part"),
        threadId,
        turnId,
        provider: ProviderDriverKind.make("codex"),
        createdAt,
        requestId: ApprovalRequestId.make("part-1"),
        payload: source === "blocking" ? { questions: fileQuestion.questions } : fileQuestion,
      });
      await harness.drain();
      const child = await waitForThread(
        harness.readModel,
        (entry) => entry.activities.some((a) => a.id === "ask-part"),
        10000,
        threadId,
      );
      const question = child.activities.find((a) => a.id === "ask-part");
      if (source !== "report") {
        expect(question?.kind).toBe("user-input.requested");
        return;
      }
      expect(question?.kind).toBe("agent.requester-question");
      expect(child.activities.some((a) => a.kind === "user-input.requested")).toBe(false);
      const request = { requestId, childMessageId: messageId, status: "running" as const };
      const expected = {
        requestId,
        reply: { text: expect.stringContaining("Could you resend part 1?\n- Send patch") },
      };
      for (const outcome of ["completed", "failed"] as const) {
        expect(
          childDeliveryForTurnEnd({
            owned: [request],
            child,
            end: { turnId, outcome },
            pendingMessageId: messageId,
            awaitedBackgroundTaskCount: 0,
          }),
        ).toMatchObject(expected);
      }
      expect(
        childDeliveryForTurnEnd({
          owned: [{ ...request, status: "awaiting_background", candidateTurnId: turnId }],
          child,
          end: { turnId: asTurnId("background"), outcome: "completed" },
          pendingMessageId: null,
          continuesWaitingAnswer: true,
          awaitedBackgroundTaskCount: 0,
        }),
      ).toMatchObject(expected);
    },
  );

  // A thread where the thread's own agent handed work to astra, and astra's
  // turn for it ended in `finalState`, after writing its answer.
  async function handOffToAstra(finalState: "completed" | "failed", ask = false) {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
    const requestId = RoomAgentRequestId.make("request-hand-off");
    const dispatch = (command: Parameters<typeof harness.engine.dispatch>[0]) =>
      Effect.runPromise(harness.engine.dispatch(command));
    const setSession = (
      id: string,
      participantId: ThreadParticipantId | null,
      turn: string | null,
      startedBy?: string,
    ) =>
      dispatch({
        type: "thread.session.set",
        commandId: CommandId.make(id),
        threadId,
        // As the reactor names the message the provider took the turn for.
        ...(startedBy !== undefined
          ? { turnStartedBy: { messageId: asMessageId(startedBy) } }
          : {}),
        session: {
          threadId,
          status: turn === null ? "ready" : "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          participantId,
          activeTurnId: turn === null ? null : asTurnId(turn),
          updatedAt: now,
          lastError: null,
        },
        createdAt: now,
      });
    await dispatch({
      type: "thread.participant.add",
      commandId: CommandId.make("cmd-hand-off-add-astra"),
      threadId,
      participant: {
        id: astraId,
        handle: "astra",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
      },
      createdAt: now,
    });
    // The thread's own agent hands the work to astra, and its turn completes.
    await setSession("cmd-caller-working", null, "turn-caller");
    await dispatch({
      type: "thread.agent-request.submit",
      commandId: CommandId.make("cmd-hand-off"),
      threadId,
      requestId,
      kind: "hand_off",
      from: { participantId: null },
      to: { participantId: astraId },
      callerTurnId: asTurnId("turn-caller"),
      chainEpoch: 0,
      message: { messageId: asMessageId("hand-off-request"), text: "Fix the retry tests." },
      createdAt: now,
    });
    await dispatch({
      type: "thread.agent-request.queue",
      commandId: CommandId.make("cmd-hand-off-queue"),
      threadId,
      requestId,
      createdAt: now,
    });
    await setSession("cmd-caller-done", null, null);
    await dispatch({
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("cmd-hand-off-send"),
      threadId,
      messageId: asMessageId("hand-off-request"),
      createdAt: now,
    });
    await setSession("cmd-astra-working", astraId, "turn-astra", "hand-off-request");

    const astraEvent = (id: string, event: Record<string, unknown>) =>
      harness.emit({
        eventId: asEventId(id),
        provider: ProviderDriverKind.make("codex"),
        threadId,
        participantId: astraId,
        createdAt: now,
        turnId: asTurnId("turn-astra"),
        ...event,
      } as never);
    astraEvent("evt-astra-started", { type: "turn.started" });
    if (ask)
      astraEvent("evt-astra-question", {
        type: "user-input.requested",
        requestId: ApprovalRequestId.make("room-question"),
        payload: fileQuestion,
      });
    astraEvent("evt-astra-1", {
      type: "content.delta",
      itemId: "msg-astra",
      payload: { streamKind: "assistant_text", delta: "Fixed the retry " },
    });
    astraEvent("evt-astra-2", {
      type: "content.delta",
      itemId: "msg-astra",
      payload: { streamKind: "assistant_text", delta: "tests." },
    });
    // The answer finishes as an item before the turn ends, as it normally does.
    astraEvent("evt-astra-item-done", {
      type: "item.completed",
      itemId: "msg-astra",
      payload: { itemType: "assistant_message", status: "completed" },
    });
    astraEvent("evt-astra-done", { type: "turn.completed", payload: { state: finalState } });
    await harness.drain();

    const thread = await waitForThread(
      harness.readModel,
      (entry) => (entry.agentRequests?.open ?? []).length === 0,
    );
    return { thread, requestId, astraId };
  }

  it("sends a hand-off's final reply back to the agent that handed off, once its words are final", async () => {
    const { thread, requestId, astraId } = await handOffToAstra("completed");
    // The whole final reply goes back, written by astra, for the thread's own agent.
    const reply = thread.messages.find((message) => message.id === `hand-off-reply:${requestId}`);
    expect(reply).toMatchObject({
      text: "Fixed the retry tests.",
      fromAgent: { participantId: astraId },
      requestKind: "reply",
    });
    expect(reply?.participantId ?? null).toBeNull();
    expect(thread.queuedFollowUps?.map((entry) => entry.messageId)).toEqual([
      `hand-off-reply:${requestId}`,
    ]);
    expect(
      thread.messages.find((message) => message.id === "hand-off-request")?.requestOutcome,
    ).toBe("answered");
  });

  it("returns a question with the later answer to the room agent that handed off", async () => {
    const { thread, requestId } = await handOffToAstra("completed", true);
    const reply = thread.messages.find((message) => message.id === `hand-off-reply:${requestId}`);
    expect(reply?.text).toContain("Could you resend part 1?");
    expect(reply?.text).toContain("Fixed the retry tests.");
    expect(thread.activities.some((a) => a.kind === "user-input.requested")).toBe(false);
  });

  it("keeps a failed hand-off's question for the caller's next turn without waking it", async () => {
    const { thread, requestId } = await handOffToAstra("failed", true);
    expect(thread.messages.some((message) => message.id === `hand-off-reply:${requestId}`)).toBe(
      false,
    );
    expect(thread.activities.some((a) => a.kind === "user-input.requested")).toBe(false);
    const input = {
      thread,
      messageId: asMessageId("next-turn"),
      participantId: null,
      cursor: null,
      lane: "main" as const,
    };
    const caughtUp = buildRoomCatchUp(input);
    expect(caughtUp?.note).toContain("Could you resend part 1?");
    expect(
      buildRoomCatchUp({ ...input, cursor: { conversationId: "caller", ...caughtUp!.cursor } })
        ?.note,
    ).toBeUndefined();
  });

  it("fails a hand-off whose turn failed, and sends no reply", async () => {
    const { thread, requestId } = await handOffToAstra("failed");
    expect(thread.messages.some((message) => message.id === `hand-off-reply:${requestId}`)).toBe(
      false,
    );
    expect(
      thread.messages.find((message) => message.id === "hand-off-request")?.requestOutcome,
    ).toBe("failed");
  });

  it("stops a room agent that starts working on its own while another agent holds the thread", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.participant.add",
        commandId: CommandId.make("cmd-room-add-astra"),
        threadId,
        participant: {
          id: astraId,
          handle: "astra",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-room-astra-working"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          participantId: astraId,
          activeTurnId: asTurnId("turn-astra"),
          updatedAt: now,
          lastError: null,
        },
        createdAt: now,
      }),
    );

    // The thread's own agent wakes up: a dev server it left running exited.
    harness.setProviderSession({
      provider: ProviderDriverKind.make("claudeAgent"),
      status: "running",
      runtimeMode: "approval-required",
      threadId,
      activeTurnId: asTurnId("turn-wake"),
      createdAt: now,
      updatedAt: now,
    });
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-idle-agent-wakes"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId,
      createdAt: now,
      turnId: asTurnId("turn-wake"),
    });
    await harness.drain();
    // The stop is sent on the side, so ingestion never waits on the provider.
    for (let attempt = 0; attempt < 100 && harness.interruptedThreadIds.length === 0; attempt++) {
      await Effect.runPromise(Effect.sleep("10 millis"));
    }

    expect(harness.interruptedThreadIds).toEqual([threadId]);
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session).toMatchObject({
      participantId: astraId,
      activeTurnId: "turn-astra",
    });
  });

  it("keeps what a room agent left running through another agent's turn, until it ends", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
    const base = { provider: ProviderDriverKind.make("codex"), threadId, createdAt: now } as const;
    const session = async () => {
      await harness.drain();
      return (await harness.readModel()).threads.find((entry) => entry.id === threadId)?.session;
    };
    const ownSnapshot = (id: string, taskIds: ReadonlyArray<string>) =>
      harness.emit({
        ...base,
        type: "task.snapshot.updated",
        eventId: asEventId(id),
        payload: {
          tasks: taskIds.map((taskId) => ({ taskId, kind: "command" as const, awaited: false })),
        },
      });
    const send = (id: string, participantId: ThreadParticipantId | null) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-${id}`),
          threadId,
          message: { messageId: asMessageId(id), role: "user", text: "Go on", attachments: [] },
          participantId,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );
    const endTurn = (id: string, participantId: ThreadParticipantId | null) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-${id}`),
          threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            runtimeMode: "approval-required",
            participantId,
            activeTurnId: null,
            updatedAt: now,
            lastError: null,
          },
          createdAt: now,
        }),
      );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.participant.add",
        commandId: CommandId.make("cmd-room-add-astra"),
        threadId,
        participant: {
          id: astraId,
          handle: "astra",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
        },
        createdAt: now,
      }),
    );
    ownSnapshot("evt-server-started", ["server"]);
    await harness.drain();

    // Astra takes the thread, and its own runtime starts with no tasks.
    await send("to-astra", astraId);
    harness.emit({
      ...base,
      type: "session.started",
      eventId: asEventId("evt-astra-started"),
      participantId: astraId,
      payload: {},
    });
    expect(await session()).toMatchObject({
      participantId: astraId,
      pendingBackgroundTaskCount: 0,
      otherAgentsLeftRunningTasks: [{ kind: "command", taskId: "server", participantId: null }],
    });

    ownSnapshot("evt-second-server", ["server", "docs"]);
    expect((await session())?.otherAgentsLeftRunningTasks).toHaveLength(2);

    // Back with its agent, the commands are its session's own again.
    await endTurn("astra-done", astraId);
    await send("back-to-own", null);
    const returned = await session();
    expect(returned).toMatchObject({
      pendingBackgroundTaskCount: 2,
      awaitedBackgroundTaskCount: 0,
      leftRunningTasks: [{ taskId: "server" }, { taskId: "docs" }],
    });
    expect(returned?.participantId ?? null).toBeNull();
    expect(returned?.otherAgentsLeftRunningTasks).toBeUndefined();

    // Its runtime ends while Astra has the thread, and the commands with it.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-own-done"),
        threadId,
        keepBackgroundTasks: true,
        session: { ...returned!, status: "ready", activeTurnId: null },
        createdAt: now,
      }),
    );
    await send("to-astra-again", astraId);
    expect((await session())?.otherAgentsLeftRunningTasks).toHaveLength(2);
    harness.emit({
      ...base,
      type: "session.exited",
      eventId: asEventId("evt-own-exited"),
      payload: { exitKind: "graceful" },
    });
    expect((await session())?.otherAgentsLeftRunningTasks).toBeUndefined();

    // The same, with Astra taking the thread while the exit is being recorded.
    await endTurn("astra-done-again", astraId);
    await send("back-to-own-again", null);
    await endTurn("own-done-again", null);
    ownSnapshot("evt-server-restarted", ["server"]);
    expect((await session())?.leftRunningTasks).toHaveLength(1);
    const dispatch = harness.engine.dispatch;
    const racing = vi.spyOn(harness.engine, "dispatch").mockImplementation((command) => {
      if (command.type !== "thread.session.set" || command.session.status !== "stopped") {
        return dispatch(command);
      }
      racing.mockRestore();
      return Effect.promise(() => send("to-astra-racing", astraId)).pipe(
        Effect.andThen(dispatch(command)),
      );
    });
    harness.emit({
      ...base,
      type: "session.exited",
      eventId: asEventId("evt-own-exited-racing"),
      payload: { exitKind: "graceful" },
    });
    const taken = await session();
    expect(taken?.participantId).toBe(astraId);
    expect(taken?.otherAgentsLeftRunningTasks).toBeUndefined();
  });

  it("keeps a receipt for the user's command, and none for the agent's steps", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const send = harness.engine.dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-turn-start-receipt"),
      threadId,
      message: {
        messageId: asMessageId("message-receipt"),
        role: "user",
        text: "run the tests",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      createdAt: now,
    });
    const sent = await Effect.runPromise(send);
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-step-receipt"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: now,
      turnId: asTurnId("turn-1"),
      itemId: RuntimeItemId.make("call-receipt"),
      payload: { itemType: "command_execution", status: "completed", title: "Ran a command" },
    });
    await harness.drain();

    const readEvents = () =>
      Effect.runPromise(
        harness.engine.readThreadEvents({
          threadId,
          fromSequenceExclusive: 0,
          toSequenceInclusive: Number.MAX_SAFE_INTEGER,
          limit: 100,
        }),
      );
    const events = await readEvents();
    const receiptOf = (event: (typeof events)[number] | undefined) =>
      Effect.runPromise(harness.engine.getCommandReceipt(event!.commandId!));
    const step = events.find(
      (event) =>
        event.type === "thread.activity-appended" &&
        event.payload.activity.kind === "tool.completed",
    );
    expect(step?.commandId).toContain("evt-step-receipt");
    expect(Option.isNone(await receiptOf(step))).toBe(true);

    // Sent again after a lost answer, the user's message is still sent once.
    expect(await Effect.runPromise(send)).toEqual(sent);
    await harness.drain();
    expect(await readEvents()).toHaveLength(events.length);
  });

  it("keeps an MCP app's call for its card, and puts only the app on the step", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const bigResult = { content: [{ type: "text", text: "x".repeat(10_000) }] };
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-mcp-app-call"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      threadId,
      createdAt: now,
      turnId: asTurnId("turn-1"),
      itemId: RuntimeItemId.make("call-counter"),
      payload: {
        itemType: "mcp_tool_call",
        status: "completed",
        title: "MCP tool call",
        mcpApp: {
          server: "probe-apps",
          tool: "show_counter",
          resourceUri: "ui://probe-apps/counter.html",
          arguments: { start: 3 },
          result: bigResult,
        },
      },
    });
    await harness.drain();

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.kind === "tool.completed"),
    );
    const step = thread.activities.find((activity) => activity.kind === "tool.completed");
    expect(step?.payload).toMatchObject({
      mcpApp: {
        server: "probe-apps",
        tool: "show_counter",
        resourceUri: "ui://probe-apps/counter.html",
      },
    });
    expect(Object.keys((step?.payload ?? {}) as object)).not.toContain("result");
    // The whole result is kept for the view, uncut by the step's limits.
    const kept = await Effect.runPromise(
      harness.mcpAppCalls.get({ threadId, toolCallId: "call-counter" }),
    );
    expect(Option.getOrThrow(kept)).toMatchObject({
      providerInstanceId: "codex",
      participantId: null,
      call: { arguments: { start: 3 }, result: bigResult },
      truncated: false,
    });

    // A side answer's call is kept too, never as its agent's own session's.
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-mcp-app-side-call"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      threadId,
      sideTurnId: SideTurnId.make("side-mcp-app"),
      createdAt: now,
      itemId: RuntimeItemId.make("call-side-counter"),
      payload: {
        itemType: "mcp_tool_call",
        status: "completed",
        mcpApp: {
          server: "probe-apps",
          tool: "show_counter",
          resourceUri: "ui://probe-apps/counter.html",
          result: null,
        },
      },
    });
    await harness.drain();
    const side = await Effect.runPromise(
      harness.mcpAppCalls.get({ threadId, toolCallId: "call-side-counter" }),
    );
    expect(Option.getOrThrow(side).providerThreadId).toBeNull();
  });

  it("keeps a room agent's check-backs while another agent works, and notes one it had to skip", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.participant.add",
        commandId: CommandId.make("cmd-check-back-add-astra"),
        threadId,
        participant: {
          id: astraId,
          handle: "astra",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-check-back-astra-working"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          participantId: astraId,
          activeTurnId: asTurnId("turn-astra"),
          updatedAt: now,
          lastError: null,
        },
        createdAt: now,
      }),
    );

    // The thread's own Claude reports a check-back while Astra holds the room.
    harness.emit({
      type: "session.check-backs.updated",
      eventId: asEventId("evt-check-backs"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId,
      createdAt: now,
      payload: {
        checkBacks: [
          {
            id: "job-1",
            scheduledFor: "2026-01-01T00:15:00.000Z",
            exact: true,
            recurring: false,
            description: "Waiting for CI",
            durable: false,
          },
        ],
      },
    });
    await harness.drain();
    let thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.checkBacks).toEqual([
      {
        id: "job-1",
        participantId: null,
        scheduledFor: "2026-01-01T00:15:00.000Z",
        exact: true,
        recurring: false,
        description: "Waiting for CI",
        durable: false,
      },
    ]);

    // It fires while Astra still works: the turn is stopped, and the chat says so.
    harness.setProviderSession({
      provider: ProviderDriverKind.make("claudeAgent"),
      status: "running",
      runtimeMode: "approval-required",
      threadId,
      activeTurnId: asTurnId("turn-check-back"),
      createdAt: now,
      updatedAt: now,
    });
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-check-back-fires"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId,
      createdAt: now,
      turnId: asTurnId("turn-check-back"),
      payload: {
        trigger: {
          kind: "check-back",
          checkBackId: "job-1",
          scheduledFor: "2026-01-01T00:15:00.000Z",
        },
      },
    });
    await harness.drain();
    thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(
      thread?.activities
        .filter((activity) => activity.kind.startsWith("check-back."))
        .map((activity) => activity.kind),
    ).toEqual(["check-back.skipped"]);
  });

  it("keeps that a goal's own limit ended it", async () => {
    const harness = await createHarness();
    const at = "2026-01-01T00:00:00.000Z";
    harness.emit({
      type: "goal.updated",
      eventId: asEventId("evt-goal-stopped"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: at,
      payload: {
        goal: {
          objective: "Tests pass, or stop after 20 turns",
          status: "complete",
          endedByLimit: true,
          tokensUsed: 10,
          timeUsedSeconds: 5,
          createdAt: at,
          updatedAt: at,
        },
      },
    });
    await harness.drain();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
    expect(thread?.goal).toMatchObject({ status: "complete", endedByLimit: true });
  });

  it("ends a check-back the stopped turn set, and keeps saved jobs a partial list lacks", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const dispatch = (command: Parameters<typeof harness.engine.dispatch>[0]) =>
      Effect.runPromise(harness.engine.dispatch(command));
    const saved = {
      id: "cron-saved",
      participantId: null,
      scheduledFor: "2026-01-02T09:00:00.000Z",
      exact: false,
      recurring: true,
      durable: true,
    };
    await dispatch({
      type: "thread.check-backs.set",
      commandId: CommandId.make("cmd-saved-job"),
      threadId,
      participantId: null,
      checkBacks: [saved],
      createdAt: now,
    });
    await dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-claude-working"),
      threadId,
      session: {
        threadId,
        status: "running",
        providerName: "claudeAgent",
        runtimeMode: "approval-required",
        activeTurnId: asTurnId("turn-1"),
        updatedAt: now,
        lastError: null,
      },
      createdAt: now,
    });
    await dispatch({
      type: "thread.turn.interrupt",
      commandId: CommandId.make("cmd-stop"),
      threadId,
      createdAt: now,
    });
    const cancelsSoFar = async () =>
      (await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)))).filter(
        (event) => event.type === "thread.check-back-cancel-requested",
      ).length;
    const cancelsAtStop = await cancelsSoFar();

    // A fresh runtime's first word, from the turn just stopped: a new job,
    // before Claude reported the saved one it restored.
    const wakeup = {
      id: "wakeup:1",
      scheduledFor: "2026-01-01T00:15:00.000Z",
      exact: true,
      recurring: false,
      durable: false,
    };
    harness.emit({
      type: "session.check-backs.updated",
      eventId: asEventId("evt-check-backs-after-stop"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId,
      createdAt: now,
      payload: { checkBacks: [wakeup], partial: true },
    });
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.checkBacks).toEqual([{ ...wakeup, participantId: null }, saved]);
    expect(await cancelsSoFar()).toBe(cancelsAtStop + 1);
  });

  it("reports a child's check-back to its parent, and settles one its exiting runtime took with it once (sequence 6)", async () => {
    const harness = await createHarness();
    const createdAt = "2026-01-01T00:00:00.000Z";
    const child = asThreadId("child-1");
    // thread-1 is the parent; child-1 reports to it.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-child-create"),
        threadId: child,
        projectId: asProjectId("project-1"),
        title: "Watch CI",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        parentThreadId: asThreadId("thread-1"),
        attachedToParent: true,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-child-session-seed"),
        threadId: child,
        session: {
          threadId: child,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: child,
      createdAt,
      updatedAt: createdAt,
    });
    const event = (type: string, id: string, extra: Record<string, unknown> = {}) =>
      ({
        type,
        eventId: asEventId(id),
        provider: ProviderDriverKind.make("codex"),
        threadId: child,
        createdAt: "2026-01-01T00:00:01.000Z",
        ...extra,
      }) as never;
    const reportsIn = async () =>
      (await harness.readModel()).threads
        .find((entry) => entry.id === asThreadId("thread-1"))
        ?.messages.filter((message) => message.fromThread?.followUp === true) ?? [];

    // A check-back fires: the provider starts a turn with no message.
    harness.emit(
      event("turn.started", "evt-child-check-back", {
        turnId: asTurnId("child-turn-1"),
        payload: { trigger: { kind: "check-back" } },
      }),
    );
    await harness.drain();
    let childThread = await waitForThread(
      harness.readModel,
      (entry) => (entry.childRequests.owedReports ?? []).length === 1,
      10_000,
      child,
    );
    expect(childThread.childRequests.owedReports).toMatchObject([{ turnId: "child-turn-1" }]);

    // Codex exits with only session.exited: the exit's handler settles it.
    harness.emit(
      event("session.exited", "evt-child-exited", {
        payload: { reason: "Codex app-server exited", exitKind: "error" },
      }),
    );
    await harness.drain();
    childThread = await waitForThread(
      harness.readModel,
      (entry) => entry.childRequests.owedReports === undefined,
      10_000,
      child,
    );
    expect((await reportsIn()).map((message) => message.text)).toEqual([
      "'Watch CI' stopped before it finished: Codex app-server exited. Send it a message with thread_send to continue.",
    ]);

    // The next turn starts: nothing is left to settle, so nothing goes twice.
    harness.emit(event("turn.started", "evt-child-next", { turnId: asTurnId("child-turn-2") }));
    await harness.drain();
    expect(await reportsIn()).toHaveLength(1);
  });

  it("takes a check-back that fires while a message is being prepared for its own turn, not the message's (finding 2)", async () => {
    const harness = await createHarness();
    const createdAt = "2026-01-01T00:00:00.000Z";
    const child = asThreadId("child-2");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-child-2-create"),
        threadId: child,
        projectId: asProjectId("project-1"),
        title: "Watch CI",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        parentThreadId: asThreadId("thread-1"),
        attachedToParent: true,
        createdAt,
      }),
    );
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: child,
      createdAt,
      updatedAt: createdAt,
    });
    // An automatic fix's message is being prepared: it owes a report.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-child-2-turn"),
        threadId: child,
        message: {
          messageId: asMessageId("fix-message"),
          role: "user",
          text: "CI failed; fix it.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    // A check-back fires first.
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-child-2-check-back"),
      provider: ProviderDriverKind.make("codex"),
      threadId: child,
      createdAt: "2026-01-01T00:00:02.000Z",
      turnId: asTurnId("check-back-turn"),
      payload: { trigger: { kind: "check-back" } },
    } as never);
    await harness.drain();
    const owed = (
      await waitForThread(
        harness.readModel,
        (entry) => (entry.childRequests.owedReports ?? []).length === 2,
        10_000,
        child,
      )
    ).childRequests.owedReports;
    // Both stay owed: the message waits for its own turn, the check-back owes its own.
    expect(owed).toMatchObject([{ messageId: "fix-message" }, { turnId: "check-back-turn" }]);
    // The check-back starts a task: a second running update that names no message.
    harness.emit({
      type: "task.snapshot.updated",
      eventId: asEventId("evt-child-2-task"),
      provider: ProviderDriverKind.make("codex"),
      threadId: child,
      createdAt: "2026-01-01T00:00:03.000Z",
      payload: {
        tasks: [
          { taskId: "task-1", taskType: "local_bash", kind: "command", description: "Run CI" },
        ],
      },
    } as never);
    await harness.drain();
    // The check-back's turn ends: it settles its own report, never the message's.
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-child-2-check-back-done"),
      provider: ProviderDriverKind.make("codex"),
      threadId: child,
      createdAt: "2026-01-01T00:00:04.000Z",
      turnId: asTurnId("check-back-turn"),
      payload: { state: "completed" },
    } as never);
    await harness.drain();
    const after = await waitForThread(
      harness.readModel,
      (entry) => (entry.childRequests.owedReports ?? []).length === 1,
      10_000,
      child,
    );
    expect(after.childRequests.owedReports).toMatchObject([{ messageId: "fix-message" }]);
  });

  it("takes a turn Claude opens by itself while a message is being prepared for its own (finding 1)", async () => {
    const harness = await createHarness();
    const createdAt = "2026-01-01T00:00:00.000Z";
    const child = asThreadId("child-3");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-child-3-create"),
        threadId: child,
        projectId: asProjectId("project-1"),
        title: "Watch CI",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        parentThreadId: asThreadId("thread-1"),
        attachedToParent: true,
        createdAt,
      }),
    );
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: child,
      createdAt,
      updatedAt: createdAt,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-child-3-turn"),
        threadId: child,
        message: {
          messageId: asMessageId("fix-message-3"),
          role: "user",
          text: "CI failed; fix it.",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    // A background agent finishes: Claude opens a turn with no trigger.
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-child-3-synthetic"),
      provider: ProviderDriverKind.make("codex"),
      threadId: child,
      createdAt: "2026-01-01T00:00:02.000Z",
      turnId: asTurnId("background-turn"),
      payload: {},
      raw: { source: "claude.sdk.message", method: "claude/synthetic-turn-start", payload: {} },
    } as never);
    await harness.drain();
    const owed = (
      await waitForThread(
        harness.readModel,
        (entry) => (entry.childRequests.owedReports ?? []).length === 2,
        10_000,
        child,
      )
    ).childRequests.owedReports;
    expect(owed).toMatchObject([{ messageId: "fix-message-3" }, { turnId: "background-turn" }]);
  });

  it("never lets an unmarked provider turn during a request's preparation answer that request (round 4)", async () => {
    const harness = await createHarness();
    const createdAt = "2026-01-01T00:00:00.000Z";
    const parent = asThreadId("thread-1");
    const child = asThreadId("child-goal");
    const requestId = ChildRequestId.make("request-goal");
    const childMessageId = asMessageId("request-goal-message");
    const modelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    };
    const dispatch = (command: Parameters<typeof harness.engine.dispatch>[0]) =>
      Effect.runPromise(harness.engine.dispatch(command));
    // The parent's agent asks during its own turn.
    await dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-goal-parent-running"),
      threadId: parent,
      session: {
        threadId: parent,
        status: "running",
        providerName: "codex",
        runtimeMode: "approval-required",
        activeTurnId: asTurnId("parent-turn"),
        updatedAt: createdAt,
        lastError: null,
      },
      createdAt,
    });
    await dispatch({
      type: "thread.child.start",
      commandId: CommandId.make("cmd-goal-child-start"),
      threadId: parent,
      batchId: ChildRequestBatchId.make("batch-goal"),
      from: { participantId: null },
      callerTurnId: asTurnId("parent-turn"),
      mode: "auto",
      children: [
        {
          requestId,
          childThreadId: child,
          childMessageId,
          launch: {
            title: "Watch CI",
            prompt: "Watch CI until it is green.",
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            reportBack: true,
            runSetup: false,
            workspace: { kind: "project_folder" },
          },
        },
      ],
      createdAt,
    });
    await dispatch({
      type: "thread.create",
      commandId: CommandId.make("cmd-goal-child-create"),
      threadId: child,
      projectId: asProjectId("project-1"),
      title: "Watch CI",
      modelSelection,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      branch: null,
      worktreePath: null,
      parentThreadId: parent,
      attachedToParent: true,
      createdAt,
    });
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: child,
      createdAt,
      updatedAt: createdAt,
    });
    // The parent's request is being prepared in the child.
    await dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-goal-request-turn"),
      threadId: child,
      message: {
        messageId: childMessageId,
        role: "user",
        text: "Watch CI until it is green.",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      fromThread: { threadId: parent, requestId, kind: "request" },
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    // Codex starts a goal's turn, with no trigger and no synthetic mark, and ends it.
    for (const [type, id] of [
      ["turn.started", "evt-goal-started"],
      ["turn.completed", "evt-goal-completed"],
    ] as const) {
      harness.emit({
        type,
        eventId: asEventId(id),
        provider: ProviderDriverKind.make("codex"),
        threadId: child,
        createdAt: "2026-01-01T00:00:02.000Z",
        turnId: asTurnId("goal-turn"),
        ...(type === "turn.completed" ? { payload: { state: "completed" } } : {}),
      } as never);
      await harness.drain();
    }
    const parentThread = await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status !== undefined,
      10_000,
      parent,
    );
    // The request still waits for its own turn.
    expect(parentThread.childRequests.open).toMatchObject([{ requestId, status: "running" }]);
  });

  it("maps turn started/completed events into thread session updates", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      turnId: asTurnId("turn-1"),
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "running" && thread.session?.activeTurnId === "turn-1",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:00.000Z",
      turnId: asTurnId("turn-1"),
      payload: {
        state: "failed",
        errorMessage: "turn failed",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "turn failed",
    );
    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("turn failed");

    // Without a connection, the agent's own words are its HTTP client's.
    const failed = (type: "started" | "completed") => ({
      eventId: asEventId(`evt-offline-${type}`),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      turnId: asTurnId("turn-2"),
    });
    harness.emit({ ...failed("started"), type: "turn.started", payload: {} });
    harness.emit({
      ...failed("completed"),
      type: "turn.completed",
      payload: {
        state: "failed",
        errorMessage: "ECONNREFUSED: Unable to connect. Is the computer able to access the url?",
      },
    });
    await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.lastError ===
        "Codex couldn't reach its model. Check your internet connection, then try again.",
    );
  });

  it("a carried session proves itself by a turn that succeeds, and falls back only on a refusal of its contents", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const provider = ProviderDriverKind.make("codex");
    const importCarried = (threadId: ThreadId) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.import",
          commandId: CommandId.make(`cmd-import-${threadId}`),
          threadId,
          projectId: asProjectId("project-1"),
          title: "Moved here",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          branch: null,
          worktreePath: null,
          movedFrom: {
            environmentId: EnvironmentId.make("environment-windows"),
            label: "Windows PC",
            threadId: ThreadId.make("thread-there"),
            movedAt: now,
          },
          messages: [],
          activities: [],
          nativeSession: "carried",
          createdAt: now,
        }),
      );
    /** Sends a message here, and its turn ends as the provider says. */
    const runTurn = async (
      threadId: ThreadId,
      id: string,
      end: { readonly state: "completed" | "failed"; readonly errorMessage?: string },
    ) => {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-carried-turn-${threadId}-${id}`),
          threadId,
          message: {
            messageId: asMessageId(`carried-${threadId}-${id}`),
            role: "user",
            text: "go on",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now,
        }),
      );
      harness.emit({
        type: "turn.started",
        eventId: asEventId(`evt-${threadId}-${id}-started`),
        provider,
        threadId,
        createdAt: now,
        turnId: asTurnId(`turn-${threadId}-${id}`),
      });
      const running = await waitForThread(
        harness.readModel,
        (thread) => thread.session?.activeTurnId === `turn-${threadId}-${id}`,
        10_000,
        threadId,
      );
      // The reactor names the message its send started the turn for.
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-carried-named-${threadId}-${id}`),
          threadId,
          session: running.session!,
          turnStartedBy: {
            messageId: asMessageId(`carried-${threadId}-${id}`),
            turnId: asTurnId(`turn-${threadId}-${id}`),
          },
          createdAt: now,
        }),
      );
      harness.emit({
        type: "turn.completed",
        eventId: asEventId(`evt-${threadId}-${id}-completed`),
        provider,
        threadId,
        createdAt: now,
        turnId: asTurnId(`turn-${threadId}-${id}`),
        payload: end,
      });
      await harness.drain();
    };
    const resumed = ThreadId.make("thread-carried-resumed");
    const refused = ThreadId.make("thread-carried-refused");
    await importCarried(resumed);
    await importCarried(refused);
    for (const threadId of [resumed, refused]) {
      harness.setProviderSession({
        provider,
        status: "ready",
        runtimeMode: "approval-required",
        threadId,
        createdAt: now,
        updatedAt: now,
      });
    }

    // An ordinary failure is a failed turn: the session stays carried, still owed.
    await runTurn(resumed, "1", { state: "failed", errorMessage: "Rate limit reached" });
    expect(await waitForThread(harness.readModel, () => true, 10_000, resumed)).toMatchObject({
      nativeSession: "carried",
      historySeedOwed: true,
    });
    // A success proves it: nothing more is owed.
    await runTurn(resumed, "2", { state: "completed" });
    await waitForThread(
      harness.readModel,
      (thread) => thread.nativeSession === "resumed" && thread.historySeedOwed !== true,
      10_000,
      resumed,
    );

    // A refusal of its contents whose session won't stop records nothing yet:
    // it stays carried, and the next refusal tries again.
    const encrypted =
      '{"error":{"message":"The encrypted content could not be verified.","code":"invalid_encrypted_content"}}';
    harness.dropFails.on = true;
    await runTurn(refused, "1", { state: "failed", errorMessage: encrypted });
    await Effect.runPromise(Effect.sleep("100 millis"));
    expect(
      (await waitForThread(harness.readModel, () => true, 10_000, refused)).nativeSession,
    ).toBe("carried");
    // Once the session is dropped, it falls back, naming the message that started the turn.
    harness.dropFails.on = false;
    await runTurn(refused, "2", { state: "failed", errorMessage: encrypted });
    const fellBack = await waitForThread(
      harness.readModel,
      (thread) => thread.nativeSession === "fell_back",
      10_000,
      refused,
    );
    expect(harness.droppedCursors).toEqual([refused]);
    expect(fellBack.historySeedOwed).toBe(true);
    expect(fellBack.activities.at(-1)).toMatchObject({
      kind: "thread.native-session-fell-back",
      payload: { reason: "turn_failed", resendMessageId: `carried-${refused}-2` },
    });

    // A refused turn the provider started on its own names nothing to send again.
    const unprompted = ThreadId.make("thread-carried-unprompted");
    await importCarried(unprompted);
    harness.setProviderSession({
      provider,
      status: "ready",
      runtimeMode: "approval-required",
      threadId: unprompted,
      createdAt: now,
      updatedAt: now,
    });
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-unprompted-started"),
      provider,
      threadId: unprompted,
      createdAt: now,
      turnId: asTurnId("turn-unprompted"),
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.activeTurnId === "turn-unprompted",
      10_000,
      unprompted,
    );
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-unprompted-completed"),
      provider,
      threadId: unprompted,
      createdAt: now,
      turnId: asTurnId("turn-unprompted"),
      payload: { state: "failed", errorMessage: encrypted },
    });
    const unpromptedFell = await waitForThread(
      harness.readModel,
      (thread) => thread.nativeSession === "fell_back",
      10_000,
      unprompted,
    );
    expect(unpromptedFell.activities.at(-1)?.payload).toEqual({ reason: "turn_failed" });
  });

  it("requests recent history off-thread while the turn is active and saves its buffered reply", async () => {
    const harness = await createHarness({
      git: false,
      serverSettings: { enableAssistantStreaming: false },
    });
    const turn = {
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-end"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    harness.emit({ ...turn, type: "turn.started", eventId: asEventId("evt-buffered-start") });
    harness.emit({
      ...turn,
      type: "content.delta",
      eventId: asEventId("evt-buffered-text"),
      itemId: asItemId("item-buffered-end"),
      payload: { streamKind: "assistant_text", delta: "Final words." },
    });
    await harness.drain();

    // A ready session can release a queued follow-up while the history read waits.
    let sessionAtRead: ProviderRuntimeTestThread["session"] | undefined;
    const readDetail = harness.snapshotQuery.getThreadDetailById;
    const history = vi
      .spyOn(harness.snapshotQuery, "getThreadDetailById")
      .mockImplementation((...args) =>
        readDetail(...args).pipe(
          Effect.tap((detail) =>
            Effect.sync(() => {
              sessionAtRead = Option.getOrUndefined(detail)?.session;
            }),
          ),
        ),
      );
    onTestFinished(() => {
      history.mockRestore();
    });

    // No item.completed arrived, so turn.completed must save the reply.
    harness.emit({
      ...turn,
      type: "turn.completed",
      eventId: asEventId("evt-buffered-end"),
      payload: { state: "completed" },
    });
    await harness.drain();

    expect(history).toHaveBeenCalledExactlyOnceWith(turn.threadId, {
      messages: "recent",
      offThread: true,
    });
    expect(sessionAtRead).toMatchObject({ status: "running", activeTurnId: turn.turnId });
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === turn.threadId);
    expect(thread?.messages).toMatchObject([
      { role: "assistant", text: "Final words.", streaming: false, turnId: turn.turnId },
    ]);
    expect(thread?.session).toMatchObject({ status: "ready", activeTurnId: null });
  });

  it("leaves running state even if the final history read fails", async () => {
    const harness = await createHarness({ git: false });
    const turn = {
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-read-failure"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    harness.emit({ ...turn, type: "turn.started", eventId: asEventId("evt-read-start") });
    await harness.drain();
    const history = vi
      .spyOn(harness.snapshotQuery, "getThreadDetailById")
      .mockReturnValue(
        Effect.fail(toPersistenceSqlError("getThreadDetailById")(new Error("read failed"))),
      );

    try {
      harness.emit({
        ...turn,
        type: "turn.completed",
        eventId: asEventId("evt-read-end"),
        payload: { state: "completed" },
      });
      await harness.drain();
      expect(history).toHaveBeenCalledTimes(1);
    } finally {
      history.mockRestore();
    }

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === turn.threadId);
    expect(thread?.session).toMatchObject({ status: "ready", activeTurnId: null });
  });

  it.each([
    {
      change: "a newer turn",
      status: "running",
      activeTurnId: asTurnId("turn-new"),
      expected: "running",
      turnState: "running",
    },
    {
      change: "a pending start",
      status: "starting",
      activeTurnId: null,
      expected: "starting",
      turnState: "error",
    },
    {
      change: "a pending start after a rejected steer",
      beforeRead: "ready",
      status: "starting",
      activeTurnId: null,
      expected: "starting",
      turnState: "error",
    },
    {
      change: "a pending start after Stop",
      beforeRead: "interrupted",
      status: "starting",
      activeTurnId: null,
      expected: "starting",
      turnState: "interrupted",
    },
    {
      change: "Stop followed by a new turn during the read",
      stopDuringRead: true,
      status: "running",
      activeTurnId: asTurnId("turn-new"),
      expected: "running",
      turnState: "running",
    },
    {
      change: "a pending start during a provider abort in a git checkout",
      aborted: true,
      status: "starting",
      activeTurnId: null,
      expected: "starting",
      turnState: "interrupted",
    },
    {
      change: "a cleared turn",
      status: "ready",
      activeTurnId: null,
      expected: "error",
      turnState: "error",
    },
    ...(["interrupted", "ready"] as const).flatMap((beforeRead) => [
      {
        change: `a start already pending, once ${beforeRead},`,
        beforeRead,
        replacedFirst: true,
        status: "starting" as const,
        activeTurnId: null,
        expected: "starting",
        turnState: beforeRead === "ready" ? "error" : "interrupted",
      },
      {
        change: `a pending start accepted meanwhile, once ${beforeRead},`,
        beforeRead,
        replacedFirst: true,
        acceptedMeanwhile: true,
        status: "running" as const,
        activeTurnId: asTurnId("turn-new"),
        expected: "running",
        turnState: "running",
      },
      {
        // Retry sends the stopped turn's own message again.
        change: `a retry already pending, once ${beforeRead},`,
        beforeRead,
        replacedFirst: true,
        retried: true,
        status: "starting" as const,
        activeTurnId: null,
        expected: "starting",
        turnState: beforeRead === "ready" ? "error" : "interrupted",
      },
      {
        change: `a turn already running, once ${beforeRead},`,
        beforeRead,
        replacedFirst: true,
        status: "running" as const,
        activeTurnId: asTurnId("turn-new"),
        expected: "running",
        turnState: "running",
      },
    ]),
  ] as const)("keeps the right session when a history read races $change", async (race) => {
    const { status, activeTurnId, expected, turnState } = race;
    const aborted = "aborted" in race;
    const harness = await createHarness({ git: aborted });
    const turn = {
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-old"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    harness.emit({ ...turn, type: "turn.started", eventId: asEventId("evt-old-start") });
    harness.emit({
      ...turn,
      type: "subagent.metadata.updated",
      eventId: asEventId("evt-old-foreground"),
      payload: { callId: "old-helper", status: "running", isBackgrounded: false },
    });
    await harness.drain();
    const setSession = (
      next: "ready" | "interrupted" | "starting" | "running",
      nextId: TurnId | null,
    ) =>
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make(`cmd-session-${next}`),
        threadId: turn.threadId,
        ...(("acceptedMeanwhile" in race || "retried" in race) && nextId !== null
          ? { turnStartedBy: { messageId: asMessageId("message-new"), turnId: nextId } }
          : {}),
        session: {
          threadId: turn.threadId,
          status: next,
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: nextId,
          updatedAt: turn.createdAt,
          lastError: null,
        },
        createdAt: turn.createdAt,
      });
    if ("retried" in race) {
      await Effect.runPromise(setSession("running", turn.turnId));
    }
    if ("beforeRead" in race) {
      await Effect.runPromise(setSession(race.beforeRead, null));
    }
    const replacedFirst = "replacedFirst" in race;
    if (replacedFirst) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-turn-new"),
          threadId: turn.threadId,
          message: {
            messageId: asMessageId("message-new"),
            role: "user",
            text: "Go on",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: "2026-01-01T00:01:00.000Z",
        }),
      );
      await Effect.runPromise(
        "acceptedMeanwhile" in race
          ? setSession("starting", null)
          : setSession(status, activeTurnId),
      );
    }
    const readSession = harness.snapshotQuery.getThreadStateById!;
    const sessionRead = vi.spyOn(harness.snapshotQuery, "getThreadStateById");
    const read = harness.snapshotQuery.getThreadDetailById;
    const history = vi
      .spyOn(harness.snapshotQuery, "getThreadDetailById")
      .mockImplementationOnce((...args) =>
        read(...args).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              if ("acceptedMeanwhile" in race) {
                sessionRead.mockImplementationOnce((...readArgs) =>
                  readSession(...readArgs).pipe(
                    Effect.tap(() => setSession(status, activeTurnId).pipe(Effect.orDie)),
                  ),
                );
              }
              if (replacedFirst) return;
              if ("stopDuringRead" in race) yield* setSession("interrupted", null);
              yield* setSession(status, activeTurnId);
            }).pipe(Effect.orDie),
          ),
        ),
      );
    const stopped =
      "stopDuringRead" in race || ("beforeRead" in race && race.beforeRead === "interrupted");
    try {
      const end = { ...turn, eventId: asEventId("evt-old-end") };
      harness.emit(
        aborted
          ? { ...end, type: "turn.aborted", payload: { reason: "Session stopped" } }
          : {
              ...end,
              type: "turn.completed",
              payload: stopped
                ? { state: "interrupted" }
                : { state: "failed", errorMessage: "Turn failed" },
            },
      );
      await harness.drain();
    } finally {
      history.mockRestore();
      sessionRead.mockRestore();
    }

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === turn.threadId);
    expect(thread?.session).toMatchObject({ status: expected, activeTurnId });
    expect(thread?.latestTurn).toMatchObject({
      turnId: activeTurnId ?? turn.turnId,
      state: turnState,
    });
    const helper = thread?.subagents?.find((agent) => agent.spawnCallId === "old-helper");
    expect(helper?.status).toBe("interrupted");
    const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
    const endings = Array.from(events).flatMap((event) =>
      event.type === "thread.turn-completed" && event.payload.turnId === turn.turnId
        ? [event.payload.state]
        : [],
    );
    expect(endings).toEqual(stopped ? [] : [aborted ? "interrupted" : "error"]);
  });

  it.each([
    { stored: "its first words", git: false },
    { stored: "its final checkpoint", git: true },
  ])("records a turn that fails before it says it started, stored by $stored", async ({ git }) => {
    const harness = await createHarness({ git });
    const threadId = asThreadId("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-unstarted"),
        threadId,
        message: {
          messageId: asMessageId("message-unstarted"),
          role: "user",
          text: "Go on",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      }),
    );
    const event = {
      threadId,
      turnId: asTurnId("turn-unstarted"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
    };
    // Either one stores the turn while the start is still pending.
    if (git) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make("cmd-unstarted-checkpoint"),
          threadId,
          turnId: event.turnId,
          completedAt: createdAt,
          checkpointRef: CheckpointRef.make("refs/checkpoints/unstarted"),
          status: "error",
          files: [],
          checkpointTurnCount: 1,
          completesTurn: true,
          createdAt,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-unstarted-session"),
          threadId,
          session: {
            threadId,
            status: "starting",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: null,
            updatedAt: createdAt,
            lastError: null,
          },
          createdAt,
        }),
      );
    } else {
      harness.emit({
        ...event,
        type: "content.delta",
        eventId: asEventId("evt-unstarted-text"),
        itemId: asItemId("item-unstarted"),
        payload: { streamKind: "assistant_text", delta: "On it. " },
      });
    }
    harness.emit({
      ...event,
      type: "turn.completed",
      eventId: asEventId("evt-unstarted-end"),
      payload: { state: "failed", errorMessage: "Turn failed" },
    });
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.session).toMatchObject({
      status: "error",
      activeTurnId: null,
      lastError: "Turn failed",
    });
  });

  // The replacing session is another agent's in a room, or the same agent's on another login.
  it.each([
    { replacedBy: "another agent", end: "failed", turnState: "error" },
    { replacedBy: "another agent", end: "interrupted", turnState: "interrupted" },
    { replacedBy: "another login", end: "failed", turnState: "error" },
  ] as const)(
    "ends a $end turn whose session went to $replacedBy before its end was read",
    async ({ replacedBy, end, turnState }) => {
      const harness = await createHarness({ git: false });
      const createdAt = "2026-01-01T00:00:00.000Z";
      const threadId = asThreadId("thread-1");
      const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
      const codex = ProviderInstanceId.make("codex");
      const [oldTurn, newTurn] = [asTurnId("turn-old"), asTurnId("turn-new")];
      const next =
        replacedBy === "another agent"
          ? { participantId: astraId, providerInstanceId: codex }
          : { participantId: null, providerInstanceId: ProviderInstanceId.make("codex-second") };
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.participant.add",
          commandId: CommandId.make("cmd-replaced-add-astra"),
          threadId,
          participant: {
            id: astraId,
            handle: "GPT-6 Astra",
            modelSelection: { instanceId: codex, model: "gpt-6-astra" },
          },
          createdAt,
        }),
      );
      const setSession = (
        id: string,
        activeTurnId: TurnId | null,
        owner: {
          readonly participantId: ThreadParticipantId | null;
          readonly providerInstanceId: ProviderInstanceId;
        },
      ) =>
        Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(`cmd-replaced-${id}`),
            threadId,
            session: {
              threadId,
              status: activeTurnId === null ? "ready" : "running",
              providerName: "codex",
              runtimeMode: "approval-required",
              ...owner,
              activeTurnId,
              updatedAt: createdAt,
              lastError: null,
            },
            createdAt,
          }),
        );
      const event = { provider: ProviderDriverKind.make("codex"), threadId, createdAt };
      const old = { ...event, providerInstanceId: codex, turnId: oldTurn };
      const helper = (turn: typeof old, id: string, participantId?: ThreadParticipantId) =>
        harness.emit({
          ...turn,
          ...(participantId ? { participantId } : {}),
          type: "subagent.metadata.updated",
          eventId: asEventId(`evt-replaced-${id}`),
          payload: { callId: id, status: "running", isBackgrounded: false },
        });
      await setSession("old", oldTurn, { participantId: null, providerInstanceId: codex });
      helper(old, "old-helper");
      await harness.drain();

      // A rejected steer clears the turn without ending it.
      await setSession("cleared", null, { participantId: null, providerInstanceId: codex });
      await setSession("new", newTurn, next);
      helper(
        { ...old, turnId: newTurn, providerInstanceId: next.providerInstanceId },
        "new-helper",
        next.participantId ?? undefined,
      );
      harness.emit({
        ...old,
        type: "turn.completed",
        eventId: asEventId("evt-replaced-end"),
        payload: { state: end },
      });
      await harness.drain();

      const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
      expect(thread?.session).toMatchObject({
        status: "running",
        activeTurnId: newTurn,
        providerInstanceId: next.providerInstanceId,
      });
      const statusOf = (id: string) =>
        thread?.subagents?.find((agent) => agent.spawnCallId === id)?.status;
      expect([statusOf("old-helper"), statusOf("new-helper")]).toEqual(["interrupted", "running"]);
      const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
      const endings = Array.from(events).flatMap((entry) =>
        entry.type === "thread.turn-completed" ? [[entry.payload.turnId, entry.payload.state]] : [],
      );
      expect(endings).toEqual([[oldTurn, turnState]]);
    },
  );

  it("keeps a provider-only diff visible for a scheduled check without git", async () => {
    const harness = await createHarness({ git: false });
    const threadId = asThreadId("thread-1");
    const turnId = asTurnId("check");
    const messageId = MessageId.make("scheduled-prompt");
    const createdAt = "2026-01-01T00:01:00.000Z";
    const provider = ProviderDriverKind.make("codex");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.follow-up.submit",
        commandId: CommandId.make("queue"),
        threadId,
        turnId,
        message: { messageId, role: "user", text: "Check", attachments: [] },
        delivery: "queue",
        scheduledTaskId: ScheduledTaskId.make("task"),
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.follow-up.send-queued",
        commandId: CommandId.make("drain"),
        threadId,
        messageId,
        createdAt,
      }),
    );
    const common = { threadId, turnId, createdAt, provider };
    harness.emit({ ...common, type: "turn.started", eventId: asEventId("start") });
    await harness.drain();

    harness.emit({
      ...common,
      type: "turn.diff.updated",
      eventId: asEventId("diff"),
      payload: {
        unifiedDiff:
          "diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -0,0 +1 @@\n+hello\n",
      },
    });
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.checkpoints).toEqual([]);
    expect(thread?.activities).toContainEqual(
      expect.objectContaining({
        turnId,
        payload: expect.objectContaining({ itemType: "file_change" }),
      }),
    );
  });

  it("ends the turns of a checkout without git, each the way it ended", async () => {
    // No checkpoint ends these turns (a general chat's scratch folder, a
    // project outside git), so ingestion does, after the turn's last word.
    const harness = await createHarness({ git: false });
    const threadId = asThreadId("thread-1");
    const provider = ProviderDriverKind.make("codex");
    const now = "2026-01-01T00:00:00.000Z";
    const runTurn = async (input: {
      turnId: string;
      text: string;
      state: "completed" | "failed";
      /** False: the turn ends with its reply still unfinished. */
      finishReply: boolean;
    }) => {
      const turnId = asTurnId(input.turnId);
      const itemId = `msg-${input.turnId}`;
      harness.emit({
        type: "turn.started",
        eventId: asEventId(`${input.turnId}-start`),
        provider,
        threadId,
        createdAt: now,
        turnId,
      });
      harness.emit({
        type: "content.delta",
        eventId: asEventId(`${input.turnId}-delta`),
        provider,
        threadId,
        createdAt: now,
        turnId,
        itemId,
        payload: { streamKind: "assistant_text", delta: input.text },
      } as never);
      if (input.finishReply) {
        // The reply finishing on its own: a turn can hold several, so this
        // never ends the turn.
        harness.emit({
          type: "item.completed",
          eventId: asEventId(`${input.turnId}-item`),
          provider,
          threadId,
          createdAt: now,
          turnId,
          itemId,
          payload: { itemType: "assistant_message", status: "completed" },
        } as never);
      }
      harness.emit({
        type: "turn.completed",
        eventId: asEventId(`${input.turnId}-done`),
        provider,
        threadId,
        createdAt: now,
        turnId,
        payload: { state: input.state },
      });
      await harness.drain();
      return (await harness.readModel()).threads.find((thread) => thread.id === threadId);
    };

    const answered = await runTurn({
      turnId: "turn-answered",
      text: "Here it is.",
      state: "completed",
      finishReply: true,
    });
    expect(answered?.latestTurn).toMatchObject({ turnId: "turn-answered", state: "completed" });
    expect(answered?.latestTurn?.completedAt).not.toBeNull();

    const failed = await runTurn({
      turnId: "turn-failed",
      text: "Partial",
      state: "failed",
      finishReply: false,
    });
    expect(failed?.latestTurn).toMatchObject({ turnId: "turn-failed", state: "error" });
  });

  it("leaves a git checkout's turn for its final checkpoint to end, unless it was stopped", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const provider = ProviderDriverKind.make("codex");
    const now = "2026-01-01T00:00:00.000Z";
    const turnId = asTurnId("turn-git");
    harness.emit({
      type: "turn.started",
      eventId: asEventId("git-start"),
      provider,
      threadId,
      createdAt: now,
      turnId,
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("git-done"),
      provider,
      threadId,
      createdAt: now,
      turnId,
      payload: { state: "completed" },
    });
    await harness.drain();
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.latestTurn).toMatchObject({ turnId: "turn-git", state: "running" });

    // Cut short halfway through its reply, without a stop from the user.
    const stoppedId = asTurnId("turn-git-stopped");
    const stoppedEvent = { provider, threadId, createdAt: now, turnId: stoppedId };
    harness.emit({
      type: "turn.started",
      eventId: asEventId("git-stopped-start"),
      ...stoppedEvent,
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("git-stopped-delta"),
      ...stoppedEvent,
      itemId: "msg-git-stopped",
      payload: { streamKind: "assistant_text", delta: "Partial" },
    } as never);
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("git-stopped-done"),
      ...stoppedEvent,
      payload: { state: "interrupted" },
    });
    await harness.drain();
    const after = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(after?.latestTurn).toMatchObject({ turnId: stoppedId, state: "interrupted" });
  });

  it("settles a running session from a fresh provider thread idle signal", async () => {
    const harness = await createHarness();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-before-thread-idle"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      turnId: asTurnId("turn-thread-idle"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session.activeTurnId === "turn-thread-idle",
    );

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-thread-idle-after-lost-turn-completed"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: { state: "idle" },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "ready" && entry.session.activeTurnId === null,
    );
    expect(thread.session).toMatchObject({
      status: "ready",
      activeTurnId: null,
      lastError: null,
    });
  });

  it("does not let an older thread idle signal settle a newer running turn", async () => {
    const harness = await createHarness();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-newer-turn-started-before-stale-thread-idle"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:03.000Z",
      turnId: asTurnId("turn-newer-than-thread-idle"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session.activeTurnId === "turn-newer-than-thread-idle",
    );

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-stale-thread-idle"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: { state: "idle" },
    });
    await harness.drain();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === asThreadId("thread-1"));
    expect(thread?.session).toMatchObject({
      status: "running",
      activeTurnId: "turn-newer-than-thread-idle",
    });
  });

  it("does not let an idle signal older than an unstored running report settle the turn", async () => {
    const harness = await createHarness();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-before-repeat-running"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      turnId: asTurnId("turn-repeat-running"),
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.activeTurnId === "turn-repeat-running",
    );
    // Says nothing new, so it is not stored, but it is the latest word.
    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-repeat-running"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:03.000Z",
      payload: { state: "running" },
    });
    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-idle-older-than-repeat"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: { state: "idle" },
    });
    await harness.drain();

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === asThreadId("thread-1"));
    expect(thread?.session).toMatchObject({
      status: "running",
      activeTurnId: "turn-repeat-running",
    });
  });

  it("stores a repeated error, so its time says when it last failed", async () => {
    const harness = await createHarness();
    const fail = (id: string, createdAt: string) =>
      harness.emit({
        type: "session.state.changed",
        eventId: asEventId(id),
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt,
        payload: { state: "error", reason: "it broke" },
      });

    fail("evt-error-first", "2026-01-01T00:00:01.000Z");
    await waitForThread(harness.readModel, (thread) => thread.session?.status === "error");
    fail("evt-error-again", "2026-01-01T00:00:03.000Z");
    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.session?.updatedAt === "2026-01-01T00:00:03.000Z",
    );
    expect(thread.session?.status).toBe("error");
  });

  it("settles orphaned roster subagents when a fresh provider session starts", async () => {
    const harness = await createHarness();

    // A promoted background run whose completion will never arrive: its
    // in-memory tracking lived in a provider process that is about to be
    // replaced (e.g. the machine shut down mid-run).
    harness.emit({
      type: "subagent.metadata.updated",
      eventId: asEventId("evt-subagent-orphan-running"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      payload: {
        callId: "call-exec-orphan",
        agentThreadId: "codexExec:orphan-session",
        agentRole: "codex exec",
        status: "running",
      },
    });
    // A row that finished normally must stay finished, not be re-stamped.
    harness.emit({
      type: "subagent.metadata.updated",
      eventId: asEventId("evt-subagent-orphan-completed"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: {
        callId: "call-exec-done",
        agentThreadId: "codexExec:done-session",
        agentRole: "codex exec",
        status: "completed",
      },
    });
    await waitForThread(harness.readModel, (thread) =>
      (thread.subagents ?? []).some(
        (subagent) =>
          subagent.agentThreadId === "codexExec:orphan-session" && subagent.status === "running",
      ),
    );

    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-session-started-orphan-sweep"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:10.000Z",
      payload: {
        message: "ready",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      (entry.subagents ?? []).some(
        (subagent) =>
          subagent.agentThreadId === "codexExec:orphan-session" &&
          subagent.status === "interrupted",
      ),
    );
    const settled = (thread.subagents ?? []).find(
      (subagent) => subagent.agentThreadId === "codexExec:done-session",
    );
    expect(settled?.status).toBe("completed");
  });

  it("records who reported each subagent and the provider a launcher named", async () => {
    const harness = await createHarness();

    // The session's own agent: nobody names a provider, so it is the reporter's.
    harness.emit({
      type: "subagent.metadata.updated",
      eventId: asEventId("evt-subagent-own-provider"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      payload: {
        callId: "call-claude-agent",
        agentThreadId: "claude-agent-1",
        agentRole: "Explore",
        status: "running",
      },
    });
    // A Codex agent the same Claude session launched, and a later report on it
    // that names no provider.
    harness.emit({
      type: "subagent.metadata.updated",
      eventId: asEventId("evt-subagent-foreign-provider"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: {
        callId: "call-codex-exec",
        agentRole: "codex",
        agentProvider: ProviderDriverKind.make("codex"),
        status: "running",
      },
    });
    harness.emit({
      type: "subagent.metadata.updated",
      eventId: asEventId("evt-subagent-foreign-provider-settled"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:03.000Z",
      payload: {
        callId: "call-codex-exec",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      (entry.subagents ?? []).some(
        (subagent) => subagent.spawnCallId === "call-codex-exec" && subagent.status === "completed",
      ),
    );
    const agent = (spawnCallId: string) =>
      (thread.subagents ?? []).find((subagent) => subagent.spawnCallId === spawnCallId);
    expect(agent("call-claude-agent")).toMatchObject({ sessionProvider: "claudeAgent" });
    expect(agent("call-claude-agent")?.agentProvider).toBeUndefined();
    expect(agent("call-codex-exec")).toMatchObject({
      agentProvider: "codex",
      sessionProvider: "claudeAgent",
    });
  });

  it("records and clears the session's observed cwd divergence", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    await waitForThread(harness.readModel, (thread) => thread.session?.status === "ready");

    // A cwd away from the configured checkout records the divergence.
    harness.emit({
      type: "session.cwd.changed",
      eventId: asEventId("evt-cwd-worktree"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: {
        cwd: `${harness.workspaceRoot}/.claude/worktrees/feature`,
        reason: "worktree-entered",
      },
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.effectiveCwd === `${harness.workspaceRoot}/.claude/worktrees/feature`,
    );

    // Observing the configured checkout again clears it. Windows drive paths
    // may arrive with different slash and drive-letter casing.
    const equivalentConfiguredCwd = /^[a-zA-Z]:[/\\]/u.test(harness.workspaceRoot)
      ? `${harness.workspaceRoot.replaceAll("\\", "/").toUpperCase()}/`
      : `${harness.workspaceRoot}/`;
    harness.emit({
      type: "session.cwd.changed",
      eventId: asEventId("evt-cwd-configured"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: { cwd: equivalentConfiguredCwd, reason: "session-init" },
    });
    await waitForThread(harness.readModel, (thread) => thread.effectiveCwd === null);
  });

  it("shows a page the provider published in the turn that published it", async () => {
    const harness = await createHarness();
    await waitForThread(harness.readModel, (thread) => thread.session?.status === "ready");
    const published = {
      type: "page.published",
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      payload: {
        path: "/work/report.html",
        url: "https://claude.ai/artifact/abc",
        title: "Report",
      },
    } as const;

    // Published before the thread has had any turn: nowhere to show it.
    harness.emit({ ...published, eventId: asEventId("evt-page-no-turn") });
    harness.emit({
      ...published,
      eventId: asEventId("evt-page-in-turn"),
      turnId: asTurnId("turn-page"),
    });
    await harness.drain();

    await vi.waitFor(() => expect(harness.adoptedPages).toHaveLength(1));
    expect(harness.adoptedPages[0]).toMatchObject({
      threadId: "thread-1",
      turnId: "turn-page",
      participantId: null,
      path: "/work/report.html",
      shareUrl: "https://claude.ai/artifact/abc",
      title: "Report",
    });
  });

  it("leaves the launch mark out of the task updates it writes", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const launching = {
      phase: "launching",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    } as const;

    await waitForThread(harness.readModel, (thread) => thread.session?.status === "ready");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-launching"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "starting",
          providerName: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          pendingBackgroundTaskCount: 0,
          startup: launching,
          updatedAt: now,
          lastError: null,
        },
        createdAt: now,
      }),
    );
    await waitForThread(harness.readModel, (thread) => thread.session?.startup != null);

    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-task-started-while-launching"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: { taskId: "task-while-launching", description: "Warming a cache" },
    });
    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.session?.pendingBackgroundTaskCount === 1,
    );

    // The update was built from the session it read; copying that mark could
    // bring back one the launch cleared meanwhile, so it leaves it out and the
    // mark stays whatever it is now.
    const events = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
    const taskUpdate = Array.from(events).findLast((event) => event.type === "thread.session-set");
    expect(
      taskUpdate?.type === "thread.session-set" && "startup" in taskUpdate.payload.session,
    ).toBe(false);
    expect(thread.session?.startup).toEqual(launching);
  });

  it("tracks pending provider tasks on the thread session", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await waitForThread(harness.readModel, (thread) => thread.session?.status === "ready");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-claude-background-task"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          pendingBackgroundTaskCount: 0,
          updatedAt: now,
          lastError: null,
        },
        createdAt: now,
      }),
    );
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.providerName === ProviderDriverKind.make("claudeAgent") &&
        thread.session.pendingBackgroundTaskCount === 0,
    );

    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-background-task-started"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: {
        taskId: "background-task-1",
        description: "Running background command",
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.pendingBackgroundTaskCount === 1,
    );

    harness.emit({
      type: "task.completed",
      eventId: asEventId("evt-background-task-completed"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: {
        taskId: "background-task-1",
        status: "completed",
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.pendingBackgroundTaskCount === 0,
    );

    // A detailed edge can arrive before a snapshot-capable process proves that
    // support. The compatibility fallback counts it until the level signal
    // replaces the count absolutely.
    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-background-task-edge-before-snapshot"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: {
        taskId: "background-task-snapshot-1",
        description: "Reviewing provider state",
      },
    });

    const edgeCountedThread = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.pendingBackgroundTaskCount === 1 &&
        thread.activities.some(
          (activity: ProviderRuntimeTestActivity) =>
            activity.id === "evt-background-task-edge-before-snapshot",
        ),
    );
    // An edge says nothing about what the task is, so the wait stays general.
    expect(edgeCountedThread.session?.awaitedBackgroundTasks).toEqual([]);

    harness.emit({
      type: "task.snapshot.updated",
      eventId: asEventId("evt-background-task-snapshot-running"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: {
        tasks: [
          {
            taskId: "background-task-snapshot-1",
            taskType: "local_agent",
            kind: "agent",
            description: "Review the diff",
            stoppable: true,
          },
          // Defensive duplicate: snapshot semantics are a set even if a
          // provider accidentally repeats an id in its array.
          {
            taskId: "background-task-snapshot-1",
            taskType: "local_agent",
            kind: "agent",
            description: "Review the diff",
            stoppable: true,
          },
          {
            taskId: "background-task-snapshot-2",
            taskType: "local_bash",
            kind: "command",
            description: `Watch CI ${"until every check finishes ".repeat(8)}`,
          },
          // Ambient housekeeping is listed but is not work the user waits on.
          {
            taskId: "background-task-snapshot-ambient",
            taskType: "local_bash",
            kind: "command",
            ambient: true,
          },
        ],
      },
    });

    const snapshotThread = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.pendingBackgroundTaskCount === 2 &&
        thread.session.awaitedBackgroundTaskCount === 2,
    );
    const [awaitedAgent, awaitedCommand] = snapshotThread.session?.awaitedBackgroundTasks ?? [];
    // Each task keeps its id and whether it can be stopped on its own, so a
    // quiet one's row outlives the recent activity window.
    expect(awaitedAgent).toEqual({
      kind: "agent",
      description: "Review the diff",
      taskId: "background-task-snapshot-1",
      stoppable: true,
    });
    expect(awaitedCommand?.taskId).toBe("background-task-snapshot-2");
    expect(awaitedCommand?.stoppable).toBeUndefined();
    // Descriptions are clipped to one sidebar line's worth.
    expect(awaitedCommand?.kind).toBe("command");
    expect(awaitedCommand?.description?.startsWith("Watch CI until every check")).toBe(true);
    expect(awaitedCommand?.description?.endsWith("…")).toBe(true);
    expect(awaitedCommand?.description?.length).toBeLessThanOrEqual(120);

    // Same number of tasks, different work: the agent finished as a test run
    // started. What the thread waits on changed, so the session follows.
    harness.emit({
      type: "task.snapshot.updated",
      eventId: asEventId("evt-background-task-snapshot-swapped"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: {
        tasks: [
          {
            taskId: "background-task-snapshot-3",
            taskType: "local_bash",
            kind: "command",
            description: "Run the test suite",
          },
          {
            taskId: "background-task-snapshot-2",
            taskType: "local_bash",
            kind: "command",
            description: "Watch CI",
          },
        ],
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.awaitedBackgroundTaskCount === 2 &&
        thread.session.awaitedBackgroundTasks?.every((task) => task.kind === "command") === true,
    );

    harness.emit({
      type: "task.snapshot.updated",
      eventId: asEventId("evt-background-task-snapshot-restored"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: {
        tasks: [
          {
            taskId: "background-task-snapshot-1",
            taskType: "local_agent",
            kind: "agent",
            description: "Review the diff",
          },
          {
            taskId: "background-task-snapshot-2",
            taskType: "local_bash",
            kind: "command",
            description: "Watch CI",
          },
        ],
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.awaitedBackgroundTasks?.[0]?.kind === "agent",
    );
    expect(
      snapshotThread.activities.some(
        (activity: ProviderRuntimeTestActivity) =>
          activity.id === "evt-background-task-snapshot-running",
      ),
    ).toBe(false);

    // The snapshot already counted this task. Its richer edge remains visible
    // without incrementing the session count again.
    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-background-task-snapshot-edge-started"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: {
        taskId: "background-task-snapshot-2",
        description: "Running provider checks",
        pendingCountManagedBySnapshot: true,
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.pendingBackgroundTaskCount === 2 &&
        thread.activities.some(
          (activity: ProviderRuntimeTestActivity) =>
            activity.id === "evt-background-task-snapshot-edge-started",
        ),
    );

    // A command the agent is not waiting on (a dev server) still holds the
    // runtime open, but the thread no longer reads as waiting on it.
    harness.emit({
      type: "task.snapshot.updated",
      eventId: asEventId("evt-background-task-snapshot-released"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: {
        tasks: [
          {
            taskId: "background-task-snapshot-1",
            taskType: "local_agent",
            kind: "agent",
            description: "Review the diff",
          },
          {
            taskId: "background-task-snapshot-2",
            taskType: "local_bash",
            kind: "command",
            description: "Watch CI",
            awaited: false,
          },
        ],
      },
    });

    const releasedThread = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.pendingBackgroundTaskCount === 2 &&
        thread.session.awaitedBackgroundTaskCount === 1,
    );
    expect(releasedThread.session?.awaitedBackgroundTasks).toEqual([
      { kind: "agent", description: "Review the diff", taskId: "background-task-snapshot-1" },
    ]);
    expect(releasedThread.session?.leftRunningTasks).toEqual([
      { kind: "command", description: "Watch CI", taskId: "background-task-snapshot-2" },
    ]);

    harness.emit({
      type: "task.snapshot.updated",
      eventId: asEventId("evt-background-task-snapshot-settled"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: { tasks: [] },
    });

    const settledThread = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.pendingBackgroundTaskCount === 0 &&
        thread.session.awaitedBackgroundTaskCount === 0,
    );
    expect(settledThread.session?.awaitedBackgroundTasks).toEqual([]);
    expect(settledThread.session?.leftRunningTasks).toEqual([]);

    // A terminal edge arriving after the replace-all snapshot must not
    // decrement another task or hide its real completion status.
    harness.emit({
      type: "task.completed",
      eventId: asEventId("evt-background-task-snapshot-edge-completed"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: {
        taskId: "background-task-snapshot-1",
        status: "failed",
        summary: "Review failed",
        pendingCountManagedBySnapshot: true,
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.pendingBackgroundTaskCount === 0 &&
        thread.activities.some(
          (activity: ProviderRuntimeTestActivity) =>
            activity.id === "evt-background-task-snapshot-edge-completed" &&
            activity.tone === "error",
        ),
    );

    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-background-task-started-before-exit"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: {
        taskId: "background-task-2",
        description: "Running another background command",
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.pendingBackgroundTaskCount === 1,
    );

    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-session-restarted-clears-background-task"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: {},
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.pendingBackgroundTaskCount === 0,
    );

    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-background-task-started-before-exit-2"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: {
        taskId: "background-task-3",
        description: "Running after restart",
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.pendingBackgroundTaskCount === 1,
    );

    harness.emit({
      type: "session.exited",
      eventId: asEventId("evt-session-exited-clears-background-task"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: {
        reason: "provider exited",
        exitKind: "graceful",
      },
    });

    const stoppedThread = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "stopped" && thread.session.pendingBackgroundTaskCount === 0,
    );
    expect(stoppedThread.session?.pendingBackgroundTaskCount).toBe(0);
  });

  describe("the last task an idle agent waited on ends", () => {
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const base = {
      provider: ProviderDriverKind.make("codex"),
      threadId,
      createdAt: now,
    } as const;
    const snapshot = (id: string, tasks: ReadonlyArray<{ taskId: string; awaited?: boolean }>) =>
      ({
        ...base,
        type: "task.snapshot.updated",
        eventId: asEventId(id),
        payload: { tasks: tasks.map((task) => ({ kind: "command", ...task })) },
      }) as const;
    const waiting = async () => {
      const harness = await createHarness({ wakeGrace: Duration.hours(1) });
      harness.emit(snapshot("evt-tasks-running", [{ taskId: "tests" }, { taskId: "server" }]));
      harness.emit(
        snapshot("evt-server-marked", [{ taskId: "tests" }, { taskId: "server", awaited: false }]),
      );
      await waitForThread(
        harness.readModel,
        (thread) =>
          thread.session?.pendingBackgroundTaskCount === 2 &&
          thread.session.awaitedBackgroundTaskCount === 1,
      );
      return harness;
    };

    it("keeps the thread waiting until the agent wakes, then hands over in one step", async () => {
      const harness = await waiting();
      harness.emit(snapshot("evt-tests-ended", [{ taskId: "server", awaited: false }]));
      await harness.drain();
      const held = await waitForThread(harness.readModel, () => true);
      expect(held.session).toMatchObject({ status: "ready", awaitedBackgroundTaskCount: 1 });

      harness.emit({
        ...base,
        type: "turn.started",
        eventId: asEventId("evt-agent-woke"),
        turnId: asTurnId("turn-woken"),
        payload: {},
      });
      const woken = await waitForThread(
        harness.readModel,
        (thread) => thread.session?.activeTurnId === "turn-woken",
      );
      expect(woken.session).toMatchObject({
        status: "running",
        pendingBackgroundTaskCount: 1,
        awaitedBackgroundTaskCount: 0,
      });
    });

    it("shows it at once when the user pressed Stop", async () => {
      const harness = await waiting();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make("cmd-stop-background"),
          threadId,
          createdAt: now,
        }),
      );
      harness.emit(snapshot("evt-tests-stopped", []));
      await waitForThread(
        harness.readModel,
        (thread) => thread.session?.pendingBackgroundTaskCount === 0,
        2_000,
      );
    });

    it("forgets what it held back when the thread is archived", async () => {
      const harness = await waiting();
      harness.emit(snapshot("evt-tests-ended", [{ taskId: "server", awaited: false }]));
      await harness.drain();
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* harness.engine.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("cmd-archive-during-hold"),
            threadId,
          });
          yield* harness.engine.dispatch({
            type: "thread.unarchive",
            commandId: CommandId.make("cmd-reopen-during-hold"),
            threadId,
          });
          // Stop shows whatever is still held at once, without the grace.
          yield* harness.engine.dispatch({
            type: "thread.turn.interrupt",
            commandId: CommandId.make("cmd-stop-after-reopen"),
            threadId,
            createdAt: now,
          });
        }),
      );
      await harness.drain();
      const reopened = await waitForThread(harness.readModel, () => true);
      expect(reopened.session).toMatchObject({
        pendingBackgroundTaskCount: 0,
        leftRunningTasks: [],
      });
    });

    it("shows a wait the agent gave up on at once", async () => {
      const harness = await waiting();
      harness.emit(
        snapshot("evt-tests-released", [
          { taskId: "tests", awaited: false },
          { taskId: "server", awaited: false },
        ]),
      );
      await waitForThread(
        harness.readModel,
        (thread) => thread.session?.awaitedBackgroundTaskCount === 0,
        2_000,
      );
    });
  });

  it("ignores stale lifecycle events from a previous provider instance", async () => {
    const harness = await createHarness();
    const reboundAt = "2026-01-01T00:00:03.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-rebound-provider-instance"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: reboundAt,
          lastError: null,
        },
        createdAt: reboundAt,
      }),
    );

    harness.emit({
      type: "session.exited",
      eventId: asEventId("evt-stale-claude-exited"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:04.000Z",
      payload: {
        reason: "stale provider stopped after handoff",
        exitKind: "graceful",
      },
    });
    await harness.drain();

    const thread = (await harness.readModel()).threads.find(
      (entry) => entry.id === asThreadId("thread-1"),
    );
    expect(thread?.session?.providerName).toBe("codex");
    expect(thread?.session?.providerInstanceId).toBe("codex");
    expect(thread?.session?.status).toBe("ready");
    expect(thread?.session?.updatedAt).toBe(reboundAt);
  });

  it("ignores outgoing provider session.exited while another provider instance is launching", async () => {
    const harness = await createHarness();
    const launchingAt = "2026-01-01T00:00:03.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-launching-handoff"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "starting",
          providerName: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          startup: {
            phase: "launching",
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: launchingAt,
          lastError: null,
        },
        createdAt: launchingAt,
      }),
    );

    harness.emit({
      type: "session.exited",
      eventId: asEventId("evt-outgoing-claude-exited-during-launch"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:04.000Z",
      payload: {
        reason: "stale provider stopped during handoff",
        exitKind: "graceful",
      },
    });
    await harness.drain();

    const thread = (await harness.readModel()).threads.find(
      (entry) => entry.id === asThreadId("thread-1"),
    );
    expect(thread?.session?.status).toBe("starting");
    expect(thread?.session?.startup).toEqual({
      phase: "launching",
      providerInstanceId: ProviderInstanceId.make("codex"),
    });
    expect(thread?.session?.updatedAt).toBe(launchingAt);
  });

  it("rejects stale guarded thread.session.set updates after the slot moved to another provider", async () => {
    const harness = await createHarness();
    const reboundAt = "2026-01-01T00:00:03.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-rebound-codex"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "starting",
          providerName: ProviderDriverKind.make("codex"),
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: reboundAt,
          lastError: null,
        },
        createdAt: reboundAt,
      }),
    );

    const exit = await Effect.runPromise(
      Effect.exit(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-stale-claude-session-set"),
          threadId: ThreadId.make("thread-1"),
          requireCurrentSession: true,
          session: {
            threadId: ThreadId.make("thread-1"),
            participantId: null,
            status: "stopped",
            providerName: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            updatedAt: "2026-01-01T00:00:04.000Z",
            lastError: null,
          },
          createdAt: "2026-01-01T00:00:04.000Z",
        }),
      ),
    );
    expect(exit._tag).toBe("Failure");

    const thread = (await harness.readModel()).threads.find(
      (entry) => entry.id === asThreadId("thread-1"),
    );
    expect(thread?.session?.providerName).toBe("codex");
    expect(thread?.session?.providerInstanceId).toBe("codex");
    expect(thread?.session?.status).toBe("starting");
  });

  /** Sets the thread's session: the provider instance holding it now and its conversation. */
  const holdThreadWith = (
    harness: Awaited<ReturnType<typeof createHarness>>,
    instance: "claudeAgent" | "codex",
    providerThreadId: string,
  ) =>
    Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make(`cmd-session-held-by-${instance}`),
        threadId: asThreadId("thread-1"),
        session: {
          threadId: asThreadId("thread-1"),
          status: "running",
          providerName: ProviderDriverKind.make(instance),
          providerInstanceId: ProviderInstanceId.make(instance),
          providerThreadId,
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-workflow"),
          updatedAt: "2026-01-01T00:00:01.000Z",
          lastError: null,
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );

  const workflowUpdate = (eventId: string, payload: Record<string, unknown>) => ({
    type: "task.workflow.updated",
    eventId: asEventId(eventId),
    provider: ProviderDriverKind.make("claudeAgent"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    threadId: asThreadId("thread-1"),
    turnId: asTurnId("turn-workflow"),
    createdAt: "2026-01-01T00:00:02.000Z",
    payload,
  });

  it("records a workflow run with the agent and the session that run it", async () => {
    const harness = await createHarness();
    await holdThreadWith(harness, "claudeAgent", "claude-conversation");

    harness.emit(
      workflowUpdate("evt-workflow-started", {
        taskId: "task-workflow",
        name: "audit",
        status: "running",
        startedAt: "2026-01-01T00:00:02.000Z",
        agents: [{ index: 0, label: "scan", state: "running" }],
      }),
    );
    harness.emit(
      workflowUpdate("evt-workflow-agent-done", {
        taskId: "task-workflow",
        agents: [{ index: 0, label: "scan", state: "done" }],
      }),
    );
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
    expect(thread?.workflowRuns).toMatchObject([
      {
        taskId: "task-workflow",
        name: "audit",
        status: "running",
        turnId: "turn-workflow",
        owner: {
          participantId: null,
          providerInstanceId: "claudeAgent",
          providerThreadId: "claude-conversation",
        },
        agents: [{ index: 0, state: "done" }],
      },
    ]);
  });

  it("keeps recording a workflow run after the thread moved to another provider", async () => {
    const harness = await createHarness();
    // The thread is Codex's now; the run Claude started keeps going in Claude.
    // Its other events are dropped as a stale session's; the run's are not.
    await holdThreadWith(harness, "codex", "codex-conversation");

    harness.emit(
      workflowUpdate("evt-workflow-after-switch", {
        taskId: "task-workflow",
        status: "running",
        startedAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
    expect(thread?.workflowRuns?.map((run) => [run.taskId, run.status])).toEqual([
      ["task-workflow", "running"],
    ]);
    // Owned by the Claude runtime that runs it, never by Codex's conversation.
    expect(thread?.workflowRuns?.[0]?.owner).toEqual({
      participantId: null,
      providerInstanceId: "claudeAgent",
    });
  });

  it("records how a workflow run ended after its thread was archived", async () => {
    const harness = await createHarness();
    await holdThreadWith(harness, "claudeAgent", "claude-conversation");
    harness.emit(
      workflowUpdate("evt-workflow-before-archive", {
        taskId: "task-workflow",
        status: "running",
        startedAt: "2026-01-01T00:00:02.000Z",
      }),
    );
    await harness.drain();
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("cmd-archive-workflow-thread"),
        threadId: ThreadId.make("thread-1"),
      }),
    );
    // Archiving stops the runtime; the run's end arrives after.
    harness.emit(
      workflowUpdate("evt-workflow-stopped", {
        taskId: "task-workflow",
        status: "stopped",
        statusReason: "session-ended",
        endedAt: "2026-01-01T00:00:03.000Z",
      }),
    );
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
    expect(thread?.workflowRuns?.map((run) => [run.taskId, run.status])).toEqual([
      ["task-workflow", "stopped"],
    ]);
  });

  it("settles an idle session restart instead of inventing a pending turn", async () => {
    const harness = await createHarness();
    const restartAt = "2026-01-01T00:00:01.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-idle-session-restart-starting"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "starting",
          providerName: "codex",
          providerSessionId: null,
          providerThreadId: null,
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: restartAt,
        },
        createdAt: restartAt,
      }),
    );

    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-idle-session-restarted"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:05.000Z",
      payload: {
        message: "ready",
      },
    });
    await harness.drain();

    const thread = (await harness.readModel()).threads.find(
      (entry) => entry.id === asThreadId("thread-1"),
    );
    expect(thread?.session?.status).toBe("ready");
    expect(thread?.session?.activeTurnId).toBeNull();
    expect(thread?.session?.updatedAt).toBe("2026-01-01T00:00:05.000Z");
  });

  it("sends a message again when its runtime asks, and shows the error if it can't", async () => {
    const harness = await createHarness();
    const askToResend = (id: string) =>
      harness.emit({
        type: "session.exited",
        eventId: asEventId(id),
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:03.000Z",
        payload: {
          reason: "Authentication failed",
          recoverable: true,
          exitKind: "error",
          resendTurn: {
            messageId: asMessageId("user-message-resend"),
            error: "Your access token could not be refreshed.",
          },
        },
      });

    // No message to send yet: the user is told what stopped it.
    askToResend("evt-resend-refused");
    const refused = await waitForThread(
      harness.readModel,
      (thread) => thread.session?.lastError === "Your access token could not be refreshed.",
    );
    expect(refused.session?.status).toBe("stopped");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-resend"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-resend"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-running-resend"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-resend"),
          updatedAt: "2026-01-01T00:00:02.000Z",
          lastError: null,
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    askToResend("evt-resend");
    const resent = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "starting" &&
        thread.session.updatedAt === "2026-01-01T00:00:03.000Z",
    );
    expect(resent.session?.lastError).toBeNull();
    // The same bubble, sent again.
    expect(resent.messages.filter((message) => message.role === "user")).toHaveLength(1);
  });

  it("keeps pending turn startup visible until the provider turn starts", async () => {
    const harness = await createHarness();
    const requestedAt = "2026-01-01T00:00:01.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-preserve-starting"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-preserve-starting"),
          role: "user",
          text: "keep startup visible",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: requestedAt,
      }),
    );

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "starting" && thread.session.updatedAt === requestedAt,
    );

    const preparingThread = await waitForThread(harness.readModel, (thread) =>
      thread.activities.some(
        (activity) =>
          activity.kind === "provider.turn.preparing" &&
          activity.summary === "Preparing provider turn" &&
          activity.turnId === null,
      ),
    );
    const preparingActivity = preparingThread.activities.find(
      (activity) => activity.kind === "provider.turn.preparing",
    );
    expect(preparingActivity?.createdAt).toBe(requestedAt);
    expect(preparingActivity?.payload).toMatchObject({
      phase: "preparing",
      messageId: "user-message-preserve-starting",
    });

    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-session-started-before-turn"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:05.000Z",
      payload: {
        message: "ready",
      },
    });
    await harness.drain();

    const stillStarting = (await harness.readModel()).threads.find(
      (entry) => entry.id === asThreadId("thread-1"),
    );
    expect(stillStarting?.session?.status).toBe("starting");
    expect(stillStarting?.session?.updatedAt).toBe(requestedAt);

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-after-session"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:06.000Z",
      turnId: asTurnId("turn-preserve-starting"),
    });

    const runningThread = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session.activeTurnId === asTurnId("turn-preserve-starting") &&
        thread.activities.some(
          (activity) =>
            activity.kind === "provider.turn.started" &&
            activity.turnId === asTurnId("turn-preserve-starting"),
        ),
    );
    expect(runningThread.session?.updatedAt).toBe("2026-01-01T00:00:06.000Z");
    const turnStartedActivity = runningThread.activities.find(
      (activity) => activity.kind === "provider.turn.started",
    );
    expect(turnStartedActivity).toMatchObject({
      tone: "thinking",
      summary: "Waiting for model response",
      payload: {
        phase: "waiting-for-model",
      },
    });
  });

  it("settles a running turn when the provider reports turn.aborted", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-abort"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      turnId: asTurnId("turn-abort"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === "turn-abort",
    );

    harness.emit({
      type: "subagent.metadata.updated",
      eventId: asEventId("evt-subagent-started-before-abort"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      turnId: asTurnId("turn-abort"),
      payload: {
        callId: "call-live-before-abort",
        agentThreadId: "agent-live-before-abort",
        status: "running",
      },
    });
    harness.emit({
      type: "subagent.metadata.updated",
      eventId: asEventId("evt-subagent-waiting-before-abort"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:02.000Z",
      turnId: asTurnId("turn-abort"),
      payload: {
        callId: "call-live-before-abort",
        agentThreadId: "agent-live-before-abort",
        status: "waiting",
      },
    });
    harness.emit({
      type: "subagent.metadata.updated",
      eventId: asEventId("evt-subagent-completed-before-abort"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:03.000Z",
      turnId: asTurnId("turn-abort"),
      payload: {
        callId: "call-completed-before-abort",
        agentThreadId: "agent-completed-before-abort",
        status: "completed",
      },
    });

    await waitForThread(harness.readModel, (thread) =>
      (thread.subagents ?? []).some(
        (subagent) =>
          subagent.agentThreadId === "agent-live-before-abort" && subagent.status === "waiting",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-subagent-result-before-abort-1"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:03.500Z",
      turnId: asTurnId("turn-abort"),
      itemId: asItemId("item-subagent-result-before-abort"),
      providerRefs: {
        providerThreadId: "agent-live-before-abort",
        providerTurnId: "agent-turn-before-abort",
        providerItemId: asItemId("item-subagent-result-before-abort"),
      },
      payload: {
        streamKind: "assistant_text",
        delta: "First chunk. ",
      },
    });
    await waitForThread(harness.readModel, (thread) =>
      thread.activities.some((activity) => {
        const payload = activity.payload as {
          sourceAgentThreadId?: string;
          sessionProvider?: string;
          data?: { subagentLiveText?: string };
        };
        return (
          activity.kind === "subagent.result" &&
          payload.sourceAgentThreadId === "agent-live-before-abort" &&
          // A child's own output can be the first the roster hears of it, so
          // this activity names the session too.
          payload.sessionProvider === "codex" &&
          payload.data?.subagentLiveText === "First chunk. "
        );
      }),
    );
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-subagent-result-before-abort-2"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:04.000Z",
      turnId: asTurnId("turn-abort"),
      itemId: asItemId("item-subagent-result-before-abort"),
      providerRefs: {
        providerThreadId: "agent-live-before-abort",
        providerTurnId: "agent-turn-before-abort",
        providerItemId: asItemId("item-subagent-result-before-abort"),
      },
      payload: {
        streamKind: "assistant_text",
        delta: "Second chunk.",
      },
    });

    harness.emit({
      type: "turn.aborted",
      eventId: asEventId("evt-turn-aborted"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:05.000Z",
      turnId: asTurnId("turn-abort"),
      payload: {
        reason: "User interrupted the turn.",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "interrupted" &&
        entry.session?.activeTurnId === null &&
        entry.latestTurn?.turnId === "turn-abort" &&
        entry.latestTurn.state === "interrupted" &&
        entry.latestTurn.completedAt === "2026-01-01T00:00:05.000Z",
    );

    expect(thread.session?.lastError).toBeNull();
    expect(
      thread.subagents?.find((subagent) => subagent.agentThreadId === "agent-live-before-abort")
        ?.status,
    ).toBe("interrupted");
    expect(
      thread.subagents?.find(
        (subagent) => subagent.agentThreadId === "agent-completed-before-abort",
      )?.status,
    ).toBe("completed");
    const streamedResult = thread.activities.find((activity) => {
      const payload = activity.payload as { sourceAgentThreadId?: string };
      return (
        activity.kind === "subagent.result" &&
        payload.sourceAgentThreadId === "agent-live-before-abort"
      );
    });
    expect(streamedResult?.payload).toMatchObject({
      data: {
        subagentLiveText: "First chunk. Second chunk.",
      },
    });

    await Effect.runPromise(Effect.sleep("150 millis"));
    await harness.drain();
    const settledThread = (await harness.readModel()).threads.find(
      (entry) => entry.id === "thread-1",
    );
    expect(
      settledThread?.subagents?.find(
        (subagent) => subagent.agentThreadId === "agent-live-before-abort",
      )?.status,
    ).toBe("interrupted");
  });

  it("settles live subagents when turn.completed reports an interruption", async () => {
    const harness = await createHarness();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-before-interrupted-completion"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:00.000Z",
      turnId: asTurnId("turn-interrupted-completion"),
    });
    harness.emit({
      type: "subagent.metadata.updated",
      eventId: asEventId("evt-subagent-waiting-before-interrupted-completion"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      turnId: asTurnId("turn-interrupted-completion"),
      payload: {
        callId: "call-waiting-before-interrupted-completion",
        status: "waiting",
      },
    });

    await waitForThread(harness.readModel, (thread) =>
      (thread.subagents ?? []).some(
        (subagent) =>
          subagent.spawnCallId === "call-waiting-before-interrupted-completion" &&
          subagent.status === "waiting",
      ),
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-interrupted-completion"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:02.000Z",
      turnId: asTurnId("turn-interrupted-completion"),
      payload: {
        state: "interrupted",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      (entry.subagents ?? []).some(
        (subagent) =>
          subagent.spawnCallId === "call-waiting-before-interrupted-completion" &&
          subagent.status === "interrupted",
      ),
    );
    expect(
      thread.subagents?.find(
        (subagent) => subagent.spawnCallId === "call-waiting-before-interrupted-completion",
      )?.status,
    ).toBe("interrupted");
  });

  it("settles a foreground subagent when its turn completes and leaves a background one running", async () => {
    const harness = await createHarness();
    const turnId = asTurnId("turn-foreground-settle");

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-foreground-settle"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:00.000Z",
      turnId,
    });
    // A foreground agent blocks its turn until it returns, so once the turn
    // has ended on its own the agent's stop event can only be missing. A
    // background agent legitimately keeps working after the turn that
    // spawned it.
    harness.emit({
      type: "subagent.metadata.updated",
      eventId: asEventId("evt-subagent-foreground-running"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:01.000Z",
      turnId,
      payload: { callId: "call-foreground", status: "running", isBackgrounded: false },
    });
    harness.emit({
      type: "subagent.metadata.updated",
      eventId: asEventId("evt-subagent-background-running"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:02.000Z",
      turnId,
      payload: { callId: "call-background", status: "running", isBackgrounded: true },
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        (thread.subagents ?? []).filter((subagent) => subagent.status === "running").length === 2,
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-foreground-settle"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:03.000Z",
      turnId,
      payload: { state: "completed" },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      (entry.subagents ?? []).some(
        (subagent) => subagent.spawnCallId === "call-foreground" && subagent.status === "completed",
      ),
    );
    const foreground = thread.subagents?.find(
      (subagent) => subagent.spawnCallId === "call-foreground",
    );
    expect(foreground?.status).toBe("completed");
    expect(foreground?.updatedAt).toBe("2026-01-01T00:00:03.000Z");
    expect(
      thread.subagents?.find((subagent) => subagent.spawnCallId === "call-background")?.status,
    ).toBe("running");
  });

  it("stores no session update when a provider repeats the state it is in", async () => {
    const harness = await createHarness();
    const report = (id: string, createdAt: string, state: "running" | "error") =>
      harness.emit({
        type: "session.state.changed",
        eventId: asEventId(id),
        provider: ProviderDriverKind.make("claudeAgent"),
        threadId: asThreadId("thread-1"),
        createdAt,
        payload: { state, reason: state === "error" ? "it broke" : "status:requesting" },
      });

    report("evt-repeat-running-1", "2026-01-01T00:00:01.000Z", "running");
    await waitForThread(harness.readModel, (entry) => entry.session?.status === "running");
    // Claude reports each request it makes; nothing changes with them.
    report("evt-repeat-running-2", "2026-01-01T00:00:02.000Z", "running");
    report("evt-repeat-running-3", "2026-01-01T00:00:03.000Z", "running");
    report("evt-repeat-error", "2026-01-01T00:00:04.000Z", "error");
    await waitForThread(harness.readModel, (entry) => entry.session?.status === "error");

    const sessionUpdates = Array.from(
      await Effect.runPromise(
        harness.engine.readEvents(0).pipe(
          Stream.filter((event) => event.type === "thread.session-set"),
          Stream.runCollect,
        ),
      ),
    )
      .flatMap((event) => (event.type === "thread.session-set" ? [event.payload.session] : []))
      // The harness starts the thread with a session of its own.
      .filter((session) => session.updatedAt >= "2026-01-01T00:00:01.000Z");
    expect(sessionUpdates.map((session) => [session.status, session.updatedAt])).toEqual([
      ["running", "2026-01-01T00:00:01.000Z"],
      ["error", "2026-01-01T00:00:04.000Z"],
    ]);
  });

  it("applies provider session.state.changed transitions directly", async () => {
    const harness = await createHarness();
    const waitingAt = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-waiting"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: waitingAt,
      payload: {
        state: "waiting",
        reason: "awaiting approval",
      },
    });

    let thread = await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "running" && entry.session?.activeTurnId === null,
    );
    expect(thread.session?.status).toBe("running");
    expect(thread.session?.lastError).toBeNull();

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-error"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:00.000Z",
      payload: {
        state: "error",
        reason: "provider crashed",
      },
    });

    thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "provider crashed",
    );
    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("provider crashed");

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-stopped"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:00.000Z",
      payload: {
        state: "stopped",
      },
    });

    thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "stopped" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === "provider crashed",
    );
    expect(thread.session?.status).toBe("stopped");
    expect(thread.session?.lastError).toBe("provider crashed");

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-state-ready"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:00.000Z",
      payload: {
        state: "ready",
      },
    });

    thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "ready" &&
        entry.session?.activeTurnId === null &&
        entry.session?.lastError === null,
    );
    expect(thread.session?.status).toBe("ready");
    expect(thread.session?.lastError).toBeNull();
  });

  it("leaves the last turn's error behind once the next turn's runtime is up", async () => {
    const harness = await createHarness();
    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-session-offline"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:00.000Z",
      payload: { state: "error", reason: "API Error: Can't reach the API server (ENOTFOUND)" },
    });
    await waitForThread(harness.readModel, (entry) => entry.session?.status === "error");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-after-offline"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("user-message-after-offline"),
          role: "user",
          text: "pick up where you were",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    await waitForThread(harness.readModel, (entry) => entry.session?.status === "starting");

    // The runtime comes up while the turn start is still pending.
    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-session-back-online"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: { message: "ready" },
    });
    await harness.drain();
    const starting = (await harness.readModel()).threads.find(
      (entry) => entry.id === asThreadId("thread-1"),
    );
    expect(starting?.session).toMatchObject({ status: "starting", lastError: null });

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-retry-started"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:03.000Z",
      turnId: asTurnId("turn-retry"),
    });
    const running = await waitForThread(
      harness.readModel,
      (entry) => entry.session?.status === "running",
    );
    expect(running.session).toMatchObject({ activeTurnId: "turn-retry", lastError: null });
  });

  it("does not clear active turn when session/thread started arrives mid-turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-midturn-lifecycle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-midturn-lifecycle"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-midturn-lifecycle",
    );

    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-thread-started-midturn-lifecycle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
    });
    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-session-started-midturn-lifecycle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
    });

    await harness.drain();
    const midReadModel = await harness.readModel();
    const midThread = midReadModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(midThread?.session?.status).toBe("running");
    expect(midThread?.session?.activeTurnId).toBe("turn-midturn-lifecycle");

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-midturn-lifecycle"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-midturn-lifecycle"),
      status: "completed",
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "ready" && thread.session?.activeTurnId === null,
    );
  });

  it("accepts claude turn lifecycle when seeded thread id is a synthetic placeholder", async () => {
    const harness = await createHarness();
    const seededAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-seed-claude-placeholder"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: seededAt,
          lastError: null,
        },
        createdAt: seededAt,
      }),
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-claude-placeholder"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-claude-placeholder"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-claude-placeholder",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-claude-placeholder"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-claude-placeholder"),
      status: "completed",
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "ready" && thread.session?.activeTurnId === null,
    );
  });

  it("ignores auxiliary turn completions from a different provider thread", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-primary"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-primary"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === "turn-primary",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-aux"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-aux"),
      status: "completed",
    });

    await harness.drain();
    const midReadModel = await harness.readModel();
    const midThread = midReadModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(midThread?.session?.status).toBe("running");
    expect(midThread?.session?.activeTurnId).toBe("turn-primary");

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-primary"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-primary"),
      status: "completed",
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "ready" && thread.session?.activeTurnId === null,
    );
  });

  it("ignores non-active turn completion when runtime omits thread id", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-guarded"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-guarded-main"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-guarded-main",
    );

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-guarded-other"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-guarded-other"),
      status: "completed",
    });

    await harness.drain();
    const midReadModel = await harness.readModel();
    const midThread = midReadModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(midThread?.session?.status).toBe("running");
    expect(midThread?.session?.activeTurnId).toBe("turn-guarded-main");

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-guarded-main"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-guarded-main"),
      status: "completed",
    });

    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.status === "ready" && thread.session?.activeTurnId === null,
    );
  });

  it("ignores turn diff updates for a different active turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-diff-guard"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-diff-guard-main"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-diff-guard-main",
    );

    harness.emit({
      type: "turn.diff.updated",
      eventId: asEventId("evt-turn-diff-guard-other"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-diff-guard-other"),
      payload: {
        unifiedDiff:
          "diff --git a/leaked.txt b/leaked.txt\nindex e69de29..ce01362 100644\n--- a/leaked.txt\n+++ b/leaked.txt\n@@ -0,0 +1 @@\n+leaked\n",
      },
    });

    await harness.drain();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.session?.activeTurnId).toBe("turn-diff-guard-main");
    expect(thread?.checkpoints.some((entry) => entry.turnId === "turn-diff-guard-other")).toBe(
      false,
    );
    expect(
      thread?.activities.some(
        (activity) =>
          activity.turnId === "turn-diff-guard-other" &&
          activity.kind === "tool.completed" &&
          activity.summary === "Changed files",
      ),
    ).toBe(false);
  });

  it("maps canonical content delta/item completed into finalized assistant messages", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-2"),
      itemId: asItemId("item-1"),
      payload: {
        streamKind: "assistant_text",
        delta: "hello",
      },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-2"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-2"),
      itemId: asItemId("item-1"),
      payload: {
        streamKind: "assistant_text",
        delta: " world",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-2"),
      itemId: asItemId("item-1"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-1" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-1",
    );
    expect(message?.text).toBe("hello world");
    expect(message?.streaming).toBe(false);
  });

  it("keeps child commentary live, attributes child activity, and completes only the final answer", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-provider-thread"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-parent"),
          providerThreadId: "parent-provider-thread",
          updatedAt: now,
          lastError: null,
        },
        createdAt: now,
      }),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-child-message-delta-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-parent"),
      itemId: asItemId("child-message-1"),
      providerRefs: {
        providerThreadId: "child-provider-thread",
        providerTurnId: "child-turn-1",
        providerItemId: asItemId("child-message-1"),
      },
      payload: {
        streamKind: "assistant_text",
        delta: "I am checking the runtime path. ",
      },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-child-message-delta-2"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-parent"),
      itemId: asItemId("child-message-1"),
      providerRefs: {
        providerThreadId: "child-provider-thread",
        providerTurnId: "child-turn-1",
        providerItemId: asItemId("child-message-1"),
      },
      payload: {
        streamKind: "assistant_text",
        delta: "I will report back when done.",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-child-message-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-parent"),
      itemId: asItemId("child-message-1"),
      providerRefs: {
        providerThreadId: "child-provider-thread",
        providerTurnId: "child-turn-1",
        providerItemId: asItemId("child-message-1"),
      },
      payload: {
        itemType: "assistant_message",
        status: "completed",
        data: {
          item: {
            phase: "commentary",
          },
        },
      },
    });
    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-child-command-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-parent"),
      itemId: asItemId("child-command-1"),
      providerRefs: {
        providerThreadId: "child-provider-thread",
        providerTurnId: "child-turn-1",
        providerItemId: asItemId("child-command-1"),
      },
      payload: {
        itemType: "command_execution",
        status: "inProgress",
        title: "Running command",
        detail: "git status --short",
      },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-child-final-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-parent"),
      itemId: asItemId("child-message-final"),
      providerRefs: {
        providerThreadId: "child-provider-thread",
        providerTurnId: "child-turn-1",
        providerItemId: asItemId("child-message-final"),
      },
      payload: {
        streamKind: "assistant_text",
        delta: "The runtime path is correct.",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-child-final-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-parent"),
      itemId: asItemId("child-message-final"),
      providerRefs: {
        providerThreadId: "child-provider-thread",
        providerTurnId: "child-turn-1",
        providerItemId: asItemId("child-message-final"),
      },
      payload: {
        itemType: "assistant_message",
        status: "completed",
        data: {
          item: {
            phase: "final_answer",
          },
        },
      },
    });

    await harness.drain();

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => {
        const payload =
          activity.payload && typeof activity.payload === "object"
            ? (activity.payload as Record<string, unknown>)
            : null;
        return activity.kind === "subagent.result" && payload?.status === "completed";
      }),
    );

    expect(
      thread.messages.some((message) => message.text.includes("I am checking the runtime path.")),
    ).toBe(false);

    const subagentActivities = thread.activities.filter(
      (entry) => entry.kind === "subagent.result",
    );
    const commentaryActivity = subagentActivities.find(
      (entry) => (entry.payload as { status?: string }).status === "inProgress",
    );
    expect(commentaryActivity?.payload).toMatchObject({
      status: "inProgress",
      sourceAgentThreadId: "child-provider-thread",
      data: {
        subagentLiveText: "I am checking the runtime path. I will report back when done.",
        subagentLiveTextAt: now,
        item: {
          agentsStates: {
            "child-provider-thread": {
              status: "running",
            },
          },
        },
      },
    });
    expect(
      (
        (commentaryActivity?.payload ?? {}) as {
          data?: { item?: { agentsStates?: Record<string, { message?: string }> } };
        }
      ).data?.item?.agentsStates?.["child-provider-thread"]?.message,
    ).toBeUndefined();

    const childCommandActivity = thread.activities.find((entry) => {
      const payload = entry.payload as { itemType?: string; sourceAgentThreadId?: string };
      return (
        payload.itemType === "command_execution" &&
        payload.sourceAgentThreadId === "child-provider-thread"
      );
    });
    expect(childCommandActivity).toBeDefined();

    const activity = subagentActivities.find(
      (entry) => (entry.payload as { status?: string }).status === "completed",
    );
    expect(activity).toBeDefined();
    expect(activity?.turnId).toBe("turn-parent");
    const payload = activity?.payload as {
      status?: string;
      sourceAgentThreadId?: string;
      data?: {
        item?: {
          receiverThreadIds?: string[];
          agentsStates?: Record<string, { status?: string; message?: string }>;
        };
      };
    };
    expect(payload.status).toBe("completed");
    expect(payload.sourceAgentThreadId).toBe("child-provider-thread");
    expect(payload.data?.item?.receiverThreadIds).toEqual(["child-provider-thread"]);
    expect(payload.data?.item?.agentsStates?.["child-provider-thread"]).toMatchObject({
      status: "completed",
      message: "The runtime path is correct.",
    });

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-child-final-late-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-parent"),
      itemId: asItemId("child-message-final"),
      providerRefs: {
        providerThreadId: "child-provider-thread",
        providerTurnId: "child-turn-1",
        providerItemId: asItemId("child-message-final"),
      },
      payload: {
        streamKind: "assistant_text",
        delta: " Late duplicate text.",
      },
    });
    await harness.drain();

    const afterLateDelta = (await harness.readModel()).threads.find(
      (entry) => entry.id === "thread-1",
    );
    const finalActivity = afterLateDelta?.activities.find((entry) => entry.id === activity?.id);
    expect(finalActivity?.payload).toMatchObject({
      status: "completed",
      data: {
        item: {
          agentsStates: {
            "child-provider-thread": {
              status: "completed",
              message: "The runtime path is correct.",
            },
          },
        },
      },
    });
  });

  it("keeps a child running through a partial answer and completes it with the whole answer", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-partial-answer"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-parent"),
          providerThreadId: "parent-provider-thread",
          updatedAt: now,
          lastError: null,
        },
        createdAt: now,
      }),
    );

    const childEvent = (eventId: string, itemId: string) => ({
      eventId: asEventId(eventId),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-parent"),
      itemId: asItemId(itemId),
      providerRefs: {
        providerThreadId: "child-provider-thread",
        providerTurnId: "child-turn-1",
        providerItemId: asItemId(itemId),
      },
    });
    const emitChildMessage = (itemId: string, text: string, phase: string) => {
      harness.emit({
        ...childEvent(`evt-${itemId}-delta`, itemId),
        type: "content.delta",
        payload: { streamKind: "assistant_text", delta: text },
      });
      harness.emit({
        ...childEvent(`evt-${itemId}-completed`, itemId),
        type: "item.completed",
        payload: { itemType: "assistant_message", status: "completed", data: { item: { phase } } },
      });
    };
    const childResults = (thread: ProviderRuntimeTestThread) =>
      thread.activities
        .filter((activity) => activity.kind === "subagent.result")
        .map(
          (activity) =>
            activity.payload as {
              status?: string;
              data?: {
                subagentLiveText?: string;
                item?: { agentsStates?: Record<string, { status?: string; message?: string }> };
              };
            },
        );
    const childRow = (thread: ProviderRuntimeTestThread) =>
      (thread.subagents ?? []).find(
        (subagent) => subagent.agentThreadId === "child-provider-thread",
      );

    emitChildMessage("child-answer-1", "Two callers use the old path.", "partial_answer");
    harness.emit({
      ...childEvent("evt-child-tool-started", "child-tool-1"),
      type: "item.started",
      payload: {
        itemType: "command_execution",
        status: "inProgress",
        title: "Running command",
        detail: "rg oldPath",
      },
    });
    harness.emit({
      ...childEvent("evt-child-tool-completed", "child-tool-1"),
      type: "item.completed",
      payload: {
        itemType: "command_execution",
        status: "completed",
        title: "Ran command",
        detail: "rg oldPath",
      },
    });
    await harness.drain();

    const midway = await waitForThread(harness.readModel, (entry) =>
      childResults(entry).some(
        (payload) => payload.data?.subagentLiveText === "Two callers use the old path.",
      ),
    );
    expect(childResults(midway).some((payload) => payload.status === "completed")).toBe(false);
    expect(childRow(midway)?.status).not.toBe("completed");
    expect(childRow(midway)?.resultBody ?? null).toBeNull();

    emitChildMessage("child-answer-final", "Both now use the shared helper.", "final_answer");
    await harness.drain();

    const settled = await waitForThread(harness.readModel, (entry) =>
      childResults(entry).some((payload) => payload.status === "completed"),
    );
    const completed = childResults(settled).filter((payload) => payload.status === "completed");
    expect(completed).toHaveLength(1);
    expect(completed[0]?.data?.item?.agentsStates?.["child-provider-thread"]).toEqual({
      status: "completed",
      message: "Two callers use the old path.\n\nBoth now use the shared helper.",
    });
    expect(childRow(settled)).toMatchObject({
      status: "completed",
      resultBody: "Two callers use the old path.\n\nBoth now use the shared helper.",
    });
  });

  it("retains a child result when turn and session completion arrive before item completion", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-out-of-order-child-completion"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-out-of-order-child-completion"),
          providerThreadId: "parent-provider-thread",
          updatedAt: now,
          lastError: null,
        },
        createdAt: now,
      }),
    );

    for (const [index, delta] of ["Full child ", "result."].entries()) {
      harness.emit({
        type: "content.delta",
        eventId: asEventId(`evt-out-of-order-child-delta-${index}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-out-of-order-child-completion"),
        itemId: asItemId("out-of-order-child-message"),
        providerRefs: {
          providerThreadId: "out-of-order-child-provider-thread",
          providerTurnId: "out-of-order-child-turn",
          providerItemId: asItemId("out-of-order-child-message"),
        },
        payload: {
          streamKind: "assistant_text",
          delta,
        },
      });
    }

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-out-of-order-parent-turn-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-out-of-order-child-completion"),
      payload: {
        state: "completed",
      },
    });
    harness.emit({
      type: "session.exited",
      eventId: asEventId("evt-out-of-order-session-exited"),
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: now,
      payload: {
        reason: "provider exited",
        exitKind: "graceful",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-out-of-order-child-item-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-out-of-order-child-completion"),
      itemId: asItemId("out-of-order-child-message"),
      providerRefs: {
        providerThreadId: "out-of-order-child-provider-thread",
        providerTurnId: "out-of-order-child-turn",
        providerItemId: asItemId("out-of-order-child-message"),
      },
      payload: {
        itemType: "assistant_message",
        status: "completed",
        data: {
          item: {
            phase: "final_answer",
          },
        },
      },
    });
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === "thread-1");
    const result = thread?.activities.find((entry) => {
      const resultPayload = entry.payload as { sourceAgentThreadId?: string; status?: string };
      return (
        entry.kind === "subagent.result" &&
        resultPayload.sourceAgentThreadId === "out-of-order-child-provider-thread" &&
        resultPayload.status === "completed"
      );
    });
    expect(result?.payload).toMatchObject({
      data: {
        item: {
          agentsStates: {
            "out-of-order-child-provider-thread": {
              status: "completed",
              message: "Full child result.",
            },
          },
        },
      },
    });
  });

  it("keeps rapid updates from three child agents independent", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const childProviderThreadIds = ["child-provider-a", "child-provider-b", "child-provider-c"];
    const readSubagentResultEvents = async () => {
      const events = await Effect.runPromise(
        Stream.runCollect(harness.engine.readEvents(0)).pipe(
          Effect.map((chunk) => Array.from(chunk)),
        ),
      );
      return events.filter((event) => {
        if (event.type !== "thread.activity-appended") {
          return false;
        }
        const activity = event.payload.activity;
        return (
          activity.kind === "subagent.result" &&
          childProviderThreadIds.includes(
            (activity.payload as { sourceAgentThreadId?: string }).sourceAgentThreadId ?? "",
          )
        );
      });
    };

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-three-streaming-children"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-three-streaming-children"),
          providerThreadId: "parent-provider-thread",
          updatedAt: now,
          lastError: null,
        },
        createdAt: now,
      }),
    );

    for (const [childIndex, childProviderThreadId] of childProviderThreadIds.entries()) {
      harness.emit({
        type: "content.delta",
        eventId: asEventId(`evt-three-streaming-children-${childIndex}-0`),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-three-streaming-children"),
        itemId: asItemId(`child-message-${childIndex}`),
        providerRefs: {
          providerThreadId: childProviderThreadId,
          providerTurnId: `child-turn-${childIndex}`,
          providerItemId: asItemId(`child-message-${childIndex}`),
        },
        payload: {
          streamKind: "assistant_text",
          delta: `${childProviderThreadId}:0`,
        },
      });
    }

    await waitForThread(harness.readModel, (thread) => {
      const sources = new Set(
        thread.activities
          .filter((activity) => activity.kind === "subagent.result")
          .map(
            (activity) =>
              (activity.payload as { sourceAgentThreadId?: string }).sourceAgentThreadId,
          ),
      );
      return childProviderThreadIds.every((childProviderThreadId) =>
        sources.has(childProviderThreadId),
      );
    });
    expect(await readSubagentResultEvents()).toHaveLength(3);

    for (let updateIndex = 1; updateIndex < 10; updateIndex += 1) {
      for (const [childIndex, childProviderThreadId] of childProviderThreadIds.entries()) {
        harness.emit({
          type: "content.delta",
          eventId: asEventId(`evt-three-streaming-children-${childIndex}-${updateIndex}`),
          provider: ProviderDriverKind.make("codex"),
          createdAt: now,
          threadId: asThreadId("thread-1"),
          turnId: asTurnId("turn-three-streaming-children"),
          itemId: asItemId(`child-message-${childIndex}`),
          providerRefs: {
            providerThreadId: childProviderThreadId,
            providerTurnId: `child-turn-${childIndex}`,
            providerItemId: asItemId(`child-message-${childIndex}`),
          },
          payload: {
            streamKind: "assistant_text",
            delta: `|${updateIndex}`,
          },
        });
      }
    }

    const thread = await waitForThread(harness.readModel, (entry) =>
      childProviderThreadIds.every((childProviderThreadId) =>
        entry.activities.some((activity) => {
          const payload = activity.payload as {
            sourceAgentThreadId?: string;
            data?: { subagentLiveText?: string };
          };
          return (
            activity.kind === "subagent.result" &&
            payload.sourceAgentThreadId === childProviderThreadId &&
            payload.data?.subagentLiveText === `${childProviderThreadId}:0|1|2|3|4|5|6|7|8|9`
          );
        }),
      ),
    );
    expect(
      thread.activities.filter((activity) => activity.kind === "subagent.result"),
    ).toHaveLength(3);

    expect(await readSubagentResultEvents()).toHaveLength(6);
  });

  it("uses the durable child roster when the projected parent provider id is missing", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-missing-provider-thread"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-parent"),
          providerThreadId: null,
          updatedAt: now,
          lastError: null,
        },
        createdAt: now,
      }),
    );

    harness.emit({
      type: "subagent.metadata.updated",
      eventId: asEventId("evt-known-child-metadata"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-parent"),
      payload: {
        callId: "call-known-child",
        agentThreadId: "known-child-provider-thread",
        agentPath: "/root/known_child",
        status: "running",
      },
    });
    await harness.drain();
    await waitForThread(harness.readModel, (thread) =>
      Boolean(
        thread.subagents?.some(
          (subagent) => subagent.agentThreadId === "known-child-provider-thread",
        ),
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-known-child-commentary-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-parent"),
      itemId: asItemId("known-child-message"),
      providerRefs: {
        providerThreadId: "known-child-provider-thread",
        providerTurnId: "known-child-turn",
        providerItemId: asItemId("known-child-message"),
      },
      payload: {
        streamKind: "assistant_text",
        delta: "Known child commentary stays out of the parent chat.",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-known-child-commentary-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-parent"),
      itemId: asItemId("known-child-message"),
      providerRefs: {
        providerThreadId: "known-child-provider-thread",
        providerTurnId: "known-child-turn",
        providerItemId: asItemId("known-child-message"),
      },
      payload: {
        itemType: "assistant_message",
        status: "completed",
        data: {
          item: {
            phase: "commentary",
          },
        },
      },
    });
    await harness.drain();

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => {
        const payload = activity.payload as { sourceAgentThreadId?: string };
        return payload.sourceAgentThreadId === "known-child-provider-thread";
      }),
    );
    expect(thread.messages.some((message) => message.text.includes("Known child commentary"))).toBe(
      false,
    );
    expect(
      thread.activities.some((activity) => {
        const payload = activity.payload as { sourceAgentThreadId?: string };
        return (
          activity.kind === "subagent.result" &&
          payload.sourceAgentThreadId === "known-child-provider-thread"
        );
      }),
    ).toBe(true);
  });

  it("uses assistant item completion detail when no assistant deltas were streamed", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-assistant-item-completed-no-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-no-delta"),
      itemId: asItemId("item-no-delta"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: "assistant-only final text",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-no-delta" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-no-delta",
    );
    expect(message?.text).toBe("assistant-only final text");
    expect(message?.streaming).toBe(false);
  });

  it("projects a completed native review into an assistant message", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-review-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-review"),
      itemId: asItemId("review-result"),
      payload: {
        itemType: "review_exited",
        status: "completed",
        title: "Review completed",
        detail: "Found one correctness issue in the reconnect path.",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:review-result" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:review-result",
    );
    expect(message?.role).toBe("assistant");
    expect(message?.turnId).toBe("turn-review");
    expect(message?.text).toBe("Found one correctness issue in the reconnect path.");
  });

  it("preserves completed tool metadata on projected tool activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-tool-completed-with-data"),
      provider: ProviderDriverKind.make("cursor"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-tool-completed"),
      itemId: asItemId("item-tool-completed"),
      payload: {
        itemType: "dynamic_tool_call",
        status: "completed",
        title: "Read file",
        data: {
          toolCallId: "tool-read-1",
          kind: "read",
          rawOutput: {
            content: 'import * as Effect from "effect/Effect"\n',
          },
        },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-tool-completed-with-data",
      ),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-tool-completed-with-data",
    );
    const payload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;
    const data =
      payload?.data && typeof payload.data === "object"
        ? (payload.data as Record<string, unknown>)
        : undefined;
    const rawOutput =
      data?.rawOutput && typeof data.rawOutput === "object"
        ? (data.rawOutput as Record<string, unknown>)
        : undefined;

    expect(activity?.kind).toBe("tool.completed");
    expect(activity?.summary).toBe("Read file");
    expect(payload?.itemType).toBe("dynamic_tool_call");
    expect(payload?.detail).toBeUndefined();
    expect(data?.toolCallId).toBe("tool-read-1");
    expect(data?.kind).toBe("read");
    expect(rawOutput?.content).toBe('import * as Effect from "effect/Effect"\n');
  });

  it("normalizes command execution activities to ran-command summaries", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-command-completed"),
      provider: ProviderDriverKind.make("cursor"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-completed"),
      itemId: asItemId("item-command-completed"),
      payload: {
        itemType: "command_execution",
        status: "completed",
        title: "Ran command",
        detail: "bun run lint",
        data: {
          toolCallId: "tool-command-1",
          kind: "execute",
          command: "bun run lint",
        },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-command-completed",
      ),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-command-completed",
    );
    const payload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;

    expect(activity?.summary).toBe("Ran command");
    expect(payload?.detail).toBe("bun run lint");
  });

  it("uses structured read-file paths when available", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-read-path-completed"),
      provider: ProviderDriverKind.make("cursor"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-read-path"),
      itemId: asItemId("item-read-path"),
      payload: {
        itemType: "dynamic_tool_call",
        status: "completed",
        title: "Read file",
        detail: "/tmp/app.ts",
        data: {
          toolCallId: "tool-read-path-1",
          kind: "read",
          locations: [{ path: "/tmp/app.ts" }],
        },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.id === "evt-read-path-completed",
      ),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-read-path-completed",
    );
    const payload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;

    expect(activity?.summary).toBe("Read file");
    expect(payload?.detail).toBe("/tmp/app.ts");
  });

  it("projects completed plan items into first-class proposed plans", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-item-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-final"),
      payload: {
        planMarkdown: "## Ship plan\n\n- wire projection\n- render follow-up",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.proposedPlans.some(
        (proposedPlan: ProviderRuntimeTestProposedPlan) =>
          proposedPlan.id === "plan:thread-1:turn:turn-plan-final",
      ),
    );
    const proposedPlan = thread.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) => entry.id === "plan:thread-1:turn:turn-plan-final",
    );
    expect(proposedPlan?.planMarkdown).toBe(
      "## Ship plan\n\n- wire projection\n- render follow-up",
    );
  });

  it("does not mark the source proposed plan implemented from a turn.started notification alone", async () => {
    const harness = await createHarness();
    const sourceThreadId = asThreadId("thread-plan");
    const targetThreadId = asThreadId("thread-implement");
    const sourceTurnId = asTurnId("turn-plan-source");
    const targetTurnId = asTurnId("turn-plan-implement");
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-plan-source"),
        threadId: sourceThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Source",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: "plan",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan-source"),
        threadId: sourceThreadId,
        session: {
          threadId: sourceThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-plan-target"),
        threadId: targetThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Target",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan-target"),
        threadId: targetThreadId,
        session: {
          threadId: targetThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId: targetThreadId,
      createdAt,
      updatedAt: createdAt,
      activeTurnId: targetTurnId,
    });

    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-source-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId: sourceThreadId,
      turnId: sourceTurnId,
      payload: {
        planMarkdown: "# Source plan",
      },
    });

    const sourceThreadWithPlan = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-plan:turn:turn-plan-source" &&
            proposedPlan.implementedAt === null,
        ),
      2_000,
      sourceThreadId,
    );
    const sourcePlan = sourceThreadWithPlan.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) =>
        entry.id === "plan:thread-plan:turn:turn-plan-source",
    );
    expect(sourcePlan).toBeDefined();
    if (!sourcePlan) {
      throw new Error("Expected source plan to exist.");
    }

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-plan-target"),
        threadId: targetThreadId,
        message: {
          messageId: asMessageId("msg-plan-target"),
          role: "user",
          text: "PLEASE IMPLEMENT THIS PLAN:\n# Source plan",
          attachments: [],
        },
        sourceProposedPlan: {
          threadId: sourceThreadId,
          planId: sourcePlan.id,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-plan-target-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: targetThreadId,
      turnId: targetTurnId,
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === targetTurnId,
      2_000,
      targetThreadId,
    );
    await harness.drain();

    // Named provider acceptance in ProviderCommandReactor owns plan consumption;
    // a bare runtime turn.started notification must not consume it.
    const readModel = await harness.readModel();
    const sourceThreadAfterStart = readModel.threads.find((entry) => entry.id === sourceThreadId);
    expect(
      sourceThreadAfterStart?.proposedPlans.find((entry) => entry.id === sourcePlan.id),
    ).toMatchObject({
      implementedAt: null,
      implementationThreadId: null,
    });
  });

  it("does not mark the source proposed plan implemented for a rejected turn.started event", async () => {
    const harness = await createHarness();
    const sourceThreadId = asThreadId("thread-plan");
    const targetThreadId = asThreadId("thread-1");
    const sourceTurnId = asTurnId("turn-plan-source");
    const activeTurnId = asTurnId("turn-already-running");
    const staleTurnId = asTurnId("turn-stale-start");
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-plan-source-guarded"),
        threadId: sourceThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Source",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: "plan",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan-source-guarded"),
        threadId: sourceThreadId,
        session: {
          threadId: sourceThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId: targetThreadId,
      createdAt,
      updatedAt: createdAt,
      activeTurnId,
    });

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-already-running"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId: targetThreadId,
      turnId: activeTurnId,
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === activeTurnId,
      2_000,
      targetThreadId,
    );

    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-source-completed-guarded"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId: sourceThreadId,
      turnId: sourceTurnId,
      payload: {
        planMarkdown: "# Source plan",
      },
    });

    const sourceThreadWithPlan = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-plan:turn:turn-plan-source" &&
            proposedPlan.implementedAt === null,
        ),
      2_000,
      sourceThreadId,
    );
    const sourcePlan = sourceThreadWithPlan.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) =>
        entry.id === "plan:thread-plan:turn:turn-plan-source",
    );
    expect(sourcePlan).toBeDefined();
    if (!sourcePlan) {
      throw new Error("Expected source plan to exist.");
    }

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-plan-target-guarded"),
        threadId: targetThreadId,
        message: {
          messageId: asMessageId("msg-plan-target-guarded"),
          role: "user",
          text: "PLEASE IMPLEMENT THIS PLAN:\n# Source plan",
          attachments: [],
        },
        sourceProposedPlan: {
          threadId: sourceThreadId,
          planId: sourcePlan.id,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-stale-plan-implementation"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: targetThreadId,
      turnId: staleTurnId,
    });

    await harness.drain();

    const readModel = await harness.readModel();
    const sourceThreadAfterRejectedStart = readModel.threads.find(
      (entry) => entry.id === sourceThreadId,
    );
    expect(
      sourceThreadAfterRejectedStart?.proposedPlans.find((entry) => entry.id === sourcePlan.id),
    ).toMatchObject({
      implementedAt: null,
      implementationThreadId: null,
    });

    const targetThreadAfterRejectedStart = readModel.threads.find(
      (entry) => entry.id === targetThreadId,
    );
    expect(targetThreadAfterRejectedStart?.session?.status).toBe("running");
    expect(targetThreadAfterRejectedStart?.session?.activeTurnId).toBe(activeTurnId);
  });

  it("does not mark the source proposed plan implemented for an unrelated turn.started when no thread active turn is tracked", async () => {
    const harness = await createHarness();
    const sourceThreadId = asThreadId("thread-plan");
    const targetThreadId = asThreadId("thread-implement");
    const sourceTurnId = asTurnId("turn-plan-source");
    const expectedTurnId = asTurnId("turn-plan-implement");
    const replayedTurnId = asTurnId("turn-replayed");
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-plan-source-unrelated"),
        threadId: sourceThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Source",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: "plan",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan-source-unrelated"),
        threadId: sourceThreadId,
        session: {
          threadId: sourceThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-plan-target-unrelated"),
        threadId: targetThreadId,
        projectId: asProjectId("project-1"),
        title: "Plan Target",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan-target-unrelated"),
        threadId: targetThreadId,
        session: {
          threadId: targetThreadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: createdAt,
          lastError: null,
        },
        createdAt,
      }),
    );

    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-plan-source-completed-unrelated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId: sourceThreadId,
      turnId: sourceTurnId,
      payload: {
        planMarkdown: "# Source plan",
      },
    });

    const sourceThreadWithPlan = await waitForThread(
      harness.readModel,
      (thread) =>
        thread.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-plan:turn:turn-plan-source" &&
            proposedPlan.implementedAt === null,
        ),
      2_000,
      sourceThreadId,
    );
    const sourcePlan = sourceThreadWithPlan.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) =>
        entry.id === "plan:thread-plan:turn:turn-plan-source",
    );
    expect(sourcePlan).toBeDefined();
    if (!sourcePlan) {
      throw new Error("Expected source plan to exist.");
    }

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-plan-target-unrelated"),
        threadId: targetThreadId,
        message: {
          messageId: asMessageId("msg-plan-target-unrelated"),
          role: "user",
          text: "PLEASE IMPLEMENT THIS PLAN:\n# Source plan",
          attachments: [],
        },
        sourceProposedPlan: {
          threadId: sourceThreadId,
          planId: sourcePlan.id,
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      status: "running",
      runtimeMode: "approval-required",
      threadId: targetThreadId,
      createdAt,
      updatedAt: createdAt,
      activeTurnId: expectedTurnId,
    });

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-unrelated-plan-implementation"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: targetThreadId,
      turnId: replayedTurnId,
    });

    await harness.drain();

    const readModel = await harness.readModel();
    const sourceThreadAfterUnrelatedStart = readModel.threads.find(
      (entry) => entry.id === sourceThreadId,
    );
    expect(
      sourceThreadAfterUnrelatedStart?.proposedPlans.find((entry) => entry.id === sourcePlan.id),
    ).toMatchObject({
      implementedAt: null,
      implementationThreadId: null,
    });
  });

  it("finalizes buffered proposed-plan deltas into a first-class proposed plan on turn completion", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-plan-buffer"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-buffer"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === "turn-plan-buffer",
    );

    harness.emit({
      type: "turn.proposed.delta",
      eventId: asEventId("evt-plan-delta-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-buffer"),
      payload: {
        delta: "## Buffered plan\n\n- first",
      },
    });
    harness.emit({
      type: "turn.proposed.delta",
      eventId: asEventId("evt-plan-delta-2"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-buffer"),
      payload: {
        delta: "\n- second",
      },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-plan-buffer"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-plan-buffer"),
      payload: {
        state: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.proposedPlans.some(
        (proposedPlan: ProviderRuntimeTestProposedPlan) =>
          proposedPlan.id === "plan:thread-1:turn:turn-plan-buffer",
      ),
    );
    const proposedPlan = thread.proposedPlans.find(
      (entry: ProviderRuntimeTestProposedPlan) =>
        entry.id === "plan:thread-1:turn:turn-plan-buffer",
    );
    expect(proposedPlan?.planMarkdown).toBe("## Buffered plan\n\n- first\n- second");
  });

  it("buffers assistant deltas until completion when streaming is disabled", async () => {
    const harness = await createHarness({
      serverSettings: { enableAssistantStreaming: false },
    });
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffered"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" && thread.session?.activeTurnId === "turn-buffered",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffered"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered"),
      itemId: asItemId("item-buffered"),
      payload: {
        streamKind: "assistant_text",
        delta: "buffer me",
      },
    });

    await harness.drain();
    const midReadModel = await harness.readModel();
    const midThread = midReadModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(
      midThread?.messages.some(
        (message: ProviderRuntimeTestMessage) => message.id === "assistant:item-buffered",
      ),
    ).toBe(false);

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-buffered"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered"),
      itemId: asItemId("item-buffered"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-buffered",
    );
    expect(message?.text).toBe("buffer me");
    expect(message?.streaming).toBe(false);
  });

  it("flushes and completes buffered assistant text when an approval request opens", async () => {
    const harness = await createHarness({
      serverSettings: { enableAssistantStreaming: false },
    });
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffered-request-flush"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-flush"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-buffered-request-flush",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffered-request-flush"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-flush"),
      itemId: asItemId("item-buffered-request-flush"),
      payload: {
        streamKind: "assistant_text",
        delta: "visible before approval",
      },
    });
    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-request-opened-buffered-request-flush"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-flush"),
      requestId: ApprovalRequestId.make("req-buffered-request-flush"),
      payload: {
        requestType: "command_execution_approval",
        detail: "pwd",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered-request-flush" &&
          !message.streaming &&
          message.text === "visible before approval",
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-buffered-request-flush",
    );
    expect(message?.streaming).toBe(false);
  });

  it("flushes and completes buffered assistant text when user input is requested", async () => {
    const harness = await createHarness({
      serverSettings: { enableAssistantStreaming: false },
    });
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffered-user-input-flush"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-user-input-flush"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-buffered-user-input-flush",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffered-user-input-flush"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-user-input-flush"),
      itemId: asItemId("item-buffered-user-input-flush"),
      payload: {
        streamKind: "assistant_text",
        delta: "visible before user input",
      },
    });
    harness.emit({
      type: "user-input.requested",
      eventId: asEventId("evt-user-input-requested-buffered-user-input-flush"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-user-input-flush"),
      requestId: ApprovalRequestId.make("req-buffered-user-input-flush"),
      payload: {
        questions: [
          {
            id: "choice",
            header: "Choice",
            question: "Pick one",
            options: [{ label: "A", description: "Option A" }],
          },
        ],
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered-user-input-flush" &&
          !message.streaming &&
          message.text === "visible before user input",
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) =>
        entry.id === "assistant:item-buffered-user-input-flush",
    );
    expect(message?.streaming).toBe(false);
  });

  it("does not create assistant segments for whitespace-only buffered text at approval boundaries", async () => {
    const harness = await createHarness({
      serverSettings: { enableAssistantStreaming: false },
    });
    const startedAt = "2026-03-28T06:28:00.000Z";
    const pausedAt = "2026-03-28T06:28:01.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffered-whitespace-request"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-whitespace-request"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-buffered-whitespace-request",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffered-whitespace-request"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-whitespace-request"),
      itemId: asItemId("item-buffered-whitespace-request"),
      payload: {
        streamKind: "assistant_text",
        delta: "\n\n\n",
      },
    });
    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-request-opened-buffered-whitespace-request"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: pausedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-whitespace-request"),
      requestId: ApprovalRequestId.make("req-buffered-whitespace-request"),
      payload: {
        requestType: "command_execution_approval",
        detail: "pwd",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "approval.requested",
      ),
    );
    expect(
      thread.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered-whitespace-request",
      ),
    ).toBe(false);
  });

  it("starts a new buffered assistant message segment after approval and completes without duplication", async () => {
    const harness = await createHarness({
      serverSettings: { enableAssistantStreaming: false },
    });
    const startedAt = "2026-03-28T06:07:00.000Z";
    const pausedAt = "2026-03-28T06:07:01.000Z";
    const resumedAt = "2026-03-28T06:07:02.000Z";
    const completedAt = "2026-03-28T06:07:03.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffered-request-append"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-append"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-buffered-request-append",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffered-request-append-initial"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-append"),
      itemId: asItemId("item-buffered-request-append"),
      payload: {
        streamKind: "assistant_text",
        delta: "first half",
      },
    });
    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-request-opened-buffered-request-append"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: pausedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-append"),
      requestId: ApprovalRequestId.make("req-buffered-request-append"),
      payload: {
        requestType: "command_execution_approval",
        detail: "pwd",
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered-request-append" &&
          !message.streaming &&
          message.text === "first half",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffered-request-append-followup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: resumedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-append"),
      itemId: asItemId("item-buffered-request-append"),
      payload: {
        streamKind: "assistant_text",
        delta: " second half",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-buffered-request-append"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: completedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffered-request-append"),
      itemId: asItemId("item-buffered-request-append"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffered-request-append:segment:1" &&
          !message.streaming &&
          message.text === " second half",
      ),
    );
    const firstMessage = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-buffered-request-append",
    );
    const resumedMessage = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) =>
        entry.id === "assistant:item-buffered-request-append:segment:1",
    );
    expect(firstMessage?.text).toBe("first half");
    expect(firstMessage?.streaming).toBe(false);
    expect(resumedMessage?.text).toBe(" second half");
    expect(resumedMessage?.streaming).toBe(false);

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const assistantEvents = events.filter(
      (event): event is Extract<(typeof events)[number], { type: "thread.message-sent" }> =>
        event.type === "thread.message-sent" &&
        event.payload.messageId.startsWith("assistant:item-buffered-request-append"),
    );
    expect(assistantEvents).toHaveLength(4);
    expect(assistantEvents[0]?.payload.streaming).toBe(true);
    expect(assistantEvents[0]?.payload.text).toBe("first half");
    expect(assistantEvents[1]?.payload.streaming).toBe(false);
    expect(assistantEvents[1]?.payload.text).toBe("");
    expect(assistantEvents[2]?.payload.messageId).toBe(
      "assistant:item-buffered-request-append:segment:1",
    );
    expect(assistantEvents[2]?.payload.streaming).toBe(true);
    expect(assistantEvents[2]?.payload.text).toBe(" second half");
    expect(assistantEvents[3]?.payload.messageId).toBe(
      "assistant:item-buffered-request-append:segment:1",
    );
    expect(assistantEvents[3]?.payload.streaming).toBe(false);
    expect(assistantEvents[3]?.payload.text).toBe("");
  });

  it("starts a new streaming assistant message segment after approval", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const startedAt = "2026-03-28T07:00:00.000Z";
    const pausedAt = "2026-03-28T07:00:01.000Z";
    const resumedAt = "2026-03-28T07:00:02.000Z";
    const completedAt = "2026-03-28T07:00:03.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-streaming-request-segment"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-request-segment"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-streaming-request-segment",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-request-segment-initial"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: startedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-request-segment"),
      itemId: asItemId("item-streaming-request-segment"),
      payload: {
        streamKind: "assistant_text",
        delta: "before approval",
      },
    });
    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-request-opened-streaming-request-segment"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: pausedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-request-segment"),
      requestId: ApprovalRequestId.make("req-streaming-request-segment"),
      payload: {
        requestType: "command_execution_approval",
        detail: "pwd",
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-request-segment" &&
          !message.streaming &&
          message.text === "before approval",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-request-segment-followup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: resumedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-request-segment"),
      itemId: asItemId("item-streaming-request-segment"),
      payload: {
        streamKind: "assistant_text",
        delta: " after approval",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-streaming-request-segment"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: completedAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-request-segment"),
      itemId: asItemId("item-streaming-request-segment"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-request-segment:segment:1" &&
          !message.streaming &&
          message.text === " after approval",
      ),
    );
    expect(
      thread.messages.find(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-request-segment",
      )?.text,
    ).toBe("before approval");
    expect(
      thread.messages.find(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-request-segment:segment:1",
      )?.text,
    ).toBe(" after approval");
  });

  it("streams assistant deltas when thread.turn.start requests streaming mode", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-streaming-mode"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("message-streaming-mode"),
          role: "user",
          text: "stream please",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
      }),
    );
    await harness.drain();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-streaming-mode"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-mode"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-streaming-mode",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-mode"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-mode"),
      itemId: asItemId("item-streaming-mode"),
      payload: {
        streamKind: "assistant_text",
        delta: "hello live",
      },
    });

    const liveThread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-mode" &&
          message.streaming &&
          message.text === "hello live",
      ),
    );
    const liveMessage = liveThread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-streaming-mode",
    );
    expect(liveMessage?.streaming).toBe(true);

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-streaming-mode"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-mode"),
      itemId: asItemId("item-streaming-mode"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
        detail: "hello live",
      },
    });

    const finalThread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-mode" && !message.streaming,
      ),
    );
    const finalMessage = finalThread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-streaming-mode",
    );
    expect(finalMessage?.text).toBe("hello live");
    expect(finalMessage?.streaming).toBe(false);
  });

  const marker = "<!-- GOAL_COMPLETE -->";
  const long = "x".repeat(24_000);
  it.each([
    { name: "streamed", deltas: ["All green.\n\n<!-- GOAL_", "COMPLETE -->"], text: "All green." },
    { name: "sent whole", deltas: [], full: `All green.\n\n${marker}`, text: "All green." },
    { name: "too long to hold", deltas: [`${long}\n${marker}`], text: long },
    { name: "cut while too long", deltas: [`${long}\n<!-- GOAL`, "_COMPLETE -->"], text: long },
    // Not a marker: it goes straight on from the words before it.
    { name: "about markers", deltas: ["Show \\", marker], text: `Show \\${marker}` },
  ])("leaves only a closing goal marker out of a reply $name", async ({ deltas, full, text }) => {
    for (const streaming of [true, false]) {
      const harness = await createHarness({
        serverSettings: { enableAssistantStreaming: streaming },
      });
      const base = {
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-goal-marker"),
        itemId: asItemId("item-goal-marker"),
      };
      deltas.forEach((delta, index) =>
        harness.emit({
          ...base,
          type: "content.delta",
          eventId: asEventId(`evt-goal-marker-delta-${index}`),
          payload: { streamKind: "assistant_text", delta },
        }),
      );
      harness.emit({
        ...base,
        type: "item.completed",
        eventId: asEventId("evt-goal-marker-completed"),
        payload: {
          itemType: "assistant_message",
          status: "completed",
          detail: full ?? deltas.join(""),
        },
      });

      const isReply = (message: ProviderRuntimeTestMessage) =>
        message.id === "assistant:item-goal-marker";
      const thread = await waitForThread(harness.readModel, (entry) =>
        entry.messages.some((message) => isReply(message) && !message.streaming),
      );
      expect(thread.messages.find(isReply)?.text.trimEnd()).toBe(text);
    }
  });

  it("sends a reply's first words at once and batches the rapid deltas after them", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-streaming-batch"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-batch"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-streaming-batch",
    );

    for (const [index, delta] of ["hello", " ", "batched"].entries()) {
      harness.emit({
        type: "content.delta",
        eventId: asEventId(`evt-message-delta-streaming-batch-${index}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-streaming-batch"),
        itemId: asItemId("item-streaming-batch"),
        payload: {
          streamKind: "assistant_text",
          delta,
        },
      });
    }

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-batch" &&
          message.streaming &&
          message.text === "hello batched",
      ),
    );

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const assistantEvents = events.filter(
      (event): event is Extract<(typeof events)[number], { type: "thread.message-sent" }> =>
        event.type === "thread.message-sent" &&
        event.payload.messageId === "assistant:item-streaming-batch",
    );
    expect(assistantEvents.map((event) => event.payload.text)).toEqual(["hello", " batched"]);
    expect(assistantEvents.every((event) => event.payload.streaming)).toBe(true);
  });

  it("does not rush out a reply's opening markdown ahead of its first word", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-streaming-opening-markup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-opening-markup"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-streaming-opening-markup",
    );

    for (const [index, delta] of ["**", "Done", "**", " now"].entries()) {
      harness.emit({
        type: "content.delta",
        eventId: asEventId(`evt-message-delta-streaming-opening-markup-${index}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-streaming-opening-markup"),
        itemId: asItemId("item-streaming-opening-markup"),
        payload: {
          streamKind: "assistant_text",
          delta,
        },
      });
    }

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-opening-markup" &&
          message.text === "**Done** now",
      ),
    );

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const sentTexts = events
      .filter(
        (event): event is Extract<(typeof events)[number], { type: "thread.message-sent" }> =>
          event.type === "thread.message-sent" &&
          event.payload.messageId === "assistant:item-streaming-opening-markup",
      )
      .map((event) => event.payload.text);
    // The first event carries the formatted word, never the bare `**`.
    expect(sentTexts[0]).toBe("**Done**");
  });

  it("holds incomplete inline code markdown while streaming assistant deltas", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-streaming-markdown-batch"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-markdown-batch"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-streaming-markdown-batch",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-markdown-batch-prefix"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-markdown-batch"),
      itemId: asItemId("item-streaming-markdown-batch"),
      payload: {
        streamKind: "assistant_text",
        delta: "Use ",
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-markdown-batch" &&
          message.streaming &&
          message.text === "Use ",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-markdown-batch-open"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-markdown-batch"),
      itemId: asItemId("item-streaming-markdown-batch"),
      payload: {
        streamKind: "assistant_text",
        delta: "`80",
      },
    });
    await Effect.runPromise(Effect.sleep("200 millis"));
    await harness.drain();

    const partialSnapshot = await harness.readModel();
    const partialThread = partialSnapshot.threads.find(
      (entry) => entry.id === asThreadId("thread-1"),
    );
    const partialMessage = partialThread?.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-streaming-markdown-batch",
    );
    expect(partialMessage?.text).toBe("Use ");

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-markdown-batch-close"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-markdown-batch"),
      itemId: asItemId("item-streaming-markdown-batch"),
      payload: {
        streamKind: "assistant_text",
        delta: "ms` chunks.",
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-streaming-markdown-batch" &&
          message.streaming &&
          message.text === "Use `80ms` chunks.",
      ),
    );

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const assistantEvents = events.filter(
      (event): event is Extract<(typeof events)[number], { type: "thread.message-sent" }> =>
        event.type === "thread.message-sent" &&
        event.payload.messageId === "assistant:item-streaming-markdown-batch",
    );
    expect(assistantEvents.map((event) => event.payload.text)).toEqual(["Use ", "`80ms` chunks."]);
  });

  it("holds incomplete emphasis and link markdown while streaming assistant deltas", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";
    const messageId = "assistant:item-streaming-inline-markdown-batch";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-streaming-inline-markdown-batch"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-inline-markdown-batch"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-streaming-inline-markdown-batch",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-inline-markdown-batch-prefix"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-inline-markdown-batch"),
      itemId: asItemId("item-streaming-inline-markdown-batch"),
      payload: {
        streamKind: "assistant_text",
        delta: "Styled ",
      },
    });
    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === messageId && message.streaming && message.text === "Styled ",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-inline-markdown-batch-bold-open"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-inline-markdown-batch"),
      itemId: asItemId("item-streaming-inline-markdown-batch"),
      payload: {
        streamKind: "assistant_text",
        delta: "**bo",
      },
    });
    await Effect.runPromise(Effect.sleep("200 millis"));
    await harness.drain();

    let snapshot = await harness.readModel();
    let thread = snapshot.threads.find((entry) => entry.id === asThreadId("thread-1"));
    let message = thread?.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === messageId,
    );
    expect(message?.text).toBe("Styled ");

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-inline-markdown-batch-bold-close"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-inline-markdown-batch"),
      itemId: asItemId("item-streaming-inline-markdown-batch"),
      payload: {
        streamKind: "assistant_text",
        delta: "ld** and ",
      },
    });
    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (candidate: ProviderRuntimeTestMessage) =>
          candidate.id === messageId && candidate.text === "Styled **bold** and ",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-inline-markdown-batch-italic-open"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-inline-markdown-batch"),
      itemId: asItemId("item-streaming-inline-markdown-batch"),
      payload: {
        streamKind: "assistant_text",
        delta: "*it",
      },
    });
    await Effect.runPromise(Effect.sleep("200 millis"));
    await harness.drain();

    snapshot = await harness.readModel();
    thread = snapshot.threads.find((entry) => entry.id === asThreadId("thread-1"));
    message = thread?.messages.find((entry: ProviderRuntimeTestMessage) => entry.id === messageId);
    expect(message?.text).toBe("Styled **bold** and ");

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-inline-markdown-batch-italic-close"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-inline-markdown-batch"),
      itemId: asItemId("item-streaming-inline-markdown-batch"),
      payload: {
        streamKind: "assistant_text",
        delta: "alic* with ",
      },
    });
    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (candidate: ProviderRuntimeTestMessage) =>
          candidate.id === messageId && candidate.text === "Styled **bold** and *italic* with ",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-inline-markdown-batch-link-open"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-inline-markdown-batch"),
      itemId: asItemId("item-streaming-inline-markdown-batch"),
      payload: {
        streamKind: "assistant_text",
        delta: "[ProviderRuntimeIngestion.ts",
      },
    });
    await Effect.runPromise(Effect.sleep("200 millis"));
    await harness.drain();

    snapshot = await harness.readModel();
    thread = snapshot.threads.find((entry) => entry.id === asThreadId("thread-1"));
    message = thread?.messages.find((entry: ProviderRuntimeTestMessage) => entry.id === messageId);
    expect(message?.text).toBe("Styled **bold** and *italic* with ");

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-inline-markdown-batch-link-close"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-inline-markdown-batch"),
      itemId: asItemId("item-streaming-inline-markdown-batch"),
      payload: {
        streamKind: "assistant_text",
        delta: "](file:///C:/repo/ProviderRuntimeIngestion.ts).",
      },
    });

    const finalText =
      "Styled **bold** and *italic* with [ProviderRuntimeIngestion.ts](file:///C:/repo/ProviderRuntimeIngestion.ts).";
    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (candidate: ProviderRuntimeTestMessage) =>
          candidate.id === messageId && candidate.streaming && candidate.text === finalText,
      ),
    );

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const assistantEvents = events.filter(
      (event): event is Extract<(typeof events)[number], { type: "thread.message-sent" }> =>
        event.type === "thread.message-sent" && event.payload.messageId === messageId,
    );
    expect(assistantEvents.map((event) => event.payload.text)).toEqual([
      "Styled ",
      "**bold** and ",
      "*italic* with ",
      "[ProviderRuntimeIngestion.ts](file:///C:/repo/ProviderRuntimeIngestion.ts).",
    ]);
  });

  it("keeps streaming after emphasis that closes against punctuation", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";
    const messageId = "assistant:item-streaming-punctuation-emphasis";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-streaming-punctuation-emphasis"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-punctuation-emphasis"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-streaming-punctuation-emphasis",
    );

    // The closing ** is preceded by a period, not an alphanumeric. It must
    // still count as a closer — otherwise every delta after it stays held
    // until the message completes and the tail arrives as one burst.
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-punctuation-emphasis-bold"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-punctuation-emphasis"),
      itemId: asItemId("item-streaming-punctuation-emphasis"),
      payload: {
        streamKind: "assistant_text",
        delta: "Logged **1.89 hours tonight.** ",
      },
    });
    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (candidate: ProviderRuntimeTestMessage) =>
          candidate.id === messageId &&
          candidate.streaming &&
          candidate.text === "Logged **1.89 hours tonight.** ",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-punctuation-emphasis-tail"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-punctuation-emphasis"),
      itemId: asItemId("item-streaming-punctuation-emphasis"),
      payload: {
        streamKind: "assistant_text",
        delta: "The tail keeps streaming.",
      },
    });
    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (candidate: ProviderRuntimeTestMessage) =>
          candidate.id === messageId &&
          candidate.streaming &&
          candidate.text === "Logged **1.89 hours tonight.** The tail keeps streaming.",
      ),
    );
  });

  it("holds incomplete table markdown while streaming assistant deltas", async () => {
    const harness = await createHarness({ serverSettings: { enableAssistantStreaming: true } });
    const now = "2026-01-01T00:00:00.000Z";
    const messageId = "assistant:item-streaming-table-markdown-batch";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-streaming-table-markdown-batch"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-table-markdown-batch"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-streaming-table-markdown-batch",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-table-markdown-batch-prefix"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-table-markdown-batch"),
      itemId: asItemId("item-streaming-table-markdown-batch"),
      payload: {
        streamKind: "assistant_text",
        delta: "A table:\n\n",
      },
    });
    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === messageId && message.streaming && message.text === "A table:\n\n",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-table-markdown-batch-header"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-table-markdown-batch"),
      itemId: asItemId("item-streaming-table-markdown-batch"),
      payload: {
        streamKind: "assistant_text",
        delta: "| Area | Reference | Purpose |\n",
      },
    });
    await Effect.runPromise(Effect.sleep("200 millis"));
    await harness.drain();

    let snapshot = await harness.readModel();
    let thread = snapshot.threads.find((entry) => entry.id === asThreadId("thread-1"));
    let message = thread?.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === messageId,
    );
    expect(message?.text).toBe("A table:\n\n");

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-table-markdown-batch-separator"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-table-markdown-batch"),
      itemId: asItemId("item-streaming-table-markdown-batch"),
      payload: {
        streamKind: "assistant_text",
        delta: "| --- | --- | --- |\n",
      },
    });
    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (candidate: ProviderRuntimeTestMessage) =>
          candidate.id === messageId &&
          candidate.text === "A table:\n\n| Area | Reference | Purpose |\n| --- | --- | --- |\n",
      ),
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-table-markdown-batch-row-open"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-table-markdown-batch"),
      itemId: asItemId("item-streaming-table-markdown-batch"),
      payload: {
        streamKind: "assistant_text",
        delta: "| Flush interval | `50ms` | Smoother",
      },
    });
    await Effect.runPromise(Effect.sleep("200 millis"));
    await harness.drain();

    snapshot = await harness.readModel();
    thread = snapshot.threads.find((entry) => entry.id === asThreadId("thread-1"));
    message = thread?.messages.find((entry: ProviderRuntimeTestMessage) => entry.id === messageId);
    expect(message?.text).toBe("A table:\n\n| Area | Reference | Purpose |\n| --- | --- | --- |\n");

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-streaming-table-markdown-batch-row-close"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-streaming-table-markdown-batch"),
      itemId: asItemId("item-streaming-table-markdown-batch"),
      payload: {
        streamKind: "assistant_text",
        delta: " text |\n",
      },
    });

    const finalText =
      "A table:\n\n| Area | Reference | Purpose |\n| --- | --- | --- |\n| Flush interval | `50ms` | Smoother text |\n";
    await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (candidate: ProviderRuntimeTestMessage) =>
          candidate.id === messageId && candidate.streaming && candidate.text === finalText,
      ),
    );

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const assistantEvents = events.filter(
      (event): event is Extract<(typeof events)[number], { type: "thread.message-sent" }> =>
        event.type === "thread.message-sent" && event.payload.messageId === messageId,
    );
    expect(assistantEvents.map((event) => event.payload.text)).toEqual([
      "A table:\n\n",
      "| Area | Reference | Purpose |\n| --- | --- | --- |\n",
      "| Flush interval | `50ms` | Smoother text |\n",
    ]);
  });

  it("spills oversized buffered deltas and still finalizes full assistant text", async () => {
    const harness = await createHarness({
      serverSettings: { enableAssistantStreaming: false },
    });
    const now = "2026-01-01T00:00:00.000Z";
    const oversizedText = "x".repeat(40_000);

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-buffer-spill"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffer-spill"),
    });
    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-buffer-spill",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-buffer-spill"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffer-spill"),
      itemId: asItemId("item-buffer-spill"),
      payload: {
        streamKind: "assistant_text",
        delta: oversizedText,
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-buffer-spill"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-buffer-spill"),
      itemId: asItemId("item-buffer-spill"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-buffer-spill" && !message.streaming,
      ),
    );
    const message = thread.messages.find(
      (entry: ProviderRuntimeTestMessage) => entry.id === "assistant:item-buffer-spill",
    );
    expect(message?.text.length).toBe(oversizedText.length);
    expect(message?.text).toBe(oversizedText);
    expect(message?.streaming).toBe(false);
  });

  it("does not duplicate assistant completion when item.completed is followed by turn.completed", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-turn-started-for-complete-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "running" &&
        thread.session?.activeTurnId === "turn-complete-dedup",
    );

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-message-delta-for-complete-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
      itemId: asItemId("item-complete-dedup"),
      payload: {
        streamKind: "assistant_text",
        delta: "done",
      },
    });
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-message-completed-for-complete-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
      itemId: asItemId("item-complete-dedup"),
      payload: {
        itemType: "assistant_message",
        status: "completed",
      },
    });
    const afterItemCompletion = await waitForThread(harness.readModel, (thread) =>
      thread.messages.some(
        (message: ProviderRuntimeTestMessage) =>
          message.id === "assistant:item-complete-dedup" && !message.streaming,
      ),
    );
    expect(afterItemCompletion.session?.activeTurnId).toBe("turn-complete-dedup");
    expect(afterItemCompletion.latestTurn).toMatchObject({
      turnId: "turn-complete-dedup",
      state: "running",
      completedAt: null,
    });

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-turn-completed-for-complete-dedup"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-complete-dedup"),
      payload: {
        state: "completed",
      },
    });

    await waitForThread(
      harness.readModel,
      (thread) =>
        thread.session?.status === "ready" &&
        thread.session?.activeTurnId === null &&
        thread.messages.some(
          (message: ProviderRuntimeTestMessage) =>
            message.id === "assistant:item-complete-dedup" && !message.streaming,
        ),
    );

    const events = await Effect.runPromise(
      Stream.runCollect(harness.engine.readEvents(0)).pipe(
        Effect.map((chunk) => Array.from(chunk)),
      ),
    );
    const completionEvents = events.filter((event) => {
      if (event.type !== "thread.message-sent") {
        return false;
      }
      return (
        event.payload.messageId === "assistant:item-complete-dedup" &&
        event.payload.streaming === false
      );
    });
    expect(completionEvents).toHaveLength(1);
    const completionEvent = completionEvents[0];
    expect(completionEvent?.type).toBe("thread.message-sent");
    if (completionEvent?.type !== "thread.message-sent") {
      throw new Error("Expected one assistant message completion event");
    }
    expect(completionEvent.payload.completesTurn).toBe(false);
  });

  it("maps canonical request events into approval activities with requestKind", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "request.opened",
      eventId: asEventId("evt-request-opened"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      requestId: ApprovalRequestId.make("req-open"),
      payload: {
        requestType: "command_execution_approval",
        detail: "pwd",
      },
    });

    harness.emit({
      type: "request.resolved",
      eventId: asEventId("evt-request-resolved"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      requestId: ApprovalRequestId.make("req-open"),
      payload: {
        requestType: "command_execution_approval",
        decision: "accept",
      },
    });

    await waitForThread(
      harness.readModel,
      (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "approval.requested",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "approval.resolved",
        ),
    );

    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread).toBeDefined();

    const requested = thread?.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-request-opened",
    );
    const requestedPayload =
      requested?.payload && typeof requested.payload === "object"
        ? (requested.payload as Record<string, unknown>)
        : undefined;
    expect(requestedPayload?.requestKind).toBe("command");
    expect(requestedPayload?.requestType).toBe("command_execution_approval");

    const resolved = thread?.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-request-resolved",
    );
    const resolvedPayload =
      resolved?.payload && typeof resolved.payload === "object"
        ? (resolved.payload as Record<string, unknown>)
        : undefined;
    expect(resolvedPayload?.requestKind).toBe("command");
    expect(resolvedPayload?.requestType).toBe("command_execution_approval");
  });

  it("maps runtime.error into errored session state, keeping the conversation", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-before-runtime-error"),
        threadId: asThreadId("thread-1"),
        session: {
          threadId: asThreadId("thread-1"),
          status: "running",
          providerName: ProviderDriverKind.make("codex"),
          providerThreadId: "codex-conversation",
          runtimeMode: "approval-required",
          checkoutCwd: "/repo/worktree",
          activeTurnId: asTurnId("turn-3"),
          updatedAt: now,
          lastError: null,
        },
        createdAt: now,
      }),
    );

    harness.emit({
      type: "runtime.error",
      eventId: asEventId("evt-runtime-error"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-3"),
      payload: {
        message: "runtime exploded",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === "turn-3" &&
        entry.session?.lastError === "runtime exploded",
    );
    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("runtime exploded");
    // A fork or resume after the error still finds the conversation.
    expect(thread.session?.providerThreadId).toBe("codex-conversation");
    expect(thread.session?.checkoutCwd).toBe("/repo/worktree");
  });

  it("records runtime.error activities from the typed payload message", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "runtime.error",
      eventId: asEventId("evt-runtime-error-activity"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-runtime-error-activity"),
      payload: {
        message: "runtime activity exploded",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "evt-runtime-error-activity"),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-runtime-error-activity",
    );
    const activityPayload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;

    expect(activity?.kind).toBe("runtime.error");
    expect(activityPayload?.message).toBe("runtime activity exploded");
  });

  it("labels authentication runtime errors distinctly", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "runtime.error",
      eventId: asEventId("evt-runtime-auth-error"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-runtime-auth-error"),
      payload: {
        message: "Failed to authenticate.",
        class: "authentication_error",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.id === "evt-runtime-auth-error"),
    );
    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.id === "evt-runtime-auth-error",
    );
    const activityPayload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;

    expect(activity?.summary).toBe("Authentication required");
    expect(activityPayload?.class).toBe("authentication_error");
    expect(activityPayload?.provider).toBe("claudeAgent");
  });

  it("keeps the session running when a runtime.warning arrives during an active turn", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-warning-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-warning"),
      payload: {},
    });

    harness.emit({
      type: "runtime.warning",
      eventId: asEventId("evt-warning-runtime"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-warning"),
      payload: {
        message: "Reconnecting... 2/5",
        detail: {
          willRetry: true,
        },
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "running" &&
        entry.session?.activeTurnId === "turn-warning" &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) =>
            activity.id === "evt-warning-runtime" && activity.kind === "runtime.warning",
        ),
    );
    expect(thread.session?.status).toBe("running");
    expect(thread.session?.activeTurnId).toBe("turn-warning");
    expect(thread.session?.lastError).toBeNull();
  });

  it("maps session/thread lifecycle and item.started into session/activity projections", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "session.started",
      eventId: asEventId("evt-session-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      message: "session started",
    });
    harness.emit({
      type: "thread.started",
      eventId: asEventId("evt-thread-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
    });
    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-tool-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-9"),
      itemId: asItemId("item-tool-started"),
      payload: {
        itemType: "command_execution",
        status: "in_progress",
        title: "Read file",
        detail: "/tmp/file.ts",
        data: { item: { command: "Get-Content /tmp/file.ts" } },
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "ready" &&
        entry.session?.activeTurnId === null &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.started",
        ),
    );

    expect(thread.session?.status).toBe("ready");
    expect(
      thread.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.started",
      ),
    ).toBe(true);
    const toolStartedActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.started",
    );
    const toolStartedPayload =
      toolStartedActivity?.payload && typeof toolStartedActivity.payload === "object"
        ? (toolStartedActivity.payload as Record<string, unknown>)
        : undefined;
    expect(toolStartedPayload?.toolCallId).toBe("item-tool-started");
    expect(toolStartedPayload?.title).toBe("Read file");
    expect(toolStartedPayload?.data).toEqual({ item: { command: "Get-Content /tmp/file.ts" } });
  });

  it("consumes P1 runtime events into thread metadata, diff checkpoints, and activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "thread.metadata.updated",
      eventId: asEventId("evt-thread-metadata-updated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        name: "Renamed by provider",
        metadata: { source: "provider" },
      },
    });

    harness.emit({
      type: "turn.plan.updated",
      eventId: asEventId("evt-turn-plan-updated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      payload: {
        explanation: "Working through the plan",
        plan: [
          { step: "Inspect files", status: "completed" },
          { step: "Apply patch", status: "in_progress" },
        ],
      },
    });

    harness.emit({
      type: "item.updated",
      eventId: asEventId("evt-item-updated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      itemId: asItemId("item-p1-tool"),
      payload: {
        itemType: "command_execution",
        status: "in_progress",
        title: "Run tests",
        detail: "bun test",
        data: { pid: 123 },
      },
    });

    harness.emit({
      type: "runtime.warning",
      eventId: asEventId("evt-runtime-warning"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      payload: {
        message: "Provider got slow",
        detail: { latencyMs: 1500 },
      },
    });

    harness.emit({
      type: "turn.diff.updated",
      eventId: asEventId("evt-turn-diff-updated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-p1"),
      itemId: asItemId("item-p1-assistant"),
      payload: {
        unifiedDiff:
          "diff --git a/file.txt b/file.txt\nindex e69de29..ce01362 100644\n--- a/file.txt\n+++ b/file.txt\n@@ -0,0 +1 @@\n+hello\n",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.title === "Renamed by provider" &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "turn.plan.updated",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.updated",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "runtime.warning",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) =>
            activity.kind === "tool.completed" && activity.summary === "Changed files",
        ) &&
        entry.checkpoints.some(
          (checkpoint: ProviderRuntimeTestCheckpoint) => checkpoint.turnId === "turn-p1",
        ),
    );

    expect(thread.title).toBe("Renamed by provider");

    const planActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-turn-plan-updated",
    );
    const planPayload =
      planActivity?.payload && typeof planActivity.payload === "object"
        ? (planActivity.payload as Record<string, unknown>)
        : undefined;
    expect(planActivity?.kind).toBe("turn.plan.updated");
    expect(Array.isArray(planPayload?.plan)).toBe(true);

    const toolUpdate = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-item-updated",
    );
    const toolUpdatePayload =
      toolUpdate?.payload && typeof toolUpdate.payload === "object"
        ? (toolUpdate.payload as Record<string, unknown>)
        : undefined;
    expect(toolUpdate?.kind).toBe("tool.updated");
    expect(toolUpdatePayload?.itemType).toBe("command_execution");
    expect(toolUpdatePayload?.status).toBe("in_progress");

    const warning = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-runtime-warning",
    );
    const warningPayload =
      warning?.payload && typeof warning.payload === "object"
        ? (warning.payload as Record<string, unknown>)
        : undefined;
    expect(warning?.kind).toBe("runtime.warning");
    expect(warningPayload?.message).toBe("Provider got slow");

    const checkpoint = thread.checkpoints.find(
      (entry: ProviderRuntimeTestCheckpoint) => entry.turnId === "turn-p1",
    );
    expect(checkpoint?.status).toBe("missing");
    expect(checkpoint?.assistantMessageId).toBe("assistant:item-p1-assistant");
    expect(checkpoint?.checkpointRef).toBe("provider-diff:evt-turn-diff-updated");
    expect(checkpoint?.files).toEqual([
      {
        path: "file.txt",
        kind: "modified",
        additions: 1,
        deletions: 0,
      },
    ]);

    const fileActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) =>
        activity.kind === "tool.completed" && activity.summary === "Changed files",
    );
    const fileActivityPayload =
      fileActivity?.payload && typeof fileActivity.payload === "object"
        ? (fileActivity.payload as { itemType?: string; data?: { files?: unknown[] } })
        : undefined;
    expect(fileActivity?.id).toBe("checkpoint-files:thread-1:turn-p1:1");
    expect(fileActivityPayload?.itemType).toBe("file_change");
    expect(fileActivityPayload?.data?.files).toEqual(checkpoint?.files);
  });

  it("refreshes the active turn's summary from later cumulative diffs and ignores late ones", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-cumulative-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-cumulative"),
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.activeTurnId === "turn-cumulative",
    );

    harness.emit({
      type: "turn.diff.updated",
      eventId: asEventId("evt-cumulative-diff-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-cumulative"),
      payload: {
        unifiedDiff:
          "diff --git a/file.txt b/file.txt\nindex e69de29..ce01362 100644\n--- a/file.txt\n+++ b/file.txt\n@@ -0,0 +1 @@\n+hello\n",
      },
    });
    const afterFirst = await waitForThread(harness.readModel, (thread) =>
      thread.checkpoints.some(
        (entry: ProviderRuntimeTestCheckpoint) => entry.turnId === "turn-cumulative",
      ),
    );
    const placeholder = afterFirst.checkpoints.find(
      (entry: ProviderRuntimeTestCheckpoint) => entry.turnId === "turn-cumulative",
    );
    expect(afterFirst.session?.status).toBe("running");
    expect(afterFirst.session?.activeTurnId).toBe("turn-cumulative");
    expect(afterFirst.latestTurn).toMatchObject({
      turnId: "turn-cumulative",
      state: "running",
      completedAt: null,
    });
    expect(placeholder?.files).toEqual([
      { path: "file.txt", kind: "modified", additions: 1, deletions: 0 },
    ]);

    harness.emit({
      type: "turn.diff.updated",
      eventId: asEventId("evt-cumulative-diff-2"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:05.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-cumulative"),
      payload: {
        unifiedDiff: [
          "diff --git a/file.txt b/file.txt\nindex e69de29..ce01362 100644\n--- a/file.txt\n+++ b/file.txt\n@@ -0,0 +1,2 @@\n+hello\n+world\n",
          "diff --git a/second.txt b/second.txt\nindex e69de29..ce01362 100644\n--- a/second.txt\n+++ b/second.txt\n@@ -0,0 +1 @@\n+more\n",
        ].join(""),
      },
    });
    const afterSecond = await waitForThread(harness.readModel, (thread) =>
      thread.checkpoints.some(
        (entry: ProviderRuntimeTestCheckpoint) =>
          entry.turnId === "turn-cumulative" && entry.files.length === 2,
      ),
    );
    const refreshed = afterSecond.checkpoints.find(
      (entry: ProviderRuntimeTestCheckpoint) => entry.turnId === "turn-cumulative",
    );
    expect(refreshed?.files).toEqual([
      { path: "file.txt", kind: "modified", additions: 2, deletions: 0 },
      { path: "second.txt", kind: "modified", additions: 1, deletions: 0 },
    ]);
    // The refresh patches files only; the placeholder's identity is untouched.
    expect(refreshed?.checkpointRef).toBe("provider-diff:evt-cumulative-diff-1");
    expect(refreshed?.checkpointTurnCount).toBe(placeholder?.checkpointTurnCount);

    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-cumulative-turn-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:06.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-cumulative"),
      status: "completed",
    });
    await waitForThread(harness.readModel, (thread) => thread.session?.activeTurnId === null);

    // A notification that arrives after the turn settled must not clobber the
    // now-authoritative summary.
    harness.emit({
      type: "turn.diff.updated",
      eventId: asEventId("evt-cumulative-diff-late"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:07.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-cumulative"),
      payload: {
        unifiedDiff:
          "diff --git a/late.txt b/late.txt\nindex e69de29..ce01362 100644\n--- a/late.txt\n+++ b/late.txt\n@@ -0,0 +1 @@\n+late\n",
      },
    });
    await harness.drain();
    const final = await harness.readModel();
    const finalCheckpoint = final.threads
      .find((entry) => entry.id === ThreadId.make("thread-1"))
      ?.checkpoints.find(
        (entry: ProviderRuntimeTestCheckpoint) => entry.turnId === "turn-cumulative",
      );
    expect(finalCheckpoint?.files).toEqual(refreshed?.files);
  });

  it("builds claude turn summaries from accumulated per-tool file-change evidence", async () => {
    const harness = await createHarness();
    const seededAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-seed-claude-evidence"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "approval-required",
          activeTurnId: null,
          updatedAt: seededAt,
          lastError: null,
        },
        createdAt: seededAt,
      }),
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-claude-evidence-turn-started"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: seededAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-claude-files"),
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.activeTurnId === "turn-claude-files",
    );

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-claude-edit-1"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-claude-files"),
      itemId: asItemId("item-claude-edit-1"),
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "Edit a.ts",
        data: {
          toolName: "Edit",
          changes: [{ path: "src/a.ts", kind: "update", additions: 3, deletions: 1 }],
        },
      },
    });
    const afterFirst = await waitForThread(harness.readModel, (thread) =>
      thread.checkpoints.some(
        (entry: ProviderRuntimeTestCheckpoint) => entry.turnId === "turn-claude-files",
      ),
    );
    expect(
      afterFirst.checkpoints.find(
        (entry: ProviderRuntimeTestCheckpoint) => entry.turnId === "turn-claude-files",
      )?.files,
    ).toEqual([{ path: "src/a.ts", kind: "modified", additions: 3, deletions: 1 }]);

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-claude-edit-2"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-claude-files"),
      itemId: asItemId("item-claude-edit-2"),
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "Write b.ts",
        data: {
          toolName: "Write",
          changes: [
            { path: "src/a.ts", kind: "update", additions: 2, deletions: 0 },
            { path: "src/b.ts", kind: "add", additions: 5, deletions: 0 },
          ],
        },
      },
    });
    const afterSecond = await waitForThread(harness.readModel, (thread) =>
      thread.checkpoints.some(
        (entry: ProviderRuntimeTestCheckpoint) =>
          entry.turnId === "turn-claude-files" && entry.files.length === 2,
      ),
    );
    expect(
      afterSecond.checkpoints.find(
        (entry: ProviderRuntimeTestCheckpoint) => entry.turnId === "turn-claude-files",
      )?.files,
    ).toEqual([
      { path: "src/a.ts", kind: "modified", additions: 5, deletions: 1 },
      { path: "src/b.ts", kind: "add", additions: 5, deletions: 0 },
    ]);
  });

  it("unions a codex child agent's edits with the parent's cumulative turn diff", async () => {
    const harness = await createHarness();
    const seededAt = "2026-01-01T00:00:00.000Z";
    const childRefs = {
      providerThreadId: "child-provider-thread",
      providerTurnId: "child-turn-1",
    };

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-seed-child-evidence"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          providerThreadId: "parent-provider-thread",
          updatedAt: seededAt,
          lastError: null,
        },
        createdAt: seededAt,
      }),
    );

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-child-evidence-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: seededAt,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-child-files"),
    });
    await waitForThread(
      harness.readModel,
      (thread) => thread.session?.activeTurnId === "turn-child-files",
    );

    // The child's edit lands first: with no cumulative diff yet, it is the
    // only evidence the turn has.
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-child-file-change-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-child-files"),
      itemId: asItemId("child-file-change-1"),
      providerRefs: { ...childRefs, providerItemId: asItemId("child-file-change-1") },
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "File change",
        data: {
          item: {
            type: "fileChange",
            changes: [
              {
                path: "src/child.ts",
                kind: { type: "update" },
                diff: "--- a/src/child.ts\n+++ b/src/child.ts\n@@ -1 +1,2 @@\n-old\n+new\n+extra\n",
              },
            ],
          },
        },
      },
    });
    const afterChild = await waitForThread(harness.readModel, (thread) =>
      thread.checkpoints.some(
        (entry: ProviderRuntimeTestCheckpoint) => entry.turnId === "turn-child-files",
      ),
    );
    expect(
      afterChild.checkpoints.find(
        (entry: ProviderRuntimeTestCheckpoint) => entry.turnId === "turn-child-files",
      )?.files,
    ).toEqual([{ path: "src/child.ts", kind: "modified", additions: 2, deletions: 1 }]);

    // The parent's cumulative diff has only caught up with its own edit. The
    // child's stays until git sees it.
    harness.emit({
      type: "turn.diff.updated",
      eventId: asEventId("evt-child-evidence-wholesale"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-child-files"),
      payload: {
        unifiedDiff:
          "diff --git a/src/parent.ts b/src/parent.ts\nindex e69de29..ce01362 100644\n--- a/src/parent.ts\n+++ b/src/parent.ts\n@@ -0,0 +1 @@\n+parent\n",
      },
    });
    const afterUnion = await waitForThread(harness.readModel, (thread) =>
      thread.checkpoints.some(
        (entry: ProviderRuntimeTestCheckpoint) =>
          entry.turnId === "turn-child-files" && entry.files.length === 2,
      ),
    );
    expect(
      afterUnion.checkpoints.find(
        (entry: ProviderRuntimeTestCheckpoint) => entry.turnId === "turn-child-files",
      )?.files,
    ).toEqual([
      { path: "src/child.ts", kind: "modified", additions: 2, deletions: 1 },
      { path: "src/parent.ts", kind: "modified", additions: 1, deletions: 0 },
    ]);

    // Once git covers a path, the cumulative diff is the truth for it: a
    // child item naming the same file must not add its lines on top.
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-child-file-change-2"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:03.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-child-files"),
      itemId: asItemId("child-file-change-2"),
      providerRefs: { ...childRefs, providerItemId: asItemId("child-file-change-2") },
      payload: {
        itemType: "file_change",
        status: "completed",
        title: "File change",
        data: {
          item: {
            type: "fileChange",
            changes: [
              {
                path: "src/parent.ts",
                kind: { type: "update" },
                diff: "--- a/src/parent.ts\n+++ b/src/parent.ts\n@@ -0,0 +1,9 @@\n+a\n+b\n+c\n+d\n+e\n+f\n+g\n+h\n+i\n",
              },
            ],
          },
        },
      },
    });
    await harness.drain();
    const final = await harness.readModel();
    expect(
      final.threads
        .find((entry) => entry.id === ThreadId.make("thread-1"))
        ?.checkpoints.find(
          (entry: ProviderRuntimeTestCheckpoint) => entry.turnId === "turn-child-files",
        )?.files,
    ).toEqual([
      { path: "src/child.ts", kind: "modified", additions: 2, deletions: 1 },
      { path: "src/parent.ts", kind: "modified", additions: 1, deletions: 0 },
    ]);
  });

  it("says which room agent reported a context window", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
    const dispatch = (command: Parameters<typeof harness.engine.dispatch>[0]) =>
      Effect.runPromise(harness.engine.dispatch(command));
    await dispatch({
      type: "thread.participant.add",
      commandId: CommandId.make("cmd-usage-add-astra"),
      threadId,
      participant: {
        id: astraId,
        handle: "GPT-6 Astra",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
      },
      createdAt: now,
    });
    await dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-usage-astra-working"),
      threadId,
      session: {
        threadId,
        status: "running",
        providerName: "codex",
        runtimeMode: "approval-required",
        participantId: astraId,
        activeTurnId: asTurnId("turn-astra"),
        updatedAt: now,
        lastError: null,
      },
      createdAt: now,
    });
    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("evt-astra-token-usage"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId,
      turnId: asTurnId("turn-astra"),
      participantId: astraId,
      payload: { usage: { usedTokens: 4200, maxTokens: 258_000 } },
    } as never);

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
      ),
    );
    // Astra's own context, told apart from the thread's own agent's.
    expect(
      thread.activities.find(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
      ),
    ).toMatchObject({ participantId: astraId, payload: { usedTokens: 4200 } });
  });

  it("projects context window updates into normalized thread activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    const shell = vi.spyOn(harness.snapshotQuery, "getThreadShellById");
    onTestFinished(() => {
      shell.mockRestore();
    });

    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("evt-thread-token-usage-updated"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        usage: {
          usedTokens: 1075,
          totalProcessedTokens: 10_200,
          maxTokens: 128_000,
          inputTokens: 1000,
          cachedInputTokens: 500,
          outputTokens: 50,
          reasoningOutputTokens: 25,
          lastUsedTokens: 1075,
          lastInputTokens: 1000,
          lastCachedInputTokens: 500,
          lastOutputTokens: 50,
          lastReasoningOutputTokens: 25,
          compactsAutomatically: true,
        },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
      ),
    );
    expect(shell).toHaveBeenCalledWith(asThreadId("thread-1"), { includeDiffStat: false });

    const usageActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
    );
    expect(usageActivity).toBeDefined();
    expect(usageActivity?.payload).toMatchObject({
      usedTokens: 1075,
      totalProcessedTokens: 10_200,
      maxTokens: 128_000,
      inputTokens: 1000,
      cachedInputTokens: 500,
      outputTokens: 50,
      reasoningOutputTokens: 25,
      lastUsedTokens: 1075,
      compactsAutomatically: true,
    });
  });

  it("projects Codex camelCase token usage payloads into normalized thread activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("evt-thread-token-usage-updated-camel"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        usage: {
          usedTokens: 126,
          totalProcessedTokens: 11_839,
          maxTokens: 258_400,
          inputTokens: 120,
          cachedInputTokens: 0,
          outputTokens: 6,
          reasoningOutputTokens: 0,
          lastUsedTokens: 126,
          lastInputTokens: 120,
          lastCachedInputTokens: 0,
          lastOutputTokens: 6,
          lastReasoningOutputTokens: 0,
          compactsAutomatically: true,
        },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
      ),
    );

    const usageActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
    );
    expect(usageActivity?.payload).toMatchObject({
      usedTokens: 126,
      totalProcessedTokens: 11_839,
      maxTokens: 258_400,
      inputTokens: 120,
      cachedInputTokens: 0,
      outputTokens: 6,
      reasoningOutputTokens: 0,
      lastUsedTokens: 126,
      lastInputTokens: 120,
      lastOutputTokens: 6,
      compactsAutomatically: true,
    });
  });

  it("projects Claude usage snapshots with context window into normalized thread activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "thread.token-usage.updated",
      eventId: asEventId("evt-thread-token-usage-updated-claude-window"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      payload: {
        usage: {
          usedTokens: 31_251,
          lastUsedTokens: 31_251,
          maxTokens: 200_000,
          toolUses: 25,
          durationMs: 43_567,
        },
      },
      raw: {
        source: "claude.sdk.message",
        method: "claude/result/success",
        payload: {},
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
      ),
    );

    const usageActivity = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.kind === "context-window.updated",
    );
    expect(usageActivity?.payload).toMatchObject({
      usedTokens: 31_251,
      lastUsedTokens: 31_251,
      maxTokens: 200_000,
      toolUses: 25,
      durationMs: 43_567,
    });
  });

  it("projects compacted thread state into context compaction activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-thread-compacted"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-1"),
      payload: {
        state: "compacted",
        detail: { source: "provider" },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "context-compaction",
      ),
    );

    const activity = thread.activities.find(
      (candidate: ProviderRuntimeTestActivity) => candidate.kind === "context-compaction",
    );
    expect(activity?.summary).toBe("Context compacted");
    expect(activity?.tone).toBe("info");
    expect((activity?.payload as Record<string, unknown> | undefined)?.status).toBe("completed");
  });

  it("projects provider compacting status into a running context compaction activity", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "session.state.changed",
      eventId: asEventId("evt-claude-compacting"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-1"),
      payload: {
        state: "waiting",
        reason: "status:compacting",
        detail: { status: "compacting" },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) =>
          activity.kind === "context-compaction" && activity.summary === "Compacting context...",
      ),
    );

    const activity = thread.activities.find(
      (candidate: ProviderRuntimeTestActivity) => candidate.kind === "context-compaction",
    );
    const payload = activity?.payload as Record<string, unknown> | undefined;
    expect(activity?.summary).toBe("Compacting context...");
    expect(activity?.tone).toBe("info");
    expect(payload?.status).toBe("inProgress");
    expect(payload?.state).toBe("waiting");
  });

  it("updates Codex context compaction item activity from running to compacted", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-context-compaction-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-1"),
      itemId: asItemId("item-context-compaction"),
      payload: {
        itemType: "context_compaction",
        status: "inProgress",
        title: "Context compaction",
        detail: "Summarizing earlier conversation",
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) =>
          activity.kind === "context-compaction" && activity.summary === "Compacting context...",
      ),
    );

    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-context-compaction-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-1"),
      itemId: asItemId("item-context-compaction"),
      payload: {
        itemType: "context_compaction",
        status: "completed",
        title: "Context compaction",
        detail: "Summarized earlier conversation",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) =>
          activity.kind === "context-compaction" && activity.summary === "Context compacted",
      ),
    );

    const activities = thread.activities.filter(
      (activity: ProviderRuntimeTestActivity) => activity.kind === "context-compaction",
    );
    expect(activities).toHaveLength(1);
    expect(activities[0]?.summary).toBe("Context compacted");
    expect((activities[0]?.payload as Record<string, unknown> | undefined)?.status).toBe(
      "completed",
    );

    harness.emit({
      type: "thread.state.changed",
      eventId: asEventId("evt-thread-compacted-after-context-item"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-1"),
      payload: {
        state: "compacted",
        detail: { source: "thread-event" },
      },
    });

    const updatedThread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity: ProviderRuntimeTestActivity) => {
        if (activity.kind !== "context-compaction") {
          return false;
        }
        const payload = activity.payload as Record<string, unknown> | undefined;
        return payload?.state === "compacted";
      }),
    );

    const updatedActivities = updatedThread.activities.filter(
      (activity: ProviderRuntimeTestActivity) => activity.kind === "context-compaction",
    );
    expect(updatedActivities).toHaveLength(1);
    expect((updatedActivities[0]?.payload as Record<string, unknown> | undefined)?.status).toBe(
      "completed",
    );
  });

  it("keeps multiple distinct compaction items in one turn and lets a non-slot room agent finish its compaction", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.participant.add",
        commandId: CommandId.make("cmd-room-add-astra-compaction"),
        threadId,
        participant: {
          id: astraId,
          handle: "astra",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
        },
        createdAt: now,
      }),
    );

    // Primary agent runs two distinct compactions in one turn.
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-compact-a1"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:01.000Z",
      threadId,
      turnId: asTurnId("turn-1"),
      itemId: asItemId("claude-compaction-1"),
      payload: {
        itemType: "context_compaction",
        status: "completed",
        data: { trigger: "auto", preTokens: 180_000, postTokens: 20_000 },
      },
    });
    harness.emit({
      type: "item.started",
      eventId: asEventId("evt-compact-a2-start"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:02.000Z",
      threadId,
      turnId: asTurnId("turn-1"),
      itemId: asItemId("claude-compaction-2"),
      payload: {
        itemType: "context_compaction",
        status: "inProgress",
        data: { trigger: "auto" },
      },
    });

    // Astra takes the active room slot before primary's second compaction finishes.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-room-astra-takes-slot"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          participantId: astraId,
          activeTurnId: asTurnId("turn-astra"),
          updatedAt: "2026-01-01T00:00:03.000Z",
          lastError: null,
        },
        createdAt: "2026-01-01T00:00:03.000Z",
      }),
    );

    // Primary's terminal compaction event still settles its activity without disturbing Astra's session.
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-compact-a2-done"),
      provider: ProviderDriverKind.make("claudeAgent"),
      createdAt: "2026-01-01T00:00:04.000Z",
      threadId,
      turnId: asTurnId("turn-1"),
      itemId: asItemId("claude-compaction-2"),
      payload: {
        itemType: "context_compaction",
        status: "completed",
        data: { trigger: "auto", preTokens: 190_000, postTokens: 15_000 },
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) => {
      const compactions = entry.activities.filter(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "context-compaction",
      );
      return (
        compactions.length === 2 &&
        compactions.every(
          (activity: ProviderRuntimeTestActivity) =>
            (activity.payload as Record<string, unknown> | undefined)?.status === "completed",
        )
      );
    });

    expect(thread.session?.participantId).toBe(astraId);
    expect(thread.session?.status).toBe("running");
  });

  it("projects Codex task lifecycle chunks into thread activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "task.started",
      eventId: asEventId("evt-task-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        taskId: "turn-task-1",
        taskType: "plan",
      },
    });

    harness.emit({
      type: "task.progress",
      eventId: asEventId("evt-task-progress"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        taskId: "turn-task-1",
        description: "Comparing the desktop rollout chunks to the app-server stream.",
        summary: "Code reviewer is validating the desktop rollout chunks.",
      },
    });

    harness.emit({
      type: "task.completed",
      eventId: asEventId("evt-task-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        taskId: "turn-task-1",
        status: "completed",
        summary: "<proposed_plan>\n# Plan title\n</proposed_plan>",
      },
    });
    harness.emit({
      type: "turn.proposed.completed",
      eventId: asEventId("evt-task-proposed-plan-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-task-1"),
      payload: {
        planMarkdown: "# Plan title",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "task.completed",
        ) &&
        entry.proposedPlans.some(
          (proposedPlan: ProviderRuntimeTestProposedPlan) =>
            proposedPlan.id === "plan:thread-1:turn:turn-task-1",
        ),
    );

    const started = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-task-started",
    );
    const progress = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-task-progress",
    );
    const completed = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-task-completed",
    );

    const progressPayload =
      progress?.payload && typeof progress.payload === "object"
        ? (progress.payload as Record<string, unknown>)
        : undefined;
    const completedPayload =
      completed?.payload && typeof completed.payload === "object"
        ? (completed.payload as Record<string, unknown>)
        : undefined;

    expect(started?.kind).toBe("task.started");
    expect(started?.summary).toBe("Plan task started");
    expect(progress?.kind).toBe("task.progress");
    expect(progressPayload?.detail).toBe("Code reviewer is validating the desktop rollout chunks.");
    expect(progressPayload?.summary).toBe(
      "Code reviewer is validating the desktop rollout chunks.",
    );
    expect(completed?.kind).toBe("task.completed");
    expect(completedPayload?.detail).toBe("<proposed_plan>\n# Plan title\n</proposed_plan>");
    expect(
      thread.proposedPlans.find(
        (entry: ProviderRuntimeTestProposedPlan) => entry.id === "plan:thread-1:turn:turn-task-1",
      )?.planMarkdown,
    ).toBe("# Plan title");
  });

  it("projects reasoning summary deltas into a stable thinking activity", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-reasoning-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reasoning"),
      itemId: asItemId("item-reasoning"),
      payload: {
        streamKind: "reasoning_summary_text",
        delta: "Inspecting ",
        summaryIndex: 0,
      },
    });

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-reasoning-2"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reasoning"),
      itemId: asItemId("item-reasoning"),
      payload: {
        streamKind: "reasoning_summary_text",
        delta: "the event pipeline ".repeat(8),
        summaryIndex: 0,
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) =>
          activity.kind === "thinking.progress" &&
          JSON.stringify(activity.payload).includes("Inspecting the event pipeline"),
      ),
    );

    const thinkingActivities = thread.activities.filter(
      (activity: ProviderRuntimeTestActivity) => activity.kind === "thinking.progress",
    );
    expect(thinkingActivities).toHaveLength(1);
    expect(thinkingActivities[0]?.tone).toBe("thinking");
  });

  it("keeps a reasoning item's start, streamed summary, and end on one thinking row", async () => {
    const harness = await createHarness();
    const base = {
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reasoning-lifecycle"),
      itemId: asItemId("reasoning-item-1"),
    };
    const thinkingRows = (thread: { activities: ReadonlyArray<ProviderRuntimeTestActivity> }) =>
      thread.activities.filter((activity) => activity.kind === "thinking.progress");
    const payloadOf = (activity: ProviderRuntimeTestActivity | undefined) =>
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;

    harness.emit({
      ...base,
      type: "item.started",
      eventId: asEventId("evt-reasoning-started"),
      payload: {
        itemType: "reasoning",
        status: "inProgress",
        title: "Reasoning",
        data: {
          item: {
            id: "reasoning-item-1",
            type: "reasoning",
            content: [],
            summary: [],
          },
        },
      },
    });
    const started = await waitForThread(harness.readModel, (entry) =>
      thinkingRows(entry).some((activity) => payloadOf(activity)?.status === "inProgress"),
    );
    expect(thinkingRows(started)[0]?.tone).toBe("thinking");
    expect(thinkingRows(started)[0]?.summary).toBe("Thinking");
    expect(payloadOf(thinkingRows(started)[0])?.redacted).toBe(true);

    harness.emit({
      ...base,
      type: "content.delta",
      eventId: asEventId("evt-reasoning-delta"),
      payload: {
        streamKind: "reasoning_summary_text",
        delta: "Checking the reconnect path. ".repeat(6),
        summaryIndex: 0,
      },
    });
    const streaming = await waitForThread(harness.readModel, (entry) =>
      thinkingRows(entry).some((activity) => payloadOf(activity)?.redacted === false),
    );
    expect(thinkingRows(streaming)).toHaveLength(1);
    expect(payloadOf(thinkingRows(streaming)[0])?.status).toBe("inProgress");

    harness.emit({
      ...base,
      type: "item.completed",
      eventId: asEventId("evt-reasoning-completed"),
      payload: {
        itemType: "reasoning",
        status: "completed",
        title: "Reasoning",
        data: { summary: "Checking the reconnect path. Then the retry." },
      },
    });
    const done = await waitForThread(harness.readModel, (entry) =>
      thinkingRows(entry).some((activity) => payloadOf(activity)?.status === "completed"),
    );
    expect(thinkingRows(done)).toHaveLength(1);
    expect(payloadOf(thinkingRows(done)[0])).toMatchObject({
      redacted: false,
      summary: "Checking the reconnect path. Then the retry.",
    });
  });

  it("projects command output deltas as tool output activity", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-command-output"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-output"),
      itemId: asItemId("item-command-output"),
      payload: {
        streamKind: "command_output",
        delta: "linting files\n",
      },
    });

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (activity: ProviderRuntimeTestActivity) => activity.kind === "tool.output.updated",
      ),
    );

    const activity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.kind === "tool.output.updated",
    );
    const payload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;
    expect(payload?.itemType).toBe("command_execution");
    expect(payload?.detail).toBe("linting files");
    expect(payload?.status).toBe("inProgress");
  });

  it("coalesces tiny command output deltas before appending another activity update", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const baseEvent = {
      type: "content.delta" as const,
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-output-coalesced"),
      itemId: asItemId("item-command-output-coalesced"),
      payload: {
        streamKind: "command_output" as const,
        delta: "",
      },
    };

    harness.emit({
      ...baseEvent,
      eventId: asEventId("evt-command-output-coalesced-1"),
      payload: {
        ...baseEvent.payload,
        delta: "a",
      },
    });
    harness.emit({
      ...baseEvent,
      eventId: asEventId("evt-command-output-coalesced-2"),
      payload: {
        ...baseEvent.payload,
        delta: "b",
      },
    });

    await harness.drain();
    let thread = await harness.readModel();
    let activity = thread.threads
      .find((entry) => entry.id === "thread-1")
      ?.activities.find(
        (entry: ProviderRuntimeTestActivity) => entry.kind === "tool.output.updated",
      );
    let payload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;
    expect(payload?.detail).toBe("a");

    harness.emit({
      ...baseEvent,
      eventId: asEventId("evt-command-output-coalesced-3"),
      payload: {
        ...baseEvent.payload,
        delta: "c".repeat(2048),
      },
    });

    await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((candidate: ProviderRuntimeTestActivity) => {
        const candidatePayload =
          candidate.payload && typeof candidate.payload === "object"
            ? (candidate.payload as Record<string, unknown>)
            : undefined;
        return candidate.kind === "tool.output.updated" && candidatePayload?.byteCount === 2050;
      }),
    );
    thread = await harness.readModel();
    activity = thread.threads
      .find((entry) => entry.id === "thread-1")
      ?.activities.find(
        (entry: ProviderRuntimeTestActivity) => entry.kind === "tool.output.updated",
      );
    payload =
      activity?.payload && typeof activity.payload === "object"
        ? (activity.payload as Record<string, unknown>)
        : undefined;
    expect(payload?.byteCount).toBe(2050);
  });

  it("throttles rapid threshold-crossing command output bursts and delivers a trailing flush", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const chunk = "x".repeat(2048);

    for (let index = 0; index < 6; index += 1) {
      harness.emit({
        type: "content.delta",
        eventId: asEventId(`evt-command-burst-${index}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-command-burst"),
        itemId: asItemId("item-command-burst"),
        payload: {
          streamKind: "command_output",
          delta: chunk,
        },
      });
    }

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((candidate: ProviderRuntimeTestActivity) => {
        const candidatePayload =
          candidate.payload && typeof candidate.payload === "object"
            ? (candidate.payload as Record<string, unknown>)
            : undefined;
        return candidate.kind === "tool.output.updated" && candidatePayload?.byteCount === 6 * 2048;
      }),
    );

    const outputActivity = thread.activities.find(
      (entry: ProviderRuntimeTestActivity) => entry.kind === "tool.output.updated",
    );
    expect((outputActivity?.payload as Record<string, unknown> | undefined)?.byteCount).toBe(
      6 * 2048,
    );

    const domainEvents = await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0)));
    const outputEvents = Array.from(domainEvents).filter(
      (event) =>
        event.type === "thread.activity-appended" &&
        event.payload.activity.kind === "tool.output.updated",
    );
    // Initial chunk emits immediately; the remaining 5 chunks inside 250ms coalesce into one trailing flush.
    expect(outputEvents).toHaveLength(2);
  });

  it("flushes deferred command output immediately on item.completed before tool.completed", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const chunk = "y".repeat(2048);

    for (let index = 0; index < 5; index += 1) {
      harness.emit({
        type: "content.delta",
        eventId: asEventId(`evt-command-complete-burst-${index}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-command-complete-burst"),
        itemId: asItemId("item-command-complete-burst"),
        payload: {
          streamKind: "command_output",
          delta: chunk,
        },
      });
    }
    harness.emit({
      type: "item.completed",
      eventId: asEventId("evt-command-complete-burst-done"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-command-complete-burst"),
      itemId: asItemId("item-command-complete-burst"),
      payload: {
        itemType: "command_execution",
        status: "completed",
      },
    });

    await harness.drain();
    // Wait past the 250ms flush interval to verify no duplicate trailing emit fires after item.completed.
    await Effect.runPromise(Effect.sleep("300 millis"));
    await harness.drain();

    const domainEvents = Array.from(
      await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0))),
    );
    const relevantActivityEvents = domainEvents.filter(
      (event): event is Extract<typeof event, { type: "thread.activity-appended" }> =>
        event.type === "thread.activity-appended" &&
        (event.payload.activity.kind === "tool.output.updated" ||
          event.payload.activity.kind === "tool.completed"),
    );

    expect(relevantActivityEvents.map((event) => event.payload.activity.kind)).toEqual([
      "tool.output.updated",
      "tool.output.updated",
      "tool.completed",
    ]);
    const finalOutputPayload = relevantActivityEvents[1]?.payload.activity.payload as
      | Record<string, unknown>
      | undefined;
    expect(finalOutputPayload?.byteCount).toBe(5 * 2048);
  });

  it("throttles rapid reasoning summary bursts into initial plus trailing flush", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const chunk = "Reasoning step details. ".repeat(8);

    for (let index = 0; index < 5; index += 1) {
      harness.emit({
        type: "content.delta",
        eventId: asEventId(`evt-reasoning-burst-${index}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-reasoning-burst"),
        itemId: asItemId("item-reasoning-burst"),
        payload: {
          streamKind: "reasoning_summary_text",
          delta: `[${index}] ${chunk}`,
          summaryIndex: 0,
        },
      });
    }

    await waitForThread(harness.readModel, (entry) =>
      entry.activities.some(
        (candidate: ProviderRuntimeTestActivity) =>
          candidate.kind === "thinking.progress" &&
          JSON.stringify(candidate.payload).includes("[4]"),
      ),
    );

    const domainEvents = Array.from(
      await Effect.runPromise(Stream.runCollect(harness.engine.readEvents(0))),
    );
    const thinkingEvents = domainEvents.filter(
      (event) =>
        event.type === "thread.activity-appended" &&
        event.payload.activity.kind === "thinking.progress",
    );
    expect(thinkingEvents).toHaveLength(2);
  });

  it("enforces the 250ms minimum independently per stream when another stream flushes", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const chunk = "z".repeat(2048);

    // Stream A emits immediately and queues a trailing flush due at ~250ms.
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-stream-a-0"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-per-stream-floor"),
      itemId: asItemId("item-stream-a"),
      payload: { streamKind: "command_output", delta: chunk },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-stream-a-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-per-stream-floor"),
      itemId: asItemId("item-stream-a"),
      payload: { streamKind: "command_output", delta: chunk },
    });

    // Wait 150ms, then start Stream B so its 250ms deadline is ~150ms after Stream A's.
    await Effect.runPromise(Effect.sleep("150 millis"));
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-stream-b-0"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-per-stream-floor"),
      itemId: asItemId("item-stream-b"),
      payload: { streamKind: "command_output", delta: chunk },
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-stream-b-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-per-stream-floor"),
      itemId: asItemId("item-stream-b"),
      payload: { streamKind: "command_output", delta: chunk },
    });

    const byteCountFor = (
      activities: ReadonlyArray<ProviderRuntimeTestActivity>,
      itemId: string,
    ): number | undefined => {
      const activity = activities.find(
        (candidate) => candidate.kind === "tool.output.updated" && candidate.id.includes(itemId),
      );
      const payload =
        activity?.payload && typeof activity.payload === "object"
          ? (activity.payload as Record<string, unknown>)
          : undefined;
      return typeof payload?.byteCount === "number" ? payload.byteCount : undefined;
    };

    // When Stream A's 250ms trailing flush lands, Stream B must still be held back.
    const afterStreamAFlush = await waitForThread(
      harness.readModel,
      (entry) => byteCountFor(entry.activities, "item-stream-a") === 2 * 2048,
    );
    expect(byteCountFor(afterStreamAFlush.activities, "item-stream-b")).toBe(2048);

    // Stream B flushes after its own 250ms interval completes.
    const afterStreamBFlush = await waitForThread(
      harness.readModel,
      (entry) => byteCountFor(entry.activities, "item-stream-b") === 2 * 2048,
    );
    expect(byteCountFor(afterStreamBFlush.activities, "item-stream-b")).toBe(2 * 2048);
  });

  it("does not let a deferred reasoning summary part overwrite a newer summary part", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const base = {
      type: "content.delta" as const,
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-reasoning-parts"),
      itemId: asItemId("item-reasoning-parts"),
    };

    harness.emit({
      ...base,
      eventId: asEventId("evt-part-0-a"),
      payload: {
        streamKind: "reasoning_summary_text",
        delta: "Part 0 initial ",
        summaryIndex: 0,
      },
    });
    harness.emit({
      ...base,
      eventId: asEventId("evt-part-0-b"),
      payload: {
        streamKind: "reasoning_summary_text",
        delta: "older part zero text ".repeat(10),
        summaryIndex: 0,
      },
    });
    harness.emit({
      ...base,
      eventId: asEventId("evt-part-1-a"),
      payload: {
        streamKind: "reasoning_summary_text",
        delta: "Part 1 newer heading",
        summaryIndex: 1,
      },
    });

    // Wait past the 250ms flush window to verify the superseded part 0 never flushes over part 1.
    await Effect.runPromise(Effect.sleep("320 millis"));
    await harness.drain();

    const snapshot = await harness.readModel();
    const thread = snapshot.threads.find((entry) => entry.id === "thread-1");
    const thinking = thread?.activities.filter(
      (entry: ProviderRuntimeTestActivity) => entry.kind === "thinking.progress",
    );
    expect(thinking).toHaveLength(1);
    const serialized = JSON.stringify(thinking?.[0]?.payload);
    expect(serialized).toContain("Part 1 newer heading");
    expect(serialized).not.toContain("older part zero text");
  });

  it("flushes deferred side-turn output when flushSideTurn runs before forced settlement", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = asThreadId("thread-1");
    const sideTurnId = SideTurnId.make("9b8c7d6e-5f4a-3b2c-1d0e-9f8e7d6c5b4a");
    const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2e");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.participant.add",
        commandId: CommandId.make("cmd-side-flush-add-astra"),
        threadId,
        participant: {
          id: astraId,
          handle: "GPT-6 Astra",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-side-flush-working"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          participantId: null,
          activeTurnId: asTurnId("turn-side-flush-main"),
          updatedAt: now,
          lastError: null,
        },
        createdAt: now,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.side-turn.start",
        commandId: CommandId.make("cmd-side-flush-start"),
        threadId,
        sideTurnId,
        participantId: astraId,
        message: { messageId: asMessageId("msg-side-flush-q"), role: "user", text: "status?" },
        createdAt: now,
      }),
    );

    const chunk = "s".repeat(2048);
    for (let index = 0; index < 3; index += 1) {
      harness.emit({
        type: "content.delta",
        eventId: asEventId(`evt-side-burst-${index}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt: now,
        threadId,
        sideTurnId,
        participantId: astraId,
        itemId: asItemId("item-side-cmd"),
        payload: { streamKind: "command_output", delta: chunk },
      });
    }

    await harness.flushSideTurn(threadId, sideTurnId);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.side-turn.settle",
        commandId: CommandId.make("cmd-side-flush-settle"),
        threadId,
        sideTurnId,
        outcome: "interrupted",
        createdAt: now,
      }),
    );

    const snapshot = await harness.readModel();
    const thread = snapshot.threads.find((entry) => entry.id === threadId);
    const output = thread?.activities.find(
      (entry: ProviderRuntimeTestActivity) =>
        entry.kind === "tool.output.updated" && entry.sideTurnId === sideTurnId,
    );
    expect((output?.payload as Record<string, unknown> | undefined)?.byteCount).toBe(3 * 2048);
  });

  it("projects structured user input request and resolution as thread activities", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "user-input.requested",
      eventId: asEventId("evt-user-input-requested"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-user-input"),
      requestId: ApprovalRequestId.make("req-user-input-1"),
      payload: {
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
          },
        ],
      },
    });

    harness.emit({
      type: "user-input.resolved",
      eventId: asEventId("evt-user-input-resolved"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-user-input"),
      requestId: ApprovalRequestId.make("req-user-input-1"),
      payload: {
        answers: {
          sandbox_mode: "workspace-write",
        },
        answeredBy: "Grok Bot (outside agent)",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "user-input.requested",
        ) &&
        entry.activities.some(
          (activity: ProviderRuntimeTestActivity) => activity.kind === "user-input.resolved",
        ),
    );

    const requested = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-user-input-requested",
    );
    expect(requested?.kind).toBe("user-input.requested");

    const resolved = thread.activities.find(
      (activity: ProviderRuntimeTestActivity) => activity.id === "evt-user-input-resolved",
    );
    const resolvedPayload =
      resolved?.payload && typeof resolved.payload === "object"
        ? (resolved.payload as Record<string, unknown>)
        : undefined;
    expect(resolved?.kind).toBe("user-input.resolved");
    expect(resolvedPayload?.answers).toEqual({
      sandbox_mode: "workspace-write",
    });
    expect(resolvedPayload?.answeredBy).toBe("Grok Bot (outside agent)");
  });

  it("continues processing runtime events after a single event handler failure", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-invalid-delta"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: now,
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-invalid"),
      itemId: asItemId("item-invalid"),
      payload: {
        streamKind: "assistant_text",
        delta: undefined,
      },
    } as unknown as ProviderRuntimeEvent);

    harness.emit({
      type: "runtime.error",
      eventId: asEventId("evt-runtime-error-after-failure"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: asThreadId("thread-1"),
      turnId: asTurnId("turn-after-failure"),
      payload: {
        message: "runtime still processed",
      },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.session?.status === "error" &&
        entry.session?.activeTurnId === "turn-after-failure" &&
        entry.session?.lastError === "runtime still processed",
    );
    expect(thread.session?.status).toBe("error");
    expect(thread.session?.lastError).toBe("runtime still processed");
  });

  it("marks saved check-backs dormant on session exit and clears dormant when the runtime reports them again", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const now = "2026-01-01T00:00:00.000Z";

    harness.emit({
      type: "session.check-backs.updated",
      eventId: asEventId("evt-cb-live"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId,
      createdAt: now,
      payload: {
        checkBacks: [
          {
            id: "ephemeral-1",
            scheduledFor: "2026-01-01T00:10:00.000Z",
            exact: true,
            recurring: false,
            description: "One-off",
            durable: false,
          },
          {
            id: "saved-1",
            scheduledFor: "2026-01-01T01:00:00.000Z",
            exact: true,
            recurring: true,
            description: "Saved watcher",
            durable: true,
          },
        ],
      },
    });
    await waitForThread(harness.readModel, (entry) => (entry.checkBacks?.length ?? 0) === 2);

    // Session exits: non-durable check-back drops, saved one becomes dormant.
    harness.emit({
      type: "session.exited",
      eventId: asEventId("evt-cb-exit"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId,
      createdAt: "2026-01-01T00:01:00.000Z",
      payload: { exitKind: "graceful" },
    });
    const afterExit = await waitForThread(
      harness.readModel,
      (entry) => entry.checkBacks?.length === 1 && entry.checkBacks[0]?.dormant === true,
    );
    expect(afterExit.checkBacks).toEqual([
      expect.objectContaining({ id: "saved-1", durable: true, dormant: true }),
    ]);

    // Runtime restarts and reports the saved job afresh: dormant clears.
    harness.emit({
      type: "session.check-backs.updated",
      eventId: asEventId("evt-cb-revived"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId,
      createdAt: "2026-01-01T00:02:00.000Z",
      payload: {
        checkBacks: [
          {
            id: "saved-1",
            scheduledFor: "2026-01-01T01:00:00.000Z",
            exact: true,
            recurring: true,
            description: "Saved watcher",
            durable: true,
          },
        ],
      },
    });
    const revived = await waitForThread(
      harness.readModel,
      (entry) => entry.checkBacks?.length === 1 && entry.checkBacks[0]?.dormant !== true,
    );
    expect(revived.checkBacks?.[0]?.dormant).toBeUndefined();
  });

  it("marks a non-slot room agent's saved check-back dormant on session exit", async () => {
    const harness = await createHarness();
    const threadId = asThreadId("thread-1");
    const astraId = ThreadParticipantId.make("11111111-1111-4111-8111-111111111111");
    const now = "2026-01-01T00:00:00.000Z";

    // Astra holds a saved check-back while the primary agent (participantId: null) holds the slot.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.check-backs.set",
        commandId: CommandId.make("cmd-non-slot-cb"),
        threadId,
        participantId: astraId,
        checkBacks: [
          {
            id: "saved-astra",
            participantId: astraId,
            scheduledFor: "2026-01-01T01:00:00.000Z",
            exact: true,
            recurring: true,
            description: "Astra watcher",
            durable: true,
          },
        ],
        createdAt: now,
      }),
    );

    harness.emit({
      type: "session.exited",
      eventId: asEventId("evt-non-slot-exit"),
      provider: ProviderDriverKind.make("claudeAgent"),
      threadId,
      participantId: astraId,
      createdAt: "2026-01-01T00:01:00.000Z",
      payload: { exitKind: "graceful" },
    });
    const afterExit = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.checkBacks?.some(
          (cb) => cb.id === "saved-astra" && cb.participantId === astraId && cb.dormant === true,
        ) === true,
    );
    expect(afterExit.checkBacks).toEqual([
      expect.objectContaining({ id: "saved-astra", participantId: astraId, dormant: true }),
    ]);
  });

  it("does not schedule a carried-session fallback resend when the user already stopped the turn", async () => {
    const harness = await createHarness();
    const threadId = ThreadId.make("thread-carried-stopped");
    const msgId = asMessageId("msg-carried-stopped");
    const turnId = asTurnId("turn-carried-stopped");
    const now = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.import",
        commandId: CommandId.make("cmd-import-carried-stopped"),
        threadId,
        projectId: asProjectId("project-1"),
        title: "Moved here",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        movedFrom: {
          environmentId: EnvironmentId.make("environment-windows"),
          label: "Windows PC",
          threadId: ThreadId.make("thread-there-stopped"),
          movedAt: now,
        },
        messages: [],
        activities: [],
        nativeSession: "carried",
        createdAt: now,
      }),
    );
    harness.setProviderSession({
      provider: ProviderDriverKind.make("codex"),
      status: "ready",
      runtimeMode: "approval-required",
      threadId,
      createdAt: now,
      updatedAt: now,
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-carried-start"),
        threadId,
        message: { messageId: msgId, role: "user", text: "Do the thing", attachments: [] },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: now,
      }),
    );
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-carried-turn-started"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      turnId,
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    await waitForThread(
      harness.readModel,
      (entry) => entry.session?.activeTurnId === turnId,
      10_000,
      threadId,
    );

    // User presses Stop while the turn is running.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.interrupt",
        commandId: CommandId.make("cmd-carried-stop"),
        threadId,
        turnId,
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    // Carried session then reports turn failure (encrypted content refused).
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-carried-turn-failed"),
      provider: ProviderDriverKind.make("codex"),
      threadId,
      turnId,
      createdAt: "2026-01-01T00:00:03.000Z",
      payload: {
        state: "failed",
        errorMessage:
          '{"error":{"message":"The encrypted content could not be verified.","code":"invalid_encrypted_content"}}',
      },
    });
    const fellBack = await waitForThread(
      harness.readModel,
      (entry) => entry.nativeSession === "fell_back",
      10_000,
      threadId,
    );
    const activity = fellBack.activities.find(
      (entry) => entry.kind === "thread.native-session-fell-back",
    );
    expect(activity?.payload).toEqual({ reason: "turn_failed" });
  });

  it("records a late prompt suggestion from a room agent after another participant takes the slot, and ignores stale or departed ones", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-late-suggestion");
    const astraId = ThreadParticipantId.make("11111111-1111-4111-8111-111111111111");
    const departedId = ThreadParticipantId.make("22222222-2222-4222-8222-222222222222");
    const geminiTurnId = asTurnId("turn-gemini-1");
    const astraTurnId = asTurnId("turn-astra-1");
    const interruptedTurnId = asTurnId("turn-gemini-interrupted");
    const dispatch = (command: Parameters<typeof harness.engine.dispatch>[0]) =>
      Effect.runPromise(harness.engine.dispatch(command));

    await dispatch({
      type: "thread.create",
      commandId: CommandId.make("cmd-late-sug-create"),
      threadId,
      projectId: asProjectId("project-1"),
      title: "Room Suggestion Test",
      modelSelection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "full-access",
      branch: null,
      worktreePath: null,
      createdAt: now,
    });
    await dispatch({
      type: "thread.participant.add",
      commandId: CommandId.make("cmd-late-sug-add-astra"),
      threadId,
      participant: {
        id: astraId,
        handle: "GPT-6.3-Astra",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.3-astra",
        },
      },
      createdAt: now,
    });
    await dispatch({
      type: "thread.participant.add",
      commandId: CommandId.make("cmd-late-sug-add-departed"),
      threadId,
      participant: {
        id: departedId,
        handle: "Claude",
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
      },
      createdAt: now,
    });

    // Gemini completes a turn while holding the slot.
    await dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-late-sug-gemini-slot"),
      threadId,
      session: {
        threadId,
        participantId: null,
        status: "ready",
        providerName: "antigravity",
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        providerThreadId: "gemini-provider-thread",
        runtimeMode: "full-access",
        activeTurnId: null,
        updatedAt: now,
        lastError: null,
      },
      createdAt: now,
    });
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-late-sug-gemini-start"),
      provider: ProviderDriverKind.make("antigravity"),
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      providerThreadId: "gemini-provider-thread",
      threadId,
      turnId: geminiTurnId,
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-late-sug-gemini-delta"),
      provider: ProviderDriverKind.make("antigravity"),
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      providerThreadId: "gemini-provider-thread",
      threadId,
      turnId: geminiTurnId,
      createdAt: "2026-01-01T00:00:01.500Z",
      payload: {
        streamKind: "assistant_text",
        delta: "The changes are uncommitted. Let me know if you want a PR opened.",
      },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-late-sug-gemini-end"),
      provider: ProviderDriverKind.make("antigravity"),
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      providerThreadId: "gemini-provider-thread",
      threadId,
      turnId: geminiTurnId,
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: { state: "completed" },
    });
    // Record an interrupted turn too, which must not accept a late suggestion.
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-late-sug-gemini-int-start"),
      provider: ProviderDriverKind.make("antigravity"),
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      providerThreadId: "gemini-provider-thread",
      threadId,
      turnId: interruptedTurnId,
      createdAt: "2026-01-01T00:00:03.000Z",
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-late-sug-gemini-int-end"),
      provider: ProviderDriverKind.make("antigravity"),
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      providerThreadId: "gemini-provider-thread",
      threadId,
      turnId: interruptedTurnId,
      createdAt: "2026-01-01T00:00:04.000Z",
      payload: { state: "interrupted" },
    });
    await harness.drain();

    // Astra takes the session slot and completes its own turn.
    await dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-late-sug-astra-slot"),
      threadId,
      session: {
        threadId,
        participantId: astraId,
        status: "running",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerThreadId: "astra-provider-thread",
        runtimeMode: "full-access",
        activeTurnId: astraTurnId,
        updatedAt: "2026-01-01T00:00:05.000Z",
        lastError: null,
      },
      createdAt: "2026-01-01T00:00:05.000Z",
    });
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-late-sug-astra-start"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: "astra-provider-thread",
      participantId: astraId,
      threadId,
      turnId: astraTurnId,
      createdAt: "2026-01-01T00:00:05.000Z",
    });
    harness.emit({
      type: "content.delta",
      eventId: asEventId("evt-late-sug-astra-delta"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: "astra-provider-thread",
      participantId: astraId,
      threadId,
      turnId: astraTurnId,
      createdAt: "2026-01-01T00:00:05.500Z",
      payload: {
        streamKind: "assistant_text",
        delta: "Final Windows verification passed.",
      },
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-late-sug-astra-end"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: "astra-provider-thread",
      participantId: astraId,
      threadId,
      turnId: astraTurnId,
      createdAt: "2026-01-01T00:00:06.000Z",
      payload: { state: "completed" },
    });
    await dispatch({
      type: "thread.participant.remove",
      commandId: CommandId.make("cmd-late-sug-remove-departed"),
      threadId,
      participantId: departedId,
      createdAt: "2026-01-01T00:00:06.000Z",
    });
    await harness.drain();

    // Gemini's background prompt suggestion arrives after Astra took the slot.
    harness.emit({
      type: "turn.prompt-suggestion.updated",
      eventId: asEventId("evt-late-sug-gemini"),
      provider: ProviderDriverKind.make("antigravity"),
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      providerThreadId: "gemini-provider-thread",
      threadId,
      turnId: geminiTurnId,
      createdAt: "2026-01-01T00:00:07.000Z",
      payload: { suggestion: "Open a PR for fix/windows-browser-capture" },
    });
    // Interrupted turn, mismatched instance, another agent's turn, and departed participant must all be ignored.
    harness.emit({
      type: "turn.prompt-suggestion.updated",
      eventId: asEventId("evt-late-sug-interrupted"),
      provider: ProviderDriverKind.make("antigravity"),
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      threadId,
      turnId: interruptedTurnId,
      createdAt: "2026-01-01T00:00:07.100Z",
      payload: { suggestion: "Should not appear for interrupted turn" },
    });
    harness.emit({
      type: "turn.prompt-suggestion.updated",
      eventId: asEventId("evt-late-sug-wrong-instance"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      threadId,
      turnId: geminiTurnId,
      createdAt: "2026-01-01T00:00:07.200Z",
      payload: { suggestion: "Should not appear for wrong instance" },
    });
    harness.emit({
      type: "turn.prompt-suggestion.updated",
      eventId: asEventId("evt-late-sug-wrong-owner"),
      provider: ProviderDriverKind.make("antigravity"),
      providerInstanceId: ProviderInstanceId.make("antigravity"),
      threadId,
      turnId: astraTurnId,
      createdAt: "2026-01-01T00:00:07.250Z",
      payload: { suggestion: "Should not attach Gemini suggestion to Astra's turn" },
    });
    harness.emit({
      type: "turn.prompt-suggestion.updated",
      eventId: asEventId("evt-late-sug-departed"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      participantId: departedId,
      threadId,
      turnId: geminiTurnId,
      createdAt: "2026-01-01T00:00:07.300Z",
      payload: { suggestion: "Should not appear for departed agent" },
    });
    await harness.drain();

    // Switch slot back to Gemini and verify a late suggestion from Astra is also recorded with Astra's participantId.
    await dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-late-sug-gemini-slot-again"),
      threadId,
      session: {
        threadId,
        participantId: null,
        status: "ready",
        providerName: "antigravity",
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        providerThreadId: "gemini-provider-thread",
        runtimeMode: "full-access",
        activeTurnId: null,
        updatedAt: "2026-01-01T00:00:08.000Z",
        lastError: null,
      },
      createdAt: "2026-01-01T00:00:08.000Z",
    });
    harness.emit({
      type: "turn.prompt-suggestion.updated",
      eventId: asEventId("evt-late-sug-astra"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: "astra-provider-thread",
      participantId: astraId,
      threadId,
      turnId: astraTurnId,
      createdAt: "2026-01-01T00:00:09.000Z",
      payload: { suggestion: "Run the Windows smoke suite" },
    });
    await harness.drain();

    // Even if a departed participant still holds the session slot, its late suggestion must be ignored.
    await dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-late-sug-astra-slot-before-leave"),
      threadId,
      session: {
        threadId,
        participantId: astraId,
        status: "ready",
        providerName: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerThreadId: "astra-provider-thread",
        runtimeMode: "full-access",
        activeTurnId: null,
        updatedAt: "2026-01-01T00:00:10.000Z",
        lastError: null,
      },
      createdAt: "2026-01-01T00:00:10.000Z",
    });
    await dispatch({
      type: "thread.participant.remove",
      commandId: CommandId.make("cmd-late-sug-remove-astra"),
      threadId,
      participantId: astraId,
      createdAt: "2026-01-01T00:00:11.000Z",
    });
    harness.emit({
      type: "turn.prompt-suggestion.updated",
      eventId: asEventId("evt-late-sug-departed-slot-holder"),
      provider: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: "astra-provider-thread",
      participantId: astraId,
      threadId,
      turnId: astraTurnId,
      createdAt: "2026-01-01T00:00:12.000Z",
      payload: { suggestion: "Should not appear after leaving while holding the slot" },
    });
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    const suggestionActivities = (thread?.activities ?? []).filter(
      (entry) => entry.kind === "prompt-suggestion.updated",
    );
    expect(suggestionActivities).toHaveLength(2);
    expect(suggestionActivities[0]).toMatchObject({
      turnId: geminiTurnId,
      payload: {
        suggestion: "Open a PR for fix/windows-browser-capture",
        provider: "antigravity",
      },
    });
    expect(suggestionActivities[0]?.participantId).toBeUndefined();
    expect(
      (suggestionActivities[0]?.payload as Record<string, unknown> | undefined)
        ?.sourceAgentThreadId,
    ).toBeUndefined();
    expect(suggestionActivities[1]).toMatchObject({
      turnId: astraTurnId,
      participantId: astraId,
      payload: {
        suggestion: "Run the Windows smoke suite",
        provider: "codex",
      },
    });
    expect(
      (suggestionActivities[1]?.payload as Record<string, unknown> | undefined)
        ?.sourceAgentThreadId,
    ).toBeUndefined();
  });

  it("drops attachment-echo prompt suggestions while keeping real follow-ups", async () => {
    const harness = await createHarness();
    const now = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-attachment-echo-suggestion");
    const attachmentTurnId = asTurnId("turn-attachment-1");
    const textTurnId = asTurnId("turn-text-2");
    const dispatch = (command: Parameters<typeof harness.engine.dispatch>[0]) =>
      Effect.runPromise(harness.engine.dispatch(command));

    await dispatch({
      type: "thread.create",
      commandId: CommandId.make("cmd-attach-sug-create"),
      threadId,
      projectId: asProjectId("project-1"),
      title: "Attachment Suggestion Echo Test",
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-6",
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "full-access",
      branch: null,
      worktreePath: null,
      createdAt: now,
    });
    await dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-attach-sug-slot"),
      threadId,
      session: {
        threadId,
        participantId: null,
        status: "running",
        providerName: "claudeAgent",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        providerThreadId: "claude-provider-thread",
        runtimeMode: "full-access",
        activeTurnId: null,
        updatedAt: now,
        lastError: null,
      },
      createdAt: now,
    });
    await dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-attach-sug-turn-1"),
      threadId,
      message: {
        messageId: asMessageId("msg-attach-1"),
        role: "user",
        text: "Fix the spacing in this screenshot",
        attachments: [
          {
            type: "image",
            id: "att-shot-1",
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 256,
          },
        ],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "full-access",
      createdAt: "2026-01-01T00:00:01.000Z",
    });
    await dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-attach-sug-bind-1"),
      threadId,
      turnStartedBy: { messageId: asMessageId("msg-attach-1"), turnId: attachmentTurnId },
      session: {
        threadId,
        participantId: null,
        status: "running",
        providerName: "claudeAgent",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        providerThreadId: "claude-provider-thread",
        runtimeMode: "full-access",
        activeTurnId: attachmentTurnId,
        updatedAt: "2026-01-01T00:00:01.200Z",
        lastError: null,
      },
      createdAt: "2026-01-01T00:00:01.200Z",
    });
    await harness.drain();

    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-attach-turn-1-start"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: "claude-provider-thread",
      threadId,
      turnId: attachmentTurnId,
      createdAt: "2026-01-01T00:00:01.500Z",
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-attach-turn-1-end"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: "claude-provider-thread",
      threadId,
      turnId: attachmentTurnId,
      createdAt: "2026-01-01T00:00:02.000Z",
      payload: { state: "completed" },
    });
    await harness.drain();

    // Echoing the attachment turn's own text or the attachment bootstrap placeholder must be dropped.
    harness.emit({
      type: "turn.prompt-suggestion.updated",
      eventId: asEventId("evt-attach-sug-echo-user"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: "claude-provider-thread",
      threadId,
      turnId: attachmentTurnId,
      createdAt: "2026-01-01T00:00:02.100Z",
      payload: { suggestion: "fix the spacing in this screenshot" },
    });
    harness.emit({
      type: "turn.prompt-suggestion.updated",
      eventId: asEventId("evt-attach-sug-echo-placeholder"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: "claude-provider-thread",
      threadId,
      turnId: attachmentTurnId,
      createdAt: "2026-01-01T00:00:02.200Z",
      payload: { suggestion: `Ultrathink:\n${ATTACHMENT_ONLY_PROVIDER_PROMPT}` },
    });
    // A genuine follow-up on the attachment turn is still recorded.
    harness.emit({
      type: "turn.prompt-suggestion.updated",
      eventId: asEventId("evt-attach-sug-real"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: "claude-provider-thread",
      threadId,
      turnId: attachmentTurnId,
      createdAt: "2026-01-01T00:00:02.300Z",
      payload: { suggestion: "Check mobile spacing too" },
    });
    await harness.drain();

    // On a later text-only turn, an attachment bootstrap placeholder echo is still dropped,
    // while a normal follow-up passes through.
    await dispatch({
      type: "thread.turn.start",
      commandId: CommandId.make("cmd-attach-sug-turn-2"),
      threadId,
      message: {
        messageId: asMessageId("msg-text-2"),
        role: "user",
        text: "Now run the tests",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "full-access",
      createdAt: "2026-01-01T00:00:03.000Z",
    });
    await harness.drain();
    harness.emit({
      type: "turn.started",
      eventId: asEventId("evt-text-turn-2-start"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: "claude-provider-thread",
      threadId,
      turnId: textTurnId,
      createdAt: "2026-01-01T00:00:03.500Z",
    });
    harness.emit({
      type: "turn.completed",
      eventId: asEventId("evt-text-turn-2-end"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: "claude-provider-thread",
      threadId,
      turnId: textTurnId,
      createdAt: "2026-01-01T00:00:04.000Z",
      payload: { state: "completed" },
    });
    await harness.drain();
    harness.emit({
      type: "turn.prompt-suggestion.updated",
      eventId: asEventId("evt-text-sug-echo-placeholder"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: "claude-provider-thread",
      threadId,
      turnId: textTurnId,
      createdAt: "2026-01-01T00:00:04.100Z",
      payload: { suggestion: "[User attached one or more files without additional text.]" },
    });
    harness.emit({
      type: "turn.prompt-suggestion.updated",
      eventId: asEventId("evt-text-sug-real"),
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      providerThreadId: "claude-provider-thread",
      threadId,
      turnId: textTurnId,
      createdAt: "2026-01-01T00:00:04.200Z",
      payload: { suggestion: "Commit the fix" },
    });
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    const suggestionActivities = (thread?.activities ?? []).filter(
      (entry) => entry.kind === "prompt-suggestion.updated",
    );
    expect(suggestionActivities.map((entry) => entry.payload)).toEqual([
      { suggestion: "Check mobile spacing too", provider: "claudeAgent" },
      { suggestion: "Commit the fix", provider: "claudeAgent" },
    ]);
  });
});
