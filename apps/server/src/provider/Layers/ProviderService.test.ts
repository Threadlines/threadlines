// @effect-diagnostics nodeBuiltinImport:off
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  ProviderApprovalDecision,
  ProviderExternalThreadListInput,
  ProviderRuntimeEvent,
  ProviderSendTurnInput,
  ProviderSession,
  ProviderStartReviewResult,
  ProviderTurnStartResult,
  RuntimeThreadGoalSnapshot,
} from "@threadlines/contracts";
import {
  ApprovalRequestId,
  EventId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionStartInput,
  SideTurnId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import { createModelSelection } from "@threadlines/shared/model";
import { participantSessionKey, sideSessionKey } from "@threadlines/shared/threadParticipants";
import { it, assert, vi } from "@effect/vitest";

import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import {
  ProviderAdapterProcessError,
  ProviderAdapterRequestError,
  ProviderAdapterSessionClosedError,
  ProviderAdapterSessionNotFoundError,
  ProviderSessionDirectoryPersistenceError,
  ProviderUnsupportedError,
  ProviderValidationError,
  type ProviderAdapterError,
} from "../Errors.ts";
import type {
  ProviderAdapterSessionStartInput,
  ProviderAdapterShape,
  ProviderSetThreadGoalInput,
  ProviderStopConfirmation,
  ProviderStoppedSessionHint,
} from "../Services/ProviderAdapter.ts";
import {
  ProviderAdapterRegistry,
  type ProviderAdapterRegistryShape,
} from "../Services/ProviderAdapterRegistry.ts";
import { ProviderService } from "../Services/ProviderService.ts";
import { ProviderSessionDirectory } from "../Services/ProviderSessionDirectory.ts";
import { makeProviderServiceLive } from "./ProviderService.ts";
import { ProjectInstructions } from "../Services/ProjectInstructions.ts";
import type { WorktreeAgentSetup } from "../../worktreePorts/WorktreePorts.ts";
import { NoOpProviderEventLoggers, ProviderEventLoggers } from "./ProviderEventLoggers.ts";
import { ProviderSessionDirectoryLive } from "./ProviderSessionDirectory.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderSessionRuntimeRepositoryLive } from "../../persistence/Layers/ProviderSessionRuntime.ts";
import { ProviderSessionRuntimeRepository } from "../../persistence/Services/ProviderSessionRuntime.ts";
import { projectNotesText } from "../../projectContext/projectNotesAccess.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../../persistence/Layers/Sqlite.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { AnalyticsService } from "../../telemetry/Services/AnalyticsService.ts";
import { closeWorktree } from "../../vcs/worktreeGate.ts";
import { makeAdapterRegistryMock } from "../testUtils/providerAdapterRegistryMock.ts";
import {
  ThreadSessionAdmission,
  ThreadSessionAdmissionPermissive,
} from "../Services/ThreadSessionAdmission.ts";
import { layer as SecretScrubberLive } from "../../secrets/SecretScrubber.ts";

/** The provider service with an empty registry of watched keys (SecretScrubber). */
const makeProviderServiceWithScrubber = (...args: Parameters<typeof makeProviderServiceLive>) =>
  makeProviderServiceLive(...args).pipe(Layer.provide(SecretScrubberLive));

const defaultServerSettingsLayer = ServerSettingsService.layerTest();

const asRequestId = (value: string): ApprovalRequestId => ApprovalRequestId.make(value);
const asEventId = (value: string): EventId => EventId.make(value);
const asThreadId = (value: string): ThreadId => ThreadId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const codexInstanceId = ProviderInstanceId.make("codex");
const claudeAgentInstanceId = ProviderInstanceId.make("claudeAgent");
const opencodeInstanceId = ProviderInstanceId.make("opencode");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_AGENT_DRIVER = ProviderDriverKind.make("claudeAgent");
const CURSOR_DRIVER = ProviderDriverKind.make("cursor");
const OPENCODE_DRIVER = ProviderDriverKind.make("opencode");

type LegacyProviderRuntimeEvent = {
  readonly type: string;
  readonly eventId: EventId;
  readonly provider: ProviderDriverKind;
  readonly createdAt: string;
  readonly threadId: ThreadId;
  readonly turnId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly requestId?: string | undefined;
  readonly payload?: unknown | undefined;
  readonly [key: string]: unknown;
};

function makeFakeCodexAdapter(
  provider: ProviderDriverKind = CODEX_DRIVER,
  options?: {
    /** Each start gets a start time of its own, as real runtimes do. */
    readonly distinctStarts?: boolean;
  },
) {
  let starts = 0;
  const sessions = new Map<ThreadId, ProviderSession>();
  const goals = new Map<ThreadId, RuntimeThreadGoalSnapshot>();
  const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());

  const startSession = vi.fn(
    (input: ProviderSessionStartInput): Effect.Effect<ProviderSession, ProviderAdapterError> =>
      Effect.sync(() => {
        starts += 1;
        const now =
          options?.distinctStarts === true
            ? new Date(Date.UTC(2026, 0, 1, 0, 0, starts)).toISOString()
            : "2026-01-01T00:00:00.000Z";
        const session: ProviderSession = {
          provider,
          ...(input.providerInstanceId !== undefined
            ? { providerInstanceId: input.providerInstanceId }
            : {}),
          status: "ready",
          runtimeMode: input.runtimeMode,
          threadId: input.threadId,
          resumeCursor: input.resumeCursor ?? {
            opaque: `resume-${String(input.threadId)}`,
          },
          cwd: input.cwd ?? process.cwd(),
          ...(input.roomTools === true ? { roomTools: true } : {}),
          createdAt: now,
          updatedAt: now,
        };
        sessions.set(session.threadId, session);
        return session;
      }),
  );

  const listExternalThreads = vi.fn((input: ProviderExternalThreadListInput) =>
    Effect.succeed({
      data: [
        {
          providerInstanceId: input.providerInstanceId,
          providerThreadId: "native-unlinked",
          sessionId: "session-unlinked",
          source: "cli" as const,
          name: "Unlinked session",
          preview: "An external Codex conversation",
          cwd: input.cwd,
          cliVersion: "0.145.0",
          createdAt: "2026-07-20T00:00:00.000Z",
          updatedAt: "2026-07-20T00:05:00.000Z",
          status: "idle" as const,
          canImport: true,
        },
      ],
    }),
  );

  const readExternalThread = vi.fn(
    (input: { readonly providerThreadId: string; readonly expectedCwd: string }) =>
      Effect.succeed({
        candidate: {
          providerInstanceId: codexInstanceId,
          providerThreadId: input.providerThreadId,
          sessionId: "session-unlinked",
          source: "cli" as const,
          name: "Unlinked session",
          preview: "An external Codex conversation",
          cwd: input.expectedCwd,
          cliVersion: "0.145.0",
          createdAt: "2026-07-20T00:00:00.000Z",
          updatedAt: "2026-07-20T00:05:00.000Z",
          status: "idle" as const,
          canImport: true,
        },
        messages: [],
      }),
  );

  const sendTurn = vi.fn(
    (
      input: ProviderSendTurnInput,
    ): Effect.Effect<ProviderTurnStartResult, ProviderAdapterError> => {
      if (!sessions.has(input.threadId)) {
        return Effect.fail(
          new ProviderAdapterSessionNotFoundError({
            provider,
            threadId: input.threadId,
          }),
        );
      }

      return Effect.succeed({
        threadId: input.threadId,
        turnId: TurnId.make(`turn-${String(input.threadId)}`),
      });
    },
  );

  const interruptTurn = vi.fn(
    (_threadId: ThreadId, _turnId?: TurnId): Effect.Effect<void, ProviderAdapterError> =>
      Effect.void,
  );

  const compactContext = vi.fn(
    (_threadId: ThreadId): Effect.Effect<void, ProviderAdapterError> => Effect.void,
  );

  const getThreadGoal = vi.fn(
    (threadId: ThreadId): Effect.Effect<RuntimeThreadGoalSnapshot | null, ProviderAdapterError> =>
      Effect.succeed(goals.get(threadId) ?? null),
  );

  const setThreadGoal = vi.fn(
    (
      input: ProviderSetThreadGoalInput,
    ): Effect.Effect<RuntimeThreadGoalSnapshot, ProviderAdapterError> =>
      Effect.sync(() => {
        const previous = goals.get(input.threadId);
        const now = "2026-01-01T00:00:00.000Z";
        const goal: RuntimeThreadGoalSnapshot = {
          objective: input.objective ?? previous?.objective ?? "default objective",
          status: input.status ?? previous?.status ?? "active",
          tokenBudget:
            input.tokenBudget !== undefined ? input.tokenBudget : (previous?.tokenBudget ?? null),
          tokensUsed: previous?.tokensUsed ?? 0,
          timeUsedSeconds: previous?.timeUsedSeconds ?? 0,
          createdAt: previous?.createdAt ?? now,
          updatedAt: now,
        };
        goals.set(input.threadId, goal);
        return goal;
      }),
  );

  const clearThreadGoal = vi.fn((threadId: ThreadId): Effect.Effect<void, ProviderAdapterError> =>
    Effect.sync(() => {
      goals.delete(threadId);
    }),
  );

  const startReview = vi.fn(
    (
      input: Parameters<NonNullable<ProviderAdapterShape<ProviderAdapterError>["startReview"]>>[0],
    ): Effect.Effect<ProviderStartReviewResult, ProviderAdapterError> =>
      Effect.succeed({
        threadId: input.threadId,
        turnId: asTurnId("review-turn-1"),
        reviewThreadId: "provider-review-thread-1",
        delivery: input.delivery ?? "inline",
      }),
  );

  const respondToRequest = vi.fn(
    (
      _threadId: ThreadId,
      _requestId: string,
      _decision: ProviderApprovalDecision,
    ): Effect.Effect<void, ProviderAdapterError> => Effect.void,
  );

  const respondToUserInput = vi.fn(
    (
      _threadId: ThreadId,
      _requestId: string,
      _answers: Record<string, unknown>,
    ): Effect.Effect<void, ProviderAdapterError> => Effect.void,
  );

  const stopSession = vi.fn((threadId: ThreadId): Effect.Effect<void, ProviderAdapterError> =>
    Effect.sync(() => {
      sessions.delete(threadId);
    }),
  );

  const listSessions = vi.fn((): Effect.Effect<ReadonlyArray<ProviderSession>> =>
    Effect.sync(() => Array.from(sessions.values())),
  );

  const hasSession = vi.fn((threadId: ThreadId): Effect.Effect<boolean> =>
    Effect.succeed(sessions.has(threadId)),
  );

  const readThread = vi.fn(
    (
      threadId: ThreadId,
    ): Effect.Effect<
      {
        threadId: ThreadId;
        turns: ReadonlyArray<{ id: TurnId; items: readonly [] }>;
      },
      ProviderAdapterError
    > =>
      Effect.succeed({
        threadId,
        turns: [{ id: asTurnId("turn-1"), items: [] }],
      }),
  );

  const rollbackThread = vi.fn(
    (
      threadId: ThreadId,
      _numTurns: number,
    ): Effect.Effect<{ threadId: ThreadId; turns: readonly [] }, ProviderAdapterError> =>
      Effect.succeed({ threadId, turns: [] }),
  );

  const deleteThread = vi.fn((threadId: ThreadId): Effect.Effect<void, ProviderAdapterError> =>
    Effect.sync(() => {
      sessions.delete(threadId);
    }),
  );

  const stopAll = vi.fn((): Effect.Effect<void, ProviderAdapterError> =>
    Effect.sync(() => {
      sessions.clear();
    }),
  );

  const adapter: ProviderAdapterShape<ProviderAdapterError> = {
    provider,
    capabilities: {
      sessionModelSwitch: "in-session",
      manualContextCompaction: "supported",
      reviewStart: provider === CODEX_DRIVER ? "supported" : "unsupported",
      threadGoals: provider === CODEX_DRIVER ? "supported" : "unsupported",
      ...(provider === OPENCODE_DRIVER ? { threadGoalBudget: "supported" as const } : {}),
      earlySessionStart: provider === CODEX_DRIVER ? "supported" : "unsupported",
    },
    // Like the real Claude adapter: it places the device note itself.
    ...(provider === CODEX_DRIVER ? {} : { sendsDeviceNote: true as const }),
    startSession,
    ...(provider === CODEX_DRIVER || provider === OPENCODE_DRIVER
      ? { listExternalThreads, readExternalThread }
      : {}),
    sendTurn,
    startReview,
    interruptTurn,
    compactContext,
    getThreadGoal,
    setThreadGoal,
    clearThreadGoal,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    readThread,
    rollbackThread,
    deleteThread,
    stopAll,
    get streamEvents() {
      return Stream.fromPubSub(runtimeEventPubSub);
    },
  };

  const emit = (event: LegacyProviderRuntimeEvent): void => {
    Effect.runSync(PubSub.publish(runtimeEventPubSub, event as unknown as ProviderRuntimeEvent));
  };

  const updateSession = (
    threadId: ThreadId,
    update: (session: ProviderSession) => ProviderSession,
  ): void => {
    const existing = sessions.get(threadId);
    if (!existing) {
      return;
    }
    sessions.set(threadId, update(existing));
  };

  return {
    adapter,
    emit,
    updateSession,
    startSession,
    listExternalThreads,
    readExternalThread,
    sendTurn,
    startReview,
    interruptTurn,
    compactContext,
    getThreadGoal,
    setThreadGoal,
    clearThreadGoal,
    respondToRequest,
    respondToUserInput,
    stopSession,
    listSessions,
    hasSession,
    readThread,
    rollbackThread,
    deleteThread,
    stopAll,
  };
}

const advanceTestClock = (ms: number) =>
  TestClock.adjust(`${ms} millis`).pipe(Effect.andThen(Effect.yieldNow));

const metricCount = (
  snapshots: ReadonlyArray<Metric.Metric.Snapshot>,
  id: string,
  attributes: Readonly<Record<string, string>>,
) =>
  snapshots
    .filter(
      (snapshot) =>
        snapshot.id === id &&
        Object.entries(attributes).every(([key, value]) => snapshot.attributes?.[key] === value),
    )
    .reduce(
      (sum, snapshot) => sum + ("count" in snapshot.state ? Number(snapshot.state.count) : 0),
      0,
    );

/**
 * How many times a counter or histogram with these attributes recorded
 * between two snapshots. Metrics live for the whole test file, so a metric
 * merely existing could have come from an earlier test.
 */
const recordedBetween = (
  before: ReadonlyArray<Metric.Metric.Snapshot>,
  after: ReadonlyArray<Metric.Metric.Snapshot>,
  id: string,
  attributes: Readonly<Record<string, string>>,
) => metricCount(after, id, attributes) - metricCount(before, id, attributes);

function makeProviderServiceLayer() {
  const codex = makeFakeCodexAdapter();
  const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
  const cursor = makeFakeCodexAdapter(CURSOR_DRIVER);
  const opencode = makeFakeCodexAdapter(OPENCODE_DRIVER);
  const registry = makeAdapterRegistryMock({
    [ProviderDriverKind.make("codex")]: codex.adapter,
    [ProviderDriverKind.make("claudeAgent")]: claude.adapter,
    [ProviderDriverKind.make("cursor")]: cursor.adapter,
    [ProviderDriverKind.make("opencode")]: opencode.adapter,
  });

  const providerAdapterLayer = Layer.succeed(ProviderAdapterRegistry, registry);
  const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
    Layer.provide(SqlitePersistenceMemory),
  );
  const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
  // The project's brief and General Chat membership; tests change them.
  const project = {
    brief: undefined as string | undefined,
    notes: [] as ReadonlyArray<{ readonly title: string; readonly summary: string }>,
    generalChatThreads: new Set<string>(),
    worktrees: new Map<string, WorktreeAgentSetup>(),
  };
  const projectInstructionsLayer = Layer.succeed(ProjectInstructions, {
    forSession: ({ canUseNoteTools }) =>
      Effect.sync(() =>
        project.notes.length > 0
          ? projectNotesText({ notes: project.notes, mode: "ask", canUseNoteTools })
          : project.brief,
      ),
    isGeneralChat: (sessionKey) => Effect.sync(() => project.generalChatThreads.has(sessionKey)),
    worktreeSetup: ({ cwd }) => Effect.sync(() => project.worktrees.get(cwd) ?? null),
  });

  const layer = it.layer(
    Layer.mergeAll(
      makeProviderServiceWithScrubber().pipe(
        Layer.provide(ThreadSessionAdmissionPermissive),
        Layer.provide(projectInstructionsLayer),
        Layer.provide(providerAdapterLayer),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provideMerge(AnalyticsService.layerTest),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      ),
      directoryLayer,

      runtimeRepositoryLayer,
      NodeServices.layer,
    ),
  );

  return {
    codex,
    claude,
    cursor,
    opencode,
    project,
    layer,
  };
}

it.effect("ProviderServiceLive catches stopAll failures during shutdown", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    codex.stopAll.mockImplementation(() =>
      Effect.fail(
        new ProviderAdapterRequestError({
          provider: String(CODEX_DRIVER),
          method: "stopAll",
          detail: "simulated stopAll failure",
        }),
      ),
    );
    const registry = makeAdapterRegistryMock({
      [CODEX_DRIVER]: codex.adapter,
    });
    const providerAdapterLayer = Layer.succeed(ProviderAdapterRegistry, registry);
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceMemory),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const providerLayer = Layer.mergeAll(
      makeProviderServiceWithScrubber().pipe(
        Layer.provide(ThreadSessionAdmissionPermissive),
        Layer.provide(providerAdapterLayer),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provideMerge(AnalyticsService.layerTest),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      ),
      directoryLayer,
      runtimeRepositoryLayer,
      NodeServices.layer,
    );
    const scope = yield* Scope.make();
    const runtimeServices = yield* Layer.build(providerLayer).pipe(Scope.provide(scope));

    yield* Effect.gen(function* () {
      yield* ProviderService;
    }).pipe(Effect.provide(runtimeServices));
    const closeExit = yield* Scope.close(scope, Exit.void).pipe(Effect.exit);

    assert.equal(Exit.isSuccess(closeExit), true);
    assert.equal(codex.stopAll.mock.calls.length, 1);
  }),
);

