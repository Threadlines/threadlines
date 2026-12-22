/**
 * Who wrote a message, as an agent reading a thread is told.
 *
 * A user-role message is not always the user's: in a room another agent can
 * write one (a request, a routed reply), with child threads another thread's
 * agent can (a parent's request into its child, a child's report into its
 * parent), and so can an agent running outside Threadlines (an outside
 * agent's start or send). An agent that took those for the user would obey
 * them as the user's instructions. `room_history` and `thread_read` both
 * label through this one function, and transcripts handed to an agent
 * (context seeds, a fork's context) through `transcriptAuthor`, so none of
 * them can call an agent's message the user's.
 */
import type { OrchestrationMessage, ThreadId, ThreadParticipantId } from "@threadlines/contracts";
import { isAgentOrigin } from "./roomAgentRequests.ts";

/**
 * `user`: the user wrote it, or an outside agent did (named in the author:
 * linked computers on older versions know no other word). `agent`: an agent
 * in the thread did, itself or on request. `thread_request` /
 * `thread_report`: another thread's agent did (a parent's request, a
 * child's report).
 */
export type MessageOrigin = "user" | "agent" | "thread_request" | "thread_report";

export interface MessageAuthorNames {
  /** An agent of the thread being read, by participant (null: its own agent). */
  readonly agentName: (participantId: ThreadParticipantId | null | undefined) => string;
  /** Another thread's title, when it is known. */
  readonly threadTitle: (threadId: ThreadId) => string | undefined;
}

const quotedThread = (names: MessageAuthorNames, threadId: ThreadId) => {
  const title = names.threadTitle(threadId);
  return title !== undefined ? `thread "${title}" (${threadId})` : `thread ${threadId}`;
};

/** How an outside agent is named in history: "Claude Code (outside agent)". */
export const outsideAgentAuthor = (agent: { readonly name: string }): string =>
  `${agent.name} (outside agent)`;

/**
 * The name a transcript handed to an agent gives a message instead of its
 * role's ("User"), or undefined to keep the role's. A user-role message some
 * agent wrote is never called the user's: an outside agent's carries its
 * name, another thread's agent's says so (a parent's request, a lead chat's
 * pass, a child's report), and so does one from another agent in the thread.
 * A transcript has no names to look up, so the last two are general.
 */
export function transcriptAuthor(
  message: Pick<OrchestrationMessage, "role" | "fromOutside" | "fromThread" | "fromAgent">,
): string | undefined {
  if (message.role !== "user") {
    return undefined;
  }
  if (message.fromOutside !== undefined) {
    return outsideAgentAuthor(message.fromOutside);
  }
  if (message.fromThread !== undefined) {
    return message.fromThread.kind === "request"
      ? "Agent in another thread (request)"
      : "Agent in another thread (report)";
  }
  return message.fromAgent !== undefined ? "Another agent in this thread" : undefined;
}

/**
 * Whether an agent was given this message, so history may include it: not
 * `notSent` (never reached the agent), and not still waiting in the thread's
 * queue (an agent's message is written into the chat when it is queued).
 * Every history handed to an agent filters through this (context seeds, a
 * fork's context, a room's catch-up note); explicit reads (`thread_read`,
 * `room_history`) keep the message and label it instead.
 */
export function reachedAgent(
  message: { readonly id: string; readonly notSent?: true | undefined },
  thread: {
    readonly queuedFollowUps?: ReadonlyArray<{ readonly messageId: string }> | undefined;
  },
): boolean {
  return (
    message.notSent !== true &&
    !(thread.queuedFollowUps ?? []).some((queued) => queued.messageId === message.id)
  );
}

/** The message's author line and origin. */
export function messageAuthor(
  message: Pick<
    OrchestrationMessage,
    "role" | "participantId" | "fromAgent" | "fromThread" | "fromOutside"
  >,
  names: MessageAuthorNames,
): { readonly author: string; readonly origin: MessageOrigin } {
  if (message.role !== "user") {
    return { author: names.agentName(message.participantId), origin: "agent" };
  }
  if (message.fromOutside !== undefined) {
    return { author: outsideAgentAuthor(message.fromOutside), origin: "user" };
  }
  if (message.fromThread !== undefined) {
    if (message.fromThread.peer === true && message.fromThread.environmentId !== undefined) {
      return {
        author: `Request from thread ${message.fromThread.threadId} on computer ${message.fromThread.environmentId}`,
        origin: "thread_request",
      };
    }
    return message.fromThread.kind === "request"
      ? {
          author: `Request from ${quotedThread(names, message.fromThread.threadId)}`,
          origin: "thread_request",
        }
      : {
          author: `Report from ${quotedThread(names, message.fromThread.threadId)}`,
          origin: "thread_report",
        };
  }
  if (isAgentOrigin(message)) {
    return { author: names.agentName(message.fromAgent?.participantId), origin: "agent" };
  }
  return { author: "User", origin: "user" };
}

/** The agent that wrote the message, as `messageAuthor` names it. Undefined: the user did. */
export function agentAuthor(
  message: Parameters<typeof messageAuthor>[0],
  names: MessageAuthorNames,
): string | undefined {
  return message.role === "user" && !isAgentOrigin(message)
    ? undefined
    : messageAuthor(message, names).author;
}
