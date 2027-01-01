import type {
  MessageId,
  OrchestrationCheckpointFile,
  OrchestrationEvent,
  OrchestrationThreadVerificationState,
  OrchestrationVerificationCheck,
  OrchestrationVerificationRun,
  OrchestrationVerificationStanding,
  ProjectChecksTryResult,
  SidebarVerificationStatus,
  ScheduledAttention,
  TurnId,
  VerificationCode,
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
/** Of a run's output budget: what its passing checks may keep, and its summary for older apps. */
const PASSING_OUTPUT_MAX_CHARS = 3_000;
const SUMMARY_OUTPUT_MAX_CHARS = 2_000;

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
  retainedTurnId?: string | null,
): SidebarVerificationStatus | null {
  if (!state || state.runs.length === 0) return null;
  if (state.runs.some((run) => run.status === "running")) {
    return "running";
  }
  const latest = state.runs.findLast((run) => run.status !== "skipped");
  if (!latest) return null;
  const appliesToLatestTurn =
    latest.turnId === latestTurnId ||
    (retainedTurnId != null && latest.turnId === retainedTurnId) ||
    (latest.trigger === "manual" && latest.turnId === null);
  if (!appliesToLatestTurn) return null;
  if (latest.status === "passed") return "passed";
  if (latest.status === "failed" && latest.willRetry !== true) return "failed";
  return null;
}

/** Only suppress replay of the specific failed result already visible at dispatch. */
export function visibleFailedCheckId(
  state: OrchestrationThreadVerificationState | null | undefined,
  latest: string | null,
  retained?: string | null,
) {
  return sidebarVerificationStatusOf(state, latest, retained) === "failed"
    ? latestVisibleVerificationRun(state)?.runId
    : undefined;
}

