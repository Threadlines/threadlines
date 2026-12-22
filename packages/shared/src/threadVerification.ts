import type {
  MessageId,
  OrchestrationCheckpointFile,
  OrchestrationEvent,
  OrchestrationThreadVerificationState,
  OrchestrationVerificationRun,
  OrchestrationVerificationStanding,
  SidebarVerificationStatus,
  TurnId,
  VerificationFailureCause,
  VerificationRunId,
  VerificationTestEdit,
} from "@threadlines/contracts";

export type VerificationEvent = Extract<
  OrchestrationEvent,
  {
    type:
      | "thread.verification-requested"
      | "thread.verification-started"
      | "thread.verification-finished"
      | "thread.verification-skipped"
      | "thread.verification-cancelled"
      | "thread.verification-retry-failed"
      | "thread.verification-pause-set";
  }
>;

export const MAX_VERIFICATION_RUNS_PER_THREAD = 20;
export const VERIFICATION_UI_OUTPUT_MAX_CHARS = 16_000;
export const VERIFICATION_PROMPT_OUTPUT_MAX_CHARS = 6_000;

export const EMPTY_THREAD_VERIFICATION_STATE: OrchestrationThreadVerificationState = {
  paused: false,
  runs: [],
};

export function normalizeThreadVerificationState(
  state: OrchestrationThreadVerificationState | null | undefined,
): OrchestrationThreadVerificationState {
  return state ?? EMPTY_THREAD_VERIFICATION_STATE;
}

export function activeVerificationRun(
  state: OrchestrationThreadVerificationState | null | undefined,
): OrchestrationVerificationRun | undefined {
  return state?.runs.findLast((run) => run.status === "running");
}

export function pendingVerificationRetryRun(
  state: OrchestrationThreadVerificationState | null | undefined,
): OrchestrationVerificationRun | undefined {
  return state?.runs.findLast(
    (run) => run.status === "failed" && run.willRetry === true && run.retryMessageId != null,
  );
}

/**
 * True while a verification command is actively running or waiting for an
 * automatic retry turn it dispatched to start.
 */
export function isVerificationLive(
  state: OrchestrationThreadVerificationState | null | undefined,
): boolean {
  return (
    activeVerificationRun(state) !== undefined || pendingVerificationRetryRun(state) !== undefined
  );
}

export function isVerificationRunning(
  state: OrchestrationThreadVerificationState | null | undefined,
): boolean {
  return activeVerificationRun(state) !== undefined;
}

export function verificationRunForTurn(
  state: OrchestrationThreadVerificationState | null | undefined,
  turnId: TurnId,
): OrchestrationVerificationRun | undefined {
  return state?.runs.findLast((run) => run.turnId === turnId);
}

export function verificationRunForRetryMessage(
  state: OrchestrationThreadVerificationState | null | undefined,
  messageId: MessageId,
): OrchestrationVerificationRun | undefined {
  return state?.runs.findLast((run) => run.retryMessageId === messageId);
}

export function isTerminalVerificationRun(run: OrchestrationVerificationRun): boolean {
  if (run.status === "running") return false;
  if (run.status === "failed" && run.willRetry === true) return false;
  return true;
}

export function hasTerminalVerificationForTurn(
  state: OrchestrationThreadVerificationState | null | undefined,
  turnId: TurnId,
): boolean {
  const run = state?.runs.findLast((entry) => entry.turnId === turnId && entry.trigger === "auto");
  return run !== undefined && isTerminalVerificationRun(run);
}

export function latestVisibleVerificationRun(
  state: OrchestrationThreadVerificationState | null | undefined,
): OrchestrationVerificationRun | undefined {
  return state?.runs.findLast((run) => run.status !== "skipped");
}

export interface SidebarVerificationRunLike {
  readonly status: OrchestrationVerificationRun["status"];
  readonly turnId: string | null;
  readonly trigger: OrchestrationVerificationRun["trigger"];
  readonly willRetry?: boolean | undefined;
}

export function sidebarVerificationStatusOf(
  state: { readonly runs: ReadonlyArray<SidebarVerificationRunLike> } | null | undefined,
  latestTurnId: string | null,
): SidebarVerificationStatus | null {
  if (!state || state.runs.length === 0) return null;
  if (state.runs.some((run) => run.status === "running")) {
    return "running";
  }
  const latest = state.runs.findLast((run) => run.status !== "skipped");
  if (!latest) return null;
  const appliesToLatestTurn =
    latest.turnId === latestTurnId || (latest.trigger === "manual" && latest.turnId === null);
  if (!appliesToLatestTurn) return null;
  if (latest.status === "passed") return "passed";
  if (latest.status === "failed" && latest.willRetry !== true) return "failed";
  return null;
}

