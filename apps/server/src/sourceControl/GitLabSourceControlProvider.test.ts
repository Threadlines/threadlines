import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";

import * as GitLabCli from "./GitLabCli.ts";
import { parseGitLabAuthStatusHosts } from "./gitLabAuthStatus.ts";
import * as GitLabSourceControlProvider from "./GitLabSourceControlProvider.ts";

function makeProvider(gitlab: Partial<GitLabCli.GitLabCliShape>) {
  return GitLabSourceControlProvider.make().pipe(
    Effect.provide(Layer.mock(GitLabCli.GitLabCli)(gitlab)),
  );
}

it.effect("maps GitLab MR summaries into provider-neutral change requests", () =>
  Effect.gen(function* () {
    const provider = yield* makeProvider({
      getMergeRequest: () =>
        Effect.succeed({
          number: 42,
          title: "Add GitLab provider",
          url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/42",
          baseRefName: "main",
          headRefName: "feature/source-control",
          state: "open",
          isCrossRepository: true,
          headRepositoryNameWithOwner: "fork/t3code",
          headRepositoryOwnerLogin: "fork",
        }),
    });

    const changeRequest = yield* provider.getChangeRequest({
      cwd: "/repo",
      reference: "42",
    });

    assert.deepStrictEqual(changeRequest, {
      provider: "gitlab",
      number: 42,
      title: "Add GitLab provider",
      url: "https://gitlab.com/pingdotgg/t3code/-/merge_requests/42",
      baseRefName: "main",
      headRefName: "feature/source-control",
      state: "open",
      updatedAt: Option.none(),
      isCrossRepository: true,
      headRepositoryNameWithOwner: "fork/t3code",
      headRepositoryOwnerLogin: "fork",
    });
  }),
);

it.effect("creates GitLab MRs through provider-neutral input names", () =>
  Effect.gen(function* () {
    let createInput: Parameters<GitLabCli.GitLabCliShape["createMergeRequest"]>[0] | null = null;
    const provider = yield* makeProvider({
      createMergeRequest: (input) => {
        createInput = input;
        return Effect.void;
      },
    });

    yield* provider.createChangeRequest({
      cwd: "/repo",
      baseRefName: "main",
      headSelector: "owner:feature/provider",
      title: "Provider MR",
      bodyFile: "/tmp/body.md",
    });

    assert.deepStrictEqual(createInput, {
      cwd: "/repo",
      baseBranch: "main",
      headSelector: "owner:feature/provider",
      source: {
        owner: "owner",
        refName: "feature/provider",
      },
      title: "Provider MR",
      bodyFile: "/tmp/body.md",
    });
  }),
);

it("accepts authenticated GitLab hosts when another configured host fails", () => {
  const auth = GitLabSourceControlProvider.discovery.parseAuth({
    exitCode: ChildProcessSpawner.ExitCode(1),
    stdout: `gitlab.com
  x gitlab.com: API call failed: 401 Unauthorized
  ! No token found
self-hosted.example.test
  ✓ Logged in to self-hosted.example.test as gitlab-user
  ✓ Token found: ******
`,
    stderr: "",
  });

  assert.deepStrictEqual(
    {
      status: auth.status,
      account: auth.account,
      host: auth.host,
    },
    {
      status: "authenticated",
      account: Option.some("gitlab-user"),
      host: Option.some("self-hosted.example.test"),
    },
  );
});

it("refines unknown GitLab remotes with mixed-case provider hosts", () => {
  const provider = GitLabSourceControlProvider.discovery.refineUnknownRemote?.({
    cwd: "/repo",
    context: {
      provider: {
        kind: "unknown",
        name: "Self-Hosted.Example.Test",
        baseUrl: "https://Self-Hosted.Example.Test",
      },
      remoteName: "origin",
      remoteUrl: "https://Self-Hosted.Example.Test/group/project.git",
    },
    auth: {
      exitCode: ChildProcessSpawner.ExitCode(0),
      stdout: `self-hosted.example.test
  ✓ Logged in to self-hosted.example.test as gitlab-user
  ✓ Token found: ******
`,
      stderr: "",
    },
  });

  assert.deepStrictEqual(provider, {
    kind: "gitlab",
    name: "GitLab Self-Hosted",
    baseUrl: "https://Self-Hosted.Example.Test",
  });
});

it("parses authenticated GitLab auth status hosts with ports and single-label names", () => {
  assert.deepStrictEqual(
    parseGitLabAuthStatusHosts(`localhost:8080
  ✓ Logged in to localhost:8080 as local-user
selfhosted
  ✓ Logged in to selfhosted as single-label-user
`),
    [
      { host: "localhost:8080", account: "local-user" },
      { host: "selfhosted", account: "single-label-user" },
    ],
  );
});

