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

/** Builds a valid uncompressed (STORE) PKZIP archive in memory for tests. */
function makeStoredZip(
  entries: ReadonlyArray<{ readonly name: string; readonly data: Buffer }>,
): Buffer {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let crc = 0xffffffff;
    for (const byte of buf) {
      crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const size = entry.data.byteLength;
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(size, 18);
    localHeader.writeUInt32LE(size, 22);
    localHeader.writeUInt16LE(nameBuf.byteLength, 26);
    localParts.push(localHeader, nameBuf, entry.data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(size, 20);
    centralHeader.writeUInt32LE(size, 24);
    centralHeader.writeUInt16LE(nameBuf.byteLength, 28);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.byteLength + nameBuf.byteLength + size;
  }
  const centralDir = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(entries.length, 8);
  endRecord.writeUInt16LE(entries.length, 10);
  endRecord.writeUInt32LE(centralDir.byteLength, 12);
  endRecord.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralDir, endRecord]);
}

const mockExecute = vi.fn<AzureDevOpsCli.AzureDevOpsCliShape["execute"]>();
const mockGetCheckoutOrganization =
  vi.fn<AzureDevOpsCli.AzureDevOpsCliShape["getCheckoutOrganization"]>();
const mockInvoke = vi.fn<AzureDevOpsCli.AzureDevOpsCliShape["invoke"]>();
const mockInvokeBinary = vi.fn<AzureDevOpsCli.AzureDevOpsCliShape["invokeBinary"]>();

const layer = Layer.mock(AzureDevOpsCli.AzureDevOpsCli)({
  execute: mockExecute,
  getCheckoutOrganization: mockGetCheckoutOrganization,
  invoke: mockInvoke,
  invokeBinary: mockInvokeBinary,
});

// The recorded path of an Azure remote; `az` takes the repository's own name and
// reads the organisation and project from the checkout it detects.
const repository = { cwd: "/workspaces/tools", repository: "acme/Platform/_git/tools" };

const calls = () => mockExecute.mock.calls.map(([input]) => input);
const invokeCalls = () => mockInvoke.mock.calls.map(([input]) => input);
const invokeBinaryCalls = () => mockInvokeBinary.mock.calls.map(([input]) => input);

const SHA_COMMON = "0000000000000000000000000000000000000001";
const SHA_ITER1_HEAD = "1111111111111111111111111111111111111111";
const SHA_ITER2_HEAD = "2222222222222222222222222222222222222222";
const SHA_BLOB_OLD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_BLOB_NEW = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const SHA_BLOB_BIG = "cccccccccccccccccccccccccccccccccccccccc";

const samplePullRequestJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    pullRequestId: 7,
    title: "Tidy the toolbox",
    status: "active",
    sourceRefName: "refs/heads/feature/tidy",
    targetRefName: "refs/heads/main",
    lastMergeSourceCommit: { commitId: SHA_ITER2_HEAD },
    creationDate: "2026-08-30T10:00:00Z",
    url: "https://dev.azure.com/acme/_apis/git/repositories/repo-guid/pullRequests/7",
    repository: {
      id: "repo-guid",
      name: "tools",
      project: { id: "proj-guid", name: "Platform" },
    },
    ...overrides,
  });

