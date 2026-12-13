import {
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationThread,
  type ThreadInputDraft,
  type ThreadInputField,
} from "@threadlines/contracts";
import {
  collectOpenPendingRequests,
  extractPendingRequestId,
  isStalePendingRequestFailureDetail,
  USER_INPUT_ACTIVITY_KINDS as kinds,
} from "@threadlines/shared/pendingRequests";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import { OrchestrationCommandInvariantError } from "../orchestration/Errors.ts";
import { choiceActivityId, readRequestedUserInput } from "../orchestration/userInput.ts";
import { readDraft } from "./store.ts";

type Response = Extract<OrchestrationCommand, { type: "thread.user-input.respond" }>;
type Database = SqlClient.SqlClient;
const refuse = (detail: string) =>
  new OrchestrationCommandInvariantError({ commandType: "thread.user-input.respond", detail });

function matchesAnswer(field: ThreadInputField, answer: unknown) {
  const value = field.value;
  if ("text" in value) return value.text.trim().length > 0 && value.text.trim() === answer;
  if (value.choices.length === 1) return value.choices[0] === answer;
  return (
    value.choices.length > 1 &&
    Array.isArray(answer) &&
    value.choices.length === answer.length &&
    value.choices.every((choice, i) => choice === answer[i])
  );
}

/** A dismissal is a separate explicit action. Never let it carry text or a partial answer. */
function matchesDraft(command: Response, draft: ThreadInputDraft): boolean {
  if (
    !command.inputVersion ||
    command.reply ||
    command.fromOutside ||
    draft.sending ||
    command.inputVersion.accessId !== draft.accessId ||
    command.inputVersion.revision !== draft.revision ||
    draft.fields.length === 0
  )
    return false;
  const unanswered = command.unanswered ?? {};
  const answers = Object.keys(command.answers).length;
  if (answers === 0)
    return (
      Object.keys(unanswered).length === draft.fields.length &&
      draft.fields.every((field) => unanswered[field.questionId] === "dismissed")
    );
  return (
    !draft.superseded &&
    !draft.moveQueued &&
    Object.keys(unanswered).length === 0 &&
    answers === draft.fields.length &&
    draft.fields.every((field) => matchesAnswer(field, command.answers[field.questionId]))
  );
}

// Startup restores only open questions. Pin migration 070's partial index and
// match its six kinds exactly so missing statistics cannot cause a full thread scan.
function hasQuestionHistory(sql: Database, { threadId, requestId }: Response) {
  return sql`
    SELECT 1 FROM projection_thread_activities INDEXED BY idx_projection_thread_activities_prompt_kinds
    WHERE thread_id = ${threadId}
      AND kind IN (
        'approval.requested', 'approval.resolved', 'provider.approval.respond.failed',
        'user-input.requested', 'user-input.resolved', 'provider.user-input.respond.failed'
      )
      AND kind IN (${kinds.requested}, ${kinds.resolved})
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.requestId') = ${requestId}
    LIMIT 1
  `.pipe(Effect.map((rows) => rows.length > 0));
}

/**
 * The normal command receipt handles a lost acknowledgment. A second device
 * creates a different command id. Claim the question in the same transaction
 * as the receipt and response event, before the async provider handoff.
 */
