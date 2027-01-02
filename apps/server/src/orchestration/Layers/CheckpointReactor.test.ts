// @effect-diagnostics nodeBuiltinImport:off
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  ProviderDriverKind,
  ProviderRuntimeEvent,
  ProviderSession,
  ProviderInstanceId,
  ThreadParticipantId,
  SettingsChangeRequestId,
} from "@threadlines/contracts";
import {
  CheckpointRef,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MessageId,
  ScheduledTaskId,
  type OrchestrationCheckpointFile,
  type OrchestrationCommand,
  ProjectId,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { checkpointHandover } from "../checkpointHandover.ts";
import { participantSessionKey } from "@threadlines/shared/threadParticipants";
import { turnAdmission } from "../turnAdmission.ts";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { CheckpointRevertLive } from "../../checkpointing/Layers/CheckpointRevert.ts";
import { CheckpointRevert } from "../../checkpointing/Services/CheckpointRevert.ts";
import { CheckpointStoreLive } from "../../checkpointing/Layers/CheckpointStore.ts";
import {
  CheckpointStore,
  type CheckpointStoreShape,
} from "../../checkpointing/Services/CheckpointStore.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import { RepositoryIdentityResolverLive } from "../../project/Layers/RepositoryIdentityResolver.ts";
import { ScheduledRunTurnEnds } from "../Services/ScheduledRunTurnEnds.ts";
import { CheckpointReactorLive } from "./CheckpointReactor.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { RuntimeReceiptBusLive } from "./RuntimeReceiptBus.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { ProjectionTurnRepositoryLive } from "../../persistence/Layers/ProjectionTurns.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
import { CheckpointReactor } from "../Services/CheckpointReactor.ts";
import type { CutTurn } from "../Services/ProviderCommandReactor.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../../provider/Services/ProviderService.ts";
import {
  checkpointPreTurnRefForThreadTurn,
  checkpointPreTurnRefForThreadTurnCount,
  checkpointRefForThreadTurn,
} from "../../checkpointing/Utils.ts";
import { ServerConfig } from "../../config.ts";
import { ProviderAdapterRequestError } from "../../provider/Errors.ts";
import { WorkspaceEntriesLive } from "../../workspace/Layers/WorkspaceEntries.ts";
import { WorkspacePathsLive } from "../../workspace/Layers/WorkspacePaths.ts";

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const asCheckpointRef = (value: string): CheckpointRef => CheckpointRef.make(value);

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

function createProviderServiceHarness(
  cwd: string,
  hasSession = true,
  sessionCwd = cwd,
  providerName: ProviderSession["provider"] = ProviderDriverKind.make("codex"),
  extraSessions: ReadonlyArray<ProviderSession> = [],
  conversationRollback?: "native" | "none" | "new-session",
  capabilitiesFail = false,
) {
  const now = "2026-01-01T00:00:00.000Z";
  const runtimeEventPubSub = Effect.runSync(PubSub.unbounded<ProviderRuntimeEvent>());
  const rollbackConversation = vi.fn(
    (_input: {
      readonly threadId: ThreadId;
      readonly numTurns: number;
      readonly targetUserMessageId?: MessageId;
    }): Effect.Effect<{ conversationRolledBack: boolean }, ProviderAdapterRequestError> =>
      Effect.succeed({ conversationRolledBack: true }),
  );

  const unsupported = <A>() =>
    Effect.die(new Error("Unsupported provider call in test")) as Effect.Effect<A, never>;
  const listSessions = () => {
    const primarySession: ReadonlyArray<ProviderSession> = hasSession
      ? [
          {
            provider: providerName,
            status: "ready",
            runtimeMode: "full-access",
            threadId: ThreadId.make("thread-1"),
            cwd: sessionCwd,
            createdAt: now,
            updatedAt: now,
          },
        ]
      : [];
    return Effect.succeed([
      ...primarySession,
      ...extraSessions,
    ] satisfies ReadonlyArray<ProviderSession>);
  };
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
    pauseThreadGoalForStop: () => unsupported(),
    getThreadGoal: () => Effect.succeed(null),
    clearThreadGoal: () => unsupported(),
    respondToRequest: () => unsupported(),
    respondToUserInput: () => unsupported(),
    stopSession: () => unsupported(),
    listSessions,
    quiesceThread: () => Effect.succeed({ confirmed: true } as const),
    exportNativeSession: () => Effect.succeed(null),
    importNativeSession: () => Effect.succeed({ refused: "not in this test" }),
    adoptNativeSession: () => Effect.void,
    forgetNativeSession: () => Effect.void,
    dropResumeCursor: () => Effect.void,
    noteHistoryDelivered: () => Effect.void,
    getCapabilities: () =>
      capabilitiesFail
        ? Effect.fail(
            new ProviderAdapterRequestError({
              provider: "antigravity",
              method: "getCapabilities",
              detail: "the instance is not reachable",
            }),
          )
        : Effect.succeed({
            sessionModelSwitch: "in-session",
            ...(conversationRollback !== undefined ? { conversationRollback } : {}),
          }),
    getInstanceInfo: (instanceId) =>
      Effect.succeed({
        instanceId,
        driverKind: ProviderDriverKind.make(providerName),
        displayName: undefined,
        enabled: true,
        continuationIdentity: {
          driverKind: ProviderDriverKind.make(providerName),
          continuationKey: `${providerName}:instance:${instanceId}`,
        },
      }),
    rollbackConversation,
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

  const emit = (event: LegacyProviderRuntimeEvent): void => {
    Effect.runSync(PubSub.publish(runtimeEventPubSub, event as unknown as ProviderRuntimeEvent));
  };

  return {
    service,
    rollbackConversation,
    emit,
  };
}

async function waitForThread(
  readModel: () => Promise<{
    readonly threads: ReadonlyArray<{
      readonly id: ThreadId;
      readonly latestTurn: { readonly turnId: string } | null;
      readonly checkpoints: ReadonlyArray<{
        readonly checkpointTurnCount: number;
        readonly files?: ReadonlyArray<OrchestrationCheckpointFile>;
        readonly status?: string;
      }>;
      readonly activities: ReadonlyArray<{
        readonly kind: string;
        readonly summary?: string | undefined;
        readonly payload?: unknown | undefined;
      }>;
    }>;
  }>,
  predicate: (thread: {
    latestTurn: { turnId: string } | null;
    checkpoints: ReadonlyArray<{
      checkpointTurnCount: number;
      files?: ReadonlyArray<OrchestrationCheckpointFile>;
      status?: string;
    }>;
    activities: ReadonlyArray<{
      kind: string;
      summary?: string | undefined;
      payload?: unknown | undefined;
    }>;
  }) => boolean,
  timeoutMs = 15_000,
) {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  const poll = async (): Promise<{
    latestTurn: { turnId: string } | null;
    checkpoints: ReadonlyArray<{
      checkpointTurnCount: number;
      files?: ReadonlyArray<OrchestrationCheckpointFile>;
      status?: string;
    }>;
    activities: ReadonlyArray<{
      kind: string;
      summary?: string | undefined;
      payload?: unknown | undefined;
    }>;
  }> => {
    const snapshot = await readModel();
    const thread = snapshot.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    if (thread && predicate(thread)) {
      return thread;
    }
    if ((await Effect.runPromise(Clock.currentTimeMillis)) >= deadline) {
      throw new Error("Timed out waiting for thread state.");
    }
    await Effect.runPromise(Effect.sleep("10 millis"));
    return poll();
  };
  return poll();
}

async function waitForEvent(
  engine: OrchestrationEngineShape,
  predicate: (event: { type: string }) => boolean,
  timeoutMs = 15_000,
) {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  const poll = async () => {
    const events = await Effect.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(Effect.map((chunk) => Array.from(chunk))),
    );
    if (events.some(predicate)) {
      return events;
    }
    if ((await Effect.runPromise(Clock.currentTimeMillis)) >= deadline) {
      throw new Error("Timed out waiting for orchestration event.");
    }
    await Effect.runPromise(Effect.sleep("10 millis"));
    return poll();
  };
  return poll();
}

function runGit(cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) {
  return execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
    ...(env === undefined ? {} : { env: { ...process.env, ...env } }),
  });
}

function createGitRepository() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "t3-checkpoint-handler-"));
  runGit(cwd, ["init", "--initial-branch=main"]);
  runGit(cwd, ["config", "user.email", "test@example.com"]);
  runGit(cwd, ["config", "user.name", "Test User"]);
  runGit(cwd, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(cwd, "README.md"), "v1\n", "utf8");
  runGit(cwd, ["add", "."]);
  runGit(cwd, ["commit", "-m", "Initial"]);
  return cwd;
}