it.effect(
  "ProviderServiceLive allows enabled custom instances when legacy driver is disabled",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex_personal");
      const driverKind = CODEX_DRIVER;
      const codex = makeFakeCodexAdapter();
      const unsupported = () =>
        new ProviderUnsupportedError({
          provider: driverKind,
        });
      const registry: ProviderAdapterRegistryShape = {
        getByInstance: (requestedInstanceId) =>
          requestedInstanceId === instanceId
            ? Effect.succeed(codex.adapter)
            : Effect.fail(unsupported()),
        getInstanceInfo: (requestedInstanceId) =>
          requestedInstanceId === instanceId
            ? Effect.succeed({
                instanceId,
                driverKind,
                displayName: "Codex Personal",
                enabled: true,
                continuationIdentity: {
                  driverKind,
                  continuationKey: "codex:/Users/example/.codex",
                },
              })
            : Effect.fail(unsupported()),
        listInstances: () => Effect.succeed([instanceId]),
        listProviders: () => Effect.succeed([driverKind] as const),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
          PubSub.subscribe(pubsub),
        ),
      };
      const providerAdapterLayer = Layer.succeed(ProviderAdapterRegistry, registry);
      const serverSettingsLayer = ServerSettingsService.layerTest({
        providers: {
          codex: {
            enabled: false,
          },
        },
      });
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceMemory),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const providerLayer = makeProviderServiceWithScrubber().pipe(
        Layer.provide(ThreadSessionAdmissionPermissive),
        Layer.provide(providerAdapterLayer),
        Layer.provide(directoryLayer),
        Layer.provide(serverSettingsLayer),
        Layer.provide(AnalyticsService.layerTest),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      const session = yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        return yield* provider.startSession(asThreadId("thread-enabled-custom"), {
          provider: driverKind,
          providerInstanceId: instanceId,
          threadId: asThreadId("thread-enabled-custom"),
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(providerLayer));

      assert.equal(session.providerInstanceId, instanceId);
      assert.equal(codex.startSession.mock.calls.length, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ProviderServiceLive rejects new sessions for disabled custom instances", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("codex_personal");
    const driverKind = ProviderDriverKind.make("codex");
    const codex = makeFakeCodexAdapter();
    const unsupported = () =>
      new ProviderUnsupportedError({
        provider: ProviderDriverKind.make("codex"),
      });
    const registry: ProviderAdapterRegistryShape = {
      getByInstance: (requestedInstanceId) =>
        requestedInstanceId === instanceId
          ? Effect.succeed(codex.adapter)
          : Effect.fail(unsupported()),
      getInstanceInfo: (requestedInstanceId) =>
        requestedInstanceId === instanceId
          ? Effect.succeed({
              instanceId,
              driverKind,
              displayName: "Codex Personal",
              enabled: false,
              continuationIdentity: {
                driverKind,
                continuationKey: "codex:/Users/example/.codex",
              },
            })
          : Effect.fail(unsupported()),
      listInstances: () => Effect.succeed([instanceId]),
      listProviders: () => Effect.succeed([CODEX_DRIVER] as const),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
        PubSub.subscribe(pubsub),
      ),
    };
    const providerAdapterLayer = Layer.succeed(ProviderAdapterRegistry, registry);
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceMemory),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const providerLayer = makeProviderServiceWithScrubber().pipe(
      Layer.provide(ThreadSessionAdmissionPermissive),
      Layer.provide(providerAdapterLayer),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(AnalyticsService.layerTest),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );

    const failure = yield* Effect.flip(
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        return yield* provider.startSession(asThreadId("thread-disabled-instance"), {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: instanceId,
          threadId: asThreadId("thread-disabled-instance"),
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(providerLayer)),
    );

    assert.instanceOf(failure, ProviderValidationError);
    assert.include(failure.issue, "Provider instance 'codex_personal' is disabled");
    assert.equal(codex.startSession.mock.calls.length, 0);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const routing = makeProviderServiceLayer();

it.effect("ProviderServiceLive writes canonical events to the emitting thread segment", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    const canonicalEvents: ProviderRuntimeEvent[] = [];
    const canonicalThreadIds: Array<string | null> = [];
    const registry = makeAdapterRegistryMock({
      [ProviderDriverKind.make("codex")]: codex.adapter,
    });
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(SqlitePersistenceMemory),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
    const providerLayer = makeProviderServiceWithScrubber({
      canonicalEventLogger: {
        filePath: "memory://provider-canonical-events",
        write: (event, threadId) => {
          canonicalEvents.push(event as ProviderRuntimeEvent);
          canonicalThreadIds.push(threadId ?? null);
          return Effect.void;
        },
        close: () => Effect.void,
      },
    }).pipe(
      Layer.provide(ThreadSessionAdmissionPermissive),
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(AnalyticsService.layerTest),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );

    yield* Effect.gen(function* () {
      yield* ProviderService;
      yield* advanceTestClock(10);
      codex.emit({
        eventId: asEventId("evt-canonical-thread-segment"),
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-canonical-thread-segment"),
        createdAt: "2026-01-01T00:00:00.000Z",
        type: "turn.completed",
        payload: {
          state: "completed",
        },
      });
      yield* advanceTestClock(20);
    }).pipe(Effect.provide(providerLayer));

    assert.equal(canonicalEvents.length, 1);
    assert.equal(canonicalEvents[0]?.threadId, "thread-canonical-thread-segment");
    assert.deepEqual(canonicalThreadIds, ["thread-canonical-thread-segment"]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive records how long a sent turn waited for the agent's first output",
  () =>
    Effect.gen(function* () {
      const codex = makeFakeCodexAdapter();
      const recorded: Array<{
        readonly event: string;
        readonly properties: Readonly<Record<string, unknown>> | undefined;
      }> = [];
      const registry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("codex")]: codex.adapter,
      });
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceMemory),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const providerLayer = makeProviderServiceWithScrubber().pipe(
        Layer.provide(ThreadSessionAdmissionPermissive),
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(
          Layer.succeed(AnalyticsService, {
            record: (event, properties) => Effect.sync(() => recorded.push({ event, properties })),
            flush: Effect.void,
          }),
        ),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-turn-latency");
        const requestedAt = new Date(yield* Clock.currentTimeMillis).toISOString();
        // The message arrived, then the session had to start for it, which took 700ms.
        const startNormally = codex.startSession.getMockImplementation()!;
        codex.startSession.mockImplementationOnce((input) =>
          advanceTestClock(700).pipe(Effect.andThen(startNormally(input))),
        );
        yield* advanceTestClock(200);
        yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          threadId,
          runtimeMode: "full-access",
        });
        yield* advanceTestClock(300);
        const turn = yield* provider.sendTurn({
          threadId,
          input: "hello",
          requestedAt,
          handoffSteps: {
            queueMs: 100,
            prepareMs: 800,
            checkpointMs: 200,
            beforePrepareMs: 75,
            restoreMs: 10,
            buildRequestMs: 780,
            stageMs: 720,
            fallbackMs: 150,
          },
          roomAgentCount: 3,
          origin: "person",
          lane: "side",
          chatMessageCount: 42,
        });
        const turnEvent = (eventId: string) => ({
          eventId: asEventId(eventId),
          provider: ProviderDriverKind.make("codex"),
          threadId,
          turnId: turn.turnId,
          createdAt: "2026-01-01T00:00:00.000Z",
        });

        // Turn bookkeeping and the echoed message are not the agent answering.
        yield* advanceTestClock(1_000);
        codex.emit({ ...turnEvent("evt-latency-started"), type: "turn.started", payload: {} });
        codex.emit({
          ...turnEvent("evt-latency-user"),
          type: "item.started",
          itemId: "user-1",
          payload: { itemType: "user_message" },
        });
        yield* advanceTestClock(500);
        codex.emit({
          ...turnEvent("evt-latency-first"),
          type: "content.delta",
          itemId: "msg-1",
          payload: { streamKind: "assistant_text", delta: "Hi" },
        });
        yield* advanceTestClock(50);
        codex.emit({
          ...turnEvent("evt-latency-second"),
          type: "content.delta",
          itemId: "msg-1",
          payload: { streamKind: "assistant_text", delta: " there" },
        });
        yield* advanceTestClock(50);
      }).pipe(Effect.provide(providerLayer));

      const started = recorded.find((entry) => entry.event === "provider.session.started");
      assert.include(started?.properties, { sessionStartKind: "fresh", startMs: 700 });
      const sent = recorded.find((entry) => entry.event === "provider.turn.sent");
      assert.include(sent?.properties, { roomAgentCount: 3 });
      const samples = recorded.filter((entry) => entry.event === "provider.turn.first_output");
      assert.equal(samples.length, 1);
      const sample = samples[0]?.properties;
      assert.include(sample, {
        provider: "codex",
        sessionStarted: true,
        sessionStartKind: "fresh",
        agentStartMs: 700,
        origin: "person",
        lane: "side",
        roomAgentCount: 3,
        chatMessageCount: 42,
        attachmentCount: 0,
        handoffMs: 1_200,
        handoffBeforePrepareMs: 75,
        handoffRestoreMs: 10,
        handoffBuildRequestMs: 780,
        handoffStageMs: 720,
        handoffFallbackMs: 150,
        handoffRouteMs: 0,
        agentAcceptMs: 0,
      });
      const firstOutputMs = Number(sample?.firstOutputMs);
      assert.isAtLeast(firstOutputMs, 2_700);
      assert.isBelow(firstOutputMs, 2_800);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ProviderServiceLive reports a failure under the category the agent named", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    const recorded: Array<{
      readonly event: string;
      readonly properties: Readonly<Record<string, unknown>> | undefined;
    }> = [];
    const registry = makeAdapterRegistryMock({
      [ProviderDriverKind.make("codex")]: codex.adapter,
    });
    const directoryLayer = ProviderSessionDirectoryLive.pipe(
      Layer.provide(
        ProviderSessionRuntimeRepositoryLive.pipe(Layer.provide(SqlitePersistenceMemory)),
      ),
    );
    const providerLayer = makeProviderServiceWithScrubber().pipe(
      Layer.provide(ThreadSessionAdmissionPermissive),
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(
        Layer.succeed(AnalyticsService, {
          record: (event, properties) => Effect.sync(() => recorded.push({ event, properties })),
          flush: Effect.void,
        }),
      ),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );

    yield* Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-named-failure");
      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      const turn = yield* provider.sendTurn({ threadId, input: "hello" });
      const turnEvent = (eventId: string) => ({
        eventId: asEventId(eventId),
        provider: ProviderDriverKind.make("codex"),
        threadId,
        turnId: turn.turnId,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      yield* advanceTestClock(10);
      // The wording alone would read as a sign-in problem.
      codex.emit({
        ...turnEvent("evt-named-runtime-error"),
        type: "runtime.error",
        payload: {
          message: "Please sign in again",
          class: "provider_error",
          failureCategory: "rate_limit",
        },
      });
      codex.emit({
        ...turnEvent("evt-named-turn-failure"),
        type: "turn.completed",
        payload: {
          state: "failed",
          errorMessage: "Please sign in again",
          failureCategory: "rate_limit",
        },
      });
      yield* advanceTestClock(50);
    }).pipe(Effect.provide(providerLayer));

    const categoryOf = (event: string) =>
      recorded.find((entry) => entry.event === event)?.properties?.failureCategory;
    assert.equal(categoryOf("provider.runtime.error"), "rate_limit");
    assert.equal(categoryOf("provider.turn.failed"), "rate_limit");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive keeps custom instance ids out of fork telemetry, tags community agents, and counts active sessions on shutdown",
  () =>
    Effect.gen(function* () {
      const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      const communityDriver = ProviderDriverKind.make("acpRegistry");
      const community = makeFakeCodexAdapter(communityDriver);
      const workClaudeId = ProviderInstanceId.make("claudeAgent_acme_work");
      const communityInstanceId = ProviderInstanceId.make("acp_pi-acp");

      const recorded: Array<{
        readonly event: string;
        readonly properties: Readonly<Record<string, unknown>> | undefined;
      }> = [];

      const adaptersByInstance = new Map<
        ProviderInstanceId,
        {
          readonly adapter: ProviderAdapterShape<ProviderAdapterError>;
          readonly communityAgentId?: string;
        }
      >([
        [workClaudeId, { adapter: claude.adapter }],
        [communityInstanceId, { adapter: community.adapter, communityAgentId: "pi-acp" }],
      ]);

      const registry: ProviderAdapterRegistryShape = {
        getByInstance: (instanceId) => {
          const entry = adaptersByInstance.get(instanceId);
          return entry
            ? Effect.succeed(entry.adapter)
            : Effect.fail(
                new ProviderUnsupportedError({ provider: ProviderDriverKind.make(instanceId) }),
              );
        },
        getInstanceInfo: (instanceId) => {
          const entry = adaptersByInstance.get(instanceId);
          if (!entry) {
            return Effect.fail(
              new ProviderUnsupportedError({ provider: ProviderDriverKind.make(instanceId) }),
            );
          }
          return Effect.succeed({
            instanceId,
            driverKind: entry.adapter.provider,
            displayName: undefined,
            enabled: true,
            continuationIdentity: {
              driverKind: entry.adapter.provider,
              continuationKey: `${entry.adapter.provider}:instance:${instanceId}`,
            },
            ...(entry.communityAgentId !== undefined
              ? { communityAgentId: entry.communityAgentId }
              : {}),
          });
        },
        listInstances: () => Effect.succeed(Array.from(adaptersByInstance.keys())),
        listProviders: () => Effect.succeed([CLAUDE_AGENT_DRIVER, communityDriver]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), (pubsub) =>
          PubSub.subscribe(pubsub),
        ),
      };

      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(
          ProviderSessionRuntimeRepositoryLive.pipe(Layer.provide(SqlitePersistenceMemory)),
        ),
      );
      const providerLayer = makeProviderServiceWithScrubber().pipe(
        Layer.provide(ThreadSessionAdmissionPermissive),
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(
          Layer.succeed(AnalyticsService, {
            record: (event, properties) => Effect.sync(() => recorded.push({ event, properties })),
            flush: Effect.void,
          }),
        ),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        // 1. Fork from a custom-labeled Claude account onto a community agent.
        const forkedThreadId = asThreadId("thread-fork-privacy");
        yield* provider.startSession(forkedThreadId, {
          provider: communityDriver,
          providerInstanceId: communityInstanceId,
          threadId: forkedThreadId,
          modelSelection: createModelSelection(communityInstanceId, "gemini-4-argon"),
          runtimeMode: "full-access",
        });
        yield* provider.sendTurn({
          threadId: forkedThreadId,
          input: "continue here",
          modelSelection: createModelSelection(communityInstanceId, "gemini-4-argon"),
          telemetryContext: {
            kind: "thread_fork",
            sourceModelSelection: createModelSelection(workClaudeId, "claude-sonnet-4-6"),
            seedMode: "context-seed",
            includedMessageCount: 2,
            includedToolSummaryCount: 1,
            includedAttachmentCount: 0,
            omittedAttachmentCount: 0,
          },
        });

        // 2. Stop the session (keeps persisted binding), then force a failed-resume recovery.
        yield* provider.stopSession({ threadId: forkedThreadId });
        const startCommunity = community.startSession.getMockImplementation()!;
        community.startSession.mockImplementationOnce((input) =>
          startCommunity(input).pipe(Effect.map((session) => ({ ...session, resumeFailed: true }))),
        );
        yield* provider.sendTurn({
          threadId: forkedThreadId,
          input: "after restart",
          modelSelection: createModelSelection(communityInstanceId, "gemini-4-argon"),
        });

        // 3. A second thread is started and stopped so 2 bindings exist but only 1 session is active
        //    when ProviderService's scope finalizer runs stopAll.
        const stoppedThreadId = asThreadId("thread-already-stopped");
        yield* provider.startSession(stoppedThreadId, {
          provider: CLAUDE_AGENT_DRIVER,
          providerInstanceId: workClaudeId,
          threadId: stoppedThreadId,
          runtimeMode: "full-access",
        });
        yield* provider.stopSession({ threadId: stoppedThreadId });
      }).pipe(Effect.provide(providerLayer));

      const fork = recorded.find((entry) => entry.event === "thread.fork.created")?.properties;
      assert.include(fork, {
        sourceProvider: "claudeAgent",
        targetProvider: "acpRegistry",
        targetCommunityAgentId: "pi-acp",
        providerChanged: true,
        sourceModel: "claude-sonnet-4-6",
        targetModel: "gemini-4-argon",
      });
      assert.notInclude(JSON.stringify(fork), "acme");
      assert.notInclude(JSON.stringify(fork), "acp_pi-acp");

      const stoppedCommunity = recorded.find(
        (entry) =>
          entry.event === "provider.session.stopped" &&
          entry.properties?.provider === "acpRegistry",
      )?.properties;
      assert.include(stoppedCommunity, { provider: "acpRegistry", communityAgentId: "pi-acp" });

      const recovered = recorded.find(
        (entry) => entry.event === "provider.session.recovered",
      )?.properties;
      assert.include(recovered, {
        provider: "acpRegistry",
        communityAgentId: "pi-acp",
        strategy: "resume-thread",
        resumeFailed: true,
      });

      const stoppedAll = recorded.find(
        (entry) => entry.event === "provider.sessions.stopped_all",
      )?.properties;
      assert.deepStrictEqual(stoppedAll, { sessionCount: 1 });
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ProviderServiceLive keeps a turn the provider took when a write after it fails", () =>
  Effect.gen(function* () {
    const codex = makeFakeCodexAdapter();
    const registry = makeAdapterRegistryMock({
      [ProviderDriverKind.make("codex")]: codex.adapter,
    });
    const realDirectory = ProviderSessionDirectoryLive.pipe(
      Layer.provide(
        ProviderSessionRuntimeRepositoryLive.pipe(Layer.provide(SqlitePersistenceMemory)),
      ),
    );
    // The write that records the sent turn fails; every other write lands.
    const directoryLayer = Layer.effect(
      ProviderSessionDirectory,
      Effect.gen(function* () {
        const real = yield* ProviderSessionDirectory;
        return {
          ...real,
          upsert: (binding) =>
            binding.runtimePayload !== undefined &&
            (binding.runtimePayload as { lastRuntimeEvent?: unknown }).lastRuntimeEvent ===
              "provider.sendTurn"
              ? Effect.fail(
                  new ProviderSessionDirectoryPersistenceError({
                    operation: "upsert",
                    detail: "disk full in test harness",
                  }),
                )
              : real.upsert(binding),
        };
      }),
    ).pipe(Layer.provide(realDirectory));
    const providerLayer = makeProviderServiceWithScrubber().pipe(
      Layer.provide(ThreadSessionAdmissionPermissive),
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provideMerge(AnalyticsService.layerTest),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );

    const sent = yield* Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-write-fails");
      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      return yield* provider.sendTurn({ threadId, input: "hello" }).pipe(Effect.exit);
    }).pipe(Effect.provide(providerLayer));

    // The agent has the message: the turn is not reported as never started.
    assert.equal(Exit.isSuccess(sent), true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const makeEarlyStartHarness = (
  adapter: Partial<ProviderAdapterShape<ProviderAdapterError>> = {},
) => {
  const codex = makeFakeCodexAdapter();
  const recorded: Array<{
    readonly event: string;
    readonly properties: Readonly<Record<string, unknown>> | undefined;
  }> = [];
  const registry = makeAdapterRegistryMock({
    [ProviderDriverKind.make("codex")]: { ...codex.adapter, ...adapter },
  });
  const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
    Layer.provide(SqlitePersistenceMemory),
  );
  const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
  const layer = makeProviderServiceWithScrubber().pipe(
    Layer.provide(ThreadSessionAdmissionPermissive),
    Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
    Layer.provide(directoryLayer),
    Layer.provide(defaultServerSettingsLayer),
    Layer.provide(
      Layer.succeed(AnalyticsService, {
        record: (event, properties) => Effect.sync(() => recorded.push({ event, properties })),
        flush: Effect.void,
      }),
    ),
    Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
  );
  const earlyInput = (threadId: ThreadId, cwd = "/tmp/project") => ({
    provider: ProviderDriverKind.make("codex"),
    providerInstanceId: codexInstanceId,
    threadId,
    cwd,
    runtimeMode: "full-access" as const,
  });
  return { codex, recorded, layer, earlyInput };
};

