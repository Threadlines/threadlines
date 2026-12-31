/**
 * What the worktree cleanup dialog says about its rows. Apart from
 * worktreeCleanup.ts, which loads with the app.
 */
import { formatWorktreePathForDisplay, type WorktreeCleanupRow } from "./worktreeCleanup";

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
