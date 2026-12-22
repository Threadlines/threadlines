import * as Schema from "effect/Schema";
import {
  GitCommandError,
  VcsWorktreeInUseError,
  type WorktreeCleanupScriptFailure,
  type VcsRef,
  type VcsWorktreeStatus,
} from "@threadlines/contracts";
import {
  findWorktreeBlockingThreads,
  type WorktreeUsageThread,
} from "@threadlines/shared/worktreeUsage";

const isVcsWorktreeInUseError = Schema.is(VcsWorktreeInUseError);

const isGitCommandError = Schema.is(GitCommandError);

/** Any thread shape that records a checkout: live store threads and archived shells both qualify. */
export interface WorktreeLinkedThread {
  readonly id: string;
  readonly worktreePath: string | null;
  /** Its worktree is another thread's (ThreadWorktreeOrigin): never its to remove. */
  readonly worktreeOrigin?: unknown;
}

function normalizeWorktreePath(path: string | null): string | null {
  const trimmed = path?.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed;
}

/**
 * The worktree a thread would leave behind, or null when something else still
 * points at it.
 *
 * Archived threads count: they can recreate their checkout later through
 * checkout recovery, so deleting a live thread must not offer to remove the
 * folder an archived one is waiting on -- and the same in reverse. The target
 * thread may come from either list.
 *
 * A thread put in another thread's worktree leaves nothing behind either: the
 * folder was never its own, so deleting it never offers the folder, even
 * once the thread it belongs to is gone. The cleanup list still shows it.
 */
export function getOrphanedWorktreePathForThread(
  threads: readonly WorktreeLinkedThread[],
  threadId: string,
  archivedThreads: readonly WorktreeLinkedThread[] = [],
): string | null {
  const targetThread =
    threads.find((thread) => thread.id === threadId) ??
    archivedThreads.find((thread) => thread.id === threadId);
  if (!targetThread) {
    return null;
  }

  const targetWorktreePath = normalizeWorktreePath(targetThread.worktreePath);
  if (!targetWorktreePath || (targetThread.worktreeOrigin ?? null) !== null) {
    return null;
  }

  const isShared = [...threads, ...archivedThreads].some((thread) => {
    if (thread.id === threadId) {
      return false;
    }
    return normalizeWorktreePath(thread.worktreePath) === targetWorktreePath;
  });

  return isShared ? null : targetWorktreePath;
}

/**
 * Why a worktree can or cannot be removed.
 *
 * `in-use` mirrors the server's removal guard exactly, so the cleanup list
 * never offers a deletion the server would refuse. `archived` still points
 * somewhere -- an archived thread can bring the checkout back through checkout
 * recovery -- but removing it is the user's call.
 */
export type WorktreeCleanupState = "in-use" | "archived" | "unused";

export interface WorktreeCleanupRow {
  readonly path: string;
  readonly refName: string | null;
  readonly dirty: boolean;
  /** See VcsWorktreeStatus.dirtyUnknown. */
  readonly dirtyUnknown: boolean;
  readonly unmergedCommitCount: number | null;
  /** See VcsWorktreeStatus.unrelatedHistory. */
  readonly unrelatedHistory: boolean;
  /** See VcsWorktreeStatus.mergedByContent. */
  readonly mergedByContent: boolean;
  /** See VcsWorktreeStatus.missing. */
  readonly missing: boolean;
  /** See VcsWorktreeStatus.prunable. */
  readonly prunable: boolean;
  /** See VcsWorktreeStatus.lockReason. */
  readonly lockReason: string | null;
  /** See VcsWorktreeStatus.changedFileCount. */
  readonly changedFileCount: number | null;
  /** See VcsWorktreeStatus.lastCommitAt. */
  readonly lastCommitAt: string | null;
  /** See VcsWorktreeStatus.baseBranchName. */
  readonly baseBranchName: string | null;
  readonly state: WorktreeCleanupState;
  /** Titles of the archived threads pointing here, for the confirm dialog. */
  readonly archivedThreadTitles: readonly string[];
  /** Titles of the active threads holding an in-use row. */
  readonly blockingThreadTitles: readonly string[];
  /** Archived threads could not be read, so one may still point here. */
  readonly archiveUnknown: boolean;
  /**
   * Outside Threadlines' own worktrees folder: the user or another tool made
   * it. False when the computer's server
   * cannot say, which is every worktree on one from before worktree pickup.
   */
  readonly madeElsewhere: boolean;
}

const threadTitle = (thread: { readonly title?: string | null | undefined }): string =>
  thread.title?.trim() || "Untitled thread";

