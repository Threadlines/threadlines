/**
 * Which activities a thread keeps once its log outgrows the recent window.
 *
 * The live thread feed carries only the newest `MAX_THREAD_ACTIVITIES` per
 * thread, plus a few older rows that still drive UI state: open approvals and
 * questions (so their prompts stay answerable), the newest answered questions
 * (so the answer in the chat keeps the question it answers), the latest thread action review
 * and its receipt (so a reload cannot revive a closed card), the latest prompt
 * suggestion (so the composer still offers it after a side agent or background
 * work fills the window), and plan updates from the
 * turn that last updated the plan (so the task list in the activity popover
 * survives a long, chatty turn, and can still tell when each of its steps
 * started and finished). The
 * server projector, the snapshot SQL queries, and the web store all apply this
 * same rule; if they disagree, a reload shows different state than the live
 * feed. The chat reads older turns' steps separately, one turn at a time
 * (`orchestration.getTurnActivities`).
 */
import {
  APPROVAL_ACTIVITY_KINDS,
  USER_INPUT_ACTIVITY_KINDS,
  collectOpenPendingRequests,
  extractPendingRequestId,
  type PendingRequestActivityLike,
} from "./pendingRequests.ts";
import { THREAD_ACTION_ANSWERED, THREAD_ACTION_REQUESTED } from "./threadActionRequest.ts";

/** Activity kind carrying a thread's task list (TodoWrite / task tracker). */
export const PLAN_ACTIVITY_KIND = "turn.plan.updated";

/** Activity kind carrying an agent's guess at the user's next message. */
export const PROMPT_SUGGESTION_ACTIVITY_KIND = "prompt-suggestion.updated";

/** At most this many of the latest plan turn's updates outlive the window, so
 *  a turn that rewrites its plan endlessly cannot grow the feed without
 *  bound. The newest are kept. */
export const MAX_RETAINED_PLAN_UPDATES = 100;

export const REQUESTER_QUESTION = "agent.requester-question";
const MAX_RETAINED_REQUESTER_QUESTIONS = 16;

/** At most this many answered questions outlive the window. An older turn's
 *  come with its steps, so these are for the turn still running. */
export const MAX_RETAINED_ANSWERED_QUESTIONS = 16;

/** Whether a question's resolution carries answers: one closed because its turn
 *  or session ended has a reason instead, and nothing to show. */
function holdsAnswers(payload: unknown): boolean {
  const { answers, reason } = payload as { answers?: unknown; reason?: unknown };
  return (
    reason === undefined &&
    typeof answers === "object" &&
    answers !== null &&
    Object.keys(answers).length > 0
  );
}

/**
 * Keeps the newest `recentLimit` of `orderedActivities` (callers pass them in
 * thread order) plus any older activity the UI still needs: open prompts, the
 * newest answered questions, the latest prompt suggestion, and the latest plan update, with the other plan
 * updates of its turn.
 */
export function retainThreadActivities<
  A extends PendingRequestActivityLike & { readonly turnId?: string | null },
>(orderedActivities: ReadonlyArray<A>, recentLimit: number): A[] {
  if (orderedActivities.length <= recentLimit) return [...orderedActivities];
  const retained = new Set<A>(
    [
      ...collectOpenPendingRequests(orderedActivities, APPROVAL_ACTIVITY_KINDS),
      ...collectOpenPendingRequests(orderedActivities, USER_INPUT_ACTIVITY_KINDS),
    ].map(({ activity }) => activity),
  );
  // An answered question is kept with its answer or not at all: alone, it would
  // read as still open.
  const answered = new Set<string>();
  for (let index = orderedActivities.length - 1; index >= 0; index -= 1) {
    const activity = orderedActivities[index]!;
    const resolves = activity.kind === USER_INPUT_ACTIVITY_KINDS.resolved;
    if (!resolves && activity.kind !== USER_INPUT_ACTIVITY_KINDS.requested) continue;
    const requestId = extractPendingRequestId(activity.payload);
    if (requestId === null) continue;
    if (
      resolves &&
      answered.size < MAX_RETAINED_ANSWERED_QUESTIONS &&
      holdsAnswers(activity.payload)
    ) {
      answered.add(requestId);
    }
    if (answered.has(requestId)) retained.add(activity);
  }
  // A child may do a lot of work after asking. Its report still needs the
  // questions when it finishes, even if the recent window has moved on.
  let remaining = MAX_RETAINED_REQUESTER_QUESTIONS;
  for (let index = orderedActivities.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const activity = orderedActivities[index]!;
    if (activity.kind === REQUESTER_QUESTION) {
      retained.add(activity);
      remaining -= 1;
    }
  }
  // The server permits one proposal and one receipt per turn. Keep at most
  // that pair, even on long turns with hundreds of intervening tool events.
  const review = orderedActivities.findLast(
    (activity) => activity.kind === THREAD_ACTION_REQUESTED,
  );
  if (review?.turnId != null) {
    retained.add(review);
    const receipt = orderedActivities.findLast(
      (activity) => activity.kind === THREAD_ACTION_ANSWERED && activity.turnId === review.turnId,
    );
    if (receipt) retained.add(receipt);
  }
  const suggestion = orderedActivities.findLast(
    (activity) => activity.kind === PROMPT_SUGGESTION_ACTIVITY_KIND,
  );
  if (suggestion) retained.add(suggestion);
  const latestPlan = orderedActivities.findLast((activity) => activity.kind === PLAN_ACTIVITY_KIND);
  if (latestPlan) {
    retained.add(latestPlan);
    const planTurnId = latestPlan.turnId ?? null;
    if (planTurnId !== null) {
      let kept = 0;
      for (let index = orderedActivities.length - 1; index >= 0; index -= 1) {
        const activity = orderedActivities[index]!;
        if (activity.kind !== PLAN_ACTIVITY_KIND) continue;
        // The newest plan updates come first here, whatever their turn, which
        // is how the database ranks them too.
        kept += 1;
        if (kept > MAX_RETAINED_PLAN_UPDATES) break;
        if (activity.turnId === planTurnId) retained.add(activity);
      }
    }
  }
  const recentStart = orderedActivities.length - recentLimit;
  return orderedActivities.filter(
    (activity, index) => index >= recentStart || retained.has(activity),
  );
}
