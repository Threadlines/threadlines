// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import type {
  GitCommandError,
  OrchestrationProjectShell,
  VcsWorktreeStatus,
} from "@threadlines/contracts";
import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";
import { setupProjectScript } from "@threadlines/shared/projectScripts";
import { resolveWorktreeLatestActivityMs } from "@threadlines/shared/worktreeAutoCleanup";
import { isWorkspacePathAtOrInside } from "@threadlines/shared/worktreeUsage";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import { ServerConfig } from "../config.ts";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { readUserProcessCwdsStrict, type StrictProcessCwdsResult } from "../preview/processCwd.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { makeRemoveWorker } from "../storage/removeWorker.ts";
import { GitVcsDriver } from "./GitVcsDriver.ts";
import {
  type ClearWorktreeResult,
  WorktreeBuildFiles,
  type WorktreeBuildFilesShape,
  type WorktreeBuildFilesSurvey,
} from "./WorktreeBuildFiles.ts";
import {
  findClearableFolders,
  type FoundFolder,
  newestChangeInFolders,
  readMountPoints,
  readRealFolderIdentity,
} from "./clearableFolders.ts";
import { makeClearedWorktrees, type RemoveHolding, type Rename } from "./clearedWorktrees.ts";
import { setupHash } from "./storedWorktrees.ts";
import { closeWorktree, worktreeCleanupLock } from "./worktreeGate.ts";
import {
  makeReadWorktreeOwnership,
  readWorktreeActivityTimestampsMs,
  safeRealPath,
  type WorktreeOwnership,
  type WorktreeOwnershipOptions,
} from "./worktreeOwnership.ts";
import { resolveLinkedWorktreeAdminDir } from "./worktreeRoots.ts";
import { IDLE_WORKTREE_DAYS, selectIdleOwners, storageActivity } from "./worktreeStoragePolicy.ts";

const IDLE_MS = IDLE_WORKTREE_DAYS * 86_400_000;
/** Each one is two git commands, and other work goes on meanwhile. */
const SURVEY_CONCURRENCY = 4;
/** Starts wait at the gate meanwhile, so checks that hang must give up. */
const CHECKS_TIMEOUT = Duration.minutes(2);
/** What was seen before a longer wait for the repository is too old to act on. */
const PERMIT_WAIT_MS = 10_000;
/** The user picks which project loses its build, so only one still going keeps it. */
const JUST_BUILT_MS = 10 * 60_000;

export interface WorktreeBuildFilesLiveOptions extends WorktreeOwnershipOptions {
  readonly platform?: NodeJS.Platform;
  readonly rename?: Rename;
  readonly readUserProcessCwds?: () => Promise<StrictProcessCwdsResult>;
  readonly readMounts?: () => Promise<ReadonlyArray<string>>;
  readonly permitWaitMs?: number;
  /** Deletes a folder set aside. In a process of its own unless given. */
  readonly remove?: RemoveHolding;
}

/** The main checkout of an open project. */
interface MainCheckout {
  readonly project: OrchestrationProjectShell;
  readonly realPath: string;
}

/** What is read once for a whole survey, or again for each clear. */
interface Usage {
  readonly ownership: WorktreeOwnership;
  readonly programs: StrictProcessCwdsResult;
  /** Null when they could not be read. */
  readonly mounts: ReadonlyArray<string> | null;
  readonly nowMs: number;
}

interface Inspected {
  readonly lastUsedMs: number;
  readonly folders: ReadonlyArray<FoundFolder>;
  readonly blocked: string | null;
}

