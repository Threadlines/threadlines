import {
  CommandId,
  type OrchestrationThreadGoal,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type RuntimeThreadGoalSnapshot,
  type ThreadId,
  type ThreadParticipantId,
} from "@threadlines/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  parseParticipantSessionKey,
  sessionSlotParticipantId,
} from "@threadlines/shared/threadParticipants";

import type { ProviderServiceShape } from "../provider/Services/ProviderService.ts";
import type { OrchestrationEngineShape } from "./Services/OrchestrationEngine.ts";
import type { ProjectionSnapshotQueryShape } from "./Services/ProjectionSnapshotQuery.ts";

export interface ThreadGoalOwner {
  readonly participantId?: ThreadParticipantId | null | undefined;
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  readonly provider?: ProviderDriverKind | undefined;
}

export function toOrchestrationThreadGoal(
  threadId: ThreadId,
  goal: RuntimeThreadGoalSnapshot,
  owner?: ThreadGoalOwner,
): OrchestrationThreadGoal {
  return {
    threadId,
    objective: goal.objective,
    status: goal.status,
    tokenBudget: goal.tokenBudget ?? null,
    tokensUsed: goal.tokensUsed,
    timeUsedSeconds: goal.timeUsedSeconds,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
    ...(goal.checks !== undefined ? { checks: goal.checks } : {}),
    ...(goal.lastCheck !== undefined ? { lastCheck: goal.lastCheck } : {}),
    ...(goal.endedByLimit === true ? { endedByLimit: goal.endedByLimit } : {}),
    ...(owner?.participantId !== undefined ? { participantId: owner.participantId } : {}),
    ...(owner?.providerInstanceId !== undefined
      ? { providerInstanceId: owner.providerInstanceId }
      : {}),
    ...(owner?.provider !== undefined ? { provider: owner.provider } : {}),
  };
}

/**
 * Pauses a provider-owned active goal before its live session is stopped.
 *
 * Takes the provider session key of the runtime being stopped. In a room the
 * thread's goal belongs to its owning agent (or the agent holding the session
 * slot on legacy goals), so stopping any other agent leaves it alone.
 *
 * The provider call deliberately does not recover cold sessions. Persisting
 * the authoritative response here also makes shutdown ordering independent of
 * the asynchronous provider-event ingestion reactor.
 */
export const pauseActiveThreadGoalForStop = Effect.fn("pauseActiveThreadGoalForStop")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly projectionSnapshotQuery: ProjectionSnapshotQueryShape;
    readonly providerService: ProviderServiceShape;
    readonly orchestrationEngine: OrchestrationEngineShape;
  }) {
    const target = parseParticipantSessionKey(input.threadId);
    const thread = Option.getOrUndefined(
      yield* input.projectionSnapshotQuery.getThreadShellById(target.threadId),
    );
    if (thread?.goal?.status !== "active") {
      return false;
    }
    const ownerParticipantId =
      thread.goal.participantId !== undefined
        ? thread.goal.participantId
        : sessionSlotParticipantId(thread.session ?? null);
    if (ownerParticipantId !== target.participantId) {
      return false;
    }
    if (
      ownerParticipantId === sessionSlotParticipantId(thread.session ?? null) &&
      thread.session?.status === "stopped"
    ) {
      return false;
    }

    const goal = yield* input.providerService.pauseThreadGoalForStop({ threadId: input.threadId });
    if (goal === null) {
      return false;
    }

    const createdAt = DateTime.formatIso(yield* DateTime.now);
    yield* input.orchestrationEngine.dispatch({
      type: "thread.goal.state.set",
      commandId: CommandId.make(`provider-goal-stop:${input.threadId}:${crypto.randomUUID()}`),
      threadId: target.threadId,
      goal: toOrchestrationThreadGoal(target.threadId, goal, {
        participantId: ownerParticipantId,
        ...(thread.goal.providerInstanceId !== undefined
          ? { providerInstanceId: thread.goal.providerInstanceId }
          : thread.session?.providerInstanceId !== undefined &&
              ownerParticipantId === sessionSlotParticipantId(thread.session)
            ? { providerInstanceId: thread.session.providerInstanceId }
            : {}),
        ...(thread.goal.provider !== undefined ? { provider: thread.goal.provider } : {}),
      }),
      createdAt,
    });
    return goal.status === "paused";
  },
);