export function appendVerificationRun(
  state: OrchestrationThreadVerificationState | null | undefined,
  run: OrchestrationVerificationRun,
): OrchestrationThreadVerificationState {
  const base = normalizeThreadVerificationState(state);
  const withoutSameId = base.runs.filter((entry) => entry.runId !== run.runId);
  const nextRuns = [...withoutSameId, run];
  const trimmed =
    nextRuns.length > MAX_VERIFICATION_RUNS_PER_THREAD
      ? nextRuns.slice(nextRuns.length - MAX_VERIFICATION_RUNS_PER_THREAD)
      : nextRuns;
  return { ...base, runs: trimmed };
}

export function updateVerificationRun(
  state: OrchestrationThreadVerificationState | null | undefined,
  runId: VerificationRunId,
  updater: (run: OrchestrationVerificationRun) => OrchestrationVerificationRun,
): OrchestrationThreadVerificationState {
  const base = normalizeThreadVerificationState(state);
  return {
    ...base,
    runs: base.runs.map((entry) => (entry.runId === runId ? updater(entry) : entry)),
  };
}

// ---------------------------------------------------------------------------
// Edits to existing tests while fixing a check.

const TEST_DIRECTORY =
  /(?:^|\/)(?:__tests__|__snapshots__|__mocks__|tests?|specs?|e2e|cypress|playwright)\/(?!.*\.mdx?$)/i;
const TEST_FILE_PATTERNS: ReadonlyArray<RegExp> = [
  /\.(?:test|spec|test-d|e2e|e2e-spec|cy)\.[cm]?[jt]sx?$/i,
  /\.browser\.tsx$/i,
  /\.snap$/i,
  /(?:^|\/)(?:test_[^/]+|[^/]+_test|conftest)\.py$/i,
  /_test\.(?:go|rb|dart|exs|cc|cpp|cxx|c|rs)$/i,
  /_spec\.rb$/i,
  /[a-z0-9_](?:Tests?|TestCase|Spec|IT)\.(?:java|kts?|scala|groovy|cs|swift|php)$/,
  /(?:^|\/)(?:vitest|jest|playwright|cypress|karma)\.[^/]+$/i,
  /(?:^|\/)(?:pytest\.ini|tox\.ini|phpunit\.xml(?:\.dist)?|\.rspec)$/i,
];

/** Whether a path is a test, a snapshot, or a test runner's settings. */
export function isTestPath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  return (
    TEST_DIRECTORY.test(normalized) ||
    TEST_FILE_PATTERNS.some((pattern) => pattern.test(normalized))
  );
}

/**
 * The tests a turn edited, deleted or renamed that were there before the
 * thread: its own new tests are its to fix.
 */
export function existingTestEdits(input: {
  readonly turnId: TurnId;
  readonly files: ReadonlyArray<OrchestrationCheckpointFile>;
  /** The files of the thread's earlier turns, oldest turn first. */
  readonly earlierTurns: ReadonlyArray<ReadonlyArray<OrchestrationCheckpointFile>>;
}): ReadonlyArray<VerificationTestEdit> {
  const addedHere = new Map<string, boolean>();
  for (const file of input.earlierTurns.flat()) {
    if (addedHere.has(file.path)) continue;
    addedHere.set(
      file.path,
      file.previousPath !== undefined
        ? addedHere.get(file.previousPath) === true
        : file.kind === "add",
    );
  }
  return input.files.flatMap(({ path, previousPath, kind }) => {
    if (kind === "add" && previousPath === undefined) return [];
    const before = previousPath ?? path;
    if (addedHere.get(before) === true || !(isTestPath(path) || isTestPath(before))) return [];
    return [
      { path, turnId: input.turnId, ...(previousPath !== undefined ? { previousPath } : {}) },
    ];
  });
}

/** Whether a turn changed a file again after an edit to it. */
export function touchesTestEdit(
  files: ReadonlyArray<OrchestrationCheckpointFile>,
  edit: VerificationTestEdit,
): boolean {
  return files.some((file) => file.path === edit.path || file.previousPath === edit.path);
}

