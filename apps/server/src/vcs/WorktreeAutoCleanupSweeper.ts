// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodePath from "node:path";

import {
  GitCommandError,
  type OrchestrationProjectShell,
  type VcsPreviewWorktreeCleanupInput,
  type VcsPreviewWorktreeCleanupResult,
  type VcsRunWorktreeCleanupInput,
  type VcsRunWorktreeCleanupResult,
  type VcsWorktreeCleanupCandidate,
  type VcsWorktreeCleanupFailedItem,
  type VcsWorktreeCleanupSkippedItem,
  type VcsWorktreeStatus,
} from "@threadlines/contracts";
import { normalizeFilesystemPathForComparison } from "@threadlines/shared/path";
import { setupProjectScript } from "@threadlines/shared/projectScripts";
import { listProcessTreesAsync } from "@threadlines/shared/processTree";
import {
  evaluateWorktreeAutoCleanupCandidate,
  hasBlockingOwnerInsideWorktree,
  resolveWorktreeAutoCleanupPreviewDays,
  resolveWorktreeLatestActivityMs,
} from "@threadlines/shared/worktreeAutoCleanup";
import { isWorkspacePathAtOrInside } from "@threadlines/shared/worktreeUsage";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { LinkMoveRepository } from "../links/LinkMoveRepository.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SystemWake } from "../power/Services/SystemWake.ts";
import { readProcessCwdsStrict, type StrictProcessCwdsResult } from "../preview/processCwd.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import {
  ScheduledTaskRepository,
  protectedScheduleThreads,
} from "../scheduled/ScheduledTaskRepository.ts";
import {
  selectStorageOwners,
  storageLimits,
  type WorktreeStoragePolicy,
} from "./worktreeStoragePolicy.ts";
import type { StoredWorktreeOwner } from "./storedWorktrees.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { TerminalManager } from "../terminal/Services/Manager.ts";
import { StandbyWorktreePool } from "./StandbyWorktreePool.ts";
import { VcsStatusBroadcaster } from "./VcsStatusBroadcaster.ts";
import {
  type CleanupScriptRun,
  isFromCleanupScript,
  WorktreeCleanupScripts,
  type WorktreeRemovalAttempt,
} from "./WorktreeCleanupScripts.ts";
import { resolveLinkedWorktreeAdminDir } from "./worktreeRoots.ts";

const DEFAULT_INITIAL_DELAY_MS = 5 * 60 * 1_000;
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 60 * 1_000;
/** Each one costs a full `git status` and maybe a large folder delete, so a backlog clears over several sweeps. */
const DEFAULT_STORAGE_CHECKS_PER_SWEEP = 24;

export interface WorktreeAutoCleanupSweeperShape {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  readonly previewCleanup: (
    input: VcsPreviewWorktreeCleanupInput,
  ) => Effect.Effect<VcsPreviewWorktreeCleanupResult, GitCommandError>;
  readonly runCleanup: (
    input: VcsRunWorktreeCleanupInput,
  ) => Effect.Effect<VcsRunWorktreeCleanupResult, GitCommandError>;
  readonly sweepNow: () => Effect.Effect<VcsRunWorktreeCleanupResult, never>;
}

export class WorktreeAutoCleanupSweeper extends Context.Service<
  WorktreeAutoCleanupSweeper,
  WorktreeAutoCleanupSweeperShape
>()("threadlines/vcs/WorktreeAutoCleanupSweeper") {}

export interface WorktreeAutoCleanupSweeperLiveOptions {
  readonly initialDelayMs?: number;
  readonly sweepIntervalMs?: number;
  readonly storageChecksPerSweep?: number;
  readonly readProcessCwds?: (pids: ReadonlyArray<number>) => Promise<StrictProcessCwdsResult>;
  readonly expandProcessTrees?: (
    rootPids: ReadonlyArray<number>,
    timeoutMs: number,
  ) => Promise<number[] | null>;
}

interface BlockingOwnershipSnapshot {
  readonly storageOwners: ReadonlyMap<string, StoredWorktreeOwner & { projectRoot: string }>;
  readonly workspaceProjects: ReadonlyArray<OrchestrationProjectShell>;
  readonly ownerRealPaths: ReadonlyArray<string>;
  readonly excludeStandbyRealPaths: ReadonlySet<string>;
}

interface Stage2Candidate {
  readonly path: string;
  readonly worktreeRealPath: string;
  readonly storeForThread: (StoredWorktreeOwner & { projectRoot: string }) | undefined;
  readonly activityTimestamps: ReadonlyArray<number>;
  readonly latestActivityMs: number;
}

interface ResolvedCandidate {
  readonly storeForThread?: StoredWorktreeOwner;
  readonly project: OrchestrationProjectShell;
  readonly worktree: VcsWorktreeStatus;
  readonly worktreeRealPath: string;
  readonly candidate: VcsWorktreeCleanupCandidate;
}

function makeCleanupError(operation: string, cwd: string, detail: string): GitCommandError {
  return new GitCommandError({
    operation,
    command: "worktree cleanup",
    cwd,
    detail,
  });
}