// What glab 1.140 prints for each case. It exits 1 for all of them.
const glabHost = (
  host: string,
  error: string,
  token = "✓ Token found in configuration file (plaintext): **************************",
) =>
  `${host}
  x ${host}: API call failed: ${error}
  ✓ Git operations for ${host} configured to use https protocol.
  ✓ REST API Endpoint: https://${host}/api/v4/
  ${token}
`;
const glabLookupFailure = (host: string) =>
  `Get "https://${host}/api/v4/user": dial tcp: lookup ${host}: no such host`;
const glabRefusal = (host: string) =>
  `GET https://${host}/api/v4/user: 401 {message: 401 Unauthorized}`;
const NO_GLAB_TOKEN = "! No token found (checked config file, keyring, and environment variables).";

it.each([
  {
    name: "a failed lookup",
    hosts: [glabHost("gitlab.com", glabLookupFailure("gitlab.com"))],
    status: "unknown",
    detail: "Couldn't reach gitlab.com (no such host).",
    accounts: ["unknown"],
  },
  {
    name: "GitLab being down",
    hosts: [
      glabHost(
        "gitlab.com",
        "GET https://gitlab.com/api/v4/user: 503 {message: 503 Service Unavailable}",
      ),
    ],
    status: "unknown",
    detail: "gitlab.com returned an error (HTTP 503).",
    accounts: ["unknown"],
  },
  {
    name: "a refused token",
    hosts: [glabHost("gitlab.com", glabRefusal("gitlab.com"))],
    status: "unauthenticated",
    accounts: ["unauthenticated"],
  },
  {
    name: "no token while offline",
    hosts: [glabHost("gitlab.com", glabLookupFailure("gitlab.com"), NO_GLAB_TOKEN)],
    status: "unauthenticated",
    accounts: ["unauthenticated"],
  },
  {
    name: "a self-hosted sign-in while offline, with none on gitlab.com",
    hosts: [
      glabHost("gitlab.com", glabLookupFailure("gitlab.com"), NO_GLAB_TOKEN),
      glabHost("gitlab.acme.internal", glabLookupFailure("gitlab.acme.internal")),
    ],
    status: "unknown",
    detail: "Couldn't reach gitlab.acme.internal (no such host).",
    accounts: ["unauthenticated", "unknown"],
  },
  {
    name: "gitlab.com refusing the token while a self-hosted one is offline",
    hosts: [
      glabHost("gitlab.com", glabRefusal("gitlab.com")),
      glabHost("gitlab.acme.internal", glabLookupFailure("gitlab.acme.internal")),
    ],
    status: "unauthenticated",
    accounts: ["unauthenticated", "unknown"],
  },
])("only calls a saved GitLab sign-in signed out when GitLab refused it: $name", (testCase) => {
  const auth = GitLabSourceControlProvider.discovery.parseAuth({
    exitCode: ChildProcessSpawner.ExitCode(1),
    stdout: "",
    stderr: testCase.hosts.join(""),
  });

  assert.strictEqual(auth.status, testCase.status);
  if (testCase.detail !== undefined) {
    assert.strictEqual(Option.getOrNull(auth.detail), testCase.detail);
  }
  assert.deepStrictEqual(
    auth.accounts?.map((account) => account.status),
    testCase.accounts,
  );
});

it("populates all parsed GitLab hosts and flags truncated output as unknown", () => {
  const auth = GitLabSourceControlProvider.discovery.parseAuth({
    exitCode: ChildProcessSpawner.ExitCode(1),
    stdout: `gitlab.acme.internal
  ✓ Logged in to gitlab.acme.internal as corp-user
gitlab.com
  x gitlab.com: API call failed: 401 Unauthorized
`,
    stderr: "",
  });
  assert.strictEqual(auth.status, "authenticated");
  assert.deepStrictEqual(auth.accounts, [
    {
      host: "gitlab.com",
      account: Option.none(),
      status: "unauthenticated",
      source: "cli",
      detail: Option.some("gitlab.com: API call failed: 401 Unauthorized"),
    },
    {
      host: "gitlab.acme.internal",
      account: Option.some("corp-user"),
      status: "authenticated",
      source: "cli",
      detail: Option.none(),
    },
  ]);

  const truncated = GitLabSourceControlProvider.discovery.parseAuth({
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout: "gitlab.com\n  ✓ Logged in to gitlab.com as alice\n",
    stderr: "",
    stdoutTruncated: true,
  });
  assert.strictEqual(truncated.status, "unknown");
  assert.strictEqual(truncated.accounts, undefined);
});

