// @effect-diagnostics preferSchemaOverJson:off
import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import {
  buildGitHubReviewSubmissionJson,
  buildGitHubAuthoredPullRequestsQuery,
  buildGitHubRepositoryPullRequestsListQuery,
  gitHubAuthoredSearchQuery,
  gitHubPullRequestLookupRequest,
  decodeGitHubAuthoredPullRequestsJson,
  decodeGitHubBranchRulesJson,
  decodeGitHubDetailBaseStateJson,
  decodeGitHubFailedWorkflowRunsPageJson,
  decodeGitHubImmediatelyMergeableJson,
  decodeGitHubOrgTeamsJson,
  decodeGitHubPullRequestConversationJson,
  decodeGitHubPullRequestLookupJson,
  decodeGitHubPullRequestViewedFilesPageJson,
  decodeGitHubReviewerCandidatesJson,
  decodeGitHubSubjectScopeJson,
  resolveFailedGitHubWorkflowRunIds,
} from "./gitHubPullRequestGraphql.ts";

function decoded<A>(result: Result.Result<A, unknown>, subject: string): A {
  if (!Result.isSuccess(result)) {
    return assert.fail(`expected the ${subject} payload to decode`);
  }
  return result.success;
}

const reactionGroup = (content: string, count: number, viewerHasReacted = false) => ({
  content,
  viewerHasReacted,
  users: { totalCount: count },
});

describe("decodeGitHubPullRequestConversationJson", () => {
  it("pins a live thread to its line, lists an outdated one without one, and counts reactions", () => {
    const conversation = decoded(
      decodeGitHubPullRequestConversationJson(
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reactionGroups: [reactionGroup("ROCKET", 2, true), reactionGroup("HEART", 0)],
                reviewThreads: {
                  nodes: [
                    {
                      id: "PRRT_live",
                      isResolved: false,
                      isOutdated: false,
                      path: "src/app.ts",
                      line: 42,
                      diffSide: "RIGHT",
                      comments: {
                        nodes: [
                          {
                            id: "PRRC_1",
                            author: { login: "hubot", avatarUrl: "https://avatars.example/u/2" },
                            body: "This reads twice.",
                            createdAt: "2026-08-30T10:00:00Z",
                            url: "https://github.com/octocat/example-app/pull/12#discussion_r1",
                            viewerDidAuthor: false,
                            reactionGroups: [reactionGroup("THUMBS_UP", 1, true)],
                          },
                        ],
                      },
                    },
                    {
                      id: "PRRT_outdated",
                      isResolved: true,
                      isOutdated: true,
                      path: "src/old.ts",
                      line: null,
                      diffSide: "LEFT",
                      comments: {
                        nodes: [
                          {
                            id: "PRRC_2",
                            author: null,
                            body: "Gone now.",
                            createdAt: "2026-08-29T10:00:00Z",
                            url: null,
                            viewerDidAuthor: true,
                            reactionGroups: [],
                          },
                        ],
                      },
                    },
                    // A thread with nothing said in it is not a card to render.
                    {
                      id: "PRRT_empty",
                      path: "src/empty.ts",
                      line: 1,
                      comments: { nodes: [] },
                    },
                  ],
                },
                comments: {
                  nodes: [
                    {
                      id: "IC_1",
                      viewerDidAuthor: true,
                      author: { login: "octocat", avatarUrl: "https://avatars.example/u/1" },
                      reactionGroups: [reactionGroup("EYES", 3)],
                    },
                  ],
                },
                reviews: { nodes: [{ id: "PRR_1", viewerDidAuthor: false, reactionGroups: [] }] },
              },
            },
          },
        }),
      ),
      "conversation",
    );

    assert.deepStrictEqual(conversation.reactions, [
      { content: "rocket", count: 2, viewerReacted: true },
    ]);
    assert.deepStrictEqual(
      conversation.reviewThreads.map((thread) => [
        thread.id,
        thread.line,
        thread.side,
        thread.isOutdated,
      ]),
      [
        ["PRRT_live", 42, "right", false],
        ["PRRT_outdated", null, "left", true],
      ],
    );
    assert.deepStrictEqual(conversation.reviewThreads[0]?.comments[0]?.reactions, [
      { content: "thumbs-up", count: 1, viewerReacted: true },
    ]);
    assert.deepStrictEqual(conversation.reviewThreads[0]?.comments[0]?.author, {
      login: "hubot",
      isBot: false,
      avatarUrl: "https://avatars.example/u/2",
    });
    assert.equal(conversation.reviewThreads[1]?.comments[0]?.viewerIsAuthor, true);
    // The JSON read names no picture, so the conversation carries the author
    // GraphQL answered with alongside the reactions.
    assert.deepStrictEqual(conversation.annotationsByCommentId.get("IC_1"), {
      reactions: [{ content: "eyes", count: 3, viewerReacted: false }],
      viewerIsAuthor: true,
      author: { login: "octocat", isBot: false, avatarUrl: "https://avatars.example/u/1" },
    });
    assert.deepStrictEqual(conversation.annotationsByCommentId.get("PRR_1"), {
      reactions: [],
      viewerIsAuthor: false,
      author: null,
    });
  });
});

