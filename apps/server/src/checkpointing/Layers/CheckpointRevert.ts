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
import { isWorkspacePathAtOrInside } from "@threadlines/shared/worktreeUsage";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { CheckpointUnavailableError } from "../Errors.ts";
import { isGitRepository } from "../../git/Utils.ts";
import { checkpointHandover, HandoverCaptureWait } from "../../orchestration/checkpointHandover.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ProviderService } from "../../provider/Services/ProviderService.ts";
import {
  attributedPathsForTurnRange,
  buildSelectiveRevertPlan,
  groupRenamedPaths,
  isAttributedEntry,
  normalizeCheckpointFilePath,
  pathsReportedEdited,
  renamesInUndoneTurns,
  type SelectiveRevertConflict,
  type TurnFileEdit,
  versionBeforeTurns,
} from "../SelectiveRevert.ts";
import {
  CheckpointRevert,
  type CheckpointRevertContext,
  type CheckpointRevertShape,
  type SelectiveRevertOutcome,
} from "../Services/CheckpointRevert.ts";
import { CheckpointStore } from "../Services/CheckpointStore.ts";
import type {
  CheckpointEntry,
  RestoreCheckpointFileEditsInput,
  RestoreCheckpointPathsInput,
  WorktreePathState,
} from "../Services/CheckpointStore.ts";
import { safeRealPath } from "../../vcs/worktreeOwnership.ts";
import type { VcsUnstageRevertedPathsInput } from "../../vcs/VcsDriver.ts";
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

const namesOf = ({ path, previousPath }: RevertCheckpointContext["files"][number]) =>
  previousPath ? [previousPath, path] : [path];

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

/**
 * Keeps the plan to these files. One that has anything else staged above or below its
 * name, even as deleted, stays as it is: Git would change that too.
 */
function planFor(
  plan: SelectiveRevertOutcome,
  files: SelectiveRevertOutcome["files"],
): SelectiveRevertOutcome {
  const chosen = new Set(files.flat());
  const others = plan.staged.filter((path) => !chosen.has(path));
  const isCrowded = (names: ReadonlyArray<string>) =>
    names.some((name) =>
      others.some((other) => other.startsWith(`${name}/`) || name.startsWith(`${other}/`)),
    );
  const left = files.filter(isCrowded);
  if (left.length === 0) return { ...plan, files };
  const reason = "changed-after-thread" as const;
  const conflicts = [...plan.conflicts, ...left.flat().map((path) => ({ path, reason }))];
  // One that stays can be in the way of another.
  return planFor(
    { ...plan, conflicts },
    files.filter((names) => !left.includes(names)),
  );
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
    files: [],
    staged: [],
    latestCheckpoint: null,
    ...(skippedReason !== undefined ? { skippedReason } : {}),
  };
}

