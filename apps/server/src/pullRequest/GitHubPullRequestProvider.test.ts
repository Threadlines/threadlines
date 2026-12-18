// @effect-diagnostics preferSchemaOverJson:off
import { assert, afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import { ServerSettingsService } from "../serverSettings.ts";
import * as GitHubCli from "../sourceControl/GitHubCli.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitHubPullRequestProvider from "./GitHubPullRequestProvider.ts";

const processOutput = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const mockExecute = vi.fn<GitHubCli.GitHubCliShape["execute"]>();

const layer = Layer.mergeAll(
  Layer.mock(GitHubCli.GitHubCli)({ execute: mockExecute }),
  NodeServices.layer,
);

const repository = { cwd: "/workspaces/example-app", repository: "octocat/example-app" };

const calls = () => mockExecute.mock.calls.map(([input]) => input);

afterEach(() => {
  mockExecute.mockReset();
});

describe("GitHubPullRequestProvider.runAction", () => {
  const cases = [
    {
      name: "rebases a branch onto its base",
      input: { action: "update-branch", updateMethod: "rebase" },
      args: ["pr", "update-branch", "12", "--repo", "octocat/example-app", "--rebase"],
    },
    {
      name: "deletes the head branch after a merge when asked",
      input: { action: "merge", mergeMethod: "merge", deleteBranch: true },
      args: ["pr", "merge", "12", "--repo", "octocat/example-app", "--merge", "--delete-branch"],
    },
  ] as const;

  for (const testCase of cases) {
    it.effect(testCase.name, () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValue(Effect.succeed(processOutput("")));
        const provider = yield* GitHubPullRequestProvider.make();

        yield* provider.runAction({ ...repository, number: 12, ...testCase.input });

        assert.deepStrictEqual(calls()[0]?.args, testCase.args);
      }).pipe(Effect.provide(layer)),
    );
  }

  /**
   * The host answers the readiness read over GraphQL and every write with
   * nothing. `isMergeQueueEnabled` is what the queue case turns on.
   */
  const hostReports = (status: string, isMergeQueueEnabled = false) => {
    mockExecute.mockImplementation((input) =>
      Effect.succeed(
        processOutput(
          input.args[0] === "api"
            ? JSON.stringify({
                data: {
                  repository: { pullRequest: { mergeStateStatus: status, isMergeQueueEnabled } },
                },
              })
            : "",
        ),
      ),
    );
  };
  const prCalls = () =>
    calls()
      .map((call) => call.args)
      .filter((args) => args[0] === "pr");

  it.effect("arms auto-merge only once the host says the merge would wait", () =>
    Effect.gen(function* () {
      hostReports("BLOCKED");
      const provider = yield* GitHubPullRequestProvider.make();

      yield* provider.runAction({
        ...repository,
        number: 12,
        action: "enable-auto-merge",
        mergeMethod: "squash",
      });

      assert.deepStrictEqual(prCalls(), [
        // The strategy travels with the standing instruction.
        ["pr", "merge", "12", "--repo", "octocat/example-app", "--auto", "--squash"],
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses to arm a pull request gh would merge on the spot", () =>
    Effect.gen(function* () {
      hostReports("CLEAN");
      const provider = yield* GitHubPullRequestProvider.make();

      const error = yield* provider
        .runAction({
          ...repository,
          number: 12,
          action: "enable-auto-merge",
          mergeMethod: "squash",
        })
        .pipe(Effect.flip);

      assert.equal(error.detail, "This pull request can merge right now. Use Merge instead.");
      // Nothing ran but the GraphQL read: the merge never reached the host.
      assert.deepStrictEqual(
        calls().map((call) => call.args[0]),
        ["api"],
      );
    }).pipe(Effect.provide(layer)),
  );

  /** The host answers the standing read with whether the pull request is queued. */
  const hostQueues = (isInMergeQueue: boolean) => {
    mockExecute.mockImplementation((input) =>
      Effect.succeed(
        processOutput(
          input.args[0] === "api" && String(input.stdin).includes("isInMergeQueue")
            ? JSON.stringify({
                data: { repository: { pullRequest: { id: "PR_kwDO123", isInMergeQueue } } },
              })
            : "",
        ),
      ),
    );
  };

  it.effect("disarms auto-merge through gh while the pull request is not queued", () =>
    Effect.gen(function* () {
      hostQueues(false);
      const provider = yield* GitHubPullRequestProvider.make();

      yield* provider.runAction({ ...repository, number: 12, action: "disable-auto-merge" });

      assert.deepStrictEqual(prCalls(), [
        ["pr", "merge", "12", "--repo", "octocat/example-app", "--disable-auto"],
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("takes a queued pull request out of the merge queue by id instead", () =>
    Effect.gen(function* () {
      hostQueues(true);
      const provider = yield* GitHubPullRequestProvider.make();

      yield* provider.runAction({ ...repository, number: 12, action: "disable-auto-merge" });

      // gh's own disarm returns without touching a queued pull request, so the
      // only write is the dequeue mutation and nothing reaches `gh pr`.
      assert.deepStrictEqual(prCalls(), []);
      const writes = calls().filter((call) => String(call.stdin).includes("dequeuePullRequest"));
      assert.equal(writes.length, 1);
      assert.match(String(writes[0]?.stdin), /"id":"PR_kwDO123"/);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("arms a green pull request whose base runs a merge queue", () =>
    Effect.gen(function* () {
      hostReports("CLEAN", true);
      const provider = yield* GitHubPullRequestProvider.make();

      yield* provider.runAction({
        ...repository,
        number: 12,
        action: "enable-auto-merge",
        mergeMethod: "squash",
      });

      // Under a queue this call adds the pull request to it, which is the
      // whole point, so the refusal must not stand in the way.
      assert.deepStrictEqual(prCalls(), [
        ["pr", "merge", "12", "--repo", "octocat/example-app", "--auto", "--squash"],
      ]);
    }).pipe(Effect.provide(layer)),
  );
});

describe("GitHubPullRequestProvider.getChangeRequest", () => {
  it.effect("reuses the comparison with the base while the head and the clock allow", () =>
    Effect.gen(function* () {
      let head: string | undefined = "aaa111";
      let state = "OPEN";
      let base = "base111";
      let armed = false;
      mockExecute.mockImplementation((input) =>
        Effect.succeed(
          processOutput(
            input.args[0] === "api"
              ? String(input.stdin ?? "").includes("branchProtectionRule")
                ? JSON.stringify({ data: { repository: { ref: null } } })
                : JSON.stringify({
                    data: {
                      repository: {
                        pullRequest: {
                          baseRef: { compare: { behindBy: 2 } },
                          isMergeQueueEnabled: false,
                        },
                      },
                    },
                  })
              : JSON.stringify({
                  number: 12,
                  title: "Add the pull request detail panel",
                  url: "https://github.com/octocat/example-app/pull/12",
                  author: { login: "octocat", is_bot: false },
                  headRefName: "feature/pull-request-detail",
                  headRefOid: head,
                  baseRefName: "main",
                  baseRefOid: base,
                  state,
                  headRepositoryOwner: { login: "fork" },
                  mergedAt: null,
                  closedAt: null,
                  isDraft: false,
                  additions: 40,
                  deletions: 4,
                  changedFiles: 3,
                  createdAt: "2026-08-30T10:00:00Z",
                  updatedAt: "2026-08-31T10:00:00Z",
                  body: "",
                  mergeable: "MERGEABLE",
                  reviewDecision: "",
                  reviewRequests: [],
                  reviews: [],
                  labels: [],
                  statusCheckRollup: [],
                  autoMergeRequest: armed ? { enabledAt: "2026-08-31T10:00:00Z" } : null,
                }),
          ),
        ),
      );
      const provider = yield* GitHubPullRequestProvider.make();
      const comparisons = () =>
        calls().filter(
          (call) => call.args[0] === "api" && String(call.stdin ?? "").includes("compare("),
        ).length;
      const read = (fresh?: boolean) =>
        provider.getChangeRequest({
          ...repository,
          number: 12,
          ...(fresh === undefined ? {} : { fresh }),
        });

      assert.strictEqual((yield* read()).behindBy, 2);
      yield* read();
      assert.strictEqual(comparisons(), 1);
      // The Refresh control reads every part again.
      yield* read(true);
      assert.strictEqual(comparisons(), 2);
      // So does a new head commit, a new base commit, and the hold running out.
      head = "bbb222";
      yield* read();
      assert.strictEqual(comparisons(), 3);
      base = "base222";
      yield* read();
      assert.strictEqual(comparisons(), 4);
      yield* TestClock.adjust("121 seconds");
      yield* read();
      assert.strictEqual(comparisons(), 5);
      // A pull request armed to merge may join a queue at any moment.
      armed = true;
      yield* read();
      yield* read();
      assert.strictEqual(comparisons(), 7);
      const baseCalls = () =>
        calls().filter(
          (call) => call.args[0] === "api" && !String(call.stdin).includes("branchProtectionRule"),
        );
      assert.strictEqual(JSON.parse(baseCalls()[0]!.stdin!).variables.headRef, "aaa111");
      head = undefined;
      yield* read();
      assert.strictEqual(
        JSON.parse(baseCalls().at(-1)!.stdin!).variables.headRef,
        "fork:feature/pull-request-detail",
      );
      for (state of ["CLOSED", "MERGED"]) {
        const before = baseCalls().length;
        yield* read();
        assert.strictEqual(baseCalls().length, before + 1);
        assert.isFalse(baseCalls().at(-1)!.stdin!.includes("compare("));
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "re-reads merge queue standing right after runAction even when updatedAt stays put",
    () =>
      Effect.gen(function* () {
        let queued = false;
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "api") {
            const stdin = String(input.stdin ?? "");
            if (stdin.includes("mergeStateStatus")) {
              return Effect.succeed(
                processOutput(
                  JSON.stringify({
                    data: {
                      repository: {
                        pullRequest: { mergeStateStatus: "CLEAN", isMergeQueueEnabled: true },
                      },
                    },
                  }),
                ),
              );
            }
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      pullRequest: {
                        baseRef: { compare: { behindBy: 0 } },
                        isMergeQueueEnabled: true,
                        isInMergeQueue: queued,
                        mergeQueueEntry: queued ? { position: 1 } : null,
                      },
                    },
                  },
                }),
              ),
            );
          }
          if (input.args[0] === "pr" && input.args[1] === "merge") {
            // Entering a merge queue drops autoMergeRequest on GitHub and does
            // not always bump updatedAt.
            queued = true;
            return Effect.succeed(processOutput(""));
          }
          return Effect.succeed(
            processOutput(
              JSON.stringify({
                number: 12,
                title: "Add the pull request detail panel",
                url: "https://github.com/octocat/example-app/pull/12",
                author: { login: "octocat", is_bot: false },
                headRefName: "feature/pull-request-detail",
                headRefOid: "aaa111",
                baseRefName: "main",
                state: "OPEN",
                mergedAt: null,
                closedAt: null,
                isDraft: false,
                additions: 40,
                deletions: 4,
                changedFiles: 3,
                createdAt: "2026-08-30T10:00:00Z",
                updatedAt: "2026-08-31T10:00:00Z",
                body: "",
                mergeable: "MERGEABLE",
                reviewDecision: "",
                reviewRequests: [],
                reviews: [],
                labels: [],
                statusCheckRollup: [],
                autoMergeRequest: null,
              }),
            ),
          );
        });
        const provider = yield* GitHubPullRequestProvider.make();

        const before = yield* provider.getChangeRequest({ ...repository, number: 12 });
        assert.deepStrictEqual(before.mergeQueue, { position: null });

        yield* provider.runAction({
          ...repository,
          number: 12,
          action: "enable-auto-merge",
          mergeMethod: "squash",
        });

        const after = yield* provider.getChangeRequest({ ...repository, number: 12 });
        assert.deepStrictEqual(after.mergeQueue, { position: 1 });
      }).pipe(Effect.provide(layer)),
  );

  it.effect("does not let an in-flight base-state read repopulate the cache after runAction", () =>
    Effect.gen(function* () {
      let queued = false;
      let baseReads = 0;
      const pollStarted = yield* Deferred.make<void>();
      const releasePoll = yield* Deferred.make<void>();
      mockExecute.mockImplementation((input) => {
        if (input.args[0] === "api") {
          const stdin = String(input.stdin ?? "");
          if (stdin.includes("mergeStateStatus")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      pullRequest: { mergeStateStatus: "CLEAN", isMergeQueueEnabled: true },
                    },
                  },
                }),
              ),
            );
          }
          baseReads += 1;
          const readNumber = baseReads;
          const payload = JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  baseRef: { compare: { behindBy: 0 } },
                  isMergeQueueEnabled: true,
                  isInMergeQueue: queued,
                  mergeQueueEntry: queued ? { position: 1 } : null,
                },
              },
            },
          });
          if (readNumber === 1) {
            return Deferred.succeed(pollStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releasePoll)),
              Effect.as(processOutput(payload)),
            );
          }
          return Effect.succeed(processOutput(payload));
        }
        if (input.args[0] === "pr" && input.args[1] === "merge") {
          queued = true;
          return Effect.succeed(processOutput(""));
        }
        return Effect.succeed(
          processOutput(
            JSON.stringify({
              number: 12,
              title: "Add the pull request detail panel",
              url: "https://github.com/octocat/example-app/pull/12",
              author: { login: "octocat", is_bot: false },
              headRefName: "feature/pull-request-detail",
              headRefOid: "aaa111",
              baseRefName: "main",
              state: "OPEN",
              mergedAt: null,
              closedAt: null,
              isDraft: false,
              additions: 40,
              deletions: 4,
              changedFiles: 3,
              createdAt: "2026-08-30T10:00:00Z",
              updatedAt: "2026-08-31T10:00:00Z",
              body: "",
              mergeable: "MERGEABLE",
              reviewDecision: "",
              reviewRequests: [],
              reviews: [],
              labels: [],
              statusCheckRollup: [],
              autoMergeRequest: null,
            }),
          ),
        );
      });
      const provider = yield* GitHubPullRequestProvider.make();

      const pollFiber = yield* Effect.forkChild(
        provider.getChangeRequest({ ...repository, number: 12 }),
      );
      yield* Deferred.await(pollStarted);

      yield* provider.runAction({
        ...repository,
        number: 12,
        action: "enable-auto-merge",
        mergeMethod: "squash",
      });

      yield* Deferred.succeed(releasePoll, undefined);
      const stalePoll = yield* Fiber.join(pollFiber);
      assert.deepStrictEqual(stalePoll.mergeQueue, { position: null });

      const after = yield* provider.getChangeRequest({ ...repository, number: 12 });
      assert.deepStrictEqual(after.mergeQueue, { position: 1 });
    }).pipe(Effect.provide(layer)),
  );
});