/** Keep a check quiet only while verification has no fresh failure to show. */
export function attentionAfterVerification(
  attention: ScheduledAttention | null | undefined,
  state: OrchestrationThreadVerificationState | null | undefined,
): ScheduledAttention | undefined {
  if (!attention) return undefined;
  const latest = latestVisibleVerificationRun(state);
  if (latest?.runId === attention.retainedFailedCheckId) return attention;
  if (latest && visibleFailedCheckId(state, attention.turnId, attention.previousTurnId)) {
    // A failure on this turn or a manual check restores normal filing and sounds.
    if (latest.turnId === null || latest.turnId !== attention.previousTurnId) return undefined;

    // A check on the earlier turn can fail late. Keep that turn in the sidebar
    // and date its unread result from the failure, even if its reply was read.
    const failedAt = latest.finishedAt ?? latest.startedAt;
    return {
      ...attention,
      retainedFailedCheckId: undefined,
      previousCompletedAt: failedAt,
      previousActivityAt:
        Date.parse(failedAt) > Date.parse(attention.previousActivityAt)
          ? failedAt
          : attention.previousActivityAt,
    };
  }
  return attention.retainedFailedCheckId
    ? { ...attention, retainedFailedCheckId: undefined }
    : attention;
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
// The checks of one run.

/** The checks of a run, in order. A run of one keeps its check on the run itself. */
export function verificationChecksOf(
  run: OrchestrationVerificationRun,
): ReadonlyArray<OrchestrationVerificationCheck> {
  if (run.checks !== undefined && run.checks.length > 0) return run.checks;
  const { scriptId, scriptName, command, exitCode, timedOut, durationMs, outputTail } = run;
  const status =
    run.status === "running"
      ? run.waitingForSetup === true
        ? "waiting"
        : "running"
      : run.status === "passed"
        ? "passed"
        : run.status !== "failed"
          ? "waiting"
          : exitCode === 0 && timedOut !== true
            ? "passed"
            : "failed";
  return [
    {
      scriptId,
      scriptName,
      command,
      status,
      startedAt: run.startedAt,
      durationMs,
      exitCode,
      timedOut,
      outputTail,
      failureCause: run.failureCause === "tests_changed" ? null : run.failureCause,
    },
  ];
}

/** Whether every check of a finished run passed, whatever the run as a whole counts as. */
export function everyCheckPassed(run: OrchestrationVerificationRun): boolean {
  return verificationChecksOf(run).every((check) => check.status === "passed");
}

/** Names several scripts as one, for a run's own script fields. */
export function describeVerificationScripts(
  scripts: ReadonlyArray<{ readonly id: string; readonly name: string; readonly command: string }>,
): Pick<OrchestrationVerificationRun, "scriptId" | "scriptName" | "command"> {
  return {
    scriptId: scripts[0]?.id ?? "verify",
    scriptName: scripts.map((script) => script.name).join(", "),
    command: scripts.map((script) => script.command).join(" && "),
  };
}

/**
 * Cuts texts to `maxChars` between them. Short ones stay whole and the long
 * ones split what that leaves.
 */
function shareOutput(
  texts: ReadonlyArray<string | null>,
  maxChars: number,
): ReadonlyArray<string | null> {
  const lengths = texts.map((text) => text?.length ?? 0).toSorted((left, right) => left - right);
  let left = maxChars;
  let share = 0;
  for (const [index, length] of lengths.entries()) {
    share = Math.floor(left / (lengths.length - index));
    if (length > share) break;
    left -= length;
  }
  return texts.map((text) =>
    text !== null && text.length > share ? clipVerificationOutputTail(text, share) : text,
  );
}

/** Fits the output of a run's checks in the space one run has, most of it to those that failed. */
export function fitCheckOutputs(
  checks: ReadonlyArray<OrchestrationVerificationCheck>,
): ReadonlyArray<OrchestrationVerificationCheck> {
  const fit = (passed: boolean, maxChars: number) => {
    const group = checks.filter((check) => (check.status === "passed") === passed);
    const tails = shareOutput(
      group.map((check) => check.outputTail ?? null),
      maxChars,
    );
    return group.map((check, index) => [check, tails[index] ?? null] as const);
  };
  const tails = new Map([
    ...fit(true, PASSING_OUTPUT_MAX_CHARS),
    ...fit(
      false,
      VERIFICATION_UI_OUTPUT_MAX_CHARS - PASSING_OUTPUT_MAX_CHARS - SUMMARY_OUTPUT_MAX_CHARS,
    ),
  ]);
  return checks.map((check) =>
    check.outputTail == null ? check : { ...check, outputTail: tails.get(check) ?? null },
  );
}

/** The result of several checks as one, for a run's own result fields. */
export function summarizeChecks(checks: ReadonlyArray<OrchestrationVerificationCheck>): {
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly durationMs: number;
  readonly outputTail: string | null;
} {
  const failed = checks.filter((check) => check.status !== "passed");
  const first = failed[0];
  const lines = checks.map((check) => `${check.scriptName}: ${check.status}`);
  const output = clipVerificationOutputTail(
    first?.outputTail,
    SUMMARY_OUTPUT_MAX_CHARS - Math.min(500, lines.join("\n").length) - 100,
  );
  return {
    exitCode: first === undefined ? 0 : (first.exitCode ?? null),
    timedOut: failed.length > 0 && failed.every((check) => check.timedOut === true),
    durationMs: checks.reduce((total, check) => total + (check.durationMs ?? 0), 0),
    outputTail: [clipVerificationOutputTail(lines.join("\n"), 500), output]
      .filter((part) => part !== null)
      .join("\n\n"),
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

/**
 * The code a run speaks for, or null where it can't vouch for any: it hasn't
 * finished, files changed under it, a check never got to look at the code, or
 * the user has yet to decide about edited tests.
 */
export function provenCode(run: OrchestrationVerificationRun): VerificationCode | null {
  if (run.status !== "passed" && run.status !== "failed") return null;
  if (run.code === undefined || run.code.disturbedBy !== undefined) return null;
  if (awaitsTestsDecision(run)) return null;
  return verificationChecksOf(run).every(
    (check) =>
      (check.status === "passed" || check.status === "failed") &&
      (check.failureCause == null || check.failureCause === "unresolved"),
  )
    ? run.code
    : null;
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

function standingsOf(
  state: OrchestrationThreadVerificationState | null | undefined,
): ReadonlyArray<OrchestrationVerificationStanding> {
  return state?.standings ?? (state?.standing !== undefined ? [state.standing] : []);
}

/** The thread's standing for this command in this folder, if it has one. */
export function verificationStandingFor(
  state: OrchestrationThreadVerificationState | null | undefined,
  input: { readonly command: string; readonly cwd: string },
): OrchestrationVerificationStanding | undefined {
  return standingsOf(state).find(
    (standing) => standing.command === input.command && standing.cwd === input.cwd,
  );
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
  if (trimmed.length === 0 || maxChars <= 0) return null;
  if (trimmed.length <= maxChars) return trimmed;
  const omitted = trimmed.length - maxChars;
  return `... (${omitted} characters truncated)\n${trimmed.slice(-maxChars)}`;
}

const LEAVE_TESTS_ALONE =
  "Leave every test, snapshot, and test setting that you did not add in this thread as it is. If you think one is wrong, say which one and why instead of editing it.";

/** One failed check, as the prompts that ask an agent to fix it describe it. */
export interface FailedCheck {
  readonly scriptName: string;
  readonly command: string;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly timeoutSeconds: number;
  readonly outputTail: string | null;
  /** False when the check has never passed in this checkout. */
  readonly passedHereBefore: boolean;
}

const FIND_THE_CAUSE_FIRST =
  "Work out the cause first. If your changes did not cause it, make no edits and say what you found. Do not stash, reset, or check out other code to find out.";

function quotedNames(checks: ReadonlyArray<{ readonly scriptName: string }>): string {
  const names = checks.map((check) => `"${check.scriptName}"`);
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function fencedOutput(title: string, output: string): string {
  return [title, "```", output, "```"].join("\n");
}

/**
 * The outputs the two prompts below end with, each under its title. They are
 * a command's words, never the user's request, so whoever sends the prompt
 * marks these as brought in.
 */
export function verificationPromptPastes(
  checks: ReadonlyArray<{
    readonly scriptName: string;
    readonly outputTail?: string | null | undefined;
  }>,
): string[] {
  return shareOutput(
    checks.map((check) => check.outputTail?.trim() || null),
    VERIFICATION_PROMPT_OUTPUT_MAX_CHARS,
  ).flatMap((output, index) =>
    output === null
      ? []
      : [
          fencedOutput(
            checks.length === 1
              ? "Verification output:"
              : `Output of "${checks[index]!.scriptName}":`,
            output,
          ),
        ],
  );
}

export function buildVerificationRetryPrompt(input: {
  readonly checks: ReadonlyArray<FailedCheck>;
  readonly nextAttempt: number;
  readonly maxRetries: number;
}): string {
  const retry = `(auto-retry ${input.nextAttempt} of ${input.maxRetries})`;
  const outcomeOf = (check: FailedCheck) =>
    check.timedOut
      ? `timed out after ${check.timeoutSeconds}s`
      : check.exitCode === null
        ? "stopped unexpectedly"
        : `failed with exit code ${check.exitCode}`;
  const outputs = verificationPromptPastes(input.checks).flatMap((output) => ["", output]);
  const neverPassed = input.checks.filter((check) => !check.passedHereBefore);
  const [only, ...others] = input.checks;
  if (only !== undefined && others.length === 0) {
    return [
      `The project verification script "${only.scriptName}" (\`${only.command}\`) ${outcomeOf(only)} ${retry}.`,
      "Fix the underlying cause so this verification check passes. Do not disable, skip, or weaken existing tests to make the check pass.",
      LEAVE_TESTS_ALONE,
      ...(neverPassed.length > 0
        ? [
            `Threadlines has not seen this check pass in this checkout yet, so the failure may be older than your changes. ${FIND_THE_CAUSE_FIRST}`,
          ]
        : []),
      ...outputs,
    ].join("\n");
  }
  return [
    `${input.checks.length} project verification scripts failed ${retry}:`,
    ...input.checks.map(
      (check) => `- "${check.scriptName}" (\`${check.command}\`) ${outcomeOf(check)}`,
    ),
    "Fix the underlying causes so all of them pass. Do not disable, skip, or weaken existing tests to make a check pass.",
    LEAVE_TESTS_ALONE,
    ...(neverPassed.length > 0
      ? [
          `Threadlines has not seen ${quotedNames(neverPassed)} pass in this checkout yet, so that failure may be older than your changes. ${FIND_THE_CAUSE_FIRST}`,
        ]
      : []),
    ...outputs,
  ].join("\n");
}

function failureOutcomeText(
  check: Pick<OrchestrationVerificationCheck, "exitCode" | "timedOut" | "failureCause">,
): string {
  switch (check.failureCause) {
    case "could_not_start":
      return "could not start";
    case "packages_missing":
      return "could not run because its packages are not installed in this checkout";
    case "setup_incomplete":
      return "failed, and the setup script of this worktree did not finish";
  }
  if (check.timedOut) return "timed out";
  return check.exitCode == null ? "failed" : `failed with exit code ${check.exitCode}`;
}

function changedTestNames(run: Pick<OrchestrationVerificationRun, "changedTests">): string {
  const paths = (run.changedTests ?? []).map((file) => file.path);
  const shown = paths.slice(0, 5).join(", ");
  return paths.length > 5 ? `${shown} and ${paths.length - 5} more` : shown;
}

export function buildManualVerificationFixPrompt(run: OrchestrationVerificationRun): string {
  const failed = verificationChecksOf(run).filter((check) => check.status === "failed");
  const describe = (check: OrchestrationVerificationCheck) =>
    `"${check.scriptName}" (\`${check.command}\`) ${failureOutcomeText(check)}`;
  const [only, ...others] = failed;
  return [
    ...(only !== undefined && others.length === 0
      ? [
          `The project verification script ${describe(only)}. Please fix the failure without weakening the check.`,
        ]
      : [
          `${failed.length} project verification scripts failed:`,
          ...failed.map((check) => `- ${describe(check)}`),
          "Please fix the failures without weakening the checks.",
        ]),
    LEAVE_TESTS_ALONE,
    ...(run.testsDecision === "undone" ? [`I undid your edits to ${changedTestNames(run)}.`] : []),
    ...verificationPromptPastes(failed).flatMap((output) => ["", output]),
  ].join("\n");
}

/** The outputs in the prompt above: see `verificationPromptPastes`. */
export function manualVerificationFixPastes(run: OrchestrationVerificationRun): string[] {
  return verificationPromptPastes(
    verificationChecksOf(run).filter((check) => check.status === "failed"),
  );
}

function trialOutcomeText(result: ProjectChecksTryResult): string {
  switch (result.outcome) {
    case "could_not_start":
      return "The command couldn't be found or started.";
    case "packages_missing":
      return "The project's packages aren't installed in that folder.";
    case "timed_out":
      return `It was still running after ${Math.round(result.durationMs / 1_000)}s and was stopped.`;
    case "failed":
    case "passed":
      return `It ${result.outcome}.`;
  }
}

interface FailedTrial {
  readonly command: string;
  readonly result: ProjectChecksTryResult;
}

/** The draft that asks an agent about commands that didn't pass in "Set up checks". */
export function buildCheckTrialFixPrompt(input: {
  readonly failed: ReadonlyArray<FailedTrial>;
  /** The project folder, where they were tried. The agent may start in a worktree. */
  readonly folder: string;
}): string {
  const { failed, folder } = input;
  const only = failed.length === 1 ? failed[0] : undefined;
  const timedOut = failed.some(({ result }) => result.outcome === "timed_out");
  const limits =
    "Don't weaken, skip or delete tests or checks, and ask me before you install or change anything outside this project.";
  return [
    ...(only
      ? [
          "I want to turn on a check for this project, but its command doesn't pass yet.",
          "",
          `Command: \`${only.command}\``,
          `Folder: ${folder}`,
          `Result: ${trialOutcomeText(only.result)}`,
          "",
          "1. Find the cause in that folder and tell me what it is.",
          `2. Fix it${timedOut ? ", or suggest a faster command that checks the same thing" : ""}. ${limits}`,
          "3. Run the command again to show that it passes. Finish with a code block that has only the command I should turn on.",
        ]
      : [
          `I want to turn on checks for this project, but ${failed.length} commands don't pass yet.`,
          "",
          `Folder: ${folder}`,
          ...failed.map(({ command, result }) => `- \`${command}\`: ${trialOutcomeText(result)}`),
          "",
          "1. Find the causes in that folder and tell me what they are.",
          `2. Fix them${timedOut ? ", or suggest a faster command for any that timed out" : ""}. ${limits}`,
          "3. Run the commands again to show that they pass. Finish with a code block that has only the commands I should turn on, one per line.",
        ]),
    ...(failed.some(({ result }) => result.uncommittedChanges)
      ? ["", "That folder has uncommitted changes. Don't discard them."]
      : []),
    ...checkTrialFixPastes(failed).flatMap((output) => ["", output]),
  ].join("\n");
}

/** The outputs in the prompt above: the commands' words, never the user's request. */
export function checkTrialFixPastes(failed: ReadonlyArray<FailedTrial>): string[] {
  return shareOutput(
    failed.map(({ result }) => result.outputTail?.trim() || null),
    VERIFICATION_PROMPT_OUTPUT_MAX_CHARS,
  ).flatMap((output, index) =>
    output === null
      ? []
      : [
          fencedOutput(
            failed.length === 1 ? "Its output:" : `Output of \`${failed[index]!.command}\`:`,
            output,
          ),
        ],
  );
}

export function formatVerificationChildReportSuffix(
  run: OrchestrationVerificationRun | undefined,
): string {
  if (!run || run.status === "skipped" || run.status === "running") {
    return "";
  }
  const checks = verificationChecksOf(run);
  const names = quotedNames(checks);
  if (run.status === "passed") {
    return `\n\nVerification passed (${names}).`;
  }
  if (run.status === "cancelled") {
    const why =
      run.exhaustedReason === "server_restart"
        ? "interrupted by a Threadlines restart"
        : "cancelled";
    return `\n\nVerification ${names} was ${why}.`;
  }
  const failed = checks.filter((check) => check.status === "failed");
  const outcomes =
    failed.length === 0
      ? `${names} passed`
      : failed.map((check) => `"${check.scriptName}" ${failureOutcomeText(check)}`).join("; ");
  if (awaitsTestsDecision(run)) {
    return `\n\nVerification ${outcomes}, but the agent changed existing tests while fixing it: ${changedTestNames(run)}. The user has not accepted those changes yet.`;
  }
  const passed = checks.filter((check) => check.status === "passed");
  const rest = passed.length > 0 ? ` Passed: ${quotedNames(passed)}.` : "";
  const outputs = shareOutput(
    failed.map((check) => check.outputTail?.trim() || null),
    2_000,
  );
  const [output, ...moreOutputs] = outputs;
  if (moreOutputs.length === 0) {
    return output == null
      ? `\n\nVerification ${outcomes}.${rest}`
      : `\n\nVerification ${outcomes}:\n\n\`\`\`\n${output}\n\`\`\`${rest && `\n\n${rest.trim()}`}`;
  }
  return [
    `\n\nVerification ${outcomes}.${rest}`,
    ...failed.flatMap((check, index) => {
      const checkOutput = outputs[index] ?? null;
      return checkOutput === null
        ? []
        : ["", fencedOutput(`Output of "${check.scriptName}":`, checkOutput)];
    }),
  ].join("\n");
}

/** More commands and folders than a thread's checks plausibly have. */
const MAX_STANDINGS = 50;

/** What a run says about each of its checks. A run that waits for the user on its tests says nothing. */
function standingsAfter(
  run: OrchestrationVerificationRun,
): ReadonlyArray<OrchestrationVerificationStanding> {
  const { cwd, turnId } = run;
  if (cwd === undefined || run.failureCause === "tests_changed") return [];
  if (run.status !== "passed" && run.status !== "failed") return [];
  return verificationChecksOf(run).flatMap(({ command, status, failureCause }) => {
    const outcome =
      status === "passed"
        ? ("passed" as const)
        : failureCause === "unresolved"
          ? ("unresolved" as const)
          : null;
    return outcome === null
      ? []
      : [{ outcome, command, cwd, turnId, at: run.finishedAt ?? run.startedAt }];
  });
}

function withStandings(
  state: OrchestrationThreadVerificationState,
  before: ReadonlyArray<OrchestrationVerificationStanding>,
  added: ReadonlyArray<OrchestrationVerificationStanding>,
): OrchestrationThreadVerificationState {
  const { standings: _standings, standing: _standing, ...rest } = state;
  const kept = before.filter(
    (entry) => !added.some((next) => next.command === entry.command && next.cwd === entry.cwd),
  );
  const standings = [...kept, ...added].slice(-MAX_STANDINGS);
  return standings.length > 0 ? { ...rest, standings } : rest;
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
        maxRetries,
        checks,
        code,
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
        ...(maxRetries !== undefined ? { maxRetries } : {}),
        ...(checks !== undefined ? { checks } : {}),
        ...(code !== undefined ? { code } : {}),
        ...(testsDecision !== undefined ? { testsDecision } : {}),
        ...(testsUndoFailed !== undefined ? { testsUndoFailed } : {}),
      }));
      const run = next.runs.find((entry) => entry.runId === runId);
      const standings = run === undefined ? [] : standingsAfter(run);
      return standings.length === 0 ? next : withStandings(next, standingsOf(base), standings);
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
  const fromRuns = runs.reduce<OrchestrationThreadVerificationState>(
    (current, run) => withStandings(current, standingsOf(current), standingsAfter(run)),
    withStandings({ ...state, runs }, [], []),
  );
  return withStandings(
    fromRuns,
    standingsOf(fromRuns),
    standingsOf(state).filter((entry) => entry.turnId !== null && keptTurnIds.has(entry.turnId)),
  );
}