/** The test edits the user has yet to keep or undo. Each new run carries them on. */
export function openTestEdits(
  state: OrchestrationThreadVerificationState | null | undefined,
): ReadonlyArray<VerificationTestEdit> {
  const run = latestVisibleVerificationRun(state);
  return run?.testsDecision === undefined ? (run?.changedTests ?? []) : [];
}

/** True while a run's result waits for the user to keep or undo its test edits. */
export function awaitsTestsDecision(
  run: Pick<OrchestrationVerificationRun, "failureCause" | "testsDecision">,
): boolean {
  return run.failureCause === "tests_changed" && run.testsDecision === undefined;
}

/** The run with this id, if it is the thread's newest one and its test edits are undecided. */
export function undecidedTestsRun(
  state: OrchestrationThreadVerificationState | null | undefined,
  runId: string,
): OrchestrationVerificationRun | undefined {
  const run = latestVisibleVerificationRun(state);
  return run?.runId === runId && awaitsTestsDecision(run) ? run : undefined;
}

const VERIFICATION_FIX_MESSAGE_PREFIX = "verification-fix:";

/** The id of a message that asks the agent to fix a failed run. */
export function verificationFixMessageId(runId: string, sendKey: string): MessageId {
  return `${VERIFICATION_FIX_MESSAGE_PREFIX}${runId}:${sendKey}` as MessageId;
}

export function isVerificationFixMessage(messageId: string): boolean {
  return messageId.startsWith(VERIFICATION_FIX_MESSAGE_PREFIX);
}

// ---------------------------------------------------------------------------
// Why a check failed.

/** The thread's standing for this command in this folder, if it has one. */
export function verificationStandingFor(
  state: OrchestrationThreadVerificationState | null | undefined,
  input: { readonly command: string; readonly cwd: string },
): OrchestrationVerificationStanding | undefined {
  const standing = state?.standing;
  return standing?.command === input.command && standing.cwd === input.cwd ? standing : undefined;
}

/** Exit codes shells use for a command that isn't there or can't run. */
const COULD_NOT_START_EXIT_CODES: ReadonlySet<number> = new Set([126, 127, 9009]);
const WINDOWS_COMMAND_NOT_FOUND =
  /is not recognized as an internal or external command,\s+operable program or batch file\.\s*$/;

/** What tools print when a package they need isn't there. */
const MISSING_PACKAGE_OUTPUT =
  /not found|cannot find|can't resolve|could not resolve|not recognized|node_modules|\binstall\b/i;

/**
 * Why a failed check shouldn't go back to the agent for another try, or null
 * when it should. The checkout's own problems come first: a worktree restored
 * after cleanup has lost its packages, even if the check passed there before.
 */
export function verificationFailureCause(input: {
  readonly failedToStart: boolean;
  readonly exitCode: number | null;
  readonly outputTail: string | null;
  /** The checkout has no installed packages, though its command likely needs them. */
  readonly packagesMissing: boolean;
  /** When the worktree's setup last failed or stopped short, if it did. */
  readonly setupIncompleteSince: string | null;
  readonly standing: OrchestrationVerificationStanding | undefined;
  /** The run checked an automatic retry that changed no files. */
  readonly retryMadeNoEdits: boolean;
}): Exclude<VerificationFailureCause, "tests_changed"> | null {
  if (input.packagesMissing && MISSING_PACKAGE_OUTPUT.test(input.outputTail ?? "")) {
    return "packages_missing";
  }
  if (
    input.failedToStart ||
    (input.exitCode !== null && COULD_NOT_START_EXIT_CODES.has(input.exitCode)) ||
    WINDOWS_COMMAND_NOT_FOUND.test(input.outputTail ?? "")
  ) {
    return "could_not_start";
  }
  const passedAt = input.standing?.outcome === "passed" ? input.standing.at : null;
  if (
    input.setupIncompleteSince !== null &&
    (passedAt === null || passedAt < input.setupIncompleteSince)
  ) {
    return "setup_incomplete";
  }
  if (passedAt !== null) return null;
  return input.standing?.outcome === "unresolved" || input.retryMadeNoEdits ? "unresolved" : null;
}

export function clipVerificationOutputTail(
  output: string | null | undefined,
  maxChars: number,
): string | null {
  if (!output) return null;
  const trimmed = output.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length <= maxChars) return trimmed;
  const omitted = trimmed.length - maxChars;
  return `... (${omitted} characters truncated)\n${trimmed.slice(-maxChars)}`;
}

const LEAVE_TESTS_ALONE =
  "Leave every test, snapshot, and test setting that you did not add in this thread as it is. If you think one is wrong, say which one and why instead of editing it.";

