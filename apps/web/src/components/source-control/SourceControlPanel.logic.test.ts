import { describe, expect, it } from "vite-plus/test";

import {
  buildSourceControlFileTree,
  buildCommitGraphRows,
  resolveSourceControlPrimaryAction,
  resolveSourceControlPullKind,
  sourceControlActionDisabledReason,
} from "./SourceControlPanel.logic";
import type { VcsStatusResult } from "@threadlines/contracts";

function status(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "development",
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
    ...overrides,
  };
}

describe("SourceControlPanel.logic", () => {
  it("asks to stash only when local changes sit on a branch that is just behind", () => {
    expect(resolveSourceControlPullKind(status({ behindCount: 2 }))).toBe("pull");
    expect(
      resolveSourceControlPullKind(status({ behindCount: 2, hasWorkingTreeChanges: true })),
    ).toBe("stash_and_pull");
    expect(
      resolveSourceControlPullKind(
        status({ behindCount: 2, aheadCount: 1, hasWorkingTreeChanges: true }),
      ),
    ).toBe("resolve_divergence");
    expect(resolveSourceControlPullKind(status({ hasWorkingTreeChanges: true }))).toBe("pull");
  });

  it("keeps pull divergence and push availability separate in triangular workflows", () => {
    const triangularStatus = status({
      hasUpstream: true,
      aheadCount: 2,
      behindCount: 1,
      pushRef: "fork/development",
      pushAheadCount: 1,
      pushBehindCount: 0,
    });
    expect(resolveSourceControlPullKind(triangularStatus)).toBe("resolve_divergence");
    expect(
      sourceControlActionDisabledReason({
        action: "push",
        status: triangularStatus,
        isBusy: false,
      }),
    ).toBeNull();
    expect(
      resolveSourceControlPrimaryAction({
        status: triangularStatus,
        hasCommitMessage: false,
        commitAndPushDisabledReason: "No working tree changes.",
        pushDisabledReason: null,
      }),
    ).toEqual({
      action: "push",
      label: "Push 1 commit",
      disabledReason: null,
      icon: "upload",
    });
  });

  it("commits without pushing while the project has no remote", () => {
    const local = status({
      hasWorkingTreeChanges: true,
      hasUpstream: false,
      hasPrimaryRemote: false,
    });
    expect(
      resolveSourceControlPrimaryAction({
        status: local,
        hasCommitMessage: false,
        commitDisabledReason: null,
        commitAndPushDisabledReason: "No primary remote.",
        pushDisabledReason: "Commit changes first.",
      }),
    ).toMatchObject({
      action: "commit",
      label: "Generate & commit all",
      disabledReason: null,
    });

    // Nor has a folder Git doesn't track yet.
    expect(
      resolveSourceControlPrimaryAction({
        status: status({ isRepo: false, hasUpstream: false, hasPrimaryRemote: false }),
        hasCommitMessage: false,
        commitDisabledReason: "Not a Git repository.",
        commitAndPushDisabledReason: "Not a Git repository.",
        pushDisabledReason: "Not a Git repository.",
      }).label,
    ).toBe("Generate & commit");
  });

  it("enables New PR on a default branch with unpushed commits so the feature-branch dialog can open", () => {
    expect(
      sourceControlActionDisabledReason({
        action: "create_pr",
        status: status({
          refName: "main",
          isDefaultRef: true,
          aheadCount: 1,
          aheadOfDefaultCount: 0,
        }),
        isBusy: false,
      }),
    ).toBeNull();
  });

  it("builds a compact source-control file tree with directory stats", () => {
    const tree = buildSourceControlFileTree([
      {
        path: "apps/web/src/components/source-control/SourceControlPanel.tsx",
        insertions: 2,
        deletions: 1,
      },
      {
        path: "apps/web/src/components/source-control/SourceControlPanel.browser.tsx",
        insertions: 11,
        deletions: 1,
      },
      { path: "package.json", insertions: 1, deletions: 0 },
    ]);

    expect(tree).toHaveLength(2);
    const [directoryNode, fileNode] = tree;
    expect(directoryNode?.kind).toBe("directory");
    expect(directoryNode).toMatchObject({
      name: "apps/web/src/components/source-control",
      path: "apps/web/src/components/source-control",
      insertions: 13,
      deletions: 2,
      fileCount: 2,
    });
    expect(directoryNode?.kind === "directory" ? directoryNode.children : []).toMatchObject([
      {
        kind: "file",
        name: "SourceControlPanel.browser.tsx",
        path: "apps/web/src/components/source-control/SourceControlPanel.browser.tsx",
      },
      {
        kind: "file",
        name: "SourceControlPanel.tsx",
        path: "apps/web/src/components/source-control/SourceControlPanel.tsx",
      },
    ]);
    expect(fileNode).toMatchObject({
      kind: "file",
      name: "package.json",
      path: "package.json",
    });
  });

  it("lays out merge commits across multiple graph lanes", () => {
    const [mergeRow, firstParentRow, sideParentRow, baseRow] = buildCommitGraphRows([
      { sha: "merge", parents: ["main-parent", "side-parent"], refs: ["main"] },
      { sha: "main-parent", parents: ["base"], refs: [] },
      { sha: "side-parent", parents: ["base"], refs: ["origin/feature"] },
      { sha: "base", parents: [], refs: [] },
    ]);

    expect(mergeRow?.layout.lane).toBe(0);
    expect(mergeRow?.layout.parentPaths).toEqual([
      { fromLane: 0, toLane: 0 },
      { fromLane: 0, toLane: 1 },
    ]);
    expect(firstParentRow?.layout.bottomLanes).toEqual([0, 1]);
    expect(sideParentRow?.layout.parentPaths).toEqual([{ fromLane: 1, toLane: 0 }]);
    expect(baseRow?.layout.lane).toBe(0);
  });

  it("keeps side-branch lanes alive when a merge side parent is interleaved before the first parent", () => {
    const [mergeRow, sideParentRow, firstParentRow, baseRow] = buildCommitGraphRows([
      { sha: "merge", parents: ["main-parent", "side-parent"], refs: ["origin/main"] },
      { sha: "side-parent", parents: ["base"], refs: ["feature"] },
      { sha: "main-parent", parents: ["base"], refs: [] },
      { sha: "base", parents: [], refs: ["main"] },
    ]);

    expect(mergeRow?.layout.parentPaths).toEqual([
      { fromLane: 0, toLane: 0 },
      { fromLane: 0, toLane: 1 },
    ]);
    expect(sideParentRow?.layout.lane).toBe(1);
    expect(sideParentRow?.layout.parentPaths).toEqual([{ fromLane: 1, toLane: 1 }]);
    expect(sideParentRow?.layout.bottomLanes).toEqual([0, 1]);
    expect(firstParentRow?.layout.topLanes).toEqual([0, 1]);
    expect(firstParentRow?.layout.parentPaths).toEqual([
      { fromLane: 0, toLane: 0 },
      { fromLane: 1, toLane: 0 },
    ]);
    expect(firstParentRow?.layout.bottomLanes).toEqual([0]);
    expect(baseRow?.layout.lane).toBe(0);
  });

  it("keeps a single lane for linear history", () => {
    const rows = buildCommitGraphRows([
      { sha: "c3", parents: ["c2"], refs: ["main"] },
      { sha: "c2", parents: ["c1"], refs: [] },
      { sha: "c1", parents: [], refs: [] },
    ]);

    expect(rows.every((row) => row.layout.lane === 0)).toBe(true);
    expect(rows[0]?.layout.laneCount).toBe(1);
    expect(rows[0]?.layout.parentPaths).toEqual([{ fromLane: 0, toLane: 0 }]);
    expect(rows[0]?.layout.topLanes).toEqual([]);
    expect(rows[1]?.layout.topLanes).toEqual([0]);
    expect(rows[1]?.layout.bottomLanes).toEqual([0]);
    expect(rows[2]?.layout.bottomLanes).toEqual([]);
  });

  it("splits a side branch into its own lane and merges it back", () => {
    const [tipRow, sideTipRow, baseRow] = buildCommitGraphRows([
      { sha: "tip", parents: ["base"], refs: ["main"] },
      { sha: "side", parents: ["base"], refs: ["origin/feature"] },
      { sha: "base", parents: [], refs: [] },
    ]);

    expect(tipRow?.layout.lane).toBe(0);
    expect(tipRow?.layout.bottomLanes).toEqual([0]);
    expect(sideTipRow?.layout.lane).toBe(1);
    expect(sideTipRow?.layout.isNewTip).toBe(true);
    expect(sideTipRow?.layout.topLanes).toEqual([0]);
    expect(sideTipRow?.layout.parentPaths).toEqual([{ fromLane: 1, toLane: 0 }]);
    expect(sideTipRow?.layout.bottomLanes).toEqual([0]);
    expect(baseRow?.layout.lane).toBe(0);
  });

  it("keeps unrelated lanes in place when a branch line merges into an existing lane", () => {
    // Mirrors the shape that broke in production: two long-lived side branches
    // (perf, theme) around main. When main-tip consumed its parent from lane 2,
    // lane compaction used to shift the theme branch from lane 3 into lane 2,
    // detaching its line from the rows above.
    const rows = buildCommitGraphRows([
      { sha: "perf-tip", parents: ["perf-mid", "main-tip"], refs: ["origin/perf"] },
      { sha: "perf-mid", parents: ["perf-base", "shared"], refs: [] },
      { sha: "perf-base", parents: ["trunk"], refs: [] },
      { sha: "theme-tip", parents: ["theme-mid", "main-tip"], refs: ["origin/theme"] },
      { sha: "main-tip", parents: ["shared"], refs: ["main"] },
      { sha: "theme-mid", parents: ["theme-base", "shared"], refs: [] },
      { sha: "shared", parents: ["trunk"], refs: [] },
      { sha: "theme-base", parents: ["trunk"], refs: [] },
      { sha: "trunk", parents: [], refs: [] },
    ]);

    const themeTipRow = rows[3];
    const mainTipRow = rows[4];
    const themeMidRow = rows[5];
    const themeBaseRow = rows[7];

    expect(themeTipRow?.layout.lane).toBe(3);
    expect(themeTipRow?.layout.parentPaths).toEqual([
      { fromLane: 3, toLane: 3 },
      { fromLane: 3, toLane: 1 },
    ]);
    expect(mainTipRow?.layout.lane).toBe(1);
    expect(mainTipRow?.layout.parentPaths).toEqual([
      { fromLane: 1, toLane: 1 },
      { fromLane: 2, toLane: 1 },
    ]);
    expect(mainTipRow?.layout.bottomLanes).toEqual([0, 1, 3]);
    expect(themeMidRow?.layout.lane).toBe(3);
    expect(themeMidRow?.layout.topLanes).toEqual([0, 1, 3]);
    expect(themeBaseRow?.layout.lane).toBe(3);
    expect(themeBaseRow?.layout.parentPaths).toEqual([{ fromLane: 3, toLane: 0 }]);

    for (let index = 0; index < rows.length - 1; index += 1) {
      expect(rows[index + 1]?.layout.topLanes).toEqual(rows[index]?.layout.bottomLanes);
    }
  });

  it("reuses a freed lane for a later branch tip", () => {
    const rows = buildCommitGraphRows([
      { sha: "top", parents: ["mid", "side-1", "side-2"], refs: ["main"] },
      { sha: "side-1", parents: ["mid"], refs: [] },
      { sha: "late-tip", parents: ["mid"], refs: ["origin/late"] },
      { sha: "side-2", parents: ["mid"], refs: [] },
      { sha: "mid", parents: [], refs: [] },
    ]);

    const lateTipRow = rows[2];
    expect(lateTipRow?.layout.lane).toBe(1);
    expect(lateTipRow?.layout.isNewTip).toBe(true);
    expect(lateTipRow?.layout.topLanes).toEqual([0, 2]);
    expect(lateTipRow?.layout.parentPaths).toEqual([{ fromLane: 1, toLane: 0 }]);
    expect(rows[0]?.layout.laneCount).toBe(3);
  });

  it("keeps lane counts per row so quiet rows are not indented by distant merges", () => {
    const rows = buildCommitGraphRows([
      { sha: "top", parents: ["mid", "side-1", "side-2"], refs: ["main"] },
      { sha: "side-1", parents: ["mid"], refs: [] },
      { sha: "side-2", parents: ["mid"], refs: [] },
      { sha: "mid", parents: [], refs: [] },
    ]);

    expect(rows.map((row) => row.layout.laneCount)).toEqual([3, 3, 3, 1]);
  });

  it("preserves lane continuity through rows that also carry ref decorations", () => {
    const rows = buildCommitGraphRows([
      { sha: "merge", parents: ["main-parent", "side-parent"], refs: ["main", "origin/main"] },
      { sha: "main-parent", parents: ["base"], refs: ["v1.0.0"] },
      { sha: "side-parent", parents: ["base"], refs: ["origin/feature"] },
      { sha: "base", parents: [], refs: [] },
    ]);

    for (let index = 0; index < rows.length - 1; index += 1) {
      const current = rows[index];
      const next = rows[index + 1];
      if (!current || !next) {
        continue;
      }
      expect(next.layout.topLanes).toEqual(current.layout.bottomLanes);
    }
    expect(rows[1]?.visibleRefs).toEqual(["v1.0.0"]);
    expect(rows[2]?.visibleRefs).toEqual(["origin/feature"]);
  });
});

