// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";
import { afterEach, describe, expect, it } from "vitest";

import * as ProcessRunner from "../processRunner.ts";
import * as JjVcsWorkflow from "./JjVcsWorkflow.ts";
import {
  readJjWorkspaceActiveBookmarkSync,
  recordJjWorkspacePathSync,
  writeJjWorkspaceActiveBookmarkSync,
} from "./jjLayout.ts";
import { JJ_FIELD_SEP, JJ_LIST_SEP, JJ_RECORD_SEP, JJ_SUBLIST_SEP } from "./jjParsers.ts";
import * as VcsProcess from "./VcsProcess.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createPureJjFixture(): {
  root: string;
  jjRepoDir: string;
  backingGitDir: string;
} {
  const root = makeTempDir("jj-wf-pure-");
  const jjRepoDir = NodePath.join(root, ".jj", "repo");
  const storeDir = NodePath.join(jjRepoDir, "store");
  const backingGitDir = NodePath.join(storeDir, "git");
  NodeFS.mkdirSync(NodePath.join(root, ".jj", "working_copy"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(jjRepoDir, "op_heads", "heads"), { recursive: true });
  NodeFS.mkdirSync(backingGitDir, { recursive: true });
  execFileSync("git", ["init", "--bare", "--quiet"], { cwd: backingGitDir });
  NodeFS.writeFileSync(NodePath.join(storeDir, "git_target"), "git", "utf8");
  return { root, jjRepoDir, backingGitDir };
}

function createSecondaryWorkspace(mainJjRepoDir: string): string {
  const wsRoot = makeTempDir("jj-wf-secondary-");
  NodeFS.mkdirSync(NodePath.join(wsRoot, ".jj", "working_copy"), { recursive: true });
  const rel = NodePath.relative(NodePath.join(wsRoot, ".jj"), mainJjRepoDir);
  NodeFS.writeFileSync(NodePath.join(wsRoot, ".jj", "repo"), rel, "utf8");
  return wsRoot;
}

const okOut = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const errOut = (stderr: string, exitCode = 1): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(exitCode),
  stdout: "",
  stderr,
  stdoutTruncated: false,
  stderrTruncated: false,
});

/** `jj workspace add`, which makes the workspace's folder but not the one around it. */
function addWorkspaceLikeJj(target: string, jjRepoDir: string): VcsProcess.VcsProcessOutput {
  if (!NodeFS.existsSync(NodePath.dirname(target))) {
    return errOut(
      `Error: Cannot access ${target}\nCaused by: No such file or directory (os error 2)\n`,
    );
  }
  NodeFS.mkdirSync(NodePath.join(target, ".jj", "working_copy"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(target, ".jj", "repo"),
    NodePath.relative(NodePath.join(target, ".jj"), jjRepoDir),
    "utf8",
  );
  return okOut("");
}

function makeCommitRecord(opts: {
  commitId: string;
  changeId?: string;
  parents?: string[];
  parentConflicts?: boolean[];
  parentLocalBookmarks?: string[][];
  localBookmarks?: string[];
  remoteBookmarks?: string[];
  tags?: string[];
  isEmpty?: boolean;
  hasConflict?: boolean;
  description?: string;
}): string {
  return (
    [
      opts.commitId,
      opts.changeId ?? "k".repeat(32),
      (opts.parents ?? []).join(" "),
      (opts.parentConflicts ?? (opts.parents ?? []).map(() => false))
        .map((c) => (c ? "1" : "0"))
        .join(" "),
      (opts.parentLocalBookmarks ?? []).map((list) => list.join(JJ_LIST_SEP)).join(JJ_SUBLIST_SEP),
      (opts.localBookmarks ?? []).join(JJ_LIST_SEP),
      (opts.remoteBookmarks ?? []).join(JJ_LIST_SEP),
      (opts.tags ?? []).join(JJ_LIST_SEP),
      "Will",
      "2026-09-01 10:00:00.000 +00:00",
      opts.isEmpty ? "1" : "0",
      opts.hasConflict ? "1" : "0",
      "0",
      "1",
      opts.description ?? "",
    ].join(JJ_FIELD_SEP) + JJ_RECORD_SEP
  );
}

function makeWorkflowLayer(
  jjHandler: (input: VcsProcess.VcsProcessInput) => VcsProcess.VcsProcessOutput,
) {
  const hybridVcsProcess = Layer.effect(
    VcsProcess.VcsProcess,
    Effect.gen(function* () {
      const real = yield* VcsProcess.VcsProcess;
      return VcsProcess.VcsProcess.of({
        run: (input) =>
          input.command === "jj" ? Effect.sync(() => jjHandler(input)) : real.run(input),
      });
    }),
  ).pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(ProcessRunner.layer),
    Layer.provide(NodeServices.layer),
  );

  return JjVcsWorkflow.layer.pipe(
    Layer.provide(hybridVcsProcess),
    Layer.provide(NodeServices.layer),
  );
}