const make = Effect.gen(function* () {
  const checkpointStore = yield* CheckpointStore;
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
  const providerService = yield* ProviderService;

  // A thread may take the whole-checkout restore path only when it is the sole
  // owner of its checkout: a dedicated worktree that contains no project
  // folder and is not shared with any other thread or provider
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
    if (isWorkspacePathAtOrInside(input.workspaceRoot, input.cwd)) {
      return false;
    }

    const shellSnapshot = yield* projectionSnapshotQuery.getShellSnapshot({
      includeRepositoryIdentities: false,
    });
    // Local chats in another project have no worktreePath and may have no
    // live session. Restoring the whole checkout would also clear their folder.
    if (
      shellSnapshot.projects.some((project) =>
        isWorkspacePathAtOrInside(project.workspaceRoot, input.cwd),
      )
    ) {
      return false;
    }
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
    if (sharedWithSession) {
      return false;
    }

    // A project and the worktree can reach the same folder through different
    // links. Check where they point before allowing a whole-checkout restore.
    const roots = new Set(shellSnapshot.projects.map((project) => project.workspaceRoot));
    if (input.workspaceRoot) roots.add(input.workspaceRoot);
    const [checkout, projects] = yield* Effect.promise(() =>
      Promise.all([safeRealPath(input.cwd), Promise.all([...roots].map(safeRealPath))]),
    );
    return !projects.some((root) => isWorkspacePathAtOrInside(root, checkout));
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

  /** Finds the snapshots from right before and after a turn, once for each; null when one is gone. */
  const snapshotsAroundTurns = ({ cwd, threadId }: CheckpointRevertContext) => {
    const known = new Map<string, { readonly before: string; readonly after: string } | null>();
    const commitOf = (checkpointRef: CheckpointRef) =>
      checkpointStore.resolveCheckpointCommit({ cwd, checkpointRef });
    return Effect.fn("snapshotsAroundTurn")(function* ({
      checkpointRef,
      checkpointTurnCount,
      turnId,
    }: RevertCheckpointContext) {
      const found = known.get(turnId);
      if (found !== undefined) return found;
      const after = yield* commitOf(checkpointRef);
      const before =
        (yield* commitOf(checkpointPreTurnRefForThreadTurn(threadId, turnId))) ??
        (yield* commitOf(checkpointPreTurnRefForThreadTurnCount(threadId, checkpointTurnCount)));
      const snapshots = after && before ? { before, after } : null;
      known.set(turnId, snapshots);
      return snapshots;
    });
  };

  /** What each undone turn did to the files that someone else changed between those turns. */
  const editsBetweenChanges = Effect.fn("editsBetweenChanges")(function* (input: {
    readonly cwd: string;
    readonly undone: ReadonlyArray<RevertCheckpointContext>;
    readonly contestedPaths: ReadonlySet<string>;
    /** The thread's last snapshot. */
    readonly currentCommit: string;
    readonly snapshotsAroundTurn: ReturnType<typeof snapshotsAroundTurns>;
  }) {
    const { cwd, currentCommit } = input;
    const turns: Array<{
      readonly paths: ReadonlySet<string>;
      readonly edits: ReadonlyMap<string, TurnFileEdit> | null;
    }> = [];
    for (const checkpoint of input.undone.toSorted(
      (left, right) => right.checkpointTurnCount - left.checkpointTurnCount,
    )) {
      const paths = new Set(
        checkpoint.files
          .flatMap(({ path, previousPath }) => (previousPath ? [path, previousPath] : [path]))
          .map(normalizeCheckpointFilePath)
          .filter((path) => input.contestedPaths.has(path)),
      );
      if (paths.size === 0) continue;
      const snapshots = yield* input.snapshotsAroundTurn(checkpoint);
      const entries = snapshots
        ? yield* checkpointStore.diffCheckpointEntries({
            cwd,
            fromCommit: snapshots.before,
            toCommit: snapshots.after,
          })
        : [];
      turns.push({
        paths,
        edits:
          snapshots &&
          new Map(
            entries
              .filter((entry) => paths.has(normalizeCheckpointFilePath(entry.path)))
              .map((entry) => [entry.path, { entry, ...snapshots }]),
          ),
      });
    }

    const changedAfter = new Map<string, ReadonlySet<string>>();
    return {
      paths: [...new Set(turns.flatMap(({ edits }) => [...(edits?.keys() ?? [])]))],
      /** Newest first, with null for a turn whose snapshots are gone. */
      editsOf: (path: string) =>
        turns.flatMap((turn) => {
          if (!turn.paths.has(normalizeCheckpointFilePath(path))) return [];
          const edit = turn.edits === null ? null : turn.edits.get(path);
          return edit === undefined ? [] : [edit];
        }),
      /** Whether the thread's last snapshot no longer has the path as its last turn left it. */
      changedSince: Effect.fn("changedSince")(function* (path: string) {
        const after = turns.find(({ edits }) => edits?.has(path))?.edits?.get(path)?.after;
        if (after === undefined || after === currentCommit) return false;
        let changed = changedAfter.get(after);
        if (changed === undefined) {
          const entries = yield* checkpointStore.diffCheckpointEntries({
            cwd,
            fromCommit: after,
            toCommit: currentCommit,
          });
          changed = new Set(entries.map((entry) => entry.path));
          changedAfter.set(after, changed);
        }
        return changed.has(path);
      }),
      /** Files that a turn renamed only between upper and lower case, by their lower-case name. */
      respelled: new Set(
        turns.flatMap(({ edits }) => {
          const all = [...(edits?.values() ?? [])].map(({ entry }) => entry);
          const removed = new Set(
            all
              .filter(({ toOid }) => toOid === null)
              .map(({ path }) => normalizeCheckpointFilePath(path)),
          );
          return all
            .filter(({ fromOid }) => fromOid === null)
            .map(({ path }) => normalizeCheckpointFilePath(path))
            .filter((name) => removed.has(name));
        }),
      ),
    };
  });

  /**
   * Puts back files that someone else changed between the undone turns, and that
   * a turn then deleted or set back to what they were. Only the snapshot from
   * before that turn has the change. The two ends of the range don't, and when
   * the file is the same in both, nothing else here would notice it.
   *
   * What earlier undone turns did to the file is taken out too. If that can't be
   * told apart from the other change, the file still comes back, and is in
   * `keptEdits`: this Undo removes the last snapshot that has it.
   *
   * `madeByTurns` are files that weren't there before the turns that made them,
   * though someone else had changed something under that name. `waiting` are files
   * whose place is taken, and may be free once the rest is undone: call this again
   * for them then, with `back`. `blocked` are those it still can't put back.
   */
  const bringBackChangedBetweenTurns = Effect.fn("bringBackChangedBetweenTurns")(function* (input: {
    readonly cwd: string;
    readonly paths: ReadonlyArray<string>;
    readonly changes: Effect.Success<ReturnType<typeof editsBetweenChanges>>;
    readonly entries: ReadonlyArray<CheckpointEntry>;
    readonly renamedFrom: ReadonlyMap<string, string>;
    /** Everything this Undo has put back, once it is known. */
    readonly back?: ReadonlySet<string>;
    /** Files this Undo has removed by then. On a dry run they are still there. */
    readonly removed?: ReadonlyArray<string>;
    readonly apply: boolean;
  }) {
    const { cwd, changes, renamedFrom, back } = input;
    const broughtBack = new Set<string>();
    const keptEdits = new Set<string>();
    const madeByTurns = new Set<string>();
    const waiting: string[] = [];
    const blocked = new Set<string>();

    const inRange = new Map(input.entries.map((entry) => [entry.path, entry]));
    const look = (paths: ReadonlyArray<string>) =>
      paths.length === 0 ? Effect.succeed([]) : checkpointStore.hashWorktreePaths({ cwd, paths });

    const found = new Map((yield* look(input.paths)).map((state) => [state.path, state]));
    const stepsOf = new Map<string, RestoreCheckpointFileEditsInput["steps"]>();
    const byCommit = new Map<string, string[]>();
    for (const [path, state] of found) {
      const { oid } = state;
      const inRemovedPlace = input.removed?.some((file) => path.startsWith(`${file}/`));
      const kind = state.kind === "other" && inRemovedPlace ? "missing" : state.kind;
      const edits = changes.editsOf(path);
      const version = versionBeforeTurns(oid, edits);
      if (version === null || (yield* changes.changedSince(path))) {
        // Someone has since made another file in place of the one a turn deleted.
        if (
          kind === "file" &&
          edits[0]?.entry.toOid === null &&
          versionBeforeTurns(null, edits)?.oid &&
          !changes.respelled.has(normalizeCheckpointFilePath(path))
        ) {
          blocked.add(path);
        }
        continue;
      }
      if (version.oid === null) {
        if (kind !== "other") madeByTurns.add(path);
        continue;
      }
      // A file that differs between the ends of the range and that no turn deleted
      // is undone in place, around the other changes to it.
      const entry = inRange.get(path);
      if (
        entry !== undefined &&
        (entry.hasUnsupportedMode || !edits.some((edit) => edit?.entry.toOid === null))
      ) {
        continue;
      }
      // What is there now can be the only copy of a file that a turn renamed.
      const oldName = kind === "file" ? renamedFrom.get(path) : undefined;
      if (back === undefined && (kind === "other" || oldName !== undefined)) {
        waiting.push(path);
        continue;
      }
      if (kind === "other") {
        blocked.add(path);
        continue;
      }
      if (oldName !== undefined && !back?.has(oldName)) {
        blocked.add(path);
        continue;
      }

      const earlierEdits = version.earlierEdits.filter(
        (edit) => edit === null || edit.entry.fromOid !== edit.entry.toOid,
      );
      const steps = earlierEdits.flatMap((edit) =>
        edit !== null && edit.entry.fromOid !== null && edit.entry.toOid !== null
          ? [{ fromCommit: edit.after, toCommit: edit.before }]
          : [],
      );
      const undoesAll =
        steps.length === earlierEdits.length &&
        (steps.length === 0 ||
          (yield* checkpointStore.restoreCheckpointFileEdits({
            cwd,
            path,
            steps,
            startFrom: version.commit,
            dryRun: true,
          })));
      if (!undoesAll) {
        // It can stay under its new name, if the other change is still in there.
        const newNames = [...renamedFrom].filter(([, from]) => from === path).map(([to]) => to);
        if ((yield* look(newNames)).some((state) => state.oid === version.oid)) continue;
      }
      const fromCommit = byCommit.get(version.commit);
      if (fromCommit) fromCommit.push(path);
      else byCommit.set(version.commit, [path]);
      if (!undoesAll) keptEdits.add(path);
      else if (steps.length > 0) stepsOf.set(path, steps);
    }

    for (const [checkpointCommit, versionPaths] of byCommit) {
      let restorePaths = versionPaths;
      if (input.apply) {
        // Files put back from another snapshot can be in the way of these.
        restorePaths = (yield* look(versionPaths))
          .filter(({ path, kind, oid }) => {
            const before = found.get(path);
            return kind === before?.kind && oid === before.oid;
          })
          .map(({ path }) => path);
        const free = new Set(restorePaths);
        for (const path of versionPaths) {
          if (!free.has(path)) blocked.add(path);
        }
        yield* checkpointStore.restoreCheckpointPaths({
          cwd,
          checkpointCommit,
          restorePaths,
          deletePaths: [],
        });
      }
      for (const path of restorePaths) {
        broughtBack.add(path);
        const steps = stepsOf.get(path);
        if (
          input.apply &&
          steps !== undefined &&
          !(yield* checkpointStore.restoreCheckpointFileEdits({ cwd, path, steps }))
        ) {
          keptEdits.add(path);
        }
      }
    }
    return { broughtBack, keptEdits, madeByTurns, waiting, blocked };
  });

  /**
   * The files of a preview that start checked: the ones the agent reported editing in
   * every undone turn that changed them. Otherwise a command or the user may have; the
   * snapshots can't tell those apart.
   */
  const reportedByAgent = Effect.fn("reportedByAgent")(function* (
    context: CheckpointRevertContext,
    choices: ReadonlyArray<ReadonlyArray<string>>,
  ) {
    const { cwd, threadId, thread, turnCount } = context;
    const roots = [cwd, yield* Effect.promise(() => safeRealPath(cwd))];
    const commitOf = (checkpointRef: CheckpointRef) =>
      checkpointStore.resolveCheckpointCommit({ cwd, checkpointRef });
    const snapshotsAroundTurn = snapshotsAroundTurns(context);
    const reported = new Map<string, boolean>();
    for (const checkpoint of thread.checkpoints) {
      const { turnId, checkpointTurnCount } = checkpoint;
      if (checkpointTurnCount <= turnCount) continue;
      // By its snapshots, because the turn's own file list leaves out what changed
      // while another chat worked in the same folder.
      const snapshots = yield* snapshotsAroundTurn(checkpoint);
      const after = snapshots?.after ?? (yield* commitOf(checkpoint.checkpointRef));
      // Without its own starting snapshot, what came between the turns counts too.
      const before =
        snapshots?.before ??
        (yield* commitOf(
          thread.checkpoints.find((entry) => entry.checkpointTurnCount === checkpointTurnCount - 1)
            ?.checkpointRef ?? checkpointRefForThreadTurn(threadId, checkpointTurnCount - 1),
        ));
      if (!before || !after) return [];
      const changed = yield* checkpointStore.diffCheckpointEntries({
        cwd,
        fromCommit: before,
        toCommit: after,
      });
      const edited = pathsReportedEdited(
        yield* projectionSnapshotQuery.getTurnActivities({ threadId, turnId }, { offThread: true }),
        roots,
      );
      for (const { path: name } of changed) {
        reported.set(name, edited.has(name) && reported.get(name) !== false);
      }
    }
    return choices.filter((names) => names.every((name) => reported.get(name) === true)).flat();
  });

  // Shared selective core for both dry-run planning and execution. Hunk and
  // turn-level candidates are verified with real merges either way; `apply`
  // only controls whether results are written to the worktree.
  const executeSelectiveRevert = Effect.fn("executeSelectiveRevert")(function* (
    context: CheckpointRevertContext,
    /** The plan with the only files it may touch. Without it, this is a dry run. */
    confirmed?: SelectiveRevertOutcome,
  ) {
    const apply = confirmed !== undefined;
    const selected = confirmed && new Set(confirmed.files.flat());
    const isSelected = (path: string) => selected?.has(path) !== false;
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
    const entries = yield* checkpointStore.diffCheckpointEntries({
      cwd: context.cwd,
      fromCommit: targetCommit,
      toCommit: currentCommit,
    });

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
    const snapshotsAroundTurn = snapshotsAroundTurns(context);
    const changes = yield* editsBetweenChanges({
      cwd: context.cwd,
      undone,
      contestedPaths,
      currentCommit,
      snapshotsAroundTurn,
    });
    const inRange = new Set(entries.map((entry) => entry.path));
    const renamedFrom = renamesInUndoneTurns({
      // A rename onto a name that had the same file to begin with isn't in the range.
      entries: [
        ...entries,
        ...changes.paths.filter((path) => !inRange.has(path)).map((path) => ({ path })),
      ],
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

    const unstage = ({
      revertedPaths,
      conflicts,
    }: Pick<SelectiveRevertOutcome, "revertedPaths" | "conflicts">) => {
      const left = new Set(conflicts.map(({ path }) => path));
      const reverted = new Set(revertedPaths.filter(isSelected));
      return checkpointStore.unstageRevertedPaths({
        cwd: context.cwd,
        before: targetCommit,
        // By turn, because the range diff misses a file one turn created and a later
        // one removed, and a turn's snapshot also has files that turn never changed.
        turns: undone.map(({ checkpointRef, files }) => ({
          revision: checkpointRef,
          paths: files.flatMap(namesOf).filter((path) => !left.has(path) && isSelected(path)),
        })),
        created: undone.flatMap(({ files }) =>
          files
            .filter(({ kind, previousPath }) => kind === "add" || previousPath)
            .map(({ path }) => path)
            // A file that was already gone may still have the user's draft staged.
            .filter((path) => reverted.has(path)),
        ),
        dryRun: !apply,
      });
    };
    // First, because Git changes all of these entries or, when it can't, none.
    const unstagedFirst = confirmed && (yield* unstage(confirmed));

    const bringBack = {
      cwd: context.cwd,
      changes,
      entries,
      renamedFrom,
      apply,
    };
    const first = yield* bringBackChangedBetweenTurns({
      ...bringBack,
      paths: changes.paths.filter(isSelected),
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
      broughtBack: first.broughtBack,
      selectedPaths: selected,
    });

    const revertedPaths: string[] = [...plan.restorePaths, ...plan.deletePaths];
    if (apply && (plan.restorePaths.length > 0 || plan.deletePaths.length > 0)) {
      yield* checkpointStore.restoreCheckpointPaths({
        cwd: context.cwd,
        checkpointCommit: targetCommit,
        restorePaths: plan.restorePaths,
        deletePaths: plan.deletePaths,
      });
    }

    const second = yield* bringBackChangedBetweenTurns({
      ...bringBack,
      paths: first.waiting,
      back: new Set([...plan.restorePaths, ...first.broughtBack]),
      ...(apply ? {} : { removed: plan.deletePaths }),
    });
    const broughtBack = new Set([...first.broughtBack, ...second.broughtBack]);
    const keptEdits = new Set([...first.keptEdits, ...second.keptEdits]);

    // Files another actor edited after the thread's last checkpoint: undo
    // just the thread's hunks when they apply cleanly against the current
    // content; overlapping edits stay conflicts.
    const conflicts: SelectiveRevertConflict[] = plan.conflicts.filter(
      ({ path }) => !broughtBack.has(path),
    );
    let hunkRevertedFileCount = 0;
    for (const candidatePath of plan.hunkCandidatePaths) {
      const applied = yield* checkpointStore.restoreCheckpointFileEdits({
        cwd: context.cwd,
        path: candidatePath,
        steps: [{ fromCommit: currentCommit, toCommit: targetCommit }],
        dryRun: !apply,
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
    for (const path of [...first.blocked, ...second.blocked]) {
      conflicts.push({ path, reason: "changed-after-thread" });
    }
    for (const path of broughtBack) {
      if (keptEdits.has(path)) {
        conflicts.push({ path, reason: "interleaved" });
      } else {
        interleavedRevertedFileCount += 1;
        revertedPaths.push(path);
      }
    }
    for (const candidatePath of plan.contestedCandidatePaths) {
      if (broughtBack.has(candidatePath)) {
        continue;
      }
      // Rolling back the turn that made a file takes all it had then out of it. That
      // can be the user's file, under a name that turn only changed the case of.
      const normalizedPath = normalizeCheckpointFilePath(candidatePath);
      if (first.madeByTurns.has(candidatePath) || changes.respelled.has(normalizedPath)) {
        conflicts.push({ path: candidatePath, reason: "interleaved" });
        continue;
      }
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
        const snapshots = yield* snapshotsAroundTurn(checkpoint);
        if (snapshots === null) {
          steps = null;
          break;
        }
        if (snapshots.after !== snapshots.before) {
          steps.push({ fromCommit: snapshots.after, toCommit: snapshots.before });
        }
      }

      const applied =
        steps !== null && steps.length > 0
          ? yield* checkpointStore.restoreCheckpointFileEdits({
              cwd: context.cwd,
              path: candidatePath,
              steps,
              dryRun: !apply,
            })
          : false;
      if (applied) {
        interleavedRevertedFileCount += 1;
        revertedPaths.push(candidatePath);
      } else {
        conflicts.push({ path: candidatePath, reason: "interleaved" });
      }
    }

    const { unstaged, staged } = unstagedFirst ?? (yield* unstage({ revertedPaths, conflicts }));
    conflicts.push(...(confirmed?.conflicts ?? []));
    // A path can turn up both in the plan and among the files brought back.
    const left = new Map(conflicts.map((conflict) => [conflict.path, conflict]));
    const changed = [...new Set([...revertedPaths, ...unstaged])].filter((path) => !left.has(path));
    const outcome: SelectiveRevertOutcome = {
      mode: "selective",
      revertedPaths: changed,
      revertedFileCount: changed.length,
      hunkRevertedFileCount,
      interleavedRevertedFileCount,
      conflicts: [...left.values()],
      unattributedPathCount: plan.unattributedPaths.length,
      noopPathCount: plan.noopPaths.length,
      files: [],
      staged,
      latestCheckpoint: currentCommit,
    };

    if (apply) {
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

    const renames = [
      ...undone.flatMap(({ files }) => files.map(namesOf)),
      ...[...plan.renamedFrom].map((names) => names.toReversed()),
    ];
    const paths = [...new Set([...changed, ...broughtBack])].toSorted();
    return apply ? outcome : planFor(outcome, groupRenamedPaths(paths, renames));
  });

  const planRevert: CheckpointRevertShape["planRevert"] = Effect.fn("planRevert")(
    function* (context) {
      if (context.mode === "selective") {
        return yield* executeSelectiveRevert(context);
      }
      const targetCommit = yield* checkpointStore.resolveCheckpointCommit({
        cwd: context.cwd,
        checkpointRef: context.targetCheckpointRef,
        fallbackToHead: context.turnCount === 0,
      });
      return targetCommit ? { mode: "workspace" as const } : null;
    },
  );

  const confirmFiles: CheckpointRevertShape["confirmFiles"] = Effect.fn("confirmFiles")(function* (
    context,
    { files, expectedTurnId, expectedCheckpoint },
  ) {
    const plan = yield* executeSelectiveRevert(context);
    if (plan === null) {
      return { refused: `Filesystem checkpoint is unavailable for turn ${context.turnCount}.` };
    }
    const selected = new Set(files);
    const reviewed = plan.files.filter((names) => names.every((name) => selected.has(name)));
    return (context.thread.latestTurn?.turnId ?? null) === expectedTurnId &&
      plan.latestCheckpoint === expectedCheckpoint &&
      reviewed.flat().length === selected.size
      ? planFor(plan, reviewed)
      : {
          refused:
            "Nothing was reverted: this thread or its files changed after you opened the preview. Open Revert again, or update this app if it shows no checkboxes.",
        };
  });

  const applyRevert: CheckpointRevertShape["applyRevert"] = Effect.fn("applyRevert")(
    function* (context, confirmed) {
      if (context.mode === "workspace") {
        const restored = yield* checkpointStore.restoreCheckpoint({
          cwd: context.cwd,
          checkpointRef: context.targetCheckpointRef,
          fallbackToHead: context.turnCount === 0,
        });
        return restored ? { mode: "workspace" as const } : null;
      }
      return confirmed === undefined ? null : yield* executeSelectiveRevert(context, confirmed);
    },
  );

  const undoTurnPaths: CheckpointRevertShape["undoTurnPaths"] = Effect.fn("undoTurnPaths")(
    function* ({ threadId, edits }) {
      const noSnapshot = "The snapshot from before that turn is missing.";
      const restores: Array<RestoreCheckpointPathsInput> = [];
      const unstages: Array<VcsUnstageRevertedPathsInput> = [];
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
        unstages.push({
          cwd,
          before,
          turns: [{ revision: after, paths: [...plan.restorePaths, ...plan.deletePaths] }],
          created: entries.filter(({ fromOid }) => fromOid === null).map(({ path }) => path),
        });
      }
      if (changedSince.length > 0) {
        const files = changedSince.length === 1 ? "This file" : "These files";
        return `${files} changed since that turn: ${changedSince.join(", ")}`;
      }
      yield* Effect.forEach(unstages, checkpointStore.unstageRevertedPaths, { discard: true });
      yield* Effect.forEach(restores, checkpointStore.restoreCheckpointPaths, { discard: true });
      return null;
    },
  );

  const MAX_PLAN_TRANSPORT_ITEMS = 50;

  const getRevertPlan: CheckpointRevertShape["getRevertPlan"] = Effect.fn("getRevertPlan")(
    function* (input) {
      // A chat reads as idle a moment before its last turn's snapshot is taken. Until
      // then that turn's files would be missing here. One that comes later still has
      // the revert refused.
      yield* checkpointHandover.awaitDueCaptures(input.threadId, yield* HandoverCaptureWait);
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
      const { files } = outcome;
      const listed = new Set(files.flat());
      const conflicts = outcome.conflicts.filter(({ path }) => !listed.has(path));
      const revertPaths = yield* reportedByAgent(context, files);
      return {
        ...base,
        mode: "selective" as const,
        files,
        expectedTurnId: context.thread.latestTurn?.turnId ?? null,
        expectedCheckpoint: outcome.latestCheckpoint,
        revertPaths,
        revertFileCount: revertPaths.length,
        conflicts: conflicts.slice(0, MAX_PLAN_TRANSPORT_ITEMS),
        conflictCount: conflicts.length,
        unattributedPathCount: outcome.unattributedPathCount,
      };
    },
  );

  return {
    resolveContext,
    planRevert,
    confirmFiles,
    applyRevert,
    undoTurnPaths,
    getRevertPlan,
  } satisfies CheckpointRevertShape;
});

export const CheckpointRevertLive = Layer.effect(CheckpointRevert, make);