it.effect(
  "ProviderServiceLive stops an early session nobody used once typing stops, and never resumes it",
  () =>
    Effect.gen(function* () {
      const { codex, recorded, layer, earlyInput } = makeEarlyStartHarness();
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-early-unused");
        assert.equal(yield* provider.startEarlySession(threadId, earlyInput(threadId)), "started");
        yield* advanceTestClock(10);
        assert.equal(yield* provider.isEarlySession(threadId), true);
        // Still typing a minute later: the same session, renewed.
        yield* advanceTestClock(60_000);
        assert.equal(yield* provider.startEarlySession(threadId, earlyInput(threadId)), "renewed");
        assert.equal(codex.startSession.mock.calls.length, 1);

        // Three minutes without a sign of typing.
        yield* advanceTestClock(3 * 60_000 + 30_000);
        assert.equal(codex.stopSession.mock.calls.length, 1);
        assert.deepInclude(
          recorded.find((entry) => entry.event === "provider.session.early_unused")?.properties,
          { reason: "idle" },
        );

        // Nothing used its conversation, so the next start begins fresh.
        yield* provider.startSession(threadId, earlyInput(threadId));
        assert.equal(codex.startSession.mock.calls.length, 2);
        assert.equal(codex.startSession.mock.calls[1]?.[0]?.resumeCursor, undefined);
        assert.equal(yield* provider.isEarlySession(threadId), false);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive keeps an early session something used, and limits and blocks early starts",
  () =>
    Effect.gen(function* () {
      const { codex, layer, earlyInput } = makeEarlyStartHarness();
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const used = asThreadId("thread-early-used");
        const second = asThreadId("thread-early-second");
        assert.equal(yield* provider.startEarlySession(used, earlyInput(used)), "started");
        assert.equal(
          yield* provider.startEarlySession(second, earlyInput(second, "/tmp/other")),
          "started",
        );
        // Two waiting already.
        const third = asThreadId("thread-early-third");
        assert.equal(yield* provider.startEarlySession(third, earlyInput(third)), "limit");

        // A goal (not a message) uses the first one: it is the thread's now.
        yield* advanceTestClock(10);
        yield* provider.setThreadGoal({ threadId: used, objective: "Ship it" });
        assert.equal(yield* provider.isEarlySession(used), false);

        // The second started work on its own: stopped, and its checkout blocked.
        yield* provider.abandonEarlySession({ threadId: second, reason: "turn_started" });
        assert.deepEqual(
          codex.stopSession.mock.calls.map(([threadId]) => threadId),
          [second],
        );
        const sameCheckout = asThreadId("thread-early-same-checkout");
        assert.equal(
          yield* provider.startEarlySession(sameCheckout, earlyInput(sameCheckout, "/tmp/other")),
          "blocked",
        );

        // Long after typing stopped, only unused sessions would be stopped.
        yield* advanceTestClock(10 * 60_000);
        assert.deepEqual(
          codex.stopSession.mock.calls.map(([threadId]) => threadId),
          [second],
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive keeps one start per agent at a time, and stops an early start given up mid-start",
  () =>
    Effect.gen(function* () {
      const { codex, layer, earlyInput } = makeEarlyStartHarness();
      const startNormally = codex.startSession.getMockImplementation()!;
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        // A start that takes its time.
        const finishStart = yield* Deferred.make<void>();
        codex.startSession.mockImplementationOnce((input) =>
          Deferred.await(finishStart).pipe(Effect.andThen(startNormally(input))),
        );
        const slow = asThreadId("thread-early-slow");
        assert.equal(yield* provider.startEarlySession(slow, earlyInput(slow)), "started");
        let adopted = false;
        const adoptFiber = yield* provider.adoptEarlySession(slow).pipe(
          Effect.tap(() => Effect.sync(() => (adopted = true))),
          Effect.forkChild,
        );
        // A foreground turn can wait for all five minutes of Codex instruction loading.
        yield* advanceTestClock(300_000);
        assert.equal(adopted, false);
        // Whoever adopts it meanwhile is waiting on that instance's launch.
        assert.equal(yield* provider.earlyStartInFlight(slow), codexInstanceId);
        yield* Deferred.succeed(finishStart, undefined);
        const session = yield* Fiber.join(adoptFiber);
        assert.equal(session?.threadId, slow);
        assert.equal(codex.startSession.mock.calls.length, 1);
        assert.equal(yield* provider.earlyStartInFlight(slow), undefined);

        // Given up while still starting: nothing is left running.
        const stuck = yield* Deferred.make<void>();
        codex.startSession.mockImplementationOnce((input) =>
          Deferred.await(stuck).pipe(Effect.andThen(startNormally(input))),
        );
        const asking = asThreadId("thread-early-asking");
        assert.equal(
          yield* provider.startEarlySession(asking, earlyInput(asking, "/tmp/asking")),
          "started",
        );
        yield* advanceTestClock(10);
        yield* provider.abandonEarlySession({ threadId: asking, reason: "asked_user" });
        const live = yield* provider.listSessions();
        assert.equal(
          live.some((entry) => entry.threadId === asking),
          false,
        );
        const again = asThreadId("thread-early-asking-again");
        assert.equal(
          yield* provider.startEarlySession(again, earlyInput(again, "/tmp/asking")),
          "blocked",
        );

        // Stop while a message waits on a launch. A new message can use
        // the same key without waiting for the abandoned start.
        const cancelled = asThreadId("thread-early-cancelled");
        codex.startSession.mockImplementationOnce(() => Effect.never);
        assert.equal(
          yield* provider.startEarlySession(cancelled, earlyInput(cancelled)),
          "started",
        );
        const waiter = yield* provider.adoptEarlySession(cancelled).pipe(Effect.forkChild);
        yield* advanceTestClock(10);
        yield* Fiber.interrupt(waiter);
        assert.equal(yield* provider.earlyStartInFlight(cancelled), undefined);
        assert.equal(
          yield* provider.startEarlySession(cancelled, earlyInput(cancelled)),
          "started",
        );
        assert.equal((yield* provider.adoptEarlySession(cancelled))?.threadId, cancelled);

        // An ordinary start holds the key while it starts: typing meanwhile
        // starts nothing more.
        const finishOrdinary = yield* Deferred.make<void>();
        codex.startSession.mockImplementationOnce((input) =>
          Deferred.await(finishOrdinary).pipe(Effect.andThen(startNormally(input))),
        );
        const startsBefore = codex.startSession.mock.calls.length;
        const ordinary = asThreadId("thread-ordinary-slow");
        const ordinaryStart = yield* provider
          .startSession(ordinary, earlyInput(ordinary, "/tmp/ordinary"))
          .pipe(Effect.forkChild);
        yield* advanceTestClock(10);
        assert.equal(
          yield* provider.startEarlySession(ordinary, earlyInput(ordinary, "/tmp/ordinary")),
          "busy",
        );
        yield* Deferred.succeed(finishOrdinary, undefined);
        yield* Fiber.join(ordinaryStart);
        assert.equal(codex.startSession.mock.calls.length, startsBefore + 1);
        assert.equal(yield* provider.isEarlySession(ordinary), false);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive withholds what an early session says until it is used, and stops one working alone",
  () =>
    Effect.gen(function* () {
      const { codex, layer, earlyInput } = makeEarlyStartHarness();
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const delivered = yield* Ref.make<Array<string>>([]);
        const consumer = yield* Stream.runForEach(provider.streamEvents, (event) =>
          Ref.update(delivered, (current) => [...current, event.eventId]),
        ).pipe(Effect.forkChild);
        yield* advanceTestClock(10);
        const eventOf = (threadId: ThreadId, eventId: string) => ({
          eventId: asEventId(eventId),
          provider: CODEX_DRIVER,
          threadId,
          createdAt: "2026-01-01T00:00:00.000Z",
        });

        const used = asThreadId("thread-early-held");
        assert.equal(yield* provider.startEarlySession(used, earlyInput(used)), "started");
        yield* advanceTestClock(10);
        codex.emit({
          ...eventOf(used, "evt-early-state"),
          type: "session.state.changed",
          payload: { state: "ready" },
        });
        codex.emit({
          ...eventOf(used, "evt-early-warning"),
          type: "runtime.warning",
          payload: { message: "An MCP server failed to start." },
        });
        yield* advanceTestClock(10);
        assert.deepEqual(yield* Ref.get(delivered), []);

        // Used: its warning reaches the thread, and nothing else it said early.
        yield* provider.sendTurn({ threadId: used, input: "hello" });
        yield* advanceTestClock(10);
        assert.deepEqual(yield* Ref.get(delivered), ["evt-early-warning"]);

        // One that starts work on its own is stopped, and its turn never shows.
        const alone = asThreadId("thread-early-alone");
        assert.equal(
          yield* provider.startEarlySession(alone, earlyInput(alone, "/tmp/alone")),
          "started",
        );
        yield* advanceTestClock(10);
        codex.emit({
          ...eventOf(alone, "evt-early-turn"),
          type: "turn.started",
          turnId: "turn-alone",
          payload: {},
        });
        yield* advanceTestClock(10);
        assert.deepEqual(
          codex.stopSession.mock.calls.map(([threadId]) => threadId),
          [alone],
        );
        const sameCheckout = asThreadId("thread-early-alone-again");
        assert.equal(
          yield* provider.startEarlySession(sameCheckout, earlyInput(sameCheckout, "/tmp/alone")),
          "blocked",
        );
        assert.deepEqual(yield* Ref.get(delivered), ["evt-early-warning"]);
        yield* Fiber.interrupt(consumer);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive stops an early session given up while something else holds its agent",
  () =>
    Effect.gen(function* () {
      const { codex, layer, earlyInput } = makeEarlyStartHarness();
      const listNormally = codex.listSessions.getMockImplementation()!;
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-early-key-held");
        assert.equal(yield* provider.startEarlySession(threadId, earlyInput(threadId)), "started");
        yield* advanceTestClock(10);

        // A request that brings the agent back holds it for a while.
        const finishRecovery = yield* Deferred.make<void>();
        codex.hasSession.mockImplementationOnce(() => Effect.succeed(false));
        codex.listSessions.mockImplementationOnce(() =>
          Deferred.await(finishRecovery).pipe(Effect.andThen(listNormally())),
        );
        const interrupt = yield* provider
          .interruptTurn({ threadId })
          .pipe(Effect.exit, Effect.forkChild);
        yield* advanceTestClock(10);

        // Meanwhile the early agent starts work on its own: once the agent
        // is free again, it is stopped.
        codex.emit({
          eventId: asEventId("evt-early-turn-held"),
          provider: CODEX_DRIVER,
          threadId,
          createdAt: "2026-01-01T00:00:00.000Z",
          type: "turn.started",
          turnId: "turn-held",
          payload: {},
        });
        yield* advanceTestClock(10);
        assert.equal(codex.stopSession.mock.calls.length, 0);
        yield* Deferred.succeed(finishRecovery, undefined);
        yield* Fiber.join(interrupt);
        yield* advanceTestClock(10);
        assert.deepEqual(
          codex.stopSession.mock.calls.map(([stopped]) => stopped),
          [threadId],
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ProviderServiceLive brings an exited early session's agent back as the thread's", () =>
  Effect.gen(function* () {
    const { codex, layer, earlyInput } = makeEarlyStartHarness();
    yield* Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-early-exited");
      yield* provider.startSession(threadId, {
        ...earlyInput(threadId),
        resumeCursor: { opaque: "conversation-1" },
      });
      yield* provider.stopSession({ threadId });
      assert.equal(yield* provider.startEarlySession(threadId, earlyInput(threadId)), "started");
      yield* advanceTestClock(10);

      // The early runtime exits on its own; a request brings the agent back.
      yield* codex.adapter.stopSession(threadId);
      yield* provider.interruptTurn({ threadId }).pipe(Effect.exit);
      assert.equal(codex.startSession.mock.calls.length, 3);
      assert.equal(yield* provider.isEarlySession(threadId), false);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive leaves a conversation an early start can't reopen to the agent's next use",
  () =>
    Effect.gen(function* () {
      const { codex, layer, earlyInput } = makeEarlyStartHarness();
      const startNormally = codex.startSession.getMockImplementation()!;
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-early-gone");
        const conversation = { opaque: "conversation-1" };
        yield* provider.startSession(threadId, {
          ...earlyInput(threadId),
          resumeCursor: conversation,
        });
        yield* provider.stopSession({ threadId });

        // The provider lost the conversation: it would quietly start a new one.
        codex.startSession.mockImplementationOnce((input) =>
          input.resumePolicy === "required"
            ? Effect.fail(
                new ProviderAdapterProcessError({
                  provider: CODEX_DRIVER,
                  threadId: input.threadId,
                  detail: "The conversation is gone.",
                }),
              )
            : startNormally({ ...input, resumeCursor: { opaque: "fresh-conversation" } }),
        );
        assert.equal(yield* provider.startEarlySession(threadId, earlyInput(threadId)), "started");
        yield* advanceTestClock(10);
        const live = yield* provider.listSessions();
        assert.equal(
          live.some((entry) => entry.threadId === threadId),
          false,
        );

        // The next use brings the agent back on the same conversation, as it
        // would have, and nothing the failed start left hides that agent.
        yield* provider.compactContext({ threadId });
        assert.equal(codex.startSession.mock.calls.length, 3);
        assert.deepEqual(codex.startSession.mock.calls[2]?.[0]?.resumeCursor, conversation);
        assert.equal(codex.startSession.mock.calls[2]?.[0]?.resumePolicy, undefined);
        assert.equal(yield* provider.isEarlySession(threadId), false);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("no agent starts or warms up in a worktree while it is being cleared", () =>
  Effect.gen(function* () {
    const warmUps = vi.fn((_input: unknown) => Effect.void);
    const { codex, layer, earlyInput } = makeEarlyStartHarness({
      standbyPoolScope: "thread",
      warmUpStandby: warmUps,
      discardStandby: () => Effect.void,
    });
    yield* Effect.gen(function* () {
      const provider = yield* ProviderService;
      const opened = yield* Deferred.make<void>();
      const clearing = yield* Effect.forkChild(
        closeWorktree("/tmp/being-cleared", Deferred.await(opened), Effect.die("already in use")),
      );
      yield* Effect.yieldNow;

      const inWorktree = (name: string) =>
        earlyInput(asThreadId(name), "/tmp/being-cleared/apps/web");
      const turn = yield* Effect.forkChild(
        provider.startSession(asThreadId("turn"), inWorktree("turn")),
      );
      yield* provider.startEarlySession(asThreadId("typing"), inWorktree("typing"));
      const focus = yield* Effect.forkChild(
        provider.warmUpStandby!(asThreadId("focus"), inWorktree("focus")),
      );
      yield* provider.startSession(
        asThreadId("elsewhere"),
        earlyInput(asThreadId("elsewhere"), "/tmp/being-cleared-not"),
      );
      yield* advanceTestClock(10);
      assert.deepEqual(
        codex.startSession.mock.calls.map(([input]) => input.threadId),
        ["elsewhere"],
      );
      assert.equal(warmUps.mock.calls.length, 0);

      yield* Deferred.succeed(opened, undefined);
      yield* Fiber.join(clearing);
      yield* Fiber.join(turn);
      yield* Fiber.join(focus);
      yield* advanceTestClock(10);
      assert.deepEqual(codex.startSession.mock.calls.map(([input]) => input.threadId).toSorted(), [
        "elsewhere",
        "turn",
        "typing",
      ]);
      assert.equal(warmUps.mock.calls.length, 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "noteExtensionsChanged retires waiting early sessions without blocking future early starts",
  () =>
    Effect.gen(function* () {
      const codex = makeFakeCodexAdapter();
      let noted = 0;
      const codexWithNotes = {
        ...codex.adapter,
        noteExtensionsChanged: () =>
          Effect.sync(() => {
            noted += 1;
          }),
      };
      const registry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("codex")]: codexWithNotes,
      });
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceMemory),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const layer = makeProviderServiceWithScrubber().pipe(
        Layer.provide(ThreadSessionAdmissionPermissive),
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(
          Layer.succeed(AnalyticsService, {
            record: () => Effect.void,
            flush: Effect.void,
          }),
        ),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-early-ext");
        const nextThreadId = asThreadId("thread-early-ext-2");
        const earlyInput = (id: ThreadId) => ({
          threadId: id,
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          cwd: "/tmp/early-ext",
          runtimeMode: "full-access" as const,
        });

        assert.equal(yield* provider.startEarlySession(threadId, earlyInput(threadId)), "started");
        yield* advanceTestClock(10);
        assert.equal(yield* provider.isEarlySession(threadId), true);

        yield* provider.noteExtensionsChanged({
          providerInstanceId: codexInstanceId,
        });

        assert.equal(noted, 1);
        assert.equal(codex.stopSession.mock.calls.length, 1);
        assert.equal(
          (yield* provider.listSessions()).some((entry) => entry.threadId === threadId),
          false,
        );

        // Future early starts in the same checkout must NOT be blocked.
        assert.equal(
          yield* provider.startEarlySession(nextThreadId, earlyInput(nextThreadId)),
          "started",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive replaces a waiting early session on mode mismatch and enforces resume-only early starts",
  () =>
    Effect.gen(function* () {
      const { codex, layer, earlyInput } = makeEarlyStartHarness();
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-early-mode-switch");
        assert.equal(
          yield* provider.startEarlySession(threadId, {
            ...earlyInput(threadId),
            interactionMode: "default",
          }),
          "started",
        );
        yield* advanceTestClock(10);
        assert.equal(codex.startSession.mock.calls.length, 1);

        // Switching to plan mode replaces the waiting early session without blocking the checkout.
        assert.equal(
          yield* provider.startEarlySession(threadId, {
            ...earlyInput(threadId),
            interactionMode: "plan",
          }),
          "started",
        );
        yield* advanceTestClock(10);
        assert.equal(codex.stopSession.mock.calls.length, 1);
        assert.equal(codex.startSession.mock.calls.length, 2);
        assert.equal(codex.startSession.mock.calls[1]?.[0]?.interactionMode, "plan");
      }).pipe(Effect.provide(layer));

      // Resume-only adapters refuse early starts without a cursor and allow them with a cursor.
      const resumeOnlyCodex = makeFakeCodexAdapter();
      const resumeOnlyAdapter = {
        ...resumeOnlyCodex.adapter,
        capabilities: {
          ...resumeOnlyCodex.adapter.capabilities,
          earlySessionStart: "resume-only" as const,
        },
      };
      const resumeOnlyRegistry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("codex")]: resumeOnlyAdapter,
      });
      const resumeOnlyRuntimeRepo = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceMemory),
      );
      const resumeOnlyDirectory = ProviderSessionDirectoryLive.pipe(
        Layer.provide(resumeOnlyRuntimeRepo),
      );
      const resumeOnlyLayer = makeProviderServiceWithScrubber().pipe(
        Layer.provide(ThreadSessionAdmissionPermissive),
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, resumeOnlyRegistry)),
        Layer.provide(resumeOnlyDirectory),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(
          Layer.succeed(AnalyticsService, {
            record: () => Effect.void,
            flush: Effect.void,
          }),
        ),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const freshThread = asThreadId("thread-resume-only-fresh");
        assert.equal(
          yield* provider.startEarlySession(freshThread, earlyInput(freshThread)),
          "unsupported",
        );
        assert.equal(resumeOnlyCodex.startSession.mock.calls.length, 0);

        const existingThread = asThreadId("thread-resume-only-existing");
        assert.equal(
          yield* provider.startEarlySession(existingThread, {
            ...earlyInput(existingThread),
            resumeCursor: { threadId: "existing-provider-thread" },
          }),
          "started",
        );
        yield* advanceTestClock(10);
        assert.equal(resumeOnlyCodex.startSession.mock.calls.length, 1);
        assert.equal(resumeOnlyCodex.startSession.mock.calls[0]?.[0]?.resumePolicy, "required");
      }).pipe(Effect.provide(resumeOnlyLayer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive shares the 2-slot early/standby cap, respects blocked checkouts, and filters poolOnly standbys",
  () =>
    Effect.gen(function* () {
      const codex = makeFakeCodexAdapter();
      const codexWarmUps: Array<{
        readonly threadId: ThreadId;
        readonly poolOnly?: boolean;
        readonly resumeCursor?: unknown;
      }> = [];
      const claudeKind = ProviderDriverKind.make("claudeAgent");
      const claudeWarmUp = vi.fn(() => Effect.void);
      const codexDiscards: Array<ThreadId | "pool"> = [];
      const pooledFx = makeFakeCodexAdapter();
      const fxWarmUps: Array<{
        readonly threadId: ThreadId;
        readonly poolOnly?: boolean;
        readonly projectInstructions?: string;
      }> = [];
      const fxDiscards: Array<ThreadId | "pool"> = [];
      const fxDriver = ProviderDriverKind.make("fx");
      const fxInstanceId = ProviderInstanceId.make("fx");
      const registry = makeAdapterRegistryMock({
        [claudeKind]: {
          ...makeFakeCodexAdapter(claudeKind).adapter,
          warmUpStandby: claudeWarmUp,
          discardStandby: () => Effect.void,
        },
        [ProviderDriverKind.make("codex")]: {
          ...codex.adapter,
          standbyPoolScope: "thread" as const,
          warmUpStandby: (input) =>
            Effect.sync(() => {
              codexWarmUps.push({
                threadId: input.threadId,
                resumeCursor: input.resumeCursor,
                ...(input.poolOnly ? { poolOnly: true } : {}),
              });
            }),
          discardStandby: (key) =>
            Effect.sync(() => {
              codexDiscards.push(key);
            }),
        },
        [fxDriver]: {
          ...pooledFx.adapter,
          provider: fxDriver,
          capabilities: { ...pooledFx.adapter.capabilities, earlySessionStart: "unsupported" },
          standbyPoolScope: "process" as const,
          warmUpStandby: (input) =>
            Effect.sync(() => {
              fxWarmUps.push({
                threadId: input.threadId,
                ...(input.poolOnly ? { poolOnly: true } : {}),
                ...(input.projectInstructions !== undefined
                  ? { projectInstructions: input.projectInstructions }
                  : {}),
              });
            }),
          discardStandby: (key) =>
            Effect.sync(() => {
              fxDiscards.push(key);
            }),
        },
      });
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceMemory),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const layer = makeProviderServiceWithScrubber().pipe(
        Layer.provide(ThreadSessionAdmissionPermissive),
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provideMerge(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(
          Layer.succeed(AnalyticsService, {
            record: () => Effect.void,
            flush: Effect.void,
          }),
        ),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const t1 = asThreadId("thread-budget-1");
        const t2 = asThreadId("thread-budget-2");
        const t3 = asThreadId("thread-budget-3");

        const directory = yield* ProviderSessionDirectory;
        const savedClaude = asThreadId("saved-claude");
        const savedCodex = asThreadId("saved-codex");
        const cursor = { threadId: "existing-provider-thread" };
        yield* directory.upsert({
          threadId: savedClaude,
          provider: claudeKind,
          providerInstanceId: claudeAgentInstanceId,
          resumeCursor: { resume: "existing-claude" },
        });
        yield* directory.upsert({
          threadId: savedCodex,
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          resumeCursor: cursor,
        });
        const focus = { cwd: "/tmp/idle", runtimeMode: "full-access" as const };
        yield* provider.warmUpStandby!(savedCodex, {
          ...focus,
          threadId: savedCodex,
          providerInstanceId: codexInstanceId,
        });
        assert.deepEqual(codexWarmUps.pop()?.resumeCursor, cursor);
        yield* provider.warmUpStandby!(savedClaude, {
          ...focus,
          threadId: savedClaude,
          providerInstanceId: claudeAgentInstanceId,
        });
        assert.equal(claudeWarmUp.mock.calls.length, 0);
        yield* provider.discardStandbysForCwd!(focus.cwd);
        assert.deepEqual(codexDiscards.splice(0), [savedCodex]);

        const switched = asThreadId("thread-budget-switch");
        yield* provider.warmUpStandby!(switched, {
          ...focus,
          threadId: switched,
          providerInstanceId: codexInstanceId,
        });
        assert.equal(codexWarmUps.pop()?.threadId, switched);
        yield* provider.startSession(switched, {
          ...focus,
          threadId: switched,
          provider: claudeKind,
          providerInstanceId: claudeAgentInstanceId,
        });
        assert.deepEqual(codexDiscards.splice(0), [switched]);

        // poolOnly skips thread-scoped Codex without burning a budget slot, and runs on pooled fx.
        yield* provider.warmUpStandby!(t1, {
          threadId: t1,
          providerInstanceId: codexInstanceId,
          cwd: "/tmp/budget-a",
          runtimeMode: "full-access",
          poolOnly: true,
        });
        assert.equal(codexWarmUps.length, 0);

        yield* provider.warmUpStandby!(t1, {
          threadId: t1,
          providerInstanceId: fxInstanceId,
          cwd: "/tmp/budget-a",
          runtimeMode: "full-access",
          poolOnly: true,
        });
        assert.equal(fxWarmUps.length, 1);
        assert.equal(fxWarmUps[0]?.poolOnly, true);
        assert.isUndefined(fxWarmUps[0]?.projectInstructions);

        // Starting 1 early session + renewing it keeps the sibling fx standby alive.
        assert.equal(
          yield* provider.startEarlySession(t1, {
            threadId: t1,
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: codexInstanceId,
            cwd: "/tmp/budget-a",
            runtimeMode: "full-access",
          }),
          "started",
        );
        yield* advanceTestClock(10);
        assert.equal(
          yield* provider.startEarlySession(t1, {
            threadId: t1,
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: codexInstanceId,
            cwd: "/tmp/budget-a",
            runtimeMode: "full-access",
          }),
          "renewed",
        );
        assert.deepEqual(fxDiscards, []);

        // Starting a 2nd waiting early session evicts the oldest idle standby (fx pool) to stay <= 2.
        assert.equal(
          yield* provider.startEarlySession(t2, {
            threadId: t2,
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: codexInstanceId,
            cwd: "/tmp/budget-b",
            runtimeMode: "full-access",
          }),
          "started",
        );
        assert.deepEqual(fxDiscards, ["pool"]);
        yield* advanceTestClock(10);
        assert.equal(
          (codex.startSession.mock.calls[0]?.[0] as { readonly speculativeEarlyStart?: boolean })
            ?.speculativeEarlyStart,
          true,
        );

        // With 2 waiting early sessions already occupying the shared cap, new standby is skipped.
        yield* provider.warmUpStandby!(t3, {
          threadId: t3,
          providerInstanceId: codexInstanceId,
          cwd: "/tmp/budget-c",
          runtimeMode: "full-access",
        });
        assert.equal(codexWarmUps.length, 0);

        // An early session that emits unsolicited work blocks that checkout for future standbys too.
        yield* advanceTestClock(10);
        codex.emit({
          type: "turn.started",
          eventId: EventId.make("evt-unsolicited-early"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: new Date().toISOString(),
          threadId: t1,
          payload: {},
        });
        yield* advanceTestClock(10);
        yield* provider.warmUpStandby!(t3, {
          threadId: t3,
          providerInstanceId: codexInstanceId,
          cwd: "/tmp/budget-a",
          runtimeMode: "full-access",
        });
        assert.equal(codexWarmUps.length, 0);
        assert.equal(codexDiscards.length, 0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive discardStandbysForCwd keeps claimant thread standby, evicts others awaiting interrupt, and releases cwd caches on full retire",
  () =>
    Effect.gen(function* () {
      const codex = makeFakeCodexAdapter();
      const codexDiscards: Array<{
        readonly key: ThreadId | "pool";
        readonly awaitInterrupt?: boolean;
      }> = [];
      const releasedCwds: Array<string> = [];
      const fx = makeFakeCodexAdapter();
      const fxDiscards: Array<ThreadId | "pool"> = [];
      const fxDriver = ProviderDriverKind.make("fx");
      const fxInstanceId = ProviderInstanceId.make("fx");

      const registry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("codex")]: {
          ...codex.adapter,
          standbyPoolScope: "thread" as const,
          warmUpStandby: () => Effect.void,
          discardStandby: (key, options) =>
            Effect.sync(() => {
              codexDiscards.push({
                key,
                ...(options?.awaitInterrupt !== undefined
                  ? { awaitInterrupt: options.awaitInterrupt }
                  : {}),
              });
            }),
          releaseCwdCache: (cwd) =>
            Effect.sync(() => {
              releasedCwds.push(cwd);
            }),
        },
        [fxDriver]: {
          ...fx.adapter,
          provider: fxDriver,
          standbyPoolScope: "process" as const,
          warmUpStandby: () => Effect.void,
          discardStandby: (key) =>
            Effect.sync(() => {
              fxDiscards.push(key);
            }),
        },
      });
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(SqlitePersistenceMemory),
      );
      const directoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const layer = makeProviderServiceWithScrubber().pipe(
        Layer.provide(ThreadSessionAdmissionPermissive),
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(
          Layer.succeed(AnalyticsService, {
            record: () => Effect.void,
            flush: Effect.void,
          }),
        ),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const draftA = asThreadId("draft-standby-a");
        const draftB = asThreadId("draft-standby-b");
        const standbyDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-standby-cwd-"));
        try {
          yield* provider.warmUpStandby!(draftA, {
            threadId: draftA,
            providerInstanceId: codexInstanceId,
            cwd: standbyDir,
            runtimeMode: "full-access",
          });
          yield* provider.warmUpStandby!(draftA, {
            threadId: draftA,
            providerInstanceId: fxInstanceId,
            cwd: standbyDir,
            runtimeMode: "full-access",
          });

          // Claiming as draftA keeps draftA's thread-scoped Codex standby and does not release cwd cache.
          yield* provider.discardStandbysForCwd!(standbyDir, { keepThreadId: draftA });
          assert.deepEqual(codexDiscards, []);
          assert.deepEqual(fxDiscards, []);
          assert.deepEqual(releasedCwds, []);

          // Claiming as draftB evicts draftA's thread-scoped standby with awaitInterrupt: true,
          // leaves process-pooled fx alone, and keeps cwd caches alive for the claimed folder.
          yield* provider.discardStandbysForCwd!(standbyDir, { keepThreadId: draftB });
          assert.deepEqual(codexDiscards, [{ key: draftA, awaitInterrupt: true }]);
          assert.deepEqual(fxDiscards, []);
          assert.deepEqual(releasedCwds, []);

          // Full retire (no keepThreadId) releases per-cwd caches across adapters while keeping process-pooled fx.
          yield* provider.warmUpStandby!(draftB, {
            threadId: draftB,
            providerInstanceId: codexInstanceId,
            cwd: standbyDir,
            runtimeMode: "full-access",
          });
          yield* provider.discardStandbysForCwd!(standbyDir);
          assert.deepEqual(codexDiscards, [
            { key: draftA, awaitInterrupt: true },
            { key: draftB, awaitInterrupt: true },
          ]);
          assert.deepEqual(fxDiscards, []);
          assert.deepEqual(releasedCwds, [standbyDir]);
        } finally {
          fs.rmSync(standbyDir, { recursive: true, force: true });
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ProviderServiceLive keeps persisted resumable sessions on startup", () =>
  Effect.gen(function* () {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-service-"));
    const dbPath = path.join(tempDir, "orchestration.sqlite");

    const codex = makeFakeCodexAdapter();
    const registry = makeAdapterRegistryMock({
      [ProviderDriverKind.make("codex")]: codex.adapter,
    });

    const persistenceLayer = makeSqlitePersistenceLive(dbPath);
    const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
      Layer.provide(persistenceLayer),
    );
    const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));

    yield* Effect.gen(function* () {
      const directory = yield* ProviderSessionDirectory;
      yield* directory.upsert({
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: ThreadId.make("thread-stale"),
      });
    }).pipe(Effect.provide(directoryLayer));

    const providerLayer = makeProviderServiceWithScrubber().pipe(
      Layer.provide(ThreadSessionAdmissionPermissive),
      Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
      Layer.provide(directoryLayer),
      Layer.provide(defaultServerSettingsLayer),
      Layer.provide(AnalyticsService.layerTest),
      Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    );

    yield* Effect.gen(function* () {
      yield* ProviderService;
    }).pipe(Effect.provide(providerLayer));

    const persistedProvider = yield* Effect.gen(function* () {
      const directory = yield* ProviderSessionDirectory;
      return yield* directory.getProvider(asThreadId("thread-stale"));
    }).pipe(Effect.provide(directoryLayer));
    assert.equal(persistedProvider, "codex");

    const runtime = yield* Effect.gen(function* () {
      const repository = yield* ProviderSessionRuntimeRepository;
      return yield* repository.getByThreadId({
        threadId: asThreadId("thread-stale"),
      });
    }).pipe(Effect.provide(runtimeRepositoryLayer));
    assert.equal(Option.isSome(runtime), true);

    const legacyTableRows = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql<{ readonly name: string }>`
        SELECT name
        FROM sqlite_master
        WHERE type = 'table' AND name = 'provider_sessions'
      `;
    }).pipe(Effect.provide(persistenceLayer));
    assert.equal(legacyTableRows.length, 0);

    fs.rmSync(tempDir, { recursive: true, force: true });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "ProviderServiceLive restores rollback routing after restart using persisted thread mapping",
  () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-service-restart-"));
      const dbPath = path.join(tempDir, "orchestration.sqlite");
      const persistenceLayer = makeSqlitePersistenceLive(dbPath);
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(persistenceLayer),
      );

      const firstCodex = makeFakeCodexAdapter();
      const firstRegistry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("codex")]: firstCodex.adapter,
      });

      const firstDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const firstProviderLayer = makeProviderServiceWithScrubber().pipe(
        Layer.provide(ThreadSessionAdmissionPermissive),
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, firstRegistry)),
        Layer.provide(firstDirectoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(AnalyticsService.layerTest),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );
      const updatedResumeCursor = {
        threadId: asThreadId("thread-1"),
        resume: "resume-session-1",
        resumeSessionAt: "assistant-message-1",
        turnCount: 1,
      };

      const startedSession = yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-1");
        const session = yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          cwd: "/tmp/project",
          runtimeMode: "full-access",
          threadId,
        });
        firstCodex.updateSession(threadId, (existing) => ({
          ...existing,
          status: "ready",
          resumeCursor: updatedResumeCursor,
          updatedAt: "2026-01-01T00:00:01.000Z",
        }));
        return session;
      }).pipe(Effect.provide(firstProviderLayer));

      const persistedAfterStopAll = yield* Effect.gen(function* () {
        const repository = yield* ProviderSessionRuntimeRepository;
        return yield* repository.getByThreadId({
          threadId: startedSession.threadId,
        });
      }).pipe(Effect.provide(runtimeRepositoryLayer));
      assert.equal(Option.isSome(persistedAfterStopAll), true);
      if (Option.isSome(persistedAfterStopAll)) {
        assert.equal(persistedAfterStopAll.value.status, "stopped");
        assert.deepEqual(persistedAfterStopAll.value.resumeCursor, updatedResumeCursor);
      }

      const secondCodex = makeFakeCodexAdapter();
      const secondRegistry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("codex")]: secondCodex.adapter,
      });
      const secondDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const secondProviderLayer = makeProviderServiceWithScrubber().pipe(
        Layer.provide(ThreadSessionAdmissionPermissive),
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, secondRegistry)),
        Layer.provide(secondDirectoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(AnalyticsService.layerTest),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      secondCodex.startSession.mockClear();
      secondCodex.rollbackThread.mockClear();

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        yield* provider.rollbackConversation({
          threadId: startedSession.threadId,
          numTurns: 1,
        });
      }).pipe(Effect.provide(secondProviderLayer));

      assert.equal(secondCodex.startSession.mock.calls.length, 1);
      const resumedStartInput = secondCodex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project");
        assert.deepEqual(startPayload.resumeCursor, updatedResumeCursor);
        assert.equal(startPayload.threadId, startedSession.threadId);
      }
      assert.equal(secondCodex.rollbackThread.mock.calls.length, 1);
      const rollbackCall = secondCodex.rollbackThread.mock.calls[0];
      assert.equal(typeof rollbackCall?.[0], "string");
      assert.equal(rollbackCall?.[1], 1);

      fs.rmSync(tempDir, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
);

routing.layer("ProviderServiceLive routing", (it) => {
  it.effect("routes provider operations and rollback conversation", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const session = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });
      assert.equal(session.provider, "codex");

      const sessions = yield* provider.listSessions();
      assert.equal(sessions.length, 1);

      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);

      const review = yield* provider.startReview({
        threadId: session.threadId,
        target: { type: "uncommittedChanges" },
        delivery: "inline",
      });
      assert.equal(review.turnId, asTurnId("review-turn-1"));
      assert.deepEqual(routing.codex.startReview.mock.calls[0]?.[0], {
        threadId: session.threadId,
        target: { type: "uncommittedChanges" },
        delivery: "inline",
      });

      yield* provider.interruptTurn({ threadId: session.threadId });
      assert.deepEqual(routing.codex.interruptTurn.mock.calls, [[session.threadId, undefined]]);

      const compactEventsRef = yield* Ref.make<Array<ProviderRuntimeEvent>>([]);
      const compactEventConsumer = yield* Stream.runForEach(provider.streamEvents, (event) =>
        Ref.update(compactEventsRef, (current) => [...current, event]),
      ).pipe(Effect.forkChild);
      yield* advanceTestClock(50);

      yield* provider.compactContext({ threadId: session.threadId });
      assert.deepEqual(routing.codex.compactContext.mock.calls, [[session.threadId]]);
      yield* advanceTestClock(50);
      const compactEvents = yield* Ref.get(compactEventsRef);
      yield* Fiber.interrupt(compactEventConsumer);
      const compactStartedEvent = compactEvents.find(
        (event) => event.type === "session.state.changed",
      );
      assert.equal(compactStartedEvent?.providerInstanceId, codexInstanceId);
      assert.equal(compactStartedEvent?.threadId, session.threadId);
      if (compactStartedEvent?.type === "session.state.changed") {
        assert.equal(compactStartedEvent.payload.state, "waiting");
        assert.equal(compactStartedEvent.payload.reason, "status:compacting");
      }

      yield* provider.respondToRequest({
        threadId: session.threadId,
        requestId: asRequestId("req-1"),
        decision: "accept",
      });
      assert.deepEqual(routing.codex.respondToRequest.mock.calls, [
        [session.threadId, asRequestId("req-1"), "accept"],
      ]);

      yield* provider.respondToUserInput({
        threadId: session.threadId,
        requestId: asRequestId("req-user-input-1"),
        answers: {
          sandbox_mode: "workspace-write",
        },
      });
      assert.deepEqual(routing.codex.respondToUserInput.mock.calls, [
        [
          session.threadId,
          asRequestId("req-user-input-1"),
          {
            sandbox_mode: "workspace-write",
          },
        ],
      ]);

      yield* provider.rollbackConversation({
        threadId: session.threadId,
        numTurns: 0,
      });

      yield* provider.stopSession({ threadId: session.threadId });
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "after-stop",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project");
        assert.deepEqual(startPayload.resumeCursor, session.resumeCursor);
        assert.equal(startPayload.threadId, session.threadId);
      }
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("filters already-linked native sessions from external discovery", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const linkedThreadId = asThreadId("thread-linked-external");
      yield* provider.startSession(linkedThreadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId: linkedThreadId,
        cwd: "/tmp/project",
        resumeCursor: { threadId: "native-linked" },
        runtimeMode: "full-access",
      });

      routing.codex.listExternalThreads.mockImplementationOnce((input) =>
        Effect.succeed({
          data: ["native-linked", "native-unlinked"].map((providerThreadId) => ({
            providerInstanceId: input.providerInstanceId,
            providerThreadId,
            sessionId: `session-${providerThreadId}`,
            source: "cli" as const,
            name: providerThreadId,
            preview: providerThreadId,
            cwd: input.cwd,
            cliVersion: "0.145.0",
            createdAt: "2026-07-20T00:00:00.000Z",
            updatedAt: "2026-07-20T00:05:00.000Z",
            status: "idle" as const,
            canImport: true,
          })),
        }),
      );

      const page = yield* provider.listExternalThreads({
        providerInstanceId: codexInstanceId,
        cwd: "/tmp/project",
      });
      assert.deepEqual(
        page.data.map((candidate) => candidate.providerThreadId),
        ["native-unlinked"],
      );

      routing.codex.readExternalThread.mockClear();
      const linkedRead = yield* provider
        .readExternalThread({
          providerInstanceId: codexInstanceId,
          providerThreadId: "native-linked",
          expectedCwd: "/tmp/project",
        })
        .pipe(Effect.result);
      assert.equal(linkedRead._tag, "Failure");
      assert.equal(routing.codex.readExternalThread.mock.calls.length, 0);
    }),
  );

  it.effect("hides and rejects already-linked OpenCode external sessions", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const linkedThreadId = asThreadId("thread-linked-opencode");
      yield* provider.startSession(linkedThreadId, {
        provider: OPENCODE_DRIVER,
        providerInstanceId: opencodeInstanceId,
        threadId: linkedThreadId,
        cwd: "/tmp/project",
        resumeCursor: { schemaVersion: 1, sessionId: "ses_linked" },
        runtimeMode: "full-access",
      });

      routing.opencode.listExternalThreads.mockImplementationOnce((input) =>
        Effect.succeed({
          data: ["ses_linked", "ses_unlinked"].map((providerThreadId) => ({
            providerInstanceId: input.providerInstanceId,
            providerThreadId,
            sessionId: providerThreadId,
            source: "cli" as const,
            name: providerThreadId,
            preview: providerThreadId,
            cwd: input.cwd,
            cliVersion: "2.3.2",
            createdAt: "2026-07-20T00:00:00.000Z",
            updatedAt: "2026-07-20T00:05:00.000Z",
            status: "idle" as const,
            canImport: true,
          })),
        }),
      );

      const page = yield* provider.listExternalThreads({
        providerInstanceId: opencodeInstanceId,
        cwd: "/tmp/project",
      });
      assert.deepEqual(
        page.data.map((candidate) => candidate.providerThreadId),
        ["ses_unlinked"],
      );

      routing.opencode.readExternalThread.mockClear();
      const linkedRead = yield* provider
        .readExternalThread({
          providerInstanceId: opencodeInstanceId,
          providerThreadId: "ses_linked",
          expectedCwd: "/tmp/project",
        })
        .pipe(Effect.result);
      assert.equal(linkedRead._tag, "Failure");
      if (linkedRead._tag === "Failure") {
        assert.ok(linkedRead.failure.message.includes("OpenCode"));
      }
      assert.equal(routing.opencode.readExternalThread.mock.calls.length, 0);
      yield* provider.stopSession({ threadId: linkedThreadId });
    }),
  );

  it.effect("fails subagent transcript reads cleanly when the driver lacks support", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      yield* provider.startSession(asThreadId("thread-transcript"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-transcript"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });

      const result = yield* provider
        .readSubagentTranscript({
          threadId: asThreadId("thread-transcript"),
          agentId: "agent-1",
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        const failure = result.failure as { _tag?: string; issue?: string };
        assert.equal(failure._tag, "ProviderValidationError");
        assert.ok((failure.issue ?? "").includes("subagent transcripts"));
      }
    }),
  );

  it.effect("labels direct subagent input as unsupported when the driver lacks it", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      yield* provider.startSession(asThreadId("thread-subagent-input"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-subagent-input"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });

      const result = yield* provider
        .sendSubagentInput({
          threadId: asThreadId("thread-subagent-input"),
          agentId: "agent-1",
          text: "Check the router.",
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.instanceOf(result.failure, ProviderValidationError);
        assert.equal(result.failure.code, "subagent_input_unsupported_provider");
      }
    }),
  );

  it.effect("bootstraps a provider session for reviews on new threads", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-review-new");
      const modelSelection = createModelSelection(codexInstanceId, "gpt-5.5");
      const suggestionReady = Effect.succeed(true);
      routing.codex.startSession.mockClear();
      routing.codex.startReview.mockClear();

      const review = yield* provider.startReview({
        threadId,
        cwd: "/tmp/project",
        modelSelection,
        runtimeMode: "full-access",
        target: { type: "uncommittedChanges" },
        delivery: "inline",
        suggestionReady,
      });

      assert.equal(review.turnId, asTurnId("review-turn-1"));
      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      assert.deepEqual(routing.codex.startSession.mock.calls[0]?.[0], {
        threadId,
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        cwd: "/tmp/project",
        modelSelection,
        runtimeMode: "full-access",
      });
      assert.deepEqual(routing.codex.startReview.mock.calls[0]?.[0], {
        threadId,
        cwd: "/tmp/project",
        modelSelection,
        runtimeMode: "full-access",
        target: { type: "uncommittedChanges" },
        delivery: "inline",
        suggestionReady,
      });
    }),
  );

  it.effect("rejects unsupported review providers before starting a session", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-review-claude");
      const modelSelection = createModelSelection(claudeAgentInstanceId, "claude-sonnet-4-6");
      routing.claude.startSession.mockClear();
      routing.claude.startReview.mockClear();

      const failure = yield* Effect.flip(
        provider.startReview({
          threadId,
          cwd: "/tmp/project",
          modelSelection,
          runtimeMode: "full-access",
          target: { type: "uncommittedChanges" },
          delivery: "inline",
        }),
      );

      assert.instanceOf(failure, ProviderValidationError);
      assert.include(failure.issue, "does not support native code reviews");
      assert.equal(routing.claude.startSession.mock.calls.length, 0);
      assert.equal(routing.claude.startReview.mock.calls.length, 0);
    }),
  );

  it.effect("rejects a review while another provider turn is starting or running", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-review-running");
      yield* provider.startSession(threadId, {
        threadId,
        providerInstanceId: codexInstanceId,
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });
      routing.codex.updateSession(threadId, (session) => ({
        ...session,
        status: "running",
        activeTurnId: asTurnId("turn-already-running"),
      }));
      routing.codex.startReview.mockClear();

      const failure = yield* Effect.flip(
        provider.startReview({
          threadId,
          target: { type: "uncommittedChanges" },
          delivery: "inline",
        }),
      );

      assert.instanceOf(failure, ProviderValidationError);
      assert.include(failure.issue, "while another provider turn is starting or running");
      assert.equal(routing.codex.startReview.mock.calls.length, 0);

      routing.codex.updateSession(threadId, (session) => {
        const { activeTurnId: _activeTurnId, ...rest } = session;
        return { ...rest, status: "connecting" };
      });
      const connectingFailure = yield* Effect.flip(
        provider.startReview({
          threadId,
          target: { type: "uncommittedChanges" },
          delivery: "inline",
        }),
      );

      assert.instanceOf(connectingFailure, ProviderValidationError);
      assert.include(connectingFailure.issue, "while another provider turn is starting or running");
      assert.equal(routing.codex.startReview.mock.calls.length, 0);
    }),
  );

  it.effect("recovers stale persisted sessions for rollback by resuming thread identity", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const initial = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });
      yield* routing.codex.stopSession(initial.threadId);
      routing.codex.startSession.mockClear();
      routing.codex.rollbackThread.mockClear();

      yield* provider.rollbackConversation({
        threadId: initial.threadId,
        numTurns: 1,
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project");
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.codex.rollbackThread.mock.calls.length, 1);
      const rollbackCall = routing.codex.rollbackThread.mock.calls[0];
      assert.equal(rollbackCall?.[1], 1);
    }),
  );

  it.effect("preserves the persisted binding when stopping a session", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;

      const initial = yield* provider.startSession(asThreadId("thread-reap-preserve"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-reap-preserve"),
        cwd: "/tmp/project-reap-preserve",
        runtimeMode: "full-access",
      });

      yield* provider.stopSession({ threadId: initial.threadId });

      const persistedAfterStop = yield* runtimeRepository.getByThreadId({
        threadId: initial.threadId,
      });
      assert.equal(Option.isSome(persistedAfterStop), true);
      if (Option.isSome(persistedAfterStop)) {
        assert.equal(persistedAfterStop.value.status, "stopped");
        assert.deepEqual(persistedAfterStop.value.resumeCursor, initial.resumeCursor);
      }

      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "resume after reap",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project-reap-preserve");
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("keeps a managed fallback on its thread and recognizes it on restart", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("hybrid-goal");
      const adapter = routing.codex.adapter;
      let unsupported = false;
      Object.assign(adapter, { needsManagedGoal: () => unsupported });
      try {
        yield* provider.startSession(threadId, {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          cwd: "/tmp/hybrid",
          runtimeMode: "full-access",
        });
        routing.codex.setThreadGoal.mockImplementationOnce(() =>
          Effect.suspend(() => {
            unsupported = true;
            return Effect.fail(
              new ProviderAdapterRequestError({
                provider: CODEX_DRIVER,
                method: "goal/set",
                code: "nativeGoalUnavailable",
                detail: "unsupported",
              }),
            );
          }),
        );
        const goal = yield* provider.setThreadGoal({ threadId, objective: "test fallback" });
        unsupported = false;
        assert.equal(goal.checks, 0);
        assert.equal(
          (yield* provider.getCapabilities(codexInstanceId, goal)).managedThreadGoals,
          true,
        );
        assert.isUndefined(
          (yield* provider.getCapabilities(codexInstanceId, {})).managedThreadGoals,
        );
        assert.equal((yield* provider.getThreadGoal({ threadId }))?.objective, "test fallback");
        assert.equal((yield* provider.pauseThreadGoalForStop({ threadId }))?.status, "paused");
        yield* provider.clearThreadGoal({ threadId });
        assert.isNull(yield* provider.getThreadGoal({ threadId }));
      } finally {
        Reflect.deleteProperty(adapter, "needsManagedGoal");
      }
    }),
  );

  it.effect("pauses an active goal for stop without changing its objective or budget", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-goal-pause-for-stop");

      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-goal-pause",
        runtimeMode: "full-access",
      });
      yield* provider.setThreadGoal({
        threadId,
        objective: "Finish the lifecycle fix",
        tokenBudget: 250_000,
      });
      routing.codex.getThreadGoal.mockClear();
      routing.codex.setThreadGoal.mockClear();

      const paused = yield* provider.pauseThreadGoalForStop({ threadId });

      assert.equal(paused?.status, "paused");
      assert.equal(paused?.objective, "Finish the lifecycle fix");
      assert.equal(paused?.tokenBudget, 250_000);
      assert.deepEqual(routing.codex.getThreadGoal.mock.calls, [[threadId]]);
      assert.deepEqual(routing.codex.setThreadGoal.mock.calls, [
        [{ threadId, status: "paused", origin: "automatic" }],
      ]);
    }),
  );

  it.effect(
    "sends a goal pause Threadlines made for a wait as automatic, and a user's as theirs",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-goal-wait-pause");

        yield* provider.startSession(threadId, {
          provider: CODEX_DRIVER,
          providerInstanceId: codexInstanceId,
          threadId,
          cwd: "/tmp/project-goal-wait",
          runtimeMode: "full-access",
        });
        yield* provider.setThreadGoal({ threadId, objective: "Count to eight" });
        routing.codex.setThreadGoal.mockClear();

        yield* provider.setThreadGoal({ threadId, status: "paused", origin: "automatic" });
        yield* provider.setThreadGoal({ threadId, status: "active" });

        assert.deepEqual(routing.codex.setThreadGoal.mock.calls, [
          [{ threadId, status: "paused", origin: "automatic" }],
          [{ threadId, status: "active", origin: "user" }],
        ]);
      }),
  );

  it.effect("does not recover a stopped session just to pause its goal", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-goal-pause-cold");

      yield* provider.startSession(threadId, {
        provider: CODEX_DRIVER,
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-goal-cold",
        runtimeMode: "full-access",
      });
      yield* provider.setThreadGoal({
        threadId,
        objective: "Stay cold",
      });
      yield* provider.stopSession({ threadId });
      routing.codex.startSession.mockClear();
      routing.codex.getThreadGoal.mockClear();

      const result = yield* provider.pauseThreadGoalForStop({ threadId });

      assert.equal(result, null);
      assert.equal(routing.codex.startSession.mock.calls.length, 0);
      assert.equal(routing.codex.getThreadGoal.mock.calls.length, 0);
    }),
  );

  it.effect(
    "drives a managed multi-turn goal on non-native adapters, ignoring child-session completion markers",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-managed-goal-loop");
        const cursorInstanceId = ProviderInstanceId.make("cursor");

        const capabilities = yield* provider.getCapabilities(cursorInstanceId);
        assert.equal(capabilities.threadGoals, "supported");
        assert.equal(capabilities.threadGoalPause, "supported");
        assert.equal(capabilities.threadGoalBudget, "unsupported");
        assert.equal(capabilities.managedThreadGoals, true);

        yield* provider.startSession(threadId, {
          provider: CURSOR_DRIVER,
          providerInstanceId: cursorInstanceId,
          threadId,
          cwd: "/tmp/project-managed-goal",
          runtimeMode: "full-access",
        });

        const goalEvents: Array<ProviderRuntimeEvent> = [];
        const collector = yield* Stream.runForEach(provider.streamEvents, (event) =>
          Effect.sync(() => {
            if (
              event.threadId === threadId &&
              (event.type === "goal.updated" || event.type === "goal.cleared")
            ) {
              goalEvents.push(event);
            }
          }),
        ).pipe(Effect.forkChild);
        yield* Effect.yieldNow;

        routing.cursor.sendTurn.mockClear();
        const created = yield* provider.setThreadGoal({
          threadId,
          objective: "Keep the suite green",
          tokenBudget: 50_000,
        });
        assert.equal(created.status, "active");
        // Cursor has no per-call token budget telemetry, so budget is cleared.
        assert.equal(created.tokenBudget, null);

        const round1 = yield* provider.dispatchManagedGoalTurn!({
          threadId,
          interactionMode: "plan",
        });
        assert.equal(round1.dispatched, true);
        assert.equal(routing.cursor.sendTurn.mock.calls.length, 1);
        assert.equal(routing.cursor.sendTurn.mock.calls[0]?.[0]?.interactionMode, "plan");
        assert.include(
          routing.cursor.sendTurn.mock.calls[0]?.[0]?.input ?? "",
          "Keep the suite green",
        );

        const turn1Id = round1.turnId!;
        // A child-session completion marker must NOT complete the parent's goal.
        routing.cursor.emit({
          type: "content.delta",
          eventId: asEventId("evt-managed-child-delta"),
          provider: CURSOR_DRIVER,
          createdAt: "2026-01-01T00:00:01.000Z",
          threadId,
          turnId: turn1Id,
          providerRefs: { providerThreadId: "child-session-1" },
          payload: { streamKind: "assistant_text", delta: "<!-- GOAL_COMPLETE -->" },
        } as unknown as LegacyProviderRuntimeEvent);
        routing.cursor.emit({
          type: "content.delta",
          eventId: asEventId("evt-managed-root-delta-1"),
          provider: CURSOR_DRIVER,
          createdAt: "2026-01-01T00:00:02.000Z",
          threadId,
          turnId: turn1Id,
          payload: { streamKind: "assistant_text", delta: "First pass done." },
        } as unknown as LegacyProviderRuntimeEvent);
        routing.cursor.emit({
          type: "turn.completed",
          eventId: asEventId("evt-managed-turn-1-done"),
          provider: CURSOR_DRIVER,
          createdAt: "2026-01-01T00:00:03.000Z",
          threadId,
          turnId: turn1Id,
          payload: { state: "completed" },
        } as unknown as LegacyProviderRuntimeEvent);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        // What a subagent spends counts toward the goal whose turn started it,
        // after that turn too. One from before the goal is not the goal's, and a
        // reading with a context size is the agent's own (Cursor names itself).
        for (const [turnId, lastUsedTokens, usedTokens] of [
          [turn1Id, 700, 0],
          ["turn-before-goal", 9_000, 0],
          [turn1Id, 4_000, 4_000],
        ] as const) {
          routing.cursor.emit({
            type: "thread.token-usage.updated",
            eventId: asEventId(`evt-managed-child-tokens-${lastUsedTokens}`),
            provider: CURSOR_DRIVER,
            createdAt: "2026-01-01T00:00:03.500Z",
            threadId,
            turnId,
            providerRefs: { providerThreadId: "child-session-1" },
            payload: { usage: { usedTokens, lastUsedTokens } },
          } as unknown as LegacyProviderRuntimeEvent);
        }
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        const afterRound1 = yield* provider.getThreadGoal({ threadId });
        assert.equal(afterRound1?.status, "active");
        assert.equal(afterRound1?.checks, 1);
        assert.equal(afterRound1?.tokensUsed, 700);

        const round2 = yield* provider.dispatchManagedGoalTurn!({
          threadId,
          interactionMode: "default",
        });
        assert.equal(round2.dispatched, true);
        assert.include(routing.cursor.sendTurn.mock.calls[1]?.[0]?.input ?? "", "round 2");

        const turn2Id = round2.turnId!;
        routing.cursor.emit({
          type: "content.delta",
          eventId: asEventId("evt-managed-root-delta-2"),
          provider: CURSOR_DRIVER,
          createdAt: "2026-01-01T00:00:04.000Z",
          threadId,
          turnId: turn2Id,
          payload: { streamKind: "assistant_text", delta: "All green.\n<!-- GOAL_COMPLETE -->" },
        } as unknown as LegacyProviderRuntimeEvent);
        routing.cursor.emit({
          type: "turn.completed",
          eventId: asEventId("evt-managed-turn-2-done"),
          provider: CURSOR_DRIVER,
          createdAt: "2026-01-01T00:00:05.000Z",
          threadId,
          turnId: turn2Id,
          payload: { state: "completed" },
        } as unknown as LegacyProviderRuntimeEvent);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        const completed = yield* provider.getThreadGoal({ threadId });
        assert.equal(completed?.status, "complete");
        assert.equal(completed?.checks, 2);
        // No further turn is dispatched once complete.
        assert.deepEqual(yield* provider.dispatchManagedGoalTurn!({ threadId }), {
          dispatched: false,
        });

        yield* provider.clearThreadGoal({ threadId });
        assert.equal(yield* provider.getThreadGoal({ threadId }), null);
        yield* provider.stopSession({ threadId });
        yield* Fiber.interrupt(collector);
        assert.isTrue(goalEvents.some((event) => event.type === "goal.cleared"));
      }),
  );

  it.effect("ends a goal at its budget when a subagent reports its spend between rounds", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-managed-goal-child-budget");
      yield* provider.startSession(threadId, {
        provider: OPENCODE_DRIVER,
        providerInstanceId: ProviderInstanceId.make("opencode"),
        threadId,
        cwd: "/tmp/project-managed-goal-child-budget",
        runtimeMode: "full-access",
      });
      const published: Array<unknown> = [];
      const collector = yield* Stream.runForEach(provider.streamEvents, (event) =>
        Effect.sync(() => {
          if (event.threadId === threadId && event.type === "goal.updated") {
            published.push([event.payload.goal.status, event.payload.goal.tokensUsed]);
          }
        }),
      ).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* provider.setThreadGoal({ threadId, objective: "Keep it green", tokenBudget: 1_000 });
      const { turnId } = yield* provider.dispatchManagedGoalTurn!({ threadId });
      const spend = (name: string, usage: object, child: boolean) => {
        routing.opencode.emit({
          type: "thread.token-usage.updated",
          eventId: asEventId(`evt-child-budget-${name}`),
          provider: OPENCODE_DRIVER,
          createdAt: "2026-01-01T00:00:01.000Z",
          threadId,
          turnId,
          ...(child ? { providerRefs: { providerThreadId: "ses_child" } } : {}),
          payload: { usage },
        } as unknown as LegacyProviderRuntimeEvent);
        return Effect.yieldNow.pipe(Effect.andThen(Effect.yieldNow));
      };
      yield* spend("root", { usedTokens: 600, lastUsedTokens: 600 }, false);
      routing.opencode.emit({
        type: "turn.completed",
        eventId: asEventId("evt-child-budget-turn-done"),
        provider: OPENCODE_DRIVER,
        createdAt: "2026-01-01T00:00:02.000Z",
        threadId,
        turnId,
        payload: { state: "completed" },
      } as unknown as LegacyProviderRuntimeEvent);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* spend("child", { usedTokens: 0, lastUsedTokens: 500 }, true);

      assert.deepEqual(published, [
        ["active", 0],
        ["active", 600],
        ["budgetLimited", 1_100],
      ]);
      assert.deepEqual(yield* provider.dispatchManagedGoalTurn!({ threadId }), {
        dispatched: false,
      });

      // Spent after the goal ended, and still the goal's.
      yield* spend("late", { usedTokens: 0, lastUsedTokens: 50 }, true);
      assert.deepEqual(published.at(-1), ["budgetLimited", 1_150]);

      // Waiting for something else does not start it again. The user can.
      yield* provider.setThreadGoal({ threadId, status: "paused", origin: "automatic" });
      const waited = yield* provider.setThreadGoal({
        threadId,
        status: "active",
        origin: "automatic",
      });
      assert.equal(waited.status, "budgetLimited");
      assert.equal(
        (yield* provider.setThreadGoal({ threadId, status: "active" })).status,
        "active",
      );
      yield* provider.clearThreadGoal({ threadId });
      yield* provider.stopSession({ threadId });
      yield* Fiber.interrupt(collector);
    }),
  );

  it.effect(
    "isolates replaced managed goals from stale turns, preserves spend across pauses, and rolls back failed fresh starts",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-managed-goal-replace");
        const cursorInstanceId = ProviderInstanceId.make("cursor");

        yield* provider.startSession(threadId, {
          provider: CURSOR_DRIVER,
          providerInstanceId: cursorInstanceId,
          threadId,
          cwd: "/tmp/project-managed-goal-replace",
          runtimeMode: "full-access",
        });

        yield* provider.setThreadGoal({ threadId, objective: "Goal A" });
        const turnA = yield* provider.dispatchManagedGoalTurn!({ threadId });
        assert.equal(turnA.dispatched, true);

        // Replace with Goal B while Goal A's turn is still running.
        yield* provider.setThreadGoal({ threadId, objective: "Goal B" });
        routing.cursor.emit({
          type: "content.delta",
          eventId: asEventId("evt-goal-a-complete"),
          provider: CURSOR_DRIVER,
          createdAt: "2026-01-01T00:00:01.000Z",
          threadId,
          turnId: turnA.turnId!,
          payload: { streamKind: "assistant_text", delta: "<!-- GOAL_COMPLETE -->" },
        } as unknown as LegacyProviderRuntimeEvent);
        routing.cursor.emit({
          type: "turn.completed",
          eventId: asEventId("evt-goal-a-turn-end"),
          provider: CURSOR_DRIVER,
          createdAt: "2026-01-01T00:00:02.000Z",
          threadId,
          turnId: turnA.turnId!,
          payload: { state: "completed" },
        } as unknown as LegacyProviderRuntimeEvent);
        yield* Effect.yieldNow;

        // Goal A's completion marker must not complete Goal B.
        const goalB = yield* provider.getThreadGoal({ threadId });
        assert.equal(goalB?.objective, "Goal B");
        assert.equal(goalB?.status, "active");

        // Mid-turn token usage is flushed on pause instead of lost.
        const turnB = yield* provider.dispatchManagedGoalTurn!({ threadId });
        assert.equal(turnB.dispatched, true);
        routing.cursor.emit({
          type: "thread.token-usage.updated",
          eventId: asEventId("evt-goal-b-tokens"),
          provider: CURSOR_DRIVER,
          createdAt: "2026-01-01T00:00:03.000Z",
          threadId,
          turnId: turnB.turnId!,
          payload: { usage: { usedTokens: 4_200, lastUsedTokens: 4_200 } },
        } as unknown as LegacyProviderRuntimeEvent);
        yield* Effect.yieldNow;

        const paused = yield* provider.pauseThreadGoalForStop({ threadId });
        assert.equal(paused?.status, "paused");
        assert.equal(paused?.tokensUsed, 4_200);
        routing.cursor.emit({
          type: "turn.completed",
          eventId: asEventId("evt-goal-b-stopped"),
          provider: CURSOR_DRIVER,
          createdAt: "2026-01-01T00:00:04.000Z",
          threadId,
          turnId: turnB.turnId!,
          payload: { state: "interrupted" },
        } as unknown as LegacyProviderRuntimeEvent);
        yield* Effect.yieldNow;
        yield* provider.clearThreadGoal({ threadId });

        // If a brand-new managed goal fails to start its first turn, roll it back.
        routing.cursor.sendTurn.mockImplementationOnce(() =>
          Effect.fail(
            new ProviderAdapterRequestError({
              provider: String(CURSOR_DRIVER),
              method: "sendTurn",
              detail: "simulated send failure",
            }),
          ),
        );
        yield* provider.setThreadGoal({ threadId, objective: "Goal C" });
        const failed = yield* Effect.flip(provider.dispatchManagedGoalTurn!({ threadId }));
        assert.include(failed.message, "simulated send failure");
        assert.equal(yield* provider.getThreadGoal({ threadId }), null);
        yield* provider.stopSession({ threadId });
      }),
  );

  it.effect("deletes active provider threads and clears persisted bindings", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;
      const threadId = asThreadId("thread-delete-provider-active");

      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-delete-provider-active",
        runtimeMode: "full-access",
      });
      routing.codex.deleteThread.mockClear();

      yield* provider.deleteThread({ threadId });

      assert.deepEqual(routing.codex.deleteThread.mock.calls, [[threadId]]);
      const persistedAfterDelete = yield* runtimeRepository.getByThreadId({ threadId });
      assert.equal(Option.isNone(persistedAfterDelete), true);
    }),
  );

  it.effect("stops a side answer's runtime with its thread, without deleting what it copied", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;
      const threadId = asThreadId("6f9f2a44-8c1e-4f0e-9a51-6d2b0b3c7a10");
      const sideKey = sideSessionKey(
        threadId,
        SideTurnId.make("0b7e4d52-3f7a-4a8e-8c43-2f9f5b1e6d21"),
        null,
      );
      for (const key of [threadId, sideKey]) {
        yield* provider.startSession(key, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          threadId: key,
          cwd: "/tmp/project-delete-side",
          runtimeMode: "full-access",
        });
      }
      routing.codex.deleteThread.mockClear();
      routing.codex.stopSession.mockClear();

      yield* provider.deleteThread({ threadId });

      assert.deepEqual(routing.codex.deleteThread.mock.calls, [[threadId]]);
      assert.deepEqual(routing.codex.stopSession.mock.calls, [[sideKey]]);
      const sideBinding = yield* runtimeRepository.getByThreadId({ threadId: sideKey });
      assert.equal(Option.isNone(sideBinding), true);
    }),
  );

  it.effect("recovers stopped sessions before deleting provider threads", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;
      const threadId = asThreadId("thread-delete-provider-stopped");

      const session = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-delete-provider-stopped",
        runtimeMode: "full-access",
      });

      yield* provider.stopSession({ threadId });
      routing.codex.startSession.mockClear();
      routing.codex.deleteThread.mockClear();

      yield* provider.deleteThread({ threadId });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project-delete-provider-stopped");
        assert.deepEqual(startPayload.resumeCursor, session.resumeCursor);
        assert.equal(startPayload.threadId, threadId);
      }
      assert.deepEqual(routing.codex.deleteThread.mock.calls, [[threadId]]);
      const persistedAfterDelete = yield* runtimeRepository.getByThreadId({ threadId });
      assert.equal(Option.isNone(persistedAfterDelete), true);
    }),
  );

  it.effect("routes explicit claudeAgent provider session starts to the claude adapter", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const session = yield* provider.startSession(asThreadId("thread-claude"), {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId: asThreadId("thread-claude"),
        cwd: "/tmp/project-claude",
        runtimeMode: "full-access",
      });

      assert.equal(session.provider, "claudeAgent");
      assert.equal(routing.claude.startSession.mock.calls.length, 1);
      const startInput = routing.claude.startSession.mock.calls[0]?.[0];
      assert.equal(typeof startInput === "object" && startInput !== null, true);
      if (startInput && typeof startInput === "object") {
        const startPayload = startInput as {
          provider?: string;
          providerInstanceId?: ProviderInstanceId;
          cwd?: string;
        };
        assert.equal(startPayload.provider, "claudeAgent");
        assert.equal(startPayload.providerInstanceId, claudeAgentInstanceId);
        assert.equal(startPayload.cwd, "/tmp/project-claude");
      }
    }),
  );

  it.effect(
    "stopIdleSession validates generation, expectNoLiveSession, maxUpdatedAt, beforeStop/afterStop, and stops idle Codex sessions after providerRefs turn completion",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-stop-idle-conditional");
        routing.claude.stopSession.mockClear();
        routing.codex.stopSession.mockClear();

        const session = yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          cwd: "/tmp/project-stop-idle",
          runtimeMode: "full-access",
        });

        let beforeStopCalls = 0;
        let afterStopCalls = 0;

        // Mismatched updatedAt, expectNoLiveSession, and older maxUpdatedAt abort without running callbacks.
        const staleAttempt = yield* provider.stopIdleSession!({
          threadId,
          expectedCreatedAt: session.createdAt,
          expectedUpdatedAt: "2020-01-01T00:00:00.000Z",
          requireLiveSession: true,
          beforeStop: () =>
            Effect.sync(() => {
              beforeStopCalls += 1;
            }),
          afterStop: () =>
            Effect.sync(() => {
              afterStopCalls += 1;
            }),
        });
        assert.equal(staleAttempt, false);

        const unexpectedLiveAttempt = yield* provider.stopIdleSession!({
          threadId,
          expectNoLiveSession: true,
          beforeStop: () =>
            Effect.sync(() => {
              beforeStopCalls += 1;
            }),
        });
        assert.equal(unexpectedLiveAttempt, false);

        const tooFreshAttempt = yield* provider.stopIdleSession!({
          threadId,
          maxUpdatedAt: "2020-01-01T00:00:00.000Z",
          beforeStop: () =>
            Effect.sync(() => {
              beforeStopCalls += 1;
            }),
        });
        assert.equal(tooFreshAttempt, false);
        assert.equal(beforeStopCalls, 0);
        assert.equal(afterStopCalls, 0);
        assert.equal(routing.claude.stopSession.mock.calls.length, 0);

        // Matching idle session runs beforeStop, stops cleanly, then runs afterStop.
        const stopped = yield* provider.stopIdleSession!({
          threadId,
          expectedCreatedAt: session.createdAt,
          expectedUpdatedAt: session.updatedAt,
          requireLiveSession: true,
          requireResumable: true,
          beforeStop: () =>
            Effect.sync(() => {
              beforeStopCalls += 1;
            }),
          afterStop: () =>
            Effect.sync(() => {
              afterStopCalls += 1;
            }),
        });
        assert.equal(stopped, true);
        assert.equal(beforeStopCalls, 1);
        assert.equal(afterStopCalls, 1);
        assert.equal(routing.claude.stopSession.mock.calls.length, 1);

        // Once stopped, requireLiveSession returns false.
        const alreadyStopped = yield* provider.stopIdleSession!({
          threadId,
          requireLiveSession: true,
        });
        assert.equal(alreadyStopped, false);

        // Regression: a normal Codex turn whose turn.completed carries providerRefs.providerThreadId
        // must NOT remain pinned against idle stopping once ready.
        const codexThreadId = asThreadId("thread-stop-idle-codex-completed");
        const codexSession = yield* provider.startSession(codexThreadId, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          threadId: codexThreadId,
          cwd: "/tmp/project-stop-idle-codex",
          runtimeMode: "full-access",
        });
        const turn = yield* provider.sendTurn({
          threadId: codexThreadId,
          input: "hello codex",
          attachments: [],
        });
        routing.codex.emit({
          type: "turn.completed",
          eventId: asEventId("evt-codex-completed-provider-refs"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: codexSession.updatedAt,
          threadId: codexThreadId,
          turnId: turn.turnId,
          providerRefs: {
            providerThreadId: "codex-native-thread-1",
          },
          payload: { state: "completed" },
        });
        yield* advanceTestClock(50);

        const codexStopped = yield* provider.stopIdleSession!({
          threadId: codexThreadId,
          expectedCreatedAt: codexSession.createdAt,
          expectedUpdatedAt: codexSession.updatedAt,
          requireLiveSession: true,
          requireResumable: true,
        });
        assert.equal(codexStopped, true);
        assert.equal(routing.codex.stopSession.mock.calls.length, 1);
      }),
  );

  it.effect(
    "stopIdleSession aborts if the live session becomes running while beforeStop runs",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-stop-idle-compaction-race");
        routing.claude.stopSession.mockClear();

        const session = yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          cwd: "/tmp/project-stop-idle-race",
          runtimeMode: "full-access",
        });

        let afterStopCalls = 0;
        const originalListSessions = routing.claude.listSessions.getMockImplementation();
        try {
          const stopped = yield* provider.stopIdleSession!({
            threadId,
            expectedCreatedAt: session.createdAt,
            expectedUpdatedAt: session.updatedAt,
            requireLiveSession: true,
            beforeStop: () =>
              Effect.sync(() => {
                // Simulate automatic idle compaction flipping the live session to running mid-reap.
                routing.claude.listSessions.mockImplementation(() =>
                  Effect.succeed([{ ...session, status: "running" }]),
                );
              }),
            afterStop: () =>
              Effect.sync(() => {
                afterStopCalls += 1;
              }),
          });
          assert.equal(stopped, false);
          assert.equal(afterStopCalls, 0);
          assert.equal(routing.claude.stopSession.mock.calls.length, 0);

          // Also abort if the session flips to running AFTER stopIdleSession's pre-checks
          // (during stopSessionCore's binding lookup right before adapter.stopSession).
          let listCalls = 0;
          routing.claude.listSessions.mockImplementation(() => {
            listCalls += 1;
            // Calls 1-3 are stopIdleSession's pre-checks; call 4 is stopSessionCore's check right before stopSession.
            return Effect.succeed([
              listCalls >= 4 ? { ...session, status: "running" as const } : session,
            ]);
          });
          const stoppedLateRace = yield* provider.stopIdleSession!({
            threadId,
            expectedCreatedAt: session.createdAt,
            expectedUpdatedAt: session.updatedAt,
            requireLiveSession: true,
            afterStop: () =>
              Effect.sync(() => {
                afterStopCalls += 1;
              }),
          });
          assert.equal(listCalls, 4);
          assert.equal(stoppedLateRace, false);
          assert.equal(afterStopCalls, 0);
          assert.equal(routing.claude.stopSession.mock.calls.length, 0);
        } finally {
          if (originalListSessions) {
            routing.claude.listSessions.mockImplementation(originalListSessions);
          } else {
            routing.claude.listSessions.mockReset();
          }
          yield* provider.stopSession({ threadId });
        }
      }),
  );

  it.effect(
    "compactContext failure emits a failed compaction item with unique itemId and restores ready state when idle",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-compact-failure-recovery");
        const session = yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          threadId,
          cwd: "/tmp/project-compact-fail",
          runtimeMode: "full-access",
        });

        const eventsRef = yield* Ref.make<Array<ProviderRuntimeEvent>>([]);
        const consumer = yield* Stream.runForEach(provider.streamEvents, (event) =>
          Ref.update(eventsRef, (current) => [...current, event]),
        ).pipe(Effect.forkChild);
        yield* advanceTestClock(50);

        routing.codex.compactContext.mockImplementationOnce(() =>
          Effect.fail(
            new ProviderAdapterRequestError({
              provider: "codex",
              method: "compactContext",
              detail: "Compaction rejected by provider",
            }),
          ),
        );

        const error = yield* Effect.flip(provider.compactContext({ threadId: session.threadId }));
        assert.include(error.message, "Compaction rejected by provider");
        yield* advanceTestClock(50);
        const events = (yield* Ref.get(eventsRef)).filter(
          (event) => event.threadId === session.threadId,
        );
        yield* Fiber.interrupt(consumer);

        const failedItem = events.find(
          (event) =>
            event.type === "item.completed" &&
            event.payload.itemType === "context_compaction" &&
            event.payload.status === "failed",
        );
        assert.isDefined(failedItem);
        assert.isDefined(failedItem?.itemId);
        if (failedItem?.type === "item.completed") {
          assert.include(failedItem.payload.detail ?? "", "Compaction rejected by provider");
          assert.equal(
            (failedItem.payload.data as { trigger?: string } | undefined)?.trigger,
            "manual",
          );
        }
        const readyReset = events.find(
          (event) =>
            event.type === "session.state.changed" &&
            event.payload.state === "ready" &&
            event.payload.reason === "status:compact_failed",
        );
        assert.isDefined(readyReset);
        yield* provider.stopSession({ threadId });
      }),
  );

  it.effect("dies when an active session conflicts with its persisted binding", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const threadId = asThreadId("thread-binding-mismatch");

      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-binding-mismatch",
        runtimeMode: "full-access",
      });
      yield* directory.upsert({
        threadId,
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        runtimeMode: "full-access",
      });

      const exit = yield* Effect.exit(provider.listSessions());
      assert.equal(Exit.hasDies(exit), true);
      yield* directory.upsert({
        threadId,
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        runtimeMode: "full-access",
      });
    }),
  );

  it.effect("stops stale sessions in other providers after a successful replacement start", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-provider-replacement");

      const codexSession = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-provider-replacement",
        runtimeMode: "full-access",
      });

      routing.codex.stopSession.mockClear();
      routing.claude.stopSession.mockClear();

      const claudeSession = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId,
        cwd: "/tmp/project-provider-replacement",
        runtimeMode: "full-access",
      });

      assert.equal(codexSession.provider, "codex");
      assert.equal(claudeSession.provider, "claudeAgent");
      assert.deepEqual(routing.codex.stopSession.mock.calls, [[threadId]]);
      assert.equal(routing.claude.stopSession.mock.calls.length, 0);

      const sessions = yield* provider.listSessions();
      assert.deepEqual(
        sessions
          .filter((session) => session.threadId === threadId)
          .map((session) => session.provider),
        ["claudeAgent"],
      );
    }),
  );

  it.effect("listSessions does not die while a replacement provider start is in flight", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-provider-replacement-in-flight");

      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-provider-replacement-in-flight",
        runtimeMode: "full-access",
      });

      const registered = yield* Deferred.make<void>();
      const releaseStart = yield* Deferred.make<void>();
      const startClaudeNormally = routing.claude.startSession.getMockImplementation()!;
      routing.claude.startSession.mockImplementationOnce((input) =>
        Effect.gen(function* () {
          const started = yield* startClaudeNormally(input);
          yield* Deferred.succeed(registered, undefined);
          yield* Deferred.await(releaseStart);
          return started;
        }),
      );

      const replacementFiber = yield* Effect.forkChild(
        provider.startSession(threadId, {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          cwd: "/tmp/project-provider-replacement-in-flight",
          runtimeMode: "full-access",
        }),
      );

      yield* Deferred.await(registered);
      const midHandoffSessions = yield* provider.listSessions();
      assert.deepEqual(
        midHandoffSessions
          .filter((session) => session.threadId === threadId)
          .map((session) => session.provider),
        ["codex"],
      );

      yield* Deferred.succeed(releaseStart, undefined);
      yield* Fiber.join(replacementFiber);

      const finalSessions = yield* provider.listSessions();
      assert.deepEqual(
        finalSessions
          .filter((session) => session.threadId === threadId)
          .map((session) => session.provider),
        ["claudeAgent"],
      );
    }),
  );

  it.effect(
    "listSessions does not die when a replacement handoff finishes between adapter snapshot and binding read",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-provider-replacement-completed-mid-list");

        yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          threadId,
          cwd: "/tmp/project-provider-replacement-completed-mid-list",
          runtimeMode: "full-access",
        });

        const codexSnapshotted = yield* Deferred.make<void>();
        const releaseListing = yield* Deferred.make<void>();
        const listClaudeNormally = routing.claude.listSessions.getMockImplementation()!;
        routing.claude.listSessions.mockImplementationOnce(() =>
          Effect.gen(function* () {
            yield* Deferred.succeed(codexSnapshotted, undefined);
            yield* Deferred.await(releaseListing);
            return yield* listClaudeNormally();
          }),
        );

        const listFiber = yield* Effect.forkChild(provider.listSessions());
        yield* Deferred.await(codexSnapshotted);

        // Complete the full handoff to Claude (including clearing the in-flight marker)
        // before `listSessions()` reads the persisted bindings.
        yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId,
          cwd: "/tmp/project-provider-replacement-completed-mid-list",
          runtimeMode: "full-access",
        });

        yield* Deferred.succeed(releaseListing, undefined);
        const sessions = yield* Fiber.join(listFiber);
        assert.deepEqual(
          sessions
            .filter((session) => session.threadId === threadId)
            .map((session) => session.provider),
          ["claudeAgent"],
        );
      }),
  );

  it.effect(
    "listSessions still dies on unrelated binding corruption while another provider start is in flight",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const threadId = asThreadId("thread-unrelated-corruption-mid-start");

        yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          threadId,
          cwd: "/tmp/project-unrelated-corruption-mid-start",
          runtimeMode: "full-access",
        });
        // Corrupt the persisted binding to an unrelated provider (pi) while codex is live.
        yield* directory.upsert({
          threadId,
          provider: ProviderDriverKind.make("pi"),
          providerInstanceId: ProviderInstanceId.make("pi"),
          runtimeMode: "full-access",
        });

        const registered = yield* Deferred.make<void>();
        const releaseStart = yield* Deferred.make<void>();
        const startClaudeNormally = routing.claude.startSession.getMockImplementation()!;
        routing.claude.startSession.mockImplementationOnce((input) =>
          Effect.gen(function* () {
            const started = yield* startClaudeNormally(input);
            yield* Deferred.succeed(registered, undefined);
            yield* Deferred.await(releaseStart);
            return started;
          }),
        );

        const replacementFiber = yield* Effect.forkChild(
          provider.startSession(threadId, {
            provider: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: claudeAgentInstanceId,
            threadId,
            cwd: "/tmp/project-unrelated-corruption-mid-start",
            runtimeMode: "full-access",
          }),
        );

        yield* Deferred.await(registered);
        const exit = yield* Effect.exit(provider.listSessions());
        assert.equal(Exit.hasDies(exit), true);

        yield* Deferred.succeed(releaseStart, undefined);
        yield* Fiber.join(replacementFiber);
      }),
  );

  it.effect(
    "listSessions only reads bindings for active sessions and skips directory when idle",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;

        const staleThreadId = asThreadId("thread-list-sessions-inactive-historical");
        const activeThreadId = asThreadId("thread-list-sessions-active");
        yield* directory.upsert({
          threadId: staleThreadId,
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          runtimeMode: "full-access",
        });

        yield* routing.codex.stopAll();
        yield* routing.claude.stopAll();

        const listThreadIdsSpy = vi.spyOn(directory, "listThreadIds");
        const getBindingSpy = vi.spyOn(directory, "getBinding");
        try {
          const emptySessions = yield* provider.listSessions();
          assert.deepEqual(emptySessions, []);
          assert.equal(listThreadIdsSpy.mock.calls.length, 0);
          assert.equal(getBindingSpy.mock.calls.length, 0);

          yield* provider.startSession(activeThreadId, {
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: codexInstanceId,
            threadId: activeThreadId,
            cwd: "/tmp/project-list-sessions-active",
            runtimeMode: "full-access",
          });

          listThreadIdsSpy.mockClear();
          getBindingSpy.mockClear();

          const activeSessions = yield* provider.listSessions();
          assert.deepEqual(
            activeSessions.map((session) => session.threadId),
            [activeThreadId],
          );
          assert.equal(listThreadIdsSpy.mock.calls.length, 0);
          assert.deepEqual(getBindingSpy.mock.calls, [[activeThreadId]]);
        } finally {
          listThreadIdsSpy.mockRestore();
          getBindingSpy.mockRestore();
        }
      }),
  );

  it.effect("an automatic account switch sends only on the prepared account and live session", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-guarded-switch");
      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      const send = {
        threadId,
        input: "continue",
        modelSelection: createModelSelection(codexInstanceId, "gpt-5"),
        requireSharedHistory: true,
      } as const;
      routing.codex.sendTurn.mockClear();
      const moved = yield* Effect.flip(
        provider.sendTurn({
          ...send,
          modelSelection: createModelSelection(ProviderInstanceId.make("codex-work"), "gpt-5"),
        }),
      );
      assert.instanceOf(moved, ProviderValidationError);
      assert.include(moved.issue, "prepared account");
      assert.equal(routing.codex.sendTurn.mock.calls.length, 0);
      yield* provider.sendTurn(send);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);

      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      const stale = yield* Effect.flip(provider.sendTurn(send));
      assert.instanceOf(stale, ProviderValidationError);
      assert.include(stale.issue, "prepared account");
      assert.equal(routing.codex.startSession.mock.calls.length, 0);
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("recovers stale sessions for sendTurn using persisted cwd", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const initial = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        cwd: "/tmp/project-send-turn",
        runtimeMode: "full-access",
      });

      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      routing.codex.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "resume",
        attachments: [],
      });

      assert.equal(routing.codex.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.codex.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "codex");
        assert.equal(startPayload.cwd, "/tmp/project-send-turn");
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.codex.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("a session started again inside sendTurn gets the brief as it is now", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-brief");
      routing.project.brief = "Brief v1";
      routing.codex.startSession.mockClear();

      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/project-brief",
        runtimeMode: "full-access",
        // Only the lookup decides it.
        projectInstructions: "From the caller",
      });
      const started = routing.codex.startSession.mock.calls[0]?.[0] as
        | { readonly projectInstructions?: string }
        | undefined;
      assert.equal(started?.projectInstructions, "Brief v1");

      // The user edits the brief; the session stops and comes back on the next turn.
      routing.project.brief = "Brief v2";
      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      yield* provider.sendTurn({ threadId, input: "go on", attachments: [] });

      const recovered = routing.codex.startSession.mock.calls[0]?.[0] as
        | { readonly projectInstructions?: string }
        | undefined;
      assert.equal(recovered?.projectInstructions, "Brief v2");
      routing.project.brief = undefined;
    }),
  );

  it.effect("a session in a worktree starts with its ports, with or without a brief", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      routing.project.worktrees.set("/tmp/worktree-a", {
        environment: { PORT: "20010" },
        instruction: "Ports 20010 to 20019 are yours.",
      });
      const startIn = (cwd: string) =>
        Effect.gen(function* () {
          const threadId = asThreadId(`thread-ports-${cwd}`);
          routing.codex.startSession.mockClear();
          yield* provider.startSession(threadId, {
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: codexInstanceId,
            threadId,
            cwd,
            runtimeMode: "full-access",
          });
          return routing.codex.startSession.mock.calls[0]?.[0] as ProviderAdapterSessionStartInput;
        });

      const bare = yield* startIn("/tmp/worktree-a");
      assert.equal(bare.projectInstructions, "Ports 20010 to 20019 are yours.");
      assert.deepEqual(bare.worktreeEnvironment, { PORT: "20010" });

      routing.project.brief = "Brief";
      const briefed = yield* startIn("/tmp/worktree-a");
      assert.equal(briefed.projectInstructions, "Ports 20010 to 20019 are yours.\n\nBrief");

      const elsewhere = yield* startIn("/tmp/project-main");
      assert.equal(elsewhere.projectInstructions, "Brief");
      assert.isUndefined(elsewhere.worktreeEnvironment);
      routing.project.brief = undefined;
      routing.project.worktrees.clear();
    }),
  );

  it.effect("sends the note summaries along when the list goes by title", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const note = { title: "Flaky test", summary: "x".repeat(200) };
      const startWith = (id: string, notes: ReadonlyArray<typeof note>) =>
        Effect.gen(function* () {
          routing.project.notes = notes;
          routing.codex.startSession.mockClear();
          yield* provider.startSession(asThreadId(id), {
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: codexInstanceId,
            threadId: asThreadId(id),
            cwd: "/tmp/project-notes",
            runtimeMode: "full-access",
            roomTools: true,
          });
          return routing.codex.startSession.mock.calls[0]?.[0] as ProviderSessionStartInput;
        });

      const long = yield* startWith(
        "thread-notes-long",
        Array.from({ length: 40 }, () => note),
      );
      assert.notInclude(long.projectInstructions ?? "", note.summary);
      assert.include(long.projectInstructionsWithoutNoteTools ?? "", note.summary);
      assert.notInclude(long.projectInstructionsWithoutNoteTools ?? "", "project_note_");

      const short = yield* startWith("thread-notes-short", [note]);
      assert.include(short.projectInstructions ?? "", note.summary);
      assert.isUndefined(short.projectInstructionsWithoutNoteTools);
      routing.project.notes = [];
    }),
  );

  it.effect("brings a recovered room runtime back with its room tools", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const initial = yield* provider.startSession(asThreadId("thread-room-recover"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-room-recover"),
        cwd: "/tmp/project-room",
        runtimeMode: "full-access",
        roomTools: true,
      });

      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();
      yield* provider.sendTurn({ threadId: initial.threadId, input: "resume", attachments: [] });

      const resumed = routing.codex.startSession.mock.calls[0]?.[0] as
        | { readonly roomTools?: boolean }
        | undefined;
      assert.equal(resumed?.roomTools, true);
    }),
  );

  it.effect(
    "brings a recovered runtime back with the app guide alone, not room tools an older start had",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-guide-recover");
        const start = (tools: { readonly roomTools?: true; readonly guideTools?: true }) =>
          provider.startSession(threadId, {
            provider: ProviderDriverKind.make("codex"),
            providerInstanceId: codexInstanceId,
            threadId,
            cwd: "/tmp/project-guide",
            runtimeMode: "full-access",
            ...tools,
          });
        // Once a room, then started again with rooms and the rest turned off.
        yield* start({ roomTools: true });
        const initial = yield* start({ guideTools: true });

        yield* routing.codex.stopAll();
        routing.codex.startSession.mockClear();
        yield* provider.sendTurn({ threadId: initial.threadId, input: "resume", attachments: [] });

        const resumed = routing.codex.startSession.mock.calls[0]?.[0] as
          | { readonly roomTools?: boolean; readonly guideTools?: boolean }
          | undefined;
        assert.equal(resumed?.guideTools, true);
        assert.equal(resumed?.roomTools, undefined);
      }),
  );

  it.effect(
    "brings a recovered runtime back with all tool grants it started with, and clears grants dropped on a later start",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-all-tools-recover");
        const initial = yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          threadId,
          cwd: "/tmp/project-tools",
          runtimeMode: "full-access",
          roomTools: true,
          scheduleTools: true,
          scheduledRunTools: true,
          agentPages: true,
          artifacts: true,
          commandRequests: true,
          deviceTools: true,
        });

        yield* routing.codex.stopAll();
        routing.codex.startSession.mockClear();
        yield* provider.sendTurn({ threadId: initial.threadId, input: "resume", attachments: [] });

        const resumed = routing.codex.startSession.mock.calls[0]?.[0] as
          | {
              readonly roomTools?: boolean;
              readonly scheduleTools?: boolean;
              readonly scheduledRunTools?: boolean;
              readonly agentPages?: boolean;
              readonly artifacts?: boolean;
              readonly commandRequests?: boolean;
              readonly deviceTools?: boolean;
            }
          | undefined;
        assert.equal(resumed?.roomTools, true);
        assert.equal(resumed?.scheduleTools, true);
        assert.equal(resumed?.scheduledRunTools, true);
        assert.equal(resumed?.agentPages, true);
        assert.equal(resumed?.artifacts, true);
        assert.equal(resumed?.commandRequests, true);
        assert.equal(resumed?.deviceTools, true);

        // A later start with those grants turned off clears them for subsequent recoveries.
        yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          threadId,
          cwd: "/tmp/project-tools",
          runtimeMode: "full-access",
          guideTools: true,
        });
        yield* routing.codex.stopAll();
        routing.codex.startSession.mockClear();
        yield* provider.sendTurn({ threadId, input: "resume-narrowed", attachments: [] });

        const narrowed = routing.codex.startSession.mock.calls[0]?.[0] as
          | {
              readonly guideTools?: boolean;
              readonly roomTools?: boolean;
              readonly scheduleTools?: boolean;
              readonly scheduledRunTools?: boolean;
              readonly agentPages?: boolean;
              readonly artifacts?: boolean;
              readonly commandRequests?: boolean;
              readonly deviceTools?: boolean;
            }
          | undefined;
        assert.equal(narrowed?.guideTools, true);
        assert.equal(narrowed?.roomTools, undefined);
        assert.equal(narrowed?.scheduleTools, undefined);
        assert.equal(narrowed?.scheduledRunTools, undefined);
        assert.equal(narrowed?.agentPages, undefined);
        assert.equal(narrowed?.artifacts, undefined);
        assert.equal(narrowed?.commandRequests, undefined);
        assert.equal(narrowed?.deviceTools, undefined);
      }),
  );

  it.effect("strips persisted deviceTools when recovering a General Chat binding", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const threadId = asThreadId("thread-general-chat-device-recovery");
      yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        cwd: "/tmp/general-chat",
        runtimeMode: "full-access",
        deviceTools: true,
      });
      yield* routing.codex.stopAll();
      routing.codex.startSession.mockClear();

      // Simulate a pre-fix General Chat binding that persisted `deviceTools: true`.
      routing.project.generalChatThreads.add(threadId);
      try {
        yield* provider.sendTurn({ threadId, input: "resume-general-chat", attachments: [] });
        const recovered = routing.codex.startSession.mock.calls[0]?.[0] as
          | { readonly deviceTools?: boolean }
          | undefined;
        assert.equal(recovered?.deviceTools, undefined);
      } finally {
        routing.project.generalChatThreads.delete(threadId);
      }
    }),
  );

  it.effect(
    "does not recover a stopped session for a subagent transcript read when the adapter lacks support",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const threadId = asThreadId("thread-transcript-stopped");
        yield* provider.startSession(threadId, {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          threadId,
          cwd: "/tmp/project-transcript-stopped",
          runtimeMode: "full-access",
        });

        yield* routing.codex.stopAll();
        routing.codex.startSession.mockClear();

        const result = yield* provider
          .readSubagentTranscript({
            threadId,
            agentId: "agent-1",
          })
          .pipe(Effect.result);

        assert.equal(result._tag, "Failure");
        assert.equal(routing.codex.startSession.mock.calls.length, 0);
      }),
  );

  it.effect("puts the device note in front for a driver without its own way to send it", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const start = (id: string, driver: "codex" | "claudeAgent") =>
        provider.startSession(asThreadId(id), {
          provider: ProviderDriverKind.make(driver),
          providerInstanceId: driver === "codex" ? codexInstanceId : claudeAgentInstanceId,
          threadId: asThreadId(id),
          cwd: "/tmp/project",
          runtimeMode: "full-access",
        });
      const codexSession = yield* start("thread-device-codex", "codex");
      const claudeSession = yield* start("thread-device-claude", "claudeAgent");
      routing.codex.sendTurn.mockClear();
      routing.claude.sendTurn.mockClear();

      for (const threadId of [codexSession.threadId, claudeSession.threadId]) {
        yield* provider.sendTurn({
          threadId,
          input: "hello",
          typed: { text: "hello" },
          deviceNote: "Sent from their phone.",
          attachments: [],
        });
      }

      const codexTurn = routing.codex.sendTurn.mock.calls[0]?.[0];
      assert.equal(codexTurn?.input, "Sent from their phone.\n\n---\n\nhello");
      assert.deepEqual(codexTurn?.typed, { text: "hello", context: "Sent from their phone." });
      assert.isUndefined(codexTurn?.deviceNote);
      const claudeTurn = routing.claude.sendTurn.mock.calls[0]?.[0];
      assert.equal(claudeTurn?.input, "hello");
      assert.equal(claudeTurn?.deviceNote, "Sent from their phone.");
    }),
  );

  it.effect(
    "merges contextAttachments into attachments for drivers that do not defer context",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const session = yield* provider.startSession(asThreadId("thread-ctx-att-codex"), {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          threadId: asThreadId("thread-ctx-att-codex"),
          cwd: "/tmp/project",
          modelSelection: createModelSelection(codexInstanceId, "gpt-5.3-codex"),
          runtimeMode: "full-access",
        });
        routing.codex.sendTurn.mockClear();

        const currentImg = {
          type: "image" as const,
          id: "thread-ctx-att-codex-00000000-0000-4000-8000-000000000001",
          name: "new.png",
          mimeType: "image/png",
          sizeBytes: 64,
        };
        const carriedImg = {
          type: "image" as const,
          id: "thread-ctx-att-codex-00000000-0000-4000-8000-000000000002",
          name: "earlier.png",
          mimeType: "image/png",
          sizeBytes: 64,
        };

        yield* provider.sendTurn({
          threadId: session.threadId,
          input: "continue",
          attachments: [currentImg],
          contextAttachments: [carriedImg],
        });

        const sent = routing.codex.sendTurn.mock.calls[0]?.[0];
        assert.deepEqual(sent?.attachments, [currentImg, carriedImg]);
        assert.isUndefined(sent?.contextAttachments);
      }),
  );

  it.effect("recovers stale claudeAgent sessions for sendTurn using persisted cwd", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const initial = yield* provider.startSession(asThreadId("thread-claude-send-turn"), {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId: asThreadId("thread-claude-send-turn"),
        cwd: "/tmp/project-claude-send-turn",
        modelSelection: createModelSelection(
          ProviderInstanceId.make("claudeAgent"),
          "claude-opus-4-6",
          [{ id: "effort", value: "max" }],
        ),
        runtimeMode: "full-access",
      });

      yield* routing.claude.stopAll();
      routing.claude.startSession.mockClear();
      routing.claude.sendTurn.mockClear();

      yield* provider.sendTurn({
        threadId: initial.threadId,
        input: "resume with claude",
        attachments: [],
      });

      assert.equal(routing.claude.startSession.mock.calls.length, 1);
      const resumedStartInput = routing.claude.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          modelSelection?: unknown;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "claudeAgent");
        assert.equal(startPayload.cwd, "/tmp/project-claude-send-turn");
        assert.deepEqual(
          startPayload.modelSelection,
          createModelSelection(ProviderInstanceId.make("claudeAgent"), "claude-opus-4-6", [
            { id: "effort", value: "max" },
          ]),
        );
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }
      assert.equal(routing.claude.sendTurn.mock.calls.length, 1);
    }),
  );

  it.effect("lists no sessions after adapter runtime clears", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });
      yield* provider.startSession(asThreadId("thread-2"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-2"),
        runtimeMode: "full-access",
      });

      yield* routing.codex.stopAll();
      yield* routing.claude.stopAll();

      const remaining = yield* provider.listSessions();
      assert.equal(remaining.length, 0);
    }),
  );

  it.effect("persists runtime status transitions in provider_session_runtime", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;

      const threadId = asThreadId("thread-runtime-status");
      const session = yield* provider.startSession(threadId, {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId,
        runtimeMode: "full-access",
      });
      yield* provider.sendTurn({
        threadId: session.threadId,
        input: "hello",
        attachments: [],
      });

      const runningRuntime = yield* runtimeRepository.getByThreadId({
        threadId: session.threadId,
      });
      assert.equal(Option.isSome(runningRuntime), true);
      if (Option.isSome(runningRuntime)) {
        assert.equal(runningRuntime.value.status, "running");
        assert.deepEqual(runningRuntime.value.resumeCursor, session.resumeCursor);
        const payload = runningRuntime.value.runtimePayload;
        assert.equal(payload !== null && typeof payload === "object", true);
        if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
          const runtimePayload = payload as {
            cwd: string;
            model: string | null;
            activeTurnId: string | null;
            lastError: string | null;
            lastRuntimeEvent: string | null;
          };
          assert.equal(runtimePayload.cwd, session.cwd);
          assert.equal(runtimePayload.model, null);
          assert.equal(runtimePayload.activeTurnId, `turn-${String(session.threadId)}`);
          assert.equal(runtimePayload.lastError, null);
          assert.equal(runtimePayload.lastRuntimeEvent, "provider.sendTurn");
        }
      }
    }),
  );

  it.effect("reuses persisted resume cursor when startSession is called after a restart", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-service-start-"));
      const dbPath = path.join(tempDir, "orchestration.sqlite");
      const persistenceLayer = makeSqlitePersistenceLive(dbPath);
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(persistenceLayer),
      );

      const firstClaude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      const firstRegistry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("claudeAgent")]: firstClaude.adapter,
      });
      const firstDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const firstProviderLayer = makeProviderServiceWithScrubber().pipe(
        Layer.provide(ThreadSessionAdmissionPermissive),
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, firstRegistry)),
        Layer.provide(firstDirectoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(AnalyticsService.layerTest),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      const initial = yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        return yield* provider.startSession(asThreadId("thread-claude-start"), {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-claude-start"),
          cwd: "/tmp/project-claude-start",
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(firstProviderLayer));

      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        yield* provider.listSessions();
      }).pipe(Effect.provide(firstProviderLayer));

      const secondClaude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      const secondRegistry = makeAdapterRegistryMock({
        [ProviderDriverKind.make("claudeAgent")]: secondClaude.adapter,
      });
      const secondDirectoryLayer = ProviderSessionDirectoryLive.pipe(
        Layer.provide(runtimeRepositoryLayer),
      );
      const secondProviderLayer = makeProviderServiceWithScrubber().pipe(
        Layer.provide(ThreadSessionAdmissionPermissive),
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, secondRegistry)),
        Layer.provide(secondDirectoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provide(AnalyticsService.layerTest),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      );

      secondClaude.startSession.mockClear();

      const resumed = yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        return yield* provider.startSession(initial.threadId, {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: initial.threadId,
          cwd: "/tmp/project-claude-start",
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(secondProviderLayer));
      // Only a start that reopened a conversation says so.
      assert.equal(initial.resumed, undefined);
      assert.equal(resumed.resumed, true);

      assert.equal(secondClaude.startSession.mock.calls.length, 1);
      const resumedStartInput = secondClaude.startSession.mock.calls[0]?.[0];
      assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
      if (resumedStartInput && typeof resumedStartInput === "object") {
        const startPayload = resumedStartInput as {
          provider?: string;
          cwd?: string;
          resumeCursor?: unknown;
          threadId?: string;
        };
        assert.equal(startPayload.provider, "claudeAgent");
        assert.equal(startPayload.cwd, "/tmp/project-claude-start");
        assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
        assert.equal(startPayload.threadId, initial.threadId);
      }

      // A session a move carried here: bound with no runtime, resumed by the first start.
      const carriedThread = asThreadId("thread-claude-carried");
      const carriedCursor = { resume: "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b" };
      secondClaude.startSession.mockClear();
      yield* Effect.gen(function* () {
        const provider = yield* ProviderService;
        yield* provider.adoptNativeSession({
          threadId: carriedThread,
          instanceId: claudeAgentInstanceId,
          cursor: carriedCursor,
          runtimeMode: "full-access",
        });
        yield* provider.startSession(carriedThread, {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: carriedThread,
          cwd: "/tmp/moved-here",
          runtimeMode: "full-access",
        });
      }).pipe(Effect.provide(secondProviderLayer));
      const carriedStart = secondClaude.startSession.mock.calls[0]?.[0] as
        | { readonly resumeCursor?: unknown; readonly cwd?: string }
        | undefined;
      assert.deepEqual(carriedStart?.resumeCursor, carriedCursor);
      assert.equal(carriedStart?.cwd, "/tmp/moved-here");

      fs.rmSync(tempDir, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resumes the saved conversation on another account that shares its history", () =>
    Effect.gen(function* () {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-service-accounts-"));
      const dbPath = path.join(tempDir, "orchestration.sqlite");
      const persistenceLayer = makeSqlitePersistenceLive(dbPath);
      const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
        Layer.provide(persistenceLayer),
      );
      const claudeKind = ProviderDriverKind.make("claudeAgent");
      const workInstanceId = ProviderInstanceId.make("claudeAgent_work");
      const otherInstanceId = ProviderInstanceId.make("claudeAgent_other");
      // Main account and the extra one read the same history; a third keeps its own.
      const keyByInstance = new Map<string, string>([
        [String(claudeAgentInstanceId), "claude:home:/Users/me"],
        [String(workInstanceId), "claude:home:/Users/me"],
        [String(otherInstanceId), "claude:config:/elsewhere"],
      ]);
      const accountsRegistry = (
        adapter: ReturnType<typeof makeFakeCodexAdapter>["adapter"],
      ): ProviderAdapterRegistryShape => {
        const base = makeAdapterRegistryMock({ [claudeKind]: adapter });
        return {
          ...base,
          getByInstance: (instanceId) =>
            keyByInstance.has(String(instanceId))
              ? Effect.succeed(adapter)
              : base.getByInstance(instanceId),
          getInstanceInfo: (instanceId) => {
            const continuationKey = keyByInstance.get(String(instanceId));
            return continuationKey === undefined
              ? base.getInstanceInfo(instanceId)
              : Effect.succeed({
                  instanceId,
                  driverKind: claudeKind,
                  displayName: undefined,
                  enabled: true,
                  continuationIdentity: { driverKind: claudeKind, continuationKey },
                });
          },
        };
      };
      const providerLayerFor = (adapter: ReturnType<typeof makeFakeCodexAdapter>["adapter"]) =>
        makeProviderServiceWithScrubber().pipe(
          Layer.provide(ThreadSessionAdmissionPermissive),
          Layer.provide(Layer.succeed(ProviderAdapterRegistry, accountsRegistry(adapter))),
          Layer.provide(ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer))),
          Layer.provide(defaultServerSettingsLayer),
          Layer.provide(AnalyticsService.layerTest),
          Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
        );
      const threadId = asThreadId("thread-claude-accounts");
      const startOn = (
        providerInstanceId: ProviderInstanceId,
        adapter: ReturnType<typeof makeFakeCodexAdapter>["adapter"],
      ) =>
        Effect.gen(function* () {
          const provider = yield* ProviderService;
          return yield* provider.startSession(threadId, {
            provider: claudeKind,
            providerInstanceId,
            threadId,
            cwd: "/tmp/project-claude-accounts",
            runtimeMode: "full-access",
          });
        }).pipe(Effect.provide(providerLayerFor(adapter)));

      const initial = yield* startOn(
        claudeAgentInstanceId,
        makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER).adapter,
      );

      // After a restart, the work account picks the conversation up natively.
      const work = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      yield* startOn(workInstanceId, work.adapter);
      const workStart = work.startSession.mock.calls[0]?.[0] as { resumeCursor?: unknown };
      assert.deepEqual(workStart.resumeCursor, initial.resumeCursor);

      // An account with its own history never receives another's cursor.
      const other = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
      yield* startOn(otherInstanceId, other.adapter);
      const otherStart = other.startSession.mock.calls[0]?.[0] as { resumeCursor?: unknown };
      assert.equal(otherStart.resumeCursor, undefined);

      fs.rmSync(tempDir, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "reuses persisted cwd when startSession resumes a claude session without cwd input",
    () =>
      Effect.gen(function* () {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-provider-service-cwd-"));
        const dbPath = path.join(tempDir, "orchestration.sqlite");
        const persistenceLayer = makeSqlitePersistenceLive(dbPath);
        const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
          Layer.provide(persistenceLayer),
        );

        const firstClaude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
        const firstRegistry = makeAdapterRegistryMock({
          [ProviderDriverKind.make("claudeAgent")]: firstClaude.adapter,
        });
        const firstDirectoryLayer = ProviderSessionDirectoryLive.pipe(
          Layer.provide(runtimeRepositoryLayer),
        );
        const firstProviderLayer = makeProviderServiceWithScrubber().pipe(
          Layer.provide(ThreadSessionAdmissionPermissive),
          Layer.provide(Layer.succeed(ProviderAdapterRegistry, firstRegistry)),
          Layer.provide(firstDirectoryLayer),
          Layer.provide(defaultServerSettingsLayer),
          Layer.provide(AnalyticsService.layerTest),
          Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
        );

        const initial = yield* Effect.gen(function* () {
          const provider = yield* ProviderService;
          return yield* provider.startSession(asThreadId("thread-claude-cwd"), {
            provider: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: claudeAgentInstanceId,
            threadId: asThreadId("thread-claude-cwd"),
            cwd: "/tmp/project-claude-cwd",
            runtimeMode: "full-access",
          });
        }).pipe(Effect.provide(firstProviderLayer));

        const secondClaude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
        const secondRegistry = makeAdapterRegistryMock({
          [ProviderDriverKind.make("claudeAgent")]: secondClaude.adapter,
        });
        const secondDirectoryLayer = ProviderSessionDirectoryLive.pipe(
          Layer.provide(runtimeRepositoryLayer),
        );
        const secondProviderLayer = makeProviderServiceWithScrubber().pipe(
          Layer.provide(ThreadSessionAdmissionPermissive),
          Layer.provide(Layer.succeed(ProviderAdapterRegistry, secondRegistry)),
          Layer.provide(secondDirectoryLayer),
          Layer.provide(defaultServerSettingsLayer),
          Layer.provide(AnalyticsService.layerTest),
          Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
        );

        secondClaude.startSession.mockClear();

        yield* Effect.gen(function* () {
          const provider = yield* ProviderService;
          yield* provider.startSession(initial.threadId, {
            provider: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: claudeAgentInstanceId,
            threadId: initial.threadId,
            runtimeMode: "full-access",
          });
        }).pipe(Effect.provide(secondProviderLayer));

        assert.equal(secondClaude.startSession.mock.calls.length, 1);
        const resumedStartInput = secondClaude.startSession.mock.calls[0]?.[0];
        assert.equal(typeof resumedStartInput === "object" && resumedStartInput !== null, true);
        if (resumedStartInput && typeof resumedStartInput === "object") {
          const startPayload = resumedStartInput as {
            provider?: string;
            cwd?: string;
            resumeCursor?: unknown;
            resumeCursorCwd?: string;
            threadId?: string;
          };
          assert.equal(startPayload.provider, "claudeAgent");
          assert.equal(startPayload.cwd, "/tmp/project-claude-cwd");
          assert.equal(startPayload.resumeCursorCwd, "/tmp/project-claude-cwd");
          assert.deepEqual(startPayload.resumeCursor, initial.resumeCursor);
          assert.equal(startPayload.threadId, initial.threadId);
        }

        // Switching to a new cwd still passes the persisted binding's old cwd as resumeCursorCwd
        // even when resumeCursor is explicitly null, so cwd-bound adapters catch legacy switches.
        secondClaude.startSession.mockClear();
        yield* Effect.gen(function* () {
          const provider = yield* ProviderService;
          yield* provider.startSession(initial.threadId, {
            provider: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: claudeAgentInstanceId,
            threadId: initial.threadId,
            cwd: "/tmp/project-claude-main",
            resumeCursor: null,
            runtimeMode: "full-access",
          });
        }).pipe(Effect.provide(secondProviderLayer));

        const switchedStartInput = secondClaude.startSession.mock.calls[0]?.[0] as
          | { cwd?: string; resumeCursorCwd?: string }
          | undefined;
        assert.equal(switchedStartInput?.cwd, "/tmp/project-claude-main");
        assert.equal(switchedStartInput?.resumeCursorCwd, "/tmp/project-claude-cwd");

        fs.rmSync(tempDir, { recursive: true, force: true });
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const fanout = makeProviderServiceLayer();
fanout.layer("ProviderServiceLive fanout", (it) => {
  it.effect("fans out adapter turn completion events", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });

      const eventsRef = yield* Ref.make<Array<ProviderRuntimeEvent>>([]);
      const consumer = yield* Stream.runForEach(provider.streamEvents, (event) =>
        Ref.update(eventsRef, (current) => [...current, event]),
      ).pipe(Effect.forkChild);
      yield* advanceTestClock(50);

      const completedEvent: LegacyProviderRuntimeEvent = {
        type: "turn.completed",
        eventId: asEventId("evt-1"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        status: "completed",
      };

      fanout.codex.emit(completedEvent);
      yield* advanceTestClock(50);

      const events = yield* Ref.get(eventsRef);
      yield* Fiber.interrupt(consumer);

      assert.equal(
        events.some((entry) => entry.type === "turn.completed"),
        true,
      );
      assert.equal(
        events.some(
          (entry) =>
            entry.type === "turn.completed" && entry.providerInstanceId === codexInstanceId,
        ),
        true,
      );
    }),
  );

  it.effect("marks only the answer an outside agent gave as that agent's", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-answers"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-answers"),
        runtimeMode: "full-access",
      });
      const receivedRef = yield* Ref.make<Array<unknown>>([]);
      const consumer = yield* Stream.take(provider.streamEvents, 2).pipe(
        Stream.runForEach((event) =>
          Ref.update(receivedRef, (current) => [...current, event.payload]),
        ),
        Effect.forkChild,
      );
      yield* advanceTestClock(50);
      const answers = { color: "Blue" };
      const respond = (requestId: string, answeredBy?: string) =>
        provider.respondToUserInput({
          threadId: session.threadId,
          requestId: asRequestId(requestId),
          answers,
          ...(answeredBy !== undefined ? { answeredBy } : {}),
        });
      const resolve = (requestId: string) =>
        fanout.codex.emit({
          type: "user-input.resolved",
          eventId: asEventId(`evt-${requestId}`),
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:00.000Z",
          threadId: session.threadId,
          requestId: asRequestId(requestId),
          payload: { answers },
        });

      yield* respond("outside", "Scout (outside agent)");
      resolve("outside");
      // The agent's answer was refused, and the user gave their own.
      fanout.codex.respondToUserInput.mockImplementationOnce(() =>
        Effect.die(new Error("not taken")),
      );
      yield* respond("mine", "Scout (outside agent)").pipe(Effect.exit);
      yield* respond("mine");
      resolve("mine");

      yield* Fiber.join(consumer);
      assert.deepEqual(yield* Ref.get(receivedRef), [
        { answers, answeredBy: "Scout (outside agent)" },
        { answers },
      ]);
    }),
  );

  it.effect("fans out canonical runtime events in emission order", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-seq"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-seq"),
        runtimeMode: "full-access",
      });

      const receivedRef = yield* Ref.make<Array<ProviderRuntimeEvent>>([]);
      const consumer = yield* Stream.take(provider.streamEvents, 3).pipe(
        Stream.runForEach((event) => Ref.update(receivedRef, (current) => [...current, event])),
        Effect.forkChild,
      );
      yield* advanceTestClock(50);

      fanout.codex.emit({
        type: "tool.started",
        eventId: asEventId("evt-seq-1"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        toolKind: "command",
        title: "Ran command",
      });
      fanout.codex.emit({
        type: "tool.completed",
        eventId: asEventId("evt-seq-2"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        toolKind: "command",
        title: "Ran command",
      });
      fanout.codex.emit({
        type: "turn.completed",
        eventId: asEventId("evt-seq-3"),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        threadId: session.threadId,
        turnId: asTurnId("turn-1"),
        status: "completed",
      });

      yield* Fiber.join(consumer);
      const received = yield* Ref.get(receivedRef);
      assert.deepEqual(
        received.map((event) => event.eventId),
        [asEventId("evt-seq-1"), asEventId("evt-seq-2"), asEventId("evt-seq-3")],
      );
    }),
  );

  it.effect("keeps subscriber delivery ordered and isolates failing subscribers", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const session = yield* provider.startSession(asThreadId("thread-1"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });

      const receivedByHealthy: string[] = [];
      const expectedEventIds = new Set<string>(["evt-ordered-1", "evt-ordered-2", "evt-ordered-3"]);
      const healthyFiber = yield* Stream.take(provider.streamEvents, 3).pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            receivedByHealthy.push(event.eventId);
          }),
        ),
        Effect.forkChild,
      );
      const failingFiber = yield* Stream.take(provider.streamEvents, 1).pipe(
        Stream.runForEach(() => Effect.fail("listener crash")),
        Effect.forkChild,
      );
      yield* advanceTestClock(50);

      const events: ReadonlyArray<LegacyProviderRuntimeEvent> = [
        {
          type: "tool.completed",
          eventId: asEventId("evt-ordered-1"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:00.000Z",
          threadId: session.threadId,
          turnId: asTurnId("turn-1"),
          toolKind: "command",
          title: "Ran command",
          detail: "echo one",
        },
        {
          type: "message.delta",
          eventId: asEventId("evt-ordered-2"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:00.000Z",
          threadId: session.threadId,
          turnId: asTurnId("turn-1"),
          delta: "hello",
        },
        {
          type: "turn.completed",
          eventId: asEventId("evt-ordered-3"),
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-01-01T00:00:00.000Z",
          threadId: session.threadId,
          turnId: asTurnId("turn-1"),
          status: "completed",
        },
      ];

      for (const event of events) {
        fanout.codex.emit(event);
      }
      const failingResult = yield* Effect.result(Fiber.join(failingFiber));
      assert.equal(failingResult._tag, "Failure");
      yield* Fiber.join(healthyFiber);

      assert.deepEqual(
        receivedByHealthy.filter((eventId) => expectedEventIds.has(eventId)).slice(0, 3),
        ["evt-ordered-1", "evt-ordered-2", "evt-ordered-3"],
      );
    }),
  );

  it.effect("records provider metrics with the routed provider label", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const before = yield* Metric.snapshot;

      const session = yield* provider.startSession(asThreadId("thread-metrics"), {
        provider: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: claudeAgentInstanceId,
        threadId: asThreadId("thread-metrics"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });

      yield* provider.interruptTurn({ threadId: session.threadId });
      yield* provider.respondToRequest({
        threadId: session.threadId,
        requestId: asRequestId("req-metrics-1"),
        decision: "accept",
      });
      yield* provider.respondToUserInput({
        threadId: session.threadId,
        requestId: asRequestId("req-metrics-2"),
        answers: {
          sandbox_mode: "workspace-write",
        },
      });
      yield* provider.rollbackConversation({
        threadId: session.threadId,
        numTurns: 1,
      });
      yield* provider.stopSession({ threadId: session.threadId });

      const snapshots = yield* Metric.snapshot;

      assert.isAbove(
        recordedBetween(before, snapshots, "threadlines_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "interrupt",
          outcome: "success",
        }),
        0,
      );
      assert.isAbove(
        recordedBetween(before, snapshots, "threadlines_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "approval-response",
          outcome: "success",
        }),
        0,
      );
      assert.isAbove(
        recordedBetween(before, snapshots, "threadlines_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "user-input-response",
          outcome: "success",
        }),
        0,
      );
      assert.isAbove(
        recordedBetween(before, snapshots, "threadlines_provider_turns_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "rollback",
          outcome: "success",
        }),
        0,
      );
      assert.isAbove(
        recordedBetween(before, snapshots, "threadlines_provider_sessions_total", {
          provider: ProviderDriverKind.make("claudeAgent"),
          operation: "stop",
          outcome: "success",
        }),
        0,
      );
    }),
  );

  it.effect(
    "records sendTurn metrics with the resolved provider when modelSelection is omitted",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;

        const before = yield* Metric.snapshot;

        const session = yield* provider.startSession(asThreadId("thread-send-metrics"), {
          provider: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-send-metrics"),
          cwd: "/tmp/project-send-metrics",
          runtimeMode: "full-access",
        });

        yield* provider.sendTurn({
          threadId: session.threadId,
          input: "hello",
          attachments: [],
        });

        const snapshots = yield* Metric.snapshot;

        assert.isAbove(
          recordedBetween(before, snapshots, "threadlines_provider_turns_total", {
            provider: ProviderDriverKind.make("claudeAgent"),
            operation: "send",
            outcome: "success",
          }),
          0,
        );
        assert.isAbove(
          recordedBetween(before, snapshots, "threadlines_provider_turn_duration", {
            provider: ProviderDriverKind.make("claudeAgent"),
            operation: "send",
          }),
          0,
        );
      }),
  );
});