describe("decodeGitHubDetailBaseStateJson", () => {
  const baseState = (pullRequest: unknown) =>
    decoded(
      decodeGitHubDetailBaseStateJson(JSON.stringify({ data: { repository: { pullRequest } } })),
      "detail base state",
    );

  it("counts the commits the base is ahead by", () => {
    assert.deepStrictEqual(baseState({ baseRef: { compare: { behindBy: 7 } } }), { behindBy: 7 });
  });

  it("reads a comparison the host would not make as unknown", () => {
    assert.deepStrictEqual(baseState({ baseRef: null }), { behindBy: null });
  });

  it("names the queue on a guarded base, and where this pull request sits in it", () => {
    assert.deepStrictEqual(
      baseState({
        baseRef: { compare: { behindBy: 2 } },
        isMergeQueueEnabled: true,
        isInMergeQueue: true,
        mergeQueueEntry: { position: 3 },
      }),
      { behindBy: 2, mergeQueue: { position: 3 } },
    );
  });

  it("keeps the queue but no place in it while the pull request has not joined", () => {
    assert.deepStrictEqual(
      baseState({
        baseRef: { compare: { behindBy: 0 } },
        isMergeQueueEnabled: true,
        isInMergeQueue: false,
        mergeQueueEntry: null,
      }),
      { behindBy: 0, queueUnsettled: true, mergeQueue: { position: null } },
    );
  });

  it("says nothing about a queue where the host named no queue fields at all", () => {
    assert.deepStrictEqual(baseState({ baseRef: { compare: { behindBy: 1 } } }), { behindBy: 1 });
    assert.deepStrictEqual(baseState({ isMergeQueueEnabled: false }), {
      behindBy: null,
      mergeQueue: null,
    });
  });

  const outOfQueue = { isMergeQueueEnabled: true, isInMergeQueue: false, mergeQueueEntry: null };
  const removed = (reason: string) => ({
    __typename: "RemovedFromMergeQueueEvent",
    id: "RFMQE_1",
    createdAt: "2026-09-22T23:16:04Z",
    reason,
    beforeCommit: {
      statusCheckRollup: {
        contexts: {
          nodes: [
            { name: "Browser Test", status: "COMPLETED", conclusion: "SUCCESS" },
            {
              name: "Format, Lint, Typecheck, Test, Build",
              status: "COMPLETED",
              conclusion: "FAILURE",
              detailsUrl: "https://github.com/acme/widgets/actions/runs/1/job/2",
            },
            { context: "Vercel", state: "SUCCESS", targetUrl: "https://vercel.com/acme" },
          ],
        },
      },
    },
  });

  it("names what failed in the queue's own run when the queue gave the pull request back", () => {
    assert.deepStrictEqual(
      baseState({ ...outOfQueue, timelineItems: { nodes: [removed("failed_checks")] } }),
      {
        behindBy: null,
        queueExitId: "RFMQE_1",
        mergeQueue: {
          position: null,
          removal: {
            id: "RFMQE_1",
            removedAt: "2026-09-22T23:16:04Z",
            failedChecks: [
              {
                name: "Format, Lint, Typecheck, Test, Build",
                status: "failure",
                description: null,
                url: "https://github.com/acme/widgets/actions/runs/1/job/2",
              },
            ],
          },
        },
      },
    );
  });

  it("reports a manual queue exit without creating an auto-fix failure", () => {
    assert.deepStrictEqual(
      baseState({ ...outOfQueue, timelineItems: { nodes: [removed("manual")] } }),
      { behindBy: null, queueExitId: "RFMQE_1", mergeQueue: { position: null } },
    );
  });

  it("reports no removal once it merged, or joined the queue again", () => {
    // Every merge ends with a removal of its own, whose reason is `merged`.
    assert.deepStrictEqual(
      baseState({ ...outOfQueue, timelineItems: { nodes: [removed("merged")] } }),
      { behindBy: null, queueUnsettled: true, mergeQueue: { position: null } },
    );
    assert.deepStrictEqual(
      baseState({
        ...outOfQueue,
        timelineItems: { nodes: [{ __typename: "AddedToMergeQueueEvent" }] },
      }),
      { behindBy: null, mergeQueue: { position: null } },
    );
  });
  it("reports viewerCanUpdateBranch and unresolved thread count with pagination info", () => {
    assert.deepStrictEqual(
      baseState({
        viewerCanUpdateBranch: true,
        baseRef: { compare: { behindBy: 4 } },
        reviewThreads: {
          pageInfo: { hasNextPage: true, endCursor: "cursor-2" },
          nodes: [{ isResolved: false }, { isResolved: true }, { isResolved: false }],
        },
      }),
      {
        behindBy: 4,
        viewerCanUpdateBranch: true,
        unresolvedThreadCount: 2,
        unresolvedThreadsPageInfo: { hasNextPage: true, endCursor: "cursor-2" },
      },
    );
  });
});

