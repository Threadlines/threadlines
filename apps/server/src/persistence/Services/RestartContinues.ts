/**
 * RestartContinueRepository - the turns a server restart cut off, kept until
 * startup has continued each one or noted that it stopped.
 *
 * @module RestartContinueRepository
 */
import {
  CommandId,
  EventId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ProjectionRepositoryError } from "../Errors.ts";

export const RestartContinueRecord = Schema.Struct({
  threadId: ThreadId,
  /** Null: the provider had not taken the turn yet. */
  turnId: Schema.NullOr(TurnId),
  /** See ThreadRestartContinueCommand. Absent: the turn has no record to read it from. */
  turnMessageId: Schema.optional(Schema.NullOr(MessageId)),
  turnMessageAssumed: Schema.optional(Schema.Literal(true)),
  participantId: Schema.NullOr(ThreadParticipantId),
  waitingOnUser: Schema.Boolean,
  chainEpoch: Schema.optional(NonNegativeInt),
  stoppedWork: Schema.optional(Schema.Array(Schema.String)),
  /** The turn is a run of this scheduled task. */
  scheduledTaskId: Schema.optional(ScheduledTaskId),
  /** See ThreadRestartContinueCommand. */
  sendTaskAgain: Schema.optional(Schema.Literal(true)),
  source: Schema.optional(Schema.Struct({ instanceId: ProviderInstanceId, messageId: MessageId })),
  /** Messages already waiting in the thread's queue at the cut. */
  queuedMessageIds: Schema.Array(MessageId),
  /** The user pressed Stop before the turn was continued. */
  stopped: Schema.optional(Schema.Literal(true)),
  /**
   * The ids its continue, or its note, is written with. Kept, so a server that
   * stops right after writing one doesn't write it twice.
   */
  commandId: CommandId,
  messageId: MessageId,
  activityId: EventId,
  cutAt: IsoDateTime,
});
export type RestartContinueRecord = typeof RestartContinueRecord.Type;

export interface RestartContinueRepositoryShape {
  /** Keeps a thread's cut turn, in place of an earlier one it never got to. */
  readonly put: (record: RestartContinueRecord) => Effect.Effect<void, ProjectionRepositoryError>;

  /** Every turn still waiting, oldest first. A record that no longer reads is skipped. */
  readonly list: () => Effect.Effect<
    ReadonlyArray<RestartContinueRecord>,
    ProjectionRepositoryError
  >;

  /** The turn was dealt with. Leaves a newer cut's record alone. */
  readonly remove: (
    record: Pick<RestartContinueRecord, "threadId" | "commandId">,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}

export class RestartContinueRepository extends Context.Service<
  RestartContinueRepository,
  RestartContinueRepositoryShape
>()("threadlines/persistence/Services/RestartContinues/RestartContinueRepository") {}
