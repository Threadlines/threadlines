// @effect-diagnostics preferSchemaOverJson:off
import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import {
  buildBitbucketReviewThreads,
  decodeBitbucketCommentsJson,
  decodeBitbucketConflictsJson,
  decodeBitbucketDiffStatJson,
  decodeBitbucketKeyedStatusesJson,
  decodeBitbucketPullRequestJson,
  decodeBitbucketPullRequestPageJson,
  decodeBitbucketRepositoryPermissionJson,
  decodeBitbucketStatusesJson,
  deriveBitbucketChecksState,
  deriveBitbucketReviewDecision,
  mergeBitbucketKeyedChecks,
  withPipelineRun,
  partitionBitbucketComments,
} from "./bitbucketPullRequest.ts";

const pullRequest = (overrides: Record<string, unknown>) => ({
  id: 7,
  title: "Tidy the toolbox",
  state: "OPEN",
  source: { branch: { name: "feature/tidy" } },
  destination: { branch: { name: "main" } },
  created_on: "2026-08-30T10:00:00.123456+00:00",
  updated_on: "2026-08-31T10:00:00.123456+00:00",
  links: { html: { href: "https://bitbucket.org/acme/tools/pull-requests/7" } },
  ...overrides,
});

const success = <A>(result: Result.Result<A, unknown>): A => {
  assert.ok(Result.isSuccess(result), "expected the payload to decode");
  return result.success;
};

describe("decodeBitbucketPullRequestPageJson", () => {
  it("normalizes the times, reads the states, and skips a malformed row", () => {
    const page = success(
      decodeBitbucketPullRequestPageJson(
        JSON.stringify({
          values: [
            pullRequest({ id: 1 }),
            pullRequest({ id: 2, state: "DECLINED" }),
            pullRequest({ id: 3, state: "SUPERSEDED" }),
            pullRequest({ id: 4, state: "MERGED" }),
            { id: 5 },
          ],
          next: "https://api.bitbucket.org/2.0/next",
        }),
      ),
    );

    assert.deepStrictEqual(
      page.items.map((row) => [row.number, row.state]),
      [
        [1, "open"],
        [2, "closed"],
        [3, "closed"],
        [4, "merged"],
      ],
    );
    assert.equal(page.items[0]?.createdAt, "2026-08-30T10:00:00.123Z");
    assert.equal(page.next, "https://api.bitbucket.org/2.0/next");
  });

  it("decodes merge_commit.hash into mergeCommitShas", () => {
    const page = success(
      decodeBitbucketPullRequestPageJson(
        JSON.stringify({
          values: [
            pullRequest({ id: 1, state: "MERGED", merge_commit: { hash: "abcdef123456" } }),
            pullRequest({ id: 2, state: "OPEN", merge_commit: null }),
          ],
        }),
      ),
    );

    assert.deepStrictEqual(page.items[0]?.mergeCommitShas, ["abcdef123456"]);
    assert.isUndefined(page.items[1]?.mergeCommitShas);
  });

  it("keeps the reviewers under the uuid a write takes, and reads a vote as a verdict", () => {
    const page = success(
      decodeBitbucketPullRequestPageJson(
        JSON.stringify({
          values: [
            pullRequest({
              reviewers: [
                {
                  uuid: "{abc}",
                  nickname: "hubot",
                  links: { avatar: { href: "https://avatars.example/hubot" } },
                },
                { nickname: "nouuid" },
              ],
              participants: [
                {
                  user: { nickname: "hubot" },
                  state: "changes_requested",
                  participated_on: "2026-08-31T09:00:00+00:00",
                },
                { user: { nickname: "monalisa" }, state: null, approved: false },
              ],
            }),
          ],
        }),
      ),
    );

    assert.deepStrictEqual(page.items[0]?.reviewers, [
      { id: "{abc}", login: "hubot", avatarUrl: "https://avatars.example/hubot" },
    ]);
    assert.deepStrictEqual(
      page.items[0]?.reviews.map((review) => [review.author?.login, review.reviewState]),
      [["hubot", "changes-requested"]],
    );
  });
});

