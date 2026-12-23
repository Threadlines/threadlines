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

import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { SystemWake } from "../power/Services/SystemWake.ts";
import { readUserProcessCwdsStrict, type StrictProcessCwdsResult } from "../preview/processCwd.ts";
import { ProviderService } from "../provider/Services/ProviderService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { BuildFilesLimit } from "../storage/BuildFilesLimit.ts";
import { SETUP_CHANGED, type StoredWorktreeOwner } from "./storedWorktrees.ts";
import { VcsStatusBroadcaster } from "./VcsStatusBroadcaster.ts";
import { WorktreeBuildFiles, type WorktreeBuildFilesSurvey } from "./WorktreeBuildFiles.ts";
import { closeWorktree, worktreeCleanupLock } from "./worktreeGate.ts";
import {
  makeReadWorktreeOwnership,
  makeWorktreeCleanupError,
  readWorktreeActivityTimestampsMs,
  safeRealPath,
  type ReleaseWorktreeOwners,
  type WorktreeOwnershipOptions,
} from "./worktreeOwnership.ts";
import {
  IDLE_WORKTREE_DAYS,
  selectIdleOwners,
  selectStorageOwners,
  storageLimits,
  type ReleasedWorktreeOwner,
  type WorktreeStoragePolicy,
} from "./worktreeStoragePolicy.ts";
import {
  type CleanupScriptRun,
  isFromCleanupScript,
  WorktreeCleanupScripts,
  type WorktreeRemovalAttempt,
} from "./WorktreeCleanupScripts.ts";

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
  /** Worktrees idle for 7 days that `storeIdle` would remove. */
  readonly previewIdle: Effect.Effect<
    ReadonlyArray<{ path: string; projectTitle: string; branch: string | null }>,
    GitCommandError
  >;
  /** The user confirmed these. Whatever the automatic settings say, no "keep recent" count, packages allowed. */
  readonly storeIdle: (input: {
    paths: ReadonlyArray<string>;
  }) => Effect.Effect<VcsRunWorktreeCleanupResult, GitCommandError>;
  /** When a sweep last took something, in epoch ms. Null when none did since the start. */
  readonly sweptAtMs: Effect.Effect<number | null>;
}

/** Stores worktrees their thread let go of, instead of removing those no thread has. */
interface StoreWorktrees {
  readonly release: ReleaseWorktreeOwners;
  /** The setting that has to say the same right before each one goes. Null when the user confirmed them. */
  readonly mode: WorktreeStoragePolicy["mode"] | null;
}

export class WorktreeAutoCleanupSweeper extends Context.Service<
  WorktreeAutoCleanupSweeper,
  WorktreeAutoCleanupSweeperShape
>()("threadlines/vcs/WorktreeAutoCleanupSweeper") {}

export interface WorktreeAutoCleanupSweeperLiveOptions extends WorktreeOwnershipOptions {
  readonly initialDelayMs?: number;
  readonly sweepIntervalMs?: number;
  readonly storageChecksPerSweep?: number;
  readonly readUserProcessCwds?: () => Promise<StrictProcessCwdsResult>;
}

interface Stage2Candidate {
  readonly path: string;
  readonly worktreeRealPath: string;
  readonly storeForThread: ReleasedWorktreeOwner | undefined;
  /** This checkout ran the setup script from before an edit, so it must not start by itself later. */
  readonly setupChanged: boolean;
  readonly activityTimestamps: ReadonlyArray<number>;
  readonly latestActivityMs: number;
}

interface ResolvedCandidate {
  readonly storeForThread?: StoredWorktreeOwner;
  readonly setupChanged: boolean;
  readonly project: OrchestrationProjectShell;
  readonly worktree: VcsWorktreeStatus;
  readonly worktreeRealPath: string;
  readonly candidate: VcsWorktreeCleanupCandidate;
}

