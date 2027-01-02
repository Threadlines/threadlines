/**
 * SelectiveRevert - Pure planning logic for shared-checkout checkpoint revert.
 *
 * A thread revert in a shared checkout must only touch bytes that can be
 * attributed to that thread. This module classifies the paths that changed
 * between two of the thread's snapshots against per-turn attribution data and
 * the current worktree state, producing a plan of provably-safe restores.
 *
 * Invariant: a path is only planned for restore when its current content
 * exactly matches the thread's last captured state for that path, it is
 * attributed to the thread's reverted turn range, and it was not also changed
 * outside the thread's turn windows.
 *
 * @module SelectiveRevert
 */
import * as NodePath from "node:path";

import type { OrchestrationThreadActivity } from "@threadlines/contracts";

import type {
  CheckpointEntry,
  CheckpointRename,
  WorktreePathState,
} from "./Services/CheckpointStore.ts";

/**
 * Normalizes a checkpoint file path for attribution comparisons across
 * provider-reported and git-derived sources (separator and case differences).
 */
export function normalizeCheckpointFilePath(value: string): string {
  return value.replaceAll("\\", "/").toLowerCase();
}

export type SelectiveRevertConflictReason =
  /** Another actor changed the path after the thread's last edit to it. */
  | "changed-after-thread"
  /** Edits are woven between the thread's turns and could not be separated. */
  | "interleaved"
  /** Binary/symlink/non-file content or missing snapshots. */
  | "unsupported";

export interface SelectiveRevertConflict {
  readonly path: string;
  readonly reason: SelectiveRevertConflictReason;
}

export interface SelectiveRevertPlan {
  /** Safe to restore from the target snapshot (path exists there). */
  readonly restorePaths: ReadonlyArray<string>;
  /** Safe to delete (path does not exist in the target snapshot). */
  readonly deletePaths: ReadonlyArray<string>;
  /** Already at the target state; nothing to do. */
  readonly noopPaths: ReadonlyArray<string>;
  /**
   * Attributed files changed by another actor after the thread's last
   * checkpoint. Candidates for a hunk-level inverse patch: revertible when
   * the thread's hunks do not overlap the later edits, conflicts otherwise.
   */
  readonly hunkCandidatePaths: ReadonlyArray<string>;
  /**
   * Attributed files also edited between the thread's turns. Candidates for
   * turn-by-turn rollback: revertible when each turn's inverse merges
   * cleanly around the interleaved edits, conflicts otherwise.
   */
  readonly contestedCandidatePaths: ReadonlyArray<string>;
  /** Attributed to the thread but not safely revertible; left untouched. */
  readonly conflicts: ReadonlyArray<SelectiveRevertConflict>;
  /** Changed between the snapshots but not attributed to the thread; left untouched. */
  readonly unattributedPaths: ReadonlyArray<string>;
  /** New name to old name, renames that only changed upper and lower case included. */
  readonly renamedFrom: ReadonlyMap<string, string>;
}

export interface BuildSelectiveRevertPlanInput {
  /**
   * Path transitions diffed from the revert target snapshot ("from") to the
   * thread's latest snapshot ("to").
   */
  readonly entries: ReadonlyArray<CheckpointEntry>;
  /** Normalized paths attributed to the thread within the reverted turn range. */
  readonly attributedPaths: ReadonlySet<string>;
  /**
   * Normalized old names of the files those turns renamed. They only count where
   * the file is still gone: what goes by an old name now may be someone else's.
   */
  readonly renamedAwayPaths?: ReadonlySet<string>;
  /**
   * Normalized paths that also changed outside the thread's turn windows
   * (between-turn edits by other sessions, the user, or external tools).
   */
  readonly contestedPaths: ReadonlySet<string>;
  /** Current worktree state for attributed candidate paths, keyed by entry path. */
  readonly worktreeStates: ReadonlyMap<string, WorktreePathState>;
  /**
   * New name to old name, for files the turns may have renamed. What is under a
   * new name is only undone when the old one is back: until then it may be the
   * only place the file still exists.
   */
  readonly renamedFrom?: ReadonlyMap<string, string>;
  /** Paths put back from between the undone turns; see `versionBeforeTurns`. */
  readonly broughtBack?: ReadonlySet<string>;
  /** The only paths that may change. Without it, every path may. */
  readonly selectedPaths?: ReadonlySet<string> | undefined;
}

