/**
 * A parent's message steered into its child's running turn. A request is
 * normally answered by the turn its message starts, and a steered one starts
 * none, so the turn it joins has to answer it:
 *
 * - The turn already answers the same agent: one reply covers both, and the
 *   steered request closes with nothing of its own to deliver.
 * - Otherwise (the user started the turn, or the child did by itself) the
 *   request takes the turn as its own, in place of a report the turn owed.
 *
 * A parent on a linked computer has no requests here to tie: this computer's
 * ledger (LinkRequests) answers every request whose message a turn took.
 *
 * Pure. The reactor asks `planSteeredRequest` right before it steers, and the
 * decider asks again when it records the steer, in the step that takes the
 * message out of the queue.
 */
import type {
  LeadPassCeiling,
  OrchestrationChildRequest,
  OrchestrationQueuedFollowUp,
  OrchestrationReadModel,
  OrchestrationThread,
  ProviderInteractionMode,
  RuntimeMode,
  TurnId,
} from "@threadlines/contracts";
import {
  effectiveRequestCeiling,
  isAttachedChild,
  isOwedReport,
  narrowerModeCeiling,
  owedReportKeyOf,
  withinModeCeiling,
} from "@threadlines/shared/childThreads";
import { isSteerableThreadMessage } from "@threadlines/shared/queuedFollowUps";

import {
  type ChildEventBase,
  type ChildThreadDecision,
  settledEvent,
} from "./childThreadDecisions.ts";
import { failedTurnMessage } from "./childThreadDelivery.ts";

type SteeredRequestPlan =
  | {
      /** `joins`: the turn already answers the agent that sent it. */
      readonly kind: "joins" | "answers";
      readonly request: OrchestrationChildRequest;
    }
  /** From a thread on a linked computer. */
  | { readonly kind: "linked" }
  | { readonly refusal: string };

const refuse = (refusal: string) => ({ refusal });

interface SteeredRequestInput {
  /** The thread that sent it; undefined when it isn't on this computer. */
  readonly parent:
    | Pick<OrchestrationThread, "id" | "runtimeMode" | "interactionMode" | "childRequests">
    | undefined;
  readonly child: Pick<
    OrchestrationThread,
    | "id"
    | "parentThreadId"
    | "attachedToParent"
    | "remoteOrigin"
    | "runtimeMode"
    | "interactionMode"
    | "session"
  >;
  readonly queued: OrchestrationQueuedFollowUp;
  readonly turnId: TurnId;
  /**
   * What the turn really runs with, from the caller that knows it (the
   * reactor): the thread can be set to less while the turn runs, and its
   * runtime can still have more than its record says.
   */
  readonly live?: {
    readonly runtimeMode: RuntimeMode | undefined;
    readonly interactionMode: ProviderInteractionMode;
  };
}

/** Why the turn can't take the message, whichever thread sent it; null when it can. */
function turnRefusal(input: SteeredRequestInput, ceiling: LeadPassCeiling): string | null {
  const { child, queued, turnId } = input;
  if (child.session?.status !== "running" || child.session.activeTurnId !== turnId) {
    return "That turn is over.";
  }
  // A pass's block on starting threads goes on as a turn starts, so a blocked
  // request waits for one.
  if (queued.passBlocked === true) {
    return "That message waits for a turn of its own.";
  }
  // The running turn works with the access its session has, which can be more
  // than the thread is set to now.
  const interactionMode = input.live?.interactionMode ?? child.interactionMode;
  return !withinModeCeiling(child, ceiling) ||
    !withinModeCeiling({ runtimeMode: child.session.runtimeMode, interactionMode }, ceiling) ||
    (input.live?.runtimeMode !== undefined &&
      !withinModeCeiling({ runtimeMode: input.live.runtimeMode, interactionMode }, ceiling))
    ? "The running turn has more access than the thread that sent it."
    : null;
}