function gitRefExists(cwd: string, ref: string): boolean {
  try {
    runGit(cwd, ["show-ref", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

function gitShowFileAtRef(cwd: string, ref: string, filePath: string): string {
  return runGit(cwd, ["show", `${ref}:${filePath}`]);
}

async function waitForGitRefExists(cwd: string, ref: string, timeoutMs = 15_000) {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  const poll = async (): Promise<void> => {
    if (gitRefExists(cwd, ref)) {
      return;
    }
    if ((await Effect.runPromise(Clock.currentTimeMillis)) >= deadline) {
      throw new Error(`Timed out waiting for git ref '${ref}'.`);
    }
    await Effect.runPromise(Effect.sleep("10 millis"));
    return poll();
  };
  return poll();
}

describe("CheckpointReactor", () => {
  let runtime: ManagedRuntime.ManagedRuntime<
    | OrchestrationEngineService
    | CheckpointReactor
    | CheckpointStore
    | CheckpointRevert
    | ProjectionSnapshotQuery
    | ProjectionTurnRepository,
    unknown
  > | null = null;
  let scope: Scope.Closeable | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    if (scope) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
    scope = null;
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  async function createHarness(options?: {
    readonly flushing?: TurnId[];
    readonly hasSession?: boolean;
    readonly seedFilesystemCheckpoints?: boolean;
    readonly projectWorkspaceRoot?: string;
    readonly threadWorktreePath?: string | null;
    readonly providerSessionCwd?: string;
    readonly providerName?: ProviderDriverKind;
    readonly includeConcurrentSession?: boolean;
    readonly extraProviderSessions?: ReadonlyArray<ProviderSession>;
    readonly gitStatusRefreshCalls?: Array<string>;
    readonly gitStatusRefreshDefect?: boolean;
    readonly conversationRollback?: "native" | "none" | "new-session";
    readonly capabilitiesFail?: boolean;
  }) {
    const cwd = createGitRepository();
    tempDirs.push(cwd);
    const now = "2026-01-01T00:00:00.000Z";
    const extraProviderSessions = [
      ...(options?.includeConcurrentSession
        ? [
            {
              provider: options?.providerName ?? ProviderDriverKind.make("codex"),
              status: "running" as const,
              runtimeMode: "full-access" as const,
              threadId: ThreadId.make("thread-2"),
              cwd,
              activeTurnId: asTurnId("turn-other-active"),
              createdAt: now,
              updatedAt: now,
            },
          ]
        : []),
      ...(options?.extraProviderSessions ?? []),
    ] satisfies ReadonlyArray<ProviderSession>;
    const provider = createProviderServiceHarness(
      cwd,
      options?.hasSession ?? true,
      options?.providerSessionCwd ?? cwd,
      options?.providerName ?? ProviderDriverKind.make("codex"),
      extraProviderSessions,
      options?.conversationRollback,
      options?.capabilitiesFail === true,
    );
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

    const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-checkpoint-reactor-test-",
    });
    const vcsStatusBroadcasterLayer = Layer.succeed(VcsStatusBroadcaster, {
      getStatus: () => Effect.die("getStatus should not be called in this test"),
      refreshLocalStatus: (cwd: string) =>
        Effect.sync(() => {
          options?.gitStatusRefreshCalls?.push(cwd);
          if (options?.gitStatusRefreshDefect) throw new Error("unexpected git refresh failure");
        }).pipe(
          Effect.as({
            isRepo: true,
            hasPrimaryRemote: false,
            isDefaultRef: true,
            refName: "main",
            hasWorkingTreeChanges: false,
            workingTree: { files: [], insertions: 0, deletions: 0 },
          }),
        ),
      refreshStatus: () => Effect.die("refreshStatus should not be called in this test"),
      refreshRemoteStatus: () => Effect.void,
      streamStatus: () => Stream.empty,
      observeLocalStatus: () => Stream.empty,
      observeMissingCheckouts: () => Stream.empty,
    });

    const layer = CheckpointReactorLive.pipe(
      Layer.provide(
        Layer.succeed(ScheduledRunTurnEnds, {
          beforeCaptureEnd: (_, turnId) =>
            Effect.sync(() => {
              options?.flushing?.push(turnId);
            }),
          onTurnEnd: () => Effect.void,
        }),
      ),
      Layer.provideMerge(CheckpointRevertLive),
      Layer.provideMerge(orchestrationLayer),
      Layer.provideMerge(projectionSnapshotLayer),
      Layer.provideMerge(ProjectionTurnRepositoryLive.pipe(Layer.provide(SqlitePersistenceMemory))),
      Layer.provideMerge(RuntimeReceiptBusLive),
      Layer.provideMerge(Layer.succeed(ProviderService, provider.service)),
      Layer.provideMerge(vcsStatusBroadcasterLayer),
      Layer.provideMerge(CheckpointStoreLive.pipe(Layer.provide(VcsDriverRegistry.layer))),
      Layer.provideMerge(
        WorkspaceEntriesLive.pipe(
          Layer.provide(WorkspacePathsLive),
          Layer.provideMerge(VcsDriverRegistry.layer),
        ),
      ),
      Layer.provideMerge(WorkspacePathsLive),
      Layer.provideMerge(VcsProcess.layer),
      Layer.provideMerge(ServerConfigLayer),
      Layer.provideMerge(NodeServices.layer),
    );

    runtime = ManagedRuntime.make(layer);
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
    const reactor = await runtime.runPromise(Effect.service(CheckpointReactor));
    const checkpointStore = await runtime.runPromise(Effect.service(CheckpointStore));
    scope = await Effect.runPromise(Scope.make("sequential"));
    await Effect.runPromise(reactor.start().pipe(Scope.provide(scope)));
    const drain = () => Effect.runPromise(reactor.drain);
    /** Starts the reactor again, as the server does after a restart. */
    const restart = async (cutTurns: ReadonlyArray<CutTurn>) => {
      await Effect.runPromise(Scope.close(scope!, Exit.void));
      scope = await Effect.runPromise(Scope.make("sequential"));
      await Effect.runPromise(reactor.start({ cutTurns }).pipe(Scope.provide(scope)));
      await drain();
    };

    const createdAt = now;
    await Effect.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-create"),
        projectId: asProjectId("project-1"),
        title: "Test Project",
        workspaceRoot: options?.projectWorkspaceRoot ?? cwd,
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
        worktreePath: options?.threadWorktreePath ?? cwd,
        createdAt,
      }),
    );

    if (options?.seedFilesystemCheckpoints ?? true) {
      await runtime.runPromise(
        checkpointStore.captureCheckpoint({
          cwd,
          checkpointRef: checkpointRefForThreadTurn(ThreadId.make("thread-1"), 0),
        }),
      );
      fs.writeFileSync(path.join(cwd, "README.md"), "v2\n", "utf8");
      await runtime.runPromise(
        checkpointStore.captureCheckpoint({
          cwd,
          checkpointRef: checkpointRefForThreadTurn(ThreadId.make("thread-1"), 1),
        }),
      );
      fs.writeFileSync(path.join(cwd, "README.md"), "v3\n", "utf8");
      await runtime.runPromise(
        checkpointStore.captureCheckpoint({
          cwd,
          checkpointRef: checkpointRefForThreadTurn(ThreadId.make("thread-1"), 2),
        }),
      );
    }

    const getRevertPlan = (input: { threadId: ThreadId; turnCount: number }) =>
      runtime === null
        ? Promise.reject(new Error("Harness runtime is unavailable."))
        : runtime.runPromise(
            Effect.flatMap(Effect.service(CheckpointRevert), (revert) =>
              revert.getRevertPlan(input),
            ),
          );

    return {
      engine,
      snapshotQuery,
      readModel: () => Effect.runPromise(snapshotQuery.getSnapshot()),
      turns: (threadId: ThreadId) =>
        runtime === null
          ? Promise.reject(new Error("Harness runtime is unavailable."))
          : runtime.runPromise(
              Effect.flatMap(Effect.service(ProjectionTurnRepository), (turns) =>
                turns.listByThreadId({ threadId }),
              ),
            ),
      provider,
      cwd,
      drain,
      restart,
      liveCheckpointStore: checkpointStore,
      checkpointStore: {
        captureCheckpoint: (input: { cwd: string; checkpointRef: CheckpointRef }) =>
          runtime === null
            ? Promise.reject(new Error("Harness runtime is unavailable."))
            : runtime.runPromise(checkpointStore.captureCheckpoint(input)),
      },
      undoTurnPaths: (threadId: ThreadId, turnId: TurnId, paths: string[]) =>
        runtime === null
          ? Promise.reject(new Error("Harness runtime is unavailable."))
          : runtime.runPromise(
              Effect.flatMap(Effect.service(CheckpointRevert), (revert) =>
                revert.undoTurnPaths({ threadId, edits: [{ turnId, paths }] }),
              ),
            ),
      getRevertPlan,
      /** What the dialog sends with every box checked. */
      selectAll: async (turnCount: number) => {
        const plan = await getRevertPlan({ threadId: ThreadId.make("thread-1"), turnCount });
        return {
          type: "thread.checkpoint.revert-files" as const,
          turnCount,
          files: (plan.files ?? []).flat(),
          expectedTurnId: plan.expectedTurnId,
          expectedCheckpoint: plan.expectedCheckpoint,
        };
      },
    };
  }

  it("captures pre-turn baseline on turn.started and post-turn checkpoint on turn.completed", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-capture"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-turn-started-1"),
      provider: ProviderDriverKind.make("codex"),

      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: ThreadId.make("thread-1"),
      turnId: asTurnId("turn-1"),
    });
    await waitForGitRefExists(
      harness.cwd,
      checkpointRefForThreadTurn(ThreadId.make("thread-1"), 0),
    );
    await waitForGitRefExists(
      harness.cwd,
      checkpointPreTurnRefForThreadTurn(ThreadId.make("thread-1"), asTurnId("turn-1")),
    );

    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-1"),
      provider: ProviderDriverKind.make("codex"),

      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: ThreadId.make("thread-1"),
      turnId: asTurnId("turn-1"),
      payload: { state: "completed" },
    });

    await waitForEvent(harness.engine, (event) => event.type === "thread.turn-diff-completed");
    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.latestTurn?.turnId === "turn-1" &&
        entry.checkpoints.length === 1 &&
        entry.activities.some((activity) => activity.summary === "Changed files"),
    );
    expect(thread.checkpoints[0]?.checkpointTurnCount).toBe(1);
    expect(
      thread.activities.some((activity) => {
        const payload = activity.payload as { itemType?: string; data?: { files?: unknown[] } };
        return (
          activity.kind === "tool.completed" &&
          payload.itemType === "file_change" &&
          Array.isArray(payload.data?.files) &&
          payload.data.files.length === 1
        );
      }),
    ).toBe(true);
    expect(
      gitRefExists(harness.cwd, checkpointRefForThreadTurn(ThreadId.make("thread-1"), 0)),
    ).toBe(true);
    expect(
      gitRefExists(harness.cwd, checkpointRefForThreadTurn(ThreadId.make("thread-1"), 1)),
    ).toBe(true);
    expect(
      gitRefExists(
        harness.cwd,
        checkpointPreTurnRefForThreadTurn(ThreadId.make("thread-1"), asTurnId("turn-1")),
      ),
    ).toBe(true);
    expect(
      gitShowFileAtRef(
        harness.cwd,
        checkpointRefForThreadTurn(ThreadId.make("thread-1"), 0),
        "README.md",
      ),
    ).toBe("v1\n");
    expect(
      gitShowFileAtRef(
        harness.cwd,
        checkpointRefForThreadTurn(ThreadId.make("thread-1"), 1),
        "README.md",
      ),
    ).toBe("v2\n");
  });

  it("ties a turn's snapshot to its last reply without reading the chat's history", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-1");
    const createdAt = "2026-01-01T00:00:00.000Z";
    const fullRead = vi.spyOn(harness.snapshotQuery, "getThreadDetailById");

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-turn-started-last-reply"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
    });
    await waitForGitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 0));
    // The last one sorts first by id, so only the order they came in finds it.
    for (const messageId of ["earlier-reply", "closing-reply"]) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.message.assistant.delta",
          commandId: CommandId.make(`cmd-${messageId}`),
          threadId,
          messageId: MessageId.make(messageId),
          delta: messageId,
          turnId,
          createdAt,
        }),
      );
    }
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-last-reply"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
      payload: { state: "completed" },
    });

    await waitForThread(harness.readModel, (entry) => entry.checkpoints.length === 1);
    await harness.drain();
    const snapshot = await harness.readModel();
    const thread = snapshot.threads.find((entry) => entry.id === threadId);
    expect(thread?.checkpoints[0]?.assistantMessageId).toBe("closing-reply");
    expect(fullRead).not.toHaveBeenCalled();
  });

  it("captures but does not finalize non-terminal provider diff placeholders", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-mid-diff-placeholder");
    const createdAt = "2026-01-01T00:00:05.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-mid-diff-placeholder"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");
    const fullRead = vi.spyOn(harness.snapshotQuery, "getThreadDetailById");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-mid-diff-placeholder"),
        threadId,
        turnId,
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("provider-diff:evt-mid-diff-placeholder"),
        status: "missing",
        files: [{ path: "README.md", kind: "modified", additions: 1, deletions: 1 }],
        assistantMessageId: MessageId.make("assistant:mid-diff-placeholder"),
        checkpointTurnCount: 1,
        completesTurn: false,
        createdAt,
      }),
    );
    await harness.drain();

    await waitForGitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 1));
    const snapshot = await harness.readModel();
    const thread = snapshot.threads.find((entry) => entry.id === threadId);
    expect(thread?.latestTurn).toMatchObject({
      turnId,
      state: "running",
      completedAt: null,
    });
    expect(thread?.checkpoints).toEqual([
      expect.objectContaining({
        turnId,
        checkpointRef: checkpointRefForThreadTurn(threadId, 1),
        status: "ready",
        files: [{ path: "README.md", kind: "modified", additions: 1, deletions: 1 }],
        assistantMessageId: "assistant:mid-diff-placeholder",
      }),
    ]);
    expect(fullRead).not.toHaveBeenCalled();
  });

  it("skips changed-file summaries from a shared checkout while another session is active", async () => {
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      includeConcurrentSession: true,
    });
    const createdAt = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-shared-checkout");

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-turn-started-shared-checkout"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
    });
    await waitForGitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 0));
    await waitForGitRefExists(harness.cwd, checkpointPreTurnRefForThreadTurn(threadId, turnId));

    fs.writeFileSync(path.join(harness.cwd, "README.md"), "changed by another session\n", "utf8");
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-shared-checkout"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
      payload: { state: "completed" },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.latestTurn?.turnId === "turn-shared-checkout" && entry.checkpoints.length === 1,
    );

    expect(thread.checkpoints[0]?.files).toEqual([]);
    expect(thread.activities.some((activity) => activity.summary === "Changed files")).toBe(false);
  });

  it("treats the checkout as shared when another thread's turn overlapped this turn's window", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-window-overlap");
    const turnStartedAt = "2026-01-01T00:01:00.000Z";

    // The completing turn's window opens here (latestTurn.startedAt).
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-window-overlap"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: turnStartedAt,
        },
        createdAt: turnStartedAt,
      }),
    );
    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-turn-started-window-overlap"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: turnStartedAt,
      threadId,
      turnId,
    });
    await waitForGitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 0));
    await waitForGitRefExists(harness.cwd, checkpointPreTurnRefForThreadTurn(threadId, turnId));

    // Another thread in the same checkout finishes a turn inside the window,
    // then goes idle — no live session remains for the instantaneous check.
    const otherThreadId = ThreadId.make("thread-2");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-create-other"),
        threadId: otherThreadId,
        projectId: asProjectId("project-1"),
        title: "Other Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: harness.cwd,
        createdAt: turnStartedAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-other-turn-complete"),
        threadId: otherThreadId,
        turnId: asTurnId("turn-other-finished"),
        completedAt: "2026-01-01T00:02:00.000Z",
        checkpointRef: asCheckpointRef("provider-diff:evt-other-finished"),
        status: "ready",
        files: [{ path: "EXTERNAL.md", kind: "modified", additions: 1, deletions: 0 }],
        checkpointTurnCount: 1,
        completesTurn: true,
        createdAt: "2026-01-01T00:02:00.000Z",
      }),
    );

    // The other session's write lands inside this thread's turn window.
    fs.writeFileSync(
      path.join(harness.cwd, "EXTERNAL.md"),
      "written by the other session\n",
      "utf8",
    );

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-window-overlap"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:02:30.000Z",
      threadId,
      turnId,
      payload: { state: "completed" },
    });
    await harness.drain();

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.latestTurn?.turnId === "turn-window-overlap" &&
        entry.checkpoints.length === 1 &&
        entry.checkpoints[0]?.status === "ready",
    );

    // Without window-based sharing detection this summary would claim
    // EXTERNAL.md for a turn that never touched it.
    expect(thread.checkpoints[0]?.files).toEqual([]);
  });

  it("keeps provider-reported shared-checkout summaries when final diffs include unreported paths", async () => {
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      includeConcurrentSession: true,
    });
    const createdAt = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-shared-provider-summary");
    const providerFiles: OrchestrationCheckpointFile[] = [
      {
        path: "README.md",
        kind: "modified",
        additions: 1,
        deletions: 1,
      },
    ];

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-turn-started-shared-provider-summary"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
    });
    await waitForGitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 0));
    await waitForGitRefExists(harness.cwd, checkpointPreTurnRefForThreadTurn(threadId, turnId));

    fs.writeFileSync(path.join(harness.cwd, "README.md"), "provider-owned edit\n", "utf8");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-provider-summary-placeholder"),
        threadId,
        turnId,
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("provider-diff:evt-shared-provider-summary"),
        status: "missing",
        files: providerFiles,
        checkpointTurnCount: 1,
        completesTurn: false,
        createdAt,
      }),
    );

    fs.writeFileSync(path.join(harness.cwd, "EXTERNAL.md"), "other session edit\n", "utf8");

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.checkpoints.length === 1 &&
        entry.checkpoints[0]?.status === "ready" &&
        entry.activities.some(
          (activity) => activity.kind === "tool.completed" && activity.summary === "Changed files",
        ),
    );

    expect(thread.checkpoints[0]?.files).toEqual(providerFiles);

    const fileActivity = thread.activities.find(
      (activity) => activity.kind === "tool.completed" && activity.summary === "Changed files",
    );
    const payload =
      fileActivity?.payload && typeof fileActivity.payload === "object"
        ? (fileActivity.payload as { data?: { files?: unknown } })
        : undefined;
    expect(payload?.data?.files).toEqual(providerFiles);

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-shared-provider-summary"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
      payload: { state: "completed" },
    });
    await harness.drain();

    const completedThread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.latestTurn?.turnId === "turn-shared-provider-summary" &&
        entry.checkpoints.length === 1 &&
        entry.checkpoints[0]?.status === "ready",
    );

    expect(completedThread.checkpoints[0]?.files).toEqual(providerFiles);
  });

  it("refreshes same-path shared-checkout summaries from the final checkpoint diff", async () => {
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      includeConcurrentSession: true,
    });
    const createdAt = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-shared-refresh-same-path-summary");
    const providerFiles: OrchestrationCheckpointFile[] = [
      {
        path: "README.md",
        kind: "modified",
        additions: 1,
        deletions: 1,
      },
    ];

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-turn-started-shared-refresh-same-path-summary"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
    });
    await waitForGitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 0));
    await waitForGitRefExists(harness.cwd, checkpointPreTurnRefForThreadTurn(threadId, turnId));

    fs.writeFileSync(path.join(harness.cwd, "README.md"), "early\n", "utf8");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-shared-refresh-same-path-placeholder"),
        threadId,
        turnId,
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("provider-diff:evt-shared-refresh-same-path"),
        status: "missing",
        files: providerFiles,
        checkpointTurnCount: 1,
        completesTurn: false,
        createdAt,
      }),
    );

    await waitForThread(
      harness.readModel,
      (entry) => entry.checkpoints.length === 1 && entry.checkpoints[0]?.status === "ready",
    );

    fs.writeFileSync(path.join(harness.cwd, "README.md"), "final\nmore\n", "utf8");
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-shared-refresh-same-path-summary"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
      payload: { state: "completed" },
    });
    await harness.drain();

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.latestTurn?.turnId === "turn-shared-refresh-same-path-summary" &&
        entry.checkpoints.length === 1 &&
        entry.checkpoints[0]?.status === "ready" &&
        entry.checkpoints[0]?.files?.[0]?.additions === 2,
    );

    expect(thread.checkpoints[0]?.files).toEqual([
      {
        path: "README.md",
        kind: "modified",
        additions: 2,
        deletions: 1,
      },
    ]);
  });

  it("does not replace an empty provider diff summary with shared-checkout Git changes", async () => {
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      includeConcurrentSession: true,
    });
    const createdAt = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-empty-provider-summary");

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-turn-started-empty-provider-summary"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
    });
    await waitForGitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 0));
    await waitForGitRefExists(harness.cwd, checkpointPreTurnRefForThreadTurn(threadId, turnId));

    fs.writeFileSync(path.join(harness.cwd, "README.md"), "changed outside provider\n", "utf8");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-empty-provider-summary-placeholder"),
        threadId,
        turnId,
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("provider-diff:evt-empty-provider-summary"),
        status: "missing",
        files: [],
        checkpointTurnCount: 1,
        completesTurn: false,
        createdAt,
      }),
    );

    await waitForThread(
      harness.readModel,
      (entry) => entry.checkpoints.length === 1 && entry.checkpoints[0]?.status === "ready",
    );

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-empty-provider-summary"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
      payload: { state: "completed" },
    });
    await harness.drain();

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.latestTurn?.turnId === "turn-empty-provider-summary" &&
        entry.checkpoints.length === 1 &&
        entry.checkpoints[0]?.status === "ready",
    );

    expect(thread.checkpoints[0]?.files).toEqual([]);
    expect(thread.activities.some((activity) => activity.summary === "Changed files")).toBe(false);
  });

  it("uses the per-turn pre-state for changed-file summaries when the branch advances between turns", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-turn-started-before-branch-move-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId: asTurnId("turn-before-branch-move-1"),
    });
    await waitForGitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 0));

    fs.writeFileSync(path.join(harness.cwd, "README.md"), "turn 1\n", "utf8");
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-before-branch-move-1"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId: asTurnId("turn-before-branch-move-1"),
      payload: { state: "completed" },
    });
    await waitForThread(
      harness.readModel,
      (entry) =>
        entry.latestTurn?.turnId === "turn-before-branch-move-1" && entry.checkpoints.length === 1,
    );

    runGit(harness.cwd, ["add", "README.md"]);
    runGit(harness.cwd, ["commit", "-m", "Commit first turn output"]);
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "external branch move\n", "utf8");
    runGit(harness.cwd, ["add", "README.md"]);
    runGit(harness.cwd, ["commit", "-m", "External branch movement"]);

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-turn-started-after-branch-move-2"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId: asTurnId("turn-after-branch-move-2"),
    });
    await waitForGitRefExists(
      harness.cwd,
      checkpointPreTurnRefForThreadTurn(threadId, asTurnId("turn-after-branch-move-2")),
    );
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-after-branch-move-2"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId: asTurnId("turn-after-branch-move-2"),
      payload: { state: "completed" },
    });

    await waitForThread(
      harness.readModel,
      (entry) =>
        entry.latestTurn?.turnId === "turn-after-branch-move-2" && entry.checkpoints.length === 2,
    );
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === threadId);
    const secondCheckpoint = thread?.checkpoints.find(
      (checkpoint) => checkpoint.checkpointTurnCount === 2,
    );
    expect(secondCheckpoint?.files).toEqual([]);

    const chainDiff = runGit(harness.cwd, [
      "diff",
      "--numstat",
      checkpointRefForThreadTurn(threadId, 1),
      checkpointRefForThreadTurn(threadId, 2),
    ]);
    expect(chainDiff).toContain("README.md");
  });

  it("leaves files a turn only merged in out of its summary and measures what stayed uncommitted", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-merges-upstream");
    const createdAt = "2026-01-01T00:00:00.000Z";

    // Upstream work that predates the turn; dated in the past so HEAD's
    // reflog places it before the pre-turn snapshot.
    const earlier = {
      GIT_AUTHOR_DATE: "2001-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2001-01-01T00:00:00Z",
    };
    const branch = runGit(harness.cwd, ["symbolic-ref", "--short", "HEAD"]).trim();
    runGit(harness.cwd, ["checkout", "-b", "upstream"], earlier);
    fs.writeFileSync(path.join(harness.cwd, "upstream.txt"), "a\nb\nc\n", "utf8");
    runGit(harness.cwd, ["add", "upstream.txt"], earlier);
    runGit(harness.cwd, ["commit", "-m", "Upstream work"], earlier);
    runGit(harness.cwd, ["checkout", branch], earlier);

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-turn-started-merges-upstream"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
    });
    await waitForGitRefExists(harness.cwd, checkpointPreTurnRefForThreadTurn(threadId, turnId));

    runGit(harness.cwd, ["merge", "--ff-only", "upstream"]);
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-merges-upstream"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
      payload: { state: "completed" },
    });

    await waitForThread(
      harness.readModel,
      (entry) => entry.latestTurn?.turnId === turnId && entry.checkpoints.length === 1,
    );
    const readModel = await harness.readModel();
    const checkpoint = readModel.threads.find((entry) => entry.id === threadId)?.checkpoints[0];
    expect(checkpoint?.files.map((file) => file.path)).toEqual(["README.md"]);
    expect(checkpoint?.threadDiffStat).toEqual({ additions: 1, deletions: 1 });
  });

  it("keeps the pending file summary when a later turn is projected before its capture", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const threadId = ThreadId.make("thread-1");
    const first = asTurnId("initial-turn");
    const next = asTurnId("provider-check-back");
    const createdAt = "2026-01-01T00:00:00.000Z";
    const provider = ProviderDriverKind.make("codex");
    const setSession = (id: string, activeTurnId: TurnId | null) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(id),
          threadId,
          session: {
            threadId,
            status: activeTurnId === null ? "ready" : "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
    const event = { provider, threadId, createdAt };
    await setSession("first-running", first);
    harness.provider.emit({
      ...event,
      type: "turn.started",
      eventId: EventId.make("first-started"),
      turnId: first,
    });
    await harness.drain();
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "pending edit\n", "utf8");
    // The session stream is ahead of the checkpoint queue. The check-back made no edits.
    await setSession("first-ready", null);
    await setSession("next-running", next);
    await setSession("next-ready", null);
    const latest = async () =>
      (await harness.readModel()).threads.find((entry) => entry.id === threadId)!;
    expect((await latest()).latestTurn?.turnId).toBe(next);
    harness.provider.emit({
      ...event,
      type: "turn.completed",
      eventId: EventId.make("first-ended"),
      turnId: first,
      payload: { state: "completed" },
    });
    harness.provider.emit({
      ...event,
      type: "turn.started",
      eventId: EventId.make("next-started"),
      turnId: next,
    });
    harness.provider.emit({
      ...event,
      type: "turn.completed",
      eventId: EventId.make("next-ended"),
      turnId: next,
      payload: { state: "completed" },
    });
    await harness.drain();

    const thread = await latest();
    expect(thread.latestTurn?.turnId).toBe(next);
    expect(
      thread.checkpoints.find((c) => c.turnId === first)?.files.map((file) => file.path),
    ).toEqual(["README.md"]);
  });

  it("refreshes a new turn's early diff before its own session start is projected", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const threadId = ThreadId.make("thread-1");
    const previous = asTurnId("previous");
    const turnId = asTurnId("new-with-early-diff");
    const createdAt = "2026-01-01T00:00:00.000Z";
    const provider = ProviderDriverKind.make("codex");
    const read = async () =>
      (await harness.readModel()).threads.find((entry) => entry.id === threadId)!;
    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("previous-start"),
      provider,
      threadId,
      createdAt,
      turnId: previous,
    });
    await harness.drain();
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("previous-end"),
      provider,
      threadId,
      createdAt,
      turnId: previous,
      payload: { state: "completed" },
    });
    await harness.drain();
    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("new-start"),
      provider,
      threadId,
      createdAt,
      turnId,
    });
    await harness.drain();
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "early\n", "utf8");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("new-placeholder"),
        threadId,
        turnId,
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("provider-diff:new"),
        status: "missing",
        files: [],
        checkpointTurnCount: 2,
        completesTurn: false,
        createdAt,
      }),
    );
    await harness.drain();
    const before = await read();
    expect(before.latestTurn).toMatchObject({ turnId: previous, state: "completed" });
    expect(before.session?.activeTurnId ?? null).toBeNull();
    const ref = checkpointRefForThreadTurn(threadId, 2);
    expect(gitShowFileAtRef(harness.cwd, ref, "README.md")).toBe("early\n");
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "final\n", "utf8");

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("new-end"),
      provider,
      threadId,
      createdAt,
      turnId,
      payload: { state: "completed" },
    });
    await harness.drain();

    const after = await read();
    expect(gitShowFileAtRef(harness.cwd, ref, "README.md")).toBe("final\n");
    expect(after.latestTurn).toMatchObject({ turnId, state: "completed" });
    expect(after.checkpoints).toMatchObject([{ turnId: previous }, { turnId }]);
  });

  it("refreshes an early diff checkpoint when the turn completes", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const createdAt = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-refresh-diff");

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-turn-started-refresh-diff"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
    });
    await waitForGitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 0));

    fs.writeFileSync(path.join(harness.cwd, "README.md"), "early\n", "utf8");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-placeholder-diff-refresh"),
        threadId,
        turnId,
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("provider-diff:evt-refresh"),
        status: "missing",
        files: [],
        checkpointTurnCount: 1,
        completesTurn: false,
        createdAt,
      }),
    );

    await waitForGitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 1));
    expect(
      gitShowFileAtRef(harness.cwd, checkpointRefForThreadTurn(threadId, 1), "README.md"),
    ).toBe("early\n");

    fs.writeFileSync(path.join(harness.cwd, "README.md"), "final\n", "utf8");
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-refresh-diff"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
      payload: { state: "completed" },
    });

    const refreshedRef = checkpointRefForThreadTurn(threadId, 1);
    await waitForThread(
      harness.readModel,
      (entry) =>
        entry.latestTurn?.turnId === "turn-refresh-diff" &&
        entry.checkpoints.length === 1 &&
        gitShowFileAtRef(harness.cwd, refreshedRef, "README.md") === "final\n",
    );
    expect(gitShowFileAtRef(harness.cwd, refreshedRef, "README.md")).toBe("final\n");
  });

  it("recomputes final changed-file summaries from the refreshed checkpoint", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const createdAt = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-refresh-summary");
    const providerFiles: OrchestrationCheckpointFile[] = [
      {
        path: "packages/contracts/src/ipc.ts",
        kind: "modified",
        additions: 2,
        deletions: 0,
      },
    ];

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-turn-started-refresh-summary"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
    });
    await waitForGitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 0));
    await waitForGitRefExists(harness.cwd, checkpointPreTurnRefForThreadTurn(threadId, turnId));

    const ipcPath = path.join(harness.cwd, "packages", "contracts", "src", "ipc.ts");
    fs.mkdirSync(path.dirname(ipcPath), { recursive: true });
    fs.writeFileSync(ipcPath, "export const one = 1;\nexport const two = 2;\n", "utf8");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-partial-provider-summary-placeholder"),
        threadId,
        turnId,
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("provider-diff:evt-partial-provider-summary"),
        status: "missing",
        files: providerFiles,
        checkpointTurnCount: 1,
        completesTurn: false,
        createdAt,
      }),
    );

    await waitForThread(
      harness.readModel,
      (entry) => entry.checkpoints.length === 1 && entry.checkpoints[0]?.status === "ready",
    );

    fs.writeFileSync(path.join(harness.cwd, "README.md"), "final\n", "utf8");
    const desktopMainPath = path.join(harness.cwd, "apps", "desktop", "src", "main.ts");
    fs.mkdirSync(path.dirname(desktopMainPath), { recursive: true });
    fs.writeFileSync(desktopMainPath, "export const main = true;\n", "utf8");

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-refresh-summary"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
      payload: { state: "completed" },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.latestTurn?.turnId === "turn-refresh-summary" &&
        entry.checkpoints.length === 1 &&
        entry.checkpoints[0]?.status === "ready" &&
        (entry.checkpoints[0]?.files?.length ?? 0) > 1,
    );

    expect(thread.checkpoints[0]?.files).toEqual(
      expect.arrayContaining([
        {
          path: "README.md",
          kind: "modified",
          additions: 1,
          deletions: 1,
        },
        // Both files are new this turn, and the summary says so.
        {
          path: "apps/desktop/src/main.ts",
          kind: "add",
          additions: 1,
          deletions: 0,
        },
        {
          path: "packages/contracts/src/ipc.ts",
          kind: "add",
          additions: 2,
          deletions: 0,
        },
      ]),
    );
    expect(thread.checkpoints[0]?.files).toHaveLength(3);
  });

  it("refreshes local git status state on turn completion using the session cwd", async () => {
    const gitStatusRefreshCalls: string[] = [];
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      gitStatusRefreshCalls,
    });

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-refresh-local-status"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: ThreadId.make("thread-1"),
      turnId: asTurnId("turn-refresh-local-status"),
      payload: { state: "completed" },
    });

    await harness.drain();

    expect(gitStatusRefreshCalls).toEqual([harness.cwd]);
  });

  it("clears the due capture when a git status refresh defect skips capture", async () => {
    const gitStatusRefreshCalls: string[] = [];
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      gitStatusRefreshCalls,
      gitStatusRefreshDefect: true,
    });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-refresh-defect");

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-refresh-defect"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:00:00.000Z",
      threadId,
      turnId,
      payload: { state: "completed" },
    });
    await vi.waitFor(() => expect(gitStatusRefreshCalls).toEqual([harness.cwd]));
    await harness.drain();

    expect(await Effect.runPromise(checkpointHandover.isFinalCaptureDue(threadId, turnId))).toBe(
      false,
    );
  });

  it("ignores auxiliary thread turn completion while primary turn is active", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-primary-running"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-main"),
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-turn-started-main"),
      provider: ProviderDriverKind.make("codex"),

      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: ThreadId.make("thread-1"),
      turnId: asTurnId("turn-main"),
    });
    await waitForGitRefExists(
      harness.cwd,
      checkpointRefForThreadTurn(ThreadId.make("thread-1"), 0),
    );

    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-aux"),
      provider: ProviderDriverKind.make("codex"),

      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: ThreadId.make("thread-1"),
      turnId: asTurnId("turn-aux"),
      payload: { state: "completed" },
    });

    await harness.drain();
    const midReadModel = await harness.readModel();
    const midThread = midReadModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(midThread?.checkpoints).toHaveLength(0);
    expect(
      (await harness.turns(ThreadId.make("thread-1"))).map((turn) => turn.turnId),
    ).not.toContain("turn-aux");

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-main"),
      provider: ProviderDriverKind.make("codex"),

      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: ThreadId.make("thread-1"),
      turnId: asTurnId("turn-main"),
      payload: { state: "completed" },
    });

    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.latestTurn?.turnId === "turn-main" && entry.checkpoints.length === 1,
    );
    expect(thread.checkpoints[0]?.checkpointTurnCount).toBe(1);
  });

  it("never checkpoints a room agent's own wake-up that ingestion turned away", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const createdAt = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.participant.add",
        commandId: CommandId.make("cmd-room-add"),
        threadId,
        participant: {
          id: astraId,
          handle: "GPT-6 Astra",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
        },
        createdAt,
      }),
    );
    // Astra, idle, woke itself up; ingestion turned the turn away. A second
    // wake-up has no decision at all (ingestion stalled, or it was
    // forgotten): from an agent not holding the thread, that is no either.
    await Effect.runPromise(
      turnAdmission.decide(participantSessionKey(threadId, astraId), "turn-wake", "rejected"),
    );
    for (const turnId of ["turn-wake", "turn-wake-undecided"]) {
      for (const type of ["turn.started", "turn.completed"] as const) {
        harness.provider.emit({
          type,
          eventId: EventId.make(`evt-${turnId}-${type}`),
          provider: ProviderDriverKind.make("codex"),
          createdAt,
          threadId,
          participantId: astraId,
          turnId: asTurnId(turnId),
          ...(type === "turn.completed" ? { payload: { state: "interrupted" } } : {}),
        } as never);
      }
    }
    await harness.drain();

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.checkpoints).toHaveLength(0);
    expect(thread?.latestTurn ?? null).toBeNull();
  });

  it("never checkpoints another agent's edits as a turn whose completion arrived late", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const createdAt = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");
    const dispatch = (command: Parameters<typeof harness.engine.dispatch>[0]) =>
      Effect.runPromise(harness.engine.dispatch(command));
    const session = (overrides: Record<string, unknown>) => ({
      threadId,
      status: "ready" as const,
      providerName: "codex",
      runtimeMode: "approval-required" as const,
      activeTurnId: null,
      lastError: null,
      updatedAt: createdAt,
      ...overrides,
    });
    await dispatch({
      type: "thread.participant.add",
      commandId: CommandId.make("cmd-handover-add"),
      threadId,
      participant: {
        id: astraId,
        handle: "GPT-6 Astra",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
      },
      createdAt,
    });
    await dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-handover-ready"),
      threadId,
      session: session({}),
      createdAt,
    });
    // The thread's own agent works a turn that ingestion admitted as main.
    await Effect.runPromise(
      turnAdmission.decide(participantSessionKey(threadId, null), "turn-own", "main"),
    );
    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-handover-started"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId: asTurnId("turn-own"),
    });
    await waitForGitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 0));
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");

    // Astra takes the thread and edits before the completion is processed.
    await dispatch({
      type: "thread.session.set",
      commandId: CommandId.make("cmd-handover-astra"),
      threadId,
      session: session({
        status: "running",
        participantId: astraId,
        activeTurnId: asTurnId("turn-astra"),
      }),
      createdAt,
    });
    fs.writeFileSync(path.join(harness.cwd, "astra.md"), "astra's work\n", "utf8");
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-handover-completed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId: asTurnId("turn-own"),
      payload: { state: "completed" },
    });

    await harness.drain();
    // Dropped rather than captured from a checkout holding astra's edits.
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.checkpoints).toHaveLength(0);
  });

  it.each(["unavailable", "changed", "empty"] as const)(
    "waits for ingestion only on a verified empty scheduled capture (%s)",
    async (scenario) => {
      const flushing: TurnId[] = [];
      const harness = await createHarness({ seedFilesystemCheckpoints: false, flushing });
      const threadId = ThreadId.make("thread-1");
      const turnId = asTurnId(`check-${scenario}`);
      const messageId = MessageId.make(`scheduled-check-${scenario}`);
      const createdAt = "2026-01-01T00:00:00.000Z";
      const provider = ProviderDriverKind.make("codex");
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.follow-up.submit",
          commandId: CommandId.make(`queue-${scenario}`),
          threadId,
          turnId,
          createdAt,
          delivery: "queue",
          message: { messageId, role: "user", text: "Inspect", attachments: [] },
          scheduledTaskId: ScheduledTaskId.make(`scheduled-${scenario}`),
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.follow-up.send-queued",
          commandId: CommandId.make(`send-${scenario}`),
          threadId,
          messageId,
          createdAt,
        }),
      );
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`bind-${scenario}`),
          threadId,
          createdAt,
          turnStartedBy: { messageId },
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: createdAt,
          },
        }),
      );
      const dispatch = vi.spyOn(harness.engine, "dispatch");
      harness.provider.emit({
        type: "turn.started",
        eventId: EventId.make(`start-${scenario}`),
        provider,
        threadId,
        turnId,
        createdAt,
      });
      await waitForGitRefExists(harness.cwd, checkpointPreTurnRefForThreadTurn(threadId, turnId));
      if (scenario === "changed") {
        fs.writeFileSync(path.join(harness.cwd, "README.md"), "edited\n", "utf8");
      }
      if (scenario === "unavailable") {
        // Always start with a real baseline, then force this comparison to fail.
        const diff = harness.liveCheckpointStore.diffCheckpoints;
        vi.spyOn(harness.liveCheckpointStore, "diffCheckpoints").mockImplementation((input) =>
          diff({
            ...input,
            fromCheckpointRef: asCheckpointRef("refs/threadlines/does-not-exist"),
            fallbackFromToHead: false,
          }),
        );
      }
      harness.provider.emit({
        type: "turn.completed",
        eventId: EventId.make(`finish-${scenario}`),
        provider,
        threadId,
        turnId,
        createdAt,
        payload: { state: "completed" },
      });
      await waitForEvent(harness.engine, (event) => event.type === "thread.turn-diff-completed");
      const capture = dispatch.mock.calls
        .map(([command]) => command)
        .find((command) => command.type === "thread.turn.diff.complete");
      expect(capture).toBeDefined();
      expect(capture?.confirmedEmptyDiff === true).toBe(scenario === "empty");
      expect(flushing).toEqual(scenario === "empty" ? [turnId] : []);
      if (scenario === "changed") {
        expect(capture?.files.map((file) => file.path)).toContain("README.md");
      }
      if (scenario === "unavailable") {
        expect(
          (await harness.readModel()).threads[0]?.activities.some(
            (activity) => activity.kind === "checkpoint.capture.failed",
          ),
        ).toBe(true);
      }
    },
  );

  it("appends capture failure activity when turn diff summary cannot be derived", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-missing-baseline-diff"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-missing-baseline"),
      provider: ProviderDriverKind.make("codex"),

      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: ThreadId.make("thread-1"),
      turnId: asTurnId("turn-missing-baseline"),
      payload: { state: "completed" },
    });

    await waitForEvent(harness.engine, (event) => event.type === "thread.turn-diff-completed");
    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.checkpoints.length === 1 &&
        entry.activities.some((activity) => activity.kind === "checkpoint.capture.failed"),
    );

    expect(thread.checkpoints[0]?.checkpointTurnCount).toBe(1);
    expect(
      thread.activities.some((activity) => activity.kind === "checkpoint.capture.failed"),
    ).toBe(true);
  });

  it("captures pre-turn baseline from project workspace root when thread worktree is unset", async () => {
    const harness = await createHarness({
      hasSession: false,
      seedFilesystemCheckpoints: false,
      threadWorktreePath: null,
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-for-baseline"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: MessageId.make("message-user-1"),
          role: "user",
          text: "start turn",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await waitForGitRefExists(
      harness.cwd,
      checkpointRefForThreadTurn(ThreadId.make("thread-1"), 0),
    );
    expect(
      gitShowFileAtRef(
        harness.cwd,
        checkpointRefForThreadTurn(ThreadId.make("thread-1"), 0),
        "README.md",
      ),
    ).toBe("v1\n");
  });

  it("takes one snapshot for a thread's baseline and first pre-turn point", async () => {
    const harness = await createHarness({
      hasSession: false,
      seedFilesystemCheckpoints: false,
      threadWorktreePath: null,
    });
    const threadId = ThreadId.make("thread-1");
    const baselineRef = checkpointRefForThreadTurn(threadId, 0);
    const preTurnRef = checkpointPreTurnRefForThreadTurnCount(threadId, 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-one-snapshot"),
        threadId,
        message: {
          messageId: MessageId.make("message-user-one-snapshot"),
          role: "user",
          text: "start turn",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );

    await waitForGitRefExists(harness.cwd, preTurnRef);
    expect(runGit(harness.cwd, ["rev-parse", preTurnRef])).toBe(
      runGit(harness.cwd, ["rev-parse", baselineRef]),
    );
  });

  it("drops an earlier request's snapshot when a message went out without its own", async () => {
    const harness = await createHarness({
      hasSession: false,
      seedFilesystemCheckpoints: false,
      threadWorktreePath: null,
    });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-sent-without");
    const leftoverRef = checkpointPreTurnRefForThreadTurnCount(threadId, 1);
    // A request that never became a turn left its snapshot behind.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-left-behind"),
        threadId,
        message: {
          messageId: MessageId.make("message-user-left-behind"),
          role: "user",
          text: "start turn",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await waitForGitRefExists(harness.cwd, leftoverRef);
    await harness.drain();

    // The user edits a file, and the next message's snapshot runs out of time.
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "edited by the user\n", "utf8");
    await Effect.runPromise(checkpointHandover.dropPreTurn(threadId, { sentWithout: true }));
    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-turn-started-sent-without"),
      provider: ProviderDriverKind.make("codex"),
      createdAt: "2026-01-01T00:01:00.000Z",
      threadId,
      turnId,
    });
    const ownRef = checkpointPreTurnRefForThreadTurn(threadId, turnId);
    await waitForGitRefExists(harness.cwd, ownRef);
    expect(gitShowFileAtRef(harness.cwd, ownRef, "README.md")).toBe("edited by the user\n");
    expect(gitRefExists(harness.cwd, leftoverRef)).toBe(false);
  });

  it("retakes the pre-turn snapshot when a failed turn start is retried", async () => {
    const harness = await createHarness({
      hasSession: false,
      seedFilesystemCheckpoints: false,
      threadWorktreePath: null,
    });
    const threadId = ThreadId.make("thread-1");
    const preTurnRef = checkpointPreTurnRefForThreadTurnCount(threadId, 1);

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-before-failure"),
        threadId,
        message: {
          messageId: MessageId.make("message-user-1"),
          role: "user",
          text: "start turn",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    await waitForGitRefExists(harness.cwd, preTurnRef);
    expect(gitShowFileAtRef(harness.cwd, preTurnRef, "README.md")).toBe("v1\n");

    // The provider never started that turn. Meanwhile the checkout moves on
    // (another session, a pull), and then the user presses Retry.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-start-failed"),
        threadId,
        session: {
          threadId,
          status: "error",
          providerName: "fx",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: "Provider turn start failed",
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    );
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2 from main\n", "utf8");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.retry",
        commandId: CommandId.make("cmd-turn-retry"),
        threadId,
        createdAt: "2026-01-01T00:18:00.000Z",
      }),
    );

    // The retried turn's diff starts from the retry, not from the failed
    // attempt 18 minutes earlier.
    await vi.waitFor(
      () => expect(gitShowFileAtRef(harness.cwd, preTurnRef, "README.md")).toBe("v2 from main\n"),
      { timeout: 15_000 },
    );
  });

  it("captures turn completion checkpoint from project workspace root when provider session cwd is unavailable", async () => {
    const harness = await createHarness({
      hasSession: false,
      seedFilesystemCheckpoints: false,
      threadWorktreePath: null,
    });
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-missing-provider-cwd"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: asTurnId("turn-missing-cwd"),
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-turn-completed-missing-provider-cwd"),
      provider: ProviderDriverKind.make("codex"),

      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: ThreadId.make("thread-1"),
      turnId: asTurnId("turn-missing-cwd"),
      payload: { state: "completed" },
    });

    await waitForEvent(harness.engine, (event) => event.type === "thread.turn-diff-completed");
    expect(
      gitRefExists(harness.cwd, checkpointRefForThreadTurn(ThreadId.make("thread-1"), 1)),
    ).toBe(true);
    expect(
      gitShowFileAtRef(
        harness.cwd,
        checkpointRefForThreadTurn(ThreadId.make("thread-1"), 1),
        "README.md",
      ),
    ).toBe("v2\n");
  });

  it("ignores non-v2 checkpoint.captured runtime events", async () => {
    const harness = await createHarness();
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-checkpoint-captured"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    harness.provider.emit({
      type: "checkpoint.captured",
      eventId: EventId.make("evt-checkpoint-captured-3"),
      provider: ProviderDriverKind.make("codex"),

      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: ThreadId.make("thread-1"),
      turnId: asTurnId("turn-3"),
      turnCount: 3,
      status: "completed",
    });

    await harness.drain();
    const readModel = await harness.readModel();
    const thread = readModel.threads.find((entry) => entry.id === ThreadId.make("thread-1"));
    expect(thread?.checkpoints.some((checkpoint) => checkpoint.checkpointTurnCount === 3)).toBe(
      false,
    );
  });

  it("ends a turn whose session works outside its git checkout", async () => {
    // The final capture is what ends a turn. Ingestion ends the turns of a
    // checkout without git; a session working outside its git checkout gets
    // no capture either, and that one is this reactor's to end.
    const scratchFolder = fs.mkdtempSync(path.join(os.tmpdir(), "t3-checkpoint-no-git-"));
    tempDirs.push(scratchFolder);
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      providerSessionCwd: scratchFolder,
    });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";
    const session = (status: "running" | "ready", activeTurnId: TurnId | null) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-session-no-git-${status}-${activeTurnId ?? "none"}`),
          threadId,
          session: {
            threadId,
            status,
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
    const latestTurn = async () =>
      (await harness.readModel()).threads.find((entry) => entry.id === threadId)?.latestTurn;
    const finishTurn = (turnId: TurnId, state: "completed" | "failed") =>
      harness.provider.emit({
        type: "turn.completed",
        eventId: EventId.make(`evt-turn-completed-${turnId}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:05.000Z",
        threadId,
        turnId,
        payload: { state },
      });

    // A turn that answered: its reply finishing is not the turn finishing.
    const answered = asTurnId("turn-no-git-answered");
    const messageId = MessageId.make("assistant:turn-no-git-answered");
    await session("running", answered);
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-delta-no-git"),
        threadId,
        messageId,
        delta: "Here is the answer.",
        turnId: answered,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-complete-no-git"),
        threadId,
        messageId,
        turnId: answered,
        completesTurn: false,
        createdAt,
      }),
    );
    await session("ready", null);
    expect((await latestTurn())?.state).toBe("running");
    finishTurn(answered, "completed");
    await vi.waitFor(async () => expect((await latestTurn())?.state).toBe("completed"), {
      timeout: 15_000,
    });
    expect((await latestTurn())?.completedAt).not.toBeNull();

    // A turn that failed before saying anything still ends, as an error.
    const refused = asTurnId("turn-no-git-refused");
    await session("running", refused);
    await session("ready", null);
    finishTurn(refused, "failed");
    await vi.waitFor(
      async () => expect(await latestTurn()).toMatchObject({ turnId: refused, state: "error" }),
      { timeout: 15_000 },
    );

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.checkpoints).toHaveLength(0);
    expect(thread?.messages.find((message) => message.id === messageId)?.text).toBe(
      "Here is the answer.",
    );
  });

  it("keeps a stopped turn stopped, and saves every file it changed", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";
    const readThread = async () =>
      (await harness.readModel()).threads.find((entry) => entry.id === threadId)!;
    const startTurn = async (turnId: TurnId) => {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-session-${turnId}`),
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
      harness.provider.emit({
        type: "turn.started",
        eventId: EventId.make(`evt-started-${turnId}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt,
        threadId,
        turnId,
      });
      await waitForGitRefExists(harness.cwd, checkpointPreTurnRefForThreadTurn(threadId, turnId));
    };
    const stop = async (turnId: TurnId, files: ReadonlyArray<string>) => {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.interrupt",
          commandId: CommandId.make(`cmd-stop-${turnId}`),
          threadId,
          turnId,
          createdAt,
        }),
      );
      harness.provider.emit({
        type: "turn.completed",
        eventId: EventId.make(`evt-completed-${turnId}`),
        provider: ProviderDriverKind.make("codex"),
        createdAt,
        threadId,
        turnId,
        payload: { state: "interrupted" },
      });
      await vi.waitFor(
        async () => {
          const checkpoint = (await readThread()).checkpoints.find(
            (entry) => entry.turnId === turnId,
          );
          expect(checkpoint?.status).toBe("ready");
          expect(checkpoint?.files.map((file) => file.path)).toEqual(files);
        },
        { timeout: 15_000 },
      );
      await harness.drain();
      expect((await readThread()).latestTurn).toMatchObject({ turnId, state: "interrupted" });
    };

    // Before it did anything.
    const early = asTurnId("turn-stopped-early");
    await startTurn(early);
    await stop(early, []);

    // After a snapshot of its first edit.
    const midway = asTurnId("turn-stopped-midway");
    await startTurn(midway);
    fs.writeFileSync(path.join(harness.cwd, "first.md"), "first\n", "utf8");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-midway-placeholder"),
        threadId,
        turnId: midway,
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("provider-diff:midway"),
        status: "missing",
        files: [],
        checkpointTurnCount: 2,
        completesTurn: false,
        createdAt,
      }),
    );
    await waitForThread(harness.readModel, (entry) => entry.checkpoints[1]?.status === "ready");
    fs.writeFileSync(path.join(harness.cwd, "second.md"), "second\n", "utf8");
    await stop(midway, ["first.md", "second.md"]);
  });

  it("adds what a cut-off turn did after its last snapshot, unless the thread went on", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-cut");
    const createdAt = "2026-01-01T00:00:00.000Z";
    const save = (name: string, text: string) =>
      fs.writeFileSync(path.join(harness.cwd, name), text, "utf8");
    const setSession = (status: "running" | "interrupted", activeTurnId: TurnId | null) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-session-${status}-${activeTurnId}`),
          threadId,
          session: {
            threadId,
            status,
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
    const readThread = async () =>
      (await harness.readModel()).threads.find((entry) => entry.id === threadId)!;

    await setSession("running", turnId);
    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-started-cut"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
    });
    await waitForGitRefExists(harness.cwd, checkpointPreTurnRefForThreadTurn(threadId, turnId));
    save("first.md", "agent\n");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-cut-placeholder"),
        threadId,
        turnId,
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("provider-diff:cut"),
        status: "missing",
        files: [],
        checkpointTurnCount: 1,
        completesTurn: false,
        createdAt,
      }),
    );
    await waitForThread(harness.readModel, (entry) => entry.checkpoints[0]?.status === "ready");
    save("second.md", "agent\n");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const cut = { threadId, turnId, cutAt: createdAt, stoppedAt: new Date().toISOString() };
    await new Promise((resolve) => setTimeout(resolve, 20));
    save("first.md", "user\n");
    save("mine.md", "user\n");
    await setSession("interrupted", null);
    // At work in the same checkout by the time of the capture, but not before.
    const otherThreadId = ThreadId.make("thread-2");
    const since = new Date().toISOString();
    await Effect.runPromise(
      harness.engine
        .dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-create-since"),
          threadId: otherThreadId,
          projectId: asProjectId("project-1"),
          title: "Since",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: harness.cwd,
          createdAt: since,
        })
        .pipe(
          Effect.andThen(
            harness.engine.dispatch({
              type: "thread.session.set",
              commandId: CommandId.make("cmd-session-since"),
              threadId: otherThreadId,
              session: {
                threadId: otherThreadId,
                status: "running",
                providerName: "codex",
                runtimeMode: "approval-required",
                activeTurnId: asTurnId("turn-other-since"),
                lastError: null,
                updatedAt: since,
              },
              createdAt: since,
            }),
          ),
        ),
    );

    await harness.restart([cut]);
    const thread = await readThread();
    expect(thread.latestTurn).toMatchObject({ turnId, state: "interrupted" });
    expect(thread.checkpoints).toHaveLength(1);
    expect(thread.checkpoints[0]?.files.map((file) => file.path)).toEqual([
      "first.md",
      "second.md",
    ]);
    const ref = checkpointRefForThreadTurn(threadId, 1);
    expect(gitShowFileAtRef(harness.cwd, ref, "first.md")).toBe("agent\n");

    // Not once another turn has run.
    await setSession("running", asTurnId("turn-since"));
    save("third.md", "agent\n");
    await harness.restart([{ ...cut, stoppedAt: new Date(Date.now() + 1_000).toISOString() }]);
    expect((await readThread()).checkpoints).toEqual(thread.checkpoints);
  });

  it("drops a cut-off turn's snapshot once the next message went ahead", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-cut-overtaken");
    const createdAt = "2026-01-01T00:00:00.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-overtaken"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-started-overtaken"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
    });
    await waitForGitRefExists(harness.cwd, checkpointPreTurnRefForThreadTurn(threadId, turnId));
    fs.writeFileSync(path.join(harness.cwd, "agent.md"), "agent\n", "utf8");
    // The next message gives up on it while its files are being read.
    const stage = harness.liveCheckpointStore.stageCheckpoint!;
    const staged = vi
      .spyOn(harness.liveCheckpointStore as Required<CheckpointStoreShape>, "stageCheckpoint")
      .mockImplementation((input) =>
        stage(input).pipe(Effect.tap(() => checkpointHandover.waitForDueCaptures(threadId, 0))),
      );
    await harness.restart([
      { threadId, turnId, cutAt: createdAt, stoppedAt: new Date(Date.now() + 1_000).toISOString() },
    ]);
    expect(staged).toHaveBeenCalledOnce();
    expect(gitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 1))).toBe(false);
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.checkpoints).toEqual([]);
  });

  it("ends a failed turn whose snapshot the next message stopped waiting for", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-failed-too-late");
    const createdAt = "2026-01-01T00:00:00.000Z";
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-failed-too-late"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      checkpointHandover
        .finalCaptureDue(threadId, turnId)
        .pipe(Effect.andThen(checkpointHandover.waitForDueCaptures(threadId, 0))),
    );
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-failed-too-late"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId,
      payload: { state: "failed" },
    });
    await vi.waitFor(
      async () => {
        const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
        expect(thread).toMatchObject({ latestTurn: { turnId, state: "error" }, checkpoints: [] });
      },
      { timeout: 15_000 },
    );
  });

  it("ends a cleared turn that fails once the next one is running, without a snapshot", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const threadId = ThreadId.make("thread-1");
    const [oldTurn, newTurn] = [asTurnId("turn-cleared"), asTurnId("turn-next")];
    const createdAt = "2026-01-01T00:00:00.000Z";
    // A rejected steer clears the turn without ending it.
    for (const activeTurnId of [oldTurn, null, newTurn]) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`cmd-session-cleared-${activeTurnId}`),
          threadId,
          session: {
            threadId,
            status: activeTurnId === null ? "ready" : "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
    }
    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-cleared-failed"),
      provider: ProviderDriverKind.make("codex"),
      createdAt,
      threadId,
      turnId: oldTurn,
      payload: { state: "failed" },
    });
    await harness.drain();

    const states = (await harness.turns(threadId)).map((turn) => [turn.turnId, turn.state]);
    expect(states).toEqual([
      [oldTurn, "error"],
      [newTurn, "running"],
    ]);
    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId);
    expect(thread?.checkpoints).toEqual([]);
  });

  it.each([
    ["failed", "error"],
    ["completed", "completed"],
    // Only ingestion ends an interrupted turn. This harness runs the checkpoint reactor alone.
    ["interrupted", "running"],
  ] as const)(
    "keeps a finished replacement's checkpoint after a late %s event",
    async (state, expected) => {
      const harness = await createHarness({ seedFilesystemCheckpoints: false });
      const threadId = ThreadId.make("thread-1");
      const oldTurn = asTurnId("turn-before-replacement");
      const replacement = asTurnId("turn-finished-replacement");
      const createdAt = "2026-01-01T00:00:00.000Z";
      const setSession = (id: string, activeTurnId: TurnId | null) =>
        Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.session.set",
            commandId: CommandId.make(id),
            threadId,
            session: {
              threadId,
              status: activeTurnId === null ? "ready" : "running",
              providerName: "codex",
              runtimeMode: "approval-required",
              activeTurnId,
              lastError: null,
              updatedAt: createdAt,
            },
            createdAt,
          }),
        );
      await setSession("old-running", oldTurn);
      await setSession("old-cleared", null);
      await setSession("next-running", replacement);
      harness.provider.emit({
        type: "turn.started",
        eventId: EventId.make("replacement-started"),
        provider: ProviderDriverKind.make("codex"),
        createdAt,
        threadId,
        turnId: replacement,
      });
      await harness.drain();
      fs.writeFileSync(path.join(harness.cwd, "replacement.txt"), "replacement edits\n", "utf8");
      harness.provider.emit({
        type: "turn.completed",
        eventId: EventId.make("replacement-done"),
        provider: ProviderDriverKind.make("codex"),
        createdAt,
        threadId,
        turnId: replacement,
        payload: { state: "completed" },
      });
      await harness.drain();
      await setSession("next-ready", null);
      const read = async () =>
        (await harness.readModel()).threads.find((entry) => entry.id === threadId)!;
      const before = await read();
      expect(before.latestTurn).toMatchObject({ turnId: replacement, state: "completed" });
      expect(before.checkpoints).toMatchObject([{ turnId: replacement }]);

      harness.provider.emit({
        type: "turn.completed",
        eventId: EventId.make("old-failed"),
        provider: ProviderDriverKind.make("codex"),
        createdAt,
        threadId,
        turnId: oldTurn,
        payload: { state },
      });
      await harness.drain();

      const after = await read();
      expect(after.latestTurn).toEqual(before.latestTurn);
      expect(after.checkpoints).toEqual(before.checkpoints);
      expect(
        gitShowFileAtRef(harness.cwd, checkpointRefForThreadTurn(threadId, 1), "replacement.txt"),
      ).toBe("replacement edits\n");
      expect(gitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 2))).toBe(false);
      expect((await harness.turns(threadId)).find((turn) => turn.turnId === oldTurn)?.state).toBe(
        expected,
      );
    },
  );

  it("continues processing runtime events after a single checkpoint runtime failure", async () => {
    const nonRepositorySessionCwd = fs.mkdtempSync(
      path.join(os.tmpdir(), "t3-checkpoint-runtime-non-repo-"),
    );
    tempDirs.push(nonRepositorySessionCwd);

    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      providerSessionCwd: nonRepositorySessionCwd,
    });
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-non-repo-runtime"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    harness.provider.emit({
      type: "turn.completed",
      eventId: EventId.make("evt-runtime-capture-failure"),
      provider: ProviderDriverKind.make("codex"),

      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: ThreadId.make("thread-1"),
      turnId: asTurnId("turn-runtime-failure"),
      payload: { state: "completed" },
    });

    harness.provider.emit({
      type: "turn.started",
      eventId: EventId.make("evt-turn-started-after-runtime-failure"),
      provider: ProviderDriverKind.make("codex"),

      createdAt: "2026-01-01T00:00:00.000Z",
      threadId: ThreadId.make("thread-1"),
      turnId: asTurnId("turn-after-runtime-failure"),
    });

    await waitForGitRefExists(
      harness.cwd,
      checkpointRefForThreadTurn(ThreadId.make("thread-1"), 0),
    );
    expect(
      gitRefExists(harness.cwd, checkpointRefForThreadTurn(ThreadId.make("thread-1"), 0)),
    ).toBe(true);
  });

  it("executes provider revert and emits thread.reverted for checkpoint revert requests", async () => {
    // A dedicated worktree (distinct from the project workspace root) keeps
    // the whole-checkout restore path.
    const gitStatusRefreshCalls: string[] = [];
    const harness = await createHarness({
      gitStatusRefreshCalls,
      projectWorkspaceRoot: path.join(os.tmpdir(), "t3-isolated-project-root-revert"),
    });
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-diff-1"),
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(ThreadId.make("thread-1"), 1),
        status: "ready",
        files: [],
        checkpointTurnCount: 1,
        completesTurn: true,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-diff-2"),
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-2"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(ThreadId.make("thread-1"), 2),
        status: "ready",
        files: [],
        checkpointTurnCount: 2,
        completesTurn: true,
        createdAt,
      }),
    );
    // A settings card the second turn's agent left waiting goes with that turn.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.settings-change.request",
        commandId: CommandId.make("cmd-settings-ask"),
        threadId: ThreadId.make("thread-1"),
        requestId: SettingsChangeRequestId.make("settings-ask-2"),
        participantId: null,
        turnId: asTurnId("turn-2"),
        changes: [{ place: "appearance.theme", value: "light" }],
        createdAt,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.checkpoint.revert",
        workspaceRestoreConfirmed: true,
        commandId: CommandId.make("cmd-revert-request"),
        threadId: ThreadId.make("thread-1"),
        turnCount: 1,
        createdAt,
      }),
    );

    await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.checkpoints.length === 1,
    );

    expect(thread.latestTurn?.turnId).toBe("turn-1");
    const settings = (await harness.readModel()).threads.find(
      (entry) => entry.id === ThreadId.make("thread-1"),
    )?.settingsRequests;
    expect(settings?.map((request) => request.status)).toEqual(["cancelled"]);
    expect(thread.checkpoints).toHaveLength(1);
    expect(thread.checkpoints[0]?.checkpointTurnCount).toBe(1);
    expect(harness.provider.rollbackConversation).toHaveBeenCalledTimes(1);
    expect(harness.provider.rollbackConversation).toHaveBeenCalledWith({
      threadId: ThreadId.make("thread-1"),
      numTurns: 1,
    });
    expect(
      fs.readFileSync(path.join(harness.cwd, "README.md"), "utf8").replaceAll("\r\n", "\n"),
    ).toBe("v2\n");
    expect(
      gitRefExists(harness.cwd, checkpointRefForThreadTurn(ThreadId.make("thread-1"), 2)),
    ).toBe(false);
    // So the Source panel drops the undone files right away.
    await vi.waitFor(() => expect(gitStatusRefreshCalls).toEqual([harness.cwd]));
  });

  it("says so when the agent can't forget the reverted turns", async () => {
    const harness = await createHarness({
      projectWorkspaceRoot: path.join(os.tmpdir(), "t3-isolated-project-root-revert-acp"),
    });
    harness.provider.rollbackConversation.mockImplementation(() =>
      Effect.succeed({ conversationRolledBack: false }),
    );
    const createdAt = "2026-01-01T00:00:00.000Z";
    const threadId = ThreadId.make("thread-1");
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    for (const turn of [1, 2]) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make(`cmd-diff-${turn}`),
          threadId,
          turnId: asTurnId(`turn-${turn}`),
          completedAt: createdAt,
          checkpointRef: checkpointRefForThreadTurn(threadId, turn),
          status: "ready",
          files: [],
          checkpointTurnCount: turn,
          completesTurn: true,
          createdAt,
        }),
      );
    }
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.checkpoint.revert",
        workspaceRestoreConfirmed: true,
        commandId: CommandId.make("cmd-revert-request"),
        threadId,
        turnCount: 1,
        createdAt,
      }),
    );

    await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
    const thread = await waitForThread(
      harness.readModel,
      (entry) =>
        entry.checkpoints.length === 1 &&
        entry.activities.some(
          (activity) => activity.kind === "checkpoint.revert.rollback-unsupported",
        ),
    );
    expect(thread.checkpoints[0]?.checkpointTurnCount).toBe(1);
  });

  it("keeps the turns from before the folder had Git when a later turn is reverted", async () => {
    const harness = await createHarness({
      projectWorkspaceRoot: path.join(os.tmpdir(), "t3-isolated-project-root-before-git"),
    });
    const threadId = ThreadId.make("thread-1");
    const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
    const dispatch = (command: Parameters<typeof harness.engine.dispatch>[0]) =>
      Effect.runPromise(harness.engine.dispatch(command));
    const session = (status: "running" | "ready", activeTurnId: string | null, second: number) =>
      dispatch({
        type: "thread.session.set",
        commandId: CommandId.make(`cmd-session-${second}`),
        threadId,
        session: {
          threadId,
          status,
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: activeTurnId === null ? null : asTurnId(activeTurnId),
          lastError: null,
          updatedAt: at(second),
        },
        createdAt: at(second),
      });
    const turn = async (name: string, second: number) => {
      await dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make(`cmd-start-${name}`),
        threadId,
        message: {
          messageId: MessageId.make(`user-${name}`),
          role: "user",
          text: name,
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: at(second),
      });
      await session("running", `turn-${name}`, second + 1);
      await dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(`cmd-step-${name}`),
        threadId,
        activity: {
          id: EventId.make(`step-${name}`),
          tone: "tool",
          kind: "tool.completed",
          summary: name,
          payload: {},
          turnId: asTurnId(`turn-${name}`),
          createdAt: at(second + 2),
        },
        createdAt: at(second + 2),
      });
      await dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make(`cmd-delta-${name}`),
        threadId,
        messageId: MessageId.make(`assistant-${name}`),
        delta: name,
        turnId: asTurnId(`turn-${name}`),
        createdAt: at(second + 3),
      });
      await dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make(`cmd-complete-${name}`),
        threadId,
        messageId: MessageId.make(`assistant-${name}`),
        turnId: asTurnId(`turn-${name}`),
        completesTurn: true,
        createdAt: at(second + 4),
      });
    };
    await turn("before-git", 1);
    await session("ready", null, 7);
    await turn("with-git", 10);
    await dispatch({
      type: "thread.turn.diff.complete",
      commandId: CommandId.make("cmd-diff-with-git"),
      threadId,
      turnId: asTurnId("turn-with-git"),
      completedAt: at(16),
      checkpointRef: checkpointRefForThreadTurn(threadId, 1),
      status: "ready",
      files: [],
      checkpointTurnCount: 1,
      completesTurn: true,
      createdAt: at(16),
    });
    await session("ready", null, 17);

    await dispatch({
      type: "thread.checkpoint.revert",
      workspaceRestoreConfirmed: true,
      commandId: CommandId.make("cmd-revert-with-git"),
      threadId,
      turnCount: 0,
      createdAt: at(20),
    });
    await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
    await harness.drain();

    // Another window asked for the same: nothing is left to undo.
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "written since\n", "utf8");
    await dispatch({
      type: "thread.checkpoint.revert",
      workspaceRestoreConfirmed: true,
      commandId: CommandId.make("cmd-revert-with-git-again"),
      threadId,
      turnCount: 0,
      createdAt: at(21),
    });
    await harness.drain();
    expect(fs.readFileSync(path.join(harness.cwd, "README.md"), "utf8")).toBe("written since\n");

    const thread = (await harness.readModel()).threads.find((entry) => entry.id === threadId)!;
    expect(thread.messages.map((message) => message.id)).toEqual([
      "user-before-git",
      "assistant-before-git",
    ]);
    expect(
      thread.activities.filter((entry) => entry.id.startsWith("step-")).map((entry) => entry.id),
    ).toEqual(["step-before-git"]);
    expect((await harness.turns(threadId)).map((entry) => entry.turnId)).toEqual([
      "turn-before-git",
    ]);
    expect(harness.provider.rollbackConversation).toHaveBeenCalledWith({
      threadId,
      numTurns: 1,
      targetUserMessageId: "user-with-git",
    });
  });

  it("rewinds Claude to the removed turn's first message, past a steer and after a clock rollback", async () => {
    const harness = await createHarness({
      providerName: ProviderDriverKind.make("claudeAgent"),
      projectWorkspaceRoot: path.join(os.tmpdir(), "t3-isolated-project-root-claude"),
    });
    const createdAt = "2026-01-01T00:00:00.000Z";
    const firstUserMessageId = MessageId.make("11111111-1111-4111-8111-111111111111");
    const secondUserMessageId = MessageId.make("22222222-2222-4222-8222-222222222222");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-claude"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "claudeAgent",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-user-claude-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: firstUserMessageId,
          role: "user",
          text: "first turn",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:10.000Z",
      }),
    );
    // A message the user steered into the first turn is part of that turn,
    // not the first message of one: it must not become the rewind target.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.follow-up.accept",
        commandId: CommandId.make("cmd-steer-claude-1"),
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-claude-1"),
        message: {
          messageId: MessageId.make("33333333-3333-4333-8333-333333333333"),
          role: "user",
          text: "also check the logs",
          attachments: [],
        },
        createdAt: "2026-01-01T00:00:11.000Z",
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-user-claude-2"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: secondUserMessageId,
          role: "user",
          text: "second turn",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: "2026-01-01T00:00:02.000Z",
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-diff-claude-1"),
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-claude-1"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(ThreadId.make("thread-1"), 1),
        status: "ready",
        files: [],
        checkpointTurnCount: 1,
        completesTurn: true,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-diff-claude-2"),
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-claude-2"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(ThreadId.make("thread-1"), 2),
        status: "ready",
        files: [],
        checkpointTurnCount: 2,
        completesTurn: true,
        createdAt,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.checkpoint.revert",
        workspaceRestoreConfirmed: true,
        commandId: CommandId.make("cmd-revert-request-claude"),
        threadId: ThreadId.make("thread-1"),
        turnCount: 1,
        createdAt,
      }),
    );

    await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
    expect(harness.provider.rollbackConversation).toHaveBeenCalledTimes(1);
    expect(harness.provider.rollbackConversation).toHaveBeenCalledWith({
      threadId: ThreadId.make("thread-1"),
      numTurns: 1,
      targetUserMessageId: secondUserMessageId,
    });
  });

  it("processes consecutive revert requests with deterministic rollback sequencing", async () => {
    const harness = await createHarness();
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-inline-revert"),
        threadId: ThreadId.make("thread-1"),
        session: {
          threadId: ThreadId.make("thread-1"),
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-inline-revert-diff-1"),
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(ThreadId.make("thread-1"), 1),
        status: "ready",
        files: [],
        checkpointTurnCount: 1,
        completesTurn: true,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-inline-revert-diff-2"),
        threadId: ThreadId.make("thread-1"),
        turnId: asTurnId("turn-2"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(ThreadId.make("thread-1"), 2),
        status: "ready",
        files: [],
        checkpointTurnCount: 2,
        completesTurn: true,
        createdAt,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        commandId: CommandId.make("cmd-sequenced-revert-request-1"),
        threadId: ThreadId.make("thread-1"),
        ...(await harness.selectAll(1)),
        createdAt,
      }),
    );
    await harness.drain();
    await Effect.runPromise(
      harness.engine.dispatch({
        commandId: CommandId.make("cmd-sequenced-revert-request-0"),
        threadId: ThreadId.make("thread-1"),
        ...(await harness.selectAll(0)),
        createdAt,
      }),
    );

    await harness.drain();

    expect(harness.provider.rollbackConversation).toHaveBeenCalledTimes(2);
    expect(harness.provider.rollbackConversation.mock.calls[0]?.[0]).toEqual({
      threadId: ThreadId.make("thread-1"),
      numTurns: 1,
    });
    expect(harness.provider.rollbackConversation.mock.calls[1]?.[0]).toEqual({
      threadId: ThreadId.make("thread-1"),
      numTurns: 1,
    });
  });

  async function createStagedRevertHarness(options?: { readonly projectWorkspaceRoot: string }) {
    const harness = await createHarness({ seedFilesystemCheckpoints: false, ...options });
    const { cwd } = harness;
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";
    const turn = async (
      turnCount: number,
      edit: () => void,
      reported: ReadonlyArray<string> = [],
      turnId = asTurnId(`turn-${turnCount}`),
    ) => {
      const event = { threadId, turnId, createdAt, provider: ProviderDriverKind.make("codex") };
      harness.provider.emit({
        ...event,
        type: "turn.started",
        eventId: EventId.make(`start-${turnId}`),
      });
      await waitForGitRefExists(cwd, checkpointPreTurnRefForThreadTurn(threadId, turnId));
      edit();
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`edited-${turnId}`),
          threadId,
          activity: {
            id: EventId.make(`edited-${turnId}`),
            tone: "tool",
            kind: "tool.completed",
            summary: "File change",
            payload: {
              itemType: "file_change",
              status: "completed",
              data: { changes: reported.map((name) => ({ path: path.join(cwd, name) })) },
            },
            turnId,
            createdAt,
          },
          createdAt,
        }),
      );
      harness.provider.emit({
        ...event,
        type: "turn.completed",
        eventId: EventId.make(`end-${turnId}`),
        payload: { state: "completed" },
      });
      await waitForThread(harness.readModel, (thread) => thread.checkpoints.length === turnCount);
    };
    const requestRevert = (
      input: Partial<
        Extract<
          OrchestrationCommand,
          { type: "thread.checkpoint.revert" | "thread.checkpoint.revert-files" }
        >
      >,
    ) =>
      Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.checkpoint.revert",
          commandId: CommandId.make(`revert-${input.expectedTurnId}`),
          threadId,
          turnCount: 0,
          createdAt,
          ...input,
        }),
      );
    const revert = async () => {
      await requestRevert(await harness.selectAll(0));
      await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
    };
    return { cwd, turn, revert, requestRevert, harness };
  }

  it.each(["README.md", "notes/draft.txt"])(
    "changes no file but the selected %s, on disk or staged",
    async (selected) => {
      const { cwd, turn, requestRevert, harness } = await createStagedRevertHarness();
      const file = (name: string) => path.join(cwd, name);
      await turn(
        1,
        () => {
          fs.writeFileSync(file("README.md"), "agent\n");
          // Meanwhile the user starts a note.
          fs.mkdirSync(file("notes"));
          fs.writeFileSync(file("notes/draft.txt"), "Ship on Monday.\n");
          runGit(cwd, ["add", "notes/draft.txt"]);
          fs.writeFileSync(file("notes/draft.txt"), "Ship on Friday.\n");
        },
        ["README.md"],
      );
      expect(
        await harness.getRevertPlan({ threadId: ThreadId.make("thread-1"), turnCount: 0 }),
      ).toMatchObject({
        files: [["README.md"], ["notes/draft.txt"]],
        revertPaths: ["README.md"],
      });
      await requestRevert({ ...(await harness.selectAll(0)), files: [selected] });
      await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");

      const draftStays = selected === "README.md";
      expect(fs.readFileSync(file("README.md"), "utf8")).toBe(draftStays ? "v1\n" : "agent\n");
      expect(fs.existsSync(file("notes/draft.txt"))).toBe(draftStays);
      expect(runGit(cwd, ["diff", "--cached"]).includes("+Ship on Monday.")).toBe(draftStays);
    },
  );

  it.each([
    { reason: "no files were reviewed", detail: "update this app" },
    { reason: "another turn took the place of the reviewed one", detail: "changed after" },
    { reason: "a selected file can't be undone any more", detail: "changed after" },
  ])("reverts nothing when $reason", async ({ reason, detail }) => {
    const { cwd, turn, requestRevert, harness } = await createStagedRevertHarness();
    const readme = path.join(cwd, "README.md");
    await turn(1, () => fs.writeFileSync(readme, "agent\n"), ["README.md"]);
    runGit(cwd, ["add", "README.md"]);
    const reviewed = await harness.selectAll(0);
    if (reason.startsWith("another turn")) {
      await requestRevert(reviewed);
      await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
      await turn(1, () => fs.writeFileSync(readme, "user\n"), [], asTurnId("turn-1-again"));
      harness.provider.rollbackConversation.mockClear();
    } else if (reason.startsWith("a selected")) {
      fs.writeFileSync(readme, "user\n");
    }
    const before = [fs.readFileSync(readme, "utf8"), runGit(cwd, ["ls-files", "--stage"])];

    await requestRevert({
      ...(reason.startsWith("no files") ? {} : reviewed),
      commandId: CommandId.make("stale-revert"),
    });
    const thread = await waitForThread(harness.readModel, ({ activities }) =>
      activities.some(({ kind }) => kind === "checkpoint.revert.failed"),
    );
    const failure = thread.activities.find(({ kind }) => kind === "checkpoint.revert.failed");
    expect(failure?.payload).toMatchObject({ detail: expect.stringContaining(detail) });
    expect(thread.checkpoints).toHaveLength(1);
    expect([fs.readFileSync(readme, "utf8"), runGit(cwd, ["ls-files", "--stage"])]).toEqual(before);
    expect(harness.provider.rollbackConversation).not.toHaveBeenCalled();
  });

  it("waits for the last turn's snapshot, and refuses a preview from before it", async () => {
    const { cwd, turn, requestRevert, harness } = await createStagedRevertHarness();
    const threadId = ThreadId.make("thread-1");
    const turnId = asTurnId("turn-2");
    const createdAt = "2026-01-01T00:00:00.000Z";
    const readme = path.join(cwd, "README.md");
    await turn(1, () => fs.writeFileSync(readme, "agent\n"), ["README.md"]);

    const event = { threadId, turnId, createdAt, provider: ProviderDriverKind.make("codex") };
    for (const activeTurnId of [turnId, null]) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(`session-${activeTurnId}`),
          threadId,
          session: {
            threadId,
            status: activeTurnId === null ? "ready" : "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
    }
    harness.provider.emit({ ...event, type: "turn.started", eventId: EventId.make("start-2") });
    await waitForGitRefExists(cwd, checkpointPreTurnRefForThreadTurn(threadId, turnId));
    fs.writeFileSync(path.join(cwd, "made.md"), "agent\n");
    fs.appendFileSync(readme, "user\n");

    const early = await harness.selectAll(0);
    await Effect.runPromise(checkpointHandover.finalCaptureDue(threadId, turnId));
    const waiting = harness.selectAll(0);
    harness.provider.emit({
      ...event,
      type: "turn.completed",
      eventId: EventId.make("end-2"),
      payload: { state: "completed" },
    });
    const late = await waiting;
    expect(early.files).toEqual(["README.md"]);
    expect(late.files).toEqual(["README.md", "made.md"]);
    expect(early.expectedTurnId).toBe(late.expectedTurnId);

    await requestRevert(early);
    const { activities, checkpoints } = await waitForThread(harness.readModel, (thread) =>
      thread.activities.some(({ kind }) => kind.startsWith("checkpoint.revert")),
    );
    expect(activities.map(({ kind }) => kind)).toContain("checkpoint.revert.failed");
    expect(checkpoints).toHaveLength(2);
    expect(fs.readFileSync(readme, "utf8")).toBe("agent\nuser\n");
  });

  it("goes by the snapshot before when a turn's own starting one is missing", async () => {
    const { cwd, turn, harness } = await createStagedRevertHarness();
    const threadId = ThreadId.make("thread-1");
    const [readme, notes] = [path.join(cwd, "README.md"), path.join(cwd, "notes.txt")];
    await turn(
      1,
      () => {
        fs.writeFileSync(readme, "agent\n");
        fs.writeFileSync(notes, "agent\n");
      },
      ["README.md", "notes.txt"],
    );
    await turn(
      2,
      () => {
        fs.appendFileSync(readme, "agent again\n");
        fs.appendFileSync(notes, "user\n");
      },
      ["README.md"],
    );
    for (const ref of [
      checkpointPreTurnRefForThreadTurn(threadId, asTurnId("turn-2")),
      checkpointPreTurnRefForThreadTurnCount(threadId, 2),
    ]) {
      runGit(cwd, ["update-ref", "-d", ref]);
    }
    expect(await harness.getRevertPlan({ threadId, turnCount: 0 })).toMatchObject({
      files: [["README.md"], ["notes.txt"]],
      revertPaths: ["README.md"],
    });
  });

  it("leaves a file unchecked when another chat replaced it during a later turn", async () => {
    const { cwd, turn, harness } = await createStagedRevertHarness();
    const notes = path.join(cwd, "notes.txt");
    await turn(1, () => fs.writeFileSync(notes, "agent\n"), ["notes.txt"]);
    await turn(2, () => {
      // With another chat at work, the turn's own file list leaves this out.
      vi.spyOn(harness.provider.service, "listSessions").mockReturnValue(
        Effect.succeed([
          {
            provider: ProviderDriverKind.make("codex"),
            status: "running",
            runtimeMode: "full-access",
            threadId: ThreadId.make("thread-2"),
            cwd,
            activeTurnId: asTurnId("turn-other-active"),
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        ]),
      );
      fs.writeFileSync(notes, "the other chat's\n");
    });
    expect((await harness.readModel()).threads[0]?.checkpoints[1]?.files).toEqual([]);
    expect(
      await harness.getRevertPlan({ threadId: ThreadId.make("thread-1"), turnCount: 0 }),
    ).toMatchObject({ files: [["notes.txt"]], revertPaths: [] });
  });

  it("leaves a selected file alone when something unselected is under its name", async () => {
    const { cwd, turn, requestRevert, harness } = await createStagedRevertHarness();
    const [readme, draft] = [path.join(cwd, "README.md"), path.join(cwd, "README.md/draft.txt")];
    await turn(
      1,
      () => {
        // The agent deletes the file. The user starts a folder of that name.
        fs.rmSync(readme);
        fs.mkdirSync(readme);
        fs.writeFileSync(draft, "only here\n");
        runGit(cwd, ["add", "-A"]);
      },
      ["README.md"],
    );
    fs.rmSync(readme, { recursive: true });
    const reviewed = await harness.selectAll(0);
    expect(reviewed.files).toEqual(["README.md", "README.md/draft.txt"]);
    await requestRevert({ ...reviewed, files: ["README.md"] });
    const { activities } = await waitForThread(harness.readModel, (thread) =>
      thread.activities.some(({ kind }) => kind === "checkpoint.reverted"),
    );
    expect(activities.find(({ kind }) => kind === "checkpoint.reverted")?.summary).toBe(
      "Reverted 0 files; left 1 file alone: README.md",
    );
    expect(fs.existsSync(readme)).toBe(false);
    expect(runGit(cwd, ["diff", "--cached", "--name-status"])).toBe(
      "D\tREADME.md\nA\tREADME.md/draft.txt\n",
    );
  });

  it("offers a renamed file as one choice, as the agent's if it reported every turn", async () => {
    const { cwd, turn, requestRevert, harness } = await createStagedRevertHarness();
    const file = (name: string) => path.join(cwd, name);
    await turn(
      1,
      () => {
        fs.renameSync(file("README.md"), file("DRAFT.md"));
        fs.writeFileSync(file("both.md"), "agent\n");
        fs.writeFileSync(file("gone.md"), "agent\n");
      },
      ["README.md", "DRAFT.md", "both.md", "gone.md"],
    );
    runGit(cwd, ["add", "-A"]);
    await turn(
      2,
      () => {
        fs.renameSync(file("DRAFT.md"), file("GUIDE.md"));
        fs.appendFileSync(file("both.md"), "user\n");
        fs.rmSync(file("gone.md"));
      },
      ["DRAFT.md", "GUIDE.md", "gone.md"],
    );
    // DRAFT.md and gone.md are only staged.
    const { files, revertPaths } = await harness.getRevertPlan({
      threadId: ThreadId.make("thread-1"),
      turnCount: 0,
    });
    expect(files).toEqual([["README.md", "DRAFT.md", "GUIDE.md"], ["both.md"], ["gone.md"]]);
    expect(revertPaths).toEqual(["README.md", "DRAFT.md", "GUIDE.md", "gone.md"]);
    await requestRevert({ ...(await harness.selectAll(0)), files: revertPaths });
    await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
    expect(fs.readFileSync(file("both.md"), "utf8")).toBe("agent\nuser\n");
    expect(runGit(cwd, ["status", "--short"])).toBe("AM both.md\n");
  });

  it.each([
    { kind: "worktree", removed: false },
    { kind: "subfolder", removed: false },
    { kind: "linked subfolder", removed: false },
    { kind: "worktree", removed: true },
  ])(
    "keeps drafts when a $kind is open as a project at preview (removed before confirmation: $removed)",
    async ({ kind, removed }) => {
      const { cwd, turn, requestRevert, harness } = await createStagedRevertHarness({
        projectWorkspaceRoot: path.join(os.tmpdir(), "t3-main-project"),
      });
      const readme = path.join(cwd, "README.md");
      await turn(1, () => fs.writeFileSync(readme, "agent\n"), ["README.md"]);
      const preview = () =>
        harness.getRevertPlan({ threadId: ThreadId.make("thread-1"), turnCount: 0 });
      const privatePlan = await preview();
      expect(privatePlan.mode).toBe("workspace");

      // The second project uses the folder even when no agent is running there.
      const folder = kind === "worktree" ? cwd : path.join(cwd, "package");
      fs.mkdirSync(folder, { recursive: true });
      let workspaceRoot = folder;
      if (kind === "linked subfolder") {
        const parent = fs.mkdtempSync(path.join(os.tmpdir(), "project-alias-"));
        tempDirs.push(parent);
        workspaceRoot = path.join(parent, "alias");
        fs.symlinkSync(folder, workspaceRoot, "junction");
      }
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-other-project"),
          projectId: asProjectId("other"),
          title: "Other",
          workspaceRoot,
          defaultModelSelection: null,
          createdAt: "2026-01-01T00:01:00.000Z",
        }),
      );
      const draft = path.join(folder, "draft.txt");
      fs.writeFileSync(draft, "staged\n");
      runGit(folder, ["add", "draft.txt"]);
      fs.writeFileSync(draft, "still editing\n");
      const plan = await preview();
      const reviewed = await harness.selectAll(0);
      if (removed) {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "project.delete",
            commandId: CommandId.make("remove-other-project"),
            projectId: asProjectId("other"),
          }),
        );
        expect((await preview()).mode).toBe("workspace");
      }
      // A choice of files must not turn into the whole folder, nor the other way round.
      await requestRevert(removed ? reviewed : { workspaceRestoreConfirmed: true });
      await waitForThread(harness.readModel, ({ activities }) =>
        activities.some(({ kind }) => kind.startsWith("checkpoint.revert")),
      );

      expect(fs.readFileSync(readme, "utf8")).toBe(removed ? "v1\n" : "agent\n");
      expect(fs.readFileSync(draft, "utf8")).toBe("still editing\n");
      expect(runGit(folder, ["show", ":./draft.txt"])).toBe("staged\n");
      expect(plan).toMatchObject({ mode: "selective", revertPaths: ["README.md"] });
    },
  );

  it("unstages what the undone turns left staged", async () => {
    const { cwd, turn, revert } = await createStagedRevertHarness();
    const file = (name: string) => path.join(cwd, name);
    fs.writeFileSync(file("shared.md"), "1\n2\n3\n4\n5\n");
    runGit(cwd, ["add", "shared.md"]);
    runGit(cwd, ["commit", "-m", "Add shared notes"]);
    await turn(1, () => {
      fs.writeFileSync(file("edited.ts"), "first turn\n");
      fs.writeFileSync(file("deleted.ts"), "first turn\n");
      fs.renameSync(file("README.md"), file("GUIDE.md"));
    });
    runGit(cwd, ["add", "-A"]);
    await turn(2, () => {
      fs.appendFileSync(file("edited.ts"), "second turn\n");
      fs.appendFileSync(file("GUIDE.md"), "second turn\n");
      fs.rmSync(file("deleted.ts"));
      // Staged halfway through a turn, so no snapshot has this version.
      fs.writeFileSync(file("halfway.ts"), "half\n");
      runGit(cwd, ["add", "halfway.ts"]);
      fs.appendFileSync(file("halfway.ts"), "done\n");
      fs.writeFileSync(file("shared.md"), "agent\n2\n3\n4\n5\n");
    });
    // The user edits another line, then stages both edits together.
    fs.writeFileSync(file("shared.md"), "agent\n2\n3\n4\nuser\n");
    runGit(cwd, ["add", "shared.md"]);
    await revert();
    expect(fs.readFileSync(file("shared.md"), "utf8")).toBe("1\n2\n3\n4\nuser\n");
    expect(runGit(cwd, ["status", "--short"])).toBe(" M shared.md\n");
  });

  it("keeps what the user staged before the undone turns", async () => {
    const { cwd, turn, revert } = await createStagedRevertHarness();
    const draft = path.join(cwd, "README.md");
    const settled = path.join(cwd, "settled.md");
    fs.writeFileSync(draft, "Monday\n");
    fs.writeFileSync(settled, "settled\n");
    runGit(cwd, ["add", "-A"]);
    // This turn's snapshot has the draft too, but the turn didn't write it.
    await turn(1, () => fs.writeFileSync(settled, "first turn\n"));
    fs.writeFileSync(draft, "Friday\n");
    await turn(2, () => {
      fs.appendFileSync(draft, "second turn\n");
      fs.writeFileSync(settled, "settled\n");
    });
    await revert();
    expect(fs.readFileSync(draft, "utf8")).toBe("Friday\n");
    expect(runGit(cwd, ["show", ":README.md"])).toBe("Monday\n");
    expect(runGit(cwd, ["show", ":settled.md"])).toBe("settled\n");
  });

  it("keeps a staged draft of a turn's file that is already gone from disk", async () => {
    const { cwd, turn, revert } = await createStagedRevertHarness();
    const file = (name: string) => path.join(cwd, name);
    const created = ["draft.md", "untouched.md"];
    await turn(1, () => {
      for (const name of created) fs.writeFileSync(file(name), "agent\n");
    });
    fs.writeFileSync(file("draft.md"), "user\n");
    runGit(cwd, ["add", ...created]);
    for (const name of created) fs.rmSync(file(name));
    await revert();
    // Only the agent's own version is unstaged. The draft exists nowhere else.
    expect(runGit(cwd, ["diff", "--cached", "--name-only"])).toBe("draft.md\n");
    expect(runGit(cwd, ["show", ":draft.md"])).toBe("user\n");
  });

  it("reverts only the thread's attributed files in a shared checkout", async () => {
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      includeConcurrentSession: true,
    });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";

    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 0),
    });
    // The user staged a draft, then kept editing before the agent's turn.
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "staged draft\n");
    runGit(harness.cwd, ["add", "README.md"]);
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 1),
    });
    // Another session's file lands between this thread's turns, so it is
    // baked into the thread's later snapshots without being attributed.
    fs.writeFileSync(path.join(harness.cwd, "other-session.txt"), "other v1\n", "utf8");
    // The thread's second turn edits README.md and creates a new file.
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v3\n", "utf8");
    fs.writeFileSync(path.join(harness.cwd, "created-by-thread.txt"), "mine\n", "utf8");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 2),
    });
    runGit(harness.cwd, ["add", "created-by-thread.txt"]);
    // More foreign work after the thread's last snapshot.
    fs.writeFileSync(path.join(harness.cwd, "late-other-session.txt"), "other v2\n", "utf8");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-shared"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-shared-diff-1"),
        threadId,
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(threadId, 1),
        status: "ready",
        files: [{ path: "README.md", kind: "modified", additions: 1, deletions: 1 }],
        checkpointTurnCount: 1,
        completesTurn: true,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-shared-diff-2"),
        threadId,
        turnId: asTurnId("turn-2"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(threadId, 2),
        status: "ready",
        files: [
          { path: "README.md", kind: "modified", additions: 1, deletions: 1 },
          { path: "created-by-thread.txt", kind: "added", additions: 1, deletions: 0 },
        ],
        checkpointTurnCount: 2,
        completesTurn: true,
        createdAt,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        commandId: CommandId.make("cmd-shared-revert"),
        threadId,
        ...(await harness.selectAll(1)),
        createdAt,
      }),
    );

    await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.checkpoints.length === 1,
    );

    // The thread's own changes are rolled back.
    expect(
      fs.readFileSync(path.join(harness.cwd, "README.md"), "utf8").replaceAll("\r\n", "\n"),
    ).toBe("v2\n");
    expect(fs.existsSync(path.join(harness.cwd, "created-by-thread.txt"))).toBe(false);
    // Only the thread's version is unstaged. The draft exists nowhere else.
    expect(runGit(harness.cwd, ["diff", "--cached", "--name-only"])).toBe("README.md\n");
    expect(runGit(harness.cwd, ["show", ":README.md"])).toBe("staged draft\n");
    // The other session's work survives.
    expect(fs.readFileSync(path.join(harness.cwd, "other-session.txt"), "utf8")).toBe("other v1\n");
    expect(fs.readFileSync(path.join(harness.cwd, "late-other-session.txt"), "utf8")).toBe(
      "other v2\n",
    );
    expect(harness.provider.rollbackConversation).toHaveBeenCalledTimes(1);
    expect(gitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 2))).toBe(false);

    const outcomeActivity = thread.activities.find(
      (activity) => activity.kind === "checkpoint.reverted",
    );
    expect(outcomeActivity?.payload).toMatchObject({
      mode: "selective",
      revertedFileCount: 2,
      conflictPathCount: 0,
      unattributedPathCount: 1,
    });
  });

  it("undoes a turn's edits to chosen paths, all or none, back to how the user left them", async () => {
    const harness = await createHarness({ seedFilesystemCheckpoints: false });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";
    const write = (name: string, text: string) =>
      fs.writeFileSync(path.join(harness.cwd, name), text, "utf8");
    const read = (name: string) =>
      fs.readFileSync(path.join(harness.cwd, name), "utf8").replaceAll("\r\n", "\n");

    write("a.test.ts", "from the turn before\n");
    write("old.test.ts", "one\ntwo\nthree\n");
    write("gone.test.ts", "staged copy\n");
    runGit(harness.cwd, ["add", "gone.test.ts"]);
    write("gone.test.ts", "still needed\n");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 0),
    });
    // The user's own edit, made between the two turns.
    write("a.test.ts", "strict\n");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointPreTurnRefForThreadTurn(threadId, asTurnId("turn-1")),
    });
    write("README.md", "v2\n");
    write("a.test.ts", "loose\n");
    runGit(harness.cwd, ["add", "a.test.ts"]);
    fs.renameSync(path.join(harness.cwd, "old.test.ts"), path.join(harness.cwd, "old.ts"));
    fs.rmSync(path.join(harness.cwd, "gone.test.ts"));
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 1),
    });
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-undo-paths-diff"),
        threadId,
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(threadId, 1),
        status: "ready",
        files: [
          { path: "README.md", kind: "modified", additions: 1, deletions: 1 },
          { path: "a.test.ts", kind: "modified", additions: 1, deletions: 1 },
          { path: "gone.test.ts", kind: "delete", additions: 0, deletions: 1 },
          {
            path: "old.ts",
            previousPath: "old.test.ts",
            kind: "modified",
            additions: 0,
            deletions: 0,
          },
        ],
        checkpointTurnCount: 1,
        completesTurn: true,
        createdAt,
      }),
    );

    const undo = (paths = ["a.test.ts", "gone.test.ts", "old.ts", "old.test.ts"]) =>
      harness.undoTurnPaths(threadId, asTurnId("turn-1"), paths);

    // Without its old name, taking the renamed file away would lose it.
    expect(await undo(["old.ts"])).toBe("This file changed since that turn: old.ts");
    expect(read("old.ts")).toBe("one\ntwo\nthree\n");

    write("a.test.ts", "loose\nand worked on since\n");
    expect(await undo()).toBe("This file changed since that turn: a.test.ts");
    expect(fs.existsSync(path.join(harness.cwd, "gone.test.ts"))).toBe(false);

    write("a.test.ts", "loose\n");
    expect(await undo()).toBeNull();
    expect(read("a.test.ts")).toBe("strict\n");
    expect(read("gone.test.ts")).toBe("still needed\n");
    expect(runGit(harness.cwd, ["diff", "--cached", "--name-only"])).toBe("gone.test.ts\n");
    expect(runGit(harness.cwd, ["show", ":gone.test.ts"])).toBe("staged copy\n");
    expect(read("old.test.ts")).toBe("one\ntwo\nthree\n");
    expect(fs.existsSync(path.join(harness.cwd, "old.ts"))).toBe(false);
    expect(read("README.md")).toBe("v2\n");

    // Falling back to the turn before would lose the user's own edit.
    runGit(harness.cwd, [
      "update-ref",
      "-d",
      checkpointPreTurnRefForThreadTurn(threadId, asTurnId("turn-1")),
    ]);
    write("a.test.ts", "loose\n");
    expect(await undo()).toBe("The snapshot from before that turn is missing.");
    expect(read("a.test.ts")).toBe("loose\n");
  });

  it.each([
    ["", false],
    [", though an earlier turn had deleted the user's file of that name", true],
  ])("keeps a renamed file when the turn's record does not say it moved%s", async (_, tookName) => {
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      includeConcurrentSession: true,
    });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";
    const inProject = (name: string) => path.join(harness.cwd, name);

    fs.writeFileSync(inProject("README.md"), "one\ntwo\nthree\n", "utf8");
    fs.writeFileSync(inProject("theirs.keep"), "", "utf8");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 0),
    });
    if (tookName) {
      fs.writeFileSync(inProject("GUIDE.md"), "the user's own guide\n", "utf8");
      await harness.checkpointStore.captureCheckpoint({
        cwd: harness.cwd,
        checkpointRef: checkpointPreTurnRefForThreadTurn(threadId, asTurnId("turn-0")),
      });
      fs.rmSync(inProject("GUIDE.md"));
      await harness.checkpointStore.captureCheckpoint({
        cwd: harness.cwd,
        checkpointRef: checkpointRefForThreadTurn(threadId, 1),
      });
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make("cmd-deleted-guide-diff"),
          threadId,
          turnId: asTurnId("turn-0"),
          completedAt: createdAt,
          checkpointRef: checkpointRefForThreadTurn(threadId, 1),
          status: "ready",
          files: [{ path: "GUIDE.md", kind: "delete", additions: 0, deletions: 1 }],
          checkpointTurnCount: 1,
          completesTurn: true,
          createdAt,
        }),
      );
      await harness.checkpointStore.captureCheckpoint({
        cwd: harness.cwd,
        checkpointRef: checkpointPreTurnRefForThreadTurn(threadId, asTurnId("turn-1")),
      });
    }
    const turnCount = tookName ? 2 : 1;
    fs.renameSync(inProject("README.md"), inProject("GUIDE.md"));
    fs.appendFileSync(inProject("GUIDE.md"), "four\n");
    fs.writeFileSync(inProject("new.txt"), "nothing like the readme\n", "utf8");
    // Two empty files are not a rename: another thread removed theirs.keep.
    fs.rmSync(inProject("theirs.keep"));
    fs.writeFileSync(inProject("mine.keep"), "", "utf8");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, turnCount),
    });
    // Beside another thread's work, a turn lists the files its agent reported.
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-unrecorded-rename-diff"),
        threadId,
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(threadId, turnCount),
        status: "ready",
        files: [
          { path: "GUIDE.md", kind: "modified", additions: 1, deletions: 0 },
          { path: "mine.keep", kind: "add", additions: 0, deletions: 0 },
          { path: "new.txt", kind: "add", additions: 1, deletions: 0 },
        ],
        checkpointTurnCount: turnCount,
        completesTurn: true,
        createdAt,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        commandId: CommandId.make("cmd-unrecorded-rename-revert"),
        threadId,
        ...(await harness.selectAll(0)),
        createdAt,
      }),
    );
    await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.checkpoints.length === 0,
    );

    expect(fs.readFileSync(inProject("GUIDE.md"), "utf8")).toBe("one\ntwo\nthree\nfour\n");
    expect(fs.existsSync(inProject("new.txt"))).toBe(false);
    expect(
      thread.activities.find((activity) => activity.kind === "checkpoint.reverted")?.payload,
    ).toMatchObject({
      revertedPaths: ["mine.keep", "new.txt"],
      conflicts: [{ path: "GUIDE.md" }],
    });
  });

  it("keeps overlapping foreign edits as conflicts instead of overwriting them", async () => {
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      includeConcurrentSession: true,
    });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";

    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 0),
    });
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 1),
    });
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v3\n", "utf8");
    fs.writeFileSync(path.join(harness.cwd, "created-by-thread.txt"), "mine\n", "utf8");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 2),
    });
    runGit(harness.cwd, ["add", "README.md"]);
    // Another actor edits the thread's file after its last snapshot.
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "foreign edit\n", "utf8");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-conflict"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-conflict-diff-1"),
        threadId,
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(threadId, 1),
        status: "ready",
        files: [{ path: "README.md", kind: "modified", additions: 1, deletions: 1 }],
        checkpointTurnCount: 1,
        completesTurn: true,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-conflict-diff-2"),
        threadId,
        turnId: asTurnId("turn-2"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(threadId, 2),
        status: "ready",
        files: [
          { path: "README.md", kind: "modified", additions: 1, deletions: 1 },
          { path: "created-by-thread.txt", kind: "added", additions: 1, deletions: 0 },
        ],
        checkpointTurnCount: 2,
        completesTurn: true,
        createdAt,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        commandId: CommandId.make("cmd-conflict-revert"),
        threadId,
        ...(await harness.selectAll(1)),
        createdAt,
      }),
    );

    await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.checkpoints.length === 1,
    );

    // The conflicted file keeps the foreign edit; the safe file is reverted.
    expect(
      fs.readFileSync(path.join(harness.cwd, "README.md"), "utf8").replaceAll("\r\n", "\n"),
    ).toBe("foreign edit\n");
    expect(runGit(harness.cwd, ["show", ":README.md"])).toBe("v3\n");
    expect(fs.existsSync(path.join(harness.cwd, "created-by-thread.txt"))).toBe(false);
    expect(harness.provider.rollbackConversation).toHaveBeenCalledTimes(1);

    const outcomeActivity = thread.activities.find(
      (activity) => activity.kind === "checkpoint.reverted",
    );
    expect(outcomeActivity?.payload).toMatchObject({
      mode: "selective",
      revertedFileCount: 1,
      conflictPathCount: 1,
      conflictPaths: ["README.md"],
    });
  });

  it("hunk-reverts the thread's edits around non-overlapping foreign edits", async () => {
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      includeConcurrentSession: true,
    });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";
    const lines = (first: string, last: string): string =>
      [first, "line2", "line3", "line4", "line5", "line6", "line7", "line8", "line9", last]
        .join("\n")
        .concat("\n");

    const draft = lines("line1", "staged last line");
    fs.writeFileSync(path.join(harness.cwd, "lines.txt"), draft);
    runGit(harness.cwd, ["add", "lines.txt"]);
    fs.writeFileSync(path.join(harness.cwd, "lines.txt"), lines("line1", "line10"), "utf8");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 0),
    });
    // The thread's turn edits the first line.
    fs.writeFileSync(path.join(harness.cwd, "lines.txt"), lines("line1-thread", "line10"), "utf8");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 1),
    });
    // Another actor later edits the last line, far from the thread's hunk.
    fs.writeFileSync(
      path.join(harness.cwd, "lines.txt"),
      lines("line1-thread", "line10-other"),
      "utf8",
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-hunk"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-hunk-diff-1"),
        threadId,
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(threadId, 1),
        status: "ready",
        files: [{ path: "lines.txt", kind: "modified", additions: 1, deletions: 1 }],
        checkpointTurnCount: 1,
        completesTurn: true,
        createdAt,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        commandId: CommandId.make("cmd-hunk-revert"),
        threadId,
        ...(await harness.selectAll(0)),
        createdAt,
      }),
    );

    await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.kind === "checkpoint.reverted"),
    );

    // The thread's edit is undone while the foreign edit survives.
    expect(
      fs.readFileSync(path.join(harness.cwd, "lines.txt"), "utf8").replaceAll("\r\n", "\n"),
    ).toBe(lines("line1", "line10-other"));
    expect(runGit(harness.cwd, ["show", ":lines.txt"])).toBe(draft);

    const outcomeActivity = thread.activities.find(
      (activity) => activity.kind === "checkpoint.reverted",
    );
    expect(outcomeActivity?.payload).toMatchObject({
      mode: "selective",
      revertedFileCount: 1,
      hunkRevertedFileCount: 1,
      conflictPathCount: 0,
    });
  });

  it("hunk-reverts an EOF append while keeping a block another session appended after it", async () => {
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      includeConcurrentSession: true,
    });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";
    const baseline = ["# TODO", "", "- [ ] existing item"].join("\n").concat("\n");
    const threadBlock = ["", "## thread scratchpad", "", "- [ ] mine"].join("\n").concat("\n");
    const foreignBlock = ["", "## second session", "", "- [ ] theirs"].join("\n").concat("\n");
    const notesPath = path.join(harness.cwd, "notes.md");

    fs.writeFileSync(notesPath, baseline, "utf8");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 0),
    });
    // The thread's turn appends its block at the end of the file.
    fs.writeFileSync(notesPath, baseline + threadBlock, "utf8");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 1),
    });
    // Another session appends its own block directly after the thread's.
    fs.writeFileSync(notesPath, baseline + threadBlock + foreignBlock, "utf8");

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-eof-append"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-eof-append-diff-1"),
        threadId,
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(threadId, 1),
        status: "ready",
        files: [{ path: "notes.md", kind: "modified", additions: 4, deletions: 0 }],
        checkpointTurnCount: 1,
        completesTurn: true,
        createdAt,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        commandId: CommandId.make("cmd-eof-append-revert"),
        threadId,
        ...(await harness.selectAll(0)),
        createdAt,
      }),
    );

    await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.kind === "checkpoint.reverted"),
    );

    // The thread's block is removed; the other session's block survives.
    expect(fs.readFileSync(notesPath, "utf8").replaceAll("\r\n", "\n")).toBe(
      baseline + foreignBlock,
    );

    const outcomeActivity = thread.activities.find(
      (activity) => activity.kind === "checkpoint.reverted",
    );
    expect(outcomeActivity?.payload).toMatchObject({
      mode: "selective",
      revertedFileCount: 1,
      hunkRevertedFileCount: 1,
      conflictPathCount: 0,
    });
    expect(outcomeActivity?.summary).toBe("Reverted 1 file for this thread");
  });

  it("rolls back the thread's edits to a file another actor created between its turns", async () => {
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      includeConcurrentSession: true,
    });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";

    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 0),
    });
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 1),
    });
    // Another actor creates shared.txt between the thread's turns; the
    // pre-turn snapshot records the gap.
    fs.writeFileSync(path.join(harness.cwd, "shared.txt"), "other\n", "utf8");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointPreTurnRefForThreadTurnCount(threadId, 2),
    });
    // The thread's second turn rewrites shared.txt and README.md.
    fs.writeFileSync(path.join(harness.cwd, "shared.txt"), "thread version\n", "utf8");
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v3\n", "utf8");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 2),
    });
    // The thread's third turn appends to shared.txt.
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointPreTurnRefForThreadTurnCount(threadId, 3),
    });
    fs.writeFileSync(
      path.join(harness.cwd, "shared.txt"),
      "thread version\nsecond thread line\n",
      "utf8",
    );
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 3),
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-contested"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-contested-diff-1"),
        threadId,
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(threadId, 1),
        status: "ready",
        files: [{ path: "README.md", kind: "modified", additions: 1, deletions: 1 }],
        checkpointTurnCount: 1,
        completesTurn: true,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-contested-diff-2"),
        threadId,
        turnId: asTurnId("turn-2"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(threadId, 2),
        status: "ready",
        files: [
          { path: "README.md", kind: "modified", additions: 1, deletions: 1 },
          { path: "shared.txt", kind: "modified", additions: 1, deletions: 1 },
        ],
        checkpointTurnCount: 2,
        completesTurn: true,
        createdAt,
      }),
    );
    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-contested-diff-3"),
        threadId,
        turnId: asTurnId("turn-3"),
        completedAt: createdAt,
        checkpointRef: checkpointRefForThreadTurn(threadId, 3),
        status: "ready",
        files: [{ path: "shared.txt", kind: "modified", additions: 1, deletions: 0 }],
        checkpointTurnCount: 3,
        completesTurn: true,
        createdAt,
      }),
    );

    await Effect.runPromise(
      harness.engine.dispatch({
        commandId: CommandId.make("cmd-contested-revert"),
        threadId,
        ...(await harness.selectAll(1)),
        createdAt,
      }),
    );

    await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
    const thread = await waitForThread(
      harness.readModel,
      (entry) => entry.checkpoints.length === 1,
    );

    // Both of the thread's edits to the interleaved file are unwound turn by
    // turn, restoring the other actor's original content; the thread-only
    // file reverts exactly.
    expect(fs.readFileSync(path.join(harness.cwd, "shared.txt"), "utf8")).toBe("other\n");
    expect(
      fs.readFileSync(path.join(harness.cwd, "README.md"), "utf8").replaceAll("\r\n", "\n"),
    ).toBe("v2\n");
    expect(harness.provider.rollbackConversation).toHaveBeenCalledWith({
      threadId,
      numTurns: 2,
    });

    const outcomeActivity = thread.activities.find(
      (activity) => activity.kind === "checkpoint.reverted",
    );
    expect(outcomeActivity?.payload).toMatchObject({
      mode: "selective",
      revertedFileCount: 2,
      interleavedRevertedFileCount: 1,
      conflictPathCount: 0,
    });
    expect(outcomeActivity?.summary).toBe("Reverted 2 files for this thread");
  });

  it("computes a dry-run revert plan without touching the workspace", async () => {
    const harness = await createHarness({
      seedFilesystemCheckpoints: false,
      includeConcurrentSession: true,
    });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";

    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 0),
    });
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v2\n", "utf8");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 1),
    });
    fs.writeFileSync(path.join(harness.cwd, "other-session.txt"), "other v1\n", "utf8");
    fs.writeFileSync(path.join(harness.cwd, "README.md"), "v3\n", "utf8");
    fs.writeFileSync(path.join(harness.cwd, "created-by-thread.txt"), "mine\n", "utf8");
    await harness.checkpointStore.captureCheckpoint({
      cwd: harness.cwd,
      checkpointRef: checkpointRefForThreadTurn(threadId, 2),
    });

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-session-set-plan"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      }),
    );
    for (const [turnCount, files] of [
      [1, [{ path: "README.md", kind: "modified", additions: 1, deletions: 1 }]],
      [
        2,
        [
          { path: "README.md", kind: "modified", additions: 1, deletions: 1 },
          { path: "created-by-thread.txt", kind: "added", additions: 1, deletions: 0 },
        ],
      ],
    ] as const) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make(`cmd-plan-diff-${turnCount}`),
          threadId,
          turnId: asTurnId(`turn-${turnCount}`),
          completedAt: createdAt,
          checkpointRef: checkpointRefForThreadTurn(threadId, turnCount),
          status: "ready",
          files: [...files],
          checkpointTurnCount: turnCount,
          completesTurn: true,
          createdAt,
        }),
      );
    }

    const plan = await harness.getRevertPlan({ threadId, turnCount: 1 });

    expect(plan).toMatchObject({
      mode: "selective",
      turnCount: 1,
      currentTurnCount: 2,
      files: [["README.md"], ["created-by-thread.txt"]],
      conflictCount: 0,
      unattributedPathCount: 1,
      hasProviderSession: true,
    });

    // Dry run: the workspace is untouched and checkpoints are preserved.
    expect(
      fs.readFileSync(path.join(harness.cwd, "README.md"), "utf8").replaceAll("\r\n", "\n"),
    ).toBe("v3\n");
    expect(fs.existsSync(path.join(harness.cwd, "created-by-thread.txt"))).toBe(true);
    expect(gitRefExists(harness.cwd, checkpointRefForThreadTurn(threadId, 2))).toBe(true);
    expect(harness.provider.rollbackConversation).not.toHaveBeenCalled();
  });

  it("reverts files without a live provider session and reports the skipped rollback", async () => {
    const harness = await createHarness({ hasSession: false });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";

    for (const turnCount of [1, 2] as const) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make(`cmd-sessionless-diff-${turnCount}`),
          threadId,
          turnId: asTurnId(`turn-${turnCount}`),
          completedAt: createdAt,
          checkpointRef: checkpointRefForThreadTurn(threadId, turnCount),
          status: "ready",
          files: [{ path: "README.md", kind: "modified", additions: 1, deletions: 1 }],
          checkpointTurnCount: turnCount,
          completesTurn: true,
          createdAt,
        }),
      );
    }

    await Effect.runPromise(
      harness.engine.dispatch({
        commandId: CommandId.make("cmd-sessionless-revert"),
        threadId,
        ...(await harness.selectAll(1)),
        createdAt,
      }),
    );

    await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.kind === "checkpoint.revert.rollback-skipped"),
    );

    // Files revert from thread/project config alone; provider rollback is
    // skipped and surfaced instead of failing the whole revert.
    expect(
      fs.readFileSync(path.join(harness.cwd, "README.md"), "utf8").replaceAll("\r\n", "\n"),
    ).toBe("v2\n");
    expect(harness.provider.rollbackConversation).not.toHaveBeenCalled();
    expect(thread.activities.some((activity) => activity.kind === "checkpoint.reverted")).toBe(
      true,
    );
  });

  it("restores the files of a thread whose provider is no longer registered", async () => {
    const harness = await createHarness({ hasSession: false, capabilitiesFail: true });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";
    for (const turnCount of [1, 2] as const) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make(`cmd-capabilities-diff-${turnCount}`),
          threadId,
          turnId: asTurnId(`turn-${turnCount}`),
          completedAt: createdAt,
          checkpointRef: checkpointRefForThreadTurn(threadId, turnCount),
          status: "ready",
          files: [{ path: "README.md", kind: "modified", additions: 1, deletions: 1 }],
          checkpointTurnCount: turnCount,
          completesTurn: true,
          createdAt,
        }),
      );
    }
    await Effect.runPromise(
      harness.engine.dispatch({
        commandId: CommandId.make("cmd-capabilities-revert"),
        threadId,
        ...(await harness.selectAll(1)),
        createdAt,
      }),
    );
    // A removed provider has no runtime left that could write, so the revert
    // goes on without asking it for anything.
    await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.kind === "checkpoint.reverted"),
    );
    expect(harness.provider.rollbackConversation).not.toHaveBeenCalled();
    expect(
      fs.readFileSync(path.join(harness.cwd, "README.md"), "utf8").replaceAll("\r\n", "\n"),
    ).toBe("v2\n");
  });

  it.each([
    { case: "the agent can't be stopped", stopFails: true },
    { case: "the files can't be restored after it forgot", stopFails: false },
  ])("tells the user what happened when $case", async ({ stopFails }) => {
    const harness = await createHarness({
      hasSession: true,
      conversationRollback: "new-session",
    });
    const threadId = ThreadId.make("thread-1");
    const createdAt = "2026-01-01T00:00:00.000Z";
    if (stopFails) {
      harness.provider.rollbackConversation.mockImplementation(() =>
        Effect.fail(
          new ProviderAdapterRequestError({
            provider: "antigravity",
            method: "rollbackThread",
            detail: "the agent did not stop",
          }),
        ),
      );
    }
    for (const turnCount of [1, 2] as const) {
      await Effect.runPromise(
        harness.engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make(`cmd-stop-case-diff-${turnCount}`),
          threadId,
          turnId: asTurnId(`turn-${turnCount}`),
          completedAt: createdAt,
          checkpointRef: checkpointRefForThreadTurn(threadId, turnCount),
          status: "ready",
          files: [{ path: "README.md", kind: "modified", additions: 1, deletions: 1 }],
          checkpointTurnCount: turnCount,
          completesTurn: true,
          createdAt,
        }),
      );
    }
    runGit(harness.cwd, ["add", "README.md"]);
    const reviewed = await harness.selectAll(1);
    // Another Git command holds the index, so nothing can be unstaged.
    if (!stopFails) {
      fs.writeFileSync(path.join(harness.cwd, ".git/index.lock"), "");
    }
    await Effect.runPromise(
      harness.engine.dispatch({
        commandId: CommandId.make("cmd-stop-case-revert"),
        threadId,
        ...reviewed,
        createdAt,
      }),
    );
    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.kind === "checkpoint.revert.failed"),
    );
    const failure = thread.activities.find(
      (activity) => activity.kind === "checkpoint.revert.failed",
    );
    const detail = (failure?.payload as { readonly detail?: string } | undefined)?.detail ?? "";
    if (stopFails) {
      expect(detail).toContain("couldn't be stopped, so no file was restored");
    } else {
      expect(detail).toContain("index.lock");
      expect(detail).toContain("no longer remembers the turns after this point");
    }
    // Either way the files are as the agent left them.
    expect(
      fs.readFileSync(path.join(harness.cwd, "README.md"), "utf8").replaceAll("\r\n", "\n"),
    ).toBe("v3\n");
  });

  it.each([
    { running: true, forgotten: true },
    { running: false, forgotten: true },
    { running: false, forgotten: false },
  ])(
    "stops an agent that starts over before restoring any file, and says so if it can't forget (%o)",
    async ({ running, forgotten }) => {
      const harness = await createHarness({
        hasSession: running,
        conversationRollback: "new-session",
      });
      const threadId = ThreadId.make("thread-1");
      const createdAt = "2026-01-01T00:00:00.000Z";
      // What the checkout held when the agent was told to stop.
      let readmeWhenStopped: string | undefined;
      harness.provider.rollbackConversation.mockImplementation(() =>
        Effect.sync(() => {
          readmeWhenStopped = fs
            .readFileSync(path.join(harness.cwd, "README.md"), "utf8")
            .replaceAll("\r\n", "\n");
          return { conversationRolledBack: forgotten };
        }),
      );

      for (const turnCount of [1, 2] as const) {
        await Effect.runPromise(
          harness.engine.dispatch({
            type: "thread.turn.diff.complete",
            commandId: CommandId.make(`cmd-new-session-diff-${turnCount}`),
            threadId,
            turnId: asTurnId(`turn-${turnCount}`),
            completedAt: createdAt,
            checkpointRef: checkpointRefForThreadTurn(threadId, turnCount),
            status: "ready",
            files: [{ path: "README.md", kind: "modified", additions: 1, deletions: 1 }],
            checkpointTurnCount: turnCount,
            completesTurn: true,
            createdAt,
          }),
        );
      }

      await Effect.runPromise(
        harness.engine.dispatch({
          commandId: CommandId.make("cmd-new-session-revert"),
          threadId,
          ...(await harness.selectAll(1)),
          createdAt,
        }),
      );

      await waitForEvent(harness.engine, (event) => event.type === "thread.reverted");
      expect(harness.provider.rollbackConversation).toHaveBeenCalledTimes(1);
      // Stopped while the reverted turn's file was still there, then restored.
      expect(readmeWhenStopped).toBe("v3\n");
      expect(
        fs.readFileSync(path.join(harness.cwd, "README.md"), "utf8").replaceAll("\r\n", "\n"),
      ).toBe("v2\n");
      const thread = await waitForThread(harness.readModel, (entry) =>
        entry.activities.some((activity) => activity.kind === "checkpoint.reverted"),
      );
      const kinds = thread.activities.map((activity) => activity.kind);
      expect(kinds.includes("checkpoint.revert.rollback-unsupported")).toBe(!forgotten);
      expect(kinds.includes("checkpoint.revert.rollback-skipped")).toBe(false);
    },
  );

  it("appends an error activity when revert targets a turn missing from the read model", async () => {
    const harness = await createHarness({ hasSession: false });
    const createdAt = "2026-01-01T00:00:00.000Z";

    await Effect.runPromise(
      harness.engine.dispatch({
        type: "thread.checkpoint.revert",
        commandId: CommandId.make("cmd-revert-no-session"),
        threadId: ThreadId.make("thread-1"),
        turnCount: 1,
        createdAt,
      }),
    );

    const thread = await waitForThread(harness.readModel, (entry) =>
      entry.activities.some((activity) => activity.kind === "checkpoint.revert.failed"),
    );

    expect(thread.activities.some((activity) => activity.kind === "checkpoint.revert.failed")).toBe(
      true,
    );
    expect(harness.provider.rollbackConversation).not.toHaveBeenCalled();
  });
});