/** Whether the undone turns are known to have changed the entry's path. */
export function isAttributedEntry(
  input: Pick<BuildSelectiveRevertPlanInput, "attributedPaths" | "renamedAwayPaths">,
  entry: CheckpointEntry,
): boolean {
  const normalizedPath = normalizeCheckpointFilePath(entry.path);
  return (
    input.attributedPaths.has(normalizedPath) ||
    (entry.toOid === null && input.renamedAwayPaths?.has(normalizedPath) === true)
  );
}

/**
 * Tells the plan about files whose name only changed between upper and lower
 * case. macOS and Windows find the one file under both names, so the old name
 * would read as still there, and removing the new one would lose the file.
 */
function withCaseRenames(
  input: BuildSelectiveRevertPlanInput,
): Required<Pick<BuildSelectiveRevertPlanInput, "worktreeStates" | "renamedFrom">> {
  const worktreeStates = new Map(input.worktreeStates);
  const renamedFrom = new Map(input.renamedFrom);
  const added = new Map(
    input.entries
      .filter((entry) => entry.fromOid === null)
      .map((entry) => [normalizeCheckpointFilePath(entry.path), entry]),
  );
  for (const { path, toOid } of input.entries) {
    const renamed = toOid === null ? added.get(normalizeCheckpointFilePath(path)) : undefined;
    if (renamed === undefined) continue;
    const oldName = input.worktreeStates.get(path);
    const newName = input.worktreeStates.get(renamed.path);
    if (oldName?.fileId === undefined || oldName.fileId !== newName?.fileId) continue;
    const unchanged = newName.oid === renamed.toOid;
    worktreeStates.set(path, { path, kind: unchanged ? "missing" : "other", oid: null });
    // Restoring the old name writes over that one file. When it came from a third
    // name (the turn removed Notes.md and renamed other.md to notes.md), both
    // names have to wait for that one.
    const origin = renamedFrom.get(renamed.path);
    if (origin === undefined || origin === path) renamedFrom.set(renamed.path, path);
    else renamedFrom.set(path, origin);
  }
  return { worktreeStates, renamedFrom };
}

export function buildSelectiveRevertPlan(
  input: BuildSelectiveRevertPlanInput,
): SelectiveRevertPlan {
  const restorePaths: string[] = [];
  const deletePaths: string[] = [];
  const noopPaths: string[] = [];
  const hunkCandidatePaths: string[] = [];
  const contestedCandidatePaths: string[] = [];
  const conflicts: SelectiveRevertConflict[] = [];
  const unattributedPaths: string[] = [];
  const { worktreeStates, renamedFrom } = withCaseRenames(input);

  for (const entry of input.entries) {
    const normalizedPath = normalizeCheckpointFilePath(entry.path);
    if (!isAttributedEntry(input, entry)) {
      unattributedPaths.push(entry.path);
      continue;
    }
    if (input.broughtBack?.has(entry.path)) {
      continue;
    }

    const worktreeState = worktreeStates.get(entry.path);
    if (entry.hasUnsupportedMode || worktreeState === undefined) {
      conflicts.push({ path: entry.path, reason: "unsupported" });
      continue;
    }
    if (worktreeState.kind === "other") {
      // Another actor replaced the file with a directory/symlink/etc.
      conflicts.push({ path: entry.path, reason: "changed-after-thread" });
      continue;
    }

    // entry.fromOid is the target state to restore to; entry.toOid is the
    // thread's last captured state for the path.
    const currentOid = worktreeState.kind === "file" ? worktreeState.oid : null;
    if (currentOid === entry.fromOid) {
      noopPaths.push(entry.path);
      continue;
    }
    if (input.selectedPaths?.has(entry.path) === false) {
      continue;
    }
    if (input.contestedPaths.has(normalizedPath)) {
      // Interleaved edits inside the snapshot range cannot be undone with a
      // single range-level inverse: the thread's snapshot diff already
      // contains the other actor's bytes. A regular file may still be
      // revertible by rolling the thread's turns back one at a time.
      if (worktreeState.kind === "file") {
        contestedCandidatePaths.push(entry.path);
      } else {
        conflicts.push({ path: entry.path, reason: "interleaved" });
      }
      continue;
    }
    if (currentOid !== entry.toOid) {
      // Another actor changed the path after the thread's last checkpoint.
      // A regular file may still be revertible hunk-by-hunk when the
      // thread's last snapshot contains it (the merge is anchored on that
      // base); anything else is a conflict outright.
      if (worktreeState.kind === "file" && entry.toOid !== null) {
        hunkCandidatePaths.push(entry.path);
      } else {
        conflicts.push({ path: entry.path, reason: "changed-after-thread" });
      }
      continue;
    }

    if (entry.fromOid === null) {
      deletePaths.push(entry.path);
    } else {
      restorePaths.push(entry.path);
    }
  }

  // Leave a new name alone when its old one doesn't come back. That name may be
  // the old one of another file, so go on until nothing more has to stay.
  const undoable = [
    ...restorePaths,
    ...deletePaths,
    ...hunkCandidatePaths,
    ...contestedCandidatePaths,
  ];
  const back = new Set([
    ...[...restorePaths, ...noopPaths].filter(
      (path) => !input.contestedPaths.has(normalizeCheckpointFilePath(path)),
    ),
    ...(input.broughtBack ?? []),
  ]);
  const reasons = new Map(conflicts.map(({ path, reason }) => [path, reason]));
  const stays = new Set<string>();
  let settled: boolean;
  do {
    settled = true;
    for (const path of undoable) {
      const oldName = renamedFrom.get(path);
      if (oldName === undefined || back.has(oldName) || stays.has(path)) continue;
      const reason = reasons.get(oldName) ?? "interleaved";
      reasons.set(path, reason);
      conflicts.push({ path, reason });
      stays.add(path);
      if (back.delete(path)) settled = false;
    }
  } while (!settled);
  const canUndo = (path: string) => !stays.has(path);

  return {
    restorePaths: restorePaths.filter(canUndo),
    deletePaths: deletePaths.filter(canUndo),
    noopPaths,
    hunkCandidatePaths: hunkCandidatePaths.filter(canUndo),
    contestedCandidatePaths: contestedCandidatePaths.filter(canUndo),
    conflicts,
    unattributedPaths,
    renamedFrom,
  };
}

