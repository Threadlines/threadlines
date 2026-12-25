/**
 * Where the user puts threads in the sidebar: under one another, and in what
 * order (`thread.place`, `thread.child-order.set`). It moves rows and nothing
 * else: no agent starts, stops, or gains a say over a thread put under its
 * own. The rules are `@threadlines/shared/threadPlacement`.
 */
import type {
  OrchestrationCommand,
  OrchestrationEvent,
  OrchestrationReadModel,
  OrchestrationThread,
  ThreadId,
} from "@threadlines/contracts";
import { isAttachedChild } from "@threadlines/shared/childThreads";
import { placedUnderNow, threadPlacementRefusal } from "@threadlines/shared/threadPlacement";

import {
  archivedPlacesCleared,
  type ChildEventBase,
  type ChildThreadDecision,
  decideParentAttachmentSet,
  parentAwaitsChild,
  parentMessageQueuedIn,
  placedThreadsUnder,
} from "./childThreadDecisions.ts";
import { isProjectLeadThread } from "./commandInvariants.ts";

type PlannedEvent = Omit<OrchestrationEvent, "sequence">;
type CommandOf<Type extends OrchestrationCommand["type"]> = Extract<
  OrchestrationCommand,
  { readonly type: Type }
>;

const childOrderEvent = (
  baseFor: ChildEventBase,
  threadId: ThreadId,
  childOrder: ReadonlyArray<ThreadId>,
  at: string,
): PlannedEvent => ({
  ...baseFor(threadId),
  type: "thread.child-order-set",
  payload: { threadId, childOrder: [...new Set(childOrder)], at },
});

const placedEvent = (
  baseFor: ChildEventBase,
  threadId: ThreadId,
  underThreadId: ThreadId | null,
  at: string,
): PlannedEvent => ({
  ...baseFor(threadId),
  type: "thread.placed",
  payload: { threadId, underThreadId, at },
});

/**
 * Put a thread under another one, or take it out. One its parent's agent
 * started becomes its own thread on the way, but never while that agent
 * waits for its answer: a drag must not cost an agent the work it asked for.
 * "Make it its own thread" still does that when the user means it.
 */
export function decideThreadPlace(
  readModel: OrchestrationReadModel,
  thread: OrchestrationThread,
  command: CommandOf<"thread.place">,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  const at = command.createdAt;
  const findThread = (threadId: ThreadId) =>
    readModel.threads.find((candidate) => candidate.id === threadId) ?? null;
  const under = command.underThreadId === null ? null : findThread(command.underThreadId);
  const isGeneralChat = (candidate: OrchestrationThread | null) =>
    candidate !== null &&
    readModel.projects.find((project) => project.id === candidate.projectId)?.kind ===
      "general-chat";

  if (command.underThreadId !== null) {
    const refusal = threadPlacementRefusal({
      thread,
      under,
      isLead: isProjectLeadThread(readModel, thread),
      isGeneralChat: isGeneralChat(thread),
      isUnderGeneralChat: isGeneralChat(under),
      hasThreadsUnderIt: placedThreadsUnder(readModel, thread.id).length > 0,
      findThread,
    });
    if (refusal !== null) return { refusal };
  } else if (!isAttachedChild(thread) && (thread.placedUnderThreadId ?? null) === null) {
    return { refusal: "It is already its own thread." };
  }

  let leaves: ReadonlyArray<PlannedEvent> = [];
  if (isAttachedChild(thread)) {
    const starter = thread.parentThreadId === null ? null : findThread(thread.parentThreadId);
    if (starter !== null && starter.id === command.underThreadId) {
      return { refusal: "It is already under that thread." };
    }
    if (starter !== null && starter.deletedAt === null) {
      if (parentAwaitsChild(starter, thread)) {
        return {
          refusal: `'${starter.title}' is waiting on this thread. Try again once it answers.`,
        };
      }
      if (parentMessageQueuedIn(thread, starter)) {
        return {
          refusal: `'${starter.title}' still has a queued message in this thread. Remove it first.`,
        };
      }
    }
    // Mid-move, the thread and its family are the move's to settle.
    if ((thread.move ?? null) !== null || (thread.pendingMove ?? null) !== null) {
      return { refusal: "This thread is moving to another computer." };
    }
    const separation = decideParentAttachmentSet(
      readModel,
      thread,
      {
        type: "thread.parent-attachment.set",
        commandId: command.commandId,
        threadId: thread.id,
        attached: false,
        createdAt: at,
      },
      baseFor,
    );
    if ("refusal" in separation) return separation;
    leaves = separation;
  }

  return [
    ...leaves,
    // Its own place is under a thread that is gone or archived: with threads
    // under it, it can't go back there, so what is stored stays one level deep.
    ...(under !== null &&
    (under.placedUnderThreadId ?? null) !== null &&
    placedUnderNow(under, findThread) === null
      ? [placedEvent(baseFor, under.id, null, at)]
      : []),
    ...(under !== null ? archivedPlacesCleared(readModel, thread.id, baseFor, at) : []),
    // The order first, so the thread is never seen in another place on the way.
    ...(under !== null && command.childOrder !== undefined
      ? [childOrderEvent(baseFor, under.id, command.childOrder, at)]
      : []),
    placedEvent(baseFor, thread.id, command.underThreadId, at),
  ];
}

/** Reorder the threads under one: the ones its agent started and the ones put there alike. */
export function decideChildOrderSet(
  thread: OrchestrationThread,
  command: CommandOf<"thread.child-order.set">,
  baseFor: ChildEventBase,
): ChildThreadDecision {
  return [childOrderEvent(baseFor, thread.id, command.childOrder, command.createdAt)];
}
