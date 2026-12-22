import type {
  CheckReceipt,
  CheckReceiptPullRequest,
  OrchestrationVerificationCheck,
  OrchestrationVerificationRun,
} from "@threadlines/contracts";
import {
  awaitsTestsDecision,
  provenCode,
  verificationChecksOf,
} from "@threadlines/shared/threadVerification";

/** The words on a thread's Receipt card: how its checks went and which code they speak for. */

export type ReceiptTone = "success" | "warning" | "error" | "muted";

export interface ReceiptWords {
  readonly text: string;
  readonly tone: ReceiptTone;
}

export interface CheckRowWords extends ReceiptWords {
  /** Said under the output, or in its place. */
  readonly detail: string | null;
}

export interface ReceiptNote {
  readonly key: "tests" | "code" | "pull-request" | "problem";
  readonly text: string;
  /** Files the text ends in, and how many there are in all. */
  readonly files?: { readonly paths: ReadonlyArray<string>; readonly count: number };
  readonly after?: string;
  readonly tone: "warning" | "error" | "muted";
}

const FILES_NAMED = 3;

function counted(count: number, one: string, many = `${one}s`): string {
  return count === 1 ? `1 ${one}` : `${count} ${many}`;
}

/** The part of the receipt that is about this run, if it is the thread's last finished one. */
function receiptFor(
  run: OrchestrationVerificationRun,
  receipt: CheckReceipt | null,
): CheckReceipt | null {
  return run.status !== "running" && receipt?.runId === run.runId ? receipt : null;
}

/**
 * Whether files changed since the run. A retry that is under way changes them
 * on purpose, and files that changed during the run are a matter of their own.
 */
export function codeChangedSince(
  run: OrchestrationVerificationRun,
  receipt: CheckReceipt | null,
): boolean {
  return (
    receiptFor(run, receipt)?.code === "changed" &&
    run.willRetry !== true &&
    run.code?.disturbedBy !== "changes"
  );
}

function failureText(run: OrchestrationVerificationRun): string {
  const checks = verificationChecksOf(run);
  const [only] = checks;
  const failed = checks.filter((check) => check.status === "failed");
  if (checks.length === 1) {
    if (only?.failureCause === "could_not_start") return "Check couldn't run";
    if (only?.failureCause === "packages_missing") return "Packages aren't installed";
    if (only?.failureCause === "setup_incomplete") return "Worktree setup didn't finish";
  }
  const what =
    checks.length > 1
      ? `${failed.length} of ${checks.length} checks failed`
      : only?.timedOut === true
        ? "Check timed out"
        : "Check failed";
  if (run.willRetry === true) {
    return `${what}, retrying (${run.attempt + 1}/${run.maxRetries})`;
  }
  switch (run.exhaustedReason) {
    case "max_retries":
      return run.maxRetries > 0
        ? `${what} after ${counted(run.maxRetries, "retry", "retries")}`
        : what;
    case "no_changes":
      return "Failed (retry made no edits)";
    case "provider_failed":
      return "Failed (retry hit an error)";
    default:
      // Its retry has ended in a run of its own.
      return run.retryMessageId != null ? `${what}, then retried` : what;
  }
}

/** The one line that sums up a run. */
export function receiptVerdict(
  run: OrchestrationVerificationRun,
  receipt: CheckReceipt | null,
): ReceiptWords {
  const checks = verificationChecksOf(run);
  if (run.status === "running") {
    if (run.waitingForSetup === true) return { text: "Waiting for worktree setup", tone: "muted" };
    const done = checks.filter((check) => check.status === "passed" || check.status === "failed");
    const step =
      checks.length > 1
        ? `Running ${Math.min(done.length + 1, checks.length)} of ${checks.length}`
        : "Running";
    return {
      text: run.attempt > 0 ? `${step}, retry ${run.attempt} of ${run.maxRetries}` : step,
      tone: "muted",
    };
  }
  if (run.status === "cancelled") {
    return {
      text:
        run.exhaustedReason === "server_restart" ? "Stopped when Threadlines restarted" : "Stopped",
      tone: "muted",
    };
  }
  if (run.status === "skipped") return { text: "Skipped", tone: "muted" };
  if (awaitsTestsDecision(run)) {
    const count = run.changedTests?.length ?? 0;
    const tests = count === 1 ? "a test" : `${count} tests`;
    return checks.every((check) => check.status === "passed")
      ? { text: `Passed (agent changed ${tests})`, tone: "warning" }
      : { text: `Failed (agent changed ${tests})`, tone: "error" };
  }
  if (codeChangedSince(run, receipt)) return { text: "Code changed since", tone: "warning" };
  if (run.status === "failed") return { text: failureText(run), tone: "error" };
  if (run.code?.disturbedBy !== undefined) {
    return {
      text:
        run.code.disturbedBy === "changes"
          ? "Code changed during the run"
          : "Code may have changed",
      tone: "warning",
    };
  }
  return {
    text: checks.length === 1 ? "Check passed" : `${checks.length} checks passed`,
    tone: "success",
  };
}

