import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import { toPersistenceSqlError } from "../Errors.ts";
import {
  DeleteProjectionThreadInput,
  GetProjectionThreadInput,
  ListProjectionThreadsByProjectInput,
  ListProjectionAdoptedChildrenInput,
  ListProjectionThreadsByRemoteLinkInput,
  ProjectionSideTurnsJson,
  ProjectionThread,
  ProjectionThreadRepository,
  type ProjectionThreadRepositoryShape,
  TouchProjectionThreadUpdatedAtInput,
  sideTurnsColumnValue,
} from "../Services/ProjectionThreads.ts";
import { sidebarVerificationStatusOf } from "@threadlines/shared/threadVerification";
import {
  ModelSelection,
  OrchestrationCheckBack,
  OrchestrationThreadGoal,
  OrchestrationThreadVerificationState,
  OrchestrationVerificationStanding,
  OrchestrationQueuedFollowUp,
  OrchestrationThreadLinkedPullRequest,
  OrchestrationThreadParticipant,
  OrchestrationRoomContextCursor,
  OrchestrationAgentRequestState,
  OrchestrationChildRequestState,
  OrchestrationSecretRequest,
  PeerMessageState,
  OrchestrationSettingsChangeRequest,
  ThreadId,
  OrchestrationThreadMove,
  ThreadPendingMove,
  ThreadMovedFrom,
  ThreadMoveOutcome,
  ThreadMoveRestore,
  ThreadAdoptedFromLink,
  ThreadRemoteOrigin,
  OrchestrationOutsideWork,
  OutsideAgentRef,
  ThreadScheduledRun,
  ScheduledAttention,
  ThreadWorktreeOrigin,
  PositiveInt,
} from "@threadlines/contracts";

const ProjectionThreadDbRow = ProjectionThread.mapFields(
  Struct.assign({
    modelSelection: Schema.fromJsonString(ModelSelection),
    goal: Schema.NullOr(Schema.fromJsonString(OrchestrationThreadGoal)),
    checkBacks: Schema.optional(
      Schema.NullOr(Schema.fromJsonString(Schema.Array(OrchestrationCheckBack))),
    ),
    linkedPullRequests: Schema.fromJsonString(Schema.Array(OrchestrationThreadLinkedPullRequest)),
    dismissedPullRequests: Schema.optional(
      Schema.NullOr(Schema.fromJsonString(Schema.Array(PositiveInt))),
    ),
    queuedFollowUps: Schema.fromJsonString(Schema.Array(OrchestrationQueuedFollowUp)),
    participants: Schema.fromJsonString(Schema.Array(OrchestrationThreadParticipant)),
    sideTurns: Schema.NullOr(ProjectionSideTurnsJson),
    agentRequests: Schema.NullOr(Schema.fromJsonString(OrchestrationAgentRequestState)),
    childRequests: Schema.NullOr(Schema.fromJsonString(OrchestrationChildRequestState)),
    settingsRequests: Schema.optional(
      Schema.NullOr(Schema.fromJsonString(Schema.Array(OrchestrationSettingsChangeRequest))),
    ),
    peerMessages: Schema.optional(Schema.NullOr(Schema.fromJsonString(PeerMessageState))),
    verification: Schema.optional(
      Schema.NullOr(Schema.fromJsonString(OrchestrationThreadVerificationState)),
    ),
    secretRequests: Schema.optional(
      Schema.NullOr(Schema.fromJsonString(Schema.Array(OrchestrationSecretRequest))),
    ),
    childOrder: Schema.NullOr(Schema.fromJsonString(Schema.Array(ThreadId))),
    remoteOrigin: Schema.NullOr(Schema.fromJsonString(ThreadRemoteOrigin)),
    scheduledRun: Schema.NullOr(Schema.fromJsonString(ThreadScheduledRun)),
    scheduledAttention: Schema.NullOr(Schema.fromJsonString(ScheduledAttention)),
    worktreeOrigin: Schema.NullOr(Schema.fromJsonString(ThreadWorktreeOrigin)),
    outsideOrigin: Schema.NullOr(Schema.fromJsonString(OutsideAgentRef)),
    outsideWork: Schema.NullOr(Schema.fromJsonString(Schema.Array(OrchestrationOutsideWork))),
    move: Schema.NullOr(Schema.fromJsonString(OrchestrationThreadMove)),
    pendingMove: Schema.NullOr(Schema.fromJsonString(ThreadPendingMove)),
    movedFrom: Schema.NullOr(Schema.fromJsonString(ThreadMovedFrom)),
    lastMoveOutcome: Schema.NullOr(Schema.fromJsonString(ThreadMoveOutcome)),
    moveRestoreOwed: Schema.NullOr(Schema.fromJsonString(ThreadMoveRestore)),
    adoptedFromLink: Schema.NullOr(Schema.fromJsonString(ThreadAdoptedFromLink)),
    roomContext: Schema.fromJsonString(
      Schema.Record(Schema.String, OrchestrationRoomContextCursor),
    ),
    sentModels: Schema.fromJsonString(Schema.Record(Schema.String, ModelSelection)),
  }),
);
type ProjectionThreadDbRow = typeof ProjectionThreadDbRow.Type;

const makeProjectionThreadRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const upsertProjectionThreadRow = SqlSchema.void({
    Request: ProjectionThread,
    execute: (row) =>
      sql`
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
          effective_cwd_source,
          goal,
          check_backs,
          voice_active,
          diff_stat_baseline_turn_count,
          latest_turn_id,
          created_at,
          updated_at,
          archived_at,
          pinned_at,
          pull_request_auto_fix,
          pull_request_auto_merge,
          linked_pull_requests,
          dismissed_pull_requests,
          queued_follow_ups,
          participants,
          side_turn,
          room_context,
          sent_models,
          agent_role,
          main_participant_id,
          agent_requests,
          parent_thread_id,
          parent_turn_id,
          attached_to_parent,
          stops_with_parent,
          placed_under_thread_id,
          child_order,
          parent_attachment_epoch,
          handed_back_at,
          handed_back_turn_id,
          archived_with_parent_at,
          child_requests,
          settings_requests,
          peer_messages,
          verification_json,
          verification_status,
          verification_paused,
          secret_requests,
          remote_origin_json,
          scheduled_run_json,
          scheduled_attention_json,
          worktree_origin_json,
          outside_origin_json,
          outside_work_json,
          move_json,
          pending_move_json,
          moved_from_json,
          last_move_outcome_json,
          move_restore_owed_json,
          adopted_from_link_json,
          history_seed_owed,
          history_seed_message_id,
          native_session,
          done_override,
          done_override_at,
          last_seen_at,
          latest_user_message_at,
          pending_approval_count,
          pending_user_input_count,
          blocking_user_input_count,
          has_actionable_proposed_plan,
          deleted_at
        )
        VALUES (
          ${row.threadId},
          ${row.projectId},
          ${row.title},
          ${JSON.stringify(row.modelSelection)},
          ${row.runtimeMode},
          ${row.interactionMode},
          ${row.branch},
          ${row.worktreePath},
          ${row.effectiveCwd},
          ${row.effectiveCwdSource ?? null},
          ${row.goal === null ? null : JSON.stringify(row.goal)},
          ${row.checkBacks && row.checkBacks.length > 0 ? JSON.stringify(row.checkBacks) : null},
          ${row.voiceActive ?? 0},
          ${row.diffStatBaselineTurnCount ?? 0},
          ${row.latestTurnId},
          ${row.createdAt},
          ${row.updatedAt},
          ${row.archivedAt},
          ${row.pinnedAt},
          ${row.pullRequestAutoFix ?? 0},
          ${row.pullRequestAutoMerge ?? null},
          ${JSON.stringify(row.linkedPullRequests ?? [])},
          ${
            row.dismissedPullRequests && row.dismissedPullRequests.length > 0
              ? JSON.stringify(row.dismissedPullRequests)
              : null
          },
          ${JSON.stringify(row.queuedFollowUps ?? [])},
          ${JSON.stringify(row.participants ?? [])},
          ${sideTurnsColumnValue(row.sideTurns)},
          ${JSON.stringify(row.roomContext ?? {})},
          ${JSON.stringify(row.sentModels ?? {})},
          ${row.agentRole ?? null},
          ${row.mainParticipantId ?? null},
          ${row.agentRequests ? JSON.stringify(row.agentRequests) : null},
          ${row.parentThreadId ?? null},
          ${row.parentTurnId ?? null},
          ${row.attachedToParent ?? null},
          ${row.stopsWithParent ?? null},
          ${row.placedUnderThreadId ?? null},
          ${row.childOrder && row.childOrder.length > 0 ? JSON.stringify(row.childOrder) : null},
          ${row.parentAttachmentEpoch ?? null},
          ${row.handedBackAt ?? null},
          ${row.handedBackTurnId ?? null},
          ${row.archivedWithParentAt ?? null},
          ${row.childRequests ? JSON.stringify(row.childRequests) : null},
          ${
            row.settingsRequests && row.settingsRequests.length > 0
              ? JSON.stringify(row.settingsRequests)
              : null
          },
          ${row.peerMessages ? JSON.stringify(row.peerMessages) : null},
          ${row.verification ? JSON.stringify(row.verification) : null},
          ${sidebarVerificationStatusOf(row.verification, row.latestTurnId, row.scheduledAttention?.previousTurnId)},
          ${row.verification?.paused ? 1 : 0},
          ${
            row.secretRequests && row.secretRequests.length > 0
              ? JSON.stringify(row.secretRequests)
              : null
          },
          ${row.remoteOrigin ? JSON.stringify(row.remoteOrigin) : null},
          ${row.scheduledRun ? JSON.stringify(row.scheduledRun) : null},
          ${row.scheduledAttention ? JSON.stringify(row.scheduledAttention) : null},
          ${row.worktreeOrigin ? JSON.stringify(row.worktreeOrigin) : null},
          ${row.outsideOrigin ? JSON.stringify(row.outsideOrigin) : null},
          ${row.outsideWork && row.outsideWork.length > 0 ? JSON.stringify(row.outsideWork) : null},
          ${row.move ? JSON.stringify(row.move) : null},
          ${row.pendingMove ? JSON.stringify(row.pendingMove) : null},
          ${row.movedFrom ? JSON.stringify(row.movedFrom) : null},
          ${row.lastMoveOutcome ? JSON.stringify(row.lastMoveOutcome) : null},
          ${row.moveRestoreOwed ? JSON.stringify(row.moveRestoreOwed) : null},
          ${row.adoptedFromLink ? JSON.stringify(row.adoptedFromLink) : null},
          ${row.historySeedOwed ?? 0},
          ${row.historySeedMessageId ?? null},
          ${row.nativeSession ?? null},
          ${row.doneOverride ?? null},
          ${row.doneOverrideAt ?? null},
          ${row.lastSeenAt ?? null},
          ${row.latestUserMessageAt},
          ${row.pendingApprovalCount},
          ${row.pendingUserInputCount},
          ${row.blockingUserInputCount},
          ${row.hasActionableProposedPlan},
          ${row.deletedAt}
        )
        ON CONFLICT (thread_id)
        DO UPDATE SET
          project_id = excluded.project_id,
          title = excluded.title,
          model_selection_json = excluded.model_selection_json,
          runtime_mode = excluded.runtime_mode,
          interaction_mode = excluded.interaction_mode,
          branch = excluded.branch,
          worktree_path = excluded.worktree_path,
          effective_cwd = excluded.effective_cwd,
          effective_cwd_source = excluded.effective_cwd_source,
          goal = excluded.goal,
          check_backs = excluded.check_backs,
          voice_active = excluded.voice_active,
          diff_stat_baseline_turn_count = excluded.diff_stat_baseline_turn_count,
          latest_turn_id = excluded.latest_turn_id,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          archived_at = excluded.archived_at,
          pinned_at = excluded.pinned_at,
          pull_request_auto_fix = excluded.pull_request_auto_fix,
          pull_request_auto_merge = excluded.pull_request_auto_merge,
          linked_pull_requests = excluded.linked_pull_requests,
          dismissed_pull_requests = excluded.dismissed_pull_requests,
          queued_follow_ups = excluded.queued_follow_ups,
          participants = excluded.participants,
          side_turn = excluded.side_turn,
          room_context = excluded.room_context,
          sent_models = excluded.sent_models,
          agent_role = excluded.agent_role,
          main_participant_id = excluded.main_participant_id,
          agent_requests = excluded.agent_requests,
          parent_thread_id = excluded.parent_thread_id,
          parent_turn_id = excluded.parent_turn_id,
          attached_to_parent = excluded.attached_to_parent,
          stops_with_parent = excluded.stops_with_parent,
          placed_under_thread_id = excluded.placed_under_thread_id,
          child_order = excluded.child_order,
          parent_attachment_epoch = excluded.parent_attachment_epoch,
          handed_back_at = excluded.handed_back_at,
          handed_back_turn_id = excluded.handed_back_turn_id,
          archived_with_parent_at = excluded.archived_with_parent_at,
          child_requests = excluded.child_requests,
          settings_requests = excluded.settings_requests,
          peer_messages = excluded.peer_messages,
          verification_json = excluded.verification_json,
          verification_status = excluded.verification_status,
          verification_paused = excluded.verification_paused,
          secret_requests = excluded.secret_requests,
          remote_origin_json = excluded.remote_origin_json,
          scheduled_run_json = excluded.scheduled_run_json,
          scheduled_attention_json = excluded.scheduled_attention_json,
          worktree_origin_json = excluded.worktree_origin_json,
          outside_origin_json = excluded.outside_origin_json,
          outside_work_json = excluded.outside_work_json,
          move_json = excluded.move_json,
          pending_move_json = excluded.pending_move_json,
          moved_from_json = excluded.moved_from_json,
          last_move_outcome_json = excluded.last_move_outcome_json,
          move_restore_owed_json = excluded.move_restore_owed_json,
          adopted_from_link_json = excluded.adopted_from_link_json,
          history_seed_owed = excluded.history_seed_owed,
          history_seed_message_id = excluded.history_seed_message_id,
          native_session = excluded.native_session,
          done_override = excluded.done_override,
          done_override_at = excluded.done_override_at,
          last_seen_at = excluded.last_seen_at,
          latest_user_message_at = excluded.latest_user_message_at,
          pending_approval_count = excluded.pending_approval_count,
          pending_user_input_count = excluded.pending_user_input_count,
          blocking_user_input_count = excluded.blocking_user_input_count,
          has_actionable_proposed_plan = excluded.has_actionable_proposed_plan,
          deleted_at = excluded.deleted_at
      `,
  });

  const getProjectionThreadRow = SqlSchema.findOneOption({
    Request: GetProjectionThreadInput,
    Result: ProjectionThreadDbRow,
    execute: ({ threadId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          effective_cwd AS "effectiveCwd",
          effective_cwd_source AS "effectiveCwdSource",
          goal AS "goal",
          check_backs AS "checkBacks",
          voice_active AS "voiceActive",
          diff_stat_baseline_turn_count AS "diffStatBaselineTurnCount",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          pinned_at AS "pinnedAt",
          pull_request_auto_fix AS "pullRequestAutoFix",
          pull_request_auto_merge AS "pullRequestAutoMerge",
          linked_pull_requests AS "linkedPullRequests",
          dismissed_pull_requests AS "dismissedPullRequests",
          queued_follow_ups AS "queuedFollowUps",
          participants AS "participants",
          side_turn AS "sideTurns",
          room_context AS "roomContext",
          sent_models AS "sentModels",
          agent_role AS "agentRole",
          main_participant_id AS "mainParticipantId",
          agent_requests AS "agentRequests",
          parent_thread_id AS "parentThreadId",
          parent_turn_id AS "parentTurnId",
          attached_to_parent AS "attachedToParent",
          stops_with_parent AS "stopsWithParent",
          placed_under_thread_id AS "placedUnderThreadId",
          child_order AS "childOrder",
          parent_attachment_epoch AS "parentAttachmentEpoch",
          handed_back_at AS "handedBackAt",
          handed_back_turn_id AS "handedBackTurnId",
          archived_with_parent_at AS "archivedWithParentAt",
          child_requests AS "childRequests",
          settings_requests AS "settingsRequests",
          peer_messages AS "peerMessages",
          verification_json AS "verification",
          secret_requests AS "secretRequests",
          remote_origin_json AS "remoteOrigin",
          scheduled_run_json AS "scheduledRun",
          scheduled_attention_json AS "scheduledAttention",
          worktree_origin_json AS "worktreeOrigin",
          outside_origin_json AS "outsideOrigin",
          outside_work_json AS "outsideWork",
          move_json AS "move",
          pending_move_json AS "pendingMove",
          moved_from_json AS "movedFrom",
          last_move_outcome_json AS "lastMoveOutcome",
          move_restore_owed_json AS "moveRestoreOwed",
          adopted_from_link_json AS "adoptedFromLink",
          history_seed_owed AS "historySeedOwed",
          history_seed_message_id AS "historySeedMessageId",
          native_session AS "nativeSession",
          done_override AS "doneOverride",
          done_override_at AS "doneOverrideAt",
          last_seen_at AS "lastSeenAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          blocking_user_input_count AS "blockingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE thread_id = ${threadId}
      `,
  });

  const listProjectionThreadRows = SqlSchema.findAll({
    Request: ListProjectionThreadsByProjectInput,
    Result: ProjectionThreadDbRow,
    execute: ({ projectId }) =>
      sql`
        SELECT
          thread_id AS "threadId",
          project_id AS "projectId",
          title,
          model_selection_json AS "modelSelection",
          runtime_mode AS "runtimeMode",
          interaction_mode AS "interactionMode",
          branch,
          worktree_path AS "worktreePath",
          effective_cwd AS "effectiveCwd",
          effective_cwd_source AS "effectiveCwdSource",
          goal AS "goal",
          check_backs AS "checkBacks",
          voice_active AS "voiceActive",
          diff_stat_baseline_turn_count AS "diffStatBaselineTurnCount",
          latest_turn_id AS "latestTurnId",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          archived_at AS "archivedAt",
          pinned_at AS "pinnedAt",
          pull_request_auto_fix AS "pullRequestAutoFix",
          pull_request_auto_merge AS "pullRequestAutoMerge",
          linked_pull_requests AS "linkedPullRequests",
          dismissed_pull_requests AS "dismissedPullRequests",
          queued_follow_ups AS "queuedFollowUps",
          participants AS "participants",
          side_turn AS "sideTurns",
          room_context AS "roomContext",
          sent_models AS "sentModels",
          agent_role AS "agentRole",
          main_participant_id AS "mainParticipantId",
          agent_requests AS "agentRequests",
          parent_thread_id AS "parentThreadId",
          parent_turn_id AS "parentTurnId",
          attached_to_parent AS "attachedToParent",
          stops_with_parent AS "stopsWithParent",
          placed_under_thread_id AS "placedUnderThreadId",
          child_order AS "childOrder",
          parent_attachment_epoch AS "parentAttachmentEpoch",
          handed_back_at AS "handedBackAt",
          handed_back_turn_id AS "handedBackTurnId",
          archived_with_parent_at AS "archivedWithParentAt",
          child_requests AS "childRequests",
          settings_requests AS "settingsRequests",
          peer_messages AS "peerMessages",
          verification_json AS "verification",
          secret_requests AS "secretRequests",
          remote_origin_json AS "remoteOrigin",
          scheduled_run_json AS "scheduledRun",
          scheduled_attention_json AS "scheduledAttention",
          worktree_origin_json AS "worktreeOrigin",
          outside_origin_json AS "outsideOrigin",
          outside_work_json AS "outsideWork",
          move_json AS "move",
          pending_move_json AS "pendingMove",
          moved_from_json AS "movedFrom",
          last_move_outcome_json AS "lastMoveOutcome",
          move_restore_owed_json AS "moveRestoreOwed",
          adopted_from_link_json AS "adoptedFromLink",
          history_seed_owed AS "historySeedOwed",
          history_seed_message_id AS "historySeedMessageId",
          native_session AS "nativeSession",
          done_override AS "doneOverride",
          done_override_at AS "doneOverrideAt",
          last_seen_at AS "lastSeenAt",
          latest_user_message_at AS "latestUserMessageAt",
          pending_approval_count AS "pendingApprovalCount",
          pending_user_input_count AS "pendingUserInputCount",
          blocking_user_input_count AS "blockingUserInputCount",
          has_actionable_proposed_plan AS "hasActionableProposedPlan",
          deleted_at AS "deletedAt"
        FROM projection_threads
        WHERE project_id = ${projectId}
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  const listThreadIdsByRemoteLink = SqlSchema.findAll({
    Request: ListProjectionThreadsByRemoteLinkInput,
    Result: Schema.Struct({ threadId: ThreadId }),
    execute: ({ linkDeviceId }) =>
      sql`
        SELECT thread_id AS "threadId"
        FROM projection_threads
        WHERE remote_origin_json IS NOT NULL
          AND json_extract(remote_origin_json, '$.linkDeviceId') = ${linkDeviceId}
          AND deleted_at IS NULL
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  const listAdoptedChildIdsRows = SqlSchema.findAll({
    Request: ListProjectionAdoptedChildrenInput,
    Result: Schema.Struct({ threadId: ThreadId }),
    execute: ({ parentThreadId }) =>
      sql`
        SELECT thread_id AS "threadId"
        FROM projection_threads
        WHERE parent_thread_id = ${parentThreadId}
          AND adopted_from_link_json IS NOT NULL
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  const listAttachedChildIdsRows = SqlSchema.findAll({
    Request: ListProjectionAdoptedChildrenInput,
    Result: Schema.Struct({ threadId: ThreadId }),
    execute: ({ parentThreadId }) =>
      sql`
        SELECT thread_id AS "threadId"
        FROM projection_threads
        WHERE parent_thread_id = ${parentThreadId}
          AND attached_to_parent > 0
          AND deleted_at IS NULL
        ORDER BY created_at ASC, thread_id ASC
      `,
  });

  const listChildIdsWithOwedReportsRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ threadId: ThreadId }),
    execute: () =>
      sql`
        SELECT thread_id AS "threadId"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND archived_at IS NULL
          AND parent_thread_id IS NOT NULL
          AND attached_to_parent > 0
          AND json_array_length(child_requests, '$.owedReports') > 0
        ORDER BY project_id ASC, created_at ASC, thread_id ASC
      `,
  });

  const listThreadIdsWithVerificationRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: Schema.Struct({ threadId: ThreadId }),
    execute: () =>
      sql`
        SELECT thread_id AS "threadId"
        FROM projection_threads
        WHERE deleted_at IS NULL
          AND verification_json IS NOT NULL
        ORDER BY updated_at DESC, thread_id ASC
      `,
  });

  const newestVerificationStandingRow = SqlSchema.findOneOption({
    Request: OrchestrationVerificationStanding.mapFields(Struct.pick(["command", "cwd"])),
    Result: Schema.Struct({
      standing: Schema.fromJsonString(OrchestrationVerificationStanding),
    }),
    execute: ({ command, cwd }) =>
      sql`
        SELECT entry.value AS "standing"
        FROM projection_threads, json_each(
          COALESCE(
            json_extract(verification_json, '$.standings'),
            json_array(json_extract(verification_json, '$.standing'))
          )
        ) AS entry
        WHERE verification_json IS NOT NULL
          AND json_extract(entry.value, '$.command') = ${command}
          AND json_extract(entry.value, '$.cwd') = ${cwd}
        ORDER BY json_extract(entry.value, '$.at') DESC
        LIMIT 1
      `,
  });

  const touchProjectionThreadUpdatedAtRow = SqlSchema.findOneOption({
    Request: TouchProjectionThreadUpdatedAtInput,
    Result: Schema.Struct({ threadId: ThreadId }),
    execute: ({ threadId, updatedAt }) =>
      sql`
        UPDATE projection_threads
        SET updated_at = ${updatedAt}
        WHERE thread_id = ${threadId}
        RETURNING thread_id AS "threadId"
      `,
  });

  const deleteProjectionThreadRow = SqlSchema.void({
    Request: DeleteProjectionThreadInput,
    execute: ({ threadId }) =>
      sql`
        DELETE FROM projection_threads
        WHERE thread_id = ${threadId}
      `,
  });

  const upsert: ProjectionThreadRepositoryShape["upsert"] = (row) =>
    upsertProjectionThreadRow(row).pipe(
      Effect.mapError(toPersistenceSqlError("ProjectionThreadRepository.upsert:query")),
    );

  const touchUpdatedAt: ProjectionThreadRepositoryShape["touchUpdatedAt"] = (input) =>
    touchProjectionThreadUpdatedAtRow(input).pipe(
      Effect.map(Option.isSome),
      Effect.mapError(toPersistenceSqlError("ProjectionThreadRepository.touchUpdatedAt:query")),
    );

  const getById: ProjectionThreadRepositoryShape["getById"] = (input) =>
    getProjectionThreadRow(input).pipe(
      Effect.mapError(toPersistenceSqlError("ProjectionThreadRepository.getById:query")),
    );

  const listByProjectId: ProjectionThreadRepositoryShape["listByProjectId"] = (input) =>
    listProjectionThreadRows(input).pipe(
      Effect.mapError(toPersistenceSqlError("ProjectionThreadRepository.listByProjectId:query")),
    );

  const listIdsByRemoteLink: ProjectionThreadRepositoryShape["listIdsByRemoteLink"] = (input) =>
    listThreadIdsByRemoteLink(input).pipe(
      Effect.map((rows) => rows.map((row) => row.threadId)),
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadRepository.listIdsByRemoteLink:query"),
      ),
    );

  const listAdoptedChildIds: ProjectionThreadRepositoryShape["listAdoptedChildIds"] = (input) =>
    listAdoptedChildIdsRows(input).pipe(
      Effect.map((rows) => rows.map((row) => row.threadId)),
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadRepository.listAdoptedChildIds:query"),
      ),
    );

  const listAttachedChildIds: ProjectionThreadRepositoryShape["listAttachedChildIds"] = (input) =>
    listAttachedChildIdsRows(input).pipe(
      Effect.map((rows) => rows.map((row) => row.threadId)),
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadRepository.listAttachedChildIds:query"),
      ),
    );

  const listChildIdsWithOwedReports: ProjectionThreadRepositoryShape["listChildIdsWithOwedReports"] =
    () =>
      listChildIdsWithOwedReportsRows(undefined).pipe(
        Effect.map((rows) => rows.map((row) => row.threadId)),
        Effect.mapError(
          toPersistenceSqlError("ProjectionThreadRepository.listChildIdsWithOwedReports:query"),
        ),
      );

  const listThreadIdsWithVerification: ProjectionThreadRepositoryShape["listThreadIdsWithVerification"] =
    () =>
      listThreadIdsWithVerificationRows(undefined).pipe(
        Effect.map((rows) => rows.map((row) => row.threadId)),
        Effect.mapError(
          toPersistenceSqlError("ProjectionThreadRepository.listThreadIdsWithVerification:query"),
        ),
      );

  const newestVerificationStanding: ProjectionThreadRepositoryShape["newestVerificationStanding"] =
    (input) =>
      newestVerificationStandingRow(input).pipe(
        Effect.map(Option.map((row) => row.standing)),
        Effect.mapError(
          toPersistenceSqlError("ProjectionThreadRepository.newestVerificationStanding:query"),
        ),
      );

  const deleteById: ProjectionThreadRepositoryShape["deleteById"] = (input) =>
    deleteProjectionThreadRow(input).pipe(
      Effect.mapError(toPersistenceSqlError("ProjectionThreadRepository.deleteById:query")),
    );

  return {
    upsert,
    touchUpdatedAt,
    getById,
    listByProjectId,
    listIdsByRemoteLink,
    listAdoptedChildIds,
    listAttachedChildIds,
    listChildIdsWithOwedReports,
    listThreadIdsWithVerification,
    newestVerificationStanding,
    deleteById,
  } satisfies ProjectionThreadRepositoryShape;
});

export const ProjectionThreadRepositoryLive = Layer.effect(
  ProjectionThreadRepository,
  makeProjectionThreadRepository,
);