function classifySkipReason(detail: string): string | null {
  if (/cleanup script/iu.test(detail)) {
    return null;
  }
  if (/submodules/iu.test(detail)) {
    return "Contains initialized submodules; remove manually if no longer needed.";
  }
  if (
    /Worktree is still in use|identity could not be verified|Another drive is mounted/iu.test(
      detail,
    )
  ) {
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
    const readBlockingOwnership = yield* makeReadWorktreeOwnership(options);
    const buildFiles = yield* Effect.serviceOption(WorktreeBuildFiles);
    const buildFilesLimit = yield* Effect.serviceOption(BuildFilesLimit);
    const providerService = yield* Effect.serviceOption(ProviderService);
    const vcsStatusBroadcaster = yield* Effect.serviceOption(VcsStatusBroadcaster);
    const cleanupScripts = yield* Effect.serviceOption(WorktreeCleanupScripts);
    const storageChecksPerSweep =
      options?.storageChecksPerSweep ?? DEFAULT_STORAGE_CHECKS_PER_SWEEP;
    // Checked since every candidate last had a turn, so ones that keep failing
    // (unmerged, or holding files we can't identify) don't hold up the rest.
    const checkedStoragePaths = new Set<string>();
    const checkedClearPaths = new Set<string>();
    const nextBatch = (checked: Set<string>, paths: ReadonlyArray<string>): ReadonlySet<string> => {
      let waiting = paths.filter((entry) => !checked.has(entry));
      if (waiting.length === 0) {
        checked.clear();
        waiting = [...paths];
      }
      const batch = waiting.slice(0, storageChecksPerSweep);
      for (const entry of batch) checked.add(entry);
      return new Set(batch);
    };
    const systemWake = yield* Effect.serviceOption(SystemWake);

    const readUserProcessCwds = options?.readUserProcessCwds ?? readUserProcessCwdsStrict;
    const initialDelayMs = Math.max(0, options?.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS);
    const sweepIntervalMs = Math.max(1, options?.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);

    const automaticStorage = (policy: WorktreeStoragePolicy): StoreWorktrees => ({
      release: (input) => selectStorageOwners({ ...input, policy }),
      mode: policy.mode,
    });
    const idleStorage: StoreWorktrees = {
      release: (input) =>
        selectIdleOwners({ ...input, needsBranch: true, idleDays: IDLE_WORKTREE_DAYS }),
      mode: null,
    };

    const scanCandidates = (input: {
      readonly operation: string;
      readonly storage?: StoreWorktrees;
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
          input.storage?.release,
        );
        const storagePaths = new Set(ownership.releasedOwners.keys());
        const storageRoots = new Set(
          [...ownership.releasedOwners.values()].map((owner) => owner.projectRoot),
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
            const storeForThread = ownership.releasedOwners.get(worktree.path);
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

            let setupChanged = false;
            if (storeForThread && storeForThread.setupHash) {
              const script = setupProjectScript(project.scripts);
              const { hasStartedWorktreeSetup } = projectionSnapshotQuery;
              if (!script || !hasStartedWorktreeSetup) continue;
              const started = (commandHash?: string) =>
                hasStartedWorktreeSetup(
                  storeForThread.threadId,
                  worktree.path,
                  script.id,
                  commandHash,
                ).pipe(Effect.orElseSucceed(() => false));
              if (!(yield* started())) continue;
              setupChanged = !(yield* started(storeForThread.setupHash));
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
              setupChanged,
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
        const storageBatch = input.storage?.mode
          ? nextBatch(
              checkedStoragePaths,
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
              setupChanged: candidate.setupChanged,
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
      worktreeCleanupLock.withPermits(1)(
        Effect.gen(function* () {
          const settings = yield* serverSettings.getSettings.pipe(
            Effect.mapError((cause) =>
              makeWorktreeCleanupError(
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
      readonly storage?: StoreWorktrees;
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
            Effect.mapError((e) => makeWorktreeCleanupError(input.operation, ".", String(e))),
          );
          const beforeRemove = (
            scriptRun: CleanupScriptRun | undefined,
          ): Effect.Effect<void, GitCommandError> =>
            Effect.gen(function* () {
              const latestOwnership = yield* readBlockingOwnership(
                `${input.operation}.beforeRemove`,
                input.excludePaths,
                input.storage?.release,
              );
              if (entry.storeForThread) {
                const owner = latestOwnership.releasedOwners.get(entry.candidate.path);
                if (
                  !owner ||
                  owner.projectRoot !== entry.project.workspaceRoot ||
                  owner.threadId !== entry.storeForThread.threadId ||
                  owner.branch !== entry.storeForThread.branch ||
                  owner.setupHash !== entry.storeForThread.setupHash
                ) {
                  return yield* makeWorktreeCleanupError(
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
                return yield* makeWorktreeCleanupError(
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
                return yield* makeWorktreeCleanupError(
                  `${input.operation}.beforeRemove`,
                  entry.project.workspaceRoot,
                  "Worktree changed during verification and was skipped.",
                );
              }
              // Programs started outside Threadlines, such as a dev server in a terminal app.
              const running = yield* Effect.promise(() =>
                readUserProcessCwds().catch(() => ({
                  complete: false,
                  cwds: new Map<number, string>(),
                })),
              );
              if (
                !running.complete ||
                [...running.cwds.values()].some((cwd) =>
                  isWorkspacePathAtOrInside(cwd, latestRealPath),
                )
              ) {
                return yield* makeWorktreeCleanupError(
                  input.operation,
                  entry.candidate.path,
                  running.complete
                    ? "Worktree is still in use by a running program."
                    : "Worktree is still in use, or Threadlines could not check for running programs.",
                );
              }
              // Git deletes the files first and notices a program in the folder last.
              if (
                Option.isSome(buildFiles) &&
                !(yield* buildFiles.value.isFolderFree(entry.candidate.path))
              ) {
                return yield* makeWorktreeCleanupError(
                  input.operation,
                  entry.candidate.path,
                  "Worktree is still in use by a running program.",
                );
              }
              // The user asked for this one, whatever the settings say.
              if (input.storage?.mode === null) return;
              // Last, because everything above takes time to answer.
              const latestSettings = yield* readSettings;
              if (
                (input.allowRebuildable && !latestSettings.worktreeRebuildDependencies) ||
                (input.storage && latestSettings.worktreeStorageMode !== input.storage.mode)
              ) {
                return yield* makeWorktreeCleanupError(
                  input.operation,
                  entry.candidate.path,
                  "Worktree changed during verification.",
                );
              }
            });

          const removeWorktree = ({ beforeDelete, scriptRun }: WorktreeRemovalAttempt) =>
            Effect.gen(function* () {
              // Before the gate closes: warming one up holds the worktree too.
              if (
                Option.isSome(providerService) &&
                providerService.value.discardStandbysForCwd !== undefined
              ) {
                yield* providerService.value
                  .discardStandbysForCwd(entry.candidate.path)
                  .pipe(Effect.ignore);
              }
              // Around each attempt: a cleanup script in between holds the worktree itself.
              return yield* closeWorktree(
                entry.candidate.path,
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
                  ...(entry.storeForThread
                    ? {
                        storeForThread: entry.setupChanged
                          ? { ...entry.storeForThread, setupHash: SETUP_CHANGED }
                          : entry.storeForThread,
                      }
                    : {}),
                  ...(deleteBranchName !== undefined ? { deleteBranchName } : {}),
                }),
                Effect.fail(
                  makeWorktreeCleanupError(
                    input.operation,
                    entry.candidate.path,
                    "Worktree is still in use by something starting in it.",
                  ),
                ),
              );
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
                reason: "No longer safe to clean up.",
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
      worktreeCleanupLock.withPermits(1)(
        Effect.gen(function* () {
          const settings = yield* serverSettings.getSettings.pipe(
            Effect.mapError((cause) =>
              makeWorktreeCleanupError(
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

    const runScheduledSweep = worktreeCleanupLock.withPermits(1)(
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
                storage: automaticStorage({ mode: settings.worktreeStorageMode }),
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

    const isAwake = Option.isSome(systemWake) ? systemWake.value.fullyAwake : Effect.succeed(true);
    const mayClearInPlace = serverSettings.getSettings.pipe(
      Effect.map(
        (settings) =>
          settings.worktreeRebuildDependencies &&
          (settings.worktreeStorageMode !== "manual" ||
            settings.autoCleanupUnusedWorktreesDays > 0),
      ),
      Effect.orElseSucceed(() => false),
    );

    /** Choosing a size asks for it, so this runs with both automatic cleanups off too. */
    const limitBytes = Effect.gen(function* () {
      if (Option.isNone(buildFilesLimit)) return null;
      const settings = yield* serverSettings.getSettings;
      return settings.worktreeRebuildDependencies &&
        settings.worktreeBuildFilesLimitGb > 0 &&
        (yield* isAwake)
        ? settings.worktreeBuildFilesLimitGb * 1e9
        : null;
    }).pipe(Effect.orElseSucceed(() => null));

    let sweptAtMs: number | null = null;
    const noteSwept = Clock.currentTimeMillis.pipe(
      Effect.map((at) => {
        sweptAtMs = at;
      }),
    );

    /** Those idle for 7 days. Returns the paths that lost something. */
    const clearIdle = (listed: ReadonlyArray<WorktreeBuildFilesSurvey>) =>
      Effect.gen(function* () {
        const cleared = new Set<string>();
        if (Option.isNone(buildFiles)) return cleared;
        const clearable = listed
          .filter((entry) => entry.blocked === null && entry.folders.length > 0)
          .toSorted((left, right) => left.lastUsedMs - right.lastUsedMs);
        const batch = nextBatch(
          checkedClearPaths,
          clearable.map((entry) => entry.path),
        );
        for (const target of batch) {
          // Read again each time, because one clear can take a while.
          if (!(yield* mayClearInPlace) || !(yield* isAwake)) break;
          const result = yield* buildFiles.value.clear({
            path: target,
            kinds: ["packages", "build"],
          });
          if (result.status !== "skipped") {
            cleared.add(target);
            yield* Effect.logInfo("vcs.worktree-build-files.swept", result);
          }
        }
        return cleared;
      });

    /**
     * Packages and build files in the worktrees the sweep could not remove: in the
     * idle ones, and then in more of them while all together are over the limit.
     */
    const clearInPlace = Effect.gen(function* () {
      if (Option.isNone(buildFiles) || !(yield* isAwake)) return;
      const clearsIdle = yield* mayClearInPlace;
      const isLimited = (yield* limitBytes) !== null;
      if (!clearsIdle && !isLimited) return;
      const listed = yield* buildFiles.value.survey({ kept: false });
      const cleared = clearsIdle ? yield* clearIdle(listed) : new Set<string>();
      if (cleared.size > 0) yield* noteSwept;
      if (!isLimited || Option.isNone(buildFilesLimit)) return;
      const count = yield* buildFilesLimit.value.apply({ listed, cleared, limitBytes });
      if (count > 0) yield* noteSwept;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("vcs.worktree-build-files.sweep-failed", { cause }),
      ),
    );

    const sweep = runScheduledSweep.pipe(
      Effect.tap(({ removedCount }) => (removedCount > 0 ? noteSwept : Effect.void)),
      Effect.tap(() => clearInPlace),
    );
    const sweepNow: WorktreeAutoCleanupSweeperShape["sweepNow"] = () => sweep;

    const idleSweep = {
      storage: idleStorage,
      olderThanDays: IDLE_WORKTREE_DAYS,
      deleteBranch: false,
      allowRebuildable: true,
    };
    const previewIdle: WorktreeAutoCleanupSweeperShape["previewIdle"] =
      worktreeCleanupLock.withPermits(1)(
        scanCandidates({
          ...idleSweep,
          operation: "WorktreeAutoCleanupSweeper.previewIdle",
        }).pipe(
          Effect.map((scan) =>
            scan.resolvedCandidates.map(({ candidate }) => ({
              path: candidate.path,
              projectTitle: candidate.projectTitle,
              branch: candidate.refName,
            })),
          ),
        ),
      );
    const storeIdle: WorktreeAutoCleanupSweeperShape["storeIdle"] = ({ paths }) =>
      worktreeCleanupLock.withPermits(1)(
        executeCleanup({
          ...idleSweep,
          operation: "WorktreeAutoCleanupSweeper.storeIdle",
          paths,
          respectSystemWake: false,
        }),
      );

    const start: WorktreeAutoCleanupSweeperShape["start"] = () =>
      Effect.gen(function* () {
        yield* Effect.forkScoped(
          Effect.sleep(Duration.millis(initialDelayMs)).pipe(
            Effect.andThen(
              sweep.pipe(Effect.repeat(Schedule.spaced(Duration.millis(sweepIntervalMs)))),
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
      previewIdle,
      storeIdle,
      sweptAtMs: Effect.sync(() => sweptAtMs),
    } satisfies WorktreeAutoCleanupSweeperShape;
  });

export const makeWorktreeAutoCleanupSweeperLive = (
  options?: WorktreeAutoCleanupSweeperLiveOptions,
) => Layer.effect(WorktreeAutoCleanupSweeper, makeWorktreeAutoCleanupSweeper(options));

export const WorktreeAutoCleanupSweeperLive = makeWorktreeAutoCleanupSweeperLive();
