/** Post an ordinary question for the current agent without holding the tool call open. */
import {
  CommandId,
  EventId,
  type OrchestrationThread,
  type OrchestrationThreadActivity,
  type ThreadId,
  type TurnId,
  type UserInputRequestedPayload,
} from "@threadlines/contracts";
import {
  collectOpenPendingRequests,
  extractPendingRequestId,
  USER_INPUT_ACTIVITY_KINDS,
} from "@threadlines/shared/pendingRequests";
import { MAX_THREAD_ACTIVITIES } from "@threadlines/shared/threadLimits";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { derivedUuid } from "../orchestration/childRequestIds.ts";
import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import { choiceRequestRefusal } from "../orchestration/userInput.ts";
import { dispatchOutcome } from "../threads/threadOperations.ts";
import { latchCallerTurn } from "./callerTurn.ts";
import { choiceQuestions, type ChoiceParameters, type ChoiceResult } from "./choiceTools.ts";
import type { McpInvocationScope } from "./McpSessionRegistry.ts";
import { CHOICE_TOOL_NAME } from "./roomToolAccess.ts";

/** Bind a call to a live local turn, including the exact agent in a room. */
interface ChoiceToolDeps {
  readonly engine: Pick<OrchestrationEngineShape, "dispatch">;
  readonly readThread: (threadId: ThreadId) => Effect.Effect<OrchestrationThread | undefined>;
  readonly readTurnActivities: (
    threadId: ThreadId,
    turnId: TurnId,
  ) => Effect.Effect<ReadonlyArray<OrchestrationThreadActivity>>;
  readonly isLive: (scope: McpInvocationScope) => Effect.Effect<boolean>;
}

const asked = {
  outcome: "asked_user",
  detail:
    "The question is open. Continue independent work or end your turn. Wait for a user message before acting on any choice.",
} as const;
const unavailable = {
  outcome: "not_allowed",
  detail: "Only the agent working in this chat can ask a question here.",
} as const;

/** Retrying the same call on the same turn must never post a second card. */
export function makeChoiceToolHandler(deps: ChoiceToolDeps) {
  return (scope: McpInvocationScope, input: ChoiceParameters): Effect.Effect<ChoiceResult> =>
    Effect.gen(function* () {
      if (
        scope.side !== undefined ||
        scope.toolDirectory !== undefined ||
        !scope.roomTools.has(CHOICE_TOOL_NAME)
      )
        return unavailable;
      const questions = choiceQuestions(input);
      if (typeof questions === "string") return { outcome: "refused" as const, detail: questions };
      const caller = yield* latchCallerTurn(deps.readThread, scope);
      if (!("thread" in caller)) return unavailable;
      const { thread, turnId } = caller;
      // Thread detail always keeps open questions. Once it reaches its limit,
      // a closed question from this very turn can be missing from the window.
      const activities =
        thread.activities.length >= MAX_THREAD_ACTIVITIES
          ? yield* deps.readTurnActivities(scope.threadId, turnId)
          : thread.activities;
      if (!(yield* deps.isLive(scope))) return unavailable;

      const { threadId, participantId } = scope;
      const requestId = derivedUuid(
        CHOICE_TOOL_NAME,
        threadId,
        participantId ?? "primary",
        turnId,
        JSON.stringify(questions),
      );
      if (activities.some((activity) => extractPendingRequestId(activity.payload) === requestId)) {
        const open = collectOpenPendingRequests(activities, USER_INPUT_ACTIVITY_KINDS);
        if (open.some((request) => request.requestId === requestId)) return asked;
        return {
          outcome: "refused" as const,
          detail: "This question already closed. Check the chat for the user's reply.",
        };
      }
      const refusal = choiceRequestRefusal(thread, { turnId, participantId });
      if (refusal) return { outcome: "refused" as const, detail: refusal };
      // A rejected dispatch is cached. Closing a competing question permits a
      // fresh attempt, while retries before then still share one receipt.
      const previous = activities.findLast(
        (activity) =>
          activity.kind === USER_INPUT_ACTIVITY_KINDS.resolved &&
          activity.turnId === turnId &&
          (activity.participantId ?? null) === participantId,
      );
      const attempt = derivedUuid(requestId, previous?.id ?? "");
      const payload = {
        requestId,
        questions,
        isBlocking: false,
        responseMode: "message",
        canLeaveUnanswered: true,
      } satisfies UserInputRequestedPayload & { requestId: string };
      const createdAt = new Date(yield* Clock.currentTimeMillis).toISOString();
      const sent = yield* deps.engine
        .dispatch({
          type: "thread.activity.append",
          commandId: CommandId.make(`server:ask-choice:${attempt}`),
          threadId,
          requireActiveQuestionTurn: true,
          activity: {
            id: EventId.make(`ask-choice:${requestId}`),
            kind: "user-input.requested",
            tone: "info",
            summary: "User input requested",
            payload,
            turnId,
            ...(participantId !== null ? { participantId } : {}),
            createdAt,
          },
          createdAt,
        })
        .pipe(Effect.result);
      if (sent._tag === "Failure") {
        return { outcome: "refused" as const, detail: dispatchOutcome(sent.failure).detail };
      }
      return asked;
    });
}
