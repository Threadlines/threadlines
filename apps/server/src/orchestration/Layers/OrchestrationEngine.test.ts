import {
  CheckpointRef,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ProjectId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  ProviderInstanceId,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
} from "@threadlines/contracts";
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
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";

import { PersistenceSqlError } from "../../persistence/Errors.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import {
  OrchestrationEventStore,
  type OrchestrationEventStoreShape,
} from "../../persistence/Services/OrchestrationEventStore.ts";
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
import { ServerConfig } from "../../config.ts";

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const asCheckpointRef = (value: string): CheckpointRef => CheckpointRef.make(value);

async function createOrchestrationSystem() {
  const ServerConfigLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-orchestration-engine-test-",
  });
  const orchestrationLayer = Layer.mergeAll(
    OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
    ),
    OrchestrationProjectionSnapshotQueryLive,
  ).pipe(
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(RepositoryIdentityResolverLive),
    Layer.provide(SqlitePersistenceMemory),
    Layer.provideMerge(ServerConfigLayer),
    Layer.provideMerge(NodeServices.layer),
  );
  const runtime = ManagedRuntime.make(orchestrationLayer);
  const engine = await runtime.runPromise(Effect.service(OrchestrationEngineService));
  const snapshotQuery = await runtime.runPromise(Effect.service(ProjectionSnapshotQuery));
  return {
    engine,
    readModel: () => runtime.runPromise(snapshotQuery.getSnapshot()),
    readCommandModel: () => runtime.runPromise(snapshotQuery.getCommandReadModel()),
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
          getFirstActiveThreadIdByProjectId: () => Effect.succeed(Option.none()),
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
    { action: "archive", target: "other" },
    { action: "unarchive", target: "other" },
    { action: "delete", target: "self" },
    { action: "delete", target: "other" },
    { action: "delete", target: "idle cleanup" },
    { action: "archive", target: "visited peer" },
    { action: "delete", target: "archive and restore before cleanup" },
    { action: "archive", target: "pin and unpin before cleanup" },
    { action: "delete", target: "archived" },
    { action: "delete", target: "self after revert" },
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
      const revert = target === "self after revert" || providerTurn;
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
        if (target === "pin and unpin before cleanup") {
          await send({ type: "thread.pin", commandId: nextId(), threadId: targetThreadId });
          await send({ type: "thread.unpin", commandId: nextId(), threadId: targetThreadId });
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
});
