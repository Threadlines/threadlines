import * as SqlClient from "effect/sql/SqlClient";
import * as SqlSchema from "effect/sql/SqlSchema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import {
  IsoDateTime,
  LeadPassCeiling,
  SideTurnId,
  ChatAttachmentListLenient,
  ChatSkillReferenceList,
  MessageAgentModel,
  MessageComposer,
  MessagePastedRanges,
  MessageSentFrom,
  MessageTrigger,
  NonNegativeInt,
  PositiveInt,
  RoomAgentMessageKind,
  RoomAgentRef,
  RoomAgentRequestId,
  RoomAgentInvite,
  ThreadMessageOrigin,
  OutsideAgentRef,
  RoomAgentRequestOutcome,
  RoomReviewInput,
  ThreadParticipantId,
  TrimmedNonEmptyString,
} from "@threadlines/contracts";

import { toPersistenceSqlError } from "../Errors.ts";
import { deleteThreadMediaForThread, reindexMessageMedia } from "../threadMedia.ts";
import {
  GetProjectionThreadMessageInput,
  ProjectionThreadMessageRepository,
  ReplaceProjectionThreadMessageAgentModelsInput,
  type ProjectionThreadMessageRepositoryShape,
  DeleteProjectionThreadMessagesInput,
  ListProjectionThreadMessagesInput,
  ProjectionThreadMessage,
} from "../Services/ProjectionThreadMessages.ts";

const ProjectionThreadMessageDbRowSchema = ProjectionThreadMessage.mapFields(
  Struct.assign({
    isStreaming: Schema.Number,
    eventSequence: Schema.NullOr(NonNegativeInt),
    attachments: Schema.NullOr(Schema.fromJsonString(ChatAttachmentListLenient)),
    skills: Schema.NullOr(Schema.fromJsonString(ChatSkillReferenceList)),
    participantId: Schema.NullOr(ThreadParticipantId),
    sideTurnId: Schema.NullOr(SideTurnId),
    fromAgent: Schema.NullOr(Schema.fromJsonString(RoomAgentRef)),
    requestId: Schema.NullOr(RoomAgentRequestId),
    requestKind: Schema.NullOr(RoomAgentMessageKind),
    requestOutcome: Schema.NullOr(RoomAgentRequestOutcome),
    requestError: Schema.NullOr(TrimmedNonEmptyString),
    reviewInput: Schema.NullOr(Schema.fromJsonString(RoomReviewInput)),
    invite: Schema.NullOr(Schema.fromJsonString(RoomAgentInvite)),
    fromThread: Schema.NullOr(Schema.fromJsonString(ThreadMessageOrigin)),
    fromOutside: Schema.NullOr(Schema.fromJsonString(OutsideAgentRef)),
    imported: Schema.NullOr(Schema.Number),
    agentModels: Schema.NullOr(
      Schema.fromJsonString(Schema.Record(Schema.String, MessageAgentModel)),
    ),
    composer: Schema.NullOr(MessageComposer),
    pastedRanges: Schema.NullOr(Schema.fromJsonString(MessagePastedRanges)),
    headline: Schema.NullOr(Schema.String),
    sentFrom: Schema.NullOr(Schema.fromJsonString(MessageSentFrom)),
    trigger: Schema.NullOr(MessageTrigger),
    notSent: Schema.NullOr(Schema.Number),
    removedPictures: Schema.NullOr(PositiveInt),
    afterMove: Schema.NullOr(Schema.Number),
    pullRequestWatch: Schema.NullOr(Schema.Number),
    requestCeiling: Schema.NullOr(Schema.fromJsonString(LeadPassCeiling)),
    passBlocked: Schema.NullOr(Schema.Number),
  }),
);