async function safeRealPath(targetPath: string): Promise<string> {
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
async function readWorktreeActivityTimestampsMs(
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

function classifySkipReason(detail: string): string | null {
  if (/cleanup script/iu.test(detail)) {
    return null;
  }
  if (/submodules/iu.test(detail)) {
    return "Contains initialized submodules; remove manually if no longer needed.";
  }
  if (/Worktree is still in use|identity could not be verified/iu.test(detail)) {
    return detail;
  }
  if (
    /ignored files|uncommitted|untracked|modified or untracked files|contains modified|use --force|changed during verification/iu.test(
      detail,
    )
  ) {
    return "Skipped because the worktree has uncommitted, untracked, or ignored files.";
  }
  if (/locked/iu.test(detail)) {
    return "Skipped because the worktree is locked.";
  }
  if (/not merged|not on trunk|unmerged/iu.test(detail)) {
    return "Skipped because the branch has unmerged commits.";
  }
  if (/no active bookmark|named-branch/iu.test(detail)) {
    return "Skipped because the worktree is not on a named branch.";
  }
  return null;
}

const makeWorktreeAutoCleanupSweeper = (options?: WorktreeAutoCleanupSweeperLiveOptions) =>
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettingsService;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const gitWorkflow = yield* GitWorkflowService;
    const standbyWorktreePool = yield* Effect.serviceOption(StandbyWorktreePool);
    const terminalManager = yield* Effect.serviceOption(TerminalManager);
    const linkMoveRepository = yield* Effect.serviceOption(LinkMoveRepository);
    const providerService = yield* Effect.serviceOption(ProviderService);
    const vcsStatusBroadcaster = yield* Effect.serviceOption(VcsStatusBroadcaster);
    const schedules = yield* Effect.serviceOption(ScheduledTaskRepository);
    const cleanupScripts = yield* Effect.serviceOption(WorktreeCleanupScripts);
    const storageChecksPerSweep =
      options?.storageChecksPerSweep ?? DEFAULT_STORAGE_CHECKS_PER_SWEEP;
    // Checked since every candidate last had a turn, so ones that keep failing
    // (unmerged, or holding files we can't identify) don't hold up the rest.
    const checkedStoragePaths = new Set<string>();
    const nextStorageBatch = (paths: ReadonlyArray<string>): ReadonlySet<string> => {
      let waiting = paths.filter((entry) => !checkedStoragePaths.has(entry));
      if (waiting.length === 0) {
        checkedStoragePaths.clear();
        waiting = [...paths];
      }
      const batch = waiting.slice(0, storageChecksPerSweep);
      for (const entry of batch) checkedStoragePaths.add(entry);
      return new Set(batch);
    };
    const systemWake = yield* Effect.serviceOption(SystemWake);

    const readCwds = options?.readProcessCwds ?? readProcessCwdsStrict;
    const expandProcessTrees = options?.expandProcessTrees ?? listProcessTreesAsync;
    const initialDelayMs = Math.max(0, options?.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS);
    const sweepIntervalMs = Math.max(1, options?.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
    const sweepSemaphore = yield* Semaphore.make(1);

    /**
     * Collects every active owner path across live threads, archived threads,
     * workspace projects, active terminals (including live POSIX process CWDs),
     * provider sessions, active standby pool worktrees, in-flight computer-link
     * moves, and client-provided exclusions (e.g., unsent composer drafts).
     *
     * Strictly fail-closed: if any authoritative ownership source fails or live
     * POSIX process CWDs cannot be inspected completely, fails with GitCommandError.
     */
    const readBlockingOwnership = (
      operation: string,
      excludePaths?: ReadonlyArray<string>,
      storage?: WorktreeStoragePolicy,
    ): Effect.Effect<BlockingOwnershipSnapshot, GitCommandError> =>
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
            makeCleanupError(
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
                  makeCleanupError(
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
                  makeCleanupError(
                    operation,
                    ".",
                    `Could not inspect active terminal sessions: ${String(cause)}`,
                  ),
                ),
              )
            : yield* Effect.fail(
                makeCleanupError(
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
              makeCleanupError(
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
                makeCleanupError(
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
                makeCleanupError(
                  operation,
                  ".",
                  `Could not inspect active agent processes: ${String(cause)}`,
                ),
              ),
            );
            if (!agentProcessResult.complete) {
              return yield* makeCleanupError(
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
            return yield* makeCleanupError(
              operation,
              ".",
              "Provider service does not expose strict active process enumeration.",
            );
          }
        }

        const rawOwnerPaths = new Set<string>();
        for (const standbyPath of excludeStandbyRealPaths) {
          rawOwnerPaths.add(standbyPath);
        }
        for (const project of [...liveSnapshot.projects, ...archivedSnapshot.projects]) {
          if (project.workspaceRoot) {
            rawOwnerPaths.add(project.workspaceRoot);
          }
        }
        const threads = [...liveSnapshot.threads, ...archivedSnapshot.threads];
        const storageOwners =
          storage && Option.isSome(schedules) && gitWorkflow.restoreStoredWorktree
            ? yield* selectStorageOwners({
                threads,
                projects: liveSnapshot.projects,
                policy: storage,
                now: yield* Clock.currentTimeMillis,
                scheduled: yield* protectedScheduleThreads(schedules.value).pipe(
                  Effect.mapError((cause) => makeCleanupError(operation, ".", String(cause))),
                ),
              })
            : new Map<string, StoredWorktreeOwner & { projectRoot: string }>();
        for (const thread of threads) {
          // Only the single eligible owner may release its path. Aliases,
          // terminals, sessions and other threads still block this checkout.
          if (thread.worktreePath && storageOwners.get(thread.worktreePath)?.threadId === thread.id)
            continue;
          if (thread.worktreePath) {
            rawOwnerPaths.add(thread.worktreePath);
          }
          if (thread.effectiveCwd) {
            rawOwnerPaths.add(thread.effectiveCwd);
          }
          if (thread.session && thread.session.status !== "stopped" && thread.session.checkoutCwd) {
            rawOwnerPaths.add(thread.session.checkoutCwd);
          }
        }
        for (const terminal of activeTerminals) {
          if (terminal.cwd) rawOwnerPaths.add(terminal.cwd);
          if (terminal.worktreePath) rawOwnerPaths.add(terminal.worktreePath);
          if (terminal.pid !== null && Number.isInteger(terminal.pid) && terminal.pid > 0) {
            livePids.push(terminal.pid);
          }
        }
        for (const pathEntry of linkMovePaths) {
          rawOwnerPaths.add(pathEntry);
        }
        for (const cwdEntry of providerSessionCwds) {
          rawOwnerPaths.add(cwdEntry);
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
              makeCleanupError(
                operation,
                ".",
                `Could not enumerate active terminal and agent child processes: ${String(cause)}`,
              ),
          });
          if (expandedPids === null) {
            return yield* makeCleanupError(
              operation,
              ".",
              "Could not enumerate child processes of running terminals or agents.",
            );
          }
          const pidsToInspect = [...new Set([...livePids, ...expandedPids])];
          const liveCwds = yield* Effect.tryPromise({
            try: () => readCwds(pidsToInspect),
            catch: (cause) =>
              makeCleanupError(
                operation,
                ".",
                `Could not inspect live process working directories: ${String(cause)}`,
              ),
          });
          if (!liveCwds.complete) {
            return yield* makeCleanupError(
              operation,
              ".",
              "Could not verify the working directory of every running terminal or agent process.",
            );
          }
          for (const cwd of liveCwds.cwds.values()) {
            if (cwd.length > 0) {
              rawOwnerPaths.add(cwd);
            }
          }
        }

        const ownerRealPaths = yield* Effect.promise(() =>
          Promise.all([...rawOwnerPaths].map((entry) => safeRealPath(entry))),
        );
        const workspaceProjects = liveSnapshot.projects.filter(
          (project) => project.kind === "workspace" && project.workspaceRoot.trim().length > 0,
        );

        return {
          storageOwners,
          workspaceProjects,
          ownerRealPaths,
          excludeStandbyRealPaths,
        } satisfies BlockingOwnershipSnapshot;
      });

    const scanCandidates = (input: {
      readonly operation: string;
      readonly storage?: WorktreeStoragePolicy;
      readonly olderThanDays: number;
      readonly deleteBranch: boolean;
      readonly allowRebuildable: boolean;
      readonly excludePaths?: ReadonlyArray<string>;
      readonly onlyPaths?: ReadonlySet<string> | null;
    }) =>
      Effect.gen(function* () {
        const ownership = yield* readBlockingOwnership(
          input.operation,
          input.excludePaths,
          input.storage,
        );
        const storagePaths = new Set(ownership.storageOwners.keys());
        const storageRoots = new Set(
          [...ownership.storageOwners.values()].map((owner) => owner.projectRoot),
        );
        const nowMs = yield* Clock.currentTimeMillis;

        const seenProjectRoots = new Set<string>();
        const seenWorktreeKeys = new Set<string>();
        let scannedProjectCount = 0;
        let skippedProjectCount = 0;
        let keptUnusedCount = 0;
        const resolvedCandidates: ResolvedCandidate[] = [];
        const preparedProjects: Array<{
          readonly project: OrchestrationProjectShell;
          readonly listForProject: (listInput: {
            readonly statuses?: boolean;
            readonly includePaths?: ReadonlySet<string>;
          }) => Effect.Effect<{
            readonly ok: boolean;
            readonly worktrees: ReadonlyArray<VcsWorktreeStatus>;
          }>;
          readonly fallbackDefaultBranch: string | null;
          readonly keptUnusedCount: number;
          readonly candidates: ReadonlyArray<Stage2Candidate>;
        }> = [];

        for (const project of ownership.workspaceProjects) {
          if (input.storage && !storageRoots.has(project.workspaceRoot)) continue;
          const projectRealRoot = yield* Effect.promise(() => safeRealPath(project.workspaceRoot));
          const projectRootKey = normalizeFilesystemPathForComparison(projectRealRoot);
          if (seenProjectRoots.has(projectRootKey)) {
            continue;
          }
          seenProjectRoots.add(projectRootKey);

          const listForProject = (listInput: {
            readonly statuses?: boolean;
            readonly includePaths?: ReadonlySet<string>;
          }) =>
            gitWorkflow
              .listWorktreeStatuses({
                cwd: project.workspaceRoot,
                ...(listInput.statuses !== undefined ? { statuses: listInput.statuses } : {}),
                ...(listInput.includePaths !== undefined
                  ? { includePaths: listInput.includePaths }
                  : {}),
                ...(ownership.excludeStandbyRealPaths.size > 0
                  ? { excludeRealPaths: ownership.excludeStandbyRealPaths }
                  : {}),
              })
              .pipe(
                Effect.map((result) => ({ ok: true as const, worktrees: result.worktrees })),
                Effect.catchCause((cause) =>
                  Effect.logWarning("vcs.worktree-auto-cleanup.list-failed", {
                    projectId: project.id,
                    workspaceRoot: project.workspaceRoot,
                    cause,
                  }).pipe(
                    Effect.as({
                      ok: false as const,
                      worktrees: [] as ReadonlyArray<VcsWorktreeStatus>,
                    }),
                  ),
                ),
              );

          // Stage 1: list worktrees without per-worktree git status/shipping probes so
          // owned, unmanaged, locked, missing, prunable, and recently touched checkouts
          // are filtered out using cheap metadata and fs.stat checks first.
          const listed = yield* listForProject({
            statuses: false,
            ...(input.storage ? { includePaths: storagePaths } : {}),
          });
          if (!listed.ok) {
            skippedProjectCount += 1;
            continue;
          }

          const rootWorktree = listed.worktrees.find((entry) => entry.isRoot) ?? null;
          const fallbackDefaultBranch = rootWorktree?.refName ?? null;
          const thresholdMs = Math.max(1, input.olderThanDays) * 86_400_000;
          let projectKeptUnusedCount = 0;
          const stage2Candidates: Stage2Candidate[] = [];

          for (const worktree of listed.worktrees) {
            if (worktree.isRoot) {
              continue;
            }
            const storeForThread = ownership.storageOwners.get(worktree.path);
            if (
              input.storage &&
              (!storeForThread ||
                storeForThread.projectRoot !== project.workspaceRoot ||
                (worktree.refName !== null && worktree.refName !== storeForThread.branch))
            )
              continue;
            const worktreeRealPath = yield* Effect.promise(() => safeRealPath(worktree.path));
            const worktreeKey = normalizeFilesystemPathForComparison(worktreeRealPath);
            if (seenWorktreeKeys.has(worktreeKey)) {
              continue;
            }
            seenWorktreeKeys.add(worktreeKey);

            if (
              input.onlyPaths !== null &&
              input.onlyPaths !== undefined &&
              !input.onlyPaths.has(worktreeKey) &&
              !input.onlyPaths.has(normalizeFilesystemPathForComparison(worktree.path))
            ) {
              continue;
            }

            if (storeForThread && storeForThread.setupHash) {
              const script = setupProjectScript(project.scripts);
              if (
                !script ||
                !projectionSnapshotQuery.hasStartedWorktreeSetup ||
                !(yield* projectionSnapshotQuery
                  .hasStartedWorktreeSetup(storeForThread.threadId, worktree.path, script.id)
                  .pipe(Effect.orElseSucceed(() => false)))
              )
                continue;
            }

            if (!worktree.managed) {
              continue;
            }
            // Keep exact evaluator ordering (`locked`/`missing`/`prunable` before `in-use`)
            // so `keptUnusedCount` matches `evaluateWorktreeAutoCleanupCandidate`.
            if (worktree.lockReason !== null || worktree.missing || worktree.prunable) {
              projectKeptUnusedCount += 1;
              continue;
            }
            if (hasBlockingOwnerInsideWorktree(worktreeRealPath, ownership.ownerRealPaths)) {
              continue;
            }

            const activityTimestamps = yield* Effect.promise(() =>
              readWorktreeActivityTimestampsMs(worktree.path),
            );
            if (activityTimestamps === null) {
              projectKeptUnusedCount += 1;
              continue;
            }
            // Adding `lastCommitAt` later can only keep or raise the max timestamp, so
            // any checkout already inside `olderThanDays` is guaranteed too recent.
            const latestCheapActivityMs = resolveWorktreeLatestActivityMs([
              worktree.createdAt,
              ...activityTimestamps,
            ]);
            if (latestCheapActivityMs !== null && nowMs - latestCheapActivityMs < thresholdMs) {
              projectKeptUnusedCount += 1;
              continue;
            }

            stage2Candidates.push({
              path: worktree.path,
              worktreeRealPath,
              storeForThread,
              activityTimestamps,
              latestActivityMs: latestCheapActivityMs ?? 0,
            });
          }

          preparedProjects.push({
            project,
            listForProject,
            fallbackDefaultBranch,
            keptUnusedCount: projectKeptUnusedCount,
            candidates: stage2Candidates,
          });
        }

        // Longest idle first, so a backlog frees the safest folders first.
        const storageBatch = input.storage
          ? nextStorageBatch(
              preparedProjects
                .flatMap((entry) => entry.candidates)
                .toSorted((left, right) => left.latestActivityMs - right.latestActivityMs)
                .map((candidate) => candidate.path),
            )
          : null;

        for (const prepared of preparedProjects) {
          const { project, listForProject, fallbackDefaultBranch } = prepared;
          let projectKeptUnusedCount = prepared.keptUnusedCount;
          const stage2Candidates =
            storageBatch === null
              ? prepared.candidates
              : prepared.candidates.filter((candidate) => storageBatch.has(candidate.path));
          if (stage2Candidates.length === 0) {
            scannedProjectCount += 1;
            keptUnusedCount += projectKeptUnusedCount;
            continue;
          }

          // Stage 2: run expensive per-worktree git status and branch-shipping checks only
          // for surviving unowned, managed, old worktrees.
          const detailed = yield* listForProject({
            includePaths: new Set(stage2Candidates.map((entry) => entry.path)),
          });
          if (!detailed.ok) {
            skippedProjectCount += 1;
            continue;
          }

          scannedProjectCount += 1;
          const detailedByPath = new Map(
            detailed.worktrees.map((entry) => [entry.path, entry] as const),
          );

          for (const candidate of stage2Candidates) {
            const worktree = detailedByPath.get(candidate.path);
            if (!worktree || worktree.isRoot) {
              continue;
            }
            if (
              input.storage &&
              (!candidate.storeForThread || worktree.refName !== candidate.storeForThread.branch)
            ) {
              continue;
            }

            // Fast pre-check before running expensive ignored-file checks.
            const preliminary = evaluateWorktreeAutoCleanupCandidate({
              worktree,
              worktreeRealPath: candidate.worktreeRealPath,
              blockingOwnerRealPaths: ownership.ownerRealPaths,
              defaultBranchName: worktree.baseBranchName ?? fallbackDefaultBranch,
              cleanIncludingIgnored: true,
              activityTimestamps: candidate.activityTimestamps,
              olderThanDays: input.olderThanDays,
              deleteBranch: input.deleteBranch,
              nowMs,
            });
            if (!preliminary.eligible) {
              if (
                worktree.managed &&
                preliminary.reason !== "in-use" &&
                preliminary.reason !== "root"
              ) {
                projectKeptUnusedCount += 1;
              }
              continue;
            }

            const cleanIncludingIgnored =
              gitWorkflow.isWorktreeCleanIncludingIgnored !== undefined
                ? yield* gitWorkflow.isWorktreeCleanIncludingIgnored({
                    cwd: project.workspaceRoot,
                    path: worktree.path,
                    allowRebuildable: input.allowRebuildable,
                  })
                : false;

            const decision = evaluateWorktreeAutoCleanupCandidate({
              worktree,
              worktreeRealPath: candidate.worktreeRealPath,
              blockingOwnerRealPaths: ownership.ownerRealPaths,
              defaultBranchName: worktree.baseBranchName ?? fallbackDefaultBranch,
              cleanIncludingIgnored,
              activityTimestamps: candidate.activityTimestamps,
              olderThanDays: input.olderThanDays,
              deleteBranch: input.deleteBranch,
              nowMs,
            });
            if (!decision.eligible) {
              if (worktree.managed && decision.reason !== "in-use" && decision.reason !== "root") {
                projectKeptUnusedCount += 1;
              }
              continue;
            }

            resolvedCandidates.push({
              ...(candidate.storeForThread ? { storeForThread: candidate.storeForThread } : {}),
              project,
              worktree,
              worktreeRealPath: candidate.worktreeRealPath,
              candidate: {
                projectId: project.id,
                projectTitle: project.title,
                projectWorkspaceRoot: project.workspaceRoot,
                path: worktree.path,
                refName: decision.refName,
                baseBranchName: worktree.baseBranchName,
                lastActivityAt: decision.lastActivityAt,
                willDeleteBranch: decision.willDeleteBranch,
              },
            });
          }

          keptUnusedCount += projectKeptUnusedCount;
        }

        resolvedCandidates.sort((left, right) => {
          const projectCompare = left.candidate.projectTitle.localeCompare(
            right.candidate.projectTitle,
          );
          if (projectCompare !== 0) {
            return projectCompare;
          }
          const ageCompare =
            Date.parse(left.candidate.lastActivityAt) - Date.parse(right.candidate.lastActivityAt);
          if (Number.isFinite(ageCompare) && ageCompare !== 0) {
            return ageCompare;
          }
          return left.candidate.path.localeCompare(right.candidate.path);
        });

        return {
          scannedProjectCount,
          skippedProjectCount,
          keptUnusedCount,
          resolvedCandidates,
        };
      });

    const previewCleanup: WorktreeAutoCleanupSweeperShape["previewCleanup"] = (input) =>
      sweepSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const settings = yield* serverSettings.getSettings.pipe(
            Effect.mapError((cause) =>
              makeCleanupError(
                "WorktreeAutoCleanupSweeper.previewCleanup",
                ".",
                `Could not read server settings: ${String(cause)}`,
              ),
            ),
          );
          const olderThanDays =
            input.olderThanDays ??
            resolveWorktreeAutoCleanupPreviewDays(settings.autoCleanupUnusedWorktreesDays);
          const deleteBranch =
            input.deleteBranch ?? settings.autoCleanupUnusedWorktreesDeleteBranch;

          const scan = yield* scanCandidates({
            operation: "WorktreeAutoCleanupSweeper.previewCleanup",
            olderThanDays,
            deleteBranch,
            allowRebuildable: settings.worktreeRebuildDependencies,
            ...(input.excludePaths !== undefined ? { excludePaths: input.excludePaths } : {}),
          });

          return {
            olderThanDays,
            deleteBranch,
            scannedProjectCount: scan.scannedProjectCount,
            skippedProjectCount: scan.skippedProjectCount,
            keptUnusedCount: scan.keptUnusedCount,
            candidates: scan.resolvedCandidates.map((entry) => entry.candidate),
          } satisfies VcsPreviewWorktreeCleanupResult;
        }),
      );

    const executeCleanup = (input: {
      readonly operation: string;
      readonly storage?: WorktreeStoragePolicy;
      readonly olderThanDays: number;
      readonly deleteBranch: boolean;
      readonly allowRebuildable: boolean;
      readonly paths?: ReadonlyArray<string>;
      readonly excludePaths?: ReadonlyArray<string>;
      readonly respectSystemWake: boolean;
    }): Effect.Effect<VcsRunWorktreeCleanupResult, GitCommandError> =>
      Effect.gen(function* () {
        if (input.respectSystemWake && Option.isSome(systemWake)) {
          const awake = yield* systemWake.value.fullyAwake;
          if (!awake) {
            return {
              removedCount: 0,
              deletedBranchCount: 0,
              skipped: [],
              failed: [],
            } satisfies VcsRunWorktreeCleanupResult;
          }
        }

        let onlyPaths: Set<string> | null = null;
        const requestedPathsByKey = new Map<string, string>();
        if (input.paths !== undefined) {
          onlyPaths = new Set<string>();
          for (const rawPath of input.paths) {
            const real = yield* Effect.promise(() => safeRealPath(rawPath));
            const realKey = normalizeFilesystemPathForComparison(real);
            const rawKey = normalizeFilesystemPathForComparison(rawPath);
            onlyPaths.add(realKey);
            onlyPaths.add(rawKey);
            requestedPathsByKey.set(realKey, rawPath);
          }
        }

        const scan = yield* scanCandidates({
          operation: input.operation,
          ...(input.storage ? { storage: input.storage } : {}),
          olderThanDays: input.olderThanDays,
          deleteBranch: input.deleteBranch,
          allowRebuildable: input.allowRebuildable,
          ...(input.excludePaths !== undefined ? { excludePaths: input.excludePaths } : {}),
          onlyPaths,
        });

        let removedCount = 0;
        let deletedBranchCount = 0;
        const skipped: VcsWorktreeCleanupSkippedItem[] = [];
        const failed: VcsWorktreeCleanupFailedItem[] = [];
        const matchedRequestedKeys = new Set<string>();
        const mutatedProjectRoots = new Set<string>();

        for (const entry of scan.resolvedCandidates) {
          if (input.respectSystemWake && Option.isSome(systemWake)) {
            const awake = yield* systemWake.value.fullyAwake;
            if (!awake) {
              break;
            }
          }
          const worktreeKey = normalizeFilesystemPathForComparison(entry.worktreeRealPath);
          matchedRequestedKeys.add(worktreeKey);
          matchedRequestedKeys.add(normalizeFilesystemPathForComparison(entry.candidate.path));

          const deleteBranchName = entry.candidate.willDeleteBranch
            ? entry.candidate.refName
            : undefined;

          const readSettings = serverSettings.getSettings.pipe(
            Effect.mapError((e) => makeCleanupError(input.operation, ".", String(e))),
          );
          const beforeRemove = (
            scriptRun: CleanupScriptRun | undefined,
          ): Effect.Effect<void, GitCommandError> =>
            Effect.gen(function* () {
              const latestOwnership = yield* readBlockingOwnership(
                `${input.operation}.beforeRemove`,
                input.excludePaths,
                input.storage,
              );
              if (entry.storeForThread) {
                const owner = latestOwnership.storageOwners.get(entry.candidate.path);
                if (
                  !owner ||
                  owner.projectRoot !== entry.project.workspaceRoot ||
                  owner.threadId !== entry.storeForThread.threadId ||
                  owner.branch !== entry.storeForThread.branch ||
                  owner.setupHash !== entry.storeForThread.setupHash
                ) {
                  return yield* makeCleanupError(
                    input.operation,
                    entry.candidate.path,
                    "Worktree changed during verification.",
                  );
                }
              }
              const latestRealPath = yield* Effect.promise(() =>
                safeRealPath(entry.candidate.path),
              );
              const blocked = latestOwnership.ownerRealPaths.some((owner) =>
                isWorkspacePathAtOrInside(owner, latestRealPath),
              );
              if (blocked) {
                return yield* makeCleanupError(
                  `${input.operation}.beforeRemove`,
                  entry.project.workspaceRoot,
                  "Worktree is still in use by a thread, project, terminal, or active process.",
                );
              }
              const [latestNowMs, latestActivityTimestamps] = yield* Effect.all([
                Clock.currentTimeMillis,
                Effect.promise(() => readWorktreeActivityTimestampsMs(entry.candidate.path)),
              ]);
              const latestCheck = evaluateWorktreeAutoCleanupCandidate({
                worktree: entry.worktree,
                worktreeRealPath: latestRealPath,
                blockingOwnerRealPaths: latestOwnership.ownerRealPaths,
                defaultBranchName: entry.candidate.baseBranchName,
                cleanIncludingIgnored: true,
                activityTimestamps:
                  latestActivityTimestamps === null || scriptRun === undefined
                    ? latestActivityTimestamps
                    : latestActivityTimestamps.filter(
                        (stamp) => !isFromCleanupScript(stamp, scriptRun),
                      ),
                olderThanDays: input.olderThanDays,
                deleteBranch: input.deleteBranch,
                nowMs: latestNowMs,
              });
              if (!latestCheck.eligible) {
                return yield* makeCleanupError(
                  `${input.operation}.beforeRemove`,
                  entry.project.workspaceRoot,
                  "Worktree changed during verification and was skipped.",
                );
              }
              if (
                Option.isSome(providerService) &&
                providerService.value.discardStandbysForCwd !== undefined
              ) {
                yield* providerService.value
                  .discardStandbysForCwd(entry.candidate.path)
                  .pipe(Effect.ignore);
              }
              // Last, because everything above takes time to answer.
              const latestSettings = yield* readSettings;
              if (
                (input.allowRebuildable && !latestSettings.worktreeRebuildDependencies) ||
                (input.storage && latestSettings.worktreeStorageMode !== input.storage.mode)
              ) {
                return yield* makeCleanupError(
                  input.operation,
                  entry.candidate.path,
                  "Worktree changed during verification.",
                );
              }
            });

          const removeWorktree = ({ beforeDelete, scriptRun }: WorktreeRemovalAttempt) =>
            gitWorkflow.removeWorktree({
              cwd: entry.project.workspaceRoot,
              path: entry.candidate.path,
              force: false,
              unlock: false,
              saveSnapshot: true,
              requireCleanIncludingIgnored: true,
              allowRebuildable: input.allowRebuildable,
              beforeRemove: () => beforeRemove(scriptRun),
              ...(beforeDelete !== undefined ? { beforeDelete } : {}),
              ...(entry.storeForThread ? { storeForThread: entry.storeForThread } : {}),
              ...(deleteBranchName !== undefined ? { deleteBranchName } : {}),
            });
          // A stored worktree comes back, so it keeps its ports.
          const removalResult = yield* (
            Option.isSome(cleanupScripts) && !entry.storeForThread
              ? cleanupScripts.value.remove({
                  worktreePath: entry.candidate.path,
                  unusedSinceMs: Date.parse(entry.candidate.lastActivityAt),
                  retryFailedScript: input.paths !== undefined,
                  removeWorktree,
                })
              : removeWorktree({})
          ).pipe(Effect.result);

          if (removalResult._tag === "Success") {
            removedCount += 1;
            mutatedProjectRoots.add(entry.project.workspaceRoot);
            if (entry.storeForThread) mutatedProjectRoots.add(entry.candidate.path);
            if (deleteBranchName !== undefined) {
              const stillExists = yield* gitWorkflow
                .branchExists({
                  cwd: entry.project.workspaceRoot,
                  branchName: deleteBranchName,
                })
                .pipe(Effect.catch(() => Effect.succeed(true)));
              if (!stillExists) {
                deletedBranchCount += 1;
              }
            }
          } else {
            const { failure } = removalResult;
            const detail = "detail" in failure ? failure.detail : failure.message;
            const skipReason = classifySkipReason(detail);
            if (skipReason !== null) {
              skipped.push({
                projectTitle: entry.candidate.projectTitle,
                path: entry.candidate.path,
                reason: skipReason,
              });
            } else {
              failed.push({
                projectTitle: entry.candidate.projectTitle,
                path: entry.candidate.path,
                reason: detail || failure.message,
              });
            }
          }
        }

        // Report previewed paths that are no longer eligible by run time so the
        // UI never silently drops a path the user confirmed.
        if (input.paths !== undefined) {
          for (const [key, rawPath] of requestedPathsByKey.entries()) {
            if (
              !matchedRequestedKeys.has(key) &&
              !matchedRequestedKeys.has(normalizeFilesystemPathForComparison(rawPath))
            ) {
              skipped.push({
                projectTitle: "Worktree",
                path: rawPath,
                reason: "No longer eligible for safe automatic cleanup.",
              });
            }
          }
        }

        if (Option.isSome(vcsStatusBroadcaster) && mutatedProjectRoots.size > 0) {
          yield* Effect.forEach(
            [...mutatedProjectRoots],
            (workspaceRoot) =>
              vcsStatusBroadcaster.value.refreshStatus(workspaceRoot).pipe(Effect.ignore),
            { concurrency: "unbounded", discard: true },
          );
        }

        if (removedCount > 0 || failed.length > 0) {
          yield* Effect.logInfo("vcs.worktree-auto-cleanup.sweep-complete", {
            olderThanDays: input.olderThanDays,
            deleteBranch: input.deleteBranch,
            removedCount,
            deletedBranchCount,
            skippedCount: skipped.length,
            failedCount: failed.length,
          });
        }

        return {
          removedCount,
          deletedBranchCount,
          skipped,
          failed,
        } satisfies VcsRunWorktreeCleanupResult;
      });

    const runCleanup: WorktreeAutoCleanupSweeperShape["runCleanup"] = (input) =>
      sweepSemaphore.withPermits(1)(
        Effect.gen(function* () {
          const settings = yield* serverSettings.getSettings.pipe(
            Effect.mapError((cause) =>
              makeCleanupError(
                "WorktreeAutoCleanupSweeper.runCleanup",
                ".",
                `Could not read server settings: ${String(cause)}`,
              ),
            ),
          );
          const olderThanDays =
            input.olderThanDays ??
            resolveWorktreeAutoCleanupPreviewDays(settings.autoCleanupUnusedWorktreesDays);
          const deleteBranch =
            input.deleteBranch ?? settings.autoCleanupUnusedWorktreesDeleteBranch;
          return yield* executeCleanup({
            operation: "WorktreeAutoCleanupSweeper.runCleanup",
            olderThanDays,
            deleteBranch,
            allowRebuildable: settings.worktreeRebuildDependencies,
            ...(input.paths !== undefined ? { paths: input.paths } : {}),
            ...(input.excludePaths !== undefined ? { excludePaths: input.excludePaths } : {}),
            respectSystemWake: false,
          });
        }),
      );

    const runScheduledSweep = sweepSemaphore.withPermits(1)(
      Effect.gen(function* () {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("vcs.worktree-auto-cleanup.settings-read-failed", { cause }).pipe(
              Effect.as(null),
            ),
          ),
        );
        if (
          gitWorkflow.releaseUnusedStoredWorktrees &&
          projectionSnapshotQuery.isThreadWorkspacePathInUse
        ) {
          yield* gitWorkflow.releaseUnusedStoredWorktrees((target) =>
            projectionSnapshotQuery
              .isThreadWorkspacePathInUse(target)
              .pipe(Effect.orElseSucceed(() => true)),
          );
        }
        const stored =
          settings && settings.worktreeStorageMode !== "manual"
            ? yield* executeCleanup({
                operation: "WorktreeAutoCleanupSweeper.store",
                storage: { mode: settings.worktreeStorageMode },
                allowRebuildable: settings.worktreeRebuildDependencies,
                olderThanDays: storageLimits(settings.worktreeStorageMode, Infinity).days,
                deleteBranch: false,
                respectSystemWake: true,
              }).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("vcs.worktree-storage.sweep-failed", { cause }).pipe(
                    Effect.as(null),
                  ),
                ),
              )
            : null;
        if (settings === null || settings.autoCleanupUnusedWorktreesDays === 0) {
          if (stored) return stored;
          return {
            removedCount: 0,
            deletedBranchCount: 0,
            skipped: [],
            failed: [],
          } satisfies VcsRunWorktreeCleanupResult;
        }
        return yield* executeCleanup({
          operation: "WorktreeAutoCleanupSweeper.sweep",
          olderThanDays: settings.autoCleanupUnusedWorktreesDays,
          deleteBranch: settings.autoCleanupUnusedWorktreesDeleteBranch,
          allowRebuildable: settings.worktreeRebuildDependencies,
          respectSystemWake: true,
        }).pipe(
          Effect.map((unused) =>
            stored
              ? {
                  removedCount: unused.removedCount + stored.removedCount,
                  deletedBranchCount: unused.deletedBranchCount,
                  skipped: [...unused.skipped, ...stored.skipped],
                  failed: [...unused.failed, ...stored.failed],
                }
              : unused,
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("vcs.worktree-auto-cleanup.sweep-failed", { cause }).pipe(
              Effect.as({
                removedCount: 0,
                deletedBranchCount: 0,
                skipped: [],
                failed: [],
              } satisfies VcsRunWorktreeCleanupResult),
            ),
          ),
        );
      }),
    );

    const sweepNow: WorktreeAutoCleanupSweeperShape["sweepNow"] = () => runScheduledSweep;

    const start: WorktreeAutoCleanupSweeperShape["start"] = () =>
      Effect.gen(function* () {
        yield* Effect.forkScoped(
          Effect.sleep(Duration.millis(initialDelayMs)).pipe(
            Effect.andThen(
              runScheduledSweep.pipe(
                Effect.repeat(Schedule.spaced(Duration.millis(sweepIntervalMs))),
              ),
            ),
          ),
        );
        yield* Effect.logInfo("vcs.worktree-auto-cleanup.started", {
          initialDelayMs,
          sweepIntervalMs,
        });
      });

    return {
      start,
      previewCleanup,
      runCleanup,
      sweepNow,
    } satisfies WorktreeAutoCleanupSweeperShape;
  });

export const makeWorktreeAutoCleanupSweeperLive = (
  options?: WorktreeAutoCleanupSweeperLiveOptions,
) => Layer.effect(WorktreeAutoCleanupSweeper, makeWorktreeAutoCleanupSweeper(options));

export const WorktreeAutoCleanupSweeperLive = makeWorktreeAutoCleanupSweeperLive();