describe("decodeGitHubBranchRulesJson", () => {
  it("unions classic branchProtectionRule and refUpdateRule requirements", () => {
    const rules = decoded(
      decodeGitHubBranchRulesJson(
        JSON.stringify({
          data: {
            repository: {
              ref: {
                branchProtectionRule: {
                  requiresStrictStatusChecks: true,
                  requiresConversationResolution: false,
                  requiredStatusChecks: [
                    { context: "Release Smoke", app: { slug: "github-actions" } },
                    { context: "Browser Test", app: { slug: "github-actions" } },
                  ],
                },
                refUpdateRule: {
                  requiredStatusCheckContexts: ["Browser Test", "Security Scan"],
                  requiresConversationResolution: true,
                },
              },
            },
          },
        }),
        ["main"],
      ),
      "branch rules",
    );

    assert.deepStrictEqual(rules.get("main"), {
      requiresUpToDateBranch: true,
      requiresConversationResolution: true,
      requiredStatusChecks: [
        { context: "Release Smoke", appSlug: "github-actions" },
        { context: "Browser Test", appSlug: "github-actions" },
        { context: "Security Scan", appSlug: null },
      ],
    });
  });
});

describe("decodeGitHubImmediatelyMergeableJson", () => {
  const readiness = (pullRequest: unknown) =>
    decoded(
      decodeGitHubImmediatelyMergeableJson(
        JSON.stringify({ data: { repository: { pullRequest } } }),
      ),
      "auto-merge readiness",
    );

  it("reports a green pull request on an unguarded base as one that merges now", () => {
    assert.equal(readiness({ mergeStateStatus: "CLEAN", isMergeQueueEnabled: false }), true);
    assert.equal(readiness({ mergeStateStatus: "BLOCKED", isMergeQueueEnabled: false }), false);
  });

  it("never reports one on a queued base, where arming means joining the queue", () => {
    assert.equal(readiness({ mergeStateStatus: "CLEAN", isMergeQueueEnabled: true }), false);
  });

  it("treats a status the host would not name as one that waits", () => {
    assert.equal(readiness({}), false);
  });
});

