import {
  CheckpointRef,
  ChildRequestBatchId,
  ChildRequestId,
  ClientOrchestrationCommand,
  CommandId,
  EnvironmentId,
  EventId,
  type ModelSelection,
  ProviderDriverKind,
  type ServerProvider,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ProjectId,
  ThreadId,
  ThreadMoveId,
  TurnId,
  type UsageSwitchAccount,
  type OrchestrationCommand,
  type OrchestrationEvent,
  ProviderInstanceId,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
} from "@threadlines/contracts";
import { storedToolPictures } from "@threadlines/shared/chatMedia";
import { MAX_THREAD_MESSAGES } from "@threadlines/shared/threadLimits";
import {
  THREAD_ACTION_ANSWERED,
  THREAD_ACTION_REQUESTED,
  pendingThreadActionRequest,
} from "@threadlines/shared/threadActionRequest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Metric from "effect/Metric";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { PersistenceSqlError } from "../../persistence/Errors.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { ProjectionThreadSessionRepositoryLive } from "../../persistence/Layers/ProjectionThreadSessions.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../../persistence/Layers/Sqlite.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  OrchestrationEventStore,
  type OrchestrationEventStoreShape,
} from "../../persistence/Services/OrchestrationEventStore.ts";
import { picturesDirOf, readPictureFile } from "../../pictures/pictureFiles.ts";
import { screenshotPayload, testPng, toolStep } from "../../testUtils/pictures.ts";
import { RepositoryIdentityResolverLive } from "../../project/Layers/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import {
  OrchestrationProjectionPipeline,
  type OrchestrationProjectionPipelineShape,
} from "../Services/ProjectionPipeline.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { decideOrchestrationCommand } from "../decider.ts";
import { normalizeDispatchCommand } from "../Normalizer.ts";
import { ServerConfig } from "../../config.ts";
import { WorkspacePathsLive } from "../../workspace/Layers/WorkspacePaths.ts";
import { ProviderRegistry } from "../../provider/Services/ProviderRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { SystemWake } from "../../power/Services/SystemWake.ts";
import { ContinueAtResetSweeper } from "../Services/ContinueAtResetSweeper.ts";
import { makeContinueAtResetSweeperLive } from "./ContinueAtResetSweeper.ts";

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const asCheckpointRef = (value: string): CheckpointRef => CheckpointRef.make(value);
const decodeClientCommand = Schema.decodeUnknownEffect(ClientOrchestrationCommand);

async function createOrchestrationSystem(
  usage?: readonly ServerProvider[],
  options?: {
    readonly dbPath?: string;
    readonly accounts?: readonly UsageSwitchAccount[];
    /** With backups alone, no account is listed for switching inside one provider. */
    readonly backups?: readonly ModelSelection[];
  },
) {
  const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-orchestration-engine-test-",
  });
  const refreshInstance = vi.fn((_id: ProviderInstanceId) => Effect.succeed(usage ?? []));
  const usageLayer = Layer.merge(
    Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed(usage ?? []), refreshInstance }),
    ServerSettingsService.layerTest({
      usageSwitchAccounts:
        options?.accounts ??
        (options?.backups ? [] : (usage ?? []).map(({ instanceId }) => ({ instanceId }))),
      usageSwitchBackups: options?.backups ?? [],
    }),
  );
  const persistenceLayer = options?.dbPath
    ? makeSqlitePersistenceLive(options.dbPath)
    : SqlitePersistenceMemory;
  const orchestrationLayer = Layer.mergeAll(
    OrchestrationEngineLive.pipe(
      Layer.provide(usage ? usageLayer : Layer.empty),
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
    ),
    OrchestrationProjectionSnapshotQueryLive,
    ProjectionThreadSessionRepositoryLive,
  ).pipe(
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(RepositoryIdentityResolverLive),
    Layer.provide(persistenceLayer),
    Layer.provideMerge(ServerConfigLayer),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(
    makeContinueAtResetSweeperLive({ continueSpacing: 0 }).pipe(
      Layer.provide(usageLayer),
      Layer.provide(Layer.succeed(SystemWake, SystemWake.of({ fullyAwake: Effect.succeed(true) }))),
      Layer.provideMerge(orchestrationLayer),
    ),
  );
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
  const sweeper = await runtime.runPromise(Effect.service(ContinueAtResetSweeper));
  const { attachmentsDir } = await runtime.runPromise(Effect.service(ServerConfig));
  return {
    engine,
    attachmentsDir,
    refreshInstance,
    sweep: () => runtime.runPromise(sweeper.sweepNow()),
    readModel: () => runtime.runPromise(snapshotQuery.getSnapshot()),
    readCommandModel: () => runtime.runPromise(snapshotQuery.getCommandReadModel()),
    dispatchClient: (command: ClientOrchestrationCommand) =>
      runtime.runPromise(
        decodeClientCommand(command).pipe(
          Effect.flatMap(normalizeDispatchCommand),
          Effect.provide(WorkspacePathsLive),
          Effect.flatMap(engine.dispatch),
        ),
      ),
    run: <A, E>(effect: Effect.Effect<A, E>) => runtime.runPromise(effect),
    dispose: () => runtime.dispose(),
  };
}

function now() {
  return "2026-01-01T00:00:00.000Z";
}

const hasMetricSnapshot = (
  snapshots: ReadonlyArray<Metric.Metric.Snapshot>,
  id: string,
  attributes: Readonly<Record<string, string>>,
) =>
  snapshots.some(
    (snapshot) =>
      snapshot.id === id &&
      Object.entries(attributes).every(([key, value]) => snapshot.attributes?.[key] === value),
  );

