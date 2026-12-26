// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync, spawn } from "node:child_process";
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationThreadShell,
  ProjectId,
  ProviderInstanceId,
  type ServerSettings,
  ThreadId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { ServerConfig } from "../config.ts";
import { GitWorkflowService, type GitWorkflowServiceShape } from "../git/GitWorkflowService.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { makeClearedPackages } from "../project/clearedPackages.ts";
import {
  ProjectSetupScriptRunner,
  type ProjectSetupScriptRunnerShape,
} from "../project/Services/ProjectSetupScriptRunner.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../provider/Services/ProviderService.ts";
import {
  ScheduledTaskRepository,
  type ScheduledTaskRepositoryShape,
} from "../scheduled/ScheduledTaskRepository.ts";
import { ServerSettingsService, type ServerSettingsShape } from "../serverSettings.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  makeWorktreeAutoCleanupSweeperLive,
  WorktreeAutoCleanupSweeper,
} from "./WorktreeAutoCleanupSweeper.ts";
import { removeTree } from "../storage/removeFolder.ts";
import { CLEARING_FOLDER_PREFIX, WorktreeBuildFiles } from "./WorktreeBuildFiles.ts";
import {
  makeWorktreeBuildFilesLive,
  type WorktreeBuildFilesLiveOptions,
} from "./WorktreeBuildFilesLive.ts";
import { readRealFolderIdentity } from "./clearableFolders.ts";
import { makeClearedWorktrees, type Rename } from "./clearedWorktrees.ts";
import { setupHash } from "./storedWorktrees.ts";
import { holdWorktree } from "./worktreeGate.ts";
import {
  readWorktreeFolderIdentity,
  resolveLinkedWorktreeAdminDir,
  WORKTREE_ORIGIN_FILENAME,
} from "./worktreeRoots.ts";

const DAY = 86_400_000;
const OLD = new Date(Date.now() - 14 * DAY);
const PROJECT_ID = ProjectId.make("project");
const MODEL = { instanceId: ProviderInstanceId.make("codex"), model: "gpt" } as const;
const SETUP = {
  id: "setup",
  name: "Setup",
  command: "install",
  icon: "configure",
  runOnWorktreeCreate: true,
} as const;
const IGNORED = "node_modules/\ntarget/\ndist/\n.env\n";
const PACKAGES = ["node_modules/.modules.yaml", "node_modules/a/index.js"];
const CARGO = ["target/CACHEDIR.TAG", "target/.rustc_info.json", "target/debug/app"];

const cleanups: Array<() => Promise<unknown>> = [];
/** Lets go of whatever a failed test still holds back. */
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_AUTHOR_DATE: OLD.toISOString(),
      GIT_COMMITTER_DATE: OLD.toISOString(),
    },
  }).trim();
const exists = (target: string) =>
  NodeFs.lstat(target).then(
    () => true,
    () => false,
  );
