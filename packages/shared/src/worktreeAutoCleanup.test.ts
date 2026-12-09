import type { VcsWorktreeStatus } from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  evaluateWorktreeAutoCleanupCandidate,
  formatWorktreeAutoCleanupDaysLabel,
  resolveWorktreeAutoCleanupPreviewDays,
} from "./worktreeAutoCleanup.ts";

const NOW_MS = Date.parse("2026-12-09T12:00:00.000Z");
const TEN_DAYS_AGO = "2026-11-29T12:00:00.000Z";
const ONE_HOUR_AGO = "2026-12-09T11:00:00.000Z";

function makeWorktree(overrides: Partial<VcsWorktreeStatus> = {}): VcsWorktreeStatus {
  return {
    path: "/Users/will/.threadlines/worktrees/app/feature-1",
    refName: "feat/old-shipped",
    isRoot: false,
    dirty: false,
    dirtyUnknown: false,
    unmergedCommitCount: 0,
    unrelatedHistory: false,
    mergedByContent: false,
    missing: false,
    lockReason: null,
    managed: true,
    changedFileCount: 0,
    lastCommitAt: TEN_DAYS_AGO,
    baseBranchName: "main",
    prunable: false,
    createdAt: TEN_DAYS_AGO,
    ...overrides,
  };
}

