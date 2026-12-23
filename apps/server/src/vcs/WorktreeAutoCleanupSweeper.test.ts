// @effect-diagnostics nodeBuiltinImport:off
import { execFileSync } from "node:child_process";
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  type AutoCleanupUnusedWorktreesDays,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  ProjectId,
  type ProjectScript,
  ProviderInstanceId,
  ThreadId,
  type ServerSettings,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  ScheduledTaskRepository,
  type ScheduledTaskRepositoryShape,
} from "../scheduled/ScheduledTaskRepository.ts";
import { setupHash } from "./storedWorktrees.ts";
import { storageLimits, canStoreThread } from "./worktreeStoragePolicy.ts";
import { ServerConfig } from "../config.ts";
import { GitWorkflowService, type GitWorkflowServiceShape } from "../git/GitWorkflowService.ts";
import { LinkMoveRepository, type LinkMoveRepositoryShape } from "../links/LinkMoveRepository.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProjectionProjectRepositoryLive } from "../persistence/Layers/ProjectionProjects.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { ProjectionProjectRepository } from "../persistence/Services/ProjectionProjects.ts";
import type { StrictProcessCwdsResult } from "../preview/processCwd.ts";
import {
  ProviderService,
  type ProviderServiceShape,
} from "../provider/Services/ProviderService.ts";
import { makeSecretScrubber, SecretScrubber } from "../secrets/SecretScrubber.ts";
import { ServerSettingsService, type ServerSettingsShape } from "../serverSettings.ts";
import { TerminalManager, type TerminalManagerShape } from "../terminal/Services/Manager.ts";
import { VerificationRunnerLive } from "../verification/VerificationRunner.ts";
import { WorktreePorts } from "../worktreePorts/WorktreePorts.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { BuildFilesLimit } from "../storage/BuildFilesLimit.ts";
import { StandbyWorktreePool, type StandbyWorktreePoolShape } from "./StandbyWorktreePool.ts";
import {
  WorktreeAutoCleanupSweeper,
  makeWorktreeAutoCleanupSweeperLive,
} from "./WorktreeAutoCleanupSweeper.ts";
import { WorktreeBuildFiles } from "./WorktreeBuildFiles.ts";
import { WorktreeCleanupScriptsLive } from "./WorktreeCleanupScripts.ts";
import {
  readWorktreeFolderIdentity,
  resolveLinkedWorktreeAdminDir,
  WORKTREE_ORIGIN_FILENAME,
} from "./worktreeRoots.ts";

const PROJECT_ID = ProjectId.make("project-auto-cleanup");
const MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5-codex",
} as const;
const OLD_ISO = new Date(Date.now() - 14 * 24 * 60 * 60 * 1_000).toISOString();
const OLD_DATE = new Date(Date.now() - 14 * 24 * 60 * 60 * 1_000);

const tempRoots: string[] = [];

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await NodeFs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function git(cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...env,
    },
  }).trim();
}

let harnessCounter = 0;

async function createRepoFixture(): Promise<{
  readonly baseDir: string;
  readonly repoRoot: string;
}> {
  const baseDir = await NodeFs.realpath(
    await NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "tl-auto-cleanup-")),
  );
  tempRoots.push(baseDir);
  const repoRoot = NodePath.join(baseDir, "repo");
  await NodeFs.mkdir(repoRoot, { recursive: true });
  git(repoRoot, ["init", "-b", "main"]);
  await NodeFs.writeFile(NodePath.join(repoRoot, ".gitignore"), ".env\n", "utf8");
  await NodeFs.writeFile(NodePath.join(repoRoot, "README.md"), "hello\n", "utf8");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "initial"], {
    GIT_AUTHOR_DATE: OLD_ISO,
    GIT_COMMITTER_DATE: OLD_ISO,
  });
  return { baseDir, repoRoot };
}

async function ageWorktree(worktreePath: string, iso: string, date: Date): Promise<void> {
  // On macOS, backdating mtime can also move the directory's birth time.
  await NodeFs.utimes(worktreePath, date, date);
  const adminDir = await resolveLinkedWorktreeAdminDir(worktreePath);
  if (adminDir !== null) {
    const markerPath = NodePath.join(adminDir, WORKTREE_ORIGIN_FILENAME);
    try {
      const raw = await NodeFs.readFile(markerPath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      parsed.createdAt = iso;
      parsed.folderIdentity = await readWorktreeFolderIdentity(worktreePath);
      await NodeFs.writeFile(markerPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    } catch {
      // Unmarked worktree
    }
    for (const target of [NodePath.join(adminDir, "HEAD"), NodePath.join(adminDir, "index")]) {
      await NodeFs.utimes(target, date, date).catch(() => undefined);
    }
  }
}

function makeProject(
  workspaceRoot: string,
  overrides: Partial<OrchestrationProjectShell> = {},
): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    kind: "workspace",
    title: "Demo Repo",
    workspaceRoot,
    defaultModelSelection: MODEL_SELECTION,
    scripts: [],
    createdAt: OLD_ISO,
    updatedAt: OLD_ISO,
    leadThreadId: null,
    ...overrides,
  };
}

const cleanupScript = (command: string): ProjectScript => ({
  id: "stop",
  name: "Stop",
  command,
  icon: "play",
  runOnWorktreeCreate: false,
  runOnWorktreeDelete: true,
});

/** Cleanup scripts as the server runs them, for the harness's projects. */
const cleanupScriptsLayer = (projects: ReadonlyArray<OrchestrationProjectShell>) =>
  Layer.effectDiscard(
    Effect.flatMap(ProjectionProjectRepository, (repository) =>
      Effect.forEach(projects, (project) =>
        repository.upsert({
          projectId: project.id,
          kind: project.kind,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          defaultModelSelection: project.defaultModelSelection,
          scripts: project.scripts,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
          deletedAt: null,
        }),
      ),
    ),
  ).pipe(
    Layer.provideMerge(WorktreeCleanupScriptsLive),
    Layer.provide(
      Layer.mock(WorktreePorts)({
        environmentFor: () => Effect.succeed({}),
        release: () => Effect.void,
      }),
    ),
    Layer.provide(VerificationRunnerLive),
    Layer.provide(Layer.sync(SecretScrubber, () => makeSecretScrubber())),
    Layer.provide(ProjectionProjectRepositoryLive),
    Layer.provide(SqlitePersistenceMemory),
  );

