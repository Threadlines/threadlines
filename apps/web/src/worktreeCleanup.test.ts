import {
  EnvironmentId,
  GitCommandError,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_COMPOSER_RUNTIME_MODE, DEFAULT_INTERACTION_MODE, type Thread } from "./types";
import {
  classifyWorktreesForCleanup,
  getOrphanedWorktreePathForThread,
  isWorktreeBranchDeletable,
  isWorktreeSafeToDelete,
  isWorktreeSnapshotBlockError,
  type WorktreeCleanupRow,
} from "./worktreeCleanup";
import { buildWorktreeDisplayLabels, describeWorktreeNotes } from "./worktreeCleanupLabels";

const localEnvironmentId = EnvironmentId.make("environment-local");

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: ThreadId.make("thread-1"),
    environmentId: localEnvironmentId,
    codexThreadId: null,
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.3-codex",
    },
    runtimeMode: DEFAULT_COMPOSER_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    session: null,
    messages: [],
    turnDiffSummaries: [],
    activities: [],
    proposedPlans: [],
    error: null,
    createdAt: "2026-02-13T00:00:00.000Z",
    archivedAt: null,
    pinnedAt: null,
    doneOverride: null,
    lastSeenAt: null,
    latestTurn: null,
    branch: null,
    worktreePath: null,
    effectiveCwd: null,
    goal: null,
    ...overrides,
  };
}

