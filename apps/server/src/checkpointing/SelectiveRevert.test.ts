import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  attributedPathsForTurnRange,
  buildSelectiveRevertPlan,
  groupRenamedPaths,
  normalizeCheckpointFilePath,
  pathsReportedEdited,
  renamesInUndoneTurns,
  versionBeforeTurns,
} from "./SelectiveRevert.ts";
import type { CheckpointEntry, WorktreePathState } from "./Services/CheckpointStore.ts";

function entry(overrides: Partial<CheckpointEntry> & { readonly path: string }): CheckpointEntry {
  return {
    fromOid: "target-oid",
    toOid: "expected-oid",
    hasUnsupportedMode: false,
    ...overrides,
  };
}

function fileState(path: string, oid: string | null): readonly [string, WorktreePathState] {
  return [path, { path, kind: oid === null ? "missing" : "file", oid }];
}

describe("buildSelectiveRevertPlan", () => {
  it("restores attributed paths whose current content matches the thread's last state", () => {
    const plan = buildSelectiveRevertPlan({
      entries: [entry({ path: "src/app.ts" })],
      attributedPaths: new Set(["src/app.ts"]),
      contestedPaths: new Set(),
      worktreeStates: new Map([fileState("src/app.ts", "expected-oid")]),
    });

    expect(plan.restorePaths).toEqual(["src/app.ts"]);
    expect(plan.deletePaths).toEqual([]);
    expect(plan.conflicts).toEqual([]);
    expect(plan.unattributedPaths).toEqual([]);
  });

  it("deletes attributed paths the thread created after the target", () => {
    const plan = buildSelectiveRevertPlan({
      entries: [entry({ path: "src/new.ts", fromOid: null })],
      attributedPaths: new Set(["src/new.ts"]),
      contestedPaths: new Set(),
      worktreeStates: new Map([fileState("src/new.ts", "expected-oid")]),
    });

    expect(plan.restorePaths).toEqual([]);
    expect(plan.deletePaths).toEqual(["src/new.ts"]);
  });

  it("recreates attributed paths the thread deleted after the target", () => {
    const plan = buildSelectiveRevertPlan({
      entries: [entry({ path: "src/gone.ts", toOid: null })],
      attributedPaths: new Set(["src/gone.ts"]),
      contestedPaths: new Set(),
      worktreeStates: new Map([fileState("src/gone.ts", null)]),
    });

    expect(plan.restorePaths).toEqual(["src/gone.ts"]);
    expect(plan.deletePaths).toEqual([]);
    expect(plan.conflicts).toEqual([]);
  });

  it("leaves unattributed paths untouched", () => {
    const plan = buildSelectiveRevertPlan({
      entries: [entry({ path: "other-session.ts" })],
      attributedPaths: new Set(),
      contestedPaths: new Set(),
      worktreeStates: new Map(),
    });

    expect(plan.unattributedPaths).toEqual(["other-session.ts"]);
    expect(plan.restorePaths).toEqual([]);
    expect(plan.conflicts).toEqual([]);
  });

  it("marks changed regular files as hunk candidates instead of immediate conflicts", () => {
    const plan = buildSelectiveRevertPlan({
      entries: [entry({ path: "src/app.ts" })],
      attributedPaths: new Set(["src/app.ts"]),
      contestedPaths: new Set(),
      worktreeStates: new Map([fileState("src/app.ts", "foreign-oid")]),
    });

    expect(plan.hunkCandidatePaths).toEqual(["src/app.ts"]);
    expect(plan.conflicts).toEqual([]);
    expect(plan.restorePaths).toEqual([]);
  });

  it("marks recreated-after-deletion paths as conflicts (no base to merge against)", () => {
    const plan = buildSelectiveRevertPlan({
      entries: [entry({ path: "src/gone.ts", toOid: null })],
      attributedPaths: new Set(["src/gone.ts"]),
      contestedPaths: new Set(),
      worktreeStates: new Map([fileState("src/gone.ts", "foreign-oid")]),
    });

    expect(plan.conflicts).toEqual([{ path: "src/gone.ts", reason: "changed-after-thread" }]);
    expect(plan.hunkCandidatePaths).toEqual([]);
  });

  it("marks attributed files deleted by another actor as conflicts, not hunk candidates", () => {
    const plan = buildSelectiveRevertPlan({
      entries: [entry({ path: "src/app.ts" })],
      attributedPaths: new Set(["src/app.ts"]),
      contestedPaths: new Set(),
      worktreeStates: new Map([fileState("src/app.ts", null)]),
    });

    expect(plan.conflicts).toEqual([{ path: "src/app.ts", reason: "changed-after-thread" }]);
    expect(plan.hunkCandidatePaths).toEqual([]);
  });

  it("marks contested regular files as candidates for turn-by-turn rollback", () => {
    const plan = buildSelectiveRevertPlan({
      entries: [entry({ path: "src/app.ts" })],
      attributedPaths: new Set(["src/app.ts"]),
      contestedPaths: new Set(["src/app.ts"]),
      worktreeStates: new Map([fileState("src/app.ts", "expected-oid")]),
    });

    expect(plan.contestedCandidatePaths).toEqual(["src/app.ts"]);
    expect(plan.conflicts).toEqual([]);
    expect(plan.restorePaths).toEqual([]);
  });

  it("marks contested paths that are no longer regular files as interleaved conflicts", () => {
    const plan = buildSelectiveRevertPlan({
      entries: [entry({ path: "src/app.ts" })],
      attributedPaths: new Set(["src/app.ts"]),
      contestedPaths: new Set(["src/app.ts"]),
      worktreeStates: new Map([fileState("src/app.ts", null)]),
    });

    expect(plan.conflicts).toEqual([{ path: "src/app.ts", reason: "interleaved" }]);
    expect(plan.contestedCandidatePaths).toEqual([]);
  });

  it("treats paths already at the target state as no-ops, even when contested", () => {
    const plan = buildSelectiveRevertPlan({
      entries: [entry({ path: "src/app.ts" })],
      attributedPaths: new Set(["src/app.ts"]),
      contestedPaths: new Set(["src/app.ts"]),
      worktreeStates: new Map([fileState("src/app.ts", "target-oid")]),
    });

    expect(plan.noopPaths).toEqual(["src/app.ts"]);
    expect(plan.conflicts).toEqual([]);
  });

  it("marks symlinks, submodules, and non-file worktree paths as conflicts", () => {
    const plan = buildSelectiveRevertPlan({
      entries: [
        entry({ path: "linked.ts", hasUnsupportedMode: true }),
        entry({ path: "now-a-dir" }),
        entry({ path: "never-hashed" }),
      ],
      attributedPaths: new Set(["linked.ts", "now-a-dir", "never-hashed"]),
      contestedPaths: new Set(),
      worktreeStates: new Map([
        fileState("linked.ts", "expected-oid"),
        ["now-a-dir", { path: "now-a-dir", kind: "other", oid: null }],
      ]),
    });

    expect(plan.conflicts).toEqual([
      { path: "linked.ts", reason: "unsupported" },
      { path: "now-a-dir", reason: "changed-after-thread" },
      { path: "never-hashed", reason: "unsupported" },
    ]);
  });

  it("only takes a renamed file's new name away once its old name is back", () => {
    const planFor = (oldName: string | null, attributed = ["old.ts", "new.ts"]) =>
      buildSelectiveRevertPlan({
        entries: [
          entry({ path: "old.ts", toOid: null }),
          entry({ path: "new.ts", fromOid: null, toOid: "renamed-oid" }),
        ],
        attributedPaths: new Set(attributed),
        contestedPaths: new Set(),
        worktreeStates: new Map([fileState("old.ts", oldName), fileState("new.ts", "renamed-oid")]),
        renamedFrom: new Map([["new.ts", "old.ts"]]),
      });

    expect(planFor(null)).toMatchObject({ restorePaths: ["old.ts"], deletePaths: ["new.ts"] });
    // Someone has already put the old file back.
    expect(planFor("target-oid")).toMatchObject({ noopPaths: ["old.ts"], deletePaths: ["new.ts"] });
    // Another file goes by the old name now.
    expect(planFor("foreign-oid")).toMatchObject({
      restorePaths: [],
      deletePaths: [],
      conflicts: [
        { path: "old.ts", reason: "changed-after-thread" },
        { path: "new.ts", reason: "changed-after-thread" },
      ],
    });
    // Nothing shows that this thread is the one that moved it.
    expect(planFor(null, ["new.ts"])).toMatchObject({
      deletePaths: [],
      conflicts: [{ path: "new.ts", reason: "interleaved" }],
      unattributedPaths: ["old.ts"],
    });
  });

  it("does not touch what someone else has put under a renamed file's old name", () => {
    // Made while a later turn ran, so it is in the thread's last snapshot too.
    const plan = buildSelectiveRevertPlan({
      entries: [
        entry({ path: "old.ts", toOid: "foreign-oid" }),
        entry({ path: "Old.ts", fromOid: null, toOid: "foreign-oid" }),
        entry({ path: "new.ts", fromOid: null, toOid: "renamed-oid" }),
      ],
      attributedPaths: new Set(["new.ts"]),
      renamedAwayPaths: new Set(["old.ts"]),
      contestedPaths: new Set(),
      worktreeStates: new Map([
        fileState("old.ts", "foreign-oid"),
        fileState("Old.ts", "foreign-oid"),
        fileState("new.ts", "renamed-oid"),
      ]),
      renamedFrom: new Map([["new.ts", "old.ts"]]),
    });

    expect(plan).toMatchObject({
      restorePaths: [],
      deletePaths: [],
      conflicts: [{ path: "new.ts", reason: "interleaved" }],
      unattributedPaths: ["old.ts", "Old.ts"],
    });
  });

  it("leaves every file of a chain of renames alone when the first name is taken", () => {
    // b.ts became c.ts, then a.ts became b.ts, and someone made another a.ts.
    const plan = buildSelectiveRevertPlan({
      entries: [
        entry({ path: "a.ts", fromOid: "a-oid", toOid: null }),
        entry({ path: "b.ts", fromOid: "b-oid", toOid: "a-oid" }),
        entry({ path: "c.ts", fromOid: null, toOid: "b-oid" }),
      ],
      attributedPaths: new Set(["a.ts", "b.ts", "c.ts"]),
      contestedPaths: new Set(),
      worktreeStates: new Map([
        fileState("a.ts", "foreign-oid"),
        fileState("b.ts", "a-oid"),
        fileState("c.ts", "b-oid"),
      ]),
      renamedFrom: new Map([
        ["c.ts", "b.ts"],
        ["b.ts", "a.ts"],
      ]),
    });

    expect(plan).toMatchObject({ restorePaths: [], deletePaths: [] });
    expect(plan.conflicts.map((conflict) => conflict.path)).toEqual(["a.ts", "b.ts", "c.ts"]);
  });

  it("keeps the new name when only the old one's earlier text is back", () => {
    // The user edited old.ts between the turns, so new.ts has text that no snapshot restores.
    const plan = buildSelectiveRevertPlan({
      entries: [
        entry({ path: "old.ts", toOid: null }),
        entry({ path: "new.ts", fromOid: null, toOid: "renamed-oid" }),
      ],
      attributedPaths: new Set(["old.ts", "new.ts"]),
      contestedPaths: new Set(["old.ts"]),
      worktreeStates: new Map([
        fileState("old.ts", "target-oid"),
        fileState("new.ts", "renamed-oid"),
      ]),
      renamedFrom: new Map([["new.ts", "old.ts"]]),
    });

    expect(plan).toMatchObject({
      noopPaths: ["old.ts"],
      deletePaths: [],
      conflicts: [{ path: "new.ts", reason: "interleaved" }],
    });
  });

  it("never loses a file whose name only changed case", () => {
    // The turn renamed Notes.md to notes.md and edited it.
    const planFor = (
      current: string,
      { contested = [] as string[], oldNameFinds = "file-1", renamedFrom = new Map() } = {},
    ) =>
      buildSelectiveRevertPlan({
        entries: [
          entry({ path: "Notes.md", toOid: null }),
          entry({ path: "notes.md", fromOid: null }),
        ],
        attributedPaths: new Set(["notes.md"]),
        contestedPaths: new Set(contested),
        worktreeStates: new Map<string, WorktreePathState>([
          ["Notes.md", { path: "Notes.md", kind: "file", oid: current, fileId: oldNameFinds }],
          ["notes.md", { path: "notes.md", kind: "file", oid: current, fileId: "file-1" }],
        ]),
        renamedFrom,
      });

    expect(planFor("expected-oid")).toMatchObject({
      restorePaths: ["Notes.md"],
      deletePaths: ["notes.md"],
      conflicts: [],
    });
    for (const plan of [
      planFor("edited-since-oid"),
      // Back to its earlier text, but still under the new name.
      planFor("target-oid"),
      planFor("expected-oid", { contested: ["notes.md"] }),
      // On Linux, a copy that someone made under the old name is a file of its own.
      planFor("expected-oid", {
        oldNameFinds: "file-2",
        renamedFrom: new Map([["notes.md", "Notes.md"]]),
      }),
    ]) {
      expect(plan).toMatchObject({
        restorePaths: [],
        deletePaths: [],
        hunkCandidatePaths: [],
        contestedCandidatePaths: [],
      });
      expect(plan.conflicts.map((conflict) => conflict.path)).toEqual(["Notes.md", "notes.md"]);
    }
  });

  it("keeps a renamed file whose new name differs only in case from a removed one", () => {
    // The turn removed Notes.md and renamed other.md to notes.md: one name to macOS and Windows.
    const planFor = (otherOid: string | null) =>
      buildSelectiveRevertPlan({
        entries: [
          entry({ path: "Notes.md", toOid: null }),
          entry({ path: "notes.md", fromOid: null, toOid: "other-oid" }),
          entry({ path: "other.md", fromOid: "other-oid", toOid: null }),
        ],
        attributedPaths: new Set(["notes.md", "other.md"]),
        contestedPaths: new Set(),
        worktreeStates: new Map<string, WorktreePathState>([
          ["Notes.md", { path: "Notes.md", kind: "file", oid: "other-oid", fileId: "file-1" }],
          ["notes.md", { path: "notes.md", kind: "file", oid: "other-oid", fileId: "file-1" }],
          fileState("other.md", otherOid),
        ]),
        renamedFrom: new Map([["notes.md", "other.md"]]),
      });

    expect(planFor("foreign-oid")).toMatchObject({ restorePaths: [], deletePaths: [] });
    expect(planFor(null)).toMatchObject({
      restorePaths: ["Notes.md", "other.md"],
      deletePaths: ["notes.md"],
      conflicts: [],
    });
  });

  it("matches attribution across path separator and case differences", () => {
    const plan = buildSelectiveRevertPlan({
      entries: [entry({ path: "src/App.ts" })],
      attributedPaths: new Set([normalizeCheckpointFilePath("src\\app.ts")]),
      contestedPaths: new Set(),
      worktreeStates: new Map([fileState("src/App.ts", "expected-oid")]),
    });

    expect(plan.restorePaths).toEqual(["src/App.ts"]);
  });
});

