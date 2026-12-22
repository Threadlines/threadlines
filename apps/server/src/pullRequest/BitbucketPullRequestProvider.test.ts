// @effect-diagnostics preferSchemaOverJson:off
import { assert, afterEach, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as BitbucketApi from "../sourceControl/BitbucketApi.ts";
import * as BitbucketPullRequestProvider from "./BitbucketPullRequestProvider.ts";

const mockRequest = vi.fn<BitbucketApi.BitbucketApiShape["request"]>();

const layer = Layer.mock(BitbucketApi.BitbucketApi)({ request: mockRequest });

const repository = { cwd: "/workspaces/tools", repository: "acme/tools" };
const pullRequestPath = "/repositories/acme/tools/pullrequests/7";

const calls = () => mockRequest.mock.calls.map(([input]) => input);

const answer = (body: string) => Effect.succeed({ status: 200, body });

afterEach(() => {
  mockRequest.mockReset();
});

describe("BitbucketPullRequestProvider.listChangeRequests", () => {
  it.effect("asks for both closed states at once, since Bitbucket separates them", () =>
    Effect.gen(function* () {
      mockRequest.mockReturnValue(answer(JSON.stringify({ values: [] })));
      const provider = yield* BitbucketPullRequestProvider.make();

      yield* provider.listChangeRequests({ ...repository, state: "closed", limit: 30 });

      assert.equal(
        calls()[0]?.path,
        "/repositories/acme/tools/pullrequests?state=DECLINED&state=SUPERSEDED&pagelen=30&sort=-updated_on&fields=%2Bvalues.reviewers",
      );
    }).pipe(Effect.provide(layer)),
  );
});

describe("BitbucketPullRequestProvider.runAction", () => {
  it.effect("merges with the strategy Bitbucket names it by", () =>
    Effect.gen(function* () {
      mockRequest.mockReturnValue(answer(""));
      const provider = yield* BitbucketPullRequestProvider.make();

      yield* provider.runAction({
        ...repository,
        number: 7,
        action: "merge",
        mergeMethod: "rebase",
      });

      assert.deepStrictEqual(calls()[0], {
        method: "POST",
        path: `${pullRequestPath}/merge`,
        body: JSON.stringify({ merge_strategy: "rebase_fast_forward" }),
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("closes a pull request by declining it", () =>
    Effect.gen(function* () {
      mockRequest.mockReturnValue(answer(""));
      const provider = yield* BitbucketPullRequestProvider.make();

      yield* provider.runAction({ ...repository, number: 7, action: "close" });

      assert.deepStrictEqual(calls()[0], {
        method: "POST",
        path: `${pullRequestPath}/decline`,
      });
    }).pipe(Effect.provide(layer)),
  );
});

describe("BitbucketPullRequestProvider.submitReview", () => {
  it.effect("posts the line comments, then the summary, then the refusal", () =>
    Effect.gen(function* () {
      mockRequest.mockReturnValue(answer(""));
      const provider = yield* BitbucketPullRequestProvider.make();

      yield* provider.submitReview({
        ...repository,
        number: 7,
        verdict: "request-changes",
        body: "Please split this.",
        comments: [
          { path: "a.ts", position: { kind: "added", newLine: 12 }, body: "New line" },
          { path: "b.ts", position: { kind: "deleted", oldLine: 7 }, body: "Old line" },
        ],
      });

      assert.deepStrictEqual(calls(), [
        {
          method: "POST",
          path: `${pullRequestPath}/comments`,
          body: JSON.stringify({ content: { raw: "New line" }, inline: { path: "a.ts", to: 12 } }),
        },
        {
          method: "POST",
          path: `${pullRequestPath}/comments`,
          body: JSON.stringify({ content: { raw: "Old line" }, inline: { path: "b.ts", from: 7 } }),
        },
        {
          method: "POST",
          path: `${pullRequestPath}/comments`,
          body: JSON.stringify({ content: { raw: "Please split this." } }),
        },
        { method: "POST", path: `${pullRequestPath}/request-changes` },
      ]);
    }).pipe(Effect.provide(layer)),
  );
});

describe("BitbucketPullRequestProvider.setThreadResolution", () => {
  it.effect("creates and deletes the resolution, which Bitbucket keeps as a sub-resource", () =>
    Effect.gen(function* () {
      mockRequest.mockReturnValue(answer(""));
      const provider = yield* BitbucketPullRequestProvider.make();

      yield* provider.setThreadResolution({
        ...repository,
        number: 7,
        threadId: "42",
        resolved: false,
      });

      assert.deepStrictEqual(calls()[0], {
        method: "DELETE",
        path: `${pullRequestPath}/comments/42/resolve`,
      });
    }).pipe(Effect.provide(layer)),
  );
});

describe("BitbucketPullRequestProvider.setReviewerRequest", () => {
  it.effect("writes the whole reviewer set back, since Bitbucket replaces rather than adds", () =>
    Effect.gen(function* () {
      mockRequest.mockImplementation((input) =>
        answer(
          input.method === "GET"
            ? JSON.stringify({
                id: 7,
                title: "Tidy the toolbox",
                state: "OPEN",
                source: { branch: { name: "feature/tidy" } },
                destination: { branch: { name: "main" } },
                created_on: "2026-08-30T10:00:00+00:00",
                updated_on: "2026-08-31T10:00:00+00:00",
                links: { html: { href: "https://bitbucket.org/acme/tools/pull-requests/7" } },
                reviewers: [{ uuid: "{abc}", nickname: "hubot" }],
              })
            : "",
        ),
      );
      const provider = yield* BitbucketPullRequestProvider.make();

      yield* provider.setReviewerRequest({
        ...repository,
        number: 7,
        reviewers: [{ id: "{def}", kind: "user" }],
        requested: true,
      });

      assert.deepStrictEqual(calls().at(-1), {
        method: "PUT",
        path: pullRequestPath,
        body: JSON.stringify({ reviewers: [{ uuid: "{abc}" }, { uuid: "{def}" }] }),
      });
    }).pipe(Effect.provide(layer)),
  );
});

describe("BitbucketPullRequestProvider.setReaction", () => {
  it.effect("refuses without writing, Bitbucket having no reaction to set", () =>
    Effect.gen(function* () {
      const provider = yield* BitbucketPullRequestProvider.make();

      const error = yield* provider
        .setReaction({ ...repository, number: 7, content: "thumbs-up", reacted: true })
        .pipe(Effect.flip);

      assert.equal(error.detail, "Bitbucket does not support reactions.");
      assert.deepStrictEqual(calls(), []);
    }).pipe(Effect.provide(layer)),
  );
});

describe("BitbucketPullRequestProvider.getRepositoryAccess", () => {
  it.effect("resolves allowed, denied, and unknown write access via workspace role probes", () =>
    Effect.gen(function* () {
      const provider = yield* BitbucketPullRequestProvider.make();

      // Contributor match => allowed
      mockRequest.mockImplementation((input) =>
        input.path.includes("role=contributor")
          ? answer(JSON.stringify({ values: [{ full_name: "acme/tools" }] }))
          : answer(JSON.stringify({ mainbranch: { name: "main" } })),
      );
      assert.deepStrictEqual(yield* provider.getRepositoryAccess(repository), {
        writeAccess: "allowed",
        mergeMethods: BitbucketPullRequestProvider.BITBUCKET_PULL_REQUEST_CAPABILITIES.mergeMethods,
        defaultBranch: "main",
      });

      // Member only => denied
      mockRequest.mockImplementation((input) => {
        if (input.path.includes("role=contributor")) {
          return answer(JSON.stringify({ values: [] }));
        }
        if (input.path.includes("role=member")) {
          return answer(JSON.stringify({ values: [{ full_name: "acme/tools" }] }));
        }
        return answer(JSON.stringify({ mainbranch: { name: "main" } }));
      });
      assert.equal((yield* provider.getRepositoryAccess(repository)).writeAccess, "denied");

      // Scoped token gets HTTP 403/410 on workspace listing => unknown
      mockRequest.mockImplementation((input) =>
        input.path.includes("role=contributor")
          ? Effect.fail(
              new BitbucketApi.BitbucketApiError({
                operation: "request",
                status: 403,
                detail: "Bitbucket returned HTTP 403: Forbidden",
              }),
            )
          : answer(JSON.stringify({ mainbranch: { name: "main" } })),
      );
      assert.equal((yield* provider.getRepositoryAccess(repository)).writeAccess, "unknown");
    }).pipe(Effect.provide(layer)),
  );
});

describe("BitbucketPullRequestProvider.getChangeRequest", () => {
  const pullRequestPayload = (overrides: Record<string, unknown> = {}) =>
    JSON.stringify({
      id: 7,
      title: "Tidy the toolbox",
      state: "OPEN",
      source: {
        branch: { name: "feature/tidy" },
        commit: { hash: "9e0b7a1f3c4d" },
        repository: { full_name: "acme/tools" },
      },
      destination: {
        branch: { name: "main" },
        repository: { full_name: "acme/tools" },
      },
      created_on: "2026-08-30T10:00:00+00:00",
      updated_on: "2026-08-31T10:00:00+00:00",
      links: { html: { href: "https://bitbucket.org/acme/tools/pull-requests/7" } },
      ...overrides,
    });

  it.effect(
    "reads commit-bound paginated statuses, returns headSha and checksState, and propagates errors when fresh",
    () =>
      Effect.gen(function* () {
        mockRequest.mockImplementation((input) => {
          if (input.path === pullRequestPath) {
            return answer(pullRequestPayload());
          }
          if (input.path.startsWith(`${pullRequestPath}/diffstat`)) {
            return answer(JSON.stringify({ values: [{ lines_added: 5, lines_removed: 2 }] }));
          }
          if (input.path === `${pullRequestPath}/conflicts`) {
            return answer(JSON.stringify({ values: [] }));
          }
          if (input.path === "/repositories/acme/tools/commit/9e0b7a1f3c4d/statuses?pagelen=50") {
            return answer(
              JSON.stringify({
                values: [{ key: "ci", name: "CI", state: "FAILED" }],
                next: "https://api.bitbucket.org/2.0/repositories/acme/tools/commit/9e0b7a1f3c4d/statuses?page=2",
              }),
            );
          }
          if (input.path.endsWith("/statuses?page=2")) {
            return answer(
              JSON.stringify({
                values: [{ key: "lint", name: "Lint", state: "SUCCESSFUL" }],
              }),
            );
          }
          return answer(JSON.stringify({ values: [] }));
        });
        const provider = yield* BitbucketPullRequestProvider.make();

        const detail = yield* provider.getChangeRequest({ ...repository, number: 7 });
        assert.equal(detail.headSha, "9e0b7a1f3c4d");
        assert.equal(detail.checksState, "failure");
        assert.deepStrictEqual(
          detail.checks.map((check) => [check.name, check.status]),
          [
            ["CI", "failure"],
            ["Lint", "success"],
          ],
        );

        // Fresh read propagates transient status errors instead of returning empty checks.
        mockRequest.mockImplementation((input) => {
          if (input.path === pullRequestPath) {
            return answer(pullRequestPayload());
          }
          if (input.path.startsWith(`${pullRequestPath}/diffstat`)) {
            return answer(JSON.stringify({ values: [] }));
          }
          if (input.path === `${pullRequestPath}/conflicts`) {
            return answer(JSON.stringify({ values: [] }));
          }
          return Effect.fail(
            new BitbucketApi.BitbucketApiError({
              operation: "request",
              status: 503,
              detail: "Bitbucket returned HTTP 503",
            }),
          );
        });

        const freshFailure = yield* provider
          .getChangeRequest({ ...repository, number: 7, fresh: true })
          .pipe(Effect.flip);
        assert.include(freshFailure.detail, "503");

        // Non-fresh read degrades statuses to [].
        const degraded = yield* provider.getChangeRequest({ ...repository, number: 7 });
        assert.deepStrictEqual(degraded.checks, []);

        // Cross-repository fork PR reads commit statuses from the source fork repository.
        mockRequest.mockImplementation((input) => {
          if (input.path === pullRequestPath) {
            return answer(
              pullRequestPayload({
                source: {
                  branch: { name: "feature/fork" },
                  commit: { hash: "abcdef123456" },
                  repository: { full_name: "forker/tools" },
                },
              }),
            );
          }
          if (input.path.startsWith(`${pullRequestPath}/diffstat`)) {
            return answer(JSON.stringify({ values: [] }));
          }
          if (input.path === `${pullRequestPath}/conflicts`) {
            return answer(JSON.stringify({ values: [] }));
          }
          if (input.path === "/repositories/forker/tools/commit/abcdef123456/statuses?pagelen=50") {
            return answer(
              JSON.stringify({
                values: [{ key: "fork-ci", name: "Fork CI", state: "SUCCESSFUL" }],
              }),
            );
          }
          return answer(JSON.stringify({ values: [] }));
        });
        const forkDetail = yield* provider.getChangeRequest({ ...repository, number: 7 });
        assert.deepStrictEqual(
          forkDetail.checks.map((check) => [check.name, check.status]),
          [["Fork CI", "success"]],
        );
      }).pipe(Effect.provide(layer)),
  );
});

describe("BitbucketPullRequestProvider.lookupChangeRequests", () => {
  it.effect(
    "looks up PRs by number (404 -> null) and branch (same-repo filter + default-branch guard)",
    () =>
      Effect.gen(function* () {
        mockRequest.mockImplementation((input) => {
          if (input.path === pullRequestPath) {
            return answer(
              JSON.stringify({
                id: 7,
                title: "Found PR",
                state: "OPEN",
                source: { branch: { name: "feature/a" } },
                destination: { branch: { name: "main" } },
                created_on: "2026-08-30T10:00:00+00:00",
                updated_on: "2026-08-31T10:00:00+00:00",
                links: { html: { href: "https://bitbucket.org/acme/tools/pull-requests/7" } },
              }),
            );
          }
          if (input.path === "/repositories/acme/tools/pullrequests/999") {
            return Effect.fail(
              new BitbucketApi.BitbucketApiError({
                operation: "request",
                status: 404,
                detail: "Bitbucket returned HTTP 404",
              }),
            );
          }
          if (input.path === "/repositories/acme/tools") {
            return answer(JSON.stringify({ mainbranch: { name: "main" } }));
          }
          if (input.path.includes("feature%2Fa")) {
            return answer(
              JSON.stringify({
                values: [
                  {
                    id: 7,
                    title: "Found PR",
                    state: "OPEN",
                    source: {
                      branch: { name: "feature/a" },
                      repository: { full_name: "acme/tools" },
                    },
                    destination: { branch: { name: "main" } },
                    created_on: "2026-08-30T10:00:00+00:00",
                    updated_on: "2026-08-31T10:00:00+00:00",
                    links: { html: { href: "https://bitbucket.org/acme/tools/pull-requests/7" } },
                  },
                ],
              }),
            );
          }
          if (input.path.includes("main")) {
            return answer(
              JSON.stringify({
                values: input.path.includes("state=MERGED")
                  ? [
                      {
                        id: 3,
                        title: "Reverse merge",
                        state: "MERGED",
                        source: {
                          branch: { name: "main" },
                          repository: { full_name: "acme/tools" },
                        },
                        destination: { branch: { name: "release" } },
                        created_on: "2026-08-20T10:00:00+00:00",
                        updated_on: "2026-08-21T10:00:00+00:00",
                        links: {
                          html: { href: "https://bitbucket.org/acme/tools/pull-requests/3" },
                        },
                      },
                    ]
                  : [],
              }),
            );
          }
          return answer(JSON.stringify({ values: [] }));
        });
        const provider = yield* BitbucketPullRequestProvider.make();
        assert.ok(provider.lookupChangeRequests);

        const result = yield* provider.lookupChangeRequests({
          ...repository,
          numbers: [7, 999],
          branches: ["feature/a", "main"],
        });

        assert.equal(result.numbers.get(7)?.number, 7);
        assert.equal(result.numbers.get(999), null);
        assert.equal(result.branches.get("feature/a")?.number, 7);
        assert.equal(result.branches.get("main"), null);

        // Missing mainbranch.name leaves a settled branch omitted instead of guessing it is not default.
        mockRequest.mockImplementation((input) => {
          if (input.path === "/repositories/acme/tools") {
            return answer(JSON.stringify({}));
          }
          if (input.path.includes("state=MERGED")) {
            return answer(
              JSON.stringify({
                values: [
                  {
                    id: 3,
                    title: "Reverse merge",
                    state: "MERGED",
                    source: {
                      branch: { name: "main" },
                      repository: { full_name: "acme/tools" },
                    },
                    destination: { branch: { name: "release" } },
                    created_on: "2026-08-20T10:00:00+00:00",
                    updated_on: "2026-08-21T10:00:00+00:00",
                    links: {
                      html: { href: "https://bitbucket.org/acme/tools/pull-requests/3" },
                    },
                  },
                ],
              }),
            );
          }
          return answer(JSON.stringify({ values: [] }));
        });
        const missingDefault = yield* provider.lookupChangeRequests({
          ...repository,
          numbers: [],
          branches: ["main"],
        });
        assert.equal(missingDefault.branches.has("main"), false);
      }).pipe(Effect.provide(layer)),
  );
});

describe("BitbucketPullRequestProvider.runAction merge extensions", () => {
  it.live("forwards deleteBranch as close_source_branch and polls HTTP 202 merge task status", () =>
    Effect.gen(function* () {
      let pollCount = 0;
      mockRequest.mockImplementation((input) => {
        if (input.method === "POST" && input.path === `${pullRequestPath}/merge`) {
          return Effect.succeed({
            status: 202,
            body: JSON.stringify({ task_status: "PENDING" }),
            location:
              "https://api.bitbucket.org/2.0/repositories/acme/tools/pullrequests/7/merge/task-status/task-1",
          });
        }
        if (input.method === "GET" && input.path.includes("/merge/task-status/task-1")) {
          pollCount += 1;
          return answer(
            JSON.stringify(
              pollCount === 1
                ? { task_status: "PENDING" }
                : { task_status: "SUCCESS", merge_result: { state: "MERGED" } },
            ),
          );
        }
        return answer("");
      });
      const provider = yield* BitbucketPullRequestProvider.make();

      yield* provider.runAction({
        ...repository,
        number: 7,
        action: "merge",
        mergeMethod: "squash",
        deleteBranch: true,
      });

      assert.deepStrictEqual(calls()[0], {
        method: "POST",
        path: `${pullRequestPath}/merge`,
        body: JSON.stringify({ merge_strategy: "squash", close_source_branch: true }),
      });
      assert.equal(pollCount, 2);

      // Explicit deleteBranch: false sends close_source_branch: false to override PR default.
      mockRequest.mockReset();
      mockRequest.mockReturnValue(answer(""));
      yield* provider.runAction({
        ...repository,
        number: 7,
        action: "merge",
        mergeMethod: "merge",
        deleteBranch: false,
      });
      assert.deepStrictEqual(calls()[0], {
        method: "POST",
        path: `${pullRequestPath}/merge`,
        body: JSON.stringify({ merge_strategy: "merge_commit", close_source_branch: false }),
      });

      // HTTP 202 without Location fails rather than falsely confirming a merged state.
      mockRequest.mockReset();
      mockRequest.mockReturnValue(
        Effect.succeed({ status: 202, body: JSON.stringify({ task_status: "PENDING" }) }),
      );
      const unconfirmed = yield* provider
        .runAction({
          ...repository,
          number: 7,
          action: "merge",
          mergeMethod: "merge",
        })
        .pipe(Effect.flip);
      assert.include(unconfirmed.detail, "without a status URL");
    }).pipe(Effect.provide(layer)),
  );
});

describe("BitbucketPullRequestProvider.getChangeRequestActivity", () => {
  it.effect("paginates comments and keeps inline replies out of top-level activity comments", () =>
    Effect.gen(function* () {
      let morePages = false;
      mockRequest.mockImplementation((input) => {
        if (input.path === "/user") {
          return answer(JSON.stringify({ nickname: "octocat" }));
        }
        if (input.path === pullRequestPath) {
          return answer(
            JSON.stringify({
              id: 7,
              title: "Tidy",
              state: "OPEN",
              source: { branch: { name: "feature/tidy" } },
              destination: { branch: { name: "main" } },
              created_on: "2026-08-30T10:00:00+00:00",
              updated_on: "2026-08-31T10:00:00+00:00",
              links: { html: { href: "https://bitbucket.org/acme/tools/pull-requests/7" } },
              participants: [
                {
                  user: { nickname: "octocat" },
                  state: "approved",
                  approved: true,
                  participated_on: "2026-08-31T10:00:00+00:00",
                },
              ],
            }),
          );
        }
        if (input.path === `${pullRequestPath}/comments?pagelen=50`) {
          return answer(
            JSON.stringify({
              values: [
                {
                  id: 100,
                  content: { raw: "Inline root" },
                  user: { nickname: "hubot" },
                  created_on: "2026-08-31T10:01:00+00:00",
                  inline: { path: "a.ts", to: 5 },
                },
              ],
              next: "https://api.bitbucket.org/2.0/repositories/acme/tools/pullrequests/7/comments?page=2",
            }),
          );
        }
        if (input.path.endsWith("/comments?page=2")) {
          return answer(
            JSON.stringify({
              values: [
                {
                  id: 101,
                  content: { raw: "Reply on page 2" },
                  user: { nickname: "octocat" },
                  created_on: "2026-08-31T10:02:00+00:00",
                  parent: { id: 100 },
                },
                {
                  id: 102,
                  content: { raw: "General remark" },
                  user: { nickname: "hubot" },
                  created_on: "2026-08-31T10:03:00+00:00",
                },
              ],
              ...(morePages
                ? {
                    next: "https://api.bitbucket.org/2.0/repositories/acme/tools/pullrequests/7/comments?page=2",
                  }
                : {}),
            }),
          );
        }
        return answer(JSON.stringify({ values: [] }));
      });
      const provider = yield* BitbucketPullRequestProvider.make();

      const activity = yield* provider.getChangeRequestActivity({ ...repository, number: 7 });
      assert.isUndefined(activity.truncated);
      // Says so when there are more comments than it reads.
      morePages = true;
      const cutShort = yield* provider.getChangeRequestActivity({ ...repository, number: 7 });
      assert.isTrue(cutShort.truncated);

      assert.deepStrictEqual(
        activity.comments.map((comment) => [comment.id, comment.body, comment.viewerIsAuthor]),
        [
          ["7:octocat", "", true],
          ["102", "General remark", false],
        ],
      );
      assert.deepStrictEqual(
        activity.reviewThreads.map((thread) => [thread.id, thread.comments.map((c) => c.id)]),
        [["100", ["100", "101"]]],
      );

      // Transient 503 on `/user` fails activity instead of mislabeling viewer comments as external.
      mockRequest.mockImplementation((input) =>
        input.path === "/user"
          ? Effect.fail(
              new BitbucketApi.BitbucketApiError({
                operation: "request",
                status: 503,
                detail: "Bitbucket returned HTTP 503",
              }),
            )
          : answer(JSON.stringify({ values: [] })),
      );
      const userOutage = yield* provider
        .getChangeRequestActivity({ ...repository, number: 7 })
        .pipe(Effect.flip);
      assert.include(userOutage.detail, "503");
    }).pipe(Effect.provide(layer)),
  );
});
