import {
  ApprovalRequestId,
  CheckpointRef,
  ChildRequestBatchId,
  ChildRequestId,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationChildRequest,
  OrchestrationChildRequestState,
  OrchestrationQueuedFollowUp,
  OrchestrationThreadGoal,
  type RemoteChildStart,
  ProjectId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
  ProviderDriverKind,
  ProviderInstanceId,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
} from "@threadlines/contracts";
import { MAX_THREAD_ACTIVITIES, MAX_THREAD_MESSAGES } from "@threadlines/shared/threadLimits";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { RepositoryIdentityResolver } from "../../project/Services/RepositoryIdentityResolver.ts";
import { RepositoryIdentityResolverLive } from "../../project/Layers/RepositoryIdentityResolver.ts";
import { ORCHESTRATION_PROJECTOR_NAMES } from "./ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "./ProjectionSnapshotQuery.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { messageQuestionClosures, unansweredResponseRefusal } from "../userInput.ts";

const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);
const asEventId = (value: string): EventId => EventId.make(value);
const asCheckpointRef = (value: string): CheckpointRef => CheckpointRef.make(value);
const encodeChildRequests = Schema.encodeEffect(
  Schema.fromJsonString(OrchestrationChildRequestState),
);
const encodeQueue = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(OrchestrationQueuedFollowUp)),
);
const encodeGoal = Schema.encodeEffect(Schema.fromJsonString(OrchestrationThreadGoal));

const projectionSnapshotLayer = it.layer(
  OrchestrationProjectionSnapshotQueryLive.pipe(
    Layer.provideMerge(RepositoryIdentityResolverLive),
    Layer.provideMerge(SqlitePersistenceMemory),
    Layer.provideMerge(NodeServices.layer),
  ),
);

