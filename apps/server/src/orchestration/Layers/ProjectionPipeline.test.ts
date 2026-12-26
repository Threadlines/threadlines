import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import * as Schema from "effect/Schema";
import { ProjectionSideTurnsJson } from "../../persistence/Services/ProjectionThreads.ts";
import {
  AgentPageId,
  AgentPageVersionId,
  CheckpointRef,
  ChildRequestBatchId,
  ChildRequestId,
  CommandId,
  CorrelationId,
  EventId,
  MessageId,
  OutsideAgentConnectionId,
  ProjectId,
  SecretRequestId,
  SettingsChangeRequestId,
  ThreadId,
  SideTurnId,
  ThreadParticipantId,
  TurnId,
  ProviderInstanceId,
  EnvironmentId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type PeerMessageProposal,
  ThreadMoveBatchId,
  ThreadMoveRequestId,
  type OrchestrationThread,
  type OrchestrationWorkflowRunPatch,
} from "@threadlines/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ATTACHMENT_ONLY_PROVIDER_PROMPT } from "@threadlines/shared/fileAttachments";
import { PEER_MESSAGE_RECEIPTS_KEPT } from "@threadlines/shared/peerMessageState";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import {
  makeSqlitePersistenceLive,
  SqlitePersistenceMemory,
} from "../../persistence/Layers/Sqlite.ts";
import { OrchestrationEventStore } from "../../persistence/Services/OrchestrationEventStore.ts";
import { ProjectionThreadMessageRepository } from "../../persistence/Services/ProjectionThreadMessages.ts";
import { RepositoryIdentityResolverLive } from "../../project/Layers/RepositoryIdentityResolver.ts";
import { OrchestrationEngineLive } from "./OrchestrationEngine.ts";
import {
  ORCHESTRATION_PROJECTOR_NAMES,
  OrchestrationProjectionPipelineLive,
} from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { createEmptyReadModel, projectEvent } from "../projector.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
import { OrchestrationProjectionPipeline } from "../Services/ProjectionPipeline.ts";
import { ServerConfig } from "../../config.ts";

const makeProjectionPipelinePrefixedTestLayer = (prefix: string) =>
  OrchestrationProjectionPipelineLive.pipe(
    Layer.provideMerge(OrchestrationEventStoreLive),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(NodeServices.layer),
  );

const exists = (filePath: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const fileInfo = yield* Effect.result(fileSystem.stat(filePath));
    return fileInfo._tag === "Success";
  });

const BaseTestLayer = makeProjectionPipelinePrefixedTestLayer("t3-projection-pipeline-test-");

