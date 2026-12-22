// @effect-diagnostics preferSchemaOverJson:off
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import * as GitHubCli from "../sourceControl/GitHubCli.ts";
import type * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitHubIssueProvider from "./GitHubIssueProvider.ts";

const processOutput = (stdout: string, exitCode = 0, stderr = ""): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(exitCode),
  stdout,
  stderr,
  stdoutTruncated: false,
  stderrTruncated: false,
});

const mockExecute = vi.fn<GitHubCli.GitHubCliShape["execute"]>();
const layer = Layer.mock(GitHubCli.GitHubCli)({ execute: mockExecute });

afterEach(() => {
  mockExecute.mockReset();
});

describe("GitHubIssueProvider helpers", () => {
  it("shards repository search clauses within the 235-character query ceiling", () => {
    const baseQuery = GitHubIssueProvider.buildGitHubIssueSearchQuery({
      scope: "maintained",
      state: "open",
      sort: "updated",
      query: "timeout crash",
    });
    const repos = Array.from(
      { length: 14 },
      (_, index) => `organization-${index}/service-repo-${index}`,
    );
    const shards = GitHubIssueProvider.shardGitHubSearchRepositories({
      repositories: repos,
      baseQueryLength: baseQuery.length,
    });

    expect(shards.length).toBeGreaterThan(2);
    for (const shard of shards) {
      const fullQuery = GitHubIssueProvider.buildGitHubIssueSearchQuery({
        scope: "maintained",
        state: "open",
        sort: "updated",
        repositories: shard,
        query: "timeout crash",
      });
      expect(fullQuery.length).toBeLessThanOrEqual(235);
    }
    expect(shards.flat()).toEqual(repos);
  });
});