describe("pathsReportedEdited", () => {
  const edit = (data: unknown, status = "completed", itemType = "file_change") => ({
    kind: "tool.completed",
    payload: { itemType, status, data },
  });

  it("finds the edited files wherever an agent names them", () => {
    const root = NodePath.resolve("/repo");
    const inRepo = (name: string) => NodePath.join(root, name);
    const activities = [
      // Codex
      edit({
        item: {
          changes: [
            { path: inRepo("old.ts"), kind: { type: "update", move_path: inRepo("new.ts") } },
          ],
        },
      }),
      // Claude, which gives no line counts for a new file
      edit({ toolName: "Write", input: { file_path: inRepo("src/made.ts") } }),
      // OpenCode, Muse, Pi, Cursor
      edit({ changes: [{ path: "src/patched.ts", kind: "update" }] }),
      // ACP agents
      edit({ kind: "edit", content: [{ type: "diff", path: inRepo("acp.ts"), newText: "" }] }),
      edit({ kind: "delete", locations: [{ path: inRepo("removed.ts") }] }),
      // None of these is an edit the agent finished.
      edit({ changes: [{ path: "failed.ts" }] }, "failed"),
      edit({ command: "rm ran.ts", path: "ran.ts" }, "completed", "command_execution"),
      { ...edit({ changes: [{ path: "started.ts" }] }), kind: "tool.updated" },
      // What the app itself lists after a turn: every file that changed.
      edit({ files: [{ path: "draft.txt" }] }),
    ];
    expect([...pathsReportedEdited(activities, [root])].toSorted()).toEqual([
      "acp.ts",
      "new.ts",
      "old.ts",
      "removed.ts",
      "src/made.ts",
      "src/patched.ts",
    ]);
  });
});