describe("GitHubPullRequestProvider.submitReview", () => {
  it.effect("sends every line comment on the side its position names", () =>
    Effect.gen(function* () {
      mockExecute.mockReturnValue(Effect.succeed(processOutput("")));
      const provider = yield* GitHubPullRequestProvider.make();

      yield* provider.submitReview({
        ...repository,
        number: 12,
        verdict: "request-changes",
        body: "Two notes.",
        comments: [
          { path: "a.ts", position: { kind: "added", newLine: 12 }, body: "New line" },
          { path: "b.ts", position: { kind: "deleted", oldLine: 7 }, body: "Old line" },
          {
            path: "c.ts",
            position: { kind: "context", oldLine: 3, newLine: 4, side: "left" },
            body: "Context on the left",
          },
          {
            path: "d.ts",
            position: { kind: "context", oldLine: 5, newLine: 6, side: "right" },
            body: "Context on the right",
          },
        ],
      });

      const call = calls()[0];
      assert.deepStrictEqual(call?.args, [
        "api",
        "--method",
        "POST",
        "repos/octocat/example-app/pulls/12/reviews",
        "--input",
        "-",
      ]);
      assert.deepStrictEqual(JSON.parse(call?.stdin ?? "{}"), {
        event: "REQUEST_CHANGES",
        body: "Two notes.",
        comments: [
          { path: "a.ts", line: 12, side: "RIGHT", body: "New line" },
          { path: "b.ts", line: 7, side: "LEFT", body: "Old line" },
          { path: "c.ts", line: 3, side: "LEFT", body: "Context on the left" },
          { path: "d.ts", line: 6, side: "RIGHT", body: "Context on the right" },
        ],
      });
    }).pipe(Effect.provide(layer)),
  );
});