export function buildVerificationRetryPrompt(input: {
  readonly scriptName: string;
  readonly command: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly timeoutSeconds: number;
  readonly nextAttempt: number;
  readonly maxRetries: number;
  readonly outputTail: string | null;
  /** False when the check has never passed in this checkout. */
  readonly passedHereBefore: boolean;
}): string {
  const outcomeLine = input.timedOut
    ? `timed out after ${input.timeoutSeconds}s`
    : input.exitCode === null
      ? "stopped unexpectedly"
      : `failed with exit code ${input.exitCode}`;
  const clipped = clipVerificationOutputTail(
    input.outputTail,
    VERIFICATION_PROMPT_OUTPUT_MAX_CHARS,
  );
  const lines = [
    `The project verification script "${input.scriptName}" (\`${input.command}\`) ${outcomeLine} (auto-retry ${input.nextAttempt} of ${input.maxRetries}).`,
    "Fix the underlying cause so this verification check passes. Do not disable, skip, or weaken existing tests to make the check pass.",
    LEAVE_TESTS_ALONE,
  ];
  if (!input.passedHereBefore) {
    lines.push(
      "Threadlines has not seen this check pass in this checkout yet, so the failure may be older than your changes. Work out the cause first. If your changes did not cause it, make no edits and say what you found. Do not stash, reset, or check out other code to find out.",
    );
  }
  if (clipped !== null) {
    lines.push("", "Verification output:", "```", clipped, "```");
  }
  return lines.join("\n");
}

function failureOutcomeText(
  run: Pick<OrchestrationVerificationRun, "exitCode" | "timedOut" | "failureCause">,
): string {
  switch (run.failureCause) {
    case "could_not_start":
      return "could not start";
    case "packages_missing":
      return "could not run because its packages are not installed in this checkout";
    case "setup_incomplete":
      return "failed, and the setup script of this worktree did not finish";
  }
  if (run.timedOut) return "timed out";
  return run.exitCode == null ? "failed" : `failed with exit code ${run.exitCode}`;
}

function changedTestNames(run: Pick<OrchestrationVerificationRun, "changedTests">): string {
  const paths = (run.changedTests ?? []).map((file) => file.path);
  const shown = paths.slice(0, 5).join(", ");
  return paths.length > 5 ? `${shown} and ${paths.length - 5} more` : shown;
}

export function buildManualVerificationFixPrompt(
  run: Pick<
    OrchestrationVerificationRun,
    | "scriptName"
    | "command"
    | "exitCode"
    | "timedOut"
    | "outputTail"
    | "failureCause"
    | "changedTests"
    | "testsDecision"
  >,
): string {
  const clipped = clipVerificationOutputTail(run.outputTail, VERIFICATION_PROMPT_OUTPUT_MAX_CHARS);
  const lines = [
    `The project verification script "${run.scriptName}" (\`${run.command}\`) ${failureOutcomeText(run)}. Please fix the failure without weakening the check.`,
    LEAVE_TESTS_ALONE,
  ];
  if (run.testsDecision === "undone") {
    lines.push(`I undid your edits to ${changedTestNames(run)}.`);
  }
  if (clipped !== null) {
    lines.push("", "Verification output:", "```", clipped, "```");
  }
  return lines.join("\n");
}

export function formatVerificationChildReportSuffix(
  run: OrchestrationVerificationRun | undefined,
): string {
  if (!run || run.status === "skipped" || run.status === "running") {
    return "";
  }
  if (run.status === "passed") {
    return `\n\nVerification passed ("${run.scriptName}").`;
  }
  if (run.status === "cancelled") {
    const why =
      run.exhaustedReason === "server_restart"
        ? "interrupted by a Threadlines restart"
        : "cancelled";
    return `\n\nVerification "${run.scriptName}" was ${why}.`;
  }
  if (awaitsTestsDecision(run)) {
    const outcome = run.exitCode === 0 ? "passed" : failureOutcomeText(run);
    return `\n\nVerification "${run.scriptName}" ${outcome}, but the agent changed existing tests while fixing it: ${changedTestNames(run)}. The user has not accepted those changes yet.`;
  }
  const detail = failureOutcomeText(run);
  const clipped = clipVerificationOutputTail(run.outputTail, 2_000);
  if (clipped === null) {
    return `\n\nVerification "${run.scriptName}" ${detail}.`;
  }
  return `\n\nVerification "${run.scriptName}" ${detail}:\n\n\`\`\`\n${clipped}\n\`\`\``;
}