describe("worktreeAutoCleanup", () => {
  it("resolves preview days and formats labels", () => {
    expect(resolveWorktreeAutoCleanupPreviewDays(0)).toBe(7);
    expect(resolveWorktreeAutoCleanupPreviewDays(14)).toBe(14);
    expect(formatWorktreeAutoCleanupDaysLabel(0)).toBe("Off");
    expect(formatWorktreeAutoCleanupDaysLabel(1)).toBe("After 1 day");
    expect(formatWorktreeAutoCleanupDaysLabel(7)).toBe("After 7 days");
  });

  it("marks a clean, shipped, managed, inactive worktree as eligible", () => {
    const decision = evaluateWorktreeAutoCleanupCandidate({
      worktree: makeWorktree(),
      worktreeRealPath: "/Users/will/.threadlines/worktrees/app/feature-1",
      blockingOwnerRealPaths: ["/Users/will/code/app"],
      defaultBranchName: "main",
      cleanIncludingIgnored: true,
      activityTimestamps: [TEN_DAYS_AGO],
      olderThanDays: 7,
      deleteBranch: true,
      nowMs: NOW_MS,
    });
    expect(decision).toEqual({
      eligible: true,
      refName: "feat/old-shipped",
      lastActivityAt: TEN_DAYS_AGO,
      willDeleteBranch: true,
    });
  });

  it("never marks default branch for deletion even when deleteBranch is true", () => {
    const decision = evaluateWorktreeAutoCleanupCandidate({
      worktree: makeWorktree({ refName: "main", baseBranchName: "main" }),
      worktreeRealPath: "/Users/will/.threadlines/worktrees/app/feature-1",
      blockingOwnerRealPaths: [],
      defaultBranchName: "main",
      cleanIncludingIgnored: true,
      activityTimestamps: [TEN_DAYS_AGO],
      olderThanDays: 7,
      deleteBranch: true,
      nowMs: NOW_MS,
    });
    expect(decision).toEqual({
      eligible: true,
      refName: "main",
      lastActivityAt: TEN_DAYS_AGO,
      willDeleteBranch: false,
    });
  });

  it("supports squash-merged branches via mergedByContent", () => {
    const decision = evaluateWorktreeAutoCleanupCandidate({
      worktree: makeWorktree({ unmergedCommitCount: 3, mergedByContent: true }),
      worktreeRealPath: "/Users/will/.threadlines/worktrees/app/feature-1",
      blockingOwnerRealPaths: [],
      defaultBranchName: "main",
      cleanIncludingIgnored: true,
      activityTimestamps: [TEN_DAYS_AGO],
      olderThanDays: 7,
      deleteBranch: false,
      nowMs: NOW_MS,
    });
    expect(decision).toEqual({
      eligible: true,
      refName: "feat/old-shipped",
      lastActivityAt: TEN_DAYS_AGO,
      willDeleteBranch: false,
    });
  });

  it("rejects unmanaged, locked, missing, prunable, detached, dirty, ignored-files, and unshipped worktrees", () => {
    const cases: ReadonlyArray<
      readonly [string, Partial<Parameters<typeof evaluateWorktreeAutoCleanupCandidate>[0]>, string]
    > = [
      ["root", { worktree: makeWorktree({ isRoot: true }) }, "root"],
      ["unmanaged", { worktree: makeWorktree({ managed: false }) }, "unmanaged"],
      ["locked", { worktree: makeWorktree({ lockReason: "threadlines-standby:1" }) }, "locked"],
      ["missing", { worktree: makeWorktree({ missing: true }) }, "missing"],
      ["prunable", { worktree: makeWorktree({ prunable: true }) }, "prunable"],
      ["detached", { worktree: makeWorktree({ refName: null }) }, "detached"],
      ["dirty", { worktree: makeWorktree({ dirty: true }) }, "dirty"],
      ["dirtyUnknown", { worktree: makeWorktree({ dirtyUnknown: true }) }, "dirty-unknown"],
      ["ignored files", { cleanIncludingIgnored: false }, "ignored-files"],
      ["unshipped", { worktree: makeWorktree({ unmergedCommitCount: 2 }) }, "unshipped"],
      ["unknown unmerged", { worktree: makeWorktree({ unmergedCommitCount: null }) }, "unshipped"],
      [
        "unrelated history",
        { worktree: makeWorktree({ unmergedCommitCount: 0, unrelatedHistory: true }) },
        "unshipped",
      ],
    ];

    for (const [, overrides, expectedReason] of cases) {
      const decision = evaluateWorktreeAutoCleanupCandidate({
        worktree: makeWorktree(),
        worktreeRealPath: "/Users/will/.threadlines/worktrees/app/feature-1",
        blockingOwnerRealPaths: [],
        defaultBranchName: "main",
        cleanIncludingIgnored: true,
        activityTimestamps: [TEN_DAYS_AGO],
        olderThanDays: 7,
        deleteBranch: false,
        nowMs: NOW_MS,
        ...overrides,
      });
      expect(decision).toEqual({ eligible: false, reason: expectedReason });
    }
  });

  it("blocks nested owners inside the worktree while ignoring unrelated siblings", () => {
    const blocked = evaluateWorktreeAutoCleanupCandidate({
      worktree: makeWorktree(),
      worktreeRealPath: "/Users/will/.threadlines/worktrees/app/feature-1",
      blockingOwnerRealPaths: ["/Users/will/.threadlines/worktrees/app/feature-1/packages/web"],
      defaultBranchName: "main",
      cleanIncludingIgnored: true,
      activityTimestamps: [TEN_DAYS_AGO],
      olderThanDays: 7,
      deleteBranch: false,
      nowMs: NOW_MS,
    });
    expect(blocked).toEqual({ eligible: false, reason: "in-use" });

    const allowed = evaluateWorktreeAutoCleanupCandidate({
      worktree: makeWorktree(),
      worktreeRealPath: "/Users/will/.threadlines/worktrees/app/feature-1",
      blockingOwnerRealPaths: ["/Users/will/.threadlines/worktrees/app/feature-10"],
      defaultBranchName: "main",
      cleanIncludingIgnored: true,
      activityTimestamps: [TEN_DAYS_AGO],
      olderThanDays: 7,
      deleteBranch: false,
      nowMs: NOW_MS,
    });
    expect(allowed.eligible).toBe(true);
  });

  it("uses the newest activity timestamp and fails closed when no timestamp exists", () => {
    const freshWorktreeFromOldCommit = evaluateWorktreeAutoCleanupCandidate({
      worktree: makeWorktree({ createdAt: ONE_HOUR_AGO, lastCommitAt: TEN_DAYS_AGO }),
      worktreeRealPath: "/Users/will/.threadlines/worktrees/app/feature-1",
      blockingOwnerRealPaths: [],
      defaultBranchName: "main",
      cleanIncludingIgnored: true,
      activityTimestamps: [TEN_DAYS_AGO],
      olderThanDays: 1,
      deleteBranch: false,
      nowMs: NOW_MS,
    });
    expect(freshWorktreeFromOldCommit).toEqual({ eligible: false, reason: "too-recent" });

    const missingTimestamps = evaluateWorktreeAutoCleanupCandidate({
      worktree: makeWorktree({ createdAt: null, lastCommitAt: null }),
      worktreeRealPath: "/Users/will/.threadlines/worktrees/app/feature-1",
      blockingOwnerRealPaths: [],
      defaultBranchName: "main",
      cleanIncludingIgnored: true,
      activityTimestamps: [null, undefined],
      olderThanDays: 1,
      deleteBranch: false,
      nowMs: NOW_MS,
    });
    expect(missingTimestamps).toEqual({ eligible: false, reason: "activity-unknown" });

    const missingCommitTime = evaluateWorktreeAutoCleanupCandidate({
      worktree: makeWorktree({ createdAt: TEN_DAYS_AGO, lastCommitAt: null }),
      worktreeRealPath: "/Users/will/.threadlines/worktrees/app/feature-1",
      blockingOwnerRealPaths: [],
      defaultBranchName: "main",
      cleanIncludingIgnored: true,
      activityTimestamps: [TEN_DAYS_AGO],
      olderThanDays: 1,
      deleteBranch: false,
      nowMs: NOW_MS,
    });
    expect(missingCommitTime).toEqual({ eligible: false, reason: "activity-unknown" });

    const failedStat = evaluateWorktreeAutoCleanupCandidate({
      worktree: makeWorktree({ createdAt: TEN_DAYS_AGO, lastCommitAt: TEN_DAYS_AGO }),
      worktreeRealPath: "/Users/will/.threadlines/worktrees/app/feature-1",
      blockingOwnerRealPaths: [],
      defaultBranchName: "main",
      cleanIncludingIgnored: true,
      activityTimestamps: null,
      olderThanDays: 1,
      deleteBranch: false,
      nowMs: NOW_MS,
    });
    expect(failedStat).toEqual({ eligible: false, reason: "activity-unknown" });
  });
});