describe("decodeGitHubReviewerCandidatesJson", () => {
  it("marks whoever has been asked, keeps teams, and drops the author", () => {
    const list = decoded(
      decodeGitHubReviewerCandidatesJson(
        JSON.stringify({
          data: {
            repository: {
              assignableUsers: {
                nodes: [
                  { login: "octocat", name: "Mona" },
                  { login: "hubot", name: "Hubot" },
                  { login: "monalisa", name: null },
                ],
              },
              pullRequest: {
                author: { login: "octocat" },
                reviewRequests: {
                  nodes: [
                    { requestedReviewer: { login: "hubot", name: "Hubot" } },
                    { requestedReviewer: { slug: "core", name: "Core team" } },
                  ],
                },
              },
            },
          },
        }),
      ),
      "reviewer candidates",
    );

    assert.deepStrictEqual(
      list.candidates.map((candidate) => [
        candidate.id,
        candidate.kind,
        candidate.name,
        candidate.requested,
      ]),
      [
        ["hubot", "user", "Hubot", true],
        ["core", "team", "Core team", true],
        ["monalisa", "user", null, false],
      ],
    );
  });
});

describe("decodeGitHubSubjectScopeJson", () => {
  it("accepts a subject on this pull request and refuses one from elsewhere", () => {
    const scope = (nodePullRequestId: string) =>
      decoded(
        decodeGitHubSubjectScopeJson(
          JSON.stringify({
            data: {
              repository: { pullRequest: { id: "PR_here" } },
              node: { id: "IC_1", pullRequest: { id: nodePullRequestId } },
            },
          }),
        ),
        "subject scope",
      );

    assert.equal(scope("PR_here"), true);
    assert.equal(scope("PR_elsewhere"), false);
  });

  it("refuses a subject the host could not find at all", () => {
    assert.equal(
      decoded(
        decodeGitHubSubjectScopeJson(
          JSON.stringify({
            data: { repository: { pullRequest: { id: "PR_here" } }, node: null },
          }),
        ),
        "subject scope",
      ),
      false,
    );
  });
});

