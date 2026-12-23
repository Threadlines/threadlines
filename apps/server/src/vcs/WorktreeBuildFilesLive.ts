// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import type {
  GitCommandError,
  OrchestrationProjectShell,
  VcsWorktreeStatus,
} from "@threadlines/contracts";
import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";
import { setupProjectScript } from "@threadlines/shared/projectScripts";
import { threadLastActivityAt } from "@threadlines/shared/threadFiling";
import { resolveWorktreeLatestActivityMs } from "@threadlines/shared/worktreeAutoCleanup";
import { isWorkspacePathAtOrInside } from "@threadlines/shared/worktreeUsage";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import { ChildProcessSpawner } from "effect/process";

import { ServerConfig } from "../config.ts";
import { readAllProcessRows } from "../diagnostics/ProcessDiagnostics.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { readUserProcessCwdsStrict, type StrictProcessCwdsResult } from "../preview/processCwd.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { makeRemoveWorker } from "../storage/removeWorker.ts";
import { runsFromFolder } from "../storage/toolProcesses.ts";
import { GitVcsDriver } from "./GitVcsDriver.ts";
import {
  type ClearProjectInput,
  type ClearWorktreeResult,
  WorktreeBuildFiles,
  type WorktreeBuildFilesShape,
  type WorktreeBuildFilesSurvey,
  type WorktreeKeptFor,
} from "./WorktreeBuildFiles.ts";
import {
  findClearableFolders,
  type FoundFolder,
  newestChangeInFolders,
  readRealFolderIdentity,
} from "./clearableFolders.ts";
import { makeClearedWorktrees, type Rename } from "./clearedWorktrees.ts";
import { readMountPoints, type RemoveHolding } from "./removeFolderTree.ts";
import { setupHash } from "./storedWorktrees.ts";
import { closeWorktree, worktreeCleanupLock } from "./worktreeGate.ts";
import {
  makeReadWorktreeOwnership,
  readWorktreeActivityTimestampsMs,
  safeRealPath,
  type ReleaseWorktreeOwners,
  type WorktreeOwnership,
  type WorktreeOwnershipOptions,
} from "./worktreeOwnership.ts";
import { resolveLinkedWorktreeAdminDir } from "./worktreeRoots.ts";
import { IDLE_WORKTREE_DAYS, selectIdleOwners, storageActivity } from "./worktreeStoragePolicy.ts";

const DAY_MS = 86_400_000;
/** However short the wait: a build that still runs writes something in this time. */
const QUIET_MS = 10 * 60_000;
/** Each one is two git commands, and other work goes on meanwhile. */
const SURVEY_CONCURRENCY = 4;
/** Starts wait at the gate meanwhile, so checks that hang must give up. */
const CHECKS_TIMEOUT = Duration.minutes(2);
/** What was seen before a longer wait for the repository is too old to act on. */
const PERMIT_WAIT_MS = 10_000;

export interface WorktreeBuildFilesLiveOptions extends WorktreeOwnershipOptions {
  readonly platform?: NodeJS.Platform;
  readonly rename?: Rename;
  readonly readUserProcessCwds?: () => Promise<StrictProcessCwdsResult>;
  /** What every program was started with. Null when that can't be read. */
  readonly readCommands?: () => Promise<ReadonlyArray<{ readonly command: string }> | null>;
  readonly readMounts?: () => Promise<ReadonlyArray<string>>;
  readonly permitWaitMs?: number;
  /** Deletes a folder set aside. In a process of its own unless given. */
  readonly remove?: RemoveHolding;
}

/** What is read once for a whole survey, or again for each clear. */
interface Usage {
  readonly ownership: WorktreeOwnership;
  readonly programs: StrictProcessCwdsResult;
  /** Command lines, which a wait of 7 days does without. Null when they could not be read. */
  readonly commands: ReadonlyArray<{ readonly command: string }> | null;
  /** Null when they could not be read. */
  readonly mounts: ReadonlyArray<string> | null;
  readonly nowMs: number;
}

interface Inspected {
  readonly lastUsedMs: number;
  readonly folders: ReadonlyArray<FoundFolder>;
  readonly blocked: string | null;
  readonly keptFor: WorktreeKeptFor | null;
  /** `readSigns` at the check, to tell whether anything happened there since. */
  readonly signs: ReadonlyArray<number>;
  /** When a thread there last did something. Someone only looking at one doesn't count. */
  readonly workedMs: number;
}

interface InspectOptions {
  /** How long nobody may have used it for. */
  readonly idleMs: number;
  /** As in `survey`. */
  readonly kept: boolean;
}

/** A folder that was checked, with what tells it from another at the same place. */
interface CheckedFolder extends FoundFolder {
  readonly identity: string | null;
}