describe("Jujutsu source control logic", () => {
  it("never uses stash_and_pull on Jujutsu while preserving resolve_divergence", () => {
    expect(
      resolveSourceControlPullKind({
        vcsKind: "jj",
        aheadCount: 0,
        behindCount: 2,
        hasWorkingTreeChanges: true,
      }),
    ).toBe("pull");
    expect(
      resolveSourceControlPullKind({
        vcsKind: "jj",
        aheadCount: 1,
        behindCount: 2,
        hasWorkingTreeChanges: false,
      }),
    ).toBe("resolve_divergence");
    expect(
      resolveSourceControlPullKind({
        vcsKind: "git",
        aheadCount: 0,
        behindCount: 2,
        hasWorkingTreeChanges: true,
      }),
    ).toBe("stash_and_pull");
  });

  it("blocks commit, push, and PR actions before early returns when Jujutsu reports conflicts", () => {
    const baseJj: VcsStatusResult = {
      isRepo: true,
      vcsKind: "jj",
      jj: {
        changeId: "qpvuntsmwlqtqxzk",
        shortChangeId: "qpvuntsm",
        description: "",
        isEmpty: false,
        hasConflicts: false,
        workspaceName: "default",
        colocated: true,
        bookmarksOnWorkingCopy: [],
        bookmarksOnParent: ["feat/jj"],
      },
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "feat/jj",
      headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 1,
      hasWorkingTreeChanges: true,
      workingTree: {
        files: [
          {
            path: "a.ts",
            indexStatus: null,
            worktreeStatus: "modified",
            insertions: 1,
            deletions: 0,
            stagedInsertions: 0,
            stagedDeletions: 0,
          },
        ],
        insertions: 1,
        deletions: 0,
      },
      pr: null,
    };

    // Conflicts disable commit, commit_push, push, and create_pr before early returns
    // ("No working tree changes." / "Commit changes first.").
    for (const action of ["commit", "commit_push", "push", "create_pr"] as const) {
      expect(
        sourceControlActionDisabledReason({
          status: {
            ...baseJj,
            hasWorkingTreeChanges: false,
            jj: { ...baseJj.jj!, hasConflicts: true },
          },
          action,
          isBusy: false,
        }),
      ).toBe("Resolve conflicts first.");
      expect(
        sourceControlActionDisabledReason({
          status: {
            ...baseJj,
            hasWorkingTreeChanges: true,
            jj: { ...baseJj.jj!, hasConflicts: true },
          },
          action,
          isBusy: false,
        }),
      ).toBe("Resolve conflicts first.");
    }
  });
});