/** What a parent's queued message becomes in `turnId`, or why it has to wait for its own turn. */
export function planSteeredRequest(input: SteeredRequestInput): SteeredRequestPlan {
  const { parent, child, queued, turnId } = input;
  const origin = queued.fromThread;
  if (origin?.kind !== "request" || !isSteerableThreadMessage(queued)) {
    return refuse("That message waits for a turn of its own.");
  }
  if (origin.environmentId !== undefined) {
    // Only while the thread is still that computer's: once its asker took it
    // back as a child here, the queue drops the message (decider.ts).
    const askedFrom = child.remoteOrigin ?? null;
    if (
      askedFrom === null ||
      askedFrom.environmentId !== origin.environmentId ||
      askedFrom.threadId !== origin.threadId
    ) {
      return refuse("The thread that sent it no longer waits for an answer.");
    }
    const refusal = turnRefusal(
      input,
      queued.requestCeiling ??
        narrowerModeCeiling(askedFrom.launchedAccess, {
          runtimeMode: child.runtimeMode,
          interactionMode: child.interactionMode,
        }),
    );
    return refusal === null ? { kind: "linked" } : refuse(refusal);
  }
  const request = parent?.childRequests.open.find(
    (entry) => entry.requestId === origin.requestId && entry.childThreadId === child.id,
  );
  if (
    parent === undefined ||
    request === undefined ||
    request.status !== "queued" ||
    !isAttachedChild(child) ||
    child.parentThreadId !== parent.id
  ) {
    return refuse("The thread that sent it no longer waits for an answer.");
  }
  const refusal = turnRefusal(input, queued.requestCeiling ?? effectiveRequestCeiling(parent));
  if (refusal !== null) return refuse(refusal);
  const running = parent.childRequests.open.filter(
    (entry) =>
      entry.requestId !== request.requestId &&
      entry.childThreadId === child.id &&
      entry.remote === undefined &&
      entry.status === "running",
  );
  // One whose turn is on its way and has no name yet: which turn answers it
  // isn't known, and a turn answers one request.
  if (running.some((entry) => entry.answeringTurnId === undefined)) {
    return refuse("That thread is still starting on an earlier message.");
  }
  const answered = running.find((entry) => entry.answeringTurnId === turnId);
  if (answered === undefined) return { kind: "answers", request };
  return (answered.from.participantId ?? null) === (request.from.participantId ?? null)
    ? { kind: "joins", request }
    : refuse("The running turn answers another agent in that thread.");
}

/** The events that tie a steered request to the turn that took its message. */
export function decideSteeredRequest(
  readModel: OrchestrationReadModel,
  child: OrchestrationThread,
  queued: OrchestrationQueuedFollowUp,
  turnId: TurnId,
  baseFor: ChildEventBase,
  createdAt: string,
): ChildThreadDecision {
  const parent = readModel.threads.find(
    (entry) => entry.id === queued.fromThread?.threadId && entry.deletedAt === null,
  );
  const plan = planSteeredRequest({ parent, child, queued, turnId });
  if ("refusal" in plan) return plan;
  if (plan.kind === "linked") return [];
  if (parent === undefined) return refuse("The thread that sent it is gone.");
  if (plan.kind === "joins") {
    return [settledEvent(baseFor, parent, plan.request, "answered", createdAt)];
  }
  // From here the request goes by the message that started the turn, like one
  // a continue took over: a usage limit or a restart then holds it with the turn.
  const startedBy = failedTurnMessage(child)?.id;
  return [
    {
      ...baseFor(parent.id),
      type: "thread.child-request-updated",
      payload: {
        threadId: parent.id,
        requestId: plan.request.requestId,
        status: "running",
        ...(startedBy !== undefined ? { childMessageId: startedBy } : {}),
        answeringTurnId: turnId,
        updatedAt: createdAt,
      },
    },
    // The turn answers the request now, so it owes no report beside it.
    ...(child.childRequests.owedReports ?? [])
      .filter(
        (entry) =>
          isOwedReport(entry, { turnId }) ||
          (startedBy !== undefined && isOwedReport(entry, { messageId: startedBy })),
      )
      .map((entry) => ({
        ...baseFor(child.id),
        type: "thread.child-report-dropped" as const,
        payload: { threadId: child.id, owed: owedReportKeyOf(entry), turnId, createdAt },
      })),
  ];
}
