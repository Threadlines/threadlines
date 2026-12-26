/**
 * ProjectionThreadMessageRepository - Projection repository interface for messages.
 *
 * Owns persistence operations for projected thread messages rendered in the
 * orchestration read model.
 *
 * @module ProjectionThreadMessageRepository
 */
import {
  ChatAttachment,
  ChatSkillReferenceList,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  OrchestrationMessageRole,
  ThreadId,
  SideTurnId,
  ThreadParticipantId,
  TurnId,
  IsoDateTime,
  MessageAccessFields,
  MessageAgentModel,
  MessageComposer,
  MessagePastedRanges,
  MessageSentFrom,
  MessageTrigger,
  RoomAgentMessageKind,
  RoomAgentRef,
  RoomAgentRequestId,
  RoomAgentRequestOutcome,
  RoomAgentInvite,
  ThreadMessageOrigin,
  OutsideAgentRef,
  RoomReviewInput,
  TrimmedNonEmptyString,
} from "@threadlines/contracts";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import type * as Option from "effect/Option";
import type * as Effect from "effect/Effect";

import type { ProjectionRepositoryError } from "../Errors.ts";

export const ProjectionThreadMessage = Schema.Struct({
  messageId: MessageId,
  eventSequence: Schema.optional(NonNegativeInt),
  threadId: ThreadId,
  turnId: Schema.NullOr(TurnId),
  role: OrchestrationMessageRole,
  text: Schema.String,
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
  skills: Schema.optional(ChatSkillReferenceList),
  /** See OrchestrationMessage.participantId. Set when the row is created, never updated. */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  /** See OrchestrationMessage.sideTurnId. Set when the row is created, never updated. */
  sideTurnId: Schema.optional(SideTurnId),
  /**
   * Room tools; see OrchestrationMessage.fromAgent and the fields after it.
   * Written with the message and kept by later writes that leave them out.
   */
  fromAgent: Schema.optional(RoomAgentRef),
  requestId: Schema.optional(RoomAgentRequestId),
  requestKind: Schema.optional(RoomAgentMessageKind),
  requestOutcome: Schema.optional(RoomAgentRequestOutcome),
  requestError: Schema.optional(TrimmedNonEmptyString),
  reviewInput: Schema.optional(RoomReviewInput),
  invite: Schema.optional(RoomAgentInvite),
  /** Child threads; see OrchestrationMessage.fromThread. Kept like `fromAgent`. */
  fromThread: Schema.optional(ThreadMessageOrigin),
  /** See OrchestrationMessage.fromOutside. Kept like `fromAgent`. */
  fromOutside: Schema.optional(OutsideAgentRef),
  /** See OrchestrationMessage.imported. Once set, kept. */
  imported: Schema.optional(Schema.Literal(true)),
  /**
   * See OrchestrationMessage.agentModels. Written by the write that creates
   * the row; a later write only fills it in when it is empty. `replaceAgentModels`
   * is the exception.
   */
  agentModels: Schema.optional(Schema.Record(Schema.String, MessageAgentModel)),
  /** See OrchestrationMessage.composer. Written with the message and kept. */
  composer: Schema.optional(MessageComposer),
  /** See OrchestrationMessage.pastedRanges. Written with the message and kept. */
  pastedRanges: Schema.optional(MessagePastedRanges),
  /** See OrchestrationMessage.headline. Written when the answer completes and kept. */
  headline: Schema.optional(Schema.String),
  /** See OrchestrationMessage.sentFrom. Written with the message and kept. */
  sentFrom: Schema.optional(MessageSentFrom),
  /** See OrchestrationMessage.trigger. Written with the message and kept. */
  trigger: Schema.optional(MessageTrigger),
  /** See OrchestrationMessage.notSent. Once set, kept. */
  notSent: Schema.optional(Schema.Literal(true)),
  /** See OrchestrationMessage.removedPictures. Kept when a later write leaves it out. */
  removedPictures: Schema.optional(PositiveInt),
  /** See OrchestrationMessage.afterMove. Once set, kept. */
  /** See OrchestrationMessage.pullRequestWatch. Once set, kept. */
  afterMove: Schema.optional(Schema.Literal(true)),
  pullRequestWatch: Schema.optional(Schema.Literal(true)),
  /** See MessageAccessFields. Written with the message and kept. */
  ...MessageAccessFields,
  isStreaming: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type ProjectionThreadMessage = typeof ProjectionThreadMessage.Type;

export const ListProjectionThreadMessagesInput = Schema.Struct({
  threadId: ThreadId,
});
export type ListProjectionThreadMessagesInput = typeof ListProjectionThreadMessagesInput.Type;

export const GetProjectionThreadMessageInput = Schema.Struct({
  messageId: MessageId,
});
export type GetProjectionThreadMessageInput = typeof GetProjectionThreadMessageInput.Type;

export const ReplaceProjectionThreadMessageAgentModelsInput = Schema.Struct({
  messageId: MessageId,
  agentModels: Schema.Record(Schema.String, MessageAgentModel),
});
export type ReplaceProjectionThreadMessageAgentModelsInput =
  typeof ReplaceProjectionThreadMessageAgentModelsInput.Type;

export const DeleteProjectionThreadMessagesInput = Schema.Struct({
  threadId: ThreadId,
});
export type DeleteProjectionThreadMessagesInput = typeof DeleteProjectionThreadMessagesInput.Type;

/**
 * ProjectionThreadMessageRepositoryShape - Service API for projected thread messages.
 */
export interface ProjectionThreadMessageRepositoryShape {
  /**
   * Insert or replace a projected thread message row.
   *
   * Upserts by `messageId`.
   */
  readonly upsert: (
    message: ProjectionThreadMessage,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * A streaming message's next words: inserts the row when it is new, else
   * adds `message.text` to the end of the stored text without reading it.
   * The stored row keeps its creation time, sequence, media and skills.
   */
  readonly appendStreamedText: (
    message: ProjectionThreadMessage,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * Overwrite a message's model stamps, which `upsert` keeps as first written.
   */
  readonly replaceAgentModels: (
    input: ReplaceProjectionThreadMessageAgentModelsInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * Read a projected thread message by id.
   */
  readonly getByMessageId: (
    input: GetProjectionThreadMessageInput,
  ) => Effect.Effect<Option.Option<ProjectionThreadMessage>, ProjectionRepositoryError>;

  /**
   * List projected thread messages for a thread.
   *
   * Returned in ascending creation order.
   */
  readonly listByThreadId: (
    input: ListProjectionThreadMessagesInput,
  ) => Effect.Effect<ReadonlyArray<ProjectionThreadMessage>, ProjectionRepositoryError>;

  /**
   * When the user last wrote in the thread: the newest user-role message that
   * no agent, other thread or outside agent wrote (see `isUserWrittenMessage`),
   * or null.
   */
  readonly getLatestUserWrittenAt: (
    input: ListProjectionThreadMessagesInput,
  ) => Effect.Effect<IsoDateTime | null, ProjectionRepositoryError>;

  /**
   * Delete projected thread messages by thread.
   */
  readonly deleteByThreadId: (
    input: DeleteProjectionThreadMessagesInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}

/**
 * ProjectionThreadMessageRepository - Service tag for message projection persistence.
 */
export class ProjectionThreadMessageRepository extends Context.Service<
  ProjectionThreadMessageRepository,
  ProjectionThreadMessageRepositoryShape
>()(
  "threadlines/persistence/Services/ProjectionThreadMessages/ProjectionThreadMessageRepository",
) {}
