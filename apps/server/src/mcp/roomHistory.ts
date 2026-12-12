/**
 * `room_history`: earlier room messages, labelled so an agent can tell who
 * said what to whom, and on whose behalf.
 *
 * Every message carries its author, its addressee and its origin (the user,
 * or an agent asking on the user's behalf, or another thread's agent), so an
 * agent's request is never read as the user speaking (see messageAuthor).
 * Side exchanges are included and marked. Order is the event sequence; the
 * cursor is the sequence of the oldest message on the page. Output is
 * bounded per message and per page; attachments are listed, never inlined.
 */
import type {
  OrchestrationAgentRequest,
  OrchestrationAgentRequestStatus,
  OrchestrationMessage,
  RoomAgentRequestOutcome,
  ThreadId,
} from "@threadlines/contracts";

import { isAttachmentOnlyBootstrapPrompt } from "@threadlines/shared/fileAttachments";
import { messageAuthor } from "@threadlines/shared/messageAuthor";
import { type RoomAgentEntry, roomAgentName } from "./roomAgents.ts";

export const ROOM_HISTORY_MAX_LIMIT = 20;
export const ROOM_HISTORY_DEFAULT_LIMIT = 10;
const MESSAGE_CHAR_LIMIT = 2_000;
const PAGE_CHAR_LIMIT = 24_000;

