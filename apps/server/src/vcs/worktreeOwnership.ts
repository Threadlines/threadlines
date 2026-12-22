/**
 * Who uses which folder right now, for anything that is about to delete one.
 * Which threads let go of their worktree is the caller's own rule: automatic
 * storage, clearing build files in place and the "Idle worktrees" action on the
 * Storage page each pass theirs.
 */
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import {
  GitCommandError,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type ThreadId,
} from "@threadlines/contracts";
import { listProcessTreesAsync } from "@threadlines/shared/processTree";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { LinkMoveRepository } from "../links/LinkMoveRepository.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { readProcessCwdsStrict, type StrictProcessCwdsResult } from "../preview/processCwd.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import {
  ScheduledTaskRepository,
  protectedScheduleThreads,
} from "../scheduled/ScheduledTaskRepository.ts";
import { TerminalManager } from "../terminal/Services/Manager.ts";
import { StandbyWorktreePool } from "./StandbyWorktreePool.ts";
import { resolveLinkedWorktreeAdminDir } from "./worktreeRoots.ts";
import type { ReleasedWorktreeOwner } from "./worktreeStoragePolicy.ts";

/** The threads that let go of their worktree, by its path. */
export type ReleaseWorktreeOwners = (input: {
  readonly threads: ReadonlyArray<OrchestrationThreadShell>;
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly scheduled: ReadonlySet<ThreadId>;
  readonly now: number;
}) => Effect.Effect<ReadonlyMap<string, ReleasedWorktreeOwner>>;

export interface WorktreeOwnership {
  readonly releasedOwners: ReadonlyMap<string, ReleasedWorktreeOwner>;
  readonly workspaceProjects: ReadonlyArray<OrchestrationProjectShell>;
  readonly ownerRealPaths: ReadonlyArray<string>;
  /** The owners among them that run right now: agents, terminals and moves between computers. */
  readonly activeRealPaths: ReadonlyArray<string>;
  readonly excludeStandbyRealPaths: ReadonlySet<string>;
  readonly threads: ReadonlyArray<OrchestrationThreadShell>;
}

export interface WorktreeOwnershipOptions {
  readonly readProcessCwds?: (pids: ReadonlyArray<number>) => Promise<StrictProcessCwdsResult>;
  readonly expandProcessTrees?: (
    rootPids: ReadonlyArray<number>,
    timeoutMs: number,
  ) => Promise<number[] | null>;
}

export function makeWorktreeCleanupError(
  operation: string,
  cwd: string,
  detail: string,
): GitCommandError {
  return new GitCommandError({
    operation,
    command: "worktree cleanup",
    cwd,
    detail,
  });
}

export async function safeRealPath(targetPath: string): Promise<string> {
  return NodeFs.realpath(targetPath).catch(() => NodePath.resolve(targetPath));
}

