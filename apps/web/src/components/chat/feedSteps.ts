/** The steps a Feed draws and counts, read from the work log. */
import { CHECKPOINT_FILES_ACTIVITY_ID_PREFIX } from "@threadlines/contracts";
import { isFilesystemPathWithin } from "@threadlines/shared/path";

import type { WorkLogEntry } from "../../session-logic";
import type { TurnDiffSummary } from "../../types";
import { type ActivityStep, activityStepFromWorkLogEntry } from "./activitySteps";
import { standingCheckResults, unfinishedCheckRuns } from "./checkScope";

const steps = new WeakMap<WorkLogEntry, ActivityStep | null>();

/**
 * An entry as the step a Feed draws a bar for, or null when it has none: what
 * the chat keeps quiet about, a thought, a tool being looked up, and the
 * file list the turn's checkpoint adds once the agent is done. Kept by entry,
 * since rows are derived with every chunk.
 */
export function feedStep(entry: WorkLogEntry): ActivityStep | null {
  const known = steps.get(entry);
  if (known !== undefined) return known;
  const step = isCheckpointFileList(entry) ? null : activityStepFromWorkLogEntry(entry);
  const counted =
    step !== null && step.icon !== "thinking" && (!step.routine || step.tallies.length > 0)
      ? step
      : null;
  steps.set(entry, counted);
  return counted;
}

export function isCheckpointFileList(entry: Pick<WorkLogEntry, "id">): boolean {
  return entry.id.startsWith(CHECKPOINT_FILES_ACTIVITY_ID_PREFIX);
}

/** When a step last changed what the chat shows: its end, or its start while
 *  it runs. */
export function stepLandedAt(entry: Pick<WorkLogEntry, "createdAt" | "completedAt">): string {
  return entry.completedAt !== undefined && entry.completedAt > entry.createdAt
    ? entry.completedAt
    : entry.createdAt;
}

/** One file an agent changed, once however often it edited it. */
export interface FeedFile {
  /** Relative to the project when it is inside it. */
  readonly path: string;
  readonly additions: number | null;
  readonly deletions: number | null;
}

/** What the words under a Feed's bars say. */
export interface FeedFacts {
  readonly files: ReadonlyArray<FeedFile>;
  readonly failed: ReadonlyArray<WorkLogEntry>;
  /** The failure is where the agent is now, or the last checks failed. */
  readonly failedMatters: boolean;
  readonly warnings: ReadonlyArray<WorkLogEntry>;
  /** How the last run of each check ended; `stale` when files changed after
   *  they passed. Null when none ran, or none said how it ended. */
  readonly checks: "passed" | "failed" | "stale" | null;
  /** Steps no other word counts. */
  readonly others: number;
}

/**
 * Reads the words from `updates`, each the entries of one update, oldest
 * first. `diff` is the turn's checkpoint, which knows every file once it is
 * in; until then the agent's own edits do.
 */
export function readFeedFacts(
  updates: ReadonlyArray<ReadonlyArray<WorkLogEntry>>,
  options: {
    readonly live: boolean;
    readonly diff: Pick<TurnDiffSummary, "files"> | undefined;
    readonly workspaceRoot: string | undefined;
  },
): FeedFacts {
  const { live, diff, workspaceRoot } = options;
  const files = new Map<string, FeedFile>();
  const failed: WorkLogEntry[] = [];
  const warnings: WorkLogEntry[] = [];
  const checkRuns: { readonly result: NonNullable<ActivityStep["checkResult"]> }[] = [];
  let editedSinceChecks = false;
  let lastFailedUpdate = -1;
  let lastUpdate = -1;
  let others = 0;
  updates.forEach((entries, update) => {
    for (const entry of entries) {
      const changed =
        entry.executionState === "failed" ? [] : changedProjectFiles(entry, workspaceRoot);
      for (const file of changed) addFile(files, file);
      const step = feedStep(entry);
      if (step === null) continue;
      lastUpdate = update;
      if (step.running) continue;
      const check = entry.blocked || step.checkResult?.onlyRewrites ? undefined : step.checkResult;
      if (check !== undefined) {
        checkRuns.push({ result: check });
        editedSinceChecks = false;
      }
      if (step.tone === "fail") {
        failed.push(entry);
        lastFailedUpdate = update;
      } else if (step.tone === "warning") {
        warnings.push(entry);
      } else {
        const edits = step.icon === "edit";
        // One that names no file can have changed any of the project's.
        if (edits && (changed.length > 0 || !entry.changedFiles?.length)) editedSinceChecks = true;
        if (check === undefined && !(edits && changed.length > 0)) others += 1;
      }
    }
  });
  const results = standingCheckResults(checkRuns).map(({ result }) => result.verdict);
  const known = results.length + unfinishedCheckRuns(checkRuns).length;
  const checks = results.includes("failed")
    ? "failed"
    : results.length > 0 && results.filter((verdict) => verdict === "passed").length === known
      ? editedSinceChecks
        ? "stale"
        : "passed"
      : null;
  return {
    files: diff
      ? diff.files.map(({ path, additions, deletions }) => ({
          path,
          additions: additions ?? null,
          deletions: deletions ?? null,
        }))
      : [...files.values()],
    failed,
    failedMatters: checks === "failed" || (live && lastFailedUpdate === lastUpdate),
    warnings,
    checks,
    others,
  };
}

function addFile(files: Map<string, FeedFile>, file: FeedFile): void {
  // Spelled the way the answer's own file count spells them.
  const key = file.path.toLowerCase();
  const known = files.get(key);
  const add = (left: number | null, right: number | null) =>
    left === null || right === null ? (left ?? right) : left + right;
  files.set(
    key,
    known === undefined
      ? file
      : {
          path: known.path,
          additions: add(known.additions, file.additions),
          deletions: add(known.deletions, file.deletions),
        },
  );
}

/** The project's files an entry changed. One outside it (a scratch page, a
 *  note to itself) is a step like any other. */
function changedProjectFiles(entry: WorkLogEntry, workspaceRoot: string | undefined): FeedFile[] {
  return (entry.changedFiles ?? []).flatMap((changed) => {
    const path = projectPath(changed, workspaceRoot);
    if (path === null) return [];
    const stat = entry.changedFileStats?.find(
      (candidate) => projectPath(candidate.path, workspaceRoot) === path,
    );
    return [{ path, additions: stat?.additions ?? null, deletions: stat?.deletions ?? null }];
  });
}

/** `path` from the project's root, or null when it is outside it. */
function projectPath(path: string, workspaceRoot: string | undefined): string | null {
  const spelled = path.replaceAll("\\", "/");
  if (!/^(?:\/|[A-Za-z]:\/)/u.test(spelled)) {
    return spelled.startsWith("../") ? null : spelled.replace(/^(?:\.\/)+/u, "");
  }
  if (workspaceRoot === undefined) return spelled;
  if (!isFilesystemPathWithin(path, workspaceRoot)) return null;
  return spelled.slice(workspaceRoot.replace(/[\\/]+$/u, "").length + 1);
}
