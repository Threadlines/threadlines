/** What a timeline row is, for the passes that place rows (MessagesTimeline.logic.ts, feed.ts). */
import type { TurnId } from "@threadlines/contracts";
import { isUserWrittenMessage } from "@threadlines/shared/roomAgentRequests";
import { isTurnAside } from "@threadlines/shared/transcriptRevert";

import type { ChatMessage } from "../../types";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

/**
 * The user writing starts an exchange. A message one room agent wrote to
 * another (a hand-off, its reply) happens inside the exchange: it neither
 * splits the turn that wrote it nor ends the user's exchange. A message from
 * another thread (child threads: a parent's request, a child's answer) or
 * from an agent outside Threadlines starts a turn of its own, so it starts an
 * exchange the way the user's would, unless it was steered into the turn
 * already running (isTurnAside).
 */
export const startsExchange = (
  message: Pick<
    ChatMessage,
    | "role"
    | "fromAgent"
    | "fromThread"
    | "fromOutside"
    | "turnId"
    | "sideTurnId"
    | "requestKind"
    | "requestOutcome"
  >,
) =>
  isUserWrittenMessage(message) ||
  (message.role === "user" &&
    (message.fromThread !== undefined || message.fromOutside !== undefined) &&
    !isTurnAside(message));

/** The turn a row shows, for placing what belongs after it; null when it names none. */
export function rowTurnId(row: MessagesTimelineRow): TurnId | null {
  switch (row.kind) {
    case "message":
      return row.message.turnId ?? null;
    case "work":
      return row.groupedEntries.find((entry) => entry.turnId != null)?.turnId ?? null;
    case "proposed-plan":
      return row.proposedPlan.turnId ?? null;
    case "subagent-result":
      return row.result.turnId ?? null;
    case "workflow-run":
      return row.run.turnId;
    case "mcp-app":
      return row.app.turnId;
    case "page":
      return row.page.turnId;
    case "command-request":
      return row.request.turnId;
    case "note-suggestion":
      return row.suggestion.turnId;
    case "feed":
    case "feed-update":
      return row.turnId;
    default:
      return null;
  }
}

/** Rows the agent produced, as opposed to your messages and the page between
 *  turns. */
export function isAgentRow(row: MessagesTimelineRow): boolean {
  return (
    row.kind === "work" ||
    row.kind === "subagent-result" ||
    row.kind === "workflow-run" ||
    row.kind === "mcp-app" ||
    row.kind === "working" ||
    row.kind === "feed" ||
    row.kind === "feed-update" ||
    (row.kind === "message" && row.message.role === "assistant")
  );
}

/** A page or a command card: part of the agent's answer, on a quiet panel of
 *  its own between the steps and the reply. */
export function isAnswerPanel(row: MessagesTimelineRow): boolean {
  return row.kind === "page" || row.kind === "command-request";
}