describe("getOrphanedWorktreePathForThread", () => {
  it("returns null when the target thread does not exist", () => {
    const result = getOrphanedWorktreePathForThread([], ThreadId.make("missing-thread"));
    expect(result).toBeNull();
  });

  it("returns null when the target thread has no worktree", () => {
    const threads = [makeThread()];
    const result = getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"));
    expect(result).toBeNull();
  });

  it("returns the path when no other thread links to that worktree", () => {
    const threads = [makeThread({ worktreePath: "/tmp/repo/worktrees/feature-a" })];
    const result = getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"));
    expect(result).toBe("/tmp/repo/worktrees/feature-a");
  });

  it("returns null when another thread links to the same worktree", () => {
    const threads = [
      makeThread({
        id: ThreadId.make("thread-1"),
        worktreePath: "/tmp/repo/worktrees/feature-a",
      }),
      makeThread({
        id: ThreadId.make("thread-2"),
        worktreePath: "/tmp/repo/worktrees/feature-a",
      }),
    ];
    const result = getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"));
    expect(result).toBeNull();
  });

  // A thread put in another thread's worktree never made that folder, so it
  // never offers it, even as the last thread still pointing there.
  it("returns null for a guest in another thread's worktree", () => {
    const threads = [
      makeThread({
        worktreePath: "/tmp/repo/worktrees/feature-a",
        worktreeOrigin: { kind: "thread", threadId: ThreadId.make("thread-coder") },
      }),
    ];
    expect(getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"))).toBeNull();
  });

  // An archived thread can bring its checkout back through checkout recovery,
  // so its link has to count in both directions.
  it("returns null when only an archived thread links to the same worktree", () => {
    const result = getOrphanedWorktreePathForThread(
      [makeThread({ worktreePath: "/tmp/repo/worktrees/feature-a" })],
      ThreadId.make("thread-1"),
      [{ id: "thread-archived", worktreePath: "/tmp/repo/worktrees/feature-a" }],
    );
    expect(result).toBeNull();
  });

  it("resolves an archived target thread against the live threads", () => {
    const archived = [{ id: "thread-archived", worktreePath: "/tmp/repo/worktrees/feature-a" }];
    expect(
      getOrphanedWorktreePathForThread(
        [makeThread({ worktreePath: "/tmp/repo/worktrees/feature-b" })],
        "thread-archived",
        archived,
      ),
    ).toBe("/tmp/repo/worktrees/feature-a");
    expect(
      getOrphanedWorktreePathForThread(
        [makeThread({ worktreePath: "/tmp/repo/worktrees/feature-a" })],
        "thread-archived",
        archived,
      ),
    ).toBeNull();
  });

  it("ignores threads linked to different worktrees", () => {
    const threads = [
      makeThread({
        id: ThreadId.make("thread-1"),
        worktreePath: "/tmp/repo/worktrees/feature-a",
      }),
      makeThread({
        id: ThreadId.make("thread-2"),
        worktreePath: "/tmp/repo/worktrees/feature-b",
      }),
    ];
    const result = getOrphanedWorktreePathForThread(threads, ThreadId.make("thread-1"));
    expect(result).toBe("/tmp/repo/worktrees/feature-a");
  });
});

describe("worktree cleanup selection", () => {
  function makeRow(overrides: Partial<WorktreeCleanupRow> = {}): WorktreeCleanupRow {
    return {
      path: "/repo/.worktrees/feature",
      refName: "feature",
      dirty: false,
      dirtyUnknown: false,
      unmergedCommitCount: 0,
      unrelatedHistory: false,
      mergedByContent: false,
      missing: false,
      prunable: false,
      lockReason: null,
      changedFileCount: null,
      lastCommitAt: null,
      baseBranchName: null,
      state: "unused",
      archivedThreadTitles: [],
      blockingThreadTitles: [],
      archiveUnknown: false,
      madeElsewhere: false,
      ...overrides,
    };
  }

  // Only these get pre-checked, so the bar for "safe" has to stay strict.
  it("treats a row as safe only when nothing at all would be lost", () => {
    expect(isWorktreeSafeToDelete(makeRow())).toBe(true);
    expect(isWorktreeSafeToDelete(makeRow({ dirty: true }))).toBe(false);
    expect(isWorktreeSafeToDelete(makeRow({ unmergedCommitCount: 2 }))).toBe(false);
    expect(
      isWorktreeSafeToDelete(makeRow({ state: "archived", archivedThreadTitles: ["Old work"] })),
    ).toBe(false);
    expect(isWorktreeSafeToDelete(makeRow({ state: "in-use" }))).toBe(false);
    expect(isWorktreeSafeToDelete(makeRow({ unrelatedHistory: true }))).toBe(false);
    // An unknown count is not a promise that the branch is merged.
    expect(isWorktreeSafeToDelete(makeRow({ unmergedCommitCount: null }))).toBe(false);
    // Unknown is never clean: an unreadable status or archive list blocks it.
    expect(isWorktreeSafeToDelete(makeRow({ dirty: true, dirtyUnknown: true }))).toBe(false);
    expect(isWorktreeSafeToDelete(makeRow({ archiveUnknown: true }))).toBe(false);
    // A lock usually means an agent is still working there.
    expect(isWorktreeSafeToDelete(makeRow({ lockReason: "" }))).toBe(false);
    // A folder Threadlines did not make is the user's to pick, however clean.
    expect(isWorktreeSafeToDelete(makeRow({ madeElsewhere: true }))).toBe(false);
  });

  // Squash merges ship a branch under new commits, and a folder that is
  // already gone holds nothing; both are safe even with commits "not on main".
  it("treats squash-merged branches and vanished folders as safe", () => {
    expect(
      isWorktreeSafeToDelete(makeRow({ unmergedCommitCount: 13, mergedByContent: true })),
    ).toBe(true);
    expect(isWorktreeSafeToDelete(makeRow({ missing: true, unmergedCommitCount: null }))).toBe(
      true,
    );
    expect(
      isWorktreeSafeToDelete(
        makeRow({ mergedByContent: true, unmergedCommitCount: 2, dirty: true }),
      ),
    ).toBe(false);
    expect(
      describeWorktreeNotes(makeRow({ unmergedCommitCount: 13, mergedByContent: true }), "main"),
    ).toEqual([]);
  });

  it("sorts safe rows first, then other unused, then archived (oldest first), then in-use", () => {
    const rows = classifyWorktreesForCleanup({
      worktrees: [
        {
          path: "/repo",
          refName: "main",
          isRoot: true,
          dirty: false,
          dirtyUnknown: false,
          unmergedCommitCount: null,
          unrelatedHistory: false,
          mergedByContent: false,
          missing: false,
          prunable: false,
          lockReason: null,
          managed: false,
          changedFileCount: 0,
          lastCommitAt: null,
          baseBranchName: null,
        },
        {
          path: "/repo/.worktrees/in-use",
          refName: "feat/in-use",
          isRoot: false,
          dirty: false,
          dirtyUnknown: false,
          unmergedCommitCount: 0,
          unrelatedHistory: false,
          mergedByContent: false,
          missing: false,
          prunable: false,
          lockReason: null,
          managed: true,
          changedFileCount: 0,
          lastCommitAt: "2026-12-01T00:00:00.000Z",
          baseBranchName: "main",
        },
        {
          path: "/repo/.worktrees/archived",
          refName: "feat/archived",
          isRoot: false,
          dirty: false,
          dirtyUnknown: false,
          unmergedCommitCount: 0,
          unrelatedHistory: false,
          mergedByContent: false,
          missing: false,
          prunable: false,
          lockReason: null,
          managed: true,
          changedFileCount: 0,
          lastCommitAt: "2026-12-02T00:00:00.000Z",
          baseBranchName: "main",
        },
        {
          path: "/repo/.worktrees/dirty",
          refName: "feat/dirty",
          isRoot: false,
          dirty: true,
          dirtyUnknown: false,
          unmergedCommitCount: 1,
          unrelatedHistory: false,
          mergedByContent: false,
          missing: false,
          prunable: false,
          lockReason: null,
          managed: true,
          changedFileCount: 2,
          lastCommitAt: "2026-12-03T00:00:00.000Z",
          baseBranchName: "main",
        },
        {
          path: "/repo/.worktrees/safe-newer",
          refName: "feat/safe-newer",
          isRoot: false,
          dirty: false,
          dirtyUnknown: false,
          unmergedCommitCount: 0,
          unrelatedHistory: false,
          mergedByContent: false,
          missing: false,
          prunable: false,
          lockReason: null,
          managed: true,
          changedFileCount: 0,
          lastCommitAt: "2026-12-05T00:00:00.000Z",
          baseBranchName: "main",
        },
        {
          path: "/repo/.worktrees/safe-older",
          refName: "feat/safe-older",
          isRoot: false,
          dirty: false,
          dirtyUnknown: false,
          unmergedCommitCount: 0,
          unrelatedHistory: false,
          mergedByContent: false,
          missing: false,
          prunable: false,
          lockReason: null,
          managed: true,
          changedFileCount: 0,
          lastCommitAt: "2026-12-01T00:00:00.000Z",
          baseBranchName: "main",
        },
      ],
      liveThreads: [{ id: "t-live", title: "Live", worktreePath: "/repo/.worktrees/in-use" }],
      archivedThreads: [{ id: "t-arch", title: "   ", worktreePath: "/repo/.worktrees/archived" }],
      managedKnown: true,
    });

    expect(rows.map((row) => row.path)).toEqual([
      "/repo/.worktrees/safe-older",
      "/repo/.worktrees/safe-newer",
      "/repo/.worktrees/dirty",
      "/repo/.worktrees/archived",
      "/repo/.worktrees/in-use",
    ]);
    // Whitespace-only archived titles normalize to Untitled thread.
    expect(rows[3]?.archivedThreadTitles).toEqual(["Untitled thread"]);
  });

  it("allows deleting only shipped non-default local branches", () => {
    expect(
      isWorktreeBranchDeletable(makeRow({ refName: "feat/a", baseBranchName: "main" }), "main"),
    ).toBe(true);
    expect(
      isWorktreeBranchDeletable(
        makeRow({ refName: "feat/squash", unmergedCommitCount: 4, mergedByContent: true }),
        "main",
      ),
    ).toBe(true);
    expect(
      isWorktreeBranchDeletable(makeRow({ refName: "main", baseBranchName: "main" }), "main"),
    ).toBe(false);
    expect(
      isWorktreeBranchDeletable(makeRow({ refName: "main", baseBranchName: "release" }), "main"),
    ).toBe(false);
    expect(
      isWorktreeBranchDeletable(
        makeRow({ refName: "feat/unshipped", unmergedCommitCount: 2 }),
        "main",
      ),
    ).toBe(false);
    expect(isWorktreeBranchDeletable(makeRow({ refName: null }), "main")).toBe(false);
    expect(isWorktreeBranchDeletable(makeRow({ missing: true }), "main")).toBe(false);
  });

  it("detects snapshot-blocked removal errors and disambiguates duplicate folder basenames", () => {
    expect(
      isWorktreeSnapshotBlockError(
        new GitCommandError({
          operation: "GitVcsDriver.removeWorktree.submodules",
          command: "git status",
          cwd: "/repo",
          detail:
            "A submodule in this worktree contains local changes that cannot be saved in a recovery snapshot.",
        }),
      ),
    ).toBe(true);
    expect(
      isWorktreeSnapshotBlockError(
        new GitCommandError({
          operation: "GitVcsDriver.removeWorktree.snapshot.indexTree",
          command: "git write-tree",
          cwd: "/repo",
          detail:
            "a.txt: unmerged (df967b96a579e45a18b8251732d16804b2e56a55)\nfatal: git-write-tree: error building trees",
        }),
      ),
    ).toBe(true);
    expect(
      isWorktreeSnapshotBlockError(
        new GitCommandError({
          operation: "JjVcsWorkflow.removeWorktree",
          command: "git update-ref",
          cwd: "/repo",
          detail: "Could not save a recovery snapshot before removing the dirty Jujutsu workspace.",
        }),
      ),
    ).toBe(true);
    expect(
      isWorktreeSnapshotBlockError(
        new GitCommandError({
          operation: "GitVcsDriver.removeWorktree",
          command: "git worktree remove",
          cwd: "/repo",
          detail: "error: failed to delete '/repo/.worktrees/x': Permission denied",
        }),
      ),
    ).toBe(false);

    const labels = buildWorktreeDisplayLabels([
      "/Users/will/.threadlines/worktrees/repo/feature-a",
      "/Users/will/external/feature-a",
      "/Users/will/.threadlines/worktrees/repo/unique-name",
    ]);
    expect(labels.get("/Users/will/.threadlines/worktrees/repo/feature-a")).toBe("repo/feature-a");
    expect(labels.get("/Users/will/external/feature-a")).toBe("external/feature-a");
    expect(labels.get("/Users/will/.threadlines/worktrees/repo/unique-name")).toBe("unique-name");
  });
});
