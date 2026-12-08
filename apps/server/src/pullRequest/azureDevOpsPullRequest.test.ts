// @effect-diagnostics preferSchemaOverJson:off
import { assert, describe, it } from "@effect/vitest";
import * as Result from "effect/Result";

import {
  azureDevOpsPullRequestMatchesRepository,
  decodeAzureDevOpsCommitsJson,
  decodeAzureDevOpsConnectionDataViewerJson,
  decodeAzureDevOpsIterationChangesJson,
  decodeAzureDevOpsIterationsJson,
  decodeAzureDevOpsItemsBatchJson,
  decodeAzureDevOpsPullRequestJson,
  decodeAzureDevOpsPullRequestListJson,
  decodeAzureDevOpsThreadRootCommentIdJson,
  partitionAzureDevOpsThreadsJson,
} from "./azureDevOpsPullRequest.ts";

const REST_URL =
  "https://dev.azure.com/acme/_apis/git/repositories/11111111-2222-3333-4444-555555555555/pullRequests/7";

const pullRequest = (overrides: Record<string, unknown>) => ({
  pullRequestId: 7,
  title: "Tidy the toolbox",
  status: "active",
  sourceRefName: "refs/heads/feature/tidy",
  targetRefName: "refs/heads/main",
  creationDate: "2026-08-30T10:00:00Z",
  url: REST_URL,
  repository: {
    id: "11111111-2222-3333-4444-555555555555",
    name: "tools",
    project: { id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", name: "Platform" },
  },
  ...overrides,
});

const success = <A>(result: Result.Result<A, unknown>): A => {
  assert.ok(Result.isSuccess(result), "expected the payload to decode");
  return result.success;
};

describe("decodeAzureDevOpsPullRequestListJson", () => {
  it("strips the ref prefix, reads the status, and builds the browser url from the org", () => {
    const rows = success(
      decodeAzureDevOpsPullRequestListJson(
        JSON.stringify([
          pullRequest({ pullRequestId: 1 }),
          pullRequest({
            pullRequestId: 2,
            status: "completed",
            closedDate: "2026-08-31T10:00:00Z",
          }),
          pullRequest({ pullRequestId: 3, status: "abandoned" }),
          // Too little to place, so it is skipped rather than carried unusable.
          { pullRequestId: 4, title: "No branches", creationDate: "2026-08-30T10:00:00Z" },
        ]),
      ),
    );

    assert.deepStrictEqual(
      rows.map((row) => [row.number, row.state, row.headBranch, row.baseBranch, row.updatedAt]),
      [
        [1, "open", "feature/tidy", "main", "2026-08-30T10:00:00Z"],
        [2, "merged", "feature/tidy", "main", "2026-08-31T10:00:00Z"],
        [3, "closed", "feature/tidy", "main", "2026-08-30T10:00:00Z"],
      ],
    );
    assert.equal(rows[0]?.url, "https://dev.azure.com/acme/Platform/_git/tools/pullrequest/1");
  });

  it("prefers the web link Azure sends over one it would have to assemble", () => {
    const rows = success(
      decodeAzureDevOpsPullRequestListJson(
        JSON.stringify([
          pullRequest({ _links: { web: { href: "https://dev.azure.com/acme/_git/tools/pr/7" } } }),
        ]),
      ),
    );

    assert.equal(rows[0]?.url, "https://dev.azure.com/acme/_git/tools/pr/7");
  });
});

describe("decodeAzureDevOpsPullRequestJson", () => {
  it("reads reviewer votes including wait-for-author (-5) as changes-requested and does not mark policy rejection as conflicting", () => {
    const row = success(
      decodeAzureDevOpsPullRequestJson(
        JSON.stringify(
          pullRequest({
            mergeStatus: "rejectedByPolicy",
            autoCompleteSetBy: { displayName: "Octo Cat" },
            reviewers: [
              { id: "guid-1", uniqueName: "hubot@acme.test", vote: 10 },
              { id: "guid-2", uniqueName: "monalisa@acme.test", vote: -5 },
              { id: "guid-3", uniqueName: "blocker@acme.test", vote: -10 },
              { id: "guid-4", uniqueName: "waiting@acme.test", vote: 0 },
            ],
          }),
        ),
      ),
    );

    assert.equal(row?.mergeability, "unknown");
    assert.equal(row?.autoMergeEnabled, true);
    assert.deepStrictEqual(
      row?.reviewers.map((reviewer) => [reviewer.id, reviewer.login, reviewer.state]),
      [
        ["guid-1", "hubot@acme.test", "approved"],
        ["guid-2", "monalisa@acme.test", "changes-requested"],
        ["guid-3", "blocker@acme.test", "changes-requested"],
        ["guid-4", "waiting@acme.test", "pending"],
      ],
    );
    // Only the reviewers still owing a verdict count as a request.
    assert.deepStrictEqual(row?.reviewRequestedLogins, ["waiting@acme.test"]);
  });

  it("decodes target and fork source repository API targets with GUIDs", () => {
    const row = success(
      decodeAzureDevOpsPullRequestJson(
        JSON.stringify(
          pullRequest({
            lastMergeSourceCommit: { commitId: "0123456789abcdef0123456789abcdef01234567" },
            forkSource: {
              name: "refs/heads/feature/fork",
              repository: {
                id: "99999999-8888-7777-6666-555555555555",
                name: "tools-fork",
                project: { id: "ffffffff-eeee-dddd-cccc-bbbbbbbbbbbb", name: "Contrib" },
              },
            },
          }),
        ),
      ),
    );

    assert.equal(
      row?.threadsUrl,
      "https://dev.azure.com/acme/Platform/_apis/git/repositories/tools/pullRequests/7/threads",
    );
    assert.equal(row?.headSha, "0123456789abcdef0123456789abcdef01234567");
    assert.deepStrictEqual(row?.repositoryTarget, {
      organizationBase: "https://dev.azure.com/acme",
      project: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      repositoryId: "11111111-2222-3333-4444-555555555555",
    });
    assert.deepStrictEqual(row?.forkSourceTarget, {
      organizationBase: "https://dev.azure.com/acme",
      project: "ffffffff-eeee-dddd-cccc-bbbbbbbbbbbb",
      repositoryId: "99999999-8888-7777-6666-555555555555",
    });
  });

  it("matches repository coordinates across dev.azure.com, visualstudio.com, and legacy targets", () => {
    const row = success(
      decodeAzureDevOpsPullRequestJson(
        JSON.stringify(
          pullRequest({
            repository: { name: "tools", project: { name: "My Platform" } },
          }),
        ),
      ),
    );
    assert.ok(row !== null);

    assert.equal(
      azureDevOpsPullRequestMatchesRepository(row, {
        repository: "acme/My%20Platform/_git/tools",
      }),
      true,
    );
    assert.equal(
      azureDevOpsPullRequestMatchesRepository(row, {
        repository: "ACME/my platform/TOOLS",
      }),
      true,
    );
    assert.equal(
      azureDevOpsPullRequestMatchesRepository(row, {
        host: "acme.visualstudio.com",
        repository: "My Platform/_git/tools",
      }),
      true,
    );
    assert.equal(
      azureDevOpsPullRequestMatchesRepository(row, {
        repository: "tools",
      }),
      true,
    );
    assert.equal(
      azureDevOpsPullRequestMatchesRepository(row, {
        repository: "acme/My Platform/_git/other-repo",
      }),
      false,
    );
    assert.equal(
      azureDevOpsPullRequestMatchesRepository(row, {
        repository: "acme/OtherProject/_git/tools",
      }),
      false,
    );
    assert.equal(
      azureDevOpsPullRequestMatchesRepository(row, {
        repository: "other-org/My Platform/_git/tools",
      }),
      false,
    );
  });
});

describe("partitionAzureDevOpsThreadsJson", () => {
  it("splits general conversation comments from inline review threads, resolves status, and distinguishes outdated from file-level threads", () => {
    const partitioned = success(
      partitionAzureDevOpsThreadsJson(
        JSON.stringify({
          value: [
            {
              id: 1,
              comments: [
                {
                  id: 1,
                  content: "General comment",
                  publishedDate: "2026-08-31T10:05:00Z",
                  author: { uniqueName: "octocat@acme.test" },
                },
                {
                  id: 2,
                  content: "voted",
                  publishedDate: "2026-08-31T10:06:00Z",
                  commentType: "system",
                },
                {
                  id: 3,
                  content: "policy event",
                  publishedDate: "2026-08-31T10:07:00Z",
                  commentType: 3,
                },
              ],
            },
            {
              id: 2,
              status: "fixed",
              threadContext: {
                filePath: "/src/a.ts",
                rightFileStart: { line: 10, offset: 1 },
                rightFileEnd: { line: 12, offset: 4 },
              },
              comments: [
                {
                  id: 1,
                  content: "Right side remark",
                  publishedDate: "2026-08-31T10:00:00Z",
                  author: { uniqueName: "reviewer@acme.test" },
                },
                { id: 2, content: "Gone", publishedDate: "2026-08-31T10:01:00Z", isDeleted: true },
              ],
            },
            {
              id: 3,
              status: "active",
              threadContext: {
                filePath: "/src/b.ts",
                leftFileStart: { line: 4, offset: 1 },
                leftFileEnd: { line: 4, offset: 1 },
              },
              comments: [
                {
                  id: 1,
                  content: "Left side remark",
                  publishedDate: "2026-08-31T10:02:00Z",
                  author: { uniqueName: "octocat@acme.test" },
                },
              ],
            },
            {
              id: 4,
              status: 1,
              threadContext: { filePath: "/src/c.ts" },
              pullRequestThreadContext: {
                trackingCriteria: { origRightFileStart: { line: 22, offset: 1 } },
              },
              comments: [{ id: 1, content: "Moved away", publishedDate: "2026-08-31T10:03:00Z" }],
            },
            {
              id: 5,
              status: 3, // wontFix -> resolved
              threadContext: { filePath: "/src/d.ts" },
              comments: [
                { id: 1, content: "File-level note", publishedDate: "2026-08-31T10:04:00Z" },
              ],
            },
            { id: 6, isDeleted: true, comments: [{ id: 1, content: "Hidden" }] },
          ],
        }),
        "octocat@acme.test",
      ),
    );

    assert.deepStrictEqual(
      partitioned.comments.map((comment) => [comment.id, comment.body, comment.viewerIsAuthor]),
      [["1:1", "General comment", true]],
    );

    assert.deepStrictEqual(
      partitioned.reviewThreads.map((thread) => [
        thread.id,
        thread.path,
        thread.side,
        thread.line,
        thread.isResolved,
        thread.isOutdated,
        thread.comments.map((c) => [c.id, c.body, c.viewerIsAuthor]),
      ]),
      [
        ["2", "src/a.ts", "right", 12, true, false, [["2:1", "Right side remark", false]]],
        ["3", "src/b.ts", "left", 4, false, false, [["3:1", "Left side remark", true]]],
        ["4", "src/c.ts", "right", null, false, true, [["4:1", "Moved away", false]]],
        ["5", "src/d.ts", "right", null, true, false, [["5:1", "File-level note", false]]],
      ],
    );
  });
});

describe("Azure DevOps diff & review auxiliary decoders", () => {
  it("filters folders and sourceRename entries from iteration changes and preserves changeTrackingId", () => {
    const shaOld = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const shaNew = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const page = success(
      decodeAzureDevOpsIterationChangesJson(
        JSON.stringify({
          changeEntries: [
            { changeTrackingId: 1, changeType: "add", item: { path: "/src", isFolder: true } },
            {
              changeTrackingId: 2,
              changeType: "edit",
              item: { path: "/dir", gitObjectType: "tree" },
            },
            {
              changeTrackingId: 3,
              changeType: "delete, sourceRename",
              item: { path: "/src/old.ts", objectId: shaOld },
            },
            {
              changeTrackingId: 4,
              changeType: "edit, rename",
              originalPath: "/src/old.ts",
              item: { path: "/src/new.ts", originalObjectId: shaOld, objectId: shaNew },
            },
            {
              changeTrackingId: 5,
              changeType: "delete",
              item: { path: "/src/deleted.ts", objectId: shaOld },
            },
          ],
          nextTop: 200,
          nextSkip: 200,
        }),
      ),
    );

    assert.equal(page.nextTop, 200);
    assert.equal(page.nextSkip, 200);
    assert.deepStrictEqual(page.changes, [
      {
        kind: "rename",
        path: "src/new.ts",
        oldPath: "src/old.ts",
        oldObjectId: shaOld,
        newObjectId: shaNew,
        azurePath: "/src/new.ts",
        changeTrackingId: 4,
      },
      {
        kind: "delete",
        path: "src/deleted.ts",
        oldPath: "src/deleted.ts",
        oldObjectId: shaOld,
        newObjectId: null,
        azurePath: "/src/deleted.ts",
        changeTrackingId: 5,
      },
    ]);
  });

  it("decodes iterations sorted ascending, itemsBatch map, connectionData viewer, commits oldest-first, and real thread root id", () => {
    const iterations = success(
      decodeAzureDevOpsIterationsJson(
        JSON.stringify({
          value: [
            {
              id: 2,
              sourceRefCommit: { commitId: "2222222222222222222222222222222222222222" },
              commonRefCommit: { commitId: "0000000000000000000000000000000000000000" },
            },
            {
              id: 1,
              sourceRefCommit: { commitId: "1111111111111111111111111111111111111111" },
            },
          ],
        }),
      ),
    );
    assert.deepStrictEqual(
      iterations.map((it) => it.id),
      [1, 2],
    );

    const itemsMap = success(
      decodeAzureDevOpsItemsBatchJson(
        JSON.stringify({
          value: [
            [{ path: "/src/a.ts", objectId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }],
            [],
          ],
        }),
      ),
    );
    assert.equal(itemsMap.get("src/a.ts"), "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");

    assert.equal(
      success(
        decodeAzureDevOpsConnectionDataViewerJson(
          JSON.stringify({
            authenticatedUser: {
              providerDisplayName: "Alice Dev",
              properties: { Account: { $value: "alice@acme.test" } },
            },
          }),
        ),
      ),
      "alice@acme.test",
    );

    const commits = success(
      decodeAzureDevOpsCommitsJson(
        JSON.stringify({
          value: [
            {
              commitId: "2222222",
              comment: "Second commit\n\nBody",
              committer: { date: "2026-08-31T11:00:00Z" },
              author: { email: "alice@acme.test" },
            },
            {
              commitId: "1111111",
              comment: "First commit",
              author: { name: "Bob", date: "2026-08-31T10:00:00Z" },
            },
          ],
        }),
      ),
    );
    assert.deepStrictEqual(
      commits.map((c) => [c.oid, c.messageHeadline, c.authorLogin]),
      [
        ["1111111", "First commit", "Bob"],
        ["2222222", "Second commit", "alice@acme.test"],
      ],
    );

    assert.equal(
      success(
        decodeAzureDevOpsThreadRootCommentIdJson(
          JSON.stringify({
            id: 9,
            comments: [
              { id: 1, parentCommentId: 0, isDeleted: true, content: "deleted" },
              { id: 5, parentCommentId: 1, content: "surviving reply" },
            ],
          }),
        ),
      ),
      5,
    );
  });

  it("preserves significant trailing spaces in Git file paths across changes, itemsBatch, and threads", () => {
    const sha1 = "1111111111111111111111111111111111111111";
    const sha2 = "2222222222222222222222222222222222222222";
    const page = success(
      decodeAzureDevOpsIterationChangesJson(
        JSON.stringify({
          changeEntries: [
            { changeTrackingId: 1, changeType: "add", item: { path: "/report", objectId: sha1 } },
            { changeTrackingId: 2, changeType: "add", item: { path: "/report ", objectId: sha2 } },
          ],
        }),
      ),
    );
    assert.deepStrictEqual(
      page.changes.map((c) => [c.path, c.azurePath, c.changeTrackingId]),
      [
        ["report", "/report", 1],
        ["report ", "/report ", 2],
      ],
    );

    const batch = success(
      decodeAzureDevOpsItemsBatchJson(
        JSON.stringify({
          value: [[{ path: "/report", objectId: sha1 }], [{ path: "/report ", objectId: sha2 }]],
        }),
      ),
    );
    assert.equal(batch.get("report"), sha1);
    assert.equal(batch.get("report "), sha2);

    const partitioned = success(
      partitionAzureDevOpsThreadsJson(
        JSON.stringify({
          value: [
            {
              id: 21,
              threadContext: {
                filePath: "/report ",
                rightFileStart: { line: 2, offset: 1 },
              },
              comments: [
                { id: 1, content: "Trailing space file", publishedDate: "2026-08-31T10:00:00Z" },
              ],
            },
          ],
        }),
        null,
      ),
    );
    assert.equal(partitioned.reviewThreads[0]?.path, "report ");
  });
});