describe("decodeBitbucketCommentsJson", () => {
  it("leaves a line comment out of the conversation and drops deleted and unsent ones", () => {
    const comments = success(
      decodeBitbucketCommentsJson(
        JSON.stringify({
          values: [
            {
              id: 1,
              content: { raw: "Looks good" },
              user: { nickname: "octocat" },
              created_on: "2026-08-31T10:00:00+00:00",
            },
            {
              id: 2,
              content: { raw: "On this line" },
              created_on: "2026-08-31T10:05:00+00:00",
              inline: { path: "a.ts", to: 12 },
            },
            {
              id: 3,
              content: { raw: "Gone" },
              created_on: "2026-08-31T10:10:00+00:00",
              deleted: true,
            },
            {
              id: 4,
              content: { raw: "Draft" },
              created_on: "2026-08-31T10:15:00+00:00",
              pending: true,
            },
          ],
        }),
        "octocat",
      ),
    );

    assert.deepStrictEqual(
      comments.comments.map((comment) => [comment.id, comment.viewerIsAuthor]),
      [["1", true]],
    );
    // Both the remark and the line comment stay unread, so a thread can be built.
    assert.deepStrictEqual(
      comments.entries.map((entry) => entry.id),
      [1, 2],
    );
  });
});

describe("buildBitbucketReviewThreads", () => {
  it("hangs a reply on the line comment it leads back to and reads the side from the line", () => {
    const threads = buildBitbucketReviewThreads(
      [
        {
          id: 1,
          content: { raw: "Removed line" },
          user: { nickname: "hubot" },
          created_on: "2026-08-31T10:00:00+00:00",
          inline: { path: "a.ts", from: 12, outdated: true },
          resolution: { type: "resolution" },
        },
        {
          id: 2,
          content: { raw: "Agreed" },
          user: { nickname: "octocat" },
          created_on: "2026-08-31T10:05:00+00:00",
          parent: { id: 1 },
        },
        {
          id: 3,
          content: { raw: "Added line" },
          created_on: "2026-08-31T10:10:00+00:00",
          inline: { path: "b.ts", to: 4 },
        },
        // A plain remark, which belongs in the conversation rather than a thread.
        { id: 4, content: { raw: "Nice" }, created_on: "2026-08-31T10:15:00+00:00" },
      ],
      "octocat",
    );

    assert.deepStrictEqual(
      threads.map((thread) => [
        thread.id,
        thread.path,
        thread.side,
        thread.line,
        thread.isResolved,
        thread.isOutdated,
        thread.comments.map((comment) => comment.id),
      ]),
      [
        ["1", "a.ts", "left", 12, true, true, ["1", "2"]],
        ["3", "b.ts", "right", 4, false, false, ["3"]],
      ],
    );
    assert.deepStrictEqual(
      threads[0]?.comments.map((comment) => comment.viewerIsAuthor),
      [false, true],
    );
  });
});

describe("decodeBitbucketStatusesJson", () => {
  it("reads the build states and keeps the later run of a repeated key", () => {
    const page = success(
      decodeBitbucketStatusesJson(
        JSON.stringify({
          values: [
            { key: "build", name: "Build", state: "FAILED" },
            { key: "build", name: "Build", state: "SUCCESSFUL" },
            { key: "lint", name: "Lint", state: "INPROGRESS" },
            { key: "docs", name: "Docs", state: "SOMETHING_NEW" },
          ],
        }),
      ),
    );

    assert.deepStrictEqual(
      page.items.map((check) => [check.name, check.status]),
      [
        ["Build", "success"],
        ["Lint", "pending"],
        ["Docs", "skipped"],
      ],
    );
  });
});

describe("decodeBitbucketDiffStatJson", () => {
  it("totals the lines and counts the files", () => {
    assert.deepStrictEqual(
      success(
        decodeBitbucketDiffStatJson(
          JSON.stringify({
            values: [{ lines_added: 4, lines_removed: 1 }, { lines_added: 2 }],
          }),
        ),
      ),
      { additions: 6, deletions: 1, changedFiles: 2, next: null },
    );
  });
});

describe("decodeBitbucketConflictsJson", () => {
  it("reads an empty page as the only statement Bitbucket makes that a merge is clean", () => {
    assert.equal(
      success(decodeBitbucketConflictsJson(JSON.stringify({ values: [] }))),
      "mergeable",
    );
    assert.equal(
      success(decodeBitbucketConflictsJson(JSON.stringify({ values: [{ path: "a.ts" }] }))),
      "conflicting",
    );
  });
});

describe("decodeBitbucketRepositoryPermissionJson", () => {
  it("grants a permission Bitbucket named none of, and refuses a read-only one", () => {
    assert.equal(success(decodeBitbucketRepositoryPermissionJson(JSON.stringify({}))), true);
    assert.equal(
      success(
        decodeBitbucketRepositoryPermissionJson(
          JSON.stringify({ values: [{ permission: "read" }] }),
        ),
      ),
      false,
    );
    assert.equal(
      success(
        decodeBitbucketRepositoryPermissionJson(
          JSON.stringify({ values: [{ permission: "write" }] }),
        ),
      ),
      true,
    );
  });
});