export interface RoomHistoryAttachment {
  readonly type: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export interface RoomHistoryEntry {
  readonly messageId: string;
  readonly sequence: number;
  readonly at: string;
  readonly author: string;
  readonly to?: string;
  /** `user`: the user wrote it. `agent`: an agent did, itself or on request. */
  readonly origin: "user" | "agent";
  /** A room request or reply: ask, review, hand_off or reply. */
  readonly requestKind?: string;
  readonly requestStatus?: OrchestrationAgentRequestStatus;
  readonly requestOutcome?: RoomAgentRequestOutcome;
  /** Asked and answered on the side, read-only, outside the working turn. */
  readonly onTheSide?: boolean;
  readonly text: string;
  readonly clipped?: boolean;
  readonly nextOffset?: number;
  readonly streaming?: boolean;
  /** It never reached the agent (OrchestrationMessage.notSent): shown, never acted on. */
  readonly notSent?: boolean;
  readonly attachments?: ReadonlyArray<RoomHistoryAttachment>;
}

export interface RoomHistoryPage {
  readonly messages: ReadonlyArray<RoomHistoryEntry>;
  /** Pass as `before` for older messages. Null: nothing older matches. */
  readonly before: number | null;
}

const sequenceOf = (message: OrchestrationMessage) => message.eventSequence ?? 0;

const compareMessages = (left: OrchestrationMessage, right: OrchestrationMessage) =>
  sequenceOf(left) - sequenceOf(right) ||
  left.createdAt.localeCompare(right.createdAt) ||
  left.id.localeCompare(right.id);

// Keep a UTF-16 surrogate pair on the same page.
const boundary = (text: string, index: number) =>
  index > 0 && /[\uDC00-\uDFFF]/.test(text.charAt(index)) ? index - 1 : index;

function excerpt(text: string, query: string) {
  if (text.length <= MESSAGE_CHAR_LIMIT) return { text };
  const match = query ? text.toLowerCase().indexOf(query) : 0;
  const context = Math.max(0, Math.floor((MESSAGE_CHAR_LIMIT - query.length) / 2));
  const start = boundary(
    text,
    Math.max(0, Math.min(match - context, text.length - MESSAGE_CHAR_LIMIT)),
  );
  const end = boundary(text, start + MESSAGE_CHAR_LIMIT);
  return {
    text: (start > 0 ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : ""),
    clipped: true,
  };
}

/** One message, labelled. */
function labelMessage(
  message: OrchestrationMessage,
  entries: ReadonlyArray<RoomAgentEntry>,
  questionsBySideTurn: ReadonlyMap<string, OrchestrationMessage>,
  threadTitles: ReadonlyMap<ThreadId, string>,
  requestStatus: OrchestrationAgentRequestStatus | undefined,
): Omit<RoomHistoryEntry, "text" | "clipped"> {
  const onTheSide = message.sideTurnId !== undefined;
  const base = {
    messageId: message.id,
    sequence: sequenceOf(message),
    at: message.createdAt,
    ...(message.requestKind !== undefined ? { requestKind: message.requestKind } : {}),
    ...(requestStatus !== undefined ? { requestStatus } : {}),
    ...(message.requestOutcome !== undefined ? { requestOutcome: message.requestOutcome } : {}),
    ...(onTheSide ? { onTheSide: true } : {}),
    ...(message.streaming ? { streaming: true } : {}),
    ...(message.notSent === true ? { notSent: true } : {}),
    ...(message.attachments !== undefined && message.attachments.length > 0
      ? {
          attachments: message.attachments.map((attachment) => ({
            type: attachment.type,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
          })),
        }
      : {}),
  };
  if (message.role === "user") {
    const { author, origin } = messageAuthor(message, {
      agentName: (participantId) => roomAgentName(entries, participantId),
      threadTitle: (threadId) => threadTitles.get(threadId),
    });
    return {
      ...base,
      author,
      to: roomAgentName(entries, message.participantId),
      origin: origin === "user" ? "user" : "agent",
    };
  }
  // A side answer answers whoever asked it; a working turn answers the room.
  const question =
    message.sideTurnId !== undefined ? questionsBySideTurn.get(message.sideTurnId) : undefined;
  const asker =
    question === undefined
      ? undefined
      : question.fromAgent !== undefined
        ? roomAgentName(entries, question.fromAgent.participantId)
        : "User";
  return {
    ...base,
    author: roomAgentName(entries, message.participantId),
    ...(asker !== undefined ? { to: asker } : {}),
    origin: "agent",
  };
}

export function roomHistoryPage(input: {
  readonly messages: ReadonlyArray<OrchestrationMessage>;
  readonly openRequests?: ReadonlyArray<
    Pick<OrchestrationAgentRequest, "requestMessageId" | "status">
  >;
  readonly queuedFollowUps?: ReadonlyArray<{ readonly messageId: string }> | undefined;
  readonly entries: ReadonlyArray<RoomAgentEntry>;
  /** Titles of the threads its cross-thread messages came from, when known. */
  readonly threadTitles?: ReadonlyMap<ThreadId, string> | undefined;
  readonly before?: number | undefined;
  readonly limit?: number | undefined;
  readonly query?: string | undefined;
  readonly messageId?: string | undefined;
  readonly offset?: number | undefined;
}): RoomHistoryPage {
  const limit = Math.max(
    1,
    Math.min(ROOM_HISTORY_MAX_LIMIT, Math.floor(input.limit ?? ROOM_HISTORY_DEFAULT_LIMIT)),
  );
  const sorted = input.messages
    .filter(
      (message) =>
        (message.role === "user" || message.role === "assistant") &&
        (message.text.trim().length > 0 || (message.attachments?.length ?? 0) > 0),
    )
    .toSorted(compareMessages);
  const questionsBySideTurn = new Map<string, OrchestrationMessage>();
  for (const message of sorted) {
    if (message.role === "user" && message.sideTurnId !== undefined) {
      questionsBySideTurn.set(message.sideTurnId, message);
    }
  }
  const threadTitles = input.threadTitles ?? new Map<ThreadId, string>();
  // A reply shares its request's id but waits in the queue independently.
  const statusByMessage = new Map<string, OrchestrationAgentRequestStatus>();
  for (const request of input.openRequests ?? []) {
    statusByMessage.set(request.requestMessageId, request.status);
  }
  for (const queued of input.queuedFollowUps ?? []) {
    statusByMessage.set(queued.messageId, "queued");
  }
  const query = input.query?.trim().toLowerCase() ?? "";
  const visibleTextOf = (message: OrchestrationMessage) => {
    const trimmed = message.text.trim();
    return (message.attachments?.length ?? 0) > 0 && isAttachmentOnlyBootstrapPrompt(trimmed)
      ? ""
      : message.text;
  };
  if (input.messageId !== undefined) {
    const message = sorted.find((entry) => entry.id === input.messageId);
    if (!message) return { messages: [], before: null };
    const text = visibleTextOf(message);
    const start = boundary(text, input.offset ?? 0);
    if (start > text.length) return { messages: [], before: null };
    const end = boundary(text, Math.min(text.length, start + PAGE_CHAR_LIMIT));
    return {
      messages: [
        {
          ...labelMessage(
            message,
            input.entries,
            questionsBySideTurn,
            threadTitles,
            statusByMessage.get(message.id),
          ),
          text: text.slice(start, end),
          ...(end < text.length ? { clipped: true, nextOffset: end } : {}),
        },
      ],
      before: null,
    };
  }
  const labelled = sorted
    .filter((message) => input.before === undefined || sequenceOf(message) < input.before)
    .map((message) => ({
      message,
      visibleText: visibleTextOf(message).trim(),
      label: labelMessage(
        message,
        input.entries,
        questionsBySideTurn,
        threadTitles,
        statusByMessage.get(message.id),
      ),
    }))
    .filter(
      ({ visibleText, label }) =>
        query.length === 0 ||
        visibleText.toLowerCase().includes(query) ||
        label.author.toLowerCase().includes(query),
    );

  // Newest first until the page is full or its text budget is spent; the
  // newest message always fits, clipped if it must.
  const page: RoomHistoryEntry[] = [];
  let used = 0;
  for (let index = labelled.length - 1; index >= 0 && page.length < limit; index -= 1) {
    const { visibleText, label } = labelled[index]!;
    const clipped = excerpt(visibleText, query);
    if (page.length > 0 && used + clipped.text.length > PAGE_CHAR_LIMIT) {
      break;
    }
    used += clipped.text.length;
    page.unshift({ ...label, ...clipped });
  }
  const olderRemain = labelled.length > page.length;
  return {
    messages: page,
    before: olderRemain && page.length > 0 ? page[0]!.sequence : null,
  };
}
