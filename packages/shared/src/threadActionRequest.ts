/** Shared wire shape of a one-turn thread action and its app-side answer. */
import {
  type EventId,
  type OrchestrationLatestTurn,
  type OrchestrationThreadActivity,
  ThreadId,
} from "@threadlines/contracts";
import * as Schema from "effect/Schema";

export const THREAD_ACTION_REQUESTED = "thread.action-requested";
export const THREAD_ACTION_ANSWERED = "thread.action-answered";

/** The server derives the entire scope, including the titles shown on the card. */
const ThreadActionPreview = Schema.Struct({
  action: Schema.Literals(["archive", "unarchive", "delete"]),
  targetThreadId: ThreadId,
  targetTitle: Schema.NonEmptyString,
  targetArchivedAt: Schema.optional(Schema.NonEmptyString),
  targetAmbiguous: Schema.optional(Schema.Literal(true)),
  projectTitle: Schema.NonEmptyString,
  children: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      title: Schema.NonEmptyString,
      archived: Schema.optional(Schema.Boolean),
    }),
  ),
  guard: Schema.NonEmptyString,
});
export type ThreadActionPreview = typeof ThreadActionPreview.Type;
const isPreview = Schema.is(ThreadActionPreview);

/** The last unanswered proposal from this exact, successfully finished turn. */
export function pendingThreadActionRequest(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  latestTurn: OrchestrationLatestTurn | null,
): (ThreadActionPreview & { readonly activityId: EventId }) | null {
  if (latestTurn?.state !== "completed" || latestTurn.assistantMessageId == null) return null;
  return unansweredThreadActionRequest(activities, latestTurn.turnId);
}

/** Even a running turn's request must expire when its source is archived. */
export function unansweredThreadActionRequest(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  turnId: OrchestrationLatestTurn["turnId"],
): (ThreadActionPreview & { readonly activityId: EventId }) | null {
  const request = activities.findLast(
    (item) => item.turnId === turnId && item.kind === THREAD_ACTION_REQUESTED,
  );
  if (!request || request.sideTurnId !== undefined || !isPreview(request.payload)) return null;
  // The answer and the proposal can be reloaded in either order. Never trust an
  // activity's summary, the provider's text, or a proposal from an older turn.
  const answered = activities.some(
    (item) =>
      item.kind === THREAD_ACTION_ANSWERED &&
      typeof item.payload === "object" &&
      item.payload !== null &&
      "activityId" in item.payload &&
      item.payload.activityId === request.id,
  );
  return answered ? null : { ...request.payload, activityId: request.id };
}