/**
 * Collects the normalized set of file paths attributed to a thread's turns in
 * the half-open turn-count range (afterTurnCount, throughTurnCount].
 */
export function attributedPathsForTurnRange(input: {
  readonly checkpoints: ReadonlyArray<{
    readonly checkpointTurnCount: number;
    readonly files: ReadonlyArray<{ readonly path: string }>;
  }>;
  readonly afterTurnCount: number;
  readonly throughTurnCount: number;
}): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const checkpoint of input.checkpoints) {
    if (
      checkpoint.checkpointTurnCount <= input.afterTurnCount ||
      checkpoint.checkpointTurnCount > input.throughTurnCount
    ) {
      continue;
    }
    for (const file of checkpoint.files) {
      paths.add(normalizeCheckpointFilePath(file.path));
    }
  }
  return paths;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/**
 * The files an agent said it edited, relative to the checkout. Agents name them in
 * different places of a finished edit: its `changes` (Codex nests them under `item`
 * and has a rename's new name beside the kind), an ACP diff or location, or only
 * the tool's own input. A command names none.
 */
export function pathsReportedEdited(
  activities: ReadonlyArray<Pick<OrchestrationThreadActivity, "kind" | "payload">>,
  /** Every path the checkout is known by. */
  checkoutRoots: ReadonlyArray<string>,
): ReadonlySet<string> {
  const reported = new Set<string>();
  for (const activity of activities) {
    const { itemType, status, data: payloadData } = asRecord(activity.payload);
    if (activity.kind !== "tool.completed" || itemType !== "file_change") continue;
    if (status !== "completed") continue;
    const data = asRecord(payloadData);
    const named = [
      data.input,
      data.rawInput,
      ...[data.changes, asRecord(data.item).changes, data.content, data.locations].flatMap((list) =>
        Array.isArray(list) ? list : [],
      ),
    ].flatMap((value) => {
      const { path, file_path, filePath, notebook_path, kind } = asRecord(value);
      return [path, file_path, filePath, notebook_path, asRecord(kind).move_path];
    });
    for (const name of named) {
      if (typeof name !== "string" || name === "") continue;
      for (const root of checkoutRoots) {
        const path = NodePath.relative(root, NodePath.resolve(root, name));
        reported.add(path.replaceAll(NodePath.sep, "/"));
      }
    }
  }
  return reported;
}