describe("groupRenamedPaths", () => {
  it("keeps every name of a renamed file in one choice, and other files apart", () => {
    expect(
      groupRenamedPaths(
        ["NOTES.md", "a.md", "c.md", "new.md", "notes.md"],
        [
          ["a.md", "b.md"],
          ["b.md", "c.md"],
          ["already-back.md", "new.md"],
        ],
      ),
    ).toEqual([["NOTES.md"], ["a.md", "c.md"], ["new.md"], ["notes.md"]]);
  });
});

describe("attributedPathsForTurnRange", () => {
  it("collects normalized paths within the half-open turn range", () => {
    const attributed = attributedPathsForTurnRange({
      checkpoints: [
        { checkpointTurnCount: 1, files: [{ path: "before.ts" }] },
        { checkpointTurnCount: 2, files: [{ path: "src\\Mixed.ts" }] },
        { checkpointTurnCount: 3, files: [{ path: "third.ts" }] },
        { checkpointTurnCount: 4, files: [{ path: "after.ts" }] },
      ],
      afterTurnCount: 1,
      throughTurnCount: 3,
    });

    expect(attributed).toEqual(new Set(["src/mixed.ts", "third.ts"]));
  });
});

describe("renamesInUndoneTurns", () => {
  const oldNames = (
    paths: ReadonlyArray<string>,
    turns: ReadonlyArray<Record<string, string>>,
    { contested = [] as string[], likely = {} as Record<string, string> } = {},
  ) =>
    Object.fromEntries(
      renamesInUndoneTurns({
        entries: paths.map((path) => ({ path })),
        contestedPaths: new Set(contested),
        undone: turns.map((renames, index) => ({
          checkpointTurnCount: index + 1,
          files: Object.entries(renames).map(([path, previousPath]) => ({ path, previousPath })),
        })),
        likely: Object.entries(likely).map(([path, previousPath]) => ({ path, previousPath })),
      }),
    );

  it("follows a file through the turns to the name it had before them", () => {
    const turns = [{ "b.ts": "a.ts" }, { "c.ts": "b.ts" }];
    expect(oldNames(["a.ts", "c.ts"], turns)).toEqual({ "c.ts": "a.ts" });
    // What was changed under the middle name is in no snapshot the undo restores.
    expect(oldNames(["a.ts", "c.ts"], turns, { contested: ["b.ts"] })).toEqual({ "c.ts": "b.ts" });
    // The turns made this file themselves, so it had no name before them.
    expect(oldNames(["c.ts"], [{ "c.ts": "b.ts" }])).toEqual({});
  });

  it("does not mix up renames of one turn when one takes the name another frees", () => {
    // Told apart only by case, which attribution ignores.
    expect(
      oldNames(["A.ts", "B.ts", "a.ts", "z.ts"], [{ "a.ts": "B.ts", "z.ts": "A.ts" }]),
      // On most Macs and PCs A.ts and a.ts are one place, so A.ts waits for B.ts too.
    ).toEqual({ "A.ts": "B.ts", "a.ts": "B.ts", "z.ts": "A.ts" });
  });

  it("finds an old name that was recorded with other separators or case", () => {
    expect(oldNames(["Old/Name.ts", "new.ts"], [{ "new.ts": "old\\name.ts" }])).toEqual({
      "new.ts": "Old/Name.ts",
    });
  });

  it("goes by what git finds only where the turns recorded nothing", () => {
    expect(
      oldNames(["a.ts", "b.ts", "c.ts", "d.ts"], [{ "c.ts": "a.ts" }], {
        likely: { "c.ts": "b.ts", "d.ts": "b.ts" },
      }),
    ).toEqual({ "c.ts": "a.ts", "d.ts": "b.ts" });
  });
});

