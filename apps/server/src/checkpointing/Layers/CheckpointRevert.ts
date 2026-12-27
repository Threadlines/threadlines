/**
 * CheckpointRevertLive - Revert planning/execution adapter layer.
 *
 * Implements the shared revert core used by the orchestration reactor
 * (execution) and the WebSocket API (dry-run previews). Selective reverts
 * only touch bytes provably owned by the target thread; everything else is
 * preserved or reported as a conflict.
 *
 * @module CheckpointRevertLive
 */
import {
  type CheckpointRef,
  type OrchestrationThread,
  ThreadCheckoutMovedActivityKind,
  ThreadCheckoutMovedPayload,
  type ThreadId,
} from "@threadlines/contracts";
import { normalizeWorkspacePath } from "@threadlines/shared/path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { CheckpointUnavailableError } from "../Errors.ts";
import { isGitRepository } from "../../git/Utils.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import {
  attributedPathsForTurnRange,
  buildSelectiveRevertPlan,
  isAttributedEntry,
  normalizeCheckpointFilePath,
  renamesInUndoneTurns,
  type SelectiveRevertConflict,
} from "../SelectiveRevert.ts";
import {
  CheckpointRevert,
  type CheckpointRevertContext,
  type CheckpointRevertShape,
  type SelectiveRevertOutcome,
} from "../Services/CheckpointRevert.ts";
import { CheckpointStore } from "../Services/CheckpointStore.ts";
import type {
  RestoreCheckpointPathsInput,
  WorktreePathState,
} from "../Services/CheckpointStore.ts";
import {
  checkpointPreTurnRefForThreadTurn,
  checkpointPreTurnRefForThreadTurnCount,
  checkpointRefForThreadTurn,
  resolveThreadWorkspaceCwd,
} from "../Utils.ts";

// Inter-turn gap scans cost two ref resolutions and one tree diff per turn;
// beyond this depth the scan is skipped and the content-hash gate alone
// guards the revert.
const MAX_CONTESTED_GAP_SCANS = 100;

type RevertCheckpointContext = OrchestrationThread["checkpoints"][number];

const decodeCheckoutMoved = Schema.decodeUnknownOption(ThreadCheckoutMovedPayload);

/**
 * How many checkpointed turns a thread had when an agent last moved it into
 * another checkout (the `thread.checkout.moved` activity), or null if it
 * never was.
 */
function turnCountAtLastCheckoutMove(thread: OrchestrationThread): number | null {
  for (const activity of thread.activities.toReversed()) {
    if (activity.kind !== ThreadCheckoutMovedActivityKind) continue;
    const payload = decodeCheckoutMoved(activity.payload);
    if (Option.isSome(payload)) return payload.value.turnCount;
  }
  return null;
}

function sameId(left: string | null | undefined, right: string | null | undefined): boolean {
  if (left === null || left === undefined || right === null || right === undefined) {
    return false;
  }
  return left === right;
}

function emptySelectiveOutcome(
  skippedReason?: "missing-latest-checkpoint",
): SelectiveRevertOutcome {
  return {
    mode: "selective",
    revertedPaths: [],
    revertedFileCount: 0,
    hunkRevertedFileCount: 0,
    interleavedRevertedFileCount: 0,
    conflicts: [],
    unattributedPathCount: 0,
    noopPathCount: 0,
    ...(skippedReason !== undefined ? { skippedReason } : {}),
  };
}

