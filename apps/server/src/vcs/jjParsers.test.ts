import { describe, expect, it } from "vitest";

import {
  JJ_FIELD_SEP,
  JJ_LIST_SEP,
  JJ_RECORD_SEP,
  JJ_ROOT_COMMIT_ID,
  JJ_SUBLIST_SEP,
  escapeJjStringLiteral,
  jjLiteralFilePattern,
  jjLocalBookmarkRevset,
  jjRemoteBookmarkRevset,
  normalizeJjTimestamp,
  normalizeRefNameForJj,
  parseJjBookmarkList,
  parseJjCommitSnapshots,
  parseJjDiffSummaryToWorkingTree,
  parseJjGitDiffToWorkingTree,
  parseJjRemoteList,
  parseJjResolveList,
  parseJjWorkspaceList,
  parseJjWorkspaceListPlain,
  selectActiveJjBookmark,
  toJjRevset,
  toVcsCommitGraphCommit,
} from "./jjParsers.ts";

describe("jjParsers", () => {
  it("quotes revsets safely for special characters and translates remote refs", () => {
    expect(escapeJjStringLiteral('feat/"a"\\b')).toBe('feat/\\"a\\"\\\\b');
    expect(jjLocalBookmarkRevset("feat-1/sub")).toBe('bookmarks(exact:"feat-1/sub")');
    expect(jjRemoteBookmarkRevset("feat-1", "origin")).toBe(
      'remote_bookmarks(exact:"feat-1", exact:"origin")',
    );
    expect(toJjRevset("origin/feat/login", ["origin", "upstream"])).toBe(
      'remote_bookmarks(exact:"feat/login", exact:"origin")',
    );
    expect(toJjRevset("feat/login@upstream", ["origin", "upstream"])).toBe(
      'remote_bookmarks(exact:"feat/login", exact:"upstream")',
    );
    expect(toJjRevset("feat-with-dash", ["origin"])).toBe('"feat-with-dash"');
    expect(toJjRevset("a".repeat(40), ["origin"])).toBe("a".repeat(40));
    expect(toJjRevset("trunk()", ["origin"])).toBe("trunk()");
    expect(toJjRevset("refs/remotes/origin/feat/login", ["origin"])).toBe(
      'remote_bookmarks(exact:"feat/login", exact:"origin")',
    );
    expect(toJjRevset("refs/remotes/team/upstream/main", ["origin", "team/upstream"])).toBe(
      'remote_bookmarks(exact:"main", exact:"team/upstream")',
    );
    expect(toJjRevset("refs/heads/feat/login", ["origin"])).toBe('bookmarks(exact:"feat/login")');
    expect(toJjRevset("refs/tags/v1.0.0", ["origin"])).toBe('tags(exact:"v1.0.0")');
    expect(jjLiteralFilePattern("./src/~foo:bar (1).ts")).toBe('root-file:"src/~foo:bar (1).ts"');

    expect(normalizeRefNameForJj("refs/remotes/origin/feat/a", ["origin"])).toEqual({
      kind: "remote",
      remote: "origin",
      bookmark: "feat/a",
    });
    expect(normalizeRefNameForJj("origin/feat/a", ["origin"])).toEqual({
      kind: "remote",
      remote: "origin",
      bookmark: "feat/a",
    });
    expect(normalizeRefNameForJj("refs/heads/feat/a", ["origin"])).toEqual({
      kind: "local",
      name: "feat/a",
    });
  });

  it("parses remote lists and normalizes jj timestamps", () => {
    expect(
      parseJjRemoteList(
        "origin https://github.com/acme/app.git\nupstream git@github.com:org/app.git\n",
      ),
    ).toEqual([
      { name: "origin", url: "https://github.com/acme/app.git" },
      { name: "upstream", url: "git@github.com:org/app.git" },
    ]);
    expect(normalizeJjTimestamp("2026-09-01 12:34:56.000 -05:00")).toBe("2026-09-01T17:34:56.000Z");
  });

  it("parses commit snapshots, filters synthetic git/* remotes, and strips root parent", () => {
    const record = [
      "a".repeat(40),
      "k".repeat(32),
      `${"b".repeat(40)} ${JJ_ROOT_COMMIT_ID}`,
      "0 0",
      `main${JJ_LIST_SEP}feat/x${JJ_SUBLIST_SEP}`,
      "wip",
      `git/wip${JJ_LIST_SEP}origin/wip`,
      "v1.0.0",
      "Will",
      "2026-09-01 10:00:00.000 +00:00",
      "0",
      "1",
      "0",
      "1",
      "Add jj support\n\nBody line",
    ].join(JJ_FIELD_SEP);

    const parsed = parseJjCommitSnapshots(`${record}${JJ_RECORD_SEP}`);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      commitId: "a".repeat(40),
      changeId: "k".repeat(32),
      parents: ["b".repeat(40)],
      parentConflicts: [false, false],
      parentLocalBookmarks: [["main", "feat/x"], []],
      localBookmarks: ["wip"],
      remoteBookmarks: ["origin/wip"],
      tags: ["v1.0.0"],
      authorName: "Will",
      committedAt: "2026-09-01T10:00:00.000Z",
      isEmpty: false,
      hasConflict: true,
      isImmutable: false,
      isWorkingCopy: true,
      description: "Add jj support\n\nBody line",
    });
  });

  it("parses bookmarks (skipping synthetic @git remote) and workspaces", () => {
    const bookmarksStdout = [
      ["main", "", "1", "0", "0", "a".repeat(40), "0"].join(JJ_FIELD_SEP),
      ["main", "git", "1", "0", "1", "a".repeat(40), "0"].join(JJ_FIELD_SEP),
      ["main", "origin", "1", "0", "1", "a".repeat(40), "0"].join(JJ_FIELD_SEP),
      ["feat/a", "", "1", "0", "0", "b".repeat(40), "1"].join(JJ_FIELD_SEP),
    ].join(JJ_RECORD_SEP);

    const bookmarks = parseJjBookmarkList(`${bookmarksStdout}${JJ_RECORD_SEP}`);
    expect(bookmarks).toHaveLength(3);
    expect(bookmarks.some((b) => b.remote === "git")).toBe(false);
    expect(bookmarks[2]).toMatchObject({
      name: "feat/a",
      remote: null,
      isCurrentWorkingCopy: true,
    });

    const workspacesStdout = [
      ["default", "/repo", "1", "a".repeat(40), `main${JJ_LIST_SEP}feat/a`, ""].join(JJ_FIELD_SEP),
      ["ws-2", "", "0", "b".repeat(40), "", "feat/b"].join(JJ_FIELD_SEP),
    ].join(JJ_RECORD_SEP);
    const workspaces = parseJjWorkspaceList(`${workspacesStdout}${JJ_RECORD_SEP}`);
    expect(workspaces).toEqual([
      {
        name: "default",
        root: "/repo",
        isCurrent: true,
        commitId: "a".repeat(40),
        localBookmarks: ["main", "feat/a"],
        parentLocalBookmarks: [],
      },
      {
        name: "ws-2",
        root: null,
        isCurrent: false,
        commitId: "b".repeat(40),
        localBookmarks: [],
        parentLocalBookmarks: ["feat/b"],
      },
    ]);

    const plainWorkspaces = parseJjWorkspaceListPlain(
      "default: qpvuntsm a1b2c3d4 main | (empty)\nws-feat: kkkkkkkk deadbeef feat/x | WIP\n",
      "deadbeef" + "0".repeat(32),
    );
    expect(plainWorkspaces).toEqual([
      {
        name: "default",
        root: null,
        isCurrent: false,
        commitId: "a1b2c3d4",
        localBookmarks: [],
        parentLocalBookmarks: [],
      },
      {
        name: "ws-feat",
        root: null,
        isCurrent: true,
        commitId: "deadbeef",
        localBookmarks: [],
        parentLocalBookmarks: [],
      },
    ]);
  });

  it("parses jj diff --git and --summary into working tree status", () => {
    const gitDiff = [
      "diff --git a/src/new.ts b/src/new.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/new.ts",
      "@@ -0,0 +1,2 @@",
      "+export const a = 1;",
      "+export const b = 2;",
      "diff --git a/src/old.ts b/src/renamed.ts",
      "rename from src/old.ts",
      "rename to src/renamed.ts",
      "--- a/src/old.ts",
      "+++ b/src/renamed.ts",
      "@@ -1,1 +1,1 @@",
      "-old",
      "+new",
      "diff --git a/src/gone.ts b/src/gone.ts",
      "deleted file mode 100644",
      "--- a/src/gone.ts",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-bye",
    ].join("\n");

    const tree = parseJjGitDiffToWorkingTree(gitDiff);
    expect(tree.insertions).toBe(3);
    expect(tree.deletions).toBe(2);
    expect(tree.files).toEqual([
      {
        path: "src/new.ts",
        indexStatus: null,
        worktreeStatus: "added",
        insertions: 2,
        deletions: 0,
        stagedInsertions: 0,
        stagedDeletions: 0,
        unstagedInsertions: 2,
        unstagedDeletions: 0,
      },
      {
        path: "src/renamed.ts",
        originalPath: "src/old.ts",
        indexStatus: null,
        worktreeStatus: "renamed",
        insertions: 1,
        deletions: 1,
        stagedInsertions: 0,
        stagedDeletions: 0,
        unstagedInsertions: 1,
        unstagedDeletions: 1,
      },
      {
        path: "src/gone.ts",
        indexStatus: null,
        worktreeStatus: "deleted",
        insertions: 0,
        deletions: 1,
        stagedInsertions: 0,
        stagedDeletions: 0,
        unstagedInsertions: 0,
        unstagedDeletions: 1,
      },
    ]);

    const summary = parseJjDiffSummaryToWorkingTree(
      "A src/a.ts\nM src/b.ts\nD src/c.ts\nR src/{old.ts => new.ts}\n",
    );
    expect(summary.files.map((f) => [f.worktreeStatus, f.path, f.originalPath])).toEqual([
      ["added", "src/a.ts", undefined],
      ["modified", "src/b.ts", undefined],
      ["deleted", "src/c.ts", undefined],
      ["renamed", "src/new.ts", "src/old.ts"],
    ]);

    const trickyDiff = [
      "diff --git a/dir b/file.ts b/dir b/file.ts",
      "--- a/dir b/file.ts",
      "+++ b/dir b/file.ts",
      "@@ -1,2 +1,2 @@",
      "--- old yaml separator",
      "+++ new heading",
    ].join("\n");
    const trickyTree = parseJjGitDiffToWorkingTree(trickyDiff);
    expect(trickyTree.files).toHaveLength(1);
    expect(trickyTree.files[0]).toMatchObject({
      path: "dir b/file.ts",
      insertions: 1,
      deletions: 1,
    });

    expect(
      parseJjResolveList(
        "src/app.ts    2-sided conflict\ndir with spaces/file.md    3-sided conflict including 1 deletion\n",
      ),
    ).toEqual(["src/app.ts", "dir with spaces/file.md"]);

    const graphCommit = toVcsCommitGraphCommit(
      parseJjCommitSnapshots(
        [
          "c".repeat(40),
          "z".repeat(32),
          "b".repeat(40),
          "0",
          "",
          "main",
          `origin/main${JJ_LIST_SEP}gitlab/main`,
          "v2.0.0",
          "Will",
          "2026-09-01 10:00:00.000 +00:00",
          "0",
          "0",
          "0",
          "0",
          "Release v2",
        ].join(JJ_FIELD_SEP) + JJ_RECORD_SEP,
      )[0]!,
    );
    expect(graphCommit.refs).toEqual([
      "main",
      "refs/remotes/origin/main",
      "refs/remotes/gitlab/main",
      "refs/tags/v2.0.0",
    ]);
  });

  it("preserves explicit active bookmark hint when multiple bookmarks share @-", () => {
    expect(
      selectActiveJjBookmark({
        bookmarksOnWorkingCopy: [],
        bookmarksOnParent: ["main", "feat/login"],
        recordedActiveBookmark: "feat/login",
        defaultBookmarkName: "main",
      }),
    ).toEqual({ bookmark: "feat/login", position: "parent" });

    // Without hint, prefers non-default over default when both sit on @-.
    expect(
      selectActiveJjBookmark({
        bookmarksOnWorkingCopy: [],
        bookmarksOnParent: ["main", "feat/login"],
        recordedActiveBookmark: null,
        defaultBookmarkName: "main",
      }),
    ).toEqual({ bookmark: "feat/login", position: "parent" });

    // Explicit `main` hint wins even when a feature bookmark shares @-.
    expect(
      selectActiveJjBookmark({
        bookmarksOnWorkingCopy: [],
        bookmarksOnParent: ["main", "feat/login"],
        recordedActiveBookmark: "main",
        defaultBookmarkName: "main",
      }),
    ).toEqual({ bookmark: "main", position: "parent" });
  });
});
