/** What a timeline row is, for the passes that place rows (MessagesTimeline.logic.ts, feed.ts). */
import type { TurnId } from "@threadlines/contracts";
import { isChatReadAnswerMessage } from "@threadlines/shared/chatReads";
import { isUserWrittenMessage } from "@threadlines/shared/roomAgentRequests";
import { isTurnAside } from "@threadlines/shared/transcriptRevert";

import type { TimelineEntry } from "../../session-logic";
import type { ChatMessage } from "../../types";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

/** An answer the agent stopped for, partway through its turn (questionReply.ts). */
export const answersWaitingAgent = (message: Pick<ChatMessage, "questionReply">) =>
  message.questionReply?.agentWaited === true;

/**
 * The user writing starts an exchange. A message one room agent wrote to
 * another (a hand-off, its reply) happens inside the exchange: it neither
 * splits the turn that wrote it nor ends the user's exchange. A message from
 * another thread (child threads: a parent's request, a child's answer) or
 * from an agent outside Threadlines, or Threadlines' word that the agent may
 * read chats, starts a turn of its own, so it starts an exchange the way the
 * user's would, unless it was steered into the turn already running
 * (isTurnAside). Nor does an answer the agent waited for: its turn goes on,
 * and so do that turn's time, edits and checks.
 */
export const startsExchange = (
  message: Pick<
    ChatMessage,
    | "id"
    | "questionReply"
    | "pullRequestWatch"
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
  (isUserWrittenMessage(message) &&
    !isChatReadAnswerMessage(message.id) &&
    !answersWaitingAgent(message)) ||
  (message.role === "user" &&
    (message.pullRequestWatch === true ||
      isChatReadAnswerMessage(message.id) ||
      message.fromThread !== undefined ||
      message.fromOutside !== undefined) &&
    !isTurnAside(message));

/** Whether the agent's rows above a message end there: it starts an exchange,
 *  or answers what the agent stopped to ask and its turn goes on below. */
export const userWrote = (message: Parameters<typeof startsExchange>[0]) =>
  startsExchange(message) || answersWaitingAgent(message);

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
    row.kind === "working" ||
    row.kind === "feed" ||
    row.kind === "feed-update" ||
    (row.kind === "message" && row.message.role === "assistant")
  );
}

/** What an agent made for you to look at, use or act on: a page, a tool's app,
 *  a plan, a command card. Part of its answer rather than of its work, on a
 *  panel of its own between the steps and the reply. */
export function isAnswerPanel(row: Pick<MessagesTimelineRow | TimelineEntry, "kind">): boolean {
  return (
    row.kind === "page" ||
    row.kind === "mcp-app" ||
    row.kind === "proposed-plan" ||
    row.kind === "command-request"
  );
}
