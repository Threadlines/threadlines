import { assert, it } from "@effect/vitest";

import {
  DEFAULT_NIGHTLY_THRESHOLDS,
  evaluateNightlyDispatch,
  hasActiveReleaseWorkflowRun,
  hasLatestNightlyRunFailedForHead,
  type NightlyDispatchEvaluationInput,
} from "./should-dispatch-nightly.ts";

const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OLDER = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function baseInput(
  overrides?: Partial<NightlyDispatchEvaluationInput>,
): NightlyDispatchEvaluationInput {
  return {
    headSha: HEAD,
    originMainSha: HEAD,
    triggerWorkflow: null,
    triggerHeadSha: null,
    baselineTag: "v0.14.0-nightly.20261208.437",
    unreleasedCommits: 3,
    minutesSinceLastCommit: 45,
    hoursSinceLastRelease: 4,
    hasActiveReleaseRun: false,
    latestNightlyRunForHeadFailed: false,
    ciStatus: "passed",
    force: false,
    thresholds: DEFAULT_NIGHTLY_THRESHOLDS,
    ...overrides,
  };
}

it("skips when checked-out HEAD differs from origin/main", () => {
  const decision = evaluateNightlyDispatch(
    baseInput({ originMainSha: OLDER, unreleasedCommits: 10 }),
  );
  assert.equal(decision.shouldDispatch, false);
  assert.equal(decision.rule, "stale-head");
});

it("skips a CI workflow_run completion when origin/main has already moved on", () => {
  const decision = evaluateNightlyDispatch(
    baseInput({
      triggerWorkflow: "CI",
      triggerHeadSha: OLDER,
      unreleasedCommits: 10,
    }),
  );
  assert.equal(decision.shouldDispatch, false);
  assert.equal(decision.rule, "stale-ci-trigger");
});

it("evaluates current origin/main when triggered by Desktop Release completion", () => {
  const decision = evaluateNightlyDispatch(
    baseInput({
      triggerWorkflow: "Desktop Release",
      triggerHeadSha: OLDER,
      unreleasedCommits: 8,
      minutesSinceLastCommit: 5,
    }),
  );
  assert.equal(decision.shouldDispatch, true);
  assert.equal(decision.rule, "immediate-threshold");
});

it("skips when main has zero unreleased commits", () => {
  const decision = evaluateNightlyDispatch(baseInput({ unreleasedCommits: 0, force: true }));
  assert.equal(decision.shouldDispatch, false);
  assert.equal(decision.rule, "no-new-commits");
});

it("skips when another Desktop Release run is active on main", () => {
  const decision = evaluateNightlyDispatch(
    baseInput({ hasActiveReleaseRun: true, unreleasedCommits: 10, force: true }),
  );
  assert.equal(decision.shouldDispatch, false);
  assert.equal(decision.rule, "release-in-progress");
});

it("backs off when a prior nightly run already failed on the same HEAD", () => {
  const decision = evaluateNightlyDispatch(
    baseInput({ latestNightlyRunForHeadFailed: true, unreleasedCommits: 10 }),
  );
  assert.equal(decision.shouldDispatch, false);
  assert.equal(decision.rule, "prior-failed-head");
});

it("allows manual force dispatch to override prior failure and pending CI, but not failed CI", () => {
  const decision = evaluateNightlyDispatch(
    baseInput({
      latestNightlyRunForHeadFailed: true,
      ciStatus: "pending",
      unreleasedCommits: 1,
      minutesSinceLastCommit: 1,
      force: true,
    }),
  );
  assert.equal(decision.shouldDispatch, true);
  assert.equal(decision.rule, "force");

  const forcedRedCi = evaluateNightlyDispatch(
    baseInput({
      ciStatus: "failed",
      unreleasedCommits: 10,
      force: true,
    }),
  );
  assert.equal(forcedRedCi.shouldDispatch, false);
  assert.equal(forcedRedCi.rule, "ci-failed");
});

it("skips automatic dispatch when CI failed or is still pending", () => {
  const failed = evaluateNightlyDispatch(baseInput({ ciStatus: "failed", unreleasedCommits: 10 }));
  assert.equal(failed.shouldDispatch, false);
  assert.equal(failed.rule, "ci-failed");

  const pending = evaluateNightlyDispatch(
    baseInput({ ciStatus: "pending", unreleasedCommits: 10 }),
  );
  assert.equal(pending.shouldDispatch, false);
  assert.equal(pending.rule, "ci-pending");
});

