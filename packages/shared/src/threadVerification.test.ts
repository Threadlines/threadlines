import {
  CommandId,
  EventId,
  MessageId,
  ThreadId,
  TurnId,
  VerificationRunId,
  type OrchestrationVerificationCheck,
  type OrchestrationVerificationRun,
  type ProjectScript,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  cleanupProjectScript,
  keepCleanupScript,
  restoreClearedChecks,
  verifyProjectScripts,
} from "./projectScripts.ts";
import {
  MAX_VERIFICATION_RUNS_PER_THREAD,
  VERIFICATION_UI_OUTPUT_MAX_CHARS,
  applyVerificationEvent,
  buildCheckTrialFixPrompt,
  buildManualVerificationFixPrompt,
  buildVerificationRetryPrompt,
  checkTrialFixPastes,
  clipVerificationOutputTail,
  everyCheckPassed,
  existingTestEdits,
  fitCheckOutputs,
  formatVerificationChildReportSuffix,
  hasTerminalVerificationForTurn,
  isVerificationLive,
  provenCode,
  pruneVerificationRunsForRevert,
  sidebarVerificationStatusOf,
  summarizeChecks,
  type VerificationEvent,
  verificationChecksOf,
  verificationFailureCause,
  verificationStandingFor,
} from "./threadVerification.ts";

const THREAD = ThreadId.make("thread-1");
const TURN_1 = TurnId.make("turn-1");
const TURN_2 = TurnId.make("turn-2");
const RUN_1 = VerificationRunId.make("vrun-1");
const RUN_2 = VerificationRunId.make("vrun-2");
const RETRY_MSG = MessageId.make("msg-retry-1");
const NOW = "2026-12-18T10:00:00.000Z";

function makeRun(
  overrides: Partial<OrchestrationVerificationRun> = {},
): OrchestrationVerificationRun {
  return {
    runId: RUN_1,
    turnId: TURN_1,
    rootTurnId: TURN_1,
    scriptId: "verify",
    scriptName: "Test",
    command: "pnpm test",
    trigger: "auto",
    status: "running",
    attempt: 0,
    maxRetries: 2,
    startedAt: NOW,
    ...overrides,
  };
}

function makeEventMeta(seq: number) {
  return {
    sequence: seq,
    eventId: EventId.make(`evt-${seq}`),
    aggregateKind: "thread" as const,
    aggregateId: THREAD,
    occurredAt: NOW,
    commandId: CommandId.make(`cmd-${seq}`),
    causationEventId: null,
    correlationId: CommandId.make(`cmd-${seq}`),
    metadata: {},
  };
}

