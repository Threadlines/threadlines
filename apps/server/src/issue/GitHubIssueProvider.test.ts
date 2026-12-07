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
});