const validation = makeProviderServiceLayer();
validation.layer("ProviderServiceLive validation", (it) => {
  it.effect("rejects session starts without an explicit provider instance id", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      validation.codex.startSession.mockClear();
      const failure = yield* Effect.flip(
        provider.startSession(asThreadId("thread-missing-instance-id"), {
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-missing-instance-id"),
          runtimeMode: "full-access",
        }),
      );

      assert.instanceOf(failure, ProviderValidationError);
      assert.include(failure.issue, "Provider instance id is required for provider 'codex'.");
      assert.equal(validation.codex.startSession.mock.calls.length, 0);
    }),
  );

  it.effect("rejects mismatched provider kind and provider instance id", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      validation.codex.startSession.mockClear();
      validation.claude.startSession.mockClear();
      const failure = yield* Effect.flip(
        provider.startSession(asThreadId("thread-instance-mismatch"), {
          provider: ProviderDriverKind.make("codex"),
          providerInstanceId: claudeAgentInstanceId,
          threadId: asThreadId("thread-instance-mismatch"),
          runtimeMode: "full-access",
        }),
      );

      assert.instanceOf(failure, ProviderValidationError);
      assert.include(
        failure.issue,
        "Provider instance 'claudeAgent' belongs to driver 'claudeAgent', not 'codex'.",
      );
      assert.equal(validation.codex.startSession.mock.calls.length, 0);
      assert.equal(validation.claude.startSession.mock.calls.length, 0);
    }),
  );

  it.effect("returns ProviderValidationError for invalid input payloads", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;

      const failure = yield* Effect.result(
        provider.startSession(asThreadId("thread-validation"), {
          threadId: asThreadId("thread-validation"),
          provider: "invalid-provider",
          runtimeMode: "full-access",
        } as never),
      );

      assert.equal(failure._tag, "Failure");
      if (failure._tag !== "Failure") {
        return;
      }
      assert.equal(failure.failure._tag, "ProviderValidationError");
      if (failure.failure._tag !== "ProviderValidationError") {
        return;
      }
      assert.equal(failure.failure.operation, "ProviderService.startSession");
      assert.equal(failure.failure.issue.includes("invalid-provider"), true);
    }),
  );

  it.effect("accepts startSession when adapter has not emitted provider thread id yet", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const runtimeRepository = yield* ProviderSessionRuntimeRepository;

      validation.codex.startSession.mockImplementationOnce((input: ProviderSessionStartInput) =>
        Effect.sync(() => {
          const now = "2026-01-01T00:00:00.000Z";
          return {
            provider: ProviderDriverKind.make("codex"),
            status: "ready",
            threadId: input.threadId,
            runtimeMode: input.runtimeMode,
            cwd: input.cwd ?? process.cwd(),
            createdAt: now,
            updatedAt: now,
          } satisfies ProviderSession;
        }),
      );

      const session = yield* provider.startSession(asThreadId("thread-missing"), {
        provider: ProviderDriverKind.make("codex"),
        providerInstanceId: codexInstanceId,
        threadId: asThreadId("thread-missing"),
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });

      assert.equal(session.threadId, asThreadId("thread-missing"));

      const runtime = yield* runtimeRepository.getByThreadId({
        threadId: session.threadId,
      });
      assert.equal(Option.isSome(runtime), true);
      if (Option.isSome(runtime)) {
        assert.equal(runtime.value.threadId, session.threadId);
      }
    }),
  );
});

