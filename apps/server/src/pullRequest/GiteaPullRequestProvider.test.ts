import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { TestClock } from "effect/testing";
import { assert, describe, it } from "@effect/vitest";

import { ServerSettingsService } from "../serverSettings.ts";
import {
  GiteaApi,
  GiteaApiError,
  type GiteaApiResponse,
  type GiteaApiShape,
} from "../sourceControl/GiteaApi.ts";
import {
  classifyGiteaFailure,
  GITEA_PULL_REQUEST_CAPABILITIES,
  make,
} from "./GiteaPullRequestProvider.ts";

interface RecordedRequest {
  readonly host: string;
  readonly method: string;
  readonly path: string;
  readonly body?: string;
  readonly accept?: string;
}

function makeStubGiteaApi(
  handler: (input: RecordedRequest) => Effect.Effect<GiteaApiResponse, GiteaApiError>,
) {
  const calls: RecordedRequest[] = [];
  const unreachable = (name: string) => () =>
    Effect.die(new Error(`Unexpected GiteaApi.${name} call`));
  const service: GiteaApiShape = {
    listConfiguredHosts: Effect.succeed([]),
    probeAuth: Effect.die(new Error("Unexpected GiteaApi.probeAuth")),
    signInWithToken: unreachable("signInWithToken"),
    signOut: unreachable("signOut"),
    refineUnknownRemote: unreachable("refineUnknownRemote"),
    request: (input) => {
      const record: RecordedRequest = {
        host: input.host,
        method: input.method,
        path: input.path,
        ...(input.body === undefined ? {} : { body: input.body }),
        ...(input.accept === undefined ? {} : { accept: input.accept }),
      };
      calls.push(record);
      return handler(record);
    },
    listPullRequests: unreachable("listPullRequests"),
    listRecentMergedPullRequests: unreachable("listRecentMergedPullRequests"),
    getPullRequest: unreachable("getPullRequest"),
    createPullRequest: unreachable("createPullRequest"),
    getRepositoryCloneUrls: unreachable("getRepositoryCloneUrls"),
    listRepositories: unreachable("listRepositories"),
    createRepository: unreachable("createRepository"),
    getDefaultBranch: unreachable("getDefaultBranch"),
    checkoutPullRequest: unreachable("checkoutPullRequest"),
  };
  return {
    calls,
    layer: Layer.succeed(GiteaApi, service),
  };
}

function okJson(
  value: unknown,
  headers: Record<string, string> = {},
): Effect.Effect<GiteaApiResponse> {
  return Effect.succeed({
    status: 200,
    body: JSON.stringify(value),
    headers,
  });
}

function makePrJson(overrides: Record<string, unknown> = {}) {
  return {
    number: 12,
    title: "Fix widget",
    body: "PR body",
    state: "open",
    draft: false,
    merged: false,
    mergeable: true,
    additions: 10,
    deletions: 2,
    changed_files: 1,
    created_at: "2026-10-01T10:00:00Z",
    updated_at: "2026-10-01T12:00:00Z",
    merged_at: null,
    closed_at: null,
    html_url: "https://git.corp.internal:8443/team/app/pulls/12",
    user: { login: "alice", avatar_url: "https://git.corp.internal:8443/avatars/1" },
    head: {
      ref: "feat/widget",
      label: "feat/widget",
      sha: "headsha123",
      repo_id: 100,
      repo: { full_name: "team/app" },
    },
    base: {
      ref: "main",
      label: "main",
      sha: "basesha456",
      repo_id: 100,
      repo: { full_name: "team/app" },
    },
    labels: [],
    requested_reviewers: [],
    requested_reviewers_teams: [],
    ...overrides,
  };
}

const REPO_REF = {
  cwd: "/repo",
  host: "git.corp.internal:8443",
  repository: "team/app",
} as const;