/** The main checkout of one or more open projects. */
interface ProjectCheckout {
  readonly project: OrchestrationProjectShell;
  readonly worktree: VcsWorktreeStatus;
  readonly realPath: string;
  /** The open projects' own folders, which can be deeper than the checkout. */
  readonly projectFolders: ReadonlyArray<string>;
  readonly otherWorktrees: ReadonlyArray<string>;
}

/** Whatever its age: `inspect` has the wait, and counts a thread's own activity in it. */
const releaseUnused: ReleaseWorktreeOwners = (input) =>
  selectIdleOwners({ ...input, needsBranch: false, idleDays: 0 });

const isCargoFolder = (ignored: string) => ignored === "target/" || ignored.endsWith("/target/");

const readIdentities = (realPath: string, folders: ReadonlyArray<FoundFolder>) =>
  Effect.promise(() =>
    Promise.all(
      folders.map(async (folder): Promise<CheckedFolder> => ({
        ...folder,
        identity: await readRealFolderIdentity(NodePath.join(realPath, folder.path)),
      })),
    ),
  );

/** False when a link or another folder took the place of one. */
async function areStillThere(realPath: string, folders: ReadonlyArray<CheckedFolder>) {
  for (const folder of folders) {
    const absolute = NodePath.join(realPath, folder.path);
    const identity = await readRealFolderIdentity(absolute);
    if (identity === null || identity !== folder.identity) return false;
    if ((await safeRealPath(absolute)) !== absolute) return false;
  }
  return true;
}

/** When what shows use last changed: the worktree folder, Git's files and the build files. */
async function readSigns(
  realPath: string,
  folders: ReadonlyArray<FoundFolder>,
): Promise<ReadonlyArray<number>> {
  const timestamps = await readWorktreeActivityTimestampsMs(realPath);
  const builtMs = await newestChangeInFolders(
    folders.map((folder) => NodePath.join(realPath, folder.path)),
    Infinity,
  );
  return [...(timestamps ?? [Infinity]), builtMs];
}

const NOTHING_LEFT = "Nothing left to clear.";
const CHANGED = "Files changed during the check.";
const CHANGED_SINCE_SCAN = "Used since the scan.";
const NO_PROGRAMS = "Could not check for running programs.";
const BUSY = "The repository was busy.";
const BUILDING = "Packages or build files changed in the last 10 minutes.";
const usedLately = (idleMs: number) =>
  idleMs === DAY_MS ? "Used in the last 24 hours." : `Used in the last ${idleMs / DAY_MS} days.`;