afterEach(() => {
  mockExecute.mockReset();
  mockGetCheckoutOrganization.mockReset();
  mockInvoke.mockReset();
  mockInvokeBinary.mockReset();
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
  it.effect("hands over the new words as text, so none of them is read as a flag or a file", () =>
    Effect.gen(function* () {
      mockExecute.mockReturnValue(Effect.succeed(processOutput("")));
      const provider = yield* AzureDevOpsPullRequestProvider.make();

      yield* provider.updateChangeRequest({
        ...repository,
        number: 7,
        title: "@tools/box: tidy",
        body: "- Tidies the toolbox\n- Oils the hinges",
      });

      assert.deepStrictEqual(calls()[0], {
        cwd: repository.cwd,
        args: [
          "repos",
          "pr",
          "update",
          "--detect",
          "true",
          "--id",
          "7",
          "--only-show-errors",
          "--output",
          "json",
        ],
        textArgs: {
          "--title": "@tools/box: tidy",
          "--description": "- Tidies the toolbox\n- Oils the hinges",
        },
      });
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

describe("AzureDevOpsPullRequestProvider inline diff, activity, and review capabilities", () => {
  it("declares diff, inline review, reply, resolve, verdict, and comment edit capabilities", () => {
    const caps = AzureDevOpsPullRequestProvider.AZURE_DEVOPS_PULL_REQUEST_CAPABILITIES;
    assert.equal(caps.diff, true);
    assert.equal(caps.comment, true);
    assert.equal(caps.edit.comment, true);
    assert.deepStrictEqual(caps.review, {
      inlineComment: true,
      reply: true,
      resolve: true,
      verdicts: ["comment", "approve", "request-changes"],
    });
  });

  it.effect(
    "builds a unified diff pinned to the latest iteration headSha, resolving missing base SHAs at commonRefCommit via itemsBatch",
    () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValue(Effect.succeed(processOutput(samplePullRequestJson())));
        mockInvoke.mockImplementation((input) => {
          if (input.resource === "pullRequestIterations") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: [
                    {
                      id: 1,
                      sourceRefCommit: { commitId: SHA_ITER1_HEAD },
                      commonRefCommit: { commitId: SHA_COMMON },
                    },
                    {
                      id: 2,
                      sourceRefCommit: { commitId: SHA_ITER2_HEAD },
                      targetRefCommit: { commitId: "9999999999999999999999999999999999999999" },
                      commonRefCommit: { commitId: SHA_COMMON },
                    },
                  ],
                }),
              ),
            );
          }
          if (input.resource === "pullRequestIterationChanges") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  changeEntries: [
                    {
                      changeTrackingId: 10,
                      changeType: "edit",
                      // Missing originalObjectId -> must resolve via itemsBatch at commonRefCommit
                      item: { path: "/src/app.ts", objectId: SHA_BLOB_NEW },
                    },
                  ],
                  nextTop: 0,
                  nextSkip: 0,
                }),
              ),
            );
          }
          if (input.resource === "itemsBatch") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: [[{ path: "/src/app.ts", objectId: SHA_BLOB_OLD }]],
                }),
              ),
            );
          }
          return Effect.fail(
            new AzureDevOpsCli.AzureDevOpsCliError({
              operation: input.operation,
              detail: `Unexpected invoke resource ${input.resource}`,
            }),
          );
        });
        mockInvokeBinary.mockReturnValue(
          Effect.succeed(
            makeStoredZip([
              { name: SHA_BLOB_OLD, data: Buffer.from("const a = 1;\n", "utf8") },
              { name: SHA_BLOB_NEW, data: Buffer.from("const a = 2;\n", "utf8") },
            ]),
          ),
        );

        const provider = yield* AzureDevOpsPullRequestProvider.make();
        const diff = yield* provider.getDiff({ ...repository, number: 7 });

        assert.equal(diff.headSha, SHA_ITER2_HEAD);
        assert.equal(diff.truncated, false);
        assert.include(diff.patch, "diff --git a/src/app.ts b/src/app.ts");
        assert.include(diff.patch, "-const a = 1;");
        assert.include(diff.patch, "+const a = 2;");

        const itemsBatchCall = invokeCalls().find((call) => call.resource === "itemsBatch");
        assert.deepStrictEqual(itemsBatchCall?.body, {
          includeContentMetadata: false,
          includeLinks: false,
          latestProcessedChange: false,
          itemDescriptors: [
            {
              path: "/src/app.ts",
              recursionLevel: "none",
              version: SHA_COMMON,
              versionType: "commit",
              versionOptions: "none",
            },
          ],
        });
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "fetches head blobs from forkSource repository when target repository returns 404 on a fork PR",
    () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValue(
          Effect.succeed(
            processOutput(
              samplePullRequestJson({
                forkSource: {
                  name: "refs/heads/feature/fork",
                  repository: {
                    id: "fork-repo-guid",
                    name: "tools-fork",
                    project: { id: "fork-proj-guid", name: "External" },
                  },
                },
              }),
            ),
          ),
        );
        mockInvoke.mockImplementation((input) => {
          if (input.resource === "pullRequestIterations") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: [
                    {
                      id: 1,
                      sourceRefCommit: { commitId: SHA_ITER1_HEAD },
                      commonRefCommit: { commitId: SHA_COMMON },
                    },
                  ],
                }),
              ),
            );
          }
          if (input.resource === "pullRequestIterationChanges") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  changeEntries: [
                    {
                      changeTrackingId: 1,
                      changeType: "edit",
                      item: {
                        path: "/src/fork.ts",
                        originalObjectId: SHA_BLOB_OLD,
                        objectId: SHA_BLOB_NEW,
                      },
                    },
                  ],
                }),
              ),
            );
          }
          return Effect.succeed(processOutput("{}"));
        });
        mockInvokeBinary.mockImplementation((input) => {
          const repoId = input.routeParameters?.repositoryId;
          const shas = input.body as ReadonlyArray<string>;
          if (repoId === "repo-guid" && shas.includes(SHA_BLOB_OLD)) {
            return Effect.succeed(
              makeStoredZip([{ name: SHA_BLOB_OLD, data: Buffer.from("base\n", "utf8") }]),
            );
          }
          if (repoId === "repo-guid" && shas.includes(SHA_BLOB_NEW)) {
            return Effect.fail(
              new AzureDevOpsCli.AzureDevOpsCliError({
                operation: input.operation,
                detail: "HTTP 404 Not Found: TF401174 blob not found",
              }),
            );
          }
          if (repoId === "fork-repo-guid" && shas.includes(SHA_BLOB_NEW)) {
            return Effect.succeed(
              makeStoredZip([{ name: SHA_BLOB_NEW, data: Buffer.from("from fork\n", "utf8") }]),
            );
          }
          return Effect.fail(
            new AzureDevOpsCli.AzureDevOpsCliError({
              operation: input.operation,
              detail: "Unexpected binary call",
            }),
          );
        });

        const provider = yield* AzureDevOpsPullRequestProvider.make();
        const diff = yield* provider.getDiff({ ...repository, number: 7 });

        assert.include(diff.patch, "-base");
        assert.include(diff.patch, "+from fork");
        assert.ok(
          invokeBinaryCalls().some(
            (call) =>
              call.routeParameters?.project === "fork-proj-guid" &&
              call.routeParameters?.repositoryId === "fork-repo-guid",
          ),
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "bisects oversized blob ZIP batches so one giant asset degrades to a binary placeholder without hiding normal files",
    () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValue(Effect.succeed(processOutput(samplePullRequestJson())));
        mockInvoke.mockImplementation((input) => {
          if (input.resource === "pullRequestIterations") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: [{ id: 1, sourceRefCommit: { commitId: SHA_ITER1_HEAD } }],
                }),
              ),
            );
          }
          return Effect.succeed(
            processOutput(
              JSON.stringify({
                changeEntries: [
                  {
                    changeTrackingId: 1,
                    changeType: "add",
                    item: { path: "/src/small.ts", objectId: SHA_BLOB_NEW },
                  },
                  {
                    changeTrackingId: 2,
                    changeType: "add",
                    item: { path: "/assets/huge.bin", objectId: SHA_BLOB_BIG },
                  },
                ],
              }),
            ),
          );
        });
        mockInvokeBinary.mockImplementation((input) => {
          const shas = input.body as ReadonlyArray<string>;
          if (shas.includes(SHA_BLOB_BIG)) {
            return Effect.fail(
              new AzureDevOpsCli.AzureDevOpsCliError({
                operation: input.operation,
                detail: `Azure DevOps ${AzureDevOpsCli.AZURE_DEVOPS_BINARY_LIMIT_EXCEEDED_MARKER} 16777216-byte limit.`,
              }),
            );
          }
          return Effect.succeed(
            makeStoredZip([
              { name: SHA_BLOB_NEW, data: Buffer.from("export const ok = true;\n", "utf8") },
            ]),
          );
        });

        const provider = yield* AzureDevOpsPullRequestProvider.make();
        const diff = yield* provider.getDiff({ ...repository, number: 7 });

        assert.include(diff.patch, "+export const ok = true;");
        assert.include(diff.patch, "Binary files /dev/null and b/assets/huge.bin differ");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "loads changedFiles on detail, falls back to connectionData viewer for PAT users, tracks threads by iteration, and returns reversed commits",
    () =>
      Effect.gen(function* () {
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "account") {
            return Effect.fail(
              new AzureDevOpsCli.AzureDevOpsCliError({
                operation: "execute",
                detail: "Please run 'az login' to setup account.",
              }),
            );
          }
          return Effect.succeed(processOutput(samplePullRequestJson()));
        });
        mockInvoke.mockImplementation((input) => {
          if (input.resource === "connectionData") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  authenticatedUser: {
                    properties: { Account: { $value: "alice@acme.test" } },
                  },
                }),
              ),
            );
          }
          if (input.resource === "pullRequestIterations") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [{ id: 1 }, { id: 3 }] })));
          }
          if (input.resource === "pullRequestIterationChanges") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  changeEntries: [
                    { changeTrackingId: 1, changeType: "edit", item: { path: "/a.ts" } },
                    {
                      changeTrackingId: 2,
                      changeType: "delete, sourceRename",
                      item: { path: "/b.ts" },
                    },
                    {
                      changeTrackingId: 3,
                      changeType: "rename",
                      originalPath: "/b.ts",
                      item: { path: "/c.ts" },
                    },
                  ],
                }),
              ),
            );
          }
          if (input.resource === "pullRequestCommits") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: [
                    {
                      commitId: SHA_ITER2_HEAD,
                      comment: "Second commit",
                      committer: { date: "2026-08-31T12:00:00Z" },
                      author: { email: "alice@acme.test" },
                    },
                    {
                      commitId: SHA_ITER1_HEAD,
                      comment: "First commit",
                      committer: { date: "2026-08-31T11:00:00Z" },
                      author: { email: "bob@acme.test" },
                    },
                  ],
                }),
              ),
            );
          }
          if (input.resource === "pullRequestThreads") {
            return Effect.succeed(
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
                    {
                      id: 15,
                      status: "active",
                      threadContext: {
                        filePath: "/a.ts",
                        rightFileStart: { line: 8, offset: 1 },
                        rightFileEnd: { line: 8, offset: 1 },
                      },
                      comments: [
                        {
                          id: 1,
                          content: "Inline check",
                          publishedDate: "2026-08-31T10:05:00Z",
                          author: { uniqueName: "alice@acme.test" },
                        },
                      ],
                    },
                  ],
                }),
              ),
            );
          }
          return Effect.succeed(processOutput("{}"));
        });

        const provider = yield* AzureDevOpsPullRequestProvider.make();
        const detail = yield* provider.getChangeRequest({ ...repository, number: 7 });
        assert.equal(detail.headSha, SHA_ITER2_HEAD);
        assert.equal(detail.changedFiles, 2);

        const activity = yield* provider.getChangeRequestActivity({ ...repository, number: 7 });
        assert.equal(activity.comments.length, 1);
        assert.equal(activity.comments[0]?.viewerIsAuthor, true);
        assert.equal(activity.reviewThreads.length, 1);
        assert.equal(activity.reviewThreads[0]?.path, "a.ts");
        assert.equal(activity.reviewThreads[0]?.line, 8);
        assert.equal(activity.reviewThreads[0]?.comments[0]?.viewerIsAuthor, true);
        assert.deepStrictEqual(
          activity.commits.map((c) => c.oid),
          [SHA_ITER1_HEAD, SHA_ITER2_HEAD],
        );

        const threadsCall = invokeCalls().find((call) => call.resource === "pullRequestThreads");
        assert.deepStrictEqual(threadsCall?.queryParameters, {
          $iteration: "3",
          $baseIteration: "0",
        });
        const connectionDataCall = invokeCalls().find((call) => call.resource === "connectionData");
        assert.equal(connectionDataCall?.apiVersion, "7.1-preview");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "resolves PAT-only getViewer via checkout organization and connectionData 7.1-preview without calling az repos show",
    () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValue(
          Effect.fail(
            new AzureDevOpsCli.AzureDevOpsCliError({
              operation: "execute",
              detail: "Please run 'az login' to setup account.",
            }),
          ),
        );
        mockGetCheckoutOrganization.mockReturnValue(Effect.succeed("https://dev.azure.com/acme"));
        mockInvoke.mockReturnValue(
          Effect.succeed(
            processOutput(
              JSON.stringify({
                authenticatedUser: {
                  properties: { Account: { $value: "pat-user@acme.test" } },
                },
              }),
            ),
          ),
        );

        const provider = yield* AzureDevOpsPullRequestProvider.make();
        const viewer = yield* provider.getViewer({ cwd: repository.cwd });

        assert.equal(viewer, "pat-user@acme.test");
        assert.equal(calls().length, 1);
        assert.equal(invokeCalls()[0]?.organization, "https://dev.azure.com/acme");
        assert.equal(invokeCalls()[0]?.area, "Location");
        assert.equal(invokeCalls()[0]?.resource, "connectionData");
        assert.equal(invokeCalls()[0]?.apiVersion, "7.1-preview");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "propagates thread read errors from getChangeRequestActivity instead of returning empty activity",
    () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValue(Effect.succeed(processOutput(samplePullRequestJson())));
        mockInvoke.mockImplementation((input) => {
          if (input.resource === "pullRequestIterations") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [{ id: 1 }] })));
          }
          if (input.resource === "pullRequestCommits") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [] })));
          }
          if (input.resource === "pullRequestThreads") {
            return Effect.fail(
              new AzureDevOpsCli.AzureDevOpsCliError({
                operation: "activity",
                detail: "TF400813: The user '' is not authorized to access this resource.",
              }),
            );
          }
          return Effect.succeed(processOutput("{}"));
        });

        const provider = yield* AzureDevOpsPullRequestProvider.make();
        const error = yield* provider
          .getChangeRequestActivity({ ...repository, number: 7 })
          .pipe(Effect.flip);
        assert.equal(error.reason, "unauthenticated");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "pins submitReview inline threads to the iteration matching commitId with first===secondComparingIteration, sets wait-for-author vote, and deduplicates on retry",
    () =>
      Effect.gen(function* () {
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "repos" && input.args[2] === "set-vote") {
            return Effect.succeed(processOutput("{}"));
          }
          return Effect.succeed(processOutput(samplePullRequestJson()));
        });

        let threadPostCount = 0;
        let failSecondPostOnce = true;
        mockInvoke.mockImplementation((input) => {
          if (input.resource === "pullRequestIterations") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: [
                    { id: 1, sourceRefCommit: { commitId: SHA_ITER1_HEAD } },
                    { id: 2, sourceRefCommit: { commitId: SHA_ITER2_HEAD } },
                  ],
                }),
              ),
            );
          }
          if (input.resource === "pullRequestIterationChanges") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  changeEntries: [
                    {
                      changeTrackingId: 42,
                      changeType: "edit",
                      item: { path: "/src/app.ts", objectId: SHA_BLOB_NEW },
                    },
                  ],
                }),
              ),
            );
          }
          if (input.resource === "pullRequestThreads" && input.method === "POST") {
            threadPostCount += 1;
            if (threadPostCount === 2 && failSecondPostOnce) {
              failSecondPostOnce = false;
              return Effect.fail(
                new AzureDevOpsCli.AzureDevOpsCliError({
                  operation: "submitReview",
                  detail: "HTTP 503 Service Unavailable",
                }),
              );
            }
            return Effect.succeed(processOutput(JSON.stringify({ id: 100 + threadPostCount })));
          }
          return Effect.succeed(processOutput("{}"));
        });

        const provider = yield* AzureDevOpsPullRequestProvider.make();
        const reviewInput = {
          ...repository,
          number: 7,
          verdict: "request-changes" as const,
          body: "Please address these two lines.",
          commitId: SHA_ITER1_HEAD,
          comments: [
            {
              path: "src/app.ts",
              position: { kind: "added" as const, newLine: 14 },
              body: "First inline comment",
            },
            {
              path: "src/app.ts",
              position: { kind: "deleted" as const, oldLine: 5 },
              body: "Second inline comment",
            },
          ],
        };

        // First attempt posts comment #1, fails on comment #2 before voting.
        const firstErr = yield* provider.submitReview(reviewInput).pipe(Effect.flip);
        assert.include(firstErr.detail, "Posted 1 comment before failing");
        assert.equal(
          calls().some((call) => call.args.includes("set-vote")),
          false,
        );

        // An unrelated review submission succeeds without clearing the failed review's retry ledger.
        yield* provider.submitReview({
          ...repository,
          number: 7,
          verdict: "comment",
          body: "Unrelated note",
          comments: [],
        });

        // Immediate retry skips already-posted comment #1, posts comment #2 + summary, then casts vote.
        const result = yield* provider.submitReview(reviewInput);
        assert.deepStrictEqual(result, { url: null });

        const postedBodies = invokeCalls()
          .filter((call) => call.resource === "pullRequestThreads" && call.method === "POST")
          .map((call) => call.body as Record<string, unknown>);
        // 5 calls total: [comment1 (attempt1), comment2 (failed attempt1), unrelated note, comment2 (retry), summary (retry)]
        assert.equal(postedBodies.length, 5);
        assert.deepStrictEqual(postedBodies[0], {
          comments: [{ parentCommentId: 0, content: "First inline comment", commentType: 1 }],
          status: 1,
          threadContext: {
            filePath: "/src/app.ts",
            rightFileStart: { line: 14, offset: 1 },
            rightFileEnd: { line: 14, offset: 1 },
          },
          pullRequestThreadContext: {
            changeTrackingId: 42,
            iterationContext: {
              firstComparingIteration: 1,
              secondComparingIteration: 1,
            },
          },
        });
        assert.deepStrictEqual(postedBodies[3], {
          comments: [{ parentCommentId: 0, content: "Second inline comment", commentType: 1 }],
          status: 1,
          threadContext: {
            filePath: "/src/app.ts",
            leftFileStart: { line: 5, offset: 1 },
            leftFileEnd: { line: 5, offset: 1 },
          },
          pullRequestThreadContext: {
            changeTrackingId: 42,
            iterationContext: {
              firstComparingIteration: 1,
              secondComparingIteration: 1,
            },
          },
        });

        const voteCall = calls().find((call) => call.args.includes("set-vote"));
        assert.deepStrictEqual(voteCall?.args, [
          "repos",
          "pr",
          "set-vote",
          "--detect",
          "true",
          "--id",
          "7",
          "--vote",
          "wait-for-author",
          "--only-show-errors",
          "--output",
          "json",
        ]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "rejects stale commitId before sending any thread POST and skips set-vote for comment verdict",
    () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValue(Effect.succeed(processOutput(samplePullRequestJson())));
        mockInvoke.mockImplementation((input) => {
          if (input.resource === "pullRequestIterations") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: [{ id: 2, sourceRefCommit: { commitId: SHA_ITER2_HEAD } }],
                }),
              ),
            );
          }
          return Effect.succeed(processOutput(JSON.stringify({ id: 55 })));
        });

        const provider = yield* AzureDevOpsPullRequestProvider.make();
        const missingShaErr = yield* provider
          .submitReview({
            ...repository,
            number: 7,
            verdict: "comment",
            body: "",
            comments: [
              { path: "src/app.ts", position: { kind: "added", newLine: 1 }, body: "No sha" },
            ],
          })
          .pipe(Effect.flip);
        assert.include(missingShaErr.detail, "reviewed commit SHA");
        assert.equal(
          invokeCalls().some((call) => call.method === "POST"),
          false,
        );

        const staleErr = yield* provider
          .submitReview({
            ...repository,
            number: 7,
            verdict: "approve",
            body: "LGTM",
            commitId: SHA_ITER1_HEAD,
            comments: [
              { path: "src/app.ts", position: { kind: "added", newLine: 1 }, body: "Stale" },
            ],
          })
          .pipe(Effect.flip);
        assert.include(staleErr.detail, "Refresh the diff");
        assert.equal(
          invokeCalls().some((call) => call.method === "POST"),
          false,
        );

        yield* provider.submitReview({
          ...repository,
          number: 7,
          verdict: "comment",
          body: "Just leaving a note",
          comments: [],
        });
        assert.equal(
          calls().some((call) => call.args.includes("set-vote")),
          false,
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "resolves the real root parentCommentId when replying to a thread and toggles resolution via PATCH",
    () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValue(Effect.succeed(processOutput(samplePullRequestJson())));
        mockInvoke.mockImplementation((input) => {
          if (input.resource === "pullRequestThreads" && input.method === "GET") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  id: 19,
                  comments: [
                    { id: 1, parentCommentId: 0, isDeleted: true, content: "removed" },
                    { id: 4, parentCommentId: 1, content: "still active" },
                  ],
                }),
              ),
            );
          }
          return Effect.succeed(processOutput("{}"));
        });

        const provider = yield* AzureDevOpsPullRequestProvider.make();
        yield* provider.replyToThread({
          ...repository,
          number: 7,
          threadId: "19",
          body: "Fixed in latest commit",
        });
        yield* provider.setThreadResolution({
          ...repository,
          number: 7,
          threadId: "19",
          resolved: true,
        });

        const replyCall = invokeCalls().find(
          (call) => call.resource === "pullRequestThreadComments",
        );
        assert.deepStrictEqual(replyCall?.body, {
          parentCommentId: 4,
          content: "Fixed in latest commit",
          commentType: 1,
        });

        const resolveCall = invokeCalls().find(
          (call) => call.resource === "pullRequestThreads" && call.method === "PATCH",
        );
        assert.deepStrictEqual(resolveCall?.routeParameters, {
          project: "proj-guid",
          repositoryId: "repo-guid",
          pullRequestId: "7",
          threadId: "19",
        });
        assert.deepStrictEqual(resolveCall?.body, { status: "fixed" });
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "posts conversation comments and edits both issue-comment and review-comment via invoke",
    () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValue(Effect.succeed(processOutput(samplePullRequestJson())));
        mockInvoke.mockReturnValue(Effect.succeed(processOutput(JSON.stringify({ id: 42 }))));
        const provider = yield* AzureDevOpsPullRequestProvider.make();

        const result = yield* provider.comment({
          ...repository,
          number: 7,
          body: "- Looks good to merge",
        });
        assert.deepStrictEqual(result, { url: null });

        yield* provider.updateComment({
          ...repository,
          number: 7,
          commentId: "12:2",
          kind: "issue-comment",
          body: "Updated remark",
        });
        yield* provider.updateComment({
          ...repository,
          number: 7,
          commentId: "15:3",
          kind: "review-comment",
          body: "Updated inline remark",
        });

        assert.deepStrictEqual(invokeCalls()[0]?.body, {
          comments: [{ parentCommentId: 0, content: "- Looks good to merge", commentType: 1 }],
          status: 1,
        });
        assert.deepStrictEqual(invokeCalls()[1]?.routeParameters, {
          project: "proj-guid",
          repositoryId: "repo-guid",
          pullRequestId: "7",
          threadId: "12",
          commentId: "2",
        });
        assert.deepStrictEqual(invokeCalls()[2]?.routeParameters, {
          project: "proj-guid",
          repositoryId: "repo-guid",
          pullRequestId: "7",
          threadId: "15",
          commentId: "3",
        });
      }).pipe(Effect.provide(layer)),
  );

  it.effect("rejects malformed ids and cross-project PRs", () =>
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

      const badThreadId = yield* provider
        .replyToThread({
          ...repository,
          number: 7,
          threadId: "../12",
          body: "nope",
        })
        .pipe(Effect.flip);
      assert.include(badThreadId.detail, "positive integer");

      assert.deepStrictEqual(calls(), []);
      assert.deepStrictEqual(invokeCalls(), []);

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

      const crossProjectError = yield* provider
        .comment({
          cwd: "/repo",
          repository: "tools",
          number: 7,
          body: "Should not cross project boundary",
        })
        .pipe(Effect.flip);

      assert.include(crossProjectError.detail, "does not belong to");
      assert.deepStrictEqual(invokeCalls(), []);
    }).pipe(Effect.provide(layer)),
  );
});