describe("GitHubPullRequestProvider.setReaction", () => {
  it.effect("refuses a subject that belongs to another pull request without mutating", () =>
    Effect.gen(function* () {
      mockExecute.mockReturnValue(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              data: {
                repository: { pullRequest: { id: "PR_here" } },
                node: { id: "IC_1", pullRequest: { id: "PR_elsewhere" } },
              },
            }),
          ),
        ),
      );
      const provider = yield* GitHubPullRequestProvider.make();

      const error = yield* provider
        .setReaction({
          ...repository,
          number: 12,
          subjectId: "IC_1",
          content: "thumbs-up",
          reacted: true,
        })
        .pipe(Effect.flip);

      assert.equal(error.detail, "That comment does not belong to this pull request.");
      // Only the scope read ran; the mutation never reached the host.
      expect(calls()).toHaveLength(1);
      assert.equal(calls()[0]?.stdin?.includes("addReaction"), false);
    }).pipe(Effect.provide(layer)),
  );
});

describe("GitHubPullRequestProvider.setReviewerRequest", () => {
  it.effect("splits people from teams and takes a request back with DELETE", () =>
    Effect.gen(function* () {
      mockExecute.mockReturnValue(Effect.succeed(processOutput("")));
      const provider = yield* GitHubPullRequestProvider.make();

      yield* provider.setReviewerRequest({
        ...repository,
        number: 12,
        reviewers: [
          { id: "hubot", kind: "user" },
          { id: "core", kind: "team" },
          { id: "monalisa", kind: "user" },
        ],
        requested: false,
      });

      const call = calls()[0];
      assert.deepStrictEqual(call?.args, [
        "api",
        "--method",
        "DELETE",
        "repos/octocat/example-app/pulls/12/requested_reviewers",
        "--input",
        "-",
      ]);
      assert.deepStrictEqual(JSON.parse(call?.stdin ?? "{}"), {
        reviewers: ["hubot", "monalisa"],
        team_reviewers: ["core"],
      });
    }).pipe(Effect.provide(layer)),
  );
});

