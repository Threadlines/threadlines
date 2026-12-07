// @effect-diagnostics preferSchemaOverJson:off
import { assert, afterEach, describe, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import * as AzureDevOpsCli from "../sourceControl/AzureDevOpsCli.ts";
import type * as VcsProcess from "../vcs/VcsProcess.ts";
import * as AzureDevOpsPullRequestProvider from "./AzureDevOpsPullRequestProvider.ts";

const processOutput = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const mockExecute = vi.fn<AzureDevOpsCli.AzureDevOpsCliShape["execute"]>();
const mockRest = vi.fn<AzureDevOpsCli.AzureDevOpsCliShape["rest"]>();

const layer = Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
  execute: mockExecute,
  rest: mockRest,
});

// The recorded path of an Azure remote; `az` takes the repository's own name and
// reads the organisation and project from the checkout it detects.
const repository = { cwd: "/workspaces/tools", repository: "acme/Platform/_git/tools" };

const calls = () => mockExecute.mock.calls.map(([input]) => input);
const restCalls = () => mockRest.mock.calls.map(([input]) => input);

const samplePullRequestJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    pullRequestId: 7,
    title: "Tidy the toolbox",
    status: "active",
    sourceRefName: "refs/heads/feature/tidy",
    targetRefName: "refs/heads/main",
    lastMergeSourceCommit: { commitId: "abcdef1234567890abcdef1234567890abcdef12" },
    creationDate: "2026-08-30T10:00:00Z",
    url: "https://dev.azure.com/acme/_apis/git/repositories/repo-guid/pullRequests/7",
    repository: { name: "tools", project: { name: "Platform" } },
    ...overrides,
  });

afterEach(() => {
  mockExecute.mockReset();
  mockRest.mockReset();
});

describe("AzureDevOpsPullRequestProvider.listChangeRequests", () => {
  it.effect("asks for the repository by its own name, dropping the recorded path", () =>
    Effect.gen(function* () {
      mockExecute.mockReturnValue(Effect.succeed(processOutput("[]")));
      const provider = yield* AzureDevOpsPullRequestProvider.make();

      yield* provider.listChangeRequests({ ...repository, state: "merged", limit: 30 });

      assert.deepStrictEqual(calls()[0]?.args, [
        "repos",
        "pr",
        "list",
        "--detect",
        "true",
        "--repository",
        "tools",
        "--status",
        "completed",
        "--include-links",
        "--top",
        "30",
        "--only-show-errors",
        "--output",
        "json",
      ]);
    }).pipe(Effect.provide(layer)),
  );
});

describe("AzureDevOpsPullRequestProvider.runAction", () => {
  const cases = [
    {
      name: "merges by completing the pull request, squashing when asked",
      input: { action: "merge", mergeMethod: "squash" },
      args: ["--status", "completed", "--squash", "true"],
    },
    {
      name: "arms auto-complete with the squash choice stored alongside",
      input: { action: "enable-auto-merge", mergeMethod: "merge" },
      args: ["--auto-complete", "true", "--squash", "false"],
    },
    {
      name: "disarms auto-complete",
      input: { action: "disable-auto-merge" },
      args: ["--auto-complete", "false"],
    },
    {
      name: "turns a pull request back into a draft",
      input: { action: "draft" },
      args: ["--draft", "true"],
    },
    {
      name: "reopens by reactivating",
      input: { action: "reopen" },
      args: ["--status", "active"],
    },
  ] as const;

  for (const testCase of cases) {
    it.effect(testCase.name, () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValue(Effect.succeed(processOutput("")));
        const provider = yield* AzureDevOpsPullRequestProvider.make();

        yield* provider.runAction({ ...repository, number: 7, ...testCase.input });

        assert.deepStrictEqual(calls()[0]?.args, [
          "repos",
          "pr",
          "update",
          "--detect",
          "true",
          "--id",
          "7",
          ...testCase.args,
          "--only-show-errors",
          "--output",
          "json",
        ]);
      }).pipe(Effect.provide(layer)),
    );
  }
});

describe("AzureDevOpsPullRequestProvider.updateChangeRequest", () => {
  it.effect("keeps the new words in one argument, so a leading dash is not read as a flag", () =>
    Effect.gen(function* () {
      mockExecute.mockReturnValue(Effect.succeed(processOutput("")));
      const provider = yield* AzureDevOpsPullRequestProvider.make();

      yield* provider.updateChangeRequest({
        ...repository,
        number: 7,
        body: "- Tidies the toolbox",
      });

      assert.deepStrictEqual(calls()[0]?.args, [
        "repos",
        "pr",
        "update",
        "--detect",
        "true",
        "--id",
        "7",
        "--description=- Tidies the toolbox",
        "--only-show-errors",
        "--output",
        "json",
      ]);
    }).pipe(Effect.provide(layer)),
  );
});