describe("threadVerification", () => {
  it("applies lifecycle events and computes live/terminal/sidebar state", () => {
    const started = applyVerificationEvent(null, {
      ...makeEventMeta(1),
      type: "thread.verification-started",
      payload: {
        threadId: THREAD,
        run: makeRun(),
      },
    });

    expect(isVerificationLive(started)).toBe(true);
    expect(hasTerminalVerificationForTurn(started, TURN_1)).toBe(false);
    expect(sidebarVerificationStatusOf(started, TURN_1)).toBe("running");

    const failedWithRetry = applyVerificationEvent(started, {
      ...makeEventMeta(2),
      type: "thread.verification-finished",
      payload: {
        threadId: THREAD,
        runId: RUN_1,
        turnId: TURN_1,
        status: "failed",
        finishedAt: NOW,
        durationMs: 1200,
        exitCode: 1,
        timedOut: false,
        outputTail: "FAIL src/app.test.ts",
        willRetry: true,
        retryMessageId: RETRY_MSG,
        exhaustedReason: null,
      },
    });

    // While retry is in flight, verification stays live and does not show "failed" yet.
    expect(isVerificationLive(failedWithRetry)).toBe(true);
    expect(hasTerminalVerificationForTurn(failedWithRetry, TURN_1)).toBe(false);
    expect(sidebarVerificationStatusOf(failedWithRetry, TURN_1)).toBeNull();

    const retryFailed = applyVerificationEvent(failedWithRetry, {
      ...makeEventMeta(3),
      type: "thread.verification-retry-failed",
      payload: {
        threadId: THREAD,
        runId: RUN_1,
        turnId: TURN_1,
        retryMessageId: RETRY_MSG,
        reason: "provider_failed",
        failedAt: NOW,
      },
    });

    expect(isVerificationLive(retryFailed)).toBe(false);
    expect(hasTerminalVerificationForTurn(retryFailed, TURN_1)).toBe(true);
    expect(sidebarVerificationStatusOf(retryFailed, TURN_1)).toBe("failed");
    expect(sidebarVerificationStatusOf(retryFailed, TURN_2)).toBeNull();
  });

  it("caps stored verification runs at MAX_VERIFICATION_RUNS_PER_THREAD", () => {
    let state = null;
    for (let i = 0; i < MAX_VERIFICATION_RUNS_PER_THREAD + 5; i += 1) {
      state = applyVerificationEvent(state, {
        ...makeEventMeta(i + 1),
        type: "thread.verification-started",
        payload: {
          threadId: THREAD,
          run: makeRun({
            runId: VerificationRunId.make(`vrun-${i}`),
            turnId: TurnId.make(`turn-${i}`),
            status: "passed",
          }),
        },
      });
    }

    expect(state?.runs).toHaveLength(MAX_VERIFICATION_RUNS_PER_THREAD);
    expect(state?.runs[0]?.runId).toBe(VerificationRunId.make("vrun-5"));
    expect(state?.runs.at(-1)?.runId).toBe(
      VerificationRunId.make(`vrun-${MAX_VERIFICATION_RUNS_PER_THREAD + 4}`),
    );
  });

  it("prunes runs belonging to reverted or null turns while keeping retained turns and pause state", () => {
    const manualRun = makeRun({
      runId: VerificationRunId.make("vrun-manual"),
      turnId: null,
      rootTurnId: null,
      trigger: "manual",
      status: "passed",
    });
    const state = {
      paused: true,
      runs: [
        makeRun({ runId: RUN_1, turnId: TURN_1, status: "passed" }),
        makeRun({ runId: RUN_2, turnId: TURN_2, status: "failed" }),
        manualRun,
      ],
    };

    const pruned = pruneVerificationRunsForRevert(state, new Set([TURN_1]));
    expect(pruned?.paused).toBe(true);
    expect(pruned?.runs.map((run) => run.runId)).toEqual([RUN_1]);
  });

  it("clips output tails and formats retry, manual fix, and child report text", () => {
    expect(clipVerificationOutputTail("   ", 100)).toBeNull();
    expect(clipVerificationOutputTail("abcdef", 4)).toBe("... (2 characters truncated)\ncdef");

    const retryPrompt = buildVerificationRetryPrompt({
      checks: [
        {
          scriptName: "Test",
          command: "pnpm test",
          exitCode: 1,
          timedOut: false,
          timeoutSeconds: 120,
          outputTail: "AssertionError: expected 1 to be 2",
          passedHereBefore: false,
        },
      ],
      nextAttempt: 1,
      maxRetries: 2,
    });
    expect(retryPrompt).toContain("may be older than your changes");
    expect(retryPrompt).toContain("auto-retry 1 of 2");
    expect(retryPrompt).toContain("Do not disable, skip, or weaken existing tests");
    expect(retryPrompt).toContain("AssertionError");

    const manualPrompt = buildManualVerificationFixPrompt(
      makeRun({
        status: "failed",
        exitCode: 2,
        timedOut: false,
        outputTail: "Type error in foo.ts",
      }),
    );
    expect(manualPrompt).toContain("failed with exit code 2");
    expect(manualPrompt).toContain("Type error in foo.ts");

    expect(formatVerificationChildReportSuffix(makeRun({ status: "passed" }))).toContain(
      'Verification passed ("Test").',
    );
    expect(
      formatVerificationChildReportSuffix(
        makeRun({ status: "failed", exitCode: 1, outputTail: "boom" }),
      ),
    ).toContain('Verification "Test" failed with exit code 1');
    expect(formatVerificationChildReportSuffix(makeRun({ status: "skipped" }))).toBe("");

    // A pass that rests on edited tests never reads as a plain pass.
    const changedTests = makeRun({
      status: "failed",
      exitCode: 0,
      failureCause: "tests_changed",
      changedTests: [{ path: "src/a.test.ts", turnId: TURN_1 }],
    });
    expect(formatVerificationChildReportSuffix(changedTests)).toContain(
      "passed, but the agent changed existing tests while fixing it: src/a.test.ts",
    );
    expect(
      buildManualVerificationFixPrompt({ ...changedTests, exitCode: 1, testsDecision: "undone" }),
    ).toContain("I undid your edits to src/a.test.ts.");
  });

  it("asks about the commands that didn't pass while checks were set up", () => {
    type Trial = Parameters<typeof buildCheckTrialFixPrompt>[0]["failed"][number];
    const trial = (command: string, result: Partial<Trial["result"]> = {}): Trial => ({
      command,
      result: {
        outcome: "could_not_start",
        durationMs: 600_000,
        outputTail: "exec: corepack: not found",
        uncommittedChanges: false,
        ...result,
      },
    });
    const ask = (...failed: ReadonlyArray<Trial>) =>
      buildCheckTrialFixPrompt({ folder: "/repo", failed });

    const prompt = ask(trial("pnpm run typecheck"));
    expect(prompt).toContain("Command: `pnpm run typecheck`\nFolder: /repo\n");
    expect(prompt).toContain("couldn't be found or started");
    expect(prompt).toContain("```\nexec: corepack: not found\n```");
    expect(prompt).toContain("ask me before you install or change anything outside this project");
    expect(prompt).toContain("a code block that has only the command I should turn on");
    expect(prompt).not.toContain("uncommitted");

    const several = ask(
      trial("pnpm lint", { outcome: "failed", outputTail: "x".repeat(9_000) }),
      trial("pnpm test", {
        outcome: "timed_out",
        outputTail: "42 of 90",
        uncommittedChanges: true,
      }),
      trial("pnpm e2e", { outcome: "failed", outputTail: null }),
    );
    expect(several).toContain("- `pnpm lint`: It failed.\n- `pnpm test`: It was still running");
    expect(several).toContain("still running after 600s");
    expect(several).toContain("Output of `pnpm test`:\n```\n42 of 90\n```");
    expect(several).not.toContain("Output of `pnpm e2e`");
    // Each output, title and all, is what gets marked as not the user's words.
    const pastes = checkTrialFixPastes([
      trial("pnpm lint", { outputTail: "x".repeat(9_000) }),
      trial("pnpm test", { outputTail: "42 of 90" }),
    ]);
    expect(pastes).toHaveLength(2);
    expect(pastes[1]).toBe("Output of `pnpm test`:\n```\n42 of 90\n```");
    for (const paste of pastes) expect(several).toContain(paste);
    expect(several).toContain("Don't discard them.");
    expect(several.length).toBeLessThan(7_000);
  });

  it("counts only edits to tests from before the thread", () => {
    const file = (path: string, kind = "modified", previousPath?: string) => ({
      path,
      kind,
      additions: 1,
      deletions: 1,
      ...(previousPath !== undefined ? { previousPath } : {}),
    });
    const flagged = (
      files: ReadonlyArray<ReturnType<typeof file>>,
      earlierTurns: ReadonlyArray<ReadonlyArray<ReturnType<typeof file>>> = [],
    ) => existingTestEdits({ turnId: TURN_1, files, earlierTurns }).map((entry) => entry.path);

    const tests = [
      "src/app.test.ts",
      "src/__snapshots__/app.ts.snap",
      "tests/fixtures/user.json",
      "vitest.config.ts",
      "api/test_users.py",
      "pkg/store_test.go",
      "app/src/main/LoginTest.kt",
    ];
    expect(flagged(tests.map((path) => file(path)))).toEqual(tests);
    const others = ["src/latest.ts", "src/contest.py", "src/Latest.java", "docs/specs/login.md"];
    expect(flagged(others.map((path) => file(path)))).toEqual([]);

    expect(flagged([file("src/new.test.ts", "add")])).toEqual([]);
    expect(flagged([file("src/app.test.ts", "delete")])).toEqual(["src/app.test.ts"]);
    // Renamed out of the test runner's sight.
    expect(flagged([file("src/app.old.ts", "modified", "src/app.test.ts")])).toEqual([
      "src/app.old.ts",
    ]);
    // The thread's own test, even after it renamed it.
    expect(
      flagged(
        [file("src/b.test.ts")],
        [[file("src/a.test.ts", "add")], [file("src/b.test.ts", "modified", "src/a.test.ts")]],
      ),
    ).toEqual([]);
    expect(flagged([file("src/a.test.ts")], [[file("src/a.test.ts")]])).toEqual(["src/a.test.ts"]);
  });

  it("names what a failed check needs before the agent can help", () => {
    const standing = (outcome: "passed" | "unresolved") => ({
      outcome,
      command: "pnpm test",
      cwd: "/repo",
      turnId: TURN_1,
      at: NOW,
    });
    const cause = (overrides: Partial<Parameters<typeof verificationFailureCause>[0]> = {}) =>
      verificationFailureCause({
        failedToStart: false,
        exitCode: 1,
        outputTail: "FAIL",
        packagesMissing: false,
        setupIncompleteSince: null,
        standing: undefined,
        retryMadeNoEdits: false,
        ...overrides,
      });
    const passed = standing("passed");

    expect(cause()).toBeNull();
    expect(cause({ exitCode: null, failedToStart: true })).toBe("could_not_start");
    expect(cause({ exitCode: null })).toBeNull();
    expect(cause({ exitCode: 127 })).toBe("could_not_start");
    const notFound = { packagesMissing: true, outputTail: "sh: vitest: command not found" };
    expect(cause({ ...notFound, exitCode: 127 })).toBe("packages_missing");
    expect(cause({ ...notFound, standing: passed })).toBe("packages_missing");
    // The check ran without them, so its failure is a real one.
    expect(cause({ packagesMissing: true })).toBeNull();
    expect(cause({ setupIncompleteSince: NOW })).toBe("setup_incomplete");
    // It passed after setup failed, so setup isn't what stops it.
    expect(cause({ setupIncompleteSince: "2026-12-18T09:00:00.000Z", standing: passed })).toBe(
      null,
    );
    expect(cause({ retryMadeNoEdits: true })).toBe("unresolved");
    expect(cause({ retryMadeNoEdits: true, standing: passed })).toBeNull();
    expect(cause({ standing: standing("unresolved") })).toBe("unresolved");
  });

  it("remembers whether the check ever passed in this checkout, until that turn is reverted", () => {
    const finish = (
      state: Parameters<typeof applyVerificationEvent>[0],
      result: Partial<
        Extract<VerificationEvent, { type: "thread.verification-finished" }>["payload"]
      >,
    ) =>
      applyVerificationEvent(state, {
        ...makeEventMeta(1),
        type: "thread.verification-finished",
        payload: {
          threadId: THREAD,
          runId: RUN_1,
          turnId: TURN_1,
          status: "failed",
          finishedAt: NOW,
          durationMs: 10,
          exitCode: 0,
          timedOut: false,
          outputTail: null,
          willRetry: false,
          ...result,
        },
      });
    const started = { paused: false, runs: [makeRun({ cwd: "/repo" })] };

    const standing = (state: Parameters<typeof applyVerificationEvent>[0] | undefined) =>
      verificationStandingFor(state, { command: "pnpm test", cwd: "/repo" });

    const unresolved = { exitCode: 1, failureCause: "unresolved" } as const;
    expect(standing(finish(started, unresolved))?.outcome).toBe("unresolved");
    const undecided = finish(started, { failureCause: "tests_changed" });
    expect(undecided.standings).toBeUndefined();
    const kept = finish(undecided, { status: "passed", failureCause: null, testsDecision: "kept" });
    expect(standing(kept)?.outcome).toBe("passed");
    expect(
      verificationStandingFor(kept, { command: "pnpm test", cwd: "/elsewhere" }),
    ).toBeUndefined();

    const paused = applyVerificationEvent(kept, {
      ...makeEventMeta(2),
      type: "thread.verification-pause-set",
      payload: { threadId: THREAD, paused: true, updatedAt: NOW },
    });
    expect(standing(paused)?.outcome).toBe("passed");
    expect(standing(pruneVerificationRunsForRevert(paused, new Set([TURN_1])))).toBeDefined();
    expect(standing(pruneVerificationRunsForRevert(paused, new Set([TURN_2])))).toBeUndefined();
    // The newest pass is gone, an older one still counts.
    const newer = { ...paused, standings: [{ ...standing(paused)!, turnId: TURN_2 }] };
    expect(standing(pruneVerificationRunsForRevert(newer, new Set([TURN_1])))).toMatchObject({
      outcome: "passed",
      turnId: TURN_1,
    });

    // 0.15.2 kept a single standing.
    const legacy = { paused: false, runs: [], standing: standing(paused)! };
    expect(standing(legacy)?.outcome).toBe("passed");
    const rerun = finish({ ...legacy, ...started }, unresolved);
    expect(rerun.standing).toBeUndefined();
    expect(rerun.standings).toMatchObject([{ outcome: "unresolved" }]);
  });
});