function makeThread(
  id: string,
  overrides: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell {
  return {
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title: id,
    modelSelection: MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    effectiveCwd: null,
    goal: null,
    latestTurn: null,
    createdAt: OLD_ISO,
    updatedAt: OLD_ISO,
    archivedAt: null,
    pinnedAt: null,
    pullRequestAutoFix: false,
    pullRequestAutoMerge: null,
    linkedPullRequests: [],
    participants: [],
    doneOverride: null,
    lastSeenAt: null,
    session: null,
    latestUserMessageAt: OLD_ISO,
    hasPendingApprovals: false,
    parentThreadId: null,
    parentTurnId: null,
    attachedToParent: false,
    handedBackAt: null,
    handedBackTurnId: null,
    awaitedChildThreadCount: 0,
    pendingChildApproval: false,
    pendingSettingsChange: false,
    pendingSecretRequest: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    cumulativeDiffStat: null,
    diffStatBaselineTurnCount: 0,
    ...overrides,
  };
}

function makeHarness(input: {
  readonly baseDir: string;
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly liveThreads?: ReadonlyArray<OrchestrationThreadShell>;
  readonly archivedThreads?: ReadonlyArray<OrchestrationThreadShell>;
  readonly days?: AutoCleanupUnusedWorktreesDays;
  readonly storage?: ServerSettings["worktreeStorageMode"];
  readonly rebuild?: boolean;
  readonly storageChecksPerSweep?: number;
  /** Stand-ins for clearing in place, with one idle worktree. They note what they were asked. */
  readonly inPlace?: { readonly limitGb: number; readonly asked: Array<string | number> };
  /** Runs while a removal waits for the thread's standby agents to close. */
  readonly onDiscardStandbys?: (settings: { worktreeRebuildDependencies: boolean }) => void;
  readonly deleteBranch?: boolean;
  readonly activeTerminals?: ReadonlyArray<{
    readonly threadId: string;
    readonly terminalId: string;
    readonly cwd: string;
    readonly worktreePath: string | null;
    readonly status: "starting" | "running";
    readonly pid: number | null;
  }>;
  readonly standbyPaths?: ReadonlySet<string>;
  readonly openLinkMoveWorktreePaths?: ReadonlyArray<string>;
  readonly readProcessCwds?: (pids: ReadonlyArray<number>) => Promise<StrictProcessCwdsResult>;
  readonly readUserProcessCwds?: () => Promise<StrictProcessCwdsResult>;
  readonly expandProcessTrees?: (
    rootPids: ReadonlyArray<number>,
    timeoutMs: number,
  ) => Promise<number[] | null>;
  readonly onListWorktreeStatuses?: (
    input: Parameters<GitWorkflowServiceShape["listWorktreeStatuses"]>[0],
  ) => void;
}) {
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    worktreeStorageMode: input.storage ?? "manual",
    worktreeRebuildDependencies: input.rebuild ?? false,
    autoCleanupUnusedWorktreesDays: input.days ?? 7,
    autoCleanupUnusedWorktreesDeleteBranch: input.deleteBranch ?? false,
    worktreeBuildFilesLimitGb: input.inPlace?.limitGb ?? 0,
  };
  const { inPlace } = input;
  const inPlaceLayer = inPlace
    ? Layer.mergeAll(
        Layer.mock(WorktreeBuildFiles)({
          survey: () =>
            Effect.succeed([
              {
                path: "/idle",
                projectTitle: "Demo",
                branch: null,
                lastUsedMs: 0,
                folders: [{ path: "/idle/target", kind: "build" }],
                blocked: null,
                keptFor: null,
              },
            ]),
          clear: ({ path }) =>
            Effect.sync(() => {
              inPlace.asked.push(path);
              return { status: "cleared", path, folders: [`${path}/target`] };
            }),
        }),
        Layer.mock(BuildFilesLimit)({
          apply: ({ limitBytes }) =>
            limitBytes.pipe(
              Effect.map((bytes) => {
                inPlace.asked.push(bytes ?? "no limit");
                return 1;
              }),
            ),
        }),
      )
    : Layer.empty;

  const serverConfigLayer = ServerConfig.layerTest(
    input.baseDir,
    NodePath.join(input.baseDir, `cfg-${++harnessCounter}`),
  );

  const serverSettingsLayer = Layer.succeed(ServerSettingsService, {
    start: Effect.void,
    ready: Effect.void,
    getSettings: Effect.succeed(settings),
    readStored: Effect.succeed(settings),
    updateSettings: () => Effect.succeed(settings),
    updateSettingsWith: () => Effect.succeed(settings),
    updateSettingsChecked: () => Effect.succeed(settings),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.die("unused"),
  } as unknown as ServerSettingsShape);

  const projectionLayer = Layer.succeed(ProjectionSnapshotQuery, {
    getShellSnapshot: () =>
      Effect.succeed({
        snapshotSequence: 1,
        projects: input.projects,
        threads: input.liveThreads ?? [],
      }),
    getArchivedShellSnapshot: () =>
      Effect.succeed({
        snapshotSequence: 1,
        projects: input.projects,
        threads: input.archivedThreads ?? [],
      }),
  } as unknown as ProjectionSnapshotQueryShape);

  const gitDriverLayer = GitVcsDriver.layer.pipe(
    Layer.provideMerge(serverConfigLayer),
    Layer.provideMerge(serverSettingsLayer),
    Layer.provideMerge(NodeServices.layer),
  );

  const gitWorkflowLayer = Layer.effect(
    GitWorkflowService,
    Effect.gen(function* () {
      const driver = yield* GitVcsDriver.GitVcsDriver;
      return {
        listWorktreeStatuses: (
          listInput: Parameters<GitWorkflowServiceShape["listWorktreeStatuses"]>[0],
        ) => {
          input.onListWorktreeStatuses?.(listInput);
          return driver.listWorktreeStatuses(listInput);
        },
        releaseUnusedStoredWorktrees: driver.releaseUnusedStoredWorktrees,
        storedWorktreeOwner: driver.storedWorktreeOwner,
        restoreStoredWorktree: driver.restoreStoredWorktree,
        removeWorktree: driver.removeWorktree,
        branchExists: driver.branchExists,
        createWorktree: driver.createWorktree,
        isWorktreeCleanIncludingIgnored: driver.isWorktreeCleanIncludingIgnored,
      } as unknown as GitWorkflowServiceShape;
    }),
  ).pipe(Layer.provideMerge(gitDriverLayer));

  const terminalLayer = Layer.succeed(TerminalManager, {
    listShells: Effect.succeed([]),
    listActiveSessions: Effect.succeed(input.activeTerminals ?? []),
  } as unknown as TerminalManagerShape);

  const standbyLayer = Layer.succeed(StandbyWorktreePool, {
    activeStandbyPaths: () => Effect.succeed(input.standbyPaths ?? new Set<string>()),
  } as unknown as StandbyWorktreePoolShape);

  const linkMoveLayer = Layer.succeed(LinkMoveRepository, {
    listOpen: Effect.succeed(
      (input.openLinkMoveWorktreePaths ?? []).map((worktreePath) => ({
        worktreePath,
        repoRoot: null,
      })),
    ),
    listCleanupOwed: Effect.succeed([]),
  } as unknown as LinkMoveRepositoryShape);

  const sweeperLayer = makeWorktreeAutoCleanupSweeperLive({
    readProcessCwds:
      input.readProcessCwds ?? (async () => ({ complete: true, cwds: new Map<number, string>() })),
    readUserProcessCwds:
      input.readUserProcessCwds ??
      (async () => ({ complete: true, cwds: new Map<number, string>() })),
    expandProcessTrees: input.expandProcessTrees ?? (async (rootPids) => [...rootPids]),
    ...(input.storageChecksPerSweep !== undefined
      ? { storageChecksPerSweep: input.storageChecksPerSweep }
      : {}),
  }).pipe(
    Layer.provideMerge(inPlaceLayer),
    Layer.provideMerge(serverSettingsLayer),
    Layer.provideMerge(projectionLayer),
    Layer.provideMerge(gitWorkflowLayer),
    Layer.provideMerge(terminalLayer),
    Layer.provideMerge(standbyLayer),
    Layer.provideMerge(linkMoveLayer),
    Layer.provideMerge(
      Layer.succeed(ProviderService, {
        listSessions: () => Effect.succeed([]),
        listAgentProcessesStrict: Effect.succeed({ complete: true, processes: [] }),
        discardStandbysForCwd: () => Effect.sync(() => input.onDiscardStandbys?.(settings)),
      } as unknown as ProviderServiceShape),
    ),
    Layer.provideMerge(
      Layer.succeed(ScheduledTaskRepository, {
        listTasks: Effect.succeed([]),
        listWaitingRequests: Effect.succeed([]),
      } as unknown as ScheduledTaskRepositoryShape),
    ),
    Layer.provideMerge(cleanupScriptsLayer(input.projects)),
  );

  return ManagedRuntime.make(sweeperLayer);
}