describe("GitHub list query budgets", () => {
  it("bounds exclusions and ignores malformed or oversized repository names", () => {
    const query = gitHubAuthoredSearchQuery({
      state: "closed",
      excludeRepositories: [
        "x/y is:open",
        "owner/" + "x".repeat(240),
        "Owner/Repo0",
        ...Array.from({ length: 9 }, (_, index) => "owner/repo" + index),
      ],
    });
    assert.equal(
      query,
      "is:pr author:@me is:closed is:unmerged -repo:Owner/Repo0 -repo:owner/repo1 -repo:owner/repo2 -repo:owner/repo3 -repo:owner/repo4",
    );
    const long = gitHubAuthoredSearchQuery({
      state: "open",
      excludeRepositories: Array.from({ length: 5 }, (_, i) => "owner/" + "x".repeat(90) + i),
    });
    assert.isAtMost(long.length, 256);
    assert.lengthOf(long.match(/-repo:/g) ?? [], 2);
  });

  it("keeps checks and queue timelines on open rows only", () => {
    for (const build of [
      buildGitHubAuthoredPullRequestsQuery,
      buildGitHubRepositoryPullRequestsListQuery,
    ]) {
      for (const state of ["merged", "closed"] as const) {
        const query = build(state);
        assert.include(query, "viewer { login }");
        assert.notMatch(
          query,
          /commits\(|statusCheckRollup|timelineItems|isInMergeQueue|headRefOid/,
        );
        assert.match(query, /labels\(first:/);
        assert.include(query, "reviewDecision");
      }
      const open = build("open");
      assert.include(open, "statusCheckRollup");
      assert.include(open, "timelineItems");
    }
    const open = buildGitHubRepositoryPullRequestsListQuery("open");
    assert.include(open, "contexts(first: 100)");
    assert.include(open, "detailsUrl");
    assert.include(open, "headRefOid");
    assert.include(buildGitHubRepositoryPullRequestsListQuery("merged"), "mergeCommit { oid }");
    const request = gitHubPullRequestLookupRequest({
      owner: "test",
      name: "repo",
      numbers: [1],
      branches: [],
    });
    assert.notInclude(request.query, "defaultBranchRef");
    assert.notInclude(request.query, "isCrossRepository");
    assert.include(request.query, "isInMergeQueue");
  });
});

describe("decodeGitHubAuthoredPullRequestsJson", () => {
  const node = (overrides: Record<string, unknown>) => ({
    number: 12,
    title: "Teach the runner to wait",
    url: "https://github.com/openai/codex/pull/12",
    isDraft: false,
    state: "OPEN",
    mergedAt: null,
    createdAt: "2026-08-30T10:00:00Z",
    updatedAt: "2026-08-31T10:00:00Z",
    headRefName: "fix/waiting",
    baseRefName: "main",
    additions: 8,
    deletions: 2,
    mergeable: "CONFLICTING",
    reviewDecision: "CHANGES_REQUESTED",
    author: { login: "octocat", avatarUrl: "https://avatars.example/u/1" },
    repository: { nameWithOwner: "openai/codex" },
    labels: { nodes: [{ name: "bug", color: "d73a4a" }] },
    reviewRequests: { nodes: [{ requestedReviewer: { login: "hubot" } }] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
    autoMergeRequest: { enabledAt: "2026-08-31T09:00:00Z" },
    ...overrides,
  });

  it("keeps authored pull requests armed while queued without an auto-merge request and reads mergeStateStatus", () => {
    const rows = decoded(
      decodeGitHubAuthoredPullRequestsJson(
        JSON.stringify({
          data: {
            search: {
              nodes: [
                node({ autoMergeRequest: null, isInMergeQueue: true, mergeStateStatus: "BEHIND" }),
                node({
                  autoMergeRequest: null,
                  isInMergeQueue: false,
                  mergeStateStatus: "CLEAN",
                  isMergeQueueEnabled: true,
                }),
                node({
                  autoMergeRequest: null,
                  isMergeQueueEnabled: true,
                  timelineItems: { nodes: [{ reason: "failed_checks" }] },
                }),
              ],
            },
          },
        }),
      ),
      "authored search",
    );
    assert.deepStrictEqual(
      rows.map((row) => [row.autoMergeEnabled, row.mergeGate, row.mergeQueueStatus]),
      [
        [true, "behind", "queued"],
        [false, "clear", "enabled"],
        [false, undefined, "failed"],
      ],
    );
  });

  it("reads a search node as a list row that names its own repository", () => {
    const rows = decoded(
      decodeGitHubAuthoredPullRequestsJson(
        JSON.stringify({ data: { search: { nodes: [node({})] } } }),
      ),
      "authored search",
    );

    assert.deepStrictEqual(rows, [
      {
        number: 12,
        title: "Teach the runner to wait",
        url: "https://github.com/openai/codex/pull/12",
        // The search selects the picture, so no row needs looking up.
        author: { login: "octocat", isBot: false, avatarUrl: "https://avatars.example/u/1" },
        authorId: null,
        headBranch: "fix/waiting",
        baseBranch: "main",
        state: "open",
        isDraft: false,
        additions: 8,
        deletions: 2,
        createdAt: "2026-08-30T10:00:00Z",
        updatedAt: "2026-08-31T10:00:00Z",
        settledAt: null,
        reviewRequestedLogins: ["hubot"],
        reviewDecision: "changes-requested",
        checksState: "failure",
        mergeability: "conflicting",
        autoMergeEnabled: true,
        labels: [{ name: "bug", color: "d73a4a" }],
        repository: "openai/codex",
      },
    ]);
  });

  it("collapses the rollup the search reports into the word a row shows", () => {
    const checksState = (state: string | null) =>
      decoded(
        decodeGitHubAuthoredPullRequestsJson(
          JSON.stringify({
            data: {
              search: {
                nodes: [
                  node({
                    commits: {
                      nodes: [{ commit: { statusCheckRollup: state === null ? null : { state } } }],
                    },
                  }),
                ],
              },
            },
          }),
        ),
        "authored search",
      )[0]?.checksState;

    assert.equal(checksState("SUCCESS"), "success");
    assert.equal(checksState("ERROR"), "failure");
    assert.equal(checksState("EXPECTED"), "pending");
    // A pull request with no checks at all says nothing about them.
    assert.equal(checksState(null), undefined);
  });

  it("reads the viewer's rights on the repository the row is on", () => {
    const viewerCanWrite = (permission: string | null) =>
      decoded(
        decodeGitHubAuthoredPullRequestsJson(
          JSON.stringify({
            data: {
              search: {
                nodes: [
                  node({
                    repository: { nameWithOwner: "openai/codex", viewerPermission: permission },
                  }),
                ],
              },
            },
          }),
        ),
        "authored search",
      )[0]?.viewerCanWrite;

    assert.equal(viewerCanWrite("ADMIN"), true);
    assert.equal(viewerCanWrite("MAINTAIN"), true);
    assert.equal(viewerCanWrite("WRITE"), true);
    assert.equal(viewerCanWrite("TRIAGE"), false);
    assert.equal(viewerCanWrite("READ"), false);
    // A search that names no permission is not an answer either way.
    assert.equal(viewerCanWrite(null), undefined);
  });

  it("drops a search hit that is not a pull request", () => {
    const rows = decoded(
      decodeGitHubAuthoredPullRequestsJson(
        // `type: ISSUE` answers with issues too, which match no field the
        // fragment asks for and arrive as empty nodes.
        JSON.stringify({ data: { search: { nodes: [{}, node({})] } } }),
      ),
      "authored search",
    );

    assert.deepStrictEqual(
      rows.map((row) => row.number),
      [12],
    );
  });
});

describe("decodeGitHubPullRequestLookupJson", () => {
  const node = (number: number, state: string, isCrossRepository = false) => ({
    number,
    title: `Pull request ${number}`,
    url: `https://github.com/octocat/example-app/pull/${number}`,
    headRefName: "main",
    baseRefName: "release",
    state,
    isDraft: false,
    additions: 1,
    deletions: 0,
    createdAt: "2026-10-01T10:00:00Z",
    updatedAt: "2026-10-02T10:00:00Z",
    mergedAt: state === "MERGED" ? "2026-10-02T10:00:00Z" : null,
    closedAt: state === "OPEN" ? null : "2026-10-02T10:00:00Z",
    isCrossRepository,
    isInMergeQueue: false,
    autoMergeRequest: null,
  });
  const page = (nodes: ReadonlyArray<unknown>, hasNextPage = false) => ({
    pageInfo: { hasNextPage },
    nodes,
  });

  it("keeps the head commit and explicit repository ownership of a branch answer", () => {
    const request = { owner: "octocat", name: "example-app", numbers: [], branches: ["main"] };
    assert.include(gitHubPullRequestLookupRequest(request).query, "headRefOid");
    const lookup = decoded(
      decodeGitHubPullRequestLookupJson(
        JSON.stringify({
          data: {
            repository: {
              bo0: page([{ ...node(13, "OPEN"), headRefOid: "abc" }]),
              bs0: page([]),
            },
          },
        }),
        request,
      ),
      "lookup",
    );
    assert.include(lookup.branches.get("main"), {
      headSha: "abc",
      baseBranch: "release",
      isCrossRepository: false,
    });
  });

  it("reads past history on the default branch and never calls a crowded page empty", () => {
    const lookup = decoded(
      decodeGitHubPullRequestLookupJson(
        JSON.stringify({
          data: {
            repository: {
              defaultBranchRef: { name: "main" },
              // The default branch: a merge from it is history, not the thread's.
              bo0: page([]),
              bs0: page([node(12, "MERGED")]),
              // Only forks' open pull requests on this page, and more past it:
              // one of those could be this repository's, so the settled one
              // does not answer for the branch.
              bo1: page([node(13, "OPEN", true)], true),
              bs1: page([node(11, "MERGED")]),
            },
          },
        }),
        { numbers: [], branches: ["main", "shared-name"] },
      ),
      "lookup",
    );

    assert.isNull(lookup.branches.get("main"));
    assert.isFalse(lookup.branches.has("shared-name"));
  });
});

describe("decodeGitHubPullRequestViewedFilesPageJson", () => {
  it("maps GitHub viewerViewedState values and pagination cursor", () => {
    const page = decoded(
      decodeGitHubPullRequestViewedFilesPageJson(
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                id: "PR_node_42",
                files: {
                  nodes: [
                    { path: "src/a.ts", viewerViewedState: "VIEWED" },
                    { path: "src/b.ts", viewerViewedState: "DISMISSED" },
                    { path: "src/c.ts", viewerViewedState: "UNVIEWED" },
                  ],
                  pageInfo: {
                    hasNextPage: true,
                    endCursor: "cursor-1",
                  },
                },
              },
            },
          },
        }),
      ),
      "viewed files page",
    );

    assert.deepStrictEqual(page, {
      pullRequestId: "PR_node_42",
      files: [
        { path: "src/a.ts", state: "viewed" },
        { path: "src/b.ts", state: "dismissed" },
        { path: "src/c.ts", state: "unviewed" },
      ],
      hasNextPage: true,
      endCursor: "cursor-1",
    });
  });
});