/**
 * The session fence and the proven stop,
 * against an admission whose fenced threads the test sets.
 */
function makeFencedProviderServiceLayer() {
  const codex = makeFakeCodexAdapter();
  const claude = makeFakeCodexAdapter(CLAUDE_AGENT_DRIVER);
  const fenced = new Set<string>();
  const noteBeforeStop = vi.fn((_sessionKey: ThreadId): Effect.Effect<void> => Effect.void);
  const confirmThreadStopped = vi.fn(
    (
      _threadId: ThreadId,
      _known: ReadonlyArray<ProviderStoppedSessionHint>,
    ): Effect.Effect<ProviderStopConfirmation> => Effect.succeed({ confirmed: true }),
  );
  const registry = makeAdapterRegistryMock({
    [ProviderDriverKind.make("codex")]: { ...codex.adapter, confirmThreadStopped, noteBeforeStop },
    // A driver that can't prove its stop.
    [ProviderDriverKind.make("claudeAgent")]: claude.adapter,
  });
  const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
    Layer.provide(SqlitePersistenceMemory),
  );
  const directoryLayer = ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer));
  const admission = Layer.succeed(
    ThreadSessionAdmission,
    ThreadSessionAdmission.of({
      refusal: (threadId) =>
        Effect.succeed(fenced.has(threadId) ? "This thread is moving to Mac mini." : null),
    }),
  );
  const layer = it.layer(
    Layer.mergeAll(
      makeProviderServiceWithScrubber().pipe(
        Layer.provide(admission),
        Layer.provide(Layer.succeed(ProviderAdapterRegistry, registry)),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provideMerge(AnalyticsService.layerTest),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      ),
      directoryLayer,
      runtimeRepositoryLayer,
      NodeServices.layer,
    ),
  );
  return { codex, claude, fenced, confirmThreadStopped, noteBeforeStop, layer };
}

