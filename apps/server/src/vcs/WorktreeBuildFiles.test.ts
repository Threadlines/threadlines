// @effect-diagnostics nodeBuiltinImport:off
import { spawn } from "node:child_process";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import type { OrchestrationThreadShell } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { type ClearWorktreeResult, WorktreeBuildFiles } from "./WorktreeBuildFiles.ts";
import {
  age,
  CARGO,
  exists,
  git,
  makeFixture,
  makeThread,
  OLD,
  PACKAGES,
  put,
  wait,
} from "./WorktreeBuildFiles.test-helper.ts";
import { readRealFolderIdentity } from "./clearableFolders.ts";

/**
 * Clears after the program in the folder ended. A busy Windows can refuse at
 * first: something still has a file open, or the list of programs took too long,
 * which is 30 seconds. Any other reason to skip fails at once.
 */
async function expectClearedOnceFree(clear: () => Promise<ClearWorktreeResult>) {
  const giveUpAt = performance.now() + 40_000;
  let result = await clear();
  while (
    result.status === "skipped" &&
    /in use by|could not check for running programs/iu.test(result.reason) &&
    performance.now() < giveUpAt
  ) {
    await wait(100);
    result = await clear();
  }
  // Unlike `toMatchObject`, a failure here shows the reason.
  expect(result).toEqual(expect.objectContaining({ status: "cleared" }));
}