describe("Bitbucket PR automation decoders", () => {
  it("decodes headSha, isCrossRepository, and participant viewerIsAuthor", () => {
    const decoded = success(
      decodeBitbucketPullRequestJson(
        JSON.stringify(
          pullRequest({
            source: {
              branch: { name: "feature/tidy" },
              commit: { hash: "9e0b7a1f3c4d" },
              repository: { full_name: "forker/tools" },
            },
            destination: {
              branch: { name: "main" },
              repository: { full_name: "acme/tools" },
            },
            participants: [
              {
                user: { nickname: "octocat" },
                state: "approved",
                approved: true,
                participated_on: "2026-08-31T09:00:00+00:00",
              },
              {
                user: { nickname: "hubot" },
                state: "changes_requested",
                participated_on: "2026-08-31T09:05:00+00:00",
              },
            ],
          }),
        ),
        "octocat",
      ),
    );

    assert.equal(decoded.headSha, "9e0b7a1f3c4d");
    assert.equal(decoded.isCrossRepository, true);
    assert.deepStrictEqual(
      decoded.reviews.map((review) => [
        review.author?.login,
        review.reviewState,
        review.viewerIsAuthor,
      ]),
      [
        ["octocat", "approved", true],
        ["hubot", "changes-requested", false],
      ],
    );
    assert.equal(deriveBitbucketReviewDecision(decoded.reviews), "changes-requested");
  });

  it("partitions inline replies solely into reviewThreads without duplicating into conversation comments", () => {
    const { comments, reviewThreads } = partitionBitbucketComments(
      [
        {
          id: 10,
          content: { raw: "Top-level feedback" },
          user: { nickname: "hubot" },
          created_on: "2026-08-31T10:00:00+00:00",
        },
        {
          id: 20,
          content: { raw: "Inline root" },
          user: { nickname: "hubot" },
          created_on: "2026-08-31T10:01:00+00:00",
          inline: { path: "src/app.ts", to: 14 },
        },
        {
          id: 21,
          content: { raw: "Reply to inline root without inline.path" },
          user: { nickname: "octocat" },
          created_on: "2026-08-31T10:02:00+00:00",
          parent: { id: 20 },
        },
        {
          id: 22,
          content: { raw: "Nested reply" },
          user: { nickname: "hubot" },
          created_on: "2026-08-31T10:03:00+00:00",
          parent: { id: 21 },
        },
      ],
      "octocat",
    );

    assert.deepStrictEqual(
      comments.map((comment) => comment.id),
      ["10"],
    );
    assert.deepStrictEqual(
      reviewThreads.map((thread) => [thread.id, thread.comments.map((c) => c.id)]),
      [["20", ["20", "21", "22"]]],
    );
  });

  it("merges paginated keyed statuses and derives checksState", () => {
    const page1 = success(
      decodeBitbucketKeyedStatusesJson(
        JSON.stringify({
          values: [
            { key: "ci", name: "CI", state: "FAILED" },
            { key: "lint", name: "Lint", state: "INPROGRESS" },
          ],
          next: "https://api.bitbucket.org/2.0/next",
        }),
      ),
    );
    const page2 = success(
      decodeBitbucketKeyedStatusesJson(
        JSON.stringify({
          values: [{ key: "ci", name: "CI", state: "SUCCESSFUL" }],
        }),
      ),
    );
    const merged = mergeBitbucketKeyedChecks([...page1.items, ...page2.items]);
    assert.deepStrictEqual(
      merged.map((check) => [check.name, check.status]),
      [
        ["CI", "success"],
        ["Lint", "pending"],
      ],
    );
    assert.equal(deriveBitbucketChecksState(merged), "pending");
  });
});

describe("withPipelineRun", () => {
  it("names the pipeline only for an address in the same repository", () => {
    const runOf = (url: string | null) =>
      withPipelineRun({ name: "CI", status: "failure", description: null, url }, "Acme/tools").ci;
    const base = "https://bitbucket.org/acme/tools";
    const run = { runId: "8327", jobId: null };

    assert.deepStrictEqual(runOf(`${base}/pipelines/results/8327`), run);
    assert.deepStrictEqual(runOf(`${base}/addon/pipelines/home#!/results/8327`), run);
    for (const url of [
      null,
      "not an address",
      "https://bitbucket.org/other/tools/pipelines/results/8327",
      "https://bitbucket.org.evil.example/acme/tools/pipelines/results/8327",
      "http://bitbucket.org/acme/tools/pipelines/results/8327",
      `${base}/pipelines/results/8327/steps/1`,
      `${base}/pipelines/results/8327?x=1`,
      `${base}/addon/pipelines/home`,
    ]) {
      assert.isUndefined(runOf(url), String(url));
    }
  });
});