describe("OrchestrationEngine", () => {
  /** Stop a real projected turn on the account with the earliest weekly reset. */
  async function hitUsageLimit(
    continueAfterUsageLimits: boolean,
    dbPath?: string,
    pendingBackgroundTaskCount = 0,
  ) {
    const time = Date.now() - 60_000;
    const resetsAt = time + 13 * 3600000;
    const createdAt = new Date(time).toISOString();
    const model = "claude-fable-5";
    const projectId = asProjectId("usage-project");
    const threadId = ThreadId.make("usage-thread");
    const draft = ProviderInstanceId.make("draft");
    const later = ProviderInstanceId.make("later");
    const sooner = ProviderInstanceId.make("sooner");
    const account = (
      instanceId: ProviderInstanceId,
      usedPercent: number,
      checkedAt = createdAt,
    ): ServerProvider => ({
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      continuation: { groupKey: "shared" },
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      checkedAt,
      auth: { status: "authenticated", email: instanceId + "@example.invalid" },
      accountUsage: {
        source: "claude-oauth-usage",
        checkedAt,
        primaryLimitId: "claude",
        limits: [
          {
            limitId: "claude",
            secondary: {
              usedPercent,
              remainingPercent: 100 - usedPercent,
              windowDurationMins: 10080,
              resetsAt: time + (instanceId === sooner ? 13 : 140) * 3600000,
            },
            scoped: [
              {
                scopeLabel: "Fable",
                usedPercent: 0,
                remainingPercent: 100,
                windowDurationMins: 10080,
              },
            ],
          },
        ],
      },
      models: [{ slug: model, name: "Claude Fable", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    });
    const providers = [account(later, 10), account(sooner, 10), account(draft, 100)];
    const system = await createOrchestrationSystem(providers, dbPath ? { dbPath } : undefined);
    onTestFinished(() => system.dispose());
    const { engine, run, readModel } = system;
    const modelSelection = { instanceId: draft, model };
    const modes = {
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
    } as const;
    await run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("usage-project"),
        projectId,
        title: "Test",
        workspaceRoot: "/tmp/test",
        defaultModelSelection: modelSelection,
        createdAt,
      }),
    );
    const commandId = CommandId.make("start-usage");
    await run(
      engine.dispatch({
        type: "thread.start",
        commandId,
        threadId,
        create: {
          projectId,
          title: "Example",
          modelSelection,
          ...modes,
          branch: null,
          worktreePath: null,
          createdAt,
        },
        first: {
          type: "thread.turn.start",
          commandId,
          threadId,
          modelSelection,
          ...modes,
          composer: "typed",
          message: {
            messageId: asMessageId("ask"),
            role: "user",
            text: "Continue testing.",
            attachments: [],
          },
          createdAt,
        },
      }),
    );
    const original = (await readModel()).threads[0]!;
    expect(original.modelSelection).toEqual({ instanceId: sooner, model });
    expect(original.session?.providerInstanceId).toBe(sooner);
    await run(
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("usage-stopped"),
        threadId,
        session: {
          ...original.session!,
          providerName: "claudeAgent",
          status: "error",
          activeTurnId: null,
          providerSessionId: "history-1",
          providerThreadId: "conversation-1",
          pendingBackgroundTaskCount,
          lastError: "Weekly limit reached",
        },
        usageLimit: { window: "weekly", resetsAt: new Date(resetsAt).toISOString() },
        continueAfterUsageLimits,
        createdAt,
      }),
    );
    const waiting = (await readModel()).threads[0]!;
    expect(waiting.session?.continueAtReset).toBeUndefined();
    return {
      system,
      time,
      createdAt,
      providers,
      account,
      resetsAt,
      threadId,
      model,
      sooner,
      later,
      waiting,
    };
  }

  it("persists a routed selection, survives engine restart and consumes its switch receipt once", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "threadlines-engine-restart-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, "state.sqlite");
    const { system, createdAt, providers, threadId, model, sooner, later, waiting } =
      await hitUsageLimit(false, dbPath);
    expect(waiting.session?.lastErrorUsageLimit?.pendingSwitch).toBe("only");

    // Tear down the first engine and boot a fresh runtime against the same SQLite database.
    await system.dispose();
    const restarted = await createOrchestrationSystem(providers, { dbPath });
    onTestFinished(() => restarted.dispose());

    // The startup sweep races the target's initial probe. It must leave
    // both the switch and the command receipt available for the next pass.
    const target = providers[0]!;
    providers[0] = {
      ...target,
      installed: false,
      status: "warning",
      statusReason: "provider_probe_pending",
      auth: { status: "unknown" },
    };
    expect(await restarted.sweep()).toBe(0);
    providers[0] = target;
    expect(await restarted.sweep()).toBe(1);
    expect(await restarted.sweep()).toBe(0);

    const afterSweep = await restarted.readModel();
    // A duplicate fire carrying the same command ID cannot append a second message.
    await restarted.run(
      restarted.engine.dispatch({
        type: "thread.continue-at-reset.fire",
        commandId: CommandId.make(
          `server:usage-switch:${threadId}:${waiting.session!.lastErrorAt!}`,
        ),
        threadId,
        lastErrorAt: waiting.session!.lastErrorAt!,
        messageId: asMessageId("continue"),
        createdAt,
      }),
    );
    expect((await restarted.readModel()).snapshotSequence).toBe(afterSweep.snapshotSequence);
    const result = (await restarted.readModel()).threads[0]!;
    expect(result.messages).toHaveLength(2);
    expect(result.modelSelection).toEqual({ instanceId: later, model });
    expect(result.messages.at(-1)).toMatchObject({
      trigger: "accountSwitch",
      agentModels: {
        primary: {
          automaticSwitchFrom: sooner,
          modelSelection: { instanceId: later, model },
        },
      },
    });
    expect(result.session?.lastErrorUsageLimit?.pendingSwitch).toBeUndefined();
  });

  it("remembers a manual limit switch after restart with automatic switching off", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "threadlines-manual-switch-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, "state.sqlite");
    const { system, createdAt, providers, threadId, model, later, waiting } = await hitUsageLimit(
      false,
      dbPath,
    );
    await system.dispatchClient({
      type: "thread.continue-at-reset.set",
      commandId: CommandId.make("cancel-automatic-switch"),
      threadId,
      lastErrorAt: waiting.session!.lastErrorAt!,
      enabled: false,
      createdAt,
    });
    await system.dispose();
    const manual = await createOrchestrationSystem(providers, { dbPath, accounts: [] });
    onTestFinished(() => manual.dispose());
    const chosen = { instanceId: later, model };

    await manual.dispatchClient({
      type: "thread.turn.start",
      commandId: CommandId.make("manual-switch"),
      threadId,
      modelSelection: chosen,
      runtimeMode: waiting.runtimeMode,
      interactionMode: waiting.interactionMode,
      trigger: "accountSwitch",
      message: {
        messageId: asMessageId("continue"),
        role: "user",
        text: "Continue where you left off.",
        attachments: [],
      },
      createdAt,
    });

    // No settings command reaches the server before the process exits.
    await manual.dispose();
    const restarted = await createOrchestrationSystem(providers, { dbPath, accounts: [] });
    onTestFinished(() => restarted.dispose());
    expect((await restarted.readCommandModel()).threads[0]).toMatchObject({
      modelSelection: chosen,
      sentModels: { primary: chosen },
    });
  });

  it("switches when the background work that held it back ends with a restart", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "threadlines-engine-held-switch-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = path.join(dir, "state.sqlite");
    const { system, providers, threadId, model, sooner, later, waiting } = await hitUsageLimit(
      false,
      dbPath,
      1,
    );
    expect(await system.sweep()).toBe(0);
    await system.dispose();
    const restarted = await createOrchestrationSystem(providers, { dbPath });
    onTestFinished(() => restarted.dispose());
    expect(await restarted.sweep()).toBe(0);

    // Startup records that the previous process's tasks are gone.
    const endedAt = new Date().toISOString();
    await restarted.run(
      restarted.engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("tasks-gone"),
        threadId,
        session: { ...waiting.session!, pendingBackgroundTaskCount: 0, updatedAt: endedAt },
        createdAt: endedAt,
      }),
    );
    expect(await restarted.sweep()).toBe(1);
    const result = (await restarted.readModel()).threads[0]!;
    expect(result.modelSelection).toEqual({ instanceId: later, model });
    expect(result.messages.at(-1)?.agentModels?.primary?.automaticSwitchFrom).toBe(sooner);
  });

  /** Enroll the same two providers either as backups or for automatic account switching. */
  async function startClaudeThread(routing: "backups" | "accounts") {
    const createdAt = new Date().toISOString();
    const login = (driver: string, model: string, usedPercent: number): ServerProvider => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      continuation: { groupKey: driver },
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      checkedAt: createdAt,
      auth: { status: "authenticated", email: `${driver}@example.invalid` },
      accountUsage: {
        source: driver === "codex" ? "codex-rate-limits" : "claude-oauth-usage",
        checkedAt: createdAt,
        limits: [
          {
            secondary: {
              usedPercent,
              remainingPercent: 100 - usedPercent,
              windowDurationMins: 10_080,
              resetsAt: Date.now() + 13 * 3_600_000,
            },
          },
        ],
      },
      models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    });
    const picked = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-fable-5" };
    const backup = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
    const providers = [login("claudeAgent", picked.model, 10), login("codex", backup.model, 10)];
    const system = await createOrchestrationSystem(
      providers,
      routing === "backups"
        ? { backups: [picked, backup] }
        : {
            accounts: [
              { instanceId: picked.instanceId },
              { instanceId: backup.instanceId, capPercent: 80 },
            ],
          },
    );
    onTestFinished(() => system.dispose());
    const { engine, run } = system;
    const projectId = asProjectId("backup-project");
    const threadId = ThreadId.make("backup-thread");
    const commandId = CommandId.make("start-backup");
    const modes = {
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
    } as const;
    await run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("backup-project"),
        projectId,
        title: "Test",
        workspaceRoot: "/tmp/test",
        defaultModelSelection: picked,
        createdAt,
      }),
    );

    await run(
      engine.dispatch({
        type: "thread.start",
        commandId,
        threadId,
        create: {
          projectId,
          title: "Example",
          modelSelection: picked,
          ...modes,
          branch: null,
          worktreePath: null,
          createdAt,
        },
        first: {
          type: "thread.turn.start",
          commandId,
          threadId,
          modelSelection: picked,
          ...modes,
          composer: "typed",
          message: {
            messageId: asMessageId("ask"),
            role: "user",
            text: "Continue testing.",
            attachments: [],
          },
          createdAt,
        },
      }),
    );

    return { system, providers, login, createdAt, threadId, modes, claude: picked, codex: backup };
  }

  it("moves a stopped chat to a listed backup when no account is listed for switching", async () => {
    const { system, providers, login, createdAt, threadId, claude, codex } =
      await startClaudeThread("backups");
    const { engine, run, readModel, sweep } = system;
    providers[0] = login("claudeAgent", claude.model, 100);
    await run(
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("backup-limit"),
        threadId,
        session: {
          ...(await readModel()).threads[0]!.session!,
          providerName: "claudeAgent",
          status: "error",
          activeTurnId: null,
          lastError: "Weekly limit reached",
        },
        usageLimit: {
          window: "weekly",
          resetsAt: new Date(Date.now() + 13 * 3_600_000).toISOString(),
        },
        continueAfterUsageLimits: false,
        createdAt,
      }),
    );

    expect(await sweep()).toBe(1);

    expect((await readModel()).threads[0]?.modelSelection).toEqual(codex);
  });

  /** The provider fails to start before it can replace the original Claude session. */
  async function failManualHandoff() {
    const { system, providers, login, createdAt, threadId, modes, claude, codex } =
      await startClaudeThread("accounts");
    const { engine, run, readModel } = system;
    const session = (await readModel()).threads[0]!.session!;
    await run(
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("claude-ready"),
        threadId,
        session: { ...session, providerName: "claudeAgent", status: "ready" },
        createdAt,
      }),
    );

    // Only the fresh composer send supplies the source of the handoff.
    const sentAt = new Date(Date.parse(createdAt) + 1_000).toISOString();
    const messageId = asMessageId("handoff");
    await system.dispatchClient({
      type: "thread.turn.start",
      commandId: CommandId.make("pick-codex"),
      threadId,
      modelSelection: codex,
      handoffFrom: { instanceId: claude.instanceId, turnId: null },
      ...modes,
      composer: "typed",
      message: { messageId, role: "user", text: "Check the results.", attachments: [] },
      createdAt: sentAt,
    });
    const { sequence } = await run(
      engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("handoff-failed"),
        threadId,
        session: {
          ...(await readModel()).threads[0]!.session!,
          status: "error",
          lastError: "Could not start Codex",
          updatedAt: sentAt,
        },
        createdAt: sentAt,
      }),
    );
    const retry = () =>
      system.dispatchClient({
        type: "thread.turn.retry",
        commandId: CommandId.make("retry-handoff"),
        threadId,
        createdAt: sentAt,
      });
    return { engine, run, retry, sequence, messageId, claude, codex, providers, login };
  }

  it("recovers the manual handoff from SQLite when retrying a failed start", async () => {
    const { engine, run, retry, sequence, messageId, claude, codex } = await failManualHandoff();

    await retry();

    const events = Array.from(await run(Stream.runCollect(engine.readEvents(sequence))));
    const start = events.find((event) => event.type === "thread.turn-start-requested");
    expect(start?.payload).toMatchObject({
      messageId,
      modelSelection: codex,
      usageBinding: { sourceInstanceId: codex.instanceId, manualHandoffFrom: claude.instanceId },
    });
    expect(start?.payload).not.toHaveProperty("requireSharedHistory");
  });

  it("refuses a manual handoff retry once the chosen account hits its cap", async () => {
    const { retry, providers, login, codex } = await failManualHandoff();
    providers[1] = login("codex", codex.model, 80);

    await expect(retry()).rejects.toThrow("usage cap");
  });

  it("bootstraps command handling from persisted projections without reading the full snapshot", async () => {
    let nextSequence = 8;
    const eventStore: OrchestrationEventStoreShape = {
      append: (event) =>
        Effect.sync(() => {
          const savedEvent = {
            ...event,
            sequence: nextSequence,
          } as OrchestrationEvent;
          nextSequence += 1;
          return savedEvent;
        }),
      readFromSequence: () => Stream.empty,
      readThreadEvents: () => Effect.succeed([]),
      readAll: () =>
        Stream.fail(
          new PersistenceSqlError({
            operation: "test.readAll",
            detail: "historical replay should not be used during bootstrap",
          }),
        ),
    };

    const projectionSnapshot = {
      snapshotSequence: 7,
      updatedAt: "2026-03-03T00:00:04.000Z",
      projects: [
        {
          id: asProjectId("project-bootstrap"),
          kind: "workspace" as const,
          title: "Bootstrap Project",
          workspaceRoot: "/tmp/project-bootstrap",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          scripts: [],
          createdAt: "2026-03-03T00:00:00.000Z",
          updatedAt: "2026-03-03T00:00:01.000Z",
          deletedAt: null,
        },
      ],
      threads: [
        {
          id: ThreadId.make("thread-bootstrap"),
          projectId: asProjectId("project-bootstrap"),
          title: "Bootstrap Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access" as const,
          branch: null,
          worktreePath: null,
          effectiveCwd: null,
          goal: null,
          latestTurn: null,
          createdAt: "2026-03-03T00:00:02.000Z",
          updatedAt: "2026-03-03T00:00:03.000Z",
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
          session: null,
        },
      ],
    };
    const commandReadModel = {
      ...projectionSnapshot,
      threads: projectionSnapshot.threads.map((thread) => ({
        ...thread,
        messages: [],
        proposedPlans: [],
        activities: [],
        checkpoints: [],
      })),
    };
    let fullSnapshotReadCount = 0;

    const layer = OrchestrationEngineLive.pipe(
      Layer.provide(
        Layer.succeed(ProjectionSnapshotQuery, {
          getProjectCatalog: () => Effect.die("unused"),
          getCommandReadModel: () => Effect.succeed(commandReadModel),
          getSnapshot: () =>
            Effect.sync(() => {
              fullSnapshotReadCount += 1;
              return projectionSnapshot;
            }),
          listRunningWorkflowRuns: () => Effect.succeed([]),
          listArchivedThreadsLiveState: () => Effect.succeed([]),
          getShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: projectionSnapshot.snapshotSequence,
              projects: [],
              threads: [],
              updatedAt: projectionSnapshot.updatedAt,
            }),
          getArchivedShellSnapshot: () =>
            Effect.succeed({
              snapshotSequence: projectionSnapshot.snapshotSequence,
              projects: [],
              threads: [],
              updatedAt: projectionSnapshot.updatedAt,
            }),
          getSnapshotSequence: () =>
            Effect.succeed({ snapshotSequence: projectionSnapshot.snapshotSequence }),
          getCounts: () => Effect.succeed({ projectCount: 1, threadCount: 1 }),
          getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.none()),
          isProjectPhoneAlertsMuted: () => Effect.succeed(false),
          listProjectShells: () => Effect.die("unused"),
          getProjectShellById: () => Effect.succeed(Option.none()),
          getThreadCheckpointContext: () => Effect.succeed(Option.none()),
          getFullThreadDiffContext: () => Effect.succeed(Option.none()),
          listThreadDiffStatBaselines: () => Effect.succeed([]),
          listThreadTurnOverlapsSince: () => Effect.succeed([]),
          listThreadIdsWithOpenAgentRequests: () => Effect.succeed([]),
          listClaimedSettingsChanges: () => Effect.succeed([]),
          listSecretRequests: () => Effect.succeed([]),
          listThreadShells: () => Effect.succeed([]),
          getThreadShellById: () => Effect.succeed(Option.none()),
          getTurnActivities: () => Effect.succeed([]),
          getThreadMessage: () => Effect.succeed(Option.none()),
          hasAssistantMessageForTurn: () => Effect.succeed(false),
          getThreadIngestionContext: () => Effect.succeed(Option.none()),
          listThreadsWithMove: () => Effect.succeed([]),
          isThreadWorkspacePathInUse: () => Effect.succeed(false),
          getThreadDetailById: () => Effect.succeed(Option.none()),
        }),
      ),
      Layer.provide(
        Layer.succeed(OrchestrationProjectionPipeline, {
          bootstrap: Effect.void,
          projectEvent: () => Effect.void,
        } satisfies OrchestrationProjectionPipelineShape),
      ),
      Layer.provide(Layer.succeed(OrchestrationEventStore, eventStore)),
      Layer.provide(OrchestrationCommandReceiptRepositoryLive),
      Layer.provide(SqlitePersistenceMemory),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-orchestration-engine-test-" }),
      ),
      Layer.provide(NodeServices.layer),
    );

    const runtime = ManagedRuntime.make(layer);

    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const result = await runtime.runPromise(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-bootstrap-thread-update"),
        threadId: ThreadId.make("thread-bootstrap"),
        title: "Updated Bootstrap Thread",
      }),
    );

    expect(result.sequence).toBe(8);
    expect(fullSnapshotReadCount).toBe(0);

    await runtime.dispose();
  });

  it("persists deterministic read models for repeated snapshot reads", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-1-create"),
        projectId: asProjectId("project-1"),
        title: "Project 1",
        workspaceRoot: "/tmp/project-1",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-1-create"),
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
    await system.run(
      engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-turn-start-1"),
        threadId: ThreadId.make("thread-1"),
        message: {
          messageId: asMessageId("msg-1"),
          role: "user",
          text: "hello",
          attachments: [],
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      }),
    );

    const readModelA = await system.readModel();
    const readModelB = await system.readModel();
    expect(readModelB).toEqual(readModelA);
    await system.dispose();
  });

  it("normalizes the primary Windows checkout out of thread worktree metadata", async () => {
    const createdAt = now();
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const projectId = asProjectId("project-windows-worktree");
    const threadId = ThreadId.make("thread-windows-worktree");
    const workspaceRoot = "C:\\Users\\dev\\Threadlines";

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-windows-worktree-create"),
        projectId,
        title: "Windows checkout",
        workspaceRoot,
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-windows-worktree-create"),
        threadId,
        projectId,
        title: "Primary checkout",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: "main",
        worktreePath: "c:/users/dev/threadlines/",
        createdAt,
      }),
    );

    expect(
      (await system.readModel()).threads.find((thread) => thread.id === threadId)?.worktreePath,
    ).toBeNull();

    await system.run(
      engine.dispatch({
        type: "thread.meta.update",
        commandId: CommandId.make("cmd-thread-windows-worktree-update"),
        threadId,
        worktreePath: "C:/Users/dev/Threadlines/",
      }),
    );

    expect(
      (await system.readModel()).threads.find((thread) => thread.id === threadId)?.worktreePath,
    ).toBeNull();
    await system.dispose();
  });

  it("archives and unarchives threads through orchestration commands", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-archive-create"),
        projectId: asProjectId("project-archive"),
        title: "Project Archive",
        workspaceRoot: "/tmp/project-archive",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-archive-create"),
        threadId: ThreadId.make("thread-archive"),
        projectId: asProjectId("project-archive"),
        title: "Archive me",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("cmd-thread-archive"),
        threadId: ThreadId.make("thread-archive"),
      }),
    );
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.archivedAt,
    ).not.toBeNull();

    await system.run(
      engine.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("cmd-thread-unarchive"),
        threadId: ThreadId.make("thread-archive"),
      }),
    );
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-archive")
        ?.archivedAt,
    ).toBeNull();

    await system.dispose();
  });

  it.each([
    { action: "archive", target: "self" },
    { action: "archive", target: "visited peer" },
    { action: "unarchive", target: "other" },
    { action: "delete", target: "self" },
    { action: "delete", target: "idle cleanup" },
    { action: "delete", target: "archive and restore before cleanup" },
    { action: "delete", target: "archived" },
    { action: "delete", target: "self after provider turn and revert" },
  ] as const)(
    "requires an approval on the original turn and applies it once ($action $target)",
    async ({ action, target }) => {
      const system = await createOrchestrationSystem();
      const send = (command: OrchestrationCommand) => system.run(system.engine.dispatch(command));
      const read = async (id: ThreadId) =>
        (await system.readModel()).threads.find((thread) => thread.id === id)!;
      const projectId = asProjectId("project-thread-action");
      const threadId = ThreadId.make("source");
      const providerTurn = target === "self after provider turn and revert";
      const revert = providerTurn;
      const targetThreadId = target === "self" || revert ? threadId : ThreadId.make("other");
      const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" };
      const interactionMode = DEFAULT_PROVIDER_INTERACTION_MODE;
      const runtimeMode = "approval-required";
      const createdAt = now();
      let serial = 0;
      const nextId = () => CommandId.make(`action-${++serial}`);
      async function startTurn(id: ThreadId, text: string, number = 1) {
        const turnId = asTurnId(`turn-${id}-${number}`);
        const messageId = asMessageId(`question-${id}-${number}`);
        const session = {
          threadId: id,
          runtimeMode,
          providerName: "codex",
          lastError: null,
          updatedAt: createdAt,
        } as const;
        const providerStarted = providerTurn && number === 2;
        if (!providerStarted) {
          await send({
            type: "thread.turn.start",
            commandId: nextId(),
            threadId: id,
            interactionMode,
            runtimeMode,
            composer: "typed",
            message: { messageId, role: "user", text, attachments: [] },
            createdAt,
          });
        }
        await send({
          type: "thread.session.set",
          commandId: nextId(),
          threadId: id,
          createdAt,
          session: { ...session, status: "running", activeTurnId: turnId },
          turnStartedBy: providerStarted ? { provider: true } : { messageId, turnId },
        });
        return {
          turnId,
          async finish(delta: string) {
            const reply = {
              threadId: id,
              turnId,
              messageId: asMessageId(`reply-${id}-${number}`),
              createdAt,
            };
            await send({
              type: "thread.message.assistant.delta",
              commandId: nextId(),
              ...reply,
              delta,
            });
            await send({
              type: "thread.message.assistant.complete",
              commandId: nextId(),
              ...reply,
              completesTurn: true,
            });
            // Most cases exercise a non-Git project. A revert needs real checkpoints.
            await send(
              revert
                ? {
                    type: "thread.turn.diff.complete",
                    commandId: nextId(),
                    threadId: id,
                    turnId,
                    assistantMessageId: reply.messageId,
                    checkpointTurnCount: number,
                    checkpointRef: asCheckpointRef(
                      `refs/threadlines/checkpoints/${id}/turn/${number}`,
                    ),
                    files: [],
                    status: "ready",
                    completesTurn: true,
                    createdAt,
                    completedAt: createdAt,
                  }
                : {
                    type: "thread.turn.complete",
                    commandId: nextId(),
                    threadId: id,
                    turnId,
                    state: "completed",
                    completedAt: createdAt,
                    createdAt,
                  },
            );
            await send({
              type: "thread.session.set",
              commandId: nextId(),
              threadId: id,
              createdAt,
              session: { ...session, status: "ready", activeTurnId: null },
            });
          },
        };
      }
      try {
        await send({
          type: "project.create",
          commandId: nextId(),
          projectId,
          title: "Review",
          workspaceRoot: "/tmp/project-thread-action",
          defaultModelSelection: modelSelection,
          createdAt,
        });
        for (const id of new Set([threadId, targetThreadId])) {
          await send({
            type: "thread.create",
            commandId: nextId(),
            threadId: id,
            projectId,
            title: id,
            modelSelection,
            interactionMode,
            runtimeMode,
            branch: null,
            worktreePath: null,
            createdAt,
          });
        }
        if (targetThreadId !== threadId) {
          const peer = await startTurn(targetThreadId, "What is two plus two?");
          await peer.finish("Four.");
        }
        const archived = action === "unarchive" || target === "archived";
        if (archived) {
          await send({ type: "thread.archive", commandId: nextId(), threadId: targetThreadId });
        }
        const before = (await read(targetThreadId)).archivedAt;
        expect(before !== null).toBe(archived);
        const turn = await startTurn(threadId, `${action} ${target}`);
        const request = {
          type: "thread.action.request",
          commandId: nextId(),
          threadId,
          targetThreadId,
          action,
          callerTurnId: turn.turnId,
          from: { participantId: null },
          createdAt,
        } as const;
        const receipt = await send(request);
        expect(await send(request)).toEqual(receipt);
        const running = await read(threadId);
        const requests = running.activities.filter(
          (entry) => entry.kind === THREAD_ACTION_REQUESTED,
        );
        expect(requests).toHaveLength(1);
        expect(pendingThreadActionRequest(running.activities, running.latestTurn)).toBeNull();
        expect((await read(targetThreadId)).archivedAt).toBe(before);
        const answer = {
          type: "thread.action.respond",
          commandId: nextId(),
          sourceThreadId: threadId,
          threadId: targetThreadId,
          action,
          activityId: requests[0]!.id,
        } as const;
        await expect(send({ ...answer, commandId: nextId() })).rejects.toThrow(
          /changed or expired/,
        );

        await turn.finish("Ready for review.");
        const finished = await read(threadId);
        expect(pendingThreadActionRequest(finished.activities, finished.latestTurn)).toMatchObject({
          activityId: answer.activityId,
          targetThreadId,
          action,
        });
        expect((await read(targetThreadId)).archivedAt).toBe(before);

        if (revert) {
          const later = await startTurn(threadId, "Keep this session.", 2);
          await later.finish("Okay.");
          await send({
            type: "thread.checkpoint.revert",
            commandId: nextId(),
            threadId,
            turnCount: 1,
            createdAt,
          });
          await send({
            type: "thread.revert.complete",
            commandId: nextId(),
            threadId,
            turnCount: 1,
            keptTurnIds: [turn.turnId],
            createdAt,
          });
          const restored = await read(threadId);
          expect(restored.latestTurn?.turnId).toBe(turn.turnId);
          expect(pendingThreadActionRequest(restored.activities, restored.latestTurn)).toBeNull();
          await expect(send(answer)).rejects.toThrow(/changed or expired/);
          return;
        }

        if (target === "visited peer") {
          await send({
            type: "thread.seen.set",
            commandId: nextId(),
            threadId: targetThreadId,
            at: createdAt,
          });
          expect((await read(targetThreadId)).lastSeenAt).toBe(createdAt);
        }
        if (target === "archive and restore before cleanup") {
          await send({ type: "thread.archive", commandId: nextId(), threadId: targetThreadId });
          await send({ type: "thread.unarchive", commandId: nextId(), threadId: targetThreadId });
        }
        if (target.endsWith("cleanup")) {
          const peer = await read(targetThreadId);
          const stoppedAt = new Date(Date.parse(createdAt) + 300_000).toISOString();
          await send({
            type: "thread.session.set",
            commandId: nextId(),
            threadId: targetThreadId,
            session: {
              ...peer.session!,
              status: "stopped",
              activeTurnId: null,
              updatedAt: stoppedAt,
            },
            createdAt: stoppedAt,
          });
          expect((await read(targetThreadId)).updatedAt).toBe(stoppedAt);
          if (target !== "idle cleanup") {
            await expect(send(answer)).rejects.toThrow(/changed or expired/);
            expect((await read(targetThreadId)).archivedAt).toBeNull();
            expect((await read(targetThreadId)).deletedAt).toBeNull();
            return;
          }
        }

        // Bootstrap from SQLite as on server restart. Both choices must still
        // work, without fetching the full conversation into the command model.
        const restarted = await system.readCommandModel();
        const applied = {
          archive: "thread.archived",
          unarchive: "thread.unarchived",
          delete: "thread.deleted",
        }[action];
        for (const choice of [action, "dismiss"] as const) {
          const decided = await system.run(
            decideOrchestrationCommand({
              command: { ...answer, action: choice },
              readModel: restarted,
            }),
          );
          const events = Array.isArray(decided) ? decided : [decided];
          expect(events.map((event) => event.type)).toEqual(
            choice === "dismiss"
              ? ["thread.activity-appended"]
              : ["thread.activity-appended", applied],
          );
        }
        // A goal its own limit stopped still has work left, as a blocked one does.
        // Restoring a thread loses nothing, so it doesn't ask.
        const goalStopped = {
          ...restarted,
          threads: restarted.threads.map((thread) =>
            thread.id === targetThreadId
              ? {
                  ...thread,
                  goal: {
                    threadId: targetThreadId,
                    objective: "Tests pass, or stop after 20 turns",
                    status: "complete" as const,
                    endedByLimit: true as const,
                    tokenBudget: null,
                    tokensUsed: 0,
                    timeUsedSeconds: 0,
                    createdAt,
                    updatedAt: createdAt,
                  },
                }
              : thread,
          ),
        };
        if (action !== "unarchive") {
          await expect(
            system.run(decideOrchestrationCommand({ command: answer, readModel: goalStopped })),
          ).rejects.toThrow(/pending work|changed or expired/);
        }
        // Reusing a receipt must not trigger archive or deletion cleanup.
        if (action !== "unarchive") {
          const reused = await send({ ...answer, commandId: request.commandId });
          expect(reused).toEqual({ sequence: receipt.sequence, replayed: true });
          expect((await read(targetThreadId)).archivedAt).toBe(before);
        }
        const approved = await send(answer);
        const modelAfter = await system.readCommandModel();
        await expect(
          system.run(decideOrchestrationCommand({ command: answer, readModel: modelAfter })),
        ).rejects.toThrow(/changed or expired|eligible thread/);
        expect(await send(answer)).toEqual(
          action === "unarchive" ? approved : { ...approved, replayed: true },
        );
        await expect(send({ ...answer, commandId: nextId() })).rejects.toThrow(
          /changed or expired|eligible thread/,
        );
        const events = Array.from(await system.run(Stream.runCollect(system.engine.readEvents(0))));
        const emitted = (id: CommandId) =>
          events.filter((event) => event.commandId === id).map((event) => event.type);
        expect(emitted(request.commandId)).toEqual(["thread.activity-appended"]);
        expect(emitted(answer.commandId)).toEqual(["thread.activity-appended", applied]);
        if (action === "delete") {
          expect(
            modelAfter.threads.some((thread) => thread.id === targetThreadId && !thread.deletedAt),
          ).toBe(false);
          if (target === "self") return;
        }
        const source = await read(threadId);
        expect(
          source.activities.filter((entry) => entry.kind === THREAD_ACTION_ANSWERED),
        ).toHaveLength(1);
        expect(pendingThreadActionRequest(source.activities, source.latestTurn)).toBeNull();
        if (action !== "delete") {
          expect((await read(targetThreadId)).archivedAt).toEqual(
            action === "archive" ? expect.any(String) : null,
          );
        }
        if (target !== "self") expect(source.archivedAt).toBeNull();
      } finally {
        await system.dispose();
      }
    },
  );

  it("pins and unpins threads through orchestration commands", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-pin-create"),
        projectId: asProjectId("project-pin"),
        title: "Project Pin",
        workspaceRoot: "/tmp/project-pin",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-pin-create"),
        threadId: ThreadId.make("thread-pin"),
        projectId: asProjectId("project-pin"),
        title: "Pin me",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.pin",
        commandId: CommandId.make("cmd-thread-pin"),
        threadId: ThreadId.make("thread-pin"),
      }),
    );
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-pin")?.pinnedAt,
    ).not.toBeNull();

    await system.run(
      engine.dispatch({
        type: "thread.unpin",
        commandId: CommandId.make("cmd-thread-unpin"),
        threadId: ThreadId.make("thread-pin"),
      }),
    );
    expect(
      (await system.readModel()).threads.find((thread) => thread.id === "thread-pin")?.pinnedAt,
    ).toBeNull();

    await system.dispose();
  });

  it("keeps inbox lifecycle state on the thread so every device reads the same answer", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-inbox-create"),
        projectId: asProjectId("project-inbox"),
        title: "Project Inbox",
        workspaceRoot: "/tmp/project-inbox",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-inbox-create"),
        threadId: ThreadId.make("thread-inbox"),
        projectId: asProjectId("project-inbox"),
        title: "File me",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    const readThread = async () =>
      (await system.readModel()).threads.find((thread) => thread.id === "thread-inbox");
    const updatedAtAfterCreate = (await readThread())?.updatedAt;

    await system.run(
      engine.dispatch({
        type: "thread.done-override.set",
        commandId: CommandId.make("cmd-thread-inbox-done"),
        threadId: ThreadId.make("thread-inbox"),
        state: "done",
        at: "2026-01-02T09:30:00.000Z",
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.seen.set",
        commandId: CommandId.make("cmd-thread-inbox-seen"),
        threadId: ThreadId.make("thread-inbox"),
        at: "2026-01-02T09:31:00.000Z",
      }),
    );
    // Mark unread walks the stamp back to just before the completion it
    // un-sees, so a later write with an earlier stamp has to win.
    await system.run(
      engine.dispatch({
        type: "thread.seen.set",
        commandId: CommandId.make("cmd-thread-inbox-unread"),
        threadId: ThreadId.make("thread-inbox"),
        at: "2026-01-02T09:29:59.999Z",
      }),
    );

    const thread = await readThread();
    expect(thread?.doneOverride).toEqual({ state: "done", at: "2026-01-02T09:30:00.000Z" });
    expect(thread?.lastSeenAt).toBe("2026-01-02T09:29:59.999Z");
    // Filing and reading are not work: `updatedAt` is what the inbox weighs
    // these stamps against, and what auto-wrap idles off.
    expect(thread?.updatedAt).toBe(updatedAtAfterCreate);

    await system.dispose();
  });

  it("keeps a tool step's pictures in files, and commands in the order they came", async () => {
    const system = await createOrchestrationSystem();
    onTestFinished(() => system.dispose());
    const { engine, run } = system;
    const createdAt = now();
    const threadId = ThreadId.make("thread-pictures");
    const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" };
    await run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("pictures-project"),
        projectId: asProjectId("project-pictures"),
        title: "Pictures",
        workspaceRoot: "/tmp/project-pictures",
        defaultModelSelection: modelSelection,
        createdAt,
      }),
    );
    await run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("pictures-thread"),
        threadId,
        projectId: asProjectId("project-pictures"),
        title: "Pictures",
        modelSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    const append = (id: string, payload: unknown) =>
      engine.dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(id),
        threadId,
        activity: toolStep(id, payload),
        createdAt,
      });
    const stepOf = async (id: string) =>
      (await system.readModel()).threads
        .find((thread) => thread.id === threadId)!
        .activities.find((activity) => activity.id === id)!;

    const bytes = testPng(1);
    await run(
      Effect.all(
        [append("step-with-picture", screenshotPayload(bytes)), append("step-after", { data: {} })],
        { concurrency: "unbounded" },
      ),
    );
    const events = Array.from(await run(Stream.runCollect(engine.readEvents(0))));
    expect(events.slice(-2).map((event) => event.commandId)).toEqual([
      "step-with-picture",
      "step-after",
    ]);
    const event = events.at(-2)!;
    const step = await stepOf("step-with-picture");
    for (const payload of [
      step.payload,
      event.type === "thread.activity-appended" ? event.payload.activity.payload : null,
    ]) {
      const [stored] = storedToolPictures(payload as Record<string, unknown>);
      expect(JSON.stringify(payload).length).toBeLessThan(1_000);
      expect(await readPictureFile(system.attachmentsDir, stored!.id)).toEqual(bytes);
    }

    // With nowhere to write, the bytes stay in the step.
    const pictures = picturesDirOf(system.attachmentsDir);
    rmSync(pictures, { recursive: true });
    writeFileSync(pictures, "in the way");
    const kept = screenshotPayload(testPng(2));
    await run(append("step-kept", kept));
    expect((await stepOf("step-kept")).payload).toEqual(kept);
  });

  it("replays append-only events from sequence", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-replay-create"),
        projectId: asProjectId("project-replay"),
        title: "Replay Project",
        workspaceRoot: "/tmp/project-replay",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-replay-create"),
        threadId: ThreadId.make("thread-replay"),
        projectId: asProjectId("project-replay"),
        title: "replay",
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
    await system.run(
      engine.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("cmd-thread-replay-delete"),
        threadId: ThreadId.make("thread-replay"),
      }),
    );

    const events = await system.run(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(events.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
      "thread.deleted",
    ]);
    // Version 7 ids are in time order, which keeps inserts together in the id index.
    expect(events.map((event) => event.eventId.charAt(14))).toEqual(["7", "7", "7"]);
    await system.dispose();
  });

  it("streams persisted domain events in order", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-stream-create"),
        projectId: asProjectId("project-stream"),
        title: "Stream Project",
        workspaceRoot: "/tmp/project-stream",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    const eventTypes: string[] = [];
    await system.run(
      Effect.gen(function* () {
        const eventQueue = yield* Queue.unbounded<OrchestrationEvent>();
        yield* Effect.forkScoped(
          Stream.take(engine.streamDomainEvents, 2).pipe(
            Stream.runForEach((event) => Queue.offer(eventQueue, event).pipe(Effect.asVoid)),
          ),
        );
        yield* Effect.sleep("10 millis");
        yield* engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-stream-thread-create"),
          threadId: ThreadId.make("thread-stream"),
          projectId: asProjectId("project-stream"),
          title: "domain-stream",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        });
        yield* engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-stream-thread-update"),
          threadId: ThreadId.make("thread-stream"),
          title: "domain-stream-updated",
        });
        eventTypes.push((yield* Queue.take(eventQueue)).type);
        eventTypes.push((yield* Queue.take(eventQueue)).type);
      }).pipe(Effect.scoped),
    );

    expect(eventTypes).toEqual(["thread.created", "thread.meta-updated"]);
    await system.dispose();
  });

  it("logs a command that waited in line, with what the wait went to", async () => {
    type StoredEvent =
      ReturnType<OrchestrationEventStoreShape["append"]> extends Effect.Effect<infer A, any, any>
        ? A
        : never;
    const events: StoredEvent[] = [];
    let nextSequence = 1;
    // The first thread's write is slow, so the command behind it waits.
    const slowStore: OrchestrationEventStoreShape = {
      append(event) {
        const save = Effect.sync(() => {
          const savedEvent = { ...event, sequence: nextSequence } as StoredEvent;
          nextSequence += 1;
          events.push(savedEvent);
          return savedEvent;
        });
        return event.commandId === CommandId.make("cmd-slow-first")
          ? Effect.sleep("1200 millis").pipe(Effect.andThen(save))
          : save;
      },
      readFromSequence(sequenceExclusive) {
        return Stream.fromIterable(events.filter((event) => event.sequence > sequenceExclusive));
      },
      readThreadEvents() {
        return Effect.succeed([]);
      },
      readAll() {
        return Stream.fromIterable(events);
      },
    };
    const warnings: Array<ReadonlyArray<unknown>> = [];
    const captureWarnings = Logger.make(({ message, logLevel }) => {
      if (logLevel === "Warn") warnings.push(Array.isArray(message) ? message : [message]);
    });
    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(OrchestrationProjectionPipelineLive),
        Layer.provide(Layer.succeed(OrchestrationEventStore, slowStore)),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolverLive),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-orchestration-engine-test-" }),
        ),
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(Logger.layer([captureWarnings], { mergeWithExisting: false })),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();
    const createThread = (commandId: string, threadId: string) =>
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make(commandId),
        threadId: ThreadId.make(threadId),
        projectId: asProjectId("project-wait"),
        title: threadId,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      });

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-wait-create"),
        projectId: asProjectId("project-wait"),
        title: "Wait Project",
        workspaceRoot: "/tmp/project-wait",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await Promise.all([
      runtime.runPromise(createThread("cmd-slow-first", "thread-slow-first")),
      runtime.runPromise(createThread("cmd-waits-behind", "thread-waits-behind")),
    ]);

    // Written once its turn is over, just after its answer.
    const waited = await vi.waitFor(() => {
      const found = warnings.find(
        (message) => message[0] === "orchestration command waited in line",
      );
      expect(found).toBeDefined();
      return found;
    });
    expect(waited?.[1]).toMatchObject({
      commandId: "cmd-waits-behind",
      commandType: "thread.create",
      commandsAhead: 1,
    });
    const detail = waited?.[1] as { waitMs: number; aheadWorkMs: number };
    expect(detail.waitMs).toBeGreaterThanOrEqual(1_000);
    // The wait went to the command ahead, not to a held main loop.
    expect(detail.aheadWorkMs).toBeGreaterThanOrEqual(1_000);
    await runtime.dispose();
  });

  it("records command ack duration using the first committed event type", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-ack-create"),
        projectId: asProjectId("project-ack"),
        title: "Ack Project",
        workspaceRoot: "/tmp/project-ack",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-ack-create"),
        threadId: ThreadId.make("thread-ack"),
        projectId: asProjectId("project-ack"),
        title: "Ack Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );

    const snapshots = await system.run(Metric.snapshot);
    expect(
      hasMetricSnapshot(snapshots, "threadlines_orchestration_command_ack_duration", {
        commandType: "thread.create",
        aggregateKind: "thread",
        ackEventType: "thread.created",
      }),
    ).toBe(true);

    await system.dispose();
  });

  it("records failed command dispatches as metric failures", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-missing-project"),
          threadId: ThreadId.make("thread-missing-project"),
          projectId: asProjectId("project-missing"),
          title: "Missing Project Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      ),
    ).rejects.toThrow("does not exist");

    const snapshots = await system.run(Metric.snapshot);
    expect(
      hasMetricSnapshot(snapshots, "threadlines_orchestration_commands_total", {
        commandType: "thread.create",
        aggregateKind: "thread",
        outcome: "failure",
      }),
    ).toBe(true);

    await system.dispose();
  });

  it("stores completed checkpoint summaries even when no files changed", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-turn-diff-create"),
        projectId: asProjectId("project-turn-diff"),
        title: "Turn Diff Project",
        workspaceRoot: "/tmp/project-turn-diff",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-turn-diff-create"),
        threadId: ThreadId.make("thread-turn-diff"),
        projectId: asProjectId("project-turn-diff"),
        title: "Turn diff thread",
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
    await system.run(
      engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-turn-diff-complete"),
        threadId: ThreadId.make("thread-turn-diff"),
        turnId: asTurnId("turn-1"),
        completedAt: createdAt,
        checkpointRef: asCheckpointRef("refs/threadlines/checkpoints/thread-turn-diff/turn/1"),
        status: "ready",
        files: [],
        checkpointTurnCount: 1,
        completesTurn: true,
        createdAt,
      }),
    );

    const thread = (await system.readModel()).threads.find(
      (entry) => entry.id === "thread-turn-diff",
    );
    expect(thread?.checkpoints).toEqual([
      {
        turnId: asTurnId("turn-1"),
        checkpointTurnCount: 1,
        checkpointRef: asCheckpointRef("refs/threadlines/checkpoints/thread-turn-diff/turn/1"),
        status: "ready",
        files: [],
        assistantMessageId: null,
        completedAt: createdAt,
      },
    ]);
    await system.dispose();
  });

  it("keeps processing queued commands after a storage failure", async () => {
    type StoredEvent =
      ReturnType<OrchestrationEventStoreShape["append"]> extends Effect.Effect<infer A, any, any>
        ? A
        : never;
    const events: StoredEvent[] = [];
    let nextSequence = 1;
    let shouldFailFirstAppend = true;

    const flakyStore: OrchestrationEventStoreShape = {
      append(event) {
        if (shouldFailFirstAppend && event.commandId === CommandId.make("cmd-flaky-1")) {
          shouldFailFirstAppend = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.append",
              detail: "append failed",
            }),
          );
        }
        const savedEvent = {
          ...event,
          sequence: nextSequence,
        } as StoredEvent;
        nextSequence += 1;
        events.push(savedEvent);
        return Effect.succeed(savedEvent);
      },
      readFromSequence(sequenceExclusive) {
        return Stream.fromIterable(events.filter((event) => event.sequence > sequenceExclusive));
      },
      readThreadEvents(input) {
        return Effect.succeed(
          events
            .filter(
              (event) =>
                event.aggregateKind === "thread" &&
                event.aggregateId === input.threadId &&
                event.sequence > input.fromSequenceExclusive &&
                event.sequence <= input.toSequenceInclusive,
            )
            .slice(0, input.limit),
        );
      },
      readAll() {
        return Stream.fromIterable(events);
      },
    };

    const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-orchestration-engine-test-",
    });

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(OrchestrationProjectionPipelineLive),
        Layer.provide(Layer.succeed(OrchestrationEventStore, flakyStore)),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolverLive),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provideMerge(ServerConfigLayer),
        Layer.provideMerge(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-flaky-create"),
        projectId: asProjectId("project-flaky"),
        title: "Flaky Project",
        workspaceRoot: "/tmp/project-flaky",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-flaky-1"),
          threadId: ThreadId.make("thread-flaky-fail"),
          projectId: asProjectId("project-flaky"),
          title: "flaky-fail",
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
      ),
    ).rejects.toThrow("append failed");

    const result = await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-flaky-2"),
        threadId: ThreadId.make("thread-flaky-ok"),
        projectId: asProjectId("project-flaky"),
        title: "flaky-ok",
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

    expect(result.sequence).toBe(2);
    const eventsAfterRetry = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterRetry.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
    ]);
    await runtime.dispose();
  });

  it("rolls back all events for a multi-event command when projection fails mid-dispatch", async () => {
    let shouldFailRequestedProjection = true;
    const flakyProjectionPipeline: OrchestrationProjectionPipelineShape = {
      bootstrap: Effect.void,
      projectEvent: (event) => {
        if (
          shouldFailRequestedProjection &&
          event.commandId === CommandId.make("cmd-turn-start-atomic") &&
          event.type === "thread.turn-start-requested"
        ) {
          shouldFailRequestedProjection = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.projection",
              detail: "projection failed",
            }),
          );
        }
        return Effect.void;
      },
    };

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(Layer.succeed(OrchestrationProjectionPipeline, flakyProjectionPipeline)),
        Layer.provide(OrchestrationEventStoreLive),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolverLive),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-orchestration-engine-test-" }),
        ),
        Layer.provide(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-atomic-create"),
        projectId: asProjectId("project-atomic"),
        title: "Atomic Project",
        workspaceRoot: "/tmp/project-atomic",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-atomic-create"),
        threadId: ThreadId.make("thread-atomic"),
        projectId: asProjectId("project-atomic"),
        title: "atomic",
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

    const turnStartCommand = {
      type: "thread.turn.start" as const,
      commandId: CommandId.make("cmd-turn-start-atomic"),
      threadId: ThreadId.make("thread-atomic"),
      message: {
        messageId: asMessageId("msg-atomic-1"),
        role: "user" as const,
        text: "hello",
        attachments: [],
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required" as const,
      createdAt,
    };

    await expect(runtime.runPromise(engine.dispatch(turnStartCommand))).rejects.toThrow(
      "projection failed",
    );

    const eventsAfterFailure = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterFailure.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
    ]);

    const retryResult = await runtime.runPromise(engine.dispatch(turnStartCommand));
    expect(retryResult.sequence).toBe(5);

    const eventsAfterRetry = await runtime.runPromise(
      Stream.runCollect(engine.readEvents(0)).pipe(
        Effect.map((chunk): OrchestrationEvent[] => Array.from(chunk)),
      ),
    );
    expect(eventsAfterRetry.map((event) => event.type)).toEqual([
      "project.created",
      "thread.created",
      "thread.message-sent",
      "thread.session-set",
      "thread.turn-start-requested",
    ]);
    expect(
      eventsAfterRetry.filter((event) => event.commandId === turnStartCommand.commandId),
    ).toHaveLength(3);

    await runtime.dispose();
  });

  it("reconciles command state when append persists but projection fails", async () => {
    type StoredEvent =
      ReturnType<OrchestrationEventStoreShape["append"]> extends Effect.Effect<infer A, any, any>
        ? A
        : never;
    const events: StoredEvent[] = [];
    let nextSequence = 1;

    const nonTransactionalStore: OrchestrationEventStoreShape = {
      append(event) {
        const savedEvent = {
          ...event,
          sequence: nextSequence,
        } as StoredEvent;
        nextSequence += 1;
        events.push(savedEvent);
        return Effect.succeed(savedEvent);
      },
      readFromSequence(sequenceExclusive) {
        return Stream.fromIterable(events.filter((event) => event.sequence > sequenceExclusive));
      },
      readThreadEvents(input) {
        return Effect.succeed(
          events
            .filter(
              (event) =>
                event.aggregateKind === "thread" &&
                event.aggregateId === input.threadId &&
                event.sequence > input.fromSequenceExclusive &&
                event.sequence <= input.toSequenceInclusive,
            )
            .slice(0, input.limit),
        );
      },
      readAll() {
        return Stream.fromIterable(events);
      },
    };

    let shouldFailProjection = true;
    const flakyProjectionPipeline: OrchestrationProjectionPipelineShape = {
      bootstrap: Effect.void,
      projectEvent: (event) => {
        if (
          shouldFailProjection &&
          event.commandId === CommandId.make("cmd-thread-archive-sync-fail")
        ) {
          shouldFailProjection = false;
          return Effect.fail(
            new PersistenceSqlError({
              operation: "test.projection",
              detail: "projection failed",
            }),
          );
        }
        return Effect.void;
      },
    };

    const runtime = ManagedRuntime.make(
      OrchestrationEngineLive.pipe(
        Layer.provide(OrchestrationProjectionSnapshotQueryLive),
        Layer.provide(Layer.succeed(OrchestrationProjectionPipeline, flakyProjectionPipeline)),
        Layer.provide(Layer.succeed(OrchestrationEventStore, nonTransactionalStore)),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolverLive),
        Layer.provide(SqlitePersistenceMemory),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-orchestration-engine-test-" }),
        ),
        Layer.provide(NodeServices.layer),
      ),
    );
    const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
    const createdAt = now();

    await runtime.runPromise(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-sync-create"),
        projectId: asProjectId("project-sync"),
        title: "Sync Project",
        workspaceRoot: "/tmp/project-sync",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );
    await runtime.runPromise(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-sync-create"),
        threadId: ThreadId.make("thread-sync"),
        projectId: asProjectId("project-sync"),
        title: "sync-before",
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

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd-thread-archive-sync-fail"),
          threadId: ThreadId.make("thread-sync"),
        }),
      ),
    ).rejects.toThrow("projection failed");

    await expect(
      runtime.runPromise(
        engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd-thread-archive-sync-retry"),
          threadId: ThreadId.make("thread-sync"),
        }),
      ),
    ).rejects.toThrow("already archived");

    await runtime.dispose();
  });

  it("fails command dispatch when command invariants are violated", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-invariant-missing-thread"),
          threadId: ThreadId.make("thread-missing"),
          message: {
            messageId: asMessageId("msg-missing"),
            role: "user",
            text: "hello",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt: now(),
        }),
      ),
    ).rejects.toThrow("Thread 'thread-missing' does not exist");

    await system.dispose();
  });

  it("rejects duplicate thread creation", async () => {
    const system = await createOrchestrationSystem();
    const { engine } = system;
    const createdAt = now();

    await system.run(
      engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-project-duplicate-create"),
        projectId: asProjectId("project-duplicate"),
        title: "Duplicate Project",
        workspaceRoot: "/tmp/project-duplicate",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      }),
    );

    await system.run(
      engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-thread-duplicate-1"),
        threadId: ThreadId.make("thread-duplicate"),
        projectId: asProjectId("project-duplicate"),
        title: "duplicate",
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

    await expect(
      system.run(
        engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-thread-duplicate-2"),
          threadId: ThreadId.make("thread-duplicate"),
          projectId: asProjectId("project-duplicate"),
          title: "duplicate",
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
      ),
    ).rejects.toThrow("already exists");

    await system.dispose();
  });

  describe("lazy command read-model hydration", () => {
    const HEAVY_TABLES = [
      "projection_thread_messages",
      "projection_thread_proposed_plans",
      "projection_thread_pages",
      "projection_thread_command_requests",
      "projection_thread_command_runs",
    ] as const;

    function createProbedOrchestrationSystem(dbPath: string) {
      const queries: Array<{ readonly sql: string; readonly params: ReadonlyArray<unknown> }> = [];
      const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-orchestration-lazy-test-",
      });
      const transformerLayer = Layer.succeed(Statement.CurrentTransformer, (statement) => {
        const [compiled, params] = statement.compile();
        queries.push({ sql: compiled, params });
        return Effect.succeed(statement);
      });
      const orchestrationLayer = Layer.mergeAll(
        OrchestrationEngineLive.pipe(
          Layer.provide(OrchestrationProjectionSnapshotQueryLive),
          Layer.provide(OrchestrationProjectionPipelineLive),
        ),
        OrchestrationProjectionSnapshotQueryLive,
        ProjectionThreadSessionRepositoryLive,
      ).pipe(
        Layer.provide(OrchestrationEventStoreLive),
        Layer.provide(OrchestrationCommandReceiptRepositoryLive),
        Layer.provide(RepositoryIdentityResolverLive),
        Layer.provideMerge(makeSqlitePersistenceLive(dbPath)),
        Layer.provideMerge(ServerConfigLayer),
        Layer.provideMerge(NodeServices.layer),
        Layer.provide(transformerLayer),
      );
      const runtime = ManagedRuntime.make(orchestrationLayer);
      return {
        queries,
        clearQueries: () => {
          queries.length = 0;
        },
        boot: async () => {
          const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
          const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient));
          const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
          return {
            engine,
            sql,
            snapshotQuery,
            run: <A, E>(effect: Effect.Effect<A, E>) => runtime.runPromise(effect),
            dispose: () => runtime.dispose(),
          };
        },
      };
    }

    const heavyReadsFrom = (
      queries: ReadonlyArray<{ readonly sql: string; readonly params: ReadonlyArray<unknown> }>,
    ) =>
      queries.filter(
        ({ sql }) =>
          /^\s*(?:WITH\b[\s\S]*?)?SELECT\b/i.test(sql) &&
          HEAVY_TABLES.some((table) => sql.includes(table)),
      );

    async function seedParentAndChild() {
      const dir = mkdtempSync(path.join(tmpdir(), "tl-lazy-boot-"));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const dbPath = path.join(dir, "state.sqlite");
      const createdAt = now();
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      };

      const seed = await createOrchestrationSystem(undefined, { dbPath });
      await seed.run(
        seed.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-lazy-proj"),
          projectId: asProjectId("proj-lazy"),
          title: "Lazy Project",
          workspaceRoot: "/tmp/proj-lazy",
          defaultModelSelection: modelSelection,
          createdAt,
        }),
      );
      await seed.run(
        seed.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-lazy-parent"),
          threadId: ThreadId.make("thread-parent"),
          projectId: asProjectId("proj-lazy"),
          title: "Parent",
          modelSelection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
      await seed.run(
        seed.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-lazy-parent-turn"),
          threadId: ThreadId.make("thread-parent"),
          message: {
            messageId: asMessageId("msg-parent-1"),
            role: "user",
            text: "hello parent",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );
      await seed.run(
        seed.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-lazy-child"),
          threadId: ThreadId.make("thread-child"),
          projectId: asProjectId("proj-lazy"),
          title: "Child",
          modelSelection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          parentThreadId: ThreadId.make("thread-parent"),
          attachedToParent: true,
          createdAt,
        }),
      );
      return { seed, dbPath, createdAt };
    }

    it("boots from shell without querying heavy child tables and skips hydration on shell-only commands", async () => {
      const { seed, dbPath, createdAt } = await seedParentAndChild();
      await seed.dispose();

      // Restart with SQL probe: boot must execute ZERO reads from the 5 heavy child tables.
      const probed = createProbedOrchestrationSystem(dbPath);
      const restarted = await probed.boot();
      onTestFinished(() => restarted.dispose());
      expect(heavyReadsFrom(probed.queries)).toEqual([]);

      // Shell-only commands on the parent must NOT hydrate the parent or its child.
      probed.clearQueries();
      await restarted.run(
        restarted.engine.dispatch({
          type: "thread.workflow-run.record",
          commandId: CommandId.make("cmd-lazy-wf"),
          threadId: ThreadId.make("thread-parent"),
          patch: {
            taskId: "wf-1",
            status: "stopped",
            description: "Interrupted at restart",
            startedAt: createdAt,
            endedAt: createdAt,
          },
          createdAt,
        }),
      );
      await restarted.run(
        restarted.engine.dispatch({
          type: "thread.seen.set",
          commandId: CommandId.make("cmd-lazy-seen"),
          threadId: ThreadId.make("thread-parent"),
          at: createdAt,
        }),
      );
      await restarted.run(
        restarted.engine.dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make("cmd-lazy-act"),
          threadId: ThreadId.make("thread-parent"),
          activity: {
            id: EventId.make("act-shell-only"),
            tone: "info",
            kind: "runtime.info",
            summary: "status update",
            payload: {},
            turnId: null,
            createdAt,
          },
          createdAt,
        }),
      );
      await restarted.run(
        restarted.engine.dispatch({
          type: "thread.goal.state.set",
          commandId: CommandId.make("cmd-lazy-goal-pause"),
          threadId: ThreadId.make("thread-parent"),
          goal: {
            threadId: ThreadId.make("thread-parent"),
            objective: "Keep refactoring",
            status: "paused",
            tokenBudget: null,
            tokensUsed: 0,
            timeUsedSeconds: 0,
            lastCheck: "Paused when Threadlines restarted, resume to continue",
            createdAt,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
      await restarted.run(
        restarted.engine.dispatch({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-lazy-meta"),
          threadId: ThreadId.make("thread-parent"),
          title: "Parent renamed",
        }),
      );
      await restarted.run(
        restarted.engine.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("cmd-lazy-runtime-mode"),
          threadId: ThreadId.make("thread-parent"),
          runtimeMode: "full-access",
          createdAt,
        }),
      );
      await restarted.run(
        restarted.engine.dispatch({
          type: "thread.interaction-mode.set",
          commandId: CommandId.make("cmd-lazy-interaction-mode"),
          threadId: ThreadId.make("thread-parent"),
          interactionMode: "plan",
          createdAt,
        }),
      );
      expect(heavyReadsFrom(probed.queries)).toEqual([]);
    });

    it("unarchives a parent and its child after restart without loading their histories", async () => {
      const { seed, dbPath } = await seedParentAndChild();
      const threadId = ThreadId.make("thread-parent");
      const archived = await seed.run(
        seed.engine.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd-lazy-archive"),
          threadId,
        }),
      );
      await seed.dispose();

      const probed = createProbedOrchestrationSystem(dbPath);
      const restarted = await probed.boot();
      onTestFinished(() => restarted.dispose());
      probed.clearQueries();
      await restarted.run(
        restarted.engine.dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make("cmd-lazy-unarchive"),
          threadId,
        }),
      );

      expect(heavyReadsFrom(probed.queries)).toEqual([]);
      const events = await restarted.run(
        Stream.runCollect(restarted.engine.readEvents(archived.sequence)),
      );
      expect(events.map((event) => [event.type, event.aggregateId])).toEqual([
        ["thread.unarchived", "thread-parent"],
        ["thread.unarchived", "thread-child"],
      ]);
    });

    function bindTurn(
      threadId: ThreadId,
      turnId: TurnId,
      messageId: MessageId,
      createdAt: string,
    ): OrchestrationCommand {
      return {
        type: "thread.session.set",
        commandId: CommandId.make(`cmd-bind-${threadId}`),
        threadId,
        turnStartedBy: { messageId, turnId },
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          providerInstanceId: ProviderInstanceId.make("codex"),
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      };
    }

    it("runs a turn in a child after restart without loading the parent's history", async () => {
      const { seed, dbPath, createdAt } = await seedParentAndChild();
      await seed.dispose();

      const probed = createProbedOrchestrationSystem(dbPath);
      const restarted = await probed.boot();
      onTestFinished(() => restarted.dispose());
      probed.clearQueries();
      const threadId = ThreadId.make("thread-child");
      const turnId = asTurnId("turn-child");
      const messageId = asMessageId("msg-child");
      const reply = { threadId, turnId, messageId: asMessageId("reply-child"), createdAt };
      const send = (command: OrchestrationCommand) =>
        restarted.run(restarted.engine.dispatch(command));
      await send({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-child-turn"),
        threadId,
        message: { messageId, role: "user", text: "Continue", attachments: [] },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt,
      });
      await send(bindTurn(threadId, turnId, messageId, createdAt));
      await send({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-child-delta"),
        ...reply,
        delta: "Finished",
      });
      await send({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-child-diff"),
        threadId,
        turnId,
        checkpointTurnCount: 1,
        checkpointRef: asCheckpointRef("refs/threadlines/checkpoints/thread-child/turn/1"),
        status: "ready",
        files: [],
        completedAt: createdAt,
        completesTurn: false,
        createdAt,
      });
      await send({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-child-reply"),
        ...reply,
        completesTurn: true,
      });
      await send({
        type: "thread.turn.complete",
        commandId: CommandId.make("cmd-child-finish"),
        threadId,
        turnId,
        state: "completed",
        completedAt: createdAt,
        createdAt,
      });

      const reads = heavyReadsFrom(probed.queries);
      expect(reads.some(({ params }) => params.includes(threadId))).toBe(true);
      expect(reads.filter(({ params }) => params.includes("thread-parent"))).toEqual([]);
      const model = await restarted.run(restarted.snapshotQuery.getCommandReadModel());
      expect(model.threads.find((t) => t.id === threadId)?.messages.map((m) => m.text)).toEqual([
        "Continue",
        "Finished",
      ]);
    });

    it("loads the parent for a request that a new child turn settles after restart", async () => {
      const { seed, dbPath, createdAt } = await seedParentAndChild();
      const parentId = ThreadId.make("thread-parent");
      const childId = ThreadId.make("thread-child");
      const callerTurnId = asTurnId("parent-turn");
      const requestId = ChildRequestId.make("child-request");
      const send = (command: OrchestrationCommand) => seed.run(seed.engine.dispatch(command));
      await send(bindTurn(parentId, callerTurnId, asMessageId("msg-parent-1"), createdAt));
      await send({
        type: "thread.child.send",
        commandId: CommandId.make("cmd-parent-send"),
        threadId: parentId,
        childThreadId: childId,
        childMessageId: asMessageId("child-message"),
        requestId,
        callerTurnId,
        from: { participantId: null },
        text: "Check the tests",
        createdAt,
      });
      await send({
        type: "thread.child-request.update",
        commandId: CommandId.make("cmd-parent-wait"),
        threadId: parentId,
        requestId,
        status: "awaiting_background",
        candidateTurnId: asTurnId("previous-turn"),
        createdAt,
      });
      await seed.dispose();

      const probed = createProbedOrchestrationSystem(dbPath);
      const restarted = await probed.boot();
      onTestFinished(() => restarted.dispose());
      probed.clearQueries();
      await restarted.run(
        restarted.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-next-turn"),
          threadId: childId,
          message: {
            messageId: asMessageId("msg-next"),
            role: "user",
            text: "Next",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );
      expect(heavyReadsFrom(probed.queries).some(({ params }) => params.includes(parentId))).toBe(
        true,
      );
      const model = await restarted.run(restarted.snapshotQuery.getCommandReadModel());
      const parent = model.threads.find((t) => t.id === parentId);
      expect(parent?.childRequests.open).toEqual([]);
      expect(parent?.messages).toMatchObject([
        { text: "hello parent" },
        { fromThread: { kind: "report", requestId } },
      ]);
    });

    /** Restart with an accepted child request so the parent has only its shell in memory. */
    async function restartWithRemoteChild() {
      const dir = mkdtempSync(path.join(tmpdir(), "tl-lazy-remote-child-"));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const dbPath = path.join(dir, "state.sqlite");
      const createdAt = now();
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      };
      const parentId = ThreadId.make("thread-remote-parent");
      const remoteChildId = ThreadId.make("thread-on-mac-mini");
      const parentTurnId = asTurnId("turn-remote-parent-1");
      const requestId = ChildRequestId.make("request-remote-1");
      const macMini = { environmentId: EnvironmentId.make("env-mac-mini"), label: "Mac mini" };

      // A parent with a message, mid-turn, whose child on a linked computer was accepted there.
      const seedCommands: ReadonlyArray<OrchestrationCommand> = [
        {
          type: "project.create",
          commandId: CommandId.make("cmd-remote-proj"),
          projectId: asProjectId("proj-remote"),
          title: "Remote Child Project",
          workspaceRoot: "/tmp/proj-remote",
          defaultModelSelection: modelSelection,
          createdAt,
        },
        {
          type: "thread.create",
          commandId: CommandId.make("cmd-remote-parent"),
          threadId: parentId,
          projectId: asProjectId("proj-remote"),
          title: "Parent",
          modelSelection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "auto-accept-edits",
          branch: null,
          worktreePath: null,
          createdAt,
        },
        {
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-remote-parent-turn"),
          threadId: parentId,
          message: {
            messageId: asMessageId("msg-remote-parent-1"),
            role: "user",
            text: "hello parent",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "auto-accept-edits",
          createdAt,
        },
        {
          type: "thread.session.set",
          commandId: CommandId.make("cmd-remote-parent-session"),
          threadId: parentId,
          session: {
            threadId: parentId,
            status: "running",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "auto-accept-edits",
            activeTurnId: parentTurnId,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        },
        {
          type: "thread.child.start",
          commandId: CommandId.make("cmd-remote-child-start"),
          threadId: parentId,
          batchId: ChildRequestBatchId.make("batch-remote-1"),
          from: { participantId: null },
          callerTurnId: parentTurnId,
          mode: "auto",
          children: [
            {
              requestId,
              childThreadId: remoteChildId,
              childMessageId: asMessageId("msg-remote-child-1"),
              launch: {
                title: "Write the changelog",
                prompt: "Write the changelog from the merged PRs.",
                modelSelection,
                runtimeMode: "auto-accept-edits",
                interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                reportBack: true,
                runSetup: true,
                workspace: { kind: "remote", projectKey: "github.com/x/y", checkout: "worktree" },
                target: macMini,
              },
            },
          ],
          createdAt,
        },
        {
          type: "thread.child-request.update",
          commandId: CommandId.make("cmd-remote-child-accepted"),
          threadId: parentId,
          requestId,
          status: "queued",
          remote: { ...macMini, threadId: remoteChildId, status: "accepted" },
          createdAt,
        },
      ];
      const seed = await createOrchestrationSystem(undefined, { dbPath });
      try {
        for (const command of seedCommands) {
          await seed.run(seed.engine.dispatch(command));
        }
      } finally {
        await seed.dispose();
      }

      const probed = createProbedOrchestrationSystem(dbPath);
      const restarted = await probed.boot();
      onTestFinished(() => restarted.dispose());
      expect(heavyReadsFrom(probed.queries)).toEqual([]);
      probed.clearQueries();
      return { probed, restarted, parentId, remoteChildId, macMini, requestId, createdAt };
    }

    it("updates a child request without reading the parent's history", async () => {
      const { probed, restarted, parentId, remoteChildId, macMini, requestId, createdAt } =
        await restartWithRemoteChild();

      await restarted.run(
        restarted.engine.dispatch({
          type: "thread.child-request.update",
          commandId: CommandId.make("cmd-remote-child-running"),
          threadId: parentId,
          requestId,
          status: "running",
          remote: { ...macMini, threadId: remoteChildId, status: "accepted" },
          createdAt,
        }),
      );

      expect(heavyReadsFrom(probed.queries)).toEqual([]);
      const model = await restarted.run(restarted.snapshotQuery.getCommandReadModel());
      expect(model.threads[0]?.childRequests.open).toMatchObject([
        { requestId, status: "running" },
      ]);
    });

    it("records a remote child without reading the parent's history", async () => {
      const { probed, restarted, parentId, remoteChildId, macMini, createdAt } =
        await restartWithRemoteChild();

      await restarted.run(
        restarted.engine.dispatch({
          type: "thread.remote-child.update",
          commandId: CommandId.make("cmd-remote-child-status"),
          threadId: parentId,
          child: {
            ...macMini,
            threadId: remoteChildId,
            handle: "Claude",
            title: "Write the changelog",
            attachmentEpoch: 0,
            cachedStatus: "working",
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );

      expect(heavyReadsFrom(probed.queries)).toEqual([]);
      const model = await restarted.run(restarted.snapshotQuery.getCommandReadModel());
      expect(model.threads[0]?.childRequests.remoteChildren).toMatchObject([
        { threadId: remoteChildId, cachedStatus: "working" },
      ]);
    });

    it("hydrates threads with IDs longer than 128 characters on plan dismissal and fork", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "tl-lazy-long-id-"));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const dbPath = path.join(dir, "state.sqlite");
      const createdAt = now();
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      };
      const longThreadId = ThreadId.make(`thread-${"x".repeat(160)}`);

      const seed = await createOrchestrationSystem(undefined, { dbPath });
      await seed.run(
        seed.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-long-proj"),
          projectId: asProjectId("proj-long"),
          title: "Long Project",
          workspaceRoot: "/tmp/proj-long",
          defaultModelSelection: modelSelection,
          createdAt,
        }),
      );
      await seed.run(
        seed.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-long-thread"),
          threadId: longThreadId,
          projectId: asProjectId("proj-long"),
          title: "Long ID thread",
          modelSelection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
      await seed.run(
        seed.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-long-turn"),
          threadId: longThreadId,
          message: {
            messageId: asMessageId("msg-long-1"),
            role: "user",
            text: "original message",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );
      await seed.dispose();

      // Seed a proposed plan directly in projection_thread_proposed_plans so it exists at restart.
      const probed = createProbedOrchestrationSystem(dbPath);
      const prep = await probed.boot();
      await prep.run(
        prep.sql`INSERT INTO projection_thread_proposed_plans (plan_id, thread_id, turn_id, plan_markdown, implemented_at, implementation_thread_id, dismissed_at, created_at, updated_at)
        VALUES ('plan-long-1', ${longThreadId}, NULL, '# Plan for long thread', NULL, NULL, NULL, ${createdAt}, ${createdAt})`,
      );
      await prep.dispose();

      // Restart and verify both plan dismissal and fork hydrate the 167-char thread ID.
      const restarted = await createOrchestrationSystem(undefined, { dbPath });
      onTestFinished(() => restarted.dispose());
      await restarted.run(
        restarted.engine.dispatch({
          type: "thread.proposed-plan.dismiss",
          commandId: CommandId.make("cmd-long-dismiss"),
          threadId: longThreadId,
          planId: "plan-long-1",
          createdAt,
        }),
      );
      const afterDismiss = await restarted.readModel();
      const dismissedPlan = afterDismiss.threads
        .find((t) => t.id === longThreadId)
        ?.proposedPlans.find((p) => p.id === "plan-long-1");
      expect(dismissedPlan?.dismissedAt).toBe(createdAt);

      await restarted.run(
        restarted.engine.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("cmd-long-fork"),
          threadId: ThreadId.make("thread-forked-from-long"),
          sourceThreadId: longThreadId,
          sourceMessageId: asMessageId("msg-long-1"),
          modelSelection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          message: {
            messageId: asMessageId("msg-fork-user-1"),
            role: "user",
            text: "continue from fork",
            attachments: [],
          },
          workspaceMode: "current",
          includeAttachments: true,
          projectId: asProjectId("proj-long"),
          title: "Forked",
          branch: null,
          worktreePath: null,
          providerContext: "original message",
          providerAttachments: [],
          forkContext: {
            sourceThreadId: longThreadId,
            sourceThreadTitle: "Long ID thread",
            sourceMessageId: asMessageId("msg-long-1"),
            sourceMessageRole: "user",
            sourceMessageText: "original message",
            sourceMessageCreatedAt: createdAt,
            workspaceMode: "current",
            includedMessageCount: 1,
            includedToolSummaryCount: 0,
            includedAttachmentCount: 0,
            omittedAttachmentCount: 0,
            contextText: "original message",
            attachments: [],
            modelSelection,
            createdAt,
          },
          createdAt,
        }),
      );
      const afterFork = await restarted.readModel();
      const forked = afterFork.threads.find((t) => t.id === "thread-forked-from-long");
      expect(forked?.messages.map((m) => m.text)).toEqual(["continue from fork"]);
    });

    it("rejects thread.import when a message ID collides with an existing message older than MAX_THREAD_MESSAGES", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "tl-lazy-import-collision-"));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const dbPath = path.join(dir, "state.sqlite");
      const createdAt = now();
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      };

      const seed = await createOrchestrationSystem(undefined, { dbPath });
      await seed.run(
        seed.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-imp-proj"),
          projectId: asProjectId("proj-imp"),
          title: "Import Project",
          workspaceRoot: "/tmp/proj-imp",
          defaultModelSelection: modelSelection,
          createdAt,
        }),
      );
      await seed.run(
        seed.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-imp-existing"),
          threadId: ThreadId.make("thread-existing"),
          projectId: asProjectId("proj-imp"),
          title: "Existing",
          modelSelection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
      await seed.dispose();

      // Insert MAX_THREAD_MESSAGES + 5 messages so msg-oldest-1 sits outside the 2,000-message cap.
      const prep = await createProbedOrchestrationSystem(dbPath).boot();
      const totalMessages = MAX_THREAD_MESSAGES + 5;
      await prep.run(
        prep.sql.withTransaction(
          Effect.gen(function* () {
            for (let i = 1; i <= totalMessages; i += 1) {
              const id = i === 1 ? "msg-oldest-1" : `msg-bulk-${i}`;
              yield* prep.sql`INSERT INTO projection_thread_messages (message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at, event_sequence)
              VALUES (${id}, 'thread-existing', NULL, 'user', 'm', 0, ${createdAt}, ${createdAt}, ${i})`;
            }
          }),
        ),
      );
      await prep.dispose();

      const restarted = await createOrchestrationSystem(undefined, { dbPath });
      onTestFinished(() => restarted.dispose());
      await expect(
        restarted.run(
          restarted.engine.dispatch({
            type: "thread.import",
            commandId: CommandId.make("cmd-imp-collide"),
            threadId: ThreadId.make("thread-imported"),
            projectId: asProjectId("proj-imp"),
            title: "Imported",
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
            movedFrom: {
              environmentId: EnvironmentId.make("env-remote"),
              label: "Remote",
              threadId: ThreadId.make("thread-remote"),
              movedAt: createdAt,
            },
            messages: [
              {
                messageId: asMessageId("msg-oldest-1"),
                role: "user",
                text: "colliding message",
                turnId: null,
                attachments: [],
                createdAt,
              },
            ],
            activities: [],
            createdAt,
          }),
        ),
      ).rejects.toThrow("already another thread's here");
    });

    it("rejects thread.import when an incoming message ID collides with another thread's queued follow-up", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "tl-lazy-import-queued-"));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const dbPath = path.join(dir, "state.sqlite");
      const createdAt = now();
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      };

      const seed = await createOrchestrationSystem(undefined, { dbPath });
      await seed.run(
        seed.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-qimp-proj"),
          projectId: asProjectId("proj-qimp"),
          title: "Queued Import Project",
          workspaceRoot: "/tmp/proj-qimp",
          defaultModelSelection: modelSelection,
          createdAt,
        }),
      );
      await seed.run(
        seed.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-qimp-existing"),
          threadId: ThreadId.make("thread-queued-owner"),
          projectId: asProjectId("proj-qimp"),
          title: "Queued Owner",
          modelSelection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
      await seed.run(
        seed.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-qimp-session"),
          threadId: ThreadId.make("thread-queued-owner"),
          session: {
            threadId: ThreadId.make("thread-queued-owner"),
            status: "running",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: asTurnId("turn-active-1"),
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );
      await seed.run(
        seed.engine.dispatch({
          type: "thread.follow-up.submit",
          commandId: CommandId.make("cmd-qimp-submit"),
          threadId: ThreadId.make("thread-queued-owner"),
          turnId: asTurnId("turn-active-1"),
          message: {
            messageId: asMessageId("msg-queued-only-1"),
            role: "user",
            text: "queued follow-up not yet in projection_thread_messages",
            attachments: [],
          },
          delivery: "queue",
          participantId: null,
          createdAt,
        }),
      );
      await seed.dispose();

      // Restart and verify thread.import refuses the queued message ID even though
      // projection_thread_messages does not contain it yet.
      const restarted = await createOrchestrationSystem(undefined, { dbPath });
      onTestFinished(() => restarted.dispose());
      await expect(
        restarted.run(
          restarted.engine.dispatch({
            type: "thread.import",
            commandId: CommandId.make("cmd-qimp-collide"),
            threadId: ThreadId.make("thread-imported-queued"),
            projectId: asProjectId("proj-qimp"),
            title: "Imported",
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
            movedFrom: {
              environmentId: EnvironmentId.make("env-remote"),
              label: "Remote",
              threadId: ThreadId.make("thread-remote-q"),
              movedAt: createdAt,
            },
            messages: [
              {
                messageId: asMessageId("msg-queued-only-1"),
                role: "user",
                text: "collides with queued follow-up",
                turnId: null,
                attachments: [],
                createdAt,
              },
            ],
            activities: [],
            createdAt,
          }),
        ),
      ).rejects.toThrow("already another thread's here");
    });

    it("hydrates only same-checkout neighbors with open plans or live command runs during thread.move.start", async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "tl-lazy-move-"));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const dbPath = path.join(dir, "state.sqlite");
      const createdAt = now();
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      };
      const sharedWorktree = "/tmp/shared-move-checkout";

      const seed = await createOrchestrationSystem(undefined, { dbPath });
      await seed.run(
        seed.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-mv-proj"),
          projectId: asProjectId("proj-mv"),
          title: "Move Project",
          workspaceRoot: "/tmp/proj-mv",
          defaultModelSelection: modelSelection,
          createdAt,
        }),
      );
      for (const id of [
        "thread-moving",
        "thread-idle",
        "thread-settled-cmd",
        "thread-open-plan",
        "thread-live-cmd",
      ]) {
        await seed.run(
          seed.engine.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`cmd-create-${id}`),
            threadId: ThreadId.make(id),
            projectId: asProjectId("proj-mv"),
            title: id,
            modelSelection,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            runtimeMode: "approval-required",
            branch: null,
            worktreePath: sharedWorktree,
            createdAt,
          }),
        );
      }
      await seed.dispose();

      // Seed messages on idle + settled-cmd, settled run on settled-cmd, open plan on open-plan.
      const makeCommandRunJson = (runId: string, command: string, status: "finished" | "running") =>
        JSON.stringify({
          runId,
          terminalId: "term-1",
          mode: "run",
          dialect: "posix",
          command,
          source: { kind: "message", messageId: "msg-src-1" },
          turnId: "turn-1",
          participantId: null,
          cwd: sharedWorktree,
          autoSend: false,
          status,
          startedAt: createdAt,
          finishedAt: status === "finished" ? createdAt : null,
          exitCode: status === "finished" ? 0 : null,
          error: null,
          hasOutput: false,
          heldReason: null,
          outputSentAt: null,
          outputMessageId: null,
          createdAt,
          updatedAt: createdAt,
        });
      const prep = await createProbedOrchestrationSystem(dbPath).boot();
      await prep.run(
        Effect.gen(function* () {
          yield* prep.sql`INSERT INTO projection_thread_messages (message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at, event_sequence)
          VALUES ('msg-idle-1', 'thread-idle', NULL, 'assistant', 'idle history', 0, ${createdAt}, ${createdAt}, 1)`;
          yield* prep.sql`INSERT INTO projection_thread_messages (message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at, event_sequence)
          VALUES ('msg-settled-1', 'thread-settled-cmd', NULL, 'assistant', 'settled history', 0, ${createdAt}, ${createdAt}, 1)`;
          const finishedRun = makeCommandRunJson("run-done", "echo ok", "finished");
          yield* prep.sql`INSERT INTO projection_thread_command_runs (run_id, thread_id, run_json, event_sequence)
          VALUES ('run-done', 'thread-settled-cmd', ${finishedRun}, 1)`;
          yield* prep.sql`INSERT INTO projection_thread_proposed_plans (plan_id, thread_id, turn_id, plan_markdown, implemented_at, implementation_thread_id, dismissed_at, created_at, updated_at)
          VALUES ('plan-neighbor-open', 'thread-open-plan', NULL, '# Waiting plan', NULL, NULL, NULL, ${createdAt}, ${createdAt})`;
        }),
      );
      await prep.dispose();

      // Restart with SQL probe and dispatch thread.move.start:
      // - must refuse because thread-open-plan holds a waiting plan in the shared checkout
      // - must NOT hydrate thread-idle or thread-settled-cmd
      const probed = createProbedOrchestrationSystem(dbPath);
      const restarted = await probed.boot();
      onTestFinished(() => restarted.dispose());
      probed.clearQueries();

      await expect(
        restarted.run(
          restarted.engine.dispatch({
            type: "thread.move.start",
            commandId: CommandId.make("cmd-move-start-1"),
            threadId: ThreadId.make("thread-moving"),
            transferId: ThreadMoveId.make("transfer-1"),
            target: {
              environmentId: EnvironmentId.make("env-target"),
              label: "Target Mac",
            },
            agent: modelSelection,
            createdAt,
          }),
        ),
      ).rejects.toThrow(/same folder/i);

      const messageQueries = probed.queries.filter(({ sql }) =>
        sql.includes("projection_thread_messages"),
      );
      const hydratedMessageThreadIds = messageQueries.flatMap(({ params }) =>
        params.filter((value): value is string => typeof value === "string"),
      );
      expect(hydratedMessageThreadIds).toContain("thread-moving");
      expect(hydratedMessageThreadIds).toContain("thread-open-plan");
      expect(hydratedMessageThreadIds).not.toContain("thread-idle");
      expect(hydratedMessageThreadIds).not.toContain("thread-settled-cmd");

      // Dismiss the open plan and add a live running command run on thread-live-cmd,
      // then restart and verify live command runs also hydrate and block thread.move.start.
      await restarted.run(
        Effect.gen(function* () {
          yield* restarted.sql`UPDATE projection_thread_proposed_plans SET dismissed_at = ${createdAt} WHERE plan_id = 'plan-neighbor-open'`;
          const liveRun = makeCommandRunJson("run-live", "sleep 60", "running");
          yield* restarted.sql`INSERT INTO projection_thread_command_runs (run_id, thread_id, run_json, event_sequence)
          VALUES ('run-live', 'thread-live-cmd', ${liveRun}, 2)`;
        }),
      );
      await restarted.dispose();

      const probed2 = createProbedOrchestrationSystem(dbPath);
      const restarted2 = await probed2.boot();
      onTestFinished(() => restarted2.dispose());
      probed2.clearQueries();

      await expect(
        restarted2.run(
          restarted2.engine.dispatch({
            type: "thread.move.start",
            commandId: CommandId.make("cmd-move-start-2"),
            threadId: ThreadId.make("thread-moving"),
            transferId: ThreadMoveId.make("transfer-2"),
            target: {
              environmentId: EnvironmentId.make("env-target"),
              label: "Target Mac",
            },
            agent: modelSelection,
            createdAt,
          }),
        ),
      ).rejects.toThrow(/same folder/i);

      const hydrated2 = probed2.queries
        .filter(({ sql }) => sql.includes("projection_thread_messages"))
        .flatMap(({ params }) =>
          params.filter((value): value is string => typeof value === "string"),
        );
      expect(hydrated2).toContain("thread-live-cmd");
      expect(hydrated2).not.toContain("thread-idle");
      expect(hydrated2).not.toContain("thread-settled-cmd");
    });

    /** Commands that are usually shell-only, with the field that makes each one read messages. */
    const readsMessages: ReadonlyArray<
      readonly [field: string, command: (createdAt: string) => OrchestrationCommand]
    > = [
      [
        "a session names turnStartedBy",
        (createdAt) => ({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-ls-session-named"),
          threadId: ThreadId.make("thread-ls"),
          turnStartedBy: { messageId: asMessageId("msg-ls-1"), turnId: asTurnId("turn-ls-1") },
          session: {
            threadId: ThreadId.make("thread-ls"),
            status: "running",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: asTurnId("turn-ls-1"),
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      ],
      [
        "a session changes accounts",
        (createdAt) => ({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-ls-session-moved"),
          threadId: ThreadId.make("thread-ls"),
          session: {
            threadId: ThreadId.make("thread-ls"),
            status: "ready",
            providerName: "claudeAgent",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      ],
      [
        "a saved pick names sentWith",
        () => ({
          type: "thread.meta.update",
          commandId: CommandId.make("cmd-ls-saved-pick"),
          threadId: ThreadId.make("thread-ls"),
          sentWith: asMessageId("msg-ls-1"),
        }),
      ],
    ];

    it.each(readsMessages)("hydrates messages only when %s", async (_field, command) => {
      const dir = mkdtempSync(path.join(tmpdir(), "tl-lazy-session-"));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const dbPath = path.join(dir, "state.sqlite");
      const createdAt = now();
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      };

      const seed = await createOrchestrationSystem(undefined, { dbPath });
      await seed.run(
        seed.engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-ls-proj"),
          projectId: asProjectId("proj-ls"),
          title: "Lazy Session Project",
          workspaceRoot: "/tmp/proj-ls",
          defaultModelSelection: modelSelection,
          createdAt,
        }),
      );
      await seed.run(
        seed.engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-ls-thread"),
          threadId: ThreadId.make("thread-ls"),
          projectId: asProjectId("proj-ls"),
          title: "Lazy Session Thread",
          modelSelection,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        }),
      );
      await seed.run(
        seed.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-ls-turn"),
          threadId: ThreadId.make("thread-ls"),
          message: {
            messageId: asMessageId("msg-ls-1"),
            role: "user",
            text: "hello",
            attachments: [],
          },
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode: "approval-required",
          createdAt,
        }),
      );
      await seed.dispose();

      const probed = createProbedOrchestrationSystem(dbPath);
      const restarted = await probed.boot();
      onTestFinished(() => restarted.dispose());
      probed.clearQueries();

      await restarted.run(
        restarted.engine.dispatch({
          type: "thread.sent-model.record",
          commandId: CommandId.make("cmd-ls-sent-model"),
          threadId: ThreadId.make("thread-ls"),
          agentKey: "primary",
          modelSelection,
          createdAt,
        }),
      );
      await restarted.run(
        restarted.engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make("cmd-ls-session-ready"),
          threadId: ThreadId.make("thread-ls"),
          session: {
            threadId: ThreadId.make("thread-ls"),
            status: "ready",
            providerName: "codex",
            providerInstanceId: ProviderInstanceId.make("codex"),
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError: null,
            updatedAt: createdAt,
          },
          createdAt,
        }),
      );

      const detailHydrationReads = (
        queries: ReadonlyArray<{ readonly sql: string; readonly params: ReadonlyArray<unknown> }>,
      ) =>
        queries.filter(
          ({ sql }) =>
            /^\s*(?:WITH\b[\s\S]*?)?SELECT\b/i.test(sql) &&
            (sql.includes("projection_thread_pages") ||
              sql.includes("projection_thread_command_requests") ||
              sql.includes("projection_thread_command_runs") ||
              (sql.includes("projection_thread_messages") &&
                (sql.includes("ORDER BY event_sequence DESC") || sql.includes("ROW_NUMBER()")))),
        );

      expect(detailHydrationReads(probed.queries)).toEqual([]);

      await restarted.run(restarted.engine.dispatch(command(createdAt)));

      expect(
        detailHydrationReads(probed.queries).some(({ sql }) =>
          sql.includes("projection_thread_messages"),
        ),
      ).toBe(true);
    });
  });
});