/** How one check of a run went. */
export function checkRowWords(
  run: OrchestrationVerificationRun,
  check: OrchestrationVerificationCheck,
): CheckRowWords {
  if (check.status === "waiting" || check.status === "running") {
    if (run.status !== "running") {
      const stopped = check.status === "running" || run.checks === undefined;
      return { text: stopped ? "Stopped" : "Not run", tone: "muted", detail: null };
    }
    return {
      text: check.status === "running" ? "Running" : "Waiting",
      tone: "muted",
      detail: null,
    };
  }
  const exit = check.exitCode == null ? "" : `Exit code ${check.exitCode}. `;
  const own = `${exit}Threadlines ran this itself.`;
  if (check.status === "passed") return { text: "Passed", tone: "muted", detail: own };
  switch (check.failureCause) {
    case "could_not_start":
      return {
        text: "Couldn't run",
        tone: "error",
        detail:
          "Couldn't find or start the command in this checkout. Check the command or install the tool, then run again.",
      };
    case "packages_missing":
      return {
        text: "Couldn't run",
        tone: "error",
        detail: "Packages aren't installed. Install them in this checkout, then run again.",
      };
    case "setup_incomplete":
      return {
        text: "Failed",
        tone: "error",
        detail: "Worktree setup didn't finish. Complete setup in this worktree, then run again.",
      };
    case "unresolved":
      return {
        text: "Failed",
        tone: "error",
        detail: `${exit}This check hasn't passed in this checkout yet, so the failure may be older than this thread. Automatic retries are off until it passes.`,
      };
  }
  return check.timedOut === true
    ? {
        text: "Timed out",
        tone: "error",
        detail:
          "Stopped at its time limit. If it needs longer, raise the timeout in the action's settings.",
      }
    : { text: "Failed", tone: "error", detail: own };
}

/** What stands between a run's results and the code there is now. */
export function receiptNotes(
  run: OrchestrationVerificationRun,
  receipt: CheckReceipt | null,
): ReadonlyArray<ReceiptNote> {
  const notes: ReceiptNote[] = [];
  const current = receiptFor(run, receipt);
  if (awaitsTestsDecision(run)) {
    const paths = (run.changedTests ?? []).map((edit) => edit.path);
    notes.push(
      run.testsUndoFailed !== undefined
        ? { key: "tests", text: `Couldn't undo. ${run.testsUndoFailed}`, tone: "error" }
        : {
            key: "tests",
            text: "The agent changed",
            files: { paths, count: paths.length },
            tone: "warning",
          },
    );
  }
  const changed = codeChangedSince(run, receipt);
  const files = current?.changed ?? null;
  if (changed) {
    notes.push(
      files === null
        ? { key: "code", text: "Files changed after this ran.", tone: "warning" }
        : {
            key: "code",
            text: `${counted(files.count, "file")} changed after this ran:`,
            files,
            tone: "warning",
          },
    );
  } else if (run.status !== "running" && run.code?.disturbedBy === "changes") {
    notes.push(
      files === null || run.willRetry === true
        ? {
            key: "code",
            text: "Files changed while this ran, so the results may not match the code.",
            tone: "warning",
          }
        : {
            key: "code",
            text: `${counted(files.count, "file")} changed since this started:`,
            files,
            tone: "warning",
          },
    );
  } else if (run.status !== "running" && run.code?.disturbedBy === "other_thread") {
    notes.push({
      key: "code",
      text: "Another thread was working in this folder while this ran.",
      tone: "warning",
    });
  }
  const pullRequest = current?.pullRequest ?? null;
  if (pullRequest === null) return notes;
  if (
    !changed &&
    pullRequest.match === "differs" &&
    pullRequest.differing !== null &&
    provenCode(run) !== null
  ) {
    notes.push({
      key: "pull-request",
      text: `PR #${pullRequest.number} has different code in`,
      files: pullRequest.differing,
      ...(pullRequest.comment === null
        ? { after: "You can add these results once the PR matches this code." }
        : {}),
      tone: "muted",
    });
  }
  if (pullRequest.problem !== null) {
    notes.push({ key: "problem", text: pullRequest.problem, tone: "warning" });
  }
  return notes;
}

/** The files a note names, and what it says about the rest. */
export function namedFiles(files: NonNullable<ReceiptNote["files"]>): {
  readonly paths: ReadonlyArray<string>;
  readonly more: number;
} {
  const paths = files.paths.slice(0, FILES_NAMED);
  return { paths, more: files.count - paths.length };
}

/**
 * What the card offers for the thread's pull request: to add the results, or to
 * see them there. Null where neither makes sense.
 */
export function pullRequestAction(
  run: OrchestrationVerificationRun,
  receipt: CheckReceipt | null,
): {
  readonly kind: "add" | "adding" | "view";
  readonly pullRequest: CheckReceiptPullRequest;
} | null {
  const pullRequest = receiptFor(run, receipt)?.pullRequest ?? null;
  if (pullRequest === null) return null;
  if (pullRequest.writing) return { kind: "adding", pullRequest };
  if (pullRequest.comment !== null) return { kind: "view", pullRequest };
  // Where the match isn't known yet, pressing Add finds out and says so.
  return provenCode(run) !== null && pullRequest.match !== "differs"
    ? { kind: "add", pullRequest }
    : null;
}

/** A failure no automatic retry follows. */
export function isFinalFailure(run: OrchestrationVerificationRun): boolean {
  return (
    run.status === "failed" &&
    (run.exhaustedReason != null || run.failureCause != null || run.trigger === "manual")
  );
}
