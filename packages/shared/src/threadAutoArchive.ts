import { waitsForUsage, type UsageWaitFields } from "./usageLimits.ts";
import { runtimeCheckBackOwed, type OwedCheckBackFields } from "./checkBacks.ts";

export const AUTO_ARCHIVE_SUGGESTED_INACTIVE_DAYS = 30 as const;
/**
 * Attached child threads that have been wrapped up (`doneOverride.state === "done"`)
 * and have no live work or pending parent requests are archived sooner.
 */
export const WRAPPED_CHILD_AUTO_ARCHIVE_DAYS = 1 as const;

const DAY_MS = 24 * 60 * 60 * 1_000;

export interface AutoArchiveThreadFields {
  readonly id?: string | undefined;
  readonly environmentId?: string | undefined;
  readonly createdAt: string;
  readonly updatedAt?: string | undefined;
  readonly latestUserMessageAt: string | null;
  readonly archivedAt: string | null;
  readonly pinnedAt: string | null;
  /** It is its project's lead chat: kept like a
   *  pinned thread, since archiving it would end its role. */
  readonly lead?: boolean | undefined;
  readonly parentThreadId?: string | null | undefined;
  readonly attachedToParent?: boolean | undefined;
  readonly doneOverride?: { readonly state: string; readonly at: string } | null | undefined;
  readonly handedBackTurnId?: string | null | undefined;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly hasActionableProposedPlan: boolean;
  readonly pendingSettingsChange?: boolean | undefined;
  readonly pendingSecretRequest?: boolean | undefined;
  readonly pendingScheduleApproval?: boolean | undefined;
  readonly latestTurn: {
    readonly state: string;
    readonly turnId?: string | undefined;
    readonly requestedAt?: string | undefined;
    readonly startedAt?: string | null | undefined;
    readonly completedAt?: string | null | undefined;
  } | null;
  /** Child threads: answers this thread's threads still owe it. */
  readonly awaitedChildThreadCount?: number | undefined;
  /** Child threads: threads its agent asked to start wait for the user. */
  readonly pendingChildApproval?: boolean | undefined;
  /** Local child starts still being set up by this parent. */
  readonly localChildStarts?: ReadonlyArray<{ readonly childThreadId: string }> | undefined;
  /** Room side answers still running on this thread. */
  readonly sideTurns?: ReadonlyArray<unknown> | undefined;
  readonly sideTurn?: unknown;
  /** Follow-up messages queued behind a turn. */
  readonly queuedFollowUps?: ReadonlyArray<unknown> | undefined;
  readonly queuedFollowUpCount?: number | undefined;
  /** Live or queued move to a linked computer. */
  readonly move?: { readonly movedAway?: unknown } | null | undefined;
  readonly pendingMove?: unknown;
  readonly moveStatus?: string | undefined;
  /** Times its agents set to come back (runtimeCheckBackOwed). */
  readonly checkBacks?: ReadonlyArray<OwedCheckBackFields> | undefined;
  /** A live or reset-waiting goal still has work to do. */
  readonly goal?: { readonly status: string } | null | undefined;
  readonly goalStatus?: string | null | undefined;
  readonly session:
    | (UsageWaitFields & {
        readonly status: string;
        readonly orchestrationStatus?: string | undefined;
        readonly activeTurnId?: unknown;
        readonly pendingBackgroundTaskCount?: number | undefined;
        /** What a room's other agents left running, which archiving stops too. */
        readonly otherAgentsLeftRunningTasks?: ReadonlyArray<unknown> | undefined;
      })
    | null;
}

export function getAutoArchiveThreadInactiveSince(thread: AutoArchiveThreadFields): string {
  return thread.updatedAt ?? thread.latestUserMessageAt ?? thread.createdAt;
}

function threadScopedKey(environmentId: string | undefined, threadId: string): string {
  return environmentId !== undefined ? `${environmentId}:${threadId}` : threadId;
}

function hasActiveSideTurn(thread: AutoArchiveThreadFields): boolean {
  if (thread.sideTurns !== undefined) {
    return thread.sideTurns.length > 0;
  }
  return thread.sideTurn != null;
}

function isHandedBackLatestTurn(thread: AutoArchiveThreadFields): boolean {
  return (
    thread.handedBackTurnId != null &&
    thread.latestTurn != null &&
    thread.latestTurn.state !== "running" &&
    thread.latestTurn.turnId === thread.handedBackTurnId
  );
}

function getWrappedChildDoneAtMs(thread: AutoArchiveThreadFields): number | null {
  if (
    thread.parentThreadId == null ||
    thread.attachedToParent !== true ||
    thread.doneOverride?.state !== "done"
  ) {
    return null;
  }
  const doneAtMs = Date.parse(thread.doneOverride.at);
  if (!Number.isFinite(doneAtMs)) {
    return null;
  }
  for (const activityTimestamp of [
    getAutoArchiveThreadInactiveSince(thread),
    thread.latestUserMessageAt,
    thread.latestTurn?.requestedAt,
    thread.latestTurn?.startedAt,
    thread.latestTurn?.completedAt,
  ]) {
    if (activityTimestamp == null) {
      continue;
    }
    const parsed = Date.parse(activityTimestamp);
    if (Number.isFinite(parsed) && parsed > doneAtMs) {
      return null;
    }
  }
  return doneAtMs;
}

