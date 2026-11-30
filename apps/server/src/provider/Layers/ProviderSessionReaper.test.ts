import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProjectId,
  ThreadId,
  ThreadParticipantId,
  type OrchestrationCheckBack,
  TurnId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSession,
} from "@threadlines/contracts";
import { participantSessionKey } from "@threadlines/shared/threadParticipants";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../../orchestration/Services/OrchestrationEngine.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { ProviderSessionRuntimeRepositoryLive } from "../../persistence/Layers/ProviderSessionRuntime.ts";
import { ProviderSessionRuntimeRepository } from "../../persistence/Services/ProviderSessionRuntime.ts";
import { ProviderValidationError } from "../Errors.ts";
import { ProviderSessionReaper } from "../Services/ProviderSessionReaper.ts";
import { ProviderService, type ProviderServiceShape } from "../Services/ProviderService.ts";
import { ProviderSessionDirectoryLive } from "./ProviderSessionDirectory.ts";
import { makeProviderSessionReaperLive } from "./ProviderSessionReaper.ts";

const defaultModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5-codex",
} as const;

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  const poll = async (): Promise<void> => {
    if (await predicate()) {
      return;
    }
    if ((await Effect.runPromise(Clock.currentTimeMillis)) >= deadline) {
      throw new Error("Timed out waiting for expectation.");
    }
    await Effect.runPromise(Effect.yieldNow);
    return poll();
  };

  return poll();
}

const drainFibers = Effect.forEach(Array.from({ length: 10 }), () => Effect.yieldNow, {
  discard: true,
});

const unsupported = () => Effect.die(new Error("Unsupported provider call in test")) as never;

