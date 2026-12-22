import {
  CommandId,
  EventId,
  MessageId,
  ThreadId,
  TurnId,
  VerificationRunId,
  type OrchestrationVerificationRun,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  MAX_VERIFICATION_RUNS_PER_THREAD,
  applyVerificationEvent,
  buildManualVerificationFixPrompt,
  buildVerificationRetryPrompt,
  clipVerificationOutputTail,
  existingTestEdits,
  formatVerificationChildReportSuffix,
  hasTerminalVerificationForTurn,
  isVerificationLive,
  pruneVerificationRunsForRevert,
  sidebarVerificationStatusOf,
  type VerificationEvent,
  verificationFailureCause,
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
      scriptName: "Test",
      command: "pnpm test",
      exitCode: 1,
      timedOut: false,
      timeoutSeconds: 120,
      nextAttempt: 1,
      maxRetries: 2,
      outputTail: "AssertionError: expected 1 to be 2",
      passedHereBefore: false,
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
      buildManualVerificationFixPrompt({ ...changedTests, testsDecision: "undone" }),
    ).toContain("I undid your edits to src/a.test.ts.");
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

    expect(finish(started, { failureCause: "unresolved" }).standing?.outcome).toBe("unresolved");
    const undecided = finish(started, { failureCause: "tests_changed" });
    expect(undecided.standing).toBeUndefined();
    const kept = finish(undecided, { status: "passed", failureCause: null, testsDecision: "kept" });
    expect(kept.standing).toMatchObject({ outcome: "passed", command: "pnpm test", cwd: "/repo" });

    const paused = applyVerificationEvent(kept, {
      ...makeEventMeta(2),
      type: "thread.verification-pause-set",
      payload: { threadId: THREAD, paused: true, updatedAt: NOW },
    });
    expect(paused.standing?.outcome).toBe("passed");
    expect(pruneVerificationRunsForRevert(paused, new Set([TURN_1]))?.standing).toBeDefined();
    expect(pruneVerificationRunsForRevert(paused, new Set([TURN_2]))?.standing).toBeUndefined();
    // The newest pass is gone, an older one still counts.
    const newer = { ...paused, standing: { ...paused.standing!, turnId: TURN_2 } };
    expect(pruneVerificationRunsForRevert(newer, new Set([TURN_1]))?.standing).toMatchObject({
      outcome: "passed",
      turnId: TURN_1,
    });
  });
});