describe("versionBeforeTurns", () => {
  const turn = (count: number, fromOid: string | null, toOid: string | null) => ({
    entry: entry({ path: "a.ts", fromOid, toOid }),
    before: `before-${count}`,
    after: `after-${count}`,
  });

  it("finds what someone else had put in a file before a turn deleted it", () => {
    const [first, second] = [turn(1, "old", "agent"), turn(2, "agent and user", null)];
    expect(versionBeforeTurns(null, [second, first])).toEqual({
      commit: "before-2",
      oid: "agent and user",
      earlierEdits: [first],
    });
    // Two turns in a row, with nothing in between: before both.
    expect(versionBeforeTurns(null, [turn(3, "b", null), turn(2, "a", "b"), first])).toEqual({
      commit: "before-2",
      oid: "a",
      earlierEdits: [first],
    });
    // An earlier turn whose snapshots are gone can't be taken out of it.
    expect(versionBeforeTurns(null, [second, null])).toMatchObject({ earlierEdits: [null] });
  });

  it("goes only by turns that left the file as it is now", () => {
    expect(versionBeforeTurns("changed since", [turn(2, "user", null)])).toBeNull();
    expect(versionBeforeTurns(null, [turn(1, "old", "agent")])).toBeNull();
    expect(versionBeforeTurns(null, [null, turn(1, "old", null)])).toBeNull();
    const link = { ...turn(1, "old", null), entry: { ...turn(1, "old", null).entry } };
    expect(
      versionBeforeTurns(null, [{ ...link, entry: { ...link.entry, hasUnsupportedMode: true } }]),
    ).toBeNull();
  });

  it("stops where someone made the file executable between two turns", () => {
    const first = turn(1, "old", "agent");
    const second = turn(2, "agent", null);
    const plain = { ...first, entry: { ...first.entry, fromMode: "100644", toMode: "100644" } };
    const deleted = { ...second, entry: { ...second.entry, fromMode: "100755", toMode: "000000" } };
    expect(versionBeforeTurns(null, [deleted, plain])).toEqual({
      commit: "before-2",
      oid: "agent",
      earlierEdits: [plain],
    });
  });

  it("says when there was no file before", () => {
    expect(versionBeforeTurns("agent", [turn(2, null, "agent")])).toMatchObject({ oid: null });
  });
});