function standingAfter(
  run: OrchestrationVerificationRun | undefined,
): OrchestrationVerificationStanding | undefined {
  const outcome =
    run?.status === "passed"
      ? ("passed" as const)
      : run?.failureCause === "unresolved"
        ? ("unresolved" as const)
        : null;
  if (run?.cwd === undefined || outcome === null) return undefined;
  const { command, cwd, turnId } = run;
  return { outcome, command, cwd, turnId, at: run.finishedAt ?? run.startedAt };
}

export function applyVerificationEvent(
  state: OrchestrationThreadVerificationState | null | undefined,
  event: VerificationEvent,
): OrchestrationThreadVerificationState {
  const base = normalizeThreadVerificationState(state);
  switch (event.type) {
    case "thread.verification-requested":
      return base;
    case "thread.verification-started": {
      const cleanedRuns = base.runs.map((entry) => {
        if (entry.status === "running") {
          return {
            ...entry,
            status: "cancelled" as const,
            willRetry: false,
            finishedAt: event.payload.run.startedAt,
            exhaustedReason: "cancelled" as const,
          };
        }
        if (entry.status === "failed" && entry.willRetry === true) {
          return { ...entry, willRetry: false };
        }
        return entry;
      });
      return appendVerificationRun({ ...base, runs: cleanedRuns }, event.payload.run);
    }
    case "thread.verification-finished": {
      const {
        runId,
        status,
        finishedAt,
        durationMs,
        exitCode,
        timedOut,
        outputTail,
        willRetry,
        retryMessageId,
        exhaustedReason,
        failureCause,
        testsDecision,
        testsUndoFailed,
      } = event.payload;
      const next = updateVerificationRun(base, runId, (entry) => ({
        ...entry,
        status,
        finishedAt,
        durationMs,
        exitCode,
        timedOut,
        outputTail,
        willRetry,
        ...(retryMessageId !== undefined ? { retryMessageId } : {}),
        ...(exhaustedReason !== undefined ? { exhaustedReason } : {}),
        ...(failureCause !== undefined ? { failureCause } : {}),
        ...(testsDecision !== undefined ? { testsDecision } : {}),
        ...(testsUndoFailed !== undefined ? { testsUndoFailed } : {}),
      }));
      const standing = standingAfter(next.runs.find((entry) => entry.runId === runId));
      return standing === undefined ? next : { ...next, standing };
    }
    case "thread.verification-skipped": {
      const cleanedRuns = base.runs.map((entry) =>
        entry.status === "failed" && entry.willRetry === true
          ? { ...entry, willRetry: false }
          : entry,
      );
      return appendVerificationRun({ ...base, runs: cleanedRuns }, event.payload.run);
    }
    case "thread.verification-cancelled": {
      const { runId, reason, cancelledAt } = event.payload;
      return {
        ...base,
        runs: base.runs.map((entry) => {
          const matchesRun = runId !== null ? entry.runId === runId : true;
          if (!matchesRun) return entry;
          if (entry.status === "running") {
            return {
              ...entry,
              status: "cancelled" as const,
              willRetry: false,
              finishedAt: cancelledAt,
              exhaustedReason: reason,
            };
          }
          if (entry.status === "failed" && entry.willRetry === true) {
            return {
              ...entry,
              willRetry: false,
              exhaustedReason: reason,
            };
          }
          return entry;
        }),
      };
    }
    case "thread.verification-retry-failed": {
      const { runId, reason } = event.payload;
      return updateVerificationRun(base, runId, (entry) => ({
        ...entry,
        willRetry: false,
        exhaustedReason: reason,
      }));
    }
    case "thread.verification-pause-set":
      return { ...base, paused: event.payload.paused };
  }
}

export function pruneVerificationRunsForRevert(
  state: OrchestrationThreadVerificationState | null | undefined,
  keptTurnIds: ReadonlySet<TurnId>,
): OrchestrationThreadVerificationState | null | undefined {
  if (!state) return state;
  const runs = state.runs.filter((run) => run.turnId !== null && keptTurnIds.has(run.turnId));
  // What a check did on a turn that is gone says nothing about the files now:
  // the newest result on a kept turn does.
  const { standing: before, ...rest } = state;
  const standing =
    before?.turnId != null && keptTurnIds.has(before.turnId)
      ? before
      : standingAfter(runs.findLast((run) => standingAfter(run) !== undefined));
  return { ...rest, runs, ...(standing !== undefined ? { standing } : {}) };
}