describe("a run of several checks", () => {
  const check = (
    scriptName: string,
    overrides: Partial<OrchestrationVerificationCheck> = {},
  ): OrchestrationVerificationCheck => ({
    scriptId: scriptName.toLowerCase(),
    scriptName,
    command: `pnpm ${scriptName.toLowerCase()}`,
    status: "passed",
    durationMs: 1_000,
    exitCode: 0,
    timedOut: false,
    outputTail: "ok",
    ...overrides,
  });
  const failing = (scriptName: string, overrides: Partial<OrchestrationVerificationCheck> = {}) =>
    check(scriptName, { status: "failed", exitCode: 1, outputTail: "boom", ...overrides });

  it("reads a run without checks as one check", () => {
    const only = (overrides: Partial<OrchestrationVerificationRun>) =>
      verificationChecksOf(makeRun(overrides))[0];
    expect(only({ status: "failed", exitCode: 1 })).toMatchObject({
      scriptName: "Test",
      command: "pnpm test",
      status: "failed",
    });
    expect(only({ status: "running", waitingForSetup: true })?.status).toBe("waiting");
    // The command passed; the run waits on the edited tests.
    const undecided = { status: "failed", exitCode: 0, failureCause: "tests_changed" } as const;
    expect(only(undecided)).toMatchObject({ status: "passed", failureCause: null });
    expect(everyCheckPassed(makeRun(undecided))).toBe(true);
    expect(everyCheckPassed(makeRun({ checks: [check("Lint"), failing("Test")] }))).toBe(false);
  });

  it("keeps what failed in one run's output budget and sums it up for older apps", () => {
    const long = (letter: string) => letter.repeat(20_000);
    const checks = fitCheckOutputs([
      check("Lint", { outputTail: long("l") }),
      failing("Types", { outputTail: "short" }),
      failing("Test", { exitCode: 2, outputTail: `${long("t")}LAST` }),
    ]);
    const summary = summarizeChecks(checks);
    const size = checks.reduce((total, entry) => total + (entry.outputTail?.length ?? 0), 0);
    expect(size + (summary.outputTail?.length ?? 0)).toBeLessThan(
      VERIFICATION_UI_OUTPUT_MAX_CHARS + 200,
    );
    expect(checks[1]?.outputTail).toBe("short");
    expect(checks[2]?.outputTail?.length).toBeGreaterThan(10_000);
    expect(checks[2]?.outputTail).toMatch(/LAST$/);
    expect(summary).toMatchObject({ exitCode: 1, timedOut: false, durationMs: 3_000 });
    expect(summary.outputTail).toContain("Lint: passed\nTypes: failed\nTest: failed\n\nshort");
    expect(summarizeChecks([check("Lint"), check("Test")]).exitCode).toBe(0);
  });

  it("remembers each check on its own", () => {
    const run = makeRun({
      cwd: "/repo",
      status: "failed",
      finishedAt: NOW,
      checks: [check("Lint"), failing("Types", { failureCause: "unresolved" }), failing("Test")],
    });
    const state = pruneVerificationRunsForRevert({ paused: false, runs: [run] }, new Set([TURN_1]));
    const outcome = (command: string) =>
      verificationStandingFor(state, { command, cwd: "/repo" })?.outcome;
    expect(outcome("pnpm lint")).toBe("passed");
    expect(outcome("pnpm types")).toBe("unresolved");
    expect(outcome("pnpm test")).toBeUndefined();
  });

  it("tells the agent and the parent thread about everything that failed", () => {
    const failed = (scriptName: string, passedHereBefore: boolean) => ({
      scriptName,
      command: `pnpm ${scriptName.toLowerCase()}`,
      exitCode: 1,
      timedOut: false,
      timeoutSeconds: 120,
      outputTail: `${scriptName} output`,
      passedHereBefore,
    });
    const prompt = buildVerificationRetryPrompt({
      checks: [failed("Types", true), failed("Test", false)],
      nextAttempt: 1,
      maxRetries: 2,
    });
    expect(prompt).toContain("2 project verification scripts failed (auto-retry 1 of 2):");
    expect(prompt).toContain('- "Types" (`pnpm types`) failed with exit code 1');
    expect(prompt).toContain('Threadlines has not seen "Test" pass in this checkout yet');
    expect(prompt).toContain('Output of "Types":\n```\nTypes output');
    expect(prompt).toContain('Output of "Test":\n```\nTest output');

    const run = makeRun({ status: "failed", checks: [check("Lint"), failing("Types")] });
    expect(buildManualVerificationFixPrompt(run)).toContain(
      'The project verification script "Types" (`pnpm types`) failed with exit code 1.',
    );
    expect(formatVerificationChildReportSuffix(run)).toBe(
      '\n\nVerification "Types" failed with exit code 1:\n\n```\nboom\n```\n\nPassed: "Lint".',
    );
    expect(
      formatVerificationChildReportSuffix({
        ...run,
        checks: [failing("Types"), failing("Test", { exitCode: null, timedOut: true })],
      }),
    ).toContain('Verification "Types" failed with exit code 1; "Test" timed out.');
  });
});

