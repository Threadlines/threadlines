// @effect-diagnostics nodeBuiltinImport:off
import { spawn } from "node:child_process";
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { WorktreeBuildFiles } from "./WorktreeBuildFiles.ts";
import {
  CARGO,
  exists,
  git,
  makeFixture,
  makePause,
  makeThread,
  OLD,
  PACKAGES,
  put,
  releases,
  SETUP,
  wait,
} from "./WorktreeBuildFiles.test-helper.ts";
import { readRealFolderIdentity } from "./clearableFolders.ts";
import { setupHash } from "./storedWorktrees.ts";
import { holdWorktree } from "./worktreeGate.ts";
import {
  readWorktreeFolderIdentity,
  resolveLinkedWorktreeAdminDir,
  WORKTREE_ORIGIN_FILENAME,
} from "./worktreeRoots.ts";

describe("automatic clearing", () => {
  it.each([
    ["the switch on and both cleanups off", { worktreeRebuildDependencies: true }, false],
    [
      "the switch off",
      { worktreeRebuildDependencies: false, autoCleanupUnusedWorktreesDays: 7 },
      false,
    ],
    [
      "the switch and unused cleanup on",
      { worktreeRebuildDependencies: true, autoCleanupUnusedWorktreesDays: 30 },
      true,
    ],
    [
      "the switch and thread storage on",
      { worktreeRebuildDependencies: true, worktreeStorageMode: "automatic" },
      true,
    ],
  ] as const)("with %s", async (_, settings, clears) => {
    const f = await makeFixture({ settings });
    const target = await f.add("topic", CARGO);
    await f.run(f.sweeper.sweepNow());
    expect(await exists(NodePath.join(target, "README.md"))).toBe(true);
    expect(await exists(NodePath.join(target, "target"))).toBe(!clears);
  });

  it("stores exactly the idle worktrees a person picked, whatever the settings say", async () => {
    const f = await makeFixture({ settings: { worktreeRebuildDependencies: false } });
    const picked = await f.add("picked", PACKAGES);
    const left = await f.add("left", PACKAGES);
    const secret = await f.add("secret", [...PACKAGES, ".env"]);
    const recent = await f.add("recent", PACKAGES);
    Object.assign(f.threads.at(-1)!, { lastSeenAt: new Date().toISOString() });
    await f.add("nobodys", PACKAGES, false);
    const preview = await f.run(f.sweeper.previewIdle);
    expect(preview.toSorted((a, b) => a.branch!.localeCompare(b.branch!))).toEqual([
      { path: left, projectTitle: "Demo", branch: "left" },
      { path: picked, projectTitle: "Demo", branch: "picked" },
    ]);
    const result = await f.run(f.sweeper.storeIdle({ paths: [picked, secret, recent] }));
    expect(result.removedCount).toBe(1);
    expect(result.skipped.map((entry) => entry.path).toSorted()).toEqual(
      [recent, secret].toSorted(),
    );
    expect(await exists(picked)).toBe(false);
    for (const target of [left, secret, recent]) expect(await exists(target)).toBe(true);
    expect(await f.run(f.driver.storedWorktreeOwner!(picked))).toBe("picked");
  });
});