function makeReadModel(
  threads: ReadonlyArray<{
    readonly id: ThreadId;
    readonly session: {
      readonly threadId: ThreadId;
      readonly status: "starting" | "running" | "ready" | "interrupted" | "stopped" | "error";
      readonly providerName: "codex" | "claudeAgent";
      readonly runtimeMode: "approval-required" | "full-access" | "auto-accept-edits";
      readonly activeTurnId: TurnId | null;
      readonly pendingBackgroundTaskCount?: number;
      readonly participantId?: ThreadParticipantId | null;
      readonly lastError: string | null;
      readonly updatedAt: string;
    } | null;
    readonly checkBacks?: ReadonlyArray<OrchestrationCheckBack>;
  }>,
) {
  const now = "2026-01-01T00:00:00.000Z";
  const projectId = ProjectId.make("project-provider-session-reaper");

  return {
    snapshotSequence: 0,
    updatedAt: now,
    projects: [
      {
        id: projectId,
        title: "Provider Reaper Project",
        workspaceRoot: "/tmp/provider-reaper-project",
        defaultModelSelection,
        scripts: [],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    ],
    threads: threads.map((thread) => ({
      id: thread.id,
      projectId,
      title: `Thread ${thread.id}`,
      modelSelection: defaultModelSelection,
      interactionMode: "default" as const,
      runtimeMode: "full-access" as const,
      branch: null,
      worktreePath: null,
      effectiveCwd: null,
      goal: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      pinnedAt: null,
      pullRequestAutoFix: false,
      pullRequestAutoMerge: null,
      linkedPullRequests: [],
      participants: [],
      doneOverride: null,
      lastSeenAt: null,
      latestUserMessageAt: null,
      hasPendingApprovals: false,
      parentThreadId: null,
      parentTurnId: null,
      attachedToParent: false,
      handedBackAt: null,
      handedBackTurnId: null,
      awaitedChildThreadCount: 0,
      pendingChildApproval: false,
      pendingSettingsChange: false,
      pendingSecretRequest: false,
      hasPendingUserInput: false,
      hasActionableProposedPlan: false,
      latestTurn: null,
      messages: [],
      session: thread.session,
      ...(thread.checkBacks ? { checkBacks: thread.checkBacks } : {}),
      activities: [],
      proposedPlans: [],
      checkpoints: [],
      deletedAt: null,
    })),
  };
}

function makeProviderSession(input: {
  readonly threadId: ThreadId;
  readonly provider?: ProviderDriverKind;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly status?: ProviderSession["status"];
  readonly activeTurnId?: TurnId;
  readonly updatedAt?: string;
}): ProviderSession {
  const provider = input.provider ?? ProviderDriverKind.make("codex");
  const providerInstanceId = input.providerInstanceId ?? ProviderInstanceId.make(String(provider));
  const updatedAt = input.updatedAt ?? "2026-01-01T00:00:00.000Z";
  return {
    provider,
    providerInstanceId,
    status: input.status ?? "running",
    runtimeMode: "full-access",
    threadId: input.threadId,
    ...(input.activeTurnId ? { activeTurnId: input.activeTurnId } : {}),
    createdAt: updatedAt,
    updatedAt,
  };
}

function expectStoppedSessionProjection(command: unknown, threadId: ThreadId) {
  expect(command).toMatchObject({
    type: "thread.session.set",
    threadId,
    session: {
      threadId,
      status: "stopped",
      activeTurnId: null,
    },
  });
}

describe("ProviderSessionReaper", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    ProviderSessionReaper | ProviderSessionRuntimeRepository,
    unknown
  > | null = null;
  let scope: Scope.Closeable | null = null;

  afterEach(async () => {
    if (scope) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    scope = null;
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
  });

  async function createHarness(input: {
    readonly readModel: ReturnType<typeof makeReadModel>;
    readonly activeProviderSessions?: ReadonlyArray<ProviderSession>;
    readonly backgroundTaskGraceMs?: number;
    readonly stopSessionImplementation?: (input: {
      readonly threadId: ThreadId;
    }) => ReturnType<ProviderServiceShape["stopSession"]>;
  }) {
    const stoppedThreadIds = new Set<ThreadId>();
    const stopSession = vi.fn<ProviderServiceShape["stopSession"]>(
      (request) =>
        (input.stopSessionImplementation
          ? input.stopSessionImplementation(request)
          : Effect.sync(() => {
              stoppedThreadIds.add(request.threadId);
            })) as ReturnType<ProviderServiceShape["stopSession"]>,
    );
    const dispatch = vi.fn<OrchestrationEngineShape["dispatch"]>(() =>
      Effect.succeed({ sequence: 1 }),
    );

    const providerService: ProviderServiceShape = {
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
      interruptTurn: () => unsupported(),
      releaseBackgroundCommands: () => Effect.void,
      stopBackgroundTask: () => Effect.succeed(false),
      readWorkflowRunFile: () => Effect.die("unused"),
      readWorkflowAgentTranscript: () => Effect.die("unused"),
      saveWorkflowCommand: () => Effect.die("unused"),
      noteExtensionsChanged: () => Effect.void,
      readConversation: () => Effect.succeed(null),
      compactContext: () => unsupported(),
      setThreadGoal: () => unsupported(),
      pauseThreadGoalForStop: () => Effect.succeed(null),
      getThreadGoal: () => Effect.succeed(null),
      clearThreadGoal: () => unsupported(),
      respondToRequest: () => unsupported(),
      respondToUserInput: () => unsupported(),
      stopSession,
      listSessions: () => Effect.succeed(input.activeProviderSessions ?? []),
      quiesceThread: () => Effect.succeed({ confirmed: true } as const),
      exportNativeSession: () => Effect.succeed(null),
      importNativeSession: () => Effect.succeed({ refused: "not in this test" }),
      adoptNativeSession: () => Effect.void,
      forgetNativeSession: () => Effect.void,
      dropResumeCursor: () => Effect.void,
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
      streamEvents: Stream.empty,
    };

    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceMemory),
    );
    const providerSessionDirectoryLayer = ProviderSessionDirectoryLive.pipe(
      Layer.provide(runtimeRepositoryLayer),
    );
    const layer = makeProviderSessionReaperLive({
      inactivityThresholdMs: 1_000,
      sweepIntervalMs: 60_000,
      ...(input.backgroundTaskGraceMs !== undefined
        ? { backgroundTaskGraceMs: input.backgroundTaskGraceMs }
        : {}),
    }).pipe(
      Layer.provideMerge(providerSessionDirectoryLayer),
      Layer.provideMerge(runtimeRepositoryLayer),
      Layer.provideMerge(Layer.succeed(ProviderService, providerService)),
      Layer.provideMerge(
        Layer.succeed(ProjectionSnapshotQuery, {
          getProjectCatalog: () => Effect.die("unused"),
          getCommandReadModel: () => Effect.die("unused"),
          getSnapshot: () => Effect.die("unused"),
          listRunningWorkflowRuns: () => Effect.succeed([]),
          listArchivedThreadsLiveState: () => Effect.succeed([]),
          getShellSnapshot: () => Effect.die("unused"),
          getArchivedShellSnapshot: () => Effect.die("unused"),
          getSnapshotSequence: () =>
            Effect.succeed({ snapshotSequence: input.readModel.snapshotSequence }),
          getCounts: () => Effect.die("unused"),
          getActiveProjectByWorkspaceRoot: () => Effect.die("unused"),
          isProjectPhoneAlertsMuted: () => Effect.succeed(false),
          getProjectShellById: () => Effect.die("unused"),
          getFirstActiveThreadIdByProjectId: () => Effect.die("unused"),
          getThreadCheckpointContext: () => Effect.die("unused"),
          getFullThreadDiffContext: () => Effect.die("unused"),
          listThreadDiffStatBaselines: () => Effect.die("unused"),
          listThreadTurnOverlapsSince: () => Effect.die("unused"),
          listThreadIdsWithOpenAgentRequests: () => Effect.die("unused"),
          listClaimedSettingsChanges: () => Effect.die("unused"),
          listSecretRequests: () => Effect.die("unused"),
          listThreadShells: () => Effect.succeed([]),
          getThreadShellById: (threadId) => {
            const thread = input.readModel.threads.find((entry) => entry.id === threadId);
            return Effect.succeed(
              thread === undefined
                ? Option.none()
                : Option.some({
                    ...thread,
                    cumulativeDiffStat: null,
                    diffStatBaselineTurnCount: 0,
                  }),
            );
          },
          getTurnActivities: () => Effect.succeed([]),
          getThreadMessage: () => Effect.succeed(Option.none()),
          hasAssistantMessageForTurn: () => Effect.succeed(false),
          getThreadIngestionContext: () => Effect.succeed(Option.none()),
          listThreadsWithMove: () => Effect.succeed([]),
          isThreadWorkspacePathInUse: () => Effect.succeed(false),
          getThreadDetailById: () => Effect.die("unused"),
        }),
      ),
      Layer.provideMerge(
        Layer.succeed(OrchestrationEngineService, {
          readEvents: () => Stream.empty,
          readThreadEvents: () => Effect.succeed([]),
          dispatch,
          getCommandReceipt: () => Effect.succeed(Option.none()),
          streamDomainEvents: Stream.empty,
          subscribeDomainEvents: Effect.succeed(Stream.empty),
        }),
      ),
      Layer.provideMerge(NodeServices.layer),
    );

    runtime = ManagedRuntime.make(layer);
    return { dispatch, stopSession, stoppedThreadIds };
  }

  it("reaps stale persisted sessions without active turns", async () => {
    const threadId = ThreadId.make("thread-reaper-stale");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "claudeAgent",
        providerInstanceId: null,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-stale",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));

    await waitFor(() => harness.stopSession.mock.calls.length === 1);

    expect(harness.stopSession.mock.calls[0]?.[0]).toEqual({ threadId });
    expectStoppedSessionProjection(harness.dispatch.mock.calls[0]?.[0], threadId);
    expect(harness.stoppedThreadIds.has(threadId)).toBe(true);
  });

  it("reaps stale projected active turns when the provider no longer lists the session", async () => {
    const threadId = ThreadId.make("thread-reaper-active-turn");
    const turnId = TurnId.make("turn-reaper-active");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "running",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "claudeAgent",
        providerInstanceId: null,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-active-turn",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));

    await waitFor(() => harness.stopSession.mock.calls.length === 1);

    expect(harness.stopSession.mock.calls[0]?.[0]).toEqual({ threadId });
    expectStoppedSessionProjection(harness.dispatch.mock.calls[0]?.[0], threadId);
  });

  it("skips stale projected active turns while the provider still lists the session", async () => {
    const threadId = ThreadId.make("thread-reaper-live-active-turn");
    const turnId = TurnId.make("turn-reaper-live-active");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      activeProviderSessions: [
        makeProviderSession({
          threadId,
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          activeTurnId: turnId,
        }),
      ],
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "running",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "claudeAgent",
        providerInstanceId: null,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-live-active-turn",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));
    await Effect.runPromise(drainFibers);

    expect(harness.stopSession).not.toHaveBeenCalled();
    expect(harness.dispatch).not.toHaveBeenCalled();
    const remaining = await runtime!.runPromise(repository.getByThreadId({ threadId }));
    expect(Option.isSome(remaining)).toBe(true);
  });

  it("reaps idle ready sessions even while the provider still lists them", async () => {
    const threadId = ThreadId.make("thread-reaper-idle-ready");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      // The provider still holds a live-but-idle session. Before the busy-set
      // fix this exempted the thread and the subprocess lived forever.
      activeProviderSessions: [
        makeProviderSession({
          threadId,
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          status: "ready",
        }),
      ],
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "claudeAgent",
        providerInstanceId: null,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-idle-ready",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));

    await waitFor(() => harness.stopSession.mock.calls.length === 1);

    expect(harness.stopSession.mock.calls[0]?.[0]).toEqual({ threadId });
    expect(harness.stoppedThreadIds.has(threadId)).toBe(true);
  });

  it("reaps an idle room agent without touching the agent at work", async () => {
    const threadId = ThreadId.make("thread-reaper-room");
    const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      activeProviderSessions: [
        makeProviderSession({
          threadId,
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          status: "ready",
        }),
      ],
      readModel: makeReadModel([
        {
          id: threadId,
          // The added agent holds the slot and is mid-turn.
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: TurnId.make("turn-room"),
            participantId: astraId,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    // The thread's own agent has sat idle past the threshold.
    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "claudeAgent",
        providerInstanceId: null,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: { opaque: "resume-room-primary" },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));

    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    expect(harness.stopSession.mock.calls[0]?.[0]).toEqual({ threadId });
    // The working agent's session slot is not marked stopped.
    expect(harness.dispatch).not.toHaveBeenCalled();
  });

  it("keeps an idle room agent whose runtime still hosts a dev server", async () => {
    const roomThreadId = ThreadId.make("thread-reaper-room-dev-server");
    const idleThreadId = ThreadId.make("thread-reaper-room-plain-idle");
    const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
    const claudeAgent = ProviderDriverKind.make("claudeAgent");
    const now = "2026-01-01T00:00:00.000Z";
    const readySession = (threadId: ThreadId) => ({
      threadId,
      status: "ready" as const,
      providerName: "claudeAgent" as const,
      runtimeMode: "full-access" as const,
      activeTurnId: null,
      lastError: null,
      updatedAt: now,
    });
    const harness = await createHarness({
      backgroundTaskGraceMs: 1_000_000_000_000,
      activeProviderSessions: [
        // The thread's own agent left a dev server running, then astra took
        // the thread's session, so only the runtime itself knows about it.
        {
          ...makeProviderSession({
            threadId: roomThreadId,
            provider: claudeAgent,
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            status: "ready",
          }),
          pendingBackgroundTaskCount: 1,
        },
      ],
      readModel: makeReadModel([
        { id: roomThreadId, session: { ...readySession(roomThreadId), participantId: astraId } },
        { id: idleThreadId, session: readySession(idleThreadId) },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    for (const threadId of [roomThreadId, idleThreadId]) {
      await runtime!.runPromise(
        repository.upsert({
          threadId,
          providerName: "claudeAgent",
          providerInstanceId: null,
          adapterKey: "claudeAgent",
          runtimeMode: "full-access",
          status: "running",
          lastSeenAt: "2026-04-14T00:00:00.000Z",
          resumeCursor: { opaque: `resume-${threadId}` },
          runtimePayload: null,
        }),
      );
    }

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));

    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    await Effect.runPromise(drainFibers);

    expect(harness.stopSession.mock.calls.map(([request]) => request.threadId)).toEqual([
      idleThreadId,
    ]);
  });

  it("skips idle sessions with pending background tasks while reaping the rest", async () => {
    const backgroundThreadId = ThreadId.make("thread-reaper-pending-background");
    const idleThreadId = ThreadId.make("thread-reaper-plain-idle");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      // Way past the inactivity threshold but inside the background grace: a
      // settled turn with a subagent still running must survive the sweep.
      backgroundTaskGraceMs: 1_000_000_000_000,
      readModel: makeReadModel([
        {
          id: backgroundThreadId,
          session: {
            threadId: backgroundThreadId,
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: null,
            pendingBackgroundTaskCount: 1,
            lastError: null,
            updatedAt: now,
          },
        },
        {
          id: idleThreadId,
          session: {
            threadId: idleThreadId,
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    for (const threadId of [backgroundThreadId, idleThreadId]) {
      await runtime!.runPromise(
        repository.upsert({
          threadId,
          providerName: "claudeAgent",
          providerInstanceId: null,
          adapterKey: "claudeAgent",
          runtimeMode: "full-access",
          status: "running",
          lastSeenAt: "2026-04-14T00:00:00.000Z",
          resumeCursor: {
            opaque: `resume-${threadId}`,
          },
          runtimePayload: null,
        }),
      );
    }

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));

    await waitFor(() => harness.stopSession.mock.calls.length === 1);
    await Effect.runPromise(drainFibers);

    expect(harness.stopSession.mock.calls.map(([request]) => request.threadId)).toEqual([
      idleThreadId,
    ]);
    expect(harness.stoppedThreadIds.has(backgroundThreadId)).toBe(false);
    const remaining = await runtime!.runPromise(
      repository.getByThreadId({ threadId: backgroundThreadId }),
    );
    expect(Option.isSome(remaining)).toBe(true);
  });

  it("keeps an idle agent that set a check-back, and clears ones whose runtime died with the server", async () => {
    const waitingThreadId = ThreadId.make("thread-reaper-check-back");
    const orphanThreadId = ThreadId.make("thread-reaper-check-back-orphan");
    const idleThreadId = ThreadId.make("thread-reaper-check-back-plain-idle");
    const now = "2026-01-01T00:00:00.000Z";
    const checkBack = (id: string, scheduledFor: string): OrchestrationCheckBack => ({
      id,
      participantId: null,
      scheduledFor,
      exact: true,
      recurring: false,
      durable: false,
    });
    const harness = await createHarness({
      // Only the waiting thread's Claude is still running.
      activeProviderSessions: [
        makeProviderSession({
          threadId: waitingThreadId,
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          status: "ready",
        }),
      ],
      readModel: makeReadModel([
        {
          id: waitingThreadId,
          session: {
            threadId: waitingThreadId,
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          // Due well after the sweep: stopping the runtime would cancel it.
          checkBacks: [checkBack("wake-1", "2999-01-01T00:00:00.000Z")],
        },
        {
          id: orphanThreadId,
          session: null,
          checkBacks: [checkBack("wake-2", "2999-01-01T00:00:00.000Z")],
        },
        {
          id: idleThreadId,
          session: {
            threadId: idleThreadId,
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    for (const threadId of [waitingThreadId, orphanThreadId, idleThreadId]) {
      await runtime!.runPromise(
        repository.upsert({
          threadId,
          providerName: "claudeAgent",
          providerInstanceId: null,
          adapterKey: "claudeAgent",
          runtimeMode: "full-access",
          status: "running",
          lastSeenAt: "2026-04-14T00:00:00.000Z",
          resumeCursor: { opaque: `resume-${threadId}` },
          runtimePayload: null,
        }),
      );
    }

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));

    // The orphan's runtime is gone: its check-back is cleared, with a note.
    await waitFor(() =>
      harness.dispatch.mock.calls.some(([command]) => command.type === "thread.check-backs.set"),
    );
    await Effect.runPromise(drainFibers);
    const commands = harness.dispatch.mock.calls.map(([command]) => command);
    expect(
      commands
        .filter((command) => command.type === "thread.check-backs.set")
        .map((command) => [command.threadId, command.checkBacks]),
    ).toEqual([[orphanThreadId, []]]);
    expect(
      commands.some(
        (command) =>
          command.type === "thread.activity.append" &&
          command.threadId === orphanThreadId &&
          command.activity.kind === "check-back.ended",
      ),
    ).toBe(true);
    // The sweep reaps the plain idle runtime and keeps the waiting agent's
    // for its check-back.
    await waitFor(() => harness.stoppedThreadIds.has(idleThreadId));
    expect(harness.stoppedThreadIds.has(waitingThreadId)).toBe(false);
  });

  it("reaps sessions with pending background tasks once the grace cap elapses", async () => {
    const threadId = ThreadId.make("thread-reaper-background-grace-elapsed");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      backgroundTaskGraceMs: 1_000,
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: null,
            pendingBackgroundTaskCount: 2,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "claudeAgent",
        providerInstanceId: null,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-background-grace-elapsed",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));

    await waitFor(() => harness.stopSession.mock.calls.length === 1);

    expect(harness.stopSession.mock.calls[0]?.[0]).toEqual({ threadId });
    expect(harness.stoppedThreadIds.has(threadId)).toBe(true);
  });

  it("does not reap sessions that are still within the inactivity threshold", async () => {
    const threadId = ThreadId.make("thread-reaper-fresh");
    const now = DateTime.formatIso(await Effect.runPromise(DateTime.now));
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "claudeAgent",
        providerInstanceId: null,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: now,
        resumeCursor: {
          opaque: "resume-fresh",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));
    await Effect.runPromise(drainFibers);

    expect(harness.stopSession).not.toHaveBeenCalled();
    const remaining = await runtime!.runPromise(repository.getByThreadId({ threadId }));
    expect(Option.isSome(remaining)).toBe(true);
  });

  it("skips persisted sessions that are already marked stopped", async () => {
    const threadId = ThreadId.make("thread-reaper-stopped");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "stopped",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "claudeAgent",
        providerInstanceId: null,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "stopped",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-stopped",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));
    await Effect.runPromise(drainFibers);

    expect(harness.stopSession).not.toHaveBeenCalled();
    const remaining = await runtime!.runPromise(repository.getByThreadId({ threadId }));
    expect(Option.isSome(remaining)).toBe(true);
  });

  it("reconciles stopped persisted sessions with stale active projections on startup", async () => {
    const threadId = ThreadId.make("thread-reaper-stopped-active-projection");
    const turnId = TurnId.make("turn-reaper-stopped-active-projection");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "running",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "claudeAgent",
        providerInstanceId: null,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "stopped",
        lastSeenAt: now,
        resumeCursor: {
          opaque: "resume-stopped-active-projection",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));

    await waitFor(() => harness.dispatch.mock.calls.length === 1);

    expect(harness.stopSession).not.toHaveBeenCalled();
    expectStoppedSessionProjection(harness.dispatch.mock.calls[0]?.[0], threadId);
  });

  it("stops fresh orphaned active projections on startup without waiting for inactivity", async () => {
    const threadId = ThreadId.make("thread-reaper-fresh-orphaned-active");
    const turnId = TurnId.make("turn-reaper-fresh-orphaned-active");
    const now = DateTime.formatIso(await Effect.runPromise(DateTime.now));
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "running",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "claudeAgent",
        providerInstanceId: null,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: now,
        resumeCursor: {
          opaque: "resume-fresh-orphaned-active",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));

    await waitFor(() => harness.stopSession.mock.calls.length === 1);

    expect(harness.stopSession.mock.calls[0]?.[0]).toEqual({ threadId });
    expectStoppedSessionProjection(harness.dispatch.mock.calls[0]?.[0], threadId);
  });

  it("continues reaping other sessions when one stop attempt fails", async () => {
    const failedThreadId = ThreadId.make("thread-reaper-stop-failure");
    const reapedThreadId = ThreadId.make("thread-reaper-stop-success");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: failedThreadId,
          session: {
            threadId: failedThreadId,
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
        {
          id: reapedThreadId,
          session: {
            threadId: reapedThreadId,
            status: "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
      stopSessionImplementation: (request) =>
        request.threadId === failedThreadId
          ? Effect.fail(
              new ProviderValidationError({
                operation: "ProviderSessionReaper.test",
                issue: "simulated stop failure",
              }),
            )
          : Effect.void,
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId: failedThreadId,
        providerName: "claudeAgent",
        providerInstanceId: null,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-failure",
        },
        runtimePayload: null,
      }),
    );
    await runtime!.runPromise(
      repository.upsert({
        threadId: reapedThreadId,
        providerName: "codex",
        providerInstanceId: null,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:01:00.000Z",
        resumeCursor: {
          opaque: "resume-success",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));

    await waitFor(() => harness.stopSession.mock.calls.length === 2);

    expect(harness.stopSession.mock.calls.map(([request]) => request.threadId)).toEqual([
      failedThreadId,
      reapedThreadId,
    ]);
  });

  it("continues reaping other sessions when one stop attempt defects", async () => {
    const defectThreadId = ThreadId.make("thread-reaper-stop-defect");
    const reapedThreadId = ThreadId.make("thread-reaper-stop-after-defect");
    const now = "2026-01-01T00:00:00.000Z";
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: defectThreadId,
          session: {
            threadId: defectThreadId,
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
        {
          id: reapedThreadId,
          session: {
            threadId: reapedThreadId,
            status: "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
        },
      ]),
      stopSessionImplementation: (request) =>
        request.threadId === defectThreadId
          ? Effect.die(new Error("simulated stop defect"))
          : Effect.void,
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));

    await runtime!.runPromise(
      repository.upsert({
        threadId: defectThreadId,
        providerName: "claudeAgent",
        providerInstanceId: null,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: {
          opaque: "resume-defect",
        },
        runtimePayload: null,
      }),
    );
    await runtime!.runPromise(
      repository.upsert({
        threadId: reapedThreadId,
        providerName: "codex",
        providerInstanceId: null,
        adapterKey: "codex",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:01:00.000Z",
        resumeCursor: {
          opaque: "resume-after-defect",
        },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));

    await waitFor(() => harness.stopSession.mock.calls.length === 2);

    expect(harness.stopSession.mock.calls.map(([request]) => request.threadId)).toEqual([
      defectThreadId,
      reapedThreadId,
    ]);
  });

  it("marks saved check-backs dormant when reaping an idle session", async () => {
    const threadId = ThreadId.make("thread-reaper-saved-check-back");
    const now = "2026-01-01T00:00:00.000Z";
    const savedJob: OrchestrationCheckBack = {
      id: "saved-job-reap",
      participantId: null,
      scheduledFor: "2999-01-01T00:00:00.000Z",
      exact: true,
      recurring: true,
      description: "Nightly check",
      durable: true,
    };
    const harness = await createHarness({
      readModel: makeReadModel([
        {
          id: threadId,
          session: {
            threadId,
            status: "ready",
            providerName: "claudeAgent",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          checkBacks: [savedJob],
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    await runtime!.runPromise(
      repository.upsert({
        threadId,
        providerName: "claudeAgent",
        providerInstanceId: null,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: { opaque: "resume-saved-check-back" },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));

    await waitFor(() =>
      harness.dispatch.mock.calls.some(([command]) => command.type === "thread.check-backs.set"),
    );
    await Effect.runPromise(drainFibers);
    const setCommand = harness.dispatch.mock.calls
      .map(([command]) => command)
      .find((command) => command.type === "thread.check-backs.set");
    expect(setCommand).toMatchObject({
      type: "thread.check-backs.set",
      threadId,
      checkBacks: [{ ...savedJob, dormant: true }],
    });
  });

  it("marks a non-slot room agent's saved check-backs dormant when reaping its idle runtime", async () => {
    const threadId = ThreadId.make("11111111-1111-4111-8111-111111111111");
    const astraId = ThreadParticipantId.make("22222222-2222-4222-8222-222222222222");
    const astraSessionKey = participantSessionKey(threadId, astraId);
    const now = "2026-01-01T00:00:00.000Z";
    const savedJob: OrchestrationCheckBack = {
      id: "saved-job-non-slot",
      participantId: astraId,
      scheduledFor: "2999-01-01T00:00:00.000Z",
      exact: true,
      recurring: true,
      description: "Astra nightly check",
      durable: true,
    };
    const harness = await createHarness({
      // Astra's runtime is alive and idle so the inactivity sweep (not startup orphan cleanup) reaps it.
      activeProviderSessions: [
        makeProviderSession({
          threadId: astraSessionKey,
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          status: "ready",
        }),
      ],
      readModel: makeReadModel([
        {
          id: threadId,
          // Primary agent (participantId: null) holds the slot, not Astra.
          session: {
            threadId,
            status: "ready",
            providerName: "codex",
            runtimeMode: "full-access",
            activeTurnId: null,
            lastError: null,
            updatedAt: now,
          },
          checkBacks: [savedJob],
        },
      ]),
    });
    const repository = await runtime!.runPromise(Effect.service(ProviderSessionRuntimeRepository));
    await runtime!.runPromise(
      repository.upsert({
        threadId: astraSessionKey,
        providerName: "claudeAgent",
        providerInstanceId: null,
        adapterKey: "claudeAgent",
        runtimeMode: "full-access",
        status: "running",
        lastSeenAt: "2026-04-14T00:00:00.000Z",
        resumeCursor: { opaque: "resume-non-slot-cb" },
        runtimePayload: null,
      }),
    );

    const reaper = await runtime!.runPromise(Effect.service(ProviderSessionReaper));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reaper.start().pipe(Scope.provide(scope)));

    await waitFor(() =>
      harness.dispatch.mock.calls.some(([command]) => command.type === "thread.check-backs.set"),
    );
    await Effect.runPromise(drainFibers);
    const setCommand = harness.dispatch.mock.calls
      .map(([command]) => command)
      .find((command) => command.type === "thread.check-backs.set");
    expect(setCommand).toMatchObject({
      type: "thread.check-backs.set",
      threadId,
      participantId: astraId,
      checkBacks: [{ ...savedJob, dormant: true }],
    });
  });
});