describe("decodeGitHubOrgTeamsJson", () => {
  it("decodes unique org teams as unrequested team candidates", () => {
    const teams = decoded(
      decodeGitHubOrgTeamsJson(
        JSON.stringify({
          data: {
            repository: {
              owner: {
                teams: {
                  nodes: [
                    { slug: "core", name: "Core", avatarUrl: "https://avatars/core" },
                    { slug: "CORE", name: "Duplicate", avatarUrl: null },
                    { slug: "infra", name: null, avatarUrl: null },
                  ],
                },
              },
            },
          },
        }),
      ),
      "org teams",
    );

    assert.deepStrictEqual(teams, [
      {
        id: "core",
        kind: "team",
        login: "core",
        name: "Core",
        avatarUrl: "https://avatars/core",
        requested: false,
      },
      {
        id: "infra",
        kind: "team",
        login: "infra",
        name: null,
        avatarUrl: null,
        requested: false,
      },
    ]);
  });
});

describe("buildGitHubReviewSubmissionJson", () => {
  it("includes commit_id when pinning inline review comments to a viewed patch", () => {
    const payload = JSON.parse(
      buildGitHubReviewSubmissionJson({
        verdict: "comment",
        body: "Looks good",
        commitId: "deadbeef1234",
        comments: [
          { path: "src/app.ts", position: { kind: "added", newLine: 10 }, body: "Check this." },
        ],
      }),
    );

    assert.strictEqual(payload.commit_id, "deadbeef1234");
    assert.strictEqual(payload.event, "COMMENT");
    assert.strictEqual(payload.comments.length, 1);
  });
});