describe("WorktreeAutoCleanupSweeper", () => {
  it("reduces the recent set under disk pressure without shortening the grace period", () => {
    expect(storageLimits("automatic", 100 * 1024 ** 3)).toEqual({ keep: 15, days: 14 });
    expect(storageLimits("automatic", 100)).toEqual({ keep: 5, days: 14 });
    expect(storageLimits("save-space", 100)).toEqual({ keep: 2, days: 7 });
    const project = makeProject("/project");
    const thread = makeThread("kept", { branch: "topic", worktreePath: "/repo/topic" });
    expect(canStoreThread(thread, project, new Set([thread.id]), Date.now())).toBe(false);
    expect(canStoreThread({ ...thread, pinnedAt: OLD_ISO }, project, new Set(), Date.now())).toBe(
      false,
    );
    expect(
      canStoreThread(thread, { ...project, leadThreadId: thread.id }, new Set(), Date.now()),
    ).toBe(false);
    expect(
      canStoreThread({ ...thread, hasPendingApprovals: true }, project, new Set(), Date.now()),
    ).toBe(false);
    // Bringing the worktree back wouldn't undo what its cleanup script did.
    expect(canStoreThread(thread, project, new Set(), Date.now())).toBe(true);
    expect(
      canStoreThread(
        thread,
        { ...project, scripts: [cleanupScript("true")] },
        new Set(),
        Date.now(),
      ),
    ).toBe(false);
  });

  it("stores only idle, individually owned Git worktrees and restores the exact commit after branch deletion", async () => {
    const { baseDir, repoRoot } = await createRepoFixture();
    const archived: OrchestrationThreadShell[] = [];
    const live: OrchestrationThreadShell[] = [];
    const runtime = makeHarness({
      baseDir,
      projects: [makeProject(repoRoot)],
      days: 0,
      storage: "save-space",
      archivedThreads: archived,
      liveThreads: live,
    });
    try {
      const workflow = await runtime.runPromise(Effect.service(GitWorkflowService));
      const sweeper = await runtime.runPromise(Effect.service(WorktreeAutoCleanupSweeper));
      const add = async (name: string) => {
        const made = await runtime.runPromise(
          workflow.createWorktree({
            cwd: repoRoot,
            refName: "main",
            newRefName: name,
            path: null,
            copyWorktreeInclude: false,
          }),
        );
        const target = made.worktree.path;
        await ageWorktree(target, OLD_ISO, OLD_DATE);
        archived.push(
          makeThread(name, { branch: name, worktreePath: target, archivedAt: OLD_ISO }),
        );
        return target;
      };
      const target = await add("old-thread");
      const tip = git(target, ["rev-parse", "HEAD"]);
      const secret = await add("has-ignored");
      await NodeFs.writeFile(NodePath.join(secret, ".env"), "private");
      await ageWorktree(secret, OLD_ISO, OLD_DATE);
      const shared = await add("shared");
      live.push(
        makeThread("guest", { worktreePath: shared, worktreeOrigin: { kind: "existing" } }),
      );
      // These recently visited checkouts occupy the protected set.
      for (let index = 0; index < 5; index++) {
        const recent = NodePath.join(baseDir, "recent-" + index);
        await NodeFs.mkdir(recent);
        live.push(
          makeThread("recent-" + index, {
            worktreePath: recent,
            lastSeenAt: new Date().toISOString(),
          }),
        );
      }
      const result = await runtime.runPromise(sweeper.sweepNow());
      expect(result.failed).toEqual([]);
      expect(result.removedCount).toBe(1);
      await expect(NodeFs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await NodeFs.readFile(NodePath.join(secret, ".env"), "utf8")).toBe("private");
      await expect(NodeFs.stat(shared)).resolves.toBeDefined();
      expect(await runtime.runPromise(workflow.storedWorktreeOwner!(target))).toBe("old-thread");
      await runtime.runPromise(workflow.releaseUnusedStoredWorktrees!(() => Effect.succeed(true)));
      git(repoRoot, ["branch", "-d", "old-thread"]);
      await runtime.runPromise(workflow.releaseUnusedStoredWorktrees!(() => Effect.succeed(false)));
      const restore = {
        cwd: repoRoot,
        path: target,
        threadId: "old-thread",
        branch: "old-thread",
      };
      await expect(
        runtime.runPromise(workflow.restoreStoredWorktree!({ ...restore, threadId: "other" })),
      ).rejects.toThrow();
      await NodeFs.mkdir(target);
      await expect(runtime.runPromise(workflow.restoreStoredWorktree!(restore))).rejects.toThrow();
      await NodeFs.rmdir(target);
      expect(await runtime.runPromise(workflow.restoreStoredWorktree!(restore))).toEqual({
        setupHash: null,
        clearedPackages: false,
      });
      expect(git(target, ["rev-parse", "HEAD"])).toBe(tip);
      expect(git(target, ["branch", "--show-current"])).toBe("old-thread");
      expect(await runtime.runPromise(workflow.storedWorktreeOwner!(target))).toBeNull();
      expect(git(repoRoot, ["for-each-ref", "refs/threadlines/stored-worktrees"])).toBe("");
      await ageWorktree(target, OLD_ISO, OLD_DATE);
      expect((await runtime.runPromise(sweeper.sweepNow())).removedCount).toBe(1);
      await runtime.runPromise(workflow.releaseUnusedStoredWorktrees!(() => Effect.succeed(false)));
      expect(await runtime.runPromise(workflow.storedWorktreeOwner!(target))).toBeNull();
      expect(git(repoRoot, ["for-each-ref", "refs/threadlines/stored-worktrees"])).toBe("");
    } finally {
      await runtime.dispose();
    }
  });
  it("requires consent before reclaiming packages and build files, and returns the saved setup fingerprint once", async () => {
    const { baseDir, repoRoot } = await createRepoFixture();
    const runtime = makeHarness({ baseDir, projects: [makeProject(repoRoot)], days: 0 });
    try {
      const workflow = await runtime.runPromise(Effect.service(GitWorkflowService));
      const created = await runtime.runPromise(
        workflow.createWorktree({
          cwd: repoRoot,
          refName: "main",
          newRefName: "with-deps",
          path: null,
        }),
      );
      const target = created.worktree.path;
      await NodeFs.appendFile(
        NodePath.join(repoRoot, ".git", "info", "exclude"),
        "node_modules/\ndist/\n*.tsbuildinfo\n",
      );
      for (const folder of ["node_modules", "apps/web/node_modules", "apps/web/dist"]) {
        await NodeFs.mkdir(NodePath.join(target, folder), { recursive: true });
        await NodeFs.writeFile(NodePath.join(target, folder, "made"), "ok");
      }
      await NodeFs.writeFile(NodePath.join(target, "apps/web/tsconfig.tsbuildinfo"), "{}");
      // A package linked from another project, which has to survive.
      const linked = NodePath.join(baseDir, "linked-package");
      await NodeFs.mkdir(linked);
      await NodeFs.writeFile(NodePath.join(linked, "index.js"), "mine");
      await NodeFs.symlink(linked, NodePath.join(target, "node_modules/linked"), "junction");
      const owner = {
        threadId: "deps",
        branch: "with-deps",
        setupHash: setupHash("install"),
      };
      const remove = {
        cwd: repoRoot,
        path: target,
        force: false,
        requireCleanIncludingIgnored: true,
        allowRebuildable: true,
        storeForThread: owner,
      };
      await expect(
        runtime.runPromise(workflow.removeWorktree({ ...remove, allowRebuildable: false })),
      ).rejects.toThrow();
      await NodeFs.writeFile(NodePath.join(target, ".env"), "keep");
      await expect(runtime.runPromise(workflow.removeWorktree(remove))).rejects.toThrow();
      await NodeFs.unlink(NodePath.join(target, ".env"));
      // Git reports only `apps/web/dist/`, not what is inside it.
      const buried = NodePath.join(target, "apps/web/dist/.env");
      await NodeFs.writeFile(buried, "keep");
      await expect(runtime.runPromise(workflow.removeWorktree(remove))).rejects.toThrow();
      await NodeFs.unlink(buried);
      // A file saved while the last checks run, in a worktree no thread uses.
      const { storeForThread: _, ...unused } = remove;
      await expect(
        runtime.runPromise(
          workflow.removeWorktree({
            ...unused,
            beforeRemove: () => Effect.promise(() => NodeFs.writeFile(buried, "keep")),
          }),
        ),
      ).rejects.toThrow("changed during verification");
      expect(await NodeFs.readFile(buried, "utf8")).toBe("keep");
      await NodeFs.unlink(buried);
      await runtime.runPromise(workflow.removeWorktree(remove));
      expect(await NodeFs.readdir(linked)).toEqual(["index.js"]);
      const restore = {
        cwd: repoRoot,
        path: target,
        threadId: owner.threadId,
        branch: owner.branch,
      };
      expect(await runtime.runPromise(workflow.restoreStoredWorktree!(restore))).toEqual({
        setupHash: owner.setupHash,
        clearedPackages: true,
      });
      expect(await runtime.runPromise(workflow.restoreStoredWorktree!(restore))).toBeNull();
    } finally {
      await runtime.dispose();
    }
  });

  it("clears an idle thread's packages without a setup script, moving past worktrees it has to keep", async () => {
    const { baseDir, repoRoot } = await createRepoFixture();
    const archived: OrchestrationThreadShell[] = [];
    const live: OrchestrationThreadShell[] = [];
    // The most recent checkouts are always kept, so fill those places first.
    for (let index = 0; index < 5; index++) {
      const recent = NodePath.join(baseDir, "recent-" + index);
      await NodeFs.mkdir(recent);
      live.push(
        makeThread("recent-" + index, {
          worktreePath: recent,
          lastSeenAt: new Date().toISOString(),
        }),
      );
    }
    const harness = {
      baseDir,
      projects: [makeProject(repoRoot)],
      days: 0 as const,
      storage: "save-space" as const,
      storageChecksPerSweep: 1,
      archivedThreads: archived,
      liveThreads: live,
    };
    const runtime = makeHarness({ ...harness, rebuild: true });
    const withoutConsent = makeHarness(harness);
    const consentWithdrawn = makeHarness({
      ...harness,
      storageChecksPerSweep: 2,
      rebuild: true,
      onDiscardStandbys: (settings) => {
        settings.worktreeRebuildDependencies = false;
      },
    });
    try {
      const workflow = await runtime.runPromise(Effect.service(GitWorkflowService));
      await NodeFs.appendFile(
        NodePath.join(repoRoot, ".git", "info", "exclude"),
        "node_modules/\n",
      );
      const add = async (name: string, ignored: string, idleSince: Date) => {
        const made = await runtime.runPromise(
          workflow.createWorktree({
            cwd: repoRoot,
            refName: "main",
            newRefName: name,
            path: null,
            copyWorktreeInclude: false,
          }),
        );
        const target = made.worktree.path;
        await NodeFs.mkdir(NodePath.dirname(NodePath.join(target, ignored)), { recursive: true });
        await NodeFs.writeFile(NodePath.join(target, ignored), "made");
        await ageWorktree(target, idleSince.toISOString(), idleSince);
        archived.push(
          makeThread(name, { branch: name, worktreePath: target, archivedAt: OLD_ISO }),
        );
        return target;
      };
      const day = 24 * 60 * 60 * 1_000;
      const secret = await add("has-secret", ".env", new Date(OLD_DATE.getTime() - day));
      const installed = await add("has-packages", "node_modules/a/index.js", OLD_DATE);

      const blocked = await withoutConsent.runPromise(Effect.service(WorktreeAutoCleanupSweeper));
      await withoutConsent.runPromise(blocked.sweepNow());
      await withoutConsent.runPromise(blocked.sweepNow());
      await expect(NodeFs.stat(installed)).resolves.toBeDefined();

      // Turned off between the first checks and the removal.
      const withdrawn = await consentWithdrawn.runPromise(
        Effect.service(WorktreeAutoCleanupSweeper),
      );
      const stopped = await consentWithdrawn.runPromise(withdrawn.sweepNow());
      expect(stopped).toMatchObject({ removedCount: 0, skipped: [{ path: installed }] });
      await expect(NodeFs.stat(installed)).resolves.toBeDefined();

      const sweeper = await runtime.runPromise(Effect.service(WorktreeAutoCleanupSweeper));
      expect((await runtime.runPromise(sweeper.sweepNow())).removedCount).toBe(0);
      expect((await runtime.runPromise(sweeper.sweepNow())).removedCount).toBe(1);
      await expect(NodeFs.stat(installed)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await NodeFs.readFile(NodePath.join(secret, ".env"), "utf8")).toBe("made");
      expect(
        await runtime.runPromise(
          workflow.restoreStoredWorktree!({
            cwd: repoRoot,
            path: installed,
            threadId: "has-packages",
            branch: "has-packages",
          }),
        ),
      ).toEqual({ setupHash: null, clearedPackages: true });
    } finally {
      await runtime.dispose();
      await withoutConsent.dispose();
      await consentWithdrawn.dispose();
    }
  });

  it.each([
    "a restart gave the disk a new number",
    "it was made before worktrees were marked",
    "it was made before marks named the folder",
  ])("clears an idle thread's worktree after %s", async (reason) => {
    const { baseDir, repoRoot } = await createRepoFixture();
    const threads: OrchestrationThreadShell[] = [];
    for (let index = 0; index < 5; index++) {
      const recent = NodePath.join(baseDir, "recent-" + index);
      await NodeFs.mkdir(recent);
      threads.push(
        makeThread("recent-" + index, {
          worktreePath: recent,
          lastSeenAt: new Date().toISOString(),
        }),
      );
    }
    const runtime = makeHarness({
      baseDir,
      projects: [makeProject(repoRoot)],
      days: 0,
      storage: "save-space",
      liveThreads: threads,
    });
    try {
      const workflow = await runtime.runPromise(Effect.service(GitWorkflowService));
      const sweeper = await runtime.runPromise(Effect.service(WorktreeAutoCleanupSweeper));
      const { worktree } = await runtime.runPromise(
        workflow.createWorktree({
          cwd: repoRoot,
          refName: "main",
          newRefName: "old-thread",
          path: null,
          copyWorktreeInclude: false,
        }),
      );
      const target = worktree.path;
      await ageWorktree(target, OLD_ISO, OLD_DATE);
      threads.push(makeThread("old-thread", { branch: "old-thread", worktreePath: target }));
      const markerPath = NodePath.join(
        (await resolveLinkedWorktreeAdminDir(target))!,
        WORKTREE_ORIGIN_FILENAME,
      );
      if (reason.startsWith("a restart")) {
        const marker = JSON.parse(await NodeFs.readFile(markerPath, "utf8"));
        marker.folderIdentity = "1" + marker.folderIdentity;
        await NodeFs.writeFile(markerPath, JSON.stringify(marker));
      } else if (reason.includes("marks named")) {
        const marker = JSON.parse(await NodeFs.readFile(markerPath, "utf8"));
        delete marker.folderIdentity;
        await NodeFs.writeFile(markerPath, JSON.stringify(marker));
      } else {
        await NodeFs.unlink(markerPath);
      }
      const result = await runtime.runPromise(sweeper.sweepNow());
      expect(result).toMatchObject({ removedCount: 1, skipped: [], failed: [] });
      await expect(NodeFs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await runtime.dispose();
    }
  });

  it("does not count git's own maintenance as activity", async () => {
    const { baseDir, repoRoot } = await createRepoFixture();
    const runtime = makeHarness({ baseDir, projects: [makeProject(repoRoot)], days: 7 });
    try {
      const workflow = await runtime.runPromise(Effect.service(GitWorkflowService));
      const sweeper = await runtime.runPromise(Effect.service(WorktreeAutoCleanupSweeper));
      const { worktree } = await runtime.runPromise(
        workflow.createWorktree({
          cwd: repoRoot,
          refName: "main",
          newRefName: "feat/idle",
          path: null,
        }),
      );
      await ageWorktree(worktree.path, OLD_ISO, OLD_DATE);
      git(repoRoot, ["gc", "--quiet"]);
      const preview = await runtime.runPromise(sweeper.previewCleanup({}));
      expect(preview.candidates.map((candidate) => candidate.path)).toEqual([worktree.path]);
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps a worktree a program from outside Threadlines works in", async () => {
    const { baseDir, repoRoot } = await createRepoFixture();
    let running: StrictProcessCwdsResult = { complete: true, cwds: new Map() };
    const runtime = makeHarness({
      baseDir,
      projects: [makeProject(repoRoot)],
      days: 7,
      readUserProcessCwds: async () => running,
    });
    try {
      const workflow = await runtime.runPromise(Effect.service(GitWorkflowService));
      const sweeper = await runtime.runPromise(Effect.service(WorktreeAutoCleanupSweeper));
      const { worktree } = await runtime.runPromise(
        workflow.createWorktree({
          cwd: repoRoot,
          refName: "main",
          newRefName: "feat/dev-server",
          path: null,
        }),
      );
      const { path } = worktree;
      await ageWorktree(path, OLD_ISO, OLD_DATE);
      running = { complete: true, cwds: new Map([[4242, NodePath.join(path, "docs")]]) };
      const kept = await runtime.runPromise(sweeper.sweepNow());
      expect(kept).toMatchObject({ removedCount: 0, failed: [] });
      expect(kept.skipped).toMatchObject([
        { path, reason: "Worktree is still in use by a running program." },
      ]);
      running = { complete: true, cwds: new Map() };
      expect((await runtime.runPromise(sweeper.sweepNow())).removedCount).toBe(1);
    } finally {
      await runtime.dispose();
    }
  });

  it("does nothing during scheduled sweep when automatic cleanup is off", async () => {
    const { baseDir, repoRoot } = await createRepoFixture();
    const runtime = makeHarness({
      baseDir,
      projects: [makeProject(repoRoot)],
      days: 0,
    });
    try {
      const { worktreePath, result } = await runtime.runPromise(
        Effect.gen(function* () {
          const workflow = yield* GitWorkflowService;
          const created = yield* workflow.createWorktree({
            cwd: repoRoot,
            refName: "main",
            newRefName: "feat/off-test",
            path: null,
          });
          yield* Effect.promise(() => ageWorktree(created.worktree.path, OLD_ISO, OLD_DATE));
          const sweeper = yield* WorktreeAutoCleanupSweeper;
          const sweepResult = yield* sweeper.sweepNow();
          return { worktreePath: created.worktree.path, result: sweepResult };
        }),
      );
      expect(result.removedCount).toBe(0);
      await expect(NodeFs.stat(worktreePath)).resolves.toBeDefined();
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps to the size limit with the cleanups off, and clears nothing in place without consent", async () => {
    const { baseDir, repoRoot } = await createRepoFixture();
    const sweep = async (
      limitGb: number,
      rebuild: boolean,
      days: AutoCleanupUnusedWorktreesDays,
    ) => {
      const asked: Array<string | number> = [];
      const runtime = makeHarness({
        baseDir,
        projects: [makeProject(repoRoot)],
        days,
        rebuild,
        inPlace: { limitGb, asked },
      });
      try {
        const sweeper = await runtime.runPromise(Effect.service(WorktreeAutoCleanupSweeper));
        await runtime.runPromise(sweeper.sweepNow());
        expect((await runtime.runPromise(sweeper.sweptAtMs)) !== null).toBe(asked.length > 0);
        return asked;
      } finally {
        await runtime.dispose();
      }
    };
    expect(await sweep(50, true, 0)).toEqual([50e9]);
    expect(await sweep(50, true, 7)).toEqual(["/idle", 50e9]);
    expect(await sweep(0, true, 7)).toEqual(["/idle"]);
    expect(await sweep(0, true, 0)).toEqual([]);
    expect(await sweep(50, false, 7)).toEqual([]);
  });

  it("removes old safe unused worktrees and optionally deletes shipped local branches", async () => {
    const { baseDir, repoRoot } = await createRepoFixture();
    const runtime = makeHarness({
      baseDir,
      projects: [makeProject(repoRoot)],
      days: 7,
      deleteBranch: true,
    });
    try {
      const { preview, runResult, wtPath, branchExistsAfter } = await runtime.runPromise(
        Effect.gen(function* () {
          const workflow = yield* GitWorkflowService;
          const created = yield* workflow.createWorktree({
            cwd: repoRoot,
            refName: "main",
            newRefName: "feat/safe-shipped",
            path: null,
          });
          yield* Effect.promise(() => ageWorktree(created.worktree.path, OLD_ISO, OLD_DATE));
          const sweeper = yield* WorktreeAutoCleanupSweeper;
          const previewResult = yield* sweeper.previewCleanup({});
          const cleanupResult = yield* sweeper.runCleanup({
            paths: previewResult.candidates.map((candidate) => candidate.path),
          });
          const existsAfter = yield* workflow.branchExists({
            cwd: repoRoot,
            branchName: "feat/safe-shipped",
          });
          return {
            preview: previewResult,
            runResult: cleanupResult,
            wtPath: created.worktree.path,
            branchExistsAfter: existsAfter,
          };
        }),
      );
      expect(preview.candidates).toHaveLength(1);
      expect(preview.candidates[0]?.refName).toBe("feat/safe-shipped");
      expect(preview.candidates[0]?.willDeleteBranch).toBe(true);
      expect(runResult.removedCount).toBe(1);
      expect(runResult.deletedBranchCount).toBe(1);
      expect(runResult.failed).toEqual([]);
      expect(branchExistsAfter).toBe(false);
      await expect(NodeFs.stat(wtPath)).rejects.toThrow();
    } finally {
      await runtime.dispose();
    }
  });

  it("runs the cleanup script before it removes a worktree, and only when it would", async () => {
    const { baseDir, repoRoot } = await createRepoFixture();
    const log = NodePath.join(baseDir, "log.txt").replaceAll("\\", "/");
    // Touches the worktree's own folder too, which must not count as someone using it.
    const command = `node -e "const fs=require('fs');fs.appendFileSync('${log}',require('path').basename(process.cwd())+'\\n');fs.writeFileSync('made','');fs.rmSync('made')"`;
    const runtime = makeHarness({
      baseDir,
      projects: [makeProject(repoRoot, { scripts: [cleanupScript(command)] })],
    });
    try {
      const workflow = await runtime.runPromise(Effect.service(GitWorkflowService));
      const sweeper = await runtime.runPromise(Effect.service(WorktreeAutoCleanupSweeper));
      const add = async (name: string) => {
        const { worktree } = await runtime.runPromise(
          workflow.createWorktree({ cwd: repoRoot, refName: "main", newRefName: name, path: null }),
        );
        await ageWorktree(worktree.path, OLD_ISO, OLD_DATE);
        return worktree.path;
      };
      const unused = await add("unused");
      const dirty = await add("dirty");
      await NodeFs.writeFile(NodePath.join(dirty, "draft.txt"), "unsaved");
      await ageWorktree(dirty, OLD_ISO, OLD_DATE);

      const result = await runtime.runPromise(sweeper.sweepNow());

      expect(result).toMatchObject({ removedCount: 1, failed: [] });
      await expect(NodeFs.stat(unused)).rejects.toThrow();
      await expect(NodeFs.stat(dirty)).resolves.toBeDefined();
      expect(await NodeFs.readFile(log, "utf8")).toBe(`${NodePath.basename(unused)}\n`);
    } finally {
      await runtime.dispose();
    }
  });

  it("skips worktrees with gitignored files, uncommitted changes, unmerged commits, locks, external origin, or recent activity", async () => {
    const { baseDir, repoRoot } = await createRepoFixture();
    const runtime = makeHarness({
      baseDir,
      projects: [makeProject(repoRoot)],
      days: 7,
    });
    try {
      const { preview, paths } = await runtime.runPromise(
        Effect.gen(function* () {
          const workflow = yield* GitWorkflowService;
          // 1. Clean safe worktree
          const safe = yield* workflow.createWorktree({
            cwd: repoRoot,
            refName: "main",
            newRefName: "feat/safe-only",
            path: null,
          });
          // 2. Ignored `.env` file (clean to normal `git status`, must be skipped!)
          const withEnv = yield* workflow.createWorktree({
            cwd: repoRoot,
            refName: "main",
            newRefName: "feat/has-env",
            path: null,
          });
          yield* Effect.promise(() =>
            NodeFs.writeFile(NodePath.join(withEnv.worktree.path, ".env"), "SECRET=1\n", "utf8"),
          );
          // 3. Unmerged commit
          const unmerged = yield* workflow.createWorktree({
            cwd: repoRoot,
            refName: "main",
            newRefName: "feat/unmerged",
            path: null,
          });
          yield* Effect.promise(() =>
            NodeFs.writeFile(NodePath.join(unmerged.worktree.path, "note.txt"), "wip\n", "utf8"),
          );
          git(unmerged.worktree.path, ["add", "note.txt"]);
          git(unmerged.worktree.path, ["commit", "-m", "unshipped"], {
            GIT_AUTHOR_DATE: OLD_ISO,
            GIT_COMMITTER_DATE: OLD_ISO,
          });
          // 4. Locked worktree
          const locked = yield* workflow.createWorktree({
            cwd: repoRoot,
            refName: "main",
            newRefName: "feat/locked",
            path: null,
          });
          git(repoRoot, ["worktree", "lock", locked.worktree.path, "--reason", "keep"]);
          // 5. Recent worktree (not aged — created now, even though commit is old)
          const recent = yield* workflow.createWorktree({
            cwd: repoRoot,
            refName: "main",
            newRefName: "feat/recent",
            path: null,
          });
          // 6. Unmanaged external worktree created outside Threadlines
          const externalPath = NodePath.join(baseDir, "external-wt");
          git(repoRoot, ["worktree", "add", "-b", "feat/external", externalPath, "main"]);

          for (const target of [
            safe.worktree.path,
            withEnv.worktree.path,
            unmerged.worktree.path,
            locked.worktree.path,
            externalPath,
          ]) {
            yield* Effect.promise(() => ageWorktree(target, OLD_ISO, OLD_DATE));
          }

          const sweeper = yield* WorktreeAutoCleanupSweeper;
          const previewResult = yield* sweeper.previewCleanup({});
          return {
            preview: previewResult,
            paths: {
              safe: safe.worktree.path,
              withEnv: withEnv.worktree.path,
              unmerged: unmerged.worktree.path,
              locked: locked.worktree.path,
              recent: recent.worktree.path,
              external: externalPath,
            },
          };
        }),
      );

      expect(preview.candidates.map((candidate) => candidate.path)).toEqual([paths.safe]);
      expect(preview.keptUnusedCount).toBeGreaterThanOrEqual(4);
    } finally {
      await runtime.dispose();
    }
  });

  it("blocks worktrees owned by archived threads, nested projects, terminals (including cd), drafts, and link moves", async () => {
    const { baseDir, repoRoot } = await createRepoFixture();
    // Create 5 aged safe worktrees first using a bootstrap runtime, then inspect with ownership blockers.
    const bootstrap = makeHarness({ baseDir, projects: [makeProject(repoRoot)], days: 7 });
    const createdPaths: Record<string, string> = {};
    try {
      await bootstrap.runPromise(
        Effect.gen(function* () {
          const workflow = yield* GitWorkflowService;
          for (const key of ["archived", "nestedProject", "terminalCd", "draft", "linkMove"]) {
            const created = yield* workflow.createWorktree({
              cwd: repoRoot,
              refName: "main",
              newRefName: `feat/owner-${key}`,
              path: null,
            });
            createdPaths[key] = created.worktree.path;
            if (key === "nestedProject") {
              yield* Effect.promise(() =>
                NodeFs.mkdir(NodePath.join(created.worktree.path, "packages", "web"), {
                  recursive: true,
                }),
              );
            }
            yield* Effect.promise(() => ageWorktree(created.worktree.path, OLD_ISO, OLD_DATE));
          }
        }),
      );
    } finally {
      await bootstrap.dispose();
    }

    const nestedProjectDir = NodePath.join(createdPaths.nestedProject!, "packages", "web");
    const runtime = makeHarness({
      baseDir,
      projects: [
        makeProject(repoRoot),
        makeProject(nestedProjectDir, {
          id: ProjectId.make("project-nested"),
          title: "Nested Web",
        }),
      ],
      archivedThreads: [
        makeThread("thread-archived", {
          archivedAt: OLD_ISO,
          worktreePath: createdPaths.archived!,
        }),
      ],
      activeTerminals: [
        {
          threadId: "thread-shell",
          terminalId: "term-1",
          cwd: repoRoot,
          worktreePath: null,
          status: "running",
          pid: 42424,
        },
      ],
      readProcessCwds: async () => ({
        complete: true,
        cwds: new Map([[42424, createdPaths.terminalCd!]]),
      }),
      openLinkMoveWorktreePaths: [createdPaths.linkMove!],
      days: 7,
    });
    try {
      const preview = await runtime.runPromise(
        Effect.gen(function* () {
          const sweeper = yield* WorktreeAutoCleanupSweeper;
          return yield* sweeper.previewCleanup({
            excludePaths: [createdPaths.draft!],
          });
        }),
      );
      expect(preview.candidates).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  });

  it("fails closed when live terminal process CWDs cannot be completely verified", async () => {
    const { baseDir, repoRoot } = await createRepoFixture();
    const runtime = makeHarness({
      baseDir,
      projects: [makeProject(repoRoot)],
      activeTerminals: [
        {
          threadId: "thread-shell",
          terminalId: "term-1",
          cwd: repoRoot,
          worktreePath: null,
          status: "running",
          pid: 99999,
        },
      ],
      readProcessCwds: async () => ({
        complete: false,
        cwds: new Map(),
      }),
      days: 7,
    });
    try {
      const exit = await runtime.runPromiseExit(
        Effect.gen(function* () {
          const sweeper = yield* WorktreeAutoCleanupSweeper;
          return yield* sweeper.previewCleanup({});
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
    } finally {
      await runtime.dispose();
    }
  });

  it("honors the preview path allowlist and reports stale preview paths as skipped", async () => {
    const { baseDir, repoRoot } = await createRepoFixture();
    const runtime = makeHarness({
      baseDir,
      projects: [makeProject(repoRoot)],
      days: 7,
    });
    try {
      const { firstPath, secondPath, result } = await runtime.runPromise(
        Effect.gen(function* () {
          const workflow = yield* GitWorkflowService;
          const first = yield* workflow.createWorktree({
            cwd: repoRoot,
            refName: "main",
            newRefName: "feat/allow-first",
            path: null,
          });
          const second = yield* workflow.createWorktree({
            cwd: repoRoot,
            refName: "main",
            newRefName: "feat/allow-second",
            path: null,
          });
          yield* Effect.promise(() => ageWorktree(first.worktree.path, OLD_ISO, OLD_DATE));
          yield* Effect.promise(() => ageWorktree(second.worktree.path, OLD_ISO, OLD_DATE));
          const sweeper = yield* WorktreeAutoCleanupSweeper;
          // Dirty `first` after preview and only pass `first` (not `second`) in paths.
          yield* Effect.promise(() =>
            NodeFs.writeFile(NodePath.join(first.worktree.path, ".env"), "NEW=1\n", "utf8"),
          );
          const cleanupResult = yield* sweeper.runCleanup({
            paths: [first.worktree.path],
          });
          return {
            firstPath: first.worktree.path,
            secondPath: second.worktree.path,
            result: cleanupResult,
          };
        }),
      );
      expect(result.removedCount).toBe(0);
      expect(result.failed).toEqual([]);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]?.path).toBe(firstPath);
      // Both folders remain intact: `first` became dirty, `second` was not in `paths`.
      await expect(NodeFs.stat(firstPath)).resolves.toBeDefined();
      await expect(NodeFs.stat(secondPath)).resolves.toBeDefined();
    } finally {
      await runtime.dispose();
    }
  });

  it("blocks worktrees used by a terminal descendant child process and fails closed if tree expansion fails", async () => {
    const { baseDir, repoRoot } = await createRepoFixture();
    const bootstrap = makeHarness({ baseDir, projects: [makeProject(repoRoot)], days: 7 });
    let candidatePath = "";
    try {
      await bootstrap.runPromise(
        Effect.gen(function* () {
          const workflow = yield* GitWorkflowService;
          const created = yield* workflow.createWorktree({
            cwd: repoRoot,
            refName: "main",
            newRefName: "feat/child-proc",
            path: null,
          });
          candidatePath = created.worktree.path;
          yield* Effect.promise(() => ageWorktree(candidatePath, OLD_ISO, OLD_DATE));
        }),
      );
    } finally {
      await bootstrap.dispose();
    }

    // Parent shell stays in repoRoot (pid 5000), child worker (pid 5001) runs in candidatePath.
    const runtimeWithChild = makeHarness({
      baseDir,
      projects: [makeProject(repoRoot)],
      activeTerminals: [
        {
          threadId: "thread-shell",
          terminalId: "term-1",
          cwd: repoRoot,
          worktreePath: null,
          status: "running",
          pid: 5000,
        },
      ],
      expandProcessTrees: async (roots) => [...roots, 5001],
      readProcessCwds: async () => ({
        complete: true,
        cwds: new Map([
          [5000, repoRoot],
          [5001, candidatePath],
        ]),
      }),
      days: 7,
    });
    try {
      const preview = await runtimeWithChild.runPromise(
        Effect.gen(function* () {
          const sweeper = yield* WorktreeAutoCleanupSweeper;
          return yield* sweeper.previewCleanup({});
        }),
      );
      expect(preview.candidates).toEqual([]);
    } finally {
      await runtimeWithChild.dispose();
    }

    const runtimeFailedTree = makeHarness({
      baseDir,
      projects: [makeProject(repoRoot)],
      activeTerminals: [
        {
          threadId: "thread-shell",
          terminalId: "term-1",
          cwd: repoRoot,
          worktreePath: null,
          status: "running",
          pid: 5000,
        },
      ],
      expandProcessTrees: async () => null,
      days: 7,
    });
    try {
      const exit = await runtimeFailedTree.runPromiseExit(
        Effect.gen(function* () {
          const sweeper = yield* WorktreeAutoCleanupSweeper;
          return yield* sweeper.previewCleanup({});
        }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
    } finally {
      await runtimeFailedTree.dispose();
    }
  });

  it("uses two-stage listing so owned and recent worktrees skip Stage 2 full status probes", async () => {
    const { baseDir, repoRoot } = await createRepoFixture();
    const bootstrap = makeHarness({ baseDir, projects: [makeProject(repoRoot)], days: 7 });
    let ownedPath = "";
    let recentPath = "";
    let oldPath = "";
    try {
      await bootstrap.runPromise(
        Effect.gen(function* () {
          const workflow = yield* GitWorkflowService;
          const owned = yield* workflow.createWorktree({
            cwd: repoRoot,
            refName: "main",
            newRefName: "feat/owned",
            path: null,
          });
          ownedPath = owned.worktree.path;
          yield* Effect.promise(() => ageWorktree(ownedPath, OLD_ISO, OLD_DATE));

          const recent = yield* workflow.createWorktree({
            cwd: repoRoot,
            refName: "main",
            newRefName: "feat/recent",
            path: null,
          });
          recentPath = recent.worktree.path;
        }),
      );
    } finally {
      await bootstrap.dispose();
    }

    const callsWithoutOld: Array<{
      readonly statuses?: boolean;
      readonly includePaths?: ReadonlySet<string>;
    }> = [];
    const runtimeNoOld = makeHarness({
      baseDir,
      projects: [makeProject(repoRoot)],
      liveThreads: [makeThread("thread-owned", { worktreePath: ownedPath })],
      days: 7,
      onListWorktreeStatuses: (listInput) => {
        callsWithoutOld.push({
          ...(listInput.statuses !== undefined ? { statuses: listInput.statuses } : {}),
          ...(listInput.includePaths !== undefined ? { includePaths: listInput.includePaths } : {}),
        });
      },
    });
    try {
      const preview = await runtimeNoOld.runPromise(
        Effect.gen(function* () {
          const sweeper = yield* WorktreeAutoCleanupSweeper;
          return yield* sweeper.previewCleanup({});
        }),
      );
      expect(preview.candidates).toEqual([]);
      expect(preview.keptUnusedCount).toBe(1);
      // Only Stage 1 (`statuses: false`) should run when no worktrees are old and unowned.
      expect(callsWithoutOld).toHaveLength(1);
      expect(callsWithoutOld[0]?.statuses).toBe(false);
    } finally {
      await runtimeNoOld.dispose();
    }

    // Add one old unowned worktree; Stage 2 should probe ONLY that worktree.
    const addOld = makeHarness({ baseDir, projects: [makeProject(repoRoot)], days: 7 });
    try {
      await addOld.runPromise(
        Effect.gen(function* () {
          const workflow = yield* GitWorkflowService;
          const old = yield* workflow.createWorktree({
            cwd: repoRoot,
            refName: "main",
            newRefName: "feat/old",
            path: null,
          });
          oldPath = old.worktree.path;
          yield* Effect.promise(() => ageWorktree(oldPath, OLD_ISO, OLD_DATE));
        }),
      );
    } finally {
      await addOld.dispose();
    }

    const callsWithOld: Array<{
      readonly statuses?: boolean;
      readonly includePaths?: ReadonlySet<string>;
    }> = [];
    const runtimeWithOld = makeHarness({
      baseDir,
      projects: [makeProject(repoRoot)],
      liveThreads: [makeThread("thread-owned", { worktreePath: ownedPath })],
      days: 7,
      onListWorktreeStatuses: (listInput) => {
        callsWithOld.push({
          ...(listInput.statuses !== undefined ? { statuses: listInput.statuses } : {}),
          ...(listInput.includePaths !== undefined ? { includePaths: listInput.includePaths } : {}),
        });
      },
    });
    try {
      const preview = await runtimeWithOld.runPromise(
        Effect.gen(function* () {
          const sweeper = yield* WorktreeAutoCleanupSweeper;
          return yield* sweeper.previewCleanup({});
        }),
      );
      expect(preview.candidates.map((c) => c.path)).toEqual([oldPath]);
      expect(preview.keptUnusedCount).toBe(1);
      expect(callsWithOld).toHaveLength(2);
      expect(callsWithOld[0]?.statuses).toBe(false);
      expect(callsWithOld[1]?.statuses).toBeUndefined();
      expect([...(callsWithOld[1]?.includePaths ?? [])]).toEqual([oldPath]);
      expect(recentPath.length).toBeGreaterThan(0);
    } finally {
      await runtimeWithOld.dispose();
    }

    // An owned worktree that is also locked preserves evaluator ordering (`locked` before `in-use`).
    git(repoRoot, ["worktree", "lock", "--reason", "manual hold", ownedPath]);
    const runtimeOwnedLocked = makeHarness({
      baseDir,
      projects: [makeProject(repoRoot)],
      liveThreads: [makeThread("thread-owned", { worktreePath: ownedPath })],
      days: 7,
    });
    try {
      const preview = await runtimeOwnedLocked.runPromise(
        Effect.gen(function* () {
          const sweeper = yield* WorktreeAutoCleanupSweeper;
          return yield* sweeper.previewCleanup({});
        }),
      );
      expect(preview.candidates.map((c) => c.path)).toEqual([oldPath]);
      expect(preview.keptUnusedCount).toBe(2);
    } finally {
      await runtimeOwnedLocked.dispose();
    }
  });
});