afterEach(() => {
  while (tempDirs.length > 0) {
    NodeFS.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("JjVcsWorkflow", () => {
  it("reports pushable bookmark tip SHA (not @ SHA), honors active bookmark hint, and tracks ahead/behind on bookmark", async () => {
    const { root, jjRepoDir } = createPureJjFixture();
    writeJjWorkspaceActiveBookmarkSync(jjRepoDir, "default", "feat/login");

    const parentSha = "a".repeat(40);
    const wcSha = "b".repeat(40);
    const remoteSha = "a".repeat(40);

    const layer = makeWorkflowLayer((input) => {
      const sub = input.args.filter((a) => !a.startsWith("--color") && !a.startsWith("--no-pager"));
      if (sub[0] === "git" && sub[1] === "remote" && sub[2] === "list") {
        return okOut("origin https://github.com/acme/app.git\n");
      }
      if (sub[0] === "workspace" && sub[1] === "list") {
        return okOut(["default", root, "1", wcSha, ""].join(JJ_FIELD_SEP) + JJ_RECORD_SEP);
      }
      if (sub[0] === "bookmark" && sub[1] === "list") {
        return okOut(
          [
            ["main", "", "1", "0", "0", parentSha, "0"].join(JJ_FIELD_SEP),
            ["feat/login", "", "1", "0", "0", parentSha, "0"].join(JJ_FIELD_SEP),
            ["feat/login", "origin", "1", "0", "1", remoteSha, "0"].join(JJ_FIELD_SEP),
          ].join(JJ_RECORD_SEP) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "log") {
        const revIndex = sub.indexOf("-r");
        const rev = revIndex >= 0 ? sub[revIndex + 1] : "";
        if (rev === "@") {
          return okOut(
            makeCommitRecord({
              commitId: wcSha,
              parents: [parentSha],
              parentLocalBookmarks: [["main", "feat/login"]],
              isEmpty: false,
            }),
          );
        }
        if (rev === "trunk()") {
          return okOut(makeCommitRecord({ commitId: parentSha, localBookmarks: ["main"] }));
        }
        // Revset counts on bookmark (identical to trunk & origin -> 0)
        return okOut("");
      }
      if (sub[0] === "diff" && sub[1] === "--git") {
        return okOut("diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n");
      }
      return okOut("");
    });

    const workflow = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* JjVcsWorkflow.JjVcsWorkflow;
      }).pipe(Effect.provide(layer)),
    );

    const local = await Effect.runPromise(workflow.statusDetailsLocal(root));
    expect(local.isRepo).toBe(true);
    expect(local.vcsKind).toBe("jj");
    expect(local.branch).toBe("feat/login");
    expect(local.isDefaultBranch).toBe(false);
    // Uses bookmark target SHA (`parentSha`), NOT working-copy SHA (`wcSha`).
    expect(local.headSha).toBe(parentSha);
    expect(local.hasWorkingTreeChanges).toBe(true);
    expect(local.jj?.bookmarksOnParent).toEqual(["main", "feat/login"]);

    const remote = await Effect.runPromise(workflow.statusDetailsRemote(root));
    expect(remote.hasUpstream).toBe(true);
    expect(remote.upstreamRef).toBe("origin/feat/login");
    expect(remote.aheadOfDefaultCount).toBe(0);
  });

  it("refuses non-fast-forward ordinary push with structured pushRejected and auto-tracks new bookmarks", async () => {
    const { root } = createPureJjFixture();
    const localSha = "1".repeat(40);
    const remoteSha = "2".repeat(40);
    const jjCalls: string[][] = [];
    let hasRemoteBookmark = true;
    let firstPushAttempt = true;

    const layer = makeWorkflowLayer((input) => {
      const sub = input.args.filter((a) => !a.startsWith("--color") && !a.startsWith("--no-pager"));
      jjCalls.push(sub);
      if (sub[0] === "git" && sub[1] === "remote" && sub[2] === "list") {
        return okOut("origin https://github.com/acme/app.git\n");
      }
      if (sub[0] === "workspace" && sub[1] === "list") {
        return okOut(["default", root, "1", localSha, "feat/x"].join(JJ_FIELD_SEP) + JJ_RECORD_SEP);
      }
      if (sub[0] === "bookmark" && sub[1] === "list") {
        const rows = [
          ["main", "", "1", "0", "0", "0".repeat(40), "0"].join(JJ_FIELD_SEP),
          ["feat/x", "", "1", "0", "0", localSha, "1"].join(JJ_FIELD_SEP),
          ...(hasRemoteBookmark
            ? [["feat/x", "origin", "1", "0", "1", remoteSha, "0"].join(JJ_FIELD_SEP)]
            : []),
        ];
        return okOut(rows.join(JJ_RECORD_SEP) + JJ_RECORD_SEP);
      }
      if (sub[0] === "log") {
        const rev = sub[sub.indexOf("-r") + 1] ?? "";
        if (rev === "@") {
          return okOut(makeCommitRecord({ commitId: localSha, localBookmarks: ["feat/x"] }));
        }
        if (rev === "trunk()") {
          return okOut(makeCommitRecord({ commitId: "3".repeat(40), localBookmarks: ["main"] }));
        }
        // Simulate behindCount = 1 when checking remote not ancestor of local
        if (rev.includes("remote_bookmarks")) {
          return okOut("1\n");
        }
        return okOut("");
      }
      if (sub[0] === "git" && sub[1] === "push") {
        if (firstPushAttempt) {
          firstPushAttempt = false;
          return errOut(
            "Error: Refusing to create new remote bookmark feat/x\nHint: Run `jj bookmark track feat/x --remote=origin`",
          );
        }
        return okOut("Changes to push to origin:\n  Add bookmark feat/x\n");
      }
      if (sub[0] === "bookmark" && sub[1] === "track") {
        return okOut("");
      }
      return okOut("");
    });

    const workflow = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* JjVcsWorkflow.JjVcsWorkflow;
      }).pipe(Effect.provide(layer)),
    );

    // 1. Ordinary push when remote diverged MUST be rejected with structured pushRejected (never calls `jj git push`).
    const nonFfExit = await Effect.runPromiseExit(workflow.pushCurrentBranch(root, "feat/x"));
    expect(Exit.isFailure(nonFfExit)).toBe(true);
    expect(jjCalls.some((args) => args[0] === "git" && args[1] === "push")).toBe(false);

    // 2. New untracked bookmark auto-tracks on "Refusing to create new remote bookmark" and succeeds.
    hasRemoteBookmark = false;
    jjCalls.length = 0;
    const pushed = await Effect.runPromise(workflow.pushCurrentBranch(root, "feat/x"));
    expect(pushed.status).toBe("pushed");
    expect(pushed.setUpstream).toBe(true);
    expect(
      jjCalls.some(
        (args) =>
          args[0] === "bookmark" &&
          args[1] === "track" &&
          args[2] === "feat/x" &&
          args[3] === "--remote=origin",
      ),
    ).toBe(true);
  });

  it("untracks remote before deleting local bookmark, translates remote refs on switch, and advances bookmark on merge", async () => {
    const { root } = createPureJjFixture();
    const jjCalls: string[][] = [];
    let unmergedCount = 1;

    const layer = makeWorkflowLayer((input) => {
      const sub = input.args.filter((a) => !a.startsWith("--color") && !a.startsWith("--no-pager"));
      jjCalls.push(sub);
      if (sub[0] === "git" && sub[1] === "remote" && sub[2] === "list") {
        return okOut("origin https://github.com/acme/app.git\n");
      }
      if (sub[0] === "workspace" && sub[1] === "list") {
        return okOut(
          ["default", root, "1", "a".repeat(40), "feat/dest"].join(JJ_FIELD_SEP) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "bookmark" && sub[1] === "list") {
        return okOut(
          [
            ["feat/dest", "", "1", "0", "0", "a".repeat(40), "1"].join(JJ_FIELD_SEP),
            ["feat/old", "", "1", "0", "0", "b".repeat(40), "0"].join(JJ_FIELD_SEP),
            ["feat/old", "origin", "1", "0", "1", "b".repeat(40), "0"].join(JJ_FIELD_SEP),
          ].join(JJ_RECORD_SEP) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "log") {
        const rev = sub[sub.indexOf("-r") + 1] ?? "";
        if (rev === "@") {
          return okOut(
            makeCommitRecord({
              commitId: "a".repeat(40),
              localBookmarks: ["feat/dest"],
              isEmpty: false,
            }),
          );
        }
        if (rev.includes("~ ::(trunk() | remote_bookmarks())")) {
          return okOut(unmergedCount > 0 ? "1\n" : "");
        }
        return okOut("");
      }
      return okOut("");
    });

    const workflow = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* JjVcsWorkflow.JjVcsWorkflow;
      }).pipe(Effect.provide(layer)),
    );

    // Unmerged bookmark delete is refused.
    const unmergedExit = await Effect.runPromiseExit(
      workflow.deleteBranch({ cwd: root, branchName: "feat/old" }),
    );
    expect(Exit.isFailure(unmergedExit)).toBe(true);

    // Merged bookmark untrack happens BEFORE delete so remote bookmark is never deleted on push.
    unmergedCount = 0;
    jjCalls.length = 0;
    await Effect.runPromise(workflow.deleteBranch({ cwd: root, branchName: "feat/old" }));
    const untrackIdx = jjCalls.findIndex((c) => c[0] === "bookmark" && c[1] === "untrack");
    const deleteIdx = jjCalls.findIndex((c) => c[0] === "bookmark" && c[1] === "delete");
    expect(untrackIdx).toBeGreaterThanOrEqual(0);
    expect(deleteIdx).toBeGreaterThan(untrackIdx);

    // switchRef translates origin/topic -> remote_bookmarks(exact:"topic", exact:"origin")
    jjCalls.length = 0;
    const switched = await Effect.runPromise(
      workflow.switchRef({ cwd: root, refName: "origin/topic-1" }),
    );
    expect(switched.refName).toBeNull();
    expect(jjCalls).toContainEqual(["new", 'remote_bookmarks(exact:"topic-1", exact:"origin")']);

    // mergeRef creates merge commit AND advances destination bookmark to @
    jjCalls.length = 0;
    const merged = await Effect.runPromise(
      workflow.mergeRef({ cwd: root, refName: "origin/main" }),
    );
    expect(merged.refName).toBe("feat/dest");
    expect(
      jjCalls.some(
        (c) =>
          c[0] === "new" &&
          c[1] === "@" &&
          c[2] === 'remote_bookmarks(exact:"main", exact:"origin")',
      ),
    ).toBe(true);
    expect(jjCalls).toContainEqual(["bookmark", "set", "feat/dest", "-r", "@"]);
  });

  it("refuses deleting the main workspace even with force and snapshots dirty secondary workspaces before removal", async () => {
    const { root, jjRepoDir, backingGitDir } = createPureJjFixture();
    execFileSync("git", ["config", "core.autocrlf", "true"], { cwd: backingGitDir });
    const secondary = createSecondaryWorkspace(jjRepoDir);
    const wip = "export const wip = true;\r\n";
    NodeFS.writeFileSync(NodePath.join(secondary, "wip.ts"), wip, "utf8");
    NodeFS.writeFileSync(NodePath.join(secondary, "wip.bat"), "echo wip\n", "utf8");
    NodeFS.writeFileSync(
      NodePath.join(secondary, ".gitattributes"),
      "*.ts text\n*.bat text eol=crlf\n",
      "utf8",
    );
    const jjCalls: string[][] = [];
    let bookmarkTip = "b".repeat(40);
    const restored = new Map<string, string>();

    const layer = makeWorkflowLayer((input) => {
      const sub = input.args.filter((a) => !a.startsWith("--color") && !a.startsWith("--no-pager"));
      jjCalls.push(sub);
      if (sub[0] === "workspace" && sub[1] === "list") {
        const cwd = NodeFS.realpathSync.native(input.cwd);
        const isCurrent = (path: string) => (NodeFS.realpathSync.native(path) === cwd ? "1" : "0");
        const listed = [["default", root, isCurrent(root), "a".repeat(40), "main"]];
        if (NodeFS.existsSync(secondary)) {
          listed.push(["ws-feat", secondary, isCurrent(secondary), "b".repeat(40), "feat/ws"]);
        }
        for (const [name, path] of restored) {
          listed.push([name, path, isCurrent(path), "b".repeat(40), ""]);
        }
        return okOut(
          listed.map((fields) => fields.join(JJ_FIELD_SEP)).join(JJ_RECORD_SEP) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "bookmark" && sub[1] === "list") {
        return okOut(
          [
            ["main", "", "1", "0", "0", "a".repeat(40), "0"].join(JJ_FIELD_SEP),
            ["feat/ws", "", "1", "0", "0", bookmarkTip, "1"].join(JJ_FIELD_SEP),
          ].join(JJ_RECORD_SEP) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "log") {
        const rev = sub[sub.indexOf("-r") + 1] ?? "";
        if (rev === "@") {
          return okOut(makeCommitRecord({ commitId: "b".repeat(40), localBookmarks: ["feat/ws"] }));
        }
        return okOut("");
      }
      if (sub[0] === "diff" && sub[1] === "--git") {
        return okOut("diff --git a/wip.ts b/wip.ts\nnew file mode 100644\n@@ -0,0 +1 @@\n+wip\n");
      }
      if (sub[0] === "workspace" && sub[1] === "add") {
        restored.set(sub[4]!, sub[2]!);
        return addWorkspaceLikeJj(sub[2]!, jjRepoDir);
      }
      if (sub[0] === "bookmark" && sub[1] === "create" && sub[2] === "feat/ws") {
        return errOut("Error: Bookmark already exists: feat/ws");
      }
      return okOut("");
    });

    const workflow = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* JjVcsWorkflow.JjVcsWorkflow;
      }).pipe(Effect.provide(layer)),
    );

    // Refuses removing main workspace even with force: true
    const mainExit = await Effect.runPromiseExit(
      workflow.removeWorktree({ cwd: root, path: root, force: true }),
    );
    expect(Exit.isFailure(mainExit)).toBe(true);
    expect(NodeFS.existsSync(root)).toBe(true);

    // Refuses removing dirty secondary workspace without force
    const dirtyExit = await Effect.runPromiseExit(
      workflow.removeWorktree({ cwd: root, path: secondary, force: false }),
    );
    expect(Exit.isFailure(dirtyExit)).toBe(true);
    expect(NodeFS.existsSync(secondary)).toBe(true);

    // With force: true, saves recovery snapshot in backing git store, forgets workspace, removes directory
    await Effect.runPromise(
      workflow.removeWorktree({ cwd: root, path: secondary, force: true, saveSnapshot: true }),
    );
    expect(NodeFS.existsSync(secondary)).toBe(false);
    expect(jjCalls).toContainEqual(["workspace", "forget", "ws-feat"]);

    const snapshots = await Effect.runPromise(workflow.listWorktreeSnapshots({ cwd: root }));
    expect(snapshots.snapshots).toHaveLength(1);
    expect(snapshots.snapshots[0]?.branch).toBe("feat/ws");
    expect(snapshots.snapshots[0]?.hasWorkingTreeChanges).toBe(true);

    // The snapshot brings its files back byte for byte, whatever .gitattributes says,
    // on the bookmark that removing the workspace kept.
    const { refName } = snapshots.snapshots[0]!;
    const restore = async (branch?: string) => {
      const path = NodePath.join(makeTempDir("jj-restored-"), "ws");
      jjCalls.length = 0;
      const { worktree } = await Effect.runPromise(
        workflow.restoreWorktreeSnapshot({
          cwd: root,
          refName,
          path,
          deleteSnapshot: false,
          ...(branch !== undefined ? { branch } : {}),
        }),
      );
      const add = jjCalls.find((call) => call[0] === "workspace" && call[1] === "add") ?? [];
      return {
        bookmark: worktree.refName,
        base: add[add.indexOf("-r") + 1],
        files: ["wip.ts", "wip.bat"].map((name) =>
          NodeFS.readFileSync(NodePath.join(path, name), "utf8"),
        ),
      };
    };
    const onIt = { bookmark: "feat/ws", base: "b".repeat(40), files: [wip, "echo wip\n"] };
    expect(await restore()).toEqual(onIt);
    const [restoredName = ""] = restored.keys();
    expect(readJjWorkspaceActiveBookmarkSync(jjRepoDir, restoredName)).toBe("feat/ws");

    // The restored workspace uses it now, so another one gets its own. So does one
    // whose bookmark has moved on.
    const onItsOwn = { ...onIt, bookmark: "feature/feat/ws-restored" };
    expect(await restore()).toEqual(onItsOwn);
    writeJjWorkspaceActiveBookmarkSync(jjRepoDir, restoredName, null);
    bookmarkTip = "c".repeat(40);
    expect(await restore()).toEqual(onItsOwn);
    await expect(restore("feat/ws")).rejects.toThrow("already exists on another commit");
    expect(jjCalls.some((call) => call[0] === "workspace" && call[1] === "add")).toBe(false);

    // One from before that was so does not say it is, and goes back the way Git took it.
    const git = (args: string[], input?: string) =>
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
        cwd: backingGitDir,
        encoding: "utf8",
        ...(input !== undefined ? { input } : {}),
      });
    const message = git(["show", "--no-patch", "--format=%B", refName]);
    const older = message.replace(/^Threadlines-Exact-Bytes: true\n/mu, "");
    expect(older).not.toBe(message);
    const commit = git(["commit-tree", `${refName}^{tree}`, "-F", "-"], older).trim();
    git(["update-ref", refName, commit]);
    expect((await restore()).files).toEqual([wip, "echo wip\r\n"]);
  });

  it("fails closed on revset errors, rebases @ when fetch fast-forwards a tracked parent bookmark, and lists parent-bookmark workspaces", async () => {
    const { root, jjRepoDir } = createPureJjFixture();
    const secondary = createSecondaryWorkspace(jjRepoDir);
    writeJjWorkspaceActiveBookmarkSync(jjRepoDir, "ws-parent", "feat/parent");

    const oldMainSha = "1".repeat(40);
    const newMainSha = "2".repeat(40);
    const wcSha = "3".repeat(40);
    let fetched = false;
    let revsetShouldFail = true;
    const jjCalls: string[][] = [];

    const layer = makeWorkflowLayer((input) => {
      const sub = input.args.filter((a) => !a.startsWith("--color") && !a.startsWith("--no-pager"));
      jjCalls.push(sub);
      if (sub[0] === "git" && sub[1] === "remote" && sub[2] === "list") {
        return okOut("origin https://github.com/acme/app.git\n");
      }
      if (sub[0] === "git" && sub[1] === "fetch") {
        fetched = true;
        return okOut("bookmark: main@origin [updated]\n");
      }
      if (sub[0] === "workspace" && sub[1] === "list") {
        // Expose parent bookmark `feat/parent` on ws-parent's `@-` (empty `@` bookmarks)
        return okOut(
          [
            ["default", root, "1", wcSha, "", "main"].join(JJ_FIELD_SEP),
            ["ws-parent", secondary, "0", "4".repeat(40), "", "feat/parent"].join(JJ_FIELD_SEP),
          ].join(JJ_RECORD_SEP) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "bookmark" && sub[1] === "list") {
        const mainTip = fetched ? newMainSha : oldMainSha;
        return okOut(
          [
            ["main", "", "1", "0", "0", mainTip, "0"].join(JJ_FIELD_SEP),
            ["main", "origin", "1", "0", "1", mainTip, "0"].join(JJ_FIELD_SEP),
            ["feat/parent", "", "1", "0", "0", oldMainSha, "0"].join(JJ_FIELD_SEP),
          ].join(JJ_RECORD_SEP) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "log") {
        const rev = sub[sub.indexOf("-r") + 1] ?? "";
        if (rev === "@") {
          return okOut(
            makeCommitRecord({
              commitId: wcSha,
              parents: [oldMainSha],
              // Once fetch fast-forwards `main` off `@-`, `@-` no longer has `main`.
              parentLocalBookmarks: fetched ? [[]] : [["main"]],
              isEmpty: true,
            }),
          );
        }
        if (rev === "trunk()") {
          return okOut(
            makeCommitRecord({
              commitId: fetched ? newMainSha : oldMainSha,
              localBookmarks: ["main"],
            }),
          );
        }
        if (revsetShouldFail) {
          return errOut("Error: Revset evaluation failed");
        }
        return okOut("");
      }
      return okOut("");
    });

    const workflow = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* JjVcsWorkflow.JjVcsWorkflow;
      }).pipe(Effect.provide(layer)),
    );

    // 1. Revset failure fails closed on deleteBranch (does NOT treat error as 0 unmerged commits).
    const failDelExit = await Effect.runPromiseExit(
      workflow.deleteBranch({ cwd: root, branchName: "feat/parent" }),
    );
    expect(Exit.isFailure(failDelExit)).toBe(true);
    expect(jjCalls.some((c) => c[0] === "bookmark" && c[1] === "delete")).toBe(false);

    // 2. listWorktrees surfaces bookmark sitting on `@-` for secondary workspace.
    const worktrees = await Effect.runPromise(workflow.listWorktrees({ cwd: root }));
    expect(worktrees.find((w) => w.branch === "feat/parent")).toBeDefined();

    // 3. pullCurrentBranch rebases `@` onto `main` when `jj git fetch` fast-forwards tracked `main` off `@-`.
    revsetShouldFail = false;
    jjCalls.length = 0;
    const pullRes = await Effect.runPromise(workflow.pullCurrentBranch({ cwd: root }));
    expect(pullRes.status).toBe("pulled");
    expect(pullRes.refName).toBe("main");
    expect(
      jjCalls.some(
        (c) =>
          c[0] === "rebase" &&
          c[1] === "-s" &&
          c[2] === "@" &&
          c[3] === "-d" &&
          c[4] === 'bookmarks(exact:"main")',
      ),
    ).toBe(true);
  });

  it("handles empty repos, conflicted files and parent conflicts, escaped partial commit -B, and rename discard", async () => {
    const { root } = createPureJjFixture();
    const jjCalls: string[][] = [];
    let mode: "empty-fresh" | "conflicted" | "parent-conflicted" | "renamed" = "empty-fresh";

    const layer = makeWorkflowLayer((input) => {
      const sub = input.args.filter((a) => !a.startsWith("--color") && !a.startsWith("--no-pager"));
      jjCalls.push(sub);
      if (sub[0] === "workspace" && sub[1] === "list") {
        return okOut(["default", root, "1", "a".repeat(40), ""].join(JJ_FIELD_SEP) + JJ_RECORD_SEP);
      }
      if (sub[0] === "bookmark" && sub[1] === "list") {
        if (mode === "empty-fresh") return okOut("");
        return okOut(
          [["feat/x", "", "1", "0", "0", "b".repeat(40), "0"].join(JJ_FIELD_SEP)].join(
            JJ_RECORD_SEP,
          ) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "log") {
        const rev = sub[sub.indexOf("-r") + 1] ?? "";
        if (rev === "@-") {
          return okOut(makeCommitRecord({ commitId: "c".repeat(40) }));
        }
        if (rev === "@") {
          if (mode === "empty-fresh") {
            return okOut(
              makeCommitRecord({ commitId: "a".repeat(40), parents: [], isEmpty: true }),
            );
          }
          if (mode === "conflicted") {
            return okOut(
              makeCommitRecord({
                commitId: "a".repeat(40),
                parents: ["b".repeat(40)],
                parentLocalBookmarks: [["feat/x"]],
                hasConflict: true,
              }),
            );
          }
          if (mode === "parent-conflicted") {
            return okOut(
              makeCommitRecord({
                commitId: "a".repeat(40),
                parents: ["b".repeat(40)],
                parentConflicts: [true],
                parentLocalBookmarks: [["feat/x"]],
                isEmpty: true,
                hasConflict: false,
              }),
            );
          }
          return okOut(
            makeCommitRecord({
              commitId: "a".repeat(40),
              parents: ["b".repeat(40)],
              parentLocalBookmarks: [["feat/x"]],
              isEmpty: false,
            }),
          );
        }
        return okOut("");
      }
      if (sub[0] === "resolve" && sub[1] === "--list") {
        return okOut(
          "src/conflict.ts    2-sided conflict\nsrc/empty-merge.ts    2-sided conflict\n",
        );
      }
      if (sub[0] === "diff" && sub[1] === "--git") {
        if (mode === "conflicted") {
          return okOut("diff --git a/src/conflict.ts b/src/conflict.ts\n@@ -1 +1 @@\n-a\n+b\n");
        }
        if (mode === "renamed") {
          return okOut(
            "diff --git a/src/old name.ts b/src/~new:name.ts\nrename from src/old name.ts\nrename to src/~new:name.ts\n",
          );
        }
        return okOut("");
      }
      return okOut("");
    });

    const workflow = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* JjVcsWorkflow.JjVcsWorkflow;
      }).pipe(Effect.provide(layer)),
    );

    // 1. Fresh empty repo reports headSha: null.
    const emptyStatus = await Effect.runPromise(workflow.statusDetailsLocal(root));
    expect(emptyStatus.headSha).toBeNull();

    // 2. Conflicted working copy marks existing diff files AND merge-only files as `unmerged`.
    mode = "conflicted";
    const conflictedStatus = await Effect.runPromise(workflow.statusDetailsLocal(root));
    expect(conflictedStatus.jj?.hasConflicts).toBe(true);
    expect(conflictedStatus.workingTree.files.map((f) => [f.path, f.worktreeStatus])).toEqual([
      ["src/conflict.ts", "unmerged"],
      ["src/empty-merge.ts", "unmerged"],
    ]);

    // 3. Conflicted parent bookmark keeps `hasConflicts: true` so Push stays blocked.
    mode = "parent-conflicted";
    const parentConflictedStatus = await Effect.runPromise(workflow.statusDetailsLocal(root));
    expect(parentConflictedStatus.jj?.hasConflicts).toBe(true);

    // 4. Scoped commit escapes paths with root-file:"..." and passes `-B` to advance bookmark.
    mode = "renamed";
    jjCalls.length = 0;
    await Effect.runPromise(
      workflow.commit(root, "Partial commit", "", { filePaths: ["src/~new:name.ts"] }),
    );
    expect(jjCalls).toContainEqual([
      "commit",
      "-m",
      "Partial commit",
      "--",
      'root-file:"src/~new:name.ts"',
    ]);
    expect(jjCalls).toContainEqual(["bookmark", "set", "-B", "feat/x", "-r", "@-"]);

    // 5. Discarding a renamed file restores BOTH the new path and its originalPath.
    jjCalls.length = 0;
    await Effect.runPromise(
      workflow.discardChanges({ cwd: root, filePaths: ["src/~new:name.ts"] }),
    );
    expect(jjCalls).toContainEqual([
      "restore",
      "--",
      'root-file:"src/~new:name.ts"',
      'root-file:"src/old name.ts"',
    ]);
  });

  it("refuses ordinary divergence reconciliation, reconciles unrelated histories with backup bookmark, and guards mergeRef and createRef", async () => {
    const { root } = createPureJjFixture();
    const localSha = "1".repeat(40);
    const upstreamSha = "2".repeat(40);
    const wcSha = "3".repeat(40);
    let hasCommonAncestor = true;
    let workingTreeDirty = false;
    let mergeCreatesConflict = false;
    let bookmarkOnWc = false;
    const jjCalls: string[][] = [];

    const layer = makeWorkflowLayer((input) => {
      const sub = input.args.filter((a) => !a.startsWith("--color") && !a.startsWith("--no-pager"));
      jjCalls.push(sub);
      if (sub[0] === "git" && sub[1] === "remote" && sub[2] === "list") {
        return okOut("origin https://github.com/acme/app.git\n");
      }
      if (sub[0] === "workspace" && sub[1] === "list") {
        return okOut(["default", root, "1", wcSha, ""].join(JJ_FIELD_SEP) + JJ_RECORD_SEP);
      }
      if (sub[0] === "bookmark" && sub[1] === "list") {
        return okOut(
          [
            [
              "feat/div",
              "",
              "1",
              "0",
              "0",
              bookmarkOnWc ? wcSha : localSha,
              bookmarkOnWc ? "1" : "0",
            ].join(JJ_FIELD_SEP),
            ["feat/div", "origin", "1", "0", "1", upstreamSha, "0"].join(JJ_FIELD_SEP),
          ].join(JJ_RECORD_SEP) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "diff" && sub[1] === "--git") {
        return okOut(workingTreeDirty ? "diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-old\n+new\n" : "");
      }
      if (sub[0] === "log") {
        const rev = sub[sub.indexOf("-r") + 1] ?? "";
        if (rev === "@") {
          return okOut(
            makeCommitRecord({
              commitId: wcSha,
              parents: [localSha],
              localBookmarks: bookmarkOnWc ? ["feat/div"] : [],
              parentLocalBookmarks: bookmarkOnWc ? [[]] : [["feat/div"]],
              isEmpty: !workingTreeDirty,
              hasConflict: mergeCreatesConflict && jjCalls.some((c) => c[0] === "new"),
            }),
          );
        }
        if (rev.includes("& ::(")) {
          return okOut(hasCommonAncestor ? "1\n" : "");
        }
        if (rev.includes("..(")) {
          return okOut("1\n");
        }
        return okOut("");
      }
      return okOut("");
    });

    const workflow = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* JjVcsWorkflow.JjVcsWorkflow;
      }).pipe(Effect.provide(layer)),
    );

    // 1. Ordinary divergence fails cleanly instead of returning requires_history_reconciliation.
    const ordinaryDiv = await Effect.runPromiseExit(workflow.pullCurrentBranch({ cwd: root }));
    expect(Exit.isFailure(ordinaryDiv)).toBe(true);

    // 2. Unrelated history returns requires_history_reconciliation first, then reconciles safely.
    hasCommonAncestor = false;
    const prompt = await Effect.runPromise(workflow.pullCurrentBranch({ cwd: root }));
    expect(prompt.status).toBe("requires_history_reconciliation");

    // Dirty working copy refuses reconciliation.
    workingTreeDirty = true;
    const dirtyReconcile = await Effect.runPromiseExit(
      workflow.pullCurrentBranch({
        cwd: root,
        historyReconciliation: {
          refName: "feat/div",
          upstreamRef: "origin/feat/div",
          expectedLocalSha: localSha,
          expectedUpstreamSha: upstreamSha,
        },
      }),
    );
    expect(Exit.isFailure(dirtyReconcile)).toBe(true);

    // Clean working copy creates backup bookmark, moves bookmark with -B, and runs `jj new`.
    workingTreeDirty = false;
    jjCalls.length = 0;
    const reconciled = await Effect.runPromise(
      workflow.pullCurrentBranch({
        cwd: root,
        historyReconciliation: {
          refName: "feat/div",
          upstreamRef: "origin/feat/div",
          expectedLocalSha: localSha,
          expectedUpstreamSha: upstreamSha,
        },
      }),
    );
    expect(reconciled).toMatchObject({
      status: "reconciled",
      refName: "feat/div",
      upstreamRef: "origin/feat/div",
      recoveryRef: `backup/feat/div-${localSha.slice(0, 8)}`,
    });
    expect(jjCalls).toContainEqual([
      "bookmark",
      "create",
      `backup/feat/div-${localSha.slice(0, 8)}`,
      "-r",
      localSha,
    ]);
    expect(jjCalls).toContainEqual([
      "bookmark",
      "set",
      "-B",
      "feat/div",
      "-r",
      'remote_bookmarks(exact:"feat/div", exact:"origin")',
    ]);

    // 3. mergeRef refuses dirty @ and refuses advancing bookmark on conflicted merge.
    workingTreeDirty = true;
    const dirtyMerge = await Effect.runPromiseExit(
      workflow.mergeRef({ cwd: root, refName: "origin/main" }),
    );
    expect(Exit.isFailure(dirtyMerge)).toBe(true);

    workingTreeDirty = false;
    mergeCreatesConflict = true;
    jjCalls.length = 0;
    const conflictMerge = await Effect.runPromiseExit(
      workflow.mergeRef({ cwd: root, refName: "origin/main" }),
    );
    expect(Exit.isFailure(conflictMerge)).toBe(true);
    expect(jjCalls.some((c) => c[0] === "bookmark" && c[1] === "set")).toBe(false);

    // 4. createRef preserves headSha for both bookmark-on-parent (dirty @) and bookmark-on-@.
    mergeCreatesConflict = false;
    workingTreeDirty = true;
    bookmarkOnWc = false;
    jjCalls.length = 0;
    await Effect.runPromise(
      workflow.createRef({ cwd: root, refName: "feat/stacked-parent", switchRef: true }),
    );
    expect(jjCalls).toContainEqual(["bookmark", "create", "feat/stacked-parent", "-r", "@-"]);

    bookmarkOnWc = true;
    jjCalls.length = 0;
    await Effect.runPromise(
      workflow.createRef({ cwd: root, refName: "feat/stacked-wc", switchRef: true }),
    );
    expect(jjCalls).toContainEqual(["bookmark", "create", "feat/stacked-wc", "-r", "@"]);
  });

  it("rolls back createWorktree on bookmark collision, copies .worktreeinclude, forgets missing recorded workspaces, and updates hints across workspaces", async () => {
    const { root, jjRepoDir } = createPureJjFixture();
    const missingWsPath = NodePath.join(makeTempDir("jj-missing-parent-"), "gone-ws");
    recordJjWorkspacePathSync(jjRepoDir, "ws-gone", missingWsPath);
    writeJjWorkspaceActiveBookmarkSync(jjRepoDir, "ws-other", "feat/old");
    writeJjWorkspaceActiveBookmarkSync(jjRepoDir, "default", "feat/old");
    NodeFS.writeFileSync(NodePath.join(root, ".gitignore"), ".env.local\n", "utf8");
    NodeFS.writeFileSync(NodePath.join(root, ".worktreeinclude"), ".env.local\n", "utf8");
    NodeFS.writeFileSync(NodePath.join(root, ".env.local"), "SECRET=1\n", "utf8");

    const jjCalls: string[][] = [];
    let failBookmarkCreate = true;

    const layer = makeWorkflowLayer((input) => {
      const sub = input.args.filter((a) => !a.startsWith("--color") && !a.startsWith("--no-pager"));
      jjCalls.push(sub);
      if (sub[0] === "workspace" && sub[1] === "add") {
        const target = sub[2]!;
        const added = addWorkspaceLikeJj(target, jjRepoDir);
        if (added.exitCode === 0) {
          NodeFS.writeFileSync(NodePath.join(target, ".gitignore"), ".env.local\n", "utf8");
        }
        return added;
      }
      if (sub[0] === "bookmark" && sub[1] === "create") {
        return failBookmarkCreate ? errOut("Bookmark already exists") : okOut("");
      }
      if (sub[0] === "workspace" && sub[1] === "list") {
        return okOut(
          [
            ["default", root, "1", "a".repeat(40), "", "main"].join(JJ_FIELD_SEP),
            ["ws-gone", missingWsPath, "0", "b".repeat(40), "", "feat/old"].join(JJ_FIELD_SEP),
          ].join(JJ_RECORD_SEP) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "bookmark" && sub[1] === "list") {
        return okOut(
          [
            ["main", "", "1", "0", "0", "a".repeat(40), "0"].join(JJ_FIELD_SEP),
            ["feat/old", "", "1", "0", "0", "b".repeat(40), "0"].join(JJ_FIELD_SEP),
          ].join(JJ_RECORD_SEP) + JJ_RECORD_SEP,
        );
      }
      return okOut("");
    });

    const workflow = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* JjVcsWorkflow.JjVcsWorkflow;
      }).pipe(Effect.provide(layer)),
    );

    // 1. Bookmark collision rolls back the created workspace and never runs `bookmark set`.
    const collidePath = NodePath.join(makeTempDir("jj-collide-"), "ws-collide");
    const collideExit = await Effect.runPromiseExit(
      workflow.createWorktree({
        cwd: root,
        refName: "main",
        newRefName: "existing-bm",
        path: collidePath,
      }),
    );
    expect(Exit.isFailure(collideExit)).toBe(true);
    expect(NodeFS.existsSync(collidePath)).toBe(false);
    expect(jjCalls.some((c) => c[0] === "bookmark" && c[1] === "set")).toBe(false);
    expect(jjCalls.some((c) => c[0] === "workspace" && c[1] === "forget")).toBe(true);

    // 2. Successful createWorktree makes the folders around it and copies .worktreeinclude
    // gitignored files.
    failBookmarkCreate = false;
    const okPath = NodePath.join(makeTempDir("jj-ok-"), "threadlines", "ws-ok");
    await Effect.runPromise(
      workflow.createWorktree({
        cwd: root,
        refName: "main",
        newRefName: "feat/new",
        path: okPath,
      }),
    );
    expect(NodeFS.readFileSync(NodePath.join(okPath, ".env.local"), "utf8")).toBe("SECRET=1\n");

    // 3. removeWorktree forgets a strictly absent recorded secondary workspace without error.
    jjCalls.length = 0;
    await Effect.runPromise(workflow.removeWorktree({ cwd: root, path: missingWsPath }));
    expect(jjCalls).toContainEqual(["workspace", "forget", "ws-gone"]);

    // 4. renameBranch updates hints across ALL workspaces (including ws-other).
    await Effect.runPromise(
      workflow.renameBranch({ cwd: root, oldBranch: "feat/old", newBranch: "feat/renamed" }),
    );
    expect(readJjWorkspaceActiveBookmarkSync(jjRepoDir, "ws-other")).toBe("feat/renamed");
    expect(readJjWorkspaceActiveBookmarkSync(jjRepoDir, "default")).toBe("feat/renamed");

    // 5. removeWorktree refuses a subdirectory inside another secondary workspace (never walks up).
    const nestedSubdir = NodePath.join(okPath, "packages", "sub");
    NodeFS.mkdirSync(nestedSubdir, { recursive: true });
    const nestedExit = await Effect.runPromiseExit(
      workflow.removeWorktree({ cwd: root, path: nestedSubdir, force: true }),
    );
    expect(Exit.isFailure(nestedExit)).toBe(true);
    expect(NodeFS.existsSync(okPath)).toBe(true);
  });

  it("preserves active bookmark, behind count, and pull rebase when statusDetailsRemote fetch fast-forwards tracked bookmark off @-", async () => {
    const { root } = createPureJjFixture();
    const oldMainSha = "1".repeat(40);
    const newMainSha = "2".repeat(40);
    const wcSha = "3".repeat(40);
    let fetched = false;
    let rebased = false;
    let remoteMatchesLocal = true;
    const jjCalls: string[][] = [];

    const layer = makeWorkflowLayer((input) => {
      const sub = input.args.filter((a) => !a.startsWith("--color") && !a.startsWith("--no-pager"));
      jjCalls.push(sub);
      if (sub[0] === "git" && sub[1] === "remote" && sub[2] === "list") {
        return okOut("origin https://github.com/acme/app.git\n");
      }
      if (sub[0] === "git" && sub[1] === "fetch") {
        fetched = true;
        return okOut("bookmark: main@origin [updated]\n");
      }
      if (sub[0] === "rebase" && sub.includes("-d")) {
        rebased = true;
        return okOut("");
      }
      if (sub[0] === "workspace" && sub[1] === "list") {
        return okOut(
          ["default", root, "1", wcSha, "", fetched && !rebased ? "" : "main"].join(JJ_FIELD_SEP) +
            JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "bookmark" && sub[1] === "list") {
        const mainSha = fetched ? newMainSha : oldMainSha;
        const remoteSha = remoteMatchesLocal ? mainSha : oldMainSha;
        return okOut(
          [
            ["main", "", "1", "0", "0", mainSha, "0"].join(JJ_FIELD_SEP),
            ["main", "origin", "1", "0", "1", remoteSha, "0"].join(JJ_FIELD_SEP),
          ].join(JJ_RECORD_SEP) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "log") {
        const revIdx = sub.indexOf("-r");
        const rev = revIdx >= 0 ? (sub[revIdx + 1] ?? "") : "";
        if (rev === "@") {
          return okOut(
            makeCommitRecord({
              commitId: wcSha,
              parents: [rebased ? newMainSha : oldMainSha],
              parentLocalBookmarks: [!fetched || rebased ? ["main"] : []],
              isEmpty: true,
            }),
          );
        }
        if (rev === "trunk()") {
          return okOut(
            makeCommitRecord({
              commitId: fetched ? newMainSha : oldMainSha,
              localBookmarks: ["main"],
            }),
          );
        }
        if (rev === `(${oldMainSha}) & ::(${newMainSha})`) {
          return okOut("1\n");
        }
        if (rev.startsWith(`(${oldMainSha})..(`)) {
          return okOut("1\n");
        }
        return okOut("");
      }
      return okOut("");
    });

    const workflow = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* JjVcsWorkflow.JjVcsWorkflow;
      }).pipe(Effect.provide(layer)),
    );

    // 1. statusDetailsRemote persists pre-fetch active bookmark and preserves `main` + behindCount=1 after fast-forward.
    const remote = await Effect.runPromise(
      workflow.statusDetailsRemote(root, { forceRefresh: true }),
    );
    expect(remote.branch).toBe("main");
    expect(remote.hasUpstream).toBe(true);
    expect(remote.upstreamRef).toBe("origin/main");
    expect(remote.aheadCount).toBe(0);
    expect(remote.behindCount).toBe(1);

    // 2. statusDetailsLocal also retains `main` with headSha pinned to `@-` (`oldMainSha`).
    const local = await Effect.runPromise(workflow.statusDetailsLocal(root));
    expect(local.branch).toBe("main");
    expect(local.headSha).toBe(oldMainSha);

    // 3. pushCurrentBranch refuses while `@-` is behind the fast-forwarded bookmark.
    const pushExit = await Effect.runPromiseExit(workflow.pushCurrentBranch(root, "main"));
    expect(Exit.isFailure(pushExit)).toBe(true);

    // 4. commit refuses while behind-bookmark (both when remote matches local and when another workspace advanced locally),
    // and never runs `jj commit`.
    jjCalls.length = 0;
    const commitWhileRemoteMatchesExit = await Effect.runPromiseExit(
      workflow.commit(root, "Local edit", ""),
    );
    expect(Exit.isFailure(commitWhileRemoteMatchesExit)).toBe(true);
    expect(jjCalls.some((c) => c[0] === "commit")).toBe(false);

    remoteMatchesLocal = false;
    jjCalls.length = 0;
    const commitWhileAheadLocallyExit = await Effect.runPromiseExit(
      workflow.commit(root, "Local edit", ""),
    );
    expect(Exit.isFailure(commitWhileAheadLocallyExit)).toBe(true);
    expect(jjCalls.some((c) => c[0] === "commit")).toBe(false);

    // 5. pullCurrentBranch rebases `@` onto `main` even when another workspace added an unpushed local commit (`ahead=1, behind=0`).
    const pullRes = await Effect.runPromise(workflow.pullCurrentBranch({ cwd: root }));
    expect(pullRes.status).toBe("pulled");
    expect(rebased).toBe(true);
    expect(jjCalls.some((c) => c[0] === "rebase" && c.includes("-s") && c.includes("@"))).toBe(
      true,
    );
  });

  it("keeps recorded feature bookmark behind-bookmark when fetch advances it off a parent shared with main", async () => {
    const { root, jjRepoDir } = createPureJjFixture();
    const sharedSha = "1".repeat(40);
    const advancedFeatureSha = "2".repeat(40);
    const wcSha = "3".repeat(40);
    writeJjWorkspaceActiveBookmarkSync(jjRepoDir, "default", "feature");

    const layer = makeWorkflowLayer((input) => {
      const sub = input.args.filter((a) => !a.startsWith("--color") && !a.startsWith("--no-pager"));
      if (sub[0] === "git" && sub[1] === "remote" && sub[2] === "list") {
        return okOut("origin https://github.com/acme/app.git\n");
      }
      if (sub[0] === "workspace" && sub[1] === "list") {
        return okOut(["default", root, "1", wcSha, "", ""].join(JJ_FIELD_SEP) + JJ_RECORD_SEP);
      }
      if (sub[0] === "bookmark" && sub[1] === "list") {
        return okOut(
          [
            ["main", "", "1", "0", "0", sharedSha, "0"].join(JJ_FIELD_SEP),
            ["feature", "", "1", "0", "0", advancedFeatureSha, "0"].join(JJ_FIELD_SEP),
            ["feature", "origin", "1", "0", "1", advancedFeatureSha, "0"].join(JJ_FIELD_SEP),
          ].join(JJ_RECORD_SEP) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "log") {
        const revIdx = sub.indexOf("-r");
        const rev = revIdx >= 0 ? (sub[revIdx + 1] ?? "") : "";
        if (rev === "@") {
          return okOut(
            makeCommitRecord({
              commitId: wcSha,
              parents: [sharedSha],
              // `main` still sits on `@-`, while `feature` was fast-forwarded away.
              parentLocalBookmarks: [["main"]],
              isEmpty: true,
            }),
          );
        }
        if (rev === "trunk()") {
          return okOut(makeCommitRecord({ commitId: sharedSha, localBookmarks: ["main"] }));
        }
        if (rev === `(${sharedSha}) & ::(${advancedFeatureSha})`) {
          return okOut("1\n");
        }
        if (rev.startsWith(`(${sharedSha})..(`)) {
          return okOut("1\n");
        }
        return okOut("");
      }
      return okOut("");
    });

    const workflow = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* JjVcsWorkflow.JjVcsWorkflow;
      }).pipe(Effect.provide(layer)),
    );

    const local = await Effect.runPromise(workflow.statusDetailsLocal(root));
    expect(local.branch).toBe("feature");
    expect(local.headSha).toBe(sharedSha);
    const remote = await Effect.runPromise(workflow.statusDetailsRemote(root));
    expect(remote.branch).toBe("feature");
    expect(remote.behindCount).toBe(1);
  });

  it("recovers local side rather than remote side when checked out on remote target of conflicted bookmark, and resolves conflicted base in readRangeContext", async () => {
    const { root } = createPureJjFixture();
    const localSha = "a".repeat(40);
    const remoteSha = "b".repeat(40);
    const wcSha = "c".repeat(40);
    const diffCalls: string[][] = [];

    const layer = makeWorkflowLayer((input) => {
      const sub = input.args.filter((a) => !a.startsWith("--color") && !a.startsWith("--no-pager"));
      if (sub[0] === "diff") {
        diffCalls.push(sub);
        return okOut("M file.ts\n");
      }
      if (sub[0] === "git" && sub[1] === "remote" && sub[2] === "list") {
        return okOut("origin https://github.com/acme/app.git\n");
      }
      if (sub[0] === "workspace" && sub[1] === "list") {
        return okOut(["default", root, "1", wcSha, "", "topic"].join(JJ_FIELD_SEP) + JJ_RECORD_SEP);
      }
      if (sub[0] === "bookmark" && sub[1] === "list") {
        return okOut(
          [
            ["topic", "", "1", "1", "0", "", "0"].join(JJ_FIELD_SEP),
            ["topic", "origin", "1", "0", "1", remoteSha, "0"].join(JJ_FIELD_SEP),
          ].join(JJ_RECORD_SEP) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "log") {
        const revIdx = sub.indexOf("-r");
        const rev = revIdx >= 0 ? (sub[revIdx + 1] ?? "") : "";
        if (rev === "@") {
          return okOut(
            makeCommitRecord({
              commitId: wcSha,
              // Workspace sits on the REMOTE side `remoteSha`, which conflicted `topic` also labels.
              parents: [remoteSha],
              parentLocalBookmarks: [["topic"]],
              isEmpty: true,
            }),
          );
        }
        if (rev === 'bookmarks(exact:"topic")') {
          return okOut(`${localSha}\n${remoteSha}\n`);
        }
        if (rev === `(remote_bookmarks(exact:"topic", exact:"origin"))..(${localSha})`) {
          return okOut("1\n");
        }
        if (rev === `(${localSha})..(remote_bookmarks(exact:"topic", exact:"origin"))`) {
          return okOut("1\n");
        }
        return okOut("");
      }
      return okOut("");
    });

    const workflow = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* JjVcsWorkflow.JjVcsWorkflow;
      }).pipe(Effect.provide(layer)),
    );

    const remote = await Effect.runPromise(workflow.statusDetailsRemote(root));
    expect(remote.aheadCount).toBe(1);
    expect(remote.behindCount).toBe(1);

    await Effect.runPromise(workflow.readRangeContext(root, "topic"));
    expect(diffCalls.some((args) => args.includes("--from") && args.includes(localSha))).toBe(true);
    expect(diffCalls.some((args) => args.includes('bookmarks(exact:"topic")'))).toBe(false);
  });

  it("handles conflicted diverged and unrelated bookmarks across status, pull reconciliation, push, and switchRef", async () => {
    const { root } = createPureJjFixture();
    const localSha = "a".repeat(40);
    const remoteSha = "b".repeat(40);
    const wcSha = "c".repeat(40);
    let conflicted = true;
    const jjCalls: string[][] = [];

    const layer = makeWorkflowLayer((input) => {
      const sub = input.args.filter((a) => !a.startsWith("--color") && !a.startsWith("--no-pager"));
      jjCalls.push(sub);
      if (sub[0] === "git" && sub[1] === "remote" && sub[2] === "list") {
        return okOut("origin https://github.com/acme/app.git\n");
      }
      if (sub[0] === "git" && sub[1] === "fetch") {
        return okOut("");
      }
      if (sub[0] === "bookmark" && sub[1] === "set") {
        conflicted = false;
        return okOut("");
      }
      if (sub[0] === "bookmark" && sub[1] === "create") {
        return okOut("");
      }
      if (sub[0] === "new") {
        return okOut("");
      }
      if (sub[0] === "diff") {
        return okOut("");
      }
      if (sub[0] === "workspace" && sub[1] === "list") {
        return okOut(
          ["default", root, "1", wcSha, "", "unrelated"].join(JJ_FIELD_SEP) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "bookmark" && sub[1] === "list") {
        return okOut(
          [
            [
              "unrelated",
              "",
              "1",
              conflicted ? "1" : "0",
              "0",
              conflicted ? "" : remoteSha,
              "0",
            ].join(JJ_FIELD_SEP),
            ["unrelated", "origin", "1", "0", "1", remoteSha, "0"].join(JJ_FIELD_SEP),
          ].join(JJ_RECORD_SEP) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "log") {
        const revIdx = sub.indexOf("-r");
        const rev = revIdx >= 0 ? (sub[revIdx + 1] ?? "") : "";
        if (rev === "@") {
          return okOut(
            makeCommitRecord({
              commitId: wcSha,
              parents: [conflicted ? localSha : remoteSha],
              parentLocalBookmarks: [["unrelated"]],
              isEmpty: true,
            }),
          );
        }
        if (rev === "trunk()") {
          return okOut("");
        }
        if (rev === 'bookmarks(exact:"unrelated")') {
          return okOut(`${localSha}\n${remoteSha}\n`);
        }
        if (rev.includes('bookmarks(exact:"unrelated")')) {
          return errOut("Error: Name `unrelated` is conflicted");
        }
        if (rev === `(remote_bookmarks(exact:"unrelated", exact:"origin"))..(${localSha})`) {
          return okOut("1\n");
        }
        if (rev === `(${localSha})..(remote_bookmarks(exact:"unrelated", exact:"origin"))`) {
          return okOut("1\n");
        }
        if (
          rev ===
          `(::(${localSha}) & ::(remote_bookmarks(exact:"unrelated", exact:"origin"))) ~ root()`
        ) {
          return okOut("");
        }
        return okOut("");
      }
      return okOut("");
    });

    const workflow = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* JjVcsWorkflow.JjVcsWorkflow;
      }).pipe(Effect.provide(layer)),
    );

    // 1. switchRef resolves the single local side instead of running `jj new "unrelated"`.
    await Effect.runPromise(workflow.switchRef({ cwd: root, refName: "unrelated" }));
    expect(jjCalls).toContainEqual(["new", localSha]);

    // 2. statusDetailsLocal & statusDetailsRemote recover `localSha` and exact ahead/behind counts.
    const local = await Effect.runPromise(workflow.statusDetailsLocal(root));
    expect(local.branch).toBe("unrelated");
    expect(local.headSha).toBe(localSha);

    const remote = await Effect.runPromise(workflow.statusDetailsRemote(root));
    expect(remote.aheadCount).toBe(1);
    expect(remote.behindCount).toBe(1);
    expect(remote.upstreamHeadSha).toBe(remoteSha);

    // 3. pushCurrentBranch & inspectForcePush refuse conflicted bookmark clearly.
    const pushExit = await Effect.runPromiseExit(workflow.pushCurrentBranch(root, "unrelated"));
    expect(Exit.isFailure(pushExit)).toBe(true);
    const forceInspect = await Effect.runPromise(workflow.inspectForcePush(root));
    expect(forceInspect.status).toBe("ineligible");

    // 4. pullCurrentBranch returns `requires_history_reconciliation` and then reconciles with backup.
    const probe = await Effect.runPromise(workflow.pullCurrentBranch({ cwd: root }));
    expect(probe.status).toBe("requires_history_reconciliation");
    if (probe.status !== "requires_history_reconciliation") {
      throw new Error("Expected requires_history_reconciliation");
    }
    expect(probe.localSha).toBe(localSha);
    expect(probe.upstreamSha).toBe(remoteSha);

    const reconciled = await Effect.runPromise(
      workflow.pullCurrentBranch({
        cwd: root,
        historyReconciliation: {
          refName: probe.refName,
          upstreamRef: probe.upstreamRef,
          expectedLocalSha: probe.localSha,
          expectedUpstreamSha: probe.upstreamSha,
        },
      }),
    );
    expect(reconciled.status).toBe("reconciled");
    if (reconciled.status === "reconciled") {
      expect(reconciled.recoveryRef).toBe(`backup/unrelated-${localSha.slice(0, 8)}`);
    }
  });
});