const put = async (root: string, files: ReadonlyArray<string>) => {
  for (const file of files) {
    await NodeFs.mkdir(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
    await NodeFs.writeFile(NodePath.join(root, file), "x");
  }
};

/** Everything in a worktree, and what git keeps about it, last touched two weeks ago. */
async function age(worktree: string) {
  for (const entry of await NodeFs.readdir(worktree, { recursive: true, withFileTypes: true })) {
    await NodeFs.lutimes(NodePath.join(entry.parentPath, entry.name), OLD, OLD);
  }
  await NodeFs.utimes(worktree, OLD, OLD);
  const adminDir = (await resolveLinkedWorktreeAdminDir(worktree))!;
  const marker = NodePath.join(adminDir, WORKTREE_ORIGIN_FILENAME);
  await NodeFs.writeFile(
    marker,
    JSON.stringify({
      ...JSON.parse(await NodeFs.readFile(marker, "utf8")),
      createdAt: OLD.toISOString(),
      // On macOS, backdating a folder can also move its birth time.
      folderIdentity: await readWorktreeFolderIdentity(worktree),
    }),
  );
  for (const name of ["HEAD", "index"])
    await NodeFs.utimes(NodePath.join(adminDir, name), OLD, OLD);
}

const makeThread = (
  id: string,
  overrides: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell =>
  ({
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title: id,
    modelSelection: MODEL,
    branch: null,
    worktreePath: null,
    effectiveCwd: null,
    goal: null,
    latestTurn: null,
    createdAt: OLD.toISOString(),
    updatedAt: OLD.toISOString(),
    archivedAt: null,
    pinnedAt: null,
    linkedPullRequests: [],
    participants: [],
    session: null,
    ...overrides,
  }) as unknown as OrchestrationThreadShell;

interface FixtureOptions {
  readonly service?: WorktreeBuildFilesLiveOptions;
  readonly settings?: Partial<ServerSettings>;
  readonly setup?: ProjectSetupScriptRunnerShape["runForThread"];
}

async function makeFixture(options: FixtureOptions = {}) {
  const base = await NodeFs.realpath(
    await NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "build-files-")),
  );
  cleanups.push(() => NodeFs.rm(base, { recursive: true, force: true, maxRetries: 5 }));
  const repo = NodePath.join(base, "repo");
  await NodeFs.mkdir(repo);
  git(repo, "init", "-b", "main");
  await NodeFs.writeFile(NodePath.join(repo, ".gitignore"), IGNORED);
  await put(repo, ["README.md", "app/package.json"]);
  git(repo, "add", ".");
  git(repo, "commit", "-m", "initial");

  const threads: OrchestrationThreadShell[] = [];
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    worktreeStorageMode: "manual",
    worktreeRebuildDependencies: true,
    autoCleanupUnusedWorktreesDays: 0,
    ...options.settings,
  };
  const project = {
    id: PROJECT_ID,
    kind: "workspace",
    title: "Demo",
    workspaceRoot: repo,
    scripts: [] as ReadonlyArray<unknown>,
    leadThreadId: null,
  };
  /** Threads whose worktree ran the setup script. */
  const ranSetup = new Set<string>();
  const hooks: {
    /** The command it had when it ran, when that is not today's. */
    ranCommand?: string;
    /** Runs at the check for programs, with the worktree already closed. */
    whileClosed?: () => void;
    /** Runs after the checks, with the move still to come. Needs a setup script. */
    beforeMove?: () => Promise<unknown>;
    /** What programs were started with. */
    commands?: ReadonlyArray<string> | null;
    /** Runs when WorktreeBuildFiles enters withWorktreeMutationPermit. */
    onPermitRequest?: (cwd: string) => void;
  } = {};
  const discarded: string[] = [];
  const sessions: Array<{ status: string; cwd: string }> = [];

  const config = ServerConfig.layerTest(base, NodePath.join(base, "home"));
  const settingsLayer = Layer.succeed(ServerSettingsService, {
    getSettings: Effect.sync(() => settings),
    readStored: Effect.sync(() => settings),
  } as unknown as ServerSettingsShape);
  const snapshots = Layer.succeed(ProjectionSnapshotQuery, {
    getShellSnapshot: () => Effect.sync(() => ({ projects: [project], threads: [...threads] })),
    getArchivedShellSnapshot: () => Effect.succeed({ projects: [], threads: [] }),
    getProjectShellById: () => Effect.sync(() => ({ _tag: "Some", value: project }) as unknown),
    hasStartedWorktreeSetup: (
      threadId: string,
      _path: string,
      _script: string,
      commandHash?: string,
    ) =>
      Effect.promise(async () => {
        await hooks.beforeMove?.();
        return (
          ranSetup.has(threadId) &&
          (!commandHash || !hooks.ranCommand || setupHash(hooks.ranCommand) === commandHash)
        );
      }),
  } as unknown as ProjectionSnapshotQueryShape);
  const baseDriver = GitVcsDriver.layer.pipe(
    Layer.provideMerge(config),
    Layer.provideMerge(settingsLayer),
    Layer.provideMerge(NodeServices.layer),
  );
  const driver = Layer.effect(
    GitVcsDriver.GitVcsDriver,
    Effect.map(GitVcsDriver.GitVcsDriver, (git) =>
      git.withWorktreeMutationPermit
        ? {
            ...git,
            withWorktreeMutationPermit: (<A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>) =>
              Effect.suspend(() => {
                hooks.onPermitRequest?.(cwd);
                return git.withWorktreeMutationPermit!(cwd, effect);
              })) as typeof git.withWorktreeMutationPermit,
          }
        : git,
    ),
  ).pipe(Layer.provideMerge(baseDriver));
  const quiet = {
    readUserProcessCwds: async () => {
      hooks.whileClosed?.();
      return { complete: true, cwds: new Map<number, string>() };
    },
    readCommands: async () =>
      hooks.commands === null ? null : (hooks.commands ?? []).map((command) => ({ command })),
    remove: removeTree,
  };
  const makeRuntime = (service: WorktreeBuildFilesLiveOptions = {}) => {
    const runtime = ManagedRuntime.make(
      makeWorktreeAutoCleanupSweeperLive({
        readUserProcessCwds: service.readUserProcessCwds ?? quiet.readUserProcessCwds,
      }).pipe(
        Layer.provideMerge(makeWorktreeBuildFilesLive({ ...quiet, ...service })),
        Layer.provideMerge(
          Layer.effect(
            GitWorkflowService,
            Effect.map(
              GitVcsDriver.GitVcsDriver,
              (git) => git as unknown as GitWorkflowServiceShape,
            ),
          ),
        ),
        Layer.provideMerge(driver),
        Layer.provideMerge(snapshots),
        Layer.provideMerge(
          Layer.succeed(ProviderService, {
            listSessions: () => Effect.sync(() => [...sessions]),
            listAgentProcessesStrict: Effect.succeed({ complete: true, processes: [] }),
            discardStandbysForCwd: (cwd: string) => Effect.sync(() => void discarded.push(cwd)),
          } as unknown as ProviderServiceShape),
        ),
        Layer.provideMerge(
          Layer.succeed(ScheduledTaskRepository, {
            listTasks: Effect.succeed([]),
            listWaitingRequests: Effect.succeed([]),
          } as unknown as ScheduledTaskRepositoryShape),
        ),
        Layer.provideMerge(
          Layer.succeed(ProjectSetupScriptRunner, {
            runForThread: options.setup ?? (() => Effect.die("unexpected setup")),
          }),
        ),
      ),
    );
    cleanups.push(() => runtime.dispose());
    return runtime;
  };
  const runtime = makeRuntime(options.service);
  const driverService = await runtime.runPromise(Effect.service(GitVcsDriver.GitVcsDriver));
  const service = await runtime.runPromise(Effect.service(WorktreeBuildFiles));
  const sweeper = await runtime.runPromise(Effect.service(WorktreeAutoCleanupSweeper));
  const { stateDir } = await runtime.runPromise(Effect.service(ServerConfig));

  return {
    base,
    repo,
    project,
    settings,
    threads,
    ranSetup,
    hooks,
    discarded,
    sessions,
    stateDir,
    runtime,
    makeRuntime,
    driver: driverService,
    sweeper,
    cleared: makeClearedWorktrees(stateDir),
    packages: await runtime.runPromise(makeClearedPackages),
    run: <A, E>(effect: Effect.Effect<A, E>) => runtime.runPromise(effect),
    /** An idle worktree with these files, and a thread of its own unless told not to. */
    add: async (name: string, files: ReadonlyArray<string>, thread = true) => {
      const { worktree } = await runtime.runPromise(
        driverService.createWorktree({ cwd: repo, refName: "main", newRefName: name, path: null }),
      );
      await put(worktree.path, files);
      await age(worktree.path);
      if (thread) threads.push(makeThread(name, { branch: name, worktreePath: worktree.path }));
      return worktree.path;
    },
    survey: async (target: string, kept = false) =>
      (await runtime.runPromise(service.survey({ kept }))).find((entry) => entry.path === target)!,
    clear: (path: string, kinds: ReadonlyArray<"packages" | "build"> = ["packages", "build"]) =>
      runtime.runPromise(service.clear({ path, kinds })),
    /** As the Storage page does for one the user ticked, seen a moment ago unless told when. */
    clearPicked: (path: string, seenAtMs = Date.now(), folders?: ReadonlyArray<string>) =>
      runtime.runPromise(
        service.clear({
          path,
          kinds: ["packages", "build"],
          seenAtMs,
          ...(folders ? { folders } : {}),
        }),
      ),
    clearAfter: (path: string, idleDays: number) =>
      runtime.runPromise(service.clear({ path, kinds: ["packages", "build"], idleDays })),
    surveyProjects: () => runtime.runPromise(service.surveyProjects),
    /** Names every `target` there is, unless told which. */
    clearProject: async (path: string, folders?: ReadonlyArray<string>) => {
      const all = async () =>
        (await NodeFs.readdir(path, { recursive: true }))
          .filter((name) => NodePath.basename(name) === "target")
          .map((name) => NodePath.join(path, name));
      return runtime.runPromise(service.clearProject({ path, folders: folders ?? (await all()) }));
    },
    leftovers: async (target: string) =>
      (await NodeFs.readdir(NodePath.dirname(target))).filter((name) =>
        name.startsWith(CLEARING_FOLDER_PREFIX),
      ),
  };
}