describe("GitHubPullRequestProvider.listChangeRequests", () => {
  const listRow = (input: {
    readonly number: number;
    readonly author: Record<string, unknown>;
  }) => ({
    number: input.number,
    title: `Pull request ${input.number}`,
    url: `https://github.example.com/octocat/example-app/pull/${input.number}`,
    author: input.author,
    headRefName: `feature/${input.number}`,
    baseRefName: "main",
    state: "OPEN",
    mergedAt: null,
    isDraft: false,
    additions: 1,
    deletions: 0,
    createdAt: "2026-08-30T10:00:00Z",
    updatedAt: "2026-08-31T10:00:00Z",
    reviewDecision: "",
    reviewRequests: [],
    labels: [],
  });

  const graphqlListNode = (input: {
    readonly number: number;
    readonly author: Record<string, unknown>;
    readonly overrides?: Record<string, unknown>;
  }) => ({
    ...listRow({ number: input.number, author: input.author }),
    reviewRequests: { nodes: [] },
    labels: { nodes: [] },
    ...input.overrides,
  });

  it.effect("batches uncached protection rules for different base branches", () =>
    Effect.gen(function* () {
      mockExecute.mockImplementation((input) => {
        const repo = input.stdin?.includes("branchProtectionRule")
          ? { ref: null, ref1: null }
          : {
              pullRequests: {
                nodes: ["main", "release"].map((baseRefName, i) =>
                  graphqlListNode({
                    number: i + 1,
                    author: { login: "octocat" },
                    overrides: {
                      baseRefName,
                      headRefOid: "abc",
                      mergeStateStatus: "BLOCKED",
                      isMergeQueueEnabled: false,
                    },
                  }),
                ),
              },
            };
        return Effect.succeed(processOutput(JSON.stringify({ data: { repository: repo } })));
      });
      const provider = yield* GitHubPullRequestProvider.make();
      const list = () => provider.listChangeRequests({ ...repository, state: "open", limit: 30 });
      yield* list();
      yield* list();
      const rules = calls().filter((call) => call.stdin?.includes("branchProtectionRule"));
      assert.lengthOf(rules, 1);
      assert.include(rules[0]?.stdin ?? "", "refs/heads/main");
      assert.include(rules[0]?.stdin ?? "", "refs/heads/release");
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "distinguishes queue failures and missing required checks from ordinary lag on a strict base in one list query",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-31T10:10:00Z"));
        const cases = [
          { gate: "BEHIND", checks: ["CI"] },
          { gate: "BLOCKED", checks: ["Other"] },
          { gate: "BEHIND", checks: ["Other"], running: true },
          { gate: "BEHIND", checks: ["CI"], failed: true },
          { gate: "BLOCKED", checks: ["CI"], queued: true },
          { gate: "BEHIND", checks: ["CI"], disabled: true },
          { gate: "UNKNOWN", checks: [] },
          { gate: "BLOCKED", checks: ["Other"], failing: true },
        ];
        mockExecute.mockImplementation((input) => {
          const query = String(input.stdin ?? "");
          if (query.includes("pullRequests(first:")) {
            assert.ok(query.includes("isMergeQueueEnabled"));
            assert.ok(query.includes("RemovedFromMergeQueueEvent"));
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      pullRequests: {
                        nodes: cases.map((item, i) =>
                          graphqlListNode({
                            number: i + 1,
                            author: {
                              __typename: "User",
                              login: "octocat",
                              avatarUrl: "https://github.example.com/octocat.png",
                            },
                            overrides: {
                              baseRefName: item.disabled ? "release" : "main",
                              headRefOid: "aaa111",
                              id: String(i),
                              mergeStateStatus: item.gate,
                              isMergeQueueEnabled: !item.disabled,
                              isInMergeQueue: !!item.queued,
                              autoMergeRequest: item.failed || item.queued ? null : {},
                              timelineItems: {
                                nodes: item.failed ? [{ reason: "failed_checks" }] : [],
                              },
                              commits: {
                                nodes: [
                                  {
                                    commit: {
                                      statusCheckRollup: {
                                        state: item.failing
                                          ? "FAILURE"
                                          : item.running
                                            ? "PENDING"
                                            : "SUCCESS",
                                        contexts: {
                                          pageInfo: { hasNextPage: false },
                                          nodes: item.checks.map((name) => ({
                                            __typename: "CheckRun",
                                            name,
                                            status: item.running ? "IN_PROGRESS" : "COMPLETED",
                                            conclusion: item.running
                                              ? null
                                              : item.failing
                                                ? "FAILURE"
                                                : "SUCCESS",
                                          })),
                                        },
                                      },
                                    },
                                  },
                                ],
                              },
                            },
                          }),
                        ),
                      },
                    },
                  },
                }),
              ),
            );
          }
          if (query.includes("branchProtectionRule")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      ref: {
                        branchProtectionRule: {
                          requiresStrictStatusChecks: true,
                          requiredStatusChecks: [{ context: "CI", app: null }],
                        },
                      },
                    },
                  },
                }),
              ),
            );
          }
          return Effect.fail(
            new GitHubCli.GitHubCliError({ operation: "execute", detail: "unexpected query" }),
          );
        });
        const provider = yield* GitHubPullRequestProvider.make();
        const rows = yield* provider.listChangeRequests({
          ...repository,
          state: "open",
          limit: 30,
        });
        assert.deepStrictEqual(
          rows.map((row) => row.mergeQueueStatus),
          [
            "enabled",
            "missing-checks",
            "enabled",
            "failed",
            "queued",
            "disabled",
            "missing-checks",
            "enabled",
          ],
        );
        assert.strictEqual(rows[1]?.checksState, "pending");
        assert.ok(rows.every((row) => !row.needsBranchUpdate));
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "keeps queued rows armed and clears rows removed from the queue in a single GraphQL call",
    () =>
      Effect.gen(function* () {
        let queued = true;
        mockExecute.mockImplementation(() =>
          Effect.succeed(
            processOutput(
              JSON.stringify({
                data: {
                  repository: {
                    pullRequests: {
                      nodes: [
                        graphqlListNode({
                          number: 1,
                          author: { __typename: "User", login: "octocat", avatarUrl: null },
                          overrides: { id: "PR_1", isInMergeQueue: queued, autoMergeRequest: null },
                        }),
                        graphqlListNode({
                          number: 2,
                          author: { __typename: "User", login: "octocat", avatarUrl: null },
                          overrides: { id: "PR_2", isInMergeQueue: false, autoMergeRequest: {} },
                        }),
                      ],
                    },
                  },
                },
              }),
            ),
          ),
        );
        const provider = yield* GitHubPullRequestProvider.make();
        const read = () => provider.listChangeRequests({ ...repository, state: "open", limit: 30 });
        assert.deepStrictEqual(
          (yield* read()).map((row) => row.autoMergeEnabled),
          [true, true],
        );
        queued = false;
        assert.deepStrictEqual(
          (yield* read()).map((row) => row.autoMergeEnabled),
          [false, true],
        );
        expect(calls()).toHaveLength(2);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "reads user and bot avatars directly in the single GraphQL list query without follow-up avatar lookups",
    () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValue(
          Effect.succeed(
            processOutput(
              JSON.stringify({
                data: {
                  repository: {
                    pullRequests: {
                      nodes: [
                        graphqlListNode({
                          number: 1,
                          author: {
                            __typename: "User",
                            login: "octocat",
                            id: "U_1",
                            avatarUrl: "https://github.example.com/octocat.png?size=80",
                          },
                        }),
                        graphqlListNode({
                          number: 2,
                          author: {
                            __typename: "Bot",
                            login: "dependabot[bot]",
                            id: "BOT_1",
                            avatarUrl: "https://avatars.example/bot",
                          },
                        }),
                      ],
                    },
                  },
                },
              }),
            ),
          ),
        );
        const provider = yield* GitHubPullRequestProvider.make();

        const rows = yield* provider.listChangeRequests({
          ...repository,
          state: "open",
          limit: 30,
        });

        assert.deepStrictEqual(
          rows.map((row) => [row.number, row.author?.isBot, row.author?.avatarUrl]),
          [
            [1, false, "https://github.example.com/octocat.png?size=80"],
            [2, true, "https://avatars.example/bot"],
          ],
        );
        expect(calls()).toHaveLength(1);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "omits reportedChecks when check contexts are paginated past 100 so required checks are not falsely marked missing",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-31T10:10:00Z"));
        mockExecute.mockImplementation((input) => {
          const query = String(input.stdin ?? "");
          if (query.includes("pullRequests(first:")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      pullRequests: {
                        nodes: [
                          graphqlListNode({
                            number: 7,
                            author: { __typename: "User", login: "octocat", avatarUrl: null },
                            overrides: {
                              id: "PR_7",
                              baseRefName: "main",
                              headRefOid: "abc123",
                              mergeStateStatus: "BLOCKED",
                              isMergeQueueEnabled: true,
                              isInMergeQueue: false,
                              autoMergeRequest: {},
                              commits: {
                                nodes: [
                                  {
                                    commit: {
                                      statusCheckRollup: {
                                        state: "SUCCESS",
                                        contexts: {
                                          pageInfo: { hasNextPage: true },
                                          nodes: [
                                            {
                                              __typename: "CheckRun",
                                              name: "Other",
                                              status: "COMPLETED",
                                              conclusion: "SUCCESS",
                                            },
                                          ],
                                        },
                                      },
                                    },
                                  },
                                ],
                              },
                            },
                          }),
                        ],
                      },
                    },
                  },
                }),
              ),
            );
          }
          return Effect.fail(
            new GitHubCli.GitHubCliError({ operation: "execute", detail: "unexpected query" }),
          );
        });
        const provider = yield* GitHubPullRequestProvider.make();
        const rows = yield* provider.listChangeRequests({
          ...repository,
          state: "open",
          limit: 30,
        });
        assert.strictEqual(rows[0]?.mergeQueueStatus, "enabled");
        assert.strictEqual(rows[0]?.checksState, "success");
        // Omitting `reportedChecks` skips `branchProtectionRule` lookup (otherwise mocked to fail).
        expect(calls()).toHaveLength(1);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "flags missing-checks when a head commit has statusCheckRollup: null and a required check rule exists",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-31T10:10:00Z"));
        mockExecute.mockImplementation((input) => {
          const body = JSON.parse(input.stdin ?? "{}") as { query: string };
          if (body.query.includes("pullRequests(first:")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      pullRequests: {
                        nodes: [
                          graphqlListNode({
                            number: 11,
                            author: { __typename: "User", login: "octocat", avatarUrl: null },
                            overrides: {
                              id: "PR_11",
                              mergeStateStatus: "BLOCKED",
                              isMergeQueueEnabled: true,
                              isInMergeQueue: false,
                              autoMergeRequest: {},
                              commits: {
                                nodes: [{ commit: { statusCheckRollup: null } }],
                              },
                            },
                          }),
                        ],
                      },
                    },
                  },
                }),
              ),
            );
          }
          if (body.query.includes("branchProtectionRule")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      ref: {
                        branchProtectionRule: {
                          requiresStrictStatusChecks: false,
                          requiredStatusChecks: [{ context: "ci/test", app: null }],
                        },
                      },
                    },
                  },
                }),
              ),
            );
          }
          return Effect.fail(
            new GitHubCli.GitHubCliError({ operation: "execute", detail: "unexpected query" }),
          );
        });
        const provider = yield* GitHubPullRequestProvider.make();
        const rows = yield* provider.listChangeRequests({
          ...repository,
          state: "open",
          limit: 30,
        });
        assert.strictEqual(rows[0]?.mergeQueueStatus, "missing-checks");
        assert.strictEqual(rows[0]?.checksState, "pending");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "raises maxOutputBytes above 1 MB for GraphQL PR listings and decodes responses exceeding 1 MB",
    () =>
      Effect.gen(function* () {
        const bigContexts = Array.from({ length: 60 }, (_, index) => ({
          __typename: "CheckRun",
          name: `check-${index}-${"x".repeat(320)}`,
          status: "COMPLETED",
          conclusion: "SUCCESS",
        }));
        const bigNodes = Array.from({ length: 50 }, (_, index) =>
          graphqlListNode({
            number: index + 1,
            author: { __typename: "User", login: "octocat", avatarUrl: null },
            overrides: {
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        state: "SUCCESS",
                        contexts: {
                          pageInfo: { hasNextPage: false },
                          nodes: bigContexts,
                        },
                      },
                    },
                  },
                ],
              },
            },
          }),
        );
        const rawJson = JSON.stringify({
          data: { repository: { pullRequests: { nodes: bigNodes } } },
        });
        assert.isAbove(Buffer.byteLength(rawJson, "utf8"), 1_000_000);
        mockExecute.mockReturnValue(Effect.succeed(processOutput(rawJson)));

        const provider = yield* GitHubPullRequestProvider.make();
        const rows = yield* provider.listChangeRequests({
          ...repository,
          state: "open",
          limit: 50,
        });
        assert.equal(rows.length, 50);
        const listCall = calls()[0];
        assert.isAbove(listCall?.maxOutputBytes ?? 0, 1_000_000);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "falls back to gh pr list on multiline fragment schema rejections such as RemovedFromMergeQueueEvent",
    () =>
      Effect.gen(function* () {
        mockExecute.mockImplementation((input) => {
          const query = String(input.stdin ?? "");
          if (input.args[0] === "api" && query.includes("pullRequests(first:")) {
            return Effect.fail(
              new GitHubCli.GitHubCliError({
                operation: "execute",
                detail: [
                  "gh: GraphQL error",
                  "No such type RemovedFromMergeQueueEvent, so it can't be a fragment condition",
                ].join("\n"),
              }),
            );
          }
          if (input.args[0] === "api") {
            return Effect.succeed(processOutput(JSON.stringify({ data: { nodes: [] } })));
          }
          return Effect.succeed(
            processOutput(
              JSON.stringify([
                listRow({ number: 5, author: { login: "octocat", is_bot: false, id: "U_1" } }),
              ]),
            ),
          );
        });
        const provider = yield* GitHubPullRequestProvider.make();
        const rows = yield* provider.listChangeRequests({
          ...repository,
          host: "ghes-old-fragment.example.com",
          state: "open",
          limit: 30,
        });
        assert.deepStrictEqual(
          rows.map((row) => row.number),
          [5],
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "falls back to gh pr list when an older host rejects merge-queue GraphQL fields and remembers that host",
    () =>
      Effect.gen(function* () {
        mockExecute.mockImplementation((input) => {
          const query = String(input.stdin ?? "");
          if (input.args[0] === "api" && query.includes("pullRequests(first:")) {
            return Effect.fail(
              new GitHubCli.GitHubCliError({
                operation: "execute",
                detail: "Field 'isMergeQueueEnabled' doesn't exist on type 'PullRequest'",
              }),
            );
          }
          if (input.args[0] === "api") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    nodes: [{ login: "dependabot[bot]", avatarUrl: "https://avatars.example/bot" }],
                  },
                }),
              ),
            );
          }
          return Effect.succeed(
            processOutput(
              JSON.stringify([
                listRow({ number: 1, author: { login: "octocat", is_bot: false, id: "U_1" } }),
                listRow({
                  number: 2,
                  author: { login: "dependabot[bot]", is_bot: true, id: "BOT_1" },
                }),
              ]),
            ),
          );
        });
        const provider = yield* GitHubPullRequestProvider.make();

        const first = yield* provider.listChangeRequests({
          ...repository,
          host: "ghes.internal",
          state: "open",
          limit: 30,
        });
        assert.deepStrictEqual(
          first.map((row) => [row.number, row.author?.avatarUrl]),
          [
            [1, "https://github.example.com/octocat.png?size=80"],
            [2, "https://avatars.example/bot"],
          ],
        );

        assert.isFalse(provider.listIncludesWriteAccess?.("ghes.internal"));
        assert.isTrue(provider.listIncludesWriteAccess?.("github.com"));
        // Second call on the same GHES host goes straight to `gh pr list` without retrying GraphQL.
        mockExecute.mockClear();
        const second = yield* provider.listChangeRequests({
          ...repository,
          host: "ghes.internal",
          state: "open",
          limit: 30,
        });
        assert.strictEqual(second.length, 2);
        assert.strictEqual(calls()[0]?.args[0], "pr");
        assert.strictEqual(calls()[0]?.args[1], "list");
      }).pipe(Effect.provide(layer)),
  );
});