describe("WorktreeBuildFiles", () => {
  it("clears an idle worktree and keeps its checkout, age and thread as they were", async () => {
    const f = await makeFixture();
    const target = await f.add("topic", [...PACKAGES, ...CARGO, "dist/app.js"]);
    const before = await f.survey(target);
    expect(before).toMatchObject({ projectTitle: "Demo", branch: "topic", blocked: null });
    expect(before.folders).toEqual([
      { path: NodePath.join(target, "node_modules"), kind: "packages" },
      { path: NodePath.join(target, "target"), kind: "build" },
    ]);

    expect(await f.clear(target, ["build"])).toEqual({
      status: "cleared",
      path: target,
      folders: [NodePath.join(target, "target")],
    });
    expect(await f.run(f.packages.missing(target))).toBeNull();
    expect(await exists(NodePath.join(target, "node_modules/a/index.js"))).toBe(true);

    expect(await f.clear(target)).toMatchObject({ status: "cleared" });
    expect(await NodeFs.readdir(target)).toEqual(
      expect.arrayContaining([".gitignore", "README.md", "app", "dist"]),
    );
    expect(await exists(NodePath.join(target, "node_modules"))).toBe(false);
    expect(git(target, "--no-optional-locks", "status", "--porcelain")).toBe("");
    expect(git(target, "branch", "--show-current")).toBe("topic");
    expect(await f.leftovers(target)).toEqual([]);
    expect(f.discarded).toContain(target);

    // As idle as it was: nothing here counts as using it.
    const after = await f.survey(target);
    expect(after).toMatchObject({ blocked: null, folders: [] });
    expect(after.lastUsedMs).toBe(before.lastUsedMs);
    expect(await f.clear(target)).toMatchObject({ status: "skipped" });
  });

  it("takes a worktree on no branch, one not merged, and one no thread has", async () => {
    const f = await makeFixture();
    const detached = await f.add("detached", CARGO);
    git(detached, "checkout", "-q", "--detach");
    const unmerged = await f.add("unmerged", CARGO);
    await NodeFs.writeFile(NodePath.join(unmerged, "README.md"), "changed");
    git(unmerged, "commit", "-qam", "work");
    const nobodys = await f.add("nobodys", CARGO, false);
    for (const target of [detached, unmerged, nobodys]) {
      await age(target);
      expect(await f.clear(target)).toMatchObject({ status: "cleared" });
    }
    expect(git(unmerged, "log", "-1", "--format=%s")).toBe("work");
  });

  it("leaves worktrees alone that are in use, changed, protected or not its own", async () => {
    const f = await makeFixture();
    const cases: Array<readonly [string, string]> = [];
    const add = async (name: string, reason: string, change: (target: string) => unknown) => {
      const target = await f.add(name, [...PACKAGES, ...CARGO]);
      await change(target);
      cases.push([target, reason]);
    };
    const thread = (overrides: Partial<OrchestrationThreadShell>) => () => {
      Object.assign(f.threads.at(-1)!, overrides);
    };
    await add("untracked", "Uncommitted or untracked", async (target) => {
      await put(target, ["notes.md"]);
      await age(target);
    });
    await add("hidden", "Uncommitted or untracked", async (target) => {
      git(target, "update-index", "--assume-unchanged", "README.md");
      await NodeFs.writeFile(NodePath.join(target, "README.md"), "changed out of sight");
      await age(target);
    });
    await add("locked", "Locked", (target) => git(f.repo, "worktree", "lock", target));
    await add("pinned", "Still needed by", thread({ pinnedAt: OLD.toISOString() }));
    await add("shared", "Still needed by", (target) => {
      f.threads.push(makeThread("guest", { worktreePath: target }));
    });
    await add("subfolder", "Still needed by", (target) => {
      f.threads.push(makeThread("inside", { effectiveCwd: NodePath.join(target, "app") }));
    });
    await add("elsewhere", "Still needed by", thread({ worktreeOrigin: { kind: "existing" } }));
    await add("seen", "last 7 days", thread({ lastSeenAt: new Date().toISOString() }));
    // A build started outside Threadlines leaves only this.
    await add("built", "last 7 days", (target) =>
      NodeFs.utimes(NodePath.join(target, "target/debug/app"), new Date(), new Date()),
    );
    const mine = NodePath.join(f.base, "mine");
    git(f.repo, "worktree", "add", "-q", "-b", "mine", mine);
    await put(mine, CARGO);
    cases.push([mine, "Not made by"]);

    for (const [target, reason] of cases) {
      expect((await f.survey(target)).blocked, target).toContain(reason);
      expect(await f.clear(target), target).toMatchObject({
        status: "skipped",
        reason: expect.stringContaining(reason),
      });
      expect(await exists(NodePath.join(target, "target/debug/app")), target).toBe(true);
    }
    expect(await f.clear(f.repo)).toMatchObject({ status: "skipped" });
    expect(await f.clear(NodePath.join(f.base, "nowhere"))).toMatchObject({ status: "skipped" });
  }, 60_000);

  it("skips a worktree when it can't tell who uses it", async () => {
    const f = await makeFixture({
      service: { readUserProcessCwds: async () => ({ complete: false, cwds: new Map() }) },
    });
    const target = await f.add("topic", CARGO);
    expect(await f.clear(target)).toMatchObject({
      status: "skipped",
      reason: "Could not check for running programs.",
    });
  });

  it("leaves a worktree alone while a program from outside stands in it", async () => {
    const { readUserProcessCwdsStrict } = await import("../preview/processCwd.ts");
    const f = await makeFixture({ service: { readUserProcessCwds: readUserProcessCwdsStrict } });
    const target = await f.add("topic", [...PACKAGES, ...CARGO]);
    // Not in a folder that would be cleared. On Windows nothing lists this
    // program's folder, and only the question to the file system finds it.
    const program = spawn(process.execPath, ["-e", "console.log(1); setInterval(() => {}, 1000)"], {
      cwd: NodePath.join(target, "app"),
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise((resolve) => program.stdout.once("data", resolve));
      expect(await f.clear(target)).toMatchObject({
        status: "skipped",
        reason: "In use by a running program.",
      });
      expect(await exists(NodePath.join(target, "node_modules/a/index.js"))).toBe(true);
    } finally {
      program.kill();
      await new Promise((resolve) => program.once("exit", resolve));
    }
    await expectClearedOnceFree(() => f.clear(target));
    expect(await exists(NodePath.join(target, "README.md"))).toBe(true);
    expect(await f.leftovers(target)).toEqual([]);
  }, 120_000);

  // Windows lets a folder move while a program in it runs, and pnpm's files have
  // other names elsewhere, so neither a refused move nor a leftover file tells.
  it.runIf(process.platform === "win32")(
    "leaves folders alone while a program inside them runs",
    async () => {
      const { readUserProcessCwdsStrict } = await import("../preview/processCwd.ts");
      const f = await makeFixture({ service: { readUserProcessCwds: readUserProcessCwdsStrict } });
      const used = await f.add("used", PACKAGES);
      const idle = await f.add("idle", PACKAGES);
      await put(f.repo, CARGO);
      const stored = NodePath.join(f.base, "tool.exe");
      await NodeFs.copyFile(process.execPath, stored);
      const inWorktree = NodePath.join(used, "node_modules/a/tool.exe");
      const inProject = NodePath.join(f.repo, "target/debug/tool.exe");
      await NodeFs.link(stored, inWorktree);
      await NodeFs.link(stored, NodePath.join(idle, "node_modules/a/tool.exe"));
      await NodeFs.copyFile(process.execPath, inProject);
      for (const target of [used, idle]) await age(target);
      const programs = [inWorktree, inProject].map((file) =>
        spawn(file, ["-e", "console.log(1); setInterval(() => {}, 1000)"], {
          cwd: f.base,
          stdio: ["ignore", "pipe", "ignore"],
        }),
      );
      try {
        for (const { stdout } of programs) {
          await new Promise((resolve) => stdout.once("data", resolve));
        }
        const inUse = { status: "skipped", reason: "In use by a running program." };
        expect(await f.clear(used)).toMatchObject(inUse);
        expect(await f.clearProject(f.repo)).toMatchObject(inUse);
        expect(await f.run(f.sweeper.storeIdle({ paths: [used] }))).toMatchObject({
          removedCount: 0,
          skipped: [{ path: used, reason: "Worktree is still in use by a running program." }],
        });
        expect(await exists(NodePath.join(used, "node_modules/a/index.js"))).toBe(true);
        expect(await exists(NodePath.join(f.repo, "target/debug/app"))).toBe(true);
        // The same file, but nothing runs from here.
        expect(await f.clear(idle)).toMatchObject({ status: "cleared" });
      } finally {
        for (const program of programs) {
          program.kill();
          await new Promise((resolve) => program.once("exit", resolve));
        }
      }
      await expectClearedOnceFree(() => f.clear(used));
      await expectClearedOnceFree(() => f.clearProject(f.repo));
    },
    120_000,
  );

  it("asks Windows whether the worktree itself can move, and stops when it can't", async () => {
    const asked: string[] = [];
    let inUse = true;
    const f = await makeFixture({
      service: {
        platform: "win32",
        rename: async (from, to) => {
          asked.push(from);
          if (inUse) throw Object.assign(new Error("in use"), { code: "EPERM" });
          await NodeFs.rename(from, to);
        },
      },
    });
    const target = await f.add("topic", CARGO);
    expect(await f.clear(target)).toMatchObject({ status: "skipped" });
    expect(asked).toEqual([target]);
    inUse = false;
    expect(await f.clear(target)).toMatchObject({ status: "cleared" });
    expect(await exists(NodePath.join(target, "README.md"))).toBe(true);
  });

  it("puts a worktree back at the next start when it stopped while asking", async () => {
    const f = await makeFixture();
    const target = await f.add("topic", CARGO);
    let moved!: () => void;
    const aside = new Promise<void>((resolve) => (moved = resolve));
    void f.cleared.isFolderFree({
      path: target,
      nowMs: Date.now(),
      rename: async (from, to) => {
        await NodeFs.rename(from, to);
        moved();
        return new Promise(() => undefined);
      },
    });
    await aside;
    expect(await exists(target)).toBe(false);
    await f.makeRuntime().runPromise(Effect.service(WorktreeBuildFiles));
    expect(await exists(NodePath.join(target, "target/debug/app"))).toBe(true);
    expect(await f.leftovers(target)).toEqual([]);
  });

  it("finishes at the next start what a stop cut short", async () => {
    const f = await makeFixture();
    const target = await f.add("topic", [...PACKAGES, ...CARGO]);
    let moved!: () => void;
    const stopped = new Promise<void>((resolve) => (moved = resolve));
    void f.cleared.moveOut({
      path: target,
      folders: [
        {
          path: "node_modules",
          kind: "packages",
          root: { path: "node_modules", markers: [".modules.yaml"] },
          identity: (await readRealFolderIdentity(NodePath.join(target, "node_modules")))!,
        },
      ],
      setupHash: null,
      setupRan: false,
      nowMs: Date.now(),
      rename: async (from, to) => {
        await NodeFs.rename(from, to);
        moved();
        return new Promise(() => undefined);
      },
    });
    await stopped;
    expect(await f.leftovers(target)).toHaveLength(1);
    await f.makeRuntime().runPromise(Effect.service(WorktreeBuildFiles));
    await expect.poll(() => f.leftovers(target), { timeout: 5_000 }).toEqual([]);
    expect(await f.run(f.packages.missing(target))).not.toBeNull();
    expect((await f.survey(target)).blocked).toBeNull();
  });
});