function toProjectionThreadMessage(
  row: Schema.Schema.Type<typeof ProjectionThreadMessageDbRowSchema>,
): ProjectionThreadMessage {
  return {
    messageId: row.messageId,
    ...(row.eventSequence !== null ? { eventSequence: row.eventSequence } : {}),
    threadId: row.threadId,
    turnId: row.turnId,
    role: row.role,
    text: row.text,
    isStreaming: row.isStreaming === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.attachments !== null ? { attachments: row.attachments } : {}),
    ...(row.skills !== null ? { skills: row.skills } : {}),
    ...(row.participantId !== null ? { participantId: row.participantId } : {}),
    ...(row.sideTurnId !== null ? { sideTurnId: row.sideTurnId } : {}),
    ...(row.fromAgent !== null ? { fromAgent: row.fromAgent } : {}),
    ...(row.requestId !== null ? { requestId: row.requestId } : {}),
    ...(row.requestKind !== null ? { requestKind: row.requestKind } : {}),
    ...(row.requestOutcome !== null ? { requestOutcome: row.requestOutcome } : {}),
    ...(row.requestError !== null ? { requestError: row.requestError } : {}),
    ...(row.reviewInput !== null ? { reviewInput: row.reviewInput } : {}),
    ...(row.invite !== null ? { invite: row.invite } : {}),
    ...(row.fromThread !== null ? { fromThread: row.fromThread } : {}),
    ...(row.fromOutside !== null ? { fromOutside: row.fromOutside } : {}),
    ...(row.imported === 1 ? { imported: true as const } : {}),
    ...(row.agentModels !== null ? { agentModels: row.agentModels } : {}),
    ...(row.composer !== null ? { composer: row.composer } : {}),
    ...(row.pastedRanges !== null ? { pastedRanges: row.pastedRanges } : {}),
    ...(row.headline !== null ? { headline: row.headline } : {}),
    ...(row.sentFrom !== null ? { sentFrom: row.sentFrom } : {}),
    ...(row.trigger !== null ? { trigger: row.trigger } : {}),
    ...(row.notSent === 1 ? { notSent: true as const } : {}),
    ...(row.removedPictures !== null ? { removedPictures: row.removedPictures } : {}),
    ...(row.afterMove === 1 ? { afterMove: true as const } : {}),
    ...(row.pullRequestWatch === 1 ? { pullRequestWatch: true as const } : {}),
    ...(row.requestCeiling !== null ? { requestCeiling: row.requestCeiling } : {}),
    ...(row.passBlocked === 1 ? { passBlocked: true as const } : {}),
  };
}

