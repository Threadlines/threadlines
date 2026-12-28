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

const answer = (body: string) => Effect.succeed({ status: 200, body });

afterEach(() => {
  mockRequest.mockReset();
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
  it.live("polls HTTP 202 merge task status and fails on missing Location", () =>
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
      });

      assert.equal(pollCount, 2);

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
  it.effect("paginates comments, reports truncation, and propagates /user 503", () =>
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

  it.effect("asks for a release's pull requests by time and target branch", () =>
    Effect.gen(function* () {
      const paths: string[] = [];
      mockRequest.mockImplementation((input) => {
        paths.push(input.path);
        return answer(JSON.stringify({ values: [], next: "/next" }));
      });
      const provider = yield* BitbucketPullRequestProvider.make();
      const listing = yield* provider.listMergedChangeRequests({
        ...repository,
        baseBranch: 'rel"ease',
        mergedSince: "2026-08-30T00:00:00.000Z",
        mergedUntil: "2026-09-01T00:00:00.000Z",
        limit: 100,
      });
      assert.include(
        decodeURIComponent(paths[0]!),
        'q=state = "MERGED" AND updated_on >= 2026-08-30T00:00:00.000+00:00 AND destination.branch.name = "rel\\"ease"',
      );
      // Two pages of 50 reach the limit with more still to read.
      assert.equal(paths.length, 2);
      assert.isTrue(listing.capped);
    }).pipe(Effect.provide(layer)),
  );
});