/** Puts all names of a renamed file in one group. Each rename has the old name first. */
export function groupRenamedPaths(
  paths: ReadonlyArray<string>,
  renames: ReadonlyArray<ReadonlyArray<string>>,
): ReadonlyArray<ReadonlyArray<string>> {
  const groups = new Map<string, ReadonlyArray<string>>();
  for (const names of renames) {
    const group = [...new Set(names.flatMap((name) => groups.get(name) ?? [name]))];
    for (const name of group) groups.set(name, group);
  }
  const listed = new Set(paths);
  return [...new Set(paths.map((path) => groups.get(path) ?? [path]))].map((group) =>
    group.filter((path) => listed.has(path)),
  );
}

/** What one turn did to a path, with the snapshots from right before and after it. */
export interface TurnFileEdit {
  readonly entry: CheckpointEntry;
  readonly before: string;
  readonly after: string;
}

/**
 * Steps back through turns that left a path exactly as it is now, to the file as
 * it was before them. That finds what someone else had put in a file a turn then
 * deleted: the snapshots at either end of the undone turns don't have it.
 *
 * `edits` has the newest turn first, with null for one whose snapshots are gone.
 * What is left of it, `earlierEdits`, is still in the file that comes back. A null
 * `oid` means there was no file; null when the last turn left something else.
 */
export function versionBeforeTurns(
  currentOid: string | null,
  edits: ReadonlyArray<TurnFileEdit | null>,
): {
  readonly commit: string;
  readonly oid: string | null;
  readonly earlierEdits: ReadonlyArray<TurnFileEdit | null>;
} | null {
  let oid = currentOid;
  let mode: string | undefined;
  let commit: string | null = null;
  let steps = 0;
  for (const edit of edits) {
    if (edit === null || edit.entry.hasUnsupportedMode || edit.entry.toOid !== oid) break;
    // Someone else made it executable, or no longer so, between these turns.
    if (mode !== undefined && edit.entry.toMode !== mode) break;
    oid = edit.entry.fromOid;
    mode = edit.entry.fromMode;
    commit = edit.before;
    steps += 1;
  }
  return commit === null ? null : { commit, oid, earlierEdits: edits.slice(steps) };
}

/**
 * New name to old name, for the files the undone turns may have renamed. The
 * turns' own records come first. `likely` is what git makes of the same range: it
 * fills in for older turns, and for turns beside another thread, which list the
 * files their agent reported.
 */
export function renamesInUndoneTurns(input: {
  readonly entries: ReadonlyArray<Pick<CheckpointEntry, "path">>;
  readonly contestedPaths: ReadonlySet<string>;
  readonly undone: ReadonlyArray<{
    readonly checkpointTurnCount: number;
    readonly files: ReadonlyArray<{
      readonly path: string;
      readonly previousPath?: string | undefined;
    }>;
  }>;
  readonly likely: ReadonlyArray<CheckpointRename>;
}): ReadonlyMap<string, string> {
  // Followed from turn to turn, so a file renamed twice leads to its first name,
  // or to a later one that was also changed between the turns. No snapshot the
  // undo restores from has that change, so such a name never counts as back.
  const recorded = new Map<string, string>();
  for (const { files } of input.undone.toSorted(
    (left, right) => left.checkpointTurnCount - right.checkpointTurnCount,
  )) {
    const inThisTurn = files.flatMap(({ path, previousPath }) => {
      if (previousPath === undefined) return [];
      const oldKey = normalizeCheckpointFilePath(previousPath);
      const earlier = input.contestedPaths.has(oldKey) ? undefined : recorded.get(oldKey);
      return [[normalizeCheckpointFilePath(path), earlier ?? previousPath] as const];
    });
    // All at once: one rename of a turn can free the name another one takes.
    for (const [newKey, firstName] of inThisTurn) recorded.set(newKey, firstName);
  }

  const changed = new Map(
    input.entries.map(({ path }) => [normalizeCheckpointFilePath(path), path]),
  );
  for (const { path } of input.entries) changed.set(path, path);
  const renamedFrom = new Map(input.likely.map((rename) => [rename.path, rename.previousPath]));
  for (const { path } of input.entries) {
    const firstName = recorded.get(normalizeCheckpointFilePath(path));
    if (firstName === undefined) continue;
    const firstKey = normalizeCheckpointFilePath(firstName);
    // Neither: the undone turns made the file themselves, before renaming it.
    const oldName =
      changed.get(firstName) ??
      changed.get(firstKey) ??
      (input.contestedPaths.has(firstKey) ? firstName : undefined);
    if (oldName !== undefined && oldName !== path) renamedFrom.set(path, oldName);
  }
  return renamedFrom;
}