describe("GiteaPullRequestProvider", () => {
  it("classifies 401 and missing-host credentials as unauthenticated without treating 403 as unauthenticated", () => {
    assert.equal(
      classifyGiteaFailure(
        new GiteaApiError({
          operation: "request",
          status: 401,
          detail: "Unauthorized",
        }),
      ),
      "unauthenticated",
    );
    assert.equal(
      classifyGiteaFailure(
        new GiteaApiError({
          operation: "request",
          detail:
            'Not signed in to Gitea/Forgejo host "codeberg.org". Sign in from Settings -> Source Control.',
        }),
      ),
      "unauthenticated",
    );
    assert.equal(
      classifyGiteaFailure(
        new GiteaApiError({
          operation: "request",
          status: 429,
          detail: "Too many requests",
        }),
      ),
      "rate-limited",
    );
    assert.equal(
      classifyGiteaFailure(
        new GiteaApiError({
          operation: "request",
          status: 403,
          detail: "Forbidden",
        }),
      ),
      "failed",
    );
    assert.deepStrictEqual(GITEA_PULL_REQUEST_CAPABILITIES.review, {
      inlineComment: true,
      reply: false,
      resolve: false,
      verdicts: ["comment", "approve", "request-changes"],
    });
    assert.deepStrictEqual(GITEA_PULL_REQUEST_CAPABILITIES.edit, {
      pullRequest: true,
      comment: true,
      reviewComment: false,
    });
  });

  it.effect("refuses calls without a concrete Gitea host instead of defaulting", () =>
    Effect.gen(function* () {
      const stub = makeStubGiteaApi(() => Effect.die(new Error("Should not call network")));
      const provider = yield* make().pipe(Effect.provide(stub.layer));
      const failure = yield* provider.getViewer({ cwd: "/repo" }).pipe(Effect.flip);
      assert.equal(failure.reason, "failed");
      assert.equal(stub.calls.length, 0);
    }),
  );

  it.effect(
    "paginates merged listings across Link rel=next pages without short-page early exit",
    () =>
      Effect.gen(function* () {
        const stub = makeStubGiteaApi((req) => {
          if (req.path === "/repos/team/app/pulls?state=closed&sort=recentupdate&limit=50&page=1") {
            return okJson(
              [
                makePrJson({ number: 10, state: "closed", merged: false }),
                makePrJson({
                  number: 11,
                  state: "closed",
                  merged: true,
                  merged_at: "2026-10-02T00:00:00Z",
                }),
              ],
              {
                link: '<https://git.corp.internal:8443/api/v1/repos/team/app/pulls?state=closed&sort=recentupdate&limit=50&page=2>; rel="next"',
              },
            );
          }
          if (
            req.path ===
            "https://git.corp.internal:8443/api/v1/repos/team/app/pulls?state=closed&sort=recentupdate&limit=50&page=2"
          ) {
            return okJson([
              makePrJson({
                number: 9,
                state: "closed",
                merged: true,
                merged_at: "2026-10-01T00:00:00Z",
              }),
            ]);
          }
          return Effect.fail(
            new GiteaApiError({ operation: "test", status: 404, detail: req.path }),
          );
        });
        const provider = yield* make().pipe(Effect.provide(stub.layer));
        const rows = yield* provider.listChangeRequests({
          ...REPO_REF,
          state: "merged",
          limit: 5,
        });
        assert.deepStrictEqual(
          rows.map((row) => [row.number, row.state, row.isCrossRepository]),
          [
            [11, "merged", false],
            [9, "merged", false],
          ],
        );
      }),
  );

  it.effect(
    "reads detail with checks, branch protection, compare behindBy, and degrades optional 403s",
    () =>
      Effect.gen(function* () {
        let isListed = true;
        const stub = makeStubGiteaApi((req) => {
          if (req.path === "/repos/team/app/pulls/12") {
            return okJson(makePrJson());
          }
          if (req.path.startsWith("/repos/team/app/commits/headsha123/status")) {
            return okJson({
              total_count: 3,
              statuses: [
                {
                  id: 1,
                  context: "ci/test",
                  status: "success",
                  target_url: "https://ci.example/1",
                },
                // Both hosts link their own Actions by path alone.
                {
                  id: 2,
                  context: "CI / test (pull_request)",
                  status: "success",
                  target_url: "/team/app/actions/runs/41/jobs/0",
                },
                {
                  id: 3,
                  context: "odd",
                  status: "success",
                  target_url: "//elsewhere.example/team/app/actions/runs/41",
                },
              ],
            });
          }
          if (req.path.startsWith("/repos/team/app/actions/runs?head_sha=headsha123")) {
            return okJson({
              total_count: 1,
              workflow_runs: isListed
                ? [{ id: 901, html_url: "https://git.corp.internal:8443/team/app/actions/runs/41" }]
                : [],
            });
          }
          if (req.path.startsWith("/repos/team/app/pulls/12/reviews")) {
            return okJson([
              {
                id: 7,
                user: { login: "bob" },
                state: "APPROVED",
                stale: false,
                dismissed: false,
                submitted_at: "2026-10-01T12:30:00Z",
              },
            ]);
          }
          if (req.path === "/repos/team/app/compare/headsha123...basesha456") {
            return okJson({ total_commits: 2 });
          }
          if (req.path === "/repos/team/app/branch_protections") {
            return Effect.fail(
              new GiteaApiError({ operation: "test", status: 403, detail: "Forbidden" }),
            );
          }
          return Effect.fail(
            new GiteaApiError({ operation: "test", status: 404, detail: req.path }),
          );
        });
        const provider = yield* make().pipe(Effect.provide(stub.layer));
        const detail = yield* provider.getChangeRequest({ ...REPO_REF, number: 12, fresh: true });
        assert.equal(detail.checksState, "success");
        assert.equal(detail.reviewDecision, "approved");
        assert.equal(detail.behindBy, 2);
        assert.equal(detail.baseComparison, "behind");
        assert.equal(detail.requiresUpToDateBranch, undefined);
        assert.deepStrictEqual(
          detail.checks.map(({ name, url, ci }) => ({ name, url, ci })),
          [
            { name: "ci/test", url: "https://ci.example/1", ci: undefined },
            {
              name: "CI / test (pull_request)",
              url: "https://git.corp.internal:8443/team/app/actions/runs/41/jobs/0",
              ci: { runId: "901", jobId: null },
            },
            { name: "odd", url: null, ci: undefined },
          ],
        );

        // The run is known by now, so only the checks are read again.
        const runReads = () => stub.calls.filter((call) => call.path.includes("/actions/runs"));
        yield* provider.getChangeRequest({ ...REPO_REF, number: 12, fresh: true });
        assert.lengthOf(runReads(), 1);

        // One the list didn't have yet is looked for again, a minute later.
        const other = yield* make().pipe(Effect.provide(stub.layer));
        const runIdOf = other
          .getChangeRequest({ ...REPO_REF, number: 12, fresh: true })
          .pipe(Effect.map(({ checks }) => checks[1]?.ci?.runId));
        isListed = false;
        assert.isUndefined(yield* runIdOf);
        isListed = true;
        assert.isUndefined(yield* runIdOf);
        yield* TestClock.adjust("1 minute");
        assert.equal(yield* runIdOf, "901");
      }),
  );

  it.effect("propagates commit status failures on fresh=true detail reads", () =>
    Effect.gen(function* () {
      const stub = makeStubGiteaApi((req) => {
        if (req.path === "/repos/team/app/pulls/12") {
          return okJson(makePrJson());
        }
        if (req.path.startsWith("/repos/team/app/commits/headsha123/status")) {
          return Effect.fail(
            new GiteaApiError({ operation: "test", status: 502, detail: "Bad Gateway" }),
          );
        }
        return okJson([]);
      });
      const provider = yield* make().pipe(Effect.provide(stub.layer));
      const failure = yield* provider
        .getChangeRequest({ ...REPO_REF, number: 12, fresh: true })
        .pipe(Effect.flip);
      assert.equal(failure.reason, "failed");
    }),
  );

  it.effect(
    "reads activity with review threads, reactions, commits, and viewerKnown=false when /user fails",
    () =>
      Effect.gen(function* () {
        const stub = makeStubGiteaApi((req) => {
          if (req.path === "/user") {
            return Effect.fail(
              new GiteaApiError({ operation: "test", status: 500, detail: "boom" }),
            );
          }
          if (req.path.startsWith("/repos/team/app/issues/12/comments")) {
            return okJson([
              {
                id: 201,
                body: "First comment",
                user: { login: "alice" },
                created_at: "2026-10-01T10:00:00Z",
              },
            ]);
          }
          if (req.path.startsWith("/repos/team/app/pulls/12/reviews?limit=")) {
            return okJson([
              {
                id: 301,
                user: { login: "bob" },
                body: "Needs tweak",
                state: "REQUEST_CHANGES",
                comments_count: 1,
                submitted_at: "2026-10-01T11:00:00Z",
              },
            ]);
          }
          if (req.path === "/repos/team/app/pulls/12/reviews/301/comments") {
            return okJson([
              {
                id: 401,
                body: "Rename variable",
                user: { login: "bob" },
                path: "src/index.ts",
                position: 18,
                original_position: 0,
                created_at: "2026-10-01T11:00:00Z",
              },
            ]);
          }
          if (req.path.startsWith("/repos/team/app/pulls/12/commits")) {
            return okJson([
              {
                sha: "abc123",
                author: { login: "alice" },
                commit: { message: "Initial commit", committer: { date: "2026-10-01T09:00:00Z" } },
              },
            ]);
          }
          if (req.path.startsWith("/repos/team/app/issues/12/reactions")) {
            return okJson([{ content: "+1", user: { login: "bob" } }]);
          }
          if (req.path.startsWith("/repos/team/app/issues/comments/201/reactions")) {
            return okJson([{ content: "heart", user: { login: "bob" } }]);
          }
          if (req.path.startsWith("/repos/team/app/issues/comments/401/reactions")) {
            return okJson([]);
          }
          return Effect.fail(
            new GiteaApiError({ operation: "test", status: 404, detail: req.path }),
          );
        });
        const provider = yield* make().pipe(Effect.provide(stub.layer));
        const activity = yield* provider.getChangeRequestActivity({ ...REPO_REF, number: 12 });
        assert.equal(activity.viewerKnown, false);
        assert.equal(activity.comments.length, 2);
        assert.equal(activity.comments[0]!.id, "201");
        assert.equal(activity.comments[1]!.id, "review:301");
        assert.equal(activity.reviewThreads.length, 1);
        assert.equal(activity.reviewThreads[0]!.line, 18);
        assert.equal(activity.reactions.length, 1);
        assert.equal(
          stub.calls.filter((call) => call.path.startsWith("/repos/team/app/issues/12/reactions"))
            .length,
          1,
        );
      }),
  );

  it.effect(
    "looks up PRs by number and branch while respecting defaultBranch and excluding forks",
    () =>
      Effect.gen(function* () {
        const stub = makeStubGiteaApi((req) => {
          if (req.path === "/repos/team/app/pulls/12") {
            return okJson(makePrJson({ number: 12 }));
          }
          if (req.path === "/repos/team/app/pulls/999") {
            return Effect.fail(
              new GiteaApiError({ operation: "test", status: 404, detail: "Not found" }),
            );
          }
          if (req.path === "/repos/team/app") {
            return okJson({ default_branch: "main" });
          }
          if (req.path.startsWith("/repos/team/app/pulls?state=open")) {
            return okJson([
              makePrJson({
                number: 50,
                head: { ref: "feat/local", repo_id: 999, repo: { full_name: "fork/app" } },
                base: { ref: "main", repo_id: 100, repo: { full_name: "team/app" } },
              }),
            ]);
          }
          if (req.path.startsWith("/repos/team/app/pulls?state=closed")) {
            return okJson([
              makePrJson({
                number: 40,
                state: "closed",
                merged: true,
                merged_at: "2026-10-02T00:00:00Z",
                head: { ref: "feat/local", repo_id: 100, repo: { full_name: "team/app" } },
              }),
              makePrJson({
                number: 1,
                state: "closed",
                merged: true,
                merged_at: "2026-10-01T00:00:00Z",
                head: { ref: "main", repo_id: 100, repo: { full_name: "team/app" } },
              }),
            ]);
          }
          return Effect.fail(
            new GiteaApiError({ operation: "test", status: 404, detail: req.path }),
          );
        });
        const provider = yield* make().pipe(Effect.provide(stub.layer));
        const lookup = yield* provider.lookupChangeRequests!({
          ...REPO_REF,
          numbers: [12, 999],
          branches: ["feat/local", "main", "missing-branch"],
        });
        assert.equal(lookup.numbers.get(12)?.number, 12);
        assert.equal(lookup.numbers.get(999), null);
        // Fork open PR #50 is ignored; same-repo merged PR #40 answers for feat/local.
        assert.equal(lookup.branches.get("feat/local")?.number, 40);
        // Settled PR on default branch `main` is never returned.
        assert.equal(lookup.branches.get("main"), null);
        assert.equal(lookup.branches.get("missing-branch"), null);
      }),
  );

  it.effect(
    "verifies comment ownership before reacting or editing and rejects review-comment edits",
    () =>
      Effect.gen(function* () {
        const stub = makeStubGiteaApi((req) => {
          if (req.method === "GET" && req.path === "/repos/team/app/issues/comments/201") {
            return okJson({
              id: 201,
              body: "Mine",
              pull_request_url: "https://git.corp.internal:8443/team/app/pulls/12",
            });
          }
          if (req.method === "GET" && req.path === "/repos/team/app/issues/comments/202") {
            return okJson({
              id: 202,
              body: "Other PR",
              pull_request_url: "https://git.corp.internal:8443/team/app/pulls/99",
            });
          }
          if (req.method === "GET" && req.path === "/repos/team/app/issues/comments/401") {
            return Effect.succeed({ status: 204, body: "", headers: {} });
          }
          if (
            req.method === "GET" &&
            req.path.startsWith("/repos/team/app/pulls/12/reviews?limit=")
          ) {
            return okJson([{ id: 301, state: "COMMENT", comments_count: 1 }]);
          }
          if (
            req.method === "GET" &&
            req.path === "/repos/team/app/pulls/12/reviews/301/comments"
          ) {
            return okJson([{ id: 401, path: "a.ts", position: 3 }]);
          }
          return okJson({});
        });
        const provider = yield* make().pipe(Effect.provide(stub.layer));

        // PR body reaction (absent subjectId) -> DELETE with JSON body { content: "+1" }
        yield* provider.setReaction({
          ...REPO_REF,
          number: 12,
          content: "thumbs-up",
          reacted: false,
        });
        const bodyReactionCall = stub.calls.at(-1)!;
        assert.equal(bodyReactionCall.method, "DELETE");
        assert.equal(bodyReactionCall.path, "/repos/team/app/issues/12/reactions");
        assert.equal(bodyReactionCall.body, JSON.stringify({ content: "+1" }));

        // Inline review comment reaction (204 lookup -> verified against PR review comments)
        yield* provider.setReaction({
          ...REPO_REF,
          number: 12,
          subjectId: "401",
          content: "heart",
          reacted: true,
        });
        assert.equal(stub.calls.at(-1)!.path, "/repos/team/app/issues/comments/401/reactions");

        // Review summary ID `review:301` rejected before network call
        const reviewReactFailure = yield* provider
          .setReaction({
            ...REPO_REF,
            number: 12,
            subjectId: "review:301",
            content: "thumbs-up",
            reacted: true,
          })
          .pipe(Effect.flip);
        assert.equal(reviewReactFailure.reason, "failed");

        // Foreign PR comment rejected on edit
        const foreignEditFailure = yield* provider
          .updateComment({
            ...REPO_REF,
            number: 12,
            commentId: "202",
            kind: "issue-comment",
            body: "hijack",
          })
          .pipe(Effect.flip);
        assert.include(foreignEditFailure.detail, "does not belong");

        // Review comment edit rejected cleanly
        const reviewEditFailure = yield* provider
          .updateComment({
            ...REPO_REF,
            number: 12,
            commentId: "401",
            kind: "review-comment",
            body: "edit",
          })
          .pipe(Effect.flip);
        assert.include(reviewEditFailure.detail, "inline review comments");

        // Matching issue comment edit succeeds
        yield* provider.updateComment({
          ...REPO_REF,
          number: 12,
          commentId: "201",
          kind: "issue-comment",
          body: "Updated body",
        });
        assert.equal(stub.calls.at(-1)!.method, "PATCH");
        assert.equal(stub.calls.at(-1)!.path, "/repos/team/app/issues/comments/201");
      }),
  );

  it.effect(
    "merges with PascalCase Do, explicit deleteBranch, head_commit_id, and AI trailer stripping",
    () =>
      Effect.gen(function* () {
        const stub = makeStubGiteaApi((req) => {
          if (req.method === "GET" && req.path === "/repos/team/app/pulls/12") {
            return okJson(makePrJson({ title: "Ship feature" }));
          }
          if (req.method === "GET" && req.path.startsWith("/repos/team/app/pulls/12/commits")) {
            return okJson([
              {
                sha: "headsha123",
                commit: {
                  message:
                    "Ship feature\n\nDetails\n\nCo-Authored-By: Claude <noreply@anthropic.com>",
                  committer: { date: "2026-10-01T10:00:00Z" },
                },
              },
            ]);
          }
          return okJson({});
        });
        const layer = Layer.merge(
          stub.layer,
          ServerSettingsService.layerTest({ removeAgentCreditsOnMerge: true }),
        );
        const provider = yield* make().pipe(Effect.provide(layer));
        yield* provider.runAction({
          ...REPO_REF,
          number: 12,
          action: "merge",
          mergeMethod: "squash",
          deleteBranch: false,
          expectedHeadSha: "headsha123",
        });
        const mergeCall = stub.calls.find(
          (call) => call.path === "/repos/team/app/pulls/12/merge",
        )!;
        const body = JSON.parse(mergeCall.body!) as Record<string, unknown>;
        assert.equal(body["Do"], "squash");
        assert.equal(body["delete_branch_after_merge"], false);
        assert.equal(body["head_commit_id"], "headsha123");
        assert.equal(body["MergeTitleField"], "Ship feature (#12)");
        assert.equal(body["MergeMessageField"], "Details");

        yield* provider.runAction({
          ...REPO_REF,
          number: 12,
          action: "update-branch",
          updateMethod: "rebase",
        });
        assert.equal(stub.calls.at(-1)!.path, "/repos/team/app/pulls/12/update?style=rebase");
      }),
  );

  it.effect(
    "lists reviewer candidates with 404 fallback to collaborators and fetches plain-text diff with headSha",
    () =>
      Effect.gen(function* () {
        const stub = makeStubGiteaApi((req) => {
          if (req.path === "/repos/team/app/pulls/12") {
            return okJson(makePrJson({ requested_reviewers: [{ login: "bob" }] }));
          }
          if (req.path === "/repos/team/app/reviewers") {
            return Effect.fail(
              new GiteaApiError({ operation: "test", status: 404, detail: "Not found" }),
            );
          }
          if (req.path.startsWith("/repos/team/app/collaborators")) {
            return okJson([{ login: "alice" }, { login: "bob" }, { login: "carol" }]);
          }
          if (req.path === "/repos/team/app/pulls/12.diff") {
            return Effect.succeed({
              status: 200,
              body: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n",
              headers: {},
            });
          }
          return okJson({});
        });
        const provider = yield* make().pipe(Effect.provide(stub.layer));
        const { candidates } = yield* provider.listReviewerCandidates({ ...REPO_REF, number: 12 });
        assert.deepStrictEqual(
          candidates.map((candidate) => [candidate.login, candidate.requested]),
          [
            ["bob", true],
            ["carol", false],
          ],
        );

        const diff = yield* provider.getDiff({ ...REPO_REF, number: 12 });
        assert.equal(diff.headSha, "headsha123");
        assert.equal(diff.truncated, false);
        assert.include(diff.patch, "+new");
        const diffCall = stub.calls.find((call) => call.path === "/repos/team/app/pulls/12.diff")!;
        assert.equal(diffCall.accept, "text/plain");
      }),
  );

  it.effect(
    "paginates statuses, reviews, and reactions via X-Total-Count when Link header is absent",
    () =>
      Effect.gen(function* () {
        const stub = makeStubGiteaApi((req) => {
          if (req.path === "/repos/team/app/pulls/12") {
            return okJson(
              makePrJson({ base: { ref: "release/1", sha: "basesha456", repo_id: 100 } }),
            );
          }
          if (req.path === "/repos/team/app/commits/headsha123/status?limit=50&page=1") {
            return okJson(
              {
                total_count: 2,
                statuses: [{ id: 1, context: "ci/pass", status: "success" }],
              },
              { "x-total-count": "2" },
            );
          }
          if (req.path === "/repos/team/app/commits/headsha123/status?limit=50&page=2") {
            return okJson(
              {
                total_count: 2,
                statuses: [{ id: 2, context: "ci/fail", status: "failure" }],
              },
              { "x-total-count": "2" },
            );
          }
          if (req.path === "/repos/team/app/pulls/12/reviews?limit=50&page=1") {
            return okJson(
              [
                {
                  id: 1,
                  user: { login: "bob" },
                  state: "APPROVED",
                  submitted_at: "2026-10-01T10:00:00Z",
                },
              ],
              { "x-total-count": "2" },
            );
          }
          if (req.path === "/repos/team/app/pulls/12/reviews?limit=50&page=2") {
            return okJson(
              [
                {
                  id: 2,
                  user: { login: "carol" },
                  state: "REQUEST_CHANGES",
                  submitted_at: "2026-10-01T11:00:00Z",
                },
              ],
              { "x-total-count": "2" },
            );
          }
          if (req.path === "/repos/team/app/branch_protections") {
            return okJson([
              {
                rule_name: "release/*",
                enable_status_check: true,
                status_check_contexts: ["ci/*"],
                block_on_outdated_branch: true,
              },
            ]);
          }
          if (req.path === "/repos/team/app/compare/headsha123...basesha456") {
            return okJson({ total_commits: 0 });
          }
          if (req.path === "/user") {
            return okJson({ login: "alice" });
          }
          if (req.path.startsWith("/repos/team/app/issues/12/comments")) {
            return okJson([]);
          }
          if (req.path.startsWith("/repos/team/app/pulls/12/commits")) {
            return okJson([]);
          }
          if (req.path === "/repos/team/app/issues/12/reactions?limit=50&page=1") {
            return okJson([{ content: "+1", user: { login: "bob" } }], { "x-total-count": "2" });
          }
          if (req.path === "/repos/team/app/issues/12/reactions?limit=50&page=2") {
            return okJson([{ content: "+1", user: { login: "alice" } }], { "x-total-count": "2" });
          }
          return Effect.fail(
            new GiteaApiError({ operation: "test", status: 404, detail: req.path }),
          );
        });
        const provider = yield* make().pipe(Effect.provide(stub.layer));
        const detail = yield* provider.getChangeRequest({ ...REPO_REF, number: 12, fresh: true });
        assert.equal(detail.checksState, "failure");
        assert.equal(detail.checks.length, 2);
        assert.equal(detail.reviewDecision, "changes-requested");
        assert.equal(detail.requiresUpToDateBranch, true);

        const activity = yield* provider.getChangeRequestActivity({ ...REPO_REF, number: 12 });
        assert.deepStrictEqual(activity.reactions, [
          { content: "thumbs-up", count: 2, viewerReacted: true },
        ]);
      }),
  );

  it.effect(
    "guards submitReview against viewer pending drafts, fails credit-stripping merges on read error, and skips closed lookup when default_branch is null",
    () =>
      Effect.gen(function* () {
        const stub = makeStubGiteaApi((req) => {
          if (req.path === "/user") {
            return okJson({ login: "alice" });
          }
          if (req.path.startsWith("/repos/team/app/pulls/12/reviews")) {
            return okJson([{ id: 9, user: { login: "alice" }, state: "PENDING" }]);
          }
          if (req.path === "/repos/team/app/pulls/12") {
            return Effect.fail(
              new GiteaApiError({ operation: "test", status: 500, detail: "read error" }),
            );
          }
          if (req.path === "/repos/team/app") {
            return okJson({ default_branch: null });
          }
          if (req.path.startsWith("/repos/team/app/pulls?state=open")) {
            return okJson([]);
          }
          return Effect.fail(
            new GiteaApiError({ operation: "test", status: 404, detail: req.path }),
          );
        });
        const layer = Layer.merge(
          stub.layer,
          ServerSettingsService.layerTest({ removeAgentCreditsOnMerge: true }),
        );
        const provider = yield* make().pipe(Effect.provide(layer));

        const draftFailure = yield* provider
          .submitReview({
            ...REPO_REF,
            number: 12,
            verdict: "approve",
            body: "LGTM",
            comments: [],
          })
          .pipe(Effect.flip);
        assert.include(draftFailure.detail, "pending review draft");
        assert.isUndefined(
          stub.calls.find(
            (call) => call.method === "POST" && call.path === "/repos/team/app/pulls/12/reviews",
          ),
        );

        const mergeFailure = yield* provider
          .runAction({
            ...REPO_REF,
            number: 12,
            action: "merge",
            mergeMethod: "squash",
          })
          .pipe(Effect.flip);
        assert.equal(mergeFailure.reason, "failed");
        assert.isUndefined(
          stub.calls.find(
            (call) => call.method === "POST" && call.path === "/repos/team/app/pulls/12/merge",
          ),
        );

        // When default_branch is null, lookup must NOT scan closed PRs or return null.
        const lookup = yield* provider.lookupChangeRequests!({
          ...REPO_REF,
          numbers: [],
          branches: ["main"],
        });
        assert.isFalse(lookup.branches.has("main"));
        assert.isUndefined(stub.calls.find((call) => call.path.includes("state=closed")));
      }),
  );
});
