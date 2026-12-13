// @effect-diagnostics preferSchemaOverJson:off
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import {
  AzureDevOpsCli,
  AzureDevOpsCliError,
  type AzureDevOpsCliShape,
} from "../sourceControl/AzureDevOpsCli.ts";
import type * as VcsProcess from "../vcs/VcsProcess.ts";
import * as AzureDevOpsIssueProvider from "./AzureDevOpsIssueProvider.ts";

const processOutput = (stdout: string, exitCode = 0, stderr = ""): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(exitCode),
  stdout,
  stderr,
  stdoutTruncated: false,
  stderrTruncated: false,
});

const mockExecute = vi.fn<AzureDevOpsCliShape["execute"]>();
const layer = Layer.mergeAll(
  Layer.mock(AzureDevOpsCli)({ execute: mockExecute }),
  NodeServices.layer,
);

function extractUrl(args: ReadonlyArray<string>): string {
  const index = args.indexOf("--url");
  return index >= 0 ? (args[index + 1] ?? "") : "";
}

function readTempBody(args: ReadonlyArray<string>): unknown {
  const index = args.indexOf("--body");
  if (index < 0) return null;
  const raw = args[index + 1] ?? "";
  if (!raw.startsWith("@")) return JSON.parse(raw);
  return JSON.parse(readFileSync(raw.slice(1), "utf8"));
}

afterEach(() => {
  mockExecute.mockReset();
});

describe("AzureDevOpsIssueProvider helpers", () => {
  it("picks template-appropriate workflow states (Done for Basic vs Closed for Agile)", () => {
    const basicStates: AzureDevOpsIssueProvider.AzureWorkItemStateInfo[] = [
      { name: "To Do", category: "Proposed" },
      { name: "Doing", category: "InProgress" },
      { name: "Done", category: "Completed" },
    ];
    const agileStates: AzureDevOpsIssueProvider.AzureWorkItemStateInfo[] = [
      { name: "New", category: "Proposed" },
      { name: "Active", category: "InProgress" },
      { name: "Resolved", category: "Resolved" },
      { name: "Closed", category: "Completed" },
    ];

    expect(AzureDevOpsIssueProvider.pickAzureStateTransition(basicStates, "closed")).toBe("Done");
    expect(AzureDevOpsIssueProvider.pickAzureStateTransition(basicStates, "open")).toBe("Doing");
    expect(AzureDevOpsIssueProvider.pickAzureStateTransition(agileStates, "closed")).toBe("Closed");
    expect(AzureDevOpsIssueProvider.pickAzureStateTransition(agileStates, "open")).toBe("Active");
  });

  it("detects HTML vs Markdown work item descriptions", () => {
    expect(
      AzureDevOpsIssueProvider.detectAzureBodyFormat(
        "<div><p>Steps to reproduce</p></div>",
        undefined,
      ),
    ).toBe("html");
    expect(AzureDevOpsIssueProvider.detectAzureBodyFormat("## Steps\n- Run test", "Markdown")).toBe(
      "markdown",
    );
  });

  it("builds valid WIQL with scope, state, search, tag, and sort clauses", () => {
    const wiql = AzureDevOpsIssueProvider.buildAzureWiqlQuery({
      scope: "authored",
      state: "open",
      query: "timeout",
      labels: ["backend"],
      sort: "oldest",
    });

    expect(wiql).toContain("[System.CreatedBy] = @Me");
    expect(wiql).toContain("[System.State] NOT IN");
    expect(wiql).toContain("[System.Title] CONTAINS 'timeout'");
    expect(wiql).toContain("[System.Tags] CONTAINS 'backend'");
    expect(wiql).toContain("ORDER BY [System.CreatedDate] ASC");
  });
});