const make = Effect.gen(function* () {
  const checkpointStore = yield* CheckpointStore;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const providerService = yield* ProviderService;

  // A thread may take the whole-checkout restore path only when it is the sole
  // owner of its checkout: a dedicated worktree that is not the project
  // workspace root and is not shared with any other thread or provider
  // session. Everything else must use selective revert so other actors' work
  // survives (issue #37). A guest in another thread's worktree
  // (ThreadWorktreeOrigin) never is, even once that thread is archived or
  // deleted and nothing else points at the folder: what is in it was never
  // only the guest's.
  const isIsolatedWorkspaceForThread = Effect.fn("isIsolatedWorkspaceForThread")(function* (input: {
    readonly threadId: ThreadId;
    readonly worktreePath: string | null;
    readonly guest: boolean;
    readonly workspaceRoot: string | undefined;
    readonly cwd: string;
  }) {
    const worktreePath = input.worktreePath;
    if (!worktreePath || input.guest) {
      return false;
    }
    const normalizedCwd = normalizeWorkspacePath(input.cwd);
    if (normalizeWorkspacePath(worktreePath) !== normalizedCwd) {
      return false;
    }
    if (
      input.workspaceRoot !== undefined &&
      normalizeWorkspacePath(input.workspaceRoot) === normalizedCwd
    ) {
      return false;
    }

    const shellSnapshot = yield* projectionSnapshotQuery.getShellSnapshot({
      includeRepositoryIdentities: false,
    });
    const sharedWithThread = shellSnapshot.threads.some(
      (shell) =>
        !sameId(shell.id, input.threadId) &&
        shell.worktreePath !== null &&
        normalizeWorkspacePath(shell.worktreePath) === normalizedCwd,
    );
    if (sharedWithThread) {
      return false;
    }

    // Any other provider session in the same checkout makes it shared,
    // regardless of run state: an idle session's work is still on disk.
    const sessions = yield* providerService.listSessions();
    const sharedWithSession = sessions.some(
      (session) =>
        !sameId(session.threadId, input.threadId) &&
        !!session.cwd &&
        normalizeWorkspacePath(session.cwd) === normalizedCwd,
    );
    return !sharedWithSession;
  });

  const resolveContext: CheckpointRevertShape["resolveContext"] = Effect.fn("resolveContext")(
    function* (input) {
      const thread = yield* projectionSnapshotQuery
        .getThreadDetailById(input.threadId)
        .pipe(Effect.map(Option.getOrUndefined));
      if (!thread) {
        return { kind: "unavailable" as const, detail: "Thread was not found in read model." };
      }

      const project = yield* projectionSnapshotQuery
        .getProjectShellById(thread.projectId)
        .pipe(Effect.map(Option.getOrUndefined));

      const sessions = yield* providerService.listSessions();
      const sessionCwd = sessions.find((session) => session.threadId === input.threadId)?.cwd;
      const cwd =
        sessionCwd ??
        resolveThreadWorkspaceCwd({
          thread,
          projects: project ? [project] : [],
        });
      if (!cwd) {
        return {
          kind: "unavailable" as const,
          detail: "No workspace directory could be resolved for this thread.",
        };
      }
      if (!isGitRepository(cwd)) {
        return {
          kind: "unavailable" as const,
          detail: "Checkpoints are unavailable because this project is not a git repository.",
        };
      }

      const currentTurnCount = thread.checkpoints.reduce(
        (maxTurnCount, checkpoint) => Math.max(maxTurnCount, checkpoint.checkpointTurnCount),
        0,
      );
      if (input.turnCount > currentTurnCount) {
        return {
          kind: "unavailable" as const,
          detail: `Checkpoint turn count ${input.turnCount} exceeds current turn count ${currentTurnCount}.`,
        };
      }

      const targetCheckpointRef =
        input.turnCount === 0
          ? checkpointRefForThreadTurn(input.threadId, 0)
          : thread.checkpoints.find(
              (checkpoint) => checkpoint.checkpointTurnCount === input.turnCount,
            )?.checkpointRef;
      if (!targetCheckpointRef) {
        return {
          kind: "unavailable" as const,
          detail: `Checkpoint ref for turn ${input.turnCount} is unavailable in read model.`,
        };
      }

      // A thread can move to another checkout between turns (the user's own
      // switch, an agent's move, a session that settled somewhere else), and
      // every checkout of the repository shares these snapshots. Each one
      // says where it was taken. A turn whose snapshots come from another
      // checkout changed that folder: undoing it here would rewrite files it
      // never touched, so such a revert is refused.
      const undone = thread.checkpoints
        .filter((checkpoint) => checkpoint.checkpointTurnCount > input.turnCount)
        .toSorted((left, right) => left.checkpointTurnCount - right.checkpointTurnCount);
      // Per turn: its completion snapshot, then the two refs its starting
      // snapshot can be under. The one by turn id wins: it is only taken when
      // the one by count is missing or left over from an earlier request.
      const snapshotsOf = (checkpoint: RevertCheckpointContext) =>
        [
          checkpoint.checkpointRef,
          checkpointPreTurnRefForThreadTurn(input.threadId, checkpoint.turnId),
          checkpointPreTurnRefForThreadTurnCount(input.threadId, checkpoint.checkpointTurnCount),
        ] as const;
      const [targetTakenIn = "unknown", ...undoneTakenIn] =
        yield* checkpointStore.checkpointCheckouts({
          cwd,
          checkpointRefs: [targetCheckpointRef, ...undone.flatMap(snapshotsOf)],
        });
      const takenIn = (index: number, snapshot: 0 | 1 | 2) =>
        undoneTakenIn[index * 3 + snapshot] ?? "unknown";
      // Snapshots from before they recorded their checkout say nothing. For
      // turns like that, the move an agent made is still on the thread's record.
      const unrecorded = undone.some((_, index) => takenIn(index, 0) === "unknown");
      const movedAtTurnCount = unrecorded ? turnCountAtLastCheckoutMove(thread) : null;
      const movedSince = {
        kind: "unavailable" as const,
        detail:
          "This thread moved to another checkout after that point. Its earlier changes are in the folder it left, so they can't be undone from here.",
      };
      if (
        undoneTakenIn.includes("elsewhere") ||
        (movedAtTurnCount !== null && input.turnCount < movedAtTurnCount)
      ) {
        return movedSince;
      }

      // The target is what files are restored from. One taken in another
      // checkout (the turn the thread moved after) holds that folder's files;
      // this folder as it was right before the first turn being undone is
      // that turn's own starting snapshot, so the revert restores from it.
      let revertTargetRef = targetCheckpointRef;
      if (targetTakenIn === "elsewhere") {
        const first = undone[0];
        const start =
          first === undefined || first.checkpointTurnCount !== input.turnCount + 1
            ? undefined
            : takenIn(0, 1) === "here"
              ? snapshotsOf(first)[1]
              : takenIn(0, 2) === "here"
                ? snapshotsOf(first)[2]
                : undefined;
        if (start === undefined) {
          return movedSince;
        }
        revertTargetRef = start;
      }

      const isolated = yield* isIsolatedWorkspaceForThread({
        threadId: input.threadId,
        worktreePath: thread.worktreePath,
        guest: (thread.worktreeOrigin ?? null) !== null,
        workspaceRoot: project?.workspaceRoot,
        cwd,
      });

      return {
        kind: "ready" as const,
        context: {
          threadId: input.threadId,
          turnCount: input.turnCount,
          currentTurnCount,
          cwd,
          hasProviderSession: sessionCwd !== undefined,
          mode: isolated ? ("workspace" as const) : ("selective" as const),
          targetCheckpointRef: revertTargetRef,
          thread,
        },
      };
    },
  );

  // Detects attributed paths that also changed outside the thread's turn
  // windows (between one turn's completion snapshot and the next turn's
  // pre-turn snapshot). Such interleaved edits cannot be reverted at the
  // range level; they are rolled back turn by turn instead.
  const collectContestedPaths = Effect.fn("collectContestedPaths")(function* (input: {
    readonly threadId: ThreadId;
    readonly checkpoints: ReadonlyArray<RevertCheckpointContext>;
    readonly cwd: string;
    readonly targetTurnCount: number;
    /** What the revert restores from: where the first turn's gap starts. */
    readonly targetCheckpointRef: CheckpointRef;
    readonly currentTurnCount: number;
  }) {
    const contested = new Set<string>();
    if (input.currentTurnCount - input.targetTurnCount > MAX_CONTESTED_GAP_SCANS) {
      yield* Effect.logWarning("selective revert skipped the inter-turn gap scan", {
        threadId: input.threadId,
        targetTurnCount: input.targetTurnCount,
        currentTurnCount: input.currentTurnCount,
      });
      return contested;
    }

    const turnCounts: number[] = [];
    for (
      let turnCount = input.targetTurnCount + 1;
      turnCount <= input.currentTurnCount;
      turnCount += 1
    ) {
      turnCounts.push(turnCount);
    }

    const perTurnPaths = yield* Effect.forEach(
      turnCounts,
      (turnCount) =>
        Effect.gen(function* () {
          const checkpoint = input.checkpoints.find(
            (entry) => entry.checkpointTurnCount === turnCount,
          );
          const previousCheckpointRef =
            turnCount === input.targetTurnCount + 1
              ? input.targetCheckpointRef
              : (input.checkpoints.find((entry) => entry.checkpointTurnCount === turnCount - 1)
                  ?.checkpointRef ?? checkpointRefForThreadTurn(input.threadId, turnCount - 1));
          const [turnIdCommit, turnCountCommit, previousCommit] = yield* Effect.all(
            [
              checkpoint
                ? checkpointStore.resolveCheckpointCommit({
                    cwd: input.cwd,
                    checkpointRef: checkpointPreTurnRefForThreadTurn(
                      input.threadId,
                      checkpoint.turnId,
                    ),
                  })
                : Effect.succeed(null),
              checkpointStore.resolveCheckpointCommit({
                cwd: input.cwd,
                checkpointRef: checkpointPreTurnRefForThreadTurnCount(input.threadId, turnCount),
              }),
              checkpointStore.resolveCheckpointCommit({
                cwd: input.cwd,
                checkpointRef: previousCheckpointRef,
                fallbackToHead: turnCount - 1 === 0,
              }),
            ],
            { concurrency: "unbounded" },
          );
          const preTurnCommit = turnIdCommit ?? turnCountCommit;
          if (!preTurnCommit || !previousCommit || previousCommit === preTurnCommit) {
            return [] as ReadonlyArray<string>;
          }

          const gapEntries = yield* checkpointStore.diffCheckpointEntries({
            cwd: input.cwd,
            fromCommit: previousCommit,
            toCommit: preTurnCommit,
          });
          return gapEntries.map((entry) => normalizeCheckpointFilePath(entry.path));
        }),
      { concurrency: 8 },
    );

    for (const paths of perTurnPaths) {
      for (const filePath of paths) {
        contested.add(filePath);
      }
    }

    return contested;
  });

  // Shared selective core for both dry-run planning and execution. Hunk and
  // turn-level candidates are verified with real merges either way; `apply`
  // only controls whether results are written to the worktree.
  const executeSelectiveRevert = Effect.fn("executeSelectiveRevert")(function* (
    context: CheckpointRevertContext,
    options: { readonly apply: boolean },
  ) {
    const thread = context.thread;
    const targetCommit = yield* checkpointStore.resolveCheckpointCommit({
      cwd: context.cwd,
      checkpointRef: context.targetCheckpointRef,
      fallbackToHead: context.turnCount === 0,
    });
    if (!targetCommit) {
      return null;
    }

    const currentCheckpointRef =
      thread.checkpoints.find(
        (checkpoint) => checkpoint.checkpointTurnCount === context.currentTurnCount,
      )?.checkpointRef ?? checkpointRefForThreadTurn(context.threadId, context.currentTurnCount);
    const currentCommit = yield* checkpointStore.resolveCheckpointCommit({
      cwd: context.cwd,
      checkpointRef: currentCheckpointRef,
    });
    if (!currentCommit) {
      // Without the thread's last snapshot nothing can be attributed safely;
      // roll back the conversation but leave the filesystem untouched.
      yield* Effect.logWarning("selective revert skipped file restore: latest snapshot missing", {
        threadId: context.threadId,
        currentTurnCount: context.currentTurnCount,
        cwd: context.cwd,
      });
      return emptySelectiveOutcome("missing-latest-checkpoint");
    }
    if (currentCommit === targetCommit) {
      return emptySelectiveOutcome();
    }

    const entries = yield* checkpointStore.diffCheckpointEntries({
      cwd: context.cwd,
      fromCommit: targetCommit,
      toCommit: currentCommit,
    });
    if (entries.length === 0) {
      return emptySelectiveOutcome();
    }

    const attributedPaths = attributedPathsForTurnRange({
      checkpoints: thread.checkpoints,
      afterTurnCount: context.turnCount,
      throughTurnCount: context.currentTurnCount,
    });
    const contestedPaths = yield* collectContestedPaths({
      threadId: context.threadId,
      checkpoints: thread.checkpoints,
      cwd: context.cwd,
      targetTurnCount: context.turnCount,
      targetCheckpointRef: context.targetCheckpointRef,
      currentTurnCount: context.currentTurnCount,
    });

    const undone = thread.checkpoints.filter(
      ({ checkpointTurnCount }) =>
        checkpointTurnCount > context.turnCount && checkpointTurnCount <= context.currentTurnCount,
    );
    const attribution = {
      attributedPaths,
      renamedAwayPaths: new Set(
        undone
          .flatMap(({ files }) => files.map((file) => file.previousPath))
          .filter((path) => path !== undefined)
          .map(normalizeCheckpointFilePath),
      ),
    };
    const renamedFrom = renamesInUndoneTurns({
      entries,
      contestedPaths,
      likely: entries.some((entry) => entry.toOid === null)
        ? yield* checkpointStore.listCheckpointRenames({
            cwd: context.cwd,
            fromCommit: targetCommit,
            toCommit: currentCommit,
          })
        : [],
      undone,
    });

    const candidatePaths = entries
      .filter((entry) => isAttributedEntry(attribution, entry))
      .map((entry) => entry.path);
    const worktreeStates = new Map<string, WorktreePathState>();
    if (candidatePaths.length > 0) {
      const states = yield* checkpointStore.hashWorktreePaths({
        cwd: context.cwd,
        paths: candidatePaths,
      });
      for (const state of states) {
        worktreeStates.set(state.path, state);
      }
    }

    const plan = buildSelectiveRevertPlan({
      entries,
      ...attribution,
      contestedPaths,
      worktreeStates,
      renamedFrom,
    });

    const revertedPaths: string[] = [...plan.restorePaths, ...plan.deletePaths];
    if (options.apply && (plan.restorePaths.length > 0 || plan.deletePaths.length > 0)) {
      yield* checkpointStore.restoreCheckpointPaths({
        cwd: context.cwd,
        checkpointCommit: targetCommit,
        restorePaths: plan.restorePaths,
        deletePaths: plan.deletePaths,
      });
    }

    // Files another actor edited after the thread's last checkpoint: undo
    // just the thread's hunks when they apply cleanly against the current
    // content; overlapping edits stay conflicts.
    const conflicts: SelectiveRevertConflict[] = [...plan.conflicts];
    let hunkRevertedFileCount = 0;
    for (const candidatePath of plan.hunkCandidatePaths) {
      const applied = yield* checkpointStore.restoreCheckpointFileEdits({
        cwd: context.cwd,
        path: candidatePath,
        steps: [{ fromCommit: currentCommit, toCommit: targetCommit }],
        dryRun: !options.apply,
      });
      if (applied) {
        hunkRevertedFileCount += 1;
        revertedPaths.push(candidatePath);
      } else {
        conflicts.push({ path: candidatePath, reason: "changed-after-thread" });
      }
    }

    // Files also edited between the thread's turns: a single range-level
    // inverse would destroy the interleaved foreign work, so roll the
    // thread's own turns back one at a time instead. Any turn window that
    // cannot be resolved or merged cleanly leaves the file untouched.
    let interleavedRevertedFileCount = 0;
    const commitByRef = new Map<CheckpointRef, string | null>();
    const resolveCommitCached = (checkpointRef: CheckpointRef) =>
      commitByRef.has(checkpointRef)
        ? Effect.succeed(commitByRef.get(checkpointRef) ?? null)
        : checkpointStore.resolveCheckpointCommit({ cwd: context.cwd, checkpointRef }).pipe(
            Effect.map((commit) => {
              commitByRef.set(checkpointRef, commit);
              return commit;
            }),
          );
    for (const candidatePath of plan.contestedCandidatePaths) {
      const normalizedPath = normalizeCheckpointFilePath(candidatePath);
      const touchingCheckpoints = thread.checkpoints
        .filter(
          (checkpoint) =>
            checkpoint.checkpointTurnCount > context.turnCount &&
            checkpoint.checkpointTurnCount <= context.currentTurnCount &&
            checkpoint.files.some(
              (file) => normalizeCheckpointFilePath(file.path) === normalizedPath,
            ),
        )
        .toSorted((left, right) => right.checkpointTurnCount - left.checkpointTurnCount);

      let steps: Array<{ fromCommit: string; toCommit: string }> | null =
        touchingCheckpoints.length > 0 ? [] : null;
      for (const checkpoint of touchingCheckpoints) {
        if (steps === null) {
          break;
        }
        const postCommit = yield* resolveCommitCached(checkpoint.checkpointRef);
        const preCommit =
          (yield* resolveCommitCached(
            checkpointPreTurnRefForThreadTurn(context.threadId, checkpoint.turnId),
          )) ??
          (yield* resolveCommitCached(
            checkpointPreTurnRefForThreadTurnCount(
              context.threadId,
              checkpoint.checkpointTurnCount,
            ),
          ));
        if (!postCommit || !preCommit) {
          steps = null;
          break;
        }
        if (postCommit !== preCommit) {
          steps.push({ fromCommit: postCommit, toCommit: preCommit });
        }
      }

      const applied =
        steps !== null && steps.length > 0
          ? yield* checkpointStore.restoreCheckpointFileEdits({
              cwd: context.cwd,
              path: candidatePath,
              steps,
              dryRun: !options.apply,
            })
          : false;
      if (applied) {
        interleavedRevertedFileCount += 1;
        revertedPaths.push(candidatePath);
      } else {
        conflicts.push({ path: candidatePath, reason: "interleaved" });
      }
    }

    const outcome: SelectiveRevertOutcome = {
      mode: "selective",
      revertedPaths,
      revertedFileCount: revertedPaths.length,
      hunkRevertedFileCount,
      interleavedRevertedFileCount,
      conflicts,
      unattributedPathCount: plan.unattributedPaths.length,
      noopPathCount: plan.noopPaths.length,
    };

    if (options.apply) {
      yield* Effect.logInfo("selective revert applied", {
        threadId: context.threadId,
        targetTurnCount: context.turnCount,
        currentTurnCount: context.currentTurnCount,
        cwd: context.cwd,
        revertedFileCount: outcome.revertedFileCount,
        hunkRevertedFileCount,
        interleavedRevertedFileCount,
        conflicts: conflicts.slice(0, 10),
        unattributedPathCount: outcome.unattributedPathCount,
        noopPathCount: outcome.noopPathCount,
      });
    }

    return outcome;
  });

  const planRevert: CheckpointRevertShape["planRevert"] = Effect.fn("planRevert")(
    function* (context) {
      const targetCommit = yield* checkpointStore.resolveCheckpointCommit({
        cwd: context.cwd,
        checkpointRef: context.targetCheckpointRef,
        fallbackToHead: context.turnCount === 0,
      });
      if (!targetCommit) {
        return null;
      }
      if (context.mode === "workspace") {
        return { mode: "workspace" as const };
      }
      return yield* executeSelectiveRevert(context, { apply: false });
    },
  );

  const applyRevert: CheckpointRevertShape["applyRevert"] = Effect.fn("applyRevert")(
    function* (context) {
      if (context.mode === "workspace") {
        const restored = yield* checkpointStore.restoreCheckpoint({
          cwd: context.cwd,
          checkpointRef: context.targetCheckpointRef,
          fallbackToHead: context.turnCount === 0,
        });
        return restored ? { mode: "workspace" as const } : null;
      }
      return yield* executeSelectiveRevert(context, { apply: true });
    },
  );

  const undoTurnPaths: CheckpointRevertShape["undoTurnPaths"] = Effect.fn("undoTurnPaths")(
    function* ({ threadId, edits }) {
      const noSnapshot = "The snapshot from before that turn is missing.";
      const restores: Array<RestoreCheckpointPathsInput> = [];
      const changedSince: string[] = [];
      const thread = yield* projectionSnapshotQuery
        .getThreadDetailById(threadId)
        .pipe(Effect.map(Option.getOrUndefined));
      for (const { turnId, paths } of edits) {
        const checkpoint = thread?.checkpoints.find((entry) => entry.turnId === turnId);
        if (!checkpoint) return noSnapshot;
        const turnCount = checkpoint.checkpointTurnCount;
        // Also refuses a turn that ran in another checkout.
        const resolved = yield* resolveContext({ threadId, turnCount: turnCount - 1 });
        if (resolved.kind === "unavailable") return resolved.detail;
        const { cwd } = resolved.context;

        // Only the turn's own starting snapshot will do, freshest first. The one
        // from the end of the turn before lacks what the user changed in between.
        let before: string | null = null;
        for (const checkpointRef of [
          checkpointPreTurnRefForThreadTurn(threadId, turnId),
          checkpointPreTurnRefForThreadTurnCount(threadId, turnCount),
        ]) {
          before ??= yield* checkpointStore.resolveCheckpointCommit({ cwd, checkpointRef });
        }
        const after = yield* checkpointStore.resolveCheckpointCommit({
          cwd,
          checkpointRef: checkpoint.checkpointRef,
        });
        if (before === null || after === null) return noSnapshot;

        const entries = (yield* checkpointStore.diffCheckpointEntries({
          cwd,
          fromCommit: before,
          toCommit: after,
        })).filter((entry) => paths.includes(entry.path));
        if (entries.length < new Set(paths).size) return noSnapshot;
        const states = yield* checkpointStore.hashWorktreePaths({
          cwd,
          paths: entries.map((entry) => entry.path),
        });
        // Refuses a renamed file whose old name isn't among the paths.
        const renames = yield* checkpointStore.listCheckpointRenames({
          cwd,
          fromCommit: before,
          toCommit: after,
        });
        const plan = buildSelectiveRevertPlan({
          entries,
          attributedPaths: new Set(paths.map(normalizeCheckpointFilePath)),
          contestedPaths: new Set(),
          worktreeStates: new Map(states.map((state) => [state.path, state])),
          renamedFrom: new Map(renames.map(({ path, previousPath }) => [path, previousPath])),
        });
        changedSince.push(
          ...plan.hunkCandidatePaths,
          ...plan.conflicts.map((conflict) => conflict.path),
        );
        restores.push({
          cwd,
          checkpointCommit: before,
          restorePaths: plan.restorePaths,
          deletePaths: plan.deletePaths,
        });
      }
      if (changedSince.length > 0) {
        const files = changedSince.length === 1 ? "This file" : "These files";
        return `${files} changed since that turn: ${changedSince.join(", ")}`;
      }
      yield* Effect.forEach(restores, checkpointStore.restoreCheckpointPaths, { discard: true });
      return null;
    },
  );

  const MAX_PLAN_TRANSPORT_ITEMS = 50;

  const getRevertPlan: CheckpointRevertShape["getRevertPlan"] = Effect.fn("getRevertPlan")(
    function* (input) {
      const contextResult = yield* resolveContext({
        threadId: input.threadId,
        turnCount: input.turnCount,
      });
      if (contextResult.kind === "unavailable") {
        return yield* new CheckpointUnavailableError({
          threadId: input.threadId,
          turnCount: input.turnCount,
          detail: contextResult.detail,
        });
      }
      const context = contextResult.context;

      const outcome = yield* planRevert(context);
      if (outcome === null) {
        return yield* new CheckpointUnavailableError({
          threadId: input.threadId,
          turnCount: input.turnCount,
          detail: `Filesystem checkpoint is unavailable for turn ${input.turnCount}.`,
        });
      }

      const base = {
        threadId: context.threadId,
        turnCount: context.turnCount,
        currentTurnCount: context.currentTurnCount,
        hasProviderSession: context.hasProviderSession,
      };
      if (outcome.mode === "workspace") {
        return {
          ...base,
          mode: "workspace" as const,
          revertPaths: [],
          revertFileCount: 0,
          conflicts: [],
          conflictCount: 0,
          unattributedPathCount: 0,
        };
      }
      return {
        ...base,
        mode: "selective" as const,
        revertPaths: outcome.revertedPaths.slice(0, MAX_PLAN_TRANSPORT_ITEMS),
        revertFileCount: outcome.revertedFileCount,
        conflicts: outcome.conflicts.slice(0, MAX_PLAN_TRANSPORT_ITEMS),
        conflictCount: outcome.conflicts.length,
        unattributedPathCount: outcome.unattributedPathCount,
      };
    },
  );

  return {
    resolveContext,
    planRevert,
    applyRevert,
    undoTurnPaths,
    getRevertPlan,
  } satisfies CheckpointRevertShape;
});

export const CheckpointRevertLive = Layer.effect(CheckpointRevert, make);