describe("GitHubPullRequestProvider.listAuthoredChangeRequests", () => {
  it.effect(
    "checks missing CI for outside repositories in one batch and skips workspace duplicates",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-31T10:10:00Z"));
        const nodes = ["octocat/workspace", "octocat/external"].map((nameWithOwner, number) => ({
          id: nameWithOwner,
          repository: { nameWithOwner },
          number: number + 1,
          title: "Test",
          url: "https://github.com/" + nameWithOwner + "/pull/" + (number + 1),
          headRefName: "fix",
          baseRefName: "main",
          state: "OPEN",
          isMergeQueueEnabled: true,
          mergeStateStatus: "BLOCKED",
          createdAt: "2026-08-30T00:00:00Z",
          updatedAt: "2026-08-31T10:00:00Z",
        }));
        const outside = {
          id: "octocat/external",
          baseRef: { refUpdateRule: { requiredStatusCheckContexts: ["CI"] } },
          commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
        };
        mockExecute.mockImplementation((input) => {
          const body = JSON.parse(input.stdin ?? "{}");
          if (body.query.includes("search(query:")) {
            return Effect.succeed(processOutput(JSON.stringify({ data: { search: { nodes } } })));
          }
          assert.deepStrictEqual(body.variables.ids, ["octocat/external"]);
          return Effect.succeed(processOutput(JSON.stringify({ data: { nodes: [outside] } })));
        });
        const provider = yield* GitHubPullRequestProvider.make();
        const rows = yield* provider.listAuthoredChangeRequests!({
          cwd: repository.cwd,
          state: "open",
          limit: 30,
          includeRepository: (name) => name !== "octocat/workspace",
        });
        assert.deepStrictEqual(
          rows.map((row) => row.mergeQueueStatus),
          ["enabled", "missing-checks"],
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("searches the whole host for the viewer's own work, on stdin", () =>
    Effect.gen(function* () {
      mockExecute.mockReturnValue(
        Effect.succeed(processOutput(JSON.stringify({ data: { search: { nodes: [] } } }))),
      );
      const provider = yield* GitHubPullRequestProvider.make();
      const search = provider.listAuthoredChangeRequests;
      if (search === undefined) {
        return assert.fail("GitHub can search for the viewer's own pull requests");
      }

      yield* search({ cwd: repository.cwd, state: "closed", limit: 30 });

      const call = calls()[0];
      assert.deepStrictEqual(call?.args, ["api", "graphql", "--input", "-"]);
      const body = JSON.parse(call?.stdin ?? "{}") as {
        query: string;
        variables: Record<string, unknown>;
      };
      // GitHub counts a merged pull request as closed as well, so the closed
      // slice has to ask for the unmerged half of that.
      assert.deepStrictEqual(body.variables, {
        q: "is:pr author:@me is:closed is:unmerged",
        first: 30,
      });
      assert.equal(body.query.includes("search(query: $q, type: ISSUE, first: $first)"), true);
    }).pipe(Effect.provide(layer)),
  );
});

describe("GitHubPullRequestProvider viewed files", () => {
  it.effect("paginates viewed file states and reuses the cached PR node id on setFileViewed", () =>
    Effect.gen(function* () {
      mockExecute
        .mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              JSON.stringify({
                data: {
                  repository: {
                    pullRequest: {
                      id: "PR_node_99",
                      files: {
                        nodes: [{ path: "src/first.ts", viewerViewedState: "VIEWED" }],
                        pageInfo: { hasNextPage: true, endCursor: "cursor-page-1" },
                      },
                    },
                  },
                },
              }),
            ),
          ),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              JSON.stringify({
                data: {
                  repository: {
                    pullRequest: {
                      id: "PR_node_99",
                      files: {
                        nodes: [{ path: "src/second.ts", viewerViewedState: "DISMISSED" }],
                        pageInfo: { hasNextPage: false, endCursor: null },
                      },
                    },
                  },
                },
              }),
            ),
          ),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              JSON.stringify({ data: { markFileAsViewed: { pullRequest: { id: "PR_node_99" } } } }),
            ),
          ),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              JSON.stringify({
                data: { unmarkFileAsViewed: { pullRequest: { id: "PR_node_99" } } },
              }),
            ),
          ),
        );

      const provider = yield* GitHubPullRequestProvider.make();
      const viewed = yield* provider.getViewedFiles!({ ...repository, number: 99 });
      assert.equal(viewed.complete, true);
      assert.deepStrictEqual(
        [...viewed.files.entries()],
        [
          ["src/first.ts", "viewed"],
          ["src/second.ts", "dismissed"],
        ],
      );

      yield* provider.setFileViewed!({
        ...repository,
        number: 99,
        path: "src/second.ts",
        viewed: true,
      });
      yield* provider.setFileViewed!({
        ...repository,
        number: 99,
        path: "src/first.ts",
        viewed: false,
      });

      // 2 paginated reads + 2 mutations (no extra node-id lookup query).
      expect(calls()).toHaveLength(4);
      const secondPageBody = JSON.parse(calls()[1]?.stdin ?? "{}") as {
        variables: Record<string, unknown>;
      };
      assert.equal(secondPageBody.variables.after, "cursor-page-1");
      const markBody = JSON.parse(calls()[2]?.stdin ?? "{}") as {
        query: string;
        variables: Record<string, unknown>;
      };
      assert.equal(markBody.query.includes("markFileAsViewed"), true);
      assert.deepStrictEqual(markBody.variables, {
        pullRequestId: "PR_node_99",
        path: "src/second.ts",
      });
      const unmarkBody = JSON.parse(calls()[3]?.stdin ?? "{}") as {
        query: string;
        variables: Record<string, unknown>;
      };
      assert.equal(unmarkBody.query.includes("unmarkFileAsViewed"), true);
      assert.deepStrictEqual(unmarkBody.variables, {
        pullRequestId: "PR_node_99",
        path: "src/first.ts",
      });
    }).pipe(Effect.provide(layer)),
  );
});

