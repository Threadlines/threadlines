// @effect-diagnostics preferSchemaOverJson:off
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";

import { GitLabCli, type GitLabCliShape } from "../sourceControl/GitLabCli.ts";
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
});
