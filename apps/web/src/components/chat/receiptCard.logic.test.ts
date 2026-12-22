import {
  type CheckReceipt,
  MessageId,
  type OrchestrationVerificationCheck,
  type OrchestrationVerificationRun,
  ThreadId,
  TurnId,
  VerificationRunId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  checkRowWords,
  namedFiles,
  pullRequestAction,
  receiptNotes,
  receiptVerdict,
} from "./receiptCard.logic";

const NOW = "2026-12-22T10:00:00.000Z";
const RUN_ID = VerificationRunId.make("run-1");

function makeRun(
  overrides: Partial<OrchestrationVerificationRun> = {},
): OrchestrationVerificationRun {
  return {
    runId: RUN_ID,
    turnId: TurnId.make("turn-1"),
    rootTurnId: TurnId.make("turn-1"),
    scriptId: "test",
    scriptName: "Test",
    command: "pnpm test",
    trigger: "auto",
    status: "passed",
    attempt: 0,
    maxRetries: 2,
    startedAt: NOW,
    finishedAt: NOW,
    exitCode: 0,
    timedOut: false,
    code: { tree: "tree-1", headCommit: "abcdef1" },
    ...overrides,
  };
}

const checks = (
  ...statuses: ReadonlyArray<OrchestrationVerificationCheck["status"]>
): ReadonlyArray<OrchestrationVerificationCheck> =>
  statuses.map((status, index) => ({
    scriptId: `check-${index}`,
    scriptName: `Check ${index}`,
    command: `pnpm check-${index}`,
    status,
  }));

function makeReceipt(overrides: Partial<CheckReceipt> = {}): CheckReceipt {
  return {
    threadId: ThreadId.make("thread-1"),
    runId: RUN_ID,
    code: "same",
    changed: null,
    commit: null,
    pullRequest: null,
    ...overrides,
  };
}

const pullRequest = {
  number: 214,
  url: "https://github.com/acme/shop/pull/214",
  match: "exact",
  differing: null,
  comment: null,
  writing: false,
  problem: null,
} as const;

const verdictOf = (
  run: Partial<OrchestrationVerificationRun>,
  receipt: Partial<CheckReceipt> | null = null,
) => receiptVerdict(makeRun(run), receipt === null ? null : makeReceipt(receipt)).text;

describe("receipt card words", () => {
  it("counts the checks of a run and says what comes of a failure", () => {
    const running = { status: "running", finishedAt: undefined } as const;
    expect(verdictOf(running)).toBe("Running");
    expect(verdictOf({ ...running, waitingForSetup: true })).toBe("Waiting for worktree setup");
    expect(verdictOf({ ...running, checks: checks("passed", "running", "waiting") })).toBe(
      "Running 2 of 3",
    );
    expect(verdictOf({ ...running, attempt: 1 })).toBe("Running, retry 1 of 2");
    expect(verdictOf({})).toBe("Check passed");
    expect(verdictOf({ checks: checks("passed", "passed") })).toBe("2 checks passed");

    const failed = { status: "failed", checks: checks("passed", "failed", "passed") } as const;
    expect(verdictOf({ ...failed, willRetry: true })).toBe("1 of 3 checks failed, retrying (1/2)");
    expect(
      verdictOf({ ...failed, willRetry: false, retryMessageId: MessageId.make("message-1") }),
    ).toBe("1 of 3 checks failed, then retried");
    expect(verdictOf({ ...failed, exhaustedReason: "max_retries" })).toBe(
      "1 of 3 checks failed after 2 retries",
    );
    expect(verdictOf({ status: "failed", exitCode: null, timedOut: true })).toBe("Check timed out");
    expect(verdictOf({ status: "failed", exitCode: 127, failureCause: "could_not_start" })).toBe(
      "Check couldn't run",
    );
  });

  it("stops calling a run passed once the code it checked has changed", () => {
    const changed = { code: "changed", changed: { paths: ["a.ts", "b.ts"], count: 2 } } as const;
    expect(verdictOf({}, changed)).toBe("Code changed since");
    // A retry changes files on purpose, and another run's news is not this one's.
    expect(verdictOf({ status: "failed", exitCode: 1, willRetry: true }, changed)).toBe(
      "Check failed, retrying (1/2)",
    );
    expect(verdictOf({}, { ...changed, runId: VerificationRunId.make("run-0") })).toBe(
      "Check passed",
    );
    expect(receiptNotes(makeRun(), makeReceipt(changed))).toEqual([
      expect.objectContaining({ key: "code", files: changed.changed }),
    ]);
    expect(verdictOf({ code: { tree: "t", headCommit: null, disturbedBy: "other_thread" } })).toBe(
      "Code may have changed",
    );
    // Files that changed during the run aren't said to have changed after it.
    const during = { code: { tree: "t", headCommit: null, disturbedBy: "changes" } } as const;
    expect(verdictOf(during, changed)).toBe("Code changed during the run");
    expect(receiptNotes(makeRun(during), makeReceipt(changed))).toEqual([
      expect.objectContaining({
        text: "2 files changed since this started:",
        files: changed.changed,
      }),
    ]);
  });

  it("offers to add results only where they can speak for the pull request", () => {
    const action = (
      overrides: Partial<NonNullable<CheckReceipt["pullRequest"]>>,
      run: Partial<OrchestrationVerificationRun> = {},
    ) =>
      pullRequestAction(
        makeRun(run),
        makeReceipt({ pullRequest: { ...pullRequest, ...overrides } }),
      )?.kind ?? null;
    expect(action({})).toBe("add");
    expect(action({ match: "unknown" })).toBe("add");
    expect(action({ match: "differs" })).toBeNull();
    expect(action({}, { code: undefined })).toBeNull();
    expect(action({ writing: true })).toBe("adding");
    expect(
      action({ match: "differs", comment: { url: null, runId: RUN_ID, outdated: true } }),
    ).toBe("view");

    const differing = { paths: ["a.ts"], count: 1 };
    const notes = receiptNotes(
      makeRun(),
      makeReceipt({ pullRequest: { ...pullRequest, match: "differs", differing } }),
    );
    expect(notes).toEqual([expect.objectContaining({ key: "pull-request", files: differing })]);
  });

  it("tells a check that never ran from one that was stopped", () => {
    const run = makeRun({ status: "cancelled", checks: checks("passed", "running", "waiting") });
    expect(run.checks?.map((check) => checkRowWords(run, check).text)).toEqual([
      "Passed",
      "Stopped",
      "Not run",
    ]);
  });

  it("names three files and counts the rest", () => {
    expect(namedFiles({ paths: ["a", "b", "c", "d"], count: 30 })).toEqual({
      paths: ["a", "b", "c"],
      more: 27,
    });
  });
});