describe("AzureDevOpsPullRequestProvider policy checks, fresh reads, viewer errors, and lookup", () => {
  const PROJECT_UUID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const REPO_UUID = "11111111-2222-3333-4444-555555555555";

  const guidPullRequestJson = (overrides: Record<string, unknown> = {}) =>
    samplePullRequestJson({
      url: `https://dev.azure.com/acme/_apis/git/repositories/${REPO_UUID}/pullRequests/7`,
      repository: {
        id: REPO_UUID,
        name: "tools",
        project: { id: PROJECT_UUID, name: "Platform" },
      },
      ...overrides,
    });

  it.effect(
    "loads policy evaluations (7.1-preview), PR statuses, and iteration updatedAt in getChangeRequest, and propagates transient errors on fresh reads",
    () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValue(
          Effect.succeed(
            processOutput(
              guidPullRequestJson({
                reviewers: [{ id: "r1", uniqueName: "alice@acme.test", vote: 10 }],
              }),
            ),
          ),
        );
        mockInvoke.mockImplementation((input) => {
          if (input.resource === "pullRequestIterations") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: [
                    {
                      id: 1,
                      createdDate: "2026-08-30T10:15:00Z",
                      updatedDate: "2026-08-30T11:30:00Z",
                      sourceRefCommit: { commitId: SHA_ITER2_HEAD },
                    },
                  ],
                }),
              ),
            );
          }
          if (input.resource === "pullRequestIterationChanges") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  changeEntries: [
                    { changeTrackingId: 1, changeType: "edit", item: { path: "/a.ts" } },
                  ],
                }),
              ),
            );
          }
          if (input.area === "policy" && input.resource === "evaluations") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: [
                    {
                      evaluationId: "eval-1",
                      status: "rejected",
                      configuration: {
                        id: 44,
                        isEnabled: true,
                        isBlocking: true,
                        type: {
                          id: "0609b952-1397-4640-95ec-e00a01b2c241",
                          displayName: "Build",
                        },
                        settings: { displayName: "Typecheck" },
                      },
                      context: { buildId: 888, buildDefinitionName: "Typecheck" },
                    },
                    {
                      evaluationId: "eval-comments",
                      status: "approved",
                      configuration: {
                        id: 45,
                        isEnabled: true,
                        isBlocking: true,
                        type: {
                          id: "c6a1889d-b943-4856-b76f-9e46bb6b0df2",
                          displayName: "Comment requirements",
                        },
                      },
                    },
                  ],
                }),
              ),
            );
          }
          if (input.resource === "pullRequestStatuses") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: [
                    {
                      id: 9,
                      iterationId: 1,
                      state: "succeeded",
                      description: "Preview ready",
                      targetUrl: "https://preview.example/7",
                      context: { genre: "deploy", name: "preview" },
                    },
                  ],
                }),
              ),
            );
          }
          return Effect.succeed(processOutput("{}"));
        });

        const provider = yield* AzureDevOpsPullRequestProvider.make();
        const detail = yield* provider.getChangeRequest({ ...repository, number: 7, fresh: true });

        assert.equal(detail.updatedAt, "2026-08-30T11:30:00Z");
        assert.equal(detail.checksState, "failure");
        assert.equal(detail.mergeGate, "blocked");
        assert.equal(detail.reviewDecision, "approved");
        assert.equal(detail.requiresConversationResolution, true);
        assert.deepStrictEqual(detail.checks, [
          {
            id: "policy:44",
            name: "Typecheck",
            status: "failure",
            description: null,
            url: "https://dev.azure.com/acme/Platform/_build/results?buildId=888",
            required: true,
            ci: { runId: "888", jobId: null },
          },
          {
            id: "status:deploy/preview",
            name: "deploy/preview",
            status: "success",
            description: "Preview ready",
            url: "https://preview.example/7",
            required: false,
          },
        ]);

        const policyCall = invokeCalls().find(
          (call) => call.area === "policy" && call.resource === "evaluations",
        );
        assert.equal(policyCall?.apiVersion, "7.1-preview");
        assert.deepStrictEqual(policyCall?.routeParameters, { project: PROJECT_UUID });
        assert.deepStrictEqual(policyCall?.queryParameters, {
          artifactId: `vstfs:///CodeReview/CodeReviewId/${PROJECT_UUID}/7`,
        });

        // Permanent 403 on policy evaluations degrades cleanly even on fresh reads.
        mockInvoke.mockImplementation((input) => {
          if (input.area === "policy" && input.resource === "evaluations") {
            return Effect.fail(
              new AzureDevOpsCli.AzureDevOpsCliError({
                operation: "detail",
                detail: "HTTP 403 Forbidden: TF401027 access denied",
              }),
            );
          }
          if (input.resource === "pullRequestIterations") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [{ id: 1 }] })));
          }
          if (input.resource === "pullRequestIterationChanges") {
            return Effect.succeed(processOutput(JSON.stringify({ changeEntries: [] })));
          }
          if (input.resource === "pullRequestStatuses") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [] })));
          }
          return Effect.succeed(processOutput("{}"));
        });
        const degraded = yield* provider.getChangeRequest({
          ...repository,
          number: 7,
          fresh: true,
        });
        assert.deepStrictEqual(degraded.checks, []);

        // Transient 503 on policy evaluations propagates when fresh: true so the watcher retries.
        mockInvoke.mockImplementation((input) => {
          if (input.area === "policy" && input.resource === "evaluations") {
            return Effect.fail(
              new AzureDevOpsCli.AzureDevOpsCliError({
                operation: "detail",
                detail: "HTTP 503 Service Unavailable",
              }),
            );
          }
          if (input.resource === "pullRequestIterations") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [{ id: 1 }] })));
          }
          if (input.resource === "pullRequestIterationChanges") {
            return Effect.succeed(processOutput(JSON.stringify({ changeEntries: [] })));
          }
          if (input.resource === "pullRequestStatuses") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [] })));
          }
          return Effect.succeed(processOutput("{}"));
        });
        const freshErr = yield* provider
          .getChangeRequest({ ...repository, number: 7, fresh: true })
          .pipe(Effect.flip);
        assert.include(freshErr.detail, "503");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "propagates transient viewer lookup failures in getChangeRequestActivity while degrading 403 cleanly",
    () =>
      Effect.gen(function* () {
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "account") {
            return Effect.fail(
              new AzureDevOpsCli.AzureDevOpsCliError({
                operation: "execute",
                detail: "Please run 'az login' to setup account.",
              }),
            );
          }
          return Effect.succeed(processOutput(guidPullRequestJson()));
        });
        mockInvoke.mockImplementation((input) => {
          if (input.resource === "connectionData") {
            return Effect.fail(
              new AzureDevOpsCli.AzureDevOpsCliError({
                operation: "activity",
                detail: "HTTP 503 Service Unavailable",
              }),
            );
          }
          if (input.resource === "pullRequestIterations") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [{ id: 1 }] })));
          }
          if (input.resource === "pullRequestCommits") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [] })));
          }
          if (input.resource === "pullRequestThreads") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [] })));
          }
          return Effect.succeed(processOutput("{}"));
        });

        const provider = yield* AzureDevOpsPullRequestProvider.make();
        const transientErr = yield* provider
          .getChangeRequestActivity({ ...repository, number: 7 })
          .pipe(Effect.flip);
        assert.include(transientErr.detail, "503");

        // 403 access denied on connectionData degrades to unknown viewer rather than breaking activity.
        mockInvoke.mockImplementation((input) => {
          if (input.resource === "connectionData") {
            return Effect.fail(
              new AzureDevOpsCli.AzureDevOpsCliError({
                operation: "activity",
                detail: "HTTP 403 Forbidden: Access denied",
              }),
            );
          }
          if (input.resource === "pullRequestIterations") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [{ id: 1 }] })));
          }
          if (input.resource === "pullRequestCommits") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [] })));
          }
          if (input.resource === "pullRequestThreads") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [] })));
          }
          return Effect.succeed(processOutput("{}"));
        });
        const activity = yield* provider.getChangeRequestActivity({ ...repository, number: 7 });
        assert.deepStrictEqual(activity.comments, []);
        assert.equal(activity.viewerKnown, false);

        // A3: transient timeout whose request ID contains "403" must NOT degrade to unknown viewer.
        mockInvoke.mockImplementation((input) => {
          if (input.resource === "connectionData") {
            return Effect.fail(
              new AzureDevOpsCli.AzureDevOpsCliError({
                operation: "activity",
                detail: "ETIMEDOUT connecting to dev.azure.com (requestId=9940312)",
              }),
            );
          }
          if (input.resource === "pullRequestIterations") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [{ id: 1 }] })));
          }
          if (input.resource === "pullRequestCommits") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [] })));
          }
          if (input.resource === "pullRequestThreads") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [] })));
          }
          return Effect.succeed(processOutput("{}"));
        });
        const traceTimeoutErr = yield* provider
          .getChangeRequestActivity({ ...repository, number: 7 })
          .pipe(Effect.flip);
        assert.include(traceTimeoutErr.detail, "ETIMEDOUT");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "degrades permanent 403 iteration errors on detail reads while propagating 503 on fresh reads",
    () =>
      Effect.gen(function* () {
        mockExecute.mockReturnValue(Effect.succeed(processOutput(guidPullRequestJson())));
        mockInvoke.mockImplementation((input) => {
          if (input.resource === "pullRequestIterations") {
            return Effect.fail(
              new AzureDevOpsCli.AzureDevOpsCliError({
                operation: "detail",
                detail: "HTTP 403 Forbidden: TF401027 access denied",
              }),
            );
          }
          if (input.area === "policy" && input.resource === "evaluations") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [] })));
          }
          if (input.resource === "pullRequestStatuses") {
            return Effect.succeed(processOutput(JSON.stringify({ value: [] })));
          }
          return Effect.succeed(processOutput("{}"));
        });

        const provider = yield* AzureDevOpsPullRequestProvider.make();
        const degraded = yield* provider.getChangeRequest({
          ...repository,
          number: 7,
          fresh: true,
        });
        assert.equal(degraded.changedFiles, 0);

        mockInvoke.mockImplementation((input) => {
          if (input.resource === "pullRequestIterations") {
            return Effect.fail(
              new AzureDevOpsCli.AzureDevOpsCliError({
                operation: "detail",
                detail: "HTTP 503 Service Unavailable",
              }),
            );
          }
          return Effect.succeed(processOutput(JSON.stringify({ value: [] })));
        });
        const freshErr = yield* provider
          .getChangeRequest({ ...repository, number: 7, fresh: true })
          .pipe(Effect.flip);
        assert.include(freshErr.detail, "503");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "looks up PRs by number and branch, skips fork PRs, respects default branch, and leaves saturated fork pages unanswered",
    () =>
      Effect.gen(function* () {
        const fiftyForkPrs = Array.from({ length: 50 }, (_, index) =>
          JSON.parse(
            guidPullRequestJson({
              pullRequestId: 500 + index,
              sourceRefName: "refs/heads/crowded-fork",
              forkSource: {
                name: "refs/heads/crowded-fork",
                repository: { id: `fork-${index}`, name: "tools-fork" },
              },
            }),
          ),
        );

        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "repos" && input.args[1] === "show") {
            return Effect.succeed(
              processOutput(JSON.stringify({ defaultBranch: "refs/heads/main" })),
            );
          }
          if (input.args[0] === "repos" && input.args[1] === "pr" && input.args[2] === "show") {
            const idIndex = input.args.indexOf("--id");
            const id = idIndex >= 0 ? input.args[idIndex + 1] : undefined;
            if (id === "7") {
              return Effect.succeed(
                processOutput(
                  guidPullRequestJson({
                    pullRequestId: 7,
                    status: "completed",
                    closedDate: "2026-08-31T10:00:00Z",
                  }),
                ),
              );
            }
            if (id === "404") {
              return Effect.fail(
                new AzureDevOpsCli.AzureDevOpsCliError({
                  operation: "lookup",
                  detail: "TF401180: The requested pull request was not found.",
                }),
              );
            }
            if (id === "99") {
              return Effect.succeed(
                processOutput(
                  guidPullRequestJson({
                    pullRequestId: 99,
                    repository: {
                      id: "other-repo",
                      name: "other",
                      project: { id: PROJECT_UUID, name: "Platform" },
                    },
                  }),
                ),
              );
            }
          }
          if (input.args[0] === "repos" && input.args[1] === "pr" && input.args[2] === "list") {
            const statusIndex = input.args.indexOf("--status");
            const status = statusIndex >= 0 ? input.args[statusIndex + 1] : undefined;
            const branchArg = input.args.find((arg) => arg.startsWith("--source-branch="));
            const branch = branchArg?.slice("--source-branch=".length);

            if (branch === "-dash-branch" && status === "active") {
              return Effect.succeed(
                processOutput(
                  JSON.stringify([
                    JSON.parse(
                      guidPullRequestJson({
                        pullRequestId: 12,
                        sourceRefName: "refs/heads/-dash-branch",
                        forkSource: {
                          name: "refs/heads/-dash-branch",
                          repository: { id: "fork-repo", name: "tools-fork" },
                        },
                      }),
                    ),
                    JSON.parse(
                      guidPullRequestJson({
                        pullRequestId: 13,
                        sourceRefName: "refs/heads/-dash-branch",
                      }),
                    ),
                  ]),
                ),
              );
            }
            if (branch === "main" && status === "active") {
              return Effect.succeed(processOutput("[]"));
            }
            if (branch === "settled-branch") {
              if (status === "active") {
                return Effect.succeed(processOutput("[]"));
              }
              return Effect.succeed(
                processOutput(
                  JSON.stringify([
                    JSON.parse(
                      guidPullRequestJson({
                        pullRequestId: 21,
                        status: "completed",
                        closedDate: "2026-08-31T09:00:00Z",
                        sourceRefName: "refs/heads/settled-branch",
                      }),
                    ),
                  ]),
                ),
              );
            }
            if (branch === "crowded-fork" && status === "active") {
              return Effect.succeed(processOutput(JSON.stringify(fiftyForkPrs)));
            }
          }
          return Effect.succeed(processOutput("[]"));
        });

        const provider = yield* AzureDevOpsPullRequestProvider.make();
        const result = yield* provider.lookupChangeRequests!({
          ...repository,
          numbers: [7, 404, 99],
          branches: ["-dash-branch", "main", "settled-branch", "crowded-fork"],
        });

        assert.equal(result.numbers.get(7)?.state, "merged");
        assert.equal(result.numbers.get(7)?.settledAt, "2026-08-31T10:00:00Z");
        assert.equal(result.numbers.get(404), null);
        assert.equal(result.numbers.get(99), null);

        // Leading-dash branch uses `--source-branch=-dash-branch` and skips the fork PR #12.
        assert.equal(result.branches.get("-dash-branch")?.number, 13);
        // Default branch with no active PR returns null without reading settled history.
        assert.equal(result.branches.get("main"), null);
        // Settled branch falls back to status=all and returns the completed PR with settledAt.
        assert.equal(result.branches.get("settled-branch")?.number, 21);
        assert.equal(result.branches.get("settled-branch")?.settledAt, "2026-08-31T09:00:00Z");
        // Full page of 50 fork PRs leaves the branch unanswered instead of falling through to settled.
        assert.equal(result.branches.has("crowded-fork"), false);

        // A5: 49 decodable fork PRs + 1 undecodable row still equals rawCount=50 -> leave unanswered.
        const fortyNineForksPlusOneBad = [
          ...fiftyForkPrs.slice(0, 49),
          { pullRequestId: 999, title: "Incomplete row without refs" },
        ];
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "repos" && input.args[1] === "show") {
            return Effect.succeed(
              processOutput(JSON.stringify({ defaultBranch: "refs/heads/main" })),
            );
          }
          if (input.args[0] === "repos" && input.args[1] === "pr" && input.args[2] === "list") {
            return Effect.succeed(processOutput(JSON.stringify(fortyNineForksPlusOneBad)));
          }
          if (input.args[0] === "repos" && input.args[1] === "pr" && input.args[2] === "show") {
            return Effect.fail(
              new AzureDevOpsCli.AzureDevOpsCliError({
                operation: "lookup",
                detail:
                  "HTTP 503 Service Unavailable for https://dev.azure.com/acme/_apis/git/repositories/r/pullRequests/404",
              }),
            );
          }
          return Effect.succeed(processOutput("[]"));
        });
        const partialForkResult = yield* provider.lookupChangeRequests!({
          ...repository,
          numbers: [],
          branches: ["crowded-fork"],
        });
        assert.equal(partialForkResult.branches.has("crowded-fork"), false);

        // A3: a 503 whose URL ends in /pullRequests/404 must propagate rather than returning null.
        const outageErr = yield* provider.lookupChangeRequests!({
          ...repository,
          numbers: [404],
          branches: [],
        }).pipe(Effect.flip);
        assert.include(outageErr.detail, "503");
      }).pipe(Effect.provide(layer)),
  );
});