export function claimResponse(sql: Database, command: Response, thread: OrchestrationThread) {
  return Effect.gen(function* () {
    const { threadId, requestId, commandId } = command;
    const open = collectOpenPendingRequests(thread.activities, kinds).find(
      (request) => request.requestId === requestId,
    );
    if (!open) {
      // Some provider callbacks have no corresponding question activity.
      if (
        command.inputVersion ||
        thread.activities.some(
          (a) =>
            (a.kind === kinds.requested || a.kind === kinds.resolved) &&
            extractPendingRequestId(a.payload) === requestId,
        ) ||
        (yield* hasQuestionHistory(sql, command))
      ) {
        return yield* refuse("This question has already closed.");
      }
      return;
    }
    const question = readRequestedUserInput(open.activity.payload);
    if (
      open.activity.id === choiceActivityId(requestId) &&
      Option.isSome(question) &&
      question.value.liveInput
    ) {
      if (!command.inputSessionId || !command.inputVersion) {
        return yield* refuse(
          "Answer this live question in an up-to-date app on a selected device.",
        );
      }
      const current = yield* readDraft(sql, command.inputSessionId, command);
      if (current.state !== "open" || !matchesDraft(command, current.draft)) {
        return yield* refuse("This answer changed or is no longer available. Nothing was sent.");
      }
    } else if (command.inputVersion) {
      return yield* refuse("The original live question is no longer open.");
    }
    // Ordinary question drafts stay on the client. Store only their claim.
    const rows = yield* sql`
      INSERT INTO thread_input_drafts (thread_id, request_id, activity_id, claim_id)
        VALUES (${threadId}, ${requestId}, ${open.activity.id}, ${commandId})
      ON CONFLICT (thread_id, request_id) DO UPDATE SET claim_id = excluded.claim_id
        WHERE thread_input_drafts.claim_id IS NULL AND thread_input_drafts.activity_id = excluded.activity_id
      RETURNING claim_id
    `;
    if (rows.length === 0) return yield* refuse("An answer is already being sent.");
  });
}

/** Local state follows native question lifetime, without putting a draft in the event log. */
export function projectInput(sql: Database, event: OrchestrationEvent) {
  return Effect.gen(function* () {
    if (event.type === "thread.deleted" || event.type === "thread.moved-away") {
      yield* sql`DELETE FROM thread_input_drafts WHERE thread_id = ${event.payload.threadId}`;
      return;
    }
    if (event.type === "thread.reverted") {
      yield* sql`
        DELETE FROM thread_input_drafts WHERE thread_id = ${event.payload.threadId}
          AND NOT EXISTS (SELECT 1 FROM projection_thread_activities a
            WHERE a.thread_id = thread_input_drafts.thread_id AND a.activity_id = thread_input_drafts.activity_id)
      `;
      return;
    }
    if (event.type !== "thread.activity-appended") return;
    const { threadId, activity } = event.payload;
    const { kind, payload } = activity;
    if (kind !== kinds.requested && kind !== kinds.resolved && kind !== kinds.respondFailed) return;
    const requestId = extractPendingRequestId(payload);
    if (!requestId) return;
    if (kind === kinds.requested) {
      if (activity.id !== choiceActivityId(requestId)) return;
      const question = readRequestedUserInput(payload);
      if (
        Option.isNone(question) ||
        !question.value.liveInput ||
        question.value.responseMode !== "message" ||
        question.value.elicitation
      )
        return;
      const fields: ThreadInputField[] = question.value.questions.map((item) => ({
        questionId: item.id,
        revision: 0,
        value: { text: "" },
      }));
      yield* sql`
        INSERT INTO thread_input_drafts (thread_id, request_id, activity_id, fields_json)
        VALUES (${threadId}, ${requestId}, ${activity.id}, ${JSON.stringify(fields)})
        ON CONFLICT (thread_id, request_id) DO NOTHING
      `;
      return;
    }
    if (kind === kinds.respondFailed) {
      if (typeof payload !== "object" || payload === null) return;
      const detail =
        "detail" in payload && typeof payload.detail === "string" ? payload.detail : null;
      if (!isStalePendingRequestFailureDetail(detail)) {
        if ("commandId" in payload && typeof payload.commandId === "string") {
          yield* sql`
            UPDATE thread_input_drafts SET claim_id = NULL, revision = revision + 1,
              interrupted = ${"interrupted" in payload && payload.interrupted === true ? 1 : 0}
            WHERE thread_id = ${threadId} AND request_id = ${requestId} AND claim_id = ${payload.commandId}
          `;
        }
        return;
      }
    }
    yield* sql`DELETE FROM thread_input_drafts WHERE thread_id = ${threadId} AND request_id = ${requestId}`;
  });
}