/** Holds the first rename back, so something can happen right before it. */
const makePause = () => {
  let reached!: () => void;
  let go!: () => void;
  const atRename = new Promise<void>((resolve) => (reached = resolve));
  const released = new Promise<void>((resolve) => (go = resolve));
  releases.push(go);
  const rename: Rename = async (from, to) => {
    reached();
    await released;
    await NodeFs.rename(from, to);
  };
  return { atRename, go, rename };
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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
    expect(await f.clear(target)).toMatchObject({ status: "cleared" });
    expect(await exists(NodePath.join(target, "README.md"))).toBe(true);
    expect(await f.leftovers(target)).toEqual([]);
  }, 60_000);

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
      expect(await f.clear(used)).toMatchObject({ status: "cleared" });
      expect(await f.clearProject(f.repo)).toMatchObject({ status: "cleared" });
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

describe("starting work while a worktree is cleared", () => {
  it("makes a start wait and a manual removal queue, and none of them deadlock", async () => {
    const pause = makePause();
    const f = await makeFixture({ service: { rename: pause.rename } });
    const target = await f.add("topic", [...PACKAGES, ...CARGO]);
    const other = await f.add("other", CARGO, false);
    const events: string[] = [];
    const clear = f.clear(target).then((result) => {
      events.push("cleared");
      return result;
    });
    await pause.atRename;
    // What a turn, typing, a terminal and a check all do.
    const start = f.run(
      holdWorktree(
        NodePath.join(target, "app"),
        Effect.sync(() => events.push("started")),
      ),
    );
    const remove = f
      .run(f.driver.removeWorktree({ cwd: f.repo, path: other, force: true }))
      .then(() => events.push("removed"));
    const sweep = f.run(f.sweeper.sweepNow());
    await wait(200);
    expect(events).toEqual([]);
    pause.go();
    expect(await clear).toMatchObject({ status: "cleared" });
    await Promise.all([start, remove, sweep]);
    expect(events.toSorted()).toEqual(["cleared", "removed", "started"]);
    expect(await f.run(f.packages.missing(target))).not.toBeNull();
  });

  it("skips a worktree something is starting in", async () => {
    const f = await makeFixture();
    const target = await f.add("topic", CARGO);
    await f.run(
      holdWorktree(
        target,
        Effect.promise(async () => {
          expect(await f.clear(target)).toMatchObject({
            status: "skipped",
            reason: "Something is starting there.",
          });
        }),
      ),
    );
    expect(await exists(NodePath.join(target, "target/debug/app"))).toBe(true);
  });

  it.each([
    ["a build from outside", ["target/debug/new"], undefined, "Files changed during the check."],
    ["an edit deep inside", ["app/package.json"], undefined, "Files changed during the check."],
    ["nothing, but took too long", [], 500, "The repository was busy."],
  ] as const)(
    "checks again after waiting for the repository, which brought %s",
    async (_, written, permitWaitMs, reason) => {
      const f = await makeFixture({ service: permitWaitMs ? { permitWaitMs } : {} });
      const target = await f.add("topic", [...PACKAGES, ...CARGO]);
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
      const clear = f.clear(target);
      await waitingForPermit;
      if (permitWaitMs) {
        await wait(permitWaitMs + 150);
      } else {
        for (const file of written) await NodeFs.writeFile(NodePath.join(target, file), "changed");
      }
      release();
      await permit;
      expect(await clear).toMatchObject({ status: "skipped", reason });
      expect(await exists(NodePath.join(target, "target/debug/app"))).toBe(true);
    },
  );

  it("stores a whole worktree before a turn comes in and restores it, without a deadlock", async () => {
    const f = await makeFixture({ settings: { worktreeStorageMode: "save-space" } });
    const target = await f.add("topic", [...PACKAGES, ...CARGO]);
    const other = await f.add("other", CARGO, false);
    const restore = holdWorktree(
      target,
      f.driver.restoreStoredWorktree!({
        cwd: f.repo,
        path: target,
        threadId: "topic",
        branch: "topic",
      }),
    );
    // Starts right after the last look at who uses the worktree.
    let turn: Promise<unknown> | undefined;
    let terminal: Promise<boolean> | undefined;
    f.hooks.whileClosed = () => {
      terminal ??= f.run(
        holdWorktree(
          target,
          Effect.promise(() => exists(NodePath.join(target, "node_modules"))),
        ),
      );
      turn ??= f.run(restore);
    };
    const [stored] = await Promise.all([
      f.run(f.sweeper.storeIdle({ paths: [target] })),
      f.run(f.driver.removeWorktree({ cwd: f.repo, path: other, force: true })),
    ]);
    expect(stored).toMatchObject({ removedCount: 1, skipped: [], failed: [] });
    // Neither started while the folder was on its way out.
    expect(await terminal).toBe(false);
    expect(await turn).toMatchObject({ clearedPackages: true });
    expect(await exists(NodePath.join(target, "README.md"))).toBe(true);
    expect(await exists(other)).toBe(false);
  });

  it("asks Windows before storing whether a program stands in the worktree", async () => {
    let inUse = true;
    const f = await makeFixture({
      service: {
        platform: "win32",
        rename: async (from, to) => {
          if (inUse) throw Object.assign(new Error("in use"), { code: "EPERM" });
          await NodeFs.rename(from, to);
        },
      },
    });
    const target = await f.add("topic", PACKAGES);
    expect(await f.run(f.sweeper.storeIdle({ paths: [target] }))).toMatchObject({
      removedCount: 0,
      skipped: [{ path: target, reason: "Worktree is still in use by a running program." }],
    });
    expect(await exists(NodePath.join(target, "README.md"))).toBe(true);
    expect(await exists(NodePath.join(target, "node_modules/a/index.js"))).toBe(true);
    inUse = false;
    expect(await f.run(f.sweeper.storeIdle({ paths: [target] }))).toMatchObject({
      removedCount: 1,
    });
    expect(await f.leftovers(target)).toEqual([]);
  });

  it("doesn't store a whole worktree something is starting in", async () => {
    const f = await makeFixture();
    const target = await f.add("topic", PACKAGES);
    await f.run(
      holdWorktree(
        NodePath.join(target, "app"),
        Effect.promise(async () => {
          expect(await f.run(f.sweeper.storeIdle({ paths: [target] }))).toMatchObject({
            removedCount: 0,
            skipped: [{ path: target, reason: expect.stringContaining("starting in it") }],
          });
        }),
      ),
    );
    expect(await exists(NodePath.join(target, "node_modules/a/index.js"))).toBe(true);
    expect(await f.run(f.sweeper.storeIdle({ paths: [target] }))).toMatchObject({
      removedCount: 1,
    });
  });
});

