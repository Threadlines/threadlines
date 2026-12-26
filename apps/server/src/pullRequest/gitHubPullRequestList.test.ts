// @effect-diagnostics preferSchemaOverJson:off
import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import { decodeGitHubPullRequestListJson, normalizeCheckStatus } from "./gitHubPullRequestList.ts";

const baseRow = {
  number: 1,
  title: "Add the pull requests page",
  url: "https://github.com/octocat/example-app/pull/1",
  author: { login: "octocat", is_bot: false },
  headRefName: "feature/pull-requests",
  baseRefName: "main",
  state: "OPEN",
  mergedAt: null,
  isDraft: false,
  additions: 12,
  deletions: 3,
  createdAt: "2026-08-30T10:00:00Z",
  updatedAt: "2026-08-31T10:00:00Z",
  reviewDecision: "",
  reviewRequests: [],
  labels: [],
};

function decodeRows(rows: ReadonlyArray<unknown>) {
  const result = decodeGitHubPullRequestListJson(JSON.stringify(rows));
  assert.equal(Result.isSuccess(result), true);
  return Result.isSuccess(result) ? result.success : [];
}

describe("decodeGitHubPullRequestListJson", () => {
  it("resolves the pull request state from state and mergedAt", () => {
    const rows = decodeRows([
      { ...baseRow, number: 1, state: "OPEN", mergedAt: null },
      { ...baseRow, number: 2, state: "OPEN", mergedAt: "2026-08-31T09:00:00Z" },
      { ...baseRow, number: 3, state: "MERGED", mergedAt: null },
      { ...baseRow, number: 4, state: "CLOSED", mergedAt: null },
    ]);

    assert.deepStrictEqual(
      rows.map((row) => [row.number, row.state]),
      [
        [1, "open"],
        [2, "merged"],
        [3, "merged"],
        [4, "closed"],
      ],
    );
  });

  it("waits for a verdict on completed checks with stale or missing conclusions", () => {
    for (const conclusion of ["STALE", null, "UNRECOGNIZED"]) {
      assert.equal(normalizeCheckStatus({ status: "COMPLETED", conclusion }), "pending");
    }
  });

  it("collapses the status check rollup into one word", () => {
    const rows = decodeRows([
      {
        ...baseRow,
        number: 1,
        statusCheckRollup: [
          { status: "COMPLETED", conclusion: "SUCCESS" },
          { status: "COMPLETED", conclusion: "FAILURE" },
          { status: "IN_PROGRESS", conclusion: null },
        ],
      },
      {
        ...baseRow,
        number: 2,
        statusCheckRollup: [
          { status: "COMPLETED", conclusion: "SUCCESS" },
          { status: "IN_PROGRESS", conclusion: null },
        ],
      },
      {
        ...baseRow,
        number: 3,
        statusCheckRollup: [
          { status: "COMPLETED", conclusion: "SUCCESS" },
          { status: "COMPLETED", conclusion: "SKIPPED" },
          { state: "SUCCESS" },
        ],
      },
      { ...baseRow, number: 4, statusCheckRollup: [] },
      { ...baseRow, number: 5 },
    ]);

    assert.deepStrictEqual(
      rows.map((row) => [row.number, row.checksState]),
      [
        [1, "failure"],
        [2, "pending"],
        [3, "success"],
        [4, undefined],
        [5, undefined],
      ],
    );
  });

  it("carries the merge state, merge gate, the author's node id, and no picture of its own", () => {
    const rows = decodeRows([
      { ...baseRow, number: 1, mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" },
      { ...baseRow, number: 2, mergeable: "UNKNOWN", mergeStateStatus: "BEHIND" },
      {
        ...baseRow,
        number: 3,
        author: { login: "dependabot[bot]", is_bot: true, id: "BOT_1" },
        mergeStateStatus: "BLOCKED",
      },
      { ...baseRow, number: 4, mergeStateStatus: "CLEAN" },
    ]);

    assert.deepStrictEqual(
      rows.map((row) => [row.number, row.mergeability, row.mergeGate, row.authorId]),
      [
        [1, "conflicting", undefined, null],
        [2, "unknown", "behind", null],
        [3, undefined, "blocked", "BOT_1"],
        [4, undefined, "clear", null],
      ],
    );
    // `gh pr list --json author` names no picture; the provider resolves it.
    assert.deepStrictEqual(rows[0]?.author, {
      login: "octocat",
      isBot: false,
      avatarUrl: null,
    });
  });

  it("keeps checks with the same name from different workflows and collapses re-runs by timestamp", () => {
    const rows = decodeRows([
      {
        ...baseRow,
        number: 1,
        statusCheckRollup: [
          {
            __typename: "CheckRun",
            name: "test",
            workflowName: "CI",
            status: "COMPLETED",
            conclusion: "FAILURE",
            completedAt: "2026-08-31T09:00:00Z",
          },
          {
            __typename: "CheckRun",
            name: "test",
            workflowName: "CI",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            completedAt: "2026-08-31T09:05:00Z",
          },
          {
            __typename: "CheckRun",
            name: "test",
            workflowName: "Nightly",
            status: "COMPLETED",
            conclusion: "FAILURE",
            completedAt: "2026-08-31T09:01:00Z",
          },
        ],
      },
      {
        ...baseRow,
        number: 2,
        statusCheckRollup: [
          {
            __typename: "CheckRun",
            name: "test",
            workflowName: "CI",
            status: "COMPLETED",
            conclusion: "SUCCESS",
            completedAt: "2026-08-31T09:05:00Z",
          },
          {
            __typename: "CheckRun",
            name: "test",
            workflowName: "CI",
            status: "COMPLETED",
            conclusion: "FAILURE",
            completedAt: "2026-08-31T09:00:00Z",
          },
        ],
      },
    ]);

    assert.deepStrictEqual(
      rows.map((row) => [row.number, row.checksState]),
      [
        [1, "failure"],
        [2, "success"],
      ],
    );
  });

  it("preserves requested team reviewers alongside user review requests", () => {
    const rows = decodeRows([
      {
        ...baseRow,
        number: 1,
        reviewRequests: [
          { __typename: "User", login: "hubot" },
          { __typename: "Team", slug: "core", name: "Core Team" },
        ],
      },
    ]);

    assert.deepStrictEqual(rows[0]?.reviewRequestedLogins, ["hubot"]);
    assert.deepStrictEqual(rows[0]?.reviewRequestedTeams, [{ slug: "core", name: "Core Team" }]);
  });

  it("reads the auto-merge instruction, and says nothing where the CLI did not carry it", () => {
    const rows = decodeRows([
      { ...baseRow, number: 1, autoMergeRequest: { enabledAt: "2026-08-31T10:00:00Z" } },
      { ...baseRow, number: 2, autoMergeRequest: null },
      { ...baseRow, number: 3 },
    ]);

    assert.deepStrictEqual(
      rows.map((row) => [row.number, row.autoMergeEnabled]),
      [
        [1, true],
        [2, false],
        [3, undefined],
      ],
    );
  });

  it("skips a malformed row and keeps the rest", () => {
    const rows = decodeRows([
      { ...baseRow, number: 0 },
      { ...baseRow, number: 7, title: "   " },
      { ...baseRow, number: 8 },
    ]);

    assert.deepStrictEqual(
      rows.map((row) => row.number),
      [8],
    );
  });

  it("decodes mergeCommit.oid into mergeCommitShas for merged rows", () => {
    const rows = decodeRows([
      { ...baseRow, number: 1, state: "MERGED", mergeCommit: { oid: "abc123def456" } },
      { ...baseRow, number: 2, state: "MERGED", mergeCommit: null },
    ]);

    assert.deepStrictEqual(rows[0]?.mergeCommitShas, ["abc123def456"]);
    assert.isUndefined(rows[1]?.mergeCommitShas);
  });

  it("fails only when the payload itself cannot be read", () => {
    assert.equal(Result.isFailure(decodeGitHubPullRequestListJson("not json at all")), true);
  });
});
