// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  findNearestVcsMarkerSync,
  forgetRecordedJjWorkspaceSync,
  readJjWorkspaceActiveBookmarkSync,
  readRecordedJjWorkspacesSync,
  recordJjWorkspacePathSync,
  refusalReasonForRemovingJjWorkspaceSync,
  resolveJjBackingGitDirSync,
  resolveJjCheckpointCheckoutId,
  resolveJjWatchRootsSync,
  resolveJjWorkspaceLayoutSync,
  writeJjWorkspaceActiveBookmarkSync,
} from "./jjLayout.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitBare(dir: string): void {
  NodeFS.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "--bare", "--quiet"], { cwd: dir });
}

function initGitColocated(dir: string): void {
  NodeFS.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "--quiet"], { cwd: dir });
}

function createPureJjRepo(root: string): { jjRepoDir: string; backingGitDir: string } {
  const jjRepoDir = NodePath.join(root, ".jj", "repo");
  const storeDir = NodePath.join(jjRepoDir, "store");
  const backingGitDir = NodePath.join(storeDir, "git");
  NodeFS.mkdirSync(NodePath.join(root, ".jj", "working_copy"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(jjRepoDir, "op_heads", "heads"), { recursive: true });
  initGitBare(backingGitDir);
  NodeFS.writeFileSync(NodePath.join(storeDir, "git_target"), "git", "utf8");
  return { jjRepoDir, backingGitDir };
}

function createColocatedJjRepo(root: string): { jjRepoDir: string; backingGitDir: string } {
  initGitColocated(root);
  const jjRepoDir = NodePath.join(root, ".jj", "repo");
  const storeDir = NodePath.join(jjRepoDir, "store");
  NodeFS.mkdirSync(NodePath.join(root, ".jj", "working_copy"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(jjRepoDir, "op_heads", "heads"), { recursive: true });
  NodeFS.mkdirSync(storeDir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(storeDir, "git_target"), "../../../.git", "utf8");
  return { jjRepoDir, backingGitDir: NodePath.join(root, ".git") };
}

function createSecondaryJjWorkspace(wsRoot: string, mainJjRepoDir: string): void {
  NodeFS.mkdirSync(NodePath.join(wsRoot, ".jj", "working_copy"), { recursive: true });
  const relativePointer = NodePath.relative(NodePath.join(wsRoot, ".jj"), mainJjRepoDir);
  NodeFS.writeFileSync(NodePath.join(wsRoot, ".jj", "repo"), relativePointer, "utf8");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("jjLayout", () => {
  it("resolves a non-colocated pure .jj repository and nested subdirectories", () => {
    const root = makeTempDir("jj-pure-");
    const { jjRepoDir, backingGitDir } = createPureJjRepo(root);
    const nested = NodePath.join(root, "src", "components");
    NodeFS.mkdirSync(nested, { recursive: true });

    const marker = findNearestVcsMarkerSync(nested);
    expect(marker?.hasJj).toBe(true);
    expect(marker?.hasGit).toBe(false);
    expect(marker?.isJjSecondaryWorkspace).toBe(false);

    const layout = resolveJjWorkspaceLayoutSync(nested);
    expect(layout).not.toBeNull();
    expect(layout?.colocated).toBe(false);
    expect(layout?.isSecondaryWorkspace).toBe(false);
    expect(layout?.sharesPrimaryGitWorkingTree).toBe(false);
    expect(layout?.realJjRepoDir).toBe(NodeFS.realpathSync.native(jjRepoDir));
    expect(layout?.realBackingGitDir).toBe(NodeFS.realpathSync.native(backingGitDir));
    expect(resolveJjBackingGitDirSync(nested)).toBe(NodeFS.realpathSync.native(backingGitDir));

    // Non-colocated checkout must never reuse Git's "." checkout ID.
    expect(resolveJjCheckpointCheckoutId(layout!, "default")).toMatch(
      /^jj-workspace:default:[0-9a-f]{12}$/,
    );
  });

  it("distinguishes colocated primary repos from --git-repo separate working copies", () => {
    const colocatedRoot = makeTempDir("jj-colocated-");
    createColocatedJjRepo(colocatedRoot);
    const colocatedLayout = resolveJjWorkspaceLayoutSync(colocatedRoot)!;
    expect(colocatedLayout.colocated).toBe(true);
    expect(colocatedLayout.sharesPrimaryGitWorkingTree).toBe(true);
    expect(resolveJjCheckpointCheckoutId(colocatedLayout, "default")).toBe(".");

    // Separate working copy pointing via git_target at another directory's `.git`
    const externalGitRoot = makeTempDir("jj-external-git-");
    initGitColocated(externalGitRoot);
    const separateJjRoot = makeTempDir("jj-separate-wc-");
    const jjRepoDir = NodePath.join(separateJjRoot, ".jj", "repo");
    const storeDir = NodePath.join(jjRepoDir, "store");
    NodeFS.mkdirSync(storeDir, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(jjRepoDir, "op_heads", "heads"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(storeDir, "git_target"),
      NodePath.join(externalGitRoot, ".git"),
      "utf8",
    );

    const separateLayout = resolveJjWorkspaceLayoutSync(separateJjRoot)!;
    expect(separateLayout.colocated).toBe(false);
    expect(separateLayout.sharesPrimaryGitWorkingTree).toBe(false);
    expect(resolveJjCheckpointCheckoutId(separateLayout, "default")).not.toBe(".");
  });

  it("resolves secondary workspaces via .jj/repo file pointer and guards workspace removal", () => {
    const mainRoot = makeTempDir("jj-main-");
    const { jjRepoDir } = createColocatedJjRepo(mainRoot);
    const wsRoot = makeTempDir("jj-secondary-");
    createSecondaryJjWorkspace(wsRoot, jjRepoDir);

    const otherRepo = makeTempDir("jj-other-");
    const otherJj = createPureJjRepo(otherRepo);
    const otherWs = makeTempDir("jj-other-ws-");
    createSecondaryJjWorkspace(otherWs, otherJj.jjRepoDir);

    const mainLayout = resolveJjWorkspaceLayoutSync(mainRoot)!;
    const wsLayout = resolveJjWorkspaceLayoutSync(wsRoot)!;

    expect(wsLayout.isSecondaryWorkspace).toBe(true);
    expect(wsLayout.mainWorkspaceRoot).toBe(NodeFS.realpathSync.native(mainRoot));
    expect(wsLayout.realJjRepoDir).toBe(mainLayout.realJjRepoDir);
    expect(wsLayout.realBackingGitDir).toBe(mainLayout.realBackingGitDir);
    expect(wsLayout.sharesPrimaryGitWorkingTree).toBe(false);
    expect(resolveJjCheckpointCheckoutId(wsLayout, "feat")).toMatch(
      /^jj-workspace:feat:[0-9a-f]{12}$/,
    );

    // Removal guard: refuses main workspace and wrong-repo secondary workspace; allows own secondary.
    expect(refusalReasonForRemovingJjWorkspaceSync(mainLayout, mainRoot)).toMatch(/main/i);
    expect(refusalReasonForRemovingJjWorkspaceSync(mainLayout, otherWs)).toMatch(/same Jujutsu/i);
    expect(refusalReasonForRemovingJjWorkspaceSync(mainLayout, wsRoot)).toBeNull();

    // Directory named `..main` nested INSIDE a secondary workspace must NOT bypass the ancestry guard!
    const containerWs = makeTempDir("jj-dotdot-container-");
    const nestedMain = NodePath.join(containerWs, "..main");
    const { jjRepoDir: nestedRepoDir } = createPureJjRepo(nestedMain);
    createSecondaryJjWorkspace(containerWs, nestedRepoDir);
    const nestedMainLayout = resolveJjWorkspaceLayoutSync(nestedMain)!;
    expect(refusalReasonForRemovingJjWorkspaceSync(nestedMainLayout, containerWs)).toMatch(
      /shared \.jj\/repo/i,
    );
  });

  it("persists workspace paths, active bookmarks, and resolves watch roots", () => {
    const mainRoot = makeTempDir("jj-state-");
    const { jjRepoDir } = createPureJjRepo(mainRoot);

    recordJjWorkspacePathSync(jjRepoDir, "ws-1", mainRoot);
    expect(readRecordedJjWorkspacesSync(jjRepoDir).workspaces["ws-1"]?.path).toBe(
      NodeFS.realpathSync.native(mainRoot),
    );
    forgetRecordedJjWorkspaceSync(jjRepoDir, "ws-1");
    expect(readRecordedJjWorkspacesSync(jjRepoDir).workspaces["ws-1"]).toBeUndefined();

    writeJjWorkspaceActiveBookmarkSync(jjRepoDir, "default", "feat/login");
    expect(readJjWorkspaceActiveBookmarkSync(jjRepoDir, "default")).toBe("feat/login");
    writeJjWorkspaceActiveBookmarkSync(jjRepoDir, "default", null);
    expect(readJjWorkspaceActiveBookmarkSync(jjRepoDir, "default")).toBeNull();

    const watchRoots = resolveJjWatchRootsSync(mainRoot);
    expect(watchRoots.map((r) => r.kind)).toContain("jjWorkingCopy");
    expect(watchRoots.map((r) => r.kind)).toContain("jjOpHeads");
  });
});
