import { runtimeCheckBackOwed, type OwedCheckBackFields } from "./checkBacks.ts";

export const AUTO_ARCHIVE_SUGGESTED_INACTIVE_DAYS = 30 as const;

export interface AutoArchiveThreadFields {
  readonly createdAt: string;
  readonly updatedAt?: string | undefined;
  readonly latestUserMessageAt: string | null;
  readonly archivedAt: string | null;
  readonly pinnedAt: string | null;
  /** It is its project's lead chat (docs/design/lead-chat.md): kept like a
   *  pinned thread, since archiving it would end its role. */
  readonly lead?: boolean | undefined;
  readonly hasPendingApprovals: boolean;
  readonly hasPendingUserInput: boolean;
  readonly hasActionableProposedPlan: boolean;
  readonly latestTurn: { readonly state: string } | null;
  /** Child threads: answers this thread's threads still owe it. */
  readonly awaitedChildThreadCount?: number | undefined;
  /** Child threads: threads its agent asked to start wait for the user. */
  readonly pendingChildApproval?: boolean | undefined;
  /** Times its agents set to come back (runtimeCheckBackOwed). */
  readonly checkBacks?: ReadonlyArray<OwedCheckBackFields> | undefined;
  /** A live or reset-waiting goal still has work to do. */
  readonly goal?: { readonly status: string } | null | undefined;
  readonly session: {
    readonly status: string;
    readonly orchestrationStatus?: string | undefined;
    readonly activeTurnId?: unknown;
    readonly pendingBackgroundTaskCount?: number | undefined;
    /** Set while it waits to continue after a usage limit resets. */
    readonly continueAtReset?: unknown;
  } | null;
}

export function getAutoArchiveThreadInactiveSince(thread: AutoArchiveThreadFields): string {
  return thread.updatedAt ?? thread.latestUserMessageAt ?? thread.createdAt;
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
    thread.hasActionableProposedPlan
  ) {
    return true;
  }

  // Its threads are still working for it: archiving would cancel their answers.
  if ((thread.awaitedChildThreadCount ?? 0) > 0 || thread.pendingChildApproval === true) {
    return true;
  }

  if (thread.latestTurn?.state === "running") {
    return true;
  }

  if (thread.goal?.status === "active" || thread.goal?.status === "usageLimited") {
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
    // It continues by itself once its usage limit resets.
    session.continueAtReset != null
  );
}

export function selectAutoArchiveCandidates<T extends AutoArchiveThreadFields>(input: {
  readonly threads: readonly T[];
  readonly inactiveDays: number;
  readonly nowMs?: number | undefined;
  readonly isExcluded?: ((thread: T) => boolean) | undefined;
}): ReadonlyArray<T & { readonly inactiveSince: string }> {
  if (input.inactiveDays === 0) {
    return [];
  }

  const nowMs = input.nowMs ?? Date.now();
  const cutoffMs = nowMs - input.inactiveDays * 24 * 60 * 60 * 1_000;
  return input.threads
    .flatMap((thread): Array<T & { readonly inactiveSince: string }> => {
      if (input.isExcluded?.(thread) === true || isAutoArchiveProtectedThread(thread, nowMs)) {
        return [];
      }

      const inactiveSince = getAutoArchiveThreadInactiveSince(thread);
      const inactiveSinceMs = Date.parse(inactiveSince);
      if (!Number.isFinite(inactiveSinceMs) || inactiveSinceMs > cutoffMs) {
        return [];
      }

      return [{ ...thread, inactiveSince }];
    })
    .toSorted((left, right) => left.inactiveSince.localeCompare(right.inactiveSince));
}
