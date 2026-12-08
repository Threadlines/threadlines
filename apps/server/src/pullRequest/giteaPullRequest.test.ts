import * as Result from "effect/Result";
import { assert, describe, it } from "@effect/vitest";

import {
  applyGiteaBranchProtectionToChecks,
  buildGiteaCleanMergeMessage,
  buildGiteaConversationComments,
  buildGiteaMergeJson,
  buildGiteaReviewThreads,
  buildGiteaSubmitReviewJson,
  decodeGiteaBranchProtectionJson,
  decodeGiteaBranchProtectionListJson,
  decodeGiteaCombinedStatusJson,
  decodeGiteaCommitsJson,
  decodeGiteaCompareBehindByJson,
  decodeGiteaIssueCommentsJson,
  decodeGiteaPullRequestJson,
  decodeGiteaReactionsJson,
  decodeGiteaRepositoryAccessJson,
  decodeGiteaReviewCommentsJson,
  decodeGiteaReviewerCandidatesJson,
  decodeGiteaReviewsJson,
  decodeGiteaViewerJson,
  deriveGiteaChecksState,
  doesGiteaCommentBelongToPullRequest,
  mergeGiteaRawChecks,
  parseGiteaNextLinkHeader,
  resolveGiteaBranchProtectionForBranch,
  summarizeGiteaReviews,
  toGiteaReactionContent,
} from "./giteaPullRequest.ts";

function expectOk<A, E>(result: Result.Result<A, E>): A {
  if (Result.isFailure(result)) {
    throw new Error(`Expected Ok result, got failure: ${String(result.failure)}`);
  }
  return result.success;
}