const fence = makeFencedProviderServiceLayer();

fence.layer("ProviderServiceLive moving threads", (it) => {
  const MOVING = asThreadId("6f1d1e0a-7a51-4c3b-9d47-1a2b3c4d5e6f");
  const ROOM_AGENT = ThreadParticipantId.make("0b5c2a6e-9f1d-4e8a-8b7c-6d5e4f3a2b1c");
  const startOn = (instance: ProviderInstanceId, key: ThreadId) =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      return yield* provider.startSession(key, {
        provider: ProviderDriverKind.make(instance === codexInstanceId ? "codex" : "claudeAgent"),
        providerInstanceId: instance,
        threadId: key,
        cwd: "/tmp/project",
        runtimeMode: "full-access",
      });
    });

  it.effect("starts and recovers no session of a fenced thread, whatever its key", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const started = yield* startOn(codexInstanceId, MOVING);
      // The runtime is gone; the binding would bring it back.
      yield* fence.codex.stopSession(started.threadId);
      fence.codex.startSession.mockClear();
      fence.fenced.add(MOVING);

      const recovered = yield* provider
        .rollbackConversation({ threadId: MOVING, numTurns: 1 })
        .pipe(Effect.result);
      assert.equal(recovered._tag, "Failure");
      const roomAgent = yield* startOn(
        codexInstanceId,
        participantSessionKey(MOVING, ROOM_AGENT),
      ).pipe(Effect.result);
      assert.equal(roomAgent._tag, "Failure");
      assert.include(
        String(roomAgent._tag === "Failure" ? roomAgent.failure.message : ""),
        "moving to Mac mini",
      );
      assert.equal(fence.codex.startSession.mock.calls.length, 0);

      fence.fenced.delete(MOVING);
      yield* provider.rollbackConversation({ threadId: MOVING, numTurns: 1 });
      assert.equal(fence.codex.startSession.mock.calls.length, 1);
    }),
  );

  it.effect("quiesceThread stops every runtime of the thread and needs each driver's proof", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const other = asThreadId("thread-stays");
      yield* startOn(codexInstanceId, MOVING);
      yield* startOn(codexInstanceId, participantSessionKey(MOVING, ROOM_AGENT));
      yield* startOn(codexInstanceId, other);
      // The move's fence is up before its sessions stop.
      fence.fenced.add(MOVING);
      fence.noteBeforeStop.mockClear();

      assert.deepEqual(yield* provider.quiesceThread(MOVING), { confirmed: true });
      const left = (yield* provider.listSessions()).map((session) => session.threadId);
      assert.deepEqual(left, [other]);
      const [confirmedFor, known] = fence.confirmThreadStopped.mock.calls.at(-1)!;
      assert.equal(confirmedFor, MOVING);
      // With what the directory keeps of each session the driver ran for it,
      // for a driver whose own evidence a restart lost.
      assert.deepEqual(
        known.map((hint) => hint.sessionKey).toSorted(),
        [MOVING, participantSessionKey(MOVING, ROOM_AGENT)].toSorted(),
      );
      // What each stopping runtime started was noted first; a stop that isn't
      // for a move never reads the process table.
      assert.deepEqual(
        fence.noteBeforeStop.mock.calls.map(([key]) => key).toSorted(),
        [MOVING, participantSessionKey(MOVING, ROOM_AGENT)].toSorted(),
      );
      yield* provider.stopSession({ threadId: other });
      assert.equal(fence.noteBeforeStop.mock.calls.length, 2);
      fence.fenced.delete(MOVING);

      // A driver that can't prove its stop never passes for a thread it ran.
      yield* startOn(ProviderInstanceId.make("claudeAgent"), MOVING);
      const unproven = yield* provider.quiesceThread(MOVING);
      assert.deepEqual(unproven, {
        confirmed: false,
        reason: "claudeAgent can't confirm it stopped",
      });
      // Nor does one whose own proof failed.
      fence.confirmThreadStopped.mockImplementationOnce(() =>
        Effect.succeed({ confirmed: false, reason: "its process 4242 didn't exit" }),
      );
      assert.deepEqual(yield* provider.quiesceThread(MOVING), {
        confirmed: false,
        reason: "its process 4242 didn't exit",
      });
    }),
  );

  it.effect("waits for a recovery already under way, and stops what it opened", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const RECOVERING = asThreadId("8c2e4f6a-1b3d-4e5f-9a7b-2c4d6e8f0a1b");
      yield* startOn(codexInstanceId, RECOVERING);
      // The runtime is gone; a transcript read will bring it back.
      yield* fence.codex.stopSession(RECOVERING);
      const reached = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const startNormally = fence.codex.startSession.getMockImplementation()!;
      fence.codex.startSession.mockImplementationOnce((input) =>
        Deferred.succeed(reached, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(startNormally(input)),
        ),
      );
      const recovery = yield* provider
        .rollbackConversation({ threadId: RECOVERING, numTurns: 1 })
        .pipe(Effect.exit, Effect.forkChild);
      // It passed the fence and is opening the runtime when the move begins.
      yield* Deferred.await(reached);
      fence.fenced.add(RECOVERING);
      const quiesce = yield* provider.quiesceThread(RECOVERING).pipe(Effect.forkChild);
      for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
      assert.isUndefined(quiesce.pollUnsafe());

      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(recovery);
      assert.deepEqual(yield* Fiber.join(quiesce), { confirmed: true });
      const left = (yield* provider.listSessions()).filter(
        (session) => session.threadId === RECOVERING,
      );
      assert.deepEqual(left, []);
      // Any recovery from here is refused.
      const later = yield* provider
        .rollbackConversation({ threadId: RECOVERING, numTurns: 1 })
        .pipe(Effect.result);
      assert.equal(later._tag, "Failure");
      fence.fenced.delete(RECOVERING);
    }),
  );

  it.effect("a stop that finds its session already stopped by another counts as stopped", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      for (const gone of [
        (threadId: ThreadId) =>
          new ProviderAdapterSessionNotFoundError({ provider: "codex", threadId }),
        (threadId: ThreadId) =>
          new ProviderAdapterSessionClosedError({ provider: "codex", threadId }),
      ]) {
        const RACED = asThreadId("3d5f7b9c-2e4a-4c6e-8f0a-1b3c5d7e9f2a");
        yield* startOn(codexInstanceId, RACED);
        // A move's quiesce and the reactor's stop race: the other one got there first.
        const stopNormally = fence.codex.stopSession.getMockImplementation()!;
        fence.codex.stopSession.mockImplementationOnce((threadId) =>
          stopNormally(threadId).pipe(Effect.andThen(Effect.fail(gone(threadId)))),
        );
        const stopped = yield* provider.stopSession({ threadId: RACED }).pipe(Effect.result);
        assert.equal(stopped._tag, "Success");
        const left = (yield* provider.listSessions()).filter(
          (session) => session.threadId === RACED,
        );
        assert.deepEqual(left, []);
      }
    }),
  );
});