describe("AzureDevOpsIssueProvider", () => {
  it.effect("uses work item state categories when closing a Basic template Issue to Done", () =>
    Effect.gen(function* () {
      let patchedPayload: unknown = null;
      mockExecute.mockImplementation((input) => {
        const url = extractUrl(input.args);
        if (url.includes("/_apis/wit/workitems/77?fields=System.WorkItemType")) {
          return Effect.succeed(
            processOutput(JSON.stringify({ id: 77, fields: { "System.WorkItemType": "Issue" } })),
          );
        }
        if (url.includes("/_apis/wit/workitemtypes/Issue/states")) {
          return Effect.succeed(
            processOutput(
              JSON.stringify({
                value: [
                  { name: "To Do", category: "Proposed" },
                  { name: "Doing", category: "InProgress" },
                  { name: "Done", category: "Completed" },
                ],
              }),
            ),
          );
        }
        if (url.includes("/_apis/wit/workitems/77?api-version=")) {
          patchedPayload = readTempBody(input.args);
          return Effect.succeed(processOutput(JSON.stringify({ id: 77 })));
        }
        return Effect.succeed(processOutput("{}"));
      });

      const provider = yield* AzureDevOpsIssueProvider.make();
      const result = yield* provider.setState({
        cwd: "/tmp",
        host: "dev.azure.com",
        container: "myorg/Platform",
        number: 77,
        state: "closed",
      });

      expect(result).toEqual({ state: "closed", stateReason: null, hostState: "Done" });
      expect(patchedPayload).toEqual([
        { op: "replace", path: "/fields/System.State", value: "Done" },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("preserves multilineFieldsFormat as Html when updating an HTML work item body", () =>
    Effect.gen(function* () {
      let patchedPayload: unknown = null;
      mockExecute.mockImplementation((input) => {
        const url = extractUrl(input.args);
        if (url.includes("/_apis/wit/workitems/88")) {
          patchedPayload = readTempBody(input.args);
          return Effect.succeed(processOutput(JSON.stringify({ id: 88 })));
        }
        return Effect.succeed(processOutput("{}"));
      });

      const provider = yield* AzureDevOpsIssueProvider.make();
      yield* provider.updateIssue({
        cwd: "/tmp",
        host: "dev.azure.com",
        container: "myorg/Platform",
        number: 88,
        body: "<div><p>Updated HTML</p></div>",
        bodyFormat: "html",
      });

      expect(patchedPayload).toEqual([
        {
          op: "replace",
          path: "/fields/System.Description",
          value: "<div><p>Updated HTML</p></div>",
        },
        { op: "add", path: "/multilineFieldsFormat/System.Description", value: "Html" },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses to send Azure bearer tokens to an untrusted host with zero CLI calls", () =>
    Effect.gen(function* () {
      const provider = yield* AzureDevOpsIssueProvider.make();
      const exit = yield* Effect.exit(
        provider.getIssue({
          cwd: "/tmp",
          host: "evil.example.com",
          container: "myorg/Platform",
          number: 1,
        }),
      );

      expect(exit._tag).toBe("Failure");
      expect(mockExecute).not.toHaveBeenCalled();
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "discovers project 101 via $skip pagination and honors repo-specific Git Contribute grants",
    () =>
      Effect.gen(function* () {
        mockExecute.mockImplementation((input) => {
          const url = extractUrl(input.args);
          if (url.includes("/_apis/projects?$top=100&$skip=0")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: Array.from({ length: 100 }, (_, i) => ({
                    id: `proj-${i + 1}`,
                    name: `ReadOnly-${i + 1}`,
                  })),
                }),
              ),
            );
          }
          if (url.includes("/_apis/projects?$top=100&$skip=100")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: [{ id: "proj-101", name: "WritableViaRepo" }],
                }),
              ),
            );
          }
          if (url.includes("/_apis/git/repositories")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: [
                    {
                      id: "repo-guid-101",
                      name: "service-repo",
                      remoteUrl: "https://dev.azure.com/myorg/WritableViaRepo/_git/service-repo",
                      sshUrl: null,
                      project: { name: "WritableViaRepo" },
                    },
                  ],
                }),
              ),
            );
          }
          if (url.includes("/_apis/permissions/")) {
            if (url.includes("repo-guid-101")) {
              return Effect.succeed(processOutput(JSON.stringify({ value: [false, true] })));
            }
            return Effect.succeed(processOutput(JSON.stringify({ value: [false] })));
          }
          return Effect.succeed(processOutput("{}"));
        });

        const provider = yield* AzureDevOpsIssueProvider.make();
        const containers = yield* provider.discoverMaintainedContainers({
          cwd: "/tmp",
          host: "dev.azure.com",
          workspaceContainers: ["myorg/WritableViaRepo"],
        });

        expect(containers.map((c) => c.container)).toEqual(["myorg/WritableViaRepo"]);
        expect(containers[0]?.viewerWriteAccess).toBe("allowed");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "queries all orgs for authored scope and returns empty for maintained with zero maintained projects",
    () =>
      Effect.gen(function* () {
        const wiqlUrls: string[] = [];
        mockExecute.mockImplementation((input) => {
          const url = extractUrl(input.args);
          if (url.includes("/_apis/profile/profiles/me")) {
            return Effect.succeed(
              processOutput(JSON.stringify({ id: "member-1", emailAddress: "will@contoso.com" })),
            );
          }
          if (url.includes("/_apis/accounts?memberId=member-1")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: [{ accountName: "orgA" }, { accountName: "orgB" }],
                }),
              ),
            );
          }
          if (url.includes("/_apis/wit/wiql")) {
            wiqlUrls.push(url);
            return Effect.succeed(processOutput(JSON.stringify({ workItems: [] })));
          }
          return Effect.succeed(processOutput("{}"));
        });

        const provider = yield* AzureDevOpsIssueProvider.make();
        yield* provider.discoverAccounts({ cwd: "/tmp", workspaceHosts: [] });

        const maintainedPage = yield* provider.listIssues({
          cwd: "/tmp",
          host: "dev.azure.com",
          scope: "maintained",
          state: "open",
          sort: "updated",
          limit: 20,
          maintainedContainers: [],
        });
        expect(maintainedPage.items).toEqual([]);
        expect(wiqlUrls).toEqual([]);

        yield* provider.listIssues({
          cwd: "/tmp",
          host: "dev.azure.com",
          scope: "authored",
          state: "open",
          sort: "updated",
          limit: 20,
          maintainedContainers: [
            {
              provider: "azure-devops",
              host: "dev.azure.com",
              container: "orgA/App",
              label: "orgA/App",
              openIssueCount: null,
              viewerWriteAccess: "allowed",
              repositories: [],
            },
          ],
        });
        expect(wiqlUrls.some((url) => url.includes("/orgA/"))).toBe(true);
        expect(wiqlUrls.some((url) => url.includes("/orgB/"))).toBe(true);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "preserves legacy HTML on read-edit-save, resolves exact multi-repo linked PR, classifies custom Completed states, and rejects multiple assignees",
    () =>
      Effect.gen(function* () {
        let savedPatch: unknown = null;
        mockExecute.mockImplementation((input) => {
          const url = extractUrl(input.args);
          if (url.includes("/_apis/wit/workitems/99?$expand=relations")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  id: 99,
                  fields: {
                    "System.Title": "Legacy work item",
                    "System.TeamProject": "Platform",
                    "System.State": "Delivered",
                    "System.WorkItemType": "Bug",
                    "System.Description": "<blockquote>Plain legacy note</blockquote>",
                    "System.CreatedDate": "2026-09-01T10:00:00.000Z",
                    "System.ChangedDate": "2026-09-02T10:00:00.000Z",
                  },
                  relations: [
                    {
                      rel: "ArtifactLink",
                      url: "vstfs:///Git/PullRequestId/proj-guid%2Frepo-two-guid%2F321",
                    },
                  ],
                }),
              ),
            );
          }
          if (url.includes("/_apis/wit/workItems/99/comments")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  comments: [
                    {
                      commentId: 501,
                      text: "Comment using commentId",
                      createdDate: "2026-09-02T11:00:00.000Z",
                    },
                  ],
                }),
              ),
            );
          }
          if (url.includes("/_apis/git/repositories")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: [
                    {
                      id: "repo-one-guid",
                      name: "first-repo",
                      remoteUrl: "https://dev.azure.com/myorg/Platform/_git/first-repo",
                      project: { name: "Platform" },
                    },
                    {
                      id: "repo-two-guid",
                      name: "second-repo",
                      remoteUrl: "https://dev.azure.com/myorg/Platform/_git/second-repo",
                      project: { name: "Platform" },
                    },
                  ],
                }),
              ),
            );
          }
          if (url.includes("/_apis/wit/workitemtypes/Bug/states")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  value: [{ name: "Delivered", category: "Completed" }],
                }),
              ),
            );
          }
          if (url.includes("/_apis/wit/workitems/99?api-version=")) {
            savedPatch = readTempBody(input.args);
            return Effect.succeed(processOutput(JSON.stringify({ id: 99 })));
          }
          return Effect.succeed(processOutput("{}"));
        });

        const provider = yield* AzureDevOpsIssueProvider.make();
        const detail = yield* provider.getIssue({
          cwd: "/tmp",
          host: "dev.azure.com",
          container: "myorg/Platform",
          number: 99,
        });

        expect(detail.bodyFormat).toBe("html");
        expect(detail.state).toBe("closed");
        expect(detail.comments.map((c) => c.id)).toEqual(["501"]);
        expect(detail.linkedPullRequests[0]?.repository).toBe("myorg/Platform/second-repo");
        expect(detail.linkedPullRequests[0]?.url).toContain("/_git/second-repo/pullrequest/321");

        yield* provider.updateIssue({
          cwd: "/tmp",
          host: "dev.azure.com",
          container: "myorg/Platform",
          number: 99,
          body: "<blockquote>Updated</blockquote>",
          bodyFormat: detail.bodyFormat,
        });
        expect(savedPatch).toEqual([
          {
            op: "replace",
            path: "/fields/System.Description",
            value: "<blockquote>Updated</blockquote>",
          },
          { op: "add", path: "/multilineFieldsFormat/System.Description", value: "Html" },
        ]);

        const multiAssigneeExit = yield* Effect.exit(
          provider.updateIssue({
            cwd: "/tmp",
            host: "dev.azure.com",
            container: "myorg/Platform",
            number: 99,
            assignees: ["alice@contoso.com", "bob@contoso.com"],
          }),
        );
        expect(multiAssigneeExit._tag).toBe("Failure");
      }).pipe(Effect.provide(layer)),
  );

  it.effect("blocks stale in-flight repository cache population after invalidateAuthCaches", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      let repoCallCount = 0;

      mockExecute.mockImplementation((input) => {
        const url = extractUrl(input.args);
        if (url.includes("/_apis/wit/workitems/10?")) {
          return Effect.succeed(
            processOutput(
              JSON.stringify({
                id: 10,
                fields: {
                  "System.Title": "Item 10",
                  "System.TeamProject": "Platform",
                  "System.State": "Active",
                  "System.CreatedDate": "2026-09-01T10:00:00.000Z",
                  "System.ChangedDate": "2026-09-01T10:00:00.000Z",
                },
              }),
            ),
          );
        }
        if (url.includes("/_apis/wit/workItems/10/comments")) {
          return Effect.succeed(processOutput(JSON.stringify({ comments: [] })));
        }
        if (url.includes("/_apis/git/repositories")) {
          repoCallCount += 1;
          const callNum = repoCallCount;
          if (callNum === 1) {
            return Deferred.await(gate).pipe(
              Effect.as(
                processOutput(
                  JSON.stringify({
                    value: [
                      {
                        id: "r-old",
                        name: "account-a-secret-repo",
                        project: { name: "Platform" },
                      },
                    ],
                  }),
                ),
              ),
            );
          }
          return Effect.succeed(
            processOutput(
              JSON.stringify({
                value: [
                  {
                    id: "r-new",
                    name: "account-b-repo",
                    project: { name: "Platform" },
                  },
                ],
              }),
            ),
          );
        }
        return Effect.succeed(processOutput("{}"));
      });

      const provider = yield* AzureDevOpsIssueProvider.make();
      const firstFiber = yield* Effect.forkChild(
        provider.getIssue({
          cwd: "/tmp",
          host: "dev.azure.com",
          container: "myorg/Platform",
          number: 10,
        }),
      );
      yield* Effect.yieldNow;
      yield* provider.invalidateAuthCaches!;
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(firstFiber);

      const second = yield* provider.getIssue({
        cwd: "/tmp",
        host: "dev.azure.com",
        container: "myorg/Platform",
        number: 10,
      });
      expect(second.repositories.map((r) => r.repository)).toEqual([
        "myorg/Platform/account-b-repo",
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("caches missing az binary across discoverAccounts until az appears on PATH", () =>
    Effect.gen(function* () {
      let installed = false;
      mockExecute.mockImplementation(() =>
        installed
          ? Effect.succeed(
              processOutput(
                JSON.stringify({
                  id: "profile-1",
                  displayName: "Will",
                }),
              ),
            )
          : Effect.fail(
              new AzureDevOpsCliError({
                operation: "execute",
                detail: "spawn az ENOENT",
              }),
            ),
      );

      const provider = yield* AzureDevOpsIssueProvider.make({
        commandAvailable: () => installed,
      });

      expect(yield* provider.discoverAccounts({ cwd: "/tmp", workspaceHosts: [] })).toEqual([]);
      expect(mockExecute).toHaveBeenCalledTimes(1);

      // Repeated discovery while az is still absent must not re-spawn az.
      expect(yield* provider.discoverAccounts({ cwd: "/tmp", workspaceHosts: [] })).toEqual([]);
      const withHost = yield* provider.discoverAccounts({
        cwd: "/tmp",
        workspaceHosts: ["dev.azure.com"],
      });
      expect(withHost).toHaveLength(1);
      expect(withHost[0]?.status).toBe("missing-tool");
      expect(mockExecute).toHaveBeenCalledTimes(1);

      // Once az appears on PATH, discovery probes again immediately.
      installed = true;
      yield* provider.discoverAccounts({ cwd: "/tmp", workspaceHosts: ["dev.azure.com"] });
      expect(mockExecute.mock.calls.length).toBeGreaterThanOrEqual(2);
    }).pipe(Effect.provide(layer)),
  );
});
