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
import { writeJjWorkspaceActiveBookmarkSync } from "./jjLayout.ts";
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

function makeCommitRecord(opts: {
  commitId: string;
  changeId?: string;
  parents?: string[];
  parentLocalBookmarks?: string[][];
  localBookmarks?: string[];
  remoteBookmarks?: string[];
  isEmpty?: boolean;
  description?: string;
}): string {
  return (
    [
      opts.commitId,
      opts.changeId ?? "k".repeat(32),
      (opts.parents ?? []).join(" "),
      (opts.parents ?? []).map(() => "0").join(" "),
      (opts.parentLocalBookmarks ?? []).map((list) => list.join(JJ_LIST_SEP)).join(JJ_SUBLIST_SEP),
      (opts.localBookmarks ?? []).join(JJ_LIST_SEP),
      (opts.remoteBookmarks ?? []).join(JJ_LIST_SEP),
      "",
      "Will",
      "2026-09-01 10:00:00.000 +00:00",
      opts.isEmpty ? "1" : "0",
      "0",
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
    const { root, jjRepoDir } = createPureJjFixture();
    const secondary = createSecondaryWorkspace(jjRepoDir);
    NodeFS.writeFileSync(NodePath.join(secondary, "wip.ts"), "export const wip = true;\n", "utf8");
    const jjCalls: string[][] = [];

    const layer = makeWorkflowLayer((input) => {
      const sub = input.args.filter((a) => !a.startsWith("--color") && !a.startsWith("--no-pager"));
      jjCalls.push(sub);
      if (sub[0] === "workspace" && sub[1] === "list") {
        const isSecondary =
          NodeFS.realpathSync.native(input.cwd) === NodeFS.realpathSync.native(secondary);
        return okOut(
          [
            ["default", root, isSecondary ? "0" : "1", "a".repeat(40), "main"].join(JJ_FIELD_SEP),
            ["ws-feat", secondary, isSecondary ? "1" : "0", "b".repeat(40), "feat/ws"].join(
              JJ_FIELD_SEP,
            ),
          ].join(JJ_RECORD_SEP) + JJ_RECORD_SEP,
        );
      }
      if (sub[0] === "bookmark" && sub[1] === "list") {
        return okOut(
          [
            ["main", "", "1", "0", "0", "a".repeat(40), "0"].join(JJ_FIELD_SEP),
            ["feat/ws", "", "1", "0", "0", "b".repeat(40), "1"].join(JJ_FIELD_SEP),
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
});
