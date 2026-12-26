// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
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
import { afterEach } from "vite-plus/test";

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
import { removeTree } from "../storage/removeFolder.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import {
  makeWorktreeAutoCleanupSweeperLive,
  WorktreeAutoCleanupSweeper,
} from "./WorktreeAutoCleanupSweeper.ts";
import { CLEARING_FOLDER_PREFIX, WorktreeBuildFiles } from "./WorktreeBuildFiles.ts";
import {
  makeWorktreeBuildFilesLive,
  type WorktreeBuildFilesLiveOptions,
} from "./WorktreeBuildFilesLive.ts";
import { makeClearedWorktrees, type Rename } from "./clearedWorktrees.ts";
import { setupHash } from "./storedWorktrees.ts";
import {
  readWorktreeFolderIdentity,
  resolveLinkedWorktreeAdminDir,
  WORKTREE_ORIGIN_FILENAME,
} from "./worktreeRoots.ts";

const DAY = 86_400_000;
export const OLD = new Date(Date.now() - 14 * DAY);
const PROJECT_ID = ProjectId.make("project");
const MODEL = { instanceId: ProviderInstanceId.make("codex"), model: "gpt" } as const;
export const SETUP = {
  id: "setup",
  name: "Setup",
  command: "install",
  icon: "configure",
  runOnWorktreeCreate: true,
} as const;
const IGNORED = "node_modules/\ntarget/\ndist/\n.env\n";
export const PACKAGES = ["node_modules/.modules.yaml", "node_modules/a/index.js"];
export const CARGO = ["target/CACHEDIR.TAG", "target/.rustc_info.json", "target/debug/app"];

const cleanups: Array<() => Promise<unknown>> = [];
/** Lets go of whatever a failed test still holds back. */
export const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

export const git = (cwd: string, ...args: string[]) =>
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

export const exists = (target: string) =>
  NodeFs.lstat(target).then(
    () => true,
    () => false,
  );

export const put = async (root: string, files: ReadonlyArray<string>) => {
  for (const file of files) {
    await NodeFs.mkdir(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
    await NodeFs.writeFile(NodePath.join(root, file), "x");
  }
};

/** Everything in a worktree, and what git keeps about it, last touched two weeks ago. */
export async function age(worktree: string) {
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

export const makeThread = (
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

export interface FixtureOptions {
  readonly service?: WorktreeBuildFilesLiveOptions;
  readonly settings?: Partial<ServerSettings>;
  readonly setup?: ProjectSetupScriptRunnerShape["runForThread"];
}

export async function makeFixture(options: FixtureOptions = {}) {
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
export const makePause = () => {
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

export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
