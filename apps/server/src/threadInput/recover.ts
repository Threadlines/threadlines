import {
  CommandId,
  EventId,
  type OrchestrationReadModel,
  ThreadUserInputResponseRequestedPayload,
} from "@threadlines/contracts";
import {
  collectOpenPendingRequests,
  USER_INPUT_ACTIVITY_KINDS as kinds,
} from "@threadlines/shared/pendingRequests";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type { OrchestrationEngineShape } from "../orchestration/Services/OrchestrationEngine.ts";
import { questionAnswerMessageId, readRequestedUserInput } from "../orchestration/userInput.ts";

const decodeResponse = Schema.decodeUnknownOption(
  Schema.fromJsonString(ThreadUserInputResponseRequestedPayload),
);

/**
 * A receipt confirms the response command was recorded, not that its provider
 * received it. The reactor only observes new events. On boot, finish a known
 * resolution or report uncertain delivery. Never replay the send.
 */
export function recoverInputClaims(
  sql: SqlClient.SqlClient,
  model: OrchestrationReadModel,
  dispatch: OrchestrationEngineShape["dispatch"],
  createdAt: string,
) {
  return Effect.gen(function* () {
    // Start with claims, even on a new database without statistics. Scanning the
    // event log on every boot is expensive and command receipts can expire.
    const pending = yield* sql<{ commandId: string; payload: string; activityId: string }>`
      SELECT d.claim_id AS "commandId", e.payload_json AS payload, d.activity_id AS "activityId"
      FROM thread_input_drafts d
      CROSS JOIN orchestration_events e ON e.aggregate_kind = 'thread' AND e.stream_id = d.thread_id
        AND e.command_id = d.claim_id
        AND e.event_type = 'thread.user-input-response-requested'
      WHERE d.claim_id IS NOT NULL
    `;
    for (const row of pending) {
      const response = decodeResponse(row.payload);
      if (Option.isNone(response)) continue;
      const { threadId, requestId, answers, unanswered } = response.value;
      const thread = model.threads.find((item) => item.id === threadId);
      if (!thread) continue;
      const open = collectOpenPendingRequests(thread.activities, kinds).find(
        (request) => request.requestId === requestId && request.activity.id === row.activityId,
      );
      if (!open) continue;
      const question = readRequestedUserInput(open.activity.payload);
      const message = Option.isSome(question) && question.value.responseMode === "message";
      const dismissed =
        message &&
        question.value.questions.length > 0 &&
        question.value.questions.every((item) => unanswered?.[item.id] === "dismissed");
      const messageId = questionAnswerMessageId(requestId);
      const delivered =
        message &&
        (thread.queuedFollowUps?.some((item) => item.messageId === messageId) ||
          (yield* sql`SELECT 1 FROM projection_thread_messages
          WHERE thread_id=${threadId} AND message_id=${messageId} AND role='user'`).length > 0);
      const closed = dismissed || delivered;
      const id = `question-recovery:${row.commandId}`;
      yield* dispatch({
        type: "thread.activity.append",
        commandId: CommandId.make(id),
        threadId,
        createdAt,
        activity: {
          id: EventId.make(id),
          createdAt,
          turnId: open.activity.turnId,
          participantId: open.activity.participantId ?? null,
          kind: closed ? kinds.resolved : kinds.respondFailed,
          tone: closed ? "info" : "error",
          summary: closed
            ? dismissed
              ? "Questions closed"
              : "User input submitted"
            : "Could not confirm answer",
          payload: closed
            ? { requestId, answers }
            : {
                requestId,
                commandId: row.commandId,
                interrupted: true,
                detail:
                  "Threadlines restarted during submission. Check the chat before sending again.",
              },
        },
      });
    }
  });
}
