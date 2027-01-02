import type { ProjectId } from "@threadlines/contracts";
import type { SidebarProjectSortOrder } from "@threadlines/contracts/settings";
import type { Thread } from "../types";

export type ThreadSortInput = Pick<Thread, "createdAt" | "updatedAt" | "scheduledAttention"> & {
  latestUserMessageAt?: string | null;
  messages?: Pick<Thread["messages"][number], "createdAt" | "role">[];
  pinnedAt?: string | null;
};

/** "starting" only while the agent's own program starts up. */
export type ThreadInFlightStatus = "working" | "starting";

export function toSortableTimestamp(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * A parent's children in family order: oldest first, then by id, never
 * re-sorted. The sidebar's families and the Move threads dialog both list
 * them this way.
 */
export function compareFamilyChildren(
  left: { readonly createdAt?: string | undefined; readonly id: string },
  right: { readonly createdAt?: string | undefined; readonly id: string },
): number {
  return (
    (toSortableTimestamp(left.createdAt) ?? 0) - (toSortableTimestamp(right.createdAt) ?? 0) ||
    left.id.localeCompare(right.id)
  );
}

/** A continued check keeps the user's last message, including the absence of one. */
export function threadUserMessageAt(thread: ThreadSortInput): string | null {
  return thread.scheduledAttention
    ? thread.scheduledAttention.previousUserMessageAt
    : (thread.latestUserMessageAt ?? null);
}

/** The same date drives a row's order, recency group and displayed age. */
export function threadRowActivityAt(thread: ThreadSortInput): string {
  return (
    threadUserMessageAt(thread) ??
    thread.scheduledAttention?.previousActivityAt ??
    thread.updatedAt ??
    thread.createdAt
  );
}

function getLatestUserMessageTimestamp(thread: ThreadSortInput): number {
  if (thread.scheduledAttention || thread.latestUserMessageAt) {
    return toSortableTimestamp(threadRowActivityAt(thread)) ?? Number.NEGATIVE_INFINITY;
  }

  let latestUserMessageTimestamp: number | null = null;

  for (const message of thread.messages ?? []) {
    if (message.role !== "user") continue;
    const messageTimestamp = toSortableTimestamp(message.createdAt);
    if (messageTimestamp === null) continue;
    latestUserMessageTimestamp =
      latestUserMessageTimestamp === null
        ? messageTimestamp
        : Math.max(latestUserMessageTimestamp, messageTimestamp);
  }

  if (latestUserMessageTimestamp !== null) {
    return latestUserMessageTimestamp;
  }

  return toSortableTimestamp(thread.updatedAt ?? thread.createdAt) ?? Number.NEGATIVE_INFINITY;
}

export function getThreadSortTimestamp(
  thread: ThreadSortInput,
  sortOrder: Exclude<SidebarProjectSortOrder, "manual">,
): number {
  if (sortOrder === "created_at") {
    return toSortableTimestamp(thread.createdAt) ?? Number.NEGATIVE_INFINITY;
  }
  return getLatestUserMessageTimestamp(thread);
}

function compareThreadsByTimestamp<T extends Pick<Thread, "id"> & ThreadSortInput>(
  left: T,
  right: T,
): number {
  const rightTimestamp = getLatestUserMessageTimestamp(right);
  const leftTimestamp = getLatestUserMessageTimestamp(left);
  const byTimestamp =
    rightTimestamp === leftTimestamp ? 0 : rightTimestamp > leftTimestamp ? 1 : -1;
  if (byTimestamp !== 0) return byTimestamp;
  return right.id.localeCompare(left.id);
}

export function sortThreads<T extends Pick<Thread, "id"> & ThreadSortInput>(
  threads: readonly T[],
): T[] {
  return threads.toSorted((left, right) => {
    const rightPinned = right.pinnedAt !== null && right.pinnedAt !== undefined;
    const leftPinned = left.pinnedAt !== null && left.pinnedAt !== undefined;
    if (rightPinned !== leftPinned) {
      return rightPinned ? 1 : -1;
    }

    return compareThreadsByTimestamp(left, right);
  });
}

/**
 * The thread's session is getting a turn going: the turn being prepared, or
 * the agent's program starting up first. Its latest turn can still be the
 * previous, finished one for a beat.
 */
export function isThreadSessionStarting(thread: Pick<Thread, "session">): boolean {
  return (
    thread.session?.status === "connecting" || thread.session?.orchestrationStatus === "starting"
  );
}

export function getThreadInFlightStatus(
  thread: Pick<Thread, "session">,
): ThreadInFlightStatus | null {
  if (thread.session?.status === "running" || thread.session?.orchestrationStatus === "running") {
    return "working";
  }

  // Every turn starts this way, an agent already up included; only one
  // whose program is starting (ThreadSession.launchingInstanceId) is
  // "starting".
  if (isThreadSessionStarting(thread)) {
    return thread.session?.launchingInstanceId !== undefined ? "starting" : "working";
  }

  return null;
}

export function selectActiveAndRecentThreads<
  T extends Pick<Thread, "id" | "archivedAt" | "session"> & ThreadSortInput,
>(threads: readonly T[], limit: number): T[] {
  if (limit <= 0) return [];

  const byRecency = threads
    .filter((thread) => thread.archivedAt === null)
    .toSorted(compareThreadsByTimestamp);
  const activeThreads = byRecency.filter((thread) => getThreadInFlightStatus(thread) !== null);
  const recentThreads = byRecency.filter((thread) => getThreadInFlightStatus(thread) === null);
  const remainingRecentThreadCount = Math.max(0, limit - activeThreads.length);

  return [...activeThreads, ...recentThreads.slice(0, remainingRecentThreadCount)];
}

export function getLatestThreadForProject<
  T extends Pick<Thread, "id" | "projectId" | "archivedAt"> & ThreadSortInput,
>(threads: readonly T[], projectId: ProjectId): T | null {
  return (
    sortThreads(
      threads.filter((thread) => thread.projectId === projectId && thread.archivedAt === null),
    )[0] ?? null
  );
}
