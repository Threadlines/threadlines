import type { AutoCleanupUnusedWorktreesDays, VcsWorktreeStatus } from "@threadlines/contracts";

import { isWorkspacePathAtOrInside } from "./worktreeUsage.ts";

export const AUTO_CLEANUP_SUGGESTED_INACTIVE_DAYS = 7 as const;

const DAY_MS = 24 * 60 * 60 * 1_000;

export type WorktreeAutoCleanupSkipReason =
  | "root"
  | "unmanaged"
  | "locked"
  | "missing"
  | "prunable"
  | "in-use"
  | "detached"
  | "dirty"
  | "dirty-unknown"
  | "ignored-files"
  | "unshipped"
  | "activity-unknown"
  | "too-recent";

export type WorktreeAutoCleanupDecision =
  | {
      readonly eligible: true;
      readonly refName: string;
      readonly lastActivityAt: string;
      readonly willDeleteBranch: boolean;
    }
  | {
      readonly eligible: false;
      readonly reason: WorktreeAutoCleanupSkipReason;
    };

export function resolveWorktreeAutoCleanupPreviewDays(
  days: AutoCleanupUnusedWorktreesDays,
): Exclude<AutoCleanupUnusedWorktreesDays, 0> {
  return days === 0 ? AUTO_CLEANUP_SUGGESTED_INACTIVE_DAYS : days;
}

export function formatWorktreeAutoCleanupDaysLabel(days: AutoCleanupUnusedWorktreesDays): string {
  if (days === 0) {
    return "Off";
  }
  return days === 1 ? "After 1 day" : `After ${days} days`;
}

export function formatWorktreeAutoCleanupSummaryPhrase(days: number): string {
  return days === 1 ? "1 day" : `${days} days`;
}

export function isWorktreeAutoCleanupBranchShipped(
  worktree: Pick<VcsWorktreeStatus, "unrelatedHistory" | "unmergedCommitCount" | "mergedByContent">,
): boolean {
  return (
    !worktree.unrelatedHistory &&
    worktree.unmergedCommitCount !== null &&
    (worktree.unmergedCommitCount === 0 || worktree.mergedByContent)
  );
}

export function canAutoCleanupDeleteWorktreeBranch(input: {
  readonly refName: string | null;
  readonly baseBranchName: string | null;
  readonly defaultBranchName: string | null;
  readonly unrelatedHistory: boolean;
  readonly unmergedCommitCount: number | null;
  readonly mergedByContent: boolean;
}): boolean {
  if (input.refName === null || !isWorktreeAutoCleanupBranchShipped(input)) {
    return false;
  }
  const base = input.baseBranchName ?? input.defaultBranchName;
  if (base === null || input.refName === base) {
    return false;
  }
  return input.defaultBranchName === null || input.refName !== input.defaultBranchName;
}

/**
 * Computes the latest known activity timestamp in epoch milliseconds from the
 * candidate's timestamps (creation marker, commit time, folder/admin mtimes).
 * Returns null if none of the provided timestamps are valid, which forces
 * fail-closed skipping.
 */
export function resolveWorktreeLatestActivityMs(
  timestamps: ReadonlyArray<string | number | null | undefined>,
): number | null {
  let latest: number | null = null;
  for (const value of timestamps) {
    if (value === null || value === undefined) {
      continue;
    }
    const parsed = typeof value === "number" ? value : Date.parse(value);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      continue;
    }
    if (latest === null || parsed > latest) {
      latest = parsed;
    }
  }
  return latest;
}

export function hasBlockingOwnerInsideWorktree(
  worktreeRealPath: string,
  ownerRealPaths: ReadonlyArray<string>,
): boolean {
  return ownerRealPaths.some((owner) => isWorkspacePathAtOrInside(owner, worktreeRealPath));
}

/**
 * Pure fail-closed eligibility decision for opt-in automatic cleanup of safe
 * unused worktrees.
 *
 * Only removes existing, live-verified, Threadlines-managed, unlocked,
 * unreferenced worktrees on a named shipped branch with no uncommitted changes,
 * no ignored files the caller didn't allow, and no activity within
 * `olderThanDays`. Missing and prunable registrations are intentionally left
 * for manual cleanup.
 */
export function evaluateWorktreeAutoCleanupCandidate(input: {
  readonly worktree: VcsWorktreeStatus;
  readonly worktreeRealPath: string;
  readonly blockingOwnerRealPaths: ReadonlyArray<string>;
  readonly defaultBranchName: string | null;
  /**
   * True only when a strict check proved zero modified, untracked, submodule, or
   * ignored files. With "Clear packages and build files" on, ignored packages,
   * build output and tool caches pass too.
   */
  readonly cleanIncludingIgnored: boolean;
  /**
   * Latest activity timestamps read from the filesystem (folder & admin/VCS
   * metadata). Pass `null` when any required filesystem stat failed so the
   * evaluator fails closed with `"activity-unknown"`.
   */
  readonly activityTimestamps: ReadonlyArray<string | number | null | undefined> | null;
  readonly olderThanDays: number;
  readonly deleteBranch: boolean;
  readonly nowMs: number;
}): WorktreeAutoCleanupDecision {
  const { worktree } = input;
  if (worktree.isRoot) {
    return { eligible: false, reason: "root" };
  }
  if (!worktree.managed) {
    return { eligible: false, reason: "unmanaged" };
  }
  if (worktree.lockReason !== null) {
    return { eligible: false, reason: "locked" };
  }
  if (worktree.missing) {
    return { eligible: false, reason: "missing" };
  }
  if (worktree.prunable) {
    return { eligible: false, reason: "prunable" };
  }
  if (hasBlockingOwnerInsideWorktree(input.worktreeRealPath, input.blockingOwnerRealPaths)) {
    return { eligible: false, reason: "in-use" };
  }
  if (worktree.refName === null) {
    return { eligible: false, reason: "detached" };
  }
  if (worktree.dirtyUnknown) {
    return { eligible: false, reason: "dirty-unknown" };
  }
  if (worktree.dirty) {
    return { eligible: false, reason: "dirty" };
  }
  if (!input.cleanIncludingIgnored) {
    return { eligible: false, reason: "ignored-files" };
  }
  if (!isWorktreeAutoCleanupBranchShipped(worktree)) {
    return { eligible: false, reason: "unshipped" };
  }

  if (worktree.lastCommitAt === null || input.activityTimestamps === null) {
    return { eligible: false, reason: "activity-unknown" };
  }
  const latestActivityMs = resolveWorktreeLatestActivityMs([
    worktree.createdAt,
    worktree.lastCommitAt,
    ...input.activityTimestamps,
  ]);
  if (latestActivityMs === null) {
    return { eligible: false, reason: "activity-unknown" };
  }
  const thresholdMs = Math.max(1, input.olderThanDays) * DAY_MS;
  if (input.nowMs - latestActivityMs < thresholdMs) {
    return { eligible: false, reason: "too-recent" };
  }

  const willDeleteBranch =
    input.deleteBranch &&
    canAutoCleanupDeleteWorktreeBranch({
      refName: worktree.refName,
      baseBranchName: worktree.baseBranchName,
      defaultBranchName: input.defaultBranchName,
      unrelatedHistory: worktree.unrelatedHistory,
      unmergedCommitCount: worktree.unmergedCommitCount,
      mergedByContent: worktree.mergedByContent,
    });

  return {
    eligible: true,
    refName: worktree.refName,
    lastActivityAt: new Date(latestActivityMs).toISOString(),
    willDeleteBranch,
  };
}