describe("resolveFailedGitHubWorkflowRunIds", () => {
  it("deduplicates failing workflow runs and ignores failures superseded by a later pass", () => {
    const page = decoded(
      decodeGitHubFailedWorkflowRunsPageJson(
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          contexts: {
                            pageInfo: { hasNextPage: false, endCursor: null },
                            nodes: [
                              {
                                __typename: "CheckRun",
                                name: "test",
                                status: "COMPLETED",
                                conclusion: "FAILURE",
                                completedAt: "2026-08-31T10:00:00Z",
                                checkSuite: {
                                  workflowRun: { databaseId: 101, workflow: { name: "CI" } },
                                },
                              },
                              {
                                __typename: "CheckRun",
                                name: "test",
                                status: "COMPLETED",
                                conclusion: "SUCCESS",
                                completedAt: "2026-08-31T10:05:00Z",
                                checkSuite: {
                                  workflowRun: { databaseId: 102, workflow: { name: "CI" } },
                                },
                              },
                              {
                                __typename: "CheckRun",
                                name: "browser",
                                status: "COMPLETED",
                                conclusion: "FAILURE",
                                completedAt: "2026-08-31T10:02:00Z",
                                checkSuite: {
                                  workflowRun: { databaseId: 201, workflow: { name: "CI" } },
                                },
                              },
                              {
                                __typename: "CheckRun",
                                name: "smoke",
                                status: "COMPLETED",
                                conclusion: "TIMED_OUT",
                                completedAt: "2026-08-31T10:03:00Z",
                                checkSuite: {
                                  workflowRun: { databaseId: 201, workflow: { name: "CI" } },
                                },
                              },
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      ),
      "failed workflow runs",
    );

    assert.deepStrictEqual(resolveFailedGitHubWorkflowRunIds(page.entries), ["201"]);
  });
});