/** One agent that forgets by starting over (Antigravity's `new-session`). */
function makeStartingOverLayer() {
  const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
  const agent = makeFakeCodexAdapter(ANTIGRAVITY, { distinctStarts: true });
  // A runtime still stopping holds the revert until this is released.
  const hooks: {
    stopping: Effect.Effect<void> | undefined;
    /** Runs once, right after the next binding read: another writer landing then. */
    afterRead: Effect.Effect<void> | undefined;
  } = { stopping: undefined, afterRead: undefined };
  const deleteStoredSession = vi.fn(
    (_input: {
      readonly resumeCursor: unknown;
      readonly protectedCursors?: ReadonlyArray<unknown>;
    }) => Effect.void,
  );
  const { deleteThread: _deleteThread, ...baseAdapter } = agent.adapter;
  const adapter = {
    ...baseAdapter,
    capabilities: { ...baseAdapter.capabilities, conversationRollback: "new-session" as const },
    whenStopped: () => Effect.suspend(() => hooks.stopping ?? Effect.void),
    deleteStoredSession,
  };
  const runtimeRepositoryLayer = ProviderSessionRuntimeRepositoryLive.pipe(
    Layer.provide(SqlitePersistenceMemory),
  );
  const directoryLayer = Layer.effect(
    ProviderSessionDirectory,
    Effect.gen(function* () {
      const live = yield* ProviderSessionDirectory;
      return {
        ...live,
        getBinding: (threadId: ThreadId) =>
          live.getBinding(threadId).pipe(
            Effect.tap(() =>
              Effect.suspend(() => {
                const interleave = hooks.afterRead;
                hooks.afterRead = undefined;
                return interleave ?? Effect.void;
              }),
            ),
          ),
      };
    }),
  ).pipe(Layer.provide(ProviderSessionDirectoryLive.pipe(Layer.provide(runtimeRepositoryLayer))));
  const layer = it.layer(
    Layer.mergeAll(
      makeProviderServiceWithScrubber().pipe(
        Layer.provide(ThreadSessionAdmissionPermissive),
        Layer.provide(
          Layer.succeed(
            ProviderAdapterRegistry,
            makeAdapterRegistryMock({ [ANTIGRAVITY]: adapter }),
          ),
        ),
        Layer.provide(directoryLayer),
        Layer.provide(defaultServerSettingsLayer),
        Layer.provideMerge(AnalyticsService.layerTest),
        Layer.provide(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
      ),
      directoryLayer,
      runtimeRepositoryLayer,
      NodeServices.layer,
    ),
  );
  return { agent, ANTIGRAVITY, hooks, deleteStoredSession, layer };
}

const startingOver = makeStartingOverLayer();

startingOver.layer("ProviderServiceLive forgetting a conversation", (it) => {
  const instanceId = ProviderInstanceId.make("antigravity");
  const start = (key: ThreadId, resumeCursor?: unknown) =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      return yield* provider.startSession(key, {
        provider: startingOver.ANTIGRAVITY,
        providerInstanceId: instanceId,
        threadId: key,
        cwd: "/tmp/project",
        ...(resumeCursor !== undefined ? { resumeCursor } : {}),
        runtimeMode: "full-access",
      });
    });
  const lastStartCursor = () =>
    (
      startingOver.agent.startSession.mock.calls.at(-1)?.[0] as
        | { readonly resumeCursor?: unknown }
        | undefined
    )?.resumeCursor;

  it.effect(
    "forgets an idle agent's conversation without starting it, and seeds every start until a send carries the history",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const key = asThreadId("thread-starting-over");
        const first = yield* start(key);
        yield* startingOver.agent.stopSession(first.threadId);
        startingOver.agent.startSession.mockClear();

        const rollback = yield* provider.rollbackConversation({ threadId: key, numTurns: 1 });
        assert.isTrue(rollback.conversationRolledBack);
        // Nothing was started (or asked) to forget it.
        assert.equal(startingOver.agent.startSession.mock.calls.length, 0);
        assert.equal(startingOver.agent.rollbackThread.mock.calls.length, 0);
        const binding = Option.getOrUndefined(yield* directory.getBinding(key));
        assert.equal(binding?.resumeCursor ?? null, null);

        // A caller that still holds the old cursor can't reopen it.
        const reopened = yield* start(key, first.resumeCursor);
        assert.isUndefined(lastStartCursor());
        assert.isTrue(reopened.resumeFailed);
        // A restart before a send carried the history: still owed.
        yield* startingOver.agent.stopSession(key);
        const again = yield* start(key);
        assert.isUndefined(lastStartCursor());
        assert.isTrue(again.resumeFailed);

        // A late word from the runtime before clears nothing.
        yield* provider.noteHistoryDelivered({
          threadId: key,
          sessionCreatedAt: reopened.createdAt,
        });
        yield* startingOver.agent.stopSession(key);
        const stillOwed = yield* start(key);
        assert.isTrue(stillOwed.resumeFailed);

        yield* provider.noteHistoryDelivered({
          threadId: key,
          sessionCreatedAt: stillOwed.createdAt,
        });
        yield* startingOver.agent.stopSession(key);
        const whole = yield* start(key);
        assert.deepEqual(lastStartCursor(), stillOwed.resumeCursor);
        assert.isUndefined(whole.resumeFailed);
      }),
  );

  it.effect("owes a handed-over history until a send carries it, across a restart", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const key = asThreadId("thread-handed-over");
      const handedOver = yield* provider.startSession(key, {
        provider: startingOver.ANTIGRAVITY,
        providerInstanceId: instanceId,
        threadId: key,
        cwd: "/tmp/project",
        runtimeMode: "full-access",
        contextSeed: { version: 1, fromProvider: CODEX_DRIVER, entries: [] },
      });
      // The adapter carries the seed itself: this start owes none.
      assert.isUndefined(handedOver.resumeFailed);
      // A restart before a send carried it: the next start is seeded.
      yield* startingOver.agent.stopSession(key);
      const restarted = yield* start(key, handedOver.resumeCursor);
      assert.isUndefined(lastStartCursor());
      assert.isTrue(restarted.resumeFailed);
    }),
  );

  it.effect(
    "owes the history of a conversation the adapter couldn't reopen, across a restart",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const key = asThreadId("thread-resume-failed");
        const first = yield* start(key);
        yield* startingOver.agent.stopSession(key);
        // The adapter falls back to a new conversation, as Codex does.
        const startAsUsual = startingOver.agent.startSession.getMockImplementation();
        if (!startAsUsual) throw new Error("expected the fake start");
        startingOver.agent.startSession.mockImplementationOnce((input) =>
          startAsUsual(input).pipe(Effect.map((session) => ({ ...session, resumeFailed: true }))),
        );
        const fallback = yield* start(key, first.resumeCursor);
        assert.isTrue(fallback.resumeFailed);
        // A restart before a send carried the history: still owed.
        yield* startingOver.agent.stopSession(key);
        const restarted = yield* start(key, fallback.resumeCursor);
        assert.isUndefined(lastStartCursor());
        assert.isTrue(restarted.resumeFailed);
        yield* provider.noteHistoryDelivered({
          threadId: key,
          sessionCreatedAt: restarted.createdAt,
        });
      }),
  );

  it.effect("ends a runtime whose rollback can't stop it, and fails when it can't be ended", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const key = asThreadId("thread-starting-over-stuck");
      yield* start(key);
      const failing = new ProviderAdapterRequestError({
        provider: "antigravity",
        method: "rollbackThread",
        detail: "the agent did not stop",
      });
      startingOver.agent.rollbackThread.mockImplementationOnce(() => Effect.fail(failing));
      startingOver.agent.stopSession.mockClear();
      const ended = yield* provider.rollbackConversation({ threadId: key, numTurns: 1 });
      assert.isTrue(ended.conversationRolledBack);
      assert.equal(startingOver.agent.stopSession.mock.calls.length, 1);

      const stuck = asThreadId("thread-starting-over-unstoppable");
      yield* start(stuck);
      startingOver.agent.rollbackThread.mockImplementationOnce(() => Effect.fail(failing));
      startingOver.agent.stopSession.mockImplementationOnce(() => Effect.fail(failing));
      const refused = yield* Effect.result(
        provider.rollbackConversation({ threadId: stuck, numTurns: 1 }),
      );
      assert.equal(refused._tag, "Failure");
    }),
  );

  it.effect("waits for a stopping agent's process to go before the revert goes on", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const key = asThreadId("thread-starting-over-stopping");
      const first = yield* start(key);
      // Stopping: hasSession no longer reports it, its process is not gone.
      yield* startingOver.agent.stopSession(key);
      const gone = yield* Deferred.make<void>();
      startingOver.hooks.stopping = Deferred.await(gone);
      const revert = yield* provider
        .rollbackConversation({ threadId: key, numTurns: 1 })
        .pipe(Effect.forkChild);
      yield* advanceTestClock(1_000);
      assert.isUndefined(revert.pollUnsafe());
      const held = Option.getOrUndefined(yield* directory.getBinding(key));
      assert.deepEqual(held?.resumeCursor, first.resumeCursor);

      yield* Deferred.succeed(gone, undefined);
      const done = yield* Fiber.join(revert);
      startingOver.hooks.stopping = undefined;
      assert.isTrue(done.conversationRolledBack);
    }),
  );

  it.effect("ends a runtime that won't finish stopping, and fails the revert if it stays", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const key = asThreadId("thread-starting-over-stuck-stopping");
      yield* start(key);
      yield* startingOver.agent.stopSession(key);
      startingOver.agent.stopSession.mockClear();
      startingOver.hooks.stopping = Effect.never;
      const revert = yield* provider
        .rollbackConversation({ threadId: key, numTurns: 1 })
        .pipe(Effect.result, Effect.forkChild);
      yield* advanceTestClock(20_000);
      // The wait ran out: the runtime is ended, then waited on once more.
      assert.equal(startingOver.agent.stopSession.mock.calls.length, 1);
      yield* advanceTestClock(20_000);
      const outcome = yield* Fiber.join(revert);
      startingOver.hooks.stopping = undefined;
      assert.equal(outcome._tag, "Failure");
    }),
  );

  it.effect("fails the revert in bounded time when ending the runtime stalls too", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const key = asThreadId("thread-starting-over-stuck-stop-call");
      yield* start(key);
      yield* startingOver.agent.stopSession(key);
      startingOver.hooks.stopping = Effect.never;
      // The stop it falls back on never returns (a stalled stop holds its lock).
      startingOver.agent.stopSession.mockImplementationOnce(() => Effect.never);
      const revert = yield* provider
        .rollbackConversation({ threadId: key, numTurns: 1 })
        .pipe(Effect.result, Effect.forkChild);
      yield* advanceTestClock(60_000);
      const outcome = yield* Fiber.join(revert);
      startingOver.hooks.stopping = undefined;
      assert.equal(outcome._tag, "Failure");
    }),
  );

  it.effect("never lets an older runtime's acknowledgement or forget land on its replacement", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const key = asThreadId("thread-replaced-meanwhile");
      const older = yield* start(key);
      // Runtime A owes the history.
      yield* directory.upsert({
        threadId: key,
        provider: startingOver.ANTIGRAVITY,
        providerInstanceId: instanceId,
        runtimePayload: { historyOwed: true },
      });
      // Runtime B replaces it between A's read and A's write.
      const replace = directory.upsert({
        threadId: key,
        provider: startingOver.ANTIGRAVITY,
        providerInstanceId: instanceId,
        resumeCursor: { opaque: "runtime-b" },
        runtimePayload: { historyOwed: true, sessionCreatedAt: "2026-06-01T00:00:00.000Z" },
      });
      const replaced = () =>
        Effect.map(
          directory.getBinding(key),
          (binding) =>
            (Option.getOrUndefined(binding)?.runtimePayload ?? {}) as Record<string, unknown>,
        );
      startingOver.hooks.afterRead = replace.pipe(Effect.orDie);
      yield* provider.noteHistoryDelivered({ threadId: key, sessionCreatedAt: older.createdAt });
      // A write that read nothing first: B lands after it instead.
      if (startingOver.hooks.afterRead !== undefined) {
        startingOver.hooks.afterRead = undefined;
        yield* replace;
      }
      assert.equal((yield* replaced()).historyOwed, true);

      // The same for a lost-session exit that names A.
      startingOver.hooks.afterRead = replace.pipe(Effect.orDie);
      startingOver.agent.emit({
        type: "session.exited",
        eventId: asEventId("evt-lost-older-runtime"),
        provider: startingOver.ANTIGRAVITY,
        providerInstanceId: instanceId,
        threadId: key,
        createdAt: "2026-01-01T00:00:00.000Z",
        payload: { exitKind: "graceful", conversationLost: { sessionCreatedAt: older.createdAt } },
      });
      yield* advanceTestClock(20);
      if (startingOver.hooks.afterRead !== undefined) {
        startingOver.hooks.afterRead = undefined;
        yield* replace;
      }
      const binding = Option.getOrUndefined(yield* directory.getBinding(key));
      assert.deepEqual(binding?.resumeCursor, { opaque: "runtime-b" });
    }),
  );

  it.effect("owes the history when a send had to reopen a runtime that couldn't resume", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const directory = yield* ProviderSessionDirectory;
      const key = asThreadId("thread-recovered-fresh");
      yield* start(key);
      // The runtime went after the turn was prepared.
      yield* startingOver.agent.stopSession(key);
      const startAsUsual = startingOver.agent.startSession.getMockImplementation();
      if (!startAsUsual) throw new Error("expected the fake start");
      startingOver.agent.startSession.mockImplementationOnce((input) =>
        startAsUsual(input).pipe(Effect.map((session) => ({ ...session, resumeFailed: true }))),
      );
      const turn = yield* provider.sendTurn({ threadId: key, input: "go on", attachments: [] });
      assert.isTrue(turn.historyOwed);
      const binding = Option.getOrUndefined(yield* directory.getBinding(key));
      assert.equal(
        (binding?.runtimePayload as Record<string, unknown> | null | undefined)?.historyOwed,
        true,
      );
    }),
  );

  it.effect("stops a running agent's work through its rollback before forgetting", () =>
    Effect.gen(function* () {
      const provider = yield* ProviderService;
      const key = asThreadId("thread-starting-over-live");
      yield* start(key);
      startingOver.agent.rollbackThread.mockClear();
      const rollback = yield* provider.rollbackConversation({ threadId: key, numTurns: 2 });
      assert.isTrue(rollback.conversationRolledBack);
      assert.deepEqual(startingOver.agent.rollbackThread.mock.calls[0]?.slice(0, 2), [key, 2]);
    }),
  );

  it.effect("forgets a conversation the agent reports it can't go on with", () =>
    Effect.gen(function* () {
      const directory = yield* ProviderSessionDirectory;
      const key = asThreadId("thread-conversation-lost");
      const first = yield* start(key);
      // The service subscribes to the agent's events once it is up.
      yield* advanceTestClock(10);
      startingOver.agent.emit({
        type: "session.exited",
        eventId: asEventId("evt-conversation-lost"),
        provider: startingOver.ANTIGRAVITY,
        providerInstanceId: instanceId,
        threadId: key,
        createdAt: "2026-01-01T00:00:00.000Z",
        // A late exit of an older runtime leaves this one's conversation alone.
        payload: {
          exitKind: "graceful",
          conversationLost: { sessionCreatedAt: "2025-01-01T00:00:00.000Z" },
        },
      });
      yield* advanceTestClock(20);
      const kept = Option.getOrUndefined(yield* directory.getBinding(key));
      assert.deepEqual(kept?.resumeCursor, first.resumeCursor);
      // The runtime's cursor moves on with its turns; it is still the same session.
      yield* directory.upsert({
        threadId: key,
        provider: startingOver.ANTIGRAVITY,
        providerInstanceId: instanceId,
        resumeCursor: { moved: "on", after: first.resumeCursor ?? null },
      });
      startingOver.agent.emit({
        type: "session.exited",
        eventId: asEventId("evt-conversation-lost-own"),
        provider: startingOver.ANTIGRAVITY,
        providerInstanceId: instanceId,
        threadId: key,
        createdAt: "2026-01-01T00:00:00.000Z",
        payload: { exitKind: "graceful", conversationLost: { sessionCreatedAt: first.createdAt } },
      });
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const binding = Option.getOrUndefined(yield* directory.getBinding(key));
        if ((binding?.resumeCursor ?? null) === null) break;
        yield* advanceTestClock(5);
      }
      yield* startingOver.agent.stopSession(key);
      const reopened = yield* start(key, first.resumeCursor);
      assert.isUndefined(lastStartCursor());
      assert.isTrue(reopened.resumeFailed);
    }),
  );

  it.effect(
    "cleans up stored session files on rollback and thread deletion while protecting sibling thread cursors",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const primary = asThreadId("thread-cleanup-primary");
        const sibling = asThreadId("thread-cleanup-sibling");
        const first = yield* start(primary);
        const second = yield* start(sibling);
        yield* startingOver.agent.stopSession(primary);
        startingOver.agent.startSession.mockClear();
        startingOver.deleteStoredSession.mockClear();

        // Rollback cleans up the retired cursor and passes sibling's cursor as protected.
        const rollback = yield* provider.rollbackConversation({ threadId: primary, numTurns: 1 });
        assert.isTrue(rollback.conversationRolledBack);
        assert.equal(startingOver.agent.startSession.mock.calls.length, 0);
        assert.equal(startingOver.deleteStoredSession.mock.calls.length, 1);
        const rollbackCall = startingOver.deleteStoredSession.mock.calls[0]?.[0];
        assert.deepEqual(rollbackCall?.resumeCursor, first.resumeCursor);
        assert.isTrue(
          (rollbackCall?.protectedCursors ?? []).some(
            (cursor) => JSON.stringify(cursor) === JSON.stringify(second.resumeCursor),
          ),
        );

        // Deleting sibling cleans up its cursor without restarting it.
        yield* startingOver.agent.stopSession(sibling);
        startingOver.agent.startSession.mockClear();
        startingOver.deleteStoredSession.mockClear();
        yield* provider.deleteThread({ threadId: sibling });
        assert.equal(startingOver.agent.startSession.mock.calls.length, 0);
        assert.equal(startingOver.deleteStoredSession.mock.calls.length, 1);
        assert.deepEqual(
          startingOver.deleteStoredSession.mock.calls[0]?.[0]?.resumeCursor,
          second.resumeCursor,
        );

        // If the runtime is already stopping (`hasSession` is false) and `whenStopped` never
        // finishes within the timeout, deletion skips stored-file removal rather than racing.
        const racing = asThreadId("thread-cleanup-stopping");
        yield* start(racing);
        yield* startingOver.agent.stopSession(racing);
        startingOver.deleteStoredSession.mockClear();
        startingOver.hooks.stopping = Effect.never;
        const deleteFiber = yield* Effect.forkChild(provider.deleteThread({ threadId: racing }));
        yield* advanceTestClock(20_000);
        yield* Fiber.join(deleteFiber);
        startingOver.hooks.stopping = undefined;
        assert.equal(startingOver.deleteStoredSession.mock.calls.length, 0);
      }),
  );

  it.effect(
    "attaches the source binding's persisted ACP resumeCursor on native forks and skips forgotten ones",
    () =>
      Effect.gen(function* () {
        const provider = yield* ProviderService;
        const directory = yield* ProviderSessionDirectory;
        const source = asThreadId("thread-fork-source-binding");
        const branch = asThreadId("thread-fork-child-binding");
        const storedCursor = {
          schemaVersion: 1,
          sessionId: "acp-persisted-source-1",
          history: [{ turnId: "turn-1" }, { turnId: "turn-2" }],
        };
        yield* directory.upsert({
          threadId: source,
          provider: startingOver.ANTIGRAVITY,
          providerInstanceId: instanceId,
          status: "stopped",
          resumeCursor: storedCursor,
        });
        startingOver.agent.startSession.mockClear();

        yield* provider.startSession(branch, {
          provider: startingOver.ANTIGRAVITY,
          providerInstanceId: instanceId,
          threadId: branch,
          cwd: "/tmp/project",
          runtimeMode: "full-access",
          forkFrom: {
            providerThreadId: "acp-persisted-source-1",
            lastTurnId: "turn-2",
            // Even a caller-supplied stale cursor is replaced by the persisted binding.
            sourceResumeCursor: {
              schemaVersion: 1,
              sessionId: "acp-persisted-source-1",
              history: [{ turnId: "turn-1" }],
            },
          },
        });
        const forwardedFork = (
          startingOver.agent.startSession.mock.calls.at(-1)?.[0] as
            | { readonly forkFrom?: { readonly sourceResumeCursor?: unknown } }
            | undefined
        )?.forkFrom;
        assert.deepEqual(forwardedFork?.sourceResumeCursor, storedCursor);

        // Once the source binding is marked historyOwed (rolled back), even a caller-supplied
        // cursor is stripped rather than forwarded.
        yield* directory.upsert({
          threadId: source,
          provider: startingOver.ANTIGRAVITY,
          providerInstanceId: instanceId,
          status: "stopped",
          resumeCursor: storedCursor,
          runtimePayload: { historyOwed: true },
        });
        startingOver.agent.startSession.mockClear();
        const branch2 = asThreadId("thread-fork-child-binding-2");
        yield* provider.startSession(branch2, {
          provider: startingOver.ANTIGRAVITY,
          providerInstanceId: instanceId,
          threadId: branch2,
          cwd: "/tmp/project",
          runtimeMode: "full-access",
          forkFrom: {
            providerThreadId: "acp-persisted-source-1",
            lastTurnId: "turn-2",
            sourceResumeCursor: storedCursor,
          },
        });
        const secondFork = (
          startingOver.agent.startSession.mock.calls.at(-1)?.[0] as
            | { readonly forkFrom?: { readonly sourceResumeCursor?: unknown } }
            | undefined
        )?.forkFrom;
        assert.isUndefined(secondFork?.sourceResumeCursor);

        // Claude's cursor names its conversation `resume`; the fork gets it
        // too, so a side answer can see the source ran in Code Mode.
        const claudeSource = asThreadId("thread-fork-source-claude");
        const claudeCursor = {
          threadId: claudeSource,
          resume: "550e8400-e29b-41d4-a716-446655440000",
          turnCount: 3,
          codeMode: true,
        };
        yield* directory.upsert({
          threadId: claudeSource,
          provider: startingOver.ANTIGRAVITY,
          providerInstanceId: instanceId,
          status: "stopped",
          resumeCursor: claudeCursor,
        });
        startingOver.agent.startSession.mockClear();
        const claudeBranch = asThreadId("thread-fork-child-claude");
        yield* provider.startSession(claudeBranch, {
          provider: startingOver.ANTIGRAVITY,
          providerInstanceId: instanceId,
          threadId: claudeBranch,
          cwd: "/tmp/project",
          runtimeMode: "full-access",
          forkFrom: { providerThreadId: claudeCursor.resume },
        });
        const claudeFork = (
          startingOver.agent.startSession.mock.calls.at(-1)?.[0] as
            | { readonly forkFrom?: { readonly sourceResumeCursor?: unknown } }
            | undefined
        )?.forkFrom;
        assert.deepEqual(claudeFork?.sourceResumeCursor, claudeCursor);
      }),
  );
});