describe("restoreClearedChecks", () => {
  const script = (id: string, overrides: Partial<ProjectScript> = {}): ProjectScript => ({
    id,
    name: id,
    command: `pnpm ${id}`,
    icon: "test",
    runOnWorktreeCreate: false,
    verifyOnTurnEnd: true,
    verifyMaxRetries: 2,
    verifyTimeoutSeconds: 120,
    ...overrides,
  });

  it("undoes what an older app cleared and keeps what someone turned off", () => {
    const before = [script("lint"), script("test"), script("dev", { verifyOnTurnEnd: undefined })];
    const { verifyOnTurnEnd: _cleared, ...clearedByOlderApp } = script("lint");
    const checks = (after: ReadonlyArray<ProjectScript>) =>
      verifyProjectScripts(restoreClearedChecks(before, after)).map((entry) => entry.id);

    expect(checks([clearedByOlderApp, script("test", { command: "vitest" }), before[2]!])).toEqual([
      "lint",
      "test",
    ]);
    const {
      verifyMaxRetries: _retries,
      verifyTimeoutSeconds: _timeout,
      ...off
    } = clearedByOlderApp;
    expect(checks([off, script("test"), before[2]!])).toEqual(["test"]);
  });
});

describe("provenCode", () => {
  const code = { tree: "tree-1", headCommit: "abcdef1" };
  const finished = (overrides: Partial<OrchestrationVerificationRun> = {}) =>
    makeRun({ status: "passed", exitCode: 0, timedOut: false, code, ...overrides });

  it("vouches for code only when every check judged it undisturbed", () => {
    expect(provenCode(finished())).toEqual(code);
    // It failed before the agent came along too, which still says something about the code.
    expect(
      provenCode(finished({ status: "failed", exitCode: 1, failureCause: "unresolved" })),
    ).not.toBeNull();
    expect(
      provenCode(finished({ failureCause: "tests_changed", testsDecision: "kept" })),
    ).not.toBeNull();
    for (const run of [
      finished({ code: undefined }),
      finished({ code: { ...code, disturbedBy: "changes" } }),
      finished({ status: "running" }),
      finished({ status: "cancelled" }),
      finished({ status: "failed", exitCode: null, failureCause: "could_not_start" }),
      finished({ status: "failed", failureCause: "tests_changed" }),
    ]) {
      expect(provenCode(run)).toBeNull();
    }
  });
});

describe("keepCleanupScript", () => {
  const script = (id: string, runOnWorktreeDelete?: boolean): ProjectScript => ({
    id,
    name: id,
    command: `run ${id}`,
    icon: "play",
    runOnWorktreeCreate: false,
    ...(runOnWorktreeDelete !== undefined ? { runOnWorktreeDelete } : {}),
  });
  const kept = (before: ReadonlyArray<ProjectScript>, after: ReadonlyArray<ProjectScript>) =>
    cleanupProjectScript(keepCleanupScript(before, after))?.id;

  it("keeps the cleanup script when an older app saves the scripts without saying", () => {
    const before = [script("dev"), script("stop-db", true)];
    expect(kept(before, [script("dev"), script("stop-db")])).toBe("stop-db");
    // The older app deleted it.
    expect(kept(before, [script("dev")])).toBeUndefined();
  });

  it("does what a newer app says", () => {
    const before = [script("dev", false), script("stop-db", true)];
    expect(kept(before, [script("dev", false), script("stop-db", false)])).toBeUndefined();
    expect(kept(before, [script("dev", true), script("stop-db", false)])).toBe("dev");
  });
});