const makeProjectionThreadMessageRepository = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  /**
   * Writes a message row. With `appendText` an existing row gets `row.text`
   * added to the end of its own text and keeps its creation time, so a
   * streaming reply is never read back to grow it.
   */
  const writeProjectionThreadMessageRow = (
    row: typeof ProjectionThreadMessage.Encoded,
    appendText: boolean,
  ) => {
    const nextAttachmentsJson =
      row.attachments !== undefined ? JSON.stringify(row.attachments) : null;
    const nextSkillsJson = row.skills !== undefined ? JSON.stringify(row.skills) : null;
    return sql`
        INSERT INTO projection_thread_messages (
          message_id,
          event_sequence,
          thread_id,
          turn_id,
          role,
          text,
          attachments_json,
          skills_json,
          participant_id,
          side_turn_id,
          from_agent,
          from_thread,
          from_outside,
          imported,
          request_id,
          request_kind,
          request_outcome,
          request_error,
          review_input,
          invite,
          agent_models,
          composer,
          pasted_ranges,
          headline,
          sent_from,
          message_trigger,
          not_sent,
          removed_pictures,
          after_move,
          pull_request_watch,
          request_ceiling,
          pass_blocked,
          is_streaming,
          created_at,
          updated_at
        )
        VALUES (
          ${row.messageId},
          ${row.eventSequence ?? null},
          ${row.threadId},
          ${row.turnId},
          ${row.role},
          ${row.text},
          ${nextAttachmentsJson},
          ${nextSkillsJson},
          ${row.participantId ?? null},
          ${row.sideTurnId ?? null},
          ${row.fromAgent !== undefined ? JSON.stringify(row.fromAgent) : null},
          ${row.fromThread !== undefined ? JSON.stringify(row.fromThread) : null},
          ${row.fromOutside !== undefined ? JSON.stringify(row.fromOutside) : null},
          ${row.imported === true ? 1 : 0},
          ${row.requestId ?? null},
          ${row.requestKind ?? null},
          ${row.requestOutcome ?? null},
          ${row.requestError ?? null},
          ${row.reviewInput !== undefined ? JSON.stringify(row.reviewInput) : null},
          ${row.invite !== undefined ? JSON.stringify(row.invite) : null},
          ${row.agentModels !== undefined ? JSON.stringify(row.agentModels) : null},
          ${row.composer ?? null},
          ${row.pastedRanges !== undefined ? JSON.stringify(row.pastedRanges) : null},
          ${row.headline ?? null},
          ${row.sentFrom !== undefined ? JSON.stringify(row.sentFrom) : null},
          ${row.trigger ?? null},
          ${row.notSent === true ? 1 : null},
          ${row.removedPictures ?? null},
          ${row.afterMove === true ? 1 : null},
          ${row.pullRequestWatch === true ? 1 : null},
          ${row.requestCeiling !== undefined ? JSON.stringify(row.requestCeiling) : null},
          ${row.passBlocked === true ? 1 : null},
          ${row.isStreaming ? 1 : 0},
          ${row.createdAt},
          ${row.updatedAt}
        )
        ON CONFLICT (message_id)
        DO UPDATE SET
          thread_id = excluded.thread_id,
          turn_id = excluded.turn_id,
          role = excluded.role,
          text = CASE WHEN ${appendText ? 1 : 0} = 1
            THEN projection_thread_messages.text || excluded.text
            ELSE excluded.text END,
          attachments_json = COALESCE(
            excluded.attachments_json,
            projection_thread_messages.attachments_json
          ),
          skills_json = COALESCE(
            excluded.skills_json,
            projection_thread_messages.skills_json
          ),
          -- participant_id and side_turn_id are left alone: a message's author
          -- and lane are fixed by the write that created it. The room request
          -- fields are kept when a later write leaves them out.
          from_agent = COALESCE(excluded.from_agent, projection_thread_messages.from_agent),
          from_thread = COALESCE(excluded.from_thread, projection_thread_messages.from_thread),
          from_outside = COALESCE(excluded.from_outside, projection_thread_messages.from_outside),
          imported = MAX(excluded.imported, projection_thread_messages.imported),
          request_id = COALESCE(excluded.request_id, projection_thread_messages.request_id),
          request_kind = COALESCE(excluded.request_kind, projection_thread_messages.request_kind),
          request_outcome = COALESCE(
            excluded.request_outcome,
            projection_thread_messages.request_outcome
          ),
          request_error = COALESCE(excluded.request_error, projection_thread_messages.request_error),
          review_input = COALESCE(excluded.review_input, projection_thread_messages.review_input),
          invite = COALESCE(excluded.invite, projection_thread_messages.invite),
          -- The model stamps belong to the write that created the message (see replaceAgentModels).
          agent_models = COALESCE(projection_thread_messages.agent_models, excluded.agent_models),
          composer = COALESCE(projection_thread_messages.composer, excluded.composer),
          pasted_ranges = COALESCE(projection_thread_messages.pasted_ranges, excluded.pasted_ranges),
          headline = COALESCE(excluded.headline, projection_thread_messages.headline),
          sent_from = COALESCE(projection_thread_messages.sent_from, excluded.sent_from),
          message_trigger = COALESCE(projection_thread_messages.message_trigger, excluded.message_trigger),
          not_sent = COALESCE(excluded.not_sent, projection_thread_messages.not_sent),
          removed_pictures = COALESCE(
            excluded.removed_pictures,
            projection_thread_messages.removed_pictures
          ),
          after_move = COALESCE(excluded.after_move, projection_thread_messages.after_move),
          pull_request_watch = COALESCE(excluded.pull_request_watch, projection_thread_messages.pull_request_watch),
          request_ceiling = COALESCE(
            projection_thread_messages.request_ceiling,
            excluded.request_ceiling
          ),
          pass_blocked = COALESCE(projection_thread_messages.pass_blocked, excluded.pass_blocked),
          is_streaming = excluded.is_streaming,
          created_at = CASE WHEN ${appendText ? 1 : 0} = 1
            THEN projection_thread_messages.created_at
            ELSE excluded.created_at END,
          updated_at = excluded.updated_at
      `;
  };

  const upsertProjectionThreadMessageRow = SqlSchema.void({
    Request: ProjectionThreadMessage,
    execute: (row) => writeProjectionThreadMessageRow(row, false),
  });

  const appendProjectionThreadMessageText = SqlSchema.void({
    Request: ProjectionThreadMessage,
    execute: (row) => writeProjectionThreadMessageRow(row, true),
  });

  const replaceProjectionThreadMessageAgentModels = SqlSchema.void({
    Request: ReplaceProjectionThreadMessageAgentModelsInput,
    execute: ({ messageId, agentModels }) =>
      sql`
        UPDATE projection_thread_messages
        SET agent_models = ${JSON.stringify(agentModels)}
        WHERE message_id = ${messageId}
      `,
  });

  const getProjectionThreadMessageRow = SqlSchema.findOneOption({
    Request: GetProjectionThreadMessageInput,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ messageId }) =>
      sql`
        SELECT
          message_id AS "messageId",
          event_sequence AS "eventSequence",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          attachments_json AS "attachments",
          skills_json AS "skills",
          participant_id AS "participantId",
          side_turn_id AS "sideTurnId",
          from_agent AS "fromAgent",
          from_thread AS "fromThread",
          from_outside AS "fromOutside",
          imported AS "imported",
          request_id AS "requestId",
          request_kind AS "requestKind",
          request_outcome AS "requestOutcome",
          request_error AS "requestError",
          review_input AS "reviewInput",
          invite,
          agent_models AS "agentModels",
          composer,
          pasted_ranges AS "pastedRanges",
          headline,
          sent_from AS "sentFrom",
          message_trigger AS "trigger",
          not_sent AS "notSent",
          removed_pictures AS "removedPictures",
          after_move AS "afterMove",
          pull_request_watch AS "pullRequestWatch",
          request_ceiling AS "requestCeiling",
          pass_blocked AS "passBlocked",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
        WHERE message_id = ${messageId}
        LIMIT 1
      `,
  });

  const listProjectionThreadMessageRows = SqlSchema.findAll({
    Request: ListProjectionThreadMessagesInput,
    Result: ProjectionThreadMessageDbRowSchema,
    execute: ({ threadId }) =>
      sql`
        SELECT
          message_id AS "messageId",
          event_sequence AS "eventSequence",
          thread_id AS "threadId",
          turn_id AS "turnId",
          role,
          text,
          attachments_json AS "attachments",
          skills_json AS "skills",
          participant_id AS "participantId",
          side_turn_id AS "sideTurnId",
          from_agent AS "fromAgent",
          from_thread AS "fromThread",
          from_outside AS "fromOutside",
          imported AS "imported",
          request_id AS "requestId",
          request_kind AS "requestKind",
          request_outcome AS "requestOutcome",
          request_error AS "requestError",
          review_input AS "reviewInput",
          invite,
          agent_models AS "agentModels",
          composer,
          pasted_ranges AS "pastedRanges",
          headline,
          sent_from AS "sentFrom",
          message_trigger AS "trigger",
          not_sent AS "notSent",
          removed_pictures AS "removedPictures",
          after_move AS "afterMove",
          pull_request_watch AS "pullRequestWatch",
          request_ceiling AS "requestCeiling",
          pass_blocked AS "passBlocked",
          is_streaming AS "isStreaming",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM projection_thread_messages
        WHERE thread_id = ${threadId}
        ORDER BY event_sequence ASC, created_at ASC, message_id ASC
      `,
  });

  // Agent-written user-role messages (room requests and replies, child-thread
  // reports, outside agents' messages) carry `from_agent`, `from_thread` or
  // `from_outside`; `isUserWrittenMessage` skips them, and so does this.
  const getLatestUserWrittenMessageRow = SqlSchema.findOneOption({
    Request: ListProjectionThreadMessagesInput,
    Result: Schema.Struct({ createdAt: IsoDateTime }),
    execute: ({ threadId }) =>
      sql`
        SELECT created_at AS "createdAt"
        FROM projection_thread_messages
        WHERE thread_id = ${threadId}
          AND role = 'user'
          AND from_agent IS NULL
          AND from_thread IS NULL
          AND from_outside IS NULL
          AND pull_request_watch IS NULL
        ORDER BY created_at DESC
        LIMIT 1
      `,
  });

  const deleteProjectionThreadMessageRows = SqlSchema.void({
    Request: DeleteProjectionThreadMessagesInput,
    execute: ({ threadId }) =>
      sql`
        DELETE FROM projection_thread_messages
        WHERE thread_id = ${threadId}
      `,
  });

  // A settled message's media is rewritten with it; while it streams it
  // keeps what it had (nothing, for a new reply).
  const upsert: ProjectionThreadMessageRepositoryShape["upsert"] = (row) =>
    upsertProjectionThreadMessageRow(row).pipe(
      Effect.andThen(row.isStreaming ? Effect.void : reindexMessageMedia(sql, row.messageId)),
      Effect.mapError(toPersistenceSqlError("ProjectionThreadMessageRepository.upsert:query")),
    );

  const appendStreamedText: ProjectionThreadMessageRepositoryShape["appendStreamedText"] = (row) =>
    appendProjectionThreadMessageText(row).pipe(
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadMessageRepository.appendStreamedText:query"),
      ),
    );

  const replaceAgentModels: ProjectionThreadMessageRepositoryShape["replaceAgentModels"] = (
    input,
  ) =>
    replaceProjectionThreadMessageAgentModels(input).pipe(
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadMessageRepository.replaceAgentModels:query"),
      ),
    );

  const getByMessageId: ProjectionThreadMessageRepositoryShape["getByMessageId"] = (input) =>
    getProjectionThreadMessageRow(input).pipe(
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadMessageRepository.getByMessageId:query"),
      ),
      Effect.map(Option.map(toProjectionThreadMessage)),
    );

  const listByThreadId: ProjectionThreadMessageRepositoryShape["listByThreadId"] = (input) =>
    listProjectionThreadMessageRows(input).pipe(
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadMessageRepository.listByThreadId:query"),
      ),
      Effect.map((rows) => rows.map(toProjectionThreadMessage)),
    );

  const getLatestUserWrittenAt: ProjectionThreadMessageRepositoryShape["getLatestUserWrittenAt"] = (
    input,
  ) =>
    getLatestUserWrittenMessageRow(input).pipe(
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadMessageRepository.getLatestUserWrittenAt:query"),
      ),
      Effect.map(Option.match({ onNone: () => null, onSome: (row) => row.createdAt })),
    );

  const deleteByThreadId: ProjectionThreadMessageRepositoryShape["deleteByThreadId"] = (input) =>
    deleteProjectionThreadMessageRows(input).pipe(
      Effect.andThen(deleteThreadMediaForThread(sql, input.threadId, "message")),
      Effect.mapError(
        toPersistenceSqlError("ProjectionThreadMessageRepository.deleteByThreadId:query"),
      ),
    );

  return {
    upsert,
    appendStreamedText,
    replaceAgentModels,
    getByMessageId,
    listByThreadId,
    getLatestUserWrittenAt,
    deleteByThreadId,
  } satisfies ProjectionThreadMessageRepositoryShape;
});

export const ProjectionThreadMessageRepositoryLive = Layer.effect(
  ProjectionThreadMessageRepository,
  makeProjectionThreadMessageRepository,
);
