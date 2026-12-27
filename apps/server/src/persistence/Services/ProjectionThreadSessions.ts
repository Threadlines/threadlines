/**
 * ProjectionThreadSessionRepository - Repository interface for thread sessions.
 *
 * Owns persistence operations for projected provider-session linkage and
 * runtime status for each thread.
 *
 * @module ProjectionThreadSessionRepository
 */
import {
  RuntimeMode,
  IsoDateTime,
  NonNegativeInt,
  OrchestrationAwaitedBackgroundTask,
  OrchestrationRoomAgentTask,
  OrchestrationContinueAtReset,
  OrchestrationSessionStartup,
  OrchestrationSessionUsageLimit,
  OrchestrationSessionStatus,
  ProviderInstanceId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
  UsageSwitchMode,
} from "@threadlines/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type { ProjectionRepositoryError } from "../Errors.ts";

export const ProjectionThreadSession = Schema.Struct({
  threadId: ThreadId,
  status: OrchestrationSessionStatus,
  providerName: Schema.NullOr(Schema.String),
  providerInstanceId: Schema.NullOr(ProviderInstanceId),
  providerSessionId: Schema.NullOr(Schema.String),
  providerThreadId: Schema.NullOr(Schema.String),
  runtimeMode: RuntimeMode,
  checkoutCwd: Schema.NullOr(Schema.String),
  /**
   * The agent holding the slot; see OrchestrationSession.participantId.
   * Absent on write keeps the stored holder.
   */
  participantId: Schema.optional(Schema.NullOr(ThreadParticipantId)),
  activeTurnId: Schema.NullOr(TurnId),
  pendingBackgroundTaskCount: NonNegativeInt,
  awaitedBackgroundTaskCount: NonNegativeInt,
  awaitedBackgroundTasks: Schema.Array(OrchestrationAwaitedBackgroundTask),
  leftRunningTasks: Schema.Array(OrchestrationAwaitedBackgroundTask),
  otherAgentsLeftRunningTasks: Schema.Array(OrchestrationRoomAgentTask),
  /**
   * The startup phase; see OrchestrationSession.startup. Absent on write
   * keeps the stored phase.
   */
  startup: Schema.optional(Schema.NullOr(OrchestrationSessionStartup)),
  lastError: Schema.NullOr(Schema.String),
  /** See OrchestrationSession.lastErrorAt. Absent on write clears it. */
  lastErrorAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  /** See OrchestrationSession.lastErrorDismissedAt. Absent on write clears it. */
  lastErrorDismissedAt: Schema.optional(Schema.NullOr(IsoDateTime)),
  /** See OrchestrationSession.lastErrorUsageLimit. Absent on write clears it. */
  lastErrorUsageLimit: Schema.optional(Schema.NullOr(OrchestrationSessionUsageLimit)),
  /** See OrchestrationSession.continueAtReset. Absent on write clears it. */
  continueAtReset: Schema.optional(Schema.NullOr(OrchestrationContinueAtReset)),
  /** See OrchestrationSession.stopRequestedTurnId. Absent on write clears it. */
  stopRequestedTurnId: Schema.optional(Schema.NullOr(TurnId)),
  updatedAt: IsoDateTime,
});
export type ProjectionThreadSession = typeof ProjectionThreadSession.Type;

export const SetProjectionThreadSessionStopRequestedInput = Schema.Struct({
  threadId: ThreadId,
  turnId: TurnId,
});
export type SetProjectionThreadSessionStopRequestedInput =
  typeof SetProjectionThreadSessionStopRequestedInput.Type;

export const GetProjectionThreadSessionInput = Schema.Struct({
  threadId: ThreadId,
});
export type GetProjectionThreadSessionInput = typeof GetProjectionThreadSessionInput.Type;

export const DismissProjectionThreadSessionErrorInput = Schema.Struct({
  threadId: ThreadId,
  lastError: Schema.String,
  lastErrorAt: Schema.NullOr(IsoDateTime),
  dismissedAt: IsoDateTime,
});
export type DismissProjectionThreadSessionErrorInput =
  typeof DismissProjectionThreadSessionErrorInput.Type;

export const SetProjectionThreadSessionContinueAtResetInput = Schema.Struct({
  threadId: ThreadId,
  lastErrorAt: IsoDateTime,
  continueAtReset: Schema.NullOr(OrchestrationContinueAtReset),
});
export type SetProjectionThreadSessionContinueAtResetInput =
  typeof SetProjectionThreadSessionContinueAtResetInput.Type;

/** A switch is due on the next sweep. Only an actual reset wait is stored in continueAtReset. */
export const ProjectionThreadContinueAtReset = Schema.Struct({
  threadId: ThreadId,
  lastErrorAt: IsoDateTime,
  providerInstanceId: Schema.NullOr(ProviderInstanceId),
  continueAtReset: Schema.Struct({
    ...OrchestrationContinueAtReset.fields,
    accountSwitch: Schema.optionalKey(UsageSwitchMode),
  }),
});
export type ProjectionThreadContinueAtReset = typeof ProjectionThreadContinueAtReset.Type;

export const DeleteProjectionThreadSessionInput = Schema.Struct({
  threadId: ThreadId,
});
export type DeleteProjectionThreadSessionInput = typeof DeleteProjectionThreadSessionInput.Type;

/**
 * ProjectionThreadSessionRepositoryShape - Service API for projected thread sessions.
 */
export interface ProjectionThreadSessionRepositoryShape {
  /**
   * Insert or replace a projected thread-session row.
   *
   * Upserts by `threadId`.
   */
  readonly upsert: (row: ProjectionThreadSession) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * Read projected thread-session state by thread id.
   */
  readonly getByThreadId: (
    input: GetProjectionThreadSessionInput,
  ) => Effect.Effect<Option.Option<ProjectionThreadSession>, ProjectionRepositoryError>;

  /**
   * Mark the session's error notice closed, if it still holds that failure.
   */
  readonly dismissError: (
    input: DismissProjectionThreadSessionErrorInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /**
   * Consume any pending switch and set or clear the reset wait in one write,
   * only if the session still holds the failure `lastErrorAt` names.
   */
  readonly setContinueAtReset: (
    input: SetProjectionThreadSessionContinueAtResetInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /** Record the turn the user asked to stop (OrchestrationSession.stopRequestedTurnId). */
  readonly setStopRequested: (
    input: SetProjectionThreadSessionStopRequestedInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;

  /** Every thread waiting to continue after a usage limit. */
  readonly listContinueAtReset: () => Effect.Effect<
    ReadonlyArray<ProjectionThreadContinueAtReset>,
    ProjectionRepositoryError
  >;

  /**
   * Delete projected thread-session state by thread id.
   */
  readonly deleteByThreadId: (
    input: DeleteProjectionThreadSessionInput,
  ) => Effect.Effect<void, ProjectionRepositoryError>;
}

/**
 * ProjectionThreadSessionRepository - Service tag for thread-session persistence.
 */
export class ProjectionThreadSessionRepository extends Context.Service<
  ProjectionThreadSessionRepository,
  ProjectionThreadSessionRepositoryShape
>()(
  "threadlines/persistence/Services/ProjectionThreadSessions/ProjectionThreadSessionRepository",
) {}
