// @effect-diagnostics preferSchemaOverJson:off nodeBuiltinImport:off
import * as NodeFs from "node:fs/promises";
import * as NodeOs from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import { GitLabCli, GitLabCliError, type GitLabCliShape } from "../sourceControl/GitLabCli.ts";
import type * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitLabIssueProvider from "./GitLabIssueProvider.ts";

const processOutput = (stdout: string, exitCode = 0, stderr = ""): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(exitCode),
  stdout,
  stderr,
  stdoutTruncated: false,
  stderrTruncated: false,
});

const mockExecute = vi.fn<GitLabCliShape["execute"]>();
const layer = Layer.mock(GitLabCli)({
  execute: mockExecute,
  getRepositoryCloneUrls: vi.fn(),
});

afterEach(() => {
  mockExecute.mockReset();
});

describe("GitLabIssueProvider", () => {
  it.effect("discovers multiple GitLab hosts via glab auth status --all", () =>
    Effect.gen(function* () {
      mockExecute.mockImplementation((input) => {
        if (input.args[0] === "auth" && input.args[1] === "status") {
          expect(input.args).toEqual(["auth", "status", "--all"]);
          expect(input.allowNonZeroExit).toBe(true);
          return Effect.succeed(
            processOutput(
              "",
              1,
              [
                "gitlab.com",
                "  ✓ Logged in to gitlab.com as will-gl (/Users/will/.config/glab-cli/config.yml)",
                "gitlab.corp.internal",
                "  x gitlab.corp.internal: API call failed: 401 Unauthorized",
              ].join("\n"),
            ),
          );
        }
        return Effect.succeed(processOutput(""));
      });

      const provider = yield* GitLabIssueProvider.make();
      const accounts = yield* provider.discoverAccounts({
        cwd: "/tmp",
        workspaceHosts: ["gitlab.com", "gitlab.corp.internal"],
      });

      expect(accounts).toEqual([
        {
          provider: "gitlab",
          host: "gitlab.com",
          account: "will-gl",
          status: "ready",
          detail: null,
        },
        {
          provider: "gitlab",
          host: "gitlab.corp.internal",
          account: null,
          status: "unauthenticated",
          detail: "gitlab.corp.internal: API call failed: 401 Unauthorized",
        },
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("says a host couldn't be reached instead of asking for a sign-in", () =>
    Effect.gen(function* () {
      const lookupFailure = (host: string) =>
        `  x ${host}: API call failed: Get "https://${host}/api/v4/user": dial tcp: lookup ${host}: no such host`;
      mockExecute.mockImplementation(() =>
        Effect.succeed(
          processOutput(
            "",
            1,
            [
              "gitlab.com",
              lookupFailure("gitlab.com"),
              "  ! No token found (checked config file, keyring, and environment variables).",
              "gitlab.corp.internal",
              lookupFailure("gitlab.corp.internal"),
              "  ✓ Token found in configuration file (plaintext): **************************",
            ].join("\n"),
          ),
        ),
      );

      const provider = yield* GitLabIssueProvider.make();
      const accounts = yield* provider.discoverAccounts({
        cwd: "/tmp",
        workspaceHosts: ["gitlab.corp.internal"],
      });

      expect(accounts.map(({ host, status }) => ({ host, status }))).toEqual([
        { host: "gitlab.com", status: "unauthenticated" },
        { host: "gitlab.corp.internal", status: "failed" },
      ]);
      expect(accounts[1]?.detail).toBe("Couldn't reach gitlab.corp.internal (no such host).");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("queries maintained projects individually and never sends scope=all", () =>
    Effect.gen(function* () {
      const seenPaths: string[] = [];
      mockExecute.mockImplementation((input) => {
        expect(input.args).toContain("--hostname");
        expect(input.args).toContain("gitlab.com");
        const pathArg = input.args.at(-1) ?? "";
        seenPaths.push(pathArg);
        if (pathArg.startsWith("projects/team%2Fapi/issues")) {
          return Effect.succeed(
            processOutput(
              JSON.stringify([
                {
                  iid: 14,
                  title: "Backpressure bug",
                  web_url: "https://gitlab.com/team/api/-/issues/14",
                  state: "opened",
                  created_at: "2026-09-01T00:00:00.000Z",
                  updated_at: "2026-09-05T00:00:00.000Z",
                  closed_at: null,
                  author: { username: "carol", avatar_url: null },
                  assignees: [],
                  labels: ["bug"],
                  user_notes_count: 1,
                },
              ]),
            ),
          );
        }
        if (pathArg.startsWith("projects/team%2Fweb/issues")) {
          return Effect.succeed(
            processOutput(
              JSON.stringify([
                {
                  iid: 3,
                  title: "Header alignment",
                  web_url: "https://gitlab.com/team/web/-/issues/3",
                  state: "opened",
                  created_at: "2026-09-02T00:00:00.000Z",
                  updated_at: "2026-09-06T00:00:00.000Z",
                  closed_at: null,
                  author: { username: "dave", avatar_url: null },
                  assignees: [],
                  labels: [],
                  user_notes_count: 0,
                },
              ]),
            ),
          );
        }
        return Effect.succeed(processOutput("[]"));
      });

      const provider = yield* GitLabIssueProvider.make();
      const page = yield* provider.listIssues({
        cwd: "/tmp",
        host: "gitlab.com",
        account: "will-gl",
        scope: "maintained",
        state: "open",
        sort: "updated",
        limit: 20,
        maintainedContainers: [
          {
            provider: "gitlab",
            host: "gitlab.com",
            container: "team/api",
            account: "will-gl",
            label: "team/api",
            openIssueCount: 1,
            viewerWriteAccess: "allowed",
            repositories: [
              {
                repository: "team/api",
                httpsUrl: "https://gitlab.com/team/api.git",
                sshUrl: "git@gitlab.com:team/api.git",
              },
            ],
          },
          {
            provider: "gitlab",
            host: "gitlab.com",
            container: "team/web",
            account: "will-gl",
            label: "team/web",
            openIssueCount: 1,
            viewerWriteAccess: "allowed",
            repositories: [
              {
                repository: "team/web",
                httpsUrl: "https://gitlab.com/team/web.git",
                sshUrl: "git@gitlab.com:team/web.git",
              },
            ],
          },
        ],
      });

      expect(seenPaths.some((p) => p.includes("scope=all"))).toBe(false);
      expect(page.items.map((item) => `${item.container}#${item.number}`)).toEqual([
        "team/web#3",
        "team/api#14",
      ]);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "sends JSON payloads with Content-Type header and --input - when creating an issue",
    () =>
      Effect.gen(function* () {
        let capturedArgs: ReadonlyArray<string> = [];
        let capturedStdin = "";
        mockExecute.mockImplementation((input) => {
          capturedArgs = input.args;
          capturedStdin = input.stdin ?? "";
          return Effect.succeed(
            processOutput(
              JSON.stringify({
                iid: 42,
                title: "Support self-hosted GitLab",
                web_url: "https://gitlab.corp.internal/team/api/-/issues/42",
                state: "opened",
              }),
            ),
          );
        });

        const provider = yield* GitLabIssueProvider.make();
        const created = yield* provider.createIssue({
          cwd: "/tmp",
          host: "gitlab.corp.internal",
          container: "team/api",
          title: "Support self-hosted GitLab",
          body: "Details here",
          labels: ["enhancement"],
        });

        expect(capturedArgs).toContain("--hostname");
        expect(capturedArgs).toContain("gitlab.corp.internal");
        expect(capturedArgs).toContain("--input");
        expect(capturedArgs).toContain("-");
        expect(capturedArgs).toContain("Content-Type: application/json");
        expect(JSON.parse(capturedStdin)).toMatchObject({
          title: "Support self-hosted GitLab",
          description: "Details here",
          labels: "enhancement",
        });
        expect(created.number).toBe(42);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "loads issue and comment reactions via GraphQL across paginated notes without N+1 REST calls",
    () =>
      Effect.gen(function* () {
        let graphqlCalls = 0;
        mockExecute.mockImplementation((input) => {
          const pathArg = input.args.find((arg, index) => index >= 3 && !arg.startsWith("-")) ?? "";
          if (pathArg === "graphql") {
            graphqlCalls += 1;
            const body = JSON.parse(input.stdin ?? "{}") as {
              readonly variables?: { readonly after?: string };
            };
            if (!body.variables?.after) {
              return Effect.succeed(
                processOutput(
                  JSON.stringify({
                    data: {
                      project: {
                        issue: {
                          awardEmoji: {
                            nodes: [{ name: "rocket", user: { username: "will-gl" } }],
                          },
                          notes: {
                            pageInfo: { hasNextPage: true, endCursor: "cursor-page-2" },
                            nodes: [
                              {
                                id: "gid://gitlab/Note/101",
                                awardEmoji: {
                                  nodes: [
                                    { name: "thumbsup", user: { username: "will-gl" } },
                                    { name: "thumbsup", user: { username: "alice" } },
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
                    project: {
                      issue: {
                        awardEmoji: { nodes: [] },
                        notes: {
                          pageInfo: { hasNextPage: false, endCursor: null },
                          nodes: [
                            {
                              id: "gid://gitlab/DiscussionNote/202",
                              awardEmoji: {
                                nodes: [{ name: "heart", user: { username: "bob" } }],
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

          if (
            pathArg.startsWith("projects/team%2Fapi/issues/7/notes") &&
            pathArg.includes("page=2")
          ) {
            return Effect.succeed(
              processOutput(
                JSON.stringify([
                  {
                    id: 202,
                    body: "Page 2 comment",
                    created_at: "2026-09-03T00:00:00.000Z",
                    author: { username: "bob", avatar_url: null },
                  },
                ]),
              ),
            );
          }

          if (pathArg.startsWith("projects/team%2Fapi/issues/7/notes")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify([
                  {
                    id: 101,
                    body: "Page 1 comment",
                    created_at: "2026-09-02T00:00:00.000Z",
                    author: { username: "alice", avatar_url: null },
                  },
                ]),
              ),
            );
          }

          if (pathArg.startsWith("projects/team%2Fapi/issues/7?with_labels_details=true")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  iid: 7,
                  title: "GraphQL awards test",
                  description: "Body",
                  web_url: "https://gitlab.com/team/api/-/issues/7",
                  state: "opened",
                  created_at: "2026-09-01T00:00:00.000Z",
                  updated_at: "2026-09-02T00:00:00.000Z",
                  author: { username: "will-gl", avatar_url: null },
                }),
              ),
            );
          }

          if (pathArg === "projects/team%2Fapi") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  http_url_to_repo: "https://gitlab.com/team/api.git",
                  ssh_url_to_repo: "git@gitlab.com:team/api.git",
                  permissions: { project_access: { access_level: 30 } },
                }),
              ),
            );
          }

          return Effect.succeed(processOutput("[]"));
        });

        const provider = yield* GitLabIssueProvider.make();
        const detail = yield* provider.getIssue({
          cwd: "/tmp",
          host: "gitlab.com",
          account: "will-gl",
          container: "team/api",
          number: 7,
        });

        // Page 1 stopped after 1 GraphQL page because note 101 was resolved on page 1.
        expect(graphqlCalls).toBe(1);
        expect(detail.reactions).toEqual([{ content: "rocket", count: 1, viewerReacted: true }]);
        expect(detail.comments[0]?.reactions).toEqual([
          { content: "thumbs-up", count: 2, viewerReacted: true },
        ]);

        // Page 2 of comments paginates GraphQL notes via `after` and attaches note 202's reaction.
        const page2 = yield* provider.listComments({
          cwd: "/tmp",
          host: "gitlab.com",
          account: "will-gl",
          container: "team/api",
          number: 7,
          cursor: "2",
          limit: 50,
        });

        expect(graphqlCalls).toBe(3);
        expect(page2.comments[0]?.id).toBe("202");
        expect(page2.comments[0]?.reactions).toEqual([
          { content: "heart", count: 1, viewerReacted: false },
        ]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "falls back to REST for both issue and comment awards when GitLab GraphQL returns partial errors or truncates",
    () =>
      Effect.gen(function* () {
        mockExecute.mockImplementation((input) => {
          const pathArg = input.args.find((arg, index) => index >= 3 && !arg.startsWith("-")) ?? "";
          if (pathArg === "graphql") {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  data: { project: { issue: { awardEmoji: null, notes: { nodes: [] } } } },
                  errors: [{ message: "Field awardEmoji unavailable" }],
                }),
              ),
            );
          }
          if (pathArg.startsWith("projects/team%2Fapi/issues/8/award_emoji")) {
            return Effect.succeed(
              processOutput(JSON.stringify([{ name: "eyes", user: { username: "will-gl" } }])),
            );
          }
          if (pathArg.startsWith("projects/team%2Fapi/issues/8/notes/55/award_emoji")) {
            return Effect.succeed(
              processOutput(JSON.stringify([{ name: "rocket", user: { username: "alice" } }])),
            );
          }
          if (pathArg.startsWith("projects/team%2Fapi/issues/8/notes?")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify([
                  {
                    id: 55,
                    body: "Comment needing fallback",
                    created_at: "2026-09-02T00:00:00.000Z",
                    author: { username: "alice", avatar_url: null },
                  },
                ]),
              ),
            );
          }
          if (pathArg.startsWith("projects/team%2Fapi/issues/8?with_labels_details=true")) {
            return Effect.succeed(
              processOutput(
                JSON.stringify({
                  iid: 8,
                  title: "Fallback awards",
                  description: "Body",
                  web_url: "https://gitlab.com/team/api/-/issues/8",
                  state: "opened",
                  created_at: "2026-09-01T00:00:00.000Z",
                  updated_at: "2026-09-02T00:00:00.000Z",
                  author: { username: "will-gl", avatar_url: null },
                }),
              ),
            );
          }
          return Effect.succeed(processOutput("[]"));
        });

        const provider = yield* GitLabIssueProvider.make();
        const detail = yield* provider.getIssue({
          cwd: "/tmp",
          host: "gitlab.com",
          account: "will-gl",
          container: "team/api",
          number: 8,
        });

        expect(detail.reactions).toEqual([{ content: "eyes", count: 1, viewerReacted: true }]);
        expect(detail.comments[0]?.reactions).toEqual([
          { content: "rocket", count: 1, viewerReacted: false },
        ]);
      }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "resolves assignees beyond the first 100 project members via project search and global username fallback",
    () =>
      Effect.gen(function* () {
        let updatedBody: Record<string, unknown> = {};
        mockExecute.mockImplementation((input) => {
          const pathArg = input.args.find((arg, index) => index >= 3 && !arg.startsWith("-")) ?? "";
          if (pathArg === "projects/team%2Fapi/users?per_page=100") {
            return Effect.succeed(
              processOutput(JSON.stringify([{ id: 10, username: "first-hundred" }])),
            );
          }
          if (pathArg === "projects/team%2Fapi/users?search=member150&per_page=20") {
            return Effect.succeed(
              processOutput(JSON.stringify([{ id: 150, username: "member150" }])),
            );
          }
          if (pathArg === "projects/team%2Fapi/users?search=group-inherited&per_page=20") {
            return Effect.succeed(processOutput("[]"));
          }
          if (pathArg === "users?username=group-inherited") {
            return Effect.succeed(
              processOutput(JSON.stringify([{ id: 999, username: "group-inherited" }])),
            );
          }
          if (pathArg === "projects/team%2Fapi/issues/12" && input.args.includes("PUT")) {
            updatedBody = JSON.parse(input.stdin ?? "{}") as Record<string, unknown>;
            return Effect.succeed(processOutput("{}"));
          }
          return Effect.succeed(processOutput("[]"));
        });

        const provider = yield* GitLabIssueProvider.make();
        yield* provider.updateIssue({
          cwd: "/tmp",
          host: "gitlab.com",
          container: "team/api",
          number: 12,
          assignees: ["first-hundred", "member150", "group-inherited"],
        });

        expect(updatedBody).toEqual({
          assignee_ids: [10, 150, 999],
        });
      }).pipe(Effect.provide(layer)),
  );

  it.effect("fails with not-found when an assigned GitLab username does not exist", () =>
    Effect.gen(function* () {
      mockExecute.mockImplementation(() => Effect.succeed(processOutput("[]")));
      const provider = yield* GitLabIssueProvider.make();
      const result = yield* provider
        .updateIssue({
          cwd: "/tmp",
          host: "gitlab.com",
          container: "team/api",
          number: 12,
          assignees: ["does-not-exist"],
        })
        .pipe(Effect.result);

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure.reason).toBe("not-found");
        expect(result.failure.detail).toContain("does-not-exist");
      }
    }).pipe(Effect.provide(layer)),
  );

  it.effect("caches missing glab binary across discoverAccounts until glab appears on PATH", () =>
    Effect.gen(function* () {
      let installed = false;
      mockExecute.mockImplementation(() =>
        installed
          ? Effect.succeed(
              processOutput(
                "",
                0,
                "gitlab.com\n  ✓ Logged in to gitlab.com as will-gl (/Users/will/.config/glab-cli/config.yml)\n",
              ),
            )
          : Effect.fail(
              new GitLabCliError({
                operation: "execute",
                detail: "spawn glab ENOENT",
              }),
            ),
      );

      const provider = yield* GitLabIssueProvider.make({
        commandAvailable: () => installed,
      });

      expect(yield* provider.discoverAccounts({ cwd: "/tmp", workspaceHosts: [] })).toEqual([]);
      expect(mockExecute).toHaveBeenCalledTimes(1);

      // Repeated discovery while glab is still absent must not re-spawn glab.
      expect(yield* provider.discoverAccounts({ cwd: "/tmp", workspaceHosts: [] })).toEqual([]);
      const withHost = yield* provider.discoverAccounts({
        cwd: "/tmp",
        workspaceHosts: ["gitlab.com"],
      });
      expect(withHost).toHaveLength(1);
      expect(withHost[0]?.status).toBe("missing-tool");
      expect(mockExecute).toHaveBeenCalledTimes(1);

      // Once glab appears on PATH, discovery probes again immediately.
      installed = true;
      const recovered = yield* provider.discoverAccounts({
        cwd: "/tmp",
        workspaceHosts: ["gitlab.com"],
      });
      expect(recovered).toHaveLength(1);
      expect(recovered[0]?.status).toBe("ready");
      expect(recovered[0]?.account).toBe("will-gl");
      expect(mockExecute).toHaveBeenCalledTimes(2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "immediately recognizes a newly installed glab binary on PATH without waiting for the 3s negative command cache",
    () =>
      Effect.gen(function* () {
        const binDir = yield* Effect.promise(() =>
          NodeFs.mkdtemp(NodePath.join(NodeOs.tmpdir(), "t3-glab-path-")),
        );
        const prevPath = process.env.PATH;
        process.env.PATH = binDir;
        let installed = false;
        mockExecute.mockImplementation(() =>
          installed
            ? Effect.succeed(
                processOutput(
                  "",
                  0,
                  "gitlab.com\n  ✓ Logged in to gitlab.com as will-gl (/Users/will/.config/glab-cli/config.yml)\n",
                ),
              )
            : Effect.fail(
                new GitLabCliError({
                  operation: "execute",
                  detail: "spawn glab ENOENT",
                }),
              ),
        );

        try {
          const provider = yield* GitLabIssueProvider.make();
          expect(yield* provider.discoverAccounts({ cwd: "/tmp", workspaceHosts: [] })).toEqual([]);
          expect(mockExecute).toHaveBeenCalledTimes(1);

          // Still absent -> skips spawn.
          expect(yield* provider.discoverAccounts({ cwd: "/tmp", workspaceHosts: [] })).toEqual([]);
          expect(mockExecute).toHaveBeenCalledTimes(1);

          // Install executable into the existing PATH directory and probe immediately.
          const binPath = NodePath.join(binDir, process.platform === "win32" ? "glab.cmd" : "glab");
          yield* Effect.promise(async () => {
            await NodeFs.writeFile(binPath, "#!/bin/sh\nexit 0\n", "utf8");
            if (process.platform !== "win32") {
              await NodeFs.chmod(binPath, 0o755);
            }
          });
          installed = true;

          const recovered = yield* provider.discoverAccounts({
            cwd: "/tmp",
            workspaceHosts: ["gitlab.com"],
          });
          expect(recovered).toHaveLength(1);
          expect(recovered[0]?.status).toBe("ready");
          expect(mockExecute).toHaveBeenCalledTimes(2);
        } finally {
          if (prevPath === undefined) delete process.env.PATH;
          else process.env.PATH = prevPath;
          yield* Effect.promise(() => NodeFs.rm(binDir, { recursive: true, force: true }));
        }
      }).pipe(Effect.provide(layer)),
  );
});
