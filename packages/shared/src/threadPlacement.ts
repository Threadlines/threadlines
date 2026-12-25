/**
 * Threads the user puts under one another in the sidebar, and the order of the
 * threads under one. It is only where rows sit: the thread above gets no say
 * over the ones put there (that is `attachedToParent`, childThreads.ts). The
 * decider enforces these rules, and the client reads the same ones to say why
 * a drop or a menu item isn't possible.
 */
import type { ThreadId } from "@threadlines/contracts";

import { isAttachedChild } from "./childThreads.ts";

/** What the rules read from a thread. */
export interface PlacementThread {
  readonly id: ThreadId;
  readonly parentThreadId: ThreadId | null;
  readonly attachedToParent: boolean;
  readonly placedUnderThreadId?: ThreadId | null | undefined;
  readonly archivedAt: string | null;
  readonly deletedAt?: string | null | undefined;
  readonly remoteOrigin?: unknown;
}

const isPresent = (thread: PlacementThread | null | undefined): thread is PlacementThread =>
  thread !== null &&
  thread !== undefined &&
  (thread.deletedAt ?? null) === null &&
  thread.archivedAt === null;

/** A thread another thread's agent started, here or on another computer, and still answers to. */
const belongsToStarter = (thread: PlacementThread) =>
  isAttachedChild(thread) || (thread.remoteOrigin ?? null) !== null;

/**
 * The thread this one sits under because the user put it there, or null. The
 * placement counts only while that thread is around: archive it and this one
 * stands on its own, bring it back and it sits there again.
 */
export function placedUnderNow(
  thread: PlacementThread,
  findThread: (threadId: ThreadId) => PlacementThread | null | undefined,
): ThreadId | null {
  const under = thread.placedUnderThreadId ?? null;
  if (under === null || under === thread.id || belongsToStarter(thread)) return null;
  return isPresent(findThread(under)) ? under : null;
}

/** Why a thread stays where it is: words for the user. */
export const PLACEMENT_REFUSALS = {
  gone: "That thread is gone.",
  archived: "This thread is archived. Unarchive it first.",
  underArchived: "That thread is archived.",
  itself: "A thread can't go under itself.",
  nested: "That thread is already under another one.",
  hasThreads: "Take out the threads you put under it first.",
  lead: "A project's lead chat stays at the top of the list.",
  generalChat: "General chats can't go under a thread, or have threads under them.",
  startedElsewhere: "A thread on another computer started this one.",
  otherComputer: "Both threads have to be on the same computer.",
} as const;

/**
 * Why the user can't put `thread` under any other, or null. It may not have
 * threads put under it itself: they go one level deep. Threads its own agent
 * started are no obstacle; they come along.
 */
export function threadPlaceableRefusal(input: {
  readonly thread: PlacementThread;
  /** It is its project's lead chat. */
  readonly isLead: boolean;
  readonly isGeneralChat: boolean;
  /** Threads, not archived, that the user put under it. */
  readonly hasThreadsUnderIt: boolean;
}): string | null {
  if (!isPresent(input.thread)) return PLACEMENT_REFUSALS.archived;
  if (input.isGeneralChat) return PLACEMENT_REFUSALS.generalChat;
  if (input.isLead) return PLACEMENT_REFUSALS.lead;
  if ((input.thread.remoteOrigin ?? null) !== null) return PLACEMENT_REFUSALS.startedElsewhere;
  return input.hasThreadsUnderIt ? PLACEMENT_REFUSALS.hasThreads : null;
}

/**
 * Why the user can't put `thread` under `under`, or null: what
 * {@link threadPlaceableRefusal} says of the thread, and the one above may not
 * sit under another itself.
 */
export function threadPlacementRefusal(
  input: Parameters<typeof threadPlaceableRefusal>[0] & {
    readonly under: PlacementThread | null | undefined;
    readonly isUnderGeneralChat: boolean;
    readonly findThread: (threadId: ThreadId) => PlacementThread | null | undefined;
  },
): string | null {
  const { thread, under } = input;
  if (under === null || under === undefined || (under.deletedAt ?? null) !== null) {
    return PLACEMENT_REFUSALS.gone;
  }
  if (under.id === thread.id) return PLACEMENT_REFUSALS.itself;
  if (under.archivedAt !== null) return PLACEMENT_REFUSALS.underArchived;
  if (input.isUnderGeneralChat) return PLACEMENT_REFUSALS.generalChat;
  const refusal = threadPlaceableRefusal(input);
  if (refusal !== null) return refusal;
  if (belongsToStarter(under) || placedUnderNow(under, input.findThread) !== null) {
    return PLACEMENT_REFUSALS.nested;
  }
  return null;
}

/**
 * The threads under one, in the order the user gave them: the ones the order
 * names first, then the rest as `compareRest` has them (oldest first). An id
 * the order names that isn't here is skipped.
 */
export function sortByChildOrder<T>(
  children: readonly T[],
  order: readonly ThreadId[] | null | undefined,
  idOf: (child: T) => ThreadId,
  compareRest: (left: T, right: T) => number,
): T[] {
  if (order === null || order === undefined || order.length === 0) {
    return children.toSorted(compareRest);
  }
  const placeById = new Map(order.map((id, index) => [id, index] as const));
  const placeOf = (child: T) => placeById.get(idOf(child)) ?? Number.POSITIVE_INFINITY;
  return children.toSorted((left, right) => {
    const leftPlace = placeOf(left);
    const rightPlace = placeOf(right);
    return leftPlace === rightPlace ? compareRest(left, right) : leftPlace - rightPlace;
  });
}