describe("GitHubPullRequestProvider removeAgentCreditsOnMerge", () => {
  const stripCreditsLayer = Layer.mergeAll(
    layer,
    ServerSettingsService.layerTest({ removeAgentCreditsOnMerge: true }),
  );

  const mergeCreditsResponse = (
    commits: ReadonlyArray<{ messageHeadline: string; messageBody: string }>,
    overrides?: {
      readonly squashMergeCommitMessage?: string;
      readonly hasNextPage?: boolean;
      readonly endCursor?: string | null;
      readonly headRefOid?: string;
    },
  ) =>
    JSON.stringify({
      data: {
        repository: {
          squashMergeCommitTitle: "PR_TITLE",
          squashMergeCommitMessage: overrides?.squashMergeCommitMessage ?? "COMMIT_MESSAGES",
          mergeCommitTitle: "MERGE_MESSAGE",
          mergeCommitMessage: "PR_TITLE",
          pullRequest: {
            number: 12,
            title: "Ship feature",
            body: "Summary\n\nCo-Authored-By: Claude <noreply@anthropic.com>",
            headRefName: "feat/ship",
            headRefOid: overrides?.headRefOid ?? "1111111111111111111111111111111111111111",
            commits: {
              nodes: commits.map((commit) => ({ commit })),
              pageInfo: {
                hasNextPage: overrides?.hasNextPage ?? false,
                endCursor: overrides?.endCursor ?? null,
              },
            },
          },
        },
      },
    });

  it.effect(
    "strips AI co-author trailers on multi-commit squash, lifts human co-authors to the bottom, and pins headRefOid",
    () =>
      Effect.gen(function* () {
        mockExecute
          .mockReturnValueOnce(
            Effect.succeed(
              processOutput(
                mergeCreditsResponse([
                  {
                    messageHeadline: "Add endpoint",
                    messageBody: "Details here\n\nCo-Authored-By: Alice <alice@example.com>",
                  },
                  {
                    messageHeadline: "Polish tests",
                    messageBody: "Co-Authored-By: Claude Opus 4 <noreply@anthropic.com>",
                  },
                ]),
              ),
            ),
          )
          .mockReturnValueOnce(Effect.succeed(processOutput("")));

        const provider = yield* GitHubPullRequestProvider.make();
        yield* provider.runAction({
          ...repository,
          number: 12,
          action: "merge",
          mergeMethod: "squash",
        });

        assert.equal(calls().length, 2);
        const mergeCall = calls()[1];
        assert.deepStrictEqual(mergeCall?.args, [
          "pr",
          "merge",
          "12",
          "--repo",
          "octocat/example-app",
          "--squash",
          "--match-head-commit",
          "1111111111111111111111111111111111111111",
          "--subject",
          "Ship feature (#12)",
          "--body-file",
          "-",
        ]);
        // Alice's co-author trailer must sit at the end of the squash message, after the second commit.
        assert.strictEqual(
          mergeCall?.stdin,
          "* Add endpoint\n\nDetails here\n\n* Polish tests\n\nCo-Authored-By: Alice <alice@example.com>",
        );
      }).pipe(Effect.provide(stripCreditsLayer)),
  );

  it.effect(
    "strips PR_BODY AI trailers on large PRs without paginating past the first commit page",
    () =>
      Effect.gen(function* () {
        mockExecute
          .mockReturnValueOnce(
            Effect.succeed(
              processOutput(
                mergeCreditsResponse([{ messageHeadline: "Commit 1", messageBody: "" }], {
                  squashMergeCommitMessage: "PR_BODY",
                  hasNextPage: true,
                  endCursor: "cursor-page-2",
                }),
              ),
            ),
          )
          .mockReturnValueOnce(Effect.succeed(processOutput("")));

        const provider = yield* GitHubPullRequestProvider.make();
        yield* provider.runAction({
          ...repository,
          number: 12,
          action: "merge",
          mergeMethod: "squash",
        });

        assert.equal(calls().length, 2);
        assert.strictEqual(calls()[1]?.stdin, "Summary");
      }).pipe(Effect.provide(stripCreditsLayer)),
  );

  it.effect("uses plain gh pr merge when commits contain no AI co-author trailers", () =>
    Effect.gen(function* () {
      mockExecute
        .mockReturnValueOnce(
          Effect.succeed(
            processOutput(
              mergeCreditsResponse([
                {
                  messageHeadline: "Add endpoint",
                  messageBody: "Co-Authored-By: Alice <alice@example.com>",
                },
              ]),
            ),
          ),
        )
        .mockReturnValueOnce(Effect.succeed(processOutput("")));

      const provider = yield* GitHubPullRequestProvider.make();
      yield* provider.runAction({
        ...repository,
        number: 12,
        action: "merge",
        mergeMethod: "squash",
      });

      assert.deepStrictEqual(calls()[1]?.args, [
        "pr",
        "merge",
        "12",
        "--repo",
        "octocat/example-app",
        "--squash",
      ]);
      assert.equal(calls()[1]?.stdin, undefined);
    }).pipe(Effect.provide(stripCreditsLayer)),
  );

  it.effect(
    "prepares stripped message before the auto-merge readiness check and skips rebase merges",
    () =>
      Effect.gen(function* () {
        mockExecute
          .mockReturnValueOnce(
            Effect.succeed(
              processOutput(
                mergeCreditsResponse([
                  {
                    messageHeadline: "Fix",
                    messageBody: "Co-Authored-By: Codex <codex@openai.com>",
                  },
                ]),
              ),
            ),
          )
          .mockReturnValueOnce(
            Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      pullRequest: { mergeStateStatus: "CLEAN", isMergeQueueEnabled: false },
                    },
                  },
                }),
              ),
            ),
          );

        const provider = yield* GitHubPullRequestProvider.make();
        const error = yield* provider
          .runAction({
            ...repository,
            number: 12,
            action: "enable-auto-merge",
            mergeMethod: "squash",
          })
          .pipe(Effect.flip);

        assert.equal(error._tag, "PullRequestProviderError");
        // Both GraphQL queries ran (credits first, readiness second), and gh pr merge was never invoked.
        assert.equal(calls().length, 2);
        assert.include(calls()[0]?.stdin ?? "", "squashMergeCommitTitle");
        assert.include(calls()[1]?.stdin ?? "", "mergeStateStatus");

        mockExecute.mockReset();
        mockExecute.mockReturnValueOnce(Effect.succeed(processOutput("")));
        yield* provider.runAction({
          ...repository,
          number: 12,
          action: "merge",
          mergeMethod: "rebase",
        });
        // Rebase skips GraphQL message rewriting completely.
        assert.equal(calls().length, 1);
        assert.deepStrictEqual(calls()[0]?.args, [
          "pr",
          "merge",
          "12",
          "--repo",
          "octocat/example-app",
          "--rebase",
        ]);
      }).pipe(Effect.provide(stripCreditsLayer)),
  );
});

