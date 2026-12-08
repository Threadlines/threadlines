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