describe("AzureDevOpsPullRequestProvider.setReviewerRequest", () => {
  it.effect("takes a request back with one --reviewers, which az reads as a list", () =>
    Effect.gen(function* () {
      mockExecute.mockReturnValue(Effect.succeed(processOutput("")));
      const provider = yield* AzureDevOpsPullRequestProvider.make();

      yield* provider.setReviewerRequest({
        ...repository,
        number: 7,
        reviewers: [
          { id: "hubot@acme.test", kind: "user" },
          { id: "monalisa@acme.test", kind: "user" },
        ],
        requested: false,
      });

      assert.deepStrictEqual(calls()[0]?.args, [
        "repos",
        "pr",
        "reviewer",
        "remove",
        "--detect",
        "true",
        "--id",
        "7",
        "--reviewers",
        "hubot@acme.test",
        "monalisa@acme.test",
        "--only-show-errors",
        "--output",
        "json",
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses a reviewer shaped like a flag without running az", () =>
    Effect.gen(function* () {
      const provider = yield* AzureDevOpsPullRequestProvider.make();

      const error = yield* provider
        .setReviewerRequest({
          ...repository,
          number: 7,
          reviewers: [{ id: "--query", kind: "user" }],
          requested: true,
        })
        .pipe(Effect.flip);

      assert.equal(
        error.detail,
        "Azure DevOps takes a reviewer's email address, display name or id.",
      );
      assert.deepStrictEqual(calls(), []);
    }).pipe(Effect.provide(layer)),
  );
});

describe("AzureDevOpsPullRequestProvider.getDiff", () => {
  it.effect("refuses without running az, there being no patch to produce", () =>
    Effect.gen(function* () {
      const provider = yield* AzureDevOpsPullRequestProvider.make();

      const error = yield* provider.getDiff({ ...repository, number: 7 }).pipe(Effect.flip);

      assert.equal(error.detail, "Azure DevOps cannot produce a patch for a pull request.");
      assert.deepStrictEqual(calls(), []);
    }).pipe(Effect.provide(layer)),
  );
});

describe("AzureDevOpsPullRequestProvider.getRepositoryAccess", () => {
  it.effect("reports unknown write access instead of claiming push permission", () =>
    Effect.gen(function* () {
      mockExecute.mockReturnValue(
        Effect.succeed(processOutput(JSON.stringify({ defaultBranch: "refs/heads/main" }))),
      );
      const provider = yield* AzureDevOpsPullRequestProvider.make();

      const access = yield* provider.getRepositoryAccess(repository);

      assert.deepStrictEqual(access, {
        writeAccess: "unknown",
        mergeMethods:
          AzureDevOpsPullRequestProvider.AZURE_DEVOPS_PULL_REQUEST_CAPABILITIES.mergeMethods,
        defaultBranch: "main",
      });
    }).pipe(Effect.provide(layer)),
  );

  it("classifies missing azure-devops extension failures as missing-tool", () => {
    assert.equal(
      AzureDevOpsPullRequestProvider.classifyAzureDevOpsFailure(
        "The command requires the extension azure-devops.",
      ),
      "missing-tool",
    );
  });
});

describe("AzureDevOpsPullRequestProvider conversation comments", () => {
  it("declares conversation comment and edit capabilities while keeping diff disabled", () => {
    assert.equal(
      AzureDevOpsPullRequestProvider.AZURE_DEVOPS_PULL_REQUEST_CAPABILITIES.comment,
      true,
    );
    assert.equal(
      AzureDevOpsPullRequestProvider.AZURE_DEVOPS_PULL_REQUEST_CAPABILITIES.edit.comment,
      true,
    );
    assert.equal(AzureDevOpsPullRequestProvider.AZURE_DEVOPS_PULL_REQUEST_CAPABILITIES.diff, false);
  });

  it.effect("reads detail headSha and loads conversation threads via AzureDevOpsCli.rest", () =>
    Effect.gen(function* () {
      mockExecute.mockImplementation((input) => {
        if (input.args[0] === "account") {
          return Effect.succeed(processOutput(JSON.stringify({ name: "alice@acme.test" })));
        }
        return Effect.succeed(processOutput(samplePullRequestJson()));
      });
      mockRest.mockReturnValue(
        Effect.succeed(
          processOutput(
            JSON.stringify({
              value: [
                {
                  id: 12,
                  comments: [
                    {
                      id: 1,
                      content: "Looks good",
                      publishedDate: "2026-08-31T10:00:00Z",
                      author: { uniqueName: "alice@acme.test" },
                    },
                  ],
                },
              ],
            }),
          ),
        ),
      );

      const provider = yield* AzureDevOpsPullRequestProvider.make();
      const detail = yield* provider.getChangeRequest({ ...repository, number: 7 });
      assert.equal(detail.headSha, "abcdef1234567890abcdef1234567890abcdef12");

      const activity = yield* provider.getChangeRequestActivity({ ...repository, number: 7 });
      assert.equal(activity.comments.length, 1);
      assert.equal(activity.comments[0]?.id, "12:1");
      assert.equal(activity.comments[0]?.viewerIsAuthor, true);
      assert.deepStrictEqual(restCalls()[0], {
        operation: "activity",
        cwd: repository.cwd,
        method: "get",
        url: "https://dev.azure.com/acme/Platform/_apis/git/repositories/tools/pullRequests/7/threads?api-version=7.1",
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("posts a conversation comment via AzureDevOpsCli.rest", () =>
    Effect.gen(function* () {
      mockExecute.mockReturnValue(Effect.succeed(processOutput(samplePullRequestJson())));
      mockRest.mockReturnValue(Effect.succeed(processOutput(JSON.stringify({ id: 42 }))));
      const provider = yield* AzureDevOpsPullRequestProvider.make();

      const result = yield* provider.comment({
        ...repository,
        number: 7,
        body: "- Looks good to merge",
      });

      assert.deepStrictEqual(result, { url: null });
      assert.deepStrictEqual(restCalls()[0], {
        operation: "comment",
        cwd: repository.cwd,
        method: "post",
        url: "https://dev.azure.com/acme/Platform/_apis/git/repositories/tools/pullRequests/7/threads?api-version=7.1",
        body: {
          comments: [
            {
              parentCommentId: 0,
              content: "- Looks good to merge",
              commentType: 1,
            },
          ],
          status: 1,
        },
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses to post a comment when the pull request belongs to another repository", () =>
    Effect.gen(function* () {
      mockExecute.mockReturnValue(
        Effect.succeed(
          processOutput(
            samplePullRequestJson({
              repository: { name: "other-repo", project: { name: "Platform" } },
            }),
          ),
        ),
      );
      const provider = yield* AzureDevOpsPullRequestProvider.make();

      const error = yield* provider
        .comment({
          ...repository,
          number: 7,
          body: "Should not post",
        })
        .pipe(Effect.flip);

      assert.include(error.detail, "does not belong to");
      assert.deepStrictEqual(restCalls(), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("edits an existing conversation comment via PATCH", () =>
    Effect.gen(function* () {
      mockExecute.mockReturnValue(Effect.succeed(processOutput(samplePullRequestJson())));
      mockRest.mockReturnValue(Effect.succeed(processOutput(JSON.stringify({ id: 2 }))));
      const provider = yield* AzureDevOpsPullRequestProvider.make();

      yield* provider.updateComment({
        ...repository,
        number: 7,
        commentId: "12:2",
        kind: "issue-comment",
        body: "Updated remark",
      });

      assert.deepStrictEqual(restCalls()[0], {
        operation: "updateComment",
        cwd: repository.cwd,
        method: "patch",
        url: "https://dev.azure.com/acme/Platform/_apis/git/repositories/tools/pullRequests/7/threads/12/comments/2?api-version=7.1",
        body: { content: "Updated remark" },
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("rejects malformed comment ids and review-comment edits without calling az", () =>
    Effect.gen(function* () {
      const provider = yield* AzureDevOpsPullRequestProvider.make();

      const badIdError = yield* provider
        .updateComment({
          ...repository,
          number: 7,
          commentId: "12/../99:1",
          kind: "issue-comment",
          body: "nope",
        })
        .pipe(Effect.flip);
      assert.include(badIdError.detail, "threadId:commentId");

      const wrongKindError = yield* provider
        .updateComment({
          ...repository,
          number: 7,
          commentId: "12:1",
          kind: "review-comment",
          body: "nope",
        })
        .pipe(Effect.flip);
      assert.include(wrongKindError.detail, "conversation comments");

      assert.deepStrictEqual(calls(), []);
      assert.deepStrictEqual(restCalls(), []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "resolves checkout org/project/repo for legacy bare repository names and rejects cross-project PRs",
    () =>
      Effect.gen(function* () {
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "repos" && input.args[1] === "show") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  name: "tools",
                  webUrl: "https://dev.azure.com/acme/Platform/_git/tools",
                  project: { name: "Platform" },
                }),
              ),
            );
          }
          // PR #7 belongs to a same-named "tools" repo in a DIFFERENT project.
          return Effect.succeed(
            processOutput(
              samplePullRequestJson({
                repository: {
                  name: "tools",
                  project: { name: "OtherProject" },
                  webUrl: "https://dev.azure.com/acme/OtherProject/_git/tools",
                },
              }),
            ),
          );
        });
        const provider = yield* AzureDevOpsPullRequestProvider.make();
        const error = yield* provider
          .comment({
            cwd: "/repo",
            repository: "tools",
            number: 7,
            body: "Should not cross project boundary",
          })
          .pipe(Effect.flip);

        assert.include(error.detail, "does not belong to");
        assert.deepStrictEqual(restCalls(), []);
      }).pipe(Effect.provide(layer)),
  );
});
