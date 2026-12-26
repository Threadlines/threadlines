/** The steps a Feed draws and counts, read from the work log. */
import { CHECKPOINT_FILES_ACTIVITY_ID_PREFIX } from "@threadlines/contracts";
import { isFilesystemPathWithin } from "@threadlines/shared/path";

import type { WorkLogEntry } from "../../session-logic";
import type { TurnDiffSummary } from "../../types";
import { type ActivityStep, activityStepFromWorkLogEntry } from "./activitySteps";
import { type CheckResult, standingCheckResults, unfinishedCheckRuns } from "./checkScope";

const steps = new WeakMap<WorkLogEntry, ActivityStep | null>();

/**
 * An entry as the step a Feed draws a bar for, or null when it has none: what
 * the chat keeps quiet about, a thought, a tool being looked up, the file list
 * the turn's checkpoint adds once the agent is done, and a restart, which the
 * agent did not do and the chat shows in full. Kept by entry,
 * since rows are derived with every chunk.
 */
export function feedStep(entry: WorkLogEntry): ActivityStep | null {
  const known = steps.get(entry);
  if (known !== undefined) return known;
  const step =
    isCheckpointFileList(entry) || isRestartStop(entry)
      ? null
      : activityStepFromWorkLogEntry(entry);
  const counted =
    step !== null && step.icon !== "thinking" && (!step.routine || step.tallies.length > 0)
      ? step
      : null;
  steps.set(entry, counted);
  return counted;
}

/** Threadlines restarted under the agent, and it waits for a message to go on. */
export function isRestartStop(entry: Pick<WorkLogEntry, "activityKind">): boolean {
  return entry.activityKind === "provider.session.restart-interrupted";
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
  readonly warnings: ReadonlyArray<WorkLogEntry>;
  /** How the last run of each check ended; `stale` when files changed after
   *  they passed, and `earlier` when one failed and the same kind of check ran
   *  again without failing, but not provably on the same files. Null when none
   *  ran, or none said how it ended. */
  readonly checks: "passed" | "failed" | "earlier" | "stale" | null;
  /** Steps no other word counts. */
  readonly others: number;
  /** Every step that ended. */
  readonly total: number;
}

/**
 * Reads the words from `updates`, each the entries of one update, oldest
 * first. `diff` is the turn's checkpoint, which knows every file once it is
 * in; until then the agent's own edits do.
 */
export function readFeedFacts(
  updates: ReadonlyArray<ReadonlyArray<WorkLogEntry>>,
  options: {
    readonly diff: Pick<TurnDiffSummary, "files"> | undefined;
    readonly workspaceRoot: string | undefined;
  },
): FeedFacts {
  const { diff, workspaceRoot } = options;
  const files = new Map<string, FeedFile>();
  const failed: WorkLogEntry[] = [];
  const warnings: WorkLogEntry[] = [];
  const checkRuns: { readonly result: CheckResult; readonly endedAt: string }[] = [];
  let editedSinceChecks = false;
  let others = 0;
  let total = 0;
  for (const entries of updates) {
    for (const entry of entries) {
      const changed =
        entry.executionState === "failed" ? [] : changedProjectFiles(entry, workspaceRoot);
      for (const file of changed) addFile(files, file);
      const step = feedStep(entry);
      if (step === null || step.running) continue;
      total += 1;
      const check = entry.blocked || step.checkResult?.onlyRewrites ? undefined : step.checkResult;
      if (check !== undefined) {
        checkRuns.push({ result: check, endedAt: stepLandedAt(entry) });
        editedSinceChecks = false;
      }
      if (step.tone === "fail") {
        failed.push(entry);
      } else if (step.tone === "warning") {
        warnings.push(entry);
      } else {
        const edits = step.icon === "edit";
        // One that names no file can have changed any of the project's.
        if (edits && (changed.length > 0 || !entry.changedFiles?.length)) editedSinceChecks = true;
        if (check === undefined && !(edits && changed.length > 0)) others += 1;
      }
    }
  }
  // One in the background can end after a check that started later.
  checkRuns.sort((a, b) => (a.endedAt < b.endedAt ? -1 : a.endedAt > b.endedAt ? 1 : 0));
  const standing = standingCheckResults(checkRuns);
  const results = standing.map(({ result }) => result.verdict);
  const failures = standing.filter(({ result }) => result.verdict === "failed");
  const known = results.length + unfinishedCheckRuns(checkRuns).length;
  const checks = failures.length
    ? failures.every((run) => ranAgain(run.result, checkRuns.slice(checkRuns.indexOf(run) + 1)))
      ? "earlier"
      : "failed"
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
    warnings,
    checks,
    others,
    total,
  };
}

/** Whether each kind of check that failed ran to its end again without failing. */
function ranAgain(
  failure: CheckResult,
  later: ReadonlyArray<{ readonly result: CheckResult }>,
): boolean {
  return failure.failed.every((check) =>
    later.some(
      ({ result }) =>
        result.ended &&
        !result.failed.includes(check) &&
        // It may have failed before it came to its checks.
        !(result.failedElsewhere && result.verdict === "unconfirmed") &&
        result.scopes.some((scope) => scope?.check === check && !scope.resultLost),
    ),
  );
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