it.layer(BaseTestLayer)("OrchestrationProjectionPipeline", (it) => {
  it.effect("bootstraps all projection states and writes projection rows", () =>
    Effect.gen(function* () {
      const projectionPipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-01-01T00:00:00.000Z";

      yield* eventStore.append({
        type: "project.created",
        eventId: EventId.make("evt-1"),
        aggregateKind: "project",
        aggregateId: ProjectId.make("project-1"),
        occurredAt: now,
        commandId: CommandId.make("cmd-1"),
        causationEventId: null,
        correlationId: CommandId.make("cmd-1"),
        metadata: {},
        payload: {
          projectId: ProjectId.make("project-1"),
          title: "Project 1",
          workspaceRoot: "/tmp/project-1",
          defaultModelSelection: null,
          scripts: [],
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* eventStore.append({
        type: "thread.created",
        eventId: EventId.make("evt-2"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-1"),
        occurredAt: now,
        commandId: CommandId.make("cmd-2"),
        causationEventId: null,
        correlationId: CommandId.make("cmd-2"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-1"),
          projectId: ProjectId.make("project-1"),
          title: "Thread 1",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* eventStore.append({
        type: "thread.message-sent",
        eventId: EventId.make("evt-3"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-1"),
        occurredAt: now,
        commandId: CommandId.make("cmd-3"),
        causationEventId: null,
        correlationId: CommandId.make("cmd-3"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-1"),
          messageId: MessageId.make("message-1"),
          role: "assistant",
          text: "hello",
          turnId: null,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* projectionPipeline.bootstrap;

      const projectRows = yield* sql<{
        readonly projectId: string;
        readonly title: string;
        readonly scriptsJson: string;
      }>`
        SELECT
          project_id AS "projectId",
          title,
          scripts_json AS "scriptsJson"
        FROM projection_projects
      `;
      assert.deepEqual(projectRows, [
        { projectId: "project-1", title: "Project 1", scriptsJson: "[]" },
      ]);

      const messageRows = yield* sql<{
        readonly messageId: string;
        readonly text: string;
      }>`
        SELECT
          message_id AS "messageId",
          text
        FROM projection_thread_messages
      `;
      assert.deepEqual(messageRows, [{ messageId: "message-1", text: "hello" }]);

      const stateRows = yield* sql<{
        readonly projector: string;
        readonly lastAppliedSequence: number;
      }>`
        SELECT
          projector,
          last_applied_sequence AS "lastAppliedSequence"
        FROM projection_state
        ORDER BY projector ASC
      `;
      assert.equal(stateRows.length, Object.keys(ORCHESTRATION_PROJECTOR_NAMES).length);
      for (const row of stateRows) {
        assert.equal(row.lastAppliedSequence, 3);
      }
    }),
  );
});

it.layer(Layer.fresh(makeProjectionPipelinePrefixedTestLayer("t3-projection-attachments-safe-")))(
  "OrchestrationProjectionPipeline",
  (it) => {
    it.effect("preserves mixed image attachment metadata as-is", () =>
      Effect.gen(function* () {
        const projectionPipeline = yield* OrchestrationProjectionPipeline;
        const eventStore = yield* OrchestrationEventStore;
        const sql = yield* SqlClient.SqlClient;
        const now = "2026-01-01T00:00:00.000Z";

        yield* eventStore.append({
          type: "thread.message-sent",
          eventId: EventId.make("evt-attachments-safe"),
          aggregateKind: "thread",
          aggregateId: ThreadId.make("thread-attachments-safe"),
          occurredAt: now,
          commandId: CommandId.make("cmd-attachments-safe"),
          causationEventId: null,
          correlationId: CommandId.make("cmd-attachments-safe"),
          metadata: {},
          payload: {
            threadId: ThreadId.make("thread-attachments-safe"),
            messageId: MessageId.make("message-attachments-safe"),
            role: "user",
            text: "Inspect this",
            attachments: [
              {
                type: "image",
                id: "thread-attachments-safe-att-1",
                name: "untrusted.exe",
                mimeType: "image/x-unknown",
                sizeBytes: 5,
              },
              {
                type: "image",
                id: "thread-attachments-safe-att-2",
                name: "not-image.png",
                mimeType: "image/png",
                sizeBytes: 5,
              },
            ],
            turnId: null,
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });

        yield* projectionPipeline.bootstrap;

        const rows = yield* sql<{
          readonly attachmentsJson: string | null;
        }>`
            SELECT
              attachments_json AS "attachmentsJson"
            FROM projection_thread_messages
            WHERE message_id = 'message-attachments-safe'
          `;
        assert.equal(rows.length, 1);
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        assert.deepEqual(JSON.parse(rows[0]?.attachmentsJson ?? "null"), [
          {
            type: "image",
            id: "thread-attachments-safe-att-1",
            name: "untrusted.exe",
            mimeType: "image/x-unknown",
            sizeBytes: 5,
          },
          {
            type: "image",
            id: "thread-attachments-safe-att-2",
            name: "not-image.png",
            mimeType: "image/png",
            sizeBytes: 5,
          },
        ]);
      }),
    );
  },
);

it.layer(BaseTestLayer)("OrchestrationProjectionPipeline", (it) => {
  it.effect(
    "passes explicit empty attachment arrays through the projection pipeline to clear attachments",
    () =>
      Effect.gen(function* () {
        const projectionPipeline = yield* OrchestrationProjectionPipeline;
        const eventStore = yield* OrchestrationEventStore;
        const sql = yield* SqlClient.SqlClient;
        const now = "2026-01-01T00:00:00.000Z";
        const later = "2026-01-01T00:00:01.000Z";

        yield* eventStore.append({
          type: "project.created",
          eventId: EventId.make("evt-clear-attachments-1"),
          aggregateKind: "project",
          aggregateId: ProjectId.make("project-clear-attachments"),
          occurredAt: now,
          commandId: CommandId.make("cmd-clear-attachments-1"),
          causationEventId: null,
          correlationId: CommandId.make("cmd-clear-attachments-1"),
          metadata: {},
          payload: {
            projectId: ProjectId.make("project-clear-attachments"),
            title: "Project Clear Attachments",
            workspaceRoot: "/tmp/project-clear-attachments",
            defaultModelSelection: null,
            scripts: [],
            createdAt: now,
            updatedAt: now,
          },
        });

        yield* eventStore.append({
          type: "thread.created",
          eventId: EventId.make("evt-clear-attachments-2"),
          aggregateKind: "thread",
          aggregateId: ThreadId.make("thread-clear-attachments"),
          occurredAt: now,
          commandId: CommandId.make("cmd-clear-attachments-2"),
          causationEventId: null,
          correlationId: CommandId.make("cmd-clear-attachments-2"),
          metadata: {},
          payload: {
            threadId: ThreadId.make("thread-clear-attachments"),
            projectId: ProjectId.make("project-clear-attachments"),
            title: "Thread Clear Attachments",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
          },
        });

        yield* eventStore.append({
          type: "thread.message-sent",
          eventId: EventId.make("evt-clear-attachments-3"),
          aggregateKind: "thread",
          aggregateId: ThreadId.make("thread-clear-attachments"),
          occurredAt: now,
          commandId: CommandId.make("cmd-clear-attachments-3"),
          causationEventId: null,
          correlationId: CommandId.make("cmd-clear-attachments-3"),
          metadata: {},
          payload: {
            threadId: ThreadId.make("thread-clear-attachments"),
            messageId: MessageId.make("message-clear-attachments"),
            role: "user",
            text: "Has attachments",
            attachments: [
              {
                type: "image",
                id: "thread-clear-attachments-att-1",
                name: "clear.png",
                mimeType: "image/png",
                sizeBytes: 5,
              },
            ],
            turnId: null,
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });

        yield* eventStore.append({
          type: "thread.message-sent",
          eventId: EventId.make("evt-clear-attachments-4"),
          aggregateKind: "thread",
          aggregateId: ThreadId.make("thread-clear-attachments"),
          occurredAt: later,
          commandId: CommandId.make("cmd-clear-attachments-4"),
          causationEventId: null,
          correlationId: CommandId.make("cmd-clear-attachments-4"),
          metadata: {},
          payload: {
            threadId: ThreadId.make("thread-clear-attachments"),
            messageId: MessageId.make("message-clear-attachments"),
            role: "user",
            text: "",
            attachments: [],
            turnId: null,
            streaming: false,
            createdAt: now,
            updatedAt: later,
          },
        });

        yield* projectionPipeline.bootstrap;

        const rows = yield* sql<{
          readonly attachmentsJson: string | null;
        }>`
          SELECT
            attachments_json AS "attachmentsJson"
          FROM projection_thread_messages
          WHERE message_id = 'message-clear-attachments'
        `;
        assert.equal(rows.length, 1);
        // @effect-diagnostics-next-line preferSchemaOverJson:off
        assert.deepEqual(JSON.parse(rows[0]?.attachmentsJson ?? "null"), []);
      }),
  );
});

it.layer(
  Layer.fresh(makeProjectionPipelinePrefixedTestLayer("t3-projection-attachments-overwrite-")),
)("OrchestrationProjectionPipeline", (it) => {
  it.effect("overwrites stored attachment references when a message updates attachments", () =>
    Effect.gen(function* () {
      const projectionPipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-01-01T00:00:00.000Z";
      const later = "2026-01-01T00:00:01.000Z";

      yield* eventStore.append({
        type: "project.created",
        eventId: EventId.make("evt-overwrite-1"),
        aggregateKind: "project",
        aggregateId: ProjectId.make("project-overwrite"),
        occurredAt: now,
        commandId: CommandId.make("cmd-overwrite-1"),
        causationEventId: null,
        correlationId: CommandId.make("cmd-overwrite-1"),
        metadata: {},
        payload: {
          projectId: ProjectId.make("project-overwrite"),
          title: "Project Overwrite",
          workspaceRoot: "/tmp/project-overwrite",
          defaultModelSelection: null,
          scripts: [],
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* eventStore.append({
        type: "thread.created",
        eventId: EventId.make("evt-overwrite-2"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-overwrite"),
        occurredAt: now,
        commandId: CommandId.make("cmd-overwrite-2"),
        causationEventId: null,
        correlationId: CommandId.make("cmd-overwrite-2"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-overwrite"),
          projectId: ProjectId.make("project-overwrite"),
          title: "Thread Overwrite",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* eventStore.append({
        type: "thread.message-sent",
        eventId: EventId.make("evt-overwrite-3"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-overwrite"),
        occurredAt: now,
        commandId: CommandId.make("cmd-overwrite-3"),
        causationEventId: null,
        correlationId: CommandId.make("cmd-overwrite-3"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-overwrite"),
          messageId: MessageId.make("message-overwrite"),
          role: "user",
          text: "first image",
          attachments: [
            {
              type: "image",
              id: "thread-overwrite-att-1",
              name: "file.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
          turnId: null,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* eventStore.append({
        type: "thread.message-sent",
        eventId: EventId.make("evt-overwrite-4"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-overwrite"),
        occurredAt: later,
        commandId: CommandId.make("cmd-overwrite-4"),
        causationEventId: null,
        correlationId: CommandId.make("cmd-overwrite-4"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-overwrite"),
          messageId: MessageId.make("message-overwrite"),
          role: "user",
          text: "",
          attachments: [
            {
              type: "image",
              id: "thread-overwrite-att-2",
              name: "file.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
          turnId: null,
          streaming: false,
          createdAt: now,
          updatedAt: later,
        },
      });

      yield* projectionPipeline.bootstrap;

      const rows = yield* sql<{
        readonly attachmentsJson: string | null;
      }>`
              SELECT attachments_json AS "attachmentsJson"
              FROM projection_thread_messages
              WHERE message_id = 'message-overwrite'
            `;
      assert.equal(rows.length, 1);
      // @effect-diagnostics-next-line preferSchemaOverJson:off
      assert.deepEqual(JSON.parse(rows[0]?.attachmentsJson ?? "null"), [
        {
          type: "image",
          id: "thread-overwrite-att-2",
          name: "file.png",
          mimeType: "image/png",
          sizeBytes: 5,
        },
      ]);
    }),
  );
});

it.layer(
  Layer.fresh(makeProjectionPipelinePrefixedTestLayer("t3-projection-attachments-rollback-")),
)("OrchestrationProjectionPipeline", (it) => {
  it.effect("does not persist attachment files when projector transaction rolls back", () =>
    Effect.gen(function* () {
      const projectionPipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const path = yield* Path.Path;
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-01-01T00:00:00.000Z";

      const appendAndProject = (event: Parameters<typeof eventStore.append>[0]) =>
        eventStore
          .append(event)
          .pipe(Effect.flatMap((savedEvent) => projectionPipeline.projectEvent(savedEvent)));

      yield* appendAndProject({
        type: "project.created",
        eventId: EventId.make("evt-rollback-1"),
        aggregateKind: "project",
        aggregateId: ProjectId.make("project-rollback"),
        occurredAt: now,
        commandId: CommandId.make("cmd-rollback-1"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-rollback-1"),
        metadata: {},
        payload: {
          projectId: ProjectId.make("project-rollback"),
          title: "Project Rollback",
          workspaceRoot: "/tmp/project-rollback",
          defaultModelSelection: null,
          scripts: [],
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* appendAndProject({
        type: "thread.created",
        eventId: EventId.make("evt-rollback-2"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-rollback"),
        occurredAt: now,
        commandId: CommandId.make("cmd-rollback-2"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-rollback-2"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-rollback"),
          projectId: ProjectId.make("project-rollback"),
          title: "Thread Rollback",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* sql`
        CREATE TRIGGER fail_thread_messages_projection_state_update
        BEFORE UPDATE ON projection_state
        WHEN NEW.projector = 'projection.thread-messages'
        BEGIN
          SELECT RAISE(ABORT, 'forced-projection-state-failure');
        END;
      `;

      const result = yield* Effect.result(
        appendAndProject({
          type: "thread.message-sent",
          eventId: EventId.make("evt-rollback-3"),
          aggregateKind: "thread",
          aggregateId: ThreadId.make("thread-rollback"),
          occurredAt: now,
          commandId: CommandId.make("cmd-rollback-3"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-rollback-3"),
          metadata: {},
          payload: {
            threadId: ThreadId.make("thread-rollback"),
            messageId: MessageId.make("message-rollback"),
            role: "user",
            text: "Rollback me",
            attachments: [
              {
                type: "image",
                id: "thread-rollback-att-1",
                name: "rollback.png",
                mimeType: "image/png",
                sizeBytes: 5,
              },
            ],
            turnId: null,
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        }),
      );
      assert.equal(result._tag, "Failure");

      const rows = yield* sql<{
        readonly count: number;
      }>`
        SELECT COUNT(*) AS "count"
        FROM projection_thread_messages
        WHERE message_id = 'message-rollback'
      `;
      assert.equal(rows[0]?.count ?? 0, 0);

      const { attachmentsDir } = yield* ServerConfig;
      const attachmentPath = path.join(attachmentsDir, "thread-rollback-att-1.png");
      assert.isFalse(yield* exists(attachmentPath));
      yield* sql`DROP TRIGGER IF EXISTS fail_thread_messages_projection_state_update`;
    }),
  );
});

it.layer(
  Layer.fresh(makeProjectionPipelinePrefixedTestLayer("t3-projection-attachments-overwrite-")),
)("OrchestrationProjectionPipeline", (it) => {
  it.effect("removes unreferenced attachment files when a thread is reverted", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const projectionPipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const { attachmentsDir } = yield* ServerConfig;
      const now = "2026-01-01T00:00:00.000Z";
      const threadId = ThreadId.make("Thread Revert.Files");
      const clipName = "thread-revert-files-00000000-0000-4000-8000-000000000005.mp4";
      const clipPath = path.join(attachmentsDir, clipName);
      const keepAttachmentId = "thread-revert-files-00000000-0000-4000-8000-000000000001";
      const removeAttachmentId = "thread-revert-files-00000000-0000-4000-8000-000000000002";
      const keepFileAttachmentId = "thread-revert-files-00000000-0000-4000-8000-000000000004";
      const otherThreadAttachmentId =
        "thread-revert-files-extra-00000000-0000-4000-8000-000000000003";

      const appendAndProject = (event: Parameters<typeof eventStore.append>[0]) =>
        eventStore
          .append(event)
          .pipe(Effect.flatMap((savedEvent) => projectionPipeline.projectEvent(savedEvent)));

      yield* appendAndProject({
        type: "project.created",
        eventId: EventId.make("evt-revert-files-1"),
        aggregateKind: "project",
        aggregateId: ProjectId.make("project-revert-files"),
        occurredAt: now,
        commandId: CommandId.make("cmd-revert-files-1"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-revert-files-1"),
        metadata: {},
        payload: {
          projectId: ProjectId.make("project-revert-files"),
          title: "Project Revert Files",
          workspaceRoot: "/tmp/project-revert-files",
          defaultModelSelection: null,
          scripts: [],
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* appendAndProject({
        type: "thread.created",
        eventId: EventId.make("evt-revert-files-2"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-revert-files-2"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-revert-files-2"),
        metadata: {},
        payload: {
          threadId,
          projectId: ProjectId.make("project-revert-files"),
          title: "Thread Revert Files",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* appendAndProject({
        type: "thread.turn-diff-completed",
        eventId: EventId.make("evt-revert-files-3"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-revert-files-3"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-revert-files-3"),
        metadata: {},
        payload: {
          threadId,
          turnId: TurnId.make("turn-keep"),
          checkpointTurnCount: 1,
          checkpointRef: CheckpointRef.make(
            "refs/threadlines/checkpoints/thread-revert-files/turn/1",
          ),
          status: "ready",
          files: [],
          assistantMessageId: MessageId.make("message-keep"),
          completedAt: now,
        },
      });

      yield* appendAndProject({
        type: "thread.message-sent",
        eventId: EventId.make("evt-revert-files-4"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-revert-files-4"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-revert-files-4"),
        metadata: {},
        payload: {
          threadId,
          messageId: MessageId.make("message-keep"),
          role: "assistant",
          text: "Keep ![Demo](/attachments/" + clipName + ")",
          attachments: [
            {
              type: "image",
              id: keepAttachmentId,
              name: "keep.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
            {
              type: "file",
              kind: "other",
              id: keepFileAttachmentId,
              name: "keep.docx",
              mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
              sizeBytes: 4,
            },
          ],
          turnId: TurnId.make("turn-keep"),
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* appendAndProject({
        type: "thread.turn-diff-completed",
        eventId: EventId.make("evt-revert-files-5"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-revert-files-5"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-revert-files-5"),
        metadata: {},
        payload: {
          threadId,
          turnId: TurnId.make("turn-remove"),
          checkpointTurnCount: 2,
          checkpointRef: CheckpointRef.make(
            "refs/threadlines/checkpoints/thread-revert-files/turn/2",
          ),
          status: "ready",
          files: [],
          assistantMessageId: MessageId.make("message-remove"),
          completedAt: now,
        },
      });

      yield* appendAndProject({
        type: "thread.message-sent",
        eventId: EventId.make("evt-revert-files-6"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-revert-files-6"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-revert-files-6"),
        metadata: {},
        payload: {
          threadId,
          messageId: MessageId.make("message-remove"),
          role: "assistant",
          text: "Remove",
          attachments: [
            {
              type: "image",
              id: removeAttachmentId,
              name: "remove.png",
              mimeType: "image/png",
              sizeBytes: 5,
            },
          ],
          turnId: TurnId.make("turn-remove"),
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });

      const keepPath = path.join(attachmentsDir, `${keepAttachmentId}.png`);
      const keepFilePath = path.join(attachmentsDir, `${keepFileAttachmentId}.docx`);
      const removePath = path.join(attachmentsDir, `${removeAttachmentId}.png`);
      yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(keepPath, "keep");
      yield* fileSystem.writeFileString(clipPath, "video");
      yield* fileSystem.writeFileString(keepFilePath, "keep");
      yield* fileSystem.writeFileString(removePath, "remove");
      const otherThreadPath = path.join(attachmentsDir, `${otherThreadAttachmentId}.png`);
      yield* fileSystem.writeFileString(otherThreadPath, "other");
      assert.isTrue(yield* exists(keepPath));
      assert.isTrue(yield* exists(removePath));
      assert.isTrue(yield* exists(otherThreadPath));

      yield* appendAndProject({
        type: "thread.reverted",
        eventId: EventId.make("evt-revert-files-7"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: now,
        commandId: CommandId.make("cmd-revert-files-7"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-revert-files-7"),
        metadata: {},
        payload: {
          threadId,
          turnCount: 1,
        },
      });

      assert.isTrue(yield* exists(keepPath));
      // A file attached to a kept turn keeps its bytes too.
      assert.isTrue(yield* exists(clipPath));
      assert.isTrue(yield* exists(keepFilePath));
      assert.isFalse(yield* exists(removePath));
      assert.isTrue(yield* exists(otherThreadPath));
    }),
  );

  it.effect("deletes a removed picture's file, unless another message still shows it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const projectionPipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const messages = yield* ProjectionThreadMessageRepository;
      const { attachmentsDir } = yield* ServerConfig;
      const now = "2026-01-01T00:00:00.000Z";
      const threadId = ThreadId.make("Thread Removed.Pictures");
      const pictureId = (n: number) =>
        `thread-removed-pictures-00000000-0000-4000-8000-00000000000${n}`;
      const only = pictureId(1);
      const shared = pictureId(2);
      const fileOf = (id: string) => path.join(attachmentsDir, `${id}.png`);
      let count = 0;
      const event = <Type extends string, Payload>(type: Type, payload: Payload) => {
        const id = `removed-pictures-${++count}`;
        return {
          type,
          eventId: EventId.make(`evt-${id}`),
          aggregateKind: "thread" as const,
          aggregateId: threadId,
          occurredAt: now,
          commandId: CommandId.make(`cmd-${id}`),
          causationEventId: null,
          correlationId: CorrelationId.make(`cmd-${id}`),
          metadata: {},
          payload,
        };
      };
      const appendAndProject = (next: Parameters<typeof eventStore.append>[0]) =>
        eventStore
          .append(next)
          .pipe(Effect.flatMap((savedEvent) => projectionPipeline.projectEvent(savedEvent)));
      const send = (messageId: MessageId, ids: ReadonlyArray<string>) =>
        appendAndProject(
          event("thread.message-sent", {
            threadId,
            messageId,
            role: "user" as const,
            text: ATTACHMENT_ONLY_PROVIDER_PROMPT,
            attachments: ids.map((id) => ({
              type: "image" as const,
              id,
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 4,
            })),
            turnId: null,
            streaming: false,
            createdAt: now,
            updatedAt: now,
          }),
        );
      const remove = (messageId: MessageId, attachmentId: string) =>
        appendAndProject(
          event("thread.message-picture-removed", { threadId, messageId, attachmentId, at: now }),
        );

      const first = MessageId.make("message-pictures-first");
      const second = MessageId.make("message-pictures-second");
      yield* send(first, [only, shared]);
      yield* send(second, [shared]);
      yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(fileOf(only), "only");
      yield* fileSystem.writeFileString(fileOf(shared), "both");

      yield* remove(first, only);
      assert.isFalse(yield* exists(fileOf(only)));
      yield* remove(first, shared);
      assert.isTrue(yield* exists(fileOf(shared)));

      const row = Option.getOrThrow(yield* messages.getByMessageId({ messageId: first }));
      // Saved as none, not left out, which would bring the pictures back on a reload.
      assert.deepEqual(row.attachments, []);
      assert.equal(row.removedPictures, 2);
      assert.equal(row.text, "");
    }),
  );
});

it.layer(Layer.fresh(makeProjectionPipelinePrefixedTestLayer("t3-projection-attachments-revert-")))(
  "OrchestrationProjectionPipeline",
  (it) => {
    it.effect("removes thread attachment directory when thread is deleted", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const projectionPipeline = yield* OrchestrationProjectionPipeline;
        const eventStore = yield* OrchestrationEventStore;
        const { attachmentsDir } = yield* ServerConfig;
        const now = "2026-01-01T00:00:00.000Z";
        const threadId = ThreadId.make("Thread Delete.Files");
        const attachmentId = "thread-delete-files-00000000-0000-4000-8000-000000000001";
        const otherThreadAttachmentId =
          "thread-delete-files-extra-00000000-0000-4000-8000-000000000002";

        const appendAndProject = (event: Parameters<typeof eventStore.append>[0]) =>
          eventStore
            .append(event)
            .pipe(Effect.flatMap((savedEvent) => projectionPipeline.projectEvent(savedEvent)));

        yield* appendAndProject({
          type: "project.created",
          eventId: EventId.make("evt-delete-files-1"),
          aggregateKind: "project",
          aggregateId: ProjectId.make("project-delete-files"),
          occurredAt: now,
          commandId: CommandId.make("cmd-delete-files-1"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-delete-files-1"),
          metadata: {},
          payload: {
            projectId: ProjectId.make("project-delete-files"),
            title: "Project Delete Files",
            workspaceRoot: "/tmp/project-delete-files",
            defaultModelSelection: null,
            scripts: [],
            createdAt: now,
            updatedAt: now,
          },
        });

        yield* appendAndProject({
          type: "thread.created",
          eventId: EventId.make("evt-delete-files-2"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: now,
          commandId: CommandId.make("cmd-delete-files-2"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-delete-files-2"),
          metadata: {},
          payload: {
            threadId,
            projectId: ProjectId.make("project-delete-files"),
            title: "Thread Delete Files",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: now,
            updatedAt: now,
          },
        });

        yield* appendAndProject({
          type: "thread.message-sent",
          eventId: EventId.make("evt-delete-files-3"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: now,
          commandId: CommandId.make("cmd-delete-files-3"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-delete-files-3"),
          metadata: {},
          payload: {
            threadId,
            messageId: MessageId.make("message-delete-files"),
            role: "user",
            text: "Delete",
            attachments: [
              {
                type: "image",
                id: attachmentId,
                name: "delete.png",
                mimeType: "image/png",
                sizeBytes: 5,
              },
            ],
            turnId: null,
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });

        const threadAttachmentPath = path.join(attachmentsDir, `${attachmentId}.png`);
        const otherThreadAttachmentPath = path.join(
          attachmentsDir,
          `${otherThreadAttachmentId}.png`,
        );
        yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
        yield* fileSystem.writeFileString(threadAttachmentPath, "delete");
        yield* fileSystem.writeFileString(otherThreadAttachmentPath, "other-thread");
        assert.isTrue(yield* exists(threadAttachmentPath));
        assert.isTrue(yield* exists(otherThreadAttachmentPath));

        yield* appendAndProject({
          type: "thread.deleted",
          eventId: EventId.make("evt-delete-files-4"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: now,
          commandId: CommandId.make("cmd-delete-files-4"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-delete-files-4"),
          metadata: {},
          payload: {
            threadId,
            deletedAt: now,
          },
        });

        assert.isFalse(yield* exists(threadAttachmentPath));
        assert.isTrue(yield* exists(otherThreadAttachmentPath));
      }),
    );
  },
);

it.layer(Layer.fresh(makeProjectionPipelinePrefixedTestLayer("t3-projection-attachments-delete-")))(
  "OrchestrationProjectionPipeline",
  (it) => {
    it.effect("ignores unsafe thread ids for attachment cleanup paths", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const projectionPipeline = yield* OrchestrationProjectionPipeline;
        const eventStore = yield* OrchestrationEventStore;
        const now = "2026-01-01T00:00:00.000Z";
        const { attachmentsDir: attachmentsRootDir, stateDir } = yield* ServerConfig;
        const attachmentsSentinelPath = path.join(attachmentsRootDir, "sentinel.txt");
        const stateDirSentinelPath = path.join(stateDir, "state-sentinel.txt");
        yield* fileSystem.makeDirectory(attachmentsRootDir, { recursive: true });
        yield* fileSystem.writeFileString(attachmentsSentinelPath, "keep-attachments-root");
        yield* fileSystem.writeFileString(stateDirSentinelPath, "keep-state-dir");

        yield* eventStore.append({
          type: "thread.deleted",
          eventId: EventId.make("evt-unsafe-thread-delete"),
          aggregateKind: "thread",
          aggregateId: ThreadId.make(".."),
          occurredAt: now,
          commandId: CommandId.make("cmd-unsafe-thread-delete"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-unsafe-thread-delete"),
          metadata: {},
          payload: {
            threadId: ThreadId.make(".."),
            deletedAt: now,
          },
        });

        yield* projectionPipeline.bootstrap;

        assert.isTrue(yield* exists(attachmentsRootDir));
        assert.isTrue(yield* exists(attachmentsSentinelPath));
        assert.isTrue(yield* exists(stateDirSentinelPath));
      }),
    );
  },
);

it.layer(BaseTestLayer)("OrchestrationProjectionPipeline", (it) => {
  it.effect("resumes from projector last_applied_sequence without replaying older events", () =>
    Effect.gen(function* () {
      const projectionPipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-01-01T00:00:00.000Z";

      yield* eventStore.append({
        type: "project.created",
        eventId: EventId.make("evt-a1"),
        aggregateKind: "project",
        aggregateId: ProjectId.make("project-a"),
        occurredAt: now,
        commandId: CommandId.make("cmd-a1"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-a1"),
        metadata: {},
        payload: {
          projectId: ProjectId.make("project-a"),
          title: "Project A",
          workspaceRoot: "/tmp/project-a",
          defaultModelSelection: null,
          scripts: [],
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* eventStore.append({
        type: "thread.created",
        eventId: EventId.make("evt-a2"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-a"),
        occurredAt: now,
        commandId: CommandId.make("cmd-a2"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-a2"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-a"),
          projectId: ProjectId.make("project-a"),
          title: "Thread A",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* eventStore.append({
        type: "thread.message-sent",
        eventId: EventId.make("evt-a3"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-a"),
        occurredAt: now,
        commandId: CommandId.make("cmd-a3"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-a3"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-a"),
          messageId: MessageId.make("message-a"),
          role: "assistant",
          text: "hello",
          turnId: null,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* projectionPipeline.bootstrap;

      yield* eventStore.append({
        type: "thread.message-sent",
        eventId: EventId.make("evt-a4"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-a"),
        occurredAt: now,
        commandId: CommandId.make("cmd-a4"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-a4"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-a"),
          messageId: MessageId.make("message-a"),
          role: "assistant",
          text: " world",
          turnId: null,
          streaming: true,
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* projectionPipeline.bootstrap;
      yield* projectionPipeline.bootstrap;

      const messageRows = yield* sql<{ readonly text: string }>`
        SELECT text FROM projection_thread_messages WHERE message_id = 'message-a'
      `;
      assert.deepEqual(messageRows, [{ text: "hello world" }]);

      const stateRows = yield* sql<{
        readonly projector: string;
        readonly lastAppliedSequence: number;
      }>`
        SELECT
          projector,
          last_applied_sequence AS "lastAppliedSequence"
        FROM projection_state
      `;
      const maxSequenceRows = yield* sql<{ readonly maxSequence: number }>`
        SELECT MAX(sequence) AS "maxSequence" FROM orchestration_events
      `;
      const maxSequence = maxSequenceRows[0]?.maxSequence ?? 0;
      for (const row of stateRows) {
        assert.equal(row.lastAppliedSequence, maxSequence);
      }
    }),
  );

  it.effect("keeps accumulated assistant text when completion payload text is empty", () =>
    Effect.gen(function* () {
      const projectionPipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-01-01T00:00:00.000Z";

      yield* eventStore.append({
        type: "project.created",
        eventId: EventId.make("evt-empty-1"),
        aggregateKind: "project",
        aggregateId: ProjectId.make("project-empty"),
        occurredAt: now,
        commandId: CommandId.make("cmd-empty-1"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-empty-1"),
        metadata: {},
        payload: {
          projectId: ProjectId.make("project-empty"),
          title: "Project Empty",
          workspaceRoot: "/tmp/project-empty",
          defaultModelSelection: null,
          scripts: [],
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* eventStore.append({
        type: "thread.created",
        eventId: EventId.make("evt-empty-2"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-empty"),
        occurredAt: now,
        commandId: CommandId.make("cmd-empty-2"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-empty-2"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-empty"),
          projectId: ProjectId.make("project-empty"),
          title: "Thread Empty",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* eventStore.append({
        type: "thread.message-sent",
        eventId: EventId.make("evt-empty-3"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-empty"),
        occurredAt: now,
        commandId: CommandId.make("cmd-empty-3"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-empty-3"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-empty"),
          messageId: MessageId.make("assistant-empty"),
          role: "assistant",
          text: "Hello",
          turnId: null,
          streaming: true,
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* eventStore.append({
        type: "thread.message-sent",
        eventId: EventId.make("evt-empty-4"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-empty"),
        occurredAt: now,
        commandId: CommandId.make("cmd-empty-4"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-empty-4"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-empty"),
          messageId: MessageId.make("assistant-empty"),
          role: "assistant",
          text: " world",
          turnId: null,
          streaming: true,
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* eventStore.append({
        type: "thread.message-sent",
        eventId: EventId.make("evt-empty-5"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-empty"),
        occurredAt: now,
        commandId: CommandId.make("cmd-empty-5"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-empty-5"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-empty"),
          messageId: MessageId.make("assistant-empty"),
          role: "assistant",
          text: "",
          turnId: null,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });

      yield* projectionPipeline.bootstrap;

      const messageRows = yield* sql<{ readonly text: string; readonly isStreaming: unknown }>`
        SELECT
          text,
          is_streaming AS "isStreaming"
        FROM projection_thread_messages
        WHERE message_id = 'assistant-empty'
      `;
      assert.equal(messageRows.length, 1);
      assert.equal(messageRows[0]?.text, "Hello world");
      assert.isFalse(Boolean(messageRows[0]?.isStreaming));
    }),
  );

  it.effect(
    "resolves turn-count conflicts when checkpoint completion rewrites provisional turns",
    () =>
      Effect.gen(function* () {
        const projectionPipeline = yield* OrchestrationProjectionPipeline;
        const eventStore = yield* OrchestrationEventStore;
        const sql = yield* SqlClient.SqlClient;
        const appendAndProject = (event: Parameters<typeof eventStore.append>[0]) =>
          eventStore
            .append(event)
            .pipe(Effect.flatMap((savedEvent) => projectionPipeline.projectEvent(savedEvent)));

        yield* appendAndProject({
          type: "project.created",
          eventId: EventId.make("evt-conflict-1"),
          aggregateKind: "project",
          aggregateId: ProjectId.make("project-conflict"),
          occurredAt: "2026-02-26T13:00:00.000Z",
          commandId: CommandId.make("cmd-conflict-1"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-conflict-1"),
          metadata: {},
          payload: {
            projectId: ProjectId.make("project-conflict"),
            title: "Project Conflict",
            workspaceRoot: "/tmp/project-conflict",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-02-26T13:00:00.000Z",
            updatedAt: "2026-02-26T13:00:00.000Z",
          },
        });

        yield* appendAndProject({
          type: "thread.created",
          eventId: EventId.make("evt-conflict-2"),
          aggregateKind: "thread",
          aggregateId: ThreadId.make("thread-conflict"),
          occurredAt: "2026-02-26T13:00:01.000Z",
          commandId: CommandId.make("cmd-conflict-2"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-conflict-2"),
          metadata: {},
          payload: {
            threadId: ThreadId.make("thread-conflict"),
            projectId: ProjectId.make("project-conflict"),
            title: "Thread Conflict",
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "gpt-5-codex",
            },
            runtimeMode: "full-access",
            branch: null,
            worktreePath: null,
            createdAt: "2026-02-26T13:00:01.000Z",
            updatedAt: "2026-02-26T13:00:01.000Z",
          },
        });

        yield* appendAndProject({
          type: "thread.turn-interrupt-requested",
          eventId: EventId.make("evt-conflict-3"),
          aggregateKind: "thread",
          aggregateId: ThreadId.make("thread-conflict"),
          occurredAt: "2026-02-26T13:00:02.000Z",
          commandId: CommandId.make("cmd-conflict-3"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-conflict-3"),
          metadata: {},
          payload: {
            threadId: ThreadId.make("thread-conflict"),
            turnId: TurnId.make("turn-interrupted"),
            createdAt: "2026-02-26T13:00:02.000Z",
          },
        });

        yield* appendAndProject({
          type: "thread.message-sent",
          eventId: EventId.make("evt-conflict-4"),
          aggregateKind: "thread",
          aggregateId: ThreadId.make("thread-conflict"),
          occurredAt: "2026-02-26T13:00:03.000Z",
          commandId: CommandId.make("cmd-conflict-4"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-conflict-4"),
          metadata: {},
          payload: {
            threadId: ThreadId.make("thread-conflict"),
            messageId: MessageId.make("assistant-conflict"),
            role: "assistant",
            text: "done",
            turnId: TurnId.make("turn-completed"),
            streaming: false,
            createdAt: "2026-02-26T13:00:03.000Z",
            updatedAt: "2026-02-26T13:00:03.000Z",
          },
        });

        yield* appendAndProject({
          type: "thread.turn-diff-completed",
          eventId: EventId.make("evt-conflict-5"),
          aggregateKind: "thread",
          aggregateId: ThreadId.make("thread-conflict"),
          occurredAt: "2026-02-26T13:00:04.000Z",
          commandId: CommandId.make("cmd-conflict-5"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-conflict-5"),
          metadata: {},
          payload: {
            threadId: ThreadId.make("thread-conflict"),
            turnId: TurnId.make("turn-completed"),
            checkpointTurnCount: 1,
            checkpointRef: CheckpointRef.make(
              "refs/threadlines/checkpoints/thread-conflict/turn/1",
            ),
            status: "ready",
            files: [],
            assistantMessageId: MessageId.make("assistant-conflict"),
            completedAt: "2026-02-26T13:00:04.000Z",
          },
        });

        const turnRows = yield* sql<{
          readonly turnId: string;
          readonly checkpointTurnCount: number | null;
          readonly status: string;
        }>`
        SELECT
          turn_id AS "turnId",
          checkpoint_turn_count AS "checkpointTurnCount",
          state AS "status"
        FROM projection_turns
        WHERE thread_id = 'thread-conflict'
        ORDER BY
          CASE
            WHEN checkpoint_turn_count IS NULL THEN 1
            ELSE 0
          END ASC,
          checkpoint_turn_count ASC,
          requested_at ASC
      `;
        assert.deepEqual(turnRows, [
          { turnId: "turn-completed", checkpointTurnCount: 1, status: "completed" },
          { turnId: "turn-interrupted", checkpointTurnCount: null, status: "interrupted" },
        ]);
      }),
  );

  it.effect(
    "keeps a completed turn completed on a late interrupt request and tracks provider-initiated turns",
    () =>
      Effect.gen(function* () {
        const projectionPipeline = yield* OrchestrationProjectionPipeline;
        const eventStore = yield* OrchestrationEventStore;
        const snapshotQuery = yield* ProjectionSnapshotQuery.pipe(
          Effect.provide(
            OrchestrationProjectionSnapshotQueryLive.pipe(
              Layer.provide(RepositoryIdentityResolverLive),
            ),
          ),
        );
        const appendAndProject = (event: Parameters<typeof eventStore.append>[0]) =>
          eventStore
            .append(event)
            .pipe(Effect.flatMap((savedEvent) => projectionPipeline.projectEvent(savedEvent)));

        const threadId = ThreadId.make("thread-late-interrupt");
        yield* appendAndProject({
          type: "project.created",
          eventId: EventId.make("evt-late-1"),
          aggregateKind: "project",
          aggregateId: ProjectId.make("project-late"),
          occurredAt: "2026-02-26T14:00:00.000Z",
          commandId: CommandId.make("cmd-late-1"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-late-1"),
          metadata: {},
          payload: {
            projectId: ProjectId.make("project-late"),
            title: "Project Late",
            workspaceRoot: "/tmp/project-late",
            defaultModelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            scripts: [],
            createdAt: "2026-02-26T14:00:00.000Z",
            updatedAt: "2026-02-26T14:00:00.000Z",
          },
        });
        yield* appendAndProject({
          type: "thread.created",
          eventId: EventId.make("evt-late-2"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T14:00:01.000Z",
          commandId: CommandId.make("cmd-late-2"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-late-2"),
          metadata: {},
          payload: {
            threadId,
            projectId: ProjectId.make("project-late"),
            title: "Thread Late",
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: "2026-02-26T14:00:01.000Z",
            updatedAt: "2026-02-26T14:00:01.000Z",
          },
        });

        // Turn 1 starts provisionally as provider-initiated, then binds to a user message and completes.
        const turn1 = TurnId.make("turn-late-1");
        yield* appendAndProject({
          type: "thread.session-set",
          eventId: EventId.make("evt-late-3"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T14:00:02.000Z",
          commandId: CommandId.make("cmd-late-3"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-late-3"),
          metadata: {},
          payload: {
            threadId,
            turnStartedBy: { provider: true },
            session: {
              threadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: turn1,
              lastError: null,
              updatedAt: "2026-02-26T14:00:02.000Z",
            },
          },
        });
        yield* appendAndProject({
          type: "thread.session-set",
          eventId: EventId.make("evt-late-4"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T14:00:03.000Z",
          commandId: CommandId.make("cmd-late-4"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-late-4"),
          metadata: {},
          payload: {
            threadId,
            turnStartedBy: { messageId: MessageId.make("msg-user-1"), turnId: turn1 },
            session: {
              threadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: turn1,
              lastError: null,
              updatedAt: "2026-02-26T14:00:03.000Z",
            },
          },
        });
        yield* appendAndProject({
          type: "thread.turn-completed",
          eventId: EventId.make("evt-late-5"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T14:00:04.000Z",
          commandId: CommandId.make("cmd-late-5"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-late-5"),
          metadata: {},
          payload: {
            threadId,
            turnId: turn1,
            state: "completed",
            completedAt: "2026-02-26T14:00:04.000Z",
          },
        });
        // A late interrupt request must not rewrite the completed turn to interrupted.
        yield* appendAndProject({
          type: "thread.turn-interrupt-requested",
          eventId: EventId.make("evt-late-6"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T14:00:05.000Z",
          commandId: CommandId.make("cmd-late-6"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-late-6"),
          metadata: {},
          payload: {
            threadId,
            turnId: turn1,
            createdAt: "2026-02-26T14:00:05.000Z",
          },
        });

        const afterLateStop = (yield* snapshotQuery.getSnapshot()).threads.find(
          (entry) => entry.id === threadId,
        );
        assert.strictEqual(afterLateStop?.latestTurn?.state, "completed");
        assert.strictEqual(afterLateStop?.latestTurn?.providerInitiated, undefined);

        // Turn 2 is genuinely provider-initiated (no message ever binds to it) and gets interrupted.
        const turn2 = TurnId.make("turn-late-2");
        yield* appendAndProject({
          type: "thread.session-set",
          eventId: EventId.make("evt-late-7"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T14:01:00.000Z",
          commandId: CommandId.make("cmd-late-7"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-late-7"),
          metadata: {},
          payload: {
            threadId,
            turnStartedBy: { provider: true },
            session: {
              threadId,
              status: "running",
              providerName: "codex",
              runtimeMode: "full-access",
              activeTurnId: turn2,
              lastError: null,
              updatedAt: "2026-02-26T14:01:00.000Z",
            },
          },
        });
        yield* appendAndProject({
          type: "thread.turn-interrupt-requested",
          eventId: EventId.make("evt-late-8"),
          aggregateKind: "thread",
          aggregateId: threadId,
          occurredAt: "2026-02-26T14:01:02.000Z",
          commandId: CommandId.make("cmd-late-8"),
          causationEventId: null,
          correlationId: CorrelationId.make("cmd-late-8"),
          metadata: {},
          payload: {
            threadId,
            turnId: turn2,
            createdAt: "2026-02-26T14:01:02.000Z",
          },
        });

        const afterProviderStop = (yield* snapshotQuery.getSnapshot()).threads.find(
          (entry) => entry.id === threadId,
        );
        assert.strictEqual(afterProviderStop?.latestTurn?.turnId, turn2);
        assert.strictEqual(afterProviderStop?.latestTurn?.state, "interrupted");
        assert.strictEqual(afterProviderStop?.latestTurn?.providerInitiated, true);
      }),
  );

  it.effect("clears stale pending approvals from projected shell summaries", () =>
    Effect.gen(function* () {
      const projectionPipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const appendAndProject = (event: Parameters<typeof eventStore.append>[0]) =>
        eventStore
          .append(event)
          .pipe(Effect.flatMap((savedEvent) => projectionPipeline.projectEvent(savedEvent)));

      yield* appendAndProject({
        type: "project.created",
        eventId: EventId.make("evt-stale-approval-1"),
        aggregateKind: "project",
        aggregateId: ProjectId.make("project-stale-approval"),
        occurredAt: "2026-02-26T12:30:00.000Z",
        commandId: CommandId.make("cmd-stale-approval-1"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-stale-approval-1"),
        metadata: {},
        payload: {
          projectId: ProjectId.make("project-stale-approval"),
          title: "Project Stale Approval",
          workspaceRoot: "/tmp/project-stale-approval",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-02-26T12:30:00.000Z",
          updatedAt: "2026-02-26T12:30:00.000Z",
        },
      });

      yield* appendAndProject({
        type: "thread.created",
        eventId: EventId.make("evt-stale-approval-2"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-stale-approval"),
        occurredAt: "2026-02-26T12:30:01.000Z",
        commandId: CommandId.make("cmd-stale-approval-2"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-stale-approval-2"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-stale-approval"),
          projectId: ProjectId.make("project-stale-approval"),
          title: "Thread Stale Approval",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: "2026-02-26T12:30:01.000Z",
          updatedAt: "2026-02-26T12:30:01.000Z",
        },
      });

      yield* appendAndProject({
        type: "thread.activity-appended",
        eventId: EventId.make("evt-stale-approval-3"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-stale-approval"),
        occurredAt: "2026-02-26T12:30:02.000Z",
        commandId: CommandId.make("cmd-stale-approval-3"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-stale-approval-3"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-stale-approval"),
          activity: {
            id: EventId.make("activity-stale-approval-requested"),
            tone: "approval",
            kind: "approval.requested",
            summary: "Command approval requested",
            payload: {
              requestId: "approval-request-stale-1",
              requestKind: "command",
            },
            turnId: null,
            createdAt: "2026-02-26T12:30:02.000Z",
          },
        },
      });

      yield* appendAndProject({
        type: "thread.activity-appended",
        eventId: EventId.make("evt-stale-approval-4"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-stale-approval"),
        occurredAt: "2026-02-26T12:30:03.000Z",
        commandId: CommandId.make("cmd-stale-approval-4"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-stale-approval-4"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-stale-approval"),
          activity: {
            id: EventId.make("activity-stale-approval-failed"),
            tone: "error",
            kind: "provider.approval.respond.failed",
            summary: "Provider approval response failed",
            payload: {
              requestId: "approval-request-stale-1",
              detail: "Unknown pending Codex approval request: approval-request-stale-1",
            },
            turnId: null,
            createdAt: "2026-02-26T12:30:03.000Z",
          },
        },
      });

      const approvalRows = yield* sql<{
        readonly requestId: string;
        readonly status: string;
        readonly resolvedAt: string | null;
      }>`
        SELECT
          request_id AS "requestId",
          status,
          resolved_at AS "resolvedAt"
        FROM projection_pending_approvals
        WHERE request_id = 'approval-request-stale-1'
      `;
      assert.deepEqual(approvalRows, [
        {
          requestId: "approval-request-stale-1",
          status: "resolved",
          resolvedAt: "2026-02-26T12:30:03.000Z",
        },
      ]);

      const threadRows = yield* sql<{
        readonly pendingApprovalCount: number;
      }>`
        SELECT pending_approval_count AS "pendingApprovalCount"
        FROM projection_threads
        WHERE thread_id = 'thread-stale-approval'
      `;
      assert.deepEqual(threadRows, [{ pendingApprovalCount: 0 }]);
    }),
  );

  it.effect("clears stale pending user input from projected shell summaries", () =>
    Effect.gen(function* () {
      const projectionPipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const appendAndProject = (event: Parameters<typeof eventStore.append>[0]) =>
        eventStore
          .append(event)
          .pipe(Effect.flatMap((savedEvent) => projectionPipeline.projectEvent(savedEvent)));

      yield* appendAndProject({
        type: "project.created",
        eventId: EventId.make("evt-stale-user-input-1"),
        aggregateKind: "project",
        aggregateId: ProjectId.make("project-stale-user-input"),
        occurredAt: "2026-02-26T12:35:00.000Z",
        commandId: CommandId.make("cmd-stale-user-input-1"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-stale-user-input-1"),
        metadata: {},
        payload: {
          projectId: ProjectId.make("project-stale-user-input"),
          title: "Project Stale User Input",
          workspaceRoot: "/tmp/project-stale-user-input",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-02-26T12:35:00.000Z",
          updatedAt: "2026-02-26T12:35:00.000Z",
        },
      });

      yield* appendAndProject({
        type: "thread.created",
        eventId: EventId.make("evt-stale-user-input-2"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-stale-user-input"),
        occurredAt: "2026-02-26T12:35:01.000Z",
        commandId: CommandId.make("cmd-stale-user-input-2"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-stale-user-input-2"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-stale-user-input"),
          projectId: ProjectId.make("project-stale-user-input"),
          title: "Thread Stale User Input",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt: "2026-02-26T12:35:01.000Z",
          updatedAt: "2026-02-26T12:35:01.000Z",
        },
      });

      yield* appendAndProject({
        type: "thread.activity-appended",
        eventId: EventId.make("evt-stale-user-input-3"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-stale-user-input"),
        occurredAt: "2026-02-26T12:35:02.000Z",
        commandId: CommandId.make("cmd-stale-user-input-3"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-stale-user-input-3"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-stale-user-input"),
          activity: {
            id: EventId.make("activity-stale-user-input-requested"),
            sequence: 1,
            tone: "info",
            kind: "user-input.requested",
            summary: "User input requested",
            payload: {
              requestId: "user-input-request-stale-1",
              isBlocking: false,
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
            turnId: null,
            createdAt: "2026-02-26T12:35:02.000Z",
          },
        },
      });

      const pendingRows = yield* sql<{
        readonly pendingUserInputCount: number;
        readonly blockingUserInputCount: number;
      }>`
        SELECT pending_user_input_count AS "pendingUserInputCount",
               blocking_user_input_count AS "blockingUserInputCount"
        FROM projection_threads WHERE thread_id = 'thread-stale-user-input'
      `;
      assert.deepEqual(pendingRows, [{ pendingUserInputCount: 1, blockingUserInputCount: 0 }]);

      yield* appendAndProject({
        type: "thread.activity-appended",
        eventId: EventId.make("evt-stale-user-input-4"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-stale-user-input"),
        occurredAt: "2026-02-26T12:35:03.000Z",
        commandId: CommandId.make("cmd-stale-user-input-4"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-stale-user-input-4"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-stale-user-input"),
          activity: {
            id: EventId.make("activity-stale-user-input-failed"),
            sequence: 2,
            tone: "error",
            kind: "provider.user-input.respond.failed",
            summary: "Provider user input response failed",
            payload: {
              requestId: "user-input-request-stale-1",
              detail:
                "Provider adapter request failed (codex) for item/tool/requestUserInput: Unknown pending Codex user input request: user-input-request-stale-1",
            },
            turnId: null,
            createdAt: "2026-02-26T12:35:01.000Z",
          },
        },
      });

      const threadRows = yield* sql<{
        readonly pendingUserInputCount: number;
        readonly blockingUserInputCount: number;
      }>`
        SELECT pending_user_input_count AS "pendingUserInputCount",
               blocking_user_input_count AS "blockingUserInputCount"
        FROM projection_threads
        WHERE thread_id = 'thread-stale-user-input'
      `;
      assert.deepEqual(threadRows, [{ pendingUserInputCount: 0, blockingUserInputCount: 0 }]);
    }),
  );

  it.effect("summarizes the user's own messages and the questions still open", () =>
    Effect.gen(function* () {
      const projectionPipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project-summary");
      const threadId = ThreadId.make("thread-summary");
      let eventIndex = 0;
      const appendAndProject = (
        type: string,
        occurredAt: string,
        payload: Record<string, unknown>,
      ) => {
        eventIndex += 1;
        const id = `summary-${eventIndex}`;
        return eventStore
          .append({
            type,
            eventId: EventId.make(`evt-${id}`),
            aggregateKind: type.startsWith("project.") ? "project" : "thread",
            aggregateId: type.startsWith("project.") ? projectId : threadId,
            occurredAt,
            commandId: CommandId.make(`cmd-${id}`),
            causationEventId: null,
            correlationId: CorrelationId.make(`cmd-${id}`),
            metadata: {},
            payload,
          } as Parameters<typeof eventStore.append>[0])
          .pipe(Effect.flatMap((savedEvent) => projectionPipeline.projectEvent(savedEvent)));
      };
      const message = (
        messageId: string,
        role: "user" | "assistant",
        createdAt: string,
        origin: Record<string, unknown> = {},
      ) =>
        appendAndProject("thread.message-sent", createdAt, {
          threadId,
          messageId: MessageId.make(messageId),
          role,
          text: messageId,
          turnId: null,
          streaming: false,
          createdAt,
          updatedAt: createdAt,
          ...origin,
        });
      const activity = (
        activityId: string,
        kind: string,
        createdAt: string,
        payload: Record<string, unknown>,
      ) =>
        appendAndProject("thread.activity-appended", createdAt, {
          threadId,
          activity: {
            id: EventId.make(activityId),
            tone: "info",
            kind,
            summary: kind,
            payload,
            turnId: null,
            createdAt,
          },
        });

      yield* appendAndProject("project.created", "2026-03-01T10:00:00.000Z", {
        projectId,
        title: "Summary",
        workspaceRoot: "/tmp/project-summary",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-03-01T10:00:00.000Z",
        updatedAt: "2026-03-01T10:00:00.000Z",
      });
      yield* appendAndProject("thread.created", "2026-03-01T10:00:00.000Z", {
        threadId,
        projectId,
        title: "Summary",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt: "2026-03-01T10:00:00.000Z",
        updatedAt: "2026-03-01T10:00:00.000Z",
      });

      // The user's newest message is not the last one recorded: one arrives
      // with an older clock, and later user-role messages come from a room
      // agent, a child thread and an outside agent, which the user did not write.
      yield* message("user-newest", "user", "2026-03-01T10:00:03.000Z");
      yield* message("user-older-clock", "user", "2026-03-01T10:00:01.000Z");
      yield* message("from-room-agent", "user", "2026-03-01T10:00:09.000Z", {
        fromAgent: { participantId: null },
      });
      yield* message("from-child-thread", "user", "2026-03-01T10:00:10.000Z", {
        fromThread: {
          threadId: ThreadId.make("thread-summary-child"),
          requestId: ChildRequestId.make("child-request-summary"),
          kind: "report",
        },
      });
      yield* message("from-outside-agent", "user", "2026-03-01T10:00:10.500Z", {
        fromOutside: { connectionId: "connection-summary", name: "Claude Code" },
      });
      yield* message("assistant-reply", "assistant", "2026-03-01T10:00:11.000Z");

      // Questions among ordinary steps: one answered, one whose answer failed
      // for a reason that leaves it open, one still waiting.
      yield* activity("tool-1", "tool.completed", "2026-03-01T10:00:04.000Z", { detail: "ls" });
      yield* activity("ask-answered", "user-input.requested", "2026-03-01T10:00:05.000Z", {
        requestId: "request-answered",
      });
      yield* activity("tool-2", "tool.completed", "2026-03-01T10:00:06.000Z", { detail: "cat" });
      yield* activity("ask-retryable", "user-input.requested", "2026-03-01T10:00:07.000Z", {
        requestId: "request-retryable",
        isBlocking: false,
      });
      // Recorded after the question it answers, with an earlier clock.
      yield* activity("answer", "user-input.resolved", "2026-03-01T10:00:02.000Z", {
        requestId: "request-answered",
      });
      yield* activity(
        "answer-failed",
        "provider.user-input.respond.failed",
        "2026-03-01T10:00:08.000Z",
        { requestId: "request-retryable", detail: "The connection to the provider dropped." },
      );
      yield* activity("ask-open", "user-input.requested", "2026-03-01T10:00:12.000Z", {
        requestId: "request-open",
      });
      yield* activity("tool-3", "tool.completed", "2026-03-01T10:00:13.000Z", { detail: "rg" });
      yield* appendAndProject("thread.session-set", "2026-03-01T10:00:14.000Z", {
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-03-01T10:00:14.000Z",
        },
      });

      const rows = yield* sql<{
        readonly latestUserMessageAt: string | null;
        readonly pendingUserInputCount: number;
        readonly blockingUserInputCount: number;
      }>`
        SELECT latest_user_message_at AS "latestUserMessageAt",
               pending_user_input_count AS "pendingUserInputCount",
               blocking_user_input_count AS "blockingUserInputCount"
        FROM projection_threads
        WHERE thread_id = ${threadId}
      `;
      assert.deepEqual(rows, [
        {
          latestUserMessageAt: "2026-03-01T10:00:03.000Z",
          pendingUserInputCount: 2,
          blockingUserInputCount: 1,
        },
      ]);
    }),
  );

  it.effect("ignores non-stale provider approval response failures", () =>
    Effect.gen(function* () {
      const projectionPipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const appendAndProject = (event: Parameters<typeof eventStore.append>[0]) =>
        eventStore
          .append(event)
          .pipe(Effect.flatMap((savedEvent) => projectionPipeline.projectEvent(savedEvent)));

      yield* appendAndProject({
        type: "project.created",
        eventId: EventId.make("evt-nonstale-approval-1"),
        aggregateKind: "project",
        aggregateId: ProjectId.make("project-nonstale-approval"),
        occurredAt: "2026-02-26T12:45:00.000Z",
        commandId: CommandId.make("cmd-nonstale-approval-1"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-nonstale-approval-1"),
        metadata: {},
        payload: {
          projectId: ProjectId.make("project-nonstale-approval"),
          title: "Project Non-Stale Approval",
          workspaceRoot: "/tmp/project-nonstale-approval",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-02-26T12:45:00.000Z",
          updatedAt: "2026-02-26T12:45:00.000Z",
        },
      });

      yield* appendAndProject({
        type: "thread.created",
        eventId: EventId.make("evt-nonstale-approval-2"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-nonstale-approval"),
        occurredAt: "2026-02-26T12:45:01.000Z",
        commandId: CommandId.make("cmd-nonstale-approval-2"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-nonstale-approval-2"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-nonstale-approval"),
          projectId: ProjectId.make("project-nonstale-approval"),
          title: "Thread Non-Stale Approval",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt: "2026-02-26T12:45:01.000Z",
          updatedAt: "2026-02-26T12:45:01.000Z",
        },
      });

      yield* appendAndProject({
        type: "thread.activity-appended",
        eventId: EventId.make("evt-nonstale-approval-3"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-nonstale-approval"),
        occurredAt: "2026-02-26T12:45:02.000Z",
        commandId: CommandId.make("cmd-nonstale-approval-3"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-nonstale-approval-3"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-nonstale-approval"),
          activity: {
            id: EventId.make("activity-nonstale-approval-requested"),
            tone: "approval",
            kind: "approval.requested",
            summary: "Command approval requested",
            payload: {
              requestId: "approval-request-nonstale-existing",
              requestKind: "command",
            },
            turnId: null,
            createdAt: "2026-02-26T12:45:02.000Z",
          },
        },
      });

      yield* appendAndProject({
        type: "thread.activity-appended",
        eventId: EventId.make("evt-nonstale-approval-4"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-nonstale-approval"),
        occurredAt: "2026-02-26T12:45:03.000Z",
        commandId: CommandId.make("cmd-nonstale-approval-4"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-nonstale-approval-4"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-nonstale-approval"),
          activity: {
            id: EventId.make("activity-nonstale-approval-failed-existing"),
            tone: "error",
            kind: "provider.approval.respond.failed",
            summary: "Provider approval response failed",
            payload: {
              requestId: "approval-request-nonstale-existing",
              detail: "Provider timed out while responding to approval request",
            },
            turnId: TurnId.make("turn-nonstale-failure"),
            createdAt: "2026-02-26T12:45:03.000Z",
          },
        },
      });

      yield* appendAndProject({
        type: "thread.activity-appended",
        eventId: EventId.make("evt-nonstale-approval-5"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-nonstale-approval"),
        occurredAt: "2026-02-26T12:45:04.000Z",
        commandId: CommandId.make("cmd-nonstale-approval-5"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-nonstale-approval-5"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-nonstale-approval"),
          activity: {
            id: EventId.make("activity-nonstale-approval-failed-missing"),
            tone: "error",
            kind: "provider.approval.respond.failed",
            summary: "Provider approval response failed",
            payload: {
              requestId: "approval-request-nonstale-missing",
              detail: "Provider timed out while responding to approval request",
            },
            turnId: null,
            createdAt: "2026-02-26T12:45:04.000Z",
          },
        },
      });

      const approvalRows = yield* sql<{
        readonly requestId: string;
        readonly status: string;
        readonly turnId: string | null;
        readonly createdAt: string;
        readonly resolvedAt: string | null;
      }>`
        SELECT
          request_id AS "requestId",
          status,
          turn_id AS "turnId",
          created_at AS "createdAt",
          resolved_at AS "resolvedAt"
        FROM projection_pending_approvals
        WHERE request_id IN (
          'approval-request-nonstale-existing',
          'approval-request-nonstale-missing'
        )
        ORDER BY request_id
      `;
      assert.deepEqual(approvalRows, [
        {
          requestId: "approval-request-nonstale-existing",
          status: "pending",
          turnId: null,
          createdAt: "2026-02-26T12:45:02.000Z",
          resolvedAt: null,
        },
      ]);

      const threadRows = yield* sql<{
        readonly pendingApprovalCount: number;
      }>`
        SELECT pending_approval_count AS "pendingApprovalCount"
        FROM projection_threads
        WHERE thread_id = 'thread-nonstale-approval'
      `;
      assert.deepEqual(threadRows, [{ pendingApprovalCount: 1 }]);
    }),
  );

  it.effect("does not fallback-retain messages whose turnId is removed by revert", () =>
    Effect.gen(function* () {
      const projectionPipeline = yield* OrchestrationProjectionPipeline;
      const eventStore = yield* OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const appendAndProject = (event: Parameters<typeof eventStore.append>[0]) =>
        eventStore
          .append(event)
          .pipe(Effect.flatMap((savedEvent) => projectionPipeline.projectEvent(savedEvent)));

      yield* appendAndProject({
        type: "project.created",
        eventId: EventId.make("evt-revert-1"),
        aggregateKind: "project",
        aggregateId: ProjectId.make("project-revert"),
        occurredAt: "2026-02-26T12:00:00.000Z",
        commandId: CommandId.make("cmd-revert-1"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-revert-1"),
        metadata: {},
        payload: {
          projectId: ProjectId.make("project-revert"),
          title: "Project Revert",
          workspaceRoot: "/tmp/project-revert",
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-02-26T12:00:00.000Z",
          updatedAt: "2026-02-26T12:00:00.000Z",
        },
      });

      yield* appendAndProject({
        type: "thread.created",
        eventId: EventId.make("evt-revert-2"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-revert"),
        occurredAt: "2026-02-26T12:00:01.000Z",
        commandId: CommandId.make("cmd-revert-2"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-revert-2"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-revert"),
          projectId: ProjectId.make("project-revert"),
          title: "Thread Revert",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt: "2026-02-26T12:00:01.000Z",
          updatedAt: "2026-02-26T12:00:01.000Z",
        },
      });

      yield* appendAndProject({
        type: "thread.turn-diff-completed",
        eventId: EventId.make("evt-revert-3"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-revert"),
        occurredAt: "2026-02-26T12:00:02.000Z",
        commandId: CommandId.make("cmd-revert-3"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-revert-3"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-revert"),
          turnId: TurnId.make("turn-1"),
          checkpointTurnCount: 1,
          checkpointRef: CheckpointRef.make("refs/threadlines/checkpoints/thread-revert/turn/1"),
          status: "ready",
          files: [],
          assistantMessageId: MessageId.make("assistant-keep"),
          completedAt: "2026-02-26T12:00:02.000Z",
        },
      });

      yield* appendAndProject({
        type: "thread.message-sent",
        eventId: EventId.make("evt-revert-4"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-revert"),
        occurredAt: "2026-02-26T12:00:02.100Z",
        commandId: CommandId.make("cmd-revert-4"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-revert-4"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-revert"),
          messageId: MessageId.make("assistant-keep"),
          role: "assistant",
          text: "kept",
          turnId: TurnId.make("turn-1"),
          streaming: false,
          createdAt: "2026-02-26T12:00:02.100Z",
          updatedAt: "2026-02-26T12:00:02.100Z",
        },
      });

      yield* appendAndProject({
        type: "thread.page-published",
        eventId: EventId.make("evt-revert-page-1"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-revert"),
        occurredAt: "2026-02-26T12:00:02.200Z",
        commandId: CommandId.make("cmd-evt-revert-page-1"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-evt-revert-page-1"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-revert"),
          page: {
            pageId: AgentPageId.make("page-1"),
            versionId: AgentPageVersionId.make("version-1"),
            version: 1,
            turnId: TurnId.make("turn-1"),
            participantId: null,
            title: "Funnel",
            kind: "html",
            height: 400,
          },
          createdAt: "2026-02-26T12:00:02.200Z",
        },
      });

      yield* appendAndProject({
        type: "thread.turn-diff-completed",
        eventId: EventId.make("evt-revert-5"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-revert"),
        occurredAt: "2026-02-26T12:00:03.000Z",
        commandId: CommandId.make("cmd-revert-5"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-revert-5"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-revert"),
          turnId: TurnId.make("turn-2"),
          checkpointTurnCount: 2,
          checkpointRef: CheckpointRef.make("refs/threadlines/checkpoints/thread-revert/turn/2"),
          status: "ready",
          files: [],
          assistantMessageId: MessageId.make("assistant-remove"),
          completedAt: "2026-02-26T12:00:03.000Z",
        },
      });

      yield* appendAndProject({
        type: "thread.message-sent",
        eventId: EventId.make("evt-revert-6"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-revert"),
        occurredAt: "2026-02-26T12:00:03.050Z",
        commandId: CommandId.make("cmd-revert-6"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-revert-6"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-revert"),
          messageId: MessageId.make("user-remove"),
          role: "user",
          text: "removed",
          turnId: TurnId.make("turn-2"),
          streaming: false,
          createdAt: "2026-02-26T12:00:03.050Z",
          updatedAt: "2026-02-26T12:00:03.050Z",
        },
      });

      yield* appendAndProject({
        type: "thread.page-published",
        eventId: EventId.make("evt-revert-page-2"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-revert"),
        occurredAt: "2026-02-26T12:00:03.070Z",
        commandId: CommandId.make("cmd-evt-revert-page-2"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-evt-revert-page-2"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-revert"),
          page: {
            pageId: AgentPageId.make("page-1"),
            versionId: AgentPageVersionId.make("version-2"),
            version: 2,
            turnId: TurnId.make("turn-2"),
            participantId: null,
            title: "Funnel",
            kind: "html",
            height: 400,
          },
          createdAt: "2026-02-26T12:00:03.070Z",
        },
      });

      yield* appendAndProject({
        type: "thread.message-sent",
        eventId: EventId.make("evt-revert-7"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-revert"),
        occurredAt: "2026-02-26T12:00:03.100Z",
        commandId: CommandId.make("cmd-revert-7"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-revert-7"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-revert"),
          messageId: MessageId.make("assistant-remove"),
          role: "assistant",
          text: "removed",
          turnId: TurnId.make("turn-2"),
          streaming: false,
          createdAt: "2026-02-26T12:00:03.100Z",
          updatedAt: "2026-02-26T12:00:03.100Z",
        },
      });

      yield* appendAndProject({
        type: "thread.reverted",
        eventId: EventId.make("evt-revert-8"),
        aggregateKind: "thread",
        aggregateId: ThreadId.make("thread-revert"),
        occurredAt: "2026-02-26T12:00:04.000Z",
        commandId: CommandId.make("cmd-revert-8"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-revert-8"),
        metadata: {},
        payload: {
          threadId: ThreadId.make("thread-revert"),
          turnCount: 1,
        },
      });

      const messageRows = yield* sql<{
        readonly messageId: string;
        readonly turnId: string | null;
        readonly role: string;
      }>`
        SELECT
          message_id AS "messageId",
          turn_id AS "turnId",
          role
        FROM projection_thread_messages
        WHERE thread_id = 'thread-revert'
        ORDER BY created_at ASC, message_id ASC
      `;
      assert.deepEqual(messageRows, [
        {
          messageId: "assistant-keep",
          turnId: "turn-1",
          role: "assistant",
        },
      ]);
      // The page keeps the version its kept turn showed; the reverted turn's update goes.
      const pageRows = yield* sql<{ readonly turnId: string; readonly versionId: string }>`
        SELECT turn_id AS "turnId", version_id AS "versionId"
        FROM projection_thread_pages
        WHERE thread_id = 'thread-revert'
      `;
      assert.deepEqual(pageRows, [{ turnId: "turn-1", versionId: "version-1" }]);
    }),
  );
});

it.effect("restores pending turn-start metadata across projection pipeline restart", () =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig;
    const persistenceLayer = makeSqlitePersistenceLive(dbPath);
    const firstProjectionLayer = OrchestrationProjectionPipelineLive.pipe(
      Layer.provideMerge(OrchestrationEventStoreLive),
      Layer.provideMerge(persistenceLayer),
    );
    const secondProjectionLayer = OrchestrationProjectionPipelineLive.pipe(
      Layer.provideMerge(OrchestrationEventStoreLive),
      Layer.provideMerge(persistenceLayer),
    );

    const threadId = ThreadId.make("thread-restart");
    const turnId = TurnId.make("turn-restart");
    const messageId = MessageId.make("message-restart");
    const sourcePlanThreadId = ThreadId.make("thread-plan-source");
    const sourcePlanId = "plan-source";
    const turnStartedAt = "2026-02-26T14:00:00.000Z";
    const sessionSetAt = "2026-02-26T14:00:05.000Z";

    yield* Effect.gen(function* () {
      const eventStore = yield* OrchestrationEventStore;
      const projectionPipeline = yield* OrchestrationProjectionPipeline;

      yield* eventStore.append({
        type: "thread.turn-start-requested",
        eventId: EventId.make("evt-restart-1"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: turnStartedAt,
        commandId: CommandId.make("cmd-restart-1"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-restart-1"),
        metadata: {},
        payload: {
          threadId,
          messageId,
          sourceProposedPlan: {
            threadId: sourcePlanThreadId,
            planId: sourcePlanId,
          },
          runtimeMode: "approval-required",
          createdAt: turnStartedAt,
        },
      });

      yield* projectionPipeline.bootstrap;
    }).pipe(Effect.provide(firstProjectionLayer));

    const turnRows = yield* Effect.gen(function* () {
      const eventStore = yield* OrchestrationEventStore;
      const projectionPipeline = yield* OrchestrationProjectionPipeline;
      const sql = yield* SqlClient.SqlClient;

      yield* eventStore.append({
        type: "thread.session-set",
        eventId: EventId.make("evt-restart-2"),
        aggregateKind: "thread",
        aggregateId: threadId,
        occurredAt: sessionSetAt,
        commandId: CommandId.make("cmd-restart-2"),
        causationEventId: null,
        correlationId: CorrelationId.make("cmd-restart-2"),
        metadata: {},
        payload: {
          threadId,
          session: {
            threadId,
            status: "running",
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: turnId,
            lastError: null,
            updatedAt: sessionSetAt,
          },
          // The writer that marked the turn running names its message.
          turnStartedBy: { messageId },
        },
      });

      yield* projectionPipeline.bootstrap;

      const pendingRows = yield* sql<{ readonly threadId: string }>`
        SELECT thread_id AS "threadId"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND turn_id IS NULL
          AND state = 'pending'
      `;
      assert.deepEqual(pendingRows, []);

      return yield* sql<{
        readonly turnId: string;
        readonly userMessageId: string | null;
        readonly sourceProposedPlanThreadId: string | null;
        readonly sourceProposedPlanId: string | null;
        readonly startedAt: string;
      }>`
        SELECT
          turn_id AS "turnId",
          pending_message_id AS "userMessageId",
          source_proposed_plan_thread_id AS "sourceProposedPlanThreadId",
          source_proposed_plan_id AS "sourceProposedPlanId",
          started_at AS "startedAt"
        FROM projection_turns
        WHERE turn_id = ${turnId}
      `;
    }).pipe(Effect.provide(secondProjectionLayer));

    assert.deepEqual(turnRows, [
      {
        turnId: "turn-restart",
        userMessageId: "message-restart",
        sourceProposedPlanThreadId: "thread-plan-source",
        sourceProposedPlanId: "plan-source",
        startedAt: turnStartedAt,
      },
    ]);
  }).pipe(
    Effect.provide(
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-projection-pipeline-restart-",
        }),
        NodeServices.layer,
      ),
    ),
  ),
);

const engineLayer = it.layer(
  OrchestrationEngineLive.pipe(
    Layer.provideMerge(OrchestrationProjectionSnapshotQueryLive),
    Layer.provide(OrchestrationProjectionPipelineLive),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provide(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(RepositoryIdentityResolverLive),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-projection-pipeline-engine-dispatch-",
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  ),
);

engineLayer("OrchestrationProjectionPipeline via engine dispatch", (it) => {
  it.effect("projects dispatched engine events immediately", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const sql = yield* SqlClient.SqlClient;
      const createdAt = "2026-01-01T00:00:00.000Z";

      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-live-project"),
        projectId: ProjectId.make("project-live"),
        title: "Live Project",
        workspaceRoot: "/tmp/project-live",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      });

      const projectRows = yield* sql<{ readonly title: string; readonly scriptsJson: string }>`
        SELECT
          title,
          scripts_json AS "scriptsJson"
        FROM projection_projects
        WHERE project_id = 'project-live'
      `;
      assert.deepEqual(projectRows, [{ title: "Live Project", scriptsJson: "[]" }]);

      const projectorRows = yield* sql<{ readonly lastAppliedSequence: number }>`
        SELECT
          last_applied_sequence AS "lastAppliedSequence"
        FROM projection_state
        WHERE projector = 'projection.projects'
      `;
      assert.deepEqual(projectorRows, [{ lastAppliedSequence: 1 }]);
    }),
  );

  it.effect("keeps a move's outcome in the shell and the detail after its queued move ends", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const snapshots = yield* ProjectionSnapshotQuery;
      const createdAt = "2026-01-01T00:00:00.000Z";
      const threadId = ThreadId.make("thread-move-outcome");
      const requestId = ThreadMoveRequestId.make("request-move-outcome");
      const batchId = ThreadMoveBatchId.make("batch-move-outcome");
      const target = { environmentId: EnvironmentId.make("environment-pc"), label: "Windows PC" };
      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-move-outcome-project"),
        projectId: ProjectId.make("project-move-outcome"),
        title: "Move Outcome",
        workspaceRoot: "/tmp/project-move-outcome",
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-move-outcome-thread"),
        threadId,
        projectId: ProjectId.make("project-move-outcome"),
        title: "Move me",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        interactionMode: "default",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.move.queue",
        commandId: CommandId.make("cmd-move-outcome-queue"),
        threadId,
        requestId,
        target,
        mode: "when-done",
        requestedBy: { kind: "user" },
        batchId,
        createdAt,
      });
      const queued = yield* snapshots.getThreadShellById(threadId);
      assert.equal(Option.getOrThrow(queued).pendingMove?.batchId, batchId);
      yield* engine.dispatch({
        type: "thread.move.queue-end",
        commandId: CommandId.make("cmd-move-outcome-end"),
        threadId,
        requestId,
        reason: "blocked",
        words: "Has a goal set. Clear it first.",
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      const expected = {
        result: "not_moved" as const,
        target,
        requestId,
        batchId,
        words: "Has a goal set. Clear it first.",
        reason: "blocked" as const,
        at: "2026-01-01T00:00:01.000Z",
      };
      const shell = Option.getOrThrow(yield* snapshots.getThreadShellById(threadId));
      assert.equal(shell.pendingMove ?? null, null);
      assert.deepEqual(shell.lastMoveOutcome, expected);
      const detail = Option.getOrThrow(yield* snapshots.getThreadDetailById(threadId));
      assert.deepEqual(detail.lastMoveOutcome, expected);
    }),
  );

  it.effect(
    "keeps a moved thread's fence and its switch offer through a restart, until the user here ends each",
    () =>
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const snapshots = yield* ProjectionSnapshotQuery;
        const createdAt = "2026-01-01T00:00:00.000Z";
        const threadId = ThreadId.make("thread-moved-fenced");
        const projectId = ProjectId.make("project-moved-fenced");
        const pullRequest = { number: 212, url: "https://github.com/acme/w/pull/212" };
        yield* engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-moved-fenced-project"),
          projectId,
          title: "Moved Fenced",
          workspaceRoot: "/tmp/project-moved-fenced",
          createdAt,
        });
        yield* engine.dispatch({
          type: "thread.import",
          commandId: CommandId.make("cmd-moved-fenced-import"),
          threadId,
          projectId,
          title: "Fix the flaky test",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          movedFrom: {
            environmentId: EnvironmentId.make("environment-pc"),
            label: "Windows PC",
            threadId: ThreadId.make("thread-there"),
            movedAt: createdAt,
            pullRequestSwitches: {
              autoFix: false,
              autoMerge: null,
              linked: [{ ...pullRequest, autoFix: true, autoMerge: null }],
            },
          },
          messages: [],
          activities: [],
          pullRequests: {
            autoFix: false,
            autoMerge: null,
            linked: [{ ...pullRequest, autoFix: false, autoMerge: null }],
          },
          createdAt,
        });
        // What a restart reads: the command model, the shell and the detail.
        const movedFromNow = () =>
          Effect.gen(function* () {
            const model = yield* snapshots.getCommandReadModel();
            const shell = Option.getOrThrow(yield* snapshots.getThreadShellById(threadId));
            const detail = Option.getOrThrow(yield* snapshots.getThreadDetailById(threadId));
            assert.deepEqual(shell.movedFrom, detail.movedFrom);
            return {
              command: model.threads.find((thread) => thread.id === threadId)?.movedFrom,
              detail: detail.movedFrom,
            };
          });
        const arrived = yield* movedFromNow();
        assert.equal(arrived.command?.fenced, true);
        assert.equal(arrived.detail?.fenced, true);
        assert.equal(arrived.detail?.pullRequestSwitches?.linked[0]?.autoFix, true);

        // The user here turns the switch on: the offer goes, the fence stays.
        yield* engine.dispatch({
          type: "thread.pull-request-automation.set",
          commandId: CommandId.make("cmd-moved-fenced-switch"),
          threadId,
          pullRequestNumber: pullRequest.number,
          autoFix: true,
        });
        const switched = yield* movedFromNow();
        assert.isUndefined(switched.detail?.pullRequestSwitches);
        assert.equal(switched.command?.fenced, true);

        // The user here sends it a message: the fence lifts, for good.
        yield* engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make("cmd-moved-fenced-turn"),
          threadId,
          message: {
            messageId: MessageId.make("message-moved-fenced"),
            role: "user",
            text: "Carry on",
            attachments: [],
          },
          runtimeMode: "approval-required",
          interactionMode: "default",
          // Stamped from the app's sign-in, as the server does for a person's send.
          sentFrom: { kind: "computer", place: "here" },
          createdAt,
        });
        const lifted = yield* movedFromNow();
        assert.isUndefined(lifted.command?.fenced);
        assert.isUndefined(lifted.detail?.fenced);
        assert.equal(lifted.detail?.label, "Windows PC");
      }),
  );

  it.effect(
    "keeps what a move owes back, and the message it wrote for the agent, in every read",
    () =>
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const snapshots = yield* ProjectionSnapshotQuery;
        const createdAt = "2026-01-01T00:00:00.000Z";
        const threadId = ThreadId.make("thread-move-restore");
        const requestId = ThreadMoveRequestId.make("request-move-restore");
        const target = { environmentId: EnvironmentId.make("environment-pc"), label: "Windows PC" };
        yield* engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-move-restore-project"),
          projectId: ProjectId.make("project-move-restore"),
          title: "Move Restore",
          workspaceRoot: "/tmp/project-move-restore",
          createdAt,
        });
        yield* engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-move-restore-thread"),
          threadId,
          projectId: ProjectId.make("project-move-restore"),
          title: "Move me",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          interactionMode: "default",
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        });
        const goal = {
          threadId,
          objective: "Make the suite pass",
          status: "active" as const,
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt,
          updatedAt: createdAt,
        };
        yield* engine.dispatch({
          type: "thread.goal.state.set",
          commandId: CommandId.make("cmd-move-restore-goal"),
          threadId,
          goal,
          createdAt,
        });
        yield* engine.dispatch({
          type: "thread.move.queue",
          commandId: CommandId.make("cmd-move-restore-queue"),
          threadId,
          requestId,
          target,
          mode: "stop-now",
          requestedBy: { kind: "user" },
          targetTakes: { threadState: true },
          createdAt,
        });
        yield* engine.dispatch({
          type: "thread.move.unqueue",
          commandId: CommandId.make("cmd-move-restore-unqueue"),
          threadId,
          requestId,
          createdAt: "2026-01-01T00:00:01.000Z",
        });
        const owed = Option.getOrThrow(
          yield* snapshots.getThreadDetailById(threadId),
        ).moveRestoreOwed;
        assert.deepEqual(owed, {
          target,
          interrupted: { goalActive: true },
          at: "2026-01-01T00:00:01.000Z",
        });
        // What the decider reads after a restart: the same record.
        const model = yield* snapshots.getCommandReadModel();
        assert.deepEqual(
          model.threads.find((thread) => thread.id === threadId)?.moveRestoreOwed,
          owed,
        );

        yield* engine.dispatch({
          type: "thread.move.restore",
          commandId: CommandId.make("cmd-move-restore-pay"),
          threadId,
          at: owed!.at,
          message: { messageId: MessageId.make("m-put-back"), text: "The move didn't happen." },
          createdAt: "2026-01-01T00:00:02.000Z",
        });
        const paid = Option.getOrThrow(yield* snapshots.getThreadDetailById(threadId));
        assert.equal(paid.queuedFollowUps?.[0]?.afterMove, true);
        assert.deepInclude(paid.moveRestoreOwed, { goalOwed: true });
        yield* engine.dispatch({
          type: "thread.follow-up.send-queued",
          commandId: CommandId.make("cmd-move-restore-send"),
          threadId,
          messageId: MessageId.make("m-put-back"),
          createdAt: "2026-01-01T00:00:03.000Z",
        });
        const sent = Option.getOrThrow(yield* snapshots.getThreadDetailById(threadId));
        assert.equal(sent.messages.find((message) => message.id === "m-put-back")?.afterMove, true);
        yield* engine.dispatch({
          type: "thread.move.restore",
          commandId: CommandId.make("cmd-move-restore-goal-given"),
          threadId,
          at: owed!.at,
          finished: true,
          createdAt: "2026-01-01T00:00:04.000Z",
        });
        const done = Option.getOrThrow(yield* snapshots.getThreadDetailById(threadId));
        assert.equal(done.moveRestoreOwed ?? null, null);
      }),
  );

  it.effect("projects persist updated scripts from project.meta.update", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const sql = yield* SqlClient.SqlClient;
      const createdAt = "2026-01-01T00:00:00.000Z";

      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-scripts-project-create"),
        projectId: ProjectId.make("project-scripts"),
        title: "Scripts Project",
        workspaceRoot: "/tmp/project-scripts",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      });

      yield* engine.dispatch({
        type: "project.meta.update",
        commandId: CommandId.make("cmd-scripts-project-update"),
        projectId: ProjectId.make("project-scripts"),
        scripts: [
          {
            id: "script-1",
            name: "Build",
            command: "bun run build",
            icon: "build",
            runOnWorktreeCreate: false,
          },
        ],
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5",
        },
      });

      const projectRows = yield* sql<{
        readonly scriptsJson: string;
        readonly defaultModelSelection: string;
      }>`
        SELECT
          scripts_json AS "scriptsJson",
          default_model_selection_json AS "defaultModelSelection"
        FROM projection_projects
        WHERE project_id = 'project-scripts'
      `;
      assert.deepEqual(projectRows, [
        {
          scriptsJson:
            '[{"id":"script-1","name":"Build","command":"bun run build","icon":"build","runOnWorktreeCreate":false}]',
          defaultModelSelection: '{"instanceId":"codex","model":"gpt-5"}',
        },
      ]);
    }),
  );

  it.effect("preserves latest turn id when a running session becomes ready", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const sql = yield* SqlClient.SqlClient;
      const createdAt = "2026-01-01T00:00:00.000Z";
      const threadId = ThreadId.make("thread-completed-status");
      const turnId = TurnId.make("turn-completed-status");

      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-completed-status-project"),
        projectId: ProjectId.make("project-completed-status"),
        title: "Completed Status Project",
        workspaceRoot: "/tmp/project-completed-status",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-completed-status-thread"),
        threadId,
        projectId: ProjectId.make("project-completed-status"),
        title: "Completed Status Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: "default",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-completed-status-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      yield* engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-completed-status-ready"),
        threadId,
        session: {
          threadId,
          status: "ready",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      });

      const threadRows = yield* sql<{ readonly latestTurnId: string | null }>`
        SELECT latest_turn_id AS "latestTurnId"
        FROM projection_threads
        WHERE thread_id = ${threadId}
      `;
      assert.deepEqual(threadRows, [{ latestTurnId: "turn-completed-status" }]);
    }),
  );

  it.effect("stores room agents, message authors, and the session slot holder", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const sql = yield* SqlClient.SqlClient;
      const createdAt = "2026-01-01T00:00:00.000Z";
      const threadId = ThreadId.make("thread-room");
      const astraId = ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d");

      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-room-project"),
        projectId: ProjectId.make("project-room"),
        title: "Room Project",
        workspaceRoot: "/tmp/project-room",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-room-thread"),
        threadId,
        projectId: ProjectId.make("project-room"),
        title: "Room",
        modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "fable-5-1" },
        interactionMode: "default",
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.participant.add",
        commandId: CommandId.make("cmd-room-add"),
        threadId,
        participant: {
          id: astraId,
          handle: "astra",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
        },
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-room-turn"),
        threadId,
        message: {
          messageId: MessageId.make("message-room-user"),
          role: "user",
          text: "review this",
          attachments: [],
        },
        participantId: astraId,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      // A provider status update that does not name the holder keeps it.
      yield* engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-room-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "full-access",
          activeTurnId: TurnId.make("turn-room"),
          lastError: null,
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
        createdAt: "2026-01-01T00:00:02.000Z",
      });
      yield* engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-room-reply"),
        threadId,
        messageId: MessageId.make("message-room-reply"),
        delta: "Looks right.",
        turnId: TurnId.make("turn-room"),
        createdAt: "2026-01-01T00:00:03.000Z",
      });

      const sessions = yield* sql<{ readonly participantId: string | null }>`
        SELECT participant_id AS "participantId"
        FROM projection_thread_sessions
        WHERE thread_id = ${threadId}
      `;
      assert.deepEqual(sessions, [{ participantId: astraId }]);

      const messages = yield* sql<{
        readonly messageId: string;
        readonly participantId: string | null;
      }>`
        SELECT message_id AS "messageId", participant_id AS "participantId"
        FROM projection_thread_messages
        WHERE thread_id = ${threadId}
        ORDER BY message_id ASC
      `;
      assert.deepEqual(messages, [
        { messageId: "message-room-reply", participantId: astraId },
        { messageId: "message-room-user", participantId: astraId },
      ]);

      const threads = yield* sql<{ readonly participants: string }>`
        SELECT participants FROM projection_threads WHERE thread_id = ${threadId}
      `;
      assert.equal(JSON.parse(threads[0]?.participants ?? "[]")[0]?.handle, "astra");

      // Both messages name astra as it was: the model the turn went to.
      const astraAsAsked = {
        [astraId]: {
          modelSelection: { instanceId: "codex", model: "gpt-6-astra" },
          handle: "astra",
          nameIndex: 1,
        },
      };
      const stampsOf = () =>
        sql<{ readonly messageId: string; readonly agentModels: string | null }>`
          SELECT message_id AS "messageId", agent_models AS "agentModels"
          FROM projection_thread_messages
          WHERE thread_id = ${threadId}
          ORDER BY message_id ASC
        `.pipe(
          Effect.map((rows) =>
            Object.fromEntries(
              rows.map((row) => [row.messageId, JSON.parse(row.agentModels ?? "null")]),
            ),
          ),
        );
      assert.deepEqual(yield* stampsOf(), {
        "message-room-reply": astraAsAsked,
        "message-room-user": astraAsAsked,
      });

      // Named and given a reasoning level, both kept on the rows; the thread's
      // own agent keeps its name on the thread.
      for (const [commandId, participantId, change] of [
        [
          "cmd-room-name-astra",
          astraId,
          { role: "Reviewer", modelOptions: [{ id: "reasoningEffort", value: "high" }] },
        ],
        ["cmd-room-name-own", null, { role: "Researcher" }],
        ["cmd-room-main-astra", astraId, { makeMain: true as const }],
      ] as const) {
        yield* engine.dispatch({
          type: "thread.participant.update",
          commandId: CommandId.make(commandId),
          threadId,
          participantId,
          ...change,
          createdAt: "2026-01-01T00:00:03.500Z",
        });
      }
      const named = yield* sql<{
        readonly participants: string;
        readonly agentRole: string | null;
        readonly mainParticipantId: string | null;
      }>`
        SELECT participants, agent_role AS "agentRole", main_participant_id AS "mainParticipantId"
        FROM projection_threads WHERE thread_id = ${threadId}
      `;
      const namedAstra = JSON.parse(named[0]?.participants ?? "[]")[0];
      assert.equal(namedAstra?.role, "Reviewer");
      assert.deepEqual(namedAstra?.modelSelection.options, [
        { id: "reasoningEffort", value: "high" },
      ]);
      assert.equal(named[0]?.agentRole, "Researcher");
      assert.equal(named[0]?.mainParticipantId, astraId);
      yield* engine.dispatch({
        type: "thread.participant.update",
        commandId: CommandId.make("cmd-room-main-own"),
        threadId,
        participantId: null,
        makeMain: true,
        createdAt: "2026-01-01T00:00:03.550Z",
      });
      const restoredMain = yield* sql<{ readonly mainParticipantId: string | null }>`
        SELECT main_participant_id AS "mainParticipantId"
        FROM projection_threads WHERE thread_id = ${threadId}
      `;
      assert.equal(restoredMain[0]?.mainParticipantId, null);
      // The reasoning picked since does not reach what astra already wrote,
      // even as more of it streams in.
      yield* engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-room-reply-more"),
        threadId,
        messageId: MessageId.make("message-room-reply"),
        delta: " Ship it.",
        turnId: TurnId.make("turn-room"),
        createdAt: "2026-01-01T00:00:03.600Z",
      });
      assert.deepEqual((yield* stampsOf())["message-room-reply"], astraAsAsked);

      // While astra works, the user asks the thread's own agent on the side.
      const sideTurnId = SideTurnId.make("0d9e8f7a-6b5c-4d3e-8f1a-2b3c4d5e6f70");
      yield* engine.dispatch({
        type: "thread.side-turn.start",
        commandId: CommandId.make("cmd-room-side"),
        threadId,
        sideTurnId,
        participantId: null,
        message: { messageId: MessageId.make("message-room-side"), role: "user", text: "why?" },
        createdAt: "2026-01-01T00:00:04.000Z",
      });
      yield* engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-room-side-answer"),
        threadId,
        messageId: MessageId.make("message-room-side-answer"),
        participantId: null,
        sideTurnId,
        completesTurn: false,
        createdAt: "2026-01-01T00:00:05.000Z",
      });
      const sideTurnRow = () =>
        sql<{ readonly sideTurn: string | null }>`
          SELECT side_turn AS "sideTurn" FROM projection_threads WHERE thread_id = ${threadId}
        `;
      const answering = yield* sideTurnRow();
      const ownModel = { instanceId: "claudeAgent", model: "fable-5-1" };
      // A row written while a thread ran one side answer at a time holds a
      // single object; it still reads, as a list of one.
      const stored = JSON.parse(answering[0]?.sideTurn ?? "null")[0];
      assert.deepEqual(
        yield* Schema.decodeUnknownEffect(ProjectionSideTurnsJson)(JSON.stringify(stored)),
        [stored],
      );
      // The column holds the live side answers as a list.
      assert.deepEqual(JSON.parse(answering[0]?.sideTurn ?? "null"), [
        {
          sideTurnId,
          participantId: null,
          messageId: "message-room-side",
          status: "starting",
          startedAt: "2026-01-01T00:00:04.000Z",
          modelSelection: ownModel,
        },
      ]);
      assert.deepEqual((yield* stampsOf())["message-room-side-answer"], {
        primary: { modelSelection: ownModel, nameIndex: 1 },
      });
      const sideMessages = yield* sql<{
        readonly messageId: string;
        readonly turnId: string | null;
      }>`
        SELECT message_id AS "messageId", turn_id AS "turnId"
        FROM projection_thread_messages
        WHERE side_turn_id = ${sideTurnId}
        ORDER BY message_id ASC
      `;
      assert.deepEqual(sideMessages, [
        { messageId: "message-room-side", turnId: null },
        { messageId: "message-room-side-answer", turnId: null },
      ]);

      yield* engine.dispatch({
        type: "thread.side-turn.settle",
        commandId: CommandId.make("cmd-room-side-settle"),
        threadId,
        sideTurnId,
        outcome: "completed",
        answerMessageId: MessageId.make("message-room-side-answer"),
        createdAt: "2026-01-01T00:00:06.000Z",
      });
      const settled = yield* sideTurnRow();
      assert.equal(settled[0]?.sideTurn ?? null, null);
      // Astra's working turn is untouched throughout.
      const stillWorking = yield* sql<{
        readonly participantId: string | null;
        readonly status: string;
      }>`
        SELECT participant_id AS "participantId", status
        FROM projection_thread_sessions
        WHERE thread_id = ${threadId}
      `;
      assert.deepEqual(stillWorking, [{ participantId: astraId, status: "running" }]);
    }),
  );

  it.effect("keeps a child thread's family and its parent's open requests through a rebuild", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const createdAt = "2026-10-04T10:00:00.000Z";
      const projectId = ProjectId.make("project-family");
      const parentId = ThreadId.make("thread-family-parent");
      const childId = ThreadId.make("thread-family-child");
      const callerTurn = TurnId.make("turn-family-parent");
      const requestId = ChildRequestId.make("request-family");
      const childMessageId = MessageId.make("message-family-child");
      const model = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus-5-5" };

      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-family-project"),
        projectId,
        title: "Family",
        workspaceRoot: "/tmp/project-family",
        defaultModelSelection: model,
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-family-parent"),
        threadId: parentId,
        projectId,
        title: "Ship the release",
        modelSelection: model,
        interactionMode: "default",
        runtimeMode: "auto-accept-edits",
        branch: null,
        worktreePath: null,
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-family-running"),
        threadId: parentId,
        session: {
          threadId: parentId,
          status: "running",
          providerName: "claudeAgent",
          runtimeMode: "auto-accept-edits",
          activeTurnId: callerTurn,
          lastError: null,
          updatedAt: createdAt,
        },
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.child.start",
        commandId: CommandId.make("cmd-family-start"),
        threadId: parentId,
        batchId: ChildRequestBatchId.make("batch-family"),
        from: { participantId: null },
        callerTurnId: callerTurn,
        mode: "auto",
        children: [
          {
            requestId,
            childThreadId: childId,
            childMessageId,
            launch: {
              title: "Write the changelog",
              prompt: "Write it.",
              modelSelection: model,
              runtimeMode: "auto-accept-edits",
              interactionMode: "default",
              reportBack: true,
              runSetup: false,
              workspace: { kind: "project_folder" },
            },
          },
        ],
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-family-child"),
        threadId: childId,
        projectId,
        title: "Write the changelog",
        modelSelection: model,
        interactionMode: "default",
        runtimeMode: "auto-accept-edits",
        branch: null,
        worktreePath: null,
        parentThreadId: parentId,
        parentTurnId: callerTurn,
        attachedToParent: true,
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-family-child-turn"),
        threadId: childId,
        message: { messageId: childMessageId, role: "user", text: "Write it.", attachments: [] },
        runtimeMode: "auto-accept-edits",
        interactionMode: "default",
        fromThread: { threadId: parentId, requestId, kind: "request" },
        createdAt: "2026-10-04T10:00:01.000Z",
      });

      // Read back from SQL, the way the engine rebuilds its read model at boot.
      const query = yield* ProjectionSnapshotQuery.pipe(
        Effect.provide(
          OrchestrationProjectionSnapshotQueryLive.pipe(
            Layer.provide(RepositoryIdentityResolverLive),
          ),
        ),
      );
      const readModel = yield* query.getCommandReadModel();
      const parent = readModel.threads.find((thread) => thread.id === parentId);
      const child = readModel.threads.find((thread) => thread.id === childId);
      assert.deepEqual(
        parent?.childRequests.open.map((request) => [request.requestId, request.status]),
        [[requestId, "running"]],
      );
      assert.equal(child?.parentThreadId, parentId);
      assert.equal(child?.parentTurnId, callerTurn);
      assert.equal(child?.attachedToParent, true);

      const shell = yield* query.getShellSnapshot();
      assert.equal(
        shell.threads.find((thread) => thread.id === parentId)?.awaitedChildThreadCount,
        1,
      );

      const detail = yield* query.getThreadDetailById(childId);
      assert.equal(
        detail._tag === "Some" ? detail.value.messages[0]?.fromThread?.kind : undefined,
        "request",
      );
    }),
  );

  it.effect("keeps an outside agent's label on its thread and its messages", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const createdAt = "2026-10-23T10:00:00.000Z";
      const projectId = ProjectId.make("project-outside");
      const threadId = ThreadId.make("thread-outside");
      const agent = { connectionId: OutsideAgentConnectionId.make("connection-1"), name: "Codex" };
      // The thread also keeps which known assistant started it, for its mark.
      const origin = { ...agent, assistant: "chatgpt" as const };
      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-outside-project"),
        projectId,
        title: "Outside",
        workspaceRoot: "/tmp/project-outside",
        defaultModelSelection: null,
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-outside-thread"),
        threadId,
        projectId,
        title: "Started from outside",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
        interactionMode: "default",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        outsideOrigin: origin,
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.turn.start",
        commandId: CommandId.make("cmd-outside-turn"),
        threadId,
        message: {
          messageId: MessageId.make("outside-message"),
          role: "user",
          text: "Go",
          attachments: [],
        },
        runtimeMode: "approval-required",
        interactionMode: "default",
        fromOutside: { ...agent, access: "start", maxRuntimeMode: "approval-required" },
        createdAt,
      });

      // Read back from SQL, the way the engine rebuilds its read model at boot.
      const query = yield* ProjectionSnapshotQuery.pipe(
        Effect.provide(
          OrchestrationProjectionSnapshotQueryLive.pipe(
            Layer.provide(RepositoryIdentityResolverLive),
          ),
        ),
      );
      const readModel = yield* query.getCommandReadModel();
      assert.deepEqual(
        readModel.threads.find((thread) => thread.id === threadId)?.outsideOrigin,
        origin,
      );
      const shell = yield* query.getShellSnapshot();
      const row = shell.threads.find((thread) => thread.id === threadId);
      assert.deepEqual(row?.outsideOrigin, origin);
      // The agent's message isn't the user's: nothing the user wrote yet.
      assert.equal(row?.latestUserMessageAt, null);
      const detail = yield* query.getThreadDetailById(threadId);
      assert.deepEqual(
        detail._tag === "Some" ? detail.value.messages[0]?.fromOutside : undefined,
        agent,
      );

      // The agent's own threads, read on their own: archived ones only when asked.
      const own = (includeArchived: boolean) =>
        query
          .listThreadShells({ outsideConnectionId: agent.connectionId, includeArchived })
          .pipe(Effect.map((shells) => shells.map((shell) => shell.id)));
      assert.deepEqual(yield* own(false), [threadId]);
      assert.deepEqual(
        yield* query.listThreadShells({
          outsideConnectionId: OutsideAgentConnectionId.make("connection-2"),
        }),
        [],
      );
      yield* engine.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("cmd-outside-archive"),
        threadId,
      });
      assert.deepEqual(yield* own(false), []);
      assert.deepEqual(yield* own(true), [threadId]);
    }),
  );

  it.effect(
    "takes a pull request on by number with its first switch, and keeps its switches on the thread row",
    () =>
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const sql = yield* SqlClient.SqlClient;
        const createdAt = "2026-01-01T00:00:00.000Z";
        const threadId = ThreadId.make("thread-linked-pull-request");
        const url = "https://github.com/acme/widgets/pull/294";

        yield* engine.dispatch({
          type: "project.create",
          commandId: CommandId.make("cmd-linked-project"),
          projectId: ProjectId.make("project-linked"),
          title: "Linked Project",
          workspaceRoot: "/tmp/project-linked",
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          createdAt,
        });
        yield* engine.dispatch({
          type: "thread.create",
          commandId: CommandId.make("cmd-linked-thread"),
          threadId,
          projectId: ProjectId.make("project-linked"),
          title: "Linked Thread",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: "default",
          runtimeMode: "approval-required",
          branch: null,
          worktreePath: null,
          createdAt,
        });
        // The first switch set on a pull request the thread does not hold by
        // number yet takes it on; the next one finds it there.
        yield* engine.dispatch({
          type: "thread.pull-request-automation.set",
          commandId: CommandId.make("cmd-linked-merge"),
          threadId,
          pullRequestNumber: 294,
          pullRequestUrl: url,
          autoMerge: "squash",
        });
        yield* engine.dispatch({
          type: "thread.pull-request-automation.set",
          commandId: CommandId.make("cmd-linked-fix"),
          threadId,
          pullRequestNumber: 294,
          autoFix: true,
        });

        const threadRows = yield* sql<{
          readonly linkedPullRequests: string;
          readonly pullRequestAutoMerge: string | null;
        }>`
        SELECT
          linked_pull_requests AS "linkedPullRequests",
          pull_request_auto_merge AS "pullRequestAutoMerge"
        FROM projection_threads
        WHERE thread_id = ${threadId}
      `;
        assert.deepEqual(threadRows, [
          {
            linkedPullRequests: JSON.stringify([
              { number: 294, url, autoFix: true, autoMerge: "squash" },
            ]),
            pullRequestAutoMerge: null,
          },
        ]);
      }),
  );

  it.effect("keeps the pull request rows a user closed when the shell is read back", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const createdAt = "2026-01-01T00:00:00.000Z";
      const threadId = ThreadId.make("thread-dismissed-pull-requests");

      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-dismissed-project"),
        projectId: ProjectId.make("project-dismissed"),
        title: "Dismissed Project",
        workspaceRoot: "/tmp/project-dismissed",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-dismissed-thread"),
        threadId,
        projectId: ProjectId.make("project-dismissed"),
        title: "Dismissed Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: "default",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      });
      const dismiss = (id: string, number: number, dismissed: boolean) =>
        engine.dispatch({
          type: "thread.pull-request.dismiss",
          commandId: CommandId.make(id),
          threadId,
          number,
          dismissed,
        });
      yield* dismiss("cmd-dismiss-294", 294, true);
      yield* dismiss("cmd-dismiss-301", 301, true);
      yield* dismiss("cmd-restore-294", 294, false);

      // Read back from SQL, the way a restarted server answers the app.
      const query = yield* ProjectionSnapshotQuery.pipe(
        Effect.provide(
          OrchestrationProjectionSnapshotQueryLive.pipe(
            Layer.provide(RepositoryIdentityResolverLive),
          ),
        ),
      );
      const shellThread = (yield* query.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.deepEqual(shellThread?.dismissedPullRequests, [301]);
      // Closing a row is not work on the thread, so the sidebar order holds.
      assert.equal(shellThread?.updatedAt, createdAt);
      const readModelThread = (yield* query.getCommandReadModel()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.deepEqual(readModelThread?.dismissedPullRequests, [301]);

      yield* dismiss("cmd-restore-301", 301, false);
      const restored = (yield* query.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.equal(restored?.dismissedPullRequests, undefined);
    }),
  );

  it.effect("keeps a closed error closed in every read until the error changes", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const createdAt = "2026-01-01T00:00:00.000Z";
      const threadId = ThreadId.make("thread-dismissed-error");
      const offline = "API Error: Can't reach the API server (ENOTFOUND)";

      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-error-project"),
        projectId: ProjectId.make("project-error"),
        title: "Error Project",
        workspaceRoot: "/tmp/project-error",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-error-thread"),
        threadId,
        projectId: ProjectId.make("project-error"),
        title: "Error Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: "default",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      });
      const setSession = (id: string, status: "error" | "stopped", lastError: string) =>
        engine.dispatch({
          type: "thread.session.set",
          commandId: CommandId.make(id),
          threadId,
          session: {
            threadId,
            status,
            providerName: "codex",
            runtimeMode: "approval-required",
            activeTurnId: null,
            lastError,
            updatedAt: createdAt,
          },
          createdAt,
        });
      yield* setSession("cmd-error-failed", "error", offline);
      yield* engine.dispatch({
        type: "thread.error.dismiss",
        commandId: CommandId.make("cmd-error-dismiss"),
        threadId,
        lastError: offline,
        lastErrorAt: createdAt,
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      // The session stopping later carries the same error.
      yield* setSession("cmd-error-stopped", "stopped", offline);

      // Read back from SQL, the way a restarted server answers the app.
      const query = yield* ProjectionSnapshotQuery.pipe(
        Effect.provide(
          OrchestrationProjectionSnapshotQueryLive.pipe(
            Layer.provide(RepositoryIdentityResolverLive),
          ),
        ),
      );
      const reads = Effect.gen(function* () {
        const shell = (yield* query.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        );
        const shellById = Option.getOrUndefined(yield* query.getThreadShellById(threadId));
        const detail = Option.getOrUndefined(yield* query.getThreadDetailById(threadId));
        const readModel = (yield* query.getCommandReadModel()).threads.find(
          (thread) => thread.id === threadId,
        );
        return [shell, shellById, detail, readModel].map(
          (thread) => thread?.session?.lastErrorDismissedAt ?? null,
        );
      });
      assert.deepEqual(yield* reads, Array(4).fill("2026-01-01T00:00:01.000Z"));

      yield* setSession("cmd-error-new", "error", "Turn failed");
      assert.deepEqual(yield* reads, Array(4).fill(null));
    }),
  );

  it.effect("keeps a provider diff placeholder from completing the active turn projection", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const sql = yield* SqlClient.SqlClient;
      const createdAt = "2026-01-01T00:00:00.000Z";
      const placeholderAt = "2026-01-01T00:00:02.000Z";
      const completedAt = "2026-01-01T00:00:05.000Z";
      const threadId = ThreadId.make("thread-provider-diff-placeholder");
      const turnId = TurnId.make("turn-provider-diff-placeholder");

      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-provider-diff-placeholder-project"),
        projectId: ProjectId.make("project-provider-diff-placeholder"),
        title: "Provider Diff Placeholder Project",
        workspaceRoot: "/tmp/project-provider-diff-placeholder",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-provider-diff-placeholder-thread"),
        threadId,
        projectId: ProjectId.make("project-provider-diff-placeholder"),
        title: "Provider Diff Placeholder Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: "default",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-provider-diff-placeholder-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      yield* engine.dispatch({
        type: "thread.message.assistant.delta",
        commandId: CommandId.make("cmd-provider-diff-placeholder-assistant-delta"),
        threadId,
        messageId: MessageId.make("assistant-provider-diff-placeholder"),
        turnId,
        delta: "Intermediate progress update",
        createdAt: placeholderAt,
      });
      yield* engine.dispatch({
        type: "thread.message.assistant.complete",
        commandId: CommandId.make("cmd-provider-diff-placeholder-assistant-complete"),
        threadId,
        messageId: MessageId.make("assistant-provider-diff-placeholder"),
        turnId,
        completesTurn: false,
        createdAt: placeholderAt,
      });

      const assistantSegmentTurnRows = yield* sql<{
        readonly state: string;
        readonly completedAt: string | null;
        readonly assistantMessageId: string | null;
      }>`
        SELECT
          state,
          completed_at AS "completedAt",
          assistant_message_id AS "assistantMessageId"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND turn_id = ${turnId}
      `;
      assert.deepEqual(assistantSegmentTurnRows, [
        {
          state: "running",
          completedAt: null,
          assistantMessageId: "assistant-provider-diff-placeholder",
        },
      ]);

      yield* engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-provider-diff-placeholder"),
        threadId,
        turnId,
        completedAt: placeholderAt,
        checkpointRef: CheckpointRef.make("provider-diff:evt-provider-diff-placeholder"),
        status: "missing",
        files: [
          {
            path: "apps/web/src/components/usage/UsageView.tsx",
            kind: "modified",
            additions: 12,
            deletions: 3,
          },
        ],
        assistantMessageId: MessageId.make("assistant-provider-diff-placeholder"),
        checkpointTurnCount: 1,
        completesTurn: false,
        createdAt: placeholderAt,
      });

      const placeholderTurnRows = yield* sql<{
        readonly state: string;
        readonly completedAt: string | null;
        readonly checkpointStatus: string | null;
        readonly checkpointFilesJson: string;
      }>`
        SELECT
          state,
          completed_at AS "completedAt",
          checkpoint_status AS "checkpointStatus",
          checkpoint_files_json AS "checkpointFilesJson"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND turn_id = ${turnId}
      `;
      assert.equal(placeholderTurnRows[0]?.state, "running");
      assert.equal(placeholderTurnRows[0]?.completedAt, null);
      assert.equal(placeholderTurnRows[0]?.checkpointStatus, "missing");
      assert.deepEqual(JSON.parse(placeholderTurnRows[0]?.checkpointFilesJson ?? "[]"), [
        {
          path: "apps/web/src/components/usage/UsageView.tsx",
          kind: "modified",
          additions: 12,
          deletions: 3,
        },
      ]);

      yield* engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-provider-diff-terminal"),
        threadId,
        turnId,
        completedAt,
        checkpointRef: CheckpointRef.make(
          "refs/threadlines/checkpoints/thread-provider-diff-placeholder/turn/1",
        ),
        status: "ready",
        files: [
          {
            path: "apps/web/src/components/usage/UsageView.tsx",
            kind: "modified",
            additions: 14,
            deletions: 3,
          },
        ],
        threadDiffStat: { additions: 14, deletions: 3 },
        assistantMessageId: MessageId.make("assistant-provider-diff-placeholder"),
        checkpointTurnCount: 1,
        completesTurn: true,
        createdAt: completedAt,
      });

      // A provider placeholder that lands after the real capture is ignored,
      // as the in-memory projector and the web store ignore it; otherwise a
      // reload would bring back its stale files and drop the measurement.
      yield* engine.dispatch({
        type: "thread.turn.diff.complete",
        commandId: CommandId.make("cmd-provider-diff-late-placeholder"),
        threadId,
        turnId,
        completedAt,
        checkpointRef: CheckpointRef.make("provider-diff:evt-provider-diff-late-placeholder"),
        status: "missing",
        files: [
          {
            path: "apps/web/src/components/usage/UsageView.tsx",
            kind: "modified",
            additions: 12,
            deletions: 3,
          },
        ],
        assistantMessageId: MessageId.make("assistant-provider-diff-placeholder"),
        checkpointTurnCount: 1,
        completesTurn: false,
        createdAt: completedAt,
      });

      const completedTurnRows = yield* sql<{
        readonly state: string;
        readonly completedAt: string | null;
        readonly checkpointStatus: string | null;
        readonly threadDiffStatJson: string | null;
      }>`
        SELECT
          state,
          completed_at AS "completedAt",
          checkpoint_status AS "checkpointStatus",
          checkpoint_thread_diff_stat_json AS "threadDiffStatJson"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND turn_id = ${turnId}
      `;
      assert.deepEqual(completedTurnRows, [
        {
          state: "completed",
          completedAt,
          checkpointStatus: "ready",
          threadDiffStatJson: '{"additions":14,"deletions":3}',
        },
      ]);

      const threadRows = yield* sql<{ readonly latestTurnId: string | null }>`
        SELECT latest_turn_id AS "latestTurnId"
        FROM projection_threads
        WHERE thread_id = ${threadId}
      `;
      assert.deepEqual(threadRows, [{ latestTurnId: "turn-provider-diff-placeholder" }]);
    }),
  );

  it.effect("interrupts an unfinished latest turn when its session stops", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const sql = yield* SqlClient.SqlClient;
      const createdAt = "2026-01-01T00:00:00.000Z";
      const stoppedAt = "2026-01-01T00:00:02.000Z";
      const threadId = ThreadId.make("thread-stopped-running-turn");
      const turnId = TurnId.make("turn-stopped-running-turn");

      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-stopped-running-turn-project"),
        projectId: ProjectId.make("project-stopped-running-turn"),
        title: "Stopped Running Turn Project",
        workspaceRoot: "/tmp/project-stopped-running-turn",
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-stopped-running-turn-thread"),
        threadId,
        projectId: ProjectId.make("project-stopped-running-turn"),
        title: "Stopped Running Turn Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        interactionMode: "default",
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt,
      });
      yield* engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-stopped-running-turn-running"),
        threadId,
        session: {
          threadId,
          status: "running",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: turnId,
          lastError: null,
          updatedAt: "2026-01-01T00:00:01.000Z",
        },
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      yield* engine.dispatch({
        type: "thread.session.set",
        commandId: CommandId.make("cmd-stopped-running-turn-stopped"),
        threadId,
        session: {
          threadId,
          status: "stopped",
          providerName: "codex",
          runtimeMode: "approval-required",
          activeTurnId: null,
          lastError: null,
          updatedAt: stoppedAt,
        },
        createdAt: stoppedAt,
      });

      const turnRows = yield* sql<{
        readonly state: string;
        readonly completedAt: string | null;
      }>`
        SELECT
          state,
          completed_at AS "completedAt"
        FROM projection_turns
        WHERE thread_id = ${threadId}
          AND turn_id = ${turnId}
      `;
      assert.deepEqual(turnRows, [{ state: "interrupted", completedAt: stoppedAt }]);
    }),
  );

  // A project and an empty Claude thread for the workflow and composer tests.
  const createClaudeThread = (engine: OrchestrationEngineShape, key: string) =>
    Effect.gen(function* () {
      const projectId = ProjectId.make(`project-${key}`);
      const threadId = ThreadId.make(`thread-${key}`);
      yield* engine.dispatch({
        type: "project.create",
        commandId: CommandId.make(`cmd-${key}-project`),
        projectId,
        title: key,
        workspaceRoot: `/tmp/project-${key}`,
        defaultModelSelection: null,
        createdAt: "2026-05-01T00:00:00.000Z",
      });
      yield* engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`cmd-${key}-thread`),
        threadId,
        projectId,
        title: key,
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-4-6",
        },
        interactionMode: "default",
        runtimeMode: "full-access",
        branch: null,
        worktreePath: null,
        createdAt: "2026-05-01T00:00:00.000Z",
      });
      return threadId;
    });

  const recordWorkflowRun = (
    engine: OrchestrationEngineShape,
    threadId: ThreadId,
    commandKey: string,
    patch: OrchestrationWorkflowRunPatch,
    createdAt: string,
  ) =>
    engine.dispatch({
      type: "thread.workflow-run.record",
      commandId: CommandId.make(`cmd-${commandKey}`),
      threadId,
      patch,
      createdAt,
    });

  it.effect("keeps a thread's workflow runs and reads them back in every snapshot", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const query = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* createClaudeThread(engine, "workflow-roster");
      const owner = {
        participantId: null,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      };

      yield* recordWorkflowRun(
        engine,
        threadId,
        "workflow-roster-a-1",
        {
          taskId: "task-a",
          name: "audit",
          status: "running",
          startedAt: "2026-05-01T00:00:01.000Z",
          turnId: TurnId.make("turn-1"),
          owner,
          agents: [
            { index: 0, label: "scan:a", state: "running" },
            { index: 1, label: "scan:b", state: "queued" },
          ],
        },
        "2026-05-01T00:00:01.000Z",
      );
      // Only what changed: the stored run is folded, not replaced.
      yield* recordWorkflowRun(
        engine,
        threadId,
        "workflow-roster-a-2",
        { taskId: "task-a", agents: [{ index: 0, label: "scan:a", state: "done" }] },
        "2026-05-01T00:00:02.000Z",
      );
      yield* recordWorkflowRun(
        engine,
        threadId,
        "workflow-roster-b",
        {
          taskId: "task-b",
          status: "completed",
          startedAt: "2026-05-01T00:00:03.000Z",
          turnId: TurnId.make("turn-1"),
          owner,
          endedAt: "2026-05-01T00:00:04.000Z",
        },
        "2026-05-01T00:00:03.000Z",
      );
      // A run written by a newer build no longer decodes: it is skipped, not
      // fatal to the snapshot.
      yield* sql`
        INSERT INTO projection_thread_workflow_runs (
          thread_id, task_id, turn_id, status, started_at, run_json, event_sequence, updated_at
        )
        VALUES (
          ${threadId}, 'task-future', NULL, 'running', '2026-05-01T00:00:05.000Z',
          '{"taskId":"task-future","status":"paused-by-a-newer-build"}', NULL,
          '2026-05-01T00:00:05.000Z'
        )
      `;

      const runsOf = (threads: ReadonlyArray<OrchestrationThread>) =>
        threads
          .find((thread) => thread.id === threadId)
          ?.workflowRuns?.map((run) => ({
            taskId: run.taskId,
            status: run.status,
            owner: run.owner,
            agents: run.agents.map((agent) => [agent.index, agent.state]),
          }));
      const expected: ReturnType<typeof runsOf> = [
        {
          taskId: "task-a",
          status: "running",
          owner,
          agents: [
            [0, "done"],
            [1, "queued"],
          ],
        },
        { taskId: "task-b", status: "completed", owner, agents: [] },
      ];
      const detail = yield* query.getThreadDetailById(threadId);
      assert.deepEqual(runsOf(Option.toArray(detail)), expected);
      assert.deepEqual(runsOf((yield* query.getSnapshot()).threads), expected);
      // The decider's model keeps only live runs: Stop and the revert guard.
      assert.deepEqual(
        runsOf((yield* query.getCommandReadModel()).threads),
        expected?.filter((run) => run.status === "running"),
      );

      const running = (yield* query.listRunningWorkflowRuns()).filter(
        (entry) => entry.threadId === threadId,
      );
      assert.deepEqual(
        running.map((entry) => entry.run.taskId),
        ["task-a"],
      );
    }),
  );

  it.effect("drops the workflow runs of the turns a revert took back", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const query = yield* ProjectionSnapshotQuery;
      const threadId = yield* createClaudeThread(engine, "workflow-revert");

      for (const turnCount of [1, 2]) {
        const turnId = TurnId.make(`turn-${turnCount}`);
        const createdAt = `2026-05-01T00:00:0${turnCount}.000Z`;
        yield* recordWorkflowRun(
          engine,
          threadId,
          `workflow-revert-run-${turnCount}`,
          {
            taskId: `task-turn-${turnCount}`,
            status: "running",
            startedAt: createdAt,
            turnId,
            owner: { participantId: null },
          },
          createdAt,
        );
        yield* engine.dispatch({
          type: "thread.turn.diff.complete",
          commandId: CommandId.make(`cmd-workflow-revert-checkpoint-${turnCount}`),
          threadId,
          turnId,
          completedAt: createdAt,
          checkpointRef: CheckpointRef.make(
            `refs/threadlines/checkpoints/${threadId}/turn/${turnCount}`,
          ),
          status: "ready",
          files: [],
          checkpointTurnCount: turnCount,
          completesTurn: true,
          createdAt,
        });
      }
      yield* engine.dispatch({
        type: "thread.revert.complete",
        commandId: CommandId.make("cmd-workflow-revert"),
        threadId,
        turnCount: 1,
        createdAt: "2026-05-01T00:00:09.000Z",
      });

      const detail = yield* query.getThreadDetailById(threadId);
      assert.deepEqual(
        Option.getOrUndefined(detail)?.workflowRuns?.map((run) => run.taskId),
        ["task-turn-1"],
      );
    }),
  );

  it.effect(
    "remembers which words of a user message the user typed, how they sent it, and from where",
    () =>
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const query = yield* ProjectionSnapshotQuery;
        const threadId = yield* createClaudeThread(engine, "composer");
        const phone = { kind: "phone", name: "iPhone", os: "iOS" } as const;

        const brought = [{ start: 0, end: 4 }];
        for (const [key, composer, sentFrom, pastedRanges] of [
          ["typed", "typed", phone, brought],
          ["plain", "plain", undefined, undefined],
          ["automation", undefined, undefined, undefined],
        ] as const) {
          yield* engine.dispatch({
            type: "thread.turn.start",
            commandId: CommandId.make(`cmd-composer-${key}`),
            threadId,
            message: {
              messageId: MessageId.make(`message-composer-${key}`),
              role: "user",
              text: `sent ${key}`,
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            ...(composer !== undefined ? { composer } : {}),
            ...(sentFrom !== undefined ? { sentFrom } : {}),
            ...(pastedRanges !== undefined ? { pastedRanges } : {}),
            createdAt: "2026-05-01T00:00:01.000Z",
          });
        }

        const composersOf = (threads: ReadonlyArray<OrchestrationThread>) =>
          Object.fromEntries(
            (threads.find((thread) => thread.id === threadId)?.messages ?? []).map((message) => [
              message.id,
              [message.composer ?? null, message.sentFrom ?? null, message.pastedRanges ?? null],
            ]),
          );
        const expected: ReturnType<typeof composersOf> = {
          "message-composer-typed": ["typed", phone, brought],
          "message-composer-plain": ["plain", null, null],
          "message-composer-automation": [null, null, null],
        };
        assert.deepEqual(
          composersOf(Option.toArray(yield* query.getThreadDetailById(threadId))),
          expected,
        );
        assert.deepEqual(composersOf((yield* query.getSnapshot()).threads), expected);
        assert.deepEqual(composersOf((yield* query.getCommandReadModel()).threads), expected);
      }),
  );

  it.effect("reads agents' settings changes back as the live fold left them", () =>
    Effect.gen(function* () {
      const engine = yield* OrchestrationEngineService;
      const query = yield* ProjectionSnapshotQuery;
      const threadId = yield* createClaudeThread(engine, "settings-change");
      const turnId = TurnId.make("turn-settings");
      const createdAt = "2026-05-01T00:00:01.000Z";
      const request = (id: string, participantId: ThreadParticipantId | null) =>
        engine.dispatch({
          type: "thread.settings-change.request",
          commandId: CommandId.make(`cmd-settings-${id}`),
          threadId,
          requestId: SettingsChangeRequestId.make(id),
          participantId,
          turnId,
          changes: [
            { place: "general.streamReplies", value: false, from: true },
            { place: "appearance.theme", value: "light" },
          ],
          createdAt,
        });
      const settle = (id: string, ending: "changed" | "declined", claimId?: string) =>
        engine.dispatch({
          type: "thread.settings-change.settle",
          commandId: CommandId.make(`cmd-settings-settle-${id}`),
          threadId,
          requestId: SettingsChangeRequestId.make(id),
          ending,
          ...(claimId !== undefined ? { claimId } : {}),
          createdAt,
        });
      const shellOf = Effect.map(query.getShellSnapshot(), (shell) =>
        shell.threads.find((thread) => thread.id === threadId),
      );

      yield* request("settings-own", null);
      yield* request("settings-reviewer", ThreadParticipantId.make("reviewer"));
      const waiting = yield* shellOf;
      assert.isTrue(waiting?.pendingSettingsChange);
      assert.isTrue(waiting?.hasPendingApprovals);

      yield* engine.dispatch({
        type: "thread.settings-change.claim",
        commandId: CommandId.make("cmd-settings-claim"),
        threadId,
        requestId: SettingsChangeRequestId.make("settings-reviewer"),
        claim: { claimId: "claim-1", deviceLabel: "iPhone" },
        createdAt,
      });
      yield* settle("settings-reviewer", "changed", "claim-1");
      yield* engine.dispatch({
        type: "thread.settings-change.report-device",
        commandId: CommandId.make("cmd-settings-report"),
        threadId,
        requestId: SettingsChangeRequestId.make("settings-reviewer"),
        claimId: "claim-1",
        device: { applied: ["appearance.theme"], failed: [] },
        createdAt,
      });
      yield* settle("settings-own", "declined");
      yield* engine.dispatch({
        type: "thread.settings-change.deliver-notes",
        commandId: CommandId.make("cmd-settings-notes"),
        threadId,
        requestIds: [SettingsChangeRequestId.make("settings-own")],
        createdAt,
      });
      const answered = yield* shellOf;
      assert.isFalse(answered?.pendingSettingsChange);
      assert.isFalse(answered?.hasPendingApprovals);

      // The in-memory projector over the stored events is what a live
      // subscriber folds; every SQL read must decode the same requests.
      const events = yield* Stream.runCollect(engine.readEvents(0));
      let live = createEmptyReadModel(createdAt);
      for (const event of events) live = yield* projectEvent(live, event);
      const requestsOf = (threads: ReadonlyArray<OrchestrationThread>) =>
        threads.find((thread) => thread.id === threadId)?.settingsRequests;
      const folded = requestsOf(live.threads);
      assert.deepEqual(
        folded?.map((entry) => [String(entry.requestId), entry.status, entry.noted, entry.device]),
        [
          ["settings-own", "declined", true, undefined],
          ["settings-reviewer", "changed", false, { applied: ["appearance.theme"], failed: [] }],
        ],
      );
      assert.deepEqual(
        requestsOf(Option.toArray(yield* query.getThreadDetailById(threadId))),
        folded,
      );
      assert.deepEqual(requestsOf((yield* query.getSnapshot()).threads), folded);
      assert.deepEqual(requestsOf((yield* query.getCommandReadModel()).threads), folded);
    }),
  );

  it.effect(
    "reads agents' key requests back as the live fold left them, with the saved answer's message",
    () =>
      Effect.gen(function* () {
        const engine = yield* OrchestrationEngineService;
        const query = yield* ProjectionSnapshotQuery;
        const threadId = yield* createClaudeThread(engine, "secret-request");
        const turnId = TurnId.make("turn-secrets");
        const createdAt = "2026-05-01T00:00:01.000Z";
        const claim = { claimId: "claim-1", deviceLabel: "iPhone" };
        const request = (id: string, name: string) =>
          engine.dispatch({
            type: "thread.secret-request.request",
            commandId: CommandId.make(`cmd-secret-${id}`),
            threadId,
            requestId: SecretRequestId.make(id),
            participantId: null,
            turnId,
            name,
            reason: "To run the checkout tests.",
            use: { kind: "commands" },
            replaces: false,
            createdAt,
          });
        const shellOf = Effect.map(query.getShellSnapshot(), (shell) =>
          shell.threads.find((thread) => thread.id === threadId),
        );

        yield* request("secret-saved", "STRIPE_SECRET_KEY");
        yield* request("secret-declined", "GITHUB_TOKEN");
        const waiting = yield* shellOf;
        assert.isTrue(waiting?.pendingSecretRequest);
        assert.isTrue(waiting?.hasPendingApprovals);

        yield* engine.dispatch({
          type: "thread.secret-request.claim",
          commandId: CommandId.make("cmd-secret-claim"),
          threadId,
          requestId: SecretRequestId.make("secret-saved"),
          claim,
          createdAt,
        });
        yield* engine.dispatch({
          type: "thread.secret-request.settle",
          commandId: CommandId.make("cmd-secret-settle-saved"),
          threadId,
          requestId: SecretRequestId.make("secret-saved"),
          ending: "saved",
          claim,
          savedAt: createdAt,
          expiresAt: "2026-05-02T00:00:01.000Z",
          message: {
            messageId: MessageId.make("secret-answer:secret-saved"),
            text: "I saved STRIPE_SECRET_KEY for your commands in a private file.",
          },
          createdAt,
        });
        yield* engine.dispatch({
          type: "thread.secret-request.settle",
          commandId: CommandId.make("cmd-secret-settle-declined"),
          threadId,
          requestId: SecretRequestId.make("secret-declined"),
          ending: "declined",
          claim: { claimId: "claim-2", deviceLabel: "iPhone" },
          createdAt,
        });
        const answered = yield* shellOf;
        assert.isFalse(answered?.pendingSecretRequest);
        assert.isFalse(answered?.hasPendingApprovals);

        // The saved answer reached the agent as its own message (queued on an
        // idle thread), and the declined one waits as a note.
        const detail = Option.getOrUndefined(yield* query.getThreadDetailById(threadId));
        const queued = (detail?.queuedFollowUps ?? []).map((entry) => String(entry.messageId));
        const sent = (detail?.messages ?? []).map((message) => String(message.id));
        assert.include([...queued, ...sent], "secret-answer:secret-saved");

        const events = yield* Stream.runCollect(engine.readEvents(0));
        let live = createEmptyReadModel(createdAt);
        for (const event of events) live = yield* projectEvent(live, event);
        const requestsOf = (threads: ReadonlyArray<OrchestrationThread>) =>
          threads.find((thread) => thread.id === threadId)?.secretRequests;
        const folded = requestsOf(live.threads);
        assert.deepEqual(
          folded?.map((entry) => [String(entry.requestId), entry.status, entry.noted]),
          [
            ["secret-saved", "saved", true],
            ["secret-declined", "declined", false],
          ],
        );
        assert.deepEqual(
          requestsOf(Option.toArray(yield* query.getThreadDetailById(threadId))),
          folded,
        );
        assert.deepEqual(requestsOf((yield* query.getSnapshot()).threads), folded);
        assert.deepEqual(requestsOf((yield* query.getCommandReadModel()).threads), folded);
        assert.deepEqual(
          (yield* query.listSecretRequests()).find((row) => row.threadId === threadId)
            ?.secretRequests,
          folded,
        );
      }),
  );
});

it.effect("keeps first transcript event order after clock rollback, updates, and restart", () =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig;
    const persistence = makeSqlitePersistenceLive(dbPath);
    const makeLayer = () =>
      Layer.mergeAll(
        OrchestrationProjectionPipelineLive,
        OrchestrationProjectionSnapshotQueryLive,
      ).pipe(
        Layer.provideMerge(OrchestrationEventStoreLive),
        Layer.provide(RepositoryIdentityResolverLive),
        Layer.provideMerge(persistence),
      );
    const threadId = ThreadId.make("thread-clock");
    const projectId = ProjectId.make("project-clock");
    const before = "2026-09-05T15:00:00.000Z";
    const after = "2026-09-05T14:00:00.000Z";
    const envelope = (id: string, occurredAt: string) => ({
      eventId: EventId.make(id),
      aggregateKind: "thread" as const,
      aggregateId: threadId,
      occurredAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
    });
    yield* Effect.gen(function* () {
      const store = yield* OrchestrationEventStore;
      const pipeline = yield* OrchestrationProjectionPipeline;
      yield* store.append({
        ...envelope("clock-project", before),
        type: "project.created",
        aggregateKind: "project",
        aggregateId: projectId,
        payload: {
          projectId,
          title: "Clock",
          workspaceRoot: "/tmp/clock",
          defaultModelSelection: null,
          scripts: [],
          createdAt: before,
          updatedAt: before,
        },
      });
      yield* store.append({
        ...envelope("clock-thread", before),
        type: "thread.created",
        payload: {
          threadId,
          projectId,
          title: "Clock",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          createdAt: before,
          updatedAt: before,
        },
      });
      yield* store.append({
        ...envelope("clock-user", before),
        type: "thread.message-sent",
        payload: {
          threadId,
          messageId: MessageId.make("user-clock"),
          role: "user",
          text: "hello",
          turnId: null,
          streaming: false,
          createdAt: before,
          updatedAt: before,
        },
      });
      yield* store.append({
        ...envelope("clock-tool", after),
        type: "thread.activity-appended",
        payload: {
          threadId,
          activity: {
            id: EventId.make("tool-clock"),
            tone: "tool",
            kind: "tool.started",
            summary: "tool",
            payload: {
              itemType: "collab_agent_tool_call",
              data: {
                subagentLiveText: "Reading files",
                item: {
                  id: "spawn-clock",
                  tool: "spawnAgent",
                  status: "inProgress",
                  agentThreadId: "agent-clock",
                },
              },
            },
            turnId: null,
            sequence: 900,
            createdAt: after,
          },
        },
      });
      yield* store.append({
        ...envelope("clock-assistant", after),
        type: "thread.message-sent",
        payload: {
          threadId,
          messageId: MessageId.make("assistant-clock"),
          role: "assistant",
          text: "reply",
          turnId: null,
          streaming: true,
          createdAt: after,
          updatedAt: after,
        },
      });
      const proposedPlan = {
        id: "plan-clock",
        turnId: null,
        planMarkdown: "plan",
        implementedAt: null,
        implementationThreadId: null,
        dismissedAt: null,
        createdAt: after,
        updatedAt: after,
      };
      yield* store.append({
        ...envelope("clock-plan", after),
        type: "thread.proposed-plan-upserted",
        payload: { threadId, proposedPlan },
      });
      yield* store.append({
        ...envelope("clock-tool-update", after),
        type: "thread.activity-appended",
        payload: {
          threadId,
          activity: {
            id: EventId.make("tool-clock"),
            tone: "tool",
            kind: "tool.completed",
            summary: "done",
            payload: {
              itemType: "collab_agent_tool_call",
              data: {
                item: {
                  id: "spawn-clock",
                  tool: "spawnAgent",
                  status: "completed",
                  agentThreadId: "agent-clock",
                  agentsStates: { "agent-clock": { status: "completed", message: "Done" } },
                },
              },
            },
            turnId: null,
            sequence: 901,
            createdAt: after,
          },
        },
      });
      yield* store.append({
        ...envelope("clock-assistant-update", after),
        type: "thread.message-sent",
        payload: {
          threadId,
          messageId: MessageId.make("assistant-clock"),
          role: "assistant",
          text: "reply complete",
          turnId: null,
          streaming: false,
          createdAt: after,
          updatedAt: after,
        },
      });
      yield* store.append({
        ...envelope("clock-plan-update", after),
        type: "thread.proposed-plan-upserted",
        payload: { threadId, proposedPlan: { ...proposedPlan, planMarkdown: "plan updated" } },
      });
      yield* pipeline.bootstrap;
    }).pipe(Effect.provide(makeLayer()));
    yield* Effect.gen(function* () {
      const pipeline = yield* OrchestrationProjectionPipeline;
      const query = yield* ProjectionSnapshotQuery;
      yield* pipeline.bootstrap;
      const fullSnapshot = yield* query.getSnapshot();
      assert.deepStrictEqual(
        fullSnapshot.threads
          .find((thread) => thread.id === threadId)
          ?.subagents?.map((agent) => [
            agent.id,
            agent.resultEventSequence,
            agent.liveEventSequence,
          ]),
        [["agent-clock", 7, 4]],
      );
      assert.deepStrictEqual(
        fullSnapshot.threads
          .find((thread) => thread.id === threadId)
          ?.activities.map((activity) => [activity.id, activity.eventSequence, activity.sequence]),
        [[EventId.make("tool-clock"), 4, 901]],
      );
      for (const snapshot of [fullSnapshot, yield* query.getCommandReadModel()]) {
        const thread = snapshot.threads.find((entry) => entry.id === threadId);
        assert.ok(thread);
        assert.deepStrictEqual(
          thread.messages.map((message) => [message.id, message.eventSequence, message.createdAt]),
          [
            ["user-clock", 3, before],
            ["assistant-clock", 5, after],
          ],
        );
        assert.strictEqual(thread.messages[1]?.text, "reply complete");
        assert.deepStrictEqual(
          thread.proposedPlans.map((plan) => [plan.id, plan.eventSequence, plan.planMarkdown]),
          [["plan-clock", 6, "plan updated"]],
        );
      }
    }).pipe(Effect.provide(makeLayer()));
  }).pipe(
    Effect.provide(
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "threadlines-clock-restart-" }),
        NodeServices.layer,
      ),
    ),
  ),
);

it.effect("keeps where the user put threads, and their order, after reopening SQLite", () =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig;
    const makeLayer = () =>
      Layer.mergeAll(
        OrchestrationProjectionPipelineLive,
        OrchestrationProjectionSnapshotQueryLive,
      ).pipe(
        Layer.provideMerge(OrchestrationEventStoreLive),
        Layer.provide(RepositoryIdentityResolverLive),
        Layer.provideMerge(makeSqlitePersistenceLive(dbPath)),
      );
    const parent = ThreadId.make("placement-parent");
    const child = ThreadId.make("placement-child");
    const createdAt = "2026-12-01T00:00:00.000Z";
    const placedAt = "2026-12-02T00:00:00.000Z";
    const envelope = (id: string, occurredAt = createdAt) => ({
      eventId: EventId.make(id),
      occurredAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
    });

    yield* Effect.gen(function* () {
      const store = yield* OrchestrationEventStore;
      for (const [index, threadId] of [parent, child].entries()) {
        const projectId = ProjectId.make(`placement-project-${index}`);
        yield* store.append({
          ...envelope(projectId),
          aggregateKind: "project",
          aggregateId: projectId,
          type: "project.created",
          payload: {
            projectId,
            title: projectId,
            workspaceRoot: `/tmp/${projectId}`,
            defaultModelSelection: null,
            scripts: [],
            createdAt,
            updatedAt: createdAt,
          },
        });
        yield* store.append({
          ...envelope(threadId),
          aggregateKind: "thread",
          aggregateId: threadId,
          type: "thread.created",
          payload: {
            threadId,
            projectId,
            title: threadId,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
            runtimeMode: "approval-required",
            branch: null,
            worktreePath: null,
            createdAt,
            updatedAt: createdAt,
          },
        });
      }
      yield* store.append({
        ...envelope("ordered", placedAt),
        aggregateKind: "thread",
        aggregateId: parent,
        type: "thread.child-order-set",
        payload: { threadId: parent, childOrder: [child], at: placedAt },
      });
      yield* store.append({
        ...envelope("placed", placedAt),
        aggregateKind: "thread",
        aggregateId: child,
        type: "thread.placed",
        payload: { threadId: child, underThreadId: parent, at: placedAt },
      });
      yield* (yield* OrchestrationProjectionPipeline).bootstrap;
    }).pipe(Effect.provide(makeLayer()));

    yield* Effect.gen(function* () {
      yield* (yield* OrchestrationProjectionPipeline).bootstrap;
      const query = yield* ProjectionSnapshotQuery;
      for (const threads of [
        (yield* query.getShellSnapshot()).threads,
        (yield* query.getSnapshot()).threads,
        (yield* query.getCommandReadModel()).threads,
        [
          ...Option.toArray(yield* query.getThreadShellById(parent)),
          ...Option.toArray(yield* query.getThreadShellById(child)),
        ],
        [
          ...Option.toArray(yield* query.getThreadDetailById(parent)),
          ...Option.toArray(yield* query.getThreadDetailById(child)),
        ],
      ]) {
        assert.deepStrictEqual(threads.find((thread) => thread.id === parent)?.childOrder, [child]);
        const placed = threads.find((thread) => thread.id === child);
        assert.strictEqual(placed?.placedUnderThreadId, parent);
        // Organizing isn't activity: it must not resort the list.
        assert.strictEqual(placed?.updatedAt, createdAt);
      }
    }).pipe(Effect.provide(makeLayer()));
  }).pipe(
    Effect.provide(
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "threadlines-placement-restart-" }),
        NodeServices.layer,
      ),
    ),
  ),
);

it.effect(
  "restores peer approval cards, session grants and quiet inboxes after reopening SQLite",
  () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig;
      const makeLayer = () =>
        Layer.mergeAll(
          OrchestrationProjectionPipelineLive,
          OrchestrationProjectionSnapshotQueryLive,
        ).pipe(
          Layer.provideMerge(OrchestrationEventStoreLive),
          Layer.provide(RepositoryIdentityResolverLive),
          Layer.provideMerge(makeSqlitePersistenceLive(dbPath)),
        );
      const sender = ThreadId.make("peer-sender");
      const target = ThreadId.make("peer-target");
      const projectId = ProjectId.make("project-peer");
      const foreignProjectId = ProjectId.make("project-peer-foreign");
      const foreignTarget = ThreadId.make("peer-foreign-target");
      const createdAt = "2026-08-01T00:00:00.000Z";
      const envelope = (id: string, threadId: ThreadId) => ({
        eventId: EventId.make(id),
        aggregateKind: "thread" as const,
        aggregateId: threadId,
        occurredAt: createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
      });
      const proposal: PeerMessageProposal = {
        requestId: "one",
        senderThreadId: sender,
        targetThreadId: target,
        targetTitle: "Target",
        mode: "quiet",
        message: "First note",
        turnId: TurnId.make("first-turn"),
        participantId: null,
        runtimeAgentId: "main",
        sessionKey: "sender-session",
        canRemember: true,
        ceiling: {
          runtimeMode: "approval-required",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        },
        createdAt,
      };
      const waiting = { ...proposal, requestId: "two", message: "Another note" };
      const peerFeedback = {
        requestId: "late-failure",
        targetThreadId: target,
        participantId: null,
        runtimeAgentId: proposal.runtimeAgentId,
        sessionKey: proposal.sessionKey,
        outcome: "failed" as const,
      };
      const receipt = {
        proposal,
        decision: "allowSession" as const,
        approvedCeiling: proposal.ceiling,
        createdAt,
      };
      const foreignProposal = {
        ...proposal,
        requestId: "foreign",
        targetThreadId: foreignTarget,
        crossProject: {
          senderProjectId: projectId,
          targetProjectId: foreignProjectId,
          senderProjectTitle: "Messaging",
          targetProjectTitle: "Design",
        },
      };
      const laterReceipts = Array.from({ length: PEER_MESSAGE_RECEIPTS_KEPT }, (_, index) => ({
        proposal: { ...proposal, requestId: `later-${index}` },
        decision: "remembered" as const,
        createdAt,
      }));
      const incoming = {
        senderThreadId: sender,
        targetThreadId: target,
        senderTitle: "Sender",
        requestId: proposal.requestId,
        message: proposal.message,
        mode: "quiet" as const,
        ceiling: proposal.ceiling,
        createdAt,
      };

      yield* Effect.gen(function* () {
        const store = yield* OrchestrationEventStore;
        yield* store.append({
          ...envelope("project", sender),
          aggregateKind: "project",
          aggregateId: projectId,
          type: "project.created",
          payload: {
            projectId,
            title: "Messaging",
            workspaceRoot: "/tmp/messaging",
            defaultModelSelection: null,
            scripts: [],
            createdAt,
            updatedAt: createdAt,
          },
        });
        yield* store.append({
          ...envelope("foreign-project", foreignTarget),
          aggregateKind: "project",
          aggregateId: foreignProjectId,
          type: "project.created",
          payload: {
            projectId: foreignProjectId,
            title: "Design",
            workspaceRoot: "/tmp/design",
            defaultModelSelection: null,
            scripts: [],
            createdAt,
            updatedAt: createdAt,
          },
        });
        for (const threadId of [sender, target, foreignTarget]) {
          yield* store.append({
            ...envelope(threadId, threadId),
            type: "thread.created",
            payload: {
              threadId,
              projectId: threadId === foreignTarget ? foreignProjectId : projectId,
              title: threadId,
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
              runtimeMode: "approval-required",
              branch: null,
              worktreePath: null,
              createdAt,
              updatedAt: createdAt,
            },
          });
        }
        yield* store.append({
          ...envelope("asked", sender),
          type: "thread.peer-message-proposed",
          payload: { threadId: sender, proposal },
        });
        yield* store.append({
          ...envelope("resolved", sender),
          type: "thread.peer-message-resolved",
          payload: { threadId: sender, receipt, activeTurnId: proposal.turnId },
        });
        yield* store.append({
          ...envelope("foreign-resolved", sender),
          type: "thread.peer-message-resolved",
          payload: {
            threadId: sender,
            activeTurnId: proposal.turnId,
            receipt: {
              proposal: foreignProposal,
              decision: "allowOnce",
              destinationGrantCeiling: proposal.ceiling,
              createdAt,
            },
          },
        });
        for (const later of laterReceipts) {
          yield* store.append({
            ...envelope(later.proposal.requestId, sender),
            type: "thread.peer-message-resolved",
            payload: { threadId: sender, receipt: later, activeTurnId: proposal.turnId },
          });
        }
        yield* store.append({
          ...envelope("quiet", target),
          type: "thread.peer-message-received",
          payload: { threadId: target, incoming },
        });
        yield* store.append({
          ...envelope("peeked", target),
          type: "thread.peer-message-notes-delivered",
          payload: { threadId: target, through: 1 },
        });
        yield* store.append({
          ...envelope("peer-failure", sender),
          type: "thread.lead-pass-recorded",
          payload: {
            threadId: sender,
            messageId: MessageId.make("peer-wake"),
            kind: "refused",
            targetThreadId: target,
            peerFeedback,
            createdAt,
          },
        });
        yield* store.append({
          ...envelope("another", sender),
          type: "thread.peer-message-proposed",
          payload: { threadId: sender, proposal: waiting },
        });
        yield* (yield* OrchestrationProjectionPipeline).bootstrap;
      }).pipe(Effect.provide(makeLayer()));

      yield* Effect.gen(function* () {
        yield* (yield* OrchestrationProjectionPipeline).bootstrap;
        const query = yield* ProjectionSnapshotQuery;
        const store = yield* OrchestrationEventStore;
        let replay = createEmptyReadModel(createdAt);
        for (const event of yield* Stream.runCollect(store.readAll())) {
          replay = yield* projectEvent(replay, event);
        }
        const details = [
          ...Option.toArray(yield* query.getThreadDetailById(sender)),
          ...Option.toArray(yield* query.getThreadDetailById(target)),
        ];
        for (const threads of [
          replay.threads,
          (yield* query.getSnapshot()).threads,
          (yield* query.getCommandReadModel()).threads,
          details,
        ]) {
          assert.deepStrictEqual(threads.find((thread) => thread.id === sender)?.peerMessages, {
            pending: [waiting],
            feedback: [peerFeedback],
            receipts: laterReceipts,
            grants: [{ sessionKey: proposal.sessionKey, ceiling: proposal.ceiling }],
            destinationGrants: [
              {
                sessionKey: proposal.sessionKey,
                targetThreadId: foreignTarget,
                senderProjectId: projectId,
                targetProjectId: foreignProjectId,
                ceiling: proposal.ceiling,
              },
            ],
            turnDecisions: {
              turnId: proposal.turnId,
              outcomes: {
                [proposal.requestId]: "delivered",
                [foreignProposal.requestId]: "delivered",
              },
            },
            inbox: [],
          });
          const recipient = threads.find((thread) => thread.id === target);
          assert.deepStrictEqual(recipient?.peerMessages, {
            pending: [],
            receipts: [],
            inbox: [incoming],
            deliveredCount: 1,
          });
          assert.deepStrictEqual(recipient?.messages, []);
          assert.deepStrictEqual(recipient?.queuedFollowUps, []);
        }
        const shell = yield* query.getShellSnapshot();
        assert.isTrue(shell.threads.find((row) => row.id === sender)?.pendingPeerMessage);
        assert.isFalse(shell.threads.find((row) => row.id === target)?.hasPendingApprovals);
      }).pipe(Effect.provide(makeLayer()));
    }).pipe(
      Effect.provide(
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "threadlines-peer-restart-" }),
          NodeServices.layer,
        ),
      ),
    ),
);