function rowSortTier(row: WorktreeCleanupRow): number {
  if (row.state === "in-use") {
    return 3;
  }
  if (isWorktreeSafeToDelete(row)) {
    return 0;
  }
  return row.state === "unused" ? 1 : 2;
}

function parseTimestampMs(iso: string | null): number | null {
  if (!iso) {
    return null;
  }
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

function compareWorktreeCleanupRows(left: WorktreeCleanupRow, right: WorktreeCleanupRow): number {
  const tierDelta = rowSortTier(left) - rowSortTier(right);
  if (tierDelta !== 0) {
    return tierDelta;
  }
  if (left.state !== "in-use") {
    if (left.missing !== right.missing) {
      return left.missing ? -1 : 1;
    }
    const leftMs = parseTimestampMs(left.lastCommitAt);
    const rightMs = parseTimestampMs(right.lastCommitAt);
    if (leftMs !== null && rightMs !== null && leftMs !== rightMs) {
      return leftMs - rightMs;
    }
    if (leftMs !== null && rightMs === null) {
      return -1;
    }
    if (leftMs === null && rightMs !== null) {
      return 1;
    }
  }
  const nameCompare = formatWorktreePathForDisplay(left.path).localeCompare(
    formatWorktreePathForDisplay(right.path),
  );
  if (nameCompare !== 0) {
    return nameCompare;
  }
  return left.path.localeCompare(right.path);
}

/** The repository's secondary checkouts, tagged with what still points at them and sorted for cleanup. */
export function classifyWorktreesForCleanup(input: {
  readonly worktrees: readonly VcsWorktreeStatus[];
  readonly liveThreads: readonly WorktreeUsageThread[];
  readonly archivedThreads: readonly WorktreeUsageThread[];
  /** The archived thread list failed to load. */
  readonly archivedThreadsUnknown?: boolean;
  /** The server says which worktrees Threadlines made (`VcsWorktreeStatus.managed`). */
  readonly managedKnown?: boolean;
}): readonly WorktreeCleanupRow[] {
  return input.worktrees
    .filter((worktree) => !worktree.isRoot)
    .map((worktree) => {
      const live = findWorktreeBlockingThreads({
        worktreePath: worktree.path,
        threads: input.liveThreads,
      });
      const archived = findWorktreeBlockingThreads({
        worktreePath: worktree.path,
        threads: input.archivedThreads,
      });
      return {
        path: worktree.path,
        refName: worktree.refName,
        dirty: worktree.dirty,
        dirtyUnknown: worktree.dirtyUnknown,
        unmergedCommitCount: worktree.unmergedCommitCount,
        unrelatedHistory: worktree.unrelatedHistory,
        mergedByContent: worktree.mergedByContent,
        missing: worktree.missing,
        prunable: worktree.prunable ?? false,
        lockReason: worktree.lockReason,
        changedFileCount: worktree.changedFileCount ?? null,
        lastCommitAt: worktree.lastCommitAt ?? null,
        baseBranchName: worktree.baseBranchName ?? null,
        state: live.length > 0 ? "in-use" : archived.length > 0 ? "archived" : "unused",
        archivedThreadTitles: archived.map((thread) => threadTitle(thread)),
        blockingThreadTitles: live.map((thread) => threadTitle(thread)),
        archiveUnknown: input.archivedThreadsUnknown === true,
        madeElsewhere: input.managedKnown === true && !worktree.managed,
      } satisfies WorktreeCleanupRow;
    })
    .toSorted(compareWorktreeCleanupRows);
}

/**
 * Every change on the branch is on the default branch: none of its commits
 * are missing there, or the ones that are were squash- or rebase-merged.
 */
export function isBranchShipped(row: WorktreeCleanupRow): boolean {
  return (
    !row.unrelatedHistory &&
    row.unmergedCommitCount !== null &&
    (row.unmergedCommitCount === 0 || row.mergedByContent)
  );
}

/**
 * Whether removing this worktree may also safely delete its local branch:
 * it has a named branch, its work is already shipped on its base branch, and
 * it is not the repository's default/base branch itself.
 */
export function isWorktreeBranchDeletable(
  row: WorktreeCleanupRow,
  defaultBranchName: string | null,
): boolean {
  if (row.refName === null || row.missing || !isBranchShipped(row)) {
    return false;
  }
  const base = row.baseBranchName ?? defaultBranchName;
  if (base === null || row.refName === base) {
    return false;
  }
  return defaultBranchName === null || row.refName !== defaultBranchName;
}

/**
 * A checkout whose removal provably loses nothing: no uncommitted changes, all
 * of its branch's work already on the default branch, no lock, and nothing
 * pointing at it. A registration whose folder is already gone holds no files
 * at all. These are the rows the cleanup dialog pre-checks; everything else
 * the user opts into, and a folder Threadlines did not make is always the
 * user's to pick. Unknown is never safe: a status git could not read, a
 * commit count it could not take (a detached checkout, unrelated histories, no
 * resolvable default branch), or an archived thread list that did not load.
 */
export function isWorktreeSafeToDelete(row: WorktreeCleanupRow): boolean {
  if (
    row.state !== "unused" ||
    row.archiveUnknown ||
    row.archivedThreadTitles.length > 0 ||
    row.lockReason !== null ||
    (row.madeElsewhere && !row.missing)
  ) {
    return false;
  }
  return row.missing || (!row.dirty && !row.dirtyUnknown && isBranchShipped(row));
}

/**
 * What the user should know before deleting, phrased for a muted note under
 * the row: mostly what a removal would lose. Empty for a row with nothing to
 * say. Shipped commits are not mentioned; the branch stays either way.
 */
export function describeWorktreeNotes(
  row: WorktreeCleanupRow,
  defaultBranchName: string | null,
): readonly string[] {
  const notes: string[] = [];
  const base = row.baseBranchName ?? defaultBranchName ?? "the default branch";
  if (row.lockReason !== null) {
    notes.push(row.lockReason.length > 0 ? `locked: ${row.lockReason}` : "locked");
  }
  if (row.missing) {
    notes.push("folder already gone");
  } else {
    if (row.madeElsewhere) {
      notes.push("made outside Threadlines");
    }
    if (row.prunable) {
      notes.push("broken checkout (.git missing)");
    }
    if (row.refName === null) {
      notes.push("detached checkout");
    }
    if (!row.prunable) {
      if (row.dirtyUnknown) {
        notes.push("couldn't check for uncommitted changes");
      } else if (row.dirty) {
        notes.push(
          row.changedFileCount !== null && row.changedFileCount > 0
            ? `${row.changedFileCount} uncommitted file${row.changedFileCount === 1 ? "" : "s"}`
            : "uncommitted changes",
        );
      }
    }
    if (row.unrelatedHistory) {
      // Counting here would report the branch's entire history as unshipped work.
      notes.push(`no shared history with ${base}`);
    } else if (row.unmergedCommitCount === null) {
      if (row.refName !== null) {
        notes.push(`couldn't compare with ${base}`);
      }
    } else if (row.unmergedCommitCount > 0 && !row.mergedByContent) {
      notes.push(
        `${row.unmergedCommitCount} commit${row.unmergedCommitCount === 1 ? "" : "s"} not on ${base}`,
      );
    }
  }
  if (row.archivedThreadTitles.length > 0) {
    const [first, ...rest] = row.archivedThreadTitles;
    notes.push(
      rest.length === 0
        ? `archived thread "${first}"`
        : `archived threads "${first}" +${rest.length}`,
    );
  } else if (row.archiveUnknown && row.state !== "in-use") {
    notes.push("couldn't check archived threads");
  }
  return notes;
}

/** Who holds an in-use row, for the muted label at its end. */
export function describeWorktreeHolder(row: WorktreeCleanupRow): string {
  const [first, ...rest] = row.blockingThreadTitles;
  if (first === undefined) {
    return "in use";
  }
  return rest.length === 0 ? `used by ${first}` : `used by ${first} +${rest.length}`;
}

/** What the cleanup dialog's confirm button needs to know about the ticked rows. */
export function summarizeWorktreeSelection(
  rows: readonly WorktreeCleanupRow[],
  selectedPaths: ReadonlySet<string>,
): { readonly count: number; readonly hasRisky: boolean } {
  const selected = rows.filter((row) => selectedPaths.has(row.path));
  return {
    count: selected.length,
    hasRisky: selected.some((row) => !isWorktreeSafeToDelete(row)),
  };
}

function toSentence(text: string): string {
  const trimmed = text.trim().replace(/\s+/gu, " ");
  const capped = trimmed.length > 160 ? `${trimmed.slice(0, 157).trimEnd()}...` : trimmed;
  const capitalized = capped.charAt(0).toUpperCase() + capped.slice(1);
  return /[.!?]$/u.test(capitalized) ? capitalized : `${capitalized}.`;
}

/**
 * One plain sentence for a failed worktree removal, shown under its row or in
 * a toast. Known failures get a next step; anything else falls back to git's
 * own words without its "fatal:" prefix.
 */
export function describeWorktreeRemovalError(error: unknown): string {
  if (isVcsWorktreeInUseError(error)) {
    const names = error.blockingThreads.map((thread) => `"${threadTitle(thread)}"`);
    return names.length > 0 ? `Now in use by ${names.join(", ")}.` : "Now in use by a thread.";
  }
  if (isGitCommandError(error) && error.cleanupScriptFailed !== undefined) return error.detail;
  const detail = isGitCommandError(error)
    ? error.detail
    : error instanceof Error
      ? error.message
      : "";
  if (/locked working tree/iu.test(detail)) {
    return "Something locked this worktree. Reopen the list to see what.";
  }
  if (/timed out/iu.test(detail)) {
    return "Deleting took too long. Try again to finish.";
  }
  if (
    /failed to delete|permission denied|resource busy|directory not empty|operation not permitted/iu.test(
      detail,
    )
  ) {
    return "Some files are still open. Close anything using this folder, then try again.";
  }
  if (/is not a working tree/iu.test(detail)) {
    return "Git no longer tracks this worktree, but its folder is still there.";
  }
  const gitMessage = /^(?:fatal|error): (.+)$/mu.exec(detail)?.[1] ?? detail.split("\n")[0] ?? "";
  return gitMessage.trim().length > 0 ? toSentence(gitMessage) : "Couldn't delete this worktree.";
}

export type VcsRefBadge = "current" | "worktree" | "remote" | "default";

/**
 * The one-word tag a branch row carries in every picker.
 *
 * "worktree" means the branch is checked out somewhere other than the
 * project's root checkout, which is why the comparison is against the project
 * root and not whichever checkout the picker happens to be showing.
 */
export function getVcsRefBadge(ref: VcsRef, projectRootCwd: string | null): VcsRefBadge | null {
  if (ref.current) {
    return "current";
  }
  if (ref.worktreePath && projectRootCwd && ref.worktreePath !== projectRootCwd) {
    return "worktree";
  }
  if (ref.isRemote) {
    return "remote";
  }
  if (ref.isDefault) {
    return "default";
  }
  return null;
}

/**
 * True when removal was blocked specifically because Threadlines could not
 * capture a recovery snapshot (unmerged index conflicts, dirty submodules, or
 * embedded Git repos). Callers can offer an explicit "Delete without snapshot"
 * retry for these rows.
 */
export function isWorktreeSnapshotBlockError(error: unknown): boolean {
  const detail = isGitCommandError(error)
    ? error.detail
    : error instanceof Error
      ? error.message
      : "";
  return /cannot be saved in a recovery snapshot|cannot be preserved safely|could not save a recovery snapshot before removing|could not capture the checkout index|index file is unmerged|unmerged conflicts|: unmerged \(|git-write-tree: error building trees/iu.test(
    detail,
  );
}

/**
 * Display labels for a list of worktree paths: just the folder name when unique,
 * adding parent segments when two paths share the same folder name.
 */
export function buildWorktreeDisplayLabels(paths: readonly string[]): ReadonlyMap<string, string> {
  const normalizedSegments = new Map<string, readonly string[]>();
  const baseCounts = new Map<string, number>();
  for (const rawPath of paths) {
    const trimmed = rawPath.trim();
    const parts = trimmed
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .split("/")
      .filter((part) => part.length > 0);
    normalizedSegments.set(rawPath, parts);
    const base = (parts[parts.length - 1] ?? trimmed).toLowerCase();
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }

  const labels = new Map<string, string>();
  for (const rawPath of paths) {
    const parts = normalizedSegments.get(rawPath) ?? [];
    const base = parts[parts.length - 1] ?? rawPath;
    if ((baseCounts.get(base.toLowerCase()) ?? 0) <= 1 || parts.length <= 1) {
      labels.set(rawPath, formatWorktreePathForDisplay(rawPath));
      continue;
    }
    let depth = 2;
    let candidate = parts.slice(-depth).join("/");
    while (depth < parts.length) {
      const collides = paths.some((other) => {
        if (other === rawPath) return false;
        const otherParts = normalizedSegments.get(other) ?? [];
        return otherParts.slice(-depth).join("/").toLowerCase() === candidate.toLowerCase();
      });
      if (!collides) {
        break;
      }
      depth += 1;
      candidate = parts.slice(-depth).join("/");
    }
    labels.set(rawPath, candidate);
  }
  return labels;
}

export function formatWorktreePathForDisplay(worktreePath: string): string {
  const trimmed = worktreePath.trim();
  if (!trimmed) {
    return worktreePath;
  }

  const normalized = trimmed.replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/");
  const lastPart = parts[parts.length - 1]?.trim() ?? "";
  return lastPart.length > 0 ? lastPart : trimmed;
}

/**
 * What the project's cleanup script said when it is what kept the worktree.
 * Callers can offer "Delete anyway", which leaves the script out.
 */
export function worktreeCleanupScriptFailure(error: unknown): WorktreeCleanupScriptFailure | null {
  return isGitCommandError(error) ? (error.cleanupScriptFailed ?? null) : null;
}
