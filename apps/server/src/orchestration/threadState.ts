/**
 * Reading a thread without its history. Most checks around a turn (is it still
 * running, what is queued, who holds the slot) need only the thread's own
 * fields, and a full read costs more with every message in the chat.
 *
 * A snapshot service that has only the full read (a test's stand-in) answers
 * these with that.
 */
import type { MessageId, OrchestrationThread, ThreadId, TurnId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProjectionRepositoryError } from "../persistence/Errors.ts";
import type {
  ProjectionSnapshotQueryShape,
  ProjectionThreadState,
} from "./Services/ProjectionSnapshotQuery.ts";

/** Answers with `narrow` where the service has that read, and with `full` where it does not. */
export const withFullRead = <A>(
  narrow: Effect.Effect<A, ProjectionRepositoryError> | undefined,
  full: Effect.Effect<A, ProjectionRepositoryError>,
): Effect.Effect<A, ProjectionRepositoryError> =>
  narrow === undefined
    ? full
    : narrow.pipe(
        Effect.catchDefect((defect) =>
          defect instanceof Error && defect.name === "UnimplementedError"
            ? full
            : Effect.die(defect),
        ),
      );

/** The thread's current state. */
export const readThreadState = (
  snapshots: Pick<ProjectionSnapshotQueryShape, "getThreadDetailById" | "getThreadStateById">,
  threadId: ThreadId,
  options?: { readonly includeArchived?: boolean; readonly requireGoal?: boolean },
): Effect.Effect<Option.Option<ProjectionThreadState>, ProjectionRepositoryError> =>
  withFullRead<Option.Option<ProjectionThreadState>>(
    snapshots.getThreadStateById?.(threadId, options),
    Effect.suspend(() => snapshots.getThreadDetailById(threadId, options)),
  );

/** The newest message from the thread's agent in one turn, among the chat's recent ones. */
export const readLastAssistantMessageId = (
  snapshots: Pick<
    ProjectionSnapshotQueryShape,
    "getThreadDetailById" | "getLastAssistantMessageId"
  >,
  input: { readonly threadId: ThreadId; readonly turnId: TurnId },
): Effect.Effect<Option.Option<MessageId>, ProjectionRepositoryError> =>
  withFullRead<Option.Option<MessageId>>(
    snapshots.getLastAssistantMessageId?.(input),
    Effect.suspend(() =>
      snapshots.getThreadDetailById(input.threadId, { messages: "recent" }),
    ).pipe(
      Effect.map(
        Option.flatMap((thread) =>
          Option.fromUndefinedOr(
            thread.messages.findLast(
              (message) => message.role === "assistant" && message.turnId === input.turnId,
            )?.id,
          ),
        ),
      ),
    ),
  );

/** The agents the thread's own agent started. */
export const readThreadSubagents = (
  snapshots: Pick<ProjectionSnapshotQueryShape, "getThreadDetailById" | "listThreadSubagents">,
  threadId: ThreadId,
): Effect.Effect<NonNullable<OrchestrationThread["subagents"]>, ProjectionRepositoryError> =>
  withFullRead<NonNullable<OrchestrationThread["subagents"]>>(
    snapshots.listThreadSubagents?.(threadId),
    Effect.suspend(() => snapshots.getThreadDetailById(threadId)).pipe(
      Effect.map((thread) => Option.getOrUndefined(thread)?.subagents ?? []),
    ),
  );