const RECENT = `Used in the last ${IDLE_WORKTREE_DAYS} days.`;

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
    const platform = options?.platform ?? process.platform;
    const permitWaitMs = options?.permitWaitMs ?? PERMIT_WAIT_MS;
    const cleared = makeClearedWorktrees(stateDir);
    const scope = yield* Effect.scope;
    const worker = options?.remove ? null : yield* makeRemoveWorker;
    const remove: RemoveHolding =
      options?.remove ??
      ((target, identity) => Effect.runPromise(worker!({ target, identity, onlyLinks: false })));
    const finishClear = (worktreePath: string) =>
      Effect.tryPromise(() => cleared.finish(worktreePath, readMounts, remove));

    const readUsage = (operation: string): Effect.Effect<Usage, GitCommandError> =>
      Effect.gen(function* () {
        const ownership = yield* readOwnership(operation, undefined, (input) =>
          selectIdleOwners({ ...input, needsBranch: false }),
        );
        const [programs, mounts] = yield* Effect.promise(() =>
          Promise.all([
            readUserProcessCwds().catch(() => ({
              complete: false,
              cwds: new Map<number, string>(),
            })),
            readMounts().catch(() => null),
          ]),
        );
        return { ownership, programs, mounts, nowMs: yield* Clock.currentTimeMillis };
      });

    /** Cheap checks first: most worktrees never get as far as git. */
    const inspect = (
      worktree: VcsWorktreeStatus,
      realPath: string,
      usage: Usage,
    ): Effect.Effect<Inspected> =>
      Effect.gen(function* () {
        const { ownership, programs, mounts, nowMs } = usage;
        const [timestamps, adminDir] = yield* Effect.promise(() =>
          Promise.all([
            readWorktreeActivityTimestampsMs(realPath),
            resolveLinkedWorktreeAdminDir(realPath),
          ]),
        );
        const activity = ownership.threads
          .filter(
            (thread) =>
              thread.worktreePath === worktree.path ||
              [thread.worktreePath, thread.effectiveCwd].some(
                (folder) => folder && isWorkspacePathAtOrInside(folder, realPath),
              ),
          )
          .map(storageActivity)
          .filter(Number.isFinite);
        let lastUsedMs = Math.max(
          0,
          ...activity,
          resolveWorktreeLatestActivityMs([worktree.createdAt, ...(timestamps ?? [])]) ?? 0,
        );
        const isRecent = () => nowMs - lastUsedMs < IDLE_MS;
        const blocked = (reason: string): Inspected => ({
          lastUsedMs,
          folders: [],
          blocked: reason,
        });

        if (ownership.excludeStandbyRealPaths.has(realPath)) {
          return blocked("Kept ready for a new thread.");
        }
        if (!worktree.managed) return blocked("Threadlines did not make this worktree.");
        if (worktree.lockReason !== null) return blocked("Git has this worktree locked.");
        if (worktree.prunable) return blocked("Git no longer knows this worktree.");
        if (adminDir === null) return blocked("Jujutsu workspaces can't be cleared.");
        if (timestamps === null) {
          return blocked("Threadlines could not tell when it was last used.");
        }
        if (isRecent()) return blocked(RECENT);
        if (ownership.ownerRealPaths.some((owner) => isWorkspacePathAtOrInside(owner, realPath))) {
          return blocked("A thread, terminal or agent still needs it.");
        }
        if ([...programs.cwds.values()].some((cwd) => isWorkspacePathAtOrInside(cwd, realPath))) {
          return blocked("A program is running in it.");
        }
        if (!programs.complete || mounts === null) {
          return blocked("Threadlines could not check whether a program is using it.");
        }
        const state = git.readCleanWorktree ? yield* git.readCleanWorktree(realPath) : null;
        if (state === null) {
          return blocked("It has uncommitted or untracked files, or Git could not read it.");
        }
        lastUsedMs = Math.max(
          lastUsedMs,
          resolveWorktreeLatestActivityMs([state.lastCommitAt]) ?? 0,
        );
        if (isRecent()) return blocked(RECENT);
        const folders = yield* Effect.promise(() =>
          findClearableFolders(realPath, state.ignored, mounts),
        );
        lastUsedMs = Math.max(
          lastUsedMs,
          yield* Effect.promise(() =>
            newestChangeInFolders(
              folders.map((folder) => NodePath.join(realPath, folder.path)),
              nowMs - IDLE_MS,
            ),
          ),
        );
        if (!Number.isFinite(lastUsedMs)) {
          lastUsedMs = nowMs;
          return blocked("Threadlines could not read its build files.");
        }
        if (isRecent()) return blocked(RECENT);
        return { lastUsedMs, folders, blocked: null };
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

    const survey: WorktreeBuildFilesShape["survey"] = Effect.gen(function* () {
      const usage = yield* readUsage("WorktreeBuildFiles.survey");
      return yield* Effect.forEach(
        yield* listAll(usage.ownership.workspaceProjects),
        ({ project, worktree, realPath }) =>
          inspect(worktree, realPath, usage).pipe(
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
            })),
          ),
        { concurrency: SURVEY_CONCURRENCY },
      );
    }).pipe(Effect.withSpan("WorktreeBuildFiles.survey"));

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
        const usage = yield* readUsage("WorktreeBuildFiles.clear");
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
        if (!found) return skipped("It is not a worktree of an open project.");
        const { project, worktree } = found;
        const inspected = yield* inspect(worktree, realPath, usage);
        if (inspected.blocked !== null) return skipped(inspected.blocked);
        const folders = yield* Effect.promise(() =>
          Promise.all(
            inspected.folders
              .filter((folder) => input.kinds.includes(folder.kind))
              .map(async (folder) => ({
                ...folder,
                identity: await readRealFolderIdentity(NodePath.join(realPath, folder.path)),
              })),
          ),
        );
        if (folders.length === 0) return skipped("It has nothing left to clear.");

        const script = setupProjectScript(project.scripts);
        const owner = usage.ownership.releasedOwners.get(worktree.path);
        const setupRan =
          script !== null && owner !== undefined && projectionSnapshotQuery.hasStartedWorktreeSetup
            ? yield* projectionSnapshotQuery
                .hasStartedWorktreeSetup(owner.threadId, worktree.path, script.id)
                .pipe(Effect.orElseSucceed(() => false))
            : false;

        const move = Effect.gen(function* () {
          const changed = skipped("It changed while it was being checked.");
          // Whoever had the repository before may have worked in this worktree.
          if ((yield* Clock.currentTimeMillis) - askedMs > permitWaitMs) {
            return skipped("Its repository was busy.");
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
            const paths = folders.map((folder) => NodePath.join(realPath, folder.path));
            for (const [index, folder] of folders.entries()) {
              const identity = await readRealFolderIdentity(paths[index]!);
              if (identity === null || identity !== folder.identity) return false;
              if ((await safeRealPath(paths[index]!)) !== paths[index]) return false;
            }
            const timestamps = await readWorktreeActivityTimestampsMs(realPath);
            const newest = Math.max(
              ...(timestamps ?? [Infinity]),
              await newestChangeInFolders(paths, nowMs - IDLE_MS),
            );
            return nowMs - newest >= IDLE_MS;
          });
          if (!unchanged) return changed;

          return yield* Effect.uninterruptible(
            Effect.promise(async (): Promise<ClearWorktreeResult> => {
              const rename = options?.rename ? { rename: options.rename } : {};
              if (
                platform === "win32" &&
                !(await cleared.isFolderFree({ path: realPath, nowMs, ...rename }))
              ) {
                return skipped("A program is running in it.");
              }
              const { moved: gone, failure } = await cleared.moveOut({
                path: realPath,
                folders: folders.map((folder) => ({ ...folder, identity: folder.identity! })),
                setupHash: setupHash(script?.command),
                setupRan,
                nowMs,
                ...rename,
              });
              const paths = gone.map((folder) => NodePath.join(realPath, folder.path));
              if (failure === null) return { status: "cleared", path: input.path, folders: paths };
              return gone.length > 0
                ? { status: "failed", path: input.path, reason: failure }
                : skipped(failure);
            }).pipe(Effect.tap((result) => Effect.sync(() => moved(result)))),
          );
        });

        const askedMs = yield* Clock.currentTimeMillis;
        return yield* git.withWorktreeMutationPermit
          ? git.withWorktreeMutationPermit(project.workspaceRoot, move)
          : Effect.succeed(skipped("Git can't clear it here."));
      });

    /** Closes the folder to everything else, checks it, moves folders out and deletes them. */
    const clearClosed = (
      input: { readonly path: string },
      check: (
        realPath: string,
        moved: (result: ClearWorktreeResult) => void,
      ) => Effect.Effect<ClearWorktreeResult, GitCommandError>,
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
                reason: `An earlier clear left a folder Threadlines does not recognize: ${before.unknown[0]}`,
              } satisfies ClearWorktreeResult;
            }
            // Before the gate closes: warming one up holds the worktree too.
            if (Option.isSome(providerService) && providerService.value.discardStandbysForCwd) {
              yield* providerService.value.discardStandbysForCwd(realPath).pipe(Effect.ignore);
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
                        reason: "Checking it took too long.",
                      },
                  ),
                ),
              ),
              Effect.succeed<ClearWorktreeResult>({
                status: "skipped",
                path: input.path,
                reason: "Something is starting in it.",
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
                reason: "Threadlines could not finish checking or clearing it.",
              }),
              // Windows can refuse to put the worktree back from its probe.
              Effect.tap(() => retryProbes.pipe(Effect.forkIn(scope))),
            ),
          ),
        );

    const clear: WorktreeBuildFilesShape["clear"] = (input) =>
      clearClosed(input, (realPath, moved) => clearChecked(input, realPath, moved)).pipe(
        Effect.withSpan("WorktreeBuildFiles.clear"),
      );

    const listMainCheckouts = (projects: ReadonlyArray<OrchestrationProjectShell>) =>
      Effect.promise(async () => {
        const found = new Map<string, MainCheckout>();
        for (const project of projects) {
          const realPath = await safeRealPath(project.workspaceRoot);
          // A worktree opened as a project is in the other list.
          if ((await resolveLinkedWorktreeAdminDir(realPath)) !== null) continue;
          const key = normalizeFilesystemPathForComparison(realPath);
          if (!found.has(key)) found.set(key, { project, realPath });
        }
        return [...found.values()];
      });

    const inspectMainCheckout = (
      { project, realPath }: MainCheckout,
      all: ReadonlyArray<MainCheckout>,
      { ownership, programs, mounts, nowMs }: Usage,
    ): Effect.Effect<Inspected> =>
      Effect.gen(function* () {
        const blocked = (reason: string, lastUsedMs = 0): Inspected => ({
          lastUsedMs,
          folders: [],
          blocked: reason,
        });
        const isHere = (folder: string) =>
          isWorkspacePathAtOrInside(folder, realPath) ||
          isWorkspacePathAtOrInside(folder, project.workspaceRoot);
        const rootOf = new Map(all.map((entry) => [entry.project.id, entry.realPath]));
        const isWorking = ownership.threads.some((thread) => {
          const folder = thread.effectiveCwd ?? thread.worktreePath ?? rootOf.get(thread.projectId);
          return thread.session?.status === "running" && !!folder && isHere(folder);
        });
        if (isWorking) return blocked("An agent is working in it.");
        // A server started from a project's folder stays in it.
        if ([...programs.cwds].some(([pid, cwd]) => pid !== process.pid && isHere(cwd))) {
          return blocked("A program is running in it.");
        }
        if (!programs.complete || mounts === null) {
          return blocked("Threadlines could not check whether a program is using it.");
        }
        const ignored = git.listIgnoredFolders ? yield* git.listIgnoredFolders(realPath) : null;
        if (ignored === null) return blocked("Git could not read it.");
        // One project can be a folder inside another. Its build is its own.
        const inside = all
          .map((entry) => entry.realPath)
          .filter((root) => root !== realPath && isWorkspacePathAtOrInside(root, realPath));
        const targets = ignored.filter((entry) => {
          const folder = NodePath.join(realPath, entry);
          return (
            NodePath.basename(folder) === "target" &&
            !inside.some((root) => isWorkspacePathAtOrInside(folder, root))
          );
        });
        const folders = yield* Effect.promise(() =>
          findClearableFolders(realPath, targets, mounts),
        );
        const lastUsedMs = yield* Effect.promise(() =>
          newestChangeInFolders(
            folders.map((folder) => NodePath.join(realPath, folder.path)),
            nowMs - JUST_BUILT_MS,
          ),
        );
        if (!Number.isFinite(lastUsedMs)) {
          return blocked("Threadlines could not read its build files.", nowMs);
        }
        if (nowMs - lastUsedMs < JUST_BUILT_MS) {
          return blocked("It was built in the last 10 minutes.", lastUsedMs);
        }
        return { lastUsedMs, folders, blocked: null };
      });

    const surveyProjects: WorktreeBuildFilesShape["surveyProjects"] = Effect.gen(function* () {
      const usage = yield* readUsage("WorktreeBuildFiles.surveyProjects");
      const all = yield* listMainCheckouts(usage.ownership.workspaceProjects);
      return yield* Effect.forEach(
        all,
        (checkout) =>
          inspectMainCheckout(checkout, all, usage).pipe(
            Effect.map((found): WorktreeBuildFilesSurvey => ({
              path: checkout.project.workspaceRoot,
              projectTitle: checkout.project.title,
              branch: null,
              lastUsedMs: found.lastUsedMs,
              folders: found.folders.map((folder) => ({
                path: NodePath.join(checkout.realPath, folder.path),
                kind: folder.kind,
              })),
              blocked: found.blocked,
            })),
          ),
        { concurrency: SURVEY_CONCURRENCY },
      );
    }).pipe(Effect.withSpan("WorktreeBuildFiles.surveyProjects"));

    const clearProject: WorktreeBuildFilesShape["clearProject"] = (input) =>
      clearClosed(input, (realPath, moved) =>
        Effect.gen(function* () {
          const skipped = (reason: string): ClearWorktreeResult => ({
            status: "skipped",
            path: input.path,
            reason,
          });
          const usage = yield* readUsage("WorktreeBuildFiles.clearProject");
          const all = yield* listMainCheckouts(usage.ownership.workspaceProjects);
          const checkout = all.find((entry) => entry.realPath === realPath);
          if (!checkout) return skipped("It is not the folder of an open project.");
          const inspected = yield* inspectMainCheckout(checkout, all, usage);
          if (inspected.blocked !== null) return skipped(inspected.blocked);
          if (inspected.folders.length === 0) return skipped("It has nothing left to clear.");
          return yield* Effect.uninterruptible(
            Effect.promise(async (): Promise<ClearWorktreeResult> => {
              const folders: Array<FoundFolder & { identity: string }> = [];
              for (const folder of inspected.folders) {
                const target = NodePath.join(realPath, folder.path);
                const identity = await readRealFolderIdentity(target);
                if (identity === null || (await safeRealPath(target)) !== target) {
                  return skipped("It changed while it was being checked.");
                }
                folders.push({ ...folder, identity });
              }
              const { moved: gone, failure } = await cleared.moveOut({
                path: realPath,
                folders,
                setupHash: null,
                setupRan: false,
                nowMs: usage.nowMs,
                ...(options?.rename ? { rename: options.rename } : {}),
              });
              if (failure === null) {
                return {
                  status: "cleared",
                  path: input.path,
                  folders: gone.map((folder) => NodePath.join(realPath, folder.path)),
                };
              }
              return gone.length > 0
                ? { status: "failed", path: input.path, reason: failure }
                : skipped(failure);
            }).pipe(Effect.tap((result) => Effect.sync(() => moved(result)))),
          );
        }),
      ).pipe(Effect.withSpan("WorktreeBuildFiles.clearProject"));

    // A worktree that is itself aside has to be back before anything looks for it.
    yield* recover(true);
    yield* recover(false).pipe(
      Effect.repeat(Schedule.spaced(Duration.hours(1))),
      Effect.forkScoped,
    );

    return { survey, clear, surveyProjects, clearProject } satisfies WorktreeBuildFilesShape;
  });

export const makeWorktreeBuildFilesLive = (options?: WorktreeBuildFilesLiveOptions) =>
  Layer.effect(WorktreeBuildFiles, makeWorktreeBuildFiles(options));

export const WorktreeBuildFilesLive = makeWorktreeBuildFilesLive();