it.effect(
  "samples recent merged GitLab merge requests using context host and filters bot authors",
  () => {
    const seenArgs: Array<ReadonlyArray<string>> = [];
    return Effect.gen(function* () {
      const provider = yield* makeProvider({
        execute: (input) => {
          seenArgs.push(input.args);
          if (input.args[0] === "auth" && input.args[1] === "status") {
            return Effect.succeed({
              stdout: "gitlab.acme.internal\n  ✓ Logged in to gitlab.acme.internal as corp-user\n",
              stderr: "",
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          return Effect.succeed({
            stdout: JSON.stringify([
              { title: "chore(deps): bump foo", description: "auto", author: { bot: true } },
              {
                title: "feat: add oauth",
                description: "## Summary\nOAuth support",
                author: { bot: false },
              },
              { title: "   ", description: "empty title" },
              { title: "fix: handle retry", description: null },
            ]),
            stderr: "",
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        },
      });
      const samples = yield* provider.listRecentMergedChangeRequests({
        cwd: "/repo",
        context: {
          provider: {
            kind: "gitlab",
            name: "GitLab Self-Hosted",
            baseUrl: "https://gitlab.acme.internal",
          },
          remoteName: "upstream",
          remoteUrl: "git@gitlab.acme.internal:team/sub/app.git",
        },
        limit: 2,
      });
      assert.deepStrictEqual(samples, [
        { title: "feat: add oauth", body: "## Summary\nOAuth support" },
        { title: "fix: handle retry", body: "" },
      ]);
      assert.deepStrictEqual(seenArgs, [
        ["auth", "status"],
        [
          "api",
          "--hostname",
          "gitlab.acme.internal",
          "projects/team%2Fsub%2Fapp/merge_requests?state=merged&order_by=updated_at&sort=desc&per_page=8",
        ],
      ]);
    });
  },
);

it.effect(
  "skips self-hosted GitLab MR style sampling when the remote host is not authenticated in glab",
  () => {
    const seenArgs: Array<ReadonlyArray<string>> = [];
    return Effect.gen(function* () {
      const provider = yield* makeProvider({
        execute: (input) => {
          seenArgs.push(input.args);
          return Effect.succeed({
            stdout: "gitlab.com\n  ✓ Logged in to gitlab.com as alice\n",
            stderr: "",
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        },
      });
      const samples = yield* provider.listRecentMergedChangeRequests({
        cwd: "/repo",
        context: {
          provider: {
            kind: "gitlab",
            name: "GitLab Self-Hosted",
            baseUrl: "https://untrusted.gitlab.example",
          },
          remoteName: "origin",
          remoteUrl: "https://untrusted.gitlab.example/team/app.git",
        },
        limit: 3,
      });
      assert.deepStrictEqual(samples, []);
      assert.deepStrictEqual(seenArgs, [["auth", "status"]]);
    });
  },
);

it.effect(
  "passes explicit --hostname for gitlab.com and preserves non-default HTTPS ports when sampling MRs",
  () => {
    const seenArgs: Array<ReadonlyArray<string>> = [];
    return Effect.gen(function* () {
      const provider = yield* makeProvider({
        execute: (input) => {
          seenArgs.push(input.args);
          if (input.args[0] === "auth" && input.args[1] === "status") {
            return Effect.succeed({
              stdout:
                "gitlab.acme.internal:8443\n  ✓ Logged in to gitlab.acme.internal:8443 as corp\n",
              stderr: "",
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdoutTruncated: false,
              stderrTruncated: false,
            });
          }
          return Effect.succeed({
            stdout: JSON.stringify([{ title: "feat: ok", description: "body" }]),
            stderr: "",
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        },
      });

      yield* provider.listRecentMergedChangeRequests({
        cwd: "/repo",
        context: {
          provider: {
            kind: "gitlab",
            name: "GitLab",
            baseUrl: "https://gitlab.com",
          },
          remoteName: "origin",
          remoteUrl: "https://gitlab.com/team/app.git",
        },
        limit: 1,
      });
      yield* provider.listRecentMergedChangeRequests({
        cwd: "/repo",
        context: {
          provider: {
            kind: "gitlab",
            name: "GitLab Self-Hosted",
            baseUrl: "https://gitlab.acme.internal:8443",
          },
          remoteName: "origin",
          remoteUrl: "https://gitlab.acme.internal:8443/team/app.git",
        },
        limit: 1,
      });

      assert.deepStrictEqual(seenArgs, [
        [
          "api",
          "--hostname",
          "gitlab.com",
          "projects/team%2Fapp/merge_requests?state=merged&order_by=updated_at&sort=desc&per_page=4",
        ],
        ["auth", "status"],
        [
          "api",
          "--hostname",
          "gitlab.acme.internal:8443",
          "projects/team%2Fapp/merge_requests?state=merged&order_by=updated_at&sort=desc&per_page=4",
        ],
      ]);
    });
  },
);