projectionSnapshotLayer("ProjectionSnapshotQuery", (it) => {
  it.effect("loads the project catalog without hydrating project runtime or thread data", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_state`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          kind,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-catalog',
          'workspace',
          'Catalog Project',
          '/tmp/catalog-project',
          'not valid model json',
          'not valid scripts json',
          '2026-02-23T00:00:00.000Z',
          '2026-02-23T00:00:01.000Z',
          NULL
        )
      `;

      for (const projector of Object.values(ORCHESTRATION_PROJECTOR_NAMES)) {
        yield* sql`
          INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
          VALUES (${projector}, 7, '2026-02-23T00:00:02.000Z')
        `;
      }

      const catalog = yield* snapshotQuery.getProjectCatalog();

      assert.deepEqual(catalog, {
        snapshotSequence: 7,
        projects: [
          {
            id: asProjectId("project-catalog"),
            kind: "workspace",
            title: "Catalog Project",
            workspaceRoot: "/tmp/catalog-project",
            createdAt: "2026-02-23T00:00:00.000Z",
            updatedAt: "2026-02-23T00:00:01.000Z",
            deletedAt: null,
          },
        ],
        updatedAt: "2026-02-23T00:00:02.000Z",
      });
    }),
  );

  it.effect("hydrates read model from projection tables and computes snapshot sequence", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_state`;
      yield* sql`DELETE FROM projection_thread_proposed_plans`;
      yield* sql`DELETE FROM projection_turns`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-1',
          'Project 1',
          '/tmp/project-1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[{"id":"script-1","name":"Build","command":"bun run build","icon":"build","runOnWorktreeCreate":false}]',
          '2026-02-24T00:00:00.000Z',
          '2026-02-24T00:00:01.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'thread-1',
          'project-1',
          'Thread 1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          NULL,
          NULL,
          'turn-1',
          '2026-02-24T00:00:04.000Z',
          1,
          0,
          0,
          '2026-02-24T00:00:02.000Z',
          '2026-02-24T00:00:03.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          is_streaming,
          created_at,
          updated_at
        )
        VALUES (
          'message-1',
          'thread-1',
          'turn-1',
          'assistant',
          'hello from projection',
          0,
          '2026-02-24T00:00:04.000Z',
          '2026-02-24T00:00:05.000Z'
        )
      `;

      yield* sql`
        INSERT INTO projection_thread_proposed_plans (
          plan_id,
          thread_id,
          turn_id,
          plan_markdown,
          implemented_at,
          implementation_thread_id,
          created_at,
          updated_at
        )
        VALUES (
          'plan-1',
          'thread-1',
          'turn-1',
          '# Ship it',
          '2026-02-24T00:00:05.500Z',
          'thread-2',
          '2026-02-24T00:00:05.000Z',
          '2026-02-24T00:00:05.500Z'
        )
      `;

      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id,
          thread_id,
          turn_id,
          tone,
          kind,
          summary,
          payload_json,
          created_at
        )
        VALUES (
          'activity-1',
          'thread-1',
          'turn-1',
          'info',
          'runtime.note',
          'provider started',
          '{"stage":"start"}',
          '2026-02-24T00:00:06.000Z'
        )
      `;

      yield* sql`
        INSERT INTO projection_thread_sessions (
          thread_id,
          status,
          provider_name,
          provider_session_id,
          provider_thread_id,
          runtime_mode,
          active_turn_id,
          pending_background_task_count,
          awaited_background_task_count,
          awaited_background_tasks,
          left_running_tasks,
          other_agents_left_running_tasks,
          last_error,
          updated_at
        )
        VALUES (
          'thread-1',
          'running',
          'codex',
          'provider-session-1',
          'provider-thread-1',
          'approval-required',
          'turn-1',
          2,
          1,
          '[{"kind":"agent","description":"Review the diff"}]',
          '[{"kind":"command","description":"Start the dev server"}]',
          '[{"kind":"command","description":"Serve the docs","participantId":null}]',
          NULL,
          '2026-02-24T00:00:07.000Z'
        )
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          source_proposed_plan_thread_id,
          source_proposed_plan_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json,
          checkpoint_completed_at
        )
        VALUES (
          'thread-1',
          'turn-1',
          NULL,
          'thread-1',
          'plan-1',
          'message-1',
          'completed',
          '2026-02-24T00:00:08.000Z',
          '2026-02-24T00:00:08.000Z',
          '2026-02-24T00:00:08.000Z',
          1,
          'checkpoint-1',
          'ready',
          '[{"path":"README.md","kind":"modified","additions":2,"deletions":1}]',
          '2026-02-24T00:00:08.000Z'
        )
      `;

      let sequence = 5;
      for (const projector of Object.values(ORCHESTRATION_PROJECTOR_NAMES)) {
        yield* sql`
          INSERT INTO projection_state (
            projector,
            last_applied_sequence,
            updated_at
          )
          VALUES (
            ${projector},
            ${sequence},
            '2026-02-24T00:00:09.000Z'
          )
        `;
        sequence += 1;
      }

      const snapshot = yield* snapshotQuery.getSnapshot();

      assert.equal(snapshot.snapshotSequence, 5);
      assert.equal(snapshot.updatedAt, "2026-02-24T00:00:09.000Z");
      assert.deepEqual(snapshot.projects, [
        {
          id: asProjectId("project-1"),
          kind: "workspace",
          title: "Project 1",
          workspaceRoot: "/tmp/project-1",
          repositoryIdentity: null,
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          scripts: [
            {
              id: "script-1",
              name: "Build",
              command: "bun run build",
              icon: "build",
              runOnWorktreeCreate: false,
            },
          ],
          createdAt: "2026-02-24T00:00:00.000Z",
          updatedAt: "2026-02-24T00:00:01.000Z",
          deletedAt: null,
        },
      ]);
      assert.deepEqual(snapshot.threads, [
        {
          id: ThreadId.make("thread-1"),
          projectId: asProjectId("project-1"),
          title: "Thread 1",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: "default",
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          effectiveCwd: null,
          goal: null,
          voiceActive: false,
          latestTurn: {
            turnId: asTurnId("turn-1"),
            state: "completed",
            requestedAt: "2026-02-24T00:00:08.000Z",
            startedAt: "2026-02-24T00:00:08.000Z",
            completedAt: "2026-02-24T00:00:08.000Z",
            assistantMessageId: asMessageId("message-1"),
            sourceProposedPlan: {
              threadId: ThreadId.make("thread-1"),
              planId: "plan-1",
            },
          },
          createdAt: "2026-02-24T00:00:02.000Z",
          updatedAt: "2026-02-24T00:00:03.000Z",
          archivedAt: null,
          pinnedAt: null,
          pullRequestAutoFix: false,
          pullRequestAutoMerge: null,
          linkedPullRequests: [],
          queuedFollowUps: [],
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
              id: asMessageId("message-1"),
              role: "assistant",
              text: "hello from projection",
              turnId: asTurnId("turn-1"),
              streaming: false,
              createdAt: "2026-02-24T00:00:04.000Z",
              updatedAt: "2026-02-24T00:00:05.000Z",
            },
          ],
          proposedPlans: [
            {
              id: "plan-1",
              turnId: asTurnId("turn-1"),
              planMarkdown: "# Ship it",
              implementedAt: "2026-02-24T00:00:05.500Z",
              implementationThreadId: ThreadId.make("thread-2"),
              dismissedAt: null,
              createdAt: "2026-02-24T00:00:05.000Z",
              updatedAt: "2026-02-24T00:00:05.500Z",
            },
          ],
          pages: [],
          commandRequests: [],
          commandRuns: [],
          settingsRequests: [],
          secretRequests: [],
          activities: [
            {
              id: asEventId("activity-1"),
              tone: "info",
              kind: "runtime.note",
              summary: "provider started",
              payload: { stage: "start" },
              turnId: asTurnId("turn-1"),
              createdAt: "2026-02-24T00:00:06.000Z",
            },
          ],
          subagents: [],
          workflowRuns: [],
          checkpoints: [
            {
              turnId: asTurnId("turn-1"),
              checkpointTurnCount: 1,
              checkpointRef: asCheckpointRef("checkpoint-1"),
              status: "ready",
              files: [{ path: "README.md", kind: "modified", additions: 2, deletions: 1 }],
              assistantMessageId: asMessageId("message-1"),
              completedAt: "2026-02-24T00:00:08.000Z",
            },
          ],
          session: {
            threadId: ThreadId.make("thread-1"),
            status: "running",
            providerName: "codex",
            providerSessionId: "provider-session-1",
            providerThreadId: "provider-thread-1",
            runtimeMode: "approval-required",
            checkoutCwd: null,
            activeTurnId: asTurnId("turn-1"),
            pendingBackgroundTaskCount: 2,
            awaitedBackgroundTaskCount: 1,
            awaitedBackgroundTasks: [{ kind: "agent", description: "Review the diff" }],
            leftRunningTasks: [{ kind: "command", description: "Start the dev server" }],
            otherAgentsLeftRunningTasks: [
              { kind: "command", description: "Serve the docs", participantId: null },
            ],
            lastError: null,
            updatedAt: "2026-02-24T00:00:07.000Z",
          },
          diffStatBaselineTurnCount: 0,
        },
      ]);

      const shellSnapshot = yield* snapshotQuery.getShellSnapshot();
      assert.equal(shellSnapshot.snapshotSequence, 5);
      assert.deepEqual(yield* snapshotQuery.listProjectShells(), shellSnapshot.projects);
      assert.deepEqual(shellSnapshot.projects, [
        {
          id: asProjectId("project-1"),
          kind: "workspace",
          title: "Project 1",
          workspaceRoot: "/tmp/project-1",
          repositoryIdentity: null,
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          scripts: [
            {
              id: "script-1",
              name: "Build",
              command: "bun run build",
              icon: "build",
              runOnWorktreeCreate: false,
            },
          ],
          createdAt: "2026-02-24T00:00:00.000Z",
          updatedAt: "2026-02-24T00:00:01.000Z",
        },
      ]);
      assert.deepEqual(shellSnapshot.threads, [
        {
          id: ThreadId.make("thread-1"),
          projectId: asProjectId("project-1"),
          title: "Thread 1",
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-5-codex",
          },
          interactionMode: "default",
          runtimeMode: "full-access",
          branch: null,
          worktreePath: null,
          effectiveCwd: null,
          goal: null,
          voiceActive: false,
          latestTurn: {
            turnId: asTurnId("turn-1"),
            state: "completed",
            requestedAt: "2026-02-24T00:00:08.000Z",
            startedAt: "2026-02-24T00:00:08.000Z",
            completedAt: "2026-02-24T00:00:08.000Z",
            assistantMessageId: asMessageId("message-1"),
            sourceProposedPlan: {
              threadId: ThreadId.make("thread-1"),
              planId: "plan-1",
            },
          },
          createdAt: "2026-02-24T00:00:02.000Z",
          updatedAt: "2026-02-24T00:00:03.000Z",
          archivedAt: null,
          pinnedAt: null,
          pullRequestAutoFix: false,
          pullRequestAutoMerge: null,
          linkedPullRequests: [],
          queuedFollowUps: [],
          participants: [],
          doneOverride: null,
          lastSeenAt: null,
          session: {
            threadId: ThreadId.make("thread-1"),
            status: "running",
            providerName: "codex",
            providerSessionId: "provider-session-1",
            providerThreadId: "provider-thread-1",
            runtimeMode: "approval-required",
            checkoutCwd: null,
            activeTurnId: asTurnId("turn-1"),
            pendingBackgroundTaskCount: 2,
            awaitedBackgroundTaskCount: 1,
            awaitedBackgroundTasks: [{ kind: "agent", description: "Review the diff" }],
            leftRunningTasks: [{ kind: "command", description: "Start the dev server" }],
            otherAgentsLeftRunningTasks: [
              { kind: "command", description: "Serve the docs", participantId: null },
            ],
            lastError: null,
            updatedAt: "2026-02-24T00:00:07.000Z",
          },
          latestUserMessageAt: "2026-02-24T00:00:04.000Z",
          hasPendingApprovals: true,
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
          hasBlockingUserInput: false,
          hasActionableProposedPlan: false,
          cumulativeDiffStat: { additions: 2, deletions: 1 },
          diffStatBaselineTurnCount: 0,
        },
      ]);

      const threadDetail = yield* snapshotQuery.getThreadDetailById(ThreadId.make("thread-1"));
      assert.equal(threadDetail._tag, "Some");
      if (threadDetail._tag === "Some") {
        assert.deepEqual(threadDetail.value, snapshot.threads[0]);
      }
    }),
  );

  it.effect("keeps archived threads out of the main shell snapshot", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_state`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-archive-test',
          'Archive Test',
          '/tmp/archive-test',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-04-06T00:00:00.000Z',
          '2026-04-06T00:00:01.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          archived_at,
          deleted_at
        )
        VALUES
          (
            'thread-active',
            'project-archive-test',
            'Active Thread',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            NULL,
            NULL,
            NULL,
            NULL,
            0,
            0,
            0,
            '2026-04-06T00:00:02.000Z',
            '2026-04-06T00:00:03.000Z',
            NULL,
            NULL
          ),
          (
            'thread-archived',
            'project-archive-test',
            'Archived Thread',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            NULL,
            NULL,
            NULL,
            NULL,
            0,
            0,
            0,
            '2026-04-06T00:00:04.000Z',
            '2026-04-06T00:00:05.000Z',
            '2026-04-06T00:00:06.000Z',
            NULL
          )
      `;

      yield* sql`
        INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
        VALUES
          (${ORCHESTRATION_PROJECTOR_NAMES.projects}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threads}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadMessages}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadProposedPlans}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadActivities}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadSessions}, 4, '2026-04-06T00:00:07.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.checkpoints}, 4, '2026-04-06T00:00:07.000Z')
      `;

      const shellSnapshot = yield* snapshotQuery.getShellSnapshot();
      assert.deepEqual(
        shellSnapshot.threads.map((thread) => thread.id),
        [ThreadId.make("thread-active")],
      );

      const archivedShellSnapshot = yield* snapshotQuery.getArchivedShellSnapshot();
      assert.deepEqual(
        archivedShellSnapshot.threads.map((thread) => thread.id),
        [ThreadId.make("thread-archived")],
      );
      assert.equal(archivedShellSnapshot.threads[0]?.archivedAt, "2026-04-06T00:00:06.000Z");
      const selection = {
        threadIds: [ThreadId.make("thread-archived")],
        projectIds: [ProjectId.make("project-archive-test")],
      };
      assert.deepEqual(yield* snapshotQuery.listThreadShells(selection), []);
      const single = yield* snapshotQuery.listThreadShells({ ...selection, includeArchived: true });
      assert.equal(single.length, 1);
      assert.equal(single[0]?.archivedAt, "2026-04-06T00:00:06.000Z");
    }),
  );

  it.effect("reads peer approval badges without decoding private message history", () =>
    Effect.gen(function* () {
      const query = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const id = ThreadId.make("peer-badge-thread");
      const at = "2026-10-21T00:00:00.000Z";
      // The sidebar needs only the pending flag, even if the full receipt or inbox
      // body has a shape this version's thread-detail schema cannot decode.
      const history = JSON.stringify({ pending: [{}], receipts: [{}], inbox: [{}] });
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, created_at, updated_at, peer_messages
        ) VALUES (
          ${id}, 'peer-badge-project', 'Peer badge', '{"provider":"codex","model":"gpt-5-codex"}',
          ${at}, ${at}, ${history}
        )
      `;
      const active = (yield* query.getShellSnapshot()).threads.find((thread) => thread.id === id);
      assert.isTrue(active?.pendingPeerMessage);
      assert.isTrue(active?.hasPendingApprovals);
      const one = yield* query.getThreadShellById(id);
      assert.isTrue(one._tag === "Some" && one.value.pendingPeerMessage);
      const list = yield* query.listThreadShells({ threadIds: [id] });
      assert.isTrue(list[0]?.pendingPeerMessage);

      yield* sql`UPDATE projection_threads SET archived_at = ${at} WHERE thread_id = ${id}`;
      const archived = (yield* query.getArchivedShellSnapshot()).threads.find((t) => t.id === id);
      assert.isTrue(archived?.pendingPeerMessage);

      yield* sql`
        UPDATE projection_threads SET peer_messages = json_remove(peer_messages, '$.pending[0]')
        WHERE thread_id = ${id}
      `;
      const cleared = yield* query.listThreadShells({ threadIds: [id], includeArchived: true });
      assert.isUndefined(cleared[0]?.pendingPeerMessage);
      assert.isFalse(cleared[0]?.hasPendingApprovals);
      yield* sql`DELETE FROM projection_threads WHERE thread_id = ${id}`;
    }),
  );

  it.effect("selects active queues and goals in the same order as the startup snapshot", () =>
    Effect.gen(function* () {
      const query = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM projection_threads`;
      const at = "2026-10-21T00:00:00.000Z";
      const later = "2026-10-21T01:00:00.000Z";
      const model = '{"provider":"codex","model":"gpt-5-codex"}';
      const queue = yield* encodeQueue([
        {
          messageId: asMessageId("report"),
          text: "Done",
          attachments: [],
          fromThread: {
            threadId: ThreadId.make("child"),
            requestId: ChildRequestId.make("request"),
            kind: "report",
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: at,
        },
      ]);
      const goal = yield* encodeGoal({
        threadId: ThreadId.make("goal"),
        objective: "Finish the work",
        status: "active",
        tokenBudget: null,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt: at,
        updatedAt: at,
      });
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, created_at, updated_at,
          queued_follow_ups, goal, archived_at, deleted_at
        ) VALUES
          ('second', 'p', 'Second', ${model}, ${later}, ${later}, ${queue}, NULL, NULL, NULL),
          ('first', 'p', 'First', ${model}, ${at}, ${at}, ${queue}, NULL, NULL, NULL),
          ('goal', 'p', 'Goal', ${model}, ${at}, ${at}, '[]', ${goal}, NULL, NULL),
          ('archived', 'p', 'Archived', ${model}, ${at}, ${at}, ${queue}, NULL, ${at}, NULL),
          ('deleted', 'p', 'Deleted', ${model}, ${at}, ${at}, ${queue}, NULL, NULL, ${at})
      `;
      const queued = yield* query.listThreadShells({ with: "queuedFollowUps", order: "snapshot" });
      assert.deepEqual(
        queued.map((thread) => thread.id),
        ["first", "second"],
      );
      assert.equal(queued[0]?.queuedFollowUps?.[0]?.fromThread?.kind, "report");
      const byActivity = yield* query.listThreadShells({ with: "queuedFollowUps" });
      assert.deepEqual(
        byActivity.map((thread) => thread.id),
        ["second", "first"],
      );
      const goals = yield* query.listThreadShells({ with: "goal", order: "snapshot" });
      assert.deepEqual(
        goals.map((thread) => thread.id),
        ["goal"],
      );
    }),
  );

  it.effect("lists pull request candidates in active projects without decoding idle threads", () =>
    Effect.gen(function* () {
      const query = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const at = new Date(0).toISOString();
      const later = new Date(1_000).toISOString();
      const model = '{"provider":"codex","model":"gpt-5-codex"}';
      const link = '[{"number":42,"url":"https://example.com/pull/42","autoFix":true}]';
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_projects`;
      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
        ) VALUES
          ('p', 'Project', '/tmp/p', '[]', ${at}, ${at}, NULL),
          ('gone', 'Gone', '/tmp/gone', '[]', ${at}, ${at}, ${at})
      `;
      // The idle thread's invalid model would fail a whole-sidebar read.
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, created_at, updated_at,
          pull_request_auto_fix, pull_request_auto_merge, linked_pull_requests,
          archived_at, deleted_at
        ) VALUES
          ('fix', 'p', 'Fix', ${model}, ${later}, ${later}, 1, NULL, '[]', NULL, NULL),
          ('merge', 'p', 'Merge', ${model}, ${at}, ${at}, 0, 'squash', '[]', NULL, NULL),
          ('linked', 'p', 'Link', ${model}, ${at}, ${at}, 0, NULL, ${link}, NULL, NULL),
          ('idle', 'p', 'Idle', 'invalid', ${at}, ${at}, 0, NULL, '[]', NULL, NULL),
          ('archived', 'p', 'Archived', ${model}, ${at}, ${at}, 1, NULL, '[]', ${at}, NULL),
          ('deleted', 'p', 'Deleted', ${model}, ${at}, ${at}, 0, NULL, ${link}, NULL, ${at}),
          ('orphan', 'gone', 'Orphan', ${model}, ${at}, ${at}, 1, NULL, '[]', NULL, NULL)
      `;

      const candidates = yield* query.listThreadShells({
        with: "pullRequestCandidates",
        order: "snapshot",
      });

      assert.deepEqual(
        candidates.map((thread) => thread.id),
        ["linked", "merge", "fix"],
      );
    }),
  );

  it.effect("skips history only for goal checks on threads without a stored goal", () =>
    Effect.gen(function* () {
      const query = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const id = ThreadId.make("goal-check");
      const at = "2026-10-21T00:00:00.000Z";
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, created_at, updated_at
        ) VALUES (
          ${id}, 'p', 'Goal check', '{"provider":"codex","model":"gpt-5-codex"}', ${at}, ${at}
        )
      `;
      let reads = 0;
      const checkGoal = query.getThreadDetailById(id, { requireGoal: true }).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          reads += 1;
          return Effect.succeed(statement);
        }),
      );
      assert.equal((yield* checkGoal)._tag, "None");
      assert.equal(reads, 1);
      assert.equal((yield* query.getThreadDetailById(id))._tag, "Some");

      const goal = yield* encodeGoal({
        threadId: id,
        objective: "Finish the work",
        status: "paused",
        tokenBudget: null,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt: at,
        updatedAt: at,
      });
      yield* sql`UPDATE projection_threads SET goal = ${goal} WHERE thread_id = ${id}`;
      const detail = yield* query.getThreadDetailById(id);
      assert.equal(detail._tag, "Some");
      assert.deepEqual(yield* checkGoal, detail);
      yield* sql`DELETE FROM projection_threads WHERE thread_id = ${id}`;
    }),
  );

  it.effect("gives a parent's shell its children on linked computers, started or not", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, default_model_selection_json, scripts_json,
          created_at, updated_at, deleted_at
        )
        VALUES (
          'project-remote', 'Remote', '/tmp/remote', NULL, '[]',
          '2026-10-21T00:00:00.000Z', '2026-10-21T00:00:00.000Z', NULL
        )
      `;

      const macMini = { environmentId: EnvironmentId.make("env-mac-mini"), label: "Mac mini" };
      const request = (
        id: string,
        patch: Partial<OrchestrationChildRequest>,
      ): OrchestrationChildRequest => ({
        requestId: ChildRequestId.make(id),
        batchId: ChildRequestBatchId.make("batch-1"),
        kind: "start",
        from: { participantId: null },
        callerTurnId: asTurnId("parent-turn"),
        deliveryEpoch: 0,
        status: "starting",
        childThreadId: ThreadId.make(`child-${id}`),
        childMessageId: asMessageId(`child-message-${id}`),
        launch: {
          title: `Thread ${id}`,
          prompt: "Do the work.",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
          runtimeMode: "auto",
          interactionMode: "default",
          reportBack: true,
          runSetup: true,
          workspace: { kind: "remote", projectKey: "github.com/x/y", checkout: "worktree" },
          target: macMini,
        },
        createdAt: "2026-10-21T00:00:01.000Z",
        ...patch,
      });
      const withoutLaunch = ({ launch: _launch, ...rest }: OrchestrationChildRequest) => rest;
      const remoteChild = {
        ...macMini,
        threadId: ThreadId.make("remote-thread-done"),
        handle: "Codex",
        title: "Earlier thread",
        attachmentEpoch: 0,
        cachedStatus: "idle",
        updatedAt: "2026-10-21T00:00:02.000Z",
      };
      const startedChild = {
        ...remoteChild,
        threadId: ThreadId.make("remote-thread"),
        title: "Thread started",
        cachedStatus: "working",
      };
      const childRequests = yield* encodeChildRequests({
        ...EMPTY_CHILD_REQUEST_STATE,
        open: [
          // Waiting for Mac mini's user: no thread there yet.
          request("waiting", {
            remote: { ...macMini, threadId: null, status: "awaiting_approval" },
          }),
          // Also waiting, with the id its thread will have: still a start.
          request("reserved", {
            remote: {
              ...macMini,
              threadId: ThreadId.make("reserved-thread"),
              status: "awaiting_approval",
            },
          }),
          // Mac mini made its thread: it reads as a remote child, not a start.
          request("started", {
            status: "running",
            remote: { ...macMini, threadId: ThreadId.make("remote-thread"), status: "accepted" },
          }),
          // A message to a thread there, and a child on this computer still
          // being set up (its thread isn't made yet).
          withoutLaunch(
            request("send", {
              kind: "send",
              remote: { ...macMini, threadId: ThreadId.make("remote-thread"), status: "sending" },
            }),
          ),
          request("local", {}),
          // One at work here (listed until its thread reaches the sidebar),
          // and one still waiting for the user's yes (not listed).
          request("local-working", { status: "running" }),
          request("local-asking", { status: "awaiting_user" }),
        ],
        remoteChildren: [remoteChild, startedChild],
      });

      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
          branch, worktree_path, latest_turn_id, latest_user_message_at, pending_approval_count,
          pending_user_input_count, has_actionable_proposed_plan, child_requests, created_at,
          updated_at, archived_at, deleted_at
        )
        VALUES
          (
            'thread-parent', 'project-remote', 'Parent',
            '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default',
            NULL, NULL, NULL, NULL, 0, 0, 0, ${childRequests},
            '2026-10-21T00:00:01.000Z', '2026-10-21T00:00:01.000Z', NULL, NULL
          ),
          (
            'thread-plain', 'project-remote', 'Plain',
            '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default',
            NULL, NULL, NULL, NULL, 0, 0, 0, NULL,
            '2026-10-21T00:00:02.000Z', '2026-10-21T00:00:02.000Z', NULL, NULL
          )
      `;

      const expectedStarts: ReadonlyArray<RemoteChildStart> = [
        {
          requestId: ChildRequestId.make("waiting"),
          environmentId: macMini.environmentId,
          label: "Mac mini",
          title: "Thread waiting",
          status: "awaiting_approval",
          createdAt: "2026-10-21T00:00:01.000Z",
        },
        {
          requestId: ChildRequestId.make("reserved"),
          environmentId: macMini.environmentId,
          label: "Mac mini",
          title: "Thread reserved",
          status: "awaiting_approval",
          createdAt: "2026-10-21T00:00:01.000Z",
        },
      ];
      const expectedLocalStarts = ["local", "local-working"].map((id) => ({
        requestId: ChildRequestId.make(id),
        childThreadId: ThreadId.make(`child-${id}`),
        title: `Thread ${id}`,
        createdAt: "2026-10-21T00:00:01.000Z",
      }));
      // Followed while a request to it is open: the finished one no longer is.
      const expectedChildren = [
        { ...remoteChild, followed: false },
        { ...startedChild, followed: true },
      ];
      const shell = yield* snapshotQuery.getShellSnapshot();
      const parent = shell.threads.find((thread) => thread.id === ThreadId.make("thread-parent"));
      const pending = yield* snapshotQuery.listThreadShells({
        with: "openChildRequests",
        order: "snapshot",
      });
      assert.deepEqual(
        pending.map((thread) => thread.id),
        ["thread-parent"],
      );
      assert.isTrue(pending[0]?.pendingChildApproval);
      assert.deepEqual(parent?.remoteChildren, expectedChildren);
      assert.deepEqual(parent?.remoteChildStarts, expectedStarts);
      assert.deepEqual(parent?.localChildStarts, expectedLocalStarts);
      // A thread with none carries none of them.
      const plain = shell.threads.find((thread) => thread.id === ThreadId.make("thread-plain"));
      assert.isFalse(plain !== undefined && "remoteChildren" in plain);
      assert.isFalse(plain !== undefined && "remoteChildStarts" in plain);
      assert.isFalse(plain !== undefined && "localChildStarts" in plain);

      // The single-thread read the live shell stream uses agrees.
      const one = yield* snapshotQuery.getThreadShellById(ThreadId.make("thread-parent"));
      assert.equal(one._tag, "Some");
      if (one._tag === "Some") {
        assert.deepEqual(one.value.remoteChildren, expectedChildren);
        assert.deepEqual(one.value.remoteChildStarts, expectedStarts);
        assert.deepEqual(one.value.localChildStarts, expectedLocalStarts);
      }
    }),
  );

  it.effect(
    "reads targeted project, thread, and count queries without hydrating the full snapshot",
    () =>
      Effect.gen(function* () {
        const snapshotQuery = yield* ProjectionSnapshotQuery;
        const sql = yield* SqlClient.SqlClient;

        yield* sql`DELETE FROM projection_projects`;
        yield* sql`DELETE FROM projection_threads`;
        yield* sql`DELETE FROM projection_turns`;

        yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES
          (
            'project-active',
            'Active Project',
            '/tmp/workspace',
            '{"provider":"codex","model":"gpt-5-codex"}',
            '[]',
            '2026-03-01T00:00:00.000Z',
            '2026-03-01T00:00:01.000Z',
            NULL
          ),
          (
            'project-deleted',
            'Deleted Project',
            '/tmp/deleted',
            NULL,
            '[]',
            '2026-03-01T00:00:02.000Z',
            '2026-03-01T00:00:03.000Z',
            '2026-03-01T00:00:04.000Z'
          )
      `;

        yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at,
          archived_at,
          deleted_at
        )
        VALUES
          (
            'thread-first',
            'project-active',
            'First Thread',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            NULL,
            NULL,
            NULL,
            '2026-03-01T00:00:05.000Z',
            '2026-03-01T00:00:06.000Z',
            NULL,
            NULL
          ),
          (
            'thread-second',
            'project-active',
            'Second Thread',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            NULL,
            NULL,
            NULL,
            '2026-03-01T00:00:07.000Z',
            '2026-03-01T00:00:08.000Z',
            NULL,
            NULL
          ),
          (
            'thread-deleted',
            'project-active',
            'Deleted Thread',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            NULL,
            NULL,
            NULL,
            '2026-03-01T00:00:09.000Z',
            '2026-03-01T00:00:10.000Z',
            NULL,
            '2026-03-01T00:00:11.000Z'
          )
      `;

        const counts = yield* snapshotQuery.getCounts();
        assert.deepEqual(counts, {
          projectCount: 2,
          threadCount: 3,
          leadChatCount: 0,
          projectsWithBriefCount: 0,
          projectNoteCount: 0,
          singleAgentThreadCount: 2,
          roomThreadCount: 0,
          roomTwoAgentThreadCount: 0,
          roomThreePlusAgentThreadCount: 0,
        });

        const project = yield* snapshotQuery.getActiveProjectByWorkspaceRoot("/tmp/workspace");
        assert.equal(project._tag, "Some");
        if (project._tag === "Some") {
          assert.equal(project.value.id, asProjectId("project-active"));
        }

        const missingProject = yield* snapshotQuery.getActiveProjectByWorkspaceRoot("/tmp/missing");
        assert.equal(missingProject._tag, "None");
      }),
  );

  it.effect(
    "counts single-agent threads and multi-agent rooms excluding deleted and moved-away rows",
    () =>
      Effect.gen(function* () {
        const snapshotQuery = yield* ProjectionSnapshotQuery;
        const sql = yield* SqlClient.SqlClient;

        yield* sql`DELETE FROM projection_projects`;
        yield* sql`DELETE FROM projection_threads`;

        yield* sql`
          INSERT INTO projection_projects (
            project_id,
            title,
            workspace_root,
            default_model_selection_json,
            scripts_json,
            created_at,
            updated_at,
            deleted_at
          )
          VALUES (
            'project-rooms',
            'Rooms Project',
            '/tmp/rooms-workspace',
            NULL,
            '[]',
            '2026-03-01T00:00:00.000Z',
            '2026-03-01T00:00:01.000Z',
            NULL
          )
        `;

        const twoAgentWithRemovedAndGuest = JSON.stringify([
          {
            id: "11111111-1111-4111-8111-111111111111",
            handle: "Astra",
            modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
            joinedAt: "2026-03-01T00:00:02.000Z",
            leftAt: null,
          },
          {
            id: "22222222-2222-4222-8222-222222222222",
            handle: "Removed Agent",
            modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
            joinedAt: "2026-03-01T00:00:02.000Z",
            leftAt: "2026-03-01T00:00:03.000Z",
          },
          {
            id: "33333333-3333-4333-8333-333333333333",
            handle: "Guest Reviewer",
            modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" },
            joinedAt: "2026-03-01T00:00:02.000Z",
            leftAt: "2026-03-01T00:00:02.000Z",
            guest: true,
          },
        ]);
        const threeAgent = JSON.stringify([
          {
            id: "44444444-4444-4444-8444-444444444444",
            handle: "Astra",
            modelSelection: { instanceId: "codex", model: "gpt-6.3-astra" },
            joinedAt: "2026-03-01T00:00:02.000Z",
            leftAt: null,
          },
          {
            id: "55555555-5555-4555-8555-555555555555",
            handle: "Opus",
            modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
            joinedAt: "2026-03-01T00:00:02.000Z",
            leftAt: null,
          },
        ]);
        const movedAwayJson = JSON.stringify({
          transferId: "move-1",
          phase: "done",
          target: { deviceId: "dev-2", name: "Studio", platform: "macos" },
          movedAway: { threadId: "thread-moved-away-dest", movedAt: "2026-03-01T00:05:00.000Z" },
        });
        const inFlightMoveJson = JSON.stringify({
          transferId: "move-2",
          phase: "sending",
          target: { deviceId: "dev-2", name: "Studio", platform: "macos" },
        });

        yield* sql`
          INSERT INTO projection_threads (
            thread_id,
            project_id,
            title,
            model_selection_json,
            runtime_mode,
            interaction_mode,
            participants,
            move_json,
            created_at,
            updated_at,
            deleted_at
          )
          VALUES
            (
              'thread-single',
              'project-rooms',
              'Single Agent',
              '{"instanceId":"codex","model":"gpt-5.4"}',
              'full-access',
              'default',
              '[]',
              NULL,
              '2026-03-01T00:00:01.000Z',
              '2026-03-01T00:00:01.000Z',
              NULL
            ),
            (
              'thread-two-agent',
              'project-rooms',
              'Two Agent Room',
              '{"instanceId":"codex","model":"gpt-5.4"}',
              'full-access',
              'default',
              ${twoAgentWithRemovedAndGuest},
              NULL,
              '2026-03-01T00:00:02.000Z',
              '2026-03-01T00:00:02.000Z',
              NULL
            ),
            (
              'thread-three-agent',
              'project-rooms',
              'Three Agent Room',
              '{"instanceId":"codex","model":"gpt-5.4"}',
              'full-access',
              'default',
              ${threeAgent},
              NULL,
              '2026-03-01T00:00:03.000Z',
              '2026-03-01T00:00:03.000Z',
              NULL
            ),
            (
              'thread-in-flight-move',
              'project-rooms',
              'In Flight Move Room',
              '{"instanceId":"codex","model":"gpt-5.4"}',
              'full-access',
              'default',
              ${twoAgentWithRemovedAndGuest},
              ${inFlightMoveJson},
              '2026-03-01T00:00:04.000Z',
              '2026-03-01T00:00:04.000Z',
              NULL
            ),
            (
              'thread-moved-away-room',
              'project-rooms',
              'Moved Away Room',
              '{"instanceId":"codex","model":"gpt-5.4"}',
              'full-access',
              'default',
              ${threeAgent},
              ${movedAwayJson},
              '2026-03-01T00:00:05.000Z',
              '2026-03-01T00:00:05.000Z',
              NULL
            ),
            (
              'thread-deleted-room',
              'project-rooms',
              'Deleted Room',
              '{"instanceId":"codex","model":"gpt-5.4"}',
              'full-access',
              'default',
              ${twoAgentWithRemovedAndGuest},
              NULL,
              '2026-03-01T00:00:06.000Z',
              '2026-03-01T00:00:06.000Z',
              '2026-03-01T00:00:07.000Z'
            ),
            (
              'thread-malformed-participants',
              'project-rooms',
              'Malformed Participants',
              '{"instanceId":"codex","model":"gpt-5.4"}',
              'full-access',
              'default',
              'not-json',
              NULL,
              '2026-03-01T00:00:08.000Z',
              '2026-03-01T00:00:08.000Z',
              NULL
            )
        `;

        const counts = yield* snapshotQuery.getCounts();
        assert.deepEqual(counts, {
          projectCount: 1,
          threadCount: 7,
          leadChatCount: 0,
          projectsWithBriefCount: 0,
          projectNoteCount: 0,
          singleAgentThreadCount: 2,
          roomThreadCount: 3,
          roomTwoAgentThreadCount: 2,
          roomThreePlusAgentThreadCount: 1,
        });
      }),
  );

  it.effect("reads single-thread checkpoint context without hydrating unrelated threads", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_turns`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-context',
          'Context Project',
          '/tmp/context-workspace',
          NULL,
          '[]',
          '2026-03-02T00:00:00.000Z',
          '2026-03-02T00:00:01.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at,
          archived_at,
          deleted_at
        )
        VALUES (
          'thread-context',
          'project-context',
          'Context Thread',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          'feature/perf',
          '/tmp/context-worktree',
          NULL,
          '2026-03-02T00:00:02.000Z',
          '2026-03-02T00:00:03.000Z',
          NULL,
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          source_proposed_plan_thread_id,
          source_proposed_plan_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json,
          checkpoint_completed_at
        )
        VALUES
          (
            'thread-context',
            'turn-1',
            NULL,
            NULL,
            NULL,
            NULL,
            'completed',
            '2026-03-02T00:00:04.000Z',
            '2026-03-02T00:00:04.000Z',
            '2026-03-02T00:00:04.000Z',
            1,
            'checkpoint-a',
            'ready',
            '[]',
            '2026-03-02T00:00:04.000Z'
          ),
          (
            'thread-context',
            'turn-2',
            NULL,
            NULL,
            NULL,
            NULL,
            'completed',
            '2026-03-02T00:00:05.000Z',
            '2026-03-02T00:00:05.000Z',
            '2026-03-02T00:00:05.000Z',
            2,
            'checkpoint-b',
            'ready',
            '[]',
            '2026-03-02T00:00:05.000Z'
          )
      `;

      const context = yield* snapshotQuery.getThreadCheckpointContext(
        ThreadId.make("thread-context"),
      );
      assert.equal(context._tag, "Some");
      if (context._tag === "Some") {
        assert.deepEqual(context.value, {
          threadId: ThreadId.make("thread-context"),
          projectId: asProjectId("project-context"),
          workspaceRoot: "/tmp/context-workspace",
          worktreePath: "/tmp/context-worktree",
          checkpoints: [
            {
              turnId: asTurnId("turn-1"),
              checkpointTurnCount: 1,
              checkpointRef: asCheckpointRef("checkpoint-a"),
              status: "ready",
              files: [],
              assistantMessageId: null,
              completedAt: "2026-03-02T00:00:04.000Z",
            },
            {
              turnId: asTurnId("turn-2"),
              checkpointTurnCount: 2,
              checkpointRef: asCheckpointRef("checkpoint-b"),
              status: "ready",
              files: [],
              assistantMessageId: null,
              completedAt: "2026-03-02T00:00:05.000Z",
            },
          ],
        });
      }
    }),
  );

  it.effect("keeps thread detail activity ordering consistent with shell snapshot ordering", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_thread_activities`;
      yield* sql`DELETE FROM projection_thread_subagents`;
      yield* sql`DELETE FROM projection_state`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-1',
          'Project 1',
          '/tmp/project-1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-04-01T00:00:00.000Z',
          '2026-04-01T00:00:01.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'thread-1',
          'project-1',
          'Thread 1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          NULL,
          NULL,
          NULL,
          NULL,
          0,
          0,
          0,
          '2026-04-01T00:00:02.000Z',
          '2026-04-01T00:00:03.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id,
          thread_id,
          turn_id,
          tone,
          kind,
          summary,
          payload_json,
          sequence,
          created_at
        )
        VALUES
          (
            'activity-unsequenced',
            'thread-1',
            NULL,
            'info',
            'runtime.note',
            'unsequenced first',
            '{"source":"unsequenced"}',
            NULL,
            '2026-04-01T00:00:06.000Z'
          ),
          (
            'activity-sequence-2',
            'thread-1',
            NULL,
            'info',
            'runtime.note',
            'sequence two',
            '{"source":"sequence-2"}',
            2,
            '2026-04-01T00:00:04.000Z'
          ),
          (
            'activity-sequence-1',
            'thread-1',
            NULL,
            'info',
            'runtime.note',
            'sequence one',
            '{"source":"sequence-1"}',
            1,
            '2026-04-01T00:00:05.000Z'
          )
      `;

      const snapshot = yield* snapshotQuery.getSnapshot();
      const threadDetail = yield* snapshotQuery.getThreadDetailById(ThreadId.make("thread-1"));

      assert.equal(threadDetail._tag, "Some");
      if (threadDetail._tag === "Some") {
        assert.deepEqual(threadDetail.value.activities, snapshot.threads[0]?.activities ?? []);
      }

      assert.deepEqual(snapshot.threads[0]?.activities ?? [], [
        {
          id: asEventId("activity-unsequenced"),
          tone: "info",
          kind: "runtime.note",
          summary: "unsequenced first",
          payload: { source: "unsequenced" },
          turnId: null,
          createdAt: "2026-04-01T00:00:06.000Z",
        },
        {
          id: asEventId("activity-sequence-1"),
          tone: "info",
          kind: "runtime.note",
          summary: "sequence one",
          payload: { source: "sequence-1" },
          turnId: null,
          sequence: 1,
          createdAt: "2026-04-01T00:00:05.000Z",
        },
        {
          id: asEventId("activity-sequence-2"),
          tone: "info",
          kind: "runtime.note",
          summary: "sequence two",
          payload: { source: "sequence-2" },
          turnId: null,
          sequence: 2,
          createdAt: "2026-04-01T00:00:04.000Z",
        },
      ]);
    }),
  );

  it.effect("uses separate indexes for prompts and delegated questions in thread detail", () =>
    Effect.gen(function* () {
      const query = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const id = ThreadId.make("activity-indexes");
      const at = "2026-10-21T00:00:00.000Z";
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, created_at, updated_at
        ) VALUES (
          ${id}, 'p', 'Activity indexes', '{"instanceId":"codex","model":"gpt-5-codex"}', ${at}, ${at}
        )
      `;

      // Explain the actual query. Even one extra kind can rule out a partial index.
      const reads: Statement.Statement<unknown>[] = [];
      yield* query.getThreadDetailById(id).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          reads.push(statement);
          return Effect.succeed(statement);
        }),
      );
      const activities = reads.find((read) =>
        read.compile()[0].includes("projection_thread_activities"),
      );
      assert.isDefined(activities);
      const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN ${activities}`;
      const details = plan.map((row) => row.detail).join("\n");
      assert.include(details, "idx_projection_thread_activities_prompt_kinds");
      assert.include(details, "idx_projection_thread_activities_requester_questions");
      assert.include(details, "idx_projection_thread_activities_turn (thread_id=? AND turn_id=?)");
      yield* sql`DELETE FROM projection_threads WHERE thread_id = ${id}`;
    }),
  );

  it.effect("caps timeline rows, and the full snapshot drops superseded context readings", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_thread_activities`;
      yield* sql`DELETE FROM projection_state`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-activity-cap',
          'Activity Cap',
          '/tmp/activity-cap',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-04-01T00:00:00.000Z',
          '2026-04-01T00:00:00.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'thread-activity-cap',
          'project-activity-cap',
          'Thread activity cap',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          NULL,
          NULL,
          NULL,
          NULL,
          0,
          0,
          0,
          '2026-04-01T00:00:01.000Z',
          '2026-04-01T00:00:01.000Z',
          NULL
        )
      `;

      const totalActivities = MAX_THREAD_ACTIVITIES + 5;
      for (let index = 1; index <= totalActivities; index += 1) {
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id,
            thread_id,
            turn_id,
            tone,
            kind,
            summary,
            payload_json,
            sequence,
            created_at
          )
          VALUES (
            ${`activity-${index}`},
            'thread-activity-cap',
            NULL,
            'info',
            'runtime.note',
            ${`activity ${index}`},
            '{}',
            ${index},
            '2026-04-01T00:00:02.000Z'
          )
        `;
      }

      yield* sql`
        INSERT INTO projection_thread_subagents (
          thread_id, subagent_id, agent_thread_id, parent_agent_thread_id, spawn_call_id, transcript_agent_id,
          turn_id, agent_path, parent_agent_path, tree_depth, nickname, role, objective,
          status, requested_model, resolved_model, reasoning_effort, model_provenance,
          reasoning_effort_provenance, result_body, result_created_at, created_at, updated_at,
          agent_provider, session_provider, session_provider_instance_id
        )
        VALUES (
          'thread-activity-cap', 'agent-durable', 'agent-durable', NULL, 'spawn-durable',
          'agent-durable', NULL, '/root/agent-durable', '/root', 0, 'researcher',
          'Researcher', 'Inspect the projection', 'running', 'gpt-5.6-sol', NULL,
          'high', 'explicit', 'explicit', NULL, NULL,
          '2026-04-01T00:00:01.500Z', '2026-04-01T00:00:01.500Z',
          'codex', 'claudeAgent', 'not a valid id'
        )
      `;

      const snapshot = yield* snapshotQuery.getSnapshot();
      const threadDetail = yield* snapshotQuery.getThreadDetailById(
        ThreadId.make("thread-activity-cap"),
      );

      assert.equal(threadDetail._tag, "Some");
      if (threadDetail._tag === "Some") {
        assert.equal(threadDetail.value.activities.length, MAX_THREAD_ACTIVITIES);
        assert.equal(threadDetail.value.activities[0]?.id, asEventId("activity-6"));
        assert.equal(
          threadDetail.value.activities[MAX_THREAD_ACTIVITIES - 1]?.id,
          asEventId("activity-505"),
        );
        assert.deepEqual(threadDetail.value.subagents, [
          {
            id: "agent-durable",
            agentThreadId: "agent-durable",
            parentAgentThreadId: null,
            spawnCallId: "spawn-durable",
            transcriptAgentId: "agent-durable",
            turnId: null,
            agentPath: "/root/agent-durable",
            parentAgentPath: "/root",
            treeDepth: 0,
            // Who runs the agent is read back. The instance id stored above is
            // not a valid one, so it reads as unknown rather than failing the
            // whole snapshot.
            agentProvider: ProviderDriverKind.make("codex"),
            sessionProvider: ProviderDriverKind.make("claudeAgent"),
            nickname: "researcher",
            role: "Researcher",
            objective: "Inspect the projection",
            status: "running",
            requestedModel: "gpt-5.6-sol",
            resolvedModel: null,
            reasoningEffort: "high",
            modelProvenance: "explicit",
            reasoningEffortProvenance: "explicit",
            resultBody: null,
            resultCreatedAt: null,
            createdAt: "2026-04-01T00:00:01.500Z",
            updatedAt: "2026-04-01T00:00:01.500Z",
          },
        ]);
      }
      assert.equal(snapshot.threads[0]?.activities.length, MAX_THREAD_ACTIVITIES);
      assert.equal(snapshot.threads[0]?.subagents?.[0]?.id, "agent-durable");
      const restarted = yield* snapshotQuery.getCommandReadModel();
      assert.equal(restarted.threads[0]?.subagents?.[0]?.id, "agent-durable");
      assert.equal(restarted.threads[0]?.activities.length, 0);

      // Old open questions and approvals must survive a busy turn. Closed
      // prompt history still leaves the recent activity window as usual.
      const oldPrompts = [
        {
          id: "open-question",
          kind: "user-input.requested",
          payload: { requestId: "question", isBlocking: false },
        },
        { id: "open-approval", kind: "approval.requested", payload: { requestId: "approval" } },
        { id: "requester", kind: "agent.requester-question", payload: { requestId: "sender" } },
        { id: "closed-question", kind: "user-input.requested", payload: { requestId: "closed" } },
        {
          id: "closed-question-resolved",
          kind: "user-input.resolved",
          payload: { requestId: "closed" },
        },
      ];
      for (const [index, prompt] of oldPrompts.entries()) {
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, tone, kind, summary, payload_json, sequence, created_at
          ) VALUES (
            ${prompt.id}, 'thread-activity-cap', 'info', ${prompt.kind}, 'Prompt',
            ${JSON.stringify(prompt.payload)}, ${index}, '2026-03-01T00:00:00.000Z'
          )
        `;
      }
      // The newest plan update and the rest of its turn's outlive the window:
      // the activity popover renders the newest as the task list and times
      // its steps from the others. An earlier turn's plan does not.
      for (const [id, turnId, createdAt] of [
        ["plan-stale", "turn-plan-old", "2026-02-01T00:00:00.000Z"],
        ["plan-turn-start", "turn-plan", "2026-02-01T12:00:00.000Z"],
        ["plan-latest", "turn-plan", "2026-02-02T00:00:00.000Z"],
      ] as const) {
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
          ) VALUES (
            ${id}, 'thread-activity-cap', ${turnId}, 'info', 'turn.plan.updated', 'Plan updated',
            '{"plan":[{"step":"Ship","status":"inProgress"}]}', 0, ${createdAt}
          )
        `;
      }
      const retainedSnapshot = yield* snapshotQuery.getSnapshot();
      const retainedDetail = yield* snapshotQuery.getThreadDetailById(
        ThreadId.make("thread-activity-cap"),
      );
      assert.equal(retainedDetail._tag, "Some");
      if (retainedDetail._tag === "Some") {
        const activities = retainedDetail.value.activities;
        assert.equal(activities.length, MAX_THREAD_ACTIVITIES + 5);
        assert.deepEqual(
          activities.slice(0, 5).map((activity) => activity.id),
          ["plan-turn-start", "plan-latest", "open-question", "open-approval", "requester"],
        );
        assert.equal(
          activities.some((activity) => activity.id === "closed-question"),
          false,
        );
        assert.equal(
          activities.some((activity) => activity.id === "plan-stale"),
          false,
        );
        assert.deepEqual(retainedSnapshot.threads[0]?.activities, activities);
      }

      // A plan without a turn keeps just its newest update. An approval
      // inside the recent window also matches the prompt query, but appears once.
      yield* sql`
        UPDATE projection_thread_activities SET turn_id = NULL WHERE kind = 'turn.plan.updated'
      `;
      yield* sql`
        UPDATE projection_thread_activities SET sequence = ${totalActivities + 1}
        WHERE activity_id = 'open-approval'
      `;
      const overlapping = yield* snapshotQuery.getThreadDetailById(
        ThreadId.make("thread-activity-cap"),
      );
      assert.equal(overlapping._tag, "Some");
      if (overlapping._tag === "Some") {
        const activities = overlapping.value.activities;
        assert.equal(activities.length, MAX_THREAD_ACTIVITIES + 3);
        assert.deepEqual(
          activities.slice(0, 3).map((activity) => activity.id),
          ["plan-latest", "open-question", "requester"],
        );
        assert.equal(activities.filter((activity) => activity.id === "open-approval").length, 1);
      }
      yield* sql`
        UPDATE projection_threads
        SET latest_turn_id = 'turn-review'
        WHERE thread_id = 'thread-activity-cap'
      `;
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
        ) VALUES
          ('old-review', 'thread-activity-cap', 'turn-older', 'info', 'thread.action-requested',
           'Requested archive', '{}', 0, '2026-01-01T00:00:00.000Z'),
          ('review', 'thread-activity-cap', 'turn-review', 'info', 'thread.action-requested',
           'Requested archive', '{}', 0, '2026-01-01T00:00:00.000Z'),
          ('receipt', 'thread-activity-cap', 'turn-review', 'info', 'thread.action-answered',
           'Declined request', '{"activityId":"review"}', 1, '2026-01-01T00:00:01.000Z'),
          ('old-suggestion', 'thread-activity-cap', 'turn-older', 'info',
           'prompt-suggestion.updated', 'Prompt suggestion', '{"suggestion":"old"}', 0,
           '2026-01-01T00:00:00.000Z'),
          ('suggestion', 'thread-activity-cap', 'turn-review', 'info',
           'prompt-suggestion.updated', 'Prompt suggestion', '{"suggestion":"merge it"}', 2,
           '2026-01-01T00:00:02.000Z')
      `;
      const withReview = yield* snapshotQuery.getSnapshot();
      const reviewDetail = yield* snapshotQuery.getThreadDetailById(
        ThreadId.make("thread-activity-cap"),
      );
      assert.equal(reviewDetail._tag, "Some");
      if (reviewDetail._tag === "Some") {
        const ids = reviewDetail.value.activities.map((item) => item.id);
        assert.includeMembers(ids, ["review", "receipt", "suggestion"]);
        assert.notInclude(ids, asEventId("old-review"));
        assert.notInclude(ids, asEventId("old-suggestion"));
        assert.deepEqual(withReview.threads[0]?.activities, reviewDetail.value.activities);
      }

      yield* sql`DELETE FROM projection_thread_activities`;
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id,
          thread_id,
          turn_id,
          tone,
          kind,
          summary,
          payload_json,
          sequence,
          created_at
        )
        VALUES
          (
            'context-old-a',
            'thread-activity-cap',
            'turn-a',
            'info',
            'context-window.updated',
            'Old context A',
            '{"usedTokens":100,"maxTokens":1000}',
            1,
            '2026-04-01T00:00:02.000Z'
          ),
          (
            'runtime-between',
            'thread-activity-cap',
            'turn-a',
            'info',
            'runtime.note',
            'Runtime note',
            '{}',
            2,
            '2026-04-01T00:00:03.000Z'
          ),
          (
            'context-latest-a',
            'thread-activity-cap',
            'turn-a',
            'info',
            'context-window.updated',
            'Latest context A',
            '{"usedTokens":200,"maxTokens":1000}',
            3,
            '2026-04-01T00:00:04.000Z'
          ),
          (
            'context-latest-b',
            'thread-activity-cap',
            'turn-b',
            'info',
            'context-window.updated',
            'Latest context B',
            '{"usedTokens":300,"maxTokens":1000}',
            4,
            '2026-04-01T00:00:05.000Z'
          ),
          (
            'context-malformed-a',
            'thread-activity-cap',
            'turn-a',
            'info',
            'context-window.updated',
            'Malformed context A',
            '{"usedTokens":null}',
            5,
            '2026-04-01T00:00:06.000Z'
          ),
          (
            'context-zero-b',
            'thread-activity-cap',
            'turn-b',
            'info',
            'context-window.updated',
            'Unresolvable context B',
            '{"usedTokens":0}',
            6,
            '2026-04-01T00:00:07.000Z'
          )
      `;
      // In a room, two agents' readings outside any turn: each keeps its own.
      yield* sql`
        INSERT INTO projection_thread_activities (
          activity_id,
          thread_id,
          turn_id,
          participant_id,
          tone,
          kind,
          summary,
          payload_json,
          sequence,
          created_at
        )
        VALUES
          (
            'context-own-idle',
            'thread-activity-cap',
            NULL,
            NULL,
            'info',
            'context-window.updated',
            'Own agent context',
            '{"usedTokens":400,"maxTokens":1000}',
            7,
            '2026-04-01T00:00:08.000Z'
          ),
          (
            'context-astra-idle',
            'thread-activity-cap',
            NULL,
            'agent-astra',
            'info',
            'context-window.updated',
            'Astra context',
            '{"usedTokens":500,"maxTokens":1000}',
            8,
            '2026-04-01T00:00:09.000Z'
          )
      `;

      const compactedSnapshot = yield* snapshotQuery.getSnapshot();
      const compactedThreadDetail = yield* snapshotQuery.getThreadDetailById(
        ThreadId.make("thread-activity-cap"),
      );
      const expectedActivityIds = [
        "runtime-between",
        "context-latest-a",
        "context-latest-b",
        "context-malformed-a",
        "context-zero-b",
        "context-own-idle",
        "context-astra-idle",
      ].map(asEventId);

      assert.deepEqual(
        compactedSnapshot.threads[0]?.activities.map((activity) => activity.id),
        expectedActivityIds,
      );
      assert.equal(compactedThreadDetail._tag, "Some");
      if (compactedThreadDetail._tag === "Some") {
        // A thread's detail keeps the superseded reading: its window stays full.
        assert.deepEqual(
          compactedThreadDetail.value.activities.map((activity) => activity.id),
          [asEventId("context-old-a"), ...expectedActivityIds],
        );
      }
    }),
  );

  it.effect("sends a thread's detail its full window, superseded context readings included", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_thread_activities`;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, branch, worktree_path,
          latest_turn_id, created_at, updated_at, archived_at, deleted_at
        )
        VALUES (
          'thread-full-window', 'project-1', 'Long thread',
          '{"instanceId":"codex","model":"gpt-5-codex"}', NULL, NULL, NULL,
          '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z', NULL, NULL
        )
      `;

      // An older turn's steps fall outside the window. Every fifth row of the
      // newer turn is a reading that a later one supersedes.
      const total = MAX_THREAD_ACTIVITIES + 3;
      for (let index = 1; index <= total; index += 1) {
        const isReading = index > 3 && index % 5 === 0;
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
          ) VALUES (
            ${`row-${index}`}, 'thread-full-window', ${index <= 3 ? "turn-old" : "turn-new"},
            ${isReading ? "info" : "tool"},
            ${isReading ? "context-window.updated" : "tool.completed"},
            ${`row ${index}`},
            ${isReading ? '{"usedTokens":100,"maxTokens":1000}' : "{}"},
            ${index}, '2026-04-01T00:00:02.000Z'
          )
        `;
      }

      const detail = yield* snapshotQuery.getThreadDetailById(ThreadId.make("thread-full-window"));

      assert.equal(detail._tag, "Some");
      if (detail._tag === "Some") {
        // Full, so the chat knows turn-old's steps were cut and fetches them.
        assert.equal(detail.value.activities.length, MAX_THREAD_ACTIVITIES);
        assert.equal(detail.value.activities[0]?.id, asEventId("row-4"));
      }
    }),
  );

  it.effect("reads an older turn's whole activity after it leaves the thread window", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_thread_activities`;

      // An older turn's three rows, then a newer turn big enough to fill the
      // window, then one late row of the older turn.
      const rows = [
        { id: "old-1", turnId: "turn-old" },
        { id: "old-2", turnId: "turn-old" },
        ...Array.from({ length: MAX_THREAD_ACTIVITIES }, (_, index) => ({
          id: `new-${index + 1}`,
          turnId: "turn-new",
        })),
        { id: "old-3", turnId: "turn-old" },
      ];
      for (const [index, row] of rows.entries()) {
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, tone, kind, summary, payload_json, sequence, created_at
          ) VALUES (
            ${row.id}, 'thread-turn-history', ${row.turnId}, 'tool', 'tool.completed',
            ${row.id}, '{}', ${index + 1}, '2026-04-01T00:00:02.000Z'
          )
        `;
      }

      const activities = yield* snapshotQuery.getTurnActivities({
        threadId: ThreadId.make("thread-turn-history"),
        turnId: asTurnId("turn-old"),
      });

      assert.deepEqual(
        activities.map((activity) => activity.id),
        ["old-1", "old-2", "old-3"].map(asEventId),
      );
    }),
  );

  it.effect("finds a turn's last reply", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_thread_messages`;
      // By event number. The last reply has the oldest clock and sorts first by
      // id, so only the number finds it. A message without one is older still.
      const rows = [
        [1, "earlier-reply", "thread-one", "turn-a", "assistant", "2026-04-01T00:00:03.000Z"],
        [2, "closing-reply", "thread-one", "turn-a", "assistant", "2026-04-01T00:00:01.000Z"],
        [3, "question", "thread-one", "turn-a", "user", "2026-04-01T00:00:04.000Z"],
        [4, "next-reply", "thread-one", "turn-b", "assistant", "2026-04-01T00:00:05.000Z"],
        [5, "other-reply", "thread-other", "turn-a", "assistant", "2026-04-01T00:00:06.000Z"],
        [6, "unanswered", "thread-one", "turn-c", "user", "2026-04-01T00:00:07.000Z"],
        [null, "unnumbered", "thread-one", "turn-a", "assistant", "2026-04-01T00:00:08.000Z"],
      ] as const;
      for (const [sequence, messageId, threadId, turnId, role, createdAt] of rows) {
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, event_sequence,
            created_at, updated_at
          ) VALUES (
            ${messageId}, ${threadId}, ${turnId}, ${role}, ${messageId}, 0, ${sequence},
            ${createdAt}, ${createdAt}
          )
        `;
      }
      const lastReply = (turnId: string) =>
        snapshotQuery.getLastAssistantMessageId!({
          threadId: ThreadId.make("thread-one"),
          turnId: asTurnId(turnId),
        }).pipe(Effect.map(Option.getOrNull));

      assert.equal(yield* lastReply("turn-a"), "closing-reply");
      assert.equal(yield* lastReply("turn-c"), null);

      // Only the newest messages are searched, so a turn without a reply
      // doesn't read the whole chat. Three of the chat's came after the reply.
      const addLater = (first: number, last: number) => sql`
        WITH RECURSIVE later(n) AS (
          SELECT ${first} UNION ALL SELECT n + 1 FROM later WHERE n < ${last}
        )
        INSERT INTO projection_thread_messages (
          message_id, thread_id, turn_id, role, text, is_streaming, event_sequence,
          created_at, updated_at
        )
        SELECT 'later-' || n, 'thread-one', 'turn-later', 'user', 'Later', 0, 100 + n,
          '2026-04-01T00:01:00.000Z', '2026-04-01T00:01:00.000Z'
        FROM later
      `;
      const untilFull = MAX_THREAD_MESSAGES - 4;
      yield* addLater(1, untilFull);
      assert.equal(yield* lastReply("turn-a"), "closing-reply");
      yield* addLater(untilFull + 1, untilFull + 1);
      assert.equal(yield* lastReply("turn-a"), null);
    }),
  );

  it.effect("walks back to a turn's last reply without sorting the chat", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      // Explain the actual query. A sort would read every row before the first.
      const reads: Statement.Statement<unknown>[] = [];
      yield* snapshotQuery.getLastAssistantMessageId!({
        threadId: ThreadId.make("thread-one"),
        turnId: asTurnId("turn-a"),
      }).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          reads.push(statement);
          return Effect.succeed(statement);
        }),
      );
      const [read] = reads;
      assert.isDefined(read);
      const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN ${read}`;
      const details = plan.map((row) => row.detail).join("\n");
      assert.include(details, "idx_projection_thread_messages_event_order");
      assert.notInclude(details, "TEMP B-TREE");
    }),
  );

  it.effect("reads one message of a thread and whether a turn has a reply", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_thread_messages`;
      for (const [messageId, threadId, turnId, role] of [
        ["one-user", "thread-one", "turn-a", "user"],
        ["one-reply", "thread-one", "turn-a", "assistant"],
        ["one-question", "thread-one", "turn-b", "user"],
        ["other-reply", "thread-other", "turn-b", "assistant"],
      ]) {
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id, thread_id, turn_id, role, text, is_streaming, created_at, updated_at
          ) VALUES (
            ${messageId}, ${threadId}, ${turnId}, ${role}, ${`${messageId} text`}, 0,
            '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z'
          )
        `;
      }
      const threadId = ThreadId.make("thread-one");

      const reply = yield* snapshotQuery.getThreadMessage({
        threadId,
        messageId: asMessageId("one-reply"),
      });
      assert.equal(reply._tag === "Some" ? reply.value.text : null, "one-reply text");
      // Another thread's message is not this thread's.
      const elsewhere = yield* snapshotQuery.getThreadMessage({
        threadId,
        messageId: asMessageId("other-reply"),
      });
      assert.equal(elsewhere._tag, "None");

      assert.equal(
        yield* snapshotQuery.hasAssistantMessageForTurn({ threadId, turnId: asTurnId("turn-a") }),
        true,
      );
      assert.equal(
        yield* snapshotQuery.hasAssistantMessageForTurn({ threadId, turnId: asTurnId("turn-b") }),
        false,
      );
    }),
  );

  it.effect(
    "reads narrow ingestion context, moving threads, and workspace path usage directly",
    () =>
      Effect.gen(function* () {
        const snapshotQuery = yield* ProjectionSnapshotQuery;
        const sql = yield* SqlClient.SqlClient;

        yield* sql`DELETE FROM projection_threads`;
        yield* sql`DELETE FROM projection_thread_sessions`;

        const sideTurnsJson = JSON.stringify([
          {
            sideTurnId: "side-1",
            participantId: "participant-1",
            messageId: "msg-side-1",
            status: "running",
            requestId: "req-1",
            kind: "ask",
            startedAt: "2026-04-02T00:00:00.000Z",
          },
        ]);
        const moveJson = JSON.stringify({
          transferId: "move-1",
          target: { environmentId: "env-remote", label: "Mini" },
          agent: { provider: "codex", model: "gpt-5-codex" },
          phase: "exporting",
          cancelRequested: false,
          startedAt: "2026-04-02T00:00:00.000Z",
        });

        yield* sql`
          INSERT INTO projection_threads (
            thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
            branch, worktree_path, effective_cwd, latest_turn_id, created_at, updated_at,
            archived_at, deleted_at, side_turn, move_json
          ) VALUES
            (
              'thread-active-ctx', 'project-1', 'Active', '{"provider":"codex","model":"gpt-5-codex"}',
              'full-access', 'default', 'main', '/tmp/wt-active', NULL, NULL,
              '2026-04-02T00:00:00.000Z', '2026-04-02T00:00:00.000Z', NULL, NULL, ${sideTurnsJson}, ${moveJson}
            ),
            (
              'thread-archived-ctx', 'project-1', 'Archived', '{"provider":"codex","model":"gpt-5-codex"}',
              'full-access', 'default', 'main', NULL, '/tmp/cwd-archived', NULL,
              '2026-04-02T00:00:01.000Z', '2026-04-02T00:00:01.000Z', '2026-04-02T00:01:00.000Z', NULL, NULL, NULL
            ),
            (
              'thread-deleted-ctx', 'project-1', 'Deleted', '{"provider":"codex","model":"gpt-5-codex"}',
              'full-access', 'default', 'main', '/tmp/wt-deleted', NULL, NULL,
              '2026-04-02T00:00:02.000Z', '2026-04-02T00:00:02.000Z', NULL, '2026-04-02T00:02:00.000Z', NULL, NULL
            )
        `;
        yield* sql`
          INSERT INTO projection_thread_sessions (
            thread_id, status, provider_name, provider_instance_id, provider_session_id,
            provider_thread_id, runtime_mode, active_turn_id, last_error, updated_at
          ) VALUES (
            'thread-active-ctx', 'running', 'codex', 'codex-main', 'sess-1',
            'prov-thread-1', 'full-access', 'turn-1', NULL, '2026-04-02T00:00:00.000Z'
          )
        `;

        const active = yield* snapshotQuery.getThreadIngestionContext(
          ThreadId.make("thread-active-ctx"),
        );
        assert.equal(active._tag, "Some");
        if (active._tag === "Some") {
          assert.equal(active.value.id, "thread-active-ctx");
          assert.equal(active.value.session?.providerThreadId, "prov-thread-1");
          assert.equal(active.value.sideTurn?.sideTurnId, "side-1");
          assert.equal(active.value.sideTurns.length, 1);
        }
        assert.equal(
          (yield* snapshotQuery.getThreadIngestionContext(ThreadId.make("thread-archived-ctx")))
            ._tag,
          "None",
        );

        const guardSqlReads: Array<string> = [];
        const guard = yield* snapshotQuery.getThreadTurnStartGuardById!(
          ThreadId.make("thread-active-ctx"),
        ).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            guardSqlReads.push(statement.compile()[0]);
            return Effect.succeed(statement);
          }),
        );
        assert.equal(guardSqlReads.length, 1);
        assert.equal(guard._tag, "Some");
        if (guard._tag === "Some") {
          assert.equal(guard.value.id, "thread-active-ctx");
          assert.equal(guard.value.agentRequests.chainEpoch, 0);
          assert.equal(guard.value.childRequests.deliveryEpoch, 0);
          assert.equal(guard.value.move?.transferId, "move-1");
          assert.deepEqual(guard.value.queuedFollowUps, []);
        }
        assert.equal(
          (yield* snapshotQuery.getThreadTurnStartGuardById!(ThreadId.make("thread-archived-ctx")))
            ._tag,
          "None",
        );
        assert.equal(
          (yield* snapshotQuery.getThreadTurnStartGuardById!(ThreadId.make("thread-deleted-ctx")))
            ._tag,
          "None",
        );
        assert.equal(
          (yield* snapshotQuery.getThreadIngestionContext(ThreadId.make("thread-deleted-ctx")))
            ._tag,
          "None",
        );

        const moving = yield* snapshotQuery.listThreadsWithMove();
        assert.deepEqual(
          moving.map((entry) => [entry.threadId, entry.move.transferId]),
          [["thread-active-ctx", "move-1"]],
        );

        assert.equal(yield* snapshotQuery.isThreadWorkspacePathInUse("/tmp/wt-active"), true);
        assert.equal(yield* snapshotQuery.isThreadWorkspacePathInUse("/tmp/cwd-archived"), true);
        assert.equal(yield* snapshotQuery.isThreadWorkspacePathInUse("/tmp/wt-deleted"), false);
        assert.equal(yield* snapshotQuery.isThreadWorkspacePathInUse("/tmp/unused"), false);

        const insertSetup = (id: string, worktreePath: string, extra: object) => {
          const payload = JSON.stringify({ worktreePath, scriptId: "setup", ...extra });
          return sql`
            INSERT INTO projection_thread_activities (
              activity_id, thread_id, turn_id, tone, kind, summary, payload_json, created_at
            )
            VALUES (
              ${id}, 'thread-active-ctx', NULL, 'info', 'setup-script.started', 'Setup',
              ${payload}, '2026-02-24T00:00:06.000Z'
            )
          `;
        };
        yield* insertSetup("setup-new", "/tmp/new", { commandHash: "a" });
        yield* insertSetup("setup-old", "/tmp/old", {});
        const ran = (path: string, script: string, hash?: string) =>
          snapshotQuery.hasStartedWorktreeSetup!("thread-active-ctx", path, script, hash);
        assert.equal(yield* ran("/tmp/new", "setup"), true);
        assert.equal(yield* ran("/tmp/new", "setup", "a"), true);
        assert.equal(yield* ran("/tmp/new", "setup", "b"), false);
        assert.equal(yield* ran("/tmp/new", "other", "a"), false);
        // From before the command was recorded.
        assert.equal(yield* ran("/tmp/old", "setup", "b"), true);
      }),
  );

  it.effect("keeps only open questions actionable after a settled thread restarts", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("question-restart");
      const agentId = ThreadParticipantId.make("origin");
      const now = "2026-04-02T00:00:00.000Z";
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
          pending_user_input_count, created_at, updated_at
        ) VALUES (
          ${threadId}, 'questions', 'Report', '{"provider":"codex","model":"gpt-5-codex"}',
          'approval-required', 'default', 2, ${now}, ${now}
        )
      `;
      yield* sql`
        INSERT INTO projection_thread_sessions (
          thread_id, status, provider_name, runtime_mode, active_turn_id, updated_at
        ) VALUES (${threadId}, 'ready', 'codex', 'approval-required', NULL, ${now})
      `;
      const question = {
        isBlocking: false,
        responseMode: "message",
        canLeaveUnanswered: true,
        questions: [
          {
            id: "extras",
            header: "Extras",
            question: "Which extras?",
            multiSelect: true,
            options: ["Photos", "Costs"].map((label) => ({ label, description: label })),
          },
        ],
      };
      const events = [
        ["user-input.requested", "answered", agentId, question],
        ["user-input.requested", "stale", agentId, question],
        ["user-input.resolved", "answered", agentId, { answers: { extras: ["Costs"] } }],
        [
          "provider.user-input.respond.failed",
          "stale",
          agentId,
          { detail: "Unknown pending user-input request" },
        ],
        ["user-input.requested", "open", agentId, question],
        ["approval.requested", "approval", agentId, {}],
        ["user-input.requested", "other", "other-agent", question],
        [
          "provider.user-input.respond.failed",
          "open",
          agentId,
          { detail: "Temporary connection failure" },
        ],
      ] as const;
      for (const [index, [kind, requestId, participant, payload]] of events.entries()) {
        yield* sql`
          INSERT INTO projection_thread_activities (
            activity_id, thread_id, turn_id, participant_id, tone, kind, summary, payload_json,
            event_sequence, created_at
          ) VALUES (
            ${"question-event-" + index}, ${threadId}, ${"turn-" + requestId}, ${participant}, 'info',
            ${kind}, 'Prompt', ${JSON.stringify({ requestId, ...payload })}, ${index + 1}, ${now}
          )
        `;
      }
      const model = yield* snapshotQuery.getCommandReadModel();
      const thread = model.threads.find((item) => item.id === threadId);
      assert.isDefined(thread);
      assert.equal(thread.session?.status, "ready");
      const response = { requestId: "open", answers: {} };
      for (const reason of ["dismissed", "skipped", "replied_in_chat"] as const) {
        assert.isUndefined(
          unansweredResponseRefusal(thread, {
            ...response,
            unanswered: { extras: reason },
            ...(reason === "replied_in_chat" ? { reply: { text: "Include both" } } : {}),
          }),
        );
      }
      assert.deepEqual(
        thread.activities.map((activity) => activity.id),
        ["question-event-4", "question-event-6"],
      );
      const closed = messageQuestionClosures({ thread, agentId, agentLeft: true, createdAt: now });
      assert.equal(closed.length, 1);
      assert.equal(closed[0]?.requestId, ApprovalRequestId.make("open"));
      assert.equal(closed[0]?.activity.turnId, asTurnId("turn-open"));
      yield* sql`DELETE FROM projection_thread_activities WHERE thread_id = ${threadId}`;
      yield* sql`DELETE FROM projection_thread_sessions WHERE thread_id = ${threadId}`;
      yield* sql`DELETE FROM projection_threads WHERE thread_id = ${threadId}`;
    }),
  );

  it.effect("hydrates thread messages into the command read model", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`DELETE FROM projection_state`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-command-messages',
          'Command Messages',
          '/tmp/command-messages',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-04-02T00:00:00.000Z',
          '2026-04-02T00:00:00.000Z',
          NULL
        )
      `;

      for (const threadId of ["thread-command-messages-a", "thread-command-messages-b"]) {
        yield* sql`
          INSERT INTO projection_threads (
            thread_id,
            project_id,
            title,
            model_selection_json,
            runtime_mode,
            interaction_mode,
            branch,
            worktree_path,
            latest_turn_id,
            latest_user_message_at,
            pending_approval_count,
            pending_user_input_count,
            has_actionable_proposed_plan,
            created_at,
            updated_at,
            deleted_at
          )
          VALUES (
            ${threadId},
            'project-command-messages',
            'Command messages thread',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            NULL,
            NULL,
            NULL,
            NULL,
            0,
            0,
            0,
            '2026-04-02T00:00:01.000Z',
            '2026-04-02T00:00:01.000Z',
            NULL
          )
        `;
      }

      const messageRows = [
        {
          messageId: "message-a-1",
          threadId: "thread-command-messages-a",
          turnId: null,
          role: "user",
          text: "fix the graph rendering",
          // The unknown-kind entry simulates a schema-diverged instance sharing
          // this state directory; hydration must drop it, not fail the row.
          attachments:
            '[{"type":"file","kind":"archive","id":"attachment-0","name":"bundle.zip","mimeType":"application/zip","sizeBytes":4096},{"type":"file","kind":"pdf","id":"attachment-2","name":"datasheet.pdf","mimeType":"application/pdf","sizeBytes":689467},{"type":"image","id":"attachment-1","name":"screenshot.png","mimeType":"image/png","sizeBytes":2048}]',
          isStreaming: 0,
          createdAt: "2026-04-02T00:00:02.000Z",
        },
        {
          messageId: "message-a-2",
          threadId: "thread-command-messages-a",
          turnId: "turn-a-1",
          role: "assistant",
          text: "looking into it",
          attachments: null,
          isStreaming: 1,
          createdAt: "2026-04-02T00:00:03.000Z",
        },
        {
          messageId: "message-a-3",
          threadId: "thread-command-messages-a",
          turnId: null,
          role: "user",
          text: "please continue",
          attachments: null,
          isStreaming: 0,
          createdAt: "2026-04-02T00:00:04.000Z",
        },
        {
          messageId: "message-b-1",
          threadId: "thread-command-messages-b",
          turnId: null,
          role: "user",
          text: "unrelated thread message",
          attachments: null,
          isStreaming: 0,
          createdAt: "2026-04-02T00:00:05.000Z",
        },
      ] as const;
      for (const row of messageRows) {
        yield* sql`
          INSERT INTO projection_thread_messages (
            message_id,
            thread_id,
            turn_id,
            role,
            text,
            attachments_json,
            is_streaming,
            created_at,
            updated_at
          )
          VALUES (
            ${row.messageId},
            ${row.threadId},
            ${row.turnId},
            ${row.role},
            ${row.text},
            ${row.attachments},
            ${row.isStreaming},
            ${row.createdAt},
            ${row.createdAt}
          )
        `;
      }

      const commandReadModel = yield* snapshotQuery.getCommandReadModel();
      const threadA = commandReadModel.threads.find(
        (thread) => thread.id === ThreadId.make("thread-command-messages-a"),
      );
      const threadB = commandReadModel.threads.find(
        (thread) => thread.id === ThreadId.make("thread-command-messages-b"),
      );

      assert.deepEqual(
        threadA?.messages.map((message) => message.id),
        [asMessageId("message-a-1"), asMessageId("message-a-2"), asMessageId("message-a-3")],
      );
      assert.deepEqual(
        threadB?.messages.map((message) => message.id),
        [asMessageId("message-b-1")],
      );
      assert.equal(threadA?.messages[0]?.attachments?.length, 2);
      assert.equal(threadA?.messages[0]?.attachments?.[0]?.name, "datasheet.pdf");
      assert.equal(threadA?.messages[0]?.attachments?.[1]?.name, "screenshot.png");
      assert.equal(threadA?.messages[1]?.streaming, true);
      assert.equal(threadA?.messages[1]?.turnId, asTurnId("turn-a-1"));

      // The turn retry decider re-points the new turn at the newest user
      // message, so command-model hydration must make it findable.
      const lastUserMessage = threadA?.messages.findLast((message) => message.role === "user");
      assert.equal(lastUserMessage?.id, asMessageId("message-a-3"));

      const fullSnapshot = yield* snapshotQuery.getSnapshot();
      const fullThreadA = fullSnapshot.threads.find(
        (thread) => thread.id === ThreadId.make("thread-command-messages-a"),
      );
      assert.deepStrictEqual(threadA?.messages, fullThreadA?.messages);
    }),
  );

  it.effect("caps command read model thread messages to the newest rows", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_thread_messages`;
      yield* sql`DELETE FROM projection_state`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-message-cap',
          'Message Cap',
          '/tmp/message-cap',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-04-02T01:00:00.000Z',
          '2026-04-02T01:00:00.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'thread-message-cap',
          'project-message-cap',
          'Thread message cap',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          NULL,
          NULL,
          NULL,
          NULL,
          0,
          0,
          0,
          '2026-04-02T01:00:01.000Z',
          '2026-04-02T01:00:01.000Z',
          NULL
        )
      `;

      const totalMessages = MAX_THREAD_MESSAGES + 5;
      const messageIdAt = (index: number) => `message-cap-${String(index).padStart(4, "0")}`;
      const messageCreatedAt = (index: number) =>
        `2026-04-02T01:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(
          index % 60,
        ).padStart(2, "0")}.000Z`;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          for (let index = 1; index <= totalMessages; index += 1) {
            yield* sql`
              INSERT INTO projection_thread_messages (
                message_id,
                event_sequence,
                thread_id,
                turn_id,
                role,
                text,
                attachments_json,
                is_streaming,
                created_at,
                updated_at
              )
              VALUES (
                ${messageIdAt(index)},
                ${index},
                'thread-message-cap',
                NULL,
                ${index % 2 === 1 ? "user" : "assistant"},
                ${`message ${index}`},
                NULL,
                0,
                ${messageCreatedAt(totalMessages - index)},
                ${messageCreatedAt(totalMessages - index)}
              )
            `;
          }
        }),
      );

      // A second long chat has legacy messages with no event sequence and
      // identical timestamps. The message id breaks ties, not insertion order.
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, created_at, updated_at
        )
        SELECT 'legacy', project_id, title, model_selection_json, created_at, updated_at
        FROM projection_threads WHERE thread_id = 'thread-message-cap'
      `;
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, role, text, is_streaming, created_at, updated_at
        )
        SELECT 'legacy-' || message_id, 'legacy', role, text, 0,
          ${messageCreatedAt(0)}, ${messageCreatedAt(0)}
        FROM projection_thread_messages WHERE thread_id = 'thread-message-cap'
        ORDER BY message_id DESC
      `;
      const id = ThreadId.make("thread-message-cap");
      // A retry outside the visible window still gets the original message.
      const retry = Option.getOrThrow(
        yield* snapshotQuery.getThreadForTurnStart!(id, asMessageId(messageIdAt(1))),
      );
      assert.equal(retry.first, false);
      assert.deepEqual(
        retry.thread.messages.map((message) => message.id),
        [messageIdAt(1)],
      );
      assert.deepEqual(retry.thread.checkpoints, []);
      assert.deepEqual(retry.thread.activities, []);
      assert.equal(retry.wholeHistory, false);
      assert.equal(retry.messageCount, totalMessages);
      // With the history asked for it is all there, past the newest rows: the
      // prompt can quote a message from far back.
      const whole = Option.getOrThrow(
        yield* snapshotQuery.getThreadForTurnStart!(id, asMessageId(messageIdAt(totalMessages)), {
          wholeHistory: true,
        }),
      );
      assert.equal(whole.wholeHistory, true);
      assert.equal(whole.thread.messages.length, totalMessages);
      const recent = Option.getOrThrow(
        yield* snapshotQuery.getThreadDetailById(id, { messages: "recent" }),
      );
      assert.equal(recent.messages.length, MAX_THREAD_MESSAGES);
      // The state is the full read without the history.
      const full = Option.getOrThrow(yield* snapshotQuery.getThreadDetailById(id));
      const state = Option.getOrThrow(yield* snapshotQuery.getThreadStateById!(id));
      assert.equal(full.messages.length, totalMessages);
      assert.deepEqual(state, {
        ...full,
        messages: [],
        checkpoints: [],
        activities: [],
      } as typeof state);
      assert.isTrue(Option.isNone(yield* snapshotQuery.getThreadStateById!(ThreadId.make("none"))));
      let statements = 0;
      const last = Option.getOrThrow(
        yield* snapshotQuery.getThreadForTurnStart!(
          id,
          asMessageId(messageIdAt(totalMessages)),
        ).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements++;
            return Effect.succeed(statement);
          }),
        ),
      );
      assert.equal(last.thread.messages.length, 1);
      assert.equal(statements, 7);
      const legacyLast = asMessageId("legacy-" + messageIdAt(totalMessages));
      yield* sql`UPDATE projection_thread_messages SET sent_from = '{"kind":"computer","place":"here"}'
        WHERE message_id = ${legacyLast}`;
      const legacyDevice = () =>
        snapshotQuery.getThreadForTurnStart!(ThreadId.make("legacy"), legacyLast).pipe(
          Effect.map(Option.getOrThrow),
          Effect.map((result) => result.previous),
        );
      assert.isUndefined(yield* legacyDevice());
      // The answered turn lies outside the first page. Legacy order uses ids.
      yield* sql`UPDATE projection_thread_messages SET sent_from = '{"kind":"phone"}'
        WHERE message_id = ${"legacy-" + messageIdAt(totalMessages - 12)}`;
      assert.deepEqual(yield* legacyDevice(), { kind: "phone" });
      // A restore that left packages out has to reach the agent's next turn,
      // until the agent has answered once.
      yield* sql`UPDATE projection_threads SET worktree_path = '/repo/topic' WHERE thread_id = 'legacy'`;
      const restoredWith = (payload: string, createdAt: string) =>
        Effect.gen(function* () {
          yield* sql`DELETE FROM projection_thread_activities WHERE thread_id = 'legacy'`;
          yield* sql`
            INSERT INTO projection_thread_activities (
              activity_id, thread_id, tone, kind, summary, payload_json, sequence, created_at
            ) VALUES (
              'restored', 'legacy', 'info', 'setup-script.skipped', 'Restored',
              ${payload}, 1, ${createdAt}
            )`;
          const read = yield* snapshotQuery.getThreadForTurnStart!(
            ThreadId.make("legacy"),
            legacyLast,
          );
          return Option.getOrThrow(read).thread.activities.length;
        });
      const afterMessages = "2026-04-03T00:00:00.000Z";
      assert.equal(yield* restoredWith('{"clearedPackages":true}', afterMessages), 1);
      assert.equal(yield* restoredWith("{}", afterMessages), 0);
      assert.equal(yield* restoredWith('{"clearedPackages":true}', "2026-04-01T00:00:00.000Z"), 0);
      yield* sql`DELETE FROM projection_thread_activities WHERE thread_id = 'legacy'`;
      const commandReadModel = yield* snapshotQuery.getCommandReadModel();
      const legacy = commandReadModel.threads.find((entry) => entry.id === ThreadId.make("legacy"));
      assert.equal(legacy?.messages.length, MAX_THREAD_MESSAGES);
      assert.equal(legacy?.messages[0]?.id, asMessageId(`legacy-${messageIdAt(6)}`));
      const thread = commandReadModel.threads.find(
        (entry) => entry.id === ThreadId.make("thread-message-cap"),
      );

      assert.equal(thread?.messages.length, MAX_THREAD_MESSAGES);
      assert.equal(thread?.messages[0]?.id, asMessageId(messageIdAt(6)));
      assert.equal(
        thread?.messages[MAX_THREAD_MESSAGES - 1]?.id,
        asMessageId(messageIdAt(totalMessages)),
      );
    }),
  );

  it.effect("uses projection_threads.latest_turn_id for targeted thread latest turn queries", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_turns`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-1',
          'Project 1',
          '/tmp/project-1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-04-02T00:00:00.000Z',
          '2026-04-02T00:00:01.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          archived_at,
          deleted_at
        )
        VALUES (
          'thread-1',
          'project-1',
          'Thread 1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          NULL,
          NULL,
          'turn-running',
          '2026-04-02T00:00:04.000Z',
          0,
          0,
          0,
          '2026-04-02T00:00:02.000Z',
          '2026-04-02T00:00:03.000Z',
          NULL,
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          source_proposed_plan_thread_id,
          source_proposed_plan_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json,
          checkpoint_completed_at
        )
        VALUES
          (
            'thread-1',
            'turn-completed',
            'message-user-1',
            NULL,
            NULL,
            'message-assistant-1',
            'completed',
            '2026-04-02T00:00:05.000Z',
            '2026-04-02T00:00:06.000Z',
            '2026-04-02T00:00:20.000Z',
            5,
            'checkpoint-5',
            'ready',
            '[]',
            '2026-04-02T00:00:20.000Z'
          ),
          (
            'thread-1',
            'turn-running',
            'message-user-2',
            NULL,
            NULL,
            NULL,
            'running',
            '2026-04-02T00:00:30.000Z',
            '2026-04-02T00:00:30.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            '[]',
            NULL
          )
      `;

      const threadShell = yield* snapshotQuery.getThreadShellById(ThreadId.make("thread-1"));
      assert.equal(threadShell._tag, "Some");
      if (threadShell._tag === "Some") {
        assert.equal(threadShell.value.latestTurn?.turnId, asTurnId("turn-running"));
        assert.equal(threadShell.value.latestTurn?.state, "running");
        assert.equal(threadShell.value.latestTurn?.startedAt, "2026-04-02T00:00:30.000Z");
      }

      const threadDetail = yield* snapshotQuery.getThreadDetailById(ThreadId.make("thread-1"));
      assert.equal(threadDetail._tag, "Some");
      if (threadDetail._tag === "Some") {
        assert.equal(threadDetail.value.latestTurn?.turnId, asTurnId("turn-running"));
        assert.equal(threadDetail.value.latestTurn?.state, "running");
        assert.equal(threadDetail.value.latestTurn?.startedAt, "2026-04-02T00:00:30.000Z");
      }
    }),
  );

  it.effect("uses projection_threads.latest_turn_id for bulk command and shell snapshots", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_turns`;
      yield* sql`DELETE FROM projection_state`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-1',
          'Project 1',
          '/tmp/project-1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-04-03T00:00:00.000Z',
          '2026-04-03T00:00:01.000Z',
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          archived_at,
          deleted_at
        )
        VALUES (
          'thread-1',
          'project-1',
          'Thread 1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          NULL,
          NULL,
          'turn-running',
          '2026-04-03T00:00:04.000Z',
          0,
          0,
          0,
          '2026-04-03T00:00:02.000Z',
          '2026-04-03T00:00:03.000Z',
          NULL,
          NULL
        )
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          source_proposed_plan_thread_id,
          source_proposed_plan_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json
        )
        VALUES
          (
            'thread-1',
            'turn-running',
            'message-user-2',
            NULL,
            NULL,
            NULL,
            'running',
            '2026-04-03T00:00:30.000Z',
            '2026-04-03T00:00:30.000Z',
            NULL,
            NULL,
            NULL,
            NULL,
            '[]'
          ),
          (
            'thread-1',
            'turn-completed',
            'message-user-1',
            NULL,
            NULL,
            'message-assistant-1',
            'completed',
            '2026-04-03T00:00:05.000Z',
            '2026-04-03T00:00:06.000Z',
            '2026-04-03T00:00:20.000Z',
            NULL,
            NULL,
            NULL,
            '[]'
          )
      `;

      yield* sql`
        INSERT INTO projection_state (projector, last_applied_sequence, updated_at)
        VALUES
          (${ORCHESTRATION_PROJECTOR_NAMES.projects}, 3, '2026-04-03T00:00:40.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threads}, 3, '2026-04-03T00:00:40.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadMessages}, 3, '2026-04-03T00:00:40.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadProposedPlans}, 3, '2026-04-03T00:00:40.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadActivities}, 3, '2026-04-03T00:00:40.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.threadSessions}, 3, '2026-04-03T00:00:40.000Z'),
          (${ORCHESTRATION_PROJECTOR_NAMES.checkpoints}, 3, '2026-04-03T00:00:40.000Z')
      `;

      const commandReadModel = yield* snapshotQuery.getCommandReadModel();
      assert.equal(commandReadModel.threads[0]?.latestTurn?.turnId, asTurnId("turn-running"));
      assert.equal(commandReadModel.threads[0]?.latestTurn?.state, "running");

      const shellSnapshot = yield* snapshotQuery.getShellSnapshot();
      assert.equal(shellSnapshot.threads[0]?.latestTurn?.turnId, asTurnId("turn-running"));
      assert.equal(shellSnapshot.threads[0]?.latestTurn?.state, "running");

      const fullSnapshot = yield* snapshotQuery.getSnapshot();
      assert.equal(fullSnapshot.threads[0]?.latestTurn?.turnId, asTurnId("turn-running"));
      assert.equal(fullSnapshot.threads[0]?.latestTurn?.state, "running");
    }),
  );

  it.effect("keeps deleted project and thread tombstones in the command read model", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_turns`;
      yield* sql`DELETE FROM projection_state`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-deleted',
          'Deleted Project',
          '/tmp/deleted-project',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-04-05T00:00:00.000Z',
          '2026-04-05T00:00:01.000Z',
          '2026-04-05T00:00:02.000Z'
        )
      `;

      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          archived_at,
          deleted_at
        )
        VALUES (
          'thread-deleted',
          'project-deleted',
          'Deleted Thread',
          '{"provider":"codex","model":"gpt-5-codex"}',
          'full-access',
          'default',
          NULL,
          NULL,
          'turn-deleted',
          NULL,
          0,
          0,
          0,
          '2026-04-05T00:00:03.000Z',
          '2026-04-05T00:00:04.000Z',
          NULL,
          '2026-04-05T00:00:05.000Z'
        )
      `;

      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          source_proposed_plan_thread_id,
          source_proposed_plan_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json
        )
        VALUES (
          'thread-deleted',
          'turn-deleted',
          'message-deleted-user',
          NULL,
          NULL,
          'message-deleted-assistant',
          'completed',
          '2026-04-05T00:00:04.100Z',
          '2026-04-05T00:00:04.200Z',
          '2026-04-05T00:00:04.300Z',
          NULL,
          NULL,
          NULL,
          '[]'
        )
      `;

      const commandReadModel = yield* snapshotQuery.getCommandReadModel();
      assert.equal(commandReadModel.projects[0]?.id, asProjectId("project-deleted"));
      assert.equal(commandReadModel.projects[0]?.deletedAt, "2026-04-05T00:00:02.000Z");
      assert.equal(commandReadModel.threads[0]?.id, ThreadId.make("thread-deleted"));
      assert.equal(commandReadModel.threads[0]?.deletedAt, "2026-04-05T00:00:05.000Z");
      assert.equal(commandReadModel.threads[0]?.latestTurn?.turnId, asTurnId("turn-deleted"));
      assert.equal(commandReadModel.threads[0]?.latestTurn?.state, "completed");

      const fullSnapshot = yield* snapshotQuery.getSnapshot();
      assert.equal(fullSnapshot.threads[0]?.id, ThreadId.make("thread-deleted"));
      assert.equal(fullSnapshot.threads[0]?.latestTurn?.turnId, asTurnId("turn-deleted"));
      assert.equal(fullSnapshot.threads[0]?.latestTurn?.state, "completed");

      const shellSnapshot = yield* snapshotQuery.getShellSnapshot();
      assert.equal(shellSnapshot.projects.length, 0);
      assert.deepEqual(yield* snapshotQuery.listProjectShells(), []);
      assert.equal(shellSnapshot.threads.length, 0);
    }),
  );

  it.effect("sums each thread's own turn file summaries into its shell diff stat", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_turns`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-1',
          'Project 1',
          '/tmp/project-1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-07-01T00:00:00.000Z',
          '2026-07-01T00:00:01.000Z',
          NULL
        )
      `;

      // Two threads in one checkout: the whole point of the per-thread rollup
      // is that they do not report the same numbers.
      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          archived_at,
          deleted_at
        )
        VALUES
          (
            'thread-busy',
            'project-1',
            'Busy thread',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            NULL,
            NULL,
            NULL,
            NULL,
            0,
            0,
            0,
            '2026-07-01T00:00:02.000Z',
            '2026-07-01T00:00:03.000Z',
            NULL,
            NULL
          ),
          (
            'thread-quiet',
            'project-1',
            'Quiet thread',
            '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access',
            'default',
            NULL,
            NULL,
            NULL,
            NULL,
            0,
            0,
            0,
            '2026-07-01T00:00:02.000Z',
            '2026-07-01T00:00:03.000Z',
            NULL,
            NULL
          )
      `;

      // thread-busy: two captured turns plus a provider-reported fallback
      // (status "missing", which the turn timeline renders like any other), and
      // a turn that touched nothing. thread-quiet only ever touched nothing.
      yield* sql`
        INSERT INTO projection_turns (
          thread_id,
          turn_id,
          pending_message_id,
          source_proposed_plan_thread_id,
          source_proposed_plan_id,
          assistant_message_id,
          state,
          requested_at,
          started_at,
          completed_at,
          checkpoint_turn_count,
          checkpoint_ref,
          checkpoint_status,
          checkpoint_files_json,
          checkpoint_completed_at
        )
        VALUES
          (
            'thread-busy',
            'turn-1',
            NULL,
            NULL,
            NULL,
            'message-1',
            'completed',
            '2026-07-01T00:00:10.000Z',
            '2026-07-01T00:00:10.000Z',
            '2026-07-01T00:00:11.000Z',
            1,
            'checkpoint-1',
            'ready',
            '[{"path":"a.ts","kind":"modified","additions":10,"deletions":2},{"path":"b.ts","kind":"added","additions":5,"deletions":0}]',
            '2026-07-01T00:00:11.000Z'
          ),
          (
            'thread-busy',
            'turn-2',
            NULL,
            NULL,
            NULL,
            'message-2',
            'completed',
            '2026-07-01T00:00:20.000Z',
            '2026-07-01T00:00:20.000Z',
            '2026-07-01T00:00:21.000Z',
            2,
            'checkpoint-2',
            'ready',
            '[{"path":"a.ts","kind":"modified","additions":1,"deletions":7}]',
            '2026-07-01T00:00:21.000Z'
          ),
          (
            'thread-busy',
            'turn-3',
            NULL,
            NULL,
            NULL,
            'message-3',
            'completed',
            '2026-07-01T00:00:30.000Z',
            '2026-07-01T00:00:30.000Z',
            '2026-07-01T00:00:31.000Z',
            3,
            'provider-diff:event-3',
            'missing',
            '[{"path":"c.ts","kind":"modified","additions":4,"deletions":3}]',
            '2026-07-01T00:00:31.000Z'
          ),
          (
            'thread-busy',
            'turn-4',
            NULL,
            NULL,
            NULL,
            'message-4',
            'completed',
            '2026-07-01T00:00:40.000Z',
            '2026-07-01T00:00:40.000Z',
            '2026-07-01T00:00:41.000Z',
            4,
            'checkpoint-4',
            'ready',
            '[]',
            '2026-07-01T00:00:41.000Z'
          ),
          (
            'thread-quiet',
            'turn-5',
            NULL,
            NULL,
            NULL,
            'message-5',
            'completed',
            '2026-07-01T00:00:50.000Z',
            '2026-07-01T00:00:50.000Z',
            '2026-07-01T00:00:51.000Z',
            1,
            'checkpoint-5',
            'ready',
            '[]',
            '2026-07-01T00:00:51.000Z'
          )
      `;

      const shellSnapshot = yield* snapshotQuery.getShellSnapshot();
      const busy = shellSnapshot.threads.find(
        (thread) => thread.id === ThreadId.make("thread-busy"),
      );
      const quiet = shellSnapshot.threads.find(
        (thread) => thread.id === ThreadId.make("thread-quiet"),
      );
      assert.deepEqual(busy?.cumulativeDiffStat, { additions: 20, deletions: 12 });
      // No turn has reported a file, so the row has nothing to print -- which is
      // not the same claim as "+0 -0".
      assert.equal(quiet?.cumulativeDiffStat, null);

      // The incremental thread-upserted path has to agree with the snapshot, or
      // the badge would drift between a reload and a live update.
      const busyShell = yield* snapshotQuery.getThreadShellById(ThreadId.make("thread-busy"));
      assert.equal(busyShell._tag, "Some");
      if (busyShell._tag === "Some") {
        assert.deepEqual(busyShell.value.cumulativeDiffStat, { additions: 20, deletions: 12 });
      }

      // Ingestion needs the active shell without the sidebar's line totals.
      const eventShell = yield* snapshotQuery.getThreadShellById(ThreadId.make("thread-busy"), {
        includeDiffStat: false,
      });
      assert.deepEqual(Option.getOrThrow(eventShell), {
        ...Option.getOrThrow(busyShell),
        cumulativeDiffStat: null,
      });

      const quietShell = yield* snapshotQuery.getThreadShellById(ThreadId.make("thread-quiet"));
      assert.equal(quietShell._tag, "Some");
      if (quietShell._tag === "Some") {
        assert.equal(quietShell.value.cumulativeDiffStat, null);
      }

      // Once a finished turn carries a measurement, the badge starts from it
      // and adds only later turns' summaries: turn 2's measurement (+6 -1)
      // replaces turns 1 and 2's sums, turn 3's summary (+4 -3) still adds.
      const busyCumulativeDiffStat = Effect.gen(function* () {
        const snapshot = yield* snapshotQuery.getShellSnapshot();
        const shell = yield* snapshotQuery.getThreadShellById(ThreadId.make("thread-busy"));
        const fromSnapshot = snapshot.threads.find(
          (thread) => thread.id === ThreadId.make("thread-busy"),
        )?.cumulativeDiffStat;
        assert.deepEqual(
          shell._tag === "Some" ? shell.value.cumulativeDiffStat : undefined,
          fromSnapshot,
        );
        return fromSnapshot;
      });
      yield* sql`
        UPDATE projection_turns
        SET checkpoint_thread_diff_stat_json = '{"additions":6,"deletions":1}'
        WHERE thread_id = 'thread-busy' AND turn_id = 'turn-2'
      `;
      assert.deepEqual(yield* busyCumulativeDiffStat, { additions: 10, deletions: 4 });

      // A newer measurement wins even when its own turn touched no files.
      yield* sql`
        UPDATE projection_turns
        SET checkpoint_thread_diff_stat_json = '{"additions":0,"deletions":0}'
        WHERE thread_id = 'thread-busy' AND turn_id = 'turn-4'
      `;
      assert.deepEqual(yield* busyCumulativeDiffStat, { additions: 0, deletions: 0 });

      // Turn 2's measurement stays for the baseline checks below, which show a
      // measurement at or below the baseline stops counting too.
      yield* sql`
        UPDATE projection_turns
        SET checkpoint_thread_diff_stat_json = NULL
        WHERE thread_id = 'thread-busy' AND turn_id = 'turn-4'
      `;

      // Committing everything in the checkout advances thread-busy's baseline
      // past its last completed turn. Its badge has to go quiet, and the turns
      // it already reported must stop counting -- in the snapshot and in the
      // incremental per-thread query alike.
      yield* sql`
        UPDATE projection_threads
        SET diff_stat_baseline_turn_count = 2
        WHERE thread_id = 'thread-busy'
      `;

      const afterPartialRebase = yield* snapshotQuery.getShellSnapshot();
      // Turns 1 and 2 (+11 -9) drop out; turn 3's provider-reported diff
      // (+4 -3) still counts, turn 4 touched nothing.
      assert.deepEqual(
        afterPartialRebase.threads.find((thread) => thread.id === ThreadId.make("thread-busy"))
          ?.cumulativeDiffStat,
        { additions: 4, deletions: 3 },
      );

      yield* sql`
        UPDATE projection_threads
        SET diff_stat_baseline_turn_count = 4
        WHERE thread_id = 'thread-busy'
      `;

      const afterFullRebase = yield* snapshotQuery.getShellSnapshot();
      const rebasedBusy = afterFullRebase.threads.find(
        (thread) => thread.id === ThreadId.make("thread-busy"),
      );
      assert.equal(rebasedBusy?.cumulativeDiffStat, null);
      assert.equal(rebasedBusy?.diffStatBaselineTurnCount, 4);

      const rebasedBusyShell = yield* snapshotQuery.getThreadShellById(
        ThreadId.make("thread-busy"),
      );
      assert.equal(rebasedBusyShell._tag, "Some");
      if (rebasedBusyShell._tag === "Some") {
        assert.equal(rebasedBusyShell.value.cumulativeDiffStat, null);
        assert.equal(rebasedBusyShell.value.diffStatBaselineTurnCount, 4);
      }
    }),
  );

  it.effect("reports where each thread works and the baseline it could advance to", () =>
    Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_turns`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES (
          'project-1',
          'Project 1',
          '/tmp/project-1',
          '{"provider":"codex","model":"gpt-5-codex"}',
          '[]',
          '2026-07-01T00:00:00.000Z',
          '2026-07-01T00:00:01.000Z',
          NULL
        )
      `;

      // One thread on the project root, one in a worktree, one archived (which
      // still needs a baseline so unarchiving does not resurrect a stale total).
      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          effective_cwd,
          diff_stat_baseline_turn_count,
          latest_turn_id,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          has_actionable_proposed_plan,
          created_at,
          updated_at,
          archived_at,
          deleted_at
        )
        VALUES
          (
            'thread-root', 'project-1', 'Root thread',
            '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default',
            NULL, NULL, NULL, 1, NULL, NULL, 0, 0, 0,
            '2026-07-01T00:00:02.000Z', '2026-07-01T00:00:03.000Z', NULL, NULL
          ),
          (
            'thread-worktree', 'project-1', 'Worktree thread',
            '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default',
            NULL, '/tmp/worktrees/feature', NULL, 0, NULL, NULL, 0, 0, 0,
            '2026-07-01T00:00:02.000Z', '2026-07-01T00:00:03.000Z', NULL, NULL
          ),
          (
            'thread-archived', 'project-1', 'Archived thread',
            '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default',
            NULL, NULL, NULL, 0, NULL, NULL, 0, 0, 0,
            '2026-07-01T00:00:02.000Z', '2026-07-01T00:00:03.000Z',
            '2026-07-01T00:00:04.000Z', NULL
          ),
          (
            'thread-deleted', 'project-1', 'Deleted thread',
            '{"provider":"codex","model":"gpt-5-codex"}', 'full-access', 'default',
            NULL, NULL, NULL, 0, NULL, NULL, 0, 0, 0,
            '2026-07-01T00:00:02.000Z', '2026-07-01T00:00:03.000Z', NULL,
            '2026-07-01T00:00:05.000Z'
          )
      `;

      // thread-root finished turns 1 and 2; thread-worktree's only turn is
      // still running, so it has nothing to rebase to yet.
      yield* sql`
        INSERT INTO projection_turns (
          thread_id, turn_id, pending_message_id, source_proposed_plan_thread_id,
          source_proposed_plan_id, assistant_message_id, state, requested_at,
          started_at, completed_at, checkpoint_turn_count, checkpoint_ref,
          checkpoint_status, checkpoint_files_json, checkpoint_completed_at
        )
        VALUES
          (
            'thread-root', 'turn-1', NULL, NULL, NULL, 'message-1', 'completed',
            '2026-07-01T00:00:10.000Z', '2026-07-01T00:00:10.000Z',
            '2026-07-01T00:00:11.000Z', 1, 'checkpoint-1', 'ready', '[]',
            '2026-07-01T00:00:11.000Z'
          ),
          (
            'thread-root', 'turn-2', NULL, NULL, NULL, 'message-2', 'completed',
            '2026-07-01T00:00:20.000Z', '2026-07-01T00:00:20.000Z',
            '2026-07-01T00:00:21.000Z', 2, 'checkpoint-2', 'ready', '[]',
            '2026-07-01T00:00:21.000Z'
          ),
          (
            'thread-worktree', 'turn-3', NULL, NULL, NULL, NULL, 'running',
            '2026-07-01T00:00:30.000Z', '2026-07-01T00:00:30.000Z',
            NULL, NULL, NULL, NULL, '[]', NULL
          )
      `;

      const baselines = yield* snapshotQuery.listThreadDiffStatBaselines();

      assert.deepEqual(
        baselines.map((row) => row.threadId),
        [
          ThreadId.make("thread-archived"),
          ThreadId.make("thread-root"),
          ThreadId.make("thread-worktree"),
        ],
      );

      const root = baselines.find((row) => row.threadId === ThreadId.make("thread-root"));
      assert.equal(root?.workspaceRoot, "/tmp/project-1");
      assert.equal(root?.worktreePath, null);
      assert.equal(root?.baselineTurnCount, 1);
      assert.equal(root?.latestCompletedCheckpointTurnCount, 2);

      const worktree = baselines.find((row) => row.threadId === ThreadId.make("thread-worktree"));
      assert.equal(worktree?.worktreePath, "/tmp/worktrees/feature");
      assert.equal(worktree?.latestCompletedCheckpointTurnCount, null);
    }),
  );
});

it.effect(
  "ProjectionSnapshotQuery dedupes repository identity resolution by workspace root and skips deleted projects for shell snapshots",
  () => {
    const resolveCalls: string[] = [];
    const layer = OrchestrationProjectionSnapshotQueryLive.pipe(
      Layer.provideMerge(
        Layer.succeed(RepositoryIdentityResolver, {
          resolve: (cwd: string) =>
            Effect.sync(() => {
              resolveCalls.push(cwd);
              return {
                canonicalKey: `github.com/acme${cwd}`,
                locator: {
                  source: "git-remote" as const,
                  remoteName: "origin",
                  remoteUrl: `https://github.com/acme${cwd}.git`,
                },
                rootPath: cwd,
              };
            }),
        }),
      ),
      Layer.provideMerge(SqlitePersistenceMemory),
    );

    return Effect.gen(function* () {
      const snapshotQuery = yield* ProjectionSnapshotQuery;
      const sql = yield* SqlClient.SqlClient;

      yield* sql`DELETE FROM projection_projects`;
      yield* sql`DELETE FROM projection_threads`;
      yield* sql`DELETE FROM projection_turns`;
      yield* sql`DELETE FROM projection_state`;

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        )
        VALUES
          (
            'project-1',
            'Shared Project 1',
            '/tmp/shared-root',
            '{"provider":"codex","model":"gpt-5-codex"}',
            '[]',
            '2026-04-04T00:00:00.000Z',
            '2026-04-04T00:00:01.000Z',
            NULL
          ),
          (
            'project-2',
            'Shared Project 2',
            '/tmp/shared-root',
            '{"provider":"codex","model":"gpt-5-codex"}',
            '[]',
            '2026-04-04T00:00:02.000Z',
            '2026-04-04T00:00:03.000Z',
            NULL
          ),
          (
            'project-3',
            'Deleted Project',
            '/tmp/deleted-root',
            '{"provider":"codex","model":"gpt-5-codex"}',
            '[]',
            '2026-04-04T00:00:04.000Z',
            '2026-04-04T00:00:05.000Z',
            '2026-04-04T00:00:06.000Z'
          )
      `;

      const shellSnapshot = yield* snapshotQuery.getShellSnapshot();
      assert.deepStrictEqual(resolveCalls.toSorted(), ["/tmp/shared-root"]);
      assert.equal(shellSnapshot.projects.length, 2);
      assert.equal(shellSnapshot.projects[0]?.repositoryIdentity?.rootPath, "/tmp/shared-root");
      assert.equal(shellSnapshot.projects[1]?.repositoryIdentity?.rootPath, "/tmp/shared-root");

      resolveCalls.length = 0;

      const fullSnapshot = yield* snapshotQuery.getSnapshot();
      assert.deepStrictEqual(resolveCalls.toSorted(), ["/tmp/deleted-root", "/tmp/shared-root"]);
      assert.equal(fullSnapshot.projects.length, 3);
      assert.equal(fullSnapshot.projects[2]?.repositoryIdentity?.rootPath, "/tmp/deleted-root");

      resolveCalls.length = 0;

      // Internal callers opting out of repository identity resolution skip every resolver call.
      const shellWithoutIdentities = yield* snapshotQuery.getShellSnapshot({
        includeRepositoryIdentities: false,
      });
      assert.deepStrictEqual(resolveCalls, []);
      assert.equal(shellWithoutIdentities.projects.length, 2);
      assert.equal(shellWithoutIdentities.projects[0]?.repositoryIdentity, null);

      const archivedWithoutIdentities = yield* snapshotQuery.getArchivedShellSnapshot({
        includeRepositoryIdentities: false,
      });
      assert.deepStrictEqual(resolveCalls, []);
      assert.equal(archivedWithoutIdentities.projects.length, 0);

      // Seed an active thread, an archived thread with a session, and an empty archived thread.
      yield* sql`
        INSERT INTO projection_threads (
          thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode,
          created_at, updated_at, archived_at
        )
        VALUES
          (
            'thread-active-settle', 'project-1', 'Active', '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access', 'default', '2026-04-04T00:00:00.000Z', '2026-04-04T00:00:00.000Z', NULL
          ),
          (
            'thread-archived-with-session', 'project-1', 'Archived live', '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access', 'default', '2026-04-04T00:00:01.000Z', '2026-04-04T00:00:01.000Z', '2026-04-04T00:01:00.000Z'
          ),
          (
            'thread-archived-empty', 'project-1', 'Archived empty', '{"provider":"codex","model":"gpt-5-codex"}',
            'full-access', 'default', '2026-04-04T00:00:02.000Z', '2026-04-04T00:00:02.000Z', '2026-04-04T00:01:00.000Z'
          )
      `;
      yield* sql`
        INSERT INTO projection_thread_sessions (
          thread_id, status, provider_name, runtime_mode, updated_at
        )
        VALUES (
          'thread-archived-with-session', 'running', 'codex', 'full-access', '2026-04-04T00:01:00.000Z'
        )
      `;

      const settlement = yield* snapshotQuery.listStartupSessionSettlementState!();
      assert.deepStrictEqual(resolveCalls, []);
      assert.deepStrictEqual(
        settlement.activeThreads.map((thread) => thread.id),
        ["thread-active-settle"],
      );
      assert.deepStrictEqual(
        settlement.archivedThreads.map((thread) => thread.threadId),
        ["thread-archived-with-session"],
      );
    }).pipe(Effect.provide(layer));
  },
);