describe("GitHubPullRequestProvider host scoping", () => {
  it.effect("pins GHES host on --repo, --hostname, viewer lookup, and internal caches", () =>
    Effect.gen(function* () {
      mockExecute.mockImplementation((input) => {
        if (input.args[0] === "auth") {
          return Effect.succeed(
            processOutput(
              JSON.stringify({
                hosts: {
                  "github.com": [
                    { state: "success", active: true, host: "github.com", login: "oss-user" },
                  ],
                  "github.acme.internal": [
                    {
                      state: "success",
                      active: true,
                      host: "github.acme.internal",
                      login: "corp-user",
                    },
                  ],
                },
              }),
            ),
          );
        }
        if (input.args[0] === "api" && String(input.stdin).includes("markFileAsViewed")) {
          return Effect.succeed(processOutput(JSON.stringify({ data: {} })));
        }
        if (input.args[0] === "api" && String(input.stdin).includes("repository(owner:")) {
          const isEnterprise = input.host === "github.acme.internal";
          return Effect.succeed(
            processOutput(
              JSON.stringify({
                data: {
                  repository: {
                    pullRequest: {
                      id: isEnterprise ? "PR_GHES_42" : "PR_COM_42",
                    },
                  },
                },
              }),
            ),
          );
        }
        return Effect.succeed(processOutput(""));
      });

      const provider = yield* GitHubPullRequestProvider.make();

      const comViewer = yield* provider.getViewer({ cwd: "/repo", host: "github.com" });
      const ghesViewer = yield* provider.getViewer({
        cwd: "/repo",
        host: "github.acme.internal",
      });
      assert.equal(comViewer, "oss-user");
      assert.equal(ghesViewer, "corp-user");

      yield* provider.runAction({
        cwd: "/repo",
        host: "github.acme.internal",
        repository: "acme/app",
        number: 42,
        action: "close",
      });
      const closeCall = calls().find((call) => call.args[0] === "pr" && call.args[1] === "close");
      assert.equal(closeCall?.host, "github.acme.internal");
      assert.deepStrictEqual(closeCall?.args, [
        "pr",
        "close",
        "42",
        "--repo",
        "github.acme.internal/acme/app",
      ]);

      assert.isDefined(provider.setFileViewed);
      yield* provider.setFileViewed!({
        cwd: "/repo",
        host: "github.com",
        repository: "acme/app",
        number: 42,
        path: "src/index.ts",
        viewed: true,
      });
      yield* provider.setFileViewed!({
        cwd: "/repo",
        host: "github.acme.internal",
        repository: "acme/app",
        number: 42,
        path: "src/index.ts",
        viewed: true,
      });

      const markCalls = calls().filter((call) => String(call.stdin).includes("markFileAsViewed"));
      assert.equal(markCalls.length, 2);
      assert.include(String(markCalls[0]?.stdin), '"pullRequestId":"PR_COM_42"');
      assert.deepStrictEqual(markCalls[0]?.args, ["api", "graphql", "--input", "-"]);
      assert.include(String(markCalls[1]?.stdin), '"pullRequestId":"PR_GHES_42"');
      assert.deepStrictEqual(markCalls[1]?.args, [
        "api",
        "graphql",
        "--hostname",
        "github.acme.internal",
        "--input",
        "-",
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "rejects host-prefixed or flag-shaped GitHub repository inputs before invoking gh",
    () =>
      Effect.gen(function* () {
        const provider = yield* GitHubPullRequestProvider.make();
        const hostPrefixed = yield* provider
          .runAction({
            cwd: "/repo",
            host: "github.com",
            repository: "github.acme.internal/acme/app",
            number: 42,
            action: "close",
          })
          .pipe(Effect.flip);
        const flagLike = yield* provider
          .getRepositoryAccess({
            cwd: "/repo",
            host: "github.com",
            repository: "-evil/app",
          })
          .pipe(Effect.flip);

        assert.match(hostPrefixed.detail, /Invalid GitHub repository/);
        assert.match(flagLike.detail, /Invalid GitHub repository/);
        assert.deepStrictEqual(calls(), []);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "passes --match-head-commit when expectedHeadSha is supplied on ordinary and cleaned-message merges",
    () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValueOnce(Effect.succeed(processOutput("")));
        const provider = yield* GitHubPullRequestProvider.make();
        yield* provider.runAction({
          ...repository,
          number: 42,
          action: "merge",
          mergeMethod: "squash",
          expectedHeadSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        });

        assert.deepStrictEqual(calls()[0]?.args, [
          "pr",
          "merge",
          "42",
          "--repo",
          "octocat/example-app",
          "--squash",
          "--match-head-commit",
          "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "prefers caller expectedHeadSha over a later GraphQL headRefOid when stripping AI trailers",
    () =>
      Effect.gen(function* () {
        const stripCreditsLayer = Layer.mergeAll(
          layer,
          ServerSettingsService.layerTest({ removeAgentCreditsOnMerge: true }),
        );
        mockExecute
          .mockReturnValueOnce(
            Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      squashMergeCommitTitle: "PR_TITLE",
                      squashMergeCommitMessage: "COMMIT_MESSAGES",
                      mergeCommitTitle: "MERGE_MESSAGE",
                      mergeCommitMessage: "PR_TITLE",
                      pullRequest: {
                        number: 12,
                        title: "Ship feature",
                        body: "Summary",
                        headRefName: "feat/ship",
                        headRefOid: "2222222222222222222222222222222222222222",
                        commits: {
                          nodes: [
                            {
                              commit: {
                                messageHeadline: "Polish",
                                messageBody:
                                  "Co-Authored-By: Claude Opus 4 <noreply@anthropic.com>",
                              },
                            },
                          ],
                          pageInfo: { hasNextPage: false, endCursor: null },
                        },
                      },
                    },
                  },
                }),
              ),
            ),
          )
          .mockReturnValueOnce(Effect.succeed(processOutput("")));

        yield* Effect.gen(function* () {
          const provider = yield* GitHubPullRequestProvider.make();
          yield* provider.runAction({
            ...repository,
            number: 12,
            action: "merge",
            mergeMethod: "squash",
            expectedHeadSha: "1111111111111111111111111111111111111111",
          });
        }).pipe(Effect.provide(stripCreditsLayer));

        const mergeCall = calls()[1];
        assert.include(mergeCall?.args ?? [], "--match-head-commit");
        const shaIndex = (mergeCall?.args ?? []).indexOf("--match-head-commit");
        assert.equal(mergeCall?.args[shaIndex + 1], "1111111111111111111111111111111111111111");
      }),
  );

  it.effect(
    "falls back without compare on GraphQL error, paginates unresolved threads, and keeps detail alive when branch rules fail",
    () =>
      Effect.gen(function* () {
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "pr" && input.args[1] === "view") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  number: 12,
                  title: "Fork update",
                  url: "https://github.com/octocat/example-app/pull/12",
                  author: { login: "octocat", is_bot: false },
                  headRefName: "fork-branch",
                  headRefOid: "aaa111",
                  baseRefName: "main",
                  baseRefOid: "bbb222",
                  state: "OPEN",
                  mergedAt: null,
                  closedAt: null,
                  isDraft: false,
                  additions: 10,
                  deletions: 2,
                  changedFiles: 1,
                  createdAt: "2026-08-30T10:00:00Z",
                  updatedAt: "2026-08-31T10:00:00Z",
                  body: "",
                  mergeable: "MERGEABLE",
                  mergeStateStatus: "BEHIND",
                  reviewDecision: "",
                  reviewRequests: [],
                  reviews: [],
                  labels: [],
                  statusCheckRollup: [],
                  autoMergeRequest: null,
                }),
              ),
            );
          }
          const stdin = String(input.stdin ?? "");
          if (stdin.includes("compare(")) {
            return Effect.succeed({
              ...processOutput(""),
              exitCode: ChildProcessSpawner.ExitCode(1),
              stderr: "GraphQL: Could not resolve to a Comparison",
            });
          }
          if (stdin.includes("branchProtectionRule")) {
            return Effect.succeed({
              ...processOutput(""),
              exitCode: ChildProcessSpawner.ExitCode(1),
              stderr: "FORBIDDEN",
            });
          }
          if (stdin.includes("$after: String")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      pullRequest: {
                        reviewThreads: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [{ isResolved: false }, { isResolved: true }],
                        },
                      },
                    },
                  },
                }),
              ),
            );
          }
          return Effect.succeed(
            processOutput(
              JSON.stringify({
                data: {
                  repository: {
                    pullRequest: {
                      viewerCanUpdateBranch: true,
                      isMergeQueueEnabled: true,
                      isInMergeQueue: false,
                      mergeQueueEntry: null,
                      reviewThreads: {
                        pageInfo: { hasNextPage: true, endCursor: "cursor-2" },
                        nodes: [{ isResolved: false }, { isResolved: false }],
                      },
                    },
                  },
                },
              }),
            ),
          );
        });

        const provider = yield* GitHubPullRequestProvider.make();
        const detail = yield* provider.getChangeRequest({ ...repository, number: 12 });

        assert.strictEqual(detail.behindBy, null);
        assert.strictEqual(detail.viewerCanUpdateBranch, true);
        assert.deepStrictEqual(detail.mergeQueue, { position: null });
        assert.strictEqual(detail.unresolvedThreadCount, 3);
        assert.strictEqual(detail.unresolvedThreadCountIncomplete, undefined);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "re-runs unique failing GitHub Actions workflow runs and fails cleanly when none failed",
    () =>
      Effect.gen(function* () {
        mockExecute
          .mockReturnValueOnce(
            Effect.succeed(
              processOutput(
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
                                        name: "lint",
                                        status: "COMPLETED",
                                        conclusion: "FAILURE",
                                        completedAt: "2026-08-31T10:00:00Z",
                                        checkSuite: {
                                          workflowRun: {
                                            databaseId: 501,
                                            workflow: { name: "CI" },
                                          },
                                        },
                                      },
                                      {
                                        __typename: "CheckRun",
                                        name: "test",
                                        status: "COMPLETED",
                                        conclusion: "FAILURE",
                                        completedAt: "2026-08-31T10:00:00Z",
                                        checkSuite: {
                                          workflowRun: {
                                            databaseId: 501,
                                            workflow: { name: "CI" },
                                          },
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
            ),
          )
          .mockReturnValueOnce(Effect.succeed(processOutput("")));

        const provider = yield* GitHubPullRequestProvider.make();
        yield* provider.runAction({
          ...repository,
          number: 42,
          action: "rerun-failed-checks",
        });

        assert.deepStrictEqual(calls()[1]?.args, [
          "run",
          "rerun",
          "501",
          "--failed",
          "--repo",
          "octocat/example-app",
        ]);

        mockExecute.mockReturnValueOnce(
          Effect.succeed(
            processOutput(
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
                                  nodes: [],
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
          ),
        );
        const err = yield* provider
          .runAction({ ...repository, number: 42, action: "rerun-failed-checks" })
          .pipe(Effect.flip);
        assert.match(err.detail, /no failed GitHub Actions checks/i);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "paginates conversation review threads and marks truncated when comments overflow",
    () =>
      Effect.gen(function* () {
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "pr" && input.args[1] === "view") {
            return Effect.succeed(
              processOutput(JSON.stringify({ comments: [], reviews: [], commits: [] })),
            );
          }
          const stdin = String(input.stdin ?? "");
          if (stdin.includes("$after: String")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      pullRequest: {
                        reviewThreads: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              id: "RT_2",
                              isResolved: false,
                              isOutdated: false,
                              path: "src/b.ts",
                              line: 8,
                              diffSide: "RIGHT",
                              comments: {
                                pageInfo: { hasNextPage: false },
                                nodes: [
                                  {
                                    id: "PRRC_2",
                                    body: "Second page thread",
                                    createdAt: "2026-08-31T11:00:00Z",
                                    url: "https://github.com/octocat/example-app/pull/12#discussion_r2",
                                    author: { login: "hubot" },
                                    reactionGroups: [],
                                  },
                                ],
                              },
                            },
                          ],
                        },
                      },
                    },
                  },
                }),
              ),
            );
          }
          return Effect.succeed(
            processOutput(
              JSON.stringify({
                data: {
                  repository: {
                    pullRequest: {
                      reactionGroups: [],
                      comments: { pageInfo: { hasNextPage: true }, nodes: [] },
                      reviews: { pageInfo: { hasNextPage: false }, nodes: [] },
                      reviewThreads: {
                        pageInfo: { hasNextPage: true, endCursor: "cursor-t2" },
                        nodes: [
                          {
                            id: "RT_1",
                            isResolved: false,
                            isOutdated: false,
                            path: "src/a.ts",
                            line: 3,
                            diffSide: "RIGHT",
                            comments: {
                              pageInfo: { hasNextPage: false },
                              nodes: [
                                {
                                  id: "PRRC_1",
                                  body: "First page thread",
                                  createdAt: "2026-08-31T10:00:00Z",
                                  url: "https://github.com/octocat/example-app/pull/12#discussion_r1",
                                  author: { login: "hubot" },
                                  reactionGroups: [],
                                },
                              ],
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              }),
            ),
          );
        });

        const provider = yield* GitHubPullRequestProvider.make();
        const activity = yield* provider.getChangeRequestActivity({ ...repository, number: 12 });
        assert.deepStrictEqual(
          activity.reviewThreads.map((thread) => thread.id),
          ["RT_1", "RT_2"],
        );
        assert.strictEqual(activity.truncated, true);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "merges org teams into reviewer candidates and ignores org-team permission errors",
    () =>
      Effect.gen(function* () {
        mockExecute
          .mockReturnValueOnce(
            Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      assignableUsers: { nodes: [{ login: "hubot", name: "Hubot" }] },
                      pullRequest: {
                        author: { login: "octocat" },
                        reviewRequests: {
                          nodes: [{ requestedReviewer: { slug: "core", name: "Core" } }],
                        },
                      },
                    },
                  },
                }),
              ),
            ),
          )
          .mockReturnValueOnce(
            Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      owner: {
                        teams: {
                          nodes: [
                            { slug: "core", name: "Core", avatarUrl: null },
                            { slug: "infra", name: "Infra", avatarUrl: null },
                          ],
                        },
                      },
                    },
                  },
                }),
              ),
            ),
          );

        const provider = yield* GitHubPullRequestProvider.make();
        const result = yield* provider.listReviewerCandidates({ ...repository, number: 12 });
        assert.deepStrictEqual(
          result.candidates.map((candidate) => [candidate.id, candidate.kind, candidate.requested]),
          [
            ["core", "team", true],
            ["hubot", "user", false],
            ["infra", "team", false],
          ],
        );

        // Personal repos or restricted tokens fail the org teams query without breaking reviewer listing.
        mockExecute
          .mockReturnValueOnce(
            Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      assignableUsers: { nodes: [{ login: "hubot", name: "Hubot" }] },
                      pullRequest: {
                        author: { login: "octocat" },
                        reviewRequests: { nodes: [] },
                      },
                    },
                  },
                }),
              ),
            ),
          )
          .mockReturnValueOnce(
            Effect.succeed({
              ...processOutput(""),
              exitCode: ChildProcessSpawner.ExitCode(1),
              stderr: "FORBIDDEN",
            }),
          );
        const fallbackResult = yield* provider.listReviewerCandidates({
          ...repository,
          number: 12,
        });
        assert.deepStrictEqual(
          fallbackResult.candidates.map((candidate) => candidate.id),
          ["hubot"],
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "marks blocked open PRs on a strict base branch with needsBranchUpdate on a cold list",
    () =>
      Effect.gen(function* () {
        mockExecute.mockImplementation((input) => {
          const stdin = String(input.stdin ?? "");
          if (stdin.includes("pullRequests(first:")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      pullRequests: {
                        nodes: [
                          {
                            number: 1256,
                            title: "Stuck behind strict main",
                            url: "https://github.com/octocat/example-app/pull/1256",
                            author: { __typename: "User", login: "octocat", avatarUrl: null },
                            headRefName: "fix/stuck",
                            headRefOid: "aaa111",
                            baseRefName: "main",
                            state: "OPEN",
                            mergedAt: null,
                            closedAt: null,
                            isDraft: false,
                            additions: 10,
                            deletions: 2,
                            createdAt: "2026-08-30T10:00:00Z",
                            updatedAt: "2026-08-31T10:00:00Z",
                            mergeable: "MERGEABLE",
                            mergeStateStatus: "BLOCKED",
                            reviewDecision: "APPROVED",
                            reviewRequests: { nodes: [] },
                            labels: { nodes: [] },
                            commits: { nodes: [] },
                            autoMergeRequest: { enabledAt: "2026-08-31T09:00:00Z" },
                            isInMergeQueue: false,
                            isMergeQueueEnabled: false,
                          },
                        ],
                      },
                    },
                  },
                }),
              ),
            );
          }
          if (stdin.includes("branchProtectionRule")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      ref: {
                        branchProtectionRule: {
                          requiresStrictStatusChecks: true,
                          requiresConversationResolution: true,
                          requiredStatusChecks: [],
                        },
                        refUpdateRule: null,
                      },
                    },
                  },
                }),
              ),
            );
          }
          if (stdin.includes("compare(headRef:")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    repository: {
                      p0: { baseRef: { compare: { behindBy: 4 } } },
                    },
                  },
                }),
              ),
            );
          }
          return Effect.succeed(processOutput(JSON.stringify({ data: { nodes: [] } })));
        });

        const provider = yield* GitHubPullRequestProvider.make();
        const rows = yield* provider.listChangeRequests({
          ...repository,
          state: "open",
          limit: 20,
        });
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0]?.mergeGate, "blocked");
        assert.strictEqual(rows[0]?.needsBranchUpdate, true);
      }).pipe(Effect.provide(layer)),
  );
});