describe("coming back to a cleared worktree", () => {
  const started = {
    status: "started",
    scriptId: "setup",
    scriptName: "Setup",
    terminalId: "t",
    cwd: "",
  } as const;

  it.each([
    ["starts the script this checkout ran before", { ran: true, change: false }, 1],
    ["leaves a script that changed", { ran: true, change: true }, 0],
    ["leaves a script this checkout never ran", { ran: false, change: false }, 0],
  ] as const)("%s", async (_, { ran, change }, starts) => {
    let calls = 0;
    const f = await makeFixture({
      setup: (input) =>
        Effect.sync(() => {
          calls += 1;
          expect(input.expectedCommand).toBe("install");
          return started;
        }),
    });
    f.project.scripts = [SETUP];
    const target = await f.add("topic", PACKAGES);
    if (ran) f.ranSetup.add("topic");
    expect(await f.clear(target)).toMatchObject({ status: "cleared" });
    if (change) f.project.scripts = [{ ...SETUP, command: "other" }];
    const thread = f.threads[0]!;
    // Typing and the turn itself come in together.
    const results = await Promise.all([
      f.run(f.packages.startSetup(thread)),
      f.run(f.packages.startSetup(thread)),
    ]);
    expect(calls).toBe(starts);
    expect(results.filter(Boolean)).toHaveLength(starts);
    // A setup that fails is not run again by itself, and nothing calls the
    // packages back before they are.
    expect(await f.run(f.packages.startSetup(thread))).toBe(false);
    expect(await f.run(f.packages.missing(target))).not.toBeNull();
    await put(target, ["node_modules/.package-lock.json"]);
    expect(await f.run(f.packages.missing(target))).toBeNull();
  });

  it("starts nothing after a clear that took only build output", async () => {
    const f = await makeFixture();
    f.project.scripts = [SETUP];
    f.ranSetup.add("topic");
    const target = await f.add("topic", [...PACKAGES, ...CARGO]);
    expect(await f.clear(target, ["build"])).toMatchObject({ status: "cleared" });
    expect(await f.run(f.packages.startSetup(f.threads[0]!))).toBe(false);
  });

  it("still knows after the whole worktree was stored and restored", async () => {
    const f = await makeFixture();
    const target = await f.add("topic", PACKAGES);
    expect(await f.clear(target)).toMatchObject({ status: "cleared" });
    // Nothing left in it says that it ever had packages.
    expect(await f.run(f.sweeper.storeIdle({ paths: [target] }))).toMatchObject({
      removedCount: 1,
    });
    expect(await exists(target)).toBe(false);
    expect(await f.run(f.packages.missing(target))).toBeNull();
    const restore = { cwd: f.repo, path: target, threadId: "topic", branch: "topic" };
    expect(await f.run(f.driver.restoreStoredWorktree!(restore))).toEqual({
      setupHash: null,
      clearedPackages: true,
    });
    expect(await f.run(f.packages.missing(target))).toMatchObject({ path: target });
  });

  it("does not run a setup script by itself that was edited since the worktree ran it", async () => {
    const f = await makeFixture();
    f.project.scripts = [SETUP];
    const restored = async (name: string, ranCommand: string) => {
      const target = await f.add(name, PACKAGES);
      f.ranSetup.add(name);
      f.hooks.ranCommand = ranCommand;
      expect(await f.run(f.sweeper.storeIdle({ paths: [target] }))).toMatchObject({
        removedCount: 1,
      });
      const restore = { cwd: f.repo, path: target, threadId: name, branch: name };
      return f.run(f.driver.restoreStoredWorktree!(restore));
    };
    expect(await restored("same", SETUP.command)).toEqual({
      setupHash: setupHash(SETUP.command),
      clearedPackages: true,
    });
    const edited = await restored("edited", "another command");
    expect(edited).toMatchObject({ setupHash: expect.any(String), clearedPackages: true });
    expect(edited!.setupHash).not.toBe(setupHash(SETUP.command));
    // The fixture's runner dies when it is asked to run anything.
    expect(await f.run(f.packages.startSetup(f.threads[1]!))).toBe(false);
  });

  it("reports packages lost when storing stopped before git removed the worktree", async () => {
    const f = await makeFixture();
    const target = await f.add("topic", PACKAGES);
    // As a stop leaves it on Windows: the packages are gone, the rest is not.
    git(f.repo, "worktree", "lock", target);
    const record = () =>
      NodeFs.readdir(NodePath.join(f.stateDir, "stored-worktrees")).catch(() => [] as string[]);
    git(f.repo, "worktree", "unlock", target);
    await f.run(f.sweeper.storeIdle({ paths: [target] }));
    const [name] = await record();
    const file = NodePath.join(f.stateDir, "stored-worktrees", name!);
    const saved = JSON.parse(await NodeFs.readFile(file, "utf8"));
    expect(saved).toMatchObject({ clearedPackages: true, removingAtMs: expect.any(Number) });
    git(f.repo, "worktree", "add", "-q", target, "topic");
    const adminDir = (await resolveLinkedWorktreeAdminDir(target))!;
    const identity = await readWorktreeFolderIdentity(target);
    await NodeFs.writeFile(
      NodePath.join(adminDir, WORKTREE_ORIGIN_FILENAME),
      JSON.stringify({
        managedBy: "threadlines",
        version: 1,
        createdAt: OLD.toISOString(),
        copyWorktreeInclude: false,
        folderIdentity: identity,
      }),
    );
    const restore = { cwd: f.repo, path: target, threadId: "topic", branch: "topic" };
    // Before anything was deleted, the original is simply still there.
    const { removingAtMs: _, ...untouched } = { ...saved, folderIdentity: identity };
    const ref = [saved.ref, saved.sha] as const;
    await NodeFs.writeFile(file, JSON.stringify(untouched));
    expect(await f.run(f.driver.restoreStoredWorktree!(restore))).toBeNull();
    expect(await f.run(f.packages.missing(target))).toBeNull();
    git(f.repo, "update-ref", ...ref);
    await NodeFs.writeFile(file, JSON.stringify({ ...saved, folderIdentity: identity }));
    expect(await f.run(f.driver.restoreStoredWorktree!(restore))).toEqual({
      setupHash: null,
      clearedPackages: true,
    });
    expect(await f.run(f.packages.missing(target))).not.toBeNull();
    expect(await record()).toEqual([]);
  });
});