describe("giteaPullRequest decoders and builders", () => {
  it("decodes viewer login with username fallback", () => {
    assert.equal(expectOk(decodeGiteaViewerJson(JSON.stringify({ login: "alice" }))), "alice");
    assert.equal(
      expectOk(decodeGiteaViewerJson(JSON.stringify({ login: null, username: "bob" }))),
      "bob",
    );
  });

  it("decodes repository permissions, merge methods, and default branch", () => {
    const allowed = expectOk(
      decodeGiteaRepositoryAccessJson(
        JSON.stringify({
          default_branch: "main",
          allow_merge_commits: true,
          allow_squash_merge: true,
          allow_rebase: false,
          allow_rebase_explicit: false,
          permissions: { admin: false, push: true, pull: true },
        }),
      ),
    );
    assert.deepStrictEqual(allowed, {
      writeAccess: "allowed",
      mergeMethods: ["merge", "squash"],
      defaultBranch: "main",
    });

    const denied = expectOk(
      decodeGiteaRepositoryAccessJson(
        JSON.stringify({
          default_branch: "trunk",
          permissions: { admin: false, push: false, pull: true },
        }),
      ),
    );
    assert.deepStrictEqual(denied, {
      writeAccess: "denied",
      mergeMethods: ["merge", "squash", "rebase"],
      defaultBranch: "trunk",
    });

    const unknown = expectOk(decodeGiteaRepositoryAccessJson(JSON.stringify({})));
    assert.equal(unknown.writeAccess, "unknown");
    assert.deepStrictEqual(unknown.mergeMethods, ["merge", "squash", "rebase"]);
  });

  it("decodes pull request details, deleted refs/pull branch fallback, and cross-repo flags", () => {
    const mergedSameRepo = expectOk(
      decodeGiteaPullRequestJson(
        JSON.stringify({
          number: 42,
          title: "Add Gitea support",
          body: "Details",
          state: "closed",
          draft: false,
          merged: true,
          mergeable: true,
          additions: 120,
          deletions: 15,
          changed_files: 4,
          created_at: "2026-10-01T10:00:00Z",
          updated_at: "2026-10-02T12:00:00Z",
          merged_at: "2026-10-02T11:30:00Z",
          html_url: "https://codeberg.org/alice/widget/pulls/42",
          user: { login: "alice", avatar_url: "https://codeberg.org/avatars/1" },
          head: {
            ref: "refs/pull/42/head",
            label: "feat/gitea",
            sha: "aaaa1111",
            repo_id: 100,
            repo: { full_name: "alice/widget" },
          },
          base: {
            ref: "main",
            label: "main",
            sha: "bbbb2222",
            repo_id: 100,
            repo: { full_name: "alice/widget" },
          },
          labels: [{ name: "bug", color: "#ff00aa" }],
          requested_reviewers: [{ login: "carol" }],
          requested_reviewers_teams: [{ name: "maintainers" }],
        }),
      ),
    );
    assert.isNotNull(mergedSameRepo);
    assert.equal(mergedSameRepo!.state, "merged");
    assert.equal(mergedSameRepo!.headBranch, "feat/gitea");
    assert.equal(mergedSameRepo!.baseBranch, "main");
    assert.equal(mergedSameRepo!.isCrossRepository, false);
    assert.deepStrictEqual(mergedSameRepo!.labels, [{ name: "bug", color: "ff00aa" }]);
    assert.deepStrictEqual(mergedSameRepo!.reviewRequestedLogins, ["carol"]);
    assert.equal(mergedSameRepo!.requestedReviewers.length, 2);

    const forkPr = expectOk(
      decodeGiteaPullRequestJson(
        JSON.stringify({
          number: 43,
          title: "Fork fix",
          state: "open",
          html_url: "https://codeberg.org/alice/widget/pulls/43",
          head: { ref: "main", label: "bob:main", repo_id: 202 },
          base: { ref: "main", label: "main", repo_id: 100 },
        }),
      ),
    );
    assert.isNotNull(forkPr);
    assert.equal(forkPr!.isCrossRepository, true);
  });

  it("merges commit statuses by latest context and applies branch protection required checks", () => {
    const page1 = expectOk(
      decodeGiteaCombinedStatusJson(
        JSON.stringify({
          total_count: 2,
          statuses: [
            {
              id: 1,
              context: "ci/build",
              status: "error",
              description: "Old failure",
              target_url: "https://ci.example.com/1",
              updated_at: "2026-10-01T10:00:00Z",
            },
            {
              id: 2,
              context: "ci/lint",
              status: "warning",
              description: "Running",
              target_url: "javascript:alert(1)",
              updated_at: "2026-10-01T10:05:00Z",
            },
          ],
        }),
      ),
    );
    const page2 = expectOk(
      decodeGiteaCombinedStatusJson(
        JSON.stringify({
          total_count: 2,
          statuses: [
            {
              id: 3,
              context: "ci/build",
              status: "success",
              description: "Passed",
              target_url: "https://ci.example.com/3",
              updated_at: "2026-10-01T10:10:00Z",
            },
          ],
        }),
      ),
    );
    const merged = mergeGiteaRawChecks([page1.checks, page2.checks]);
    assert.deepStrictEqual(merged, [
      {
        id: "3",
        name: "ci/build",
        status: "success",
        description: "Passed",
        url: "https://ci.example.com/3",
      },
      {
        id: "2",
        name: "ci/lint",
        status: "pending",
        description: "Running",
        url: null,
      },
    ]);

    const protection = expectOk(
      decodeGiteaBranchProtectionJson(
        JSON.stringify({
          rule_name: "main",
          enable_status_check: true,
          status_check_contexts: ["ci/build", "ci/e2e", "ci/*", "security/*"],
          block_on_outdated_branch: true,
        }),
      ),
    );
    const annotated = applyGiteaBranchProtectionToChecks(merged, protection);
    assert.deepStrictEqual(annotated, [
      {
        id: "3",
        name: "ci/build",
        status: "success",
        description: "Passed",
        url: "https://ci.example.com/3",
        required: true,
      },
      {
        id: "2",
        name: "ci/lint",
        status: "pending",
        description: "Running",
        url: null,
        required: true,
      },
      {
        name: "ci/e2e",
        status: "pending",
        description: "Waiting for status to be reported",
        url: null,
        required: true,
        expected: true,
      },
      {
        name: "security/*",
        status: "pending",
        description: "Waiting for status to be reported",
        url: null,
        required: true,
        expected: true,
      },
    ]);
    assert.equal(deriveGiteaChecksState(annotated), "pending");
  });

  it("summarizes reviews with stale, dismissed, and pending re-request precedence", () => {
    const reviews = expectOk(
      decodeGiteaReviewsJson(
        JSON.stringify([
          {
            id: 1,
            user: { login: "bob" },
            state: "APPROVED",
            stale: false,
            dismissed: false,
            submitted_at: "2026-10-01T10:00:00Z",
          },
          {
            id: 2,
            user: { login: "carol" },
            state: "REQUEST_CHANGES",
            stale: false,
            dismissed: false,
            submitted_at: "2026-10-01T11:00:00Z",
          },
          {
            id: 3,
            user: { login: "dave" },
            state: "PENDING",
            submitted_at: "2026-10-01T12:00:00Z",
          },
        ]),
      ),
    );
    const summary = summarizeGiteaReviews({
      requestedReviewers: [{ id: "bob", kind: "user", login: "bob", avatarUrl: null }],
      reviews,
    });
    assert.equal(summary.reviewDecision, "changes-requested");
    assert.deepStrictEqual(
      summary.reviewers.map((reviewer) => [reviewer.login, reviewer.state]),
      [
        ["bob", "pending"],
        ["carol", "changes-requested"],
      ],
    );
  });

  it("decodes review comments using position (new) and original_position (old) and groups threads", () => {
    const comments = expectOk(
      decodeGiteaReviewCommentsJson(
        JSON.stringify([
          {
            id: 101,
            body: "Check null case",
            user: { login: "carol" },
            path: "src/app.ts",
            position: 42,
            original_position: 0,
            created_at: "2026-10-01T10:00:00Z",
            resolver: null,
          },
          {
            id: 102,
            body: "Done!",
            user: { login: "alice" },
            path: "src/app.ts",
            position: 42,
            original_position: 0,
            created_at: "2026-10-01T10:05:00Z",
            resolver: { login: "carol" },
          },
          {
            id: 103,
            body: "Why removed?",
            user: { login: "bob" },
            path: "src/old.ts",
            position: 0,
            original_position: 17,
            created_at: "2026-10-01T10:06:00Z",
          },
          {
            id: 104,
            body: "Stale hunk",
            user: { login: "bob" },
            path: "src/old.ts",
            position: 0,
            original_position: 0,
            created_at: "2026-10-01T10:07:00Z",
          },
        ]),
      ),
    );
    const threads = buildGiteaReviewThreads({ comments, viewer: "alice" });
    assert.equal(threads.length, 3);
    assert.deepStrictEqual(
      {
        id: threads[0]!.id,
        path: threads[0]!.path,
        line: threads[0]!.line,
        side: threads[0]!.side,
        isResolved: threads[0]!.isResolved,
        isOutdated: threads[0]!.isOutdated,
        authors: threads[0]!.comments.map((entry) => [entry.author?.login, entry.viewerIsAuthor]),
      },
      {
        id: "gitea-thread:101",
        path: "src/app.ts",
        line: 42,
        side: "right",
        isResolved: true,
        isOutdated: false,
        authors: [
          ["carol", false],
          ["alice", true],
        ],
      },
    );
    assert.equal(threads[1]!.side, "left");
    assert.equal(threads[1]!.line, 17);
    assert.equal(threads[2]!.isOutdated, true);
    assert.equal(threads[2]!.line, null);
  });

  it("verifies issue comment PR ownership and prefixes review summary IDs", () => {
    const issueComments = expectOk(
      decodeGiteaIssueCommentsJson(
        JSON.stringify([
          {
            id: 500,
            body: "Looks good",
            user: { login: "alice" },
            created_at: "2026-10-01T10:00:00Z",
            pull_request_url: "https://git.corp.internal:8443/team/app/pulls/12",
          },
        ]),
      ),
    );
    assert.isTrue(
      doesGiteaCommentBelongToPullRequest(issueComments[0]!, {
        owner: "team",
        repo: "app",
        number: 12,
      }),
    );
    assert.isFalse(
      doesGiteaCommentBelongToPullRequest(issueComments[0]!, {
        owner: "team",
        repo: "app",
        number: 13,
      }),
    );
    assert.isFalse(
      doesGiteaCommentBelongToPullRequest(issueComments[0]!, {
        owner: "other",
        repo: "app",
        number: 12,
      }),
    );

    const reviews = expectOk(
      decodeGiteaReviewsJson(
        JSON.stringify([
          {
            id: 500,
            user: { login: "bob" },
            body: "Ship it",
            state: "APPROVED",
            submitted_at: "2026-10-01T11:00:00Z",
          },
          {
            id: 501,
            user: { login: "carol" },
            body: "",
            state: "COMMENT",
            submitted_at: "2026-10-01T11:05:00Z",
          },
        ]),
      ),
    );
    const conversation = buildGiteaConversationComments({
      issueComments,
      reviews,
      viewer: "alice",
    });
    assert.deepStrictEqual(
      conversation.map((entry) => [entry.id, entry.kind, entry.viewerIsAuthor]),
      [
        ["500", "issue-comment", true],
        ["review:500", "review", false],
      ],
    );
  });

  it("decodes reactions, compare behindBy, Link headers, reviewer candidates, and merge/review payloads", () => {
    const reactions = expectOk(
      decodeGiteaReactionsJson(
        JSON.stringify([
          { content: "+1", user: { login: "alice" } },
          { content: "+1", user: { login: "bob" } },
          { content: "-1", user: { login: "carol" } },
          { content: "rocket", user: { login: "alice" } },
        ]),
        "alice",
      ),
    );
    assert.deepStrictEqual(reactions, [
      { content: "thumbs-up", count: 2, viewerReacted: true },
      { content: "thumbs-down", count: 1, viewerReacted: false },
      { content: "rocket", count: 1, viewerReacted: true },
    ]);
    assert.equal(toGiteaReactionContent("thumbs-up"), "+1");
    assert.equal(toGiteaReactionContent("thumbs-down"), "-1");

    assert.equal(expectOk(decodeGiteaCompareBehindByJson(JSON.stringify({ total_commits: 3 }))), 3);
    assert.equal(
      parseGiteaNextLinkHeader(
        '<https://codeberg.org/api/v1/repos/a/b/pulls?page=2>; rel="next", <https://codeberg.org/api/v1/repos/a/b/pulls?page=5>; rel="last"',
      ),
      "https://codeberg.org/api/v1/repos/a/b/pulls?page=2",
    );

    const candidates = expectOk(
      decodeGiteaReviewerCandidatesJson(
        JSON.stringify([
          { login: "alice", full_name: "Alice Author" },
          { login: "bob", full_name: "Bob Reviewer" },
          { login: "carol", full_name: null },
        ]),
        { authorLogin: "alice", requestedLogins: new Set(["bob"]) },
      ),
    );
    assert.deepStrictEqual(
      candidates.map((entry) => [entry.login, entry.requested]),
      [
        ["bob", true],
        ["carol", false],
      ],
    );

    const commits = expectOk(
      decodeGiteaCommitsJson(
        JSON.stringify([
          {
            sha: "abc123",
            author: { login: "alice" },
            commit: {
              message:
                "Implement feature\n\nBody text\n\nCo-Authored-By: Claude Opus <noreply@anthropic.com>\nCo-Authored-By: Jane Dev <jane@example.com>",
              committer: { date: "2026-10-01T10:00:00Z" },
            },
          },
        ]),
      ),
    );
    const cleanMessage = buildGiteaCleanMergeMessage({
      mergeMethod: "squash",
      number: 12,
      title: "Add widget",
      body: "",
      headBranch: "feat/widget",
      baseBranch: "main",
      commits,
    });
    assert.isNotNull(cleanMessage);
    assert.equal(cleanMessage!.title, "Add widget (#12)");
    assert.notInclude(cleanMessage!.message, "anthropic.com");
    assert.include(cleanMessage!.message, "Jane Dev");

    const mergeJson = JSON.parse(
      buildGiteaMergeJson({
        mergeMethod: "squash",
        deleteBranch: false,
        expectedHeadSha: "abc123",
        cleanMessage,
      }),
    ) as Record<string, unknown>;
    assert.equal(mergeJson["Do"], "squash");
    assert.equal(mergeJson["delete_branch_after_merge"], false);
    assert.equal(mergeJson["head_commit_id"], "abc123");
    assert.equal(mergeJson["MergeTitleField"], "Add widget (#12)");

    const reviewJson = JSON.parse(
      buildGiteaSubmitReviewJson({
        verdict: "approve",
        body: "LGTM",
        commitId: "abc123",
        comments: [
          {
            path: "src/a.ts",
            position: { kind: "added", newLine: 10 },
            body: "Nice",
          },
          {
            path: "src/b.ts",
            position: { kind: "deleted", oldLine: 5 },
            body: "Check removal",
          },
          {
            path: "src/c.ts",
            position: { kind: "context", oldLine: 8, newLine: 9, side: "left" },
            body: "Left context",
          },
        ],
      }),
    ) as Record<string, unknown>;
    assert.equal(reviewJson["event"], "APPROVED");
    assert.equal(reviewJson["commit_id"], "abc123");
    assert.deepStrictEqual(reviewJson["comments"], [
      { path: "src/a.ts", body: "Nice", old_position: 0, new_position: 10 },
      { path: "src/b.ts", body: "Check removal", old_position: 5, new_position: 0 },
      { path: "src/c.ts", body: "Left context", old_position: 8, new_position: 0 },
    ]);
  });

  it("preserves case-sensitive checks, maps skipped as terminal success, matches glob branch rules, omits rebase-merge-only repos, and splits resolved vs new review threads", () => {
    const statuses = expectOk(
      decodeGiteaCombinedStatusJson(
        JSON.stringify({
          total_count: 3,
          statuses: [
            { id: 1, context: "CI/build", status: "failure", updated_at: "2026-10-01T10:00:00Z" },
            { id: 2, context: "ci/build", status: "success", updated_at: "2026-10-01T11:00:00Z" },
            {
              id: 3,
              context: "ci/optional",
              status: "skipped",
              updated_at: "2026-10-01T11:05:00Z",
            },
          ],
        }),
      ),
    );
    const merged = mergeGiteaRawChecks([statuses.checks]);
    assert.deepStrictEqual(
      merged.map((entry) => [entry.name, entry.status]),
      [
        ["CI/build", "failure"],
        ["ci/build", "success"],
        ["ci/optional", "success"],
      ],
    );

    const rules = expectOk(
      decodeGiteaBranchProtectionListJson(
        JSON.stringify([
          {
            rule_name: "release/*",
            enable_status_check: true,
            status_check_contexts: ["ci/*"],
            block_on_outdated_branch: true,
          },
        ]),
      ),
    );
    const matchedRule = resolveGiteaBranchProtectionForBranch(rules, "release/1.2");
    assert.isNotNull(matchedRule);
    assert.equal(matchedRule!.blockOnOutdatedBranch, true);
    assert.isNull(resolveGiteaBranchProtectionForBranch(rules, "main"));

    const explicitRebaseOnly = expectOk(
      decodeGiteaRepositoryAccessJson(
        JSON.stringify({
          allow_merge_commits: true,
          allow_squash_merge: false,
          allow_rebase: false,
          allow_rebase_explicit: true,
        }),
      ),
    );
    assert.deepStrictEqual(explicitRebaseOnly.mergeMethods, ["merge"]);

    const comments = expectOk(
      decodeGiteaReviewCommentsJson(
        JSON.stringify([
          {
            id: 1,
            body: "Old resolved note",
            user: { login: "bob" },
            path: "src/app.ts",
            position: 10,
            original_commit_id: "commit-a",
            created_at: "2026-10-01T10:00:00Z",
            resolver: { login: "bob" },
          },
          {
            id: 2,
            body: "New unresolved note on later commit",
            user: { login: "carol" },
            path: "src/app.ts",
            position: 10,
            original_commit_id: "commit-b",
            created_at: "2026-10-01T11:00:00Z",
            resolver: null,
          },
        ]),
      ),
    );
    const threads = buildGiteaReviewThreads({ comments, viewer: "alice" });
    assert.equal(threads.length, 2);
    assert.equal(threads[0]!.isResolved, true);
    assert.equal(threads[1]!.isResolved, false);
  });
});