describe("GitHubIssueProvider", () => {
  it.effect(
    "discovers multiple accounts across hosts from gh auth status even on partial exit code 1",
    () =>
      Effect.gen(function* () {
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "auth" && input.args[1] === "status") {
            expect(input.allowNonZeroExit).toBe(true);
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  hosts: {
                    "github.com": [
                      {
                        state: "success",
                        active: true,
                        host: "github.com",
                        login: "will-personal",
                      },
                      { state: "success", active: false, host: "github.com", login: "will-work" },
                    ],
                    "ghe.corp.internal": [
                      {
                        state: "error",
                        active: true,
                        host: "ghe.corp.internal",
                        login: "will-ent",
                      },
                    ],
                  },
                }),
                1,
              ),
            );
          }
          return Effect.succeed(processOutput(""));
        });

        const provider = yield* GitHubIssueProvider.make();
        const accounts = yield* provider.discoverAccounts({
          cwd: "/tmp",
          workspaceHosts: ["github.com", "ghe.corp.internal"],
        });

        expect(accounts).toEqual([
          {
            provider: "github",
            host: "github.com",
            account: "will-personal",
            status: "ready",
            detail: null,
          },
          {
            provider: "github",
            host: "github.com",
            account: "will-work",
            status: "ready",
            detail: null,
          },
          {
            provider: "github",
            host: "ghe.corp.internal",
            account: "will-ent",
            status: "unauthenticated",
            detail: "Run `gh auth login` to authenticate this GitHub account.",
          },
        ]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("says a host couldn't be reached instead of asking for a sign-in", () =>
    Effect.gen(function* () {
      // gh can't name an environment token's account while it's offline.
      const offline = (host: string, login: string) => ({
        state: "error",
        active: true,
        host,
        login,
        error: `Get "https://${host}/": dial tcp: lookup ${host}: no such host`,
      });
      mockExecute.mockImplementation(() =>
        Effect.succeed(
          processOutput(
            JSON.stringify({
              hosts: {
                "github.com": [offline("github.com", "")],
                "ghe.corp.internal": [offline("ghe.corp.internal", "will-ent")],
              },
            }),
          ),
        ),
      );

      const provider = yield* GitHubIssueProvider.make();
      const accounts = yield* provider.discoverAccounts({
        cwd: "/tmp",
        workspaceHosts: ["github.com", "ghe.corp.internal"],
      });

      expect(accounts).toEqual([
        {
          provider: "github",
          host: "ghe.corp.internal",
          account: "will-ent",
          status: "failed",
          detail: "Couldn't reach ghe.corp.internal (no such host).",
        },
        {
          provider: "github",
          host: "github.com",
          account: null,
          status: "failed",
          detail: "Couldn't reach github.com (no such host).",
        },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("passes per-account GH_TOKEN via env and paginates maintained repos exhaustively", () =>
    Effect.gen(function* () {
      mockExecute.mockImplementation((input) => {
        if (input.args[0] === "auth" && input.args[1] === "token") {
          expect(input.args).toEqual([
            "auth",
            "token",
            "--hostname",
            "github.com",
            "--user",
            "will-work",
          ]);
          return Effect.succeed(processOutput("gho_work_secret_token\n"));
        }
        if (input.args[0] === "api" && input.args[1] === "graphql") {
          expect(input.token).toBe("gho_work_secret_token");
          const payload = JSON.parse(input.stdin ?? "{}") as {
            query?: string;
            variables?: { after?: string | null };
          };
          if (!payload.variables?.after) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    viewer: {
                      repositories: {
                        pageInfo: { hasNextPage: true, endCursor: "cursor-page-2" },
                        nodes: [
                          {
                            nameWithOwner: "work/api",
                            url: "https://github.com/work/api",
                            sshUrl: "git@github.com:work/api.git",
                            isArchived: false,
                            hasIssuesEnabled: true,
                            viewerPermission: "WRITE",
                            issues: { totalCount: 4 },
                          },
                          {
                            nameWithOwner: "work/readonly-dep",
                            url: "https://github.com/work/readonly-dep",
                            sshUrl: "git@github.com:work/readonly-dep.git",
                            isArchived: false,
                            hasIssuesEnabled: true,
                            viewerPermission: "READ",
                            issues: { totalCount: 9 },
                          },
                        ],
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
                  viewer: {
                    repositories: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          nameWithOwner: "work/web",
                          url: "https://github.com/work/web",
                          sshUrl: "git@github.com:work/web.git",
                          isArchived: false,
                          hasIssuesEnabled: true,
                          viewerPermission: "ADMIN",
                          issues: { totalCount: 2 },
                        },
                      ],
                    },
                  },
                },
              }),
            ),
          );
        }
        return Effect.succeed(processOutput("{}"));
      });

      const provider = yield* GitHubIssueProvider.make();
      const containers = yield* provider.discoverMaintainedContainers({
        cwd: "/tmp",
        host: "github.com",
        account: "will-work",
        workspaceContainers: [],
      });

      expect(containers.map((item) => item.container)).toEqual(["work/api", "work/web"]);
      expect(containers[0]?.repositories[0]?.httpsUrl).toBe("https://github.com/work/api.git");
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "uses batched GraphQL repository aliases for maintained browsing without search caps",
    () =>
      Effect.gen(function* () {
        let capturedQuery = "";
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "auth" && input.args[1] === "token") {
            return Effect.succeed(processOutput("gho_token\n"));
          }
          if (input.args[0] === "api" && input.args[1] === "graphql") {
            const payload = JSON.parse(input.stdin ?? "{}") as { query: string };
            capturedQuery = payload.query;
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    r0: {
                      nameWithOwner: "acme/api",
                      url: "https://github.com/acme/api",
                      sshUrl: "git@github.com:acme/api.git",
                      viewerPermission: "WRITE",
                      issues: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [
                          {
                            id: "I_1",
                            number: 11,
                            title: "Fix retry loop",
                            url: "https://github.com/acme/api/issues/11",
                            state: "OPEN",
                            stateReason: null,
                            createdAt: "2026-09-01T10:00:00.000Z",
                            updatedAt: "2026-09-05T10:00:00.000Z",
                            closedAt: null,
                            author: { login: "alice", avatarUrl: null, __typename: "User" },
                            assignees: { nodes: [] },
                            labels: { nodes: [{ name: "bug", color: "d73a4a" }] },
                            comments: { totalCount: 2 },
                          },
                        ],
                      },
                    },
                    r1: {
                      nameWithOwner: "acme/web",
                      url: "https://github.com/acme/web",
                      sshUrl: "git@github.com:acme/web.git",
                      viewerPermission: "MAINTAIN",
                      issues: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [
                          {
                            id: "I_2",
                            number: 3,
                            title: "Improve contrast",
                            url: "https://github.com/acme/web/issues/3",
                            state: "OPEN",
                            stateReason: null,
                            createdAt: "2026-09-02T10:00:00.000Z",
                            updatedAt: "2026-09-06T10:00:00.000Z",
                            closedAt: null,
                            author: { login: "bob", avatarUrl: null, __typename: "User" },
                            assignees: { nodes: [] },
                            labels: { nodes: [] },
                            comments: { totalCount: 0 },
                          },
                        ],
                      },
                    },
                  },
                }),
              ),
            );
          }
          return Effect.succeed(processOutput("{}"));
        });

        const provider = yield* GitHubIssueProvider.make();
        const page = yield* provider.listIssues({
          cwd: "/tmp",
          host: "github.com",
          account: "will",
          scope: "maintained",
          state: "open",
          sort: "updated",
          limit: 20,
          maintainedContainers: [
            {
              provider: "github",
              host: "github.com",
              container: "acme/api",
              account: "will",
              label: "acme/api",
              openIssueCount: 1,
              viewerWriteAccess: "allowed",
              repositories: [
                {
                  repository: "acme/api",
                  httpsUrl: "https://github.com/acme/api.git",
                  sshUrl: "git@github.com:acme/api.git",
                },
              ],
            },
            {
              provider: "github",
              host: "github.com",
              container: "acme/web",
              account: "will",
              label: "acme/web",
              openIssueCount: 1,
              viewerWriteAccess: "allowed",
              repositories: [
                {
                  repository: "acme/web",
                  httpsUrl: "https://github.com/acme/web.git",
                  sshUrl: "git@github.com:acme/web.git",
                },
              ],
            },
          ],
        });

        expect(capturedQuery).toContain("r0: repository(");
        expect(capturedQuery).toContain("r1: repository(");
        expect(page.items.map((item) => `${item.container}#${item.number}`)).toEqual([
          "acme/web#3",
          "acme/api#11",
        ]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("rejects setReaction when subjectId belongs to a different repository or issue", () =>
    Effect.gen(function* () {
      mockExecute.mockImplementation((input) => {
        if (input.args[0] === "auth" && input.args[1] === "token") {
          return Effect.succeed(processOutput("gho_token\n"));
        }
        return Effect.succeed(
          processOutput(
            JSON.stringify({
              data: {
                node: {
                  __typename: "IssueComment",
                  issue: {
                    number: 999,
                    repository: { nameWithOwner: "other/repo" },
                  },
                },
              },
            }),
          ),
        );
      });

      const provider = yield* GitHubIssueProvider.make();
      const exit = yield* Effect.exit(
        provider.setReaction({
          cwd: "/tmp",
          host: "github.com",
          account: "will",
          container: "acme/api",
          number: 11,
          subjectId: "IC_foreign_node",
          content: "thumbs-up",
          reacted: true,
        }),
      );

      expect(exit._tag).toBe("Failure");
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "selects comments only once in ISSUE_DETAIL_QUERY and includes ConnectedEvent source and subject",
    () =>
      Effect.gen(function* () {
        let capturedQuery = "";
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "auth" && input.args[1] === "token") {
            return Effect.succeed(processOutput("gho_token\n"));
          }
          const payload = JSON.parse(input.stdin ?? "{}") as { query: string };
          capturedQuery = payload.query;
          return Effect.succeed(
            processOutput(
              JSON.stringify({
                data: {
                  viewer: { login: "will" },
                  repository: {
                    nameWithOwner: "acme/api",
                    url: "https://github.com/acme/api",
                    sshUrl: "git@github.com:acme/api.git",
                    viewerPermission: "ADMIN",
                    issue: {
                      id: "I_1",
                      number: 42,
                      title: "Fix detail query",
                      url: "https://github.com/acme/api/issues/42",
                      state: "OPEN",
                      stateReason: null,
                      createdAt: "2026-09-01T00:00:00.000Z",
                      updatedAt: "2026-09-02T00:00:00.000Z",
                      closedAt: null,
                      body: "Body text",
                      viewerCanUpdate: true,
                      author: { login: "will", avatarUrl: null, __typename: "User" },
                      assignees: { nodes: [] },
                      labels: { nodes: [] },
                      reactionGroups: [],
                      comments: {
                        totalCount: 1,
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [
                          {
                            id: "IC_1",
                            body: "First comment",
                            createdAt: "2026-09-02T00:00:00.000Z",
                            updatedAt: null,
                            url: "https://github.com/acme/api/issues/42#issuecomment-1",
                            viewerDidAuthor: true,
                            author: { login: "will", avatarUrl: null, __typename: "User" },
                            reactionGroups: [],
                          },
                        ],
                      },
                      timelineItems: {
                        nodes: [
                          {
                            __typename: "ConnectedEvent",
                            source: {
                              __typename: "PullRequest",
                              number: 99,
                              title: "Linked PR",
                              url: "https://github.com/acme/api/pull/99",
                              state: "OPEN",
                              isDraft: false,
                              repository: { nameWithOwner: "acme/api" },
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

        const provider = yield* GitHubIssueProvider.make();
        const detail = yield* provider.getIssue({
          cwd: "/tmp",
          host: "github.com",
          account: "will",
          container: "acme/api",
          number: 42,
        });

        // Regression: selecting both `comments { totalCount }` and `comments(first: 50)` fails on GitHub GraphQL.
        expect(capturedQuery.match(/\bcomments\b/gu)?.length).toBe(1);
        expect(capturedQuery).toContain("comments(first: 50)");
        expect(capturedQuery).toContain("... on ConnectedEvent");
        expect(detail.commentCount).toBe(1);
        expect(detail.comments).toHaveLength(1);
        expect(detail.linkedPullRequests.map((pr) => pr.number)).toEqual([99]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "requests ownerAffiliations during repo discovery, sends null assignee for unassigned filter, and fails on GraphQL mutation errors",
    () =>
      Effect.gen(function* () {
        let discoveryQuery = "";
        let filterVariables: Record<string, unknown> = {};
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "auth" && input.args[1] === "token") {
            return Effect.succeed(processOutput("gho_token\n"));
          }
          const payload = JSON.parse(input.stdin ?? "{}") as {
            query: string;
            variables?: Record<string, unknown>;
          };
          if (payload.query.includes("viewer {")) {
            discoveryQuery = payload.query;
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    viewer: {
                      login: "will",
                      repositories: {
                        pageInfo: { hasNextPage: false, endCursor: null },
                        nodes: [],
                      },
                    },
                  },
                }),
              ),
            );
          }
          if (payload.query.includes("r0: repository(")) {
            filterVariables = payload.variables ?? {};
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: {
                    r0: {
                      nameWithOwner: "acme/api",
                      url: "https://github.com/acme/api",
                      sshUrl: "git@github.com:acme/api.git",
                      viewerPermission: "ADMIN",
                      issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                    },
                  },
                }),
              ),
            );
          }
          return Effect.succeed(
            processOutput(
              JSON.stringify({
                data: { updateIssueComment: null },
                errors: [{ message: "Resource not accessible by integration" }],
              }),
            ),
          );
        });

        const provider = yield* GitHubIssueProvider.make();
        yield* provider.discoverMaintainedContainers({
          cwd: "/tmp",
          host: "github.com",
          account: "will",
          workspaceContainers: [],
        });
        expect(discoveryQuery).toContain(
          "ownerAffiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER]",
        );

        yield* provider.listIssues({
          cwd: "/tmp",
          host: "github.com",
          account: "will",
          scope: "maintained",
          state: "open",
          assignee: "unassigned",
          sort: "updated",
          limit: 10,
          maintainedContainers: [
            {
              provider: "github",
              host: "github.com",
              container: "acme/api",
              account: "will",
              label: "acme/api",
              openIssueCount: 1,
              viewerWriteAccess: "allowed",
              repositories: [
                {
                  repository: "acme/api",
                  httpsUrl: "https://github.com/acme/api.git",
                  sshUrl: "git@github.com:acme/api.git",
                },
              ],
            },
          ],
        });
        expect(filterVariables.assignee).toBeNull();

        const mutationExit = yield* Effect.exit(
          provider.updateComment({
            cwd: "/tmp",
            host: "github.com",
            account: "will",
            container: "acme/api",
            number: 42,
            commentId: "IC_1",
            body: "updated",
          }),
        );
        expect(mutationExit._tag).toBe("Failure");
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "preserves healthy repos when batched gh api graphql exits 1 with partial data and errors",
    () =>
      Effect.gen(function* () {
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "auth" && input.args[1] === "token") {
            return Effect.succeed(processOutput("gho_token\n"));
          }
          expect(input.allowNonZeroExit).toBe(true);
          return Effect.succeed(
            processOutput(
              JSON.stringify({
                data: {
                  r0: {
                    nameWithOwner: "acme/api",
                    url: "https://github.com/acme/api",
                    sshUrl: "git@github.com:acme/api.git",
                    viewerPermission: "ADMIN",
                    issues: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          id: "I_1",
                          number: 7,
                          title: "Healthy repo issue",
                          url: "https://github.com/acme/api/issues/7",
                          state: "OPEN",
                          stateReason: null,
                          createdAt: "2026-09-01T00:00:00.000Z",
                          updatedAt: "2026-09-02T00:00:00.000Z",
                          closedAt: null,
                          author: { login: "will", avatarUrl: null, __typename: "User" },
                          assignees: { nodes: [] },
                          labels: { nodes: [] },
                          comments: { totalCount: 0 },
                        },
                      ],
                    },
                  },
                  r1: null,
                },
                errors: [
                  { message: "Could not resolve to a Repository with the name 'acme/gone'" },
                ],
              }),
              1,
            ),
          );
        });

        const provider = yield* GitHubIssueProvider.make();
        const page = yield* provider.listIssues({
          cwd: "/tmp",
          host: "github.com",
          account: "will",
          scope: "maintained",
          state: "open",
          sort: "updated",
          limit: 20,
          maintainedContainers: [
            {
              provider: "github",
              host: "github.com",
              container: "acme/api",
              account: "will",
              label: "acme/api",
              openIssueCount: 1,
              viewerWriteAccess: "allowed",
              repositories: [
                {
                  repository: "acme/api",
                  httpsUrl: "https://github.com/acme/api.git",
                  sshUrl: "git@github.com:acme/api.git",
                },
              ],
            },
            {
              provider: "github",
              host: "github.com",
              container: "acme/gone",
              account: "will",
              label: "acme/gone",
              openIssueCount: 1,
              viewerWriteAccess: "allowed",
              repositories: [
                {
                  repository: "acme/gone",
                  httpsUrl: "https://github.com/acme/gone.git",
                  sshUrl: "git@github.com:acme/gone.git",
                },
              ],
            },
          ],
        });

        expect(page.items.map((item) => `${item.container}#${item.number}`)).toEqual([
          "acme/api#7",
        ]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "still queries local workspace containers with cached openIssueCount 0 when listed in alwaysIncludeContainers",
    () =>
      Effect.gen(function* () {
        const queriedRepos: string[] = [];
        mockExecute.mockImplementation((input) => {
          if (input.args[0] === "auth" && input.args[1] === "token") {
            return Effect.succeed(processOutput("gho_token\n"));
          }
          const payload = JSON.parse(input.stdin ?? "{}") as {
            variables?: Record<string, unknown>;
          };
          const vars = payload.variables ?? {};
          const data: Record<string, unknown> = {};
          for (let i = 0; i < 20; i += 1) {
            const owner = vars[`o${i}`];
            const name = vars[`n${i}`];
            if (typeof owner === "string" && typeof name === "string") {
              const slug = `${owner}/${name}`;
              queriedRepos.push(slug);
              data[`r${i}`] = {
                nameWithOwner: slug,
                url: `https://github.com/${slug}`,
                sshUrl: `git@github.com:${slug}.git`,
                viewerPermission: "ADMIN",
                issues: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes:
                    slug === "acme/repo-0"
                      ? [
                          {
                            id: "I_NEW",
                            number: 1,
                            title: "Brand new issue",
                            url: "https://github.com/acme/repo-0/issues/1",
                            state: "OPEN",
                            stateReason: null,
                            createdAt: "2026-12-08T01:00:00Z",
                            updatedAt: "2026-12-08T01:00:00Z",
                            closedAt: null,
                            author: { login: "alice", avatarUrl: null, __typename: "User" },
                            assignees: { nodes: [] },
                            labels: { nodes: [] },
                            comments: { totalCount: 0 },
                          },
                        ]
                      : [],
                },
              };
            }
          }
          return Effect.succeed(processOutput(JSON.stringify({ data })));
        });

        const containers = Array.from({ length: 14 }, (_, idx) => ({
          provider: "github" as const,
          host: "github.com",
          container: `acme/repo-${idx}`,
          account: "will",
          label: `acme/repo-${idx}`,
          openIssueCount: 0,
          viewerWriteAccess: "allowed" as const,
          repositories: [
            {
              repository: `acme/repo-${idx}`,
              httpsUrl: `https://github.com/acme/repo-${idx}.git`,
              sshUrl: `git@github.com:acme/repo-${idx}.git`,
            },
          ],
        }));

        const provider = yield* GitHubIssueProvider.make();
        const page = yield* provider.listIssues({
          cwd: "/tmp",
          host: "github.com",
          account: "will",
          scope: "maintained",
          state: "open",
          sort: "updated",
          limit: 20,
          maintainedContainers: containers,
          alwaysIncludeContainers: ["acme/repo-0"],
        });

        expect(queriedRepos).toEqual(["acme/repo-0"]);
        expect(page.items.map((item) => `${item.container}#${item.number}`)).toEqual([
          "acme/repo-0#1",
        ]);
      }).pipe(Effect.provide(layer)),
  );
});