describe("a project's own checkout", () => {
  it("clears only ignored Rust targets, whatever else is going on there", async () => {
    const f = await makeFixture();
    // Built a moment ago, on a thread's branch, with changes everywhere.
    await put(f.repo, [...PACKAGES, ...CARGO, ...CARGO.map((file) => `app/${file}`), ".env"]);
    await put(f.repo, [".next/build.js", "new.txt", "dist/app.js", "other/target/mine"]);
    await NodeFs.writeFile(NodePath.join(f.repo, "README.md"), "changed");
    f.threads.push(makeThread("main", { branch: "main" }));
    const targets = [NodePath.join(f.repo, "target"), NodePath.join(f.repo, "app/target")];
    expect(await f.surveyProjects()).toEqual([
      {
        path: f.repo,
        projectTitle: "Demo",
        branch: "main",
        lastUsedMs: expect.any(Number),
        folders: targets.map((path) => ({ path, kind: "build" })),
        blocked: null,
        keptFor: null,
      },
    ]);
    const status = git(f.repo, "status", "--porcelain");
    // One that the user was not shown stays.
    for (const [index, target] of targets.entries()) {
      expect(await f.clearProject(f.repo, [target])).toEqual({
        status: "cleared",
        path: f.repo,
        folders: [target],
      });
      expect(await Promise.all(targets.map(exists))).toEqual([false, index === 0]);
    }
    for (const kept of [PACKAGES[1]!, ".env", ".next/build.js", "dist/app.js", "other/target/mine"])
      expect(await exists(NodePath.join(f.repo, kept))).toBe(true);
    expect(git(f.repo, "status", "--porcelain")).toBe(status);
    expect(await f.leftovers(f.repo)).toEqual([]);
    expect(await f.cleared.list()).toEqual([]);
    expect(await f.clearProject(f.repo)).toMatchObject({ status: "skipped" });
  });

  it("lets this server stand in the project, but not run from it", async () => {
    const cwds = new Map<number, string>();
    const at = (platform: NodeJS.Platform) =>
      makeFixture({
        service: { platform, readUserProcessCwds: async () => ({ complete: true, cwds }) },
      });
    const f = await at("linux");
    await put(f.repo, CARGO);
    cwds.set(1, f.repo);
    expect((await f.surveyProjects())[0]?.blocked).toBe("In use by a running program.");
    cwds.clear();
    cwds.set(process.pid, f.repo);
    expect(await f.clearProject(f.repo)).toMatchObject({ status: "cleared" });
    // Windows lists the program's file, not the folder it works in.
    const windows = await at("win32");
    await put(windows.repo, CARGO);
    cwds.set(process.pid, NodePath.join(windows.repo, "target/debug/threadlines.exe"));
    expect(await windows.clearProject(windows.repo)).toMatchObject({
      status: "skipped",
      reason: "In use by a running program.",
    });
  });

  it("is not offered through a worktree's clear, nor a worktree through this one", async () => {
    const f = await makeFixture();
    await put(f.repo, CARGO);
    const target = await f.add("topic", CARGO);
    expect(await f.clear(f.repo)).toMatchObject({ status: "skipped" });
    expect(await f.clearProject(target)).toMatchObject({ status: "skipped" });
    // Even when someone opened that worktree as a project.
    f.project.workspaceRoot = target;
    expect(await f.surveyProjects()).toEqual([]);
    expect(await f.clearProject(target)).toMatchObject({ status: "skipped" });
    for (const root of [f.repo, target])
      expect(await exists(NodePath.join(root, "target/debug/app"))).toBe(true);
  });

  it("stays inside the project when that is one folder of a repository", async () => {
    const f = await makeFixture();
    await put(f.repo, [...CARGO, ...CARGO.map((file) => `app/${file}`)]);
    f.project.workspaceRoot = NodePath.join(f.repo, "app");
    expect(await f.clearProject(f.repo)).toMatchObject({
      status: "cleared",
      folders: [NodePath.join(f.repo, "app/target")],
    });
    expect(f.discarded).toContain(NodePath.join(f.repo, "app"));
    expect(await exists(NodePath.join(f.repo, "target/debug/app"))).toBe(true);
  });

  it("leaves worktrees inside the project alone, and a target that holds one", async () => {
    const f = await makeFixture();
    await NodeFs.appendFile(NodePath.join(f.repo, ".git/info/exclude"), "hidden/\n");
    await put(f.repo, [...CARGO, ...CARGO.map((file) => `app/${file}`)]);
    const nested = ["inside", "hidden/inside", "target/inside"].map((name) =>
      NodePath.join(f.repo, name),
    );
    for (const [index, folder] of nested.entries()) {
      git(f.repo, "worktree", "add", "-q", "-b", `nested-${index}`, folder);
      await put(folder, CARGO);
    }
    expect(await f.clearProject(f.repo)).toMatchObject({
      status: "cleared",
      folders: [NodePath.join(f.repo, "app/target")],
    });
    for (const folder of nested)
      expect(await exists(NodePath.join(folder, "target/debug/app"))).toBe(true);
  });

  it("keeps a target that is tracked, not ignored, a link or holds something personal", async () => {
    const f = await makeFixture();
    const outside = NodePath.join(f.base, "outside");
    await put(
      outside,
      CARGO.map((file) => file.slice("target/".length)),
    );
    for (const name of ["tracked", "personal", "unmarked", "linked"])
      await NodeFs.mkdir(NodePath.join(f.repo, name));
    await put(
      f.repo,
      CARGO.map((file) => `tracked/${file}`),
    );
    git(f.repo, "add", "-f", "tracked/target/debug/app");
    git(f.repo, "commit", "-q", "-m", "tracked");
    await put(f.repo, [...CARGO.map((file) => `personal/${file}`), "personal/target/debug/.env"]);
    await put(f.repo, ["unmarked/target/debug/app"]);
    await NodeFs.symlink(outside, NodePath.join(f.repo, "linked/target"), "junction");
    await NodeFs.appendFile(NodePath.join(f.repo, ".git/info/exclude"), "linked/target\n");
    expect((await f.surveyProjects())[0]).toMatchObject({ folders: [], blocked: null });
    expect(await f.clearProject(f.repo)).toMatchObject({ status: "skipped" });

    await NodeFs.writeFile(NodePath.join(f.repo, ".gitignore"), "");
    await put(f.repo, CARGO);
    expect(await f.clearProject(f.repo)).toMatchObject({ status: "skipped" });
    expect(await exists(NodePath.join(f.repo, "target/debug/app"))).toBe(true);
    expect(await exists(NodePath.join(outside, "debug/app"))).toBe(true);
  });

  it("waits until no agent, start or program is in it", async () => {
    const { readUserProcessCwdsStrict } = await import("../preview/processCwd.ts");
    let canTell = true;
    const f = await makeFixture({
      service: {
        readUserProcessCwds: async () => {
          const found = await readUserProcessCwdsStrict();
          return { ...found, complete: found.complete && canTell };
        },
      },
    });
    await put(f.repo, CARGO);
    const isKept = async (reason: string) => {
      expect(await f.clearProject(f.repo)).toMatchObject({ status: "skipped", reason });
      expect(await exists(NodePath.join(f.repo, "target/debug/app"))).toBe(true);
    };
    f.sessions.push({ status: "ready", cwd: NodePath.join(f.repo, "app") });
    await isKept("In use by an open agent or terminal.");
    f.sessions.pop();
    canTell = false;
    await isKept("Could not check for running programs.");
    canTell = true;
    await f.run(
      holdWorktree(
        f.repo,
        Effect.promise(() => isKept("Something is starting there.")),
      ),
    );
    if (process.platform !== "win32") {
      const program = spawn(
        process.execPath,
        ["-e", "console.log(1); setInterval(() => {}, 1000)"],
        { cwd: f.repo, stdio: ["ignore", "pipe", "ignore"] },
      );
      try {
        await new Promise((resolve) => program.stdout.once("data", resolve));
        await isKept("In use by a running program.");
      } finally {
        program.kill();
        await new Promise((resolve) => program.once("exit", resolve));
      }
    }
    expect(await f.clearProject(f.repo)).toMatchObject({ status: "cleared" });
  }, 60_000);

  it.runIf(process.platform === "win32")(
    "leaves a target a program has a file open in",
    async () => {
      const f = await makeFixture();
      await put(f.repo, CARGO);
      // Its folder is elsewhere, so only moving the target finds it.
      const program = spawn(
        process.execPath,
        [
          "-e",
          "process.chdir(process.argv[1]); console.log(1); setInterval(() => {}, 1000)",
          NodePath.join(f.repo, "target/debug"),
        ],
        { cwd: f.base, stdio: ["ignore", "pipe", "ignore"] },
      );
      try {
        await new Promise((resolve) => program.stdout.once("data", resolve));
        expect(await f.clearProject(f.repo)).toMatchObject({
          status: "skipped",
          reason: "Its build files are in use by another program.",
        });
        expect(await exists(NodePath.join(f.repo, "target/debug/app"))).toBe(true);
      } finally {
        program.kill();
        await new Promise((resolve) => program.once("exit", resolve));
      }
      expect(await f.clearProject(f.repo)).toMatchObject({ status: "cleared" });
    },
    60_000,
  );

  it("never moves the project's own folder, also on Windows", async () => {
    const asked: string[] = [];
    const f = await makeFixture({
      service: {
        platform: "win32",
        rename: async (from, to) => {
          asked.push(from);
          await NodeFs.rename(from, to);
        },
      },
    });
    await put(f.repo, CARGO);
    expect(await f.clearProject(f.repo)).toMatchObject({ status: "cleared" });
    expect(asked).toEqual([NodePath.join(f.repo, "target")]);
  });

  it.each([
    ["a build", "target/debug/new", undefined, "Files changed during the check."],
    ["an ignore rule taken away", ".gitignore", undefined, "Files changed during the check."],
    ["nothing, but took too long", null, 500, "The repository was busy."],
  ] as const)(
    "checks again after waiting for the repository, which brought %s",
    async (_, written, permitWaitMs, reason) => {
      const f = await makeFixture({ service: permitWaitMs ? { permitWaitMs } : {} });
      await put(f.repo, CARGO);
      let release!: () => void;
      let held!: () => void;
      const holding = new Promise<void>((resolve) => (held = resolve));
      const permit = f.run(
        f.driver.withWorktreeMutationPermit!(
          f.repo,
          Effect.promise(() => {
            held();
            return new Promise<void>((resolve) => releases.push((release = resolve)));
          }),
        ),
      );
      let enteredPermit!: () => void;
      const waitingForPermit = new Promise<void>((resolve) => (enteredPermit = resolve));
      f.hooks.onPermitRequest = () => enteredPermit();
      await holding;
      const clear = f.clearProject(f.repo);
      await waitingForPermit;
      if (permitWaitMs) {
        await wait(permitWaitMs + 150);
      } else if (written) {
        await NodeFs.writeFile(NodePath.join(f.repo, written), "");
      }
      release();
      await permit;
      expect(await clear).toMatchObject({ status: "skipped", reason });
      expect(await exists(NodePath.join(f.repo, "target/debug/app"))).toBe(true);
    },
  );

  it("makes a start wait while the target is on its way out", async () => {
    const pause = makePause();
    const f = await makeFixture({ service: { rename: pause.rename } });
    await put(f.repo, CARGO);
    const clear = f.clearProject(f.repo);
    await pause.atRename;
    let started = false;
    const start = f.run(
      holdWorktree(
        f.repo,
        Effect.sync(() => (started = true)),
      ),
    );
    await wait(100);
    expect(started).toBe(false);
    pause.go();
    expect(await clear).toMatchObject({ status: "cleared" });
    await start;
  });

  it("finishes after a stop, and leaves the folder's modified time to its user", async () => {
    const f = await makeFixture();
    await put(f.repo, CARGO);
    let moved!: () => void;
    const stopped = new Promise<void>((resolve) => (moved = resolve));
    void f.cleared.moveOut({
      path: f.repo,
      folders: [
        {
          path: "target",
          kind: "build",
          root: null,
          identity: (await readRealFolderIdentity(NodePath.join(f.repo, "target")))!,
        },
      ],
      setupHash: null,
      setupRan: false,
      nowMs: Date.now(),
      leaveModifiedTime: true,
      rename: async (from, to) => {
        await NodeFs.rename(from, to);
        moved();
        return new Promise(() => undefined);
      },
    });
    await stopped;
    const { mtimeMs } = await NodeFs.stat(f.repo);
    await f.makeRuntime().runPromise(Effect.service(WorktreeBuildFiles));
    await expect.poll(() => f.leftovers(f.repo), { timeout: 5_000 }).toEqual([]);
    expect((await NodeFs.stat(f.repo)).mtimeMs).toBe(mtimeMs);
    expect(await f.run(f.packages.missing(f.repo))).toBeNull();
    await expect.poll(() => f.cleared.list()).toEqual([]);
  });
});