export const makeWorktreeBuildFiles = (options?: WorktreeBuildFilesLiveOptions) =>
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig;
    const git = yield* GitVcsDriver;
    const gitWorkflow = yield* GitWorkflowService;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const providerService = yield* Effect.serviceOption(ProviderService);
    const readOwnership = yield* makeReadWorktreeOwnership(options);
    const readUserProcessCwds = options?.readUserProcessCwds ?? readUserProcessCwdsStrict;
    const readMounts = options?.readMounts ?? readMountPoints;
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    const readCommands =
      options?.readCommands ??
      (() =>
        Option.isNone(spawner)
          ? Promise.resolve(null)
          : Effect.runPromise(
              readAllProcessRows().pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
                Effect.orElseSucceed(() => null),
              ),
            ));
    const platform = options?.platform ?? process.platform;
    const permitWaitMs = options?.permitWaitMs ?? PERMIT_WAIT_MS;
    const cleared = makeClearedWorktrees(stateDir);
    const scope = yield* Effect.scope;
    const removeInWorker = yield* makeRemoveWorker;
    const remove: RemoveHolding =
      options?.remove ??
      ((target, identity) =>
        Effect.runPromise(removeInWorker({ target, identity, onlyLinks: false })));
    const finishClear = (worktreePath: string) =>
      Effect.tryPromise(() => cleared.finish(worktreePath, readMounts, remove));

    const readUsage = (
      operation: string,
      release?: ReleaseWorktreeOwners,
      withCommands = false,
    ): Effect.Effect<Usage, GitCommandError> =>
      Effect.gen(function* () {
        const ownership = yield* readOwnership(operation, undefined, release);
        const [programs, mounts, commands] = yield* Effect.promise(() =>
          Promise.all([
            readUserProcessCwds().catch(() => ({
              complete: false,
              cwds: new Map<number, string>(),
            })),
            readMounts().catch(() => null),
            withCommands ? readCommands().catch(() => null) : null,
          ]),
        );
        return { ownership, programs, commands, mounts, nowMs: yield* Clock.currentTimeMillis };
      });

    /** Cheap checks first: most worktrees never get as far as git. */
    const inspect = (
      worktree: VcsWorktreeStatus,
      realPath: string,
      usage: Usage,
      options: InspectOptions,
    ): Effect.Effect<Inspected> =>
      Effect.gen(function* () {
        const { ownership, programs, commands, mounts, nowMs } = usage;
        const [timestamps, adminDir] = yield* Effect.promise(() =>
          Promise.all([
            readWorktreeActivityTimestampsMs(realPath),
            resolveLinkedWorktreeAdminDir(realPath),
          ]),
        );
        const threads = ownership.threads.filter(
          (thread) =>
            thread.worktreePath === worktree.path ||
            [thread.worktreePath, thread.effectiveCwd].some(
              (folder) => folder && isWorkspacePathAtOrInside(folder, realPath),
            ),
        );
        const activity = threads.map(storageActivity).filter(Number.isFinite);
        const workedMs = Math.max(
          0,
          ...threads
            .flatMap((thread) => [thread.createdAt, threadLastActivityAt(thread)])
            .map(Date.parse)
            .filter(Number.isFinite),
        );
        let lastUsedMs = Math.max(
          0,
          ...activity,
          resolveWorktreeLatestActivityMs([worktree.createdAt, ...(timestamps ?? [])]) ?? 0,
        );
        const isRecent = () => options.idleMs > 0 && nowMs - lastUsedMs < options.idleMs;
        const blocked = (
          reason: string,
          keptFor: WorktreeKeptFor = "other",
          folders: ReadonlyArray<FoundFolder> = [],
        ): Inspected => ({ lastUsedMs, folders, blocked: reason, keptFor, signs: [], workedMs });
        /** One that stays, with what it holds when that was asked for. */
        const kept = (reason: string, keptFor: WorktreeKeptFor) =>
          Effect.gen(function* () {
            const ignored =
              options.kept && mounts !== null && git.readIgnoredPaths
                ? yield* git.readIgnoredPaths(realPath)
                : null;
            return blocked(
              reason,
              keptFor,
              ignored === null
                ? []
                : yield* Effect.promise(() => findClearableFolders(realPath, ignored, mounts!)),
            );
          });

        if (!worktree.managed) return blocked("Not made by Threadlines.");
        if (ownership.excludeStandbyRealPaths.has(realPath)) {
          return yield* kept("Kept ready for a new thread.", "other");
        }
        if (worktree.lockReason !== null) return yield* kept("Locked in Git.", "other");
        if (worktree.prunable) return blocked("No longer listed by Git.");
        if (adminDir === null) return blocked("Jujutsu workspaces can't be cleared.");
        if (timestamps === null) {
          return blocked("Could not tell the time of last use.");
        }
        if (isRecent() && !options.kept) return blocked(usedLately(options.idleMs), "recent");
        if (ownership.ownerRealPaths.some((owner) => isWorkspacePathAtOrInside(owner, realPath))) {
          return yield* kept("Still needed by a thread, terminal or agent.", "use");
        }
        if ([...programs.cwds.values()].some((cwd) => isWorkspacePathAtOrInside(cwd, realPath))) {
          return yield* kept("In use by a running program.", "use");
        }
        if (!programs.complete || mounts === null) return yield* kept(NO_PROGRAMS, "other");
        // A server or build started from another folder still names its files here.
        if (options.kept || options.idleMs < IDLE_WORKTREE_DAYS * DAY_MS) {
          if (commands === null) return yield* kept(NO_PROGRAMS, "other");
          if ([realPath, worktree.path].some((at) => runsFromFolder(commands, at, platform))) {
            return yield* kept("In use by a running program.", "use");
          }
        }
        const state = git.readCleanWorktree ? yield* git.readCleanWorktree(realPath) : null;
        if (state === null) {
          return yield* kept(
            "Uncommitted or untracked files, or Git could not check for them.",
            "changes",
          );
        }
        lastUsedMs = Math.max(
          lastUsedMs,
          resolveWorktreeLatestActivityMs([state.lastCommitAt]) ?? 0,
        );
        if (isRecent() && !options.kept) return blocked(usedLately(options.idleMs), "recent");
        const folders = yield* Effect.promise(() =>
          findClearableFolders(realPath, state.ignored, mounts),
        );
        const quietMs = Math.max(options.idleMs, QUIET_MS);
        const builtMs = yield* Effect.promise(() =>
          newestChangeInFolders(
            folders.map((folder) => NodePath.join(realPath, folder.path)),
            options.kept ? Infinity : nowMs - quietMs,
          ),
        );
        if (!Number.isFinite(builtMs)) {
          lastUsedMs = nowMs;
          return blocked("Could not read the build files.");
        }
        lastUsedMs = Math.max(lastUsedMs, builtMs);
        if (isRecent()) return blocked(usedLately(options.idleMs), "recent", folders);
        if (nowMs - builtMs < quietMs) return blocked(BUILDING, "use", folders);
        return {
          lastUsedMs,
          folders,
          blocked: null,
          keptFor: null,
          signs: [...timestamps, builtMs],
          workedMs,
        };
      });

    const listWorktrees = (
      project: OrchestrationProjectShell,
      includePaths?: ReadonlySet<string>,
    ) =>
      gitWorkflow
        .listWorktreeStatuses({
          cwd: project.workspaceRoot,
          statuses: false,
          ...(includePaths ? { includePaths } : {}),
        })
        .pipe(
          Effect.map(({ worktrees }) =>
            worktrees.filter((worktree) => !worktree.isRoot && !worktree.missing),
          ),
        );

    /** Every project once, though two can point at the same repository. */
    const listAll = (projects: ReadonlyArray<OrchestrationProjectShell>) =>
      Effect.gen(function* () {
        const listed = yield* Effect.forEach(
          projects,
          (project) =>
            listWorktrees(project).pipe(
              Effect.flatMap(
                Effect.forEach((worktree) =>
                  Effect.promise(async () => ({
                    project,
                    worktree,
                    realPath: await safeRealPath(worktree.path),
                  })),
                ),
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("vcs.worktree-build-files.list-failed", {
                  projectId: project.id,
                  cause,
                }).pipe(Effect.as([])),
              ),
            ),
          { concurrency: SURVEY_CONCURRENCY },
        );
        const seen = new Set<string>();
        return listed.flat().filter(({ realPath }) => {
          const key = normalizeFilesystemPathForComparison(realPath);
          return seen.has(key) ? false : (seen.add(key), true);
        });
      });

    const survey: WorktreeBuildFilesShape["survey"] = ({ kept, only }) =>
      Effect.gen(function* () {
        const usage = yield* readUsage("WorktreeBuildFiles.survey", releaseUnused, kept);
        const listed = yield* listAll(usage.ownership.workspaceProjects);
        return yield* Effect.forEach(
          only ? listed.filter(({ worktree }) => only.has(worktree.path)) : listed,
          ({ project, worktree, realPath }) =>
            inspect(worktree, realPath, usage, {
              idleMs: IDLE_WORKTREE_DAYS * DAY_MS,
              kept,
            }).pipe(
              Effect.map((found): WorktreeBuildFilesSurvey => ({
                path: worktree.path,
                projectTitle: project.title,
                branch: worktree.refName,
                lastUsedMs: found.lastUsedMs,
                folders: found.folders.map((folder) => ({
                  path: NodePath.join(realPath, folder.path),
                  kind: folder.kind,
                })),
                blocked: found.blocked,
                keptFor: found.keptFor,
              })),
            ),
          { concurrency: SURVEY_CONCURRENCY },
        );
      }).pipe(Effect.withSpan("WorktreeBuildFiles.survey", { attributes: { kept } }));

    const listProjectCheckouts = (projects: ReadonlyArray<OrchestrationProjectShell>) =>
      Effect.gen(function* () {
        const listed = yield* Effect.forEach(
          projects,
          (project) =>
            gitWorkflow.listWorktreeStatuses({ cwd: project.workspaceRoot, statuses: false }).pipe(
              Effect.flatMap(({ worktrees }) =>
                Effect.promise(async (): Promise<ProjectCheckout | null> => {
                  const present = await Promise.all(
                    worktrees
                      .filter((worktree) => !worktree.missing)
                      .map(async (worktree) => ({
                        worktree,
                        realPath: await safeRealPath(worktree.path),
                      })),
                  );
                  const projectFolder = await safeRealPath(project.workspaceRoot);
                  const around = present
                    .filter((entry) => isWorkspacePathAtOrInside(projectFolder, entry.realPath))
                    .toSorted((left, right) => right.realPath.length - left.realPath.length)[0];
                  // Someone opened a linked worktree as a project of its own.
                  if (!around?.worktree.isRoot) return null;
                  return {
                    ...around,
                    project,
                    projectFolders: [projectFolder],
                    otherWorktrees: present
                      .filter((entry) => entry !== around)
                      .map((entry) => entry.realPath),
                  };
                }),
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("vcs.worktree-build-files.list-failed", {
                  projectId: project.id,
                  cause,
                }).pipe(Effect.as(null)),
              ),
            ),
          { concurrency: SURVEY_CONCURRENCY },
        );
        const checkouts = new Map<string, ProjectCheckout>();
        for (const checkout of listed) {
          if (checkout === null) continue;
          const key = normalizeFilesystemPathForComparison(checkout.realPath);
          const known = checkouts.get(key);
          checkouts.set(
            key,
            known
              ? {
                  ...known,
                  projectFolders: [...known.projectFolders, ...checkout.projectFolders],
                }
              : checkout,
          );
        }
        return [...checkouts.values()];
      });

    /** As `inspect`, for a checkout the user works in: no idle time, and changes are fine. */
    const inspectProject = (checkout: ProjectCheckout, usage: Usage): Effect.Effect<Inspected> =>
      Effect.gen(function* () {
        const { ownership, programs, mounts, nowMs } = usage;
        const { realPath } = checkout;
        const activity = ownership.threads
          .filter((thread) => thread.projectId === checkout.project.id && !thread.worktreePath)
          .map(storageActivity)
          .filter(Number.isFinite);
        const touched = yield* Effect.promise(() =>
          Promise.all(
            ["", ".git/HEAD", ".git/index"].map((file) =>
              NodeFs.stat(NodePath.join(realPath, file)).then(
                (info) => info.mtimeMs,
                () => 0,
              ),
            ),
          ),
        );
        const lastUsedMs = Math.max(0, ...activity, ...touched);
        const blocked = (reason: string, keptFor: WorktreeKeptFor = "other"): Inspected => ({
          lastUsedMs,
          folders: [],
          blocked: reason,
          keptFor,
          signs: [],
          workedMs: 0,
        });
        const isInside = (folder: string) => isWorkspacePathAtOrInside(folder, realPath);
        if (ownership.activeRealPaths.some(isInside)) {
          return blocked("In use by an open agent or terminal.", "use");
        }
        // This server's own folder is wherever `threadlines` was started. On
        // Windows the list has its program file instead, which has to stay.
        const isOwnFolder = (pid: number) => pid === process.pid && platform !== "win32";
        if ([...programs.cwds].some(([pid, cwd]) => !isOwnFolder(pid) && isInside(cwd))) {
          return blocked("In use by a running program.", "use");
        }
        if (!programs.complete || mounts === null) return blocked(NO_PROGRAMS);
        const ignored = git.readIgnoredPaths ? yield* git.readIgnoredPaths(realPath) : null;
        if (ignored === null) return blocked("Git could not read the files.");
        const found = yield* Effect.promise(() =>
          findClearableFolders(realPath, ignored.filter(isCargoFolder), mounts),
        );
        const folders = found.filter((folder) => {
          const absolute = NodePath.join(realPath, folder.path);
          return (
            checkout.projectFolders.some((root) => isWorkspacePathAtOrInside(absolute, root)) &&
            // Someone's work can be in there, or it can be in someone's work.
            !checkout.otherWorktrees.some(
              (other) =>
                isWorkspacePathAtOrInside(other, absolute) ||
                isWorkspacePathAtOrInside(absolute, other),
            ) &&
            !ownership.ownerRealPaths.some((owner) => isWorkspacePathAtOrInside(owner, absolute))
          );
        });
        const builtMs = yield* Effect.promise(() =>
          newestChangeInFolders(
            folders.map((folder) => NodePath.join(realPath, folder.path)),
            Infinity,
          ),
        );
        if (!Number.isFinite(builtMs)) {
          return blocked("Could not read the build files.");
        }
        return {
          lastUsedMs: Math.min(nowMs, Math.max(lastUsedMs, builtMs)),
          folders,
          blocked: null,
          keptFor: null,
          signs: [],
          workedMs: 0,
        };
      });

    const surveyProjects: WorktreeBuildFilesShape["surveyProjects"] = Effect.gen(function* () {
      const usage = yield* readUsage("WorktreeBuildFiles.surveyProjects");
      return yield* Effect.forEach(
        yield* listProjectCheckouts(usage.ownership.workspaceProjects),
        (checkout) =>
          inspectProject(checkout, usage).pipe(
            Effect.map((found): WorktreeBuildFilesSurvey => ({
              path: checkout.worktree.path,
              projectTitle: checkout.project.title,
              branch: checkout.worktree.refName,
              lastUsedMs: found.lastUsedMs,
              folders: found.folders.map((folder) => ({
                path: NodePath.join(checkout.realPath, folder.path),
                kind: folder.kind,
              })),
              blocked: found.blocked,
              keptFor: found.keptFor,
            })),
          ),
        { concurrency: SURVEY_CONCURRENCY },
      );
    }).pipe(Effect.withSpan("WorktreeBuildFiles.surveyProjects"));

    /** Finishes what a stop or a locked file cut short. */
    const recover = (onlyProbes: boolean) =>
      Effect.gen(function* () {
        for (const record of yield* Effect.promise(() => cleared.list())) {
          if (onlyProbes && record.probe === null) continue;
          yield* worktreeCleanupLock
            .withPermits(1)(finishClear(record.path))
            .pipe(
              Effect.tap(({ unknown }) =>
                unknown.length > 0
                  ? Effect.logWarning("vcs.worktree-build-files.unknown-folder", {
                      path: record.path,
                      unknown,
                    })
                  : Effect.void,
              ),
              Effect.catchCause((cause) =>
                Effect.logWarning("vcs.worktree-build-files.recovery-failed", {
                  path: record.path,
                  cause,
                }),
              ),
            );
        }
      });
    const retryProbes = recover(true).pipe(
      Effect.repeat({ schedule: Schedule.spaced(Duration.seconds(10)), times: 30 }),
    );

    /** The last step of every clear. Can't be interrupted, so its result is always known. */
    const moveOut = (
      input: {
        readonly path: string;
        readonly realPath: string;
        readonly folders: ReadonlyArray<CheckedFolder>;
        readonly setupHash: string | null;
        readonly setupRan: boolean;
        readonly nowMs: number;
        readonly isProject: boolean;
      },
      moved: (result: ClearWorktreeResult) => void,
    ): Effect.Effect<ClearWorktreeResult> =>
      Effect.uninterruptible(
        Effect.promise(async (): Promise<ClearWorktreeResult> => {
          const { path, realPath, nowMs } = input;
          const skipped = (reason: string): ClearWorktreeResult => ({
            status: "skipped",
            path,
            reason,
          });
          const rename = options?.rename ? { rename: options.rename } : {};
          // Never for a project's own folder, which the user can have open
          // anywhere. Windows says no to moving a `target` with a file open in
          // it. A program that runs from there was looked for before.
          if (
            platform === "win32" &&
            !input.isProject &&
            !(await cleared.isFolderFree({ path: realPath, nowMs, ...rename }))
          ) {
            return skipped("In use by a running program.");
          }
          const { moved: gone, failure } = await cleared.moveOut({
            path: realPath,
            folders: input.folders.map((folder) => ({ ...folder, identity: folder.identity! })),
            setupHash: input.setupHash,
            setupRan: input.setupRan,
            nowMs,
            leaveModifiedTime: input.isProject,
            ...rename,
          });
          if (failure === null) {
            return {
              status: "cleared",
              path,
              folders: gone.map((folder) => NodePath.join(realPath, folder.path)),
            };
          }
          return gone.length > 0 ? { status: "failed", path, reason: failure } : skipped(failure);
        }).pipe(Effect.tap((result) => Effect.sync(() => moved(result)))),
      );

    const clearChecked = (
      input: Parameters<WorktreeBuildFilesShape["clear"]>[0],
      realPath: string,
      moved: (result: ClearWorktreeResult) => void,
    ): Effect.Effect<ClearWorktreeResult, GitCommandError> =>
      Effect.gen(function* () {
        const skipped = (reason: string): ClearWorktreeResult => ({
          status: "skipped",
          path: input.path,
          reason,
        });
        const { seenAtMs } = input;
        const idleMs = seenAtMs === undefined ? (input.idleDays ?? IDLE_WORKTREE_DAYS) * DAY_MS : 0;
        const usage = yield* readUsage(
          "WorktreeBuildFiles.clear",
          releaseUnused,
          idleMs < IDLE_WORKTREE_DAYS * DAY_MS,
        );
        const include = new Set([input.path, realPath]);
        let found: { project: OrchestrationProjectShell; worktree: VcsWorktreeStatus } | undefined;
        for (const project of usage.ownership.workspaceProjects) {
          const [worktree] = yield* listWorktrees(project, include).pipe(
            Effect.orElseSucceed(() => []),
          );
          if (worktree) {
            found = { project, worktree };
            break;
          }
        }
        if (!found) return skipped("Not a worktree of an open project.");
        const { project, worktree } = found;
        const inspected = yield* inspect(worktree, realPath, usage, { idleMs, kept: false });
        if (inspected.blocked !== null) return skipped(inspected.blocked);
        // Another install or build at the same path is not what they were shown,
        // and another thread may have taken it over.
        if (
          seenAtMs !== undefined &&
          [...inspected.signs, inspected.workedMs].some((at) => at > seenAtMs)
        ) {
          return skipped(CHANGED_SINCE_SCAN);
        }
        const shown =
          input.folders && new Set(input.folders.map(normalizeFilesystemPathForComparison));
        const folders = yield* readIdentities(
          realPath,
          inspected.folders.filter(
            ({ kind, path }) =>
              input.kinds.includes(kind) &&
              shown?.has(normalizeFilesystemPathForComparison(NodePath.join(realPath, path))) !==
                false,
          ),
        );
        if (folders.length === 0) return skipped(NOTHING_LEFT);

        const script = setupProjectScript(project.scripts);
        const owner = usage.ownership.releasedOwners.get(worktree.path);
        const setupRan =
          script !== null && owner !== undefined && projectionSnapshotQuery.hasStartedWorktreeSetup
            ? yield* projectionSnapshotQuery
                .hasStartedWorktreeSetup(
                  owner.threadId,
                  worktree.path,
                  script.id,
                  setupHash(script.command),
                )
                .pipe(Effect.orElseSucceed(() => false))
            : false;

        const move = Effect.gen(function* () {
          const changed = skipped(CHANGED);
          // Whoever had the repository before may have worked in this worktree.
          if ((yield* Clock.currentTimeMillis) - askedMs > permitWaitMs) {
            return skipped(BUSY);
          }
          const [latest] = yield* listWorktrees(project, new Set([worktree.path]));
          if (
            !latest ||
            !latest.managed ||
            latest.lockReason !== null ||
            latest.prunable ||
            latest.refName !== worktree.refName
          ) {
            return changed;
          }
          const state = git.readCleanWorktree ? yield* git.readCleanWorktree(realPath) : null;
          const stillThere = new Set(state?.ignored);
          if (folders.some((folder) => !stillThere.has(`${folder.path}/`))) return changed;
          const nowMs = yield* Clock.currentTimeMillis;
          // Everything git can't see: a link in place of a folder, or a build.
          const unchanged = yield* Effect.promise(async () => {
            if (!(await areStillThere(realPath, folders))) return false;
            const signs = await readSigns(realPath, inspected.folders);
            return (
              signs.length === inspected.signs.length &&
              signs.every((at, index) => at === inspected.signs[index])
            );
          });
          if (!unchanged) return changed;

          return yield* moveOut(
            {
              path: input.path,
              realPath,
              folders,
              setupHash: setupHash(script?.command),
              setupRan,
              nowMs,
              isProject: false,
            },
            moved,
          );
        });

        const askedMs = yield* Clock.currentTimeMillis;
        return yield* git.withWorktreeMutationPermit
          ? git.withWorktreeMutationPermit(project.workspaceRoot, move)
          : Effect.succeed(skipped("Git can't clear files there."));
      });

    const clearProjectChecked = (
      input: ClearProjectInput,
      realPath: string,
      moved: (result: ClearWorktreeResult) => void,
    ): Effect.Effect<ClearWorktreeResult, GitCommandError> =>
      Effect.gen(function* () {
        const skipped = (reason: string): ClearWorktreeResult => ({
          status: "skipped",
          path: input.path,
          reason,
        });
        const usage = yield* readUsage("WorktreeBuildFiles.clearProject");
        const checkout = (yield* listProjectCheckouts(usage.ownership.workspaceProjects)).find(
          (entry) => entry.realPath === realPath,
        );
        if (!checkout) return skipped("Not the main folder of an open project.");
        const inspected = yield* inspectProject(checkout, usage);
        if (inspected.blocked !== null) return skipped(inspected.blocked);
        const shown = new Set(input.folders.map(normalizeFilesystemPathForComparison));
        const folders = yield* readIdentities(
          realPath,
          inspected.folders.filter(({ path }) =>
            shown.has(normalizeFilesystemPathForComparison(NodePath.join(realPath, path))),
          ),
        );
        if (folders.length === 0) return skipped(NOTHING_LEFT);
        const paths = folders.map((folder) => NodePath.join(realPath, folder.path));
        const builtMs = yield* Effect.promise(() => newestChangeInFolders(paths, Infinity));

        const askedMs = yield* Clock.currentTimeMillis;
        const move = Effect.gen(function* () {
          if ((yield* Clock.currentTimeMillis) - askedMs > permitWaitMs) return skipped(BUSY);
          const ignored = git.readIgnoredPaths ? yield* git.readIgnoredPaths(realPath) : null;
          const stillIgnored = new Set(ignored);
          if (folders.some((folder) => !stillIgnored.has(`${folder.path}/`)))
            return skipped(CHANGED);
          const unchanged = yield* Effect.promise(
            async () =>
              (await areStillThere(realPath, folders)) &&
              (await newestChangeInFolders(paths, Infinity)) === builtMs,
          );
          if (!unchanged) return skipped(CHANGED);
          return yield* moveOut(
            {
              path: input.path,
              realPath,
              folders,
              setupHash: null,
              setupRan: false,
              nowMs: yield* Clock.currentTimeMillis,
              isProject: true,
            },
            moved,
          );
        });
        return yield* git.withWorktreeMutationPermit
          ? git.withWorktreeMutationPermit(checkout.project.workspaceRoot, move)
          : Effect.succeed(skipped("Git can't clear files there."));
      });

    /** What every clear does around its own checks: takes the folder alone, then deletes. */
    const clearAlone = (
      input: { readonly path: string },
      check: (
        realPath: string,
        moved: (result: ClearWorktreeResult) => void,
      ) => Effect.Effect<ClearWorktreeResult, GitCommandError>,
      standbyFolders: ReadonlyArray<string> = [],
    ): Effect.Effect<ClearWorktreeResult> =>
      worktreeCleanupLock
        .withPermits(1)(
          Effect.gen(function* () {
            const realPath = yield* Effect.promise(() => safeRealPath(input.path));
            const before = yield* finishClear(realPath);
            if (before.unknown.length > 0) {
              return {
                status: "skipped",
                path: input.path,
                reason: `An earlier clear left a folder Threadlines does not recognize. Check it and delete it yourself: ${before.unknown[0]}`,
              } satisfies ClearWorktreeResult;
            }
            // Before the gate closes: warming one up holds the worktree too.
            for (const folder of new Set([realPath, ...standbyFolders])) {
              if (Option.isNone(providerService)) break;
              if (!providerService.value.discardStandbysForCwd) break;
              yield* providerService.value.discardStandbysForCwd(folder).pipe(Effect.ignore);
            }
            let moved: ClearWorktreeResult | null = null;
            const result = yield* closeWorktree(
              realPath,
              check(realPath, (value) => (moved = value)).pipe(
                Effect.timeoutOption(CHECKS_TIMEOUT),
                Effect.map(
                  Option.getOrElse(
                    (): ClearWorktreeResult =>
                      // Folders that moved just as the time ran out still count.
                      moved ?? {
                        status: "skipped",
                        path: input.path,
                        reason: "The check took too long.",
                      },
                  ),
                ),
              ),
              Effect.succeed<ClearWorktreeResult>({
                status: "skipped",
                path: input.path,
                reason: "Something is starting there.",
              }),
            );
            if (result.status === "skipped") return result;
            const after = yield* finishClear(realPath);
            return result.status === "cleared" && after.left.length + after.unknown.length > 0
              ? ({
                  status: "failed",
                  path: input.path,
                  reason: "Some files are still in use. Threadlines will try to delete them again.",
                } satisfies ClearWorktreeResult)
              : result;
          }),
        )
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("vcs.worktree-build-files.clear-failed", {
              path: input.path,
              cause,
            }).pipe(
              Effect.as<ClearWorktreeResult>({
                status: "failed",
                path: input.path,
                reason: "Something went wrong while clearing.",
              }),
              // Windows can refuse to put the worktree back from its probe.
              Effect.tap(() => retryProbes.pipe(Effect.forkIn(scope))),
            ),
          ),
        );

    const clear: WorktreeBuildFilesShape["clear"] = (input) =>
      clearAlone(input, (realPath, moved) => clearChecked(input, realPath, moved)).pipe(
        Effect.withSpan("WorktreeBuildFiles.clear"),
      );

    const clearProject: WorktreeBuildFilesShape["clearProject"] = (input) =>
      Effect.gen(function* () {
        // A project can be a folder inside its checkout, with agents warmed up there.
        const { projects } = yield* projectionSnapshotQuery
          .getShellSnapshot({ includeRepositoryIdentities: false })
          .pipe(Effect.orElseSucceed(() => ({ projects: [] })));
        const folders = projects
          .map((project) => project.workspaceRoot)
          .filter((folder) => isWorkspacePathAtOrInside(folder, input.path));
        return yield* clearAlone(
          input,
          (realPath, moved) => clearProjectChecked(input, realPath, moved),
          folders,
        );
      }).pipe(Effect.withSpan("WorktreeBuildFiles.clearProject"));

    const isFolderFree: WorktreeBuildFilesShape["isFolderFree"] = (path) =>
      platform !== "win32"
        ? Effect.succeed(true)
        : Effect.gen(function* () {
            const realPath = yield* Effect.promise(() => safeRealPath(path));
            const nowMs = yield* Clock.currentTimeMillis;
            return yield* Effect.tryPromise(() =>
              cleared.isFolderFree({
                path: realPath,
                nowMs,
                ...(options?.rename ? { rename: options.rename } : {}),
              }),
            );
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("vcs.worktree-build-files.probe-failed", { path, cause }).pipe(
                // Windows can refuse to put the worktree back.
                Effect.andThen(retryProbes.pipe(Effect.forkIn(scope))),
                Effect.as(false),
              ),
            ),
          );

    // A worktree that is itself aside has to be back before anything looks for it.
    yield* recover(true);
    yield* recover(false).pipe(
      Effect.repeat(Schedule.spaced(Duration.hours(1))),
      Effect.forkScoped,
    );

    return {
      survey,
      clear,
      surveyProjects,
      clearProject,
      isFolderFree,
    } satisfies WorktreeBuildFilesShape;
  });

export const makeWorktreeBuildFilesLive = (options?: WorktreeBuildFilesLiveOptions) =>
  Layer.effect(WorktreeBuildFiles, makeWorktreeBuildFiles(options));

export const WorktreeBuildFilesLive = makeWorktreeBuildFilesLive();