describe("clearing a worktree the user picked", () => {
  const MINUTE = 60_000;
  const touch = (target: string, name: string, ageMs: number) => {
    const at = new Date(Date.now() - ageMs);
    return NodeFs.utimes(NodePath.join(target, name), at, at);
  };

  it("needs no wait, and takes only the folders they were shown", async () => {
    const f = await makeFixture();
    const target = await f.add("topic", [...PACKAGES, ...CARGO]);
    Object.assign(f.threads.at(-1)!, { lastSeenAt: new Date().toISOString() });
    expect(await f.survey(target)).toMatchObject({ keptFor: "recent", folders: [] });
    const seen = await f.survey(target, true);
    expect(seen).toMatchObject({ keptFor: "recent", blocked: "Used in the last 7 days." });
    const [packages, build] = seen.folders.map(({ path }) => path) as [string, string];
    expect([packages, build]).toEqual(
      ["node_modules", "target"].map((name) => NodePath.join(target, name)),
    );
    expect(await f.clear(target)).toMatchObject({ status: "skipped" });
    expect(await f.clearPicked(target, Date.now(), [build])).toEqual({
      status: "cleared",
      path: target,
      folders: [build],
    });
    expect(await exists(NodePath.join(packages, "a/index.js"))).toBe(true);
    expect(git(target, "--no-optional-locks", "status", "--porcelain")).toBe("");
  });

  it("still leaves alone what is in use, changed, or not what they saw", async () => {
    const f = await makeFixture();
    const cases: Array<readonly [string, string, string | null]> = [];
    const add = async (
      name: string,
      reason: string,
      keptFor: string | null,
      change: (target: string) => unknown,
    ) => {
      const target = await f.add(name, [...PACKAGES, ...CARGO]);
      Object.assign(f.threads.at(-1)!, { lastSeenAt: new Date().toISOString() });
      await change(target);
      cases.push([target, reason, keptFor]);
    };
    const thread = (overrides: object) => () => void Object.assign(f.threads.at(-1)!, overrides);
    await add("untracked", "Uncommitted or untracked", "changes", (target) =>
      put(target, ["notes.md"]),
    );
    await add("pinned", "Still needed by", "use", thread({ pinnedAt: OLD.toISOString() }));
    await add(
      "running",
      "Still needed by",
      "use",
      thread({ session: { status: "ready", updatedAt: OLD.toISOString() } }),
    );
    // Its folder is elsewhere, and only its command says what it serves.
    await add("served", "In use by a running program.", "use", (target) => {
      f.hooks.commands = [`node ${NodePath.join(target, "node_modules/a/index.js")}`];
    });
    await add("building", "changed in the last 10 minutes", "recent", (target) =>
      touch(target, "target/debug/app", 2 * MINUTE),
    );
    await add("rebuilt", "Used since the scan.", "recent", (target) =>
      touch(target, "target/debug/app", 20 * MINUTE),
    );
    // Another thread took it over, and has not written anything yet.
    await add(
      "taken-over",
      "Used since the scan.",
      "recent",
      thread({ latestUserMessageAt: new Date(Date.now() - 20 * MINUTE).toISOString() }),
    );
    for (const [target, reason, keptFor] of cases) {
      expect((await f.survey(target, true)).keptFor, target).toBe(keptFor);
      expect(await f.clearPicked(target, Date.now() - 30 * MINUTE), target).toMatchObject({
        status: "skipped",
        reason: expect.stringContaining(reason),
      });
      expect(await exists(NodePath.join(target, "target/debug/app")), target).toBe(true);
      expect(await exists(NodePath.join(target, "node_modules/a/index.js")), target).toBe(true);
    }
    // What a kept one holds still counts toward the limit.
    expect((await f.survey(cases[0]![0], true)).folders).toHaveLength(2);
    f.hooks.commands = null;
    expect(await f.clearPicked(cases.at(-1)![0])).toMatchObject({
      status: "skipped",
      reason: "Could not check for running programs.",
    });
  }, 60_000);

  it("stops when a build writes between the check and the move", async () => {
    const f = await makeFixture();
    f.project.scripts = [SETUP];
    const target = await f.add("topic", CARGO);
    f.hooks.beforeMove = () => touch(target, "target/debug/app", 0);
    expect(await f.clearPicked(target)).toMatchObject({
      status: "skipped",
      reason: "Files changed during the check.",
    });
    expect(await exists(NodePath.join(target, "target/debug/app"))).toBe(true);
  });

  it("can wait for one day in place of seven", async () => {
    const f = await makeFixture();
    const target = await f.add("topic", CARGO);
    const use = (hours: number) =>
      Object.assign(f.threads.at(-1)!, {
        lastSeenAt: new Date(Date.now() - hours * 60 * MINUTE).toISOString(),
      });
    use(23);
    expect(await f.clearAfter(target, 1)).toMatchObject({
      status: "skipped",
      reason: "Used in the last 24 hours.",
    });
    use(25);
    expect(await f.clearAfter(target, 1)).toMatchObject({ status: "cleared" });
  });
});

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