it("dispatches immediately once commits reach the immediate threshold", () => {
  const decision = evaluateNightlyDispatch(
    baseInput({ unreleasedCommits: 8, minutesSinceLastCommit: 2 }),
  );
  assert.equal(decision.shouldDispatch, true);
  assert.equal(decision.rule, "immediate-threshold");
});

it("waits for quiet window when commits are between quiet and immediate thresholds", () => {
  const tooRecent = evaluateNightlyDispatch(
    baseInput({ unreleasedCommits: 6, minutesSinceLastCommit: 15 }),
  );
  assert.equal(tooRecent.shouldDispatch, false);
  assert.equal(tooRecent.rule, "waiting");

  const quietEnough = evaluateNightlyDispatch(
    baseInput({ unreleasedCommits: 6, minutesSinceLastCommit: 30 }),
  );
  assert.equal(quietEnough.shouldDispatch, true);
  assert.equal(quietEnough.rule, "quiet-threshold");
});

it("dispatches daily catch-up after 20h when quiet, or after 24h even if recently merged", () => {
  const activeAt21h = evaluateNightlyDispatch(
    baseInput({ unreleasedCommits: 2, hoursSinceLastRelease: 21, minutesSinceLastCommit: 10 }),
  );
  assert.equal(activeAt21h.shouldDispatch, false);
  assert.equal(activeAt21h.rule, "waiting");

  const quietAt21h = evaluateNightlyDispatch(
    baseInput({ unreleasedCommits: 2, hoursSinceLastRelease: 21, minutesSinceLastCommit: 35 }),
  );
  assert.equal(quietAt21h.shouldDispatch, true);
  assert.equal(quietAt21h.rule, "daily-catchup");

  const activeAt24h = evaluateNightlyDispatch(
    baseInput({ unreleasedCommits: 2, hoursSinceLastRelease: 24, minutesSinceLastCommit: 5 }),
  );
  assert.equal(activeAt24h.shouldDispatch, true);
  assert.equal(activeAt24h.rule, "daily-catchup");
});

it("detects active runs and ignores failed stable runs for nightly failure backoff", () => {
  assert.equal(
    hasActiveReleaseWorkflowRun([
      { id: 1, status: "completed", conclusion: "success", head_sha: HEAD },
      { id: 2, status: "in_progress", conclusion: null, head_sha: HEAD },
    ]),
    true,
  );
  assert.equal(
    hasActiveReleaseWorkflowRun([
      { id: 1, status: "completed", conclusion: "success", head_sha: HEAD },
    ]),
    false,
  );

  // A failed stable preflight (for example, missing changelog) does not block automatic nightlies.
  assert.equal(
    hasLatestNightlyRunFailedForHead(
      [
        {
          id: 10,
          status: "completed",
          conclusion: "failure",
          head_sha: HEAD,
          display_title: "Desktop Release stable / auto",
          created_at: "2026-12-08T10:00:00Z",
        },
      ],
      HEAD,
    ),
    false,
  );

  // A failed nightly run blocks until a newer nightly run succeeds on the same commit.
  assert.equal(
    hasLatestNightlyRunFailedForHead(
      [
        {
          id: 11,
          status: "completed",
          conclusion: "failure",
          head_sha: HEAD,
          display_title: "Desktop Release nightly / auto",
          created_at: "2026-12-08T10:00:00Z",
        },
      ],
      HEAD,
    ),
    true,
  );
  assert.equal(
    hasLatestNightlyRunFailedForHead(
      [
        {
          id: 11,
          status: "completed",
          conclusion: "failure",
          head_sha: HEAD,
          display_title: "Desktop Release nightly / auto",
          created_at: "2026-12-08T10:00:00Z",
        },
        {
          id: 12,
          status: "completed",
          conclusion: "success",
          head_sha: HEAD,
          display_title: "Desktop Release nightly / auto",
          created_at: "2026-12-08T11:00:00Z",
        },
      ],
      HEAD,
    ),
    false,
  );
});