export function isAutoArchiveProtectedThread(
  thread: AutoArchiveThreadFields,
  nowMs: number = Date.now(),
): boolean {
  if (thread.archivedAt !== null || thread.pinnedAt !== null || thread.lead === true) {
    return true;
  }

  if (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.hasActionableProposedPlan ||
    thread.pendingSettingsChange === true ||
    thread.pendingSecretRequest === true ||
    thread.pendingScheduleApproval === true
  ) {
    return true;
  }

  // Its threads are still working for it: archiving would cancel their answers.
  if ((thread.awaitedChildThreadCount ?? 0) > 0 || thread.pendingChildApproval === true) {
    return true;
  }

  if (
    thread.latestTurn?.state === "running" ||
    hasActiveSideTurn(thread) ||
    (thread.queuedFollowUps?.length ?? 0) > 0 ||
    (thread.queuedFollowUpCount ?? 0) > 0
  ) {
    return true;
  }

  if (
    (thread.move != null && thread.move.movedAway === undefined) ||
    thread.pendingMove != null ||
    (thread.moveStatus != null && thread.moveStatus !== "moved")
  ) {
    return true;
  }

  const goalStatus = thread.goal?.status ?? thread.goalStatus ?? null;
  if (goalStatus === "active" || goalStatus === "usageLimited") {
    return true;
  }

  // Its agent will come back in a runtime archiving would stop. A stale
  // entry (its runtime ended unreported) runs out with its time.
  const idleDurationMs = nowMs - Date.parse(getAutoArchiveThreadInactiveSince(thread));
  if (
    (thread.checkBacks ?? []).some((checkBack) =>
      runtimeCheckBackOwed(checkBack, nowMs, idleDurationMs),
    )
  ) {
    return true;
  }

  const session = thread.session;
  if (!session) {
    return false;
  }

  return (
    session.status === "running" ||
    session.orchestrationStatus === "running" ||
    session.activeTurnId != null ||
    (session.pendingBackgroundTaskCount ?? 0) > 0 ||
    (session.otherAgentsLeftRunningTasks ?? []).length > 0 ||
    // It may still switch accounts or resume after a reset.
    waitsForUsage(session)
  );
}

export function selectAutoArchiveCandidates<T extends AutoArchiveThreadFields>(input: {
  readonly threads: readonly T[];
  readonly inactiveDays: number;
  readonly wrappedChildInactiveDays?: number | undefined;
  readonly nowMs?: number | undefined;
  readonly isExcluded?: ((thread: T) => boolean) | undefined;
}): ReadonlyArray<T & { readonly inactiveSince: string }> {
  if (input.inactiveDays === 0) {
    return [];
  }

  const nowMs = input.nowMs ?? Date.now();
  const cutoffMs = nowMs - input.inactiveDays * DAY_MS;
  const effectiveWrappedChildDays = Math.min(
    input.inactiveDays,
    Math.max(0, input.wrappedChildInactiveDays ?? WRAPPED_CHILD_AUTO_ARCHIVE_DAYS),
  );
  const wrappedChildCutoffMs = nowMs - effectiveWrappedChildDays * DAY_MS;

  const pendingLocalChildStartKeys = new Set<string>();
  const awaitedChildParentKeys = new Set<string>();
  for (const thread of input.threads) {
    if (thread.archivedAt !== null) {
      continue;
    }
    if (thread.id !== undefined && (thread.awaitedChildThreadCount ?? 0) > 0) {
      awaitedChildParentKeys.add(threadScopedKey(thread.environmentId, thread.id));
    }
    for (const start of thread.localChildStarts ?? []) {
      pendingLocalChildStartKeys.add(threadScopedKey(thread.environmentId, start.childThreadId));
    }
  }

  return input.threads
    .flatMap((thread): Array<T & { readonly inactiveSince: string }> => {
      if (input.isExcluded?.(thread) === true || isAutoArchiveProtectedThread(thread, nowMs)) {
        return [];
      }
      if (
        thread.id !== undefined &&
        pendingLocalChildStartKeys.has(threadScopedKey(thread.environmentId, thread.id))
      ) {
        return [];
      }

      const inactiveSince = getAutoArchiveThreadInactiveSince(thread);
      const inactiveSinceMs = Date.parse(inactiveSince);
      if (!Number.isFinite(inactiveSinceMs)) {
        return [];
      }

      if (inactiveSinceMs <= cutoffMs) {
        return [{ ...thread, inactiveSince }];
      }

      const doneAtMs = getWrappedChildDoneAtMs(thread);
      if (doneAtMs === null) {
        return [];
      }
      const parentAwaitingUnsettled =
        thread.parentThreadId != null &&
        awaitedChildParentKeys.has(threadScopedKey(thread.environmentId, thread.parentThreadId)) &&
        !isHandedBackLatestTurn(thread);
      if (parentAwaitingUnsettled) {
        return [];
      }
      if (Math.max(inactiveSinceMs, doneAtMs) > wrappedChildCutoffMs) {
        return [];
      }

      return [{ ...thread, inactiveSince }];
    })
    .toSorted((left, right) => left.inactiveSince.localeCompare(right.inactiveSince));
}