async function readRequiredStatTimestampsMs(
  filePath: string,
): Promise<ReadonlyArray<number> | null> {
  try {
    const info = await NodeFs.stat(filePath);
    if (Number.isFinite(info.mtimeMs) && info.mtimeMs > 0) {
      return [info.mtimeMs];
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Reads required activity timestamps from the worktree directory and its
 * per-worktree VCS metadata. Returns `null` when any required file cannot be
 * stat'd so the age gate fails closed instead of trusting partial old data.
 *
 * Git's own folder for the worktree is not one of them: every `git gc` in the
 * repository takes a lock in it, which would make every idle worktree look
 * used that day.
 */
export async function readWorktreeActivityTimestampsMs(
  worktreePath: string,
): Promise<ReadonlyArray<number> | null> {
  const rootTimestamps = await readRequiredStatTimestampsMs(worktreePath);
  if (rootTimestamps === null) {
    return null;
  }
  const timestamps: number[] = [...rootTimestamps];
  const adminDir = await resolveLinkedWorktreeAdminDir(worktreePath);
  if (adminDir !== null) {
    const [headTs, indexTs] = await Promise.all([
      readRequiredStatTimestampsMs(NodePath.join(adminDir, "HEAD")),
      readRequiredStatTimestampsMs(NodePath.join(adminDir, "index")),
    ]);
    if (headTs === null || indexTs === null) {
      return null;
    }
    timestamps.push(...headTs, ...indexTs);
    return timestamps;
  }
  // Jujutsu secondary workspace metadata timestamp.
  const jjCheckoutTs = await readRequiredStatTimestampsMs(
    NodePath.join(worktreePath, ".jj", "working_copy", "checkout"),
  );
  if (jjCheckoutTs === null) {
    return null;
  }
  timestamps.push(...jjCheckoutTs);
  return timestamps;
}

export const makeReadWorktreeOwnership = (options?: WorktreeOwnershipOptions) =>
  Effect.gen(function* () {
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const standbyWorktreePool = yield* Effect.serviceOption(StandbyWorktreePool);
    const terminalManager = yield* Effect.serviceOption(TerminalManager);
    const linkMoveRepository = yield* Effect.serviceOption(LinkMoveRepository);
    const providerService = yield* Effect.serviceOption(ProviderService);
    const schedules = yield* Effect.serviceOption(ScheduledTaskRepository);
    const readCwds = options?.readProcessCwds ?? readProcessCwdsStrict;
    const expandProcessTrees = options?.expandProcessTrees ?? listProcessTreesAsync;

    /**
     * Collects every active owner path across live threads, archived threads,
     * workspace projects, active terminals (including live POSIX process CWDs),
     * provider sessions, active standby pool worktrees, in-flight computer-link
     * moves, and client-provided exclusions (e.g., unsent composer drafts).
     *
     * Strictly fail-closed: if any authoritative ownership source fails or live
     * POSIX process CWDs cannot be inspected completely, fails with GitCommandError.
     */
    const read = (
      operation: string,
      excludePaths?: ReadonlyArray<string>,
      release?: ReleaseWorktreeOwners,
    ): Effect.Effect<WorktreeOwnership, GitCommandError> =>
      Effect.gen(function* () {
        const [liveSnapshot, archivedSnapshot] = yield* Effect.all(
          [
            projectionSnapshotQuery.getShellSnapshot({ includeRepositoryIdentities: false }),
            projectionSnapshotQuery.getArchivedShellSnapshot({
              includeRepositoryIdentities: false,
            }),
          ],
          { concurrency: "unbounded" },
        ).pipe(
          Effect.mapError((cause) =>
            makeWorktreeCleanupError(
              operation,
              ".",
              `Could not verify live and archived thread ownership: ${String(cause)}`,
            ),
          ),
        );

        const excludeStandbyRealPaths = Option.isSome(standbyWorktreePool)
          ? yield* standbyWorktreePool.value
              .activeStandbyPaths()
              .pipe(
                Effect.mapError((cause) =>
                  makeWorktreeCleanupError(
                    operation,
                    ".",
                    `Could not inspect active standby worktrees: ${String(cause)}`,
                  ),
                ),
              )
          : new Set<string>();

        const activeTerminals = Option.isSome(terminalManager)
          ? terminalManager.value.listActiveSessions !== undefined
            ? yield* terminalManager.value.listActiveSessions.pipe(
                Effect.mapError((cause) =>
                  makeWorktreeCleanupError(
                    operation,
                    ".",
                    `Could not inspect active terminal sessions: ${String(cause)}`,
                  ),
                ),
              )
            : yield* Effect.fail(
                makeWorktreeCleanupError(
                  operation,
                  ".",
                  "Terminal manager does not expose active session directories.",
                ),
              )
          : [];

        const linkMovePaths: string[] = [];
        if (Option.isSome(linkMoveRepository)) {
          const [openMoves, cleanupOwedMoves] = yield* Effect.all(
            [linkMoveRepository.value.listOpen, linkMoveRepository.value.listCleanupOwed],
            { concurrency: "unbounded" },
          ).pipe(
            Effect.mapError((cause) =>
              makeWorktreeCleanupError(
                operation,
                ".",
                `Could not inspect active computer-link thread moves: ${String(cause)}`,
              ),
            ),
          );
          for (const move of [...openMoves, ...cleanupOwedMoves]) {
            if (move.worktreePath) linkMovePaths.push(move.worktreePath);
            if (move.repoRoot) linkMovePaths.push(move.repoRoot);
          }
        }

        const providerSessionCwds: string[] = [];
        const livePids: number[] = [];
        if (Option.isSome(providerService)) {
          const sessions = yield* providerService.value
            .listSessions()
            .pipe(
              Effect.mapError((cause) =>
                makeWorktreeCleanupError(
                  operation,
                  ".",
                  `Could not inspect active provider sessions: ${String(cause)}`,
                ),
              ),
            );
          for (const session of sessions) {
            if (session.status !== "closed" && session.cwd) {
              providerSessionCwds.push(session.cwd);
            }
          }
          if (providerService.value.listAgentProcessesStrict !== undefined) {
            const agentProcessResult = yield* providerService.value.listAgentProcessesStrict.pipe(
              Effect.mapError((cause) =>
                makeWorktreeCleanupError(
                  operation,
                  ".",
                  `Could not inspect active agent processes: ${String(cause)}`,
                ),
              ),
            );
            if (!agentProcessResult.complete) {
              return yield* makeWorktreeCleanupError(
                operation,
                ".",
                "Could not verify every running agent process.",
              );
            }
            for (const entry of agentProcessResult.processes) {
              if (Number.isInteger(entry.pid) && entry.pid > 0) {
                livePids.push(entry.pid);
              }
            }
          } else {
            return yield* makeWorktreeCleanupError(
              operation,
              ".",
              "Provider service does not expose strict active process enumeration.",
            );
          }
        }

        const rawOwnerPaths = new Set<string>();
        const rawActivePaths = new Set<string>();
        for (const standbyPath of excludeStandbyRealPaths) {
          rawOwnerPaths.add(standbyPath);
        }
        for (const project of [...liveSnapshot.projects, ...archivedSnapshot.projects]) {
          if (project.workspaceRoot) {
            rawOwnerPaths.add(project.workspaceRoot);
          }
        }
        const threads = [...liveSnapshot.threads, ...archivedSnapshot.threads];
        const releasedOwners =
          release && Option.isSome(schedules)
            ? yield* release({
                threads,
                projects: liveSnapshot.projects,
                now: yield* Clock.currentTimeMillis,
                scheduled: yield* protectedScheduleThreads(schedules.value).pipe(
                  Effect.mapError((cause) =>
                    makeWorktreeCleanupError(operation, ".", String(cause)),
                  ),
                ),
              })
            : new Map<string, ReleasedWorktreeOwner>();
        for (const thread of threads) {
          // Only the single eligible owner may release its path. Aliases,
          // terminals, sessions and other threads still block this checkout.
          if (
            thread.worktreePath &&
            releasedOwners.get(thread.worktreePath)?.threadId === thread.id
          )
            continue;
          if (thread.worktreePath) {
            rawOwnerPaths.add(thread.worktreePath);
          }
          if (thread.effectiveCwd) {
            rawOwnerPaths.add(thread.effectiveCwd);
          }
          if (thread.session && thread.session.status !== "stopped" && thread.session.checkoutCwd) {
            rawActivePaths.add(thread.session.checkoutCwd);
          }
        }
        for (const terminal of activeTerminals) {
          if (terminal.cwd) rawActivePaths.add(terminal.cwd);
          if (terminal.worktreePath) rawActivePaths.add(terminal.worktreePath);
          if (terminal.pid !== null && Number.isInteger(terminal.pid) && terminal.pid > 0) {
            livePids.push(terminal.pid);
          }
        }
        for (const pathEntry of linkMovePaths) {
          rawActivePaths.add(pathEntry);
        }
        for (const cwdEntry of providerSessionCwds) {
          rawActivePaths.add(cwdEntry);
        }
        for (const excluded of excludePaths ?? []) {
          if (excluded.trim().length > 0) {
            rawOwnerPaths.add(excluded.trim());
          }
        }

        if (livePids.length > 0) {
          // Expand every terminal shell and agent root PID to its full
          // descendant tree on POSIX so subshells (`(cd /worktree && cmd)`) and
          // child workers are protected too. Fail closed if `ps` cannot be read.
          const expandedPids = yield* Effect.tryPromise({
            try: () => expandProcessTrees(livePids, 3_000),
            catch: (cause) =>
              makeWorktreeCleanupError(
                operation,
                ".",
                `Could not enumerate active terminal and agent child processes: ${String(cause)}`,
              ),
          });
          if (expandedPids === null) {
            return yield* makeWorktreeCleanupError(
              operation,
              ".",
              "Could not enumerate child processes of running terminals or agents.",
            );
          }
          const pidsToInspect = [...new Set([...livePids, ...expandedPids])];
          const liveCwds = yield* Effect.tryPromise({
            try: () => readCwds(pidsToInspect),
            catch: (cause) =>
              makeWorktreeCleanupError(
                operation,
                ".",
                `Could not inspect live process working directories: ${String(cause)}`,
              ),
          });
          if (!liveCwds.complete) {
            return yield* makeWorktreeCleanupError(
              operation,
              ".",
              "Could not verify the working directory of every running terminal or agent process.",
            );
          }
          for (const cwd of liveCwds.cwds.values()) {
            if (cwd.length > 0) {
              rawActivePaths.add(cwd);
            }
          }
        }

        const [idleRealPaths, activeRealPaths] = yield* Effect.promise(() =>
          Promise.all(
            [rawOwnerPaths, rawActivePaths].map((paths) =>
              Promise.all([...paths].map((entry) => safeRealPath(entry))),
            ),
          ),
        );
        const workspaceProjects = liveSnapshot.projects.filter(
          (project) => project.kind === "workspace" && project.workspaceRoot.trim().length > 0,
        );

        return {
          releasedOwners,
          workspaceProjects,
          ownerRealPaths: [...new Set([...idleRealPaths!, ...activeRealPaths!])],
          activeRealPaths: activeRealPaths!,
          excludeStandbyRealPaths,
          threads,
        } satisfies WorktreeOwnership;
      });

    return read;
  });
